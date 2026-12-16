#!/usr/bin/env node
/**
 * Local development seed generator for Peacockery Meetily Mobile.
 *
 * Reads:
 *  1. GMK's live voiceprints gallery (`http://127.0.0.1:8047/v1/galleries/cica/export`)
 *     using VOICEPRINTS_API_KEY from `~/.config/voiceprints/service.env` (or `~/.config/voiceprints/env`).
 *  2. Local Peacockery Voice lab credential from environment variables
 *     (`MEETILY_MOBILE_API_KEY` / `PEACOCKERY_VOICE_API_KEY`) or Simon's existing
 *     local Meetily invitation record under `~/.local/share/peacockery-meetily/invitations/`.
 *
 * Writes gitignored `apps/mobile/src/config/local-seed.generated.ts`.
 * Never prints API keys, bearer tokens, or raw embeddings to stdout/stderr.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const outPath = path.join(
  repoRoot,
  "apps/mobile/src/config/local-seed.generated.ts"
);

const DEFAULT_BASE_URL =
  process.env.MEETILY_MOBILE_BASE_URL ||
  process.env.PEACOCKERY_VOICE_BASE_URL ||
  "https://voice-lab.peacockery.studio";
const GALLERY_URL =
  process.env.VOICEPRINTS_GALLERY_URL ||
  "http://127.0.0.1:8047/v1/galleries/cica/export";

function isTruthyEnv(value) {
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase();
  return (
    normalized === "1" ||
    normalized === "true" ||
    normalized === "yes" ||
    normalized === "on"
  );
}

function parseEnvValue(text, key) {
  const re = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=\\s*(.+)\\s*$`, "m");
  const match = text.match(re);
  if (!match) return null;
  let val = match[1].trim();
  if (
    (val.startsWith('"') && val.endsWith('"')) ||
    (val.startsWith("'") && val.endsWith("'"))
  ) {
    val = val.slice(1, -1);
  }
  return val.trim() || null;
}

function readVoiceprintsBearerToken() {
  if (process.env.VOICEPRINTS_API_KEY) {
    return process.env.VOICEPRINTS_API_KEY.trim();
  }
  const candidates = [
    path.join(os.homedir(), ".config/voiceprints/service.env"),
    path.join(os.homedir(), ".config/voiceprints/env"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      const text = fs.readFileSync(candidate, "utf8");
      const token = parseEnvValue(text, "VOICEPRINTS_API_KEY");
      if (token) return token;
    }
  }
  return null;
}

function readLocalVoiceCredential() {
  const envKey =
    process.env.MEETILY_MOBILE_API_KEY || process.env.PEACOCKERY_VOICE_API_KEY;
  if (envKey && envKey.trim()) {
    return {
      baseUrl: DEFAULT_BASE_URL,
      apiKey: envKey.trim(),
      recipient: process.env.MEETILY_MOBILE_RECIPIENT || "Local Dev",
      source: "environment",
    };
  }

  // Prefer Chi Ejimofor's personal local Meetily invitation on GMK if available.
  const invDir = path.join(
    os.homedir(),
    ".local/share/peacockery-meetily/invitations"
  );
  if (fs.existsSync(invDir)) {
    const files = fs
      .readdirSync(invDir)
      .filter((f) => f.endsWith(".json"))
      .sort();
    const records = [];
    for (const file of files) {
      try {
        const parsed = JSON.parse(
          fs.readFileSync(path.join(invDir, file), "utf8")
        );
        const activeDevice = [...(parsed.devices ?? [])]
          .reverse()
          .find((d) => !d.revoked_at && typeof d.key === "string" && d.key);
        if (activeDevice) {
          records.push({
            name: parsed.person?.name ?? "Meetily User",
            email: parsed.person?.email ?? "",
            key: activeDevice.key,
          });
        }
      } catch {
        // Skip unreadable entries.
      }
    }

    const preferred =
      records.find((r) => /chi|ejimofor/i.test(`${r.name} ${r.email}`)) ??
      records[0];
    if (preferred) {
      return {
        baseUrl: DEFAULT_BASE_URL,
        apiKey: preferred.key,
        recipient: preferred.name,
        source: "local-invitation",
      };
    }
  }

  return {
    baseUrl: DEFAULT_BASE_URL,
    apiKey: null,
    recipient: null,
    source: "none",
  };
}

async function fetchVoiceprintsGallery() {
  const token = readVoiceprintsBearerToken();
  if (!token) {
    console.warn(
      "[sync-mobile-seed] No VOICEPRINTS_API_KEY found in ~/.config/voiceprints/{service.env,env}; skipping voiceprints."
    );
    return null;
  }

  const res = await fetch(GALLERY_URL, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new Error(`Voiceprints gallery export returned HTTP ${res.status}`);
  }
  const payload = await res.json();
  if (
    !payload ||
    typeof payload.model !== "string" ||
    !Array.isArray(payload.samples)
  ) {
    throw new Error("Invalid voiceprints gallery payload.");
  }

  // Round embeddings to 6 decimal places to keep bundle compact with zero cosine loss.
  const compactSamples = payload.samples.map((s) => ({
    source_id: s.source_id,
    source_kind: s.source_kind ?? "synced",
    speaker_label: s.speaker_label ?? s.speaker_name,
    speaker_name: s.speaker_name,
    speech_seconds: Number((s.speech_seconds ?? 0).toFixed(2)),
    updated_at: s.updated_at ?? null,
    embedding: Array.isArray(s.embedding)
      ? s.embedding.map((v) => Math.round(v * 1e6) / 1e6)
      : [],
  }));

  return {
    namespace: payload.namespace ?? "cica",
    model: payload.model,
    updated_at: payload.updated_at ?? null,
    speaker_count: payload.speaker_count ?? 0,
    sample_count: compactSamples.length,
    samples: compactSamples,
  };
}

async function main() {
  if (
    isTruthyEnv(process.env.MEETILY_PRODUCTION_BUILD) ||
    isTruthyEnv(process.env.CI)
  ) {
    throw new Error(
      "Refusing to generate local dev seed when MEETILY_PRODUCTION_BUILD or CI is enabled."
    );
  }

  const voiceprints = await fetchVoiceprintsGallery();
  const credential = readLocalVoiceCredential();
  const generatedAt = new Date().toISOString();

  const seed = {
    generatedAt,
    baseUrl: credential.baseUrl,
    apiKey: credential.apiKey,
    recipient: credential.recipient,
    voiceprints,
  };

  const content = [
    "// AUTO-GENERATED BY scripts/sync-mobile-seed.mjs - DO NOT COMMIT.",
    'import type { LocalDevSeed } from "./local-seed.stub";',
    "",
    `export const LOCAL_DEV_SEED: LocalDevSeed = ${JSON.stringify(seed)};`,
    "",
  ].join("\n");

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const tmpPath = `${outPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, content, { mode: 0o600 });
  fs.renameSync(tmpPath, outPath);

  console.log(
    JSON.stringify(
      {
        written: path.relative(repoRoot, outPath),
        generatedAt,
        baseUrl: credential.baseUrl,
        credentialConfigured: Boolean(credential.apiKey),
        credentialSource: credential.source,
        recipient: credential.recipient,
        voiceprints: voiceprints
          ? {
              namespace: voiceprints.namespace,
              model: voiceprints.model,
              speaker_count: voiceprints.speaker_count,
              sample_count: voiceprints.sample_count,
              updated_at: voiceprints.updated_at,
            }
          : null,
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error("[sync-mobile-seed] Failed:", err.message);
  process.exitCode = 1;
});
