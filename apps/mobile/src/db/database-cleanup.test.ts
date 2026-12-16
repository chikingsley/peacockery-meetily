import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "bun:test";
import { Database, type SQLQueryBindings } from "bun:sqlite";

import {
  CAPTION_TRANSLATIONS_UPSERT_SQL,
  DELETE_MEETING_SQL_STEPS,
  initializeDatabaseSchema,
  migrateDatabaseSchema,
  type SqliteBindValue,
  type SqliteDatabaseLike,
} from "./schema-sql";

function createLegacyTestDb(): { raw: Database; db: SqliteDatabaseLike } {
  const raw = new Database(":memory:");
  raw.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE meetings (
      id TEXT PRIMARY KEY NOT NULL,
      title TEXT NOT NULL
    );
    CREATE TABLE transcripts (
      id TEXT PRIMARY KEY NOT NULL,
      meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
      speaker TEXT,
      transcript TEXT NOT NULL
    );
    CREATE TABLE caption_translations_v2 (
      source_lang TEXT NOT NULL,
      target_lang TEXT NOT NULL,
      source_text TEXT NOT NULL,
      translated_text TEXT NOT NULL,
      meeting_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (source_lang, target_lang, source_text)
    );
    CREATE TABLE voiceprints (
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
  `);

  const toBindings = (params: readonly unknown[]): SQLQueryBindings[] =>
    params as SQLQueryBindings[];

  const db: SqliteDatabaseLike = {
    async execAsync(source: string) {
      raw.exec(source);
    },
    async runAsync(source: string, params: SqliteBindValue[]) {
      const res = raw.run(source, toBindings(params));
      return { changes: Number(res.changes ?? 0) };
    },
    async getFirstAsync<T>(source: string, params: SqliteBindValue[]) {
      const row = raw.query(source).get(...toBindings(params)) as T | null;
      return row ?? null;
    },
    async getAllAsync<T>(source: string, params: SqliteBindValue[]) {
      return raw.query(source).all(...toBindings(params)) as T[];
    },
    async withTransactionAsync(task: () => Promise<void>) {
      raw.exec("BEGIN");
      try {
        await task();
        raw.exec("COMMIT");
      } catch (err) {
        raw.exec("ROLLBACK");
        throw err;
      }
    },
  };

  return { raw, db };
}

describe("database cleanup, idempotent namespace migration, and Android manifest guards", () => {
  test("deleteMeeting purges transcripts, pending enrollments, meeting-scoped translations, and local voiceprints while keeping shared translations", async () => {
    const { raw, db } = createLegacyTestDb();
    await migrateDatabaseSchema(db);

    raw.run("INSERT INTO meetings (id, title) VALUES (?, ?)", [
      "m_discard",
      "Secret",
    ]);
    raw.run("INSERT INTO meetings (id, title) VALUES (?, ?)", [
      "m_keep",
      "Keep",
    ]);
    raw.run(
      "INSERT INTO transcripts (id, meeting_id, speaker, transcript) VALUES (?, ?, ?, ?)",
      ["t1", "m_discard", "Speaker 1", "Confidential line"]
    );

    // Translation exclusive to discarded meeting.
    raw.run(CAPTION_TRANSLATIONS_UPSERT_SQL, [
      "en",
      "zh-TW",
      "Confidential line",
      "機密句子",
      "m_discard",
    ]);
    // Shared phrase saved in both discarded and kept meetings -> meeting_id becomes NULL.
    raw.run(CAPTION_TRANSLATIONS_UPSERT_SQL, [
      "en",
      "zh-TW",
      "Good morning",
      "早安",
      "m_discard",
    ]);
    raw.run(CAPTION_TRANSLATIONS_UPSERT_SQL, [
      "en",
      "zh-TW",
      "Good morning",
      "早安",
      "m_keep",
    ]);
    // Pending offline enrollment for discarded meeting + kept meeting.
    raw.run(
      `INSERT INTO pending_voiceprint_enrollments (
         id, owner_scope, namespace, meeting_id, raw_speaker, display_name,
         audio_path, contact_json, desired_revision, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        "p1",
        "sha256:test",
        "team-a",
        "m_discard",
        "Speaker 1",
        "Alice",
        "/tmp/discard.wav",
        null,
        1,
        "2026-12-16T00:00:00.000Z",
        "2026-12-16T00:00:00.000Z",
      ]
    );
    raw.run(
      `INSERT INTO pending_voiceprint_enrollments (
         id, owner_scope, namespace, meeting_id, raw_speaker, display_name,
         audio_path, contact_json, desired_revision, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        "p2",
        "sha256:test",
        "team-a",
        "m_keep",
        "Speaker 1",
        "Bob",
        "/tmp/keep.wav",
        null,
        1,
        "2026-12-16T00:00:00.000Z",
        "2026-12-16T00:00:00.000Z",
      ]
    );
    // Voiceprint enrolled from discarded meeting + voiceprint from kept meeting.
    raw.run(
      `INSERT INTO voiceprints (id, speaker_name, source_id, source_kind, speaker_label, embedding_json, speech_seconds, is_seeded)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ["local:1", "Alice", "m_discard", "mobile_meeting", "Speaker 1", "[1,0]", 15, 0]
    );
    raw.run(
      `INSERT INTO voiceprints (id, speaker_name, source_id, source_kind, speaker_label, embedding_json, speech_seconds, is_seeded)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ["local:2", "Bob", "m_keep", "mobile_meeting", "Speaker 1", "[0,1]", 20, 0]
    );

    for (const sql of DELETE_MEETING_SQL_STEPS) {
      raw.run(sql, ["m_discard"]);
    }

    const remainingTranslations = raw
      .query("SELECT source_text, meeting_id FROM caption_translations_v2")
      .all() as { source_text: string; meeting_id: string | null }[];
    expect(remainingTranslations).toEqual([
      { source_text: "Good morning", meeting_id: null },
    ]);

    const remainingVoiceprints = raw
      .query("SELECT source_id, speaker_name FROM voiceprints")
      .all() as { source_id: string; speaker_name: string }[];
    expect(remainingVoiceprints).toEqual([
      { source_id: "m_keep", speaker_name: "Bob" },
    ]);

    const remainingPending = raw
      .query("SELECT meeting_id, display_name FROM pending_voiceprint_enrollments")
      .all() as { meeting_id: string; display_name: string }[];
    expect(remainingPending).toEqual([
      { meeting_id: "m_keep", display_name: "Bob" },
    ]);

    const remainingTranscripts = raw
      .query("SELECT id FROM transcripts WHERE meeting_id = 'm_discard'")
      .all();
    expect(remainingTranscripts).toEqual([]);
  });

  test("migrateDatabaseSchema rebuilds legacy voiceprints idempotently, preserves namespace & generic names, and marks legacy rows non-pending", async () => {
    const { raw, db } = createLegacyTestDb();

    // Seed pre-cloud rows with ordinary names ("Alex Mercer", "Jordan Lee")
    // that MUST NOT be rewritten by any hardcoded alias migration.
    raw.run(
      `INSERT INTO voiceprints (id, speaker_name, source_id, source_kind, speaker_label, embedding_json, speech_seconds, is_seeded)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ["legacy:1", "Alex Mercer", "src_1", "meeting", "Speaker 1", "[1,0,0,0]", 20, 0]
    );
    raw.run(
      `INSERT INTO voiceprints (id, speaker_name, source_id, source_kind, speaker_label, embedding_json, speech_seconds, is_seeded)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ["legacy:2", "Jordan Lee", "src_2", "synced", "turn:Jordan Lee", "[0,1,0,0]", 18, 1]
    );

    await migrateDatabaseSchema(db);
    // Second run must be a safe idempotent no-op.
    await migrateDatabaseSchema(db);

    const rows = raw
      .query(
        `SELECT id, speaker_name, speaker_label, namespace, owner_scope, pending_upload, sync_origin
           FROM voiceprints
          ORDER BY id ASC`
      )
      .all() as {
      id: string;
      speaker_name: string;
      speaker_label: string;
      namespace: string;
      owner_scope: string;
      pending_upload: number;
      sync_origin: string;
    }[];

    expect(rows).toEqual([
      {
        id: "legacy:1",
        speaker_name: "Alex Mercer",
        speaker_label: "Speaker 1",
        namespace: "default",
        owner_scope: "",
        pending_upload: 0,
        sync_origin: "legacy_local",
      },
      {
        id: "legacy:2",
        speaker_name: "Jordan Lee",
        speaker_label: "turn:Jordan Lee",
        namespace: "default",
        owner_scope: "",
        pending_upload: 0,
        sync_origin: "seeded",
      },
    ]);

    // Same (source_id, source_kind, speaker_label) can now coexist in different namespaces!
    raw.run(
      `INSERT INTO voiceprints (
         id, speaker_name, model, source_id, source_kind, speaker_label,
         embedding_json, speech_seconds, is_seeded, namespace, owner_scope,
         pending_upload, sync_origin
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 1, 'local_enrolled')`,
      [
        "ns-a:1",
        "Alice",
        "wespeaker-samresnet100-vb2",
        "mtg_shared",
        "mobile_meeting",
        "Speaker 1",
        "[1,0,0,0]",
        12,
        "team-a",
        "sha256:owner1",
      ]
    );
    raw.run(
      `INSERT INTO voiceprints (
         id, speaker_name, model, source_id, source_kind, speaker_label,
         embedding_json, speech_seconds, is_seeded, namespace, owner_scope,
         pending_upload, sync_origin
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 1, 'local_enrolled')`,
      [
        "ns-b:1",
        "Bob",
        "wespeaker-samresnet100-vb2",
        "mtg_shared",
        "mobile_meeting",
        "Speaker 1",
        "[0,1,0,0]",
        12,
        "team-b",
        "sha256:owner1",
      ]
    );

    const sharedRows = raw
      .query(
        "SELECT namespace, speaker_name FROM voiceprints WHERE source_id = 'mtg_shared' ORDER BY namespace ASC"
      )
      .all() as { namespace: string; speaker_name: string }[];
    expect(sharedRows).toEqual([
      { namespace: "team-a", speaker_name: "Alice" },
      { namespace: "team-b", speaker_name: "Bob" },
    ]);
  });

  test("Critical #2a: initializeDatabaseSchema upgrades a pre-cloud legacy DB end-to-end without no-such-column errors", async () => {
    const raw = new Database(":memory:");
    // Exact pre-cloud production legacy schema: voiceprints lacks namespace,
    // owner_scope, cloud_sample_id, speaker_id, model, pending_upload,
    // sync_origin, cloud_revision, desired_revision; transcripts lacks raw_speaker;
    // caption_translations_v2 lacks meeting_id.
    raw.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE meetings (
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
      CREATE TABLE transcripts (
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
      CREATE TABLE caption_translations_v2 (
        source_lang TEXT NOT NULL,
        target_lang TEXT NOT NULL,
        source_text TEXT NOT NULL,
        translated_text TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (source_lang, target_lang, source_text)
      );
      CREATE TABLE voiceprints (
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
      CREATE TABLE settings (
        key TEXT PRIMARY KEY NOT NULL,
        value TEXT NOT NULL
      );
    `);

    raw.run(
      `INSERT INTO meetings (id, title, created_at, updated_at, status)
       VALUES (?, ?, ?, ?, 'recording')`,
      [
        "mtg_crashed",
        "Crashed Live Call",
        "2026-12-01T00:00:00.000Z",
        "2026-12-01T00:00:00.000Z",
      ]
    );
    raw.run(
      `INSERT INTO transcripts (id, meeting_id, source, speaker, transcript, timestamp, audio_start_time, audio_end_time, duration, sequence)
       VALUES (?, ?, 'live', ?, ?, '00:00:01', 0, 5, 5, 1)`,
      ["tr_legacy_1", "mtg_crashed", "Speaker 1", "Pre-cloud legacy line"]
    );
    raw.run(
      `INSERT INTO voiceprints (id, speaker_name, source_id, source_kind, speaker_label, embedding_json, speech_seconds, is_seeded)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        "legacy:local_1",
        "Alex Mercer",
        "mtg_old_1",
        "meeting",
        "Speaker 1",
        "[1,0,0,0]",
        18,
        0,
      ]
    );
    raw.run(
      `INSERT INTO voiceprints (id, speaker_name, source_id, source_kind, speaker_label, embedding_json, speech_seconds, is_seeded)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        "legacy:seed_1",
        "Jordan Lee",
        "mtg_old_2",
        "synced",
        "turn:Jordan Lee",
        "[0,1,0,0]",
        14,
        1,
      ]
    );

    const toBindings = (params: readonly unknown[]): SQLQueryBindings[] =>
      params as SQLQueryBindings[];
    const db: SqliteDatabaseLike = {
      async execAsync(source: string) {
        raw.exec(source);
      },
      async runAsync(source: string, params: SqliteBindValue[]) {
        const res = raw.run(source, toBindings(params));
        return { changes: Number(res.changes ?? 0) };
      },
      async getFirstAsync<T>(source: string, params: SqliteBindValue[]) {
        const row = raw.query(source).get(...toBindings(params)) as T | null;
        return row ?? null;
      },
      async getAllAsync<T>(source: string, params: SqliteBindValue[]) {
        return raw.query(source).all(...toBindings(params)) as T[];
      },
      async withTransactionAsync(task: () => Promise<void>) {
        raw.exec("BEGIN");
        try {
          await task();
          raw.exec("COMMIT");
        } catch (err) {
          raw.exec("ROLLBACK");
          throw err;
        }
      },
    };

    // Run the EXACT production startup sequence from database.ts twice.
    await initializeDatabaseSchema(db);
    await initializeDatabaseSchema(db);

    const vpRows = raw
      .query(
        `SELECT id, speaker_name, namespace, owner_scope, pending_upload, sync_origin
           FROM voiceprints
          ORDER BY id ASC`
      )
      .all() as {
      id: string;
      speaker_name: string;
      namespace: string;
      owner_scope: string;
      pending_upload: number;
      sync_origin: string;
    }[];
    expect(vpRows).toEqual([
      {
        id: "legacy:local_1",
        speaker_name: "Alex Mercer",
        namespace: "default",
        owner_scope: "",
        pending_upload: 0,
        sync_origin: "legacy_local",
      },
      {
        id: "legacy:seed_1",
        speaker_name: "Jordan Lee",
        namespace: "default",
        owner_scope: "",
        pending_upload: 0,
        sync_origin: "seeded",
      },
    ]);

    // Crashed recording became interrupted and raw_speaker was backfilled.
    const meetingRow = raw
      .query("SELECT status FROM meetings WHERE id = 'mtg_crashed'")
      .get() as { status: string };
    expect(meetingRow.status).toBe("interrupted");
    const trRow = raw
      .query("SELECT speaker, raw_speaker FROM transcripts WHERE id = 'tr_legacy_1'")
      .get() as { speaker: string; raw_speaker: string };
    expect(trRow).toEqual({ speaker: "Speaker 1", raw_speaker: "Speaker 1" });

    // All post-migration indexes exist on the upgraded legacy DB.
    const indexRows = raw
      .query("SELECT name FROM sqlite_master WHERE type = 'index'")
      .all() as { name: string }[];
    const indexNames = new Set(indexRows.map((r) => r.name));
    expect(indexNames.has("idx_voiceprints_namespace")).toBe(true);
    expect(indexNames.has("idx_voiceprints_scope_ns")).toBe(true);
    expect(indexNames.has("idx_voiceprints_cloud_sample_id")).toBe(true);
    expect(indexNames.has("idx_voiceprints_speaker_id")).toBe(true);
    expect(indexNames.has("idx_voiceprints_pending")).toBe(true);
    expect(indexNames.has("idx_transcripts_meeting_order")).toBe(true);
    expect(indexNames.has("idx_caption_translations_meeting")).toBe(true);
  });

  test("Android app.json and AndroidManifest.xml explicitly block WRITE_CONTACTS permission", () => {
    const mobileRoot = resolve(import.meta.dir, "../..");
    const appJson = JSON.parse(
      readFileSync(resolve(mobileRoot, "app.json"), "utf8")
    ) as {
      expo?: {
        android?: {
          permissions?: string[];
          blockedPermissions?: string[];
        };
      };
    };

    expect(appJson.expo?.android?.permissions).toContain("READ_CONTACTS");
    expect(appJson.expo?.android?.permissions).not.toContain("WRITE_CONTACTS");
    expect(appJson.expo?.android?.blockedPermissions).toContain(
      "android.permission.WRITE_CONTACTS"
    );

    const manifest = readFileSync(
      resolve(mobileRoot, "android/app/src/main/AndroidManifest.xml"),
      "utf8"
    );
    expect(manifest).toContain('xmlns:tools="http://schemas.android.com/tools"');
    expect(manifest).toMatch(
      /<uses-permission\s+android:name="android\.permission\.WRITE_CONTACTS"\s+tools:node="remove"\s*\/>/
    );
  });
});
