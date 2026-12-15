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
use super::recording_state::{AudioChunk, AudioError, DeviceType, MicChunkPolicy, RecordingState};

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
        }
    }

    fn has_buffered_state(&self) -> bool {
        !self.input_buffer.is_empty()
            || self.in_samples_epoch > 0
            || self.out_samples_epoch > 0
            || self.epoch != 0
    }

    fn reset(&mut self, from_rate: u32, needs_resampling: bool, new_epoch: u32) {
        self.input_buffer.clear();
        self.in_samples_epoch = 0;
        self.out_samples_epoch = 0;
        self.epoch = new_epoch;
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

    fn emit_chunk(&self, mono: Vec<f32>) {
        if mono.is_empty() {
            return;
        }
        let chunk_id = self.chunk_counter.fetch_add(1, Ordering::SeqCst);
        let mic_policy = (self.device_type == DeviceType::Microphone).then(|| MicChunkPolicy {
            isolated: self.mic_isolated.load(Ordering::Relaxed),
            is_headset: self.is_headset,
        });
        let audio_chunk = AudioChunk {
            data: mono,
            device_type: self.device_type.clone(),
            generation: self.generation,
            mic_policy,
        };

        if let Err(e) = self.state.send_audio_chunk(audio_chunk) {
            let message = e.to_string();
            if message.contains("Audio pipeline not ready") {
                debug!("Audio pipeline not ready yet, skipping chunk {}", chunk_id);
                return;
            }
            warn!("Failed to send audio chunk: {}", message);
            let error = if message.contains("channel closed") {
                AudioError::ChannelClosed
            } else {
                AudioError::ProcessingFailed
            };
            self.state.report_error(error);
        }
    }

    fn resample_to_pipeline_rate(&self, mono: Vec<f32>, current_epoch: u32) -> Option<Vec<f32>> {
        let Ok(mut rs) = self.resampler.lock() else {
            return Some(super::audio_processing::resample_audio(
                &mono,
                self.sample_rate,
                PIPELINE_SAMPLE_RATE,
            ));
        };
        if rs.epoch != current_epoch {
            rs.reset(self.sample_rate, self.needs_resampling, current_epoch);
        }
        if rs.resampler.is_none() {
            return Some(super::audio_processing::resample_audio(
                &mono,
                self.sample_rate,
                PIPELINE_SAMPLE_RATE,
            ));
        }

        rs.in_samples_epoch += mono.len() as u64;
        rs.input_buffer.extend_from_slice(&mono);
        let mut output = Vec::new();
        while rs.input_buffer.len() >= RESAMPLER_CHUNK_SIZE {
            let block: Vec<f32> = rs.input_buffer.drain(..RESAMPLER_CHUNK_SIZE).collect();
            let res = rs
                .resampler
                .as_mut()
                .expect("checked Some above")
                .process(&[block], None);
            match res {
                Ok(mut waves_out) => {
                    if let Some(channel) = waves_out.pop() {
                        // `SincFixedIn` initializes `last_index = -(sinc_len / 2)` so output
                        // sample 0 already aligns with input sample 0 (0 leading zeros); its
                        // `output_delay()` is trailing lookahead buffered until `flush()`.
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
        if output.is_empty() {
            None
        } else {
            Some(output)
        }
    }

    /// Idempotently flushes any remaining buffered samples and `SincFixedIn::output_delay()` tail
    /// for the current active capture epoch. Strict no-op while paused, stopped, or discarded.
    fn flush(&self) {
        if !self.needs_resampling || !self.state.is_active() {
            return;
        }
        let current_epoch = self.state.capture_epoch();
        if current_epoch == 0 {
            return;
        }

        let tail = {
            let Ok(mut rs) = self.resampler.lock() else {
                return;
            };
            if rs.in_samples_epoch == 0 || rs.epoch != current_epoch {
                return;
            }
            if rs.resampler.is_none() {
                rs.reset(self.sample_rate, self.needs_resampling, current_epoch);
                return;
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
            // Clear state so a subsequent flush (or Drop after explicit flush) is a no-op.
            rs.reset(self.sample_rate, self.needs_resampling, current_epoch);
            flushed
        };

        if !tail.is_empty() && self.state.is_active() && self.state.capture_epoch() == current_epoch
        {
            self.emit_chunk(tail);
        }
    }
}

impl Drop for CaptureInner {
    fn drop(&mut self) {
        self.flush();
    }
}

/// Per-device capture processor, called from the WASAPI / cpal callback.
#[derive(Clone)]
pub struct AudioCapture {
    clock: PacketClock,
    clock_origin: Option<cpal::StreamInstant>,
    monotonic_origin: Option<Instant>,
    inner: Arc<CaptureInner>,
    /// Optional recovery channel for runtime capture failures (mic and system).
    stream_error_tx: Option<tokio::sync::mpsc::UnboundedSender<String>>,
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
        let needs_resampling = sample_rate != PIPELINE_SAMPLE_RATE;
        let generation = state.next_stream_generation(&device_type);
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

    pub fn set_error_sender(&mut self, sender: tokio::sync::mpsc::UnboundedSender<String>) {
        self.stream_error_tx = Some(sender);
    }

    /// Idempotently flushes any buffered capture-resampler tail for the active capture epoch.
    /// Automatically called when the last clone of this capture drops on stream teardown.
    pub fn flush(&self) {
        self.inner.flush();
    }

    /// A microphone delivers continuously. Render loopback can omit silent packets by design.
    pub fn process_device_packet(&mut self, data: &[f32], info: &cpal::InputCallbackInfo) {
        if self.inner.device_type == DeviceType::Microphone && !data.is_empty() {
            self.observe_mic_packet(
                data.len() / usize::from(self.inner.channels),
                info.timestamp(),
            );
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
        // Reject inactive or paused callbacks BEFORE downmixing or feeding the resampler so
        // paused speech can NEVER enter FIR filter history and leak after resume.
        if !self.inner.state.is_active() {
            self.inner.reset_resampler_if_dirty();
            return;
        }
        let current_epoch = self.inner.state.capture_epoch();
        if current_epoch == 0 {
            self.inner.reset_resampler_if_dirty();
            return;
        }

        let mono = if self.inner.channels > 1 {
            audio_to_mono(data, self.inner.channels)
        } else {
            data.to_vec()
        };

        let mono = if self.inner.needs_resampling {
            match self.inner.resample_to_pipeline_rate(mono, current_epoch) {
                Some(resampled) => resampled,
                None => return,
            }
        } else {
            mono
        };

        self.inner.emit_chunk(mono);
    }

    /// Map a cpal stream error onto `AudioError` and report it (or schedule stream recovery).
    pub fn handle_stream_error(&self, error: cpal::StreamError) {
        error!(
            "Audio stream error for {}: {}",
            self.inner.device.name, error
        );
        if let Some(tx) = &self.stream_error_tx {
            warn!(
                "Scheduling {:?} audio recovery after stream error for '{}': {}",
                self.inner.device_type, self.inner.device.name, error
            );
            let _ = tx.send(error.to_string());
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
            "Audio source '{}' ended: {}",
            self.inner.device.name, message
        );
        if let Some(tx) = &self.stream_error_tx {
            let _ = tx.send(message.to_string());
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

        // Also verify epoch reset when NO callbacks fire during pause (pre-pause tone buffered in
        // resampler -> pause -> immediate resume -> silence -> post-resume silence stays 0.0).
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
            // Feed < 512 samples of loud tone so it sits inside `input_buffer`, then pause + resume
            // with 0 callbacks during pause.
            capture.process_audio_data(&vec![0.8f32; 300]);
            state.pause_recording().unwrap();
            state.resume_recording().unwrap();
            capture.process_audio_data(&vec![0.0f32; (rate as usize * 100) / 1000]);
            drop(capture);
            state.stop_recording();

            let mut post_resume = Vec::new();
            while let Ok(chunk) = rx.try_recv() {
                post_resume.extend_from_slice(&chunk.data);
            }
            let peak = post_resume.iter().map(|s| s.abs()).fold(0.0f32, f32::max);
            assert_eq!(post_resume.len(), 4_800);
            assert_eq!(
                peak, 0.0,
                "{rate} Hz zero-callback pause/resume leaked pre-pause buffered tone (peak={peak})"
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

        // Paused teardown and stopped/discarded teardown MUST flush 0 tail samples!
        for &rate in &[16_000u32, 44_100] {
            for &stop_before_drop in &[false, true] {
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

                // Feed fewer than 512 samples so everything stays buffered in `input_buffer`.
                capture.process_audio_data(&vec![0.4f32; 300]);
                assert!(rx.try_recv().is_err(), "expected samples still buffered");

                if stop_before_drop {
                    state.stop_recording();
                } else {
                    state.pause_recording().unwrap();
                }
                capture.flush();
                drop(capture);

                let mut flushed_samples = 0usize;
                while let Ok(chunk) = rx.try_recv() {
                    flushed_samples += chunk.data.len();
                }
                assert_eq!(
                    flushed_samples, 0,
                    "{rate} Hz (stop_before_drop={stop_before_drop}) must flush 0 samples"
                );
            }
        }
    }
}
