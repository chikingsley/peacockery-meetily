//! Windows per-application (process-tree) loopback capture.
//!
//! Captures everything a process tree renders (for example the Chrome browser process that hosts
//! the Google Voice PWA), regardless of which render endpoint the audio goes to. Requires Windows
//! build 20348 or newer. Other platforms compile to stubs that return
//! [`AppLoopbackError::Unsupported`].
//!
//! Samples are delivered as mono `f32` at [`SAMPLE_RATE`] Hz from a dedicated capture thread.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

#[cfg(windows)]
mod windows_impl;
#[cfg(windows)]
use windows_impl as imp;

#[cfg(not(windows))]
mod stub;
#[cfg(not(windows))]
use stub as imp;

/// Sample rate of every buffer passed to `on_samples`.
pub const SAMPLE_RATE: u32 = 48_000;

/// First Windows build that supports `AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK`.
const MIN_PROCESS_LOOPBACK_BUILD: u32 = 20_348;

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum AppLoopbackError {
    #[error("process loopback capture needs Windows build {MIN_PROCESS_LOOPBACK_BUILD} or newer")]
    Unsupported,
    #[error("process {0} is not running or cannot be opened")]
    ProcessNotFound(u32),
    #[error("process loopback activation failed: {0}")]
    Activation(String),
    #[error("capture thread failed: {0}")]
    Thread(String),
}

/// True when this system supports process-tree loopback (Windows build >= 20348).
pub fn is_supported() -> bool {
    imp::windows_build().is_some_and(|build| build >= MIN_PROCESS_LOOPBACK_BUILD)
}

/// Finds the root of the process tree for `exe_name` (case-insensitive, e.g. `"chrome.exe"`):
/// a process with that name whose parent does not have that name. When several roots exist, the
/// one with the most same-named descendants wins (ties: lowest pid).
pub fn find_process_tree_root(exe_name: &str) -> Option<u32> {
    select_tree_root(&imp::process_snapshot()?, exe_name)
}

/// A running process-tree loopback capture. Stops and joins its thread on [`stop`](Self::stop) or
/// drop.
pub struct AppLoopbackCapture {
    // Held only for its Drop, which stops and joins the capture thread.
    _inner: imp::Capture,
}

impl AppLoopbackCapture {
    /// Starts capturing the audio rendered by `pid` and all its child processes.
    ///
    /// Returns once the loopback stream is activated and running, or with the setup error
    /// (unsupported OS, process not running, activation or stream initialisation failure).
    /// After that, `on_samples` receives mono f32 at 48 kHz from the capture thread, and
    /// `on_error` receives a runtime failure (target process exited, capture read error), after
    /// which the capture thread ends. While the target renders nothing, Windows may deliver
    /// silent packets or no packets at all; [`stop`](Self::stop) never blocks on that.
    pub fn start(
        pid: u32,
        on_samples: impl FnMut(&[f32]) + Send + 'static,
        on_error: impl FnMut(String) + Send + 'static,
    ) -> Result<AppLoopbackCapture, AppLoopbackError> {
        imp::Capture::start(pid, on_samples, on_error)
            .map(|inner| AppLoopbackCapture { _inner: inner })
    }

    /// Captures all active Windows render endpoints simultaneously via WASAPI endpoint loopback
    /// and mixes them into one mono `f32` stream at [`SAMPLE_RATE`] Hz.
    ///
    /// When `on_topology_change` is provided, it is set to `true` (`Ordering::Release`) whenever
    /// an active render endpoint is added, removed, or disconnects/reconnects mid-session so
    /// downstream acoustic echo cancellation can reset its adaptive filter cleanly.
    pub fn start_system_excluding(
        pid: u32,
        on_topology_change: Option<Arc<AtomicBool>>,
        on_samples: impl FnMut(&[f32]) + Send + 'static,
        on_error: impl FnMut(String) + Send + 'static,
    ) -> Result<AppLoopbackCapture, AppLoopbackError> {
        imp::Capture::start_system_excluding(pid, on_topology_change, on_samples, on_error)
            .map(|inner| AppLoopbackCapture { _inner: inner })
    }

    /// Stops the stream and joins the capture thread (consuming `self` drops it).
    pub fn stop(self) {}
}

/// Negotiated format of a live Windows WASAPI microphone stream.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MicStreamInfo {
    pub device_name: String,
    pub sample_rate: u32,
    pub channels: u16,
    pub communications_mode: bool,
}

/// A running Windows WASAPI microphone capture with selectable stream category
/// (`AudioCategory_Communications` for Windows 11 Voice Clarity / headset isolation, or
/// `AudioCategory_Other` for open-room capture). Delivers mono `f32` packets at the device's
/// negotiated `sample_rate`.
pub struct WasapiMicCapture {
    pub info: MicStreamInfo,
    // Held only for its Drop, which stops and joins the capture thread.
    _inner: imp::Capture,
}

impl WasapiMicCapture {
    /// Opens a Windows WASAPI capture endpoint matching `device_name` (or the default input
    /// when `None`). When `communications_mode` is true, requests `AudioCategory_Communications`
    /// via `IAudioClient2::SetClientProperties` before initialization so Windows 11 Voice Clarity
    /// and hardware communications APOs engage natively.
    pub fn start(
        device_name: Option<String>,
        communications_mode: bool,
        on_samples: impl FnMut(&[f32]) + Send + 'static,
        on_error: impl FnMut(String) + Send + 'static,
    ) -> Result<WasapiMicCapture, AppLoopbackError> {
        imp::Capture::start_microphone(device_name, communications_mode, on_samples, on_error).map(
            |(inner, info)| WasapiMicCapture {
                info,
                _inner: inner,
            },
        )
    }

    /// Stops the stream and joins the capture thread (consuming `self` drops it).
    pub fn stop(self) {}
}

/// Signals an internal render-endpoint topology change (device added, removed, or reconnected).
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn signal_topology_change(flag: Option<&Arc<AtomicBool>>) {
    if let Some(flag) = flag {
        flag.store(true, Ordering::Release);
    }
}

/// One Toolhelp32 process entry.
#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Debug, Clone)]
struct ProcessEntry {
    pid: u32,
    parent_pid: u32,
    exe_name: String,
}

fn select_tree_root(processes: &[ProcessEntry], exe_name: &str) -> Option<u32> {
    use std::collections::HashMap;

    let named: HashMap<u32, u32> = processes
        .iter()
        .filter(|p| p.exe_name.eq_ignore_ascii_case(exe_name))
        .map(|p| (p.pid, p.parent_pid))
        .collect();

    let mut tree_sizes: HashMap<u32, usize> = HashMap::new();
    for &pid in named.keys() {
        // Walk up while the parent has the same name; the step bound guards against pid-reuse
        // cycles in the snapshot.
        let mut root = pid;
        for _ in 0..named.len() {
            match named.get(&root) {
                Some(&parent) if parent != root && named.contains_key(&parent) => root = parent,
                _ => break,
            }
        }
        *tree_sizes.entry(root).or_default() += 1;
    }

    tree_sizes
        .into_iter()
        .max_by(|(pid_a, size_a), (pid_b, size_b)| size_a.cmp(size_b).then(pid_b.cmp(pid_a)))
        .map(|(pid, _)| pid)
}

/// Maximum per-endpoint buffered samples (250 ms at 48 kHz) before oldest samples are trimmed.
#[cfg_attr(not(windows), allow(dead_code))]
const MAX_QUEUE_SAMPLES: usize = (SAMPLE_RATE as usize) / 4;

/// Supported native PCM layouts returned by WASAPI `GetMixFormat`.
#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PcmFormat {
    F32,
    I16,
    I24,
    I32,
}

/// Appends the mono downmix of interleaved little-endian f32 stereo `bytes` to `out`.
#[cfg_attr(not(windows), allow(dead_code))]
fn downmix_stereo_f32le(bytes: &[u8], out: &mut Vec<f32>) {
    out.extend(bytes.chunks_exact(8).map(|frame| {
        let left = f32::from_le_bytes([frame[0], frame[1], frame[2], frame[3]]);
        let right = f32::from_le_bytes([frame[4], frame[5], frame[6], frame[7]]);
        (left + right) * 0.5
    }));
}

/// Decodes interleaved little-endian PCM frames across `channels` into mono `f32` samples.
/// When `max_channels` is set (e.g. `Some(2)` for microphone arrays), only the first
/// `min(channels, max_channels)` channels are averaged so beamforming reference channels
/// cannot cancel speech.
#[cfg_attr(not(windows), allow(dead_code))]
fn decode_to_mono_f32_limited(
    bytes: &[u8],
    channels: usize,
    max_channels: Option<usize>,
    format: PcmFormat,
    out: &mut Vec<f32>,
) {
    out.clear();
    if channels == 0 {
        return;
    }
    let effective = max_channels.map_or(channels, |cap| channels.min(cap).max(1));
    let sample_bytes = match format {
        PcmFormat::F32 | PcmFormat::I32 => 4,
        PcmFormat::I24 => 3,
        PcmFormat::I16 => 2,
    };
    let frame_bytes = channels * sample_bytes;
    let inv_channels = 1.0 / effective as f32;
    for frame in bytes.chunks_exact(frame_bytes) {
        let mut sum = 0.0f32;
        for ch in frame.chunks_exact(sample_bytes).take(effective) {
            let sample = match format {
                PcmFormat::F32 => f32::from_le_bytes([ch[0], ch[1], ch[2], ch[3]]),
                PcmFormat::I16 => f32::from(i16::from_le_bytes([ch[0], ch[1]])) / 32_768.0,
                PcmFormat::I24 => {
                    let sign = if ch[2] & 0x80 != 0 { 0xff } else { 0x00 };
                    let raw = i32::from_le_bytes([ch[0], ch[1], ch[2], sign]);
                    raw as f32 / 8_388_608.0
                }
                PcmFormat::I32 => {
                    i32::from_le_bytes([ch[0], ch[1], ch[2], ch[3]]) as f32 / 2_147_483_648.0
                }
            };
            sum += sample;
        }
        out.push(sum * inv_channels);
    }
}

/// Decodes interleaved little-endian PCM frames across all `channels` into mono `f32` samples.
#[cfg_attr(not(windows), allow(dead_code))]
fn decode_to_mono_f32(bytes: &[u8], channels: usize, format: PcmFormat, out: &mut Vec<f32>) {
    decode_to_mono_f32_limited(bytes, channels, None, format, out);
}

/// Linearly resamples mono `input` from `src_rate` to `dst_rate`.
#[cfg_attr(not(windows), allow(dead_code))]
fn resample_linear(input: &[f32], src_rate: u32, dst_rate: u32, out: &mut Vec<f32>) {
    out.clear();
    if input.is_empty() || src_rate == 0 || dst_rate == 0 {
        return;
    }
    if src_rate == dst_rate {
        out.extend_from_slice(input);
        return;
    }
    let ratio = src_rate as f64 / dst_rate as f64;
    let out_len = ((input.len() as f64 * dst_rate as f64) / src_rate as f64).round() as usize;
    if out_len == 0 {
        return;
    }
    out.reserve(out_len);
    for i in 0..out_len {
        let pos = i as f64 * ratio;
        let idx = pos.floor() as usize;
        let frac = (pos - idx as f64) as f32;
        let s0 = input.get(idx).copied().unwrap_or(0.0);
        let s1 = input.get(idx + 1).copied().unwrap_or(s0);
        out.push(s0 + (s1 - s0) * frac);
    }
}

/// Mixes up to `frame_count` samples from every queued endpoint into clamped mono `out`.
#[cfg_attr(not(windows), allow(dead_code))]
fn mix_endpoint_queues(
    queues: &mut [&mut std::collections::VecDeque<f32>],
    frame_count: usize,
    out: &mut Vec<f32>,
) {
    out.clear();
    out.resize(frame_count, 0.0);
    for queue in queues.iter_mut() {
        while queue.len() > MAX_QUEUE_SAMPLES {
            queue.pop_front();
        }
        let take = frame_count.min(queue.len());
        for dst in &mut out[..take] {
            if let Some(sample) = queue.pop_front() {
                *dst += sample;
            }
        }
    }
    for sample in out.iter_mut() {
        *sample = sample.clamp(-1.0, 1.0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(pid: u32, parent_pid: u32, exe_name: &str) -> ProcessEntry {
        ProcessEntry {
            pid,
            parent_pid,
            exe_name: exe_name.to_string(),
        }
    }

    #[test]
    fn root_is_the_same_named_process_without_a_same_named_parent() {
        let snapshot = [
            entry(4, 0, "System"),
            entry(900, 4, "explorer.exe"),
            entry(1000, 900, "chrome.exe"),
            entry(1010, 1000, "chrome.exe"),
            entry(1020, 1000, "chrome.exe"),
            entry(1030, 1020, "chrome.exe"),
            entry(1100, 900, "chrome_proxy.exe"),
        ];
        assert_eq!(select_tree_root(&snapshot, "chrome.exe"), Some(1000));
        assert_eq!(select_tree_root(&snapshot, "CHROME.EXE"), Some(1000));
        assert_eq!(select_tree_root(&snapshot, "chrome_proxy.exe"), Some(1100));
    }

    #[test]
    fn no_matching_process_gives_none() {
        let snapshot = [entry(900, 4, "explorer.exe")];
        assert_eq!(select_tree_root(&snapshot, "chrome.exe"), None);
        assert_eq!(select_tree_root(&[], "chrome.exe"), None);
    }

    #[test]
    fn largest_tree_wins_over_a_stray_orphan() {
        let snapshot = [
            entry(500, 9999, "chrome.exe"),
            entry(1000, 900, "chrome.exe"),
            entry(1010, 1000, "chrome.exe"),
            entry(1020, 1000, "chrome.exe"),
        ];
        assert_eq!(select_tree_root(&snapshot, "chrome.exe"), Some(1000));
    }

    #[test]
    fn equal_trees_pick_the_lowest_pid() {
        let snapshot = [entry(2000, 1, "chrome.exe"), entry(1500, 1, "chrome.exe")];
        assert_eq!(select_tree_root(&snapshot, "chrome.exe"), Some(1500));
    }

    #[test]
    fn parent_cycles_terminate() {
        let snapshot = [
            entry(10, 20, "chrome.exe"),
            entry(20, 10, "chrome.exe"),
            entry(30, 30, "chrome.exe"),
        ];
        assert!(select_tree_root(&snapshot, "chrome.exe").is_some());
    }

    #[test]
    fn downmix_averages_channels_and_ignores_partial_frames() {
        let mut bytes = Vec::new();
        for sample in [1.0f32, 0.0, -0.5, -0.25, 0.2, 0.4] {
            bytes.extend_from_slice(&sample.to_le_bytes());
        }
        bytes.extend_from_slice(&[0, 0, 0]);
        let mut out = vec![9.0];
        downmix_stereo_f32le(&bytes, &mut out);
        assert_eq!(out.len(), 4);
        assert_eq!(&out[..3], &[9.0, 0.5, -0.375]);
        assert!((out[3] - 0.3).abs() < 1e-6);
    }

    #[test]
    fn decode_to_mono_f32_supports_f32_i16_i24_and_i32() {
        let mut out = Vec::new();

        // F32 stereo
        let mut bytes = Vec::new();
        for s in [0.5f32, -0.5, 0.25, 0.75] {
            bytes.extend_from_slice(&s.to_le_bytes());
        }
        decode_to_mono_f32(&bytes, 2, PcmFormat::F32, &mut out);
        assert_eq!(out, vec![0.0, 0.5]);

        // I16 mono + stereo
        bytes.clear();
        for s in [16384i16, -16384i16] {
            bytes.extend_from_slice(&s.to_le_bytes());
        }
        decode_to_mono_f32(&bytes, 1, PcmFormat::I16, &mut out);
        assert!((out[0] - 0.5).abs() < 1e-4);
        assert!((out[1] + 0.5).abs() < 1e-4);
        decode_to_mono_f32(&bytes, 2, PcmFormat::I16, &mut out);
        assert_eq!(out.len(), 1);
        assert!(out[0].abs() < 1e-6);

        // I24 stereo (signed 24-bit little-endian: +4194304 = 0.5, -4194304 = -0.5)
        bytes.clear();
        bytes.extend_from_slice(&[0x00, 0x00, 0x40]); // +0.5
        bytes.extend_from_slice(&[0x00, 0x00, 0x00]); // 0.0
        bytes.extend_from_slice(&[0x00, 0x00, 0xC0]); // -0.5
        bytes.extend_from_slice(&[0x00, 0x00, 0xC0]); // -0.5
        decode_to_mono_f32(&bytes, 2, PcmFormat::I24, &mut out);
        assert_eq!(out.len(), 2);
        assert!((out[0] - 0.25).abs() < 1e-5);
        assert!((out[1] + 0.5).abs() < 1e-5);

        // I32 mono
        bytes.clear();
        bytes.extend_from_slice(&(i32::MAX / 2).to_le_bytes());
        decode_to_mono_f32(&bytes, 1, PcmFormat::I32, &mut out);
        assert!((out[0] - 0.5).abs() < 1e-5);
    }

    #[test]
    fn resample_linear_handles_48k_16k_and_44100() {
        let mut out = Vec::new();
        let src = vec![0.1f32, 0.2, 0.3];
        resample_linear(&src, 48_000, 48_000, &mut out);
        assert_eq!(out, src);

        // Bluetooth HFP wideband (16 kHz -> 48 kHz = 3x frames)
        let ramp = vec![0.0f32, 0.5, 1.0];
        resample_linear(&ramp, 16_000, 48_000, &mut out);
        assert_eq!(out.len(), 9);
        assert!((out[0] - 0.0).abs() < 1e-5);
        assert!((out[3] - 0.5).abs() < 1e-5);
        assert!((out[6] - 1.0).abs() < 1e-5);

        // 44.1 kHz -> 48 kHz length check (441 frames -> 480 frames)
        let tone = vec![0.25f32; 441];
        resample_linear(&tone, 44_100, 48_000, &mut out);
        assert_eq!(out.len(), 480);
        assert!(out.iter().all(|s| (*s - 0.25).abs() < 1e-5));
    }

    #[test]
    fn mix_endpoint_queues_combines_clamps_and_trims() {
        use std::collections::VecDeque;
        let mut q1: VecDeque<f32> = (0..(MAX_QUEUE_SAMPLES + 10)).map(|_| 0.7).collect();
        let mut q2: VecDeque<f32> = VecDeque::from(vec![0.6, -0.8, 0.2]);
        let mut q3: VecDeque<f32> = VecDeque::new();
        let mut queues = [&mut q1, &mut q2, &mut q3];
        let mut out = Vec::new();

        mix_endpoint_queues(&mut queues, 4, &mut out);
        assert_eq!(out.len(), 4);
        assert_eq!(out[0], 1.0); // 0.7 + 0.6 clamped to 1.0
        assert!((out[1] - (-0.1)).abs() < 1e-5);
        assert!((out[2] - 0.9).abs() < 1e-5);
        assert!((out[3] - 0.7).abs() < 1e-5);
        assert_eq!(q1.len(), MAX_QUEUE_SAMPLES - 4);
        assert!(q2.is_empty());
        assert!(q3.is_empty());
    }

    #[test]
    fn topology_change_flag_signals_aec_reset() {
        signal_topology_change(None);
        let flag = Arc::new(AtomicBool::new(false));
        signal_topology_change(Some(&flag));
        assert!(flag.load(Ordering::Acquire));
    }

    #[cfg(not(windows))]
    #[test]
    fn stubs_report_unsupported() {
        assert!(!is_supported());
        assert_eq!(find_process_tree_root("chrome.exe"), None);
        let result = AppLoopbackCapture::start(1, |_| {}, |_| {});
        assert!(matches!(result, Err(AppLoopbackError::Unsupported)));
        let sys_result = AppLoopbackCapture::start_system_excluding(1, None, |_| {}, |_| {});
        assert!(matches!(sys_result, Err(AppLoopbackError::Unsupported)));
    }
}
