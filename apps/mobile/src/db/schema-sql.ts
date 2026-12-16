/**
 * Pure SQLite schema maintenance, write-transaction serialization, and cleanup SQL
 * shared between the Expo SQLite runtime (`database.ts`) and Bun unit tests.
 */

import { VOICEPRINT_MODEL } from "@peacockery-meetily/shared";

export type SqliteBindValue = string | number | null | boolean | Uint8Array;

export interface SqliteDatabaseLike {
  execAsync(source: string): Promise<void>;
  runAsync(
    source: string,
    params: SqliteBindValue[]
  ): Promise<{ changes: number }>;
  getFirstAsync<T>(
    source: string,
    params: SqliteBindValue[]
  ): Promise<T | null>;
  getAllAsync<T>(source: string, params: SqliteBindValue[]): Promise<T[]>;
  withTransactionAsync(task: () => Promise<void>): Promise<void>;
}

const dbWriteQueues = new WeakMap<SqliteDatabaseLike, Promise<void>>();

/**
 * Serialize standalone SQLite write operations against the same per-connection
 * queue used by `withSerializedTransaction` so a standalone write never slips
 * inside another coroutine's open transaction on Expo's shared connection.
 */
export async function withSerializedWrite<T>(
  db: SqliteDatabaseLike,
  task: () => Promise<T>
): Promise<T> {
  const prev = dbWriteQueues.get(db) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => current);
  dbWriteQueues.set(db, tail);

  await prev;
  try {
    return await task();
  } finally {
    release();
    if (dbWriteQueues.get(db) === tail) {
      dbWriteQueues.delete(db);
    }
  }
}

/**
 * Process-wide async write-transaction serializer per SQLite connection.
 * Expo SQLite shares one underlying connection across all async callers;
 * interleaving `withTransactionAsync` causes nested-transaction or commit
 * failures when background sync overlaps with speaker rename or live capture.
 */
export function withSerializedTransaction<T>(
  db: SqliteDatabaseLike,
  task: () => Promise<T>
): Promise<T> {
  return withSerializedWrite(db, async () => {
    let result!: T;
    await db.withTransactionAsync(async () => {
      result = await task();
    });
    return result;
  });
}

export const VOICEPRINTS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS voiceprints (
    id TEXT PRIMARY KEY NOT NULL,
    speaker_name TEXT NOT NULL,
    model TEXT NOT NULL DEFAULT '${VOICEPRINT_MODEL}',
    source_id TEXT NOT NULL,
    source_kind TEXT NOT NULL DEFAULT 'meeting',
    speaker_label TEXT NOT NULL DEFAULT '',
    embedding_json TEXT NOT NULL,
    speech_seconds REAL NOT NULL DEFAULT 0,
    is_seeded INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    cloud_sample_id TEXT,
    speaker_id TEXT,
    namespace TEXT NOT NULL DEFAULT 'default',
    owner_scope TEXT NOT NULL DEFAULT '',
    pending_upload INTEGER NOT NULL DEFAULT 0,
    sync_origin TEXT NOT NULL DEFAULT 'legacy_local',
    cloud_revision INTEGER NOT NULL DEFAULT 0,
    desired_revision INTEGER NOT NULL DEFAULT 0,
    UNIQUE (owner_scope, namespace, model, source_id, source_kind, speaker_label)
  );
`;

export const VOICEPRINTS_INDEXES_SQL = `
  CREATE INDEX IF NOT EXISTS idx_voiceprints_speaker
    ON voiceprints (speaker_name);
  CREATE INDEX IF NOT EXISTS idx_voiceprints_namespace
    ON voiceprints (namespace);
  CREATE INDEX IF NOT EXISTS idx_voiceprints_scope_ns
    ON voiceprints (owner_scope, namespace);
  CREATE INDEX IF NOT EXISTS idx_voiceprints_cloud_sample_id
    ON voiceprints (owner_scope, cloud_sample_id);
  CREATE INDEX IF NOT EXISTS idx_voiceprints_speaker_id
    ON voiceprints (owner_scope, speaker_id);
  CREATE INDEX IF NOT EXISTS idx_voiceprints_pending
    ON voiceprints (owner_scope, namespace, pending_upload);
`;

export const VOICEPRINT_CLOUD_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS voiceprint_speakers (
    owner_scope TEXT NOT NULL DEFAULT '',
    id TEXT NOT NULL,
    namespace TEXT NOT NULL,
    display_name TEXT NOT NULL,
    aliases_json TEXT NOT NULL DEFAULT '[]',
    email TEXT,
    company TEXT,
    phone TEXT,
    contact_ref TEXT,
    notes TEXT,
    sample_count INTEGER NOT NULL DEFAULT 0,
    speech_seconds REAL NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    deleted_at TEXT,
    PRIMARY KEY (owner_scope, id)
  );

  CREATE INDEX IF NOT EXISTS idx_voiceprint_speakers_scope_ns_name
    ON voiceprint_speakers (owner_scope, namespace, display_name);

  CREATE TABLE IF NOT EXISTS voiceprint_sync_state (
    owner_scope TEXT NOT NULL,
    namespace TEXT NOT NULL,
    cursor_revision INTEGER,
    cursor TEXT,
    last_synced_at TEXT,
    PRIMARY KEY (owner_scope, namespace)
  );

  CREATE TABLE IF NOT EXISTS pending_voiceprint_enrollments (
    id TEXT PRIMARY KEY NOT NULL,
    owner_scope TEXT NOT NULL,
    namespace TEXT NOT NULL,
    meeting_id TEXT NOT NULL,
    raw_speaker TEXT NOT NULL,
    display_name TEXT NOT NULL,
    audio_path TEXT,
    contact_json TEXT,
    desired_revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (owner_scope, namespace, meeting_id, raw_speaker)
  );

  CREATE INDEX IF NOT EXISTS idx_pending_vp_enroll_scope_ns
    ON pending_voiceprint_enrollments (owner_scope, namespace);

  CREATE INDEX IF NOT EXISTS idx_pending_vp_enroll_meeting
    ON pending_voiceprint_enrollments (meeting_id);

  CREATE TABLE IF NOT EXISTS pending_voiceprint_sample_deletions (
    owner_scope TEXT NOT NULL,
    sample_id TEXT NOT NULL,
    meeting_id TEXT,
    created_at TEXT NOT NULL,
    PRIMARY KEY (owner_scope, sample_id)
  );
`;

export const TRANSCRIPTS_RAW_SPEAKER_BACKFILL_SQL =
  "UPDATE transcripts SET raw_speaker = speaker WHERE raw_speaker IS NULL";

const REQUIRED_VOICEPRINT_COLUMNS = [
  "id",
  "speaker_name",
  "model",
  "source_id",
  "source_kind",
  "speaker_label",
  "embedding_json",
  "speech_seconds",
  "is_seeded",
  "updated_at",
  "cloud_sample_id",
  "speaker_id",
  "namespace",
  "owner_scope",
  "pending_upload",
  "sync_origin",
  "cloud_revision",
  "desired_revision",
] as const;

const EXPECTED_VOICEPRINT_UNIQUE_COLS = [
  "owner_scope",
  "namespace",
  "model",
  "source_id",
  "source_kind",
  "speaker_label",
] as const;

export async function ensureTableColumns(
  db: SqliteDatabaseLike,
  tableName: string,
  columns: readonly { name: string; definition: string }[]
): Promise<string[]> {
  const existing = await db.getAllAsync<{ name: string }>(
    `PRAGMA table_info(${tableName})`,
    []
  );
  const existingNames = new Set(existing.map((col) => col.name));
  const added: string[] = [];
  for (const col of columns) {
    if (!existingNames.has(col.name)) {
      await db.execAsync(
        `ALTER TABLE ${tableName} ADD COLUMN ${col.name} ${col.definition}`
      );
      added.push(col.name);
    }
  }
  return added;
}

async function hasExactVoiceprintsUniqueConstraint(
  db: SqliteDatabaseLike
): Promise<boolean> {
  const indexes = await db.getAllAsync<{
    name: string;
    unique: number;
    origin: string;
  }>("PRAGMA index_list(voiceprints)", []);

  let foundExpected = false;
  for (const idx of indexes) {
    if (idx.unique !== 1) continue;
    // Skip primary key auto-index on `id`.
    if (idx.origin === "pk") continue;

    const escaped = idx.name.replace(/"/g, '""');
    const cols = await db.getAllAsync<{ seqno: number; name: string }>(
      `PRAGMA index_info("${escaped}")`,
      []
    );
    const orderedNames = cols
      .sort((a, b) => a.seqno - b.seqno)
      .map((c) => c.name);

    const isExpected =
      orderedNames.length === EXPECTED_VOICEPRINT_UNIQUE_COLS.length &&
      EXPECTED_VOICEPRINT_UNIQUE_COLS.every(
        (col, i) => orderedNames[i] === col
      );

    if (isExpected) {
      foundExpected = true;
    } else {
      // Any other unique constraint (such as legacy UNIQUE(source_id, source_kind, speaker_label)
      // omitting namespace or model) must be removed by rebuilding the table.
      return false;
    }
  }

  return foundExpected;
}

async function migrateVoiceprintsTable(db: SqliteDatabaseLike): Promise<void> {
  const existingCols = await db.getAllAsync<{ name: string }>(
    "PRAGMA table_info(voiceprints)",
    []
  );
  if (existingCols.length === 0) {
    await db.execAsync(VOICEPRINTS_TABLE_SQL);
    await db.execAsync(VOICEPRINTS_INDEXES_SQL);
    return;
  }

  const colNames = new Set(existingCols.map((c) => c.name));
  const hasAllCols = REQUIRED_VOICEPRINT_COLUMNS.every((c) => colNames.has(c));
  const hasValidUnique = await hasExactVoiceprintsUniqueConstraint(db);

  if (!hasAllCols || !hasValidUnique) {
    const modelExpr = colNames.has("model")
      ? `COALESCE(NULLIF(TRIM(model), ''), '${VOICEPRINT_MODEL}')`
      : `'${VOICEPRINT_MODEL}'`;
    const cloudSampleIdExpr = colNames.has("cloud_sample_id")
      ? "cloud_sample_id"
      : "NULL";
    const speakerIdExpr = colNames.has("speaker_id") ? "speaker_id" : "NULL";
    const namespaceExpr = colNames.has("namespace")
      ? "COALESCE(NULLIF(TRIM(namespace), ''), 'default')"
      : "'default'";
    const ownerScopeExpr = colNames.has("owner_scope")
      ? "COALESCE(owner_scope, '')"
      : "''";
    // Legacy pre-cloud rows MUST default to pending_upload = 0 so they are
    // never auto-uploaded into an arbitrary newly-selected namespace.
    const pendingUploadExpr = colNames.has("pending_upload")
      ? "COALESCE(pending_upload, 0)"
      : "0";
    const syncOriginExpr = colNames.has("sync_origin")
      ? "COALESCE(NULLIF(TRIM(sync_origin), ''), 'legacy_local')"
      : colNames.has("cloud_sample_id")
        ? "CASE WHEN cloud_sample_id IS NOT NULL THEN 'cloud' WHEN is_seeded = 1 THEN 'seeded' ELSE 'legacy_local' END"
        : "CASE WHEN is_seeded = 1 THEN 'seeded' ELSE 'legacy_local' END";
    const cloudRevisionExpr = colNames.has("cloud_revision")
      ? "COALESCE(cloud_revision, 0)"
      : "0";
    const desiredRevisionExpr = colNames.has("desired_revision")
      ? "COALESCE(desired_revision, 0)"
      : "0";

    await withSerializedTransaction(db, async () => {
      await db.execAsync("DROP TABLE IF EXISTS voiceprints_migrated");
      await db.execAsync(`
        CREATE TABLE voiceprints_migrated (
          id TEXT PRIMARY KEY NOT NULL,
          speaker_name TEXT NOT NULL,
          model TEXT NOT NULL DEFAULT '${VOICEPRINT_MODEL}',
          source_id TEXT NOT NULL,
          source_kind TEXT NOT NULL DEFAULT 'meeting',
          speaker_label TEXT NOT NULL DEFAULT '',
          embedding_json TEXT NOT NULL,
          speech_seconds REAL NOT NULL DEFAULT 0,
          is_seeded INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL DEFAULT (datetime('now')),
          cloud_sample_id TEXT,
          speaker_id TEXT,
          namespace TEXT NOT NULL DEFAULT 'default',
          owner_scope TEXT NOT NULL DEFAULT '',
          pending_upload INTEGER NOT NULL DEFAULT 0,
          sync_origin TEXT NOT NULL DEFAULT 'legacy_local',
          cloud_revision INTEGER NOT NULL DEFAULT 0,
          desired_revision INTEGER NOT NULL DEFAULT 0,
          UNIQUE (owner_scope, namespace, model, source_id, source_kind, speaker_label)
        )
      `);
      await db.execAsync(`
        INSERT INTO voiceprints_migrated (
          id, speaker_name, model, source_id, source_kind, speaker_label,
          embedding_json, speech_seconds, is_seeded, updated_at,
          cloud_sample_id, speaker_id, namespace, owner_scope,
          pending_upload, sync_origin, cloud_revision, desired_revision
        )
        SELECT
          id,
          speaker_name,
          ${modelExpr},
          source_id,
          source_kind,
          speaker_label,
          embedding_json,
          speech_seconds,
          is_seeded,
          updated_at,
          ${cloudSampleIdExpr},
          ${speakerIdExpr},
          ${namespaceExpr},
          ${ownerScopeExpr},
          ${pendingUploadExpr},
          ${syncOriginExpr},
          ${cloudRevisionExpr},
          ${desiredRevisionExpr}
        FROM voiceprints
      `);
      await db.execAsync("DROP TABLE voiceprints");
      await db.execAsync("ALTER TABLE voiceprints_migrated RENAME TO voiceprints");
    });
  }

  await db.execAsync(VOICEPRINTS_INDEXES_SQL);
}

async function migrateVoiceprintSpeakersTable(
  db: SqliteDatabaseLike
): Promise<void> {
  const existingCols = await db.getAllAsync<{ name: string }>(
    "PRAGMA table_info(voiceprint_speakers)",
    []
  );
  if (existingCols.length === 0) {
    return;
  }
  const colNames = new Set(existingCols.map((c) => c.name));
  if (!colNames.has("owner_scope")) {
    const revExpr = colNames.has("revision") ? "COALESCE(revision, 0)" : "0";
    await withSerializedTransaction(db, async () => {
      await db.execAsync("DROP TABLE IF EXISTS voiceprint_speakers_migrated");
      await db.execAsync(`
        CREATE TABLE voiceprint_speakers_migrated (
          owner_scope TEXT NOT NULL DEFAULT '',
          id TEXT NOT NULL,
          namespace TEXT NOT NULL,
          display_name TEXT NOT NULL,
          aliases_json TEXT NOT NULL DEFAULT '[]',
          email TEXT,
          company TEXT,
          phone TEXT,
          contact_ref TEXT,
          notes TEXT,
          sample_count INTEGER NOT NULL DEFAULT 0,
          speech_seconds REAL NOT NULL DEFAULT 0,
          revision INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL,
          deleted_at TEXT,
          PRIMARY KEY (owner_scope, id)
        )
      `);
      await db.execAsync(`
        INSERT INTO voiceprint_speakers_migrated (
          owner_scope, id, namespace, display_name, aliases_json, email,
          company, phone, contact_ref, notes, sample_count, speech_seconds,
          revision, updated_at, deleted_at
        )
        SELECT
          '', id, namespace, display_name, aliases_json, email,
          company, phone, contact_ref, notes, sample_count, speech_seconds,
          ${revExpr}, updated_at, deleted_at
        FROM voiceprint_speakers
      `);
      await db.execAsync("DROP TABLE voiceprint_speakers");
      await db.execAsync(
        "ALTER TABLE voiceprint_speakers_migrated RENAME TO voiceprint_speakers"
      );
    });
  } else {
    await ensureTableColumns(db, "voiceprint_speakers", [
      { name: "revision", definition: "INTEGER NOT NULL DEFAULT 0" },
    ]);
  }
}

async function migrateVoiceprintSyncStateTable(
  db: SqliteDatabaseLike
): Promise<void> {
  const existingCols = await db.getAllAsync<{ name: string }>(
    "PRAGMA table_info(voiceprint_sync_state)",
    []
  );
  if (existingCols.length === 0) {
    return;
  }
  const colNames = new Set(existingCols.map((c) => c.name));
  if (!colNames.has("owner_scope")) {
    // Old sync_state lacked owner_scope and monotonic cursor_revision; drop
    // and recreate so the next sync performs a clean scoped full sync.
    await withSerializedTransaction(db, async () => {
      await db.execAsync("DROP TABLE voiceprint_sync_state");
      await db.execAsync(`
        CREATE TABLE voiceprint_sync_state (
          owner_scope TEXT NOT NULL,
          namespace TEXT NOT NULL,
          cursor_revision INTEGER,
          cursor TEXT,
          last_synced_at TEXT,
          PRIMARY KEY (owner_scope, namespace)
        )
      `);
    });
  } else {
    await ensureTableColumns(db, "voiceprint_sync_state", [
      { name: "cursor_revision", definition: "INTEGER" },
    ]);
  }
}

export const INITIAL_TABLES_SQL = `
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
    raw_speaker TEXT,
    transcript TEXT NOT NULL,
    timestamp TEXT NOT NULL,
    audio_start_time REAL NOT NULL DEFAULT 0,
    audio_end_time REAL NOT NULL DEFAULT 0,
    duration REAL NOT NULL DEFAULT 0,
    sequence INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS caption_translations_v2 (
    source_lang TEXT NOT NULL,
    target_lang TEXT NOT NULL,
    source_text TEXT NOT NULL,
    translated_text TEXT NOT NULL,
    meeting_id TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (source_lang, target_lang, source_text)
  );

  ${VOICEPRINTS_TABLE_SQL}

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY NOT NULL,
    value TEXT NOT NULL
  );
`;

export const TRANSCRIPTS_INDEXES_SQL = `
  CREATE INDEX IF NOT EXISTS idx_transcripts_meeting_order
    ON transcripts (meeting_id, source, audio_start_time, sequence);
`;

export async function migrateDatabaseSchema(
  db: SqliteDatabaseLike
): Promise<void> {
  // Ensure caption_translations_v2 has meeting_id so discarding or deleting a
  // meeting purges derived translations cleanly.
  await ensureTableColumns(db, "caption_translations_v2", [
    { name: "meeting_id", definition: "TEXT" },
  ]);
  await db.execAsync(
    "CREATE INDEX IF NOT EXISTS idx_caption_translations_meeting ON caption_translations_v2 (meeting_id)"
  );

  // Preserve original diarization cluster labels across speaker renames.
  await ensureTableColumns(db, "transcripts", [
    { name: "raw_speaker", definition: "TEXT" },
  ]);
  await db.runAsync(TRANSCRIPTS_RAW_SPEAKER_BACKFILL_SQL, []);

  // Upgrade legacy voiceprint cloud tables before ensuring new ones exist.
  await migrateVoiceprintSpeakersTable(db);
  await migrateVoiceprintSyncStateTable(db);
  await db.execAsync(VOICEPRINT_CLOUD_TABLES_SQL);

  // Upgrade voiceprints table & unique constraint idempotently while preserving rows,
  // then create all voiceprint indexes strictly AFTER migration completes.
  await migrateVoiceprintsTable(db);
}

/**
 * Production database startup sequence shared between Expo SQLite (`database.ts`)
 * and Bun regression tests: create base tables (never indexes on migration columns),
 * migrate legacy tables and create post-migration indexes, and mark crashed live
 * recordings as interrupted.
 */
export async function initializeDatabaseSchema(
  db: SqliteDatabaseLike
): Promise<void> {
  await db.execAsync(INITIAL_TABLES_SQL);
  await migrateDatabaseSchema(db);
  await db.execAsync(TRANSCRIPTS_INDEXES_SQL);

  // Any recording left open by an unexpected crash becomes interrupted on launch.
  await withSerializedWrite(db, async () => {
    await db.runAsync(
      "UPDATE meetings SET status = 'interrupted' WHERE status = 'recording'",
      []
    );
  });
}

export const CAPTION_TRANSLATIONS_UPSERT_SQL = `INSERT INTO caption_translations_v2 (source_lang, target_lang, source_text, translated_text, meeting_id)
 VALUES (?, ?, ?, ?, ?)
 ON CONFLICT(source_lang, target_lang, source_text)
 DO UPDATE SET
   translated_text = excluded.translated_text,
   meeting_id = CASE
     WHEN caption_translations_v2.meeting_id IS NULL THEN excluded.meeting_id
     WHEN excluded.meeting_id IS NULL THEN NULL
     WHEN caption_translations_v2.meeting_id = excluded.meeting_id THEN caption_translations_v2.meeting_id
     ELSE NULL
   END`;

export const DELETE_MEETING_SQL_STEPS: readonly string[] = [
  "DELETE FROM caption_translations_v2 WHERE meeting_id = ?",
  "DELETE FROM pending_voiceprint_enrollments WHERE meeting_id = ?",
  "DELETE FROM voiceprints WHERE source_id = ?",
  "DELETE FROM meetings WHERE id = ?",
];

/**
 * Persist a batch of key-value settings inside a single serialized SQLite transaction
 * so a mid-patch failure (e.g. writing workspace_label after workspace_url) rolls back
 * the entire batch atomically.
 */
export async function writeSettingsAtomically(
  db: SqliteDatabaseLike,
  entries: readonly (readonly [string, string])[]
): Promise<void> {
  if (entries.length === 0) {
    return;
  }
  await withSerializedTransaction(db, async () => {
    for (const [key, value] of entries) {
      await db.runAsync(
        "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [key, value]
      );
    }
  });
}
