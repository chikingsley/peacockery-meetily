import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";

import {
  CAPTION_TRANSLATIONS_UPSERT_SQL,
  DELETE_MEETING_SQL_STEPS,
  VOICEPRINT_LEGACY_NORMALIZATION_SQL,
} from "./schema-sql";

function createTestDb(): Database {
  const db = new Database(":memory:");
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE meetings (
      id TEXT PRIMARY KEY NOT NULL,
      title TEXT NOT NULL
    );
    CREATE TABLE transcripts (
      id TEXT PRIMARY KEY NOT NULL,
      meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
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
  return db;
}

describe("database H6 cleanup and legacy Chi voiceprint deduplication", () => {
  test("deleteMeeting purges meeting transcripts, meeting-scoped translations, and local voiceprints while keeping shared translations", () => {
    const db = createTestDb();
    db.run("INSERT INTO meetings (id, title) VALUES (?, ?)", ["m_discard", "Secret"]);
    db.run("INSERT INTO meetings (id, title) VALUES (?, ?)", ["m_keep", "Keep"]);
    db.run("INSERT INTO transcripts (id, meeting_id, transcript) VALUES (?, ?, ?)", [
      "t1",
      "m_discard",
      "Confidential line",
    ]);

    // Translation exclusive to discarded meeting.
    db.run(CAPTION_TRANSLATIONS_UPSERT_SQL, [
      "en",
      "zh-TW",
      "Confidential line",
      "機密句子",
      "m_discard",
    ]);
    // Shared phrase saved in both discarded and kept meetings -> meeting_id becomes NULL.
    db.run(CAPTION_TRANSLATIONS_UPSERT_SQL, [
      "en",
      "zh-TW",
      "Good morning",
      "早安",
      "m_discard",
    ]);
    db.run(CAPTION_TRANSLATIONS_UPSERT_SQL, [
      "en",
      "zh-TW",
      "Good morning",
      "早安",
      "m_keep",
    ]);
    // Voiceprint enrolled from discarded meeting + voiceprint from kept meeting.
    db.run(
      `INSERT INTO voiceprints (id, speaker_name, source_id, source_kind, speaker_label, embedding_json, speech_seconds, is_seeded)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ["local:1", "Alice", "m_discard", "mobile_meeting", "Alice", "[1,0]", 15, 0]
    );
    db.run(
      `INSERT INTO voiceprints (id, speaker_name, source_id, source_kind, speaker_label, embedding_json, speech_seconds, is_seeded)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ["local:2", "Bob", "m_keep", "mobile_meeting", "Bob", "[0,1]", 20, 0]
    );

    for (const sql of DELETE_MEETING_SQL_STEPS) {
      db.run(sql, ["m_discard"]);
    }

    const remainingTranslations = db
      .query("SELECT source_text, meeting_id FROM caption_translations_v2")
      .all() as { source_text: string; meeting_id: string | null }[];
    expect(remainingTranslations).toEqual([
      { source_text: "Good morning", meeting_id: null },
    ]);

    const remainingVoiceprints = db
      .query("SELECT source_id, speaker_name FROM voiceprints")
      .all() as { source_id: string; speaker_name: string }[];
    expect(remainingVoiceprints).toEqual([
      { source_id: "m_keep", speaker_name: "Bob" },
    ]);

    const remainingTranscripts = db
      .query("SELECT id FROM transcripts WHERE meeting_id = 'm_discard'")
      .all();
    expect(remainingTranscripts).toEqual([]);
  });

  test("VOICEPRINT_LEGACY_NORMALIZATION_SQL deduplicates turn:Chi alongside turn:Chi Ejimofor safely (64 -> 63)", () => {
    const db = createTestDb();
    const insert = db.prepare(
      `INSERT INTO voiceprints (id, speaker_name, source_id, source_kind, speaker_label, embedding_json, speech_seconds, is_seeded)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );

    // 62 distinct sources with turn:Chi Ejimofor
    for (let i = 1; i <= 62; i += 1) {
      insert.run(
        `seed:s${i}:full`,
        "Chi Ejimofor",
        `src_${i}`,
        "synced",
        "turn:Chi Ejimofor",
        "[1,0,0,0]",
        20,
        1
      );
    }
    // Duplicate legacy turn:Chi on src_1 (MUST be deleted rather than throwing UNIQUE conflict!)
    insert.run(
      "seed:s1:legacy",
      "Chi",
      "src_1",
      "synced",
      "turn:Chi",
      "[1,0,0,0]",
      18,
      1
    );
    // Standalone legacy turn:Chi on src_63 (no full row -> MUST be upgraded in-place!)
    insert.run(
      "seed:s63:legacy",
      "Simon",
      "src_63",
      "synced",
      "turn:Chi",
      "[1,0,0,0]",
      22,
      1
    );

    const beforeCount = (
      db.query("SELECT COUNT(*) as c FROM voiceprints").get() as { c: number }
    ).c;
    expect(beforeCount).toBe(64);

    for (const sql of VOICEPRINT_LEGACY_NORMALIZATION_SQL) {
      db.run(sql);
    }

    const afterCount = (
      db.query("SELECT COUNT(*) as c FROM voiceprints").get() as { c: number }
    ).c;
    expect(afterCount).toBe(63);

    const distinctNames = db
      .query("SELECT DISTINCT speaker_name, speaker_label FROM voiceprints")
      .all() as { speaker_name: string; speaker_label: string }[];
    expect(distinctNames).toEqual([
      { speaker_name: "Chi Ejimofor", speaker_label: "turn:Chi Ejimofor" },
    ]);
  });
});
