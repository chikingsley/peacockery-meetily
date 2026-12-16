# CLAUDE.md

Peacockery Meetily is an internal meeting and call recorder with a Windows desktop app
(Tauri 2, Rust, Next.js 16 static export), a shared TypeScript package (`packages/shared/`),
and an Expo / React Native mobile companion (`apps/mobile/`). No local models: live transcript,
final transcript and summaries all go through the Peacockery Voice API.

**Read `ARCHITECTURE.md` before changing anything.** It is the contract between the Rust core,
the two crates and the frontend: settings shape, API facts, audio pipeline, database, every Tauri
command and event. Change it in the same edit when the contract changes.

## Layout

- `packages/shared/`: platform-agnostic TypeScript client, realtime `LineBuilder`, curated live/summary model catalog, caption translation planner, and open-set voiceprint policy shared across clients.
- `apps/mobile/`: Expo / React Native mobile companion (Android + iOS) with a native `PcmRecorder` Expo module (48 kHz WAV archival + 16 kHz realtime streaming), SQLite storage, live bilingual captions, and voiceprint matching.
- `crates/peacockery-voice/`: Rust API client (HTTP and realtime WebSocket), curated desktop model catalog, pure logic, replay fixtures.
- `crates/app-loopback/`: Windows process-tree loopback capture (Chrome audio).
- `frontend/src-tauri/`: Windows desktop app (package `peacockery-meetily`, lib `app_lib`): audio capture,
  recording, live sessions, final transcript, SQLite, commands.
- `frontend/src/`: desktop UI.
- `scripts/`: Windows build, CICA install, and local mobile dev seed generation (`sync-mobile-seed.mjs`).

## Commands

```bash
cargo test --workspace
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
cargo xwin clippy --workspace --target x86_64-pc-windows-msvc -- -D warnings   # cargo-xwin is in ~/.cargo/bin
cd frontend && pnpm check                       # lint, format, typecheck, bun test, build
cd packages/shared && bun test && bun x tsc --noEmit
cd apps/mobile && bun run typecheck && bun test
scripts/release-windows.sh                      # runs every gate above, builds, releases
scripts/install-cica.sh
```

## Rules

- Desktop target is Windows-only; the Linux Rust code that remains is the minimum for `cargo test` on GMK. Mobile builds live in `apps/mobile/` and share pure TypeScript logic via `packages/shared/`.
- One engine. Do not add local models, other providers, compatibility paths or migration shims;
  when something is replaced, delete the old code and its tests.
- On desktop, the API key lives only in Windows Credential Manager (never webview, SQLite, logs or command output). On mobile, credentials live in OS SecureStore; gitignored `apps/mobile/src/config/local-seed.generated.ts` is dev-only and excluded by default unless `MEETILY_INCLUDE_DEV_SEED=1` is set on a local non-CI, non-production dev build, or `MEETILY_LOCAL_SIDELOAD_SEED=1` is set on a personal local non-CI sideload build (always stripped when `MEETILY_PRODUCTION_BUILD` or `CI` is truthy).
- Model ids come from the curated lists in `crates/peacockery-voice/src/catalog.rs` (desktop) and `packages/shared/src/voice-api.ts` (mobile/shared). Live diarization is enabled on Scribe v3, Deepgram Nova-3, Voxtral Mini Realtime 3, Cohere Transcribe 2 Nano (`cohere-transcribe-nano`), and Cohere Transcribe 2.0 (`cohere-transcribe`).
- Realtime audio is sent continuously, silence included; never gate it with a VAD.
- Recorded audio from real calls stays out of the repository.
- Zero new loose `.mjs` glue scripts: write tooling and helpers in strict TypeScript, Rust, Python (`uv` + `ty`), or Go.
- Keep `peacockery-meetily` generic and releasable: never add new tenant/company-specific hardcoding (`cica`, `cicahuntek`, `ssh cica`, `trello`, or personal aliases) to product code (`crates/`, `frontend/`, `packages/shared/`, `apps/mobile/`).
- The app's log on CICA: `ssh cica`, then
  `%LOCALAPPDATA%\studio.peacockery.meetily\logs\peacockery-meetily.log`.
- An ssh session on CICA is not the desktop session: Credential Manager and audio devices only
  work from a process started in the logged-on session.

For CICA call queue maintenance on GMK, use the shared supplier-task procedure in `/home/simon/github/cica/workflows/trello.md`. It covers Trello wording, alternate contacts, dated callbacks, attempt evidence and readback.
