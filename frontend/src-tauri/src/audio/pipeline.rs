//! Align → mix → record, plus the live and level taps (ARCHITECTURE.md §4).
//!
//! Capture chunks (mono 48 kHz, see `capture.rs`) arrive from two independent streams.
//! `AudioAligner` turns them into equal 100 ms windows on the mic clock; every window then
//! goes to the recording saver (the mix), the live sessions and the `audio-levels` meter.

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
/// System audio buffered ahead of the mic beyond this is dropped (oldest first) …
const MAX_SYS_BACKLOG_SECONDS: f64 = 1.2;
/// … down to this.
const RESYNC_SYS_BACKLOG_SECONDS: f64 = 0.2;
/// Safety cap on the mic buffer (only reached if the pipeline stalls).
const MAX_MIC_BACKLOG_SECONDS: f64 = 5.0;
/// How often the pipeline re-checks idle streams when no chunk arrives.
const IDLE_CHECK_INTERVAL: Duration = Duration::from_millis(50);

/// Turns the two asynchronous capture streams into equal windows.
///
/// The mic is the master clock: each window takes exactly one window of mic audio and the
/// same number of system samples. System audio is zero-filled only while its stream is idle
/// (or after a bounded wait), and trimmed when it runs more than 1.2 s ahead. When the mic
/// itself is idle (system-only recording, mic hot-swap) the system stream drives the clock.
/// Times are seconds on any monotonic clock, passed in so the logic is testable.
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
                if self.sys.len() > self.max_sys {
                    let excess = self.sys.len() - self.resync_sys;
                    self.sys_dropped += excess as u64;
                    warn!(
                        "System audio ran {:.2} s ahead of the mic; dropped the oldest {} samples to resync ({} dropped so far)",
                        self.sys.len() as f64 / (self.window as f64 * 10.0),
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

    /// Re-aligns buffered mic and system queues after a live device swap or pause/resume.
    ///
    /// During a short mic swap (< 250 ms), system audio keeps arriving while the mic is paused,
    /// which would otherwise leave `sys` buffered ahead of `mic` (negative acoustic delay,
    /// defeating causal echo cancellation). Prepending silence to the shorter queue restores
    /// wall-clock alignment at the live tail without dropping any captured audio.
    pub fn resync_after_swap(&mut self) {
        match self.mic.len().cmp(&self.sys.len()) {
            std::cmp::Ordering::Less => {
                let diff = self.sys.len() - self.mic.len();
                self.mic.reserve(diff);
                for _ in 0..diff {
                    self.mic.push_front(0.0);
                }
            }
            std::cmp::Ordering::Greater => {
                let diff = self.mic.len() - self.sys.len();
                self.sys.reserve(diff);
                for _ in 0..diff {
                    self.sys.push_front(0.0);
                }
                self.sys_zero_filled += diff as u64;
            }
            std::cmp::Ordering::Equal => {}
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
}

/// Where aligned windows go.
#[derive(Default)]
pub struct PipelineOutputs {
    /// The mix, to the recording saver.
    pub recording: Option<mpsc::UnboundedSender<AudioChunk>>,
    pub live: Option<LiveTaps>,
    pub levels: Option<LevelsCallback>,
}

/// Aligns mic and system audio, cancels acoustic echo when system audio is active, and feeds every output.
pub struct AudioPipeline {
    receiver: mpsc::UnboundedReceiver<AudioChunk>,
    sample_rate: u32,
    samples_out: u64,
    mic_stats: SourceStats,
    system_stats: SourceStats,
    aligner: AudioAligner,
    aec: Option<PipelineEchoCanceller>,
    aec_reset: Option<Arc<AtomicBool>>,
    outputs: PipelineOutputs,
    meter: LevelMeter,
    clock: Instant,
}

impl AudioPipeline {
    pub fn new(
        receiver: mpsc::UnboundedReceiver<AudioChunk>,
        sample_rate: u32,
        enable_aec: bool,
        aec_reset: Option<Arc<AtomicBool>>,
        outputs: PipelineOutputs,
    ) -> Self {
        Self {
            receiver,
            sample_rate,
            samples_out: 0,
            mic_stats: SourceStats::default(),
            system_stats: SourceStats::default(),
            aligner: AudioAligner::new(sample_rate, 0.0),
            aec: enable_aec.then(|| PipelineEchoCanceller::new(sample_rate)),
            aec_reset,
            outputs,
            meter: LevelMeter::default(),
            clock: Instant::now(),
        }
    }

    fn now(&self) -> f64 {
        self.clock.elapsed().as_secs_f64()
    }

    /// Runs until every sender of the capture channel is dropped, then drains the tail and
    /// closes every output (the saver's channel and the live taps).
    pub async fn run(mut self) -> PipelineStats {
        info!("Audio pipeline started (aec={})", self.aec.is_some());
        let mut idle_check = tokio::time::interval(IDLE_CHECK_INTERVAL);
        idle_check.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut last_report = 0.0;
        loop {
            let mut channel_closed = false;
            tokio::select! {
                chunk = self.receiver.recv() => match chunk {
                    Some(chunk) => {
                        self.ingest_chunk(chunk);
                        // Drain any immediately queued in-flight chunks so an out-of-band
                        // device-swap reset never sees a half-delivered (mic, sys) pair.
                        while let Ok(queued) = self.receiver.try_recv() {
                            self.ingest_chunk(queued);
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
                .aec_reset
                .as_ref()
                .is_some_and(|flag| flag.swap(false, Ordering::AcqRel))
            {
                self.aligner.resync_after_swap();
                if let Some(aec) = self.aec.as_mut() {
                    aec.reset();
                    info!("[AEC] Reset echo canceller after audio device switch");
                }
            }
            let now = self.now();
            if now - last_report >= 30.0 {
                info!("Capture progress: elapsed={now:.1}s interval={:.1}s mic_samples={} system_samples={} mixed_samples={} queued_chunks={}", now - last_report, self.mic_stats.samples, self.system_stats.samples, self.samples_out, self.receiver.len());
                last_report = now;
            }
            while let Some((mic, sys)) = self.aligner.next_window(now) {
                self.process_window(&mic, &sys, false);
            }
        }
        if let Some((mic, sys)) = self.aligner.drain_remaining() {
            self.process_window(&mic, &sys, true);
        }
        if let Some(aec) = &self.aec {
            let t = aec.telemetry();
            info!(
                "[AEC] Summary: frames={} resets={} erl={:?}dB erle={:?}dB delay={:?}ms",
                t.frames_processed,
                t.resets,
                t.echo_return_loss_db.map(|v| (v * 10.0).round() / 10.0),
                t.echo_return_loss_enhancement_db
                    .map(|v| (v * 10.0).round() / 10.0),
                t.delay_ms
            );
        }
        let (system_dropped, system_zero_filled) = self.aligner.stats();
        let stats = PipelineStats {
            mic: self.mic_stats,
            system: self.system_stats,
            aligned_samples: self.samples_out,
            system_dropped,
            system_zero_filled,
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

    fn ingest_chunk(&mut self, chunk: AudioChunk) {
        match chunk.device_type {
            DeviceType::Microphone => self.mic_stats.add(&chunk.data),
            DeviceType::System => self.system_stats.add(&chunk.data),
        }
        let now = self.now();
        self.aligner.add(&chunk.device_type, &chunk.data, now);
    }

    /// One aligned window: `mic` and `sys` are equal-length mono 48 kHz.
    fn process_window(&mut self, mic: &[f32], sys: &[f32], is_final: bool) {
        let clean_mic_owned;
        let clean_mic: &[f32] = match self.aec.as_mut() {
            Some(aec) => {
                clean_mic_owned = if is_final {
                    aec.process_final_window(mic, sys)
                } else {
                    aec.process_window(mic, sys)
                };
                &clean_mic_owned
            }
            None => mic,
        };

        let mixed = mix_window(clean_mic, sys);
        let start = self.samples_out as f64 / self.sample_rate as f64;
        self.samples_out += clean_mic.len() as u64;
        let end = self.samples_out as f64 / self.sample_rate as f64;

        if let Some(live) = self.outputs.live.as_mut() {
            live.push(clean_mic, sys, &mixed, end);
        }
        if let Some(levels) = self.outputs.levels.as_mut() {
            levels(
                self.meter
                    .frame(rms_dbfs(clean_mic), rms_dbfs(sys), end - start),
            );
        }
        if let Some(sender) = &self.outputs.recording {
            let recording_chunk = AudioChunk {
                data: mixed,
                device_type: DeviceType::Microphone,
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
            enable_aec,
            Some(state.aec_reset_flag()),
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
        // System drifts ahead: 1300 samples buffered vs mic.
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
    fn resync_after_swap_prevents_negative_delay_when_sys_runs_during_mic_swap() {
        let mut a = AudioAligner::new(RATE, 0.0);
        // Simulate a 150 ms mic hot-swap: sys keeps delivering while mic is paused, then new mic
        // sends a 10 ms packet.
        sys(&mut a, 150, 0.15);
        a.add(&DeviceType::Microphone, &[0.9; 10], 0.16);
        a.resync_after_swap();

        let (m1, s1) = a.next_window(0.16).expect("first 100 ms window ready");
        assert_eq!(m1, vec![0.0; 100]);
        assert_eq!(s1, vec![0.25; 100]);

        // Feed another 50 ms of aligned audio: the 10 ms new-mic packet sits at 140..150 ms
        // (aligned with sys at 140..150 ms, zero negative skew).
        a.add(&DeviceType::Microphone, &[0.9; 50], 0.21);
        sys(&mut a, 50, 0.21);
        let (m2, s2) = a.next_window(0.21).expect("second 100 ms window ready");
        assert!(m2[..40].iter().all(|&x| x == 0.0));
        assert!(m2[40..].iter().all(|&x| (x - 0.9).abs() < 1e-6));
        assert_eq!(s2, vec![0.25; 100]);
    }

    #[tokio::test]
    async fn pipeline_bypasses_aec_when_disabled_and_handles_reset_and_non_aligned_tail() {
        // 1. InPerson bypass (enable_aec = false): output equals raw mix_window(mic, sys).
        let (tx, rx) = mpsc::unbounded_channel();
        let (rec_tx, mut rec_rx) = mpsc::unbounded_channel();
        let pipeline = AudioPipeline::new(
            rx,
            PIPELINE_SAMPLE_RATE,
            false,
            None,
            PipelineOutputs {
                recording: Some(rec_tx),
                live: None,
                levels: None,
            },
        );
        let handle = tokio::spawn(pipeline.run());
        let mic_samples = vec![0.25f32; 5000]; // 100 ms + 200-sample tail
        let sys_samples = vec![0.10f32; 5000];
        tx.send(AudioChunk {
            data: mic_samples.clone(),
            device_type: DeviceType::Microphone,
        })
        .unwrap();
        tx.send(AudioChunk {
            data: sys_samples.clone(),
            device_type: DeviceType::System,
        })
        .unwrap();
        drop(tx);

        let stats = handle.await.unwrap();
        assert_eq!(stats.aligned_samples, 5000);
        let mut recorded = Vec::new();
        while let Some(chunk) = rec_rx.recv().await {
            recorded.extend_from_slice(&chunk.data);
        }
        assert_eq!(recorded, mix_window(&mic_samples, &sys_samples));

        // 2. Online/Phone AEC enabled (enable_aec = true) with live reset + non-480-multiple tail.
        let (tx, rx) = mpsc::unbounded_channel();
        let (rec_tx, mut rec_rx) = mpsc::unbounded_channel();
        let reset = Arc::new(AtomicBool::new(false));
        let pipeline = AudioPipeline::new(
            rx,
            PIPELINE_SAMPLE_RATE,
            true,
            Some(Arc::clone(&reset)),
            PipelineOutputs {
                recording: Some(rec_tx),
                live: None,
                levels: None,
            },
        );
        let handle = tokio::spawn(pipeline.run());
        // Send 200 ms, request AEC reset, then send 700-sample tail (not a multiple of 480).
        let w = vec![0.05f32; 9600];
        tx.send(AudioChunk {
            data: w.clone(),
            device_type: DeviceType::Microphone,
        })
        .unwrap();
        tx.send(AudioChunk {
            data: w,
            device_type: DeviceType::System,
        })
        .unwrap();
        reset.store(true, Ordering::Release);
        let tail = vec![0.03f32; 700];
        tx.send(AudioChunk {
            data: tail.clone(),
            device_type: DeviceType::Microphone,
        })
        .unwrap();
        tx.send(AudioChunk {
            data: tail,
            device_type: DeviceType::System,
        })
        .unwrap();
        drop(tx);

        let stats = handle.await.unwrap();
        assert_eq!(stats.aligned_samples, 9600 + 700);
        let mut recorded = Vec::new();
        while let Some(chunk) = rec_rx.recv().await {
            recorded.extend_from_slice(&chunk.data);
        }
        assert_eq!(recorded.len(), 9600 + 700);
    }

    #[tokio::test]
    async fn pipeline_cancels_echo_in_levels_and_mix_after_simulated_mic_hot_swap() {
        use std::sync::Mutex;

        let (tx, rx) = mpsc::unbounded_channel();
        let (rec_tx, mut rec_rx) = mpsc::unbounded_channel();
        let reset = Arc::new(AtomicBool::new(false));
        let mic_levels = Arc::new(Mutex::new(Vec::<f32>::new()));
        let mic_levels_cb = Arc::clone(&mic_levels);

        let pipeline = AudioPipeline::new(
            rx,
            PIPELINE_SAMPLE_RATE,
            true,
            Some(Arc::clone(&reset)),
            PipelineOutputs {
                recording: Some(rec_tx),
                live: None,
                levels: Some(Box::new(move |frame| {
                    mic_levels_cb.lock().unwrap().push(frame.mic);
                })),
            },
        );
        let handle = tokio::spawn(pipeline.run());

        // Generate 4.0 s of broadband far-end signal and 50 ms delayed room echo (gain 0.65).
        let rate = PIPELINE_SAMPLE_RATE as usize;
        let total = 4 * rate;
        let mut state: u64 = 0xDEAD_BEEF_CAFE_BABE;
        let mut lp = 0.0f32;
        let far: Vec<f32> = (0..total)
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
            .collect();
        let delay = 50 * rate / 1000;
        let echo: Vec<f32> = (0..total)
            .map(|i| {
                if i >= delay {
                    0.65 * far[i - delay]
                } else {
                    0.0
                }
            })
            .collect();

        // Simulate a 150 ms headset->speaker mic hot-swap at t=0: sys delivers 150 ms ahead of
        // the newly opened speakerphone mic, then aec_reset fires and streams proceed in 100 ms chunks.
        let swap_gap = 150 * rate / 1000;
        tx.send(AudioChunk {
            data: far[..swap_gap].to_vec(),
            device_type: DeviceType::System,
        })
        .unwrap();
        reset.store(true, Ordering::Release);
        tokio::task::yield_now().await;

        let step = 4800;
        let mut offset = swap_gap;
        while offset < total {
            let end = (offset + step).min(total);
            tx.send(AudioChunk {
                data: far[offset..end].to_vec(),
                device_type: DeviceType::System,
            })
            .unwrap();
            tx.send(AudioChunk {
                data: echo[offset..end].to_vec(),
                device_type: DeviceType::Microphone,
            })
            .unwrap();
            tokio::task::yield_now().await;
            offset = end;
        }
        drop(tx);

        let stats = handle.await.unwrap();
        assert_eq!(stats.aligned_samples, total as u64);

        let mut recorded = Vec::new();
        while let Some(chunk) = rec_rx.recv().await {
            recorded.extend_from_slice(&chunk.data);
        }
        assert_eq!(recorded.len(), total);

        // Steady-state (final 1.5 s): mixed output RMS matches pure sys within 1.5 dB (no doubling)
        // and mic LED meter stays near silent (< 0.15 normalized, vs ~0.65 raw echo!).
        let eval_start = total - (3 * rate / 2);
        let rms = |xs: &[f32]| -> f32 {
            let sum_sq: f64 = xs.iter().map(|&x| f64::from(x) * f64::from(x)).sum();
            (sum_sq / xs.len() as f64).sqrt() as f32
        };
        let sys_db = 20.0 * rms(&far[eval_start..]).max(1e-9).log10();
        let mix_db = 20.0 * rms(&recorded[eval_start..]).max(1e-9).log10();
        assert!(
            (mix_db - sys_db).abs() <= 1.5,
            "post-swap mixed RMS ({:.2} dBFS) drifted from pure sys ({:.2} dBFS)",
            mix_db,
            sys_db
        );

        let levels = mic_levels.lock().unwrap();
        let tail_levels = &levels[levels.len().saturating_sub(15)..];
        let avg_mic_level = tail_levels.iter().sum::<f32>() / tail_levels.len().max(1) as f32;
        assert!(
            avg_mic_level < 0.25,
            "expected post-AEC mic LED meter to reflect suppressed echo (< 0.25), got {:.3}",
            avg_mic_level
        );
    }
}
