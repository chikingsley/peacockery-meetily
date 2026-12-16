//! Passive speaker voiceprint enrollment and open-set identification (live + post-call).
//!
//! Uses Peacockery Voice's `/v1/voiceprint` and `/v1/voiceprints/identify` endpoints
//! (WeSpeaker SimAM-ResNet100, 256-dim L2-normalized embeddings).

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use base64::Engine as _;
use chrono::Utc;
use peacockery_voice::{
    VoiceClient, VoiceprintCreateRequest, VoiceprintEntry, VoiceprintIdentifyRequest,
    VoiceprintMatchingOptions, VoiceprintSegment,
};
use regex::Regex;
use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;
use tauri::{AppHandle, Emitter, Manager};

use crate::audio::ffmpeg::{ffmpeg_command, spawn};
use crate::audio::journal::{AUDIO_FILE_NAME, CHECKPOINTS_DIR};
use crate::audio::pipeline::PIPELINE_SAMPLE_RATE;
use crate::database::repositories::meeting::MeetingsRepository;
use crate::recording_context::RecordingContext;
use crate::state::AppState;
use crate::voice::VoiceService;

pub const VOICEPRINT_MODEL: &str = "wespeaker-samresnet100-vb2";
pub const EVIDENCE_PREFIX: &str = "Voiceprint match";
pub const EVENT_SPEAKER_NAMES_UPDATED: &str = "speaker-names-updated";
pub const SYNCED_VOICEPRINTS_FILE: &str = "synced-voiceprints.json";

const TARGET_SAMPLE_RATE: u32 = 16_000;
const STRIDE_CHUNK_S: f64 = 4.0;
const OVERLAP_PAD_S: f64 = 0.15;
const MERGE_GAP_S: f64 = 0.20;
const MIN_CLEAN_SEG_S: f64 = 1.0;
const MIN_ENROLL_SPEECH_S: f64 = 12.0;
const MIN_IDENTIFY_SPEECH_S: f64 = 3.0;
const MIN_LIVE_PROBE_SPEECH_S: f64 = 12.0;
const LIVE_REPROBE_SPEECH_S: f64 = 30.0;
const MAX_ENROLL_SPEECH_S: f64 = 60.0;
const MAX_IDENTIFY_SPEECH_S: f64 = 40.0;

// Benchmark-calibrated open-set decision policy on real CICA calls (0% FAR).
const AUTO_THRESHOLD: f32 = 0.56;
const SUGGEST_THRESHOLD: f32 = 0.46;
const AUTO_MIN_MARGIN: f32 = 0.06;
const PRIOR_THRESHOLD: f32 = 0.50;
const PRIOR_MIN_MARGIN: f32 = 0.08;

/// Tracks the highest clean-speech tier (in seconds) already probed live per `(meeting_id, label)`.
static LIVE_PROBED_TIER: LazyLock<Mutex<HashMap<(String, String), u32>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

#[derive(Debug, Clone, Serialize)]
pub struct VoiceprintSuggestion {
    pub label: String,
    pub candidate_name: String,
    pub score: f64,
    pub margin: f64,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct EnrolledSpeakerSummary {
    pub name: String,
    pub meetings: usize,
    pub total_speech_seconds: f64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SyncedVoiceprintsFile {
    #[serde(default)]
    pub namespace: Option<String>,
    pub model: String,
    #[serde(default)]
    pub updated_at: Option<String>,
    #[serde(default)]
    pub speaker_count: usize,
    #[serde(default)]
    pub sample_count: usize,
    #[serde(default)]
    pub samples: Vec<SyncedVoiceprintSample>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SyncedVoiceprintSample {
    pub source_id: String,
    pub source_kind: String,
    pub speaker_label: String,
    pub speaker_name: String,
    #[serde(default)]
    pub speech_seconds: f64,
    #[serde(default)]
    pub updated_at: Option<String>,
    pub embedding: Vec<f32>,
}

#[derive(Debug, Clone, Serialize)]
pub struct VoiceprintStatus {
    pub model: String,
    pub total_samples: usize,
    pub local_speakers: usize,
    pub synced_speakers: usize,
    pub synced_samples: usize,
    pub synced_updated_at: Option<String>,
    pub enrolled_speakers: Vec<EnrolledSpeakerSummary>,
}

#[derive(Debug, Clone, Serialize)]
pub struct IdentifySummary {
    pub auto_named: usize,
    pub suggested: usize,
}

// ---------------------------------------------------------------------------
// Name canonicalization & overlap removal (pure, unit-tested)
// ---------------------------------------------------------------------------

fn company_suffix_re() -> &'static Regex {
    static RE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)\s*[\x{ff08}(]\s*cicahunt\w*\s*[\x{ff09})]\s*$")
            .expect("valid company suffix regex")
    });
    &RE
}

fn bracket_tag_re() -> &'static Regex {
    static RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\[[^\]]*\]").expect("valid bracket tag regex"));
    &RE
}

fn speech_token_re() -> &'static Regex {
    static RE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"[\u{3040}-\u{30ff}\u{3400}-\u{4dbf}\u{4e00}-\u{9fff}\u{f900}-\u{faff}\u{ac00}-\u{d7af}]|[^\u{3040}-\u{30ff}\u{3400}-\u{4dbf}\u{4e00}-\u{9fff}\u{f900}-\u{faff}\u{ac00}-\u{d7af}\W_]+(?:['’][^\u{3040}-\u{30ff}\u{3400}-\u{4dbf}\u{4e00}-\u{9fff}\u{f900}-\u{faff}\u{ac00}-\u{d7af}\W_]+)*",
        )
        .expect("valid speech token regex")
    });
    &RE
}

/// Count spoken alphanumeric/CJK tokens after stripping bracketed sound tags like `[laughing]`.
pub fn count_speech_tokens(text: &str) -> usize {
    let stripped = bracket_tag_re().replace_all(text, " ");
    speech_token_re().find_iter(&stripped).count()
}

/// Filter out sound-tag-only turns and stretched low-density non-speech spans (matching GMK `gallery_sync.py`).
pub fn is_usable_speech_turn(text: &str, duration_s: f64) -> bool {
    if !duration_s.is_finite() || duration_s <= 0.0 {
        return false;
    }
    let tokens = count_speech_tokens(text);
    if tokens == 0 {
        return false;
    }
    !(duration_s > 6.0 && (tokens as f64 / duration_s) < 0.4)
}

pub fn is_generic_speaker_label(label: &str) -> bool {
    let trimmed = label.trim();
    matches!(
        trimmed,
        "" | "Me" | "Them" | "Local speaker" | "Automated operator"
    ) || ["Speaker ", "Them ", "Local speaker "].iter().any(|p| {
        trimmed
            .strip_prefix(p)
            .is_some_and(|n| n.parse::<u32>().is_ok())
    })
}

const CHI_ALIASES: &[&str] = &[
    "chi",
    "chi ejimofor",
    "chibuzor",
    "chibuzor ejimofor",
    "simon",
    "simon peacocks",
];

fn is_chi_alias(lowered: &str) -> bool {
    CHI_ALIASES.contains(&lowered)
}

/// Normalize a raw display name into a canonical person name suitable for voiceprint grouping.
/// Returns `None` for generic labels or non-human audio (voicemails, screen readers).
pub fn canonical_person_name(raw: &str, self_canonical: Option<&str>) -> Option<String> {
    let stripped = company_suffix_re()
        .replace(raw.trim(), "")
        .trim()
        .to_string();
    if stripped.is_empty() || is_generic_speaker_label(&stripped) {
        return None;
    }
    let lowered = stripped.to_lowercase();
    if lowered.contains("voicemail")
        || lowered.contains("windows narrator")
        || lowered.contains("levitronix video")
        || lowered.contains("automated operator")
    {
        return None;
    }
    if is_chi_alias(&lowered) {
        return Some("Chi Ejimofor".to_string());
    }
    if let Some(raw_self) = self_canonical {
        let self_name = company_suffix_re()
            .replace(raw_self.trim(), "")
            .trim()
            .to_string();
        let self_low = self_name.to_lowercase();
        if !self_low.is_empty() && !is_generic_speaker_label(&self_name) {
            let resolved_self = if is_chi_alias(&self_low) {
                "Chi Ejimofor".to_string()
            } else {
                self_name
            };
            let resolved_self_low = resolved_self.to_lowercase();
            let self_first = resolved_self_low.split_whitespace().next().unwrap_or("");
            if lowered == self_low
                || lowered == resolved_self_low
                || (!self_first.is_empty() && lowered == self_first)
            {
                return Some(resolved_self);
            }
        }
    }
    Some(stripped)
}

fn resolve_self_canonical(me_label: &str) -> Option<String> {
    let cleaned = company_suffix_re()
        .replace(me_label.trim(), "")
        .trim()
        .to_string();
    if cleaned.is_empty() || is_generic_speaker_label(&cleaned) {
        None
    } else {
        Some(cleaned)
    }
}

fn merge_intervals(mut intervals: Vec<(f64, f64)>, merge_gap_s: f64) -> Vec<(f64, f64)> {
    intervals.retain(|(s, e)| e > s && s.is_finite() && e.is_finite());
    if intervals.is_empty() {
        return Vec::new();
    }
    intervals.sort_by(|a, b| a.0.total_cmp(&b.0).then_with(|| a.1.total_cmp(&b.1)));
    let mut merged = vec![intervals[0]];
    for (s, e) in intervals.into_iter().skip(1) {
        let last = merged.last_mut().unwrap();
        if s <= last.1 + merge_gap_s {
            last.1 = last.1.max(e);
        } else {
            merged.push((s, e));
        }
    }
    merged
}

fn subtract_intervals(base: &[(f64, f64)], blocked: &[(f64, f64)]) -> Vec<(f64, f64)> {
    if base.is_empty() || blocked.is_empty() {
        return base.to_vec();
    }
    let mut out = Vec::new();
    let mut b_idx = 0usize;
    for &(start, end) in base {
        let mut cursor = start;
        while b_idx < blocked.len() && blocked[b_idx].1 <= cursor {
            b_idx += 1;
        }
        let mut scan = b_idx;
        while scan < blocked.len() && blocked[scan].0 < end {
            let (bs, be) = blocked[scan];
            if bs > cursor {
                out.push((cursor, bs.min(end)));
            }
            cursor = cursor.max(be);
            if cursor >= end {
                break;
            }
            scan += 1;
        }
        if cursor < end {
            out.push((cursor, end));
        }
    }
    out
}

/// Remove intervals where any other speaker in the same recording source is active.
pub fn remove_overlaps(
    turns_by_label: &BTreeMap<String, Vec<(f64, f64)>>,
) -> BTreeMap<String, Vec<(f64, f64)>> {
    let mut out = BTreeMap::new();
    for (label, own) in turns_by_label {
        let base = merge_intervals(own.clone(), MERGE_GAP_S);
        let mut other = Vec::new();
        for (other_label, intervals) in turns_by_label {
            if other_label == label {
                continue;
            }
            for &(s, e) in intervals {
                if e > s {
                    other.push(((s - OVERLAP_PAD_S).max(0.0), e + OVERLAP_PAD_S));
                }
            }
        }
        let blocked = merge_intervals(other, 0.0);
        let clean: Vec<(f64, f64)> = subtract_intervals(&base, &blocked)
            .into_iter()
            .filter(|(s, e)| (e - s) >= MIN_CLEAN_SEG_S)
            .collect();
        out.insert(label.clone(), clean);
    }
    out
}

fn total_seconds(segments: &[(f64, f64)]) -> f64 {
    segments.iter().map(|(s, e)| (e - s).max(0.0)).sum()
}

pub fn l2_normalize(vec: &[f32]) -> Vec<f32> {
    let norm = vec
        .iter()
        .map(|x| (*x as f64) * (*x as f64))
        .sum::<f64>()
        .sqrt();
    if norm <= 1e-12 || !norm.is_finite() {
        return vec![0.0; vec.len()];
    }
    vec.iter().map(|x| (*x as f64 / norm) as f32).collect()
}

pub fn centroid(vectors: &[Vec<f32>]) -> Option<Vec<f32>> {
    let dim = vectors.first()?.len();
    if dim == 0 {
        return None;
    }
    let mut acc = vec![0.0f64; dim];
    let mut count = 0usize;
    for v in vectors {
        if v.len() != dim {
            continue;
        }
        let norm = l2_normalize(v);
        for (a, x) in acc.iter_mut().zip(norm.iter()) {
            *a += *x as f64;
        }
        count += 1;
    }
    if count == 0 {
        return None;
    }
    let mean: Vec<f32> = acc.into_iter().map(|s| (s / count as f64) as f32).collect();
    Some(l2_normalize(&mean))
}

// ---------------------------------------------------------------------------
// Audio slicing (live PCM journal OR finished MP4 via bundled ffmpeg)
// ---------------------------------------------------------------------------

fn encode_wav_16k_mono(samples: &[i16]) -> Vec<u8> {
    let data_bytes = (samples.len() * 2) as u32;
    let riff_size = 36u32.saturating_add(data_bytes);
    let mut buf = Vec::with_capacity(44 + data_bytes as usize);
    buf.extend_from_slice(b"RIFF");
    buf.extend_from_slice(&riff_size.to_le_bytes());
    buf.extend_from_slice(b"WAVE");
    buf.extend_from_slice(b"fmt ");
    buf.extend_from_slice(&16u32.to_le_bytes()); // PCM chunk size
    buf.extend_from_slice(&1u16.to_le_bytes()); // PCM format
    buf.extend_from_slice(&1u16.to_le_bytes()); // mono
    buf.extend_from_slice(&TARGET_SAMPLE_RATE.to_le_bytes());
    buf.extend_from_slice(&(TARGET_SAMPLE_RATE * 2).to_le_bytes()); // byte rate
    buf.extend_from_slice(&2u16.to_le_bytes()); // block align
    buf.extend_from_slice(&16u16.to_le_bytes()); // bits per sample
    buf.extend_from_slice(b"data");
    buf.extend_from_slice(&data_bytes.to_le_bytes());
    for &s in samples {
        buf.extend_from_slice(&s.to_le_bytes());
    }
    buf
}

fn find_finished_audio(folder: &Path) -> Option<PathBuf> {
    for name in [AUDIO_FILE_NAME, "audio.m4a", "audio.wav"] {
        let p = folder.join(name);
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

fn find_live_journal(folder: &Path) -> Option<PathBuf> {
    let p = folder.join(CHECKPOINTS_DIR).join("audio.s16le");
    p.is_file().then_some(p)
}

fn strided_subset<T: Copy>(items: &[T], count: usize) -> Vec<T> {
    if count >= items.len() {
        return items.to_vec();
    }
    if count == 0 || items.is_empty() {
        return Vec::new();
    }
    if count == 1 {
        return vec![items[items.len() / 2]];
    }
    let last = (items.len() - 1) as f64;
    let denom = (count - 1) as f64;
    let mut out = Vec::with_capacity(count);
    let mut prev_idx: Option<usize> = None;
    for i in 0..count {
        let idx = (((i as f64) * last / denom).round() as usize).min(items.len() - 1);
        if prev_idx != Some(idx) {
            out.push(items[idx]);
            prev_idx = Some(idx);
        }
    }
    out
}

/// Uniformly sample intervals across the full temporal span of `segments` up to `max_speech_s`.
pub fn select_strided_segments(segments: &[(f64, f64)], max_speech_s: f64) -> Vec<(f64, f64)> {
    if !max_speech_s.is_finite() || max_speech_s < MIN_CLEAN_SEG_S {
        return Vec::new();
    }
    let mut valid: Vec<(f64, f64)> = segments
        .iter()
        .copied()
        .filter(|&(s, e)| s.is_finite() && e.is_finite() && (e - s) >= MIN_CLEAN_SEG_S)
        .collect();
    if valid.is_empty() {
        return Vec::new();
    }
    valid.sort_by(|a, b| a.0.total_cmp(&b.0).then_with(|| a.1.total_cmp(&b.1)));

    if total_seconds(&valid) <= max_speech_s + 1e-6 {
        return valid;
    }

    // Break long spans into ~4s non-overlapping chunks so long monologues are sampled evenly.
    let mut candidates: Vec<(f64, f64)> = Vec::new();
    for (s, e) in valid {
        let mut cursor = s;
        while (e - cursor) >= STRIDE_CHUNK_S + MIN_CLEAN_SEG_S {
            candidates.push((cursor, cursor + STRIDE_CHUNK_S));
            cursor += STRIDE_CHUNK_S;
        }
        if (e - cursor) >= MIN_CLEAN_SEG_S {
            candidates.push((cursor, e));
        }
    }
    if candidates.is_empty() {
        return Vec::new();
    }

    let upper = candidates
        .len()
        .min((max_speech_s / MIN_CLEAN_SEG_S).ceil() as usize)
        .max(1);
    for count in (1..=upper).rev() {
        let subset = strided_subset(&candidates, count);
        if total_seconds(&subset) <= max_speech_s + 1e-6 {
            return merge_intervals(subset, 1e-6);
        }
    }

    let (s, e) = candidates[candidates.len() / 2];
    let clipped_end = e.min(s + max_speech_s);
    if (clipped_end - s) >= MIN_CLEAN_SEG_S {
        vec![(s, clipped_end)]
    } else {
        Vec::new()
    }
}

/// Read uniformly strided `[start, end]` intervals from the live 48 kHz mono s16le journal,
/// decimating 3:1 to 16 kHz mono PCM16 in memory (zero ffmpeg subprocess needed).
fn read_journal_segments_16k(
    journal_path: &Path,
    segments: &[(f64, f64)],
    max_speech_s: f64,
) -> Result<Vec<(Vec<i16>, f64)>, String> {
    let mut file = File::open(journal_path).map_err(|e| format!("open journal: {e}"))?;
    let file_len = file
        .metadata()
        .map_err(|e| format!("stat journal: {e}"))?
        .len();
    let total_48k_samples = file_len / 2;
    let factor = (PIPELINE_SAMPLE_RATE / TARGET_SAMPLE_RATE).max(1) as u64; // 3
    let audio_dur_s = total_48k_samples as f64 / f64::from(PIPELINE_SAMPLE_RATE);
    let clamped: Vec<(f64, f64)> = segments
        .iter()
        .copied()
        .map(|(s, e)| (s.clamp(0.0, audio_dur_s), e.clamp(0.0, audio_dur_s)))
        .collect();
    let chosen = select_strided_segments(&clamped, max_speech_s);

    let mut out = Vec::new();
    for (start_s, end_s) in chosen {
        let s_idx =
            ((start_s * f64::from(PIPELINE_SAMPLE_RATE)).round() as u64).min(total_48k_samples);
        let e_idx =
            ((end_s * f64::from(PIPELINE_SAMPLE_RATE)).round() as u64).min(total_48k_samples);
        if e_idx < s_idx + factor * u64::from(TARGET_SAMPLE_RATE) {
            continue;
        }
        let num_48k = ((e_idx - s_idx) / factor) * factor;
        let mut raw = vec![0u8; (num_48k * 2) as usize];
        file.seek(SeekFrom::Start(s_idx * 2))
            .map_err(|e| format!("seek journal: {e}"))?;
        file.read_exact(&mut raw)
            .map_err(|e| format!("read journal: {e}"))?;

        let out_len = (num_48k / factor) as usize;
        let mut pcm16 = Vec::with_capacity(out_len);
        let stride = (factor as usize) * 2;
        for chunk in raw.chunks_exact(stride) {
            let mut sum = 0i32;
            for pair in chunk.chunks_exact(2) {
                sum += i32::from(i16::from_le_bytes([pair[0], pair[1]]));
            }
            pcm16.push((sum / factor as i32) as i16);
        }
        let actual_s = pcm16.len() as f64 / f64::from(TARGET_SAMPLE_RATE);
        out.push((pcm16, actual_s));
    }
    Ok(out)
}

/// Decode a finished audio file to 16 kHz mono s16le via bundled ffmpeg in one streaming pass.
fn decode_audio_16k_pcm(audio_path: &Path) -> Result<Vec<i16>, String> {
    let mut cmd = ffmpeg_command().map_err(|e| e.to_string())?;
    cmd.arg("-i")
        .arg(audio_path)
        .args(["-vn", "-ac", "1", "-ar", "16000", "-f", "s16le", "pipe:1"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = spawn(&mut cmd).map_err(|e| format!("spawn ffmpeg: {e}"))?;
    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| "ffmpeg stdout unavailable".to_string())?;
    let mut raw = Vec::new();
    stdout
        .read_to_end(&mut raw)
        .map_err(|e| format!("read ffmpeg pcm: {e}"))?;
    let output = child
        .wait_with_output()
        .map_err(|e| format!("wait ffmpeg: {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("ffmpeg decode failed: {}", stderr.trim()));
    }
    let samples = raw
        .chunks_exact(2)
        .map(|b| i16::from_le_bytes([b[0], b[1]]))
        .collect();
    Ok(samples)
}

fn slice_pcm_segments(
    pcm: &[i16],
    segments: &[(f64, f64)],
    max_speech_s: f64,
) -> Vec<(Vec<i16>, f64)> {
    let audio_dur_s = pcm.len() as f64 / f64::from(TARGET_SAMPLE_RATE);
    let clamped: Vec<(f64, f64)> = segments
        .iter()
        .copied()
        .map(|(s, e)| (s.clamp(0.0, audio_dur_s), e.clamp(0.0, audio_dur_s)))
        .collect();
    let chosen = select_strided_segments(&clamped, max_speech_s);

    let mut out = Vec::new();
    for (start_s, end_s) in chosen {
        let s_idx = ((start_s * f64::from(TARGET_SAMPLE_RATE)).round() as usize).min(pcm.len());
        let e_idx = ((end_s * f64::from(TARGET_SAMPLE_RATE)).round() as usize).min(pcm.len());
        if e_idx.saturating_sub(s_idx) < TARGET_SAMPLE_RATE as usize {
            continue;
        }
        let slice = pcm[s_idx..e_idx].to_vec();
        let dur = slice.len() as f64 / f64::from(TARGET_SAMPLE_RATE);
        out.push((slice, dur));
    }
    out
}

/// Pack each speaker's uniformly strided speech segments into its own compact 16 kHz mono WAV
/// (base64) while decoding finished audio only once. Used with `/v1/voiceprint` enrollment so
/// every speaker benefits from server-side `consensus_trim=True`.
fn pack_each_speaker_to_wav_b64(
    folder: &Path,
    speaker_segments: &BTreeMap<String, Vec<(f64, f64)>>,
    max_speech_per_speaker_s: f64,
) -> Result<BTreeMap<String, (String, Vec<VoiceprintSegment>)>, String> {
    let finished = find_finished_audio(folder);
    let journal = if finished.is_none() {
        find_live_journal(folder)
    } else {
        None
    };

    let decoded_pcm = match &finished {
        Some(path) => Some(decode_audio_16k_pcm(path)?),
        None => None,
    };

    let gap_samples = (TARGET_SAMPLE_RATE as usize) / 10; // 100ms silence guard between clips
    let mut packed = BTreeMap::new();

    for (speaker, segs) in speaker_segments {
        let chunks = if let Some(pcm) = &decoded_pcm {
            slice_pcm_segments(pcm, segs, max_speech_per_speaker_s)
        } else if let Some(j_path) = &journal {
            read_journal_segments_16k(j_path, segs, max_speech_per_speaker_s)?
        } else {
            return Err("No meeting audio or live journal available".into());
        };

        let mut combined: Vec<i16> = Vec::new();
        let mut mapped_segs = Vec::new();
        for (chunk, dur) in chunks {
            if dur < MIN_CLEAN_SEG_S {
                continue;
            }
            let start_s = combined.len() as f64 / f64::from(TARGET_SAMPLE_RATE);
            combined.extend_from_slice(&chunk);
            let end_s = combined.len() as f64 / f64::from(TARGET_SAMPLE_RATE);
            mapped_segs.push(VoiceprintSegment {
                start: (start_s * 1000.0).round() / 1000.0,
                end: (end_s * 1000.0).round() / 1000.0,
            });
            combined.resize(combined.len() + gap_samples, 0);
        }
        if combined.len() >= TARGET_SAMPLE_RATE as usize && !mapped_segs.is_empty() {
            let wav = encode_wav_16k_mono(&combined);
            let b64 = base64::engine::general_purpose::STANDARD.encode(wav);
            packed.insert(speaker.clone(), (b64, mapped_segs));
        }
    }

    if packed.is_empty() {
        return Err("Insufficient clean audio segments".into());
    }
    Ok(packed)
}

/// Pack clean speech segments for 1..N speakers into ONE compact 16 kHz mono WAV (base64)
/// plus remapped contiguous timestamps per speaker.
fn pack_speakers_to_wav_b64(
    folder: &Path,
    speaker_segments: &BTreeMap<String, Vec<(f64, f64)>>,
    max_speech_per_speaker_s: f64,
) -> Result<(String, BTreeMap<String, Vec<VoiceprintSegment>>), String> {
    let finished = find_finished_audio(folder);
    let journal = if finished.is_none() {
        find_live_journal(folder)
    } else {
        None
    };

    let decoded_pcm = match &finished {
        Some(path) => Some(decode_audio_16k_pcm(path)?),
        None => None,
    };

    let mut combined: Vec<i16> = Vec::new();
    let mut remapped: BTreeMap<String, Vec<VoiceprintSegment>> = BTreeMap::new();
    let gap_samples = (TARGET_SAMPLE_RATE as usize) / 10; // 100ms silence guard between speakers

    for (speaker, segs) in speaker_segments {
        let chunks = if let Some(pcm) = &decoded_pcm {
            slice_pcm_segments(pcm, segs, max_speech_per_speaker_s)
        } else if let Some(j_path) = &journal {
            read_journal_segments_16k(j_path, segs, max_speech_per_speaker_s)?
        } else {
            return Err("No meeting audio or live journal available".into());
        };

        let mut mapped_segs = Vec::new();
        for (chunk, dur) in chunks {
            if dur < MIN_CLEAN_SEG_S {
                continue;
            }
            let start_s = combined.len() as f64 / f64::from(TARGET_SAMPLE_RATE);
            combined.extend_from_slice(&chunk);
            let end_s = combined.len() as f64 / f64::from(TARGET_SAMPLE_RATE);
            mapped_segs.push(VoiceprintSegment {
                start: (start_s * 1000.0).round() / 1000.0,
                end: (end_s * 1000.0).round() / 1000.0,
            });
            combined.resize(combined.len() + gap_samples, 0);
        }
        if !mapped_segs.is_empty() {
            remapped.insert(speaker.clone(), mapped_segs);
        }
    }

    if combined.len() < TARGET_SAMPLE_RATE as usize || remapped.is_empty() {
        return Err("Insufficient clean audio segments".into());
    }

    let wav = encode_wav_16k_mono(&combined);
    let b64 = base64::engine::general_purpose::STANDARD.encode(wav);
    Ok((b64, remapped))
}

// ---------------------------------------------------------------------------
// Synced gallery helpers & database helpers (gallery, samples, suggestions, meeting turns)
// ---------------------------------------------------------------------------

pub fn synced_voiceprints_path(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_data_dir()
        .ok()
        .map(|dir| dir.join(SYNCED_VOICEPRINTS_FILE))
}

fn load_synced_voiceprints(path: &Path) -> Option<SyncedVoiceprintsFile> {
    let bytes = match std::fs::read(path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return None,
        Err(e) => {
            log::warn!(
                "Unable to read synced voiceprints at {}: {e}",
                path.display()
            );
            return None;
        }
    };
    match serde_json::from_slice::<SyncedVoiceprintsFile>(&bytes) {
        Ok(parsed) if parsed.model == VOICEPRINT_MODEL => Some(parsed),
        Ok(parsed) => {
            log::debug!(
                "Ignoring synced voiceprints with model '{}' (expected '{VOICEPRINT_MODEL}')",
                parsed.model
            );
            None
        }
        Err(e) => {
            log::warn!(
                "Unable to parse synced voiceprints at {}: {e}",
                path.display()
            );
            None
        }
    }
}

fn map_synced_source_kind(source_kind: &str) -> (&str, bool) {
    match source_kind {
        "meetily-final" => ("final", true),
        "meetily-live" => ("live", false),
        other => (other, true),
    }
}

fn is_valid_embedding(vec: &[f32]) -> bool {
    if vec.len() != 256 {
        return false;
    }
    let mut norm_sq = 0.0f64;
    for &x in vec {
        if !x.is_finite() {
            return false;
        }
        norm_sq += f64::from(x) * f64::from(x);
    }
    norm_sq > 1e-24
}

async fn load_source_turns(
    pool: &SqlitePool,
    meeting_id: &str,
    source: &str,
) -> Result<BTreeMap<String, Vec<(f64, f64)>>, String> {
    let rows: Vec<(String, f64, f64, String)> = sqlx::query_as(
        "SELECT COALESCE((SELECT te.speaker FROM transcript_edits te WHERE te.transcript_id = t.id), t.speaker) AS eff,
                t.audio_start_time, t.audio_end_time, t.transcript
         FROM transcripts t
         WHERE t.meeting_id = ? AND t.source = ?
           AND t.speaker IS NOT NULL
           AND t.audio_start_time IS NOT NULL AND t.audio_end_time IS NOT NULL
           AND t.audio_end_time > t.audio_start_time
         ORDER BY t.audio_start_time ASC",
    )
    .bind(meeting_id)
    .bind(source)
    .fetch_all(pool)
    .await
    .map_err(|e| e.to_string())?;

    let mut turns: BTreeMap<String, Vec<(f64, f64)>> = BTreeMap::new();
    for (label, start, end, text) in rows {
        if !is_usable_speech_turn(&text, end - start) {
            continue;
        }
        turns.entry(label).or_default().push((start, end));
    }
    Ok(turns)
}

pub async fn build_enrolled_gallery(
    pool: &SqlitePool,
    self_canonical: Option<&str>,
    exclude_meeting_id: Option<&str>,
    synced_path: Option<&Path>,
) -> Result<Vec<VoiceprintEntry>, String> {
    let rows: Vec<(String, String, String, String, String)> = sqlx::query_as(
        "SELECT meeting_id, source, speaker_label, speaker_name, embedding_json
         FROM voiceprint_samples
         WHERE model = ?",
    )
    .bind(VOICEPRINT_MODEL)
    .fetch_all(pool)
    .await
    .map_err(|e| e.to_string())?;

    type MeetingVectors = HashMap<String, (bool, Vec<Vec<f32>>)>;
    // Group by canonical_name -> source_id -> (prefer 'final'/voicememos over 'live', list of embeddings).
    let mut by_person: BTreeMap<String, MeetingVectors> = BTreeMap::new();
    let mut local_keys: HashSet<(String, String, String)> = HashSet::new();
    let mut local_meeting_sources: HashSet<(String, String)> = HashSet::new();

    let insert_sample = |by_person: &mut BTreeMap<String, MeetingVectors>,
                         name: String,
                         source_id: String,
                         is_final: bool,
                         vec: Vec<f32>| {
        let per_meeting = by_person.entry(name).or_default();
        match per_meeting.get_mut(&source_id) {
            Some((existing_is_final, vecs)) => {
                if is_final && !*existing_is_final {
                    *existing_is_final = true;
                    vecs.clear();
                    vecs.push(vec);
                } else if is_final == *existing_is_final {
                    vecs.push(vec);
                }
            }
            None => {
                per_meeting.insert(source_id, (is_final, vec![vec]));
            }
        }
    };

    for (mid, source, speaker_label, raw_name, emb_json) in rows {
        local_keys.insert((mid.clone(), source.clone(), speaker_label));
        local_meeting_sources.insert((mid.clone(), source.clone()));
        if exclude_meeting_id.is_some_and(|ex| ex == mid) {
            continue;
        }
        let Some(name) = canonical_person_name(&raw_name, self_canonical) else {
            continue;
        };
        let Ok(vec) = serde_json::from_str::<Vec<f32>>(&emb_json) else {
            continue;
        };
        if !is_valid_embedding(&vec) {
            continue;
        }
        let is_final = source == "final";
        insert_sample(&mut by_person, name, mid, is_final, vec);
    }

    if let Some(synced) = synced_path.and_then(load_synced_voiceprints) {
        for sample in synced.samples {
            let (mapped_source, is_final) = map_synced_source_kind(&sample.source_kind);
            if local_keys.contains(&(
                sample.source_id.clone(),
                mapped_source.to_string(),
                sample.speaker_label.clone(),
            )) {
                continue;
            }
            if mapped_source == "live"
                && local_meeting_sources.contains(&(sample.source_id.clone(), "final".to_string()))
            {
                continue;
            }
            if exclude_meeting_id.is_some_and(|ex| ex == sample.source_id) {
                continue;
            }
            let Some(name) = canonical_person_name(&sample.speaker_name, self_canonical) else {
                continue;
            };
            if !is_valid_embedding(&sample.embedding) {
                continue;
            }
            insert_sample(
                &mut by_person,
                name,
                sample.source_id,
                is_final,
                sample.embedding,
            );
        }
    }

    let mut gallery = Vec::new();
    for (name, meetings) in by_person {
        let meeting_centroids: Vec<Vec<f32>> = meetings
            .into_values()
            .filter_map(|(_, vecs)| centroid(&vecs))
            .collect();
        if let Some(person_centroid) = centroid(&meeting_centroids) {
            gallery.push(VoiceprintEntry {
                id: Some(format!("vp:{}", name.to_lowercase())),
                label: name,
                voiceprint: person_centroid,
            });
        }
    }
    Ok(gallery)
}

pub async fn load_suggestions(
    pool: &SqlitePool,
    meeting_id: &str,
) -> Result<Vec<VoiceprintSuggestion>, String> {
    let rows: Vec<(String, String, f64, f64, String)> = sqlx::query_as(
        "SELECT label, candidate_name, score, margin, reason
         FROM voiceprint_suggestions
         WHERE meeting_id = ?
         ORDER BY score DESC",
    )
    .bind(meeting_id)
    .fetch_all(pool)
    .await
    .map_err(|e| e.to_string())?;

    let mut deduped = BTreeMap::<String, VoiceprintSuggestion>::new();
    for (label, candidate_name, score, margin, reason) in rows {
        deduped
            .entry(label.clone())
            .and_modify(|existing| {
                if score > existing.score {
                    *existing = VoiceprintSuggestion {
                        label: label.clone(),
                        candidate_name: candidate_name.clone(),
                        score,
                        margin,
                        reason: reason.clone(),
                    };
                }
            })
            .or_insert(VoiceprintSuggestion {
                label,
                candidate_name,
                score,
                margin,
                reason,
            });
    }
    Ok(deduped.into_values().collect())
}

async fn load_meeting_priors(
    pool: &SqlitePool,
    meeting_id: &str,
    folder: &Path,
    self_canonical: Option<&str>,
) -> (Vec<String>, Option<String>) {
    let mut priors = BTreeMap::<String, String>::new();
    if let Some(ctx) = RecordingContext::load(folder) {
        if let Some(event) = ctx.calendar_event {
            for person in event.invitees {
                if let Some(name) = canonical_person_name(&person.name, self_canonical) {
                    priors.entry(name.to_lowercase()).or_insert(name);
                }
            }
            if let Some(org) = event.organizer {
                if let Some(name) = canonical_person_name(&org.name, self_canonical) {
                    priors.entry(name.to_lowercase()).or_insert(name);
                }
            }
        }
    }
    let contact: Option<Option<String>> =
        sqlx::query_scalar("SELECT name FROM call_destinations WHERE meeting_id = ? LIMIT 1")
            .bind(meeting_id)
            .fetch_optional(pool)
            .await
            .ok()
            .flatten();
    let contact_name = contact
        .flatten()
        .and_then(|c| canonical_person_name(&c, self_canonical));
    if let Some(ref c) = contact_name {
        priors.entry(c.to_lowercase()).or_insert_with(|| c.clone());
    }
    (priors.into_values().collect(), contact_name)
}

// ---------------------------------------------------------------------------
// Core enrollment & identification flows
// ---------------------------------------------------------------------------

async fn upsert_sample(
    pool: &SqlitePool,
    meeting_id: &str,
    source: &str,
    speaker_label: &str,
    canonical_name: &str,
    embedding: &[f32],
    speech_seconds: f64,
) -> Result<(), String> {
    let emb_json = serde_json::to_string(embedding).map_err(|e| e.to_string())?;
    sqlx::query(
        "INSERT INTO voiceprint_samples
            (meeting_id, source, speaker_label, speaker_name, model, embedding_json, speech_seconds, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(meeting_id, source, speaker_label) DO UPDATE SET
            speaker_name = excluded.speaker_name,
            model = excluded.model,
            embedding_json = excluded.embedding_json,
            speech_seconds = excluded.speech_seconds,
            updated_at = excluded.updated_at",
    )
    .bind(meeting_id)
    .bind(source)
    .bind(speaker_label)
    .bind(canonical_name)
    .bind(VOICEPRINT_MODEL)
    .bind(emb_json)
    .bind(speech_seconds)
    .bind(Utc::now().to_rfc3339())
    .execute(pool)
    .await
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Enroll all manual-named clusters matching `target_name` (or all manual-named clusters when `None`)
/// in one meeting, skipping clusters already enrolled unless `force` is true.
pub async fn enroll_meeting_manual_speakers(
    pool: &SqlitePool,
    client: &VoiceClient,
    meeting_id: &str,
    self_canonical: Option<&str>,
    only_name: Option<&str>,
    force: bool,
) -> Result<usize, String> {
    let Some(meeting) = MeetingsRepository::get(pool, meeting_id)
        .await
        .map_err(|e| e.to_string())?
    else {
        return Ok(0);
    };
    let Some(folder_str) = meeting.folder_path else {
        return Ok(0);
    };
    let folder = PathBuf::from(&folder_str);
    if find_finished_audio(&folder).is_none() && find_live_journal(&folder).is_none() {
        return Ok(0);
    }

    // Prefer 'final' if manual labels exist for final, else also consider 'live'.
    let manual_rows: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT source, label, name FROM speaker_names WHERE meeting_id = ? AND manual = 1",
    )
    .bind(meeting_id)
    .fetch_all(pool)
    .await
    .map_err(|e| e.to_string())?;
    if manual_rows.is_empty() {
        return Ok(0);
    }

    let has_final_manual = manual_rows.iter().any(|(s, _, _)| s == "final");
    let chosen_source = if has_final_manual { "final" } else { "live" };

    let existing: HashSet<String> = if force {
        HashSet::new()
    } else {
        sqlx::query_scalar::<_, String>(
            "SELECT speaker_label FROM voiceprint_samples WHERE meeting_id = ? AND source = ? AND model = ?",
        )
        .bind(meeting_id)
        .bind(chosen_source)
        .bind(VOICEPRINT_MODEL)
        .fetch_all(pool)
        .await
        .map_err(|e| e.to_string())?
        .into_iter()
        .collect()
    };

    let all_turns = load_source_turns(pool, meeting_id, chosen_source).await?;
    let clean_turns = remove_overlaps(&all_turns);

    let mut targets: BTreeMap<String, (String, Vec<(f64, f64)>)> = BTreeMap::new();
    for (src, label, raw_name) in manual_rows {
        if src != chosen_source {
            continue;
        }
        if let Some(filter_name) = only_name {
            if raw_name.trim() != filter_name.trim() {
                continue;
            }
        }
        if existing.contains(&label) {
            continue;
        }
        let Some(canonical) = canonical_person_name(&raw_name, self_canonical) else {
            continue;
        };
        if let Some(segs) = clean_turns.get(&label) {
            if total_seconds(segs) >= MIN_ENROLL_SPEECH_S {
                targets.insert(label, (canonical, segs.clone()));
            }
        }
    }

    if targets.is_empty() {
        return Ok(0);
    }

    let folder_for_pack = folder.clone();
    let seg_map: BTreeMap<String, Vec<(f64, f64)>> = targets
        .iter()
        .map(|(k, (_, v))| (k.clone(), v.clone()))
        .collect();
    let packed = tokio::task::spawn_blocking(move || {
        pack_each_speaker_to_wav_b64(&folder_for_pack, &seg_map, MAX_ENROLL_SPEECH_S)
    })
    .await
    .map_err(|e| format!("join pack: {e}"))??;

    // Enroll every target speaker through `/v1/voiceprint` so server-side `consensus_trim=True`
    // filters acoustic outlier windows consistently regardless of speaker count.
    let mut enrolled = 0usize;
    let mut last_err: Option<String> = None;
    for (label, (canonical, _)) in targets {
        let Some((wav_b64, segs)) = packed.get(&label) else {
            continue;
        };
        let req = VoiceprintCreateRequest {
            audio_base64: Some(wav_b64.clone()),
            segments: Some(segs.clone()),
            max_speech_seconds: Some(MAX_ENROLL_SPEECH_S as f32),
            ..Default::default()
        };
        match client.create_voiceprint(&req).await {
            Ok(resp) => {
                if resp.voiceprint.len() == 256 && resp.speech_seconds > 0.0 {
                    upsert_sample(
                        pool,
                        meeting_id,
                        chosen_source,
                        &label,
                        &canonical,
                        &resp.voiceprint,
                        resp.speech_seconds,
                    )
                    .await?;
                    enrolled += 1;
                }
            }
            Err(e) => {
                let msg = format!("voiceprint enroll ({label}): {e}");
                log::warn!("{msg} in {meeting_id}");
                last_err = Some(msg);
            }
        }
    }

    if enrolled == 0 {
        if let Some(err) = last_err {
            return Err(err);
        }
    }

    Ok(enrolled)
}

/// Identify unnamed speakers in `meeting_id` for `source` ('live' or 'final').
pub async fn identify_meeting(
    pool: &SqlitePool,
    client: &VoiceClient,
    meeting_id: &str,
    source: &str,
    self_canonical: Option<&str>,
    synced_path: Option<&Path>,
    is_live_probe: bool,
) -> Result<IdentifySummary, String> {
    let Some(meeting) = MeetingsRepository::get(pool, meeting_id)
        .await
        .map_err(|e| e.to_string())?
    else {
        return Ok(IdentifySummary {
            auto_named: 0,
            suggested: 0,
        });
    };
    let Some(folder_str) = meeting.folder_path else {
        return Ok(IdentifySummary {
            auto_named: 0,
            suggested: 0,
        });
    };
    let folder = PathBuf::from(&folder_str);
    if find_finished_audio(&folder).is_none() && find_live_journal(&folder).is_none() {
        return Ok(IdentifySummary {
            auto_named: 0,
            suggested: 0,
        });
    }

    let gallery = build_enrolled_gallery(pool, self_canonical, None, synced_path).await?;
    if gallery.is_empty() {
        return Ok(IdentifySummary {
            auto_named: 0,
            suggested: 0,
        });
    }

    let all_turns = load_source_turns(pool, meeting_id, source).await?;
    if all_turns.is_empty() {
        return Ok(IdentifySummary {
            auto_named: 0,
            suggested: 0,
        });
    }
    let clean_turns = remove_overlaps(&all_turns);

    // Already named speakers (both manual=1 and already-confirmed auto names).
    let named_rows: Vec<(String, String, i64)> = sqlx::query_as(
        "SELECT label, name, manual FROM speaker_names WHERE meeting_id = ? AND source = ?",
    )
    .bind(meeting_id)
    .bind(source)
    .fetch_all(pool)
    .await
    .map_err(|e| e.to_string())?;
    let named_map: HashMap<String, (String, bool)> = named_rows
        .into_iter()
        .map(|(l, n, m)| (l, (n, m != 0)))
        .collect();

    let min_speech = if is_live_probe {
        MIN_LIVE_PROBE_SPEECH_S
    } else {
        MIN_IDENTIFY_SPEECH_S
    };

    let mut probe_map: BTreeMap<String, Vec<(f64, f64)>> = BTreeMap::new();
    for (label, segs) in &clean_turns {
        if !is_generic_speaker_label(label) {
            continue;
        }
        if named_map.contains_key(label) {
            continue;
        }
        let secs = total_seconds(segs);
        if secs < min_speech {
            continue;
        }
        if is_live_probe {
            let tier = if secs >= LIVE_REPROBE_SPEECH_S {
                30
            } else {
                12
            };
            let already = LIVE_PROBED_TIER
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .get(&(meeting_id.to_string(), label.clone()))
                .copied()
                .unwrap_or(0);
            if already >= tier {
                continue;
            }
        }
        probe_map.insert(label.clone(), segs.clone());
    }

    if probe_map.is_empty() {
        return Ok(IdentifySummary {
            auto_named: 0,
            suggested: 0,
        });
    }

    // Record live probe tiers before network call so transient retries don't spam every tick.
    if is_live_probe {
        let mut guard = LIVE_PROBED_TIER.lock().unwrap_or_else(|p| p.into_inner());
        for (label, segs) in &probe_map {
            let tier = if total_seconds(segs) >= LIVE_REPROBE_SPEECH_S {
                30
            } else {
                12
            };
            guard.insert((meeting_id.to_string(), label.clone()), tier);
        }
    }

    let (priors, call_contact) =
        load_meeting_priors(pool, meeting_id, &folder, self_canonical).await;

    let folder_for_pack = folder.clone();
    let probe_clone = probe_map.clone();
    let (wav_b64, remapped) = tokio::task::spawn_blocking(move || {
        pack_speakers_to_wav_b64(&folder_for_pack, &probe_clone, MAX_IDENTIFY_SPEECH_S)
    })
    .await
    .map_err(|e| format!("join pack: {e}"))??;

    // Exclude already-named people in this meeting from stealing another speaker slot.
    let used_names: HashSet<String> = named_map
        .values()
        .filter_map(|(n, _)| canonical_person_name(n, self_canonical))
        .map(|n| n.to_lowercase())
        .collect();
    let available_gallery: Vec<VoiceprintEntry> = gallery
        .into_iter()
        .filter(|e| !used_names.contains(&e.label.to_lowercase()))
        .collect();

    if available_gallery.is_empty() {
        return Ok(IdentifySummary {
            auto_named: 0,
            suggested: 0,
        });
    }

    let req = VoiceprintIdentifyRequest {
        audio_base64: Some(wav_b64),
        segments_by_speaker: Some(remapped),
        voiceprints: available_gallery,
        matching: Some(VoiceprintMatchingOptions {
            threshold: Some(AUTO_THRESHOLD),
            suggestion_threshold: Some(SUGGEST_THRESHOLD),
            min_margin: Some(AUTO_MIN_MARGIN),
            prior_labels: priors.clone(),
            prior_threshold: Some(PRIOR_THRESHOLD),
            prior_min_margin: Some(PRIOR_MIN_MARGIN),
            exclusive: Some(true),
        }),
        max_speech_seconds: Some(MAX_IDENTIFY_SPEECH_S as f32),
        include_embeddings: Some(false),
        remove_speaker_overlaps: Some(false),
        ..Default::default()
    };

    let resp = client
        .identify_voiceprints(&req)
        .await
        .map_err(|e| format!("voiceprint identify: {e}"))?;

    let mut auto_named = 0usize;
    let mut suggested = 0usize;
    let mut now_named: HashMap<String, String> =
        named_map.into_iter().map(|(l, (n, _))| (l, n)).collect();
    let now = Utc::now().to_rfc3339();

    for spk in &resp.speakers {
        let Some(matched_label) = spk.matched_label.as_deref() else {
            continue;
        };
        let score = spk.score.unwrap_or(0.0);
        let margin = spk.margin.unwrap_or(0.0);

        if spk.tier == "auto" {
            let evidence = format!("{EVIDENCE_PREFIX} ({:.0}%)", score * 100.0);
            let res = sqlx::query(
                "INSERT INTO speaker_names(meeting_id, source, label, name, evidence, manual)
                 VALUES(?, ?, ?, ?, ?, 0)
                 ON CONFLICT(meeting_id, source, label) DO UPDATE SET
                   name = excluded.name,
                   evidence = excluded.evidence
                 WHERE speaker_names.manual = 0",
            )
            .bind(meeting_id)
            .bind(source)
            .bind(&spk.speaker)
            .bind(matched_label)
            .bind(&evidence)
            .execute(pool)
            .await
            .map_err(|e| e.to_string())?;
            if res.rows_affected() > 0 {
                auto_named += 1;
                now_named.insert(spk.speaker.clone(), matched_label.to_string());
                let _ = sqlx::query(
                    "DELETE FROM voiceprint_suggestions WHERE meeting_id = ? AND source = ? AND label = ?",
                )
                .bind(meeting_id)
                .bind(source)
                .bind(&spk.speaker)
                .execute(pool)
                .await;
            }
        } else if spk.tier == "suggest" {
            sqlx::query(
                "INSERT INTO voiceprint_suggestions(meeting_id, source, label, candidate_name, score, margin, reason, updated_at)
                 VALUES(?, ?, ?, ?, ?, ?, 'voiceprint', ?)
                 ON CONFLICT(meeting_id, source, label) DO UPDATE SET
                   candidate_name = excluded.candidate_name,
                   score = excluded.score,
                   margin = excluded.margin,
                   reason = excluded.reason,
                   updated_at = excluded.updated_at",
            )
            .bind(meeting_id)
            .bind(source)
            .bind(&spk.speaker)
            .bind(matched_label)
            .bind(score)
            .bind(margin)
            .bind(&now)
            .execute(pool)
            .await
            .map_err(|e| e.to_string())?;
            suggested += 1;
        }
    }

    // Two-speaker elimination bonus: if exactly 2 active speakers exist, one is self,
    // the other is unnamed without a voiceprint suggestion, and calendar/call_destination
    // gives exactly 1 other candidate, surface them as a 1-click suggestion chip.
    let active_labels: Vec<&String> = clean_turns
        .iter()
        .filter(|(_, segs)| total_seconds(segs) >= 2.0)
        .map(|(l, _)| l)
        .collect();
    if active_labels.len() == 2 {
        let self_is_named = self_canonical.is_some_and(|me| {
            now_named.values().any(|n| {
                canonical_person_name(n, self_canonical).is_some_and(|c| c.eq_ignore_ascii_case(me))
            })
        });
        let unnamed: Vec<&String> = active_labels
            .iter()
            .copied()
            .filter(|l| !now_named.contains_key(*l))
            .collect();
        if self_is_named && unnamed.len() == 1 {
            let other_label = unnamed[0];
            let has_vp_suggestion = resp
                .speakers
                .iter()
                .any(|s| &s.speaker == other_label && s.tier != "none");
            if !has_vp_suggestion {
                let non_self_priors: Vec<&String> = priors
                    .iter()
                    .filter(|p| self_canonical.is_none_or(|me| !p.eq_ignore_ascii_case(me)))
                    .collect();
                let candidate = if non_self_priors.len() == 1 {
                    Some((non_self_priors[0].as_str(), "calendar_elimination"))
                } else {
                    call_contact.as_deref().map(|c| (c, "call_contact"))
                };
                if let Some((cand_name, reason)) = candidate {
                    sqlx::query(
                        "INSERT INTO voiceprint_suggestions(meeting_id, source, label, candidate_name, score, margin, reason, updated_at)
                         VALUES(?, ?, ?, ?, 0.0, 0.0, ?, ?)
                         ON CONFLICT(meeting_id, source, label) DO NOTHING",
                    )
                    .bind(meeting_id)
                    .bind(source)
                    .bind(other_label)
                    .bind(cand_name)
                    .bind(reason)
                    .bind(&now)
                    .execute(pool)
                    .await
                    .map_err(|e| e.to_string())?;
                    suggested += 1;
                }
            }
        }
    }

    Ok(IdentifySummary {
        auto_named,
        suggested,
    })
}

fn emit_updated(app: &AppHandle, meeting_id: &str) {
    let _ = app.emit(
        EVENT_SPEAKER_NAMES_UPDATED,
        serde_json::json!({ "meeting_id": meeting_id }),
    );
}

// ---------------------------------------------------------------------------
// App hooks & background worker
// ---------------------------------------------------------------------------

/// Spawn passive enrollment + re-identification after a manual speaker rename.
pub fn spawn_on_speaker_renamed(app: AppHandle, meeting_id: String, new_name: String) {
    tauri::async_runtime::spawn(async move {
        let pool = app.state::<AppState>().db_manager.pool().clone();
        let voice = app.state::<VoiceService>();
        let self_name = resolve_self_canonical(&voice.settings().me_label);
        let Ok(client) = voice.client() else {
            return;
        };

        // Remove stale suggestions on newly renamed labels.
        let _ = sqlx::query(
            "DELETE FROM voiceprint_suggestions
             WHERE meeting_id = ? AND label IN (
               SELECT label FROM speaker_names WHERE meeting_id = ? AND name = ? AND manual = 1
             )",
        )
        .bind(&meeting_id)
        .bind(&meeting_id)
        .bind(&new_name)
        .execute(&pool)
        .await;

        match enroll_meeting_manual_speakers(
            &pool,
            &client,
            &meeting_id,
            self_name.as_deref(),
            Some(&new_name),
            true,
        )
        .await
        {
            Ok(n) if n > 0 => {
                log::info!("Enrolled {n} voiceprint sample(s) for '{new_name}' from {meeting_id}");
            }
            Ok(_) => {}
            Err(e) => log::warn!("Passive voiceprint enrollment skipped for {meeting_id}: {e}"),
        }

        // Re-check unnamed speakers in the same meeting (unlocks 2-speaker elimination & newly enrolled voices).
        let synced_path = synced_voiceprints_path(&app);
        for src in ["final", "live"] {
            if let Ok(summary) = identify_meeting(
                &pool,
                &client,
                &meeting_id,
                src,
                self_name.as_deref(),
                synced_path.as_deref(),
                false,
            )
            .await
            {
                if summary.auto_named > 0 || summary.suggested > 0 {
                    emit_updated(&app, &meeting_id);
                }
            }
        }
    });
}

/// Run voiceprint identification right after a final transcript is saved (before auto-summary).
pub async fn identify_after_final(app: &AppHandle, pool: &SqlitePool, meeting_id: &str) {
    let voice = app.state::<VoiceService>();
    let self_name = resolve_self_canonical(&voice.settings().me_label);
    let Ok(client) = voice.client() else {
        return;
    };
    let synced_path = synced_voiceprints_path(app);
    match identify_meeting(
        pool,
        &client,
        meeting_id,
        "final",
        self_name.as_deref(),
        synced_path.as_deref(),
        false,
    )
    .await
    {
        Ok(summary) => {
            if summary.auto_named > 0 || summary.suggested > 0 {
                log::info!(
                    "Voiceprints final ID for {meeting_id}: {} auto-named, {} suggested",
                    summary.auto_named,
                    summary.suggested
                );
                emit_updated(app, meeting_id);
            }
        }
        Err(e) => log::warn!("Voiceprints final ID skipped for {meeting_id}: {e}"),
    }
}

async fn run_backfill_once(
    pool: &SqlitePool,
    client: &VoiceClient,
    self_canonical: Option<&str>,
) -> Result<usize, String> {
    let meeting_ids: Vec<String> = sqlx::query_scalar(
        "SELECT DISTINCT m.id
         FROM meetings m
         JOIN speaker_names sn ON sn.meeting_id = m.id
         WHERE sn.manual = 1 AND m.status != 'recording' AND m.folder_path IS NOT NULL
         ORDER BY m.created_at DESC
         LIMIT 80",
    )
    .fetch_all(pool)
    .await
    .map_err(|e| e.to_string())?;

    let mut total = 0usize;
    for mid in meeting_ids {
        match enroll_meeting_manual_speakers(pool, client, &mid, self_canonical, None, false).await
        {
            Ok(n) => total += n,
            Err(e) => log::debug!("Backfill skipped {mid}: {e}"),
        }
    }
    Ok(total)
}

/// Start background live speaker identification and one-time historical backfill.
pub fn start(app: &AppHandle) {
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        // Let startup and DB recovery settle before backfill.
        tokio::time::sleep(Duration::from_secs(8)).await;
        let mut backfilled = false;

        loop {
            let pool = handle.state::<AppState>().db_manager.pool().clone();
            let voice = handle.state::<VoiceService>();
            let self_name = resolve_self_canonical(&voice.settings().me_label);

            if let Ok(client) = voice.client() {
                if !backfilled {
                    match run_backfill_once(&pool, &client, self_name.as_deref()).await {
                        Ok(n) => {
                            backfilled = true;
                            if n > 0 {
                                log::info!("Voiceprint backfill enrolled {n} historical sample(s)");
                            }
                        }
                        Err(e) => log::warn!("Voiceprint backfill deferred: {e}"),
                    }
                }

                // Live in-meeting voiceprint identification while recording.
                if let Ok(Some(recording_id)) = sqlx::query_scalar::<_, String>(
                    "SELECT id FROM meetings WHERE status = 'recording' ORDER BY created_at DESC LIMIT 1",
                )
                .fetch_optional(&pool)
                .await
                {
                    let synced_path = synced_voiceprints_path(&handle);
                    match identify_meeting(
                        &pool,
                        &client,
                        &recording_id,
                        "live",
                        self_name.as_deref(),
                        synced_path.as_deref(),
                        true,
                    )
                    .await
                    {
                        Ok(summary) if summary.auto_named > 0 || summary.suggested > 0 => {
                            log::info!(
                                "Live voiceprints for {recording_id}: {} auto-named, {} suggested",
                                summary.auto_named,
                                summary.suggested
                            );
                            emit_updated(&handle, &recording_id);
                        }
                        Ok(_) => {}
                        Err(e) => log::debug!("Live voiceprint probe skipped: {e}"),
                    }
                }
            }

            tokio::time::sleep(Duration::from_secs(15)).await;
        }
    });
}

// ---------------------------------------------------------------------------
// Tauri commands
// ---------------------------------------------------------------------------

pub async fn compute_voiceprint_status(
    pool: &SqlitePool,
    self_canonical: Option<&str>,
    synced_path: Option<&Path>,
) -> Result<VoiceprintStatus, String> {
    let rows: Vec<(String, String, String, String, f64)> = sqlx::query_as(
        "SELECT meeting_id, source, speaker_label, speaker_name, speech_seconds
         FROM voiceprint_samples
         WHERE model = ?",
    )
    .bind(VOICEPRINT_MODEL)
    .fetch_all(pool)
    .await
    .map_err(|e| e.to_string())?;

    let mut total_samples = 0usize;
    let mut local_keys: HashSet<(String, String, String)> = HashSet::new();
    let mut local_meeting_sources: HashSet<(String, String)> = HashSet::new();
    let mut local_speakers_set: HashSet<String> = HashSet::new();
    let mut by_name: BTreeMap<String, (HashSet<String>, f64)> = BTreeMap::new();

    for (mid, source, speaker_label, raw_name, secs) in rows {
        local_keys.insert((mid.clone(), source.clone(), speaker_label));
        local_meeting_sources.insert((mid.clone(), source));
        total_samples += 1;
        if let Some(name) = canonical_person_name(&raw_name, self_canonical) {
            local_speakers_set.insert(name.clone());
            let entry = by_name.entry(name).or_default();
            entry.0.insert(mid);
            entry.1 += secs;
        }
    }

    let mut synced_speakers_set: HashSet<String> = HashSet::new();
    let mut synced_samples = 0usize;
    let mut synced_updated_at: Option<String> = None;

    if let Some(synced) = synced_path.and_then(load_synced_voiceprints) {
        synced_updated_at = synced.updated_at;
        for sample in synced.samples {
            if !is_valid_embedding(&sample.embedding) {
                continue;
            }
            let Some(name) = canonical_person_name(&sample.speaker_name, self_canonical) else {
                continue;
            };
            synced_samples += 1;
            synced_speakers_set.insert(name.clone());

            let (mapped_source, _) = map_synced_source_kind(&sample.source_kind);
            if local_keys.contains(&(
                sample.source_id.clone(),
                mapped_source.to_string(),
                sample.speaker_label.clone(),
            )) {
                continue;
            }
            if mapped_source == "live"
                && local_meeting_sources.contains(&(sample.source_id.clone(), "final".to_string()))
            {
                continue;
            }
            total_samples += 1;
            let entry = by_name.entry(name).or_default();
            entry.0.insert(sample.source_id);
            entry.1 += sample.speech_seconds;
        }
    }

    let enrolled_speakers = by_name
        .into_iter()
        .map(|(name, (mids, secs))| EnrolledSpeakerSummary {
            name,
            meetings: mids.len(),
            total_speech_seconds: (secs * 10.0).round() / 10.0,
        })
        .collect();
    Ok(VoiceprintStatus {
        model: VOICEPRINT_MODEL.to_string(),
        total_samples,
        local_speakers: local_speakers_set.len(),
        synced_speakers: synced_speakers_set.len(),
        synced_samples,
        synced_updated_at,
        enrolled_speakers,
    })
}

#[tauri::command]
pub async fn voiceprint_status(app: AppHandle) -> Result<VoiceprintStatus, String> {
    let pool = app.state::<AppState>().db_manager.pool().clone();
    let self_name = resolve_self_canonical(&app.state::<VoiceService>().settings().me_label);
    let synced_path = synced_voiceprints_path(&app);
    compute_voiceprint_status(&pool, self_name.as_deref(), synced_path.as_deref()).await
}

#[tauri::command]
pub async fn backfill_voiceprints(app: AppHandle) -> Result<VoiceprintStatus, String> {
    let pool = app.state::<AppState>().db_manager.pool().clone();
    let voice = app.state::<VoiceService>();
    let self_name = resolve_self_canonical(&voice.settings().me_label);
    let client = voice.client()?;
    let _ = run_backfill_once(&pool, &client, self_name.as_deref()).await?;
    voiceprint_status(app).await
}

#[tauri::command]
pub async fn identify_meeting_speakers(
    app: AppHandle,
    meeting_id: String,
    source: Option<String>,
) -> Result<IdentifySummary, String> {
    let pool = app.state::<AppState>().db_manager.pool().clone();
    let voice = app.state::<VoiceService>();
    let self_name = resolve_self_canonical(&voice.settings().me_label);
    let client = voice.client()?;
    let src = source.as_deref().unwrap_or("final");
    let synced_path = synced_voiceprints_path(&app);
    let summary = identify_meeting(
        &pool,
        &client,
        &meeting_id,
        src,
        self_name.as_deref(),
        synced_path.as_deref(),
        false,
    )
    .await?;
    if summary.auto_named > 0 || summary.suggested > 0 {
        emit_updated(&app, &meeting_id);
    }
    Ok(summary)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonicalizes_self_and_strips_company_suffix() {
        assert_eq!(
            canonical_person_name("Chibuzor Ejimofor (Cicahuntek)", Some("Chi Ejimofor")),
            Some("Chi Ejimofor".into())
        );
        assert_eq!(
            canonical_person_name("Chi", Some("Chi Ejimofor")),
            Some("Chi Ejimofor".into())
        );
        assert_eq!(
            canonical_person_name("Chi Ejimofor", Some("Chi")),
            Some("Chi Ejimofor".into())
        );
        assert_eq!(
            canonical_person_name("Chibuzor Ejimofor", Some("Chi")),
            Some("Chi Ejimofor".into())
        );
        assert_eq!(
            canonical_person_name("Chibuzor Ejimofor (Cicahuntek)", Some("Chi")),
            Some("Chi Ejimofor".into())
        );
        assert_eq!(
            canonical_person_name("Chi Ejimofor", Some("Me")),
            Some("Chi Ejimofor".into())
        );
        assert_eq!(
            canonical_person_name("Chi Ejimofor", None),
            Some("Chi Ejimofor".into())
        );
        assert_eq!(
            canonical_person_name("Chibuzor Ejimofor", None),
            Some("Chi Ejimofor".into())
        );
        assert_eq!(
            canonical_person_name("Chi", Some("Me")),
            Some("Chi Ejimofor".into())
        );
        assert_eq!(
            canonical_person_name("Chi", None),
            Some("Chi Ejimofor".into())
        );
        assert_eq!(
            canonical_person_name("Chibuzor", None),
            Some("Chi Ejimofor".into())
        );
        assert_eq!(
            canonical_person_name("Simon", Some("Me")),
            Some("Chi Ejimofor".into())
        );
        assert_eq!(
            canonical_person_name("Simon Peacocks", None),
            Some("Chi Ejimofor".into())
        );
        assert_eq!(
            canonical_person_name("Archie Chen", Some("Chi")),
            Some("Archie Chen".into())
        );
        assert_eq!(
            canonical_person_name("Chi", Some("Archie Chen")),
            Some("Chi Ejimofor".into())
        );
        assert_eq!(
            canonical_person_name(
                "Watson Tseng \u{ff08}Cicahuntek\u{ff09}",
                Some("Chi Ejimofor")
            ),
            Some("Watson Tseng".into())
        );
        assert_eq!(
            canonical_person_name("Speaker 1", Some("Chi Ejimofor")),
            None
        );
        assert_eq!(
            canonical_person_name("Kurt (voicemail greeting)", Some("Chi Ejimofor")),
            None
        );
    }

    #[test]
    fn removes_crosstalk_overlaps_with_guard_padding() {
        let mut turns = BTreeMap::new();
        turns.insert("Speaker 1".into(), vec![(0.0, 6.0)]);
        turns.insert("Speaker 2".into(), vec![(2.0, 3.0)]);
        let clean = remove_overlaps(&turns);
        let s1 = &clean["Speaker 1"];
        assert_eq!(s1.len(), 2);
        assert!((s1[0].0 - 0.0).abs() < 1e-6);
        assert!((s1[0].1 - 1.85).abs() < 1e-6);
        assert!((s1[1].0 - 3.15).abs() < 1e-6);
        assert!((s1[1].1 - 6.0).abs() < 1e-6);
        assert!(clean["Speaker 2"].is_empty());
    }

    #[test]
    fn reads_and_decimates_live_48k_journal_to_16k_wav() {
        let dir = tempfile::tempdir().unwrap();
        let ckpt = dir.path().join(CHECKPOINTS_DIR);
        std::fs::create_dir_all(&ckpt).unwrap();
        let journal = ckpt.join("audio.s16le");
        // Write 5 seconds of constant amplitude 12000 at 48 kHz mono s16le.
        let total = (PIPELINE_SAMPLE_RATE as usize) * 5;
        let mut bytes = Vec::with_capacity(total * 2);
        for _ in 0..total {
            bytes.extend_from_slice(&12000i16.to_le_bytes());
        }
        std::fs::write(&journal, &bytes).unwrap();

        let mut segs = BTreeMap::new();
        segs.insert("Speaker 1".into(), vec![(0.5, 3.0)]);
        let (b64, remapped) = pack_speakers_to_wav_b64(dir.path(), &segs, 10.0).unwrap();
        let wav = base64::engine::general_purpose::STANDARD
            .decode(b64)
            .unwrap();
        assert_eq!(&wav[0..4], b"RIFF");
        assert_eq!(&wav[8..12], b"WAVE");
        assert_eq!(remapped["Speaker 1"].len(), 1);
        assert!((remapped["Speaker 1"][0].end - 2.5).abs() < 0.02);
    }

    #[tokio::test]
    async fn gallery_averages_per_meeting_centroids_and_prefers_final() {
        let pool = crate::database::test_pool().await;
        sqlx::raw_sql(
            "INSERT INTO meetings(id,title,status) VALUES ('m1','A','stopped'),('m2','B','stopped');",
        )
        .execute(&pool)
        .await
        .unwrap();

        let mut v1 = vec![0.0f32; 256];
        v1[0] = 1.0;
        let mut v2 = vec![0.0f32; 256];
        v2[1] = 1.0;
        let mut v_live_noise = vec![0.0f32; 256];
        v_live_noise[2] = 1.0;

        upsert_sample(&pool, "m1", "live", "S1", "Chi", &v_live_noise, 20.0)
            .await
            .unwrap();
        upsert_sample(&pool, "m1", "final", "S1", "Chi Ejimofor", &v1, 30.0)
            .await
            .unwrap();
        upsert_sample(&pool, "m2", "final", "S2", "Chibuzor Ejimofor", &v2, 25.0)
            .await
            .unwrap();

        let gallery = build_enrolled_gallery(&pool, Some("Chi Ejimofor"), None, None)
            .await
            .unwrap();
        assert_eq!(gallery.len(), 1);
        assert_eq!(gallery[0].label, "Chi Ejimofor");
        // Final beats live in m1, so dim 2 (live noise) is 0.0 and dim 0 == dim 1 == sqrt(0.5).
        assert!(gallery[0].voiceprint[2].abs() < 1e-6);
        assert!((gallery[0].voiceprint[0] - std::f32::consts::FRAC_1_SQRT_2).abs() < 1e-5);
        assert!((gallery[0].voiceprint[1] - std::f32::consts::FRAC_1_SQRT_2).abs() < 1e-5);
    }

    #[test]
    fn filters_low_density_and_sound_tag_turns() {
        // Stretched backchannels & sound-tag-only spans must be dropped.
        assert!(!is_usable_speech_turn("Yeah.", 38.3));
        assert!(!is_usable_speech_turn("[laughing]", 17.0));
        assert!(!is_usable_speech_turn("[door closing]", 2.0));
        assert!(!is_usable_speech_turn(
            "Okay. [door closing] In the small room.",
            43.0
        ));
        assert!(!is_usable_speech_turn("嗯。", 10.0));
        assert!(!is_usable_speech_turn("Normal text", 0.0));

        // Short real turns (<= 6s) and dense longer English & CJK turns must be kept.
        assert!(is_usable_speech_turn("Yeah.", 1.5));
        assert!(is_usable_speech_turn(
            "We're confirming the revised quote today.",
            3.5
        ));
        assert!(is_usable_speech_turn(
            "We're confirming the revised quote today and sending the updated spreadsheet shortly.",
            8.0
        ));
        assert!(is_usable_speech_turn("你好，今天我們確認一下報價。", 8.0));
    }

    #[tokio::test]
    async fn load_source_turns_filters_unusable_speech_turns() {
        let pool = crate::database::test_pool().await;
        sqlx::raw_sql(
            "INSERT INTO meetings(id,title,status) VALUES ('m1','A','stopped');
             INSERT INTO transcripts(id,meeting_id,source,speaker,transcript,audio_start_time,audio_end_time) VALUES
               ('t1','m1','final','Speaker 1','Yeah.',0.0,38.3),
               ('t2','m1','final','Speaker 1','[laughing]',40.0,57.0),
               ('t3','m1','final','Speaker 1','Okay. [door closing] In the small room.',60.0,103.0),
               ('t4','m1','final','Speaker 1','Let us review the shipment schedule for next Tuesday.',110.0,115.0);",
        )
        .execute(&pool)
        .await
        .unwrap();

        let turns = load_source_turns(&pool, "m1", "final").await.unwrap();
        assert_eq!(turns.get("Speaker 1"), Some(&vec![(110.0, 115.0)]));
    }

    #[test]
    fn strided_pcm_slicing_spreads_across_early_mid_and_late_segments() {
        // 180 seconds of 16 kHz audio split into three amplitude-tagged zones:
        // early [0..60s] = 1000, mid [60..120s] = 2000, late [120..180s] = 3000.
        let sr = TARGET_SAMPLE_RATE as usize;
        let mut pcm = vec![0i16; sr * 180];
        pcm[..sr * 60].fill(1000);
        pcm[sr * 60..sr * 120].fill(2000);
        pcm[sr * 120..].fill(3000);

        let segments = vec![
            (0.0, 12.0),
            (20.0, 32.0),
            (40.0, 52.0),
            (65.0, 77.0),
            (85.0, 97.0),
            (105.0, 117.0),
            (125.0, 137.0),
            (145.0, 157.0),
            (165.0, 177.0),
        ]; // 108s total clean speech across early, mid, late
        let chunks = slice_pcm_segments(&pcm, &segments, 60.0);
        let total_s: f64 = chunks.iter().map(|(_, dur)| *dur).sum();
        assert!(total_s <= 60.0 + 1e-6);
        assert!(total_s >= 52.0);

        let amplitudes: HashSet<i16> = chunks
            .iter()
            .filter_map(|(samples, _)| samples.first().copied())
            .collect();
        assert!(amplitudes.contains(&1000), "missing early segment");
        assert!(amplitudes.contains(&2000), "missing middle segment");
        assert!(amplitudes.contains(&3000), "missing late segment");

        // Also verify a single 180s uninterrupted monologue is strided across all three zones.
        let mono_chunks = slice_pcm_segments(&pcm, &[(0.0, 180.0)], 60.0);
        let mono_total: f64 = mono_chunks.iter().map(|(_, dur)| *dur).sum();
        assert!(mono_total <= 60.0 + 1e-6);
        assert!(mono_total >= 56.0);
        let mono_amps: HashSet<i16> = mono_chunks
            .iter()
            .filter_map(|(samples, _)| samples.first().copied())
            .collect();
        assert!(mono_amps.contains(&1000), "monologue missing early window");
        assert!(mono_amps.contains(&2000), "monologue missing middle window");
        assert!(mono_amps.contains(&3000), "monologue missing late window");
    }

    #[tokio::test]
    async fn gallery_merges_local_and_synced_with_local_precedence_and_exclusion() {
        let pool = crate::database::test_pool().await;
        sqlx::raw_sql(
            "INSERT INTO meetings(id,title,status) VALUES ('m1','A','stopped'),('m2','B','stopped');",
        )
        .execute(&pool)
        .await
        .unwrap();

        let unit_axis = |axis: usize| {
            let mut v = vec![0.0f32; 256];
            v[axis] = 1.0;
            v
        };

        // Local SQLite has m1/final/Speaker 1 renamed to "Alice" (axis 0)
        // and m2/final/Speaker 2 as "David Kenzler" (axis 1).
        upsert_sample(
            &pool,
            "m1",
            "final",
            "Speaker 1",
            "Alice",
            &unit_axis(0),
            30.0,
        )
        .await
        .unwrap();
        upsert_sample(
            &pool,
            "m2",
            "final",
            "Speaker 2",
            "David Kenzler",
            &unit_axis(1),
            35.0,
        )
        .await
        .unwrap();

        // Synced JSON has:
        // 1) Stale copy of m1/meetily-final/Speaker 1 still labeled "Stale Bob" (axis 2) -> MUST be overridden by local!
        // 2) Voice Memo sample for "David Kenzler" (axis 3) -> MUST average with local m2 centroid!
        // 3) Voice-Memo-only speaker "Jeff Wu" (axis 4) -> MUST be added!
        // 4) Synced sample for meeting m2 under another label (axis 5) -> MUST be excluded when exclude_meeting_id=Some("m2")!
        let dir = tempfile::tempdir().unwrap();
        let synced_path = dir.path().join(SYNCED_VOICEPRINTS_FILE);
        let synced_json = serde_json::json!({
            "namespace": "cica",
            "model": VOICEPRINT_MODEL,
            "updated_at": "2026-12-09T04:53:34.286319Z",
            "speaker_count": 4,
            "sample_count": 4,
            "samples": [
                {
                    "source_id": "m1",
                    "source_kind": "meetily-final",
                    "speaker_label": "Speaker 1",
                    "speaker_name": "Stale Bob",
                    "speech_seconds": 30.0,
                    "updated_at": "2026-12-08T10:00:00Z",
                    "embedding": unit_axis(2)
                },
                {
                    "source_id": "vm-uuid-david",
                    "source_kind": "voicememos",
                    "speaker_label": "C01-S01",
                    "speaker_name": "David Kenzler",
                    "speech_seconds": 45.0,
                    "updated_at": "2026-12-09T04:53:34.286319Z",
                    "embedding": unit_axis(3)
                },
                {
                    "source_id": "vm-uuid-jeff",
                    "source_kind": "voicememos",
                    "speaker_label": "C01-S02",
                    "speaker_name": "Jeff Wu",
                    "speech_seconds": 50.0,
                    "updated_at": "2026-12-09T04:53:34.286319Z",
                    "embedding": unit_axis(4)
                },
                {
                    "source_id": "m2",
                    "source_kind": "meetily-final",
                    "speaker_label": "Speaker 9",
                    "speaker_name": "Excluded Guest",
                    "speech_seconds": 25.0,
                    "updated_at": "2026-12-09T01:00:00Z",
                    "embedding": unit_axis(5)
                }
            ]
        });
        std::fs::write(&synced_path, serde_json::to_vec(&synced_json).unwrap()).unwrap();

        let gallery = build_enrolled_gallery(&pool, Some("Chi"), None, Some(&synced_path))
            .await
            .unwrap();
        let by_label: HashMap<&str, &Vec<f32>> = gallery
            .iter()
            .map(|e| (e.label.as_str(), &e.voiceprint))
            .collect();

        assert!(by_label.contains_key("Alice"));
        assert!(!by_label.contains_key("Stale Bob"));
        assert!(by_label.contains_key("David Kenzler"));
        assert!(by_label.contains_key("Jeff Wu"));
        assert!(by_label.contains_key("Excluded Guest"));
        assert_eq!(gallery.len(), 4);

        // Alice uses local axis 0 (not stale synced axis 2).
        assert!((by_label["Alice"][0] - 1.0).abs() < 1e-5);
        assert!(by_label["Alice"][2].abs() < 1e-6);

        // David Kenzler averages local m2 (axis 1) + synced voicememos (axis 3).
        assert!((by_label["David Kenzler"][1] - std::f32::consts::FRAC_1_SQRT_2).abs() < 1e-5);
        assert!((by_label["David Kenzler"][3] - std::f32::consts::FRAC_1_SQRT_2).abs() < 1e-5);

        // Jeff Wu comes purely from synced voicememos (axis 4).
        assert!((by_label["Jeff Wu"][4] - 1.0).abs() < 1e-5);

        // Excluding m2 drops both local m2 David sample and synced m2 Excluded Guest,
        // leaving David with only his vm-uuid-david (axis 3) voiceprint!
        let excluded_gallery =
            build_enrolled_gallery(&pool, Some("Chi"), Some("m2"), Some(&synced_path))
                .await
                .unwrap();
        let ex_by_label: HashMap<&str, &Vec<f32>> = excluded_gallery
            .iter()
            .map(|e| (e.label.as_str(), &e.voiceprint))
            .collect();
        assert!(!ex_by_label.contains_key("Excluded Guest"));
        assert!((ex_by_label["David Kenzler"][3] - 1.0).abs() < 1e-5);
        assert!(ex_by_label["David Kenzler"][1].abs() < 1e-6);

        // Status reports unified counts accurately.
        let status = compute_voiceprint_status(&pool, Some("Chi"), Some(&synced_path))
            .await
            .unwrap();
        assert_eq!(status.local_speakers, 2);
        assert_eq!(status.synced_speakers, 4);
        assert_eq!(status.synced_samples, 4);
        assert_eq!(
            status.synced_updated_at.as_deref(),
            Some("2026-12-09T04:53:34.286319Z")
        );
        // Deduplicated unified samples: 2 local + 3 non-overridden synced = 5.
        assert_eq!(status.total_samples, 5);
        assert_eq!(status.enrolled_speakers.len(), 4);
        let david = status
            .enrolled_speakers
            .iter()
            .find(|s| s.name == "David Kenzler")
            .unwrap();
        assert_eq!(david.meetings, 2);
    }
}
