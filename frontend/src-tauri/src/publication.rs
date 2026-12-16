//! Durable delivery through the configured Workspace Sync upload queue (`/api/workspace/v1/uploads`).
//! Uploads original audio together with reviewed transcript markdown, speaker labels, and metadata.
use crate::{
    database::repositories::meeting::MeetingsRepository,
    state::AppState,
    workspace_sync::{self, auth_headers, build_reviewed_transcript_payload, WorkspaceConfig},
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::SqlitePool;
use std::{
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::Duration,
};
use tauri::{AppHandle, Manager};
use tauri_plugin_store::StoreExt;
use tokio::io::{AsyncReadExt, AsyncSeekExt};

const PART_SIZE: usize = 10 * 1024 * 1024;
static BUSY: AtomicBool = AtomicBool::new(false);
static ACTIVE_UPLOAD: Mutex<Option<String>> = Mutex::new(None);
struct Guard;
impl Drop for Guard {
    fn drop(&mut self) {
        BUSY.store(false, Ordering::SeqCst);
    }
}
struct ActiveUploadGuard;
impl ActiveUploadGuard {
    fn new(meeting_id: &str) -> Self {
        *ACTIVE_UPLOAD.lock().unwrap_or_else(|e| e.into_inner()) = Some(meeting_id.to_string());
        Self
    }
}
impl Drop for ActiveUploadGuard {
    fn drop(&mut self) {
        *ACTIVE_UPLOAD.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }
}
pub fn is_busy() -> bool {
    BUSY.load(Ordering::SeqCst)
}
fn is_uploading_meeting(meeting_id: &str) -> bool {
    ACTIVE_UPLOAD
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_deref()
        == Some(meeting_id)
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct Publication {
    pub meeting_id: String,
    #[serde(default)]
    pub workspace_scope: String,
    pub state: String,
    pub upload_id: Option<String>,
    pub bytes_sent: i64,
    pub total_bytes: i64,
    pub error: Option<String>,
}
#[derive(Debug, Serialize)]
pub struct Status {
    #[serde(flatten)]
    pub publication: Publication,
    pub url: Option<String>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Part {
    etag: String,
    part_number: u64,
}

/// Resolve the saved default publication preference from store entries.
/// Priority:
/// 1. `publish_to_workspace` (explicit boolean)
/// 2. `enabled` (historical checked-in key from pre-Workspace-Sync versions)
/// 3. Any legacy `publish_to_*` boolean key (an explicit `false` resolves to `false`, never defaulting to `true`)
/// 4. Default `true` when Workspace Sync is configured and no preference was saved.
fn resolve_publication_default_entries(entries: &[(String, Value)]) -> bool {
    if let Some(val) = entries
        .iter()
        .find(|(k, _)| k == "publish_to_workspace")
        .and_then(|(_, v)| v.as_bool())
    {
        return val;
    }
    if let Some(val) = entries
        .iter()
        .find(|(k, _)| k == "enabled")
        .and_then(|(_, v)| v.as_bool())
    {
        return val;
    }
    let legacy_bools: Vec<bool> = entries
        .iter()
        .filter(|(k, _)| k.starts_with("publish_to_"))
        .filter_map(|(_, v)| v.as_bool())
        .collect();
    if !legacy_bools.is_empty() {
        return legacy_bools.iter().all(|&b| b);
    }
    true
}

#[tauri::command]
pub fn publication_default(app: AppHandle) -> Result<bool, String> {
    if !workspace_sync::is_configured(&app) {
        return Ok(false);
    }
    let store = app
        .store("publication-settings.json")
        .map_err(|e| e.to_string())?;
    let entries: Vec<(String, Value)> = store.entries();
    Ok(resolve_publication_default_entries(&entries))
}

#[tauri::command]
pub fn publication_set_default(app: AppHandle, enabled: bool) -> Result<(), String> {
    let store = app
        .store("publication-settings.json")
        .map_err(|e| e.to_string())?;
    store.set("publish_to_workspace", enabled);
    store.set("enabled", enabled);
    store.save().map_err(|e| e.to_string())
}

/// Published and filed meetings already receive notes from the workspace portal.
pub async fn needs_local_notes(pool: &SqlitePool, meeting_id: &str) -> bool {
    sqlx::query_scalar::<_, i64>(
        "SELECT NOT EXISTS(SELECT 1 FROM meeting_publications WHERE meeting_id=? AND state NOT IN ('failed','held'))",
    )
    .bind(meeting_id)
    .fetch_one(pool)
    .await
    .unwrap_or(1)
        != 0
}

pub async fn enqueue(
    pool: &SqlitePool,
    meeting_id: &str,
    workspace_scope: &str,
) -> Result<(), String> {
    if workspace_scope.trim().is_empty() {
        return Err("Configure Workspace Sync in Settings before queueing publications.".into());
    }
    sqlx::query(
        "INSERT INTO meeting_publications (meeting_id, workspace_scope) VALUES (?, ?) ON CONFLICT(meeting_id) DO NOTHING",
    )
    .bind(meeting_id)
    .bind(workspace_scope)
    .execute(pool)
    .await
    .map_err(|e| e.to_string())?;
    Ok(())
}

fn status_from_publication(
    publication: Publication,
    workspace_url: Option<&str>,
    active_scope: Option<&str>,
) -> Option<Status> {
    let scope = active_scope.map(str::trim).filter(|s| !s.is_empty())?;
    if publication.workspace_scope != scope {
        return None;
    }
    let url = workspace_url.and_then(|site| {
        publication
            .upload_id
            .as_ref()
            .map(|id| format!("{site}/#meetings/{id}"))
    });
    Some(Status { url, publication })
}

#[tauri::command]
pub async fn publication_status(
    app: AppHandle,
    meeting_id: String,
) -> Result<Option<Status>, String> {
    let pool = app.state::<AppState>().db_manager.pool().clone();
    let settings = workspace_sync::load_workspace_settings(&app);
    Ok(get(&pool, &meeting_id).await?.and_then(|p| {
        status_from_publication(
            p,
            settings.workspace_url.as_deref(),
            settings.workspace_scope.as_deref(),
        )
    }))
}

async fn has_publishable_audio(meeting_id: &str, folder_path: Option<&str>) -> bool {
    let saving = match folder_path {
        Some(folder) => crate::audio::audio_save::is_pending(meeting_id, Path::new(folder)),
        None => crate::audio::audio_save::is_saving(meeting_id),
    };
    if saving {
        return true;
    }
    match folder_path {
        Some(folder) => tokio::fs::try_exists(Path::new(folder).join("audio.mp4"))
            .await
            .unwrap_or(false),
        None => false,
    }
}

async fn set_enabled(
    pool: &SqlitePool,
    meeting_id: &str,
    enabled: bool,
    workspace_url: Option<&str>,
    workspace_scope: Option<&str>,
) -> Result<Option<Status>, String> {
    if enabled {
        let scope = workspace_scope
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or("Configure Workspace Sync in Settings to publish recordings.")?;
        let meeting = MeetingsRepository::get(pool, meeting_id)
            .await
            .map_err(|e| e.to_string())?
            .ok_or("Meeting was removed.")?;
        if !matches!(
            meeting.status.as_str(),
            "recording" | "stopped" | "interrupted"
        ) {
            return Err("Imported audio files stay local.".into());
        }
        match get(pool, meeting_id).await? {
            Some(existing) => {
                if existing.workspace_scope != scope {
                    if existing.upload_id.is_some()
                        || !matches!(
                            existing.state.as_str(),
                            "queued" | "approved" | "failed" | "held"
                        )
                    {
                        return Err("Already uploaded to another workspace.".into());
                    }
                    let next_state = if meeting.status == "recording" {
                        "queued"
                    } else {
                        "approved"
                    };
                    sqlx::query(
                        "UPDATE meeting_publications SET workspace_scope=?, state=?, error=NULL, attempts=0, retry_at=0 WHERE meeting_id=? AND upload_id IS NULL",
                    )
                    .bind(scope)
                    .bind(next_state)
                    .bind(meeting_id)
                    .execute(pool)
                    .await
                    .map_err(|e| e.to_string())?;
                } else if matches!(existing.state.as_str(), "failed" | "held") {
                    retry_publication(pool, meeting_id, scope).await?;
                }
            }
            None => {
                if meeting.status != "recording"
                    && !has_publishable_audio(meeting_id, meeting.folder_path.as_deref()).await
                {
                    return Err(
                        "The saved audio is unavailable. Open the recording folder to check it."
                            .into(),
                    );
                }
                let initial_state = if meeting.status == "recording" {
                    "queued"
                } else {
                    "approved"
                };
                sqlx::query(
                    "INSERT INTO meeting_publications (meeting_id, workspace_scope, state) VALUES (?, ?, ?) ON CONFLICT(meeting_id) DO NOTHING",
                )
                .bind(meeting_id)
                .bind(scope)
                .bind(initial_state)
                .execute(pool)
                .await
                .map_err(|e| e.to_string())?;
            }
        }
        return Ok(get(pool, meeting_id)
            .await?
            .and_then(|p| status_from_publication(p, workspace_url, Some(scope))));
    }

    let Some(scope) = workspace_scope.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let Some(existing) = get(pool, meeting_id).await? else {
        return Ok(None);
    };
    if existing.workspace_scope != scope {
        // Never delete or fail on another workspace's or legacy publication row.
        return Ok(None);
    }
    if is_uploading_meeting(meeting_id) {
        return Err("Upload is already in progress.".into());
    }
    let result = sqlx::query(
        "DELETE FROM meeting_publications WHERE meeting_id=? AND workspace_scope=? AND workspace_scope != '' AND upload_id IS NULL AND state IN ('queued','approved','failed','held')",
    )
    .bind(meeting_id)
    .bind(scope)
    .execute(pool)
    .await
    .map_err(|e| e.to_string())?;
    if result.rows_affected() > 0 {
        return Ok(None);
    }
    match get(pool, meeting_id).await? {
        Some(row) if row.workspace_scope == scope => {
            Err("Already uploaded to the workspace portal.".into())
        }
        _ => Ok(None),
    }
}

#[tauri::command]
pub async fn publication_set_enabled(
    app: AppHandle,
    meeting_id: String,
    enabled: bool,
) -> Result<Option<Status>, String> {
    let ws_epoch = workspace_sync::workspace_epoch();
    let cfg = workspace_sync::active_config(&app);
    if enabled && cfg.is_none() {
        return Err("Configure Workspace Sync in Settings to publish recordings.".into());
    }
    let pool = app.state::<AppState>().db_manager.pool().clone();
    let ws_url = cfg.as_ref().map(|c| c.url.as_str());
    let ws_scope = cfg.as_ref().map(|c| c.scope.as_str());
    let next = set_enabled(&pool, &meeting_id, enabled, ws_url, ws_scope).await?;

    // Keep remote live recording heartbeat strictly synchronized with active recording destination.
    if let Ok(Some(meeting)) = MeetingsRepository::get(&pool, &meeting_id).await {
        if meeting.status == "recording" {
            if enabled {
                if let Some(ws_cfg) = cfg.clone() {
                    let context = meeting.folder_path.as_deref().and_then(|folder| {
                        crate::recording_context::RecordingContext::load(Path::new(folder))
                    });
                    let participants: Vec<Value> = context
                        .as_ref()
                        .and_then(|c| c.calendar_event.as_ref())
                        .map(|ev| {
                            ev.organizer
                                .iter()
                                .chain(&ev.invitees)
                                .map(|p| json!({ "name": p.name, "email": p.email }))
                                .collect()
                        })
                        .unwrap_or_default();
                    let mode = context
                        .as_ref()
                        .map(|c| match c.mode {
                            crate::recording_context::RecordingMode::InPerson => "in_person",
                            crate::recording_context::RecordingMode::Online => "online",
                            crate::recording_context::RecordingMode::Phone => "phone",
                        })
                        .unwrap_or("online")
                        .to_string();
                    workspace_sync::start_live_heartbeat_for_config(
                        &app,
                        ws_cfg,
                        ws_epoch,
                        workspace_sync::LiveHeartbeatInfo {
                            meeting_id: meeting.id.clone(),
                            title: meeting.title.clone(),
                            started_at: meeting
                                .created_at
                                .unwrap_or_else(crate::database::now_rfc3339),
                            brief_key: context.and_then(|c| c.brief_key),
                            mode,
                            participants,
                            paused: crate::audio::recording_commands::is_recording_paused(),
                        },
                    );
                }
            } else {
                workspace_sync::stop_live_heartbeat_and_clear().await;
            }
        }
    }

    if enabled
        && matches!(
            next.as_ref().map(|s| s.publication.state.as_str()),
            Some("queued" | "approved")
        )
    {
        let bg_pool = pool.clone();
        let bg_app = app.clone();
        tauri::async_runtime::spawn(async move {
            let _ = tick(&bg_app, &bg_pool).await;
        });
    }
    Ok(next)
}

#[tauri::command]
pub async fn publication_retry(app: AppHandle, meeting_id: String) -> Result<(), String> {
    let cfg = workspace_sync::active_config(&app)
        .ok_or("Configure Workspace Sync in Settings before retrying upload.")?;
    let pool = app.state::<AppState>().db_manager.pool().clone();
    retry_publication(&pool, &meeting_id, &cfg.scope).await?;
    let bg_pool = pool.clone();
    let bg_app = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = tick(&bg_app, &bg_pool).await;
    });
    Ok(())
}

async fn retry_publication(
    pool: &SqlitePool,
    meeting_id: &str,
    workspace_scope: &str,
) -> Result<(), String> {
    if workspace_scope.trim().is_empty() {
        return Err("Configure Workspace Sync in Settings before retrying upload.".into());
    }
    let result = sqlx::query(
        "UPDATE meeting_publications SET state=CASE WHEN state='held' THEN 'approved' ELSE 'queued' END, error=NULL, attempts=0, retry_at=0 WHERE meeting_id=? AND workspace_scope=? AND workspace_scope != '' AND state IN ('failed','held')",
    )
    .bind(meeting_id)
    .bind(workspace_scope)
    .execute(pool)
    .await
    .map_err(|e| e.to_string())?;
    if result.rows_affected() == 0 {
        if let Some(existing) = get(pool, meeting_id).await? {
            if existing.workspace_scope != workspace_scope {
                return Err("This recording belongs to a different workspace.".into());
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn publication_open(app: AppHandle, meeting_id: String) -> Result<(), String> {
    let cfg = workspace_sync::active_config(&app)
        .ok_or("Configure Workspace Sync in Settings to open published meetings.")?;
    let pool = app.state::<AppState>().db_manager.pool().clone();
    let publication = get(&pool, &meeting_id)
        .await?
        .ok_or("Meeting has a local recording.")?;
    if publication.workspace_scope != cfg.scope {
        return Err("This recording belongs to a different workspace.".into());
    }
    let url = match (publication.state.as_str(), publication.upload_id) {
        ("published" | "linked" | "partial", Some(id))
            if id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') =>
        {
            format!("{}/#meetings/{id}", cfg.url)
        }
        _ => format!("{}/#meetings", cfg.url),
    };
    #[cfg(windows)]
    {
        std::process::Command::new("explorer.exe")
            .arg(url)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(not(windows))]
    {
        let _ = url;
        Err("Open the workspace portal from the Windows app.".into())
    }
    #[cfg(windows)]
    Ok(())
}

async fn get(pool: &SqlitePool, id: &str) -> Result<Option<Publication>, String> {
    sqlx::query_as(
        "SELECT meeting_id,workspace_scope,state,upload_id,bytes_sent,total_bytes,error FROM meeting_publications WHERE meeting_id=?",
    )
    .bind(id)
    .fetch_optional(pool)
    .await
    .map_err(|e| e.to_string())
}

async fn state(pool: &SqlitePool, id: &str, value: &str) -> Result<(), String> {
    sqlx::query("UPDATE meeting_publications SET state=?, error=NULL WHERE meeting_id=?")
        .bind(value)
        .bind(id)
        .execute(pool)
        .await
        .map_err(|e| e.to_string())?;
    Ok(())
}

fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(180))
        .build()
        .map_err(|e| e.to_string())
}

async fn checked(request: reqwest::RequestBuilder) -> Result<Value, String> {
    let response = request.send().await.map_err(|_| {
        "Workspace connection interrupted. The saved recording is ready to retry.".to_string()
    })?;
    if !response.status().is_success() {
        return Err(format!(
            "Workspace returned HTTP {}. Upload will retry.",
            response.status().as_u16()
        ));
    }
    response
        .json()
        .await
        .map_err(|_| "Workspace returned an unreadable response.".into())
}

/// Abort an in-progress remote upload cleanly (`DELETE /api/workspace/v1/uploads/:id`).
pub async fn abort_remote_upload(cfg: &WorkspaceConfig, upload_id: &str) -> Result<(), String> {
    if !upload_id
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-')
    {
        return Err("Invalid upload identifier.".into());
    }
    let http = client()?;
    let resp = auth_headers(
        http.delete(format!("{}/api/workspace/v1/uploads/{upload_id}", cfg.url)),
        &cfg.token,
    )
    .send()
    .await
    .map_err(|_| "Workspace abort request failed.".to_string())?;
    if !resp.status().is_success() && resp.status() != reqwest::StatusCode::NOT_FOUND {
        return Err(format!(
            "Workspace upload DELETE returned HTTP {}.",
            resp.status().as_u16()
        ));
    }
    Ok(())
}

/// Hydrate the local editor from an already-published meeting (and pull any remote recording edits).
/// Local edits and concurrent generations own their row and always win the insert race.
pub async fn import_published_notes(
    app: &AppHandle,
    pool: &SqlitePool,
    meeting_id: &str,
) -> Result<(), String> {
    let expected_epoch = workspace_sync::workspace_epoch();
    let Some(cfg) = workspace_sync::active_config(app) else {
        return Ok(());
    };
    let _ = workspace_sync::pull_recording_from_workspace_for_epoch(
        pool,
        &cfg,
        meeting_id,
        expected_epoch,
    )
    .await;
    import_published_notes_with_config_for_epoch(pool, &cfg, meeting_id, expected_epoch).await
}

async fn import_published_notes_with_config_for_epoch(
    pool: &SqlitePool,
    cfg: &WorkspaceConfig,
    meeting_id: &str,
    expected_epoch: u64,
) -> Result<(), String> {
    if cfg.scope.trim().is_empty() || workspace_sync::workspace_epoch() != expected_epoch {
        return Ok(());
    }
    let upload: Option<String> = sqlx::query_scalar(
        "UPDATE meeting_publications SET notes_check_at=unixepoch()+120
         WHERE meeting_id=? AND workspace_scope=? AND workspace_scope != '' AND state IN ('published','linked') AND upload_id IS NOT NULL AND notes_check_at<=unixepoch()
         AND NOT EXISTS (SELECT 1 FROM summary_processes s WHERE s.meeting_id=meeting_publications.meeting_id
             AND (coalesce(json_extract(s.metadata,'$.publication_id'),'')!=upload_id OR lower(s.status)!='completed'))
         RETURNING upload_id",
    )
    .bind(meeting_id)
    .bind(&cfg.scope)
    .fetch_optional(pool)
    .await
    .map_err(|e| e.to_string())?;
    let Some(id) = upload else { return Ok(()) };
    if !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Err("Invalid publication reference".into());
    }
    let record = checked(auth_headers(
        client()?.get(format!("{}/api/workspace/v1/meetings/{id}", cfg.url)),
        &cfg.token,
    ))
    .await?;
    // Discard late HTTP readback if workspace disconnected, switched, or publication row changed while GET was in flight.
    if workspace_sync::workspace_epoch() != expected_epoch {
        return Ok(());
    }
    let still_owned: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM meeting_publications WHERE meeting_id=? AND workspace_scope=? AND workspace_scope != '' AND state IN ('published','linked') AND upload_id=?",
    )
    .bind(meeting_id)
    .bind(&cfg.scope)
    .bind(&id)
    .fetch_one(pool)
    .await
    .map_err(|e| e.to_string())?;
    if still_owned == 0 {
        return Ok(());
    }
    if record["id"].as_str() != Some(id.as_str()) {
        return Err("Workspace returned a different meeting".into());
    }
    let markdown = published_markdown(&record);
    if !markdown.is_empty() {
        let now = crate::database::now_rfc3339();
        sqlx::query(
            "INSERT INTO summary_processes(meeting_id,status,created_at,updated_at,result,metadata)
          VALUES (?,'completed',?,?,?,?) ON CONFLICT(meeting_id) DO UPDATE SET updated_at=excluded.updated_at,result=excluded.result,metadata=excluded.metadata WHERE json_extract(summary_processes.metadata,'$.publication_id')=json_extract(excluded.metadata,'$.publication_id') AND lower(summary_processes.status)='completed' AND summary_processes.result!=excluded.result",
        )
        .bind(meeting_id)
        .bind(&now)
        .bind(&now)
        .bind(json!({"markdown":markdown}).to_string())
        .bind(json!({"publication_id":id,"minutes_source":record["minutesSource"]}).to_string())
        .execute(pool)
        .await
        .map_err(|e| e.to_string())?;
    }
    sqlx::query(
        "UPDATE meeting_publications SET notes_check_at=unixepoch()+600 WHERE meeting_id=? AND workspace_scope=?",
    )
    .bind(meeting_id)
    .bind(&cfg.scope)
    .execute(pool)
    .await
    .map_err(|e| e.to_string())?;
    Ok(())
}

fn published_markdown(record: &Value) -> String {
    let mut sections = Vec::new();
    for topic in record["topics"].as_array().into_iter().flatten() {
        let mut lines = Vec::new();
        if let Some(title) = topic["title"].as_str() {
            lines.push(format!("## {title}"));
        }
        for paragraph in topic["paragraphs"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            lines.push(paragraph.to_owned());
        }
        for heading in topic["headings"].as_array().into_iter().flatten() {
            if let Some(title) = heading["title"].as_str() {
                lines.push(format!("### {title}"));
            }
            lines.extend(
                heading["paragraphs"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .map(str::to_owned),
            );
        }
        if !lines.is_empty() {
            sections.push(lines.join("\n\n"));
        }
    }
    let mut actions = Vec::new();
    for action in record["actions"].as_array().into_iter().flatten() {
        if let Some(task) = action["action"].as_str() {
            let mut fields = vec![task];
            fields.extend(
                ["owner", "timing"]
                    .iter()
                    .filter_map(|k| action[*k].as_str())
                    .filter(|s| !s.is_empty()),
            );
            actions.push(format!("- {}", fields.join(" · ")));
        }
    }
    if !actions.is_empty() {
        sections.push(format!("## Action items\n\n{}", actions.join("\n")));
    }
    sections.join("\n\n")
}

async fn remote_status(
    http: &reqwest::Client,
    cfg: &WorkspaceConfig,
    id: &str,
) -> Result<Option<&'static str>, String> {
    let response = auth_headers(
        http.get(format!("{}/api/workspace/v1/meetings/{id}", cfg.url)),
        &cfg.token,
    )
    .send()
    .await
    .map_err(|_| "Workspace status check failed.".to_string())?;
    if response.status().is_success() {
        let record: Value = response
            .json()
            .await
            .map_err(|_| "Workspace meeting response is unreadable.".to_string())?;
        if let Some(explicit) = record["status"].as_str() {
            match explicit {
                "published" => return Ok(Some("published")),
                "linked" => return Ok(Some("linked")),
                "partial" => return Ok(Some("partial")),
                "processing" | "pending" | "queued" => return Ok(Some("processing")),
                _ => {}
            }
        }
        if record["recordings"]
            .as_array()
            .is_some_and(|r| !r.is_empty())
            && record["transcript"].is_object()
            && record["minutesSource"]
                .as_str()
                .is_some_and(|s| s != "none")
        {
            return Ok(Some("published"));
        }
        return Ok(Some("processing"));
    }
    if response.status() != reqwest::StatusCode::NOT_FOUND {
        return Err(
            "Workspace status check failed. Upload identity is preserved for retry.".into(),
        );
    }
    let index_resp = auth_headers(
        http.get(format!("{}/api/workspace/v1/meetings", cfg.url)),
        &cfg.token,
    )
    .send()
    .await
    .map_err(|_| "Workspace status check failed.".to_string())?;
    if index_resp.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !index_resp.status().is_success() {
        return Err(
            "Workspace status check failed. Upload identity is preserved for retry.".into(),
        );
    }
    let index: Value = index_resp
        .json()
        .await
        .map_err(|_| "Workspace returned an unreadable response.".to_string())?;
    Ok(index["pending"]
        .as_array()
        .is_some_and(|items| items.iter().any(|x| x["id"] == id))
        .then_some("processing"))
}

fn needs_overrun_review(start: &str, scheduled_end: &str, seconds: f64) -> bool {
    let (Ok(start), Ok(end)) = (
        chrono::DateTime::parse_from_rfc3339(start),
        chrono::DateTime::parse_from_rfc3339(scheduled_end),
    ) else {
        return false;
    };
    seconds >= (end - start).num_seconds().max(0) as f64 + 900.0
}

fn format_local_meeting_time(created_at: &str) -> Result<(String, String, String), String> {
    let created = chrono::DateTime::parse_from_rfc3339(created_at)
        .map_err(|_| "Meeting date needs attention.".to_string())?;
    let local = created.with_timezone(&chrono::Local);
    Ok((
        local.format("%Y-%m-%d").to_string(),
        local.format("%I:%M %p").to_string(),
        local.offset().to_string(),
    ))
}

async fn upload(pool: &SqlitePool, row: &Publication, cfg: &WorkspaceConfig) -> Result<(), String> {
    let http = client()?;
    if let Some(id) = &row.upload_id {
        if let Some(status) = remote_status(&http, cfg, id).await? {
            return state(pool, &row.meeting_id, status).await;
        }
        if row.state == "processing" {
            return Err(
                "The workspace is processing this recording. Check its meetings page.".into(),
            );
        }
    }
    let meeting = MeetingsRepository::get(pool, &row.meeting_id)
        .await
        .map_err(|e| e.to_string())?
        .ok_or("Meeting was removed.")?;
    let folder = meeting
        .folder_path
        .as_ref()
        .ok_or("Recording folder is unavailable.")?;
    if row.state == "queued" && row.upload_id.is_none() {
        if let (Some(start), Some(seconds), Some(event)) = (
            meeting.created_at.as_deref(),
            meeting.duration_seconds,
            crate::recording_context::RecordingContext::load(Path::new(folder))
                .and_then(|ctx| ctx.calendar_event),
        ) {
            if needs_overrun_review(start, &event.end, seconds) {
                return state(pool, &row.meeting_id, "held").await;
            }
        }
    }
    let mut audio = tokio::fs::File::open(Path::new(folder).join("audio.mp4"))
        .await
        .map_err(|_| {
            "The saved audio is unavailable. Open the recording folder to check it.".to_string()
        })?;
    let size = audio.metadata().await.map_err(|e| e.to_string())?.len();
    if size == 0 || size > 4 * 1024 * 1024 * 1024 {
        return Err("Workspace uploads support recordings between 1 byte and 4 GiB.".into());
    }
    if row.upload_id.is_some() && row.total_bytes != size as i64 {
        return Err(
            "The recording size changed. Preserve the original audio before resuming this upload."
                .into(),
        );
    }

    let reviewed = build_reviewed_transcript_payload(pool, &row.meeting_id).await?;

    let id = if let Some(id) = &row.upload_id {
        id.clone()
    } else {
        let created_str = meeting
            .created_at
            .as_deref()
            .ok_or("Meeting date needs attention.")?;
        let (date, time, timezone_offset) = format_local_meeting_time(created_str)?;
        let init_body = json!({
            "workspace_label": cfg.label,
            "meeting_id": row.meeting_id,
            "title": meeting.title.chars().take(200).collect::<String>(),
            "date": date,
            "time": time,
            "recorded_at": created_str,
            "timezone_offset": timezone_offset,
            "duration_seconds": reviewed.duration_seconds,
            "brief_key": reviewed.brief_key,
            "participants": reviewed.participants,
            "notes": reviewed.notes,
            "transcript_markdown": reviewed.transcript_markdown,
            "speakers": reviewed.speakers,
            "filename": "audio.mp4",
            "contentType": "audio/mp4",
            "size": size,
        });
        let response = checked(
            auth_headers(
                http.post(format!("{}/api/workspace/v1/uploads", cfg.url)),
                &cfg.token,
            )
            .json(&init_body),
        )
        .await?;
        let id = response["id"]
            .as_str()
            .filter(|s| {
                !s.is_empty()
                    && s.len() <= 120
                    && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
            })
            .ok_or("Workspace returned an invalid upload identity.")?
            .to_string();
        if response["partSize"].as_u64() != Some(PART_SIZE as u64) {
            return Err(
                "Workspace upload protocol changed. Update Meetily before retrying.".into(),
            );
        }
        sqlx::query(
            "UPDATE meeting_publications SET upload_id=?,total_bytes=?,state='uploading' WHERE meeting_id=?",
        )
        .bind(&id)
        .bind(size as i64)
        .bind(&row.meeting_id)
        .execute(pool)
        .await
        .map_err(|e| e.to_string())?;
        id
    };
    state(pool, &row.meeting_id, "uploading").await?;
    let saved: String =
        sqlx::query_scalar("SELECT parts_json FROM meeting_publications WHERE meeting_id=?")
            .bind(&row.meeting_id)
            .fetch_one(pool)
            .await
            .map_err(|e| e.to_string())?;
    let mut parts: Vec<Part> = serde_json::from_str(&saved)
        .map_err(|_| "Upload checkpoint needs attention.".to_string())?;
    let mut sent = (parts.len() * PART_SIZE) as u64;
    if sent > size {
        sent = size;
    }
    audio
        .seek(std::io::SeekFrom::Start(sent))
        .await
        .map_err(|e| e.to_string())?;
    while sent < size {
        let mut bytes = vec![0; (size - sent).min(PART_SIZE as u64) as usize];
        audio.read_exact(&mut bytes).await.map_err(|_| {
            "Audio changed during upload. Retry from the saved original.".to_string()
        })?;
        let length = bytes.len() as u64;
        let number = parts.len() as u64 + 1;
        let response = auth_headers(
            http.put(format!(
                "{}/api/workspace/v1/uploads/{id}/parts/{number}",
                cfg.url
            )),
            &cfg.token,
        )
        .body(bytes)
        .send()
        .await
        .map_err(|_| "Upload connection interrupted. Saved parts will resume.".to_string())?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            sqlx::query(
                "UPDATE meeting_publications SET upload_id=NULL,parts_json='[]',bytes_sent=0,total_bytes=0 WHERE meeting_id=?",
            )
            .bind(&row.meeting_id)
            .execute(pool)
            .await
            .map_err(|e| e.to_string())?;
            return Err(
                "The upload session expired. A fresh upload will start automatically.".into(),
            );
        }
        if !response.status().is_success() {
            return Err(format!(
                "Workspace returned HTTP {}. Upload will retry.",
                response.status().as_u16()
            ));
        }
        let value = response
            .json::<Value>()
            .await
            .map_err(|_| "Workspace part receipt is unreadable.".to_string())?;
        let part: Part = serde_json::from_value(value)
            .map_err(|_| "Workspace part receipt is unreadable.".to_string())?;
        if part.part_number != number {
            return Err("Workspace returned an unexpected part receipt.".into());
        }
        parts.push(part);
        sent += length;
        sqlx::query("UPDATE meeting_publications SET parts_json=?,bytes_sent=? WHERE meeting_id=?")
            .bind(serde_json::to_string(&parts).map_err(|e| e.to_string())?)
            .bind(sent as i64)
            .bind(&row.meeting_id)
            .execute(pool)
            .await
            .map_err(|e| e.to_string())?;
    }

    // Re-read reviewed transcript & speaker labels right before completing so any
    // finalization or speaker renames that finished mid-upload are included atomically.
    let latest = build_reviewed_transcript_payload(pool, &row.meeting_id).await?;
    let complete_body = json!({
        "parts": parts,
        "meeting_id": row.meeting_id,
        "brief_key": latest.brief_key,
        "duration_seconds": latest.duration_seconds,
        "recorded_at": latest.recorded_at,
        "participants": latest.participants,
        "notes": latest.notes,
        "transcript_markdown": latest.transcript_markdown,
        "speakers": latest.speakers,
    });
    checked(
        auth_headers(
            http.post(format!(
                "{}/api/workspace/v1/uploads/{id}/complete",
                cfg.url
            )),
            &cfg.token,
        )
        .json(&complete_body),
    )
    .await?;
    state(pool, &row.meeting_id, "processing").await
}

/// Runs on startup and every 20 seconds when Workspace Sync is configured.
pub async fn tick(app: &AppHandle, pool: &SqlitePool) -> Result<(), String> {
    let Some(cfg) = workspace_sync::active_config(app) else {
        return Ok(());
    };
    tick_with_config(pool, &cfg).await
}

#[derive(sqlx::FromRow)]
struct Due {
    #[sqlx(flatten)]
    publication: Publication,
    folder_path: Option<String>,
}

fn audio_pending(due: &Due) -> bool {
    let meeting_id = &due.publication.meeting_id;
    match due.folder_path.as_deref() {
        Some(folder) => crate::audio::audio_save::is_pending(meeting_id, Path::new(folder)),
        None => crate::audio::audio_save::is_saving(meeting_id),
    }
}

pub async fn tick_with_config(pool: &SqlitePool, cfg: &WorkspaceConfig) -> Result<(), String> {
    if cfg.scope.trim().is_empty() {
        return Ok(());
    }
    if BUSY
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Ok(());
    }
    let _guard = Guard;
    let rows: Vec<Due> = sqlx::query_as(
        "SELECT p.meeting_id,p.workspace_scope,p.state,p.upload_id,p.bytes_sent,p.total_bytes,p.error,m.folder_path
         FROM meeting_publications p
         JOIN meetings m ON m.id=p.meeting_id
         WHERE m.status IN ('stopped','interrupted')
           AND p.workspace_scope = ?
           AND p.workspace_scope != ''
           AND p.state IN ('queued','approved','uploading','processing')
           AND p.retry_at <= ?
         ORDER BY (p.state='processing'),m.created_at
         LIMIT 10",
    )
    .bind(&cfg.scope)
    .bind(chrono::Utc::now().timestamp())
    .fetch_all(pool)
    .await
    .map_err(|e| e.to_string())?;
    for due in rows {
        if audio_pending(&due) {
            continue;
        }
        let _active = ActiveUploadGuard::new(&due.publication.meeting_id);
        let Some(row) = get(pool, &due.publication.meeting_id).await? else {
            continue;
        };
        if row.workspace_scope != cfg.scope
            || !matches!(
                row.state.as_str(),
                "queued" | "approved" | "uploading" | "processing"
            )
        {
            continue;
        }
        if let Err(error) = upload(pool, &row, cfg).await {
            let safe_error = workspace_sync::sanitize_error_message(&error, &cfg.token);
            sqlx::query(
                "UPDATE meeting_publications SET attempts=attempts+1, state=CASE WHEN state='processing' THEN 'processing' WHEN attempts>=4 THEN 'failed' WHEN state='approved' THEN 'approved' ELSE 'queued' END,error=?,retry_at=? WHERE meeting_id=? AND workspace_scope=?",
            )
            .bind(safe_error)
            .bind(chrono::Utc::now().timestamp() + 60)
            .bind(&row.meeting_id)
            .bind(&cfg.scope)
            .execute(pool)
            .await
            .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

pub fn start(app: &AppHandle) {
    let app_handle = app.clone();
    let pool = app.state::<AppState>().db_manager.pool().clone();
    tauri::async_runtime::spawn(async move {
        loop {
            let expected_epoch = workspace_sync::workspace_epoch();
            if let Some(cfg) = workspace_sync::active_config(&app_handle) {
                if let Err(error) = tick_with_config(&pool, &cfg).await {
                    log::warn!("Publication queue: {error}");
                }
                let due: Vec<String> = sqlx::query_scalar(
                    "SELECT p.meeting_id FROM meeting_publications p LEFT JOIN summary_processes s ON s.meeting_id=p.meeting_id WHERE p.workspace_scope = ? AND p.workspace_scope != '' AND p.state IN ('published','linked') AND p.notes_check_at<=unixepoch() AND (s.meeting_id IS NULL OR json_extract(s.metadata,'$.publication_id')=p.upload_id AND lower(s.status)='completed') ORDER BY p.notes_check_at LIMIT 2",
                )
                .bind(&cfg.scope)
                .fetch_all(&pool)
                .await
                .unwrap_or_default();
                for id in due {
                    if let Err(error) = import_published_notes_with_config_for_epoch(
                        &pool,
                        &cfg,
                        &id,
                        expected_epoch,
                    )
                    .await
                    {
                        log::warn!("Published minutes readback: {error}");
                    }
                }
            }
            tokio::time::sleep(Duration::from_secs(20)).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn holds_calendar_overruns_at_fifteen_minutes() {
        let start = "2026-11-25T11:30:00-07:00";
        let end = "2026-11-25T19:00:00Z";
        assert!(!needs_overrun_review(start, end, 2699.0));
        assert!(needs_overrun_review(start, end, 2700.0));
        assert!(needs_overrun_review(start, end, 10383.0));
    }

    use crate::database::repositories::meeting::NewMeeting;
    use std::sync::{Arc, Mutex};
    use tokio::net::TcpListener;

    #[test]
    fn minutes_and_action_owners_survive_readback() {
        let record = json!({"topics":[{"title":"Procurement","paragraphs":["Request a quote."]}],"actions":[{"owner":"Alex","action":"Send drawing","timing":"Monday"}]});
        assert_eq!(
            published_markdown(&record),
            "## Procurement\n\nRequest a quote.\n\n## Action items\n\n- Send drawing · Alex · Monday"
        );
        assert!(published_markdown(&json!({"topics":[],"actions":[]})).is_empty());
    }

    #[tokio::test]
    async fn consent_checkpoint_resume_and_lost_completion_preserve_one_upload() {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let pool = crate::database::test_pool().await;
        let dir = tempfile::tempdir().unwrap();
        let audio = vec![0x42u8; PART_SIZE + 5];
        tokio::fs::write(dir.path().join("audio.mp4"), &audio)
            .await
            .unwrap();
        MeetingsRepository::create(
            &pool,
            &NewMeeting {
                id: "meeting",
                title: "Test meeting",
                folder_path: dir.path().to_str().unwrap(),
                status: "stopped",
            },
        )
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO transcripts (id, meeting_id, source, speaker, transcript, audio_start_time, audio_end_time, duration, sequence)
             VALUES ('tx-1', 'meeting', 'final', 'Speaker 1', 'Confirmed deliverables.', 2.0, 4.0, 2.0, 0)",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO speaker_names (meeting_id, source, label, name, evidence, manual)
             VALUES ('meeting', 'final', 'Speaker 1', 'Alex Rivera', 'manual', 1)",
        )
        .execute(&pool)
        .await
        .unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let site = format!("http://{}", listener.local_addr().unwrap());
        let cfg = WorkspaceConfig {
            url: site.clone(),
            label: "Acme Portal".into(),
            token: "ws_test_token_123456".into(),
            scope: workspace_sync::compute_workspace_scope(&site, "ws_test_token_123456"),
        };

        let requests = Arc::new(Mutex::new(Vec::new()));
        let observed = requests.clone();
        let completed = Arc::new(AtomicBool::new(false));
        let published = Arc::new(AtomicBool::new(false));
        let is_published = published.clone();
        let server = tokio::spawn(async move {
            let mut second_attempts = 0;
            loop {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut header = vec![];
                while !header.ends_with(b"\r\n\r\n") {
                    header.push(socket.read_u8().await.unwrap());
                }
                let header = String::from_utf8(header).unwrap();
                let line = header.lines().next().unwrap().to_string();
                let header_low = header.to_lowercase();
                assert!(header_low.contains("authorization: bearer ws_test_token_123456"));
                assert!(header_low.contains("x-workspace-client: desktop"));
                assert!(!header_low.contains("\norigin:"));
                let length = header
                    .lines()
                    .find_map(|l| {
                        l.to_lowercase()
                            .strip_prefix("content-length: ")
                            .map(str::to_string)
                    })
                    .map(|n| n.parse::<usize>().unwrap())
                    .unwrap_or(0);
                let mut body = vec![0; length];
                socket.read_exact(&mut body).await.unwrap();
                observed.lock().unwrap().push(line.clone());
                let (code, response) = if line.starts_with("POST /api/workspace/v1/uploads ") {
                    let body: Value = serde_json::from_slice(&body).unwrap();
                    assert_eq!(body["size"], PART_SIZE + 5);
                    assert_eq!(body["title"], "Test meeting");
                    assert_eq!(body["meeting_id"], "meeting");
                    assert_eq!(
                        body["transcript_markdown"],
                        "00:00:02 Alex Rivera: Confirmed deliverables.\n"
                    );
                    assert_eq!(body["speakers"][0]["name"], "Alex Rivera");
                    assert!(body["timezone_offset"].as_str().is_some());
                    (200, json!({"id":"test-upload", "partSize":PART_SIZE}))
                } else if line.starts_with("PUT /api/workspace/v1/uploads/test-upload/parts/") {
                    let number = if line.contains("/parts/1 ") { 1 } else { 2 };
                    assert_eq!(body, vec![0x42; if number == 1 { PART_SIZE } else { 5 }]);
                    if number == 2 {
                        second_attempts += 1;
                    }
                    if number == 2 && second_attempts == 1 {
                        (500, json!({}))
                    } else {
                        (
                            200,
                            json!({"etag":format!("part-{number}"),"partNumber":number}),
                        )
                    }
                } else if line.starts_with("POST /api/workspace/v1/uploads/test-upload/complete ") {
                    let body: Value = serde_json::from_slice(&body).unwrap();
                    assert_eq!(body["parts"].as_array().unwrap().len(), 2);
                    assert_eq!(
                        body["transcript_markdown"],
                        "00:00:02 Alex Rivera: Confirmed deliverables.\n"
                    );
                    completed.store(true, Ordering::SeqCst);
                    (500, json!({})) // Server completed the upload; client lost the receipt.
                } else if line.starts_with("GET /api/workspace/v1/meetings/test-upload ") {
                    if is_published.load(Ordering::SeqCst) {
                        (
                            200,
                            json!({"transcript":{},"minutesSource":"generated","recordings":[{"label":"Audio"}]}),
                        )
                    } else {
                        (404, json!({}))
                    }
                } else if line.starts_with("GET /api/workspace/v1/meetings ") {
                    (
                        200,
                        json!({"pending": if completed.load(Ordering::SeqCst) { vec![json!({"id":"test-upload"})] } else { vec![] }}),
                    )
                } else {
                    panic!("Unexpected request: {line}");
                };
                use tokio::io::AsyncWriteExt;
                let body = response.to_string();
                socket.write_all(format!("HTTP/1.1 {code} Test\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await.unwrap();
            }
        });
        tick_with_config(&pool, &cfg).await.unwrap();
        assert!(requests.lock().unwrap().is_empty());
        enqueue(&pool, "meeting", &cfg.scope).await.unwrap();
        enqueue(&pool, "meeting", &cfg.scope).await.unwrap();
        sqlx::query("UPDATE meetings SET status='recording'")
            .execute(&pool)
            .await
            .unwrap();
        tick_with_config(&pool, &cfg).await.unwrap();
        assert!(requests.lock().unwrap().is_empty());
        sqlx::query("UPDATE meetings SET status='stopped'")
            .execute(&pool)
            .await
            .unwrap();
        let mut journal = crate::audio::journal::AudioJournal::create(dir.path(), 48000).unwrap();
        journal
            .add_chunk(crate::audio::AudioChunk {
                data: vec![0.1; 480],
                device_type: crate::audio::recording_state::DeviceType::Microphone,
                generation: 0,
                mic_policy: None,
            })
            .unwrap();
        journal.close().unwrap();
        tick_with_config(&pool, &cfg).await.unwrap();
        std::fs::remove_dir_all(dir.path().join(crate::audio::journal::CHECKPOINTS_DIR)).unwrap();
        crate::audio::audio_save::register("meeting");
        tick_with_config(&pool, &cfg).await.unwrap();
        assert!(requests.lock().unwrap().is_empty());
        let waiting: (i64, Option<String>, String) = sqlx::query_as(
            "SELECT attempts,error,state FROM meeting_publications WHERE meeting_id='meeting'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(waiting, (0, None, "queued".to_string()));
        crate::audio::audio_save::finish("meeting", Ok(dir.path().join("audio.mp4")));
        std::fs::write(dir.path().join("recording-context.json"), serde_json::to_vec(&json!({
            "mode":"online","calendar_event":{"id":"event","title":"Demo","start":"2026-11-25T18:30:00Z","end":"2026-11-25T19:00:00Z","online":true,"location":"Teams","organizer":null,"invitees":[]}
        })).unwrap()).unwrap();
        sqlx::query("UPDATE meetings SET created_at='2026-11-25T18:30:00Z',duration_seconds=10383 WHERE id='meeting'").execute(&pool).await.unwrap();
        tick_with_config(&pool, &cfg).await.unwrap();
        tick_with_config(&pool, &cfg).await.unwrap();
        assert_eq!(get(&pool, "meeting").await.unwrap().unwrap().state, "held");
        assert!(requests.lock().unwrap().is_empty());
        retry_publication(&pool, "meeting", &cfg.scope)
            .await
            .unwrap();

        tick_with_config(&pool, &cfg).await.unwrap();
        assert_eq!(
            get(&pool, "meeting").await.unwrap().unwrap().bytes_sent,
            PART_SIZE as i64
        );
        for _ in 0..2 {
            sqlx::query("UPDATE meeting_publications SET retry_at=0")
                .execute(&pool)
                .await
                .unwrap();
            tick_with_config(&pool, &cfg).await.unwrap();
        }
        assert_eq!(
            get(&pool, "meeting").await.unwrap().unwrap().state,
            "processing"
        );
        published.store(true, Ordering::SeqCst);
        tick_with_config(&pool, &cfg).await.unwrap();
        assert_eq!(
            get(&pool, "meeting").await.unwrap().unwrap().state,
            "published"
        );
        assert_eq!(
            tokio::fs::read(dir.path().join("audio.mp4")).await.unwrap(),
            audio
        );
        let requests = requests.lock().unwrap();
        assert_eq!(
            requests
                .iter()
                .filter(|r| r.starts_with("POST /api/workspace/v1/uploads "))
                .count(),
            1
        );
        assert_eq!(
            requests.iter().filter(|r| r.contains("/parts/1 ")).count(),
            1
        );
        assert_eq!(
            requests.iter().filter(|r| r.contains("/parts/2 ")).count(),
            2
        );
        assert_eq!(
            requests.iter().filter(|r| r.contains("/complete ")).count(),
            1
        );
        server.abort();
    }

    async fn seed_meeting(pool: &SqlitePool, id: &str, folder: &str, status: &str) {
        MeetingsRepository::create(
            pool,
            &NewMeeting {
                id,
                title: "Test meeting",
                folder_path: folder,
                status,
            },
        )
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn set_enabled_toggles_between_personal_and_portal_safely() {
        let pool = crate::database::test_pool().await;
        let dir = tempfile::tempdir().unwrap();
        let stopped_dir = dir.path().join("stopped");
        let missing_dir = dir.path().join("missing");
        let recording_dir = dir.path().join("recording");
        let imported_dir = dir.path().join("imported");
        tokio::fs::create_dir_all(&stopped_dir).await.unwrap();
        tokio::fs::create_dir_all(&missing_dir).await.unwrap();
        tokio::fs::create_dir_all(&recording_dir).await.unwrap();
        tokio::fs::create_dir_all(&imported_dir).await.unwrap();
        tokio::fs::write(stopped_dir.join("audio.mp4"), b"audio")
            .await
            .unwrap();
        tokio::fs::write(imported_dir.join("audio.mp4"), b"audio")
            .await
            .unwrap();

        seed_meeting(&pool, "m-stopped", stopped_dir.to_str().unwrap(), "stopped").await;
        seed_meeting(&pool, "m-missing", missing_dir.to_str().unwrap(), "stopped").await;
        seed_meeting(
            &pool,
            "m-recording",
            recording_dir.to_str().unwrap(),
            "recording",
        )
        .await;
        seed_meeting(
            &pool,
            "m-imported",
            imported_dir.to_str().unwrap(),
            "imported",
        )
        .await;

        let ws_url = Some("https://portal.example.test");
        let ws_scope = Some("sha256:workspace-a");

        let status = set_enabled(&pool, "m-stopped", true, ws_url, ws_scope)
            .await
            .unwrap()
            .expect("status after enabling stopped meeting");
        assert_eq!(status.publication.state, "approved");
        assert_eq!(status.publication.workspace_scope, "sha256:workspace-a");
        assert!(set_enabled(&pool, "m-stopped", false, ws_url, ws_scope)
            .await
            .unwrap()
            .is_none());
        assert!(get(&pool, "m-stopped").await.unwrap().is_none());

        let rec_status = set_enabled(&pool, "m-recording", true, ws_url, ws_scope)
            .await
            .unwrap()
            .expect("status after enabling active recording");
        assert_eq!(rec_status.publication.state, "queued");
        assert!(set_enabled(&pool, "m-recording", false, ws_url, ws_scope)
            .await
            .unwrap()
            .is_none());
        assert!(get(&pool, "m-recording").await.unwrap().is_none());

        let err = set_enabled(&pool, "m-missing", true, ws_url, ws_scope)
            .await
            .unwrap_err();
        assert_eq!(
            err,
            "The saved audio is unavailable. Open the recording folder to check it."
        );

        let err = set_enabled(&pool, "m-imported", true, ws_url, ws_scope)
            .await
            .unwrap_err();
        assert_eq!(err, "Imported audio files stay local.");

        set_enabled(&pool, "m-stopped", true, ws_url, ws_scope)
            .await
            .unwrap();
        state(&pool, "m-stopped", "held").await.unwrap();
        assert!(set_enabled(&pool, "m-stopped", false, ws_url, ws_scope)
            .await
            .unwrap()
            .is_none());

        set_enabled(&pool, "m-stopped", true, ws_url, ws_scope)
            .await
            .unwrap();
        state(&pool, "m-stopped", "held").await.unwrap();
        let retried = set_enabled(&pool, "m-stopped", true, ws_url, ws_scope)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(retried.publication.state, "approved");

        state(&pool, "m-stopped", "failed").await.unwrap();
        let retried_failed = set_enabled(&pool, "m-stopped", true, ws_url, ws_scope)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(retried_failed.publication.state, "queued");
        assert!(set_enabled(&pool, "m-stopped", false, ws_url, ws_scope)
            .await
            .unwrap()
            .is_none());

        for locked_state in ["uploading", "processing", "published"] {
            set_enabled(&pool, "m-stopped", true, ws_url, ws_scope)
                .await
                .unwrap();
            state(&pool, "m-stopped", locked_state).await.unwrap();
            let err = set_enabled(&pool, "m-stopped", false, ws_url, ws_scope)
                .await
                .unwrap_err();
            assert_eq!(err, "Already uploaded to the workspace portal.");
            assert_eq!(
                get(&pool, "m-stopped").await.unwrap().unwrap().state,
                locked_state
            );
            sqlx::query("DELETE FROM meeting_publications WHERE meeting_id='m-stopped'")
                .execute(&pool)
                .await
                .unwrap();
        }

        set_enabled(&pool, "m-stopped", true, ws_url, ws_scope)
            .await
            .unwrap();
        sqlx::query("UPDATE meeting_publications SET state='failed', upload_id='up-123' WHERE meeting_id='m-stopped'")
            .execute(&pool)
            .await
            .unwrap();
        let err = set_enabled(&pool, "m-stopped", false, ws_url, ws_scope)
            .await
            .unwrap_err();
        assert_eq!(err, "Already uploaded to the workspace portal.");
        assert!(get(&pool, "m-stopped").await.unwrap().is_some());
    }

    #[tokio::test]
    async fn p0_2_publication_worker_enforces_workspace_ownership_and_rejects_unconfigured_enqueue()
    {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let pool = crate::database::test_pool().await;
        let dir = tempfile::tempdir().unwrap();
        let dir_a = dir.path().join("ws-a");
        let dir_legacy = dir.path().join("legacy");
        tokio::fs::create_dir_all(&dir_a).await.unwrap();
        tokio::fs::create_dir_all(&dir_legacy).await.unwrap();
        tokio::fs::write(dir_a.join("audio.mp4"), b"audio-a")
            .await
            .unwrap();
        tokio::fs::write(dir_legacy.join("audio.mp4"), b"audio-legacy")
            .await
            .unwrap();

        seed_meeting(&pool, "m-ws-a", dir_a.to_str().unwrap(), "stopped").await;
        seed_meeting(&pool, "m-legacy", dir_legacy.to_str().unwrap(), "stopped").await;

        // Refuses to enqueue when workspace_scope is empty (Workspace Sync unconfigured).
        assert!(enqueue(&pool, "m-ws-a", "").await.is_err());
        assert!(enqueue(&pool, "m-ws-a", "   ").await.is_err());
        assert!(set_enabled(&pool, "m-ws-a", true, None, None)
            .await
            .is_err());

        // Legacy pre-migration row at workspace_scope = ''.
        sqlx::query("INSERT INTO meeting_publications (meeting_id, workspace_scope, state) VALUES ('m-legacy', '', 'queued')")
            .execute(&pool)
            .await
            .unwrap();

        // Workspace B mock server: MUST receive ZERO requests when Workspace A owns m-ws-a.
        let listener_b = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url_b = format!("http://{}", listener_b.local_addr().unwrap());
        let seen_b = Arc::new(Mutex::new(Vec::<String>::new()));
        let seen_b_clone = seen_b.clone();
        let server_b = tokio::spawn(async move {
            loop {
                let (mut socket, _) = listener_b.accept().await.unwrap();
                let mut buf = [0u8; 256];
                let n = socket.read(&mut buf).await.unwrap_or(0);
                seen_b_clone
                    .lock()
                    .unwrap()
                    .push(String::from_utf8_lossy(&buf[..n]).to_string());
                use tokio::io::AsyncWriteExt;
                let _ = socket
                    .write_all(
                        b"HTTP/1.1 500 Err\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
                    )
                    .await;
            }
        });

        let cfg_a = WorkspaceConfig {
            url: "http://127.0.0.1:1".into(),
            label: "Workspace A".into(),
            token: "ws_token_alpha_123456".into(),
            scope: workspace_sync::compute_workspace_scope(
                "https://ws-a.example",
                "ws_token_alpha_123456",
            ),
        };
        let cfg_b = WorkspaceConfig {
            url: url_b.clone(),
            label: "Workspace B".into(),
            token: "ws_token_beta_123456".into(),
            scope: workspace_sync::compute_workspace_scope(&url_b, "ws_token_beta_123456"),
        };

        enqueue(&pool, "m-ws-a", &cfg_a.scope).await.unwrap();
        assert_eq!(
            get(&pool, "m-ws-a").await.unwrap().unwrap().workspace_scope,
            cfg_a.scope
        );

        // Workspace B worker MUST NOT pick up Workspace A's queued audio or legacy '' rows!
        tick_with_config(&pool, &cfg_b).await.unwrap();
        assert!(
            seen_b.lock().unwrap().is_empty(),
            "Workspace B must never upload Workspace A or legacy publications"
        );
        assert_eq!(get(&pool, "m-ws-a").await.unwrap().unwrap().state, "queued");
        assert_eq!(
            get(&pool, "m-legacy").await.unwrap().unwrap().state,
            "queued"
        );

        // Workspace B also cannot retry a held/failed row owned by Workspace A.
        state(&pool, "m-ws-a", "failed").await.unwrap();
        assert!(retry_publication(&pool, "m-ws-a", &cfg_b.scope)
            .await
            .is_err());

        // status_from_publication MUST hide foreign and legacy rows completely (returning None).
        sqlx::query(
            "UPDATE meeting_publications SET state='published', upload_id='up-a1' WHERE meeting_id='m-ws-a'",
        )
        .execute(&pool)
        .await
        .unwrap();
        let pub_a = get(&pool, "m-ws-a").await.unwrap().unwrap();
        let pub_legacy = get(&pool, "m-legacy").await.unwrap().unwrap();
        assert!(
            status_from_publication(pub_a.clone(), Some(&cfg_b.url), Some(&cfg_b.scope)).is_none(),
            "foreign workspace MUST NOT observe Workspace A publication metadata"
        );
        assert!(
            status_from_publication(pub_a.clone(), None, None).is_none(),
            "disconnected workspace MUST NOT observe Workspace A publication metadata"
        );
        assert!(
            status_from_publication(pub_legacy, Some(&cfg_b.url), Some(&cfg_b.scope)).is_none(),
            "legacy empty-scope row MUST NOT appear under an active workspace"
        );
        assert_eq!(
            status_from_publication(pub_a, Some("https://ws-a.example"), Some(&cfg_a.scope))
                .and_then(|s| s.url)
                .as_deref(),
            Some("https://ws-a.example/#meetings/up-a1")
        );

        // set_enabled(..., false) from Workspace B or disconnected MUST NOT delete or error on
        // Workspace A's rows or legacy empty-scope rows.
        assert!(set_enabled(
            &pool,
            "m-legacy",
            false,
            Some(&cfg_b.url),
            Some(&cfg_b.scope)
        )
        .await
        .unwrap()
        .is_none());
        assert!(
            get(&pool, "m-legacy").await.unwrap().is_some(),
            "Workspace B disable MUST preserve legacy row"
        );
        assert!(
            set_enabled(&pool, "m-ws-a", false, Some(&cfg_b.url), Some(&cfg_b.scope))
                .await
                .unwrap()
                .is_none(),
            "Workspace B disable on Workspace A published row MUST return Ok(None), not error"
        );
        assert!(set_enabled(&pool, "m-legacy", false, None, None)
            .await
            .unwrap()
            .is_none());
        assert!(
            get(&pool, "m-legacy").await.unwrap().is_some(),
            "disconnected disable MUST preserve legacy row"
        );

        server_b.abort();
    }

    #[tokio::test]
    async fn p1_6_import_published_notes_discards_late_response_after_workspace_epoch_bump() {
        let _epoch_write = workspace_sync::GLOBAL_EPOCH_TEST_GUARD.write().await;
        let _ = rustls::crypto::ring::default_provider().install_default();
        let pool = crate::database::test_pool().await;
        let dir = tempfile::tempdir().unwrap();
        seed_meeting(
            &pool,
            "m-stale-notes",
            dir.path().to_str().unwrap(),
            "stopped",
        )
        .await;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}", listener.local_addr().unwrap());
        let cfg = WorkspaceConfig {
            url: base_url.clone(),
            label: "Workspace A".into(),
            token: "ws_token_notes_epoch_123".into(),
            scope: workspace_sync::compute_workspace_scope(&base_url, "ws_token_notes_epoch_123"),
        };

        sqlx::query(
            "INSERT INTO meeting_publications (meeting_id, workspace_scope, state, upload_id, notes_check_at)
             VALUES ('m-stale-notes', ?, 'published', 'up-stale-1', 0)",
        )
        .bind(&cfg.scope)
        .execute(&pool)
        .await
        .unwrap();

        let (entered_tx, mut entered_rx) = tokio::sync::mpsc::channel::<()>(2);
        let gate = Arc::new(tokio::sync::Notify::new());
        let gate_srv = gate.clone();
        let server = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let entered_tx = entered_tx.clone();
                let gate_srv = gate_srv.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 1024];
                    let _ = socket.read(&mut buf).await;
                    let _ = entered_tx.send(()).await;
                    gate_srv.notified().await;
                    let body = json!({
                        "id": "up-stale-1",
                        "minutesSource": "workspace",
                        "topics": [{"title": "Confidential", "paragraphs": ["Workspace A notes"]}]
                    })
                    .to_string();
                    use tokio::io::AsyncWriteExt;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = socket.write_all(resp.as_bytes()).await;
                });
            }
        });

        let start_epoch = workspace_sync::workspace_epoch();
        let p = pool.clone();
        let c = cfg.clone();
        let handle = tokio::spawn(async move {
            import_published_notes_with_config_for_epoch(&p, &c, "m-stale-notes", start_epoch).await
        });
        tokio::time::timeout(Duration::from_secs(2), entered_rx.recv())
            .await
            .expect("notes GET reached server");

        // Disconnect / switch happens while GET /api/workspace/v1/meetings/{id} is in flight.
        let _ = workspace_sync::bump_workspace_epoch();
        gate.notify_waiters();
        handle.await.unwrap().unwrap();

        let imported: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM summary_processes WHERE meeting_id = 'm-stale-notes'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(
            imported, 0,
            "late published notes response after epoch bump MUST NOT mutate summary_processes"
        );

        server.abort();
    }

    #[test]
    fn p2_2_publication_default_preserves_false_for_enabled_and_legacy_keys() {
        // Explicit `enabled: false` (checked-in predecessor) stays false.
        assert!(!resolve_publication_default_entries(&[(
            "enabled".into(),
            json!(false)
        )]));
        assert!(resolve_publication_default_entries(&[(
            "enabled".into(),
            json!(true)
        )]));
        // Null `publish_to_workspace` must NOT shadow `enabled: false` into default `true`.
        assert!(!resolve_publication_default_entries(&[
            ("publish_to_workspace".into(), Value::Null),
            ("enabled".into(), json!(false)),
        ]));
        // Explicit `false` on a legacy `publish_to_*` key resolves to `false`, never defaulting to `true`.
        assert!(!resolve_publication_default_entries(&[(
            "publish_to_legacy".into(),
            json!(false)
        )]));
        assert!(resolve_publication_default_entries(&[(
            "publish_to_legacy".into(),
            json!(true)
        )]));
        // Explicit `publish_to_workspace` takes precedence when boolean.
        assert!(!resolve_publication_default_entries(&[
            ("publish_to_workspace".into(), json!(false)),
            ("enabled".into(), json!(true)),
        ]));
        // Empty store defaults to `true` when Workspace Sync is configured.
        assert!(resolve_publication_default_entries(&[]));
    }
}
