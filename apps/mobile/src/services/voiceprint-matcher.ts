import {
  AUTO_MIN_MARGIN,
  AUTO_THRESHOLD,
  canonicalPersonName,
  isGenericSpeakerLabel,
  isUsableSpeechTurn,
  liveProbeTier,
  MAX_IDENTIFY_SPEECH_S,
  MIN_IDENTIFY_SPEECH_S,
  PRIOR_MIN_MARGIN,
  PRIOR_THRESHOLD,
  removeSpeakerOverlaps,
  selectStridedSegments,
  SUGGEST_THRESHOLD,
  totalIntervalSeconds,
  type VoiceApiClient,
  type VoiceprintEntry,
  type VoiceprintSegment,
} from "@peacockery-meetily/shared";

export interface SpeechTurnLike {
  speaker: string | null;
  transcript: string;
  audio_start_time: number;
  audio_end_time: number;
}

export interface AutoNamedSpeaker {
  speaker: string;
  matchedName: string;
  score: number;
  margin: number;
}

export interface SuggestedSpeakerMatch {
  speaker: string;
  candidateName: string;
  score: number;
  margin: number;
}

export type LiveProbeTier = 6 | 14 | 30;

export interface IdentifySpeakersResult {
  autoNamed: AutoNamedSpeaker[];
  suggestions: SuggestedSpeakerMatch[];
  probedSpeakers: { speaker: string; tier: LiveProbeTier }[];
}

export interface PackedAudioPayload {
  wavBase64: string;
  segmentsBySpeaker: Record<string, VoiceprintSegment[]>;
  totalSeconds: number;
}

export function collectTurnsBySpeaker(
  rows: readonly SpeechTurnLike[]
): Record<string, VoiceprintSegment[]> {
  const map: Record<string, VoiceprintSegment[]> = {};
  for (const row of rows) {
    const label = row.speaker?.trim();
    if (!label) continue;
    const dur = row.audio_end_time - row.audio_start_time;
    if (!isUsableSpeechTurn(row.transcript, dur)) continue;
    if (!map[label]) {
      map[label] = [];
    }
    map[label].push({
      start: Math.max(0, row.audio_start_time),
      end: Math.max(row.audio_start_time, row.audio_end_time),
    });
  }
  return map;
}

/**
 * Pure core for live and post-meeting speaker voiceprint identification.
 * Always keeps the full gallery (never strips already-named speakers) and passes
 * `exclusive: false` + `prior_labels` so diarizer speaker splits (e.g., Speaker 1
 * and Speaker 2 for the same person) both resolve cleanly to the same person.
 */
export async function identifyMeetingSpeakersCore(params: {
  client: VoiceApiClient;
  gallery: readonly VoiceprintEntry[];
  rows: readonly SpeechTurnLike[];
  isLiveProbe: boolean;
  alreadyProbedTiers?: Map<string, number>;
  selfCanonical?: string | null;
  packSegments: (
    segmentsBySpeaker: Record<string, VoiceprintSegment[]>
  ) => Promise<PackedAudioPayload>;
  onAutoNamed?: (speaker: string, matchedName: string) => Promise<void>;
}): Promise<IdentifySpeakersResult> {
  const {
    client,
    gallery,
    rows,
    isLiveProbe,
    alreadyProbedTiers,
    selfCanonical,
    packSegments,
    onAutoNamed,
  } = params;

  if (gallery.length === 0) {
    return { autoNamed: [], suggestions: [], probedSpeakers: [] };
  }

  const rawTurns = collectTurnsBySpeaker(rows);
  const cleanTurns = removeSpeakerOverlaps(rawTurns);

  // Collect canonical display names already present in this meeting as priors
  // without removing them from the gallery, so diarizer splits can still match them.
  const priorByKey = new Map<string, string>();
  for (const row of rows) {
    const rawSpeaker = row.speaker?.trim();
    if (!rawSpeaker) continue;
    const canon = canonicalPersonName(rawSpeaker, selfCanonical);
    if (canon) {
      const key = canon.toLowerCase();
      if (!priorByKey.has(key)) {
        priorByKey.set(key, canon);
      }
    }
  }
  const priorLabels = [...priorByKey.values()];

  const probeSegments: Record<string, VoiceprintSegment[]> = {};
  const probedSpeakers: { speaker: string; tier: LiveProbeTier }[] = [];

  for (const [label, segs] of Object.entries(cleanTurns)) {
    if (!isGenericSpeakerLabel(label)) {
      continue;
    }
    const secs = totalIntervalSeconds(segs);
    if (isLiveProbe) {
      const prevTier = alreadyProbedTiers?.get(label) ?? 0;
      const tier = liveProbeTier(secs, prevTier);
      if (tier === 0) continue;
      probedSpeakers.push({ speaker: label, tier });
    } else if (secs < MIN_IDENTIFY_SPEECH_S) {
      continue;
    }

    probeSegments[label] = selectStridedSegments(segs, MAX_IDENTIFY_SPEECH_S);
  }

  if (Object.keys(probeSegments).length === 0) {
    return { autoNamed: [], suggestions: [], probedSpeakers: [] };
  }

  const packed = await packSegments(probeSegments);
  if (!packed.wavBase64 || Object.keys(packed.segmentsBySpeaker).length === 0) {
    return { autoNamed: [], suggestions: [], probedSpeakers };
  }

  const response = await client.identifyVoiceprints({
    audio_base64: packed.wavBase64,
    segments_by_speaker: packed.segmentsBySpeaker,
    voiceprints: [...gallery],
    matching: {
      threshold: AUTO_THRESHOLD,
      suggestion_threshold: SUGGEST_THRESHOLD,
      min_margin: AUTO_MIN_MARGIN,
      prior_labels: priorLabels,
      prior_threshold: PRIOR_THRESHOLD,
      prior_min_margin: PRIOR_MIN_MARGIN,
      exclusive: false,
    },
    max_speech_seconds: MAX_IDENTIFY_SPEECH_S,
    include_embeddings: false,
    remove_speaker_overlaps: false,
  });

  const autoNamed: AutoNamedSpeaker[] = [];
  const suggestions: SuggestedSpeakerMatch[] = [];

  for (const spk of response.speakers) {
    const matched = spk.matched_label?.trim();
    if (!matched) continue;
    const score = spk.score ?? 0;
    const margin = spk.margin ?? 0;

    if (spk.tier === "auto") {
      if (onAutoNamed) {
        await onAutoNamed(spk.speaker, matched);
      }
      autoNamed.push({
        speaker: spk.speaker,
        matchedName: matched,
        score,
        margin,
      });
    } else if (spk.tier === "suggest") {
      suggestions.push({
        speaker: spk.speaker,
        candidateName: matched,
        score,
        margin,
      });
    }
  }

  return { autoNamed, suggestions, probedSpeakers };
}
