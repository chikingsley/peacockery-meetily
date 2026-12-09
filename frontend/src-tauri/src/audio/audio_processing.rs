use anyhow::Result;
use log::{debug, warn};
use rubato::{
    Resampler, SincFixedIn, SincInterpolationParameters, SincInterpolationType, WindowFunction,
};
use std::path::{Path, PathBuf};

/// Win32 `MAX_PATH` is 260 UTF-16 code units including the trailing NUL (259 usable).
const WINDOWS_MAX_PATH_UTF16: usize = 259;
/// NTFS hard limit for any single directory or file name (UTF-16 code units).
const NTFS_MAX_COMPONENT_UTF16: usize = 255;
/// Readable cap for the meeting-title slug in a meeting folder name (UTF-16 code units).
const MAX_FOLDER_TITLE_UTF16: usize = 80;
/// Headroom reserved for files created inside a meeting folder
/// (e.g. `\.checkpoints\audio.s16le`, `\final-transcript.json.tmp`).
const CHILD_PATH_RESERVE_UTF16: usize = 36;
/// Headroom reserved for `_YYYY-MM-DD_HH-MM` (17) plus collision suffixes like `_999` (4).
const TIMESTAMP_AND_SUFFIX_RESERVE_UTF16: usize = 24;
/// Minimum title slug length before falling back to timestamp-only on very deep base paths.
const MIN_FOLDER_TITLE_UTF16: usize = 8;

fn is_windows_reserved_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or(name).trim_end();
    let upper = stem.to_ascii_uppercase();
    matches!(
        upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "COM\u{00B9}"
            | "COM\u{00B2}"
            | "COM\u{00B3}"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
            | "LPT\u{00B9}"
            | "LPT\u{00B2}"
            | "LPT\u{00B3}"
    )
}

fn finalize_component(raw: &str) -> String {
    let trimmed = raw.trim_matches(|c: char| c.is_whitespace() || c == '.');
    if trimmed.is_empty() {
        return "Meeting".to_string();
    }
    if is_windows_reserved_name(trimmed) {
        format!("_{trimmed}")
    } else {
        trimmed.to_string()
    }
}

fn truncate_component_utf16(raw: &str, max_utf16: usize) -> String {
    let cleaned = finalize_component(raw);
    if cleaned.encode_utf16().count() <= max_utf16 {
        return cleaned;
    }

    let mut used = 0;
    let mut hard_cut = 0;
    for (idx, ch) in cleaned.char_indices() {
        let ch_len = ch.len_utf16();
        if used + ch_len > max_utf16 {
            break;
        }
        used += ch_len;
        hard_cut = idx + ch.len_utf8();
    }

    let prefix = &cleaned[..hard_cut];
    let cut_mid_word = cleaned[hard_cut..]
        .chars()
        .next()
        .is_some_and(|c| !c.is_whitespace());
    let chosen = if cut_mid_word {
        prefix
            .rfind(char::is_whitespace)
            .filter(|&ws_idx| prefix[..ws_idx].encode_utf16().count() >= max_utf16 / 2)
            .map_or(prefix, |ws_idx| &prefix[..ws_idx])
    } else {
        prefix
    };

    finalize_component(chosen)
}

/// Sanitize a single path component for Windows and Unix filesystems.
pub fn sanitize_filename(name: &str) -> String {
    let replaced: String = name
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
            c if c.is_control() => '_',
            c => c,
        })
        .collect();
    truncate_component_utf16(&replaced, NTFS_MAX_COMPONENT_UTF16)
}

fn meeting_folder_name(base_path: &Path, meeting_name: &str, timestamp: &str) -> String {
    let base_utf16 = base_path.to_string_lossy().encode_utf16().count();
    let reserved = base_utf16
        .saturating_add(1)
        .saturating_add(TIMESTAMP_AND_SUFFIX_RESERVE_UTF16)
        .saturating_add(CHILD_PATH_RESERVE_UTF16);
    let title_budget = WINDOWS_MAX_PATH_UTF16
        .saturating_sub(reserved)
        .min(MAX_FOLDER_TITLE_UTF16);

    if title_budget < MIN_FOLDER_TITLE_UTF16 {
        return timestamp.to_string();
    }

    let sanitized = sanitize_filename(meeting_name);
    let shortened = truncate_component_utf16(&sanitized, title_budget);
    format!("{}_{}", shortened, timestamp)
}

/// Create `base_path/<title>_<YYYY-MM-DD_HH-MM>/` (local time).
///
/// The title slug is sanitized and capped so both the folder name (NTFS 255 UTF-16 limit)
/// and files written inside the folder stay within Windows `MAX_PATH` (260). A numeric
/// suffix keeps two meetings created in the same minute apart.
pub fn create_meeting_folder(base_path: &Path, meeting_name: &str) -> Result<PathBuf> {
    let timestamp = chrono::Local::now().format("%Y-%m-%d_%H-%M").to_string();
    let base_name = meeting_folder_name(base_path, meeting_name, &timestamp);
    let mut meeting_folder = base_path.join(&base_name);
    let mut suffix = 2;
    while meeting_folder.exists() {
        meeting_folder = base_path.join(format!("{}_{}", base_name, suffix));
        suffix += 1;
    }

    std::fs::create_dir_all(&meeting_folder)?;
    log::info!("Created meeting folder: {}", meeting_folder.display());
    Ok(meeting_folder)
}

/// True peak limiter with lookahead buffer (prevents clipping)
struct TruePeakLimiter {
    lookahead_samples: usize,
    buffer: Vec<f32>,
    gain_reduction: Vec<f32>,
    current_position: usize,
}

impl TruePeakLimiter {
    fn new(sample_rate: u32) -> Self {
        const LIMITER_LOOKAHEAD_MS: usize = 10;
        let lookahead_samples = ((sample_rate as usize * LIMITER_LOOKAHEAD_MS) / 1000).max(1);

        Self {
            lookahead_samples,
            buffer: vec![0.0; lookahead_samples],
            gain_reduction: vec![1.0; lookahead_samples],
            current_position: 0,
        }
    }

    fn process(&mut self, sample: f32, true_peak_limit: f32) -> f32 {
        self.buffer[self.current_position] = sample;

        let sample_abs = sample.abs();
        if sample_abs > true_peak_limit {
            let reduction = true_peak_limit / sample_abs;
            self.gain_reduction[self.current_position] = reduction;
        } else {
            self.gain_reduction[self.current_position] = 1.0;
        }

        let output_position = (self.current_position + 1) % self.lookahead_samples;
        let output_sample = self.buffer[output_position] * self.gain_reduction[output_position];

        self.current_position = output_position;
        output_sample
    }
}

/// Professional loudness normalizer using EBU R128 standard
/// This is a STATEFUL normalizer that tracks cumulative loudness over time
///
/// EBU R128 is the broadcast industry standard for loudness normalization:
/// - Target: -23 LUFS (Loudness Units relative to Full Scale)
/// - Used by: Netflix, YouTube, Spotify, all professional broadcast
/// - Perceptually accurate (not just simple RMS)
///
pub struct LoudnessNormalizer {
    ebur128: ebur128::EbuR128,
    limiter: TruePeakLimiter,
    gain_linear: f32,
    loudness_buffer: Vec<f32>,
    true_peak_limit: f32,
}

impl LoudnessNormalizer {
    /// Create a new EBU R128 loudness normalizer
    ///
    /// # Arguments
    /// * `channels` - Number of audio channels (1 for mono, 2 for stereo)
    /// * `sample_rate` - Sample rate in Hz (e.g., 48000)
    pub fn new(channels: u32, sample_rate: u32) -> Result<Self> {
        const TRUE_PEAK_LIMIT: f64 = -1.0;
        const ANALYZE_CHUNK_SIZE: usize = 512;

        let ebur128 = ebur128::EbuR128::new(
            channels,
            sample_rate,
            ebur128::Mode::I | ebur128::Mode::TRUE_PEAK,
        )
        .map_err(|e| anyhow::anyhow!("Failed to create EBU R128 normalizer: {}", e))?;

        let true_peak_limit = 10_f32.powf(TRUE_PEAK_LIMIT as f32 / 20.0);

        Ok(Self {
            ebur128,
            limiter: TruePeakLimiter::new(sample_rate),
            gain_linear: 1.0,
            loudness_buffer: Vec::with_capacity(ANALYZE_CHUNK_SIZE),
            true_peak_limit,
        })
    }

    /// Normalize loudness using EBU R128 standard with true peak limiting
    ///
    /// This maintains cumulative loudness measurements across all processed audio,
    /// resulting in consistent normalization that sounds natural.
    ///
    /// Target: -23 LUFS (professional broadcast standard for speech/dialog)
    /// Applies sample-by-sample with 10ms lookahead limiter to prevent clipping
    pub fn normalize_loudness(&mut self, samples: &[f32]) -> Vec<f32> {
        if samples.is_empty() {
            return Vec::new();
        }

        const TARGET_LUFS: f64 = -23.0;
        const ANALYZE_CHUNK_SIZE: usize = 512;

        let mut normalized_samples = Vec::with_capacity(samples.len());

        for &sample in samples {
            // Accumulate samples for loudness analysis
            self.loudness_buffer.push(sample);

            // Analyze loudness every 512 samples
            if self.loudness_buffer.len() >= ANALYZE_CHUNK_SIZE {
                if let Err(e) = self.ebur128.add_frames_f32(&self.loudness_buffer) {
                    warn!("Failed to add frames to EBU R128: {}", e);
                } else {
                    // Update gain based on cumulative loudness
                    if let Ok(current_lufs) = self.ebur128.loudness_global() {
                        if current_lufs.is_finite() && current_lufs < 0.0 {
                            let gain_db = TARGET_LUFS - current_lufs;
                            self.gain_linear = 10_f32.powf(gain_db as f32 / 20.0);
                        }
                    }
                }
                self.loudness_buffer.clear();
            }

            // Apply gain and true peak limiting
            let amplified = sample * self.gain_linear;
            let limited = self.limiter.process(amplified, self.true_peak_limit);

            normalized_samples.push(limited);
        }

        normalized_samples
    }
}

/// High-pass filter to remove low-frequency rumble and noise
/// Removes frequencies below cutoff_hz (typically 80-100 Hz for speech)
pub struct HighPassFilter {
    // First-order IIR filter coefficients
    alpha: f32,
    prev_input: f32,
    prev_output: f32,
}

impl HighPassFilter {
    /// Create a new high-pass filter
    ///
    /// # Arguments
    /// * `sample_rate` - Audio sample rate in Hz
    /// * `cutoff_hz` - Cutoff frequency in Hz (typical: 80-100 Hz for speech)
    pub fn new(sample_rate: u32, cutoff_hz: f32) -> Self {
        let sample_rate_f = sample_rate as f32;
        let rc = 1.0 / (2.0 * std::f32::consts::PI * cutoff_hz);
        let dt = 1.0 / sample_rate_f;
        let alpha = rc / (rc + dt);

        log::info!(
            "Initializing high-pass filter: cutoff={}Hz @ {}Hz",
            cutoff_hz,
            sample_rate
        );

        Self {
            alpha,
            prev_input: 0.0,
            prev_output: 0.0,
        }
    }

    /// Apply high-pass filter to audio samples
    /// Uses first-order IIR (Infinite Impulse Response) filter
    pub fn process(&mut self, samples: &[f32]) -> Vec<f32> {
        let mut output = Vec::with_capacity(samples.len());

        for &sample in samples {
            // First-order high-pass IIR filter formula:
            // y[n] = alpha * (y[n-1] + x[n] - x[n-1])
            let filtered = self.alpha * (self.prev_output + sample - self.prev_input);

            self.prev_input = sample;
            self.prev_output = filtered;

            output.push(filtered);
        }

        output
    }
}

pub fn audio_to_mono(audio: &[f32], channels: u16) -> Vec<f32> {
    let mut mono_samples = Vec::with_capacity(audio.len() / channels as usize);

    // For microphone arrays (> 2 channels), only use first 2 channels
    // Many microphone arrays have auxiliary channels for beam-forming/noise cancellation
    // that can contain anti-phase signals. Averaging all channels can cause destructive
    // interference resulting in near-zero output.
    let effective_channels = if channels > 2 { 2 } else { channels };

    // Iterate over the audio slice in chunks, each containing `channels` samples
    for chunk in audio.chunks(channels as usize) {
        // Sum only the first effective_channels (typically 1-2 for mic arrays)
        let sum: f32 = chunk.iter().take(effective_channels as usize).sum();

        // Calculate the average mono sample using effective channel count
        let mono_sample = sum / effective_channels as f32;

        // Store the computed mono sample
        mono_samples.push(mono_sample);
    }

    mono_samples
}

/// High-quality audio resampling with adaptive parameters based on sample rate ratio
///
/// This function automatically selects the best resampling parameters based on:
/// - Sample rate ratio (upsampling vs downsampling)
/// - Quality requirements (integer ratios get optimized paths)
/// - Anti-aliasing needs
///
/// Supports all common sample rates: 8kHz, 16kHz, 24kHz, 44.1kHz, 48kHz, etc.
pub fn resample(input: &[f32], from_sample_rate: u32, to_sample_rate: u32) -> Result<Vec<f32>> {
    if input.is_empty() {
        return Ok(Vec::new());
    }

    // Fast path: No resampling needed
    if from_sample_rate == to_sample_rate {
        return Ok(input.to_vec());
    }

    let ratio = to_sample_rate as f64 / from_sample_rate as f64;

    // Adaptive parameters based on sample rate ratio
    let (sinc_len, interpolation_type, oversampling) = if ratio >= 2.0 {
        // Large upsampling (e.g., 8kHz → 16kHz, 16kHz → 48kHz, 24kHz → 48kHz)
        // Needs high quality to avoid artifacts
        debug!(
            "High-quality upsampling: {}Hz → {}Hz (ratio: {:.2}x)",
            from_sample_rate, to_sample_rate, ratio
        );
        (
            512,                          // Longer sinc for smoother interpolation
            SincInterpolationType::Cubic, // Cubic for best quality
            512,                          // Higher oversampling
        )
    } else if ratio >= 1.5 {
        // Moderate upsampling (e.g., 32kHz → 48kHz)
        debug!(
            "Moderate upsampling: {}Hz → {}Hz (ratio: {:.2}x)",
            from_sample_rate, to_sample_rate, ratio
        );
        (384, SincInterpolationType::Cubic, 384)
    } else if ratio > 1.0 {
        // Small upsampling (e.g., 44.1kHz → 48kHz)
        debug!(
            "Small upsampling: {}Hz → {}Hz (ratio: {:.2}x)",
            from_sample_rate, to_sample_rate, ratio
        );
        (256, SincInterpolationType::Linear, 256)
    } else if ratio <= 0.5 {
        // Large downsampling (e.g., 48kHz → 16kHz, 48kHz → 8kHz)
        // Needs strong anti-aliasing
        debug!(
            "Anti-aliased downsampling: {}Hz → {}Hz (ratio: {:.2}x)",
            from_sample_rate, to_sample_rate, ratio
        );
        (
            512,                          // Longer sinc for anti-aliasing
            SincInterpolationType::Cubic, // Cubic for quality
            512,
        )
    } else {
        // Moderate downsampling (e.g., 48kHz → 24kHz, 48kHz → 32kHz)
        debug!(
            "Moderate downsampling: {}Hz → {}Hz (ratio: {:.2}x)",
            from_sample_rate, to_sample_rate, ratio
        );
        (384, SincInterpolationType::Linear, 384)
    };

    let params = SincInterpolationParameters {
        sinc_len,
        f_cutoff: 0.95, // Preserve most of the frequency content
        interpolation: interpolation_type,
        oversampling_factor: oversampling,
        window: WindowFunction::BlackmanHarris2, // Best window for audio
    };

    let mut resampler = SincFixedIn::<f32>::new(
        ratio,
        2.0, // Maximum relative deviation
        params,
        input.len(),
        1, // Mono
    )?;

    let waves_in = vec![input.to_vec()];
    let waves_out = resampler.process(&waves_in, None)?;

    debug!(
        "Resampling complete: {} samples → {} samples",
        input.len(),
        waves_out[0].len()
    );

    waves_out
        .into_iter()
        .next()
        .ok_or_else(|| anyhow::anyhow!("resampler returned no channels"))
}

/// Resample, returning the input unchanged when resampling fails.
pub fn resample_audio(input: &[f32], from_sample_rate: u32, to_sample_rate: u32) -> Vec<f32> {
    match resample(input, from_sample_rate, to_sample_rate) {
        Ok(result) => result,
        Err(e) => {
            debug!("Resampling failed: {}, returning original audio", e);
            input.to_vec()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_filename_handles_forbidden_dots_empty_and_reserved_names() {
        assert_eq!(
            sanitize_filename("C60/C67: valve*BOM?"),
            "C60_C67_ valve_BOM_"
        );
        assert_eq!(sanitize_filename("  ...  "), "Meeting");
        assert_eq!(sanitize_filename("   "), "Meeting");
        assert_eq!(
            sanitize_filename("..Quarterly Review..."),
            "Quarterly Review"
        );
        assert_eq!(sanitize_filename("CON"), "_CON");
        assert_eq!(sanitize_filename("nul.txt"), "_nul.txt");
        assert_eq!(sanitize_filename("com1 .notes"), "_com1 .notes");
        assert_eq!(sanitize_filename("LPT9"), "_LPT9");
        assert_eq!(sanitize_filename("COM\u{00B9}"), "_COM\u{00B9}");
        assert_eq!(sanitize_filename("Contact"), "Contact");

        let huge = "x".repeat(400);
        assert_eq!(sanitize_filename(&huge).encode_utf16().count(), 255);
    }

    #[test]
    fn meeting_folder_name_caps_long_call_titles_cleanly() {
        let base = Path::new(r"C:\Users\user18\Music\Peacockery Meetily");
        let gemu = "Call Brad Standridge at 678-429-9399 about budgetary pricing for our GEMU CleanStar C60/C67 and 677 valve BOM, direct vs Banner quoting, and 4-20 mA electric VMB valves. If Brad is unavailable, call Jared Godfrey at 404-698-8266, then Edward Atkinson (Banner) at 480-647-1007.";
        let asahi = "Call Steve Cardwell at 925-418-2836 about Asahi America product recommendations, budgetary pricing for our BOM, and a lunch and learn. If Steve is unavailable, call Dan Harrington at 781-388-4562 (direct 781-321-5409), then Robert Cosgrove at 480-286-4660, then the office at 800-343-3618.";

        let gemu_folder = meeting_folder_name(base, gemu, "2026-12-09_08-15");
        assert_eq!(
            gemu_folder,
            "Call Brad Standridge at 678-429-9399 about budgetary pricing for our GEMU_2026-12-09_08-15"
        );
        assert!(gemu_folder.encode_utf16().count() <= 100);

        let asahi_folder = meeting_folder_name(base, asahi, "2026-12-09_08-15");
        assert!(asahi_folder.starts_with("Call Steve Cardwell at 925-418-2836"));
        assert!(asahi_folder.ends_with("_2026-12-09_08-15"));
        assert!(asahi_folder.encode_utf16().count() <= 100);

        let worst_child = format!(
            r"{}\{}\final-transcript.json.tmp",
            base.display(),
            gemu_folder
        );
        assert!(worst_child.encode_utf16().count() <= WINDOWS_MAX_PATH_UTF16);
    }

    #[test]
    fn meeting_folder_name_respects_deep_base_paths_and_unicode() {
        let deep_base_str = format!(r"C:\{}\Recordings", "nested_dir".repeat(17));
        let deep_base = Path::new(&deep_base_str);
        let folder = meeting_folder_name(
            deep_base,
            "Very long meeting title that must shrink for deep base path",
            "2026-12-09_08-15",
        );
        let worst_child = format!(r"{}\{}\.checkpoints\audio.s16le", deep_base_str, folder);
        assert!(
            worst_child.encode_utf16().count() <= WINDOWS_MAX_PATH_UTF16,
            "path length {} exceeded MAX_PATH: {}",
            worst_child.encode_utf16().count(),
            worst_child
        );

        let very_deep = Path::new(
            r"C:\Users\user18\aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        );
        assert_eq!(
            meeting_folder_name(very_deep, "Long meeting title", "2026-12-09_08-15"),
            "2026-12-09_08-15"
        );

        let base = Path::new(r"C:\Users\user18\Music\Peacockery Meetily");
        let emojis = "🔥".repeat(60);
        let emoji_folder = meeting_folder_name(base, &emojis, "2026-12-09_08-15");
        let slug = emoji_folder.strip_suffix("_2026-12-09_08-15").unwrap();
        assert_eq!(slug.encode_utf16().count(), MAX_FOLDER_TITLE_UTF16);
    }

    #[test]
    fn create_meeting_folder_creates_unique_folders_for_long_titles() {
        let dir = tempfile::tempdir().unwrap();
        let long_title = "Call Brad Standridge at 678-429-9399 about budgetary pricing for our GEMU CleanStar C60/C67 and 677 valve BOM, direct vs Banner quoting, and 4-20 mA electric VMB valves. If Brad is unavailable, call Jared Godfrey at 404-698-8266, then Edward Atkinson (Banner) at 480-647-1007.";

        let first = create_meeting_folder(dir.path(), long_title).unwrap();
        let second = create_meeting_folder(dir.path(), long_title).unwrap();

        assert!(first.is_dir());
        assert!(second.is_dir());
        assert_ne!(first, second);
        assert!(
            first
                .file_name()
                .unwrap()
                .to_string_lossy()
                .encode_utf16()
                .count()
                <= 100
        );
    }
}
