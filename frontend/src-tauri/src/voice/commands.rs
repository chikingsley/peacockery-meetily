//! Voice settings commands (ARCHITECTURE.md §8 "Voice settings").

use std::time::Instant;

use peacockery_voice::{curated_final, curated_live, curated_summary, Catalog, ModelOption};
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};

use super::credential::{self, KeyStatus};
use super::service::{describe_error, VoiceService};
use super::settings::{self, VoiceSettings};

#[derive(Debug, Serialize)]
pub struct ConnectionTest {
    pub ok: bool,
    pub environment: Option<String>,
    pub latency_ms: u64,
    pub error: Option<String>,
}

/// Curated model lists. When the catalog cannot be read, every option is
/// `available: false` and `error` says why.
#[derive(Debug, Serialize)]
pub struct ModelLists {
    pub live: Vec<ModelOption>,
    #[serde(rename = "final")]
    pub final_models: Vec<ModelOption>,
    pub summary: Vec<ModelOption>,
    pub error: Option<String>,
}

impl ModelLists {
    fn from_catalog(catalog: &Catalog, error: Option<String>) -> Self {
        Self {
            live: curated_live(catalog),
            final_models: curated_final(catalog),
            summary: curated_summary(catalog),
            error,
        }
    }
}

#[tauri::command]
pub async fn voice_get_settings(voice: State<'_, VoiceService>) -> Result<VoiceSettings, String> {
    Ok(voice.settings())
}

#[tauri::command]
pub async fn voice_save_settings(
    app: AppHandle,
    voice: State<'_, VoiceService>,
    settings: VoiceSettings,
) -> Result<VoiceSettings, String> {
    let saved = settings::save(&app, settings)?;
    voice.set_settings(saved.clone());
    log::info!(
        "Voice settings saved: live {} (enabled {}), final {}, summary {}",
        saved.live_model,
        saved.live_enabled,
        saved.final_model,
        saved.summary_model
    );
    let _ = app.emit("voice-settings-updated", &saved);
    Ok(saved)
}

#[tauri::command]
pub async fn voice_get_key_status() -> Result<KeyStatus, String> {
    let key = credential::read_key().inspect_err(|error| {
        log::warn!("Cannot read Peacockery Voice key status: {}", error);
    })?;
    Ok(KeyStatus::of(key.as_deref()))
}

#[tauri::command]
pub async fn voice_test_connection(
    voice: State<'_, VoiceService>,
) -> Result<ConnectionTest, String> {
    let started = Instant::now();
    let result = match voice.client() {
        Ok(client) => client.health().await.map_err(|e| describe_error(&e)),
        Err(e) => Err(e),
    };
    let latency_ms = started.elapsed().as_millis() as u64;
    Ok(match result {
        Ok(health) => ConnectionTest {
            ok: health.ok,
            environment: health.environment,
            latency_ms,
            error: (!health.ok).then(|| "The server reported it is not healthy".to_string()),
        },
        Err(error) => ConnectionTest {
            ok: false,
            environment: None,
            latency_ms,
            error: Some(error),
        },
    })
}

#[tauri::command]
pub async fn voice_list_models(voice: State<'_, VoiceService>) -> Result<ModelLists, String> {
    Ok(match voice.catalog().await {
        Ok(catalog) => ModelLists::from_catalog(&catalog, None),
        Err(error) => {
            log::warn!("Model catalog unavailable: {}", error);
            ModelLists::from_catalog(&Catalog::default(), Some(error))
        }
    })
}

pub(crate) fn normalize_caption_target_lang(
    target_language: Option<&str>,
) -> Result<&'static str, String> {
    match target_language.map(str::trim).filter(|s| !s.is_empty()) {
        None => Ok("en"),
        Some(lang) if lang.eq_ignore_ascii_case("en") => Ok("en"),
        Some(lang)
            if lang.eq_ignore_ascii_case("zh-tw") || lang.eq_ignore_ascii_case("zh-hant") =>
        {
            Ok("zh-TW")
        }
        Some(other) => Err(format!("Unsupported caption target language: {other}")),
    }
}

async fn cached_caption_translation(
    pool: &sqlx::SqlitePool,
    source_lang: &str,
    target_lang: &str,
    source_text: &str,
) -> Result<Option<String>, String> {
    sqlx::query_scalar(
        "SELECT translated_text FROM caption_translations_v2 WHERE source_lang = ? AND target_lang = ? AND source_text = ?",
    )
    .bind(source_lang)
    .bind(target_lang)
    .bind(source_text)
    .fetch_optional(pool)
    .await
    .map_err(|e| e.to_string())
}

async fn store_caption_translation(
    pool: &sqlx::SqlitePool,
    source_lang: &str,
    target_lang: &str,
    source_text: &str,
    translated_text: &str,
) -> Result<(), String> {
    if translated_text.trim().is_empty() {
        return Ok(());
    }
    sqlx::query(
        "INSERT OR IGNORE INTO caption_translations_v2(source_lang, target_lang, source_text, translated_text) VALUES(?, ?, ?, ?)",
    )
    .bind(source_lang)
    .bind(target_lang)
    .bind(source_text)
    .bind(translated_text)
    .execute(pool)
    .await
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub async fn translate_caption(
    voice: State<'_, VoiceService>,
    state: State<'_, crate::state::AppState>,
    language: String,
    target_language: Option<String>,
    text: String,
) -> Result<String, String> {
    let target_lang = normalize_caption_target_lang(target_language.as_deref())?;
    let pool = state.db_manager.pool();
    if let Some(cached) = cached_caption_translation(pool, &language, target_lang, &text).await? {
        return Ok(cached);
    }
    let translated = voice
        .client()?
        .translate_caption(&language, target_lang, &text)
        .await
        .map_err(|e| describe_error(&e))?;
    store_caption_translation(pool, &language, target_lang, &text, &translated).await?;
    Ok(translated)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failed_catalog_still_lists_curated_models() {
        let lists = ModelLists::from_catalog(&Catalog::default(), Some("offline".into()));
        assert_eq!(lists.live.len(), 4);
        assert_eq!(lists.final_models.len(), 5);
        assert_eq!(lists.summary.len(), 5);
        assert!(lists
            .live
            .iter()
            .chain(&lists.final_models)
            .all(|o| !o.available));
        let json = serde_json::to_value(&lists).unwrap();
        assert!(json.get("final").is_some());
        assert_eq!(json["error"], "offline");
    }

    #[test]
    fn live_catalog_marks_availability() {
        let catalog: Catalog = serde_json::from_str(include_str!(
            "../../../../crates/peacockery-voice/tests/fixtures/models.json"
        ))
        .unwrap();
        let lists = ModelLists::from_catalog(&catalog, None);
        let scribe = lists
            .final_models
            .iter()
            .find(|o| o.id == "elevenlabs-scribe_v3")
            .unwrap();
        assert!(scribe.available && scribe.supports_diarization && scribe.recommended);
    }

    #[test]
    fn normalize_caption_target_lang_maps_aliases_and_rejects_unsupported() {
        assert_eq!(normalize_caption_target_lang(None).unwrap(), "en");
        assert_eq!(normalize_caption_target_lang(Some("")).unwrap(), "en");
        assert_eq!(normalize_caption_target_lang(Some("en")).unwrap(), "en");
        assert_eq!(normalize_caption_target_lang(Some("EN")).unwrap(), "en");
        assert_eq!(
            normalize_caption_target_lang(Some("zh-TW")).unwrap(),
            "zh-TW"
        );
        assert_eq!(
            normalize_caption_target_lang(Some("zh-Hant")).unwrap(),
            "zh-TW"
        );
        assert_eq!(
            normalize_caption_target_lang(Some(" zh-hant ")).unwrap(),
            "zh-TW"
        );
        assert!(normalize_caption_target_lang(Some("zh-CN")).is_err());
        assert!(normalize_caption_target_lang(Some("fr")).is_err());
    }

    #[tokio::test]
    async fn caption_translation_v2_cache_isolates_target_languages() {
        let dir = tempfile::tempdir().unwrap();
        let db = crate::DatabaseManager::open(&dir.path().join("test.sqlite"))
            .await
            .unwrap();
        let pool = db.pool();

        assert_eq!(
            cached_caption_translation(pool, "en", "zh-TW", "Hey Luke")
                .await
                .unwrap(),
            None
        );
        store_caption_translation(pool, "en", "zh-TW", "Hey Luke", "嗨 Luke")
            .await
            .unwrap();
        store_caption_translation(pool, "en", "en", "Hey Luke", "Hey Luke")
            .await
            .unwrap();

        assert_eq!(
            cached_caption_translation(pool, "en", "zh-TW", "Hey Luke")
                .await
                .unwrap()
                .as_deref(),
            Some("嗨 Luke")
        );
        assert_eq!(
            cached_caption_translation(pool, "en", "en", "Hey Luke")
                .await
                .unwrap()
                .as_deref(),
            Some("Hey Luke")
        );

        // Blank translations are not persisted into the cache.
        store_caption_translation(pool, "en", "zh-TW", "Empty check", "   ")
            .await
            .unwrap();
        assert_eq!(
            cached_caption_translation(pool, "en", "zh-TW", "Empty check")
                .await
                .unwrap(),
            None
        );

        db.cleanup().await;
    }
}
