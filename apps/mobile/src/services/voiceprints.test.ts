import { describe, expect, test } from "bun:test";
import { VoiceApiClient, type VoiceprintEntry } from "@peacockery-meetily/shared";

import { remapPreviewSpeaker, SpeakerAliasMap } from "./speaker-aliases";
import { identifyMeetingSpeakersCore } from "./voiceprint-matcher";

describe("identifyMeetingSpeakersCore", () => {
  const gallery: VoiceprintEntry[] = [
    { id: "chi ejimofor", label: "Chi Ejimofor", voiceprint: [1, 0, 0, 0] },
    { id: "luke lee", label: "Luke Lee", voiceprint: [0, 1, 0, 0] },
  ];

  test("auto-names Speaker 1 at 6s early tier and resolves mid-monologue Speaker 2 split via prior_labels + exclusive:false", async () => {
    const capturedRequests: Record<string, unknown>[] = [];
    const mockFetch: typeof fetch = (async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      capturedRequests.push(body);
      const segs = body.segments_by_speaker as Record<string, unknown>;
      const speakers = Object.keys(segs).map((speaker) => ({
        speaker,
        matched_label: "Chi Ejimofor",
        matched_id: "chi ejimofor",
        score: 0.72,
        margin: 0.25,
        tier: "auto",
        candidates: [{ id: "chi ejimofor", label: "Chi Ejimofor", score: 0.72 }],
        speech_seconds: 6.5,
        windows_used: 2,
      }));
      return new Response(
        JSON.stringify({
          model: "wespeaker-samresnet100-vb2",
          embedding_dim: 256,
          processing_s: 0.2,
          speakers,
        }),
        { status: 200 }
      );
    }) as typeof fetch;

    const client = new VoiceApiClient({
      baseUrl: "https://voice-lab.peacockery.studio",
      apiKey: "pv_lab_testkey",
      fetchImpl: mockFetch,
    });

    const aliases = new SpeakerAliasMap();
    const probedTiers = new Map<string, number>();
    const renamedInDb: [string, string][] = [];

    // Phase 1: Speaker 1 accumulates 6.5s of clean speech -> triggers 6s early tier.
    const rowsPhase1 = [
      {
        speaker: "Speaker 1",
        transcript: "Hello everyone let us walk through the updated supplier timeline today.",
        audio_start_time: 0.0,
        audio_end_time: 6.5,
      },
    ];

    const res1 = await identifyMeetingSpeakersCore({
      client,
      gallery,
      rows: rowsPhase1,
      isLiveProbe: true,
      alreadyProbedTiers: probedTiers,
      selfCanonical: "Chi Ejimofor",
      packSegments: async (segmentsBySpeaker) => ({
        wavBase64: "UklGRg==",
        segmentsBySpeaker,
        totalSeconds: 6.5,
      }),
      onAutoNamed: async (speaker, matched) => {
        renamedInDb.push([speaker, matched]);
      },
    });

    expect(res1.probedSpeakers).toEqual([{ speaker: "Speaker 1", tier: 6 }]);
    expect(res1.autoNamed.length).toBe(1);
    expect(res1.autoNamed[0].matchedName).toBe("Chi Ejimofor");
    for (const p of res1.probedSpeakers) probedTiers.set(p.speaker, p.tier);
    for (const a of res1.autoNamed) aliases.rename(a.speaker, a.matchedName);

    // Subsequent turns and active preview for Speaker 1 stay Chi Ejimofor.
    expect(aliases.resolve("Speaker 1")).toBe("Chi Ejimofor");
    expect(
      remapPreviewSpeaker(
        { speaker: "Speaker 1", text: "And next we will check pricing." },
        new Map(res1.autoNamed.map((a) => [a.speaker, a.matchedName]))
      )?.speaker
    ).toBe("Chi Ejimofor");

    // Phase 2: Scribe splits the same speaker mid-monologue into Speaker 2.
    // Speaker 1 rows are already named Chi Ejimofor in the transcript.
    const rowsPhase2 = [
      {
        speaker: "Chi Ejimofor",
        transcript: "Hello everyone let us walk through the updated supplier timeline today.",
        audio_start_time: 0.0,
        audio_end_time: 6.5,
      },
      {
        speaker: "Speaker 2",
        transcript: "We also need to confirm delivery dates for the second batch of valves.",
        audio_start_time: 7.0,
        audio_end_time: 13.8,
      },
    ];

    const res2 = await identifyMeetingSpeakersCore({
      client,
      gallery,
      rows: rowsPhase2,
      isLiveProbe: true,
      alreadyProbedTiers: probedTiers,
      selfCanonical: "Chi Ejimofor",
      packSegments: async (segmentsBySpeaker) => ({
        wavBase64: "UklGRg==",
        segmentsBySpeaker,
        totalSeconds: 6.8,
      }),
      onAutoNamed: async (speaker, matched) => {
        renamedInDb.push([speaker, matched]);
      },
    });

    // Critical assertions: Chi Ejimofor was NOT stripped from gallery,
    // exclusive is false, and prior_labels includes Chi Ejimofor!
    expect(capturedRequests.length).toBe(2);
    const secondPayload = capturedRequests[1];
    const sentGallery = secondPayload.voiceprints as VoiceprintEntry[];
    expect(sentGallery.map((g) => g.label)).toEqual(["Chi Ejimofor", "Luke Lee"]);
    const matching = secondPayload.matching as Record<string, unknown>;
    expect(matching.exclusive).toBe(false);
    expect(matching.prior_labels).toEqual(["Chi Ejimofor"]);

    expect(res2.probedSpeakers).toEqual([{ speaker: "Speaker 2", tier: 6 }]);
    expect(res2.autoNamed[0]).toMatchObject({
      speaker: "Speaker 2",
      matchedName: "Chi Ejimofor",
    });
    expect(renamedInDb).toEqual([
      ["Speaker 1", "Chi Ejimofor"],
      ["Speaker 2", "Chi Ejimofor"],
    ]);
  });
});
