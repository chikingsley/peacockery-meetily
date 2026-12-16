-- Namespace and account scoping, durable pending upload state, monotonic
-- revision cursors, and deleted-slot tombstones for desktop voiceprints.

CREATE TABLE voiceprint_samples_v2 (
    owner_scope TEXT NOT NULL DEFAULT '',
    namespace TEXT NOT NULL DEFAULT '',
    meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
    source TEXT NOT NULL,
    speaker_label TEXT NOT NULL,
    speaker_name TEXT NOT NULL,
    model TEXT NOT NULL,
    embedding_json TEXT NOT NULL,
    speech_seconds REAL NOT NULL,
    updated_at TEXT NOT NULL,
    sync_state TEXT NOT NULL DEFAULT 'local_only',
    cloud_sample_id TEXT,
    cloud_revision INTEGER,
    PRIMARY KEY (owner_scope, namespace, model, meeting_id, source, speaker_label)
);
INSERT INTO voiceprint_samples_v2
    (owner_scope, namespace, meeting_id, source, speaker_label, speaker_name, model, embedding_json, speech_seconds, updated_at, sync_state, cloud_sample_id, cloud_revision)
SELECT '', '', meeting_id, source, speaker_label, speaker_name, model, embedding_json, speech_seconds, updated_at, 'local_only', NULL, NULL
FROM voiceprint_samples;
DROP TABLE voiceprint_samples;
ALTER TABLE voiceprint_samples_v2 RENAME TO voiceprint_samples;

CREATE INDEX IF NOT EXISTS idx_voiceprint_samples_name
    ON voiceprint_samples(speaker_name);
CREATE INDEX IF NOT EXISTS idx_voiceprint_samples_scope_state
    ON voiceprint_samples(owner_scope, namespace, sync_state);
CREATE INDEX IF NOT EXISTS idx_voiceprint_samples_cloud_id
    ON voiceprint_samples(owner_scope, namespace, cloud_sample_id);

CREATE TABLE voiceprint_sync_state_v2 (
    owner_scope TEXT NOT NULL DEFAULT '',
    namespace TEXT NOT NULL,
    cursor_revision INTEGER NOT NULL DEFAULT 0,
    cursor TEXT,
    last_synced_at TEXT,
    PRIMARY KEY (owner_scope, namespace)
);
INSERT INTO voiceprint_sync_state_v2 (owner_scope, namespace, cursor_revision, cursor, last_synced_at)
SELECT '', namespace, 0, cursor, last_synced_at
FROM voiceprint_sync_state;
DROP TABLE voiceprint_sync_state;
ALTER TABLE voiceprint_sync_state_v2 RENAME TO voiceprint_sync_state;

CREATE TABLE IF NOT EXISTS voiceprint_deleted_slots (
    owner_scope TEXT NOT NULL,
    namespace TEXT NOT NULL,
    source_id TEXT NOT NULL,
    source_kind TEXT NOT NULL,
    speaker_label TEXT NOT NULL,
    deleted_at TEXT NOT NULL,
    PRIMARY KEY (owner_scope, namespace, source_id, source_kind, speaker_label)
);

CREATE TABLE cloud_voiceprint_speakers_v2 (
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
    cloud_revision INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (owner_scope, namespace, id)
);
INSERT INTO cloud_voiceprint_speakers_v2
    (owner_scope, id, namespace, display_name, aliases_json, email, company, phone, contact_ref, notes, sample_count, speech_seconds, cloud_revision, updated_at)
SELECT '', id, namespace, display_name, aliases_json, email, company, phone, contact_ref, notes, sample_count, speech_seconds, 0, updated_at
FROM cloud_voiceprint_speakers;
DROP TABLE cloud_voiceprint_speakers;
ALTER TABLE cloud_voiceprint_speakers_v2 RENAME TO cloud_voiceprint_speakers;
CREATE INDEX IF NOT EXISTS idx_cloud_voiceprint_speakers_scope_ns_name
    ON cloud_voiceprint_speakers(owner_scope, namespace, display_name);

CREATE TABLE cloud_voiceprint_samples_v2 (
    owner_scope TEXT NOT NULL DEFAULT '',
    id TEXT NOT NULL,
    speaker_id TEXT NOT NULL,
    namespace TEXT NOT NULL,
    model TEXT NOT NULL,
    source_id TEXT NOT NULL,
    source_kind TEXT NOT NULL,
    speaker_label TEXT NOT NULL,
    speech_seconds REAL NOT NULL,
    embedding_json TEXT NOT NULL,
    cloud_revision INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (owner_scope, namespace, id)
);
INSERT INTO cloud_voiceprint_samples_v2
    (owner_scope, id, speaker_id, namespace, model, source_id, source_kind, speaker_label, speech_seconds, embedding_json, cloud_revision, updated_at)
SELECT '', id, speaker_id, namespace, model, source_id, source_kind, speaker_label, speech_seconds, embedding_json, 0, updated_at
FROM cloud_voiceprint_samples;
DROP TABLE cloud_voiceprint_samples;
ALTER TABLE cloud_voiceprint_samples_v2 RENAME TO cloud_voiceprint_samples;
CREATE INDEX IF NOT EXISTS idx_cloud_voiceprint_samples_scope_ns_model
    ON cloud_voiceprint_samples(owner_scope, namespace, model);
CREATE INDEX IF NOT EXISTS idx_cloud_voiceprint_samples_scope_speaker
    ON cloud_voiceprint_samples(owner_scope, namespace, speaker_id);
