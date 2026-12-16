import { describe, expect, test } from "bun:test";

import {
  AUTO_MIN_MARGIN,
  AUTO_THRESHOLD,
  buildSpeakerGallery,
  canonicalPersonName,
  cosineSimilarity,
  DEFAULT_VOICEPRINT_NAMESPACE,
  isGenericSpeakerLabel,
  isUsableSpeechTurn,
  isValidVoiceprintNamespace,
  l2Normalize,
  LIVE_MID_PROBE_SPEECH_S,
  LIVE_REPROBE_SPEECH_S,
  liveProbeTier,
  matchEmbeddingLocally,
  matchSpeakersLocally,
  MIN_LIVE_PROBE_SPEECH_S,
  parseSyncedVoiceprintsFile,
  removeSpeakerOverlaps,
  selectStridedSegments,
  SUGGEST_THRESHOLD,
  totalIntervalSeconds,
} from "./voiceprint-policy";

describe("voiceprint-policy", () => {
  test("exports calibrated open-set thresholds matching desktop voiceprints.rs", () => {
    expect(AUTO_THRESHOLD).toBe(0.56);
    expect(SUGGEST_THRESHOLD).toBe(0.46);
    expect(AUTO_MIN_MARGIN).toBe(0.06);
    expect(MIN_LIVE_PROBE_SPEECH_S).toBe(6);
    expect(LIVE_MID_PROBE_SPEECH_S).toBe(14);
    expect(LIVE_REPROBE_SPEECH_S).toBe(30);
  });

  test("validates live probe tiers at 6s, 14s, and 30s", () => {
    expect(liveProbeTier(5.9, 0)).toBe(0);
    expect(liveProbeTier(6.0, 0)).toBe(6);
    expect(liveProbeTier(10.0, 6)).toBe(0);
    expect(liveProbeTier(14.0, 6)).toBe(14);
    expect(liveProbeTier(20.0, 14)).toBe(0);
    expect(liveProbeTier(30.0, 14)).toBe(30);
    expect(liveProbeTier(45.0, 30)).toBe(0);
  });

  test("filters non-speech turns and canonicalizes person names generically with configurable self-aliases", () => {
    expect(isUsableSpeechTurn("[laughter]", 4.0)).toBe(false);
    expect(isUsableSpeechTurn("hello", 10.0)).toBe(false);
    expect(isUsableSpeechTurn("We need the quote by Friday.", 4.0)).toBe(true);
    expect(isGenericSpeakerLabel("Speaker 1")).toBe(true);
    expect(isGenericSpeakerLabel("Alex Rivera")).toBe(false);
    expect(canonicalPersonName("Alex Rivera")).toBe("Alex Rivera");
    expect(canonicalPersonName("  Alex   Rivera  ")).toBe("Alex Rivera");
    expect(canonicalPersonName("Alex", "Alex Rivera")).toBe("Alex Rivera");
    expect(
      canonicalPersonName("A. Rivera", {
        selfCanonical: "Alex Rivera",
        selfAliases: ["Al", "A. Rivera"],
      })
    ).toBe("Alex Rivera");
    expect(
      canonicalPersonName("al", {
        selfCanonical: "Alex Rivera",
        selfAliases: ["Al", "A. Rivera"],
      })
    ).toBe("Alex Rivera");
    expect(canonicalPersonName("Jordan Kim", "Alex Rivera")).toBe("Jordan Kim");
    expect(canonicalPersonName("Alex Rivera", "Me")).toBe("Alex Rivera");
    expect(canonicalPersonName("Speaker 2", "Alex Rivera")).toBeNull();
    expect(canonicalPersonName("Voicemail")).toBeNull();
    expect(canonicalPersonName("Automated Operator")).toBeNull();
    expect(DEFAULT_VOICEPRINT_NAMESPACE).toBe("default");
    expect(isValidVoiceprintNamespace("default")).toBe(true);
    expect(isValidVoiceprintNamespace("team-alpha_1.prod")).toBe(true);
    expect(isValidVoiceprintNamespace("-bad")).toBe(false);
    expect(isValidVoiceprintNamespace("bad space")).toBe(false);
  });

  test("removes speaker overlaps and strides long segments cleanly", () => {
    const clean = removeSpeakerOverlaps({
      "Speaker 1": [
        { start: 0, end: 5 },
        { start: 10, end: 16 },
      ],
      "Speaker 2": [{ start: 4, end: 8 }],
    });
    expect(clean["Speaker 1"][0].end).toBeCloseTo(3.85, 2);
    expect(clean["Speaker 2"][0].start).toBeCloseTo(5.15, 2);

    const strided = selectStridedSegments([{ start: 0, end: 120 }], 40);
    expect(totalIntervalSeconds(strided)).toBeLessThanOrEqual(40.1);
    expect(strided.length).toBeGreaterThan(1);
  });

  test("builds per-source centroids and runs calibrated cosine matching", () => {
    const gallery = buildSpeakerGallery([
      {
        speaker_name: "Alex Rivera",
        source_id: "m1",
        source_kind: "meeting",
        embedding: [1, 0, 0, 0],
        speech_seconds: 20,
        is_seeded: true,
      },
      {
        speaker_name: "Jordan Patel",
        source_id: "m2",
        source_kind: "meeting",
        embedding: [0, 1, 0, 0],
        speech_seconds: 25,
        is_seeded: true,
      },
      {
        speaker_name: "Morgan Kim",
        source_id: "m3",
        source_kind: "meeting",
        embedding: [0, 0, 1, 0],
        speech_seconds: 18,
        is_seeded: true,
      },
    ]);

    expect(gallery.length).toBe(3);
    expect(cosineSimilarity(l2Normalize([3, 4]), [0.6, 0.8])).toBeCloseTo(1, 5);

    // High-confidence auto match
    const auto = matchEmbeddingLocally(
      "Speaker 1",
      [0.95, 0.25, 0.1, 0],
      gallery
    );
    expect(auto.tier).toBe("auto");
    expect(auto.matchedLabel).toBe("Alex Rivera");

    // Suggest match (above 0.46, below 0.56)
    const suggest = matchEmbeddingLocally(
      "Speaker 2",
      [0.50, 0.2, 0.1, 0.83],
      gallery
    );
    expect(suggest.tier).toBe("suggest");
    expect(suggest.matchedLabel).toBe("Alex Rivera");

    // Margin failure (ambiguous between Alex and Jordan -> drops from auto to suggest)
    const ambiguous = matchEmbeddingLocally(
      "Speaker 3",
      [0.72, 0.69, 0, 0],
      gallery
    );
    expect(ambiguous.tier).toBe("suggest");

    // Exclusive assignment prevents two speakers claiming the same person
    const exclusive = matchSpeakersLocally(
      [
        { speaker: "Speaker 1", embedding: [0.98, 0.1, 0, 0] },
        { speaker: "Speaker 2", embedding: [0.80, 0.58, 0, 0] },
      ],
      gallery
    );
    expect(exclusive[0].matchedLabel).toBe("Alex Rivera");
    expect(exclusive[1].matchedLabel).toBe("Jordan Patel");
  });

  test("parses SyncedVoiceprintsFile cleanly", () => {
    const parsed = parseSyncedVoiceprintsFile({
      namespace: "acme",
      model: "wespeaker-samresnet100-vb2",
      updated_at: "2026-12-16T01:20:34Z",
      speaker_count: 1,
      sample_count: 1,
      samples: [
        {
          source_id: "s1",
          source_kind: "meeting",
          speaker_label: "Speaker 1",
          speaker_name: "Alex Rivera",
          speech_seconds: 22.5,
          embedding: [0.5, 0.5, 0.5, 0.5],
        },
      ],
    });
    expect(parsed.samples.length).toBe(1);
    expect(parsed.samples[0].speaker_name).toBe("Alex Rivera");
  });
});
