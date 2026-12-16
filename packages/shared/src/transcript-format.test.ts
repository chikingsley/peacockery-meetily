import { describe, expect, test } from "bun:test";

import {
  activeTranscriptId,
  defaultMeetingTitle,
  formatClockDuration,
  formatDurationLabel,
  formatRecordingTime,
  formatTranscriptText,
  groupBySpeaker,
  speakerColorIndex,
  speakersOf,
} from "./transcript-format";

describe("transcript-format", () => {
  test("formats recording times and durations", () => {
    expect(formatRecordingTime(null)).toBe("[--:--]");
    expect(formatRecordingTime(65)).toBe("[01:05]");
    expect(formatRecordingTime(3665)).toBe("[1:01:05]");
    expect(formatClockDuration(125)).toBe("02:05");
    expect(formatDurationLabel(45)).toBe("45s");
    expect(formatDurationLabel(125)).toBe("2m 5s");
    expect(formatDurationLabel(3900)).toBe("1h 5m");
    expect(defaultMeetingTitle(new Date(2026, 11, 15, 9, 5))).toBe(
      "Meeting 2026-12-15 09:05"
    );
  });

  test("groups speakers, finds active transcript row, and assigns stable colors", () => {
    const rows = [
      { id: "1", speaker: "Speaker 1", audio_start_time: 0, text: "Hello" },
      { id: "2", speaker: "Speaker 1", audio_start_time: 2, text: "World" },
      { id: "3", speaker: "Speaker 2", audio_start_time: 5, text: "Hey" },
    ];
    expect(groupBySpeaker(rows).map((g) => [g.speaker, g.items.length])).toEqual([
      ["Speaker 1", 2],
      ["Speaker 2", 1],
    ]);
    expect(speakersOf(rows)).toEqual(["Speaker 1", "Speaker 2"]);
    expect(activeTranscriptId(rows, 3.2)).toBe("2");
    expect(activeTranscriptId(rows, 6.0)).toBe("3");
    expect(formatTranscriptText(rows)).toBe(
      "[00:00] Speaker 1: Hello\n[00:02] Speaker 1: World\n[00:05] Speaker 2: Hey"
    );
    expect(speakerColorIndex("Me", 6, "Me")).toBe(-1);
    expect(speakerColorIndex("Speaker 1", 6)).toBe(0);
    expect(speakerColorIndex("Speaker 2", 6)).toBe(1);
  });
});
