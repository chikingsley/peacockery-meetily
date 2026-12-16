//! Recording preferences (store file `recording_preferences.json`). Audio is always
//! saved; there is no auto-save toggle and no format choice (AAC in `audio.mp4`).

use log::{info, warn};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use tauri::{AppHandle, Manager, Runtime};
use tauri_plugin_store::StoreExt;

use super::mic_processing::MicIsolationPreference;

const STORE_FILE: &str = "recording_preferences.json";
const STORE_KEY: &str = "preferences";
const RECORDINGS_FOLDER_NAME: &str = "Peacockery Meetily";

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq)]
pub struct RecordingPreferences {
    pub save_folder: PathBuf,
    #[serde(default)]
    pub preferred_mic_device: Option<String>,
    #[serde(default)]
    pub preferred_system_device: Option<String>,
    #[serde(default)]
    pub mic_isolation: MicIsolationPreference,
}

/// `<Music>\Peacockery Meetily`, or `<app data>\recordings` when the Music known folder
/// is unavailable. Never Documents (commonly OneDrive-redirected on Windows).
pub fn default_recordings_folder<R: Runtime>(app: &AppHandle<R>) -> PathBuf {
    if let Some(music_dir) = dirs::audio_dir() {
        return music_dir.join(RECORDINGS_FOLDER_NAME);
    }
    match app.path().app_data_dir() {
        Ok(app_data) => app_data.join("recordings"),
        Err(e) => {
            warn!(
                "No Music folder and no app data dir ({}); using the working directory",
                e
            );
            PathBuf::from(RECORDINGS_FOLDER_NAME)
        }
    }
}

fn default_preferences<R: Runtime>(app: &AppHandle<R>) -> RecordingPreferences {
    RecordingPreferences {
        save_folder: default_recordings_folder(app),
        preferred_mic_device: None,
        preferred_system_device: None,
        mic_isolation: MicIsolationPreference::Auto,
    }
}

/// Stored preferences, or defaults when the store is missing or unreadable.
pub fn load_recording_preferences<R: Runtime>(app: &AppHandle<R>) -> RecordingPreferences {
    let stored = match app.store(STORE_FILE) {
        Ok(store) => store.get(STORE_KEY),
        Err(e) => {
            warn!("Failed to open {}: {}", STORE_FILE, e);
            None
        }
    };
    match stored.map(serde_json::from_value::<RecordingPreferences>) {
        Some(Ok(prefs)) => prefs,
        Some(Err(e)) => {
            warn!("Ignoring unreadable recording preferences: {}", e);
            default_preferences(app)
        }
        None => default_preferences(app),
    }
}

/// Let the webview's asset protocol read the recordings folder, wherever the user put it
/// (the static scope in tauri.conf.json only covers the default locations).
pub fn allow_recordings_folder<R: Runtime>(app: &AppHandle<R>) {
    let folder = load_recording_preferences(app).save_folder;
    if let Err(e) = app.asset_protocol_scope().allow_directory(&folder, true) {
        warn!(
            "Failed to allow {} for audio playback: {}",
            folder.display(),
            e
        );
    }
}

/// The folder new meetings are created in (created if missing).
pub fn recordings_folder<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    let folder = load_recording_preferences(app).save_folder;
    std::fs::create_dir_all(&folder).map_err(|e| {
        format!(
            "Failed to create recordings folder {}: {}",
            folder.display(),
            e
        )
    })?;
    Ok(folder)
}

#[tauri::command]
pub async fn get_recording_preferences<R: Runtime>(
    app: AppHandle<R>,
) -> Result<RecordingPreferences, String> {
    Ok(load_recording_preferences(&app))
}

fn persist_recording_preferences<R: Runtime>(
    app: &AppHandle<R>,
    preferences: &RecordingPreferences,
) -> Result<(), String> {
    std::fs::create_dir_all(&preferences.save_folder).map_err(|e| {
        format!(
            "Failed to create recordings folder {}: {}",
            preferences.save_folder.display(),
            e
        )
    })?;
    let store = app
        .store(STORE_FILE)
        .map_err(|e| format!("Failed to open {}: {}", STORE_FILE, e))?;
    let value = serde_json::to_value(preferences).map_err(|e| e.to_string())?;
    store.set(STORE_KEY, value);
    store
        .save()
        .map_err(|e| format!("Failed to save recording preferences: {}", e))?;
    allow_recordings_folder(app);
    info!(
        "Saved recording preferences: save_folder={:?}, mic={:?}, system={:?}, mic_isolation={:?}",
        preferences.save_folder,
        preferences.preferred_mic_device,
        preferences.preferred_system_device,
        preferences.mic_isolation
    );
    Ok(())
}

/// Acquires `lifecycle_lock` ONCE across both preference persistence and live application so
/// concurrent saves can never persist in order `A -> B` and apply live in reverse order `B -> A`.
pub(crate) async fn save_and_apply_preferences_serialized<PersistFn, ApplyFn, ApplyFut>(
    lifecycle_lock: &tokio::sync::Mutex<()>,
    persist: PersistFn,
    apply_live: ApplyFn,
) -> Result<(), String>
where
    PersistFn: FnOnce() -> Result<(), String>,
    ApplyFn: FnOnce(super::recording_commands::LifecycleLockWitness) -> ApplyFut,
    ApplyFut: std::future::Future<Output = Result<(), String>>,
{
    let lifecycle = lifecycle_lock.lock().await;
    let witness = super::recording_commands::LifecycleLockWitness::from_guard(&lifecycle);
    persist()?;
    apply_live(witness).await
}

/// Acquires `lifecycle_lock`, loads the latest committed `RecordingPreferences`, updates ONLY
/// `preferred_mic_device` and `preferred_system_device` (preserving `save_folder`,
/// `mic_isolation`, and any other fields untouched), persists the merged preferences, and returns
/// them.
pub(crate) async fn merge_preferred_audio_devices_serialized<LoadFn, PersistFn>(
    lifecycle_lock: &tokio::sync::Mutex<()>,
    preferred_mic_device: Option<String>,
    preferred_system_device: Option<String>,
    load_latest: LoadFn,
    persist: PersistFn,
) -> Result<RecordingPreferences, String>
where
    LoadFn: FnOnce() -> RecordingPreferences,
    PersistFn: FnOnce(&RecordingPreferences) -> Result<(), String>,
{
    let _lifecycle = lifecycle_lock.lock().await;
    let mut prefs = load_latest();
    prefs.preferred_mic_device = preferred_mic_device;
    prefs.preferred_system_device = preferred_system_device;
    persist(&prefs)?;
    Ok(prefs)
}

/// Acquires `lifecycle_lock` ONCE via [`save_and_apply_preferences_serialized`], loads the latest
/// committed `RecordingPreferences`, merges ONLY `mic_isolation` (preserving
/// `preferred_mic_device`, `preferred_system_device`, and `save_folder` untouched), persists to
/// disk, applies live to any active recording under the same lock, and returns the persisted
/// preferences.
pub(crate) async fn merge_mic_isolation_preference_serialized<
    LoadFn,
    PersistFn,
    ApplyFn,
    ApplyFut,
>(
    lifecycle_lock: &tokio::sync::Mutex<()>,
    mic_isolation: MicIsolationPreference,
    load_latest: LoadFn,
    persist: PersistFn,
    apply_live: ApplyFn,
) -> Result<RecordingPreferences, String>
where
    LoadFn: FnOnce() -> RecordingPreferences,
    PersistFn: FnOnce(&RecordingPreferences) -> Result<(), String>,
    ApplyFn: FnOnce(super::recording_commands::LifecycleLockWitness) -> ApplyFut,
    ApplyFut: std::future::Future<Output = Result<(), String>>,
{
    let mut persisted = None;
    save_and_apply_preferences_serialized(
        lifecycle_lock,
        || {
            let mut prefs = load_latest();
            prefs.mic_isolation = mic_isolation;
            persist(&prefs)?;
            persisted = Some(prefs);
            Ok(())
        },
        apply_live,
    )
    .await?;
    Ok(persisted.expect("persist closure populated merged preferences"))
}

#[tauri::command]
pub async fn set_recording_preferences<R: Runtime>(
    app: AppHandle<R>,
    preferences: RecordingPreferences,
) -> Result<(), String> {
    save_and_apply_preferences_serialized(
        &super::recording_commands::LIFECYCLE_LOCK,
        || persist_recording_preferences(&app, &preferences),
        |witness| {
            super::recording_commands::apply_saved_mic_isolation_preference_locked(
                &app,
                preferences.mic_isolation,
                witness,
            )
        },
    )
    .await
}

#[tauri::command]
pub async fn set_preferred_audio_devices<R: Runtime>(
    app: AppHandle<R>,
    preferred_mic_device: Option<String>,
    preferred_system_device: Option<String>,
) -> Result<RecordingPreferences, String> {
    merge_preferred_audio_devices_serialized(
        &super::recording_commands::LIFECYCLE_LOCK,
        preferred_mic_device,
        preferred_system_device,
        || load_recording_preferences(&app),
        |prefs| persist_recording_preferences(&app, prefs),
    )
    .await
}

#[tauri::command]
pub async fn set_mic_isolation_preference<R: Runtime>(
    app: AppHandle<R>,
    mic_isolation: MicIsolationPreference,
) -> Result<RecordingPreferences, String> {
    merge_mic_isolation_preference_serialized(
        &super::recording_commands::LIFECYCLE_LOCK,
        mic_isolation,
        || load_recording_preferences(&app),
        |prefs| persist_recording_preferences(&app, prefs),
        |witness| {
            super::recording_commands::apply_saved_mic_isolation_preference_locked(
                &app,
                mic_isolation,
                witness,
            )
        },
    )
    .await
}

#[tauri::command]
pub async fn get_default_recordings_folder_path<R: Runtime>(
    app: AppHandle<R>,
) -> Result<String, String> {
    Ok(default_recordings_folder(&app)
        .to_string_lossy()
        .to_string())
}

#[tauri::command]
pub async fn open_recordings_folder<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    let folder = recordings_folder(&app)?;
    crate::utils::open_folder(&folder)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    #[tokio::test]
    async fn concurrent_preference_saves_serialize_persistence_and_live_application_in_exact_order()
    {
        // Finding 7 (MEDIUM) regression test:
        // Two concurrent preference saves `A` (`On`) and `B` (`Off`) compete across a barrier with
        // an asymmetric async live-application delay. Under `save_and_apply_preferences_serialized`,
        // persistence and live application MUST execute strictly serialized in the exact same order
        // (never persisting `A -> B` and applying live `B -> A`) so `persisted == live_applied`!
        let mut total_pairs = 0usize;
        for round in 0..20usize {
            let lock = Arc::new(tokio::sync::Mutex::new(()));
            let barrier = Arc::new(tokio::sync::Barrier::new(2));

            #[derive(Default)]
            struct State {
                persisted: Option<MicIsolationPreference>,
                live_applied: Option<MicIsolationPreference>,
                persist_order: Vec<&'static str>,
                apply_order: Vec<&'static str>,
                timeline: Vec<String>,
            }

            let state = Arc::new(Mutex::new(State::default()));

            let spawn_save =
                |label: &'static str, pref: MicIsolationPreference, apply_delay_ms: u64| {
                    let lock = Arc::clone(&lock);
                    let barrier = Arc::clone(&barrier);
                    let state = Arc::clone(&state);
                    tokio::spawn(async move {
                        barrier.wait().await;
                        save_and_apply_preferences_serialized(
                            &lock,
                            || {
                                let mut s = state.lock().unwrap();
                                s.persisted = Some(pref);
                                s.persist_order.push(label);
                                s.timeline.push(format!("persist:{label}"));
                                Ok(())
                            },
                            |_guard| {
                                let state = Arc::clone(&state);
                                async move {
                                    state
                                        .lock()
                                        .unwrap()
                                        .timeline
                                        .push(format!("apply_start:{label}"));
                                    if apply_delay_ms > 0 {
                                        tokio::time::sleep(std::time::Duration::from_millis(
                                            apply_delay_ms,
                                        ))
                                        .await;
                                    }
                                    let mut s = state.lock().unwrap();
                                    s.live_applied = Some(pref);
                                    s.apply_order.push(label);
                                    s.timeline.push(format!("apply_end:{label}"));
                                    Ok(())
                                }
                            },
                        )
                        .await
                    })
                };

            let t_a = spawn_save("A", MicIsolationPreference::On, 10);
            let t_b = spawn_save("B", MicIsolationPreference::Off, 0);
            t_a.await.unwrap().unwrap();
            t_b.await.unwrap().unwrap();

            let s = state.lock().unwrap();
            assert_eq!(
                s.persist_order, s.apply_order,
                "round {round}: persist order {:?} diverged from apply order {:?} (timeline={:?})",
                s.persist_order, s.apply_order, s.timeline
            );
            assert_eq!(
                s.persisted, s.live_applied,
                "round {round}: final persisted {:?} != final live_applied {:?}",
                s.persisted, s.live_applied
            );
            // Verify strict non-interleaving: first save finishes apply_end BEFORE second persist!
            let first = s.persist_order[0];
            let second = s.persist_order[1];
            assert_eq!(
                s.timeline,
                vec![
                    format!("persist:{first}"),
                    format!("apply_start:{first}"),
                    format!("apply_end:{first}"),
                    format!("persist:{second}"),
                    format!("apply_start:{second}"),
                    format!("apply_end:{second}"),
                ],
                "round {round}: concurrent preference saves interleaved!"
            );
            total_pairs += 1;
        }
        eprintln!(
            "[Preference serialization] verified {total_pairs}/20 concurrent save pairs: 0 reorderings, 100% persisted==live_applied"
        );
    }

    #[tokio::test]
    async fn merge_preferred_audio_devices_preserves_newer_mic_isolation_under_lifecycle_lock() {
        // Finding 6 (MEDIUM) regression test:
        // Persist `mic_isolation: On` under `LIFECYCLE_LOCK` (with an async live-apply step),
        // concurrently run `merge_preferred_audio_devices_serialized` updating mic/system devices ->
        // verify the atomic merge reads the latest committed preferences under `LIFECYCLE_LOCK`,
        // preserves `mic_isolation: On` and `save_folder`, and updates ONLY the device fields!
        let lock = Arc::new(tokio::sync::Mutex::new(()));
        let disk = Arc::new(Mutex::new(RecordingPreferences {
            save_folder: PathBuf::from("/recordings/team"),
            preferred_mic_device: Some("Old Mic (input)".to_string()),
            preferred_system_device: None,
            mic_isolation: MicIsolationPreference::Auto,
        }));

        let (iso_persisted_tx, iso_persisted_rx) = tokio::sync::oneshot::channel::<()>();

        let lock_iso = Arc::clone(&lock);
        let disk_iso = Arc::clone(&disk);
        let iso_task = tokio::spawn(async move {
            save_and_apply_preferences_serialized(
                &lock_iso,
                || {
                    let mut d = disk_iso.lock().unwrap();
                    d.mic_isolation = MicIsolationPreference::On;
                    let _ = iso_persisted_tx.send(());
                    Ok(())
                },
                |_witness| async {
                    tokio::time::sleep(std::time::Duration::from_millis(15)).await;
                    Ok(())
                },
            )
            .await
        });

        // Wait until `mic_isolation: On` is persisted (while `LIFECYCLE_LOCK` is still held by
        // its live-apply step), then invoke device-only merge concurrently.
        iso_persisted_rx.await.unwrap();
        let merged = merge_preferred_audio_devices_serialized(
            &lock,
            Some("Headset (Jabra) (input)".to_string()),
            Some("app:chrome (output)".to_string()),
            || disk.lock().unwrap().clone(),
            |prefs| {
                *disk.lock().unwrap() = prefs.clone();
                Ok(())
            },
        )
        .await
        .expect("device merge must succeed");

        iso_task.await.unwrap().unwrap();
        let final_disk = disk.lock().unwrap().clone();

        eprintln!(
            "[Atomic device merge] mic={:?} system={:?} mic_isolation={:?} save_folder={:?}",
            final_disk.preferred_mic_device,
            final_disk.preferred_system_device,
            final_disk.mic_isolation,
            final_disk.save_folder
        );
        assert_eq!(merged, final_disk);
        assert_eq!(
            final_disk.mic_isolation,
            MicIsolationPreference::On,
            "device-only merge MUST preserve newer mic_isolation: On"
        );
        assert_eq!(
            final_disk.preferred_mic_device.as_deref(),
            Some("Headset (Jabra) (input)")
        );
        assert_eq!(
            final_disk.preferred_system_device.as_deref(),
            Some("app:chrome (output)")
        );
        assert_eq!(final_disk.save_folder, PathBuf::from("/recordings/team"));
    }

    #[tokio::test]
    async fn m2_merge_mic_isolation_preference_preserves_newer_audio_devices_under_lifecycle_lock()
    {
        // MEDIUM (M2) Rust regression test:
        // While a device save commits `USB` + `Chrome` under `LIFECYCLE_LOCK`, a concurrent
        // `merge_mic_isolation_preference_serialized` updating `mic_isolation: On` acquires
        // `LIFECYCLE_LOCK` ONCE, reads the latest committed preferences, merges ONLY
        // `mic_isolation`, preserves `USB` + `Chrome` and `save_folder`, and applies live in order.
        let lock = Arc::new(tokio::sync::Mutex::new(()));
        let disk = Arc::new(Mutex::new(RecordingPreferences {
            save_folder: PathBuf::from("/recordings/team"),
            preferred_mic_device: Some("Old Mic (input)".to_string()),
            preferred_system_device: None,
            mic_isolation: MicIsolationPreference::Auto,
        }));
        let live_applied = Arc::new(Mutex::new(None::<MicIsolationPreference>));

        // Hold `LIFECYCLE_LOCK` while committing `USB` + `Chrome` first, then run
        // `merge_mic_isolation_preference_serialized` concurrently waiting on `LIFECYCLE_LOCK`.
        let (dev_locked_tx, dev_locked_rx) = tokio::sync::oneshot::channel::<()>();
        let (release_dev_tx, release_dev_rx) = tokio::sync::oneshot::channel::<()>();

        let lock_dev = Arc::clone(&lock);
        let disk_dev = Arc::clone(&disk);
        let dev_task = tokio::spawn(async move {
            let _guard = lock_dev.lock().await;
            let _ = dev_locked_tx.send(());
            let _ = release_dev_rx.await;
            let mut prefs = disk_dev.lock().unwrap().clone();
            prefs.preferred_mic_device = Some("USB (input)".to_string());
            prefs.preferred_system_device = Some("app:chrome (output)".to_string());
            *disk_dev.lock().unwrap() = prefs.clone();
            prefs
        });

        dev_locked_rx.await.unwrap();

        let lock_iso = Arc::clone(&lock);
        let disk_iso = Arc::clone(&disk);
        let live_iso = Arc::clone(&live_applied);
        let iso_task = tokio::spawn(async move {
            merge_mic_isolation_preference_serialized(
                &lock_iso,
                MicIsolationPreference::On,
                || disk_iso.lock().unwrap().clone(),
                |prefs| {
                    *disk_iso.lock().unwrap() = prefs.clone();
                    Ok(())
                },
                |_witness| async move {
                    *live_iso.lock().unwrap() = Some(MicIsolationPreference::On);
                    Ok(())
                },
            )
            .await
        });

        // Release device save while isolation save is queued behind `LIFECYCLE_LOCK`.
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        release_dev_tx.send(()).unwrap();

        let _ = dev_task.await.unwrap();
        let persisted = iso_task
            .await
            .unwrap()
            .expect("isolation merge must succeed");
        let final_disk = disk.lock().unwrap().clone();
        let applied = *live_applied.lock().unwrap();

        eprintln!(
            "[M2 Rust atomic isolation merge] mic={:?} system={:?} mic_isolation={:?} \
             save_folder={:?} live_applied={:?}",
            final_disk.preferred_mic_device,
            final_disk.preferred_system_device,
            final_disk.mic_isolation,
            final_disk.save_folder,
            applied
        );
        assert_eq!(persisted, final_disk);
        assert_eq!(
            final_disk.preferred_mic_device.as_deref(),
            Some("USB (input)"),
            "isolation save MUST preserve newer USB mic selection"
        );
        assert_eq!(
            final_disk.preferred_system_device.as_deref(),
            Some("app:chrome (output)"),
            "isolation save MUST preserve newer Chrome system selection"
        );
        assert_eq!(final_disk.mic_isolation, MicIsolationPreference::On);
        assert_eq!(final_disk.save_folder, PathBuf::from("/recordings/team"));
        assert_eq!(applied, Some(MicIsolationPreference::On));
    }
}
