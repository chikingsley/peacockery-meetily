import {
  buildSpeakerGallery,
  canonicalPersonName,
  MAX_ENROLL_SPEECH_S,
  parseSyncedVoiceprintsFile,
  removeSpeakerOverlaps,
  selectStridedSegments,
  totalIntervalSeconds,
  type VoiceApiClient,
  type VoiceprintEntry,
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
import {
  collectTurnsBySpeaker,
  identifyMeetingSpeakersCore,
  type AutoNamedSpeaker,
  type IdentifySpeakersResult,
  type LiveProbeTier,
  type SuggestedSpeakerMatch,
} from "./voiceprint-matcher";

export type {
  AutoNamedSpeaker,
  IdentifySpeakersResult,
  LiveProbeTier,
  SuggestedSpeakerMatch,
};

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

/**
 * Identify unknown diarized speakers (`Speaker 1`, `Speaker 2`, ...) against
 * the local seeded + enrolled voiceprint gallery via POST /v1/voiceprints/identify.
 * Supports both live periodic probing (6s / 14s / 30s tiers) and post-meeting identification.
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
  shouldPersist?: () => boolean;
}): Promise<IdentifySpeakersResult> {
  const {
    client,
    meetingId,
    audioPath,
    rows,
    isLiveProbe,
    alreadyProbedTiers,
    selfCanonical,
    shouldPersist,
  } = params;

  const gallery = await buildActiveGallery(selfCanonical);
  return identifyMeetingSpeakersCore({
    client,
    gallery,
    rows,
    isLiveProbe,
    alreadyProbedTiers,
    selfCanonical,
    packSegments: (segmentsBySpeaker) =>
      packSpeakerSegmentsWavBase64(audioPath, segmentsBySpeaker),
    onAutoNamed: async (speaker, matched) => {
      if (shouldPersist && !shouldPersist()) {
        return;
      }
      await renameSpeakerInMeeting(meetingId, speaker, matched);
    },
  });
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
  shouldPersist?: () => boolean;
}): Promise<{ enrolled: boolean; speechSeconds: number }> {
  const {
    client,
    meetingId,
    audioPath,
    speakerName,
    rows,
    selfCanonical,
    shouldPersist,
  } = params;

  if (shouldPersist && !shouldPersist()) {
    return { enrolled: false, speechSeconds: 0 };
  }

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

  if (shouldPersist && !shouldPersist()) {
    return { enrolled: false, speechSeconds: 0 };
  }

  const strided = selectStridedSegments(speakerSegs, MAX_ENROLL_SPEECH_S);
  const packed = await packSpeakerSegmentsWavBase64(audioPath, {
    [canonical]: strided,
  });
  const remappedSegs = packed.segmentsBySpeaker[canonical];
  if (!packed.wavBase64 || !remappedSegs || remappedSegs.length === 0) {
    return { enrolled: false, speechSeconds: 0 };
  }

  if (shouldPersist && !shouldPersist()) {
    return { enrolled: false, speechSeconds: 0 };
  }

  const created = await client.createVoiceprint({
    audio_base64: packed.wavBase64,
    segments: remappedSegs,
    max_speech_seconds: MAX_ENROLL_SPEECH_S,
  });

  if (shouldPersist && !shouldPersist()) {
    return { enrolled: false, speechSeconds: 0 };
  }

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
