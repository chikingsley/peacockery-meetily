import { describe, expect, test } from "bun:test";
import { VoiceApiClient, type WebSocketLike } from "@peacockery-meetily/shared";

import type {
  AudioFrameEvent,
  RecorderErrorEvent,
} from "../../modules/pcm-recorder";
import type { TranscriptRow } from "../db/database";
import {
  LiveRecordingControllerCore,
  type LivePreviewState,
  type LiveRecorderCallbacks,
  type LiveRecorderDeps,
  type LiveSessionStatus,
  type PcmRecorderLike,
} from "./live-recorder-core";
import type {
  AutoNamedSpeaker,
  IdentifySpeakersResult,
  SuggestedSpeakerMatch,
} from "./voiceprint-matcher";

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class FakeWebSocket implements WebSocketLike {
  readyState = 0;
  binaryType?: string;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;

  readonly sentText: string[] = [];
  readonly sentBinary: ArrayBuffer[] = [];
  readonly closeCalls: { code?: number; reason?: string }[] = [];

  constructor(
    readonly url: string,
    readonly headers: Record<string, string>,
    private readonly hooks?: {
      onTextSend?: (ws: FakeWebSocket, text: string) => void;
    }
  ) {}

  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  emitJson(payload: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  triggerError(error: Error): void {
    this.onerror?.(error);
  }

  triggerClose(code = 1006, reason = "dropped"): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (typeof data === "string") {
      this.sentText.push(data);
      this.hooks?.onTextSend?.(this, data);
      return;
    }
    if (data instanceof ArrayBuffer) {
      this.sentBinary.push(data);
    } else {
      this.sentBinary.push(
        data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer
      );
    }
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3;
    this.closeCalls.push({ code, reason });
  }
}

class FakeRecorder implements PcmRecorderLike {
  private frameListeners = new Set<(event: AudioFrameEvent) => void>();
  private errorListeners = new Set<(event: RecorderErrorEvent) => void>();
  readonly startCalls: { filePath: string; title: string }[] = [];
  stopCount = 0;
  discardCount = 0;
  activeFilePath = "";
  lastRecordingSeconds = 0;

  async start(filePath: string, title: string) {
    this.startCalls.push({ filePath, title });
    this.activeFilePath = filePath;
    this.lastRecordingSeconds = 0;
    return { filePath, sampleRate: 48_000 };
  }

  async pause(): Promise<void> {}
  async resume(): Promise<void> {}

  async stop() {
    this.stopCount += 1;
    return {
      filePath: this.activeFilePath,
      durationSeconds: this.lastRecordingSeconds,
      bytesWritten: Math.round(this.lastRecordingSeconds * 96_000),
    };
  }

  async discard() {
    this.discardCount += 1;
    return { filePath: "", durationSeconds: 0, bytesWritten: 0 };
  }

  addListener(
    eventName: "onAudioFrame",
    listener: (event: AudioFrameEvent) => void
  ): { remove(): void };
  addListener(
    eventName: "onRecorderError",
    listener: (event: RecorderErrorEvent) => void
  ): { remove(): void };
  addListener(
    eventName: "onAudioFrame" | "onRecorderError",
    listener:
      | ((event: AudioFrameEvent) => void)
      | ((event: RecorderErrorEvent) => void)
  ): { remove(): void } {
    if (eventName === "onAudioFrame") {
      const fn = listener as (event: AudioFrameEvent) => void;
      this.frameListeners.add(fn);
      return {
        remove: () => {
          this.frameListeners.delete(fn);
        },
      };
    }
    const fn = listener as (event: RecorderErrorEvent) => void;
    this.errorListeners.add(fn);
    return {
      remove: () => {
        this.errorListeners.delete(fn);
      },
    };
  }

  emitFrame(recordingSeconds: number, paused = false): void {
    this.lastRecordingSeconds = recordingSeconds;
    // 4 bytes of non-empty PCM base64 ("AAAAAQ==" -> 4 bytes)
    const event: AudioFrameEvent = {
      pcmBase64: "AAAAAQ==",
      rms: paused ? 0 : 0.4,
      paused,
      recordingSeconds,
      seq: Math.round(recordingSeconds * 10),
    };
    for (const fn of [...this.frameListeners]) {
      fn(event);
    }
  }

  emitError(message: string): void {
    for (const fn of [...this.errorListeners]) {
      fn({ message });
    }
  }
}

function createHarness(options?: {
  onTextSend?: (ws: FakeWebSocket, text: string) => void;
  fetchImpl?: typeof fetch;
  depsOverride?: Partial<LiveRecorderDeps>;
}) {
  const sockets: FakeWebSocket[] = [];
  const recorder = new FakeRecorder();
  const createdMeetings: string[] = [];
  const finishedMeetings: { id: string; duration: number; title?: string }[] = [];
  const deletedMeetings: string[] = [];
  const deletedAudioFiles: string[] = [];
  const insertedRows: TranscriptRow[] = [];
  const deletedRemoteSessions: string[] = [];
  const clearedTranslationMeetings: string[] = [];

  const statuses: { status: LiveSessionStatus; model: string; message?: string | null }[] = [];
  const previews: (LivePreviewState | null)[] = [];
  const committedLines: TranscriptRow[] = [];
  const autoNamedEvents: AutoNamedSpeaker[][] = [];
  const suggestionEvents: SuggestedSpeakerMatch[][] = [];
  const errors: string[] = [];

  const callbacks: LiveRecorderCallbacks = {
    onStatusChange: (status, model, message) => {
      statuses.push({ status, model, message });
    },
    onAudioLevel: () => {},
    onPreview: (preview) => {
      previews.push(preview);
    },
    onCommittedLine: (row) => {
      committedLines.push(row);
    },
    onSpeakersAutoNamed: (autoNamed) => {
      autoNamedEvents.push(autoNamed);
    },
    onSpeakerSuggestions: (suggestions) => {
      suggestionEvents.push(suggestions);
    },
    onError: (message) => {
      errors.push(message);
    },
  };

  const defaultFetch: typeof fetch = (async (input, init) => {
    const url = String(input);
    if (init?.method === "DELETE" && url.includes("/v1/realtime/sessions/")) {
      const sid = decodeURIComponent(url.split("/v1/realtime/sessions/")[1] ?? "");
      deletedRemoteSessions.push(sid);
      return new Response(JSON.stringify({ deleted: true }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;

  const client = new VoiceApiClient({
    baseUrl: "https://voice-lab.peacockery.studio",
    apiKey: "pv_lab_test_secret_key",
    fetchImpl: options?.fetchImpl ?? defaultFetch,
    webSocketFactory: (url, headers) => {
      const ws = new FakeWebSocket(url, headers, {
        onTextSend: options?.onTextSend,
      });
      sockets.push(ws);
      return ws;
    },
  });

  const deps: LiveRecorderDeps = {
    prepareAudioPath: (meetingId) => `/tmp/recordings/${meetingId}.wav`,
    deleteAudioFile: async (audioPath) => {
      deletedAudioFiles.push(audioPath);
    },
    getRecorder: () => recorder,
    createMeeting: async (input) => {
      createdMeetings.push(input.id);
    },
    finishMeeting: async (id, duration, _audioPath, title) => {
      finishedMeetings.push({ id, duration, title });
    },
    deleteMeeting: async (id) => {
      deletedMeetings.push(id);
    },
    insertTranscriptRow: async (row) => {
      insertedRows.push(row);
    },
    prefetchCommittedLine: () => {},
    clearLiveTranslationsForMeeting: (meetingId) => {
      clearedTranslationMeetings.push(meetingId);
    },
    identifyMeetingSpeakers: async (): Promise<IdentifySpeakersResult> => ({
      autoNamed: [],
      suggestions: [],
      probedSpeakers: [],
    }),
    reconnectBackoffMs: () => 25,
    wsFinishTimeoutMs: 250,
    wsDiscardTimeoutMs: 250,
    tickIntervalMs: 50,
    probeCooldownMs: 0,
    dbRetryDelayMs: 25,
    ...options?.depsOverride,
  };

  const controller = new LiveRecordingControllerCore(callbacks, deps);

  return {
    controller,
    client,
    recorder,
    sockets,
    createdMeetings,
    finishedMeetings,
    deletedMeetings,
    deletedAudioFiles,
    deletedRemoteSessions,
    clearedTranslationMeetings,
    insertedRows,
    statuses,
    previews,
    committedLines,
    autoNamedEvents,
    suggestionEvents,
    errors,
  };
}

describe("LiveRecordingControllerCore reliability and P0/P1 invariants", () => {
  test("Cohere Nano opens realtime WebSocket with diarize=true and numbers live speakers", async () => {
    const h = createHarness({
      onTextSend: (ws, text) => {
        if (text.includes('"close"')) {
          ws.emitJson({
            type: "session.completed",
            session_id: "rt_nano_1",
            result: { text: "Hello. Hi." },
          });
        }
      },
    });

    await h.controller.start({
      title: "Nano Diarized Call",
      client: h.client,
      liveModel: "cohere-transcribe-nano",
      novaFallback: true,
      language: "auto",
      meLabel: "Chi Ejimofor",
      translationMode: "off",
    });

    expect(h.sockets.length).toBe(1);
    const ws = h.sockets[0];
    expect(ws.url).toContain("model=cohere-transcribe-nano");
    expect(ws.url).toContain("diarize=true");

    ws.open();
    h.recorder.emitFrame(1.0);
    ws.emitJson({
      type: "transcript.committed",
      text: "Hello team. Good morning.",
      speaker_turns: [
        {
          text: "Hello team.",
          speaker: "speaker_0",
          startSeconds: 0.0,
          endSeconds: 1.0,
        },
        {
          text: "Good morning.",
          speaker: "speaker_1",
          startSeconds: 1.1,
          endSeconds: 2.0,
        },
      ],
    });

    await h.controller.stop("Nano Diarized Call");

    expect(h.committedLines.map((r) => [r.speaker, r.transcript])).toEqual([
      ["Speaker 1", "Hello team."],
      ["Speaker 2", "Good morning."],
    ]);
    expect(h.insertedRows.length).toBe(2);
    expect(h.finishedMeetings.length).toBe(1);
  });

  test("discard sends server-side discard control frame before closing and cleans local file + DB", async () => {
    const sequence: string[] = [];
    const h = createHarness({
      onTextSend: (ws, text) => {
        sequence.push(`ws.send:${text}`);
        if (text.includes('"discard"')) {
          ws.emitJson({
            type: "session.discarded",
            session_id: "rt_disc_1",
          });
        }
      },
    });

    const started = await h.controller.start({
      title: "Discardable Recording",
      client: h.client,
      liveModel: "cohere-transcribe-nano",
      novaFallback: true,
      language: "en",
      meLabel: "Chi Ejimofor",
      translationMode: "off",
    });

    const ws = h.sockets[0];
    ws.open();
    h.recorder.emitFrame(0.5);

    await h.controller.discard();

    expect(sequence).toEqual([`ws.send:${JSON.stringify({ type: "discard" })}`]);
    expect(ws.sentText).toEqual([JSON.stringify({ type: "discard" })]);
    expect(ws.closeCalls.length).toBe(1);
    expect(ws.closeCalls[0]?.reason).toBe("discard");
    expect(h.recorder.discardCount).toBe(1);
    expect(h.deletedAudioFiles).toEqual([started.audioPath]);
    expect(h.deletedMeetings).toEqual([started.meetingId]);
    expect(h.finishedMeetings.length).toBe(0);
  });

  test("reconnect computes sessionOffset = recordingSeconds - pendingFrames * 0.1 so timestamps never drift", async () => {
    const h = createHarness({
      onTextSend: (ws, text) => {
        if (text.includes('"close"')) {
          ws.emitJson({
            type: "session.completed",
            session_id: "rt_rec",
            result: { text: "Back online" },
          });
        }
      },
      depsOverride: {
        reconnectBackoffMs: () => 40,
      },
    });

    await h.controller.start({
      title: "Reconnect Offset Test",
      client: h.client,
      liveModel: "elevenlabs-scribe_v3",
      novaFallback: true,
      language: "en",
      meLabel: "Chi Ejimofor",
      translationMode: "off",
    });

    const ws1 = h.sockets[0];
    ws1.open();
    h.recorder.emitFrame(10.0);

    // Drop the first connection at t = 10.0s.
    ws1.triggerClose(1006, "network drop");

    // Buffer 20 frames (2.0s at 100ms per frame) while disconnected: t = 10.1s .. 12.0s.
    for (let i = 1; i <= 20; i += 1) {
      h.recorder.emitFrame(Number((10.0 + i * 0.1).toFixed(1)));
    }

    // Wait for reconnect timer (40ms) to open ws2.
    await new Promise((r) => setTimeout(r, 80));
    expect(h.sockets.length).toBe(2);

    const ws2 = h.sockets[1];
    ws2.open();

    // All 20 queued frames must have been replayed immediately on open.
    expect(ws2.sentBinary.length).toBe(20);

    // Server returns segment times relative to the replayed audio start (0.5s .. 1.5s).
    // With sessionOffset = 12.0 - 20 * 0.1 = 10.0, absolute times must be 10.5s .. 11.5s!
    ws2.emitJson({
      type: "transcript.committed",
      text: "Replayed speech stays aligned.",
      speaker_turns: [
        {
          text: "Replayed speech stays aligned.",
          speaker: "speaker_0",
          startSeconds: 0.5,
          endSeconds: 1.5,
        },
      ],
    });

    await h.controller.stop("Reconnect Offset Test");

    expect(h.committedLines.length).toBe(1);
    expect(h.committedLines[0].audio_start_time).toBeCloseTo(10.5, 4);
    expect(h.committedLines[0].audio_end_time).toBeCloseTo(11.5, 4);
  });

  test("stop awaits all pending SQLite transcript writes before calling finishMeeting and surfaces write errors", async () => {
    const order: string[] = [];
    const writeGate1 = createDeferred<void>();
    const writeGate2 = createDeferred<void>();
    let writeCount = 0;

    const h = createHarness({
      onTextSend: (ws, text) => {
        if (text.includes('"close"')) {
          ws.emitJson({
            type: "session.completed",
            session_id: "rt_db_drain",
            result: { text: "Line one. Line two." },
          });
        }
      },
      depsOverride: {
        insertTranscriptRow: async (row) => {
          writeCount += 1;
          const idx = writeCount;
          order.push(`insert:start:${idx}`);
          if (idx === 1) {
            await writeGate1.promise;
          } else {
            await writeGate2.promise;
          }
          order.push(`insert:done:${idx}:${row.transcript}`);
        },
        finishMeeting: async (id) => {
          order.push(`finishMeeting:${id}`);
        },
      },
    });

    const started = await h.controller.start({
      title: "SQLite Drain Test",
      client: h.client,
      liveModel: "cohere-transcribe",
      novaFallback: true,
      language: "en",
      meLabel: "Chi Ejimofor",
      translationMode: "off",
    });

    const ws = h.sockets[0];
    ws.open();
    h.recorder.emitFrame(2.0);
    ws.emitJson({
      type: "transcript.committed",
      text: "First line.",
      segments: [{ text: "First line.", startSeconds: 0.0, endSeconds: 1.0 }],
    });
    ws.emitJson({
      type: "transcript.committed",
      text: "Second line.",
      segments: [{ text: "Second line.", startSeconds: 1.0, endSeconds: 2.0 }],
    });

    const stopPromise = h.controller.stop("SQLite Drain Test");
    await new Promise((r) => setTimeout(r, 30));

    // finishMeeting must NOT have run while SQLite writes are still in flight.
    expect(order).toEqual(["insert:start:1"]);

    writeGate1.resolve();
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual([
      "insert:start:1",
      "insert:done:1:First line.",
      "insert:start:2",
    ]);

    writeGate2.resolve();
    await stopPromise;

    expect(order).toEqual([
      "insert:start:1",
      "insert:done:1:First line.",
      "insert:start:2",
      "insert:done:2:Second line.",
      `finishMeeting:${started.meetingId}`,
    ]);

    // Verify write errors are surfaced via onError instead of silently swallowed.
    const hErr = createHarness({
      onTextSend: (wsObj, text) => {
        if (text.includes('"close"')) {
          wsObj.emitJson({
            type: "session.completed",
            session_id: "rt_err",
            result: { text: "Row" },
          });
        }
      },
      depsOverride: {
        insertTranscriptRow: async () => {
          throw new Error("SQLITE_BUSY");
        },
      },
    });
    await hErr.controller.start({
      title: "SQLite Error Test",
      client: hErr.client,
      liveModel: "cohere-transcribe",
      novaFallback: true,
      language: "en",
      meLabel: "Chi Ejimofor",
      translationMode: "off",
    });
    hErr.sockets[0].open();
    hErr.sockets[0].emitJson({
      type: "transcript.committed",
      text: "Row that fails",
    });
    await new Promise((r) => setTimeout(r, 20));
    await hErr.controller.stop("SQLite Error Test");
    expect(hErr.errors.some((e) => e.includes("SQLITE_BUSY"))).toBe(true);
  });

  test("rapid start -> discard -> start -> stop isolates generations so stale callbacks never touch generation 2", async () => {
    const gen1ProbeGate = createDeferred<IdentifySpeakersResult>();
    const gen1DiscardGate = createDeferred<void>();
    let probeCalls = 0;

    const h = createHarness({
      onTextSend: (ws, text) => {
        if (text.includes('"discard"')) {
          void gen1DiscardGate.promise.then(() => {
            ws.emitJson({ type: "session.discarded", session_id: "rt_gen1" });
          });
        } else if (text.includes('"close"')) {
          ws.emitJson({
            type: "session.completed",
            session_id: "rt_gen2",
            result: { text: "Generation two line." },
          });
        }
      },
      depsOverride: {
        identifyMeetingSpeakers: async () => {
          probeCalls += 1;
          if (probeCalls === 1) {
            return gen1ProbeGate.promise;
          }
          return { autoNamed: [], suggestions: [], probedSpeakers: [] };
        },
        wsDiscardTimeoutMs: 500,
        tickIntervalMs: 20,
        probeCooldownMs: 0,
      },
    });

    // Generation 1 starts and gets a committed turn + in-flight voiceprint probe.
    const rec1 = await h.controller.start({
      title: "Session 1",
      client: h.client,
      liveModel: "cohere-transcribe-nano",
      novaFallback: true,
      language: "en",
      meLabel: "Chi Ejimofor",
      translationMode: "off",
    });
    const ws1 = h.sockets[0];
    const staleOnMessage = ws1.onmessage;
    const staleOnError = ws1.onerror;
    const staleOnClose = ws1.onclose;
    ws1.open();
    h.recorder.emitFrame(7.0);
    ws1.emitJson({
      type: "transcript.committed",
      text: "Gen 1 speech",
      speaker_turns: [
        {
          text: "Gen 1 speech",
          speaker: "speaker_0",
          startSeconds: 0.0,
          endSeconds: 7.0,
        },
      ],
    });
    // Wait long enough for tick timer to launch gen 1's voiceprint probe.
    await new Promise((r) => setTimeout(r, 45));
    expect(probeCalls).toBe(1);

    // Trigger discard of gen 1 (server discard ACK is held on gen1DiscardGate),
    // and IMMEDIATELY start gen 2 concurrently!
    const discardPromise = h.controller.discard();
    const rec2 = await h.controller.start({
      title: "Session 2",
      client: h.client,
      liveModel: "cohere-transcribe-nano",
      novaFallback: true,
      language: "en",
      meLabel: "Chi Ejimofor",
      translationMode: "off",
    });
    expect(rec2.meetingId).not.toBe(rec1.meetingId);
    expect(h.sockets.length).toBe(2);
    const ws2 = h.sockets[1];
    ws2.open();

    const committedBeforeStale = h.committedLines.length;
    const statusesBeforeStale = h.statuses.length;

    // Now fire EVERY possible stale callback from generation 1 while generation 2 is active:
    staleOnMessage?.({
      data: JSON.stringify({
        type: "transcript.committed",
        text: "STALE GEN 1 LEAK",
        speaker_turns: [
          {
            text: "STALE GEN 1 LEAK",
            speaker: "speaker_0",
            startSeconds: 7.0,
            endSeconds: 8.0,
          },
        ],
      }),
    });
    staleOnError?.(new Error("stale gen 1 socket error"));
    staleOnClose?.({ code: 1006, reason: "stale gen 1 close" });
    gen1ProbeGate.resolve({
      autoNamed: [
        {
          speaker: "Speaker 1",
          matchedName: "Stale Gen 1 Person",
          score: 0.91,
          margin: 0.3,
        },
      ],
      suggestions: [],
      probedSpeakers: [{ speaker: "Speaker 1", tier: 6 }],
    });
    gen1DiscardGate.resolve();
    await discardPromise;
    await new Promise((r) => setTimeout(r, 20));

    // Zero stale gen 1 events touched gen 2!
    expect(h.committedLines.length).toBe(committedBeforeStale);
    expect(h.autoNamedEvents.length).toBe(0);
    expect(h.errors.length).toBe(0);
    // Gen 1's discard finishing did NOT flip gen 2 back to "idle"!
    expect(
      h.statuses.slice(statusesBeforeStale).some((s) => s.status === "idle")
    ).toBe(false);
    expect(h.controller.getMeetingId()).toBe(rec2.meetingId);

    // Now emit a real line on gen 2 and stop cleanly.
    ws2.emitJson({
      type: "transcript.committed",
      text: "Generation two line.",
      speaker_turns: [
        {
          text: "Generation two line.",
          speaker: "speaker_0",
          startSeconds: 0.0,
          endSeconds: 1.5,
        },
      ],
    });
    const stopped2 = await h.controller.stop("Session 2");

    expect(stopped2.meetingId).toBe(rec2.meetingId);
    expect(h.controller.getCommittedRows().map((r) => r.transcript)).toEqual([
      "Generation two line.",
    ]);
    expect(h.deletedMeetings).toEqual([rec1.meetingId]);
    expect(h.finishedMeetings.map((m) => m.id)).toEqual([rec2.meetingId]);
  });

  test("C3: discard runs WS discard + HTTP DELETE for prior reconnect sessions in parallel with native discard", async () => {
    const nativeDiscardGate = createDeferred<void>();
    const eventsOrder: string[] = [];

    const h = createHarness({
      onTextSend: (ws, text) => {
        if (text.includes('"discard"')) {
          eventsOrder.push("ws.discard");
          ws.emitJson({ type: "session.discarded", session_id: "rt_sess_2" });
        }
      },
      fetchImpl: (async (input, init) => {
        const url = String(input);
        if (init?.method === "DELETE" && url.includes("/v1/realtime/sessions/")) {
          const sid = url.split("/v1/realtime/sessions/")[1];
          eventsOrder.push(`http.delete:${sid}`);
          return new Response(JSON.stringify({ deleted: true }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
      depsOverride: {
        reconnectBackoffMs: () => 20,
      },
    });

    const origDiscard = h.recorder.discard.bind(h.recorder);
    h.recorder.discard = async () => {
      eventsOrder.push("native.discard.start");
      await nativeDiscardGate.promise;
      eventsOrder.push("native.discard.done");
      return origDiscard();
    };

    const started = await h.controller.start({
      title: "Multi-session Discard",
      client: h.client,
      liveModel: "cohere-transcribe-nano",
      novaFallback: true,
      language: "en",
      meLabel: "Chi Ejimofor",
      translationMode: "off",
    });

    const ws1 = h.sockets[0];
    ws1.open();
    ws1.emitJson({
      type: "session.started",
      session_id: "rt_sess_1",
      model: "cohere-transcribe-nano",
    });
    h.recorder.emitFrame(1.0);
    ws1.triggerClose(1006, "dropped");

    await new Promise((r) => setTimeout(r, 45));
    expect(h.sockets.length).toBe(2);
    const ws2 = h.sockets[1];
    ws2.open();
    ws2.emitJson({
      type: "session.started",
      session_id: "rt_sess_2",
      model: "cohere-transcribe-nano",
    });

    const discardPromise = h.controller.discard();
    await new Promise((r) => setTimeout(r, 25));

    // Remote discard MUST have fired BEFORE native recorder discard even finished!
    expect(eventsOrder).toContain("ws.discard");
    expect(eventsOrder).toContain("http.delete:rt_sess_1");
    expect(eventsOrder).not.toContain("native.discard.done");

    nativeDiscardGate.resolve();
    const res = await discardPromise;

    expect(res).toEqual({ remoteConfirmed: true, pendingSessionIds: [] });
    expect(h.clearedTranslationMeetings).toEqual([started.meetingId]);
    expect(h.errors).toEqual([]);
  });

  test("C3 + H6: discard surfaces unconfirmed remote cleanup and local audio/SQLite deletion errors", async () => {
    const h = createHarness({
      // Never ack discard over WS; HTTP DELETE also fails with 500.
      fetchImpl: (async () =>
        new Response(JSON.stringify({ error: "db unreachable" }), {
          status: 500,
        })) as unknown as typeof fetch,
      depsOverride: {
        wsDiscardTimeoutMs: 30,
        deleteAudioFile: async () => {
          throw new Error("EACCES audio delete");
        },
        deleteMeeting: async () => {
          throw new Error("SQLITE_IOERR delete meeting");
        },
      },
    });

    await h.controller.start({
      title: "Unconfirmed Discard",
      client: h.client,
      liveModel: "cohere-transcribe-nano",
      novaFallback: true,
      language: "en",
      meLabel: "Chi Ejimofor",
      translationMode: "off",
    });

    const ws = h.sockets[0];
    ws.open();
    ws.emitJson({
      type: "session.started",
      session_id: "rt_stuck_99",
      model: "cohere-transcribe-nano",
    });

    const result = await h.controller.discard();
    expect(result).toEqual({
      remoteConfirmed: false,
      pendingSessionIds: ["rt_stuck_99"],
    });
    expect(h.errors.some((e) => e.includes("rt_stuck_99"))).toBe(true);
    expect(h.errors.some((e) => e.includes("EACCES audio delete"))).toBe(true);
    expect(h.errors.some((e) => e.includes("SQLITE_IOERR delete meeting"))).toBe(
      true
    );
  });

  test("H3: delayed SQLITE_BUSY failure during stop retries once after 150ms and surfaces persistent failures", async () => {
    // 1. Transient SQLITE_BUSY recovers on retry during stop -> 0 failed rows, 0 errors.
    const gateRecover = createDeferred<void>();
    let recoverAttempts = 0;
    const hRecover = createHarness({
      onTextSend: (ws, text) => {
        if (text.includes('"close"')) {
          ws.emitJson({
            type: "session.completed",
            session_id: "rt_busy_ok",
            result: { text: "Saved on retry." },
          });
        }
      },
      depsOverride: {
        dbRetryDelayMs: 150,
        insertTranscriptRow: async () => {
          recoverAttempts += 1;
          if (recoverAttempts === 1) {
            await gateRecover.promise;
            throw new Error("SQLITE_BUSY: database is locked");
          }
        },
      },
    });

    await hRecover.controller.start({
      title: "Retry Recovers",
      client: hRecover.client,
      liveModel: "cohere-transcribe",
      novaFallback: true,
      language: "en",
      meLabel: "Chi Ejimofor",
      translationMode: "off",
    });
    hRecover.sockets[0].open();
    hRecover.sockets[0].emitJson({
      type: "transcript.committed",
      text: "Saved on retry.",
    });

    const stopRecoverPromise = hRecover.controller.stop("Retry Recovers");
    await new Promise((r) => setTimeout(r, 20));
    // Trigger the delayed SQLITE_BUSY AFTER stop() is already draining!
    gateRecover.resolve();
    const resRecover = await stopRecoverPromise;

    expect(recoverAttempts).toBe(2);
    expect(resRecover.failedTranscriptCount).toBe(0);
    expect(hRecover.errors).toEqual([]);

    // 2. Persistent SQLITE_BUSY during stop fails both attempts -> surfaces via onError & failedTranscriptCount=1.
    const gateFail = createDeferred<void>();
    let failAttempts = 0;
    const hFail = createHarness({
      onTextSend: (ws, text) => {
        if (text.includes('"close"')) {
          ws.emitJson({
            type: "session.completed",
            session_id: "rt_busy_fail",
            result: { text: "Lost line." },
          });
        }
      },
      depsOverride: {
        dbRetryDelayMs: 150,
        insertTranscriptRow: async () => {
          failAttempts += 1;
          if (failAttempts === 1) {
            await gateFail.promise;
          }
          throw new Error("SQLITE_BUSY: database is locked");
        },
      },
    });

    await hFail.controller.start({
      title: "Retry Fails",
      client: hFail.client,
      liveModel: "cohere-transcribe",
      novaFallback: true,
      language: "en",
      meLabel: "Chi Ejimofor",
      translationMode: "off",
    });
    hFail.sockets[0].open();
    hFail.sockets[0].emitJson({
      type: "transcript.committed",
      text: "Lost line.",
    });

    const stopFailPromise = hFail.controller.stop("Retry Fails");
    await new Promise((r) => setTimeout(r, 20));
    // Reject the initial DB write AFTER stop() began!
    gateFail.resolve();
    const resFail = await stopFailPromise;

    expect(failAttempts).toBe(2);
    expect(resFail.failedTranscriptCount).toBe(1);
    expect(hFail.errors.some((e) => e.includes("SQLITE_BUSY"))).toBe(true);
    expect(
      hFail.errors.some((e) => e.includes("1 unsaved transcript line"))
    ).toBe(true);
  });

  test("H4: record 5s -> pause 10s -> resume -> provider turn at t=16s maps to WAV audio_start_time=6s", async () => {
    const h = createHarness({
      onTextSend: (ws, text) => {
        if (text.includes('"close"')) {
          ws.emitJson({
            type: "session.completed",
            session_id: "rt_pause_align",
            result: { text: "Before pause. After resume." },
          });
        }
      },
    });

    await h.controller.start({
      title: "Pause Alignment",
      client: h.client,
      liveModel: "cohere-transcribe-nano",
      novaFallback: true,
      language: "en",
      meLabel: "Chi Ejimofor",
      translationMode: "off",
    });

    const ws = h.sockets[0];
    ws.open();

    // Record 5.0 s (50 active frames at 0.1 s each).
    for (let i = 1; i <= 50; i += 1) {
      h.recorder.emitFrame(Number((i * 0.1).toFixed(1)), false);
    }

    // Turn before pause at provider t = 1.0 .. 3.0 -> WAV 1.0 .. 3.0.
    ws.emitJson({
      type: "transcript.committed",
      text: "Before pause.",
      speaker_turns: [
        {
          text: "Before pause.",
          speaker: "speaker_0",
          startSeconds: 1.0,
          endSeconds: 3.0,
        },
      ],
    });

    // Pause for 10.0 s (100 paused silence frames sent to keep WS alive; recordingSeconds stays 5.0).
    await h.controller.pause();
    for (let i = 0; i < 100; i += 1) {
      h.recorder.emitFrame(5.0, true);
    }
    expect(h.controller.getPausedStreamSeconds()).toBeCloseTo(10.0, 5);

    // Delayed pre-pause commit arriving while paused at provider t = 4.0 .. 4.8 stays at 4.0 .. 4.8.
    ws.emitJson({
      type: "transcript.committed",
      text: "Right before pause.",
      speaker_turns: [
        {
          text: "Right before pause.",
          speaker: "speaker_0",
          startSeconds: 4.0,
          endSeconds: 4.8,
        },
      ],
    });

    // Resume and record 2.0 s (WAV 5.0 -> 7.0; provider stream 15.0 -> 17.0).
    await h.controller.resume();
    for (let i = 1; i <= 20; i += 1) {
      h.recorder.emitFrame(Number((5.0 + i * 0.1).toFixed(1)), false);
    }

    // Turn spoken 1 s after resume arrives at provider t = 16.0 .. 17.0 -> MUST map to WAV 6.0 .. 7.0!
    ws.emitJson({
      type: "transcript.committed",
      text: "After resume.",
      speaker_turns: [
        {
          text: "After resume.",
          speaker: "speaker_1",
          startSeconds: 16.0,
          endSeconds: 17.0,
        },
      ],
    });

    await h.controller.stop("Pause Alignment");

    expect(h.committedLines.length).toBe(3);
    expect(h.committedLines[0].audio_start_time).toBeCloseTo(1.0, 4);
    expect(h.committedLines[0].audio_end_time).toBeCloseTo(3.0, 4);
    expect(h.committedLines[1].audio_start_time).toBeCloseTo(4.0, 4);
    expect(h.committedLines[1].audio_end_time).toBeCloseTo(4.8, 4);
    expect(h.committedLines[2].audio_start_time).toBeCloseTo(6.0, 4);
    expect(h.committedLines[2].audio_end_time).toBeCloseTo(7.0, 4);
  });

  test("Medium: start() and stop() rollback cleanly on error without stranding isRunning or isStopping", async () => {
    let failCreate = true;
    let failFinish = true;

    const h = createHarness({
      onTextSend: (ws, text) => {
        if (text.includes('"close"')) {
          ws.emitJson({
            type: "session.completed",
            session_id: "rt_rb",
            result: { text: "Ok" },
          });
        }
      },
      depsOverride: {
        createMeeting: async () => {
          if (failCreate) {
            failCreate = false;
            throw new Error("SQLite createMeeting boom");
          }
        },
        finishMeeting: async () => {
          if (failFinish) {
            failFinish = false;
            throw new Error("SQLite finishMeeting boom");
          }
        },
      },
    });

    // 1. Failed start() rolls back isRunning so the next start() works.
    await expect(
      h.controller.start({
        title: "Fails Create",
        client: h.client,
        liveModel: "cohere-transcribe-nano",
        novaFallback: true,
        language: "en",
        meLabel: "Chi Ejimofor",
        translationMode: "off",
      })
    ).rejects.toThrow("SQLite createMeeting boom");
    expect(h.controller.isActive()).toBe(false);

    // 2. Subsequent start() succeeds cleanly.
    await h.controller.start({
      title: "Second Start",
      client: h.client,
      liveModel: "cohere-transcribe-nano",
      novaFallback: true,
      language: "en",
      meLabel: "Chi Ejimofor",
      translationMode: "off",
    });
    expect(h.controller.isActive()).toBe(true);

    // 3. Failed recorder.stop() rolls back isStopping so a retry stop() can run.
    const origStop = h.recorder.stop.bind(h.recorder);
    let failNativeStop = true;
    h.recorder.stop = async () => {
      if (failNativeStop) {
        failNativeStop = false;
        throw new Error("Transient AudioRecord stop error");
      }
      return origStop();
    };
    await expect(h.controller.stop("Second Start")).rejects.toThrow(
      "Transient AudioRecord stop error"
    );
    expect(h.controller.isActive()).toBe(true);

    // 4. Retry stop() hits finishMeeting error after native stop -> tears down cleanly (not stranded!).
    h.sockets[0].open();
    await expect(h.controller.stop("Second Start")).rejects.toThrow(
      "SQLite finishMeeting boom"
    );
    expect(h.controller.isActive()).toBe(false);

    // 5. Controller can start a brand-new session right away!
    const rec3 = await h.controller.start({
      title: "Third Start",
      client: h.client,
      liveModel: "cohere-transcribe-nano",
      novaFallback: true,
      language: "en",
      meLabel: "Chi Ejimofor",
      translationMode: "off",
    });
    expect(rec3.meetingId).toBeTruthy();
    await h.controller.discard();
    expect(h.controller.isActive()).toBe(false);
  });

  test("C3: transmitting audio and disconnecting before session.started makes discard report remoteConfirmed=false and emit onError", async () => {
    // Case 1: discard immediately after ws1 disconnects before session.started.
    const h1 = createHarness({
      depsOverride: {
        reconnectBackoffMs: () => 500,
      },
    });

    await h1.controller.start({
      title: "Unidentified Disconnect Immediate",
      client: h1.client,
      liveModel: "cohere-transcribe-nano",
      novaFallback: true,
      language: "en",
      meLabel: "Chi Ejimofor",
      translationMode: "off",
    });

    const ws1 = h1.sockets[0];
    ws1.open();
    // Transmit audio before session.started ever arrives.
    h1.recorder.emitFrame(0.5);
    expect(ws1.sentBinary.length).toBe(1);

    // Disconnect before session.started.
    ws1.triggerClose(1006, "dropped before session.started");

    const res1 = await h1.controller.discard();
    expect(res1).toEqual({
      remoteConfirmed: false,
      pendingSessionIds: [],
    });
    expect(
      h1.errors.some((e) =>
        e.includes("Remote cleanup could not be confirmed for an earlier connection")
      )
    ).toBe(true);

    // Case 2: even if a reconnected ws2 gets session.started and confirms session.discarded,
    // the earlier unidentified connection still prevents remoteConfirmed=true!
    const h2 = createHarness({
      onTextSend: (ws, text) => {
        if (text.includes('"discard"')) {
          ws.emitJson({ type: "session.discarded", session_id: "rt_ws2_ok" });
        }
      },
      depsOverride: {
        reconnectBackoffMs: () => 25,
      },
    });

    await h2.controller.start({
      title: "Unidentified Disconnect After Reconnect",
      client: h2.client,
      liveModel: "cohere-transcribe-nano",
      novaFallback: true,
      language: "en",
      meLabel: "Chi Ejimofor",
      translationMode: "off",
    });

    const firstWs = h2.sockets[0];
    firstWs.open();
    h2.recorder.emitFrame(0.5);
    expect(firstWs.sentBinary.length).toBe(1);
    firstWs.triggerClose(1006, "dropped before session.started");

    await new Promise((r) => setTimeout(r, 50));
    expect(h2.sockets.length).toBe(2);
    const secondWs = h2.sockets[1];
    secondWs.open();
    secondWs.emitJson({
      type: "session.started",
      session_id: "rt_ws2_ok",
      model: "cohere-transcribe-nano",
    });

    const res2 = await h2.controller.discard();
    expect(res2).toEqual({
      remoteConfirmed: false,
      pendingSessionIds: [],
    });
    expect(
      h2.errors.some((e) =>
        e.includes("Remote cleanup could not be confirmed for an earlier connection")
      )
    ).toBe(true);
  });

  test("H4: stop preserves verified durationSeconds=0 from disk without falling back to recordingSeconds", async () => {
    const h = createHarness({
      onTextSend: (ws, text) => {
        if (text.includes('"close"')) {
          ws.emitJson({
            type: "session.completed",
            session_id: "rt_zero_dur",
            result: { text: "" },
          });
        }
      },
    });

    await h.controller.start({
      title: "Zero Disk Duration",
      client: h.client,
      liveModel: "cohere-transcribe-nano",
      novaFallback: true,
      language: "en",
      meLabel: "Chi Ejimofor",
      translationMode: "off",
    });

    const ws = h.sockets[0];
    ws.open();
    // Advance recordingSeconds to 4.2s, but simulate disk WAV containing 0 verified audio bytes.
    h.recorder.emitFrame(4.2);
    h.recorder.stop = async () => ({
      filePath: h.recorder.activeFilePath,
      durationSeconds: 0,
      bytesWritten: 0,
    });

    const stopped = await h.controller.stop("Zero Disk Duration");
    expect(stopped.durationSeconds).toBe(0);
    expect(h.finishedMeetings.length).toBe(1);
    expect(h.finishedMeetings[0]?.duration).toBe(0);
  });

  test("Medium: failed stop() while reconnecting reschedules reconnect timer cleanly instead of stranding", async () => {
    const h = createHarness({
      onTextSend: (ws, text) => {
        if (text.includes('"close"')) {
          ws.emitJson({
            type: "session.completed",
            session_id: "rt_reconnected_ok",
            result: { text: "Resumed cleanly." },
          });
        }
      },
      depsOverride: {
        reconnectBackoffMs: () => 40,
      },
    });

    await h.controller.start({
      title: "Reconnect Rollback",
      client: h.client,
      liveModel: "cohere-transcribe-nano",
      novaFallback: true,
      language: "en",
      meLabel: "Chi Ejimofor",
      translationMode: "off",
    });

    const ws1 = h.sockets[0];
    ws1.open();
    ws1.emitJson({
      type: "session.started",
      session_id: "rt_first",
      model: "cohere-transcribe-nano",
    });
    h.recorder.emitFrame(1.0);

    // Drop ws1 so controller enters "reconnecting" with an active reconnectTimer.
    ws1.triggerClose(1006, "network drop");
    expect(h.statuses[h.statuses.length - 1]?.status).toBe("reconnecting");

    // Trigger a failed stop() BEFORE the reconnect timer fires.
    const origStop = h.recorder.stop.bind(h.recorder);
    let shouldFailStop = true;
    h.recorder.stop = async () => {
      if (shouldFailStop) {
        shouldFailStop = false;
        throw new Error("Audio recorder thread timed out during stop");
      }
      return origStop();
    };

    await expect(h.controller.stop("Reconnect Rollback")).rejects.toThrow(
      "Audio recorder thread timed out during stop"
    );
    expect(h.controller.isActive()).toBe(true);
    expect(h.statuses[h.statuses.length - 1]?.status).toBe("reconnecting");

    // Emit another frame while waiting for the rescheduled reconnect timer.
    h.recorder.emitFrame(1.1);

    // Wait past reconnect backoff (40ms): reconnect MUST fire and open ws2!
    await new Promise((r) => setTimeout(r, 85));
    expect(h.sockets.length).toBe(2);

    const ws2 = h.sockets[1];
    ws2.open();
    expect(ws2.sentBinary.length).toBeGreaterThanOrEqual(1);
    expect(h.statuses[h.statuses.length - 1]?.status).toBe("live");

    ws2.emitJson({
      type: "transcript.committed",
      text: "Resumed cleanly.",
      speaker_turns: [
        {
          text: "Resumed cleanly.",
          speaker: "speaker_0",
          startSeconds: 0.0,
          endSeconds: 1.0,
        },
      ],
    });

    const finalResult = await h.controller.stop("Reconnect Rollback");
    expect(finalResult.failedTranscriptCount).toBe(0);
    expect(h.committedLines.map((r) => r.transcript)).toEqual([
      "Resumed cleanly.",
    ]);
  });

  test("Medium: connecting socket that closes before opening during failed stop() is cleaned up and reschedules reconnect", async () => {
    const h = createHarness({
      onTextSend: (ws, text) => {
        if (text.includes('"close"')) {
          ws.emitJson({
            type: "session.completed",
            session_id: "rt_reconnected_after_preopen_close",
            result: { text: "Recovered after pre-open close." },
          });
        }
      },
      depsOverride: {
        reconnectBackoffMs: () => 40,
      },
    });

    await h.controller.start({
      title: "Pre-Open Close During Failed Stop",
      client: h.client,
      liveModel: "cohere-transcribe-nano",
      novaFallback: true,
      language: "en",
      meLabel: "Chi Ejimofor",
      translationMode: "off",
    });

    // ws1 is STILL connecting (ws1.open() has NOT been called yet!).
    const ws1 = h.sockets[0];
    expect(ws1.readyState).toBe(0);
    h.recorder.emitFrame(0.5);

    // Trigger stop() whose native recorder.stop() rejects AFTER ws1 closes before ever opening.
    const origStop = h.recorder.stop.bind(h.recorder);
    let failOnce = true;
    h.recorder.stop = async () => {
      if (failOnce) {
        failOnce = false;
        // Close connecting ws1 while isStopping=true and wsHadOpened=false!
        ws1.triggerClose(1006, "handshake failed during stop");
        throw new Error("Audio recorder stop failed");
      }
      return origStop();
    };

    await expect(
      h.controller.stop("Pre-Open Close During Failed Stop")
    ).rejects.toThrow("Audio recorder stop failed");

    // Must NOT be stranded in "connecting" with dead ws1 and null reconnectTimer!
    expect(h.controller.isActive()).toBe(true);
    expect(h.statuses[h.statuses.length - 1]?.status).toBe("reconnecting");

    // Wait past reconnect backoff (40ms): reconnect MUST fire and open ws2!
    await new Promise((r) => setTimeout(r, 85));
    expect(h.sockets.length).toBe(2);

    const ws2 = h.sockets[1];
    ws2.open();
    expect(h.statuses[h.statuses.length - 1]?.status).toBe("live");
    expect(ws2.sentBinary.length).toBeGreaterThanOrEqual(1);

    ws2.emitJson({
      type: "transcript.committed",
      text: "Recovered after pre-open close.",
      speaker_turns: [
        {
          text: "Recovered after pre-open close.",
          speaker: "speaker_0",
          startSeconds: 0.0,
          endSeconds: 0.5,
        },
      ],
    });

    const finalResult = await h.controller.stop(
      "Pre-Open Close During Failed Stop"
    );
    expect(finalResult.failedTranscriptCount).toBe(0);
    expect(h.committedLines.map((r) => r.transcript)).toEqual([
      "Recovered after pre-open close.",
    ]);
  });
});
