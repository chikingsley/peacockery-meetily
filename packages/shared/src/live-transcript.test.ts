import { describe, expect, test } from "bun:test";

import {
  createLineBuilderConfig,
  LineBuilder,
  lineStyleForModel,
  modelSupportsLiveDiarization,
  parseRealtimeEvent,
  speakerLabelsForSession,
  turnsFromArtifact,
} from "./live-transcript";

describe("live-transcript LineBuilder", () => {
  test("selects line style and speaker labels per model", () => {
    expect(lineStyleForModel("elevenlabs-scribe_v3")).toBe("interim");
    expect(lineStyleForModel("deepgram-nova-3")).toBe("interim");
    expect(lineStyleForModel("cohere-transcribe")).toBe("interim");
    expect(lineStyleForModel("cohere-transcribe-nano")).toBe("interim");
    expect(
      lineStyleForModel("mistral-voxtral-mini-transcribe-realtime-3")
    ).toBe("fragment");

    expect(modelSupportsLiveDiarization("elevenlabs-scribe_v3")).toBe(true);
    expect(modelSupportsLiveDiarization("deepgram-nova-3")).toBe(true);
    expect(
      modelSupportsLiveDiarization("mistral-voxtral-mini-transcribe-realtime-3")
    ).toBe(true);
    expect(modelSupportsLiveDiarization("cohere-transcribe")).toBe(true);
    expect(modelSupportsLiveDiarization("cohere-transcribe-nano")).toBe(true);
    expect(modelSupportsLiveDiarization("")).toBe(false);
    expect(modelSupportsLiveDiarization("   ")).toBe(false);
    expect(modelSupportsLiveDiarization("unknown-custom-asr")).toBe(false);
    expect(modelSupportsLiveDiarization("elevenlabs-scribe_v2")).toBe(false);
    expect(
      modelSupportsLiveDiarization("mistral-voxtral-mini-transcribe-realtime-2602")
    ).toBe(false);
    expect(
      modelSupportsLiveDiarization("custom-diarized", [
        { id: "custom-diarized", supportsDiarization: true },
      ])
    ).toBe(true);
    expect(
      modelSupportsLiveDiarization("cohere-transcribe", [
        { id: "cohere-transcribe", supportsDiarization: false },
      ])
    ).toBe(false);

    expect(speakerLabelsForSession("mixed", "mixed", true)).toEqual({
      kind: "numbered",
      prefix: "Speaker",
      fallback: null,
    });
    expect(speakerLabelsForSession("mixed", "mixed", false)).toEqual({
      kind: "none",
    });
  });

  test("splits multi-speaker Scribe v3 commits and preserves offsets", () => {
    const config = createLineBuilderConfig(
      "mixed",
      "elevenlabs-scribe_v3",
      speakerLabelsForSession("mixed", "mixed", true),
      { sessionOffset: 10.0 }
    );
    const builder = new LineBuilder(config);

    const interim = parseRealtimeEvent({
      type: "transcript.interim",
      text: "Hello",
    });
    const previewUpdates = builder.onEvent(interim, 10.8);
    expect(previewUpdates).toEqual([
      { kind: "preview", channel: "mixed", speaker: null, text: "Hello" },
    ]);

    const committed = parseRealtimeEvent({
      type: "transcript.committed",
      text: "Hello. Hi. Welcome back.",
      speaker_turns: [
        { text: "Hello.", speaker: "speaker_0", startSeconds: 0.0, endSeconds: 1.0 },
        { text: "Hi.", speaker: "speaker_1", startSeconds: 1.1, endSeconds: 2.0 },
        {
          text: "Welcome back.",
          speaker: "speaker_0",
          startSeconds: 2.1,
          endSeconds: 4.0,
        },
      ],
    });
    const updates = builder.onEvent(committed, 15.0);
    const finals = updates.filter((u) => u.kind === "final");
    expect(finals).toEqual([
      {
        kind: "final",
        channel: "mixed",
        speaker: "Speaker 1",
        text: "Hello.",
        start: 10.0,
        end: 11.0,
      },
      {
        kind: "final",
        channel: "mixed",
        speaker: "Speaker 2",
        text: "Hi.",
        start: 11.1,
        end: 12.0,
      },
      {
        kind: "final",
        channel: "mixed",
        speaker: "Speaker 1",
        text: "Welcome back.",
        start: 12.1,
        end: 14.0,
      },
    ]);
    expect(updates[updates.length - 1]).toEqual({
      kind: "preview",
      channel: "mixed",
      speaker: null,
      text: "",
    });
  });

  test("drops uncommitted interim on session.completed, flushes on session.failed", () => {
    const cfg = createLineBuilderConfig(
      "mixed",
      "deepgram-nova-3",
      { kind: "none" }
    );
    const b1 = new LineBuilder(cfg);
    b1.onEvent(parseRealtimeEvent({ type: "transcript.interim", text: "Partial" }), 5.0);
    const completed = b1.onEvent(
      parseRealtimeEvent({
        type: "session.completed",
        session_id: "rt_1",
        result: { text: "Done." },
      }),
      6.0
    );
    expect(completed.filter((u) => u.kind === "final")).toEqual([]);

    const b2 = new LineBuilder(cfg);
    b2.onEvent(parseRealtimeEvent({ type: "transcript.interim", text: "Partial" }), 5.0);
    const failed = b2.onEvent(
      parseRealtimeEvent({
        type: "session.failed",
        session_id: "rt_2",
        error: { code: "upstream", message: "dropped", retryable: true },
      }),
      6.0
    );
    expect(failed.filter((u) => u.kind === "final")).toEqual([
      {
        kind: "final",
        channel: "mixed",
        speaker: null,
        text: "Partial",
        start: 4.5,
        end: 5.5,
      },
    ]);
  });

  test("handles Voxtral fragment deltas, speaker switches, and idle tick", () => {
    const cfg = createLineBuilderConfig(
      "mixed",
      "mistral-voxtral-mini-transcribe-realtime-3",
      speakerLabelsForSession("mixed", "mixed", true)
    );
    const builder = new LineBuilder(cfg);

    builder.onEvent(
      parseRealtimeEvent({
        type: "transcript.committed",
        text: "Hi,",
        segments: [{ text: "Hi,", speaker: "speaker_3" }],
      }),
      1.0
    );
    const switched = builder.onEvent(
      parseRealtimeEvent({
        type: "transcript.committed",
        text: "Hello",
        segments: [{ text: "Hello", speaker: "speaker_0" }],
      }),
      2.0
    );
    expect(switched.filter((u) => u.kind === "final")).toEqual([
      {
        kind: "final",
        channel: "mixed",
        speaker: "Speaker 1",
        text: "Hi,",
        start: 0.5,
        end: 0.5,
      },
    ]);

    const idled = builder.tick(3.6);
    expect(idled.filter((u) => u.kind === "final")).toEqual([
      {
        kind: "final",
        channel: "mixed",
        speaker: "Speaker 2",
        text: "Hello",
        start: 1.5,
        end: 1.5,
      },
    ]);
  });

  test("groups batch artifact words into numbered speaker turns", () => {
    const ev = parseRealtimeEvent({
      type: "session.completed",
      session_id: "rt_x",
      result: {
        text: "Hi there. Hey!",
        content: {
          words: {
            items: [
              { speaker: "speaker_9", start_seconds: 0.0, end_seconds: 0.4, text: "Hi" },
              { speaker: "speaker_9", start_seconds: 0.5, end_seconds: 0.9, text: "there." },
              { speaker: "speaker_2", start_seconds: 1.0, end_seconds: 1.4, text: "Hey" },
              { speaker: "speaker_2", start_seconds: 1.4, end_seconds: 1.6, text: "!" },
            ],
          },
        },
      },
    });
    if (ev.type !== "session.completed") {
      throw new Error("expected completed");
    }
    expect(turnsFromArtifact(ev.result)).toEqual([
      { speaker: "Speaker 1", start: 0.0, end: 0.9, text: "Hi there." },
      { speaker: "Speaker 2", start: 1.0, end: 1.6, text: "Hey!" },
    ]);
  });

  test("offsets speaker numbering across reconnected sessions to avoid label collisions", () => {
    const session1 = new LineBuilder(
      createLineBuilderConfig(
        "mixed",
        "elevenlabs-scribe_v3",
        speakerLabelsForSession("mixed", "mixed", true)
      )
    );
    session1.onEvent(
      parseRealtimeEvent({
        type: "transcript.committed",
        text: "Hello there.",
        speaker_turns: [
          { text: "Hello there.", speaker: "speaker_0", startSeconds: 0, endSeconds: 2 },
          { text: "Hi back.", speaker: "speaker_1", startSeconds: 2.2, endSeconds: 4 },
        ],
      }),
      4.5
    );
    expect(session1.numberedSpeakerCount()).toBe(2);

    const session2 = new LineBuilder(
      createLineBuilderConfig(
        "mixed",
        "elevenlabs-scribe_v3",
        speakerLabelsForSession("mixed", "mixed", true),
        { sessionOffset: 5.0, speakerNumberOffset: session1.numberedSpeakerCount() }
      )
    );
    const updates = session2.onEvent(
      parseRealtimeEvent({
        type: "transcript.committed",
        text: "Back online.",
        speaker_turns: [
          { text: "Back online.", speaker: "speaker_0", startSeconds: 0, endSeconds: 1.5 },
        ],
      }),
      7.0
    );
    const finals = updates.filter((u) => u.kind === "final");
    expect(finals[0]?.speaker).toBe("Speaker 3");
  });

  test("parses session.discarded and clears preview without emitting finals", () => {
    const ev = parseRealtimeEvent(
      JSON.stringify({ type: "session.discarded", session_id: "rt_disc_1" })
    );
    expect(ev).toEqual({ type: "session.discarded", sessionId: "rt_disc_1" });

    const builder = new LineBuilder(
      createLineBuilderConfig("mixed", "cohere-transcribe-nano", {
        kind: "numbered",
        prefix: "Speaker",
        fallback: null,
      })
    );
    builder.onEvent(
      parseRealtimeEvent({ type: "transcript.interim", text: "Draft line" }),
      2.0
    );
    const updates = builder.onEvent(ev, 2.5);
    expect(updates.filter((u) => u.kind === "final")).toEqual([]);
    expect(updates).toEqual([
      { kind: "preview", channel: "mixed", speaker: null, text: "" },
    ]);
  });
});
