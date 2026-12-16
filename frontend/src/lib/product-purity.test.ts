import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");

const GENERIC_PRODUCT_FILES = [
  "crates/peacockery-voice/src/voiceprints.rs",
  "frontend/src-tauri/src/outlook_contacts.rs",
  "frontend/src-tauri/src/voiceprints.rs",
  "frontend/src-tauri/migrations/20261216000000_cloud_voiceprints.sql",
  "frontend/src-tauri/migrations/20261216010000_voiceprint_namespace_scoping.sql",
  "frontend/src/hooks/useSpeakerDirectory.ts",
  "frontend/src/lib/voiceprints-ui.ts",
  "frontend/src/components/MeetingDetails/SpeakerRenameDialog.tsx",
  "frontend/src/components/settings/VoiceprintsSection.tsx",
  "frontend/src/components/settings/VoiceprintsSection.test.tsx",
];

const FORBIDDEN_PATTERNS: { label: string; pattern: RegExp }[] = [
  { label: "em dash (U+2014)", pattern: /\u2014/ },
  {
    label: "tenant/company hardcoding",
    pattern: /\b(?:cica|cicahuntek|trello)\b/i,
  },
  {
    label: "personal alias hardcoding",
    pattern: /\b(?:chibuzor|ejimofor|simon)\b/i,
  },
];

function findMjsFiles(dir: string): string[] {
  const found: string[] = [];

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      found.push(...findMjsFiles(full));
    } else if (entry.name.endsWith(".mjs")) {
      found.push(full);
    }
  }

  return found;
}

describe("product purity and tooling guardrails", () => {
  test("new generic product modules contain zero em dashes and zero tenant/personal strings", () => {
    for (const relPath of GENERIC_PRODUCT_FILES) {
      const content = readFileSync(path.join(REPO_ROOT, relPath), "utf-8");

      for (const rule of FORBIDDEN_PATTERNS) {
        expect(
          rule.pattern.test(content),
          `${relPath} must not contain ${rule.label}`
        ).toBe(false);
      }
    }
  });

  test("frontend/src contains zero loose .mjs glue files", () => {
    const srcRoot = path.join(REPO_ROOT, "frontend/src");
    expect(findMjsFiles(srcRoot)).toEqual([]);
  });
});
