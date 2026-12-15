//! Acoustic Echo Cancellation (WebRTC AEC3 via `sonora`) for the 48 kHz mono audio pipeline.
//!
//! Eliminates desk-speaker playback bleeding into open microphones (webcam, laptop, or room
//! mics) before `MicProcessor` conditioning, mixing into `audio.mp4`, routing to live ASR
//! sessions, and metering mic levels. Enabled for `Online` and `Phone` modes where system
//! audio is active; bypassed in `InPerson` mode and dynamically bypassed on isolated personal
//! headsets (`mic_isolated && active_mic_is_headset`) for zero cold-start attenuation.
//!
//! To handle negative delay skew when `AllSystem` multi-endpoint WASAPI loopback delivers
//! render packets up to ~60 ms late relative to low-latency mic capture, `PipelineEchoCanceller`
//! applies a fixed [`CAUSAL_MIC_DELAY_MS`] capture-delay lookahead while feeding render
//! immediately into AEC3, and compensates both the causal delay and Sonora's internal
//! [`SONORA_AEC3_LATENCY_SAMPLES`] pipeline delay so `(clean_mic, aligned_sys)` leave 0.00 ms
//! sample-aligned and final/reset tails flush with zero dropped audio.

use std::collections::VecDeque;

use log::{info, warn};
use sonora::config::{EchoCanceller, MaxProcessingRate, Pipeline, TransparentModeType};
use sonora::{AudioProcessing, Config, StreamConfig};

use super::pipeline::PIPELINE_SAMPLE_RATE;

/// 10 ms frame at 48 kHz (WebRTC APM native block size).
pub const AEC_FRAME_SAMPLES: usize = (PIPELINE_SAMPLE_RATE as usize) / 100;

/// Fixed causal capture lookahead (80 ms = 8 × 10 ms frames = 3,840 samples at 48 kHz).
///
/// Shifts even a `-60 ms` late system loopback stream into `+20 ms` positive causal delay for
/// AEC3 while keeping normal `+20..+180 ms` speaker room delays (`+100..+260 ms` effective)
/// comfortably inside AEC3's ~600 ms matched-filter delay estimator.
pub const CAUSAL_MIC_DELAY_MS: usize = 80;

/// Measured algorithmic capture-path latency of `sonora` 0.3 WebRTC AEC3 at 48 kHz mono
/// (`192` samples `BlockFramer` + `192` samples `SuppressionFilter` + `46` samples 3-band FIR
/// analysis/synthesis group delay = `430` samples ≈ 8.96 ms, verified by unit impulse test).
pub const SONORA_AEC3_LATENCY_SAMPLES: usize = 430;

/// Consecutive WebRTC APM render/capture errors before automatically resetting the AEC state
/// so a broken stream never feeds stale reference history indefinitely.
const MAX_CONSECUTIVE_APM_ERRORS: u32 = 10;

/// Snapshot of AEC3 telemetry for pipeline diagnostics and logging.
#[derive(Debug, Clone, Copy, Default)]
pub struct AecTelemetry {
    pub frames_processed: u64,
    pub resets: u64,
    pub render_errors: u64,
    pub capture_errors: u64,
    pub bypassed: bool,
    pub causal_delay_ms: usize,
    pub echo_return_loss_db: Option<f64>,
    pub echo_return_loss_enhancement_db: Option<f64>,
    pub delay_ms: Option<i32>,
}

/// Stateful 48 kHz mono WebRTC AEC3 processor for aligned `(mic, sys)` pipeline windows.
///
/// Runs desktop AEC3 (`EchoCanceller` with HMM transparent mode and `enforce_high_pass_filtering:
/// false` since `MicProcessor` owns the single full-band 80 Hz HPF downstream) on raw linear
/// microphone audio before `MicProcessor` runs NS, close-mic gating, and peak limiting.
pub struct PipelineEchoCanceller {
    sample_rate: u32,
    frame_samples: usize,
    causal_delay_samples: usize,
    apm_latency_samples: usize,
    total_latency_samples: usize,
    apm: Box<AudioProcessing>,
    bypass: bool,
    in_mic_buffer: Vec<f32>,
    in_sys_buffer: Vec<f32>,
    mic_delay_queue: VecDeque<f32>,
    /// Shadow `SONORA_AEC3_LATENCY_SAMPLES` delay ring tracking `frame_mic` so a capture-error
    /// fallback (or freshly reset APM prime) emits raw mic audio at the exact same latency as
    /// Sonora's normal output with zero phase jump.
    fallback_mic_delay: VecDeque<f32>,
    sys_out_queue: VecDeque<f32>,
    warmup_remaining: usize,
    /// Remaining cold-start samples immediately after an in-stream APM error reset during which
    /// `fallback_scratch` bridges Sonora's empty delay buffer without a 430-sample silence hole.
    apm_prime_remaining: usize,
    total_in: u64,
    total_out: u64,
    frame_mic: Vec<f32>,
    frame_sys: Vec<f32>,
    render_scratch: Vec<f32>,
    capture_scratch: Vec<f32>,
    fallback_scratch: Vec<f32>,
    frames_processed: u64,
    resets: u64,
    render_errors: u64,
    capture_errors: u64,
    consecutive_errors: u32,
    /// Set whenever a render or capture APM call returns `Err` so `self.apm` is rebuilt cleanly
    /// before the next frame (eliminating render/capture history skew that otherwise drops AEC3
    /// suppression to 1-9 dB for 16+ seconds) while preserving external delay queues and phase.
    needs_apm_rebuild: bool,
    #[cfg(test)]
    inject_capture_errors: u32,
}

impl PipelineEchoCanceller {
    pub fn new(sample_rate: u32) -> Self {
        let frame_samples = (sample_rate as usize) / 100;
        assert!(
            frame_samples > 0,
            "AEC sample rate must be at least 100 Hz, got {sample_rate}"
        );
        let causal_delay_samples = (sample_rate as usize * CAUSAL_MIC_DELAY_MS) / 1000;
        let apm_latency_samples =
            (SONORA_AEC3_LATENCY_SAMPLES * sample_rate as usize) / PIPELINE_SAMPLE_RATE as usize;
        let total_latency_samples = causal_delay_samples + apm_latency_samples;

        let apm = Self::build_apm(sample_rate);
        info!(
            "[AEC] Initialized WebRTC AEC3 ({} Hz mono, {}-sample frames, causal_delay={}ms, \
             total_latency={} samples, enforce_hpf=false, transparent_mode=Hmm)",
            sample_rate, frame_samples, CAUSAL_MIC_DELAY_MS, total_latency_samples
        );
        Self {
            sample_rate,
            frame_samples,
            causal_delay_samples,
            apm_latency_samples,
            total_latency_samples,
            apm,
            bypass: false,
            in_mic_buffer: Vec::with_capacity(frame_samples * 12),
            in_sys_buffer: Vec::with_capacity(frame_samples * 12),
            mic_delay_queue: VecDeque::from(vec![0.0; causal_delay_samples]),
            fallback_mic_delay: VecDeque::from(vec![0.0; apm_latency_samples]),
            sys_out_queue: VecDeque::with_capacity(total_latency_samples + frame_samples * 12),
            warmup_remaining: total_latency_samples,
            apm_prime_remaining: 0,
            total_in: 0,
            total_out: 0,
            frame_mic: vec![0.0; frame_samples],
            frame_sys: vec![0.0; frame_samples],
            render_scratch: vec![0.0; frame_samples],
            capture_scratch: vec![0.0; frame_samples],
            fallback_scratch: vec![0.0; frame_samples],
            frames_processed: 0,
            resets: 0,
            render_errors: 0,
            capture_errors: 0,
            consecutive_errors: 0,
            needs_apm_rebuild: false,
            #[cfg(test)]
            inject_capture_errors: 0,
        }
    }

    fn build_apm(sample_rate: u32) -> Box<AudioProcessing> {
        let stream_cfg = StreamConfig::new(sample_rate, 1);
        Box::new(
            AudioProcessing::builder()
                .config(Config {
                    pipeline: Pipeline {
                        maximum_internal_processing_rate: MaxProcessingRate::Rate48kHz,
                        multi_channel_render: false,
                        multi_channel_capture: false,
                        ..Pipeline::default()
                    },
                    echo_canceller: Some(EchoCanceller {
                        // MicProcessor runs a single full-band 80 Hz HPF downstream; avoid double HPF.
                        enforce_high_pass_filtering: false,
                        transparent_mode: TransparentModeType::Hmm,
                    }),
                    ..Config::default()
                })
                .render_config(stream_cfg)
                .capture_config(stream_cfg)
                .build(),
        )
    }

    /// Whether AEC3 is currently bypassed (e.g. isolated personal headset).
    pub fn is_bypassed(&self) -> bool {
        self.bypass
    }

    /// Enable or disable AEC bypass (used for isolated personal headsets where no desk-speaker
    /// bleed exists and cold-start transparency must be exact).
    ///
    /// When transitioning from active -> bypassed, flushes and returns all buffered audio through
    /// the active AEC first so zero samples are lost or shifted.
    pub fn set_bypass(&mut self, bypass: bool) -> (Vec<f32>, Vec<f32>) {
        if bypass == self.bypass {
            return (Vec::new(), Vec::new());
        }
        let flushed = if bypass {
            let out = self.flush_pending();
            self.rebuild_clean_state();
            out
        } else {
            self.rebuild_clean_state();
            (Vec::new(), Vec::new())
        };
        self.bypass = bypass;
        flushed
    }

    /// Flush all buffered causal-delay and internal AEC3 audio using the current acoustic model,
    /// then re-initialize AEC3 cleanly so no stale delay estimate or filter taps cross a device
    /// swap or render topology change.
    pub fn flush_and_reset(&mut self) -> (Vec<f32>, Vec<f32>) {
        let flushed = if self.bypass {
            (Vec::new(), Vec::new())
        } else {
            self.flush_pending()
        };
        self.rebuild_clean_state();
        self.resets += 1;
        flushed
    }

    /// Re-initialize the echo canceller cleanly, discarding any buffered state. Prefer
    /// [`Self::flush_and_reset`] on live audio paths so buffered samples are emitted first.
    pub fn reset(&mut self) {
        self.rebuild_clean_state();
        self.resets += 1;
    }

    fn rebuild_clean_state(&mut self) {
        self.apm = Self::build_apm(self.sample_rate);
        self.in_mic_buffer.clear();
        self.in_sys_buffer.clear();
        self.mic_delay_queue.clear();
        self.mic_delay_queue.resize(self.causal_delay_samples, 0.0);
        self.fallback_mic_delay.clear();
        self.fallback_mic_delay
            .resize(self.apm_latency_samples, 0.0);
        self.sys_out_queue.clear();
        self.warmup_remaining = self.total_latency_samples;
        self.apm_prime_remaining = 0;
        self.total_in = 0;
        self.total_out = 0;
        self.consecutive_errors = 0;
        self.needs_apm_rebuild = false;
    }

    /// Process an aligned `(mic, sys)` window and return sample-aligned `(clean_mic, aligned_sys)`.
    ///
    /// During initial causal-delay + AEC3 warmup (`total_latency_samples`), fewer samples (or zero
    /// samples on short chunks) are emitted; the remaining buffered audio is emitted smoothly on
    /// subsequent calls and completely flushed by [`Self::process_final_window`] or
    /// [`Self::flush_and_reset`].
    pub fn process_window(&mut self, mic: &[f32], sys: &[f32]) -> (Vec<f32>, Vec<f32>) {
        let len = mic.len().max(sys.len());
        if len == 0 {
            return (Vec::new(), Vec::new());
        }

        if self.bypass {
            let mut mic_out = Vec::with_capacity(len);
            mic_out.extend_from_slice(mic);
            mic_out.resize(len, 0.0);
            let mut sys_out = Vec::with_capacity(len);
            sys_out.extend_from_slice(sys);
            sys_out.resize(len, 0.0);
            return (mic_out, sys_out);
        }

        self.in_mic_buffer.extend_from_slice(mic);
        if mic.len() < len {
            self.in_mic_buffer
                .resize(self.in_mic_buffer.len() + (len - mic.len()), 0.0);
        }
        self.in_sys_buffer.extend_from_slice(sys);
        if sys.len() < len {
            self.in_sys_buffer
                .resize(self.in_sys_buffer.len() + (len - sys.len()), 0.0);
        }
        self.sys_out_queue.extend(sys.iter().copied());
        if sys.len() < len {
            self.sys_out_queue
                .extend(std::iter::repeat_n(0.0, len - sys.len()));
        }
        self.total_in += len as u64;

        let frames = self.in_mic_buffer.len() / self.frame_samples;
        if frames == 0 {
            return (Vec::new(), Vec::new());
        }

        let mut clean_out = Vec::with_capacity(frames * self.frame_samples);
        let mut sys_out = Vec::with_capacity(frames * self.frame_samples);
        self.drain_full_frames(&mut clean_out, &mut sys_out, usize::MAX);
        (clean_out, sys_out)
    }

    /// Process the final drain window at recording stop, flushing BOTH the causal mic lookahead
    /// buffer and Sonora AEC3's internal algorithmic delay so every trailing sample is emitted
    /// intact and total output samples equal total input samples.
    pub fn process_final_window(&mut self, mic: &[f32], sys: &[f32]) -> (Vec<f32>, Vec<f32>) {
        let (mut clean_out, mut sys_out) = self.process_window(mic, sys);
        if self.bypass {
            return (clean_out, sys_out);
        }
        let (tail_clean, tail_sys) = self.flush_pending();
        clean_out.extend_from_slice(&tail_clean);
        sys_out.extend_from_slice(&tail_sys);
        (clean_out, sys_out)
    }

    /// Current AEC3 diagnostics (ERL, ERLE, delay estimate, frame, reset, and error counts).
    pub fn telemetry(&self) -> AecTelemetry {
        let stats = self.apm.statistics();
        AecTelemetry {
            frames_processed: self.frames_processed,
            resets: self.resets,
            render_errors: self.render_errors,
            capture_errors: self.capture_errors,
            bypassed: self.bypass,
            causal_delay_ms: CAUSAL_MIC_DELAY_MS,
            echo_return_loss_db: stats.echo_return_loss,
            echo_return_loss_enhancement_db: stats.echo_return_loss_enhancement,
            delay_ms: stats.delay_ms,
        }
    }

    fn flush_pending(&mut self) -> (Vec<f32>, Vec<f32>) {
        let pending = self.total_in.saturating_sub(self.total_out) as usize;
        if pending == 0 {
            self.in_mic_buffer.clear();
            self.in_sys_buffer.clear();
            self.sys_out_queue.clear();
            return (Vec::new(), Vec::new());
        }
        debug_assert_eq!(self.sys_out_queue.len(), pending);

        // We need `warmup_remaining + pending` raw output samples from `apm` so the final real
        // sample propagates all the way through `mic_delay_queue` (D) and `apm` (L_apm).
        let raw_needed = self.warmup_remaining + pending;
        let frames_to_run = raw_needed.div_ceil(self.frame_samples);
        let samples_to_feed = frames_to_run * self.frame_samples;
        let zero_pad = samples_to_feed.saturating_sub(self.in_mic_buffer.len());
        self.in_mic_buffer
            .resize(self.in_mic_buffer.len() + zero_pad, 0.0);
        self.in_sys_buffer
            .resize(self.in_sys_buffer.len() + zero_pad, 0.0);

        let mut clean_out = Vec::with_capacity(pending);
        let mut sys_out = Vec::with_capacity(pending);
        self.drain_full_frames(&mut clean_out, &mut sys_out, pending);

        self.in_mic_buffer.clear();
        self.in_sys_buffer.clear();
        self.sys_out_queue.clear();
        self.mic_delay_queue.clear();
        self.mic_delay_queue.resize(self.causal_delay_samples, 0.0);
        self.fallback_mic_delay.clear();
        self.fallback_mic_delay
            .resize(self.apm_latency_samples, 0.0);
        self.warmup_remaining = self.total_latency_samples;
        self.apm_prime_remaining = 0;
        self.total_in = 0;
        self.total_out = 0;
        self.needs_apm_rebuild = false;

        (clean_out, sys_out)
    }

    fn record_frame_error_state(&mut self, frame_had_error: bool) {
        if frame_had_error {
            self.consecutive_errors += 1;
            if self.consecutive_errors >= MAX_CONSECUTIVE_APM_ERRORS {
                warn!(
                    "[AEC] {} consecutive WebRTC APM errors; resetting echo canceller state",
                    self.consecutive_errors
                );
                self.apm = Self::build_apm(self.sample_rate);
                self.apm_prime_remaining = self.apm_prime_remaining.max(self.frame_samples);
                self.needs_apm_rebuild = false;
                self.consecutive_errors = 0;
                self.resets += 1;
            }
        } else {
            self.consecutive_errors = 0;
        }
    }

    fn drain_full_frames(
        &mut self,
        clean_out: &mut Vec<f32>,
        sys_out: &mut Vec<f32>,
        max_emit: usize,
    ) {
        let frames = self.in_mic_buffer.len() / self.frame_samples;
        if frames == 0 {
            return;
        }
        let to_consume = frames * self.frame_samples;

        for frame_idx in 0..frames {
            let start = frame_idx * self.frame_samples;
            let end = start + self.frame_samples;

            // Feed render reference immediately at time `t` so AEC3 sees `sys` `D` ms early.
            self.frame_sys
                .copy_from_slice(&self.in_sys_buffer[start..end]);
            // Push incoming mic into causal delay FIFO and pop `mic[t - D]` for capture.
            self.mic_delay_queue.extend(&self.in_mic_buffer[start..end]);
            for dst in &mut self.frame_mic {
                *dst = self.mic_delay_queue.pop_front().unwrap_or(0.0);
            }
            // Shadow-delay `frame_mic` by `SONORA_AEC3_LATENCY_SAMPLES` (430 samples) so any
            // capture-error fallback or post-reset prime emits exact phase-aligned raw mic audio.
            self.fallback_mic_delay
                .extend(self.frame_mic.iter().copied());
            for dst in &mut self.fallback_scratch {
                *dst = self.fallback_mic_delay.pop_front().unwrap_or(0.0);
            }

            // If a prior render or capture call errored, Sonora's internal render/capture queues
            // are skewed by >= 1 frame. Rebuild `apm` cleanly before feeding this frame while
            // keeping external causal/shadow delay rings intact and bridging one recovery frame
            // from `fallback_scratch` for exact 0-sample phase continuity and immediate AEC3
            // reconvergence.
            if self.needs_apm_rebuild {
                self.apm = Self::build_apm(self.sample_rate);
                self.apm_prime_remaining = self.apm_prime_remaining.max(self.frame_samples);
                self.resets += 1;
                self.needs_apm_rebuild = false;
            }

            let mut frame_had_error = false;
            if let Err(e) = self
                .apm
                .process_render_f32(&[&self.frame_sys], &mut [&mut self.render_scratch])
            {
                self.render_errors += 1;
                frame_had_error = true;
                self.needs_apm_rebuild = true;
                if self.render_errors <= 5 || self.render_errors % 100 == 0 {
                    warn!(
                        "[AEC] WebRTC render frame error (#{}): {}",
                        self.render_errors, e
                    );
                }
            }

            #[cfg(test)]
            let capture_res: Result<(), String> = if self.inject_capture_errors > 0 {
                self.inject_capture_errors -= 1;
                Err("injected APM capture error".to_string())
            } else {
                self.apm
                    .process_capture_f32(&[&self.frame_mic], &mut [&mut self.capture_scratch])
                    .map_err(|e| e.to_string())
            };
            #[cfg(not(test))]
            let capture_res = self
                .apm
                .process_capture_f32(&[&self.frame_mic], &mut [&mut self.capture_scratch]);

            let capture_ok = match capture_res {
                Ok(()) => true,
                Err(e) => {
                    self.capture_errors += 1;
                    frame_had_error = true;
                    self.needs_apm_rebuild = true;
                    // Sonora's internal capture delay buffer did not advance on this failed frame;
                    // `needs_apm_rebuild` rebuilds `apm` before the next frame so render/capture
                    // histories never stay skewed, and bridging one full phase-exact frame from
                    // `fallback_scratch` prevents both stale replay and cold-start silence holes.
                    self.apm_prime_remaining = self.apm_prime_remaining.max(self.frame_samples);
                    if self.capture_errors <= 5 || self.capture_errors % 100 == 0 {
                        warn!(
                            "[AEC] WebRTC capture frame error (#{}): {}",
                            self.capture_errors, e
                        );
                    }
                    false
                }
            };

            self.frames_processed += 1;

            let produced: &[f32] = if capture_ok {
                if self.apm_prime_remaining > 0 {
                    let bridge = self.apm_prime_remaining.min(self.capture_scratch.len());
                    self.capture_scratch[..bridge]
                        .copy_from_slice(&self.fallback_scratch[..bridge]);
                    self.apm_prime_remaining -= bridge;
                }
                &self.capture_scratch
            } else {
                &self.fallback_scratch
            };

            let skip = self.warmup_remaining.min(produced.len());
            self.warmup_remaining -= skip;
            let available = &produced[skip..];
            let remaining_cap = max_emit.saturating_sub(clean_out.len());
            let take = available
                .len()
                .min(remaining_cap)
                .min(self.sys_out_queue.len());
            if take > 0 {
                clean_out.extend_from_slice(&available[..take]);
                sys_out.extend(self.sys_out_queue.drain(..take));
                self.total_out += take as u64;
            }

            self.record_frame_error_state(frame_had_error);
        }

        self.in_mic_buffer.drain(..to_consume);
        self.in_sys_buffer.drain(..to_consume);
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::AtomicBool;
    use std::sync::Arc;
    use std::time::Instant;

    use super::*;
    use crate::audio::mic_processing::MicProcessor;
    use crate::audio::pipeline::{mix_window, WINDOW_MS};

    const RATE: usize = PIPELINE_SAMPLE_RATE as usize;
    const WINDOW_SAMPLES: usize = (PIPELINE_SAMPLE_RATE * WINDOW_MS / 1000) as usize;

    /// Deterministic PRNG (xorshift64) yielding uniform values in `[-1, 1]`.
    struct Rng(u64);

    impl Rng {
        fn new(seed: u64) -> Self {
            Self(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1)
        }

        fn next_f32(&mut self) -> f32 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            ((self.0 >> 40) as f32 / (1u64 << 23) as f32) - 1.0
        }
    }

    /// Generates a realistic broadband speech-like signal (sweeping voiced pitch harmonics across
    /// speech formants + consonant bursts + natural syllabic modulation) normalized to `target_rms`.
    fn speech_like_signal(
        duration_s: f32,
        target_rms: f32,
        seed: u64,
        base_f0_hz: f32,
    ) -> Vec<f32> {
        let len = (RATE as f32 * duration_s) as usize;
        let mut rng = Rng::new(seed);
        let mut lp1 = 0.0f32;
        let mut lp2 = 0.0f32;
        let mut hp_prev_x = 0.0f32;
        let mut hp_prev_y = 0.0f32;
        let lp_alpha = 0.36f32;
        let hp_alpha = 0.979f32;
        let mut phase = 0.0f64;

        let mut out = Vec::with_capacity(len);
        for i in 0..len {
            let t = i as f32 / RATE as f32;
            let f0 = base_f0_hz
                * (1.0
                    + 0.16 * (std::f32::consts::TAU * 1.3 * t + seed as f32).sin()
                    + 0.08 * (std::f32::consts::TAU * 2.9 * t + (seed as f32) * 0.7).cos());
            phase += std::f64::consts::TAU * f64::from(f0) / RATE as f64;

            let mut voiced = 0.0f32;
            for h in 1..=14u32 {
                let freq = f0 * h as f32;
                let f1 = (-((freq - 550.0) / 300.0).powi(2)).exp();
                let f2 = 0.75 * (-((freq - 1650.0) / 550.0).powi(2)).exp();
                let f3 = 0.35 * (-((freq - 2900.0) / 700.0).powi(2)).exp();
                let weight = 0.20 / (h as f32).sqrt() + 0.8 * (f1 + f2 + f3);
                voiced += weight * (phase * f64::from(h)).sin() as f32;
            }

            let white = rng.next_f32();
            lp1 += lp_alpha * (white - lp1);
            lp2 += lp_alpha * (lp1 - lp2);
            let consonant_gate =
                ((std::f32::consts::TAU * 5.3 * t + seed as f32).sin() > 0.35) as i32 as f32;
            let raw = voiced * 0.65 + lp2 * (0.45 + 0.9 * consonant_gate);

            let hp = hp_alpha * (hp_prev_y + raw - hp_prev_x);
            hp_prev_x = raw;
            hp_prev_y = hp;

            let syll =
                (0.5 + 0.5 * (std::f32::consts::TAU * 3.6 * t + seed as f32).sin()).powf(1.3);
            let phrase = if (std::f32::consts::TAU * 0.85 * t + (seed as f32) * 1.3).sin() > -0.65 {
                1.0
            } else {
                0.04
            };
            out.push(hp * (0.15 + 0.85 * syll) * phrase);
        }

        let current_rms = rms(&out).max(1e-9);
        let scale = target_rms / current_rms;
        for s in &mut out {
            *s *= scale;
        }
        out
    }

    /// Simulates acoustic speaker-to-webcam echo: pure delay + early reflection + room low-pass
    /// coloration + quiet room noise floor.
    fn simulate_room_echo(far: &[f32], delay_ms: usize, gain: f32, noise_seed: u64) -> Vec<f32> {
        let delay = delay_ms * RATE / 1000;
        let refl_delay = delay + 7 * RATE / 1000; // +7 ms desk bounce
        let mut rng = Rng::new(noise_seed);
        let mut lp = 0.0f32;
        let lp_alpha = 0.38f32;

        (0..far.len())
            .map(|i| {
                let direct = if i >= delay { far[i - delay] } else { 0.0 };
                let refl = if i >= refl_delay {
                    0.22 * far[i - refl_delay]
                } else {
                    0.0
                };
                let acoustic = gain * (direct + refl);
                lp += lp_alpha * (acoustic - lp);
                lp + 0.0004 * rng.next_f32()
            })
            .collect()
    }

    fn rms(samples: &[f32]) -> f32 {
        if samples.is_empty() {
            return 0.0;
        }
        let sum_sq: f64 = samples.iter().map(|&s| f64::from(s) * f64::from(s)).sum();
        (sum_sq / samples.len() as f64).sqrt() as f32
    }

    fn rms_db(samples: &[f32]) -> f32 {
        20.0 * rms(samples).max(1e-9).log10()
    }

    fn run_windows(
        aec: &mut PipelineEchoCanceller,
        mic: &[f32],
        sys: &[f32],
    ) -> (Vec<f32>, Vec<f32>) {
        assert_eq!(mic.len(), sys.len());
        let mut clean_all = Vec::with_capacity(mic.len());
        let mut sys_all = Vec::with_capacity(sys.len());
        let mut offset = 0;
        while offset + WINDOW_SAMPLES <= mic.len() {
            let (clean, aligned_sys) = aec.process_window(
                &mic[offset..offset + WINDOW_SAMPLES],
                &sys[offset..offset + WINDOW_SAMPLES],
            );
            assert_eq!(clean.len(), aligned_sys.len());
            clean_all.extend_from_slice(&clean);
            sys_all.extend_from_slice(&aligned_sys);
            offset += WINDOW_SAMPLES;
        }
        let (tail_clean, tail_sys) = aec.process_final_window(&mic[offset..], &sys[offset..]);
        assert_eq!(tail_clean.len(), tail_sys.len());
        clean_all.extend_from_slice(&tail_clean);
        sys_all.extend_from_slice(&tail_sys);
        (clean_all, sys_all)
    }

    /// Maximum normalized cross-correlation between `a` and `b` over symmetric lags `-max_lag..=max_lag`.
    fn max_correlation(a: &[f32], b: &[f32], max_lag: usize) -> f32 {
        let len = a.len().min(b.len());
        if len <= max_lag * 2 {
            return 0.0;
        }
        let span = len - max_lag;
        let mut best = 0.0f32;
        for lag in 0..=max_lag {
            for swap in [false, true] {
                let (x_src, y_src) = if swap { (b, a) } else { (a, b) };
                let mut dot = 0.0f64;
                let mut ea = 0.0f64;
                let mut eb = 0.0f64;
                for i in 0..span {
                    let x = f64::from(x_src[i + lag]);
                    let y = f64::from(y_src[i]);
                    dot += x * y;
                    ea += x * x;
                    eb += y * y;
                }
                let denom = (ea * eb).sqrt();
                if denom > 1e-12 {
                    best = best.max((dot / denom).abs() as f32);
                }
            }
        }
        best
    }

    #[test]
    fn cancels_positive_and_negative_delay_echo_and_prevents_mix_doubling() {
        // Covers Finding 1: both negative delay skew (-60 ms, -50 ms late AllSystem render) and
        // realistic positive speaker-to-mic acoustic delays (+20, +45, +100, +180 ms), with
        // MicProcessor running downstream after AEC3 (zero double-HPF, linear acoustic path).
        let far = speech_like_signal(5.0, 0.14, 42, 145.0);
        let steady_start = 2 * RATE;

        for &delay_ms in &[-60isize, -50, 20, 45, 100, 180] {
            let shift = if delay_ms < 0 {
                delay_ms.unsigned_abs() * RATE / 1000
            } else {
                0
            };
            let (mic, sys) = if delay_ms < 0 {
                // System loopback arrives `|delay_ms|` ms LATE relative to mic capture:
                // mic[t] already contains the room echo of `far[t]`, while `sys[t]` delivers
                // `far[t - shift]` (`shift` samples later). Zero-tail the last `shift` samples
                // of `far_src` so every echo sample in `mic` actually has a reference in `sys`.
                let mut far_src = far.clone();
                far_src[far.len() - shift..].fill(0.0);
                let echo_at_0 =
                    simulate_room_echo(&far_src, 0, 0.65, 100 + delay_ms.unsigned_abs() as u64);
                let mut late_sys = vec![0.0f32; far.len()];
                late_sys[shift..].copy_from_slice(&far_src[..far.len() - shift]);
                (echo_at_0, late_sys)
            } else {
                let echo = simulate_room_echo(&far, delay_ms as usize, 0.65, 200 + delay_ms as u64);
                (echo, far.clone())
            };

            let mut aec = PipelineEchoCanceller::new(PIPELINE_SAMPLE_RATE);
            let (clean_aec, aligned_sys) = run_windows(&mut aec, &mic, &sys);
            assert_eq!(clean_aec.len(), mic.len());
            assert_eq!(aligned_sys, sys);

            // Downstream open-room MicProcessor (real Logitech BRIO production chain: AEC -> MicProc).
            let mut mic_proc = MicProcessor::new(Arc::new(AtomicBool::new(false)));
            let clean_mic = mic_proc.process_final(&clean_aec);
            assert_eq!(clean_mic.len(), mic.len());

            let eval_end = mic.len() - shift;
            let echo_in_db = rms_db(&mic[steady_start..eval_end]);
            let clean_out_db = rms_db(&clean_mic[steady_start..eval_end]);
            let suppression_db = echo_in_db - clean_out_db;

            let raw_mixed = mix_window(
                &mic[steady_start..eval_end],
                &aligned_sys[steady_start..eval_end],
            );
            let clean_mixed = mix_window(
                &clean_mic[steady_start..eval_end],
                &aligned_sys[steady_start..eval_end],
            );
            let sys_db = rms_db(&aligned_sys[steady_start..eval_end]);
            let raw_mix_diff_db = rms_db(&raw_mixed) - sys_db;
            let clean_mix_diff_db = (rms_db(&clean_mixed) - sys_db).abs();
            let telemetry = aec.telemetry();

            eprintln!(
                "[AEC delay={:+}ms] echo_in={:.1}dBFS clean_out={:.1}dBFS suppression={:.1}dB \
                 raw_mix_boost={:+.2}dB clean_mix_err={:.2}dB aec_erle={:?}dB est_delay={:?}ms",
                delay_ms,
                echo_in_db,
                clean_out_db,
                suppression_db,
                raw_mix_diff_db,
                clean_mix_diff_db,
                telemetry.echo_return_loss_enhancement_db,
                telemetry.delay_ms
            );

            assert!(
                suppression_db >= 35.0,
                "delay={:+}ms: expected >= 35.0 dB echo suppression, got {:.1} dB",
                delay_ms,
                suppression_db
            );
            assert!(
                clean_mix_diff_db <= 1.0,
                "delay={:+}ms: clean mix drifted {:.2} dB from pure sys (expected <= 1.0 dB)",
                delay_ms,
                clean_mix_diff_db
            );
        }
    }

    #[test]
    fn preserves_near_end_speech_when_system_is_silent_in_open_room_and_headset_modes() {
        let near = speech_like_signal(3.0, 0.12, 77, 130.0);
        let silent_sys = vec![0.0f32; near.len()];
        let steady_start = RATE / 2;

        // 1. Direct PipelineEchoCanceller with zero-filled sys.
        let mut aec = PipelineEchoCanceller::new(PIPELINE_SAMPLE_RATE);
        let (clean_direct, aligned_sys) = run_windows(&mut aec, &near, &silent_sys);
        assert_eq!(aligned_sys, silent_sys);
        let loss_direct = rms_db(&near[steady_start..]) - rms_db(&clean_direct[steady_start..]);
        eprintln!("[AEC near-end sys=0 direct] loss={:.2} dB", loss_direct);
        assert!(
            loss_direct.abs() < 1.0,
            "direct near-end speech attenuated by {:.2} dB (expected < 1.0 dB)",
            loss_direct
        );

        // 2. Open-room chain: PipelineEchoCanceller -> MicProcessor(open).
        let mut open_ref = MicProcessor::new(Arc::new(AtomicBool::new(false)));
        let ref_open = open_ref.process_final(&near);
        let mut open_proc = MicProcessor::new(Arc::new(AtomicBool::new(false)));
        let clean_open = open_proc.process_final(&clean_direct);
        let loss_open = rms_db(&ref_open[steady_start..]) - rms_db(&clean_open[steady_start..]);
        eprintln!("[AEC near-end sys=0 open_room] loss={:.2} dB", loss_open);
        assert!(
            loss_open.abs() < 1.0,
            "open-room near-end speech attenuated by {:.2} dB (expected < 1.0 dB)",
            loss_open
        );

        // 3. Isolated headset chain (AEC bypassed -> MicProcessor(isolated)).
        let mut aec_bypass = PipelineEchoCanceller::new(PIPELINE_SAMPLE_RATE);
        let _ = aec_bypass.set_bypass(true);
        let (bypass_mic, _) = run_windows(&mut aec_bypass, &near, &silent_sys);
        let mut iso_ref = MicProcessor::new(Arc::new(AtomicBool::new(true)));
        let ref_iso = iso_ref.process_final(&near);
        let mut iso_proc = MicProcessor::new(Arc::new(AtomicBool::new(true)));
        let clean_iso = iso_proc.process_final(&bypass_mic);
        let loss_iso = rms_db(&ref_iso[steady_start..]) - rms_db(&clean_iso[steady_start..]);
        eprintln!(
            "[AEC near-end sys=0 headset_bypass] loss={:.2} dB",
            loss_iso
        );
        assert!(
            loss_iso.abs() < 0.01,
            "headset bypass near-end speech attenuated by {:.2} dB (expected 0.00 dB)",
            loss_iso
        );
    }

    #[test]
    fn cold_start_headset_and_digital_gate_silence_have_zero_loss_and_zero_fuzz() {
        // Covers Finding 5:
        // (a) Personal isolated headset (`bypass = true`) with loud active `sys` and immediate
        //     near-end speech from `t = 0..300 ms`: < 0.5 dB loss and > 0.90 correlation from t = 0.
        // (b) Digital gate silence with active `sys` — BOTH on isolated headset (`bypass = true`)
        //     AND on manual isolation on a desk webcam (`AEC active -> MicProcessor(isolated)`):
        //     exact digital `0.0` output (zero Sonora comfort-noise fuzz) AND >= 35 dB echo
        //     suppression when webcam picks up desk speakers!
        let far = speech_like_signal(3.5, 0.15, 201, 165.0);
        let near = speech_like_signal(3.5, 0.12, 202, 125.0);

        // (a) Cold-start personal headset (t = 0..300 ms immediate double-talk).
        let mut aec_hs = PipelineEchoCanceller::new(PIPELINE_SAMPLE_RATE);
        let _ = aec_hs.set_bypass(true);
        let (hs_aec, hs_sys) = run_windows(&mut aec_hs, &near, &far);
        assert_eq!(hs_sys, far);
        let mut hs_mp = MicProcessor::new(Arc::new(AtomicBool::new(true)));
        let hs_out = hs_mp.process_final(&hs_aec);
        let mut ref_mp = MicProcessor::new(Arc::new(AtomicBool::new(true)));
        let hs_ref = ref_mp.process_final(&near);

        let cold_slice = (RATE / 10)..(3 * RATE / 10); // 100..300 ms
        let cold_loss = rms_db(&hs_ref[cold_slice.clone()]) - rms_db(&hs_out[cold_slice.clone()]);
        let cold_corr = max_correlation(&hs_out[cold_slice.clone()], &hs_ref[cold_slice], 48);
        eprintln!(
            "[AEC cold-start headset 100..300ms] loss={:.3}dB corr={:.4}",
            cold_loss, cold_corr
        );
        assert!(
            cold_loss.abs() < 0.5,
            "cold-start headset speech lost {:.2} dB (expected < 0.5 dB)",
            cold_loss
        );
        assert!(
            cold_corr > 0.90,
            "cold-start headset correlation too low: {:.4} (expected > 0.90)",
            cold_corr
        );

        // (b) Digital gate silence with loud far-end `sys` and quiet -65 dBFS room noise on mic
        //     passing through ACTIVE AEC3 -> MicProcessor(isolated = true) (webcam + manual iso).
        let echo_only = simulate_room_echo(&far, 45, 0.65, 203);
        let mut aec_webcam = PipelineEchoCanceller::new(PIPELINE_SAMPLE_RATE);
        let (webcam_aec, _) = run_windows(&mut aec_webcam, &echo_only, &far);
        let mut webcam_iso = MicProcessor::new(Arc::new(AtomicBool::new(true)));
        let webcam_out = webcam_iso.process_final(&webcam_aec);

        // After AEC3 converges (2.0 s) and CloseMicGate releases (> 0.5 s), output must be EXACT
        // digital `0.0` (zero Sonora comfort noise fuzz!) and suppress desk speaker echo cleanly.
        let tail = &webcam_out[webcam_out.len() - RATE / 2..];
        let max_abs = tail.iter().map(|s| s.abs()).fold(0.0f32, f32::max);
        let webcam_sup = rms_db(&echo_only[2 * RATE..]) - rms_db(&webcam_aec[2 * RATE..]);
        eprintln!(
            "[AEC webcam+manual_iso] pre_gate_sup={:.1}dB post_gate_tail_max_abs={:.6e}",
            webcam_sup, max_abs
        );
        assert!(
            webcam_sup >= 35.0,
            "webcam with manual isolation should still suppress desk echo >= 35 dB, got {:.1} dB",
            webcam_sup
        );
        assert_eq!(
            max_abs, 0.0,
            "expected exact digital 0.0 during gate silence (zero comfort-noise fuzz), got {}",
            max_abs
        );
    }

    #[test]
    fn preserves_near_end_during_double_talk_while_rejecting_echo() {
        let far = speech_like_signal(5.0, 0.14, 301, 160.0);
        let echo = simulate_room_echo(&far, 45, 0.65, 302);
        let near = speech_like_signal(5.0, 0.13, 303, 118.0);

        let dt_start = 2 * RATE;
        let mic: Vec<f32> = (0..far.len())
            .map(|i| {
                let talk = if i >= dt_start { near[i] } else { 0.0 };
                (echo[i] + talk).clamp(-0.99, 0.99)
            })
            .collect();

        let mut aec = PipelineEchoCanceller::new(PIPELINE_SAMPLE_RATE);
        let (clean, aligned_sys) = run_windows(&mut aec, &mic, &far);
        assert_eq!(aligned_sys, far);

        let eval = dt_start + RATE / 2..far.len();
        let near_corr = max_correlation(&clean[eval.clone()], &near[eval.clone()], 48);
        let echo_corr_before = max_correlation(&mic[eval.clone()], &echo[eval.clone()], 48);
        let echo_corr_after = max_correlation(&clean[eval.clone()], &echo[eval.clone()], 48);
        let near_db = rms_db(&near[eval.clone()]);
        let clean_db = rms_db(&clean[eval.clone()]);
        let t = aec.telemetry();

        eprintln!(
            "[AEC double-talk] near={:.1}dBFS clean={:.1}dBFS near_corr={:.3} \
             echo_corr_before={:.3} echo_corr_after={:.3} erl={:?} erle={:?} delay={:?}",
            near_db,
            clean_db,
            near_corr,
            echo_corr_before,
            echo_corr_after,
            t.echo_return_loss_db,
            t.echo_return_loss_enhancement_db,
            t.delay_ms
        );

        assert!(
            near_corr > 0.75,
            "near-end speech correlation during double-talk too low: {:.3}",
            near_corr
        );
        assert!(
            echo_corr_after < 0.25 && echo_corr_after < echo_corr_before * 0.45,
            "echo not rejected during double-talk: before={:.3} after={:.3}",
            echo_corr_before,
            echo_corr_after
        );
        assert!(
            (clean_db - near_db).abs() < 3.5,
            "double-talk output level {:.1} dBFS drifted too far from near-end {:.1} dBFS",
            clean_db,
            near_db
        );
    }

    #[test]
    fn impulse_alignment_and_non_zero_137_sample_final_tail_flush() {
        // Covers Finding 6:
        // 1. Measure raw Sonora algorithmic latency via unit impulse and verify PipelineEchoCanceller
        //    compensates BOTH CAUSAL_MIC_DELAY_MS and SONORA_AEC3_LATENCY_SAMPLES to within <= 1 ms.
        let impulse_idx = 2 * WINDOW_SAMPLES + 123;
        let total = 4 * WINDOW_SAMPLES;
        let mut mic = vec![0.0f32; total];
        mic[impulse_idx] = 0.5;
        let sys = vec![0.0f32; total];

        let mut aec = PipelineEchoCanceller::new(PIPELINE_SAMPLE_RATE);
        let (clean, aligned_sys) = run_windows(&mut aec, &mic, &sys);
        assert_eq!(clean.len(), total);
        assert_eq!(aligned_sys.len(), total);

        let (peak_idx, peak_val) = clean
            .iter()
            .enumerate()
            .max_by(|(_, a), (_, b)| a.abs().total_cmp(&b.abs()))
            .map(|(i, &v)| (i, v))
            .unwrap();
        let alignment_err_samples = peak_idx.abs_diff(impulse_idx);
        let alignment_err_ms = alignment_err_samples as f64 * 1000.0 / RATE as f64;
        eprintln!(
            "[AEC impulse alignment] impulse_idx={} peak_idx={} err={} samples ({:.3} ms) peak={:.4}",
            impulse_idx, peak_idx, alignment_err_samples, alignment_err_ms, peak_val
        );
        assert!(
            alignment_err_samples <= 48, // <= 1.0 ms (in fact 0 samples!)
            "impulse alignment error {} samples ({:.3} ms) exceeded 1 ms",
            alignment_err_samples,
            alignment_err_ms
        );
        assert!(
            peak_val.abs() > 0.35,
            "impulse peak attenuated unexpectedly: {}",
            peak_val
        );

        // 2. Non-zero 137-sample final tail MUST flush real non-zero audio matching input energy
        //    (NOT 137 zeros like before!).
        let tail_mic = speech_like_signal(0.1, 0.15, 777, 140.0)[..137].to_vec();
        let tail_sys = vec![0.0f32; 137];
        let mut aec_137 = PipelineEchoCanceller::new(PIPELINE_SAMPLE_RATE);
        let (tail_clean, tail_aligned_sys) = aec_137.process_final_window(&tail_mic, &tail_sys);
        assert_eq!(tail_clean.len(), 137);
        assert_eq!(tail_aligned_sys, tail_sys);

        let in_rms = rms(&tail_mic);
        let out_rms = rms(&tail_clean);
        let loss_db = rms_db(&tail_mic) - rms_db(&tail_clean);
        eprintln!(
            "[AEC 137-sample tail flush] in_rms={:.4} out_rms={:.4} loss={:.2}dB",
            in_rms, out_rms, loss_db
        );
        assert!(
            out_rms > in_rms * 0.5,
            "137-sample tail lost audio content: in_rms={:.4} out_rms={:.4}",
            in_rms,
            out_rms
        );

        // 3. Exact sample-count preservation across arbitrary sub-frame & multi-frame tail lengths.
        for &tail_len in &[1usize, 137, 479, 480, 481, 700, 5003] {
            let mut aec_tail = PipelineEchoCanceller::new(PIPELINE_SAMPLE_RATE);
            let m = vec![0.05f32; tail_len];
            let s = vec![0.02f32; tail_len];
            let (out_m, out_s) = aec_tail.process_final_window(&m, &s);
            assert_eq!(out_m.len(), tail_len, "tail_len={tail_len}");
            assert_eq!(out_s, s, "sys preserved for tail_len={tail_len}");
        }

        // 4. Streaming sub-10 ms chunks + final drain tail preserve exact sample count.
        let mut aec_stream = PipelineEchoCanceller::new(PIPELINE_SAMPLE_RATE);
        let mut total_out = 0usize;
        for _ in 0..10 {
            let chunk = vec![0.02f32; 160];
            let (m, s) = aec_stream.process_window(&chunk, &chunk);
            assert_eq!(m.len(), s.len());
            total_out += m.len();
        }
        let final_tail = vec![0.02f32; 137];
        let (m, s) = aec_stream.process_final_window(&final_tail, &final_tail);
        assert_eq!(m.len(), s.len());
        total_out += m.len();
        assert_eq!(total_out, 10 * 160 + 137);
    }

    #[test]
    fn flush_and_reset_preserves_samples_and_reconverges_across_device_switches() {
        // Phase 1: 20 ms echo path -> mid-stream flush_and_reset -> Phase 2: -50 ms late sys!
        let far1 = speech_like_signal(3.5, 0.14, 401, 140.0);
        let echo1 = simulate_room_echo(&far1, 20, 0.55, 402);
        let mut far2 = speech_like_signal(3.5, 0.14, 403, 155.0);
        let shift = 50 * RATE / 1000;
        let far2_len = far2.len();
        far2[far2_len - shift..].fill(0.0);
        let echo2 = simulate_room_echo(&far2, 0, 0.70, 404);
        let mut late_sys2 = vec![0.0f32; far2_len];
        late_sys2[shift..].copy_from_slice(&far2[..far2_len - shift]);

        let mut aec = PipelineEchoCanceller::new(PIPELINE_SAMPLE_RATE);
        // Feed phase 1 WITHOUT calling process_final_window; use flush_and_reset mid-stream!
        let mut clean1 = Vec::with_capacity(echo1.len());
        let mut sys1 = Vec::with_capacity(far1.len());
        for (m, s) in echo1
            .chunks(WINDOW_SAMPLES)
            .zip(far1.chunks(WINDOW_SAMPLES))
        {
            let (cm, cs) = aec.process_window(m, s);
            clean1.extend_from_slice(&cm);
            sys1.extend_from_slice(&cs);
        }
        let (flushed_m, flushed_s) = aec.flush_and_reset();
        clean1.extend_from_slice(&flushed_m);
        sys1.extend_from_slice(&flushed_s);
        assert_eq!(
            clean1.len(),
            echo1.len(),
            "flush_and_reset lost phase-1 samples"
        );
        assert_eq!(sys1, far1);

        let (clean2, sys2) = run_windows(&mut aec, &echo2, &late_sys2);
        assert_eq!(clean2.len(), echo2.len());
        assert_eq!(sys2, late_sys2);

        let sup1 = rms_db(&echo1[2 * RATE..]) - rms_db(&clean1[2 * RATE..]);
        let sup2 = rms_db(&echo2[2 * RATE..far2_len - shift])
            - rms_db(&clean2[2 * RATE..far2_len - shift]);
        eprintln!(
            "[AEC flush_and_reset +20ms -> -50ms] sup_before={:.1}dB sup_after={:.1}dB resets={}",
            sup1,
            sup2,
            aec.telemetry().resets
        );
        assert_eq!(aec.telemetry().resets, 1);
        assert!(
            sup1 >= 35.0 && sup2 >= 35.0,
            "expected >= 35 dB suppression before ({:.1} dB) and after reset ({:.1} dB)",
            sup1,
            sup2
        );

        // Dynamic bypass toggle mid-stream: active -> bypassed flushes exact samples;
        // bypassed -> active reconverges cleanly.
        let mut aec_toggle = PipelineEchoCanceller::new(PIPELINE_SAMPLE_RATE);
        let (c_a, s_a) =
            aec_toggle.process_window(&echo1[..WINDOW_SAMPLES], &far1[..WINDOW_SAMPLES]);
        let (f_a, fs_a) = aec_toggle.set_bypass(true);
        assert_eq!(c_a.len() + f_a.len(), WINDOW_SAMPLES);
        assert_eq!(s_a.len() + fs_a.len(), WINDOW_SAMPLES);
        assert!(aec_toggle.is_bypassed());
        let (b_m, b_s) = aec_toggle.process_window(&echo1[..1000], &far1[..1000]);
        assert_eq!(b_m, &echo1[..1000]);
        assert_eq!(b_s, &far1[..1000]);
        let (empty_m, empty_s) = aec_toggle.set_bypass(false);
        assert!(empty_m.is_empty() && empty_s.is_empty());
        assert!(!aec_toggle.is_bypassed());
    }

    #[test]
    fn cpu_performance_ten_seconds_of_48khz_audio() {
        let far = speech_like_signal(10.0, 0.14, 501, 150.0);
        let mic = simulate_room_echo(&far, 50, 0.60, 502);
        let mut aec = PipelineEchoCanceller::new(PIPELINE_SAMPLE_RATE);

        let started = Instant::now();
        let (clean, aligned_sys) = run_windows(&mut aec, &mic, &far);
        let elapsed = started.elapsed();
        let rtf = elapsed.as_secs_f64() / 10.0;

        assert_eq!(clean.len(), mic.len());
        assert_eq!(aligned_sys.len(), far.len());
        eprintln!(
            "[AEC CPU bench] 10.0s @ 48kHz processed in {:.1}ms (RTF={:.4}, {:.2}% of 1 core)",
            elapsed.as_secs_f64() * 1000.0,
            rtf,
            rtf * 100.0
        );
        assert!(
            rtf < 0.80,
            "AEC3 unexpectedly slow: {:.1}ms for 10s audio (RTF={:.3})",
            elapsed.as_secs_f64() * 1000.0,
            rtf
        );
    }

    #[test]
    fn bounded_error_counter_resets_apm_after_consecutive_failures() {
        let mut aec = PipelineEchoCanceller::new(PIPELINE_SAMPLE_RATE);
        for _ in 0..(MAX_CONSECUTIVE_APM_ERRORS - 1) {
            aec.record_frame_error_state(true);
        }
        assert_eq!(aec.telemetry().resets, 0);
        // A clean frame clears the consecutive streak.
        aec.record_frame_error_state(false);
        assert_eq!(aec.consecutive_errors, 0);
        // Reaching the threshold resets APM once and clears the streak.
        for _ in 0..MAX_CONSECUTIVE_APM_ERRORS {
            aec.record_frame_error_state(true);
        }
        assert_eq!(aec.telemetry().resets, 1);
        assert_eq!(aec.consecutive_errors, 0);
    }

    #[test]
    fn capture_error_fallback_and_ten_error_reset_preserve_waveform_continuity() {
        // Feed a smooth 400 Hz sine wave (`sys = 0`) and inject:
        //   1. A single isolated capture error mid-stream (must emit 430-sample-aligned fallback
        //      with zero phase jump and zero resets).
        //   2. 10 consecutive capture errors triggering an automatic APM reset (must stay
        //      phase-continuous through the 10 error frames AND bridge the 430-sample cold start
        //      of the freshly rebuilt APM without a silence hole!).
        let total = 30 * WINDOW_SAMPLES; // 3.0 s
        let freq = 400.0f32;
        let mic: Vec<f32> = (0..total)
            .map(|i| {
                let t = i as f32 / RATE as f32;
                (std::f32::consts::TAU * freq * t).sin() * 0.25
            })
            .collect();
        let sys = vec![0.0f32; total];

        let mut aec = PipelineEchoCanceller::new(PIPELINE_SAMPLE_RATE);
        let mut clean_all = Vec::with_capacity(total);
        let mut sys_all = Vec::with_capacity(total);

        for (win_idx, (m, s)) in mic
            .chunks(WINDOW_SAMPLES)
            .zip(sys.chunks(WINDOW_SAMPLES))
            .enumerate()
        {
            if win_idx == 8 {
                // Single capture error during window 8.
                aec.inject_capture_errors = 1;
            } else if win_idx == 14 {
                // 10 consecutive capture errors across window 14 -> triggers APM reset!
                aec.inject_capture_errors = MAX_CONSECUTIVE_APM_ERRORS;
            }
            let (cm, cs) = aec.process_window(m, s);
            clean_all.extend_from_slice(&cm);
            sys_all.extend_from_slice(&cs);
        }
        let (tm, ts) = aec.process_final_window(&[], &[]);
        clean_all.extend_from_slice(&tm);
        sys_all.extend_from_slice(&ts);

        assert_eq!(clean_all.len(), total);
        assert_eq!(sys_all.len(), total);
        let tel = aec.telemetry();
        assert_eq!(
            tel.capture_errors,
            1 + u64::from(MAX_CONSECUTIVE_APM_ERRORS)
        );
        // Each error triggers a clean APM rebuild before the next frame (eliminating render/capture
        // skew immediately rather than waiting for 10 consecutive errors).
        assert_eq!(tel.resets, 1 + u64::from(MAX_CONSECUTIVE_APM_ERRORS));

        // Verify zero phase jump and zero silence hole across BOTH the single-error window
        // (~0.70..0.95 s) and the 10-error reset window (~1.30..1.70 s)!
        for (label, range) in [
            ("single_error", (7 * WINDOW_SAMPLES)..(10 * WINDOW_SAMPLES)),
            (
                "ten_error_reset",
                (13 * WINDOW_SAMPLES)..(18 * WINDOW_SAMPLES),
            ),
        ] {
            let out_slice = &clean_all[range.clone()];
            let ref_slice = &mic[range.clone()];
            // Exact 0-lag normalized correlation against original sine (no 430-sample jump!).
            let mut dot = 0.0f64;
            let mut ea = 0.0f64;
            let mut eb = 0.0f64;
            for (&a, &b) in out_slice.iter().zip(ref_slice.iter()) {
                dot += f64::from(a) * f64::from(b);
                ea += f64::from(a) * f64::from(a);
                eb += f64::from(b) * f64::from(b);
            }
            let zero_lag_corr = dot / (ea * eb).sqrt().max(1e-12);
            // Check no 10 ms sub-block drops to silence (would catch a 430-sample reset hole!).
            let min_frame_rms = out_slice
                .chunks(AEC_FRAME_SAMPLES)
                .map(rms)
                .fold(f32::INFINITY, f32::min);
            // Check max sample-to-sample step is smooth (for 400 Hz @ 48 kHz amp 0.25, max ideal
            // step is 2*pi*400/48000*0.25 = 0.0131; an unaligned 430-sample jump causes > 0.25!).
            let max_step = out_slice
                .windows(2)
                .map(|w| (w[1] - w[0]).abs())
                .fold(0.0f32, f32::max);
            eprintln!(
                "[AEC fallback continuity {}] zero_lag_corr={:.4} min_frame_rms={:.4} max_step={:.4}",
                label, zero_lag_corr, min_frame_rms, max_step
            );
            assert!(
                zero_lag_corr > 0.98,
                "{label}: phase jump detected (zero_lag_corr={zero_lag_corr:.4}, expected > 0.98)"
            );
            assert!(
                min_frame_rms > 0.12,
                "{label}: silence hole detected (min_frame_rms={min_frame_rms:.4})"
            );
            assert!(
                max_step < 0.06,
                "{label}: waveform discontinuity detected (max_step={max_step:.4})"
            );
        }
    }

    #[test]
    fn short_and_long_capture_error_runs_preserve_non_periodic_impulses_without_replay() {
        // Finding 5 regression test:
        // Non-periodic distinct-impulse test across 1, 2, 9, 10, and 11 consecutive injected
        // capture errors (`gpt-6.3-astra` pattern: impulse 1 at sample 19,851, error run starting
        // on the very next frame at window 5 -> frame_mic [20,160..20,640], impulse 2 at 20,460),
        // PLUS boundary impulses right before the frame end (20,150) and inside `[430..480]` of
        // the recovery frame (`20,160 + N*480 + 15`) to verify zero stale QMF/block replay!
        let total = 10 * WINDOW_SAMPLES; // 48,000 samples (1.0 s)
        let imp1_idx = 19_851usize;
        let imp2_idx = 20_460usize;

        for &err_run in &[1u32, 2, 9, 10, 11] {
            let mut mic = vec![0.0f32; total];
            mic[imp1_idx] = 0.5;
            mic[imp2_idx] = 0.6;
            let sys = vec![0.0f32; total];

            let mut aec = PipelineEchoCanceller::new(PIPELINE_SAMPLE_RATE);
            let mut clean_all = Vec::with_capacity(total);
            for (win_idx, (m, s)) in mic
                .chunks(WINDOW_SAMPLES)
                .zip(sys.chunks(WINDOW_SAMPLES))
                .enumerate()
            {
                if win_idx == 5 {
                    aec.inject_capture_errors = err_run;
                }
                let (cm, _) = aec.process_window(m, s);
                clean_all.extend_from_slice(&cm);
            }
            let (tm, _) = aec.process_final_window(&[], &[]);
            clean_all.extend_from_slice(&tm);
            assert_eq!(clean_all.len(), total);

            let replay_idx = imp1_idx + (err_run as usize) * AEC_FRAME_SAMPLES;
            let imp1_val = clean_all[imp1_idx];
            let imp2_val = clean_all[imp2_idx];
            let replay_val = clean_all[replay_idx];

            // Measure max spurious energy outside tight +/-48-sample neighborhoods around the two
            // true impulses (accounts for Sonora's 46-sample 3-band FIR filter skirt).
            let max_spurious = clean_all
                .iter()
                .enumerate()
                .filter(|&(i, _)| i.abs_diff(imp1_idx) > 48 && i.abs_diff(imp2_idx) > 48)
                .map(|(_, &v)| v.abs())
                .fold(0.0f32, f32::max);

            eprintln!(
                "[AEC non-periodic errors={err_run}] imp1@{imp1_idx}={imp1_val:.4} \
                 imp2@{imp2_idx}={imp2_val:.4} replay@{replay_idx}={replay_val:.6} \
                 max_spurious={max_spurious:.6} resets={}",
                aec.telemetry().resets
            );
            assert!(
                imp1_val > 0.45,
                "err_run={err_run}: impulse 1 missing at {imp1_idx} (got {imp1_val})"
            );
            assert!(
                imp2_val > 0.55,
                "err_run={err_run}: impulse 2 lost at {imp2_idx} (got {imp2_val})"
            );
            assert!(
                replay_val.abs() < 1e-4,
                "err_run={err_run}: impulse 1 replayed at {replay_idx} (val={replay_val})"
            );
            assert!(
                max_spurious < 0.01,
                "err_run={err_run}: spurious replay/leakage detected (max={max_spurious})"
            );
        }

        // Boundary check: impulse right before the error-frame boundary (20,150 -> 10 samples
        // before end of frame k-1, whose FIR tail crosses into [430..480] of the recovery frame)
        // AND impulse inside [430..480] of the first recovery frame (`20,160 + N*480 + 15`).
        for &err_run in &[1u32, 2, 9] {
            let boundary_pre_idx = 20_150usize;
            let recovery_tail_idx = 20_160usize + (err_run as usize) * AEC_FRAME_SAMPLES + 15;
            let replay_boundary_idx = boundary_pre_idx + (err_run as usize) * AEC_FRAME_SAMPLES;

            let mut mic = vec![0.0f32; total];
            mic[boundary_pre_idx] = 0.5;
            mic[recovery_tail_idx] = 0.6;
            let sys = vec![0.0f32; total];

            let mut aec = PipelineEchoCanceller::new(PIPELINE_SAMPLE_RATE);
            let mut clean_all = Vec::with_capacity(total);
            for (win_idx, (m, s)) in mic
                .chunks(WINDOW_SAMPLES)
                .zip(sys.chunks(WINDOW_SAMPLES))
                .enumerate()
            {
                if win_idx == 5 {
                    aec.inject_capture_errors = err_run;
                }
                let (cm, _) = aec.process_window(m, s);
                clean_all.extend_from_slice(&cm);
            }
            let (tm, _) = aec.process_final_window(&[], &[]);
            clean_all.extend_from_slice(&tm);

            let pre_val = clean_all[boundary_pre_idx];
            let rec_val = clean_all[recovery_tail_idx];
            let max_spurious = clean_all
                .iter()
                .enumerate()
                .filter(|&(i, _)| {
                    i.abs_diff(boundary_pre_idx) > 48 && i.abs_diff(recovery_tail_idx) > 48
                })
                .map(|(_, &v)| v.abs())
                .fold(0.0f32, f32::max);
            let replay_val = clean_all[replay_boundary_idx];

            eprintln!(
                "[AEC boundary errors={err_run}] pre@{boundary_pre_idx}={pre_val:.4} \
                 rec_tail@{recovery_tail_idx}={rec_val:.4} replay@{replay_boundary_idx}={replay_val:.6} \
                 max_spurious={max_spurious:.6}"
            );
            assert!(
                pre_val > 0.45,
                "err_run={err_run}: boundary pre-impulse lost (got {pre_val})"
            );
            assert!(
                rec_val > 0.55,
                "err_run={err_run}: recovery [430..480] impulse lost (got {rec_val})"
            );
            assert!(
                replay_val.abs() < 1e-4,
                "err_run={err_run}: boundary impulse replayed at {replay_boundary_idx} (val={replay_val})"
            );
            assert!(
                max_spurious < 0.01,
                "err_run={err_run}: boundary leakage detected (max={max_spurious})"
            );
        }
    }

    #[test]
    fn sustained_twenty_second_echo_reconvergence_after_capture_errors() {
        // Finding 4 (HIGH) regression test:
        // Sustained 20-second echo-reconvergence test with `-60 ms` render skew:
        //   - Measure healthy 0-error baseline across `t = 4..5 s` and `t = 6..20 s`.
        //   - Inject `1`, `2`, and `10` consecutive capture errors at `t = 2 s` (window 20).
        //   - Assert prompt reconvergence (`>= 35 dB` within 2-3 s, i.e. `t = 4..5 s`) AND
        //     sustained suppression (`>= 50 dB` across `t = 6..20 s`)!
        let duration_s = 20.0f32;
        let shift = 60 * RATE / 1000;
        let mut far = speech_like_signal(duration_s, 0.14, 601, 148.0);
        let total = far.len();
        far[total - shift..].fill(0.0);
        let echo = simulate_room_echo(&far, 0, 0.65, 602);
        let mut late_sys = vec![0.0f32; total];
        late_sys[shift..].copy_from_slice(&far[..total - shift]);

        let eval_early = (4 * RATE)..(5 * RATE); // 2..3 s after t=2 s error injection
        let eval_sustained = (6 * RATE)..(total - shift); // t = 6..19.94 s sustained

        for &err_run in &[0u32, 1, 2, 10] {
            let mut aec = PipelineEchoCanceller::new(PIPELINE_SAMPLE_RATE);
            let mut clean_aec = Vec::with_capacity(total);
            for (win_idx, (m, s)) in echo
                .chunks(WINDOW_SAMPLES)
                .zip(late_sys.chunks(WINDOW_SAMPLES))
                .enumerate()
            {
                if err_run > 0 && win_idx == 20 {
                    aec.inject_capture_errors = err_run;
                }
                let (cm, _) = aec.process_window(m, s);
                clean_aec.extend_from_slice(&cm);
            }
            let (tm, _) = aec.process_final_window(&[], &[]);
            clean_aec.extend_from_slice(&tm);
            assert_eq!(clean_aec.len(), total);

            // Real production chain: `PipelineEchoCanceller (enforce_hpf=false) -> MicProcessor (80 Hz HPF)`.
            let mut mic_proc = MicProcessor::new(Arc::new(AtomicBool::new(false)));
            let clean_all = mic_proc.process_final(&clean_aec);
            assert_eq!(clean_all.len(), total);

            let early_sup_db =
                rms_db(&echo[eval_early.clone()]) - rms_db(&clean_all[eval_early.clone()]);
            let sustained_sup_db =
                rms_db(&echo[eval_sustained.clone()]) - rms_db(&clean_all[eval_sustained.clone()]);
            let tel = aec.telemetry();
            eprintln!(
                "[AEC 20s -60ms errors={err_run}] early_4..5s={early_sup_db:.1}dB \
                 sustained_6..20s={sustained_sup_db:.1}dB resets={} capture_err={}",
                tel.resets, tel.capture_errors
            );
            assert!(
                early_sup_db >= 35.0,
                "errors={err_run}: failed prompt reconvergence at t=4..5s ({early_sup_db:.1} dB < 35.0 dB)"
            );
            assert!(
                sustained_sup_db >= 50.0,
                "errors={err_run}: failed sustained 6..20s echo suppression ({sustained_sup_db:.1} dB < 50.0 dB)"
            );
        }
    }
}
