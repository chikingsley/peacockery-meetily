import { describe, expect, test } from "bun:test";

import { remapPreviewSpeaker, SpeakerAliasMap } from "./speaker-aliases";

describe("SpeakerAliasMap", () => {
  test("propagates live voiceprint auto-naming and chained manual renames", () => {
    const map = new SpeakerAliasMap();

    expect(map.resolve("Speaker 1")).toBe("Speaker 1");
    expect(map.resolve(null)).toBeNull();

    // Live voiceprint auto-names Speaker 1 -> Alex Rivera
    map.rename("Speaker 1", "Alex Rivera");
    expect(map.resolve("Speaker 1")).toBe("Alex Rivera");
    expect(map.resolve("Speaker 2")).toBe("Speaker 2");

    // Subsequent diarizer split Speaker 2 also matches Alex Rivera
    map.rename("Speaker 2", "Alex Rivera");
    expect(map.resolve("Speaker 1")).toBe("Alex Rivera");
    expect(map.resolve("Speaker 2")).toBe("Alex Rivera");

    // User manually refines Alex Rivera -> Alexander Rivera; both raw labels stay mapped
    map.rename("Alex Rivera", "Alexander Rivera");
    expect(map.resolve("Speaker 1")).toBe("Alexander Rivera");
    expect(map.resolve("Speaker 2")).toBe("Alexander Rivera");
    expect(map.resolve("Alex Rivera")).toBe("Alexander Rivera");

    map.clear();
    expect(map.resolve("Speaker 1")).toBe("Speaker 1");
  });

  test("remaps active live preview speaker immediately on auto-name or manual rename", () => {
    const preview = { speaker: "Speaker 1", text: "Continuing the sentence" };
    const autoRenamed = new Map([["Speaker 1", "Alex Rivera"]]);

    expect(remapPreviewSpeaker(preview, autoRenamed)).toEqual({
      speaker: "Alex Rivera",
      text: "Continuing the sentence",
    });

    // Unrelated speaker preview stays unchanged
    const otherPreview = { speaker: "Speaker 2", text: "Other speaker" };
    expect(remapPreviewSpeaker(otherPreview, autoRenamed)).toBe(otherPreview);
    expect(remapPreviewSpeaker(null, autoRenamed)).toBeNull();
  });
});
