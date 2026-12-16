// audio/recording_commands.rs
//
// Tauri commands for recording. Rust owns the whole meeting lifecycle: start creates the
// meeting row (status 'recording') and its folder; stop drains the live transcript, closes
// the audio journal, marks the meeting 'stopped', hands it to the final transcript and
// queues the `audio.mp4` encode in the background (`audio_save`).

use log::{error, info, warn};
use serde::Serialize;
use std::collections::VecDeque;
use std::path::Path;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use tauri::{AppHandle, Emitter, Manager, Runtime};
use tauri_plugin_dialog::DialogExt;

use super::device_monitor::MicEvent;
use super::devices::list_input_devices;
use super::mic_processing::MicIsolationPreference;
use super::recording_manager::{LiveSetup, RecordingManager};
use super::recording_saver::MeetingTarget;
use super::recording_state::{ErrorProvenance, StreamErrorEvent};
use super::stream::{
    SystemSource, SystemStream, ALL_SYSTEM_DEVICE, ALL_SYSTEM_LABEL, CHROME_APP_DEVICE,
    CHROME_APP_LABEL,
};
use super::{
    default_input_device, default_output_device, parse_audio_device, AudioDevice, DeviceType,
};
use crate::database::models::meeting_status;
use crate::database::repositories::meeting::{MeetingsRepository, NewMeeting};
use crate::live::{LiveConfig, LiveLine, TauriLiveSink};
use crate::recording_context::{CalendarEvent, RecordingContext, RecordingMode};
use crate::state::AppState;
use crate::voice::VoiceService;

// ============================================================================
// GLOBAL STATE
// ============================================================================

static IS_RECORDING: AtomicBool = AtomicBool::new(false);

/// True for the whole `stop_recording` tail. The mic-disconnect fallback checks it so a
/// fallback queued before Stop does not retry against a taken manager.
static IS_RECORDING_STOPPING: AtomicBool = AtomicBool::new(false);

static RECORDING_MANAGER: Mutex<Option<RecordingManager>> = Mutex::new(None);

/// Serializes start and stop so they never interleave.
pub(crate) static LIFECYCLE_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Zero-sized witness proving the caller holds `LIFECYCLE_LOCK` for the duration of an internal
/// locked helper (such as `apply_saved_mic_isolation_preference_locked`).
#[derive(Clone, Copy)]
pub(crate) struct LifecycleLockWitness(());

impl LifecycleLockWitness {
    pub(crate) fn from_guard(_guard: &tokio::sync::MutexGuard<'_, ()>) -> Self {
        Self(())
    }
}

/// Recording is live and not being torn down.
fn recording_live() -> bool {
    IS_RECORDING.load(Ordering::SeqCst) && !IS_RECORDING_STOPPING.load(Ordering::SeqCst)
}

fn lock_manager() -> std::sync::MutexGuard<'static, Option<RecordingManager>> {
    RECORDING_MANAGER
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Recording is live AND the global manager is still the session `s` belongs to (and neither
/// stopping nor discarding). Never call while holding `RECORDING_MANAGER` (non-reentrant).
fn session_live(s: &Arc<super::RecordingState>) -> bool {
    recording_live()
        && s.is_recording()
        && !s.is_stopping()
        && !s.is_discarding()
        && lock_manager()
            .as_ref()
            .is_some_and(|m| Arc::ptr_eq(m.get_state(), s))
}

/// Same liveness predicate when the caller already holds `lock_manager()`.
fn manager_session_live(manager: &RecordingManager, session: &Arc<super::RecordingState>) -> bool {
    recording_live()
        && manager.is_recording()
        && !manager.is_stopping()
        && !session.is_discarding()
        && Arc::ptr_eq(manager.get_state(), session)
}

async fn wait_for_shutdown(rx: &mut tokio::sync::watch::Receiver<bool>) {
    let _ = rx.wait_for(|&stopped| stopped).await;
}

fn emit_system_device_changed<R: Runtime>(app: &AppHandle<R>, device_name: Option<String>) {
    let _ = app.emit(
        "system-device-changed",
        serde_json::json!({ "device_name": device_name }),
    );
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PreLockStopAction {
    Save,
    Discard,
}

/// Immediately freezes capture admission (and active duration snapshot on Save), signals recovery
/// shutdown, and cancels pending recovery ownership tokens on `session`. Returns `false` if the
/// session was already stopping or discarding.
fn freeze_session_for_stop(
    session: &super::RecordingState,
    action: PreLockStopAction,
    cancel_recoveries: impl FnOnce(),
) -> bool {
    if session.is_stopping() || session.is_discarding() {
        return false;
    }
    match action {
        PreLockStopAction::Save => session.begin_stopping_save(),
        PreLockStopAction::Discard => session.begin_discarding(),
    }
    cancel_recoveries();
    true
}

enum PreLockFreezeResult {
    Frozen {
        session: Arc<super::RecordingState>,
        meeting_id: String,
    },
    AlreadyStopping,
    NoActiveManager,
}

/// Briefly acquires the sync `RECORDING_MANAGER` mutex (never held across awaits/I/O) BEFORE
/// waiting on `LIFECYCLE_LOCK` so Stop/Discard immediately stops admitting audio, freezes saved
/// duration, and cancels in-flight recoveries.
fn freeze_recording_before_lifecycle_lock(action: PreLockStopAction) -> PreLockFreezeResult {
    let mut guard = lock_manager();
    let Some(manager) = guard.as_mut() else {
        return PreLockFreezeResult::NoActiveManager;
    };
    let session = manager.get_state().clone();
    let meeting_id = manager.target().meeting_id.clone();
    if freeze_session_for_stop(&session, action, || manager.cancel_pending_recoveries()) {
        PreLockFreezeResult::Frozen {
            session,
            meeting_id,
        }
    } else {
        PreLockFreezeResult::AlreadyStopping
    }
}

/// Clears `IS_RECORDING_STOPPING` on every exit path of the stop tail.
struct StoppingGuard;
impl StoppingGuard {
    fn new() -> Self {
        IS_RECORDING_STOPPING.store(true, Ordering::SeqCst);
        StoppingGuard
    }
}
impl Drop for StoppingGuard {
    fn drop(&mut self) {
        IS_RECORDING_STOPPING.store(false, Ordering::SeqCst);
    }
}

// ============================================================================
// PUBLIC TYPES
// ============================================================================

#[derive(Debug, Clone, Serialize)]
pub struct RecordingStarted {
    pub meeting_id: String,
    pub folder_path: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct RecordingStopped {
    pub meeting_id: String,
    pub folder_path: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct RecordingDiscarded {
    pub meeting_id: String,
    pub brief_key: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct MicIsolationState {
    pub active: bool,
    pub override_enabled: Option<bool>,
    pub expected_active: bool,
}

// ============================================================================
// DEVICE RESOLUTION
// ============================================================================

/// A selected microphone falls back cleanly to the Windows default if disconnected at start.
fn resolve_mic_or_default<R: Runtime>(
    app: &AppHandle<R>,
    requested_name: Option<&str>,
) -> Result<Option<Arc<AudioDevice>>, String> {
    if let Some(name) = requested_name {
        match parse_audio_device(name) {
            Ok(device) => return Ok(Some(Arc::new(device))),
            Err(e) => warn!(
                "Requested microphone '{}' unavailable ({}); falling back to default input",
                name, e
            ),
        }
    }
    match default_input_device() {
        Ok(device) => Ok(Some(Arc::new(device))),
        Err(e) => {
            warn!("Default microphone unavailable: {e}");
            let _ = app.emit("mic-unavailable", serde_json::json!({}));
            Ok(None)
        }
    }
}

/// Resolve the system source: requested (parsed; `app:system` is system-wide process
/// loopback excluding Meetily, `app:chrome` is Chrome process loopback) -> system-wide
/// process loopback (when supported) -> default render endpoint -> none.
pub fn resolve_system_or_default(
    requested_name: Option<&str>,
) -> Result<Option<SystemSource>, String> {
    if let Some(name) = requested_name {
        match parse_audio_device(name) {
            Ok(device) => {
                info!("Using requested system audio: '{}'", device.name);
                let source = SystemSource::for_device(Arc::new(device));
                source.check().map_err(|e| e.to_string())?;
                return Ok(Some(source));
            }
            Err(e) => warn!(
                "Requested system audio '{}' not available: {} - using the default",
                name, e
            ),
        }
    }
    if app_loopback::is_supported() {
        info!(
            "Using system-wide process loopback: '{}'",
            ALL_SYSTEM_DEVICE
        );
        return Ok(Some(SystemSource::AllSystemAudio));
    }
    match default_output_device() {
        Ok(device) => {
            info!("Using default system audio: '{}'", device.name);
            Ok(Some(SystemSource::Endpoint(Arc::new(device))))
        }
        Err(e) => {
            warn!(
                "No system audio available: {} - recording microphone only",
                e
            );
            Ok(None)
        }
    }
}

// ============================================================================
// DEVICE COMMANDS
// ============================================================================

#[tauri::command]
pub async fn get_audio_devices() -> Result<Vec<AudioDevice>, String> {
    let mut devices = super::list_audio_devices()
        .await
        .map_err(|e| format!("Failed to list audio devices: {}", e))?;
    if app_loopback::is_supported() {
        devices.push(AudioDevice::with_label(
            ALL_SYSTEM_DEVICE,
            DeviceType::Output,
            ALL_SYSTEM_LABEL,
        ));
        devices.push(AudioDevice::with_label(
            CHROME_APP_DEVICE,
            DeviceType::Output,
            CHROME_APP_LABEL,
        ));
    }
    Ok(devices)
}

#[tauri::command]
pub async fn start_audio_level_monitoring(
    app: AppHandle,
    device_names: Vec<String>,
) -> Result<(), String> {
    if IS_RECORDING.load(Ordering::SeqCst) {
        return Err("Stop the recording before testing devices".to_string());
    }
    super::level_monitor::start_monitoring(app, device_names)
        .await
        .map_err(|e| format!("Failed to start audio level monitoring: {}", e))
}

#[tauri::command]
pub async fn stop_audio_level_monitoring() -> Result<(), String> {
    super::level_monitor::stop_monitoring();
    Ok(())
}

// ============================================================================
// RECORDING COMMANDS
// ============================================================================

/// Start recording a new meeting: creates the meeting row (status `recording`) and its
/// folder, then starts capture. A `None` device means the system default.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn start_recording_with_devices_and_meeting(
    app: AppHandle,
    mic_device_name: Option<String>,
    system_device_name: Option<String>,
    meeting_name: String,
    recording_mode: RecordingMode,
    calendar_event: Option<CalendarEvent>,
    publish_to_workspace: bool,
    brief_key: Option<String>,
    contact: Option<crate::briefs::CallContact>,
) -> Result<RecordingStarted, String> {
    let _lifecycle = LIFECYCLE_LOCK.lock().await;
    if IS_RECORDING.load(Ordering::SeqCst) {
        return Err("Recording already in progress".to_string());
    }
    let result = start_recording(
        &app,
        mic_device_name,
        system_device_name,
        meeting_name,
        recording_mode,
        calendar_event,
        publish_to_workspace,
        brief_key,
        contact,
    )
    .await;
    // Every outcome, failures included, puts the tray back in step with the real state.
    crate::tray::update_tray_menu(&app);
    result
}

#[allow(clippy::too_many_arguments)]
async fn start_recording(
    app: &AppHandle,
    mic_device_name: Option<String>,
    system_device_name: Option<String>,
    meeting_name: String,
    mode: RecordingMode,
    calendar_event: Option<CalendarEvent>,
    publish_to_workspace: bool,
    brief_key: Option<String>,
    contact: Option<crate::briefs::CallContact>,
) -> Result<RecordingStarted, String> {
    info!(
        "Starting recording: mic={:?}, system={:?}, meeting={:?}, mode={:?}",
        mic_device_name, system_device_name, meeting_name, mode
    );
    let title = meeting_name.trim().to_string();
    if title.is_empty() {
        return Err("A meeting title is required".into());
    }
    let _ = app.emit("recording-starting", serde_json::json!({}));
    crate::tray::set_tray_state(app, crate::tray::RecordingState::Starting);

    let follow_default_mic = mic_device_name.is_none();
    let microphone_device = resolve_mic_or_default(app, mic_device_name.as_deref())?;
    let system_source = resolve_system_or_default(system_device_name.as_deref())?;
    if microphone_device.is_none() && system_source.is_none() {
        return Err("No available microphone or computer audio source found".into());
    }
    // The device test holds the same devices open.
    super::level_monitor::stop_monitoring();

    let base_folder = super::recording_preferences::recordings_folder(app)?;
    let folder = super::audio_processing::create_meeting_folder(&base_folder, &title)
        .map_err(|e| format!("Failed to create meeting folder: {}", e))?;
    let folder_path = folder.to_string_lossy().to_string();

    let meeting_id = format!("meeting-{}", uuid::Uuid::new_v4());
    let context = RecordingContext {
        brief_key: brief_key.or_else(|| calendar_event.as_ref().map(|e| format!("event:{}", e.id))),
        mode,
        calendar_event,
    };
    if let Err(e) = context.save(&folder) {
        remove_folder(&folder);
        return Err(format!("Could not save recording options: {e}"));
    }
    let pool = app.state::<AppState>().db_manager.pool().clone();
    if let Err(e) = MeetingsRepository::create(
        &pool,
        &NewMeeting {
            id: &meeting_id,
            title: &title,
            folder_path: &folder_path,
            status: meeting_status::RECORDING,
        },
    )
    .await
    {
        remove_folder(&folder);
        return Err(format!("Failed to create meeting: {}", e));
    }

    if let Some(key) = context
        .brief_key
        .as_ref()
        .filter(|k| k.starts_with("event:"))
    {
        if let Err(error) = sqlx::query("INSERT INTO meeting_reviews(meeting_id,brief_key) VALUES(?,?) ON CONFLICT(meeting_id) DO UPDATE SET brief_key=excluded.brief_key")
            .bind(&meeting_id).bind(key).execute(&pool).await {
            let _ = MeetingsRepository::delete(&pool, &meeting_id).await;
            remove_folder(&folder);
            return Err(format!("Could not save calendar link: {error}"));
        }
    }
    if let Some(key) = context
        .brief_key
        .as_deref()
        .filter(|k| k.starts_with("task:"))
    {
        if let Err(e) = sqlx::query(
            "INSERT INTO call_destinations(meeting_id,task_key,name,number) VALUES(?,?,?,?)",
        )
        .bind(&meeting_id)
        .bind(key)
        .bind(contact.as_ref().map(|c| &c.name))
        .bind(contact.as_ref().map(|c| &c.number))
        .execute(&pool)
        .await
        {
            let _ = MeetingsRepository::delete(&pool, &meeting_id).await;
            remove_folder(&folder);
            return Err(format!("Could not save call destination: {e}"));
        }
        if let Err(e) = MeetingsRepository::set_auto_title(&pool, &meeting_id, true).await {
            log::warn!("Could not enable auto_title for {}: {}", meeting_id, e);
        }
    }
    let ws_epoch = crate::workspace_sync::workspace_epoch();
    let active_ws = if publish_to_workspace {
        crate::workspace_sync::active_config(app)
    } else {
        None
    };
    if let Some(ws_cfg) = &active_ws {
        if let Err(error) = crate::publication::enqueue(&pool, &meeting_id, &ws_cfg.scope).await {
            let _ = sqlx::query("DELETE FROM meetings WHERE id=?")
                .bind(&meeting_id)
                .execute(&pool)
                .await;
            remove_folder(&folder);
            return Err(format!("Could not save publishing preference: {error}"));
        }
    }
    let live_title = title.clone();
    let live_participants: Vec<serde_json::Value> = context
        .calendar_event
        .as_ref()
        .map(|ev| {
            ev.organizer
                .iter()
                .chain(&ev.invitees)
                .map(|p| serde_json::json!({ "name": p.name, "email": p.email }))
                .collect()
        })
        .unwrap_or_default();
    let live_brief_key = context.brief_key.clone();
    let live_mode_str = match mode {
        RecordingMode::InPerson => "in_person",
        RecordingMode::Online => "online",
        RecordingMode::Phone => "phone",
    }
    .to_string();
    let target = MeetingTarget {
        meeting_id: meeting_id.clone(),
        meeting_name: title,
        folder: folder.clone(),
    };
    let live = live_setup(app, &meeting_id, &pool, &context);
    let app_for_levels = app.clone();
    let levels = Box::new(move |levels: super::levels::AudioLevels| {
        if app_for_levels
            .get_webview_window("main")
            .is_some_and(|w| w.is_visible().unwrap_or(true) && !w.is_minimized().unwrap_or(false))
        {
            let _ = app_for_levels.emit("audio-levels", levels);
        }
    });
    let mic_isolation_pref =
        super::recording_preferences::load_recording_preferences(app).mic_isolation;
    let mut manager = match RecordingManager::start(
        target,
        microphone_device,
        follow_default_mic,
        mode,
        mic_isolation_pref,
        system_source.clone(),
        live,
        levels,
    )
    .await
    {
        Ok(manager) => manager,
        Err(e) => {
            error!("Failed to start recording: {:#}", e);
            if let Err(db_error) = MeetingsRepository::delete(&pool, &meeting_id).await {
                error!(
                    "Failed to delete meeting {} after start error: {}",
                    meeting_id, db_error
                );
            }
            remove_folder(&folder);
            return Err(format!("Failed to start recording: {}", e));
        }
    };

    if system_source.is_some() && !manager.has_system() {
        let _ = app.emit(
            "recording-error",
            serde_json::json!({
                "message": "Computer audio could not be started. Only your microphone is recording."
            }),
        );
    }

    let app_for_error = app.clone();
    manager.set_error_callback(move |error| {
        let _ = app_for_error.emit(
            "recording-error",
            serde_json::json!({ "message": error.user_message() }),
        );
    });
    let device_event_receiver = manager.take_device_event_receiver();
    let mic_error_receiver = manager.take_mic_error_receiver();
    let mic_error_sender = manager.mic_error_sender();
    let system_error_receiver = manager.take_system_error_receiver();
    let system_error_sender = manager.system_error_sender();
    let session = manager.get_state().clone();
    let initial_isolation = MicIsolationState {
        active: manager.mic_isolation_active(),
        override_enabled: manager.mic_isolation_override(),
        expected_active: manager.expected_mic_isolation_active(mic_isolation_pref),
    };
    let initial_system_name = manager.active_system_name();
    *lock_manager() = Some(manager);
    IS_RECORDING.store(true, Ordering::SeqCst);
    let _ = app.emit("mic-isolation-changed", &initial_isolation);
    emit_system_device_changed(app, initial_system_name);
    crate::meeting_focus::changed(app);
    session.expect_system_audio(mode.expects_system_audio());
    if let Some(end) = context
        .calendar_event
        .as_ref()
        .and_then(|e| chrono::DateTime::parse_from_rfc3339(&e.end).ok())
    {
        let wait = (end.to_utc() - chrono::Utc::now())
            .to_std()
            .unwrap_or_default();
        let app = app.clone();
        let session = Arc::downgrade(&session);
        tokio::spawn(async move {
            tokio::time::sleep(wait + std::time::Duration::from_secs(60)).await;
            if session.upgrade().is_some_and(|s| session_live(&s)) {
                app.dialog().message("The scheduled meeting has ended. Meetily is still recording. Stop recording in Meetily when the call is over.").title("Meeting time has ended").show(|_| {});
            }
        });
    }
    if let (Some(dev_rx), Some(err_rx)) = (device_event_receiver, mic_error_receiver) {
        spawn_device_event_processor(
            app.clone(),
            dev_rx,
            err_rx,
            mic_error_sender,
            session.clone(),
        );
    }
    if let Some(receiver) = system_error_receiver {
        spawn_system_recovery_processor(app.clone(), receiver, system_error_sender, session);
    }

    if let Some(ws_cfg) = active_ws {
        crate::workspace_sync::start_live_heartbeat_for_config(
            app,
            ws_cfg,
            ws_epoch,
            crate::workspace_sync::LiveHeartbeatInfo {
                meeting_id: meeting_id.clone(),
                title: live_title,
                started_at: crate::database::now_rfc3339(),
                brief_key: live_brief_key,
                mode: live_mode_str,
                participants: live_participants,
                paused: false,
            },
        );
    }

    let started = RecordingStarted {
        meeting_id,
        folder_path,
    };
    let _ = app.emit("recording-started", &started);
    info!("Recording started for meeting {}", started.meeting_id);
    Ok(started)
}

/// Live transcription for a new recording, per the voice settings (`None` when disabled).
fn live_setup(
    app: &AppHandle,
    meeting_id: &str,
    pool: &sqlx::SqlitePool,
    context: &RecordingContext,
) -> Option<LiveSetup> {
    let service = app.state::<VoiceService>();
    let settings = service.settings();
    if !settings.live_enabled {
        info!("Live transcription is off");
        return None;
    }
    let mut config = LiveConfig::from_settings(meeting_id, &settings, context.mode.live_mode());
    context.add_event_names(&mut config.keyterms);
    Some(LiveSetup {
        config,
        client: service.client(),
        sink: Arc::new(TauriLiveSink::new(app.clone())),
        pool: Some(pool.clone()),
    })
}

fn remove_folder(folder: &Path) {
    if let Err(e) = std::fs::remove_dir_all(folder) {
        warn!("Failed to remove {}: {}", folder.display(), e);
    }
}

/// Remove a discarded meeting folder, retrying briefly in case Windows Defender or an
/// indexer still holds a freshly closed journal handle.
fn remove_folder_with_retry(folder: &Path) {
    if !folder.exists() {
        return;
    }
    for attempt in 1..=3 {
        match std::fs::remove_dir_all(folder) {
            Ok(()) => return,
            Err(e) if attempt < 3 => {
                warn!(
                    "Failed to remove discarded folder {} (retrying): {}",
                    folder.display(),
                    e
                );
                std::thread::sleep(std::time::Duration::from_millis(150));
            }
            Err(e) => warn!(
                "Failed to remove discarded folder {}: {}",
                folder.display(),
                e
            ),
        }
    }
}

/// Close local capture and persist the stop before releasing the recorder. The registered
/// save covers live-session shutdown, automatic work registration and encoding, including
/// when quit or an update follows Stop immediately.
#[tauri::command]
pub async fn stop_recording(app: AppHandle) -> Result<RecordingStopped, String> {
    // Freeze capture admission, snapshot active duration, cancel pending recoveries, and update
    // stopping state/UI BEFORE waiting on `LIFECYCLE_LOCK` so an in-flight recovery open cannot
    // admit post-stop audio or inflate saved duration.
    let (target_session, stopping, _lifecycle) =
        match freeze_recording_before_lifecycle_lock(PreLockStopAction::Save) {
            PreLockFreezeResult::Frozen {
                session,
                meeting_id,
            } => {
                let stopping = StoppingGuard::new();
                info!("Stopping recording");
                let _ = app.emit(
                    "recording-stopping",
                    serde_json::json!({ "meeting_id": meeting_id }),
                );
                crate::tray::set_tray_state(&app, crate::tray::RecordingState::Stopping);
                let lifecycle = LIFECYCLE_LOCK.lock().await;
                (session, stopping, lifecycle)
            }
            PreLockFreezeResult::AlreadyStopping => {
                return Err("Recording is already stopping".to_string());
            }
            PreLockFreezeResult::NoActiveManager => {
                if is_recording_stopping() {
                    return Err("No recording in progress".to_string());
                }
                let lifecycle = LIFECYCLE_LOCK.lock().await;
                match freeze_recording_before_lifecycle_lock(PreLockStopAction::Save) {
                    PreLockFreezeResult::Frozen {
                        session,
                        meeting_id,
                    } => {
                        let stopping = StoppingGuard::new();
                        info!("Stopping recording");
                        let _ = app.emit(
                            "recording-stopping",
                            serde_json::json!({ "meeting_id": meeting_id }),
                        );
                        crate::tray::set_tray_state(&app, crate::tray::RecordingState::Stopping);
                        (session, stopping, lifecycle)
                    }
                    PreLockFreezeResult::AlreadyStopping | PreLockFreezeResult::NoActiveManager => {
                        return Err("No recording in progress".to_string());
                    }
                }
            }
        };

    let Some(mut manager) = ({
        let mut guard = lock_manager();
        if guard
            .as_ref()
            .is_some_and(|m| Arc::ptr_eq(m.get_state(), &target_session))
        {
            guard.take()
        } else {
            None
        }
    }) else {
        return Err("No recording in progress".to_string());
    };

    // Only capture and the local journal need to finish in the recorder lifecycle lock.
    let stopped = manager.stop_and_save().await;
    let target = manager.target().clone();
    drop(manager);
    // A journal that failed to close (disk full, I/O error) still holds every second synced
    // before the failure; it is saved like a closed one.
    let saving = stopped.journal.is_ok() || super::journal::has_journal(&target.folder);
    // Registered before the meeting reads as stopped and before the recording flag and the
    // lifecycle lock are released, so every reader sees either the recording or the save.
    if saving {
        super::audio_save::register(&target.meeting_id);
    }
    IS_RECORDING.store(false, Ordering::SeqCst);

    if let Some(live) = &stopped.live {
        live.detach_display();
    }
    let pool = app.state::<AppState>().db_manager.pool().clone();
    if let Err(e) =
        MeetingsRepository::mark_stopped(&pool, &target.meeting_id, stopped.duration_seconds).await
    {
        error!(
            "Failed to mark meeting {} stopped: {}",
            target.meeting_id, e
        );
    }

    let folder_path = target.folder.to_string_lossy().to_string();
    drop(stopping);
    crate::workspace_sync::stop_live_heartbeat_and_clear().await;
    crate::meeting_focus::changed(&app);
    let _ = app.emit(
        "recording-stopped",
        serde_json::json!({
            "meeting_id": target.meeting_id,
            "folder_path": folder_path,
            "meeting_name": target.meeting_name,
        }),
    );
    crate::tray::update_tray_menu(&app);

    if let Err(e) = &stopped.journal {
        let message = if saving {
            format!(
                "The last seconds of the recording could not be written to disk ({:#}); the rest is being saved.",
                e
            )
        } else {
            format!(
                "Recording stopped but the audio could not be saved: {:#}",
                e
            )
        };
        error!("{}", message);
        let _ = app.emit("recording-error", serde_json::json!({ "message": message }));
    }
    let meeting_id = target.meeting_id.clone();
    tauri::async_runtime::spawn(async move {
        if let Some(live) = stopped.live {
            let live = live.finish().await;
            let ids = serde_json::to_string(&live.session_ids).unwrap_or_else(|_| "[]".to_string());
            if let Err(e) = MeetingsRepository::set_live_info(
                &pool,
                &target.meeting_id,
                &live.model,
                live.mode,
                &ids,
                live.complete,
            )
            .await
            {
                error!(
                    "Failed to store live session info for {}: {}",
                    target.meeting_id, e
                );
            }
        }
        if saving {
            crate::final_transcript::on_recording_stopped(&app, &target.meeting_id).await;
            let id = target.meeting_id.clone();
            super::audio_save::queue(&target.meeting_id, target.folder, move |result| {
                super::audio_save::report(&app, &id, result);
            });
        }
    });
    Ok(RecordingStopped {
        meeting_id,
        folder_path,
    })
}

/// Stop the active recording without saving it: tears down capture and live sessions,
/// deletes the meeting row (cascading transcripts, publications, reviews and call attempt)
/// and removes its folder on disk. No audio encode, final transcript or upload is queued.
#[tauri::command]
pub async fn discard_recording(app: AppHandle) -> Result<RecordingDiscarded, String> {
    // Freeze capture admission, close capture channel (`begin_discarding()`), and cancel pending
    // recoveries BEFORE waiting on `LIFECYCLE_LOCK`.
    let (target_session, stopping, _lifecycle) =
        match freeze_recording_before_lifecycle_lock(PreLockStopAction::Discard) {
            PreLockFreezeResult::Frozen {
                session,
                meeting_id,
            } => {
                let stopping = StoppingGuard::new();
                info!("Discarding recording for meeting {}", meeting_id);
                let _ = app.emit(
                    "recording-stopping",
                    serde_json::json!({
                        "meeting_id": meeting_id,
                        "discarding": true,
                    }),
                );
                crate::tray::set_tray_state(&app, crate::tray::RecordingState::Stopping);
                let lifecycle = LIFECYCLE_LOCK.lock().await;
                (session, stopping, lifecycle)
            }
            PreLockFreezeResult::AlreadyStopping => {
                return Err("Recording is already stopping".to_string());
            }
            PreLockFreezeResult::NoActiveManager => {
                if is_recording_stopping() {
                    return Err("No recording in progress".to_string());
                }
                let lifecycle = LIFECYCLE_LOCK.lock().await;
                match freeze_recording_before_lifecycle_lock(PreLockStopAction::Discard) {
                    PreLockFreezeResult::Frozen {
                        session,
                        meeting_id,
                    } => {
                        let stopping = StoppingGuard::new();
                        info!("Discarding recording for meeting {}", meeting_id);
                        let _ = app.emit(
                            "recording-stopping",
                            serde_json::json!({
                                "meeting_id": meeting_id,
                                "discarding": true,
                            }),
                        );
                        crate::tray::set_tray_state(&app, crate::tray::RecordingState::Stopping);
                        (session, stopping, lifecycle)
                    }
                    PreLockFreezeResult::AlreadyStopping | PreLockFreezeResult::NoActiveManager => {
                        return Err("No recording in progress".to_string());
                    }
                }
            }
        };

    let Some(mut manager) = ({
        let mut guard = lock_manager();
        if guard
            .as_ref()
            .is_some_and(|m| Arc::ptr_eq(m.get_state(), &target_session))
        {
            guard.take()
        } else {
            None
        }
    }) else {
        return Err("No recording in progress".to_string());
    };
    let target = manager.target().clone();
    let brief_key = RecordingContext::load(&target.folder).and_then(|c| c.brief_key);

    manager.stop_and_discard().await;
    drop(manager);
    IS_RECORDING.store(false, Ordering::SeqCst);

    let pool = app.state::<AppState>().db_manager.pool().clone();
    if let Err(e) = MeetingsRepository::delete(&pool, &target.meeting_id).await {
        error!(
            "Failed to delete discarded meeting {}: {}",
            target.meeting_id, e
        );
    }

    let folder = target.folder.clone();
    let _ = tokio::task::spawn_blocking(move || remove_folder_with_retry(&folder)).await;

    drop(stopping);
    // ALWAYS clear remote live heartbeat on discard so discarded recordings leave zero remote state.
    crate::workspace_sync::stop_live_heartbeat_and_clear().await;
    crate::meeting_focus::changed(&app);
    let discarded = RecordingDiscarded {
        meeting_id: target.meeting_id,
        brief_key,
    };
    let _ = app.emit("recording-discarded", &discarded);
    crate::tray::update_tray_menu(&app);
    info!("Discarded recording {}", discarded.meeting_id);
    Ok(discarded)
}

/// The stop tail is running (capture ended, live transcript and audio journal being finished).
pub fn is_recording_stopping() -> bool {
    IS_RECORDING_STOPPING.load(Ordering::SeqCst)
}

/// Recording is in progress (including paused).
pub fn is_recording_active() -> bool {
    IS_RECORDING.load(Ordering::SeqCst)
}

/// Recording is in progress and paused.
pub fn is_recording_paused() -> bool {
    lock_manager().as_ref().is_some_and(|m| m.is_paused())
}

#[tauri::command]
pub async fn pause_recording(app: AppHandle) -> Result<(), String> {
    if !is_recording_active() {
        return Err("No recording is currently active".to_string());
    }
    {
        let guard = lock_manager();
        let manager = guard
            .as_ref()
            .ok_or_else(|| "No recording manager found".to_string())?;
        manager.pause_recording().map_err(|e| e.to_string())?;
    }
    crate::workspace_sync::set_live_heartbeat_paused(true);
    let _ = app.emit("recording-paused", serde_json::json!({}));
    crate::tray::update_tray_menu(&app);
    Ok(())
}

#[tauri::command]
pub async fn resume_recording(app: AppHandle) -> Result<(), String> {
    if !is_recording_active() {
        return Err("No recording is currently active".to_string());
    }
    {
        let guard = lock_manager();
        let manager = guard
            .as_ref()
            .ok_or_else(|| "No recording manager found".to_string())?;
        manager.resume_recording().map_err(|e| e.to_string())?;
    }
    crate::workspace_sync::set_live_heartbeat_paused(false);
    let _ = app.emit("recording-resumed", serde_json::json!({}));
    crate::tray::update_tray_menu(&app);
    Ok(())
}

#[tauri::command]
pub async fn get_recording_state(app: AppHandle) -> serde_json::Value {
    let is_recording = is_recording_active();
    let global_stopping = is_recording_stopping();
    let saved_pref = super::recording_preferences::load_recording_preferences(&app).mic_isolation;
    match lock_manager().as_ref() {
        Some(manager) => {
            let expected_active = manager.expected_mic_isolation_active(saved_pref);
            let is_stopping = global_stopping || manager.is_stopping();
            serde_json::json!({
                "is_recording": is_recording,
                "is_stopping": is_stopping,
                "is_paused": manager.is_paused(),
                "is_active": manager.is_active(),
                "meeting_id": manager.target().meeting_id,
                "active_mic_name": manager.active_mic_name(),
                "active_system_name": manager.active_system_name(),
                "mic_isolation_active": manager.mic_isolation_active(),
                "mic_isolation_override": manager.mic_isolation_override(),
                "mic_isolation_expected_active": expected_active,
                "recording_duration": manager.get_recording_duration(),
                "active_duration": manager.get_active_recording_duration(),
                "total_pause_duration": manager.get_total_pause_duration(),
                "current_pause_duration": manager.get_current_pause_duration(),
                "local_progress": manager.recording_progress()
            })
        }
        // Also the stop tail: the manager is taken while the recording is being finished.
        None => serde_json::json!({
            "is_recording": is_recording,
            "is_stopping": global_stopping,
            "is_paused": false,
            "is_active": false,
            "meeting_id": null,
            "active_mic_name": null,
            "active_system_name": null,
            "mic_isolation_active": false,
            "mic_isolation_override": null,
            "mic_isolation_expected_active": false,
            "recording_duration": null,
            "active_duration": null,
            "total_pause_duration": 0.0,
            "current_pause_duration": null
        }),
    }
}

/// Live lines of the current recording session (page-reload sync).
#[tauri::command]
pub async fn get_transcript_history() -> Vec<LiveLine> {
    lock_manager()
        .as_ref()
        .map(|m| m.live_lines())
        .unwrap_or_default()
}

// ============================================================================
// MIC HOT-SWAP (automatic zero-popup recovery + live switching)
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq)]
enum MicSwapOutcome {
    Swapped,
    Superseded,
    Failed(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum MicRecoveryOutcome {
    Recovered(String),
    Superseded,
    Exhausted,
}

/// Validates whether an incoming `StreamErrorEvent` targets the currently installed stream
/// (or an empty slot for explicit empty-slot recovery triggers).
fn stream_error_matches_active(event: &StreamErrorEvent, active_generation: Option<u64>) -> bool {
    match event.provenance {
        ErrorProvenance::StreamGeneration(gen) => active_generation == Some(gen),
        ErrorProvenance::EmptySlotRequest(_) => active_generation.is_none(),
    }
}

/// Drains ready errors from `rx`, dropping ONLY duplicates whose exact `ErrorProvenance` matches
/// `handled` while preserving errors from any other stream generation OR any distinct
/// `EmptySlotRequest` in FIFO order inside `queued`.
fn coalesce_generation_errors(
    handled: ErrorProvenance,
    rx: &mut tokio::sync::mpsc::UnboundedReceiver<StreamErrorEvent>,
    queued: &mut VecDeque<StreamErrorEvent>,
) {
    queued.retain(|ev| ev.provenance != handled);
    while let Ok(next) = rx.try_recv() {
        if next.provenance != handled {
            queued.push_back(next);
        }
    }
}

/// Returns true iff errors tagged with `StreamGeneration(gen)` may safely be coalesced after a
/// recovery attempt returns. NEVER coalesces errors for a generation that is still actively
/// installed (for example, when `DefaultChanged` kept `old_gen` installed and ended as
/// `Superseded`, leaving `old_gen` as the live microphone).
fn should_coalesce_stream_generation_errors(
    gen: u64,
    _outcome: &MicRecoveryOutcome,
    currently_installed_generation: Option<u64>,
) -> bool {
    currently_installed_generation != Some(gen)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ActiveMicSnapshot<'a> {
    has_microphone: bool,
    active_mic_name: Option<&'a str>,
    active_mic_generation: Option<u64>,
    follow_default_mic: bool,
}

/// Validates a polled `MicEvent` against the live `RecordingManager` snapshot under
/// `LIFECYCLE_LOCK`, rejecting stale-generation or non-following monitor events so queued polls
/// from an older stream can never override a manual selection.
fn mic_event_matches_active(event: &MicEvent, active: ActiveMicSnapshot<'_>) -> bool {
    match event {
        MicEvent::Disconnected {
            device_name,
            monitored_generation,
        } => {
            active.has_microphone
                && active.active_mic_name == Some(device_name.as_str())
                && active.active_mic_generation == *monitored_generation
        }
        MicEvent::DefaultChanged {
            from,
            monitored_generation,
            ..
        } => {
            active.follow_default_mic
                && active.has_microphone
                && active.active_mic_name == Some(from.as_str())
                && active.active_mic_generation == *monitored_generation
        }
        MicEvent::Available { .. } => !active.has_microphone && active.active_mic_name.is_none(),
    }
}

async fn recv_next_stream_error(
    queued: &mut VecDeque<StreamErrorEvent>,
    rx: &mut tokio::sync::mpsc::UnboundedReceiver<StreamErrorEvent>,
) -> Option<StreamErrorEvent> {
    if let Some(ev) = queued.pop_front() {
        return Some(ev);
    }
    rx.recv().await
}

/// Platform-independent host interface for serialized automatic microphone recovery.
///
/// Shared between production (`LiveMicRecoveryHost` + `LIFECYCLE_LOCK`) and concurrency unit
/// tests so recovery ownership vs. manual swaps, isolation toggles, and preference saves is
/// tested directly.
trait MicRecoveryHost {
    type Stream: Send;

    fn is_valid(&self, recovery_token: u64) -> bool;

    /// Called while holding `lifecycle_lock`. Validates session + `recovery_token`, takes any
    /// outgoing stream to stop outside the manager mutex, re-reads latest saved preferences, and
    /// resolves the target isolation flag for `candidate` WITHOUT mutating shared policy flags yet.
    fn prepare_swap(
        &mut self,
        recovery_token: u64,
        candidate: &str,
    ) -> Option<(Option<Self::Stream>, bool)>;

    fn stop_stream(&mut self, stream: Self::Stream);

    fn settle_delay(&self) -> std::time::Duration {
        std::time::Duration::from_millis(50)
    }

    fn open_stream(
        &mut self,
        candidate: String,
        isolated: bool,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Self::Stream, String>> + Send>>;

    /// Called while holding `lifecycle_lock` after `open_stream` succeeds. Revalidates session +
    /// `recovery_token`, installs `stream` (clearing `mic_recovery_token`), updates isolation
    /// state, and emits `mic-isolation-changed`. Stops `stream` and returns `false` if superseded.
    fn commit_swap(&mut self, recovery_token: u64, candidate: &str, stream: Self::Stream) -> bool;

    fn emit_switched(&mut self, device_name: &str);

    /// Called while holding `lifecycle_lock` after all retries fail. Only clears active mic,
    /// releases `mic_recovery_token`, and emits `mic-unavailable` if session is still live AND
    /// `mic_recovery_token == Some(recovery_token)`.
    fn finalize_unavailable(&mut self, recovery_token: u64, previous_name: Option<&str>) -> bool;
}

/// Serialized single recovery candidate attempt: holds `lifecycle_lock` across teardown, open,
/// and install (while keeping `RECORDING_MANAGER` sync mutex unlocked during I/O), aborting as
/// `Superseded` only if recovery ownership (`recovery_token`) was cleared by a real stream
/// install/clear or replaced by a newer recovery.
async fn run_mic_recovery_attempt<H: MicRecoveryHost>(
    lifecycle_lock: &tokio::sync::Mutex<()>,
    host: &mut H,
    recovery_token: u64,
    candidate: &str,
) -> MicSwapOutcome {
    let _lifecycle = lifecycle_lock.lock().await;
    let Some((old_mic, target_isolated)) = host.prepare_swap(recovery_token, candidate) else {
        return MicSwapOutcome::Superseded;
    };
    if let Some(stream) = old_mic {
        host.stop_stream(stream);
    }
    let settle = host.settle_delay();
    if !settle.is_zero() {
        tokio::time::sleep(settle).await;
    }
    if !host.is_valid(recovery_token) {
        return MicSwapOutcome::Superseded;
    }
    match host
        .open_stream(candidate.to_string(), target_isolated)
        .await
    {
        Ok(new_stream) => {
            if host.commit_swap(recovery_token, candidate, new_stream) {
                MicSwapOutcome::Swapped
            } else {
                MicSwapOutcome::Superseded
            }
        }
        Err(err) => MicSwapOutcome::Failed(err),
    }
}

/// Runs backoff recovery with sleeps OUTSIDE `lifecycle_lock` and each swap attempt + final
/// exhaustion fallback serialized UNDER `lifecycle_lock` with `recovery_token` ownership validation.
#[cfg_attr(not(test), allow(dead_code))]
async fn run_mic_recovery<H, C, CFut>(
    lifecycle_lock: &tokio::sync::Mutex<()>,
    host: &mut H,
    recovery_token: u64,
    waits_ms: &[u64],
    previous_name: Option<String>,
    gather_candidates: C,
) -> MicRecoveryOutcome
where
    H: MicRecoveryHost,
    C: FnMut() -> CFut,
    CFut: std::future::Future<Output = Vec<String>>,
{
    run_mic_recovery_with_shutdown(
        lifecycle_lock,
        host,
        recovery_token,
        waits_ms,
        previous_name,
        None,
        gather_candidates,
    )
    .await
}

async fn run_mic_recovery_with_shutdown<H, C, CFut>(
    lifecycle_lock: &tokio::sync::Mutex<()>,
    host: &mut H,
    recovery_token: u64,
    waits_ms: &[u64],
    previous_name: Option<String>,
    mut shutdown_rx: Option<&mut tokio::sync::watch::Receiver<bool>>,
    mut gather_candidates: C,
) -> MicRecoveryOutcome
where
    H: MicRecoveryHost,
    C: FnMut() -> CFut,
    CFut: std::future::Future<Output = Vec<String>>,
{
    let mut last_error = String::new();
    for (idx, wait_ms) in waits_ms.iter().enumerate() {
        if let Some(rx) = shutdown_rx.as_deref() {
            if *rx.borrow() {
                return MicRecoveryOutcome::Superseded;
            }
        }
        if *wait_ms > 0 {
            if let Some(rx) = shutdown_rx.as_deref_mut() {
                tokio::select! {
                    biased;
                    _ = wait_for_shutdown(rx) => return MicRecoveryOutcome::Superseded,
                    _ = tokio::time::sleep(std::time::Duration::from_millis(*wait_ms)) => {}
                }
            } else {
                tokio::time::sleep(std::time::Duration::from_millis(*wait_ms)).await;
            }
        }
        if !host.is_valid(recovery_token) {
            return MicRecoveryOutcome::Superseded;
        }

        let candidates = if let Some(rx) = shutdown_rx.as_deref_mut() {
            tokio::select! {
                biased;
                _ = wait_for_shutdown(rx) => return MicRecoveryOutcome::Superseded,
                candidates = gather_candidates() => candidates,
            }
        } else {
            gather_candidates().await
        };
        if !host.is_valid(recovery_token) {
            return MicRecoveryOutcome::Superseded;
        }
        for candidate in candidates {
            if let Some(rx) = shutdown_rx.as_deref() {
                if *rx.borrow() {
                    return MicRecoveryOutcome::Superseded;
                }
            }
            match run_mic_recovery_attempt(lifecycle_lock, host, recovery_token, &candidate).await {
                MicSwapOutcome::Swapped => {
                    info!(
                        "[HOT_SWAP] Microphone automatically recovered on attempt {} using '{}'",
                        idx + 1,
                        candidate
                    );
                    if previous_name.as_deref() != Some(candidate.as_str()) {
                        host.emit_switched(&candidate);
                    }
                    return MicRecoveryOutcome::Recovered(candidate);
                }
                MicSwapOutcome::Superseded => {
                    info!(
                        "[HOT_SWAP] Automatic microphone recovery superseded before installing '{}'",
                        candidate
                    );
                    return MicRecoveryOutcome::Superseded;
                }
                MicSwapOutcome::Failed(err) => {
                    warn!(
                        "[HOT_SWAP] Auto-recovery attempt {} failed for '{}': {}",
                        idx + 1,
                        candidate,
                        err
                    );
                    last_error = err;
                }
            }
        }
    }

    let _lifecycle = lifecycle_lock.lock().await;
    if host.finalize_unavailable(recovery_token, previous_name.as_deref()) {
        warn!(
            "[HOT_SWAP] No working microphone found right now ({}); continuing system audio while watching for mic return",
            last_error
        );
        MicRecoveryOutcome::Exhausted
    } else {
        MicRecoveryOutcome::Superseded
    }
}

struct LiveMicRecoveryHost<'a, R: Runtime> {
    app: &'a AppHandle<R>,
    session: Arc<super::RecordingState>,
    mic_error_sender: tokio::sync::mpsc::UnboundedSender<StreamErrorEvent>,
    pref: MicIsolationPreference,
}

impl<R: Runtime> MicRecoveryHost for LiveMicRecoveryHost<'_, R> {
    type Stream = super::stream::AudioStream;

    fn is_valid(&self, recovery_token: u64) -> bool {
        lock_manager().as_ref().is_some_and(|m| {
            manager_session_live(m, &self.session) && m.mic_recovery_token() == Some(recovery_token)
        })
    }

    fn prepare_swap(
        &mut self,
        recovery_token: u64,
        candidate: &str,
    ) -> Option<(Option<Self::Stream>, bool)> {
        if !session_live(&self.session) {
            return None;
        }
        self.pref =
            super::recording_preferences::load_recording_preferences(self.app).mic_isolation;
        let mut guard = lock_manager();
        let manager = guard.as_mut().filter(|m| {
            manager_session_live(m, &self.session) && m.mic_recovery_token() == Some(recovery_token)
        })?;
        let target_isolated = manager.resolve_mic_isolation_for(
            self.pref,
            Some(candidate),
            manager.mic_isolation_override(),
        );
        let old_mic = manager.take_mic_stream_for_swap();
        Some((old_mic, target_isolated))
    }

    fn stop_stream(&mut self, stream: Self::Stream) {
        if let Err(e) = stream.stop() {
            warn!(
                "[HOT_SWAP] Failed to stop old mic stream (proceeding): {}",
                e
            );
        }
    }

    fn open_stream(
        &mut self,
        candidate: String,
        isolated: bool,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Self::Stream, String>> + Send>>
    {
        let session = self.session.clone();
        let mic_error_sender = self.mic_error_sender.clone();
        Box::pin(async move {
            let device_arc = Arc::new(AudioDevice::new(candidate.clone(), DeviceType::Input));
            info!(
                "[HOT_SWAP] Creating new mic stream for '{}' (isolated={}, lock released)",
                candidate, isolated
            );
            match tokio::time::timeout(
                std::time::Duration::from_secs(10),
                super::stream::AudioStream::create_with_error(
                    device_arc,
                    session,
                    super::recording_state::DeviceType::Microphone,
                    isolated,
                    Some(mic_error_sender),
                ),
            )
            .await
            {
                Ok(Ok(stream)) => Ok(stream),
                Ok(Err(e)) => Err(format!("Failed to create mic stream: {}", e)),
                Err(_) => Err(format!("Timed out creating mic stream for '{}'", candidate)),
            }
        })
    }

    fn commit_swap(&mut self, recovery_token: u64, candidate: &str, stream: Self::Stream) -> bool {
        let device_arc = Arc::new(AudioDevice::new(candidate.to_string(), DeviceType::Input));
        let isolation_state = {
            let mut guard = lock_manager();
            match guard.as_mut() {
                Some(manager)
                    if manager_session_live(manager, &self.session)
                        && manager.mic_recovery_token() == Some(recovery_token) =>
                {
                    let active = manager.refresh_mic_isolation(self.pref, Some(candidate));
                    manager.set_mic_stream_after_swap(stream, device_arc, None);
                    let expected_active = manager.expected_mic_isolation_active(self.pref);
                    info!("[HOT_SWAP] Mic hot-swap to '{}' completed", candidate);
                    Some(MicIsolationState {
                        active,
                        override_enabled: manager.mic_isolation_override(),
                        expected_active,
                    })
                }
                _ => {
                    drop(guard);
                    let _ = stream.stop();
                    None
                }
            }
        };
        if let Some(state) = isolation_state {
            let _ = self.app.emit("mic-isolation-changed", &state);
            true
        } else {
            false
        }
    }

    fn emit_switched(&mut self, device_name: &str) {
        let _ = self.app.emit(
            "mic-device-switched",
            serde_json::json!({ "device_name": device_name }),
        );
    }

    fn finalize_unavailable(&mut self, recovery_token: u64, previous_name: Option<&str>) -> bool {
        if !session_live(&self.session) {
            return false;
        }
        let (dead_mic, notify_unavailable) = {
            let mut guard = lock_manager();
            let Some(manager) = guard.as_mut().filter(|m| {
                manager_session_live(m, &self.session)
                    && m.mic_recovery_token() == Some(recovery_token)
            }) else {
                return false;
            };
            let dead = manager.take_mic_stream_for_swap();
            let notify = manager.active_mic_name().is_some() || previous_name.is_some();
            manager.clear_mic_in_monitor(None);
            (dead, notify)
        };
        if let Some(stream) = dead_mic {
            let _ = stream.stop();
        }
        if notify_unavailable {
            let _ = self.app.emit("mic-unavailable", serde_json::json!({}));
        }
        true
    }
}

async fn recover_mic_automatically<R: Runtime>(
    app: &AppHandle<R>,
    session: &Arc<super::RecordingState>,
    mic_error_sender: &tokio::sync::mpsc::UnboundedSender<StreamErrorEvent>,
    recovery_token: u64,
    preferred_name: Option<String>,
    previous_name: Option<String>,
    shutdown_rx: &mut tokio::sync::watch::Receiver<bool>,
) -> MicRecoveryOutcome {
    let waits_ms = [250u64, 500, 1000, 1500];
    let pref = super::recording_preferences::load_recording_preferences(app).mic_isolation;
    let mut host = LiveMicRecoveryHost {
        app,
        session: session.clone(),
        mic_error_sender: mic_error_sender.clone(),
        pref,
    };
    let prev_for_candidates = previous_name.clone();
    run_mic_recovery_with_shutdown(
        &LIFECYCLE_LOCK,
        &mut host,
        recovery_token,
        &waits_ms,
        previous_name,
        Some(shutdown_rx),
        move || {
            let preferred_name = preferred_name.clone();
            let prev_for_candidates = prev_for_candidates.clone();
            async move {
                let mut candidates: Vec<String> = Vec::new();
                let mut push_unique = |name: String| {
                    if !name.is_empty() && !candidates.contains(&name) {
                        candidates.push(name);
                    }
                };
                if let Some(pref) = &preferred_name {
                    push_unique(pref.clone());
                }
                if let Ok(def) = default_input_device() {
                    push_unique(def.name);
                }
                if let Some(prev) = &prev_for_candidates {
                    push_unique(prev.clone());
                }
                if let Ok(inputs) = list_input_devices().await {
                    for d in inputs {
                        push_unique(d.name);
                    }
                }
                candidates
            }
        },
    )
    .await
}

/// Serial per recording: handles immediate stream errors (~250 ms, validated by immutable
/// stream-generation provenance) and 2 s device monitor events with zero blocking popups.
fn spawn_device_event_processor<R: Runtime>(
    app: AppHandle<R>,
    mut device_rx: tokio::sync::mpsc::UnboundedReceiver<MicEvent>,
    mut error_rx: tokio::sync::mpsc::UnboundedReceiver<StreamErrorEvent>,
    mic_error_sender: tokio::sync::mpsc::UnboundedSender<StreamErrorEvent>,
    session: Arc<super::RecordingState>,
) {
    tokio::spawn(async move {
        let mut shutdown_rx = session.subscribe_shutdown();
        let mut pending_errors: VecDeque<StreamErrorEvent> = VecDeque::new();
        loop {
            if *shutdown_rx.borrow() {
                break;
            }
            let maybe_error = if let Some(ev) = pending_errors.pop_front() {
                Some(ev)
            } else {
                tokio::select! {
                    biased;
                    _ = wait_for_shutdown(&mut shutdown_rx) => break,
                    maybe_err = error_rx.recv() => {
                        let Some(ev) = maybe_err else {
                            break;
                        };
                        Some(ev)
                    }
                    maybe_ev = device_rx.recv() => {
                        let Some(ev) = maybe_ev else {
                            break;
                        };
                        if !session_live(&session) {
                            break;
                        }
                        let claimed = {
                            let _lifecycle = LIFECYCLE_LOCK.lock().await;
                            let (claim, old_mic) = {
                                let mut guard = lock_manager();
                                let Some(manager) = guard.as_mut().filter(|m| {
                                    manager_session_live(m, &session)
                                }) else {
                                    break;
                                };
                                let active_name = manager.active_mic_name();
                                let snapshot = ActiveMicSnapshot {
                                    has_microphone: manager.has_microphone(),
                                    active_mic_name: active_name.as_deref(),
                                    active_mic_generation: manager.active_mic_generation(),
                                    follow_default_mic: manager.follow_default_mic(),
                                };
                                if !mic_event_matches_active(&ev, snapshot) {
                                    info!(
                                        "[HOT_SWAP] Ignoring stale device monitor event {:?} against active mic {:?}",
                                        ev, snapshot
                                    );
                                    (None, None)
                                } else {
                                    match ev {
                                        MicEvent::Disconnected { device_name, .. } => {
                                            let old_gen = manager.active_mic_generation();
                                            let token = manager.claim_mic_recovery();
                                            let old = manager.take_mic_stream_for_swap();
                                            (Some((token, None, Some(device_name), old_gen)), old)
                                        }
                                        MicEvent::DefaultChanged { from, to, .. } => {
                                            let old_gen = manager.active_mic_generation();
                                            let token = manager.claim_mic_recovery();
                                            (Some((token, Some(to), Some(from), old_gen)), None)
                                        }
                                        MicEvent::Available { device_name } => {
                                            let token = manager.claim_mic_recovery();
                                            (Some((token, Some(device_name), None, None)), None)
                                        }
                                    }
                                }
                            };
                            if let Some(stream) = old_mic {
                                if let Err(e) = stream.stop() {
                                    warn!("[HOT_SWAP] Failed to stop disconnected mic stream: {}", e);
                                }
                            }
                            claim
                        };
                        if let Some((token, preferred, previous, old_gen)) = claimed {
                            let outcome = recover_mic_automatically(
                                &app,
                                &session,
                                &mic_error_sender,
                                token,
                                preferred,
                                previous,
                                &mut shutdown_rx,
                            )
                            .await;
                            if *shutdown_rx.borrow() {
                                break;
                            }
                            if let Some(gen) = old_gen {
                                let installed_gen = lock_manager()
                                    .as_ref()
                                    .filter(|m| manager_session_live(m, &session))
                                    .and_then(RecordingManager::active_mic_generation);
                                if should_coalesce_stream_generation_errors(
                                    gen,
                                    &outcome,
                                    installed_gen,
                                ) {
                                    coalesce_generation_errors(
                                        ErrorProvenance::StreamGeneration(gen),
                                        &mut error_rx,
                                        &mut pending_errors,
                                    );
                                }
                            }
                        }
                        None
                    }
                }
            };

            let Some(event) = maybe_error else {
                continue;
            };
            coalesce_generation_errors(event.provenance, &mut error_rx, &mut pending_errors);
            if !session_live(&session) {
                break;
            }
            let claimed = {
                let _lifecycle = LIFECYCLE_LOCK.lock().await;
                let (claim, old_mic) = {
                    let mut guard = lock_manager();
                    let Some(manager) =
                        guard.as_mut().filter(|m| manager_session_live(m, &session))
                    else {
                        break;
                    };
                    if !stream_error_matches_active(&event, manager.active_mic_generation()) {
                        info!(
                            "[HOT_SWAP] Ignoring stale mic stream error (provenance={:?}, active_gen={:?}): {}",
                            event.provenance,
                            manager.active_mic_generation(),
                            event.message
                        );
                        (None, None)
                    } else {
                        let current_mic = manager.active_mic_name();
                        let token = manager.claim_mic_recovery();
                        let old = manager.take_mic_stream_for_swap();
                        (Some((token, current_mic)), old)
                    }
                };
                if let Some(stream) = old_mic {
                    if let Err(e) = stream.stop() {
                        warn!("[HOT_SWAP] Failed to stop failing mic stream: {}", e);
                    }
                }
                claim
            };
            if let Some((recovery_token, current_mic)) = claimed {
                warn!(
                    "[HOT_SWAP] Immediate mic stream error (provenance={:?}: {}); recovering automatically",
                    event.provenance, event.message
                );
                let outcome = recover_mic_automatically(
                    &app,
                    &session,
                    &mic_error_sender,
                    recovery_token,
                    None,
                    current_mic,
                    &mut shutdown_rx,
                )
                .await;
                if *shutdown_rx.borrow() {
                    break;
                }
                let allow_coalesce = match event.provenance {
                    ErrorProvenance::StreamGeneration(gen) => {
                        let installed_gen = lock_manager()
                            .as_ref()
                            .filter(|m| manager_session_live(m, &session))
                            .and_then(RecordingManager::active_mic_generation);
                        should_coalesce_stream_generation_errors(gen, &outcome, installed_gen)
                    }
                    ErrorProvenance::EmptySlotRequest(_) => true,
                };
                if allow_coalesce {
                    coalesce_generation_errors(
                        event.provenance,
                        &mut error_rx,
                        &mut pending_errors,
                    );
                }
            }
        }
    });
}

/// Computes the ordered system-audio recovery candidates for `preferred` scope.
///
/// Chrome-only recordings (`Some(SystemSource::ChromeApp)`) strictly recover ONLY
/// `[SystemSource::ChromeApp]` and NEVER widen to `AllSystemAudio` or any output endpoint.
fn system_recovery_candidates_with(
    preferred: Option<&SystemSource>,
    loopback_supported: bool,
    default_output: Option<Arc<AudioDevice>>,
) -> Vec<SystemSource> {
    if matches!(preferred, Some(SystemSource::ChromeApp)) {
        return vec![SystemSource::ChromeApp];
    }
    let mut candidates = Vec::new();
    if let Some(src) = preferred.cloned() {
        candidates.push(src);
    }
    if loopback_supported && !matches!(preferred, Some(SystemSource::AllSystemAudio)) {
        candidates.push(SystemSource::AllSystemAudio);
    }
    if let Some(device) = default_output {
        let already_present = candidates
            .iter()
            .any(|c| matches!(c, SystemSource::Endpoint(existing) if existing.name == device.name));
        if !already_present {
            candidates.push(SystemSource::Endpoint(device));
        }
    }
    candidates
}

fn system_recovery_candidates(preferred: Option<&SystemSource>) -> Vec<SystemSource> {
    system_recovery_candidates_with(
        preferred,
        app_loopback::is_supported(),
        default_output_device().ok().map(Arc::new),
    )
}

fn system_recovery_exhausted_message(preferred: Option<&SystemSource>) -> &'static str {
    if matches!(preferred, Some(SystemSource::ChromeApp)) {
        "Google Chrome audio stopped and could not reconnect. Your microphone is still recording."
    } else {
        "Computer audio stopped and could not reconnect. Your microphone is still recording."
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum SystemRecoveryOutcome {
    Recovered(SystemSource),
    Superseded,
    Exhausted(String),
}

enum SystemRecoveryClaim<Stream> {
    SessionEnded,
    Ignored,
    Claimed {
        token: u64,
        scope: Option<SystemSource>,
        old_stream: Option<Stream>,
    },
}

/// Platform-independent host interface for serialized automatic system-audio recovery.
trait SystemRecoveryHost {
    type Stream: Send;

    fn is_session_live(&self) -> bool;

    /// Called under `lifecycle_lock` when an event is dequeued.
    fn try_claim_recovery(&mut self, event: &StreamErrorEvent)
        -> SystemRecoveryClaim<Self::Stream>;

    fn stop_stream(&mut self, stream: Self::Stream);

    fn is_recovery_valid(&self, recovery_token: u64) -> bool;

    fn candidates_for(&self, scope: Option<&SystemSource>) -> Vec<SystemSource>;

    fn open_stream(
        &mut self,
        candidate: SystemSource,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Self::Stream, String>> + Send>>;

    /// Called under `lifecycle_lock` after `open_stream` succeeds. Installs `stream` and returns
    /// `true` if `recovery_token` still owns recovery, else stops `stream` and returns `false`.
    fn commit_recovery(
        &mut self,
        recovery_token: u64,
        candidate: SystemSource,
        stream: Self::Stream,
    ) -> bool;

    /// Called under `lifecycle_lock` after all attempts fail. Emits the scope-appropriate
    /// `recording-error` and returns its message if `recovery_token` still owns recovery.
    fn finalize_exhausted(
        &mut self,
        recovery_token: u64,
        scope: Option<&SystemSource>,
    ) -> Option<String>;
}

async fn process_system_error_events<H: SystemRecoveryHost>(
    lifecycle_lock: &tokio::sync::Mutex<()>,
    host: &mut H,
    receiver: &mut tokio::sync::mpsc::UnboundedReceiver<StreamErrorEvent>,
    shutdown_rx: &mut tokio::sync::watch::Receiver<bool>,
    waits_ms: &[u64],
) -> Vec<SystemRecoveryOutcome> {
    let mut outcomes = Vec::new();
    let mut pending_errors: VecDeque<StreamErrorEvent> = VecDeque::new();
    loop {
        if *shutdown_rx.borrow() {
            break;
        }
        let maybe_event = tokio::select! {
            biased;
            _ = wait_for_shutdown(shutdown_rx) => break,
            ev = recv_next_stream_error(&mut pending_errors, receiver) => ev,
        };
        let Some(event) = maybe_event else {
            break;
        };
        coalesce_generation_errors(event.provenance, receiver, &mut pending_errors);
        if *shutdown_rx.borrow() || !host.is_session_live() {
            break;
        }

        let claimed = {
            let _lifecycle = lifecycle_lock.lock().await;
            match host.try_claim_recovery(&event) {
                SystemRecoveryClaim::SessionEnded => break,
                SystemRecoveryClaim::Ignored => None,
                SystemRecoveryClaim::Claimed {
                    token,
                    scope,
                    old_stream,
                } => {
                    if let Some(stream) = old_stream {
                        host.stop_stream(stream);
                    }
                    Some((token, scope))
                }
            }
        };
        let Some((recovery_token, recovery_scope)) = claimed else {
            continue;
        };
        warn!(
            "Attempting system audio recovery after error (provenance={:?}, scope={:?}): {}",
            event.provenance, recovery_scope, event.message
        );

        let mut recovered: Option<SystemSource> = None;
        let mut superseded = false;
        for (idx, &wait_ms) in waits_ms.iter().enumerate() {
            if *shutdown_rx.borrow() {
                return outcomes;
            }
            if wait_ms > 0 {
                tokio::select! {
                    biased;
                    _ = wait_for_shutdown(shutdown_rx) => return outcomes,
                    _ = tokio::time::sleep(std::time::Duration::from_millis(wait_ms)) => {}
                }
            }
            if *shutdown_rx.borrow() || !host.is_session_live() {
                return outcomes;
            }
            if !host.is_recovery_valid(recovery_token) {
                superseded = true;
                break;
            }

            let candidates = host.candidates_for(recovery_scope.as_ref());
            for candidate in candidates {
                let _lifecycle = lifecycle_lock.lock().await;
                if *shutdown_rx.borrow() || !host.is_recovery_valid(recovery_token) {
                    superseded = true;
                    break;
                }
                match host.open_stream(candidate.clone()).await {
                    Ok(stream) => {
                        if host.commit_recovery(recovery_token, candidate.clone(), stream) {
                            info!("Recovered system audio on attempt {}", idx + 1);
                            recovered = Some(candidate);
                            break;
                        }
                        superseded = true;
                        break;
                    }
                    Err(e) => warn!(
                        "System recovery attempt {} failed for {:?}: {}",
                        idx + 1,
                        candidate,
                        e
                    ),
                }
            }
            if recovered.is_some() || superseded {
                break;
            }
        }

        if let Some(source) = recovered {
            outcomes.push(SystemRecoveryOutcome::Recovered(source));
        } else if superseded {
            outcomes.push(SystemRecoveryOutcome::Superseded);
        } else {
            let _lifecycle = lifecycle_lock.lock().await;
            if let Some(message) = host.finalize_exhausted(recovery_token, recovery_scope.as_ref())
            {
                outcomes.push(SystemRecoveryOutcome::Exhausted(message));
            } else {
                outcomes.push(SystemRecoveryOutcome::Superseded);
            }
        }
        coalesce_generation_errors(event.provenance, receiver, &mut pending_errors);
    }
    outcomes
}

struct LiveSystemRecoveryHost<R: Runtime> {
    app: AppHandle<R>,
    session: Arc<super::RecordingState>,
    system_error_sender: tokio::sync::mpsc::UnboundedSender<StreamErrorEvent>,
}

impl<R: Runtime> SystemRecoveryHost for LiveSystemRecoveryHost<R> {
    type Stream = SystemStream;

    fn is_session_live(&self) -> bool {
        session_live(&self.session)
    }

    fn try_claim_recovery(
        &mut self,
        event: &StreamErrorEvent,
    ) -> SystemRecoveryClaim<Self::Stream> {
        let mut guard = lock_manager();
        let Some(manager) = guard
            .as_mut()
            .filter(|m| manager_session_live(m, &self.session))
        else {
            return SystemRecoveryClaim::SessionEnded;
        };
        if !stream_error_matches_active(event, manager.active_system_generation()) {
            info!(
                "Ignoring stale system stream error (provenance={:?}, active_gen={:?}): {}",
                event.provenance,
                manager.active_system_generation(),
                event.message
            );
            return SystemRecoveryClaim::Ignored;
        }
        let scope = manager
            .active_system_source()
            .or_else(|| manager.desired_system_source());
        let token = manager.claim_system_recovery();
        let old_stream = manager.take_system_stream_for_swap();
        SystemRecoveryClaim::Claimed {
            token,
            scope,
            old_stream,
        }
    }

    fn stop_stream(&mut self, stream: Self::Stream) {
        if let Err(e) = stream.stop() {
            warn!("Failed to stop old system stream during recovery: {}", e);
        }
    }

    fn is_recovery_valid(&self, recovery_token: u64) -> bool {
        lock_manager().as_ref().is_some_and(|m| {
            manager_session_live(m, &self.session)
                && m.system_recovery_token() == Some(recovery_token)
        })
    }

    fn candidates_for(&self, scope: Option<&SystemSource>) -> Vec<SystemSource> {
        system_recovery_candidates(scope)
    }

    fn open_stream(
        &mut self,
        candidate: SystemSource,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Self::Stream, String>> + Send>>
    {
        let session = self.session.clone();
        let system_error_sender = self.system_error_sender.clone();
        Box::pin(async move {
            tokio::time::timeout(
                std::time::Duration::from_secs(10),
                SystemStream::open(&candidate, session, Some(system_error_sender)),
            )
            .await
            .map_err(|_| format!("Timed out opening {:?}", candidate))?
            .map_err(|e| e.to_string())
        })
    }

    fn commit_recovery(
        &mut self,
        recovery_token: u64,
        candidate: SystemSource,
        stream: Self::Stream,
    ) -> bool {
        let active_name = {
            let mut guard = lock_manager();
            if let Some(manager) = guard.as_mut().filter(|m| {
                manager_session_live(m, &self.session)
                    && m.system_recovery_token() == Some(recovery_token)
            }) {
                manager.set_system_stream_after_swap(stream, Some(candidate));
                Some(manager.active_system_name())
            } else {
                drop(guard);
                let _ = stream.stop();
                None
            }
        };
        if let Some(device_name) = active_name {
            emit_system_device_changed(&self.app, device_name);
            true
        } else {
            false
        }
    }

    fn finalize_exhausted(
        &mut self,
        recovery_token: u64,
        scope: Option<&SystemSource>,
    ) -> Option<String> {
        let finalized = {
            let mut guard = lock_manager();
            if let Some(manager) = guard.as_mut().filter(|m| {
                manager_session_live(m, &self.session)
                    && m.system_recovery_token() == Some(recovery_token)
            }) {
                manager.clear_system_recovery_token(recovery_token);
                manager.clear_active_system_source();
                true
            } else {
                false
            }
        };
        if finalized {
            let message = system_recovery_exhausted_message(scope).to_string();
            error!(
                "System audio recovery failed after 5 attempts (scope={:?}): {}",
                scope, message
            );
            emit_system_device_changed(&self.app, None);
            let _ = self
                .app
                .emit("recording-error", serde_json::json!({ "message": message }));
            Some(message)
        } else {
            None
        }
    }
}

/// Reconnects system audio capture after runtime endpoint/Bluetooth/app-loopback errors,
/// validating stream-generation provenance, capture scope (strictly preserving Chrome-only
/// scope), and explicit `system_recovery_token` ownership.
fn spawn_system_recovery_processor<R: Runtime>(
    app: AppHandle<R>,
    mut receiver: tokio::sync::mpsc::UnboundedReceiver<StreamErrorEvent>,
    system_error_sender: tokio::sync::mpsc::UnboundedSender<StreamErrorEvent>,
    session: Arc<super::RecordingState>,
) {
    tokio::spawn(async move {
        let mut shutdown_rx = session.subscribe_shutdown();
        let waits_ms = [600u64, 1000, 1000, 1000, 1000];
        let mut host = LiveSystemRecoveryHost {
            app,
            session,
            system_error_sender,
        };
        let _ = process_system_error_events(
            &LIFECYCLE_LOCK,
            &mut host,
            &mut receiver,
            &mut shutdown_rx,
            &waits_ms,
        )
        .await;
    });
}

/// Switches microphone and system audio streams on an active recording without stopping it.
#[tauri::command]
pub async fn switch_recording_devices(
    app: AppHandle,
    mic_device_name: Option<String>,
    system_device_name: Option<String>,
) -> Result<(), String> {
    let _lifecycle = LIFECYCLE_LOCK.lock().await;
    if !recording_live() {
        return Ok(());
    }
    let (session, mic_error_sender, system_error_sender) = {
        let guard = lock_manager();
        let Some(manager) = guard
            .as_ref()
            .filter(|m| manager_session_live(m, m.get_state()))
        else {
            return Ok(());
        };
        (
            manager.get_state().clone(),
            manager.mic_error_sender(),
            manager.system_error_sender(),
        )
    };

    let follow_default_mic = mic_device_name.is_none();
    let mic_target = resolve_mic_or_default(&app, mic_device_name.as_deref())?;
    let pref = super::recording_preferences::load_recording_preferences(&app).mic_isolation;
    // Stop the old microphone stream strictly BEFORE opening or updating the replacement so
    // queued chunks from the outgoing mic keep their original immutable privacy policy.
    let (old_mic, prev_mic_name, prev_isolated) = {
        let mut guard = lock_manager();
        match guard.as_mut() {
            Some(manager) if manager_session_live(manager, &session) => (
                manager.take_mic_stream_for_swap(),
                manager.active_mic_name(),
                session.is_mic_isolation_active(),
            ),
            _ => return Ok(()),
        }
    };
    if let Some(stream) = old_mic {
        if let Err(e) = stream.stop() {
            warn!("[LIVE_SWAP] Failed to stop previous mic stream: {}", e);
        }
    }
    if let Some(device) = mic_target {
        let target_isolated = {
            let guard = lock_manager();
            match guard.as_ref() {
                Some(manager) if manager_session_live(manager, &session) => manager
                    .resolve_mic_isolation_for(
                        pref,
                        Some(&device.name),
                        manager.mic_isolation_override(),
                    ),
                _ => return Ok(()),
            }
        };
        let open_result = tokio::time::timeout(
            std::time::Duration::from_secs(10),
            super::stream::AudioStream::create_with_error(
                device.clone(),
                session.clone(),
                super::recording_state::DeviceType::Microphone,
                target_isolated,
                Some(mic_error_sender.clone()),
            ),
        )
        .await;
        match open_result {
            Ok(Ok(new_mic)) => {
                let mut guard = lock_manager();
                if let Some(manager) = guard.as_mut().filter(|m| manager_session_live(m, &session))
                {
                    let active = manager.refresh_mic_isolation(pref, Some(&device.name));
                    manager.set_mic_stream_after_swap(new_mic, device, Some(follow_default_mic));
                    let new_isolation_state = MicIsolationState {
                        active,
                        override_enabled: manager.mic_isolation_override(),
                        expected_active: manager.expected_mic_isolation_active(pref),
                    };
                    drop(guard);
                    let _ = app.emit("mic-isolation-changed", &new_isolation_state);
                } else {
                    drop(guard);
                    let _ = new_mic.stop();
                    return Ok(());
                }
            }
            open_err => {
                if !session_live(&session) {
                    return Ok(());
                }
                let err_msg = match open_err {
                    Ok(Err(e)) => format!("Failed to open microphone '{}': {}", device.name, e),
                    Err(_) => format!("Timed out opening microphone '{}'", device.name),
                    Ok(Ok(_)) => unreachable!(),
                };
                // Attempt to restore the previous microphone stream so we never leave a silent
                // dangling mic state on failed swap.
                let mut restored = false;
                if let Some(prev_name) = prev_mic_name {
                    let prev_device =
                        Arc::new(AudioDevice::new(prev_name.clone(), DeviceType::Input));
                    if let Ok(Ok(prev_stream)) = tokio::time::timeout(
                        std::time::Duration::from_secs(10),
                        super::stream::AudioStream::create_with_error(
                            prev_device.clone(),
                            session.clone(),
                            super::recording_state::DeviceType::Microphone,
                            prev_isolated,
                            Some(mic_error_sender.clone()),
                        ),
                    )
                    .await
                    {
                        let mut guard = lock_manager();
                        if let Some(manager) =
                            guard.as_mut().filter(|m| manager_session_live(m, &session))
                        {
                            let override_enabled = manager.mic_isolation_override();
                            let active = manager
                                .restore_mic_isolation_state(override_enabled, prev_isolated);
                            manager.set_mic_stream_after_swap(prev_stream, prev_device, None);
                            let restored_state = MicIsolationState {
                                active,
                                override_enabled,
                                expected_active: manager.expected_mic_isolation_active(pref),
                            };
                            drop(guard);
                            let _ = app.emit("mic-isolation-changed", &restored_state);
                            restored = true;
                        } else {
                            drop(guard);
                            let _ = prev_stream.stop();
                            return Ok(());
                        }
                    }
                }
                if !restored && session_live(&session) {
                    let cleared_state = {
                        let mut guard = lock_manager();
                        guard
                            .as_mut()
                            .filter(|m| manager_session_live(m, &session))
                            .map(|manager| {
                                manager.clear_mic_in_monitor(Some(follow_default_mic));
                                let active = manager.refresh_mic_isolation(pref, None);
                                MicIsolationState {
                                    active,
                                    override_enabled: manager.mic_isolation_override(),
                                    expected_active: manager.expected_mic_isolation_active(pref),
                                }
                            })
                    };
                    if let Some(st) = cleared_state {
                        let _ = app.emit("mic-isolation-changed", &st);
                    }
                    let _ = app.emit("mic-unavailable", serde_json::json!({}));
                    let _ = mic_error_sender.send(StreamErrorEvent::empty_slot(err_msg.clone()));
                }
                return Err(err_msg);
            }
        }
    } else {
        let cleared_state = {
            let mut guard = lock_manager();
            guard
                .as_mut()
                .filter(|m| manager_session_live(m, &session))
                .map(|manager| {
                    manager.clear_mic_in_monitor(Some(follow_default_mic));
                    let active = manager.refresh_mic_isolation(pref, None);
                    MicIsolationState {
                        active,
                        override_enabled: manager.mic_isolation_override(),
                        expected_active: manager.expected_mic_isolation_active(pref),
                    }
                })
        };
        if let Some(st) = cleared_state {
            let _ = app.emit("mic-isolation-changed", &st);
        }
    }

    if !session_live(&session) {
        return Ok(());
    }
    let sys_target = match resolve_system_or_default(system_device_name.as_deref()) {
        Ok(target) => target,
        Err(err) => {
            let actual = lock_manager()
                .as_ref()
                .filter(|m| manager_session_live(m, &session))
                .map(RecordingManager::active_system_name);
            if let Some(actual_name) = actual {
                emit_system_device_changed(&app, actual_name);
            }
            return Err(err);
        }
    };
    let mut sys_host = LiveSystemSwitchHost {
        app: &app,
        session: session.clone(),
        system_error_sender: system_error_sender.clone(),
    };
    run_system_device_switch(&mut sys_host, sys_target, |source| {
        let session = session.clone();
        let system_error_sender = system_error_sender.clone();
        async move {
            tokio::time::timeout(
                std::time::Duration::from_secs(10),
                SystemStream::open(&source, session, Some(system_error_sender)),
            )
            .await
            .map_err(|_| "Timed out switching system audio".to_string())?
            .map_err(|e| format!("Failed to switch system audio: {}", e))
        }
    })
    .await?;

    info!(
        "[LIVE_SWAP] Switched active recording devices (mic={:?}, system={:?})",
        mic_device_name, system_device_name
    );
    Ok(())
}

struct TakenSystemStream<Stream, Source> {
    stream: Option<Stream>,
    previous_source: Option<Source>,
}

/// Platform-independent host interface for manual system audio device switching with automatic
/// rollback to the previous system source on open failure and empty-slot recovery on double
/// failure.
trait SystemSwitchHost {
    type Stream;
    type Source: Clone;

    fn is_session_live(&self) -> bool {
        true
    }
    fn take_system_stream_and_source(
        &mut self,
    ) -> Option<TakenSystemStream<Self::Stream, Self::Source>>;
    fn stop_system_stream(&mut self, stream: Self::Stream);
    fn install_system_stream(&mut self, stream: Self::Stream, source: Self::Source) -> bool;
    /// Explicit switch to no system audio: clears active AND desired system source.
    fn clear_system_source(&mut self);
    /// Double-failed switch / rollback: clears active stream/token while preserving the intended
    /// capture scope (`desired_scope`) so recovery never widens Chrome-only capture.
    fn clear_system_source_for_recovery(&mut self, desired_scope: Option<Self::Source>);
    fn trigger_system_recovery(&mut self, event: StreamErrorEvent);
}

async fn run_system_device_switch<H, F, Fut>(
    host: &mut H,
    target_source: Option<H::Source>,
    mut open_stream: F,
) -> Result<(), String>
where
    H: SystemSwitchHost,
    F: FnMut(H::Source) -> Fut,
    Fut: std::future::Future<Output = Result<H::Stream, String>>,
{
    let Some(TakenSystemStream {
        stream: old_sys,
        previous_source: prev_source,
    }) = host.take_system_stream_and_source()
    else {
        return Ok(());
    };
    if let Some(stream) = old_sys {
        host.stop_system_stream(stream);
    }
    let Some(source) = target_source else {
        host.clear_system_source();
        return Ok(());
    };

    match open_stream(source.clone()).await {
        Ok(new_sys) => {
            let _ = host.install_system_stream(new_sys, source);
            Ok(())
        }
        Err(open_err) => {
            if !host.is_session_live() {
                return Ok(());
            }
            if let Some(prev) = prev_source {
                warn!(
                    "[LIVE_SWAP] Failed to open replacement system source ({}); restoring previous system audio source",
                    open_err
                );
                match open_stream(prev.clone()).await {
                    Ok(restored) => {
                        let _ = host.install_system_stream(restored, prev);
                        return Err(format!(
                            "{} (restored previous system audio source)",
                            open_err
                        ));
                    }
                    Err(restore_err) => {
                        if !host.is_session_live() {
                            return Ok(());
                        }
                        error!(
                            "[LIVE_SWAP] Failed to restore previous system audio source ({}); scheduling automatic recovery",
                            restore_err
                        );
                        host.clear_system_source_for_recovery(Some(prev));
                        let msg = format!(
                            "{} and could not restore previous system audio source ({}); attempting automatic recovery",
                            open_err, restore_err
                        );
                        host.trigger_system_recovery(StreamErrorEvent::empty_slot(msg.clone()));
                        return Err(msg);
                    }
                }
            }
            host.clear_system_source_for_recovery(Some(source));
            host.trigger_system_recovery(StreamErrorEvent::empty_slot(open_err.clone()));
            Err(open_err)
        }
    }
}

struct LiveSystemSwitchHost<'a, R: Runtime> {
    app: &'a AppHandle<R>,
    session: Arc<super::RecordingState>,
    system_error_sender: tokio::sync::mpsc::UnboundedSender<StreamErrorEvent>,
}

impl<R: Runtime> SystemSwitchHost for LiveSystemSwitchHost<'_, R> {
    type Stream = SystemStream;
    type Source = SystemSource;

    fn is_session_live(&self) -> bool {
        session_live(&self.session)
    }

    fn take_system_stream_and_source(
        &mut self,
    ) -> Option<TakenSystemStream<Self::Stream, Self::Source>> {
        let mut guard = lock_manager();
        let manager = guard
            .as_mut()
            .filter(|m| manager_session_live(m, &self.session))?;
        let previous_source = manager
            .active_system_source()
            .or_else(|| manager.desired_system_source());
        let stream = manager.take_system_stream_for_swap();
        Some(TakenSystemStream {
            stream,
            previous_source,
        })
    }

    fn stop_system_stream(&mut self, stream: Self::Stream) {
        if let Err(e) = stream.stop() {
            warn!("[LIVE_SWAP] Failed to stop previous system stream: {}", e);
        }
    }

    fn install_system_stream(&mut self, stream: Self::Stream, source: Self::Source) -> bool {
        let active_name = {
            let mut guard = lock_manager();
            if let Some(manager) = guard
                .as_mut()
                .filter(|m| manager_session_live(m, &self.session))
            {
                manager.set_system_stream_after_swap(stream, Some(source));
                Some(manager.active_system_name())
            } else {
                drop(guard);
                let _ = stream.stop();
                None
            }
        };
        if let Some(device_name) = active_name {
            emit_system_device_changed(self.app, device_name);
            true
        } else {
            false
        }
    }

    fn clear_system_source(&mut self) {
        let cleared = {
            let mut guard = lock_manager();
            if let Some(manager) = guard
                .as_mut()
                .filter(|m| manager_session_live(m, &self.session))
            {
                manager.clear_system_source();
                true
            } else {
                false
            }
        };
        if cleared {
            emit_system_device_changed(self.app, None);
        }
    }

    fn clear_system_source_for_recovery(&mut self, desired_scope: Option<Self::Source>) {
        let cleared = {
            let mut guard = lock_manager();
            if let Some(manager) = guard
                .as_mut()
                .filter(|m| manager_session_live(m, &self.session))
            {
                manager.clear_system_source_for_recovery(desired_scope);
                true
            } else {
                false
            }
        };
        if cleared {
            emit_system_device_changed(self.app, None);
        }
    }

    fn trigger_system_recovery(&mut self, event: StreamErrorEvent) {
        let _ = self.system_error_sender.send(event);
    }
}

/// Platform-independent host interface for reopening a microphone stream across a voice
/// isolation category transition with guaranteed old-stream stop before policy flip, rollback on
/// reopen failure, and explicit mic recovery if rollback also fails.
#[cfg_attr(not(windows), allow(dead_code))]
trait IsolationReopenHost {
    type Stream;

    fn take_mic_stream(&mut self) -> Option<Self::Stream>;
    fn stop_mic_stream(&mut self, stream: Self::Stream);
    fn apply_isolation_state(
        &mut self,
        override_enabled: Option<bool>,
        active: bool,
        pref: MicIsolationPreference,
    ) -> Option<MicIsolationState>;
    fn install_mic_stream(&mut self, stream: Self::Stream, mic_name: &str) -> bool;
    fn clear_mic_and_refresh_isolation(
        &mut self,
        override_enabled: Option<bool>,
        pref: MicIsolationPreference,
    ) -> Option<MicIsolationState>;
    fn emit_isolation_changed(&mut self, state: &MicIsolationState);
    fn emit_mic_unavailable(&mut self);
    fn trigger_mic_recovery(&mut self, reason: String);
}

#[cfg_attr(not(windows), allow(dead_code))]
struct IsolationReopenRequest<'a> {
    mic_name: &'a str,
    prev_override: Option<bool>,
    prev_active: bool,
    new_override: Option<bool>,
    new_active: bool,
    pref: MicIsolationPreference,
}

#[cfg_attr(not(windows), allow(dead_code))]
async fn run_isolation_toggle_with_reopen<H, F, Fut>(
    host: &mut H,
    req: IsolationReopenRequest<'_>,
    mut open_stream: F,
) -> Result<MicIsolationState, String>
where
    H: IsolationReopenHost,
    F: FnMut(String, bool) -> Fut,
    Fut: std::future::Future<Output = Result<H::Stream, String>>,
{
    // 1. Stop the outgoing mic stream strictly BEFORE flipping shared isolation flags so queued
    //    old-generation audio keeps its original policy.
    if let Some(old_stream) = host.take_mic_stream() {
        host.stop_mic_stream(old_stream);
    }

    // 2. Apply the requested isolation state and attempt to reopen with the new category.
    let Some(new_state) = host.apply_isolation_state(req.new_override, req.new_active, req.pref)
    else {
        return Ok(MicIsolationState {
            active: false,
            override_enabled: None,
            expected_active: false,
        });
    };

    match open_stream(req.mic_name.to_string(), new_state.active).await {
        Ok(new_stream) => {
            if host.install_mic_stream(new_stream, req.mic_name) {
                host.emit_isolation_changed(&new_state);
            }
            Ok(new_state)
        }
        Err(reopen_err) => {
            warn!(
                "[MIC_ISOLATION] Failed to reopen '{}' with isolated={} ({}); restoring previous stream (isolated={})",
                req.mic_name, new_state.active, reopen_err, req.prev_active
            );

            // 3. Roll back override + isolation flag and attempt to restore the previous stream.
            let Some(restored_state) =
                host.apply_isolation_state(req.prev_override, req.prev_active, req.pref)
            else {
                return Err(format!(
                    "Failed to reopen microphone '{}' after toggling voice isolation: {}",
                    req.mic_name, reopen_err
                ));
            };

            match open_stream(req.mic_name.to_string(), restored_state.active).await {
                Ok(prev_stream) => {
                    if host.install_mic_stream(prev_stream, req.mic_name) {
                        host.emit_isolation_changed(&restored_state);
                    }
                    Err(format!(
                        "Failed to switch voice isolation on '{}': {} (restored previous microphone stream)",
                        req.mic_name, reopen_err
                    ))
                }
                Err(restore_err) => {
                    error!(
                        "[MIC_ISOLATION] Failed to restore previous stream on '{}' ({}); entering automatic microphone recovery",
                        req.mic_name, restore_err
                    );
                    if let Some(cleared_state) =
                        host.clear_mic_and_refresh_isolation(req.prev_override, req.pref)
                    {
                        host.emit_isolation_changed(&cleared_state);
                    }
                    host.emit_mic_unavailable();
                    host.trigger_mic_recovery(format!(
                        "Voice isolation reopen failed on '{}': {}; restore failed: {}",
                        req.mic_name, reopen_err, restore_err
                    ));
                    Err(format!(
                        "Failed to reopen microphone '{}' after toggling voice isolation ({}) and could not restore previous stream ({}); attempting automatic recovery",
                        req.mic_name, reopen_err, restore_err
                    ))
                }
            }
        }
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
async fn run_saved_preference_isolation_reopen<H, F, Fut>(
    host: &mut H,
    mic_name: &str,
    prev_active: bool,
    next_active: bool,
    preference: MicIsolationPreference,
    open_stream: F,
) -> Result<(), String>
where
    H: IsolationReopenHost,
    F: FnMut(String, bool) -> Fut,
    Fut: std::future::Future<Output = Result<H::Stream, String>>,
{
    run_isolation_toggle_with_reopen(
        host,
        IsolationReopenRequest {
            mic_name,
            prev_override: None,
            prev_active,
            new_override: None,
            new_active: next_active,
            pref: preference,
        },
        open_stream,
    )
    .await
    .map(|_| ())
    .map_err(|err| {
        warn!(
            "[MIC_ISOLATION] Preference-triggered WASAPI reopen failed: {}",
            err
        );
        format!(
            "Saved voice isolation preference for future recordings, but could not switch the active recording: {}",
            err
        )
    })
}

#[cfg(windows)]
struct LiveIsolationReopenHost<'a, R: Runtime> {
    app: &'a AppHandle<R>,
    session: Arc<super::RecordingState>,
    mic_error_sender: tokio::sync::mpsc::UnboundedSender<StreamErrorEvent>,
}

#[cfg(windows)]
impl<R: Runtime> IsolationReopenHost for LiveIsolationReopenHost<'_, R> {
    type Stream = super::stream::AudioStream;

    fn take_mic_stream(&mut self) -> Option<Self::Stream> {
        lock_manager()
            .as_mut()
            .filter(|m| manager_session_live(m, &self.session))
            .and_then(|m| m.take_mic_stream_for_swap())
    }

    fn stop_mic_stream(&mut self, stream: Self::Stream) {
        if let Err(e) = stream.stop() {
            warn!(
                "[MIC_ISOLATION] Failed to stop old mic stream before category reopen: {}",
                e
            );
        }
    }

    fn apply_isolation_state(
        &mut self,
        override_enabled: Option<bool>,
        active: bool,
        pref: MicIsolationPreference,
    ) -> Option<MicIsolationState> {
        let mut guard = lock_manager();
        let manager = guard
            .as_mut()
            .filter(|m| manager_session_live(m, &self.session))?;
        let active = manager.restore_mic_isolation_state(override_enabled, active);
        Some(MicIsolationState {
            active,
            override_enabled: manager.mic_isolation_override(),
            expected_active: manager.expected_mic_isolation_active(pref),
        })
    }

    fn install_mic_stream(&mut self, stream: Self::Stream, mic_name: &str) -> bool {
        let device = Arc::new(AudioDevice::new(mic_name.to_string(), DeviceType::Input));
        let mut guard = lock_manager();
        if let Some(manager) = guard
            .as_mut()
            .filter(|m| manager_session_live(m, &self.session))
        {
            manager.set_mic_stream_after_swap(stream, device, None);
            true
        } else {
            drop(guard);
            let _ = stream.stop();
            false
        }
    }

    fn clear_mic_and_refresh_isolation(
        &mut self,
        override_enabled: Option<bool>,
        pref: MicIsolationPreference,
    ) -> Option<MicIsolationState> {
        let mut guard = lock_manager();
        let manager = guard
            .as_mut()
            .filter(|m| manager_session_live(m, &self.session))?;
        manager.clear_mic_in_monitor(None);
        let active = manager.set_mic_isolation_override(override_enabled, pref);
        Some(MicIsolationState {
            active,
            override_enabled: manager.mic_isolation_override(),
            expected_active: manager.expected_mic_isolation_active(pref),
        })
    }

    fn emit_isolation_changed(&mut self, state: &MicIsolationState) {
        let _ = self.app.emit("mic-isolation-changed", state);
    }

    fn emit_mic_unavailable(&mut self) {
        let _ = self.app.emit("mic-unavailable", serde_json::json!({}));
    }

    fn trigger_mic_recovery(&mut self, reason: String) {
        let _ = self
            .mic_error_sender
            .send(StreamErrorEvent::empty_slot(reason));
    }
}

#[cfg(windows)]
async fn reopen_windows_mic_stream(
    mic_name: String,
    isolated: bool,
    session: Arc<super::RecordingState>,
    mic_error_sender: tokio::sync::mpsc::UnboundedSender<StreamErrorEvent>,
) -> Result<super::stream::AudioStream, String> {
    tokio::time::sleep(tokio::time::Duration::from_millis(50)).await;
    let device = Arc::new(AudioDevice::new(mic_name.clone(), DeviceType::Input));
    tokio::time::timeout(
        std::time::Duration::from_secs(10),
        super::stream::AudioStream::create_with_error(
            device,
            session,
            super::recording_state::DeviceType::Microphone,
            isolated,
            Some(mic_error_sender),
        ),
    )
    .await
    .map_err(|_| format!("Timed out creating mic stream for '{}'", mic_name))?
    .map_err(|e| format!("Failed to create mic stream: {}", e))
}

/// Toggle or reset voice isolation live for the active recording session.
///
/// Updates the DSP processor immediately (<10 ms) and, on Windows, re-opens the WASAPI mic
/// stream with the matching `AudioCategory_Communications` / `AudioCategory_Other` category so
/// Windows 11 Voice Clarity tracks the toggle as well. If reopening fails, restores the previous
/// stream and override or enters explicit microphone recovery and returns an error to the UI.
#[tauri::command]
pub async fn set_recording_mic_isolation(
    app: AppHandle,
    override_enabled: Option<bool>,
) -> Result<MicIsolationState, String> {
    let _lifecycle = LIFECYCLE_LOCK.lock().await;
    let pref = super::recording_preferences::load_recording_preferences(&app).mic_isolation;
    let snapshot = {
        let guard = lock_manager();
        let Some(manager) = guard
            .as_ref()
            .filter(|m| manager_session_live(m, m.get_state()))
        else {
            return Ok(MicIsolationState {
                active: false,
                override_enabled: None,
                expected_active: false,
            });
        };
        let prev_active = manager.mic_isolation_active();
        let prev_override = manager.mic_isolation_override();
        let active_mic = manager.active_mic_name();
        let reopen_mic = manager
            .has_microphone()
            .then(|| active_mic.clone())
            .flatten();
        let next_active =
            manager.resolve_mic_isolation_for(pref, active_mic.as_deref(), override_enabled);
        (
            prev_active,
            prev_override,
            next_active,
            reopen_mic,
            manager.get_state().clone(),
            manager.mic_error_sender(),
        )
    };
    let (prev_active, prev_override, next_active, reopen_mic, session, mic_error_sender) = snapshot;

    #[cfg(windows)]
    if prev_active != next_active {
        if let Some(mic_name) = reopen_mic {
            let mut host = LiveIsolationReopenHost {
                app: &app,
                session: session.clone(),
                mic_error_sender: mic_error_sender.clone(),
            };
            let result = run_isolation_toggle_with_reopen(
                &mut host,
                IsolationReopenRequest {
                    mic_name: &mic_name,
                    prev_override,
                    prev_active,
                    new_override: override_enabled,
                    new_active: next_active,
                    pref,
                },
                |name, active| {
                    reopen_windows_mic_stream(
                        name,
                        active,
                        session.clone(),
                        mic_error_sender.clone(),
                    )
                },
            )
            .await;
            if let Ok(ref state) = result {
                info!(
                    "Live microphone voice isolation updated: active={} override={:?}",
                    state.active, state.override_enabled
                );
            }
            return result;
        }
    }

    #[cfg(not(windows))]
    let _ = (
        prev_active,
        prev_override,
        next_active,
        reopen_mic,
        mic_error_sender,
    );

    let state = {
        let mut guard = lock_manager();
        let Some(manager) = guard.as_mut().filter(|m| manager_session_live(m, &session)) else {
            return Ok(MicIsolationState {
                active: false,
                override_enabled: None,
                expected_active: false,
            });
        };
        let active = manager.set_mic_isolation_override(override_enabled, pref);
        MicIsolationState {
            active,
            override_enabled: manager.mic_isolation_override(),
            expected_active: manager.expected_mic_isolation_active(pref),
        }
    };
    let _ = app.emit("mic-isolation-changed", &state);
    info!(
        "Live microphone voice isolation updated: active={} override={:?}",
        state.active, state.override_enabled
    );
    Ok(state)
}

/// Applies an updated saved `mic_isolation` preference immediately to any active recording
/// that does not have a per-recording manual override. Caller MUST already hold `LIFECYCLE_LOCK`
/// (ensuring preference persistence and live application execute strictly serialized in order).
/// Returns `Err(...)` if live WASAPI stream reopening fails (after rolling back or entering
/// recovery and emitting the actual live `mic-isolation-changed` state).
pub(crate) async fn apply_saved_mic_isolation_preference_locked<R: Runtime>(
    app: &AppHandle<R>,
    preference: MicIsolationPreference,
    _lifecycle: LifecycleLockWitness,
) -> Result<(), String> {
    let snapshot = {
        let guard = lock_manager();
        let Some(manager) = guard
            .as_ref()
            .filter(|m| manager_session_live(m, m.get_state()))
        else {
            return Ok(());
        };
        if manager.mic_isolation_override().is_some() {
            return Ok(());
        }
        let prev_active = manager.mic_isolation_active();
        let mic_name = manager.active_mic_name();
        let reopen_mic = manager.has_microphone().then(|| mic_name.clone()).flatten();
        let next_active = manager.resolve_mic_isolation_for(preference, mic_name.as_deref(), None);
        (
            prev_active,
            next_active,
            reopen_mic,
            manager.get_state().clone(),
            manager.mic_error_sender(),
        )
    };
    let (prev_active, next_active, reopen_mic, session, mic_error_sender) = snapshot;

    #[cfg(windows)]
    if prev_active != next_active {
        if let Some(mic_name) = reopen_mic {
            let mut host = LiveIsolationReopenHost {
                app,
                session: session.clone(),
                mic_error_sender: mic_error_sender.clone(),
            };
            return run_saved_preference_isolation_reopen(
                &mut host,
                &mic_name,
                prev_active,
                next_active,
                preference,
                |name, active| {
                    reopen_windows_mic_stream(
                        name,
                        active,
                        session.clone(),
                        mic_error_sender.clone(),
                    )
                },
            )
            .await;
        }
    }

    #[cfg(not(windows))]
    let _ = (prev_active, next_active, reopen_mic, mic_error_sender);

    let state = {
        let mut guard = lock_manager();
        let Some(manager) = guard.as_mut().filter(|m| manager_session_live(m, &session)) else {
            return Ok(());
        };
        if manager.mic_isolation_override().is_some() {
            return Ok(());
        }
        let mic_name = manager.active_mic_name();
        let active = manager.refresh_mic_isolation(preference, mic_name.as_deref());
        MicIsolationState {
            active,
            override_enabled: None,
            expected_active: manager.expected_mic_isolation_active(preference),
        }
    };
    let _ = app.emit("mic-isolation-changed", &state);
    Ok(())
}

#[cfg(test)]
mod isolation_reopen_tests {
    use super::*;

    #[derive(Default)]
    struct MockHost {
        has_stream: bool,
        active_mic_name: Option<String>,
        override_enabled: Option<bool>,
        isolated_active: bool,
        events: Vec<String>,
        recovery_reasons: Vec<String>,
        emitted_states: Vec<MicIsolationState>,
        emitted_unavailable: usize,
    }

    impl MockHost {
        fn new(mic_name: &str, isolated: bool, override_enabled: Option<bool>) -> Self {
            Self {
                has_stream: true,
                active_mic_name: Some(mic_name.to_string()),
                override_enabled,
                isolated_active: isolated,
                ..Default::default()
            }
        }
    }

    impl IsolationReopenHost for MockHost {
        type Stream = String;

        fn take_mic_stream(&mut self) -> Option<Self::Stream> {
            self.events.push("take_mic".into());
            if self.has_stream {
                self.has_stream = false;
                self.active_mic_name.clone()
            } else {
                None
            }
        }

        fn stop_mic_stream(&mut self, stream: Self::Stream) {
            self.events.push(format!("stop:{stream}"));
        }

        fn apply_isolation_state(
            &mut self,
            override_enabled: Option<bool>,
            active: bool,
            pref: MicIsolationPreference,
        ) -> Option<MicIsolationState> {
            self.events
                .push(format!("apply:{active}:{override_enabled:?}"));
            self.override_enabled = override_enabled;
            self.isolated_active = active;
            let expected_active = super::super::mic_processing::resolve_mic_isolation(
                pref,
                self.active_mic_name.as_deref(),
                RecordingMode::Online,
                override_enabled,
            );
            Some(MicIsolationState {
                active,
                override_enabled,
                expected_active,
            })
        }

        fn install_mic_stream(&mut self, stream: Self::Stream, mic_name: &str) -> bool {
            self.events.push(format!("install:{mic_name}:{stream}"));
            self.has_stream = true;
            self.active_mic_name = Some(mic_name.to_string());
            true
        }

        fn clear_mic_and_refresh_isolation(
            &mut self,
            override_enabled: Option<bool>,
            pref: MicIsolationPreference,
        ) -> Option<MicIsolationState> {
            self.events.push("clear_mic".into());
            self.has_stream = false;
            self.active_mic_name = None;
            self.override_enabled = override_enabled;
            let active = super::super::mic_processing::resolve_mic_isolation(
                pref,
                None,
                RecordingMode::Online,
                override_enabled,
            );
            self.isolated_active = active;
            Some(MicIsolationState {
                active,
                override_enabled,
                expected_active: active,
            })
        }

        fn emit_isolation_changed(&mut self, state: &MicIsolationState) {
            self.emitted_states.push(state.clone());
        }

        fn emit_mic_unavailable(&mut self) {
            self.emitted_unavailable += 1;
        }

        fn trigger_mic_recovery(&mut self, reason: String) {
            self.recovery_reasons.push(reason);
        }
    }

    #[tokio::test]
    async fn stops_old_stream_before_flipping_isolation_and_installs_replacement() {
        let mut host = MockHost::new("Headset (Jabra Evolve 65 SE)", true, None);
        let result = run_isolation_toggle_with_reopen(
            &mut host,
            IsolationReopenRequest {
                mic_name: "Headset (Jabra Evolve 65 SE)",
                prev_override: None,
                prev_active: true,
                new_override: Some(false),
                new_active: false,
                pref: MicIsolationPreference::Auto,
            },
            |name, active| async move { Ok(format!("{name}:isolated={active}")) },
        )
        .await
        .expect("reopen should succeed");

        assert!(!result.active);
        assert_eq!(result.override_enabled, Some(false));
        assert!(host.has_stream);
        assert_eq!(
            host.active_mic_name.as_deref(),
            Some("Headset (Jabra Evolve 65 SE)")
        );
        // Critical privacy ordering: old stream MUST stop before isolation flag flips!
        let stop_idx = host
            .events
            .iter()
            .position(|e| e.starts_with("stop:"))
            .unwrap();
        let apply_idx = host
            .events
            .iter()
            .position(|e| e.starts_with("apply:"))
            .unwrap();
        assert!(
            stop_idx < apply_idx,
            "old stream must stop before mutating isolation state: {:?}",
            host.events
        );
        assert_eq!(host.emitted_unavailable, 0);
        assert!(host.recovery_reasons.is_empty());
    }

    #[tokio::test]
    async fn failed_reopen_restores_previous_stream_and_override_and_returns_error() {
        let mut host = MockHost::new("Headset (Jabra Evolve 65 SE)", true, None);
        let err = run_isolation_toggle_with_reopen(
            &mut host,
            IsolationReopenRequest {
                mic_name: "Headset (Jabra Evolve 65 SE)",
                prev_override: None,
                prev_active: true,
                new_override: Some(false),
                new_active: false,
                pref: MicIsolationPreference::Auto,
            },
            |name, active| async move {
                if !active {
                    Err("WASAPI AUDCLNT_E_DEVICE_IN_USE".into())
                } else {
                    Ok(format!("{name}:restored"))
                }
            },
        )
        .await
        .expect_err("failed toggle must surface error to UI");

        assert!(err.contains("restored previous microphone stream"));
        assert!(host.has_stream, "previous stream must be reinstalled");
        assert!(host.isolated_active, "previous isolation active restored");
        assert_eq!(host.override_enabled, None, "previous override restored");
        assert_eq!(
            host.active_mic_name.as_deref(),
            Some("Headset (Jabra Evolve 65 SE)")
        );
        assert_eq!(host.emitted_unavailable, 0);
        assert!(host.recovery_reasons.is_empty());
        assert!(host.emitted_states.last().unwrap().active);
        assert_eq!(host.emitted_states.last().unwrap().override_enabled, None);
    }

    #[tokio::test]
    async fn double_failure_clears_active_mic_emits_unavailable_triggers_recovery_and_errors() {
        let mut host = MockHost::new("Headset (Jabra Evolve 65 SE)", true, None);
        let err = run_isolation_toggle_with_reopen(
            &mut host,
            IsolationReopenRequest {
                mic_name: "Headset (Jabra Evolve 65 SE)",
                prev_override: None,
                prev_active: true,
                new_override: Some(false),
                new_active: false,
                pref: MicIsolationPreference::Auto,
            },
            |_name, _active| async move { Err("WASAPI device unplugged".into()) },
        )
        .await
        .expect_err("double failure must return Err to frontend");

        assert!(err.contains("could not restore previous stream"));
        assert!(!host.has_stream);
        assert_eq!(
            host.active_mic_name, None,
            "stale active_mic_name must be cleared to None"
        );
        assert_eq!(
            host.emitted_unavailable, 1,
            "must emit mic-unavailable event"
        );
        assert_eq!(
            host.recovery_reasons.len(),
            1,
            "must enter explicit automatic mic recovery"
        );
        assert!(!host.isolated_active);
        assert_eq!(host.override_enabled, None);
    }

    #[tokio::test]
    async fn saved_preference_reopen_failure_returns_error_restores_stream_and_emits_rolled_back_state(
    ) {
        // Finding 4 regression test:
        // Preference-triggered WASAPI reopen failure MUST return `Err(...)` distinguishing the
        // saved preference from the rolled-back live recording while restoring the previous stream
        // AND emitting the actual rolled-back `MicIsolationState`.
        let mut host = MockHost::new("Microphone (Logitech BRIO)", false, None);
        let err = run_saved_preference_isolation_reopen(
            &mut host,
            "Microphone (Logitech BRIO)",
            false,
            true,
            MicIsolationPreference::On,
            |name, active| async move {
                if active {
                    Err("WASAPI Communications category rejected".into())
                } else {
                    Ok(format!("{name}:restored-open-room"))
                }
            },
        )
        .await
        .expect_err("preference-triggered reopen failure must return Err");

        eprintln!("[Saved preference rollback err] {}", err);
        assert!(err.contains("Saved voice isolation preference for future recordings"));
        assert!(err.contains("restored previous microphone stream"));
        assert!(host.has_stream, "previous stream must stay installed");
        assert!(
            !host.isolated_active,
            "live isolation must roll back to false"
        );
        assert_eq!(host.override_enabled, None);
        assert_eq!(host.emitted_unavailable, 0);
        assert!(host.recovery_reasons.is_empty());
        let last_emitted = host
            .emitted_states
            .last()
            .expect("must emit actual rolled-back MicIsolationState");
        assert!(!last_emitted.active);
        assert!(
            last_emitted.expected_active,
            "rolled-back On preference must report expected_active=true so UI detects mismatch"
        );
        assert_eq!(last_emitted.override_enabled, None);

        // Auto preference rollback on a headset MUST also report `active=false, expected_active=true`
        // so Settings detects the live mismatch even after unmount/remount!
        let mut host_auto = MockHost::new("Headset (Jabra Evolve 65 SE)", false, None);
        let err_auto = run_saved_preference_isolation_reopen(
            &mut host_auto,
            "Headset (Jabra Evolve 65 SE)",
            false,
            true,
            MicIsolationPreference::Auto,
            |name, active| async move {
                if active {
                    Err("WASAPI Communications category rejected".into())
                } else {
                    Ok(format!("{name}:restored-open-room"))
                }
            },
        )
        .await
        .expect_err("Auto rollback must return Err");
        assert!(err_auto.contains("restored previous microphone stream"));
        let auto_emitted = host_auto
            .emitted_states
            .last()
            .expect("must emit rolled-back state for Auto");
        assert!(!auto_emitted.active);
        assert!(
            auto_emitted.expected_active,
            "Auto on headset rolled back to open-room MUST report expected_active=true"
        );
        assert_eq!(auto_emitted.override_enabled, None);

        // Double failure on preference-triggered reopen must ALSO return Err, emit cleared live
        // state + mic-unavailable, and trigger automatic recovery.
        let mut host_double = MockHost::new("Microphone (Logitech BRIO)", false, None);
        let err2 = run_saved_preference_isolation_reopen(
            &mut host_double,
            "Microphone (Logitech BRIO)",
            false,
            true,
            MicIsolationPreference::On,
            |_name, _active| async move { Err("WASAPI device removed".into()) },
        )
        .await
        .expect_err("double failure must return Err");

        assert!(err2.contains("Saved voice isolation preference for future recordings"));
        assert!(err2.contains("could not restore previous stream"));
        assert!(!host_double.has_stream);
        assert_eq!(host_double.active_mic_name, None);
        assert_eq!(host_double.emitted_unavailable, 1);
        assert_eq!(host_double.recovery_reasons.len(), 1);
        assert!(!host_double.emitted_states.is_empty());
    }
}

#[cfg(test)]
mod recovery_concurrency_tests {
    use super::*;
    use crate::audio::capture::AudioCapture;
    use crate::audio::devices::DeviceType as HardwareDeviceType;
    use crate::audio::mic_processing::resolve_mic_isolation;
    use crate::audio::recording_state::{
        DeviceType as StreamDeviceType, MicChunkPolicy, RecordingState,
    };

    #[derive(Clone)]
    struct FakeStream {
        name: String,
        generation: u64,
        isolated: Arc<AtomicBool>,
    }

    struct SharedRecorderState {
        recording: bool,
        next_gen: u64,
        mic_recovery_token: Option<u64>,
        active_mic: Option<FakeStream>,
        active_mic_name: Option<String>,
        isolated_summary: bool,
        override_enabled: Option<bool>,
        pref: MicIsolationPreference,
        stopped_streams: Vec<String>,
        switched_events: Vec<String>,
        unavailable_events: usize,
        emitted_isolation: Vec<MicIsolationState>,
        open_delay_ms: u64,
        /// Number of upcoming `open_stream` calls to fail (`usize::MAX` fails all).
        fail_next_opens: usize,
        open_attempts: usize,
    }

    impl SharedRecorderState {
        fn policy_only_preference_save(&mut self, pref: MicIsolationPreference) {
            // Mirrors `apply_saved_mic_isolation_preference` -> `refresh_mic_isolation`:
            // updates preference + summary policy, NEVER clears `mic_recovery_token`!
            self.pref = pref;
            let active = resolve_mic_isolation(
                pref,
                self.active_mic_name.as_deref(),
                RecordingMode::Online,
                self.override_enabled,
            );
            self.isolated_summary = active;
            if let Some(stream) = &self.active_mic {
                stream.isolated.store(active, Ordering::Relaxed);
            }
        }

        fn install_real_mic(&mut self, name: &str, isolated: Arc<AtomicBool>) -> u64 {
            if let Some(old) = self.active_mic.take() {
                self.stopped_streams.push(old.name);
            }
            let gen = self.next_gen;
            self.next_gen += 1;
            self.isolated_summary = isolated.load(Ordering::Relaxed);
            self.active_mic_name = Some(name.to_string());
            self.active_mic = Some(FakeStream {
                name: name.to_string(),
                generation: gen,
                isolated,
            });
            // Installing a real microphone stream supersedes any pending automatic recovery!
            self.mic_recovery_token = None;
            gen
        }
    }

    struct MockRecoveryHost {
        shared: Arc<Mutex<SharedRecorderState>>,
        open_entered_tx: Option<tokio::sync::oneshot::Sender<()>>,
        attempt_failed_tx: Option<tokio::sync::oneshot::Sender<()>>,
    }

    impl MicRecoveryHost for MockRecoveryHost {
        type Stream = FakeStream;

        fn is_valid(&self, recovery_token: u64) -> bool {
            let s = self.shared.lock().unwrap();
            s.recording && s.mic_recovery_token == Some(recovery_token)
        }

        fn prepare_swap(
            &mut self,
            recovery_token: u64,
            candidate: &str,
        ) -> Option<(Option<Self::Stream>, bool)> {
            let mut s = self.shared.lock().unwrap();
            if !s.recording || s.mic_recovery_token != Some(recovery_token) {
                return None;
            }
            let target_iso = resolve_mic_isolation(
                s.pref,
                Some(candidate),
                RecordingMode::Online,
                s.override_enabled,
            );
            let old = s.active_mic.take();
            Some((old, target_iso))
        }

        fn stop_stream(&mut self, stream: Self::Stream) {
            self.shared
                .lock()
                .unwrap()
                .stopped_streams
                .push(stream.name);
        }

        fn settle_delay(&self) -> std::time::Duration {
            std::time::Duration::ZERO
        }

        fn open_stream(
            &mut self,
            candidate: String,
            isolated: bool,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Self::Stream, String>> + Send>>
        {
            let (delay_ms, fail, next_gen) = {
                let mut s = self.shared.lock().unwrap();
                s.open_attempts += 1;
                let fail = if s.fail_next_opens > 0 {
                    if s.fail_next_opens != usize::MAX {
                        s.fail_next_opens -= 1;
                    }
                    true
                } else {
                    false
                };
                let gen = s.next_gen;
                if !fail {
                    s.next_gen += 1;
                }
                (s.open_delay_ms, fail, gen)
            };
            if let Some(tx) = self.open_entered_tx.take() {
                let _ = tx.send(());
            }
            let failed_tx = if fail {
                self.attempt_failed_tx.take()
            } else {
                None
            };
            Box::pin(async move {
                if delay_ms > 0 {
                    tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
                }
                if fail {
                    if let Some(tx) = failed_tx {
                        let _ = tx.send(());
                    }
                    Err(format!("mock open failure for {candidate}"))
                } else {
                    Ok(FakeStream {
                        name: candidate,
                        generation: next_gen,
                        isolated: Arc::new(AtomicBool::new(isolated)),
                    })
                }
            })
        }

        fn commit_swap(
            &mut self,
            recovery_token: u64,
            candidate: &str,
            stream: Self::Stream,
        ) -> bool {
            let mut s = self.shared.lock().unwrap();
            if !s.recording || s.mic_recovery_token != Some(recovery_token) {
                s.stopped_streams.push(stream.name);
                return false;
            }
            let iso = stream.isolated.load(Ordering::Relaxed);
            let override_enabled = s.override_enabled;
            s.active_mic = Some(stream);
            s.active_mic_name = Some(candidate.to_string());
            s.isolated_summary = iso;
            s.mic_recovery_token = None;
            let expected_active = resolve_mic_isolation(
                s.pref,
                Some(candidate),
                RecordingMode::Online,
                override_enabled,
            );
            s.emitted_isolation.push(MicIsolationState {
                active: iso,
                override_enabled,
                expected_active,
            });
            true
        }

        fn emit_switched(&mut self, device_name: &str) {
            self.shared
                .lock()
                .unwrap()
                .switched_events
                .push(device_name.to_string());
        }

        fn finalize_unavailable(
            &mut self,
            recovery_token: u64,
            previous_name: Option<&str>,
        ) -> bool {
            let mut s = self.shared.lock().unwrap();
            if !s.recording || s.mic_recovery_token != Some(recovery_token) {
                return false;
            }
            let notify =
                s.active_mic.is_some() || s.active_mic_name.is_some() || previous_name.is_some();
            if let Some(dead) = s.active_mic.take() {
                s.stopped_streams.push(dead.name);
            }
            s.active_mic_name = None;
            s.mic_recovery_token = None;
            if notify {
                s.unavailable_events += 1;
            }
            true
        }
    }

    #[tokio::test]
    async fn recovery_never_clobbers_concurrent_manual_swap_or_isolation_toggle() {
        // 1. Recovery sleeps in backoff while a manual swap installs a webcam (isolated=false)
        //    and clears `mic_recovery_token`. Recovery MUST abort as Superseded, preserve the
        //    webcam stream + its per-stream `mic_isolated` flag, and emit 0 `mic-unavailable`.
        let lock = Arc::new(tokio::sync::Mutex::new(()));
        let shared = Arc::new(Mutex::new(SharedRecorderState {
            recording: true,
            next_gen: 2,
            mic_recovery_token: Some(1),
            active_mic: Some(FakeStream {
                name: "Headset (Jabra Evolve 65 SE)".into(),
                generation: 1,
                isolated: Arc::new(AtomicBool::new(true)),
            }),
            active_mic_name: Some("Headset (Jabra Evolve 65 SE)".into()),
            isolated_summary: true,
            override_enabled: None,
            pref: MicIsolationPreference::Auto,
            stopped_streams: Vec::new(),
            switched_events: Vec::new(),
            unavailable_events: 0,
            emitted_isolation: Vec::new(),
            open_delay_ms: 0,
            fail_next_opens: 0,
            open_attempts: 0,
        }));

        let lock_for_recovery = Arc::clone(&lock);
        let shared_for_recovery = Arc::clone(&shared);
        let recovery_task = tokio::spawn(async move {
            let mut host = MockRecoveryHost {
                shared: shared_for_recovery,
                open_entered_tx: None,
                attempt_failed_tx: None,
            };
            run_mic_recovery(
                &lock_for_recovery,
                &mut host,
                1,
                &[40],
                Some("Headset (Jabra Evolve 65 SE)".into()),
                || async { vec!["Headset (Jabra Evolve 65 SE)".to_string()] },
            )
            .await
        });

        // While recovery is sleeping in its 40 ms backoff, perform a manual mic swap under lock.
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        let webcam_flag = Arc::new(AtomicBool::new(false));
        {
            let _guard = lock.lock().await;
            let mut s = shared.lock().unwrap();
            s.install_real_mic("Microphone (Logitech BRIO)", Arc::clone(&webcam_flag));
        }

        let outcome = recovery_task.await.unwrap();
        assert_eq!(outcome, MicRecoveryOutcome::Superseded);
        {
            let s = shared.lock().unwrap();
            assert_eq!(
                s.active_mic.as_ref().map(|m| m.name.as_str()),
                Some("Microphone (Logitech BRIO)"),
                "manual mic must never be replaced by superseded recovery"
            );
            assert!(
                !s.isolated_summary && !webcam_flag.load(Ordering::Relaxed),
                "manual webcam open-room policy must remain intact"
            );
            assert_eq!(s.unavailable_events, 0);
            assert!(s.switched_events.is_empty());
        }

        // 2. Manual live isolation reopen on an installed active mic holds lock -> installs a
        //    reopened stream (clearing recovery token) -> waiting recovery sees token cleared and
        //    aborts as Superseded without touching the reopened stream or isolation policy!
        let lock2 = Arc::new(tokio::sync::Mutex::new(()));
        let headset_flag = Arc::new(AtomicBool::new(true));
        let shared2 = Arc::new(Mutex::new(SharedRecorderState {
            recording: true,
            next_gen: 2,
            mic_recovery_token: Some(5),
            active_mic: Some(FakeStream {
                name: "Headset (Jabra Evolve 65 SE)".into(),
                generation: 1,
                isolated: Arc::clone(&headset_flag),
            }),
            active_mic_name: Some("Headset (Jabra Evolve 65 SE)".into()),
            isolated_summary: true,
            override_enabled: None,
            pref: MicIsolationPreference::Auto,
            stopped_streams: Vec::new(),
            switched_events: Vec::new(),
            unavailable_events: 0,
            emitted_isolation: Vec::new(),
            open_delay_ms: 0,
            fail_next_opens: usize::MAX,
            open_attempts: 0,
        }));

        let manual_guard = lock2.lock().await;
        let lock2_rec = Arc::clone(&lock2);
        let shared2_rec = Arc::clone(&shared2);
        let recovery_waiting = tokio::spawn(async move {
            let mut host = MockRecoveryHost {
                shared: shared2_rec,
                open_entered_tx: None,
                attempt_failed_tx: None,
            };
            run_mic_recovery(
                &lock2_rec,
                &mut host,
                5,
                &[0],
                Some("Headset (Jabra Evolve 65 SE)".into()),
                || async { vec!["Fallback Mic".to_string()] },
            )
            .await
        });
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        // Manual live isolation reopen installs a new stream generation, clearing `mic_recovery_token`.
        let reopened_flag = Arc::new(AtomicBool::new(false));
        {
            let mut s = shared2.lock().unwrap();
            s.override_enabled = Some(false);
            s.install_real_mic("Headset (Jabra Evolve 65 SE)", Arc::clone(&reopened_flag));
        }
        drop(manual_guard);

        let outcome2 = recovery_waiting.await.unwrap();
        assert_eq!(outcome2, MicRecoveryOutcome::Superseded);
        {
            let s = shared2.lock().unwrap();
            assert_eq!(s.mic_recovery_token, None);
            assert_eq!(
                s.active_mic
                    .as_ref()
                    .map(|m| (m.name.as_str(), m.generation)),
                Some(("Headset (Jabra Evolve 65 SE)", 2))
            );
            assert!(!reopened_flag.load(Ordering::Relaxed));
            assert_eq!(s.unavailable_events, 0);
        }

        // 3. Recovery actively holds lock during open_stream -> concurrent manual swap waits
        //    cleanly behind the lock (strict serialization, zero interleaved policy mutation!).
        let lock3 = Arc::new(tokio::sync::Mutex::new(()));
        let shared3 = Arc::new(Mutex::new(SharedRecorderState {
            recording: true,
            next_gen: 1,
            mic_recovery_token: Some(10),
            active_mic: None,
            active_mic_name: None,
            isolated_summary: false,
            override_enabled: None,
            pref: MicIsolationPreference::Auto,
            stopped_streams: Vec::new(),
            switched_events: Vec::new(),
            unavailable_events: 0,
            emitted_isolation: Vec::new(),
            open_delay_ms: 35,
            fail_next_opens: 0,
            open_attempts: 0,
        }));
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let lock3_rec = Arc::clone(&lock3);
        let shared3_rec = Arc::clone(&shared3);
        let active_recovery = tokio::spawn(async move {
            let mut host = MockRecoveryHost {
                shared: shared3_rec,
                open_entered_tx: Some(entered_tx),
                attempt_failed_tx: None,
            };
            run_mic_recovery(&lock3_rec, &mut host, 10, &[0], None, || async {
                vec!["Headset (Jabra Evolve 65 SE)".to_string()]
            })
            .await
        });
        entered_rx.await.unwrap();
        // While recovery holds lock3 inside `open_stream`, a manual swap must wait until recovery
        // commits (clearing token + installing headset) and only then install the webcam.
        let manual_saw_token = {
            let _guard = lock3.lock().await;
            let mut s = shared3.lock().unwrap();
            let seen = s.mic_recovery_token;
            s.install_real_mic(
                "Microphone (Logitech BRIO)",
                Arc::new(AtomicBool::new(false)),
            );
            seen
        };
        let outcome3 = active_recovery.await.unwrap();
        assert_eq!(
            outcome3,
            MicRecoveryOutcome::Recovered("Headset (Jabra Evolve 65 SE)".into())
        );
        assert_eq!(
            manual_saw_token, None,
            "manual swap must wait behind LIFECYCLE_LOCK until in-flight recovery commits"
        );
        assert_eq!(
            shared3
                .lock()
                .unwrap()
                .active_mic
                .as_ref()
                .map(|m| m.name.as_str()),
            Some("Microphone (Logitech BRIO)")
        );

        // 4. Verify per-stream `AudioCapture` isolation policy is decoupled from `RecordingState`
        //    shared isolation atomic (a concurrent shared flip cannot re-classify an existing
        //    stream's chunks).
        let rec_state = RecordingState::new();
        rec_state.set_mic_isolation(true);
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        rec_state.set_audio_sender(tx);
        rec_state.start_recording().unwrap();
        let stream_flag = Arc::new(AtomicBool::new(true));
        let capture = AudioCapture::new_with_isolation(
            Arc::new(AudioDevice::new(
                "Headset (Jabra Evolve 65 SE)".to_string(),
                HardwareDeviceType::Input,
            )),
            Arc::clone(&rec_state),
            48_000,
            1,
            StreamDeviceType::Microphone,
            Arc::clone(&stream_flag),
        );
        // Flip session-wide shared flag to false; existing stream MUST still emit isolated=true!
        rec_state.set_mic_isolation(false);
        capture.process_audio_data(&vec![0.1f32; 480]);
        let emitted = rx.try_recv().unwrap();
        assert_eq!(
            emitted.mic_policy,
            Some(MicChunkPolicy {
                isolated: true,
                is_headset: true,
            })
        );
        eprintln!(
            "[Recovery concurrency] superseded_on_swap={:?} superseded_on_toggle={:?} serialized_token={:?} per_stream_policy={:?}",
            outcome, outcome2, manual_saw_token, emitted.mic_policy
        );
    }

    #[tokio::test]
    async fn preference_save_during_recovery_backoff_never_silences_mic() {
        // Finding 3 (HIGH) regression test:
        // Exact `gpt-6.3-astra` repro:
        //   (a) Recovery removes failing mic and attempt 1 fails -> preference save runs during
        //       backoff with SAME policy (`Auto`) -> attempt 2 SUCCEEDS (NOT `Superseded`!).
        //   (b) Preference save runs during backoff with CHANGED policy (`Auto -> Off` on a
        //       headset, and `Auto -> On` on a webcam) -> attempt 2 SUCCEEDS with the LATEST
        //       saved policy applied to the recovered stream!
        //   (c) All recovery attempts fail after a preference save during backoff -> recovery
        //       finishes as `Exhausted` (NOT `Superseded`!), clears `active_mic_name = None`,
        //       and emits `mic-unavailable` (`unavailable_events == 1`)!
        for &(case_label, candidate, new_pref, expected_iso) in &[
            (
                "same_policy_auto",
                "Headset (Jabra Evolve 65 SE)",
                MicIsolationPreference::Auto,
                true,
            ),
            (
                "changed_policy_off_headset",
                "Headset (Jabra Evolve 65 SE)",
                MicIsolationPreference::Off,
                false,
            ),
            (
                "changed_policy_on_webcam",
                "Microphone (Logitech BRIO)",
                MicIsolationPreference::On,
                true,
            ),
        ] {
            let lock = Arc::new(tokio::sync::Mutex::new(()));
            let shared = Arc::new(Mutex::new(SharedRecorderState {
                recording: true,
                next_gen: 2,
                mic_recovery_token: Some(7),
                active_mic: None, // already taken out when recovery claimed ownership
                active_mic_name: Some("Headset (Jabra Evolve 65 SE)".into()),
                isolated_summary: true,
                override_enabled: None,
                pref: MicIsolationPreference::Auto,
                stopped_streams: Vec::new(),
                switched_events: Vec::new(),
                unavailable_events: 0,
                emitted_isolation: Vec::new(),
                open_delay_ms: 0,
                fail_next_opens: 1, // attempt 1 fails, attempt 2 succeeds
                open_attempts: 0,
            }));

            let (failed_tx, failed_rx) = tokio::sync::oneshot::channel();
            let lock_rec = Arc::clone(&lock);
            let shared_rec = Arc::clone(&shared);
            let cand_str = candidate.to_string();
            let task = tokio::spawn(async move {
                let mut host = MockRecoveryHost {
                    shared: shared_rec,
                    open_entered_tx: None,
                    attempt_failed_tx: Some(failed_tx),
                };
                run_mic_recovery(
                    &lock_rec,
                    &mut host,
                    7,
                    &[0, 35],
                    Some("Headset (Jabra Evolve 65 SE)".into()),
                    move || {
                        let c = cand_str.clone();
                        async move { vec![c] }
                    },
                )
                .await
            });

            // Wait for attempt 1 to fail and enter the 35 ms backoff sleep.
            failed_rx.await.unwrap();
            {
                let _guard = lock.lock().await;
                shared.lock().unwrap().policy_only_preference_save(new_pref);
            }

            let outcome = task.await.unwrap();
            let s = shared.lock().unwrap();
            let installed_iso = s
                .active_mic
                .as_ref()
                .map(|m| m.isolated.load(Ordering::Relaxed));
            eprintln!(
                "[Pref save during recovery {case_label}] outcome={outcome:?} attempts={} \
                 installed={:?} isolated={installed_iso:?} unavailable={}",
                s.open_attempts,
                s.active_mic.as_ref().map(|m| m.name.as_str()),
                s.unavailable_events,
            );
            assert_eq!(
                outcome,
                MicRecoveryOutcome::Recovered(candidate.to_string()),
                "{case_label}: preference save during backoff must NOT supersede recovery!"
            );
            assert_eq!(s.open_attempts, 2);
            assert_eq!(s.active_mic_name.as_deref(), Some(candidate));
            assert_eq!(
                installed_iso,
                Some(expected_iso),
                "{case_label}: recovered mic must use latest saved preference"
            );
            assert_eq!(s.isolated_summary, expected_iso);
            assert_eq!(s.mic_recovery_token, None);
            assert_eq!(s.unavailable_events, 0);
        }

        // Exhaustion case: all attempts fail after preference save during backoff -> MUST clear
        // stale `active_mic_name` and emit `mic-unavailable`!
        let lock_ex = Arc::new(tokio::sync::Mutex::new(()));
        let shared_ex = Arc::new(Mutex::new(SharedRecorderState {
            recording: true,
            next_gen: 2,
            mic_recovery_token: Some(9),
            active_mic: None,
            active_mic_name: Some("Headset (Jabra Evolve 65 SE)".into()),
            isolated_summary: true,
            override_enabled: None,
            pref: MicIsolationPreference::Auto,
            stopped_streams: Vec::new(),
            switched_events: Vec::new(),
            unavailable_events: 0,
            emitted_isolation: Vec::new(),
            open_delay_ms: 0,
            fail_next_opens: usize::MAX,
            open_attempts: 0,
        }));
        let (failed_tx, failed_rx) = tokio::sync::oneshot::channel();
        let lock_ex_rec = Arc::clone(&lock_ex);
        let shared_ex_rec = Arc::clone(&shared_ex);
        let task_ex = tokio::spawn(async move {
            let mut host = MockRecoveryHost {
                shared: shared_ex_rec,
                open_entered_tx: None,
                attempt_failed_tx: Some(failed_tx),
            };
            run_mic_recovery(
                &lock_ex_rec,
                &mut host,
                9,
                &[0, 30],
                Some("Headset (Jabra Evolve 65 SE)".into()),
                || async { vec!["Headset (Jabra Evolve 65 SE)".to_string()] },
            )
            .await
        });
        failed_rx.await.unwrap();
        {
            let _guard = lock_ex.lock().await;
            shared_ex
                .lock()
                .unwrap()
                .policy_only_preference_save(MicIsolationPreference::Off);
        }
        let outcome_ex = task_ex.await.unwrap();
        let s_ex = shared_ex.lock().unwrap();
        eprintln!(
            "[Pref save during recovery exhausted] outcome={outcome_ex:?} active_mic_name={:?} unavailable={}",
            s_ex.active_mic_name, s_ex.unavailable_events
        );
        assert_eq!(outcome_ex, MicRecoveryOutcome::Exhausted);
        assert_eq!(s_ex.active_mic_name, None);
        assert_eq!(s_ex.unavailable_events, 1);
        assert_eq!(s_ex.mic_recovery_token, None);
    }

    #[tokio::test]
    async fn stale_stream_errors_rejected_by_generation_provenance_and_coalescing_preserves_newer_gen(
    ) {
        // Finding 5 (HIGH) regression test:
        // 1. Provenance matching for BOTH stream-bound (`Some(gen)`) and empty-slot (`None`) errors.
        let err_gen1 = StreamErrorEvent::for_stream(1, "BT link dropped");
        let err_gen2 = StreamErrorEvent::for_stream(2, "USB unplugged");
        let err_empty = StreamErrorEvent::empty_slot("rollback failed");

        assert!(stream_error_matches_active(&err_gen1, Some(1)));
        assert!(
            !stream_error_matches_active(&err_gen1, Some(2)),
            "stale gen 1 error must NEVER target healthy replacement gen 2"
        );
        assert!(!stream_error_matches_active(&err_gen1, None));
        assert!(stream_error_matches_active(&err_gen2, Some(2)));
        assert!(stream_error_matches_active(&err_empty, None));
        assert!(
            !stream_error_matches_active(&err_empty, Some(2)),
            "empty-slot recovery trigger must NOT disturb an already-installed stream"
        );

        // 2. Coalescing queue `[Error(gen 1), Error(gen 1), Error(gen 2), Error(gen 1), Error(gen 3)]`:
        //    handling `gen 1` drops ONLY duplicates of `gen 1` and preserves `Error(gen 2)` and
        //    `Error(gen 3)` in FIFO order for subsequent iterations!
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        tx.send(StreamErrorEvent::for_stream(1, "gen1 first"))
            .unwrap();
        tx.send(StreamErrorEvent::for_stream(1, "gen1 dup"))
            .unwrap();
        tx.send(StreamErrorEvent::for_stream(2, "gen2 genuine"))
            .unwrap();
        tx.send(StreamErrorEvent::for_stream(1, "gen1 trailing dup"))
            .unwrap();
        tx.send(StreamErrorEvent::for_stream(3, "gen3 genuine"))
            .unwrap();
        drop(tx);

        let mut queued = VecDeque::new();
        let first = recv_next_stream_error(&mut queued, &mut rx).await.unwrap();
        assert_eq!(first.provenance, ErrorProvenance::StreamGeneration(1));
        coalesce_generation_errors(first.provenance, &mut rx, &mut queued);

        let second = recv_next_stream_error(&mut queued, &mut rx).await.unwrap();
        assert_eq!(second.provenance, ErrorProvenance::StreamGeneration(2));
        assert_eq!(second.message, "gen2 genuine");
        coalesce_generation_errors(second.provenance, &mut rx, &mut queued);

        let third = recv_next_stream_error(&mut queued, &mut rx).await.unwrap();
        assert_eq!(third.provenance, ErrorProvenance::StreamGeneration(3));
        assert_eq!(third.message, "gen3 genuine");
        coalesce_generation_errors(third.provenance, &mut rx, &mut queued);

        assert!(recv_next_stream_error(&mut queued, &mut rx).await.is_none());

        // 3. End-to-end queued-error race (both mic and system semantics):
        //    Old stream `gen 1` emits error while manual switch holds `LIFECYCLE_LOCK` and
        //    installs healthy replacement `gen 2`. Error processor acquires `LIFECYCLE_LOCK`,
        //    rejects stale `gen 1` without touching `gen 2`, and STILL processes a genuine
        //    `gen 2` error queued right behind it!
        let lock = Arc::new(tokio::sync::Mutex::new(()));
        let shared = Arc::new(Mutex::new(SharedRecorderState {
            recording: true,
            next_gen: 2,
            mic_recovery_token: None,
            active_mic: Some(FakeStream {
                name: "Old Mic".into(),
                generation: 1,
                isolated: Arc::new(AtomicBool::new(false)),
            }),
            active_mic_name: Some("Old Mic".into()),
            isolated_summary: false,
            override_enabled: None,
            pref: MicIsolationPreference::Auto,
            stopped_streams: Vec::new(),
            switched_events: Vec::new(),
            unavailable_events: 0,
            emitted_isolation: Vec::new(),
            open_delay_ms: 0,
            fail_next_opens: 0,
            open_attempts: 0,
        }));

        let (err_tx, mut err_rx) = tokio::sync::mpsc::unbounded_channel();
        // Hold lock as manual swap, enqueue stale gen 1 error while lock is held, install gen 2.
        let manual_guard = lock.lock().await;
        err_tx
            .send(StreamErrorEvent::for_stream(1, "stale gen 1 error"))
            .unwrap();
        err_tx
            .send(StreamErrorEvent::for_stream(1, "stale gen 1 dup"))
            .unwrap();
        let gen2 = shared
            .lock()
            .unwrap()
            .install_real_mic("Healthy Gen 2 Mic", Arc::new(AtomicBool::new(false)));
        assert_eq!(gen2, 2);
        drop(manual_guard);

        let mut pending = VecDeque::new();
        let ev1 = recv_next_stream_error(&mut pending, &mut err_rx)
            .await
            .unwrap();
        coalesce_generation_errors(ev1.provenance, &mut err_rx, &mut pending);
        {
            let _guard = lock.lock().await;
            let active_gen = shared
                .lock()
                .unwrap()
                .active_mic
                .as_ref()
                .map(|m| m.generation);
            assert!(
                !stream_error_matches_active(&ev1, active_gen),
                "queued stale gen 1 error must be ignored against healthy gen 2"
            );
        }
        assert_eq!(
            shared
                .lock()
                .unwrap()
                .active_mic
                .as_ref()
                .map(|m| (m.name.as_str(), m.generation)),
            Some(("Healthy Gen 2 Mic", 2))
        );

        // Now queue `[stale gen 1, genuine gen 2]`: stale gen 1 is ignored while gen 2 is preserved
        // and matches `active_gen == Some(2)`!
        err_tx
            .send(StreamErrorEvent::for_stream(1, "late stale gen 1"))
            .unwrap();
        err_tx
            .send(StreamErrorEvent::for_stream(2, "genuine gen 2 error"))
            .unwrap();
        drop(err_tx);

        let late_ev1 = recv_next_stream_error(&mut pending, &mut err_rx)
            .await
            .unwrap();
        coalesce_generation_errors(late_ev1.provenance, &mut err_rx, &mut pending);
        assert!(!stream_error_matches_active(&late_ev1, Some(2)));

        let genuine_ev2 = recv_next_stream_error(&mut pending, &mut err_rx)
            .await
            .expect("coalescing gen 1 must preserve genuine gen 2 error");
        assert!(stream_error_matches_active(&genuine_ev2, Some(2)));
        eprintln!(
            "[Error provenance & coalescing] stale_gen1_rejected=true preserved_gen2={:?} preserved_gen3={:?}",
            second.provenance, third.provenance
        );
    }

    #[tokio::test]
    async fn system_device_switch_rolls_back_on_single_failure_and_recovers_on_double_failure() {
        // Finding 6 (MEDIUM) regression test:
        // 1. Single failure: opening new system source fails after stopping previous stream ->
        //    restores previous source stream, retains `active_source = Some(prev)`, returns `Err`
        //    noting restoration, and triggers 0 background recoveries.
        // 2. Double failure: opening new source AND restoring previous source both fail ->
        //    clears `active_source = None`, enqueues `StreamErrorEvent { stream_generation: None }`
        //    recovery trigger, and returns `Err`.
        // 3. Clearing to `None` clears `active_source = None` with `Ok(())` and 0 triggers.
        #[derive(Default)]
        struct MockSysHost {
            has_stream: bool,
            active_source: Option<String>,
            desired_source: Option<String>,
            stopped: Vec<String>,
            recovery_events: Vec<StreamErrorEvent>,
        }

        impl SystemSwitchHost for MockSysHost {
            type Stream = String;
            type Source = String;

            fn take_system_stream_and_source(
                &mut self,
            ) -> Option<TakenSystemStream<Self::Stream, Self::Source>> {
                let previous_source = self
                    .active_source
                    .clone()
                    .or_else(|| self.desired_source.clone());
                let stream = if self.has_stream {
                    self.has_stream = false;
                    self.active_source.clone()
                } else {
                    None
                };
                Some(TakenSystemStream {
                    stream,
                    previous_source,
                })
            }

            fn stop_system_stream(&mut self, stream: Self::Stream) {
                self.stopped.push(stream);
            }

            fn install_system_stream(
                &mut self,
                _stream: Self::Stream,
                source: Self::Source,
            ) -> bool {
                self.has_stream = true;
                self.active_source = Some(source.clone());
                self.desired_source = Some(source);
                true
            }

            fn clear_system_source(&mut self) {
                self.has_stream = false;
                self.active_source = None;
                self.desired_source = None;
            }

            fn clear_system_source_for_recovery(&mut self, desired_scope: Option<Self::Source>) {
                self.has_stream = false;
                self.active_source = None;
                if desired_scope.is_some() {
                    self.desired_source = desired_scope;
                }
            }

            fn trigger_system_recovery(&mut self, event: StreamErrorEvent) {
                self.recovery_events.push(event);
            }
        }

        // Case 1: Single failure -> rollback restores `app:system`.
        let mut host1 = MockSysHost {
            has_stream: true,
            active_source: Some("app:system".into()),
            desired_source: Some("app:system".into()),
            ..Default::default()
        };
        let err1 =
            run_system_device_switch(&mut host1, Some("Broken HDMI".into()), |src| async move {
                if src == "Broken HDMI" {
                    Err("Failed to switch system audio: WASAPI endpoint busy".into())
                } else {
                    Ok(format!("stream:{src}"))
                }
            })
            .await
            .expect_err("failed system switch must return Err");
        assert!(err1.contains("restored previous system audio source"));
        assert!(host1.has_stream, "previous system stream must be restored");
        assert_eq!(host1.active_source.as_deref(), Some("app:system"));
        assert!(host1.recovery_events.is_empty());

        // Case 2: Double failure -> clears active source while preserving `desired_source` and
        // schedules unique empty-slot recovery!
        let mut host2 = MockSysHost {
            has_stream: true,
            active_source: Some("app:system".into()),
            desired_source: Some("app:system".into()),
            ..Default::default()
        };
        let err2 =
            run_system_device_switch(&mut host2, Some("Broken HDMI".into()), |src| async move {
                Err(format!("open failed for {src}"))
            })
            .await
            .expect_err("double failure must return Err");
        assert!(err2.contains("could not restore previous system audio source"));
        assert!(!host2.has_stream);
        assert_eq!(
            host2.active_source, None,
            "stale active_system_source must be cleared on double failure"
        );
        assert_eq!(
            host2.desired_source.as_deref(),
            Some("app:system"),
            "desired_system_source must be preserved across double failure"
        );
        assert_eq!(host2.recovery_events.len(), 1);
        assert!(
            matches!(
                host2.recovery_events[0].provenance,
                ErrorProvenance::EmptySlotRequest(_)
            ),
            "double failure must trigger empty-slot system recovery"
        );

        // Case 3: Switch to `None` clears both active and desired source cleanly without recovery.
        let mut host3 = MockSysHost {
            has_stream: true,
            active_source: Some("app:system".into()),
            desired_source: Some("app:system".into()),
            ..Default::default()
        };
        run_system_device_switch(&mut host3, None, |_src| async move {
            unreachable!("no stream should open when target is None")
        })
        .await
        .unwrap();
        assert!(!host3.has_stream);
        assert_eq!(host3.active_source, None);
        assert_eq!(host3.desired_source, None);
        assert!(host3.recovery_events.is_empty());

        eprintln!(
            "[System switch rollback] single_fail_restored={:?} double_fail_source={:?} double_fail_desired={:?} double_fail_trigger={:?}",
            host1.active_source, host2.active_source, host2.desired_source, host2.recovery_events[0].provenance
        );
    }

    #[tokio::test]
    async fn chrome_only_recovery_never_widens_after_double_failed_manual_switch() {
        // Finding 1 (HIGH) regression test:
        // 1. `system_recovery_candidates_with` for `ChromeApp` MUST return STRICTLY `[ChromeApp]`
        //    even when `AllSystemAudio` loopback is supported AND a default output device exists.
        let speakers = Arc::new(AudioDevice::new(
            "Speakers (Realtek)".to_string(),
            HardwareDeviceType::Output,
        ));
        let chrome_candidates = system_recovery_candidates_with(
            Some(&SystemSource::ChromeApp),
            true,
            Some(Arc::clone(&speakers)),
        );
        assert_eq!(
            chrome_candidates,
            vec![SystemSource::ChromeApp],
            "Chrome-only recovery candidates MUST NEVER include AllSystemAudio or Endpoint"
        );
        let all_sys_candidates = system_recovery_candidates_with(
            Some(&SystemSource::AllSystemAudio),
            true,
            Some(Arc::clone(&speakers)),
        );
        assert_eq!(
            all_sys_candidates,
            vec![
                SystemSource::AllSystemAudio,
                SystemSource::Endpoint(Arc::clone(&speakers)),
            ]
        );

        // 2. End-to-end: Chrome-only recording -> manual switch to broken HDMI fails AND rollback
        //    to Chrome fails -> active source clears to None while `desired_source` stays ChromeApp
        //    -> background recovery attempts ONLY `ChromeApp` and exhausts with the Chrome-specific
        //    message without ever attempting `AllSystemAudio` or any output endpoint!
        struct SharedSysState {
            live: bool,
            active_stream_gen: Option<u64>,
            active_source: Option<SystemSource>,
            desired_source: Option<SystemSource>,
            next_token: u64,
            recovery_token: Option<u64>,
            attempted_candidates: Vec<SystemSource>,
            exhausted_messages: Vec<String>,
        }

        let shared = Arc::new(Mutex::new(SharedSysState {
            live: true,
            active_stream_gen: Some(1),
            active_source: Some(SystemSource::ChromeApp),
            desired_source: Some(SystemSource::ChromeApp),
            next_token: 1,
            recovery_token: None,
            attempted_candidates: Vec::new(),
            exhausted_messages: Vec::new(),
        }));

        let (err_tx, mut err_rx) = tokio::sync::mpsc::unbounded_channel();

        struct SwitchAdapter {
            shared: Arc<Mutex<SharedSysState>>,
            tx: tokio::sync::mpsc::UnboundedSender<StreamErrorEvent>,
        }

        impl SystemSwitchHost for SwitchAdapter {
            type Stream = u64;
            type Source = SystemSource;

            fn take_system_stream_and_source(
                &mut self,
            ) -> Option<TakenSystemStream<Self::Stream, Self::Source>> {
                let mut s = self.shared.lock().unwrap();
                let prev = s.active_source.clone().or_else(|| s.desired_source.clone());
                let stream = s.active_stream_gen.take();
                Some(TakenSystemStream {
                    stream,
                    previous_source: prev,
                })
            }

            fn stop_system_stream(&mut self, _stream: Self::Stream) {}

            fn install_system_stream(
                &mut self,
                stream: Self::Stream,
                source: Self::Source,
            ) -> bool {
                let mut s = self.shared.lock().unwrap();
                s.active_stream_gen = Some(stream);
                s.active_source = Some(source.clone());
                s.desired_source = Some(source);
                s.recovery_token = None;
                true
            }

            fn clear_system_source(&mut self) {
                let mut s = self.shared.lock().unwrap();
                s.active_stream_gen = None;
                s.active_source = None;
                s.desired_source = None;
                s.recovery_token = None;
            }

            fn clear_system_source_for_recovery(&mut self, desired_scope: Option<Self::Source>) {
                let mut s = self.shared.lock().unwrap();
                s.active_stream_gen = None;
                s.active_source = None;
                if desired_scope.is_some() {
                    s.desired_source = desired_scope;
                }
                s.recovery_token = None;
            }

            fn trigger_system_recovery(&mut self, event: StreamErrorEvent) {
                let _ = self.tx.send(event);
            }
        }

        let broken_hdmi = SystemSource::Endpoint(Arc::new(AudioDevice::new(
            "Broken HDMI".to_string(),
            HardwareDeviceType::Output,
        )));
        let mut switch_host = SwitchAdapter {
            shared: Arc::clone(&shared),
            tx: err_tx.clone(),
        };
        let switch_err =
            run_system_device_switch(&mut switch_host, Some(broken_hdmi), |src| async move {
                Err(format!("cannot open {src:?}"))
            })
            .await
            .expect_err("double-failed switch must return Err");
        assert!(switch_err.contains("could not restore previous system audio source"));
        drop(switch_host);
        drop(err_tx);

        struct RecoveryAdapter {
            shared: Arc<Mutex<SharedSysState>>,
            default_output: Arc<AudioDevice>,
        }

        impl SystemRecoveryHost for RecoveryAdapter {
            type Stream = u64;

            fn is_session_live(&self) -> bool {
                self.shared.lock().unwrap().live
            }

            fn try_claim_recovery(
                &mut self,
                event: &StreamErrorEvent,
            ) -> SystemRecoveryClaim<Self::Stream> {
                let mut s = self.shared.lock().unwrap();
                if !s.live {
                    return SystemRecoveryClaim::SessionEnded;
                }
                if !stream_error_matches_active(event, s.active_stream_gen) {
                    return SystemRecoveryClaim::Ignored;
                }
                let scope = s.active_source.clone().or_else(|| s.desired_source.clone());
                let token = s.next_token;
                s.next_token += 1;
                s.recovery_token = Some(token);
                let old_stream = s.active_stream_gen.take();
                SystemRecoveryClaim::Claimed {
                    token,
                    scope,
                    old_stream,
                }
            }

            fn stop_stream(&mut self, _stream: Self::Stream) {}

            fn is_recovery_valid(&self, recovery_token: u64) -> bool {
                let s = self.shared.lock().unwrap();
                s.live && s.recovery_token == Some(recovery_token)
            }

            fn candidates_for(&self, scope: Option<&SystemSource>) -> Vec<SystemSource> {
                system_recovery_candidates_with(scope, true, Some(Arc::clone(&self.default_output)))
            }

            fn open_stream(
                &mut self,
                candidate: SystemSource,
            ) -> std::pin::Pin<
                Box<dyn std::future::Future<Output = Result<Self::Stream, String>> + Send>,
            > {
                self.shared
                    .lock()
                    .unwrap()
                    .attempted_candidates
                    .push(candidate.clone());
                Box::pin(async move { Err(format!("still unavailable: {candidate:?}")) })
            }

            fn commit_recovery(
                &mut self,
                _recovery_token: u64,
                _candidate: SystemSource,
                _stream: Self::Stream,
            ) -> bool {
                false
            }

            fn finalize_exhausted(
                &mut self,
                recovery_token: u64,
                scope: Option<&SystemSource>,
            ) -> Option<String> {
                let mut s = self.shared.lock().unwrap();
                if !s.live || s.recovery_token != Some(recovery_token) {
                    return None;
                }
                s.recovery_token = None;
                s.active_source = None;
                let msg = system_recovery_exhausted_message(scope).to_string();
                s.exhausted_messages.push(msg.clone());
                Some(msg)
            }
        }

        let lock = tokio::sync::Mutex::new(());
        let (_shutdown_tx, mut shutdown_rx) = tokio::sync::watch::channel(false);
        let mut recovery_host = RecoveryAdapter {
            shared: Arc::clone(&shared),
            default_output: speakers,
        };
        let outcomes = process_system_error_events(
            &lock,
            &mut recovery_host,
            &mut err_rx,
            &mut shutdown_rx,
            &[0, 0],
        )
        .await;

        let s = shared.lock().unwrap();
        let expected_msg =
            "Google Chrome audio stopped and could not reconnect. Your microphone is still recording.";
        eprintln!(
            "[Chrome-only recovery] attempted={:?} outcomes={:?}",
            s.attempted_candidates, outcomes
        );
        assert_eq!(s.attempted_candidates.len(), 2);
        assert!(
            s.attempted_candidates
                .iter()
                .all(|c| matches!(c, SystemSource::ChromeApp)),
            "Chrome-only recovery MUST attempt ONLY ChromeApp, got {:?}",
            s.attempted_candidates
        );
        assert_eq!(
            outcomes,
            vec![SystemRecoveryOutcome::Exhausted(expected_msg.to_string())]
        );
        assert_eq!(s.exhausted_messages, vec![expected_msg.to_string()]);
    }

    #[tokio::test]
    async fn second_failed_system_switch_during_backoff_never_loses_recovery() {
        // Finding 4 (HIGH) regression test: exact `gpt-6.3-astra` probe:
        //   1. First failed manual switch queues `EmptySlotRequest(id_1)`.
        //   2. System recovery processor claims token 1 and enters backoff sleep.
        //   3. During backoff, a second failed manual switch clears token 1 and queues
        //      `EmptySlotRequest(id_2)` (`id_2 != id_1`).
        //   4. First recovery wakes up as `Superseded` and coalesces `EmptySlotRequest(id_1)`.
        //   5. `EmptySlotRequest(id_2)` MUST remain queued, claim token 2, and recover!
        struct State {
            live: bool,
            active_stream_gen: Option<u64>,
            active_source: Option<SystemSource>,
            desired_source: Option<SystemSource>,
            next_gen: u64,
            next_token: u64,
            recovery_token: Option<u64>,
        }

        let lock = Arc::new(tokio::sync::Mutex::new(()));
        let shared = Arc::new(Mutex::new(State {
            live: true,
            active_stream_gen: None,
            active_source: None,
            desired_source: Some(SystemSource::AllSystemAudio),
            next_gen: 2,
            next_token: 1,
            recovery_token: None,
        }));

        let (claimed_tx, claimed_rx) = tokio::sync::oneshot::channel::<u64>();
        let (err_tx, mut err_rx) = tokio::sync::mpsc::unbounded_channel();

        let first_req = StreamErrorEvent::empty_slot("first failed switch");
        let second_req = StreamErrorEvent::empty_slot("second failed switch");
        assert_ne!(
            first_req.provenance, second_req.provenance,
            "distinct empty-slot triggers must have distinct unique request IDs"
        );
        err_tx.send(first_req.clone()).unwrap();

        struct SecondSwitchHost {
            shared: Arc<Mutex<State>>,
            claimed_tx: Option<tokio::sync::oneshot::Sender<u64>>,
        }

        impl SystemRecoveryHost for SecondSwitchHost {
            type Stream = u64;

            fn is_session_live(&self) -> bool {
                self.shared.lock().unwrap().live
            }

            fn try_claim_recovery(
                &mut self,
                event: &StreamErrorEvent,
            ) -> SystemRecoveryClaim<Self::Stream> {
                let mut s = self.shared.lock().unwrap();
                if !s.live {
                    return SystemRecoveryClaim::SessionEnded;
                }
                if !stream_error_matches_active(event, s.active_stream_gen) {
                    return SystemRecoveryClaim::Ignored;
                }
                let scope = s.active_source.clone().or_else(|| s.desired_source.clone());
                let token = s.next_token;
                s.next_token += 1;
                s.recovery_token = Some(token);
                if let Some(tx) = self.claimed_tx.take() {
                    let _ = tx.send(token);
                }
                SystemRecoveryClaim::Claimed {
                    token,
                    scope,
                    old_stream: s.active_stream_gen.take(),
                }
            }

            fn stop_stream(&mut self, _stream: Self::Stream) {}

            fn is_recovery_valid(&self, recovery_token: u64) -> bool {
                let s = self.shared.lock().unwrap();
                s.live && s.recovery_token == Some(recovery_token)
            }

            fn candidates_for(&self, scope: Option<&SystemSource>) -> Vec<SystemSource> {
                system_recovery_candidates_with(scope, true, None)
            }

            fn open_stream(
                &mut self,
                _candidate: SystemSource,
            ) -> std::pin::Pin<
                Box<dyn std::future::Future<Output = Result<Self::Stream, String>> + Send>,
            > {
                let gen = {
                    let mut s = self.shared.lock().unwrap();
                    let g = s.next_gen;
                    s.next_gen += 1;
                    g
                };
                Box::pin(async move { Ok(gen) })
            }

            fn commit_recovery(
                &mut self,
                recovery_token: u64,
                candidate: SystemSource,
                stream: Self::Stream,
            ) -> bool {
                let mut s = self.shared.lock().unwrap();
                if !s.live || s.recovery_token != Some(recovery_token) {
                    return false;
                }
                s.active_stream_gen = Some(stream);
                s.active_source = Some(candidate.clone());
                s.desired_source = Some(candidate);
                s.recovery_token = None;
                true
            }

            fn finalize_exhausted(
                &mut self,
                _recovery_token: u64,
                _scope: Option<&SystemSource>,
            ) -> Option<String> {
                None
            }
        }

        let lock_task = Arc::clone(&lock);
        let shared_task = Arc::clone(&shared);
        let (_shutdown_tx, mut shutdown_rx) = tokio::sync::watch::channel(false);
        let processor = tokio::spawn(async move {
            let mut host = SecondSwitchHost {
                shared: shared_task,
                claimed_tx: Some(claimed_tx),
            };
            process_system_error_events(&lock_task, &mut host, &mut err_rx, &mut shutdown_rx, &[40])
                .await
        });

        // Wait until first recovery claims token 1 and enters its 40 ms backoff sleep.
        let first_token = claimed_rx.await.unwrap();
        assert_eq!(first_token, 1);
        {
            let _guard = lock.lock().await;
            let mut s = shared.lock().unwrap();
            // Second failed manual switch clears token 1 and enqueues second empty-slot request!
            s.recovery_token = None;
            s.active_source = None;
            s.desired_source = Some(SystemSource::AllSystemAudio);
            err_tx.send(second_req.clone()).unwrap();
        }
        drop(err_tx);

        let outcomes = processor.await.unwrap();
        let s = shared.lock().unwrap();
        eprintln!(
            "[Second failed switch] req1={:?} req2={:?} outcomes={:?} active_gen={:?} active_source={:?}",
            first_req.provenance, second_req.provenance, outcomes, s.active_stream_gen, s.active_source
        );
        assert_eq!(
            outcomes,
            vec![
                SystemRecoveryOutcome::Superseded,
                SystemRecoveryOutcome::Recovered(SystemSource::AllSystemAudio),
            ],
            "second failed switch's EmptySlotRequest MUST survive first recovery's coalescing and recover"
        );
        assert_eq!(s.active_source, Some(SystemSource::AllSystemAudio));
        assert!(s.active_stream_gen.is_some());
    }

    #[tokio::test]
    async fn default_change_recovery_survives_policy_only_override_reset_and_never_swallows_live_gen_error(
    ) {
        // Finding 5 (HIGH) regression test: exact `gpt-6.3-astra` probe:
        // Part A: `DefaultChanged` claims recovery while `gen 1` mic stays installed
        // (`has_microphone == true`). During backoff, a policy-only override reset runs (without
        // reopening the stream) -> `mic_recovery_token` MUST remain intact and recovery completes!
        let lock = Arc::new(tokio::sync::Mutex::new(()));
        let gen1_flag = Arc::new(AtomicBool::new(true));
        let shared = Arc::new(Mutex::new(SharedRecorderState {
            recording: true,
            next_gen: 2,
            mic_recovery_token: Some(11),
            active_mic: Some(FakeStream {
                name: "Headset (Jabra Evolve 65 SE)".into(),
                generation: 1,
                isolated: Arc::clone(&gen1_flag),
            }),
            active_mic_name: Some("Headset (Jabra Evolve 65 SE)".into()),
            isolated_summary: true,
            override_enabled: Some(true),
            pref: MicIsolationPreference::Auto,
            stopped_streams: Vec::new(),
            switched_events: Vec::new(),
            unavailable_events: 0,
            emitted_isolation: Vec::new(),
            open_delay_ms: 0,
            fail_next_opens: 0,
            open_attempts: 0,
        }));

        let lock_rec = Arc::clone(&lock);
        let shared_rec = Arc::clone(&shared);
        let task = tokio::spawn(async move {
            let mut host = MockRecoveryHost {
                shared: shared_rec,
                open_entered_tx: None,
                attempt_failed_tx: None,
            };
            run_mic_recovery(
                &lock_rec,
                &mut host,
                11,
                &[40],
                Some("Headset (Jabra Evolve 65 SE)".into()),
                || async { vec!["Microphone (Logitech BRIO)".to_string()] },
            )
            .await
        });

        // During backoff, run a policy-only override reset (NO stream reopen -> MUST NOT clear
        // `mic_recovery_token` even though `active_mic.is_some()`!).
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        {
            let _guard = lock.lock().await;
            let mut s = shared.lock().unwrap();
            s.override_enabled = None;
            s.policy_only_preference_save(MicIsolationPreference::Auto);
            assert_eq!(
                s.mic_recovery_token,
                Some(11),
                "policy-only override reset MUST NOT clear mic_recovery_token"
            );
        }

        let outcome = task.await.unwrap();
        assert_eq!(
            outcome,
            MicRecoveryOutcome::Recovered("Microphone (Logitech BRIO)".into()),
            "DefaultChanged recovery must complete after policy-only override reset"
        );

        // Part B: Even if recovery returns `Superseded` while `gen 1` is STILL actively installed,
        // `should_coalesce_stream_generation_errors` MUST return `false` so a genuine `gen 1`
        // runtime error queued on `error_rx` is NEVER coalesced/swallowed!
        assert!(
            !should_coalesce_stream_generation_errors(1, &MicRecoveryOutcome::Superseded, Some(1)),
            "must NEVER coalesce errors for a generation that is still actively installed"
        );
        assert!(
            should_coalesce_stream_generation_errors(1, &MicRecoveryOutcome::Superseded, Some(2)),
            "coalescing replaced gen 1 is safe once gen 2 is installed"
        );
        assert!(
            should_coalesce_stream_generation_errors(1, &MicRecoveryOutcome::Exhausted, None),
            "coalescing removed gen 1 is safe after exhaustion clears the slot"
        );

        let (err_tx, mut err_rx) = tokio::sync::mpsc::unbounded_channel();
        err_tx
            .send(StreamErrorEvent::for_stream(
                1,
                "genuine hardware disconnect on still-installed gen 1",
            ))
            .unwrap();
        drop(err_tx);

        let mut pending = VecDeque::new();
        let installed_gen = Some(1u64);
        if should_coalesce_stream_generation_errors(
            1,
            &MicRecoveryOutcome::Superseded,
            installed_gen,
        ) {
            coalesce_generation_errors(
                ErrorProvenance::StreamGeneration(1),
                &mut err_rx,
                &mut pending,
            );
        }
        let preserved = recv_next_stream_error(&mut pending, &mut err_rx)
            .await
            .expect("genuine gen 1 error MUST NOT be swallowed while gen 1 remains installed");
        assert!(stream_error_matches_active(&preserved, installed_gen));
        eprintln!(
            "[DefaultChanged + live gen error] policy_reset_outcome={outcome:?} preserved_gen1_error={:?}",
            preserved.provenance
        );
    }

    #[test]
    fn stale_monitor_events_rejected_by_generation_and_follow_default_flag() {
        // Finding 6 (MEDIUM) regression test:
        // Queued `MicEvent::DefaultChanged { from: "Headset", to: "Webcam", monitored_generation: Some(1) }`
        // MUST be rejected when manager has manually pinned `"Headset"` at `gen 2` with
        // `follow_default_mic = false`, AND also rejected when `follow_default_mic = true` with
        // mismatched `gen 2 != Some(1)`!
        let stale_default = MicEvent::DefaultChanged {
            from: "Headset".into(),
            to: "Webcam".into(),
            monitored_generation: Some(1),
        };
        let fresh_default = MicEvent::DefaultChanged {
            from: "Headset".into(),
            to: "Webcam".into(),
            monitored_generation: Some(2),
        };
        let stale_disconnect = MicEvent::Disconnected {
            device_name: "Headset".into(),
            monitored_generation: Some(1),
        };
        let fresh_disconnect = MicEvent::Disconnected {
            device_name: "Headset".into(),
            monitored_generation: Some(2),
        };

        let manually_pinned_gen2 = ActiveMicSnapshot {
            has_microphone: true,
            active_mic_name: Some("Headset"),
            active_mic_generation: Some(2),
            follow_default_mic: false,
        };
        let following_default_gen2 = ActiveMicSnapshot {
            has_microphone: true,
            active_mic_name: Some("Headset"),
            active_mic_generation: Some(2),
            follow_default_mic: true,
        };

        assert!(
            !mic_event_matches_active(&stale_default, manually_pinned_gen2),
            "stale gen 1 DefaultChanged must be rejected against manually pinned gen 2 Headset"
        );
        assert!(
            !mic_event_matches_active(&stale_default, following_default_gen2),
            "stale gen 1 DefaultChanged must be rejected against gen 2 even when follow_default=true"
        );
        assert!(
            !mic_event_matches_active(&fresh_default, manually_pinned_gen2),
            "gen 2 DefaultChanged must be rejected when follow_default=false (manual pin)"
        );
        assert!(
            mic_event_matches_active(&fresh_default, following_default_gen2),
            "matching gen 2 DefaultChanged with follow_default=true must be accepted"
        );
        assert!(
            !mic_event_matches_active(&stale_disconnect, manually_pinned_gen2),
            "stale gen 1 Disconnected must be rejected against gen 2 Headset"
        );
        assert!(
            mic_event_matches_active(&fresh_disconnect, manually_pinned_gen2),
            "matching gen 2 Disconnected must be accepted even when follow_default=false"
        );

        eprintln!(
            "[Monitor event validation] stale_default_pinned=rejected stale_default_following=rejected \
             fresh_default_pinned=rejected fresh_default_following=accepted stale_disconnect=rejected \
             fresh_disconnect=accepted"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn stop_pre_lock_freeze_blocks_capture_and_rejects_inflight_recovery_open() {
        // Finding 3 (HIGH) regression test: exact `gpt-6.3-astra` probe:
        // Hold `LIFECYCLE_LOCK` inside a 3-second recovery stream open, invoke the pre-lock Stop
        // freeze, feed 3.00 s (144,000 samples) of mic audio during the 3-second wait, and assert:
        //   1. 0 post-stop samples admitted (vs 141,600 previously),
        //   2. frozen active duration stays pinned to the exact Stop instant (0.000000 s drift),
        //   3. recovery commit is rejected (`Superseded`) and drops the new stream without installing,
        //   4. Stop completes cleanly once `LIFECYCLE_LOCK` is released!
        let session = RecordingState::new();
        let (audio_tx, mut audio_rx) = tokio::sync::mpsc::unbounded_channel();
        session.start_recording().unwrap();
        session.set_audio_sender(audio_tx);

        let device = Arc::new(AudioDevice::new(
            "Headset (Jabra)".to_string(),
            HardwareDeviceType::Input,
        ));
        let mut capture = AudioCapture::new_with_isolation_and_generation(
            device,
            Arc::clone(&session),
            48_000,
            1,
            StreamDeviceType::Microphone,
            Arc::new(AtomicBool::new(true)),
            1,
        );

        // Pre-stop: feed 1.00 s (100 * 480 = 48,000 samples) of active audio.
        let active_pkt = vec![0.25f32; 480];
        for _ in 0..100 {
            capture.process_mono_mic_packet(&active_pkt);
        }
        let mut pre_stop_samples = 0usize;
        while let Ok(chunk) = audio_rx.try_recv() {
            pre_stop_samples += chunk.data.len();
        }
        assert_eq!(pre_stop_samples, 48_000);

        struct StopRaceHost {
            session: Arc<RecordingState>,
            shared: Arc<Mutex<SharedRecorderState>>,
            open_entered_tx: Option<tokio::sync::oneshot::Sender<()>>,
        }

        impl MicRecoveryHost for StopRaceHost {
            type Stream = FakeStream;

            fn is_valid(&self, recovery_token: u64) -> bool {
                let s = self.shared.lock().unwrap();
                s.recording
                    && self.session.is_recording()
                    && !self.session.is_stopping()
                    && !self.session.is_discarding()
                    && s.mic_recovery_token == Some(recovery_token)
            }

            fn prepare_swap(
                &mut self,
                recovery_token: u64,
                candidate: &str,
            ) -> Option<(Option<Self::Stream>, bool)> {
                let mut s = self.shared.lock().unwrap();
                if !s.recording
                    || !self.session.is_recording()
                    || self.session.is_stopping()
                    || self.session.is_discarding()
                    || s.mic_recovery_token != Some(recovery_token)
                {
                    return None;
                }
                let iso = resolve_mic_isolation(
                    s.pref,
                    Some(candidate),
                    RecordingMode::Online,
                    s.override_enabled,
                );
                Some((s.active_mic.take(), iso))
            }

            fn stop_stream(&mut self, stream: Self::Stream) {
                self.shared
                    .lock()
                    .unwrap()
                    .stopped_streams
                    .push(stream.name);
            }

            fn settle_delay(&self) -> std::time::Duration {
                std::time::Duration::ZERO
            }

            fn open_stream(
                &mut self,
                candidate: String,
                isolated: bool,
            ) -> std::pin::Pin<
                Box<dyn std::future::Future<Output = Result<Self::Stream, String>> + Send>,
            > {
                if let Some(tx) = self.open_entered_tx.take() {
                    let _ = tx.send(());
                }
                Box::pin(async move {
                    tokio::time::sleep(std::time::Duration::from_secs(3)).await;
                    Ok(FakeStream {
                        name: candidate,
                        generation: 2,
                        isolated: Arc::new(AtomicBool::new(isolated)),
                    })
                })
            }

            fn commit_swap(
                &mut self,
                recovery_token: u64,
                _candidate: &str,
                stream: Self::Stream,
            ) -> bool {
                let mut s = self.shared.lock().unwrap();
                if !s.recording
                    || !self.session.is_recording()
                    || self.session.is_stopping()
                    || self.session.is_discarding()
                    || s.mic_recovery_token != Some(recovery_token)
                {
                    s.stopped_streams.push(stream.name);
                    return false;
                }
                s.active_mic = Some(stream);
                s.mic_recovery_token = None;
                true
            }

            fn emit_switched(&mut self, _device_name: &str) {}
            fn finalize_unavailable(
                &mut self,
                _recovery_token: u64,
                _previous_name: Option<&str>,
            ) -> bool {
                false
            }
        }

        let lifecycle_lock = Arc::new(tokio::sync::Mutex::new(()));
        let shared = Arc::new(Mutex::new(SharedRecorderState {
            recording: true,
            next_gen: 2,
            mic_recovery_token: Some(7),
            active_mic: None,
            active_mic_name: Some("Headset (Jabra)".into()),
            isolated_summary: true,
            override_enabled: None,
            pref: MicIsolationPreference::Auto,
            stopped_streams: Vec::new(),
            switched_events: Vec::new(),
            unavailable_events: 0,
            emitted_isolation: Vec::new(),
            open_delay_ms: 3_000,
            fail_next_opens: 0,
            open_attempts: 0,
        }));

        let (open_entered_tx, open_entered_rx) = tokio::sync::oneshot::channel();
        let rec_lock = Arc::clone(&lifecycle_lock);
        let rec_session = Arc::clone(&session);
        let rec_shared = Arc::clone(&shared);
        let recovery_task = tokio::spawn(async move {
            let mut host = StopRaceHost {
                session: rec_session,
                shared: rec_shared,
                open_entered_tx: Some(open_entered_tx),
            };
            run_mic_recovery_attempt(&rec_lock, &mut host, 7, "Replacement USB Mic").await
        });

        // Wait until recovery holds `lifecycle_lock` inside its 3-second `open_stream`.
        open_entered_rx.await.unwrap();
        assert!(
            lifecycle_lock.try_lock().is_err(),
            "recovery must hold lifecycle_lock during slow 3 s open"
        );

        // Invoke pre-lock Stop freeze BEFORE awaiting `lifecycle_lock`.
        let froze = freeze_session_for_stop(&session, PreLockStopAction::Save, || {
            shared.lock().unwrap().mic_recovery_token = None;
        });
        assert!(froze);
        assert!(
            !freeze_session_for_stop(&session, PreLockStopAction::Save, || {}),
            "duplicate Stop freeze must be rejected cleanly"
        );
        let frozen_duration_at_stop = session.get_active_recording_duration().unwrap();
        assert!(session.is_stopping());
        assert!(!session.is_admitting_capture());
        assert_eq!(
            session.active_capture_epoch_flag().load(Ordering::Acquire),
            0
        );

        // Spawn Stop task waiting on `lifecycle_lock`.
        let stop_lock = Arc::clone(&lifecycle_lock);
        let stop_session = Arc::clone(&session);
        let stop_capture = capture.clone();
        let stop_task = tokio::spawn(async move {
            let _guard = stop_lock.lock().await;
            let saved_duration = stop_session.get_active_recording_duration().unwrap();
            stop_capture.flush();
            stop_session.stop_recording();
            saved_duration
        });

        // Prove wall-clock passage does not drift frozen duration AND feed 3.00 s (144,000 samples)
        // of post-stop mic audio across virtual time while recovery holds `lifecycle_lock`.
        std::thread::sleep(std::time::Duration::from_millis(25));
        let post_stop_pkt = vec![0.88f32; 480];
        for _ in 0..300 {
            capture.process_mono_mic_packet(&post_stop_pkt);
            tokio::time::advance(std::time::Duration::from_millis(10)).await;
        }

        let recovery_outcome = recovery_task.await.unwrap();
        let saved_duration = stop_task.await.unwrap();

        let mut post_stop_samples = 0usize;
        while let Ok(chunk) = audio_rx.try_recv() {
            post_stop_samples += chunk.data.len();
        }
        let duration_drift_s = (saved_duration - frozen_duration_at_stop).abs();
        let s = shared.lock().unwrap();
        eprintln!(
            "[Stop pre-lock freeze] pre_stop_samples={pre_stop_samples} post_stop_samples={post_stop_samples} \
             duration_drift_s={duration_drift_s:.6} recovery_outcome={recovery_outcome:?} \
             installed_after_stop={} dropped_streams={:?}",
            s.active_mic.is_some(),
            s.stopped_streams
        );
        assert_eq!(
            post_stop_samples, 0,
            "0 post-stop samples may be admitted while Stop waits behind 3 s recovery"
        );
        assert_eq!(
            duration_drift_s, 0.0,
            "saved active duration must match frozen Stop instant with 0.000000 s drift"
        );
        assert_eq!(recovery_outcome, MicSwapOutcome::Superseded);
        assert!(
            s.active_mic.is_none(),
            "superseded recovery must not install replacement stream after Stop"
        );
        assert_eq!(s.stopped_streams, vec!["Replacement USB Mic".to_string()]);

        // Also verify pre-lock Discard freeze closes capture immediately (0 tail samples flushed).
        let discard_session = RecordingState::new();
        let (d_tx, d_rx) = tokio::sync::mpsc::unbounded_channel();
        discard_session.start_recording().unwrap();
        discard_session.set_audio_sender(d_tx);
        let mut discard_cancelled = false;
        assert!(freeze_session_for_stop(
            &discard_session,
            PreLockStopAction::Discard,
            || {
                discard_cancelled = true;
            }
        ));
        assert!(discard_cancelled);
        assert!(discard_session.is_stopping());
        assert!(discard_session.is_discarding());
        assert!(d_rx.is_closed());
    }

    #[tokio::test]
    async fn recovery_tasks_exit_immediately_on_session_shutdown_even_when_retaining_own_sender() {
        // Finding 5 (LOW) regression test:
        // Spawn `process_system_error_events` retaining a clone of its own `UnboundedSender`,
        // drop all external senders, and call `state.stop_recording()` (plus test mid-backoff
        // `begin_discarding()` and mic recovery backoff `begin_stopping_save()`). Every task MUST
        // resolve immediately (< 100 ms, NOT hanging on `recv().await` or backoff sleep).
        struct SelfRetainingSystemHost {
            session: Arc<RecordingState>,
            _retained_sender: tokio::sync::mpsc::UnboundedSender<StreamErrorEvent>,
            claimed_tx: Option<tokio::sync::oneshot::Sender<()>>,
        }

        impl SystemRecoveryHost for SelfRetainingSystemHost {
            type Stream = u64;

            fn is_session_live(&self) -> bool {
                self.session.is_recording()
                    && !self.session.is_stopping()
                    && !self.session.is_discarding()
            }

            fn try_claim_recovery(
                &mut self,
                _event: &StreamErrorEvent,
            ) -> SystemRecoveryClaim<Self::Stream> {
                if let Some(tx) = self.claimed_tx.take() {
                    let _ = tx.send(());
                }
                SystemRecoveryClaim::Claimed {
                    token: 1,
                    scope: Some(SystemSource::AllSystemAudio),
                    old_stream: None,
                }
            }

            fn stop_stream(&mut self, _stream: Self::Stream) {}
            fn is_recovery_valid(&self, _recovery_token: u64) -> bool {
                self.is_session_live()
            }
            fn candidates_for(&self, _scope: Option<&SystemSource>) -> Vec<SystemSource> {
                vec![SystemSource::AllSystemAudio]
            }
            fn open_stream(
                &mut self,
                _candidate: SystemSource,
            ) -> std::pin::Pin<
                Box<dyn std::future::Future<Output = Result<Self::Stream, String>> + Send>,
            > {
                Box::pin(async { Err("offline".into()) })
            }
            fn commit_recovery(
                &mut self,
                _recovery_token: u64,
                _candidate: SystemSource,
                _stream: Self::Stream,
            ) -> bool {
                false
            }
            fn finalize_exhausted(
                &mut self,
                _recovery_token: u64,
                _scope: Option<&SystemSource>,
            ) -> Option<String> {
                None
            }
        }

        // Part A: `process_system_error_events` idle on `recv().await` holding its own sender clone.
        let state_a = RecordingState::new();
        state_a.start_recording().unwrap();
        let (tx_a, mut rx_a) = tokio::sync::mpsc::unbounded_channel();
        let mut shutdown_a = state_a.subscribe_shutdown();
        let lock_a = Arc::new(tokio::sync::Mutex::new(()));
        let task_a = tokio::spawn({
            let state = Arc::clone(&state_a);
            let retained = tx_a.clone();
            let lock = Arc::clone(&lock_a);
            async move {
                let mut host = SelfRetainingSystemHost {
                    session: state,
                    _retained_sender: retained,
                    claimed_tx: None,
                };
                process_system_error_events(&lock, &mut host, &mut rx_a, &mut shutdown_a, &[1_000])
                    .await
            }
        });
        drop(tx_a);
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        assert!(
            !task_a.is_finished(),
            "task holding its own sender stays pending before shutdown"
        );
        let t0_a = std::time::Instant::now();
        state_a.stop_recording();
        let outcomes_a = tokio::time::timeout(std::time::Duration::from_millis(100), task_a)
            .await
            .expect("system recovery task must resolve within 100 ms on stop_recording()")
            .unwrap();
        let elapsed_a_ms = t0_a.elapsed().as_secs_f64() * 1000.0;
        assert!(outcomes_a.is_empty());

        // Part B: `process_system_error_events` sleeping in 60 s backoff -> `begin_discarding()`.
        let state_b = RecordingState::new();
        state_b.start_recording().unwrap();
        let (tx_b, mut rx_b) = tokio::sync::mpsc::unbounded_channel();
        let mut shutdown_b = state_b.subscribe_shutdown();
        let lock_b = Arc::new(tokio::sync::Mutex::new(()));
        let (claimed_tx, claimed_rx) = tokio::sync::oneshot::channel();
        let task_b = tokio::spawn({
            let state = Arc::clone(&state_b);
            let retained = tx_b.clone();
            let lock = Arc::clone(&lock_b);
            async move {
                let mut host = SelfRetainingSystemHost {
                    session: state,
                    _retained_sender: retained,
                    claimed_tx: Some(claimed_tx),
                };
                process_system_error_events(&lock, &mut host, &mut rx_b, &mut shutdown_b, &[60_000])
                    .await
            }
        });
        tx_b.send(StreamErrorEvent::empty_slot("trigger backoff"))
            .unwrap();
        drop(tx_b);
        claimed_rx.await.unwrap();
        let t0_b = std::time::Instant::now();
        state_b.begin_discarding();
        let outcomes_b = tokio::time::timeout(std::time::Duration::from_millis(100), task_b)
            .await
            .expect("system recovery backoff must resolve within 100 ms on begin_discarding()")
            .unwrap();
        let elapsed_b_ms = t0_b.elapsed().as_secs_f64() * 1000.0;
        assert!(outcomes_b.is_empty());

        // Part C: `run_mic_recovery_with_shutdown` sleeping in 60 s backoff -> `begin_stopping_save()`.
        let state_c = RecordingState::new();
        state_c.start_recording().unwrap();
        let mut shutdown_c = state_c.subscribe_shutdown();
        let lock_c = Arc::new(tokio::sync::Mutex::new(()));
        let shared_c = Arc::new(Mutex::new(SharedRecorderState {
            recording: true,
            next_gen: 1,
            mic_recovery_token: Some(1),
            active_mic: None,
            active_mic_name: None,
            isolated_summary: false,
            override_enabled: None,
            pref: MicIsolationPreference::Auto,
            stopped_streams: Vec::new(),
            switched_events: Vec::new(),
            unavailable_events: 0,
            emitted_isolation: Vec::new(),
            open_delay_ms: 0,
            fail_next_opens: 0,
            open_attempts: 0,
        }));
        let task_c = tokio::spawn({
            let lock = Arc::clone(&lock_c);
            let shared = Arc::clone(&shared_c);
            async move {
                let mut host = MockRecoveryHost {
                    shared,
                    open_entered_tx: None,
                    attempt_failed_tx: None,
                };
                run_mic_recovery_with_shutdown(
                    &lock,
                    &mut host,
                    1,
                    &[60_000],
                    None,
                    Some(&mut shutdown_c),
                    || async { vec!["USB".to_string()] },
                )
                .await
            }
        });
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        let t0_c = std::time::Instant::now();
        state_c.begin_stopping_save();
        let outcome_c = tokio::time::timeout(std::time::Duration::from_millis(100), task_c)
            .await
            .expect("mic recovery backoff must resolve within 100 ms on begin_stopping_save()")
            .unwrap();
        let elapsed_c_ms = t0_c.elapsed().as_secs_f64() * 1000.0;
        assert_eq!(outcome_c, MicRecoveryOutcome::Superseded);

        eprintln!(
            "[Recovery task shutdown] idle_sys_exit_ms={elapsed_a_ms:.2} \
             backoff_sys_exit_ms={elapsed_b_ms:.2} backoff_mic_exit_ms={elapsed_c_ms:.2}"
        );
    }

    #[tokio::test]
    async fn l1_in_flight_mic_discovery_cancels_immediately_on_session_shutdown() {
        // LOW (L1) regression test: exact `gpt-6.3-astra` probe:
        // Block `gather_candidates()` for 3 seconds (Part A: 3 s sleep; Part B: real blocked
        // `DeviceDiscovery::scan_since`) -> trigger session shutdown -> assert recovery exits with
        // `MicRecoveryOutcome::Superseded` in `< 100 ms`, AND verify `DeviceDiscovery`'s freshness
        // protections remain completely intact after cancelling the receiver!
        use super::super::devices::discovery::{advance_discovery_seq, DeviceDiscovery};

        // Part A: 3-second blocked `gather_candidates()` cancelled immediately on shutdown.
        let state_a = RecordingState::new();
        state_a.start_recording().unwrap();
        let mut shutdown_a = state_a.subscribe_shutdown();
        let lock_a = Arc::new(tokio::sync::Mutex::new(()));
        let shared_a = Arc::new(Mutex::new(SharedRecorderState {
            recording: true,
            next_gen: 1,
            mic_recovery_token: Some(1),
            active_mic: None,
            active_mic_name: None,
            isolated_summary: false,
            override_enabled: None,
            pref: MicIsolationPreference::Auto,
            stopped_streams: Vec::new(),
            switched_events: Vec::new(),
            unavailable_events: 0,
            emitted_isolation: Vec::new(),
            open_delay_ms: 0,
            fail_next_opens: 0,
            open_attempts: 0,
        }));
        let (entered_a_tx, entered_a_rx) = tokio::sync::oneshot::channel::<()>();
        let entered_a = Arc::new(Mutex::new(Some(entered_a_tx)));

        let task_a = tokio::spawn({
            let lock = Arc::clone(&lock_a);
            let shared = Arc::clone(&shared_a);
            async move {
                let mut host = MockRecoveryHost {
                    shared,
                    open_entered_tx: None,
                    attempt_failed_tx: None,
                };
                run_mic_recovery_with_shutdown(
                    &lock,
                    &mut host,
                    1,
                    &[0],
                    None,
                    Some(&mut shutdown_a),
                    move || {
                        let entered_a = Arc::clone(&entered_a);
                        async move {
                            if let Some(tx) = entered_a.lock().unwrap().take() {
                                let _ = tx.send(());
                            }
                            tokio::time::sleep(std::time::Duration::from_secs(3)).await;
                            vec!["USB".to_string()]
                        }
                    },
                )
                .await
            }
        });

        entered_a_rx.await.unwrap();
        let t0_a = std::time::Instant::now();
        state_a.begin_stopping_save();
        let outcome_a = tokio::time::timeout(std::time::Duration::from_millis(100), task_a)
            .await
            .expect("blocked gather_candidates() MUST cancel within 100 ms on shutdown")
            .unwrap();
        let elapsed_a_ms = t0_a.elapsed().as_secs_f64() * 1000.0;
        assert_eq!(outcome_a, MicRecoveryOutcome::Superseded);

        // Part B: Real blocked `DeviceDiscovery::scan_since` cancelled on shutdown leaves
        // `DeviceDiscovery` freshness intact for subsequent callers!
        let discovery = Arc::new(DeviceDiscovery::new(std::time::Duration::from_secs(5)));
        let (scan_started_tx, scan_started_rx) = tokio::sync::oneshot::channel::<()>();
        let (scan_release_tx, scan_release_rx) = std::sync::mpsc::channel::<()>();
        let scan_started = Arc::new(Mutex::new(Some(scan_started_tx)));
        let scan_release = Arc::new(Mutex::new(Some(scan_release_rx)));

        let state_b = RecordingState::new();
        state_b.start_recording().unwrap();
        let mut shutdown_b = state_b.subscribe_shutdown();
        let lock_b = Arc::new(tokio::sync::Mutex::new(()));
        let shared_b = Arc::new(Mutex::new(SharedRecorderState {
            recording: true,
            next_gen: 1,
            mic_recovery_token: Some(1),
            active_mic: None,
            active_mic_name: None,
            isolated_summary: false,
            override_enabled: None,
            pref: MicIsolationPreference::Auto,
            stopped_streams: Vec::new(),
            switched_events: Vec::new(),
            unavailable_events: 0,
            emitted_isolation: Vec::new(),
            open_delay_ms: 0,
            fail_next_opens: 0,
            open_attempts: 0,
        }));

        let task_b = tokio::spawn({
            let lock = Arc::clone(&lock_b);
            let shared = Arc::clone(&shared_b);
            let discovery = Arc::clone(&discovery);
            async move {
                let mut host = MockRecoveryHost {
                    shared,
                    open_entered_tx: None,
                    attempt_failed_tx: None,
                };
                run_mic_recovery_with_shutdown(
                    &lock,
                    &mut host,
                    1,
                    &[0],
                    None,
                    Some(&mut shutdown_b),
                    move || {
                        let discovery = Arc::clone(&discovery);
                        let scan_started = Arc::clone(&scan_started);
                        let scan_release = Arc::clone(&scan_release);
                        async move {
                            let devices = discovery
                                .scan_since(0, move || {
                                    if let Some(tx) = scan_started.lock().unwrap().take() {
                                        let _ = tx.send(());
                                    }
                                    if let Some(rx) = scan_release.lock().unwrap().take() {
                                        let _ = rx.recv_timeout(std::time::Duration::from_secs(3));
                                    }
                                    Ok(vec![AudioDevice::new(
                                        "Old Mic".into(),
                                        HardwareDeviceType::Input,
                                    )])
                                })
                                .await
                                .map(|(_, devs)| devs)
                                .unwrap_or_default();
                            devices.into_iter().map(|d| d.name).collect()
                        }
                    },
                )
                .await
            }
        });

        scan_started_rx.await.unwrap();
        let t0_b = std::time::Instant::now();
        state_b.begin_stopping_save();
        let outcome_b = tokio::time::timeout(std::time::Duration::from_millis(100), task_b)
            .await
            .expect("discovery-backed gather_candidates() MUST cancel within 100 ms on shutdown")
            .unwrap();
        let elapsed_b_ms = t0_b.elapsed().as_secs_f64() * 1000.0;
        assert_eq!(outcome_b, MicRecoveryOutcome::Superseded);

        // Freshness check after cancellation: advancing seq requires a fresh scan, NOT returning
        // the cancelled stale scan's `["Old Mic"]` result!
        let min_fresh = advance_discovery_seq();
        let fresh_task = tokio::spawn({
            let discovery = Arc::clone(&discovery);
            async move {
                discovery
                    .scan_since(min_fresh, || {
                        Ok(vec![AudioDevice::new(
                            "Fresh USB".into(),
                            HardwareDeviceType::Input,
                        )])
                    })
                    .await
            }
        });
        scan_release_tx.send(()).unwrap();
        let (fresh_seq, fresh_devs) = fresh_task.await.unwrap().unwrap();
        assert!(fresh_seq >= min_fresh);
        assert_eq!(fresh_devs.len(), 1);
        assert_eq!(fresh_devs[0].name, "Fresh USB");

        eprintln!(
            "[L1 discovery shutdown] blocked_3s_exit_ms={elapsed_a_ms:.2} \
             real_discovery_exit_ms={elapsed_b_ms:.2} post_cancel_fresh_seq={fresh_seq}>={min_fresh}"
        );
        assert!(elapsed_a_ms < 100.0);
        assert!(elapsed_b_ms < 100.0);
    }
}
