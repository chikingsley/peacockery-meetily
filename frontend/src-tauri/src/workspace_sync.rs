//! Optional generic Workspace Sync client (`/api/workspace/v1/*`).
//!
//! Completely disabled by default. When configured with a workspace URL and
//! bearer token (stored in OS Credential Manager / keyring with DPAPI fallback,
//! never in SQLite or localStorage), coordinates:
//! - Agenda & durable SQLite call actions (`GET /agenda`, `POST /call-actions`)
//! - Two-way meeting briefs with optimistic CAS (`GET /briefs`, `PUT /briefs/:key`)
//! - Workspace contacts lookup (`GET /contacts`)
//! - Recording metadata/summary/speaker sync (`PUT /recordings/:id`, `GET /recordings/:id`)
//! - Live recording heartbeat (`PUT /live` while publishing, `DELETE /live` on stop/discard)

use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use keyring::Entry;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::SqlitePool;
use tauri::{AppHandle, Manager};
use tauri_plugin_store::StoreExt;
use tokio_util::sync::CancellationToken;

use crate::database::repositories::meeting::MeetingsRepository;
use crate::recording_context::{CalendarSnapshot, CallTask, RecordingContext};
use crate::state::AppState;

pub const DEFAULT_WORKSPACE_LABEL: &str = "Workspace Portal";
pub const DEFAULT_OUTLOOK_SIGN_IN_URL: &str = "https://outlook.office.com/calendar/";

const STORE_FILE: &str = "workspace-settings.json";
const STORE_KEY: &str = "workspace";
const TOKEN_TARGET: &str = "studio.peacockery.meetily/workspace-sync-token";
const TOKEN_SERVICE: &str = "studio.peacockery.meetily";
const TOKEN_USER: &str = "workspace-sync-token";
const TOKEN_FALLBACK_FILE: &str = "workspace-token.bin";
#[cfg(windows)]
const TOKEN_DPAPI_ENTROPY: &[u8] = b"studio.peacockery.meetily/workspace-sync-token/v1";
const AGENDA_CACHE_FILE: &str = "workspace-agenda-cache.json";
const CLIENT_HEADER_VALUE: &str = "desktop";
const CONTACTS_CACHE_TTL: Duration = Duration::from_secs(15 * 60);
const AGENDA_CACHE_TTL: Duration = Duration::from_secs(5 * 60);
const LIVE_HEARTBEAT_INTERVAL: Duration = Duration::from_secs(25);
const LIVE_DELETE_RETRY_ATTEMPTS: usize = 3;
const LIVE_DELETE_RETRY_BACKOFF: Duration = Duration::from_millis(150);
const BACKGROUND_SYNC_INTERVAL: Duration = Duration::from_secs(60);

static WORKSPACE_EPOCH: AtomicU64 = AtomicU64::new(1);
static CALL_ACTION_FLUSH_LOCK: LazyLock<tokio::sync::Mutex<()>> =
    LazyLock::new(|| tokio::sync::Mutex::new(()));

#[derive(Clone)]
pub struct WorkspaceConfig {
    pub url: String,
    pub label: String,
    pub token: String,
    pub scope: String,
}

impl std::fmt::Debug for WorkspaceConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WorkspaceConfig")
            .field("url", &self.url)
            .field("label", &self.label)
            .field("token", &mask_workspace_token(&self.token))
            .field("scope", &self.scope)
            .finish()
    }
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
struct WorkspaceSettingsStored {
    #[serde(default)]
    workspace_url: Option<String>,
    #[serde(default)]
    workspace_label: Option<String>,
    #[serde(default)]
    outlook_sign_in_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct WorkspaceSettings {
    pub workspace_url: Option<String>,
    pub workspace_label: Option<String>,
    pub outlook_sign_in_url: Option<String>,
    pub configured: bool,
    pub has_workspace_token: bool,
    pub token_masked: Option<String>,
    pub workspace_scope: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SaveWorkspaceSettingsInput {
    pub workspace_url: Option<String>,
    pub workspace_label: Option<String>,
    pub outlook_sign_in_url: Option<String>,
    /// Optional token update: `None` keeps existing token, `Some("")` clears it.
    pub workspace_token: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceConnectionTestResult {
    pub ok: bool,
    pub workspace_name: Option<String>,
    pub features: Vec<String>,
    pub server_time: Option<String>,
    pub latency_ms: u64,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct WorkspaceSyncSummary {
    pub ok: bool,
    pub agenda_events: usize,
    pub agenda_calls: usize,
    pub briefs_pushed: usize,
    pub briefs_pulled: usize,
    pub brief_conflicts: usize,
    pub call_actions_flushed: usize,
    pub contacts_count: usize,
    pub recordings_synced: usize,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceContact {
    /// Exact case-sensitive identifier from the workspace API.
    pub id: String,
    pub display_name: String,
    pub email: Option<String>,
    pub company: Option<String>,
    pub phone: Option<String>,
    pub role: Option<String>,
    pub source: Option<String>,
    /// Stable reference (`workspace:<id>`) preserving exact case sensitivity.
    pub contact_ref: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceContactsSearchResult {
    pub contacts: Vec<WorkspaceContact>,
    pub total: usize,
    pub updated_at: Option<String>,
    pub truncated: bool,
}

struct CachedAgenda {
    epoch: u64,
    scope: String,
    fetched_at: Instant,
    snapshot: CalendarSnapshot,
}

#[derive(Serialize, Deserialize)]
struct DiskAgendaCache {
    workspace_scope: String,
    snapshot: CalendarSnapshot,
}

struct CachedContacts {
    epoch: u64,
    scope: String,
    fetched_at: Instant,
    contacts: Vec<WorkspaceContact>,
    total: usize,
    updated_at: Option<String>,
}

#[derive(Debug, Clone)]
pub struct LiveHeartbeatInfo {
    pub meeting_id: String,
    pub title: String,
    pub started_at: String,
    pub brief_key: Option<String>,
    pub mode: String,
    pub participants: Vec<Value>,
    pub paused: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct LiveTurnPayload {
    pub seq: i64,
    pub speaker: String,
    pub text: String,
    pub source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_start_time: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_end_time: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timestamp: Option<String>,
}

struct LiveSession {
    generation: u64,
    epoch: u64,
    cfg: WorkspaceConfig,
    info: LiveHeartbeatInfo,
    seq: u64,
    cancel: CancellationToken,
    pool: Option<SqlitePool>,
    retry_backoff: Duration,
    epoch_reader: Arc<dyn Fn() -> u64 + Send + Sync>,
}

/// Coordinates a single active live heartbeat session with strict session-bound
/// credentials/epoch, serialized `PUT`/`DELETE` ordering, and retried cleanup.
pub struct LiveHeartbeatController {
    active: Arc<Mutex<Option<LiveSession>>>,
    io_lock: Arc<tokio::sync::Mutex<()>>,
    generation: Arc<AtomicU64>,
}

impl Default for LiveHeartbeatController {
    fn default() -> Self {
        Self::new()
    }
}

impl LiveHeartbeatController {
    pub fn new() -> Self {
        Self {
            active: Arc::new(Mutex::new(None)),
            io_lock: Arc::new(tokio::sync::Mutex::new(())),
            generation: Arc::new(AtomicU64::new(0)),
        }
    }
}

static AGENDA_CACHE: LazyLock<Mutex<Option<CachedAgenda>>> = LazyLock::new(|| Mutex::new(None));
static CONTACTS_CACHE: LazyLock<Mutex<Option<CachedContacts>>> = LazyLock::new(|| Mutex::new(None));
static LIVE_CONTROLLER: LazyLock<LiveHeartbeatController> =
    LazyLock::new(LiveHeartbeatController::new);

#[cfg(test)]
pub(crate) static GLOBAL_EPOCH_TEST_GUARD: LazyLock<tokio::sync::RwLock<()>> =
    LazyLock::new(|| tokio::sync::RwLock::new(()));

pub fn workspace_epoch() -> u64 {
    WORKSPACE_EPOCH.load(Ordering::SeqCst)
}

pub fn clear_memory_caches() {
    *AGENDA_CACHE.lock().unwrap_or_else(|p| p.into_inner()) = None;
    *CONTACTS_CACHE.lock().unwrap_or_else(|p| p.into_inner()) = None;
}

pub fn bump_workspace_epoch() -> u64 {
    let next = WORKSPACE_EPOCH.fetch_add(1, Ordering::SeqCst) + 1;
    clear_memory_caches();
    next
}

pub fn mask_workspace_token(token: &str) -> String {
    let trimmed = token.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= 10 {
        return "...".to_string();
    }
    let head: String = chars[..4].iter().collect();
    let tail: String = chars[chars.len() - 4..].iter().collect();
    format!("{head}...{tail}")
}

pub fn compute_workspace_scope(raw_or_normalized_url: &str, token: &str) -> String {
    let canonical_url = normalize_workspace_url(raw_or_normalized_url)
        .ok()
        .flatten()
        .unwrap_or_else(|| raw_or_normalized_url.trim().to_string());
    let mut hasher = Sha256::new();
    hasher.update(b"meetily-workspace-scope-v1\0");
    hasher.update(canonical_url.as_bytes());
    hasher.update(b"\0");
    hasher.update(token.trim().as_bytes());
    let digest = hasher.finalize();
    let mut out = String::with_capacity(7 + 64);
    out.push_str("sha256:");
    for byte in digest {
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

pub fn content_sha256(text: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(text.as_bytes());
    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    for byte in digest {
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

/// Validate a Workspace URL: requires `https://`, allowing `http://` only for loopback hosts.
/// Lowercases ONLY scheme and host while preserving exact case-sensitive paths (stripping trailing `/`).
pub fn normalize_workspace_url(raw: &str) -> Result<Option<String>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let parsed = url::Url::parse(trimmed).map_err(|_| "Workspace URL is not a valid URL.")?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Workspace URL must not contain embedded credentials.".into());
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err("Workspace URL must not include a query string or fragment.".into());
    }
    let scheme = parsed.scheme().to_ascii_lowercase();
    let host = parsed
        .host_str()
        .ok_or("Workspace URL requires a host name.")?
        .to_ascii_lowercase();
    match scheme.as_str() {
        "https" => {}
        "http" if matches!(host.as_str(), "127.0.0.1" | "localhost" | "::1" | "[::1]") => {}
        "http" => {
            return Err(
                "Workspace URL must use https:// (http:// is allowed only for localhost / 127.0.0.1)."
                    .into(),
            );
        }
        _ => return Err("Workspace URL must use https://.".into()),
    }
    let port_suffix = parsed.port().map(|p| format!(":{p}")).unwrap_or_default();
    let path = parsed.path().trim_end_matches('/');
    Ok(Some(format!("{scheme}://{host}{port_suffix}{path}")))
}

fn bearer_secret_re() -> &'static Regex {
    static RE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r#"(?i)\b(?:bearer|basic)\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s"',;}\])]+)"#,
        )
        .expect("valid bearer regex")
    });
    &RE
}

fn auth_kv_secret_re() -> &'static Regex {
    static RE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r#"(?i)(?:["']|\b)([a-z0-9_-]*(?:auth(?:orization)?|bearer|api[_-]?key|token|secret|pass(?:word|wd)?|cookie|credential|private[_-]?key))["']?\s*[:=]\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s"',;}\])]+)"#,
        )
        .expect("valid auth kv regex")
    });
    &RE
}

fn jwt_secret_re() -> &'static Regex {
    static RE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_=-]*"#)
            .expect("valid jwt regex")
    });
    &RE
}

fn contains_credential_leak(text: &str, secret_token: &str) -> bool {
    let trimmed_token = secret_token.trim();
    if !trimmed_token.is_empty()
        && (text.contains(trimmed_token)
            || text
                .to_ascii_lowercase()
                .contains(&trimmed_token.to_ascii_lowercase()))
    {
        return true;
    }
    bearer_secret_re().is_match(text)
        || auth_kv_secret_re().is_match(text)
        || jwt_secret_re().is_match(text)
}

fn truncate_clean(text: &str, max_chars: usize) -> String {
    let collapsed = text
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if collapsed.chars().count() <= max_chars {
        collapsed
    } else if max_chars <= 3 {
        collapsed.chars().take(max_chars).collect()
    } else {
        let head: String = collapsed.chars().take(max_chars - 3).collect();
        format!("{head}...")
    }
}

/// Sanitize any persisted HTTP error body so Bearer tokens, auth headers, and raw echoed
/// server payloads are NEVER written to SQLite. Output is bounded to <= 200 characters.
pub fn sanitize_http_error(status: u16, raw_body: &str, secret_token: &str) -> String {
    let fallback = format!("HTTP {status}: request rejected");
    let trimmed = raw_body.trim();
    if trimmed.is_empty() || contains_credential_leak(trimmed, secret_token) {
        return fallback;
    }
    // Never fall back to raw JSON or HTML payloads if `message`/`error` string fields are absent.
    let extracted = match serde_json::from_str::<Value>(trimmed) {
        Ok(v) => v["message"]
            .as_str()
            .or_else(|| v["error"].as_str())
            .map(str::to_string)
            .unwrap_or_default(),
        Err(_) => {
            if trimmed.starts_with('<') || trimmed.starts_with('{') || trimmed.starts_with('[') {
                String::new()
            } else {
                trimmed.to_string()
            }
        }
    };
    if extracted.trim().is_empty() || contains_credential_leak(&extracted, secret_token) {
        return fallback;
    }
    let clean = truncate_clean(&extracted, 180);
    if clean.is_empty() {
        return fallback;
    }
    let prefix = format!("HTTP {status}: ");
    if clean.starts_with(&prefix) {
        truncate_clean(&clean, 200)
    } else {
        truncate_clean(&format!("{prefix}{clean}"), 200)
    }
}

/// Redact any credential material from arbitrary error strings before persisting to SQLite.
pub fn sanitize_error_message(raw: &str, secret_token: &str) -> String {
    let mut out = raw.to_string();
    let trimmed_token = secret_token.trim();
    if !trimmed_token.is_empty() {
        if let Ok(re) = regex::RegexBuilder::new(&regex::escape(trimmed_token))
            .case_insensitive(true)
            .build()
        {
            out = re.replace_all(&out, "[redacted]").into_owned();
        } else {
            out = out.replace(trimmed_token, "[redacted]");
        }
    }
    out = bearer_secret_re()
        .replace_all(&out, "Bearer [redacted]")
        .into_owned();
    out = auth_kv_secret_re()
        .replace_all(&out, "$1: [redacted]")
        .into_owned();
    out = jwt_secret_re().replace_all(&out, "[redacted]").into_owned();
    truncate_clean(&out, 200)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ResolvedTokenAction {
    UseNew(String),
    KeepExisting(String),
    Clear,
    Unconfigured,
}

/// Resolve which Bearer token may be used when saving Workspace Sync settings.
/// NEVER reuses an existing saved token when the normalized workspace URL changed.
pub fn resolve_token_for_save(
    requested_url: Option<&str>,
    existing_saved_url: Option<&str>,
    provided_token: Option<&str>,
    existing_saved_token: Option<&str>,
) -> Result<ResolvedTokenAction, String> {
    let req_url = requested_url
        .map(normalize_workspace_url)
        .transpose()?
        .flatten();
    let saved_url = existing_saved_url
        .map(normalize_workspace_url)
        .transpose()?
        .flatten();

    let Some(req) = req_url else {
        return match provided_token {
            Some(raw) if !raw.trim().is_empty() => Err("Enter a Workspace URL first.".into()),
            Some(_) => Ok(ResolvedTokenAction::Clear),
            None if saved_url.is_some() => Ok(ResolvedTokenAction::Clear),
            None => Ok(ResolvedTokenAction::Unconfigured),
        };
    };

    let url_changed = saved_url.as_deref() != Some(req.as_str());
    match provided_token {
        Some(raw) if !raw.trim().is_empty() => {
            Ok(ResolvedTokenAction::UseNew(normalize_token(raw)?))
        }
        Some(_) => {
            if url_changed {
                Err("Enter a workspace token for the new URL.".into())
            } else {
                Ok(ResolvedTokenAction::Clear)
            }
        }
        None => {
            if url_changed {
                Err("Enter a workspace token for the new URL.".into())
            } else if let Some(existing) = existing_saved_token
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                Ok(ResolvedTokenAction::KeepExisting(existing.to_string()))
            } else {
                Err("Enter a workspace token for the new URL.".into())
            }
        }
    }
}

/// Resolve which Bearer token may be used when testing a Workspace Sync connection.
/// NEVER reuses an existing saved token when the normalized requested URL differs from the saved URL.
pub fn resolve_token_for_test(
    requested_url: &str,
    existing_saved_url: Option<&str>,
    provided_token: Option<&str>,
    existing_saved_token: Option<&str>,
) -> Result<String, String> {
    let req = normalize_workspace_url(requested_url)?.ok_or("Enter a Workspace URL first.")?;
    let saved = existing_saved_url
        .map(normalize_workspace_url)
        .transpose()?
        .flatten();
    let url_changed = saved.as_deref() != Some(req.as_str());
    match provided_token {
        Some(raw) if !raw.trim().is_empty() => normalize_token(raw),
        _ => {
            if url_changed {
                Err("Enter a workspace token for the new URL.".into())
            } else {
                existing_saved_token
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .ok_or_else(|| "Enter a workspace token for the new URL.".into())
            }
        }
    }
}

/// Validate optional custom Outlook Web sign-in URL (restricted to Microsoft Outlook hosts).
pub fn normalize_outlook_sign_in_url(raw: &str) -> Result<Option<String>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let parsed = url::Url::parse(trimmed).map_err(|_| "Outlook sign-in URL is not valid.")?;
    if parsed.scheme() != "https" {
        return Err("Outlook sign-in URL must use https://.".into());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Outlook sign-in URL must not include credentials.".into());
    }
    let host = parsed
        .host_str()
        .ok_or("Outlook sign-in URL requires a host name.")?
        .to_ascii_lowercase();
    let allowed = matches!(
        host.as_str(),
        "outlook.office.com"
            | "outlook.office365.com"
            | "outlook.cloud.microsoft"
            | "login.microsoftonline.com"
    );
    if !allowed {
        return Err(
            "Outlook sign-in URL must point to outlook.office.com, outlook.office365.com, outlook.cloud.microsoft, or login.microsoftonline.com."
                .into(),
        );
    }
    Ok(Some(parsed.as_str().to_string()))
}

fn normalize_label(raw: Option<String>) -> Option<String> {
    raw.map(|s| s.trim().chars().take(60).collect::<String>())
        .filter(|s| !s.is_empty())
}

fn normalize_token(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Workspace token is empty.".into());
    }
    if trimmed.len() < 8 || !trimmed.chars().all(|c| c.is_ascii_graphic()) {
        return Err(
            "Workspace token must be at least 8 printable ASCII characters without spaces.".into(),
        );
    }
    Ok(trimmed.to_string())
}

fn keyring_entry() -> Result<Entry, String> {
    Entry::new_with_target(TOKEN_TARGET, TOKEN_SERVICE, TOKEN_USER)
        .map_err(|e| format!("Cannot open credential store: {e}"))
}

fn token_fallback_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join(TOKEN_FALLBACK_FILE))
}

fn read_fallback_token(app: &AppHandle) -> Option<String> {
    let path = token_fallback_path(app).ok()?;
    let bytes = std::fs::read(path).ok()?;
    #[cfg(windows)]
    let plain =
        crate::outlook_secret::protect_with_entropy(&bytes, false, TOKEN_DPAPI_ENTROPY).ok()?;
    #[cfg(not(windows))]
    let plain = bytes;
    String::from_utf8(plain)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn write_fallback_token(app: &AppHandle, token: &str) -> Result<(), String> {
    use std::io::Write;
    let path = token_fallback_path(app)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    #[cfg(windows)]
    let sealed =
        crate::outlook_secret::protect_with_entropy(token.as_bytes(), true, TOKEN_DPAPI_ENTROPY)?;
    #[cfg(not(windows))]
    let sealed = token.as_bytes().to_vec();

    let mut temp = tempfile::NamedTempFile::new_in(
        path.parent()
            .ok_or("Missing app data directory for token fallback.")?,
    )
    .map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = temp
            .as_file()
            .set_permissions(std::fs::Permissions::from_mode(0o600));
    }
    temp.write_all(&sealed).map_err(|e| e.to_string())?;
    temp.as_file().sync_all().map_err(|e| e.to_string())?;
    temp.persist(path).map_err(|e| e.to_string())?;
    Ok(())
}

fn remove_fallback_token(app: &AppHandle) -> Result<(), String> {
    let path = token_fallback_path(app)?;
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(format!(
            "Cannot remove fallback workspace token file: {err}"
        )),
    }
}

fn clear_workspace_token_with<DeleteKeyring, DeleteFallback>(
    delete_keyring: DeleteKeyring,
    delete_fallback: DeleteFallback,
) -> Result<(), String>
where
    DeleteKeyring: FnOnce() -> Result<(), String>,
    DeleteFallback: FnOnce() -> Result<(), String>,
{
    let fallback_res = delete_fallback();
    let keyring_res = delete_keyring();
    let mut errs = Vec::new();
    if let Err(e) = fallback_res {
        errs.push(e);
    }
    if let Err(e) = keyring_res {
        errs.push(e);
    }
    if errs.is_empty() {
        Ok(())
    } else {
        Err(errs.join("; "))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
struct BoundWorkspaceTokenEnvelope {
    v: u8,
    url: String,
    token: String,
}

fn encode_bound_workspace_token(url: &str, token: &str) -> Result<String, String> {
    let norm_url = normalize_workspace_url(url)?.ok_or("Enter a Workspace URL first.")?;
    let clean_token = normalize_token(token)?;
    serde_json::to_string(&BoundWorkspaceTokenEnvelope {
        v: 1,
        url: norm_url,
        token: clean_token,
    })
    .map_err(|e| e.to_string())
}

fn decode_bound_workspace_token(raw: &str, expected_url: Option<&str>) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let norm_expected = expected_url.and_then(|u| normalize_workspace_url(u).ok().flatten());
    if trimmed.starts_with('{') {
        let env: BoundWorkspaceTokenEnvelope = serde_json::from_str(trimmed).ok()?;
        if env.v != 1 {
            return None;
        }
        let env_url = normalize_workspace_url(&env.url).ok().flatten()?;
        let clean_token = normalize_token(&env.token).ok()?;
        let expected = norm_expected?;
        return (env_url == expected).then_some(clean_token);
    }
    // Legacy pre-envelope plain token: valid only when a workspace URL is configured.
    norm_expected.and_then(|_| normalize_token(trimmed).ok())
}

fn read_raw_workspace_token(app: &AppHandle) -> Option<String> {
    if let Ok(entry) = keyring_entry() {
        match entry.get_password() {
            Ok(token) => {
                let trimmed = token.trim().to_string();
                if !trimmed.is_empty() {
                    return Some(trimmed);
                }
            }
            Err(keyring::Error::NoEntry) => {}
            Err(err) => {
                log::debug!("Workspace token keyring read fallback: {err}");
            }
        }
    }
    read_fallback_token(app)
}

pub fn read_workspace_token_for_url(app: &AppHandle, expected_url: Option<&str>) -> Option<String> {
    let raw = read_raw_workspace_token(app)?;
    decode_bound_workspace_token(&raw, expected_url)
}

pub fn read_workspace_token(app: &AppHandle) -> Option<String> {
    let stored = load_stored_settings(app);
    read_workspace_token_for_url(app, stored.workspace_url.as_deref())
}

fn store_raw_workspace_token(
    app: &AppHandle,
    raw_secret: &str,
    masked: &str,
) -> Result<(), String> {
    match keyring_entry().and_then(|e| {
        e.set_password(raw_secret)
            .map_err(|err| format!("Keyring save failed: {err}"))
    }) {
        Ok(()) => {
            if let Err(err) = remove_fallback_token(app) {
                log::warn!("Could not clean up fallback workspace token file: {err}");
            }
            log::info!("Workspace sync token saved in credential store ({masked})");
            Ok(())
        }
        Err(keyring_err) => {
            log::warn!(
                "Workspace token keyring unavailable ({keyring_err}); using protected local fallback"
            );
            write_fallback_token(app, raw_secret)?;
            Ok(())
        }
    }
}

fn store_workspace_token_for_url(app: &AppHandle, url: &str, raw: &str) -> Result<String, String> {
    let token = normalize_token(raw)?;
    let encoded = encode_bound_workspace_token(url, &token)?;
    let masked = mask_workspace_token(&token);
    store_raw_workspace_token(app, &encoded, &masked)?;
    Ok(token)
}

fn clear_workspace_token(app: &AppHandle) -> Result<(), String> {
    clear_workspace_token_with(
        || {
            let entry = keyring_entry()?;
            match entry.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
                Err(err) => Err(format!(
                    "Cannot remove workspace token from credential store: {err}"
                )),
            }
        },
        || remove_fallback_token(app),
    )
}

fn load_stored_settings(app: &AppHandle) -> WorkspaceSettingsStored {
    let Ok(store) = app.store(STORE_FILE) else {
        return WorkspaceSettingsStored::default();
    };
    let Some(raw) = store.get(STORE_KEY) else {
        return WorkspaceSettingsStored::default();
    };
    serde_json::from_value(raw).unwrap_or_default()
}

fn save_stored_settings(app: &AppHandle, stored: &WorkspaceSettingsStored) -> Result<(), String> {
    let store = app.store(STORE_FILE).map_err(|e| e.to_string())?;
    let prev_raw = store.get(STORE_KEY);
    let val = serde_json::to_value(stored).map_err(|e| e.to_string())?;
    store.set(STORE_KEY, val);
    if let Err(err) = store.save() {
        match prev_raw {
            Some(prev) => store.set(STORE_KEY, prev),
            None => {
                let _ = store.delete(STORE_KEY);
            }
        }
        return Err(err.to_string());
    }
    Ok(())
}

pub fn load_workspace_settings(app: &AppHandle) -> WorkspaceSettings {
    let stored = load_stored_settings(app);
    let url = stored
        .workspace_url
        .as_deref()
        .and_then(|u| normalize_workspace_url(u).ok().flatten());
    let label = normalize_label(stored.workspace_label);
    let outlook_sign_in_url = stored
        .outlook_sign_in_url
        .as_deref()
        .and_then(|u| normalize_outlook_sign_in_url(u).ok().flatten());
    let token = read_workspace_token_for_url(app, url.as_deref());
    let has_token = token.is_some();
    let token_masked = token.as_deref().map(mask_workspace_token);
    let workspace_scope = match (&url, &token) {
        (Some(u), Some(t)) => Some(compute_workspace_scope(u, t)),
        _ => None,
    };
    let configured = url.is_some() && has_token;

    WorkspaceSettings {
        workspace_url: url,
        workspace_label: label,
        outlook_sign_in_url,
        configured,
        has_workspace_token: has_token,
        token_masked,
        workspace_scope,
    }
}

pub fn active_config(app: &AppHandle) -> Option<WorkspaceConfig> {
    let stored = load_stored_settings(app);
    let url = stored
        .workspace_url
        .as_deref()
        .and_then(|u| normalize_workspace_url(u).ok().flatten())?;
    let token = read_workspace_token_for_url(app, Some(url.as_str()))?;
    let scope = compute_workspace_scope(&url, &token);
    let label = normalize_label(stored.workspace_label)
        .unwrap_or_else(|| DEFAULT_WORKSPACE_LABEL.to_string());
    Some(WorkspaceConfig {
        url,
        label,
        token,
        scope,
    })
}

pub fn is_configured(app: &AppHandle) -> bool {
    active_config(app).is_some()
}

pub fn outlook_sign_in_url(app: &AppHandle) -> String {
    load_stored_settings(app)
        .outlook_sign_in_url
        .as_deref()
        .and_then(|u| normalize_outlook_sign_in_url(u).ok().flatten())
        .unwrap_or_else(|| DEFAULT_OUTLOOK_SIGN_IN_URL.to_string())
}

pub fn http_client(timeout_secs: u64) -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(timeout_secs))
        .build()
        .map_err(|e| e.to_string())
}

pub fn auth_headers(req: reqwest::RequestBuilder, token: &str) -> reqwest::RequestBuilder {
    req.bearer_auth(token)
        .header("X-Workspace-Client", CLIENT_HEADER_VALUE)
}

fn agenda_cache_path(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_data_dir()
        .ok()
        .map(|d| d.join(AGENDA_CACHE_FILE))
}

fn remove_disk_agenda_cache_at(path: &Path) -> Result<(), String> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(format!("Cannot remove workspace agenda cache: {err}")),
    }
}

fn remove_disk_agenda_cache(app: &AppHandle) -> Result<(), String> {
    if let Some(path) = agenda_cache_path(app) {
        remove_disk_agenda_cache_at(&path)?;
    }
    Ok(())
}

fn write_disk_agenda_cache_at(path: &Path, scope: &str, snapshot: &CalendarSnapshot) {
    let payload = DiskAgendaCache {
        workspace_scope: scope.to_string(),
        snapshot: snapshot.clone(),
    };
    if let Ok(bytes) = serde_json::to_vec(&payload) {
        let _ = std::fs::write(path, bytes);
    }
}

fn read_disk_agenda_cache_at(path: &Path, scope: &str) -> Option<CalendarSnapshot> {
    let bytes = std::fs::read(path).ok()?;
    let parsed: DiskAgendaCache = serde_json::from_slice(&bytes).ok()?;
    (parsed.workspace_scope == scope).then_some(parsed.snapshot)
}

// ============================================================================
// Agenda & Durable SQLite Call Actions
// ============================================================================

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct PendingCallActionRow {
    pub seq: i64,
    pub id: String,
    pub workspace_scope: String,
    pub task_id: String,
    pub action: String,
    pub due: Option<String>,
    pub note: Option<String>,
    pub created_at: String,
}

pub async fn fetch_agenda_remote(cfg: &WorkspaceConfig) -> Result<CalendarSnapshot, String> {
    let http = http_client(20)?;
    let resp = auth_headers(
        http.get(format!("{}/api/workspace/v1/agenda", cfg.url)),
        &cfg.token,
    )
    .send()
    .await
    .map_err(|_| "Workspace agenda connection failed.".to_string())?;
    if !resp.status().is_success() {
        return Err(format!(
            "Workspace agenda returned HTTP {}.",
            resp.status().as_u16()
        ));
    }
    resp.json::<CalendarSnapshot>()
        .await
        .map_err(|_| "Workspace agenda response was unreadable.".to_string())
}

pub async fn apply_sqlite_pending_call_actions(
    pool: &SqlitePool,
    scope: &str,
    calls: &mut [CallTask],
) {
    let rows: Vec<PendingCallActionRow> = sqlx::query_as(
        "SELECT seq, id, workspace_scope, task_id, action, due, note, created_at
         FROM workspace_pending_call_actions
         WHERE workspace_scope = ?
         ORDER BY seq ASC",
    )
    .bind(scope)
    .fetch_all(pool)
    .await
    .unwrap_or_default();

    for row in rows {
        let Some(call) = calls.iter_mut().find(|c| c.id == row.task_id) else {
            continue;
        };
        match row.action.as_str() {
            "complete" => {
                call.completed = true;
                call.pending_status = Some("Syncing...".into());
            }
            "reopen" => {
                call.completed = false;
                call.pending_status = Some("Syncing...".into());
            }
            "reschedule" => {
                if let Some(due) = row.due {
                    call.due = due;
                    call.pending_status = Some("Syncing...".into());
                }
            }
            _ => {}
        }
    }
}

async fn fetch_agenda_with_epoch(
    pool: &SqlitePool,
    cfg: &WorkspaceConfig,
    expected_epoch: u64,
    disk_cache_path: Option<&Path>,
) -> Result<Option<CalendarSnapshot>, String> {
    if workspace_epoch() != expected_epoch {
        return Ok(None);
    }

    match fetch_agenda_remote(cfg).await {
        Ok(mut snapshot) => {
            if workspace_epoch() != expected_epoch {
                return Ok(None);
            }
            *AGENDA_CACHE.lock().unwrap_or_else(|p| p.into_inner()) = Some(CachedAgenda {
                epoch: expected_epoch,
                scope: cfg.scope.clone(),
                fetched_at: Instant::now(),
                snapshot: snapshot.clone(),
            });
            if let Some(path) = disk_cache_path {
                write_disk_agenda_cache_at(path, &cfg.scope, &snapshot);
            }
            apply_sqlite_pending_call_actions(pool, &cfg.scope, &mut snapshot.calls).await;
            if workspace_epoch() != expected_epoch {
                return Ok(None);
            }
            Ok(Some(snapshot))
        }
        Err(err) => {
            if workspace_epoch() != expected_epoch {
                return Ok(None);
            }
            log::warn!("Workspace agenda fetch failed: {err}");
            let cached = {
                let guard = AGENDA_CACHE.lock().unwrap_or_else(|p| p.into_inner());
                guard
                    .as_ref()
                    .filter(|c| {
                        c.epoch == expected_epoch
                            && c.scope == cfg.scope
                            && c.fetched_at.elapsed() < AGENDA_CACHE_TTL
                    })
                    .map(|c| c.snapshot.clone())
            }
            .or_else(|| {
                disk_cache_path.and_then(|path| read_disk_agenda_cache_at(path, &cfg.scope))
            });
            if workspace_epoch() != expected_epoch {
                return Ok(None);
            }
            if let Some(mut snap) = cached {
                apply_sqlite_pending_call_actions(pool, &cfg.scope, &mut snap.calls).await;
                if workspace_epoch() != expected_epoch {
                    return Ok(None);
                }
                return Ok(Some(snap));
            }
            Err(err)
        }
    }
}

pub async fn fetch_or_cached_agenda(
    app: &AppHandle,
    pool: &SqlitePool,
) -> Result<Option<CalendarSnapshot>, String> {
    let epoch = workspace_epoch();
    let Some(cfg) = active_config(app) else {
        return Ok(None);
    };
    if workspace_epoch() != epoch {
        return Ok(None);
    }
    let disk_path = agenda_cache_path(app);
    fetch_agenda_with_epoch(pool, &cfg, epoch, disk_path.as_deref()).await
}

pub async fn enqueue_call_action_in_db(
    pool: &SqlitePool,
    scope: &str,
    calls: &[CallTask],
    task_id: &str,
    due: Option<String>,
    reopen: bool,
    note: Option<String>,
) -> Result<bool, String> {
    let task = calls
        .iter()
        .find(|t| t.id == task_id && t.editable)
        .ok_or("Refresh the call list before editing this task.")?;

    let action = if reopen {
        "reopen"
    } else if due.is_none() {
        "complete"
    } else {
        "reschedule"
    };

    if action == "reschedule" {
        if let Some(time) = &due {
            let date = chrono::DateTime::parse_from_rfc3339(time)
                .map_err(|_| "Choose a valid due time.")?;
            if date <= chrono::Utc::now() {
                return Err("Choose a future due time.".into());
            }
        }
    }

    // Compute the effective task completion state by replaying all currently pending actions
    // in strict FIFO insertion order (`seq ASC`). Never coalesce or delete queued rows, so
    // undo/reopen and complete->reschedule chains remain intact even while a flush is in flight.
    let pending_actions: Vec<String> = sqlx::query_scalar(
        "SELECT action
         FROM workspace_pending_call_actions
         WHERE workspace_scope = ? AND task_id = ?
         ORDER BY seq ASC",
    )
    .bind(scope)
    .bind(task_id)
    .fetch_all(pool)
    .await
    .map_err(|e| e.to_string())?;

    let mut effective_completed = task.completed;
    for prev_action in &pending_actions {
        match prev_action.as_str() {
            "complete" => effective_completed = true,
            "reopen" => effective_completed = false,
            _ => {}
        }
    }

    if (action == "reopen" && !effective_completed) || (action == "complete" && effective_completed)
    {
        return Ok(false);
    }

    let action_id = uuid::Uuid::new_v4().to_string();
    let created_at = crate::database::now_rfc3339();
    sqlx::query(
        "INSERT INTO workspace_pending_call_actions (id, workspace_scope, task_id, action, due, note, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&action_id)
    .bind(scope)
    .bind(task_id)
    .bind(action)
    .bind(&due)
    .bind(&note)
    .bind(&created_at)
    .execute(pool)
    .await
    .map_err(|e| e.to_string())?;

    sqlx::query(
        "DELETE FROM workspace_call_action_status WHERE workspace_scope = ? AND task_id = ?",
    )
    .bind(scope)
    .bind(task_id)
    .execute(pool)
    .await
    .map_err(|e| e.to_string())?;

    Ok(true)
}

pub async fn enqueue_call_action(
    app: &AppHandle,
    pool: &SqlitePool,
    task_id: &str,
    due: Option<String>,
    reopen: bool,
) -> Result<(), String> {
    let epoch = workspace_epoch();
    let cfg = active_config(app).ok_or("Workspace Sync is not configured.")?;
    let snapshot = fetch_or_cached_agenda(app, pool)
        .await?
        .ok_or("Workspace agenda is unavailable.")?;
    if workspace_epoch() != epoch {
        return Err("Workspace changed while updating the call task. Try again.".into());
    }
    let enqueued = enqueue_call_action_in_db(
        pool,
        &cfg.scope,
        &snapshot.calls,
        task_id,
        due,
        reopen,
        None,
    )
    .await?;
    if enqueued {
        let bg_pool = pool.clone();
        let bg_cfg = cfg;
        tauri::async_runtime::spawn(async move {
            let _ = flush_pending_call_actions_for_epoch(&bg_pool, &bg_cfg, epoch).await;
        });
    }
    Ok(())
}

pub async fn call_action_status(
    pool: &SqlitePool,
    scope: &str,
    task_id: &str,
) -> Result<Option<String>, String> {
    let pending: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM workspace_pending_call_actions WHERE workspace_scope = ? AND task_id = ?",
    )
    .bind(scope)
    .bind(task_id)
    .fetch_one(pool)
    .await
    .map_err(|e| e.to_string())?;
    if pending > 0 {
        return Ok(Some("Queued for sync".into()));
    }
    let status: Option<String> = sqlx::query_scalar(
        "SELECT status FROM workspace_call_action_status WHERE workspace_scope = ? AND task_id = ?",
    )
    .bind(scope)
    .bind(task_id)
    .fetch_optional(pool)
    .await
    .map_err(|e| e.to_string())?;
    Ok(status)
}

pub async fn flush_pending_call_actions(
    pool: &SqlitePool,
    cfg: &WorkspaceConfig,
) -> Result<usize, String> {
    flush_pending_call_actions_for_epoch(pool, cfg, workspace_epoch()).await
}

pub async fn flush_pending_call_actions_for_epoch(
    pool: &SqlitePool,
    cfg: &WorkspaceConfig,
    expected_epoch: u64,
) -> Result<usize, String> {
    let _single_flight = CALL_ACTION_FLUSH_LOCK.lock().await;
    if workspace_epoch() != expected_epoch {
        return Ok(0);
    }

    let http = http_client(20)?;
    let mut flushed = 0usize;

    loop {
        if workspace_epoch() != expected_epoch {
            break;
        }
        let rows: Vec<PendingCallActionRow> = sqlx::query_as(
            "SELECT seq, id, workspace_scope, task_id, action, due, note, created_at
             FROM workspace_pending_call_actions
             WHERE workspace_scope = ?
             ORDER BY seq ASC
             LIMIT 50",
        )
        .bind(&cfg.scope)
        .fetch_all(pool)
        .await
        .map_err(|e| e.to_string())?;

        if rows.is_empty() {
            break;
        }

        let mut should_stop = false;
        for row in rows {
            if workspace_epoch() != expected_epoch {
                should_stop = true;
                break;
            }
            let mut payload = json!({
                "id": row.id,
                "task_id": row.task_id,
                "action": row.action,
                "created_at": row.created_at,
            });
            if let Some(due) = &row.due {
                payload["due"] = Value::String(due.clone());
            }
            if let Some(note) = &row.note {
                payload["note"] = Value::String(note.clone());
            }
            let resp = match auth_headers(
                http.post(format!("{}/api/workspace/v1/call-actions", cfg.url)),
                &cfg.token,
            )
            .json(&payload)
            .send()
            .await
            {
                Ok(resp) => resp,
                Err(_) => {
                    // Network offline; keep remaining rows durably queued.
                    should_stop = true;
                    break;
                }
            };
            let status = resp.status();
            if status.is_success() {
                // Server acknowledged this row; delete it from the pending queue even if epoch changed.
                sqlx::query("DELETE FROM workspace_pending_call_actions WHERE seq = ? AND id = ?")
                    .bind(row.seq)
                    .bind(&row.id)
                    .execute(pool)
                    .await
                    .map_err(|e| e.to_string())?;
                if workspace_epoch() == expected_epoch {
                    let now = crate::database::now_rfc3339();
                    sqlx::query(
                        "INSERT INTO workspace_call_action_status (workspace_scope, task_id, status, updated_at)
                         VALUES (?, ?, 'Saved', ?)
                         ON CONFLICT(workspace_scope, task_id) DO UPDATE SET status='Saved', updated_at=excluded.updated_at",
                    )
                    .bind(&cfg.scope)
                    .bind(&row.task_id)
                    .bind(&now)
                    .execute(pool)
                    .await
                    .map_err(|e| e.to_string())?;
                }
                flushed += 1;
            } else if status.is_client_error() && status != reqwest::StatusCode::TOO_MANY_REQUESTS {
                let raw_body = resp.text().await.unwrap_or_default();
                let safe_msg = sanitize_http_error(status.as_u16(), &raw_body, &cfg.token);
                sqlx::query("DELETE FROM workspace_pending_call_actions WHERE seq = ? AND id = ?")
                    .bind(row.seq)
                    .bind(&row.id)
                    .execute(pool)
                    .await
                    .map_err(|e| e.to_string())?;
                if workspace_epoch() == expected_epoch {
                    let now = crate::database::now_rfc3339();
                    sqlx::query(
                        "INSERT INTO workspace_call_action_status (workspace_scope, task_id, status, updated_at)
                         VALUES (?, ?, ?, ?)
                         ON CONFLICT(workspace_scope, task_id) DO UPDATE SET status=excluded.status, updated_at=excluded.updated_at",
                    )
                    .bind(&cfg.scope)
                    .bind(&row.task_id)
                    .bind(&safe_msg)
                    .bind(&now)
                    .execute(pool)
                    .await
                    .map_err(|e| e.to_string())?;
                }
            } else {
                // 5xx or 429: stop and retry on next sync tick without losing the queued action.
                should_stop = true;
                break;
            }
        }

        if should_stop {
            break;
        }
    }

    if flushed > 0 && workspace_epoch() == expected_epoch {
        *AGENDA_CACHE.lock().unwrap_or_else(|p| p.into_inner()) = None;
    }

    Ok(flushed)
}

// ============================================================================
// Two-Way Briefs Sync (Optimistic CAS + 409 Conflict Preservation)
// ============================================================================

#[derive(Debug, Clone, Deserialize)]
struct RemoteBrief {
    item_key: String,
    #[serde(default)]
    notes: String,
    #[serde(default)]
    version: i64,
    #[serde(default)]
    content_sha256: Option<String>,
}

#[derive(Debug, Clone, sqlx::FromRow)]
struct PendingBriefRow {
    item_key: String,
    notes: String,
    remote_version: i64,
}

#[derive(Debug, Clone, sqlx::FromRow)]
struct LocalBriefSyncState {
    notes: String,
    version: i64,
    remote_version: Option<i64>,
    pending_push: Option<i64>,
    conflict_notes: Option<String>,
    conflict_version: Option<i64>,
}

pub async fn mark_brief_pending_push(
    pool: &SqlitePool,
    scope: &str,
    item_key: &str,
    notes: &str,
) -> Result<(), String> {
    let sha = content_sha256(notes);
    let now = crate::database::now_rfc3339();
    sqlx::query(
        "INSERT INTO workspace_brief_sync (workspace_scope, item_key, remote_version, content_sha256, pending_push, conflict_notes, conflict_version, updated_at)
         VALUES (?, ?, 0, ?, 1, NULL, NULL, ?)
         ON CONFLICT(workspace_scope, item_key) DO UPDATE SET
           content_sha256 = excluded.content_sha256,
           pending_push = 1,
           conflict_notes = NULL,
           conflict_version = NULL,
           updated_at = excluded.updated_at",
    )
    .bind(scope)
    .bind(item_key)
    .bind(&sha)
    .bind(&now)
    .execute(pool)
    .await
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn spawn_push_briefs(app: AppHandle) {
    let epoch = workspace_epoch();
    let Some(cfg) = active_config(&app) else {
        return;
    };
    let pool = app.state::<AppState>().db_manager.pool().clone();
    tauri::async_runtime::spawn(async move {
        if let Err(err) = push_pending_briefs_for_epoch(&pool, &cfg, epoch).await {
            log::debug!("Workspace brief push skipped: {err}");
        }
    });
}

fn encode_path_segment(segment: &str) -> String {
    url::form_urlencoded::byte_serialize(segment.as_bytes()).collect()
}

fn parse_remote_brief(val: &Value, fallback_key: &str) -> RemoteBrief {
    let inner = val.get("brief").filter(|v| v.is_object()).unwrap_or(val);
    RemoteBrief {
        item_key: inner["item_key"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or(fallback_key)
            .to_string(),
        notes: inner["notes"].as_str().unwrap_or("").to_string(),
        version: inner["version"].as_i64().unwrap_or(0),
        content_sha256: inner["content_sha256"].as_str().map(str::to_string),
    }
}

pub async fn push_pending_briefs(
    pool: &SqlitePool,
    cfg: &WorkspaceConfig,
) -> Result<(usize, usize), String> {
    push_pending_briefs_for_epoch(pool, cfg, workspace_epoch()).await
}

pub async fn push_pending_briefs_for_epoch(
    pool: &SqlitePool,
    cfg: &WorkspaceConfig,
    expected_epoch: u64,
) -> Result<(usize, usize), String> {
    if workspace_epoch() != expected_epoch {
        return Ok((0, 0));
    }
    let rows: Vec<PendingBriefRow> = sqlx::query_as(
        "SELECT b.item_key, b.notes, s.remote_version
         FROM workspace_brief_sync s
         JOIN meeting_briefs b
           ON b.workspace_scope = s.workspace_scope AND b.item_key = s.item_key
         WHERE s.workspace_scope = ? AND s.pending_push = 1
         ORDER BY s.updated_at ASC
         LIMIT 50",
    )
    .bind(&cfg.scope)
    .fetch_all(pool)
    .await
    .map_err(|e| e.to_string())?;

    if rows.is_empty() {
        return Ok((0, 0));
    }

    let http = http_client(20)?;
    let mut pushed = 0usize;
    let mut conflicts = 0usize;

    for row in rows {
        if workspace_epoch() != expected_epoch {
            break;
        }
        let encoded_key = encode_path_segment(&row.item_key);
        let resp = match auth_headers(
            http.put(format!("{}/api/workspace/v1/briefs/{encoded_key}", cfg.url)),
            &cfg.token,
        )
        .json(&json!({
            "notes": row.notes,
            "expected_version": row.remote_version,
            "source": "user",
        }))
        .send()
        .await
        {
            Ok(resp) => resp,
            Err(_) => break,
        };

        if workspace_epoch() != expected_epoch {
            break;
        }

        let now = crate::database::now_rfc3339();
        if resp.status() == reqwest::StatusCode::CONFLICT {
            let body: Value = resp.json().await.unwrap_or(Value::Null);
            if workspace_epoch() != expected_epoch {
                break;
            }
            let current = parse_remote_brief(body.get("current").unwrap_or(&body), &row.item_key);
            // Serialize conflict persistence through `apply_remote_brief_inner` (BEGIN IMMEDIATE)
            // so a late 409 can NEVER regress a higher remote/conflict version already persisted.
            let (_, recorded_conflict) =
                apply_remote_brief_inner(pool, &cfg.scope, &current, true).await?;
            if recorded_conflict {
                conflicts += 1;
            }
            continue;
        }

        if !resp.status().is_success() {
            if resp.status().is_server_error()
                || resp.status() == reqwest::StatusCode::TOO_MANY_REQUESTS
            {
                break;
            }
            continue;
        }

        let body: Value = resp.json().await.unwrap_or(Value::Null);
        if workspace_epoch() != expected_epoch {
            break;
        }
        let saved = parse_remote_brief(&body, &row.item_key);
        let mut tx = pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(|e| e.to_string())?;
        let current_local_notes: Option<String> = sqlx::query_scalar(
            "SELECT notes FROM meeting_briefs WHERE workspace_scope = ? AND item_key = ?",
        )
        .bind(&cfg.scope)
        .bind(&row.item_key)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;
        let still_dirty = current_local_notes.as_deref() != Some(row.notes.as_str());
        sqlx::query(
            "UPDATE workspace_brief_sync
             SET remote_version = MAX(remote_version, ?),
                 content_sha256 = ?,
                 pending_push = ?,
                 conflict_notes = CASE WHEN COALESCE(conflict_version, 0) > ? THEN conflict_notes ELSE NULL END,
                 conflict_version = CASE WHEN COALESCE(conflict_version, 0) > ? THEN conflict_version ELSE NULL END,
                 updated_at = ?
             WHERE workspace_scope = ? AND item_key = ?",
        )
        .bind(saved.version.max(row.remote_version + 1))
        .bind(
            saved
                .content_sha256
                .unwrap_or_else(|| content_sha256(&row.notes)),
        )
        .bind(if still_dirty { 1 } else { 0 })
        .bind(saved.version.max(row.remote_version + 1))
        .bind(saved.version.max(row.remote_version + 1))
        .bind(&now)
        .bind(&cfg.scope)
        .bind(&row.item_key)
        .execute(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;
        tx.commit().await.map_err(|e| e.to_string())?;
        pushed += 1;
    }

    Ok((pushed, conflicts))
}

async fn apply_remote_brief(
    pool: &SqlitePool,
    scope: &str,
    remote: &RemoteBrief,
) -> Result<(bool, bool), String> {
    apply_remote_brief_inner(pool, scope, remote, false).await
}

async fn apply_remote_brief_inner(
    pool: &SqlitePool,
    scope: &str,
    remote: &RemoteBrief,
    from_conflict_response: bool,
) -> Result<(bool, bool), String> {
    if remote.item_key.trim().is_empty() {
        return Ok((false, false));
    }
    let mut tx = pool
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(|e| e.to_string())?;
    let existing: Option<LocalBriefSyncState> = sqlx::query_as(
        "SELECT b.notes, b.version, s.remote_version, s.pending_push, s.conflict_notes, s.conflict_version
         FROM meeting_briefs b
         LEFT JOIN workspace_brief_sync s
           ON s.workspace_scope = b.workspace_scope AND s.item_key = b.item_key
         WHERE b.workspace_scope = ? AND b.item_key = ?",
    )
    .bind(scope)
    .bind(&remote.item_key)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|e| e.to_string())?;

    let sha = remote
        .content_sha256
        .clone()
        .unwrap_or_else(|| content_sha256(&remote.notes));
    let now = crate::database::now_rfc3339();

    let Some(local) = existing else {
        sqlx::query(
            "INSERT INTO meeting_briefs (workspace_scope, item_key, notes, version) VALUES (?, ?, ?, ?)
             ON CONFLICT(workspace_scope, item_key) DO NOTHING",
        )
        .bind(scope)
        .bind(&remote.item_key)
        .bind(&remote.notes)
        .bind(remote.version.max(1))
        .execute(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;
        sqlx::query(
            "INSERT INTO workspace_brief_sync (workspace_scope, item_key, remote_version, content_sha256, pending_push, conflict_notes, conflict_version, updated_at)
             VALUES (?, ?, ?, ?, 0, NULL, NULL, ?)
             ON CONFLICT(workspace_scope, item_key) DO UPDATE SET
               remote_version = MAX(workspace_brief_sync.remote_version, excluded.remote_version),
               content_sha256 = excluded.content_sha256,
               pending_push = 0,
               conflict_notes = NULL,
               conflict_version = NULL,
               updated_at = excluded.updated_at
             WHERE MAX(COALESCE(workspace_brief_sync.remote_version, 0), COALESCE(workspace_brief_sync.conflict_version, 0)) <= excluded.remote_version",
        )
        .bind(scope)
        .bind(&remote.item_key)
        .bind(remote.version)
        .bind(&sha)
        .bind(&now)
        .execute(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;
        tx.commit().await.map_err(|e| e.to_string())?;
        return Ok((true, false));
    };

    let known_remote_version = local.remote_version.unwrap_or(0);
    let is_pending = local.pending_push.unwrap_or(0) != 0;
    let has_unresolved_conflict = local.conflict_notes.is_some();

    // Whenever a row has an unresolved conflict OR unsynced local edits (`pending_push = 1`),
    // NEVER overwrite `meeting_briefs.notes`, NEVER clear `conflict_notes`, and NEVER regress
    // `conflict_notes` / `conflict_version` when a stale lower version arrives out of order.
    if has_unresolved_conflict {
        let highest_seen = known_remote_version.max(local.conflict_version.unwrap_or(0));
        if remote.version > highest_seen
            || (remote.version == highest_seen
                && local.conflict_notes.as_deref() != Some(remote.notes.as_str()))
        {
            let res = sqlx::query(
                "UPDATE workspace_brief_sync
                 SET remote_version = MAX(remote_version, ?), conflict_notes = ?, conflict_version = ?, updated_at = ?
                 WHERE workspace_scope = ? AND item_key = ?
                   AND MAX(COALESCE(remote_version, 0), COALESCE(conflict_version, 0)) <= ?",
            )
            .bind(remote.version.max(known_remote_version))
            .bind(&remote.notes)
            .bind(remote.version)
            .bind(&now)
            .bind(scope)
            .bind(&remote.item_key)
            .bind(remote.version)
            .execute(&mut *tx)
            .await
            .map_err(|e| e.to_string())?;
            tx.commit().await.map_err(|e| e.to_string())?;
            return Ok((false, res.rows_affected() > 0));
        }
        tx.commit().await.map_err(|e| e.to_string())?;
        return Ok((false, false));
    }

    if is_pending {
        if remote.version >= known_remote_version && local.notes == remote.notes {
            sqlx::query(
                "UPDATE workspace_brief_sync
                 SET remote_version = MAX(remote_version, ?), content_sha256 = ?, pending_push = 0, conflict_notes = NULL, conflict_version = NULL, updated_at = ?
                 WHERE workspace_scope = ? AND item_key = ?
                   AND MAX(COALESCE(remote_version, 0), COALESCE(conflict_version, 0)) <= ?",
            )
            .bind(remote.version.max(known_remote_version))
            .bind(&sha)
            .bind(&now)
            .bind(scope)
            .bind(&remote.item_key)
            .bind(remote.version.max(known_remote_version))
            .execute(&mut *tx)
            .await
            .map_err(|e| e.to_string())?;
            tx.commit().await.map_err(|e| e.to_string())?;
            return Ok((false, false));
        }
        if remote.version > known_remote_version
            || (from_conflict_response && remote.version >= known_remote_version)
        {
            // Surface conflict cleanly without discarding the user's unsynced local edit.
            let res = sqlx::query(
                "UPDATE workspace_brief_sync
                 SET remote_version = MAX(remote_version, ?), conflict_notes = ?, conflict_version = ?, pending_push = 0, updated_at = ?
                 WHERE workspace_scope = ? AND item_key = ?
                   AND MAX(COALESCE(remote_version, 0), COALESCE(conflict_version, 0)) <= ?",
            )
            .bind(remote.version)
            .bind(&remote.notes)
            .bind(remote.version)
            .bind(&now)
            .bind(scope)
            .bind(&remote.item_key)
            .bind(remote.version)
            .execute(&mut *tx)
            .await
            .map_err(|e| e.to_string())?;
            tx.commit().await.map_err(|e| e.to_string())?;
            return Ok((false, res.rows_affected() > 0));
        }
        tx.commit().await.map_err(|e| e.to_string())?;
        return Ok((false, false));
    }

    if local.notes == remote.notes {
        if remote.version < known_remote_version {
            tx.commit().await.map_err(|e| e.to_string())?;
            return Ok((false, false));
        }
        sqlx::query(
            "INSERT INTO workspace_brief_sync (workspace_scope, item_key, remote_version, content_sha256, pending_push, conflict_notes, conflict_version, updated_at)
             VALUES (?, ?, ?, ?, 0, NULL, NULL, ?)
             ON CONFLICT(workspace_scope, item_key) DO UPDATE SET
               remote_version = MAX(workspace_brief_sync.remote_version, excluded.remote_version),
               content_sha256 = excluded.content_sha256,
               pending_push = 0,
               conflict_notes = NULL,
               conflict_version = NULL,
               updated_at = excluded.updated_at",
        )
        .bind(scope)
        .bind(&remote.item_key)
        .bind(remote.version.max(known_remote_version))
        .bind(&sha)
        .bind(&now)
        .execute(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;
        tx.commit().await.map_err(|e| e.to_string())?;
        return Ok((false, false));
    }

    // If this scoped brief has never synced with the server before and local text is non-empty
    // while remote isn't strictly newer than local.version, surface a conflict instead of overwriting.
    if local.remote_version.is_none()
        && !local.notes.trim().is_empty()
        && remote.version <= local.version
    {
        sqlx::query(
            "INSERT INTO workspace_brief_sync (workspace_scope, item_key, remote_version, content_sha256, pending_push, conflict_notes, conflict_version, updated_at)
             VALUES (?, ?, ?, ?, 0, ?, ?, ?)
             ON CONFLICT(workspace_scope, item_key) DO UPDATE SET
               remote_version = MAX(workspace_brief_sync.remote_version, excluded.remote_version),
               conflict_notes = excluded.conflict_notes,
               conflict_version = excluded.conflict_version,
               pending_push = 0,
               updated_at = excluded.updated_at",
        )
        .bind(scope)
        .bind(&remote.item_key)
        .bind(remote.version)
        .bind(&sha)
        .bind(&remote.notes)
        .bind(remote.version)
        .bind(&now)
        .execute(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;
        tx.commit().await.map_err(|e| e.to_string())?;
        return Ok((false, true));
    }

    if remote.version > known_remote_version {
        let next_local_version = (local.version + 1).max(remote.version);
        sqlx::query(
            "UPDATE meeting_briefs SET notes = ?, version = ? WHERE workspace_scope = ? AND item_key = ?",
        )
        .bind(&remote.notes)
        .bind(next_local_version)
        .bind(scope)
        .bind(&remote.item_key)
        .execute(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;
        sqlx::query(
            "INSERT INTO workspace_brief_sync (workspace_scope, item_key, remote_version, content_sha256, pending_push, conflict_notes, conflict_version, updated_at)
             VALUES (?, ?, ?, ?, 0, NULL, NULL, ?)
             ON CONFLICT(workspace_scope, item_key) DO UPDATE SET
               remote_version = MAX(workspace_brief_sync.remote_version, excluded.remote_version),
               content_sha256 = excluded.content_sha256,
               pending_push = 0,
               conflict_notes = NULL,
               conflict_version = NULL,
               updated_at = excluded.updated_at",
        )
        .bind(scope)
        .bind(&remote.item_key)
        .bind(remote.version)
        .bind(&sha)
        .bind(&now)
        .execute(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;
        tx.commit().await.map_err(|e| e.to_string())?;
        return Ok((true, false));
    }

    tx.commit().await.map_err(|e| e.to_string())?;
    Ok((false, false))
}

pub async fn pull_remote_briefs(
    pool: &SqlitePool,
    cfg: &WorkspaceConfig,
) -> Result<(usize, usize), String> {
    pull_remote_briefs_for_epoch(pool, cfg, workspace_epoch()).await
}

pub async fn pull_remote_briefs_for_epoch(
    pool: &SqlitePool,
    cfg: &WorkspaceConfig,
    expected_epoch: u64,
) -> Result<(usize, usize), String> {
    if workspace_epoch() != expected_epoch {
        return Ok((0, 0));
    }
    let http = http_client(20)?;
    let mut pulled = 0usize;
    let mut conflicts = 0usize;
    let mut offset = 0usize;
    const PAGE_LIMIT: usize = 500;
    const MAX_PAGES: usize = 100;

    for page in 0..MAX_PAGES {
        if workspace_epoch() != expected_epoch {
            return Ok((pulled, conflicts));
        }
        let endpoint = if page == 0 {
            format!("{}/api/workspace/v1/briefs", cfg.url)
        } else {
            format!(
                "{}/api/workspace/v1/briefs?limit={PAGE_LIMIT}&offset={offset}",
                cfg.url
            )
        };
        let resp = auth_headers(http.get(endpoint), &cfg.token)
            .send()
            .await
            .map_err(|_| "Workspace briefs sync connection failed.".to_string())?;
        if workspace_epoch() != expected_epoch {
            return Ok((pulled, conflicts));
        }
        if !resp.status().is_success() {
            return Err(format!(
                "Workspace briefs returned HTTP {}.",
                resp.status().as_u16()
            ));
        }
        let body: Value = resp
            .json()
            .await
            .map_err(|_| "Workspace briefs response was unreadable.".to_string())?;
        let batch = body["briefs"].as_array().map(Vec::as_slice).unwrap_or(&[]);
        for entry in batch {
            if workspace_epoch() != expected_epoch {
                return Ok((pulled, conflicts));
            }
            let remote = parse_remote_brief(entry, "");
            let (did_pull, did_conflict) = apply_remote_brief(pool, &cfg.scope, &remote).await?;
            if did_pull {
                pulled += 1;
            }
            if did_conflict {
                conflicts += 1;
            }
        }

        let has_more = body["has_more"].as_bool().unwrap_or_else(|| {
            body["total"]
                .as_u64()
                .map(|total| (offset + batch.len()) < total as usize)
                .unwrap_or(false)
        });
        if !has_more || batch.is_empty() {
            break;
        }
        let next_offset = body["next_offset"]
            .as_u64()
            .map(|v| v as usize)
            .filter(|v| *v > offset)
            .unwrap_or(offset + batch.len());
        offset = next_offset;
    }
    Ok((pulled, conflicts))
}

pub async fn pull_single_brief_if_missing(
    pool: &SqlitePool,
    cfg: &WorkspaceConfig,
    expected_epoch: u64,
    item_key: &str,
) -> Result<(), String> {
    if workspace_epoch() != expected_epoch {
        return Ok(());
    }
    let exists: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM meeting_briefs WHERE workspace_scope = ? AND item_key = ?",
    )
    .bind(&cfg.scope)
    .bind(item_key)
    .fetch_one(pool)
    .await
    .map_err(|e| e.to_string())?;
    if exists > 0 {
        return Ok(());
    }
    let http = http_client(10)?;
    let encoded_key = encode_path_segment(item_key);
    let resp = auth_headers(
        http.get(format!("{}/api/workspace/v1/briefs/{encoded_key}", cfg.url)),
        &cfg.token,
    )
    .send()
    .await
    .map_err(|_| "Workspace brief lookup failed.".to_string())?;
    if workspace_epoch() != expected_epoch {
        return Ok(());
    }
    if resp.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(());
    }
    if !resp.status().is_success() {
        return Err(format!(
            "Workspace brief returned HTTP {}.",
            resp.status().as_u16()
        ));
    }
    let body: Value = resp
        .json()
        .await
        .map_err(|_| "Workspace brief response was unreadable.".to_string())?;
    if workspace_epoch() != expected_epoch {
        return Ok(());
    }
    let remote = parse_remote_brief(&body, item_key);
    let _ = apply_remote_brief(pool, &cfg.scope, &remote).await?;
    Ok(())
}

// ============================================================================
// Workspace Contacts (Case-Sensitive ID Preservation, Zero Same-Name Merging)
// ============================================================================

fn non_empty_trimmed(val: &Value) -> Option<String> {
    val.as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

pub fn parse_workspace_contacts(items: &[Value]) -> Vec<WorkspaceContact> {
    let mut out = Vec::new();
    let mut seen_ids = HashSet::new();
    for item in items {
        // Preserve exact case-sensitive `id`; never collapse distinct same-name people.
        let Some(id) = non_empty_trimmed(&item["id"]) else {
            continue;
        };
        if !seen_ids.insert(id.clone()) {
            continue;
        }
        let Some(display_name) = non_empty_trimmed(&item["display_name"]) else {
            continue;
        };
        let contact_ref = format!("workspace:{id}");
        out.push(WorkspaceContact {
            id,
            display_name,
            email: non_empty_trimmed(&item["email"]),
            company: non_empty_trimmed(&item["company"]),
            phone: non_empty_trimmed(&item["phone"]),
            role: non_empty_trimmed(&item["role"]),
            source: non_empty_trimmed(&item["source"]),
            contact_ref,
        });
    }
    out
}

pub fn filter_workspace_contacts(
    contacts: &[WorkspaceContact],
    query: Option<&str>,
) -> Vec<WorkspaceContact> {
    let raw = query.unwrap_or("").trim();
    if raw.is_empty() {
        return contacts.to_vec();
    }
    let tokens: Vec<String> = raw
        .split_whitespace()
        .map(str::to_lowercase)
        .filter(|t| !t.is_empty())
        .collect();
    if tokens.is_empty() {
        return contacts.to_vec();
    }
    contacts
        .iter()
        .filter(|c| {
            let haystack = format!(
                "{} {} {} {} {}",
                c.display_name,
                c.email.as_deref().unwrap_or(""),
                c.company.as_deref().unwrap_or(""),
                c.phone.as_deref().unwrap_or(""),
                c.role.as_deref().unwrap_or(""),
            )
            .to_lowercase();
            tokens.iter().all(|t| haystack.contains(t))
        })
        .cloned()
        .collect()
}

pub async fn fetch_workspace_contacts_remote(
    cfg: &WorkspaceConfig,
    query: Option<&str>,
) -> Result<WorkspaceContactsSearchResult, String> {
    let http = http_client(15)?;
    let trimmed_q = query.map(str::trim).filter(|s| !s.is_empty());
    let url = match trimmed_q {
        Some(q) => {
            let encoded = url::form_urlencoded::Serializer::new(String::new())
                .append_pair("q", q)
                .finish();
            format!("{}/api/workspace/v1/contacts?{encoded}", cfg.url)
        }
        None => format!("{}/api/workspace/v1/contacts", cfg.url),
    };
    let resp = auth_headers(http.get(url), &cfg.token)
        .send()
        .await
        .map_err(|_| "Workspace contacts connection failed.".to_string())?;
    if !resp.status().is_success() {
        return Err(format!(
            "Workspace contacts returned HTTP {}.",
            resp.status().as_u16()
        ));
    }
    let body: Value = resp
        .json()
        .await
        .map_err(|_| "Workspace contacts response was unreadable.".to_string())?;
    let contacts = body["contacts"]
        .as_array()
        .map(|arr| parse_workspace_contacts(arr))
        .unwrap_or_default();
    let total = body["total"]
        .as_u64()
        .map(|n| n as usize)
        .unwrap_or(contacts.len());
    let updated_at = non_empty_trimmed(&body["updated_at"]);
    let truncated = total > contacts.len();
    Ok(WorkspaceContactsSearchResult {
        contacts,
        total,
        updated_at,
        truncated,
    })
}

async fn search_workspace_contacts_inner(
    cfg: &WorkspaceConfig,
    expected_epoch: u64,
    query: Option<&str>,
) -> WorkspaceContactsSearchResult {
    let cached = {
        let guard = CONTACTS_CACHE.lock().unwrap_or_else(|p| p.into_inner());
        guard
            .as_ref()
            .filter(|c| {
                c.epoch == expected_epoch
                    && c.scope == cfg.scope
                    && c.fetched_at.elapsed() < CONTACTS_CACHE_TTL
            })
            .map(|c| (c.contacts.clone(), c.total, c.updated_at.clone()))
    };

    let (base_contacts, total, updated_at) = if let Some(hit) = cached {
        hit
    } else {
        match fetch_workspace_contacts_remote(cfg, None).await {
            Ok(res) => {
                if workspace_epoch() != expected_epoch {
                    return WorkspaceContactsSearchResult::default();
                }
                *CONTACTS_CACHE.lock().unwrap_or_else(|p| p.into_inner()) = Some(CachedContacts {
                    epoch: expected_epoch,
                    scope: cfg.scope.clone(),
                    fetched_at: Instant::now(),
                    contacts: res.contacts.clone(),
                    total: res.total,
                    updated_at: res.updated_at.clone(),
                });
                (res.contacts, res.total, res.updated_at)
            }
            Err(err) => {
                log::debug!("Workspace contacts fetch skipped: {err}");
                return WorkspaceContactsSearchResult::default();
            }
        }
    };

    let truncated = total > base_contacts.len();
    let trimmed_q = query.map(str::trim).filter(|s| !s.is_empty());
    if truncated {
        if let Some(q) = trimmed_q {
            if let Ok(extra) = fetch_workspace_contacts_remote(cfg, Some(q)).await {
                if workspace_epoch() != expected_epoch {
                    return WorkspaceContactsSearchResult::default();
                }
                let mut seen: HashSet<String> =
                    base_contacts.iter().map(|c| c.id.clone()).collect();
                let mut merged = base_contacts;
                for c in extra.contacts {
                    if seen.insert(c.id.clone()) {
                        merged.push(c);
                    }
                }
                return WorkspaceContactsSearchResult {
                    contacts: filter_workspace_contacts(&merged, Some(q)),
                    total: extra.total.max(total),
                    updated_at: extra.updated_at.or(updated_at),
                    truncated: true,
                };
            }
        }
    }

    if workspace_epoch() != expected_epoch {
        return WorkspaceContactsSearchResult::default();
    }
    WorkspaceContactsSearchResult {
        contacts: filter_workspace_contacts(&base_contacts, trimmed_q),
        total,
        updated_at,
        truncated,
    }
}

// ============================================================================
// Reviewed Transcript Payload & Recording Two-Way Sync
// ============================================================================

#[derive(Debug, Clone)]
pub struct ReviewedTranscriptPayload {
    pub transcript_markdown: Option<String>,
    pub speakers: Vec<Value>,
    pub notes: Option<String>,
    pub brief_key: Option<String>,
    pub participants: Vec<Value>,
    pub duration_seconds: Option<f64>,
    pub recorded_at: Option<String>,
}

#[derive(sqlx::FromRow)]
struct NamedTurnRow {
    speaker: Option<String>,
    at: Option<f64>,
    text: String,
}

#[derive(sqlx::FromRow)]
struct SpeakerStatRow {
    source: String,
    label: String,
    name: Option<String>,
    turns: i64,
}

pub fn format_transcript_markdown(
    turns: &[(Option<String>, Option<f64>, String)],
) -> Option<String> {
    if turns.is_empty() {
        return None;
    }
    let mut out = String::new();
    for (speaker, at, text) in turns {
        let secs = at.unwrap_or(0.0).max(0.0).floor() as u64;
        let hh = secs / 3600;
        let mm = (secs % 3600) / 60;
        let ss = secs % 60;
        let clean_speaker = speaker
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("Speaker")
            .replace([':', '\r', '\n'], " ");
        let clean_text = text
            .split(['\r', '\n'])
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(" ");
        if clean_text.is_empty() {
            continue;
        }
        let _ = writeln!(
            &mut out,
            "{hh:02}:{mm:02}:{ss:02} {clean_speaker}: {clean_text}"
        );
    }
    (!out.is_empty()).then_some(out)
}

pub async fn build_reviewed_transcript_payload(
    pool: &SqlitePool,
    meeting_id: &str,
) -> Result<ReviewedTranscriptPayload, String> {
    let meeting = MeetingsRepository::get(pool, meeting_id)
        .await
        .map_err(|e| e.to_string())?
        .ok_or("Meeting not found.")?;

    let turns: Vec<NamedTurnRow> = sqlx::query_as(
        "SELECT speaker, audio_start_time AS at, transcript AS text
         FROM named_transcripts
         WHERE meeting_id = ?
           AND source = CASE
               WHEN EXISTS(SELECT 1 FROM transcripts WHERE meeting_id = ? AND source = 'final')
               THEN 'final'
               ELSE 'live'
           END
         ORDER BY audio_start_time, sequence",
    )
    .bind(meeting_id)
    .bind(meeting_id)
    .fetch_all(pool)
    .await
    .map_err(|e| e.to_string())?;

    let formatted_turns: Vec<(Option<String>, Option<f64>, String)> = turns
        .into_iter()
        .map(|t| (t.speaker, t.at, t.text))
        .collect();
    let transcript_markdown = format_transcript_markdown(&formatted_turns);

    let speaker_rows: Vec<SpeakerStatRow> = sqlx::query_as(
        "SELECT t.source, t.speaker AS label, n.name, COUNT(*) AS turns
         FROM transcripts t
         LEFT JOIN speaker_names n
           ON (n.meeting_id, n.source, n.label) = (t.meeting_id, t.source, t.speaker)
         WHERE t.meeting_id = ? AND t.speaker IS NOT NULL
         GROUP BY t.source, t.speaker
         ORDER BY t.source, t.speaker",
    )
    .bind(meeting_id)
    .fetch_all(pool)
    .await
    .map_err(|e| e.to_string())?;

    let speakers: Vec<Value> = speaker_rows
        .into_iter()
        .map(|s| {
            let mut obj = serde_json::Map::new();
            obj.insert("source".into(), Value::String(s.source));
            obj.insert("label".into(), Value::String(s.label));
            if let Some(name) = s.name.filter(|n| !n.trim().is_empty()) {
                obj.insert("name".into(), Value::String(name));
            }
            obj.insert("turns".into(), json!(s.turns));
            Value::Object(obj)
        })
        .collect();

    let summary_json: Option<String> = sqlx::query_scalar(
        "SELECT result FROM summary_processes WHERE meeting_id = ? AND lower(COALESCE(status, '')) = 'completed'",
    )
    .bind(meeting_id)
    .fetch_optional(pool)
    .await
    .map_err(|e| e.to_string())?
    .flatten();

    let notes = summary_json
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|v| v["markdown"].as_str().map(str::to_string))
        .filter(|s| !s.trim().is_empty());

    let context = meeting
        .folder_path
        .as_deref()
        .and_then(|folder| RecordingContext::load(Path::new(folder)));
    let mut participants = Vec::new();
    if let Some(event) = context.as_ref().and_then(|c| c.calendar_event.as_ref()) {
        for person in event.organizer.iter().chain(&event.invitees) {
            if !person.name.trim().is_empty() || !person.email.trim().is_empty() {
                participants.push(json!({
                    "name": person.name,
                    "email": person.email,
                }));
            }
        }
    }

    let brief_key = context
        .and_then(|c| c.brief_key)
        .or(sqlx::query_scalar::<_, Option<String>>(
            "SELECT brief_key FROM meeting_reviews WHERE meeting_id = ?",
        )
        .bind(meeting_id)
        .fetch_optional(pool)
        .await
        .ok()
        .flatten()
        .flatten());

    Ok(ReviewedTranscriptPayload {
        transcript_markdown,
        speakers,
        notes,
        brief_key,
        participants,
        duration_seconds: meeting.duration_seconds,
        recorded_at: meeting.created_at,
    })
}

/// Explicit publication consent check for a specific workspace.
/// Personal/unpublished recordings, legacy rows (`workspace_scope = ''`), held/failed rows,
/// and recordings belonging to a different workspace return `Ok(None)`.
pub(crate) async fn recording_publication_consent(
    pool: &SqlitePool,
    meeting_id: &str,
    workspace_scope: &str,
) -> Result<Option<Option<String>>, String> {
    if workspace_scope.trim().is_empty() {
        return Ok(None);
    }
    let row: Option<(Option<String>,)> = sqlx::query_as(
        "SELECT upload_id
         FROM meeting_publications
         WHERE meeting_id = ?
           AND workspace_scope = ?
           AND workspace_scope != ''
           AND state IN ('queued', 'approved', 'uploading', 'processing', 'published', 'linked')",
    )
    .bind(meeting_id)
    .bind(workspace_scope)
    .fetch_optional(pool)
    .await
    .map_err(|e| e.to_string())?;
    Ok(row.map(|(upload_id,)| upload_id))
}

/// Mark a recording dirty for background Workspace Sync ONLY when explicit publication
/// consent exists for `workspace_scope`. Never marks personal/unpublished recordings.
pub async fn mark_recording_dirty_if_consented(
    pool: &SqlitePool,
    workspace_scope: &str,
    meeting_id: &str,
) -> Result<bool, String> {
    if recording_publication_consent(pool, meeting_id, workspace_scope)
        .await?
        .is_none()
    {
        return Ok(false);
    }
    let now = crate::database::now_rfc3339();
    sqlx::query(
        "INSERT INTO workspace_recording_sync (workspace_scope, meeting_id, last_pushed_hash, remote_version, last_remote_version, pending_push, updated_at)
         VALUES (?, ?, '', 0, '', 1, ?)
         ON CONFLICT(workspace_scope, meeting_id) DO UPDATE SET
           pending_push = 1,
           updated_at = excluded.updated_at",
    )
    .bind(workspace_scope)
    .bind(meeting_id)
    .bind(&now)
    .execute(pool)
    .await
    .map_err(|e| e.to_string())?;
    Ok(true)
}

pub fn mark_recording_dirty_and_spawn_sync(app: AppHandle, meeting_id: String) {
    let epoch = workspace_epoch();
    let Some(cfg) = active_config(&app) else {
        return;
    };
    let pool = app.state::<AppState>().db_manager.pool().clone();
    tauri::async_runtime::spawn(async move {
        if workspace_epoch() != epoch {
            return;
        }
        match mark_recording_dirty_if_consented(&pool, &cfg.scope, &meeting_id).await {
            Ok(true) => {
                if let Err(err) =
                    push_recording_to_workspace_for_epoch(&pool, &cfg, &meeting_id, epoch).await
                {
                    log::debug!("Workspace recording push deferred for {meeting_id}: {err}");
                }
            }
            Ok(false) => {}
            Err(err) => {
                log::debug!("Workspace recording consent check skipped for {meeting_id}: {err}");
            }
        }
    });
}

fn unwrap_recording_object(val: &Value) -> &Value {
    val.get("current")
        .filter(|v| v.is_object())
        .or_else(|| val.get("recording").filter(|v| v.is_object()))
        .unwrap_or(val)
}

fn parse_recording_version(val: &Value) -> Option<i64> {
    let inner = unwrap_recording_object(val);
    inner["version"]
        .as_i64()
        .or_else(|| {
            inner["version"]
                .as_u64()
                .and_then(|v| i64::try_from(v).ok())
        })
        .or_else(|| {
            inner["version"]
                .as_str()
                .and_then(|s| s.trim().parse::<i64>().ok())
        })
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct LocalRecordingBaseline {
    title: String,
    notes: Option<String>,
    speaker_names: HashMap<(String, String), Option<String>>,
}

async fn capture_local_recording_baseline(
    pool: &SqlitePool,
    meeting_id: &str,
) -> Result<Option<(String, LocalRecordingBaseline)>, String> {
    let Some(meeting) = MeetingsRepository::get(pool, meeting_id)
        .await
        .map_err(|e| e.to_string())?
    else {
        return Ok(None);
    };
    let payload = build_reviewed_transcript_payload(pool, meeting_id).await?;
    let mut speaker_names = HashMap::new();
    for spk in &payload.speakers {
        if let (Some(src), Some(lbl)) = (spk["source"].as_str(), spk["label"].as_str()) {
            speaker_names.insert(
                (src.to_string(), lbl.to_string()),
                spk["name"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string),
            );
        }
    }
    Ok(Some((
        meeting.status,
        LocalRecordingBaseline {
            title: meeting.title,
            notes: payload.notes,
            speaker_names,
        },
    )))
}

async fn apply_remote_recording_edits(
    pool: &SqlitePool,
    meeting_id: &str,
    meeting_title: &str,
    record: &Value,
    baseline: Option<&LocalRecordingBaseline>,
) -> Result<bool, String> {
    let now = crate::database::now_rfc3339();
    let mut changed = false;

    if let Some(title) = record["title"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let local_title_unchanged = baseline.is_none_or(|b| b.title == meeting_title);
        if local_title_unchanged && title != meeting_title {
            let expected_title = baseline.map_or(meeting_title, |b| b.title.as_str());
            let res = sqlx::query(
                "UPDATE meetings SET title = ?, updated_at = ?, auto_title = 0 WHERE id = ? AND title = ?",
            )
            .bind(title)
            .bind(&now)
            .bind(meeting_id)
            .bind(expected_title)
            .execute(pool)
            .await
            .map_err(|e| e.to_string())?;
            if res.rows_affected() > 0 {
                changed = true;
            }
        }
    }

    let summary_row: Option<(Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT lower(COALESCE(status, '')), result FROM summary_processes WHERE meeting_id = ?",
    )
    .bind(meeting_id)
    .fetch_optional(pool)
    .await
    .map_err(|e| e.to_string())?;
    let summary_status = summary_row.as_ref().and_then(|(s, _)| s.as_deref());
    let current_local_notes = summary_row
        .as_ref()
        .and_then(|(_, res)| res.as_deref())
        .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
        .and_then(|v| v["markdown"].as_str().map(str::to_string))
        .filter(|s| !s.trim().is_empty());

    if summary_status != Some("pending") {
        let remote_md = record["summary_markdown"]
            .as_str()
            .or_else(|| record["markdown"].as_str())
            .or_else(|| record["notes"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let local_notes_unchanged =
            baseline.is_none_or(|b| b.notes.as_deref() == current_local_notes.as_deref());
        if local_notes_unchanged {
            if let Some(md) = remote_md {
                let result = sqlx::query(
                    "INSERT INTO summary_processes (meeting_id, status, result, created_at, updated_at)
                     VALUES (?, 'completed', ?, ?, ?)
                     ON CONFLICT(meeting_id) DO UPDATE SET
                       result = excluded.result,
                       status = 'completed',
                       updated_at = excluded.updated_at
                     WHERE lower(COALESCE(summary_processes.status, '')) != 'pending'
                       AND COALESCE(summary_processes.result, '') != excluded.result",
                )
                .bind(meeting_id)
                .bind(json!({ "markdown": md }).to_string())
                .bind(&now)
                .bind(&now)
                .execute(pool)
                .await
                .map_err(|e| e.to_string())?;
                if result.rows_affected() > 0 {
                    changed = true;
                }
            }
        }
    }

    if let Some(speakers) = record["speakers"].as_array() {
        for spk in speakers {
            let Some(source) = spk["source"]
                .as_str()
                .filter(|s| *s == "live" || *s == "final")
            else {
                continue;
            };
            let Some(label) = spk["label"].as_str().filter(|s| !s.trim().is_empty()) else {
                continue;
            };
            let Some(name) = spk["name"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            if let Some(base) = baseline {
                let current_name: Option<String> = sqlx::query_scalar(
                    "SELECT name FROM speaker_names WHERE meeting_id = ? AND source = ? AND label = ?",
                )
                .bind(meeting_id)
                .bind(source)
                .bind(label)
                .fetch_optional(pool)
                .await
                .map_err(|e| e.to_string())?
                .filter(|s: &String| !s.trim().is_empty());
                let base_name = base
                    .speaker_names
                    .get(&(source.to_string(), label.to_string()))
                    .and_then(|opt| opt.as_deref());
                if current_name.as_deref() != base_name {
                    continue;
                }
            }
            let exists: i64 = sqlx::query_scalar(
                "SELECT COUNT(*) FROM transcripts WHERE meeting_id = ? AND source = ? AND speaker = ?",
            )
            .bind(meeting_id)
            .bind(source)
            .bind(label)
            .fetch_one(pool)
            .await
            .map_err(|e| e.to_string())?;
            if exists > 0 {
                let result = sqlx::query(
                    "INSERT INTO speaker_names (meeting_id, source, label, name, evidence, manual)
                     VALUES (?, ?, ?, ?, 'Workspace edit', 1)
                     ON CONFLICT(meeting_id, source, label) DO UPDATE SET
                       name = excluded.name,
                       evidence = excluded.evidence,
                       manual = 1
                     WHERE speaker_names.name != excluded.name",
                )
                .bind(meeting_id)
                .bind(source)
                .bind(label)
                .bind(name)
                .execute(pool)
                .await
                .map_err(|e| e.to_string())?;
                if result.rows_affected() > 0 {
                    changed = true;
                }
            }
        }
    }

    Ok(changed)
}

async fn fetch_remote_recording_record(
    http: &reqwest::Client,
    cfg: &WorkspaceConfig,
    meeting_id: &str,
) -> Result<Option<Value>, String> {
    let encoded_id = encode_path_segment(meeting_id);
    let resp = auth_headers(
        http.get(format!(
            "{}/api/workspace/v1/recordings/{encoded_id}",
            cfg.url
        )),
        &cfg.token,
    )
    .send()
    .await
    .map_err(|_| "Workspace recording readback failed.".to_string())?;
    if resp.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let raw = resp.text().await.unwrap_or_default();
        return Err(sanitize_http_error(status, &raw, &cfg.token));
    }
    let record: Value = resp
        .json()
        .await
        .map_err(|_| "Workspace recording response was unreadable.".to_string())?;
    Ok(Some(record))
}

async fn build_recording_put_body(
    pool: &SqlitePool,
    meeting_id: &str,
    upload_id: Option<String>,
    expected_version: i64,
) -> Result<Option<(Value, String, LocalRecordingBaseline)>, String> {
    let Some(meeting) = MeetingsRepository::get(pool, meeting_id)
        .await
        .map_err(|e| e.to_string())?
    else {
        return Ok(None);
    };
    if meeting.status == "recording" {
        return Ok(None);
    }
    let payload = build_reviewed_transcript_payload(pool, meeting_id).await?;
    let mut speaker_names = HashMap::new();
    for spk in &payload.speakers {
        if let (Some(src), Some(lbl)) = (spk["source"].as_str(), spk["label"].as_str()) {
            speaker_names.insert(
                (src.to_string(), lbl.to_string()),
                spk["name"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string),
            );
        }
    }
    let baseline = LocalRecordingBaseline {
        title: meeting.title.clone(),
        notes: payload.notes.clone(),
        speaker_names,
    };
    let created_at = payload
        .recorded_at
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(str::to_string)
        .unwrap_or_else(crate::database::now_rfc3339);
    let duration_seconds = payload.duration_seconds.unwrap_or(0.0).max(0.0);
    let body = json!({
        "id": meeting.id,
        "meeting_id": meeting.id,
        "publication_id": upload_id,
        "upload_id": upload_id,
        "expected_version": expected_version,
        "pending_client_sync": false,
        "title": meeting.title,
        "status": meeting.status,
        "created_at": created_at,
        "recorded_at": payload.recorded_at,
        "duration_seconds": duration_seconds,
        "brief_key": payload.brief_key,
        "participants": payload.participants,
        "summary_markdown": payload.notes,
        "markdown": payload.notes.clone().unwrap_or_default(),
        "notes": payload.notes,
        "transcript_markdown": payload.transcript_markdown,
        "speakers": payload.speakers,
    });
    let hash = content_sha256(&body.to_string());
    Ok(Some((body, hash, baseline)))
}

#[allow(clippy::too_many_arguments)]
async fn recover_recording_from_conflict(
    pool: &SqlitePool,
    http: &reqwest::Client,
    cfg: &WorkspaceConfig,
    meeting_id: &str,
    expected_epoch: u64,
    conflict_body: &Value,
    fallback_version: i64,
    baseline: &LocalRecordingBaseline,
) -> Result<Option<i64>, String> {
    if workspace_epoch() != expected_epoch {
        return Ok(None);
    }
    // P0 #1: Re-verify publication consent BEFORE issuing any follow-up GET on 409 conflict.
    if recording_publication_consent(pool, meeting_id, &cfg.scope)
        .await?
        .is_none()
    {
        return Ok(None);
    }
    // Always fetch the authoritative remote recording FIRST (never letting local `pending_push`
    // block readback!), falling back to the 409 response's embedded `current` payload if needed.
    let remote_val = match fetch_remote_recording_record(http, cfg, meeting_id).await {
        Ok(Some(rec)) => rec,
        _ => conflict_body.clone(),
    };
    if workspace_epoch() != expected_epoch {
        return Ok(None);
    }
    // Re-verify consent AFTER network I/O before mutating local SQLite or retrying.
    if recording_publication_consent(pool, meeting_id, &cfg.scope)
        .await?
        .is_none()
    {
        return Ok(None);
    }
    let record = unwrap_recording_object(&remote_val);
    let parsed_version = parse_recording_version(&remote_val).unwrap_or(fallback_version);
    let stored_remote_version: i64 = sqlx::query_scalar(
        "SELECT remote_version FROM workspace_recording_sync WHERE workspace_scope = ? AND meeting_id = ?",
    )
    .bind(&cfg.scope)
    .bind(meeting_id)
    .fetch_optional(pool)
    .await
    .map_err(|e| e.to_string())?
    .unwrap_or(0);
    let fresh_version = parsed_version
        .max(fallback_version)
        .max(stored_remote_version);

    let Some(meeting) = MeetingsRepository::get(pool, meeting_id)
        .await
        .map_err(|e| e.to_string())?
    else {
        return Ok(None);
    };
    if parsed_version >= stored_remote_version {
        let _ =
            apply_remote_recording_edits(pool, meeting_id, &meeting.title, record, Some(baseline))
                .await?;
    }

    let now = crate::database::now_rfc3339();
    let version_str = fresh_version.to_string();
    sqlx::query(
        "INSERT INTO workspace_recording_sync (workspace_scope, meeting_id, last_pushed_hash, remote_version, last_remote_version, pending_push, updated_at)
         VALUES (?, ?, '', ?, ?, 1, ?)
         ON CONFLICT(workspace_scope, meeting_id) DO UPDATE SET
           remote_version = MAX(workspace_recording_sync.remote_version, excluded.remote_version),
           last_remote_version = CASE
             WHEN excluded.remote_version >= workspace_recording_sync.remote_version THEN excluded.last_remote_version
             ELSE workspace_recording_sync.last_remote_version
           END,
           pending_push = 1,
           updated_at = excluded.updated_at",
    )
    .bind(&cfg.scope)
    .bind(meeting_id)
    .bind(fresh_version)
    .bind(&version_str)
    .bind(&now)
    .execute(pool)
    .await
    .map_err(|e| e.to_string())?;

    Ok(Some(fresh_version))
}

pub async fn push_recording_to_workspace(
    pool: &SqlitePool,
    cfg: &WorkspaceConfig,
    meeting_id: &str,
) -> Result<bool, String> {
    push_recording_to_workspace_for_epoch(pool, cfg, meeting_id, workspace_epoch()).await
}

pub async fn push_recording_to_workspace_for_epoch(
    pool: &SqlitePool,
    cfg: &WorkspaceConfig,
    meeting_id: &str,
    expected_epoch: u64,
) -> Result<bool, String> {
    if workspace_epoch() != expected_epoch {
        return Ok(false);
    }

    let mut current_remote_version: i64 = sqlx::query_scalar(
        "SELECT remote_version
         FROM workspace_recording_sync
         WHERE workspace_scope = ? AND meeting_id = ?",
    )
    .bind(&cfg.scope)
    .bind(meeting_id)
    .fetch_optional(pool)
    .await
    .map_err(|e| e.to_string())?
    .unwrap_or(0);

    let http = http_client(20)?;
    let encoded_id = encode_path_segment(meeting_id);

    for attempt in 0..2usize {
        if workspace_epoch() != expected_epoch {
            return Ok(false);
        }
        // P0 #1: Re-check explicit publication consent on EVERY attempt (including conflict retry)
        // so revoking/holding consent mid-flight immediately halts any subsequent PUT.
        let Some(upload_id) = recording_publication_consent(pool, meeting_id, &cfg.scope).await?
        else {
            return Ok(false);
        };
        let Some((body, hash, baseline)) =
            build_recording_put_body(pool, meeting_id, upload_id, current_remote_version).await?
        else {
            return Ok(false);
        };

        let resp = auth_headers(
            http.put(format!(
                "{}/api/workspace/v1/recordings/{encoded_id}",
                cfg.url
            )),
            &cfg.token,
        )
        .json(&body)
        .send()
        .await
        .map_err(|_| "Workspace recording sync connection failed.".to_string())?;

        if workspace_epoch() != expected_epoch {
            return Ok(false);
        }

        if resp.status() == reqwest::StatusCode::CONFLICT && attempt == 0 {
            let conflict_body: Value = resp.json().await.unwrap_or(Value::Null);
            let Some(fresh_version) = recover_recording_from_conflict(
                pool,
                &http,
                cfg,
                meeting_id,
                expected_epoch,
                &conflict_body,
                current_remote_version,
                &baseline,
            )
            .await?
            else {
                return Ok(false);
            };
            current_remote_version = fresh_version;
            continue;
        }

        if !resp.status().is_success() {
            let status = resp.status().as_u16();
            let raw = resp.text().await.unwrap_or_default();
            return Err(sanitize_http_error(status, &raw, &cfg.token));
        }

        let resp_json: Value = resp.json().await.unwrap_or(Value::Null);
        if workspace_epoch() != expected_epoch {
            return Ok(false);
        }
        let new_version = parse_recording_version(&resp_json).unwrap_or(current_remote_version + 1);
        let remote_version_str = resp_json["version"]
            .as_str()
            .map(str::to_string)
            .or_else(|| resp_json["updated_at"].as_str().map(str::to_string))
            .unwrap_or_else(|| new_version.to_string());
        // Preserve `pending_push = 1` if local title, notes, or speaker names changed while PUT was in flight.
        let local_unchanged = capture_local_recording_baseline(pool, meeting_id)
            .await?
            .is_some_and(|(_, current)| current == baseline);
        let next_pending_push: i64 = if local_unchanged { 0 } else { 1 };
        let now = crate::database::now_rfc3339();
        sqlx::query(
            "INSERT INTO workspace_recording_sync (workspace_scope, meeting_id, last_pushed_hash, remote_version, last_remote_version, pending_push, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(workspace_scope, meeting_id) DO UPDATE SET
               last_pushed_hash = excluded.last_pushed_hash,
               remote_version = MAX(workspace_recording_sync.remote_version, excluded.remote_version),
               last_remote_version = CASE
                 WHEN excluded.remote_version >= workspace_recording_sync.remote_version THEN excluded.last_remote_version
                 ELSE workspace_recording_sync.last_remote_version
               END,
               pending_push = excluded.pending_push,
               updated_at = excluded.updated_at",
        )
        .bind(&cfg.scope)
        .bind(meeting_id)
        .bind(&hash)
        .bind(new_version)
        .bind(&remote_version_str)
        .bind(next_pending_push)
        .bind(&now)
        .execute(pool)
        .await
        .map_err(|e| e.to_string())?;
        return Ok(true);
    }

    Err("Workspace recording sync conflicted twice.".into())
}

pub async fn pull_recording_from_workspace(
    pool: &SqlitePool,
    cfg: &WorkspaceConfig,
    meeting_id: &str,
) -> Result<bool, String> {
    pull_recording_from_workspace_for_epoch(pool, cfg, meeting_id, workspace_epoch()).await
}

pub async fn pull_recording_from_workspace_for_epoch(
    pool: &SqlitePool,
    cfg: &WorkspaceConfig,
    meeting_id: &str,
    expected_epoch: u64,
) -> Result<bool, String> {
    if workspace_epoch() != expected_epoch {
        return Ok(false);
    }
    // P0 #1: Never sync or pull recordings without explicit publication consent for THIS workspace.
    if recording_publication_consent(pool, meeting_id, &cfg.scope)
        .await?
        .is_none()
    {
        return Ok(false);
    }
    let Some((meeting_status, baseline)) =
        capture_local_recording_baseline(pool, meeting_id).await?
    else {
        return Ok(false);
    };
    if meeting_status == "recording" {
        return Ok(false);
    }
    let sync_row: Option<(i64, String, i64)> = sqlx::query_as(
        "SELECT remote_version, last_remote_version, pending_push
         FROM workspace_recording_sync
         WHERE workspace_scope = ? AND meeting_id = ?",
    )
    .bind(&cfg.scope)
    .bind(meeting_id)
    .fetch_optional(pool)
    .await
    .map_err(|e| e.to_string())?;
    let (local_remote_version, last_remote_version_str, local_pending_push) =
        sync_row.unwrap_or((0, String::new(), 0));

    let http = http_client(15)?;
    let Some(raw_record) = fetch_remote_recording_record(&http, cfg, meeting_id).await? else {
        return Ok(false);
    };
    if workspace_epoch() != expected_epoch {
        return Ok(false);
    }
    let record = unwrap_recording_object(&raw_record);
    let parsed_remote_ver = parse_recording_version(&raw_record);
    let pending_client_sync = record["pending_client_sync"].as_bool().unwrap_or(false);
    let remote_version_str = record["version"]
        .as_str()
        .map(str::to_string)
        .or_else(|| parsed_remote_ver.map(|v| v.to_string()))
        .or_else(|| record["updated_at"].as_str().map(str::to_string))
        .unwrap_or_else(|| content_sha256(&record.to_string()));

    // P1 #2: NEVER let local `pending_push` block readback when remote has `pending_client_sync`
    // or a newer `version > local_remote_version`!
    let remote_is_newer = parsed_remote_ver.is_some_and(|v| v > local_remote_version);
    let should_apply = if pending_client_sync || remote_is_newer {
        true
    } else if local_pending_push != 0 || parsed_remote_ver.is_some() {
        false
    } else {
        last_remote_version_str.is_empty() || remote_version_str != last_remote_version_str
    };

    if recording_publication_consent(pool, meeting_id, &cfg.scope)
        .await?
        .is_none()
    {
        return Ok(false);
    }

    // Re-read current local state AFTER network I/O even when remote did not advance, so
    // concurrent local edits made while an equal-version GET was in flight still mark pending_push = 1.
    let Some((latest_status, latest_baseline)) =
        capture_local_recording_baseline(pool, meeting_id).await?
    else {
        return Ok(false);
    };
    if latest_status == "recording" {
        return Ok(false);
    }
    let local_changed_during_get = latest_baseline != baseline;
    if !should_apply {
        if local_changed_during_get {
            let now = crate::database::now_rfc3339();
            sqlx::query(
                "INSERT INTO workspace_recording_sync (workspace_scope, meeting_id, last_pushed_hash, remote_version, last_remote_version, pending_push, updated_at)
                 VALUES (?, ?, '', ?, ?, 1, ?)
                 ON CONFLICT(workspace_scope, meeting_id) DO UPDATE SET
                   pending_push = 1,
                   updated_at = excluded.updated_at",
            )
            .bind(&cfg.scope)
            .bind(meeting_id)
            .bind(local_remote_version)
            .bind(&last_remote_version_str)
            .bind(&now)
            .execute(pool)
            .await
            .map_err(|e| e.to_string())?;
        }
        return Ok(false);
    }

    let changed = apply_remote_recording_edits(
        pool,
        meeting_id,
        &latest_baseline.title,
        record,
        Some(&baseline),
    )
    .await?;
    let next_remote_version = parsed_remote_ver
        .map(|v| v.max(local_remote_version))
        .unwrap_or(local_remote_version);
    let next_pending_push: i64 = if local_pending_push != 0 || local_changed_during_get {
        1
    } else {
        0
    };
    let now = crate::database::now_rfc3339();
    sqlx::query(
        "INSERT INTO workspace_recording_sync (workspace_scope, meeting_id, last_pushed_hash, remote_version, last_remote_version, pending_push, updated_at)
         VALUES (?, ?, '', ?, ?, ?, ?)
         ON CONFLICT(workspace_scope, meeting_id) DO UPDATE SET
           remote_version = MAX(workspace_recording_sync.remote_version, excluded.remote_version),
           last_remote_version = CASE
             WHEN excluded.remote_version >= workspace_recording_sync.remote_version THEN excluded.last_remote_version
             ELSE workspace_recording_sync.last_remote_version
           END,
           pending_push = MAX(workspace_recording_sync.pending_push, excluded.pending_push),
           updated_at = excluded.updated_at",
    )
    .bind(&cfg.scope)
    .bind(meeting_id)
    .bind(next_remote_version)
    .bind(&remote_version_str)
    .bind(next_pending_push)
    .bind(&now)
    .execute(pool)
    .await
    .map_err(|e| e.to_string())?;

    Ok(changed || pending_client_sync || remote_is_newer)
}

pub async fn sync_pending_recordings(
    pool: &SqlitePool,
    cfg: &WorkspaceConfig,
) -> Result<usize, String> {
    sync_pending_recordings_for_epoch(pool, cfg, workspace_epoch()).await
}

async fn sync_pending_recordings_for_epoch(
    pool: &SqlitePool,
    cfg: &WorkspaceConfig,
    expected_epoch: u64,
) -> Result<usize, String> {
    if workspace_epoch() != expected_epoch || cfg.scope.trim().is_empty() {
        return Ok(0);
    }
    let dirty: Vec<String> = sqlx::query_scalar(
        "SELECT s.meeting_id
         FROM workspace_recording_sync s
         JOIN meeting_publications p
           ON p.meeting_id = s.meeting_id
          AND p.workspace_scope = s.workspace_scope
         WHERE s.workspace_scope = ?
           AND s.workspace_scope != ''
           AND s.pending_push = 1
           AND p.state IN ('queued', 'approved', 'uploading', 'processing', 'published', 'linked')
         ORDER BY s.updated_at ASC
         LIMIT 10",
    )
    .bind(&cfg.scope)
    .fetch_all(pool)
    .await
    .map_err(|e| e.to_string())?;

    let mut synced = 0usize;
    for id in dirty {
        if workspace_epoch() != expected_epoch {
            return Ok(synced);
        }
        if push_recording_to_workspace_for_epoch(pool, cfg, &id, expected_epoch)
            .await
            .unwrap_or(false)
        {
            synced += 1;
        }
    }

    let recent_published: Vec<String> = sqlx::query_scalar(
        "SELECT p.meeting_id
         FROM meeting_publications p
         JOIN meetings m ON m.id = p.meeting_id
         WHERE m.status IN ('stopped', 'interrupted')
           AND p.workspace_scope = ?
           AND p.workspace_scope != ''
           AND p.state IN ('uploading', 'processing', 'published', 'linked')
         ORDER BY m.created_at DESC
         LIMIT 5",
    )
    .bind(&cfg.scope)
    .fetch_all(pool)
    .await
    .unwrap_or_default();

    for id in recent_published {
        if workspace_epoch() != expected_epoch {
            return Ok(synced);
        }
        if pull_recording_from_workspace_for_epoch(pool, cfg, &id, expected_epoch)
            .await
            .unwrap_or(false)
        {
            synced += 1;
        }
    }

    Ok(synced)
}

// ============================================================================
// Live Recording Heartbeat (`PUT /live` & serialized retried `DELETE /live`)
// ============================================================================

#[derive(sqlx::FromRow)]
struct LiveTranscriptRow {
    speaker: Option<String>,
    transcript: String,
    audio_start_time: Option<f64>,
    audio_end_time: Option<f64>,
    timestamp: Option<String>,
    sequence: Option<i64>,
}

pub async fn load_recent_live_turns(
    pool: &SqlitePool,
    meeting_id: &str,
    limit: i64,
) -> Vec<LiveTurnPayload> {
    let rows: Vec<LiveTranscriptRow> = sqlx::query_as(
        "SELECT speaker, transcript, audio_start_time, audio_end_time, timestamp, sequence
         FROM named_transcripts
         WHERE meeting_id = ? AND source = 'live'
         ORDER BY COALESCE(sequence, 0) DESC, audio_start_time DESC
         LIMIT ?",
    )
    .bind(meeting_id)
    .bind(limit)
    .fetch_all(pool)
    .await
    .unwrap_or_default();

    rows.into_iter()
        .rev()
        .enumerate()
        .map(|(idx, r)| LiveTurnPayload {
            seq: r.sequence.unwrap_or(idx as i64 + 1),
            speaker: r
                .speaker
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| "Speaker".into()),
            text: r.transcript,
            source: "live".into(),
            audio_start_time: r.audio_start_time,
            audio_end_time: r.audio_end_time,
            timestamp: r.timestamp,
        })
        .collect()
}

async fn send_live_heartbeat_once(
    cfg: &WorkspaceConfig,
    info: &LiveHeartbeatInfo,
    seq: u64,
    turns: &[LiveTurnPayload],
) -> Result<(), String> {
    let http = http_client(10)?;
    let now = crate::database::now_rfc3339();
    let elapsed_seconds = chrono::DateTime::parse_from_rfc3339(&info.started_at)
        .ok()
        .map(|s| {
            (chrono::Utc::now()
                .signed_duration_since(s.to_utc())
                .num_seconds())
            .max(0)
        })
        .unwrap_or(0);
    let body = json!({
        "seq": seq,
        "meeting_id": info.meeting_id,
        "title": info.title,
        "status": if info.paused { "paused" } else { "recording" },
        "started_at": info.started_at,
        "elapsed_seconds": elapsed_seconds,
        "brief_key": info.brief_key,
        "mode": info.mode,
        "speakers": info.participants,
        "participants": info.participants,
        "recent_lines": turns,
        "turns": turns,
        "ttl_seconds": 90,
        "updated_at": now,
    });
    let resp = auth_headers(
        http.put(format!("{}/api/workspace/v1/live", cfg.url)),
        &cfg.token,
    )
    .json(&body)
    .send()
    .await
    .map_err(|_| "Workspace live heartbeat failed.".to_string())?;
    if !resp.status().is_success() {
        return Err(format!(
            "Workspace live heartbeat returned HTTP {}.",
            resp.status().as_u16()
        ));
    }
    Ok(())
}

pub async fn clear_live_remote_for_config(cfg: &WorkspaceConfig) -> Result<(), String> {
    clear_live_remote_with_retry(cfg, LIVE_DELETE_RETRY_ATTEMPTS, LIVE_DELETE_RETRY_BACKOFF).await
}

pub async fn clear_live_remote_with_retry(
    cfg: &WorkspaceConfig,
    max_attempts: usize,
    base_backoff: Duration,
) -> Result<(), String> {
    let attempts = max_attempts.max(1);
    let http = http_client(5)?;
    let mut last_err = String::new();
    for attempt in 0..attempts {
        match auth_headers(
            http.delete(format!("{}/api/workspace/v1/live", cfg.url)),
            &cfg.token,
        )
        .send()
        .await
        {
            Ok(resp) => {
                let status = resp.status();
                if status.is_success() || status == reqwest::StatusCode::NOT_FOUND {
                    return Ok(());
                }
                last_err = format!("Workspace live DELETE returned HTTP {}.", status.as_u16());
                let retryable =
                    status.is_server_error() || status == reqwest::StatusCode::TOO_MANY_REQUESTS;
                if !retryable {
                    return Err(last_err);
                }
            }
            Err(_) => {
                last_err = "Workspace live clear failed.".to_string();
            }
        }
        if attempt + 1 < attempts && !base_backoff.is_zero() {
            tokio::time::sleep(base_backoff * (attempt as u32 + 1)).await;
        }
    }
    Err(last_err)
}

fn spawn_live_task(fut: impl std::future::Future<Output = ()> + Send + 'static) {
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        handle.spawn(fut);
    } else {
        tauri::async_runtime::spawn(fut);
    }
}

pub struct LiveHeartbeatStartOptions {
    pub interval: Duration,
    pub retry_backoff: Duration,
    pub epoch_reader: Arc<dyn Fn() -> u64 + Send + Sync>,
}

impl Default for LiveHeartbeatStartOptions {
    fn default() -> Self {
        Self {
            interval: LIVE_HEARTBEAT_INTERVAL,
            retry_backoff: LIVE_DELETE_RETRY_BACKOFF,
            epoch_reader: Arc::new(workspace_epoch),
        }
    }
}

impl LiveHeartbeatController {
    pub fn start_with_options(
        &self,
        cfg: WorkspaceConfig,
        epoch: u64,
        info: LiveHeartbeatInfo,
        pool: Option<SqlitePool>,
        options: LiveHeartbeatStartOptions,
    ) -> u64 {
        let LiveHeartbeatStartOptions {
            interval,
            retry_backoff,
            epoch_reader,
        } = options;
        let gen = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        let cancel = CancellationToken::new();
        let prev = {
            let mut slot = self.active.lock().unwrap_or_else(|p| p.into_inner());
            let prev = slot.take();
            if let Some(p) = &prev {
                p.cancel.cancel();
            }
            *slot = Some(LiveSession {
                generation: gen,
                epoch,
                cfg,
                info,
                seq: 0,
                cancel: cancel.clone(),
                pool,
                retry_backoff,
                epoch_reader: epoch_reader.clone(),
            });
            prev
        };

        let active = self.active.clone();
        let io_lock = self.io_lock.clone();
        let generation = self.generation.clone();
        spawn_live_task(async move {
            // If an earlier session existed on a different workspace, clean it up cleanly first.
            if let Some(old) = prev {
                let _io = io_lock.lock().await;
                let _ = clear_live_remote_with_retry(
                    &old.cfg,
                    LIVE_DELETE_RETRY_ATTEMPTS,
                    old.retry_backoff,
                )
                .await;
            }
            loop {
                if generation.load(Ordering::SeqCst) != gen || cancel.is_cancelled() {
                    break;
                }
                if epoch_reader() != epoch {
                    let stale = {
                        let mut slot = active.lock().unwrap_or_else(|p| p.into_inner());
                        if slot.as_ref().is_some_and(|s| s.generation == gen) {
                            generation.fetch_add(1, Ordering::SeqCst);
                            slot.take()
                        } else {
                            None
                        }
                    };
                    if let Some(session) = stale {
                        session.cancel.cancel();
                        let _io = io_lock.lock().await;
                        let _ = clear_live_remote_with_retry(
                            &session.cfg,
                            LIVE_DELETE_RETRY_ATTEMPTS,
                            session.retry_backoff,
                        )
                        .await;
                    }
                    break;
                }

                // Serialize every PUT behind `io_lock` and re-check generation/epoch AFTER acquiring it
                // so a delayed PUT can NEVER land after stop/discard/unpublish/disconnect's DELETE.
                {
                    let _io = io_lock.lock().await;
                    if generation.load(Ordering::SeqCst) != gen || cancel.is_cancelled() {
                        break;
                    }
                    if epoch_reader() != epoch {
                        let stale = {
                            let mut slot = active.lock().unwrap_or_else(|p| p.into_inner());
                            if slot.as_ref().is_some_and(|s| s.generation == gen) {
                                generation.fetch_add(1, Ordering::SeqCst);
                                slot.take()
                            } else {
                                None
                            }
                        };
                        if let Some(session) = stale {
                            session.cancel.cancel();
                            let _ = clear_live_remote_with_retry(
                                &session.cfg,
                                LIVE_DELETE_RETRY_ATTEMPTS,
                                session.retry_backoff,
                            )
                            .await;
                        }
                        break;
                    }
                    let snapshot = {
                        let mut slot = active.lock().unwrap_or_else(|p| p.into_inner());
                        slot.as_mut().filter(|s| s.generation == gen).map(|s| {
                            s.seq += 1;
                            (s.cfg.clone(), s.info.clone(), s.seq, s.pool.clone())
                        })
                    };
                    let Some((session_cfg, session_info, seq, session_pool)) = snapshot else {
                        break;
                    };
                    let turns = match session_pool {
                        Some(p) => load_recent_live_turns(&p, &session_info.meeting_id, 30).await,
                        None => Vec::new(),
                    };
                    if let Err(err) =
                        send_live_heartbeat_once(&session_cfg, &session_info, seq, &turns).await
                    {
                        log::debug!("Workspace live heartbeat skipped: {err}");
                    }
                }

                tokio::select! {
                    _ = cancel.cancelled() => break,
                    _ = tokio::time::sleep(interval) => {}
                }
            }
        });
        gen
    }

    pub fn set_paused(&self, paused: bool) {
        let target_gen = {
            let mut slot = self.active.lock().unwrap_or_else(|p| p.into_inner());
            let Some(session) = slot.as_mut() else {
                return;
            };
            if (session.epoch_reader)() != session.epoch {
                return;
            }
            session.info.paused = paused;
            session.generation
        };
        let active = self.active.clone();
        let io_lock = self.io_lock.clone();
        let generation = self.generation.clone();
        spawn_live_task(async move {
            let _io = io_lock.lock().await;
            if generation.load(Ordering::SeqCst) != target_gen {
                return;
            }
            let snapshot = {
                let mut slot = active.lock().unwrap_or_else(|p| p.into_inner());
                slot.as_mut()
                    .filter(|s| s.generation == target_gen && (s.epoch_reader)() == s.epoch)
                    .map(|s| {
                        s.seq += 1;
                        (s.cfg.clone(), s.info.clone(), s.seq, s.pool.clone())
                    })
            };
            let Some((session_cfg, session_info, seq, session_pool)) = snapshot else {
                return;
            };
            let turns = match session_pool {
                Some(p) => load_recent_live_turns(&p, &session_info.meeting_id, 30).await,
                None => Vec::new(),
            };
            let _ = send_live_heartbeat_once(&session_cfg, &session_info, seq, &turns).await;
        });
    }

    /// Increment `generation` FIRST, drain any in-flight `PUT` behind `io_lock`,
    /// and send retried `DELETE /api/workspace/v1/live` to the ORIGINAL session target.
    pub async fn stop_and_clear(&self) -> Result<(), String> {
        self.generation.fetch_add(1, Ordering::SeqCst);
        let prev = {
            let mut slot = self.active.lock().unwrap_or_else(|p| p.into_inner());
            let prev = slot.take();
            if let Some(p) = &prev {
                p.cancel.cancel();
            }
            prev
        };
        let _io = self.io_lock.lock().await;
        let Some(session) = prev else {
            return Ok(());
        };
        clear_live_remote_with_retry(
            &session.cfg,
            LIVE_DELETE_RETRY_ATTEMPTS,
            session.retry_backoff,
        )
        .await
    }
}

pub fn start_live_heartbeat_for_config(
    app: &AppHandle,
    cfg: WorkspaceConfig,
    epoch: u64,
    info: LiveHeartbeatInfo,
) {
    if workspace_epoch() != epoch {
        return;
    }
    let pool = app.state::<AppState>().db_manager.pool().clone();
    LIVE_CONTROLLER.start_with_options(
        cfg,
        epoch,
        info,
        Some(pool),
        LiveHeartbeatStartOptions::default(),
    );
}

pub fn start_live_heartbeat(app: &AppHandle, info: LiveHeartbeatInfo) {
    let epoch = workspace_epoch();
    let Some(cfg) = active_config(app) else {
        return;
    };
    start_live_heartbeat_for_config(app, cfg, epoch, info);
}

pub fn set_live_heartbeat_paused(paused: bool) {
    LIVE_CONTROLLER.set_paused(paused);
}

/// Cancel any active live heartbeat, wait for any in-flight PUT to drain, AND send retried
/// `DELETE /api/workspace/v1/live` against the ORIGINAL session target.
/// Always awaited on recording stop, recording discard, unpublishing, workspace switch, or disconnect.
pub async fn stop_live_heartbeat_and_clear() {
    if let Err(err) = LIVE_CONTROLLER.stop_and_clear().await {
        log::warn!("Workspace live clear failed: {err}");
    }
}

// ============================================================================
// Background Sync Loop & Tauri Commands
// ============================================================================

async fn test_connection_for(url: &str, token: &str) -> WorkspaceConnectionTestResult {
    let started = Instant::now();
    let http = match http_client(15) {
        Ok(c) => c,
        Err(err) => {
            return WorkspaceConnectionTestResult {
                ok: false,
                workspace_name: None,
                features: vec![],
                server_time: None,
                latency_ms: started.elapsed().as_millis() as u64,
                error: Some(sanitize_error_message(&err, token)),
            };
        }
    };
    let resp = match auth_headers(http.get(format!("{url}/api/workspace/v1/status")), token)
        .send()
        .await
    {
        Ok(r) => r,
        Err(err) => {
            return WorkspaceConnectionTestResult {
                ok: false,
                workspace_name: None,
                features: vec![],
                server_time: None,
                latency_ms: started.elapsed().as_millis() as u64,
                error: Some(sanitize_error_message(
                    &format!("Connection failed: {err}"),
                    token,
                )),
            };
        }
    };
    let latency_ms = started.elapsed().as_millis() as u64;
    if !resp.status().is_success() {
        return WorkspaceConnectionTestResult {
            ok: false,
            workspace_name: None,
            features: vec![],
            server_time: None,
            latency_ms,
            error: Some(format!(
                "Workspace server returned HTTP {}.",
                resp.status().as_u16()
            )),
        };
    }
    match resp.json::<Value>().await {
        Ok(body) => {
            let ok = body["ok"].as_bool().unwrap_or(true);
            let workspace_name = non_empty_trimmed(&body["workspace_name"]);
            let features = body["features"]
                .as_array()
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            let server_time = non_empty_trimmed(&body["server_time"]);
            WorkspaceConnectionTestResult {
                ok,
                workspace_name,
                features,
                server_time,
                latency_ms,
                error: (!ok).then(|| "Workspace server reported not ready.".to_string()),
            }
        }
        Err(_) => WorkspaceConnectionTestResult {
            ok: false,
            workspace_name: None,
            features: vec![],
            server_time: None,
            latency_ms,
            error: Some("Workspace server returned an unreadable status response.".into()),
        },
    }
}

pub async fn run_workspace_sync_cycle(app: &AppHandle) -> WorkspaceSyncSummary {
    let epoch = workspace_epoch();
    let Some(cfg) = active_config(app) else {
        return WorkspaceSyncSummary {
            ok: false,
            error: Some("Workspace Sync is not configured.".into()),
            ..WorkspaceSyncSummary::default()
        };
    };
    let pool = app.state::<AppState>().db_manager.pool().clone();
    let mut summary = WorkspaceSyncSummary {
        ok: true,
        ..WorkspaceSyncSummary::default()
    };
    let mut errors = Vec::new();

    match flush_pending_call_actions_for_epoch(&pool, &cfg, epoch).await {
        Ok(count) => summary.call_actions_flushed = count,
        Err(e) => errors.push(e),
    }
    if workspace_epoch() != epoch {
        return summary;
    }

    match fetch_agenda_with_epoch(&pool, &cfg, epoch, agenda_cache_path(app).as_deref()).await {
        Ok(Some(agenda)) => {
            summary.agenda_events = agenda.events.len();
            summary.agenda_calls = agenda.calls.len();
        }
        Ok(None) => {}
        Err(e) => errors.push(e),
    }
    if workspace_epoch() != epoch {
        return summary;
    }

    match push_pending_briefs_for_epoch(&pool, &cfg, epoch).await {
        Ok((pushed, conflicts)) => {
            summary.briefs_pushed = pushed;
            summary.brief_conflicts += conflicts;
        }
        Err(e) => errors.push(e),
    }
    if workspace_epoch() != epoch {
        return summary;
    }

    match pull_remote_briefs_for_epoch(&pool, &cfg, epoch).await {
        Ok((pulled, conflicts)) => {
            summary.briefs_pulled = pulled;
            summary.brief_conflicts += conflicts;
        }
        Err(e) => errors.push(e),
    }
    if workspace_epoch() != epoch {
        return summary;
    }

    if let Ok(contacts_res) = fetch_workspace_contacts_remote(&cfg, None).await {
        if workspace_epoch() == epoch {
            summary.contacts_count = contacts_res.contacts.len();
            *CONTACTS_CACHE.lock().unwrap_or_else(|p| p.into_inner()) = Some(CachedContacts {
                epoch,
                scope: cfg.scope.clone(),
                fetched_at: Instant::now(),
                contacts: contacts_res.contacts,
                total: contacts_res.total,
                updated_at: contacts_res.updated_at,
            });
        }
    }
    if workspace_epoch() != epoch {
        return summary;
    }

    match sync_pending_recordings_for_epoch(&pool, &cfg, epoch).await {
        Ok(count) => summary.recordings_synced = count,
        Err(e) => errors.push(e),
    }

    if !errors.is_empty() {
        summary.ok = false;
        summary.error = Some(errors.join("; "));
    }
    summary
}

pub fn start(app: &AppHandle) {
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            if is_configured(&handle) {
                let summary = run_workspace_sync_cycle(&handle).await;
                if let Some(err) = summary.error {
                    log::debug!("Workspace background sync warning: {err}");
                }
            }
            tokio::time::sleep(BACKGROUND_SYNC_INTERVAL).await;
        }
    });
}

#[tauri::command]
pub fn get_workspace_settings(app: AppHandle) -> Result<WorkspaceSettings, String> {
    Ok(load_workspace_settings(&app))
}

fn commit_workspace_settings_with<StoreNew, RestorePrev, ClearTok, SaveSettings>(
    token_action: &ResolvedTokenAction,
    prev_raw_secret: Option<&str>,
    mut store_new: StoreNew,
    mut restore_prev: RestorePrev,
    mut clear_tok: ClearTok,
    save_settings: SaveSettings,
) -> Result<(), String>
where
    StoreNew: FnMut(&str) -> Result<(), String>,
    RestorePrev: FnMut(&str) -> Result<(), String>,
    ClearTok: FnMut() -> Result<(), String>,
    SaveSettings: FnOnce() -> Result<(), String>,
{
    let mut mutated_token = false;
    match token_action {
        ResolvedTokenAction::UseNew(t) => {
            store_new(t)?;
            mutated_token = true;
        }
        ResolvedTokenAction::Clear => {
            clear_tok()?;
            mutated_token = true;
        }
        ResolvedTokenAction::KeepExisting(_) | ResolvedTokenAction::Unconfigured => {}
    }

    if let Err(err) = save_settings() {
        if mutated_token {
            // Roll back the credential store so a new workspace's token never remains paired
            // with the previous URL after a failed settings write.
            let restored = prev_raw_secret
                .map(str::trim)
                .filter(|t| !t.is_empty())
                .is_some_and(|prev| restore_prev(prev).is_ok());
            if !restored {
                let _ = clear_tok();
            }
        }
        return Err(err);
    }

    Ok(())
}

#[tauri::command]
pub async fn save_workspace_settings(
    app: AppHandle,
    input: SaveWorkspaceSettingsInput,
) -> Result<WorkspaceSettings, String> {
    let url = match input.workspace_url {
        Some(raw) => normalize_workspace_url(&raw)?,
        None => None,
    };
    let label = normalize_label(input.workspace_label);
    let outlook_url = match input.outlook_sign_in_url {
        Some(raw) => normalize_outlook_sign_in_url(&raw)?,
        None => None,
    };

    let prev = load_workspace_settings(&app);
    let prev_raw_secret = read_raw_workspace_token(&app);
    let prev_token = read_workspace_token_for_url(&app, prev.workspace_url.as_deref());
    // P0 #3: Never reuse a saved Bearer token for a different normalized workspace URL.
    let token_action = resolve_token_for_save(
        url.as_deref(),
        prev.workspace_url.as_deref(),
        input.workspace_token.as_deref(),
        prev_token.as_deref(),
    )?;

    let next_scope = match (&url, &token_action) {
        (Some(u), ResolvedTokenAction::UseNew(t) | ResolvedTokenAction::KeepExisting(t)) => {
            Some(compute_workspace_scope(u, t))
        }
        _ => None,
    };
    let scope_changed = prev.workspace_scope != next_scope;

    if scope_changed {
        bump_workspace_epoch();
        remove_disk_agenda_cache(&app)?;
        stop_live_heartbeat_and_clear().await;
    }

    let url_for_token = url.clone();
    let stored = WorkspaceSettingsStored {
        workspace_url: url,
        workspace_label: label,
        outlook_sign_in_url: outlook_url,
    };
    commit_workspace_settings_with(
        &token_action,
        prev_raw_secret.as_deref(),
        |t| {
            let target_url = url_for_token
                .as_deref()
                .ok_or_else(|| "Enter a Workspace URL first.".to_string())?;
            store_workspace_token_for_url(&app, target_url, t).map(|_| ())
        },
        |raw_prev| store_raw_workspace_token(&app, raw_prev, "restored"),
        || clear_workspace_token(&app),
        || save_stored_settings(&app, &stored),
    )?;

    if scope_changed {
        bump_workspace_epoch();
        remove_disk_agenda_cache(&app)?;
    }
    Ok(load_workspace_settings(&app))
}

#[tauri::command]
pub async fn test_workspace_connection(
    app: AppHandle,
    input: Option<SaveWorkspaceSettingsInput>,
) -> Result<WorkspaceConnectionTestResult, String> {
    let (url, token) = if let Some(draft) = input {
        let prev = load_workspace_settings(&app);
        let prev_token = read_workspace_token_for_url(&app, prev.workspace_url.as_deref());
        let u = draft
            .workspace_url
            .as_deref()
            .map(normalize_workspace_url)
            .transpose()?
            .flatten()
            .or_else(|| prev.workspace_url.clone())
            .ok_or("Enter a Workspace URL first.")?;
        // P0 #3: Never reuse a saved Bearer token when testing a different URL/origin.
        let t = resolve_token_for_test(
            &u,
            prev.workspace_url.as_deref(),
            draft.workspace_token.as_deref(),
            prev_token.as_deref(),
        )?;
        (u, t)
    } else {
        let cfg = active_config(&app).ok_or("Workspace Sync is not configured.")?;
        (cfg.url, cfg.token)
    };

    Ok(test_connection_for(&url, &token).await)
}

#[tauri::command]
pub async fn disconnect_workspace(app: AppHandle) -> Result<WorkspaceSettings, String> {
    // Clear workspace settings & bump WORKSPACE_EPOCH immediately so no in-flight requests
    // can cache or return stale Workspace data.
    let prev_stored = load_stored_settings(&app);
    let stored = WorkspaceSettingsStored {
        workspace_url: None,
        workspace_label: None,
        outlook_sign_in_url: prev_stored.outlook_sign_in_url,
    };
    save_stored_settings(&app, &stored)?;
    bump_workspace_epoch();
    let cache_res = remove_disk_agenda_cache(&app);

    // Drain any in-flight live PUT and send retried DELETE against the ORIGINAL session target.
    stop_live_heartbeat_and_clear().await;

    // Explicitly propagate keyring, fallback credential, and agenda cache deletion failures.
    let token_res = clear_workspace_token(&app);
    let mut errs = Vec::new();
    if let Err(err) = cache_res {
        errs.push(err);
    }
    if let Err(err) = token_res {
        errs.push(err);
    }
    if !errs.is_empty() {
        return Err(errs.join("; "));
    }
    Ok(load_workspace_settings(&app))
}

#[tauri::command]
pub async fn sync_workspace_now(app: AppHandle) -> Result<WorkspaceSyncSummary, String> {
    if !is_configured(&app) {
        return Err("Workspace Sync is not configured.".into());
    }
    let summary = run_workspace_sync_cycle(&app).await;
    let pool = app.state::<AppState>().db_manager.pool().clone();
    let app_for_pub = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = crate::publication::tick(&app_for_pub, &pool).await;
    });
    Ok(summary)
}

#[tauri::command]
pub async fn search_workspace_contacts(
    app: AppHandle,
    query: Option<String>,
) -> Result<WorkspaceContactsSearchResult, String> {
    let epoch = workspace_epoch();
    let Some(cfg) = active_config(&app) else {
        return Ok(WorkspaceContactsSearchResult::default());
    };
    if workspace_epoch() != epoch {
        return Ok(WorkspaceContactsSearchResult::default());
    }
    Ok(search_workspace_contacts_inner(&cfg, epoch, query.as_deref()).await)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::database::repositories::meeting::NewMeeting;
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[test]
    fn url_validation_enforces_https_except_loopback_and_scopes_cleanly() {
        assert_eq!(
            normalize_workspace_url("https://portal.acme.example///").unwrap(),
            Some("https://portal.acme.example".into())
        );
        assert_eq!(
            normalize_workspace_url("http://127.0.0.1:8787/").unwrap(),
            Some("http://127.0.0.1:8787".into())
        );
        assert_eq!(
            normalize_workspace_url("http://localhost:3000").unwrap(),
            Some("http://localhost:3000".into())
        );
        assert_eq!(normalize_workspace_url("   ").unwrap(), None);
        assert!(normalize_workspace_url("http://portal.acme.example").is_err());
        assert!(normalize_workspace_url("https://user:pass@portal.acme.example").is_err());
        assert!(normalize_workspace_url("https://portal.acme.example?x=1").is_err());
        assert!(normalize_workspace_url("https://portal.acme.example#frag").is_err());

        assert_eq!(
            normalize_outlook_sign_in_url("https://outlook.office.com/calendar/").unwrap(),
            Some("https://outlook.office.com/calendar/".into())
        );
        assert!(normalize_outlook_sign_in_url("https://evil.example/login").is_err());
        assert!(normalize_outlook_sign_in_url("http://outlook.office.com/calendar/").is_err());

        let token = "ws_live_secret_token_987654321";
        let s1 = compute_workspace_scope("https://Portal.Acme.Example", token);
        let s2 = compute_workspace_scope("https://portal.acme.example", token);
        let s3 = compute_workspace_scope("https://portal.acme.example", "ws_live_different_token");
        assert_eq!(s1, s2);
        assert_ne!(s1, s3);
        assert!(s1.starts_with("sha256:"));
        assert!(!s1.contains(token));
        assert_eq!(mask_workspace_token(token), "ws_l...4321");
    }

    #[test]
    fn contacts_preserve_case_sensitive_ids_and_never_collapse_same_name_people() {
        let items = vec![
            json!({
                "id": "ContactAbC",
                "display_name": "John Smith",
                "email": "john.a@acme.example",
                "company": "Acme Corp",
                "phone": "+1-555-0101",
                "role": "VP",
                "source": "crm"
            }),
            json!({
                "id": "ContactaBc",
                "display_name": "John Smith",
                "email": "john.b@beta.example",
                "company": "Beta LLC",
                "phone": "+1-555-0202",
                "role": "Engineer",
                "source": "crm"
            }),
            json!({
                "id": "ContactAbC",
                "display_name": "John Smith Duplicate",
                "email": "dup@acme.example"
            }),
        ];
        let parsed = parse_workspace_contacts(&items);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].id, "ContactAbC");
        assert_eq!(parsed[0].contact_ref, "workspace:ContactAbC");
        assert_eq!(parsed[1].id, "ContactaBc");
        assert_eq!(parsed[1].contact_ref, "workspace:ContactaBc");

        let filtered = filter_workspace_contacts(&parsed, Some("beta"));
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].id, "ContactaBc");
    }

    #[tokio::test]
    async fn brief_cas_push_conflict_preserves_local_and_call_actions_flush_durably() {
        let _epoch_read = GLOBAL_EPOCH_TEST_GUARD.read().await;
        let _ = rustls::crypto::ring::default_provider().install_default();
        let pool = crate::database::test_pool().await;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}", listener.local_addr().unwrap());
        let seen_requests = Arc::new(Mutex::new(Vec::<String>::new()));
        let seen_clone = seen_requests.clone();

        let server = tokio::spawn(async move {
            loop {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut header = Vec::new();
                while !header.ends_with(b"\r\n\r\n") {
                    header.push(socket.read_u8().await.unwrap());
                }
                let header_str = String::from_utf8(header).unwrap();
                let first_line = header_str.lines().next().unwrap().to_string();
                let length = header_str
                    .lines()
                    .find_map(|l| {
                        l.to_ascii_lowercase()
                            .strip_prefix("content-length: ")
                            .map(str::to_string)
                    })
                    .and_then(|n| n.parse::<usize>().ok())
                    .unwrap_or(0);
                let mut body = vec![0u8; length];
                socket.read_exact(&mut body).await.unwrap();

                assert!(
                    header_str.contains("authorization: Bearer test-token-123456")
                        || header_str.contains("Authorization: Bearer test-token-123456")
                );
                assert!(header_str
                    .to_ascii_lowercase()
                    .contains("x-workspace-client: desktop"));
                seen_clone.lock().unwrap().push(first_line.clone());

                let (code, resp_json) = if first_line
                    .starts_with("POST /api/workspace/v1/call-actions ")
                {
                    (200, json!({ "ok": true, "status": "Saved" }))
                } else if first_line.starts_with("PUT /api/workspace/v1/briefs/event%3Aok ") {
                    (
                        200,
                        json!({
                            "item_key": "event:ok",
                            "notes": "Local ok notes",
                            "version": 1,
                            "source": "user",
                            "content_sha256": content_sha256("Local ok notes"),
                            "updated_at": "2026-12-16T20:00:00Z"
                        }),
                    )
                } else if first_line.starts_with("PUT /api/workspace/v1/briefs/event%3Aconflict ") {
                    (
                        409,
                        json!({
                            "error": "version_conflict",
                            "current": {
                                "item_key": "event:conflict",
                                "notes": "Remote server edited notes",
                                "version": 5,
                                "source": "agent",
                                "content_sha256": content_sha256("Remote server edited notes"),
                                "updated_at": "2026-12-16T20:01:00Z"
                            }
                        }),
                    )
                } else if first_line.starts_with("GET /api/workspace/v1/briefs ") {
                    (
                        200,
                        json!({
                            "briefs": [
                                {
                                    "item_key": "event:pulled",
                                    "notes": "Server prep brief",
                                    "version": 2,
                                    "source": "agent",
                                    "content_sha256": content_sha256("Server prep brief"),
                                    "updated_at": "2026-12-16T20:02:00Z"
                                }
                            ],
                            "server_time": "2026-12-16T20:02:00Z"
                        }),
                    )
                } else if first_line.starts_with("PUT /api/workspace/v1/live ")
                    || first_line.starts_with("DELETE /api/workspace/v1/live ")
                {
                    (200, json!({ "ok": true }))
                } else {
                    (404, json!({ "error": "not_found" }))
                };

                let text = resp_json.to_string();
                let raw = format!(
                    "HTTP/1.1 {code} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{text}",
                    text.len()
                );
                socket.write_all(raw.as_bytes()).await.unwrap();
            }
        });

        let cfg = WorkspaceConfig {
            url: base_url.clone(),
            label: DEFAULT_WORKSPACE_LABEL.into(),
            token: "test-token-123456".into(),
            scope: compute_workspace_scope(&base_url, "test-token-123456"),
        };

        // 1. Durable call actions: enqueue, overlay onto calls, flush, check status.
        let mut calls = vec![CallTask {
            editable: true,
            completed: false,
            pending_status: None,
            id: "task-1".into(),
            title: "Call vendor".into(),
            number: "+15550101".into(),
            due: "2026-12-16T20:00:00Z".into(),
            high_priority: false,
            company: "Acme".into(),
            source: "https://tasks.acme.example/1".into(),
        }];
        enqueue_call_action_in_db(&pool, &cfg.scope, &calls, "task-1", None, false, None)
            .await
            .unwrap();
        assert_eq!(
            call_action_status(&pool, &cfg.scope, "task-1")
                .await
                .unwrap(),
            Some("Queued for sync".into())
        );
        apply_sqlite_pending_call_actions(&pool, &cfg.scope, &mut calls).await;
        assert!(calls[0].completed);
        assert_eq!(calls[0].pending_status.as_deref(), Some("Syncing..."));

        let flushed = flush_pending_call_actions(&pool, &cfg).await.unwrap();
        assert_eq!(flushed, 1);
        assert_eq!(
            call_action_status(&pool, &cfg.scope, "task-1")
                .await
                .unwrap(),
            Some("Saved".into())
        );

        // 2. Two-way brief push (success + 409 conflict preservation) + remote pull.
        sqlx::query(
            "INSERT INTO meeting_briefs (workspace_scope, item_key, notes, version) VALUES (?, 'event:ok', 'Local ok notes', 1)",
        )
        .bind(&cfg.scope)
        .execute(&pool)
        .await
        .unwrap();
        mark_brief_pending_push(&pool, &cfg.scope, "event:ok", "Local ok notes")
            .await
            .unwrap();

        sqlx::query(
            "INSERT INTO meeting_briefs (workspace_scope, item_key, notes, version) VALUES (?, 'event:conflict', 'My local edit', 1)",
        )
        .bind(&cfg.scope)
        .execute(&pool)
        .await
        .unwrap();
        mark_brief_pending_push(&pool, &cfg.scope, "event:conflict", "My local edit")
            .await
            .unwrap();

        let (pushed, conflicts) = push_pending_briefs(&pool, &cfg).await.unwrap();
        assert_eq!(pushed, 1);
        assert_eq!(conflicts, 1);

        // Local notes on conflict MUST remain intact while conflict_notes captures remote version.
        let (local_notes, conflict_notes, conflict_version): (String, Option<String>, Option<i64>) =
            sqlx::query_as(
                "SELECT b.notes, s.conflict_notes, s.conflict_version
                 FROM meeting_briefs b
                 JOIN workspace_brief_sync s
                   ON s.workspace_scope = b.workspace_scope AND s.item_key = b.item_key
                 WHERE b.workspace_scope = ? AND b.item_key = 'event:conflict'",
            )
            .bind(&cfg.scope)
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(local_notes, "My local edit");
        assert_eq!(
            conflict_notes.as_deref(),
            Some("Remote server edited notes")
        );
        assert_eq!(conflict_version, Some(5));

        let (pulled, pull_conflicts) = pull_remote_briefs(&pool, &cfg).await.unwrap();
        assert_eq!(pulled, 1);
        assert_eq!(pull_conflicts, 0);
        let pulled_notes: String = sqlx::query_scalar(
            "SELECT notes FROM meeting_briefs WHERE workspace_scope = ? AND item_key = 'event:pulled'",
        )
        .bind(&cfg.scope)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(pulled_notes, "Server prep brief");

        // 3. Live heartbeat PUT + DELETE clears cleanly.
        send_live_heartbeat_once(
            &cfg,
            &LiveHeartbeatInfo {
                meeting_id: "m-live".into(),
                title: "Design Sync".into(),
                started_at: "2026-12-16T20:00:00Z".into(),
                brief_key: Some("event:ok".into()),
                mode: "online".into(),
                participants: vec![],
                paused: false,
            },
            1,
            &[],
        )
        .await
        .unwrap();
        clear_live_remote_for_config(&cfg).await.unwrap();

        let reqs = seen_requests.lock().unwrap();
        assert!(reqs
            .iter()
            .any(|r| r.starts_with("PUT /api/workspace/v1/live ")));
        assert!(reqs
            .iter()
            .any(|r| r.starts_with("DELETE /api/workspace/v1/live ")));

        server.abort();
    }

    #[tokio::test]
    async fn reviewed_transcript_payload_formats_named_turns_and_speakers() {
        let pool = crate::database::test_pool().await;
        let dir = tempfile::tempdir().unwrap();
        MeetingsRepository::create(
            &pool,
            &NewMeeting {
                id: "m-tx",
                title: "Quarterly Review",
                folder_path: dir.path().to_str().unwrap(),
                status: "stopped",
            },
        )
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO transcripts (id, meeting_id, source, speaker, transcript, audio_start_time, audio_end_time, duration, sequence)
             VALUES ('t1', 'm-tx', 'final', 'Speaker 1', 'Hello team', 5.0, 7.0, 2.0, 0),
                    ('t2', 'm-tx', 'final', 'Speaker 2', 'Thanks for joining', 65.0, 68.0, 3.0, 1)",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO speaker_names (meeting_id, source, label, name, evidence, manual)
             VALUES ('m-tx', 'final', 'Speaker 1', 'Alex Rivera', 'manual', 1)",
        )
        .execute(&pool)
        .await
        .unwrap();

        let payload = build_reviewed_transcript_payload(&pool, "m-tx")
            .await
            .unwrap();
        assert_eq!(
            payload.transcript_markdown.as_deref(),
            Some("00:00:05 Alex Rivera: Hello team\n00:01:05 Speaker 2: Thanks for joining\n")
        );
        assert_eq!(payload.speakers.len(), 2);
        assert_eq!(payload.speakers[0]["name"], "Alex Rivera");
    }

    async fn read_http_request(
        socket: &mut tokio::net::TcpStream,
    ) -> Option<(String, String, Vec<u8>)> {
        let mut header = Vec::new();
        while !header.ends_with(b"\r\n\r\n") {
            match socket.read_u8().await {
                Ok(b) => header.push(b),
                Err(_) => return None,
            }
        }
        let header_str = String::from_utf8(header).ok()?;
        let first_line = header_str.lines().next()?.to_string();
        let length = header_str
            .lines()
            .find_map(|l| {
                l.to_ascii_lowercase()
                    .strip_prefix("content-length: ")
                    .map(str::to_string)
            })
            .and_then(|n| n.parse::<usize>().ok())
            .unwrap_or(0);
        let mut body = vec![0u8; length];
        if length > 0 {
            socket.read_exact(&mut body).await.ok()?;
        }
        Some((first_line, header_str, body))
    }

    async fn write_http_json(socket: &mut tokio::net::TcpStream, code: u16, body: &str) {
        let raw = format!(
            "HTTP/1.1 {code} Test\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let _ = socket.write_all(raw.as_bytes()).await;
    }

    #[tokio::test]
    async fn p0_1_personal_and_cross_workspace_recordings_never_upload_or_sync() {
        let _epoch_read = GLOBAL_EPOCH_TEST_GUARD.read().await;
        let _ = rustls::crypto::ring::default_provider().install_default();
        let pool = crate::database::test_pool().await;
        let dir = tempfile::tempdir().unwrap();

        for (id, title) in [
            ("m-personal", "Private 1:1"),
            ("m-held", "Held Overrun"),
            ("m-legacy", "Legacy Unscoped"),
            ("m-other-ws", "Other Workspace Call"),
            ("m-consented", "Approved Workspace A Call"),
        ] {
            MeetingsRepository::create(
                &pool,
                &NewMeeting {
                    id,
                    title,
                    folder_path: dir.path().to_str().unwrap(),
                    status: "stopped",
                },
            )
            .await
            .unwrap();
        }

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}", listener.local_addr().unwrap());
        let seen_paths = Arc::new(Mutex::new(Vec::<String>::new()));
        let seen_clone = seen_paths.clone();
        let server = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let Some((first_line, _, _)) = read_http_request(&mut socket).await else {
                    continue;
                };
                seen_clone.lock().unwrap().push(first_line.clone());
                write_http_json(
                    &mut socket,
                    200,
                    &json!({ "ok": true, "version": 1 }).to_string(),
                )
                .await;
            }
        });

        let cfg_a = WorkspaceConfig {
            url: base_url.clone(),
            label: "Workspace A".into(),
            token: "ws_token_a_123456".into(),
            scope: compute_workspace_scope(&base_url, "ws_token_a_123456"),
        };
        let scope_b = compute_workspace_scope("https://ws-b.example", "ws_token_b_123456");

        sqlx::query("INSERT INTO meeting_publications (meeting_id, workspace_scope, state) VALUES ('m-held', ?, 'held')")
            .bind(&cfg_a.scope)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO meeting_publications (meeting_id, workspace_scope, state) VALUES ('m-legacy', '', 'published')")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO meeting_publications (meeting_id, workspace_scope, state) VALUES ('m-other-ws', ?, 'published')")
            .bind(&scope_b)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO meeting_publications (meeting_id, workspace_scope, state, upload_id) VALUES ('m-consented', ?, 'queued', NULL)")
            .bind(&cfg_a.scope)
            .execute(&pool)
            .await
            .unwrap();

        // None of personal, held, legacy, or Workspace-B recordings may be marked dirty, pushed, or pulled.
        for blocked in ["m-personal", "m-held", "m-legacy", "m-other-ws"] {
            assert!(
                !mark_recording_dirty_if_consented(&pool, &cfg_a.scope, blocked)
                    .await
                    .unwrap()
            );
            assert!(!push_recording_to_workspace(&pool, &cfg_a, blocked)
                .await
                .unwrap());
            assert!(!pull_recording_from_workspace(&pool, &cfg_a, blocked)
                .await
                .unwrap());
        }
        // Even if a stale workspace_recording_sync row existed for a personal recording, background sync ignores it.
        sqlx::query(
            "INSERT INTO workspace_recording_sync (workspace_scope, meeting_id, pending_push) VALUES (?, 'm-personal', 1)",
        )
        .bind(&cfg_a.scope)
        .execute(&pool)
        .await
        .unwrap();
        assert_eq!(sync_pending_recordings(&pool, &cfg_a).await.unwrap(), 0);
        assert!(seen_paths.lock().unwrap().is_empty());

        // Consented recording in Workspace A IS allowed to sync.
        assert!(
            mark_recording_dirty_if_consented(&pool, &cfg_a.scope, "m-consented")
                .await
                .unwrap()
        );
        assert!(push_recording_to_workspace(&pool, &cfg_a, "m-consented")
            .await
            .unwrap());
        let paths = seen_paths.lock().unwrap();
        assert_eq!(paths.len(), 1);
        assert!(paths[0].starts_with("PUT /api/workspace/v1/recordings/m-consented "));

        server.abort();
    }

    #[tokio::test]
    async fn p0_2_live_heartbeat_binds_to_starting_workspace_and_deletes_original_on_switch() {
        let _ = rustls::crypto::ring::default_provider().install_default();

        let listener_a = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url_a = format!("http://{}", listener_a.local_addr().unwrap());
        let events_a = Arc::new(Mutex::new(Vec::<(String, String)>::new()));
        let events_a_clone = events_a.clone();
        let (put_a_tx, mut put_a_rx) = tokio::sync::mpsc::unbounded_channel::<()>();
        let (del_a_tx, mut del_a_rx) = tokio::sync::mpsc::unbounded_channel::<()>();

        let server_a = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener_a.accept().await else {
                    break;
                };
                let Some((first_line, headers, _)) = read_http_request(&mut socket).await else {
                    continue;
                };
                let auth = headers
                    .lines()
                    .find(|l| l.to_ascii_lowercase().starts_with("authorization:"))
                    .unwrap_or("")
                    .to_string();
                events_a_clone
                    .lock()
                    .unwrap()
                    .push((first_line.clone(), auth));
                write_http_json(&mut socket, 200, r#"{"ok":true}"#).await;
                if first_line.starts_with("PUT /api/workspace/v1/live ") {
                    let _ = put_a_tx.send(());
                } else if first_line.starts_with("DELETE /api/workspace/v1/live ") {
                    let _ = del_a_tx.send(());
                }
            }
        });

        let cfg_a = WorkspaceConfig {
            url: url_a.clone(),
            label: "Workspace A".into(),
            token: "ws_token_alpha_live_12345".into(),
            scope: compute_workspace_scope(&url_a, "ws_token_alpha_live_12345"),
        };

        let local_epoch = Arc::new(AtomicU64::new(10));
        let epoch_reader_ref = local_epoch.clone();
        let controller = LiveHeartbeatController::new();
        controller.start_with_options(
            cfg_a.clone(),
            10,
            LiveHeartbeatInfo {
                meeting_id: "m-live-switch".into(),
                title: "Live Session A".into(),
                started_at: crate::database::now_rfc3339(),
                brief_key: None,
                mode: "online".into(),
                participants: vec![],
                paused: false,
            },
            None,
            LiveHeartbeatStartOptions {
                interval: Duration::from_millis(25),
                retry_backoff: Duration::from_millis(5),
                epoch_reader: Arc::new(move || epoch_reader_ref.load(Ordering::SeqCst)),
            },
        );

        // Wait for initial PUT against Workspace A.
        tokio::time::timeout(Duration::from_secs(2), put_a_rx.recv())
            .await
            .expect("initial PUT to Workspace A");

        // Simulate switching to Workspace B / disconnecting by bumping epoch.
        local_epoch.store(11, Ordering::SeqCst);

        // Controller MUST abort heartbeats and send DELETE to ORIGINAL Workspace A with token A.
        tokio::time::timeout(Duration::from_secs(2), del_a_rx.recv())
            .await
            .expect("DELETE sent to original Workspace A on epoch switch");

        // Also ensure pause does not emit after switch.
        controller.set_paused(true);
        tokio::time::sleep(Duration::from_millis(60)).await;

        let logged = events_a.lock().unwrap();
        assert!(logged.iter().any(
            |(line, auth)| line.starts_with("PUT /api/workspace/v1/live ")
                && auth.contains("ws_token_alpha_live_12345")
        ));
        let del_idx = logged
            .iter()
            .position(|(line, auth)| {
                line.starts_with("DELETE /api/workspace/v1/live ")
                    && auth.contains("ws_token_alpha_live_12345")
            })
            .expect("DELETE against original Workspace A");
        // No PUT may occur after the DELETE.
        assert!(!logged[del_idx + 1..]
            .iter()
            .any(|(line, _)| line.starts_with("PUT ")));

        server_a.abort();
    }

    #[test]
    fn p0_3_never_reuses_saved_bearer_token_for_different_url_or_origin() {
        let saved_url = Some("https://portal-a.example/TeamA");
        let saved_token = Some("ws_saved_secret_token_9999");

        // Different host / origin with blank or None token MUST fail for BOTH test and save.
        for changed_url in [
            "https://portal-b.example",
            "https://portal-a.example:8443/TeamA",
            "https://portal-a.example/teama", // case-sensitive path differs!
            "https://portal-a.example/TeamB",
        ] {
            for blank in [None, Some(""), Some("   ")] {
                let err_test =
                    resolve_token_for_test(changed_url, saved_url, blank, saved_token).unwrap_err();
                assert!(err_test.contains("Enter a workspace token for the new URL"));
                let err_save =
                    resolve_token_for_save(Some(changed_url), saved_url, blank, saved_token)
                        .unwrap_err();
                assert!(err_save.contains("Enter a workspace token for the new URL"));
            }
            // Providing an explicit token for the new URL succeeds cleanly.
            let new_tok = "ws_new_target_token_5678";
            assert_eq!(
                resolve_token_for_test(changed_url, saved_url, Some(new_tok), saved_token).unwrap(),
                new_tok
            );
            assert_eq!(
                resolve_token_for_save(Some(changed_url), saved_url, Some(new_tok), saved_token)
                    .unwrap(),
                ResolvedTokenAction::UseNew(new_tok.into())
            );
        }

        // Exact normalized URL match (case-insensitive host/scheme + trailing slash) MAY reuse saved token.
        assert_eq!(
            resolve_token_for_test(
                "HTTPS://PORTAL-A.EXAMPLE:443/TeamA///",
                saved_url,
                None,
                saved_token
            )
            .unwrap(),
            "ws_saved_secret_token_9999"
        );
        assert_eq!(
            resolve_token_for_save(
                Some("HTTPS://PORTAL-A.EXAMPLE:443/TeamA///"),
                saved_url,
                None,
                saved_token
            )
            .unwrap(),
            ResolvedTokenAction::KeepExisting("ws_saved_secret_token_9999".into())
        );
    }

    #[test]
    fn p0_4_url_normalization_preserves_case_sensitive_paths_and_rejects_credentials() {
        assert_eq!(
            normalize_workspace_url("HTTPS://Portal.Acme.Example:443/OrgA/SubPath///").unwrap(),
            Some("https://portal.acme.example/OrgA/SubPath".into())
        );
        assert_eq!(
            normalize_workspace_url("https://portal.acme.example/A").unwrap(),
            Some("https://portal.acme.example/A".into())
        );
        assert_eq!(
            normalize_workspace_url("https://portal.acme.example/a").unwrap(),
            Some("https://portal.acme.example/a".into())
        );
        assert_ne!(
            normalize_workspace_url("https://portal.acme.example/A").unwrap(),
            normalize_workspace_url("https://portal.acme.example/a").unwrap()
        );
        assert!(normalize_workspace_url("https://user@portal.acme.example/A").is_err());
        assert!(normalize_workspace_url("https://user:pass@portal.acme.example/A").is_err());

        let tok = "ws_token_case_path_1234";
        let scope_upper = compute_workspace_scope("https://portal.acme.example/A", tok);
        let scope_lower = compute_workspace_scope("https://portal.acme.example/a", tok);
        let scope_upper_host = compute_workspace_scope("HTTPS://PORTAL.ACME.EXAMPLE/A/", tok);
        assert_ne!(
            scope_upper, scope_lower,
            "case-sensitive paths /A and /a MUST NOT collide in workspace_scope"
        );
        assert_eq!(scope_upper, scope_upper_host);
    }

    #[tokio::test]
    async fn p1_1_unresolved_brief_conflict_never_loses_local_edits_on_subsequent_remote_pull() {
        let _epoch_read = GLOBAL_EPOCH_TEST_GUARD.read().await;
        let _ = rustls::crypto::ring::default_provider().install_default();
        let pool = crate::database::test_pool().await;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}", listener.local_addr().unwrap());
        let expected_versions = Arc::new(Mutex::new(Vec::<i64>::new()));
        let expected_versions_clone = expected_versions.clone();
        let remote_phase = Arc::new(AtomicU64::new(0));
        let remote_phase_clone = remote_phase.clone();

        let server = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let Some((first_line, _, body)) = read_http_request(&mut socket).await else {
                    continue;
                };
                let phase = remote_phase_clone.load(Ordering::SeqCst);
                if first_line.starts_with("PUT /api/workspace/v1/briefs/event%3Aconf ") {
                    let parsed: Value = serde_json::from_slice(&body).unwrap();
                    let ev = parsed["expected_version"].as_i64().unwrap_or(-1);
                    expected_versions_clone.lock().unwrap().push(ev);
                    if phase == 0 {
                        // First push hits 409 with remote v5.
                        write_http_json(
                            &mut socket,
                            409,
                            &json!({
                                "error": "version_conflict",
                                "current": {
                                    "item_key": "event:conf",
                                    "notes": "Remote v5 text",
                                    "version": 5
                                }
                            })
                            .to_string(),
                        )
                        .await;
                    } else {
                        // After user explicitly resolves keep_local, push succeeds at v7.
                        assert_eq!(ev, 6);
                        write_http_json(
                            &mut socket,
                            200,
                            &json!({
                                "item_key": "event:conf",
                                "notes": parsed["notes"],
                                "version": 7
                            })
                            .to_string(),
                        )
                        .await;
                    }
                } else if first_line.starts_with("GET /api/workspace/v1/briefs ") {
                    // Subsequent pull returns an even newer remote v6!
                    write_http_json(
                        &mut socket,
                        200,
                        &json!({
                            "briefs": [{
                                "item_key": "event:conf",
                                "notes": "Remote v6 newer text",
                                "version": 6
                            }]
                        })
                        .to_string(),
                    )
                    .await;
                } else {
                    write_http_json(&mut socket, 404, "{}").await;
                }
            }
        });

        let cfg = WorkspaceConfig {
            url: base_url.clone(),
            label: "Workspace A".into(),
            token: "ws_token_brief_conflict_1234".into(),
            scope: compute_workspace_scope(&base_url, "ws_token_brief_conflict_1234"),
        };

        // Create local offline edit in scope.
        crate::briefs::save_brief_in_scope(
            &pool,
            &cfg.scope,
            "event:conf",
            "My irreplaceable local notes",
            0,
        )
        .await
        .unwrap();

        // Step 1: Push hits 409 -> remote v5 recorded in conflict_notes; local notes preserved.
        let (pushed, conflicts) = push_pending_briefs(&pool, &cfg).await.unwrap();
        assert_eq!((pushed, conflicts), (0, 1));
        let after_409 = crate::briefs::read_brief_with_sync(&pool, "event:conf", &cfg.scope)
            .await
            .unwrap();
        assert_eq!(after_409.notes, "My irreplaceable local notes");
        assert_eq!(after_409.conflict_notes.as_deref(), Some("Remote v5 text"));
        assert_eq!(after_409.conflict_version, Some(5));

        // Step 2: Pull receives remote v6 -> MUST NOT overwrite local notes or clear conflict!
        let (pulled, pull_conflicts) = pull_remote_briefs(&pool, &cfg).await.unwrap();
        assert_eq!(pulled, 0);
        assert_eq!(pull_conflicts, 1);
        let after_v6 = crate::briefs::read_brief_with_sync(&pool, "event:conf", &cfg.scope)
            .await
            .unwrap();
        assert_eq!(
            after_v6.notes, "My irreplaceable local notes",
            "local edits MUST NEVER be overwritten while conflict is unresolved"
        );
        assert_eq!(
            after_v6.conflict_notes.as_deref(),
            Some("Remote v6 newer text")
        );
        assert_eq!(after_v6.conflict_version, Some(6));

        // Step 3: User explicitly chooses keep_local -> push retries with expected_version = 6.
        remote_phase.store(1, Ordering::SeqCst);
        let resolved = crate::briefs::resolve_brief_conflict_in_scope(
            &pool,
            &cfg.scope,
            "event:conf",
            "keep_local",
        )
        .await
        .unwrap();
        assert!(resolved.pending_push);
        assert!(resolved.conflict_notes.is_none());

        let (pushed2, conflicts2) = push_pending_briefs(&pool, &cfg).await.unwrap();
        assert_eq!((pushed2, conflicts2), (1, 0));
        assert_eq!(*expected_versions.lock().unwrap(), vec![0, 6]);

        server.abort();
    }

    #[tokio::test]
    async fn p1_2_recording_sync_cas_sends_expected_version_and_recovers_from_409_pending_client_sync(
    ) {
        let _epoch_read = GLOBAL_EPOCH_TEST_GUARD.read().await;
        let _ = rustls::crypto::ring::default_provider().install_default();
        let pool = crate::database::test_pool().await;
        let dir = tempfile::tempdir().unwrap();

        MeetingsRepository::create(
            &pool,
            &NewMeeting {
                id: "m-cas",
                title: "Initial Local Title",
                folder_path: dir.path().to_str().unwrap(),
                status: "stopped",
            },
        )
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO transcripts (id, meeting_id, source, speaker, transcript, audio_start_time, audio_end_time, duration, sequence)
             VALUES ('t1', 'm-cas', 'final', 'Speaker 1', 'Confirmed timeline.', 1.0, 3.0, 2.0, 0)",
        )
        .execute(&pool)
        .await
        .unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}", listener.local_addr().unwrap());
        let observed_puts = Arc::new(Mutex::new(Vec::<Value>::new()));
        let observed_puts_clone = observed_puts.clone();
        let observed_gets = Arc::new(AtomicU64::new(0));
        let observed_gets_clone = observed_gets.clone();

        let server = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let Some((first_line, _, body)) = read_http_request(&mut socket).await else {
                    continue;
                };
                if first_line.starts_with("PUT /api/workspace/v1/recordings/m-cas ") {
                    let parsed: Value = serde_json::from_slice(&body).unwrap();
                    let ev = parsed["expected_version"].as_i64().unwrap_or(-1);
                    observed_puts_clone.lock().unwrap().push(parsed);
                    if ev == 1 {
                        write_http_json(
                            &mut socket,
                            409,
                            &json!({
                                "error": "version_conflict",
                                "current": { "version": 2, "pending_client_sync": true }
                            })
                            .to_string(),
                        )
                        .await;
                    } else if ev == 2 {
                        write_http_json(
                            &mut socket,
                            200,
                            &json!({ "ok": true, "version": 3 }).to_string(),
                        )
                        .await;
                    } else {
                        write_http_json(&mut socket, 400, r#"{"error":"bad_version"}"#).await;
                    }
                } else if first_line.starts_with("GET /api/workspace/v1/recordings/m-cas ") {
                    let count = observed_gets_clone.fetch_add(1, Ordering::SeqCst);
                    let ver = if count == 0 { 2 } else { 4 };
                    write_http_json(
                        &mut socket,
                        200,
                        &json!({
                            "id": "m-cas",
                            "version": ver,
                            "pending_client_sync": true,
                            "title": if ver == 2 { "Portal Edited Title v2" } else { "Portal Edited Title v4" },
                            "markdown": "## Portal Minutes\n\nUpdated on web.",
                            "speakers": [{ "source": "final", "label": "Speaker 1", "name": "Dana Reyes" }]
                        })
                        .to_string(),
                    )
                    .await;
                } else {
                    write_http_json(&mut socket, 404, "{}").await;
                }
            }
        });

        let cfg = WorkspaceConfig {
            url: base_url.clone(),
            label: "Workspace A".into(),
            token: "ws_token_rec_cas_12345".into(),
            scope: compute_workspace_scope(&base_url, "ws_token_rec_cas_12345"),
        };

        // Explicitly consented publication owned by Workspace A.
        sqlx::query(
            "INSERT INTO meeting_publications (meeting_id, workspace_scope, state, upload_id) VALUES ('m-cas', ?, 'published', 'up-cas-1')",
        )
        .bind(&cfg.scope)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO workspace_recording_sync (workspace_scope, meeting_id, remote_version, last_remote_version, pending_push)
             VALUES (?, 'm-cas', 1, '1', 1)",
        )
        .bind(&cfg.scope)
        .execute(&pool)
        .await
        .unwrap();

        // Push starts with expected_version = 1 -> 409 -> pulls authoritative v2 despite pending_push=1 -> retries PUT with expected_version = 2 -> succeeds at v3!
        assert!(push_recording_to_workspace(&pool, &cfg, "m-cas")
            .await
            .unwrap());
        {
            let puts = observed_puts.lock().unwrap();
            assert_eq!(puts.len(), 2);
            assert_eq!(puts[0]["expected_version"], 1);
            assert_eq!(puts[1]["expected_version"], 2);
            assert_eq!(puts[1]["title"], "Portal Edited Title v2");
        }
        assert_eq!(observed_gets.load(Ordering::SeqCst), 1);

        let (remote_ver, pending): (i64, i64) = sqlx::query_as(
            "SELECT remote_version, pending_push FROM workspace_recording_sync WHERE workspace_scope = ? AND meeting_id = 'm-cas'",
        )
        .bind(&cfg.scope)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(remote_ver, 3);
        assert_eq!(pending, 0);

        let speaker_name: String = sqlx::query_scalar(
            "SELECT name FROM speaker_names WHERE meeting_id = 'm-cas' AND source = 'final' AND label = 'Speaker 1'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(speaker_name, "Dana Reyes");

        // Direct pull when pending_push = 1 and remote has pending_client_sync = true (v4) MUST NOT be blocked!
        mark_recording_dirty_if_consented(&pool, &cfg.scope, "m-cas")
            .await
            .unwrap();
        assert!(pull_recording_from_workspace(&pool, &cfg, "m-cas")
            .await
            .unwrap());
        let updated_meeting = MeetingsRepository::get(&pool, "m-cas")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(updated_meeting.title, "Portal Edited Title v4");
        let after_pull_ver: i64 = sqlx::query_scalar(
            "SELECT remote_version FROM workspace_recording_sync WHERE workspace_scope = ? AND meeting_id = 'm-cas'",
        )
        .bind(&cfg.scope)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(after_pull_ver, 4);

        server.abort();
    }

    #[tokio::test]
    async fn p1_3_live_heartbeat_sends_monotonic_seq_and_turns_serializes_put_before_delete_and_retries_delete(
    ) {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let pool = crate::database::test_pool().await;
        let dir = tempfile::tempdir().unwrap();
        MeetingsRepository::create(
            &pool,
            &NewMeeting {
                id: "m-live-seq",
                title: "Live Ordering Test",
                folder_path: dir.path().to_str().unwrap(),
                status: "recording",
            },
        )
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO transcripts (id, meeting_id, source, speaker, transcript, timestamp, audio_start_time, audio_end_time, duration, sequence)
             VALUES ('lt1', 'm-live-seq', 'live', 'Speaker 1', 'First live line', '00:00:02', 2.0, 4.0, 2.0, 1),
                    ('lt2', 'm-live-seq', 'live', 'Speaker 2', 'Second live line', '00:00:05', 5.0, 7.5, 2.5, 2)",
        )
        .execute(&pool)
        .await
        .unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}", listener.local_addr().unwrap());

        let timeline = Arc::new(Mutex::new(Vec::<String>::new()));
        let timeline_clone = timeline.clone();
        let put_payloads = Arc::new(Mutex::new(Vec::<Value>::new()));
        let put_payloads_clone = put_payloads.clone();

        let (put2_entered_tx, mut put2_entered_rx) = tokio::sync::mpsc::unbounded_channel::<()>();
        let (release_put2_tx, release_put2_rx) = tokio::sync::oneshot::channel::<()>();
        let release_put2 = Arc::new(tokio::sync::Mutex::new(Some(release_put2_rx)));
        let put_counter = Arc::new(AtomicU64::new(0));
        let delete_counter = Arc::new(AtomicU64::new(0));

        let server = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let timeline_c = timeline_clone.clone();
                let put_payloads_c = put_payloads_clone.clone();
                let put2_tx = put2_entered_tx.clone();
                let release_p2 = release_put2.clone();
                let put_cnt = put_counter.clone();
                let del_cnt = delete_counter.clone();
                tokio::spawn(async move {
                    let Some((first_line, _, body)) = read_http_request(&mut socket).await else {
                        return;
                    };
                    if first_line.starts_with("PUT /api/workspace/v1/live ") {
                        let n = put_cnt.fetch_add(1, Ordering::SeqCst) + 1;
                        let parsed: Value = serde_json::from_slice(&body).unwrap();
                        put_payloads_c.lock().unwrap().push(parsed);
                        timeline_c.lock().unwrap().push(format!("PUT_START:{n}"));
                        if n == 2 {
                            let _ = put2_tx.send(());
                            if let Some(rx) = release_p2.lock().await.take() {
                                let _ = rx.await;
                            }
                        }
                        timeline_c.lock().unwrap().push(format!("PUT_END:{n}"));
                        write_http_json(&mut socket, 200, r#"{"ok":true}"#).await;
                    } else if first_line.starts_with("DELETE /api/workspace/v1/live ") {
                        let attempt = del_cnt.fetch_add(1, Ordering::SeqCst) + 1;
                        timeline_c.lock().unwrap().push(format!("DELETE:{attempt}"));
                        if attempt < 3 {
                            write_http_json(&mut socket, 503, r#"{"error":"transient"}"#).await;
                        } else {
                            write_http_json(&mut socket, 200, r#"{"ok":true}"#).await;
                        }
                    } else {
                        write_http_json(&mut socket, 404, "{}").await;
                    }
                });
            }
        });

        let cfg = WorkspaceConfig {
            url: base_url.clone(),
            label: "Workspace A".into(),
            token: "ws_token_live_order_1234".into(),
            scope: compute_workspace_scope(&base_url, "ws_token_live_order_1234"),
        };

        let controller = Arc::new(LiveHeartbeatController::new());
        controller.start_with_options(
            cfg,
            1,
            LiveHeartbeatInfo {
                meeting_id: "m-live-seq".into(),
                title: "Live Ordering Test".into(),
                started_at: crate::database::now_rfc3339(),
                brief_key: Some("event:live-1".into()),
                mode: "online".into(),
                participants: vec![],
                paused: false,
            },
            Some(pool.clone()),
            LiveHeartbeatStartOptions {
                interval: Duration::from_millis(15),
                retry_backoff: Duration::from_millis(10),
                epoch_reader: Arc::new(|| 1),
            },
        );

        // Wait until the 2nd PUT is actively in-flight on the server.
        tokio::time::timeout(Duration::from_secs(2), put2_entered_rx.recv())
            .await
            .expect("second PUT in flight");

        // Trigger stop_and_clear while PUT #2 is still in flight!
        let ctrl_stop = controller.clone();
        let stop_handle = tokio::spawn(async move { ctrl_stop.stop_and_clear().await });

        // Give stop_and_clear time to bump generation and block on io_lock.
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(
            !timeline
                .lock()
                .unwrap()
                .iter()
                .any(|e| e.starts_with("DELETE:")),
            "DELETE must wait for in-flight PUT to finish"
        );

        // Release PUT #2 -> stop_and_clear drains PUT #2, then retries DELETE 3 times and succeeds!
        release_put2_tx.send(()).unwrap();
        stop_handle
            .await
            .unwrap()
            .expect("retried DELETE succeeds on attempt 3");

        let events = timeline.lock().unwrap();
        let put2_end = events
            .iter()
            .position(|e| e == "PUT_END:2")
            .expect("PUT_END:2 present");
        let del1 = events
            .iter()
            .position(|e| e == "DELETE:1")
            .expect("DELETE:1 present");
        let del3 = events
            .iter()
            .position(|e| e == "DELETE:3")
            .expect("DELETE:3 present");
        assert!(
            put2_end < del1,
            "in-flight PUT must complete BEFORE DELETE starts: {events:?}"
        );
        assert!(del1 < del3);
        assert!(
            !events[del1..].iter().any(|e| e.starts_with("PUT_")),
            "no delayed PUT may ever land after DELETE: {events:?}"
        );

        // Verify monotonic seq and live turns payload.
        let payloads = put_payloads.lock().unwrap();
        assert_eq!(payloads.len(), 2);
        assert_eq!(payloads[0]["seq"], 1);
        assert_eq!(payloads[1]["seq"], 2);
        let turns = payloads[0]["turns"].as_array().expect("turns array");
        assert_eq!(turns.len(), 2);
        assert_eq!(turns[0]["seq"], 1);
        assert_eq!(turns[0]["speaker"], "Speaker 1");
        assert_eq!(turns[0]["text"], "First live line");
        assert_eq!(turns[0]["source"], "live");
        assert_eq!(turns[0]["audio_start_time"], 2.0);
        assert_eq!(turns[0]["audio_end_time"], 4.0);
        assert_eq!(turns[0]["timestamp"], "00:00:02");
        assert_eq!(turns[1]["seq"], 2);
        assert_eq!(turns[1]["text"], "Second live line");

        server.abort();
    }

    #[tokio::test]
    async fn p1_4_call_action_queue_single_flight_fifo_and_undo_reschedule_chains() {
        let _epoch_read = GLOBAL_EPOCH_TEST_GUARD.read().await;
        let _ = rustls::crypto::ring::default_provider().install_default();
        let pool = crate::database::test_pool().await;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}", listener.local_addr().unwrap());
        let received = Arc::new(Mutex::new(Vec::<(String, String)>::new()));
        let received_clone = received.clone();

        let server = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let rec = received_clone.clone();
                tokio::spawn(async move {
                    let Some((first_line, _, body)) = read_http_request(&mut socket).await else {
                        return;
                    };
                    if first_line.starts_with("POST /api/workspace/v1/call-actions ") {
                        let parsed: Value = serde_json::from_slice(&body).unwrap();
                        let id = parsed["id"].as_str().unwrap_or("").to_string();
                        let action = parsed["action"].as_str().unwrap_or("").to_string();
                        tokio::time::sleep(Duration::from_millis(20)).await;
                        rec.lock().unwrap().push((id, action));
                        write_http_json(&mut socket, 200, r#"{"ok":true,"status":"Saved"}"#).await;
                    } else {
                        write_http_json(&mut socket, 404, "{}").await;
                    }
                });
            }
        });

        let cfg = WorkspaceConfig {
            url: base_url.clone(),
            label: "Workspace A".into(),
            token: "ws_token_fifo_queue_1234".into(),
            scope: compute_workspace_scope(&base_url, "ws_token_fifo_queue_1234"),
        };

        let base_calls = vec![CallTask {
            editable: true,
            completed: false,
            pending_status: None,
            id: "task-chain".into(),
            title: "Follow up".into(),
            number: "+15550101".into(),
            due: "2026-12-16T20:00:00Z".into(),
            high_priority: false,
            company: "Acme".into(),
            source: "https://tasks.acme.example/chain".into(),
        }];

        // Enqueue complete -> reschedule -> reopen -> complete in rapid succession.
        // Every single step MUST be accepted and preserved in strict insertion order!
        assert!(enqueue_call_action_in_db(
            &pool,
            &cfg.scope,
            &base_calls,
            "task-chain",
            None,
            false,
            None,
        )
        .await
        .unwrap());
        assert!(enqueue_call_action_in_db(
            &pool,
            &cfg.scope,
            &base_calls,
            "task-chain",
            Some("2099-01-01T15:00:00Z".into()),
            false,
            None,
        )
        .await
        .unwrap());
        assert!(enqueue_call_action_in_db(
            &pool,
            &cfg.scope,
            &base_calls,
            "task-chain",
            None,
            true,
            None,
        )
        .await
        .unwrap());
        assert!(enqueue_call_action_in_db(
            &pool,
            &cfg.scope,
            &base_calls,
            "task-chain",
            None,
            false,
            None,
        )
        .await
        .unwrap());

        // Overlay applies all 4 actions in ORDER BY seq ASC.
        let mut overlaid = base_calls.clone();
        apply_sqlite_pending_call_actions(&pool, &cfg.scope, &mut overlaid).await;
        assert!(overlaid[0].completed);
        assert_eq!(overlaid[0].due, "2099-01-01T15:00:00Z");

        // Race TWO concurrent flushes behind a barrier: single-flight MUST submit each action exactly ONCE in FIFO order!
        let barrier = Arc::new(tokio::sync::Barrier::new(2));
        let f1 = {
            let p = pool.clone();
            let c = cfg.clone();
            let b = barrier.clone();
            tokio::spawn(async move {
                b.wait().await;
                flush_pending_call_actions(&p, &c).await.unwrap()
            })
        };
        let f2 = {
            let p = pool.clone();
            let c = cfg.clone();
            let b = barrier.clone();
            tokio::spawn(async move {
                b.wait().await;
                flush_pending_call_actions(&p, &c).await.unwrap()
            })
        };
        let (c1, c2) = tokio::join!(f1, f2);
        assert_eq!(c1.unwrap() + c2.unwrap(), 4);

        let sent = received.lock().unwrap();
        let actions: Vec<&str> = sent.iter().map(|(_, a)| a.as_str()).collect();
        let unique_ids: HashSet<&str> = sent.iter().map(|(id, _)| id.as_str()).collect();
        assert_eq!(
            actions,
            vec!["complete", "reschedule", "reopen", "complete"]
        );
        assert_eq!(unique_ids.len(), 4, "no action may be submitted twice");

        server.abort();
    }

    #[tokio::test]
    async fn p1_5_persisted_errors_never_contain_bearer_tokens_or_raw_echoed_bodies() {
        let _epoch_read = GLOBAL_EPOCH_TEST_GUARD.read().await;
        let _ = rustls::crypto::ring::default_provider().install_default();
        let secret = "ws_live_top_secret_9876543210";

        let sanitized_echo = sanitize_http_error(
            400,
            &format!(r#"{{"error":"Rejected Authorization: Bearer {secret}"}}"#),
            secret,
        );
        assert_eq!(sanitized_echo, "HTTP 400: request rejected");
        assert!(!sanitized_echo.contains(secret));
        assert!(!sanitized_echo.contains("Bearer"));

        let sanitized_plain =
            sanitize_http_error(403, "Invalid Bearer other_secret_token_xyz", secret);
        assert_eq!(sanitized_plain, "HTTP 403: request rejected");
        assert!(!sanitized_plain.contains("other_secret_token_xyz"));

        let long_clean = sanitize_http_error(422, &"a".repeat(500), secret);
        assert!(long_clean.chars().count() <= 200);
        assert!(long_clean.starts_with("HTTP 422: "));

        let red = sanitize_error_message(
            &format!("Failed with Bearer {secret} and token={secret}"),
            secret,
        );
        assert!(!red.contains(secret));
        assert!(red.chars().count() <= 200);

        // End-to-end SQLite check on flush_pending_call_actions receiving an HTTP 400 echoing the Bearer token.
        let pool = crate::database::test_pool().await;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}", listener.local_addr().unwrap());
        let secret_for_server = secret.to_string();
        let server = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let Some((first_line, _, _)) = read_http_request(&mut socket).await else {
                    continue;
                };
                if first_line.starts_with("POST /api/workspace/v1/call-actions ") {
                    let leaked = json!({
                        "error": format!("Bad auth header Bearer {secret_for_server} echoed back")
                    })
                    .to_string();
                    write_http_json(&mut socket, 400, &leaked).await;
                } else {
                    write_http_json(&mut socket, 404, "{}").await;
                }
            }
        });

        let cfg = WorkspaceConfig {
            url: base_url.clone(),
            label: "Workspace A".into(),
            token: secret.into(),
            scope: compute_workspace_scope(&base_url, secret),
        };
        let calls = vec![CallTask {
            editable: true,
            completed: false,
            pending_status: None,
            id: "task-err".into(),
            title: "Call".into(),
            number: "+15550101".into(),
            due: "2026-12-16T20:00:00Z".into(),
            high_priority: false,
            company: "Acme".into(),
            source: "https://tasks.acme.example/err".into(),
        }];
        enqueue_call_action_in_db(&pool, &cfg.scope, &calls, "task-err", None, false, None)
            .await
            .unwrap();
        flush_pending_call_actions(&pool, &cfg).await.unwrap();

        let stored_status = call_action_status(&pool, &cfg.scope, "task-err")
            .await
            .unwrap()
            .expect("status stored");
        assert!(!stored_status.contains(secret));
        assert!(!stored_status.contains("Bearer"));
        assert!(stored_status.len() <= 200);
        assert_eq!(stored_status, "HTTP 400: request rejected");

        server.abort();
    }

    #[tokio::test]
    async fn p1_6_disconnect_epoch_discards_stale_responses_and_propagates_credential_delete_errors(
    ) {
        let _epoch_write = GLOBAL_EPOCH_TEST_GUARD.write().await;
        let _ = rustls::crypto::ring::default_provider().install_default();
        let pool = crate::database::test_pool().await;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}", listener.local_addr().unwrap());

        let (entered_tx, mut entered_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        let gate = Arc::new(tokio::sync::Notify::new());
        let gate_clone = gate.clone();

        let server = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let tx = entered_tx.clone();
                let g = gate_clone.clone();
                tokio::spawn(async move {
                    let Some((first_line, _, _)) = read_http_request(&mut socket).await else {
                        return;
                    };
                    let _ = tx.send(first_line.clone());
                    g.notified().await;
                    if first_line.starts_with("GET /api/workspace/v1/agenda ") {
                        write_http_json(
                            &mut socket,
                            200,
                            &json!({
                                "account": "stale@ws-a.example",
                                "observed": "2026-12-16T20:00:00Z",
                                "events": [{
                                    "id": "evt-stale",
                                    "title": "Stale Event",
                                    "start": "2026-12-16T21:00:00Z",
                                    "end": "2026-12-16T22:00:00Z",
                                    "location": "",
                                    "online": true,
                                    "organizer": null,
                                    "invitees": []
                                }],
                                "calls": []
                            })
                            .to_string(),
                        )
                        .await;
                    } else if first_line.starts_with("GET /api/workspace/v1/contacts") {
                        write_http_json(
                            &mut socket,
                            200,
                            &json!({
                                "contacts": [{
                                    "id": "stale-1",
                                    "display_name": "Stale Contact",
                                    "email": "stale@ws-a.example"
                                }],
                                "total": 1
                            })
                            .to_string(),
                        )
                        .await;
                    } else if first_line.starts_with("GET /api/workspace/v1/briefs ") {
                        write_http_json(
                            &mut socket,
                            200,
                            &json!({
                                "briefs": [{
                                    "item_key": "event:stale",
                                    "notes": "Stale brief should never commit",
                                    "version": 1
                                }]
                            })
                            .to_string(),
                        )
                        .await;
                    } else {
                        write_http_json(&mut socket, 404, "{}").await;
                    }
                });
            }
        });

        let cfg = WorkspaceConfig {
            url: base_url.clone(),
            label: "Workspace A".into(),
            token: "ws_token_epoch_guard_1234".into(),
            scope: compute_workspace_scope(&base_url, "ws_token_epoch_guard_1234"),
        };

        clear_memory_caches();
        let start_epoch = workspace_epoch();

        let agenda_handle = {
            let p = pool.clone();
            let c = cfg.clone();
            tokio::spawn(async move { fetch_agenda_with_epoch(&p, &c, start_epoch, None).await })
        };
        let contacts_handle = {
            let c = cfg.clone();
            tokio::spawn(
                async move { search_workspace_contacts_inner(&c, start_epoch, None).await },
            )
        };
        let briefs_handle = {
            let p = pool.clone();
            let c = cfg.clone();
            tokio::spawn(async move { pull_remote_briefs_for_epoch(&p, &c, start_epoch).await })
        };

        // Wait for all 3 requests to be actively in-flight on the server.
        for _ in 0..3 {
            tokio::time::timeout(Duration::from_secs(2), entered_rx.recv())
                .await
                .expect("in-flight request reached server");
        }

        // Disconnect / switch happens while all 3 requests are in-flight!
        let next_epoch = bump_workspace_epoch();
        assert!(next_epoch > start_epoch);
        gate.notify_waiters();

        // All 3 stale responses MUST be discarded without caching or committing to SQLite!
        assert!(agenda_handle.await.unwrap().unwrap().is_none());
        assert!(contacts_handle.await.unwrap().contacts.is_empty());
        assert_eq!(briefs_handle.await.unwrap().unwrap(), (0, 0));

        assert!(AGENDA_CACHE.lock().unwrap().is_none());
        assert!(CONTACTS_CACHE.lock().unwrap().is_none());
        let committed_briefs: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM meeting_briefs WHERE item_key = 'event:stale'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(committed_briefs, 0);

        // Credential deletion MUST propagate keyring and fallback errors explicitly (never swallow).
        assert!(clear_workspace_token_with(|| Ok(()), || Ok(())).is_ok());
        let keyring_err =
            clear_workspace_token_with(|| Err("keyring access denied".into()), || Ok(()))
                .unwrap_err();
        assert!(keyring_err.contains("keyring access denied"));
        let fallback_err =
            clear_workspace_token_with(|| Ok(()), || Err("DPAPI fallback delete failed".into()))
                .unwrap_err();
        assert!(fallback_err.contains("DPAPI fallback delete failed"));
        let both_err = clear_workspace_token_with(
            || Err("keyring failed".into()),
            || Err("fallback failed".into()),
        )
        .unwrap_err();
        assert!(both_err.contains("keyring failed") && both_err.contains("fallback failed"));

        server.abort();
    }

    #[test]
    fn settings_write_failure_rolls_back_workspace_token_and_enforces_url_envelope() {
        let env_a = encode_bound_workspace_token("https://portal-a.example", "ws_token_alpha_orig")
            .unwrap();
        let env_b =
            encode_bound_workspace_token("https://portal-b.example", "ws_token_beta_new").unwrap();
        assert_eq!(
            decode_bound_workspace_token(&env_a, Some("HTTPS://PORTAL-A.EXAMPLE/")).as_deref(),
            Some("ws_token_alpha_orig")
        );
        assert_eq!(
            decode_bound_workspace_token(&env_a, Some("https://portal-b.example")),
            None,
            "URL-bound envelope for A MUST NOT decode for Workspace B"
        );
        assert_eq!(
            decode_bound_workspace_token(&env_b, Some("https://portal-a.example")),
            None,
            "URL-bound envelope for B MUST NOT decode for Workspace A"
        );
        assert_eq!(
            decode_bound_workspace_token(&env_b, None),
            None,
            "URL-bound envelope MUST NOT decode when unconfigured"
        );

        let stored_token = std::cell::RefCell::new(Some(env_a.clone()));
        let err = commit_workspace_settings_with(
            &ResolvedTokenAction::UseNew("ws_token_beta_new".into()),
            Some(&env_a),
            |t| {
                let encoded = encode_bound_workspace_token("https://portal-b.example", t)?;
                *stored_token.borrow_mut() = Some(encoded);
                Ok(())
            },
            |prev| {
                *stored_token.borrow_mut() = Some(prev.to_string());
                Ok(())
            },
            || {
                *stored_token.borrow_mut() = None;
                Ok(())
            },
            || Err("settings store write failed".into()),
        )
        .unwrap_err();
        assert!(err.contains("settings store write failed"));
        assert_eq!(stored_token.borrow().as_deref(), Some(env_a.as_str()));

        // When BOTH rollback restore AND clear_tok fail, B's envelope remains in keyring while
        // settings still point to A -> decoding for A MUST return None (never sending B's token to A).
        let stored_token2 = std::cell::RefCell::new(Some(env_a.clone()));
        let _ = commit_workspace_settings_with(
            &ResolvedTokenAction::UseNew("ws_token_beta_new".into()),
            Some(&env_a),
            |t| {
                let encoded = encode_bound_workspace_token("https://portal-b.example", t)?;
                *stored_token2.borrow_mut() = Some(encoded);
                Ok(())
            },
            |_| Err("keyring restore failed".into()),
            || Err("keyring clear failed".into()),
            || Err("disk full".into()),
        )
        .unwrap_err();
        let leftover = stored_token2.borrow().clone().unwrap();
        assert_eq!(
            decode_bound_workspace_token(&leftover, Some("https://portal-a.example")),
            None,
            "even under double restore+delete failure, Workspace A MUST NEVER decode B's envelope"
        );
    }

    #[tokio::test]
    async fn recording_retry_halts_on_revoked_consent_and_preserves_concurrent_local_edits() {
        let _epoch_read = GLOBAL_EPOCH_TEST_GUARD.read().await;
        let _ = rustls::crypto::ring::default_provider().install_default();
        let pool = crate::database::test_pool().await;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let base_url = format!("http://{addr}");
        let cfg = WorkspaceConfig {
            url: base_url.clone(),
            label: "Workspace A".into(),
            token: "ws_token_rec_retry_12345".into(),
            scope: compute_workspace_scope(&base_url, "ws_token_rec_retry_12345"),
        };

        let put_bodies: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let put_bodies_srv = put_bodies.clone();
        let get_paths: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let get_paths_srv = get_paths.clone();
        let (first_put_tx, mut first_put_rx) = tokio::sync::mpsc::channel::<()>(4);
        let gate = Arc::new(tokio::sync::Notify::new());
        let gate_srv = gate.clone();

        let server = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let put_bodies_srv = put_bodies_srv.clone();
                let get_paths_srv = get_paths_srv.clone();
                let first_put_tx = first_put_tx.clone();
                let gate_srv = gate_srv.clone();
                tokio::spawn(async move {
                    let Some((first_line, _, body_bytes)) = read_http_request(&mut socket).await
                    else {
                        return;
                    };
                    let mut parts = first_line.split_whitespace();
                    let method = parts.next().unwrap_or("");
                    let path = parts.next().unwrap_or("");
                    if method == "PUT" && path.starts_with("/api/workspace/v1/recordings/") {
                        let parsed: Value =
                            serde_json::from_slice(&body_bytes).unwrap_or(Value::Null);
                        let is_first = {
                            let mut guard = put_bodies_srv.lock().unwrap();
                            guard.push(parsed.clone());
                            guard.len() == 1 || parsed["expected_version"].as_i64() == Some(1)
                        };
                        if is_first && parsed["expected_version"].as_i64() == Some(1) {
                            let _ = first_put_tx.send(()).await;
                            gate_srv.notified().await;
                            write_http_json(
                                &mut socket,
                                409,
                                &json!({
                                    "error": "version_conflict",
                                    "current": {
                                        "id": parsed["id"],
                                        "title": "Remote Agent Title",
                                        "summary_markdown": "Remote Agent Summary",
                                        "version": 2,
                                        "pending_client_sync": true
                                    }
                                })
                                .to_string(),
                            )
                            .await;
                        } else {
                            write_http_json(
                                &mut socket,
                                200,
                                &json!({
                                    "id": parsed["id"],
                                    "version": 3,
                                    "pending_client_sync": false
                                })
                                .to_string(),
                            )
                            .await;
                        }
                    } else if method == "GET" && path.starts_with("/api/workspace/v1/recordings/") {
                        get_paths_srv.lock().unwrap().push(path.to_string());
                        write_http_json(
                            &mut socket,
                            200,
                            &json!({
                                "id": path.rsplit('/').next().unwrap_or(""),
                                "title": "Remote Agent Title",
                                "summary_markdown": "Remote Agent Summary",
                                "version": 2,
                                "pending_client_sync": true
                            })
                            .to_string(),
                        )
                        .await;
                    } else {
                        write_http_json(&mut socket, 404, "{}").await;
                    }
                });
            }
        });

        // Case 1: Consent revoked while attempt 0 is in flight -> ZERO follow-up GET, ZERO retry PUT,
        // and ZERO local overwrite!
        sqlx::query(
            "INSERT INTO meetings (id, title, created_at, updated_at, status)
             VALUES ('mtg-revoke', 'Original Title', '2026-12-16T10:00:00Z', '2026-12-16T10:00:00Z', 'stopped')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO meeting_publications (meeting_id, workspace_scope, state)
             VALUES ('mtg-revoke', ?, 'published')",
        )
        .bind(&cfg.scope)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO workspace_recording_sync (workspace_scope, meeting_id, last_pushed_hash, remote_version, last_remote_version, pending_push, updated_at)
             VALUES (?, 'mtg-revoke', 'h1', 1, '1', 1, '2026-12-16T10:00:00Z')",
        )
        .bind(&cfg.scope)
        .execute(&pool)
        .await
        .unwrap();

        let p1 = pool.clone();
        let c1 = cfg.clone();
        let h1 =
            tokio::spawn(async move { push_recording_to_workspace(&p1, &c1, "mtg-revoke").await });
        tokio::time::timeout(Duration::from_secs(2), first_put_rx.recv())
            .await
            .expect("first PUT reached server");
        // Revoke consent mid-flight!
        sqlx::query(
            "UPDATE meeting_publications SET state = 'held' WHERE meeting_id = 'mtg-revoke'",
        )
        .execute(&pool)
        .await
        .unwrap();
        gate.notify_waiters();
        assert!(!h1.await.unwrap().unwrap());
        assert_eq!(put_bodies.lock().unwrap().len(), 1);
        assert!(
            get_paths.lock().unwrap().is_empty(),
            "revoked consent MUST NOT issue follow-up GET on 409 conflict"
        );
        let title_after_revoke: String =
            sqlx::query_scalar("SELECT title FROM meetings WHERE id = 'mtg-revoke'")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(title_after_revoke, "Original Title");

        // Case 2: User edits title locally while attempt 0 is in flight -> conflict recovery preserves local title
        // while still applying remote summary_markdown, and attempt 1 pushes the user's new title at expected_version=2!
        put_bodies.lock().unwrap().clear();
        get_paths.lock().unwrap().clear();
        sqlx::query(
            "INSERT INTO meetings (id, title, created_at, updated_at, status)
             VALUES ('mtg-local-edit', 'Initial Title', '2026-12-16T10:00:00Z', '2026-12-16T10:00:00Z', 'stopped')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO meeting_publications (meeting_id, workspace_scope, state)
             VALUES ('mtg-local-edit', ?, 'published')",
        )
        .bind(&cfg.scope)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO workspace_recording_sync (workspace_scope, meeting_id, last_pushed_hash, remote_version, last_remote_version, pending_push, updated_at)
             VALUES (?, 'mtg-local-edit', 'h1', 1, '1', 1, '2026-12-16T10:00:00Z')",
        )
        .bind(&cfg.scope)
        .execute(&pool)
        .await
        .unwrap();

        let p2 = pool.clone();
        let c2 = cfg.clone();
        let h2 =
            tokio::spawn(
                async move { push_recording_to_workspace(&p2, &c2, "mtg-local-edit").await },
            );
        tokio::time::timeout(Duration::from_secs(2), first_put_rx.recv())
            .await
            .expect("second test first PUT reached server");
        sqlx::query(
            "UPDATE meetings SET title = 'User Concurrent Title' WHERE id = 'mtg-local-edit'",
        )
        .execute(&pool)
        .await
        .unwrap();
        gate.notify_waiters();
        assert!(h2.await.unwrap().unwrap());

        let bodies = put_bodies.lock().unwrap().clone();
        assert_eq!(bodies.len(), 2);
        assert_eq!(bodies[1]["expected_version"].as_i64(), Some(2));
        assert_eq!(bodies[1]["title"].as_str(), Some("User Concurrent Title"));
        assert_eq!(
            bodies[1]["summary_markdown"].as_str(),
            Some("Remote Agent Summary")
        );

        server.abort();
    }

    #[tokio::test]
    async fn c2b_regressions_monotonic_brief_conflict_concurrent_recording_sync_redaction_and_cache_delete(
    ) {
        let _epoch_read = GLOBAL_EPOCH_TEST_GUARD.read().await;
        let _ = rustls::crypto::ring::default_provider().install_default();
        let pool = crate::database::test_pool().await;
        let scope = compute_workspace_scope("https://ws-c2b.example", "ws_token_c2b_123456");

        // 1. P1 #1: Out-of-order and overlapping brief updates (v6 + v5 concurrently) MUST NOT regress conflict_notes or conflict_version.
        crate::briefs::save_brief_in_scope(&pool, &scope, "event:mono", "Local edits", 0)
            .await
            .unwrap();
        let brief_v6 = RemoteBrief {
            item_key: "event:mono".into(),
            notes: "Remote v6 newer".into(),
            version: 6,
            content_sha256: None,
        };
        let brief_v5 = RemoteBrief {
            item_key: "event:mono".into(),
            notes: "Remote v5 stale".into(),
            version: 5,
            content_sha256: None,
        };
        let (r6, r5) = tokio::join!(
            apply_remote_brief(&pool, &scope, &brief_v6),
            apply_remote_brief(&pool, &scope, &brief_v5)
        );
        r6.unwrap();
        r5.unwrap();
        let res_stale = apply_remote_brief(
            &pool,
            &scope,
            &RemoteBrief {
                item_key: "event:mono".into(),
                notes: "Remote v5 stale".into(),
                version: 5,
                content_sha256: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(res_stale, (false, false));
        let row_mono = crate::briefs::read_brief_with_sync(&pool, "event:mono", &scope)
            .await
            .unwrap();
        assert_eq!(row_mono.notes, "Local edits");
        assert_eq!(row_mono.conflict_notes.as_deref(), Some("Remote v6 newer"));
        assert_eq!(row_mono.conflict_version, Some(6));

        // 1b. P0 #3: Saving a token with a blank/missing Workspace URL MUST fail closed so no raw unbound token can be stored.
        assert!(resolve_token_for_save(
            None,
            Some("https://ws-c2b.example"),
            Some("ws_new_unbound_token_1234"),
            Some("ws_token_c2b_123456"),
        )
        .is_err());
        assert!(resolve_token_for_save(
            Some("   "),
            Some("https://ws-c2b.example"),
            Some("ws_new_unbound_token_1234"),
            Some("ws_token_c2b_123456"),
        )
        .is_err());

        // 2. P1 #5: JSON without `message`/`error`, quoted values with spaces, and short/unsigned JWTs MUST be sanitized.
        let tok = "ws_secret_c2b_99999";
        assert_eq!(
            sanitize_http_error(401, r#"{"access_token":"secret_abc_123"}"#, tok),
            "HTTP 401: request rejected"
        );
        assert_eq!(
            sanitize_http_error(500, r#"{"debug":{"headers":{"x":"y"}}}"#, tok),
            "HTTP 500: request rejected"
        );
        assert_eq!(
            sanitize_http_error(
                401,
                r#"{"message":"Rejected token=\"my secret value\""}"#,
                tok
            ),
            "HTTP 401: request rejected"
        );
        assert_eq!(
            sanitize_http_error(401, r#"{"message":"Rejected password='two words'"}"#, tok),
            "HTTP 401: request rejected"
        );
        assert_eq!(
            sanitize_http_error(401, "Rejected eyJhbGciOiJub25lIn0.eyJhIjoxfQ.sig1", tok),
            "HTTP 401: request rejected"
        );
        assert_eq!(
            sanitize_http_error(401, "Rejected eyJhbGciOiJub25lIn0.eyJhIjoxfQ.", tok),
            "HTTP 401: request rejected"
        );
        assert_eq!(
            sanitize_http_error(401, "Rejected eyJa.b.c", tok),
            "HTTP 401: request rejected"
        );
        assert_eq!(
            sanitize_http_error(401, "Rejected eyJab.xy.", tok),
            "HTTP 401: request rejected"
        );
        let redacted_msg = sanitize_error_message(
            r#"Upstream failed: password="two secret words" token='quoted secret' eyJa.b.c eyJab.xy."#,
            tok,
        );
        assert!(!redacted_msg.contains("two secret words"));
        assert!(!redacted_msg.contains("words"));
        assert!(!redacted_msg.contains("quoted secret"));
        assert!(!redacted_msg.contains("eyJa.b.c"));
        assert!(!redacted_msg.contains("eyJab.xy."));

        // 1c. P1 #1: Stale lower brief version (v5) matching local text while pending_push=1 at known v6
        // MUST NOT clear pending_push, so a subsequent v7 surfaces a conflict instead of overwriting local text.
        crate::briefs::save_brief_in_scope(&pool, &scope, "event:stale-eq", "v5 text", 0)
            .await
            .unwrap();
        sqlx::query(
            "UPDATE workspace_brief_sync SET remote_version = 6, pending_push = 1 WHERE workspace_scope = ? AND item_key = 'event:stale-eq'",
        )
        .bind(&scope)
        .execute(&pool)
        .await
        .unwrap();
        let brief_stale_eq = RemoteBrief {
            item_key: "event:stale-eq".into(),
            notes: "v5 text".into(),
            version: 5,
            content_sha256: None,
        };
        assert_eq!(
            apply_remote_brief(&pool, &scope, &brief_stale_eq)
                .await
                .unwrap(),
            (false, false)
        );
        let pending_after_stale: i64 = sqlx::query_scalar(
            "SELECT pending_push FROM workspace_brief_sync WHERE workspace_scope = ? AND item_key = 'event:stale-eq'",
        )
        .bind(&scope)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(
            pending_after_stale, 1,
            "stale v5 matching local text MUST NOT clear pending_push at known v6"
        );
        let brief_v7 = RemoteBrief {
            item_key: "event:stale-eq".into(),
            notes: "Remote v7 text".into(),
            version: 7,
            content_sha256: None,
        };
        assert_eq!(
            apply_remote_brief(&pool, &scope, &brief_v7).await.unwrap(),
            (false, true)
        );
        let after_v7 = crate::briefs::read_brief_with_sync(&pool, "event:stale-eq", &scope)
            .await
            .unwrap();
        assert_eq!(after_v7.notes, "v5 text");
        assert_eq!(after_v7.conflict_notes.as_deref(), Some("Remote v7 text"));
        assert_eq!(after_v7.conflict_version, Some(7));

        // 3. P1 #6: remove_disk_agenda_cache_at ignores NotFound but propagates real fs errors (e.g., directory).
        let tmp = tempfile::tempdir().unwrap();
        let missing = tmp.path().join("does-not-exist.json");
        assert!(remove_disk_agenda_cache_at(&missing).is_ok());
        let dir_path = tmp.path().join("unremovable-dir");
        std::fs::create_dir(&dir_path).unwrap();
        assert!(remove_disk_agenda_cache_at(&dir_path).is_err());

        // 4. P1 #2: Concurrent local edit during pull_recording_from_workspace AND during successful PUT.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}", listener.local_addr().unwrap());
        let cfg = WorkspaceConfig {
            url: base_url.clone(),
            label: "Workspace C2B".into(),
            token: "ws_token_c2b_sync_1234".into(),
            scope: compute_workspace_scope(&base_url, "ws_token_c2b_sync_1234"),
        };

        let (entered_tx, mut entered_rx) = tokio::sync::mpsc::channel::<String>(4);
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
                    let Some((first_line, _, _)) = read_http_request(&mut socket).await else {
                        return;
                    };
                    let mut parts = first_line.split_whitespace();
                    let method = parts.next().unwrap_or("").to_string();
                    let path = parts.next().unwrap_or("").to_string();
                    let _ = entered_tx.send(format!("{method} {path}")).await;
                    gate_srv.notified().await;
                    if method == "GET" && path.ends_with("/mtg-pull-eq-race") {
                        write_http_json(
                            &mut socket,
                            200,
                            &json!({
                                "id": "mtg-pull-eq-race",
                                "title": "Start Equal Title",
                                "version": 3,
                                "pending_client_sync": false
                            })
                            .to_string(),
                        )
                        .await;
                    } else if method == "GET" && path.ends_with("/mtg-stale-409") {
                        write_http_json(
                            &mut socket,
                            200,
                            &json!({
                                "id": "mtg-stale-409",
                                "title": "Stale Remote v5 Title",
                                "version": 5,
                                "pending_client_sync": false
                            })
                            .to_string(),
                        )
                        .await;
                    } else if method == "GET" {
                        write_http_json(
                            &mut socket,
                            200,
                            &json!({
                                "id": "mtg-pull-race",
                                "title": "Remote Stale Title",
                                "summary_markdown": "Remote Fresh Summary",
                                "version": 3,
                                "pending_client_sync": true
                            })
                            .to_string(),
                        )
                        .await;
                    } else if method == "PUT" {
                        write_http_json(
                            &mut socket,
                            200,
                            &json!({
                                "id": "mtg-push-race",
                                "version": 2,
                                "pending_client_sync": false
                            })
                            .to_string(),
                        )
                        .await;
                    } else {
                        write_http_json(&mut socket, 404, "{}").await;
                    }
                });
            }
        });

        // 4a: Pull race -> local title edit during GET is preserved, remote summary applies, pending_push becomes 1.
        sqlx::query(
            "INSERT INTO meetings (id, title, created_at, updated_at, status)
             VALUES ('mtg-pull-race', 'Start Title', '2026-12-16T10:00:00Z', '2026-12-16T10:00:00Z', 'stopped')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO meeting_publications (meeting_id, workspace_scope, state)
             VALUES ('mtg-pull-race', ?, 'published')",
        )
        .bind(&cfg.scope)
        .execute(&pool)
        .await
        .unwrap();

        let p_pull = pool.clone();
        let c_pull = cfg.clone();
        let pull_task = tokio::spawn(async move {
            pull_recording_from_workspace(&p_pull, &c_pull, "mtg-pull-race").await
        });
        let req_line = tokio::time::timeout(Duration::from_secs(2), entered_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(req_line.starts_with("GET "));
        sqlx::query(
            "UPDATE meetings SET title = 'User Local Pull Edit' WHERE id = 'mtg-pull-race'",
        )
        .execute(&pool)
        .await
        .unwrap();
        gate.notify_waiters();
        assert!(pull_task.await.unwrap().unwrap());
        let pull_title: String =
            sqlx::query_scalar("SELECT title FROM meetings WHERE id = 'mtg-pull-race'")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(pull_title, "User Local Pull Edit");
        let pull_pending: i64 = sqlx::query_scalar(
            "SELECT pending_push FROM workspace_recording_sync WHERE workspace_scope = ? AND meeting_id = 'mtg-pull-race'",
        )
        .bind(&cfg.scope)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(pull_pending, 1);

        // 4b: Push race -> local title edit during 200 PUT preserves pending_push = 1 while advancing remote_version = 2.
        sqlx::query(
            "INSERT INTO meetings (id, title, created_at, updated_at, status)
             VALUES ('mtg-push-race', 'Before Push', '2026-12-16T10:00:00Z', '2026-12-16T10:00:00Z', 'stopped')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO meeting_publications (meeting_id, workspace_scope, state)
             VALUES ('mtg-push-race', ?, 'published')",
        )
        .bind(&cfg.scope)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO workspace_recording_sync (workspace_scope, meeting_id, last_pushed_hash, remote_version, last_remote_version, pending_push, updated_at)
             VALUES (?, 'mtg-push-race', 'h0', 1, '1', 1, '2026-12-16T10:00:00Z')",
        )
        .bind(&cfg.scope)
        .execute(&pool)
        .await
        .unwrap();

        let p_push = pool.clone();
        let c_push = cfg.clone();
        let push_task = tokio::spawn(async move {
            push_recording_to_workspace(&p_push, &c_push, "mtg-push-race").await
        });
        let req_line2 = tokio::time::timeout(Duration::from_secs(2), entered_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(req_line2.starts_with("PUT "));
        sqlx::query("UPDATE meetings SET title = 'Edited Mid-PUT' WHERE id = 'mtg-push-race'")
            .execute(&pool)
            .await
            .unwrap();
        gate.notify_waiters();
        assert!(push_task.await.unwrap().unwrap());
        let (push_ver, push_pending): (i64, i64) = sqlx::query_as(
            "SELECT remote_version, pending_push FROM workspace_recording_sync WHERE workspace_scope = ? AND meeting_id = 'mtg-push-race'",
        )
        .bind(&cfg.scope)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(push_ver, 2);
        assert_eq!(
            push_pending, 1,
            "concurrent local edit during 200 PUT MUST retain pending_push = 1"
        );

        // 4c: Equal-version GET race -> concurrent local edit still marks pending_push = 1 even when should_apply is false.
        sqlx::query(
            "INSERT INTO meetings (id, title, created_at, updated_at, status)
             VALUES ('mtg-pull-eq-race', 'Start Equal Title', '2026-12-16T10:00:00Z', '2026-12-16T10:00:00Z', 'stopped')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO meeting_publications (meeting_id, workspace_scope, state)
             VALUES ('mtg-pull-eq-race', ?, 'published')",
        )
        .bind(&cfg.scope)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO workspace_recording_sync (workspace_scope, meeting_id, last_pushed_hash, remote_version, last_remote_version, pending_push, updated_at)
             VALUES (?, 'mtg-pull-eq-race', 'h3', 3, '3', 0, '2026-12-16T10:00:00Z')",
        )
        .bind(&cfg.scope)
        .execute(&pool)
        .await
        .unwrap();
        let p_eq = pool.clone();
        let c_eq = cfg.clone();
        let eq_task = tokio::spawn(async move {
            pull_recording_from_workspace(&p_eq, &c_eq, "mtg-pull-eq-race").await
        });
        let req_line3 = tokio::time::timeout(Duration::from_secs(2), entered_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(req_line3.contains("mtg-pull-eq-race"));
        sqlx::query(
            "UPDATE meetings SET title = 'Edited During Equal GET' WHERE id = 'mtg-pull-eq-race'",
        )
        .execute(&pool)
        .await
        .unwrap();
        gate.notify_waiters();
        assert!(!eq_task.await.unwrap().unwrap());
        let eq_pending: i64 = sqlx::query_scalar(
            "SELECT pending_push FROM workspace_recording_sync WHERE workspace_scope = ? AND meeting_id = 'mtg-pull-eq-race'",
        )
        .bind(&cfg.scope)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(
            eq_pending, 1,
            "local edit during equal-version GET MUST mark pending_push = 1"
        );

        // 4d: Stale 409 recovery (remote GET returns v5 while SQLite already has v6) MUST NOT regress remote_version or overwrite title.
        sqlx::query(
            "INSERT INTO meetings (id, title, created_at, updated_at, status)
             VALUES ('mtg-stale-409', 'Fresh Local v6 Title', '2026-12-16T10:00:00Z', '2026-12-16T10:00:00Z', 'stopped')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO meeting_publications (meeting_id, workspace_scope, state)
             VALUES ('mtg-stale-409', ?, 'published')",
        )
        .bind(&cfg.scope)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO workspace_recording_sync (workspace_scope, meeting_id, last_pushed_hash, remote_version, last_remote_version, pending_push, updated_at)
             VALUES (?, 'mtg-stale-409', 'h6', 6, '6', 1, '2026-12-16T10:00:00Z')",
        )
        .bind(&cfg.scope)
        .execute(&pool)
        .await
        .unwrap();
        let (_, base_409) = capture_local_recording_baseline(&pool, "mtg-stale-409")
            .await
            .unwrap()
            .unwrap();
        let http_client_test = http_client(10).unwrap();
        let p_409 = pool.clone();
        let c_409 = cfg.clone();
        let epoch_now = workspace_epoch();
        let task_409 = tokio::spawn(async move {
            recover_recording_from_conflict(
                &p_409,
                &http_client_test,
                &c_409,
                "mtg-stale-409",
                epoch_now,
                &json!({"current": {"version": 5, "title": "Stale Remote v5 Title"}}),
                4,
                &base_409,
            )
            .await
        });
        let req_line4 = tokio::time::timeout(Duration::from_secs(2), entered_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(req_line4.contains("mtg-stale-409"));
        gate.notify_waiters();
        let recovered_ver = task_409.await.unwrap().unwrap();
        assert_eq!(recovered_ver, Some(6));
        let (stored_ver_409, stored_ver_str_409): (i64, String) = sqlx::query_as(
            "SELECT remote_version, last_remote_version FROM workspace_recording_sync WHERE workspace_scope = ? AND meeting_id = 'mtg-stale-409'",
        )
        .bind(&cfg.scope)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(stored_ver_409, 6);
        assert_eq!(stored_ver_str_409, "6");
        let title_409: String =
            sqlx::query_scalar("SELECT title FROM meetings WHERE id = 'mtg-stale-409'")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(title_409, "Fresh Local v6 Title");

        server.abort();
    }
}
