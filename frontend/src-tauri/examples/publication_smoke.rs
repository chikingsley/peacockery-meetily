//! Explicit live upload of synthetic test audio through the production app pipeline.
//! MEETILY_WORKSPACE_URL=https://... MEETILY_WORKSPACE_TOKEN=... \
//!   cargo run -p peacockery-meetily --example publication_smoke -- <scratch-folder> --allow-public
use app_lib::{
    database::{
        manager::DatabaseManager,
        repositories::meeting::{MeetingsRepository, NewMeeting},
    },
    publication,
    workspace_sync::{
        compute_workspace_scope, normalize_workspace_url, WorkspaceConfig, DEFAULT_WORKSPACE_LABEL,
    },
};
#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let args: Vec<String> = std::env::args().collect();
    if args.len() != 3 || args[2] != "--allow-public" {
        return Err("Provide a scratch folder with synthetic audio.mp4 and --allow-public".into());
    }
    let raw_url = std::env::var("MEETILY_WORKSPACE_URL")
        .map_err(|_| "Set MEETILY_WORKSPACE_URL to target a Workspace Sync server")?;
    let url =
        normalize_workspace_url(&raw_url)?.ok_or("MEETILY_WORKSPACE_URL must not be empty")?;
    let token = std::env::var("MEETILY_WORKSPACE_TOKEN")
        .map_err(|_| "Set MEETILY_WORKSPACE_TOKEN for Workspace Sync auth")?;
    let cfg = WorkspaceConfig {
        scope: compute_workspace_scope(&url, &token),
        url,
        label: DEFAULT_WORKSPACE_LABEL.to_string(),
        token,
    };
    let dir = std::path::Path::new(&args[1]);
    let db = DatabaseManager::open(&dir.join("publication-smoke.sqlite")).await?;
    if MeetingsRepository::get(db.pool(), "publication-smoke")
        .await?
        .is_none()
    {
        MeetingsRepository::create(
            db.pool(),
            &NewMeeting {
                id: "publication-smoke",
                title: "Meetily publishing verification - temporary synthetic audio",
                folder_path: dir.to_str().ok_or("Invalid path")?,
                status: "stopped",
            },
        )
        .await?;
        publication::enqueue(db.pool(), "publication-smoke", &cfg.scope).await?;
    }
    publication::tick_with_config(db.pool(), &cfg).await?;
    let (state, upload_id, error): (String, Option<String>, Option<String>) = sqlx::query_as("SELECT state,upload_id,error FROM meeting_publications WHERE meeting_id='publication-smoke'").fetch_one(db.pool()).await?;
    println!(
        "{}",
        serde_json::json!({"state":state,"upload_id":upload_id,"error":error})
    );
    db.cleanup().await;
    Ok(())
}
