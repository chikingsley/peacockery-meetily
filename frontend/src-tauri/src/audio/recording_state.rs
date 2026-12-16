use anyhow::Result;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, watch};

/// Device type for audio chunks
#[derive(Debug, Clone, PartialEq)]
pub enum DeviceType {
    Microphone,
    System,
}

/// Per-chunk microphone DSP policy snapshot captured when a microphone chunk is produced.
///
/// Travels in-band on microphone [`AudioChunk`]s so live device swaps and isolation toggles
/// never retroactively re-process already-queued old-generation audio under the new policy.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct MicChunkPolicy {
    pub isolated: bool,
    pub is_headset: bool,
}

/// Mono 48 kHz samples from one capture source (or the mix, towards the saver).
#[derive(Debug, Clone)]
pub struct AudioChunk {
    pub data: Vec<f32>,
    pub device_type: DeviceType,
    /// Monotonic per-source stream generation assigned when the capture stream opens.
    /// Allows `AudioPipeline` to detect exact device-swap boundaries in-band without
    /// shifting prior-generation audio.
    pub generation: u64,
    /// Microphone isolation + headset policy captured when this chunk was produced.
    /// `None` for system chunks, recording-saver chunks, or legacy test helpers (which fall back
    /// to `PipelineConfig`'s shared atomics).
    pub mic_policy: Option<MicChunkPolicy>,
}

/// Errors reported by the capture streams.
#[derive(Debug, Clone)]
pub enum AudioError {
    DeviceDisconnected,
    StreamFailed,
    ProcessingFailed,
    ChannelClosed,
    PermissionDenied,
    /// The Chrome process loopback ended (Chrome closed or the stream failed).
    AppAudioEnded,
}

static NEXT_EMPTY_SLOT_REQUEST_ID: AtomicU64 = AtomicU64::new(1);

/// Identifies the origin of a [`StreamErrorEvent`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorProvenance {
    /// Runtime error emitted by a specific capture stream generation.
    StreamGeneration(u64),
    /// Explicit empty-slot recovery trigger with a globally unique monotonic request ID so
    /// distinct failed switches or reopens never coalesce or erase each other.
    EmptySlotRequest(u64),
}

/// Runtime stream error tagged with its provenance (`StreamGeneration` or unique
/// `EmptySlotRequest`).
///
/// `ErrorProvenance::StreamGeneration(gen)` binds the error to the stream that emitted it so a
/// queued error from an outgoing/replaced stream never tears down a healthy replacement.
/// `ErrorProvenance::EmptySlotRequest(id)` is a unique empty-slot recovery trigger (used when a
/// manual swap or reopen failed rollback and left the stream slot empty).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StreamErrorEvent {
    pub provenance: ErrorProvenance,
    pub message: String,
}

impl StreamErrorEvent {
    pub fn for_stream(stream_generation: u64, message: impl Into<String>) -> Self {
        Self {
            provenance: ErrorProvenance::StreamGeneration(stream_generation),
            message: message.into(),
        }
    }

    pub fn empty_slot(message: impl Into<String>) -> Self {
        let request_id = NEXT_EMPTY_SLOT_REQUEST_ID.fetch_add(1, Ordering::Relaxed);
        Self {
            provenance: ErrorProvenance::EmptySlotRequest(request_id),
            message: message.into(),
        }
    }
}

impl AudioError {
    /// Capture continues after a recoverable error (a disconnected mic falls back to the
    /// default input).
    pub fn is_recoverable(&self) -> bool {
        match self {
            AudioError::DeviceDisconnected => true,
            AudioError::StreamFailed => true,
            AudioError::ProcessingFailed => true,
            AudioError::ChannelClosed => false,
            AudioError::PermissionDenied => false,
            AudioError::AppAudioEnded => true,
        }
    }

    /// Get user-friendly error message
    pub fn user_message(&self) -> &'static str {
        match self {
            AudioError::DeviceDisconnected => "Audio device was disconnected",
            AudioError::StreamFailed => "Audio stream encountered an error",
            AudioError::ProcessingFailed => "Audio processing failed",
            AudioError::ChannelClosed => "Audio channel was closed unexpectedly",
            AudioError::PermissionDenied => "Microphone permission denied",
            AudioError::AppAudioEnded => "Google Chrome audio capture stopped (was Chrome closed?). The microphone is still recording.",
        }
    }
}

type ErrorCallback = Box<dyn Fn(&AudioError) + Send + Sync>;

/// Lock a mutex, recovering the data if a panicking thread poisoned it.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Shared state of one recording session (capture callbacks, pipeline, commands).
pub struct RecordingState {
    is_recording: AtomicBool,
    /// True once `begin_stopping_save()` or `begin_discarding()` begins (including before
    /// `LIFECYCLE_LOCK` is acquired) so in-flight recoveries abort without installing streams.
    is_stopping: AtomicBool,
    /// True while new capture callbacks are allowed to enter capture resamplers and the pipeline.
    /// Cleared immediately by `begin_stopping_save()` and `begin_discarding()` so teardown stalls
    /// on one stream can never admit post-stop audio from another stream.
    admitting_capture: AtomicBool,
    /// True once `begin_discarding()` starts so teardown never flushes buffered tails.
    is_discarding: AtomicBool,
    capture_epoch: AtomicU32,
    /// Shared lock-free active capture epoch + monotonic wall-clock epoch origin exposed to
    /// upstream capture threads (`AllSystemAudio`, `ChromeApp`, `WasapiMicCapture`): epoch is `0`
    /// whenever `!is_recording || is_paused || !admitting_capture` and positive monotonic
    /// (`1, 2, ...`) strictly while actively admitting capture.
    epoch_clock: Arc<app_loopback::EpochClock>,
    /// Wall-clock start `Instant` of the currently active capture epoch (stamped in
    /// `set_audio_sender()` / `start_recording()` / `resume_recording()` right before activating
    /// the epoch so CPAL callbacks can reject delayed pre-resume packets).
    epoch_started_at: Mutex<Option<Instant>>,
    mic_gap_ms: AtomicU64,
    system_expected: AtomicBool,
    last_system_packet: Mutex<Option<Instant>>,
    is_paused: AtomicBool,
    /// Sender of the capture → pipeline channel; dropping it ends the pipeline.
    audio_sender: Mutex<Option<mpsc::UnboundedSender<AudioChunk>>>,
    error_count: AtomicU32,
    recoverable_error_count: AtomicU32,
    error_callback: Mutex<Option<ErrorCallback>>,
    recording_start: Mutex<Option<Instant>>,
    pause_start: Mutex<Option<Instant>>,
    total_pause_duration: Mutex<Duration>,
    /// Active recording duration frozen at the instant `begin_stopping_save()` is invoked so
    /// waiting behind a slow recovery open never inflates the saved duration.
    frozen_stop_duration: Mutex<Option<f64>>,
    /// Broadcast shutdown signal for background recovery tasks (which hold clones of their own
    /// error senders and therefore cannot rely on channel closure alone to exit on teardown).
    shutdown_tx: watch::Sender<bool>,
    /// Live lock-free toggle for close-mic voice isolation on the active microphone processor.
    mic_isolation: Arc<AtomicBool>,
    /// True when the active microphone looks like a personal headset (paired with `mic_isolation`
    /// to bypass AEC3 on isolated headsets for zero cold-start attenuation).
    active_mic_is_headset: Arc<AtomicBool>,
    /// Signals `AudioPipeline` to reset WebRTC AEC3 DSP filter state ONLY (never shifting
    /// `AudioAligner` queues) — used for `AllSystem` render endpoint topology changes, live
    /// isolation toggles, and pause/resume.
    aec_dsp_reset: Arc<AtomicBool>,
    /// Monotonic per-source stream generation counters assigned when capture streams open.
    mic_generation: AtomicU64,
    system_generation: AtomicU64,
}

impl Default for RecordingState {
    fn default() -> Self {
        let (shutdown_tx, _) = watch::channel(false);
        Self {
            is_recording: AtomicBool::new(false),
            is_stopping: AtomicBool::new(false),
            admitting_capture: AtomicBool::new(false),
            is_discarding: AtomicBool::new(false),
            capture_epoch: AtomicU32::new(0),
            epoch_clock: app_loopback::EpochClock::new(),
            epoch_started_at: Mutex::new(None),
            mic_gap_ms: AtomicU64::new(0),
            system_expected: AtomicBool::new(false),
            last_system_packet: Mutex::new(None),
            is_paused: AtomicBool::new(false),
            audio_sender: Mutex::new(None),
            error_count: AtomicU32::new(0),
            recoverable_error_count: AtomicU32::new(0),
            error_callback: Mutex::new(None),
            recording_start: Mutex::new(None),
            pause_start: Mutex::new(None),
            total_pause_duration: Mutex::new(Duration::ZERO),
            frozen_stop_duration: Mutex::new(None),
            shutdown_tx,
            mic_isolation: Arc::new(AtomicBool::new(false)),
            active_mic_is_headset: Arc::new(AtomicBool::new(false)),
            aec_dsp_reset: Arc::new(AtomicBool::new(false)),
            mic_generation: AtomicU64::new(0),
            system_generation: AtomicU64::new(0),
        }
    }
}

impl RecordingState {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn mic_isolation_flag(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.mic_isolation)
    }

    pub fn is_mic_isolation_active(&self) -> bool {
        self.mic_isolation.load(Ordering::Relaxed)
    }

    pub fn set_mic_isolation(&self, isolated: bool) {
        self.mic_isolation.store(isolated, Ordering::Relaxed);
    }

    pub fn active_mic_is_headset_flag(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.active_mic_is_headset)
    }

    pub fn is_active_mic_headset(&self) -> bool {
        self.active_mic_is_headset.load(Ordering::Relaxed)
    }

    pub fn set_active_mic_is_headset(&self, is_headset: bool) {
        self.active_mic_is_headset
            .store(is_headset, Ordering::Relaxed);
    }

    pub fn aec_dsp_reset_flag(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.aec_dsp_reset)
    }

    pub fn request_aec_dsp_reset(&self) {
        self.aec_dsp_reset.store(true, Ordering::Release);
    }

    /// Returns the shared lock-free epoch clock (active capture epoch + shared monotonic resume
    /// origin) for Windows WASAPI capture threads (`AllSystemAudio`, `ChromeApp`, `WasapiMicCapture`).
    pub fn epoch_clock(&self) -> Arc<app_loopback::EpochClock> {
        Arc::clone(&self.epoch_clock)
    }

    /// Returns the shared active capture epoch flag (`0` when inactive/paused/stopping, positive
    /// monotonic epoch strictly while admitting active capture).
    pub fn active_capture_epoch_flag(&self) -> Arc<AtomicU32> {
        self.epoch_clock.epoch_flag()
    }

    /// Returns the monotonic `Instant` when the current active capture epoch started, or `None`
    /// while inactive, paused, or stopping.
    pub fn epoch_started_at(&self) -> Option<Instant> {
        *lock(&self.epoch_started_at)
    }

    fn activate_epoch_with_origin(&self, epoch: u32, origin: Instant) {
        if epoch == 0 {
            self.deactivate_epoch();
            return;
        }
        *lock(&self.epoch_started_at) = Some(origin);
        self.epoch_clock.activate(epoch, origin);
    }

    fn deactivate_epoch(&self) {
        self.epoch_clock.deactivate();
        *lock(&self.epoch_started_at) = None;
    }

    /// Allocates the next monotonic stream generation for a newly opened capture stream.
    pub fn next_stream_generation(&self, device_type: &DeviceType) -> u64 {
        match device_type {
            DeviceType::Microphone => self.mic_generation.fetch_add(1, Ordering::AcqRel),
            DeviceType::System => self.system_generation.fetch_add(1, Ordering::AcqRel),
        }
    }

    /// Subscribe to session teardown shutdown notifications (transitions to `true` on stop,
    /// discard, or cleanup so background recovery tasks exit immediately).
    pub fn subscribe_shutdown(&self) -> watch::Receiver<bool> {
        self.shutdown_tx.subscribe()
    }

    fn signal_shutdown(&self) {
        self.shutdown_tx.send_if_modified(|stopped| {
            if !*stopped {
                *stopped = true;
                true
            } else {
                false
            }
        });
    }

    pub fn start_recording(&self) -> Result<()> {
        let _ = self.shutdown_tx.send(false);
        *lock(&self.frozen_stop_duration) = None;
        let now = Instant::now();
        *lock(&self.recording_start) = Some(now);
        let pre_attached_epoch = self.capture_epoch.load(Ordering::SeqCst);
        if pre_attached_epoch != 0 {
            // `set_audio_sender()` ran before `start_recording()`: stamp origin BEFORE admitting
            // capture so CPAL and WASAPI streams observe a valid origin immediately.
            *lock(&self.epoch_started_at) = Some(now);
            self.epoch_clock.stage_origin(now);
        } else {
            self.deactivate_epoch();
        }
        self.is_stopping.store(false, Ordering::SeqCst);
        self.is_discarding.store(false, Ordering::SeqCst);
        self.is_recording.store(true, Ordering::SeqCst);
        self.admitting_capture.store(true, Ordering::SeqCst);
        let active_epoch = self.capture_epoch();
        if active_epoch != 0 {
            self.activate_epoch_with_origin(active_epoch, now);
        }
        self.error_count.store(0, Ordering::SeqCst);
        self.recoverable_error_count.store(0, Ordering::SeqCst);
        self.mic_gap_ms.store(0, Ordering::Relaxed);
        Ok(())
    }

    /// Freeze ALL new capture callback admission across both mic and system simultaneously,
    /// snapshot the active recording duration at the exact Stop instant, and signal background
    /// recovery tasks to shut down — while keeping `audio_sender` open solely for already-admitted
    /// pre-stop active-epoch tail flushes.
    pub fn begin_stopping_save(&self) {
        {
            let mut frozen = lock(&self.frozen_stop_duration);
            if frozen.is_none() {
                *frozen = self.compute_active_recording_duration();
            }
        }
        self.is_stopping.store(true, Ordering::SeqCst);
        self.admitting_capture.store(false, Ordering::SeqCst);
        self.deactivate_epoch();
        self.signal_shutdown();
    }

    /// Mark the session as discarding, freeze new capture admission, signal background recovery
    /// shutdown, and immediately close `audio_sender` so teardown flushes zero samples.
    pub fn begin_discarding(&self) {
        self.is_stopping.store(true, Ordering::SeqCst);
        self.is_discarding.store(true, Ordering::SeqCst);
        self.admitting_capture.store(false, Ordering::SeqCst);
        self.deactivate_epoch();
        self.stop_recording();
    }

    /// Stop accepting audio, signal recovery shutdown, and close the pipeline channel (the
    /// pipeline then drains).
    pub fn stop_recording(&self) {
        self.admitting_capture.store(false, Ordering::SeqCst);
        self.is_recording.store(false, Ordering::SeqCst);
        self.is_paused.store(false, Ordering::SeqCst);
        self.deactivate_epoch();
        *lock(&self.pause_start) = None;
        *lock(&self.audio_sender) = None;
        self.signal_shutdown();
    }

    pub fn pause_recording(&self) -> Result<()> {
        if !self.is_recording() || self.is_stopping() || self.is_discarding() {
            return Err(anyhow::anyhow!("Cannot pause when not recording"));
        }
        if self.is_paused() {
            return Err(anyhow::anyhow!("Recording is already paused"));
        }
        self.is_paused.store(true, Ordering::SeqCst);
        self.deactivate_epoch();
        *lock(&self.pause_start) = Some(Instant::now());
        log::info!("Recording paused");
        Ok(())
    }

    pub fn resume_recording(&self) -> Result<()> {
        if !self.is_recording() || self.is_stopping() || self.is_discarding() {
            return Err(anyhow::anyhow!("Cannot resume when not recording"));
        }
        if !self.is_paused() {
            return Err(anyhow::anyhow!("Recording is not paused"));
        }
        if let Some(pause_start) = lock(&self.pause_start).take() {
            let paused_for = pause_start.elapsed();
            *lock(&self.total_pause_duration) += paused_for;
            log::info!(
                "Recording resumed after a {:.2}s pause",
                paused_for.as_secs_f64()
            );
        }
        // Stamp the shared monotonic resume origin BEFORE activating `is_paused = false` or the
        // epoch counter so CPAL callbacks and WASAPI capture threads observe the exact same resume
        // boundary immediately.
        let resumed_at = Instant::now();
        *lock(&self.last_system_packet) = Some(resumed_at);
        *lock(&self.epoch_started_at) = Some(resumed_at);
        self.epoch_clock.stage_origin(resumed_at);
        let next_epoch = self.capture_epoch.fetch_add(1, Ordering::SeqCst) + 1;
        self.request_aec_dsp_reset();
        self.is_paused.store(false, Ordering::SeqCst);
        if self.is_admitting_capture() {
            self.activate_epoch_with_origin(next_epoch, resumed_at);
        } else {
            self.deactivate_epoch();
        }
        Ok(())
    }

    pub fn is_recording(&self) -> bool {
        self.is_recording.load(Ordering::SeqCst)
    }

    pub fn is_stopping(&self) -> bool {
        self.is_stopping.load(Ordering::SeqCst)
    }

    pub fn is_paused(&self) -> bool {
        self.is_paused.load(Ordering::SeqCst)
    }

    pub fn is_active(&self) -> bool {
        self.is_recording() && !self.is_paused() && !self.is_stopping() && !self.is_discarding()
    }

    /// True only while recording is active (not paused, not stopping, not discarding) and new
    /// capture callbacks may admit audio into capture resamplers and the pipeline.
    pub fn is_admitting_capture(&self) -> bool {
        self.is_recording()
            && !self.is_paused()
            && !self.is_stopping()
            && !self.is_discarding()
            && self.admitting_capture.load(Ordering::SeqCst)
    }

    pub fn is_discarding(&self) -> bool {
        self.is_discarding.load(Ordering::SeqCst)
    }

    /// Attach the pipeline. Chunks captured before this are skipped, so this is audio time 0:
    /// the recording clock restarts here (opening the streams can take seconds).
    pub fn set_audio_sender(&self, sender: mpsc::UnboundedSender<AudioChunk>) {
        let started_at = Instant::now();
        *lock(&self.recording_start) = Some(started_at);
        *lock(&self.epoch_started_at) = Some(started_at);
        self.epoch_clock.stage_origin(started_at);
        *lock(&self.audio_sender) = Some(sender);
        let next_epoch = self.capture_epoch.fetch_add(1, Ordering::SeqCst) + 1;
        if self.is_admitting_capture() {
            self.activate_epoch_with_origin(next_epoch, started_at);
        } else {
            self.deactivate_epoch();
        }
    }

    pub fn capture_epoch(&self) -> u32 {
        if self.is_admitting_capture() {
            self.capture_epoch.load(Ordering::SeqCst)
        } else {
            0
        }
    }

    pub fn record_mic_gap(&self, gap: Duration) {
        self.mic_gap_ms
            .fetch_add(gap.as_millis() as u64, Ordering::Relaxed);
    }

    pub fn mic_gap_seconds(&self) -> f64 {
        self.mic_gap_ms.load(Ordering::Relaxed) as f64 / 1000.0
    }

    pub fn expect_system_audio(&self, expected: bool) {
        self.system_expected.store(expected, Ordering::Relaxed);
        *lock(&self.last_system_packet) = Some(Instant::now());
    }

    pub fn system_audio_idle(&self) -> bool {
        self.is_active()
            && self.system_expected.load(Ordering::Relaxed)
            && lock(&self.last_system_packet)
                .is_some_and(|t| t.elapsed() >= Duration::from_secs(15))
    }

    fn deliver_chunk(&self, mut chunk: AudioChunk) -> Result<()> {
        if chunk.device_type == DeviceType::Microphone && chunk.mic_policy.is_none() {
            chunk.mic_policy = Some(MicChunkPolicy {
                isolated: self.is_mic_isolation_active(),
                is_headset: self.is_active_mic_headset(),
            });
        }
        if chunk.device_type == DeviceType::System && !chunk.data.is_empty() {
            *lock(&self.last_system_packet) = Some(Instant::now());
        }
        match lock(&self.audio_sender).as_ref() {
            Some(sender) => sender
                .send(chunk)
                .map_err(|_| anyhow::anyhow!("Failed to send audio chunk: channel closed")),
            None => Err(anyhow::anyhow!(
                "Audio pipeline not ready - no sender available"
            )),
        }
    }

    /// Hand a live capture chunk to the pipeline. Silently dropped while paused or once
    /// `begin_stopping_save()` has frozen new capture admission.
    pub fn send_audio_chunk(&self, chunk: AudioChunk) -> Result<()> {
        if !self.is_admitting_capture() {
            if self.is_recording() {
                return Ok(());
            }
            return Err(anyhow::anyhow!(
                "Audio pipeline not ready - no sender available"
            ));
        }
        self.deliver_chunk(chunk)
    }

    /// Deliver an already-admitted pre-pause or pre-stop active-epoch resampler tail to the
    /// pipeline. Permitted while `is_recording() && !is_discarding()`, and rejected once
    /// `stop_recording()` or `begin_discarding()` closes capture.
    pub(crate) fn send_flushed_tail_chunk(&self, chunk: AudioChunk) -> Result<()> {
        if !self.is_recording() || self.is_discarding() {
            return Err(anyhow::anyhow!(
                "Audio pipeline not ready - no sender available"
            ));
        }
        self.deliver_chunk(chunk)
    }

    pub fn set_error_callback<F>(&self, callback: F)
    where
        F: Fn(&AudioError) + Send + Sync + 'static,
    {
        *lock(&self.error_callback) = Some(Box::new(callback));
    }

    pub fn clear_error_callback(&self) {
        *lock(&self.error_callback) = None;
    }

    /// Count an error, stop capture when errors pile up, and notify the callback.
    pub fn report_error(&self, error: AudioError) {
        let count = self.error_count.fetch_add(1, Ordering::SeqCst) + 1;
        if error.is_recoverable() {
            let recoverable = self.recoverable_error_count.fetch_add(1, Ordering::SeqCst) + 1;
            log::warn!("Recoverable audio error ({}): {:?}", recoverable, error);
            if recoverable >= 10 {
                log::error!(
                    "Too many recoverable errors ({}), stopping capture",
                    recoverable
                );
                self.stop_recording();
            }
        } else {
            log::error!("Non-recoverable audio error: {:?}", error);
            self.stop_recording();
        }
        if let Some(callback) = lock(&self.error_callback).as_ref() {
            callback(&error);
        }
        if count >= 15 {
            log::error!("Too many audio errors ({}), stopping capture", count);
            self.stop_recording();
        }
    }

    /// Wall-clock time since start (pauses included).
    pub fn get_recording_duration(&self) -> Option<f64> {
        lock(&self.recording_start).map(|start| start.elapsed().as_secs_f64())
    }

    fn compute_active_recording_duration(&self) -> Option<f64> {
        let start = (*lock(&self.recording_start))?;
        let current_pause = self.get_current_pause_duration().unwrap_or(0.0);
        Some(
            (start.elapsed().as_secs_f64() - self.get_total_pause_duration() - current_pause)
                .max(0.0),
        )
    }

    /// Recorded time excluding pauses (frozen at the exact `begin_stopping_save()` instant once
    /// Stop begins so waiting behind an in-flight recovery open never inflates saved duration).
    pub fn get_active_recording_duration(&self) -> Option<f64> {
        if let Some(frozen) = *lock(&self.frozen_stop_duration) {
            return Some(frozen);
        }
        self.compute_active_recording_duration()
    }

    pub fn get_total_pause_duration(&self) -> f64 {
        lock(&self.total_pause_duration).as_secs_f64()
    }

    pub fn get_current_pause_duration(&self) -> Option<f64> {
        if self.is_paused() {
            lock(&self.pause_start).map(|start| start.elapsed().as_secs_f64())
        } else {
            None
        }
    }

    /// Reset everything (end of session).
    pub fn cleanup(&self) {
        self.stop_recording();
        self.is_stopping.store(false, Ordering::SeqCst);
        self.is_discarding.store(false, Ordering::SeqCst);
        *lock(&self.frozen_stop_duration) = None;
        *lock(&self.error_callback) = None;
        *lock(&self.recording_start) = None;
        *lock(&self.total_pause_duration) = Duration::ZERO;
        self.error_count.store(0, Ordering::SeqCst);
        self.recoverable_error_count.store(0, Ordering::SeqCst);
        self.aec_dsp_reset.store(false, Ordering::Relaxed);
        self.active_mic_is_headset.store(false, Ordering::Relaxed);
        self.mic_generation.store(0, Ordering::Relaxed);
        self.system_generation.store(0, Ordering::Relaxed);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chunk() -> AudioChunk {
        AudioChunk {
            data: vec![0.0; 4],
            device_type: DeviceType::Microphone,
            generation: 0,
            mic_policy: None,
        }
    }

    #[test]
    fn computer_audio_warning_tracks_only_active_expected_system_packets() {
        let state = RecordingState::new();
        let (tx, _rx) = mpsc::unbounded_channel();
        state.set_audio_sender(tx);
        state.start_recording().unwrap();
        state.expect_system_audio(false);
        let age =
            || *lock(&state.last_system_packet) = Some(Instant::now() - Duration::from_secs(16));
        age();
        assert!(!state.system_audio_idle());
        state.expect_system_audio(true);
        age();
        state.send_audio_chunk(chunk()).unwrap();
        assert!(state.system_audio_idle());
        state.pause_recording().unwrap();
        assert!(!state.system_audio_idle());
        state.resume_recording().unwrap();
        assert!(!state.system_audio_idle());
        age();
        state
            .send_audio_chunk(AudioChunk {
                device_type: DeviceType::System,
                ..chunk()
            })
            .unwrap();
        assert!(!state.system_audio_idle());
    }

    #[test]
    fn mic_gap_measurement_follows_the_actual_capture_lifecycle() {
        let state = RecordingState::new();
        state.start_recording().unwrap();
        assert_eq!(state.capture_epoch(), 0);
        let (tx, _rx) = mpsc::unbounded_channel();
        state.set_audio_sender(tx);
        let initial = state.capture_epoch();
        assert_ne!(initial, 0);
        state.record_mic_gap(Duration::from_millis(1350));
        state.pause_recording().unwrap();
        assert_eq!(state.capture_epoch(), 0);
        state.resume_recording().unwrap();
        assert_ne!(state.capture_epoch(), initial);
        assert_eq!(state.mic_gap_seconds(), 1.35);
        state.stop_recording();
        assert_eq!(state.capture_epoch(), 0);
    }

    #[test]
    fn pause_drops_chunks_and_stop_closes_the_channel() {
        let state = RecordingState::new();
        let (tx, mut rx) = mpsc::unbounded_channel();
        state.set_audio_sender(tx);
        state.start_recording().unwrap();

        state.send_audio_chunk(chunk()).unwrap();
        state.pause_recording().unwrap();
        assert!(state.pause_recording().is_err());
        state.send_audio_chunk(chunk()).unwrap();
        state.resume_recording().unwrap();
        state.send_audio_chunk(chunk()).unwrap();
        state.stop_recording();

        let mut received = 0;
        while rx.try_recv().is_ok() {
            received += 1;
        }
        assert_eq!(received, 2);
        assert!(rx.is_closed());
        assert!(state.send_audio_chunk(chunk()).is_err());
    }

    #[test]
    fn begin_stopping_save_freezes_new_admission_while_allowing_flushed_tails_and_discard_blocks_all(
    ) {
        let state = RecordingState::new();
        let (tx, mut rx) = mpsc::unbounded_channel();
        state.set_audio_sender(tx);
        state.start_recording().unwrap();
        assert!(state.is_admitting_capture());
        assert!(!state.is_discarding());

        // Active chunk admitted normally.
        state.send_audio_chunk(chunk()).unwrap();
        // Freeze admission for save teardown: new callbacks drop silently while flushed tails pass.
        state.begin_stopping_save();
        assert!(!state.is_admitting_capture());
        assert_eq!(state.capture_epoch(), 0);
        state.send_audio_chunk(chunk()).unwrap(); // dropped
        state.send_flushed_tail_chunk(chunk()).unwrap(); // admitted

        // Closing via `stop_recording` rejects both live and flushed tails.
        state.stop_recording();
        assert!(state.send_audio_chunk(chunk()).is_err());
        assert!(state.send_flushed_tail_chunk(chunk()).is_err());

        let mut received = 0;
        while rx.try_recv().is_ok() {
            received += 1;
        }
        assert_eq!(received, 2, "expected 1 active chunk + 1 flushed tail only");

        // Discard immediately closes channel and marks `is_discarding`, rejecting tail flushes.
        let state_discard = RecordingState::new();
        let (tx_d, mut rx_d) = mpsc::unbounded_channel();
        state_discard.set_audio_sender(tx_d);
        state_discard.start_recording().unwrap();
        state_discard.begin_discarding();
        assert!(state_discard.is_discarding());
        assert!(!state_discard.is_admitting_capture());
        assert_eq!(
            state_discard
                .active_capture_epoch_flag()
                .load(Ordering::Acquire),
            0
        );
        assert!(state_discard.send_flushed_tail_chunk(chunk()).is_err());
        assert!(rx_d.try_recv().is_err());
        assert!(rx_d.is_closed());
    }

    #[test]
    fn active_capture_epoch_flag_tracks_admitting_lifecycle_and_empty_slot_ids_are_unique() {
        let state = RecordingState::new();
        let epoch_flag = state.active_capture_epoch_flag();
        assert_eq!(epoch_flag.load(Ordering::Acquire), 0);

        state.start_recording().unwrap();
        assert_eq!(epoch_flag.load(Ordering::Acquire), 0);

        let (tx, _rx) = mpsc::unbounded_channel();
        state.set_audio_sender(tx);
        let ep1 = epoch_flag.load(Ordering::Acquire);
        assert_eq!(ep1, 1);
        assert_eq!(state.capture_epoch(), 1);

        state.pause_recording().unwrap();
        assert_eq!(epoch_flag.load(Ordering::Acquire), 0);
        assert_eq!(state.capture_epoch(), 0);

        state.resume_recording().unwrap();
        let ep2 = epoch_flag.load(Ordering::Acquire);
        assert_eq!(ep2, 2);
        assert_eq!(state.capture_epoch(), 2);

        state.begin_stopping_save();
        assert_eq!(epoch_flag.load(Ordering::Acquire), 0);
        assert_eq!(state.capture_epoch(), 0);

        state.stop_recording();
        assert_eq!(epoch_flag.load(Ordering::Acquire), 0);

        let e1 = StreamErrorEvent::empty_slot("first failed switch");
        let e2 = StreamErrorEvent::empty_slot("second failed switch");
        assert_ne!(e1.provenance, e2.provenance);
        assert!(matches!(
            e1.provenance,
            ErrorProvenance::EmptySlotRequest(_)
        ));
        assert!(matches!(
            e2.provenance,
            ErrorProvenance::EmptySlotRequest(_)
        ));
    }
}
