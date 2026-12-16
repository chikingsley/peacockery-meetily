import * as SQLite from "expo-sqlite";
import type {
  StoredVoiceprintRow,
  SyncedVoiceprintSample,
} from "@peacockery-meetily/shared";

import {
  CAPTION_TRANSLATIONS_UPSERT_SQL,
  DELETE_MEETING_SQL_STEPS,
  VOICEPRINT_LEGACY_NORMALIZATION_SQL,
} from "./schema-sql";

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
  transcript: string;
  timestamp: string;
  audio_start_time: number;
  audio_end_time: number;
  duration: number;
  sequence: number;
}

export interface VoiceprintSummary {
  speaker_name: string;
  sample_count: number;
  total_speech_seconds: number;
  is_seeded: boolean;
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
  await db.execAsync(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS meetings (
      id TEXT PRIMARY KEY NOT NULL,
      title TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      audio_path TEXT,
      status TEXT NOT NULL DEFAULT 'recording',
      duration_seconds REAL NOT NULL DEFAULT 0,
      live_model TEXT NOT NULL DEFAULT 'elevenlabs-scribe_v3',
      summary_markdown TEXT,
      summary_model TEXT,
      summary_updated_at TEXT
    );

    CREATE TABLE IF NOT EXISTS transcripts (
      id TEXT PRIMARY KEY NOT NULL,
      meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
      source TEXT NOT NULL DEFAULT 'live',
      speaker TEXT,
      transcript TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      audio_start_time REAL NOT NULL DEFAULT 0,
      audio_end_time REAL NOT NULL DEFAULT 0,
      duration REAL NOT NULL DEFAULT 0,
      sequence INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_transcripts_meeting_order
      ON transcripts (meeting_id, source, audio_start_time, sequence);

    CREATE TABLE IF NOT EXISTS caption_translations_v2 (
      source_lang TEXT NOT NULL,
      target_lang TEXT NOT NULL,
      source_text TEXT NOT NULL,
      translated_text TEXT NOT NULL,
      meeting_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (source_lang, target_lang, source_text)
    );

    CREATE TABLE IF NOT EXISTS voiceprints (
      id TEXT PRIMARY KEY NOT NULL,
      speaker_name TEXT NOT NULL,
      source_id TEXT NOT NULL,
      source_kind TEXT NOT NULL DEFAULT 'meeting',
      speaker_label TEXT NOT NULL DEFAULT '',
      embedding_json TEXT NOT NULL,
      speech_seconds REAL NOT NULL DEFAULT 0,
      is_seeded INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (source_id, source_kind, speaker_label)
    );

    CREATE INDEX IF NOT EXISTS idx_voiceprints_speaker
      ON voiceprints (speaker_name);

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY NOT NULL,
      value TEXT NOT NULL
    );
  `);

  // Safe idempotent migration: ensure caption_translations_v2 has meeting_id so
  // discarding or deleting a meeting purges derived translations cleanly.
  const translationCols = await db.getAllAsync<{ name: string }>(
    "PRAGMA table_info(caption_translations_v2)"
  );
  if (!translationCols.some((col) => col.name === "meeting_id")) {
    await db.execAsync(
      "ALTER TABLE caption_translations_v2 ADD COLUMN meeting_id TEXT"
    );
  }
  await db.execAsync(
    "CREATE INDEX IF NOT EXISTS idx_caption_translations_meeting ON caption_translations_v2 (meeting_id)"
  );

  // Any recording left open by an unexpected crash becomes interrupted on launch.
  await db.runAsync(
    "UPDATE meetings SET status = 'interrupted' WHERE status = 'recording'"
  );

  // Deduplicate and normalize legacy Chi alias voiceprints (e.g. 'turn:Chi' alongside
  // 'turn:Chi Ejimofor') so upgrading devices collapse duplicates safely without
  // violating UNIQUE(source_id, source_kind, speaker_label).
  await db.withTransactionAsync(async () => {
    for (const sql of VOICEPRINT_LEGACY_NORMALIZATION_SQL) {
      await db.runAsync(sql);
    }
  });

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
  await db.runAsync(
    "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    [key, value]
  );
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
  await db.runAsync(
    `INSERT INTO meetings (id, title, created_at, updated_at, audio_path, status, duration_seconds, live_model)
     VALUES (?, ?, ?, ?, ?, 'recording', 0, ?)`,
    [input.id, input.title, now, now, input.audio_path, input.live_model]
  );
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
}

export async function updateMeetingTitle(
  id: string,
  title: string
): Promise<void> {
  const db = await getDatabase();
  await db.runAsync(
    "UPDATE meetings SET title = ?, updated_at = ? WHERE id = ?",
    [title.trim(), new Date().toISOString(), id]
  );
}

export async function saveMeetingSummary(
  id: string,
  markdown: string,
  model: string
): Promise<void> {
  const db = await getDatabase();
  const now = new Date().toISOString();
  await db.runAsync(
    `UPDATE meetings
     SET summary_markdown = ?, summary_model = ?, summary_updated_at = ?, updated_at = ?
     WHERE id = ?`,
    [markdown, model, now, now, id]
  );
}

export async function deleteMeeting(id: string): Promise<void> {
  const db = await getDatabase();
  await db.withTransactionAsync(async () => {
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
  await db.runAsync(
    `INSERT OR REPLACE INTO transcripts
     (id, meeting_id, source, speaker, transcript, timestamp, audio_start_time, audio_end_time, duration, sequence)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      row.id,
      row.meeting_id,
      row.source,
      row.speaker,
      row.transcript,
      row.timestamp,
      row.audio_start_time,
      row.audio_end_time,
      row.duration,
      row.sequence,
    ]
  );
}

export async function replaceFinalTranscripts(
  meetingId: string,
  rows: TranscriptRow[]
): Promise<void> {
  const db = await getDatabase();
  await db.withTransactionAsync(async () => {
    await db.runAsync(
      "DELETE FROM transcripts WHERE meeting_id = ? AND source = 'final'",
      [meetingId]
    );
    for (const row of rows) {
      await db.runAsync(
        `INSERT INTO transcripts
         (id, meeting_id, source, speaker, transcript, timestamp, audio_start_time, audio_end_time, duration, sequence)
         VALUES (?, ?, 'final', ?, ?, ?, ?, ?, ?, ?)`,
        [
          row.id,
          meetingId,
          row.speaker,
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
): Promise<number> {
  const db = await getDatabase();
  const res = await db.runAsync(
    `UPDATE transcripts
     SET speaker = ?
     WHERE meeting_id = ? AND speaker = ?`,
    [toSpeaker.trim(), meetingId, fromSpeaker]
  );
  return res.changes;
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
  await db.runAsync(CAPTION_TRANSLATIONS_UPSERT_SQL, [
    sourceLang,
    targetLang,
    sourceText,
    translatedText,
    normalizedMeetingId,
  ]);
}

// ---------------------------------------------------------------------------
// Voiceprints Table
// ---------------------------------------------------------------------------

export async function upsertSeededVoiceprints(
  samples: readonly SyncedVoiceprintSample[]
): Promise<number> {
  const db = await getDatabase();
  let inserted = 0;
  await db.withTransactionAsync(async () => {
    for (const s of samples) {
      if (!s.speaker_name?.trim() || !Array.isArray(s.embedding) || s.embedding.length === 0) {
        continue;
      }
      const id = `seed:${s.source_kind}:${s.source_id}:${s.speaker_label}`;
      await db.runAsync(
        `INSERT INTO voiceprints
         (id, speaker_name, source_id, source_kind, speaker_label, embedding_json, speech_seconds, is_seeded, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
         ON CONFLICT(source_id, source_kind, speaker_label) DO UPDATE SET
           speaker_name = CASE WHEN voiceprints.is_seeded = 1 THEN excluded.speaker_name ELSE voiceprints.speaker_name END,
           embedding_json = CASE WHEN voiceprints.is_seeded = 1 THEN excluded.embedding_json ELSE voiceprints.embedding_json END,
           speech_seconds = CASE WHEN voiceprints.is_seeded = 1 THEN excluded.speech_seconds ELSE voiceprints.speech_seconds END,
           updated_at = excluded.updated_at`,
        [
          id,
          s.speaker_name.trim(),
          s.source_id,
          s.source_kind || "synced",
          s.speaker_label || s.speaker_name.trim(),
          JSON.stringify(s.embedding),
          s.speech_seconds ?? 0,
          s.updated_at ?? new Date().toISOString(),
        ]
      );
      inserted += 1;
    }
  });
  return inserted;
}

export async function upsertLocalVoiceprint(input: {
  speakerName: string;
  sourceId: string;
  sourceKind?: string;
  speakerLabel: string;
  embedding: number[];
  speechSeconds: number;
}): Promise<void> {
  const db = await getDatabase();
  const kind = input.sourceKind ?? "mobile_meeting";
  const id = `local:${kind}:${input.sourceId}:${input.speakerLabel}`;
  await db.runAsync(
    `INSERT INTO voiceprints
     (id, speaker_name, source_id, source_kind, speaker_label, embedding_json, speech_seconds, is_seeded, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
     ON CONFLICT(source_id, source_kind, speaker_label) DO UPDATE SET
       speaker_name = excluded.speaker_name,
       embedding_json = excluded.embedding_json,
       speech_seconds = excluded.speech_seconds,
       is_seeded = 0,
       updated_at = excluded.updated_at`,
    [
      id,
      input.speakerName.trim(),
      input.sourceId,
      kind,
      input.speakerLabel,
      JSON.stringify(input.embedding),
      input.speechSeconds,
      new Date().toISOString(),
    ]
  );
}

export async function loadAllVoiceprints(): Promise<StoredVoiceprintRow[]> {
  const db = await getDatabase();
  const rows = await db.getAllAsync<{
    speaker_name: string;
    source_id: string;
    source_kind: string;
    speaker_label: string;
    embedding_json: string;
    speech_seconds: number;
    is_seeded: number;
  }>("SELECT speaker_name, source_id, source_kind, speaker_label, embedding_json, speech_seconds, is_seeded FROM voiceprints");

  const out: StoredVoiceprintRow[] = [];
  for (const r of rows) {
    try {
      const emb = JSON.parse(r.embedding_json) as number[];
      if (Array.isArray(emb) && emb.length > 0) {
        out.push({
          speaker_name: r.speaker_name,
          source_id: r.source_id,
          source_kind: r.source_kind,
          speaker_label: r.speaker_label,
          embedding: emb,
          speech_seconds: r.speech_seconds,
          is_seeded: r.is_seeded === 1,
        });
      }
    } catch {
      // Skip corrupt JSON.
    }
  }
  return out;
}

export async function listVoiceprintSummaries(): Promise<{
  totalSamples: number;
  speakerCount: number;
  seededCount: number;
  localCount: number;
  speakers: VoiceprintSummary[];
}> {
  const db = await getDatabase();
  const rows = await db.getAllAsync<{
    speaker_name: string;
    sample_count: number;
    total_speech_seconds: number;
    min_seeded: number;
  }>(
    `SELECT speaker_name,
            COUNT(*) as sample_count,
            SUM(speech_seconds) as total_speech_seconds,
            MIN(is_seeded) as min_seeded
     FROM voiceprints
     GROUP BY LOWER(speaker_name)
     ORDER BY speaker_name COLLATE NOCASE ASC`
  );

  let totalSamples = 0;
  let seededCount = 0;
  let localCount = 0;
  const speakers: VoiceprintSummary[] = rows.map((r) => {
    totalSamples += r.sample_count;
    const isSeededOnly = r.min_seeded === 1;
    if (isSeededOnly) seededCount += 1;
    else localCount += 1;
    return {
      speaker_name: r.speaker_name,
      sample_count: r.sample_count,
      total_speech_seconds: r.total_speech_seconds ?? 0,
      is_seeded: isSeededOnly,
    };
  });

  return {
    totalSamples,
    speakerCount: speakers.length,
    seededCount,
    localCount,
    speakers,
  };
}
