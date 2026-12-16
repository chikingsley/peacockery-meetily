/**
 * Tracks live speaker renames (both automatic voiceprint recognition and manual
 * speaker chip renames) so every subsequent ASR turn and live preview for that
 * diarized speaker inherits the canonical person name.
 */
export class SpeakerAliasMap {
  private readonly aliases = new Map<string, string>();

  clear(): void {
    this.aliases.clear();
  }

  resolve(rawSpeaker: string | null): string | null {
    if (!rawSpeaker) return null;
    return this.aliases.get(rawSpeaker) ?? rawSpeaker;
  }

  rename(fromSpeaker: string, toSpeaker: string): string | null {
    const trimmed = toSpeaker.trim();
    if (!trimmed) return null;
    this.aliases.set(fromSpeaker, trimmed);
    for (const [key, value] of this.aliases.entries()) {
      if (value === fromSpeaker) {
        this.aliases.set(key, trimmed);
      }
    }
    return trimmed;
  }
}

export function remapPreviewSpeaker<T extends { speaker: string | null }>(
  preview: T | null,
  renamedMap: ReadonlyMap<string, string>
): T | null {
  if (!preview || !preview.speaker) {
    return preview;
  }
  const next = renamedMap.get(preview.speaker);
  if (!next || next === preview.speaker) {
    return preview;
  }
  return { ...preview, speaker: next };
}
