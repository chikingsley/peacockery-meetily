#!/usr/bin/env bash
# Copy the newest installer to CICA and install it silently (per-user, no admin).
# Run on GMK, where `ssh cica` is configured. Refuses to interrupt an active recording
# unless `--force` is supplied. The app is closed before install; start it again from
# the Start menu.
set -euo pipefail

force=0
if [[ "${1:-}" == "--force" ]]; then
  force=1
  shift
fi

repo="$(cd "$(dirname "$0")/.." && pwd)"
installer="${1:-$(ls -t "$repo"/target/x86_64-pc-windows-msvc/release/bundle/nsis/*-setup.exe | head -1)}"

if (( ! force )); then
  if ! ssh -o BatchMode=yes -o ConnectTimeout=8 cica "node --no-warnings -" <<'EOF'; then
const fs = require("node:fs"), path = require("node:path"), { DatabaseSync } = require("node:sqlite");
const dbPath = path.join(process.env.APPDATA, "studio.peacockery.meetily", "peacockery-meetily.sqlite");
if (!fs.existsSync(dbPath)) process.exit(0);
const db = new DatabaseSync(dbPath, { readOnly: true });
const active = db.prepare("SELECT id, title, created_at FROM meetings WHERE status='recording'").all();
if (active.length) {
  console.error("Refusing to install while Meetily has an active recording:", JSON.stringify(active));
  process.exit(2);
}
EOF
    echo "Aborted install (active recording check failed or recording in progress). Pass --force only if intentional." >&2
    exit 2
  fi
fi

echo "Installing $(basename "$installer")"
scp -q "$installer" cica:peacockery-meetily-setup.exe
ssh cica 'powershell -NoProfile -Command "Get-Process peacockery-meetily -ErrorAction SilentlyContinue | Stop-Process -Force; $p = Start-Process $env:USERPROFILE\peacockery-meetily-setup.exe -ArgumentList /S -Wait -PassThru; if ($p.ExitCode -ne 0) { exit $p.ExitCode }; (Get-Item \"$env:LOCALAPPDATA\Peacockery Meetily\peacockery-meetily.exe\").VersionInfo.ProductVersion"'
