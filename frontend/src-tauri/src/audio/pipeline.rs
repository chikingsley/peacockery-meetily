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
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

use super::aec::PipelineEchoCanceller;
use super::levels::{LevelMeter, LevelsCallback};
use super::mic_processing::MicProcessor;
use super::recording_state::{AudioChunk, DeviceType, RecordingState};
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

/// Turns the two asynchronous capture streams into equal windows.
///
/// The mic is the master clock: each window takes exactly one window of mic audio and the
/// same number of system samples. System audio is zero-filled only while its stream is idle
/// (or after a bounded wait), and trimmed only when its *unmatched* backlog exceeds 1.2 s ahead
/// of the mic. When the mic itself is idle (system-only recording, mic hot-swap) the system
/// stream drives the clock. Times are seconds on any monotonic clock, passed in so the logic is
/// testable.
pub struct AudioAligner {
    mic: VecDeque<f32>,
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

    pub fn add(&mut self, device_type: &DeviceType, samples: &[f32], now: f64) {
        match device_type {
            DeviceType::Microphone => {
                self.mic.extend(samples);
                self.mic_last = Some(now);
                if self.mic.len() > self.max_mic {
                    let excess = self.mic.len() - self.max_mic;
                    warn!(
                        "Mic buffer overflow, dropping the oldest {} samples",
                        excess
                    );
                    self.mic.drain(..excess);
                }
            }
            DeviceType::System => {
                self.sys.extend(samples);
                self.sys_last = Some(now);
                // Measure excess *unmatched* system backlog so legitimate matched `(mic, sys)`
                // bursts never trip the overflow trimmer.
                let unmatched = self.sys.len().saturating_sub(self.mic.len());
                if unmatched > self.max_sys {
                    let excess = unmatched - self.resync_sys;
                    self.sys_dropped += excess as u64;
                    warn!(
                        "System audio ran {:.2} s ahead of the mic; dropped the oldest {} samples to resync ({} dropped so far)",
                        unmatched as f64 / (self.window as f64 * 10.0),
                        excess,
                        self.sys_dropped
                    );
                    self.sys.drain(..excess);
                }
            }
        }
    }

    fn idle(&self, last: Option<f64>, now: f64) -> bool {
        now - last.unwrap_or(self.started) > IDLE_SECONDS
    }

    fn take(buffer: &mut VecDeque<f32>, size: usize) -> (Vec<f32>, usize) {
        let take = buffer.len().min(size);
        let mut window: Vec<f32> = buffer.drain(..take).collect();
        window.resize(size, 0.0);
        (window, size - take)
    }

    /// The next aligned `(mic, sys)` window, or `None` when it is not ready yet.
    pub fn next_window(&mut self, now: f64) -> Option<(Vec<f32>, Vec<f32>)> {
        let size = self.window;
        if self.mic.len() >= size {
            let sys_ready = self.sys.len() >= size;
            let stop_waiting =
                self.idle(self.sys_last, now) || self.mic.len() >= size + self.max_wait;
            if !sys_ready && !stop_waiting {
                return None;
            }
            let (mic, _) = Self::take(&mut self.mic, size);
            let (sys, filled) = Self::take(&mut self.sys, size);
            self.sys_zero_filled += filled as u64;
            return Some((mic, sys));
        }
        if self.sys.len() >= size && self.idle(self.mic_last, now) {
            let (mic, _) = Self::take(&mut self.mic, size);
            let (sys, _) = Self::take(&mut self.sys, size);
            return Some((mic, sys));
        }
        None
    }

    /// Drains any matched partial prefix (`min(mic.len(), sys.len())`) without padding either
    /// stream. Used at ordered stream-generation boundaries so old-generation audio finishes
    /// through the old AEC model before new-generation audio enters a fresh AEC model.
    pub fn drain_matched(&mut self) -> Option<(Vec<f32>, Vec<f32>)> {
        let len = self.mic.len().min(self.sys.len());
        if len == 0 {
            return None;
        }
        Some((
            self.mic.drain(..len).collect(),
            self.sys.drain(..len).collect(),
        ))
    }

    /// Whatever is left at stop, padded to a common length.
    pub fn drain_remaining(&mut self) -> Option<(Vec<f32>, Vec<f32>)> {
        let len = self.mic.len().max(self.sys.len());
        if len == 0 {
            return None;
        }
        Some((
            Self::take(&mut self.mic, len).0,
            Self::take(&mut self.sys, len).0,
        ))
    }

    /// Pads ONLY the discontinuity boundary *after* the last old-generation sample of `swapped`
    /// when the other stream kept advancing during a live device swap.
    ///
    /// Appends silence to the **back** of the swapped stream's queue (up to the other queue's
    /// length) — NEVER `push_front` before already-captured old speech — so chronological order
    /// is preserved (`old speech -> silence gap -> new speech`) while preventing negative skew on
    /// the replacement stream.
    pub fn pad_discontinuity_at_boundary(&mut self, swapped: &DeviceType) {
        match swapped {
            DeviceType::Microphone => {
                if self.mic.len() < self.sys.len() {
                    let diff = self.sys.len() - self.mic.len();
                    self.mic.extend(std::iter::repeat_n(0.0, diff));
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

/// Aligns mic and system audio, cancels acoustic echo when system audio is active, conditions
/// the mic downstream of AEC3, and feeds every output.
pub struct AudioPipeline {
    receiver: mpsc::UnboundedReceiver<AudioChunk>,
    sample_rate: u32,
    samples_out: u64,
    mic_stats: SourceStats,
    system_stats: SourceStats,
    aligner: AudioAligner,
    aec: Option<PipelineEchoCanceller>,
    aec_dsp_reset: Option<Arc<AtomicBool>>,
    mic_isolation: Option<Arc<AtomicBool>>,
    active_mic_is_headset: Option<Arc<AtomicBool>>,
    mic_processor: Option<MicProcessor>,
    mic_proc_sys_queue: VecDeque<f32>,
    seen_mic_generation: Option<u64>,
    seen_system_generation: Option<u64>,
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
        let mic_processor = config.enable_mic_processor.then(|| {
            MicProcessor::new(
                config
                    .mic_isolation
                    .clone()
                    .unwrap_or_else(|| Arc::new(AtomicBool::new(false))),
            )
        });
        let initial_bypass = config
            .mic_isolation
            .as_ref()
            .is_some_and(|f| f.load(Ordering::Relaxed))
            && config
                .active_mic_is_headset
                .as_ref()
                .is_some_and(|f| f.load(Ordering::Relaxed));
        let aec = config.enable_aec.then(|| {
            let mut canceller = PipelineEchoCanceller::new(sample_rate);
            if initial_bypass {
                let _ = canceller.set_bypass(true);
            }
            canceller
        });
        Self {
            receiver,
            sample_rate,
            samples_out: 0,
            mic_stats: SourceStats::default(),
            system_stats: SourceStats::default(),
            aligner: AudioAligner::new(sample_rate, 0.0),
            aec,
            aec_dsp_reset: config.aec_dsp_reset,
            mic_isolation: config.mic_isolation,
            active_mic_is_headset: config.active_mic_is_headset,
            mic_processor,
            mic_proc_sys_queue: VecDeque::with_capacity(960),
            seen_mic_generation: None,
            seen_system_generation: None,
            outputs,
            meter: LevelMeter::default(),
            clock: Instant::now(),
        }
    }

    fn now(&self) -> f64 {
        self.clock.elapsed().as_secs_f64()
    }

    fn should_bypass_aec(&self) -> bool {
        let isolated = self
            .mic_isolation
            .as_ref()
            .is_some_and(|f| f.load(Ordering::Relaxed));
        let is_headset = self
            .active_mic_is_headset
            .as_ref()
            .is_some_and(|f| f.load(Ordering::Relaxed));
        isolated && is_headset
    }

    fn sync_aec_bypass(&mut self) {
        let desired = self.should_bypass_aec();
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

    fn flush_and_reset_mic_processor(&mut self) {
        if self.mic_processor.is_none() {
            return;
        }
        self.emit_post_aec(&[], &[], true);
        if let Some(mp) = self.mic_processor.as_mut() {
            mp.reset_for_device_swap();
        }
        self.mic_proc_sys_queue.clear();
    }

    /// Handles per-source stream generation boundaries strictly in-band before ingesting `chunk`.
    /// Returns `false` if `chunk` came from an older superseded stream and should be ignored.
    fn handle_generation_boundary(
        &mut self,
        device_type: &DeviceType,
        generation: u64,
        now: f64,
    ) -> bool {
        let seen = match device_type {
            DeviceType::Microphone => &mut self.seen_mic_generation,
            DeviceType::System => &mut self.seen_system_generation,
        };
        match *seen {
            None => {
                *seen = Some(generation);
                return true;
            }
            Some(prev) if generation == prev => return true,
            Some(prev) if generation < prev => {
                warn!(
                    "Dropping stale {:?} audio chunk from generation {} (current {})",
                    device_type, generation, prev
                );
                return false;
            }
            Some(prev) => {
                info!(
                    "Detected {:?} stream swap boundary (generation {} -> {})",
                    device_type, prev, generation
                );
                *seen = Some(generation);
            }
        }

        // 1. Drain all complete aligned windows from the old generation first.
        while let Some((mic, sys)) = self.aligner.next_window(now) {
            self.process_window(&mic, &sys, false);
        }

        // 2. Only when AEC is enabled (Online/Phone): pad the discontinuity AFTER the last old
        //    sample of the swapped stream, drain remaining matched old/gap audio, and reset AEC
        //    at the exact boundary. InPerson mode never pads or shifts AudioAligner queues.
        if self.aec.is_some() {
            self.aligner.pad_discontinuity_at_boundary(device_type);
            while let Some((mic, sys)) = self.aligner.next_window(now) {
                self.process_window(&mic, &sys, false);
            }
            if let Some((mic, sys)) = self.aligner.drain_matched() {
                self.process_window(&mic, &sys, false);
            }
            // Clear any already-pending DSP reset since we are resetting cleanly right here.
            if let Some(flag) = self.aec_dsp_reset.as_ref() {
                flag.store(false, Ordering::Relaxed);
            }
            self.flush_and_reset_aec("stream swap generation boundary");
        }

        if *device_type == DeviceType::Microphone {
            self.flush_and_reset_mic_processor();
        }

        true
    }

    /// Runs until every sender of the capture channel is dropped, then drains the tail and
    /// closes every output (the saver's channel and the live taps).
    pub async fn run(mut self) -> PipelineStats {
        info!(
            "Audio pipeline started (aec={}, aec_bypass={}, mic_processor={})",
            self.aec.is_some(),
            self.aec
                .as_ref()
                .is_some_and(PipelineEchoCanceller::is_bypassed),
            self.mic_processor.is_some()
        );
        let mut idle_check = tokio::time::interval(IDLE_CHECK_INTERVAL);
        idle_check.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut last_report = 0.0;
        loop {
            let mut channel_closed = false;
            tokio::select! {
                chunk = self.receiver.recv() => match chunk {
                    Some(chunk) => {
                        let now = self.now();
                        if self.handle_generation_boundary(&chunk.device_type, chunk.generation, now) {
                            self.ingest_chunk(chunk, now);
                        }
                    }
                    None => channel_closed = true,
                },
                _ = idle_check.tick() => {}
            }
            if channel_closed {
                break;
            }
            if self
                .aec_dsp_reset
                .as_ref()
                .is_some_and(|flag| flag.swap(false, Ordering::AcqRel))
            {
                // DSP-only reset (AllSystem endpoint change, live isolation toggle, resume):
                // NEVER shifts or pads AudioAligner queues, and is a no-op in InPerson mode.
                self.flush_and_reset_aec("DSP-only reset");
            }
            let now = self.now();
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
            // Extract aligned windows incrementally after EVERY received chunk so bursts of
            // matched `(mic, sys)` pairs never accumulate past `max_sys`.
            while let Some((mic, sys)) = self.aligner.next_window(now) {
                self.process_window(&mic, &sys, false);
            }
        }
        // Always flush the causal AEC lookahead + Sonora internal delay + MicProcessor remainder,
        // even when the recording ended on an exact 100 ms window boundary.
        if let Some((mic, sys)) = self.aligner.drain_remaining() {
            self.process_window(&mic, &sys, true);
        } else {
            self.process_window(&[], &[], true);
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

    fn ingest_chunk(&mut self, chunk: AudioChunk, now: f64) {
        match chunk.device_type {
            DeviceType::Microphone => self.mic_stats.add(&chunk.data),
            DeviceType::System => self.system_stats.add(&chunk.data),
        }
        self.aligner.add(&chunk.device_type, &chunk.data, now);
    }

    /// One aligned window: `mic` and `sys` are equal-length mono 48 kHz.
    fn process_window(&mut self, mic: &[f32], sys: &[f32], is_final: bool) {
        self.sync_aec_bypass();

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
            };
            if sender.send(recording_chunk).is_err() {
                warn!("Recording saver channel closed; mixed audio dropped");
            }
        }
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
}
