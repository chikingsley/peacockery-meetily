//! Passive speaker voiceprint enrollment and open-set identification (live + post-call).
//!
//! Uses Peacockery Voice's `/v1/voiceprint` and `/v1/voiceprints/identify` endpoints
//! (WeSpeaker SimAM-ResNet100, 256-dim L2-normalized embeddings).

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt::Write as _;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use base64::Engine as _;
use chrono::Utc;
use peacockery_voice::{
    CloudSample, CloudSpeaker, DeleteSpeakerResponse, GalleryQuery, MergeSpeakerResponse,
    UpdateSpeakerRequest, UpsertSampleItem, UpsertSamplesRequest, UpsertSpeakerRequest,
    VoiceClient, VoiceprintCreateRequest, VoiceprintEntry, VoiceprintIdentifyRequest,
    VoiceprintMatchingOptions, VoiceprintSegment, MAX_GALLERY_BATCH_SAMPLES,
    MAX_GALLERY_PAGE_LIMIT,
};
use regex::Regex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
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
pub const DEFAULT_VOICEPRINT_NAMESPACE: &str = "default";
pub const EVIDENCE_PREFIX: &str = "Voiceprint match";
pub const EVENT_SPEAKER_NAMES_UPDATED: &str = "speaker-names-updated";
pub const SYNCED_VOICEPRINTS_FILE: &str = "synced-voiceprints.json";

const CLOUD_SYNC_INTERVAL: Duration = Duration::from_secs(5 * 60);
const CLOUD_SYNC_RETRY_INTERVAL: Duration = Duration::from_secs(60);
const CLOUD_PUSH_BATCH_SIZE: usize = MAX_GALLERY_BATCH_SAMPLES;
const CLOUD_SYNC_PAGE_LIMIT: usize = MAX_GALLERY_PAGE_LIMIT;
const MAX_CLOUD_SYNC_PAGES: usize = 1000;
const MAX_SNAPSHOT_RESTARTS: usize = 3;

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

// Benchmark-calibrated open-set decision policy (0% FAR).
const AUTO_THRESHOLD: f32 = 0.56;
const SUGGEST_THRESHOLD: f32 = 0.46;
const AUTO_MIN_MARGIN: f32 = 0.06;
const PRIOR_THRESHOLD: f32 = 0.50;
const PRIOR_MIN_MARGIN: f32 = 0.08;

/// Tracks the highest clean-speech tier (in seconds) already probed live per `(meeting_id, label)`.
static LIVE_PROBED_TIER: LazyLock<Mutex<HashMap<(String, String), u32>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

struct SlotRenameState {
    generation: AtomicU64,
    lock: Arc<tokio::sync::Mutex<()>>,
}

/// Generation-fenced lock token for serializing speaker renames on one `(meeting_id, speaker_label)`.
#[derive(Clone)]
pub struct SlotTicket {
    state: Arc<SlotRenameState>,
    generation: u64,
}

impl SlotTicket {
    pub fn is_current(&self) -> bool {
        self.state.generation.load(Ordering::SeqCst) == self.generation
    }

    pub async fn lock(&self) -> tokio::sync::MutexGuard<'_, ()> {
        self.state.lock.lock().await
    }
}

/// Per-`(meeting_id, speaker_label)` serializer and monotonic generation tracker.
#[derive(Default)]
pub struct SlotRenameCoordinator {
    slots: Mutex<HashMap<(String, String), Arc<SlotRenameState>>>,
}

impl SlotRenameCoordinator {
    pub fn begin(&self, meeting_id: &str, speaker_label: &str) -> SlotTicket {
        let key = (meeting_id.to_string(), speaker_label.to_string());
        let state = {
            let mut map = self.slots.lock().unwrap_or_else(|p| p.into_inner());
            Arc::clone(map.entry(key).or_insert_with(|| {
                Arc::new(SlotRenameState {
                    generation: AtomicU64::new(0),
                    lock: Arc::new(tokio::sync::Mutex::new(())),
                })
            }))
        };
        let generation = state.generation.fetch_add(1, Ordering::SeqCst) + 1;
        SlotTicket { state, generation }
    }
}

static SLOT_RENAME_COORDINATOR: LazyLock<SlotRenameCoordinator> =
    LazyLock::new(SlotRenameCoordinator::default);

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
    pub namespace: String,
    pub model: String,
    pub total_samples: usize,
    pub local_speakers: usize,
    pub synced_speakers: usize,
    pub synced_samples: usize,
    pub synced_updated_at: Option<String>,
    pub enrolled_speakers: Vec<EnrolledSpeakerSummary>,
}

#[derive(Debug, Clone, Serialize)]
pub struct VoiceprintSyncSummary {
    pub namespace: String,
    pub cursor_revision: u64,
    pub cursor: Option<String>,
    pub last_synced_at: String,
    pub speakers_synced: usize,
    pub samples_synced: usize,
    pub pushed_samples: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct VoiceprintSpeakerItem {
    pub id: Option<String>,
    pub display_name: String,
    pub aliases: Vec<String>,
    pub email: Option<String>,
    pub company: Option<String>,
    pub phone: Option<String>,
    pub contact_ref: Option<String>,
    pub notes: Option<String>,
    pub revision: u64,
    pub sample_count: usize,
    pub speech_seconds: f64,
    pub namespace: String,
    pub source: String,
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct IdentifySummary {
    pub auto_named: usize,
    pub suggested: usize,
}

// ---------------------------------------------------------------------------
// Name canonicalization & overlap removal (pure, unit-tested)
// ---------------------------------------------------------------------------

fn trailing_org_parens_re() -> &'static Regex {
    static RE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\s*[(\u{ff08}][^()\u{ff08}\u{ff09}]*[)\u{ff09}]\s*$")
            .expect("valid trailing org parens regex")
    });
    &RE
}

fn unclosed_trailing_paren_re() -> &'static Regex {
    static RE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(.+?)\s*[(\u{ff08}][^()\u{ff08}\u{ff09}]+$")
            .expect("valid unclosed paren regex")
    });
    &RE
}

fn strip_trailing_org_parens(raw: &str) -> String {
    let mut collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    while trailing_org_parens_re().is_match(&collapsed) {
        collapsed = trailing_org_parens_re()
            .replace(&collapsed, "")
            .trim()
            .to_string();
    }
    if let Some(caps) = unclosed_trailing_paren_re().captures(&collapsed) {
        if let Some(prefix) = caps.get(1) {
            let trimmed = prefix.as_str().trim();
            if !trimmed.is_empty() {
                collapsed = trimmed.to_string();
            }
        }
    }
    collapsed.split_whitespace().collect::<Vec<_>>().join(" ")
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

/// Filter out sound-tag-only turns and stretched low-density non-speech spans.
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

/// Normalize a raw display name into a canonical person name suitable for voiceprint grouping.
/// Returns `None` for generic labels or non-human audio (voicemails, screen readers).
pub fn canonical_person_name(raw: &str, self_canonical: Option<&str>) -> Option<String> {
    let raw_trimmed = raw.trim();
    if raw_trimmed.is_empty() {
        return None;
    }
    let raw_lowered = raw_trimmed.to_lowercase();
    if raw_lowered.contains("voicemail")
        || raw_lowered.contains("windows narrator")
        || raw_lowered.contains("automated operator")
    {
        return None;
    }
    let stripped = strip_trailing_org_parens(raw_trimmed);
    if stripped.is_empty() || is_generic_speaker_label(&stripped) {
        return None;
    }
    let lowered = stripped.to_lowercase();
    if let Some(raw_self) = self_canonical {
        let self_name = strip_trailing_org_parens(raw_self.trim());
        let self_low = self_name.to_lowercase();
        if !self_low.is_empty() && !is_generic_speaker_label(&self_name) {
            let self_first = self_low.split_whitespace().next().unwrap_or("");
            if lowered == self_low || (!self_first.is_empty() && lowered == self_first) {
                return Some(self_name);
            }
        }
    }
    Some(stripped)
}

fn resolve_self_canonical(me_label: &str) -> Option<String> {
    let cleaned = strip_trailing_org_parens(me_label.trim());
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

fn read_legacy_synced_namespace(path: &Path) -> Option<String> {
    #[derive(Deserialize)]
    struct LegacyNamespace {
        #[serde(default)]
        namespace: Option<String>,
    }
    let bytes = std::fs::read(path).ok()?;
    let parsed: LegacyNamespace = serde_json::from_slice(&bytes).ok()?;
    parsed
        .namespace
        .map(|s| s.trim().to_string())
        .filter(|s| crate::voice::settings::is_valid_voiceprint_namespace(s))
}

/// Resolve the active voiceprint namespace:
/// 1. Explicit `VoiceSettings.voiceprint_namespace` when set and valid.
/// 2. Legacy `synced-voiceprints.json` `namespace` field if present on disk.
/// 3. Generic `"default"`.
pub fn resolve_voiceprint_namespace(
    configured: Option<&str>,
    synced_path: Option<&Path>,
) -> String {
    if let Some(ns) = configured
        .map(str::trim)
        .filter(|s| crate::voice::settings::is_valid_voiceprint_namespace(s))
    {
        return ns.to_string();
    }
    if let Some(legacy_ns) = synced_path.and_then(read_legacy_synced_namespace) {
        return legacy_ns;
    }
    DEFAULT_VOICEPRINT_NAMESPACE.to_string()
}

/// Deterministically derive a secret-free owner scope identifier from `(base_url, api_key)`.
/// Never persists raw secrets in SQLite; switching accounts or servers produces a distinct scope.
pub fn derive_owner_scope(base_url: &str, api_key: &str) -> String {
    let normalized_url = url::Url::parse(base_url.trim())
        .ok()
        .map(|mut u| {
            u.set_path("");
            u.set_query(None);
            u.set_fragment(None);
            u.as_str().trim_end_matches('/').to_string()
        })
        .unwrap_or_else(|| base_url.trim().trim_end_matches('/').to_ascii_lowercase());
    let trimmed_key = api_key.trim();

    let mut hasher = Sha256::new();
    hasher.update(b"meetily-voiceprint-owner-v1\0");
    hasher.update(normalized_url.as_bytes());
    hasher.update(b"\0");
    hasher.update(trimmed_key.as_bytes());
    let digest = hasher.finalize();
    let mut out = String::with_capacity(32);
    for byte in &digest[..16] {
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

pub fn owner_scope_for_client(client: &VoiceClient) -> String {
    let cfg = client.config();
    derive_owner_scope(&cfg.base_url, &cfg.api_key)
}

fn active_owner_scope(app: &AppHandle) -> String {
    let voice = app.state::<VoiceService>();
    match voice.client() {
        Ok(client) => owner_scope_for_client(&client),
        Err(_) => String::new(),
    }
}

fn active_namespace(app: &AppHandle) -> String {
    let configured = app.state::<VoiceService>().settings().voiceprint_namespace;
    let synced_path = synced_voiceprints_path(app);
    resolve_voiceprint_namespace(configured.as_deref(), synced_path.as_deref())
}

fn map_local_to_cloud_source_kind(source: &str) -> &str {
    match source {
        "final" => "meetily-final",
        "live" => "meetily-live",
        other => other,
    }
}

fn parse_aliases_json(raw: &str) -> Vec<String> {
    serde_json::from_str::<Vec<String>>(raw).unwrap_or_default()
}

fn load_synced_voiceprints(path: &Path, expected_namespace: &str) -> Option<SyncedVoiceprintsFile> {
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
        Ok(parsed) if parsed.model != VOICEPRINT_MODEL => {
            log::debug!(
                "Ignoring synced voiceprints with model '{}' (expected '{VOICEPRINT_MODEL}')",
                parsed.model
            );
            None
        }
        Ok(parsed) => {
            let file_ns = parsed
                .namespace
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if file_ns != Some(expected_namespace) {
                log::debug!(
                    "Ignoring legacy synced voiceprints for namespace {:?} (active namespace is '{}')",
                    file_ns,
                    expected_namespace
                );
                return None;
            }
            Some(parsed)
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

async fn has_cloud_sync_state(
    pool: &SqlitePool,
    owner_scope: &str,
    namespace: &str,
) -> Result<bool, String> {
    let last_synced: Option<Option<String>> = sqlx::query_scalar(
        "SELECT last_synced_at FROM voiceprint_sync_state WHERE owner_scope = ? AND namespace = ?",
    )
    .bind(owner_scope)
    .bind(namespace)
    .fetch_optional(pool)
    .await
    .map_err(|e| e.to_string())?;
    Ok(last_synced.flatten().is_some_and(|t| !t.trim().is_empty()))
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
    let namespace = resolve_voiceprint_namespace(None, synced_path);
    build_enrolled_gallery_for_namespace(
        pool,
        "",
        &namespace,
        self_canonical,
        exclude_meeting_id,
        synced_path,
    )
    .await
}

pub async fn build_enrolled_gallery_for_namespace(
    pool: &SqlitePool,
    owner_scope: &str,
    namespace: &str,
    self_canonical: Option<&str>,
    exclude_meeting_id: Option<&str>,
    synced_path: Option<&Path>,
) -> Result<Vec<VoiceprintEntry>, String> {
    let rows: Vec<(String, String, String, String, String)> = sqlx::query_as(
        "SELECT meeting_id, source, speaker_label, speaker_name, embedding_json
         FROM voiceprint_samples
         WHERE model = ?
           AND (
               (owner_scope = ? AND namespace = ?)
               OR (? = '' AND owner_scope = '' AND namespace = '')
           )",
    )
    .bind(VOICEPRINT_MODEL)
    .bind(owner_scope)
    .bind(namespace)
    .bind(owner_scope)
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

    let cloud_rows: Vec<(String, String, String, String, String)> = sqlx::query_as(
        "SELECT cs.source_id, cs.source_kind, cs.speaker_label, sp.display_name, cs.embedding_json
         FROM cloud_voiceprint_samples cs
         JOIN cloud_voiceprint_speakers sp
           ON sp.owner_scope = cs.owner_scope AND sp.id = cs.speaker_id
         WHERE cs.owner_scope = ? AND cs.namespace = ? AND cs.model = ?",
    )
    .bind(owner_scope)
    .bind(namespace)
    .bind(VOICEPRINT_MODEL)
    .fetch_all(pool)
    .await
    .map_err(|e| e.to_string())?;

    let synced_with_cloud = has_cloud_sync_state(pool, owner_scope, namespace).await?;

    if !cloud_rows.is_empty() {
        for (source_id, source_kind, speaker_label, speaker_name, emb_json) in cloud_rows {
            let (mapped_source, is_final) = map_synced_source_kind(&source_kind);
            if local_keys.contains(&(source_id.clone(), mapped_source.to_string(), speaker_label)) {
                continue;
            }
            if mapped_source == "live"
                && local_meeting_sources.contains(&(source_id.clone(), "final".to_string()))
            {
                continue;
            }
            if exclude_meeting_id.is_some_and(|ex| ex == source_id) {
                continue;
            }
            let Some(name) = canonical_person_name(&speaker_name, self_canonical) else {
                continue;
            };
            let Ok(vec) = serde_json::from_str::<Vec<f32>>(&emb_json) else {
                continue;
            };
            if !is_valid_embedding(&vec) {
                continue;
            }
            insert_sample(&mut by_person, name, source_id, is_final, vec);
        }
    } else if !synced_with_cloud {
        if let Some(synced) = synced_path.and_then(|p| load_synced_voiceprints(p, namespace)) {
            // Legacy fallback only before cloud sync has initialized this namespace and only when file.namespace matches.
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
                    && local_meeting_sources
                        .contains(&(sample.source_id.clone(), "final".to_string()))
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

/// Server-side `gallery_namespace` identification is safe only when:
/// (a) `used_names` is empty,
/// (b) `voiceprint_sync_state` has synced for `(owner_scope, namespace)` with live cloud samples,
/// (c) there are zero pending/unsynced local samples for `(owner_scope, namespace)`, and
/// (d) the current `meeting_id` has zero live samples in the synced cloud gallery (preventing self-match).
async fn can_use_cloud_gallery_namespace(
    pool: &SqlitePool,
    owner_scope: &str,
    namespace: &str,
    meeting_id: &str,
    used_names_empty: bool,
) -> bool {
    if !used_names_empty || owner_scope.is_empty() {
        return false;
    }

    if !has_cloud_sync_state(pool, owner_scope, namespace)
        .await
        .unwrap_or(false)
    {
        return false;
    }

    let cloud_sample_count: i64 = match sqlx::query_scalar(
        "SELECT COUNT(*)
         FROM cloud_voiceprint_samples cs
         JOIN cloud_voiceprint_speakers sp
           ON sp.owner_scope = cs.owner_scope AND sp.id = cs.speaker_id
         WHERE cs.owner_scope = ? AND cs.namespace = ? AND cs.model = ?",
    )
    .bind(owner_scope)
    .bind(namespace)
    .bind(VOICEPRINT_MODEL)
    .fetch_one(pool)
    .await
    {
        Ok(n) => n,
        Err(_) => return false,
    };
    if cloud_sample_count <= 0 {
        return false;
    }

    let pending_count: i64 = match sqlx::query_scalar(
        "SELECT COUNT(*)
         FROM voiceprint_samples
         WHERE owner_scope = ? AND namespace = ? AND model = ? AND sync_state != 'synced'",
    )
    .bind(owner_scope)
    .bind(namespace)
    .bind(VOICEPRINT_MODEL)
    .fetch_one(pool)
    .await
    {
        Ok(n) => n,
        Err(_) => return false,
    };
    if pending_count > 0 {
        return false;
    }

    let current_meeting_cloud_count: i64 = match sqlx::query_scalar(
        "SELECT COUNT(*)
         FROM cloud_voiceprint_samples
         WHERE owner_scope = ? AND namespace = ? AND model = ? AND source_id = ?",
    )
    .bind(owner_scope)
    .bind(namespace)
    .bind(VOICEPRINT_MODEL)
    .bind(meeting_id)
    .fetch_one(pool)
    .await
    {
        Ok(n) => n,
        Err(_) => return false,
    };
    current_meeting_cloud_count == 0
}

// ---------------------------------------------------------------------------
// Cloud D1 gallery sync & cache helpers
// ---------------------------------------------------------------------------

async fn upsert_cloud_speaker_row<'e, E>(
    executor: E,
    owner_scope: &str,
    speaker: &CloudSpeaker,
) -> Result<(), String>
where
    E: sqlx::Executor<'e, Database = sqlx::Sqlite>,
{
    let aliases_json = serde_json::to_string(&speaker.aliases).map_err(|e| e.to_string())?;
    let rev = speaker.revision.min(i64::MAX as u64) as i64;
    sqlx::query(
        "INSERT INTO cloud_voiceprint_speakers
            (owner_scope, id, namespace, display_name, aliases_json, email, company, phone, contact_ref, notes, sample_count, speech_seconds, cloud_revision, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner_scope, namespace, id) DO UPDATE SET
            display_name = excluded.display_name,
            aliases_json = excluded.aliases_json,
            email = excluded.email,
            company = excluded.company,
            phone = excluded.phone,
            contact_ref = excluded.contact_ref,
            notes = excluded.notes,
            sample_count = excluded.sample_count,
            speech_seconds = excluded.speech_seconds,
            cloud_revision = excluded.cloud_revision,
            updated_at = excluded.updated_at
         WHERE excluded.cloud_revision >= cloud_voiceprint_speakers.cloud_revision",
    )
    .bind(owner_scope)
    .bind(&speaker.id)
    .bind(&speaker.namespace)
    .bind(&speaker.display_name)
    .bind(aliases_json)
    .bind(&speaker.email)
    .bind(&speaker.company)
    .bind(&speaker.phone)
    .bind(&speaker.contact_ref)
    .bind(&speaker.notes)
    .bind(speaker.sample_count as i64)
    .bind(speaker.speech_seconds)
    .bind(rev)
    .bind(&speaker.updated_at)
    .execute(executor)
    .await
    .map_err(|e| e.to_string())?;
    Ok(())
}

async fn upsert_cloud_sample_row<'e, E>(
    executor: E,
    owner_scope: &str,
    sample: &CloudSample,
    embedding: &[f32],
) -> Result<(), String>
where
    E: sqlx::Executor<'e, Database = sqlx::Sqlite>,
{
    let emb_json = serde_json::to_string(embedding).map_err(|e| e.to_string())?;
    let rev = sample.revision.min(i64::MAX as u64) as i64;
    sqlx::query(
        "INSERT INTO cloud_voiceprint_samples
            (owner_scope, id, speaker_id, namespace, model, source_id, source_kind, speaker_label, speech_seconds, embedding_json, cloud_revision, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner_scope, namespace, id) DO UPDATE SET
            speaker_id = excluded.speaker_id,
            model = excluded.model,
            source_id = excluded.source_id,
            source_kind = excluded.source_kind,
            speaker_label = excluded.speaker_label,
            speech_seconds = excluded.speech_seconds,
            embedding_json = excluded.embedding_json,
            cloud_revision = excluded.cloud_revision,
            updated_at = excluded.updated_at
         WHERE excluded.cloud_revision >= cloud_voiceprint_samples.cloud_revision",
    )
    .bind(owner_scope)
    .bind(&sample.id)
    .bind(&sample.speaker_id)
    .bind(&sample.namespace)
    .bind(&sample.model)
    .bind(&sample.source_id)
    .bind(&sample.source_kind)
    .bind(&sample.speaker_label)
    .bind(sample.speech_seconds)
    .bind(emb_json)
    .bind(rev)
    .bind(&sample.updated_at)
    .execute(executor)
    .await
    .map_err(|e| e.to_string())?;
    Ok(())
}

async fn record_deleted_slot<'e, E>(
    executor: E,
    owner_scope: &str,
    namespace: &str,
    source_id: &str,
    source_kind: &str,
    speaker_label: &str,
    deleted_at: &str,
) -> Result<(), String>
where
    E: sqlx::Executor<'e, Database = sqlx::Sqlite>,
{
    sqlx::query(
        "INSERT INTO voiceprint_deleted_slots
            (owner_scope, namespace, source_id, source_kind, speaker_label, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner_scope, namespace, source_id, source_kind, speaker_label)
         DO UPDATE SET deleted_at = excluded.deleted_at",
    )
    .bind(owner_scope)
    .bind(namespace)
    .bind(source_id)
    .bind(source_kind)
    .bind(speaker_label)
    .bind(deleted_at)
    .execute(executor)
    .await
    .map_err(|e| e.to_string())?;
    Ok(())
}

fn collapse_latest_speakers(speakers: &[CloudSpeaker]) -> Vec<CloudSpeaker> {
    let mut order: Vec<String> = Vec::new();
    let mut by_id: HashMap<String, CloudSpeaker> = HashMap::new();
    for sp in speakers {
        if let Some(prev) = by_id.get_mut(&sp.id) {
            let replace = sp.revision > prev.revision
                || (sp.revision == prev.revision
                    && sp.deleted_at.is_some()
                    && prev.deleted_at.is_none());
            if replace {
                *prev = sp.clone();
            }
        } else {
            order.push(sp.id.clone());
            by_id.insert(sp.id.clone(), sp.clone());
        }
    }
    order
        .into_iter()
        .filter_map(|id| by_id.remove(&id))
        .collect()
}

fn collapse_latest_samples(samples: &[CloudSample]) -> Vec<CloudSample> {
    let mut order: Vec<String> = Vec::new();
    let mut by_id: HashMap<String, CloudSample> = HashMap::new();
    for smp in samples {
        if let Some(prev) = by_id.get_mut(&smp.id) {
            let replace = smp.revision > prev.revision
                || (smp.revision == prev.revision
                    && smp.deleted_at.is_some()
                    && prev.deleted_at.is_none());
            if replace {
                let prev_embedding = prev.embedding.clone();
                *prev = smp.clone();
                if prev.deleted_at.is_none() && prev.embedding.is_none() {
                    prev.embedding = prev_embedding;
                }
            } else if prev.deleted_at.is_none()
                && prev.embedding.is_none()
                && smp.deleted_at.is_none()
                && smp.embedding.is_some()
            {
                prev.embedding = smp.embedding.clone();
            }
        } else {
            order.push(smp.id.clone());
            by_id.insert(smp.id.clone(), smp.clone());
        }
    }
    order
        .into_iter()
        .filter_map(|id| by_id.remove(&id))
        .collect()
}

#[allow(clippy::too_many_arguments)]
async fn reconcile_deleted_sample_slot(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    owner_scope: &str,
    namespace: &str,
    sample_id: &str,
    source_id: &str,
    source_kind: &str,
    speaker_label: &str,
    rev: i64,
    deleted_at: &str,
) -> Result<(), String> {
    // Delete synced local sample strictly by immutable cloud_sample_id (never by slot alone,
    // so an older sample's tombstone can never delete a different sample occupying the same slot).
    sqlx::query(
        "DELETE FROM voiceprint_samples
         WHERE owner_scope = ? AND namespace = ?
           AND cloud_sample_id = ?
           AND sync_state != 'pending'
           AND (cloud_revision IS NULL OR cloud_revision <= ?)",
    )
    .bind(owner_scope)
    .bind(namespace)
    .bind(sample_id)
    .bind(rev)
    .execute(&mut **tx)
    .await
    .map_err(|e| e.to_string())?;

    // Record a deleted-slot tombstone only when no live cloud sample and no remaining local sample
    // (replacement, pending rename, or higher-revision row) occupies this slot.
    let remaining_cloud: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM cloud_voiceprint_samples
         WHERE owner_scope = ? AND namespace = ?
           AND source_id = ? AND source_kind = ? AND speaker_label = ?",
    )
    .bind(owner_scope)
    .bind(namespace)
    .bind(source_id)
    .bind(source_kind)
    .bind(speaker_label)
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| e.to_string())?;
    if remaining_cloud > 0 {
        return Ok(());
    }

    let (local_source, _) = map_synced_source_kind(source_kind);
    let remaining_local: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM voiceprint_samples
         WHERE owner_scope = ? AND namespace = ?
           AND meeting_id = ? AND source = ? AND speaker_label = ?",
    )
    .bind(owner_scope)
    .bind(namespace)
    .bind(source_id)
    .bind(local_source)
    .bind(speaker_label)
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| e.to_string())?;
    if remaining_local > 0 {
        return Ok(());
    }

    record_deleted_slot(
        &mut **tx,
        owner_scope,
        namespace,
        source_id,
        source_kind,
        speaker_label,
        deleted_at,
    )
    .await?;

    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn apply_cloud_delta_in_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    owner_scope: &str,
    namespace: &str,
    speakers: &[CloudSpeaker],
    samples: &[CloudSample],
    overwrite_cursor: bool,
    cursor_revision: Option<u64>,
    server_time: Option<&str>,
    synced_at: Option<&str>,
) -> Result<(), String> {
    let effective_speakers = collapse_latest_speakers(speakers);
    let effective_samples = collapse_latest_samples(samples);

    // 1. Upsert live speakers first.
    for speaker in effective_speakers.iter().filter(|s| s.deleted_at.is_none()) {
        upsert_cloud_speaker_row(&mut **tx, owner_scope, speaker).await?;
    }

    // 2. Apply sample tombstones strictly by immutable id within `(owner_scope, namespace)`
    // BEFORE live sample upserts, so an older sample's tombstone can never erase a live
    // replacement occupying the same slot or a row belonging to another namespace.
    for sample in effective_samples.iter().filter(|s| s.deleted_at.is_some()) {
        let rev = sample.revision.min(i64::MAX as u64) as i64;
        let existing_rev: Option<i64> = sqlx::query_scalar(
            "SELECT cloud_revision FROM cloud_voiceprint_samples
              WHERE owner_scope = ? AND namespace = ? AND id = ?",
        )
        .bind(owner_scope)
        .bind(namespace)
        .bind(&sample.id)
        .fetch_optional(&mut **tx)
        .await
        .map_err(|e| e.to_string())?;
        if existing_rev.is_some_and(|cur| cur > rev) {
            continue;
        }

        sqlx::query(
            "DELETE FROM cloud_voiceprint_samples
             WHERE owner_scope = ? AND namespace = ? AND id = ? AND cloud_revision <= ?",
        )
        .bind(owner_scope)
        .bind(namespace)
        .bind(&sample.id)
        .bind(rev)
        .execute(&mut **tx)
        .await
        .map_err(|e| e.to_string())?;

        let deleted_at = sample.deleted_at.as_deref().unwrap_or(&sample.updated_at);
        reconcile_deleted_sample_slot(
            tx,
            owner_scope,
            namespace,
            &sample.id,
            &sample.source_id,
            &sample.source_kind,
            &sample.speaker_label,
            rev,
            deleted_at,
        )
        .await?;
    }

    // 3. Upsert live samples (clears deleted-slot tombstones and handles moves/merges before speaker tombstones).
    for sample in effective_samples.iter().filter(|s| s.deleted_at.is_none()) {
        let rev = sample.revision.min(i64::MAX as u64) as i64;
        if let Some(embedding) = sample.embedding.as_deref() {
            if is_valid_embedding(embedding) {
                upsert_cloud_sample_row(&mut **tx, owner_scope, sample, embedding).await?;
            }
        } else {
            sqlx::query(
                "UPDATE cloud_voiceprint_samples
                    SET speaker_id = ?, cloud_revision = ?, updated_at = ?
                  WHERE owner_scope = ? AND namespace = ? AND id = ? AND cloud_revision <= ?",
            )
            .bind(&sample.speaker_id)
            .bind(rev)
            .bind(&sample.updated_at)
            .bind(owner_scope)
            .bind(namespace)
            .bind(&sample.id)
            .bind(rev)
            .execute(&mut **tx)
            .await
            .map_err(|e| e.to_string())?;
        }

        // A live cloud sample clears any prior deleted-slot tombstone for the same slot.
        sqlx::query(
            "DELETE FROM voiceprint_deleted_slots
             WHERE owner_scope = ? AND namespace = ?
               AND source_id = ? AND source_kind = ? AND speaker_label = ?",
        )
        .bind(owner_scope)
        .bind(namespace)
        .bind(&sample.source_id)
        .bind(&sample.source_kind)
        .bind(&sample.speaker_label)
        .execute(&mut **tx)
        .await
        .map_err(|e| e.to_string())?;

        // Reconcile synced local rows with the live sample's speaker_name, id, and revision.
        let (local_source, _) = map_synced_source_kind(&sample.source_kind);
        sqlx::query(
            "UPDATE voiceprint_samples
                SET speaker_name = ?,
                    cloud_sample_id = ?,
                    cloud_revision = ?
              WHERE owner_scope = ? AND namespace = ? AND model = ? AND sync_state = 'synced'
                AND (
                    cloud_sample_id = ?
                    OR (meeting_id = ? AND source = ? AND speaker_label = ?)
                )
                AND (cloud_revision IS NULL OR cloud_revision <= ?)",
        )
        .bind(&sample.speaker_name)
        .bind(&sample.id)
        .bind(rev)
        .bind(owner_scope)
        .bind(namespace)
        .bind(&sample.model)
        .bind(&sample.id)
        .bind(&sample.source_id)
        .bind(local_source)
        .bind(&sample.speaker_label)
        .bind(rev)
        .execute(&mut **tx)
        .await
        .map_err(|e| e.to_string())?;
    }

    // 4. Apply speaker tombstones (any samples moved during a merge were already reassigned in step 3).
    for speaker in effective_speakers.iter().filter(|s| s.deleted_at.is_some()) {
        let rev = speaker.revision.min(i64::MAX as u64) as i64;
        let existing_rev: Option<i64> = sqlx::query_scalar(
            "SELECT cloud_revision FROM cloud_voiceprint_speakers
              WHERE owner_scope = ? AND namespace = ? AND id = ?",
        )
        .bind(owner_scope)
        .bind(namespace)
        .bind(&speaker.id)
        .fetch_optional(&mut **tx)
        .await
        .map_err(|e| e.to_string())?;
        if existing_rev.is_some_and(|cur| cur > rev) {
            continue;
        }

        let remaining_samples: Vec<(String, String, String, String)> = sqlx::query_as(
            "SELECT id, source_id, source_kind, speaker_label
             FROM cloud_voiceprint_samples
             WHERE owner_scope = ? AND namespace = ? AND speaker_id = ? AND cloud_revision <= ?",
        )
        .bind(owner_scope)
        .bind(namespace)
        .bind(&speaker.id)
        .bind(rev)
        .fetch_all(&mut **tx)
        .await
        .map_err(|e| e.to_string())?;

        let deleted_at = speaker.deleted_at.as_deref().unwrap_or(&speaker.updated_at);
        for (sample_id, source_id, source_kind, speaker_label) in remaining_samples {
            sqlx::query(
                "DELETE FROM cloud_voiceprint_samples
                 WHERE owner_scope = ? AND namespace = ? AND id = ? AND cloud_revision <= ?",
            )
            .bind(owner_scope)
            .bind(namespace)
            .bind(&sample_id)
            .bind(rev)
            .execute(&mut **tx)
            .await
            .map_err(|e| e.to_string())?;

            reconcile_deleted_sample_slot(
                tx,
                owner_scope,
                namespace,
                &sample_id,
                &source_id,
                &source_kind,
                &speaker_label,
                rev,
                deleted_at,
            )
            .await?;
        }

        sqlx::query(
            "DELETE FROM cloud_voiceprint_speakers
             WHERE owner_scope = ? AND namespace = ? AND id = ? AND cloud_revision <= ?",
        )
        .bind(owner_scope)
        .bind(namespace)
        .bind(&speaker.id)
        .bind(rev)
        .execute(&mut **tx)
        .await
        .map_err(|e| e.to_string())?;
    }

    // 5. Reconcile remote speaker renames/merges into synced local samples so inline gallery stays fresh.
    for speaker in effective_speakers.iter().filter(|s| s.deleted_at.is_none()) {
        sqlx::query(
            "UPDATE voiceprint_samples
                SET speaker_name = ?
              WHERE owner_scope = ? AND namespace = ? AND sync_state = 'synced'
                AND (
                    cloud_sample_id IN (
                        SELECT id FROM cloud_voiceprint_samples
                         WHERE owner_scope = ? AND namespace = ? AND speaker_id = ?
                    )
                    OR EXISTS (
                        SELECT 1 FROM cloud_voiceprint_samples cs
                         WHERE cs.owner_scope = ? AND cs.namespace = ? AND cs.speaker_id = ?
                           AND cs.model = voiceprint_samples.model
                           AND cs.source_id = voiceprint_samples.meeting_id
                           AND cs.speaker_label = voiceprint_samples.speaker_label
                           AND (
                               (cs.source_kind = 'meetily-final' AND voiceprint_samples.source = 'final')
                               OR (cs.source_kind = 'meetily-live' AND voiceprint_samples.source = 'live')
                               OR cs.source_kind = voiceprint_samples.source
                           )
                    )
                )",
        )
        .bind(&speaker.display_name)
        .bind(owner_scope)
        .bind(namespace)
        .bind(owner_scope)
        .bind(namespace)
        .bind(&speaker.id)
        .bind(owner_scope)
        .bind(namespace)
        .bind(&speaker.id)
        .execute(&mut **tx)
        .await
        .map_err(|e| e.to_string())?;
    }

    // 6. Advance monotonic revision cursor on the committed final page.
    if let Some(synced_at) = synced_at {
        let cursor_rev = cursor_revision.unwrap_or(0).min(i64::MAX as u64) as i64;
        if overwrite_cursor {
            sqlx::query(
                "INSERT INTO voiceprint_sync_state (owner_scope, namespace, cursor_revision, cursor, last_synced_at)
                 VALUES (?, ?, ?, ?, ?)
                 ON CONFLICT(owner_scope, namespace) DO UPDATE SET
                    cursor_revision = excluded.cursor_revision,
                    cursor = excluded.cursor,
                    last_synced_at = excluded.last_synced_at",
            )
            .bind(owner_scope)
            .bind(namespace)
            .bind(cursor_rev)
            .bind(server_time)
            .bind(synced_at)
            .execute(&mut **tx)
            .await
            .map_err(|e| e.to_string())?;
        } else {
            sqlx::query(
                "INSERT INTO voiceprint_sync_state (owner_scope, namespace, cursor_revision, cursor, last_synced_at)
                 VALUES (?, ?, ?, ?, ?)
                 ON CONFLICT(owner_scope, namespace) DO UPDATE SET
                    cursor_revision = MAX(voiceprint_sync_state.cursor_revision, excluded.cursor_revision),
                    cursor = COALESCE(excluded.cursor, voiceprint_sync_state.cursor),
                    last_synced_at = excluded.last_synced_at",
            )
            .bind(owner_scope)
            .bind(namespace)
            .bind(cursor_rev)
            .bind(server_time)
            .bind(synced_at)
            .execute(&mut **tx)
            .await
            .map_err(|e| e.to_string())?;
        }
    }

    Ok(())
}

async fn prune_unseen_full_sync_rows_in_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    owner_scope: &str,
    namespace: &str,
    seen_live_speaker_ids: &HashSet<String>,
    seen_live_sample_ids: &HashSet<String>,
    seen_live_slots: &HashSet<(String, String, String)>,
    pruned_at: &str,
) -> Result<(), String> {
    let mut pruned_slots: HashSet<(String, String, String)> = HashSet::new();

    let existing_cloud_samples: Vec<(String, String, String, String)> = sqlx::query_as(
        "SELECT id, source_id, source_kind, speaker_label
         FROM cloud_voiceprint_samples
         WHERE owner_scope = ? AND namespace = ?",
    )
    .bind(owner_scope)
    .bind(namespace)
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| e.to_string())?;
    for (sample_id, source_id, source_kind, speaker_label) in existing_cloud_samples {
        if !seen_live_sample_ids.contains(&sample_id) {
            sqlx::query(
                "DELETE FROM cloud_voiceprint_samples
                  WHERE owner_scope = ? AND namespace = ? AND id = ?",
            )
            .bind(owner_scope)
            .bind(namespace)
            .bind(&sample_id)
            .execute(&mut **tx)
            .await
            .map_err(|e| e.to_string())?;
            pruned_slots.insert((source_id, source_kind, speaker_label));
        }
    }

    let existing_cloud_speakers: Vec<String> = sqlx::query_scalar(
        "SELECT id FROM cloud_voiceprint_speakers WHERE owner_scope = ? AND namespace = ?",
    )
    .bind(owner_scope)
    .bind(namespace)
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| e.to_string())?;
    for speaker_id in existing_cloud_speakers {
        if !seen_live_speaker_ids.contains(&speaker_id) {
            sqlx::query(
                "DELETE FROM cloud_voiceprint_speakers
                  WHERE owner_scope = ? AND namespace = ? AND id = ?",
            )
            .bind(owner_scope)
            .bind(namespace)
            .bind(&speaker_id)
            .execute(&mut **tx)
            .await
            .map_err(|e| e.to_string())?;
        }
    }

    let existing_synced_local: Vec<(String, String, String, String)> = sqlx::query_as(
        "SELECT meeting_id, source, speaker_label, cloud_sample_id
         FROM voiceprint_samples
         WHERE owner_scope = ? AND namespace = ? AND model = ?
           AND sync_state = 'synced' AND cloud_sample_id IS NOT NULL",
    )
    .bind(owner_scope)
    .bind(namespace)
    .bind(VOICEPRINT_MODEL)
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| e.to_string())?;
    for (meeting_id, source, speaker_label, cloud_sample_id) in existing_synced_local {
        if !seen_live_sample_ids.contains(&cloud_sample_id) {
            let source_kind = map_local_to_cloud_source_kind(&source).to_string();
            pruned_slots.insert((meeting_id.clone(), source_kind, speaker_label.clone()));
            sqlx::query(
                "DELETE FROM voiceprint_samples
                 WHERE owner_scope = ? AND namespace = ? AND model = ?
                   AND meeting_id = ? AND source = ? AND speaker_label = ?
                   AND sync_state = 'synced' AND cloud_sample_id = ?",
            )
            .bind(owner_scope)
            .bind(namespace)
            .bind(VOICEPRINT_MODEL)
            .bind(&meeting_id)
            .bind(&source)
            .bind(&speaker_label)
            .bind(&cloud_sample_id)
            .execute(&mut **tx)
            .await
            .map_err(|e| e.to_string())?;
        }
    }

    // Record deleted-slot tombstones for pruned slots without a live seen sample or remaining row,
    // so startup backfill cannot resurrect remotely deleted samples after a force_full sync.
    for (source_id, source_kind, speaker_label) in pruned_slots {
        if seen_live_slots.contains(&(
            source_id.clone(),
            source_kind.clone(),
            speaker_label.clone(),
        )) {
            continue;
        }
        let remaining_cloud: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM cloud_voiceprint_samples
             WHERE owner_scope = ? AND namespace = ?
               AND source_id = ? AND source_kind = ? AND speaker_label = ?",
        )
        .bind(owner_scope)
        .bind(namespace)
        .bind(&source_id)
        .bind(&source_kind)
        .bind(&speaker_label)
        .fetch_one(&mut **tx)
        .await
        .map_err(|e| e.to_string())?;
        if remaining_cloud > 0 {
            continue;
        }
        let (local_source, _) = map_synced_source_kind(&source_kind);
        let remaining_local: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM voiceprint_samples
             WHERE owner_scope = ? AND namespace = ?
               AND meeting_id = ? AND source = ? AND speaker_label = ?",
        )
        .bind(owner_scope)
        .bind(namespace)
        .bind(&source_id)
        .bind(local_source)
        .bind(&speaker_label)
        .fetch_one(&mut **tx)
        .await
        .map_err(|e| e.to_string())?;
        if remaining_local > 0 {
            continue;
        }
        record_deleted_slot(
            &mut **tx,
            owner_scope,
            namespace,
            &source_id,
            &source_kind,
            &speaker_label,
            pruned_at,
        )
        .await?;
    }

    Ok(())
}

struct PendingLocalSampleRow {
    meeting_id: String,
    source: String,
    cloud_source_kind: String,
    speaker_label: String,
    raw_speaker_name: String,
    updated_at: String,
    item: UpsertSampleItem,
}

async fn load_pending_local_rows(
    pool: &SqlitePool,
    owner_scope: &str,
    namespace: &str,
    self_canonical: Option<&str>,
    slot_filter: Option<(&str, &str)>,
) -> Result<Vec<PendingLocalSampleRow>, String> {
    if owner_scope.is_empty() || namespace.trim().is_empty() {
        return Ok(Vec::new());
    }
    let rows: Vec<(String, String, String, String, String, f64, String)> = if let Some((
        meeting_id,
        speaker_label,
    )) = slot_filter
    {
        sqlx::query_as(
                "SELECT meeting_id, source, speaker_label, speaker_name, embedding_json, speech_seconds, updated_at
                 FROM voiceprint_samples
                 WHERE owner_scope = ? AND namespace = ? AND model = ? AND sync_state = 'pending'
                   AND meeting_id = ? AND speaker_label = ? AND source IN ('live', 'final')
                 ORDER BY updated_at ASC, source ASC",
            )
            .bind(owner_scope)
            .bind(namespace)
            .bind(VOICEPRINT_MODEL)
            .bind(meeting_id)
            .bind(speaker_label)
            .fetch_all(pool)
            .await
            .map_err(|e| e.to_string())?
    } else {
        sqlx::query_as(
                "SELECT meeting_id, source, speaker_label, speaker_name, embedding_json, speech_seconds, updated_at
                 FROM voiceprint_samples
                 WHERE owner_scope = ? AND namespace = ? AND model = ? AND sync_state = 'pending'
                 ORDER BY updated_at ASC, meeting_id ASC, source ASC, speaker_label ASC",
            )
            .bind(owner_scope)
            .bind(namespace)
            .bind(VOICEPRINT_MODEL)
            .fetch_all(pool)
            .await
            .map_err(|e| e.to_string())?
    };

    let mut pending = Vec::new();
    for (mid, source, speaker_label, raw_name, emb_json, speech_seconds, updated_at) in rows {
        let Some(canonical) = canonical_person_name(&raw_name, self_canonical) else {
            continue;
        };
        let Ok(embedding) = serde_json::from_str::<Vec<f32>>(&emb_json) else {
            continue;
        };
        if !is_valid_embedding(&embedding) {
            continue;
        }
        let cloud_kind = map_local_to_cloud_source_kind(&source).to_string();
        pending.push(PendingLocalSampleRow {
            meeting_id: mid.clone(),
            source,
            cloud_source_kind: cloud_kind.clone(),
            speaker_label: speaker_label.clone(),
            raw_speaker_name: raw_name,
            updated_at,
            item: UpsertSampleItem {
                speaker_name: Some(canonical),
                model: Some(VOICEPRINT_MODEL.to_string()),
                source_id: mid,
                source_kind: cloud_kind,
                speaker_label,
                speech_seconds: Some(speech_seconds),
                embedding: Some(embedding),
                ..Default::default()
            },
        });
    }
    Ok(pending)
}

/// Upload pending local samples in atomic batches of `<= 100`.
/// Marks each row `sync_state = 'synced'` with `(cloud_sample_id, cloud_revision)` ONLY after
/// its batch succeeds; on failure, rows remain `sync_state = 'pending'` and an error is returned.
async fn push_pending_rows(
    pool: &SqlitePool,
    client: &VoiceClient,
    owner_scope: &str,
    namespace: &str,
    pending: Vec<PendingLocalSampleRow>,
) -> Result<usize, String> {
    if pending.is_empty() {
        return Ok(0);
    }

    let mut pushed = 0usize;
    for chunk in pending.chunks(CLOUD_PUSH_BATCH_SIZE) {
        let req = UpsertSamplesRequest {
            namespace: Some(namespace.to_string()),
            include_embeddings: Some(true),
            samples: chunk.iter().map(|row| row.item.clone()).collect(),
        };
        let resp = client
            .upsert_samples(&req)
            .await
            .map_err(|e| crate::voice::describe_error(&e))?;

        let mut tx = pool.begin().await.map_err(|e| e.to_string())?;
        apply_cloud_delta_in_tx(
            &mut tx,
            owner_scope,
            namespace,
            &resp.speakers,
            &resp.samples,
            false,
            None,
            None,
            None,
        )
        .await?;

        for row in chunk {
            let returned = resp.samples.iter().find(|s| {
                s.deleted_at.is_none()
                    && s.source_id == row.meeting_id
                    && s.source_kind == row.cloud_source_kind
                    && s.speaker_label == row.speaker_label
            });
            if let Some(cloud_sample) = returned {
                let rev = cloud_sample.revision.min(i64::MAX as u64) as i64;
                sqlx::query(
                    "UPDATE voiceprint_samples
                        SET sync_state = 'synced',
                            cloud_sample_id = ?,
                            cloud_revision = ?
                      WHERE owner_scope = ? AND namespace = ? AND model = ?
                        AND meeting_id = ? AND source = ? AND speaker_label = ?
                        AND sync_state = 'pending'
                        AND speaker_name = ?
                        AND updated_at = ?",
                )
                .bind(&cloud_sample.id)
                .bind(rev)
                .bind(owner_scope)
                .bind(namespace)
                .bind(VOICEPRINT_MODEL)
                .bind(&row.meeting_id)
                .bind(&row.source)
                .bind(&row.speaker_label)
                .bind(&row.raw_speaker_name)
                .bind(&row.updated_at)
                .execute(&mut *tx)
                .await
                .map_err(|e| e.to_string())?;
                pushed += 1;
            }
        }
        tx.commit().await.map_err(|e| e.to_string())?;
    }

    Ok(pushed)
}

async fn push_pending_local_samples(
    pool: &SqlitePool,
    client: &VoiceClient,
    owner_scope: &str,
    namespace: &str,
    self_canonical: Option<&str>,
) -> Result<usize, String> {
    let pending =
        load_pending_local_rows(pool, owner_scope, namespace, self_canonical, None).await?;
    push_pending_rows(pool, client, owner_scope, namespace, pending).await
}

/// Pull cloud voiceprint deltas via snapshot-pinned `page_token` / `next_page_token` pagination
/// (with legacy `next_revision` fallback when `next_page_token` is absent), bounded HTTP 409
/// restart on concurrent gallery mutations, atomic post-walk SQLite commit with final-page cursor
/// advance and full-sync pruning, and upload of durable `sync_state = 'pending'` local samples in
/// chunks <= 100.
pub async fn sync_cloud_voiceprints(
    pool: &SqlitePool,
    client: &VoiceClient,
    namespace: &str,
    self_canonical: Option<&str>,
    force_full: bool,
) -> Result<VoiceprintSyncSummary, String> {
    let owner_scope = owner_scope_for_client(client);
    let prev_state: Option<(i64, Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT cursor_revision, cursor, last_synced_at
         FROM voiceprint_sync_state
         WHERE owner_scope = ? AND namespace = ?",
    )
    .bind(&owner_scope)
    .bind(namespace)
    .fetch_optional(pool)
    .await
    .map_err(|e| e.to_string())?;

    let is_initialized = !force_full
        && prev_state
            .as_ref()
            .and_then(|(_, _, ts)| ts.as_deref())
            .is_some_and(|t| !t.trim().is_empty());
    let is_full_sync = !is_initialized;
    let initial_since_revision: Option<u64> = if is_initialized {
        Some(
            prev_state
                .as_ref()
                .map(|(rev, _, _)| (*rev).max(0) as u64)
                .unwrap_or(0),
        )
    } else {
        None
    };
    let include_deleted = initial_since_revision.is_some();

    let mut walk_pages: Vec<peacockery_voice::VoiceprintGalleryResponse> = Vec::new();
    let mut terminal_cursor_revision = initial_since_revision.unwrap_or(0);

    for attempt in 0..MAX_SNAPSHOT_RESTARTS {
        let mut page_since_revision = initial_since_revision;
        let mut page_token: Option<String> = None;
        let mut seen_page_tokens: HashSet<String> = HashSet::new();
        let mut collected_pages: Vec<peacockery_voice::VoiceprintGalleryResponse> = Vec::new();
        let mut walk_snapshot_revision: Option<u64> = None;
        let mut completed_all_pages = false;
        let mut should_restart_for_snapshot_conflict = false;

        for page_idx in 0..MAX_CLOUD_SYNC_PAGES {
            let gallery = match client
                .get_gallery(&GalleryQuery {
                    namespace: Some(namespace.to_string()),
                    since: None,
                    since_revision: page_since_revision,
                    page_token: page_token.clone(),
                    limit: Some(CLOUD_SYNC_PAGE_LIMIT),
                    include_deleted: Some(include_deleted),
                    include_embeddings: Some(true),
                    model: Some(VOICEPRINT_MODEL.to_string()),
                })
                .await
            {
                Ok(gallery) => gallery,
                Err(err) => {
                    if page_idx > 0
                        && err.status() == Some(409)
                        && attempt + 1 < MAX_SNAPSHOT_RESTARTS
                    {
                        should_restart_for_snapshot_conflict = true;
                        break;
                    }
                    return Err(crate::voice::describe_error(&err));
                }
            };

            let expected_namespace = namespace.trim();
            if gallery.namespace.trim() != expected_namespace {
                return Err(format!(
                    "Voiceprint gallery namespace mismatch: expected '{expected_namespace}', got '{}'.",
                    gallery.namespace.trim()
                ));
            }
            if gallery
                .speakers
                .iter()
                .any(|sp| sp.namespace.trim() != expected_namespace)
            {
                return Err(format!(
                    "Voiceprint gallery speaker namespace did not match requested namespace '{expected_namespace}'."
                ));
            }
            if gallery
                .samples
                .iter()
                .any(|smp| smp.namespace.trim() != expected_namespace)
            {
                return Err(format!(
                    "Voiceprint gallery sample namespace did not match requested namespace '{expected_namespace}'."
                ));
            }

            if (gallery.has_more || page_idx > 0) && gallery.snapshot_revision.is_none() {
                return Err(
                    "Voiceprint gallery multi-page sync requires snapshot_revision on every page."
                        .to_string(),
                );
            }

            if page_idx == 0 {
                walk_snapshot_revision = gallery.snapshot_revision;
            } else if gallery.snapshot_revision != walk_snapshot_revision {
                return Err(
                    "Voiceprint gallery snapshot_revision drifted mid-pagination.".to_string(),
                );
            }

            if let Some(snap_rev) = walk_snapshot_revision {
                if gallery.speakers.iter().any(|sp| sp.revision > snap_rev) {
                    return Err(
                        "Voiceprint gallery speaker revision exceeded snapshot_revision."
                            .to_string(),
                    );
                }
                if gallery.samples.iter().any(|smp| smp.revision > snap_rev) {
                    return Err(
                        "Voiceprint gallery sample revision exceeded snapshot_revision."
                            .to_string(),
                    );
                }
            }

            let has_more = gallery.has_more;
            let next_page_token = gallery
                .next_page_token
                .as_deref()
                .map(str::trim)
                .filter(|t| !t.is_empty())
                .map(str::to_string);
            let next_revision = gallery.next_revision;
            let page_cursor_revision = gallery.cursor_revision;

            collected_pages.push(gallery);

            if !has_more {
                if let Some(snap_rev) = walk_snapshot_revision {
                    if page_cursor_revision != snap_rev {
                        return Err(
                            "Voiceprint gallery terminal cursor_revision did not match snapshot_revision."
                                .to_string(),
                        );
                    }
                } else {
                    for page in &collected_pages {
                        if page
                            .speakers
                            .iter()
                            .any(|sp| sp.revision > page_cursor_revision)
                        {
                            return Err(
                                "Voiceprint gallery speaker revision exceeded terminal cursor_revision."
                                    .to_string(),
                            );
                        }
                        if page
                            .samples
                            .iter()
                            .any(|smp| smp.revision > page_cursor_revision)
                        {
                            return Err(
                                "Voiceprint gallery sample revision exceeded terminal cursor_revision."
                                    .to_string(),
                            );
                        }
                    }
                }
                terminal_cursor_revision = page_cursor_revision;
                completed_all_pages = true;
                break;
            }

            if let Some(token) = next_page_token {
                if !seen_page_tokens.insert(token.clone()) {
                    return Err(
                        "Voiceprint gallery pagination returned a duplicate next_page_token."
                            .to_string(),
                    );
                }
                page_token = Some(token);
                continue;
            }

            let Some(next_rev) = next_revision else {
                return Err(
                    "Voiceprint gallery pagination failed to advance (missing next_page_token and next_revision)."
                        .to_string(),
                );
            };
            if let Some(prev) = page_since_revision {
                if next_rev <= prev {
                    return Err(format!(
                        "Voiceprint gallery pagination failed to advance at revision {next_rev}."
                    ));
                }
            }
            page_since_revision = Some(next_rev);
            page_token = None;
        }

        if should_restart_for_snapshot_conflict {
            continue;
        }
        if !completed_all_pages {
            return Err(format!(
                "Voiceprint gallery pagination exceeded maximum page limit ({MAX_CLOUD_SYNC_PAGES})."
            ));
        }
        walk_pages = collected_pages;
        break;
    }

    let latest_cursor_revision = if is_full_sync {
        terminal_cursor_revision
    } else {
        initial_since_revision
            .unwrap_or(0)
            .max(terminal_cursor_revision)
    };
    let latest_server_time = walk_pages.last().map(|page| page.server_time.clone());
    let latest_synced_at = Utc::now().to_rfc3339();

    let mut all_speakers: Vec<CloudSpeaker> = Vec::new();
    let mut all_samples: Vec<CloudSample> = Vec::new();
    let mut speaker_live_state: HashMap<String, (u64, bool)> = HashMap::new();
    type SampleLiveEntry = (u64, bool, (String, String, String));
    let mut sample_live_state: HashMap<String, SampleLiveEntry> = HashMap::new();

    for page in walk_pages {
        if is_full_sync {
            for sp in &page.speakers {
                let is_live = sp.deleted_at.is_none();
                speaker_live_state
                    .entry(sp.id.clone())
                    .and_modify(|(prev_rev, prev_live)| {
                        if sp.revision > *prev_rev || (sp.revision == *prev_rev && !is_live) {
                            *prev_rev = sp.revision;
                            *prev_live = is_live;
                        }
                    })
                    .or_insert((sp.revision, is_live));
            }
            for smp in &page.samples {
                let is_live = smp.deleted_at.is_none();
                let slot = (
                    smp.source_id.clone(),
                    smp.source_kind.clone(),
                    smp.speaker_label.clone(),
                );
                sample_live_state
                    .entry(smp.id.clone())
                    .and_modify(|(prev_rev, prev_live, prev_slot)| {
                        if smp.revision > *prev_rev || (smp.revision == *prev_rev && !is_live) {
                            *prev_rev = smp.revision;
                            *prev_live = is_live;
                            *prev_slot = slot.clone();
                        }
                    })
                    .or_insert((smp.revision, is_live, slot));
            }
        }
        all_speakers.extend(page.speakers);
        all_samples.extend(page.samples);
    }

    let seen_live_speaker_ids: HashSet<String> = speaker_live_state
        .into_iter()
        .filter_map(|(id, (_, is_live))| is_live.then_some(id))
        .collect();
    let seen_live_slots: HashSet<(String, String, String)> = sample_live_state
        .values()
        .filter(|(_, is_live, _)| *is_live)
        .map(|(_, _, slot)| slot.clone())
        .collect();
    let seen_live_sample_ids: HashSet<String> = sample_live_state
        .into_iter()
        .filter_map(|(id, (_, is_live, _))| is_live.then_some(id))
        .collect();

    let mut tx = pool.begin().await.map_err(|e| e.to_string())?;
    apply_cloud_delta_in_tx(
        &mut tx,
        &owner_scope,
        namespace,
        &all_speakers,
        &all_samples,
        is_full_sync,
        Some(latest_cursor_revision),
        latest_server_time.as_deref(),
        Some(&latest_synced_at),
    )
    .await?;
    if is_full_sync {
        prune_unseen_full_sync_rows_in_tx(
            &mut tx,
            &owner_scope,
            namespace,
            &seen_live_speaker_ids,
            &seen_live_sample_ids,
            &seen_live_slots,
            &latest_synced_at,
        )
        .await?;
    }
    tx.commit().await.map_err(|e| e.to_string())?;

    let pushed_samples =
        push_pending_local_samples(pool, client, &owner_scope, namespace, self_canonical).await?;

    let speakers_synced: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM cloud_voiceprint_speakers WHERE owner_scope = ? AND namespace = ?",
    )
    .bind(&owner_scope)
    .bind(namespace)
    .fetch_one(pool)
    .await
    .map_err(|e| e.to_string())?;
    let samples_synced: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM cloud_voiceprint_samples WHERE owner_scope = ? AND namespace = ? AND model = ?",
    )
    .bind(&owner_scope)
    .bind(namespace)
    .bind(VOICEPRINT_MODEL)
    .fetch_one(pool)
    .await
    .map_err(|e| e.to_string())?;

    Ok(VoiceprintSyncSummary {
        namespace: namespace.to_string(),
        cursor_revision: latest_cursor_revision,
        cursor: latest_server_time,
        last_synced_at: latest_synced_at,
        speakers_synced: speakers_synced.max(0) as usize,
        samples_synced: samples_synced.max(0) as usize,
        pushed_samples,
    })
}

pub async fn list_merged_voiceprint_speakers(
    pool: &SqlitePool,
    owner_scope: &str,
    namespace: &str,
    self_canonical: Option<&str>,
    synced_path: Option<&Path>,
) -> Result<Vec<VoiceprintSpeakerItem>, String> {
    type CloudSpeakerRow = (
        String,
        String,
        String,
        String,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        i64,
        i64,
        f64,
        String,
    );

    let cloud_speakers: Vec<CloudSpeakerRow> = sqlx::query_as(
        "SELECT id, namespace, display_name, aliases_json, email, company, phone, contact_ref, notes,
                cloud_revision, sample_count, speech_seconds, updated_at
         FROM cloud_voiceprint_speakers
         WHERE owner_scope = ? AND namespace = ?
         ORDER BY LOWER(display_name) ASC, display_name ASC",
    )
    .bind(owner_scope)
    .bind(namespace)
    .fetch_all(pool)
    .await
    .map_err(|e| e.to_string())?;

    let cloud_slots_rows: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT source_id, source_kind, speaker_label
         FROM cloud_voiceprint_samples
         WHERE owner_scope = ? AND namespace = ? AND model = ?",
    )
    .bind(owner_scope)
    .bind(namespace)
    .bind(VOICEPRINT_MODEL)
    .fetch_all(pool)
    .await
    .map_err(|e| e.to_string())?;
    let synced_with_cloud = has_cloud_sync_state(pool, owner_scope, namespace).await?;
    let has_cloud_cache =
        !cloud_speakers.is_empty() || !cloud_slots_rows.is_empty() || synced_with_cloud;
    let cloud_slots: HashSet<(String, String, String)> = cloud_slots_rows.into_iter().collect();

    let mut items: Vec<VoiceprintSpeakerItem> = Vec::new();
    let mut name_to_idx: HashMap<String, usize> = HashMap::new();

    for (
        id,
        ns,
        display_name,
        aliases_json,
        email,
        company,
        phone,
        contact_ref,
        notes,
        cloud_revision,
        sample_count,
        speech_seconds,
        updated_at,
    ) in cloud_speakers
    {
        let aliases = parse_aliases_json(&aliases_json);
        let idx = items.len();
        name_to_idx.insert(display_name.to_lowercase(), idx);
        for alias in &aliases {
            name_to_idx.entry(alias.to_lowercase()).or_insert(idx);
        }
        items.push(VoiceprintSpeakerItem {
            id: Some(id),
            display_name,
            aliases,
            email,
            company,
            phone,
            contact_ref,
            notes,
            revision: cloud_revision.max(0) as u64,
            sample_count: sample_count.max(0) as usize,
            speech_seconds: (speech_seconds * 10.0).round() / 10.0,
            namespace: ns,
            source: "cloud".to_string(),
            updated_at: Some(updated_at),
        });
    }

    let local_rows: Vec<(String, String, String, String, f64, String)> = sqlx::query_as(
        "SELECT meeting_id, source, speaker_label, speaker_name, speech_seconds, updated_at
         FROM voiceprint_samples
         WHERE model = ?
           AND (
               (owner_scope = ? AND namespace = ?)
               OR (? = '' AND owner_scope = '' AND namespace = '')
           )",
    )
    .bind(VOICEPRINT_MODEL)
    .bind(owner_scope)
    .bind(namespace)
    .bind(owner_scope)
    .fetch_all(pool)
    .await
    .map_err(|e| e.to_string())?;

    let mut local_keys: HashSet<(String, String, String)> = HashSet::new();
    for (mid, source, speaker_label, raw_name, secs, updated_at) in local_rows {
        local_keys.insert((mid.clone(), source.clone(), speaker_label.clone()));
        let Some(name) = canonical_person_name(&raw_name, self_canonical) else {
            continue;
        };
        let key = name.to_lowercase();
        let cloud_kind = map_local_to_cloud_source_kind(&source).to_string();
        let already_in_cloud = cloud_slots.contains(&(mid, cloud_kind, speaker_label));

        if let Some(&idx) = name_to_idx.get(&key) {
            let item = &mut items[idx];
            if item.source == "cloud" {
                item.source = "both".to_string();
            }
            if !already_in_cloud {
                item.sample_count += 1;
                item.speech_seconds = ((item.speech_seconds + secs) * 10.0).round() / 10.0;
            }
            if item
                .updated_at
                .as_deref()
                .is_none_or(|prev| updated_at.as_str() > prev)
            {
                item.updated_at = Some(updated_at);
            }
        } else {
            let idx = items.len();
            name_to_idx.insert(key, idx);
            items.push(VoiceprintSpeakerItem {
                id: None,
                display_name: name,
                aliases: Vec::new(),
                email: None,
                company: None,
                phone: None,
                contact_ref: None,
                notes: None,
                revision: 0,
                sample_count: 1,
                speech_seconds: (secs * 10.0).round() / 10.0,
                namespace: namespace.to_string(),
                source: "local".to_string(),
                updated_at: Some(updated_at),
            });
        }
    }

    if !has_cloud_cache {
        if let Some(synced) = synced_path.and_then(|p| load_synced_voiceprints(p, namespace)) {
            for sample in synced.samples {
                if !is_valid_embedding(&sample.embedding) {
                    continue;
                }
                let Some(name) = canonical_person_name(&sample.speaker_name, self_canonical) else {
                    continue;
                };
                let (mapped_source, _) = map_synced_source_kind(&sample.source_kind);
                if local_keys.contains(&(
                    sample.source_id,
                    mapped_source.to_string(),
                    sample.speaker_label,
                )) {
                    continue;
                }
                let key = name.to_lowercase();
                if let Some(&idx) = name_to_idx.get(&key) {
                    let item = &mut items[idx];
                    item.sample_count += 1;
                    item.speech_seconds =
                        ((item.speech_seconds + sample.speech_seconds) * 10.0).round() / 10.0;
                } else {
                    let idx = items.len();
                    name_to_idx.insert(key, idx);
                    items.push(VoiceprintSpeakerItem {
                        id: None,
                        display_name: name,
                        aliases: Vec::new(),
                        email: None,
                        company: None,
                        phone: None,
                        contact_ref: None,
                        notes: None,
                        revision: 0,
                        sample_count: 1,
                        speech_seconds: (sample.speech_seconds * 10.0).round() / 10.0,
                        namespace: namespace.to_string(),
                        source: "legacy".to_string(),
                        updated_at: sample.updated_at.or_else(|| synced.updated_at.clone()),
                    });
                }
            }
        }
    }

    items.sort_by(|a, b| {
        a.display_name
            .to_lowercase()
            .cmp(&b.display_name.to_lowercase())
            .then_with(|| a.display_name.cmp(&b.display_name))
    });
    Ok(items)
}

pub async fn upsert_cloud_speaker_and_cache(
    pool: &SqlitePool,
    client: &VoiceClient,
    namespace: &str,
    mut input: UpsertSpeakerRequest,
) -> Result<CloudSpeaker, String> {
    let owner_scope = owner_scope_for_client(client);
    if input
        .namespace
        .as_deref()
        .is_none_or(|ns| ns.trim().is_empty())
    {
        input.namespace = Some(namespace.to_string());
    }
    let speaker = client
        .upsert_speaker(&input)
        .await
        .map_err(|e| crate::voice::describe_error(&e))?;
    upsert_cloud_speaker_row(pool, &owner_scope, &speaker).await?;
    Ok(speaker)
}

pub async fn update_cloud_speaker_and_cache(
    pool: &SqlitePool,
    client: &VoiceClient,
    speaker_id: &str,
    patch: &UpdateSpeakerRequest,
) -> Result<CloudSpeaker, String> {
    let owner_scope = owner_scope_for_client(client);
    let old_row: Option<(String, String)> = sqlx::query_as(
        "SELECT namespace, display_name FROM cloud_voiceprint_speakers WHERE owner_scope = ? AND id = ?",
    )
    .bind(&owner_scope)
    .bind(speaker_id)
    .fetch_optional(pool)
    .await
    .map_err(|e| e.to_string())?;

    let updated = client
        .update_speaker(speaker_id, patch)
        .await
        .map_err(|e| crate::voice::describe_error(&e))?;

    let mut tx = pool.begin().await.map_err(|e| e.to_string())?;
    upsert_cloud_speaker_row(&mut *tx, &owner_scope, &updated).await?;
    if let Some((ns, prev)) = old_row {
        if !prev.eq_ignore_ascii_case(&updated.display_name) {
            sqlx::query(
                "UPDATE voiceprint_samples
                    SET speaker_name = ?
                  WHERE owner_scope = ? AND namespace = ?
                    AND (
                        cloud_sample_id IN (
                            SELECT id FROM cloud_voiceprint_samples
                             WHERE owner_scope = ? AND namespace = ? AND speaker_id = ?
                        )
                        OR LOWER(speaker_name) = LOWER(?)
                    )",
            )
            .bind(&updated.display_name)
            .bind(&owner_scope)
            .bind(&ns)
            .bind(&owner_scope)
            .bind(&ns)
            .bind(&updated.id)
            .bind(&prev)
            .execute(&mut *tx)
            .await
            .map_err(|e| e.to_string())?;
        }
    }
    tx.commit().await.map_err(|e| e.to_string())?;
    Ok(updated)
}

pub async fn merge_cloud_speaker_and_cache(
    pool: &SqlitePool,
    client: &VoiceClient,
    target_speaker_id: &str,
    source_speaker_id: &str,
    self_canonical: Option<&str>,
) -> Result<MergeSpeakerResponse, String> {
    let owner_scope = owner_scope_for_client(client);
    let source_old: Option<(String, String)> = sqlx::query_as(
        "SELECT namespace, display_name FROM cloud_voiceprint_speakers WHERE owner_scope = ? AND id = ?",
    )
    .bind(&owner_scope)
    .bind(source_speaker_id)
    .fetch_optional(pool)
    .await
    .map_err(|e| e.to_string())?;

    let merged = client
        .merge_speaker(target_speaker_id, source_speaker_id)
        .await
        .map_err(|e| crate::voice::describe_error(&e))?;

    let mut tx = pool.begin().await.map_err(|e| e.to_string())?;
    sqlx::query(
        "UPDATE cloud_voiceprint_samples
            SET speaker_id = ?
          WHERE owner_scope = ? AND speaker_id = ?",
    )
    .bind(&merged.speaker.id)
    .bind(&owner_scope)
    .bind(source_speaker_id)
    .execute(&mut *tx)
    .await
    .map_err(|e| e.to_string())?;
    upsert_cloud_speaker_row(&mut *tx, &owner_scope, &merged.speaker).await?;
    sqlx::query("DELETE FROM cloud_voiceprint_speakers WHERE owner_scope = ? AND id = ?")
        .bind(&owner_scope)
        .bind(source_speaker_id)
        .execute(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;
    if let Some((ns, prev)) = source_old {
        sqlx::query(
            "UPDATE voiceprint_samples
                SET speaker_name = ?
              WHERE owner_scope = ? AND namespace = ?
                AND (
                    cloud_sample_id IN (
                        SELECT id FROM cloud_voiceprint_samples
                         WHERE owner_scope = ? AND namespace = ? AND speaker_id = ?
                    )
                    OR LOWER(speaker_name) = LOWER(?)
                )",
        )
        .bind(&merged.speaker.display_name)
        .bind(&owner_scope)
        .bind(&ns)
        .bind(&owner_scope)
        .bind(&ns)
        .bind(&merged.speaker.id)
        .bind(&prev)
        .execute(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;
    }
    tx.commit().await.map_err(|e| e.to_string())?;

    // Best-effort incremental delta sync when already initialized to prune superseded sample tombstones.
    if has_cloud_sync_state(pool, &owner_scope, &merged.speaker.namespace)
        .await
        .unwrap_or(false)
    {
        let _ = sync_cloud_voiceprints(
            pool,
            client,
            &merged.speaker.namespace,
            self_canonical,
            false,
        )
        .await;
    }

    Ok(merged)
}

pub async fn delete_cloud_speaker_and_cache(
    pool: &SqlitePool,
    client: &VoiceClient,
    active_namespace: &str,
    speaker_id: &str,
) -> Result<DeleteSpeakerResponse, String> {
    let owner_scope = owner_scope_for_client(client);
    let cached_speaker: Option<(String, String)> = sqlx::query_as(
        "SELECT namespace, display_name FROM cloud_voiceprint_speakers WHERE owner_scope = ? AND id = ?",
    )
    .bind(&owner_scope)
    .bind(speaker_id)
    .fetch_optional(pool)
    .await
    .map_err(|e| e.to_string())?;
    let target_ns = cached_speaker
        .as_ref()
        .map(|(ns, _)| ns.as_str())
        .unwrap_or(active_namespace)
        .to_string();

    let deleted = client
        .delete_speaker(speaker_id)
        .await
        .map_err(|e| crate::voice::describe_error(&e))?;

    let now = Utc::now().to_rfc3339();
    let mut tx = pool.begin().await.map_err(|e| e.to_string())?;

    let cached_samples: Vec<(String, String, String, String)> = sqlx::query_as(
        "SELECT id, source_id, source_kind, speaker_label
         FROM cloud_voiceprint_samples
         WHERE owner_scope = ? AND namespace = ? AND speaker_id = ?",
    )
    .bind(&owner_scope)
    .bind(&target_ns)
    .bind(speaker_id)
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| e.to_string())?;

    for (sample_id, source_id, source_kind, speaker_label) in cached_samples {
        let (local_source, _) = map_synced_source_kind(&source_kind);
        sqlx::query(
            "DELETE FROM voiceprint_samples
             WHERE owner_scope = ? AND namespace = ?
               AND (
                   cloud_sample_id = ?
                   OR (meeting_id = ? AND source = ? AND speaker_label = ?)
               )",
        )
        .bind(&owner_scope)
        .bind(&target_ns)
        .bind(&sample_id)
        .bind(&source_id)
        .bind(local_source)
        .bind(&speaker_label)
        .execute(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;

        record_deleted_slot(
            &mut *tx,
            &owner_scope,
            &target_ns,
            &source_id,
            &source_kind,
            &speaker_label,
            &now,
        )
        .await?;
    }

    if let Some((_, display_name)) = cached_speaker {
        let owned_local_rows: Vec<(String, String, String)> = sqlx::query_as(
            "SELECT meeting_id, source, speaker_label
             FROM voiceprint_samples
             WHERE owner_scope = ? AND namespace = ? AND LOWER(speaker_name) = LOWER(?)",
        )
        .bind(&owner_scope)
        .bind(&target_ns)
        .bind(&display_name)
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;

        for (mid, source, speaker_label) in owned_local_rows {
            let source_kind = map_local_to_cloud_source_kind(&source);
            record_deleted_slot(
                &mut *tx,
                &owner_scope,
                &target_ns,
                &mid,
                source_kind,
                &speaker_label,
                &now,
            )
            .await?;
        }

        sqlx::query(
            "DELETE FROM voiceprint_samples
             WHERE owner_scope = ? AND namespace = ? AND LOWER(speaker_name) = LOWER(?)",
        )
        .bind(&owner_scope)
        .bind(&target_ns)
        .bind(&display_name)
        .execute(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;
    }

    sqlx::query("DELETE FROM cloud_voiceprint_samples WHERE owner_scope = ? AND speaker_id = ?")
        .bind(&owner_scope)
        .bind(speaker_id)
        .execute(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;
    sqlx::query("DELETE FROM cloud_voiceprint_speakers WHERE owner_scope = ? AND id = ?")
        .bind(&owner_scope)
        .bind(speaker_id)
        .execute(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;

    tx.commit().await.map_err(|e| e.to_string())?;
    Ok(deleted)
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

#[allow(clippy::too_many_arguments)]
async fn upsert_local_sample(
    pool: &SqlitePool,
    meeting_id: &str,
    source: &str,
    speaker_label: &str,
    canonical_name: &str,
    embedding: &[f32],
    speech_seconds: f64,
    owner_scope: Option<&str>,
    namespace: Option<&str>,
    sync_state: &str,
) -> Result<String, String> {
    let emb_json = serde_json::to_string(embedding).map_err(|e| e.to_string())?;
    let updated_at = Utc::now().to_rfc3339();
    let owner_scope = owner_scope.unwrap_or("").trim();
    let namespace = namespace.unwrap_or("").trim();
    sqlx::query(
        "INSERT INTO voiceprint_samples
            (owner_scope, namespace, meeting_id, source, speaker_label, speaker_name, model, embedding_json, speech_seconds, updated_at, sync_state, cloud_sample_id, cloud_revision)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)
         ON CONFLICT(owner_scope, namespace, model, meeting_id, source, speaker_label) DO UPDATE SET
            speaker_name = excluded.speaker_name,
            embedding_json = excluded.embedding_json,
            speech_seconds = excluded.speech_seconds,
            updated_at = excluded.updated_at,
            sync_state = excluded.sync_state",
    )
    .bind(owner_scope)
    .bind(namespace)
    .bind(meeting_id)
    .bind(source)
    .bind(speaker_label)
    .bind(canonical_name)
    .bind(VOICEPRINT_MODEL)
    .bind(emb_json)
    .bind(speech_seconds)
    .bind(&updated_at)
    .bind(sync_state)
    .execute(pool)
    .await
    .map_err(|e| e.to_string())?;
    Ok(updated_at)
}

#[cfg(test)]
async fn upsert_sample(
    pool: &SqlitePool,
    meeting_id: &str,
    source: &str,
    speaker_label: &str,
    canonical_name: &str,
    embedding: &[f32],
    speech_seconds: f64,
) -> Result<(), String> {
    upsert_local_sample(
        pool,
        meeting_id,
        source,
        speaker_label,
        canonical_name,
        embedding,
        speech_seconds,
        None,
        None,
        "local_only",
    )
    .await?;
    Ok(())
}

/// Enroll all manual-named clusters matching `only_name` (or all manual-named clusters when `None`)
/// in one meeting, skipping clusters already enrolled (including pre-migration `local_only` rows),
/// already present in cloud cache, or tombstoned in `voiceprint_deleted_slots` unless `force` is true.
pub async fn enroll_meeting_manual_speakers(
    pool: &SqlitePool,
    client: &VoiceClient,
    meeting_id: &str,
    self_canonical: Option<&str>,
    only_name: Option<&str>,
    force: bool,
    cloud_namespace: Option<&str>,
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

    let owner_scope = owner_scope_for_client(client);
    let target_ns = cloud_namespace.map(str::to_string);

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
    let cloud_source_kind = map_local_to_cloud_source_kind(chosen_source);

    let mut skip_labels: HashSet<String> = HashSet::new();
    if !force {
        // Skip any slot already present in voiceprint_samples (including pre-migration local_only rows)
        // so backfill never hijacks or re-uploads legacy biometric data into another namespace.
        let existing_local: Vec<String> = sqlx::query_scalar(
            "SELECT speaker_label FROM voiceprint_samples WHERE meeting_id = ? AND source = ? AND model = ?",
        )
        .bind(meeting_id)
        .bind(chosen_source)
        .bind(VOICEPRINT_MODEL)
        .fetch_all(pool)
        .await
        .map_err(|e| e.to_string())?;
        skip_labels.extend(existing_local);

        if let Some(ns) = target_ns.as_deref() {
            let existing_cloud: Vec<String> = sqlx::query_scalar(
                "SELECT speaker_label
                 FROM cloud_voiceprint_samples
                 WHERE owner_scope = ? AND namespace = ? AND model = ?
                   AND source_id = ? AND source_kind = ?",
            )
            .bind(&owner_scope)
            .bind(ns)
            .bind(VOICEPRINT_MODEL)
            .bind(meeting_id)
            .bind(cloud_source_kind)
            .fetch_all(pool)
            .await
            .map_err(|e| e.to_string())?;
            skip_labels.extend(existing_cloud);

            let deleted_slots: Vec<String> = sqlx::query_scalar(
                "SELECT speaker_label
                 FROM voiceprint_deleted_slots
                 WHERE owner_scope = ? AND namespace = ?
                   AND source_id = ? AND source_kind = ?",
            )
            .bind(&owner_scope)
            .bind(ns)
            .bind(meeting_id)
            .bind(cloud_source_kind)
            .fetch_all(pool)
            .await
            .map_err(|e| e.to_string())?;
            skip_labels.extend(deleted_slots);
        }
    }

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
        if skip_labels.contains(&label) {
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
                    let (scope_opt, ns_opt, sync_state) = match target_ns.as_deref() {
                        Some(ns) => (Some(owner_scope.as_str()), Some(ns), "pending"),
                        None => (None, None, "local_only"),
                    };
                    upsert_local_sample(
                        pool,
                        meeting_id,
                        chosen_source,
                        &label,
                        &canonical,
                        &resp.voiceprint,
                        resp.speech_seconds,
                        scope_opt,
                        ns_opt,
                        sync_state,
                    )
                    .await?;
                    if force {
                        if let Some(ns) = target_ns.as_deref() {
                            let _ = sqlx::query(
                                "DELETE FROM voiceprint_deleted_slots
                                 WHERE owner_scope = ? AND namespace = ?
                                   AND source_id = ? AND source_kind = ? AND speaker_label = ?",
                            )
                            .bind(&owner_scope)
                            .bind(ns)
                            .bind(meeting_id)
                            .bind(cloud_source_kind)
                            .bind(&label)
                            .execute(pool)
                            .await;
                        }
                    }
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

    if let Some(ns) = target_ns.as_deref() {
        if enrolled > 0 {
            if let Err(err) =
                push_pending_local_samples(pool, client, &owner_scope, ns, self_canonical).await
            {
                log::warn!("Deferred cloud voiceprint push (rows remain pending): {err}");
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

/// Allocate per-`(meeting_id, speaker_label)` generation tickets synchronously right after
/// `rename_speaker` commits, so rapid consecutive renames (`Them 1 -> Alice -> Bob`) are
/// strictly ordered before background tasks even begin polling.
pub async fn begin_speaker_rename_tickets(
    pool: &SqlitePool,
    meeting_id: &str,
    new_name: &str,
) -> Vec<(String, SlotTicket)> {
    let labels: Vec<String> = sqlx::query_scalar(
        "SELECT DISTINCT label FROM speaker_names WHERE meeting_id = ? AND name = ? AND manual = 1 ORDER BY label ASC",
    )
    .bind(meeting_id)
    .bind(new_name)
    .fetch_all(pool)
    .await
    .unwrap_or_default();

    labels
        .into_iter()
        .map(|label| {
            let ticket = SLOT_RENAME_COORDINATOR.begin(meeting_id, &label);
            (label, ticket)
        })
        .collect()
}

/// Serialized, generation-fenced handler for a single renamed `(meeting_id, speaker_label)` slot:
/// 1. Immediately updates existing local `voiceprint_samples` rows for BOTH `live` AND `final`
///    sources in `(owner_scope, namespace)` to the latest canonical speaker name (`sync_state = 'pending'`).
/// 2. Optionally extracts a fresh embedding from audio for the best source (`final` preferred over `live`),
///    aborting cleanly if a newer rename generation superseded this ticket while extraction was in flight.
/// 3. Pushes ALL pending slots (`live` and `final`) for `(meeting_id, speaker_label)` to the cloud
///    independently of whether fresh audio extraction ran or failed.
#[allow(clippy::too_many_arguments)]
pub async fn handle_speaker_renamed_slot(
    pool: &SqlitePool,
    client: &VoiceClient,
    meeting_id: &str,
    speaker_label: &str,
    new_name: &str,
    self_canonical: Option<&str>,
    namespace: &str,
    ticket: SlotTicket,
) -> Result<usize, String> {
    let _guard = ticket.lock().await;
    if !ticket.is_current() {
        return Ok(0);
    }

    let Some(canonical) = canonical_person_name(new_name, self_canonical) else {
        return Ok(0);
    };
    let owner_scope = owner_scope_for_client(client);

    // Immediately reconcile BOTH `live` and `final` local samples for this slot into the durable pending queue.
    let now = Utc::now().to_rfc3339();
    let updated_existing = sqlx::query(
        "UPDATE voiceprint_samples
            SET speaker_name = ?,
                sync_state = 'pending',
                updated_at = ?
          WHERE meeting_id = ?
            AND speaker_label = ?
            AND source IN ('live', 'final')
            AND owner_scope = ?
            AND namespace = ?
            AND model = ?",
    )
    .bind(&canonical)
    .bind(&now)
    .bind(meeting_id)
    .bind(speaker_label)
    .bind(&owner_scope)
    .bind(namespace)
    .bind(VOICEPRINT_MODEL)
    .execute(pool)
    .await
    .map_err(|e| e.to_string())?
    .rows_affected() as usize;

    sqlx::query(
        "DELETE FROM voiceprint_deleted_slots
         WHERE owner_scope = ? AND namespace = ?
           AND source_id = ? AND speaker_label = ?
           AND source_kind IN ('meetily-live', 'meetily-final')",
    )
    .bind(&owner_scope)
    .bind(namespace)
    .bind(meeting_id)
    .bind(speaker_label)
    .execute(pool)
    .await
    .map_err(|e| e.to_string())?;

    // Best-effort fresh audio extraction for the preferred source (`final` over `live`).
    let mut freshly_enrolled = 0usize;
    if let Ok(Some(meeting)) = MeetingsRepository::get(pool, meeting_id).await {
        if let Some(folder_str) = meeting.folder_path {
            let folder = PathBuf::from(&folder_str);
            if find_finished_audio(&folder).is_some() || find_live_journal(&folder).is_some() {
                let manual_sources: Vec<String> = sqlx::query_scalar(
                    "SELECT source FROM speaker_names WHERE meeting_id = ? AND label = ? AND manual = 1",
                )
                .bind(meeting_id)
                .bind(speaker_label)
                .fetch_all(pool)
                .await
                .unwrap_or_default();

                let chosen_source = if manual_sources.iter().any(|s| s == "final") {
                    Some("final")
                } else if manual_sources.iter().any(|s| s == "live") {
                    Some("live")
                } else {
                    None
                };

                if let Some(source) = chosen_source {
                    if let Ok(all_turns) = load_source_turns(pool, meeting_id, source).await {
                        let clean_turns = remove_overlaps(&all_turns);
                        if let Some(segs) = clean_turns.get(speaker_label) {
                            if total_seconds(segs) >= MIN_ENROLL_SPEECH_S && ticket.is_current() {
                                let mut seg_map = BTreeMap::new();
                                seg_map.insert(speaker_label.to_string(), segs.clone());
                                let folder_for_pack = folder.clone();
                                let packed_res = tokio::task::spawn_blocking(move || {
                                    pack_each_speaker_to_wav_b64(
                                        &folder_for_pack,
                                        &seg_map,
                                        MAX_ENROLL_SPEECH_S,
                                    )
                                })
                                .await;

                                if let Ok(Ok(packed)) = packed_res {
                                    if let Some((wav_b64, mapped_segs)) = packed.get(speaker_label)
                                    {
                                        if !ticket.is_current() {
                                            return Ok(0);
                                        }
                                        let req = VoiceprintCreateRequest {
                                            audio_base64: Some(wav_b64.clone()),
                                            segments: Some(mapped_segs.clone()),
                                            max_speech_seconds: Some(MAX_ENROLL_SPEECH_S as f32),
                                            ..Default::default()
                                        };
                                        match client.create_voiceprint(&req).await {
                                            Ok(resp) => {
                                                // Re-check generation after awaiting network I/O!
                                                if !ticket.is_current() {
                                                    return Ok(0);
                                                }
                                                if resp.voiceprint.len() == 256
                                                    && resp.speech_seconds > 0.0
                                                {
                                                    upsert_local_sample(
                                                        pool,
                                                        meeting_id,
                                                        source,
                                                        speaker_label,
                                                        &canonical,
                                                        &resp.voiceprint,
                                                        resp.speech_seconds,
                                                        Some(&owner_scope),
                                                        Some(namespace),
                                                        "pending",
                                                    )
                                                    .await?;
                                                    freshly_enrolled = 1;
                                                }
                                            }
                                            Err(err) => {
                                                log::warn!(
                                                    "Fresh voiceprint extraction skipped for ({meeting_id}, {speaker_label}): {err}"
                                                );
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    if !ticket.is_current() {
        return Ok(0);
    }

    // Push ALL pending local rows (`live` and `final`) for this `(meeting_id, speaker_label)`.
    let pending = load_pending_local_rows(
        pool,
        &owner_scope,
        namespace,
        self_canonical,
        Some((meeting_id, speaker_label)),
    )
    .await?;
    if !pending.is_empty() {
        if let Err(err) = push_pending_rows(pool, client, &owner_scope, namespace, pending).await {
            log::warn!("Deferred cloud voiceprint push for ({meeting_id}, {speaker_label}): {err}");
        }
    }

    Ok(updated_existing.max(freshly_enrolled))
}

/// Identify unnamed speakers in `meeting_id` for `source` ('live' or 'final').
#[allow(clippy::too_many_arguments)]
pub async fn identify_meeting(
    pool: &SqlitePool,
    client: &VoiceClient,
    meeting_id: &str,
    source: &str,
    self_canonical: Option<&str>,
    namespace: &str,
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

    // Exclude already-named people in this meeting from stealing another speaker slot.
    let used_names: HashSet<String> = named_map
        .values()
        .filter_map(|(n, _)| canonical_person_name(n, self_canonical))
        .map(|n| n.to_lowercase())
        .collect();

    let owner_scope = owner_scope_for_client(client);
    let cloud_synced_ready = can_use_cloud_gallery_namespace(
        pool,
        &owner_scope,
        namespace,
        meeting_id,
        used_names.is_empty(),
    )
    .await;

    let (gallery_namespace, gallery_model, voiceprints) = if cloud_synced_ready {
        (
            Some(namespace.to_string()),
            Some(VOICEPRINT_MODEL.to_string()),
            Vec::new(),
        )
    } else {
        let full_gallery = build_enrolled_gallery_for_namespace(
            pool,
            &owner_scope,
            namespace,
            self_canonical,
            Some(meeting_id),
            synced_path,
        )
        .await?;
        let available_gallery: Vec<VoiceprintEntry> = full_gallery
            .into_iter()
            .filter(|e| !used_names.contains(&e.label.to_lowercase()))
            .collect();
        if available_gallery.is_empty() {
            return Ok(IdentifySummary {
                auto_named: 0,
                suggested: 0,
            });
        }
        (None, None, available_gallery)
    };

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

    let req = VoiceprintIdentifyRequest {
        audio_base64: Some(wav_b64),
        gallery_model,
        gallery_namespace,
        segments_by_speaker: Some(remapped),
        voiceprints,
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
        if canonical_person_name(matched_label, self_canonical)
            .is_some_and(|c| used_names.contains(&c.to_lowercase()))
        {
            continue;
        }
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

/// Spawn passive enrollment, dual-source reconciliation, and re-identification after a manual speaker rename.
pub fn spawn_on_speaker_renamed(
    app: AppHandle,
    meeting_id: String,
    new_name: String,
    tickets: Vec<(String, SlotTicket)>,
) {
    tauri::async_runtime::spawn(async move {
        let pool = app.state::<AppState>().db_manager.pool().clone();
        let voice = app.state::<VoiceService>();
        let self_name = resolve_self_canonical(&voice.settings().me_label);
        let namespace = active_namespace(&app);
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

        let mut total_reconciled = 0usize;
        for (speaker_label, ticket) in tickets {
            match handle_speaker_renamed_slot(
                &pool,
                &client,
                &meeting_id,
                &speaker_label,
                &new_name,
                self_name.as_deref(),
                &namespace,
                ticket,
            )
            .await
            {
                Ok(n) => total_reconciled += n,
                Err(e) => log::warn!(
                    "Passive voiceprint reconcile skipped for ({meeting_id}, {speaker_label}): {e}"
                ),
            }
        }
        if total_reconciled > 0 {
            log::info!(
                "Reconciled {total_reconciled} voiceprint slot(s) for '{new_name}' from {meeting_id}"
            );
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
                &namespace,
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
    let namespace = active_namespace(app);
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
        &namespace,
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
    cloud_namespace: Option<&str>,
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
        match enroll_meeting_manual_speakers(
            pool,
            client,
            &mid,
            self_canonical,
            None,
            false,
            cloud_namespace,
        )
        .await
        {
            Ok(n) => total += n,
            Err(e) => log::debug!("Backfill skipped {mid}: {e}"),
        }
    }
    Ok(total)
}

/// Start background cloud gallery sync, live speaker identification, and historical backfill.
pub fn start(app: &AppHandle) {
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        // Let startup and DB recovery settle before sync and backfill.
        tokio::time::sleep(Duration::from_secs(8)).await;
        let mut backfilled = false;
        let mut last_cloud_sync: Option<(String, String, Instant, bool)> = None;

        loop {
            let pool = handle.state::<AppState>().db_manager.pool().clone();
            let voice = handle.state::<VoiceService>();
            let self_name = resolve_self_canonical(&voice.settings().me_label);
            let namespace = active_namespace(&handle);

            if let Ok(client) = voice.client() {
                let owner_scope = owner_scope_for_client(&client);
                let needs_sync = match &last_cloud_sync {
                    None => true,
                    Some((synced_owner, synced_ns, at, ok)) => {
                        let interval = if *ok {
                            CLOUD_SYNC_INTERVAL
                        } else {
                            CLOUD_SYNC_RETRY_INTERVAL
                        };
                        synced_owner != &owner_scope
                            || synced_ns != &namespace
                            || at.elapsed() >= interval
                    }
                };
                if needs_sync {
                    match sync_cloud_voiceprints(
                        &pool,
                        &client,
                        &namespace,
                        self_name.as_deref(),
                        false,
                    )
                    .await
                    {
                        Ok(summary) => {
                            last_cloud_sync = Some((
                                owner_scope.clone(),
                                namespace.clone(),
                                Instant::now(),
                                true,
                            ));
                            log::info!(
                                "Cloud voiceprint sync ({}): rev {}, {} speaker(s), {} sample(s), {} pushed",
                                summary.namespace,
                                summary.cursor_revision,
                                summary.speakers_synced,
                                summary.samples_synced,
                                summary.pushed_samples
                            );
                        }
                        Err(e) => {
                            last_cloud_sync = Some((
                                owner_scope.clone(),
                                namespace.clone(),
                                Instant::now(),
                                false,
                            ));
                            log::debug!("Cloud voiceprint sync deferred: {e}");
                        }
                    }
                }

                // Only run historical backfill after cloud sync has succeeded so cloud tombstones
                // are already recorded in `voiceprint_deleted_slots`.
                let sync_ready = matches!(
                    &last_cloud_sync,
                    Some((synced_owner, synced_ns, _, true))
                        if synced_owner == &owner_scope && synced_ns == &namespace
                );
                if !backfilled && sync_ready {
                    match run_backfill_once(&pool, &client, self_name.as_deref(), Some(&namespace))
                        .await
                    {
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
                        &namespace,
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
    let namespace = resolve_voiceprint_namespace(None, synced_path);
    compute_voiceprint_status_for_namespace(pool, "", &namespace, self_canonical, synced_path).await
}

pub async fn compute_voiceprint_status_for_namespace(
    pool: &SqlitePool,
    owner_scope: &str,
    namespace: &str,
    self_canonical: Option<&str>,
    synced_path: Option<&Path>,
) -> Result<VoiceprintStatus, String> {
    let rows: Vec<(String, String, String, String, f64)> = sqlx::query_as(
        "SELECT meeting_id, source, speaker_label, speaker_name, speech_seconds
         FROM voiceprint_samples
         WHERE model = ?
           AND (
               (owner_scope = ? AND namespace = ?)
               OR (? = '' AND owner_scope = '' AND namespace = '')
           )",
    )
    .bind(VOICEPRINT_MODEL)
    .bind(owner_scope)
    .bind(namespace)
    .bind(owner_scope)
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
    let mut synced_updated_at: Option<String> = sqlx::query_scalar::<_, Option<String>>(
        "SELECT last_synced_at FROM voiceprint_sync_state WHERE owner_scope = ? AND namespace = ?",
    )
    .bind(owner_scope)
    .bind(namespace)
    .fetch_optional(pool)
    .await
    .map_err(|e| e.to_string())?
    .flatten();

    let cloud_rows: Vec<(String, String, String, String, f64)> = sqlx::query_as(
        "SELECT cs.source_id, cs.source_kind, cs.speaker_label, sp.display_name, cs.speech_seconds
         FROM cloud_voiceprint_samples cs
         JOIN cloud_voiceprint_speakers sp
           ON sp.owner_scope = cs.owner_scope AND sp.id = cs.speaker_id
         WHERE cs.owner_scope = ? AND cs.namespace = ? AND cs.model = ?",
    )
    .bind(owner_scope)
    .bind(namespace)
    .bind(VOICEPRINT_MODEL)
    .fetch_all(pool)
    .await
    .map_err(|e| e.to_string())?;

    if !cloud_rows.is_empty() {
        for (source_id, source_kind, speaker_label, speaker_name, speech_seconds) in cloud_rows {
            let Some(name) = canonical_person_name(&speaker_name, self_canonical) else {
                continue;
            };
            synced_samples += 1;
            synced_speakers_set.insert(name.clone());

            let (mapped_source, _) = map_synced_source_kind(&source_kind);
            if local_keys.contains(&(source_id.clone(), mapped_source.to_string(), speaker_label)) {
                continue;
            }
            if mapped_source == "live"
                && local_meeting_sources.contains(&(source_id.clone(), "final".to_string()))
            {
                continue;
            }
            total_samples += 1;
            let entry = by_name.entry(name).or_default();
            entry.0.insert(source_id);
            entry.1 += speech_seconds;
        }
    } else if synced_updated_at.is_none() {
        if let Some(synced) = synced_path.and_then(|p| load_synced_voiceprints(p, namespace)) {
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
                    && local_meeting_sources
                        .contains(&(sample.source_id.clone(), "final".to_string()))
                {
                    continue;
                }
                total_samples += 1;
                let entry = by_name.entry(name).or_default();
                entry.0.insert(sample.source_id);
                entry.1 += sample.speech_seconds;
            }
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
        namespace: namespace.to_string(),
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
    let owner_scope = active_owner_scope(&app);
    let namespace = active_namespace(&app);
    let synced_path = synced_voiceprints_path(&app);
    compute_voiceprint_status_for_namespace(
        &pool,
        &owner_scope,
        &namespace,
        self_name.as_deref(),
        synced_path.as_deref(),
    )
    .await
}

#[tauri::command]
pub async fn backfill_voiceprints(app: AppHandle) -> Result<VoiceprintStatus, String> {
    let pool = app.state::<AppState>().db_manager.pool().clone();
    let voice = app.state::<VoiceService>();
    let self_name = resolve_self_canonical(&voice.settings().me_label);
    let namespace = active_namespace(&app);
    let client = voice.client()?;
    let _ = run_backfill_once(&pool, &client, self_name.as_deref(), Some(&namespace)).await?;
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
    let namespace = active_namespace(&app);
    let client = voice.client()?;
    let src = source.as_deref().unwrap_or("final");
    let synced_path = synced_voiceprints_path(&app);
    let summary = identify_meeting(
        &pool,
        &client,
        &meeting_id,
        src,
        self_name.as_deref(),
        &namespace,
        synced_path.as_deref(),
        false,
    )
    .await?;
    if summary.auto_named > 0 || summary.suggested > 0 {
        emit_updated(&app, &meeting_id);
    }
    Ok(summary)
}

#[tauri::command]
pub async fn sync_voiceprint_gallery(
    app: AppHandle,
    force_full: Option<bool>,
) -> Result<VoiceprintSyncSummary, String> {
    let pool = app.state::<AppState>().db_manager.pool().clone();
    let voice = app.state::<VoiceService>();
    let self_name = resolve_self_canonical(&voice.settings().me_label);
    let namespace = active_namespace(&app);
    let client = voice.client()?;
    sync_cloud_voiceprints(
        &pool,
        &client,
        &namespace,
        self_name.as_deref(),
        force_full.unwrap_or(false),
    )
    .await
}

#[tauri::command]
pub async fn list_voiceprint_speakers(
    app: AppHandle,
) -> Result<Vec<VoiceprintSpeakerItem>, String> {
    let pool = app.state::<AppState>().db_manager.pool().clone();
    let self_name = resolve_self_canonical(&app.state::<VoiceService>().settings().me_label);
    let owner_scope = active_owner_scope(&app);
    let namespace = active_namespace(&app);
    let synced_path = synced_voiceprints_path(&app);
    list_merged_voiceprint_speakers(
        &pool,
        &owner_scope,
        &namespace,
        self_name.as_deref(),
        synced_path.as_deref(),
    )
    .await
}

#[tauri::command]
pub async fn upsert_voiceprint_speaker(
    app: AppHandle,
    input: UpsertSpeakerRequest,
) -> Result<CloudSpeaker, String> {
    let pool = app.state::<AppState>().db_manager.pool().clone();
    let voice = app.state::<VoiceService>();
    let namespace = active_namespace(&app);
    let client = voice.client()?;
    upsert_cloud_speaker_and_cache(&pool, &client, &namespace, input).await
}

#[tauri::command]
pub async fn update_voiceprint_speaker(
    app: AppHandle,
    speaker_id: String,
    patch: UpdateSpeakerRequest,
) -> Result<CloudSpeaker, String> {
    let pool = app.state::<AppState>().db_manager.pool().clone();
    let voice = app.state::<VoiceService>();
    let client = voice.client()?;
    update_cloud_speaker_and_cache(&pool, &client, &speaker_id, &patch).await
}

#[tauri::command]
pub async fn merge_voiceprint_speaker(
    app: AppHandle,
    target_speaker_id: String,
    source_speaker_id: String,
) -> Result<MergeSpeakerResponse, String> {
    let pool = app.state::<AppState>().db_manager.pool().clone();
    let voice = app.state::<VoiceService>();
    let self_name = resolve_self_canonical(&voice.settings().me_label);
    let client = voice.client()?;
    merge_cloud_speaker_and_cache(
        &pool,
        &client,
        &target_speaker_id,
        &source_speaker_id,
        self_name.as_deref(),
    )
    .await
}

#[tauri::command]
pub async fn delete_voiceprint_speaker(
    app: AppHandle,
    speaker_id: String,
) -> Result<DeleteSpeakerResponse, String> {
    let pool = app.state::<AppState>().db_manager.pool().clone();
    let voice = app.state::<VoiceService>();
    let namespace = active_namespace(&app);
    let client = voice.client()?;
    delete_cloud_speaker_and_cache(&pool, &client, &namespace, &speaker_id).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn unit_axis(axis: usize) -> Vec<f32> {
        let mut v = vec![0.0f32; 256];
        v[axis] = 1.0;
        v
    }

    fn write_test_live_journal(folder: &Path, seconds: usize) {
        let ckpt = folder.join(CHECKPOINTS_DIR);
        std::fs::create_dir_all(&ckpt).unwrap();
        let journal = ckpt.join("audio.s16le");
        let total = (PIPELINE_SAMPLE_RATE as usize) * seconds;
        let mut bytes = Vec::with_capacity(total * 2);
        for _ in 0..total {
            bytes.extend_from_slice(&12000i16.to_le_bytes());
        }
        std::fs::write(&journal, &bytes).unwrap();
    }

    #[test]
    fn canonicalizes_self_and_strips_generic_org_suffix_without_personal_aliases() {
        assert_eq!(
            canonical_person_name("Alex Rivera (Acme Corp)", Some("Alex Rivera")),
            Some("Alex Rivera".into())
        );
        assert_eq!(
            canonical_person_name("Alex", Some("Alex Rivera")),
            Some("Alex Rivera".into())
        );
        assert_eq!(
            canonical_person_name("Alex Rivera", Some("Me")),
            Some("Alex Rivera".into())
        );
        assert_eq!(canonical_person_name("Alex", None), Some("Alex".into()));
        assert_eq!(
            canonical_person_name("Morgan Lee \u{ff08}Northwind\u{ff09}", Some("Alex Rivera")),
            Some("Morgan Lee".into())
        );
        assert_eq!(
            canonical_person_name("Jordan Patel (Contoso", Some("Alex Rivera")),
            Some("Jordan Patel".into())
        );
        assert_eq!(
            canonical_person_name("Speaker 1", Some("Alex Rivera")),
            None
        );
        assert_eq!(
            canonical_person_name("Kurt (voicemail greeting)", Some("Alex Rivera")),
            None
        );
        assert_eq!(canonical_person_name("Windows Narrator", None), None);
        assert_eq!(canonical_person_name("Automated operator", None), None);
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
        write_test_live_journal(dir.path(), 5);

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

        upsert_sample(&pool, "m1", "live", "S1", "Alex", &unit_axis(2), 20.0)
            .await
            .unwrap();
        upsert_sample(
            &pool,
            "m1",
            "final",
            "S1",
            "Alex Rivera",
            &unit_axis(0),
            30.0,
        )
        .await
        .unwrap();
        upsert_sample(&pool, "m2", "final", "S2", "Alex", &unit_axis(1), 25.0)
            .await
            .unwrap();

        let gallery = build_enrolled_gallery(&pool, Some("Alex Rivera"), None, None)
            .await
            .unwrap();
        assert_eq!(gallery.len(), 1);
        assert_eq!(gallery[0].label, "Alex Rivera");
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
        ];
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
            "David Brooks",
            &unit_axis(1),
            35.0,
        )
        .await
        .unwrap();

        let dir = tempfile::tempdir().unwrap();
        let synced_path = dir.path().join(SYNCED_VOICEPRINTS_FILE);
        let synced_json = serde_json::json!({
            "namespace": "team-alpha",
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
                    "speaker_name": "David Brooks",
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

        let gallery = build_enrolled_gallery(&pool, Some("Host"), None, Some(&synced_path))
            .await
            .unwrap();
        let by_label: HashMap<&str, &Vec<f32>> = gallery
            .iter()
            .map(|e| (e.label.as_str(), &e.voiceprint))
            .collect();

        assert!(by_label.contains_key("Alice"));
        assert!(!by_label.contains_key("Stale Bob"));
        assert!(by_label.contains_key("David Brooks"));
        assert!(by_label.contains_key("Jeff Wu"));
        assert!(by_label.contains_key("Excluded Guest"));
        assert_eq!(gallery.len(), 4);

        assert!((by_label["Alice"][0] - 1.0).abs() < 1e-5);
        assert!(by_label["Alice"][2].abs() < 1e-6);
        assert!((by_label["David Brooks"][1] - std::f32::consts::FRAC_1_SQRT_2).abs() < 1e-5);
        assert!((by_label["David Brooks"][3] - std::f32::consts::FRAC_1_SQRT_2).abs() < 1e-5);
        assert!((by_label["Jeff Wu"][4] - 1.0).abs() < 1e-5);

        let excluded_gallery =
            build_enrolled_gallery(&pool, Some("Host"), Some("m2"), Some(&synced_path))
                .await
                .unwrap();
        let ex_by_label: HashMap<&str, &Vec<f32>> = excluded_gallery
            .iter()
            .map(|e| (e.label.as_str(), &e.voiceprint))
            .collect();
        assert!(!ex_by_label.contains_key("Excluded Guest"));
        assert!((ex_by_label["David Brooks"][3] - 1.0).abs() < 1e-5);
        assert!(ex_by_label["David Brooks"][1].abs() < 1e-6);

        let status = compute_voiceprint_status(&pool, Some("Host"), Some(&synced_path))
            .await
            .unwrap();
        assert_eq!(status.local_speakers, 2);
        assert_eq!(status.synced_speakers, 4);
        assert_eq!(status.synced_samples, 4);
        assert_eq!(
            status.synced_updated_at.as_deref(),
            Some("2026-12-09T04:53:34.286319Z")
        );
        assert_eq!(status.total_samples, 5);
        assert_eq!(status.enrolled_speakers.len(), 4);
        let david = status
            .enrolled_speakers
            .iter()
            .find(|s| s.name == "David Brooks")
            .unwrap();
        assert_eq!(david.meetings, 2);
    }

    async fn spawn_sequence_http_server(
        responses: Vec<(&'static str, String)>,
    ) -> (String, tokio::task::JoinHandle<Vec<String>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let mut captured = Vec::new();
            for (status_line, body) in responses {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut raw = Vec::new();
                let mut buf = [0u8; 4096];
                let mut expected_total: Option<usize> = None;
                loop {
                    let n = socket.read(&mut buf).await.unwrap();
                    if n == 0 {
                        break;
                    }
                    raw.extend_from_slice(&buf[..n]);
                    if expected_total.is_none() {
                        if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                            let header_end = pos + 4;
                            let headers = String::from_utf8_lossy(&raw[..header_end]);
                            let content_len = headers
                                .lines()
                                .find_map(|line| {
                                    let (k, v) = line.split_once(':')?;
                                    k.eq_ignore_ascii_case("content-length")
                                        .then(|| v.trim().parse::<usize>().ok())
                                        .flatten()
                                })
                                .unwrap_or(0);
                            expected_total = Some(header_end + content_len);
                        }
                    }
                    if expected_total.is_some_and(|total| raw.len() >= total) {
                        break;
                    }
                }
                captured.push(String::from_utf8_lossy(&raw).into_owned());
                let reply = format!(
                    "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                socket.write_all(reply.as_bytes()).await.unwrap();
                let _ = socket.shutdown().await;
            }
            captured
        });
        (format!("http://{addr}"), handle)
    }

    #[test]
    fn resolves_voiceprint_namespace_with_legacy_fallback_and_generic_default() {
        let dir = tempfile::tempdir().unwrap();
        let legacy_path = dir.path().join(SYNCED_VOICEPRINTS_FILE);
        std::fs::write(&legacy_path, r#"{"namespace":"team-legacy","model":"m"}"#).unwrap();

        assert_eq!(
            resolve_voiceprint_namespace(Some("team-explicit"), Some(&legacy_path)),
            "team-explicit"
        );
        assert_eq!(
            resolve_voiceprint_namespace(None, Some(&legacy_path)),
            "team-legacy"
        );
        assert_eq!(
            resolve_voiceprint_namespace(Some("   "), Some(&legacy_path)),
            "team-legacy"
        );
        assert_eq!(resolve_voiceprint_namespace(None, None), "default");

        let missing = dir.path().join("missing.json");
        assert_eq!(
            resolve_voiceprint_namespace(None, Some(&missing)),
            "default"
        );
    }

    #[test]
    fn derive_owner_scope_is_deterministic_normalized_and_secret_free() {
        let secret = "pv_lab_supersecretvalue9999";
        let scope_a = derive_owner_scope("https://voice-lab.peacockery.studio/", secret);
        let scope_a_norm = derive_owner_scope("HTTPS://VOICE-LAB.PEACOCKERY.STUDIO", secret);
        let scope_b = derive_owner_scope("https://voice-lab.peacockery.studio", "pv_lab_otherkey");
        let scope_c = derive_owner_scope("https://voice.peacockery.studio", secret);

        assert_eq!(scope_a.len(), 32);
        assert_eq!(scope_a, scope_a_norm);
        assert_ne!(scope_a, scope_b);
        assert_ne!(scope_a, scope_c);
        assert!(!scope_a.contains("supersecret"));
    }

    #[tokio::test]
    async fn cloud_sync_pulls_paginated_revisions_prunes_tombstones_and_pushes_pending_samples() {
        let pool = crate::database::test_pool().await;
        sqlx::raw_sql(
            "INSERT INTO meetings(id,title,status) VALUES ('m-local','Local Call','stopped');",
        )
        .execute(&pool)
        .await
        .unwrap();

        let page1_gallery = serde_json::json!({
            "namespace": "team-alpha",
            "server_time": "2026-12-16T01:00:00Z",
            "snapshot_revision": 7,
            "cursor_revision": 4,
            "has_more": true,
            "next_revision": 4,
            "speaker_count": 1,
            "sample_count": 1,
            "speakers": [{
                "id": "spk_alex",
                "namespace": "team-alpha",
                "display_name": "Alex Rivera",
                "aliases": ["Alex"],
                "email": "alex@acme.example",
                "company": "Acme Corp",
                "phone": "+1-555-0101",
                "contact_ref": "outlook:contact:1",
                "notes": null,
                "revision": 4,
                "sample_count": 1,
                "speech_seconds": 40.0,
                "created_at": "2026-12-15T00:00:00Z",
                "updated_at": "2026-12-16T00:30:00Z",
                "deleted_at": null
            }],
            "samples": [{
                "id": "vps_alex",
                "speaker_id": "spk_alex",
                "speaker_name": "Alex Rivera",
                "namespace": "team-alpha",
                "model": VOICEPRINT_MODEL,
                "source_id": "cloud-m1",
                "source_kind": "meetily-final",
                "speaker_label": "Speaker 1",
                "speech_seconds": 40.0,
                "embedding": unit_axis(0),
                "revision": 4,
                "created_at": "2026-12-15T00:00:00Z",
                "updated_at": "2026-12-16T00:30:00Z",
                "deleted_at": null
            }]
        })
        .to_string();

        let page2_gallery = serde_json::json!({
            "namespace": "team-alpha",
            "server_time": "2026-12-16T01:00:05Z",
            "snapshot_revision": 7,
            "cursor_revision": 7,
            "has_more": false,
            "next_revision": null,
            "speaker_count": 1,
            "sample_count": 1,
            "speakers": [{
                "id": "spk_temp",
                "namespace": "team-alpha",
                "display_name": "Temp Guest",
                "aliases": [],
                "email": null,
                "company": null,
                "phone": null,
                "contact_ref": null,
                "notes": null,
                "revision": 7,
                "sample_count": 1,
                "speech_seconds": 18.0,
                "created_at": "2026-12-15T00:00:00Z",
                "updated_at": "2026-12-16T00:40:00Z",
                "deleted_at": null
            }],
            "samples": [{
                "id": "vps_temp",
                "speaker_id": "spk_temp",
                "speaker_name": "Temp Guest",
                "namespace": "team-alpha",
                "model": VOICEPRINT_MODEL,
                "source_id": "cloud-m2",
                "source_kind": "meetily-final",
                "speaker_label": "Speaker 2",
                "speech_seconds": 18.0,
                "embedding": unit_axis(1),
                "revision": 7,
                "created_at": "2026-12-15T00:00:00Z",
                "updated_at": "2026-12-16T00:40:00Z",
                "deleted_at": null
            }]
        })
        .to_string();

        let push_response = serde_json::json!({
            "namespace": "team-alpha",
            "created_speaker_count": 1,
            "upserted_count": 1,
            "speakers": [{
                "id": "spk_jordan",
                "namespace": "team-alpha",
                "display_name": "Jordan Patel",
                "aliases": [],
                "email": null,
                "company": null,
                "phone": null,
                "contact_ref": null,
                "notes": null,
                "revision": 8,
                "sample_count": 1,
                "speech_seconds": 22.0,
                "created_at": "2026-12-16T01:00:01Z",
                "updated_at": "2026-12-16T01:00:01Z",
                "deleted_at": null
            }],
            "samples": [{
                "id": "vps_jordan",
                "speaker_id": "spk_jordan",
                "speaker_name": "Jordan Patel",
                "namespace": "team-alpha",
                "model": VOICEPRINT_MODEL,
                "source_id": "m-local",
                "source_kind": "meetily-final",
                "speaker_label": "Speaker 1",
                "speech_seconds": 22.0,
                "embedding": unit_axis(7),
                "revision": 8,
                "created_at": "2026-12-16T01:00:01Z",
                "updated_at": "2026-12-16T01:00:01Z",
                "deleted_at": null
            }]
        })
        .to_string();

        let delta_gallery = serde_json::json!({
            "namespace": "team-alpha",
            "server_time": "2026-12-16T02:00:00Z",
            "cursor_revision": 10,
            "has_more": false,
            "next_revision": null,
            "speaker_count": 1,
            "sample_count": 1,
            "speakers": [{
                "id": "spk_temp",
                "namespace": "team-alpha",
                "display_name": "Temp Guest",
                "aliases": [],
                "email": null,
                "company": null,
                "phone": null,
                "contact_ref": null,
                "notes": null,
                "revision": 10,
                "sample_count": 0,
                "speech_seconds": 0.0,
                "created_at": "2026-12-15T00:00:00Z",
                "updated_at": "2026-12-16T01:55:00Z",
                "deleted_at": "2026-12-16T01:55:00Z"
            }],
            "samples": [{
                "id": "vps_temp",
                "speaker_id": "spk_temp",
                "speaker_name": "Temp Guest",
                "namespace": "team-alpha",
                "model": VOICEPRINT_MODEL,
                "source_id": "cloud-m2",
                "source_kind": "meetily-final",
                "speaker_label": "Speaker 2",
                "speech_seconds": 18.0,
                "revision": 10,
                "created_at": "2026-12-15T00:00:00Z",
                "updated_at": "2026-12-16T01:55:00Z",
                "deleted_at": "2026-12-16T01:55:00Z"
            }]
        })
        .to_string();

        let (base_url, handle) = spawn_sequence_http_server(vec![
            ("200 OK", page1_gallery),
            ("200 OK", page2_gallery),
            ("200 OK", push_response),
            ("200 OK", delta_gallery),
        ])
        .await;
        let client = peacockery_voice::VoiceClient::new(peacockery_voice::ClientConfig::new(
            base_url,
            "pv_lab_testkey0123456789",
        ))
        .unwrap();
        let owner_scope = owner_scope_for_client(&client);

        // Owned pending local sample for (owner_scope, "team-alpha") gets uploaded during sync.
        upsert_local_sample(
            &pool,
            "m-local",
            "final",
            "Speaker 1",
            "Jordan Patel",
            &unit_axis(7),
            22.0,
            Some(&owner_scope),
            Some("team-alpha"),
            "pending",
        )
        .await
        .unwrap();

        let first = sync_cloud_voiceprints(&pool, &client, "team-alpha", None, false)
            .await
            .unwrap();
        assert_eq!(first.cursor_revision, 7);
        assert_eq!(first.speakers_synced, 3);
        assert_eq!(first.samples_synced, 3);
        assert_eq!(first.pushed_samples, 1);

        // Local row is now marked synced with cloud_sample_id and cloud_revision.
        let local_sync_row: (String, Option<String>, Option<i64>) = sqlx::query_as(
            "SELECT sync_state, cloud_sample_id, cloud_revision
             FROM voiceprint_samples WHERE meeting_id = 'm-local'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(
            local_sync_row,
            ("synced".into(), Some("vps_jordan".into()), Some(8))
        );

        // Cloud namespace mode is eligible for a DIFFERENT meeting, NOT for m-local itself!
        assert!(
            can_use_cloud_gallery_namespace(&pool, &owner_scope, "team-alpha", "m-other", true)
                .await
        );
        assert!(
            !can_use_cloud_gallery_namespace(&pool, &owner_scope, "team-alpha", "m-local", true)
                .await
        );

        // Second sync pulls delta since_revision=7 and removes tombstoned Temp Guest cleanly.
        let second = sync_cloud_voiceprints(&pool, &client, "team-alpha", None, false)
            .await
            .unwrap();
        assert_eq!(second.cursor_revision, 10);
        assert_eq!(second.speakers_synced, 2);
        assert_eq!(second.samples_synced, 2);
        assert_eq!(second.pushed_samples, 0);

        let requests = handle.await.unwrap();
        assert_eq!(requests.len(), 4);
        assert!(requests[0].lines().next().unwrap().contains("limit=500"));
        assert!(requests[1]
            .lines()
            .next()
            .unwrap()
            .contains("since_revision=4"));
        assert!(requests[2]
            .lines()
            .next()
            .unwrap()
            .starts_with("POST /v1/voiceprints/samples "));
        assert!(requests[3]
            .lines()
            .next()
            .unwrap()
            .contains("since_revision=7"));

        // Legacy synced-voiceprints.json MUST be ignored once cloud sync has initialized this namespace.
        let dir = tempfile::tempdir().unwrap();
        let legacy_path = dir.path().join(SYNCED_VOICEPRINTS_FILE);
        let legacy_json = serde_json::json!({
            "namespace": "team-alpha",
            "model": VOICEPRINT_MODEL,
            "samples": [{
                "source_id": "legacy-m9",
                "source_kind": "meetily-final",
                "speaker_label": "Speaker 9",
                "speaker_name": "Legacy Ghost",
                "speech_seconds": 30.0,
                "embedding": unit_axis(9)
            }]
        });
        std::fs::write(&legacy_path, serde_json::to_vec(&legacy_json).unwrap()).unwrap();

        let gallery = build_enrolled_gallery_for_namespace(
            &pool,
            &owner_scope,
            "team-alpha",
            None,
            None,
            Some(&legacy_path),
        )
        .await
        .unwrap();
        let labels: HashSet<&str> = gallery.iter().map(|e| e.label.as_str()).collect();
        assert!(labels.contains("Alex Rivera"));
        assert!(labels.contains("Jordan Patel"));
        assert!(!labels.contains("Temp Guest"));
        assert!(!labels.contains("Legacy Ghost"));

        let speakers = list_merged_voiceprint_speakers(
            &pool,
            &owner_scope,
            "team-alpha",
            None,
            Some(&legacy_path),
        )
        .await
        .unwrap();
        assert_eq!(speakers.len(), 2);
        assert_eq!(speakers[0].display_name, "Alex Rivera");
        assert_eq!(speakers[0].source, "cloud");
        assert_eq!(speakers[0].company.as_deref(), Some("Acme Corp"));
        assert_eq!(speakers[1].display_name, "Jordan Patel");
        assert_eq!(speakers[1].source, "both");
    }

    #[tokio::test]
    async fn legacy_local_samples_never_auto_upload_into_new_namespace_and_legacy_json_rejects_mismatch(
    ) {
        let pool = crate::database::test_pool().await;
        sqlx::raw_sql(
            "INSERT INTO meetings(id,title,status) VALUES
                ('m-legacy','Old Call','stopped'),
                ('m-ns-a','Alpha Call','stopped');",
        )
        .execute(&pool)
        .await
        .unwrap();

        // Pre-migration legacy row (namespace=NULL, owner_scope=NULL, sync_state='local_only').
        upsert_sample(
            &pool,
            "m-legacy",
            "final",
            "Speaker 1",
            "Legacy Person",
            &unit_axis(1),
            30.0,
        )
        .await
        .unwrap();

        let empty_gallery = serde_json::json!({
            "namespace": "team-beta",
            "server_time": "2026-12-16T03:00:00Z",
            "cursor_revision": 1,
            "has_more": false,
            "next_revision": null,
            "speaker_count": 0,
            "sample_count": 0,
            "speakers": [],
            "samples": []
        })
        .to_string();

        // Server ONLY expects ONE GET (zero POST /v1/voiceprints/samples!).
        let (base_url, handle) = spawn_sequence_http_server(vec![("200 OK", empty_gallery)]).await;
        let client = peacockery_voice::VoiceClient::new(peacockery_voice::ClientConfig::new(
            base_url,
            "pv_lab_testkey0123456789",
        ))
        .unwrap();
        let owner_scope = owner_scope_for_client(&client);

        // Also seed a pending sample belonging to a DIFFERENT namespace ("team-alpha").
        upsert_local_sample(
            &pool,
            "m-ns-a",
            "final",
            "Speaker 1",
            "Alpha Only",
            &unit_axis(2),
            25.0,
            Some(&owner_scope),
            Some("team-alpha"),
            "pending",
        )
        .await
        .unwrap();

        let summary = sync_cloud_voiceprints(&pool, &client, "team-beta", None, false)
            .await
            .unwrap();
        assert_eq!(summary.pushed_samples, 0);
        assert_eq!(summary.speakers_synced, 0);

        let requests = handle.await.unwrap();
        assert_eq!(
            requests.len(),
            1,
            "neither legacy local_only nor team-alpha samples may upload to team-beta"
        );

        // Legacy synced-voiceprints.json for "team-alpha" MUST be rejected when reading "team-beta",
        // and a JSON with missing namespace MUST also be rejected.
        let dir = tempfile::tempdir().unwrap();
        let alpha_json = dir.path().join("alpha.json");
        std::fs::write(
            &alpha_json,
            serde_json::to_vec(&serde_json::json!({
                "namespace": "team-alpha",
                "model": VOICEPRINT_MODEL,
                "samples": [{
                    "source_id": "legacy-1",
                    "source_kind": "meetily-final",
                    "speaker_label": "Speaker 1",
                    "speaker_name": "Alpha Ghost",
                    "speech_seconds": 30.0,
                    "embedding": unit_axis(3)
                }]
            }))
            .unwrap(),
        )
        .unwrap();
        let missing_ns_json = dir.path().join("no-ns.json");
        std::fs::write(
            &missing_ns_json,
            serde_json::to_vec(&serde_json::json!({
                "model": VOICEPRINT_MODEL,
                "samples": [{
                    "source_id": "legacy-2",
                    "source_kind": "meetily-final",
                    "speaker_label": "Speaker 1",
                    "speaker_name": "Nameless Ghost",
                    "speech_seconds": 30.0,
                    "embedding": unit_axis(4)
                }]
            }))
            .unwrap(),
        )
        .unwrap();

        assert!(load_synced_voiceprints(&alpha_json, "team-beta").is_none());
        assert!(load_synced_voiceprints(&alpha_json, "team-alpha").is_some());
        assert!(load_synced_voiceprints(&missing_ns_json, "default").is_none());

        // Account isolation: a different owner_scope sees zero cached speakers from owner_scope A.
        let other_scope =
            derive_owner_scope("https://voice-lab.peacockery.studio", "pv_lab_acct_b");
        let other_gallery = build_enrolled_gallery_for_namespace(
            &pool,
            &other_scope,
            "team-alpha",
            None,
            None,
            None,
        )
        .await
        .unwrap();
        assert!(other_gallery.is_empty());
    }

    #[tokio::test]
    async fn failed_upload_batch_stays_pending_and_retries_cleanly_on_next_sync() {
        let pool = crate::database::test_pool().await;
        sqlx::raw_sql(
            "INSERT INTO meetings(id,title,status) VALUES ('m-retry','Retry Call','stopped');",
        )
        .execute(&pool)
        .await
        .unwrap();

        let empty_page = serde_json::json!({
            "namespace": "team-alpha",
            "server_time": "2026-12-16T04:00:00Z",
            "cursor_revision": 2,
            "has_more": false,
            "next_revision": null,
            "speaker_count": 0,
            "sample_count": 0,
            "speakers": [],
            "samples": []
        })
        .to_string();

        let empty_delta = serde_json::json!({
            "namespace": "team-alpha",
            "server_time": "2026-12-16T04:05:00Z",
            "cursor_revision": 2,
            "has_more": false,
            "next_revision": null,
            "speaker_count": 0,
            "sample_count": 0,
            "speakers": [],
            "samples": []
        })
        .to_string();

        let retry_ok = serde_json::json!({
            "namespace": "team-alpha",
            "created_speaker_count": 1,
            "upserted_count": 1,
            "speakers": [{
                "id": "spk_retry",
                "namespace": "team-alpha",
                "display_name": "Casey Lin",
                "aliases": [],
                "email": null,
                "company": null,
                "phone": null,
                "contact_ref": null,
                "notes": null,
                "revision": 3,
                "sample_count": 1,
                "speech_seconds": 28.0,
                "created_at": "2026-12-16T04:05:01Z",
                "updated_at": "2026-12-16T04:05:01Z",
                "deleted_at": null
            }],
            "samples": [{
                "id": "vps_retry",
                "speaker_id": "spk_retry",
                "speaker_name": "Casey Lin",
                "namespace": "team-alpha",
                "model": VOICEPRINT_MODEL,
                "source_id": "m-retry",
                "source_kind": "meetily-final",
                "speaker_label": "Speaker 1",
                "speech_seconds": 28.0,
                "embedding": unit_axis(5),
                "revision": 3,
                "created_at": "2026-12-16T04:05:01Z",
                "updated_at": "2026-12-16T04:05:01Z",
                "deleted_at": null
            }]
        })
        .to_string();

        let (base_url, handle) = spawn_sequence_http_server(vec![
            ("200 OK", empty_page),
            (
                "503 Service Unavailable",
                r#"{"error":"upstream busy"}"#.into(),
            ),
            ("200 OK", empty_delta),
            ("200 OK", retry_ok),
        ])
        .await;
        let client = peacockery_voice::VoiceClient::new(peacockery_voice::ClientConfig::new(
            base_url,
            "pv_lab_testkey0123456789",
        ))
        .unwrap();
        let owner_scope = owner_scope_for_client(&client);

        upsert_local_sample(
            &pool,
            "m-retry",
            "final",
            "Speaker 1",
            "Casey Lin",
            &unit_axis(5),
            28.0,
            Some(&owner_scope),
            Some("team-alpha"),
            "pending",
        )
        .await
        .unwrap();

        // First sync pulls page (updating last_synced_at), then fails POST 503.
        let first_err = sync_cloud_voiceprints(&pool, &client, "team-alpha", None, false)
            .await
            .unwrap_err();
        assert!(first_err.contains("503"));

        // Row MUST still be 'pending' (NOT stranded behind last_synced_at!).
        let state_after_fail: String = sqlx::query_scalar(
            "SELECT sync_state FROM voiceprint_samples WHERE meeting_id = 'm-retry'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(state_after_fail, "pending");

        // Second sync retries the pending row and marks it synced with cloud_sample_id + revision.
        let second = sync_cloud_voiceprints(&pool, &client, "team-alpha", None, false)
            .await
            .unwrap();
        assert_eq!(second.pushed_samples, 1);

        let after_retry: (String, Option<String>, Option<i64>) = sqlx::query_as(
            "SELECT sync_state, cloud_sample_id, cloud_revision
             FROM voiceprint_samples WHERE meeting_id = 'm-retry'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(
            after_retry,
            ("synced".into(), Some("vps_retry".into()), Some(3))
        );

        let requests = handle.await.unwrap();
        assert_eq!(requests.len(), 4);
    }

    #[tokio::test]
    async fn remote_tombstone_and_rename_reconcile_local_cache_and_block_backfill_resurrection() {
        let pool = crate::database::test_pool().await;
        let dir = tempfile::tempdir().unwrap();
        write_test_live_journal(dir.path(), 20);
        let folder = dir.path().to_string_lossy().to_string();

        sqlx::query(
            "INSERT INTO meetings(id, title, status, folder_path)
             VALUES ('m-del', 'Deleted Speaker Call', 'stopped', ?),
                    ('m-ren', 'Renamed Speaker Call', 'stopped', ?)",
        )
        .bind(&folder)
        .bind(&folder)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::raw_sql(
            "INSERT INTO transcripts(id, meeting_id, source, speaker, transcript, audio_start_time, audio_end_time) VALUES
                ('td1', 'm-del', 'final', 'Speaker 1', 'Hello team we are reviewing every detail of the engineering proposal today.', 0.0, 15.0);
             INSERT INTO speaker_names(meeting_id, source, label, name, evidence, manual) VALUES
                ('m-del', 'final', 'Speaker 1', 'Deleted Person', 'Manual rename', 1);",
        )
        .execute(&pool)
        .await
        .unwrap();

        let delta_with_tombstone_and_rename = serde_json::json!({
            "namespace": "team-alpha",
            "server_time": "2026-12-16T05:00:00Z",
            "cursor_revision": 12,
            "has_more": false,
            "next_revision": null,
            "speaker_count": 2,
            "sample_count": 2,
            "speakers": [
                {
                    "id": "spk_del",
                    "namespace": "team-alpha",
                    "display_name": "Deleted Person",
                    "aliases": [],
                    "email": null,
                    "company": null,
                    "phone": null,
                    "contact_ref": null,
                    "notes": null,
                    "revision": 11,
                    "sample_count": 0,
                    "speech_seconds": 0.0,
                    "created_at": "2026-12-15T00:00:00Z",
                    "updated_at": "2026-12-16T04:50:00Z",
                    "deleted_at": "2026-12-16T04:50:00Z"
                },
                {
                    "id": "spk_ren",
                    "namespace": "team-alpha",
                    "display_name": "Taylor NewName",
                    "aliases": ["Taylor OldName"],
                    "email": null,
                    "company": null,
                    "phone": null,
                    "contact_ref": null,
                    "notes": null,
                    "revision": 12,
                    "sample_count": 1,
                    "speech_seconds": 25.0,
                    "created_at": "2026-12-15T00:00:00Z",
                    "updated_at": "2026-12-16T04:55:00Z",
                    "deleted_at": null
                }
            ],
            "samples": [
                {
                    "id": "vps_del",
                    "speaker_id": "spk_del",
                    "speaker_name": "Deleted Person",
                    "namespace": "team-alpha",
                    "model": VOICEPRINT_MODEL,
                    "source_id": "m-del",
                    "source_kind": "meetily-final",
                    "speaker_label": "Speaker 1",
                    "speech_seconds": 15.0,
                    "revision": 11,
                    "created_at": "2026-12-15T00:00:00Z",
                    "updated_at": "2026-12-16T04:50:00Z",
                    "deleted_at": "2026-12-16T04:50:00Z"
                },
                {
                    // Stale older tombstone (rev 3 < cached rev 9) MUST NOT delete vps_ren!
                    "id": "vps_ren",
                    "speaker_id": "spk_ren",
                    "speaker_name": "Taylor OldName",
                    "namespace": "team-alpha",
                    "model": VOICEPRINT_MODEL,
                    "source_id": "m-ren",
                    "source_kind": "meetily-final",
                    "speaker_label": "Speaker 1",
                    "speech_seconds": 25.0,
                    "revision": 3,
                    "created_at": "2026-12-15T00:00:00Z",
                    "updated_at": "2026-12-15T01:00:00Z",
                    "deleted_at": "2026-12-15T01:00:00Z"
                }
            ]
        })
        .to_string();

        let (base_url, handle) =
            spawn_sequence_http_server(vec![("200 OK", delta_with_tombstone_and_rename)]).await;
        let client = peacockery_voice::VoiceClient::new(peacockery_voice::ClientConfig::new(
            base_url,
            "pv_lab_testkey0123456789",
        ))
        .unwrap();
        let owner_scope = owner_scope_for_client(&client);

        // Seed initialized sync cursor + both synced local & cloud rows.
        sqlx::query(
            "INSERT INTO voiceprint_sync_state(owner_scope, namespace, cursor_revision, cursor, last_synced_at)
             VALUES (?, 'team-alpha', 9, '2026-12-16T04:00:00Z', '2026-12-16T04:00:00Z')",
        )
        .bind(&owner_scope)
        .execute(&pool)
        .await
        .unwrap();
        for (spk_id, name, smp_id, mid, axis, rev) in [
            (
                "spk_del",
                "Deleted Person",
                "vps_del",
                "m-del",
                1usize,
                5i64,
            ),
            (
                "spk_ren",
                "Taylor OldName",
                "vps_ren",
                "m-ren",
                2usize,
                9i64,
            ),
        ] {
            sqlx::query(
                "INSERT INTO cloud_voiceprint_speakers
                    (owner_scope, id, namespace, display_name, aliases_json, sample_count, speech_seconds, cloud_revision, updated_at)
                 VALUES (?, ?, 'team-alpha', ?, '[]', 1, 20.0, ?, '2026-12-16T00:00:00Z')",
            )
            .bind(&owner_scope)
            .bind(spk_id)
            .bind(name)
            .bind(rev)
            .execute(&pool)
            .await
            .unwrap();
            let emb = serde_json::to_string(&unit_axis(axis)).unwrap();
            sqlx::query(
                "INSERT INTO cloud_voiceprint_samples
                    (owner_scope, id, speaker_id, namespace, model, source_id, source_kind, speaker_label, speech_seconds, embedding_json, cloud_revision, updated_at)
                 VALUES (?, ?, ?, 'team-alpha', ?, ?, 'meetily-final', 'Speaker 1', 20.0, ?, ?, '2026-12-16T00:00:00Z')",
            )
            .bind(&owner_scope)
            .bind(smp_id)
            .bind(spk_id)
            .bind(VOICEPRINT_MODEL)
            .bind(mid)
            .bind(&emb)
            .bind(rev)
            .execute(&pool)
            .await
            .unwrap();
            sqlx::query(
                "INSERT INTO voiceprint_samples
                    (meeting_id, source, speaker_label, speaker_name, model, embedding_json, speech_seconds, updated_at, namespace, owner_scope, sync_state, cloud_sample_id, cloud_revision)
                 VALUES (?, 'final', 'Speaker 1', ?, ?, ?, 20.0, '2026-12-16T00:00:00Z', 'team-alpha', ?, 'synced', ?, ?)",
            )
            .bind(mid)
            .bind(name)
            .bind(VOICEPRINT_MODEL)
            .bind(&emb)
            .bind(&owner_scope)
            .bind(smp_id)
            .bind(rev)
            .execute(&pool)
            .await
            .unwrap();
        }

        sync_cloud_voiceprints(&pool, &client, "team-alpha", None, false)
            .await
            .unwrap();

        // Deleted sample removed locally AND recorded in voiceprint_deleted_slots.
        let del_local_count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM voiceprint_samples WHERE meeting_id = 'm-del'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(del_local_count, 0);

        let tombstone_count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM voiceprint_deleted_slots
             WHERE owner_scope = ? AND namespace = 'team-alpha'
               AND source_id = 'm-del' AND source_kind = 'meetily-final' AND speaker_label = 'Speaker 1'",
        )
        .bind(&owner_scope)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(tombstone_count, 1);

        // Renamed speaker updated synced local voiceprint_samples.speaker_name, and older tombstone (rev 3) was ignored.
        let ren_local_name: String = sqlx::query_scalar(
            "SELECT speaker_name FROM voiceprint_samples WHERE meeting_id = 'm-ren'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(ren_local_name, "Taylor NewName");

        // Startup backfill MUST NOT resurrect m-del even though speaker_names still has manual=1 and audio exists!
        let resurrected = run_backfill_once(&pool, &client, None, Some("team-alpha"))
            .await
            .unwrap();
        assert_eq!(resurrected, 0);

        let requests = handle.await.unwrap();
        assert_eq!(requests.len(), 1);
    }

    #[tokio::test]
    async fn per_slot_rename_serializes_out_of_order_extractions_and_reconciles_live_and_final() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;
        use tokio::sync::Notify;

        let pool = crate::database::test_pool().await;
        let dir = tempfile::tempdir().unwrap();
        write_test_live_journal(dir.path(), 20);
        let folder = dir.path().to_string_lossy().to_string();

        sqlx::query(
            "INSERT INTO meetings(id, title, status, folder_path)
             VALUES ('m-race', 'Race Call', 'stopped', ?),
                    ('m-dual', 'No Audio Dual Call', 'stopped', NULL)",
        )
        .bind(&folder)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::raw_sql(
            "INSERT INTO transcripts(id, meeting_id, source, speaker, transcript, audio_start_time, audio_end_time) VALUES
                ('tr1', 'm-race', 'final', 'Them 1', 'Hello everyone let us discuss the schedule and engineering milestones carefully.', 0.0, 16.0);
             INSERT INTO speaker_names(meeting_id, source, label, name, evidence, manual) VALUES
                ('m-race', 'final', 'Them 1', 'Bob', 'Manual rename', 1);",
        )
        .execute(&pool)
        .await
        .unwrap();

        let alice_arrived = Arc::new(Notify::new());
        let release_alice = Arc::new(Notify::new());
        let alice_arrived_srv = Arc::clone(&alice_arrived);
        let release_alice_srv = Arc::clone(&release_alice);

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server_handle = tokio::spawn(async move {
            let mut captured = Vec::new();
            // Request 1: slow /v1/voiceprint for Alice (paused until Bob ticket is allocated!)
            // Request 2: /v1/voiceprint for Bob
            // Request 3: POST /v1/voiceprints/samples for Bob (m-race)
            // Request 4: POST /v1/voiceprints/samples for Bob (m-dual live + final)
            for idx in 0..4usize {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut raw = Vec::new();
                let mut buf = [0u8; 4096];
                let mut expected_total: Option<usize> = None;
                loop {
                    let n = socket.read(&mut buf).await.unwrap();
                    if n == 0 {
                        break;
                    }
                    raw.extend_from_slice(&buf[..n]);
                    if expected_total.is_none() {
                        if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                            let header_end = pos + 4;
                            let headers = String::from_utf8_lossy(&raw[..header_end]);
                            let content_len = headers
                                .lines()
                                .find_map(|line| {
                                    let (k, v) = line.split_once(':')?;
                                    k.eq_ignore_ascii_case("content-length")
                                        .then(|| v.trim().parse::<usize>().ok())
                                        .flatten()
                                })
                                .unwrap_or(0);
                            expected_total = Some(header_end + content_len);
                        }
                    }
                    if expected_total.is_some_and(|total| raw.len() >= total) {
                        break;
                    }
                }
                let req_str = String::from_utf8_lossy(&raw).into_owned();
                captured.push(req_str);

                if idx == 0 {
                    alice_arrived_srv.notify_one();
                    release_alice_srv.notified().await;
                }

                let body = match idx {
                    0 => serde_json::json!({
                        "model": VOICEPRINT_MODEL,
                        "embedding_dim": 256,
                        "voiceprint": unit_axis(10),
                        "speech_seconds": 16.0,
                        "windows_used": 4,
                        "device": "cpu",
                        "processing_s": 0.1
                    })
                    .to_string(),
                    1 => serde_json::json!({
                        "model": VOICEPRINT_MODEL,
                        "embedding_dim": 256,
                        "voiceprint": unit_axis(11),
                        "speech_seconds": 16.0,
                        "windows_used": 4,
                        "device": "cpu",
                        "processing_s": 0.1
                    })
                    .to_string(),
                    2 => serde_json::json!({
                        "namespace": "team-alpha",
                        "created_speaker_count": 1,
                        "upserted_count": 1,
                        "speakers": [{
                            "id": "spk_bob",
                            "namespace": "team-alpha",
                            "display_name": "Bob",
                            "aliases": [],
                            "email": null,
                            "company": null,
                            "phone": null,
                            "contact_ref": null,
                            "notes": null,
                            "revision": 2,
                            "sample_count": 1,
                            "speech_seconds": 16.0,
                            "created_at": "2026-12-16T06:00:00Z",
                            "updated_at": "2026-12-16T06:00:00Z",
                            "deleted_at": null
                        }],
                        "samples": [{
                            "id": "vps_bob_final",
                            "speaker_id": "spk_bob",
                            "speaker_name": "Bob",
                            "namespace": "team-alpha",
                            "model": VOICEPRINT_MODEL,
                            "source_id": "m-race",
                            "source_kind": "meetily-final",
                            "speaker_label": "Them 1",
                            "speech_seconds": 16.0,
                            "embedding": unit_axis(11),
                            "revision": 2,
                            "created_at": "2026-12-16T06:00:00Z",
                            "updated_at": "2026-12-16T06:00:00Z",
                            "deleted_at": null
                        }]
                    })
                    .to_string(),
                    _ => serde_json::json!({
                        "namespace": "team-alpha",
                        "created_speaker_count": 0,
                        "upserted_count": 2,
                        "speakers": [{
                            "id": "spk_bob",
                            "namespace": "team-alpha",
                            "display_name": "Bob",
                            "aliases": [],
                            "email": null,
                            "company": null,
                            "phone": null,
                            "contact_ref": null,
                            "notes": null,
                            "revision": 3,
                            "sample_count": 3,
                            "speech_seconds": 50.0,
                            "created_at": "2026-12-16T06:00:00Z",
                            "updated_at": "2026-12-16T06:01:00Z",
                            "deleted_at": null
                        }],
                        "samples": [
                            {
                                "id": "vps_dual_final",
                                "speaker_id": "spk_bob",
                                "speaker_name": "Bob",
                                "namespace": "team-alpha",
                                "model": VOICEPRINT_MODEL,
                                "source_id": "m-dual",
                                "source_kind": "meetily-final",
                                "speaker_label": "Them 1",
                                "speech_seconds": 18.0,
                                "embedding": unit_axis(12),
                                "revision": 3,
                                "created_at": "2026-12-16T06:01:00Z",
                                "updated_at": "2026-12-16T06:01:00Z",
                                "deleted_at": null
                            },
                            {
                                "id": "vps_dual_live",
                                "speaker_id": "spk_bob",
                                "speaker_name": "Bob",
                                "namespace": "team-alpha",
                                "model": VOICEPRINT_MODEL,
                                "source_id": "m-dual",
                                "source_kind": "meetily-live",
                                "speaker_label": "Them 1",
                                "speech_seconds": 16.0,
                                "embedding": unit_axis(13),
                                "revision": 3,
                                "created_at": "2026-12-16T06:01:00Z",
                                "updated_at": "2026-12-16T06:01:00Z",
                                "deleted_at": null
                            }
                        ]
                    })
                    .to_string(),
                };
                let reply = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                socket.write_all(reply.as_bytes()).await.unwrap();
                let _ = socket.shutdown().await;
            }
            captured
        });

        let client = peacockery_voice::VoiceClient::new(peacockery_voice::ClientConfig::new(
            format!("http://{addr}"),
            "pv_lab_testkey0123456789",
        ))
        .unwrap();
        let owner_scope = owner_scope_for_client(&client);
        let coordinator = SlotRenameCoordinator::default();

        // 1. Rapid re-rename Them 1 -> Alice -> Bob while Alice extraction is in flight.
        let ticket_alice = coordinator.begin("m-race", "Them 1");
        let pool_a = pool.clone();
        let client_a = client.clone();
        let alice_task = tokio::spawn(async move {
            handle_speaker_renamed_slot(
                &pool_a,
                &client_a,
                "m-race",
                "Them 1",
                "Alice",
                None,
                "team-alpha",
                ticket_alice,
            )
            .await
        });

        // Wait until Alice is actively inside /v1/voiceprint, then enqueue Bob.
        alice_arrived.notified().await;
        let ticket_bob = coordinator.begin("m-race", "Them 1");
        let pool_b = pool.clone();
        let client_b = client.clone();
        let bob_task = tokio::spawn(async move {
            handle_speaker_renamed_slot(
                &pool_b,
                &client_b,
                "m-race",
                "Them 1",
                "Bob",
                None,
                "team-alpha",
                ticket_bob,
            )
            .await
        });

        release_alice.notify_one();
        alice_task.await.unwrap().unwrap();
        bob_task.await.unwrap().unwrap();

        let race_name: String = sqlx::query_scalar(
            "SELECT speaker_name FROM voiceprint_samples WHERE meeting_id = 'm-race' AND source = 'final'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(race_name, "Bob");

        // 2. Dual-source reconciliation when audio is absent: BOTH live and final rows update to Bob and push!
        upsert_local_sample(
            &pool,
            "m-dual",
            "live",
            "Them 1",
            "Alice",
            &unit_axis(13),
            16.0,
            Some(&owner_scope),
            Some("team-alpha"),
            "synced",
        )
        .await
        .unwrap();
        upsert_local_sample(
            &pool,
            "m-dual",
            "final",
            "Them 1",
            "Alice",
            &unit_axis(12),
            18.0,
            Some(&owner_scope),
            Some("team-alpha"),
            "synced",
        )
        .await
        .unwrap();

        let ticket_dual = coordinator.begin("m-dual", "Them 1");
        handle_speaker_renamed_slot(
            &pool,
            &client,
            "m-dual",
            "Them 1",
            "Bob",
            None,
            "team-alpha",
            ticket_dual,
        )
        .await
        .unwrap();

        let dual_rows: Vec<(String, String, String)> = sqlx::query_as(
            "SELECT source, speaker_name, sync_state
             FROM voiceprint_samples
             WHERE meeting_id = 'm-dual' AND speaker_label = 'Them 1'
             ORDER BY source ASC",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(
            dual_rows,
            vec![
                ("final".into(), "Bob".into(), "synced".into()),
                ("live".into(), "Bob".into(), "synced".into()),
            ]
        );

        let requests = server_handle.await.unwrap();
        assert_eq!(requests.len(), 4);
        assert!(requests[2].contains(r#""speaker_name":"Bob""#));
        assert!(!requests[2].contains(r#""speaker_name":"Alice""#));
        assert!(requests[3].contains(r#""source_kind":"meetily-live""#));
        assert!(requests[3].contains(r#""source_kind":"meetily-final""#));
    }

    #[tokio::test]
    async fn cloud_identify_falls_back_to_filtered_inline_gallery_when_pending_or_current_meeting_exists(
    ) {
        let pool = crate::database::test_pool().await;
        let dir = tempfile::tempdir().unwrap();
        write_test_live_journal(dir.path(), 15);
        let folder = dir.path().to_string_lossy().to_string();

        sqlx::query(
            "INSERT INTO meetings(id, title, status, folder_path)
             VALUES ('m-curr', 'Current Call', 'stopped', ?),
                    ('m-prev', 'Previous Call', 'stopped', NULL)",
        )
        .bind(&folder)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::raw_sql(
            "INSERT INTO transcripts(id, meeting_id, source, speaker, transcript, audio_start_time, audio_end_time) VALUES
                ('tc1', 'm-curr', 'final', 'Speaker 1', 'Hello everyone we are reviewing the contract milestones today.', 0.0, 10.0);",
        )
        .execute(&pool)
        .await
        .unwrap();

        let identify_resp = serde_json::json!({
            "model": VOICEPRINT_MODEL,
            "embedding_dim": 256,
            "device": "cpu",
            "processing_s": 0.05,
            "speakers": [{
                "speaker": "Speaker 1",
                "matched_label": "Alex Rivera",
                "matched_id": "vp:alex rivera",
                "score": 0.72,
                "margin": 0.25,
                "tier": "auto",
                "candidates": [],
                "speech_seconds": 10.0,
                "windows_used": 3
            }]
        })
        .to_string();

        let (base_url, handle) = spawn_sequence_http_server(vec![
            ("200 OK", identify_resp.clone()),
            ("200 OK", identify_resp),
        ])
        .await;
        let client = peacockery_voice::VoiceClient::new(peacockery_voice::ClientConfig::new(
            base_url,
            "pv_lab_testkey0123456789",
        ))
        .unwrap();
        let owner_scope = owner_scope_for_client(&client);

        sqlx::query(
            "INSERT INTO voiceprint_sync_state(owner_scope, namespace, cursor_revision, cursor, last_synced_at)
             VALUES (?, 'team-alpha', 5, '2026-12-16T00:00:00Z', '2026-12-16T00:00:00Z')",
        )
        .bind(&owner_scope)
        .execute(&pool)
        .await
        .unwrap();

        // Seed Alex Rivera (from completed m-prev) and Self Leak (from live m-curr!) in cloud cache.
        for (spk_id, name, smp_id, src_id, src_kind, axis) in [
            (
                "spk_alex",
                "Alex Rivera",
                "vps_alex",
                "m-prev",
                "meetily-final",
                0usize,
            ),
            (
                "spk_curr",
                "Self Leak",
                "vps_curr",
                "m-curr",
                "meetily-live",
                1usize,
            ),
        ] {
            sqlx::query(
                "INSERT INTO cloud_voiceprint_speakers
                    (owner_scope, id, namespace, display_name, aliases_json, sample_count, speech_seconds, cloud_revision, updated_at)
                 VALUES (?, ?, 'team-alpha', ?, '[]', 1, 20.0, 5, '2026-12-16T00:00:00Z')",
            )
            .bind(&owner_scope)
            .bind(spk_id)
            .bind(name)
            .execute(&pool)
            .await
            .unwrap();
            let emb = serde_json::to_string(&unit_axis(axis)).unwrap();
            sqlx::query(
                "INSERT INTO cloud_voiceprint_samples
                    (owner_scope, id, speaker_id, namespace, model, source_id, source_kind, speaker_label, speech_seconds, embedding_json, cloud_revision, updated_at)
                 VALUES (?, ?, ?, 'team-alpha', ?, ?, ?, 'Speaker 1', 20.0, ?, 5, '2026-12-16T00:00:00Z')",
            )
            .bind(&owner_scope)
            .bind(smp_id)
            .bind(spk_id)
            .bind(VOICEPRINT_MODEL)
            .bind(src_id)
            .bind(src_kind)
            .bind(&emb)
            .execute(&pool)
            .await
            .unwrap();
        }

        // Case 1: m-curr has a cloud sample -> MUST fall back to inline gallery excluding m-curr ("Self Leak")!
        assert!(
            !can_use_cloud_gallery_namespace(&pool, &owner_scope, "team-alpha", "m-curr", true)
                .await
        );
        identify_meeting(
            &pool,
            &client,
            "m-curr",
            "final",
            None,
            "team-alpha",
            None,
            false,
        )
        .await
        .unwrap();

        // Clear speaker_names and remove m-curr cloud sample, then add a pending local sample on m-prev!
        sqlx::query("DELETE FROM speaker_names WHERE meeting_id = 'm-curr'")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("DELETE FROM cloud_voiceprint_samples WHERE id = 'vps_curr'")
            .execute(&pool)
            .await
            .unwrap();
        assert!(
            can_use_cloud_gallery_namespace(&pool, &owner_scope, "team-alpha", "m-curr", true)
                .await
        );

        upsert_local_sample(
            &pool,
            "m-prev",
            "final",
            "Speaker 2",
            "Pending Person",
            &unit_axis(2),
            20.0,
            Some(&owner_scope),
            Some("team-alpha"),
            "pending",
        )
        .await
        .unwrap();

        // Case 2: pending local sample exists -> MUST fall back to inline gallery containing Pending Person!
        assert!(
            !can_use_cloud_gallery_namespace(&pool, &owner_scope, "team-alpha", "m-curr", true)
                .await
        );
        identify_meeting(
            &pool,
            &client,
            "m-curr",
            "final",
            None,
            "team-alpha",
            None,
            false,
        )
        .await
        .unwrap();

        let requests = handle.await.unwrap();
        assert_eq!(requests.len(), 2);

        let body1 = requests[0].split("\r\n\r\n").nth(1).unwrap();
        let json1: serde_json::Value = serde_json::from_str(body1).unwrap();
        assert!(json1.get("gallery_namespace").is_none());
        let labels1: Vec<&str> = json1["voiceprints"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v["label"].as_str())
            .collect();
        assert_eq!(labels1, vec!["Alex Rivera"]);

        let body2 = requests[1].split("\r\n\r\n").nth(1).unwrap();
        let json2: serde_json::Value = serde_json::from_str(body2).unwrap();
        assert!(json2.get("gallery_namespace").is_none());
        let labels2: Vec<&str> = json2["voiceprints"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v["label"].as_str())
            .collect();
        assert!(labels2.contains(&"Alex Rivera"));
        assert!(labels2.contains(&"Pending Person"));
    }

    #[tokio::test]
    async fn cloud_speaker_crud_helpers_keep_local_cache_scoped_and_surface_409() {
        let pool = crate::database::test_pool().await;
        sqlx::raw_sql(
            "INSERT INTO meetings(id,title,status) VALUES
                ('m-ns-def','Default Call','stopped'),
                ('m-ns-other','Other Namespace Call','stopped'),
                ('m-legacy','Legacy Call','stopped');",
        )
        .execute(&pool)
        .await
        .unwrap();

        let updated_speaker = serde_json::json!({
            "id": "spk_1",
            "namespace": "default",
            "display_name": "Morgan Lee",
            "aliases": ["Mo"],
            "email": "morgan@northwind.example",
            "company": "Northwind Labs",
            "phone": null,
            "contact_ref": null,
            "notes": null,
            "revision": 2,
            "sample_count": 2,
            "speech_seconds": 45.0,
            "created_at": "2026-12-16T00:00:00Z",
            "updated_at": "2026-12-16T02:00:00Z",
            "deleted_at": null
        });
        let merge_resp = serde_json::json!({
            "merged_source_speaker_id": "spk_2",
            "moved_sample_count": 1,
            "superseded_sample_count": 0,
            "speaker": updated_speaker
        })
        .to_string();
        let empty_delta = serde_json::json!({
            "namespace": "default",
            "server_time": "2026-12-16T02:05:00Z",
            "cursor_revision": 3,
            "has_more": false,
            "next_revision": null,
            "speaker_count": 0,
            "sample_count": 0,
            "speakers": [],
            "samples": []
        })
        .to_string();

        let (base_url, handle) = spawn_sequence_http_server(vec![
            ("201 Created", updated_speaker.to_string()),
            (
                "409 Conflict",
                r#"{"error":"a live speaker with name 'Morgan Lee' already exists in namespace 'default'; merge speakers instead"}"#.into(),
            ),
            ("200 OK", merge_resp),
            ("200 OK", empty_delta),
            ("200 OK", r#"{"deleted":true,"speaker_id":"spk_1"}"#.into()),
        ])
        .await;
        let client = peacockery_voice::VoiceClient::new(peacockery_voice::ClientConfig::new(
            base_url,
            "pv_lab_testkey0123456789",
        ))
        .unwrap();
        let owner_scope = owner_scope_for_client(&client);

        let created = upsert_cloud_speaker_and_cache(
            &pool,
            &client,
            "default",
            UpsertSpeakerRequest {
                display_name: "Morgan Lee".into(),
                company: Some("Northwind Labs".into()),
                email: Some("morgan@northwind.example".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(created.id, "spk_1");

        // 409 conflict preserves status code in user-facing error for merge prompt.
        let conflict = update_cloud_speaker_and_cache(
            &pool,
            &client,
            "spk_2",
            &UpdateSpeakerRequest {
                display_name: Some("Morgan Lee".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap_err();
        assert!(conflict.contains("(409)"));

        // Seed sync cursor + spk_2 locally, merge into spk_1, and verify spk_2 is removed from cache.
        sqlx::query(
            "INSERT INTO voiceprint_sync_state(owner_scope, namespace, cursor_revision, cursor, last_synced_at)
             VALUES (?, 'default', 1, '2026-12-16T01:30:00Z', '2026-12-16T01:30:00Z')",
        )
        .bind(&owner_scope)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO cloud_voiceprint_speakers
                (owner_scope, id, namespace, display_name, aliases_json, sample_count, speech_seconds, cloud_revision, updated_at)
             VALUES (?, 'spk_2', 'default', 'Morgan Duplicate', '[]', 1, 10.0, 1, '2026-12-16T01:00:00Z')",
        )
        .bind(&owner_scope)
        .execute(&pool)
        .await
        .unwrap();

        let merged = merge_cloud_speaker_and_cache(&pool, &client, "spk_1", "spk_2", None)
            .await
            .unwrap();
        assert_eq!(merged.merged_source_speaker_id, "spk_2");

        let remaining_after_merge: Vec<String> = sqlx::query_scalar(
            "SELECT id FROM cloud_voiceprint_speakers WHERE owner_scope = ? ORDER BY id",
        )
        .bind(&owner_scope)
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(remaining_after_merge, vec!["spk_1"]);

        // Seed local Morgan Lee samples across: active namespace ('default'), unrelated namespace ('team-other'), and legacy (NULL).
        upsert_local_sample(
            &pool,
            "m-ns-def",
            "final",
            "Speaker 1",
            "Morgan Lee",
            &unit_axis(1),
            20.0,
            Some(&owner_scope),
            Some("default"),
            "synced",
        )
        .await
        .unwrap();
        upsert_local_sample(
            &pool,
            "m-ns-other",
            "final",
            "Speaker 1",
            "Morgan Lee",
            &unit_axis(2),
            20.0,
            Some(&owner_scope),
            Some("team-other"),
            "synced",
        )
        .await
        .unwrap();
        upsert_sample(
            &pool,
            "m-legacy",
            "final",
            "Speaker 1",
            "Morgan Lee",
            &unit_axis(3),
            20.0,
        )
        .await
        .unwrap();

        // Delete removes spk_1 + ONLY active namespace local sample, recording tombstone, leaving other namespace & legacy intact!
        let del = delete_cloud_speaker_and_cache(&pool, &client, "default", "spk_1")
            .await
            .unwrap();
        assert!(del.deleted);

        let remaining_cloud: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM cloud_voiceprint_speakers WHERE owner_scope = ?",
        )
        .bind(&owner_scope)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(remaining_cloud, 0);

        let remaining_local_meetings: Vec<String> =
            sqlx::query_scalar("SELECT meeting_id FROM voiceprint_samples ORDER BY meeting_id ASC")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(remaining_local_meetings, vec!["m-legacy", "m-ns-other"]);

        let deleted_slot_recorded: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM voiceprint_deleted_slots
             WHERE owner_scope = ? AND namespace = 'default'
               AND source_id = 'm-ns-def' AND source_kind = 'meetily-final' AND speaker_label = 'Speaker 1'",
        )
        .bind(&owner_scope)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(deleted_slot_recorded, 1);

        let requests = handle.await.unwrap();
        assert_eq!(requests.len(), 5);
    }

    #[tokio::test]
    async fn pending_upload_chunks_strictly_at_max_gallery_batch_samples() {
        let pool = crate::database::test_pool().await;
        sqlx::raw_sql(
            "INSERT INTO meetings(id,title,status) VALUES ('m-batch','Batch Call','stopped');",
        )
        .execute(&pool)
        .await
        .unwrap();

        let total = MAX_GALLERY_BATCH_SAMPLES + 5;
        let empty_page = serde_json::json!({
            "namespace": "team-alpha",
            "server_time": "2026-12-16T07:00:00Z",
            "cursor_revision": 1,
            "has_more": false,
            "next_revision": null,
            "speaker_count": 0,
            "sample_count": 0,
            "speakers": [],
            "samples": []
        })
        .to_string();

        let make_batch_resp = |start: usize, end: usize, rev: u64| {
            let samples: Vec<serde_json::Value> = (start..end)
                .map(|i| {
                    serde_json::json!({
                        "id": format!("vps_b_{i}"),
                        "speaker_id": "spk_batch",
                        "speaker_name": "Batch Speaker",
                        "namespace": "team-alpha",
                        "model": VOICEPRINT_MODEL,
                        "source_id": "m-batch",
                        "source_kind": "meetily-final",
                        "speaker_label": format!("Slot {i:03}"),
                        "speech_seconds": 15.0,
                        "embedding": unit_axis(i % 256),
                        "revision": rev,
                        "created_at": "2026-12-16T07:00:01Z",
                        "updated_at": "2026-12-16T07:00:01Z",
                        "deleted_at": null
                    })
                })
                .collect();
            serde_json::json!({
                "namespace": "team-alpha",
                "created_speaker_count": if start == 0 { 1 } else { 0 },
                "upserted_count": end - start,
                "speakers": [{
                    "id": "spk_batch",
                    "namespace": "team-alpha",
                    "display_name": "Batch Speaker",
                    "aliases": [],
                    "email": null,
                    "company": null,
                    "phone": null,
                    "contact_ref": null,
                    "notes": null,
                    "revision": rev,
                    "sample_count": end,
                    "speech_seconds": (end as f64) * 15.0,
                    "created_at": "2026-12-16T07:00:01Z",
                    "updated_at": "2026-12-16T07:00:01Z",
                    "deleted_at": null
                }],
                "samples": samples
            })
            .to_string()
        };

        let (base_url, handle) = spawn_sequence_http_server(vec![
            ("200 OK", empty_page),
            ("200 OK", make_batch_resp(0, MAX_GALLERY_BATCH_SAMPLES, 2)),
            (
                "200 OK",
                make_batch_resp(MAX_GALLERY_BATCH_SAMPLES, total, 3),
            ),
        ])
        .await;
        let client = peacockery_voice::VoiceClient::new(peacockery_voice::ClientConfig::new(
            base_url,
            "pv_lab_testkey0123456789",
        ))
        .unwrap();
        let owner_scope = owner_scope_for_client(&client);

        for i in 0..total {
            upsert_local_sample(
                &pool,
                "m-batch",
                "final",
                &format!("Slot {i:03}"),
                "Batch Speaker",
                &unit_axis(i % 256),
                15.0,
                Some(&owner_scope),
                Some("team-alpha"),
                "pending",
            )
            .await
            .unwrap();
        }

        let summary = sync_cloud_voiceprints(&pool, &client, "team-alpha", None, false)
            .await
            .unwrap();
        assert_eq!(summary.pushed_samples, total);

        let pending_left: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM voiceprint_samples WHERE sync_state != 'synced'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(pending_left, 0);

        let requests = handle.await.unwrap();
        assert_eq!(requests.len(), 3);
        let batch1: serde_json::Value =
            serde_json::from_str(requests[1].split("\r\n\r\n").nth(1).unwrap()).unwrap();
        let batch2: serde_json::Value =
            serde_json::from_str(requests[2].split("\r\n\r\n").nth(1).unwrap()).unwrap();
        assert_eq!(
            batch1["samples"].as_array().unwrap().len(),
            MAX_GALLERY_BATCH_SAMPLES
        );
        assert_eq!(batch2["samples"].as_array().unwrap().len(), 5);
    }

    #[tokio::test]
    async fn snapshot_pinned_page_token_walk_handles_409_restart_and_rejects_drift_atomically() {
        let pool = crate::database::test_pool().await;

        let make_speaker = |id: &str, name: &str, rev: u64| {
            serde_json::json!({
                "id": id,
                "namespace": "team-alpha",
                "display_name": name,
                "aliases": [],
                "email": null,
                "company": null,
                "phone": null,
                "contact_ref": null,
                "notes": null,
                "revision": rev,
                "sample_count": 1,
                "speech_seconds": 20.0,
                "created_at": "2026-12-16T00:00:00Z",
                "updated_at": "2026-12-16T08:00:00Z",
                "deleted_at": null
            })
        };
        let make_sample = |id: &str, spk_id: &str, name: &str, src: &str, axis: usize, rev: u64| {
            serde_json::json!({
                "id": id,
                "speaker_id": spk_id,
                "speaker_name": name,
                "namespace": "team-alpha",
                "model": VOICEPRINT_MODEL,
                "source_id": src,
                "source_kind": "meetily-final",
                "speaker_label": "Speaker 1",
                "speech_seconds": 20.0,
                "embedding": unit_axis(axis),
                "revision": rev,
                "created_at": "2026-12-16T00:00:00Z",
                "updated_at": "2026-12-16T08:00:00Z",
                "deleted_at": null
            })
        };

        // 1. Multi-page token walk with next_revision: null and cursor_revision held at since_revision (0) until final page.
        let full_p1 = serde_json::json!({
            "namespace": "team-alpha",
            "server_time": "2026-12-16T08:00:00Z",
            "snapshot_revision": 12,
            "cursor_revision": 0,
            "has_more": true,
            "next_page_token": "tok_s12_p2.sig",
            "next_revision": null,
            "speaker_count": 1,
            "sample_count": 1,
            "speakers": [make_speaker("spk_alpha", "Alpha One", 10)],
            "samples": [make_sample("vps_alpha", "spk_alpha", "Alpha One", "m-a1", 0, 10)]
        })
        .to_string();
        let full_p2 = serde_json::json!({
            "namespace": "team-alpha",
            "server_time": "2026-12-16T08:00:02Z",
            "snapshot_revision": 12,
            "cursor_revision": 12,
            "has_more": false,
            "next_page_token": null,
            "next_revision": null,
            "speaker_count": 1,
            "sample_count": 1,
            "speakers": [make_speaker("spk_beta", "Beta Two", 12)],
            "samples": [make_sample("vps_beta", "spk_beta", "Beta Two", "m-b2", 1, 12)]
        })
        .to_string();

        // 2. Incremental walk (since_revision=12) where page 2 hits HTTP 409 Conflict -> clean restart at snapshot 18.
        let inc_attempt1_p1 = serde_json::json!({
            "namespace": "team-alpha",
            "server_time": "2026-12-16T08:05:00Z",
            "snapshot_revision": 15,
            "cursor_revision": 12,
            "has_more": true,
            "next_page_token": "tok_s15_p2.sig",
            "next_revision": null,
            "speaker_count": 1,
            "sample_count": 1,
            "speakers": [make_speaker("spk_stale_s15", "Stale Ghost", 14)],
            "samples": [make_sample("vps_stale_s15", "spk_stale_s15", "Stale Ghost", "m-stale", 2, 14)]
        })
        .to_string();
        let inc_attempt2_p1 = serde_json::json!({
            "namespace": "team-alpha",
            "server_time": "2026-12-16T08:05:05Z",
            "snapshot_revision": 18,
            "cursor_revision": 12,
            "has_more": true,
            "next_page_token": "tok_s18_p2.sig",
            "next_revision": null,
            "speaker_count": 1,
            "sample_count": 1,
            "speakers": [make_speaker("spk_gamma", "Gamma Three", 16)],
            "samples": [make_sample("vps_gamma", "spk_gamma", "Gamma Three", "m-g3", 3, 16)]
        })
        .to_string();
        let inc_attempt2_p2 = serde_json::json!({
            "namespace": "team-alpha",
            "server_time": "2026-12-16T08:05:06Z",
            "snapshot_revision": 18,
            "cursor_revision": 18,
            "has_more": false,
            "next_page_token": null,
            "next_revision": null,
            "speaker_count": 1,
            "sample_count": 1,
            "speakers": [make_speaker("spk_delta", "Delta Four", 18)],
            "samples": [make_sample("vps_delta", "spk_delta", "Delta Four", "m-d4", 4, 18)]
        })
        .to_string();

        // 3a. Snapshot drift: mid-walk snapshot_revision mismatch (20 -> 21).
        let drift_mid_p1 = serde_json::json!({
            "namespace": "team-alpha",
            "server_time": "2026-12-16T08:10:00Z",
            "snapshot_revision": 20,
            "cursor_revision": 18,
            "has_more": true,
            "next_page_token": "tok_mid_drift.sig",
            "next_revision": null,
            "speaker_count": 1,
            "sample_count": 1,
            "speakers": [make_speaker("spk_drift_mid", "Mid Drift", 19)],
            "samples": [make_sample("vps_drift_mid", "spk_drift_mid", "Mid Drift", "m-dm", 5, 19)]
        })
        .to_string();
        let drift_mid_p2 = serde_json::json!({
            "namespace": "team-alpha",
            "server_time": "2026-12-16T08:10:01Z",
            "snapshot_revision": 21,
            "cursor_revision": 21,
            "has_more": false,
            "next_page_token": null,
            "next_revision": null,
            "speaker_count": 0,
            "sample_count": 0,
            "speakers": [],
            "samples": []
        })
        .to_string();

        // 3b. Snapshot drift: terminal cursor_revision (25) != snapshot_revision (20).
        let drift_term_p1 = serde_json::json!({
            "namespace": "team-alpha",
            "server_time": "2026-12-16T08:12:00Z",
            "snapshot_revision": 20,
            "cursor_revision": 18,
            "has_more": true,
            "next_page_token": "tok_term_drift.sig",
            "next_revision": null,
            "speaker_count": 1,
            "sample_count": 1,
            "speakers": [make_speaker("spk_drift_term", "Term Drift", 19)],
            "samples": [make_sample("vps_drift_term", "spk_drift_term", "Term Drift", "m-dt", 6, 19)]
        })
        .to_string();
        let drift_term_p2 = serde_json::json!({
            "namespace": "team-alpha",
            "server_time": "2026-12-16T08:12:01Z",
            "snapshot_revision": 20,
            "cursor_revision": 25,
            "has_more": false,
            "next_page_token": null,
            "next_revision": null,
            "speaker_count": 0,
            "sample_count": 0,
            "speakers": [],
            "samples": []
        })
        .to_string();

        let (base_url, handle) = spawn_sequence_http_server(vec![
            ("200 OK", full_p1),
            ("200 OK", full_p2),
            ("200 OK", inc_attempt1_p1),
            (
                "409 Conflict",
                r#"{"error":"gallery snapshot changed during pagination"}"#.into(),
            ),
            ("200 OK", inc_attempt2_p1),
            ("200 OK", inc_attempt2_p2),
            ("200 OK", drift_mid_p1),
            ("200 OK", drift_mid_p2),
            ("200 OK", drift_term_p1),
            ("200 OK", drift_term_p2),
        ])
        .await;
        let client = peacockery_voice::VoiceClient::new(peacockery_voice::ClientConfig::new(
            base_url,
            "pv_lab_testkey0123456789",
        ))
        .unwrap();
        let owner_scope = owner_scope_for_client(&client);

        // Step 1: full multi-page token walk succeeds and advances cursor to 12.
        let full = sync_cloud_voiceprints(&pool, &client, "team-alpha", None, false)
            .await
            .unwrap();
        assert_eq!(full.cursor_revision, 12);
        assert_eq!(full.speakers_synced, 2);
        assert_eq!(full.samples_synced, 2);

        // Step 2: incremental walk hits 409 on page 2, restarts from page 1, persists ONLY snapshot 18.
        let inc = sync_cloud_voiceprints(&pool, &client, "team-alpha", None, false)
            .await
            .unwrap();
        assert_eq!(inc.cursor_revision, 18);
        assert_eq!(inc.speakers_synced, 4);
        assert_eq!(inc.samples_synced, 4);

        let stale_count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM cloud_voiceprint_speakers
             WHERE owner_scope = ? AND id = 'spk_stale_s15'",
        )
        .bind(&owner_scope)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(
            stale_count, 0,
            "partial page 1 from aborted 409 walk must never be committed"
        );

        // Step 3a: mid-walk snapshot_revision mismatch fails closed with zero SQLite mutation.
        let mid_err = sync_cloud_voiceprints(&pool, &client, "team-alpha", None, false)
            .await
            .unwrap_err();
        assert!(mid_err.contains("snapshot_revision drifted"));

        // Step 3b: terminal cursor_revision != snapshot_revision fails closed with zero SQLite mutation.
        let term_err = sync_cloud_voiceprints(&pool, &client, "team-alpha", None, false)
            .await
            .unwrap_err();
        assert!(term_err.contains("terminal cursor_revision did not match snapshot_revision"));

        let drift_rows: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM cloud_voiceprint_speakers
             WHERE owner_scope = ? AND id IN ('spk_drift_mid', 'spk_drift_term')",
        )
        .bind(&owner_scope)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(drift_rows, 0, "drift walks must never mutate SQLite");

        let persisted_cursor: i64 = sqlx::query_scalar(
            "SELECT cursor_revision FROM voiceprint_sync_state
             WHERE owner_scope = ? AND namespace = 'team-alpha'",
        )
        .bind(&owner_scope)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(
            persisted_cursor, 18,
            "cursor must stay unchanged after drift"
        );

        let requests = handle.await.unwrap();
        assert_eq!(requests.len(), 10);
        let req_line = |idx: usize| requests[idx].lines().next().unwrap();

        // Full walk: no since_revision, include_deleted=false constant across pages, page_token on page 2.
        assert!(!req_line(0).contains("since_revision="));
        assert!(!req_line(0).contains("page_token="));
        assert!(req_line(0).contains("include_deleted=false"));
        assert!(!req_line(1).contains("since_revision="));
        assert!(req_line(1).contains("page_token=tok_s12_p2.sig"));
        assert!(req_line(1).contains("include_deleted=false"));

        // Incremental attempt 1: since_revision=12, include_deleted=true, then 409 on page 2.
        assert!(req_line(2).contains("since_revision=12"));
        assert!(!req_line(2).contains("page_token="));
        assert!(req_line(2).contains("include_deleted=true"));
        assert!(req_line(3).contains("since_revision=12"));
        assert!(req_line(3).contains("page_token=tok_s15_p2.sig"));
        assert!(req_line(3).contains("include_deleted=true"));

        // Incremental attempt 2 (clean restart): since_revision=12, no page_token on page 1, then new token on page 2.
        assert!(req_line(4).contains("since_revision=12"));
        assert!(!req_line(4).contains("page_token="));
        assert!(req_line(4).contains("include_deleted=true"));
        assert!(req_line(5).contains("since_revision=12"));
        assert!(req_line(5).contains("page_token=tok_s18_p2.sig"));
        assert!(req_line(5).contains("include_deleted=true"));
    }

    #[tokio::test]
    async fn snapshot_walk_rejects_duplicate_token_and_revision_overflow_and_prunes_on_force_full()
    {
        let pool = crate::database::test_pool().await;

        let make_speaker = |id: &str, name: &str, rev: u64| {
            serde_json::json!({
                "id": id,
                "namespace": "team-alpha",
                "display_name": name,
                "aliases": [],
                "email": null,
                "company": null,
                "phone": null,
                "contact_ref": null,
                "notes": null,
                "revision": rev,
                "sample_count": 1,
                "speech_seconds": 20.0,
                "created_at": "2026-12-16T00:00:00Z",
                "updated_at": "2026-12-16T08:00:00Z",
                "deleted_at": null
            })
        };
        let make_sample = |id: &str, spk_id: &str, name: &str, src: &str, axis: usize, rev: u64| {
            serde_json::json!({
                "id": id,
                "speaker_id": spk_id,
                "speaker_name": name,
                "namespace": "team-alpha",
                "model": VOICEPRINT_MODEL,
                "source_id": src,
                "source_kind": "meetily-final",
                "speaker_label": "Speaker 1",
                "speech_seconds": 20.0,
                "embedding": unit_axis(axis),
                "revision": rev,
                "created_at": "2026-12-16T00:00:00Z",
                "updated_at": "2026-12-16T08:00:00Z",
                "deleted_at": null
            })
        };

        // 1. Seed initial full sync with two speakers (spk_keep, spk_old).
        let seed_page = serde_json::json!({
            "namespace": "team-alpha",
            "server_time": "2026-12-16T09:00:00Z",
            "snapshot_revision": 5,
            "cursor_revision": 5,
            "has_more": false,
            "next_page_token": null,
            "next_revision": null,
            "speaker_count": 2,
            "sample_count": 2,
            "speakers": [
                make_speaker("spk_keep", "Keep Person", 4),
                make_speaker("spk_old", "Old Person", 5)
            ],
            "samples": [
                make_sample("vps_keep", "spk_keep", "Keep Person", "m-k", 0, 4),
                make_sample("vps_old", "spk_old", "Old Person", "m-o", 1, 5)
            ]
        })
        .to_string();

        // 2. Duplicate next_page_token fails closed without mutating SQLite.
        let dup_p1 = serde_json::json!({
            "namespace": "team-alpha",
            "server_time": "2026-12-16T09:05:00Z",
            "snapshot_revision": 8,
            "cursor_revision": 5,
            "has_more": true,
            "next_page_token": "tok_loop.sig",
            "next_revision": null,
            "speaker_count": 1,
            "sample_count": 1,
            "speakers": [make_speaker("spk_dup", "Dup Ghost", 7)],
            "samples": []
        })
        .to_string();
        let dup_p2 = serde_json::json!({
            "namespace": "team-alpha",
            "server_time": "2026-12-16T09:05:01Z",
            "snapshot_revision": 8,
            "cursor_revision": 5,
            "has_more": true,
            "next_page_token": "tok_loop.sig",
            "next_revision": null,
            "speaker_count": 0,
            "sample_count": 0,
            "speakers": [],
            "samples": []
        })
        .to_string();

        // 3. Speaker revision > snapshot_revision fails closed without mutating SQLite.
        let overflow_p1 = serde_json::json!({
            "namespace": "team-alpha",
            "server_time": "2026-12-16T09:06:00Z",
            "snapshot_revision": 8,
            "cursor_revision": 8,
            "has_more": false,
            "next_page_token": null,
            "next_revision": null,
            "speaker_count": 1,
            "sample_count": 0,
            "speakers": [make_speaker("spk_future", "Future Ghost", 9)],
            "samples": []
        })
        .to_string();

        // 4. force_full with only spk_keep prunes spk_old on final page cleanly.
        let force_full_p1 = serde_json::json!({
            "namespace": "team-alpha",
            "server_time": "2026-12-16T09:10:00Z",
            "snapshot_revision": 10,
            "cursor_revision": 10,
            "has_more": false,
            "next_page_token": null,
            "next_revision": null,
            "speaker_count": 1,
            "sample_count": 1,
            "speakers": [make_speaker("spk_keep", "Keep Person", 4)],
            "samples": [make_sample("vps_keep", "spk_keep", "Keep Person", "m-k", 0, 4)]
        })
        .to_string();

        let (base_url, handle) = spawn_sequence_http_server(vec![
            ("200 OK", seed_page),
            ("200 OK", dup_p1),
            ("200 OK", dup_p2),
            ("200 OK", overflow_p1),
            ("200 OK", force_full_p1),
        ])
        .await;
        let client = peacockery_voice::VoiceClient::new(peacockery_voice::ClientConfig::new(
            base_url,
            "pv_lab_testkey0123456789",
        ))
        .unwrap();
        let owner_scope = owner_scope_for_client(&client);

        let seeded = sync_cloud_voiceprints(&pool, &client, "team-alpha", None, false)
            .await
            .unwrap();
        assert_eq!(seeded.speakers_synced, 2);

        let dup_err = sync_cloud_voiceprints(&pool, &client, "team-alpha", None, false)
            .await
            .unwrap_err();
        assert!(dup_err.contains("duplicate next_page_token"));

        let overflow_err = sync_cloud_voiceprints(&pool, &client, "team-alpha", None, false)
            .await
            .unwrap_err();
        assert!(overflow_err.contains("exceeded snapshot_revision"));

        // Neither failed sync mutated existing speakers or cursor.
        let before_prune_ids: Vec<String> = sqlx::query_scalar(
            "SELECT id FROM cloud_voiceprint_speakers
             WHERE owner_scope = ? AND namespace = 'team-alpha'
             ORDER BY id ASC",
        )
        .bind(&owner_scope)
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(before_prune_ids, vec!["spk_keep", "spk_old"]);

        // force_full prunes spk_old and advances cursor to 10.
        let pruned = sync_cloud_voiceprints(&pool, &client, "team-alpha", None, true)
            .await
            .unwrap();
        assert_eq!(pruned.cursor_revision, 10);
        assert_eq!(pruned.speakers_synced, 1);
        assert_eq!(pruned.samples_synced, 1);

        let after_prune_ids: Vec<String> = sqlx::query_scalar(
            "SELECT id FROM cloud_voiceprint_speakers
             WHERE owner_scope = ? AND namespace = 'team-alpha'
             ORDER BY id ASC",
        )
        .bind(&owner_scope)
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(after_prune_ids, vec!["spk_keep"]);

        let requests = handle.await.unwrap();
        assert_eq!(requests.len(), 5);
    }

    #[tokio::test]
    async fn pending_samples_across_scopes_never_overwrite_and_sync_independently() {
        let pool = crate::database::test_pool().await;
        sqlx::raw_sql(
            "INSERT INTO meetings(id, title, status) VALUES ('m-shared', 'Shared Call', 'stopped');",
        )
        .execute(&pool)
        .await
        .unwrap();

        let make_empty_gallery = |ns: &str| {
            serde_json::json!({
                "namespace": ns,
                "server_time": "2026-12-16T10:00:00Z",
                "snapshot_revision": 1,
                "cursor_revision": 1,
                "has_more": false,
                "next_page_token": null,
                "next_revision": null,
                "speaker_count": 0,
                "sample_count": 0,
                "speakers": [],
                "samples": []
            })
            .to_string()
        };
        let make_push_resp = |ns: &str, spk_id: &str, smp_id: &str, name: &str, axis: usize| {
            serde_json::json!({
                "namespace": ns,
                "created_speaker_count": 1,
                "upserted_count": 1,
                "speakers": [{
                    "id": spk_id,
                    "namespace": ns,
                    "display_name": name,
                    "aliases": [],
                    "email": null,
                    "company": null,
                    "phone": null,
                    "contact_ref": null,
                    "notes": null,
                    "revision": 2,
                    "sample_count": 1,
                    "speech_seconds": 20.0,
                    "created_at": "2026-12-16T10:00:01Z",
                    "updated_at": "2026-12-16T10:00:01Z",
                    "deleted_at": null
                }],
                "samples": [{
                    "id": smp_id,
                    "speaker_id": spk_id,
                    "speaker_name": name,
                    "namespace": ns,
                    "model": VOICEPRINT_MODEL,
                    "source_id": "m-shared",
                    "source_kind": "meetily-final",
                    "speaker_label": "Speaker 1",
                    "speech_seconds": 20.0,
                    "embedding": unit_axis(axis),
                    "revision": 2,
                    "created_at": "2026-12-16T10:00:01Z",
                    "updated_at": "2026-12-16T10:00:01Z",
                    "deleted_at": null
                }]
            })
            .to_string()
        };

        let (base_url, handle) = spawn_sequence_http_server(vec![
            ("200 OK", make_empty_gallery("ns1")),
            (
                "200 OK",
                make_push_resp("ns1", "spk_a1", "vps_a1", "Alice A1", 1),
            ),
            ("200 OK", make_empty_gallery("ns2")),
            (
                "200 OK",
                make_push_resp("ns2", "spk_a2", "vps_a2", "Alice A2", 2),
            ),
            ("200 OK", make_empty_gallery("ns1")),
            (
                "200 OK",
                make_push_resp("ns1", "spk_b1", "vps_b1", "Bob B1", 3),
            ),
        ])
        .await;

        let client_a = peacockery_voice::VoiceClient::new(peacockery_voice::ClientConfig::new(
            base_url.clone(),
            "pv_lab_owner_a_key_0001",
        ))
        .unwrap();
        let client_b = peacockery_voice::VoiceClient::new(peacockery_voice::ClientConfig::new(
            base_url,
            "pv_lab_owner_b_key_0002",
        ))
        .unwrap();
        let owner_a = owner_scope_for_client(&client_a);
        let owner_b = owner_scope_for_client(&client_b);
        assert_ne!(owner_a, owner_b);

        // Seed a pre-migration legacy local_only row plus 3 pending inserts for the EXACT SAME
        // (model, meeting_id, source, speaker_label) across 3 distinct (owner_scope, namespace) pairs.
        upsert_sample(
            &pool,
            "m-shared",
            "final",
            "Speaker 1",
            "Legacy Person",
            &unit_axis(0),
            20.0,
        )
        .await
        .unwrap();
        upsert_local_sample(
            &pool,
            "m-shared",
            "final",
            "Speaker 1",
            "Alice A1",
            &unit_axis(1),
            20.0,
            Some(&owner_a),
            Some("ns1"),
            "pending",
        )
        .await
        .unwrap();
        upsert_local_sample(
            &pool,
            "m-shared",
            "final",
            "Speaker 1",
            "Alice A2",
            &unit_axis(2),
            20.0,
            Some(&owner_a),
            Some("ns2"),
            "pending",
        )
        .await
        .unwrap();
        upsert_local_sample(
            &pool,
            "m-shared",
            "final",
            "Speaker 1",
            "Bob B1",
            &unit_axis(3),
            20.0,
            Some(&owner_b),
            Some("ns1"),
            "pending",
        )
        .await
        .unwrap();

        let all_rows: Vec<(String, String, String, String)> = sqlx::query_as(
            "SELECT owner_scope, namespace, speaker_name, sync_state
             FROM voiceprint_samples
             WHERE meeting_id = 'm-shared'
             ORDER BY owner_scope ASC, namespace ASC",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(
            all_rows.len(),
            4,
            "all 3 scoped pending rows + legacy row must coexist"
        );

        // Sync (owner_a, ns1): uploads ONLY Alice A1.
        let s1 = sync_cloud_voiceprints(&pool, &client_a, "ns1", None, false)
            .await
            .unwrap();
        assert_eq!(s1.pushed_samples, 1);

        let states_after_s1: Vec<(String, String, String)> = sqlx::query_as(
            "SELECT owner_scope, namespace, sync_state
             FROM voiceprint_samples
             WHERE meeting_id = 'm-shared'
             ORDER BY owner_scope ASC, namespace ASC",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert!(states_after_s1.contains(&("".into(), "".into(), "local_only".into())));
        assert!(states_after_s1.contains(&(owner_a.clone(), "ns1".into(), "synced".into())));
        assert!(states_after_s1.contains(&(owner_a.clone(), "ns2".into(), "pending".into())));
        assert!(states_after_s1.contains(&(owner_b.clone(), "ns1".into(), "pending".into())));

        // Sync (owner_a, ns2): uploads ONLY Alice A2.
        let s2 = sync_cloud_voiceprints(&pool, &client_a, "ns2", None, false)
            .await
            .unwrap();
        assert_eq!(s2.pushed_samples, 1);

        // Sync (owner_b, ns1): uploads ONLY Bob B1.
        let s3 = sync_cloud_voiceprints(&pool, &client_b, "ns1", None, false)
            .await
            .unwrap();
        assert_eq!(s3.pushed_samples, 1);

        // Legacy row remains untouched as local_only and never uploaded into any scope.
        let legacy_state: String = sqlx::query_scalar(
            "SELECT sync_state FROM voiceprint_samples
             WHERE owner_scope = '' AND namespace = '' AND meeting_id = 'm-shared'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(legacy_state, "local_only");

        let requests = handle.await.unwrap();
        assert_eq!(requests.len(), 6);
        assert!(requests[1].contains(r#""speaker_name":"Alice A1""#));
        assert!(!requests[1].contains("Legacy Person"));
        assert!(requests[3].contains(r#""speaker_name":"Alice A2""#));
        assert!(requests[5].contains(r#""speaker_name":"Bob B1""#));
    }

    #[tokio::test]
    async fn tombstone_for_older_sample_id_never_deletes_replacement_in_same_slot_regardless_of_order(
    ) {
        let pool = crate::database::test_pool().await;
        sqlx::raw_sql(
            "INSERT INTO meetings(id, title, status) VALUES
                ('m-slot-1', 'Slot Call 1', 'stopped'),
                ('m-slot-2', 'Slot Call 2', 'stopped'),
                ('m-slot-3', 'Slot Call 3', 'stopped');",
        )
        .execute(&pool)
        .await
        .unwrap();

        let make_speaker = |id: &str, name: &str, rev: u64| {
            serde_json::json!({
                "id": id,
                "namespace": "team-alpha",
                "display_name": name,
                "aliases": [],
                "email": null,
                "company": null,
                "phone": null,
                "contact_ref": null,
                "notes": null,
                "revision": rev,
                "sample_count": 1,
                "speech_seconds": 25.0,
                "created_at": "2026-12-16T00:00:00Z",
                "updated_at": "2026-12-16T10:00:00Z",
                "deleted_at": null
            })
        };
        let make_live_sample =
            |id: &str, spk_id: &str, name: &str, mid: &str, axis: usize, rev: u64| {
                serde_json::json!({
                    "id": id,
                    "speaker_id": spk_id,
                    "speaker_name": name,
                    "namespace": "team-alpha",
                    "model": VOICEPRINT_MODEL,
                    "source_id": mid,
                    "source_kind": "meetily-final",
                    "speaker_label": "Speaker 1",
                    "speech_seconds": 25.0,
                    "embedding": unit_axis(axis),
                    "revision": rev,
                    "created_at": "2026-12-16T00:00:00Z",
                    "updated_at": "2026-12-16T10:00:00Z",
                    "deleted_at": null
                })
            };
        let make_tombstone = |id: &str, spk_id: &str, name: &str, mid: &str, rev: u64| {
            serde_json::json!({
                "id": id,
                "speaker_id": spk_id,
                "speaker_name": name,
                "namespace": "team-alpha",
                "model": VOICEPRINT_MODEL,
                "source_id": mid,
                "source_kind": "meetily-final",
                "speaker_label": "Speaker 1",
                "speech_seconds": 25.0,
                "revision": rev,
                "created_at": "2026-12-16T00:00:00Z",
                "updated_at": "2026-12-16T10:05:00Z",
                "deleted_at": "2026-12-16T10:05:00Z"
            })
        };

        // Delta 1: vps_old tombstones (rev 9 AND rev 11) arrive while vps_new (rev 10) already owns m-slot-1.
        let delta_existing_slot = serde_json::json!({
            "namespace": "team-alpha",
            "server_time": "2026-12-16T10:10:00Z",
            "snapshot_revision": 11,
            "cursor_revision": 11,
            "has_more": false,
            "speaker_count": 0,
            "sample_count": 2,
            "speakers": [],
            "samples": [
                make_tombstone("vps_old_rev9", "spk_1", "Alice Chen", "m-slot-1", 9),
                make_tombstone("vps_old_rev11", "spk_1", "Alice Chen", "m-slot-1", 11)
            ]
        })
        .to_string();

        // Delta 2: same payload carries both replacement live (rev 10) and old tombstone (rev 11) in BOTH orders.
        let delta_both_orders = serde_json::json!({
            "namespace": "team-alpha",
            "server_time": "2026-12-16T10:15:00Z",
            "snapshot_revision": 15,
            "cursor_revision": 15,
            "has_more": false,
            "speaker_count": 2,
            "sample_count": 4,
            "speakers": [
                make_speaker("spk_2", "Jordan Patel", 12),
                make_speaker("spk_3", "Morgan Lee", 13)
            ],
            "samples": [
                // Order A: live replacement FIRST, higher-rev old tombstone SECOND.
                make_live_sample("vps_new_2", "spk_2", "Jordan Patel", "m-slot-2", 4, 10),
                make_tombstone("vps_old_2", "spk_2", "Jordan Patel", "m-slot-2", 11),
                // Order B: higher-rev old tombstone FIRST, live replacement SECOND.
                make_tombstone("vps_old_3", "spk_3", "Morgan Lee", "m-slot-3", 11),
                make_live_sample("vps_new_3", "spk_3", "Morgan Lee", "m-slot-3", 5, 10)
            ]
        })
        .to_string();

        let (base_url, handle) = spawn_sequence_http_server(vec![
            ("200 OK", delta_existing_slot),
            ("200 OK", delta_both_orders),
        ])
        .await;
        let client = peacockery_voice::VoiceClient::new(peacockery_voice::ClientConfig::new(
            base_url,
            "pv_lab_testkey0123456789",
        ))
        .unwrap();
        let owner_scope = owner_scope_for_client(&client);

        sqlx::query(
            "INSERT INTO voiceprint_sync_state(owner_scope, namespace, cursor_revision, cursor, last_synced_at)
             VALUES (?, 'team-alpha', 8, '2026-12-16T09:00:00Z', '2026-12-16T09:00:00Z')",
        )
        .bind(&owner_scope)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO cloud_voiceprint_speakers
                (owner_scope, id, namespace, display_name, aliases_json, sample_count, speech_seconds, cloud_revision, updated_at)
             VALUES (?, 'spk_1', 'team-alpha', 'Alice Chen', '[]', 1, 25.0, 10, '2026-12-16T09:30:00Z')",
        )
        .bind(&owner_scope)
        .execute(&pool)
        .await
        .unwrap();
        let emb_new = serde_json::to_string(&unit_axis(3)).unwrap();
        sqlx::query(
            "INSERT INTO cloud_voiceprint_samples
                (owner_scope, id, speaker_id, namespace, model, source_id, source_kind, speaker_label, speech_seconds, embedding_json, cloud_revision, updated_at)
             VALUES (?, 'vps_new_1', 'spk_1', 'team-alpha', ?, 'm-slot-1', 'meetily-final', 'Speaker 1', 25.0, ?, 10, '2026-12-16T09:30:00Z')",
        )
        .bind(&owner_scope)
        .bind(VOICEPRINT_MODEL)
        .bind(&emb_new)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO voiceprint_samples
                (owner_scope, namespace, meeting_id, source, speaker_label, speaker_name, model, embedding_json, speech_seconds, updated_at, sync_state, cloud_sample_id, cloud_revision)
             VALUES (?, 'team-alpha', 'm-slot-1', 'final', 'Speaker 1', 'Alice Chen', ?, ?, 25.0, '2026-12-16T09:30:00Z', 'synced', 'vps_new_1', 10)",
        )
        .bind(&owner_scope)
        .bind(VOICEPRINT_MODEL)
        .bind(&emb_new)
        .execute(&pool)
        .await
        .unwrap();

        // Sync 1: tombstoning vps_old (rev 9 and rev 11) must NOT touch vps_new_1 (rev 10).
        sync_cloud_voiceprints(&pool, &client, "team-alpha", None, false)
            .await
            .unwrap();

        let local_id: Option<String> = sqlx::query_scalar(
            "SELECT cloud_sample_id FROM voiceprint_samples
             WHERE owner_scope = ? AND namespace = 'team-alpha' AND meeting_id = 'm-slot-1'",
        )
        .bind(&owner_scope)
        .fetch_optional(&pool)
        .await
        .unwrap()
        .flatten();
        assert_eq!(local_id.as_deref(), Some("vps_new_1"));

        let cloud_id: Option<String> = sqlx::query_scalar(
            "SELECT id FROM cloud_voiceprint_samples
             WHERE owner_scope = ? AND namespace = 'team-alpha' AND source_id = 'm-slot-1'",
        )
        .bind(&owner_scope)
        .fetch_optional(&pool)
        .await
        .unwrap();
        assert_eq!(cloud_id.as_deref(), Some("vps_new_1"));

        // Sync 2: same-delta live replacement + higher-rev old tombstone in BOTH orders preserve live replacements.
        sync_cloud_voiceprints(&pool, &client, "team-alpha", None, false)
            .await
            .unwrap();

        let cloud_ids: Vec<String> = sqlx::query_scalar(
            "SELECT id FROM cloud_voiceprint_samples
             WHERE owner_scope = ? AND namespace = 'team-alpha'
             ORDER BY id ASC",
        )
        .bind(&owner_scope)
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(cloud_ids, vec!["vps_new_1", "vps_new_2", "vps_new_3"]);

        let deleted_slot_count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM voiceprint_deleted_slots
             WHERE owner_scope = ? AND namespace = 'team-alpha'",
        )
        .bind(&owner_scope)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(
            deleted_slot_count, 0,
            "live replacements occupying those slots must never leave deleted-slot tombstones"
        );

        let requests = handle.await.unwrap();
        assert_eq!(requests.len(), 2);
    }

    #[tokio::test]
    async fn force_full_pruning_records_deleted_slots_and_blocks_backfill_resurrection() {
        let pool = crate::database::test_pool().await;
        let dir = tempfile::tempdir().unwrap();
        write_test_live_journal(dir.path(), 20);
        let folder = dir.path().to_string_lossy().to_string();

        sqlx::query(
            "INSERT INTO meetings(id, title, status, folder_path)
             VALUES ('m-pruned', 'Pruned Call', 'stopped', ?),
                    ('m-kept', 'Kept Call', 'stopped', ?),
                    ('m-replaced', 'Replaced Call', 'stopped', ?)",
        )
        .bind(&folder)
        .bind(&folder)
        .bind(&folder)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::raw_sql(
            "INSERT INTO transcripts(id, meeting_id, source, speaker, transcript, audio_start_time, audio_end_time) VALUES
                ('tp1', 'm-pruned', 'final', 'Speaker 1', 'Hello everyone we are reviewing the full project schedule and milestones today.', 0.0, 15.0);
             INSERT INTO speaker_names(meeting_id, source, label, name, evidence, manual) VALUES
                ('m-pruned', 'final', 'Speaker 1', 'Removed Person', 'Manual rename', 1);",
        )
        .execute(&pool)
        .await
        .unwrap();

        let force_full_resp = serde_json::json!({
            "namespace": "team-alpha",
            "server_time": "2026-12-16T11:00:00Z",
            "snapshot_revision": 20,
            "cursor_revision": 20,
            "has_more": false,
            "speaker_count": 2,
            "sample_count": 2,
            "speakers": [
                {
                    "id": "spk_kept",
                    "namespace": "team-alpha",
                    "display_name": "Kept Person",
                    "aliases": [],
                    "email": null,
                    "company": null,
                    "phone": null,
                    "contact_ref": null,
                    "notes": null,
                    "revision": 18,
                    "sample_count": 1,
                    "speech_seconds": 20.0,
                    "created_at": "2026-12-16T00:00:00Z",
                    "updated_at": "2026-12-16T10:00:00Z",
                    "deleted_at": null
                },
                {
                    "id": "spk_rep",
                    "namespace": "team-alpha",
                    "display_name": "Replaced Person",
                    "aliases": [],
                    "email": null,
                    "company": null,
                    "phone": null,
                    "contact_ref": null,
                    "notes": null,
                    "revision": 20,
                    "sample_count": 1,
                    "speech_seconds": 20.0,
                    "created_at": "2026-12-16T00:00:00Z",
                    "updated_at": "2026-12-16T10:30:00Z",
                    "deleted_at": null
                }
            ],
            "samples": [
                {
                    "id": "vps_kept",
                    "speaker_id": "spk_kept",
                    "speaker_name": "Kept Person",
                    "namespace": "team-alpha",
                    "model": VOICEPRINT_MODEL,
                    "source_id": "m-kept",
                    "source_kind": "meetily-final",
                    "speaker_label": "Speaker 1",
                    "speech_seconds": 20.0,
                    "embedding": unit_axis(0),
                    "revision": 18,
                    "created_at": "2026-12-16T00:00:00Z",
                    "updated_at": "2026-12-16T10:00:00Z",
                    "deleted_at": null
                },
                {
                    "id": "vps_rep_new",
                    "speaker_id": "spk_rep",
                    "speaker_name": "Replaced Person",
                    "namespace": "team-alpha",
                    "model": VOICEPRINT_MODEL,
                    "source_id": "m-replaced",
                    "source_kind": "meetily-final",
                    "speaker_label": "Speaker 1",
                    "speech_seconds": 20.0,
                    "embedding": unit_axis(6),
                    "revision": 20,
                    "created_at": "2026-12-16T00:00:00Z",
                    "updated_at": "2026-12-16T10:30:00Z",
                    "deleted_at": null
                }
            ]
        })
        .to_string();

        let (base_url, handle) =
            spawn_sequence_http_server(vec![("200 OK", force_full_resp)]).await;
        let client = peacockery_voice::VoiceClient::new(peacockery_voice::ClientConfig::new(
            base_url,
            "pv_lab_testkey0123456789",
        ))
        .unwrap();
        let owner_scope = owner_scope_for_client(&client);

        // Seed previously synced local & cloud rows for m-pruned (remotely deleted), m-kept, and m-replaced (old sample id).
        for (mid, spk_id, name, smp_id, axis) in [
            (
                "m-pruned",
                "spk_pruned",
                "Removed Person",
                "vps_pruned",
                1usize,
            ),
            ("m-kept", "spk_kept", "Kept Person", "vps_kept", 0usize),
            (
                "m-replaced",
                "spk_rep",
                "Replaced Person",
                "vps_rep_old",
                5usize,
            ),
        ] {
            let emb = serde_json::to_string(&unit_axis(axis)).unwrap();
            sqlx::query(
                "INSERT INTO cloud_voiceprint_speakers
                    (owner_scope, id, namespace, display_name, aliases_json, sample_count, speech_seconds, cloud_revision, updated_at)
                 VALUES (?, ?, 'team-alpha', ?, '[]', 1, 20.0, 5, '2026-12-16T00:00:00Z')",
            )
            .bind(&owner_scope)
            .bind(spk_id)
            .bind(name)
            .execute(&pool)
            .await
            .unwrap();
            sqlx::query(
                "INSERT INTO cloud_voiceprint_samples
                    (owner_scope, id, speaker_id, namespace, model, source_id, source_kind, speaker_label, speech_seconds, embedding_json, cloud_revision, updated_at)
                 VALUES (?, ?, ?, 'team-alpha', ?, ?, 'meetily-final', 'Speaker 1', 20.0, ?, 5, '2026-12-16T00:00:00Z')",
            )
            .bind(&owner_scope)
            .bind(smp_id)
            .bind(spk_id)
            .bind(VOICEPRINT_MODEL)
            .bind(mid)
            .bind(&emb)
            .execute(&pool)
            .await
            .unwrap();
            sqlx::query(
                "INSERT INTO voiceprint_samples
                    (owner_scope, namespace, meeting_id, source, speaker_label, speaker_name, model, embedding_json, speech_seconds, updated_at, sync_state, cloud_sample_id, cloud_revision)
                 VALUES (?, 'team-alpha', ?, 'final', 'Speaker 1', ?, ?, ?, 20.0, '2026-12-16T00:00:00Z', 'synced', ?, 5)",
            )
            .bind(&owner_scope)
            .bind(mid)
            .bind(name)
            .bind(VOICEPRINT_MODEL)
            .bind(&emb)
            .bind(smp_id)
            .execute(&pool)
            .await
            .unwrap();
        }

        // force_full sync prunes vps_pruned and records voiceprint_deleted_slots for m-pruned (not m-replaced!).
        sync_cloud_voiceprints(&pool, &client, "team-alpha", None, true)
            .await
            .unwrap();

        let pruned_local_count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM voiceprint_samples
             WHERE owner_scope = ? AND namespace = 'team-alpha' AND meeting_id = 'm-pruned'",
        )
        .bind(&owner_scope)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(pruned_local_count, 0);

        let deleted_slots: Vec<String> = sqlx::query_scalar(
            "SELECT source_id FROM voiceprint_deleted_slots
             WHERE owner_scope = ? AND namespace = 'team-alpha'
             ORDER BY source_id ASC",
        )
        .bind(&owner_scope)
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(deleted_slots, vec!["m-pruned"]);

        // Subsequent startup backfill MUST NOT resurrect m-pruned!
        let resurrected = run_backfill_once(&pool, &client, None, Some("team-alpha"))
            .await
            .unwrap();
        assert_eq!(resurrected, 0);

        let requests = handle.await.unwrap();
        assert_eq!(requests.len(), 1);
    }

    #[tokio::test]
    async fn multi_page_walk_without_snapshot_revision_and_namespace_mismatch_fail_closed() {
        let pool = crate::database::test_pool().await;

        let make_speaker = |ns: &str, id: &str, name: &str, rev: u64| {
            serde_json::json!({
                "id": id,
                "namespace": ns,
                "display_name": name,
                "aliases": [],
                "email": null,
                "company": null,
                "phone": null,
                "contact_ref": null,
                "notes": null,
                "revision": rev,
                "sample_count": 1,
                "speech_seconds": 20.0,
                "created_at": "2026-12-16T00:00:00Z",
                "updated_at": "2026-12-16T12:00:00Z",
                "deleted_at": null
            })
        };

        // 1. Page 0 with has_more=true and snapshot_revision=None must fail closed immediately.
        let missing_snap_p0 = serde_json::json!({
            "namespace": "team-alpha",
            "server_time": "2026-12-16T12:00:00Z",
            "cursor_revision": 6,
            "has_more": true,
            "next_page_token": "tok_no_snap.sig",
            "speaker_count": 1,
            "sample_count": 0,
            "speakers": [make_speaker("team-alpha", "spk_bad_p0", "Bad P0", 6)],
            "samples": []
        })
        .to_string();

        // 2. Page 0 has snapshot_revision=8, Page 1 omits snapshot_revision (None) -> must fail closed.
        let p0_ok = serde_json::json!({
            "namespace": "team-alpha",
            "server_time": "2026-12-16T12:01:00Z",
            "snapshot_revision": 8,
            "cursor_revision": 5,
            "has_more": true,
            "next_page_token": "tok_p1_missing_snap.sig",
            "speaker_count": 1,
            "sample_count": 0,
            "speakers": [make_speaker("team-alpha", "spk_bad_p1", "Bad P1", 7)],
            "samples": []
        })
        .to_string();
        let p1_missing_snap = serde_json::json!({
            "namespace": "team-alpha",
            "server_time": "2026-12-16T12:01:01Z",
            "cursor_revision": 8,
            "has_more": false,
            "speaker_count": 0,
            "sample_count": 0,
            "speakers": [],
            "samples": []
        })
        .to_string();

        // 3. Mismatched gallery.namespace during force_full must fail closed without touching either namespace.
        let wrong_ns_gallery = serde_json::json!({
            "namespace": "team-beta",
            "server_time": "2026-12-16T12:02:00Z",
            "snapshot_revision": 9,
            "cursor_revision": 9,
            "has_more": false,
            "speaker_count": 1,
            "sample_count": 0,
            "speakers": [make_speaker("team-beta", "spk_beta_injected", "Beta Injected", 9)],
            "samples": []
        })
        .to_string();

        // 4. Matching gallery.namespace with a speaker carrying a different namespace must also fail closed.
        let wrong_item_ns = serde_json::json!({
            "namespace": "team-alpha",
            "server_time": "2026-12-16T12:03:00Z",
            "snapshot_revision": 9,
            "cursor_revision": 9,
            "has_more": false,
            "speaker_count": 1,
            "sample_count": 0,
            "speakers": [make_speaker("team-beta", "spk_cross_ns", "Cross Namespace", 9)],
            "samples": []
        })
        .to_string();

        let (base_url, handle) = spawn_sequence_http_server(vec![
            ("200 OK", missing_snap_p0),
            ("200 OK", p0_ok),
            ("200 OK", p1_missing_snap),
            ("200 OK", wrong_ns_gallery),
            ("200 OK", wrong_item_ns),
        ])
        .await;
        let client = peacockery_voice::VoiceClient::new(peacockery_voice::ClientConfig::new(
            base_url,
            "pv_lab_testkey0123456789",
        ))
        .unwrap();
        let owner_scope = owner_scope_for_client(&client);

        // Seed existing speakers in team-alpha and team-beta plus cursor=5 on team-alpha.
        sqlx::query(
            "INSERT INTO voiceprint_sync_state(owner_scope, namespace, cursor_revision, cursor, last_synced_at)
             VALUES (?, 'team-alpha', 5, '2026-12-16T11:00:00Z', '2026-12-16T11:00:00Z')",
        )
        .bind(&owner_scope)
        .execute(&pool)
        .await
        .unwrap();
        for (ns, id, name) in [
            ("team-alpha", "spk_alpha_keep", "Alpha Keep"),
            ("team-beta", "spk_beta_keep", "Beta Keep"),
        ] {
            sqlx::query(
                "INSERT INTO cloud_voiceprint_speakers
                    (owner_scope, id, namespace, display_name, aliases_json, sample_count, speech_seconds, cloud_revision, updated_at)
                 VALUES (?, ?, ?, ?, '[]', 1, 20.0, 5, '2026-12-16T11:00:00Z')",
            )
            .bind(&owner_scope)
            .bind(id)
            .bind(ns)
            .bind(name)
            .execute(&pool)
            .await
            .unwrap();
        }

        let err1 = sync_cloud_voiceprints(&pool, &client, "team-alpha", None, false)
            .await
            .unwrap_err();
        assert!(err1.contains("requires snapshot_revision"));

        let err2 = sync_cloud_voiceprints(&pool, &client, "team-alpha", None, false)
            .await
            .unwrap_err();
        assert!(err2.contains("requires snapshot_revision"));

        let err3 = sync_cloud_voiceprints(&pool, &client, "team-alpha", None, true)
            .await
            .unwrap_err();
        assert!(err3.contains("namespace mismatch"));

        let err4 = sync_cloud_voiceprints(&pool, &client, "team-alpha", None, true)
            .await
            .unwrap_err();
        assert!(err4.contains("namespace did not match"));

        // Zero SQLite mutation across all 4 fail-closed errors: both namespaces & cursor stay intact!
        let remaining: Vec<(String, String)> = sqlx::query_as(
            "SELECT namespace, id FROM cloud_voiceprint_speakers
             WHERE owner_scope = ?
             ORDER BY namespace ASC, id ASC",
        )
        .bind(&owner_scope)
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(
            remaining,
            vec![
                ("team-alpha".into(), "spk_alpha_keep".into()),
                ("team-beta".into(), "spk_beta_keep".into()),
            ]
        );

        let cursor_after: i64 = sqlx::query_scalar(
            "SELECT cursor_revision FROM voiceprint_sync_state
             WHERE owner_scope = ? AND namespace = 'team-alpha'",
        )
        .bind(&owner_scope)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(cursor_after, 5);

        let requests = handle.await.unwrap();
        assert_eq!(requests.len(), 5);
    }

    #[tokio::test]
    async fn alpha_tombstones_and_full_sync_never_delete_beta_rows_sharing_ids() {
        let pool = crate::database::test_pool().await;
        let owner_scope = derive_owner_scope("http://127.0.0.1", "pv_test_ns_tombstone");

        // Seed beta speaker and sample carrying shared IDs.
        let mut tx = pool.begin().await.unwrap();
        let beta_speaker = CloudSpeaker {
            id: "spk_shared".into(),
            namespace: "team-beta".into(),
            display_name: "Beta Protected".into(),
            aliases: vec![],
            email: None,
            company: None,
            phone: None,
            contact_ref: None,
            notes: None,
            revision: 5,
            sample_count: 1,
            speech_seconds: 12.0,
            created_at: "2026-12-16T08:00:00Z".into(),
            updated_at: "2026-12-16T08:00:00Z".into(),
            deleted_at: None,
        };
        let beta_sample = CloudSample {
            id: "vps_shared".into(),
            speaker_id: "spk_shared".into(),
            speaker_name: "Beta Protected".into(),
            namespace: "team-beta".into(),
            model: VOICEPRINT_MODEL.into(),
            source_id: "mtg_beta_1".into(),
            source_kind: "meetily-final".into(),
            speaker_label: "Speaker 1".into(),
            speech_seconds: 12.0,
            embedding: Some(unit_axis(0)),
            revision: 5,
            created_at: "2026-12-16T08:00:00Z".into(),
            updated_at: "2026-12-16T08:00:00Z".into(),
            deleted_at: None,
        };
        apply_cloud_delta_in_tx(
            &mut tx,
            &owner_scope,
            "team-beta",
            &[beta_speaker],
            &[beta_sample],
            true,
            Some(5),
            Some("2026-12-16T08:00:00Z"),
            Some("2026-12-16T08:00:00Z"),
        )
        .await
        .unwrap();

        // Apply alpha tombstones for the exact same IDs (`spk_shared`, `vps_shared`) at a higher revision.
        let alpha_tomb_speaker = CloudSpeaker {
            id: "spk_shared".into(),
            namespace: "team-alpha".into(),
            display_name: "Alpha Tombstone".into(),
            aliases: vec![],
            email: None,
            company: None,
            phone: None,
            contact_ref: None,
            notes: None,
            revision: 10,
            sample_count: 0,
            speech_seconds: 0.0,
            created_at: "2026-12-16T08:00:00Z".into(),
            updated_at: "2026-12-16T08:01:00Z".into(),
            deleted_at: Some("2026-12-16T08:01:00Z".into()),
        };
        let alpha_tomb_sample = CloudSample {
            id: "vps_shared".into(),
            speaker_id: "spk_shared".into(),
            speaker_name: "Alpha Tombstone".into(),
            namespace: "team-alpha".into(),
            model: VOICEPRINT_MODEL.into(),
            source_id: "mtg_alpha_1".into(),
            source_kind: "meetily-final".into(),
            speaker_label: "Speaker 1".into(),
            speech_seconds: 12.0,
            embedding: None,
            revision: 10,
            created_at: "2026-12-16T08:00:00Z".into(),
            updated_at: "2026-12-16T08:01:00Z".into(),
            deleted_at: Some("2026-12-16T08:01:00Z".into()),
        };
        apply_cloud_delta_in_tx(
            &mut tx,
            &owner_scope,
            "team-alpha",
            &[alpha_tomb_speaker],
            &[alpha_tomb_sample],
            false,
            Some(10),
            Some("2026-12-16T08:01:00Z"),
            Some("2026-12-16T08:01:00Z"),
        )
        .await
        .unwrap();

        // Also insert live alpha records reusing the exact same IDs (`spk_shared`, `vps_shared`)
        // at a higher revision, followed by an empty full-sync prune on team-alpha.
        let alpha_live_speaker = CloudSpeaker {
            id: "spk_shared".into(),
            namespace: "team-alpha".into(),
            display_name: "Alpha Live Reuse".into(),
            aliases: vec![],
            email: None,
            company: None,
            phone: None,
            contact_ref: None,
            notes: None,
            revision: 12,
            sample_count: 1,
            speech_seconds: 15.0,
            created_at: "2026-12-16T08:01:30Z".into(),
            updated_at: "2026-12-16T08:01:30Z".into(),
            deleted_at: None,
        };
        let alpha_live_sample = CloudSample {
            id: "vps_shared".into(),
            speaker_id: "spk_shared".into(),
            speaker_name: "Alpha Live Reuse".into(),
            namespace: "team-alpha".into(),
            model: VOICEPRINT_MODEL.into(),
            source_id: "mtg_alpha_live".into(),
            source_kind: "meetily-final".into(),
            speaker_label: "Speaker 1".into(),
            speech_seconds: 15.0,
            embedding: Some(unit_axis(1)),
            revision: 12,
            created_at: "2026-12-16T08:01:30Z".into(),
            updated_at: "2026-12-16T08:01:30Z".into(),
            deleted_at: None,
        };
        apply_cloud_delta_in_tx(
            &mut tx,
            &owner_scope,
            "team-alpha",
            &[alpha_live_speaker],
            &[alpha_live_sample],
            false,
            Some(12),
            Some("2026-12-16T08:01:30Z"),
            Some("2026-12-16T08:01:30Z"),
        )
        .await
        .unwrap();

        // Both alpha and beta records coexist independently before pruning.
        let alpha_before_prune: Vec<String> = sqlx::query_scalar(
            "SELECT id FROM cloud_voiceprint_samples WHERE owner_scope = ? AND namespace = 'team-alpha'",
        )
        .bind(&owner_scope)
        .fetch_all(&mut *tx)
        .await
        .unwrap();
        assert_eq!(alpha_before_prune, vec!["vps_shared".to_string()]);

        // Also run empty full-sync pruning on team-alpha.
        prune_unseen_full_sync_rows_in_tx(
            &mut tx,
            &owner_scope,
            "team-alpha",
            &HashSet::new(),
            &HashSet::new(),
            &HashSet::new(),
            "2026-12-16T08:02:00Z",
        )
        .await
        .unwrap();
        tx.commit().await.unwrap();

        // Alpha rows were pruned, while beta speaker & sample MUST survive completely untouched!
        let alpha_after_prune: Vec<String> = sqlx::query_scalar(
            "SELECT id FROM cloud_voiceprint_samples WHERE owner_scope = ? AND namespace = 'team-alpha'",
        )
        .bind(&owner_scope)
        .fetch_all(&pool)
        .await
        .unwrap();
        assert!(alpha_after_prune.is_empty());

        let beta_speakers: Vec<(String, String)> = sqlx::query_as(
            "SELECT id, display_name FROM cloud_voiceprint_speakers WHERE owner_scope = ? AND namespace = 'team-beta'",
        )
        .bind(&owner_scope)
        .fetch_all(&pool)
        .await
        .unwrap();
        let beta_samples: Vec<(String, String)> = sqlx::query_as(
            "SELECT id, source_id FROM cloud_voiceprint_samples WHERE owner_scope = ? AND namespace = 'team-beta'",
        )
        .bind(&owner_scope)
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(
            beta_speakers,
            vec![("spk_shared".to_string(), "Beta Protected".to_string())]
        );
        assert_eq!(
            beta_samples,
            vec![("vps_shared".to_string(), "mtg_beta_1".to_string())]
        );
    }
}
