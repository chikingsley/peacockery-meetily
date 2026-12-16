import * as SQLite from "expo-sqlite";
import {
  DEFAULT_VOICEPRINT_NAMESPACE,
  type StoredVoiceprintRow,
  type SyncedVoiceprintSample,
  type VoiceprintGalleryResponse,
  type VoiceprintSampleView,
  type VoiceprintSpeakerView,
} from "@peacockery-meetily/shared";

import {
  CAPTION_TRANSLATIONS_UPSERT_SQL,
  DELETE_MEETING_SQL_STEPS,
  initializeDatabaseSchema,
  withSerializedTransaction,
  withSerializedWrite,
  writeSettingsAtomically,
} from "./schema-sql";
import {
  applyCloudGalleryDeltaDb,
  applySpeakerMergeLocalDb,
  clearVoiceprintSyncStateDb,
  deleteCloudSampleLocalDb,
  deleteCloudSpeakerLocalDb,
  deletePendingVoiceprintEnrollmentsForMeetingDb,
  findLocalVoiceprintBySlotDb,
  getVoiceprintSyncStateDb,
  hasUnsyncedLocalVoiceprintsDb,
  listCloudSampleIdsForMeetingDb,
  listPendingVoiceprintEnrollmentsDb,
  listUnsyncedLocalVoiceprintsDb,
  listVoiceprintSummariesDb,
  loadAllVoiceprintsDb,
  renameSpeakerInMeetingDb,
  setVoiceprintSyncStateDb,
  upsertCloudSampleDb,
  upsertCloudSpeakerDb,
  upsertLocalVoiceprintDb,
  upsertSeededVoiceprintsDb,
  type LocalVoiceprintSlotRow,
  type PendingVoiceprintEnrollmentRow,
  type UnsyncedLocalVoiceprintRow,
  type VoiceprintSummary,
  type VoiceprintSummaryList,
  type VoiceprintSyncState,
} from "./voiceprint-db";

export { withSerializedTransaction, withSerializedWrite };

export type {
  LocalVoiceprintSlotRow,
  PendingVoiceprintEnrollmentRow,
  UnsyncedLocalVoiceprintRow,
  VoiceprintSummary,
  VoiceprintSummaryList,
  VoiceprintSyncState,
};

export interface MeetingRow {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
  audio_path: string | null;
  status: "recording" | "stopped" | "interrupted";
  duration_seconds: number;
  live_model: string;
  summary_markdown: string | null;
  summary_model: string | null;
  summary_updated_at: string | null;
}

export interface MeetingListSummary extends MeetingRow {
  line_count: number;
  speakers: string[];
  has_summary: boolean;
}

export interface TranscriptRow {
  id: string;
  meeting_id: string;
  source: "live" | "final";
  speaker: string | null;
  raw_speaker?: string | null;
  transcript: string;
  timestamp: string;
  audio_start_time: number;
  audio_end_time: number;
  duration: number;
  sequence: number;
}

let dbPromise: Promise<SQLite.SQLiteDatabase> | null = null;

export function getDatabase(): Promise<SQLite.SQLiteDatabase> {
  if (!dbPromise) {
    dbPromise = initDatabase();
  }
  return dbPromise;
}

async function initDatabase(): Promise<SQLite.SQLiteDatabase> {
  const db = await SQLite.openDatabaseAsync("peacockery_meetily.db");
  await initializeDatabaseSchema(db);
  return db;
}

// ---------------------------------------------------------------------------
// Settings (key-value)
// ---------------------------------------------------------------------------

export async function getSetting(key: string): Promise<string | null> {
  const db = await getDatabase();
  const row = await db.getFirstAsync<{ value: string }>(
    "SELECT value FROM settings WHERE key = ?",
    [key]
  );
  return row?.value ?? null;
}

export async function setSetting(key: string, value: string): Promise<void> {
  const db = await getDatabase();
  await withSerializedWrite(db, async () => {
    await db.runAsync(
      "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      [key, value]
    );
  });
}

export async function setSettingsAtomic(
  entries: readonly (readonly [string, string])[]
): Promise<void> {
  const db = await getDatabase();
  await writeSettingsAtomically(db, entries);
}

// ---------------------------------------------------------------------------
// Meetings & Transcripts
// ---------------------------------------------------------------------------

export async function createMeeting(input: {
  id: string;
  title: string;
  audio_path: string;
  live_model: string;
}): Promise<MeetingRow> {
  const db = await getDatabase();
  const now = new Date().toISOString();
  await withSerializedWrite(db, async () => {
    await db.runAsync(
      `INSERT INTO meetings (id, title, created_at, updated_at, audio_path, status, duration_seconds, live_model)
       VALUES (?, ?, ?, ?, ?, 'recording', 0, ?)`,
      [input.id, input.title, now, now, input.audio_path, input.live_model]
    );
  });
  return {
    id: input.id,
    title: input.title,
    created_at: now,
    updated_at: now,
    audio_path: input.audio_path,
    status: "recording",
    duration_seconds: 0,
    live_model: input.live_model,
    summary_markdown: null,
    summary_model: null,
    summary_updated_at: null,
  };
}

export async function finishMeeting(
  id: string,
  durationSeconds: number,
  audioPath: string | null,
  title?: string
): Promise<void> {
  const db = await getDatabase();
  const now = new Date().toISOString();
  await withSerializedWrite(db, async () => {
    if (title !== undefined) {
      await db.runAsync(
        `UPDATE meetings
         SET status = 'stopped', duration_seconds = ?, audio_path = COALESCE(?, audio_path), title = ?, updated_at = ?
         WHERE id = ?`,
        [durationSeconds, audioPath, title, now, id]
      );
    } else {
      await db.runAsync(
        `UPDATE meetings
         SET status = 'stopped', duration_seconds = ?, audio_path = COALESCE(?, audio_path), updated_at = ?
         WHERE id = ?`,
        [durationSeconds, audioPath, now, id]
      );
    }
  });
}

export async function updateMeetingTitle(
  id: string,
  title: string
): Promise<void> {
  const db = await getDatabase();
  await withSerializedWrite(db, async () => {
    await db.runAsync(
      "UPDATE meetings SET title = ?, updated_at = ? WHERE id = ?",
      [title.trim(), new Date().toISOString(), id]
    );
  });
}

export async function saveMeetingSummary(
  id: string,
  markdown: string,
  model: string
): Promise<void> {
  const db = await getDatabase();
  const now = new Date().toISOString();
  await withSerializedWrite(db, async () => {
    await db.runAsync(
      `UPDATE meetings
       SET summary_markdown = ?, summary_model = ?, summary_updated_at = ?, updated_at = ?
       WHERE id = ?`,
      [markdown, model, now, now, id]
    );
  });
}

export async function deleteMeeting(id: string): Promise<void> {
  const db = await getDatabase();
  await withSerializedTransaction(db, async () => {
    for (const sql of DELETE_MEETING_SQL_STEPS) {
      await db.runAsync(sql, [id]);
    }
  });
}

export async function getMeeting(id: string): Promise<MeetingRow | null> {
  const db = await getDatabase();
  return db.getFirstAsync<MeetingRow>("SELECT * FROM meetings WHERE id = ?", [
    id,
  ]);
}

export async function listMeetings(
  searchQuery?: string
): Promise<MeetingListSummary[]> {
  const db = await getDatabase();
  const q = searchQuery?.trim() ?? "";

  let meetings: MeetingRow[];
  if (!q) {
    meetings = await db.getAllAsync<MeetingRow>(
      "SELECT * FROM meetings ORDER BY created_at DESC LIMIT 200"
    );
  } else {
    const escaped = q.replace(/[\\%_]/g, "\\$&");
    const like = `%${escaped}%`;
    meetings = await db.getAllAsync<MeetingRow>(
      `SELECT DISTINCT m.*
       FROM meetings m
       LEFT JOIN transcripts t ON t.meeting_id = m.id
       WHERE m.title LIKE ? ESCAPE '\\'
          OR t.transcript LIKE ? ESCAPE '\\'
          OR t.speaker LIKE ? ESCAPE '\\'
          OR m.summary_markdown LIKE ? ESCAPE '\\'
       ORDER BY m.created_at DESC
       LIMIT 100`,
      [like, like, like, like]
    );
  }

  const summaries: MeetingListSummary[] = [];
  for (const m of meetings) {
    const countRow = await db.getFirstAsync<{ cnt: number }>(
      "SELECT COUNT(*) as cnt FROM transcripts WHERE meeting_id = ?",
      [m.id]
    );
    const speakerRows = await db.getAllAsync<{ speaker: string }>(
      `SELECT DISTINCT speaker FROM transcripts
       WHERE meeting_id = ? AND speaker IS NOT NULL AND TRIM(speaker) != ''
       ORDER BY audio_start_time ASC LIMIT 8`,
      [m.id]
    );
    summaries.push({
      ...m,
      line_count: countRow?.cnt ?? 0,
      speakers: speakerRows.map((r) => r.speaker),
      has_summary: Boolean(m.summary_markdown && m.summary_markdown.trim()),
    });
  }

  return summaries;
}

export async function insertTranscriptRow(row: TranscriptRow): Promise<void> {
  const db = await getDatabase();
  const rawSpeaker = row.raw_speaker ?? row.speaker;
  await withSerializedWrite(db, async () => {
    await db.runAsync(
      `INSERT OR REPLACE INTO transcripts
       (id, meeting_id, source, speaker, raw_speaker, transcript, timestamp, audio_start_time, audio_end_time, duration, sequence)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        row.id,
        row.meeting_id,
        row.source,
        row.speaker,
        rawSpeaker,
        row.transcript,
        row.timestamp,
        row.audio_start_time,
        row.audio_end_time,
        row.duration,
        row.sequence,
      ]
    );
  });
}

export async function replaceFinalTranscripts(
  meetingId: string,
  rows: TranscriptRow[]
): Promise<void> {
  const db = await getDatabase();
  await withSerializedTransaction(db, async () => {
    await db.runAsync(
      "DELETE FROM transcripts WHERE meeting_id = ? AND source = 'final'",
      [meetingId]
    );
    for (const row of rows) {
      const rawSpeaker = row.raw_speaker ?? row.speaker;
      await db.runAsync(
        `INSERT INTO transcripts
         (id, meeting_id, source, speaker, raw_speaker, transcript, timestamp, audio_start_time, audio_end_time, duration, sequence)
         VALUES (?, ?, 'final', ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          row.id,
          meetingId,
          row.speaker,
          rawSpeaker,
          row.transcript,
          row.timestamp,
          row.audio_start_time,
          row.audio_end_time,
          row.duration,
          row.sequence,
        ]
      );
    }
  });
}

export async function getMeetingTranscripts(
  meetingId: string,
  preferredSource: "best" | "live" | "final" = "best"
): Promise<TranscriptRow[]> {
  const db = await getDatabase();
  if (preferredSource === "best") {
    const finalCount = await db.getFirstAsync<{ cnt: number }>(
      "SELECT COUNT(*) as cnt FROM transcripts WHERE meeting_id = ? AND source = 'final'",
      [meetingId]
    );
    const source = (finalCount?.cnt ?? 0) > 0 ? "final" : "live";
    return db.getAllAsync<TranscriptRow>(
      `SELECT * FROM transcripts
       WHERE meeting_id = ? AND source = ?
       ORDER BY audio_start_time ASC, sequence ASC`,
      [meetingId, source]
    );
  }
  return db.getAllAsync<TranscriptRow>(
    `SELECT * FROM transcripts
     WHERE meeting_id = ? AND source = ?
     ORDER BY audio_start_time ASC, sequence ASC`,
    [meetingId, preferredSource]
  );
}

export async function renameSpeakerInMeeting(
  meetingId: string,
  fromSpeaker: string,
  toSpeaker: string
): Promise<string[]> {
  const db = await getDatabase();
  return renameSpeakerInMeetingDb(db, meetingId, fromSpeaker, toSpeaker);
}

// ---------------------------------------------------------------------------
// Caption Translations Cache (caption_translations_v2)
// ---------------------------------------------------------------------------

export async function getCachedTranslationFromDb(
  sourceLang: string,
  targetLang: string,
  sourceText: string
): Promise<string | null> {
  const db = await getDatabase();
  const row = await db.getFirstAsync<{ translated_text: string }>(
    `SELECT translated_text FROM caption_translations_v2
     WHERE source_lang = ? AND target_lang = ? AND source_text = ?`,
    [sourceLang, targetLang, sourceText]
  );
  return row?.translated_text ?? null;
}

export async function saveTranslationToDb(
  sourceLang: string,
  targetLang: string,
  sourceText: string,
  translatedText: string,
  meetingId?: string | null
): Promise<void> {
  const db = await getDatabase();
  const normalizedMeetingId = meetingId?.trim() ? meetingId.trim() : null;
  await withSerializedWrite(db, async () => {
    await db.runAsync(CAPTION_TRANSLATIONS_UPSERT_SQL, [
      sourceLang,
      targetLang,
      sourceText,
      translatedText,
      normalizedMeetingId,
    ]);
  });
}

// ---------------------------------------------------------------------------
// Voiceprints Tables (voiceprints, voiceprint_speakers, voiceprint_sync_state,
// pending_voiceprint_enrollments)
// ---------------------------------------------------------------------------

export async function getVoiceprintSyncState(
  namespace: string,
  ownerScope = ""
): Promise<VoiceprintSyncState | null> {
  const db = await getDatabase();
  return getVoiceprintSyncStateDb(db, namespace, ownerScope);
}

export async function setVoiceprintSyncState(
  namespace: string,
  cursorRevision: number | null,
  cursor: string | null,
  lastSyncedAt: string,
  ownerScope = ""
): Promise<void> {
  const db = await getDatabase();
  await setVoiceprintSyncStateDb(
    db,
    namespace,
    cursorRevision,
    cursor,
    lastSyncedAt,
    ownerScope
  );
}

export async function clearVoiceprintSyncState(
  namespace: string,
  ownerScope = ""
): Promise<void> {
  const db = await getDatabase();
  await clearVoiceprintSyncStateDb(db, namespace, ownerScope);
}

export async function upsertCloudSpeaker(
  speaker: VoiceprintSpeakerView,
  ownerScope = ""
): Promise<void> {
  const db = await getDatabase();
  await upsertCloudSpeakerDb(db, speaker, ownerScope);
}

export async function upsertCloudSample(
  sample: VoiceprintSampleView,
  ownerScope = ""
): Promise<void> {
  const db = await getDatabase();
  await upsertCloudSampleDb(db, sample, ownerScope);
}

export async function deleteCloudSpeakerLocal(
  speakerId: string,
  ownerScope = ""
): Promise<void> {
  const db = await getDatabase();
  await deleteCloudSpeakerLocalDb(db, speakerId, ownerScope);
}

export async function deleteCloudSampleLocal(
  sampleId: string,
  ownerScope = ""
): Promise<void> {
  const db = await getDatabase();
  await deleteCloudSampleLocalDb(db, sampleId, ownerScope);
}

export async function applyCloudGalleryDelta(
  gallery: VoiceprintGalleryResponse,
  options: {
    ownerScope?: string;
    expectedNamespace?: string;
    isFullSync: boolean;
    shouldContinue?: () => boolean;
    syncedAt: string;
  }
): Promise<{ deltaSpeakers: number; deltaSamples: number }> {
  const db = await getDatabase();
  return applyCloudGalleryDeltaDb(db, gallery, options);
}

export async function applySpeakerMergeLocal(
  targetSpeaker: VoiceprintSpeakerView,
  sourceSpeakerId: string,
  ownerScope = ""
): Promise<void> {
  const db = await getDatabase();
  await applySpeakerMergeLocalDb(db, targetSpeaker, sourceSpeakerId, ownerScope);
}

export async function upsertSeededVoiceprints(
  samples: readonly SyncedVoiceprintSample[],
  namespace = DEFAULT_VOICEPRINT_NAMESPACE,
  ownerScope = ""
): Promise<number> {
  const db = await getDatabase();
  return upsertSeededVoiceprintsDb(db, samples, namespace, ownerScope);
}

export async function upsertLocalVoiceprint(input: {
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
}): Promise<void> {
  const db = await getDatabase();
  await upsertLocalVoiceprintDb(db, input);
}

export async function findLocalVoiceprintBySlot(params: {
  ownerScope: string;
  namespace: string;
  model?: string;
  sourceId: string;
  sourceKind: string;
  speakerLabel: string;
}): Promise<LocalVoiceprintSlotRow | null> {
  const db = await getDatabase();
  return findLocalVoiceprintBySlotDb(db, params);
}

export async function listUnsyncedLocalVoiceprints(
  namespace: string,
  ownerScope: string
): Promise<UnsyncedLocalVoiceprintRow[]> {
  const db = await getDatabase();
  return listUnsyncedLocalVoiceprintsDb(db, namespace, ownerScope);
}

export async function hasUnsyncedLocalVoiceprints(
  namespace: string,
  ownerScope: string
): Promise<boolean> {
  const db = await getDatabase();
  return hasUnsyncedLocalVoiceprintsDb(db, namespace, ownerScope);
}

export async function listPendingVoiceprintEnrollments(
  namespace: string,
  ownerScope: string
): Promise<PendingVoiceprintEnrollmentRow[]> {
  const db = await getDatabase();
  return listPendingVoiceprintEnrollmentsDb(db, namespace, ownerScope);
}

export async function deletePendingVoiceprintEnrollmentsForMeeting(
  meetingId: string
): Promise<void> {
  const db = await getDatabase();
  await deletePendingVoiceprintEnrollmentsForMeetingDb(db, meetingId);
}

export async function listCloudSampleIdsForMeeting(
  meetingId: string,
  ownerScope: string
): Promise<string[]> {
  const db = await getDatabase();
  return listCloudSampleIdsForMeetingDb(db, meetingId, ownerScope);
}

export async function loadAllVoiceprints(
  namespace?: string,
  ownerScope?: string
): Promise<StoredVoiceprintRow[]> {
  const db = await getDatabase();
  return loadAllVoiceprintsDb(db, namespace, ownerScope);
}

export async function listVoiceprintSummaries(
  namespace?: string,
  ownerScope?: string
): Promise<VoiceprintSummaryList> {
  const db = await getDatabase();
  return listVoiceprintSummariesDb(db, namespace, ownerScope);
}
