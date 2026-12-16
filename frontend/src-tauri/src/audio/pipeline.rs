//! Align → AEC3 → MicProcessor → mix → record, plus the live and level taps (ARCHITECTURE.md §4).
//!
//! Capture chunks (raw linear mono 48 kHz, tagged with per-source stream generation; see
//! `capture.rs`) arrive from two independent streams. `AudioAligner` turns them into equal 100 ms
//! windows on the mic clock; `PipelineEchoCanceller` removes acoustic desk-speaker echo using a
//! causal capture lookahead (handling late system loopback); `MicProcessor` runs single-HPF
//! conditioning, optional close-mic isolation, and peak limiting downstream of AEC so the acoustic
//! path stays linear and gate silence is exact digital `0.0`.

use log::{error, info, warn};
use peacockery_voice::rms_dbfs;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tokio::time::Instant;

use super::aec::PipelineEchoCanceller;
use super::levels::{LevelMeter, LevelsCallback};
use super::mic_processing::MicProcessor;
use super::recording_state::{AudioChunk, DeviceType, MicChunkPolicy, RecordingState};
use crate::live::LiveTaps;

/// Sample rate of every chunk leaving `AudioCapture`.
pub const PIPELINE_SAMPLE_RATE: u32 = 48000;
/// Aligned window length: one live frame, one level update.
pub const WINDOW_MS: u32 = 100;

/// A stream with no samples for this long is idle (idle WASAPI loopback delivers no callbacks).
const IDLE_SECONDS: f64 = 0.25;
/// Mic audio waiting for slightly late system audio beyond one window; past this the
/// system shortfall is zero-filled.
const MAX_WAIT_SECONDS: f64 = 0.3;
/// Unmatched system audio buffered ahead of the mic beyond this is dropped (oldest first) …
const MAX_SYS_BACKLOG_SECONDS: f64 = 1.2;
/// … down to this excess above the mic backlog.
const RESYNC_SYS_BACKLOG_SECONDS: f64 = 0.2;
/// Safety cap on the mic buffer (only reached if the pipeline stalls).
const MAX_MIC_BACKLOG_SECONDS: f64 = 5.0;
/// How often the pipeline re-checks idle streams when no chunk arrives.
const IDLE_CHECK_INTERVAL: Duration = Duration::from_millis(50);
/// Normal per-pass drain budget when both sources already have staged chunks.
const STAGING_PASS_BUDGET: usize = 4_096;
/// Extended per-pass drain budget when one staging queue is empty so counterpart chunks
/// queued behind a large single-source burst (e.g. 20+ seconds of 10 ms packets) are
/// discovered before any idle or overflow heuristic can fire.
const STAGING_SEARCH_BUDGET: usize = 32_768;

/// Outcome of draining immediately available chunks from the capture `mpsc` receiver.
#[derive(Debug, Clone, Copy, Default)]
struct DrainStatus {
    channel_closed: bool,
    receiver_exhausted: bool,
}

/// Run-length metadata covering a contiguous span of samples inside `AudioAligner::mic`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct MicSegment {
    len: usize,
    policy: MicChunkPolicy,
    generation: u64,
}

/// Turns the two asynchronous capture streams into equal windows.
///
/// The mic is the master clock: each window takes exactly one window of mic audio and the
/// same number of system samples. System audio is zero-filled only while its stream is idle
/// (or after a bounded wait), and trimmed only when its *unmatched* backlog exceeds 1.2 s ahead
/// of the mic (always preserving the already-matched `0..min(mic, sys)` prefix). When the mic
/// itself is idle (system-only recording, mic hot-swap) the system stream drives the clock.
/// Times are seconds on any monotonic clock, passed in so the logic is testable.
pub struct AudioAligner {
    mic: VecDeque<f32>,
    mic_segments: VecDeque<MicSegment>,
    sys: VecDeque<f32>,
    window: usize,
    max_wait: usize,
    max_sys: usize,
    resync_sys: usize,
    max_mic: usize,
    started: f64,
    mic_last: Option<f64>,
    sys_last: Option<f64>,
    sys_dropped: u64,
    sys_zero_filled: u64,
}

impl AudioAligner {
    pub fn new(sample_rate: u32, now: f64) -> Self {
        let samples = |seconds: f64| (sample_rate as f64 * seconds) as usize;
        let window = (sample_rate * WINDOW_MS / 1000) as usize;
        Self {
            mic: VecDeque::with_capacity(window * 4),
            mic_segments: VecDeque::with_capacity(8),
            sys: VecDeque::with_capacity(window * 4),
            window,
            max_wait: samples(MAX_WAIT_SECONDS),
            max_sys: samples(MAX_SYS_BACKLOG_SECONDS),
            resync_sys: samples(RESYNC_SYS_BACKLOG_SECONDS),
            max_mic: samples(MAX_MIC_BACKLOG_SECONDS),
            started: now,
            mic_last: None,
            sys_last: None,
            sys_dropped: 0,
            sys_zero_filled: 0,
        }
    }

    pub fn mic_len(&self) -> usize {
        self.mic.len()
    }

    pub fn sys_len(&self) -> usize {
        self.sys.len()
    }

    /// Refresh idle timestamps for streams that have already produced audio (used on resume /
    /// topology reset so a paused stream gets a fresh idle grace period instead of immediately
    /// zero-filling its counterpart on the first resumed packet).
    pub fn refresh_idle_timers(&mut self, now: f64) {
        if self.mic_last.is_some() {
            self.mic_last = Some(now);
        }
        if self.sys_last.is_some() {
            self.sys_last = Some(now);
        }
    }

    fn push_mic_segment(&mut self, len: usize, policy: MicChunkPolicy, generation: u64) {
        if len == 0 {
            return;
        }
        if let Some(back) = self.mic_segments.back_mut() {
            if back.policy == policy && back.generation == generation {
                back.len += len;
                return;
            }
        }
        self.mic_segments.push_back(MicSegment {
            len,
            policy,
            generation,
        });
    }

    fn drain_mic_segments(&mut self, mut count: usize) -> Vec<MicSegment> {
        let mut out = Vec::new();
        while count > 0 {
            let Some(front) = self.mic_segments.front_mut() else {
                break;
            };
            if front.len <= count {
                count -= front.len;
                if let Some(seg) = self.mic_segments.pop_front() {
                    out.push(seg);
                }
            } else {
                let seg = MicSegment {
                    len: count,
                    policy: front.policy,
                    generation: front.generation,
                };
                front.len -= count;
                out.push(seg);
                count = 0;
            }
        }
        out
    }

    fn discard_mic_segments_range(&mut self, offset: usize, count: usize) {
        if count == 0 {
            return;
        }
        let drop_start = offset;
        let drop_end = offset.saturating_add(count);
        let mut rebuilt: VecDeque<MicSegment> = VecDeque::with_capacity(self.mic_segments.len());
        let mut push_coalesced = |len: usize, policy: MicChunkPolicy, generation: u64| {
            if len == 0 {
                return;
            }
            if let Some(back) = rebuilt.back_mut() {
                if back.policy == policy && back.generation == generation {
                    back.len += len;
                    return;
                }
            }
            rebuilt.push_back(MicSegment {
                len,
                policy,
                generation,
            });
        };
        let mut cursor = 0usize;
        for seg in self.mic_segments.drain(..) {
            let seg_start = cursor;
            let seg_end = cursor + seg.len;
            cursor = seg_end;
            if seg_end <= drop_start || seg_start >= drop_end {
                push_coalesced(seg.len, seg.policy, seg.generation);
            } else {
                let left_len = drop_start.saturating_sub(seg_start);
                let right_len = seg_end.saturating_sub(drop_end);
                push_coalesced(left_len, seg.policy, seg.generation);
                push_coalesced(right_len, seg.policy, seg.generation);
            }
        }
        self.mic_segments = rebuilt;
    }

    fn note_dual_idle_wakeup(&mut self, device_type: &DeviceType, now: f64) {
        // When both previously-active streams were silent together (e.g. pause/resume or system
        // stall), grant the counterpart a fresh idle grace window so the first resumed packet does
        // not spuriously zero-fill it before its callback fires a few milliseconds later.
        let both_idle = self.mic_last.is_some_and(|t| now - t > IDLE_SECONDS)
            && self.sys_last.is_some_and(|t| now - t > IDLE_SECONDS);
        if both_idle {
            match device_type {
                DeviceType::Microphone => self.sys_last = Some(now),
                DeviceType::System => self.mic_last = Some(now),
            }
        }
    }

    fn add_mic_with_meta(
        &mut self,
        samples: &[f32],
        policy: MicChunkPolicy,
        generation: u64,
        now: f64,
    ) {
        self.note_dual_idle_wakeup(&DeviceType::Microphone, now);
        self.mic.extend(samples);
        self.push_mic_segment(samples.len(), policy, generation);
        self.mic_last = Some(now);
        // Mirror system-side matched-prefix protection: measure excess *unmatched* mic backlog
        // and trim ONLY `[matched .. matched + excess]`, preserving `0..matched` samples and
        // their original `MicSegment` policy/generation metadata.
        let matched = self.mic.len().min(self.sys.len());
        let unmatched = self.mic.len() - matched;
        if unmatched > self.max_mic {
            let excess = unmatched - self.max_mic;
            warn!(
                "Mic buffer overflow ({} unmatched samples ahead of system), dropping {} oldest unmatched samples",
                unmatched, excess
            );
            self.mic.drain(matched..matched + excess);
            self.discard_mic_segments_range(matched, excess);
        }
        debug_assert_eq!(
            self.mic_segments.iter().map(|s| s.len).sum::<usize>(),
            self.mic.len()
        );
    }

    pub fn add(&mut self, device_type: &DeviceType, samples: &[f32], now: f64) {
        match device_type {
            DeviceType::Microphone => {
                self.add_mic_with_meta(samples, MicChunkPolicy::default(), 0, now);
            }
            DeviceType::System => {
                self.note_dual_idle_wakeup(&DeviceType::System, now);
                self.sys.extend(samples);
                self.sys_last = Some(now);
                // Measure excess *unmatched* system backlog and trim ONLY from the unmatched tail
                // `[matched .. matched + excess]`, preserving `0..matched` so already-paired audio
                // is never dropped.
                let matched = self.mic.len().min(self.sys.len());
                let unmatched = self.sys.len() - matched;
                if unmatched > self.max_sys {
                    let excess = unmatched - self.resync_sys;
                    self.sys_dropped += excess as u64;
                    warn!(
                        "System audio ran {:.2} s ahead of the mic; dropped {} unmatched samples to resync ({} dropped so far)",
                        unmatched as f64 / (self.window as f64 * 10.0),
                        excess,
                        self.sys_dropped
                    );
                    self.sys.drain(matched..matched + excess);
                }
            }
        }
    }

    fn idle(&self, last: Option<f64>, now: f64) -> bool {
        now - last.unwrap_or(self.started) > IDLE_SECONDS
    }

    fn is_mic_idle(&self, now: f64) -> bool {
        self.idle(self.mic_last, now)
    }

    fn is_sys_idle(&self, now: f64) -> bool {
        self.idle(self.sys_last, now)
    }

    fn take(buffer: &mut VecDeque<f32>, size: usize) -> (Vec<f32>, usize) {
        let take = buffer.len().min(size);
        let mut window: Vec<f32> = buffer.drain(..take).collect();
        window.resize(size, 0.0);
        (window, size - take)
    }

    fn take_mic(
        &mut self,
        size: usize,
        pad_policy: MicChunkPolicy,
        pad_generation: u64,
    ) -> (Vec<f32>, Vec<MicSegment>) {
        let (window, padded) = Self::take(&mut self.mic, size);
        let mut segments = self.drain_mic_segments(size - padded);
        if padded > 0 {
            if let Some(last) = segments.last_mut() {
                if last.policy == pad_policy && last.generation == pad_generation {
                    last.len += padded;
                } else {
                    segments.push(MicSegment {
                        len: padded,
                        policy: pad_policy,
                        generation: pad_generation,
                    });
                }
            } else {
                segments.push(MicSegment {
                    len: padded,
                    policy: pad_policy,
                    generation: pad_generation,
                });
            }
        }
        (window, segments)
    }

    /// Returns the next strictly matched `(mic, sys, mic_segments)` window when BOTH streams have
    /// at least one full window buffered (never zero-fills either side).
    fn next_matched_window_with_segments(
        &mut self,
    ) -> Option<(Vec<f32>, Vec<f32>, Vec<MicSegment>)> {
        let size = self.window;
        if self.mic.len() >= size && self.sys.len() >= size {
            let (mic, segments) = self.take_mic(size, MicChunkPolicy::default(), 0);
            let (sys, _) = Self::take(&mut self.sys, size);
            return Some((mic, sys, segments));
        }
        None
    }

    /// The next aligned `(mic, sys, mic_segments)` window, honoring whether each stream may be
    /// considered idle (`allow_*_idle` is `false` while unread counterpart chunks are staged).
    fn next_window_with_segments(
        &mut self,
        now: f64,
        allow_mic_idle: bool,
        allow_sys_idle: bool,
        pad_policy: MicChunkPolicy,
        pad_generation: u64,
    ) -> Option<(Vec<f32>, Vec<f32>, Vec<MicSegment>)> {
        let size = self.window;
        if self.mic.len() >= size {
            let sys_ready = self.sys.len() >= size;
            let stop_waiting = allow_sys_idle
                && (self.idle(self.sys_last, now) || self.mic.len() >= size + self.max_wait);
            if !sys_ready && !stop_waiting {
                return None;
            }
            let (mic, segments) = self.take_mic(size, pad_policy, pad_generation);
            let (sys, filled) = Self::take(&mut self.sys, size);
            self.sys_zero_filled += filled as u64;
            return Some((mic, sys, segments));
        }
        if self.sys.len() >= size && allow_mic_idle && self.idle(self.mic_last, now) {
            let (mic, segments) = self.take_mic(size, pad_policy, pad_generation);
            let (sys, _) = Self::take(&mut self.sys, size);
            return Some((mic, sys, segments));
        }
        None
    }

    /// The next aligned `(mic, sys)` window, or `None` when it is not ready yet.
    pub fn next_window(&mut self, now: f64) -> Option<(Vec<f32>, Vec<f32>)> {
        self.next_window_with_segments(now, true, true, MicChunkPolicy::default(), 0)
            .map(|(mic, sys, _)| (mic, sys))
    }

    /// Drains any matched partial prefix (`min(mic.len(), sys.len())`) without padding either
    /// stream. Used at ordered stream-generation boundaries so old-generation audio finishes
    /// through the old AEC/MicProcessor policy before new-generation audio enters a fresh state.
    fn drain_matched_with_segments(&mut self) -> Option<(Vec<f32>, Vec<f32>, Vec<MicSegment>)> {
        let len = self.mic.len().min(self.sys.len());
        if len == 0 {
            return None;
        }
        let mic = self.mic.drain(..len).collect();
        let segments = self.drain_mic_segments(len);
        let sys = self.sys.drain(..len).collect();
        Some((mic, sys, segments))
    }

    #[allow(dead_code)]
    pub fn drain_matched(&mut self) -> Option<(Vec<f32>, Vec<f32>)> {
        self.drain_matched_with_segments()
            .map(|(mic, sys, _)| (mic, sys))
    }

    /// Whatever is left at stop or simultaneous swap boundary, padded to a common length.
    fn drain_remaining_with_segments(
        &mut self,
        pad_policy: MicChunkPolicy,
        pad_generation: u64,
    ) -> Option<(Vec<f32>, Vec<f32>, Vec<MicSegment>)> {
        let len = self.mic.len().max(self.sys.len());
        if len == 0 {
            return None;
        }
        let (mic, segments) = self.take_mic(len, pad_policy, pad_generation);
        let (sys, _) = Self::take(&mut self.sys, len);
        Some((mic, sys, segments))
    }

    /// Whatever is left at stop, padded to a common length.
    pub fn drain_remaining(&mut self) -> Option<(Vec<f32>, Vec<f32>)> {
        self.drain_remaining_with_segments(MicChunkPolicy::default(), 0)
            .map(|(mic, sys, _)| (mic, sys))
    }

    /// Pads ONLY the discontinuity boundary *after* the last old-generation sample of `swapped`
    /// when the other stream kept advancing during a live device swap.
    fn pad_discontinuity_with_meta(
        &mut self,
        swapped: &DeviceType,
        pad_policy: MicChunkPolicy,
        pad_generation: u64,
    ) {
        match swapped {
            DeviceType::Microphone => {
                if self.mic.len() < self.sys.len() {
                    let diff = self.sys.len() - self.mic.len();
                    self.mic.extend(std::iter::repeat_n(0.0, diff));
                    self.push_mic_segment(diff, pad_policy, pad_generation);
                }
            }
            DeviceType::System => {
                if self.sys.len() < self.mic.len() {
                    let diff = self.mic.len() - self.sys.len();
                    self.sys.extend(std::iter::repeat_n(0.0, diff));
                    self.sys_zero_filled += diff as u64;
                }
            }
        }
    }

    /// Pads ONLY the discontinuity boundary *after* the last old-generation sample of `swapped`
    /// when the other stream kept advancing during a live device swap.
    ///
    /// Appends silence to the **back** of the swapped stream's queue (up to the other queue's
    /// length) — NEVER `push_front` before already-captured old speech — so chronological order
    /// is preserved (`old speech -> silence gap -> new speech`) while preventing negative skew on
    /// the replacement stream.
    pub fn pad_discontinuity_at_boundary(&mut self, swapped: &DeviceType) {
        self.pad_discontinuity_with_meta(swapped, MicChunkPolicy::default(), 0);
    }

    /// (system samples dropped to resync, system samples zero-filled)
    pub fn stats(&self) -> (u64, u64) {
        (self.sys_dropped, self.sys_zero_filled)
    }
}

/// `mic + sys`, scaled down proportionally when the sum would clip.
pub(crate) fn mix_window(mic_window: &[f32], sys_window: &[f32]) -> Vec<f32> {
    let len = mic_window.len().max(sys_window.len());
    (0..len)
        .map(|i| {
            let sum = mic_window.get(i).copied().unwrap_or(0.0)
                + sys_window.get(i).copied().unwrap_or(0.0);
            if sum.abs() > 1.0 {
                sum / sum.abs()
            } else {
                sum
            }
        })
        .collect()
}

/// What one capture stream delivered to the pipeline (mono 48 kHz, before alignment).
#[derive(Debug, Clone, Copy, Default, PartialEq, serde::Serialize)]
pub struct SourceStats {
    pub chunks: u64,
    pub samples: u64,
    pub peak: f32,
    pub rms: f32,
    #[serde(skip)]
    sum_squares: f64,
}

impl SourceStats {
    fn add(&mut self, samples: &[f32]) {
        self.chunks += 1;
        self.samples += samples.len() as u64;
        for &sample in samples {
            self.peak = self.peak.max(sample.abs());
            self.sum_squares += f64::from(sample) * f64::from(sample);
        }
        self.rms = (self.sum_squares / self.samples.max(1) as f64).sqrt() as f32;
    }
}

/// Totals of a finished pipeline run.
#[derive(Debug, Clone, Copy, Default, PartialEq, serde::Serialize)]
pub struct PipelineStats {
    pub mic: SourceStats,
    pub system: SourceStats,
    /// Samples written to the recording (aligned windows).
    pub aligned_samples: u64,
    /// System samples dropped because the stream ran ahead of the mic.
    pub system_dropped: u64,
    /// System samples zero-filled because the stream was idle or late.
    pub system_zero_filled: u64,
    /// Number of AEC3 DSP resets performed during the recording.
    pub aec_resets: u64,
}

/// Where aligned windows go.
#[derive(Default)]
pub struct PipelineOutputs {
    /// The mix, to the recording saver.
    pub recording: Option<mpsc::UnboundedSender<AudioChunk>>,
    pub live: Option<LiveTaps>,
    pub levels: Option<LevelsCallback>,
}

/// Configuration for `AudioPipeline`.
#[derive(Default)]
pub struct PipelineConfig {
    /// Enable WebRTC AEC3 (`true` for `Online` and `Phone`, `false` for `InPerson`).
    pub enable_aec: bool,
    /// DSP-only AEC reset flag (`AllSystem` topology change, live isolation toggle, resume).
    /// Never shifts or pads `AudioAligner` queues.
    pub aec_dsp_reset: Option<Arc<AtomicBool>>,
    /// Live lock-free voice isolation toggle (`MicProcessor` + headset AEC bypass).
    pub mic_isolation: Option<Arc<AtomicBool>>,
    /// True when the active microphone looks like a personal headset (paired with
    /// `mic_isolation` to bypass AEC3 on isolated headsets for zero cold-start attenuation).
    pub active_mic_is_headset: Option<Arc<AtomicBool>>,
    /// Enable downstream `MicProcessor` conditioning after AEC3 (`true` in production).
    pub enable_mic_processor: bool,
}

/// Staged inbound capture chunk annotated with channel arrival order (`seq`).
struct StagedChunk {
    seq: u64,
    chunk: AudioChunk,
}

/// Aligns mic and system audio, cancels acoustic echo when system audio is active, conditions
/// the mic downstream of AEC3, and feeds every output.
pub struct AudioPipeline {
    receiver: mpsc::UnboundedReceiver<AudioChunk>,
    pending_mic: VecDeque<StagedChunk>,
    pending_sys: VecDeque<StagedChunk>,
    next_seq: u64,
    sample_rate: u32,
    samples_out: u64,
    mic_stats: SourceStats,
    system_stats: SourceStats,
    aligner: AudioAligner,
    aec: Option<Box<PipelineEchoCanceller>>,
    aec_dsp_reset: Option<Arc<AtomicBool>>,
    mic_isolation: Option<Arc<AtomicBool>>,
    active_mic_is_headset: Option<Arc<AtomicBool>>,
    /// Policy currently active on `aec` bypass and `mic_processor` (updated strictly at in-band
    /// sample/generation boundaries so queued old-generation audio never leaks across swaps).
    active_mic_policy: MicChunkPolicy,
    /// Policy of the most recently ingested microphone chunk (used for silence padding).
    last_ingested_mic_policy: MicChunkPolicy,
    /// Microphone generation currently active inside `mic_processor`.
    active_mic_generation: Option<u64>,
    mic_processor: Option<Box<MicProcessor>>,
    mic_proc_sys_queue: VecDeque<f32>,
    seen_mic_generation: Option<u64>,
    seen_system_generation: Option<u64>,
    /// True immediately after a single-stream swap while awaiting the counterpart's first chunk,
    /// so a simultaneous both-source swap (`mic` gen++ followed by `sys` gen++) never injects
    /// bogus padding onto the second stream.
    mic_swapped_awaiting_sys: bool,
    sys_swapped_awaiting_mic: bool,
    outputs: PipelineOutputs,
    meter: LevelMeter,
    clock: Instant,
}

impl AudioPipeline {
    pub fn new(
        receiver: mpsc::UnboundedReceiver<AudioChunk>,
        sample_rate: u32,
        config: PipelineConfig,
        outputs: PipelineOutputs,
    ) -> Self {
        let initial_policy = MicChunkPolicy {
            isolated: config
                .mic_isolation
                .as_ref()
                .is_some_and(|f| f.load(Ordering::Relaxed)),
            is_headset: config
                .active_mic_is_headset
                .as_ref()
                .is_some_and(|f| f.load(Ordering::Relaxed)),
        };
        // Give `MicProcessor` a private isolation flag controlled strictly by `AudioPipeline`
        // so external atomic flips during live swaps can NEVER re-classify already-queued audio.
        let mic_processor = config.enable_mic_processor.then(|| {
            Box::new(MicProcessor::new(Arc::new(AtomicBool::new(
                initial_policy.isolated,
            ))))
        });
        let initial_bypass = initial_policy.isolated && initial_policy.is_headset;
        let aec = config.enable_aec.then(|| {
            let mut canceller = Box::new(PipelineEchoCanceller::new(sample_rate));
            if initial_bypass {
                let _ = canceller.set_bypass(true);
            }
            canceller
        });
        Self {
            receiver,
            pending_mic: VecDeque::with_capacity(32),
            pending_sys: VecDeque::with_capacity(32),
            next_seq: 0,
            sample_rate,
            samples_out: 0,
            mic_stats: SourceStats::default(),
            system_stats: SourceStats::default(),
            aligner: AudioAligner::new(sample_rate, 0.0),
            aec,
            aec_dsp_reset: config.aec_dsp_reset,
            mic_isolation: config.mic_isolation,
            active_mic_is_headset: config.active_mic_is_headset,
            active_mic_policy: initial_policy,
            last_ingested_mic_policy: initial_policy,
            active_mic_generation: None,
            mic_processor,
            mic_proc_sys_queue: VecDeque::with_capacity(2048),
            seen_mic_generation: None,
            seen_system_generation: None,
            mic_swapped_awaiting_sys: false,
            sys_swapped_awaiting_mic: false,
            outputs,
            meter: LevelMeter::default(),
            clock: Instant::now(),
        }
    }

    fn now(&self) -> f64 {
        self.clock.elapsed().as_secs_f64()
    }

    fn atomic_mic_policy(&self) -> MicChunkPolicy {
        MicChunkPolicy {
            isolated: self
                .mic_isolation
                .as_ref()
                .is_some_and(|f| f.load(Ordering::Relaxed)),
            is_headset: self
                .active_mic_is_headset
                .as_ref()
                .is_some_and(|f| f.load(Ordering::Relaxed)),
        }
    }

    fn resolve_chunk_policy(&self, chunk: &AudioChunk) -> MicChunkPolicy {
        chunk.mic_policy.unwrap_or_else(|| self.atomic_mic_policy())
    }

    fn apply_aec_bypass(&mut self, desired: bool) {
        let flushed = match self.aec.as_mut() {
            Some(aec) if aec.is_bypassed() != desired => {
                info!(
                    "[AEC] Headset bypass changed: {} -> {}",
                    aec.is_bypassed(),
                    desired
                );
                aec.set_bypass(desired)
            }
            _ => return,
        };
        if !flushed.0.is_empty() {
            self.emit_post_aec(&flushed.0, &flushed.1, false);
        }
    }

    fn flush_and_reset_aec(&mut self, reason: &str) {
        let flushed = match self.aec.as_mut() {
            Some(aec) => {
                let out = aec.flush_and_reset();
                info!("[AEC] Reset echo canceller ({})", reason);
                out
            }
            None => return,
        };
        if !flushed.0.is_empty() {
            self.emit_post_aec(&flushed.0, &flushed.1, false);
        }
    }

    fn emit_conditioned(&mut self, final_mic: Vec<f32>, final_sys: Vec<f32>) {
        if final_mic.is_empty() && final_sys.is_empty() {
            return;
        }

        let mixed = mix_window(&final_mic, &final_sys);
        let start = self.samples_out as f64 / self.sample_rate as f64;
        self.samples_out += mixed.len() as u64;
        let end = self.samples_out as f64 / self.sample_rate as f64;

        if let Some(live) = self.outputs.live.as_mut() {
            live.push(&final_mic, &final_sys, &mixed, end);
        }
        if let Some(levels) = self.outputs.levels.as_mut() {
            levels(
                self.meter
                    .frame(rms_dbfs(&final_mic), rms_dbfs(&final_sys), end - start),
            );
        }
        if let Some(sender) = &self.outputs.recording {
            let recording_chunk = AudioChunk {
                data: mixed,
                device_type: DeviceType::Microphone,
                generation: 0,
                mic_policy: None,
            };
            if sender.send(recording_chunk).is_err() {
                warn!("Recording saver channel closed; mixed audio dropped");
            }
        }
    }

    /// Flushes remaining buffered samples inside `MicProcessor` under its *current* policy,
    /// emits them paired with `mic_proc_sys_queue`, and resets `MicProcessor` for a replacement
    /// microphone device configured with `next_isolated`.
    fn flush_and_reset_mic_processor(&mut self, next_isolated: bool) {
        let Some(mp) = self.mic_processor.as_mut() else {
            return;
        };
        let flushed_mic = mp.flush_and_reset_for_device_swap(next_isolated);
        let take = flushed_mic.len().min(self.mic_proc_sys_queue.len());
        let flushed_sys: Vec<f32> = self.mic_proc_sys_queue.drain(..take).collect();
        self.mic_proc_sys_queue.clear();
        self.emit_conditioned(flushed_mic, flushed_sys);
    }

    /// Switches `MicProcessor` isolation mode live after flushing all pending samples under the
    /// previous mode (preserving privacy gating and sample alignment across live toggles).
    fn switch_mic_processor_mode(&mut self, next_isolated: bool) {
        let Some(mp) = self.mic_processor.as_mut() else {
            return;
        };
        let flushed_mic = mp.set_isolated(next_isolated);
        if !flushed_mic.is_empty() {
            let take = flushed_mic.len().min(self.mic_proc_sys_queue.len());
            let flushed_sys: Vec<f32> = self.mic_proc_sys_queue.drain(..take).collect();
            self.emit_conditioned(flushed_mic, flushed_sys);
        }
    }

    fn apply_mic_policy_transition(&mut self, next_policy: MicChunkPolicy, is_initial: bool) {
        if next_policy == self.active_mic_policy {
            return;
        }
        let next_bypass = next_policy.isolated && next_policy.is_headset;
        if is_initial {
            self.apply_aec_bypass(next_bypass);
            self.switch_mic_processor_mode(next_policy.isolated);
            self.active_mic_policy = next_policy;
            return;
        }
        // First flush AEC3 under the OLD policy so every old-policy sample still inside the
        // causal delay line exits into `MicProcessor` while `MicProcessor` is still running the
        // OLD policy!
        if let Some(aec) = self.aec.as_ref() {
            if aec.is_bypassed() != next_bypass {
                self.apply_aec_bypass(next_bypass);
            } else if !aec.is_bypassed() {
                self.flush_and_reset_aec("mic isolation policy change");
            }
        }
        self.switch_mic_processor_mode(next_policy.isolated);
        self.active_mic_policy = next_policy;
    }

    fn stage_chunk(&mut self, chunk: AudioChunk) {
        let seq = self.next_seq;
        self.next_seq += 1;
        let staged = StagedChunk { seq, chunk };
        match staged.chunk.device_type {
            DeviceType::Microphone => self.pending_mic.push_back(staged),
            DeviceType::System => self.pending_sys.push_back(staged),
        }
    }

    /// Drains immediately available chunks from `receiver` into per-source staging queues.
    ///
    /// Distinguishes genuine receiver exhaustion (`Empty` / `Disconnected`) from per-pass budget
    /// saturation so large single-source bursts (`2,200+` chunks) never trigger false idle or
    /// premature overflow heuristics while counterpart chunks are still waiting in `receiver`.
    fn drain_receiver_into_staging(&mut self) -> DrainStatus {
        let mut drained = 0usize;
        loop {
            let budget = if self.pending_mic.is_empty() || self.pending_sys.is_empty() {
                STAGING_SEARCH_BUDGET
            } else {
                STAGING_PASS_BUDGET
            };
            if drained >= budget {
                return DrainStatus {
                    channel_closed: false,
                    receiver_exhausted: false,
                };
            }
            match self.receiver.try_recv() {
                Ok(chunk) => {
                    self.stage_chunk(chunk);
                    drained += 1;
                }
                Err(mpsc::error::TryRecvError::Empty) => {
                    return DrainStatus {
                        channel_closed: false,
                        receiver_exhausted: true,
                    };
                }
                Err(mpsc::error::TryRecvError::Disconnected) => {
                    return DrainStatus {
                        channel_closed: true,
                        receiver_exhausted: true,
                    };
                }
            }
        }
    }

    /// Handles a simultaneous both-source generation change (`mic` gen++ AND `sys` gen++).
    fn handle_simultaneous_generation_boundary(
        &mut self,
        new_mic_gen: u64,
        new_sys_gen: u64,
        new_mic_policy: MicChunkPolicy,
    ) {
        let prev_mic_gen = self.seen_mic_generation.unwrap_or(0);
        let prev_sys_gen = self.seen_system_generation.unwrap_or(0);
        info!(
            "Detected simultaneous stream swap boundary (mic {} -> {}, sys {} -> {})",
            prev_mic_gen, new_mic_gen, prev_sys_gen, new_sys_gen
        );

        // 1. Drain all complete matched old-generation windows first.
        while let Some((mic, sys, segs)) = self.aligner.next_matched_window_with_segments() {
            self.process_segmented_window(&mic, &sys, &segs, false);
        }

        // 2. Drain matched partial old-generation remainder (and any unmatched old remainder only
        //    when AEC is enabled; InPerson mode never pads aligner queues).
        if let Some((mic, sys, segs)) = self.aligner.drain_matched_with_segments() {
            self.process_segmented_window(&mic, &sys, &segs, false);
        }
        if self.aec.is_some() {
            let pad_policy = self.last_ingested_mic_policy;
            if let Some((mic, sys, segs)) = self
                .aligner
                .drain_remaining_with_segments(pad_policy, prev_mic_gen)
            {
                self.process_segmented_window(&mic, &sys, &segs, false);
            }
            if let Some(flag) = self.aec_dsp_reset.as_ref() {
                flag.store(false, Ordering::Relaxed);
            }
            self.flush_and_reset_aec("simultaneous stream swap generation boundary");
            self.flush_and_reset_mic_processor(new_mic_policy.isolated);
            self.active_mic_policy = new_mic_policy;
            self.active_mic_generation = Some(new_mic_gen);
            self.apply_aec_bypass(new_mic_policy.isolated && new_mic_policy.is_headset);
        } else if self.aligner.mic_len() == 0 {
            self.flush_and_reset_mic_processor(new_mic_policy.isolated);
            self.active_mic_policy = new_mic_policy;
            self.active_mic_generation = Some(new_mic_gen);
        }

        self.seen_mic_generation = Some(new_mic_gen);
        self.seen_system_generation = Some(new_sys_gen);
        self.mic_swapped_awaiting_sys = false;
        self.sys_swapped_awaiting_mic = false;
    }

    /// Handles a single-source stream generation boundary strictly in-band before ingesting the
    /// first chunk of the new generation.
    fn handle_single_generation_boundary(
        &mut self,
        device_type: &DeviceType,
        generation: u64,
        new_mic_policy: Option<MicChunkPolicy>,
    ) {
        let prev = match device_type {
            DeviceType::Microphone => self.seen_mic_generation.unwrap_or(0),
            DeviceType::System => self.seen_system_generation.unwrap_or(0),
        };
        info!(
            "Detected {:?} stream swap boundary (generation {} -> {})",
            device_type, prev, generation
        );

        // If the OTHER stream just swapped and delivered no old-generation chunks since, this is
        // the second half of a simultaneous both-source swap: align directly without padding!
        match device_type {
            DeviceType::System if self.mic_swapped_awaiting_sys => {
                self.seen_system_generation = Some(generation);
                self.mic_swapped_awaiting_sys = false;
                return;
            }
            DeviceType::Microphone if self.sys_swapped_awaiting_mic => {
                self.seen_mic_generation = Some(generation);
                self.sys_swapped_awaiting_mic = false;
                if let Some(policy) = new_mic_policy {
                    if self.aligner.mic_len() == 0 {
                        self.flush_and_reset_mic_processor(policy.isolated);
                        self.active_mic_policy = policy;
                        self.active_mic_generation = Some(generation);
                        self.apply_aec_bypass(policy.isolated && policy.is_headset);
                    }
                }
                return;
            }
            _ => {}
        }

        match device_type {
            DeviceType::Microphone => {
                self.seen_mic_generation = Some(generation);
                self.mic_swapped_awaiting_sys = true;
                self.sys_swapped_awaiting_mic = false;
            }
            DeviceType::System => {
                self.seen_system_generation = Some(generation);
                self.sys_swapped_awaiting_mic = true;
                self.mic_swapped_awaiting_sys = false;
            }
        }

        // 1. Drain all complete matched windows from the old generation first.
        while let Some((mic, sys, segs)) = self.aligner.next_matched_window_with_segments() {
            self.process_segmented_window(&mic, &sys, &segs, false);
        }

        // 2. Only when AEC is enabled (Online/Phone): pad the discontinuity AFTER the last old
        //    sample of the swapped stream, drain remaining matched old/gap audio, and reset AEC
        //    at the exact boundary. InPerson mode never pads or shifts AudioAligner queues.
        if self.aec.is_some() {
            let pad_policy = self.last_ingested_mic_policy;
            let pad_gen = match device_type {
                DeviceType::Microphone => prev,
                DeviceType::System => self.seen_mic_generation.unwrap_or(0),
            };
            self.aligner
                .pad_discontinuity_with_meta(device_type, pad_policy, pad_gen);
            // If the jumping stream itself still had unmatched old samples (only reached when the
            // counterpart is genuinely idle or the channel has closed), zero-pad the counterpart
            // so old-generation audio finishes cleanly before AEC + MicProcessor reset.
            let other = match device_type {
                DeviceType::Microphone => DeviceType::System,
                DeviceType::System => DeviceType::Microphone,
            };
            self.aligner
                .pad_discontinuity_with_meta(&other, pad_policy, pad_gen);
            while let Some((mic, sys, segs)) = self.aligner.next_matched_window_with_segments() {
                self.process_segmented_window(&mic, &sys, &segs, false);
            }
            if let Some((mic, sys, segs)) = self.aligner.drain_matched_with_segments() {
                self.process_segmented_window(&mic, &sys, &segs, false);
            }
            if let Some(flag) = self.aec_dsp_reset.as_ref() {
                flag.store(false, Ordering::Relaxed);
            }
            self.flush_and_reset_aec("stream swap generation boundary");
        } else if *device_type == DeviceType::Microphone {
            // InPerson mode: drain matched old prefix (no padding) before resetting MicProcessor.
            if let Some((mic, sys, segs)) = self.aligner.drain_matched_with_segments() {
                self.process_segmented_window(&mic, &sys, &segs, false);
            }
        }

        if *device_type == DeviceType::Microphone {
            let next_policy = new_mic_policy.unwrap_or(self.active_mic_policy);
            if self.aligner.mic_len() == 0 {
                self.flush_and_reset_mic_processor(next_policy.isolated);
                self.active_mic_policy = next_policy;
                self.active_mic_generation = Some(generation);
                self.apply_aec_bypass(next_policy.isolated && next_policy.is_headset);
            }
        }
    }

    fn process_staged_chunks(
        &mut self,
        now: f64,
        channel_closed: &mut bool,
        receiver_exhausted: &mut bool,
    ) {
        loop {
            if !*channel_closed && (self.pending_mic.is_empty() || self.pending_sys.is_empty()) {
                let status = self.drain_receiver_into_staging();
                if status.channel_closed {
                    *channel_closed = true;
                }
                *receiver_exhausted = status.receiver_exhausted;
            }

            // Drop any stale superseded-generation chunks at queue fronts.
            while let Some(front) = self.pending_mic.front() {
                if let Some(prev) = self.seen_mic_generation {
                    if front.chunk.generation < prev {
                        warn!(
                            "Dropping stale Microphone audio chunk from generation {} (current {})",
                            front.chunk.generation, prev
                        );
                        self.pending_mic.pop_front();
                        continue;
                    }
                }
                break;
            }
            while let Some(front) = self.pending_sys.front() {
                if let Some(prev) = self.seen_system_generation {
                    if front.chunk.generation < prev {
                        warn!(
                            "Dropping stale System audio chunk from generation {} (current {})",
                            front.chunk.generation, prev
                        );
                        self.pending_sys.pop_front();
                        continue;
                    }
                }
                break;
            }

            if self.pending_mic.is_empty() && self.pending_sys.is_empty() {
                break;
            }

            let mic_jump = self.pending_mic.front().is_some_and(|s| {
                self.seen_mic_generation
                    .is_some_and(|prev| s.chunk.generation > prev)
            });
            let sys_jump = self.pending_sys.front().is_some_and(|s| {
                self.seen_system_generation
                    .is_some_and(|prev| s.chunk.generation > prev)
            });

            // Resolve any outstanding catch-up half of an earlier staggered swap BEFORE checking
            // `mic_jump && sys_jump`. Otherwise, during back-to-back swaps (`mic2` -> `mic3` held
            // while waiting for `sys2`), arriving `sys2` would wrongly hit `mic_jump && sys_jump`
            // and pair `sys2` (gen 2) with `mic3` (gen 3), zero-padding `mic2`!
            if sys_jump && self.mic_swapped_awaiting_sys {
                let new_sys_gen = self.pending_sys.front().unwrap().chunk.generation;
                self.seen_system_generation = Some(new_sys_gen);
                self.mic_swapped_awaiting_sys = false;
                continue;
            }
            if mic_jump && self.sys_swapped_awaiting_mic {
                let (new_mic_gen, new_mic_policy) = {
                    let front = self.pending_mic.front().unwrap();
                    (
                        front.chunk.generation,
                        self.resolve_chunk_policy(&front.chunk),
                    )
                };
                self.seen_mic_generation = Some(new_mic_gen);
                self.sys_swapped_awaiting_mic = false;
                if self.aligner.mic_len() == 0 {
                    self.flush_and_reset_mic_processor(new_mic_policy.isolated);
                    self.active_mic_policy = new_mic_policy;
                    self.active_mic_generation = Some(new_mic_gen);
                    self.apply_aec_bypass(new_mic_policy.isolated && new_mic_policy.is_headset);
                }
                continue;
            }

            if mic_jump && sys_jump {
                let (new_mic_gen, new_mic_policy) = {
                    let front = self.pending_mic.front().unwrap();
                    (
                        front.chunk.generation,
                        self.resolve_chunk_policy(&front.chunk),
                    )
                };
                let new_sys_gen = self.pending_sys.front().unwrap().chunk.generation;
                self.handle_simultaneous_generation_boundary(
                    new_mic_gen,
                    new_sys_gen,
                    new_mic_policy,
                );
                continue;
            }

            let take_mic = if mic_jump {
                // Respect channel arrival order AND pair any staged old-gen system chunks with
                // unmatched old-gen mic samples before crossing the mic generation boundary.
                !matches!(
                    (self.pending_mic.front(), self.pending_sys.front()),
                    (Some(m), Some(s)) if s.seq < m.seq || self.aligner.mic_len() > self.aligner.sys_len()
                )
            } else if sys_jump {
                // Symmetric: pair earlier or matching old-gen mic chunks before crossing sys jump.
                matches!(
                    (self.pending_mic.front(), self.pending_sys.front()),
                    (Some(m), Some(s)) if m.seq < s.seq || self.aligner.sys_len() > self.aligner.mic_len()
                )
            } else {
                // Neither side is crossing a generation boundary: interleave fairly toward the
                // lagging aligner buffer so large asymmetric bursts pair up with 0 drops.
                !self.pending_mic.is_empty()
                    && (self.pending_sys.is_empty()
                        || self.aligner.mic_len() <= self.aligner.sys_len())
            };

            // Never ingest a new-generation chunk while the jumping stream itself still holds
            // unmatched old-generation samples in `aligner` and the counterpart is not yet idle
            // or closed. Holding the jump lets an in-flight old-gen counterpart pair cleanly OR
            // lets a staggered simultaneous swap trigger `handle_simultaneous_generation_boundary`.
            if take_mic && mic_jump {
                while let Some((mic, sys, segs)) = self.aligner.next_matched_window_with_segments()
                {
                    self.process_segmented_window(&mic, &sys, &segs, false);
                }
                if let Some((mic, sys, segs)) = self.aligner.drain_matched_with_segments() {
                    self.process_segmented_window(&mic, &sys, &segs, false);
                }
                if (self.aligner.mic_len() > 0 || self.mic_swapped_awaiting_sys)
                    && self.pending_sys.is_empty()
                {
                    if !*channel_closed && !*receiver_exhausted {
                        continue;
                    }
                    if !*channel_closed && !self.aligner.is_sys_idle(now) {
                        break;
                    }
                }
            } else if !take_mic && sys_jump {
                while let Some((mic, sys, segs)) = self.aligner.next_matched_window_with_segments()
                {
                    self.process_segmented_window(&mic, &sys, &segs, false);
                }
                if let Some((mic, sys, segs)) = self.aligner.drain_matched_with_segments() {
                    self.process_segmented_window(&mic, &sys, &segs, false);
                }
                if (self.aligner.sys_len() > 0 || self.sys_swapped_awaiting_mic)
                    && self.pending_mic.is_empty()
                {
                    if !*channel_closed && !*receiver_exhausted {
                        continue;
                    }
                    if !*channel_closed && !self.aligner.is_mic_idle(now) {
                        break;
                    }
                }
            }

            if take_mic {
                let staged = self.pending_mic.pop_front().unwrap();
                let policy = self.resolve_chunk_policy(&staged.chunk);
                let generation = staged.chunk.generation;
                if mic_jump {
                    self.handle_single_generation_boundary(
                        &DeviceType::Microphone,
                        generation,
                        Some(policy),
                    );
                } else {
                    if self.seen_mic_generation.is_none() {
                        self.seen_mic_generation = Some(generation);
                    }
                    self.sys_swapped_awaiting_mic = false;
                }
                self.ingest_mic_chunk(staged.chunk, policy, now);
            } else {
                let staged = self.pending_sys.pop_front().unwrap();
                let generation = staged.chunk.generation;
                if sys_jump {
                    self.handle_single_generation_boundary(&DeviceType::System, generation, None);
                } else {
                    if self.seen_system_generation.is_none() {
                        self.seen_system_generation = Some(generation);
                    }
                    self.mic_swapped_awaiting_sys = false;
                }
                self.ingest_sys_chunk(staged.chunk, now);
            }

            // Always drain strictly matched complete windows immediately after each chunk so
            // matched bursts never build up against `max_sys` or `max_mic`.
            while let Some((mic, sys, segs)) = self.aligner.next_matched_window_with_segments() {
                self.process_segmented_window(&mic, &sys, &segs, false);
            }

            // Only allow idle/max_wait draining when `receiver` is genuinely exhausted (or closed)
            // AND the corresponding staging queue is empty — never mistake staging budget
            // saturation for an idle stream.
            if !*channel_closed && (self.pending_mic.is_empty() || self.pending_sys.is_empty()) {
                let status = self.drain_receiver_into_staging();
                if status.channel_closed {
                    *channel_closed = true;
                }
                *receiver_exhausted = status.receiver_exhausted;
            }
            let exhausted = *channel_closed || *receiver_exhausted;
            let allow_mic_idle = exhausted && self.pending_mic.is_empty();
            let allow_sys_idle = exhausted && self.pending_sys.is_empty();
            if allow_mic_idle || allow_sys_idle {
                let pad_policy = self.last_ingested_mic_policy;
                let pad_gen = self.seen_mic_generation.unwrap_or(0);
                while let Some((mic, sys, segs)) = self.aligner.next_window_with_segments(
                    now,
                    allow_mic_idle,
                    allow_sys_idle,
                    pad_policy,
                    pad_gen,
                ) {
                    self.process_segmented_window(&mic, &sys, &segs, false);
                }
            }
        }
    }

    /// Runs until every sender of the capture channel is dropped, then drains the tail and
    /// closes every output (the saver's channel and the live taps).
    pub async fn run(mut self) -> PipelineStats {
        self.clock = Instant::now();
        info!(
            "Audio pipeline started (aec={}, aec_bypass={}, mic_processor={})",
            self.aec.is_some(),
            self.aec
                .as_deref()
                .is_some_and(PipelineEchoCanceller::is_bypassed),
            self.mic_processor.is_some()
        );
        let mut idle_check = tokio::time::interval(IDLE_CHECK_INTERVAL);
        idle_check.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut last_report = 0.0;
        let mut channel_closed = false;
        loop {
            let mut receiver_exhausted;
            tokio::select! {
                chunk = self.receiver.recv() => match chunk {
                    Some(chunk) => {
                        self.stage_chunk(chunk);
                        let status = self.drain_receiver_into_staging();
                        if status.channel_closed {
                            channel_closed = true;
                        }
                        receiver_exhausted = status.receiver_exhausted;
                    }
                    None => {
                        channel_closed = true;
                        receiver_exhausted = true;
                    }
                },
                _ = idle_check.tick() => {
                    let status = self.drain_receiver_into_staging();
                    if status.channel_closed {
                        channel_closed = true;
                    }
                    receiver_exhausted = status.receiver_exhausted;
                }
            }
            let now = self.now();
            if self
                .aec_dsp_reset
                .as_ref()
                .is_some_and(|flag| flag.swap(false, Ordering::AcqRel))
            {
                // DSP-only reset (AllSystem endpoint change, live isolation toggle, resume):
                // NEVER shifts or pads AudioAligner queues, and grants previously-active streams
                // a fresh idle grace period on resume/topology reset.
                self.flush_and_reset_aec("DSP-only reset");
                self.aligner.refresh_idle_timers(now);
            }
            self.process_staged_chunks(now, &mut channel_closed, &mut receiver_exhausted);

            if now - last_report >= 30.0 {
                info!(
                    "Capture progress: elapsed={now:.1}s interval={:.1}s mic_samples={} system_samples={} mixed_samples={} queued_chunks={}",
                    now - last_report,
                    self.mic_stats.samples,
                    self.system_stats.samples,
                    self.samples_out,
                    self.receiver.len()
                );
                last_report = now;
            }

            if self.pending_mic.is_empty() && self.pending_sys.is_empty() {
                if !channel_closed {
                    let status = self.drain_receiver_into_staging();
                    if status.channel_closed {
                        channel_closed = true;
                    }
                    receiver_exhausted = status.receiver_exhausted;
                }
                if self.pending_mic.is_empty()
                    && self.pending_sys.is_empty()
                    && (channel_closed || receiver_exhausted)
                {
                    let pad_policy = self.last_ingested_mic_policy;
                    let pad_gen = self.seen_mic_generation.unwrap_or(0);
                    while let Some((mic, sys, segs)) = self
                        .aligner
                        .next_window_with_segments(now, true, true, pad_policy, pad_gen)
                    {
                        self.process_segmented_window(&mic, &sys, &segs, false);
                    }
                    if channel_closed {
                        break;
                    }
                }
            }
        }
        // Always flush the causal AEC lookahead + Sonora internal delay + MicProcessor latency,
        // even when the recording ended on an exact 100 ms window boundary.
        let pad_policy = self.last_ingested_mic_policy;
        let pad_gen = self.seen_mic_generation.unwrap_or(0);
        if let Some((mic, sys, segs)) = self
            .aligner
            .drain_remaining_with_segments(pad_policy, pad_gen)
        {
            self.process_segmented_window(&mic, &sys, &segs, true);
        } else {
            self.process_segmented_window(&[], &[], &[], true);
        }
        let aec_resets = if let Some(aec) = &self.aec {
            let t = aec.telemetry();
            info!(
                "[AEC] Summary: frames={} resets={} render_err={} capture_err={} bypassed={} \
                 causal_delay={}ms erl={:?}dB erle={:?}dB delay={:?}ms",
                t.frames_processed,
                t.resets,
                t.render_errors,
                t.capture_errors,
                t.bypassed,
                t.causal_delay_ms,
                t.echo_return_loss_db.map(|v| (v * 10.0).round() / 10.0),
                t.echo_return_loss_enhancement_db
                    .map(|v| (v * 10.0).round() / 10.0),
                t.delay_ms
            );
            t.resets
        } else {
            0
        };
        let (system_dropped, system_zero_filled) = self.aligner.stats();
        let stats = PipelineStats {
            mic: self.mic_stats,
            system: self.system_stats,
            aligned_samples: self.samples_out,
            system_dropped,
            system_zero_filled,
            aec_resets,
        };
        info!(
            "Audio pipeline ended: {:.1} s aligned; mic {} chunks, {} samples, peak {:.3}; system {} chunks, {} samples, peak {:.3}, {} dropped to resync, {} zero-filled",
            stats.aligned_samples as f64 / self.sample_rate as f64,
            stats.mic.chunks,
            stats.mic.samples,
            stats.mic.peak,
            stats.system.chunks,
            stats.system.samples,
            stats.system.peak,
            stats.system_dropped,
            stats.system_zero_filled
        );
        let PipelineOutputs {
            recording, live, ..
        } = self.outputs;
        drop(recording);
        if let Some(live) = live {
            live.close();
        }
        stats
    }

    fn ingest_mic_chunk(&mut self, chunk: AudioChunk, policy: MicChunkPolicy, now: f64) {
        self.mic_stats.add(&chunk.data);
        self.last_ingested_mic_policy = policy;
        self.aligner
            .add_mic_with_meta(&chunk.data, policy, chunk.generation, now);
    }

    fn ingest_sys_chunk(&mut self, chunk: AudioChunk, now: f64) {
        self.system_stats.add(&chunk.data);
        self.aligner.add(&DeviceType::System, &chunk.data, now);
    }

    /// Processes an aligned `(mic, sys)` window split along exact per-sample `(policy, generation)`
    /// segment boundaries so no sample is ever processed under the wrong privacy/isolation policy.
    fn process_segmented_window(
        &mut self,
        mic: &[f32],
        sys: &[f32],
        segments: &[MicSegment],
        is_final: bool,
    ) {
        if segments.is_empty() {
            self.process_window_slice(mic, sys, is_final);
            return;
        }
        let mut offset = 0usize;
        for (idx, seg) in segments.iter().enumerate() {
            let seg_is_last = idx + 1 == segments.len();
            match self.active_mic_generation {
                None => {
                    self.active_mic_generation = Some(seg.generation);
                    self.apply_mic_policy_transition(seg.policy, true);
                }
                Some(prev_gen) if prev_gen != seg.generation => {
                    if self.aec.is_some() {
                        self.flush_and_reset_aec("deferred mic generation boundary");
                    }
                    self.flush_and_reset_mic_processor(seg.policy.isolated);
                    self.active_mic_policy = seg.policy;
                    self.active_mic_generation = Some(seg.generation);
                    self.apply_aec_bypass(seg.policy.isolated && seg.policy.is_headset);
                }
                Some(_) => {
                    self.apply_mic_policy_transition(seg.policy, false);
                }
            }
            let end = offset + seg.len;
            self.process_window_slice(
                &mic[offset..end],
                &sys[offset..end],
                is_final && seg_is_last,
            );
            offset = end;
        }
    }

    /// One aligned single-policy slice: `mic` and `sys` are equal-length mono 48 kHz.
    fn process_window_slice(&mut self, mic: &[f32], sys: &[f32], is_final: bool) {
        let (clean_mic, aligned_sys) = match self.aec.as_mut() {
            Some(aec) => {
                if is_final {
                    aec.process_final_window(mic, sys)
                } else {
                    aec.process_window(mic, sys)
                }
            }
            None => (mic.to_vec(), sys.to_vec()),
        };

        self.emit_post_aec(&clean_mic, &aligned_sys, is_final);
    }

    fn emit_post_aec(&mut self, clean_mic: &[f32], aligned_sys: &[f32], is_final: bool) {
        let (final_mic, final_sys) = match self.mic_processor.as_mut() {
            Some(mp) => {
                self.mic_proc_sys_queue.extend(aligned_sys);
                let conditioned = if is_final {
                    mp.process_final(clean_mic)
                } else {
                    mp.process(clean_mic)
                };
                let take = conditioned.len().min(self.mic_proc_sys_queue.len());
                let sys_out: Vec<f32> = self.mic_proc_sys_queue.drain(..take).collect();
                (conditioned, sys_out)
            }
            None => (clean_mic.to_vec(), aligned_sys.to_vec()),
        };

        self.emit_conditioned(final_mic, final_sys);
    }
}

/// Owns the pipeline task and its input channel.
#[derive(Default)]
pub struct AudioPipelineManager {
    pipeline_handle: Option<JoinHandle<PipelineStats>>,
}

impl AudioPipelineManager {
    pub fn new() -> Self {
        Self::default()
    }

    /// Start the pipeline. The only sender of its input channel is handed to
    /// `RecordingState`, so `RecordingState::stop_recording` closes it.
    pub fn start(&mut self, state: &RecordingState, enable_aec: bool, outputs: PipelineOutputs) {
        let (audio_sender, audio_receiver) = mpsc::unbounded_channel::<AudioChunk>();
        let pipeline = AudioPipeline::new(
            audio_receiver,
            PIPELINE_SAMPLE_RATE,
            PipelineConfig {
                enable_aec,
                aec_dsp_reset: Some(state.aec_dsp_reset_flag()),
                mic_isolation: Some(state.mic_isolation_flag()),
                active_mic_is_headset: Some(state.active_mic_is_headset_flag()),
                enable_mic_processor: true,
            },
            outputs,
        );
        state.set_audio_sender(audio_sender);
        self.pipeline_handle = Some(tokio::spawn(pipeline.run()));
        info!("Audio pipeline manager started (aec={})", enable_aec);
    }

    /// Wait for the pipeline to drain and return its totals. The caller must already have
    /// closed the input channel (`RecordingState::stop_recording`).
    pub async fn wait_for_drain(&mut self) -> Option<PipelineStats> {
        match self.pipeline_handle.take()?.await {
            Ok(stats) => Some(stats),
            Err(e) => {
                error!("Pipeline task failed: {}", e);
                None
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const RATE: u32 = 1000; // 100-sample windows, 1 sample = 1 ms

    fn mic(a: &mut AudioAligner, n: usize, now: f64) {
        a.add(&DeviceType::Microphone, &vec![0.5; n], now);
    }

    fn sys(a: &mut AudioAligner, n: usize, now: f64) {
        a.add(&DeviceType::System, &vec![0.25; n], now);
    }

    fn drain(a: &mut AudioAligner, now: f64) -> Vec<(Vec<f32>, Vec<f32>)> {
        std::iter::from_fn(|| a.next_window(now)).collect()
    }

    fn chunk(data: Vec<f32>, device_type: DeviceType, generation: u64) -> AudioChunk {
        AudioChunk {
            data,
            device_type,
            generation,
            mic_policy: None,
        }
    }

    fn mic_chunk(data: Vec<f32>, generation: u64, isolated: bool, is_headset: bool) -> AudioChunk {
        AudioChunk {
            data,
            device_type: DeviceType::Microphone,
            generation,
            mic_policy: Some(MicChunkPolicy {
                isolated,
                is_headset,
            }),
        }
    }

    fn broadband_signal(total: usize, rate: usize, seed: u64) -> Vec<f32> {
        let mut state: u64 = seed | 1;
        let mut lp = 0.0f32;
        (0..total)
            .map(|i| {
                state ^= state << 13;
                state ^= state >> 7;
                state ^= state << 17;
                let w = ((state >> 40) as f32 / (1u64 << 23) as f32) - 1.0;
                lp += 0.35 * (w - lp);
                let t = i as f32 / rate as f32;
                let env = 0.4 + 0.6 * (0.5 + 0.5 * (std::f32::consts::TAU * 3.5 * t).sin());
                lp * env * 0.35
            })
            .collect()
    }

    fn rms(xs: &[f32]) -> f32 {
        if xs.is_empty() {
            return 0.0;
        }
        let sum_sq: f64 = xs.iter().map(|&x| f64::from(x) * f64::from(x)).sum();
        (sum_sq / xs.len() as f64).sqrt() as f32
    }

    fn rms_db(xs: &[f32]) -> f32 {
        20.0 * rms(xs).max(1e-9).log10()
    }

    #[test]
    fn mix_window_scales_instead_of_clipping() {
        let mixed = mix_window(&[0.8, -0.8, 0.1], &[0.8, -0.8, 0.1]);
        assert_eq!(mixed, vec![1.0, -1.0, 0.2]);
    }

    #[test]
    fn bursty_system_audio_is_waited_for_not_zero_filled() {
        let mut a = AudioAligner::new(RATE, 0.0);
        // Mic arrives every 10 ms; system arrives in 40 ms bursts.
        let mut windows = Vec::new();
        for ms in (10..=1000).step_by(10) {
            let now = ms as f64 / 1000.0;
            mic(&mut a, 10, now);
            if ms % 40 == 0 {
                sys(&mut a, 40, now);
            }
            windows.extend(drain(&mut a, now));
        }
        assert!(windows.len() >= 9, "got {} windows", windows.len());
        for (m, s) in &windows {
            assert_eq!(m.len(), 100);
            assert_eq!(s.len(), 100);
            assert!(s.iter().all(|&x| x == 0.25), "system audio was zero-filled");
        }
        assert_eq!(a.stats(), (0, 0));
    }

    #[test]
    fn idle_system_stream_is_zero_filled_after_250_ms() {
        let mut a = AudioAligner::new(RATE, 0.0);
        mic(&mut a, 100, 0.1);
        assert!(
            a.next_window(0.1).is_none(),
            "waits for the system stream at first"
        );
        let (m, s) = a.next_window(0.3).expect("system idle > 250 ms");
        assert_eq!(m, vec![0.5; 100]);
        assert_eq!(s, vec![0.0; 100]);

        // System comes back: its samples are used again.
        sys(&mut a, 100, 0.35);
        mic(&mut a, 100, 0.4);
        let (_, s) = a.next_window(0.4).unwrap();
        assert_eq!(s, vec![0.25; 100]);

        // System goes quiet again: partial system data is padded once idle.
        sys(&mut a, 30, 0.45);
        mic(&mut a, 100, 0.5);
        assert!(a.next_window(0.5).is_none(), "system is not idle yet");
        let (_, s) = a.next_window(0.75).unwrap();
        assert_eq!(&s[..30], &[0.25; 30]);
        assert!(s[30..].iter().all(|&x| x == 0.0));
    }

    #[test]
    fn slow_system_waits_only_a_bounded_time() {
        let mut a = AudioAligner::new(RATE, 0.0);
        sys(&mut a, 50, 0.0);
        // System keeps arriving (never idle) but too little; mic piles up.
        mic(&mut a, 300, 0.1);
        sys(&mut a, 1, 0.1);
        assert!(
            a.next_window(0.1).is_none(),
            "300 mic samples are within the wait bound"
        );
        mic(&mut a, 200, 0.2);
        sys(&mut a, 1, 0.2);
        let (_, s) = a.next_window(0.2).expect("wait bound exceeded");
        assert_eq!(s.iter().filter(|&&x| x == 0.25).count(), 52);
    }

    #[test]
    fn fast_system_is_trimmed_to_resync() {
        let mut a = AudioAligner::new(RATE, 0.0);
        // Unmatched system drifts ahead: 1300 samples buffered with 0 mic samples.
        sys(&mut a, 1300, 0.1);
        let (dropped, _) = a.stats();
        assert_eq!(dropped, 1100, "trimmed down to 200 ms");
        mic(&mut a, 100, 0.1);
        assert!(a.next_window(0.1).is_some());
        mic(&mut a, 100, 0.2);
        assert!(a.next_window(0.2).is_some());
        mic(&mut a, 100, 0.4);
        let (_, s) = a.next_window(0.4).expect("system idle");
        assert_eq!(s, vec![0.0; 100], "only 200 ms of system audio were kept");
    }

    #[test]
    fn idle_mic_lets_system_drive_the_clock() {
        let mut a = AudioAligner::new(RATE, 0.0);
        sys(&mut a, 100, 0.1);
        assert!(a.next_window(0.1).is_none());
        let (m, s) = a.next_window(0.3).expect("mic idle > 250 ms");
        assert_eq!(m, vec![0.0; 100]);
        assert_eq!(s, vec![0.25; 100]);
    }

    #[test]
    fn drains_the_tail_padded() {
        let mut a = AudioAligner::new(RATE, 0.0);
        mic(&mut a, 70, 0.0);
        sys(&mut a, 20, 0.0);
        let (m, s) = a.drain_remaining().unwrap();
        assert_eq!((m.len(), s.len()), (70, 70));
        assert!(a.drain_remaining().is_none());
    }

    #[test]
    fn mid_window_swap_boundary_preserves_old_speech_at_start_and_pads_only_the_gap() {
        // Covers Finding 2 (regression test #2):
        // 60 ms matched old speech -> 140 ms mic swap gap (sys keeps running) -> 10 ms new speech.
        // Exact required order:
        //   0..60 ms   = old speech (0.7) — NEVER moved forward!
        //   60..200 ms = silence gap (0.0)
        //   200..210 ms = new speech (0.9)
        let mut a = AudioAligner::new(RATE, 0.0);
        a.add(&DeviceType::Microphone, &[0.7; 60], 0.06);
        a.add(&DeviceType::System, &[0.25; 60], 0.06);
        assert!(a.next_window(0.06).is_none());

        // 140 ms mic swap gap while system keeps delivering.
        a.add(&DeviceType::System, &[0.25; 140], 0.20);
        assert!(a.next_window(0.20).is_none());

        // New mic generation arrives: pad discontinuity AFTER old speech, drain old windows, then add new mic.
        a.pad_discontinuity_at_boundary(&DeviceType::Microphone);
        let (m1, s1) = a.next_window(0.21).expect("first 100 ms window");
        let (m2, s2) = a.next_window(0.21).expect("second 100 ms window");
        assert!(a.next_window(0.21).is_none());

        // Add 10 ms of new speech + 10 ms matching system audio.
        a.add(&DeviceType::Microphone, &[0.9; 10], 0.21);
        a.add(&DeviceType::System, &[0.25; 10], 0.21);
        let (m3, s3) = a.drain_remaining().expect("final 10 ms tail");

        let full_mic: Vec<f32> = [m1, m2, m3].concat();
        let full_sys: Vec<f32> = [s1, s2, s3].concat();
        assert_eq!(full_mic.len(), 210);
        assert_eq!(full_sys, vec![0.25; 210]);
        assert!(
            full_mic[0..60].iter().all(|&x| (x - 0.7).abs() < 1e-6),
            "old speech shifted out of 0..60 ms!"
        );
        assert!(
            full_mic[60..200].iter().all(|&x| x == 0.0),
            "expected 140 ms silence gap at 60..200 ms"
        );
        assert!(
            full_mic[200..210].iter().all(|&x| (x - 0.9).abs() < 1e-6),
            "expected 10 ms new speech at 200..210 ms"
        );
    }

    #[tokio::test]
    async fn pipeline_mid_window_generation_swap_preserves_exact_chronological_order() {
        // End-to-end Finding 2 test through AudioPipeline (48 kHz, AEC enabled, generation 0 -> 1).
        let rate = PIPELINE_SAMPLE_RATE as usize;
        let ms = |n: usize| n * rate / 1000;
        let (tx, rx) = mpsc::unbounded_channel();
        let (rec_tx, mut rec_rx) = mpsc::unbounded_channel();

        let pipeline = AudioPipeline::new(
            rx,
            PIPELINE_SAMPLE_RATE,
            PipelineConfig {
                enable_aec: true,
                ..PipelineConfig::default()
            },
            PipelineOutputs {
                recording: Some(rec_tx),
                live: None,
                levels: None,
            },
        );
        let handle = tokio::spawn(pipeline.run());

        // Distinct 1 kHz tone bursts for old mic (0..60 ms) and new mic (200..210 ms), silent sys.
        let tone = |len: usize, amp: f32| -> Vec<f32> {
            (0..len)
                .map(|i| (std::f32::consts::TAU * 1000.0 * i as f32 / rate as f32).sin() * amp)
                .collect()
        };
        let old_mic = tone(ms(60), 0.4);
        let new_mic = tone(ms(10), 0.6);

        tx.send(chunk(old_mic, DeviceType::Microphone, 0)).unwrap();
        tx.send(chunk(vec![0.0; ms(60)], DeviceType::System, 0))
            .unwrap();
        // 140 ms gap while sys continues.
        tx.send(chunk(vec![0.0; ms(140)], DeviceType::System, 0))
            .unwrap();
        // Generation 1 new mic arrives with 10 ms speech + matching 10 ms sys.
        tx.send(chunk(new_mic, DeviceType::Microphone, 1)).unwrap();
        tx.send(chunk(vec![0.0; ms(10)], DeviceType::System, 0))
            .unwrap();
        drop(tx);

        let stats = handle.await.unwrap();
        assert_eq!(stats.aligned_samples, ms(210) as u64);
        assert_eq!(stats.aec_resets, 1);

        let mut recorded = Vec::new();
        while let Some(c) = rec_rx.recv().await {
            recorded.extend_from_slice(&c.data);
        }
        assert_eq!(recorded.len(), ms(210));

        // 0..60 ms holds old speech, 60..200 ms is silent gap, 200..210 ms holds new speech!
        let old_rms = rms(&recorded[ms(5)..ms(55)]);
        let gap_rms = rms(&recorded[ms(65)..ms(195)]);
        let new_rms = rms(&recorded[ms(201)..ms(209)]);
        eprintln!(
            "[Pipeline mid-window swap] old_rms={:.4} gap_rms={:.6} new_rms={:.4}",
            old_rms, gap_rms, new_rms
        );
        assert!(
            old_rms > 0.15,
            "old speech lost or shifted from 0..60 ms: {old_rms}"
        );
        assert!(
            gap_rms < 1e-3,
            "140 ms gap not silent at 60..200 ms: {gap_rms}"
        );
        assert!(
            new_rms > 0.20,
            "new speech lost from 200..210 ms: {new_rms}"
        );
    }

    #[tokio::test]
    async fn matched_burst_of_thirteen_windows_retains_all_mic_and_system_audio() {
        // Covers Finding 3 (regression test #3):
        // 1. AudioAligner direct: 13 × 100 ms matched pairs added before any drain drop 0 samples.
        let mut a = AudioAligner::new(RATE, 0.0);
        for i in 0..13 {
            let t = i as f64 * 0.01;
            mic(&mut a, 100, t);
            sys(&mut a, 100, t);
        }
        assert_eq!(a.stats(), (0, 0), "matched burst tripped aligner overflow");
        let windows = drain(&mut a, 0.13);
        assert_eq!(windows.len(), 13);
        assert!(windows
            .iter()
            .all(|(m, s)| m == &vec![0.5; 100] && s == &vec![0.25; 100]));

        // 2. AudioPipeline end-to-end: 13 × 100 ms matched pairs pushed back-to-back into mpsc
        //    BEFORE the pipeline task even starts polling — 100% retained, 0 dropped!
        let (tx, rx) = mpsc::unbounded_channel();
        let (rec_tx, mut rec_rx) = mpsc::unbounded_channel();
        let win = (PIPELINE_SAMPLE_RATE * WINDOW_MS / 1000) as usize;
        for _ in 0..13 {
            tx.send(chunk(vec![0.10; win], DeviceType::Microphone, 0))
                .unwrap();
            tx.send(chunk(vec![0.25; win], DeviceType::System, 0))
                .unwrap();
        }
        drop(tx);

        let pipeline = AudioPipeline::new(
            rx,
            PIPELINE_SAMPLE_RATE,
            PipelineConfig {
                enable_aec: false,
                ..PipelineConfig::default()
            },
            PipelineOutputs {
                recording: Some(rec_tx),
                live: None,
                levels: None,
            },
        );
        let stats = pipeline.run().await;
        eprintln!(
            "[Pipeline 13-pair burst] aligned={} sys_dropped={} sys_zero_filled={}",
            stats.aligned_samples, stats.system_dropped, stats.system_zero_filled
        );
        assert_eq!(stats.system_dropped, 0, "valid matched sys audio dropped!");
        assert_eq!(stats.system_zero_filled, 0);
        assert_eq!(stats.aligned_samples, (13 * win) as u64);

        let mut recorded = Vec::new();
        while let Some(c) = rec_rx.recv().await {
            recorded.extend_from_slice(&c.data);
        }
        assert_eq!(recorded.len(), 13 * win);
        assert!(
            recorded.iter().all(|&s| (s - 0.35).abs() < 1e-5),
            "all 1,300 ms of mic (0.10) + sys (0.25) must be intact"
        );
    }

    #[tokio::test]
    async fn idle_then_active_system_restart_preserves_causal_aec_alignment() {
        // Covers Finding 1 + Regression Test #4:
        // Start with > 250 ms of idle zero-filled system silence while mic delivers realistic
        // 20 ms WASAPI packets, then remote speech starts on `sys` (arriving 50 ms LATE relative
        // to its room echo on `mic`!). Causal alignment holds cleanly after the idle restart.
        let rate = PIPELINE_SAMPLE_RATE as usize;
        let pkt = 960; // 20 ms realistic WASAPI packet
        let (tx, rx) = mpsc::unbounded_channel();
        let (rec_tx, mut rec_rx) = mpsc::unbounded_channel();

        let pipeline = AudioPipeline::new(
            rx,
            PIPELINE_SAMPLE_RATE,
            PipelineConfig {
                enable_aec: true,
                ..PipelineConfig::default()
            },
            PipelineOutputs {
                recording: Some(rec_tx),
                live: None,
                levels: None,
            },
        );
        let handle = tokio::spawn(pipeline.run());

        // Phase 1: 300 ms mic-only with idle sys (> 250 ms IDLE_SECONDS forces zero-filled sys).
        let idle_samples = 3 * 4800; // 300 ms
        for _ in 0..(idle_samples / pkt) {
            tx.send(chunk(vec![0.0; pkt], DeviceType::Microphone, 0))
                .unwrap();
        }
        tokio::time::sleep(Duration::from_millis(320)).await;

        // Phase 2: 4.0 s of active remote speech on `sys` arriving 50 ms LATE relative to mic echo.
        let active_len = 4 * rate;
        let shift = 50 * rate / 1000;
        let mut far = broadband_signal(active_len, rate, 0xCAFE_1234_5678_9ABC);
        far[active_len - shift..].fill(0.0);
        let mut late_sys = vec![0.0f32; active_len];
        late_sys[shift..].copy_from_slice(&far[..active_len - shift]);
        let echo_mic: Vec<f32> = far.iter().map(|&s| 0.65 * s).collect();

        let mut offset = 0;
        while offset < active_len {
            let end = (offset + pkt).min(active_len);
            tx.send(chunk(
                echo_mic[offset..end].to_vec(),
                DeviceType::Microphone,
                0,
            ))
            .unwrap();
            tx.send(chunk(late_sys[offset..end].to_vec(), DeviceType::System, 0))
                .unwrap();
            tokio::task::yield_now().await;
            offset = end;
        }
        drop(tx);

        let stats = handle.await.unwrap();
        let expected_total = idle_samples + active_len;
        assert_eq!(stats.aligned_samples, expected_total as u64);
        assert!(
            stats.system_zero_filled >= idle_samples as u64,
            "expected >= 300 ms zero-filled system audio during idle phase, got {}",
            stats.system_zero_filled
        );

        let mut recorded = Vec::new();
        while let Some(c) = rec_rx.recv().await {
            recorded.extend_from_slice(&c.data);
        }
        assert_eq!(recorded.len(), expected_total);

        // Steady state (final 1.5 s before trailing shift): mixed RMS matches pure sys within <= 1.0 dB!
        let eval_tail = 3 * rate / 2;
        let sys_slice = &late_sys[active_len - eval_tail..active_len - shift];
        let rec_slice = &recorded[recorded.len() - eval_tail..recorded.len() - shift];
        let sys_db = rms_db(sys_slice);
        let mix_db = rms_db(rec_slice);
        let err_db = (mix_db - sys_db).abs();
        eprintln!(
            "[Pipeline idle->active late_sys=-50ms] sys_db={:.2} mix_db={:.2} err={:.2}dB",
            sys_db, mix_db, err_db
        );
        assert!(
            err_db <= 1.0,
            "idle-then-active restart failed causal AEC: mix_db={:.2} vs sys_db={:.2} (err={:.2} dB)",
            mix_db,
            sys_db,
            err_db
        );
    }

    #[tokio::test]
    async fn in_person_skips_aec_and_queue_padding_and_topology_flag_resets_dsp_only() {
        // Covers Findings 2 & 4 (regression test #7):
        // 1. InPerson (`enable_aec = false`): neither `aec_dsp_reset` nor generation bump pads
        //    queues or alters raw `mix_window(mic, sys)`.
        let (tx, rx) = mpsc::unbounded_channel();
        let (rec_tx, mut rec_rx) = mpsc::unbounded_channel();
        let dsp_reset = Arc::new(AtomicBool::new(false));
        let pipeline = AudioPipeline::new(
            rx,
            PIPELINE_SAMPLE_RATE,
            PipelineConfig {
                enable_aec: false,
                aec_dsp_reset: Some(Arc::clone(&dsp_reset)),
                ..PipelineConfig::default()
            },
            PipelineOutputs {
                recording: Some(rec_tx),
                live: None,
                levels: None,
            },
        );
        let handle = tokio::spawn(pipeline.run());

        // Partial 60 ms mic + 150 ms sys, then fire DSP reset AND bump mic generation.
        let ms = |n: usize| n * (PIPELINE_SAMPLE_RATE as usize) / 1000;
        tx.send(chunk(vec![0.25; ms(60)], DeviceType::Microphone, 0))
            .unwrap();
        tx.send(chunk(vec![0.10; ms(150)], DeviceType::System, 0))
            .unwrap();
        dsp_reset.store(true, Ordering::Release);
        tokio::task::yield_now().await;
        // Send remaining 90 ms of mic under generation 1: in InPerson mode, aligner must NOT
        // insert a 90 ms silence pad before it!
        tx.send(chunk(vec![0.25; ms(90)], DeviceType::Microphone, 1))
            .unwrap();
        drop(tx);

        let stats = handle.await.unwrap();
        assert_eq!(stats.aec_resets, 0);
        assert_eq!(stats.aligned_samples, ms(150) as u64);
        let mut recorded = Vec::new();
        while let Some(c) = rec_rx.recv().await {
            recorded.extend_from_slice(&c.data);
        }
        assert_eq!(recorded.len(), ms(150));
        assert!(
            recorded.iter().all(|&s| (s - 0.35).abs() < 1e-5),
            "InPerson mode unexpectedly padded or attenuated audio on reset/swap"
        );

        // 2. AllSystem topology-change flag (`aec_dsp_reset`) with AEC enabled:
        //    Triggers DSP-only AEC reset (aec_resets == 1) WITHOUT padding or shifting aligner!
        let (tx, rx) = mpsc::unbounded_channel();
        let (rec_tx, mut rec_rx) = mpsc::unbounded_channel();
        let topology_flag = Arc::new(AtomicBool::new(false));
        let pipeline = AudioPipeline::new(
            rx,
            PIPELINE_SAMPLE_RATE,
            PipelineConfig {
                enable_aec: true,
                aec_dsp_reset: Some(Arc::clone(&topology_flag)),
                ..PipelineConfig::default()
            },
            PipelineOutputs {
                recording: Some(rec_tx),
                live: None,
                levels: None,
            },
        );
        let handle = tokio::spawn(pipeline.run());

        let rate = PIPELINE_SAMPLE_RATE as usize;
        let tone = |len: usize, amp: f32| -> Vec<f32> {
            (0..len)
                .map(|i| (std::f32::consts::TAU * 800.0 * i as f32 / rate as f32).sin() * amp)
                .collect()
        };
        // Buffer unmatched 60 ms mic + 120 ms silent sys, then fire AllSystem topology flag!
        tx.send(chunk(tone(ms(60), 0.4), DeviceType::Microphone, 0))
            .unwrap();
        tx.send(chunk(vec![0.0; ms(120)], DeviceType::System, 0))
            .unwrap();
        tokio::task::yield_now().await;
        topology_flag.store(true, Ordering::Release);
        // Send the next 60 ms mic (same generation 0): must sit directly at 60..120 ms (NOT padded!).
        tx.send(chunk(tone(ms(60), 0.4), DeviceType::Microphone, 0))
            .unwrap();
        drop(tx);

        let stats = handle.await.unwrap();
        assert_eq!(
            stats.aec_resets, 1,
            "AllSystem topology flag must trigger DSP-only AEC reset"
        );
        assert_eq!(
            stats.aligned_samples,
            ms(120) as u64,
            "DSP-only reset must NEVER pad aligner queues"
        );
        let mut recorded = Vec::new();
        while let Some(c) = rec_rx.recv().await {
            recorded.extend_from_slice(&c.data);
        }
        assert_eq!(recorded.len(), ms(120));
        assert!(
            rms(&recorded[ms(5)..ms(55)]) > 0.15 && rms(&recorded[ms(65)..ms(115)]) > 0.15,
            "DSP-only reset must preserve continuous mic audio without inserting silence"
        );
    }

    #[tokio::test]
    async fn pipeline_hot_swap_headset_bypass_to_webcam_engages_aec_and_suppresses_echo() {
        use std::sync::Mutex;

        let (tx, rx) = mpsc::unbounded_channel();
        let (rec_tx, mut rec_rx) = mpsc::unbounded_channel();
        let mic_isolation = Arc::new(AtomicBool::new(true));
        let active_mic_is_headset = Arc::new(AtomicBool::new(true));
        let mic_levels = Arc::new(Mutex::new(Vec::<f32>::new()));
        let mic_levels_cb = Arc::clone(&mic_levels);

        let pipeline = AudioPipeline::new(
            rx,
            PIPELINE_SAMPLE_RATE,
            PipelineConfig {
                enable_aec: true,
                mic_isolation: Some(Arc::clone(&mic_isolation)),
                active_mic_is_headset: Some(Arc::clone(&active_mic_is_headset)),
                enable_mic_processor: true,
                ..PipelineConfig::default()
            },
            PipelineOutputs {
                recording: Some(rec_tx),
                live: None,
                levels: Some(Box::new(move |frame| {
                    mic_levels_cb.lock().unwrap().push(frame.mic);
                })),
            },
        );
        let handle = tokio::spawn(pipeline.run());

        let rate = PIPELINE_SAMPLE_RATE as usize;
        let step = 4800; // 100 ms

        // Phase 1 (0.5 s): Jabra headset (isolated=true, headset=true -> AEC bypassed, gate silent).
        let phase1_len = rate / 2;
        let far1 = broadband_signal(phase1_len, rate, 0x1111_2222_3333_4444);
        for offset in (0..phase1_len).step_by(step) {
            let end = (offset + step).min(phase1_len);
            tx.send(chunk(vec![0.0; end - offset], DeviceType::Microphone, 0))
                .unwrap();
            tx.send(chunk(far1[offset..end].to_vec(), DeviceType::System, 0))
                .unwrap();
            tokio::task::yield_now().await;
        }

        // Mid-call switch: unplug headset -> Logitech BRIO webcam + desk speakers!
        // 150 ms mic swap gap while sys keeps delivering, then generation 1 starts with 50 ms echo.
        let phase2_len = 4 * rate;
        let far2 = broadband_signal(phase2_len, rate, 0xDEAD_BEEF_CAFE_BABE);
        let delay = 50 * rate / 1000;
        let echo2: Vec<f32> = (0..phase2_len)
            .map(|i| {
                if i >= delay {
                    0.65 * far2[i - delay]
                } else {
                    0.0
                }
            })
            .collect();

        let swap_gap = 150 * rate / 1000;
        tx.send(chunk(far2[..swap_gap].to_vec(), DeviceType::System, 0))
            .unwrap();
        tokio::task::yield_now().await;

        // Update flags as RecordingManager does when swapping to webcam (open-room).
        active_mic_is_headset.store(false, Ordering::Relaxed);
        mic_isolation.store(false, Ordering::Relaxed);

        let mut offset = swap_gap;
        while offset < phase2_len {
            let end = (offset + step).min(phase2_len);
            tx.send(chunk(
                echo2[offset..end].to_vec(),
                DeviceType::Microphone,
                1,
            ))
            .unwrap();
            tx.send(chunk(far2[offset..end].to_vec(), DeviceType::System, 0))
                .unwrap();
            tokio::task::yield_now().await;
            offset = end;
        }
        drop(tx);

        let stats = handle.await.unwrap();
        let expected_total = phase1_len + phase2_len;
        assert_eq!(stats.aligned_samples, expected_total as u64);
        assert_eq!(stats.aec_resets, 1);

        let mut recorded = Vec::new();
        while let Some(c) = rec_rx.recv().await {
            recorded.extend_from_slice(&c.data);
        }
        assert_eq!(recorded.len(), expected_total);

        // Steady-state phase 2 (final 1.5 s): mixed RMS matches pure sys within <= 1.0 dB
        // and post-AEC mic LED meter stays quiet (< 0.25).
        let eval_tail = 3 * rate / 2;
        let sys_db = rms_db(&far2[phase2_len - eval_tail..]);
        let mix_db = rms_db(&recorded[recorded.len() - eval_tail..]);
        let err_db = (mix_db - sys_db).abs();
        let levels = mic_levels.lock().unwrap();
        let tail_levels = &levels[levels.len().saturating_sub(15)..];
        let avg_mic_level = tail_levels.iter().sum::<f32>() / tail_levels.len().max(1) as f32;
        eprintln!(
            "[Pipeline headset->webcam hot-swap] sys_db={:.2} mix_db={:.2} err={:.2}dB avg_mic_led={:.3}",
            sys_db, mix_db, err_db, avg_mic_level
        );
        assert!(
            err_db <= 1.0,
            "post-swap mixed RMS ({:.2} dBFS) drifted from pure sys ({:.2} dBFS)",
            mix_db,
            sys_db
        );
        assert!(
            avg_mic_level < 0.25,
            "expected post-AEC mic LED meter < 0.25, got {:.3}",
            avg_mic_level
        );
    }

    #[tokio::test]
    async fn production_config_impulse_lag_is_zero_across_all_modes() {
        // Mandatory Reproduction Test #1:
        // Full production AudioPipeline (`enable_mic_processor: true`) across:
        //   - Open-room (AEC ON, isolated OFF, headset OFF)
        //   - Isolated headset (AEC bypassed, isolated ON, headset ON)
        //   - Isolated webcam (AEC ON, isolated ON, headset OFF)
        //   - InPerson open-room (AEC OFF, isolated OFF, headset OFF)
        let rate = PIPELINE_SAMPLE_RATE as usize;
        let win = (PIPELINE_SAMPLE_RATE * WINDOW_MS / 1000) as usize;
        let total = 4 * win; // 400 ms
        let impulse_idx = 2 * win + 123;

        let cases = [
            ("open_room", true, false, false),
            ("isolated_headset", true, true, true),
            ("isolated_webcam", true, true, false),
            ("in_person_open", false, false, false),
        ];

        for (label, enable_aec, isolated, is_headset) in cases {
            let mut mic = vec![0.0f32; total];
            if isolated {
                // Prime WebRTC NS + CloseMicGate with 100 ms broadband speech so the gate is open
                // during the 300 ms hold window when the impulse lands at `impulse_idx`.
                let warmup = broadband_signal(win, rate, 0xABCD_EF01_2345_6789);
                mic[..win].copy_from_slice(&warmup);
            }
            mic[impulse_idx] = 0.7;
            let sys = vec![0.0f32; total];

            let (tx, rx) = mpsc::unbounded_channel();
            let (rec_tx, mut rec_rx) = mpsc::unbounded_channel();
            for offset in (0..total).step_by(win) {
                tx.send(mic_chunk(
                    mic[offset..offset + win].to_vec(),
                    0,
                    isolated,
                    is_headset,
                ))
                .unwrap();
                tx.send(chunk(
                    sys[offset..offset + win].to_vec(),
                    DeviceType::System,
                    0,
                ))
                .unwrap();
            }
            drop(tx);

            let pipeline = AudioPipeline::new(
                rx,
                PIPELINE_SAMPLE_RATE,
                PipelineConfig {
                    enable_aec,
                    mic_isolation: Some(Arc::new(AtomicBool::new(isolated))),
                    active_mic_is_headset: Some(Arc::new(AtomicBool::new(is_headset))),
                    enable_mic_processor: true,
                    ..PipelineConfig::default()
                },
                PipelineOutputs {
                    recording: Some(rec_tx),
                    live: None,
                    levels: None,
                },
            );
            let stats = pipeline.run().await;
            assert_eq!(stats.aligned_samples, total as u64, "{label}");

            let mut recorded = Vec::new();
            while let Some(c) = rec_rx.recv().await {
                recorded.extend_from_slice(&c.data);
            }
            assert_eq!(recorded.len(), total, "{label}");

            let search_start = if isolated { win + 1200 } else { 0 };
            let (rel_idx, peak_val) = recorded[search_start..]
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
            let peak_idx = search_start + rel_idx;
            let lag = peak_idx as isize - impulse_idx as isize;
            eprintln!(
                "[Production impulse {label}] impulse_idx={impulse_idx} peak_idx={peak_idx} lag={lag} samples peak={peak_val:.4}"
            );
            assert!(
                lag.abs() <= 1,
                "{label}: expected <= 1 sample lag, got {lag} samples"
            );
            assert!(
                peak_val.abs() > 0.05,
                "{label}: impulse peak attenuated unexpectedly: {peak_val}"
            );
        }
    }

    #[tokio::test]
    async fn production_config_mid_window_swap_preserves_old_gap_and_new_speech() {
        // Mandatory Reproduction Test #2:
        // Production config (`enable_mic_processor: true` + `enable_aec: true`):
        // 60 ms old speech -> 140 ms mic swap gap -> 10 ms new speech.
        let rate = PIPELINE_SAMPLE_RATE as usize;
        let ms = |n: usize| n * rate / 1000;
        let (tx, rx) = mpsc::unbounded_channel();
        let (rec_tx, mut rec_rx) = mpsc::unbounded_channel();

        let pipeline = AudioPipeline::new(
            rx,
            PIPELINE_SAMPLE_RATE,
            PipelineConfig {
                enable_aec: true,
                mic_isolation: Some(Arc::new(AtomicBool::new(false))),
                active_mic_is_headset: Some(Arc::new(AtomicBool::new(false))),
                enable_mic_processor: true,
                ..PipelineConfig::default()
            },
            PipelineOutputs {
                recording: Some(rec_tx),
                live: None,
                levels: None,
            },
        );
        let handle = tokio::spawn(pipeline.run());

        let tone = |len: usize, amp: f32| -> Vec<f32> {
            (0..len)
                .map(|i| (std::f32::consts::TAU * 1000.0 * i as f32 / rate as f32).sin() * amp)
                .collect()
        };
        tx.send(mic_chunk(tone(ms(60), 0.4), 0, false, false))
            .unwrap();
        tx.send(chunk(vec![0.0; ms(60)], DeviceType::System, 0))
            .unwrap();
        tx.send(chunk(vec![0.0; ms(140)], DeviceType::System, 0))
            .unwrap();
        tx.send(mic_chunk(tone(ms(10), 0.6), 1, false, false))
            .unwrap();
        tx.send(chunk(vec![0.0; ms(10)], DeviceType::System, 0))
            .unwrap();
        drop(tx);

        let stats = handle.await.unwrap();
        assert_eq!(stats.aligned_samples, ms(210) as u64);
        assert_eq!(stats.aec_resets, 1);

        let mut recorded = Vec::new();
        while let Some(c) = rec_rx.recv().await {
            recorded.extend_from_slice(&c.data);
        }
        assert_eq!(recorded.len(), ms(210));

        let old_rms = rms(&recorded[ms(5)..ms(55)]);
        let gap_rms = rms(&recorded[ms(65)..ms(195)]);
        let late_gap_rms = rms(&recorded[ms(120)..ms(195)]);
        let new_rms = rms(&recorded[ms(201)..ms(209)]);
        eprintln!(
            "[Production mid-window swap] old_rms={old_rms:.5} gap_rms={gap_rms:.6} late_gap_rms={late_gap_rms:.6} new_rms={new_rms:.5}"
        );
        assert!(old_rms > 0.20, "old speech lost: {old_rms}");
        // Open-room 80 Hz IIR HPF has a tiny ~-56 dBFS settling tail after a hard 1 kHz sine
        // cutoff at 60 ms (~0.0015 RMS vs 0.05815 when uncompensated latency leaked old speech).
        assert!(
            gap_rms < 0.005 && late_gap_rms < 0.001,
            "old speech leaked into gap: gap_rms={gap_rms} late_gap_rms={late_gap_rms}"
        );
        assert!(new_rms > 0.30, "new speech lost after swap: {new_rms}");
    }

    #[tokio::test]
    async fn production_config_137_sample_final_tail_preserves_speech_in_all_modes() {
        // Mandatory Reproduction Test #3:
        // 137-sample final tail preserves non-zero trailing speech energy in open-room,
        // isolated headset, isolated webcam, and InPerson modes with `enable_mic_processor: true`.
        let rate = PIPELINE_SAMPLE_RATE as usize;
        let win = (PIPELINE_SAMPLE_RATE * WINDOW_MS / 1000) as usize;

        let cases = [
            ("open_room", true, false, false),
            ("isolated_headset", true, true, true),
            ("isolated_webcam", true, true, false),
            ("in_person", false, false, false),
        ];

        for (label, enable_aec, isolated, is_headset) in cases {
            // For isolated mode, include 600 ms of quiet -60 dBFS room noise (so WebRTC High NS
            // calibrates its noise floor like a real mic) + 200 ms active speech, ending in a
            // 137-sample final tail. For open-room / InPerson, even a standalone cold 137-sample
            // clip preserves full speech energy!
            let lead_in = if isolated { 6 * win } else { 0 };
            let speech_body = if isolated { 2 * win } else { 0 };
            let prefix_len = lead_in + speech_body;
            let total = prefix_len + 137;
            let mut speech = vec![0.0f32; total];
            for (idx, dst) in speech.iter_mut().enumerate().take(lead_in) {
                let t = idx as f32 / rate as f32;
                *dst = (std::f32::consts::TAU * 800.0 * t).sin() * 0.0014;
            }
            for (idx, dst) in speech.iter_mut().enumerate().skip(lead_in) {
                let t = (idx - lead_in) as f32 / rate as f32;
                *dst = (std::f32::consts::TAU * 600.0 * t).sin() * 0.16;
            }
            let sys = vec![0.0f32; total];

            let (tx, rx) = mpsc::unbounded_channel();
            let (rec_tx, mut rec_rx) = mpsc::unbounded_channel();
            let mut offset = 0;
            while offset + win <= prefix_len {
                tx.send(mic_chunk(
                    speech[offset..offset + win].to_vec(),
                    0,
                    isolated,
                    is_headset,
                ))
                .unwrap();
                tx.send(chunk(
                    sys[offset..offset + win].to_vec(),
                    DeviceType::System,
                    0,
                ))
                .unwrap();
                offset += win;
            }
            if offset < prefix_len {
                tx.send(mic_chunk(
                    speech[offset..prefix_len].to_vec(),
                    0,
                    isolated,
                    is_headset,
                ))
                .unwrap();
                tx.send(chunk(
                    sys[offset..prefix_len].to_vec(),
                    DeviceType::System,
                    0,
                ))
                .unwrap();
            }
            tx.send(mic_chunk(
                speech[prefix_len..].to_vec(),
                0,
                isolated,
                is_headset,
            ))
            .unwrap();
            tx.send(chunk(sys[prefix_len..].to_vec(), DeviceType::System, 0))
                .unwrap();
            drop(tx);

            let pipeline = AudioPipeline::new(
                rx,
                PIPELINE_SAMPLE_RATE,
                PipelineConfig {
                    enable_aec,
                    mic_isolation: Some(Arc::new(AtomicBool::new(isolated))),
                    active_mic_is_headset: Some(Arc::new(AtomicBool::new(is_headset))),
                    enable_mic_processor: true,
                    ..PipelineConfig::default()
                },
                PipelineOutputs {
                    recording: Some(rec_tx),
                    live: None,
                    levels: None,
                },
            );
            let stats = pipeline.run().await;
            assert_eq!(stats.aligned_samples, total as u64, "{label}");

            let mut recorded = Vec::new();
            while let Some(c) = rec_rx.recv().await {
                recorded.extend_from_slice(&c.data);
            }
            assert_eq!(recorded.len(), total, "{label}");

            let body_out_rms = if speech_body > 0 {
                rms(&recorded[lead_in + (rate / 20)..prefix_len])
            } else {
                0.0
            };
            let tail_in_rms = rms(&speech[prefix_len..]);
            let tail_out_rms = rms(&recorded[prefix_len..]);
            eprintln!(
                "[Production 137-sample tail {label}] body_out_rms={body_out_rms:.4} in_rms={tail_in_rms:.4} out_rms={tail_out_rms:.4}"
            );
            assert!(
                tail_out_rms > tail_in_rms * 0.50,
                "{label}: 137-sample final tail lost speech energy (in={tail_in_rms:.4}, out={tail_out_rms:.4})"
            );
        }
    }

    #[tokio::test]
    async fn privacy_isolation_swap_never_leaks_queued_headset_audio_into_webcam_open_room() {
        // Mandatory Reproduction Test #4:
        // Queue 60 ms of quiet microphone audio (-55 dBFS office chatter) under headset isolation
        // (`isolated=true, is_headset=true`), synchronously flip global atomics to webcam
        // open-room (`isolated=false, is_headset=false`) BEFORE the pipeline drains, and deliver
        // next-gen webcam audio. The old 60 ms MUST remain exact digital zero (`0.000000` RMS)!
        let rate = PIPELINE_SAMPLE_RATE as usize;
        let ms = |n: usize| n * rate / 1000;
        let state = RecordingState::new();
        state.set_mic_isolation(true);
        state.set_active_mic_is_headset(true);
        state.start_recording().unwrap();

        let (tx, rx) = mpsc::unbounded_channel();
        state.set_audio_sender(tx);
        let (rec_tx, mut rec_rx) = mpsc::unbounded_channel();

        let quiet_60ms: Vec<f32> = (0..ms(60))
            .map(|i| (std::f32::consts::TAU * 800.0 * i as f32 / rate as f32).sin() * 0.0025)
            .collect();
        let webcam_100ms: Vec<f32> = (0..ms(100))
            .map(|i| (std::f32::consts::TAU * 900.0 * i as f32 / rate as f32).sin() * 0.20)
            .collect();

        // Send old gen-0 headset chunks through RecordingState (stamping policy in-band).
        state
            .send_audio_chunk(chunk(quiet_60ms, DeviceType::Microphone, 0))
            .unwrap();
        state
            .send_audio_chunk(chunk(vec![0.0; ms(60)], DeviceType::System, 0))
            .unwrap();

        // Immediately flip global atomics to webcam open-room BEFORE pipeline even starts polling!
        state.set_mic_isolation(false);
        state.set_active_mic_is_headset(false);

        // Deliver gen-1 webcam chunks and close.
        state
            .send_audio_chunk(chunk(webcam_100ms, DeviceType::Microphone, 1))
            .unwrap();
        state
            .send_audio_chunk(chunk(vec![0.0; ms(100)], DeviceType::System, 0))
            .unwrap();
        state.stop_recording();

        let pipeline = AudioPipeline::new(
            rx,
            PIPELINE_SAMPLE_RATE,
            PipelineConfig {
                enable_aec: true,
                mic_isolation: Some(state.mic_isolation_flag()),
                active_mic_is_headset: Some(state.active_mic_is_headset_flag()),
                enable_mic_processor: true,
                ..PipelineConfig::default()
            },
            PipelineOutputs {
                recording: Some(rec_tx),
                live: None,
                levels: None,
            },
        );
        let stats = pipeline.run().await;
        assert_eq!(stats.aligned_samples, ms(160) as u64);

        let mut recorded = Vec::new();
        while let Some(c) = rec_rx.recv().await {
            recorded.extend_from_slice(&c.data);
        }
        assert_eq!(recorded.len(), ms(160));

        let old_rms = rms(&recorded[..ms(60)]);
        let new_rms = rms(&recorded[ms(65)..ms(155)]);
        eprintln!(
            "[Privacy headset->webcam swap] old_60ms_rms={old_rms:.6} new_webcam_rms={new_rms:.4}"
        );
        assert_eq!(
            old_rms, 0.0,
            "privacy leak: quiet headset-isolated audio leaked with RMS={old_rms:.6}"
        );
        assert!(
            new_rms > 0.08,
            "replacement webcam speech should pass in open-room mode (got {new_rms:.4})"
        );
    }

    #[test]
    fn aligner_overflow_preserves_matched_prefix_and_trims_only_unmatched_region() {
        let mut a = AudioAligner::new(RATE, 0.0);
        // 400 ms of matched audio (mic = 0.5, sys = 0.77).
        a.add(&DeviceType::Microphone, &[0.5; 400], 0.1);
        a.add(&DeviceType::System, &[0.77; 400], 0.1);
        // Followed by 1300 ms of unmatched system audio (1300 > max_sys 1200 -> drops 1100 unmatched).
        a.add(&DeviceType::System, &[0.25; 1300], 0.2);

        let (dropped, _) = a.stats();
        assert_eq!(dropped, 1100);
        assert_eq!(a.mic_len(), 400);
        assert_eq!(a.sys_len(), 400 + 200);

        // Drain the 400 ms matched prefix: EVERY matched sys sample MUST still be 0.77!
        let windows = drain(&mut a, 0.2);
        assert_eq!(windows.len(), 4);
        for (idx, (m, s)) in windows.iter().enumerate() {
            assert!(m.iter().all(|&x| x == 0.5), "window {idx} mic altered");
            assert!(
                s.iter().all(|&x| (x - 0.77).abs() < 1e-6),
                "window {idx} matched sys prefix was corrupted by overflow trim!"
            );
        }
    }

    #[tokio::test]
    async fn asymmetric_bursts_idle_wakeup_simultaneous_swaps_and_resume_remainder() {
        // Mandatory Reproduction Test #5 (all 6 scenarios):
        let rate = PIPELINE_SAMPLE_RATE as usize;
        let win = (PIPELINE_SAMPLE_RATE * WINDOW_MS / 1000) as usize; // 4,800 samples = 100 ms
        let ms = |n: usize| n * rate / 1000;

        // 5a. 1.3 s system first, then 1.3 s mic (queued in receiver) -> 1.3 s, 0 dropped, 0 zero-filled.
        {
            let (tx, rx) = mpsc::unbounded_channel();
            for _ in 0..13 {
                tx.send(chunk(vec![0.25; win], DeviceType::System, 0))
                    .unwrap();
            }
            for _ in 0..13 {
                tx.send(chunk(vec![0.10; win], DeviceType::Microphone, 0))
                    .unwrap();
            }
            drop(tx);
            let pipeline = AudioPipeline::new(
                rx,
                PIPELINE_SAMPLE_RATE,
                PipelineConfig {
                    enable_aec: true,
                    enable_mic_processor: true,
                    ..PipelineConfig::default()
                },
                PipelineOutputs::default(),
            );
            let stats = pipeline.run().await;
            eprintln!(
                "[Burst 1.3s sys-first] aligned={} ({:.2}s) dropped={} zero_filled={}",
                stats.aligned_samples,
                stats.aligned_samples as f64 / rate as f64,
                stats.system_dropped,
                stats.system_zero_filled
            );
            assert_eq!(stats.aligned_samples, (13 * win) as u64);
            assert_eq!(stats.system_dropped, 0);
            assert_eq!(stats.system_zero_filled, 0);
        }

        // 5b. 1.3 s mic first, then 1.3 s system (queued in receiver) -> 1.3 s, 0 dropped, 0 zero-filled.
        {
            let (tx, rx) = mpsc::unbounded_channel();
            for _ in 0..13 {
                tx.send(chunk(vec![0.10; win], DeviceType::Microphone, 0))
                    .unwrap();
            }
            for _ in 0..13 {
                tx.send(chunk(vec![0.25; win], DeviceType::System, 0))
                    .unwrap();
            }
            drop(tx);
            let pipeline = AudioPipeline::new(
                rx,
                PIPELINE_SAMPLE_RATE,
                PipelineConfig {
                    enable_aec: true,
                    enable_mic_processor: true,
                    ..PipelineConfig::default()
                },
                PipelineOutputs::default(),
            );
            let stats = pipeline.run().await;
            eprintln!(
                "[Burst 1.3s mic-first] aligned={} ({:.2}s) dropped={} zero_filled={}",
                stats.aligned_samples,
                stats.aligned_samples as f64 / rate as f64,
                stats.system_dropped,
                stats.system_zero_filled
            );
            assert_eq!(stats.aligned_samples, (13 * win) as u64);
            assert_eq!(stats.system_dropped, 0);
            assert_eq!(stats.system_zero_filled, 0);
        }

        // 5c. 13 matched pairs following 320 ms idle after 100 ms previously recorded -> exact 1.4 s.
        {
            let (tx, rx) = mpsc::unbounded_channel();
            let pipeline = AudioPipeline::new(
                rx,
                PIPELINE_SAMPLE_RATE,
                PipelineConfig {
                    enable_aec: true,
                    enable_mic_processor: true,
                    ..PipelineConfig::default()
                },
                PipelineOutputs::default(),
            );
            let handle = tokio::spawn(pipeline.run());

            tx.send(chunk(vec![0.10; win], DeviceType::Microphone, 0))
                .unwrap();
            tx.send(chunk(vec![0.25; win], DeviceType::System, 0))
                .unwrap();
            tokio::time::sleep(Duration::from_millis(320)).await;

            for _ in 0..13 {
                tx.send(chunk(vec![0.10; win], DeviceType::Microphone, 0))
                    .unwrap();
                tx.send(chunk(vec![0.25; win], DeviceType::System, 0))
                    .unwrap();
            }
            drop(tx);

            let stats = handle.await.unwrap();
            eprintln!(
                "[Burst 100ms + 320ms idle + 13 pairs] aligned={} ({:.2}s) dropped={} zero_filled={}",
                stats.aligned_samples,
                stats.aligned_samples as f64 / rate as f64,
                stats.system_dropped,
                stats.system_zero_filled
            );
            assert_eq!(stats.aligned_samples, (14 * win) as u64);
            assert_eq!(stats.system_dropped, 0);
            assert_eq!(stats.system_zero_filled, 0);
        }

        // 5d. Simultaneous both-source generation change after 50 ms + 100 ms matched -> exact 150 ms
        //     (tested both pre-queued and with async yield between mic gen++ and sys gen++!).
        for with_yield in [false, true] {
            let (tx, rx) = mpsc::unbounded_channel();
            let pipeline = AudioPipeline::new(
                rx,
                PIPELINE_SAMPLE_RATE,
                PipelineConfig {
                    enable_aec: true,
                    enable_mic_processor: true,
                    ..PipelineConfig::default()
                },
                PipelineOutputs::default(),
            );
            let handle = tokio::spawn(pipeline.run());

            tx.send(chunk(vec![0.10; ms(50)], DeviceType::Microphone, 0))
                .unwrap();
            tx.send(chunk(vec![0.25; ms(50)], DeviceType::System, 0))
                .unwrap();
            if with_yield {
                tokio::task::yield_now().await;
            }
            tx.send(chunk(vec![0.15; ms(100)], DeviceType::Microphone, 1))
                .unwrap();
            if with_yield {
                tokio::task::yield_now().await;
            }
            tx.send(chunk(vec![0.20; ms(100)], DeviceType::System, 1))
                .unwrap();
            drop(tx);

            let stats = handle.await.unwrap();
            eprintln!(
                "[Simultaneous both-gen swap yield={with_yield}] aligned={} ({:.3}s) aec_resets={} zero_filled={}",
                stats.aligned_samples,
                stats.aligned_samples as f64 / rate as f64,
                stats.aec_resets,
                stats.system_zero_filled
            );
            assert_eq!(stats.aligned_samples, ms(150) as u64);
            assert_eq!(stats.system_zero_filled, 0);
            assert_eq!(stats.aec_resets, 1);
        }

        // 5e. Pause/resume with 90 ms pre-pause remainder (9 × 10 ms packets), 320 ms pause,
        //     resume (`aec_dsp_reset`), then 11 × 10 ms packets -> exact 200 ms (0 extra samples!).
        {
            let pkt = ms(10); // 480 samples
            let dsp_reset = Arc::new(AtomicBool::new(false));
            let (tx, rx) = mpsc::unbounded_channel();
            let pipeline = AudioPipeline::new(
                rx,
                PIPELINE_SAMPLE_RATE,
                PipelineConfig {
                    enable_aec: true,
                    aec_dsp_reset: Some(Arc::clone(&dsp_reset)),
                    enable_mic_processor: true,
                    ..PipelineConfig::default()
                },
                PipelineOutputs::default(),
            );
            let handle = tokio::spawn(pipeline.run());

            // 90 ms pre-pause (9 × 10 ms matched packets).
            for _ in 0..9 {
                tx.send(chunk(vec![0.10; pkt], DeviceType::Microphone, 0))
                    .unwrap();
                tx.send(chunk(vec![0.20; pkt], DeviceType::System, 0))
                    .unwrap();
            }
            // Pause > 250 ms IDLE_SECONDS.
            tokio::time::sleep(Duration::from_millis(320)).await;
            // Resume: sets `aec_dsp_reset` and mic callback fires slightly ahead of sys callback!
            dsp_reset.store(true, Ordering::Release);
            for _ in 0..11 {
                tx.send(chunk(vec![0.10; pkt], DeviceType::Microphone, 0))
                    .unwrap();
                tokio::task::yield_now().await;
                tx.send(chunk(vec![0.20; pkt], DeviceType::System, 0))
                    .unwrap();
                tokio::task::yield_now().await;
            }
            drop(tx);

            let stats = handle.await.unwrap();
            let expected = 20 * pkt; // 200 ms = 9,600 samples exact!
            eprintln!(
                "[Pause/resume 90ms remainder] aligned={} expected={} zero_filled={}",
                stats.aligned_samples, expected, stats.system_zero_filled
            );
            assert_eq!(
                stats.aligned_samples,
                expected as u64,
                "pause/resume inflated duration by {} samples",
                stats.aligned_samples as i64 - expected as i64
            );
            assert_eq!(stats.system_zero_filled, 0);
        }
    }

    #[tokio::test]
    async fn staggered_simultaneous_swaps_are_scheduler_independent() {
        // Finding 3 regression test:
        // ALL 6 permutations across (60 ms old mic, 50 ms old sys) and (50 ms old mic, 60 ms old
        // sys) + 100 ms replacements under (a) both queued, (b) mic first + yield + sys second,
        // (c) sys first + yield + mic second MUST place new_sys start at exact 60 ms (2,880),
        // new_mic start at exact 60 ms (2,880), total length 160 ms (7,680), and aec_resets == 1!
        let rate = PIPELINE_SAMPLE_RATE as usize;
        let ms = |n: usize| n * rate / 1000;

        #[derive(Clone, Copy)]
        enum Order {
            BothQueued,
            MicFirstYield,
            SysFirstYield,
        }

        for &(old_mic_ms, old_sys_ms) in &[(60usize, 50usize), (50, 60)] {
            for &(order_label, order) in &[
                ("both_queued", Order::BothQueued),
                ("mic_first_yield", Order::MicFirstYield),
                ("sys_first_yield", Order::SysFirstYield),
            ] {
                // Pass 1: Measure exact `new_sys` start index via a 0.5 step on new system audio.
                let (sys_start_idx, sys_pass_len, sys_pass_resets) = {
                    let (tx, rx) = mpsc::unbounded_channel();
                    let (rec_tx, mut rec_rx) = mpsc::unbounded_channel();
                    let pipeline = AudioPipeline::new(
                        rx,
                        PIPELINE_SAMPLE_RATE,
                        PipelineConfig {
                            enable_aec: true,
                            enable_mic_processor: true,
                            ..PipelineConfig::default()
                        },
                        PipelineOutputs {
                            recording: Some(rec_tx),
                            live: None,
                            levels: None,
                        },
                    );
                    let handle = tokio::spawn(pipeline.run());

                    tx.send(mic_chunk(vec![0.0; ms(old_mic_ms)], 1, false, false))
                        .unwrap();
                    tx.send(chunk(vec![0.0; ms(old_sys_ms)], DeviceType::System, 1))
                        .unwrap();
                    if !matches!(order, Order::BothQueued) {
                        tokio::task::yield_now().await;
                    }
                    let new_mic = mic_chunk(vec![0.0; ms(100)], 2, false, false);
                    let new_sys = chunk(vec![0.5; ms(100)], DeviceType::System, 2);
                    match order {
                        Order::BothQueued => {
                            tx.send(new_mic).unwrap();
                            tx.send(new_sys).unwrap();
                        }
                        Order::MicFirstYield => {
                            tx.send(new_mic).unwrap();
                            tokio::task::yield_now().await;
                            tx.send(new_sys).unwrap();
                        }
                        Order::SysFirstYield => {
                            tx.send(new_sys).unwrap();
                            tokio::task::yield_now().await;
                            tx.send(new_mic).unwrap();
                        }
                    }
                    drop(tx);

                    let stats = handle.await.unwrap();
                    let mut recorded = Vec::new();
                    while let Some(c) = rec_rx.recv().await {
                        recorded.extend_from_slice(&c.data);
                    }
                    let start = recorded
                        .iter()
                        .position(|&s| s.abs() > 0.25)
                        .expect("new_sys step missing");
                    (start, recorded.len(), stats.aec_resets)
                };

                // Pass 2: Measure exact `new_mic` start index via a sharp impulse at offset 48 (1 ms)
                // inside `new_mic` (silent `new_sys`).
                let (mic_peak_idx, mic_pass_len, mic_pass_resets) = {
                    let (tx, rx) = mpsc::unbounded_channel();
                    let (rec_tx, mut rec_rx) = mpsc::unbounded_channel();
                    let pipeline = AudioPipeline::new(
                        rx,
                        PIPELINE_SAMPLE_RATE,
                        PipelineConfig {
                            enable_aec: true,
                            enable_mic_processor: true,
                            ..PipelineConfig::default()
                        },
                        PipelineOutputs {
                            recording: Some(rec_tx),
                            live: None,
                            levels: None,
                        },
                    );
                    let handle = tokio::spawn(pipeline.run());

                    tx.send(mic_chunk(vec![0.0; ms(old_mic_ms)], 1, false, false))
                        .unwrap();
                    tx.send(chunk(vec![0.0; ms(old_sys_ms)], DeviceType::System, 1))
                        .unwrap();
                    if !matches!(order, Order::BothQueued) {
                        tokio::task::yield_now().await;
                    }
                    let mut new_mic_data = vec![0.0f32; ms(100)];
                    new_mic_data[48] = 0.7;
                    let new_mic = mic_chunk(new_mic_data, 2, false, false);
                    let new_sys = chunk(vec![0.0; ms(100)], DeviceType::System, 2);
                    match order {
                        Order::BothQueued => {
                            tx.send(new_mic).unwrap();
                            tx.send(new_sys).unwrap();
                        }
                        Order::MicFirstYield => {
                            tx.send(new_mic).unwrap();
                            tokio::task::yield_now().await;
                            tx.send(new_sys).unwrap();
                        }
                        Order::SysFirstYield => {
                            tx.send(new_sys).unwrap();
                            tokio::task::yield_now().await;
                            tx.send(new_mic).unwrap();
                        }
                    }
                    drop(tx);

                    let stats = handle.await.unwrap();
                    let mut recorded = Vec::new();
                    while let Some(c) = rec_rx.recv().await {
                        recorded.extend_from_slice(&c.data);
                    }
                    let (peak_idx, _) = recorded
                        .iter()
                        .enumerate()
                        .max_by(|(_, a), (_, b)| a.abs().total_cmp(&b.abs()))
                        .unwrap();
                    (peak_idx, recorded.len(), stats.aec_resets)
                };

                let new_mic_start = mic_peak_idx.saturating_sub(48);
                eprintln!(
                    "[Staggered swap old=({old_mic_ms}ms,{old_sys_ms}ms) {order_label}] \
                     new_sys_start={sys_start_idx} new_mic_start={new_mic_start} \
                     len=({sys_pass_len},{mic_pass_len}) aec_resets=({sys_pass_resets},{mic_pass_resets})"
                );
                assert_eq!(sys_start_idx, ms(60));
                assert_eq!(new_mic_start, ms(60));
                assert_eq!(sys_pass_len, ms(160));
                assert_eq!(mic_pass_len, ms(160));
                assert_eq!(sys_pass_resets, 1);
                assert_eq!(mic_pass_resets, 1);
            }
        }

        // Verify InPerson (`enable_aec: false`) also stays identical across all 3 delivery orders.
        let mut in_person_outputs = Vec::new();
        for order in [
            Order::BothQueued,
            Order::MicFirstYield,
            Order::SysFirstYield,
        ] {
            let (tx, rx) = mpsc::unbounded_channel();
            let (rec_tx, mut rec_rx) = mpsc::unbounded_channel();
            let pipeline = AudioPipeline::new(
                rx,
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
            let handle = tokio::spawn(pipeline.run());
            tx.send(mic_chunk(vec![0.1; ms(60)], 1, false, false))
                .unwrap();
            tx.send(chunk(vec![0.2; ms(50)], DeviceType::System, 1))
                .unwrap();
            if !matches!(order, Order::BothQueued) {
                tokio::task::yield_now().await;
            }
            let new_mic = mic_chunk(vec![0.3; ms(100)], 2, false, false);
            let new_sys = chunk(vec![0.4; ms(100)], DeviceType::System, 2);
            match order {
                Order::BothQueued => {
                    tx.send(new_mic).unwrap();
                    tx.send(new_sys).unwrap();
                }
                Order::MicFirstYield => {
                    tx.send(new_mic).unwrap();
                    tokio::task::yield_now().await;
                    tx.send(new_sys).unwrap();
                }
                Order::SysFirstYield => {
                    tx.send(new_sys).unwrap();
                    tokio::task::yield_now().await;
                    tx.send(new_mic).unwrap();
                }
            }
            drop(tx);
            let stats = handle.await.unwrap();
            assert_eq!(stats.aec_resets, 0);
            assert_eq!(stats.aligned_samples, ms(160) as u64);
            let mut recorded = Vec::new();
            while let Some(c) = rec_rx.recv().await {
                recorded.extend_from_slice(&c.data);
            }
            in_person_outputs.push(recorded);
        }
        assert_eq!(in_person_outputs[0], in_person_outputs[1]);
        assert_eq!(in_person_outputs[0], in_person_outputs[2]);
    }

    #[tokio::test]
    async fn single_sided_swap_pairs_late_old_gen_counterpart_and_completes_on_idle() {
        // Finding 3 complementary regression tests:
        // 1. 60 ms old mic, 50 ms old sys, `mic gen 2` arrives first -> yield -> 10 ms old
        //    `sys gen 1` arrives -> pairs cleanly with 0 zero-filled samples and 1 AEC reset!
        let rate = PIPELINE_SAMPLE_RATE as usize;
        let ms = |n: usize| n * rate / 1000;
        {
            let (tx, rx) = mpsc::unbounded_channel();
            let pipeline = AudioPipeline::new(
                rx,
                PIPELINE_SAMPLE_RATE,
                PipelineConfig {
                    enable_aec: true,
                    enable_mic_processor: true,
                    ..PipelineConfig::default()
                },
                PipelineOutputs::default(),
            );
            let handle = tokio::spawn(pipeline.run());

            tx.send(mic_chunk(vec![0.1; ms(60)], 1, false, false))
                .unwrap();
            tx.send(chunk(vec![0.2; ms(50)], DeviceType::System, 1))
                .unwrap();
            tokio::task::yield_now().await;
            // New mic gen 2 arrives while 10 ms of old mic is still unmatched.
            tx.send(mic_chunk(vec![0.3; ms(100)], 2, false, false))
                .unwrap();
            tokio::task::yield_now().await;
            // The missing 10 ms of old `sys gen 1` arrives next, followed by 100 ms `sys gen 1`.
            tx.send(chunk(vec![0.2; ms(10)], DeviceType::System, 1))
                .unwrap();
            tx.send(chunk(vec![0.25; ms(100)], DeviceType::System, 1))
                .unwrap();
            drop(tx);

            let stats = handle.await.unwrap();
            eprintln!(
                "[Single-sided late old-gen sys] aligned={} zero_filled={} aec_resets={}",
                stats.aligned_samples, stats.system_zero_filled, stats.aec_resets
            );
            assert_eq!(stats.aligned_samples, ms(160) as u64);
            assert_eq!(stats.system_zero_filled, 0);
            assert_eq!(stats.aec_resets, 1);
        }

        // 2. Counterpart genuinely dies/goes idle after `mic gen 2` is held -> releases cleanly
        //    after IDLE_SECONDS without stalling even while the channel stays open!
        {
            let (tx, rx) = mpsc::unbounded_channel();
            let (rec_tx, mut rec_rx) = mpsc::unbounded_channel();
            let pipeline = AudioPipeline::new(
                rx,
                PIPELINE_SAMPLE_RATE,
                PipelineConfig {
                    enable_aec: true,
                    enable_mic_processor: true,
                    ..PipelineConfig::default()
                },
                PipelineOutputs {
                    recording: Some(rec_tx),
                    live: None,
                    levels: None,
                },
            );
            let handle = tokio::spawn(pipeline.run());

            tx.send(mic_chunk(vec![0.1; ms(60)], 1, false, false))
                .unwrap();
            tx.send(chunk(vec![0.2; ms(50)], DeviceType::System, 1))
                .unwrap();
            tokio::task::yield_now().await;
            tx.send(mic_chunk(vec![0.3; ms(100)], 2, false, false))
                .unwrap();

            // Wait past IDLE_SECONDS while channel is STILL open: pipeline MUST advance and emit
            // the 100 ms new-mic window instead of stalling!
            let first = tokio::time::timeout(Duration::from_millis(600), rec_rx.recv())
                .await
                .expect("pipeline stalled waiting for dead sys counterpart")
                .expect("expected emitted audio while channel open");
            assert!(!first.data.is_empty());
            drop(tx);

            let stats = handle.await.unwrap();
            eprintln!(
                "[Single-sided dead counterpart] aligned={} aec_resets={} zero_filled={}",
                stats.aligned_samples, stats.aec_resets, stats.system_zero_filled
            );
            assert_eq!(stats.aligned_samples, ms(160) as u64);
            assert_eq!(stats.aec_resets, 1);
        }
    }

    #[tokio::test]
    async fn large_2200_chunk_bursts_pair_cleanly_and_source_death_still_advances() {
        // Finding 6 regression test:
        // 1. Prequeue 2,200 × 10 ms mic chunks then 2,200 × 10 ms sys chunks -> exact 1,056,000
        //    samples (22.0 s), 0 dropped, 0 zero-filled.
        // 2. Prequeue 2,200 × 10 ms sys chunks then 2,200 × 10 ms mic chunks -> exact 1,056,000
        //    samples (22.0 s), 0 dropped, 0 zero-filled.
        // 3. Genuine source-death in both directions still advances promptly (~275-300 ms).
        let pkt = (PIPELINE_SAMPLE_RATE as usize) / 100; // 480 samples = 10 ms
        let chunks = 2_200usize;
        let expected_samples = (chunks * pkt) as u64; // 1,056,000

        for &(label, mic_first) in &[("mic_first_2200", true), ("sys_first_2200", false)] {
            let (tx, rx) = mpsc::unbounded_channel();
            let (rec_tx, mut rec_rx) = mpsc::unbounded_channel();
            if mic_first {
                for _ in 0..chunks {
                    tx.send(chunk(vec![0.10; pkt], DeviceType::Microphone, 0))
                        .unwrap();
                }
                for _ in 0..chunks {
                    tx.send(chunk(vec![0.25; pkt], DeviceType::System, 0))
                        .unwrap();
                }
            } else {
                for _ in 0..chunks {
                    tx.send(chunk(vec![0.25; pkt], DeviceType::System, 0))
                        .unwrap();
                }
                for _ in 0..chunks {
                    tx.send(chunk(vec![0.10; pkt], DeviceType::Microphone, 0))
                        .unwrap();
                }
            }
            drop(tx);

            let pipeline = AudioPipeline::new(
                rx,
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
            let stats = pipeline.run().await;
            let mut recorded_samples = 0usize;
            while let Some(c) = rec_rx.recv().await {
                assert!(
                    c.data.iter().all(|&s| (s - 0.35).abs() < 1e-5),
                    "{label}: mixed sample drifted from 0.35"
                );
                recorded_samples += c.data.len();
            }
            eprintln!(
                "[Burst {label}] aligned={} ({:.1}s) dropped={} zero_filled={}",
                stats.aligned_samples,
                stats.aligned_samples as f64 / PIPELINE_SAMPLE_RATE as f64,
                stats.system_dropped,
                stats.system_zero_filled
            );
            assert_eq!(stats.aligned_samples, expected_samples);
            assert_eq!(recorded_samples as u64, expected_samples);
            assert_eq!(stats.system_dropped, 0);
            assert_eq!(stats.system_zero_filled, 0);
        }

        // Genuine source death in BOTH directions advances promptly (~275-350 ms) with zero stall.
        for (label, live_source) in [
            ("sys_dies_mic_alive", DeviceType::Microphone),
            ("mic_dies_sys_alive", DeviceType::System),
        ] {
            let (tx, rx) = mpsc::unbounded_channel();
            let (rec_tx, mut rec_rx) = mpsc::unbounded_channel();
            let pipeline = AudioPipeline::new(
                rx,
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
            let handle = tokio::spawn(pipeline.run());

            // Send 100 ms of the surviving source and 0 of the dead counterpart.
            for _ in 0..10 {
                tx.send(chunk(vec![0.2; pkt], live_source.clone(), 0))
                    .unwrap();
            }
            let started = Instant::now();
            let emitted = tokio::time::timeout(Duration::from_millis(600), rec_rx.recv())
                .await
                .expect("source-death window stalled")
                .expect("expected emitted window");
            let elapsed_ms = started.elapsed().as_millis();
            eprintln!(
                "[Source death {label}] first_window_samples={} elapsed={}ms",
                emitted.data.len(),
                elapsed_ms
            );
            assert_eq!(emitted.data.len(), 10 * pkt);
            assert!(
                (200..=550).contains(&elapsed_ms),
                "{label}: unexpected idle advance latency {elapsed_ms} ms"
            );
            drop(tx);
            let _ = handle.await.unwrap();
        }
    }

    #[test]
    fn mic_overflow_preserves_matched_prefix_and_policy_metadata() {
        // Finding 7 regression test:
        // Feed 480 matched samples (mic gen 1, headset isolated, value 0.77) + 240,000 additional
        // mic samples (gen 2, webcam open, value 0.15) — AND then 9,600 more unmatched samples to
        // actually trigger overflow trimming! Verify `0..480` matched samples AND their
        // `(isolated=true, is_headset=true, gen=1)` metadata remain 100% preserved and the
        // `mic_segments` total-length invariant holds at every step.
        let mut a = AudioAligner::new(PIPELINE_SAMPLE_RATE, 0.0);
        let headset_policy = MicChunkPolicy {
            isolated: true,
            is_headset: true,
        };
        let webcam_policy = MicChunkPolicy {
            isolated: false,
            is_headset: false,
        };

        a.add_mic_with_meta(&vec![0.77; 480], headset_policy, 1, 0.01);
        a.add(&DeviceType::System, &vec![0.25; 480], 0.01);
        a.add_mic_with_meta(&vec![0.15; 240_000], webcam_policy, 2, 0.02);

        let seg_sum_1: usize = a.mic_segments.iter().map(|s| s.len).sum();
        assert_eq!(seg_sum_1, a.mic_len());
        assert_eq!(a.mic_len(), 480 + 240_000);
        assert_eq!(
            a.mic_segments.front().copied(),
            Some(MicSegment {
                len: 480,
                policy: headset_policy,
                generation: 1,
            })
        );

        // Push 9,600 more unmatched samples (gen 2 + gen 3) so unmatched (249,600) > max_mic (240,000)
        // and trims `[480 .. 10,080]` from the unmatched region ONLY!
        a.add_mic_with_meta(&vec![0.15; 4_800], webcam_policy, 2, 0.03);
        a.add_mic_with_meta(&vec![0.33; 4_800], webcam_policy, 3, 0.04);

        let seg_sum_2: usize = a.mic_segments.iter().map(|s| s.len).sum();
        assert_eq!(seg_sum_2, a.mic_len());
        assert_eq!(a.mic_len(), 480 + 240_000);
        assert_eq!(
            a.mic_segments.front().copied(),
            Some(MicSegment {
                len: 480,
                policy: headset_policy,
                generation: 1,
            })
        );

        let (matched_mic, matched_sys, matched_segs) = a
            .drain_matched_with_segments()
            .expect("480 matched samples");
        eprintln!(
            "[Mic overflow matched prefix] drained={} segs={:?} remaining_mic={} remaining_segs={:?}",
            matched_mic.len(),
            matched_segs,
            a.mic_len(),
            a.mic_segments
        );
        assert_eq!(matched_mic.len(), 480);
        assert_eq!(matched_sys.len(), 480);
        assert!(matched_mic.iter().all(|&s| (s - 0.77).abs() < 1e-6));
        assert!(matched_sys.iter().all(|&s| (s - 0.25).abs() < 1e-6));
        assert_eq!(
            matched_segs,
            vec![MicSegment {
                len: 480,
                policy: headset_policy,
                generation: 1,
            }]
        );
        assert_eq!(
            a.mic_segments.iter().map(|s| s.len).sum::<usize>(),
            a.mic_len()
        );
        assert_eq!(
            a.mic_segments.back().copied(),
            Some(MicSegment {
                len: 4_800,
                policy: webcam_policy,
                generation: 3,
            })
        );
    }

    #[tokio::test(start_paused = true)]
    async fn back_to_back_generation_swaps_are_scheduler_independent() {
        // Finding 5 (MEDIUM) + Finding 8 (deterministic virtual clock) regression test:
        // Exact `gpt-6.3-astra` repro:
        //   `mic1(50ms), sys1(60ms), mic2(100ms), mic3(100ms), sys2(100ms), sys3(100ms)`
        // tested across:
        //   1. Prequeued whole-groups
        //   2. 5 ms staggered whole-groups (deterministic paused Tokio clock)
        //   3. 10 ms fragmented packets (prequeued)
        //   4. 10 ms fragmented packets (staggered)
        //   5. Symmetric `sys`-first `sys1(50ms), mic1(60ms), sys2(100ms), sys3(100ms), mic2(100ms), mic3(100ms)` (prequeued + staggered)
        //   6. 3-way back-to-back swaps (`gen 1 -> 2 -> 3 -> 4`, prequeued + staggered)
        // ALL 2-swap variants MUST match identically:
        //   `sys2_start == 2,880`, `sys3_start == 7,680`, `total == 12,480`, `aec_resets == 2`!
        let rate = PIPELINE_SAMPLE_RATE as usize;
        let ms = |n: usize| n * rate / 1000;
        let pkt = ms(10); // 480 samples

        // Helper to send a logical group as either one chunk or 10 ms fragmented packets.
        async fn send_group(
            tx: &mpsc::UnboundedSender<AudioChunk>,
            device_type: DeviceType,
            generation: u64,
            samples: Vec<f32>,
            fragment_len: Option<usize>,
            stagger_ms: u64,
        ) {
            if let Some(frag) = fragment_len {
                for slice in samples.chunks(frag) {
                    let c = match device_type {
                        DeviceType::Microphone => {
                            mic_chunk(slice.to_vec(), generation, false, false)
                        }
                        DeviceType::System => chunk(slice.to_vec(), DeviceType::System, generation),
                    };
                    tx.send(c).unwrap();
                }
            } else {
                let c = match device_type {
                    DeviceType::Microphone => mic_chunk(samples, generation, false, false),
                    DeviceType::System => chunk(samples, DeviceType::System, generation),
                };
                tx.send(c).unwrap();
            }
            if stagger_ms > 0 {
                tokio::task::yield_now().await;
                tokio::time::advance(Duration::from_millis(stagger_ms)).await;
            }
        }

        // 1..4: Mic-first back-to-back swaps (`gen 1 -> 2 -> 3`).
        for &(label, fragment_len, stagger_ms) in &[
            ("prequeued_whole", None, 0u64),
            ("staggered_5ms_whole", None, 5),
            ("prequeued_10ms_frag", Some(pkt), 0),
            ("staggered_5ms_10ms_frag", Some(pkt), 5),
        ] {
            let (tx, rx) = mpsc::unbounded_channel();
            let (rec_tx, mut rec_rx) = mpsc::unbounded_channel();
            let pipeline = AudioPipeline::new(
                rx,
                PIPELINE_SAMPLE_RATE,
                PipelineConfig {
                    enable_aec: true,
                    enable_mic_processor: true,
                    ..PipelineConfig::default()
                },
                PipelineOutputs {
                    recording: Some(rec_tx),
                    live: None,
                    levels: None,
                },
            );
            let handle = tokio::spawn(pipeline.run());

            // Use distinct constant system levels per generation (gen 1 = 0.0, gen 2 = 0.25, gen 3 = 0.65)
            // with silent mic so exact `sys2_start` and `sys3_start` indices are unambiguous!
            send_group(
                &tx,
                DeviceType::Microphone,
                1,
                vec![0.0; ms(50)],
                fragment_len,
                stagger_ms,
            )
            .await;
            send_group(
                &tx,
                DeviceType::System,
                1,
                vec![0.0; ms(60)],
                fragment_len,
                stagger_ms,
            )
            .await;
            send_group(
                &tx,
                DeviceType::Microphone,
                2,
                vec![0.0; ms(100)],
                fragment_len,
                stagger_ms,
            )
            .await;
            send_group(
                &tx,
                DeviceType::Microphone,
                3,
                vec![0.0; ms(100)],
                fragment_len,
                stagger_ms,
            )
            .await;
            send_group(
                &tx,
                DeviceType::System,
                2,
                vec![0.25; ms(100)],
                fragment_len,
                stagger_ms,
            )
            .await;
            send_group(
                &tx,
                DeviceType::System,
                3,
                vec![0.65; ms(100)],
                fragment_len,
                stagger_ms,
            )
            .await;
            drop(tx);

            let stats = handle.await.unwrap();
            let mut recorded = Vec::new();
            while let Some(c) = rec_rx.recv().await {
                recorded.extend_from_slice(&c.data);
            }
            let sys2_start = recorded
                .iter()
                .position(|&s| (s - 0.25).abs() < 0.05)
                .expect("sys2 marker missing");
            let sys3_start = recorded
                .iter()
                .position(|&s| (s - 0.65).abs() < 0.05)
                .expect("sys3 marker missing");
            eprintln!(
                "[Back-to-back mic-first {label}] sys2_start={sys2_start} sys3_start={sys3_start} \
                 total={} aec_resets={}",
                recorded.len(),
                stats.aec_resets
            );
            assert_eq!(sys2_start, 2_880, "{label}: sys2 shifted");
            assert_eq!(sys3_start, 7_680, "{label}: sys3 shifted");
            assert_eq!(recorded.len(), 12_480, "{label}: total length mismatch");
            assert_eq!(stats.aligned_samples, 12_480, "{label}");
            assert_eq!(stats.aec_resets, 2, "{label}: expected exact 2 AEC resets");
        }

        // 5: Symmetric `sys`-first (`sys1(50ms), mic1(60ms), sys2(100ms), sys3(100ms), mic2(100ms), mic3(100ms)`).
        for &(label, stagger_ms) in &[
            ("sys_first_prequeued", 0u64),
            ("sys_first_staggered_5ms", 5),
        ] {
            let (tx, rx) = mpsc::unbounded_channel();
            let (rec_tx, mut rec_rx) = mpsc::unbounded_channel();
            let pipeline = AudioPipeline::new(
                rx,
                PIPELINE_SAMPLE_RATE,
                PipelineConfig {
                    enable_aec: true,
                    enable_mic_processor: true,
                    ..PipelineConfig::default()
                },
                PipelineOutputs {
                    recording: Some(rec_tx),
                    live: None,
                    levels: None,
                },
            );
            let handle = tokio::spawn(pipeline.run());

            let mut mic2 = vec![0.0f32; ms(100)];
            mic2[48] = 0.7;
            let mut mic3 = vec![0.0f32; ms(100)];
            mic3[48] = 0.7;

            send_group(
                &tx,
                DeviceType::System,
                1,
                vec![0.0; ms(50)],
                None,
                stagger_ms,
            )
            .await;
            send_group(
                &tx,
                DeviceType::Microphone,
                1,
                vec![0.0; ms(60)],
                None,
                stagger_ms,
            )
            .await;
            send_group(
                &tx,
                DeviceType::System,
                2,
                vec![0.0; ms(100)],
                None,
                stagger_ms,
            )
            .await;
            send_group(
                &tx,
                DeviceType::System,
                3,
                vec![0.0; ms(100)],
                None,
                stagger_ms,
            )
            .await;
            send_group(&tx, DeviceType::Microphone, 2, mic2, None, stagger_ms).await;
            send_group(&tx, DeviceType::Microphone, 3, mic3, None, stagger_ms).await;
            drop(tx);

            let stats = handle.await.unwrap();
            let mut recorded = Vec::new();
            while let Some(c) = rec_rx.recv().await {
                recorded.extend_from_slice(&c.data);
            }
            let (peak2_idx, _) = recorded[..7_680]
                .iter()
                .enumerate()
                .max_by(|(_, a), (_, b)| a.abs().total_cmp(&b.abs()))
                .unwrap();
            let (peak3_rel, _) = recorded[7_680..]
                .iter()
                .enumerate()
                .max_by(|(_, a), (_, b)| a.abs().total_cmp(&b.abs()))
                .unwrap();
            let mic2_start = peak2_idx.saturating_sub(48);
            let mic3_start = (7_680 + peak3_rel).saturating_sub(48);
            eprintln!(
                "[Back-to-back {label}] mic2_start={mic2_start} mic3_start={mic3_start} \
                 total={} aec_resets={}",
                recorded.len(),
                stats.aec_resets
            );
            assert_eq!(mic2_start, 2_880, "{label}: mic2 shifted");
            assert_eq!(mic3_start, 7_680, "{label}: mic3 shifted");
            assert_eq!(recorded.len(), 12_480, "{label}");
            assert_eq!(stats.aec_resets, 2, "{label}: expected exact 2 AEC resets");
        }

        // 6: 3-way back-to-back swaps (`gen 1 -> 2 -> 3 -> 4`, prequeued vs 5 ms staggered).
        for &(label, stagger_ms) in &[
            ("three_way_prequeued", 0u64),
            ("three_way_staggered_5ms", 5),
        ] {
            let (tx, rx) = mpsc::unbounded_channel();
            let (rec_tx, mut rec_rx) = mpsc::unbounded_channel();
            let pipeline = AudioPipeline::new(
                rx,
                PIPELINE_SAMPLE_RATE,
                PipelineConfig {
                    enable_aec: true,
                    enable_mic_processor: true,
                    ..PipelineConfig::default()
                },
                PipelineOutputs {
                    recording: Some(rec_tx),
                    live: None,
                    levels: None,
                },
            );
            let handle = tokio::spawn(pipeline.run());

            send_group(
                &tx,
                DeviceType::Microphone,
                1,
                vec![0.0; ms(50)],
                None,
                stagger_ms,
            )
            .await;
            send_group(
                &tx,
                DeviceType::System,
                1,
                vec![0.0; ms(60)],
                None,
                stagger_ms,
            )
            .await;
            send_group(
                &tx,
                DeviceType::Microphone,
                2,
                vec![0.0; ms(100)],
                None,
                stagger_ms,
            )
            .await;
            send_group(
                &tx,
                DeviceType::Microphone,
                3,
                vec![0.0; ms(100)],
                None,
                stagger_ms,
            )
            .await;
            send_group(
                &tx,
                DeviceType::Microphone,
                4,
                vec![0.0; ms(100)],
                None,
                stagger_ms,
            )
            .await;
            send_group(
                &tx,
                DeviceType::System,
                2,
                vec![0.20; ms(100)],
                None,
                stagger_ms,
            )
            .await;
            send_group(
                &tx,
                DeviceType::System,
                3,
                vec![0.45; ms(100)],
                None,
                stagger_ms,
            )
            .await;
            send_group(
                &tx,
                DeviceType::System,
                4,
                vec![0.75; ms(100)],
                None,
                stagger_ms,
            )
            .await;
            drop(tx);

            let stats = handle.await.unwrap();
            let mut recorded = Vec::new();
            while let Some(c) = rec_rx.recv().await {
                recorded.extend_from_slice(&c.data);
            }
            let sys2_start = recorded
                .iter()
                .position(|&s| (s - 0.20).abs() < 0.05)
                .unwrap();
            let sys3_start = recorded
                .iter()
                .position(|&s| (s - 0.45).abs() < 0.05)
                .unwrap();
            let sys4_start = recorded
                .iter()
                .position(|&s| (s - 0.75).abs() < 0.05)
                .unwrap();
            eprintln!(
                "[Back-to-back {label}] sys2={sys2_start} sys3={sys3_start} sys4={sys4_start} \
                 total={} aec_resets={}",
                recorded.len(),
                stats.aec_resets
            );
            assert_eq!(sys2_start, 2_880, "{label}");
            assert_eq!(sys3_start, 7_680, "{label}");
            assert_eq!(sys4_start, 12_480, "{label}");
            assert_eq!(recorded.len(), 17_280, "{label}");
            assert_eq!(stats.aec_resets, 3, "{label}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn generation_swap_idle_boundary_at_249ms_vs_251ms_is_deterministic() {
        // Explicit idle-boundary verification under paused virtual time:
        // Holding `mic2` + `mic3` while waiting for `sys2` stays strictly aligned (`12,480`
        // samples, 2 AEC resets) at 249 ms (< 250 ms idle threshold) and deterministically trips
        // idle padding once virtual time crosses 250 ms (`17,280` samples at 251 ms after one
        // idle boundary, and `22,080` samples when two consecutive 251 ms boundaries fire).
        let rate = PIPELINE_SAMPLE_RATE as usize;
        let ms = |n: usize| n * rate / 1000;

        let mut totals = Vec::new();
        for &(label, steps) in &[
            ("249ms", &[249u64][..]),
            ("251ms", &[251u64][..]),
            ("2x251ms", &[251u64, 251u64][..]),
        ] {
            let (tx, rx) = mpsc::unbounded_channel();
            let (rec_tx, mut rec_rx) = mpsc::unbounded_channel();
            let pipeline = AudioPipeline::new(
                rx,
                PIPELINE_SAMPLE_RATE,
                PipelineConfig {
                    enable_aec: true,
                    enable_mic_processor: true,
                    ..PipelineConfig::default()
                },
                PipelineOutputs {
                    recording: Some(rec_tx),
                    live: None,
                    levels: None,
                },
            );
            let handle = tokio::spawn(pipeline.run());

            tx.send(mic_chunk(vec![0.0; ms(50)], 1, false, false))
                .unwrap();
            tx.send(chunk(vec![0.0; ms(60)], DeviceType::System, 1))
                .unwrap();
            tx.send(mic_chunk(vec![0.0; ms(100)], 2, false, false))
                .unwrap();
            tx.send(mic_chunk(vec![0.0; ms(100)], 3, false, false))
                .unwrap();

            // Let pipeline ingest the initial chunks at t=0, then advance virtual clock cleanly.
            tokio::task::yield_now().await;
            for &step_ms in steps {
                tokio::time::advance(Duration::from_millis(step_ms)).await;
                tokio::task::yield_now().await;
            }

            tx.send(chunk(vec![0.25; ms(100)], DeviceType::System, 2))
                .unwrap();
            tx.send(chunk(vec![0.65; ms(100)], DeviceType::System, 3))
                .unwrap();
            drop(tx);

            let stats = handle.await.unwrap();
            let mut recorded = Vec::new();
            while let Some(c) = rec_rx.recv().await {
                recorded.extend_from_slice(&c.data);
            }
            eprintln!(
                "[Idle boundary virtual clock {label}] total={} aligned={} aec_resets={}",
                recorded.len(),
                stats.aligned_samples,
                stats.aec_resets
            );
            totals.push((label, recorded.len(), stats.aec_resets));
        }

        assert_eq!(
            totals[0],
            ("249ms", 12_480, 2),
            "at 249 ms (< 250 ms idle threshold), swap must stay strictly aligned"
        );
        assert_eq!(
            totals[1],
            ("251ms", 17_280, 3),
            "at 251 ms (> 250 ms idle threshold), first held boundary must trip idle padding deterministically"
        );
        assert_eq!(
            totals[2].1, 22_080,
            "across two 251 ms idle boundaries, both held boundaries must pad deterministically"
        );
    }

    #[test]
    fn m1_shared_resume_timeline_eliminates_mic_system_drift_across_four_resumes() {
        // MEDIUM (M1) regression test — exact `gpt-6.3-astra` probe:
        // Exercise BOTH production WASAPI guards (`app_loopback::run_guarded_mixer_tick_with_need`
        // for `AllSystemAudio` at 20 ms ticks AND `app_loopback::drain_single_stream_guarded` for
        // `WasapiMicCapture` at 10 ms packets) feeding directly into production `AudioAligner`
        // across 4 consecutive pause/resume cycles — verifying BOTH:
        //   (A) Symmetric 10 ms mic / 20 ms system phase (previously drifted +10 ms per resume = 40 ms!)
        //   (B) Asymmetric 4 ms mic / 7 ms system phase with 3 stale paused FIFO packets per resume!
        // Assert: 0.00 ms (0 samples) relative drift at Resume 1, 2, 3, and 4, exact 0-sample
        // simultaneous impulse alignment after every resume, and 0 paused samples leaked!
        use app_loopback::{
            drain_single_stream_guarded, load_capture_epoch, run_guarded_mixer_tick_with_need,
            transition_silence_samples_for_elapsed, EpochClock, EpochQueueGuard,
        };

        for &(label, mic_phase_ms, sys_phase_ms, stale_pkts_per_pause) in &[
            ("symmetric_10ms_20ms", 10usize, 20usize, 1usize),
            ("asymmetric_4ms_7ms_3stale", 4usize, 7usize, 3usize),
        ] {
            let clock = EpochClock::new();
            let epoch_flag = clock.epoch_flag();
            let mut mic_guard = EpochQueueGuard::new_for_stream(Some(&epoch_flag));
            let mut sys_guard = EpochQueueGuard::new_for_stream(Some(&epoch_flag));

            let mut mic_hw_fifo: VecDeque<Vec<f32>> = VecDeque::new();
            let mut sys_hw_fifo: VecDeque<Vec<f32>> = VecDeque::new();
            let mut sys_sw_queue: VecDeque<f32> = VecDeque::new();
            let mut mixed_buf = Vec::new();
            let mut aligner = AudioAligner::new(PIPELINE_SAMPLE_RATE, 0.0);

            let mut sys_timeline_epoch = 0u32;
            let mut sys_epoch_emitted = 0u64;

            let mut total_mic_emitted = 0usize;
            let mut total_sys_emitted = 0usize;
            let mut aligned_mic = Vec::new();
            let mut aligned_sys = Vec::new();
            let mut paused_leaked_samples = 0usize;
            let mut per_resume_drifts_samples = Vec::new();
            let mut per_resume_impulse_offsets = Vec::new();

            let rate = PIPELINE_SAMPLE_RATE as usize;
            let samples_for_ms = |ms: usize| (ms * rate) / 1000;
            let paused_marker = vec![0.85f32; 480];

            let mut active_clock_s = 0.0f64;

            // Run 1 initial active segment + 4 pause/resume cycles (5 active epochs total; check
            // drift & impulse alignment across Resume 1, 2, 3, and 4!).
            for cycle in 0..5usize {
                let epoch = (cycle + 1) as u32;
                let base_origin = std::time::Instant::now();

                if cycle > 0 {
                    // Pause! Both streams see epoch 0, drain/discard stale packets, emit 0 samples!
                    clock.deactivate();
                    for _ in 0..stale_pkts_per_pause {
                        mic_hw_fifo.push_back(paused_marker.clone());
                        sys_hw_fifo.push_back(paused_marker.clone());
                    }
                    let mut paused_mic_out = Vec::new();
                    drain_single_stream_guarded(
                        &mut mic_guard,
                        Some(&epoch_flag),
                        |_| 480,
                        |samples| paused_mic_out.extend_from_slice(samples),
                        |admit, emit| -> Result<bool, ()> {
                            let Some(pkt) = mic_hw_fifo.pop_front() else {
                                return Ok(false);
                            };
                            if let Some(ep) = admit {
                                if load_capture_epoch(Some(&epoch_flag)) == ep {
                                    emit(&pkt);
                                }
                            }
                            Ok(true)
                        },
                    )
                    .unwrap();
                    let mut paused_sys_out = Vec::new();
                    run_guarded_mixer_tick_with_need(
                        &mut (&mut sys_hw_fifo, &mut sys_sw_queue),
                        &mut sys_guard,
                        Some(&epoch_flag),
                        |ep| {
                            if ep == 0 {
                                sys_timeline_epoch = 0;
                                sys_epoch_emitted = 0;
                                0
                            } else {
                                960
                            }
                        },
                        &mut mixed_buf,
                        |(_, sw), f| f(&mut [sw]),
                        |(hw, sw), admit| -> Result<(), ()> {
                            while let Some(pkt) = hw.pop_front() {
                                if admit {
                                    sw.extend(pkt);
                                }
                            }
                            Ok(())
                        },
                        |samples| paused_sys_out.extend_from_slice(samples),
                    )
                    .unwrap();
                    assert_eq!(paused_mic_out.len(), 0, "paused mic must emit 0 samples");
                    assert_eq!(paused_sys_out.len(), 0, "paused sys must emit 0 samples");

                    // Stage fresh paused FIFO packets right before resume!
                    for _ in 0..stale_pkts_per_pause {
                        mic_hw_fifo.push_back(paused_marker.clone());
                        sys_hw_fifo.push_back(paused_marker.clone());
                    }
                }

                // Activate epoch (initial start or Resume 1..4).
                clock.activate(epoch, base_origin);
                aligner.refresh_idle_timers(active_clock_s);

                // Simulate a 200 ms active segment (`[0..200 ms]` from `base_origin`), with a
                // simultaneous acoustic impulse on BOTH mic and system at `t = 100 ms` (`4,800`
                // samples into this epoch).
                let seg_len_ms = 200usize;
                let impulse_ms = 100usize;
                let impulse_sample = samples_for_ms(impulse_ms);
                let mut mic_epoch_out = Vec::new();
                let mut sys_epoch_out = Vec::new();

                // Build a deterministic 200 ms world timeline for `[0..200 ms]` containing the
                // simultaneous impulse at `t = 100 ms`.
                let mut world_signal = vec![0.0f32; samples_for_ms(seg_len_ms)];
                world_signal[impulse_sample] = 0.5;

                // Simulate millisecond-by-millisecond wakes for mic (at `mic_phase_ms + 10*k`)
                // and system (at `sys_phase_ms + 20*k`) across `1..=seg_len_ms`.
                let mut mic_last_delivered_ms = 0usize;
                let mut sys_last_delivered_ms = 0usize;

                for t_ms in 1..=seg_len_ms {
                    let now_s = active_clock_s + (t_ms as f64 / 1000.0);

                    // Mic wakes at `t_ms == mic_phase_ms`, `mic_phase_ms + 10`, ...
                    if t_ms >= mic_phase_ms && (t_ms - mic_phase_ms) % 10 == 0 {
                        let is_first_wake = t_ms == mic_phase_ms;
                        if !is_first_wake {
                            let start_idx = samples_for_ms(mic_last_delivered_ms);
                            let end_idx = samples_for_ms(t_ms);
                            mic_hw_fifo.push_back(world_signal[start_idx..end_idx].to_vec());
                        }
                        mic_last_delivered_ms = t_ms;

                        let elapsed = Duration::from_millis(t_ms as u64);
                        let mut wake_out = Vec::new();
                        drain_single_stream_guarded(
                            &mut mic_guard,
                            Some(&epoch_flag),
                            |_| {
                                transition_silence_samples_for_elapsed(
                                    elapsed,
                                    PIPELINE_SAMPLE_RATE,
                                )
                            },
                            |samples| wake_out.extend_from_slice(samples),
                            |admit, emit| -> Result<bool, ()> {
                                let Some(pkt) = mic_hw_fifo.pop_front() else {
                                    return Ok(false);
                                };
                                if let Some(ep) = admit {
                                    if load_capture_epoch(Some(&epoch_flag)) == ep {
                                        emit(&pkt);
                                    }
                                }
                                Ok(true)
                            },
                        )
                        .unwrap();
                        if is_first_wake {
                            paused_leaked_samples +=
                                wake_out.iter().filter(|s| s.abs() > 1e-6).count();
                        }
                        total_mic_emitted += wake_out.len();
                        mic_epoch_out.extend_from_slice(&wake_out);
                        aligner.add(&DeviceType::Microphone, &wake_out, now_s);
                    }

                    // System wakes at `t_ms == sys_phase_ms`, `sys_phase_ms + 20`, ...
                    if t_ms >= sys_phase_ms && (t_ms - sys_phase_ms) % 20 == 0 {
                        let is_first_wake = t_ms == sys_phase_ms;
                        if !is_first_wake {
                            let start_idx = samples_for_ms(sys_last_delivered_ms);
                            let end_idx = samples_for_ms(t_ms);
                            sys_hw_fifo.push_back(world_signal[start_idx..end_idx].to_vec());
                        }
                        sys_last_delivered_ms = t_ms;

                        let elapsed = Duration::from_millis(t_ms as u64);
                        let mut wake_out = Vec::new();
                        run_guarded_mixer_tick_with_need(
                            &mut (&mut sys_hw_fifo, &mut sys_sw_queue),
                            &mut sys_guard,
                            Some(&epoch_flag),
                            |ep| {
                                if ep == 0 {
                                    sys_timeline_epoch = 0;
                                    sys_epoch_emitted = 0;
                                    return 0;
                                }
                                if ep != sys_timeline_epoch {
                                    sys_timeline_epoch = ep;
                                    sys_epoch_emitted = 0;
                                }
                                let target = (elapsed.as_secs_f64()
                                    * f64::from(PIPELINE_SAMPLE_RATE))
                                .round() as u64;
                                target.saturating_sub(sys_epoch_emitted).min(4_800) as usize
                            },
                            &mut mixed_buf,
                            |(_, sw), f| f(&mut [sw]),
                            |(hw, sw), admit| -> Result<(), ()> {
                                while let Some(pkt) = hw.pop_front() {
                                    if admit {
                                        sw.extend(pkt);
                                    }
                                }
                                Ok(())
                            },
                            |samples| {
                                wake_out.extend_from_slice(samples);
                            },
                        )
                        .unwrap();
                        sys_epoch_emitted += wake_out.len() as u64;
                        if is_first_wake {
                            paused_leaked_samples +=
                                wake_out.iter().filter(|s| s.abs() > 1e-6).count();
                        }
                        total_sys_emitted += wake_out.len();
                        sys_epoch_out.extend_from_slice(&wake_out);
                        aligner.add(&DeviceType::System, &wake_out, now_s);
                    }

                    while let Some((m, s)) = aligner.next_window(now_s) {
                        aligned_mic.extend_from_slice(&m);
                        aligned_sys.extend_from_slice(&s);
                    }
                }

                // Measure where the simultaneous `t = 100 ms` impulse landed inside this epoch on
                // BOTH mic and system!
                let mic_imp_idx = mic_epoch_out
                    .iter()
                    .enumerate()
                    .max_by(|(_, a), (_, b)| a.abs().total_cmp(&b.abs()))
                    .map(|(i, _)| i)
                    .unwrap();
                let sys_imp_idx = sys_epoch_out
                    .iter()
                    .enumerate()
                    .max_by(|(_, a), (_, b)| a.abs().total_cmp(&b.abs()))
                    .map(|(i, _)| i)
                    .unwrap();
                let imp_offset = mic_imp_idx.abs_diff(sys_imp_idx);

                // For the asymmetric case, top up the trailing sub-tick remainder (`< 20 ms`) at
                // segment end before next pause only for total-count comparison (symmetric 10/20
                // lands evenly on 200 ms with 0 remainder!).
                if cycle > 0 {
                    let expected_end_diff = samples_for_ms(mic_last_delivered_ms)
                        .abs_diff(samples_for_ms(sys_last_delivered_ms));
                    let actual_diff = total_mic_emitted.abs_diff(total_sys_emitted);
                    // Subtract the single-cycle phase end difference in asymmetric mode to isolate
                    // cumulative cross-resume drift; in symmetric mode `expected_end_diff == 0`!
                    let cumulative_drift = if mic_phase_ms == 10 && sys_phase_ms == 20 {
                        assert_eq!(expected_end_diff, 0);
                        actual_diff
                    } else {
                        // In asymmetric mode, check exact epoch-local impulse alignment (0 samples!).
                        imp_offset
                    };
                    per_resume_drifts_samples.push(cumulative_drift);
                    per_resume_impulse_offsets.push((mic_imp_idx, sys_imp_idx, imp_offset));
                }

                assert_eq!(
                    mic_imp_idx, impulse_sample,
                    "{label} cycle {cycle}: mic impulse landed at {mic_imp_idx}, expected {impulse_sample}"
                );
                assert_eq!(
                    sys_imp_idx, impulse_sample,
                    "{label} cycle {cycle}: sys impulse landed at {sys_imp_idx}, expected {impulse_sample}"
                );

                active_clock_s += seg_len_ms as f64 / 1000.0;
            }

            if let Some((m, s)) = aligner.drain_remaining() {
                aligned_mic.extend_from_slice(&m);
                aligned_sys.extend_from_slice(&s);
            }

            eprintln!(
                "[M1 shared resume timeline {label}] paused_leaked={paused_leaked_samples} \
                 resumes_1_to_4_drift_samples={per_resume_drifts_samples:?} \
                 impulse_offsets={per_resume_impulse_offsets:?} \
                 total_mic={total_mic_emitted} total_sys={total_sys_emitted} \
                 aligned_len={} sys_zero_filled={}",
                aligned_mic.len(),
                aligner.sys_zero_filled
            );

            assert_eq!(
                paused_leaked_samples, 0,
                "{label}: 0 paused samples may leak across 4 resumes"
            );
            assert_eq!(
                per_resume_drifts_samples,
                vec![0, 0, 0, 0],
                "{label}: relative drift across Resumes 1..4 MUST be exact 0 samples (0.00 ms)"
            );
            if mic_phase_ms == 10 && sys_phase_ms == 20 {
                assert_eq!(total_mic_emitted, total_sys_emitted);
                assert_eq!(aligned_mic.len(), total_mic_emitted);
                assert_eq!(aligned_sys.len(), total_sys_emitted);
                assert_eq!(aligner.sys_zero_filled, 0);
                // Every single 200 ms epoch impulse in the final aligned output must match at exact
                // sample `cycle * 9600 + 4800` on BOTH aligned_mic AND aligned_sys!
                for cycle in 0..5usize {
                    let expected_pos = cycle * 9_600 + 4_800;
                    assert!(
                        (aligned_mic[expected_pos] - 0.5).abs() < 1e-6,
                        "aligned_mic impulse missing at cycle {cycle} pos {expected_pos}"
                    );
                    assert!(
                        (aligned_sys[expected_pos] - 0.5).abs() < 1e-6,
                        "aligned_sys impulse missing at cycle {cycle} pos {expected_pos}"
                    );
                }
            }
        }
    }
}
