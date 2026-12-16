/**
 * Pure Expo-independent core for two-way Cloud Voiceprints sync,
 * serialized cluster-keyed speaker enrollment, durable offline enrollment queue,
 * batch-chunked uploads, paginated monotonic revision sync, and discard cleanup.
 * Accepts SqliteDatabaseLike so unit tests run directly against bun:sqlite.
 */

import {
  canonicalPersonName,
  DEFAULT_VOICEPRINT_NAMESPACE,
  isValidVoiceprintNamespace,
  MAX_ENROLL_SPEECH_S,
  MAX_GALLERY_BATCH_SAMPLES,
  removeSpeakerOverlaps,
  selectStridedSegments,
  totalIntervalSeconds,
  VOICEPRINT_MODEL,
  VoiceApiError,
  type VoiceApiClient,
  type VoiceprintGalleryResponse,
  type VoiceprintSampleDeleteResponse,
  type VoiceprintSampleUpsertItem,
  type VoiceprintSampleView,
  type VoiceprintSpeakerDeleteResponse,
  type VoiceprintSpeakerMergeResponse,
  type VoiceprintSpeakerUpdateRequest,
  type VoiceprintSpeakerView,
  type VoiceprintSegment,
} from "@peacockery-meetily/shared";

import {
  withSerializedTransaction,
  withSerializedWrite,
  type SqliteDatabaseLike,
} from "../db/schema-sql";
import {
  applyCloudGalleryPagesDb,
  applySpeakerMergeLocalDb,
  deleteCloudSampleLocalDb,
  deleteCloudSpeakerLocalDb,
  deletePendingSampleDeletionDb,
  deletePendingVoiceprintEnrollmentDb,
  deletePendingVoiceprintEnrollmentInTx,
  deletePendingVoiceprintEnrollmentsForMeetingDb,
  enqueuePendingSampleDeletionDb,
  findLocalVoiceprintBySlotDb,
  getMeetingStateForEnrollmentDb,
  getMeetingTranscriptsForEnrollmentDb,
  getPendingVoiceprintEnrollmentDb,
  getSlotDesiredRevisionInTx,
  getVoiceprintSyncStateDb,
  listCloudSampleIdsForMeetingDb,
  listPendingSampleDeletionsDb,
  listPendingVoiceprintEnrollmentsDb,
  listUnsyncedLocalVoiceprintsDb,
  listVoiceprintSummariesDb,
  recordDesiredVoiceprintAssignmentDb,
  upsertCloudSpeakerDb,
  upsertCloudSpeakerInTx,
  upsertLocalVoiceprintInTx,
  validateGalleryNamespace,
  type PendingVoiceprintEnrollmentRow,
} from "../db/voiceprint-db";
import {
  collectTurnsByCluster,
  type PackedAudioPayload,
  type SpeechTurnLike,
} from "./voiceprint-matcher";

export const MOBILE_ENROLL_SOURCE_KIND = "mobile_meeting";
const MIN_CLEAN_ENROLL_SECONDS = 4.0;
const MAX_SYNC_PAGES = 1000;

export interface SpeakerContactMetadata {
  email?: string | null;
  company?: string | null;
  phone?: string | null;
  contactRef?: string | null;
  aliases?: string[];
  notes?: string | null;
}

export interface SyncCloudVoiceprintsResult {
  synced: boolean;
  namespace: string;
  speakerCount: number;
  sampleCount: number;
  deltaSpeakers: number;
  deltaSamples: number;
  uploadedSamples: number;
  cursorRevision: number | null;
  lastSyncedAt: string | null;
  error: string | null;
}

export interface EnrollSpeakerResult {
  enrolled: boolean;
  speechSeconds: number;
  syncedToCloud: boolean;
  speakerLabels: string[];
  queued?: boolean;
}

export interface DiscardVoiceprintCleanupResult {
  deletedCloudSampleIds: string[];
  failedCloudSampleIds: string[];
}

// ---------------------------------------------------------------------------
// Per-slot Async Queue & Monotonic Desired-Revision Coordinator (High #4)
// ---------------------------------------------------------------------------

interface SlotQueueState {
  meetingId: string;
  latestTicket: number;
  tail: Promise<void>;
}

const dbSlotQueues = new WeakMap<
  SqliteDatabaseLike,
  Map<string, SlotQueueState>
>();

interface DiscardedMeetingRecord {
  scrubbedByOwner: Map<string, { deleted: Set<string>; failed: Set<string> }>;
}

const dbDiscardedMeetings = new WeakMap<
  SqliteDatabaseLike,
  Map<string, DiscardedMeetingRecord>
>();

function getDiscardedMeetingMap(
  db: SqliteDatabaseLike
): Map<string, DiscardedMeetingRecord> {
  let map = dbDiscardedMeetings.get(db);
  if (!map) {
    map = new Map<string, DiscardedMeetingRecord>();
    dbDiscardedMeetings.set(db, map);
  }
  return map;
}

function markMeetingDiscarded(db: SqliteDatabaseLike, meetingId: string): void {
  const map = getDiscardedMeetingMap(db);
  if (!map.has(meetingId)) {
    map.set(meetingId, { scrubbedByOwner: new Map() });
  }
  invalidateMeetingEnrollmentSlots(db, meetingId);
}

function isMeetingMarkedDiscarded(
  db: SqliteDatabaseLike,
  meetingId: string
): boolean {
  return dbDiscardedMeetings.get(db)?.has(meetingId) ?? false;
}

function recordScrubbedDiscardSample(
  db: SqliteDatabaseLike,
  meetingId: string,
  ownerScope: string,
  sampleId: string,
  deleted: boolean
): void {
  const rec = dbDiscardedMeetings.get(db)?.get(meetingId);
  if (!rec) return;
  let bucket = rec.scrubbedByOwner.get(ownerScope);
  if (!bucket) {
    bucket = { deleted: new Set<string>(), failed: new Set<string>() };
    rec.scrubbedByOwner.set(ownerScope, bucket);
  }
  if (deleted) {
    bucket.deleted.add(sampleId);
  } else {
    bucket.failed.add(sampleId);
  }
}

function isAlreadyDeletedCloudError(err: unknown): boolean {
  return err instanceof VoiceApiError && err.status === 404;
}

async function scrubSampleForDeletedMeeting(
  db: SqliteDatabaseLike,
  client: VoiceApiClient,
  meetingId: string,
  sampleId: string
): Promise<boolean> {
  const ownerScope = client.ownerScope.trim();
  try {
    await client.deleteVoiceprintSample(sampleId);
    if (ownerScope) {
      await deletePendingSampleDeletionDb(db, ownerScope, sampleId);
    }
    recordScrubbedDiscardSample(db, meetingId, ownerScope, sampleId, true);
    return true;
  } catch (err) {
    if (isAlreadyDeletedCloudError(err)) {
      if (ownerScope) {
        await deletePendingSampleDeletionDb(db, ownerScope, sampleId);
      }
      recordScrubbedDiscardSample(db, meetingId, ownerScope, sampleId, true);
      return true;
    }
    if (ownerScope) {
      await enqueuePendingSampleDeletionDb(db, {
        ownerScope,
        sampleId,
        meetingId,
      });
    }
    recordScrubbedDiscardSample(db, meetingId, ownerScope, sampleId, false);
    return false;
  }
}

async function deleteMeetingRowIfPresent(
  db: SqliteDatabaseLike,
  meetingId: string
): Promise<void> {
  await withSerializedWrite(db, async () => {
    const cols = await db.getAllAsync<{ name: string }>(
      "PRAGMA table_info(meetings)",
      []
    );
    if (cols.length > 0) {
      await db.runAsync("DELETE FROM meetings WHERE id = ?", [meetingId]);
    }
  });
}

function getSlotQueueMap(db: SqliteDatabaseLike): Map<string, SlotQueueState> {
  let map = dbSlotQueues.get(db);
  if (!map) {
    map = new Map<string, SlotQueueState>();
    dbSlotQueues.set(db, map);
  }
  return map;
}

function makeSlotQueueKey(
  ownerScope: string,
  namespace: string,
  meetingId: string,
  rawSpeaker: string
): string {
  return `${ownerScope}\0${namespace}\0${meetingId}\0${rawSpeaker}`;
}

function getOrCreateSlotQueueState(
  db: SqliteDatabaseLike,
  ownerScope: string,
  namespace: string,
  meetingId: string,
  rawSpeaker: string
): SlotQueueState {
  const map = getSlotQueueMap(db);
  const key = makeSlotQueueKey(ownerScope, namespace, meetingId, rawSpeaker);
  let state = map.get(key);
  if (!state) {
    state = {
      meetingId,
      latestTicket: 0,
      tail: Promise.resolve(),
    };
    map.set(key, state);
  }
  return state;
}

function acquireSlotTicket(
  db: SqliteDatabaseLike,
  ownerScope: string,
  namespace: string,
  meetingId: string,
  rawSpeaker: string
): { state: SlotQueueState; ticket: number } {
  const state = getOrCreateSlotQueueState(
    db,
    ownerScope,
    namespace,
    meetingId,
    rawSpeaker
  );
  state.latestTicket += 1;
  return { state, ticket: state.latestTicket };
}

function enqueueOnSlot<T>(
  state: SlotQueueState,
  work: () => Promise<T>
): Promise<T> {
  const prev = state.tail;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  state.tail = prev.then(() => gate);

  return prev.then(async () => {
    try {
      return await work();
    } finally {
      release();
    }
  });
}

function enqueueOnSlotStates<T>(
  states: readonly SlotQueueState[],
  work: () => Promise<T>
): Promise<T> {
  if (states.length === 0) {
    return work();
  }
  const [first, ...rest] = states;
  return enqueueOnSlot(first!, () => enqueueOnSlotStates(rest, work));
}

function enqueueOnSlotKeys<T>(
  db: SqliteDatabaseLike,
  slotEntries: readonly {
    ownerScope: string;
    namespace: string;
    meetingId: string;
    rawSpeaker: string;
  }[],
  work: () => Promise<T>
): Promise<T> {
  const uniqueByKey = new Map<string, SlotQueueState>();
  for (const entry of slotEntries) {
    const key = makeSlotQueueKey(
      entry.ownerScope,
      entry.namespace,
      entry.meetingId,
      entry.rawSpeaker
    );
    if (!uniqueByKey.has(key)) {
      uniqueByKey.set(
        key,
        getOrCreateSlotQueueState(
          db,
          entry.ownerScope,
          entry.namespace,
          entry.meetingId,
          entry.rawSpeaker
        )
      );
    }
  }
  const orderedStates = [...uniqueByKey.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, state]) => state);
  return enqueueOnSlotStates(orderedStates, work);
}

function getActiveSlotStatesForMeeting(
  db: SqliteDatabaseLike,
  meetingId: string
): SlotQueueState[] {
  const map = dbSlotQueues.get(db);
  if (!map) return [];
  return [...map.entries()]
    .filter(([, state]) => state.meetingId === meetingId)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, state]) => state);
}

/**
 * Invalidate every in-flight enrollment slot belonging to `meetingId` so a
 * discarded recording can never be written back by a late response.
 */
export function invalidateMeetingEnrollmentSlots(
  db: SqliteDatabaseLike,
  meetingId: string
): void {
  const map = dbSlotQueues.get(db);
  if (!map) return;
  for (const state of map.values()) {
    if (state.meetingId === meetingId) {
      state.latestTicket += 1;
    }
  }
}

function normalizeNamespace(namespace?: string | null): string {
  const trimmed = namespace?.trim() ?? "";
  if (trimmed && isValidVoiceprintNamespace(trimmed)) {
    return trimmed;
  }
  return DEFAULT_VOICEPRINT_NAMESPACE;
}

function contactPayloadFields(contact?: SpeakerContactMetadata): {
  email?: string | null;
  company?: string | null;
  phone?: string | null;
  contact_ref?: string | null;
  aliases?: string[];
  notes?: string | null;
} {
  if (!contact) return {};
  const out: {
    email?: string | null;
    company?: string | null;
    phone?: string | null;
    contact_ref?: string | null;
    aliases?: string[];
    notes?: string | null;
  } = {};
  if (contact.email !== undefined) out.email = contact.email;
  if (contact.company !== undefined) out.company = contact.company;
  if (contact.phone !== undefined) out.phone = contact.phone;
  if (contact.contactRef !== undefined) out.contact_ref = contact.contactRef;
  if (contact.aliases !== undefined && contact.aliases.length > 0) {
    out.aliases = contact.aliases;
  }
  if (contact.notes !== undefined) out.notes = contact.notes;
  return out;
}

function hasContactMetadata(contact?: SpeakerContactMetadata): boolean {
  if (!contact) return false;
  return Boolean(
    contact.email?.trim() ||
      contact.company?.trim() ||
      contact.phone?.trim() ||
      contact.contactRef?.trim() ||
      contact.notes?.trim() ||
      (contact.aliases && contact.aliases.length > 0)
  );
}

function serializeContactMetadata(
  contact?: SpeakerContactMetadata
): string | null {
  if (!hasContactMetadata(contact)) {
    return null;
  }
  return JSON.stringify(contact);
}

function parseContactMetadata(
  raw: string | null | undefined
): SpeakerContactMetadata | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return undefined;
    return parsed as SpeakerContactMetadata;
  } catch {
    return undefined;
  }
}

function makeUploadSlotKey(
  model: string,
  sourceId: string,
  sourceKind: string,
  speakerLabel: string
): string {
  return `${model}\0${sourceId}\0${sourceKind}\0${speakerLabel}`;
}

interface PendingUploadCandidate {
  model: string;
  sourceId: string;
  sourceKind: string;
  speakerLabel: string;
  speakerName: string;
  embedding: number[];
  speechSeconds: number;
  desiredRevision: number;
  contact?: SpeakerContactMetadata;
  pendingIntent?: PendingVoiceprintEnrollmentRow;
}

/**
 * Two-way sync between local SQLite voiceprint tables and Peacockery Voice
 * Cloud Voiceprints API:
 * 1. Pulls paginated full or incremental deltas from `GET /v1/voiceprints/gallery`
 *    with strict namespace verification, required `snapshot_revision` on
 *    multi-page walks, bounded HTTP 409 restart, and atomic SQLite commit
 *    BEFORE pushing local pending uploads (so drift or namespace errors fail
 *    closed with zero committed upload mutations).
 * 2. Drains `pending_voiceprint_enrollments` for `(ownerScope, namespace)`
 *    (skipping active live recordings, purging deleted/discarded meetings
 *    both before and after `/v1/voiceprint` audio extraction).
 * 3. Pushes queued & unsynced local samples (`pending_upload = 1`, never
 *    `legacy_local`) in batches of at most `MAX_GALLERY_BATCH_SAMPLES` (100),
 *    serialized on the same per-slot queues used by interactive speaker renames
 *    and discard cleanup, clearing only acknowledged items whose
 *    `desired_revision` and meeting existence remain current.
 * Never throws or wipes local cache when offline or on transient API failure.
 */
export async function syncCloudVoiceprintsCore(
  db: SqliteDatabaseLike,
  client: VoiceApiClient,
  options?: {
    namespace?: string;
    forceFull?: boolean;
    limit?: number;
    now?: () => string;
    shouldContinue?: () => boolean;
    packSegmentsForAudio?: (
      audioPath: string,
      segmentsBySpeaker: Record<string, VoiceprintSegment[]>
    ) => Promise<PackedAudioPayload>;
  }
): Promise<SyncCloudVoiceprintsResult> {
  const ownerScope = client.ownerScope;
  const namespace = normalizeNamespace(options?.namespace);
  const nowIso = options?.now ? options.now() : new Date().toISOString();
  const existingState = await getVoiceprintSyncStateDb(
    db,
    namespace,
    ownerScope
  );

  const assertShouldContinue = (): void => {
    if (options?.shouldContinue && !options.shouldContinue()) {
      throw new Error("Voiceprint sync superseded by a newer target.");
    }
  };

  let uploadedSamples = 0;
  let totalDeltaSpeakers = 0;
  let totalDeltaSamples = 0;
  let committedCursorRevision: number | null =
    existingState?.cursor_revision ?? null;
  let committedLastSyncedAt: string | null =
    existingState?.last_synced_at ?? null;
  const failedRemoteDeletionIds = new Set<string>();

  try {
    assertShouldContinue();

    // 0. Drain any durably queued remote sample deletions (from prior failed
    //    discard/raced-upload scrubs) BEFORE pulling gallery deltas so deleted
    //    samples are removed on Cloud D1 rather than pulled back as live.
    const pendingDeletions = await listPendingSampleDeletionsDb(db, ownerScope);
    for (const pendingDel of pendingDeletions) {
      assertShouldContinue();
      try {
        await client.deleteVoiceprintSample(pendingDel.sample_id);
        await deletePendingSampleDeletionDb(
          db,
          ownerScope,
          pendingDel.sample_id
        );
      } catch (err) {
        if (isAlreadyDeletedCloudError(err)) {
          await deletePendingSampleDeletionDb(
            db,
            ownerScope,
            pendingDel.sample_id
          );
        } else {
          failedRemoteDeletionIds.add(pendingDel.sample_id);
        }
      }
    }

    assertShouldContinue();

    // 1. Pull paginated full or incremental deltas FIRST using snapshot-pinned
    //    `page_token` / `next_page_token` pagination (with legacy `next_revision`
    //    fallback when `next_page_token` is absent), bounded HTTP 409 restart on
    //    concurrent gallery writes, strict namespace verification, required
    //    `snapshot_revision` on multi-page walks, and atomic SQLite commit
    //    BEFORE performing any local extractions or upload mutations.
    const hasExistingCursor =
      existingState?.cursor_revision !== null &&
      existingState?.cursor_revision !== undefined;
    const isFullSync = Boolean(options?.forceFull || !hasExistingCursor);
    const initialSinceRevision: number | undefined = isFullSync
      ? undefined
      : Number(existingState!.cursor_revision);
    const MAX_SNAPSHOT_RESTARTS = 3;

    let walkPages: VoiceprintGalleryResponse[] = [];
    let lastCursorRevision: number = isFullSync
      ? 0
      : Number(existingState?.cursor_revision ?? 0);

    for (let attempt = 0; attempt < MAX_SNAPSHOT_RESTARTS; attempt += 1) {
      let pageSinceRevision: number | undefined = initialSinceRevision;
      let pageToken: string | undefined;
      const seenPageTokens = new Set<string>();
      const collectedPages: VoiceprintGalleryResponse[] = [];
      let walkSnapshotRevision: number | null = null;
      let completedAllPages = false;
      let shouldRestartForSnapshotConflict = false;

      for (let pageIndex = 0; pageIndex < MAX_SYNC_PAGES; pageIndex += 1) {
        assertShouldContinue();

        let gallery: VoiceprintGalleryResponse;
        try {
          gallery = await client.getVoiceprintGallery({
            namespace,
            model: VOICEPRINT_MODEL,
            sinceRevision: pageSinceRevision,
            pageToken,
            limit: options?.limit,
            includeEmbeddings: true,
            includeDeleted: initialSinceRevision !== undefined,
          });
        } catch (err) {
          if (
            pageIndex > 0 &&
            err instanceof VoiceApiError &&
            err.status === 409 &&
            attempt + 1 < MAX_SNAPSHOT_RESTARTS
          ) {
            shouldRestartForSnapshotConflict = true;
            break;
          }
          throw err;
        }

        assertShouldContinue();

        // Reject any response or row whose namespace differs from the requested namespace
        // BEFORE accepting the page or mutating SQLite.
        validateGalleryNamespace(gallery, namespace);

        const hasPageSnapshot =
          gallery.snapshot_revision !== undefined &&
          gallery.snapshot_revision !== null;
        const pageSnapshotRevision = hasPageSnapshot
          ? Number(gallery.snapshot_revision)
          : null;
        if (
          pageSnapshotRevision !== null &&
          (!Number.isInteger(pageSnapshotRevision) || pageSnapshotRevision < 0)
        ) {
          throw new Error(
            "Voiceprint gallery returned an invalid snapshot_revision."
          );
        }

        if (
          (gallery.has_more || pageIndex > 0) &&
          pageSnapshotRevision === null
        ) {
          throw new Error(
            "Voiceprint gallery multi-page walk requires snapshot_revision."
          );
        }

        if (pageIndex === 0) {
          walkSnapshotRevision = pageSnapshotRevision;
        } else if (walkSnapshotRevision !== pageSnapshotRevision) {
          throw new Error(
            "Voiceprint gallery snapshot_revision drifted mid-pagination."
          );
        }

        if (walkSnapshotRevision !== null) {
          for (const sp of gallery.speakers) {
            if (Number(sp.revision ?? 0) > walkSnapshotRevision) {
              throw new Error(
                "Voiceprint gallery speaker revision exceeded snapshot_revision."
              );
            }
          }
          for (const smp of gallery.samples) {
            if (Number(smp.revision ?? 0) > walkSnapshotRevision) {
              throw new Error(
                "Voiceprint gallery sample revision exceeded snapshot_revision."
              );
            }
          }
        }

        collectedPages.push(gallery);
        const isFinalPage = !gallery.has_more;
        if (isFinalPage) {
          const terminalCursor = Number(gallery.cursor_revision ?? -1);
          if (!Number.isInteger(terminalCursor) || terminalCursor < 0) {
            throw new Error(
              "Voiceprint gallery returned an invalid terminal cursor_revision."
            );
          }
          if (
            walkSnapshotRevision !== null &&
            terminalCursor !== walkSnapshotRevision
          ) {
            throw new Error(
              "Voiceprint gallery terminal cursor_revision did not match snapshot_revision."
            );
          }
          if (walkSnapshotRevision === null) {
            for (const page of collectedPages) {
              for (const sp of page.speakers) {
                if (Number(sp.revision ?? 0) > terminalCursor) {
                  throw new Error(
                    "Voiceprint gallery speaker revision exceeded terminal cursor_revision."
                  );
                }
              }
              for (const smp of page.samples) {
                if (Number(smp.revision ?? 0) > terminalCursor) {
                  throw new Error(
                    "Voiceprint gallery sample revision exceeded terminal cursor_revision."
                  );
                }
              }
            }
          }
          lastCursorRevision = terminalCursor;
          completedAllPages = true;
          break;
        }

        const nextPageToken =
          typeof gallery.next_page_token === "string"
            ? gallery.next_page_token.trim()
            : "";
        if (nextPageToken.length > 0) {
          if (seenPageTokens.has(nextPageToken)) {
            throw new Error(
              "Voiceprint gallery pagination returned a duplicate next_page_token."
            );
          }
          seenPageTokens.add(nextPageToken);
          pageToken = nextPageToken;
          continue;
        }

        const nextRev =
          gallery.next_revision !== null && gallery.next_revision !== undefined
            ? Number(gallery.next_revision)
            : -1;
        if (
          !Number.isInteger(nextRev) ||
          nextRev < 0 ||
          (pageSinceRevision !== undefined && nextRev <= pageSinceRevision)
        ) {
          throw new Error(
            "Voiceprint gallery pagination failed to advance (missing next_page_token and non-advancing next_revision)."
          );
        }
        pageSinceRevision = nextRev;
        pageToken = undefined;
      }

      if (shouldRestartForSnapshotConflict) {
        continue;
      }
      if (!completedAllPages) {
        throw new Error(
          `Voiceprint gallery pagination exceeded maximum page limit (${MAX_SYNC_PAGES}).`
        );
      }
      walkPages = collectedPages;
      break;
    }

    assertShouldContinue();
    const pullCounts = await applyCloudGalleryPagesDb(db, walkPages, {
      ownerScope,
      expectedNamespace: namespace,
      isFullSync,
      shouldContinue: options?.shouldContinue,
      syncedAt: nowIso,
    });
    totalDeltaSpeakers = pullCounts.deltaSpeakers;
    totalDeltaSamples = pullCounts.deltaSamples;
    committedCursorRevision = lastCursorRevision;
    committedLastSyncedAt = nowIso;

    // 2. Build upload candidates from durable pending intents + unsynced local rows.
    assertShouldContinue();
    const uploadBySlot = new Map<string, PendingUploadCandidate>();

    const pendingIntents = await listPendingVoiceprintEnrollmentsDb(
      db,
      namespace,
      ownerScope
    );

    for (const intent of pendingIntents) {
      assertShouldContinue();
      const meetingState = await getMeetingStateForEnrollmentDb(
        db,
        intent.meeting_id
      );
      if (!meetingState.exists || isMeetingMarkedDiscarded(db, intent.meeting_id)) {
        // Meeting was deleted or discarded; purge stale intent cleanly.
        await deletePendingVoiceprintEnrollmentDb(db, {
          ownerScope,
          namespace,
          meetingId: intent.meeting_id,
          rawSpeaker: intent.raw_speaker,
          maxDesiredRevision: intent.desired_revision,
        });
        continue;
      }
      if (meetingState.status === "recording") {
        // Defer cloud upload while the recording is still active and uncommitted.
        continue;
      }

      const contact = parseContactMetadata(intent.contact_json);
      const existingSlot = await findLocalVoiceprintBySlotDb(db, {
        ownerScope,
        namespace,
        model: VOICEPRINT_MODEL,
        sourceId: intent.meeting_id,
        sourceKind: MOBILE_ENROLL_SOURCE_KIND,
        speakerLabel: intent.raw_speaker,
      });

      if (existingSlot) {
        const key = makeUploadSlotKey(
          existingSlot.model,
          existingSlot.source_id,
          existingSlot.source_kind,
          existingSlot.speaker_label
        );
        uploadBySlot.set(key, {
          model: existingSlot.model,
          sourceId: existingSlot.source_id,
          sourceKind: existingSlot.source_kind,
          speakerLabel: existingSlot.speaker_label,
          speakerName: intent.display_name,
          embedding: existingSlot.embedding,
          speechSeconds: existingSlot.speech_seconds,
          desiredRevision: Math.max(
            intent.desired_revision,
            existingSlot.desired_revision
          ),
          contact,
          pendingIntent: intent,
        });
        continue;
      }

      // First-time offline enrollment (no embedding cached yet): pack audio
      // segments and extract embedding via POST /v1/voiceprint.
      const turns = await getMeetingTranscriptsForEnrollmentDb(
        db,
        intent.meeting_id
      );
      const cleanTurns = removeSpeakerOverlaps(collectTurnsByCluster(turns));
      const segs = cleanTurns[intent.raw_speaker];
      const cleanSeconds = segs ? totalIntervalSeconds(segs) : 0;
      const audioPath = intent.audio_path || meetingState.audioPath;

      if (audioPath && segs && cleanSeconds >= MIN_CLEAN_ENROLL_SECONDS) {
        if (!options?.packSegmentsForAudio) {
          continue;
        }
        let packed: PackedAudioPayload | null = null;
        try {
          const strided = selectStridedSegments(segs, MAX_ENROLL_SPEECH_S);
          packed = await options.packSegmentsForAudio(audioPath, {
            [intent.raw_speaker]: strided,
          });
        } catch {
          packed = null;
        }
        const remappedSegs = packed?.segmentsBySpeaker[intent.raw_speaker];
        if (!packed?.wavBase64 || !remappedSegs || remappedSegs.length === 0) {
          // Keep durable intent queued for future retry.
          continue;
        }

        assertShouldContinue();
        const preExtractMeeting = await getMeetingStateForEnrollmentDb(
          db,
          intent.meeting_id
        );
        if (
          !preExtractMeeting.exists ||
          isMeetingMarkedDiscarded(db, intent.meeting_id)
        ) {
          await deletePendingVoiceprintEnrollmentsForMeetingDb(
            db,
            intent.meeting_id
          );
          continue;
        }
        if (preExtractMeeting.status === "recording") {
          continue;
        }

        const extracted = await client.createVoiceprint({
          audio_base64: packed.wavBase64,
          segments: remappedSegs,
          max_speech_seconds: MAX_ENROLL_SPEECH_S,
        });
        assertShouldContinue();
        if (
          !Array.isArray(extracted.voiceprint) ||
          extracted.voiceprint.length === 0
        ) {
          continue;
        }

        const extractedModel = extracted.model?.trim() || VOICEPRINT_MODEL;

        // Re-check meeting existence, coordinator target, and desired_revision
        // inside a serialized SQLite transaction BEFORE persisting or queuing.
        const stillCurrent = await withSerializedTransaction(db, async () => {
          assertShouldContinue();

          const postExtractMeeting = await getMeetingStateForEnrollmentDb(
            db,
            intent.meeting_id
          );
          if (
            !postExtractMeeting.exists ||
            isMeetingMarkedDiscarded(db, intent.meeting_id)
          ) {
            await db.runAsync(
              "DELETE FROM pending_voiceprint_enrollments WHERE meeting_id = ?",
              [intent.meeting_id]
            );
            return false;
          }
          if (postExtractMeeting.status === "recording") {
            return false;
          }

          const latestRev = await getSlotDesiredRevisionInTx(db, {
            ownerScope,
            namespace,
            model: extractedModel,
            meetingId: intent.meeting_id,
            sourceKind: MOBILE_ENROLL_SOURCE_KIND,
            rawSpeaker: intent.raw_speaker,
          });
          if (latestRev > intent.desired_revision) {
            return false;
          }
          const currentPending = await getPendingVoiceprintEnrollmentDb(db, {
            ownerScope,
            namespace,
            meetingId: intent.meeting_id,
            rawSpeaker: intent.raw_speaker,
          });
          if (
            !currentPending ||
            currentPending.desired_revision !== intent.desired_revision ||
            currentPending.display_name.trim() !== intent.display_name.trim()
          ) {
            return false;
          }

          await upsertLocalVoiceprintInTx(db, {
            speakerName: intent.display_name,
            sourceId: intent.meeting_id,
            sourceKind: MOBILE_ENROLL_SOURCE_KIND,
            speakerLabel: intent.raw_speaker,
            embedding: extracted.voiceprint,
            speechSeconds: extracted.speech_seconds,
            namespace,
            model: extractedModel,
            ownerScope,
            cloudSampleId: null,
            speakerId: null,
            pendingUpload: true,
            syncOrigin: "local_enrolled",
            desiredRevision: intent.desired_revision,
            updatedAt: nowIso,
          });
          return true;
        });

        if (!stillCurrent) {
          continue;
        }

        const key = makeUploadSlotKey(
          extractedModel,
          intent.meeting_id,
          MOBILE_ENROLL_SOURCE_KIND,
          intent.raw_speaker
        );
        uploadBySlot.set(key, {
          model: extractedModel,
          sourceId: intent.meeting_id,
          sourceKind: MOBILE_ENROLL_SOURCE_KIND,
          speakerLabel: intent.raw_speaker,
          speakerName: intent.display_name,
          embedding: extracted.voiceprint,
          speechSeconds: extracted.speech_seconds,
          desiredRevision: intent.desired_revision,
          contact,
          pendingIntent: intent,
        });
      } else if (hasContactMetadata(contact)) {
        // Short (<4s) turn with deferred explicit contact metadata: upsert
        // speaker metadata once the meeting has been saved.
        assertShouldContinue();
        const preContactMeeting = await getMeetingStateForEnrollmentDb(
          db,
          intent.meeting_id
        );
        if (
          !preContactMeeting.exists ||
          isMeetingMarkedDiscarded(db, intent.meeting_id)
        ) {
          await deletePendingVoiceprintEnrollmentsForMeetingDb(
            db,
            intent.meeting_id
          );
          continue;
        }
        if (preContactMeeting.status === "recording") {
          continue;
        }
        const speaker = await client.upsertVoiceprintSpeaker({
          namespace,
          display_name: intent.display_name,
          ...contactPayloadFields(contact),
        });
        assertShouldContinue();
        await withSerializedTransaction(db, async () => {
          assertShouldContinue();
          const postContactMeeting = await getMeetingStateForEnrollmentDb(
            db,
            intent.meeting_id
          );
          if (
            !postContactMeeting.exists ||
            isMeetingMarkedDiscarded(db, intent.meeting_id)
          ) {
            await db.runAsync(
              "DELETE FROM pending_voiceprint_enrollments WHERE meeting_id = ?",
              [intent.meeting_id]
            );
            return;
          }
          if (postContactMeeting.status === "recording") {
            return;
          }
          if ((speaker.namespace?.trim() ?? "") === namespace) {
            await upsertCloudSpeakerInTx(db, ownerScope, speaker);
          }
          await deletePendingVoiceprintEnrollmentInTx(db, {
            ownerScope,
            namespace,
            meetingId: intent.meeting_id,
            rawSpeaker: intent.raw_speaker,
            maxDesiredRevision: intent.desired_revision,
          });
        });
      }
    }

    // Include any directly queued unsynced local voiceprints (pending_upload = 1,
    // excluding legacy_local rows, deleted meetings, and active live recordings).
    assertShouldContinue();
    const unsyncedRows = await listUnsyncedLocalVoiceprintsDb(
      db,
      namespace,
      ownerScope
    );
    for (const row of unsyncedRows) {
      assertShouldContinue();
      if (row.source_kind === MOBILE_ENROLL_SOURCE_KIND) {
        const meetingState = await getMeetingStateForEnrollmentDb(
          db,
          row.source_id
        );
        if (!meetingState.exists || isMeetingMarkedDiscarded(db, row.source_id)) {
          await withSerializedWrite(db, async () => {
            await db.runAsync(
              "DELETE FROM pending_voiceprint_enrollments WHERE meeting_id = ?",
              [row.source_id]
            );
            await db.runAsync(
              "DELETE FROM voiceprints WHERE owner_scope = ? AND source_id = ?",
              [ownerScope, row.source_id]
            );
          });
          continue;
        }
        if (meetingState.status === "recording") {
          continue;
        }
      }
      const key = makeUploadSlotKey(
        row.model,
        row.source_id,
        row.source_kind,
        row.speaker_label
      );
      if (!uploadBySlot.has(key)) {
        uploadBySlot.set(key, {
          model: row.model,
          sourceId: row.source_id,
          sourceKind: row.source_kind,
          speakerLabel: row.speaker_label,
          speakerName: row.speaker_name,
          embedding: row.embedding,
          speechSeconds: row.speech_seconds,
          desiredRevision: row.desired_revision,
        });
      }
    }

    // 3. Upload queued candidates in atomic batches of at most MAX_GALLERY_BATCH_SAMPLES (100),
    //    holding the per-slot queue locks for all slots in the batch so interactive
    //    renames (`Alice -> Bob`) and discards strictly serialize with background uploads.
    const candidates = [...uploadBySlot.values()];
    for (
      let offset = 0;
      offset < candidates.length;
      offset += MAX_GALLERY_BATCH_SAMPLES
    ) {
      assertShouldContinue();
      const batch = candidates.slice(
        offset,
        offset + MAX_GALLERY_BATCH_SAMPLES
      );

      await enqueueOnSlotKeys(
        db,
        batch.map((c) => ({
          ownerScope,
          namespace,
          meetingId: c.sourceId,
          rawSpeaker: c.speakerLabel,
        })),
        async () => {
          assertShouldContinue();

          // Re-verify every candidate inside the slot locks right BEFORE sending HTTP.
          const activeBatch: PendingUploadCandidate[] = [];
          for (const c of batch) {
            assertShouldContinue();
            if (c.sourceKind === MOBILE_ENROLL_SOURCE_KIND) {
              const freshMeeting = await getMeetingStateForEnrollmentDb(
                db,
                c.sourceId
              );
              if (
                !freshMeeting.exists ||
                isMeetingMarkedDiscarded(db, c.sourceId)
              ) {
                await withSerializedWrite(db, async () => {
                  await db.runAsync(
                    "DELETE FROM pending_voiceprint_enrollments WHERE meeting_id = ?",
                    [c.sourceId]
                  );
                  await db.runAsync(
                    "DELETE FROM voiceprints WHERE owner_scope = ? AND source_id = ?",
                    [ownerScope, c.sourceId]
                  );
                });
                continue;
              }
              if (freshMeeting.status === "recording") {
                continue;
              }
            }

            const latestDbRev = await getSlotDesiredRevisionInTx(db, {
              ownerScope,
              namespace,
              model: c.model,
              meetingId: c.sourceId,
              sourceKind: c.sourceKind,
              rawSpeaker: c.speakerLabel,
            });
            if (latestDbRev > c.desiredRevision) {
              continue;
            }

            const [currentSlot, currentPending] = await Promise.all([
              findLocalVoiceprintBySlotDb(db, {
                ownerScope,
                namespace,
                model: c.model,
                sourceId: c.sourceId,
                sourceKind: c.sourceKind,
                speakerLabel: c.speakerLabel,
              }),
              getPendingVoiceprintEnrollmentDb(db, {
                ownerScope,
                namespace,
                meetingId: c.sourceId,
                rawSpeaker: c.speakerLabel,
              }),
            ]);

            if (c.pendingIntent) {
              if (
                !currentPending ||
                currentPending.desired_revision > c.desiredRevision ||
                currentPending.display_name.trim() !== c.speakerName.trim()
              ) {
                continue;
              }
              if (
                currentSlot &&
                (currentSlot.desired_revision > c.desiredRevision ||
                  (currentSlot.desired_revision === c.desiredRevision &&
                    currentSlot.speaker_name.trim() !== c.speakerName.trim()))
              ) {
                continue;
              }
            } else {
              if (
                !currentSlot ||
                !currentSlot.pending_upload ||
                currentSlot.desired_revision !== c.desiredRevision ||
                currentSlot.speaker_name.trim() !== c.speakerName.trim()
              ) {
                continue;
              }
            }

            activeBatch.push(c);
          }

          if (activeBatch.length === 0) {
            return;
          }

          const items: VoiceprintSampleUpsertItem[] = activeBatch.map((c) => ({
            source_id: c.sourceId,
            source_kind: c.sourceKind,
            speaker_label: c.speakerLabel,
            speaker_name: c.speakerName,
            embedding: c.embedding,
            speech_seconds: c.speechSeconds,
            model: c.model,
            ...contactPayloadFields(c.contact),
          }));

          const uploadRes = await client.upsertVoiceprintSamples({
            namespace,
            include_embeddings: false,
            samples: items,
          });

          const uploadResNs = uploadRes.namespace?.trim() ?? "";
          if (uploadResNs !== namespace) {
            throw new Error(
              `Voiceprint upload namespace mismatch: expected '${namespace}', got '${uploadRes.namespace}'.`
            );
          }

          const batchBySlot = new Map(
            activeBatch.map((c) => [
              makeUploadSlotKey(c.model, c.sourceId, c.sourceKind, c.speakerLabel),
              c,
            ])
          );

          const orphanedSamplesToScrub: { meetingId: string; sampleId: string }[] = [];
          let batchCommittedCount = 0;
          let supersededByCoordinator = false;

          await withSerializedTransaction(db, async () => {
            const validCommits: {
              sample: VoiceprintSampleView;
              sampleModel: string;
              matched: PendingUploadCandidate;
            }[] = [];

            for (const sample of uploadRes.samples) {
              const sampleNs = sample.namespace?.trim() ?? "";
              if (sampleNs !== namespace) {
                throw new Error(
                  `Voiceprint upload sample '${sample.id}' namespace mismatch: expected '${namespace}', got '${sample.namespace}'.`
                );
              }
              const sampleModel = sample.model?.trim() || VOICEPRINT_MODEL;
              const matched = batchBySlot.get(
                makeUploadSlotKey(
                  sampleModel,
                  sample.source_id,
                  sample.source_kind,
                  sample.speaker_label
                )
              );
              if (!matched) continue;

              if (sample.source_kind === MOBILE_ENROLL_SOURCE_KIND) {
                const freshMeeting = await getMeetingStateForEnrollmentDb(
                  db,
                  sample.source_id
                );
                if (
                  !freshMeeting.exists ||
                  isMeetingMarkedDiscarded(db, sample.source_id) ||
                  freshMeeting.status === "recording"
                ) {
                  if (
                    !freshMeeting.exists ||
                    isMeetingMarkedDiscarded(db, sample.source_id)
                  ) {
                    await db.runAsync(
                      "DELETE FROM pending_voiceprint_enrollments WHERE meeting_id = ?",
                      [sample.source_id]
                    );
                  }
                  if (sample.id) {
                    orphanedSamplesToScrub.push({
                      meetingId: sample.source_id,
                      sampleId: sample.id,
                    });
                  }
                  continue;
                }
              }

              const latestDbRev = await getSlotDesiredRevisionInTx(db, {
                ownerScope,
                namespace,
                model: sampleModel,
                meetingId: sample.source_id,
                sourceKind: sample.source_kind,
                rawSpeaker: sample.speaker_label,
              });
              if (latestDbRev > matched.desiredRevision) {
                // A newer local rename landed while this batch was uploading.
                // Preserve the newer local assignment and pending intent completely!
                continue;
              }

              const currentSlot = await findLocalVoiceprintBySlotDb(db, {
                ownerScope,
                namespace,
                model: sampleModel,
                sourceId: sample.source_id,
                sourceKind: sample.source_kind,
                speakerLabel: sample.speaker_label,
              });
              if (
                currentSlot &&
                (currentSlot.desired_revision > matched.desiredRevision ||
                  (currentSlot.desired_revision === matched.desiredRevision &&
                    currentSlot.speaker_name.trim() !==
                      matched.speakerName.trim()))
              ) {
                continue;
              }

              validCommits.push({ sample, sampleModel, matched });
            }

            if (options?.shouldContinue && !options.shouldContinue()) {
              supersededByCoordinator = true;
              return;
            }

            if (validCommits.length === 0) {
              return;
            }

            for (const spk of uploadRes.speakers) {
              if ((spk.namespace?.trim() ?? "") === namespace) {
                await upsertCloudSpeakerInTx(db, ownerScope, spk);
              }
            }

            for (const { sample, sampleModel, matched } of validCommits) {
              await upsertLocalVoiceprintInTx(db, {
                speakerName: sample.speaker_name,
                sourceId: sample.source_id,
                sourceKind: sample.source_kind,
                speakerLabel: sample.speaker_label,
                embedding: matched.embedding,
                speechSeconds: sample.speech_seconds,
                namespace,
                model: sampleModel,
                ownerScope,
                cloudSampleId: sample.id,
                speakerId: sample.speaker_id,
                pendingUpload: false,
                syncOrigin: "cloud",
                cloudRevision: Number(sample.revision ?? 0),
                desiredRevision: matched.desiredRevision,
                updatedAt: sample.updated_at,
              });

              if (matched.pendingIntent) {
                await deletePendingVoiceprintEnrollmentInTx(db, {
                  ownerScope,
                  namespace,
                  meetingId: sample.source_id,
                  rawSpeaker: sample.speaker_label,
                  maxDesiredRevision: matched.pendingIntent.desired_revision,
                });
              }
              batchCommittedCount += 1;
            }

            if (options?.shouldContinue && !options.shouldContinue()) {
              supersededByCoordinator = true;
              batchCommittedCount = 0;
              throw new Error("Voiceprint sync superseded by a newer target.");
            }
          });

          // Immediately scrub any sample whose meeting was deleted or discarded
          // while the upload was in flight so Cloud D1 stays clean.
          for (const orphan of orphanedSamplesToScrub) {
            const scrubbed = await scrubSampleForDeletedMeeting(
              db,
              client,
              orphan.meetingId,
              orphan.sampleId
            );
            if (!scrubbed) {
              failedRemoteDeletionIds.add(orphan.sampleId);
            }
          }

          if (supersededByCoordinator) {
            throw new Error("Voiceprint sync superseded by a newer target.");
          }

          uploadedSamples += batchCommittedCount;
        }
      );
    }

    if (failedRemoteDeletionIds.size > 0) {
      throw new Error(
        `Pending remote voiceprint sample deletion failed for: ${[...failedRemoteDeletionIds].join(", ")}`
      );
    }

    const summary = await listVoiceprintSummariesDb(db, namespace, ownerScope);
    return {
      synced: true,
      namespace,
      speakerCount: summary.speakerCount,
      sampleCount: summary.totalSamples,
      deltaSpeakers: totalDeltaSpeakers,
      deltaSamples: totalDeltaSamples,
      uploadedSamples,
      cursorRevision: committedCursorRevision,
      lastSyncedAt: committedLastSyncedAt,
      error: null,
    };
  } catch (error) {
    const summary = await listVoiceprintSummariesDb(db, namespace, ownerScope);
    return {
      synced: false,
      namespace,
      speakerCount: summary.speakerCount,
      sampleCount: summary.totalSamples,
      deltaSpeakers: totalDeltaSpeakers,
      deltaSamples: totalDeltaSamples,
      uploadedSamples,
      cursorRevision: committedCursorRevision,
      lastSyncedAt: committedLastSyncedAt,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Enroll (or reassign) a speaker's voiceprint keyed on `(ownerScope, namespace,
 * meetingId, rawSpeakerLabel)` with:
 * - Per-slot async queue + monotonic desired-revision latest-wins semantics
 *   (a slow earlier `Alice` response can NEVER overwrite a newer `Bob` rename).
 * - Durable offline first-time enrollment queuing in `pending_voiceprint_enrollments`.
 * - Fallback cached-slot reassignment when audio packing returns empty or fails.
 * - Optional `deferCloudUpload: true` for active live recordings so discarded
 *   recordings never leak voiceprints to Cloud D1.
 */
export async function enrollSpeakerFromMeetingCore(
  db: SqliteDatabaseLike,
  params: {
    client: VoiceApiClient | null;
    ownerScope?: string;
    meetingId: string;
    audioPath: string | null;
    speakerName: string;
    rawSpeakerLabels?: readonly string[];
    rows: readonly SpeechTurnLike[];
    namespace?: string;
    contact?: SpeakerContactMetadata;
    selfCanonical?: string | null;
    deferCloudUpload?: boolean;
    shouldPersist?: () => boolean;
    packSegments: (
      segmentsBySpeaker: Record<string, VoiceprintSegment[]>
    ) => Promise<PackedAudioPayload>;
  }
): Promise<EnrollSpeakerResult> {
  const {
    client,
    meetingId,
    audioPath,
    speakerName,
    rawSpeakerLabels,
    rows,
    contact,
    selfCanonical,
    deferCloudUpload = false,
    shouldPersist,
    packSegments,
  } = params;

  const namespace = normalizeNamespace(params.namespace);
  const ownerScope = params.ownerScope ?? client?.ownerScope ?? "";

  if (shouldPersist && !shouldPersist()) {
    return {
      enrolled: false,
      speechSeconds: 0,
      syncedToCloud: false,
      speakerLabels: [],
    };
  }

  const canonical = canonicalPersonName(speakerName, selfCanonical);
  if (!canonical) {
    return {
      enrolled: false,
      speechSeconds: 0,
      syncedToCloud: false,
      speakerLabels: [],
    };
  }

  // Determine cluster labels to enroll/reassign.
  const targetLabelsSet = new Set<string>();
  if (rawSpeakerLabels && rawSpeakerLabels.length > 0) {
    for (const raw of rawSpeakerLabels) {
      const cleaned = raw.trim();
      if (cleaned) targetLabelsSet.add(cleaned);
    }
  } else {
    const trimmedTarget = speakerName.trim();
    for (const row of rows) {
      const display = row.speaker?.trim();
      if (display === trimmedTarget || display === canonical) {
        const cluster = row.raw_speaker?.trim() || display;
        if (cluster) targetLabelsSet.add(cluster);
      }
    }
  }
  if (targetLabelsSet.size === 0) {
    targetLabelsSet.add(speakerName.trim());
  }
  const targetLabels = [...targetLabelsSet];

  // Reserve monotonic tickets SYNCHRONOUSLY before any await so rapid
  // concurrent re-renames (`Speaker 1 -> Alice` then `Alice -> Bob`) establish
  // strict latest-wins ordering immediately.
  const tickets = targetLabels.map((rawLabel) => ({
    rawLabel,
    ...acquireSlotTicket(db, ownerScope, namespace, meetingId, rawLabel),
  }));

  // Always check authoritative meeting state from SQLite so live deferral can
  // NEVER be bypassed by any UI screen and deleted/discarded meetings abort.
  const initialMeetingState = await getMeetingStateForEnrollmentDb(
    db,
    meetingId
  );
  if (!initialMeetingState.exists || isMeetingMarkedDiscarded(db, meetingId)) {
    return {
      enrolled: false,
      speechSeconds: 0,
      syncedToCloud: false,
      speakerLabels: [],
    };
  }
  const effectiveDeferCloudUpload = Boolean(
    deferCloudUpload || initialMeetingState.status === "recording"
  );

  const clusterTurns = collectTurnsByCluster(rows);
  const cleanTurns = removeSpeakerOverlaps(clusterTurns);
  const contactFields = contactPayloadFields(contact);
  const contactJson = serializeContactMetadata(contact);

  let enrolledCount = 0;
  let totalSpeechSeconds = 0;
  let syncedToCloud = false;
  let queuedCount = 0;
  const enrolledLabels: string[] = [];

  for (const { rawLabel, state: slotState, ticket } of tickets) {
    const isCurrent = () =>
      slotState.latestTicket === ticket &&
      !isMeetingMarkedDiscarded(db, meetingId) &&
      (!shouldPersist || shouldPersist());

    if (!isCurrent()) {
      continue;
    }

    const segs = cleanTurns[rawLabel];
    const cleanSeconds = segs ? totalIntervalSeconds(segs) : 0;
    const hasQualifyingAudio = Boolean(
      audioPath && segs && cleanSeconds >= MIN_CLEAN_ENROLL_SECONDS
    );

    const existingBefore = await findLocalVoiceprintBySlotDb(db, {
      ownerScope,
      namespace,
      model: VOICEPRINT_MODEL,
      sourceId: meetingId,
      sourceKind: MOBILE_ENROLL_SOURCE_KIND,
      speakerLabel: rawLabel,
    });

    if (!isCurrent()) {
      continue;
    }

    const shouldQueueIntent =
      ownerScope.length > 0 &&
      (hasQualifyingAudio ||
        existingBefore !== null ||
        (effectiveDeferCloudUpload && hasContactMetadata(contact)));

    // Immediately persist the latest desired assignment (and reassign any
    // existing local cached slot in this namespace) BEFORE awaiting the per-slot
    // network queue so SQLite reflects `Bob` immediately even while a slow
    // earlier `Alice` request is still in flight.
    let dbDesiredRev = ticket;
    if (shouldQueueIntent || existingBefore !== null) {
      const preRecordMeeting = await getMeetingStateForEnrollmentDb(
        db,
        meetingId
      );
      if (!preRecordMeeting.exists || isMeetingMarkedDiscarded(db, meetingId)) {
        continue;
      }
      const recorded = await recordDesiredVoiceprintAssignmentDb(db, {
        ownerScope,
        namespace,
        model: VOICEPRINT_MODEL,
        meetingId,
        sourceKind: MOBILE_ENROLL_SOURCE_KIND,
        rawSpeaker: rawLabel,
        displayName: canonical,
        audioPath,
        contactJson,
        minDesiredRevision: ticket,
        queueIntent: shouldQueueIntent,
      });
      dbDesiredRev = recorded.desiredRevision;
      if (shouldQueueIntent) {
        queuedCount += 1;
      }
    }

    if (effectiveDeferCloudUpload) {
      // Active live recording: never upload to cloud until stopped/saved.
      if (existingBefore) {
        enrolledCount += 1;
        totalSpeechSeconds += existingBefore.speech_seconds;
        enrolledLabels.push(rawLabel);
      }
      continue;
    }

    // Serialize extraction and cloud upload per `(ownerScope, namespace, meetingId, rawLabel)`.
    const slotOutcome = await enqueueOnSlot(slotState, async () => {
      if (!isCurrent()) {
        return {
          enrolled: false,
          speechSeconds: 0,
          synced: false,
        };
      }

      const freshMeeting = await getMeetingStateForEnrollmentDb(db, meetingId);
      if (
        !freshMeeting.exists ||
        isMeetingMarkedDiscarded(db, meetingId) ||
        freshMeeting.status === "recording"
      ) {
        return {
          enrolled: false,
          speechSeconds: 0,
          synced: false,
        };
      }

      const existingSlot = await findLocalVoiceprintBySlotDb(db, {
        ownerScope,
        namespace,
        model: VOICEPRINT_MODEL,
        sourceId: meetingId,
        sourceKind: MOBILE_ENROLL_SOURCE_KIND,
        speakerLabel: rawLabel,
      });

      if (!isCurrent()) {
        return {
          enrolled: false,
          speechSeconds: 0,
          synced: false,
        };
      }

      let audioPackFailed = false;

      if (hasQualifyingAudio && segs) {
        const strided = selectStridedSegments(segs, MAX_ENROLL_SPEECH_S);
        let packed: PackedAudioPayload | null = null;
        try {
          packed = await packSegments({ [rawLabel]: strided });
        } catch {
          packed = null;
        }
        const remappedSegs = packed?.segmentsBySpeaker[rawLabel];
        if (!packed?.wavBase64 || !remappedSegs || remappedSegs.length === 0) {
          audioPackFailed = true;
        } else if (!isCurrent()) {
          return {
            enrolled: false,
            speechSeconds: 0,
            synced: false,
          };
        } else if (client) {
          const preUploadMeeting = await getMeetingStateForEnrollmentDb(
            db,
            meetingId
          );
          if (
            !preUploadMeeting.exists ||
            isMeetingMarkedDiscarded(db, meetingId) ||
            preUploadMeeting.status === "recording"
          ) {
            return {
              enrolled: false,
              speechSeconds: 0,
              synced: false,
            };
          }

          try {
            const cloudRes = await client.upsertVoiceprintSamples({
              namespace,
              include_embeddings: true,
              samples: [
                {
                  source_id: meetingId,
                  source_kind: MOBILE_ENROLL_SOURCE_KIND,
                  speaker_label: rawLabel,
                  speaker_name: canonical,
                  audio_base64: packed.wavBase64,
                  segments: remappedSegs,
                  max_speech_seconds: MAX_ENROLL_SPEECH_S,
                  model: VOICEPRINT_MODEL,
                  ...contactFields,
                },
              ],
            });

            const postUploadMeeting = await getMeetingStateForEnrollmentDb(
              db,
              meetingId
            );
            const wasDiscarded =
              !postUploadMeeting.exists ||
              isMeetingMarkedDiscarded(db, meetingId) ||
              Boolean(shouldPersist && !shouldPersist());
            if (wasDiscarded) {
              for (const uploaded of cloudRes.samples) {
                if (uploaded.id) {
                  await scrubSampleForDeletedMeeting(
                    db,
                    client,
                    meetingId,
                    uploaded.id
                  );
                }
              }
              await deletePendingVoiceprintEnrollmentsForMeetingDb(db, meetingId);
              return {
                enrolled: false,
                speechSeconds: 0,
                synced: false,
              };
            }

            if ((cloudRes.namespace?.trim() ?? "") !== namespace) {
              throw new Error(
                `Voiceprint upload namespace mismatch: expected '${namespace}', got '${cloudRes.namespace}'.`
              );
            }

            if (!isCurrent()) {
              return {
                enrolled: false,
                speechSeconds: 0,
                synced: false,
              };
            }

            const sample = cloudRes.samples[0];
            let discardedDuringTx = false;
            const committed = await withSerializedTransaction(db, async () => {
              const txMeeting = await getMeetingStateForEnrollmentDb(
                db,
                meetingId
              );
              if (
                !txMeeting.exists ||
                isMeetingMarkedDiscarded(db, meetingId) ||
                Boolean(shouldPersist && !shouldPersist())
              ) {
                discardedDuringTx = true;
                await db.runAsync(
                  "DELETE FROM pending_voiceprint_enrollments WHERE meeting_id = ?",
                  [meetingId]
                );
                return false;
              }
              if (!isCurrent()) return false;
              const latestDbRev = await getSlotDesiredRevisionInTx(db, {
                ownerScope,
                namespace,
                model: sample?.model?.trim() || VOICEPRINT_MODEL,
                meetingId,
                sourceKind: MOBILE_ENROLL_SOURCE_KIND,
                rawSpeaker: rawLabel,
              });
              if (latestDbRev > dbDesiredRev) {
                return false;
              }
              for (const spk of cloudRes.speakers) {
                if ((spk.namespace?.trim() ?? "") === namespace) {
                  await upsertCloudSpeakerInTx(db, ownerScope, spk);
                }
              }
              if (
                sample &&
                (sample.namespace?.trim() ?? "") === namespace &&
                sample.embedding &&
                sample.embedding.length > 0
              ) {
                await upsertLocalVoiceprintInTx(db, {
                  speakerName: sample.speaker_name,
                  sourceId: meetingId,
                  sourceKind: MOBILE_ENROLL_SOURCE_KIND,
                  speakerLabel: rawLabel,
                  embedding: sample.embedding,
                  speechSeconds: sample.speech_seconds,
                  namespace,
                  model: sample.model?.trim() || VOICEPRINT_MODEL,
                  ownerScope,
                  cloudSampleId: sample.id,
                  speakerId: sample.speaker_id,
                  pendingUpload: false,
                  syncOrigin: "cloud",
                  cloudRevision: Number(sample.revision ?? 0),
                  desiredRevision: dbDesiredRev,
                  updatedAt: sample.updated_at,
                });
                await deletePendingVoiceprintEnrollmentInTx(db, {
                  ownerScope,
                  namespace,
                  meetingId,
                  rawSpeaker: rawLabel,
                  maxDesiredRevision: dbDesiredRev,
                });
                return true;
              }
              return false;
            });

            if (discardedDuringTx) {
              for (const uploaded of cloudRes.samples) {
                if (uploaded.id) {
                  await scrubSampleForDeletedMeeting(
                    db,
                    client,
                    meetingId,
                    uploaded.id
                  );
                }
              }
              return {
                enrolled: false,
                speechSeconds: 0,
                synced: false,
              };
            }

            if (committed && sample) {
              return {
                enrolled: true,
                speechSeconds: sample.speech_seconds,
                synced: true,
              };
            }
          } catch {
            // Cloud extraction/upload failed: keep durable pending intent queued
            // and fall through to reassign any existing cached embedding below.
          }
        }
      }

      // Fallback: if this `(ownerScope, namespace, model, meetingId, rawLabel)`
      // slot already has a cached embedding (e.g., offline re-rename, audio
      // unavailable, or audio packing returned empty/threw), reassign that
      // exact slot so ZERO orphan stays under the previous speaker name.
      if (existingSlot) {
        if (!isCurrent()) {
          return {
            enrolled: false,
            speechSeconds: 0,
            synced: false,
          };
        }

        const preFallbackMeeting = await getMeetingStateForEnrollmentDb(
          db,
          meetingId
        );
        if (
          !preFallbackMeeting.exists ||
          isMeetingMarkedDiscarded(db, meetingId) ||
          preFallbackMeeting.status === "recording"
        ) {
          return {
            enrolled: false,
            speechSeconds: 0,
            synced: false,
          };
        }

        let cloudUpdated = false;
        if (client) {
          try {
            const cloudRes = await client.upsertVoiceprintSamples({
              namespace,
              include_embeddings: false,
              samples: [
                {
                  source_id: meetingId,
                  source_kind: MOBILE_ENROLL_SOURCE_KIND,
                  speaker_label: rawLabel,
                  speaker_name: canonical,
                  embedding: existingSlot.embedding,
                  speech_seconds: existingSlot.speech_seconds,
                  model: existingSlot.model,
                  ...contactFields,
                },
              ],
            });

            const postFallbackMeeting = await getMeetingStateForEnrollmentDb(
              db,
              meetingId
            );
            const wasDiscarded =
              !postFallbackMeeting.exists ||
              isMeetingMarkedDiscarded(db, meetingId) ||
              Boolean(shouldPersist && !shouldPersist());
            if (wasDiscarded) {
              for (const uploaded of cloudRes.samples) {
                if (uploaded.id) {
                  await scrubSampleForDeletedMeeting(
                    db,
                    client,
                    meetingId,
                    uploaded.id
                  );
                }
              }
              await deletePendingVoiceprintEnrollmentsForMeetingDb(db, meetingId);
              return {
                enrolled: false,
                speechSeconds: 0,
                synced: false,
              };
            }

            if ((cloudRes.namespace?.trim() ?? "") !== namespace) {
              throw new Error(
                `Voiceprint upload namespace mismatch: expected '${namespace}', got '${cloudRes.namespace}'.`
              );
            }

            if (!isCurrent()) {
              return {
                enrolled: false,
                speechSeconds: 0,
                synced: false,
              };
            }

            const sample = cloudRes.samples[0];
            let discardedDuringTx = false;
            const committed = await withSerializedTransaction(db, async () => {
              const txMeeting = await getMeetingStateForEnrollmentDb(
                db,
                meetingId
              );
              if (
                !txMeeting.exists ||
                isMeetingMarkedDiscarded(db, meetingId) ||
                Boolean(shouldPersist && !shouldPersist())
              ) {
                discardedDuringTx = true;
                await db.runAsync(
                  "DELETE FROM pending_voiceprint_enrollments WHERE meeting_id = ?",
                  [meetingId]
                );
                return false;
              }
              if (!isCurrent()) return false;
              const latestDbRev = await getSlotDesiredRevisionInTx(db, {
                ownerScope,
                namespace,
                model: existingSlot.model,
                meetingId,
                sourceKind: MOBILE_ENROLL_SOURCE_KIND,
                rawSpeaker: rawLabel,
              });
              if (latestDbRev > dbDesiredRev) {
                return false;
              }
              for (const spk of cloudRes.speakers) {
                if ((spk.namespace?.trim() ?? "") === namespace) {
                  await upsertCloudSpeakerInTx(db, ownerScope, spk);
                }
              }
              await upsertLocalVoiceprintInTx(db, {
                speakerName: sample?.speaker_name ?? canonical,
                sourceId: meetingId,
                sourceKind: MOBILE_ENROLL_SOURCE_KIND,
                speakerLabel: rawLabel,
                embedding: existingSlot.embedding,
                speechSeconds:
                  sample?.speech_seconds ?? existingSlot.speech_seconds,
                namespace,
                model: sample?.model?.trim() || existingSlot.model,
                ownerScope,
                cloudSampleId: sample?.id ?? existingSlot.cloud_sample_id,
                speakerId: sample?.speaker_id ?? null,
                pendingUpload: false,
                syncOrigin: "cloud",
                cloudRevision: Number(
                  sample?.revision ?? existingSlot.cloud_revision
                ),
                desiredRevision: dbDesiredRev,
                updatedAt: sample?.updated_at,
              });
              // When audio packing failed/returned empty, keep the durable intent
              // queued so a later sync can retry fresh audio extraction.
              if (!audioPackFailed) {
                await deletePendingVoiceprintEnrollmentInTx(db, {
                  ownerScope,
                  namespace,
                  meetingId,
                  rawSpeaker: rawLabel,
                  maxDesiredRevision: dbDesiredRev,
                });
              }
              return true;
            });

            if (discardedDuringTx) {
              for (const uploaded of cloudRes.samples) {
                if (uploaded.id) {
                  await scrubSampleForDeletedMeeting(
                    db,
                    client,
                    meetingId,
                    uploaded.id
                  );
                }
              }
              return {
                enrolled: false,
                speechSeconds: 0,
                synced: false,
              };
            }

            if (committed) {
              cloudUpdated = true;
            }
          } catch {
            cloudUpdated = false;
          }
        }

        if (!cloudUpdated && isCurrent()) {
          await withSerializedTransaction(db, async () => {
            const txMeeting = await getMeetingStateForEnrollmentDb(
              db,
              meetingId
            );
            if (!txMeeting.exists || isMeetingMarkedDiscarded(db, meetingId)) {
              return;
            }
            if (!isCurrent()) return;
            const latestDbRev = await getSlotDesiredRevisionInTx(db, {
              ownerScope,
              namespace,
              model: existingSlot.model,
              meetingId,
              sourceKind: MOBILE_ENROLL_SOURCE_KIND,
              rawSpeaker: rawLabel,
            });
            if (latestDbRev > dbDesiredRev) {
              return;
            }
            await upsertLocalVoiceprintInTx(db, {
              speakerName: canonical,
              sourceId: meetingId,
              sourceKind: MOBILE_ENROLL_SOURCE_KIND,
              speakerLabel: rawLabel,
              embedding: existingSlot.embedding,
              speechSeconds: existingSlot.speech_seconds,
              namespace,
              model: existingSlot.model,
              ownerScope,
              cloudSampleId: existingSlot.cloud_sample_id,
              speakerId: null,
              pendingUpload: ownerScope.length > 0,
              syncOrigin:
                ownerScope.length > 0 ? "local_enrolled" : "local_only",
              cloudRevision: existingSlot.cloud_revision,
              desiredRevision: dbDesiredRev,
            });
          });
        }

        return {
          enrolled: true,
          speechSeconds: existingSlot.speech_seconds,
          synced: cloudUpdated,
        };
      }

      return {
        enrolled: false,
        speechSeconds: 0,
        synced: false,
      };
    });

    if (slotOutcome.enrolled) {
      enrolledCount += 1;
      totalSpeechSeconds += slotOutcome.speechSeconds;
      enrolledLabels.push(rawLabel);
    }
    if (slotOutcome.synced) {
      syncedToCloud = true;
    }
  }

  // Even when a turn had <4s speech, persist linked contact metadata to the
  // cloud speaker record when picked from Phone Contacts (skipped while active
  // live recording is deferred or meeting was deleted/discarded).
  if (
    !effectiveDeferCloudUpload &&
    enrolledCount === 0 &&
    client &&
    hasContactMetadata(contact) &&
    !isMeetingMarkedDiscarded(db, meetingId) &&
    (!shouldPersist || shouldPersist())
  ) {
    const contactMeetingState = await getMeetingStateForEnrollmentDb(
      db,
      meetingId
    );
    if (
      contactMeetingState.exists &&
      contactMeetingState.status !== "recording" &&
      !isMeetingMarkedDiscarded(db, meetingId)
    ) {
      try {
        const speaker = await client.upsertVoiceprintSpeaker({
          namespace,
          display_name: canonical,
          ...contactFields,
        });
        if (
          !isMeetingMarkedDiscarded(db, meetingId) &&
          (!shouldPersist || shouldPersist())
        ) {
          await upsertCloudSpeakerDb(db, speaker, ownerScope);
          syncedToCloud = true;
        }
      } catch {
        // Non-fatal offline; speaker name is still saved on the meeting transcript.
      }
    }
  }

  return {
    enrolled: enrolledCount > 0,
    speechSeconds: totalSpeechSeconds,
    syncedToCloud,
    speakerLabels: enrolledLabels,
    queued: queuedCount > 0,
  };
}

/**
 * Guarantee zero voiceprints survive a discarded recording:
 * 1. Marks `meetingId` discarded, invalidates in-flight slot tickets, deletes
 *    the `meetings` row, and purges `pending_voiceprint_enrollments` immediately
 *    so any in-flight enrollment or background sync upload sees `!meetingState.exists`.
 * 2. Serializes with every active slot queue for `meetingId` so in-flight uploads
 *    finish and scrub any raced cloud samples before cleanup completes.
 * 3. Deletes any already-uploaded cloud samples belonging strictly to `client.ownerScope`
 *    via `DELETE /v1/voiceprints/samples/{cloud_sample_id}` (never another owner's IDs).
 * 4. Deletes local `voiceprints` rows for `source_id = meetingId` within scope.
 */
export async function cleanupDiscardedMeetingVoiceprintsCore(
  db: SqliteDatabaseLike,
  params: {
    client: VoiceApiClient | null;
    meetingId: string;
  }
): Promise<DiscardVoiceprintCleanupResult> {
  const { client, meetingId } = params;
  markMeetingDiscarded(db, meetingId);
  await deleteMeetingRowIfPresent(db, meetingId);
  await deletePendingVoiceprintEnrollmentsForMeetingDb(db, meetingId);

  const drainMeetingSlots = async () => {
    const activeStates = getActiveSlotStatesForMeeting(db, meetingId);
    if (activeStates.length > 0) {
      await enqueueOnSlotStates(activeStates, async () => {});
    }
  };
  await drainMeetingSlots();
  await drainMeetingSlots();

  const ownerScope = client?.ownerScope?.trim() ?? "";
  const cloudSampleIds =
    client && ownerScope
      ? await listCloudSampleIdsForMeetingDb(db, meetingId, ownerScope)
      : [];
  await deletePendingVoiceprintEnrollmentsForMeetingDb(db, meetingId);

  const deletedSet = new Set<string>();
  const failedSet = new Set<string>();
  const scrubbedBucket = ownerScope
    ? dbDiscardedMeetings.get(db)?.get(meetingId)?.scrubbedByOwner.get(ownerScope)
    : undefined;
  if (scrubbedBucket) {
    for (const id of scrubbedBucket.deleted) deletedSet.add(id);
    for (const id of scrubbedBucket.failed) failedSet.add(id);
  }

  const sampleIdsToDelete = new Set<string>(cloudSampleIds);
  for (const id of failedSet) {
    sampleIdsToDelete.add(id);
  }

  if (client && ownerScope && sampleIdsToDelete.size > 0) {
    await Promise.all(
      [...sampleIdsToDelete].map(async (sampleId) => {
        if (deletedSet.has(sampleId)) {
          return;
        }
        try {
          await client.deleteVoiceprintSample(sampleId);
          await deletePendingSampleDeletionDb(db, ownerScope, sampleId);
          deletedSet.add(sampleId);
          failedSet.delete(sampleId);
        } catch (err) {
          if (isAlreadyDeletedCloudError(err)) {
            await deletePendingSampleDeletionDb(db, ownerScope, sampleId);
            deletedSet.add(sampleId);
            failedSet.delete(sampleId);
          } else {
            await enqueuePendingSampleDeletionDb(db, {
              ownerScope,
              sampleId,
              meetingId,
            });
            failedSet.add(sampleId);
          }
        }
      })
    );
  }

  await withSerializedWrite(db, async () => {
    if (ownerScope) {
      await db.runAsync(
        "DELETE FROM voiceprints WHERE source_id = ? AND (owner_scope = ? OR owner_scope = '')",
        [meetingId, ownerScope]
      );
    } else {
      await db.runAsync("DELETE FROM voiceprints WHERE source_id = ?", [
        meetingId,
      ]);
    }
  });

  return {
    deletedCloudSampleIds: [...deletedSet],
    failedCloudSampleIds: [...failedSet],
  };
}

export async function renameCloudSpeakerCore(
  db: SqliteDatabaseLike,
  client: VoiceApiClient,
  speakerId: string,
  newDisplayName: string,
  expectedRevision?: number
): Promise<VoiceprintSpeakerView> {
  const updated = await client.updateVoiceprintSpeaker(speakerId, {
    display_name: newDisplayName.trim(),
    ...(expectedRevision !== undefined
      ? { expected_revision: expectedRevision }
      : {}),
  });
  await upsertCloudSpeakerDb(db, updated, client.ownerScope);
  return updated;
}

export async function updateCloudSpeakerMetadataCore(
  db: SqliteDatabaseLike,
  client: VoiceApiClient,
  speakerId: string,
  patch: VoiceprintSpeakerUpdateRequest
): Promise<VoiceprintSpeakerView> {
  const updated = await client.updateVoiceprintSpeaker(speakerId, patch);
  await upsertCloudSpeakerDb(db, updated, client.ownerScope);
  return updated;
}

export async function mergeCloudSpeakersCore(
  db: SqliteDatabaseLike,
  client: VoiceApiClient,
  targetSpeakerId: string,
  sourceSpeakerId: string
): Promise<VoiceprintSpeakerMergeResponse> {
  const merged = await client.mergeVoiceprintSpeaker(
    targetSpeakerId,
    sourceSpeakerId
  );
  await applySpeakerMergeLocalDb(
    db,
    merged.speaker,
    sourceSpeakerId,
    client.ownerScope
  );
  if (merged.superseded_sample_count > 0) {
    await syncCloudVoiceprintsCore(db, client, {
      namespace: merged.speaker.namespace,
    });
  }
  return merged;
}

export async function deleteCloudSpeakerCore(
  db: SqliteDatabaseLike,
  client: VoiceApiClient,
  speakerId: string
): Promise<VoiceprintSpeakerDeleteResponse> {
  const deleted = await client.deleteVoiceprintSpeaker(speakerId);
  await deleteCloudSpeakerLocalDb(db, speakerId, client.ownerScope);
  return deleted;
}

export async function deleteCloudSampleCore(
  db: SqliteDatabaseLike,
  client: VoiceApiClient,
  sampleId: string
): Promise<VoiceprintSampleDeleteResponse> {
  const deleted = await client.deleteVoiceprintSample(sampleId);
  await deleteCloudSampleLocalDb(db, sampleId, client.ownerScope);
  return deleted;
}
