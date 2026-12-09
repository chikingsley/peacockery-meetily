-- Per-meeting enrolled speaker voiceprints (256-dim L2-normalized centroids)
-- and medium-confidence / elimination UI suggestions.
CREATE TABLE IF NOT EXISTS voiceprint_samples (
    meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
    source TEXT NOT NULL,
    speaker_label TEXT NOT NULL,
    speaker_name TEXT NOT NULL,
    model TEXT NOT NULL,
    embedding_json TEXT NOT NULL,
    speech_seconds REAL NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (meeting_id, source, speaker_label)
);
CREATE INDEX IF NOT EXISTS idx_voiceprint_samples_name
    ON voiceprint_samples(speaker_name);

CREATE TABLE IF NOT EXISTS voiceprint_suggestions (
    meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
    source TEXT NOT NULL,
    label TEXT NOT NULL,
    candidate_name TEXT NOT NULL,
    score REAL NOT NULL,
    margin REAL NOT NULL,
    reason TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (meeting_id, source, label)
);
