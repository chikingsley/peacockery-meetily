import {
  buildSpeakerGallery,
  computeVoiceOwnerScope,
  DEFAULT_VOICEPRINT_NAMESPACE,
  isValidVoiceprintNamespace,
  parseSyncedVoiceprintsFile,
  type VoiceApiClient,
  type VoiceprintEntry,
  type VoiceprintSampleDeleteResponse,
  type VoiceprintSpeakerDeleteResponse,
  type VoiceprintSpeakerMergeResponse,
  type VoiceprintSpeakerUpdateRequest,
  type VoiceprintSpeakerView,
} from "@peacockery-meetily/shared";

import { packSpeakerSegmentsWavBase64 } from "../../modules/pcm-recorder";
import { getLocalDevSeed } from "../config/local-seed";
import {
  getDatabase,
  getSetting,
  getVoiceprintSyncState,
  hasUnsyncedLocalVoiceprints,
  listVoiceprintSummaries,
  loadAllVoiceprints,
  renameSpeakerInMeeting,
  setSetting,
  type TranscriptRow,
  upsertSeededVoiceprints,
} from "../db/database";
import {
  identifyMeetingSpeakersCore,
  type AutoNamedSpeaker,
  type IdentifySpeakersResult,
  type LiveProbeTier,
  type SuggestedSpeakerMatch,
} from "./voiceprint-matcher";
import {
  cleanupDiscardedMeetingVoiceprintsCore,
  deleteCloudSampleCore,
  deleteCloudSpeakerCore,
  enrollSpeakerFromMeetingCore,
  mergeCloudSpeakersCore,
  renameCloudSpeakerCore,
  syncCloudVoiceprintsCore,
  updateCloudSpeakerMetadataCore,
  type DiscardVoiceprintCleanupResult,
  type EnrollSpeakerResult,
  type SpeakerContactMetadata,
  type SyncCloudVoiceprintsResult,
} from "./voiceprints-core";

export type {
  AutoNamedSpeaker,
  DiscardVoiceprintCleanupResult,
  EnrollSpeakerResult,
  IdentifySpeakersResult,
  LiveProbeTier,
  SpeakerContactMetadata,
  SuggestedSpeakerMatch,
  SyncCloudVoiceprintsResult,
};

export async function getActiveVoiceprintNamespace(): Promise<string> {
  const stored = await getSetting("voiceprint_namespace");
  if (stored && isValidVoiceprintNamespace(stored)) {
    return stored.trim();
  }
  const seedNs = getLocalDevSeed().voiceprints?.namespace?.trim();
  if (seedNs && isValidVoiceprintNamespace(seedNs)) {
    return seedNs;
  }
  return DEFAULT_VOICEPRINT_NAMESPACE;
}

/**
 * Auto-import seeded voiceprints from local-seed.generated.ts on startup
 * when new or not yet imported. Safe & idempotent.
 */
export async function bootstrapSeededVoiceprints(ownerScope = ""): Promise<{
  imported: number;
  speakerCount: number;
  sampleCount: number;
  updatedAt: string | null;
}> {
  const activeNamespace = await getActiveVoiceprintNamespace();
  const seed = getLocalDevSeed();
  const vp = seed.voiceprints;
  if (vp && Array.isArray(vp.samples) && vp.samples.length > 0) {
    const seedNamespace =
      vp.namespace && isValidVoiceprintNamespace(vp.namespace)
        ? vp.namespace.trim()
        : activeNamespace;
    let seedOwnerScope = "";
    if (seed.baseUrl && seed.apiKey) {
      try {
        seedOwnerScope = computeVoiceOwnerScope(seed.baseUrl, seed.apiKey);
      } catch {
        seedOwnerScope = "";
      }
    }
    const marker = `${seedOwnerScope}:${seedNamespace}:${vp.updated_at ?? ""}:${vp.samples.length}`;
    const lastMarker = await getSetting("voiceprints_seed_marker");
    if (lastMarker !== marker) {
      const imported = await upsertSeededVoiceprints(
        vp.samples,
        seedNamespace,
        seedOwnerScope
      );
      await setSetting("voiceprints_seed_marker", marker);
      if (vp.updated_at) {
        await setSetting("voiceprints_synced_at", vp.updated_at);
      }
      const summary = await listVoiceprintSummaries(
        activeNamespace,
        ownerScope
      );
      return {
        imported,
        speakerCount: summary.speakerCount,
        sampleCount: summary.totalSamples,
        updatedAt: vp.updated_at ?? null,
      };
    }
  }

  const summary = await listVoiceprintSummaries(activeNamespace, ownerScope);
  const syncState = await getVoiceprintSyncState(activeNamespace, ownerScope);
  const syncedAt =
    syncState?.last_synced_at ?? (await getSetting("voiceprints_synced_at"));
  return {
    imported: 0,
    speakerCount: summary.speakerCount,
    sampleCount: summary.totalSamples,
    updatedAt: syncedAt,
  };
}

/** Manual import of a synced-voiceprints.json file from Settings. */
export async function importVoiceprintsJson(
  rawJson: string,
  namespaceOverride?: string,
  ownerScope = ""
): Promise<{
  imported: number;
  speakerCount: number;
  sampleCount: number;
}> {
  const parsed = parseSyncedVoiceprintsFile(JSON.parse(rawJson));
  const activeNamespace =
    namespaceOverride?.trim() || (await getActiveVoiceprintNamespace());
  const targetNamespace =
    parsed.namespace && isValidVoiceprintNamespace(parsed.namespace)
      ? parsed.namespace.trim()
      : activeNamespace;
  const imported = await upsertSeededVoiceprints(
    parsed.samples,
    targetNamespace,
    ownerScope
  );
  if (parsed.updated_at) {
    await setSetting("voiceprints_synced_at", parsed.updated_at);
  }
  const summary = await listVoiceprintSummaries(activeNamespace, ownerScope);
  return {
    imported,
    speakerCount: summary.speakerCount,
    sampleCount: summary.totalSamples,
  };
}

export async function buildActiveGallery(
  selfCanonical?: string | null,
  namespace?: string,
  ownerScope?: string
): Promise<VoiceprintEntry[]> {
  const activeNamespace =
    namespace?.trim() || (await getActiveVoiceprintNamespace());
  const rows = await loadAllVoiceprints(activeNamespace, ownerScope);
  return buildSpeakerGallery(rows, selfCanonical);
}

/**
 * Two-way sync between local SQLite and Peacockery Voice Cloud Voiceprints API.
 */
export async function syncCloudVoiceprints(
  client: VoiceApiClient,
  options?: {
    forceFull?: boolean;
    namespace?: string;
    shouldContinue?: () => boolean;
  }
): Promise<SyncCloudVoiceprintsResult> {
  const db = await getDatabase();
  const namespace =
    options?.namespace?.trim() || (await getActiveVoiceprintNamespace());
  const result = await syncCloudVoiceprintsCore(db, client, {
    namespace,
    forceFull: options?.forceFull,
    shouldContinue: options?.shouldContinue,
    packSegmentsForAudio: (audioPath, segmentsBySpeaker) =>
      packSpeakerSegmentsWavBase64(audioPath, segmentsBySpeaker),
  });
  if (
    result.synced &&
    result.lastSyncedAt &&
    (!options?.shouldContinue || options.shouldContinue())
  ) {
    await setSetting("voiceprints_synced_at", result.lastSyncedAt);
  }
  return result;
}

/**
 * Identify unknown diarized speakers (`Speaker 1`, `Speaker 2`, ...) against
 * the cloud gallery (`gallery_namespace`) when synced and no local unsynced
 * samples exist, or against the local gallery otherwise (with automatic local
 * fallback on non-auth errors).
 */
export async function identifyMeetingSpeakers(params: {
  client: VoiceApiClient;
  meetingId: string;
  audioPath: string;
  rows: readonly Pick<
    TranscriptRow,
    "speaker" | "raw_speaker" | "transcript" | "audio_start_time" | "audio_end_time"
  >[];
  isLiveProbe: boolean;
  alreadyProbedTiers?: Map<string, number>;
  selfCanonical?: string | null;
  extraPriorLabels?: readonly string[];
  namespace?: string;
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
    extraPriorLabels,
    shouldPersist,
  } = params;

  const ownerScope = client.ownerScope;
  const namespace =
    params.namespace?.trim() || (await getActiveVoiceprintNamespace());
  const [syncState, hasUnsynced] = await Promise.all([
    getVoiceprintSyncState(namespace, ownerScope),
    hasUnsyncedLocalVoiceprints(namespace, ownerScope),
  ]);

  let useCloudGallery =
    syncState?.cursor_revision !== null &&
    syncState?.cursor_revision !== undefined &&
    !hasUnsynced;
  let inlineGallery: VoiceprintEntry[] = [];

  if (!useCloudGallery) {
    inlineGallery = await buildActiveGallery(
      selfCanonical,
      namespace,
      ownerScope
    );
    if (inlineGallery.length === 0 && !hasUnsynced && Boolean(namespace)) {
      useCloudGallery = true;
    }
  }

  return identifyMeetingSpeakersCore({
    client,
    gallery: inlineGallery,
    loadFallbackGallery: () =>
      buildActiveGallery(selfCanonical, namespace, ownerScope),
    galleryNamespace: namespace,
    useCloudGallery,
    rows,
    isLiveProbe,
    alreadyProbedTiers,
    selfCanonical,
    extraPriorLabels,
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
 * Enroll or reassign a speaker's voiceprint keyed on `(ownerScope, namespace,
 * meetingId, rawSpeakerLabel)`. Writes to Cloud (`POST /v1/voiceprints/samples`)
 * + local SQLite (or holds in `pending_voiceprint_enrollments` when offline or
 * while an active live recording has `deferCloudUpload: true`).
 */
export async function enrollSpeakerFromMeeting(params: {
  client: VoiceApiClient | null;
  ownerScope?: string;
  meetingId: string;
  audioPath: string | null;
  speakerName: string;
  rawSpeakerLabels?: readonly string[];
  rows: readonly Pick<
    TranscriptRow,
    "speaker" | "raw_speaker" | "transcript" | "audio_start_time" | "audio_end_time"
  >[];
  namespace?: string;
  contact?: SpeakerContactMetadata;
  selfCanonical?: string | null;
  deferCloudUpload?: boolean;
  shouldPersist?: () => boolean;
}): Promise<EnrollSpeakerResult> {
  const db = await getDatabase();
  const namespace =
    params.namespace?.trim() || (await getActiveVoiceprintNamespace());
  return enrollSpeakerFromMeetingCore(db, {
    ...params,
    namespace,
    packSegments: async (segmentsBySpeaker) => {
      if (!params.audioPath) {
        return { wavBase64: "", segmentsBySpeaker: {}, totalSeconds: 0 };
      }
      return packSpeakerSegmentsWavBase64(params.audioPath, segmentsBySpeaker);
    },
  });
}

/** Backward-compatible alias for manual/passive speaker enrollment. */
export const passivelyEnrollSpeaker = enrollSpeakerFromMeeting;

/**
 * Remove all pending voiceprint enrollments, local voiceprints, and any
 * already-uploaded cloud samples belonging to a discarded recording.
 */
export async function cleanupDiscardedMeetingVoiceprints(
  meetingId: string,
  client: VoiceApiClient | null
): Promise<DiscardVoiceprintCleanupResult> {
  const db = await getDatabase();
  return cleanupDiscardedMeetingVoiceprintsCore(db, { client, meetingId });
}

export async function renameCloudSpeaker(
  client: VoiceApiClient,
  speakerId: string,
  newDisplayName: string,
  expectedRevision?: number
): Promise<VoiceprintSpeakerView> {
  const db = await getDatabase();
  return renameCloudSpeakerCore(
    db,
    client,
    speakerId,
    newDisplayName,
    expectedRevision
  );
}

export async function updateCloudSpeakerMetadata(
  client: VoiceApiClient,
  speakerId: string,
  patch: VoiceprintSpeakerUpdateRequest
): Promise<VoiceprintSpeakerView> {
  const db = await getDatabase();
  return updateCloudSpeakerMetadataCore(db, client, speakerId, patch);
}

export async function mergeCloudSpeakers(
  client: VoiceApiClient,
  targetSpeakerId: string,
  sourceSpeakerId: string
): Promise<VoiceprintSpeakerMergeResponse> {
  const db = await getDatabase();
  return mergeCloudSpeakersCore(db, client, targetSpeakerId, sourceSpeakerId);
}

export async function deleteCloudSpeaker(
  client: VoiceApiClient,
  speakerId: string
): Promise<VoiceprintSpeakerDeleteResponse> {
  const db = await getDatabase();
  return deleteCloudSpeakerCore(db, client, speakerId);
}

export async function deleteCloudSample(
  client: VoiceApiClient,
  sampleId: string
): Promise<VoiceprintSampleDeleteResponse> {
  const db = await getDatabase();
  return deleteCloudSampleCore(db, client, sampleId);
}
