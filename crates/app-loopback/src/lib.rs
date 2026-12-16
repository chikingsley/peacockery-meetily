//! Windows per-application (process-tree) loopback capture.
//!
//! Captures everything a process tree renders (for example the Chrome browser process that hosts
//! the Google Voice PWA), regardless of which render endpoint the audio goes to. Requires Windows
//! build 20348 or newer. Other platforms compile to stubs that return
//! [`AppLoopbackError::Unsupported`].
//!
//! Samples are delivered as mono `f32` at [`SAMPLE_RATE`] Hz from a dedicated capture thread.

use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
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
    ///
    /// When `active_capture_epoch` is provided, its value is `0` while paused/inactive/stopping
    /// and a positive monotonic epoch while actively capturing; pending hardware FIFO packets are
    /// drained and discarded whenever `epoch == 0` or the epoch changes so paused or prior-epoch
    /// audio never survives resume.
    pub fn start(
        pid: u32,
        active_capture_epoch: Option<Arc<AtomicU32>>,
        on_samples: impl FnMut(&[f32]) + Send + 'static,
        on_error: impl FnMut(String) + Send + 'static,
    ) -> Result<AppLoopbackCapture, AppLoopbackError> {
        imp::Capture::start(pid, active_capture_epoch, on_samples, on_error)
            .map(|inner| AppLoopbackCapture { _inner: inner })
    }

    /// Captures all active Windows render endpoints simultaneously via WASAPI endpoint loopback
    /// and mixes them into one mono `f32` stream at [`SAMPLE_RATE`] Hz.
    ///
    /// When `on_topology_change` is provided, it is set to `true` (`Ordering::Release`) whenever
    /// an active render endpoint is added, removed, or disconnects/reconnects mid-session so
    /// downstream acoustic echo cancellation can reset its adaptive filter cleanly.
    ///
    /// When `active_capture_epoch` is provided, its value is `0` while paused/inactive/stopping
    /// and a positive monotonic epoch while actively capturing; endpoint queues are cleared
    /// whenever the epoch is `0` or changes so paused or prior-epoch audio never survives resume.
    pub fn start_system_excluding(
        pid: u32,
        on_topology_change: Option<Arc<AtomicBool>>,
        active_capture_epoch: Option<Arc<AtomicU32>>,
        on_samples: impl FnMut(&[f32]) + Send + 'static,
        on_error: impl FnMut(String) + Send + 'static,
    ) -> Result<AppLoopbackCapture, AppLoopbackError> {
        imp::Capture::start_system_excluding(
            pid,
            on_topology_change,
            active_capture_epoch,
            on_samples,
            on_error,
        )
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
    ///
    /// When `active_capture_epoch` is provided, pending WASAPI hardware FIFO packets are drained
    /// and discarded whenever `epoch == 0` or the epoch transitions so paused audio never enters
    /// resumed capture.
    pub fn start(
        device_name: Option<String>,
        communications_mode: bool,
        active_capture_epoch: Option<Arc<AtomicU32>>,
        on_samples: impl FnMut(&[f32]) + Send + 'static,
        on_error: impl FnMut(String) + Send + 'static,
    ) -> Result<WasapiMicCapture, AppLoopbackError> {
        imp::Capture::start_microphone(
            device_name,
            communications_mode,
            active_capture_epoch,
            on_samples,
            on_error,
        )
        .map(|(inner, info)| WasapiMicCapture {
            info,
            _inner: inner,
        })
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

/// Reads the active capture epoch (`1` when no shared epoch flag is attached).
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn load_capture_epoch(active_capture_epoch: Option<&Arc<AtomicU32>>) -> u32 {
    active_capture_epoch.map_or(1, |flag| flag.load(Ordering::Acquire))
}

/// Guards WASAPI capture loops and multi-endpoint loopback queues against leaking paused
/// (`epoch == 0`) or prior-epoch (`epoch != last_epoch`) hardware FIFO or software-queued audio
/// across pause/resume boundaries.
#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Debug, Default)]
pub(crate) struct EpochQueueGuard {
    last_epoch: u32,
}

#[cfg_attr(not(windows), allow(dead_code))]
impl EpochQueueGuard {
    pub(crate) fn new(initial_epoch: u32) -> Self {
        Self {
            last_epoch: initial_epoch,
        }
    }

    pub(crate) fn last_epoch(&self) -> u32 {
        self.last_epoch
    }

    /// Synchronizes endpoint queues with `current_epoch` BEFORE draining WASAPI hardware FIFOs.
    ///
    /// Returns `true` ONLY when `current_epoch != 0 && current_epoch == self.last_epoch`.
    /// Whenever `current_epoch == 0` OR `current_epoch != self.last_epoch`, clears all software
    /// queues, updates `self.last_epoch = current_epoch`, and returns `false` so the caller drains
    /// and discards every pre-resume hardware packet sitting in the WASAPI FIFO on the transition
    /// tick before fresh post-resume packets are admitted on the next tick.
    pub(crate) fn prepare_for_ingest(
        &mut self,
        current_epoch: u32,
        queues: &mut [&mut std::collections::VecDeque<f32>],
    ) -> bool {
        if current_epoch == 0 || current_epoch != self.last_epoch {
            for queue in queues.iter_mut() {
                queue.clear();
            }
            self.last_epoch = current_epoch;
            return false;
        }
        true
    }

    /// Mixes up to `frame_count` samples for `current_epoch` into `out`.
    ///
    /// Re-validates `current_epoch` after endpoint draining so a pause or epoch transition that
    /// occurred mid-drain clears every endpoint queue immediately, resets `self.last_epoch = 0`
    /// (guaranteeing the next tick also discards any hardware FIFO packets produced around the
    /// transition), and outputs silence (`0.0`).
    pub(crate) fn mix_for_epoch(
        &mut self,
        current_epoch: u32,
        queues: &mut [&mut std::collections::VecDeque<f32>],
        frame_count: usize,
        out: &mut Vec<f32>,
    ) {
        if current_epoch == 0 || current_epoch != self.last_epoch {
            for queue in queues.iter_mut() {
                queue.clear();
            }
            self.last_epoch = 0;
            out.clear();
            out.resize(frame_count, 0.0);
            return;
        }
        mix_endpoint_queues(queues, frame_count, out);
    }

    /// Clears all software queues and resets `self.last_epoch = 0` after an out-of-band or
    /// mid-drain epoch transition so the next drain pass discards pre-resume hardware FIFO packets.
    pub(crate) fn invalidate_after_transition(
        &mut self,
        queues: &mut [&mut std::collections::VecDeque<f32>],
    ) {
        for queue in queues.iter_mut() {
            queue.clear();
        }
        self.last_epoch = 0;
    }
}

/// Executes one epoch-guarded multi-endpoint hardware FIFO drain + mix tick.
///
/// Shared directly between Windows `run_all_endpoints_loop` and portable WASAPI FIFO regression
/// tests:
/// 1. Synchronizes `epoch_guard` against `active_capture_epoch` before draining.
/// 2. Calls `drain_endpoints(state, admit_samples)` which ALWAYS drains pending WASAPI packets
///    and discards them whenever `admit_samples == false` (paused OR resume-transition tick).
/// 3. Re-validates `active_capture_epoch` after draining before mixing `need` samples.
#[cfg_attr(not(windows), allow(dead_code))]
#[allow(clippy::too_many_arguments)]
pub(crate) fn run_guarded_mixer_tick<T, E, Q, D, S>(
    state: &mut T,
    epoch_guard: &mut EpochQueueGuard,
    active_capture_epoch: Option<&Arc<AtomicU32>>,
    need: usize,
    mixed: &mut Vec<f32>,
    mut with_queues: Q,
    mut drain_endpoints: D,
    mut on_samples: S,
) -> Result<(), E>
where
    Q: FnMut(&mut T, &mut dyn FnMut(&mut [&mut std::collections::VecDeque<f32>])),
    D: FnMut(&mut T, bool) -> Result<(), E>,
    S: FnMut(&[f32]),
{
    let epoch_before = load_capture_epoch(active_capture_epoch);
    let mut admit_samples = false;
    with_queues(state, &mut |queues| {
        admit_samples = epoch_guard.prepare_for_ingest(epoch_before, queues);
    });

    drain_endpoints(state, admit_samples)?;

    let epoch_after = load_capture_epoch(active_capture_epoch);
    if need > 0 {
        with_queues(state, &mut |queues| {
            epoch_guard.mix_for_epoch(epoch_after, queues, need, mixed);
        });
        on_samples(mixed);
    } else if epoch_after == 0 || epoch_after != epoch_guard.last_epoch() {
        with_queues(state, &mut |queues| {
            epoch_guard.invalidate_after_transition(queues);
        });
    }
    Ok(())
}

/// Executes one epoch-guarded single-stream WASAPI hardware FIFO drain pass (used by Chrome
/// process-tree loopback and Windows WASAPI microphone capture).
///
/// Calls `read_next_packet(admit_epoch)` until it returns `Ok(false)` (FIFO empty):
/// - On paused (`epoch == 0`) or transition (`epoch != last_epoch`) wakes, passes `None` so every
///   pre-resume packet sitting in the WASAPI FIFO is drained and discarded before fresh
///   post-resume packets are admitted on the next wake.
/// - Re-checks `active_capture_epoch` before each packet and after draining: if the epoch changes
///   mid-drain, remaining packets are discarded and `epoch_guard` is invalidated to `0` so the
///   next wake also flushes the hardware FIFO.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn drain_single_stream_guarded<E, F>(
    epoch_guard: &mut EpochQueueGuard,
    active_capture_epoch: Option<&Arc<AtomicU32>>,
    mut read_next_packet: F,
) -> Result<(), E>
where
    F: FnMut(Option<u32>) -> Result<bool, E>,
{
    let epoch_before = load_capture_epoch(active_capture_epoch);
    let mut admit_epoch = epoch_guard
        .prepare_for_ingest(epoch_before, &mut [])
        .then_some(epoch_before);

    loop {
        if let Some(expected) = admit_epoch {
            let epoch_now = load_capture_epoch(active_capture_epoch);
            if epoch_now == 0 || epoch_now != expected {
                admit_epoch = None;
                epoch_guard.invalidate_after_transition(&mut []);
            }
        }
        if !read_next_packet(admit_epoch)? {
            break;
        }
    }

    let epoch_after = load_capture_epoch(active_capture_epoch);
    if epoch_after == 0 || epoch_after != epoch_before {
        epoch_guard.invalidate_after_transition(&mut []);
    }
    Ok(())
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

    #[test]
    fn paused_and_prior_epoch_loopback_samples_never_survive_resume() {
        use std::collections::VecDeque;

        // Probe 1: software-queue + transition-tick discard semantics on EpochQueueGuard.
        let mut guard = EpochQueueGuard::new(1);
        let mut q1: VecDeque<f32> = VecDeque::new();
        let mut q2: VecDeque<f32> = VecDeque::new();
        let mut out = Vec::new();

        let paused_tone: Vec<f32> = (0..1_440)
            .map(|i| (std::f32::consts::TAU * 800.0 * i as f32 / SAMPLE_RATE as f32).sin() * 0.75)
            .collect();
        let admit_paused = {
            let mut queues = [&mut q1, &mut q2];
            guard.prepare_for_ingest(0, &mut queues)
        };
        assert!(!admit_paused, "epoch 0 must never admit drained samples");
        {
            let mut queues = [&mut q1, &mut q2];
            guard.mix_for_epoch(0, &mut queues, 960, &mut out);
        }
        assert_eq!(out.len(), 960);
        assert!(q1.is_empty());

        // Mid-drain pause race: samples enter during epoch 1, pause flips epoch to 0 before mix ->
        // mix clears all leftover samples and emits silence; resume transition tick 0 -> 2 returns
        // false (draining/discarding hardware FIFO), and the subsequent epoch-2 tick admits fresh audio!
        let mut guard_race = EpochQueueGuard::new(1);
        let mut q_race: VecDeque<f32> = VecDeque::new();
        assert!(guard_race.prepare_for_ingest(1, &mut [&mut q_race]));
        q_race.extend(paused_tone.iter().copied());
        assert_eq!(q_race.len(), 1_440);
        guard_race.mix_for_epoch(0, &mut [&mut q_race], 960, &mut out);
        let paused_tick_peak = out.iter().map(|s| s.abs()).fold(0.0f32, f32::max);
        assert_eq!(paused_tick_peak, 0.0);
        assert_eq!(q_race.len(), 0);

        assert!(
            !guard_race.prepare_for_ingest(2, &mut [&mut q_race]),
            "0 -> 2 transition tick must return false to discard pre-resume hardware FIFO packets"
        );
        guard_race.mix_for_epoch(2, &mut [&mut q_race], 960, &mut out);
        let resumed_transition_peak = out.iter().map(|s| s.abs()).fold(0.0f32, f32::max);
        assert_eq!(resumed_transition_peak, 0.0);
        assert!(
            guard_race.prepare_for_ingest(2, &mut [&mut q_race]),
            "steady epoch 2 tick after transition drain must admit fresh post-resume audio"
        );
        q_race.extend(std::iter::repeat_n(0.4f32, 960));
        guard_race.mix_for_epoch(2, &mut [&mut q_race], 960, &mut out);
        let active_peak = out.iter().map(|s| s.abs()).fold(0.0f32, f32::max);
        assert!((active_peak - 0.4).abs() < 1e-6);

        // Probe 2 (exact gpt-6.3-astra simulated WASAPI hardware FIFO probe via shared
        // `run_guarded_mixer_tick` used by `windows_impl.rs`):
        // 10 ms (480 samples) paused marker (0.75) followed by 10 ms (480 samples) silence (0.0).
        struct SimEndpoint {
            hw_fifo: VecDeque<Vec<f32>>,
            sw_queue: VecDeque<f32>,
        }
        let run_mixer_tick = |ep: &mut SimEndpoint,
                              guard: &mut EpochQueueGuard,
                              epoch_flag: &Arc<AtomicU32>,
                              need: usize| {
            let mut mixed = Vec::new();
            let mut emitted = Vec::new();
            run_guarded_mixer_tick(
                ep,
                guard,
                Some(epoch_flag),
                need,
                &mut mixed,
                |state, f| f(&mut [&mut state.sw_queue]),
                |state, admit_samples| -> Result<(), ()> {
                    while let Some(pkt) = state.hw_fifo.pop_front() {
                        if admit_samples {
                            state.sw_queue.extend(pkt);
                        }
                    }
                    Ok(())
                },
                |samples| emitted.extend_from_slice(samples),
            )
            .unwrap();
            emitted
        };

        let paused_marker = vec![0.75f32; 480];
        let silence_pkt = vec![0.0f32; 480];
        let fresh_post_resume = vec![0.35f32; 960];

        // Scenario A: pause observed by mixer (`epoch 0` tick -> paused packet enters FIFO ->
        // `epoch 2` resume -> silence enters FIFO -> resumed ticks).
        let epoch_a = Arc::new(AtomicU32::new(1));
        let mut guard_a = EpochQueueGuard::new(1);
        let mut ep_a = SimEndpoint {
            hw_fifo: VecDeque::new(),
            sw_queue: VecDeque::new(),
        };
        epoch_a.store(0, Ordering::SeqCst);
        let _ = run_mixer_tick(&mut ep_a, &mut guard_a, &epoch_a, 960);
        // Paused audio enters hardware FIFO BEFORE resume; then resume (epoch 2) + silence enters.
        ep_a.hw_fifo.push_back(paused_marker.clone());
        epoch_a.store(2, Ordering::SeqCst);
        ep_a.hw_fifo.push_back(silence_pkt.clone());
        let a_resumed_tick1 = run_mixer_tick(&mut ep_a, &mut guard_a, &epoch_a, 960);
        assert!(
            ep_a.hw_fifo.is_empty(),
            "transition tick must drain hardware FIFO completely"
        );
        let a_paused_leaked = a_resumed_tick1.iter().filter(|s| s.abs() > 1e-6).count();
        ep_a.hw_fifo.push_back(fresh_post_resume.clone());
        let a_resumed_tick2 = run_mixer_tick(&mut ep_a, &mut guard_a, &epoch_a, 960);
        let a_fresh_peak = a_resumed_tick2
            .iter()
            .map(|s| s.abs())
            .fold(0.0f32, f32::max);

        // Scenario B: pause + resume between ticks (`epoch 1` -> pause + paused marker enters FIFO
        // + resume `epoch 2` + silence enters FIFO -> mixer tick).
        let epoch_b = Arc::new(AtomicU32::new(1));
        let mut guard_b = EpochQueueGuard::new(1);
        let mut ep_b = SimEndpoint {
            hw_fifo: VecDeque::new(),
            sw_queue: VecDeque::new(),
        };
        ep_b.hw_fifo.push_back(vec![0.25f32; 1_440]);
        let _ = run_mixer_tick(&mut ep_b, &mut guard_b, &epoch_b, 960);
        assert_eq!(ep_b.sw_queue.len(), 480);
        // Pause -> paused marker enters FIFO -> resume (epoch 2) -> silence enters FIFO.
        epoch_b.store(0, Ordering::SeqCst);
        ep_b.hw_fifo.push_back(paused_marker.clone());
        epoch_b.store(2, Ordering::SeqCst);
        ep_b.hw_fifo.push_back(silence_pkt.clone());
        let b_resumed_tick1 = run_mixer_tick(&mut ep_b, &mut guard_b, &epoch_b, 960);
        assert!(ep_b.hw_fifo.is_empty());
        let b_paused_leaked = b_resumed_tick1.iter().filter(|s| s.abs() > 1e-6).count();
        ep_b.hw_fifo.push_back(fresh_post_resume.clone());
        let b_resumed_tick2 = run_mixer_tick(&mut ep_b, &mut guard_b, &epoch_b, 960);
        let b_fresh_peak = b_resumed_tick2
            .iter()
            .map(|s| s.abs())
            .fold(0.0f32, f32::max);

        // Scenario C: mid-drain pause+resume race (epoch jumps 1 -> 2 AFTER drain_endpoints
        // finished draining epoch-1 audio, while a paused packet enters FIFO before next tick).
        let epoch_c = Arc::new(AtomicU32::new(1));
        let mut guard_c = EpochQueueGuard::new(1);
        let mut ep_c = SimEndpoint {
            hw_fifo: VecDeque::from(vec![vec![0.5f32; 960]]),
            sw_queue: VecDeque::new(),
        };
        let mut mixed_c = Vec::new();
        let mut emitted_c1 = Vec::new();
        run_guarded_mixer_tick(
            &mut ep_c,
            &mut guard_c,
            Some(&epoch_c),
            960,
            &mut mixed_c,
            |state, f| f(&mut [&mut state.sw_queue]),
            |state, admit_samples| -> Result<(), ()> {
                while let Some(pkt) = state.hw_fifo.pop_front() {
                    if admit_samples {
                        state.sw_queue.extend(pkt);
                    }
                }
                // Simulate pause -> paused FIFO packet -> resume (epoch 2) happening mid-tick!
                epoch_c.store(0, Ordering::SeqCst);
                state.hw_fifo.push_back(paused_marker.clone());
                epoch_c.store(2, Ordering::SeqCst);
                Ok(())
            },
            |samples| emitted_c1.extend_from_slice(samples),
        )
        .unwrap();
        let c_mid_leaked = emitted_c1.iter().filter(|s| s.abs() > 1e-6).count();
        let c_next_tick = run_mixer_tick(&mut ep_c, &mut guard_c, &epoch_c, 960);
        let c_next_leaked = c_next_tick.iter().filter(|s| s.abs() > 1e-6).count();
        ep_c.hw_fifo.push_back(fresh_post_resume.clone());
        let c_fresh_tick = run_mixer_tick(&mut ep_c, &mut guard_c, &epoch_c, 960);
        let c_fresh_peak = c_fresh_tick.iter().map(|s| s.abs()).fold(0.0f32, f32::max);

        eprintln!(
            "[WASAPI FIFO mixer guard] pause_observed_leaked={a_paused_leaked} (fresh_peak={a_fresh_peak:.2}) \
             between_ticks_leaked={b_paused_leaked} (fresh_peak={b_fresh_peak:.2}) \
             mid_drain_leaked={c_mid_leaked}+{c_next_leaked} (fresh_peak={c_fresh_peak:.2})"
        );
        assert_eq!(
            a_paused_leaked, 0,
            "0 paused samples may leak after observed pause"
        );
        assert_eq!(
            b_paused_leaked, 0,
            "0 paused samples may leak after between-ticks pause+resume"
        );
        assert_eq!(c_mid_leaked, 0);
        assert_eq!(c_next_leaked, 0);
        assert!((a_fresh_peak - 0.35).abs() < 1e-6);
        assert!((b_fresh_peak - 0.35).abs() < 1e-6);
        assert!((c_fresh_peak - 0.35).abs() < 1e-6);
    }

    #[test]
    fn single_stream_fifo_guard_drops_pre_resume_packets_for_chrome_and_mic() {
        use std::collections::VecDeque;

        let drain_sim = |fifo: &mut VecDeque<Vec<f32>>,
                         guard: &mut EpochQueueGuard,
                         epoch_flag: &Arc<AtomicU32>| {
            let mut emitted = Vec::new();
            drain_single_stream_guarded(
                guard,
                Some(epoch_flag),
                |admit_epoch| -> Result<bool, ()> {
                    let Some(pkt) = fifo.pop_front() else {
                        return Ok(false);
                    };
                    if let Some(expected) = admit_epoch {
                        if load_capture_epoch(Some(epoch_flag)) == expected {
                            emitted.extend_from_slice(&pkt);
                        }
                    }
                    Ok(true)
                },
            )
            .unwrap();
            emitted
        };

        let paused_marker = vec![0.8f32; 480];
        let silence_pkt = vec![0.0f32; 480];
        let fresh_pkt = vec![0.42f32; 480];

        // 1. Observed pause (`0 -> 2`): transition wake discards 100% of FIFO, next wake admits fresh.
        let epoch_0_to_2 = Arc::new(AtomicU32::new(0));
        let mut guard_0_to_2 = EpochQueueGuard::new(0);
        let mut fifo_0_to_2 = VecDeque::from(vec![paused_marker.clone(), silence_pkt.clone()]);
        epoch_0_to_2.store(2, Ordering::SeqCst);
        let emitted_t1 = drain_sim(&mut fifo_0_to_2, &mut guard_0_to_2, &epoch_0_to_2);
        assert!(fifo_0_to_2.is_empty());
        assert_eq!(emitted_t1.len(), 0);
        fifo_0_to_2.push_back(fresh_pkt.clone());
        let emitted_t2 = drain_sim(&mut fifo_0_to_2, &mut guard_0_to_2, &epoch_0_to_2);
        assert_eq!(emitted_t2, fresh_pkt);

        // 2. Pause + resume between wakes (`1 -> 2`): transition wake discards 100% of FIFO.
        let epoch_1_to_2 = Arc::new(AtomicU32::new(1));
        let mut guard_1_to_2 = EpochQueueGuard::new(1);
        let mut fifo_1_to_2 = VecDeque::from(vec![paused_marker.clone(), silence_pkt.clone()]);
        epoch_1_to_2.store(2, Ordering::SeqCst);
        let emitted_direct_t1 = drain_sim(&mut fifo_1_to_2, &mut guard_1_to_2, &epoch_1_to_2);
        assert!(fifo_1_to_2.is_empty());
        assert_eq!(emitted_direct_t1.len(), 0);
        fifo_1_to_2.push_back(fresh_pkt.clone());
        let emitted_direct_t2 = drain_sim(&mut fifo_1_to_2, &mut guard_1_to_2, &epoch_1_to_2);
        assert_eq!(emitted_direct_t2, fresh_pkt);

        // 3. Startup `0 -> 1` discards pre-time-0 hardware packets, while already-active `1` flows immediately.
        let epoch_start = Arc::new(AtomicU32::new(0));
        let mut guard_start = EpochQueueGuard::new(load_capture_epoch(Some(&epoch_start)));
        let mut fifo_start = VecDeque::from(vec![paused_marker]);
        epoch_start.store(1, Ordering::SeqCst);
        let startup_transition = drain_sim(&mut fifo_start, &mut guard_start, &epoch_start);
        assert_eq!(startup_transition.len(), 0);
        fifo_start.push_back(fresh_pkt.clone());
        let startup_live = drain_sim(&mut fifo_start, &mut guard_start, &epoch_start);
        assert_eq!(startup_live, fresh_pkt);

        let epoch_hot = Arc::new(AtomicU32::new(1));
        let mut guard_hot = EpochQueueGuard::new(load_capture_epoch(Some(&epoch_hot)));
        let mut fifo_hot = VecDeque::from(vec![fresh_pkt.clone()]);
        let hot_live = drain_sim(&mut fifo_hot, &mut guard_hot, &epoch_hot);
        assert_eq!(hot_live, fresh_pkt);

        eprintln!(
            "[WASAPI FIFO single-stream guard] 0_to_2_leaked={} 1_to_2_leaked={} \
             startup_0_to_1_leaked={} steady_admitted={}",
            emitted_t1.len(),
            emitted_direct_t1.len(),
            startup_transition.len(),
            emitted_t2.len()
        );
    }

    #[cfg(not(windows))]
    #[test]
    fn stubs_report_unsupported() {
        assert!(!is_supported());
        assert_eq!(find_process_tree_root("chrome.exe"), None);
        let result = AppLoopbackCapture::start(1, None, |_| {}, |_| {});
        assert!(matches!(result, Err(AppLoopbackError::Unsupported)));
        let sys_result = AppLoopbackCapture::start_system_excluding(1, None, None, |_| {}, |_| {});
        assert!(matches!(sys_result, Err(AppLoopbackError::Unsupported)));
        let mic_result = WasapiMicCapture::start(None, false, None, |_| {}, |_| {});
        assert!(matches!(mic_result, Err(AppLoopbackError::Unsupported)));
    }
}
