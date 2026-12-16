//! `AudioCapture` runs on the capture callback thread (Windows WASAPI mic, cpal, or loopback):
//! mono, resample to 48 kHz, tag with per-source stream generation, then hand raw linear
//! `AudioChunk`s to the pipeline channel (where AEC3 and `MicProcessor` run in order).

use log::{debug, error, info, warn};
use rubato::{
    Resampler, SincFixedIn, SincInterpolationParameters, SincInterpolationType, WindowFunction,
};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use super::audio_processing::audio_to_mono;
use super::devices::AudioDevice;
use super::mic_processing::is_headset_mic;
use super::pipeline::PIPELINE_SAMPLE_RATE;
use super::recording_state::{
    AudioChunk, AudioError, DeviceType, MicChunkPolicy, RecordingState, StreamErrorEvent,
};

/// Fixed input block for the persistent capture resampler.
const RESAMPLER_CHUNK_SIZE: usize = 512;

fn build_resampler(from_rate: u32) -> Option<SincFixedIn<f32>> {
    let ratio = PIPELINE_SAMPLE_RATE as f64 / from_rate as f64;
    let (sinc_len, interpolation, oversampling_factor) = if ratio >= 2.0 || ratio <= 0.5 {
        (512, SincInterpolationType::Cubic, 512)
    } else if ratio >= 1.5 {
        (384, SincInterpolationType::Cubic, 384)
    } else if ratio > 1.0 {
        (256, SincInterpolationType::Linear, 256)
    } else {
        (384, SincInterpolationType::Linear, 384)
    };
    let params = SincInterpolationParameters {
        sinc_len,
        f_cutoff: 0.95,
        interpolation,
        oversampling_factor,
        window: WindowFunction::BlackmanHarris2,
    };
    match SincFixedIn::<f32>::new(ratio, 2.0, params, RESAMPLER_CHUNK_SIZE, 1) {
        Ok(resampler) => Some(resampler),
        Err(e) => {
            warn!(
                "Failed to create persistent resampler ({} Hz): {}",
                from_rate, e
            );
            None
        }
    }
}

/// Compare the first sample's device time with the end of the previous packet.
#[derive(Clone, Default)]
struct PacketClock {
    epoch: u32,
    next: Duration,
}

impl PacketClock {
    fn observe(&mut self, epoch: u32, start: Duration, length: Duration) -> Option<Duration> {
        let gap = start.saturating_sub(self.next);
        let same_sequence = self.epoch == epoch && epoch != 0;
        self.epoch = epoch;
        let packet_end = start + length;
        self.next = if same_sequence {
            self.next.max(packet_end)
        } else {
            packet_end
        };
        // Ignore small timestamp jitter. Each packet becomes the next baseline,
        // so a reported discontinuity counts once.
        (same_sequence && gap >= Duration::from_millis(250)).then_some(gap)
    }
}

/// Maximum flush iterations when zero-padding `SincFixedIn` at stream teardown.
const MAX_FLUSH_BLOCKS: usize = 64;

struct ResamplerState {
    resampler: Option<SincFixedIn<f32>>,
    input_buffer: Vec<f32>,
    epoch: u32,
    in_samples_epoch: u64,
    out_samples_epoch: u64,
    /// Microphone isolation/headset policy captured while admitting samples in the current epoch,
    /// preserved when flushing the outgoing epoch's tail at pause or stop boundaries.
    last_policy: Option<MicChunkPolicy>,
}

impl ResamplerState {
    fn new(from_rate: u32, needs_resampling: bool, initial_epoch: u32) -> Self {
        let resampler = if needs_resampling {
            build_resampler(from_rate)
        } else {
            None
        };
        Self {
            resampler,
            input_buffer: Vec::with_capacity(RESAMPLER_CHUNK_SIZE * 2),
            epoch: initial_epoch,
            in_samples_epoch: 0,
            out_samples_epoch: 0,
            last_policy: None,
        }
    }

    fn has_buffered_state(&self) -> bool {
        !self.input_buffer.is_empty()
            || self.in_samples_epoch > 0
            || self.out_samples_epoch > 0
            || self.epoch != 0
            || self.last_policy.is_some()
    }

    fn reset(&mut self, from_rate: u32, needs_resampling: bool, new_epoch: u32) {
        self.input_buffer.clear();
        self.in_samples_epoch = 0;
        self.out_samples_epoch = 0;
        self.epoch = new_epoch;
        self.last_policy = None;
        if needs_resampling {
            if let Some(resampler) = self.resampler.as_mut() {
                resampler.reset();
            } else {
                self.resampler = build_resampler(from_rate);
            }
        }
    }
}

struct CaptureInner {
    device: Arc<AudioDevice>,
    state: Arc<RecordingState>,
    sample_rate: u32,
    channels: u16,
    chunk_counter: AtomicU64,
    device_type: DeviceType,
    generation: u64,
    /// Immutable headset classification for this microphone stream (captured at stream open so
    /// a later swap to a webcam never retroactively re-classifies queued headset chunks).
    is_headset: bool,
    /// Per-stream isolation policy handle (strictly immutable on Windows; updated live on
    /// non-Windows only for the currently installed active stream).
    mic_isolated: Arc<AtomicBool>,
    needs_resampling: bool,
    /// Persistent resampler + epoch-scoped counters so filter history never crosses pause/resume
    /// boundaries and active teardown flushes remaining buffered audio + filter delay.
    resampler: Mutex<ResamplerState>,
}

impl CaptureInner {
    fn current_mic_policy(&self) -> Option<MicChunkPolicy> {
        (self.device_type == DeviceType::Microphone).then(|| MicChunkPolicy {
            isolated: self.mic_isolated.load(Ordering::Relaxed),
            is_headset: self.is_headset,
        })
    }

    fn reset_resampler_if_dirty(&self) {
        if !self.needs_resampling {
            return;
        }
        if let Ok(mut rs) = self.resampler.lock() {
            if rs.has_buffered_state() {
                rs.reset(self.sample_rate, self.needs_resampling, 0);
            }
        }
    }

    /// Handles a callback arriving while capture admission is frozen (paused, stopping-save,
    /// stopped, or discarding) WITHOUT touching incoming callback samples.
    fn handle_inactive_callback(&self) {
        if !self.needs_resampling {
            return;
        }
        if self.state.is_recording() && !self.state.is_discarding() {
            // Paused or stopping-save: lazily flush any already-admitted pre-pause / pre-stop
            // active epoch buffered in `rs` (pure zero-padding), then immediately reset `rs`.
            self.flush();
        } else {
            self.reset_resampler_if_dirty();
        }
    }

    /// Sends one chunk into the pipeline channel without invoking `report_error` while any
    /// `CaptureInner` mutex is held.
    fn try_send_chunk(
        &self,
        mono: Vec<f32>,
        mic_policy: Option<MicChunkPolicy>,
        allow_tail_channel: bool,
    ) -> Option<AudioError> {
        if mono.is_empty() {
            return None;
        }
        let chunk_id = self.chunk_counter.fetch_add(1, Ordering::SeqCst);
        let mic_policy = mic_policy.or_else(|| self.current_mic_policy());
        let audio_chunk = AudioChunk {
            data: mono,
            device_type: self.device_type.clone(),
            generation: self.generation,
            mic_policy,
        };

        let result = if allow_tail_channel {
            self.state.send_flushed_tail_chunk(audio_chunk)
        } else {
            self.state.send_audio_chunk(audio_chunk)
        };
        if let Err(e) = result {
            let message = e.to_string();
            if message.contains("Audio pipeline not ready") {
                debug!("Audio pipeline not ready yet, skipping chunk {}", chunk_id);
                return None;
            }
            warn!("Failed to send audio chunk: {}", message);
            let error = if message.contains("channel closed") {
                AudioError::ChannelClosed
            } else {
                AudioError::ProcessingFailed
            };
            return Some(error);
        }
        None
    }

    /// Zero-pads and drains the remaining output samples (`in_samples_epoch -> expected_out`) of
    /// an outgoing active epoch without ever reading any incoming paused/post-stop data.
    fn drain_tail_locked(&self, rs: &mut ResamplerState) -> (Vec<f32>, Option<MicChunkPolicy>) {
        if rs.in_samples_epoch == 0 {
            return (Vec::new(), None);
        }
        let policy = rs.last_policy.or_else(|| self.current_mic_policy());
        if rs.resampler.is_none() {
            let leftover = std::mem::take(&mut rs.input_buffer);
            let flushed = if leftover.is_empty() {
                Vec::new()
            } else {
                super::audio_processing::resample_audio(
                    &leftover,
                    self.sample_rate,
                    PIPELINE_SAMPLE_RATE,
                )
            };
            return (flushed, policy);
        }

        let expected_out = ((rs.in_samples_epoch as f64 * PIPELINE_SAMPLE_RATE as f64)
            / f64::from(self.sample_rate))
        .round() as u64;
        let remaining = expected_out.saturating_sub(rs.out_samples_epoch) as usize;
        let mut flushed = Vec::with_capacity(remaining);
        if remaining > 0 {
            for _ in 0..MAX_FLUSH_BLOCKS {
                if flushed.len() >= remaining {
                    break;
                }
                if rs.input_buffer.len() < RESAMPLER_CHUNK_SIZE {
                    rs.input_buffer.resize(RESAMPLER_CHUNK_SIZE, 0.0);
                }
                let block: Vec<f32> = rs.input_buffer.drain(..RESAMPLER_CHUNK_SIZE).collect();
                let res = rs
                    .resampler
                    .as_mut()
                    .expect("checked Some above")
                    .process(&[block], None);
                match res {
                    Ok(mut waves_out) => {
                        let Some(channel) = waves_out.pop() else {
                            break;
                        };
                        if channel.is_empty() {
                            break;
                        }
                        let need = remaining - flushed.len();
                        let take = channel.len().min(need);
                        flushed.extend_from_slice(&channel[..take]);
                        rs.out_samples_epoch += take as u64;
                    }
                    Err(e) => {
                        warn!("Persistent resampler flush failed: {}", e);
                        break;
                    }
                }
            }
        }
        (flushed, policy)
    }

    /// Drains any already-admitted pre-pause/pre-stop active-epoch tail when eligible
    /// (`is_recording() && !is_discarding() && in_samples_epoch > 0`), then immediately resets
    /// `rs` so no buffered input or FIR history can cross a pause, stop, or discard boundary.
    fn drain_if_eligible_and_reset_locked(
        &self,
        rs: &mut ResamplerState,
        deferred_errors: &mut Vec<AudioError>,
    ) {
        if self.state.is_recording() && !self.state.is_discarding() && rs.in_samples_epoch > 0 {
            let (tail, policy) = self.drain_tail_locked(rs);
            rs.reset(self.sample_rate, self.needs_resampling, 0);
            if let Some(err) = self.try_send_chunk(tail, policy, true) {
                deferred_errors.push(err);
            }
        } else if rs.has_buffered_state() {
            rs.reset(self.sample_rate, self.needs_resampling, 0);
        }
    }

    fn process_resampled_and_emit_with_hook(
        &self,
        mono: Vec<f32>,
        before_epoch_read: impl FnOnce(),
    ) {
        let mut deferred_errors: Vec<AudioError> = Vec::new();
        {
            let Ok(mut rs) = self.resampler.lock() else {
                if !self.state.is_admitting_capture() {
                    return;
                }
                let resampled = super::audio_processing::resample_audio(
                    &mono,
                    self.sample_rate,
                    PIPELINE_SAMPLE_RATE,
                );
                if let Some(err) = self.try_send_chunk(resampled, None, false) {
                    self.state.report_error(err);
                }
                return;
            };

            // Re-check admission INSIDE the resampler mutex so no callback racing
            // `begin_stopping_save()` or `pause_recording()` can ever sneak samples into `rs`.
            if !self.state.is_admitting_capture() {
                self.drain_if_eligible_and_reset_locked(&mut rs, &mut deferred_errors);
            } else {
                before_epoch_read();
                let current_epoch = self.state.capture_epoch();
                if current_epoch == 0 {
                    // Pause or stop raced between `is_admitting_capture()` and `capture_epoch()`:
                    // drain any already-admitted pre-pause/pre-stop tail BEFORE resetting `rs` so
                    // buffered speech is never destroyed while `mono` is still rejected cleanly.
                    self.drain_if_eligible_and_reset_locked(&mut rs, &mut deferred_errors);
                } else {
                    if rs.epoch != current_epoch {
                        // Zero-callback pause/resume: finalize and flush the outgoing active epoch
                        // FIRST using pure zero-padding (never touching the new epoch's `mono`),
                        // then immediately reset `rs` so ZERO FIR history crosses the boundary.
                        if rs.in_samples_epoch > 0
                            && self.state.is_recording()
                            && !self.state.is_discarding()
                        {
                            let (tail, policy) = self.drain_tail_locked(&mut rs);
                            if let Some(err) = self.try_send_chunk(tail, policy, true) {
                                deferred_errors.push(err);
                            }
                        }
                        rs.reset(self.sample_rate, self.needs_resampling, current_epoch);
                    }

                    let chunk_policy = self.current_mic_policy();
                    rs.last_policy = chunk_policy;

                    if rs.resampler.is_none() {
                        let resampled = super::audio_processing::resample_audio(
                            &mono,
                            self.sample_rate,
                            PIPELINE_SAMPLE_RATE,
                        );
                        if let Some(err) = self.try_send_chunk(resampled, chunk_policy, true) {
                            deferred_errors.push(err);
                        }
                    } else {
                        rs.in_samples_epoch += mono.len() as u64;
                        rs.input_buffer.extend_from_slice(&mono);
                        let mut output = Vec::new();
                        while rs.input_buffer.len() >= RESAMPLER_CHUNK_SIZE {
                            let block: Vec<f32> =
                                rs.input_buffer.drain(..RESAMPLER_CHUNK_SIZE).collect();
                            let res = rs
                                .resampler
                                .as_mut()
                                .expect("checked Some above")
                                .process(&[block], None);
                            match res {
                                Ok(mut waves_out) => {
                                    if let Some(channel) = waves_out.pop() {
                                        // `SincFixedIn` initializes `last_index = -(sinc_len / 2)`
                                        // so output sample 0 already aligns with input sample 0;
                                        // its `output_delay()` is trailing lookahead flushed at
                                        // pause and teardown boundaries.
                                        output.extend_from_slice(&channel);
                                        rs.out_samples_epoch += channel.len() as u64;
                                    }
                                }
                                Err(e) => {
                                    warn!("Persistent resampler failed: {}", e);
                                    break;
                                }
                            }
                        }
                        // Send while holding `rs` lock (via tail-allowed path since admission was
                        // already verified inside this lock) so a racing pause/stop flush strictly
                        // orders the remaining tail AFTER this already-admitted block.
                        if let Some(err) = self.try_send_chunk(output, chunk_policy, true) {
                            deferred_errors.push(err);
                        }
                    }
                }
            }
        }
        for err in deferred_errors {
            self.state.report_error(err);
        }
    }

    /// Flushes any already-admitted resampler tail belonging to a prior epoch (`rs.epoch !=
    /// current_epoch`) without touching incoming pre-resume packet data, then resets filter state.
    fn flush_if_prior_epoch(&self, current_epoch: u32) {
        if !self.needs_resampling {
            return;
        }
        let mut deferred_errors = Vec::new();
        {
            let Ok(mut rs) = self.resampler.lock() else {
                return;
            };
            if rs.epoch != current_epoch && rs.has_buffered_state() {
                self.drain_if_eligible_and_reset_locked(&mut rs, &mut deferred_errors);
            }
        }
        for err in deferred_errors {
            self.state.report_error(err);
        }
    }

    /// Idempotently flushes any already-admitted buffered samples and `SincFixedIn::output_delay()`
    /// tail for the outgoing active capture epoch, then immediately resets filter state.
    /// Strict no-op when stopped, discarded, or when no active samples are buffered (including
    /// paused teardown after pause already flushed).
    fn flush(&self) {
        if !self.needs_resampling {
            return;
        }
        if !self.state.is_recording() || self.state.is_discarding() {
            self.reset_resampler_if_dirty();
            return;
        }

        let mut deferred_errors = Vec::new();
        {
            let Ok(mut rs) = self.resampler.lock() else {
                return;
            };
            self.drain_if_eligible_and_reset_locked(&mut rs, &mut deferred_errors);
        }

        for err in deferred_errors {
            self.state.report_error(err);
        }
    }
}

impl Drop for CaptureInner {
    fn drop(&mut self) {
        self.flush();
    }
}

/// Returns `true` when a CPAL input callback packet originated before the active capture epoch
/// started (or cannot be proven post-resume on an epoch transition when a driver supplies
/// zero-latency dummy timestamps), ensuring delayed pre-resume FIFO audio never leaks across
/// pause/resume on selected render endpoints (`SystemSource::Endpoint`) or CPAL microphones.
pub(crate) fn cpal_packet_predates_epoch(
    now: Instant,
    epoch_start: Instant,
    callback_latency: Duration,
    packet_duration: Duration,
    was_same_epoch: bool,
) -> bool {
    let elapsed_in_epoch = now.saturating_duration_since(epoch_start);
    let capture_age = callback_latency.saturating_add(packet_duration);
    if elapsed_in_epoch < capture_age {
        return true;
    }
    if !was_same_epoch && (elapsed_in_epoch < packet_duration || callback_latency.is_zero()) {
        return true;
    }
    false
}

/// Per-device capture processor, called from the WASAPI / cpal callback.
#[derive(Clone)]
pub struct AudioCapture {
    clock: PacketClock,
    clock_origin: Option<cpal::StreamInstant>,
    monotonic_origin: Option<Instant>,
    /// Last active capture epoch seen by CPAL callbacks (initialized to `0` — invalidated — so
    /// the first packet after start or resume must prove it was captured strictly after
    /// `RecordingState::epoch_started_at()`).
    cpal_last_epoch: u32,
    inner: Arc<CaptureInner>,
    /// Optional recovery channel for runtime capture failures (mic and system), tagged with this
    /// stream's immutable generation.
    stream_error_tx: Option<tokio::sync::mpsc::UnboundedSender<StreamErrorEvent>>,
}

impl AudioCapture {
    pub fn new(
        device: Arc<AudioDevice>,
        state: Arc<RecordingState>,
        sample_rate: u32,
        channels: u16,
        device_type: DeviceType,
    ) -> Self {
        let initial_isolated =
            device_type == DeviceType::Microphone && state.is_mic_isolation_active();
        Self::new_with_isolation(
            device,
            state,
            sample_rate,
            channels,
            device_type,
            Arc::new(AtomicBool::new(initial_isolated)),
        )
    }

    pub fn new_with_isolation(
        device: Arc<AudioDevice>,
        state: Arc<RecordingState>,
        sample_rate: u32,
        channels: u16,
        device_type: DeviceType,
        mic_isolated: Arc<AtomicBool>,
    ) -> Self {
        let generation = state.next_stream_generation(&device_type);
        Self::new_with_isolation_and_generation(
            device,
            state,
            sample_rate,
            channels,
            device_type,
            mic_isolated,
            generation,
        )
    }

    pub fn new_with_isolation_and_generation(
        device: Arc<AudioDevice>,
        state: Arc<RecordingState>,
        sample_rate: u32,
        channels: u16,
        device_type: DeviceType,
        mic_isolated: Arc<AtomicBool>,
        generation: u64,
    ) -> Self {
        let needs_resampling = sample_rate != PIPELINE_SAMPLE_RATE;
        let is_headset = device_type == DeviceType::Microphone && is_headset_mic(&device.name);
        let initial_epoch = state.capture_epoch();
        info!(
            "[{:?} gen={}] '{}' captures at {} Hz, {} ch{}",
            device_type,
            generation,
            device.name,
            sample_rate,
            channels,
            if needs_resampling {
                " (resampling to 48 kHz)"
            } else {
                ""
            }
        );

        let resampler = ResamplerState::new(sample_rate, needs_resampling, initial_epoch);

        Self {
            clock: PacketClock::default(),
            clock_origin: None,
            monotonic_origin: None,
            cpal_last_epoch: 0,
            inner: Arc::new(CaptureInner {
                device,
                state,
                sample_rate,
                channels,
                chunk_counter: AtomicU64::new(0),
                device_type,
                generation,
                is_headset,
                mic_isolated,
                needs_resampling,
                resampler: Mutex::new(resampler),
            }),
            stream_error_tx: None,
        }
    }

    pub fn generation(&self) -> u64 {
        self.inner.generation
    }

    pub fn set_error_sender(
        &mut self,
        sender: tokio::sync::mpsc::UnboundedSender<StreamErrorEvent>,
    ) {
        self.stream_error_tx = Some(sender);
    }

    /// Idempotently flushes any buffered capture-resampler tail for the active capture epoch.
    /// Automatically called when the last clone of this capture drops on stream teardown.
    pub fn flush(&self) {
        self.inner.flush();
    }

    /// A microphone delivers continuously. Render loopback can omit silent packets by design.
    pub fn process_device_packet(&mut self, data: &[f32], info: &cpal::InputCallbackInfo) {
        let timestamp = info.timestamp();
        let callback_latency = timestamp
            .callback
            .duration_since(&timestamp.capture)
            .unwrap_or_default();
        self.process_device_packet_at(data, callback_latency, Some(timestamp), Instant::now());
    }

    pub(crate) fn process_device_packet_at(
        &mut self,
        data: &[f32],
        callback_latency: Duration,
        timestamp: Option<cpal::InputStreamTimestamp>,
        now: Instant,
    ) {
        if !self.inner.state.is_admitting_capture() {
            self.cpal_last_epoch = 0;
            self.inner.handle_inactive_callback();
            return;
        }
        let current_epoch = self.inner.state.capture_epoch();
        if current_epoch == 0 {
            self.cpal_last_epoch = 0;
            self.inner.handle_inactive_callback();
            return;
        }
        if data.is_empty() {
            return;
        }

        let channels = usize::from(self.inner.channels).max(1);
        let frames = data.len() / channels;
        let packet_duration = if self.inner.sample_rate > 0 {
            Duration::from_secs_f64(frames as f64 / f64::from(self.inner.sample_rate))
        } else {
            Duration::ZERO
        };

        let was_same_epoch = self.cpal_last_epoch == current_epoch;
        self.cpal_last_epoch = current_epoch;

        if let Some(epoch_start) = self.inner.state.epoch_started_at() {
            if cpal_packet_predates_epoch(
                now,
                epoch_start,
                callback_latency,
                packet_duration,
                was_same_epoch,
            ) {
                self.inner.flush_if_prior_epoch(current_epoch);
                return;
            }
        } else if !was_same_epoch {
            self.inner.flush_if_prior_epoch(current_epoch);
            return;
        }

        if self.inner.device_type == DeviceType::Microphone {
            if let Some(ts) = timestamp {
                self.observe_mic_packet(frames, ts);
            }
        }
        self.process_audio_data(data);
    }

    /// Mono microphone packet from the Windows WASAPI capture thread (already downmixed to mono).
    #[cfg_attr(not(windows), allow(dead_code))]
    pub fn process_mono_mic_packet(&mut self, samples: &[f32]) {
        if self.inner.device_type == DeviceType::Microphone && !samples.is_empty() {
            let now = Instant::now();
            let origin = *self.monotonic_origin.get_or_insert(now);
            let start = now.saturating_duration_since(origin);
            let length =
                Duration::from_secs_f64(samples.len() as f64 / f64::from(self.inner.sample_rate));
            if let Some(gap) = self
                .clock
                .observe(self.inner.state.capture_epoch(), start, length)
            {
                let end = self
                    .inner
                    .state
                    .get_active_recording_duration()
                    .unwrap_or_default();
                if gap.as_secs_f64() <= end + length.as_secs_f64() {
                    self.inner.state.record_mic_gap(gap);
                    warn!(
                        "Microphone capture gap: device={} duration={:.3}s estimated recording interval={:.3}..{:.3}s",
                        self.inner.device.name,
                        gap.as_secs_f64(),
                        (end - gap.as_secs_f64()).max(0.0),
                        end
                    );
                }
            }
        }
        self.process_audio_data(samples);
    }

    fn observe_mic_packet(&mut self, frames: usize, timestamp: cpal::InputStreamTimestamp) {
        let origin = self.clock_origin.get_or_insert(timestamp.capture);
        let Some(start) = timestamp.capture.duration_since(origin) else {
            self.clock_origin = None;
            self.clock = PacketClock::default();
            return;
        };
        let length = Duration::from_secs_f64(frames as f64 / f64::from(self.inner.sample_rate));
        let Some(gap) = self
            .clock
            .observe(self.inner.state.capture_epoch(), start, length)
        else {
            return;
        };
        let latency = timestamp
            .callback
            .duration_since(&timestamp.capture)
            .unwrap_or_default();
        let end = self
            .inner
            .state
            .get_active_recording_duration()
            .unwrap_or_default()
            - latency.as_secs_f64();
        // A driver clock jump can exceed the entire recording. Only report intervals
        // that fit inside active capture, allowing a packet of timing uncertainty.
        if gap.as_secs_f64() <= end + length.as_secs_f64() {
            self.inner.state.record_mic_gap(gap);
            warn!("Microphone capture gap: device={} duration={:.3}s estimated recording interval={:.3}..{:.3}s", self.inner.device.name, gap.as_secs_f64(), (end - gap.as_secs_f64()).max(0.0), end);
        }
    }

    /// Process one capture callback buffer.
    pub fn process_audio_data(&self, data: &[f32]) {
        self.process_audio_data_internal(data, || {});
    }

    #[cfg(test)]
    pub(crate) fn process_audio_data_with_before_epoch_hook(
        &self,
        data: &[f32],
        before_epoch_read: impl FnOnce(),
    ) {
        self.process_audio_data_internal(data, before_epoch_read);
    }

    fn process_audio_data_internal(&self, data: &[f32], before_epoch_read: impl FnOnce()) {
        // Reject inactive, paused, or stopping-save callbacks BEFORE downmixing or feeding the
        // resampler so paused or post-stop audio can NEVER enter FIR filter history or the
        // pipeline. Any already-admitted pre-pause/pre-stop active tail flushes with pure
        // zero-padding and resets `ResamplerState` immediately.
        if !self.inner.state.is_admitting_capture() {
            self.inner.handle_inactive_callback();
            return;
        }
        let current_epoch = self.inner.state.capture_epoch();
        if current_epoch == 0 {
            self.inner.handle_inactive_callback();
            return;
        }

        let mono = if self.inner.channels > 1 {
            audio_to_mono(data, self.inner.channels)
        } else {
            data.to_vec()
        };

        if self.inner.needs_resampling {
            self.inner
                .process_resampled_and_emit_with_hook(mono, before_epoch_read);
        } else if let Some(err) = self.inner.try_send_chunk(mono, None, false) {
            self.inner.state.report_error(err);
        }
    }

    /// Map a cpal stream error onto `AudioError` and report it (or schedule stream recovery).
    pub fn handle_stream_error(&self, error: cpal::StreamError) {
        error!(
            "Audio stream error for {} (gen={}): {}",
            self.inner.device.name, self.inner.generation, error
        );
        if let Some(tx) = &self.stream_error_tx {
            warn!(
                "Scheduling {:?} audio recovery after stream error for '{}' (gen={}): {}",
                self.inner.device_type, self.inner.device.name, self.inner.generation, error
            );
            let _ = tx.send(StreamErrorEvent::for_stream(
                self.inner.generation,
                error.to_string(),
            ));
            return;
        }
        let error_str = error.to_string().to_lowercase();
        let audio_error = if [
            "device is no longer available",
            "device not found",
            "device disconnected",
            "no such device",
            "device unavailable",
            "device removed",
        ]
        .iter()
        .any(|needle| error_str.contains(needle))
        {
            warn!("Device disconnect detected for: {}", self.inner.device.name);
            AudioError::DeviceDisconnected
        } else if error_str.contains("permission") || error_str.contains("access denied") {
            AudioError::PermissionDenied
        } else if error_str.contains("channel closed") {
            AudioError::ChannelClosed
        } else {
            AudioError::StreamFailed
        };
        self.inner.state.report_error(audio_error);
    }

    /// A non-cpal source (Chrome or all-system loopback) stopped delivering audio.
    pub fn report_source_ended(&self, message: &str) {
        error!(
            "Audio source '{}' ended (gen={}): {}",
            self.inner.device.name, self.inner.generation, message
        );
        if let Some(tx) = &self.stream_error_tx {
            let _ = tx.send(StreamErrorEvent::for_stream(
                self.inner.generation,
                message.to_string(),
            ));
            return;
        }
        self.inner.state.report_error(AudioError::AppAudioEnded);
    }
}

#[cfg(test)]
mod packet_clock_tests {
    use super::*;

    #[test]
    fn counts_a_hole_once_and_accepts_delayed_or_coalesced_packets() {
        let mut clock = PacketClock::default();
        let ms = Duration::from_millis;
        // Identical hardware timeline for immediate or delayed delivery.
        assert_eq!(clock.observe(1, ms(0), ms(10)), None);
        assert_eq!(clock.observe(1, ms(10), ms(750)), None);
        assert_eq!(clock.observe(1, ms(760), ms(10)), None);
        assert_eq!(clock.observe(1, ms(1770), ms(10)), Some(ms(1000)));
        assert_eq!(clock.observe(1, ms(1780), ms(10)), None);
        assert_eq!(clock.observe(1, ms(1791), ms(10)), None);
        assert_eq!(clock.observe(1, ms(770), ms(10)), None);
        assert_eq!(clock.observe(1, ms(1801), ms(10)), None);
    }

    #[test]
    fn prestart_pause_resume_and_device_swap_start_new_sequences() {
        let mut clock = PacketClock::default();
        let ms = Duration::from_millis;
        assert_eq!(clock.observe(0, ms(0), ms(10)), None);
        assert_eq!(clock.observe(1, ms(950), ms(10)), None);
        assert_eq!(clock.observe(0, ms(960), ms(10)), None);
        assert_eq!(clock.observe(2, ms(2900), ms(10)), None);
        // A pause/resume may deliver no callbacks at all.
        assert_eq!(clock.observe(3, ms(4500), ms(10)), None);
        let mut replacement = PacketClock::default();
        assert_eq!(replacement.observe(3, ms(9000), ms(10)), None);
    }
}

#[cfg(test)]
mod resampler_lifecycle_tests {
    use super::*;
    use crate::audio::devices::DeviceType as HardwareDeviceType;
    use crate::audio::pipeline::{AudioPipeline, PipelineConfig, PipelineOutputs};
    use tokio::sync::mpsc;

    #[tokio::test]
    async fn paused_microphone_audio_never_leaks_through_capture_resampler() {
        // Finding 1 regression test:
        // Production config (`enable_mic_processor: true` + `enable_aec: true`) at 16 kHz,
        // 44.1 kHz, and 48 kHz in BOTH open-room and isolated headset modes:
        //   200 ms silence -> pause -> 500 ms 800 Hz tone -> resume -> 200 ms silence -> stop
        // Recorded output peak MUST be exact `0.0` in all 6 combinations!
        for &rate in &[16_000u32, 44_100, 48_000] {
            for &(mode_label, isolated, device_name) in &[
                ("open_room", false, "Microphone (Logitech BRIO)"),
                ("isolated", true, "Headset (Jabra Evolve 65 SE)"),
            ] {
                let state = RecordingState::new();
                state.set_mic_isolation(isolated);
                state.set_active_mic_is_headset(isolated);
                state.start_recording().unwrap();

                let (tx, rx) = mpsc::unbounded_channel();
                state.set_audio_sender(tx);
                let (rec_tx, mut rec_rx) = mpsc::unbounded_channel();

                let pipeline = AudioPipeline::new(
                    rx,
                    PIPELINE_SAMPLE_RATE,
                    PipelineConfig {
                        enable_aec: true,
                        aec_dsp_reset: Some(state.aec_dsp_reset_flag()),
                        mic_isolation: Some(state.mic_isolation_flag()),
                        active_mic_is_headset: Some(state.active_mic_is_headset_flag()),
                        enable_mic_processor: true,
                    },
                    PipelineOutputs {
                        recording: Some(rec_tx),
                        live: None,
                        levels: None,
                    },
                );
                let handle = tokio::spawn(pipeline.run());

                let device = Arc::new(AudioDevice::new(
                    device_name.to_string(),
                    HardwareDeviceType::Input,
                ));
                let capture = AudioCapture::new_with_isolation(
                    device,
                    Arc::clone(&state),
                    rate,
                    1,
                    DeviceType::Microphone,
                    Arc::new(AtomicBool::new(isolated)),
                );

                let pkt = (rate / 100) as usize; // 10 ms packets
                let silence_200ms = vec![0.0f32; (rate as usize * 200) / 1000];
                let tone_500ms: Vec<f32> = (0..(rate as usize * 500) / 1000)
                    .map(|i| (std::f32::consts::TAU * 800.0 * i as f32 / rate as f32).sin() * 0.5)
                    .collect();

                for chunk in silence_200ms.chunks(pkt) {
                    capture.process_audio_data(chunk);
                }
                state.pause_recording().unwrap();
                for chunk in tone_500ms.chunks(pkt) {
                    capture.process_audio_data(chunk);
                }
                state.resume_recording().unwrap();
                for chunk in silence_200ms.chunks(pkt) {
                    capture.process_audio_data(chunk);
                }

                // Match `RecordingManager::stop_and_save`: drop capture BEFORE closing channel.
                drop(capture);
                state.stop_recording();

                let stats = handle.await.unwrap();
                let mut recorded = Vec::new();
                while let Some(c) = rec_rx.recv().await {
                    recorded.extend_from_slice(&c.data);
                }
                let peak = recorded.iter().map(|s| s.abs()).fold(0.0f32, f32::max);
                eprintln!(
                    "[Capture pause leak {rate}Hz {mode_label}] aligned={} peak={peak:.8}",
                    stats.aligned_samples
                );
                assert_eq!(
                    peak, 0.0,
                    "{rate} Hz {mode_label}: paused 800 Hz tone leaked into recording (peak={peak})"
                );
            }
        }

        // Also verify zero-callback pause/resume flushes the outgoing pre-pause active epoch
        // FIRST and immediately resets filter state so ZERO FIR history leaks into post-resume
        // silence (exact pre-pause tail preserved + exact 4,800 post-resume zeros).
        for &rate in &[16_000u32, 44_100] {
            let state = RecordingState::new();
            let (tx, mut rx) = mpsc::unbounded_channel();
            state.set_audio_sender(tx);
            state.start_recording().unwrap();
            let device = Arc::new(AudioDevice::new(
                "Microphone (Logitech BRIO)".to_string(),
                HardwareDeviceType::Input,
            ));
            let capture = AudioCapture::new_with_isolation(
                device,
                Arc::clone(&state),
                rate,
                1,
                DeviceType::Microphone,
                Arc::new(AtomicBool::new(false)),
            );
            // Feed < 512 samples of loud pre-pause active tone so it sits inside `input_buffer`,
            // then pause + resume with 0 callbacks during pause, followed by 100 ms silence.
            capture.process_audio_data(&vec![0.8f32; 300]);
            state.pause_recording().unwrap();
            state.resume_recording().unwrap();
            capture.process_audio_data(&vec![0.0f32; (rate as usize * 100) / 1000]);
            drop(capture);
            state.stop_recording();

            let mut all_emitted = Vec::new();
            while let Ok(chunk) = rx.try_recv() {
                all_emitted.extend_from_slice(&chunk.data);
            }
            let expected_pre =
                ((300.0 * f64::from(PIPELINE_SAMPLE_RATE)) / f64::from(rate)).round() as usize;
            assert_eq!(
                all_emitted.len(),
                expected_pre + 4_800,
                "{rate} Hz zero-callback pause/resume lost pre-pause or post-resume samples"
            );
            let pre_peak = all_emitted[..expected_pre]
                .iter()
                .map(|s| s.abs())
                .fold(0.0f32, f32::max);
            let post_peak = all_emitted[expected_pre..]
                .iter()
                .map(|s| s.abs())
                .fold(0.0f32, f32::max);
            assert!(
                pre_peak > 0.5,
                "{rate} Hz pre-pause active tone should be preserved (peak={pre_peak})"
            );
            assert_eq!(
                post_peak, 0.0,
                "{rate} Hz zero-callback pause/resume leaked pre-pause tone across resume (peak={post_peak})"
            );
        }
    }

    #[test]
    fn teardown_flush_preserves_exact_48khz_tail_and_skips_when_paused_or_discarded() {
        // Finding 1 regression test:
        // 100 ms of audio (with a sharp impulse near the end at 95 ms) at 16 kHz, 44.1 kHz, and
        // 48 kHz MUST flush to exact 4,800 samples at 48 kHz with the trailing impulse intact,
        // double-flush must be idempotent, and paused/stopped teardown must flush 0 samples.
        for &rate in &[16_000u32, 44_100, 48_000, 96_000] {
            let state = RecordingState::new();
            let (tx, mut rx) = mpsc::unbounded_channel();
            state.set_audio_sender(tx);
            state.start_recording().unwrap();

            let device = Arc::new(AudioDevice::new(
                "Microphone (Logitech BRIO)".to_string(),
                HardwareDeviceType::Input,
            ));
            let capture = AudioCapture::new_with_isolation(
                device,
                Arc::clone(&state),
                rate,
                1,
                DeviceType::Microphone,
                Arc::new(AtomicBool::new(false)),
            );

            let total_in = (rate as usize * 100) / 1000;
            let start_imp_in = (rate as usize * 5) / 1000;
            let end_imp_in = (rate as usize * 95) / 1000;
            let mut input = vec![0.0f32; total_in];
            input[start_imp_in] = 0.7;
            input[end_imp_in] = 0.8;

            let pkt = (rate / 100) as usize;
            for chunk in input.chunks(pkt) {
                capture.process_audio_data(chunk);
            }
            // Explicit flush + Drop must be idempotent (Drop emits 0 extra samples).
            capture.flush();
            drop(capture);
            state.stop_recording();

            let mut emitted = Vec::new();
            while let Ok(chunk) = rx.try_recv() {
                emitted.extend_from_slice(&chunk.data);
            }
            let (start_peak_idx, start_peak_val) = emitted[..2_400]
                .iter()
                .enumerate()
                .max_by(|(_, a), (_, b)| a.abs().total_cmp(&b.abs()))
                .map(|(i, &v)| (i, v))
                .unwrap();
            let (end_rel_idx, end_peak_val) = emitted[2_400..]
                .iter()
                .enumerate()
                .max_by(|(_, a), (_, b)| a.abs().total_cmp(&b.abs()))
                .map(|(i, &v)| (i, v))
                .unwrap();
            let end_peak_idx = 2_400 + end_rel_idx;
            let expected_start_idx = (48_000usize * 5) / 1000; // 240
            let expected_end_idx = (48_000usize * 95) / 1000; // 4,560
            eprintln!(
                "[Capture teardown flush {rate}Hz] emitted={} \
                 start_peak@{start_peak_idx}={start_peak_val:.4} (expected {expected_start_idx}, err={}) \
                 end_peak@{end_peak_idx}={end_peak_val:.4} (expected {expected_end_idx}, err={})",
                emitted.len(),
                start_peak_idx.abs_diff(expected_start_idx),
                end_peak_idx.abs_diff(expected_end_idx),
            );
            assert_eq!(
                emitted.len(),
                4_800,
                "{rate} Hz teardown dropped tail samples (got {})",
                emitted.len()
            );
            let min_start_peak = if rate > PIPELINE_SAMPLE_RATE {
                0.15
            } else {
                0.30
            };
            let min_end_peak = if rate > PIPELINE_SAMPLE_RATE {
                0.18
            } else {
                0.35
            };
            assert!(
                start_peak_val > min_start_peak,
                "{rate} Hz start impulse lost (peak={start_peak_val})"
            );
            assert!(
                start_peak_idx.abs_diff(expected_start_idx) <= 4,
                "{rate} Hz start impulse landed at {start_peak_idx} instead of ~{expected_start_idx}"
            );
            assert!(
                end_peak_val > min_end_peak,
                "{rate} Hz near-end impulse lost in flushed tail (peak={end_peak_val})"
            );
            assert!(
                end_peak_idx.abs_diff(expected_end_idx) <= 4,
                "{rate} Hz flushed impulse landed at {end_peak_idx} instead of ~{expected_end_idx}"
            );
        }

        // Discarded teardown MUST flush 0 tail samples; paused teardown after pause flush MUST
        // also flush 0 extra tail samples (and reject any paused audio callbacks).
        for &rate in &[16_000u32, 44_100] {
            // 1. Discarded teardown flushes 0 samples.
            {
                let state = RecordingState::new();
                let (tx, mut rx) = mpsc::unbounded_channel();
                state.set_audio_sender(tx);
                state.start_recording().unwrap();
                let device = Arc::new(AudioDevice::new(
                    "Microphone (Logitech BRIO)".to_string(),
                    HardwareDeviceType::Input,
                ));
                let capture = AudioCapture::new_with_isolation(
                    device,
                    Arc::clone(&state),
                    rate,
                    1,
                    DeviceType::Microphone,
                    Arc::new(AtomicBool::new(false)),
                );
                capture.process_audio_data(&vec![0.4f32; 300]);
                assert!(rx.try_recv().is_err(), "expected samples still buffered");
                state.begin_discarding();
                capture.flush();
                drop(capture);

                let mut flushed_samples = 0usize;
                while let Ok(chunk) = rx.try_recv() {
                    flushed_samples += chunk.data.len();
                }
                assert_eq!(
                    flushed_samples, 0,
                    "{rate} Hz discard teardown must flush 0 samples"
                );
            }

            // 2. Pause eagerly flushes pre-pause active tail once; paused callbacks and paused
            //    teardown afterwards flush 0 additional samples.
            {
                let state = RecordingState::new();
                let (tx, mut rx) = mpsc::unbounded_channel();
                state.set_audio_sender(tx);
                state.start_recording().unwrap();
                let device = Arc::new(AudioDevice::new(
                    "Microphone (Logitech BRIO)".to_string(),
                    HardwareDeviceType::Input,
                ));
                let capture = AudioCapture::new_with_isolation(
                    device,
                    Arc::clone(&state),
                    rate,
                    1,
                    DeviceType::Microphone,
                    Arc::new(AtomicBool::new(false)),
                );
                capture.process_audio_data(&vec![0.4f32; 300]);
                assert!(rx.try_recv().is_err(), "expected samples still buffered");

                state.pause_recording().unwrap();
                capture.flush(); // eager pause flush matching RecordingManager::pause_recording()
                let expected_pre =
                    ((300.0 * f64::from(PIPELINE_SAMPLE_RATE)) / f64::from(rate)).round() as usize;
                let mut pause_flushed = 0usize;
                while let Ok(chunk) = rx.try_recv() {
                    pause_flushed += chunk.data.len();
                }
                assert_eq!(pause_flushed, expected_pre);

                // Paused callbacks + paused stop-teardown MUST emit 0 extra samples.
                capture.process_audio_data(&vec![0.9f32; 600]);
                state.begin_stopping_save();
                capture.flush();
                drop(capture);
                state.stop_recording();

                let mut teardown_flushed = 0usize;
                while let Ok(chunk) = rx.try_recv() {
                    teardown_flushed += chunk.data.len();
                }
                assert_eq!(
                    teardown_flushed, 0,
                    "{rate} Hz paused teardown must flush 0 additional samples"
                );
            }
        }
    }

    #[tokio::test]
    async fn stop_admission_freeze_blocks_post_stop_system_audio_during_teardown_stall() {
        // Finding 1 (HIGH) regression test:
        // Simulate a 150 ms mic teardown stall after `begin_stopping_save()` while a concurrent
        // 48 kHz system capture thread continuously pushes non-zero audio exclusively AFTER stop.
        // Verify with BOTH 16 kHz and 44.1 kHz microphones through real `RecordingState`,
        // `AudioPipeline`, and `RecordingSaver` (disk journal):
        //   - Pre-stop 100 ms buffered mic tails STILL flush exact 4,800 samples!
        //   - 0 post-stop system samples reach the pipeline or disk journal (`peak == 0.0`)!
        use crate::audio::recording_saver::{MeetingTarget, RecordingSaver};
        use std::sync::atomic::AtomicBool as StdAtomicBool;

        for &mic_rate in &[16_000u32, 44_100] {
            let tmp_dir = std::env::temp_dir().join(format!(
                "meetily-stop-freeze-{}-{}",
                mic_rate,
                uuid::Uuid::new_v4()
            ));
            std::fs::create_dir_all(&tmp_dir).unwrap();

            let state = RecordingState::new();
            state.start_recording().unwrap();
            let (pipe_tx, pipe_rx) = mpsc::unbounded_channel();
            state.set_audio_sender(pipe_tx);

            let (rec_tx, rec_rx) = mpsc::unbounded_channel();
            let target = MeetingTarget {
                meeting_id: format!("test-stop-freeze-{mic_rate}"),
                meeting_name: "Stop Freeze Test".to_string(),
                folder: tmp_dir.clone(),
            };
            let mut saver = RecordingSaver::start(target, rec_rx).unwrap();

            let pipeline = AudioPipeline::new(
                pipe_rx,
                PIPELINE_SAMPLE_RATE,
                PipelineConfig {
                    enable_aec: false,
                    enable_mic_processor: false,
                    ..PipelineConfig::default()
                },
                PipelineOutputs {
                    recording: Some(rec_tx),
                    live: None,
                    levels: None,
                },
            );
            let pipe_handle = tokio::spawn(pipeline.run());

            let mic_capture = AudioCapture::new_with_isolation(
                Arc::new(AudioDevice::new(
                    "Microphone (Logitech BRIO)".to_string(),
                    HardwareDeviceType::Input,
                )),
                Arc::clone(&state),
                mic_rate,
                1,
                DeviceType::Microphone,
                Arc::new(AtomicBool::new(false)),
            );
            let sys_capture = AudioCapture::new_with_isolation(
                Arc::new(AudioDevice::new(
                    "app:system".to_string(),
                    HardwareDeviceType::Output,
                )),
                Arc::clone(&state),
                PIPELINE_SAMPLE_RATE,
                1,
                DeviceType::System,
                Arc::new(AtomicBool::new(false)),
            );

            // Pre-stop: 100 ms of quiet mic (with an impulse near 95 ms to prove tail flush)
            // + 100 ms of silent system audio.
            let mic_in_len = (mic_rate as usize * 100) / 1000;
            let mut mic_pre = vec![0.0f32; mic_in_len];
            mic_pre[(mic_rate as usize * 95) / 1000] = 0.5;
            let mic_pkt = (mic_rate / 100) as usize;
            for chunk in mic_pre.chunks(mic_pkt) {
                mic_capture.process_audio_data(chunk);
            }
            for _ in 0..10 {
                sys_capture.process_audio_data(&vec![0.0f32; 480]);
            }

            // `RecordingManager::stop_and_save()` freezes ALL capture admission BEFORE stopping
            // streams sequentially!
            state.begin_stopping_save();

            // Spawn a system capture thread generating loud non-zero post-stop audio during a
            // simulated 150 ms mic teardown stall!
            let stop_sys_thread = Arc::new(StdAtomicBool::new(false));
            let stop_flag_clone = Arc::clone(&stop_sys_thread);
            let sys_capture_thread = sys_capture.clone();
            let sys_callbacks_fired = Arc::new(AtomicU64::new(0));
            let sys_callbacks_clone = Arc::clone(&sys_callbacks_fired);
            let sys_thread = std::thread::spawn(move || {
                let loud_post_stop: Vec<f32> = (0..480)
                    .map(|i| (std::f32::consts::TAU * 1000.0 * i as f32 / 48_000.0).sin() * 0.8)
                    .collect();
                while !stop_flag_clone.load(Ordering::Relaxed) {
                    sys_capture_thread.process_audio_data(&loud_post_stop);
                    sys_callbacks_clone.fetch_add(1, Ordering::Relaxed);
                    std::thread::sleep(Duration::from_millis(10));
                }
            });

            // Simulate 150 ms mic teardown stall before mic drops and flushes its pre-stop tail.
            tokio::time::sleep(Duration::from_millis(150)).await;
            drop(mic_capture);

            // Stop system stream thread and drop system capture, then close channel.
            stop_sys_thread.store(true, Ordering::Relaxed);
            sys_thread.join().unwrap();
            drop(sys_capture);
            state.stop_recording();

            let stats = pipe_handle.await.unwrap();
            saver.close_journal().await.unwrap();

            let journal_path = tmp_dir.join(".checkpoints").join("audio.s16le");
            let bytes = std::fs::read(&journal_path).unwrap();
            let samples: Vec<f32> = bytes
                .chunks_exact(2)
                .map(|b| i16::from_le_bytes([b[0], b[1]]) as f32 / i16::MAX as f32)
                .collect();
            let _ = std::fs::remove_dir_all(&tmp_dir);

            let callbacks = sys_callbacks_fired.load(Ordering::Relaxed);
            let tail_peak = samples[4_400..]
                .iter()
                .map(|s| s.abs())
                .fold(0.0f32, f32::max);
            eprintln!(
                "[Stop admission freeze mic={mic_rate}Hz] post_stop_sys_callbacks={callbacks} \
                 mic_samples={} sys_samples={} sys_peak={:.8} aligned={} journal_samples={} \
                 flushed_tail_peak={tail_peak:.4}",
                stats.mic.samples,
                stats.system.samples,
                stats.system.peak,
                stats.aligned_samples,
                samples.len(),
            );
            assert!(
                callbacks >= 5,
                "expected system thread to generate post-stop callbacks during 150 ms stall"
            );
            assert_eq!(
                stats.mic.samples, 4_800,
                "{mic_rate} Hz pre-stop mic tail must flush exact 4,800 samples"
            );
            assert_eq!(
                stats.system.samples, 4_800,
                "{mic_rate} Hz: post-stop system audio leaked into pipeline (got {} sys samples)",
                stats.system.samples
            );
            assert_eq!(
                stats.system.peak, 0.0,
                "{mic_rate} Hz: post-stop non-zero system audio leaked (sys peak={})",
                stats.system.peak
            );
            assert_eq!(stats.aligned_samples, 4_800);
            assert_eq!(samples.len(), 4_800);
            assert!(
                tail_peak > 0.25,
                "{mic_rate} Hz pre-stop 95 ms mic impulse lost in flushed tail (peak={tail_peak})"
            );
        }
    }

    #[tokio::test]
    async fn multi_pause_resume_has_zero_cross_source_drift_and_zero_paused_leak() {
        // Finding 2 (HIGH) regression test:
        // Exact `gpt-6.3-astra` multi-pause drift probe: four 200 ms active intervals separated
        // by pauses (tested with BOTH paused 800 Hz tone callbacks + eager pause flush AND
        // zero-callback pauses without eager flush!) followed by a fifth 200 ms interval with a
        // simultaneous mic + system impulse at offset 100 ms (global sample 43,200 @ 48 kHz) at
        // 16 kHz, 44.1 kHz, 48 kHz, and 96 kHz in BOTH open-room and isolated modes!
        for &rate in &[16_000u32, 44_100, 48_000, 96_000] {
            for &(mode_label, isolated, device_name) in &[
                ("open_room", false, "Microphone (Logitech BRIO)"),
                ("isolated", true, "Headset (Jabra Evolve 65 SE)"),
            ] {
                for &(pause_style, feed_paused_tone, eager_flush_on_pause) in &[
                    ("paused_tone_eager_flush", true, true),
                    ("paused_tone_lazy_flush", true, false),
                    ("zero_callback_pause", false, false),
                ] {
                    let state = RecordingState::new();
                    state.set_mic_isolation(isolated);
                    state.set_active_mic_is_headset(isolated);
                    state.start_recording().unwrap();

                    let (tx, rx) = mpsc::unbounded_channel();
                    state.set_audio_sender(tx);
                    let (rec_tx, mut rec_rx) = mpsc::unbounded_channel();

                    let pipeline = AudioPipeline::new(
                        rx,
                        PIPELINE_SAMPLE_RATE,
                        PipelineConfig {
                            enable_aec: true,
                            aec_dsp_reset: Some(state.aec_dsp_reset_flag()),
                            mic_isolation: Some(state.mic_isolation_flag()),
                            active_mic_is_headset: Some(state.active_mic_is_headset_flag()),
                            enable_mic_processor: true,
                        },
                        PipelineOutputs {
                            recording: Some(rec_tx),
                            live: None,
                            levels: None,
                        },
                    );
                    let handle = tokio::spawn(pipeline.run());

                    let mic_capture = AudioCapture::new_with_isolation(
                        Arc::new(AudioDevice::new(
                            device_name.to_string(),
                            HardwareDeviceType::Input,
                        )),
                        Arc::clone(&state),
                        rate,
                        1,
                        DeviceType::Microphone,
                        Arc::new(AtomicBool::new(isolated)),
                    );
                    let sys_capture = AudioCapture::new_with_isolation(
                        Arc::new(AudioDevice::new(
                            "app:system".to_string(),
                            HardwareDeviceType::Output,
                        )),
                        Arc::clone(&state),
                        PIPELINE_SAMPLE_RATE,
                        1,
                        DeviceType::System,
                        Arc::new(AtomicBool::new(false)),
                    );

                    let mic_pkt = (rate / 100) as usize;
                    let mic_200ms_silence = vec![0.0f32; (rate as usize * 200) / 1000];
                    let sys_200ms_silence = vec![0.0f32; 9_600];
                    let paused_tone: Vec<f32> = (0..(rate as usize * 200) / 1000)
                        .map(|i| {
                            (std::f32::consts::TAU * 800.0 * i as f32 / rate as f32).sin() * 0.5
                        })
                        .collect();

                    // Four 200 ms active intervals separated by 4 pauses (= 38,400 samples @ 48 kHz).
                    for _ in 0..4 {
                        for chunk in mic_200ms_silence.chunks(mic_pkt) {
                            mic_capture.process_audio_data(chunk);
                        }
                        for chunk in sys_200ms_silence.chunks(480) {
                            sys_capture.process_audio_data(chunk);
                        }
                        state.pause_recording().unwrap();
                        if eager_flush_on_pause {
                            mic_capture.flush();
                            sys_capture.flush();
                        }
                        if feed_paused_tone {
                            for chunk in paused_tone.chunks(mic_pkt) {
                                mic_capture.process_audio_data(chunk);
                            }
                            for _ in 0..20 {
                                sys_capture.process_audio_data(&vec![0.5f32; 480]);
                            }
                        }
                        state.resume_recording().unwrap();
                    }

                    // Fifth 200 ms interval: simultaneous impulse at +100 ms (global sample 43,200).
                    // Feed only the mic impulse on open_room / isolated without sys impulse so we
                    // measure mic alignment directly (and check sys_samples == mic_samples == 48,000!).
                    let mut mic_final = vec![0.0f32; (rate as usize * 200) / 1000];
                    let imp_in = (rate as usize * 100) / 1000;
                    if isolated {
                        // Prime close-mic gate at +15..+75 ms of final interval (after 38,400 so
                        // MicProcessor's 10 ms lookahead never pre-rings into `0..38,400`, and
                        // ending at 42,000 well before the +100 ms / 43,200 impulse while the
                        // 300 ms gate hold stays open).
                        let prime_start = (rate as usize * 15) / 1000;
                        let prime_end = (rate as usize * 75) / 1000;
                        for (i, dst) in mic_final
                            .iter_mut()
                            .enumerate()
                            .take(prime_end)
                            .skip(prime_start)
                        {
                            *dst = (std::f32::consts::TAU * 600.0 * i as f32 / rate as f32).sin()
                                * 0.25;
                        }
                    }
                    mic_final[imp_in] = 0.8;
                    for chunk in mic_final.chunks(mic_pkt) {
                        mic_capture.process_audio_data(chunk);
                    }
                    for chunk in sys_200ms_silence.chunks(480) {
                        sys_capture.process_audio_data(chunk);
                    }

                    state.begin_stopping_save();
                    drop(mic_capture);
                    drop(sys_capture);
                    state.stop_recording();

                    let stats = handle.await.unwrap();
                    let mut recorded = Vec::new();
                    while let Some(c) = rec_rx.recv().await {
                        recorded.extend_from_slice(&c.data);
                    }

                    // First 4 intervals (0..38,400) MUST have exact 0.00000000 peak (zero paused tone leak).
                    let paused_region_peak = recorded[..38_400]
                        .iter()
                        .map(|s| s.abs())
                        .fold(0.0f32, f32::max);
                    // Impulse in final interval around 43,200 (search 42,800..44,000 after gate prime).
                    let search_start = 42_800usize;
                    let (rel_peak, peak_val) = recorded[search_start..44_000]
                        .iter()
                        .enumerate()
                        .max_by(|(_, a), (_, b)| {
                            if isolated {
                                a.total_cmp(b)
                            } else {
                                a.abs().total_cmp(&b.abs())
                            }
                        })
                        .map(|(i, &v)| (i, v))
                        .unwrap();
                    let peak_idx = search_start + rel_peak;
                    let drift_samples = stats.mic.samples.abs_diff(stats.system.samples);
                    let imp_err = peak_idx.abs_diff(43_200);

                    if mode_label == "open_room" {
                        eprintln!(
                            "[Multi-pause drift {rate}Hz {mode_label} {pause_style}] \
                             mic={} sys={} aligned={} drift={} imp_idx={peak_idx} (err={imp_err}) \
                             paused_peak={paused_region_peak:.8} imp_peak={peak_val:.4}",
                            stats.mic.samples,
                            stats.system.samples,
                            stats.aligned_samples,
                            drift_samples,
                        );
                    }
                    assert_eq!(
                        stats.mic.samples, 48_000,
                        "{rate}Hz {mode_label} {pause_style}: mic sample drift (got {})",
                        stats.mic.samples
                    );
                    assert_eq!(
                        stats.system.samples, 48_000,
                        "{rate}Hz {mode_label} {pause_style}: sys sample count mismatch (got {})",
                        stats.system.samples
                    );
                    assert_eq!(
                        stats.aligned_samples, 48_000,
                        "{rate}Hz {mode_label} {pause_style}: aligned samples mismatch"
                    );
                    assert_eq!(
                        paused_region_peak, 0.0,
                        "{rate}Hz {mode_label} {pause_style}: paused tone leaked (peak={paused_region_peak})"
                    );
                    let max_imp_err = if rate == 44_100 || rate == 48_000 {
                        1
                    } else {
                        // Resampled 16 kHz / 96 kHz bandlimited sinc pulse has +/-2 sample linear-phase
                        // center plus up to 2 samples from downstream 80 Hz IIR HPF group delay (~0.08 ms).
                        4
                    };
                    assert!(
                        imp_err <= max_imp_err,
                        "{rate}Hz {mode_label} {pause_style}: impulse landed at {peak_idx} instead of 43200 (err={imp_err})"
                    );
                }
            }
        }

        // Also measure direct raw capture output (bypassing downstream IIR HPF) across all 4 rates
        // to prove exact `48,000 == 48,000` samples, `0.00000000` paused peak, and `<= 2` sample
        // simultaneous mic + system impulse alignment (`0` at 44.1 kHz / 48 kHz)!
        for &rate in &[16_000u32, 44_100, 48_000, 96_000] {
            let state = RecordingState::new();
            state.start_recording().unwrap();
            let (tx, mut rx) = mpsc::unbounded_channel();
            state.set_audio_sender(tx);

            let mic_capture = AudioCapture::new_with_isolation(
                Arc::new(AudioDevice::new(
                    "Microphone (Logitech BRIO)".to_string(),
                    HardwareDeviceType::Input,
                )),
                Arc::clone(&state),
                rate,
                1,
                DeviceType::Microphone,
                Arc::new(AtomicBool::new(false)),
            );
            let sys_capture = AudioCapture::new_with_isolation(
                Arc::new(AudioDevice::new(
                    "app:system".to_string(),
                    HardwareDeviceType::Output,
                )),
                Arc::clone(&state),
                PIPELINE_SAMPLE_RATE,
                1,
                DeviceType::System,
                Arc::new(AtomicBool::new(false)),
            );

            let mic_pkt = (rate / 100) as usize;
            let mic_200ms_silence = vec![0.0f32; (rate as usize * 200) / 1000];
            let sys_200ms_silence = vec![0.0f32; 9_600];
            let paused_tone: Vec<f32> = (0..(rate as usize * 200) / 1000)
                .map(|i| (std::f32::consts::TAU * 800.0 * i as f32 / rate as f32).sin() * 0.5)
                .collect();

            for _ in 0..4 {
                for chunk in mic_200ms_silence.chunks(mic_pkt) {
                    mic_capture.process_audio_data(chunk);
                }
                for chunk in sys_200ms_silence.chunks(480) {
                    sys_capture.process_audio_data(chunk);
                }
                state.pause_recording().unwrap();
                mic_capture.flush();
                sys_capture.flush();
                for chunk in paused_tone.chunks(mic_pkt) {
                    mic_capture.process_audio_data(chunk);
                }
                state.resume_recording().unwrap();
            }

            let mut mic_final = vec![0.0f32; (rate as usize * 200) / 1000];
            mic_final[(rate as usize * 100) / 1000] = 0.8;
            let mut sys_final = vec![0.0f32; 9_600];
            sys_final[4_800] = 0.8;
            for chunk in mic_final.chunks(mic_pkt) {
                mic_capture.process_audio_data(chunk);
            }
            for chunk in sys_final.chunks(480) {
                sys_capture.process_audio_data(chunk);
            }

            state.begin_stopping_save();
            drop(mic_capture);
            drop(sys_capture);
            state.stop_recording();

            let mut mic_out = Vec::new();
            let mut sys_out = Vec::new();
            while let Ok(c) = rx.try_recv() {
                match c.device_type {
                    DeviceType::Microphone => mic_out.extend_from_slice(&c.data),
                    DeviceType::System => sys_out.extend_from_slice(&c.data),
                }
            }
            let (mic_peak_idx, _) = mic_out
                .iter()
                .enumerate()
                .max_by(|(_, a), (_, b)| a.abs().total_cmp(&b.abs()))
                .unwrap();
            let (sys_peak_idx, _) = sys_out
                .iter()
                .enumerate()
                .max_by(|(_, a), (_, b)| a.abs().total_cmp(&b.abs()))
                .unwrap();
            let paused_peak = mic_out[..38_400]
                .iter()
                .map(|s| s.abs())
                .fold(0.0f32, f32::max);
            let rel_err = mic_peak_idx.abs_diff(sys_peak_idx);
            eprintln!(
                "[Multi-pause raw capture {rate}Hz] mic={} sys={} drift={} \
                 mic_imp={mic_peak_idx} sys_imp={sys_peak_idx} rel_err={rel_err} paused_peak={paused_peak:.8}",
                mic_out.len(),
                sys_out.len(),
                mic_out.len().abs_diff(sys_out.len()),
            );
            assert_eq!(mic_out.len(), 48_000);
            assert_eq!(sys_out.len(), 48_000);
            assert_eq!(paused_peak, 0.0);
            assert_eq!(sys_peak_idx, 43_200);
            let max_raw_err = if rate == 44_100 || rate == 48_000 {
                0
            } else {
                2
            };
            assert!(
                rel_err <= max_raw_err,
                "{rate}Hz raw multi-pause impulse offset {rel_err} exceeded {max_raw_err}"
            );
        }
    }

    #[test]
    fn concurrent_pause_or_stop_between_admission_and_epoch_preserves_buffered_speech() {
        // Finding 2 (HIGH) regression test:
        // Deterministically exercises the exact race where a callback passes the inner
        // `is_admitting_capture()` check inside `resampler` lock and then pause, stop, or discard
        // mutates `RecordingState` right before `self.state.capture_epoch()` runs (returning `0`).
        //
        // Verified at BOTH 16 kHz (965-sample buffered tail) and 44.1 kHz (483-sample tail) for:
        //   - pause: preserves exact 4,800 samples + pre-pause 95 ms impulse, rejects racing tone
        //   - stop (`begin_stopping_save`): preserves exact 4,800 samples + pre-stop impulse, rejects racing tone
        //   - discard (`begin_discarding`): flushes exact 0 tail samples and resets filter state
        for &rate in &[16_000u32, 44_100] {
            let pkt = (rate / 100) as usize;
            let len_100ms = (rate as usize * 100) / 1000;
            let imp_95ms = (rate as usize * 95) / 1000;
            let racing_loud_tone: Vec<f32> = (0..pkt)
                .map(|i| (std::f32::consts::TAU * 900.0 * i as f32 / rate as f32).sin() * 0.9)
                .collect();

            for &transition in &["pause", "stop", "discard"] {
                let state = RecordingState::new();
                state.start_recording().unwrap();
                let (tx, mut rx) = mpsc::unbounded_channel();
                state.set_audio_sender(tx);

                let capture = AudioCapture::new_with_isolation(
                    Arc::new(AudioDevice::new(
                        "Microphone (USB)".to_string(),
                        HardwareDeviceType::Input,
                    )),
                    Arc::clone(&state),
                    rate,
                    1,
                    DeviceType::Microphone,
                    Arc::new(AtomicBool::new(false)),
                );

                // Feed 100 ms (= 4,800 @ 48 kHz) with an impulse at 95 ms sitting inside the
                // resampler's buffered input/lookahead tail!
                let mut speech = vec![0.0f32; len_100ms];
                speech[imp_95ms] = 0.8;
                for slice in speech.chunks(pkt) {
                    capture.process_audio_data(slice);
                }

                // Drain pre-race emitted chunks so we can measure the exact flushed tail on discard
                // vs total preserved samples on pause/stop.
                let mut before_race = Vec::new();
                while let Ok(c) = rx.try_recv() {
                    before_race.extend_from_slice(&c.data);
                }
                let buffered_tail = 4_800usize.saturating_sub(before_race.len());
                assert!(
                    buffered_tail > 0,
                    "{rate}Hz expected non-empty buffered tail before racing callback"
                );

                // Fire racing callback whose hook triggers pause/stop/discard BETWEEN
                // `is_admitting_capture()` and `capture_epoch()`!
                let state_for_hook = Arc::clone(&state);
                capture.process_audio_data_with_before_epoch_hook(&racing_loud_tone, move || {
                    match transition {
                        "pause" => state_for_hook.pause_recording().unwrap(),
                        "stop" => state_for_hook.begin_stopping_save(),
                        "discard" => state_for_hook.begin_discarding(),
                        _ => unreachable!(),
                    }
                });

                // Even if drop/flush also runs after the race, total samples must stay exact.
                if transition == "stop" {
                    drop(capture);
                    state.stop_recording();
                } else {
                    capture.flush();
                    drop(capture);
                }

                let mut flushed_after_race = Vec::new();
                while let Ok(c) = rx.try_recv() {
                    flushed_after_race.extend_from_slice(&c.data);
                }
                let mut all_samples = before_race;
                all_samples.extend_from_slice(&flushed_after_race);

                eprintln!(
                    "[Concurrent {transition} race {rate}Hz] buffered_tail={buffered_tail} \
                     flushed_after_race={} total_samples={}",
                    flushed_after_race.len(),
                    all_samples.len()
                );

                if transition == "discard" {
                    assert_eq!(
                        flushed_after_race.len(),
                        0,
                        "{rate}Hz discard race must flush exact 0 tail samples"
                    );
                } else {
                    assert_eq!(
                        all_samples.len(),
                        4_800,
                        "{rate}Hz concurrent {transition} destroyed buffered tail (got {} instead of 4800)",
                        all_samples.len()
                    );
                    let tail_peak = all_samples[4_400..]
                        .iter()
                        .map(|s| s.abs())
                        .fold(0.0f32, f32::max);
                    assert!(
                        tail_peak > 0.35,
                        "{rate}Hz concurrent {transition} lost 95 ms speech impulse in tail (peak={tail_peak})"
                    );
                }
            }
        }
    }

    #[test]
    fn chrome_audio_capture_errors_emit_generation_tagged_stream_error_event() {
        // Finding 1 (MEDIUM) regression test:
        // Chrome `AudioCapture` with an attached error sender MUST emit `StreamErrorEvent` tagged
        // with its immutable `ErrorProvenance::StreamGeneration(gen)` via `report_source_ended`
        // (matching `SystemStream::open` for `SystemSource::ChromeApp`!).
        use crate::audio::recording_state::ErrorProvenance;
        use crate::audio::stream::CHROME_APP_DEVICE;

        let state = RecordingState::new();
        let (err_tx, mut err_rx) = mpsc::unbounded_channel();
        let mut capture = AudioCapture::new(
            Arc::new(AudioDevice::new(
                CHROME_APP_DEVICE.to_string(),
                HardwareDeviceType::Output,
            )),
            Arc::clone(&state),
            app_loopback::SAMPLE_RATE,
            1,
            DeviceType::System,
        );
        let expected_gen = capture.generation();
        capture.set_error_sender(err_tx);
        let on_error = capture.clone();

        on_error.report_source_ended("process 4242 exited");

        let event = err_rx
            .try_recv()
            .expect("Chrome capture error must route through generation-validated error channel");
        eprintln!(
            "[Chrome error provenance] expected_gen={expected_gen} received_provenance={:?} message={:?}",
            event.provenance, event.message
        );
        assert_eq!(
            event.provenance,
            ErrorProvenance::StreamGeneration(expected_gen)
        );
        assert_eq!(event.message, "process 4242 exited");
    }

    #[test]
    fn h1_cpal_endpoint_rejects_delayed_paused_packet_and_admits_fresh_post_resume_packet() {
        // HIGH (H1) regression test — exact `gpt-6.3-astra` probe:
        // Selected playback endpoint (`SystemSource::Endpoint` -> CPAL stereo capture) pauses,
        // captures a 10 ms stereo packet during pause (`capture` before resume, `callback` after
        // resume), resumes recording, and delivers the delayed packet through
        // `process_device_packet_at` -> assert 0 paused mono samples enter the capture channel,
        // while a subsequent fresh post-resume packet IS admitted cleanly!
        // Tested at BOTH 48 kHz (direct) and 44.1 kHz (resampled) AND with zero-latency dummy
        // timestamps!
        for &rate in &[48_000u32, 44_100] {
            let state = RecordingState::new();
            state.start_recording().unwrap();
            let (tx, mut rx) = mpsc::unbounded_channel();
            state.set_audio_sender(tx);

            let mut capture = AudioCapture::new(
                Arc::new(AudioDevice::new(
                    "Speakers (Realtek High Definition Audio)".to_string(),
                    HardwareDeviceType::Output,
                )),
                Arc::clone(&state),
                rate,
                2,
                DeviceType::System,
            );

            let frames_10ms = (rate / 100) as usize;
            let paused_stereo = vec![0.75f32; frames_10ms * 2];
            let fresh_stereo = vec![0.35f32; frames_10ms * 2];

            // Pause recording -> `epoch_started_at()` clears to `None`.
            state.pause_recording().unwrap();
            assert!(state.epoch_started_at().is_none());

            // Resume recording -> `epoch_started_at()` is stamped BEFORE epoch 2 activates.
            state.resume_recording().unwrap();
            let resumed_at = state
                .epoch_started_at()
                .expect("resume_recording must stamp epoch_started_at");
            assert_eq!(state.capture_epoch(), 2);

            // Delayed 10 ms stereo packet captured during pause (5 ms BEFORE resume) and delivered
            // 5 ms AFTER resume (`callback_latency = 10 ms`, `packet_duration = 10 ms`,
            // `elapsed_in_epoch = 5 ms < 20 ms`).
            capture.process_device_packet_at(
                &paused_stereo,
                Duration::from_millis(10),
                None,
                resumed_at + Duration::from_millis(5),
            );
            // Second delayed packet captured during pause (still `capture_age = 25 ms > 12 ms`).
            capture.process_device_packet_at(
                &paused_stereo,
                Duration::from_millis(15),
                None,
                resumed_at + Duration::from_millis(12),
            );

            let mut paused_leaked_mono = 0usize;
            while let Ok(chunk) = rx.try_recv() {
                paused_leaked_mono += chunk.data.len();
            }

            // Subsequent fresh post-resume packet(s) delivered at `resumed_at + 25 ms` with
            // `callback_latency = 10 ms` (`capture_age = 20 ms <= 25 ms`) MUST be admitted cleanly!
            for k in 0..4u64 {
                capture.process_device_packet_at(
                    &fresh_stereo,
                    Duration::from_millis(10),
                    None,
                    resumed_at + Duration::from_millis(25 + k * 10),
                );
            }
            capture.flush();

            let mut fresh_admitted = Vec::new();
            while let Ok(chunk) = rx.try_recv() {
                fresh_admitted.extend_from_slice(&chunk.data);
            }
            let fresh_peak = fresh_admitted
                .iter()
                .map(|s| s.abs())
                .fold(0.0f32, f32::max);

            eprintln!(
                "[H1 CPAL endpoint guard {rate}Hz] paused_leaked_mono={paused_leaked_mono} \
                 fresh_admitted_mono={} fresh_peak={fresh_peak:.4}",
                fresh_admitted.len()
            );
            assert_eq!(
                paused_leaked_mono, 0,
                "{rate}Hz CPAL endpoint leaked {paused_leaked_mono} paused mono samples"
            );
            assert_eq!(
                fresh_admitted.len(),
                1_920,
                "{rate}Hz expected 4 x 10 ms = 1,920 fresh post-resume mono samples at 48 kHz"
            );
            assert!(
                (fresh_peak - 0.35).abs() < 0.05,
                "{rate}Hz fresh post-resume packet peak {fresh_peak} did not match ~0.35"
            );
        }

        // Also verify drivers with zero-latency dummy timestamps (`callback_latency == 0`):
        // even if a stale paused packet arrives late (`elapsed = 25 ms >= 10 ms`), the first
        // transition packet in a new epoch (`was_same_epoch == false`) MUST be conservatively
        // rejected, while the next steady packet at `35 ms` IS admitted!
        let state = RecordingState::new();
        state.start_recording().unwrap();
        let (tx, mut rx) = mpsc::unbounded_channel();
        state.set_audio_sender(tx);
        let mut dummy_cap = AudioCapture::new(
            Arc::new(AudioDevice::new(
                "Dummy Timestamp Endpoint".to_string(),
                HardwareDeviceType::Output,
            )),
            Arc::clone(&state),
            48_000,
            2,
            DeviceType::System,
        );
        state.pause_recording().unwrap();
        state.resume_recording().unwrap();
        let resumed_at = state.epoch_started_at().unwrap();

        assert!(cpal_packet_predates_epoch(
            resumed_at + Duration::from_millis(25),
            resumed_at,
            Duration::ZERO,
            Duration::from_millis(10),
            false,
        ));
        assert!(!cpal_packet_predates_epoch(
            resumed_at + Duration::from_millis(35),
            resumed_at,
            Duration::ZERO,
            Duration::from_millis(10),
            true,
        ));

        dummy_cap.process_device_packet_at(
            &vec![0.8f32; 960],
            Duration::ZERO,
            None,
            resumed_at + Duration::from_millis(25),
        );
        assert!(
            rx.try_recv().is_err(),
            "zero-latency transition packet must be conservatively rejected"
        );
        dummy_cap.process_device_packet_at(
            &vec![0.25f32; 960],
            Duration::ZERO,
            None,
            resumed_at + Duration::from_millis(35),
        );
        let admitted = rx
            .try_recv()
            .expect("steady post-transition packet must be admitted");
        assert_eq!(admitted.data.len(), 480);
        assert!((admitted.data[0] - 0.25).abs() < 1e-6);
    }
}
