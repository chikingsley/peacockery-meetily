//! Microphone conditioning and live-toggleable voice isolation (48 kHz mono, 10 ms frames).
//!
//! Replaces the legacy unbounded EBU R128 loudness normalizer, which amplified office silence and
//! distant coworkers by +30 to +60 dB before speech began. Two clean modes are supported:
//!
//! - **Isolated (`isolated = true`)**: WebRTC high-pass filter + High noise suppression
//!   (`sonora`), followed by a 10 ms lookahead speech-band close-mic gate that mutes far-field
//!   office voices (`-55` to `-75 dBFS`) to digital silence while preserving close-mic headset
//!   speech (`-15` to `-35 dBFS`) without clipping consonants, plus a `-1.0 dBTP` peak limiter.
//! - **Open room (`isolated = false`)**: WebRTC 80 Hz high-pass filter and `-1.0 dBTP` peak
//!   limiter only (no noise gate, no noise suppression, and no silence-pumping gain), so distant
//!   speakers around a conference table are captured naturally.
//!
//! Both paths preserve continuous 48 kHz sample output (never dropping frames to WebSocket ASR).

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use log::{info, warn};
use serde::{Deserialize, Serialize};
use sonora::config::{HighPassFilter, NoiseSuppression, NoiseSuppressionLevel};
use sonora::{AudioProcessing, Config, StreamConfig};

use super::pipeline::PIPELINE_SAMPLE_RATE;
use crate::recording_context::RecordingMode;

/// 10 ms frame at 48 kHz (WebRTC APM native block size).
pub const MIC_FRAME_SAMPLES: usize = (PIPELINE_SAMPLE_RATE as usize) / 100;

/// User preference for microphone voice isolation (`recording_preferences.json`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MicIsolationPreference {
    /// Automatically isolate on headset / Bluetooth mics in online & phone modes; open room
    /// on laptop/webcam/conference mics and in-person meetings.
    #[default]
    Auto,
    /// Always isolate (close-mic gate + WebRTC NS + Windows Communications mode).
    On,
    /// Always open room (no gate, no noise suppression, full room capture).
    Off,
}

const HEADSET_KEYWORDS: &[&str] = &[
    "headset",
    "jabra",
    "airpods",
    "earpods",
    "bluetooth",
    "wireless",
    "hands-free",
    "bose",
    "sony",
    "beats",
    "buds",
    "galaxy",
    "poly",
    "plantronics",
    "sennheiser",
    "epos",
    "logi zone",
    "shokz",
    "aftershokz",
];

/// Returns true when the OS input device name looks like a personal headset or Bluetooth mic
/// worn close to one speaker's mouth (shared with `device_monitor` reconnect grace).
pub fn is_headset_mic(name: &str) -> bool {
    let lower = name.to_lowercase();
    HEADSET_KEYWORDS.iter().any(|needle| lower.contains(needle))
}

/// Resolves whether microphone voice isolation should be active for the given saved preference,
/// active device name, recording mode, and optional per-recording manual override.
pub fn resolve_mic_isolation(
    preference: MicIsolationPreference,
    mic_name: Option<&str>,
    mode: RecordingMode,
    session_override: Option<bool>,
) -> bool {
    if let Some(overridden) = session_override {
        return overridden;
    }
    match preference {
        MicIsolationPreference::On => true,
        MicIsolationPreference::Off => false,
        MicIsolationPreference::Auto => {
            mode != RecordingMode::InPerson && mic_name.is_some_and(is_headset_mic)
        }
    }
}

/// Direct-form I biquad filter used in the gate's 300–3400 Hz speech-band sidechain detector.
struct Biquad {
    b0: f32,
    b1: f32,
    b2: f32,
    a1: f32,
    a2: f32,
    x1: f32,
    x2: f32,
    y1: f32,
    y2: f32,
}

impl Biquad {
    fn highpass(sample_rate: f32, cutoff_hz: f32) -> Self {
        let w0 = std::f32::consts::TAU * cutoff_hz / sample_rate;
        let cos_w0 = w0.cos();
        let sin_w0 = w0.sin();
        let alpha = sin_w0 / std::f32::consts::SQRT_2;
        let a0 = 1.0 + alpha;
        Self {
            b0: (1.0 + cos_w0) * 0.5 / a0,
            b1: -(1.0 + cos_w0) / a0,
            b2: (1.0 + cos_w0) * 0.5 / a0,
            a1: -2.0 * cos_w0 / a0,
            a2: (1.0 - alpha) / a0,
            x1: 0.0,
            x2: 0.0,
            y1: 0.0,
            y2: 0.0,
        }
    }

    fn lowpass(sample_rate: f32, cutoff_hz: f32) -> Self {
        let w0 = std::f32::consts::TAU * cutoff_hz / sample_rate;
        let cos_w0 = w0.cos();
        let sin_w0 = w0.sin();
        let alpha = sin_w0 / std::f32::consts::SQRT_2;
        let a0 = 1.0 + alpha;
        Self {
            b0: (1.0 - cos_w0) * 0.5 / a0,
            b1: (1.0 - cos_w0) / a0,
            b2: (1.0 - cos_w0) * 0.5 / a0,
            a1: -2.0 * cos_w0 / a0,
            a2: (1.0 - alpha) / a0,
            x1: 0.0,
            x2: 0.0,
            y1: 0.0,
            y2: 0.0,
        }
    }

    #[inline]
    fn process(&mut self, x: f32) -> f32 {
        let y = self.b0 * x + self.b1 * self.x1 + self.b2 * self.x2
            - self.a1 * self.y1
            - self.a2 * self.y2;
        self.x2 = self.x1;
        self.x1 = x;
        self.y2 = self.y1;
        self.y1 = y;
        y
    }
}

/// Adaptive 10 ms lookahead speech-band close-mic gate.
///
/// Tracks the close-mic speaker's rolling speech level and silences lower-level ambient voices
/// while using a 10 ms lookahead buffer so initial consonants (`s`, `t`, `p`, `k`, `ch`) are
/// never clipped. Emits exact digital zeros (`0.0`) once released below `-60 dB` so downstream
/// neural ASR never decodes faint office chatter.
pub struct CloseMicGate {
    sc_hp: Biquad,
    sc_lp: Biquad,
    lookahead: Vec<f32>,
    open_db: f32,
    anchor_db: Option<f32>,
    anchor_frames: u32,
    gate_open: bool,
    consec_above: u32,
    hold_remaining: u32,
    gain: f32,
    attack_coeff: f32,
    release_coeff: f32,
}

impl CloseMicGate {
    /// Default open threshold before close-mic speech calibrates the adaptive anchor.
    /// Blocks `-55..-75 dBFS` office chatter from sample 0 while opening cleanly even on
    /// lower-gain headsets (`-30..-38 dBFS` raw WASAPI speech).
    const INITIAL_OPEN_DB: f32 = -44.0;
    /// Margin below the speaker's rolling close-mic level at which the gate opens.
    const ANCHOR_MARGIN_DB: f32 = 20.0;
    /// Safe adaptive threshold clamp (protects soft words while blocking `-55..-75 dBFS` chatter).
    const MIN_OPEN_DB: f32 = -48.0;
    const MAX_OPEN_DB: f32 = -38.0;
    /// Hysteresis between opening and closing to avoid chatter on word tails.
    const HYSTERESIS_DB: f32 = 6.0;
    /// Minimum speech-band dBFS required to update the close-mic anchor (never tracks room noise).
    const ANCHOR_FLOOR_DB: f32 = -40.0;
    /// Frames of close-mic speech (250 ms) before switching from initial threshold to adaptive.
    const ANCHOR_WARMUP_FRAMES: u32 = 25;
    /// Hold time after speech drops below close threshold (300 ms bridges natural word pauses).
    const HOLD_FRAMES: u32 = 30;
    /// Envelope attack/release time constants in seconds (90 ms tau -> -20 dB in 207 ms, hard 0 in 620 ms).
    const ATTACK_S: f32 = 0.005;
    const RELEASE_S: f32 = 0.090;
    /// Below `-60 dB` gain, snap cleanly to digital `0.0`.
    const HARD_ZERO_GAIN: f32 = 0.001;

    pub fn new(sample_rate: u32) -> Self {
        let sr = sample_rate as f32;
        Self {
            sc_hp: Biquad::highpass(sr, 300.0),
            sc_lp: Biquad::lowpass(sr, 3400.0),
            lookahead: vec![0.0; MIC_FRAME_SAMPLES],
            open_db: Self::INITIAL_OPEN_DB,
            anchor_db: None,
            anchor_frames: 0,
            gate_open: false,
            consec_above: 0,
            hold_remaining: 0,
            gain: 0.0,
            attack_coeff: 1.0 - (-1.0 / (sr * Self::ATTACK_S)).exp(),
            release_coeff: 1.0 - (-1.0 / (sr * Self::RELEASE_S)).exp(),
        }
    }

    /// Current dynamic open threshold in dBFS (exposed for diagnostics and unit tests).
    pub fn open_threshold_db(&self) -> f32 {
        self.open_db
    }

    /// True while the gate is currently open.
    pub fn is_open(&self) -> bool {
        self.gate_open
    }

    /// Reset transient hold/lookahead when toggling isolation live so no stale buffer leaks.
    pub fn reset_transient(&mut self) {
        self.lookahead.fill(0.0);
        self.consec_above = 0;
        self.hold_remaining = 0;
        self.gate_open = false;
        self.gain = 0.0;
    }

    /// Process one 10 ms (`MIC_FRAME_SAMPLES`) frame, writing the delayed, gated frame into `out`.
    pub fn process_frame(&mut self, frame: &[f32], out: &mut [f32]) {
        debug_assert_eq!(frame.len(), MIC_FRAME_SAMPLES);
        debug_assert_eq!(out.len(), MIC_FRAME_SAMPLES);

        let mut energy = 0.0f32;
        for &s in frame {
            let bp = self.sc_lp.process(self.sc_hp.process(s));
            energy += bp * bp;
        }
        let rms = (energy / frame.len() as f32).sqrt();
        let db = 20.0 * rms.max(1e-9).log10();

        let open_th = self.open_db;
        let close_th = open_th - Self::HYSTERESIS_DB;

        if db >= open_th {
            self.consec_above = self.consec_above.saturating_add(1);
            // Open immediately on strong speech (+6 dB above threshold); otherwise require 20 ms
            // (2 consecutive frames) so isolated 10 ms clicks/pops stay gated.
            if self.gate_open || db >= open_th + 6.0 || self.consec_above >= 2 {
                self.gate_open = true;
                self.hold_remaining = Self::HOLD_FRAMES;
                if db >= Self::ANCHOR_FLOOR_DB {
                    let anchor = match self.anchor_db {
                        Some(prev) => prev * 0.98 + db * 0.02,
                        None => db,
                    };
                    self.anchor_db = Some(anchor);
                    self.anchor_frames = self.anchor_frames.saturating_add(1);
                    if self.anchor_frames >= Self::ANCHOR_WARMUP_FRAMES {
                        self.open_db = (anchor - Self::ANCHOR_MARGIN_DB)
                            .clamp(Self::MIN_OPEN_DB, Self::MAX_OPEN_DB);
                    }
                }
            }
        } else {
            self.consec_above = 0;
            if self.gate_open {
                if db >= close_th {
                    self.hold_remaining = Self::HOLD_FRAMES;
                } else if self.hold_remaining > 0 {
                    self.hold_remaining -= 1;
                } else {
                    self.gate_open = false;
                }
            }
        }

        let target = if self.gate_open { 1.0f32 } else { 0.0f32 };
        for (dst, (&delayed, &incoming)) in
            out.iter_mut().zip(self.lookahead.iter().zip(frame.iter()))
        {
            if target > self.gain {
                self.gain += (target - self.gain) * self.attack_coeff;
                if self.gain > 0.999 {
                    self.gain = 1.0;
                }
            } else {
                self.gain += (target - self.gain) * self.release_coeff;
                if self.gain < Self::HARD_ZERO_GAIN {
                    self.gain = 0.0;
                }
            }
            *dst = delayed * self.gain;
            let _ = incoming;
        }
        self.lookahead.copy_from_slice(frame);
    }
}

/// 10 ms lookahead safety peak limiter at `-1.0 dBTP` (never boosts quiet audio).
struct TruePeakLimiter {
    buffer: Vec<f32>,
    gain_reduction: Vec<f32>,
    pos: usize,
    limit: f32,
}

impl TruePeakLimiter {
    fn new(sample_rate: u32) -> Self {
        let len = ((sample_rate as usize * 10) / 1000).max(1);
        let limit = 10_f32.powf(-1.0 / 20.0);
        Self {
            buffer: vec![0.0; len],
            gain_reduction: vec![1.0; len],
            pos: 0,
            limit,
        }
    }

    fn process_in_place(&mut self, samples: &mut [f32]) {
        let len = self.buffer.len();
        for sample in samples.iter_mut() {
            let x = *sample;
            self.buffer[self.pos] = x;
            let abs = x.abs();
            self.gain_reduction[self.pos] = if abs > self.limit {
                self.limit / abs
            } else {
                1.0
            };
            let out_pos = (self.pos + 1) % len;
            *sample = self.buffer[out_pos] * self.gain_reduction[out_pos];
            self.pos = out_pos;
        }
    }
}

/// Stateful 48 kHz mono microphone processor supporting lock-free live toggling between
/// headset voice isolation and open-room capture.
pub struct MicProcessor {
    isolated: Arc<AtomicBool>,
    last_isolated: bool,
    input_buffer: Vec<f32>,
    apm_isolated: AudioProcessing,
    apm_open: AudioProcessing,
    gate: CloseMicGate,
    limiter: TruePeakLimiter,
    scratch_a: Vec<f32>,
    scratch_b: Vec<f32>,
}

impl MicProcessor {
    fn build_apms() -> (AudioProcessing, AudioProcessing) {
        let stream_cfg = StreamConfig::new(PIPELINE_SAMPLE_RATE, 1);
        let apm_isolated = AudioProcessing::builder()
            .config(Config {
                high_pass_filter: Some(HighPassFilter {
                    apply_in_full_band: true,
                }),
                noise_suppression: Some(NoiseSuppression {
                    level: NoiseSuppressionLevel::High,
                    analyze_linear_aec_output_when_available: false,
                }),
                ..Default::default()
            })
            .capture_config(stream_cfg)
            .build();
        let apm_open = AudioProcessing::builder()
            .config(Config {
                high_pass_filter: Some(HighPassFilter {
                    apply_in_full_band: true,
                }),
                ..Default::default()
            })
            .capture_config(stream_cfg)
            .build();
        (apm_isolated, apm_open)
    }

    pub fn new(isolated: Arc<AtomicBool>) -> Self {
        let (apm_isolated, apm_open) = Self::build_apms();

        let initial = isolated.load(Ordering::Relaxed);
        info!(
            "[MicProcessor] Initialized 48 kHz WebRTC processor (voice_isolation={})",
            initial
        );

        Self {
            isolated,
            last_isolated: initial,
            input_buffer: Vec::with_capacity(MIC_FRAME_SAMPLES * 4),
            apm_isolated,
            apm_open,
            gate: CloseMicGate::new(PIPELINE_SAMPLE_RATE),
            limiter: TruePeakLimiter::new(PIPELINE_SAMPLE_RATE),
            scratch_a: vec![0.0; MIC_FRAME_SAMPLES],
            scratch_b: vec![0.0; MIC_FRAME_SAMPLES],
        }
    }

    /// Re-initializes internal WebRTC APM, close-mic gate anchor, and limiter state after a
    /// live microphone swap so the new microphone hardware calibrates cleanly from scratch.
    pub fn reset_for_device_swap(&mut self) {
        let (apm_isolated, apm_open) = Self::build_apms();
        self.apm_isolated = apm_isolated;
        self.apm_open = apm_open;
        self.gate = CloseMicGate::new(PIPELINE_SAMPLE_RATE);
        self.limiter = TruePeakLimiter::new(PIPELINE_SAMPLE_RATE);
        self.input_buffer.clear();
        self.last_isolated = self.isolated.load(Ordering::Relaxed);
    }

    /// Process arbitrary-length 48 kHz mono chunks into conditioned 48 kHz mono samples.
    /// Buffers sub-10 ms tails internally until a full 480-sample WebRTC frame is available.
    pub fn process(&mut self, samples: &[f32]) -> Vec<f32> {
        if samples.is_empty() {
            return Vec::new();
        }
        self.input_buffer.extend_from_slice(samples);
        self.drain_complete_frames()
    }

    /// Process the final chunk at recording stop or device-swap boundary, flushing any sub-10 ms
    /// remainder buffered inside `input_buffer` so output sample count matches total input.
    pub fn process_final(&mut self, samples: &[f32]) -> Vec<f32> {
        let mut output = self.process(samples);
        let rem = self.input_buffer.len();
        if rem > 0 {
            self.input_buffer.resize(MIC_FRAME_SAMPLES, 0.0);
            let tail_frame = self.drain_complete_frames();
            output.extend_from_slice(&tail_frame[..rem.min(tail_frame.len())]);
            self.input_buffer.clear();
        }
        output
    }

    fn drain_complete_frames(&mut self) -> Vec<f32> {
        let frames = self.input_buffer.len() / MIC_FRAME_SAMPLES;
        if frames == 0 {
            return Vec::new();
        }

        let now_isolated = self.isolated.load(Ordering::Relaxed);
        if now_isolated != self.last_isolated {
            info!(
                "[MicProcessor] Voice isolation switched live -> {}",
                if now_isolated {
                    "ON (headset isolation)"
                } else {
                    "OFF (open room)"
                }
            );
            self.gate.reset_transient();
            self.last_isolated = now_isolated;
        }

        let mut output = Vec::with_capacity(frames * MIC_FRAME_SAMPLES);
        let mut cursor = 0;
        for _ in 0..frames {
            let frame = &self.input_buffer[cursor..cursor + MIC_FRAME_SAMPLES];
            cursor += MIC_FRAME_SAMPLES;

            if now_isolated {
                let res = self
                    .apm_isolated
                    .process_capture_f32(&[frame], &mut [&mut self.scratch_a]);
                let denoised: &[f32] = match res {
                    Ok(()) => &self.scratch_a,
                    Err(e) => {
                        warn!("[MicProcessor] WebRTC NS frame error: {}", e);
                        frame
                    }
                };
                self.gate.process_frame(denoised, &mut self.scratch_b);
                self.limiter.process_in_place(&mut self.scratch_b);
                output.extend_from_slice(&self.scratch_b);
            } else {
                let res = self
                    .apm_open
                    .process_capture_f32(&[frame], &mut [&mut self.scratch_a]);
                if let Err(e) = res {
                    warn!("[MicProcessor] WebRTC HPF frame error: {}", e);
                    self.scratch_a.copy_from_slice(frame);
                }
                self.limiter.process_in_place(&mut self.scratch_a);
                output.extend_from_slice(&self.scratch_a);
            }
        }
        self.input_buffer.drain(..cursor);
        output
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sine_wave(freq_hz: f32, amplitude: f32, duration_s: f32) -> Vec<f32> {
        let count = (PIPELINE_SAMPLE_RATE as f32 * duration_s) as usize;
        (0..count)
            .map(|i| {
                let t = i as f32 / PIPELINE_SAMPLE_RATE as f32;
                (std::f32::consts::TAU * freq_hz * t).sin() * amplitude
            })
            .collect()
    }

    fn rms_db(samples: &[f32]) -> f32 {
        if samples.is_empty() {
            return -180.0;
        }
        let mean_sq = samples.iter().map(|s| s * s).sum::<f32>() / samples.len() as f32;
        20.0 * mean_sq.sqrt().max(1e-9).log10()
    }

    #[test]
    fn headset_detection_separates_personal_headsets_from_room_mics() {
        assert!(is_headset_mic("Headset (Jabra Evolve 65 SE)"));
        assert!(is_headset_mic("Headset (Jabra Evolve 65 SE) (input)"));
        assert!(is_headset_mic("John's AirPods Pro"));
        assert!(is_headset_mic("Sony WH-1000XM5 Hands-Free"));
        assert!(is_headset_mic("Logi Zone Wireless"));
        assert!(!is_headset_mic("Microphone Array (Realtek(R) Audio)"));
        assert!(!is_headset_mic("Microphone (Logitech BRIO)"));
        assert!(!is_headset_mic("Built-in Microphone"));
        assert!(!is_headset_mic("Blue Yeti Stereo Microphone"));
    }

    #[test]
    fn auto_resolution_isolates_headsets_in_calls_and_opens_room_mics_and_in_person() {
        let jabra = Some("Headset (Jabra Evolve 65 SE)");
        let array = Some("Microphone Array (Realtek(R) Audio)");

        // Auto on headset during online/phone calls -> isolated ON.
        assert!(resolve_mic_isolation(
            MicIsolationPreference::Auto,
            jabra,
            RecordingMode::Online,
            None
        ));
        assert!(resolve_mic_isolation(
            MicIsolationPreference::Auto,
            jabra,
            RecordingMode::Phone,
            None
        ));
        // Auto on headset during InPerson meeting -> open room OFF.
        assert!(!resolve_mic_isolation(
            MicIsolationPreference::Auto,
            jabra,
            RecordingMode::InPerson,
            None
        ));
        // Auto on laptop array -> open room OFF.
        assert!(!resolve_mic_isolation(
            MicIsolationPreference::Auto,
            array,
            RecordingMode::Online,
            None
        ));
        // Explicit preferences override Auto.
        assert!(resolve_mic_isolation(
            MicIsolationPreference::On,
            array,
            RecordingMode::InPerson,
            None
        ));
        assert!(!resolve_mic_isolation(
            MicIsolationPreference::Off,
            jabra,
            RecordingMode::Online,
            None
        ));
        // Per-recording session override wins over everything.
        assert!(!resolve_mic_isolation(
            MicIsolationPreference::On,
            jabra,
            RecordingMode::Online,
            Some(false)
        ));
        assert!(resolve_mic_isolation(
            MicIsolationPreference::Off,
            array,
            RecordingMode::InPerson,
            Some(true)
        ));
    }

    #[test]
    fn isolated_mode_silences_distant_background_speech_and_never_boosts_silence() {
        let flag = Arc::new(AtomicBool::new(true));
        let mut proc = MicProcessor::new(flag);

        // 2 s of distant office speech at -60 dBFS (0.00141 peak, ~-60 dBFS RMS) before user talks.
        let distant = sine_wave(800.0, 0.00141, 2.0);
        let out_distant = proc.process(&distant);
        assert_eq!(out_distant.len(), distant.len());
        // Must stay pure digital silence (old LoudnessNormalizer boosted this to -23 LUFS!).
        assert!(
            rms_db(&out_distant) < -100.0,
            "expected distant -60 dBFS speech to be gated silent, got {:.1} dBFS",
            rms_db(&out_distant)
        );

        // User speaks close-mic at -20 dBFS (0.141 peak).
        let close = sine_wave(600.0, 0.141, 1.0);
        let out_close = proc.process(&close);
        let close_db = rms_db(&out_close[4800..]); // skip first 100 ms ramp/lookahead
        assert!(
            close_db > -25.0 && close_db < -15.0,
            "expected close-mic speech preserved near -20 dBFS, got {:.1} dBFS",
            close_db
        );

        // After user stops, 1.5 s of distant -58 dBFS speech returns; after 350ms hold + 200ms release
        // it must drop back to pure digital zero.
        let distant_after = sine_wave(800.0, 0.00178, 1.5);
        let out_after = proc.process(&distant_after);
        let tail = &out_after[out_after.len() - 24_000..]; // final 0.5 s
        assert!(
            rms_db(tail) < -100.0,
            "expected distant chatter after hold/release to hit digital zero, got {:.1} dBFS",
            rms_db(tail)
        );
    }

    #[test]
    fn open_room_mode_preserves_quiet_distant_speakers_without_gain_pumping() {
        let flag = Arc::new(AtomicBool::new(false));
        let mut proc = MicProcessor::new(flag);

        // Quiet speaker across a conference table at -52 dBFS.
        let far_table = sine_wave(800.0, 0.00355, 1.5);
        let out = proc.process(&far_table);
        let steady = &out[9600..];
        let level = rms_db(steady);
        // Must stay right around -52 dBFS (neither gated out nor pumped up to -23 LUFS!).
        assert!(
            level > -56.0 && level < -48.0,
            "open room mode should preserve -52 dBFS speaker cleanly at unity gain, got {:.1} dBFS",
            level
        );
    }

    #[test]
    fn live_toggle_switches_between_isolated_and_open_room_without_stopping() {
        let flag = Arc::new(AtomicBool::new(true));
        let mut proc = MicProcessor::new(Arc::clone(&flag));

        let quiet_coworker = sine_wave(800.0, 0.0025, 1.0); // ~-55 dBFS
        let gated = proc.process(&quiet_coworker);
        assert!(rms_db(&gated) < -100.0, "gated while isolated=true");

        // Flip toggle OFF live (coworker walked up to desk).
        flag.store(false, Ordering::Relaxed);
        let open = proc.process(&quiet_coworker);
        assert!(
            rms_db(&open[9600..]) > -60.0,
            "coworker immediately audible after toggling isolation OFF, got {:.1} dBFS",
            rms_db(&open[9600..])
        );

        // Flip toggle back ON live.
        flag.store(true, Ordering::Relaxed);
        let gated_again = proc.process(&quiet_coworker);
        assert!(
            rms_db(&gated_again[9600..]) < -100.0,
            "coworker silenced again after toggling isolation ON"
        );
    }

    #[test]
    fn sub_10ms_chunks_buffer_cleanly_without_losing_samples() {
        let flag = Arc::new(AtomicBool::new(false));
        let mut proc = MicProcessor::new(flag);
        let mut total_out = 0;
        // Feed 160-sample chunks (3.33 ms each); 3 chunks = 480 samples = 1 frame.
        for _ in 0..30 {
            let chunk = vec![0.05f32; 160];
            total_out += proc.process(&chunk).len();
        }
        assert_eq!(total_out, 30 * 160);
    }

    #[test]
    fn process_final_flushes_sub_frame_tail_and_device_swap_resets_state() {
        let flag = Arc::new(AtomicBool::new(false));
        let mut proc = MicProcessor::new(flag);
        let first = proc.process(&vec![0.05f32; 160]);
        assert!(first.is_empty());
        let flushed = proc.process_final(&vec![0.05f32; 137]);
        assert_eq!(flushed.len(), 160 + 137);
        assert!(proc.input_buffer.is_empty());

        let _ = proc.process(&vec![0.05f32; 123]);
        assert_eq!(proc.input_buffer.len(), 123);
        proc.reset_for_device_swap();
        assert!(proc.input_buffer.is_empty());
    }
}
