-- Cloud-synced voiceprint speakers, embeddings, and incremental delta sync cursor.
CREATE TABLE IF NOT EXISTS cloud_voiceprint_speakers (
    id TEXT PRIMARY KEY,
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
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cloud_voiceprint_speakers_ns_name
    ON cloud_voiceprint_speakers(namespace, display_name);

CREATE TABLE IF NOT EXISTS cloud_voiceprint_samples (
    id TEXT PRIMARY KEY,
    speaker_id TEXT NOT NULL,
    namespace TEXT NOT NULL,
    model TEXT NOT NULL,
    source_id TEXT NOT NULL,
    source_kind TEXT NOT NULL,
    speaker_label TEXT NOT NULL,
    speech_seconds REAL NOT NULL,
    embedding_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cloud_voiceprint_samples_ns_model
    ON cloud_voiceprint_samples(namespace, model);
CREATE INDEX IF NOT EXISTS idx_cloud_voiceprint_samples_speaker
    ON cloud_voiceprint_samples(speaker_id);

CREATE TABLE IF NOT EXISTS voiceprint_sync_state (
    namespace TEXT PRIMARY KEY,
    cursor TEXT,
    last_synced_at TEXT
);
