//! Coordinates one recording session: capture streams → pipeline → recording saver, the
//! live sessions and levels, plus the device monitor that drives mic
//! hot-swap.

use anyhow::Result;
use log::{error, info, warn};
use std::sync::Arc;
use tokio::sync::mpsc;

use super::device_monitor::{AudioDeviceMonitor, MicDisconnected};
use super::devices::AudioDevice;
use super::levels::LevelsCallback;
use super::pipeline::{AudioPipelineManager, PipelineOutputs, PipelineStats};
use super::recording_saver::{MeetingTarget, RecordingSaver};
use super::recording_state::{AudioChunk, RecordingState};
use super::stream::{AudioStream, AudioStreamManager, SystemSource, SystemStream};
use crate::live::{channels_for, report_unavailable, LiveConfig, LiveManager, LiveSink};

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
    device_event_receiver: Option<mpsc::UnboundedReceiver<MicDisconnected>>,
    system_error_sender: mpsc::UnboundedSender<String>,
    system_error_receiver: Option<mpsc::UnboundedReceiver<String>>,
}

// SAFETY: the cpal streams inside `AudioStreamManager` are only touched through the
// manager, which lives behind the global `RECORDING_MANAGER` mutex.
unsafe impl Send for RecordingManager {}

impl RecordingManager {
    /// Start capture for `target`. On error everything started so far is torn down.
    /// Live sessions connect in the background; start never waits for them.
    pub async fn start(
        target: MeetingTarget,
        microphone_device: Option<Arc<AudioDevice>>,
        system_source: Option<SystemSource>,
        live: Option<LiveSetup>,
        levels: LevelsCallback,
    ) -> Result<Self> {
        let state = RecordingState::new();
        let (recording_sender, recording_receiver) = mpsc::unbounded_channel::<AudioChunk>();
        let recording_saver = RecordingSaver::start(target.clone(), recording_receiver)?;
        state.start_recording()?;

        // Streams first (into the not-yet-ready pipeline, chunks are skipped), so the live
        // sessions know which sources exist.
        let (system_error_sender, system_error_receiver) = mpsc::unbounded_channel::<String>();
        let mut stream_manager = AudioStreamManager::new(state.clone());
        if let Err(e) = stream_manager
            .start_streams(
                microphone_device.clone(),
                system_source,
                Some(system_error_sender.clone()),
            )
            .await
        {
            state.stop_recording();
            if let Err(stop_error) = stream_manager.stop_streams() {
                warn!("Failed to stop streams after start error: {}", stop_error);
            }
            return Err(e);
        }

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

        let mut pipeline_manager = AudioPipelineManager::new();
        pipeline_manager.start(
            &state,
            PipelineOutputs {
                recording: Some(recording_sender),
                live: taps,
                levels: Some(levels),
            },
        );

        let (mut device_monitor, device_event_receiver) = AudioDeviceMonitor::new();
        if let Some(microphone) = microphone_device {
            device_monitor.start_monitoring(microphone);
        }

        info!("Recording manager started");
        Ok(Self {
            state,
            stream_manager,
            pipeline_manager,
            recording_saver,
            live: live_manager,
            device_monitor,
            device_event_receiver: Some(device_event_receiver),
            system_error_sender,
            system_error_receiver: Some(system_error_receiver),
        })
    }

    /// Stop capture and drain the pipeline (which closes the live inputs), then close the
    /// audio journal while the live sessions finish.
    pub async fn stop_and_save(&mut self) -> StoppedRecording {
        self.device_monitor.stop_monitoring().await;
        let duration_seconds = self.state.get_active_recording_duration();

        // Closes the capture channel: the pipeline drains, then drops every output.
        self.state.stop_recording();
        if let Err(e) = self.stream_manager.stop_streams() {
            error!("Error stopping audio streams: {}", e);
        }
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

    pub fn pause_recording(&self) -> Result<()> {
        self.state.pause_recording()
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

    /// Hand the mic disconnect stream to the background hot-swap processor.
    pub fn take_device_event_receiver(
        &mut self,
    ) -> Option<mpsc::UnboundedReceiver<MicDisconnected>> {
        self.device_event_receiver.take()
    }

    pub fn has_system(&self) -> bool {
        self.stream_manager.has_system()
    }

    /// Hand the runtime system-error stream to the background recovery task.
    pub fn take_system_error_receiver(&mut self) -> Option<mpsc::UnboundedReceiver<String>> {
        self.system_error_receiver.take()
    }

    pub fn system_error_sender(&self) -> mpsc::UnboundedSender<String> {
        self.system_error_sender.clone()
    }

    /// Take the mic stream out for hot-swap so the caller can tear it down without
    /// holding `RECORDING_MANAGER`. System audio keeps running.
    pub fn take_mic_stream_for_swap(&mut self) -> Option<AudioStream> {
        self.stream_manager.take_mic_stream()
    }

    /// Install the replacement mic stream after a hot-swap.
    pub fn set_mic_stream_after_swap(&mut self, stream: AudioStream, device: Arc<AudioDevice>) {
        self.stream_manager.set_mic_stream(stream);
        self.device_monitor.notify_mic_swapped(device.name.clone());
    }

    /// Take the system stream out for recovery outside `RECORDING_MANAGER`.
    pub fn take_system_stream_for_swap(&mut self) -> Option<SystemStream> {
        self.stream_manager.take_system_stream()
    }

    /// Install the replacement system stream after recovery.
    pub fn set_system_stream_after_swap(&mut self, stream: SystemStream) {
        self.stream_manager.set_system_stream(stream);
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
