import { describe, expect, test } from "bun:test";

import {
  evaluateRecordingHealth,
  formatClock,
} from "../src/components/RecordingStatusPopover";
import {
  briefSectionTitle,
  parseBriefBlocks,
  splitBrief,
} from "../src/hooks/useMeetingBrief";

describe("evaluateRecordingHealth", () => {
  const status = (
    channel: "mic" | "system",
    state: "live" | "failed" | "reconnecting" | "connecting",
    model = "elevenlabs-scribe_v3"
  ) => ({
    channel,
    meeting_id: "m-1",
    message: null,
    model,
    state,
  });

  test("returns healthy with no inline chip when capture and live channels are live", () => {
    const result = evaluateRecordingHealth({
      activeDuration: 35,
      isPaused: false,
      liveStatus: {
        mic: status("mic", "live"),
        system: status("system", "live"),
      },
      progress: {
        mic_gap_seconds: 0,
        received: 35,
        saved: 35,
        system_audio_idle: false,
        write_failed: false,
      },
    });

    expect(result.severity).toBe("healthy");
    expect(result.chipLabel).toBeNull();
    expect(result.badgeLabel).toBe("Healthy");
    expect(formatClock(35)).toBe("00:35");
  });

  test("ranks write_failed above live failures, pauses, and warnings", () => {
    const result = evaluateRecordingHealth({
      activeDuration: 60,
      isPaused: true,
      liveStatus: {
        mic: status("mic", "failed", "scribe"),
      },
      progress: {
        mic_gap_seconds: 2,
        received: 40,
        saved: 40,
        system_audio_idle: true,
        write_failed: true,
      },
    });

    expect(result.severity).toBe("error");
    expect(result.chipLabel).toBe("Audio save failed");
  });

  test("surfaces at most one highest-severity warning chip", () => {
    const failedLive = evaluateRecordingHealth({
      activeDuration: 20,
      isPaused: false,
      liveStatus: {
        system: status("system", "failed", "scribe"),
      },
      progress: {
        mic_gap_seconds: 1.5,
        received: 20,
        saved: 20,
        system_audio_idle: true,
        write_failed: false,
      },
    });

    expect(failedLive.chipLabel).toBe("Live transcript failed");

    const reconnecting = evaluateRecordingHealth({
      activeDuration: 20,
      isPaused: false,
      liveStatus: {
        mic: status("mic", "reconnecting", "scribe"),
      },
      progress: {
        mic_gap_seconds: 0,
        received: 20,
        saved: 20,
        system_audio_idle: true,
        write_failed: false,
      },
    });

    expect(reconnecting.chipLabel).toBe("Reconnecting…");
    expect(reconnecting.chipSpinner).toBe(true);

    const connecting = evaluateRecordingHealth({
      activeDuration: 2,
      isPaused: false,
      liveStatus: {
        mic: status("mic", "connecting", "scribe"),
      },
      progress: {
        mic_gap_seconds: 0,
        received: 2,
        saved: 2,
        system_audio_idle: false,
        write_failed: false,
      },
    });

    expect(connecting.severity).toBe("muted");
    expect(connecting.chipLabel).toBe("Connecting…");
  });
});

describe("useMeetingBrief helpers", () => {
  test("splits source URLs out of editable brief notes and labels sections", () => {
    const split = splitBrief(
      "Purpose: Confirm pricing\n\nhttps://trello.com/c/oUBZhEjv"
    );

    expect(split.body).toBe("Purpose: Confirm pricing");
    expect(split.sources).toEqual(["https://trello.com/c/oUBZhEjv"]);
    expect(briefSectionTitle("task:abc")).toBe("Call prep");
    expect(briefSectionTitle("event:xyz")).toBe("Meeting prep");
  });

  test("parses structured headings, inline labels, bullet lists, and paragraphs", () => {
    const blocks = parseBriefBlocks(
      [
        "Purpose: Line up Unistrut account rep.",
        "",
        "Script:",
        "Hi, this is Chi Ejimofor at CicaHuntek.",
        "",
        "Fallbacks:",
        "- Main branch: 602-272-2384",
        "- Corporate: 602-455-9141",
      ].join("\n")
    );

    expect(blocks).toEqual([
      { text: "Purpose", type: "heading" },
      { text: "Line up Unistrut account rep.", type: "paragraph" },
      { text: "Script", type: "heading" },
      { text: "Hi, this is Chi Ejimofor at CicaHuntek.", type: "paragraph" },
      { text: "Fallbacks", type: "heading" },
      {
        items: ["Main branch: 602-272-2384", "Corporate: 602-455-9141"],
        type: "list",
      },
    ]);
  });
});
