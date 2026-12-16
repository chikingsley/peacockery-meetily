/**
 * Open-set speaker voiceprint policy, synced gallery schema, clean segment
 * selection, and pure-TS L2-normalized cosine matching (matching desktop
 * `frontend/src-tauri/src/voiceprints.rs`).
 */

export const VOICEPRINT_MODEL = "wespeaker-samresnet100-vb2";
export const VOICEPRINT_EMBEDDING_DIM = 256;
export const DEFAULT_VOICEPRINT_NAMESPACE = "default";
export const VOICEPRINT_NAMESPACE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/iu;

export function isValidVoiceprintNamespace(value: string): boolean {
  return VOICEPRINT_NAMESPACE_PATTERN.test(value.trim());
}

// Benchmark-calibrated open-set decision policy on real calls (0% FAR).
export const AUTO_THRESHOLD = 0.56;
export const SUGGEST_THRESHOLD = 0.46;
export const AUTO_MIN_MARGIN = 0.06;
export const PRIOR_THRESHOLD = 0.50;
export const PRIOR_MIN_MARGIN = 0.08;

export const MIN_LIVE_PROBE_SPEECH_S = 6;
export const LIVE_MID_PROBE_SPEECH_S = 14;
export const LIVE_REPROBE_SPEECH_S = 30;
export const MIN_IDENTIFY_SPEECH_S = 3;
export const MIN_ENROLL_SPEECH_S = 12;
export const MAX_IDENTIFY_SPEECH_S = 40;
export const MAX_ENROLL_SPEECH_S = 60;

export const STRIDE_CHUNK_S = 4.0;
export const OVERLAP_PAD_S = 0.15;
export const MERGE_GAP_S = 0.2;
export const MIN_CLEAN_SEG_S = 1.0;

export interface VoiceprintSegment {
  start: number;
  end: number;
}

export interface VoiceprintEntry {
  id?: string;
  label: string;
  voiceprint: number[];
}

export interface SyncedVoiceprintSample {
  source_id: string;
  source_kind: string;
  speaker_label: string;
  speaker_name: string;
  speech_seconds: number;
  updated_at?: string | null;
  embedding: number[];
}

export interface SyncedVoiceprintsFile {
  namespace?: string | null;
  model: string;
  updated_at?: string | null;
  speaker_count: number;
  sample_count: number;
  samples: SyncedVoiceprintSample[];
}

export interface StoredVoiceprintRow {
  speaker_name: string;
  model?: string;
  source_id: string;
  source_kind: string;
  speaker_label?: string;
  embedding: number[];
  speech_seconds: number;
  is_seeded: boolean;
  cloud_sample_id?: string | null;
  speaker_id?: string | null;
  namespace?: string;
  owner_scope?: string;
  pending_upload?: boolean;
  sync_origin?: string;
  cloud_revision?: number;
}

export interface CanonicalPersonOptions {
  selfCanonical?: string | null;
  selfAliases?: readonly string[];
}

export interface LocalMatchingOptions {
  threshold?: number;
  suggestionThreshold?: number;
  minMargin?: number;
  priorLabels?: readonly string[];
  priorThreshold?: number;
  priorMinMargin?: number;
  exclusive?: boolean;
}

export interface LocalCandidateScore {
  id?: string;
  label: string;
  score: number;
}

export type MatchTier = "auto" | "suggest" | "none";

export interface LocalVoiceprintMatch {
  speaker: string;
  matchedLabel: string | null;
  matchedId: string | null;
  score: number | null;
  margin: number | null;
  tier: MatchTier;
  candidates: LocalCandidateScore[];
}

const COLLAPSE_WHITESPACE_RE = /\s+/gu;
const BRACKET_TAG_RE = /\[[^\]]*\]/gu;
const SPEECH_TOKEN_RE =
  /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]|[^\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af\W_]+(?:['’][^\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af\W_]+)*/gu;

const GENERIC_LABELS = new Set([
  "",
  "Me",
  "Them",
  "Local speaker",
  "Automated operator",
]);

const GENERIC_PREFIXES = ["Speaker ", "Them ", "Local speaker "];

export function countSpeechTokens(text: string): number {
  const stripped = text.replace(BRACKET_TAG_RE, " ");
  return stripped.match(SPEECH_TOKEN_RE)?.length ?? 0;
}

export function isUsableSpeechTurn(text: string, durationS: number): boolean {
  if (!Number.isFinite(durationS) || durationS <= 0) {
    return false;
  }
  const tokens = countSpeechTokens(text);
  if (tokens === 0) {
    return false;
  }
  return !(durationS > 6.0 && tokens / durationS < 0.4);
}

export function isGenericSpeakerLabel(label: string): boolean {
  const trimmed = label.trim();
  if (GENERIC_LABELS.has(trimmed)) {
    return true;
  }
  return GENERIC_PREFIXES.some((prefix) => {
    if (!trimmed.startsWith(prefix)) {
      return false;
    }
    const suffix = trimmed.slice(prefix.length);
    return /^\d+$/.test(suffix);
  });
}

export function canonicalPersonName(
  raw: string,
  selfCanonicalOrOptions?: string | null | CanonicalPersonOptions
): string | null {
  const cleaned = raw.trim().replace(COLLAPSE_WHITESPACE_RE, " ");
  if (!cleaned || isGenericSpeakerLabel(cleaned)) {
    return null;
  }
  const lowered = cleaned.toLowerCase();
  if (
    lowered.includes("voicemail") ||
    lowered.includes("windows narrator") ||
    lowered.includes("automated operator")
  ) {
    return null;
  }

  const selfCanonical =
    typeof selfCanonicalOrOptions === "string" ||
    selfCanonicalOrOptions === null ||
    selfCanonicalOrOptions === undefined
      ? selfCanonicalOrOptions
      : selfCanonicalOrOptions.selfCanonical;
  const selfAliases =
    selfCanonicalOrOptions &&
    typeof selfCanonicalOrOptions === "object" &&
    Array.isArray(selfCanonicalOrOptions.selfAliases)
      ? selfCanonicalOrOptions.selfAliases
      : undefined;

  if (selfCanonical && selfCanonical.trim()) {
    const selfName = selfCanonical.trim().replace(COLLAPSE_WHITESPACE_RE, " ");
    const selfLow = selfName.toLowerCase();
    if (selfName && !isGenericSpeakerLabel(selfName)) {
      const selfFirst = selfLow.split(/\s+/u)[0] ?? "";
      const aliasMatched =
        selfAliases?.some(
          (alias) =>
            alias.trim().replace(COLLAPSE_WHITESPACE_RE, " ").toLowerCase() ===
            lowered
        ) ?? false;
      if (
        lowered === selfLow ||
        (selfFirst.length > 0 && lowered === selfFirst) ||
        aliasMatched
      ) {
        return selfName;
      }
    }
  }

  return cleaned;
}

/** Validate and normalize a SyncedVoiceprintsFile payload from JSON. */
export function parseSyncedVoiceprintsFile(raw: unknown): SyncedVoiceprintsFile {
  if (!raw || typeof raw !== "object") {
    throw new Error("Voiceprints file must be a JSON object.");
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.model !== "string" || !obj.model.trim()) {
    throw new Error("Voiceprints file is missing a valid model name.");
  }
  if (!Array.isArray(obj.samples)) {
    throw new Error("Voiceprints file is missing a samples array.");
  }

  const samples: SyncedVoiceprintSample[] = [];
  for (const item of obj.samples) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const s = item as Record<string, unknown>;
    if (
      typeof s.source_id !== "string" ||
      typeof s.speaker_name !== "string" ||
      !Array.isArray(s.embedding) ||
      s.embedding.length === 0
    ) {
      continue;
    }
    const embedding = s.embedding.filter(
      (n): n is number => typeof n === "number" && Number.isFinite(n)
    );
    if (embedding.length !== s.embedding.length) {
      continue;
    }
    samples.push({
      source_id: s.source_id,
      source_kind:
        typeof s.source_kind === "string" && s.source_kind
          ? s.source_kind
          : "synced",
      speaker_label:
        typeof s.speaker_label === "string" && s.speaker_label
          ? s.speaker_label
          : s.speaker_name,
      speaker_name: s.speaker_name.trim(),
      speech_seconds:
        typeof s.speech_seconds === "number" && Number.isFinite(s.speech_seconds)
          ? s.speech_seconds
          : 0,
      updated_at: typeof s.updated_at === "string" ? s.updated_at : null,
      embedding,
    });
  }

  const uniqueSpeakers = new Set(
    samples.map((s) => s.speaker_name.toLowerCase())
  );

  return {
    namespace: typeof obj.namespace === "string" ? obj.namespace : null,
    model: obj.model.trim(),
    updated_at: typeof obj.updated_at === "string" ? obj.updated_at : null,
    speaker_count:
      typeof obj.speaker_count === "number"
        ? obj.speaker_count
        : uniqueSpeakers.size,
    sample_count:
      typeof obj.sample_count === "number" ? obj.sample_count : samples.length,
    samples,
  };
}

// ---------------------------------------------------------------------------
// Clean interval utilities for live & post-meeting voiceprint extraction
// ---------------------------------------------------------------------------

export function mergeIntervals(
  intervals: readonly VoiceprintSegment[],
  mergeGapS = MERGE_GAP_S
): VoiceprintSegment[] {
  const valid = intervals
    .filter(
      (seg) =>
        Number.isFinite(seg.start) &&
        Number.isFinite(seg.end) &&
        seg.end > seg.start
    )
    .map((seg) => ({ start: Math.max(0, seg.start), end: seg.end }))
    .sort((a, b) => a.start - b.start || a.end - b.end);

  if (valid.length === 0) {
    return [];
  }

  const merged: VoiceprintSegment[] = [valid[0]];
  for (let i = 1; i < valid.length; i += 1) {
    const next = valid[i];
    const last = merged[merged.length - 1];
    if (next.start <= last.end + mergeGapS) {
      last.end = Math.max(last.end, next.end);
    } else {
      merged.push(next);
    }
  }
  return merged;
}

export function subtractIntervals(
  base: readonly VoiceprintSegment[],
  blocked: readonly VoiceprintSegment[]
): VoiceprintSegment[] {
  if (base.length === 0 || blocked.length === 0) {
    return base.map((s) => ({ ...s }));
  }

  const out: VoiceprintSegment[] = [];
  let bIdx = 0;

  for (const seg of base) {
    let curStart = seg.start;
    const curEnd = seg.end;
    while (bIdx < blocked.length && blocked[bIdx].end <= curStart) {
      bIdx += 1;
    }
    let j = bIdx;
    while (j < blocked.length && blocked[j].start < curEnd) {
      const b = blocked[j];
      if (b.start > curStart) {
        out.push({ start: curStart, end: Math.min(b.start, curEnd) });
      }
      curStart = Math.max(curStart, b.end);
      if (curStart >= curEnd) {
        break;
      }
      j += 1;
    }
    if (curStart < curEnd) {
      out.push({ start: curStart, end: curEnd });
    }
  }

  return out;
}

export function removeSpeakerOverlaps(
  turnsBySpeaker: Record<string, VoiceprintSegment[]>,
  options?: {
    overlapPadS?: number;
    mergeGapS?: number;
    minCleanSegS?: number;
  }
): Record<string, VoiceprintSegment[]> {
  const pad = options?.overlapPadS ?? OVERLAP_PAD_S;
  const mergeGap = options?.mergeGapS ?? MERGE_GAP_S;
  const minSeg = options?.minCleanSegS ?? MIN_CLEAN_SEG_S;

  const mergedBySpeaker: Record<string, VoiceprintSegment[]> = {};
  for (const [speaker, segs] of Object.entries(turnsBySpeaker)) {
    mergedBySpeaker[speaker] = mergeIntervals(segs, mergeGap);
  }

  const out: Record<string, VoiceprintSegment[]> = {};
  const speakers = Object.keys(mergedBySpeaker);

  for (const speaker of speakers) {
    const othersPadded: VoiceprintSegment[] = [];
    for (const other of speakers) {
      if (other === speaker) {
        continue;
      }
      for (const seg of mergedBySpeaker[other]) {
        othersPadded.push({
          start: Math.max(0, seg.start - pad),
          end: seg.end + pad,
        });
      }
    }
    const blocked = mergeIntervals(othersPadded, 0);
    const clean = subtractIntervals(mergedBySpeaker[speaker], blocked).filter(
      (s) => s.end - s.start >= minSeg
    );
    if (clean.length > 0) {
      out[speaker] = clean;
    }
  }

  return out;
}

export function totalIntervalSeconds(
  intervals: readonly VoiceprintSegment[]
): number {
  let sum = 0;
  for (const seg of intervals) {
    if (Number.isFinite(seg.start) && Number.isFinite(seg.end) && seg.end > seg.start) {
      sum += seg.end - seg.start;
    }
  }
  return sum;
}

/**
 * Select clean speech segments up to `maxSpeechSeconds`, striding uniformly
 * across the recording when a speaker has more audio than the budget.
 */
export function selectStridedSegments(
  segments: readonly VoiceprintSegment[],
  maxSpeechSeconds = MAX_IDENTIFY_SPEECH_S
): VoiceprintSegment[] {
  const clean = mergeIntervals(segments, MERGE_GAP_S);
  const total = totalIntervalSeconds(clean);
  if (total <= maxSpeechSeconds) {
    return clean;
  }

  // Slice into <= STRIDE_CHUNK_S windows, then sample uniformly.
  const chunks: VoiceprintSegment[] = [];
  for (const seg of clean) {
    let cursor = seg.start;
    while (cursor < seg.end) {
      const next = Math.min(seg.end, cursor + STRIDE_CHUNK_S);
      if (next - cursor >= MIN_CLEAN_SEG_S || chunks.length === 0) {
        chunks.push({ start: cursor, end: next });
      }
      cursor = next;
    }
  }

  if (chunks.length === 0) {
    return clean.slice(0, 1);
  }

  const targetCount = Math.max(
    1,
    Math.min(chunks.length, Math.floor(maxSpeechSeconds / STRIDE_CHUNK_S))
  );
  const selected: VoiceprintSegment[] = [];
  let acc = 0;
  for (let i = 0; i < targetCount; i += 1) {
    const idx = Math.min(
      chunks.length - 1,
      Math.floor((i * chunks.length) / targetCount)
    );
    const chunk = chunks[idx];
    const dur = chunk.end - chunk.start;
    if (acc + dur > maxSpeechSeconds && selected.length > 0) {
      break;
    }
    selected.push(chunk);
    acc += dur;
  }

  return mergeIntervals(selected, 0.05);
}

/**
 * Determine which live probe tier a speaker qualifies for (`0`, `6`, `14`, or `30`).
 */
export function liveProbeTier(
  speechSeconds: number,
  alreadyProbedTier: number
): 0 | 6 | 14 | 30 {
  if (speechSeconds < MIN_LIVE_PROBE_SPEECH_S) {
    return 0;
  }
  const candidateTier: 6 | 14 | 30 =
    speechSeconds >= LIVE_REPROBE_SPEECH_S
      ? 30
      : speechSeconds >= LIVE_MID_PROBE_SPEECH_S
        ? 14
        : 6;
  return candidateTier > alreadyProbedTier ? candidateTier : 0;
}

// ---------------------------------------------------------------------------
// Pure-TS L2-normalized cosine matching (on-device gallery matching)
// ---------------------------------------------------------------------------

export function l2Normalize(vec: readonly number[]): number[] {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i += 1) {
    sumSq += vec[i] * vec[i];
  }
  const norm = Math.sqrt(sumSq);
  if (!Number.isFinite(norm) || norm <= 1e-12) {
    return vec.map(() => 0);
  }
  return vec.map((v) => v / norm);
}

export function cosineSimilarity(
  a: readonly number[],
  b: readonly number[]
): number {
  if (a.length === 0 || a.length !== b.length) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (!Number.isFinite(denom) || denom <= 1e-12) {
    return 0;
  }
  return dot / denom;
}

export function averageEmbeddings(
  vectors: readonly (readonly number[])[]
): number[] | null {
  if (vectors.length === 0) {
    return null;
  }
  const dim = vectors[0].length;
  if (dim === 0) {
    return null;
  }
  const sum = new Array<number>(dim).fill(0);
  let count = 0;
  for (const vec of vectors) {
    if (vec.length !== dim) {
      continue;
    }
    const norm = l2Normalize(vec);
    for (let i = 0; i < dim; i += 1) {
      sum[i] += norm[i];
    }
    count += 1;
  }
  if (count === 0) {
    return null;
  }
  return l2Normalize(sum.map((v) => v / count));
}

/**
 * Build one L2-normalized centroid per canonical speaker across distinct sources
 * (averaging per-source first so one meeting cannot dominate, matching desktop
 * `voiceprints.rs`).
 */
export function buildSpeakerGallery(
  rows: readonly StoredVoiceprintRow[],
  selfCanonicalOrOptions?: string | null | CanonicalPersonOptions
): VoiceprintEntry[] {
  const byPerson = new Map<
    string,
    { displayName: string; bySource: Map<string, number[][]> }
  >();

  for (const row of rows) {
    const canonical = canonicalPersonName(
      row.speaker_name,
      selfCanonicalOrOptions
    );
    if (!canonical || row.embedding.length === 0) {
      continue;
    }
    const key = canonical.toLowerCase();
    let person = byPerson.get(key);
    if (!person) {
      person = { displayName: canonical, bySource: new Map() };
      byPerson.set(key, person);
    } else if (!row.is_seeded) {
      // Local explicit speaker naming takes display-casing precedence over seeded entries.
      person.displayName = canonical;
    }

    const sourceKey = `${row.source_kind}:${row.source_id}`;
    let vecs = person.bySource.get(sourceKey);
    if (!vecs) {
      vecs = [];
      person.bySource.set(sourceKey, vecs);
    }
    vecs.push(row.embedding);
  }

  const gallery: VoiceprintEntry[] = [];
  for (const [key, person] of byPerson.entries()) {
    const sourceCentroids: number[][] = [];
    for (const vecs of person.bySource.values()) {
      const c = averageEmbeddings(vecs);
      if (c) {
        sourceCentroids.push(c);
      }
    }
    const personCentroid = averageEmbeddings(sourceCentroids);
    if (personCentroid) {
      gallery.push({
        id: key,
        label: person.displayName,
        voiceprint: personCentroid,
      });
    }
  }

  return gallery.sort((a, b) => a.label.localeCompare(b.label));
}

/**
 * Score one speaker embedding against a gallery using calibrated open-set thresholds.
 */
export function matchEmbeddingLocally(
  speaker: string,
  probeEmbedding: readonly number[],
  gallery: readonly VoiceprintEntry[],
  options?: LocalMatchingOptions
): LocalVoiceprintMatch {
  const threshold = options?.threshold ?? AUTO_THRESHOLD;
  const suggestionThreshold =
    options?.suggestionThreshold ?? SUGGEST_THRESHOLD;
  const minMargin = options?.minMargin ?? AUTO_MIN_MARGIN;
  const priorThreshold = options?.priorThreshold ?? PRIOR_THRESHOLD;
  const priorMinMargin = options?.priorMinMargin ?? PRIOR_MIN_MARGIN;
  const priorSet = new Set(
    (options?.priorLabels ?? []).map((l) => l.trim().toLowerCase())
  );

  if (probeEmbedding.length === 0 || gallery.length === 0) {
    return {
      speaker,
      matchedLabel: null,
      matchedId: null,
      score: null,
      margin: null,
      tier: "none",
      candidates: [],
    };
  }

  const normalizedProbe = l2Normalize(probeEmbedding);
  const candidates: LocalCandidateScore[] = gallery
    .map((entry) => ({
      id: entry.id,
      label: entry.label,
      score: cosineSimilarity(normalizedProbe, entry.voiceprint),
    }))
    .sort((a, b) => b.score - a.score);

  const top = candidates[0];
  const second = candidates[1];
  const margin = second ? top.score - second.score : top.score;
  const isPrior = priorSet.has(top.label.trim().toLowerCase());

  const effAutoThreshold = isPrior ? priorThreshold : threshold;
  const effAutoMargin = isPrior ? priorMinMargin : minMargin;

  let tier: MatchTier = "none";
  if (top.score >= effAutoThreshold && margin >= effAutoMargin) {
    tier = "auto";
  } else if (top.score >= suggestionThreshold) {
    tier = "suggest";
  }

  return {
    speaker,
    matchedLabel: tier === "none" ? null : top.label,
    matchedId: tier === "none" ? null : (top.id ?? null),
    score: top.score,
    margin,
    tier,
    candidates: candidates.slice(0, 5),
  };
}

/**
 * Match multiple speakers against a gallery, optionally enforcing 1:1 exclusive
 * speaker-to-person assignment (highest-scoring matches win conflicts).
 */
export function matchSpeakersLocally(
  probes: readonly { speaker: string; embedding: readonly number[] }[],
  gallery: readonly VoiceprintEntry[],
  options?: LocalMatchingOptions
): LocalVoiceprintMatch[] {
  const exclusive = options?.exclusive ?? true;
  if (!exclusive || probes.length <= 1) {
    return probes.map((p) =>
      matchEmbeddingLocally(p.speaker, p.embedding, gallery, options)
    );
  }

  const remainingGallery = [...gallery];
  const results = new Map<string, LocalVoiceprintMatch>();
  const pending = [...probes];

  while (pending.length > 0) {
    const scored = pending.map((p) => ({
      probe: p,
      match: matchEmbeddingLocally(
        p.speaker,
        p.embedding,
        remainingGallery,
        options
      ),
    }));

    // Prioritize auto matches by highest score, then suggest matches by highest score.
    scored.sort((a, b) => {
      const rank = (t: MatchTier) => (t === "auto" ? 2 : t === "suggest" ? 1 : 0);
      const diff = rank(b.match.tier) - rank(a.match.tier);
      if (diff !== 0) {
        return diff;
      }
      return (b.match.score ?? -1) - (a.match.score ?? -1);
    });

    const best = scored[0];
    if (!best || best.match.tier === "none" || !best.match.matchedLabel) {
      for (const item of scored) {
        results.set(item.probe.speaker, item.match);
      }
      break;
    }

    results.set(best.probe.speaker, best.match);
    const chosenLabel = best.match.matchedLabel.toLowerCase();
    const gIdx = remainingGallery.findIndex(
      (g) => g.label.toLowerCase() === chosenLabel
    );
    if (gIdx !== -1) {
      remainingGallery.splice(gIdx, 1);
    }
    const pIdx = pending.findIndex((p) => p.speaker === best.probe.speaker);
    if (pIdx !== -1) {
      pending.splice(pIdx, 1);
    }
  }

  return probes.map(
    (p) =>
      results.get(p.speaker) ?? {
        speaker: p.speaker,
        matchedLabel: null,
        matchedId: null,
        score: null,
        margin: null,
        tier: "none",
        candidates: [],
      }
  );
}
