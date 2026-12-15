//! From aligned 48 kHz windows to 100 ms s16le 16 kHz frames, one bounded channel per live
//! session. Runs on the pipeline task: it never blocks; a full channel drops the frame.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use log::{info, warn};
use peacockery_voice::{Channel, FRAME_SAMPLES};
use rubato::{FftFixedInOut, Resampler};
use tokio::sync::mpsc;

use crate::audio::pipeline::PIPELINE_SAMPLE_RATE;

/// Up to one minute of 100 ms PCM frames (1.92 MB per lane) for capture catch-up bursts.
pub const TAP_CHANNEL_FRAMES: usize = 600;
/// Input block for the 48 → 16 kHz resampler (100 ms).
const RESAMPLER_INPUT: usize = 4800;

/// One 100 ms frame of a live session.
#[derive(Debug, Clone)]
pub struct LiveFrame {
    pub samples: Vec<i16>,
    /// Recording-clock seconds at the end of the window this frame came from.
    pub end: f64,
}

impl LiveFrame {
    pub fn duration(&self) -> f64 {
        self.samples.len() as f64 / peacockery_voice::SAMPLE_RATE as f64
    }
}

struct Tap {
    channel: Channel,
    resampler: Option<FftFixedInOut<f32>>,
    input: Vec<f32>,
    output: Vec<f32>,
    /// Initial resampler filter-delay samples (16 kHz) to discard so output sample 0 aligns
    /// with input sample 0 at 0-sample lag.
    pending_trim: usize,
    /// Total real 48 kHz input samples pushed so far.
    total_in_samples: u64,
    /// Exact 16 kHz output sample cursor emitted so far (used for exact frame end timestamps).
    emitted_samples: u64,
    sender: mpsc::Sender<LiveFrame>,
    dropped: u64,
    /// Shared with the live manager: a dropped frame leaves a gap in the live transcript.
    incomplete: Arc<AtomicBool>,
}

#[allow(clippy::manual_is_multiple_of)]
fn samples_to_seconds(samples: u64) -> f64 {
    const SAMPLES_PER_DECISECOND: u64 = peacockery_voice::SAMPLE_RATE as u64 / 10;
    if samples % SAMPLES_PER_DECISECOND == 0 {
        (samples / SAMPLES_PER_DECISECOND) as f64 / 10.0
    } else {
        samples as f64 / f64::from(peacockery_voice::SAMPLE_RATE)
    }
}

impl Tap {
    fn push_resampled_output(&mut self, samples: &[f32]) {
        let skip = self.pending_trim.min(samples.len());
        self.pending_trim -= skip;
        if skip < samples.len() {
            self.output.extend_from_slice(&samples[skip..]);
        }
    }

    fn process_input_blocks(&mut self) -> bool {
        match self.resampler.as_mut() {
            Some(resampler) => {
                let mut produced_any = false;
                while self.input.len() >= resampler.input_frames_next() {
                    let needed = resampler.input_frames_next();
                    let block: Vec<f32> = self.input.drain(..needed).collect();
                    match resampler.process(&[block], None) {
                        Ok(out) => {
                            let skip = self.pending_trim.min(out[0].len());
                            self.pending_trim -= skip;
                            if skip < out[0].len() {
                                self.output.extend_from_slice(&out[0][skip..]);
                            }
                            produced_any = true;
                        }
                        Err(e) => {
                            warn!("Live resampler ({:?}) failed: {}", self.channel, e);
                            return false;
                        }
                    }
                }
                produced_any
            }
            None => {
                // Decimate by 3 with a 3-tap average when rubato could not be built.
                let usable = self.input.len() / 3 * 3;
                if usable == 0 {
                    return false;
                }
                let decimated: Vec<f32> = self
                    .input
                    .drain(..usable)
                    .collect::<Vec<_>>()
                    .chunks(3)
                    .map(|c| c.iter().sum::<f32>() / 3.0)
                    .collect();
                self.push_resampled_output(&decimated);
                true
            }
        }
    }

    fn drain_full_frames(&mut self) {
        while self.output.len() >= FRAME_SAMPLES {
            let frame: Vec<i16> = self.output.drain(..FRAME_SAMPLES).map(to_i16).collect();
            self.emitted_samples += FRAME_SAMPLES as u64;
            let end = samples_to_seconds(self.emitted_samples);
            self.send(LiveFrame {
                samples: frame,
                end,
            });
        }
    }

    fn push(&mut self, samples: &[f32]) {
        if samples.is_empty() {
            return;
        }
        self.total_in_samples += samples.len() as u64;
        self.input.extend_from_slice(samples);
        self.process_input_blocks();
        self.drain_full_frames();
    }

    fn flush_and_close(&mut self) {
        if self.total_in_samples == 0 {
            return;
        }
        let expected_out = (self.total_in_samples * u64::from(peacockery_voice::SAMPLE_RATE))
            .div_ceil(u64::from(PIPELINE_SAMPLE_RATE));

        if let Some(resampler) = self.resampler.as_ref() {
            let block_len = resampler.input_frames_next();
            while self.emitted_samples + (self.output.len() as u64) < expected_out {
                let rem = self.input.len() % block_len;
                let pad = if rem == 0 { block_len } else { block_len - rem };
                self.input.resize(self.input.len() + pad, 0.0);
                if !self.process_input_blocks() {
                    break;
                }
            }
        } else if !self.input.is_empty() {
            let avg = self.input.iter().sum::<f32>() / self.input.len() as f32;
            self.input.clear();
            self.push_resampled_output(&[avg]);
        }

        let allowed_remaining = expected_out.saturating_sub(self.emitted_samples) as usize;
        if self.output.len() > allowed_remaining {
            self.output.truncate(allowed_remaining);
        }

        self.drain_full_frames();
        if !self.output.is_empty() {
            let frame: Vec<i16> = self.output.drain(..).map(to_i16).collect();
            self.emitted_samples += frame.len() as u64;
            let end = samples_to_seconds(self.emitted_samples);
            self.send(LiveFrame {
                samples: frame,
                end,
            });
        }
    }

    fn send(&mut self, frame: LiveFrame) {
        match self.sender.try_send(frame) {
            Ok(()) => {}
            Err(mpsc::error::TrySendError::Full(_)) => {
                self.dropped += 1;
                if self.dropped == 1 {
                    self.incomplete.store(true, Ordering::SeqCst);
                    warn!(
                        "Live transcript incomplete ({:?}): the session fell behind and live audio was dropped",
                        self.channel
                    );
                }
                if self.dropped == 1 || self.dropped % 50 == 0 {
                    warn!(
                        "Live {:?} session is behind: {} frames dropped so far",
                        self.channel, self.dropped
                    );
                }
            }
            Err(mpsc::error::TrySendError::Closed(_)) => {}
        }
    }
}

fn to_i16(sample: f32) -> i16 {
    (sample.clamp(-1.0, 1.0) * i16::MAX as f32).round() as i16
}

/// The pipeline side of the live sessions.
pub struct LiveTaps {
    taps: Vec<Tap>,
}

impl LiveTaps {
    pub(crate) fn new(
        senders: Vec<(Channel, mpsc::Sender<LiveFrame>)>,
        incomplete: Arc<AtomicBool>,
    ) -> Self {
        let taps = senders
            .into_iter()
            .map(|(channel, sender)| {
                let resampler = FftFixedInOut::<f32>::new(
                    PIPELINE_SAMPLE_RATE as usize,
                    peacockery_voice::SAMPLE_RATE as usize,
                    RESAMPLER_INPUT,
                    1,
                )
                .map_err(|e| warn!("Live resampler unavailable, using plain decimation: {}", e))
                .ok();
                let pending_trim = resampler.as_ref().map_or(0, Resampler::output_delay);
                Tap {
                    channel,
                    resampler,
                    input: Vec::with_capacity(RESAMPLER_INPUT * 2),
                    output: Vec::with_capacity(FRAME_SAMPLES * 2),
                    pending_trim,
                    total_in_samples: 0,
                    emitted_samples: 0,
                    sender,
                    dropped: 0,
                    incomplete: incomplete.clone(),
                }
            })
            .collect();
        Self { taps }
    }

    /// One aligned 48 kHz window; `_end` is ignored in favor of the tap's exact emitted output
    /// sample cursor so every 100 ms live frame carries its true timeline end timestamp even
    /// across irregular post-DSP window sizes.
    pub fn push(&mut self, mic: &[f32], sys: &[f32], mixed: &[f32], _end: f64) {
        for tap in &mut self.taps {
            let samples = match tap.channel {
                Channel::Mic => mic,
                Channel::System => sys,
                Channel::Mixed => mixed,
            };
            tap.push(samples);
        }
    }

    /// End of audio: flush what the resamplers hold (including filter delay) and close every
    /// session's input.
    pub fn close(mut self) {
        for tap in &mut self.taps {
            tap.flush_and_close();
            if tap.dropped > 0 {
                info!(
                    "Live {:?} tap closed; {} frames dropped in total",
                    tap.channel, tap.dropped
                );
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_become_100_ms_16k_frames() {
        let (tx, mut rx) = mpsc::channel(TAP_CHANNEL_FRAMES);
        let mut taps = LiveTaps::new(vec![(Channel::Mic, tx)], Arc::default());
        let tone: Vec<f32> = (0..4800)
            .map(|i| (i as f32 * 440.0 * std::f32::consts::TAU / 48000.0).sin() * 0.5)
            .collect();
        for i in 0..10 {
            taps.push(&tone, &[0.0; 4800], &tone, (i + 1) as f64 * 0.1);
        }
        let mut frames = Vec::new();
        while let Ok(frame) = rx.try_recv() {
            frames.push(frame);
        }
        assert!(frames.len() >= 9, "got {} frames", frames.len());
        assert!(frames.iter().all(|f| f.samples.len() == FRAME_SAMPLES));
        let peak = frames
            .last()
            .unwrap()
            .samples
            .iter()
            .map(|s| s.unsigned_abs())
            .max()
            .unwrap();
        assert!(
            peak > 12000 && peak < 20000,
            "a 0.5 tone keeps its level, peak {}",
            peak
        );
        assert!(frames.windows(2).all(|w| w[0].end <= w[1].end));
    }

    #[test]
    fn stalled_session_preserves_a_capture_catch_up_burst_on_both_lanes() {
        let (mic_tx, mut mic) = mpsc::channel(TAP_CHANNEL_FRAMES);
        let (sys_tx, mut system) = mpsc::channel(TAP_CHANNEL_FRAMES);
        let incomplete = Arc::new(AtomicBool::new(false));
        let mut taps = LiveTaps::new(
            vec![(Channel::Mic, mic_tx), (Channel::System, sys_tx)],
            incomplete.clone(),
        );
        let window = [0.0; RESAMPLER_INPUT];
        for frame in 1..=570 {
            taps.push(&window, &window, &window, f64::from(frame) / 10.0);
        }
        taps.close();
        for rx in [&mut mic, &mut system] {
            for frame in 1..=570 {
                assert_eq!(rx.try_recv().unwrap().end, f64::from(frame) / 10.0);
            }
        }
        assert!(!incomplete.load(Ordering::SeqCst));
    }

    #[test]
    fn a_full_channel_drops_instead_of_blocking() {
        let (tx, _rx) = mpsc::channel(2);
        let incomplete = Arc::new(AtomicBool::new(false));
        let mut taps = LiveTaps::new(vec![(Channel::System, tx)], incomplete.clone());
        for i in 0..2 {
            taps.push(&[0.0; 4800], &[0.1; 4800], &[0.1; 4800], i as f64 * 0.1);
        }
        assert!(
            !incomplete.load(Ordering::SeqCst),
            "frames that fit are not a gap"
        );
        for i in 2..20 {
            taps.push(&[0.0; 4800], &[0.1; 4800], &[0.1; 4800], i as f64 * 0.1);
        }
        assert!(taps.taps[0].dropped >= 15);
        assert!(
            incomplete.load(Ordering::SeqCst),
            "a dropped frame marks the live transcript incomplete"
        );
    }

    #[test]
    fn irregular_chunks_emit_exact_100ms_timestamps_and_close_flushes_tail_impulse() {
        // 1. Irregular post-DSP chunk boundaries (`5280 + 4800 + 4800 + 4320` = 400 ms, which
        //    previously stamped `[0.11, 0.21, 0.31, 0.40]`) MUST emit exact `[0.1, 0.2, 0.3, 0.4]`,
        //    AND an impulse placed 400 samples before `close()` MUST survive in the flushed 16 kHz
        //    output instead of being trapped inside rubato's overlap-add delay buffer!
        let total = 4 * RESAMPLER_INPUT; // 19,200 samples = 400 ms at 48 kHz
        let impulse_48k = total - 400; // 400 samples before stop (18,800 -> ~6,267 at 16 kHz)
        let mut signal = vec![0.0f32; total];
        signal[impulse_48k] = 0.9;

        let (tx, mut rx) = mpsc::channel(TAP_CHANNEL_FRAMES);
        let mut taps = LiveTaps::new(vec![(Channel::Mic, tx)], Arc::default());
        let slices = [
            (&signal[0..5280], 0.11),
            (&signal[5280..10_080], 0.21),
            (&signal[10_080..14_880], 0.31),
            (&signal[14_880..19_200], 0.40),
        ];
        for (chunk, end) in slices {
            taps.push(chunk, chunk, chunk, end);
        }
        taps.close();

        let mut frames = Vec::new();
        while let Ok(frame) = rx.try_recv() {
            frames.push(frame);
        }
        let ends: Vec<f64> = frames.iter().map(|f| f.end).collect();
        eprintln!("[LiveTaps timestamps] ends={:?}", ends);
        assert_eq!(ends, vec![0.1, 0.2, 0.3, 0.4]);
        assert!(frames.iter().all(|f| f.samples.len() == FRAME_SAMPLES));

        let all_samples: Vec<i16> = frames
            .iter()
            .flat_map(|f| f.samples.iter().copied())
            .collect();
        assert_eq!(all_samples.len(), 4 * FRAME_SAMPLES);

        let (peak_idx, peak_val) = all_samples
            .iter()
            .enumerate()
            .max_by_key(|(_, s)| s.unsigned_abs())
            .map(|(i, &v)| (i, v))
            .unwrap();
        let expected_16k = impulse_48k / 3;
        eprintln!(
            "[LiveTaps tail impulse] expected_16k={} peak_idx={} err={} samples peak={}",
            expected_16k,
            peak_idx,
            peak_idx.abs_diff(expected_16k),
            peak_val
        );
        assert!(
            peak_val.unsigned_abs() > 5000,
            "impulse 400 samples before close() was lost (peak={peak_val})"
        );
        assert!(
            peak_idx.abs_diff(expected_16k) <= 4,
            "flushed impulse landed at {} instead of ~{} (err={} samples)",
            peak_idx,
            expected_16k,
            peak_idx.abs_diff(expected_16k)
        );
    }
}
