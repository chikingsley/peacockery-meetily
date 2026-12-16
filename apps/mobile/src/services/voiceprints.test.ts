import { describe, expect, test } from "bun:test";
import { Database, type SQLQueryBindings } from "bun:sqlite";
import {
  MAX_GALLERY_BATCH_SAMPLES,
  VoiceApiClient,
  VoiceApiError,
  type VoiceprintEntry,
  type VoiceprintSampleView,
  type VoiceprintSpeakerView,
} from "@peacockery-meetily/shared";

import {
  migrateDatabaseSchema,
  type SqliteBindValue,
  type SqliteDatabaseLike,
} from "../db/schema-sql";
import {
  applyCloudGalleryDeltaDb,
  getVoiceprintSyncStateDb,
  listCloudSampleIdsForMeetingDb,
  listPendingSampleDeletionsDb,
  listPendingVoiceprintEnrollmentsDb,
  listVoiceprintSummariesDb,
  loadAllVoiceprintsDb,
  renameSpeakerInMeetingDb,
  upsertLocalVoiceprintDb,
} from "../db/voiceprint-db";
import {
  LiveRecordingControllerCore,
  type LiveRecorderCallbacks,
  type LiveRecorderDeps,
  type PcmRecorderLike,
} from "./live-recorder-core";
import { remapPreviewSpeaker, SpeakerAliasMap } from "./speaker-aliases";
import { identifyMeetingSpeakersCore } from "./voiceprint-matcher";
import { VoiceprintSyncCoordinator } from "./voiceprint-sync-coordinator";
import {
  cleanupDiscardedMeetingVoiceprintsCore,
  deleteCloudSampleCore,
  deleteCloudSpeakerCore,
  enrollSpeakerFromMeetingCore,
  mergeCloudSpeakersCore,
  renameCloudSpeakerCore,
  syncCloudVoiceprintsCore,
  updateCloudSpeakerMetadataCore,
  type SyncCloudVoiceprintsResult,
} from "./voiceprints-core";

function createSqliteAdapter(options?: {
  strictTransactions?: boolean;
  onBeginTransaction?: () => Promise<void>;
}): { raw: Database; db: SqliteDatabaseLike } {
  const raw = new Database(":memory:");
  raw.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE meetings (
      id TEXT PRIMARY KEY NOT NULL,
      title TEXT NOT NULL,
      audio_path TEXT,
      status TEXT NOT NULL DEFAULT 'stopped'
    );
    CREATE TABLE transcripts (
      id TEXT PRIMARY KEY NOT NULL,
      meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
      source TEXT NOT NULL DEFAULT 'live',
      speaker TEXT,
      transcript TEXT NOT NULL,
      timestamp TEXT NOT NULL DEFAULT '00:00:00',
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

  let inTx = false;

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
      if (options?.strictTransactions && inTx) {
        throw new Error("cannot start a transaction within a transaction");
      }
      inTx = true;
      raw.exec("BEGIN");
      try {
        if (options?.onBeginTransaction) {
          await options.onBeginTransaction();
        }
        await task();
        raw.exec("COMMIT");
      } catch (err) {
        raw.exec("ROLLBACK");
        throw err;
      } finally {
        inTx = false;
      }
    },
  };

  return { raw, db };
}

function makeSpeakerView(
  overrides: Partial<VoiceprintSpeakerView> & { id: string; display_name: string }
): VoiceprintSpeakerView {
  return {
    namespace: "team-a",
    aliases: [],
    email: null,
    company: null,
    phone: null,
    contact_ref: null,
    notes: null,
    revision: 1,
    sample_count: 1,
    speech_seconds: 15.0,
    created_at: "2026-12-16T00:00:00.000Z",
    updated_at: "2026-12-16T01:00:00.000Z",
    deleted_at: null,
    ...overrides,
  };
}

function makeSampleView(
  overrides: Partial<VoiceprintSampleView> & {
    id: string;
    speaker_id: string;
    speaker_name: string;
    source_id: string;
  }
): VoiceprintSampleView {
  return {
    namespace: "team-a",
    model: "wespeaker-samresnet100-vb2",
    source_kind: "mobile_meeting",
    speaker_label: "Speaker 1",
    speech_seconds: 12.0,
    revision: 1,
    embedding: [1, 0, 0, 0],
    created_at: "2026-12-16T00:00:00.000Z",
    updated_at: "2026-12-16T01:00:00.000Z",
    deleted_at: null,
    ...overrides,
  };
}

describe("identifyMeetingSpeakersCore", () => {
  const gallery: VoiceprintEntry[] = [
    { id: "alex rivera", label: "Alex Rivera", voiceprint: [1, 0, 0, 0] },
    { id: "jordan patel", label: "Jordan Patel", voiceprint: [0, 1, 0, 0] },
  ];

  test("auto-names Speaker 1 at 6s early tier and resolves mid-monologue Speaker 2 split via prior_labels + exclusive:false", async () => {
    const capturedRequests: Record<string, unknown>[] = [];
    const mockFetch: typeof fetch = (async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      capturedRequests.push(body);
      const segs = body.segments_by_speaker as Record<string, unknown>;
      const speakers = Object.keys(segs).map((speaker) => ({
        speaker,
        matched_label: "Alex Rivera",
        matched_id: "alex rivera",
        score: 0.72,
        margin: 0.25,
        tier: "auto",
        candidates: [{ id: "alex rivera", label: "Alex Rivera", score: 0.72 }],
        speech_seconds: 6.5,
        windows_used: 2,
      }));
      return new Response(
        JSON.stringify({
          model: "wespeaker-samresnet100-vb2",
          embedding_dim: 256,
          processing_s: 0.2,
          speakers,
        }),
        { status: 200 }
      );
    }) as typeof fetch;

    const client = new VoiceApiClient({
      baseUrl: "https://voice-lab.peacockery.studio",
      apiKey: "pv_lab_testkey",
      fetchImpl: mockFetch,
    });

    const aliases = new SpeakerAliasMap();
    const probedTiers = new Map<string, number>();
    const renamedInDb: [string, string][] = [];

    // Phase 1: Speaker 1 accumulates 6.5s of clean speech -> triggers 6s early tier.
    const rowsPhase1 = [
      {
        speaker: "Speaker 1",
        transcript: "Hello everyone let us walk through the updated supplier timeline today.",
        audio_start_time: 0.0,
        audio_end_time: 6.5,
      },
    ];

    const res1 = await identifyMeetingSpeakersCore({
      client,
      gallery,
      rows: rowsPhase1,
      isLiveProbe: true,
      alreadyProbedTiers: probedTiers,
      selfCanonical: "Alex Rivera",
      packSegments: async (segmentsBySpeaker) => ({
        wavBase64: "UklGRg==",
        segmentsBySpeaker,
        totalSeconds: 6.5,
      }),
      onAutoNamed: async (speaker, matched) => {
        renamedInDb.push([speaker, matched]);
      },
    });

    expect(res1.probedSpeakers).toEqual([{ speaker: "Speaker 1", tier: 6 }]);
    expect(res1.autoNamed.length).toBe(1);
    expect(res1.autoNamed[0].matchedName).toBe("Alex Rivera");
    for (const p of res1.probedSpeakers) probedTiers.set(p.speaker, p.tier);
    for (const a of res1.autoNamed) aliases.rename(a.speaker, a.matchedName);

    // Subsequent turns and active preview for Speaker 1 stay Alex Rivera.
    expect(aliases.resolve("Speaker 1")).toBe("Alex Rivera");
    expect(
      remapPreviewSpeaker(
        { speaker: "Speaker 1", text: "And next we will check pricing." },
        new Map(res1.autoNamed.map((a) => [a.speaker, a.matchedName]))
      )?.speaker
    ).toBe("Alex Rivera");

    // Phase 2: Scribe splits the same speaker mid-monologue into Speaker 2.
    // Speaker 1 rows are already named Alex Rivera in the transcript.
    const rowsPhase2 = [
      {
        speaker: "Alex Rivera",
        transcript: "Hello everyone let us walk through the updated supplier timeline today.",
        audio_start_time: 0.0,
        audio_end_time: 6.5,
      },
      {
        speaker: "Speaker 2",
        transcript: "We also need to confirm delivery dates for the second batch of valves.",
        audio_start_time: 7.0,
        audio_end_time: 13.8,
      },
    ];

    const res2 = await identifyMeetingSpeakersCore({
      client,
      gallery,
      rows: rowsPhase2,
      isLiveProbe: true,
      alreadyProbedTiers: probedTiers,
      selfCanonical: "Alex Rivera",
      packSegments: async (segmentsBySpeaker) => ({
        wavBase64: "UklGRg==",
        segmentsBySpeaker,
        totalSeconds: 6.8,
      }),
      onAutoNamed: async (speaker, matched) => {
        renamedInDb.push([speaker, matched]);
      },
    });

    // Critical assertions: Alex Rivera was NOT stripped from gallery,
    // exclusive is false, and prior_labels includes Alex Rivera!
    expect(capturedRequests.length).toBe(2);
    const secondPayload = capturedRequests[1];
    const sentGallery = secondPayload.voiceprints as VoiceprintEntry[];
    expect(sentGallery.map((g) => g.label)).toEqual([
      "Alex Rivera",
      "Jordan Patel",
    ]);
    const matching = secondPayload.matching as Record<string, unknown>;
    expect(matching.exclusive).toBe(false);
    expect(matching.prior_labels).toEqual(["Alex Rivera"]);

    expect(res2.probedSpeakers).toEqual([{ speaker: "Speaker 2", tier: 6 }]);
    expect(res2.autoNamed[0]).toMatchObject({
      speaker: "Speaker 2",
      matchedName: "Alex Rivera",
    });
    expect(renamedInDb).toEqual([
      ["Speaker 1", "Alex Rivera"],
      ["Speaker 2", "Alex Rivera"],
    ]);
  });

  test("uses gallery_namespace without uploading inline vectors and falls back locally on non-auth errors", async () => {
    const requests: Record<string, unknown>[] = [];
    let shouldFailFirst = false;

    const mockFetch: typeof fetch = (async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      requests.push(body);
      if (shouldFailFirst && requests.length === 1) {
        return new Response(JSON.stringify({ error: "temporary outage" }), {
          status: 503,
        });
      }
      return new Response(
        JSON.stringify({
          model: "wespeaker-samresnet100-vb2",
          embedding_dim: 256,
          processing_s: 0.1,
          speakers: [
            {
              speaker: "Speaker 1",
              matched_label: "Alice Chen",
              matched_id: "spk_alice",
              score: 0.84,
              margin: 0.3,
              tier: "auto",
              candidates: [
                { id: "spk_alice", label: "Alice Chen", score: 0.84 },
              ],
              speech_seconds: 8.0,
              windows_used: 3,
            },
          ],
        }),
        { status: 200 }
      );
    }) as typeof fetch;

    const client = new VoiceApiClient({
      baseUrl: "https://voice-lab.peacockery.studio",
      apiKey: "pv_lab_testkey",
      fetchImpl: mockFetch,
    });

    const rows = [
      {
        speaker: "Speaker 1",
        raw_speaker: "Speaker 1",
        transcript: "Checking the delivery schedule for this Friday afternoon.",
        audio_start_time: 0.0,
        audio_end_time: 8.0,
      },
    ];

    // 1. Online cloud gallery mode sends gallery_namespace with zero inline vectors.
    const cloudRes = await identifyMeetingSpeakersCore({
      client,
      useCloudGallery: true,
      galleryNamespace: "team-a",
      rows,
      isLiveProbe: true,
      packSegments: async (segmentsBySpeaker) => ({
        wavBase64: "UklGRg==",
        segmentsBySpeaker,
        totalSeconds: 8.0,
      }),
    });
    expect(cloudRes.autoNamed[0]?.matchedName).toBe("Alice Chen");
    expect(requests[0]?.gallery_namespace).toBe("team-a");
    expect(requests[0]?.voiceprints).toBeUndefined();

    // 2. Non-auth error falls back to loadFallbackGallery() inline vectors.
    requests.length = 0;
    shouldFailFirst = true;
    const fallbackRes = await identifyMeetingSpeakersCore({
      client,
      useCloudGallery: true,
      galleryNamespace: "team-a",
      loadFallbackGallery: async () => [
        { id: "spk_alice", label: "Alice Chen", voiceprint: [1, 0, 0, 0] },
      ],
      rows,
      isLiveProbe: false,
      packSegments: async (segmentsBySpeaker) => ({
        wavBase64: "UklGRg==",
        segmentsBySpeaker,
        totalSeconds: 8.0,
      }),
    });
    expect(fallbackRes.autoNamed[0]?.matchedName).toBe("Alice Chen");
    expect(requests.length).toBe(2);
    expect(requests[0]?.gallery_namespace).toBe("team-a");
    expect(requests[1]?.gallery_namespace).toBeUndefined();
    expect((requests[1]?.voiceprints as VoiceprintEntry[]).length).toBe(1);
  });
});

describe("cloud voiceprints sync, cluster re-rename fix, and CRUD", () => {
  test("schema migration is idempotent and backfills transcripts.raw_speaker", async () => {
    const { raw, db } = createSqliteAdapter();
    raw.run("INSERT INTO meetings (id, title) VALUES (?, ?)", ["mtg_old", "Old"]);
    raw.run(
      "INSERT INTO transcripts (id, meeting_id, speaker, transcript) VALUES (?, ?, ?, ?)",
      ["t1", "mtg_old", "Speaker 1", "Legacy row before migration"]
    );

    await migrateDatabaseSchema(db);
    // Running a second time must be a safe no-op.
    await migrateDatabaseSchema(db);

    const row = raw
      .query("SELECT speaker, raw_speaker FROM transcripts WHERE id = 't1'")
      .get() as { speaker: string; raw_speaker: string };
    expect(row).toEqual({ speaker: "Speaker 1", raw_speaker: "Speaker 1" });

    const vpCols = raw.query("PRAGMA table_info(voiceprints)").all() as {
      name: string;
    }[];
    const colNames = new Set(vpCols.map((c) => c.name));
    expect(colNames.has("cloud_sample_id")).toBe(true);
    expect(colNames.has("speaker_id")).toBe(true);
    expect(colNames.has("namespace")).toBe(true);
  });

  test("cluster re-rename (Speaker 1 -> Alice -> Bob) preserves raw_speaker and leaves zero orphan under Alice", async () => {
    const { raw, db } = createSqliteAdapter();
    await migrateDatabaseSchema(db);

    raw.run("INSERT INTO meetings (id, title) VALUES (?, ?)", [
      "mtg_1",
      "Kickoff",
    ]);
    raw.run(
      `INSERT INTO transcripts (id, meeting_id, source, speaker, raw_speaker, transcript, audio_start_time, audio_end_time)
       VALUES (?, ?, 'live', ?, ?, ?, ?, ?)`,
      [
        "t1",
        "mtg_1",
        "Speaker 1",
        "Speaker 1",
        "Let us review the Q4 engineering roadmap and milestones together.",
        0,
        12,
      ]
    );

    const cloudSampleRequests: Record<string, unknown>[] = [];
    const mockFetch: typeof fetch = (async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        namespace: string;
        samples: {
          source_id: string;
          source_kind: string;
          speaker_label: string;
          speaker_name: string;
          email?: string | null;
          company?: string | null;
          phone?: string | null;
          contact_ref?: string | null;
        }[];
      };
      cloudSampleRequests.push(body);
      const item = body.samples[0]!;
      const isBob = item.speaker_name === "Bob Lee";
      const spkId = isBob ? "spk_bob" : "spk_alice";
      const speakers = isBob
        ? [
            makeSpeakerView({
              id: "spk_alice",
              display_name: "Alice Chen",
              sample_count: 0,
              speech_seconds: 0,
            }),
            makeSpeakerView({
              id: "spk_bob",
              display_name: "Bob Lee",
              email: item.email ?? null,
              company: item.company ?? null,
              phone: item.phone ?? null,
              contact_ref: item.contact_ref ?? null,
              sample_count: 1,
              speech_seconds: 12.0,
            }),
          ]
        : [
            makeSpeakerView({
              id: "spk_alice",
              display_name: "Alice Chen",
              sample_count: 1,
              speech_seconds: 12.0,
            }),
          ];

      return new Response(
        JSON.stringify({
          namespace: body.namespace,
          created_speaker_count: 1,
          upserted_count: 1,
          speakers,
          samples: [
            {
              id: "vps_slot_1",
              speaker_id: spkId,
              speaker_name: item.speaker_name,
              namespace: body.namespace,
              model: "wespeaker-samresnet100-vb2",
              source_id: item.source_id,
              source_kind: item.source_kind,
              speaker_label: item.speaker_label,
              speech_seconds: 12.0,
              revision: isBob ? 2 : 1,
              embedding: [0.6, 0.8, 0, 0],
              created_at: "2026-12-16T00:00:00.000Z",
              updated_at: "2026-12-16T01:00:00.000Z",
              deleted_at: null,
            },
          ],
        }),
        { status: 200 }
      );
    }) as typeof fetch;

    const client = new VoiceApiClient({
      baseUrl: "https://voice-lab.peacockery.studio",
      apiKey: "pv_lab_testkey",
      fetchImpl: mockFetch,
    });

    // Step 1: Rename Speaker 1 -> Alice Chen
    const rawLabels1 = await renameSpeakerInMeetingDb(
      db,
      "mtg_1",
      "Speaker 1",
      "Alice Chen"
    );
    expect(rawLabels1).toEqual(["Speaker 1"]);

    const rowsAfter1 = raw
      .query("SELECT * FROM transcripts WHERE meeting_id = 'mtg_1'")
      .all() as {
      speaker: string;
      raw_speaker: string;
      transcript: string;
      audio_start_time: number;
      audio_end_time: number;
    }[];
    expect(rowsAfter1[0]?.speaker).toBe("Alice Chen");
    expect(rowsAfter1[0]?.raw_speaker).toBe("Speaker 1");

    const enroll1 = await enrollSpeakerFromMeetingCore(db, {
      client,
      meetingId: "mtg_1",
      audioPath: "/tmp/mtg_1.wav",
      speakerName: "Alice Chen",
      rawSpeakerLabels: rawLabels1,
      rows: rowsAfter1,
      namespace: "team-a",
      packSegments: async (segs) => ({
        wavBase64: "UklGRg==",
        segmentsBySpeaker: segs,
        totalSeconds: 12,
      }),
    });
    expect(enroll1.enrolled).toBe(true);
    expect(enroll1.speakerLabels).toEqual(["Speaker 1"]);

    // Step 2: Re-rename Alice Chen -> Bob Lee (picked from Phone Contacts!)
    const rawLabels2 = await renameSpeakerInMeetingDb(
      db,
      "mtg_1",
      "Alice Chen",
      "Bob Lee"
    );
    expect(rawLabels2).toEqual(["Speaker 1"]);

    const rowsAfter2 = raw
      .query("SELECT * FROM transcripts WHERE meeting_id = 'mtg_1'")
      .all() as {
      speaker: string;
      raw_speaker: string;
      transcript: string;
      audio_start_time: number;
      audio_end_time: number;
    }[];
    expect(rowsAfter2[0]?.speaker).toBe("Bob Lee");
    expect(rowsAfter2[0]?.raw_speaker).toBe("Speaker 1");

    const enroll2 = await enrollSpeakerFromMeetingCore(db, {
      client,
      meetingId: "mtg_1",
      audioPath: "/tmp/mtg_1.wav",
      speakerName: "Bob Lee",
      rawSpeakerLabels: rawLabels2,
      rows: rowsAfter2,
      namespace: "team-a",
      contact: {
        email: "bob@example.com",
        company: "Northwind",
        phone: "+1-555-0199",
        contactRef: "phone:42",
      },
      packSegments: async (segs) => ({
        wavBase64: "UklGRg==",
        segmentsBySpeaker: segs,
        totalSeconds: 12,
      }),
    });
    expect(enroll2.enrolled).toBe(true);
    expect(enroll2.syncedToCloud).toBe(true);

    // Both cloud calls used raw cluster slot "Speaker 1" (never display name!)
    const firstItem = (
      cloudSampleRequests[0]?.samples as Record<string, unknown>[]
    )[0];
    const secondItem = (
      cloudSampleRequests[1]?.samples as Record<string, unknown>[]
    )[0];
    expect(firstItem?.speaker_label).toBe("Speaker 1");
    expect(secondItem?.speaker_label).toBe("Speaker 1");
    expect(secondItem?.email).toBe("bob@example.com");
    expect(secondItem?.company).toBe("Northwind");
    expect(secondItem?.phone).toBe("+1-555-0199");
    expect(secondItem?.contact_ref).toBe("phone:42");

    // Local SQLite has ONLY 1 sample row under Bob Lee and ZERO orphan under Alice!
    const allVoiceprints = await loadAllVoiceprintsDb(
      db,
      "team-a",
      client.ownerScope
    );
    expect(allVoiceprints.length).toBe(1);
    expect(allVoiceprints[0]?.speaker_name).toBe("Bob Lee");
    expect(allVoiceprints[0]?.speaker_label).toBe("Speaker 1");
    expect(allVoiceprints[0]?.speaker_id).toBe("spk_bob");
  });

  test("delta sync upserts live items, removes tombstones, pushes offline unsynced samples, and preserves cache offline", async () => {
    const { raw, db } = createSqliteAdapter();
    await migrateDatabaseSchema(db);

    const requestedUrls: string[] = [];
    let uploadedBatches = 0;
    let syncPhase = 1;

    const mockFetch: typeof fetch = (async (input, init) => {
      const url = String(input);
      requestedUrls.push(url);

      if (syncPhase === 3) {
        throw new Error("Network request failed");
      }

      if (url.endsWith("/v1/voiceprints/samples") && init?.method === "POST") {
        uploadedBatches += 1;
        return new Response(
          JSON.stringify({
            namespace: "team-a",
            created_speaker_count: 1,
            upserted_count: 1,
            speakers: [
              makeSpeakerView({
                id: "spk_dana",
                display_name: "Dana Patel",
                revision: 3,
                sample_count: 1,
                speech_seconds: 11.0,
              }),
            ],
            samples: [
              makeSampleView({
                id: "vps_dana",
                speaker_id: "spk_dana",
                speaker_name: "Dana Patel",
                source_id: "mtg_offline",
                speech_seconds: 11.0,
                revision: 3,
                embedding: undefined,
              }),
            ],
          }),
          { status: 200 }
        );
      }

      if (url.includes("/v1/voiceprints/gallery")) {
        if (syncPhase === 1) {
          return new Response(
            JSON.stringify({
              namespace: "team-a",
              server_time: "2026-12-16T01:00:00.000Z",
              cursor_revision: 3,
              has_more: false,
              next_revision: null,
              speaker_count: 3,
              sample_count: 3,
              speakers: [
                makeSpeakerView({
                  id: "spk_alice",
                  display_name: "Alice Chen",
                  company: "Acme",
                  email: "alice@example.com",
                  revision: 1,
                }),
                makeSpeakerView({
                  id: "spk_bob",
                  display_name: "Bob Lee",
                  revision: 2,
                }),
                makeSpeakerView({
                  id: "spk_dana",
                  display_name: "Dana Patel",
                  revision: 3,
                }),
              ],
              samples: [
                makeSampleView({
                  id: "vps_alice",
                  speaker_id: "spk_alice",
                  speaker_name: "Alice Chen",
                  source_id: "m1",
                  source_kind: "meeting",
                  speech_seconds: 15,
                  revision: 1,
                  embedding: [1, 0, 0, 0],
                }),
                makeSampleView({
                  id: "vps_bob",
                  speaker_id: "spk_bob",
                  speaker_name: "Bob Lee",
                  source_id: "m2",
                  source_kind: "meeting",
                  speech_seconds: 16,
                  revision: 2,
                  embedding: [0, 1, 0, 0],
                }),
                makeSampleView({
                  id: "vps_dana",
                  speaker_id: "spk_dana",
                  speaker_name: "Dana Patel",
                  source_id: "mtg_offline",
                  source_kind: "mobile_meeting",
                  speech_seconds: 11,
                  revision: 3,
                  embedding: [0, 0, 1, 0],
                }),
              ],
            }),
            { status: 200 }
          );
        }

        // Phase 2: delta sync -> Alice renamed to Alice Wu, Bob deleted (tombstone), Dana sample deleted (tombstone)
        return new Response(
          JSON.stringify({
            namespace: "team-a",
            server_time: "2026-12-16T02:00:00.000Z",
            cursor_revision: 6,
            has_more: false,
            next_revision: null,
            speaker_count: 2,
            sample_count: 1,
            speakers: [
              makeSpeakerView({
                id: "spk_alice",
                display_name: "Alice Wu",
                company: "Acme",
                revision: 4,
                updated_at: "2026-12-16T01:30:00.000Z",
              }),
              makeSpeakerView({
                id: "spk_bob",
                display_name: "Bob Lee",
                revision: 5,
                updated_at: "2026-12-16T01:40:00.000Z",
                deleted_at: "2026-12-16T01:40:00.000Z",
              }),
            ],
            samples: [
              makeSampleView({
                id: "vps_dana",
                speaker_id: "spk_dana",
                speaker_name: "Dana Patel",
                source_id: "mtg_offline",
                speech_seconds: 11,
                revision: 6,
                embedding: undefined,
                updated_at: "2026-12-16T01:45:00.000Z",
                deleted_at: "2026-12-16T01:45:00.000Z",
              }),
            ],
          }),
          { status: 200 }
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const client = new VoiceApiClient({
      baseUrl: "https://voice-lab.peacockery.studio",
      apiKey: "pv_lab_testkey",
      fetchImpl: mockFetch,
    });

    raw.run("INSERT INTO meetings (id, title, status) VALUES (?, ?, 'stopped')", [
      "mtg_offline",
      "Offline Meeting",
    ]);

    // Seed an offline unsynced local sample under active (ownerScope, team-a) before first sync.
    await upsertLocalVoiceprintDb(db, {
      speakerName: "Dana Patel",
      sourceId: "mtg_offline",
      sourceKind: "mobile_meeting",
      speakerLabel: "Speaker 1",
      embedding: [0, 0, 1, 0],
      speechSeconds: 11.0,
      namespace: "team-a",
      ownerScope: client.ownerScope,
      cloudSampleId: null,
      speakerId: null,
      pendingUpload: true,
    });

    // Phase 1: full sync + offline local push
    const res1 = await syncCloudVoiceprintsCore(db, client, {
      namespace: "team-a",
      now: () => "2026-12-16T01:00:05.000Z",
    });
    expect(res1.synced).toBe(true);
    expect(res1.uploadedSamples).toBe(1);
    expect(uploadedBatches).toBe(1);
    expect(res1.speakerCount).toBe(3);
    expect(res1.sampleCount).toBe(3);
    expect(
      (await getVoiceprintSyncStateDb(db, "team-a", client.ownerScope))
        ?.cursor_revision
    ).toBe(3);

    // Phase 2: incremental delta sync with since_revision=3 & include_deleted=true
    syncPhase = 2;
    const res2 = await syncCloudVoiceprintsCore(db, client, {
      namespace: "team-a",
      now: () => "2026-12-16T02:00:05.000Z",
    });
    expect(res2.synced).toBe(true);
    expect(res2.uploadedSamples).toBe(0);
    expect(res2.deltaSpeakers).toBe(2);
    expect(res2.deltaSamples).toBe(1);
    expect(
      requestedUrls.some(
        (u) => u.includes("since_revision=3") && u.includes("include_deleted=true")
      )
    ).toBe(true);

    const summariesAfterDelta = await listVoiceprintSummariesDb(
      db,
      "team-a",
      client.ownerScope
    );
    expect(summariesAfterDelta.speakers.map((s) => s.speaker_name)).toEqual([
      "Alice Wu",
      "Dana Patel",
    ]);
    // Alice's local voiceprint vector inherited the renamed display_name, Bob's & Dana's deleted samples are gone.
    const samplesAfterDelta = await loadAllVoiceprintsDb(
      db,
      "team-a",
      client.ownerScope
    );
    expect(samplesAfterDelta.length).toBe(1);
    expect(samplesAfterDelta[0]?.speaker_name).toBe("Alice Wu");

    // Phase 3: offline failure preserves local cache cleanly without throwing.
    syncPhase = 3;
    const resOffline = await syncCloudVoiceprintsCore(db, client, {
      namespace: "team-a",
    });
    expect(resOffline.synced).toBe(false);
    expect(resOffline.error).toContain("Network request failed");
    expect(resOffline.speakerCount).toBe(2);
    expect(resOffline.sampleCount).toBe(1);
    expect(
      (await loadAllVoiceprintsDb(db, "team-a", client.ownerScope)).length
    ).toBe(1);
  });

  test("cloud speaker rename, 409 conflict, metadata update, merge, and delete stay in sync with local SQLite", async () => {
    const { db } = createSqliteAdapter();
    await migrateDatabaseSchema(db);

    const alice = makeSpeakerView({
      id: "spk_alice",
      display_name: "Alice Chen",
      sample_count: 1,
      speech_seconds: 15,
    });
    const aliDup = makeSpeakerView({
      id: "spk_ali_dup",
      display_name: "Ali",
      sample_count: 1,
      speech_seconds: 10,
    });

    const mockFetch: typeof fetch = (async (input, init) => {
      const url = String(input);
      const body = init?.body
        ? (JSON.parse(String(init.body)) as Record<string, unknown>)
        : undefined;

      if (url.includes("/v1/voiceprints/gallery")) {
        return new Response(
          JSON.stringify({
            namespace: "team-a",
            server_time: "2026-12-16T01:00:00.000Z",
            cursor_revision: 2,
            has_more: false,
            next_revision: null,
            speaker_count: 2,
            sample_count: 2,
            speakers: [alice, aliDup],
            samples: [
              makeSampleView({
                id: "vps_1",
                speaker_id: "spk_alice",
                speaker_name: "Alice Chen",
                source_id: "m1",
                source_kind: "meeting",
                speech_seconds: 15,
                revision: 1,
                embedding: [1, 0, 0, 0],
              }),
              makeSampleView({
                id: "vps_2",
                speaker_id: "spk_ali_dup",
                speaker_name: "Ali",
                source_id: "m2",
                source_kind: "meeting",
                speech_seconds: 10,
                revision: 2,
                embedding: [0.95, 0.31, 0, 0],
              }),
            ],
          }),
          { status: 200 }
        );
      }

      if (
        url.endsWith("/v1/voiceprints/speakers/spk_ali_dup") &&
        init?.method === "PATCH"
      ) {
        return new Response(
          JSON.stringify({
            error: "a live speaker with name 'Alice Chen' already exists",
          }),
          { status: 409 }
        );
      }

      if (
        url.endsWith("/v1/voiceprints/speakers/spk_alice") &&
        init?.method === "PATCH"
      ) {
        return new Response(
          JSON.stringify({
            ...alice,
            display_name: (body?.display_name as string) ?? alice.display_name,
            company: (body?.company as string | null) ?? alice.company,
            email: (body?.email as string | null) ?? alice.email,
            aliases: (body?.aliases as string[]) ?? alice.aliases,
            revision: 3,
            updated_at: "2026-12-16T02:00:00.000Z",
          }),
          { status: 200 }
        );
      }

      if (
        url.endsWith("/v1/voiceprints/speakers/spk_alice/merge") &&
        init?.method === "POST"
      ) {
        return new Response(
          JSON.stringify({
            merged_source_speaker_id: "spk_ali_dup",
            moved_sample_count: 1,
            superseded_sample_count: 0,
            speaker: {
              ...alice,
              display_name: "Alice Lin",
              company: "Acme Corp",
              email: "alice@acme.example",
              aliases: ["Ali", "A. Lin"],
              revision: 4,
              sample_count: 2,
              speech_seconds: 25,
              updated_at: "2026-12-16T02:05:00.000Z",
            },
          }),
          { status: 200 }
        );
      }

      if (
        url.endsWith("/v1/voiceprints/samples/vps_2") &&
        init?.method === "DELETE"
      ) {
        return new Response(
          JSON.stringify({ deleted: true, sample_id: "vps_2" }),
          { status: 200 }
        );
      }

      if (
        url.endsWith("/v1/voiceprints/speakers/spk_alice") &&
        init?.method === "DELETE"
      ) {
        return new Response(
          JSON.stringify({ deleted: true, speaker_id: "spk_alice" }),
          { status: 200 }
        );
      }

      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const client = new VoiceApiClient({
      baseUrl: "https://voice-lab.peacockery.studio",
      apiKey: "pv_lab_testkey",
      fetchImpl: mockFetch,
    });

    await syncCloudVoiceprintsCore(db, client, { namespace: "team-a" });

    // 409 conflict propagates cleanly for UI to offer "Merge instead".
    try {
      await renameCloudSpeakerCore(db, client, "spk_ali_dup", "Alice Chen");
      throw new Error("Expected 409 conflict");
    } catch (err) {
      expect(err).toBeInstanceOf(VoiceApiError);
      expect((err as VoiceApiError).status).toBe(409);
    }

    // Metadata + rename updates both voiceprint_speakers and voiceprints.speaker_name.
    await updateCloudSpeakerMetadataCore(db, client, "spk_alice", {
      display_name: "Alice Lin",
      company: "Acme Corp",
      email: "alice@acme.example",
      aliases: ["A. Lin"],
    });
    const afterUpdate = await listVoiceprintSummariesDb(
      db,
      "team-a",
      client.ownerScope
    );
    const updatedAlice = afterUpdate.speakers.find((s) => s.id === "spk_alice");
    expect(updatedAlice?.speaker_name).toBe("Alice Lin");
    expect(updatedAlice?.company).toBe("Acme Corp");
    expect(updatedAlice?.email).toBe("alice@acme.example");
    expect(updatedAlice?.aliases).toEqual(["A. Lin"]);

    // Merge moves sample vps_2 under spk_alice and removes spk_ali_dup locally.
    const merged = await mergeCloudSpeakersCore(
      db,
      client,
      "spk_alice",
      "spk_ali_dup"
    );
    expect(merged.moved_sample_count).toBe(1);
    const afterMergeSummaries = await listVoiceprintSummariesDb(
      db,
      "team-a",
      client.ownerScope
    );
    expect(afterMergeSummaries.speakers.length).toBe(1);
    expect(afterMergeSummaries.speakers[0]?.sample_count).toBe(2);

    // Delete single sample decrements local sample count.
    await deleteCloudSampleCore(db, client, "vps_2");
    expect(
      (await loadAllVoiceprintsDb(db, "team-a", client.ownerScope)).length
    ).toBe(1);

    // Delete speaker removes speaker and remaining samples locally.
    await deleteCloudSpeakerCore(db, client, "spk_alice");
    const afterDelete = await listVoiceprintSummariesDb(
      db,
      "team-a",
      client.ownerScope
    );
    expect(afterDelete.speakerCount).toBe(0);
    expect(afterDelete.totalSamples).toBe(0);
  });

  test("forwards Phone Contact metadata even on short (<4s) turns and reassigns cached local slot offline", async () => {
    const { raw, db } = createSqliteAdapter();
    await migrateDatabaseSchema(db);
    raw.run(
      "INSERT INTO meetings (id, title, audio_path, status) VALUES (?, ?, ?, 'stopped')",
      ["mtg_short", "Short Turn Call", "/tmp/mtg_short.wav"]
    );
    raw.run(
      "INSERT INTO meetings (id, title, status) VALUES (?, ?, 'stopped')",
      ["mtg_re", "Reassign Offline Call"]
    );

    const speakerUpserts: Record<string, unknown>[] = [];
    const mockFetch: typeof fetch = (async (input, init) => {
      const url = String(input);
      const body = init?.body
        ? (JSON.parse(String(init.body)) as Record<string, unknown>)
        : {};
      if (url.endsWith("/v1/voiceprints/speakers") && init?.method === "POST") {
        speakerUpserts.push(body);
        return new Response(
          JSON.stringify(
            makeSpeakerView({
              id: "spk_claire",
              display_name: String(body.display_name),
              email: (body.email as string | null) ?? null,
              company: (body.company as string | null) ?? null,
              phone: (body.phone as string | null) ?? null,
              contact_ref: (body.contact_ref as string | null) ?? null,
              sample_count: 0,
              speech_seconds: 0,
            })
          ),
          { status: 201 }
        );
      }
      throw new Error("Offline");
    }) as typeof fetch;

    const client = new VoiceApiClient({
      baseUrl: "https://voice-lab.peacockery.studio",
      apiKey: "pv_lab_testkey",
      fetchImpl: mockFetch,
    });

    // 1. Short turn (2.0s < 4.0s) picked from Phone Contacts still upserts cloud speaker metadata.
    const shortRes = await enrollSpeakerFromMeetingCore(db, {
      client,
      meetingId: "mtg_short",
      audioPath: "/tmp/mtg_short.wav",
      speakerName: "Claire Sato",
      rawSpeakerLabels: ["Speaker 1"],
      rows: [
        {
          speaker: "Claire Sato",
          raw_speaker: "Speaker 1",
          transcript: "Sounds good, thank you.",
          audio_start_time: 0,
          audio_end_time: 2.0,
        },
      ],
      namespace: "team-a",
      contact: {
        email: "claire@acme.example",
        company: "Acme Corp",
        phone: "+1-555-0188",
        contactRef: "phone:88",
      },
      packSegments: async (segs) => ({
        wavBase64: "UklGRg==",
        segmentsBySpeaker: segs,
        totalSeconds: 2.0,
      }),
    });
    expect(shortRes.enrolled).toBe(false);
    expect(shortRes.syncedToCloud).toBe(true);
    expect(speakerUpserts.length).toBe(1);
    expect(speakerUpserts[0]).toMatchObject({
      namespace: "team-a",
      display_name: "Claire Sato",
      email: "claire@acme.example",
      company: "Acme Corp",
      phone: "+1-555-0188",
      contact_ref: "phone:88",
    });

    // 2. Existing enrolled slot reassigned offline leaves zero orphan under old name.
    await upsertLocalVoiceprintDb(db, {
      speakerName: "Alice Chen",
      sourceId: "mtg_re",
      sourceKind: "mobile_meeting",
      speakerLabel: "Speaker 2",
      embedding: [0, 1, 0, 0],
      speechSeconds: 14.0,
      namespace: "team-a",
      ownerScope: client.ownerScope,
      cloudSampleId: "vps_old",
      speakerId: "spk_alice",
      pendingUpload: false,
    });

    const offlineReassign = await enrollSpeakerFromMeetingCore(db, {
      client: null,
      ownerScope: client.ownerScope,
      meetingId: "mtg_re",
      audioPath: null,
      speakerName: "David Park",
      rawSpeakerLabels: ["Speaker 2"],
      rows: [
        {
          speaker: "David Park",
          raw_speaker: "Speaker 2",
          transcript: "Checking back in on the hardware validation run.",
          audio_start_time: 0,
          audio_end_time: 14.0,
        },
      ],
      namespace: "team-a",
      packSegments: async () => ({
        wavBase64: "",
        segmentsBySpeaker: {},
        totalSeconds: 0,
      }),
    });
    expect(offlineReassign.enrolled).toBe(true);
    expect(offlineReassign.syncedToCloud).toBe(false);

    const remaining = await loadAllVoiceprintsDb(
      db,
      "team-a",
      client.ownerScope
    );
    expect(remaining.length).toBe(1);
    expect(remaining[0]?.speaker_name).toBe("David Park");
    expect(remaining[0]?.speaker_label).toBe("Speaker 2");
    expect(remaining[0]?.pending_upload).toBe(true);
  });
});

describe("Review B regression probes (cross-namespace, races, offline queue, tombstones, concurrency, discard)", () => {
  test("Probe 1 (Critical #2 + Medium #1): isolates namespaces and owner_scopes, preserves legacy rows non-pending, and resets cursor on credential change", async () => {
    const { raw, db } = createSqliteAdapter();

    // Insert a legacy pre-cloud local row BEFORE migration.
    raw.run(
      `INSERT INTO voiceprints (id, speaker_name, source_id, source_kind, speaker_label, embedding_json, speech_seconds, is_seeded)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
      ["legacy:precloud", "Old Local Person", "mtg_legacy", "mobile_meeting", "Speaker 1", "[0.5,0.5,0,0]", 15]
    );
    await migrateDatabaseSchema(db);

    const uploadedByNamespace: Record<string, Record<string, unknown>[]> = {};
    const galleryCalls: string[] = [];

    const makeMockFetch = (): typeof fetch =>
      (async (input, init) => {
        const url = String(input);
        const body = init?.body
          ? (JSON.parse(String(init.body)) as Record<string, unknown>)
          : undefined;
        if (url.endsWith("/v1/voiceprints/samples") && init?.method === "POST") {
          const ns = String(body?.namespace ?? "default");
          const samples = (body?.samples as Record<string, unknown>[]) ?? [];
          uploadedByNamespace[ns] = [
            ...(uploadedByNamespace[ns] ?? []),
            ...samples,
          ];
          return new Response(
            JSON.stringify({
              namespace: ns,
              created_speaker_count: 1,
              upserted_count: samples.length,
              speakers: samples.map((s, idx) =>
                makeSpeakerView({
                  id: `spk_${ns}_${idx}`,
                  namespace: ns,
                  display_name: String(s.speaker_name),
                  revision: idx + 1,
                })
              ),
              samples: samples.map((s, idx) =>
                makeSampleView({
                  id: `vps_${ns}_${idx}`,
                  namespace: ns,
                  speaker_id: `spk_${ns}_${idx}`,
                  speaker_name: String(s.speaker_name),
                  source_id: String(s.source_id),
                  source_kind: String(s.source_kind),
                  speaker_label: String(s.speaker_label),
                  speech_seconds: Number(s.speech_seconds ?? 12),
                  revision: idx + 1,
                  embedding: [0, 1, 0, 0],
                })
              ),
            }),
            { status: 200 }
          );
        }
        if (url.includes("/v1/voiceprints/gallery")) {
          galleryCalls.push(url);
          const parsed = new URL(url);
          const ns = parsed.searchParams.get("namespace") ?? "default";
          return new Response(
            JSON.stringify({
              namespace: ns,
              server_time: "2026-12-16T03:00:00.000Z",
              cursor_revision: 10,
              has_more: false,
              next_revision: null,
              speaker_count: 0,
              sample_count: 0,
              speakers: [],
              samples: [],
            }),
            { status: 200 }
          );
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

    const clientA = new VoiceApiClient({
      baseUrl: "https://voice-lab.peacockery.studio",
      apiKey: "pv_lab_account_alpha",
      fetchImpl: makeMockFetch(),
    });
    const clientB = new VoiceApiClient({
      baseUrl: "https://voice-lab.peacockery.studio",
      apiKey: "pv_lab_account_beta",
      fetchImpl: makeMockFetch(),
    });

    raw.run("INSERT INTO meetings (id, title, status) VALUES (?, ?, 'stopped')", [
      "mtg_shared",
      "Cross-NS Meeting",
    ]);

    // 1. Offline Alice enrolled in namespace "team-a" under clientA.
    await upsertLocalVoiceprintDb(db, {
      speakerName: "Alice",
      sourceId: "mtg_shared",
      sourceKind: "mobile_meeting",
      speakerLabel: "Speaker 1",
      embedding: [1, 0, 0, 0],
      speechSeconds: 12.0,
      namespace: "team-a",
      ownerScope: clientA.ownerScope,
      cloudSampleId: null,
      speakerId: null,
      pendingUpload: true,
    });

    // 2. Switch to namespace "team-b" and rename the same slot WITHOUT audio:
    //    MUST NOT find team-a's Alice embedding, MUST NOT upload Alice as Bob in team-b,
    //    and MUST NOT overwrite team-a's local Alice row!
    const teamBNoAudio = await enrollSpeakerFromMeetingCore(db, {
      client: clientA,
      meetingId: "mtg_shared",
      audioPath: null,
      speakerName: "Bob",
      rawSpeakerLabels: ["Speaker 1"],
      rows: [
        {
          speaker: "Bob",
          raw_speaker: "Speaker 1",
          transcript: "We are discussing the namespace B quarterly milestones now.",
          audio_start_time: 0,
          audio_end_time: 12.0,
        },
      ],
      namespace: "team-b",
      packSegments: async () => ({
        wavBase64: "",
        segmentsBySpeaker: {},
        totalSeconds: 0,
      }),
    });
    expect(teamBNoAudio.enrolled).toBe(false);
    expect(uploadedByNamespace["team-b"] ?? []).toEqual([]);

    // 3. Now enroll Bob WITH audio in "team-b": coexists cleanly alongside Alice in "team-a"!
    const teamBWithAudio = await enrollSpeakerFromMeetingCore(db, {
      client: clientA,
      meetingId: "mtg_shared",
      audioPath: "/tmp/shared.wav",
      speakerName: "Bob",
      rawSpeakerLabels: ["Speaker 1"],
      rows: [
        {
          speaker: "Bob",
          raw_speaker: "Speaker 1",
          transcript: "We are discussing the namespace B quarterly milestones now.",
          audio_start_time: 0,
          audio_end_time: 12.0,
        },
      ],
      namespace: "team-b",
      packSegments: async (segs) => ({
        wavBase64: "UklGRg==",
        segmentsBySpeaker: segs,
        totalSeconds: 12.0,
      }),
    });
    expect(teamBWithAudio.enrolled).toBe(true);

    // team-a STILL has Alice untouched!
    const teamARows = await loadAllVoiceprintsDb(
      db,
      "team-a",
      clientA.ownerScope
    );
    expect(teamARows.map((r) => [r.namespace, r.speaker_name])).toEqual([
      ["team-a", "Alice"],
    ]);

    // team-b has ONLY Bob!
    const teamBRows = await loadAllVoiceprintsDb(
      db,
      "team-b",
      clientA.ownerScope
    );
    expect(teamBRows.map((r) => [r.namespace, r.speaker_name])).toEqual([
      ["team-b", "Bob"],
    ]);

    // 4. Sync "default" under clientA: legacy pre-cloud row MUST NOT be auto-uploaded!
    await syncCloudVoiceprintsCore(db, clientA, { namespace: "default" });
    expect(uploadedByNamespace["default"] ?? []).toEqual([]);

    // 5. Sync "team-b" under clientA -> cursor_revision = 10; switching to clientB
    //    MUST start with NO cursor (full sync without since_revision) and never store raw API keys!
    await syncCloudVoiceprintsCore(db, clientA, { namespace: "team-b" });
    const stateA = await getVoiceprintSyncStateDb(
      db,
      "team-b",
      clientA.ownerScope
    );
    expect(stateA?.cursor_revision).toBe(10);
    expect(stateA?.owner_scope).not.toContain("pv_lab_account_alpha");

    const stateBBefore = await getVoiceprintSyncStateDb(
      db,
      "team-b",
      clientB.ownerScope
    );
    expect(stateBBefore).toBeNull();

    galleryCalls.length = 0;
    await syncCloudVoiceprintsCore(db, clientB, { namespace: "team-b" });
    expect(galleryCalls.length).toBe(1);
    expect(galleryCalls[0]).not.toContain("since_revision=");
  });

  test("Probe 2 (High #4): serializes rapid out-of-order re-renames (Speaker 1 -> Alice -> Bob with slow Alice) so Alice never overwrites Bob", async () => {
    const { raw, db } = createSqliteAdapter();
    await migrateDatabaseSchema(db);
    raw.run("INSERT INTO meetings (id, title, status) VALUES (?, ?, 'stopped')", [
      "mtg_race",
      "Rapid Rename",
    ]);

    let releaseAliceFetch!: () => void;
    let markAliceStarted!: () => void;
    const aliceStartedPromise = new Promise<void>((resolve) => {
      markAliceStarted = resolve;
    });

    const cloudOrder: string[] = [];
    let cloudD1Speaker = "";

    const mockFetch: typeof fetch = (async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        namespace: string;
        samples: {
          source_id: string;
          source_kind: string;
          speaker_label: string;
          speaker_name: string;
        }[];
      };
      const item = body.samples[0]!;
      if (item.speaker_name === "Alice") {
        markAliceStarted();
        await new Promise<void>((resolve) => {
          releaseAliceFetch = resolve;
        });
      }
      cloudOrder.push(item.speaker_name);
      cloudD1Speaker = item.speaker_name;
      const rev = cloudOrder.length;
      return new Response(
        JSON.stringify({
          namespace: body.namespace,
          created_speaker_count: 1,
          upserted_count: 1,
          speakers: [
            makeSpeakerView({
              id: `spk_${item.speaker_name.toLowerCase()}`,
              display_name: item.speaker_name,
              revision: rev,
            }),
          ],
          samples: [
            makeSampleView({
              id: `vps_${item.speaker_name.toLowerCase()}`,
              speaker_id: `spk_${item.speaker_name.toLowerCase()}`,
              speaker_name: item.speaker_name,
              source_id: item.source_id,
              speaker_label: item.speaker_label,
              revision: rev,
              embedding: [0.6, 0.8, 0, 0],
            }),
          ],
        }),
        { status: 200 }
      );
    }) as typeof fetch;

    const client = new VoiceApiClient({
      baseUrl: "https://voice-lab.peacockery.studio",
      apiKey: "pv_lab_race_key",
      fetchImpl: mockFetch,
    });

    const baseTurns = [
      {
        speaker: "Alice",
        raw_speaker: "Speaker 1",
        transcript: "Checking in on the engineering timeline for the launch.",
        audio_start_time: 0,
        audio_end_time: 10,
      },
    ];

    // Kick off slow Speaker 1 -> Alice enrollment.
    const alicePromise = enrollSpeakerFromMeetingCore(db, {
      client,
      meetingId: "mtg_race",
      audioPath: "/tmp/race.wav",
      speakerName: "Alice",
      rawSpeakerLabels: ["Speaker 1"],
      rows: baseTurns,
      namespace: "team-a",
      packSegments: async (segs) => ({
        wavBase64: "UklGRg==",
        segmentsBySpeaker: segs,
        totalSeconds: 10,
      }),
    });

    // Wait until Alice's cloud HTTP request is in flight.
    await aliceStartedPromise;

    // Rapidly rename Alice -> Bob while Alice's HTTP request is still in flight.
    const bobPromise = enrollSpeakerFromMeetingCore(db, {
      client,
      meetingId: "mtg_race",
      audioPath: "/tmp/race.wav",
      speakerName: "Bob",
      rawSpeakerLabels: ["Speaker 1"],
      rows: [{ ...baseTurns[0]!, speaker: "Bob" }],
      namespace: "team-a",
      packSegments: async (segs) => ({
        wavBase64: "UklGRg==",
        segmentsBySpeaker: segs,
        totalSeconds: 10,
      }),
    });

    // Give microtasks a tick: Bob's desired assignment MUST be durably recorded immediately
    // BEFORE slow Alice finishes!
    await new Promise((r) => setTimeout(r, 10));
    const pendingWhileAliceInFlight = await listPendingVoiceprintEnrollmentsDb(
      db,
      "team-a",
      client.ownerScope
    );
    expect(pendingWhileAliceInFlight.length).toBe(1);
    expect(pendingWhileAliceInFlight[0]?.display_name).toBe("Bob");

    // Release slow Alice HTTP request.
    releaseAliceFetch();
    await Promise.all([alicePromise, bobPromise]);

    // Cloud D1 received Bob strictly AFTER Alice, ending on Bob!
    expect(cloudOrder).toEqual(["Alice", "Bob"]);
    expect(cloudD1Speaker).toBe("Bob");

    // Local SQLite ends strictly on Bob with ZERO orphan under Alice and ZERO pending intents!
    const localRows = await loadAllVoiceprintsDb(
      db,
      "team-a",
      client.ownerScope
    );
    expect(localRows.length).toBe(1);
    expect(localRows[0]?.speaker_name).toBe("Bob");
    expect(
      await listPendingVoiceprintEnrollmentsDb(db, "team-a", client.ownerScope)
    ).toEqual([]);
  });

  test("Probe 3 (High #5 + Medium #2): queues offline first-time 8s enrollment durably, preserves cached fallback on pack failure, drains via /v1/voiceprint, and chunks > 100 samples", async () => {
    const { raw, db } = createSqliteAdapter();
    await migrateDatabaseSchema(db);

    raw.run(
      "INSERT INTO meetings (id, title, audio_path, status) VALUES (?, ?, ?, 'stopped')",
      ["mtg_off_8s", "Offline 8s Call", "/tmp/off_8s.wav"]
    );
    raw.run(
      `INSERT INTO transcripts (id, meeting_id, source, speaker, raw_speaker, transcript, audio_start_time, audio_end_time)
       VALUES (?, ?, 'live', ?, ?, ?, ?, ?)`,
      [
        "t_off_1",
        "mtg_off_8s",
        "Elena Vance",
        "Speaker 1",
        "Hello everyone we need to confirm the final delivery schedule this afternoon.",
        0,
        8.5,
      ]
    );
    // Deleted meeting intent test: insert meeting now, delete before sync!
    raw.run(
      "INSERT INTO meetings (id, title, audio_path, status) VALUES (?, ?, ?, 'stopped')",
      ["mtg_deleted_later", "Deleted Meeting", "/tmp/deleted.wav"]
    );

    let online = false;
    let createVoiceprintCalls = 0;
    const uploadedBatchSizes: number[] = [];
    const uploadedElenaContact: Record<string, unknown>[] = [];

    const mockFetch: typeof fetch = (async (input, init) => {
      if (!online) {
        throw new Error("Offline network unavailable");
      }
      const url = String(input);
      const body = init?.body
        ? (JSON.parse(String(init.body)) as Record<string, unknown>)
        : undefined;

      if (url.endsWith("/v1/voiceprint") && init?.method === "POST") {
        createVoiceprintCalls += 1;
        return new Response(
          JSON.stringify({
            model: "wespeaker-samresnet100-vb2",
            embedding_dim: 4,
            voiceprint: [0.8, 0.6, 0, 0],
            speech_seconds: 8.5,
            windows_used: 3,
            device: "cpu",
            processing_s: 0.1,
          }),
          { status: 200 }
        );
      }

      if (url.endsWith("/v1/voiceprints/samples") && init?.method === "POST") {
        const samples = (body?.samples as Record<string, unknown>[]) ?? [];
        expect(samples.length).toBeLessThanOrEqual(MAX_GALLERY_BATCH_SAMPLES);
        uploadedBatchSizes.push(samples.length);
        for (const s of samples) {
          if (s.source_id === "mtg_off_8s") {
            uploadedElenaContact.push(s);
          }
        }
        return new Response(
          JSON.stringify({
            namespace: "team-a",
            created_speaker_count: samples.length,
            upserted_count: samples.length,
            speakers: samples.map((s, idx) =>
              makeSpeakerView({
                id: `spk_batch_${uploadedBatchSizes.length}_${idx}`,
                display_name: String(s.speaker_name),
                revision: uploadedBatchSizes.length * 1000 + idx + 1,
              })
            ),
            samples: samples.map((s, idx) =>
              makeSampleView({
                id: `vps_batch_${uploadedBatchSizes.length}_${idx}`,
                speaker_id: `spk_batch_${uploadedBatchSizes.length}_${idx}`,
                speaker_name: String(s.speaker_name),
                source_id: String(s.source_id),
                source_kind: String(s.source_kind),
                speaker_label: String(s.speaker_label),
                speech_seconds: Number(s.speech_seconds ?? 8.5),
                revision: uploadedBatchSizes.length * 1000 + idx + 1,
                embedding: undefined,
              })
            ),
          }),
          { status: 200 }
        );
      }

      if (url.includes("/v1/voiceprints/gallery")) {
        return new Response(
          JSON.stringify({
            namespace: "team-a",
            server_time: "2026-12-16T04:00:00.000Z",
            cursor_revision: 5000,
            has_more: false,
            next_revision: null,
            speaker_count: 0,
            sample_count: 0,
            speakers: [],
            samples: [],
          }),
          { status: 200 }
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const client = new VoiceApiClient({
      baseUrl: "https://voice-lab.peacockery.studio",
      apiKey: "pv_lab_offline_key",
      fetchImpl: mockFetch,
    });

    // 1. Offline first-time 8.5s enrollment (no cached embedding yet!).
    const offlineFirst = await enrollSpeakerFromMeetingCore(db, {
      client,
      meetingId: "mtg_off_8s",
      audioPath: "/tmp/off_8s.wav",
      speakerName: "Elena Vance",
      rawSpeakerLabels: ["Speaker 1"],
      rows: [
        {
          speaker: "Elena Vance",
          raw_speaker: "Speaker 1",
          transcript:
            "Hello everyone we need to confirm the final delivery schedule this afternoon.",
          audio_start_time: 0,
          audio_end_time: 8.5,
        },
      ],
      namespace: "team-a",
      contact: {
        email: "elena@contoso.example",
        company: "Contoso",
        phone: "+1-555-0140",
        contactRef: "phone:101",
      },
      packSegments: async (segs) => ({
        wavBase64: "UklGRg==",
        segmentsBySpeaker: segs,
        totalSeconds: 8.5,
      }),
    });
    expect(offlineFirst.syncedToCloud).toBe(false);
    expect(offlineFirst.queued).toBe(true);

    // Queue an intent for a meeting that will be deleted before reconnect.
    await enrollSpeakerFromMeetingCore(db, {
      client,
      meetingId: "mtg_deleted_later",
      audioPath: "/tmp/deleted.wav",
      speakerName: "Ghost Speaker",
      rawSpeakerLabels: ["Speaker 1"],
      rows: [
        {
          speaker: "Ghost Speaker",
          raw_speaker: "Speaker 1",
          transcript: "This meeting will be deleted before sync happens.",
          audio_start_time: 0,
          audio_end_time: 8.0,
        },
      ],
      namespace: "team-a",
      packSegments: async (segs) => ({
        wavBase64: "UklGRg==",
        segmentsBySpeaker: segs,
        totalSeconds: 8.0,
      }),
    });
    raw.run("DELETE FROM meetings WHERE id = 'mtg_deleted_later'");

    // 2. Audio packing failure fallback: existing cached slot STILL gets reassigned
    //    locally AND durable intent stays queued!
    raw.run(
      "INSERT INTO meetings (id, title, audio_path, status) VALUES (?, ?, ?, 'stopped')",
      ["mtg_pack_fail", "Pack Fail", "/tmp/pack_fail.wav"]
    );
    await upsertLocalVoiceprintDb(db, {
      speakerName: "Old Name",
      sourceId: "mtg_pack_fail",
      sourceKind: "mobile_meeting",
      speakerLabel: "Speaker 1",
      embedding: [0, 0, 0, 1],
      speechSeconds: 10.0,
      namespace: "team-a",
      ownerScope: client.ownerScope,
      cloudSampleId: "vps_existing_pack",
      pendingUpload: false,
    });
    const packFailRes = await enrollSpeakerFromMeetingCore(db, {
      client,
      meetingId: "mtg_pack_fail",
      audioPath: "/tmp/pack_fail.wav",
      speakerName: "New Name",
      rawSpeakerLabels: ["Speaker 1"],
      rows: [
        {
          speaker: "New Name",
          raw_speaker: "Speaker 1",
          transcript: "Audio file cannot be packed right now but cached embedding exists.",
          audio_start_time: 0,
          audio_end_time: 10.0,
        },
      ],
      namespace: "team-a",
      packSegments: async () => {
        throw new Error("Audio file temporarily busy");
      },
    });
    expect(packFailRes.enrolled).toBe(true);
    const packFailRow = (
      await loadAllVoiceprintsDb(db, "team-a", client.ownerScope)
    ).find((r) => r.source_id === "mtg_pack_fail");
    expect(packFailRow?.speaker_name).toBe("New Name");
    expect(packFailRow?.pending_upload).toBe(true);
    const pendingBeforeReconnect = await listPendingVoiceprintEnrollmentsDb(
      db,
      "team-a",
      client.ownerScope
    );
    expect(
      pendingBeforeReconnect.some(
        (p) => p.meeting_id === "mtg_pack_fail" && p.display_name === "New Name"
      )
    ).toBe(true);

    // 3. Seed 203 additional unsynced local samples so total upload count = 205 (> 100)
    //    verifying strict <= 100 batch chunking: [100, 100, 5]!
    for (let i = 0; i < 203; i += 1) {
      raw.run(
        "INSERT INTO meetings (id, title, status) VALUES (?, ?, 'stopped')",
        [`mtg_bulk_${i}`, `Bulk Call ${i}`]
      );
      await upsertLocalVoiceprintDb(db, {
        speakerName: `Batch Speaker ${i}`,
        sourceId: `mtg_bulk_${i}`,
        sourceKind: "mobile_meeting",
        speakerLabel: "Speaker 1",
        embedding: [1, 0, 0, 0],
        speechSeconds: 9.0,
        namespace: "team-a",
        ownerScope: client.ownerScope,
        cloudSampleId: null,
        pendingUpload: true,
      });
    }

    // Reconnect and sync!
    online = true;
    const syncRes = await syncCloudVoiceprintsCore(db, client, {
      namespace: "team-a",
      packSegmentsForAudio: async (_audioPath, segs) => ({
        wavBase64: "UklGRg==",
        segmentsBySpeaker: segs,
        totalSeconds: 8.5,
      }),
    });

    expect(syncRes.synced).toBe(true);
    expect(createVoiceprintCalls).toBe(1);
    expect(uploadedBatchSizes).toEqual([100, 100, 5]);
    expect(syncRes.uploadedSamples).toBe(205);
    expect(uploadedElenaContact.length).toBe(1);
    expect(uploadedElenaContact[0]).toMatchObject({
      speaker_name: "Elena Vance",
      speaker_label: "Speaker 1",
      email: "elena@contoso.example",
      company: "Contoso",
      phone: "+1-555-0140",
      contact_ref: "phone:101",
    });

    // All acknowledged intents AND deleted-meeting intents are now cleared!
    expect(
      await listPendingVoiceprintEnrollmentsDb(db, "team-a", client.ownerScope)
    ).toEqual([]);
  });

  test("Probe 4 (High #6): paginates monotonic since_revision deltas and deletes tombstones strictly by immutable cloud_sample_id without deleting newer slot replacements", async () => {
    const { db } = createSqliteAdapter();
    await migrateDatabaseSchema(db);

    const galleryUrls: string[] = [];
    let callNum = 0;

    const mockFetch: typeof fetch = (async (input) => {
      const url = String(input);
      galleryUrls.push(url);
      callNum += 1;

      // Full sync page 1 (has_more=true, snapshot_revision=8, cursor_revision=5)
      if (callNum === 1) {
        return new Response(
          JSON.stringify({
            namespace: "team-a",
            server_time: "2026-12-16T01:00:00.000Z",
            snapshot_revision: 8,
            cursor_revision: 5,
            has_more: true,
            next_page_token: "tok_full_p2",
            next_revision: null,
            speaker_count: 1,
            sample_count: 1,
            speakers: [
              makeSpeakerView({
                id: "spk_alice",
                display_name: "Alice",
                revision: 5,
              }),
            ],
            samples: [
              makeSampleView({
                id: "vps_old",
                speaker_id: "spk_alice",
                speaker_name: "Alice",
                source_id: "mtg_slot",
                speaker_label: "Speaker 1",
                revision: 5,
                embedding: [1, 0, 0, 0],
              }),
            ],
          }),
          { status: 200 }
        );
      }

      // Full sync page 2 (has_more=false, snapshot_revision=8, cursor_revision=8)
      if (callNum === 2) {
        return new Response(
          JSON.stringify({
            namespace: "team-a",
            server_time: "2026-12-16T01:05:00.000Z",
            snapshot_revision: 8,
            cursor_revision: 8,
            has_more: false,
            next_revision: null,
            speaker_count: 1,
            sample_count: 1,
            speakers: [
              makeSpeakerView({
                id: "spk_bob",
                display_name: "Bob",
                revision: 8,
              }),
            ],
            samples: [
              makeSampleView({
                id: "vps_bob_other",
                speaker_id: "spk_bob",
                speaker_name: "Bob",
                source_id: "mtg_other",
                speaker_label: "Speaker 1",
                revision: 8,
                embedding: [0, 1, 0, 0],
              }),
            ],
          }),
          { status: 200 }
        );
      }

      // Incremental delta page 1 (since_revision=8, snapshot_revision=12): contains BOTH live replacement `vps_new` (rev 10)
      // listed BEFORE tombstone `vps_old` (rev 9) for the EXACT SAME slot!
      if (callNum === 3) {
        return new Response(
          JSON.stringify({
            namespace: "team-a",
            server_time: "2026-12-16T02:00:00.000Z",
            snapshot_revision: 12,
            cursor_revision: 10,
            has_more: true,
            next_page_token: "tok_delta_p2",
            next_revision: null,
            speaker_count: 0,
            sample_count: 2,
            speakers: [],
            samples: [
              // Deliberately put live replacement FIRST and older tombstone SECOND in payload!
              makeSampleView({
                id: "vps_new",
                speaker_id: "spk_bob",
                speaker_name: "Bob",
                source_id: "mtg_slot",
                speaker_label: "Speaker 1",
                revision: 10,
                embedding: [0, 0, 1, 0],
                deleted_at: null,
              }),
              makeSampleView({
                id: "vps_old",
                speaker_id: "spk_alice",
                speaker_name: "Alice",
                source_id: "mtg_slot",
                speaker_label: "Speaker 1",
                revision: 9,
                embedding: undefined,
                deleted_at: "2026-12-16T01:55:00.000Z",
              }),
            ],
          }),
          { status: 200 }
        );
      }

      // Incremental delta page 2 (since_revision=10, snapshot_revision=12): a late tombstone for `vps_old` (rev 11)
      // referencing the same slot MUST NOT touch `vps_new` (different cloud_sample_id)!
      return new Response(
        JSON.stringify({
          namespace: "team-a",
          server_time: "2026-12-16T02:05:00.000Z",
          snapshot_revision: 12,
          cursor_revision: 12,
          has_more: false,
          next_revision: null,
          speaker_count: 0,
          sample_count: 1,
          speakers: [],
          samples: [
            makeSampleView({
              id: "vps_old",
              speaker_id: "spk_alice",
              speaker_name: "Alice",
              source_id: "mtg_slot",
              speaker_label: "Speaker 1",
              revision: 11,
              embedding: undefined,
              deleted_at: "2026-12-16T02:04:00.000Z",
            }),
          ],
        }),
        { status: 200 }
      );
    }) as typeof fetch;

    const client = new VoiceApiClient({
      baseUrl: "https://voice-lab.peacockery.studio",
      apiKey: "pv_lab_tombstone_key",
      fetchImpl: mockFetch,
    });

    // Full sync across 2 pages.
    const fullRes = await syncCloudVoiceprintsCore(db, client, {
      namespace: "team-a",
    });
    expect(fullRes.synced).toBe(true);
    expect(fullRes.cursorRevision).toBe(8);
    expect(galleryUrls[0]).not.toContain("since_revision=");
    expect(galleryUrls[1]).toContain("page_token=tok_full_p2");

    // Incremental sync across 2 pages.
    const deltaRes = await syncCloudVoiceprintsCore(db, client, {
      namespace: "team-a",
    });
    expect(deltaRes.synced).toBe(true);
    expect(deltaRes.cursorRevision).toBe(12);
    expect(galleryUrls[2]).toContain("since_revision=8");
    expect(galleryUrls[2]).toContain("include_deleted=true");
    expect(galleryUrls[3]).toContain("page_token=tok_delta_p2");

    // Live replacement `vps_new` in slot `mtg_slot/Speaker 1` MUST be preserved!
    const rows = await loadAllVoiceprintsDb(db, "team-a", client.ownerScope);
    const slotRow = rows.find((r) => r.source_id === "mtg_slot");
    expect(slotRow?.cloud_sample_id).toBe("vps_new");
    expect(slotRow?.speaker_name).toBe("Bob");
    expect(slotRow?.cloud_revision).toBe(10);

    // Even a stale tombstone targeting `vps_new` at revision 9 (< 10) must be ignored!
    await applyCloudGalleryDeltaDb(
      db,
      {
        namespace: "team-a",
        server_time: "2026-12-16T02:10:00.000Z",
        cursor_revision: 12,
        has_more: false,
        next_revision: null,
        speaker_count: 0,
        sample_count: 1,
        speakers: [],
        samples: [
          makeSampleView({
            id: "vps_new",
            speaker_id: "spk_bob",
            speaker_name: "Bob",
            source_id: "mtg_slot",
            speaker_label: "Speaker 1",
            revision: 9,
            embedding: undefined,
            deleted_at: "2026-12-16T02:09:00.000Z",
          }),
        ],
      },
      {
        ownerScope: client.ownerScope,
        isFullSync: false,
        syncedAt: "2026-12-16T02:10:00.000Z",
      }
    );

    const afterStaleTombstone = await loadAllVoiceprintsDb(
      db,
      "team-a",
      client.ownerScope
    );
    expect(
      afterStaleTombstone.find((r) => r.source_id === "mtg_slot")?.cloud_sample_id
    ).toBe("vps_new");
  });

  test("Probe 5 (High #7): serializes concurrent sync delta and speaker rename transactions without nested-tx errors and protects pending local renames", async () => {
    // Enable strict single-connection transaction guard (throws on any overlapping BEGIN).
    const { raw, db } = createSqliteAdapter({
      strictTransactions: true,
      onBeginTransaction: async () => {
        await new Promise((r) => setTimeout(r, 15));
      },
    });
    await migrateDatabaseSchema(db);

    const ownerScope = new VoiceApiClient({
      baseUrl: "https://voice-lab.peacockery.studio",
      apiKey: "pv_lab_tx_key",
    }).ownerScope;

    raw.run("INSERT INTO meetings (id, title, status) VALUES (?, ?, 'stopped')", [
      "mtg_tx",
      "Concurrent Tx",
    ]);
    raw.run(
      `INSERT INTO transcripts (id, meeting_id, source, speaker, raw_speaker, transcript, audio_start_time, audio_end_time)
       VALUES (?, ?, 'live', ?, ?, ?, ?, ?)`,
      ["t_tx", "mtg_tx", "Alice", "Speaker 1", "Discussing concurrent sync safety.", 0, 12]
    );

    // Seed an existing synced cloud sample under Alice (rev 5).
    await upsertLocalVoiceprintDb(db, {
      speakerName: "Alice",
      sourceId: "mtg_tx",
      sourceKind: "mobile_meeting",
      speakerLabel: "Speaker 1",
      embedding: [1, 0, 0, 0],
      speechSeconds: 12.0,
      namespace: "team-a",
      ownerScope,
      cloudSampleId: "vps_tx_1",
      speakerId: "spk_alice",
      pendingUpload: false,
      cloudRevision: 5,
    });

    // User locally renames Alice -> Bob offline (marks pending_upload=1 + pending_voiceprint_enrollments)
    // CONCURRENTLY with an incoming cloud delta still assigning that slot to Alice at rev 7!
    const renameAndEnroll = (async () => {
      const rawLabels = await renameSpeakerInMeetingDb(
        db,
        "mtg_tx",
        "Alice",
        "Bob"
      );
      await enrollSpeakerFromMeetingCore(db, {
        client: null,
        ownerScope,
        meetingId: "mtg_tx",
        audioPath: null,
        speakerName: "Bob",
        rawSpeakerLabels: rawLabels,
        rows: [
          {
            speaker: "Bob",
            raw_speaker: "Speaker 1",
            transcript: "Discussing concurrent sync safety.",
            audio_start_time: 0,
            audio_end_time: 12,
          },
        ],
        namespace: "team-a",
        packSegments: async () => ({
          wavBase64: "",
          segmentsBySpeaker: {},
          totalSeconds: 0,
        }),
      });
    })();

    const concurrentCloudDelta = applyCloudGalleryDeltaDb(
      db,
      {
        namespace: "team-a",
        server_time: "2026-12-16T05:00:00.000Z",
        cursor_revision: 7,
        has_more: false,
        next_revision: null,
        speaker_count: 1,
        sample_count: 1,
        speakers: [
          makeSpeakerView({
            id: "spk_alice",
            display_name: "Alice Cloud Rename",
            revision: 7,
          }),
        ],
        samples: [
          makeSampleView({
            id: "vps_tx_1",
            speaker_id: "spk_alice",
            speaker_name: "Alice Cloud Rename",
            source_id: "mtg_tx",
            speaker_label: "Speaker 1",
            revision: 7,
            embedding: [1, 0, 0, 0],
          }),
        ],
      },
      {
        ownerScope,
        isFullSync: false,
        syncedAt: "2026-12-16T05:00:00.000Z",
      }
    );

    // Must complete with ZERO nested-transaction errors!
    await Promise.all([renameAndEnroll, concurrentCloudDelta]);

    // Now apply another stale cloud delta AFTER rename completed -> MUST NOT overwrite Bob!
    await applyCloudGalleryDeltaDb(
      db,
      {
        namespace: "team-a",
        server_time: "2026-12-16T05:05:00.000Z",
        cursor_revision: 9,
        has_more: false,
        next_revision: null,
        speaker_count: 1,
        sample_count: 1,
        speakers: [
          makeSpeakerView({
            id: "spk_alice",
            display_name: "Alice Stale",
            revision: 9,
          }),
        ],
        samples: [
          makeSampleView({
            id: "vps_tx_1",
            speaker_id: "spk_alice",
            speaker_name: "Alice Stale",
            source_id: "mtg_tx",
            speaker_label: "Speaker 1",
            revision: 9,
            embedding: [1, 0, 0, 0],
          }),
        ],
      },
      {
        ownerScope,
        isFullSync: false,
        syncedAt: "2026-12-16T05:05:00.000Z",
      }
    );

    const rows = await loadAllVoiceprintsDb(db, "team-a", ownerScope);
    expect(rows.length).toBe(1);
    expect(rows[0]?.speaker_name).toBe("Bob");
    expect(rows[0]?.pending_upload).toBe(true);
  });

  test("Probe 6 (High #8): discards stale in-flight sync when namespace or credentials switch and immediately syncs the new target", async () => {
    const clientA = new VoiceApiClient({
      baseUrl: "https://voice-lab.peacockery.studio",
      apiKey: "pv_lab_owner_a",
    });
    const clientB = new VoiceApiClient({
      baseUrl: "https://voice-lab.peacockery.studio",
      apiKey: "pv_lab_owner_b",
    });

    let releaseNsA!: () => void;
    let markNsAStarted!: () => void;
    const nsAStartedPromise = new Promise<void>((resolve) => {
      markNsAStarted = resolve;
    });

    const startedTargets: string[] = [];
    const publishedTargets: { ownerScope: string; namespace: string; speakerCount: number }[] = [];

    const coordinator = new VoiceprintSyncCoordinator({
      runSync: async ({ client, namespace }) => {
        startedTargets.push(`${client.ownerScope}:${namespace}`);
        if (client.ownerScope === clientA.ownerScope && namespace === "ns-a") {
          markNsAStarted();
          await new Promise<void>((resolve) => {
            releaseNsA = resolve;
          });
          return {
            synced: true,
            namespace: "ns-a",
            speakerCount: 99,
            sampleCount: 99,
            deltaSpeakers: 99,
            deltaSamples: 99,
            uploadedSamples: 0,
            cursorRevision: 10,
            lastSyncedAt: "2026-12-16T06:00:00.000Z",
            error: null,
          };
        }
        return {
          synced: true,
          namespace,
          speakerCount: namespace === "ns-b" ? 2 : 5,
          sampleCount: namespace === "ns-b" ? 2 : 5,
          deltaSpeakers: 2,
          deltaSamples: 2,
          uploadedSamples: 0,
          cursorRevision: 20,
          lastSyncedAt: "2026-12-16T06:01:00.000Z",
          error: null,
        };
      },
      onPublish: (result, target) => {
        publishedTargets.push({
          ownerScope: target.ownerScope,
          namespace: result.namespace,
          speakerCount: result.speakerCount,
        });
      },
    });

    // 1. Start slow sync for (clientA, ns-a).
    const pA = coordinator.requestSync({ client: clientA, namespace: "ns-a" });
    await nsAStartedPromise;

    // 2. Switch namespace to ns-b while ns-a is still in flight!
    coordinator.setActiveTarget(clientA.ownerScope, "ns-b");
    const pB = coordinator.requestSync({ client: clientA, namespace: "ns-b" });

    // Release slow ns-a response.
    releaseNsA();
    const [resA, resB] = await Promise.all([pA, pB]);

    // Stale ns-a response MUST be discarded (null) and NEVER published!
    expect(resA).toBeNull();
    expect(resB?.namespace).toBe("ns-b");
    expect(startedTargets).toEqual([
      `${clientA.ownerScope}:ns-a`,
      `${clientA.ownerScope}:ns-b`,
    ]);
    expect(publishedTargets).toEqual([
      { ownerScope: clientA.ownerScope, namespace: "ns-b", speakerCount: 2 },
    ]);

    // 3. Also verify switching credentials (clientA -> clientB on same namespace) publishes clientB.
    coordinator.setActiveTarget(clientB.ownerScope, "ns-b");
    const resClientB = await coordinator.requestSync({
      client: clientB,
      namespace: "ns-b",
    });
    expect(resClientB?.synced).toBe(true);
    expect(publishedTargets[publishedTargets.length - 1]).toEqual({
      ownerScope: clientB.ownerScope,
      namespace: "ns-b",
      speakerCount: 2,
    });
  });

  test("Probe 7 (High #10): active live recording defers cloud upload and discard leaves zero pending intents, local rows, or cloud samples", async () => {
    const { raw, db } = createSqliteAdapter();
    await migrateDatabaseSchema(db);

    const cloudSamplePosts: unknown[] = [];
    const deletedCloudSampleIds: string[] = [];

    const mockFetch: typeof fetch = (async (input, init) => {
      const url = String(input);
      if (url.endsWith("/v1/voiceprint") && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            model: "wespeaker-samresnet100-vb2",
            embedding_dim: 4,
            voiceprint: [0, 1, 0, 0],
            speech_seconds: 9.0,
            windows_used: 3,
            device: "cpu",
            processing_s: 0.1,
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/v1/voiceprints/samples") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as {
          namespace: string;
          samples: Record<string, unknown>[];
        };
        cloudSamplePosts.push(body);
        return new Response(
          JSON.stringify({
            namespace: body.namespace,
            created_speaker_count: body.samples.length,
            upserted_count: body.samples.length,
            speakers: body.samples.map((s, idx) =>
              makeSpeakerView({
                id: `spk_live_${idx}`,
                display_name: String(s.speaker_name),
                revision: idx + 1,
              })
            ),
            samples: body.samples.map((s, idx) =>
              makeSampleView({
                id: `vps_live_${idx}`,
                speaker_id: `spk_live_${idx}`,
                speaker_name: String(s.speaker_name),
                source_id: String(s.source_id),
                source_kind: String(s.source_kind),
                speaker_label: String(s.speaker_label),
                speech_seconds: Number(s.speech_seconds ?? 9.0),
                revision: idx + 1,
                embedding: undefined,
              })
            ),
          }),
          { status: 200 }
        );
      }
      if (
        url.includes("/v1/voiceprints/samples/") &&
        init?.method === "DELETE"
      ) {
        const id = decodeURIComponent(url.split("/").pop() ?? "");
        deletedCloudSampleIds.push(id);
        return new Response(JSON.stringify({ deleted: true, sample_id: id }), {
          status: 200,
        });
      }
      if (url.includes("/v1/voiceprints/gallery")) {
        return new Response(
          JSON.stringify({
            namespace: "team-a",
            server_time: "2026-12-16T07:00:00.000Z",
            cursor_revision: 1,
            has_more: false,
            next_revision: null,
            speaker_count: 0,
            sample_count: 0,
            speakers: [],
            samples: [],
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ deleted: true }), { status: 200 });
    }) as typeof fetch;

    const client = new VoiceApiClient({
      baseUrl: "https://voice-lab.peacockery.studio",
      apiKey: "pv_lab_discard_key",
      fetchImpl: mockFetch,
    });

    const noopCallbacks: LiveRecorderCallbacks = {
      onStatusChange: () => {},
      onAudioLevel: () => {},
      onPreview: () => {},
      onCommittedLine: () => {},
      onSpeakersAutoNamed: () => {},
      onSpeakerSuggestions: () => {},
      onError: () => {},
    };

    const mockRecorder: PcmRecorderLike = {
      async start(filePath) {
        return { filePath, sampleRate: 48000, channels: 1 };
      },
      async pause() {},
      async resume() {},
      async stop() {
        return { filePath: "/tmp/live.wav", durationSeconds: 10, bytesWritten: 100 };
      },
      async discard() {
        return { filePath: "/tmp/live.wav", durationSeconds: 0, bytesWritten: 0 };
      },
      addListener() {
        return { remove() {} };
      },
    };

    const deps: LiveRecorderDeps = {
      prepareAudioPath: (id) => `/tmp/${id}.wav`,
      deleteAudioFile: async () => {},
      getRecorder: () => mockRecorder,
      createMeeting: async (input) => {
        raw.run(
          "INSERT INTO meetings (id, title, audio_path, status) VALUES (?, ?, ?, 'recording')",
          [input.id, input.title, input.audio_path]
        );
      },
      finishMeeting: async (id) => {
        raw.run("UPDATE meetings SET status = 'stopped' WHERE id = ?", [id]);
      },
      deleteMeeting: async (id) => {
        raw.run("DELETE FROM pending_voiceprint_enrollments WHERE meeting_id = ?", [id]);
        raw.run("DELETE FROM voiceprints WHERE source_id = ?", [id]);
        raw.run("DELETE FROM meetings WHERE id = ?", [id]);
      },
      insertTranscriptRow: async () => {},
      prefetchCommittedLine: () => {},
      cleanupDiscardedVoiceprints: async (meetingId, activeClient) => {
        await cleanupDiscardedMeetingVoiceprintsCore(db, {
          client: activeClient,
          meetingId,
        });
      },
      identifyMeetingSpeakers: async () => ({
        autoNamed: [],
        suggestions: [],
        probedSpeakers: [],
      }),
    };

    const controller = new LiveRecordingControllerCore(noopCallbacks, deps);
    const { meetingId, audioPath } = await controller.start({
      title: "Sensitive Live Call",
      client: null,
      liveModel: "cohere-transcribe-nano",
      novaFallback: false,
      language: "en",
      meLabel: "Me",
      translationMode: "off",
    });

    // Rename Speaker 1 -> Alice DURING active live recording (deferCloudUpload: true).
    const liveEnroll = await enrollSpeakerFromMeetingCore(db, {
      client,
      meetingId,
      audioPath,
      speakerName: "Alice",
      rawSpeakerLabels: ["Speaker 1"],
      rows: [
        {
          speaker: "Alice",
          raw_speaker: "Speaker 1",
          transcript: "This sensitive recording might be discarded by the user.",
          audio_start_time: 0,
          audio_end_time: 10.0,
        },
      ],
      namespace: "team-a",
      deferCloudUpload: true,
      packSegments: async (segs) => ({
        wavBase64: "UklGRg==",
        segmentsBySpeaker: segs,
        totalSeconds: 10.0,
      }),
    });
    expect(liveEnroll.syncedToCloud).toBe(false);
    expect(liveEnroll.queued).toBe(true);
    // Zero cloud sample POSTs while live recording is active!
    expect(cloudSamplePosts.length).toBe(0);

    // Even if background sync runs while meeting status is 'recording', it MUST NOT upload!
    await syncCloudVoiceprintsCore(db, client, {
      namespace: "team-a",
      packSegmentsForAudio: async (_p, segs) => ({
        wavBase64: "UklGRg==",
        segmentsBySpeaker: segs,
        totalSeconds: 10.0,
      }),
    });
    expect(cloudSamplePosts.length).toBe(0);

    // Also test belt-and-suspenders: if any cloud sample was somehow already recorded
    // for `meetingId`, discard() MUST call DELETE /v1/voiceprints/samples/{cloud_sample_id}!
    await upsertLocalVoiceprintDb(db, {
      speakerName: "Alice",
      sourceId: meetingId,
      sourceKind: "mobile_meeting",
      speakerLabel: "Speaker 2",
      embedding: [1, 0, 0, 0],
      speechSeconds: 10.0,
      namespace: "team-a",
      ownerScope: client.ownerScope,
      cloudSampleId: "vps_already_uploaded",
      speakerId: "spk_alice",
      pendingUpload: false,
    });

    // Discard via controller.discard(client) end-to-end: MUST call
    // DELETE /v1/voiceprints/samples/vps_already_uploaded and clear all DB rows!
    await controller.discard(client);

    expect(deletedCloudSampleIds).toEqual(["vps_already_uploaded"]);
    expect(
      await listPendingVoiceprintEnrollmentsDb(db, "team-a", client.ownerScope)
    ).toEqual([]);
    expect(
      await loadAllVoiceprintsDb(db, "team-a", client.ownerScope)
    ).toEqual([]);

    // Subsequent sync uploads ZERO samples for the discarded meeting!
    await syncCloudVoiceprintsCore(db, client, { namespace: "team-a" });
    expect(cloudSamplePosts.length).toBe(0);

    // Contrast: when a live recording is STOPPED (accepted) instead of discarded,
    // deferred enrollment drains cleanly on sync!
    const started2 = await controller.start({
      title: "Accepted Live Call",
      client: null,
      liveModel: "cohere-transcribe-nano",
      novaFallback: false,
      language: "en",
      meLabel: "Me",
      translationMode: "off",
    });
    raw.run(
      `INSERT INTO transcripts (id, meeting_id, source, speaker, raw_speaker, transcript, audio_start_time, audio_end_time)
       VALUES (?, ?, 'live', ?, ?, ?, ?, ?)`,
      [
        "t_acc_1",
        started2.meetingId,
        "Grace Kim",
        "Speaker 1",
        "Confirming the approved budget and delivery timeline for next month.",
        0,
        9.0,
      ]
    );
    await enrollSpeakerFromMeetingCore(db, {
      client,
      meetingId: started2.meetingId,
      audioPath: started2.audioPath,
      speakerName: "Grace Kim",
      rawSpeakerLabels: ["Speaker 1"],
      rows: [
        {
          speaker: "Grace Kim",
          raw_speaker: "Speaker 1",
          transcript:
            "Confirming the approved budget and delivery timeline for next month.",
          audio_start_time: 0,
          audio_end_time: 9.0,
        },
      ],
      namespace: "team-a",
      deferCloudUpload: true,
      packSegments: async (segs) => ({
        wavBase64: "UklGRg==",
        segmentsBySpeaker: segs,
        totalSeconds: 9.0,
      }),
    });
    expect(cloudSamplePosts.length).toBe(0);

    await controller.stop("Accepted Live Call");
    const syncAfterStop = await syncCloudVoiceprintsCore(db, client, {
      namespace: "team-a",
      packSegmentsForAudio: async (_p, segs) => ({
        wavBase64: "UklGRg==",
        segmentsBySpeaker: segs,
        totalSeconds: 9.0,
      }),
    });
    expect(syncAfterStop.synced).toBe(true);
    expect(cloudSamplePosts.length).toBe(1);
    expect(
      await listPendingVoiceprintEnrollmentsDb(db, "team-a", client.ownerScope)
    ).toEqual([]);
  });

  test("Probe 4B: walks snapshot-pinned next_page_token, restarts cleanly on HTTP 409 conflict, and rejects snapshot_revision drift without mutating SQLite", async () => {
    const { db } = createSqliteAdapter();
    await migrateDatabaseSchema(db);

    const requestedUrls: string[] = [];
    let phase: "conflict_then_ok" | "drift" = "conflict_then_ok";
    let callCount = 0;

    const mockFetch: typeof fetch = (async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      callCount += 1;

      if (phase === "conflict_then_ok") {
        // Attempt 1, page 1: snapshot 12, next_page_token=tok_s12_p2, next_revision=null
        if (callCount === 1) {
          return new Response(
            JSON.stringify({
              namespace: "team-a",
              server_time: "2026-12-16T03:00:00.000Z",
              snapshot_revision: 12,
              cursor_revision: 0,
              has_more: true,
              next_page_token: "tok_s12_p2.sig",
              next_revision: null,
              speaker_count: 1,
              sample_count: 1,
              speakers: [
                makeSpeakerView({
                  id: "spk_alice",
                  display_name: "Alice Old",
                  revision: 5,
                }),
              ],
              samples: [
                makeSampleView({
                  id: "vps_1",
                  speaker_id: "spk_alice",
                  speaker_name: "Alice Old",
                  source_id: "mtg_1",
                  speaker_label: "Speaker 1",
                  revision: 6,
                  embedding: [1, 0, 0, 0],
                }),
              ],
            }),
            { status: 200 }
          );
        }
        // Attempt 1, page 2: concurrent rename bumps gallery -> HTTP 409!
        if (callCount === 2) {
          expect(url).toContain("page_token=tok_s12_p2.sig");
          return new Response(
            JSON.stringify({
              error: {
                code: "conflict",
                message: "Voiceprint gallery changed during pagination",
              },
            }),
            { status: 409 }
          );
        }
        // Attempt 2, page 1: restarted cleanly without page_token at snapshot 18
        if (callCount === 3) {
          expect(url).not.toContain("page_token=");
          return new Response(
            JSON.stringify({
              namespace: "team-a",
              server_time: "2026-12-16T03:01:00.000Z",
              snapshot_revision: 18,
              cursor_revision: 0,
              has_more: true,
              next_page_token: "tok_s18_p2.sig",
              next_revision: null,
              speaker_count: 1,
              sample_count: 1,
              speakers: [
                makeSpeakerView({
                  id: "spk_alice",
                  display_name: "Alicia Renamed",
                  revision: 18,
                }),
              ],
              samples: [
                makeSampleView({
                  id: "vps_1",
                  speaker_id: "spk_alice",
                  speaker_name: "Alicia Renamed",
                  source_id: "mtg_1",
                  speaker_label: "Speaker 1",
                  revision: 6,
                  embedding: [1, 0, 0, 0],
                }),
              ],
            }),
            { status: 200 }
          );
        }
        // Attempt 2, page 2: final page at snapshot 18 -> cursor_revision === 18
        expect(url).toContain("page_token=tok_s18_p2.sig");
        return new Response(
          JSON.stringify({
            namespace: "team-a",
            server_time: "2026-12-16T03:01:00.000Z",
            snapshot_revision: 18,
            cursor_revision: 18,
            has_more: false,
            next_page_token: null,
            next_revision: null,
            speaker_count: 0,
            sample_count: 1,
            speakers: [],
            samples: [
              makeSampleView({
                id: "vps_2",
                speaker_id: "spk_alice",
                speaker_name: "Alicia Renamed",
                source_id: "mtg_2",
                speaker_label: "Speaker 1",
                revision: 12,
                embedding: [0, 1, 0, 0],
              }),
            ],
          }),
          { status: 200 }
        );
      }

      // Drift phase: page 1 returns snapshot 20, page 2 returns terminal cursor_revision 25 against snapshot 20!
      if (callCount === 5) {
        return new Response(
          JSON.stringify({
            namespace: "team-a",
            server_time: "2026-12-16T03:05:00.000Z",
            snapshot_revision: 20,
            cursor_revision: 18,
            has_more: true,
            next_page_token: "tok_drift.sig",
            next_revision: null,
            speaker_count: 1,
            sample_count: 0,
            speakers: [
              makeSpeakerView({
                id: "spk_drifted",
                display_name: "Drifted Speaker",
                revision: 20,
              }),
            ],
            samples: [],
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          namespace: "team-a",
          server_time: "2026-12-16T03:05:01.000Z",
          snapshot_revision: 20,
          cursor_revision: 25,
          has_more: false,
          next_page_token: null,
          next_revision: null,
          speaker_count: 0,
          sample_count: 0,
          speakers: [],
          samples: [],
        }),
        { status: 200 }
      );
    }) as typeof fetch;

    const client = new VoiceApiClient({
      baseUrl: "https://voice-lab.peacockery.studio",
      apiKey: "pv_lab_page_token_key",
      fetchImpl: mockFetch,
    });

    const okRes = await syncCloudVoiceprintsCore(db, client, {
      namespace: "team-a",
    });
    expect(okRes.synced).toBe(true);
    expect(okRes.cursorRevision).toBe(18);
    const rowsAfterOk = await loadAllVoiceprintsDb(
      db,
      "team-a",
      client.ownerScope
    );
    expect(rowsAfterOk.length).toBe(2);
    expect(rowsAfterOk.every((r) => r.speaker_name === "Alicia Renamed")).toBe(
      true
    );

    // Now test snapshot drift: terminal cursor_revision (25) != snapshot_revision (20)
    // MUST fail closed and NEVER persist Drifted Speaker or advance cursor beyond 18!
    phase = "drift";
    const driftRes = await syncCloudVoiceprintsCore(db, client, {
      namespace: "team-a",
    });
    expect(driftRes.synced).toBe(false);
    expect(driftRes.cursorRevision).toBe(18);
    expect(driftRes.error).toMatch(/cursor_revision did not match snapshot_revision/i);

    const stateAfterDrift = await getVoiceprintSyncStateDb(
      db,
      "team-a",
      client.ownerScope
    );
    expect(stateAfterDrift?.cursor_revision).toBe(18);
    const summariesAfterDrift = await listVoiceprintSummariesDb(
      db,
      "team-a",
      client.ownerScope
    );
    expect(
      summariesAfterDrift.speakers.some((s) => s.speaker_name === "Drifted Speaker")
    ).toBe(false);
  });

  test("Probe 8 (Critical #2b): rejects mismatched gallery response namespace and mismatched row namespace without deleting other namespace rows", async () => {
    const { db } = createSqliteAdapter();
    await migrateDatabaseSchema(db);

    let mode: "wrong_gallery_ns" | "wrong_sample_ns" = "wrong_gallery_ns";
    const mockFetch: typeof fetch = (async (_input) => {
      if (mode === "wrong_gallery_ns") {
        // Requested team-a, server erroneously responds with team-b and empty gallery!
        return new Response(
          JSON.stringify({
            namespace: "team-b",
            server_time: "2026-12-16T08:00:00.000Z",
            snapshot_revision: 99,
            cursor_revision: 99,
            has_more: false,
            next_revision: null,
            speaker_count: 0,
            sample_count: 0,
            speakers: [],
            samples: [],
          }),
          { status: 200 }
        );
      }
      // Top-level matches team-a, but sample row belongs to team-b!
      return new Response(
        JSON.stringify({
          namespace: "team-a",
          server_time: "2026-12-16T08:01:00.000Z",
          snapshot_revision: 100,
          cursor_revision: 100,
          has_more: false,
          next_revision: null,
          speaker_count: 0,
          sample_count: 1,
          speakers: [],
          samples: [
            makeSampleView({
              id: "vps_wrong_row",
              namespace: "team-b",
              speaker_id: "spk_b_1",
              speaker_name: "Beta Person",
              source_id: "mtg_b_1",
              revision: 100,
              embedding: [0, 1, 0, 0],
            }),
          ],
        }),
        { status: 200 }
      );
    }) as typeof fetch;

    const client = new VoiceApiClient({
      baseUrl: "https://voice-lab.peacockery.studio",
      apiKey: "pv_lab_ns_guard_key",
      fetchImpl: mockFetch,
    });

    // Seed valid synced rows in both team-a and team-b.
    await applyCloudGalleryDeltaDb(
      db,
      {
        namespace: "team-a",
        server_time: "2026-12-16T07:00:00.000Z",
        cursor_revision: 5,
        has_more: false,
        next_revision: null,
        speaker_count: 1,
        sample_count: 1,
        speakers: [
          makeSpeakerView({
            id: "spk_a",
            namespace: "team-a",
            display_name: "Alpha Person",
            revision: 5,
          }),
        ],
        samples: [
          makeSampleView({
            id: "vps_a",
            namespace: "team-a",
            speaker_id: "spk_a",
            speaker_name: "Alpha Person",
            source_id: "mtg_a",
            revision: 5,
            embedding: [1, 0, 0, 0],
          }),
        ],
      },
      {
        ownerScope: client.ownerScope,
        expectedNamespace: "team-a",
        isFullSync: true,
        syncedAt: "2026-12-16T07:00:00.000Z",
      }
    );
    await applyCloudGalleryDeltaDb(
      db,
      {
        namespace: "team-b",
        server_time: "2026-12-16T07:00:00.000Z",
        cursor_revision: 7,
        has_more: false,
        next_revision: null,
        speaker_count: 1,
        sample_count: 1,
        speakers: [
          makeSpeakerView({
            id: "spk_b",
            namespace: "team-b",
            display_name: "Beta Person",
            revision: 7,
          }),
        ],
        samples: [
          makeSampleView({
            id: "vps_b",
            namespace: "team-b",
            speaker_id: "spk_b",
            speaker_name: "Beta Person",
            source_id: "mtg_b",
            revision: 7,
            embedding: [0, 1, 0, 0],
          }),
        ],
      },
      {
        ownerScope: client.ownerScope,
        expectedNamespace: "team-b",
        isFullSync: true,
        syncedAt: "2026-12-16T07:00:00.000Z",
      }
    );

    // 1. Mismatched top-level gallery.namespace must fail closed and preserve team-b!
    mode = "wrong_gallery_ns";
    const res1 = await syncCloudVoiceprintsCore(db, client, {
      namespace: "team-a",
      forceFull: true,
    });
    expect(res1.synced).toBe(false);
    expect(res1.error).toMatch(/namespace mismatch/i);
    expect(
      (await loadAllVoiceprintsDb(db, "team-b", client.ownerScope)).map(
        (r) => r.cloud_sample_id
      )
    ).toEqual(["vps_b"]);
    expect(
      (await loadAllVoiceprintsDb(db, "team-a", client.ownerScope)).map(
        (r) => r.cloud_sample_id
      )
    ).toEqual(["vps_a"]);
    expect(
      (await getVoiceprintSyncStateDb(db, "team-b", client.ownerScope))
        ?.cursor_revision
    ).toBe(7);
    expect(
      (await getVoiceprintSyncStateDb(db, "team-a", client.ownerScope))
        ?.cursor_revision
    ).toBe(5);

    // 2. Mismatched row-level sample.namespace must also fail closed!
    mode = "wrong_sample_ns";
    const res2 = await syncCloudVoiceprintsCore(db, client, {
      namespace: "team-a",
      forceFull: true,
    });
    expect(res2.synced).toBe(false);
    expect(res2.error).toMatch(/namespace mismatch/i);
    expect(
      (await loadAllVoiceprintsDb(db, "team-b", client.ownerScope)).map(
        (r) => r.cloud_sample_id
      )
    ).toEqual(["vps_b"]);

    // 3. Direct applyCloudGalleryDeltaDb with expectedNamespace rejects before mutating SQLite!
    await expect(
      applyCloudGalleryDeltaDb(
        db,
        {
          namespace: "team-b",
          server_time: "2026-12-16T08:05:00.000Z",
          cursor_revision: 50,
          has_more: false,
          next_revision: null,
          speaker_count: 0,
          sample_count: 0,
          speakers: [],
          samples: [],
        },
        {
          ownerScope: client.ownerScope,
          expectedNamespace: "team-a",
          isFullSync: true,
          syncedAt: "2026-12-16T08:05:00.000Z",
        }
      )
    ).rejects.toThrow(/namespace mismatch/i);
    expect(
      (await loadAllVoiceprintsDb(db, "team-b", client.ownerScope)).map(
        (r) => r.cloud_sample_id
      )
    ).toEqual(["vps_b"]);
  });

  test("Probe 9 (High #4): delayed background sync upload never overwrites newer interactive rename in either completion order", async () => {
    const { raw, db } = createSqliteAdapter();
    await migrateDatabaseSchema(db);

    raw.run(
      "INSERT INTO meetings (id, title, audio_path, status) VALUES (?, ?, ?, 'stopped')",
      ["mtg_bg_race", "BG Sync Race", "/tmp/bg_race.wav"]
    );
    raw.run(
      "INSERT INTO meetings (id, title, audio_path, status) VALUES (?, ?, ?, 'stopped')",
      ["mtg_bg_rev", "BG Sync Reverse", "/tmp/bg_rev.wav"]
    );

    let holdNextAliceUpload = false;
    let holdNextBobUpload = false;
    let markAliceInFlight!: () => void;
    let releaseAliceUpload!: () => void;
    let aliceInFlightPromise = new Promise<void>((r) => {
      markAliceInFlight = r;
    });

    let markBobInFlight!: () => void;
    let releaseBobUpload!: () => void;
    let bobInFlightPromise = new Promise<void>((r) => {
      markBobInFlight = r;
    });

    const cloudHistoryByMeeting = new Map<string, string[]>();
    const cloudStateByMeeting = new Map<string, string>();
    let revSeq = 1;

    const mockFetch: typeof fetch = (async (input, init) => {
      const url = String(input);
      if (url.includes("/v1/voiceprints/gallery")) {
        return new Response(
          JSON.stringify({
            namespace: "team-a",
            server_time: "2026-12-16T09:00:00.000Z",
            snapshot_revision: revSeq,
            cursor_revision: revSeq,
            has_more: false,
            next_revision: null,
            speaker_count: 0,
            sample_count: 0,
            speakers: [],
            samples: [],
          }),
          { status: 200 }
        );
      }

      if (url.endsWith("/v1/voiceprints/samples") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as {
          namespace: string;
          samples: {
            source_id: string;
            source_kind: string;
            speaker_label: string;
            speaker_name: string;
          }[];
        };
        const item = body.samples[0]!;

        if (item.speaker_name === "Alice" && holdNextAliceUpload) {
          holdNextAliceUpload = false;
          markAliceInFlight();
          await new Promise<void>((resolve) => {
            releaseAliceUpload = resolve;
          });
        }
        if (item.speaker_name === "Bob" && holdNextBobUpload) {
          holdNextBobUpload = false;
          markBobInFlight();
          await new Promise<void>((resolve) => {
            releaseBobUpload = resolve;
          });
        }

        const hist = cloudHistoryByMeeting.get(item.source_id) ?? [];
        hist.push(item.speaker_name);
        cloudHistoryByMeeting.set(item.source_id, hist);
        cloudStateByMeeting.set(item.source_id, item.speaker_name);
        revSeq += 1;

        return new Response(
          JSON.stringify({
            namespace: body.namespace,
            created_speaker_count: 1,
            upserted_count: 1,
            speakers: [
              makeSpeakerView({
                id: `spk_${item.speaker_name.toLowerCase()}`,
                display_name: item.speaker_name,
                revision: revSeq,
              }),
            ],
            samples: [
              makeSampleView({
                id: `vps_${item.source_id}_${item.speaker_name.toLowerCase()}`,
                speaker_id: `spk_${item.speaker_name.toLowerCase()}`,
                speaker_name: item.speaker_name,
                source_id: item.source_id,
                source_kind: item.source_kind,
                speaker_label: item.speaker_label,
                revision: revSeq,
                embedding: [1, 0, 0, 0],
              }),
            ],
          }),
          { status: 200 }
        );
      }

      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const client = new VoiceApiClient({
      baseUrl: "https://voice-lab.peacockery.studio",
      apiKey: "pv_lab_bg_race_key",
      fetchImpl: mockFetch,
    });

    // --- Order A: Background sync uploads Alice (held in flight), interactive rename to Bob
    //     triggers while Alice is in flight, then Alice releases AFTER Bob starts! ---
    await upsertLocalVoiceprintDb(db, {
      speakerName: "Alice",
      sourceId: "mtg_bg_race",
      sourceKind: "mobile_meeting",
      speakerLabel: "Speaker 1",
      embedding: [1, 0, 0, 0],
      speechSeconds: 10,
      namespace: "team-a",
      ownerScope: client.ownerScope,
      cloudSampleId: null,
      pendingUpload: true,
      desiredRevision: 1,
    });

    holdNextAliceUpload = true;
    const bgSyncPromise = syncCloudVoiceprintsCore(db, client, {
      namespace: "team-a",
    });
    await aliceInFlightPromise;

    const bobInteractivePromise = enrollSpeakerFromMeetingCore(db, {
      client,
      meetingId: "mtg_bg_race",
      audioPath: "/tmp/bg_race.wav",
      speakerName: "Bob",
      rawSpeakerLabels: ["Speaker 1"],
      rows: [
        {
          speaker: "Bob",
          raw_speaker: "Speaker 1",
          transcript: "Interactive rename to Bob while Alice upload is in flight.",
          audio_start_time: 0,
          audio_end_time: 10,
        },
      ],
      namespace: "team-a",
      packSegments: async (segs) => ({
        wavBase64: "UklGRg==",
        segmentsBySpeaker: segs,
        totalSeconds: 10,
      }),
    });

    // Give microtasks time: Bob must already be persisted in SQLite while waiting
    // behind Alice's in-flight slot lock (so Bob has not hit Cloud D1 ahead of Alice).
    await new Promise((r) => setTimeout(r, 15));
    const midRows = await loadAllVoiceprintsDb(db, "team-a", client.ownerScope);
    expect(midRows.find((r) => r.source_id === "mtg_bg_race")?.speaker_name).toBe(
      "Bob"
    );
    expect(cloudHistoryByMeeting.get("mtg_bg_race") ?? []).toEqual([]);

    // Release delayed Alice upload AFTER Bob started.
    releaseAliceUpload();
    await Promise.all([bgSyncPromise, bobInteractivePromise]);

    // Cloud D1 received Bob strictly AFTER Alice and ends on Bob; SQLite ends on Bob, pending_upload=false!
    expect(cloudHistoryByMeeting.get("mtg_bg_race")).toEqual(["Alice", "Bob"]);
    expect(cloudStateByMeeting.get("mtg_bg_race")).toBe("Bob");
    const finalRowA = (
      await loadAllVoiceprintsDb(db, "team-a", client.ownerScope)
    ).find((r) => r.source_id === "mtg_bg_race");
    expect(finalRowA?.speaker_name).toBe("Bob");
    expect(finalRowA?.pending_upload).toBe(false);
    expect(
      await listPendingVoiceprintEnrollmentsDb(db, "team-a", client.ownerScope)
    ).toEqual([]);

    // --- Order B (Reverse): Interactive Bob holds slot lock while background sync starts,
    //     so background sync waits, sees Bob already synced, and NEVER sends stale Alice! ---
    await upsertLocalVoiceprintDb(db, {
      speakerName: "Alice",
      sourceId: "mtg_bg_rev",
      sourceKind: "mobile_meeting",
      speakerLabel: "Speaker 1",
      embedding: [0, 1, 0, 0],
      speechSeconds: 10,
      namespace: "team-a",
      ownerScope: client.ownerScope,
      cloudSampleId: null,
      pendingUpload: true,
      desiredRevision: 1,
    });

    holdNextBobUpload = true;
    const bobFirstPromise = enrollSpeakerFromMeetingCore(db, {
      client,
      meetingId: "mtg_bg_rev",
      audioPath: "/tmp/bg_rev.wav",
      speakerName: "Bob",
      rawSpeakerLabels: ["Speaker 1"],
      rows: [
        {
          speaker: "Bob",
          raw_speaker: "Speaker 1",
          transcript: "Interactive Bob starts before background sync.",
          audio_start_time: 0,
          audio_end_time: 10,
        },
      ],
      namespace: "team-a",
      packSegments: async (segs) => ({
        wavBase64: "UklGRg==",
        segmentsBySpeaker: segs,
        totalSeconds: 10,
      }),
    });
    await bobInFlightPromise;

    const bgSyncDuringBob = syncCloudVoiceprintsCore(db, client, {
      namespace: "team-a",
    });
    await new Promise((r) => setTimeout(r, 15));
    releaseBobUpload();
    await Promise.all([bobFirstPromise, bgSyncDuringBob]);

    expect(cloudHistoryByMeeting.get("mtg_bg_rev")).toEqual(["Bob"]);
    expect(cloudStateByMeeting.get("mtg_bg_rev")).toBe("Bob");
    const finalRowB = (
      await loadAllVoiceprintsDb(db, "team-a", client.ownerScope)
    ).find((r) => r.source_id === "mtg_bg_rev");
    expect(finalRowB?.speaker_name).toBe("Bob");
    expect(finalRowB?.pending_upload).toBe(false);

    // SQL defense-in-depth: upsertLocalVoiceprintDb with stale desiredRevision=1 cannot overwrite desiredRevision=2!
    await upsertLocalVoiceprintDb(db, {
      speakerName: "Alice Stale",
      sourceId: "mtg_bg_race",
      sourceKind: "mobile_meeting",
      speakerLabel: "Speaker 1",
      embedding: [1, 0, 0, 0],
      speechSeconds: 10,
      namespace: "team-a",
      ownerScope: client.ownerScope,
      cloudSampleId: "vps_stale",
      pendingUpload: false,
      desiredRevision: 1,
    });
    const afterStaleWrite = (
      await loadAllVoiceprintsDb(db, "team-a", client.ownerScope)
    ).find((r) => r.source_id === "mtg_bg_race");
    expect(afterStaleWrite?.speaker_name).toBe("Bob");
    expect(afterStaleWrite?.pending_upload).toBe(false);
  });

  test("Probe 10 (High #5): deleting a meeting mid-extraction or mid-upload during sync discards embedding and scrubs cloud sample", async () => {
    const { raw, db } = createSqliteAdapter();
    await migrateDatabaseSchema(db);

    raw.run(
      "INSERT INTO meetings (id, title, audio_path, status) VALUES (?, ?, ?, 'stopped')",
      ["mtg_del_extract", "Delete Mid Extract", "/tmp/del_extract.wav"]
    );
    raw.run(
      `INSERT INTO transcripts (id, meeting_id, source, speaker, raw_speaker, transcript, audio_start_time, audio_end_time)
       VALUES (?, ?, 'live', ?, ?, ?, ?, ?)`,
      [
        "t_del_ext",
        "mtg_del_extract",
        "Casey Ng",
        "Speaker 1",
        "This meeting will be deleted while voiceprint extraction is paused in flight.",
        0,
        9.0,
      ]
    );
    raw.run(
      "INSERT INTO meetings (id, title, audio_path, status) VALUES (?, ?, ?, 'stopped')",
      ["mtg_del_upload", "Delete Mid Upload", "/tmp/del_upload.wav"]
    );

    let markExtractInFlight!: () => void;
    let releaseExtract!: () => void;
    const extractInFlight = new Promise<void>((r) => {
      markExtractInFlight = r;
    });

    let markUploadInFlight!: () => void;
    let releaseUpload!: () => void;
    const uploadInFlight = new Promise<void>((r) => {
      markUploadInFlight = r;
    });

    const uploadedSourceIds: string[] = [];
    const deletedCloudSamples: string[] = [];

    const mockFetch: typeof fetch = (async (input, init) => {
      const url = String(input);
      if (url.includes("/v1/voiceprints/gallery")) {
        return new Response(
          JSON.stringify({
            namespace: "team-a",
            server_time: "2026-12-16T10:00:00.000Z",
            snapshot_revision: 1,
            cursor_revision: 1,
            has_more: false,
            next_revision: null,
            speaker_count: 0,
            sample_count: 0,
            speakers: [],
            samples: [],
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/v1/voiceprint") && init?.method === "POST") {
        markExtractInFlight();
        await new Promise<void>((resolve) => {
          releaseExtract = resolve;
        });
        return new Response(
          JSON.stringify({
            model: "wespeaker-samresnet100-vb2",
            embedding_dim: 4,
            voiceprint: [0.5, 0.5, 0.5, 0.5],
            speech_seconds: 9.0,
            windows_used: 3,
            device: "cpu",
            processing_s: 0.1,
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/v1/voiceprints/samples") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as {
          namespace: string;
          samples: {
            source_id: string;
            source_kind: string;
            speaker_label: string;
            speaker_name: string;
          }[];
        };
        for (const s of body.samples) {
          uploadedSourceIds.push(s.source_id);
        }
        if (body.samples.some((s) => s.source_id === "mtg_del_upload")) {
          markUploadInFlight();
          await new Promise<void>((resolve) => {
            releaseUpload = resolve;
          });
        }
        return new Response(
          JSON.stringify({
            namespace: body.namespace,
            created_speaker_count: body.samples.length,
            upserted_count: body.samples.length,
            speakers: body.samples.map((s, i) =>
              makeSpeakerView({
                id: `spk_u_${i}`,
                display_name: s.speaker_name,
                revision: 2 + i,
              })
            ),
            samples: body.samples.map((s, i) =>
              makeSampleView({
                id: `vps_raced_${s.source_id}`,
                speaker_id: `spk_u_${i}`,
                speaker_name: s.speaker_name,
                source_id: s.source_id,
                source_kind: s.source_kind,
                speaker_label: s.speaker_label,
                revision: 2 + i,
                embedding: undefined,
              })
            ),
          }),
          { status: 200 }
        );
      }
      if (
        url.includes("/v1/voiceprints/samples/") &&
        init?.method === "DELETE"
      ) {
        const id = decodeURIComponent(url.split("/").pop() ?? "");
        deletedCloudSamples.push(id);
        return new Response(JSON.stringify({ deleted: true, sample_id: id }), {
          status: 200,
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const client = new VoiceApiClient({
      baseUrl: "https://voice-lab.peacockery.studio",
      apiKey: "pv_lab_del_extract_key",
      fetchImpl: mockFetch,
    });

    // Queue pending intent for mtg_del_extract offline.
    await enrollSpeakerFromMeetingCore(db, {
      client: null,
      ownerScope: client.ownerScope,
      meetingId: "mtg_del_extract",
      audioPath: "/tmp/del_extract.wav",
      speakerName: "Casey Ng",
      rawSpeakerLabels: ["Speaker 1"],
      rows: [
        {
          speaker: "Casey Ng",
          raw_speaker: "Speaker 1",
          transcript:
            "This meeting will be deleted while voiceprint extraction is paused in flight.",
          audio_start_time: 0,
          audio_end_time: 9.0,
        },
      ],
      namespace: "team-a",
      packSegments: async () => ({
        wavBase64: "",
        segmentsBySpeaker: {},
        totalSeconds: 0,
      }),
    });

    // Part A: Start sync, pause inside POST /v1/voiceprint, delete meeting mid-extraction!
    const syncExtractPromise = syncCloudVoiceprintsCore(db, client, {
      namespace: "team-a",
      packSegmentsForAudio: async (_p, segs) => ({
        wavBase64: "UklGRg==",
        segmentsBySpeaker: segs,
        totalSeconds: 9.0,
      }),
    });
    await extractInFlight;

    raw.run("DELETE FROM meetings WHERE id = 'mtg_del_extract'");
    releaseExtract();
    const resA = await syncExtractPromise;

    expect(resA.synced).toBe(true);
    expect(uploadedSourceIds).toEqual([]);
    expect(await loadAllVoiceprintsDb(db, "team-a", client.ownerScope)).toEqual(
      []
    );
    expect(
      await listPendingVoiceprintEnrollmentsDb(db, "team-a", client.ownerScope)
    ).toEqual([]);

    // Part B: Delete meeting while POST /v1/voiceprints/samples is already in flight!
    await upsertLocalVoiceprintDb(db, {
      speakerName: "Morgan Reed",
      sourceId: "mtg_del_upload",
      sourceKind: "mobile_meeting",
      speakerLabel: "Speaker 1",
      embedding: [0, 0, 1, 0],
      speechSeconds: 10,
      namespace: "team-a",
      ownerScope: client.ownerScope,
      cloudSampleId: null,
      pendingUpload: true,
      desiredRevision: 1,
    });

    const syncUploadPromise = syncCloudVoiceprintsCore(db, client, {
      namespace: "team-a",
    });
    await uploadInFlight;

    raw.run("DELETE FROM meetings WHERE id = 'mtg_del_upload'");
    raw.run("DELETE FROM voiceprints WHERE source_id = 'mtg_del_upload'");
    releaseUpload();
    await syncUploadPromise;

    expect(deletedCloudSamples).toEqual(["vps_raced_mtg_del_upload"]);
    expect(await loadAllVoiceprintsDb(db, "team-a", client.ownerScope)).toEqual(
      []
    );
    expect(
      await listPendingVoiceprintEnrollmentsDb(db, "team-a", client.ownerScope)
    ).toEqual([]);
  });

  test("Probe 11 (High #6): multi-page walk without snapshot_revision fails closed and pull runs before push with zero committed uploads on drift", async () => {
    const { raw, db } = createSqliteAdapter();
    await migrateDatabaseSchema(db);

    raw.run(
      "INSERT INTO meetings (id, title, status) VALUES (?, ?, 'stopped')",
      ["mtg_pending_push", "Pending Push Meeting"]
    );

    let scenario: "missing_p0_snap" | "missing_p1_snap" | "drift_before_push" =
      "missing_p0_snap";
    let callIdx = 0;
    let samplePostCalls = 0;

    const mockFetch: typeof fetch = (async (input, init) => {
      const url = String(input);
      if (url.endsWith("/v1/voiceprints/samples") && init?.method === "POST") {
        samplePostCalls += 1;
        return new Response("should not upload before verified pull", {
          status: 500,
        });
      }
      callIdx += 1;
      if (scenario === "missing_p0_snap") {
        return new Response(
          JSON.stringify({
            namespace: "team-a",
            server_time: "2026-12-16T11:00:00.000Z",
            cursor_revision: 5,
            has_more: true,
            next_page_token: "tok_no_snap_p2",
            next_revision: null,
            speaker_count: 1,
            sample_count: 0,
            speakers: [
              makeSpeakerView({
                id: "spk_bad_p0",
                display_name: "Bad Page Zero",
                revision: 5,
              }),
            ],
            samples: [],
          }),
          { status: 200 }
        );
      }
      if (scenario === "missing_p1_snap") {
        if (callIdx === 1) {
          return new Response(
            JSON.stringify({
              namespace: "team-a",
              server_time: "2026-12-16T11:01:00.000Z",
              snapshot_revision: 10,
              cursor_revision: 0,
              has_more: true,
              next_page_token: "tok_p1_no_snap",
              next_revision: null,
              speaker_count: 1,
              sample_count: 0,
              speakers: [
                makeSpeakerView({
                  id: "spk_p0_ok",
                  display_name: "Page Zero Ok",
                  revision: 5,
                }),
              ],
              samples: [],
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            namespace: "team-a",
            server_time: "2026-12-16T11:01:01.000Z",
            cursor_revision: 10,
            has_more: false,
            next_revision: null,
            speaker_count: 0,
            sample_count: 0,
            speakers: [],
            samples: [],
          }),
          { status: 200 }
        );
      }
      // drift_before_push: snapshot_revision=20, terminal cursor_revision=25
      return new Response(
        JSON.stringify({
          namespace: "team-a",
          server_time: "2026-12-16T11:02:00.000Z",
          snapshot_revision: 20,
          cursor_revision: 25,
          has_more: false,
          next_revision: null,
          speaker_count: 1,
          sample_count: 0,
          speakers: [
            makeSpeakerView({
              id: "spk_drifted_before_push",
              display_name: "Drifted Pull",
              revision: 20,
            }),
          ],
          samples: [],
        }),
        { status: 200 }
      );
    }) as typeof fetch;

    const client = new VoiceApiClient({
      baseUrl: "https://voice-lab.peacockery.studio",
      apiKey: "pv_lab_snap_req_key",
      fetchImpl: mockFetch,
    });

    // Queue a pending local upload so we verify pull-before-push leaves it untouched on failure.
    await upsertLocalVoiceprintDb(db, {
      speakerName: "Local Pending",
      sourceId: "mtg_pending_push",
      sourceKind: "mobile_meeting",
      speakerLabel: "Speaker 1",
      embedding: [1, 0, 0, 0],
      speechSeconds: 10,
      namespace: "team-a",
      ownerScope: client.ownerScope,
      cloudSampleId: null,
      pendingUpload: true,
      desiredRevision: 1,
    });

    // 1. Page 0 with has_more=true and missing snapshot_revision -> fails closed with zero writes/uploads!
    scenario = "missing_p0_snap";
    callIdx = 0;
    const resP0 = await syncCloudVoiceprintsCore(db, client, {
      namespace: "team-a",
    });
    expect(resP0.synced).toBe(false);
    expect(resP0.error).toContain(
      "Voiceprint gallery multi-page walk requires snapshot_revision."
    );
    expect(samplePostCalls).toBe(0);
    expect(
      await getVoiceprintSyncStateDb(db, "team-a", client.ownerScope)
    ).toBeNull();

    // 2. Page 1 missing snapshot_revision -> fails closed with zero writes/uploads!
    scenario = "missing_p1_snap";
    callIdx = 0;
    const resP1 = await syncCloudVoiceprintsCore(db, client, {
      namespace: "team-a",
    });
    expect(resP1.synced).toBe(false);
    expect(resP1.error).toContain(
      "Voiceprint gallery multi-page walk requires snapshot_revision."
    );
    expect(samplePostCalls).toBe(0);
    expect(
      await getVoiceprintSyncStateDb(db, "team-a", client.ownerScope)
    ).toBeNull();

    // 3. Snapshot drift rejects BEFORE pushing local uploads!
    scenario = "drift_before_push";
    callIdx = 0;
    const resDrift = await syncCloudVoiceprintsCore(db, client, {
      namespace: "team-a",
    });
    expect(resDrift.synced).toBe(false);
    expect(resDrift.uploadedSamples).toBe(0);
    expect(samplePostCalls).toBe(0);
    const localAfter = await loadAllVoiceprintsDb(
      db,
      "team-a",
      client.ownerScope
    );
    expect(localAfter.length).toBe(1);
    expect(localAfter[0]?.speaker_name).toBe("Local Pending");
    expect(localAfter[0]?.pending_upload).toBe(true);
    expect(
      await getVoiceprintSyncStateDb(db, "team-a", client.ownerScope)
    ).toBeNull();
  });

  test("Probe 12 (High #8): stale coordinator sync commits ZERO SQLite rows and ZERO cursor_revision when target switches mid-flight", async () => {
    const { db } = createSqliteAdapter();
    await migrateDatabaseSchema(db);

    let markOwnerAInFlight!: () => void;
    let releaseOwnerA!: () => void;
    const ownerAInFlight = new Promise<void>((r) => {
      markOwnerAInFlight = r;
    });

    const makeFetch = (tag: string, hold: boolean): typeof fetch =>
      (async (input) => {
        const parsed = new URL(String(input));
        const ns = parsed.searchParams.get("namespace") ?? "default";
        if (hold) {
          markOwnerAInFlight();
          await new Promise<void>((resolve) => {
            releaseOwnerA = resolve;
          });
        }
        return new Response(
          JSON.stringify({
            namespace: ns,
            server_time: "2026-12-16T12:00:00.000Z",
            snapshot_revision: tag === "staleA" ? 42 : 7,
            cursor_revision: tag === "staleA" ? 42 : 7,
            has_more: false,
            next_revision: null,
            speaker_count: 1,
            sample_count: 1,
            speakers: [
              makeSpeakerView({
                id: `spk_${tag}_${ns}`,
                namespace: ns,
                display_name: `Speaker ${tag} ${ns}`,
                revision: tag === "staleA" ? 42 : 7,
              }),
            ],
            samples: [
              makeSampleView({
                id: `vps_${tag}_${ns}`,
                namespace: ns,
                speaker_id: `spk_${tag}_${ns}`,
                speaker_name: `Speaker ${tag} ${ns}`,
                source_id: `mtg_${tag}_${ns}`,
                revision: tag === "staleA" ? 42 : 7,
                embedding: [1, 0, 0, 0],
              }),
            ],
          }),
          { status: 200 }
        );
      }) as typeof fetch;

    const clientA = new VoiceApiClient({
      baseUrl: "https://voice-lab.peacockery.studio",
      apiKey: "pv_lab_coord_owner_a",
      fetchImpl: makeFetch("staleA", true),
    });
    const clientB = new VoiceApiClient({
      baseUrl: "https://voice-lab.peacockery.studio",
      apiKey: "pv_lab_coord_owner_b",
      fetchImpl: makeFetch("freshB", false),
    });

    const published: string[] = [];
    const coordinator = new VoiceprintSyncCoordinator({
      runSync: ({ client, namespace, forceFull }, { shouldContinue }) =>
        syncCloudVoiceprintsCore(db, client, {
          namespace,
          forceFull,
          shouldContinue,
        }),
      onPublish: (_res, target) => {
        published.push(`${target.ownerScope}:${target.namespace}`);
      },
    });

    // 1. Start sync for (ownerA, ns1) and hold its HTTP fetch.
    const pA = coordinator.requestSync({ client: clientA, namespace: "ns1" });
    await ownerAInFlight;

    // 2. Switch target to (ownerB, ns2) while (ownerA, ns1) is in flight!
    coordinator.setActiveTarget(clientB.ownerScope, "ns2");
    const pB = coordinator.requestSync({ client: clientB, namespace: "ns2" });

    // 3. Release stale (ownerA, ns1) HTTP response.
    releaseOwnerA();
    const [resA, resB] = await Promise.all([pA, pB]);

    expect(resA).toBeNull();
    expect(resB?.synced).toBe(true);
    expect(resB?.namespace).toBe("ns2");
    expect(published).toEqual([`${clientB.ownerScope}:ns2`]);

    // CRITICAL: ZERO rows and ZERO cursor_revision committed to SQLite for stale (ownerA, ns1)!
    expect(
      await loadAllVoiceprintsDb(db, "ns1", clientA.ownerScope)
    ).toEqual([]);
    expect(
      (await listVoiceprintSummariesDb(db, "ns1", clientA.ownerScope)).speakers
    ).toEqual([]);
    expect(
      await getVoiceprintSyncStateDb(db, "ns1", clientA.ownerScope)
    ).toBeNull();

    // Fresh (ownerB, ns2) committed cleanly!
    expect(
      (await loadAllVoiceprintsDb(db, "ns2", clientB.ownerScope)).map(
        (r) => r.cloud_sample_id
      )
    ).toEqual(["vps_freshB_ns2"]);
    expect(
      (await getVoiceprintSyncStateDb(db, "ns2", clientB.ownerScope))
        ?.cursor_revision
    ).toBe(7);

    // 4. Also verify same-owner namespace switch (ownerA, ns1) -> (ownerA, ns3)
    //    commits ZERO SQLite rows or cursor for stale (ownerA, ns1)!
    let markSameOwnerA!: () => void;
    let releaseSameOwnerA!: () => void;
    const sameOwnerAInFlight = new Promise<void>((r) => {
      markSameOwnerA = r;
    });
    const clientASameOwner = new VoiceApiClient({
      baseUrl: "https://voice-lab.peacockery.studio",
      apiKey: "pv_lab_coord_owner_a",
      fetchImpl: (async (input) => {
        const parsed = new URL(String(input));
        const ns = parsed.searchParams.get("namespace") ?? "default";
        if (ns === "ns1") {
          markSameOwnerA();
          await new Promise<void>((resolve) => {
            releaseSameOwnerA = resolve;
          });
        }
        return new Response(
          JSON.stringify({
            namespace: ns,
            server_time: "2026-12-16T12:05:00.000Z",
            snapshot_revision: ns === "ns1" ? 99 : 11,
            cursor_revision: ns === "ns1" ? 99 : 11,
            has_more: false,
            next_revision: null,
            speaker_count: 1,
            sample_count: 1,
            speakers: [
              makeSpeakerView({
                id: `spk_same_${ns}`,
                namespace: ns,
                display_name: `SameOwner ${ns}`,
                revision: ns === "ns1" ? 99 : 11,
              }),
            ],
            samples: [
              makeSampleView({
                id: `vps_same_${ns}`,
                namespace: ns,
                speaker_id: `spk_same_${ns}`,
                speaker_name: `SameOwner ${ns}`,
                source_id: `mtg_same_${ns}`,
                revision: ns === "ns1" ? 99 : 11,
                embedding: [0, 1, 0, 0],
              }),
            ],
          }),
          { status: 200 }
        );
      }) as typeof fetch,
    });

    const pSameNs1 = coordinator.requestSync({
      client: clientASameOwner,
      namespace: "ns1",
    });
    await sameOwnerAInFlight;
    coordinator.setActiveTarget(clientASameOwner.ownerScope, "ns3");
    const pSameNs3 = coordinator.requestSync({
      client: clientASameOwner,
      namespace: "ns3",
    });
    releaseSameOwnerA();
    const [resSame1, resSame3] = await Promise.all([pSameNs1, pSameNs3]);

    expect(resSame1).toBeNull();
    expect(resSame3?.synced).toBe(true);
    expect(
      await loadAllVoiceprintsDb(db, "ns1", clientASameOwner.ownerScope)
    ).toEqual([]);
    expect(
      await getVoiceprintSyncStateDb(db, "ns1", clientASameOwner.ownerScope)
    ).toBeNull();
    expect(
      (await loadAllVoiceprintsDb(db, "ns3", clientASameOwner.ownerScope)).map(
        (r) => r.cloud_sample_id
      )
    ).toEqual(["vps_same_ns3"]);
  });

  test("Probe 13 (High #10): enforces live deferral even without deferCloudUpload flag, scrubs delayed upload on discard, and isolates cross-owner discard cleanup", async () => {
    const { raw, db } = createSqliteAdapter();
    await migrateDatabaseSchema(db);

    raw.run(
      "INSERT INTO meetings (id, title, audio_path, status) VALUES (?, ?, ?, 'recording')",
      ["mtg_live_nodefer", "Live Without Flag", "/tmp/live_nodefer.wav"]
    );
    raw.run(
      "INSERT INTO meetings (id, title, audio_path, status) VALUES (?, ?, ?, 'stopped')",
      ["mtg_delayed_discard", "Delayed Upload Discard", "/tmp/delayed.wav"]
    );
    raw.run(
      "INSERT INTO meetings (id, title, status) VALUES (?, ?, 'stopped')",
      ["mtg_cross_owner", "Cross Owner Discard"]
    );

    let markDelayedInFlight!: () => void;
    let releaseDelayed!: () => void;
    const delayedInFlight = new Promise<void>((r) => {
      markDelayedInFlight = r;
    });

    const cloudLiveSet = new Set<string>();
    const samplePostMeetings: string[] = [];
    const ownerADeleteCalls: string[] = [];
    const ownerBDeleteCalls: string[] = [];

    const makeOwnerFetch = (ownerTag: "A" | "B"): typeof fetch =>
      (async (input, init) => {
        const url = String(input);
        if (url.endsWith("/v1/voiceprints/samples") && init?.method === "POST") {
          const body = JSON.parse(String(init.body)) as {
            namespace: string;
            samples: {
              source_id: string;
              source_kind: string;
              speaker_label: string;
              speaker_name: string;
            }[];
          };
          const item = body.samples[0]!;
          samplePostMeetings.push(item.source_id);
          if (item.source_id === "mtg_delayed_discard") {
            markDelayedInFlight();
            await new Promise<void>((resolve) => {
              releaseDelayed = resolve;
            });
          }
          const createdId = `vps_${ownerTag}_${item.source_id}`;
          cloudLiveSet.add(createdId);
          return new Response(
            JSON.stringify({
              namespace: body.namespace,
              created_speaker_count: 1,
              upserted_count: 1,
              speakers: [
                makeSpeakerView({
                  id: `spk_${item.source_id}`,
                  display_name: item.speaker_name,
                  revision: 1,
                }),
              ],
              samples: [
                makeSampleView({
                  id: createdId,
                  speaker_id: `spk_${item.source_id}`,
                  speaker_name: item.speaker_name,
                  source_id: item.source_id,
                  source_kind: item.source_kind,
                  speaker_label: item.speaker_label,
                  revision: 1,
                  embedding: [1, 0, 0, 0],
                }),
              ],
            }),
            { status: 200 }
          );
        }
        if (
          url.includes("/v1/voiceprints/samples/") &&
          init?.method === "DELETE"
        ) {
          const id = decodeURIComponent(url.split("/").pop() ?? "");
          if (ownerTag === "A") ownerADeleteCalls.push(id);
          else ownerBDeleteCalls.push(id);
          cloudLiveSet.delete(id);
          return new Response(JSON.stringify({ deleted: true, sample_id: id }), {
            status: 200,
          });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

    const clientA = new VoiceApiClient({
      baseUrl: "https://voice-lab.peacockery.studio",
      apiKey: "pv_lab_discard_owner_a",
      fetchImpl: makeOwnerFetch("A"),
    });
    const clientB = new VoiceApiClient({
      baseUrl: "https://voice-lab.peacockery.studio",
      apiKey: "pv_lab_discard_owner_b",
      fetchImpl: makeOwnerFetch("B"),
    });

    // (a) Calling enrollSpeakerFromMeetingCore WITHOUT deferCloudUpload on a
    //     status='recording' meeting MUST still defer cloud upload!
    const liveNoFlagRes = await enrollSpeakerFromMeetingCore(db, {
      client: clientA,
      meetingId: "mtg_live_nodefer",
      audioPath: "/tmp/live_nodefer.wav",
      speakerName: "Taylor Brooks",
      rawSpeakerLabels: ["Speaker 1"],
      rows: [
        {
          speaker: "Taylor Brooks",
          raw_speaker: "Speaker 1",
          transcript: "Meeting detail rename while meeting is still recording.",
          audio_start_time: 0,
          audio_end_time: 10.0,
        },
      ],
      namespace: "team-a",
      // Intentionally omit deferCloudUpload!
      packSegments: async (segs) => ({
        wavBase64: "UklGRg==",
        segmentsBySpeaker: segs,
        totalSeconds: 10.0,
      }),
    });
    expect(liveNoFlagRes.syncedToCloud).toBe(false);
    expect(liveNoFlagRes.queued).toBe(true);
    expect(samplePostMeetings).toEqual([]);
    expect(
      (await listPendingVoiceprintEnrollmentsDb(db, "team-a", clientA.ownerScope))
        .map((p) => p.meeting_id)
    ).toEqual(["mtg_live_nodefer"]);

    // (b) Delayed upload already in flight when discard runs MUST be scrubbed
    //     via DELETE /v1/voiceprints/samples/{id} leaving zero cloud & local rows!
    const delayedEnrollPromise = enrollSpeakerFromMeetingCore(db, {
      client: clientA,
      meetingId: "mtg_delayed_discard",
      audioPath: "/tmp/delayed.wav",
      speakerName: "Riley Shaw",
      rawSpeakerLabels: ["Speaker 1"],
      rows: [
        {
          speaker: "Riley Shaw",
          raw_speaker: "Speaker 1",
          transcript: "Upload is in flight when user discards this meeting.",
          audio_start_time: 0,
          audio_end_time: 10.0,
        },
      ],
      namespace: "team-a",
      packSegments: async (segs) => ({
        wavBase64: "UklGRg==",
        segmentsBySpeaker: segs,
        totalSeconds: 10.0,
      }),
    });
    await delayedInFlight;

    const discardPromise = cleanupDiscardedMeetingVoiceprintsCore(db, {
      client: clientA,
      meetingId: "mtg_delayed_discard",
    });
    await new Promise((r) => setTimeout(r, 10));
    releaseDelayed();
    const [, discardRes] = await Promise.all([
      delayedEnrollPromise,
      discardPromise,
    ]);

    expect(ownerADeleteCalls).toContain("vps_A_mtg_delayed_discard");
    expect(discardRes.deletedCloudSampleIds).toContain(
      "vps_A_mtg_delayed_discard"
    );
    expect(cloudLiveSet.size).toBe(0);
    expect(
      (await loadAllVoiceprintsDb(db, "team-a", clientA.ownerScope)).filter(
        (r) => r.source_id === "mtg_delayed_discard"
      )
    ).toEqual([]);
    expect(
      (
        await listPendingVoiceprintEnrollmentsDb(
          db,
          "team-a",
          clientA.ownerScope
        )
      ).filter((p) => p.meeting_id === "mtg_delayed_discard")
    ).toEqual([]);

    // (c) Owner A's discard cleanup MUST NEVER submit Owner B's cloud sample IDs!
    await upsertLocalVoiceprintDb(db, {
      speakerName: "Owner A Speaker",
      sourceId: "mtg_cross_owner",
      sourceKind: "mobile_meeting",
      speakerLabel: "Speaker 1",
      embedding: [1, 0, 0, 0],
      speechSeconds: 10,
      namespace: "team-a",
      ownerScope: clientA.ownerScope,
      cloudSampleId: "vps_owner_a_only",
      pendingUpload: false,
    });
    await upsertLocalVoiceprintDb(db, {
      speakerName: "Owner B Speaker",
      sourceId: "mtg_cross_owner",
      sourceKind: "mobile_meeting",
      speakerLabel: "Speaker 1",
      embedding: [0, 1, 0, 0],
      speechSeconds: 10,
      namespace: "team-a",
      ownerScope: clientB.ownerScope,
      cloudSampleId: "vps_owner_b_protected",
      pendingUpload: false,
    });

    // Empty ownerScope must refuse to return any cloud sample IDs for deletion.
    expect(
      await listCloudSampleIdsForMeetingDb(db, "mtg_cross_owner", "")
    ).toEqual([]);
    expect(
      await listCloudSampleIdsForMeetingDb(db, "mtg_cross_owner")
    ).toEqual([]);

    ownerADeleteCalls.length = 0;
    const crossDiscardRes = await cleanupDiscardedMeetingVoiceprintsCore(db, {
      client: clientA,
      meetingId: "mtg_cross_owner",
    });

    expect(crossDiscardRes.deletedCloudSampleIds).toEqual(["vps_owner_a_only"]);
    expect(ownerADeleteCalls).toEqual(["vps_owner_a_only"]);
    expect(ownerBDeleteCalls).toEqual([]);
    // Owner B's local row stays isolated and untouched.
    expect(
      (await loadAllVoiceprintsDb(db, "team-a", clientB.ownerScope)).map(
        (r) => r.cloud_sample_id
      )
    ).toEqual(["vps_owner_b_protected"]);
  });

  test("Probe 14 (Medium #1): unowned legacy_local, unowned seeded, and ownerA biometric rows never leak into new ownerB inline gallery", async () => {
    const { raw, db } = createSqliteAdapter();

    // Seed an unowned pre-cloud legacy_local row BEFORE migration.
    raw.run(
      `INSERT INTO voiceprints (id, speaker_name, source_id, source_kind, speaker_label, embedding_json, speech_seconds, is_seeded)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
      [
        "legacy:unowned",
        "Legacy Unowned Speaker",
        "mtg_legacy_bio",
        "meeting",
        "Speaker 1",
        "[1,0,0,0]",
        16,
      ]
    );
    await migrateDatabaseSchema(db);

    const ownerA = new VoiceApiClient({
      baseUrl: "https://voice-lab.peacockery.studio",
      apiKey: "pv_lab_gallery_owner_a",
    }).ownerScope;
    const ownerB = new VoiceApiClient({
      baseUrl: "https://voice-lab.peacockery.studio",
      apiKey: "pv_lab_gallery_owner_b",
    }).ownerScope;

    // Insert an unowned local row (owner_scope = '') and an ownerA row in "default".
    await upsertLocalVoiceprintDb(db, {
      speakerName: "Unowned Seeded Speaker",
      sourceId: "seed_src_1",
      sourceKind: "synced",
      speakerLabel: "turn:seed",
      embedding: [0, 1, 0, 0],
      speechSeconds: 12,
      namespace: "default",
      ownerScope: "",
      pendingUpload: false,
    });
    await upsertLocalVoiceprintDb(db, {
      speakerName: "Owner A Speaker",
      sourceId: "mtg_owner_a",
      sourceKind: "mobile_meeting",
      speakerLabel: "Speaker 1",
      embedding: [0, 0, 1, 0],
      speechSeconds: 14,
      namespace: "default",
      ownerScope: ownerA,
      cloudSampleId: "vps_owner_a_bio",
      pendingUpload: false,
    });

    // Brand-new authenticated ownerB must see ZERO biometric rows (namespace-scoped AND unscoped)!
    expect(await loadAllVoiceprintsDb(db, "default", ownerB)).toEqual([]);
    expect(await loadAllVoiceprintsDb(db, undefined, ownerB)).toEqual([]);
    const summaryB = await listVoiceprintSummariesDb(db, "default", ownerB);
    expect(summaryB.totalSamples).toBe(0);
    expect(summaryB.speakerCount).toBe(0);

    // OwnerA sees ONLY OwnerA's own rows (zero unowned legacy/seeded bleed)!
    expect(
      (await loadAllVoiceprintsDb(db, "default", ownerA)).map(
        (r) => r.speaker_name
      )
    ).toEqual(["Owner A Speaker"]);

    // Explicit unauthenticated local-only mode (ownerScope === '') sees ONLY unowned rows!
    expect(
      (await loadAllVoiceprintsDb(db, "default", ""))
        .map((r) => r.speaker_name)
        .sort()
    ).toEqual(["Legacy Unowned Speaker", "Unowned Seeded Speaker"]);

    // Owner-scoped voiceprints for ownerB are visible ONLY to ownerB!
    await upsertLocalVoiceprintDb(db, {
      speakerName: "Owner B Seeded Speaker",
      sourceId: "seed_src_b",
      sourceKind: "synced",
      speakerLabel: "turn:seed_b",
      embedding: [0, 0, 0, 1],
      speechSeconds: 11,
      namespace: "default",
      ownerScope: ownerB,
      pendingUpload: false,
    });
    expect(
      (await loadAllVoiceprintsDb(db, "default", ownerB)).map(
        (r) => r.speaker_name
      )
    ).toEqual(["Owner B Seeded Speaker"]);
    expect(
      (await loadAllVoiceprintsDb(db, "default", ownerA)).map(
        (r) => r.speaker_name
      )
    ).toEqual(["Owner A Speaker"]);
  });

  test("Probe 15 (Critical #2): alpha speaker/sample tombstones, live ID reuse, and full-sync pruning never delete beta rows sharing IDs", async () => {
    const { db } = createSqliteAdapter();
    await migrateDatabaseSchema(db);

    const betaSeed: VoiceApiClient = new VoiceApiClient({
      baseUrl: "https://voice-lab.peacockery.studio",
      apiKey: "pv_lab_cross_ns_id_key",
      fetchImpl: (async () =>
        new Response("unused", { status: 404 })) as unknown as typeof fetch,
    });
    const ownerScope = betaSeed.ownerScope;

    // Seed beta speaker `spk_shared` and beta sample `vps_shared`.
    await applyCloudGalleryDeltaDb(
      db,
      {
        namespace: "beta",
        server_time: "2026-12-16T08:00:00.000Z",
        snapshot_revision: 5,
        cursor_revision: 5,
        has_more: false,
        next_page_token: null,
        next_revision: null,
        speaker_count: 1,
        sample_count: 1,
        speakers: [
          makeSpeakerView({
            id: "spk_shared",
            namespace: "beta",
            display_name: "Beta Protected",
            revision: 4,
          }),
        ],
        samples: [
          makeSampleView({
            id: "vps_shared",
            speaker_id: "spk_shared",
            speaker_name: "Beta Protected",
            namespace: "beta",
            source_id: "mtg_beta_1",
            speaker_label: "Speaker 1",
            revision: 5,
            embedding: [1, 0, 0, 0],
          }),
        ],
      },
      {
        ownerScope,
        expectedNamespace: "beta",
        isFullSync: true,
        syncedAt: "2026-12-16T08:00:00.000Z",
      }
    );

    // 1. Alpha sample tombstone with same id `vps_shared`
    // 2. Alpha speaker tombstone with same id `spk_shared`
    // 3. Alpha live sample with same id `vps_shared` in a different slot
    // 4. Alpha empty full sync pruning
    const alphaSteps: Record<string, unknown>[] = [
      {
        namespace: "alpha",
        server_time: "2026-12-16T08:01:00.000Z",
        snapshot_revision: 10,
        cursor_revision: 10,
        has_more: false,
        next_page_token: null,
        next_revision: null,
        speaker_count: 1,
        sample_count: 1,
        speakers: [
          makeSpeakerView({
            id: "spk_shared",
            namespace: "alpha",
            display_name: "Alpha Tombstone",
            revision: 10,
            deleted_at: "2026-12-16T08:01:00.000Z",
          }),
        ],
        samples: [
          makeSampleView({
            id: "vps_shared",
            speaker_id: "spk_shared",
            speaker_name: "Alpha Tombstone",
            namespace: "alpha",
            source_id: "mtg_alpha_1",
            speaker_label: "Speaker 1",
            revision: 10,
            embedding: undefined,
            deleted_at: "2026-12-16T08:01:00.000Z",
          }),
        ],
      },
      {
        namespace: "alpha",
        server_time: "2026-12-16T08:02:00.000Z",
        snapshot_revision: 11,
        cursor_revision: 11,
        has_more: false,
        next_page_token: null,
        next_revision: null,
        speaker_count: 0,
        sample_count: 1,
        speakers: [],
        samples: [
          makeSampleView({
            id: "vps_shared",
            speaker_id: "spk_alpha_only",
            speaker_name: "Alpha Live",
            namespace: "alpha",
            source_id: "mtg_alpha_2",
            speaker_label: "Speaker 1",
            revision: 11,
            embedding: [0, 1, 0, 0],
            deleted_at: null,
          }),
        ],
      },
      {
        namespace: "alpha",
        server_time: "2026-12-16T08:03:00.000Z",
        snapshot_revision: 12,
        cursor_revision: 12,
        has_more: false,
        next_page_token: null,
        next_revision: null,
        speaker_count: 0,
        sample_count: 0,
        speakers: [],
        samples: [],
      },
    ];

    let stepIdx = 0;
    const alphaClient = new VoiceApiClient({
      baseUrl: "https://voice-lab.peacockery.studio",
      apiKey: "pv_lab_cross_ns_id_key",
      fetchImpl: (async () =>
        new Response(JSON.stringify(alphaSteps[stepIdx++]!), {
          status: 200,
        })) as unknown as typeof fetch,
    });

    // Step 1 (tombstones), Step 2 (live same ID), Step 3 (forceFull empty)
    for (const forceFull of [false, false, true]) {
      const res = await syncCloudVoiceprintsCore(db, alphaClient, {
        namespace: "alpha",
        forceFull,
      });
      expect(res.synced).toBe(true);

      // Beta row MUST survive every single alpha operation completely intact!
      const betaRows = await loadAllVoiceprintsDb(db, "beta", ownerScope);
      expect(betaRows.length).toBe(1);
      expect(betaRows[0]?.cloud_sample_id).toBe("vps_shared");
      expect(betaRows[0]?.speaker_name).toBe("Beta Protected");
      const betaSummary = await listVoiceprintSummariesDb(
        db,
        "beta",
        ownerScope
      );
      expect(betaSummary.speakers.map((s) => s.id)).toEqual(["spk_shared"]);
    }
  });

  test("Probe 16 (High #8): switching coordinator credentials/namespace mid-SQLite-transaction rolls back stale rows and cursor atomically", async () => {
    const { db: baseDb } = createSqliteAdapter({ strictTransactions: true });
    await migrateDatabaseSchema(baseDb);

    let pauseFirstAlphaInsert = true;
    let signalInsertPaused!: () => void;
    const insertPaused = new Promise<void>((r) => {
      signalInsertPaused = r;
    });
    let releasePausedInsert!: () => void;
    const pausedInsertGate = new Promise<void>((r) => {
      releasePausedInsert = r;
    });

    // Intercept runAsync to pause right after the first INSERT INTO voiceprints
    // inside the alpha SQLite transaction.
    const wrappedDb: SqliteDatabaseLike = {
      execAsync: (sql) => baseDb.execAsync(sql),
      getFirstAsync: (sql, params) => baseDb.getFirstAsync(sql, params),
      getAllAsync: (sql, params) => baseDb.getAllAsync(sql, params),
      withTransactionAsync: (task) => baseDb.withTransactionAsync(task),
      runAsync: async (sql, params) => {
        const res = await baseDb.runAsync(sql, params);
        if (
          pauseFirstAlphaInsert &&
          sql.includes("INSERT INTO voiceprints") &&
          params.includes("vps_stale_mid_tx")
        ) {
          pauseFirstAlphaInsert = false;
          signalInsertPaused();
          await pausedInsertGate;
        }
        return res;
      },
    };

    const clientA = new VoiceApiClient({
      baseUrl: "https://voice-lab.peacockery.studio",
      apiKey: "pv_lab_midtx_owner_a",
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            namespace: "alpha",
            server_time: "2026-12-16T09:00:00.000Z",
            snapshot_revision: 61,
            cursor_revision: 61,
            has_more: false,
            next_page_token: null,
            next_revision: null,
            speaker_count: 1,
            sample_count: 1,
            speakers: [
              makeSpeakerView({
                id: "spk_stale_a",
                namespace: "alpha",
                display_name: "Stale MidTx Alpha",
                revision: 61,
              }),
            ],
            samples: [
              makeSampleView({
                id: "vps_stale_mid_tx",
                speaker_id: "spk_stale_a",
                speaker_name: "Stale MidTx Alpha",
                namespace: "alpha",
                source_id: "mtg_stale_a",
                speaker_label: "Speaker 1",
                revision: 61,
                embedding: [1, 0, 0, 0],
              }),
            ],
          }),
          { status: 200 }
        )) as unknown as typeof fetch,
    });

    const clientB = new VoiceApiClient({
      baseUrl: "https://voice-lab.peacockery.studio",
      apiKey: "pv_lab_midtx_owner_b",
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            namespace: "beta",
            server_time: "2026-12-16T09:01:00.000Z",
            snapshot_revision: 63,
            cursor_revision: 63,
            has_more: false,
            next_page_token: null,
            next_revision: null,
            speaker_count: 1,
            sample_count: 1,
            speakers: [
              makeSpeakerView({
                id: "spk_fresh_b",
                namespace: "beta",
                display_name: "Fresh Target Beta",
                revision: 63,
              }),
            ],
            samples: [
              makeSampleView({
                id: "vps_fresh_b",
                speaker_id: "spk_fresh_b",
                speaker_name: "Fresh Target Beta",
                namespace: "beta",
                source_id: "mtg_fresh_b",
                speaker_label: "Speaker 1",
                revision: 63,
                embedding: [0, 1, 0, 0],
              }),
            ],
          }),
          { status: 200 }
        )) as unknown as typeof fetch,
    });

    const published: SyncCloudVoiceprintsResult[] = [];
    const coordinator = new VoiceprintSyncCoordinator({
      runSync: ({ client, namespace, forceFull, shouldContinue }) =>
        syncCloudVoiceprintsCore(wrappedDb, client, {
          namespace,
          forceFull,
          shouldContinue,
        }),
      onPublish: (result) => {
        published.push(result);
      },
    });

    // 1. Start sync for (clientA, alpha) and wait until it is mid-SQLite-transaction!
    const syncAPromise = coordinator.requestSync({
      client: clientA,
      namespace: "alpha",
    });
    await insertPaused;

    // 2. Switch credentials & namespace while alpha's transaction is mid-flight!
    const syncBPromise = coordinator.requestSync({
      client: clientB,
      namespace: "beta",
    });

    // 3. Resume alpha's transaction -> final pre-COMMIT check MUST roll back!
    releasePausedInsert();
    const [resA, resB] = await Promise.all([syncAPromise, syncBPromise]);

    expect(resA).toBeNull();
    expect(resB?.synced).toBe(true);
    expect(resB?.cursorRevision).toBe(63);
    expect(published.map((p) => p.namespace)).toEqual(["beta"]);

    // SQLite MUST contain ZERO stale alpha rows and ZERO alpha cursor (rolled back!),
    // while beta committed cleanly at cursor_revision=63!
    expect(await loadAllVoiceprintsDb(baseDb, "alpha", clientA.ownerScope)).toEqual([]);
    expect(await getVoiceprintSyncStateDb(baseDb, "alpha", clientA.ownerScope)).toBeNull();
    expect(
      (await loadAllVoiceprintsDb(baseDb, "beta", clientB.ownerScope)).map(
        (r) => r.cloud_sample_id
      )
    ).toEqual(["vps_fresh_b"]);
    expect(
      (await getVoiceprintSyncStateDb(baseDb, "beta", clientB.ownerScope))
        ?.cursor_revision
    ).toBe(63);
  });

  test("Probe 17 (High #5 & High #10): HTTP 503 on cloud sample DELETE persists durable retry queue, fails sync/discard remoteConfirmed, and drains cleanly on recovery", async () => {
    const { raw, db } = createSqliteAdapter();
    await migrateDatabaseSchema(db);

    // Part A: Background sync raced upload + HTTP 503 on DELETE -> synced: false + durable retry
    raw.run(
      "INSERT INTO meetings (id, title, audio_path, status) VALUES (?, ?, ?, 'stopped')",
      ["mtg_503_sync", "Sync 503 Call", "/tmp/sync503.wav"]
    );

    let failDeleteWith503 = true;
    const remoteCloudSamples = new Set<string>();
    let releaseUpload!: () => void;
    const uploadGate = new Promise<void>((r) => {
      releaseUpload = r;
    });
    let signalUploadStarted!: () => void;
    const uploadStarted = new Promise<void>((r) => {
      signalUploadStarted = r;
    });

    const mockFetch: typeof fetch = (async (input, init) => {
      const url = String(input);
      if (url.includes("/v1/voiceprints/gallery")) {
        return new Response(
          JSON.stringify({
            namespace: "team-a",
            server_time: "2026-12-16T10:00:00.000Z",
            snapshot_revision: 1,
            cursor_revision: 1,
            has_more: false,
            next_page_token: null,
            next_revision: null,
            speaker_count: 0,
            sample_count: 0,
            speakers: [],
            samples: [],
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/v1/voiceprints/samples") && init?.method === "POST") {
        signalUploadStarted();
        await uploadGate;
        remoteCloudSamples.add("vps_raced_503");
        return new Response(
          JSON.stringify({
            namespace: "team-a",
            created_speaker_count: 1,
            upserted_count: 1,
            speakers: [
              makeSpeakerView({
                id: "spk_503",
                display_name: "Raced 503 Speaker",
                revision: 2,
              }),
            ],
            samples: [
              makeSampleView({
                id: "vps_raced_503",
                speaker_id: "spk_503",
                speaker_name: "Raced 503 Speaker",
                source_id: "mtg_503_sync",
                source_kind: "mobile_meeting",
                speaker_label: "Speaker 1",
                revision: 2,
                embedding: undefined,
              }),
            ],
          }),
          { status: 200 }
        );
      }
      const delMatch = /\/v1\/voiceprints\/samples\/([^/?]+)$/.exec(url);
      if (delMatch && init?.method === "DELETE") {
        const sampleId = decodeURIComponent(delMatch[1]!);
        if (failDeleteWith503) {
          return new Response(
            JSON.stringify({ error: { message: "Upstream 503 unavailable" } }),
            { status: 503 }
          );
        }
        remoteCloudSamples.delete(sampleId);
        return new Response(
          JSON.stringify({ deleted: true, sample_id: sampleId }),
          { status: 200 }
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const client = new VoiceApiClient({
      baseUrl: "https://voice-lab.peacockery.studio",
      apiKey: "pv_lab_503_cleanup_key",
      fetchImpl: mockFetch,
    });

    await upsertLocalVoiceprintDb(db, {
      speakerName: "Raced 503 Speaker",
      sourceId: "mtg_503_sync",
      sourceKind: "mobile_meeting",
      speakerLabel: "Speaker 1",
      embedding: [1, 0, 0, 0],
      speechSeconds: 10,
      namespace: "team-a",
      ownerScope: client.ownerScope,
      cloudSampleId: null,
      pendingUpload: true,
      desiredRevision: 1,
    });

    const syncPromise = syncCloudVoiceprintsCore(db, client, {
      namespace: "team-a",
    });
    await uploadStarted;
    // Delete meeting while upload is in flight!
    raw.run("DELETE FROM meetings WHERE id = ?", ["mtg_503_sync"]);
    releaseUpload();

    const failedSync = await syncPromise;
    expect(failedSync.synced).toBe(false);
    expect(failedSync.error).toContain("vps_raced_503");
    expect(remoteCloudSamples.has("vps_raced_503")).toBe(true);
    expect(
      (await listPendingSampleDeletionsDb(db, client.ownerScope)).map(
        (r) => r.sample_id
      )
    ).toEqual(["vps_raced_503"]);

    // Part B: LiveRecordingControllerCore.discard(client) when DELETE returns HTTP 503
    // MUST return remoteConfirmed: false and persist pending retry!
    const errors: string[] = [];
    const callbacks: LiveRecorderCallbacks = {
      onStatusChange: () => {},
      onAudioLevel: () => {},
      onPreview: () => {},
      onCommittedLine: () => {},
      onSpeakersAutoNamed: () => {},
      onSpeakerSuggestions: () => {},
      onError: (msg) => errors.push(msg),
    };
    const fakeRecorder: PcmRecorderLike = {
      start: async (filePath) => ({ filePath, sampleRate: 16000 }),
      pause: async () => {},
      resume: async () => {},
      stop: async () => ({
        filePath: "/tmp/stopped.wav",
        durationSeconds: 5,
        bytesWritten: 160000,
      }),
      discard: async () => ({
        filePath: "",
        durationSeconds: 0,
        bytesWritten: 0,
      }),
      addListener: () => ({ remove: () => {} }),
    };
    const deps: LiveRecorderDeps = {
      prepareAudioPath: (id) => `/tmp/${id}.wav`,
      deleteAudioFile: async () => {},
      getRecorder: () => fakeRecorder,
      createMeeting: async ({ id, title, audio_path }) => {
        raw.run(
          "INSERT INTO meetings (id, title, audio_path, status) VALUES (?, ?, ?, 'recording')",
          [id, title, audio_path]
        );
      },
      finishMeeting: async () => {},
      deleteMeeting: async (id) => {
        raw.run("DELETE FROM meetings WHERE id = ?", [id]);
      },
      insertTranscriptRow: async () => {},
      prefetchCommittedLine: () => {},
      cleanupDiscardedVoiceprints: (meetingId, c) =>
        cleanupDiscardedMeetingVoiceprintsCore(db, { meetingId, client: c }),
      identifyMeetingSpeakers: async () => ({
        autoNamed: [],
        suggestions: [],
        probedSpeakers: [],
      }),
    };
    const controller = new LiveRecordingControllerCore(callbacks, deps);
    const started = await controller.start({
      title: "Discard 503 Call",
      client: null,
      liveModel: "cohere-transcribe-nano",
      novaFallback: false,
      language: "en",
      meLabel: "Me",
      translationMode: "off",
    });

    remoteCloudSamples.add("vps_discard_503");
    await upsertLocalVoiceprintDb(db, {
      speakerName: "Discard 503 Speaker",
      sourceId: started.meetingId,
      sourceKind: "mobile_meeting",
      speakerLabel: "Speaker 1",
      embedding: [0, 1, 0, 0],
      speechSeconds: 9,
      namespace: "team-a",
      ownerScope: client.ownerScope,
      cloudSampleId: "vps_discard_503",
      speakerId: "spk_503",
      pendingUpload: false,
    });

    const discardRes = await controller.discard(client);
    expect(discardRes.remoteConfirmed).toBe(false);
    expect(discardRes.failedCloudSampleIds).toEqual(["vps_discard_503"]);
    expect(errors.some((e) => e.includes("vps_discard_503"))).toBe(true);
    expect(
      (await listPendingSampleDeletionsDb(db, client.ownerScope))
        .map((r) => r.sample_id)
        .sort()
    ).toEqual(["vps_discard_503", "vps_raced_503"]);

    // Once server recovers from 503, the next sync drains BOTH durable deletions and succeeds!
    failDeleteWith503 = false;
    const recoveredSync = await syncCloudVoiceprintsCore(db, client, {
      namespace: "team-a",
    });
    expect(recoveredSync.synced).toBe(true);
    expect(remoteCloudSamples.size).toBe(0);
    expect(await listPendingSampleDeletionsDb(db, client.ownerScope)).toEqual(
      []
    );
  });
});
