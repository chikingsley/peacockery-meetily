//! Windows per-application (process-tree) loopback capture.
//!
//! Captures everything a process tree renders (for example the Chrome browser process that hosts
//! the Google Voice PWA), regardless of which render endpoint the audio goes to. Requires Windows
//! build 20348 or newer. Other platforms compile to stubs that return
//! [`AppLoopbackError::Unsupported`].
//!
//! Samples are delivered as mono `f32` at [`SAMPLE_RATE`] Hz from a dedicated capture thread.

use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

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

/// Lock-free shared capture epoch state and monotonic wall-clock epoch origin shared between
/// `RecordingState` and Windows WASAPI capture threads (`AllSystemAudio`, `ChromeApp`,
/// `WasapiMicCapture`).
///
/// `epoch` is `0` while paused, inactive, or stopping, and a positive monotonic counter
/// (`1, 2, ...`) strictly while actively admitting capture. `origin_ns` stores monotonic
/// nanoseconds elapsed since `base` when the active epoch began (`INACTIVE_ORIGIN` while
/// inactive), written before publishing each positive `epoch` so independent capture threads share
/// one exact resume origin with zero lock contention.
#[derive(Debug)]
pub struct EpochClock {
    base: Instant,
    epoch: Arc<AtomicU32>,
    origin_ns: AtomicU64,
}

impl EpochClock {
    const INACTIVE_ORIGIN: u64 = u64::MAX;

    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            base: Instant::now(),
            epoch: Arc::new(AtomicU32::new(0)),
            origin_ns: AtomicU64::new(Self::INACTIVE_ORIGIN),
        })
    }

    /// Returns a cloned handle to the shared active capture epoch atomic (`0` when inactive).
    pub fn epoch_flag(&self) -> Arc<AtomicU32> {
        Arc::clone(&self.epoch)
    }

    /// Returns a borrowed reference to the shared active capture epoch atomic.
    pub fn epoch_flag_ref(&self) -> &Arc<AtomicU32> {
        &self.epoch
    }

    /// Pre-stages `origin` before flipping state flags so any reader observing the upcoming epoch
    /// sees its exact wall-clock start immediately.
    pub fn stage_origin(&self, origin: Instant) {
        let ns = origin
            .saturating_duration_since(self.base)
            .as_nanos()
            .min((Self::INACTIVE_ORIGIN - 1) as u128) as u64;
        self.origin_ns.store(ns, Ordering::SeqCst);
    }

    /// Publishes an active capture epoch alongside its shared monotonic wall-clock `origin`.
    pub fn activate(&self, epoch: u32, origin: Instant) {
        if epoch == 0 {
            self.deactivate();
            return;
        }
        self.stage_origin(origin);
        self.epoch.store(epoch, Ordering::SeqCst);
    }

    /// Deactivates capture (`epoch = 0`) and clears the epoch origin.
    pub fn deactivate(&self) {
        self.epoch.store(0, Ordering::SeqCst);
        self.origin_ns
            .store(Self::INACTIVE_ORIGIN, Ordering::SeqCst);
    }

    pub fn load_epoch(&self) -> u32 {
        self.epoch.load(Ordering::Acquire)
    }

    /// Returns the shared monotonic origin `Instant` for `expected_epoch` iff `expected_epoch != 0`
    /// and the clock is still on `expected_epoch` (lock-free and ABA-free because active epochs
    /// are strictly monotonic).
    pub fn origin_for_epoch(&self, expected_epoch: u32) -> Option<Instant> {
        if expected_epoch == 0 {
            return None;
        }
        let ep1 = self.epoch.load(Ordering::Acquire);
        if ep1 != expected_epoch {
            return None;
        }
        let ns = self.origin_ns.load(Ordering::Acquire);
        let ep2 = self.epoch.load(Ordering::Acquire);
        if ep2 != expected_epoch || ns == Self::INACTIVE_ORIGIN {
            return None;
        }
        Some(self.base + Duration::from_nanos(ns))
    }

    /// Atomically snapshots `(active_epoch, origin)` while active, or `None` while inactive.
    pub fn snapshot(&self) -> Option<(u32, Instant)> {
        loop {
            let ep1 = self.epoch.load(Ordering::Acquire);
            if ep1 == 0 {
                return None;
            }
            let ns = self.origin_ns.load(Ordering::Acquire);
            let ep2 = self.epoch.load(Ordering::Acquire);
            if ep1 == ep2 {
                if ns == Self::INACTIVE_ORIGIN {
                    return None;
                }
                return Some((ep1, self.base + Duration::from_nanos(ns)));
            }
        }
    }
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
    /// When `epoch_clock` is provided, its epoch is `0` while paused/inactive/stopping and a
    /// positive monotonic counter while actively capturing; pending hardware FIFO packets are
    /// drained and discarded whenever `epoch == 0` or the epoch changes (including on the stream's
    /// very first wake), and active transition intervals emit shared-origin silence so timelines
    /// stay drift-free across pause/resume.
    pub fn start(
        pid: u32,
        epoch_clock: Option<Arc<EpochClock>>,
        on_samples: impl FnMut(&[f32]) + Send + 'static,
        on_error: impl FnMut(String) + Send + 'static,
    ) -> Result<AppLoopbackCapture, AppLoopbackError> {
        imp::Capture::start(pid, epoch_clock, on_samples, on_error)
            .map(|inner| AppLoopbackCapture { _inner: inner })
    }

    /// Captures all active Windows render endpoints simultaneously via WASAPI endpoint loopback
    /// and mixes them into one mono `f32` stream at [`SAMPLE_RATE`] Hz.
    ///
    /// When `on_topology_change` is provided, it is set to `true` (`Ordering::Release`) whenever
    /// an active render endpoint is added, removed, or disconnects/reconnects mid-session so
    /// downstream acoustic echo cancellation can reset its adaptive filter cleanly.
    ///
    /// When `epoch_clock` is provided, its epoch is `0` while paused/inactive/stopping and a
    /// positive monotonic counter while actively capturing; endpoint queues are cleared and
    /// hardware FIFOs are discarded whenever `epoch == 0` or the epoch changes (including on the
    /// stream's very first tick), with active-epoch timing anchored to the shared epoch origin.
    pub fn start_system_excluding(
        pid: u32,
        on_topology_change: Option<Arc<AtomicBool>>,
        epoch_clock: Option<Arc<EpochClock>>,
        on_samples: impl FnMut(&[f32]) + Send + 'static,
        on_error: impl FnMut(String) + Send + 'static,
    ) -> Result<AppLoopbackCapture, AppLoopbackError> {
        imp::Capture::start_system_excluding(
            pid,
            on_topology_change,
            epoch_clock,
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
    /// When `epoch_clock` is provided, pending WASAPI hardware FIFO packets are drained and
    /// discarded whenever `epoch == 0` or the epoch transitions (including on the stream's very
    /// first wake), emitting shared-origin transition silence on active resumes so the microphone
    /// stays sample-locked to `AllSystemAudio` across pause/resume.
    pub fn start(
        device_name: Option<String>,
        communications_mode: bool,
        epoch_clock: Option<Arc<EpochClock>>,
        on_samples: impl FnMut(&[f32]) + Send + 'static,
        on_error: impl FnMut(String) + Send + 'static,
    ) -> Result<WasapiMicCapture, AppLoopbackError> {
        imp::Capture::start_microphone(
            device_name,
            communications_mode,
            epoch_clock,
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
pub fn load_capture_epoch(active_capture_epoch: Option<&Arc<AtomicU32>>) -> u32 {
    active_capture_epoch.map_or(1, |flag| flag.load(Ordering::Acquire))
}

/// Converts elapsed time in an active capture epoch into a bounded transition-silence sample count
/// at `sample_rate` (capped at 100 ms, matching the multi-endpoint mixer's `4,800`-sample cap at
/// 48 kHz) so single-stream and multi-endpoint guards advance identically across resume transitions
/// without emitting an unbounded burst after an OS sleep or scheduler stall.
pub fn transition_silence_samples_for_elapsed(elapsed: Duration, sample_rate: u32) -> usize {
    if sample_rate == 0 {
        return 0;
    }
    let max_samples = (sample_rate as usize / 10).max(1);
    let raw = (elapsed.as_secs_f64() * f64::from(sample_rate)).round();
    if !raw.is_finite() || raw <= 0.0 {
        return 0;
    }
    (raw as usize).min(max_samples)
}

/// Guards WASAPI capture loops and multi-endpoint loopback queues against leaking paused
/// (`epoch == 0`) or prior-epoch (`epoch != last_epoch`) hardware FIFO or software-queued audio
/// across pause/resume boundaries.
#[derive(Debug, Default)]
pub struct EpochQueueGuard {
    last_epoch: u32,
}

impl EpochQueueGuard {
    pub fn new(initial_epoch: u32) -> Self {
        Self {
            last_epoch: initial_epoch,
        }
    }

    /// Initializes a guard for a newly started capture loop.
    ///
    /// When `active_capture_epoch.is_some()`, ALWAYS initializes `last_epoch = 0` (invalidated),
    /// forcing the very first hardware drain on `AllSystemAudio`, `ChromeApp`, and
    /// `WasapiMicCapture` to discard any pre-start or pre-resume packets already sitting in the
    /// WASAPI FIFO — even when the hardware stream opened during pause and recording resumed
    /// before the capture loop entered. Only when `active_capture_epoch.is_none()` (standalone
    /// CLI capture without pause tracking) initializes `last_epoch = 1`.
    pub fn new_for_stream(active_capture_epoch: Option<&Arc<AtomicU32>>) -> Self {
        Self {
            last_epoch: if active_capture_epoch.is_some() { 0 } else { 1 },
        }
    }

    pub fn last_epoch(&self) -> u32 {
        self.last_epoch
    }

    /// Synchronizes endpoint queues with `current_epoch` BEFORE draining WASAPI hardware FIFOs.
    ///
    /// Returns `true` ONLY when `current_epoch != 0 && current_epoch == self.last_epoch`.
    /// Whenever `current_epoch == 0` OR `current_epoch != self.last_epoch`, clears all software
    /// queues, updates `self.last_epoch = current_epoch`, and returns `false` so the caller drains
    /// and discards every pre-resume hardware packet sitting in the WASAPI FIFO on the transition
    /// tick before fresh post-resume packets are admitted on the next tick.
    pub fn prepare_for_ingest(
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
    pub fn mix_for_epoch(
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
    pub fn invalidate_after_transition(
        &mut self,
        queues: &mut [&mut std::collections::VecDeque<f32>],
    ) {
        for queue in queues.iter_mut() {
            queue.clear();
        }
        self.last_epoch = 0;
    }
}

/// Executes one epoch-guarded multi-endpoint hardware FIFO drain + mix tick, computing `need` from
/// the exact `epoch_before` observed on this tick.
///
/// Shared directly between Windows `run_all_endpoints_loop` and portable WASAPI FIFO/drift tests:
/// 1. Loads `epoch_before` once, computes `need_for_epoch(epoch_before)`, and synchronizes
///    `epoch_guard` against `epoch_before` before draining.
/// 2. Calls `drain_endpoints(state, admit_samples)` which ALWAYS drains pending WASAPI packets
///    and discards them whenever `admit_samples == false` (paused OR resume-transition tick).
/// 3. Re-validates `active_capture_epoch` after draining:
///    - While paused (`epoch_before == 0` or `epoch_after == 0`) or after a mid-drain epoch jump
///      (`epoch_after != epoch_guard.last_epoch()`), clears queues, invalidates `last_epoch = 0`,
///      and skips `on_samples` completely (0 samples emitted while paused!).
///    - Otherwise (`epoch_before != 0 && epoch_after == epoch_guard.last_epoch()`), mixes `need`
///      samples (fresh audio on steady ticks, or exact digital silence `0.0` on transition ticks)
///      and hands them to `on_samples`.
#[allow(clippy::too_many_arguments)]
pub fn run_guarded_mixer_tick_with_need<T, E, N, Q, D, S>(
    state: &mut T,
    epoch_guard: &mut EpochQueueGuard,
    active_capture_epoch: Option<&Arc<AtomicU32>>,
    mut need_for_epoch: N,
    mixed: &mut Vec<f32>,
    mut with_queues: Q,
    mut drain_endpoints: D,
    mut on_samples: S,
) -> Result<(), E>
where
    N: FnMut(u32) -> usize,
    Q: FnMut(&mut T, &mut dyn FnMut(&mut [&mut std::collections::VecDeque<f32>])),
    D: FnMut(&mut T, bool) -> Result<(), E>,
    S: FnMut(&[f32]),
{
    let epoch_before = load_capture_epoch(active_capture_epoch);
    let need = need_for_epoch(epoch_before);
    let mut admit_samples = false;
    with_queues(state, &mut |queues| {
        admit_samples = epoch_guard.prepare_for_ingest(epoch_before, queues);
    });

    drain_endpoints(state, admit_samples)?;

    let epoch_after = load_capture_epoch(active_capture_epoch);
    if epoch_before == 0 || epoch_after == 0 || epoch_after != epoch_guard.last_epoch() {
        with_queues(state, &mut |queues| {
            epoch_guard.invalidate_after_transition(queues);
        });
        return Ok(());
    }
    if need > 0 {
        with_queues(state, &mut |queues| {
            epoch_guard.mix_for_epoch(epoch_after, queues, need, mixed);
        });
        on_samples(mixed);
    }
    Ok(())
}

/// Executes one epoch-guarded multi-endpoint hardware FIFO drain + mix tick with a fixed `need`.
#[allow(clippy::too_many_arguments)]
pub fn run_guarded_mixer_tick<T, E, Q, D, S>(
    state: &mut T,
    epoch_guard: &mut EpochQueueGuard,
    active_capture_epoch: Option<&Arc<AtomicU32>>,
    need: usize,
    mixed: &mut Vec<f32>,
    with_queues: Q,
    drain_endpoints: D,
    on_samples: S,
) -> Result<(), E>
where
    Q: FnMut(&mut T, &mut dyn FnMut(&mut [&mut std::collections::VecDeque<f32>])),
    D: FnMut(&mut T, bool) -> Result<(), E>,
    S: FnMut(&[f32]),
{
    run_guarded_mixer_tick_with_need(
        state,
        epoch_guard,
        active_capture_epoch,
        |_| need,
        mixed,
        with_queues,
        drain_endpoints,
        on_samples,
    )
}

/// Executes one epoch-guarded single-stream WASAPI hardware FIFO drain pass (used by Chrome
/// process-tree loopback and Windows WASAPI microphone capture).
///
/// Calls `read_next_packet(admit_epoch)` until it returns `Ok(false)` (FIFO empty):
/// - On paused (`epoch == 0`) wakes, passes `None` so every pending packet is drained and
///   discarded, and emits 0 samples (never calling `on_transition_silence`).
/// - On active transition (`epoch != 0 && epoch != last_epoch`) wakes, passes `None` so every
///   pre-resume packet sitting in the WASAPI FIFO is drained and discarded; once the FIFO is empty
///   and the active epoch has not changed, emits `transition_silence_samples(epoch_before)` digital
///   zeros (`0.0`) ONCE via `on_transition_silence` so single-stream timelines stay sample-locked
///   to the shared resume origin alongside multi-endpoint `AllSystemAudio`.
/// - Re-checks `active_capture_epoch` before each packet and after draining: if the epoch changes
///   mid-drain, remaining packets are discarded, `epoch_guard` is invalidated to `0`, and no
///   transition silence is emitted so the next wake flushes and compensates against the new epoch.
pub fn drain_single_stream_guarded<E, N, S, F>(
    epoch_guard: &mut EpochQueueGuard,
    active_capture_epoch: Option<&Arc<AtomicU32>>,
    transition_silence_samples: N,
    mut on_samples: S,
    mut read_next_packet: F,
) -> Result<(), E>
where
    N: FnOnce(u32) -> usize,
    S: FnMut(&[f32]),
    F: FnMut(Option<u32>, &mut S) -> Result<bool, E>,
{
    let epoch_before = load_capture_epoch(active_capture_epoch);
    let is_active_transition = epoch_before != 0 && epoch_before != epoch_guard.last_epoch();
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
        if !read_next_packet(admit_epoch, &mut on_samples)? {
            break;
        }
    }

    let epoch_after = load_capture_epoch(active_capture_epoch);
    if epoch_after == 0 || epoch_after != epoch_before {
        epoch_guard.invalidate_after_transition(&mut []);
        return Ok(());
    }
    if is_active_transition {
        let silence_len = transition_silence_samples(epoch_before);
        if silence_len > 0 {
            let zeros = vec![0.0f32; silence_len];
            on_samples(&zeros);
        }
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
                         epoch_flag: &Arc<AtomicU32>,
                         transition_silence: usize| {
            let mut emitted = Vec::new();
            drain_single_stream_guarded(
                guard,
                Some(epoch_flag),
                |_| transition_silence,
                |samples| emitted.extend_from_slice(samples),
                |admit_epoch, emit| -> Result<bool, ()> {
                    let Some(pkt) = fifo.pop_front() else {
                        return Ok(false);
                    };
                    if let Some(expected) = admit_epoch {
                        if load_capture_epoch(Some(epoch_flag)) == expected {
                            emit(&pkt);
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

        // 1. Observed pause (`0 -> 2`): transition wake discards 100% of FIFO (even multiple stale
        //    packets), emits exact transition silence ONCE, and next wake admits fresh audio.
        let epoch_0_to_2 = Arc::new(AtomicU32::new(0));
        let mut guard_0_to_2 = EpochQueueGuard::new_for_stream(Some(&epoch_0_to_2));
        let mut fifo_0_to_2 = VecDeque::from(vec![paused_marker.clone(), silence_pkt.clone()]);
        // Paused wake emits 0 samples (never calls transition silence while epoch == 0).
        let paused_wake = drain_sim(&mut fifo_0_to_2, &mut guard_0_to_2, &epoch_0_to_2, 480);
        assert_eq!(paused_wake.len(), 0);
        fifo_0_to_2.push_back(paused_marker.clone());
        fifo_0_to_2.push_back(silence_pkt.clone());
        epoch_0_to_2.store(2, Ordering::SeqCst);
        let emitted_t1 = drain_sim(&mut fifo_0_to_2, &mut guard_0_to_2, &epoch_0_to_2, 480);
        assert!(fifo_0_to_2.is_empty());
        assert_eq!(
            emitted_t1.len(),
            480,
            "transition wake must emit exact transition silence once (not once per FIFO packet)"
        );
        let t1_peak = emitted_t1.iter().map(|s| s.abs()).fold(0.0f32, f32::max);
        assert_eq!(t1_peak, 0.0);
        fifo_0_to_2.push_back(fresh_pkt.clone());
        let emitted_t2 = drain_sim(&mut fifo_0_to_2, &mut guard_0_to_2, &epoch_0_to_2, 480);
        assert_eq!(emitted_t2, fresh_pkt);

        // 2. Pause + resume between wakes (`1 -> 2`): transition wake discards 100% of FIFO.
        let epoch_1_to_2 = Arc::new(AtomicU32::new(1));
        let mut guard_1_to_2 = EpochQueueGuard::new(1);
        let mut fifo_1_to_2 = VecDeque::from(vec![paused_marker.clone(), silence_pkt.clone()]);
        epoch_1_to_2.store(2, Ordering::SeqCst);
        let emitted_direct_t1 = drain_sim(&mut fifo_1_to_2, &mut guard_1_to_2, &epoch_1_to_2, 480);
        assert!(fifo_1_to_2.is_empty());
        assert_eq!(emitted_direct_t1.len(), 480);
        assert_eq!(
            emitted_direct_t1
                .iter()
                .map(|s| s.abs())
                .fold(0.0f32, f32::max),
            0.0
        );
        fifo_1_to_2.push_back(fresh_pkt.clone());
        let emitted_direct_t2 = drain_sim(&mut fifo_1_to_2, &mut guard_1_to_2, &epoch_1_to_2, 480);
        assert_eq!(emitted_direct_t2, fresh_pkt);

        // 3. Startup `0 -> 1` discards pre-time-0 hardware packets, and `new_for_stream(None)`
        //    (standalone CLI without pause tracking) admits immediately.
        let epoch_start = Arc::new(AtomicU32::new(0));
        let mut guard_start = EpochQueueGuard::new_for_stream(Some(&epoch_start));
        let mut fifo_start = VecDeque::from(vec![paused_marker]);
        epoch_start.store(1, Ordering::SeqCst);
        let startup_transition = drain_sim(&mut fifo_start, &mut guard_start, &epoch_start, 0);
        assert_eq!(startup_transition.len(), 0);
        fifo_start.push_back(fresh_pkt.clone());
        let startup_live = drain_sim(&mut fifo_start, &mut guard_start, &epoch_start, 0);
        assert_eq!(startup_live, fresh_pkt);

        let mut guard_standalone = EpochQueueGuard::new_for_stream(None);
        let mut fifo_standalone = VecDeque::from(vec![fresh_pkt.clone()]);
        let mut standalone_out = Vec::new();
        drain_single_stream_guarded(
            &mut guard_standalone,
            None,
            |_| 480,
            |samples| standalone_out.extend_from_slice(samples),
            |admit_epoch, emit| -> Result<bool, ()> {
                let Some(pkt) = fifo_standalone.pop_front() else {
                    return Ok(false);
                };
                if admit_epoch.is_some() {
                    emit(&pkt);
                }
                Ok(true)
            },
        )
        .unwrap();
        assert_eq!(standalone_out, fresh_pkt);

        eprintln!(
            "[WASAPI FIFO single-stream guard] 0_to_2_peak={t1_peak:.6} 1_to_2_peak={:.6} \
             startup_0_to_1_leaked={} steady_admitted={}",
            emitted_direct_t1
                .iter()
                .map(|s| s.abs())
                .fold(0.0f32, f32::max),
            startup_transition.len(),
            emitted_t2.len()
        );
    }

    #[test]
    fn h2_stream_guard_init_discards_pre_resume_fifo_packets_across_all_stream_types() {
        // HIGH (H2) regression test — exact `gpt-6.3-astra` probe:
        // Hardware stream opens during pause (`epoch == 0`) and accumulates 480 paused samples
        // (`0.75`) in its WASAPI FIFO. Recording resumes (`epoch = 2`) BEFORE the capture loop
        // constructs its guard via production `EpochQueueGuard::new_for_stream(Some(&epoch))`.
        // Verify 0 paused samples leak (`peak == 0.0`) on the first tick across ALL THREE stream
        // types (`AllSystemAudio`, `ChromeApp`, `WasapiMicCapture`), while fresh post-resume
        // packets are admitted on the next tick.
        use std::collections::VecDeque;

        let paused_480 = vec![0.75f32; 480];
        let fresh_480 = vec![0.35f32; 480];

        // 1. AllSystemAudio (`run_guarded_mixer_tick` + `EpochQueueGuard::new_for_stream`)
        let clock = EpochClock::new();
        clock.deactivate(); // paused (epoch 0) while hardware stream opens & accumulates 480 samples
        let mut all_sys_hw_fifo = VecDeque::from(vec![paused_480.clone()]);
        let mut all_sys_sw_queue: VecDeque<f32> = VecDeque::new();
        // Recording resumes -> epoch advances to 2 BEFORE guard initialization!
        clock.activate(2, Instant::now());
        let epoch_flag = clock.epoch_flag();
        let mut all_sys_guard = EpochQueueGuard::new_for_stream(Some(&epoch_flag));
        assert_eq!(
            all_sys_guard.last_epoch(),
            0,
            "new_for_stream(Some(_)) MUST initialize invalidated (last_epoch == 0)"
        );

        let mut mixed = Vec::new();
        let mut all_sys_first_tick = Vec::new();
        run_guarded_mixer_tick(
            &mut (&mut all_sys_hw_fifo, &mut all_sys_sw_queue),
            &mut all_sys_guard,
            Some(&epoch_flag),
            960,
            &mut mixed,
            |(_, sw), f| f(&mut [sw]),
            |(hw, sw), admit| -> Result<(), ()> {
                while let Some(pkt) = hw.pop_front() {
                    if admit {
                        sw.extend(pkt);
                    }
                }
                Ok(())
            },
            |samples| all_sys_first_tick.extend_from_slice(samples),
        )
        .unwrap();
        let all_sys_leaked = all_sys_first_tick.iter().filter(|s| s.abs() > 1e-6).count();
        let all_sys_peak = all_sys_first_tick
            .iter()
            .map(|s| s.abs())
            .fold(0.0f32, f32::max);
        assert!(all_sys_hw_fifo.is_empty());

        // Subsequent fresh post-resume packet must be admitted cleanly.
        all_sys_hw_fifo.push_back(vec![0.35f32; 960]);
        let mut all_sys_second_tick = Vec::new();
        run_guarded_mixer_tick(
            &mut (&mut all_sys_hw_fifo, &mut all_sys_sw_queue),
            &mut all_sys_guard,
            Some(&epoch_flag),
            960,
            &mut mixed,
            |(_, sw), f| f(&mut [sw]),
            |(hw, sw), admit| -> Result<(), ()> {
                while let Some(pkt) = hw.pop_front() {
                    if admit {
                        sw.extend(pkt);
                    }
                }
                Ok(())
            },
            |samples| all_sys_second_tick.extend_from_slice(samples),
        )
        .unwrap();
        let all_sys_fresh_peak = all_sys_second_tick
            .iter()
            .map(|s| s.abs())
            .fold(0.0f32, f32::max);

        // 2 & 3. ChromeApp & WasapiMicCapture (`drain_single_stream_guarded` + `new_for_stream`)
        let mut single_results = Vec::new();
        for stream_name in ["ChromeApp", "WasapiMicCapture"] {
            let mut fifo = VecDeque::from(vec![paused_480.clone()]);
            let mut guard = EpochQueueGuard::new_for_stream(Some(&epoch_flag));
            assert_eq!(guard.last_epoch(), 0);
            let mut first_wake = Vec::new();
            drain_single_stream_guarded(
                &mut guard,
                Some(&epoch_flag),
                |_| 480,
                |samples| first_wake.extend_from_slice(samples),
                |admit_epoch, emit| -> Result<bool, ()> {
                    let Some(pkt) = fifo.pop_front() else {
                        return Ok(false);
                    };
                    if let Some(expected) = admit_epoch {
                        if load_capture_epoch(Some(&epoch_flag)) == expected {
                            emit(&pkt);
                        }
                    }
                    Ok(true)
                },
            )
            .unwrap();
            assert!(fifo.is_empty());
            let leaked = first_wake.iter().filter(|s| s.abs() > 1e-6).count();
            let peak = first_wake.iter().map(|s| s.abs()).fold(0.0f32, f32::max);

            fifo.push_back(fresh_480.clone());
            let mut second_wake = Vec::new();
            drain_single_stream_guarded(
                &mut guard,
                Some(&epoch_flag),
                |_| 480,
                |samples| second_wake.extend_from_slice(samples),
                |admit_epoch, emit| -> Result<bool, ()> {
                    let Some(pkt) = fifo.pop_front() else {
                        return Ok(false);
                    };
                    if let Some(expected) = admit_epoch {
                        if load_capture_epoch(Some(&epoch_flag)) == expected {
                            emit(&pkt);
                        }
                    }
                    Ok(true)
                },
            )
            .unwrap();
            let fresh_peak = second_wake.iter().map(|s| s.abs()).fold(0.0f32, f32::max);
            single_results.push((stream_name, leaked, peak, fresh_peak));
        }

        // Standalone CLI mode (`None`) must initialize `last_epoch == 1` so packets flow immediately.
        assert_eq!(EpochQueueGuard::new_for_stream(None).last_epoch(), 1);

        eprintln!(
            "[H2 stream guard init] AllSystemAudio: leaked={all_sys_leaked} peak={all_sys_peak:.6} fresh_peak={all_sys_fresh_peak:.2} | \
             {}: leaked={} peak={:.6} fresh_peak={:.2} | {}: leaked={} peak={:.6} fresh_peak={:.2}",
            single_results[0].0,
            single_results[0].1,
            single_results[0].2,
            single_results[0].3,
            single_results[1].0,
            single_results[1].1,
            single_results[1].2,
            single_results[1].3,
        );

        assert_eq!(all_sys_leaked, 0);
        assert_eq!(all_sys_peak, 0.0);
        assert!((all_sys_fresh_peak - 0.35).abs() < 1e-6);
        for (name, leaked, peak, fresh_peak) in single_results {
            assert_eq!(leaked, 0, "{name}: 0 paused samples may leak on first wake");
            assert_eq!(peak, 0.0, "{name}: peak must be exact 0.0");
            assert!(
                (fresh_peak - 0.35).abs() < 1e-6,
                "{name}: fresh post-resume packet must be admitted"
            );
        }
    }

    #[test]
    fn epoch_clock_and_transition_silence_math_are_lock_free_and_bounded() {
        let clock = EpochClock::new();
        assert_eq!(clock.load_epoch(), 0);
        assert!(clock.snapshot().is_none());
        assert!(clock.origin_for_epoch(1).is_none());

        let t1 = Instant::now();
        clock.activate(1, t1);
        assert_eq!(clock.load_epoch(), 1);
        assert!(clock.origin_for_epoch(1).is_some());
        assert!(clock.origin_for_epoch(2).is_none());
        assert_eq!(clock.snapshot().map(|(e, _)| e), Some(1));

        clock.deactivate();
        assert_eq!(clock.load_epoch(), 0);
        assert!(clock.snapshot().is_none());
        assert!(clock.origin_for_epoch(1).is_none());

        assert_eq!(
            transition_silence_samples_for_elapsed(Duration::from_millis(10), 48_000),
            480
        );
        assert_eq!(
            transition_silence_samples_for_elapsed(Duration::from_millis(20), 48_000),
            960
        );
        assert_eq!(
            transition_silence_samples_for_elapsed(Duration::from_millis(4), 48_000),
            192
        );
        assert_eq!(
            transition_silence_samples_for_elapsed(Duration::from_millis(7), 48_000),
            336
        );
        assert_eq!(
            transition_silence_samples_for_elapsed(Duration::from_millis(10), 16_000),
            160
        );
        assert_eq!(
            transition_silence_samples_for_elapsed(Duration::from_millis(10), 44_100),
            441
        );
        // Capped cleanly at 100 ms (4,800 samples at 48 kHz) even after a multi-second OS stall.
        assert_eq!(
            transition_silence_samples_for_elapsed(Duration::from_secs(60), 48_000),
            4_800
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
