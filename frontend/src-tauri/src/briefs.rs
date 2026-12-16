//! Private preparation notes keyed by the calendar occurrence or workspace call task.
use crate::state::AppState;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};

#[derive(Clone, Debug, Serialize, Deserialize, sqlx::FromRow)]
pub struct Brief {
    pub notes: String,
    pub version: i64,
    #[serde(default)]
    pub pending_push: bool,
    #[serde(default)]
    pub conflict_notes: Option<String>,
    #[serde(default)]
    pub conflict_version: Option<i64>,
}

#[derive(sqlx::FromRow)]
struct BriefSyncRow {
    notes: String,
    version: i64,
    pending_push: Option<i64>,
    conflict_notes: Option<String>,
    conflict_version: Option<i64>,
}

pub(crate) async fn read_brief_with_sync(
    pool: &sqlx::SqlitePool,
    key: &str,
    scope: &str,
) -> Result<Brief, String> {
    let row: Option<BriefSyncRow> = if scope.is_empty() {
        sqlx::query_as(
            "SELECT notes, version, NULL AS pending_push, NULL AS conflict_notes, NULL AS conflict_version
             FROM meeting_briefs
             WHERE workspace_scope = '' AND item_key = ?",
        )
        .bind(key)
        .fetch_optional(pool)
        .await
        .map_err(|e| e.to_string())?
    } else {
        sqlx::query_as(
            "SELECT b.notes, b.version, s.pending_push, s.conflict_notes, s.conflict_version
             FROM meeting_briefs b
             LEFT JOIN workspace_brief_sync s
               ON s.workspace_scope = b.workspace_scope AND s.item_key = b.item_key
             WHERE b.workspace_scope = ? AND b.item_key = ?",
        )
        .bind(scope)
        .bind(key)
        .fetch_optional(pool)
        .await
        .map_err(|e| e.to_string())?
    };
    Ok(match row {
        Some(r) => Brief {
            notes: r.notes,
            version: r.version,
            pending_push: r.pending_push.unwrap_or(0) != 0,
            conflict_notes: r.conflict_notes,
            conflict_version: r.conflict_version,
        },
        None => Brief {
            notes: String::new(),
            version: 0,
            pending_push: false,
            conflict_notes: None,
            conflict_version: None,
        },
    })
}

pub(crate) async fn save_brief_in_scope(
    pool: &sqlx::SqlitePool,
    scope: &str,
    key: &str,
    notes: &str,
    version: i64,
) -> Result<Brief, String> {
    if key.is_empty() || notes.len() > 128 * 1024 {
        return Err("Check the meeting reference and note length.".into());
    }
    let row: Option<(String, i64)> = if version == 0 {
        sqlx::query_as(
            "INSERT INTO meeting_briefs(workspace_scope, item_key, notes, version)
             VALUES(?, ?, ?, 1)
             ON CONFLICT(workspace_scope, item_key) DO NOTHING
             RETURNING notes, version",
        )
        .bind(scope)
        .bind(key)
        .bind(notes)
        .fetch_optional(pool)
        .await
        .map_err(|e| e.to_string())?
    } else {
        sqlx::query_as(
            "UPDATE meeting_briefs
             SET notes = ?, version = version + 1
             WHERE workspace_scope = ? AND item_key = ? AND version = ?
             RETURNING notes, version",
        )
        .bind(notes)
        .bind(scope)
        .bind(key)
        .bind(version)
        .fetch_optional(pool)
        .await
        .map_err(|e| e.to_string())?
    };
    let (saved_notes, saved_version) = row.ok_or(
        "Another editor updated these notes. Reopen the brief to see the saved version."
            .to_string(),
    )?;

    let mut pending_push = false;
    if !scope.is_empty() {
        crate::workspace_sync::mark_brief_pending_push(pool, scope, key, &saved_notes).await?;
        pending_push = true;
    }

    Ok(Brief {
        notes: saved_notes,
        version: saved_version,
        pending_push,
        conflict_notes: None,
        conflict_version: None,
    })
}

pub(crate) async fn resolve_brief_conflict_in_scope(
    pool: &sqlx::SqlitePool,
    scope: &str,
    key: &str,
    choice: &str,
) -> Result<Brief, String> {
    if scope.is_empty() {
        return Err("Workspace Sync is not configured.".into());
    }
    let current = read_brief_with_sync(pool, key, scope).await?;
    let now = crate::database::now_rfc3339();

    match choice {
        "keep_local" => {
            sqlx::query(
                "UPDATE workspace_brief_sync
                 SET pending_push = 1, conflict_notes = NULL, conflict_version = NULL, updated_at = ?
                 WHERE workspace_scope = ? AND item_key = ?",
            )
            .bind(&now)
            .bind(scope)
            .bind(key)
            .execute(pool)
            .await
            .map_err(|e| e.to_string())?;
            read_brief_with_sync(pool, key, scope).await
        }
        "use_remote" => {
            let remote_notes = current
                .conflict_notes
                .ok_or("No remote brief conflict to apply.")?;
            let remote_version = current.conflict_version.unwrap_or(current.version);
            let next_local_version = (current.version + 1).max(remote_version);
            let sha = crate::workspace_sync::content_sha256(&remote_notes);
            sqlx::query(
                "UPDATE meeting_briefs
                 SET notes = ?, version = ?
                 WHERE workspace_scope = ? AND item_key = ?",
            )
            .bind(&remote_notes)
            .bind(next_local_version)
            .bind(scope)
            .bind(key)
            .execute(pool)
            .await
            .map_err(|e| e.to_string())?;
            sqlx::query(
                "UPDATE workspace_brief_sync
                 SET remote_version = ?, content_sha256 = ?, pending_push = 0, conflict_notes = NULL, conflict_version = NULL, updated_at = ?
                 WHERE workspace_scope = ? AND item_key = ?",
            )
            .bind(remote_version)
            .bind(&sha)
            .bind(&now)
            .bind(scope)
            .bind(key)
            .execute(pool)
            .await
            .map_err(|e| e.to_string())?;
            read_brief_with_sync(pool, key, scope).await
        }
        _ => Err("Choose 'keep_local' or 'use_remote'.".into()),
    }
}

#[tauri::command]
pub async fn meeting_brief(
    app: AppHandle,
    state: State<'_, AppState>,
    key: String,
) -> Result<Brief, String> {
    let pool = state.db_manager.pool();
    let epoch = crate::workspace_sync::workspace_epoch();
    let cfg = crate::workspace_sync::active_config(&app);
    if let Some(ws) = &cfg {
        let _ = crate::workspace_sync::pull_single_brief_if_missing(pool, ws, epoch, &key).await;
    }
    let effective_cfg = if crate::workspace_sync::workspace_epoch() == epoch {
        cfg
    } else {
        crate::workspace_sync::active_config(&app)
    };
    let scope = effective_cfg
        .as_ref()
        .map(|c| c.scope.as_str())
        .unwrap_or("");
    read_brief_with_sync(pool, &key, scope).await
}

#[tauri::command]
pub async fn save_meeting_brief(
    app: AppHandle,
    state: State<'_, AppState>,
    key: String,
    notes: String,
    version: i64,
) -> Result<Brief, String> {
    let pool = state.db_manager.pool();
    let cfg = crate::workspace_sync::active_config(&app);
    let scope = cfg.as_ref().map(|c| c.scope.as_str()).unwrap_or("");
    let saved = save_brief_in_scope(pool, scope, &key, &notes, version).await?;
    if !scope.is_empty() {
        crate::workspace_sync::spawn_push_briefs(app);
    }
    Ok(saved)
}

#[tauri::command]
pub async fn resolve_brief_conflict(
    app: AppHandle,
    state: State<'_, AppState>,
    key: String,
    choice: String,
) -> Result<Brief, String> {
    let cfg =
        crate::workspace_sync::active_config(&app).ok_or("Workspace Sync is not configured.")?;
    let pool = state.db_manager.pool();
    let resolved = resolve_brief_conflict_in_scope(pool, &cfg.scope, &key, &choice).await?;
    if choice == "keep_local" {
        crate::workspace_sync::spawn_push_briefs(app);
    }
    Ok(resolved)
}

#[cfg(any(windows, test))]
fn google_voice_url(number: &str, account: u64) -> Result<String, String> {
    let digits = number.strip_prefix('+').unwrap_or(number);
    if !(7..=15).contains(&digits.len()) || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return Err("Check the phone number.".into());
    }
    let prefix = if number.starts_with('+') || (digits.len() == 11 && digits.starts_with('1')) {
        "%2B"
    } else if digits.len() == 10 {
        "%2B1"
    } else {
        return Err("Use a phone number with its country code.".into());
    };
    Ok(format!(
        "https://voice.google.com/u/{account}/calls?a=nc,{prefix}{digits}"
    ))
}

#[tauri::command]
pub fn dial_phone(app: tauri::AppHandle, number: String) -> Result<(), String> {
    #[cfg(windows)]
    {
        use tauri_plugin_store::StoreExt;
        let account = app
            .store("recording_preferences.json")
            .map_err(|e| e.to_string())?
            .get("google_voice_account")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        let url = google_voice_url(&number, account)?;
        let chrome = [
            "LOCALAPPDATA",
            "ProgramW6432",
            "ProgramFiles",
            "ProgramFiles(x86)",
        ]
        .iter()
        .filter_map(std::env::var_os)
        .map(|root| std::path::PathBuf::from(root).join("Google/Chrome/Application/chrome.exe"))
        .find(|path| path.is_file())
        .ok_or("Install Google Chrome to open Google Voice.")?;
        let mut launch = std::process::Command::new(chrome);
        let app_id = "fnlilphdnnmgngfbdofeajhloeckmcnf";
        let installed = std::env::var_os("LOCALAPPDATA")
            .map(std::path::PathBuf::from)
            .map(|dir| {
                dir.join("Google/Chrome/User Data/Default/Web Applications")
                    .join(format!("_crx_{app_id}"))
                    .is_dir()
            })
            .unwrap_or(false);
        if installed {
            launch
                .arg("--profile-directory=Default")
                .arg(format!("--app-id={app_id}"))
                .arg(format!("--app-launch-url-for-shortcuts-menu-item={url}"));
        } else {
            launch.arg(url);
        }
        launch.spawn().map_err(|e| e.to_string())?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = (app, number);
        Err("Google Voice call tasks are available on Windows.".into())
    }
}

#[cfg(test)]
mod dial_tests {
    use super::google_voice_url;
    #[test]
    fn routes_to_the_selected_voice_account_with_a_country_code() {
        for n in ["2025550100", "12025550100", "+12025550100"] {
            assert_eq!(
                google_voice_url(n, 1).unwrap(),
                "https://voice.google.com/u/1/calls?a=nc,%2B12025550100"
            );
        }
        assert!(google_voice_url("+442079460000", 0)
            .unwrap()
            .ends_with("%2B442079460000"));
        for invalid in ["", "5550100", "+1&extra", "1+2025550100"] {
            assert!(google_voice_url(invalid, 0).is_err());
        }
    }
}

#[derive(Deserialize)]
pub struct CallContact {
    pub name: String,
    pub number: String,
}

#[tauri::command]
pub async fn set_call_outcome(
    state: State<'_, AppState>,
    meeting_id: String,
    outcome: String,
) -> Result<(), String> {
    if !matches!(
        outcome.as_str(),
        "automatic" | "conversation" | "voicemail_left" | "no_answer" | "undetermined"
    ) {
        return Err("Choose a listed outcome.".into());
    }
    let result = sqlx::query(
        "UPDATE call_destinations SET manual_outcome=NULLIF(?, 'automatic') WHERE meeting_id=?",
    )
    .bind(outcome)
    .bind(meeting_id)
    .execute(state.db_manager.pool())
    .await
    .map_err(|e| e.to_string())?;
    if result.rows_affected() != 1 {
        return Err("Call attempt unavailable".into());
    }
    Ok(())
}

#[derive(Serialize, sqlx::FromRow)]
pub struct CallAttempt {
    meeting_id: String,
    title: String,
    number: Option<String>,
    name: Option<String>,
    manual_outcome: Option<String>,
    reviewed: bool,
    editable: bool,
    created_at: Option<String>,
    outcomes: sqlx::types::Json<Vec<serde_json::Value>>,
}

#[tauri::command]
pub async fn call_attempts(
    state: State<'_, AppState>,
    key: String,
) -> Result<Vec<CallAttempt>, String> {
    attempts_for_key(state.db_manager.pool(), &key)
        .await
        .map_err(|e| e.to_string())
}

async fn attempts_for_key(
    pool: &sqlx::SqlitePool,
    key: &str,
) -> Result<Vec<CallAttempt>, sqlx::Error> {
    sqlx::query_as("SELECT m.id AS meeting_id,m.title,m.created_at,d.name,d.number,d.manual_outcome,d.meeting_id IS NOT NULL AS editable,
        COALESCE(r.revision LIKE 'end:%' OR r.attempts>=2,0) OR (m.status!='recording' AND COALESCE(m.final_status,'') NOT IN ('queued','uploading','transcribing') AND NOT EXISTS(SELECT 1 FROM transcripts t WHERE t.meeting_id=m.id)) AS reviewed,
        COALESCE(r.outcomes,'[]') AS outcomes FROM meetings m LEFT JOIN meeting_reviews r ON r.meeting_id=m.id
        LEFT JOIN call_destinations d ON d.meeting_id=m.id WHERE d.task_key=?1 OR (d.meeting_id IS NULL AND r.brief_key=?1)
        ORDER BY m.created_at DESC LIMIT 100")
        .bind(key).fetch_all(pool).await
}

#[cfg(test)]
mod attempt_tests {
    use super::*;
    #[tokio::test]
    async fn corrections_survive_review_and_remain_specific_to_one_attempt() {
        let pool = crate::database::test_pool().await;
        for id in ["frank", "jake", "legacy", "other"] {
            sqlx::query("INSERT INTO meetings(id,title,status) VALUES(?,?,'stopped')")
                .bind(id)
                .bind(id)
                .execute(&pool)
                .await
                .unwrap();
        }
        for id in ["frank", "jake"] {
            sqlx::query("INSERT INTO call_destinations(meeting_id,task_key,name,number) VALUES(?,'task:a',?,?)").bind(id).bind(id).bind(id).execute(&pool).await.unwrap();
        }
        sqlx::query(
            "UPDATE call_destinations SET manual_outcome='voicemail_left' WHERE meeting_id='frank'",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO meeting_reviews(meeting_id,revision,outcomes,brief_key) VALUES('frank','end:1','[]','task:a'),('legacy','end:2','[]','task:a')").execute(&pool).await.unwrap();
        sqlx::query("UPDATE meetings SET final_status='failed' WHERE id='jake'")
            .execute(&pool)
            .await
            .unwrap();
        let rows = attempts_for_key(&pool, "task:a").await.unwrap();
        assert_eq!(rows.len(), 3);
        assert_eq!(
            rows.iter()
                .find(|r| r.meeting_id == "frank")
                .unwrap()
                .manual_outcome
                .as_deref(),
            Some("voicemail_left")
        );
        let jake = rows.iter().find(|r| r.meeting_id == "jake").unwrap();
        assert!(jake.reviewed && jake.manual_outcome.is_none());
        assert!(
            !rows
                .iter()
                .find(|r| r.meeting_id == "legacy")
                .unwrap()
                .editable
        );
    }

    #[tokio::test]
    async fn p0_4_briefs_are_strictly_isolated_per_workspace_scope_and_disconnected_state() {
        let pool = crate::database::test_pool().await;
        let scope_a = "sha256:workspace-alpha";
        let scope_b = "sha256:workspace-beta";

        // Save disconnected local note at workspace_scope = ''.
        let local = save_brief_in_scope(&pool, "", "event:shared", "Private local prep", 0)
            .await
            .unwrap();
        assert_eq!(local.notes, "Private local prep");
        assert!(!local.pending_push);

        // Save Workspace A note under the exact same item_key.
        let ws_a = save_brief_in_scope(
            &pool,
            scope_a,
            "event:shared",
            "Workspace A confidential prep",
            0,
        )
        .await
        .unwrap();
        assert_eq!(ws_a.notes, "Workspace A confidential prep");
        assert!(ws_a.pending_push);

        // Workspace B MUST NOT see Workspace A's or disconnected notes.
        let ws_b_before = read_brief_with_sync(&pool, "event:shared", scope_b)
            .await
            .unwrap();
        assert_eq!(ws_b_before.notes, "");
        assert_eq!(ws_b_before.version, 0);
        assert!(!ws_b_before.pending_push);

        // Workspace B can save its own independent brief on the same item_key.
        let ws_b = save_brief_in_scope(&pool, scope_b, "event:shared", "Workspace B prep", 0)
            .await
            .unwrap();
        assert_eq!(ws_b.notes, "Workspace B prep");
        assert!(ws_b.pending_push);

        // Disconnected state sees ONLY disconnected local notes (never Workspace A or B).
        let disconnected = read_brief_with_sync(&pool, "event:shared", "")
            .await
            .unwrap();
        assert_eq!(disconnected.notes, "Private local prep");
        assert!(!disconnected.pending_push);

        // Workspace A still sees only Workspace A notes.
        let ws_a_read = read_brief_with_sync(&pool, "event:shared", scope_a)
            .await
            .unwrap();
        assert_eq!(ws_a_read.notes, "Workspace A confidential prep");
        assert!(ws_a_read.pending_push);
    }
}
