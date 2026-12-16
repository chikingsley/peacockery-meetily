//! Coordinates one recording session: capture streams → pipeline → recording saver, the
//! live sessions and levels, plus the device monitor that drives mic
//! hot-swap.

use anyhow::Result;
use log::{error, info, warn};
use std::sync::Arc;
use tokio::sync::mpsc;

use super::device_monitor::{AudioDeviceMonitor, MicEvent};
use super::devices::AudioDevice;
use super::levels::LevelsCallback;
use super::mic_processing::{is_headset_mic, resolve_mic_isolation, MicIsolationPreference};
use super::pipeline::{AudioPipelineManager, PipelineOutputs, PipelineStats};
use super::recording_saver::{MeetingTarget, RecordingSaver};
use super::recording_state::{AudioChunk, RecordingState, StreamErrorEvent};
use super::stream::{AudioStream, AudioStreamManager, SystemSource, SystemStream};
use crate::live::{channels_for, report_unavailable, LiveConfig, LiveManager, LiveSink};
use crate::recording_context::RecordingMode;

/// Live transcription for a recording; `client` is `Err(message)` when it cannot run
/// (no API key …), which is reported on every session's status.
pub struct LiveSetup {
    pub config: LiveConfig,
    pub client: Result<peacockery_voice::VoiceClient, String>,
    pub sink: Arc<dyn LiveSink>,
    pub pool: Option<sqlx::SqlitePool>,
}

/// Result of a finished recording.
pub struct StoppedRecording {
    /// The audio journal is complete and closed; `audio_save` encodes it afterwards.
    pub journal: Result<()>,
    /// Active (pause-excluded) duration in seconds.
    pub duration_seconds: Option<f64>,
    pub live: Option<LiveManager>,
    /// What each capture stream delivered (`None` when the pipeline task failed).
    pub stats: Option<PipelineStats>,
}

pub struct RecordingManager {
    state: Arc<RecordingState>,
    stream_manager: AudioStreamManager,
    pipeline_manager: AudioPipelineManager,
    recording_saver: RecordingSaver,
    live: Option<LiveManager>,
    device_monitor: AudioDeviceMonitor,
    device_event_receiver: Option<mpsc::UnboundedReceiver<MicEvent>>,
    mic_error_sender: mpsc::UnboundedSender<StreamErrorEvent>,
    mic_error_receiver: Option<mpsc::UnboundedReceiver<StreamErrorEvent>>,
    system_error_sender: mpsc::UnboundedSender<StreamErrorEvent>,
    system_error_receiver: Option<mpsc::UnboundedReceiver<StreamErrorEvent>>,
    active_mic_name: Option<String>,
    /// True only while recording should automatically follow Windows default microphone changes.
    follow_default_mic: bool,
    active_system_source: Option<SystemSource>,
    /// Intended system audio capture scope (preserved across double-failed manual switches so
    /// Chrome-only recordings can never widen to `AllSystemAudio` or the default endpoint).
    desired_system_source: Option<SystemSource>,
    recording_mode: RecordingMode,
    mic_isolation_override: Option<bool>,
    /// Monotonic token allocator for automatic mic/system recovery ownership.
    next_recovery_token: u64,
    /// Active automatic microphone recovery owner, if any. Cleared ONLY when a real mic stream
    /// is installed, cleared, or superseded by a newer recovery (NEVER by policy-only preference
    /// or override mutations).
    mic_recovery_token: Option<u64>,
    /// Active automatic system recovery owner, if any.
    system_recovery_token: Option<u64>,
}

// SAFETY: the cpal streams inside `AudioStreamManager` are only touched through the
// manager, which lives behind the global `RECORDING_MANAGER` mutex.
unsafe impl Send for RecordingManager {}

impl RecordingManager {
    /// Start capture for `target`. On error everything started so far is torn down.
    /// Live sessions connect in the background; start never waits for them.
    #[allow(clippy::too_many_arguments)]
    pub async fn start(
        target: MeetingTarget,
        microphone_device: Option<Arc<AudioDevice>>,
        follow_default_mic: bool,
        recording_mode: RecordingMode,
        mic_isolation_pref: MicIsolationPreference,
        system_source: Option<SystemSource>,
        live: Option<LiveSetup>,
        levels: LevelsCallback,
    ) -> Result<Self> {
        let state = RecordingState::new();
        let initial_mic_name = microphone_device.as_deref().map(|d| d.name.as_str());
        let initial_isolated =
            resolve_mic_isolation(mic_isolation_pref, initial_mic_name, recording_mode, None);
        state.set_mic_isolation(initial_isolated);
        state.set_active_mic_is_headset(initial_mic_name.is_some_and(is_headset_mic));
        let (recording_sender, recording_receiver) = mpsc::unbounded_channel::<AudioChunk>();
        let recording_saver = RecordingSaver::start(target.clone(), recording_receiver)?;
        state.start_recording()?;

        // Streams first (into the not-yet-ready pipeline, chunks are skipped), so the live
        // sessions know which sources exist.
        let (mic_error_sender, mic_error_receiver) = mpsc::unbounded_channel::<StreamErrorEvent>();
        let (system_error_sender, system_error_receiver) =
            mpsc::unbounded_channel::<StreamErrorEvent>();
        let mut stream_manager = AudioStreamManager::new(state.clone());
        let (active_mic, active_system_source) = match stream_manager
            .start_streams(
                microphone_device,
                |name| resolve_mic_isolation(mic_isolation_pref, Some(name), recording_mode, None),
                system_source.clone(),
                Some(mic_error_sender.clone()),
                Some(system_error_sender.clone()),
            )
            .await
        {
            Ok(active) => active,
            Err(e) => {
                state.stop_recording();
                if let Err(stop_error) = stream_manager.stop_streams() {
                    warn!("Failed to stop streams after start error: {}", stop_error);
                }
                return Err(e);
            }
        };

        // Re-resolve in case opening fell back from the preferred headset to a room mic.
        let active_mic_name = active_mic.as_ref().map(|m| m.name.clone());
        let resolved_isolated = resolve_mic_isolation(
            mic_isolation_pref,
            active_mic_name.as_deref(),
            recording_mode,
            None,
        );
        state.set_mic_isolation(resolved_isolated);
        state.set_active_mic_is_headset(active_mic_name.as_deref().is_some_and(is_headset_mic));
        info!(
            "Microphone voice isolation: active={} headset={} (pref={:?}, mode={:?}, mic={:?})",
            resolved_isolated,
            active_mic_name.as_deref().is_some_and(is_headset_mic),
            mic_isolation_pref,
            recording_mode,
            active_mic_name
        );

        let (live_manager, taps) = match live {
            Some(mut setup) => {
                // The pipeline starts right below: this is recording time 0.
                setup.config.started_at = chrono::Local::now();
                let channels = channels_for(
                    setup.config.mode,
                    stream_manager.has_microphone(),
                    stream_manager.has_system(),
                );
                match setup.client {
                    Ok(client) => {
                        let (manager, taps) = LiveManager::start(
                            setup.config,
                            client,
                            setup.sink,
                            recording_saver.live_lines().clone(),
                            setup.pool,
                            &channels,
                        );
                        (Some(manager), Some(taps))
                    }
                    Err(message) => {
                        warn!("Live transcription unavailable: {}", message);
                        report_unavailable(setup.sink.as_ref(), &setup.config, &channels, &message);
                        (None, None)
                    }
                }
            }
            None => (None, None),
        };

        let enable_aec = recording_mode.expects_system_audio();
        let mut pipeline_manager = AudioPipelineManager::new();
        pipeline_manager.start(
            &state,
            enable_aec,
            PipelineOutputs {
                recording: Some(recording_sender),
                live: taps,
                levels: Some(levels),
            },
        );

        let (mut device_monitor, device_event_receiver) = AudioDeviceMonitor::new();
        device_monitor.start_monitoring(
            active_mic,
            stream_manager.active_mic_generation(),
            follow_default_mic,
        );
        let desired_system_source = active_system_source.clone().or(system_source);

        info!("Recording manager started");
        Ok(Self {
            state,
            stream_manager,
            pipeline_manager,
            recording_saver,
            live: live_manager,
            device_monitor,
            device_event_receiver: Some(device_event_receiver),
            mic_error_sender,
            mic_error_receiver: Some(mic_error_receiver),
            system_error_sender,
            system_error_receiver: Some(system_error_receiver),
            active_mic_name,
            follow_default_mic,
            active_system_source,
            desired_system_source,
            recording_mode,
            mic_isolation_override: None,
            next_recovery_token: 1,
            mic_recovery_token: None,
            system_recovery_token: None,
        })
    }

    /// Stop capture and drain the pipeline (which closes the live inputs), then close the
    /// audio journal while the live sessions finish.
    pub async fn stop_and_save(&mut self) -> StoppedRecording {
        self.device_monitor.stop_monitoring().await;
        let duration_seconds = self.state.get_active_recording_duration();

        // Freeze ALL new capture callback admission on BOTH mic and system simultaneously before
        // tearing down streams sequentially, while keeping `audio_sender` open solely for
        // already-admitted pre-stop active-epoch resampler tail flushes.
        self.state.begin_stopping_save();
        if let Err(e) = self.stream_manager.stop_streams() {
            error!("Error stopping audio streams: {}", e);
        }
        // Closes the capture channel: the pipeline drains, then drops every output.
        self.state.stop_recording();
        let stats = self.pipeline_manager.wait_for_drain().await;
        if let (Some(active), Some(pipeline)) = (duration_seconds, stats.as_ref()) {
            let mixed =
                pipeline.aligned_samples as f64 / super::pipeline::PIPELINE_SAMPLE_RATE as f64;
            let shortfall = active - mixed;
            if shortfall > 3.0 {
                warn!("Capture duration shortfall: meeting={} active={active:.1}s mixed={mixed:.1}s difference={shortfall:.1}s", self.recording_saver.target().meeting_id);
            }
        }
        let live = self.live.take();
        let journal = self.recording_saver.close_journal().await;
        self.state.cleanup();
        StoppedRecording {
            journal,
            duration_seconds,
            live,
            stats,
        }
    }

    /// Stop capture, close the open journal handle without saving, and cooperatively discard
    /// live sessions before deleting the meeting row and folder cleanly.
    pub async fn stop_and_discard(&mut self) {
        self.state.clear_error_callback();
        if let Some(live) = self.live.as_ref() {
            live.request_discard();
        }
        self.device_monitor.stop_monitoring().await;
        self.state.begin_discarding();
        if let Err(e) = self.stream_manager.stop_streams() {
            error!("Error stopping audio streams during discard: {}", e);
        }
        let _ = self.pipeline_manager.wait_for_drain().await;
        self.recording_saver.discard_journal().await;
        if let Some(live) = self.live.take() {
            live.abort().await;
        }
        self.state.cleanup();
    }
    pub fn recording_progress(&self) -> serde_json::Value {
        let mut progress = self.recording_saver.progress();
        progress["system_audio_idle"] = self.state.system_audio_idle().into();
        progress["mic_gap_seconds"] = self.state.mic_gap_seconds().into();
        progress
    }

    pub fn target(&self) -> &MeetingTarget {
        self.recording_saver.target()
    }

    pub fn is_recording(&self) -> bool {
        self.state.is_recording()
    }

    pub fn is_stopping(&self) -> bool {
        self.state.is_stopping()
    }

    pub fn pause_recording(&self) -> Result<()> {
        self.state.pause_recording()?;
        self.stream_manager.flush_active_tails_for_pause();
        Ok(())
    }

    pub fn resume_recording(&self) -> Result<()> {
        self.state.resume_recording()
    }

    pub fn is_paused(&self) -> bool {
        self.state.is_paused()
    }

    pub fn is_active(&self) -> bool {
        self.state.is_active()
    }

    pub fn get_recording_duration(&self) -> Option<f64> {
        self.state.get_recording_duration()
    }

    pub fn get_active_recording_duration(&self) -> Option<f64> {
        self.state.get_active_recording_duration()
    }

    pub fn get_total_pause_duration(&self) -> f64 {
        self.state.get_total_pause_duration()
    }

    pub fn get_current_pause_duration(&self) -> Option<f64> {
        self.state.get_current_pause_duration()
    }

    pub fn set_error_callback<F>(&self, callback: F)
    where
        F: Fn(&super::recording_state::AudioError) + Send + Sync + 'static,
    {
        self.state.set_error_callback(callback);
    }

    /// Finalized live lines of this session (`get_transcript_history`).
    pub fn live_lines(&self) -> Vec<crate::live::LiveLine> {
        self.recording_saver.live_lines().lines()
    }

    /// Hand the mic disconnect/default-change stream to the background recovery processor.
    pub fn take_device_event_receiver(&mut self) -> Option<mpsc::UnboundedReceiver<MicEvent>> {
        self.device_event_receiver.take()
    }

    /// Hand the runtime mic-error stream to the background recovery processor.
    pub fn take_mic_error_receiver(&mut self) -> Option<mpsc::UnboundedReceiver<StreamErrorEvent>> {
        self.mic_error_receiver.take()
    }

    pub fn mic_error_sender(&self) -> mpsc::UnboundedSender<StreamErrorEvent> {
        self.mic_error_sender.clone()
    }

    pub fn active_mic_name(&self) -> Option<String> {
        self.active_mic_name.clone()
    }

    pub fn follow_default_mic(&self) -> bool {
        self.follow_default_mic
    }

    pub fn active_mic_generation(&self) -> Option<u64> {
        self.stream_manager.active_mic_generation()
    }

    pub fn active_system_source(&self) -> Option<SystemSource> {
        self.active_system_source.clone()
    }

    /// Canonical live system audio identifier (`"app:system"`, `"app:chrome"`, or endpoint name)
    /// when a system stream is currently active, or `None` when unavailable.
    pub fn active_system_name(&self) -> Option<String> {
        if !self.has_system() {
            return None;
        }
        self.active_system_source
            .as_ref()
            .map(SystemSource::device_name)
    }

    pub fn desired_system_source(&self) -> Option<SystemSource> {
        self.desired_system_source.clone()
    }

    pub fn active_system_generation(&self) -> Option<u64> {
        self.stream_manager.active_system_generation()
    }

    fn alloc_recovery_token(&mut self) -> u64 {
        let token = self.next_recovery_token;
        self.next_recovery_token = self.next_recovery_token.wrapping_add(1).max(1);
        token
    }

    pub fn claim_mic_recovery(&mut self) -> u64 {
        let token = self.alloc_recovery_token();
        self.mic_recovery_token = Some(token);
        token
    }

    pub fn mic_recovery_token(&self) -> Option<u64> {
        self.mic_recovery_token
    }

    pub fn claim_system_recovery(&mut self) -> u64 {
        let token = self.alloc_recovery_token();
        self.system_recovery_token = Some(token);
        token
    }

    pub fn system_recovery_token(&self) -> Option<u64> {
        self.system_recovery_token
    }

    pub fn clear_system_recovery_token(&mut self, expected: u64) {
        if self.system_recovery_token == Some(expected) {
            self.system_recovery_token = None;
        }
    }

    /// Cancels any pending automatic microphone or system recovery ownership tokens (invoked
    /// before awaiting `LIFECYCLE_LOCK` during Stop or Discard so in-flight recoveries abort
    /// cleanly instead of installing replacement streams).
    pub fn cancel_pending_recoveries(&mut self) {
        self.mic_recovery_token = None;
        self.system_recovery_token = None;
    }

    pub fn recording_mode(&self) -> RecordingMode {
        self.recording_mode
    }

    pub fn mic_isolation_active(&self) -> bool {
        self.state.is_mic_isolation_active()
    }

    pub fn mic_isolation_override(&self) -> Option<bool> {
        self.mic_isolation_override
    }

    /// Computes what voice isolation state would be active without mutating shared capture state.
    pub fn resolve_mic_isolation_for(
        &self,
        preference: MicIsolationPreference,
        mic_name: Option<&str>,
        override_enabled: Option<bool>,
    ) -> bool {
        resolve_mic_isolation(preference, mic_name, self.recording_mode, override_enabled)
    }

    /// Computes the expected voice isolation state for the current recording given the saved
    /// `preference`, active microphone, and any per-recording override.
    pub fn expected_mic_isolation_active(&self, preference: MicIsolationPreference) -> bool {
        self.resolve_mic_isolation_for(
            preference,
            self.active_mic_name.as_deref(),
            self.mic_isolation_override,
        )
    }

    pub fn set_mic_isolation_override(
        &mut self,
        override_enabled: Option<bool>,
        preference: MicIsolationPreference,
    ) -> bool {
        let prev = self.state.is_mic_isolation_active();
        self.mic_isolation_override = override_enabled;
        let active = resolve_mic_isolation(
            preference,
            self.active_mic_name.as_deref(),
            self.recording_mode,
            self.mic_isolation_override,
        );
        self.state.set_mic_isolation(active);
        #[cfg(not(windows))]
        self.stream_manager.set_active_mic_isolated(active);
        // Policy-only override updates MUST NEVER clear `mic_recovery_token` regardless of
        // whether a microphone stream is currently installed (for example while `DefaultChanged`
        // keeps the old stream open during backoff). Only actual stream installs/clears clear it.
        if active != prev {
            self.state.request_aec_dsp_reset();
        }
        active
    }

    /// Directly restores a previously active isolation state and override flag (used when a
    /// live Windows WASAPI stream category reopen fails and rolls back to the previous stream).
    pub fn restore_mic_isolation_state(
        &mut self,
        override_enabled: Option<bool>,
        active: bool,
    ) -> bool {
        let prev = self.state.is_mic_isolation_active();
        self.mic_isolation_override = override_enabled;
        self.state.set_mic_isolation(active);
        #[cfg(not(windows))]
        self.stream_manager.set_active_mic_isolated(active);
        if active != prev {
            self.state.request_aec_dsp_reset();
        }
        active
    }

    pub fn refresh_mic_isolation(
        &mut self,
        preference: MicIsolationPreference,
        mic_name: Option<&str>,
    ) -> bool {
        let prev = self.state.is_mic_isolation_active();
        let active = resolve_mic_isolation(
            preference,
            mic_name,
            self.recording_mode,
            self.mic_isolation_override,
        );
        self.state.set_mic_isolation(active);
        self.state
            .set_active_mic_is_headset(mic_name.is_some_and(is_headset_mic));
        #[cfg(not(windows))]
        self.stream_manager.set_active_mic_isolated(active);
        if active != prev {
            self.state.request_aec_dsp_reset();
        }
        active
    }

    pub fn has_microphone(&self) -> bool {
        self.stream_manager.has_microphone()
    }

    pub fn has_system(&self) -> bool {
        self.stream_manager.has_system()
    }

    /// Hand the runtime system-error stream to the background recovery task.
    pub fn take_system_error_receiver(
        &mut self,
    ) -> Option<mpsc::UnboundedReceiver<StreamErrorEvent>> {
        self.system_error_receiver.take()
    }

    pub fn system_error_sender(&self) -> mpsc::UnboundedSender<StreamErrorEvent> {
        self.system_error_sender.clone()
    }

    /// Take the mic stream out for hot-swap so the caller can tear it down without
    /// holding `RECORDING_MANAGER`. System audio keeps running.
    pub fn take_mic_stream_for_swap(&mut self) -> Option<AudioStream> {
        self.stream_manager.take_mic_stream()
    }

    /// Install the replacement mic stream after a hot-swap or recovery.
    pub fn set_mic_stream_after_swap(
        &mut self,
        stream: AudioStream,
        device: Arc<AudioDevice>,
        follow_default: Option<bool>,
    ) {
        let generation = stream.generation();
        self.active_mic_name = Some(device.name.clone());
        if let Some(follow) = follow_default {
            self.follow_default_mic = follow;
        }
        self.state
            .set_active_mic_is_headset(is_headset_mic(&device.name));
        self.stream_manager.set_mic_stream(stream);
        self.mic_recovery_token = None;
        self.device_monitor.notify_mic_swapped(
            Some(device.name.clone()),
            Some(generation),
            self.follow_default_mic,
        );
    }

    /// Clear tracked microphone when no input device is available; monitor watches for return.
    pub fn clear_mic_in_monitor(&mut self, follow_default: Option<bool>) {
        self.active_mic_name = None;
        if let Some(follow) = follow_default {
            self.follow_default_mic = follow;
        }
        self.state.set_active_mic_is_headset(false);
        self.mic_recovery_token = None;
        self.device_monitor
            .notify_mic_swapped(None, None, self.follow_default_mic);
    }

    /// Take the system stream out for recovery outside `RECORDING_MANAGER`.
    pub fn take_system_stream_for_swap(&mut self) -> Option<SystemStream> {
        self.stream_manager.take_system_stream()
    }

    /// Install the replacement system stream after recovery or live device switch.
    pub fn set_system_stream_after_swap(
        &mut self,
        stream: SystemStream,
        source: Option<SystemSource>,
    ) {
        self.stream_manager.set_system_stream(stream);
        if let Some(src) = source {
            self.active_system_source = Some(src.clone());
            self.desired_system_source = Some(src);
        }
        self.system_recovery_token = None;
    }

    /// Record that the system stream was explicitly cleared (manual switch to no output),
    /// clearing both active and desired system sources.
    pub fn clear_system_source(&mut self) {
        self.active_system_source = None;
        self.desired_system_source = None;
        self.system_recovery_token = None;
    }

    /// Record that the active system stream is currently absent while preserving or updating
    /// `desired_system_source` (used on double-failed manual switch so recovery stays scoped to
    /// the intended source, such as Chrome-only capture).
    pub fn clear_system_source_for_recovery(&mut self, desired_scope: Option<SystemSource>) {
        self.active_system_source = None;
        if desired_scope.is_some() {
            self.desired_system_source = desired_scope;
        }
        self.system_recovery_token = None;
    }

    /// Record that automatic system recovery exhausted without clearing `desired_system_source`.
    pub fn clear_active_system_source(&mut self) {
        self.active_system_source = None;
        self.system_recovery_token = None;
    }

    pub fn get_state(&self) -> &Arc<RecordingState> {
        &self.state
    }
}

impl Drop for RecordingManager {
    fn drop(&mut self) {
        self.state.cleanup();
    }
}
