use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous};
use sqlx::SqlitePool;
use std::path::Path;
use std::time::Duration;
use tauri::{AppHandle, Manager, Runtime};

const DATABASE_FILE: &str = "peacockery-meetily.sqlite";

#[derive(Clone)]
pub struct DatabaseManager {
    pool: SqlitePool,
}

impl DatabaseManager {
    /// Open (creating if missing) the database at `path` and run the migrations.
    pub async fn open(path: &Path) -> Result<Self, String> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create {}: {}", parent.display(), e))?;
        }
        let options = SqliteConnectOptions::new()
            .filename(path)
            .create_if_missing(true)
            .foreign_keys(true)
            .journal_mode(SqliteJournalMode::Wal)
            .synchronous(SqliteSynchronous::Normal)
            .busy_timeout(Duration::from_secs(10));
        let pool = SqlitePoolOptions::new()
            .min_connections(2)
            .connect_with(options)
            .await
            .map_err(|e| format!("Failed to open database {}: {}", path.display(), e))?;
        sqlx::migrate!("./migrations")
            .run(&pool)
            .await
            .map_err(|e| format!("Failed to migrate database: {}", e))?;
        log::info!("Database ready at {}", path.display());
        Ok(Self { pool })
    }

    /// Open the app database in the app data directory.
    pub async fn open_for_app<R: Runtime>(app: &AppHandle<R>) -> Result<Self, String> {
        let app_data_dir = app
            .path()
            .app_data_dir()
            .map_err(|e| format!("Failed to resolve app data dir: {}", e))?;
        Self::open(&app_data_dir.join(DATABASE_FILE)).await
    }

    pub fn pool(&self) -> &SqlitePool {
        &self.pool
    }

    /// Checkpoint the WAL into the main file and close the pool (app exit).
    pub async fn cleanup(&self) {
        if let Err(e) = sqlx::query("PRAGMA wal_checkpoint(TRUNCATE)")
            .execute(&self.pool)
            .await
        {
            log::warn!("WAL checkpoint failed: {}", e);
        }
        self.pool.close().await;
        log::info!("Database closed");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn open_creates_and_migrates_a_file_database() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("nested").join(DATABASE_FILE);
        let db = DatabaseManager::open(&path).await.unwrap();
        assert!(path.is_file());
        let tables: Vec<String> = sqlx::query_scalar(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .fetch_all(db.pool())
        .await
        .unwrap();
        assert_eq!(
            tables,
            vec![
                "call_destinations",
                "caption_translations",
                "caption_translations_v2",
                "cloud_voiceprint_samples",
                "cloud_voiceprint_speakers",
                "meeting_briefs",
                "meeting_publications",
                "meeting_reviews",
                "meetings",
                "speaker_names",
                "summary_processes",
                "text_request_schedule",
                "transcript_edits",
                "transcripts",
                "voiceprint_deleted_slots",
                "voiceprint_samples",
                "voiceprint_suggestions",
                "voiceprint_sync_state",
                "workspace_brief_sync",
                "workspace_call_action_status",
                "workspace_pending_call_actions",
                "workspace_recording_sync"
            ]
        );
        db.cleanup().await;

        // Re-opening an existing database is a no-op migration.
        let db = DatabaseManager::open(&path).await.unwrap();
        db.cleanup().await;
    }

    #[tokio::test]
    async fn caption_translations_v2_migration_preserves_legacy_rows_and_isolates_targets() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(DATABASE_FILE);
        let options = SqliteConnectOptions::new()
            .filename(&path)
            .create_if_missing(true)
            .foreign_keys(true);
        let pool = SqlitePoolOptions::new()
            .min_connections(1)
            .connect_with(options)
            .await
            .unwrap();

        // Run all migrations prior to 20261215000000 so legacy caption_translations exists first.
        let full = sqlx::migrate!("./migrations");
        let prior_migrations: Vec<sqlx::migrate::Migration> = full
            .migrations
            .iter()
            .filter(|m| m.version < 20261215000000)
            .cloned()
            .collect();
        let prior = sqlx::migrate::Migrator {
            migrations: std::borrow::Cow::Owned(prior_migrations),
            ignore_missing: false,
            locking: true,
            no_tx: false,
        };
        prior.run(&pool).await.unwrap();

        sqlx::query(
            "INSERT INTO caption_translations(source_lang, source_text, english) VALUES(?, ?, ?)",
        )
        .bind("zh")
        .bind("你好")
        .bind("Hello")
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO caption_translations(source_lang, source_text, english) VALUES(?, ?, ?)",
        )
        .bind("ja")
        .bind("見積もり")
        .bind("Quote")
        .execute(&pool)
        .await
        .unwrap();
        pool.close().await;

        // Opening via DatabaseManager applies 20261215000000_caption_translations_v2.sql.
        let db = DatabaseManager::open(&path).await.unwrap();

        // Legacy rows are backfilled with target_lang = 'en' while legacy table stays intact.
        let zh_en: Option<String> = sqlx::query_scalar(
            "SELECT translated_text FROM caption_translations_v2 WHERE source_lang = ? AND target_lang = ? AND source_text = ?",
        )
        .bind("zh")
        .bind("en")
        .bind("你好")
        .fetch_optional(db.pool())
        .await
        .unwrap();
        assert_eq!(zh_en.as_deref(), Some("Hello"));

        let ja_en: Option<String> = sqlx::query_scalar(
            "SELECT translated_text FROM caption_translations_v2 WHERE source_lang = ? AND target_lang = ? AND source_text = ?",
        )
        .bind("ja")
        .bind("en")
        .bind("見積もり")
        .fetch_optional(db.pool())
        .await
        .unwrap();
        assert_eq!(ja_en.as_deref(), Some("Quote"));

        let legacy_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM caption_translations")
            .fetch_one(db.pool())
            .await
            .unwrap();
        assert_eq!(legacy_count, 2);

        // Caching the same (source_lang, source_text) under 'en' and 'zh-TW' stays isolated.
        sqlx::query(
            "INSERT OR IGNORE INTO caption_translations_v2(source_lang, target_lang, source_text, translated_text) VALUES(?, ?, ?, ?)",
        )
        .bind("zh")
        .bind("zh-TW")
        .bind("你好")
        .bind("你好")
        .execute(db.pool())
        .await
        .unwrap();
        sqlx::query(
            "INSERT OR IGNORE INTO caption_translations_v2(source_lang, target_lang, source_text, translated_text) VALUES(?, ?, ?, ?)",
        )
        .bind("en")
        .bind("zh-TW")
        .bind("Hello")
        .bind("哈囉")
        .execute(db.pool())
        .await
        .unwrap();
        sqlx::query(
            "INSERT OR IGNORE INTO caption_translations_v2(source_lang, target_lang, source_text, translated_text) VALUES(?, ?, ?, ?)",
        )
        .bind("en")
        .bind("en")
        .bind("Hello")
        .bind("Hello")
        .execute(db.pool())
        .await
        .unwrap();

        let en_to_zh: Option<String> = sqlx::query_scalar(
            "SELECT translated_text FROM caption_translations_v2 WHERE source_lang = ? AND target_lang = ? AND source_text = ?",
        )
        .bind("en")
        .bind("zh-TW")
        .bind("Hello")
        .fetch_optional(db.pool())
        .await
        .unwrap();
        let en_to_en: Option<String> = sqlx::query_scalar(
            "SELECT translated_text FROM caption_translations_v2 WHERE source_lang = ? AND target_lang = ? AND source_text = ?",
        )
        .bind("en")
        .bind("en")
        .bind("Hello")
        .fetch_optional(db.pool())
        .await
        .unwrap();
        let zh_to_en_again: Option<String> = sqlx::query_scalar(
            "SELECT translated_text FROM caption_translations_v2 WHERE source_lang = ? AND target_lang = ? AND source_text = ?",
        )
        .bind("zh")
        .bind("en")
        .bind("你好")
        .fetch_optional(db.pool())
        .await
        .unwrap();

        assert_eq!(en_to_zh.as_deref(), Some("哈囉"));
        assert_eq!(en_to_en.as_deref(), Some("Hello"));
        assert_eq!(zh_to_en_again.as_deref(), Some("Hello"));

        db.cleanup().await;
    }

    #[tokio::test]
    async fn voiceprint_namespace_scoping_migration_preserves_legacy_rows_as_local_only() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(DATABASE_FILE);
        let options = SqliteConnectOptions::new()
            .filename(&path)
            .create_if_missing(true)
            .foreign_keys(true);
        let pool = SqlitePoolOptions::new()
            .min_connections(1)
            .connect_with(options)
            .await
            .unwrap();

        let full = sqlx::migrate!("./migrations");
        let prior_migrations: Vec<sqlx::migrate::Migration> = full
            .migrations
            .iter()
            .filter(|m| m.version < 20261216010000)
            .cloned()
            .collect();
        let prior = sqlx::migrate::Migrator {
            migrations: std::borrow::Cow::Owned(prior_migrations),
            ignore_missing: false,
            locking: true,
            no_tx: false,
        };
        prior.run(&pool).await.unwrap();

        sqlx::raw_sql(
            "INSERT INTO meetings(id, title, status) VALUES ('m-legacy', 'Legacy Call', 'stopped');
             INSERT INTO voiceprint_samples(meeting_id, source, speaker_label, speaker_name, model, embedding_json, speech_seconds, updated_at)
             VALUES ('m-legacy', 'final', 'Speaker 1', 'Legacy Person', 'wespeaker-samresnet100-vb2', '[1.0]', 20.0, '2026-12-10T00:00:00Z');
             INSERT INTO voiceprint_sync_state(namespace, cursor, last_synced_at)
             VALUES ('default', '2026-12-15T00:00:00Z', '2026-12-15T00:00:00Z');",
        )
        .execute(&pool)
        .await
        .unwrap();
        pool.close().await;

        let db = DatabaseManager::open(&path).await.unwrap();

        let legacy: (String, String, String, Option<String>, Option<i64>) = sqlx::query_as(
            "SELECT namespace, owner_scope, sync_state, cloud_sample_id, cloud_revision
                 FROM voiceprint_samples WHERE meeting_id = 'm-legacy'",
        )
        .fetch_one(db.pool())
        .await
        .unwrap();
        assert_eq!(
            legacy,
            (
                "".to_string(),
                "".to_string(),
                "local_only".to_string(),
                None,
                None
            )
        );

        // Scoped inserts for the same (model, meeting_id, source, speaker_label) coexist with the legacy row.
        sqlx::raw_sql(
            "INSERT INTO voiceprint_samples
                (owner_scope, namespace, meeting_id, source, speaker_label, speaker_name, model, embedding_json, speech_seconds, updated_at, sync_state)
             VALUES
                ('owner-a', 'ns1', 'm-legacy', 'final', 'Speaker 1', 'Person A1', 'wespeaker-samresnet100-vb2', '[1.0]', 20.0, '2026-12-16T00:00:00Z', 'pending'),
                ('owner-a', 'ns2', 'm-legacy', 'final', 'Speaker 1', 'Person A2', 'wespeaker-samresnet100-vb2', '[1.0]', 20.0, '2026-12-16T00:00:00Z', 'pending'),
                ('owner-b', 'ns1', 'm-legacy', 'final', 'Speaker 1', 'Person B1', 'wespeaker-samresnet100-vb2', '[1.0]', 20.0, '2026-12-16T00:00:00Z', 'pending');",
        )
        .execute(db.pool())
        .await
        .unwrap();
        let total_rows: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM voiceprint_samples WHERE meeting_id = 'm-legacy'",
        )
        .fetch_one(db.pool())
        .await
        .unwrap();
        assert_eq!(total_rows, 4);

        let sync_row: (String, String, i64, Option<String>) = sqlx::query_as(
            "SELECT owner_scope, namespace, cursor_revision, cursor FROM voiceprint_sync_state",
        )
        .fetch_one(db.pool())
        .await
        .unwrap();
        assert_eq!(
            sync_row,
            (
                "".to_string(),
                "default".to_string(),
                0,
                Some("2026-12-15T00:00:00Z".to_string())
            )
        );

        db.cleanup().await;
    }

    #[tokio::test]
    async fn workspace_sync_migration_preserves_legacy_briefs_and_publications_at_empty_scope() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(DATABASE_FILE);
        let options = SqliteConnectOptions::new()
            .filename(&path)
            .create_if_missing(true)
            .foreign_keys(true);
        let pool = SqlitePoolOptions::new()
            .min_connections(1)
            .connect_with(options)
            .await
            .unwrap();

        let full = sqlx::migrate!("./migrations");
        let prior_migrations: Vec<sqlx::migrate::Migration> = full
            .migrations
            .iter()
            .filter(|m| m.version < 20261216020000)
            .cloned()
            .collect();
        let prior = sqlx::migrate::Migrator {
            migrations: std::borrow::Cow::Owned(prior_migrations),
            ignore_missing: false,
            locking: true,
            no_tx: false,
        };
        prior.run(&pool).await.unwrap();

        sqlx::raw_sql(
            "INSERT INTO meetings(id, title, status) VALUES ('m-legacy-pub', 'Legacy Meeting', 'stopped');
             INSERT INTO meeting_publications(meeting_id, state) VALUES ('m-legacy-pub', 'queued');
             INSERT INTO meeting_briefs(item_key, notes, version) VALUES ('event:legacy', 'Pre-migration brief', 3);",
        )
        .execute(&pool)
        .await
        .unwrap();
        pool.close().await;

        let db = DatabaseManager::open(&path).await.unwrap();

        let pub_scope: String = sqlx::query_scalar(
            "SELECT workspace_scope FROM meeting_publications WHERE meeting_id = 'm-legacy-pub'",
        )
        .fetch_one(db.pool())
        .await
        .unwrap();
        assert_eq!(pub_scope, "");

        let legacy_brief: (String, String, i64) = sqlx::query_as(
            "SELECT workspace_scope, notes, version FROM meeting_briefs WHERE item_key = 'event:legacy'",
        )
        .fetch_one(db.pool())
        .await
        .unwrap();
        assert_eq!(
            legacy_brief,
            ("".to_string(), "Pre-migration brief".to_string(), 3)
        );

        // Scoped briefs on the same item_key coexist independently across workspaces.
        sqlx::query(
            "INSERT INTO meeting_briefs(workspace_scope, item_key, notes, version) VALUES ('sha256:ws-a', 'event:legacy', 'WS A brief', 1), ('sha256:ws-b', 'event:legacy', 'WS B brief', 1)",
        )
        .execute(db.pool())
        .await
        .unwrap();
        let brief_count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM meeting_briefs WHERE item_key = 'event:legacy'",
        )
        .fetch_one(db.pool())
        .await
        .unwrap();
        assert_eq!(brief_count, 3);

        db.cleanup().await;
    }
}
