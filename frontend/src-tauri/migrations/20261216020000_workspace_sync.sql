-- Optional Workspace Sync durable queues, scoped sync state, and workspace ownership.
-- All new tables are additive and unused when Workspace Sync is not configured.
-- Legacy pre-migration rows in meeting_publications and meeting_briefs are preserved at workspace_scope = ''.

ALTER TABLE meeting_publications ADD COLUMN workspace_scope TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_meeting_publications_scope_state
    ON meeting_publications (workspace_scope, state, retry_at);

CREATE TABLE meeting_briefs_v2 (
    workspace_scope TEXT NOT NULL DEFAULT '',
    item_key TEXT NOT NULL,
    notes TEXT NOT NULL,
    version INTEGER NOT NULL,
    PRIMARY KEY (workspace_scope, item_key)
);

INSERT INTO meeting_briefs_v2 (workspace_scope, item_key, notes, version)
SELECT '', item_key, notes, version
FROM meeting_briefs;

DROP TABLE meeting_briefs;
ALTER TABLE meeting_briefs_v2 RENAME TO meeting_briefs;

CREATE TABLE IF NOT EXISTS workspace_pending_call_actions (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    workspace_scope TEXT NOT NULL,
    task_id TEXT NOT NULL,
    action TEXT NOT NULL,
    due TEXT,
    note TEXT,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_workspace_call_actions_scope_seq
    ON workspace_pending_call_actions (workspace_scope, seq);

CREATE INDEX IF NOT EXISTS idx_workspace_call_actions_scope_task_seq
    ON workspace_pending_call_actions (workspace_scope, task_id, seq);

CREATE TABLE IF NOT EXISTS workspace_call_action_status (
    workspace_scope TEXT NOT NULL,
    task_id TEXT NOT NULL,
    status TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (workspace_scope, task_id)
);

CREATE TABLE IF NOT EXISTS workspace_brief_sync (
    workspace_scope TEXT NOT NULL DEFAULT '',
    item_key TEXT NOT NULL,
    remote_version INTEGER NOT NULL DEFAULT 0,
    content_sha256 TEXT NOT NULL DEFAULT '',
    pending_push INTEGER NOT NULL DEFAULT 0,
    conflict_notes TEXT,
    conflict_version INTEGER,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    PRIMARY KEY (workspace_scope, item_key),
    FOREIGN KEY (workspace_scope, item_key)
        REFERENCES meeting_briefs(workspace_scope, item_key) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_workspace_brief_sync_pending
    ON workspace_brief_sync (workspace_scope, pending_push);

CREATE TABLE IF NOT EXISTS workspace_recording_sync (
    workspace_scope TEXT NOT NULL,
    meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
    last_pushed_hash TEXT NOT NULL DEFAULT '',
    remote_version INTEGER NOT NULL DEFAULT 0,
    last_remote_version TEXT NOT NULL DEFAULT '',
    pending_push INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    PRIMARY KEY (workspace_scope, meeting_id)
);

CREATE INDEX IF NOT EXISTS idx_workspace_recording_sync_pending
    ON workspace_recording_sync (workspace_scope, pending_push);
