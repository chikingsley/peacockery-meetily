// audio/recording_commands.rs
//
// Tauri commands for recording. Rust owns the whole meeting lifecycle: start creates the
// meeting row (status 'recording') and its folder; stop drains the live transcript, closes
// the audio journal, marks the meeting 'stopped', hands it to the final transcript and
// queues the `audio.mp4` encode in the background (`audio_save`).

use log::{error, info, warn};
use serde::Serialize;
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

/// Recording is live and not being torn down.
fn recording_live() -> bool {
    IS_RECORDING.load(Ordering::SeqCst) && !IS_RECORDING_STOPPING.load(Ordering::SeqCst)
}

fn lock_manager() -> std::sync::MutexGuard<'static, Option<RecordingManager>> {
    RECORDING_MANAGER
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Recording is live AND the global manager is still the session `s` belongs to.
/// Never call while holding `RECORDING_MANAGER` (non-reentrant).
fn session_live(s: &Arc<super::RecordingState>) -> bool {
    recording_live()
        && lock_manager()
            .as_ref()
            .is_some_and(|m| Arc::ptr_eq(m.get_state(), s))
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
    publish_to_cica: bool,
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
        publish_to_cica,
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
    publish_to_cica: bool,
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
    if publish_to_cica {
        if let Err(error) = crate::publication::enqueue(&pool, &meeting_id).await {
            let _ = sqlx::query("DELETE FROM meetings WHERE id=?")
                .bind(&meeting_id)
                .execute(&pool)
                .await;
            remove_folder(&folder);
            return Err(format!("Could not save publishing preference: {error}"));
        }
    }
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
    };
    *lock_manager() = Some(manager);
    IS_RECORDING.store(true, Ordering::SeqCst);
    let _ = app.emit("mic-isolation-changed", &initial_isolation);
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
        spawn_system_recovery_processor(
            app.clone(),
            receiver,
            system_error_sender,
            session,
            system_source,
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
    let _lifecycle = LIFECYCLE_LOCK.lock().await;
    let Some(mut manager) = lock_manager().take() else {
        return Err("No recording in progress".to_string());
    };
    let stopping = StoppingGuard::new();
    info!("Stopping recording");
    let _ = app.emit(
        "recording-stopping",
        serde_json::json!({ "meeting_id": manager.target().meeting_id }),
    );
    crate::tray::set_tray_state(&app, crate::tray::RecordingState::Stopping);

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
    let _lifecycle = LIFECYCLE_LOCK.lock().await;
    let Some(mut manager) = lock_manager().take() else {
        return Err("No recording in progress".to_string());
    };
    let stopping = StoppingGuard::new();
    let target = manager.target().clone();
    let brief_key = RecordingContext::load(&target.folder).and_then(|c| c.brief_key);
    info!("Discarding recording for meeting {}", target.meeting_id);
    let _ = app.emit(
        "recording-stopping",
        serde_json::json!({
            "meeting_id": target.meeting_id,
            "discarding": true,
        }),
    );
    crate::tray::set_tray_state(&app, crate::tray::RecordingState::Stopping);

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
    let _ = app.emit("recording-resumed", serde_json::json!({}));
    crate::tray::update_tray_menu(&app);
    Ok(())
}

#[tauri::command]
pub async fn get_recording_state() -> serde_json::Value {
    let is_recording = is_recording_active();
    let is_stopping = is_recording_stopping();
    match lock_manager().as_ref() {
        Some(manager) => serde_json::json!({
            "is_recording": is_recording,
            "is_stopping": is_stopping,
            "is_paused": manager.is_paused(),
            "is_active": manager.is_active(),
            "meeting_id": manager.target().meeting_id,
            "active_mic_name": manager.active_mic_name(),
            "mic_isolation_active": manager.mic_isolation_active(),
            "mic_isolation_override": manager.mic_isolation_override(),
            "recording_duration": manager.get_recording_duration(),
            "active_duration": manager.get_active_recording_duration(),
            "total_pause_duration": manager.get_total_pause_duration(),
            "current_pause_duration": manager.get_current_pause_duration(),
            "local_progress": manager.recording_progress()
        }),
        // Also the stop tail: the manager is taken while the recording is being finished.
        None => serde_json::json!({
            "is_recording": is_recording,
            "is_stopping": is_stopping,
            "is_paused": false,
            "is_active": false,
            "meeting_id": null,
            "active_mic_name": null,
            "mic_isolation_active": false,
            "mic_isolation_override": null,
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

/// Phased mic swap: lock is never held during stream teardown or async creation.
async fn do_mic_swap<R: Runtime>(
    app: &AppHandle<R>,
    device_name: &str,
    session: &Arc<super::RecordingState>,
    mic_error_sender: &tokio::sync::mpsc::UnboundedSender<String>,
    follow_default_override: Option<bool>,
) -> Result<(), String> {
    let pref = super::recording_preferences::load_recording_preferences(app).mic_isolation;
    let (old_mic, isolation_state) = {
        let mut guard = lock_manager();
        let manager = guard
            .as_mut()
            .ok_or_else(|| "Recording manager not available".to_string())?;
        if !manager.is_recording() {
            return Err("Recording stopped - aborting mic hot-swap".to_string());
        }
        if !Arc::ptr_eq(manager.get_state(), session) {
            return Err("Session changed before hot-swap - aborting".to_string());
        }
        let active = manager.refresh_mic_isolation(pref, Some(device_name));
        let state = MicIsolationState {
            active,
            override_enabled: manager.mic_isolation_override(),
        };
        (manager.take_mic_stream_for_swap(), state)
    };
    let _ = app.emit("mic-isolation-changed", &isolation_state);

    if let Some(s) = old_mic {
        if let Err(e) = s.stop() {
            warn!(
                "[HOT_SWAP] Failed to stop old mic stream (proceeding): {}",
                e
            );
        }
    }

    tokio::time::sleep(tokio::time::Duration::from_millis(50)).await;

    let device_arc =
        std::sync::Arc::new(AudioDevice::new(device_name.to_string(), DeviceType::Input));

    info!(
        "[HOT_SWAP] Creating new mic stream for '{}' (lock released)",
        device_name
    );
    let new_stream = tokio::time::timeout(
        std::time::Duration::from_secs(10),
        super::stream::AudioStream::create_with_error(
            device_arc.clone(),
            session.clone(),
            super::recording_state::DeviceType::Microphone,
            Some(mic_error_sender.clone()),
        ),
    )
    .await
    .map_err(|_| format!("Timed out creating mic stream for '{}'", device_name))?
    .map_err(|e| format!("Failed to create mic stream: {}", e))?;

    {
        let mut guard = lock_manager();
        match guard.as_mut() {
            Some(manager) if Arc::ptr_eq(manager.get_state(), session) => {
                manager.set_mic_stream_after_swap(new_stream, device_arc, follow_default_override);
                info!("[HOT_SWAP] Mic hot-swap to '{}' completed", device_name);
            }
            Some(_) => {
                return Err(
                    "Session changed during hot-swap - discarding stale mic stream".to_string(),
                );
            }
            None => {
                return Err("Recording manager gone during hot-swap".to_string());
            }
        }
    }

    Ok(())
}

async fn recover_mic_automatically<R: Runtime>(
    app: &AppHandle<R>,
    session: &Arc<super::RecordingState>,
    mic_error_sender: &tokio::sync::mpsc::UnboundedSender<String>,
    preferred_name: Option<String>,
    previous_name: Option<String>,
) {
    let waits_ms = [250u64, 500, 1000, 1500];
    let mut last_error = String::new();

    for (idx, wait_ms) in waits_ms.iter().enumerate() {
        tokio::time::sleep(tokio::time::Duration::from_millis(*wait_ms)).await;
        if !session_live(session) {
            return;
        }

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
        if let Some(prev) = &previous_name {
            push_unique(prev.clone());
        }
        if let Ok(inputs) = list_input_devices().await {
            for d in inputs {
                push_unique(d.name);
            }
        }

        for candidate in candidates {
            if !session_live(session) {
                return;
            }
            match do_mic_swap(app, &candidate, session, mic_error_sender, None).await {
                Ok(()) => {
                    info!(
                        "[HOT_SWAP] Microphone automatically recovered on attempt {} using '{}'",
                        idx + 1,
                        candidate
                    );
                    if previous_name.as_deref() != Some(candidate.as_str()) {
                        let _ = app.emit(
                            "mic-device-switched",
                            serde_json::json!({ "device_name": candidate }),
                        );
                    }
                    return;
                }
                Err(err) => {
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

    if session_live(session) {
        let mut notify_unavailable = false;
        if let Some(manager) = lock_manager()
            .as_mut()
            .filter(|m| m.is_recording() && Arc::ptr_eq(m.get_state(), session))
        {
            if let Some(dead_mic) = manager.take_mic_stream_for_swap() {
                drop(dead_mic);
            }
            notify_unavailable = manager.active_mic_name().is_some() || previous_name.is_some();
            manager.clear_mic_in_monitor(None);
        }
        warn!(
            "[HOT_SWAP] No working microphone found right now ({}); continuing system audio while watching for mic return",
            last_error
        );
        if notify_unavailable {
            let _ = app.emit("mic-unavailable", serde_json::json!({}));
        }
    }
}

/// Serial per recording: handles immediate CPAL stream errors (~250 ms) and 2 s device monitor
/// events with zero blocking popups.
fn spawn_device_event_processor<R: Runtime>(
    app: AppHandle<R>,
    mut device_rx: tokio::sync::mpsc::UnboundedReceiver<MicEvent>,
    mut error_rx: tokio::sync::mpsc::UnboundedReceiver<String>,
    mic_error_sender: tokio::sync::mpsc::UnboundedSender<String>,
    session: Arc<super::RecordingState>,
) {
    tokio::spawn(async move {
        loop {
            tokio::select! {
                maybe_err = error_rx.recv() => {
                    let Some(reason) = maybe_err else {
                        break;
                    };
                    while error_rx.try_recv().is_ok() {}
                    if !session_live(&session) {
                        break;
                    }
                    let current_mic = lock_manager()
                        .as_ref()
                        .filter(|m| m.is_recording() && Arc::ptr_eq(m.get_state(), &session))
                        .and_then(|m| m.active_mic_name());
                    warn!(
                        "[HOT_SWAP] Immediate mic stream error ({}); recovering automatically",
                        reason
                    );
                    recover_mic_automatically(
                        &app,
                        &session,
                        &mic_error_sender,
                        None,
                        current_mic,
                    )
                    .await;
                    while error_rx.try_recv().is_ok() {}
                    while device_rx.try_recv().is_ok() {}
                }
                maybe_ev = device_rx.recv() => {
                    let Some(ev) = maybe_ev else {
                        break;
                    };
                    while device_rx.try_recv().is_ok() {}
                    if !session_live(&session) {
                        break;
                    }
                    match ev {
                        MicEvent::Disconnected { device_name } => {
                            let still_same = lock_manager()
                                .as_ref()
                                .filter(|m| Arc::ptr_eq(m.get_state(), &session))
                                .and_then(|m| m.active_mic_name())
                                .as_deref()
                                == Some(device_name.as_str());
                            if still_same {
                                recover_mic_automatically(
                                    &app,
                                    &session,
                                    &mic_error_sender,
                                    None,
                                    Some(device_name),
                                )
                                .await;
                            }
                        }
                        MicEvent::DefaultChanged { from, to } => {
                            let still_same = lock_manager()
                                .as_ref()
                                .filter(|m| Arc::ptr_eq(m.get_state(), &session))
                                .and_then(|m| m.active_mic_name())
                                .as_deref()
                                == Some(from.as_str());
                            if still_same {
                                recover_mic_automatically(
                                    &app,
                                    &session,
                                    &mic_error_sender,
                                    Some(to),
                                    Some(from),
                                )
                                .await;
                            }
                        }
                        MicEvent::Available { device_name } => {
                            let no_mic = lock_manager()
                                .as_ref()
                                .filter(|m| Arc::ptr_eq(m.get_state(), &session))
                                .is_some_and(|m| m.active_mic_name().is_none());
                            if no_mic {
                                recover_mic_automatically(
                                    &app,
                                    &session,
                                    &mic_error_sender,
                                    Some(device_name),
                                    None,
                                )
                                .await;
                            }
                        }
                    }
                    while error_rx.try_recv().is_ok() {}
                }
            }
        }
    });
}

/// Reconnects system audio capture after runtime endpoint/Bluetooth/app-loopback errors.
fn spawn_system_recovery_processor<R: Runtime>(
    app: AppHandle<R>,
    mut receiver: tokio::sync::mpsc::UnboundedReceiver<String>,
    system_error_sender: tokio::sync::mpsc::UnboundedSender<String>,
    session: Arc<super::RecordingState>,
    initial_source: Option<SystemSource>,
) {
    tokio::spawn(async move {
        let mut preferred = initial_source;
        while let Some(reason) = receiver.recv().await {
            while receiver.try_recv().is_ok() {}
            if !session_live(&session) {
                break;
            }
            warn!("Attempting system audio recovery after error: {}", reason);

            let old_sys = {
                let mut guard = lock_manager();
                guard
                    .as_mut()
                    .filter(|m| m.is_recording() && Arc::ptr_eq(m.get_state(), &session))
                    .and_then(|m| m.take_system_stream_for_swap())
            };
            if let Some(stream) = old_sys {
                if let Err(e) = stream.stop() {
                    warn!("Failed to stop old system stream during recovery: {}", e);
                }
            }

            let mut recovered = false;
            for attempt in 1..=5u64 {
                let wait_ms = if attempt == 1 { 600 } else { 1000 };
                tokio::time::sleep(std::time::Duration::from_millis(wait_ms)).await;
                if !session_live(&session) {
                    return;
                }

                let mut candidates = Vec::new();
                if let Some(src) = preferred.clone() {
                    candidates.push(src);
                }
                if app_loopback::is_supported()
                    && !matches!(preferred, Some(SystemSource::AllSystemAudio))
                {
                    candidates.push(SystemSource::AllSystemAudio);
                }
                if let Ok(device) = default_output_device() {
                    candidates.push(SystemSource::Endpoint(Arc::new(device)));
                }

                for candidate in candidates {
                    match tokio::time::timeout(
                        std::time::Duration::from_secs(10),
                        SystemStream::open(
                            &candidate,
                            session.clone(),
                            Some(system_error_sender.clone()),
                        ),
                    )
                    .await
                    {
                        Ok(Ok(stream)) => {
                            let mut guard = lock_manager();
                            if let Some(manager) = guard.as_mut().filter(|m| {
                                m.is_recording() && Arc::ptr_eq(m.get_state(), &session)
                            }) {
                                manager.set_system_stream_after_swap(stream);
                                info!("Recovered system audio on attempt {}", attempt);
                                while receiver.try_recv().is_ok() {}
                                preferred = Some(candidate);
                                recovered = true;
                                break;
                            }
                            drop(guard);
                            let _ = stream.stop();
                            return;
                        }
                        Ok(Err(e)) => warn!(
                            "System recovery attempt {} failed for {:?}: {}",
                            attempt, candidate, e
                        ),
                        Err(_) => warn!(
                            "System recovery attempt {} timed out for {:?}",
                            attempt, candidate
                        ),
                    }
                }
                if recovered {
                    break;
                }
            }

            if !recovered && session_live(&session) {
                error!("System audio recovery failed after 5 attempts");
                let _ = app.emit(
                    "recording-error",
                    serde_json::json!({
                        "message": "Computer audio stopped and could not reconnect. Your microphone is still recording."
                    }),
                );
            }
        }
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
        let Some(manager) = guard.as_ref().filter(|m| m.is_recording()) else {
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
    let (old_mic, isolation_state) = {
        let mut guard = lock_manager();
        match guard.as_mut() {
            Some(manager) if Arc::ptr_eq(manager.get_state(), &session) => {
                let active = manager
                    .refresh_mic_isolation(pref, mic_target.as_deref().map(|d| d.name.as_str()));
                let state = MicIsolationState {
                    active,
                    override_enabled: manager.mic_isolation_override(),
                };
                (manager.take_mic_stream_for_swap(), state)
            }
            _ => return Ok(()),
        }
    };
    let _ = app.emit("mic-isolation-changed", &isolation_state);
    if let Some(stream) = old_mic {
        if let Err(e) = stream.stop() {
            warn!("[LIVE_SWAP] Failed to stop previous mic stream: {}", e);
        }
    }
    if let Some(device) = mic_target {
        let new_mic = tokio::time::timeout(
            std::time::Duration::from_secs(10),
            super::stream::AudioStream::create_with_error(
                device.clone(),
                session.clone(),
                super::recording_state::DeviceType::Microphone,
                Some(mic_error_sender),
            ),
        )
        .await
        .map_err(|_| format!("Timed out opening microphone '{}'", device.name))?
        .map_err(|e| format!("Failed to open microphone '{}': {}", device.name, e))?;
        let mut guard = lock_manager();
        if let Some(manager) = guard
            .as_mut()
            .filter(|m| m.is_recording() && Arc::ptr_eq(m.get_state(), &session))
        {
            manager.set_mic_stream_after_swap(new_mic, device, Some(follow_default_mic));
        } else {
            drop(guard);
            let _ = new_mic.stop();
            return Ok(());
        }
    } else if let Some(manager) = lock_manager()
        .as_mut()
        .filter(|m| m.is_recording() && Arc::ptr_eq(m.get_state(), &session))
    {
        manager.clear_mic_in_monitor(Some(follow_default_mic));
    }

    let sys_target = resolve_system_or_default(system_device_name.as_deref())?;
    let old_sys = {
        let mut guard = lock_manager();
        match guard.as_mut() {
            Some(manager) if Arc::ptr_eq(manager.get_state(), &session) => {
                manager.take_system_stream_for_swap()
            }
            _ => return Ok(()),
        }
    };
    if let Some(stream) = old_sys {
        if let Err(e) = stream.stop() {
            warn!("[LIVE_SWAP] Failed to stop previous system stream: {}", e);
        }
    }
    if let Some(source) = sys_target {
        let new_sys = tokio::time::timeout(
            std::time::Duration::from_secs(10),
            SystemStream::open(&source, session.clone(), Some(system_error_sender)),
        )
        .await
        .map_err(|_| "Timed out switching system audio".to_string())?
        .map_err(|e| format!("Failed to switch system audio: {}", e))?;
        let mut guard = lock_manager();
        if let Some(manager) = guard
            .as_mut()
            .filter(|m| m.is_recording() && Arc::ptr_eq(m.get_state(), &session))
        {
            manager.set_system_stream_after_swap(new_sys);
        } else {
            drop(guard);
            let _ = new_sys.stop();
            return Ok(());
        }
    }

    info!(
        "[LIVE_SWAP] Switched active recording devices (mic={:?}, system={:?})",
        mic_device_name, system_device_name
    );
    Ok(())
}

/// Toggle or reset voice isolation live for the active recording session.
///
/// Updates the lock-free DSP processor immediately (<10 ms) and, on Windows, re-opens the
/// WASAPI mic stream with the matching `AudioCategory_Communications` / `AudioCategory_Other`
/// category so Windows 11 Voice Clarity tracks the toggle as well.
#[tauri::command]
pub async fn set_recording_mic_isolation(
    app: AppHandle,
    override_enabled: Option<bool>,
) -> Result<MicIsolationState, String> {
    let _lifecycle = LIFECYCLE_LOCK.lock().await;
    let pref = super::recording_preferences::load_recording_preferences(&app).mic_isolation;
    let update = {
        let mut guard = lock_manager();
        let Some(manager) = guard.as_mut().filter(|m| m.is_recording()) else {
            return Ok(MicIsolationState {
                active: false,
                override_enabled: None,
            });
        };
        let prev = manager.mic_isolation_active();
        let active = manager.set_mic_isolation_override(override_enabled, pref);
        let state = MicIsolationState {
            active,
            override_enabled: manager.mic_isolation_override(),
        };
        (
            state,
            prev != active,
            manager.active_mic_name(),
            manager.get_state().clone(),
            manager.mic_error_sender(),
        )
    };
    let (state, changed, active_mic, session, mic_error_sender) = update;
    let _ = app.emit("mic-isolation-changed", &state);
    info!(
        "Live microphone voice isolation updated: active={} override={:?}",
        state.active, state.override_enabled
    );

    #[cfg(windows)]
    if changed {
        if let Some(mic_name) = active_mic {
            if let Err(err) = do_mic_swap(&app, &mic_name, &session, &mic_error_sender, None).await
            {
                warn!(
                    "[MIC_ISOLATION] Could not refresh WASAPI stream category on '{}' ({}); DSP gate stays active={}",
                    mic_name, err, state.active
                );
            }
        }
    }
    #[cfg(not(windows))]
    let _ = (changed, active_mic, session, mic_error_sender);

    Ok(state)
}

/// Applies an updated saved `mic_isolation` preference immediately to any active recording
/// that does not have a per-recording manual override.
pub(crate) async fn apply_saved_mic_isolation_preference<R: Runtime>(
    app: &AppHandle<R>,
    preference: MicIsolationPreference,
) {
    let _lifecycle = LIFECYCLE_LOCK.lock().await;
    let update = {
        let guard = lock_manager();
        let Some(manager) = guard.as_ref().filter(|m| m.is_recording()) else {
            return;
        };
        if manager.mic_isolation_override().is_some() {
            return;
        }
        let prev = manager.mic_isolation_active();
        let mic_name = manager.active_mic_name();
        let active = manager.refresh_mic_isolation(preference, mic_name.as_deref());
        (
            MicIsolationState {
                active,
                override_enabled: None,
            },
            prev != active,
            mic_name,
            manager.get_state().clone(),
            manager.mic_error_sender(),
        )
    };
    let (state, changed, active_mic, session, mic_error_sender) = update;
    let _ = app.emit("mic-isolation-changed", &state);

    #[cfg(windows)]
    if changed {
        if let Some(mic_name) = active_mic {
            if let Err(err) = do_mic_swap(app, &mic_name, &session, &mic_error_sender, None).await {
                warn!(
                    "[MIC_ISOLATION] Could not refresh WASAPI stream category after preference change ({}); DSP stays active={}",
                    err, state.active
                );
            }
        }
    }
    #[cfg(not(windows))]
    let _ = (changed, active_mic, session, mic_error_sender);
}
