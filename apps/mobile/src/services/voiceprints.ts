import {
  AUTO_MIN_MARGIN,
  AUTO_THRESHOLD,
  buildSpeakerGallery,
  canonicalPersonName,
  isGenericSpeakerLabel,
  isUsableSpeechTurn,
  liveProbeTier,
  MAX_ENROLL_SPEECH_S,
  MAX_IDENTIFY_SPEECH_S,
  MIN_IDENTIFY_SPEECH_S,
  parseSyncedVoiceprintsFile,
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

import { packSpeakerSegmentsWavBase64 } from "../../modules/pcm-recorder";
import { getLocalDevSeed } from "../config/local-seed";
import {
  getSetting,
  listVoiceprintSummaries,
  loadAllVoiceprints,
  renameSpeakerInMeeting,
  setSetting,
  type TranscriptRow,
  upsertLocalVoiceprint,
  upsertSeededVoiceprints,
} from "../db/database";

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

export interface IdentifySpeakersResult {
  autoNamed: AutoNamedSpeaker[];
  suggestions: SuggestedSpeakerMatch[];
  probedSpeakers: { speaker: string; tier: 12 | 30 }[];
}

/**
 * Auto-import GMK seeded voiceprints from local-seed.generated.ts on startup
 * when new or not yet imported. Safe & idempotent.
 */
export async function bootstrapSeededVoiceprints(): Promise<{
  imported: number;
  speakerCount: number;
  sampleCount: number;
  updatedAt: string | null;
}> {
  const seed = getLocalDevSeed();
  const vp = seed.voiceprints;
  if (vp && Array.isArray(vp.samples) && vp.samples.length > 0) {
    const marker = `${vp.updated_at ?? ""}:${vp.samples.length}`;
    const lastMarker = await getSetting("voiceprints_seed_marker");
    if (lastMarker !== marker) {
      const imported = await upsertSeededVoiceprints(vp.samples);
      await setSetting("voiceprints_seed_marker", marker);
      if (vp.updated_at) {
        await setSetting("voiceprints_synced_at", vp.updated_at);
      }
      const summary = await listVoiceprintSummaries();
      return {
        imported,
        speakerCount: summary.speakerCount,
        sampleCount: summary.totalSamples,
        updatedAt: vp.updated_at ?? null,
      };
    }
  }

  const summary = await listVoiceprintSummaries();
  const syncedAt = await getSetting("voiceprints_synced_at");
  return {
    imported: 0,
    speakerCount: summary.speakerCount,
    sampleCount: summary.totalSamples,
    updatedAt: syncedAt,
  };
}

/** Manual import of a synced-voiceprints.json file from Settings. */
export async function importVoiceprintsJson(rawJson: string): Promise<{
  imported: number;
  speakerCount: number;
  sampleCount: number;
}> {
  const parsed = parseSyncedVoiceprintsFile(JSON.parse(rawJson));
  const imported = await upsertSeededVoiceprints(parsed.samples);
  if (parsed.updated_at) {
    await setSetting("voiceprints_synced_at", parsed.updated_at);
  }
  const summary = await listVoiceprintSummaries();
  return {
    imported,
    speakerCount: summary.speakerCount,
    sampleCount: summary.totalSamples,
  };
}

export async function buildActiveGallery(
  selfCanonical?: string | null
): Promise<VoiceprintEntry[]> {
  const rows = await loadAllVoiceprints();
  return buildSpeakerGallery(rows, selfCanonical);
}

function collectTurnsBySpeaker(
  rows: readonly Pick<
    TranscriptRow,
    "speaker" | "transcript" | "audio_start_time" | "audio_end_time"
  >[]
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
 * Identify unknown diarized speakers (`Speaker 1`, `Speaker 2`, ...) against
 * the local seeded + enrolled voiceprint gallery via POST /v1/voiceprints/identify.
 * Supports both live periodic probing (12s / 30s tiers) and post-meeting identification.
 */
export async function identifyMeetingSpeakers(params: {
  client: VoiceApiClient;
  meetingId: string;
  audioPath: string;
  rows: readonly Pick<
    TranscriptRow,
    "speaker" | "transcript" | "audio_start_time" | "audio_end_time"
  >[];
  isLiveProbe: boolean;
  alreadyProbedTiers?: Map<string, number>;
  selfCanonical?: string | null;
}): Promise<IdentifySpeakersResult> {
  const {
    client,
    meetingId,
    audioPath,
    rows,
    isLiveProbe,
    alreadyProbedTiers,
    selfCanonical,
  } = params;

  const gallery = await buildActiveGallery(selfCanonical);
  if (gallery.length === 0) {
    return { autoNamed: [], suggestions: [], probedSpeakers: [] };
  }

  const rawTurns = collectTurnsBySpeaker(rows);
  const cleanTurns = removeSpeakerOverlaps(rawTurns);

  // Exclude people already named in this meeting from stealing another slot.
  const usedNames = new Set<string>();
  for (const speaker of Object.keys(rawTurns)) {
    const canon = canonicalPersonName(speaker, selfCanonical);
    if (canon) {
      usedNames.add(canon.toLowerCase());
    }
  }

  const probeSegments: Record<string, VoiceprintSegment[]> = {};
  const probedSpeakers: { speaker: string; tier: 12 | 30 }[] = [];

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

  const availableGallery = gallery.filter(
    (entry) => !usedNames.has(entry.label.toLowerCase())
  );
  if (availableGallery.length === 0) {
    return { autoNamed: [], suggestions: [], probedSpeakers };
  }

  const packed = await packSpeakerSegmentsWavBase64(audioPath, probeSegments);
  if (!packed.wavBase64 || Object.keys(packed.segmentsBySpeaker).length === 0) {
    return { autoNamed: [], suggestions: [], probedSpeakers };
  }

  const response = await client.identifyVoiceprints({
    audio_base64: packed.wavBase64,
    segments_by_speaker: packed.segmentsBySpeaker,
    voiceprints: availableGallery,
    matching: {
      threshold: AUTO_THRESHOLD,
      suggestion_threshold: SUGGEST_THRESHOLD,
      min_margin: AUTO_MIN_MARGIN,
      prior_threshold: PRIOR_THRESHOLD,
      prior_min_margin: PRIOR_MIN_MARGIN,
      exclusive: true,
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
      await renameSpeakerInMeeting(meetingId, spk.speaker, matched);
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

/**
 * Passive voiceprint enrollment when a user renames a speaker chip in either
 * live recording or a past meeting. Extracts a 256-dim WeSpeaker embedding from
 * that speaker's clean segments and persists it in SQLite `voiceprints`.
 */
export async function passivelyEnrollSpeaker(params: {
  client: VoiceApiClient;
  meetingId: string;
  audioPath: string;
  speakerName: string;
  rows: readonly Pick<
    TranscriptRow,
    "speaker" | "transcript" | "audio_start_time" | "audio_end_time"
  >[];
  selfCanonical?: string | null;
}): Promise<{ enrolled: boolean; speechSeconds: number }> {
  const { client, meetingId, audioPath, speakerName, rows, selfCanonical } =
    params;

  const canonical = canonicalPersonName(speakerName, selfCanonical);
  if (!canonical) {
    return { enrolled: false, speechSeconds: 0 };
  }

  const rawTurns = collectTurnsBySpeaker(rows);
  const cleanTurns = removeSpeakerOverlaps(rawTurns);
  const speakerSegs = cleanTurns[speakerName] ?? cleanTurns[canonical];
  if (!speakerSegs || speakerSegs.length === 0) {
    return { enrolled: false, speechSeconds: 0 };
  }

  const cleanTotal = totalIntervalSeconds(speakerSegs);
  // Require at least 4s of clean non-overlapping speech for a reliable voiceprint.
  if (cleanTotal < 4.0) {
    return { enrolled: false, speechSeconds: cleanTotal };
  }

  const strided = selectStridedSegments(speakerSegs, MAX_ENROLL_SPEECH_S);
  const packed = await packSpeakerSegmentsWavBase64(audioPath, {
    [canonical]: strided,
  });
  const remappedSegs = packed.segmentsBySpeaker[canonical];
  if (!packed.wavBase64 || !remappedSegs || remappedSegs.length === 0) {
    return { enrolled: false, speechSeconds: 0 };
  }

  const created = await client.createVoiceprint({
    audio_base64: packed.wavBase64,
    segments: remappedSegs,
    max_speech_seconds: MAX_ENROLL_SPEECH_S,
  });

  await upsertLocalVoiceprint({
    speakerName: canonical,
    sourceId: meetingId,
    sourceKind: "mobile_meeting",
    speakerLabel: canonical,
    embedding: created.voiceprint,
    speechSeconds: created.speech_seconds,
  });

  return { enrolled: true, speechSeconds: created.speech_seconds };
}
