/** Recording-relative time as [MM:SS], or [H:MM:SS] past one hour; [--:--] when unknown. */
export function formatRecordingTime(
  seconds: number | null | undefined
): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) {
    return "[--:--]";
  }

  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = m.toString().padStart(2, "0");
  const ss = s.toString().padStart(2, "0");

  return h > 0 ? `[${h}:${mm}:${ss}]` : `[${mm}:${ss}]`;
}

/** Recording clock display without brackets: `MM:SS` or `H:MM:SS`. */
export function formatClockDuration(
  seconds: number | null | undefined
): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) {
    return "00:00";
  }

  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = m.toString().padStart(2, "0");
  const ss = s.toString().padStart(2, "0");

  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** Human-readable compact duration for meeting list rows (`45s`, `12m 30s`, `1h 05m`). */
export function formatDurationLabel(
  seconds: number | null | undefined
): string {
  if (
    seconds === null ||
    seconds === undefined ||
    !Number.isFinite(seconds) ||
    seconds <= 0
  ) {
    return "0s";
  }

  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;

  if (h > 0) {
    return m > 0 ? `${h}h ${m}m` : `${h}h`;
  }
  if (m > 0) {
    return s > 0 ? `${m}m ${s}s` : `${m}m`;
  }
  return `${s}s`;
}

/** Default title when user leaves meeting title blank: `Meeting YYYY-MM-DD HH:MM`. */
export function defaultMeetingTitle(date = new Date()): string {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const min = String(date.getMinutes()).padStart(2, "0");
  return `Meeting ${yyyy}-${mm}-${dd} ${hh}:${min}`;
}

/** One transcript line for copy/export: `[MM:SS] Speaker: text`. */
export function formatTranscriptLine(
  start: number | null | undefined,
  speaker: string | null,
  text: string
): string {
  return speaker
    ? `${formatRecordingTime(start)} ${speaker}: ${text}`
    : `${formatRecordingTime(start)} ${text}`;
}

export interface TranscriptLineLike {
  audio_start_time: number | null;
  speaker: string | null;
  text: string;
}

/** A whole transcript for the clipboard, one `[MM:SS] Speaker: text` line per row. */
export function formatTranscriptText(lines: readonly TranscriptLineLike[]): string {
  return lines
    .map((l) => formatTranscriptLine(l.audio_start_time, l.speaker, l.text))
    .join("\n");
}

export interface SpeakerGroup<T> {
  /** Key of the first item, stable while rows are appended. */
  key: string;
  speaker: string | null;
  items: T[];
}

/** Consecutive rows of the same speaker, in order. */
export function groupBySpeaker<
  T extends { id: string; speaker: string | null },
>(rows: readonly T[]): SpeakerGroup<T>[] {
  const groups: SpeakerGroup<T>[] = [];

  for (const row of rows) {
    const last = groups[groups.length - 1];

    if (last && last.speaker === row.speaker) {
      last.items.push(row);
    } else {
      groups.push({ items: [row], key: row.id, speaker: row.speaker });
    }
  }

  return groups;
}

/** Distinct speaker labels in order of first appearance. */
export function speakersOf(rows: readonly { speaker: string | null }[]): string[] {
  const seen = new Set<string>();

  for (const row of rows) {
    if (row.speaker) {
      seen.add(row.speaker);
    }
  }

  return [...seen];
}

/** Id of the row under the playhead: the last row (sorted by start) starting at or before `seconds`. */
export function activeTranscriptId(
  rows: readonly { id: string; audio_start_time: number | null }[],
  seconds: number | null
): string | null {
  if (seconds === null) {
    return null;
  }

  let lo = 0;
  let hi = rows.length - 1;
  let found: string | null = null;

  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const start = rows[mid].audio_start_time ?? 0;

    if (start <= seconds) {
      found = rows[mid].id;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  return found;
}

function hashSpeaker(text: string): number {
  let h = 0;
  for (let i = 0; i < text.length; i += 1) {
    h = (h * 31 + text.charCodeAt(i)) | 0;
  }
  return Math.abs(h);
}

/**
 * Deterministic speaker colour slot (`-1` for `meLabel`, `0..paletteSize-1` for others).
 * Matches desktop `speaker-colors.ts` numbering & hashing so colors feel consistent.
 */
export function speakerColorIndex(
  speaker: string,
  paletteSize = 6,
  meLabel = "Me"
): number {
  const name = speaker.trim();
  if (name === meLabel.trim()) {
    return -1;
  }
  const numbered = /^(.*\S)\s+(\d+)$/.exec(name);
  if (numbered) {
    return (Number(numbered[2]) - 1 + paletteSize) % paletteSize;
  }
  return hashSpeaker(name) % paletteSize;
}
