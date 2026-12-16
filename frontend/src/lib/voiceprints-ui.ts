import type { VoiceprintSpeakerItem } from "@/types/voice";

const NAMESPACE_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export function isValidVoiceprintNamespace(value: string): boolean {
  return NAMESPACE_PATTERN.test(value.trim());
}

export function parseAliasesInput(raw: string): string[] {
  const seen = new Set<string>();
  const aliases: string[] = [];

  for (const part of raw.split(/[,;\n]+/)) {
    const cleaned = part.trim().replaceAll(/\s+/g, " ");

    if (!cleaned) {
      continue;
    }

    const key = cleaned.toLowerCase();

    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    aliases.push(cleaned);
  }

  return aliases;
}

export function formatAliasesInput(aliases: readonly string[]): string {
  return aliases.join(", ");
}

export function filterVoiceprintSpeakers(
  speakers: readonly VoiceprintSpeakerItem[],
  rawQuery: string
): VoiceprintSpeakerItem[] {
  const trimmed = rawQuery.trim();

  if (!trimmed) {
    return [...speakers];
  }

  const tokens = trimmed
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length > 0);

  if (tokens.length === 0) {
    return [...speakers];
  }

  return speakers.filter((speaker) => {
    const haystack = [
      speaker.display_name,
      ...speaker.aliases,
      speaker.company ?? "",
      speaker.email ?? "",
      speaker.phone ?? "",
      speaker.notes ?? "",
    ]
      .join(" ")
      .toLowerCase();

    return tokens.every((token) => haystack.includes(token));
  });
}

export function isSpeakerRevisionConflictError(message: string): boolean {
  const lower = message.toLowerCase();

  return (
    (message.includes("(409)") || lower.includes("conflict")) &&
    lower.includes("revision") &&
    !lower.includes("already exists") &&
    !lower.includes("merge speakers instead")
  );
}

export function isSpeakerNameConflictError(message: string): boolean {
  const lower = message.toLowerCase();

  if (isSpeakerRevisionConflictError(message)) {
    return false;
  }

  return (
    message.includes("(409)") ||
    lower.includes("already exists") ||
    lower.includes("merge speakers instead")
  );
}

export function findMergeCandidateByName(
  speakers: readonly VoiceprintSpeakerItem[],
  targetName: string,
  excludeSpeakerId: string
): VoiceprintSpeakerItem | null {
  const normalized = targetName.trim().replaceAll(/\s+/g, " ").toLowerCase();

  if (!normalized) {
    return null;
  }

  return (
    speakers.find(
      (speaker) =>
        speaker.id !== null &&
        speaker.id !== excludeSpeakerId &&
        speaker.display_name.trim().toLowerCase() === normalized
    ) ?? null
  );
}

export function formatSpeechDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return "0s";
  }

  if (seconds < 60) {
    return `${Math.round(seconds)}s`;
  }

  const mins = Math.floor(seconds / 60);
  const rem = Math.round(seconds % 60);

  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

export function formatSyncTimestamp(iso: string | null | undefined): string {
  if (!iso) {
    return "Not synced yet";
  }

  const parsed = Date.parse(iso);

  if (!Number.isFinite(parsed)) {
    return iso;
  }

  return new Date(parsed).toLocaleString();
}
