//! Acoustic Echo Cancellation (WebRTC AEC3 via `sonora`) for the 48 kHz mono audio pipeline.
//!
//! Eliminates desk-speaker playback bleeding into open microphones (webcam, laptop, or room
//! mics) before mixing into `audio.mp4`, routing to live ASR sessions, and metering mic levels.
//! Enabled for `Online` and `Phone` modes where system audio is active; completely bypassed in
//! `InPerson` mode.

use log::{info, warn};
use sonora::config::{EchoCanceller, MaxProcessingRate, Pipeline, TransparentModeType};
use sonora::{AudioProcessing, Config, StreamConfig};

use super::pipeline::PIPELINE_SAMPLE_RATE;

/// 10 ms frame at 48 kHz (WebRTC APM native block size).
pub const AEC_FRAME_SAMPLES: usize = (PIPELINE_SAMPLE_RATE as usize) / 100;

/// Snapshot of AEC3 telemetry for pipeline diagnostics and logging.
#[derive(Debug, Clone, Copy, Default)]
pub struct AecTelemetry {
    pub frames_processed: u64,
    pub resets: u64,
    pub echo_return_loss_db: Option<f64>,
    pub echo_return_loss_enhancement_db: Option<f64>,
    pub delay_ms: Option<i32>,
}

/// Stateful 48 kHz mono WebRTC AEC3 processor for aligned `(mic, sys)` pipeline windows.
///
/// Runs desktop AEC3 (`EchoCanceller` with HMM transparent mode for headset preservation and
/// rapid speaker-bleed engagement) without redundant noise suppression or AGC, since
/// `MicProcessor` owns microphone conditioning.
pub struct PipelineEchoCanceller {
    sample_rate: u32,
    frame_samples: usize,
    apm: AudioProcessing,
    mic_buffer: Vec<f32>,
    sys_buffer: Vec<f32>,
    render_scratch: Vec<f32>,
    capture_scratch: Vec<f32>,
    padded_mic: Vec<f32>,
    padded_sys: Vec<f32>,
    frames_processed: u64,
    resets: u64,
}

impl PipelineEchoCanceller {
    pub fn new(sample_rate: u32) -> Self {
        let frame_samples = (sample_rate as usize) / 100;
        assert!(
            frame_samples > 0,
            "AEC sample rate must be at least 100 Hz, got {sample_rate}"
        );
        let apm = Self::build_apm(sample_rate);
        info!(
            "[AEC] Initialized WebRTC AEC3 ({} Hz mono, {}-sample frames, transparent_mode=Hmm)",
            sample_rate, frame_samples
        );
        Self {
            sample_rate,
            frame_samples,
            apm,
            mic_buffer: Vec::with_capacity(frame_samples * 2),
            sys_buffer: Vec::with_capacity(frame_samples * 2),
            render_scratch: vec![0.0; frame_samples],
            capture_scratch: vec![0.0; frame_samples],
            padded_mic: vec![0.0; frame_samples],
            padded_sys: vec![0.0; frame_samples],
            frames_processed: 0,
            resets: 0,
        }
    }

    fn build_apm(sample_rate: u32) -> AudioProcessing {
        let stream_cfg = StreamConfig::new(sample_rate, 1);
        AudioProcessing::builder()
            .config(Config {
                pipeline: Pipeline {
                    maximum_internal_processing_rate: MaxProcessingRate::Rate48kHz,
                    multi_channel_render: false,
                    multi_channel_capture: false,
                    ..Pipeline::default()
                },
                echo_canceller: Some(EchoCanceller {
                    enforce_high_pass_filtering: true,
                    transparent_mode: TransparentModeType::Hmm,
                }),
                ..Config::default()
            })
            .render_config(stream_cfg)
            .capture_config(stream_cfg)
            .build()
    }

    /// Re-initialize the echo canceller cleanly after a live microphone or playback switch so
    /// no stale delay estimate or filter taps carry over across acoustic paths.
    pub fn reset(&mut self) {
        self.apm = Self::build_apm(self.sample_rate);
        self.mic_buffer.clear();
        self.sys_buffer.clear();
        self.resets += 1;
    }

    /// Process an aligned `(mic, sys)` window (typically 100 ms = 10 × 480 samples at 48 kHz).
    ///
    /// Full 10 ms frames are processed immediately with zero extra buffering on aligned windows;
    /// any sub-10 ms tail is retained until the next call or [`Self::process_final_window`].
    pub fn process_window(&mut self, mic: &[f32], sys: &[f32]) -> Vec<f32> {
        let len = mic.len().max(sys.len());
        if len == 0 {
            return Vec::new();
        }

        // Fast path for normal 100 ms aligned windows (exact multiple of 10 ms, empty buffers).
        #[allow(clippy::manual_is_multiple_of)]
        if self.mic_buffer.is_empty()
            && self.sys_buffer.is_empty()
            && mic.len() == sys.len()
            && len % self.frame_samples == 0
        {
            let mut out = Vec::with_capacity(len);
            for (mic_frame, sys_frame) in mic
                .chunks_exact(self.frame_samples)
                .zip(sys.chunks_exact(self.frame_samples))
            {
                self.process_frame(mic_frame, sys_frame, &mut out);
            }
            return out;
        }

        self.mic_buffer.extend_from_slice(mic);
        if mic.len() < len {
            self.mic_buffer
                .resize(self.mic_buffer.len() + (len - mic.len()), 0.0);
        }
        self.sys_buffer.extend_from_slice(sys);
        if sys.len() < len {
            self.sys_buffer
                .resize(self.sys_buffer.len() + (len - sys.len()), 0.0);
        }

        let frames = self.mic_buffer.len() / self.frame_samples;
        if frames == 0 {
            return Vec::new();
        }

        let to_consume = frames * self.frame_samples;
        let mut out = Vec::with_capacity(to_consume);
        for frame_idx in 0..frames {
            let start = frame_idx * self.frame_samples;
            let end = start + self.frame_samples;
            self.padded_mic
                .copy_from_slice(&self.mic_buffer[start..end]);
            self.padded_sys
                .copy_from_slice(&self.sys_buffer[start..end]);
            self.process_padded_frame(&mut out);
        }
        self.mic_buffer.drain(..to_consume);
        self.sys_buffer.drain(..to_consume);
        out
    }

    /// Process the final drain window at recording stop, zero-padding any sub-10 ms remainder
    /// through one last AEC3 frame and truncating back to the exact input length.
    pub fn process_final_window(&mut self, mic: &[f32], sys: &[f32]) -> Vec<f32> {
        let mut out = self.process_window(mic, sys);
        let rem = self.mic_buffer.len();
        if rem > 0 {
            self.padded_mic[..rem].copy_from_slice(&self.mic_buffer);
            self.padded_mic[rem..].fill(0.0);
            self.padded_sys[..rem].copy_from_slice(&self.sys_buffer);
            self.padded_sys[rem..].fill(0.0);

            if let Err(e) = self
                .apm
                .process_render_f32(&[&self.padded_sys], &mut [&mut self.render_scratch])
            {
                warn!("[AEC] WebRTC render frame error on final tail: {}", e);
            }
            match self
                .apm
                .process_capture_f32(&[&self.padded_mic], &mut [&mut self.capture_scratch])
            {
                Ok(()) => out.extend_from_slice(&self.capture_scratch[..rem]),
                Err(e) => {
                    warn!("[AEC] WebRTC capture frame error on final tail: {}", e);
                    out.extend_from_slice(&self.padded_mic[..rem]);
                }
            }
            self.frames_processed += 1;
            self.mic_buffer.clear();
            self.sys_buffer.clear();
        }
        out
    }

    /// Current AEC3 diagnostics (ERL, ERLE, delay estimate, frame & reset counts).
    pub fn telemetry(&self) -> AecTelemetry {
        let stats = self.apm.statistics();
        AecTelemetry {
            frames_processed: self.frames_processed,
            resets: self.resets,
            echo_return_loss_db: stats.echo_return_loss,
            echo_return_loss_enhancement_db: stats.echo_return_loss_enhancement,
            delay_ms: stats.delay_ms,
        }
    }

    fn process_frame(&mut self, mic_frame: &[f32], sys_frame: &[f32], out: &mut Vec<f32>) {
        if let Err(e) = self
            .apm
            .process_render_f32(&[sys_frame], &mut [&mut self.render_scratch])
        {
            warn!("[AEC] WebRTC render frame error: {}", e);
        }
        match self
            .apm
            .process_capture_f32(&[mic_frame], &mut [&mut self.capture_scratch])
        {
            Ok(()) => out.extend_from_slice(&self.capture_scratch),
            Err(e) => {
                warn!("[AEC] WebRTC capture frame error: {}", e);
                out.extend_from_slice(mic_frame);
            }
        }
        self.frames_processed += 1;
    }

    fn process_padded_frame(&mut self, out: &mut Vec<f32>) {
        if let Err(e) = self
            .apm
            .process_render_f32(&[&self.padded_sys], &mut [&mut self.render_scratch])
        {
            warn!("[AEC] WebRTC render frame error: {}", e);
        }
        match self
            .apm
            .process_capture_f32(&[&self.padded_mic], &mut [&mut self.capture_scratch])
        {
            Ok(()) => out.extend_from_slice(&self.capture_scratch),
            Err(e) => {
                warn!("[AEC] WebRTC capture frame error: {}", e);
                out.extend_from_slice(&self.padded_mic);
            }
        }
        self.frames_processed += 1;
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
    /// Unlike stationary pink noise, this excites both WebRTC AEC3's delay/filter estimators and
    /// WebRTC NS's speech/noise classifier like real human speech.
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
            // Natural prosody pitch contour around base_f0_hz.
            let f0 = base_f0_hz
                * (1.0
                    + 0.16 * (std::f32::consts::TAU * 1.3 * t + seed as f32).sin()
                    + 0.08 * (std::f32::consts::TAU * 2.9 * t + (seed as f32) * 0.7).cos());
            phase += std::f64::consts::TAU * f64::from(f0) / RATE as f64;

            // Rich harmonic glottal source (harmonics 1..14 cover ~130 Hz – 2.5 kHz,
            // with formant weighting around F1 ~500 Hz and F2 ~1500 Hz).
            let mut voiced = 0.0f32;
            for h in 1..=14u32 {
                let freq = f0 * h as f32;
                let f1 = (-((freq - 550.0) / 300.0).powi(2)).exp();
                let f2 = 0.75 * (-((freq - 1650.0) / 550.0).powi(2)).exp();
                let f3 = 0.35 * (-((freq - 2900.0) / 700.0).powi(2)).exp();
                let weight = 0.20 / (h as f32).sqrt() + 0.8 * (f1 + f2 + f3);
                voiced += weight * (phase * f64::from(h)).sin() as f32;
            }

            // Consonant / broadband aspiration noise (excites full spectrum for AEC3 delay lock).
            let white = rng.next_f32();
            lp1 += lp_alpha * (white - lp1);
            lp2 += lp_alpha * (lp1 - lp2);
            let consonant_gate =
                ((std::f32::consts::TAU * 5.3 * t + seed as f32).sin() > 0.35) as i32 as f32;
            let raw = voiced * 0.65 + lp2 * (0.45 + 0.9 * consonant_gate);

            let hp = hp_alpha * (hp_prev_y + raw - hp_prev_x);
            hp_prev_x = raw;
            hp_prev_y = hp;

            // Natural syllabic modulation with short pauses (~3.5 Hz syllables + ~0.9 Hz phrasing).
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
        let lp_alpha = 0.38f32; // ~3.8 kHz speaker/room roll-off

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
                lp + 0.0004 * rng.next_f32() // ~-68 dBFS room floor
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

    fn run_windows(aec: &mut PipelineEchoCanceller, mic: &[f32], sys: &[f32]) -> Vec<f32> {
        assert_eq!(mic.len(), sys.len());
        let mut out = Vec::with_capacity(mic.len());
        let mut offset = 0;
        while offset + WINDOW_SAMPLES <= mic.len() {
            let clean = aec.process_window(
                &mic[offset..offset + WINDOW_SAMPLES],
                &sys[offset..offset + WINDOW_SAMPLES],
            );
            out.extend_from_slice(&clean);
            offset += WINDOW_SAMPLES;
        }
        if offset < mic.len() {
            let clean = aec.process_final_window(&mic[offset..], &sys[offset..]);
            out.extend_from_slice(&clean);
        }
        out
    }

    /// Maximum normalized cross-correlation between `a` and `b` over lags `0..=max_lag`
    /// (allowing for small filter group delay through WebRTC/MicProcessor).
    fn max_correlation(a: &[f32], b: &[f32], max_lag: usize) -> f32 {
        let len = a.len().min(b.len());
        if len <= max_lag {
            return 0.0;
        }
        let span = len - max_lag;
        let mut best = 0.0f32;
        for lag in 0..=max_lag {
            let mut dot = 0.0f64;
            let mut ea = 0.0f64;
            let mut eb = 0.0f64;
            for i in 0..span {
                let x = f64::from(a[i + lag]);
                let y = f64::from(b[i]);
                dot += x * y;
                ea += x * x;
                eb += y * y;
            }
            let denom = (ea * eb).sqrt();
            if denom > 1e-12 {
                best = best.max((dot / denom).abs() as f32);
            }
        }
        best
    }

    #[test]
    fn cancels_delayed_room_echo_across_realistic_speaker_delays_and_prevents_mix_doubling() {
        let far = speech_like_signal(5.0, 0.14, 42, 145.0);
        let steady_start = 2 * RATE; // measure steady state after 2.0 s convergence

        for &delay_ms in &[20usize, 45, 50, 100, 180] {
            let echo_raw = simulate_room_echo(&far, delay_ms, 0.65, 100 + delay_ms as u64);
            // Pass through open-room MicProcessor just like the real Logitech BRIO capture path.
            let mut mic_proc = MicProcessor::new(Arc::new(AtomicBool::new(false)));
            let mic = mic_proc.process(&echo_raw);
            let n = mic.len().min(far.len());
            let mic = &mic[..n];
            let sys = &far[..n];

            let mut aec = PipelineEchoCanceller::new(PIPELINE_SAMPLE_RATE);
            let clean_mic = run_windows(&mut aec, mic, sys);
            assert_eq!(clean_mic.len(), n);

            let echo_in_db = rms_db(&mic[steady_start..]);
            let clean_out_db = rms_db(&clean_mic[steady_start..]);
            let suppression_db = echo_in_db - clean_out_db;

            let raw_mixed = mix_window(&mic[steady_start..], &sys[steady_start..]);
            let clean_mixed = mix_window(&clean_mic[steady_start..], &sys[steady_start..]);
            let sys_db = rms_db(&sys[steady_start..]);
            let raw_mix_diff_db = rms_db(&raw_mixed) - sys_db;
            let clean_mix_diff_db = (rms_db(&clean_mixed) - sys_db).abs();
            let telemetry = aec.telemetry();

            eprintln!(
                "[AEC test delay={}ms] echo_in={:.1}dBFS clean_out={:.1}dBFS suppression={:.1}dB \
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
                suppression_db >= 15.0,
                "delay={}ms: expected >= 15.0 dB echo suppression, got {:.1} dB",
                delay_ms,
                suppression_db
            );
            assert!(
                clean_mix_diff_db <= 1.5,
                "delay={}ms: clean mix drifted {:.2} dB from pure sys (expected <= 1.5 dB)",
                delay_ms,
                clean_mix_diff_db
            );
        }
    }

    #[test]
    fn preserves_near_end_speech_when_system_is_silent_in_open_room_and_headset_modes() {
        let near = speech_like_signal(3.0, 0.12, 77, 130.0);
        let silent_sys = vec![0.0f32; near.len()];
        let steady_start = RATE / 2; // skip initial 500 ms filter/gate warmup

        // 1. Direct PipelineEchoCanceller with zero-filled sys.
        let mut aec = PipelineEchoCanceller::new(PIPELINE_SAMPLE_RATE);
        let clean_direct = run_windows(&mut aec, &near, &silent_sys);
        let loss_direct = rms_db(&near[steady_start..]) - rms_db(&clean_direct[steady_start..]);
        eprintln!("[AEC near-end sys=0 direct] loss={:.2} dB", loss_direct);
        assert!(
            loss_direct.abs() < 1.0,
            "direct near-end speech attenuated by {:.2} dB (expected < 1.0 dB)",
            loss_direct
        );

        // 2. Open-room MicProcessor -> PipelineEchoCanceller.
        let mut open_proc = MicProcessor::new(Arc::new(AtomicBool::new(false)));
        let open_mic = open_proc.process(&near);
        let mut aec_open = PipelineEchoCanceller::new(PIPELINE_SAMPLE_RATE);
        let clean_open = run_windows(&mut aec_open, &open_mic, &silent_sys[..open_mic.len()]);
        let loss_open = rms_db(&open_mic[steady_start..]) - rms_db(&clean_open[steady_start..]);
        eprintln!("[AEC near-end sys=0 open_room] loss={:.2} dB", loss_open);
        assert!(
            loss_open.abs() < 1.0,
            "open-room near-end speech attenuated by {:.2} dB (expected < 1.0 dB)",
            loss_open
        );

        // 3. Headset-isolated MicProcessor -> PipelineEchoCanceller.
        let mut iso_proc = MicProcessor::new(Arc::new(AtomicBool::new(true)));
        let iso_mic = iso_proc.process(&near);
        let mut aec_iso = PipelineEchoCanceller::new(PIPELINE_SAMPLE_RATE);
        let clean_iso = run_windows(&mut aec_iso, &iso_mic, &silent_sys[..iso_mic.len()]);
        let loss_iso = rms_db(&iso_mic[steady_start..]) - rms_db(&clean_iso[steady_start..]);
        eprintln!("[AEC near-end sys=0 headset_iso] loss={:.2} dB", loss_iso);
        assert!(
            loss_iso.abs() < 1.0,
            "headset-isolated near-end speech attenuated by {:.2} dB (expected < 1.0 dB)",
            loss_iso
        );
    }

    #[test]
    fn headset_isolated_speech_with_active_system_audio_is_not_distorted_or_dropped() {
        // Simulates a Jabra headset (`MicProcessor(isolated = true)`): loud far-end on `sys`,
        // zero acoustic echo on `mic`. During the first 2.5 s remote speech plays while the user
        // listens (`CloseMicGate` emits digital silence), letting AEC3's HMM transparent mode
        // recognize the echo-free headset path. From 2.5 s onward the user speaks simultaneously
        // with active `sys` and every syllable must pass through cleanly without distortion.
        let far = speech_like_signal(5.5, 0.15, 201, 165.0);
        let near = speech_like_signal(5.5, 0.12, 202, 125.0);
        let speak_start = 5 * RATE / 2; // 2.5 s
        let raw_mic: Vec<f32> = (0..far.len())
            .map(|i| if i >= speak_start { near[i] } else { 0.0 })
            .collect();

        let mut iso_proc = MicProcessor::new(Arc::new(AtomicBool::new(true)));
        let iso_mic = iso_proc.process(&raw_mic);
        let n = iso_mic.len().min(far.len());

        let mut aec = PipelineEchoCanceller::new(PIPELINE_SAMPLE_RATE);
        let clean = run_windows(&mut aec, &iso_mic[..n], &far[..n]);

        let eval = speak_start + RATE / 10..n; // skip 100 ms gate onset
        let loss_db = rms_db(&iso_mic[eval.clone()]) - rms_db(&clean[eval.clone()]);
        let corr = max_correlation(&clean[eval.clone()], &iso_mic[eval], 480);
        eprintln!(
            "[AEC headset+active_sys] loss={:.2}dB corr={:.3}",
            loss_db, corr
        );

        assert!(
            loss_db.abs() < 1.0,
            "headset speech with active sys lost {:.2} dB (expected < 1.0 dB)",
            loss_db
        );
        assert!(
            corr > 0.85,
            "headset speech waveform correlation too low: {:.3}",
            corr
        );
    }

    #[test]
    fn preserves_near_end_during_double_talk_while_rejecting_echo() {
        let far = speech_like_signal(5.0, 0.14, 301, 160.0);
        let echo = simulate_room_echo(&far, 45, 0.65, 302);
        let near = speech_like_signal(5.0, 0.13, 303, 118.0);

        // First 2.0 s: far-end only (converge AEC3). Seconds 2.0..5.0: simultaneous double-talk.
        let dt_start = 2 * RATE;
        let mic: Vec<f32> = (0..far.len())
            .map(|i| {
                let talk = if i >= dt_start { near[i] } else { 0.0 };
                (echo[i] + talk).clamp(-0.99, 0.99)
            })
            .collect();

        let mut aec = PipelineEchoCanceller::new(PIPELINE_SAMPLE_RATE);
        let clean = run_windows(&mut aec, &mic, &far);

        let eval = dt_start + RATE / 2..far.len();
        let near_corr = max_correlation(&clean[eval.clone()], &near[eval.clone()], 480);
        let echo_corr_before = max_correlation(&mic[eval.clone()], &echo[eval.clone()], 480);
        let echo_corr_after = max_correlation(&clean[eval.clone()], &echo[eval.clone()], 480);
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
            near_corr > 0.70,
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
    fn reset_reconverges_after_device_switch_and_handles_sub_frame_tails() {
        // Phase 1: 20 ms echo path; Phase 2 (after reset): 90 ms echo path.
        let far1 = speech_like_signal(3.5, 0.14, 401, 140.0);
        let echo1 = simulate_room_echo(&far1, 20, 0.55, 402);
        let far2 = speech_like_signal(3.5, 0.14, 403, 155.0);
        let echo2 = simulate_room_echo(&far2, 90, 0.70, 404);

        let mut aec = PipelineEchoCanceller::new(PIPELINE_SAMPLE_RATE);
        let clean1 = run_windows(&mut aec, &echo1, &far1);
        let sup1 = rms_db(&echo1[2 * RATE..]) - rms_db(&clean1[2 * RATE..]);

        aec.reset();
        let clean2 = run_windows(&mut aec, &echo2, &far2);
        let sup2 = rms_db(&echo2[2 * RATE..]) - rms_db(&clean2[2 * RATE..]);

        eprintln!(
            "[AEC reset 20ms->90ms] sup_before={:.1}dB sup_after={:.1}dB resets={}",
            sup1,
            sup2,
            aec.telemetry().resets
        );
        assert_eq!(aec.telemetry().resets, 1);
        assert!(
            sup1 >= 15.0 && sup2 >= 15.0,
            "expected >= 15 dB suppression before ({:.1} dB) and after reset ({:.1} dB)",
            sup1,
            sup2
        );

        // Sub-frame tail handling: non-480-multiple lengths must never panic or drop samples.
        for &tail_len in &[1usize, 137, 479, 480, 481, 700, 5003] {
            let mut aec_tail = PipelineEchoCanceller::new(PIPELINE_SAMPLE_RATE);
            let mic = vec![0.05f32; tail_len];
            let sys = vec![0.02f32; tail_len];
            let out = aec_tail.process_final_window(&mic, &sys);
            assert_eq!(out.len(), tail_len, "tail_len={tail_len}");
        }

        // Streaming sub-10 ms chunks + final drain tail preserve exact sample count.
        let mut aec_stream = PipelineEchoCanceller::new(PIPELINE_SAMPLE_RATE);
        let mut total_out = 0usize;
        for _ in 0..10 {
            let chunk = vec![0.02f32; 160];
            total_out += aec_stream.process_window(&chunk, &chunk).len();
        }
        let final_tail = vec![0.02f32; 137];
        total_out += aec_stream
            .process_final_window(&final_tail, &final_tail)
            .len();
        assert_eq!(total_out, 10 * 160 + 137);
    }

    #[test]
    fn cpu_performance_ten_seconds_of_48khz_audio() {
        let far = speech_like_signal(10.0, 0.14, 501, 150.0);
        let mic = simulate_room_echo(&far, 50, 0.60, 502);
        let mut aec = PipelineEchoCanceller::new(PIPELINE_SAMPLE_RATE);

        let started = Instant::now();
        let clean = run_windows(&mut aec, &mic, &far);
        let elapsed = started.elapsed();
        let rtf = elapsed.as_secs_f64() / 10.0;

        assert_eq!(clean.len(), mic.len());
        eprintln!(
            "[AEC CPU bench] 10.0s @ 48kHz processed in {:.1}ms (RTF={:.4}, {:.2}% of 1 core)",
            elapsed.as_secs_f64() * 1000.0,
            rtf,
            rtf * 100.0
        );
        // Even in unoptimized debug builds, 10 s of audio should stay well under real-time.
        assert!(
            rtf < 0.80,
            "AEC3 unexpectedly slow: {:.1}ms for 10s audio (RTF={:.3})",
            elapsed.as_secs_f64() * 1000.0,
            rtf
        );
    }
}
