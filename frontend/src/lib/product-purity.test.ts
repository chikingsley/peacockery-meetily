import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");

const FULL_TREE_PRODUCT_ROOTS = [
  "crates",
  "frontend/src",
  "frontend/tests",
  "frontend/src-tauri",
  "packages/shared/src",
  "apps/mobile/src",
  "apps/mobile/app",
];

const DESKTOP_AND_CRATES_ROOTS = [
  "crates",
  "frontend/src",
  "frontend/tests",
  "frontend/src-tauri",
];

const NO_MJS_PRODUCT_ROOTS = [
  "crates",
  "frontend/src",
  "frontend/src-tauri",
  "packages/shared",
  "apps/mobile/src",
  "apps/mobile/app",
];

const STRICT_NO_EM_DASH_FILES = [
  "crates/peacockery-voice/src/voiceprints.rs",
  "frontend/src-tauri/src/outlook_contacts.rs",
  "frontend/src-tauri/src/voiceprints.rs",
  "frontend/src-tauri/src/workspace_sync.rs",
  "frontend/src-tauri/src/publication.rs",
  "frontend/src-tauri/src/briefs.rs",
  "frontend/src-tauri/migrations/20261216000000_cloud_voiceprints.sql",
  "frontend/src-tauri/migrations/20261216010000_voiceprint_namespace_scoping.sql",
  "frontend/src-tauri/migrations/20261216020000_workspace_sync.sql",
  "frontend/src/hooks/useSpeakerDirectory.ts",
  "frontend/src/lib/voiceprints-ui.ts",
  "frontend/src/components/MeetingDetails/SpeakerRenameDialog.tsx",
  "frontend/src/components/settings/VoiceprintsSection.tsx",
  "frontend/src/components/settings/VoiceprintsSection.test.tsx",
  "frontend/src/components/settings/WorkspaceSyncCard.tsx",
  "frontend/src/components/Publication.tsx",
  "frontend/src/components/CallTaskActions.tsx",
  "packages/shared/src/workspace-api.ts",
  "packages/shared/src/workspace-api.test.ts",
  "apps/mobile/src/services/workspace-sync.ts",
  "apps/mobile/src/services/workspace-sync.test.ts",
];

const SKIP_DIRS = new Set([
  "node_modules",
  "target",
  ".next",
  "out",
  "dist",
  "build",
  ".expo",
  "gen",
]);

const SKIP_FILENAMES = new Set([
  "Cargo.lock",
  "pnpm-lock.yaml",
  "package-lock.json",
  "bun.lock",
]);

const SKIP_REL_PATHS = new Set([
  // Local gitignored developer seed (stripped from all CI/production builds).
  "apps/mobile/src/config/local-seed.generated.ts",
  // This guardrail file defines the forbidden pattern tokens.
  "frontend/src/lib/product-purity.test.ts",
]);

const SOURCE_EXTENSIONS = new Set([
  ".rs",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".sql",
  ".ps1",
  ".css",
  ".json",
  ".toml",
  ".md",
]);

const TENANT_AND_PERSONAL_PATTERN = new RegExp(
  [
    ["ci", "ca"].join(""),
    ["cica", "huntek"].join(""),
    ["grass", "inside"].join(""),
    ["trel", "lo"].join(""),
    ["net", "ask"].join(""),
    ["chibu", "zor"].join(""),
    ["ejimo", "for"].join(""),
    ["levitro", "nix"].join(""),
  ].join("|"),
  "i"
);

const DESKTOP_PERSONAL_ALIAS_PATTERN = new RegExp(
  `\\b${["ch", "i"].join("")}\\b`,
  "i"
);

const EM_DASH_PATTERN = /\u2014/;

function walkFiles(dir: string): string[] {
  const found: string[] = [];

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) {
        continue;
      }

      found.push(...walkFiles(path.join(dir, entry.name)));
    } else {
      if (SKIP_FILENAMES.has(entry.name)) {
        continue;
      }

      found.push(path.join(dir, entry.name));
    }
  }

  return found;
}

describe("product purity and tooling guardrails", () => {
  test("entire product codebase, configs, docs, and migrations contain zero hardcoded tenant, portal, or personal strings", () => {
    const violations: string[] = [];
    let scannedCount = 0;

    for (const root of FULL_TREE_PRODUCT_ROOTS) {
      const absRoot = path.join(REPO_ROOT, root);

      for (const fullPath of walkFiles(absRoot)) {
        const relPath = path
          .relative(REPO_ROOT, fullPath)
          .replaceAll("\\", "/");

        if (SKIP_REL_PATHS.has(relPath)) {
          continue;
        }

        const ext = path.extname(relPath).toLowerCase();

        if (!SOURCE_EXTENSIONS.has(ext)) {
          continue;
        }

        scannedCount += 1;
        const content = readFileSync(fullPath, "utf-8");
        const match = TENANT_AND_PERSONAL_PATTERN.exec(content);

        if (match) {
          violations.push(`${relPath} matched "${match[0]}"`);
        }
      }
    }

    expect(scannedCount).toBeGreaterThan(100);
    expect(violations).toEqual([]);
  });

  test("desktop and Rust crate trees contain zero personal alias test fixtures", () => {
    const violations: string[] = [];
    let scannedCount = 0;

    for (const root of DESKTOP_AND_CRATES_ROOTS) {
      const absRoot = path.join(REPO_ROOT, root);

      for (const fullPath of walkFiles(absRoot)) {
        const relPath = path
          .relative(REPO_ROOT, fullPath)
          .replaceAll("\\", "/");

        if (SKIP_REL_PATHS.has(relPath)) {
          continue;
        }

        const ext = path.extname(relPath).toLowerCase();

        if (!SOURCE_EXTENSIONS.has(ext)) {
          continue;
        }

        scannedCount += 1;
        const content = readFileSync(fullPath, "utf-8");
        const match = DESKTOP_PERSONAL_ALIAS_PATTERN.exec(content);

        if (match) {
          violations.push(`${relPath} matched "${match[0]}"`);
        }
      }
    }

    expect(scannedCount).toBeGreaterThan(80);
    expect(violations).toEqual([]);
  });

  test("generic workspace, voiceprint, and contacts modules contain zero em dashes", () => {
    for (const relPath of STRICT_NO_EM_DASH_FILES) {
      const content = readFileSync(path.join(REPO_ROOT, relPath), "utf-8");

      expect(
        EM_DASH_PATTERN.test(content),
        `${relPath} must not contain em dash (U+2014)`
      ).toBe(false);
    }
  });

  test("all product source directories contain zero loose .mjs files", () => {
    const mjsFiles: string[] = [];

    for (const root of NO_MJS_PRODUCT_ROOTS) {
      const absRoot = path.join(REPO_ROOT, root);

      for (const fullPath of walkFiles(absRoot)) {
        if (fullPath.endsWith(".mjs")) {
          mjsFiles.push(
            path.relative(REPO_ROOT, fullPath).replaceAll("\\", "/")
          );
        }
      }
    }

    expect(mjsFiles).toEqual([]);
  });
});
