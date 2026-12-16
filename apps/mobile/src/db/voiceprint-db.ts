/**
 * Pure SQLite operations for transcripts cluster-rename preservation,
 * namespace- and owner-scoped cloud voiceprints, immutable tombstone sync,
 * and durable offline enrollment intents.
 * Accepts any SqliteDatabaseLike so both expo-sqlite and bun:sqlite tests run
 * the exact same SQL through `withSerializedTransaction`.
 */

import {
  DEFAULT_VOICEPRINT_NAMESPACE,
  VOICEPRINT_MODEL,
  type StoredVoiceprintRow,
  type SyncedVoiceprintSample,
  type VoiceprintGalleryResponse,
  type VoiceprintSampleView,
  type VoiceprintSpeakerView,
} from "@peacockery-meetily/shared";

import {
  withSerializedTransaction,
  withSerializedWrite,
  type SqliteDatabaseLike,
} from "./schema-sql";

export interface VoiceprintSyncState {
  owner_scope: string;
  namespace: string;
  cursor_revision: number | null;
  cursor: string | null;
  last_synced_at: string | null;
}

export interface VoiceprintSummary {
  id: string | null;
  namespace: string;
  speaker_name: string;
  aliases: string[];
  email: string | null;
  company: string | null;
  phone: string | null;
  contact_ref: string | null;
  notes: string | null;
  sample_count: number;
  total_speech_seconds: number;
  is_seeded: boolean;
  is_cloud: boolean;
  revision?: number | null;
  updated_at: string | null;
}

export interface VoiceprintSummaryList {
  totalSamples: number;
  speakerCount: number;
  seededCount: number;
  localCount: number;
  cloudCount: number;
  speakers: VoiceprintSummary[];
}

export interface UnsyncedLocalVoiceprintRow {
  id: string;
  speaker_name: string;
  model: string;
  source_id: string;
  source_kind: string;
  speaker_label: string;
  embedding: number[];
  speech_seconds: number;
  namespace: string;
  owner_scope: string;
  cloud_sample_id: string | null;
  speaker_id: string | null;
  desired_revision: number;
  updated_at: string;
}

export interface LocalVoiceprintSlotRow {
  id: string;
  speaker_name: string;
  model: string;
  source_id: string;
  source_kind: string;
  speaker_label: string;
  embedding: number[];
  speech_seconds: number;
  namespace: string;
  owner_scope: string;
  cloud_sample_id: string | null;
  speaker_id: string | null;
  pending_upload: boolean;
  sync_origin: string;
  cloud_revision: number;
  desired_revision: number;
}

export interface PendingVoiceprintEnrollmentRow {
  id: string;
  owner_scope: string;
  namespace: string;
  meeting_id: string;
  raw_speaker: string;
  display_name: string;
  audio_path: string | null;
  contact_json: string | null;
  desired_revision: number;
  created_at: string;
  updated_at: string;
}

export interface MeetingEnrollmentState {
  exists: boolean;
  audioPath: string | null;
  status: string;
}

export interface EnrollmentTranscriptTurn {
  speaker: string | null;
  raw_speaker: string | null;
  transcript: string;
  audio_start_time: number;
  audio_end_time: number;
}

function parseAliasesJson(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is string =>
        typeof item === "string" && item.trim().length > 0
    );
  } catch {
    return [];
  }
}

function parseEmbeddingJson(raw: string): number[] | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) {
      return null;
    }
    const nums: number[] = [];
    for (const item of parsed) {
      if (typeof item !== "number" || !Number.isFinite(item)) {
        return null;
      }
      nums.push(item);
    }
    return nums;
  } catch {
    return null;
  }
}

/**
 * Validate that a gallery response and every speaker/sample row strictly match
 * the expected namespace before any SQLite mutation runs.
 */
export function validateGalleryNamespace(
  gallery: VoiceprintGalleryResponse,
  expectedNamespace?: string
): string {
  const galleryNs = gallery.namespace?.trim() ?? "";
  if (!galleryNs) {
    throw new Error("Voiceprint gallery response is missing namespace.");
  }
  const targetNs =
    expectedNamespace !== undefined ? expectedNamespace.trim() : galleryNs;
  if (!targetNs) {
    throw new Error("Expected voiceprint gallery namespace is empty.");
  }
  if (galleryNs !== targetNs) {
    throw new Error(
      `Voiceprint gallery namespace mismatch: expected '${targetNs}', got '${galleryNs}'.`
    );
  }
  for (const speaker of gallery.speakers) {
    const spNs = speaker.namespace?.trim() ?? "";
    if (spNs !== targetNs) {
      throw new Error(
        `Voiceprint gallery speaker '${speaker.id}' namespace mismatch: expected '${targetNs}', got '${speaker.namespace}'.`
      );
    }
  }
  for (const sample of gallery.samples) {
    const smpNs = sample.namespace?.trim() ?? "";
    if (smpNs !== targetNs) {
      throw new Error(
        `Voiceprint gallery sample '${sample.id}' namespace mismatch: expected '${targetNs}', got '${sample.namespace}'.`
      );
    }
  }
  return targetNs;
}

/**
 * Rename a display speaker in a meeting WITHOUT erasing `raw_speaker`, and
 * return the distinct `raw_speaker` cluster labels affected so voiceprint
 * enrollment keys on `(meetingId, rawSpeaker)` with zero orphan samples.
 */
export async function renameSpeakerInMeetingDb(
  db: SqliteDatabaseLike,
  meetingId: string,
  oldDisplaySpeaker: string,
  newDisplaySpeaker: string
): Promise<string[]> {
  const nextName = newDisplaySpeaker.trim();
  if (!nextName) {
    return [];
  }

  return withSerializedTransaction(db, async () => {
    const rawRows = await db.getAllAsync<{ raw_label: string }>(
      `SELECT DISTINCT COALESCE(NULLIF(TRIM(raw_speaker), ''), speaker) AS raw_label
         FROM transcripts
        WHERE meeting_id = ?
          AND speaker = ?
          AND COALESCE(NULLIF(TRIM(raw_speaker), ''), speaker) IS NOT NULL`,
      [meetingId, oldDisplaySpeaker]
    );
    const affectedRawSpeakers = rawRows
      .map((row) => row.raw_label.trim())
      .filter((label) => label.length > 0);

    // Ensure raw_speaker is populated on affected rows before overwriting speaker.
    await db.runAsync(
      `UPDATE transcripts
          SET raw_speaker = COALESCE(NULLIF(TRIM(raw_speaker), ''), speaker),
              speaker = ?
        WHERE meeting_id = ? AND speaker = ?`,
      [nextName, meetingId, oldDisplaySpeaker]
    );

    return affectedRawSpeakers;
  });
}

// ---------------------------------------------------------------------------
// Sync State (scoped strictly by (owner_scope, namespace))
// ---------------------------------------------------------------------------

export async function getVoiceprintSyncStateDb(
  db: SqliteDatabaseLike,
  namespace: string,
  ownerScope = ""
): Promise<VoiceprintSyncState | null> {
  const row = await db.getFirstAsync<VoiceprintSyncState>(
    `SELECT owner_scope, namespace, cursor_revision, cursor, last_synced_at
       FROM voiceprint_sync_state
      WHERE owner_scope = ? AND namespace = ?`,
    [ownerScope, namespace]
  );
  return row ?? null;
}

export async function setVoiceprintSyncStateInTx(
  db: SqliteDatabaseLike,
  ownerScope: string,
  namespace: string,
  cursorRevision: number | null,
  cursor: string | null,
  lastSyncedAt: string
): Promise<void> {
  await db.runAsync(
    `INSERT INTO voiceprint_sync_state (
       owner_scope, namespace, cursor_revision, cursor, last_synced_at
     )
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(owner_scope, namespace) DO UPDATE SET
       cursor_revision = excluded.cursor_revision,
       cursor = excluded.cursor,
       last_synced_at = excluded.last_synced_at`,
    [ownerScope, namespace, cursorRevision, cursor, lastSyncedAt]
  );
}

export async function setVoiceprintSyncStateDb(
  db: SqliteDatabaseLike,
  namespace: string,
  cursorRevision: number | null,
  cursor: string | null,
  lastSyncedAt: string,
  ownerScope = ""
): Promise<void> {
  await withSerializedWrite(db, () =>
    setVoiceprintSyncStateInTx(
      db,
      ownerScope,
      namespace,
      cursorRevision,
      cursor,
      lastSyncedAt
    )
  );
}

export async function clearVoiceprintSyncStateDb(
  db: SqliteDatabaseLike,
  namespace: string,
  ownerScope = ""
): Promise<void> {
  await withSerializedWrite(db, async () => {
    await db.runAsync(
      "DELETE FROM voiceprint_sync_state WHERE owner_scope = ? AND namespace = ?",
      [ownerScope, namespace]
    );
  });
}

// ---------------------------------------------------------------------------
// Internal In-Transaction Cloud Speakers & Samples Helpers
// (Caller MUST hold `withSerializedTransaction`)
// ---------------------------------------------------------------------------

async function refreshSpeakerLocalCountsInTx(
  db: SqliteDatabaseLike,
  ownerScope: string,
  speakerId: string,
  namespace?: string
): Promise<void> {
  if (namespace) {
    const stats = await db.getFirstAsync<{ cnt: number; secs: number }>(
      `SELECT COUNT(*) AS cnt, COALESCE(SUM(speech_seconds), 0) AS secs
         FROM voiceprints
        WHERE owner_scope = ? AND namespace = ? AND speaker_id = ?`,
      [ownerScope, namespace, speakerId]
    );
    await db.runAsync(
      `UPDATE voiceprint_speakers
          SET sample_count = ?, speech_seconds = ?
        WHERE owner_scope = ? AND namespace = ? AND id = ?`,
      [stats?.cnt ?? 0, stats?.secs ?? 0, ownerScope, namespace, speakerId]
    );
    return;
  }
  const stats = await db.getFirstAsync<{ cnt: number; secs: number }>(
    `SELECT COUNT(*) AS cnt, COALESCE(SUM(speech_seconds), 0) AS secs
       FROM voiceprints
      WHERE owner_scope = ? AND speaker_id = ?`,
    [ownerScope, speakerId]
  );
  await db.runAsync(
    `UPDATE voiceprint_speakers
        SET sample_count = ?, speech_seconds = ?
      WHERE owner_scope = ? AND id = ?`,
    [stats?.cnt ?? 0, stats?.secs ?? 0, ownerScope, speakerId]
  );
}

export async function deleteCloudSpeakerLocalInTx(
  db: SqliteDatabaseLike,
  ownerScope: string,
  speakerId: string,
  maxRevision?: number,
  namespace?: string
): Promise<void> {
  if (namespace) {
    if (maxRevision !== undefined) {
      await db.runAsync(
        `DELETE FROM voiceprints
          WHERE owner_scope = ?
            AND namespace = ?
            AND speaker_id = ?
            AND pending_upload = 0
            AND cloud_revision <= ?
            AND NOT EXISTS (
              SELECT 1 FROM pending_voiceprint_enrollments AS p
               WHERE p.owner_scope = voiceprints.owner_scope
                 AND p.namespace = voiceprints.namespace
                 AND p.meeting_id = voiceprints.source_id
                 AND p.raw_speaker = voiceprints.speaker_label
            )`,
        [ownerScope, namespace, speakerId, maxRevision]
      );
      await db.runAsync(
        `DELETE FROM voiceprint_speakers
          WHERE owner_scope = ? AND namespace = ? AND id = ? AND revision <= ?`,
        [ownerScope, namespace, speakerId, maxRevision]
      );
    } else {
      await db.runAsync(
        `DELETE FROM voiceprints
          WHERE owner_scope = ?
            AND namespace = ?
            AND speaker_id = ?
            AND pending_upload = 0
            AND NOT EXISTS (
              SELECT 1 FROM pending_voiceprint_enrollments AS p
               WHERE p.owner_scope = voiceprints.owner_scope
                 AND p.namespace = voiceprints.namespace
                 AND p.meeting_id = voiceprints.source_id
                 AND p.raw_speaker = voiceprints.speaker_label
            )`,
        [ownerScope, namespace, speakerId]
      );
      await db.runAsync(
        "DELETE FROM voiceprint_speakers WHERE owner_scope = ? AND namespace = ? AND id = ?",
        [ownerScope, namespace, speakerId]
      );
    }
    return;
  }

  if (maxRevision !== undefined) {
    await db.runAsync(
      `DELETE FROM voiceprints
        WHERE owner_scope = ?
          AND speaker_id = ?
          AND pending_upload = 0
          AND cloud_revision <= ?
          AND NOT EXISTS (
            SELECT 1 FROM pending_voiceprint_enrollments AS p
             WHERE p.owner_scope = voiceprints.owner_scope
               AND p.namespace = voiceprints.namespace
               AND p.meeting_id = voiceprints.source_id
               AND p.raw_speaker = voiceprints.speaker_label
          )`,
      [ownerScope, speakerId, maxRevision]
    );
    await db.runAsync(
      `DELETE FROM voiceprint_speakers
        WHERE owner_scope = ? AND id = ? AND revision <= ?`,
      [ownerScope, speakerId, maxRevision]
    );
  } else {
    await db.runAsync(
      `DELETE FROM voiceprints
        WHERE owner_scope = ?
          AND speaker_id = ?
          AND pending_upload = 0
          AND NOT EXISTS (
            SELECT 1 FROM pending_voiceprint_enrollments AS p
             WHERE p.owner_scope = voiceprints.owner_scope
               AND p.namespace = voiceprints.namespace
               AND p.meeting_id = voiceprints.source_id
               AND p.raw_speaker = voiceprints.speaker_label
          )`,
      [ownerScope, speakerId]
    );
    await db.runAsync(
      "DELETE FROM voiceprint_speakers WHERE owner_scope = ? AND id = ?",
      [ownerScope, speakerId]
    );
  }
}

export async function upsertCloudSpeakerInTx(
  db: SqliteDatabaseLike,
  ownerScope: string,
  speaker: VoiceprintSpeakerView
): Promise<void> {
  const speakerRev = Number(speaker.revision ?? 0);
  if (speaker.deleted_at !== null) {
    await deleteCloudSpeakerLocalInTx(
      db,
      ownerScope,
      speaker.id,
      speakerRev,
      speaker.namespace
    );
    return;
  }

  await db.runAsync(
    `INSERT INTO voiceprint_speakers (
       owner_scope, id, namespace, display_name, aliases_json, email, company,
       phone, contact_ref, notes, sample_count, speech_seconds, revision,
       updated_at, deleted_at
     )
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
     ON CONFLICT(owner_scope, id) DO UPDATE SET
       namespace = excluded.namespace,
       display_name = excluded.display_name,
       aliases_json = excluded.aliases_json,
       email = excluded.email,
       company = excluded.company,
       phone = excluded.phone,
       contact_ref = excluded.contact_ref,
       notes = excluded.notes,
       sample_count = excluded.sample_count,
       speech_seconds = excluded.speech_seconds,
       revision = excluded.revision,
       updated_at = excluded.updated_at,
       deleted_at = NULL
     WHERE voiceprint_speakers.namespace = excluded.namespace
       AND voiceprint_speakers.revision <= excluded.revision`,
    [
      ownerScope,
      speaker.id,
      speaker.namespace,
      speaker.display_name,
      JSON.stringify(speaker.aliases ?? []),
      speaker.email ?? null,
      speaker.company ?? null,
      speaker.phone ?? null,
      speaker.contact_ref ?? null,
      speaker.notes ?? null,
      speaker.sample_count ?? 0,
      speaker.speech_seconds ?? 0,
      speakerRev,
      speaker.updated_at,
    ]
  );

  // Propagate cloud display_name updates ONLY to non-pending local rows in the
  // same namespace that do not have an active pending local enrollment.
  await db.runAsync(
    `UPDATE voiceprints
        SET speaker_name = ?
      WHERE owner_scope = ?
        AND namespace = ?
        AND speaker_id = ?
        AND pending_upload = 0
        AND speaker_name != ?
        AND NOT EXISTS (
          SELECT 1 FROM pending_voiceprint_enrollments AS p
           WHERE p.owner_scope = voiceprints.owner_scope
             AND p.namespace = voiceprints.namespace
             AND p.meeting_id = voiceprints.source_id
             AND p.raw_speaker = voiceprints.speaker_label
        )`,
    [
      speaker.display_name,
      ownerScope,
      speaker.namespace,
      speaker.id,
      speaker.display_name,
    ]
  );
}

/**
 * Delete a tombstoned cloud sample STRICTLY by immutable `cloud_sample_id`
 * scoped to `(owner_scope, namespace)` when namespace is provided (NEVER
 * `OR slot = ...`) and guard with `cloud_revision <= maxRevision` plus
 * pending-local-rename protection so an older tombstone can NEVER delete
 * a newer replacement sample or another namespace's row.
 */
export async function deleteCloudSampleLocalInTx(
  db: SqliteDatabaseLike,
  ownerScope: string,
  sampleId: string,
  maxRevision?: number,
  fallbackSpeakerId?: string | null,
  namespace?: string
): Promise<void> {
  const existing = namespace
    ? await db.getFirstAsync<{ speaker_id: string | null }>(
        `SELECT speaker_id
           FROM voiceprints
          WHERE owner_scope = ? AND namespace = ? AND cloud_sample_id = ?`,
        [ownerScope, namespace, sampleId]
      )
    : await db.getFirstAsync<{ speaker_id: string | null }>(
        `SELECT speaker_id
           FROM voiceprints
          WHERE owner_scope = ? AND cloud_sample_id = ?`,
        [ownerScope, sampleId]
      );

  if (namespace) {
    if (maxRevision !== undefined) {
      await db.runAsync(
        `DELETE FROM voiceprints
          WHERE owner_scope = ?
            AND namespace = ?
            AND cloud_sample_id = ?
            AND pending_upload = 0
            AND cloud_revision <= ?
            AND NOT EXISTS (
              SELECT 1 FROM pending_voiceprint_enrollments AS p
               WHERE p.owner_scope = voiceprints.owner_scope
                 AND p.namespace = voiceprints.namespace
                 AND p.meeting_id = voiceprints.source_id
                 AND p.raw_speaker = voiceprints.speaker_label
            )`,
        [ownerScope, namespace, sampleId, maxRevision]
      );
    } else {
      await db.runAsync(
        `DELETE FROM voiceprints
          WHERE owner_scope = ? AND namespace = ? AND cloud_sample_id = ?`,
        [ownerScope, namespace, sampleId]
      );
    }
  } else if (maxRevision !== undefined) {
    await db.runAsync(
      `DELETE FROM voiceprints
        WHERE owner_scope = ?
          AND cloud_sample_id = ?
          AND pending_upload = 0
          AND cloud_revision <= ?
          AND NOT EXISTS (
            SELECT 1 FROM pending_voiceprint_enrollments AS p
             WHERE p.owner_scope = voiceprints.owner_scope
               AND p.namespace = voiceprints.namespace
               AND p.meeting_id = voiceprints.source_id
               AND p.raw_speaker = voiceprints.speaker_label
          )`,
      [ownerScope, sampleId, maxRevision]
    );
  } else {
    await db.runAsync(
      `DELETE FROM voiceprints
        WHERE owner_scope = ? AND cloud_sample_id = ?`,
      [ownerScope, sampleId]
    );
  }

  const affectedSpeakerId = existing?.speaker_id ?? fallbackSpeakerId ?? null;
  if (affectedSpeakerId) {
    await refreshSpeakerLocalCountsInTx(
      db,
      ownerScope,
      affectedSpeakerId,
      namespace
    );
  }
}

export async function upsertCloudSampleInTx(
  db: SqliteDatabaseLike,
  ownerScope: string,
  sample: VoiceprintSampleView
): Promise<void> {
  const sampleRev = Number(sample.revision ?? 0);
  if (sample.deleted_at !== null) {
    await deleteCloudSampleLocalInTx(
      db,
      ownerScope,
      sample.id,
      sampleRev,
      sample.speaker_id,
      sample.namespace
    );
    return;
  }

  if (!Array.isArray(sample.embedding) || sample.embedding.length === 0) {
    return;
  }

  const model = sample.model?.trim() || VOICEPRINT_MODEL;

  // Protect slots that have an active pending local enrollment intent so an
  // older or concurrent cloud delta never overwrites an unpushed local rename.
  const pendingIntent = await db.getFirstAsync<{ id: string }>(
    `SELECT id
       FROM pending_voiceprint_enrollments
      WHERE owner_scope = ?
        AND namespace = ?
        AND meeting_id = ?
        AND raw_speaker = ?`,
    [ownerScope, sample.namespace, sample.source_id, sample.speaker_label]
  );
  if (pendingIntent) {
    return;
  }

  const existingSlot = await db.getFirstAsync<{
    pending_upload: number;
    cloud_revision: number;
  }>(
    `SELECT pending_upload, cloud_revision
       FROM voiceprints
      WHERE owner_scope = ?
        AND namespace = ?
        AND model = ?
        AND source_id = ?
        AND source_kind = ?
        AND speaker_label = ?`,
    [
      ownerScope,
      sample.namespace,
      model,
      sample.source_id,
      sample.source_kind,
      sample.speaker_label,
    ]
  );
  if (
    existingSlot &&
    (existingSlot.pending_upload === 1 ||
      Number(existingSlot.cloud_revision ?? 0) > sampleRev)
  ) {
    return;
  }

  // Clean up any stale row carrying the same cloud_sample_id under a different slot
  // strictly within the SAME `(owner_scope, namespace)`.
  await db.runAsync(
    `DELETE FROM voiceprints
      WHERE owner_scope = ?
        AND namespace = ?
        AND cloud_sample_id = ?
        AND pending_upload = 0
        AND cloud_revision <= ?
        AND NOT (
          model = ?
          AND source_id = ?
          AND source_kind = ?
          AND speaker_label = ?
        )`,
    [
      ownerScope,
      sample.namespace,
      sample.id,
      sampleRev,
      model,
      sample.source_id,
      sample.source_kind,
      sample.speaker_label,
    ]
  );

  const rowId = `cloud:${ownerScope}:${sample.namespace}:${sample.id}`;
  await db.runAsync(
    `INSERT INTO voiceprints (
       id, speaker_name, model, source_id, source_kind, speaker_label,
       embedding_json, speech_seconds, is_seeded, updated_at,
       cloud_sample_id, speaker_id, namespace, owner_scope,
       pending_upload, sync_origin, cloud_revision, desired_revision
     )
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, 0, 'cloud', ?, 0)
     ON CONFLICT(owner_scope, namespace, model, source_id, source_kind, speaker_label) DO UPDATE SET
       speaker_name = excluded.speaker_name,
       embedding_json = excluded.embedding_json,
       speech_seconds = excluded.speech_seconds,
       updated_at = excluded.updated_at,
       cloud_sample_id = excluded.cloud_sample_id,
       speaker_id = excluded.speaker_id,
       pending_upload = 0,
       sync_origin = 'cloud',
       cloud_revision = excluded.cloud_revision
     WHERE voiceprints.pending_upload = 0
       AND voiceprints.cloud_revision <= excluded.cloud_revision`,
    [
      rowId,
      sample.speaker_name.trim(),
      model,
      sample.source_id,
      sample.source_kind,
      sample.speaker_label,
      JSON.stringify(sample.embedding),
      sample.speech_seconds ?? 0,
      sample.updated_at,
      sample.id,
      sample.speaker_id,
      sample.namespace,
      ownerScope,
      sampleRev,
    ]
  );
}

export async function upsertLocalVoiceprintInTx(
  db: SqliteDatabaseLike,
  input: {
    speakerName: string;
    sourceId: string;
    sourceKind?: string;
    speakerLabel: string;
    embedding: number[];
    speechSeconds: number;
    namespace?: string;
    model?: string;
    ownerScope?: string;
    cloudSampleId?: string | null;
    speakerId?: string | null;
    pendingUpload?: boolean;
    syncOrigin?: string;
    cloudRevision?: number;
    desiredRevision?: number;
    updatedAt?: string;
  }
): Promise<void> {
  const kind = input.sourceKind ?? "mobile_meeting";
  const namespace = input.namespace ?? DEFAULT_VOICEPRINT_NAMESPACE;
  const model = input.model ?? VOICEPRINT_MODEL;
  const ownerScope = input.ownerScope ?? "";
  const cloudSampleId = input.cloudSampleId ?? null;
  const pendingUpload =
    input.pendingUpload !== undefined
      ? input.pendingUpload
        ? 1
        : 0
      : cloudSampleId === null && ownerScope.length > 0
        ? 1
        : 0;
  const syncOrigin =
    input.syncOrigin ??
    (cloudSampleId
      ? "cloud"
      : ownerScope.length > 0
        ? "local_enrolled"
        : "local_only");
  const cloudRevision = input.cloudRevision ?? 0;
  const desiredRevision = input.desiredRevision ?? 0;
  const updatedAt = input.updatedAt ?? new Date().toISOString();
  const id = `local:${ownerScope}:${namespace}:${model}:${kind}:${input.sourceId}:${input.speakerLabel}`;

  await db.runAsync(
    `INSERT INTO voiceprints (
       id, speaker_name, model, source_id, source_kind, speaker_label,
       embedding_json, speech_seconds, is_seeded, updated_at,
       cloud_sample_id, speaker_id, namespace, owner_scope,
       pending_upload, sync_origin, cloud_revision, desired_revision
     )
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(owner_scope, namespace, model, source_id, source_kind, speaker_label) DO UPDATE SET
       speaker_name = excluded.speaker_name,
       embedding_json = excluded.embedding_json,
       speech_seconds = excluded.speech_seconds,
       is_seeded = 0,
       updated_at = excluded.updated_at,
       cloud_sample_id = excluded.cloud_sample_id,
       speaker_id = excluded.speaker_id,
       pending_upload = excluded.pending_upload,
       sync_origin = excluded.sync_origin,
       cloud_revision = CASE
         WHEN excluded.cloud_revision > voiceprints.cloud_revision
         THEN excluded.cloud_revision
         ELSE voiceprints.cloud_revision
       END,
       desired_revision = CASE
         WHEN excluded.desired_revision > voiceprints.desired_revision
         THEN excluded.desired_revision
         ELSE voiceprints.desired_revision
       END
     WHERE voiceprints.desired_revision <= excluded.desired_revision`,
    [
      id,
      input.speakerName.trim(),
      model,
      input.sourceId,
      kind,
      input.speakerLabel,
      JSON.stringify(input.embedding),
      input.speechSeconds,
      updatedAt,
      cloudSampleId,
      input.speakerId ?? null,
      namespace,
      ownerScope,
      pendingUpload,
      syncOrigin,
      cloudRevision,
      desiredRevision,
    ]
  );
}

// ---------------------------------------------------------------------------
// Public Serialized Cloud Speakers & Samples Operations
// ---------------------------------------------------------------------------

export async function upsertCloudSpeakerDb(
  db: SqliteDatabaseLike,
  speaker: VoiceprintSpeakerView,
  ownerScope = ""
): Promise<void> {
  await withSerializedTransaction(db, async () => {
    await upsertCloudSpeakerInTx(db, ownerScope, speaker);
  });
}

export async function deleteCloudSpeakerLocalDb(
  db: SqliteDatabaseLike,
  speakerId: string,
  ownerScope = ""
): Promise<void> {
  await withSerializedTransaction(db, async () => {
    await deleteCloudSpeakerLocalInTx(db, ownerScope, speakerId);
  });
}

export async function deleteCloudSampleLocalDb(
  db: SqliteDatabaseLike,
  sampleId: string,
  ownerScope = ""
): Promise<void> {
  await withSerializedTransaction(db, async () => {
    await deleteCloudSampleLocalInTx(db, ownerScope, sampleId);
  });
}

export async function upsertCloudSampleDb(
  db: SqliteDatabaseLike,
  sample: VoiceprintSampleView,
  ownerScope = ""
): Promise<void> {
  await withSerializedTransaction(db, async () => {
    await upsertCloudSampleInTx(db, ownerScope, sample);
  });
}

async function applyCloudGalleryPageInTx(
  db: SqliteDatabaseLike,
  ownerScope: string,
  gallery: VoiceprintGalleryResponse
): Promise<{
  pageLiveSpeakerIds: Set<string>;
  pageLiveSampleIds: Set<string>;
}> {
  const pageLiveSpeakerIds = new Set<string>();
  const pageLiveSampleIds = new Set<string>();

  const tombstoneSpeakers: VoiceprintSpeakerView[] = [];
  const liveSpeakers: VoiceprintSpeakerView[] = [];
  for (const speaker of gallery.speakers) {
    if (speaker.deleted_at !== null) {
      tombstoneSpeakers.push(speaker);
    } else {
      pageLiveSpeakerIds.add(speaker.id);
      liveSpeakers.push(speaker);
    }
  }

  const tombstoneSamples: VoiceprintSampleView[] = [];
  const liveSamples: VoiceprintSampleView[] = [];
  for (const sample of gallery.samples) {
    if (sample.deleted_at !== null) {
      tombstoneSamples.push(sample);
    } else {
      pageLiveSampleIds.add(sample.id);
      liveSamples.push(sample);
    }
  }

  // 1. Apply speaker tombstones before live speaker upserts, strictly within namespace.
  for (const speaker of tombstoneSpeakers) {
    await deleteCloudSpeakerLocalInTx(
      db,
      ownerScope,
      speaker.id,
      Number(speaker.revision ?? 0),
      speaker.namespace
    );
  }
  for (const speaker of liveSpeakers) {
    await upsertCloudSpeakerInTx(db, ownerScope, speaker);
  }

  // 2. Apply sample tombstones strictly by immutable cloud_sample_id BEFORE
  //    live sample upserts so a tombstone can never wipe a newer replacement
  //    occupying the same slot.
  for (const sample of tombstoneSamples) {
    await upsertCloudSampleInTx(db, ownerScope, sample);
  }
  for (const sample of liveSamples) {
    await upsertCloudSampleInTx(db, ownerScope, sample);
  }

  return { pageLiveSpeakerIds, pageLiveSampleIds };
}

async function finalizeFullSyncReconcileInTx(
  db: SqliteDatabaseLike,
  ownerScope: string,
  targetNamespace: string,
  authoritativeSpeakerIds: ReadonlySet<string>,
  authoritativeSampleIds: ReadonlySet<string>
): Promise<void> {
  const existingSpeakers = await db.getAllAsync<{ id: string }>(
    `SELECT id
       FROM voiceprint_speakers
      WHERE owner_scope = ? AND namespace = ?`,
    [ownerScope, targetNamespace]
  );
  for (const row of existingSpeakers) {
    if (!authoritativeSpeakerIds.has(row.id)) {
      await deleteCloudSpeakerLocalInTx(
        db,
        ownerScope,
        row.id,
        undefined,
        targetNamespace
      );
    }
  }

  const existingCloudSamples = await db.getAllAsync<{
    cloud_sample_id: string;
  }>(
    `SELECT cloud_sample_id
       FROM voiceprints
      WHERE owner_scope = ?
        AND namespace = ?
        AND cloud_sample_id IS NOT NULL
        AND pending_upload = 0`,
    [ownerScope, targetNamespace]
  );
  for (const row of existingCloudSamples) {
    if (!authoritativeSampleIds.has(row.cloud_sample_id)) {
      await db.runAsync(
        `DELETE FROM voiceprints
          WHERE owner_scope = ?
            AND namespace = ?
            AND cloud_sample_id = ?
            AND pending_upload = 0
            AND NOT EXISTS (
              SELECT 1 FROM pending_voiceprint_enrollments AS p
               WHERE p.owner_scope = voiceprints.owner_scope
                 AND p.namespace = voiceprints.namespace
                 AND p.meeting_id = voiceprints.source_id
                 AND p.raw_speaker = voiceprints.speaker_label
            )`,
        [ownerScope, targetNamespace, row.cloud_sample_id]
      );
    }
  }
}

export async function applyCloudGalleryDeltaDb(
  db: SqliteDatabaseLike,
  gallery: VoiceprintGalleryResponse,
  options: {
    ownerScope?: string;
    expectedNamespace?: string;
    isFullSync: boolean;
    finalizeFullSync?: boolean;
    seenLiveSpeakerIds?: ReadonlySet<string>;
    seenLiveSampleIds?: ReadonlySet<string>;
    advanceCursor?: boolean;
    shouldContinue?: () => boolean;
    syncedAt: string;
  }
): Promise<{ deltaSpeakers: number; deltaSamples: number }> {
  const ownerScope = options.ownerScope ?? "";
  const targetNamespace = validateGalleryNamespace(
    gallery,
    options.expectedNamespace
  );

  if (options.shouldContinue && !options.shouldContinue()) {
    throw new Error("Voiceprint sync superseded by a newer target.");
  }

  await withSerializedTransaction(db, async () => {
    const assertStillCurrent = () => {
      if (options.shouldContinue && !options.shouldContinue()) {
        throw new Error("Voiceprint sync superseded by a newer target.");
      }
    };
    assertStillCurrent();

    const { pageLiveSpeakerIds, pageLiveSampleIds } =
      await applyCloudGalleryPageInTx(db, ownerScope, gallery);
    assertStillCurrent();

    // Reconcile stale cloud rows once a full sync completes its final page.
    const shouldFinalizeFull =
      options.isFullSync && (options.finalizeFullSync ?? !gallery.has_more);
    if (shouldFinalizeFull) {
      await finalizeFullSyncReconcileInTx(
        db,
        ownerScope,
        targetNamespace,
        options.seenLiveSpeakerIds ?? pageLiveSpeakerIds,
        options.seenLiveSampleIds ?? pageLiveSampleIds
      );
      assertStillCurrent();
    }

    // Advance monotonic cursor_revision per page (or on final page of full sync).
    if (options.advanceCursor ?? true) {
      const existingSync = await db.getFirstAsync<{
        cursor_revision: number | null;
      }>(
        `SELECT cursor_revision
           FROM voiceprint_sync_state
          WHERE owner_scope = ? AND namespace = ?`,
        [ownerScope, targetNamespace]
      );
      const nextCursorRev = options.isFullSync
        ? Number(gallery.cursor_revision ?? 0)
        : Math.max(
            Number(existingSync?.cursor_revision ?? 0),
            Number(gallery.cursor_revision ?? 0)
          );
      await setVoiceprintSyncStateInTx(
        db,
        ownerScope,
        targetNamespace,
        nextCursorRev,
        gallery.server_time,
        options.syncedAt
      );
    }

    // Final cancellation check right before COMMIT so switching target
    // mid-transaction always rolls back atomically.
    assertStillCurrent();
  });

  return {
    deltaSpeakers: gallery.speakers.length,
    deltaSamples: gallery.samples.length,
  };
}

/**
 * Atomically validate and commit an entire multi-page cloud gallery walk in a
 * single serialized SQLite transaction, re-checking `shouldContinue` at entry,
 * between stages, and right before COMMIT so switching target mid-transaction
 * triggers an atomic SQLite ROLLBACK.
 */
export async function applyCloudGalleryPagesDb(
  db: SqliteDatabaseLike,
  pages: readonly VoiceprintGalleryResponse[],
  options: {
    ownerScope?: string;
    expectedNamespace: string;
    isFullSync: boolean;
    shouldContinue?: () => boolean;
    syncedAt: string;
  }
): Promise<{ deltaSpeakers: number; deltaSamples: number }> {
  if (pages.length === 0) {
    return { deltaSpeakers: 0, deltaSamples: 0 };
  }

  const ownerScope = options.ownerScope ?? "";
  for (const page of pages) {
    validateGalleryNamespace(page, options.expectedNamespace);
  }
  const targetNamespace = options.expectedNamespace.trim();

  if (options.shouldContinue && !options.shouldContinue()) {
    throw new Error("Voiceprint sync superseded by a newer target.");
  }

  let totalDeltaSpeakers = 0;
  let totalDeltaSamples = 0;
  const fullSyncLiveSpeakerIds = new Set<string>();
  const fullSyncLiveSampleIds = new Set<string>();

  for (const page of pages) {
    totalDeltaSpeakers += page.speakers.length;
    totalDeltaSamples += page.samples.length;
    if (options.isFullSync) {
      for (const sp of page.speakers) {
        if (sp.deleted_at === null) {
          fullSyncLiveSpeakerIds.add(sp.id);
        } else {
          fullSyncLiveSpeakerIds.delete(sp.id);
        }
      }
      for (const smp of page.samples) {
        if (smp.deleted_at === null) {
          fullSyncLiveSampleIds.add(smp.id);
        } else {
          fullSyncLiveSampleIds.delete(smp.id);
        }
      }
    }
  }

  await withSerializedTransaction(db, async () => {
    const assertStillCurrent = () => {
      if (options.shouldContinue && !options.shouldContinue()) {
        throw new Error("Voiceprint sync superseded by a newer target.");
      }
    };
    assertStillCurrent();

    for (const page of pages) {
      await applyCloudGalleryPageInTx(db, ownerScope, page);
      assertStillCurrent();
    }

    if (options.isFullSync) {
      await finalizeFullSyncReconcileInTx(
        db,
        ownerScope,
        targetNamespace,
        fullSyncLiveSpeakerIds,
        fullSyncLiveSampleIds
      );
      assertStillCurrent();
    }

    const finalPage = pages[pages.length - 1]!;
    const existingSync = await db.getFirstAsync<{
      cursor_revision: number | null;
    }>(
      `SELECT cursor_revision
         FROM voiceprint_sync_state
        WHERE owner_scope = ? AND namespace = ?`,
      [ownerScope, targetNamespace]
    );
    const nextCursorRev = options.isFullSync
      ? Number(finalPage.cursor_revision ?? 0)
      : Math.max(
          Number(existingSync?.cursor_revision ?? 0),
          Number(finalPage.cursor_revision ?? 0)
        );
    await setVoiceprintSyncStateInTx(
      db,
      ownerScope,
      targetNamespace,
      nextCursorRev,
      finalPage.server_time,
      options.syncedAt
    );

    // Final cancellation check right before COMMIT so switching target
    // mid-transaction always rolls back atomically.
    assertStillCurrent();
  });

  return {
    deltaSpeakers: totalDeltaSpeakers,
    deltaSamples: totalDeltaSamples,
  };
}

export async function applySpeakerMergeLocalDb(
  db: SqliteDatabaseLike,
  targetSpeaker: VoiceprintSpeakerView,
  sourceSpeakerId: string,
  ownerScope = ""
): Promise<void> {
  await withSerializedTransaction(db, async () => {
    await upsertCloudSpeakerInTx(db, ownerScope, targetSpeaker);
    await db.runAsync(
      `UPDATE voiceprints
          SET speaker_id = ?, speaker_name = ?
        WHERE owner_scope = ? AND namespace = ? AND speaker_id = ?`,
      [
        targetSpeaker.id,
        targetSpeaker.display_name,
        ownerScope,
        targetSpeaker.namespace,
        sourceSpeakerId,
      ]
    );
    await db.runAsync(
      "DELETE FROM voiceprint_speakers WHERE owner_scope = ? AND namespace = ? AND id = ?",
      [ownerScope, targetSpeaker.namespace, sourceSpeakerId]
    );
  });
}

export async function upsertSeededVoiceprintsDb(
  db: SqliteDatabaseLike,
  samples: readonly SyncedVoiceprintSample[],
  namespace = DEFAULT_VOICEPRINT_NAMESPACE,
  ownerScope = ""
): Promise<number> {
  return withSerializedTransaction(db, async () => {
    let inserted = 0;
    for (const s of samples) {
      if (
        !s.speaker_name?.trim() ||
        !Array.isArray(s.embedding) ||
        s.embedding.length === 0
      ) {
        continue;
      }
      const kind = s.source_kind || "synced";
      const label = s.speaker_label || s.speaker_name.trim();
      const id = `seed:${ownerScope}:${namespace}:${VOICEPRINT_MODEL}:${kind}:${s.source_id}:${label}`;
      await db.runAsync(
        `INSERT INTO voiceprints (
           id, speaker_name, model, source_id, source_kind, speaker_label,
           embedding_json, speech_seconds, is_seeded, updated_at,
           namespace, owner_scope, pending_upload, sync_origin,
           cloud_revision, desired_revision
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, 0, 'seeded', 0, 0)
         ON CONFLICT(owner_scope, namespace, model, source_id, source_kind, speaker_label) DO UPDATE SET
           speaker_name = CASE WHEN voiceprints.is_seeded = 1 AND voiceprints.cloud_sample_id IS NULL THEN excluded.speaker_name ELSE voiceprints.speaker_name END,
           embedding_json = CASE WHEN voiceprints.is_seeded = 1 AND voiceprints.cloud_sample_id IS NULL THEN excluded.embedding_json ELSE voiceprints.embedding_json END,
           speech_seconds = CASE WHEN voiceprints.is_seeded = 1 AND voiceprints.cloud_sample_id IS NULL THEN excluded.speech_seconds ELSE voiceprints.speech_seconds END,
           updated_at = excluded.updated_at`,
        [
          id,
          s.speaker_name.trim(),
          VOICEPRINT_MODEL,
          s.source_id,
          kind,
          label,
          JSON.stringify(s.embedding),
          s.speech_seconds ?? 0,
          s.updated_at ?? new Date().toISOString(),
          namespace,
          ownerScope,
        ]
      );
      inserted += 1;
    }
    return inserted;
  });
}

export async function upsertLocalVoiceprintDb(
  db: SqliteDatabaseLike,
  input: {
    speakerName: string;
    sourceId: string;
    sourceKind?: string;
    speakerLabel: string;
    embedding: number[];
    speechSeconds: number;
    namespace?: string;
    model?: string;
    ownerScope?: string;
    cloudSampleId?: string | null;
    speakerId?: string | null;
    pendingUpload?: boolean;
    syncOrigin?: string;
    cloudRevision?: number;
    desiredRevision?: number;
    updatedAt?: string;
  }
): Promise<void> {
  await withSerializedTransaction(db, async () => {
    await upsertLocalVoiceprintInTx(db, input);
  });
}

/**
 * Strictly scoped slot lookup by `(ownerScope, namespace, model, sourceId, sourceKind, speakerLabel)`
 * so an offline sample from namespace A can NEVER be found or uploaded under namespace B.
 */
export async function findLocalVoiceprintBySlotDb(
  db: SqliteDatabaseLike,
  params: {
    ownerScope: string;
    namespace: string;
    model?: string;
    sourceId: string;
    sourceKind: string;
    speakerLabel: string;
  }
): Promise<LocalVoiceprintSlotRow | null> {
  const model = params.model ?? VOICEPRINT_MODEL;
  const row = await db.getFirstAsync<{
    id: string;
    speaker_name: string;
    model: string;
    source_id: string;
    source_kind: string;
    speaker_label: string;
    embedding_json: string;
    speech_seconds: number;
    namespace: string;
    owner_scope: string;
    cloud_sample_id: string | null;
    speaker_id: string | null;
    pending_upload: number;
    sync_origin: string;
    cloud_revision: number;
    desired_revision: number;
  }>(
    `SELECT id, speaker_name, model, source_id, source_kind, speaker_label,
            embedding_json, speech_seconds, namespace, owner_scope,
            cloud_sample_id, speaker_id, pending_upload, sync_origin,
            cloud_revision, desired_revision
       FROM voiceprints
      WHERE owner_scope = ?
        AND namespace = ?
        AND model = ?
        AND source_id = ?
        AND source_kind = ?
        AND speaker_label = ?`,
    [
      params.ownerScope,
      params.namespace,
      model,
      params.sourceId,
      params.sourceKind,
      params.speakerLabel,
    ]
  );
  if (!row) return null;
  const embedding = parseEmbeddingJson(row.embedding_json);
  if (!embedding) return null;
  return {
    id: row.id,
    speaker_name: row.speaker_name,
    model: row.model,
    source_id: row.source_id,
    source_kind: row.source_kind,
    speaker_label: row.speaker_label,
    embedding,
    speech_seconds: row.speech_seconds,
    namespace: row.namespace,
    owner_scope: row.owner_scope,
    cloud_sample_id: row.cloud_sample_id,
    speaker_id: row.speaker_id,
    pending_upload: row.pending_upload === 1,
    sync_origin: row.sync_origin,
    cloud_revision: Number(row.cloud_revision ?? 0),
    desired_revision: Number(row.desired_revision ?? 0),
  };
}

export async function listUnsyncedLocalVoiceprintsDb(
  db: SqliteDatabaseLike,
  namespace: string,
  ownerScope: string
): Promise<UnsyncedLocalVoiceprintRow[]> {
  if (!ownerScope) {
    return [];
  }
  const rows = await db.getAllAsync<{
    id: string;
    speaker_name: string;
    model: string;
    source_id: string;
    source_kind: string;
    speaker_label: string;
    embedding_json: string;
    speech_seconds: number;
    namespace: string;
    owner_scope: string;
    cloud_sample_id: string | null;
    speaker_id: string | null;
    desired_revision: number;
    updated_at: string;
  }>(
    `SELECT id, speaker_name, model, source_id, source_kind, speaker_label,
            embedding_json, speech_seconds, namespace, owner_scope,
            cloud_sample_id, speaker_id, desired_revision, updated_at
       FROM voiceprints
      WHERE owner_scope = ?
        AND namespace = ?
        AND pending_upload = 1
        AND sync_origin != 'legacy_local'
        AND is_seeded = 0`,
    [ownerScope, namespace]
  );

  const out: UnsyncedLocalVoiceprintRow[] = [];
  for (const row of rows) {
    const embedding = parseEmbeddingJson(row.embedding_json);
    if (!embedding) continue;
    out.push({
      id: row.id,
      speaker_name: row.speaker_name,
      model: row.model,
      source_id: row.source_id,
      source_kind: row.source_kind,
      speaker_label: row.speaker_label,
      embedding,
      speech_seconds: row.speech_seconds,
      namespace: row.namespace,
      owner_scope: row.owner_scope,
      cloud_sample_id: row.cloud_sample_id,
      speaker_id: row.speaker_id,
      desired_revision: Number(row.desired_revision ?? 0),
      updated_at: row.updated_at,
    });
  }
  return out;
}

export async function hasUnsyncedLocalVoiceprintsDb(
  db: SqliteDatabaseLike,
  namespace: string,
  ownerScope: string
): Promise<boolean> {
  if (!ownerScope) {
    return false;
  }
  const [vpRow, pendingRow] = await Promise.all([
    db.getFirstAsync<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt
         FROM voiceprints
        WHERE owner_scope = ?
          AND namespace = ?
          AND pending_upload = 1
          AND sync_origin != 'legacy_local'
          AND is_seeded = 0`,
      [ownerScope, namespace]
    ),
    db.getFirstAsync<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt
         FROM pending_voiceprint_enrollments
        WHERE owner_scope = ? AND namespace = ?`,
      [ownerScope, namespace]
    ),
  ]);
  return (vpRow?.cnt ?? 0) > 0 || (pendingRow?.cnt ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// Durable Offline Enrollment Queue (`pending_voiceprint_enrollments`)
// ---------------------------------------------------------------------------

/**
 * Atomically record the latest desired speaker assignment for a slot in
 * `pending_voiceprint_enrollments` and immediately reassign any existing local
 * `voiceprints` row in that exact `(owner_scope, namespace, model, source_id, source_kind, speaker_label)`
 * slot so rapid re-renames (`Alice -> Bob`) persist `Bob` immediately and
 * monotonically before any network call completes.
 */
export async function recordDesiredVoiceprintAssignmentDb(
  db: SqliteDatabaseLike,
  input: {
    ownerScope: string;
    namespace: string;
    model?: string;
    meetingId: string;
    sourceKind: string;
    rawSpeaker: string;
    displayName: string;
    audioPath: string | null;
    contactJson: string | null;
    minDesiredRevision: number;
    queueIntent: boolean;
    now?: string;
  }
): Promise<{ desiredRevision: number }> {
  const model = input.model ?? VOICEPRINT_MODEL;
  const now = input.now ?? new Date().toISOString();

  return withSerializedTransaction(db, async () => {
    const existingPending = await db.getFirstAsync<{ desired_revision: number }>(
      `SELECT desired_revision
         FROM pending_voiceprint_enrollments
        WHERE owner_scope = ?
          AND namespace = ?
          AND meeting_id = ?
          AND raw_speaker = ?`,
      [input.ownerScope, input.namespace, input.meetingId, input.rawSpeaker]
    );
    const existingVp = await db.getFirstAsync<{ desired_revision: number }>(
      `SELECT desired_revision
         FROM voiceprints
        WHERE owner_scope = ?
          AND namespace = ?
          AND model = ?
          AND source_id = ?
          AND source_kind = ?
          AND speaker_label = ?`,
      [
        input.ownerScope,
        input.namespace,
        model,
        input.meetingId,
        input.sourceKind,
        input.rawSpeaker,
      ]
    );

    const effectiveRevision = Math.max(
      input.minDesiredRevision,
      Number(existingPending?.desired_revision ?? 0) + 1,
      Number(existingVp?.desired_revision ?? 0) + 1
    );

    if (input.queueIntent && input.ownerScope.length > 0) {
      const id = `pending:${input.ownerScope}:${input.namespace}:${input.meetingId}:${input.rawSpeaker}`;
      await db.runAsync(
        `INSERT INTO pending_voiceprint_enrollments (
           id, owner_scope, namespace, meeting_id, raw_speaker,
           display_name, audio_path, contact_json, desired_revision,
           created_at, updated_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner_scope, namespace, meeting_id, raw_speaker) DO UPDATE SET
           display_name = excluded.display_name,
           audio_path = COALESCE(excluded.audio_path, pending_voiceprint_enrollments.audio_path),
           contact_json = CASE
             WHEN LOWER(TRIM(pending_voiceprint_enrollments.display_name)) = LOWER(TRIM(excluded.display_name))
             THEN COALESCE(excluded.contact_json, pending_voiceprint_enrollments.contact_json)
             ELSE excluded.contact_json
           END,
           desired_revision = excluded.desired_revision,
           updated_at = excluded.updated_at
         WHERE pending_voiceprint_enrollments.desired_revision <= excluded.desired_revision`,
        [
          id,
          input.ownerScope,
          input.namespace,
          input.meetingId,
          input.rawSpeaker,
          input.displayName.trim(),
          input.audioPath,
          input.contactJson,
          effectiveRevision,
          now,
          now,
        ]
      );
    }

    if (existingVp) {
      await db.runAsync(
        `UPDATE voiceprints
            SET speaker_name = ?,
                speaker_id = NULL,
                pending_upload = ?,
                sync_origin = ?,
                desired_revision = ?,
                updated_at = ?
          WHERE owner_scope = ?
            AND namespace = ?
            AND model = ?
            AND source_id = ?
            AND source_kind = ?
            AND speaker_label = ?
            AND desired_revision <= ?`,
        [
          input.displayName.trim(),
          input.ownerScope.length > 0 ? 1 : 0,
          input.ownerScope.length > 0 ? "local_enrolled" : "local_only",
          effectiveRevision,
          now,
          input.ownerScope,
          input.namespace,
          model,
          input.meetingId,
          input.sourceKind,
          input.rawSpeaker,
          effectiveRevision,
        ]
      );
    }

    return { desiredRevision: effectiveRevision };
  });
}

export async function getPendingVoiceprintEnrollmentDb(
  db: SqliteDatabaseLike,
  params: {
    ownerScope: string;
    namespace: string;
    meetingId: string;
    rawSpeaker: string;
  }
): Promise<PendingVoiceprintEnrollmentRow | null> {
  if (!params.ownerScope) {
    return null;
  }
  const row = await db.getFirstAsync<PendingVoiceprintEnrollmentRow>(
    `SELECT id, owner_scope, namespace, meeting_id, raw_speaker,
            display_name, audio_path, contact_json, desired_revision,
            created_at, updated_at
       FROM pending_voiceprint_enrollments
      WHERE owner_scope = ?
        AND namespace = ?
        AND meeting_id = ?
        AND raw_speaker = ?`,
    [params.ownerScope, params.namespace, params.meetingId, params.rawSpeaker]
  );
  return row ?? null;
}

export async function listPendingVoiceprintEnrollmentsDb(
  db: SqliteDatabaseLike,
  namespace: string,
  ownerScope: string
): Promise<PendingVoiceprintEnrollmentRow[]> {
  if (!ownerScope) {
    return [];
  }
  return db.getAllAsync<PendingVoiceprintEnrollmentRow>(
    `SELECT id, owner_scope, namespace, meeting_id, raw_speaker,
            display_name, audio_path, contact_json, desired_revision,
            created_at, updated_at
       FROM pending_voiceprint_enrollments
      WHERE owner_scope = ? AND namespace = ?
      ORDER BY created_at ASC, id ASC`,
    [ownerScope, namespace]
  );
}

export async function deletePendingVoiceprintEnrollmentInTx(
  db: SqliteDatabaseLike,
  params: {
    ownerScope: string;
    namespace: string;
    meetingId: string;
    rawSpeaker: string;
    maxDesiredRevision: number;
  }
): Promise<void> {
  await db.runAsync(
    `DELETE FROM pending_voiceprint_enrollments
      WHERE owner_scope = ?
        AND namespace = ?
        AND meeting_id = ?
        AND raw_speaker = ?
        AND desired_revision <= ?`,
    [
      params.ownerScope,
      params.namespace,
      params.meetingId,
      params.rawSpeaker,
      params.maxDesiredRevision,
    ]
  );
}

export async function deletePendingVoiceprintEnrollmentDb(
  db: SqliteDatabaseLike,
  params: {
    ownerScope: string;
    namespace: string;
    meetingId: string;
    rawSpeaker: string;
    maxDesiredRevision: number;
  }
): Promise<void> {
  await withSerializedWrite(db, () =>
    deletePendingVoiceprintEnrollmentInTx(db, params)
  );
}

export async function deletePendingVoiceprintEnrollmentsForMeetingDb(
  db: SqliteDatabaseLike,
  meetingId: string
): Promise<void> {
  await withSerializedWrite(db, async () => {
    await db.runAsync(
      "DELETE FROM pending_voiceprint_enrollments WHERE meeting_id = ?",
      [meetingId]
    );
  });
}

export async function listCloudSampleIdsForMeetingDb(
  db: SqliteDatabaseLike,
  meetingId: string,
  ownerScope?: string
): Promise<string[]> {
  const scopedOwner = ownerScope?.trim() ?? "";
  if (!scopedOwner) {
    // Refuse empty or missing ownerScope for cloud deletion so one account
    // can never submit another owner's cloud_sample_id values.
    return [];
  }
  const rows = await db.getAllAsync<{ cloud_sample_id: string }>(
    `SELECT DISTINCT cloud_sample_id
       FROM voiceprints
      WHERE source_id = ?
        AND owner_scope = ?
        AND cloud_sample_id IS NOT NULL`,
    [meetingId, scopedOwner]
  );
  return rows.map((r) => r.cloud_sample_id);
}

export async function getSlotDesiredRevisionInTx(
  db: SqliteDatabaseLike,
  params: {
    ownerScope: string;
    namespace: string;
    model?: string;
    meetingId: string;
    sourceKind: string;
    rawSpeaker: string;
  }
): Promise<number> {
  const model = params.model ?? VOICEPRINT_MODEL;
  const [pending, vp] = await Promise.all([
    db.getFirstAsync<{ desired_revision: number }>(
      `SELECT desired_revision
         FROM pending_voiceprint_enrollments
        WHERE owner_scope = ?
          AND namespace = ?
          AND meeting_id = ?
          AND raw_speaker = ?`,
      [params.ownerScope, params.namespace, params.meetingId, params.rawSpeaker]
    ),
    db.getFirstAsync<{ desired_revision: number }>(
      `SELECT desired_revision
         FROM voiceprints
        WHERE owner_scope = ?
          AND namespace = ?
          AND model = ?
          AND source_id = ?
          AND source_kind = ?
          AND speaker_label = ?`,
      [
        params.ownerScope,
        params.namespace,
        model,
        params.meetingId,
        params.sourceKind,
        params.rawSpeaker,
      ]
    ),
  ]);
  return Math.max(
    Number(pending?.desired_revision ?? 0),
    Number(vp?.desired_revision ?? 0)
  );
}

export async function getMeetingStateForEnrollmentDb(
  db: SqliteDatabaseLike,
  meetingId: string
): Promise<MeetingEnrollmentState> {
  const cols = await db.getAllAsync<{ name: string }>(
    "PRAGMA table_info(meetings)",
    []
  );
  if (cols.length === 0) {
    return { exists: false, audioPath: null, status: "deleted" };
  }
  const colSet = new Set(cols.map((c) => c.name));
  const audioSel = colSet.has("audio_path") ? "audio_path" : "NULL AS audio_path";
  const statusSel = colSet.has("status") ? "status" : "'stopped' AS status";
  const row = await db.getFirstAsync<{
    id: string;
    audio_path: string | null;
    status: string | null;
  }>(`SELECT id, ${audioSel}, ${statusSel} FROM meetings WHERE id = ?`, [
    meetingId,
  ]);
  if (!row) {
    return { exists: false, audioPath: null, status: "deleted" };
  }
  return {
    exists: true,
    audioPath: row.audio_path ?? null,
    status: row.status ?? "stopped",
  };
}

export async function getMeetingTranscriptsForEnrollmentDb(
  db: SqliteDatabaseLike,
  meetingId: string
): Promise<EnrollmentTranscriptTurn[]> {
  const finalCount = await db.getFirstAsync<{ cnt: number }>(
    "SELECT COUNT(*) AS cnt FROM transcripts WHERE meeting_id = ? AND source = 'final'",
    [meetingId]
  );
  const source = (finalCount?.cnt ?? 0) > 0 ? "final" : "live";
  return db.getAllAsync<EnrollmentTranscriptTurn>(
    `SELECT speaker, raw_speaker, transcript, audio_start_time, audio_end_time
       FROM transcripts
      WHERE meeting_id = ? AND source = ?
      ORDER BY audio_start_time ASC, sequence ASC`,
    [meetingId, source]
  );
}

// ---------------------------------------------------------------------------
// Gallery & Summary Queries (owner_scope + namespace isolated)
// ---------------------------------------------------------------------------

interface RawVoiceprintRow {
  speaker_name: string;
  model: string;
  source_id: string;
  source_kind: string;
  speaker_label: string;
  embedding_json: string;
  speech_seconds: number;
  is_seeded: number;
  cloud_sample_id: string | null;
  speaker_id: string | null;
  namespace: string;
  owner_scope: string;
  pending_upload: number;
  sync_origin: string;
  cloud_revision: number;
  updated_at: string;
}

async function queryScopedVoiceprintRows(
  db: SqliteDatabaseLike,
  namespace?: string,
  ownerScope?: string
): Promise<RawVoiceprintRow[]> {
  if (ownerScope !== undefined) {
    // Strict account isolation: when authenticated (`ownerScope.length > 0`),
    // query ONLY `owner_scope = ?` so unowned `legacy_local` or `seeded` rows
    // never leak into another owner's inline identification gallery.
    // Unowned (`owner_scope = ''`) rows are returned ONLY when `ownerScope === ''`.
    return namespace
      ? db.getAllAsync<RawVoiceprintRow>(
          `SELECT speaker_name, model, source_id, source_kind, speaker_label,
                  embedding_json, speech_seconds, is_seeded, cloud_sample_id,
                  speaker_id, namespace, owner_scope, pending_upload,
                  sync_origin, cloud_revision, updated_at
             FROM voiceprints
            WHERE namespace = ?
              AND owner_scope = ?`,
          [namespace, ownerScope]
        )
      : db.getAllAsync<RawVoiceprintRow>(
          `SELECT speaker_name, model, source_id, source_kind, speaker_label,
                  embedding_json, speech_seconds, is_seeded, cloud_sample_id,
                  speaker_id, namespace, owner_scope, pending_upload,
                  sync_origin, cloud_revision, updated_at
             FROM voiceprints
            WHERE owner_scope = ?`,
          [ownerScope]
        );
  }

  return namespace
    ? db.getAllAsync<RawVoiceprintRow>(
        `SELECT speaker_name, model, source_id, source_kind, speaker_label,
                embedding_json, speech_seconds, is_seeded, cloud_sample_id,
                speaker_id, namespace, owner_scope, pending_upload,
                sync_origin, cloud_revision, updated_at
           FROM voiceprints
          WHERE namespace = ?`,
        [namespace]
      )
    : db.getAllAsync<RawVoiceprintRow>(
        `SELECT speaker_name, model, source_id, source_kind, speaker_label,
                embedding_json, speech_seconds, is_seeded, cloud_sample_id,
                speaker_id, namespace, owner_scope, pending_upload,
                sync_origin, cloud_revision, updated_at
           FROM voiceprints`,
        []
      );
}

export async function loadAllVoiceprintsDb(
  db: SqliteDatabaseLike,
  namespace?: string,
  ownerScope?: string
): Promise<StoredVoiceprintRow[]> {
  const rows = await queryScopedVoiceprintRows(db, namespace, ownerScope);
  const out: StoredVoiceprintRow[] = [];
  for (const r of rows) {
    const emb = parseEmbeddingJson(r.embedding_json);
    if (emb) {
      out.push({
        speaker_name: r.speaker_name,
        model: r.model,
        source_id: r.source_id,
        source_kind: r.source_kind,
        speaker_label: r.speaker_label,
        embedding: emb,
        speech_seconds: r.speech_seconds,
        is_seeded: r.is_seeded === 1,
        cloud_sample_id: r.cloud_sample_id,
        speaker_id: r.speaker_id,
        namespace: r.namespace,
        owner_scope: r.owner_scope,
        pending_upload: r.pending_upload === 1,
        sync_origin: r.sync_origin,
        cloud_revision: Number(r.cloud_revision ?? 0),
      });
    }
  }
  return out;
}

export async function listVoiceprintSummariesDb(
  db: SqliteDatabaseLike,
  namespace?: string,
  ownerScope?: string
): Promise<VoiceprintSummaryList> {
  const activeNamespace = namespace?.trim() || DEFAULT_VOICEPRINT_NAMESPACE;

  const cloudSpeakers =
    ownerScope !== undefined
      ? await db.getAllAsync<{
          id: string;
          namespace: string;
          display_name: string;
          aliases_json: string;
          email: string | null;
          company: string | null;
          phone: string | null;
          contact_ref: string | null;
          notes: string | null;
          sample_count: number;
          speech_seconds: number;
          revision: number;
          updated_at: string;
        }>(
          `SELECT id, namespace, display_name, aliases_json, email, company, phone,
                  contact_ref, notes, sample_count, speech_seconds, revision, updated_at
             FROM voiceprint_speakers
            WHERE owner_scope = ? AND namespace = ? AND deleted_at IS NULL
            ORDER BY display_name COLLATE NOCASE ASC`,
          [ownerScope, activeNamespace]
        )
      : await db.getAllAsync<{
          id: string;
          namespace: string;
          display_name: string;
          aliases_json: string;
          email: string | null;
          company: string | null;
          phone: string | null;
          contact_ref: string | null;
          notes: string | null;
          sample_count: number;
          speech_seconds: number;
          revision: number;
          updated_at: string;
        }>(
          `SELECT id, namespace, display_name, aliases_json, email, company, phone,
                  contact_ref, notes, sample_count, speech_seconds, revision, updated_at
             FROM voiceprint_speakers
            WHERE namespace = ? AND deleted_at IS NULL
            ORDER BY display_name COLLATE NOCASE ASC`,
          [activeNamespace]
        );

  const sampleRows = await queryScopedVoiceprintRows(
    db,
    activeNamespace,
    ownerScope
  );

  const byId = new Map<string, VoiceprintSummary>();
  const byLowerName = new Map<string, VoiceprintSummary>();
  const sampleStatsById = new Map<
    string,
    { count: number; seconds: number; hasLocal: boolean }
  >();
  const sampleStatsByName = new Map<
    string,
    {
      displayName: string;
      count: number;
      seconds: number;
      hasLocal: boolean;
      hasCloud: boolean;
      updatedAt: string | null;
    }
  >();

  for (const s of sampleRows) {
    const isLocal = s.is_seeded === 0;
    const isCloudSample = s.cloud_sample_id !== null;
    if (s.speaker_id) {
      const existing = sampleStatsById.get(s.speaker_id) ?? {
        count: 0,
        seconds: 0,
        hasLocal: false,
      };
      existing.count += 1;
      existing.seconds += s.speech_seconds ?? 0;
      if (isLocal) existing.hasLocal = true;
      sampleStatsById.set(s.speaker_id, existing);
    }
    const nameKey = s.speaker_name.trim().toLowerCase();
    if (!nameKey) continue;
    const byName = sampleStatsByName.get(nameKey) ?? {
      displayName: s.speaker_name.trim(),
      count: 0,
      seconds: 0,
      hasLocal: false,
      hasCloud: false,
      updatedAt: null,
    };
    byName.count += 1;
    byName.seconds += s.speech_seconds ?? 0;
    if (isLocal) byName.hasLocal = true;
    if (isCloudSample) byName.hasCloud = true;
    if (!byName.updatedAt || s.updated_at > byName.updatedAt) {
      byName.updatedAt = s.updated_at;
    }
    sampleStatsByName.set(nameKey, byName);
  }

  for (const sp of cloudSpeakers) {
    const idStats = sampleStatsById.get(sp.id);
    const nameKey = sp.display_name.trim().toLowerCase();
    const nameStats = sampleStatsByName.get(nameKey);
    const sampleCount = Math.max(
      sp.sample_count ?? 0,
      idStats?.count ?? 0,
      nameStats?.count ?? 0
    );
    const totalSeconds = Math.max(
      sp.speech_seconds ?? 0,
      idStats?.seconds ?? 0,
      nameStats?.seconds ?? 0
    );
    const summary: VoiceprintSummary = {
      id: sp.id,
      namespace: sp.namespace,
      speaker_name: sp.display_name,
      aliases: parseAliasesJson(sp.aliases_json),
      email: sp.email,
      company: sp.company,
      phone: sp.phone,
      contact_ref: sp.contact_ref,
      notes: sp.notes,
      sample_count: sampleCount,
      total_speech_seconds: totalSeconds,
      is_seeded: !(idStats?.hasLocal || nameStats?.hasLocal),
      is_cloud: true,
      revision: Number(sp.revision ?? 0),
      updated_at: sp.updated_at,
    };
    byId.set(sp.id, summary);
    byLowerName.set(nameKey, summary);
  }

  for (const [nameKey, stats] of sampleStatsByName.entries()) {
    if (byLowerName.has(nameKey)) {
      continue;
    }
    byLowerName.set(nameKey, {
      id: null,
      namespace: activeNamespace,
      speaker_name: stats.displayName,
      aliases: [],
      email: null,
      company: null,
      phone: null,
      contact_ref: null,
      notes: null,
      sample_count: stats.count,
      total_speech_seconds: stats.seconds,
      is_seeded: !stats.hasLocal,
      is_cloud: stats.hasCloud,
      revision: null,
      updated_at: stats.updatedAt,
    });
  }

  const speakers = [...byLowerName.values()].sort((a, b) =>
    a.speaker_name.localeCompare(b.speaker_name, undefined, {
      sensitivity: "base",
    })
  );

  let seededCount = 0;
  let localCount = 0;
  let cloudCount = 0;
  for (const spk of speakers) {
    if (spk.is_cloud) cloudCount += 1;
    if (spk.is_seeded) seededCount += 1;
    else localCount += 1;
  }

  return {
    totalSamples: sampleRows.length,
    speakerCount: speakers.length,
    seededCount,
    localCount,
    cloudCount,
    speakers,
  };
}

// ---------------------------------------------------------------------------
// Durable Pending Cloud Sample Deletions (Retry Queue for Raced/Failed Deletes)
// ---------------------------------------------------------------------------

export interface PendingSampleDeletionRow {
  owner_scope: string;
  sample_id: string;
  meeting_id: string | null;
  created_at: string;
}

export async function enqueuePendingSampleDeletionDb(
  db: SqliteDatabaseLike,
  input: {
    ownerScope: string;
    sampleId: string;
    meetingId?: string | null;
    now?: string;
  }
): Promise<void> {
  const ownerScope = input.ownerScope.trim();
  const sampleId = input.sampleId.trim();
  if (!ownerScope || !sampleId) {
    return;
  }
  const now = input.now ?? new Date().toISOString();
  await withSerializedWrite(db, async () => {
    await db.runAsync(
      `INSERT INTO pending_voiceprint_sample_deletions (
         owner_scope, sample_id, meeting_id, created_at
       )
       VALUES (?, ?, ?, ?)
       ON CONFLICT(owner_scope, sample_id) DO NOTHING`,
      [ownerScope, sampleId, input.meetingId ?? null, now]
    );
  });
}

export async function listPendingSampleDeletionsDb(
  db: SqliteDatabaseLike,
  ownerScope: string
): Promise<PendingSampleDeletionRow[]> {
  const scope = ownerScope.trim();
  if (!scope) {
    return [];
  }
  return db.getAllAsync<PendingSampleDeletionRow>(
    `SELECT owner_scope, sample_id, meeting_id, created_at
       FROM pending_voiceprint_sample_deletions
      WHERE owner_scope = ?
      ORDER BY created_at ASC, sample_id ASC`,
    [scope]
  );
}

export async function deletePendingSampleDeletionDb(
  db: SqliteDatabaseLike,
  ownerScope: string,
  sampleId: string
): Promise<void> {
  const scope = ownerScope.trim();
  const id = sampleId.trim();
  if (!scope || !id) {
    return;
  }
  await withSerializedWrite(db, async () => {
    await db.runAsync(
      `DELETE FROM pending_voiceprint_sample_deletions
        WHERE owner_scope = ? AND sample_id = ?`,
      [scope, id]
    );
  });
}
