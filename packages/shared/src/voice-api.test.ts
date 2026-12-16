import { describe, expect, test } from "bun:test";

import {
  buildRealtimeUrl,
  CURATED_LIVE_MODELS,
  maskApiKey,
  redeemActivationCode,
  VoiceApiClient,
  type WebSocketLike,
} from "./voice-api";

describe("voice-api", () => {
  test("masks API keys safely", () => {
    expect(maskApiKey("pv_lab_0123456789abcdef0123")).toBe("pv_lab_…0123");
    expect(maskApiKey("pv_lab_short")).toBe("pv_lab_…");
    expect(maskApiKey("")).toBe("");
  });

  test("builds realtime URLs enforcing model-specific query params", () => {
    const scribeUrl = buildRealtimeUrl("https://voice-lab.peacockery.studio", {
      model: "elevenlabs-scribe_v3",
      diarize: true,
      language: "auto",
      keyterms: ["Cica-Huntek", "Cica-Huntek", "Netask"],
    });
    expect(scribeUrl).toBe(
      "wss://voice-lab.peacockery.studio/v1/realtime?model=elevenlabs-scribe_v3&encoding=linear16&sample_rate=16000&diarize=true&keyterm=Cica-Huntek&keyterm=Netask"
    );

    const cohereDiarizedUrl = buildRealtimeUrl(
      "https://voice-lab.peacockery.studio",
      {
        model: "cohere-transcribe",
        diarize: true,
        language: "en",
      }
    );
    expect(cohereDiarizedUrl).toBe(
      "wss://voice-lab.peacockery.studio/v1/realtime?model=cohere-transcribe&encoding=linear16&sample_rate=16000&language=en&diarize=true"
    );

    const cohereUrl = buildRealtimeUrl("https://voice-lab.peacockery.studio", {
      model: "cohere-transcribe",
      diarize: false,
      language: "en",
    });
    expect(cohereUrl).toBe(
      "wss://voice-lab.peacockery.studio/v1/realtime?model=cohere-transcribe&encoding=linear16&sample_rate=16000&language=en"
    );

    expect(CURATED_LIVE_MODELS[1]?.id).toBe("cohere-transcribe-nano");
    expect(CURATED_LIVE_MODELS[1]?.shortLabel).toBe("Cohere Nano");
    expect(CURATED_LIVE_MODELS[1]?.supportsDiarization).toBe(true);
    expect(CURATED_LIVE_MODELS[1]?.note).toBe(
      "450M on GMK; fastest free live captions with live speaker labels"
    );
    expect(CURATED_LIVE_MODELS[2]?.id).toBe("cohere-transcribe");
    expect(CURATED_LIVE_MODELS[2]?.shortLabel).toBe("Cohere 2.0");
    expect(CURATED_LIVE_MODELS[2]?.supportsDiarization).toBe(true);
    expect(CURATED_LIVE_MODELS[2]?.note).toBe(
      "2B on GMK; highest free accuracy with live speaker labels"
    );

    const nanoDiarizedUrl = buildRealtimeUrl(
      "https://voice-lab.peacockery.studio",
      {
        model: "cohere-transcribe-nano",
        diarize: true,
      }
    );
    expect(nanoDiarizedUrl).toBe(
      "wss://voice-lab.peacockery.studio/v1/realtime?model=cohere-transcribe-nano&encoding=linear16&sample_rate=16000&diarize=true"
    );

    const nanoUrl = buildRealtimeUrl("https://voice-lab.peacockery.studio", {
      model: "cohere-transcribe-nano",
      diarize: false,
    });
    expect(nanoUrl).toBe(
      "wss://voice-lab.peacockery.studio/v1/realtime?model=cohere-transcribe-nano&encoding=linear16&sample_rate=16000"
    );
  });

  test("redeems 8-digit activation code and validates returned host + key prefix", async () => {
    const mockFetch: typeof fetch = (async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        code: string;
        installation: string;
      };
      expect(body.code).toBe("12345678");
      return new Response(
        JSON.stringify({
          version: 1,
          recipient: "Chi Ejimofor",
          base_url: "https://voice-lab.peacockery.studio",
          api_key: "pv_lab_testkey_0123456789",
        }),
        { status: 200 }
      );
    }) as typeof fetch;

    const result = await redeemActivationCode(
      "1234 5678",
      "12345678-1234-1234-1234-1234567890ab",
      { fetchImpl: mockFetch }
    );
    expect(result.recipient).toBe("Chi Ejimofor");
    expect(result.base_url).toBe("https://voice-lab.peacockery.studio");

    const badHostFetch: typeof fetch = (async () =>
      new Response(
        JSON.stringify({
          version: 1,
          recipient: "Bad",
          base_url: "https://evil.example",
          api_key: "pv_lab_123",
        }),
        { status: 200 }
      )) as typeof fetch;

    await expect(
      redeemActivationCode("12345678", "12345678-1234-1234-1234-1234567890ab", {
        fetchImpl: badHostFetch,
      })
    ).rejects.toThrow(/personal Peacockery Voice access/i);
  });

  test("translates long captions in chunks, calls voiceprints & text endpoints, and handles realtime lifecycle", async () => {
    const calls: { url: string; method?: string; body?: unknown }[] = [];
    const mockFetch: typeof fetch = (async (input, init) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, method: init?.method, body });

      if (url.endsWith("/v1/text/translate")) {
        return new Response(
          JSON.stringify({ model: "translate-gemma", text: "翻譯結果。" }),
          { status: 200 }
        );
      }
      if (url.endsWith("/v1/voiceprints/identify")) {
        return new Response(
          JSON.stringify({
            model: "wespeaker-samresnet100-vb2",
            embedding_dim: 256,
            processing_s: 0.4,
            speakers: [
              {
                speaker: "Speaker 1",
                matched_label: "Chi Ejimofor",
                score: 0.78,
                margin: 0.21,
                tier: "auto",
                candidates: [{ label: "Chi Ejimofor", score: 0.78 }],
                speech_seconds: 14.2,
                windows_used: 5,
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/v1/text")) {
        return new Response(
          JSON.stringify({
            text: "## Summary\nAll good.",
            model: "google-gemini-3.8-flash",
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    let sentPayloads: (string | ArrayBuffer | ArrayBufferView)[] = [];
    let capturedHeaders: Record<string, string> = {};
    let wsInstance: WebSocketLike | null = null;

    const client = new VoiceApiClient({
      baseUrl: "https://voice-lab.peacockery.studio",
      apiKey: "pv_lab_secret_test_key",
      fetchImpl: mockFetch,
      webSocketFactory: (_url, headers) => {
        capturedHeaders = headers;
        wsInstance = {
          readyState: 1,
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
          send(data) {
            sentPayloads.push(data);
            if (typeof data === "string" && data.includes('"close"')) {
              this.onmessage?.({
                data: JSON.stringify({
                  type: "session.completed",
                  session_id: "rt_123",
                  result: { text: "Done" },
                }),
              });
            }
          },
          close() {
            // noop
          },
        };
        return wsInstance;
      },
    });

    const translated = await client.translateCaption("en", "zh-TW", "Hello team.");
    expect(translated).toBe("翻譯結果。");

    const idResp = await client.identifyVoiceprints({
      audio_base64: "AAAA",
      voiceprints: [],
    });
    expect(idResp.speakers[0].matched_label).toBe("Chi Ejimofor");

    const summary = await client.generateText({
      model: "google-gemini-3.8-flash",
      messages: [{ role: "user", content: "Summarize" }],
    });
    expect(summary.text).toContain("Summary");

    const receivedTypes: string[] = [];
    const conn = client.openRealtime(
      { model: "elevenlabs-scribe_v3", diarize: true, clientSessionId: "m1" },
      { onEvent: (e) => receivedTypes.push(e.type) }
    );
    expect(capturedHeaders.authorization).toBe("Bearer pv_lab_secret_test_key");
    expect(capturedHeaders["x-peacockery-client-session-id"]).toBe("m1");

    expect(conn.sendPcm(new Uint8Array(3200))).toBe(true);
    expect(conn.bytesSent()).toBe(3200);

    const terminal = await conn.finish(1000);
    expect(terminal?.type).toBe("session.completed");
    expect(receivedTypes).toContain("session.completed");
    expect(sentPayloads.length).toBe(2);
    expect(calls.length).toBe(3);
  });

  test("realtime discard sends discard control frame, awaits session.discarded, and cleans up listeners", async () => {
    const sent: string[] = [];
    let closedCount = 0;
    let wsRef: WebSocketLike | null = null;

    const client = new VoiceApiClient({
      baseUrl: "https://voice-lab.peacockery.studio",
      apiKey: "pv_lab_secret_test_key",
      webSocketFactory: () => {
        wsRef = {
          readyState: 1,
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
          send(data) {
            if (typeof data === "string") {
              sent.push(data);
              if (data.includes('"discard"')) {
                this.onmessage?.({
                  data: JSON.stringify({
                    type: "session.discarded",
                    session_id: "rt_disc",
                  }),
                });
              }
            }
          },
          close() {
            closedCount += 1;
          },
        };
        return wsRef;
      },
    });

    const events: string[] = [];
    const conn = client.openRealtime(
      { model: "cohere-transcribe-nano", diarize: true },
      { onEvent: (ev) => events.push(ev.type) }
    );

    const discardRes = await conn.discard(1_000);
    expect(discardRes).toEqual({ confirmed: true });
    expect(sent).toEqual([JSON.stringify({ type: "discard" })]);
    expect(events).toEqual(["session.discarded"]);
    expect(closedCount).toBe(1);
    expect(conn.isOpen()).toBe(false);
    expect(wsRef!.onmessage).toBeNull();
    expect(wsRef!.onclose).toBeNull();
    expect(wsRef!.onerror).toBeNull();
  });

  test("realtime discard returns confirmed:false on timeout, ordinary close, send failure, or closed socket", async () => {
    let wsRef: WebSocketLike | null = null;
    const closeReasons: (string | undefined)[] = [];
    let mode: "timeout" | "close" | "throw" = "timeout";

    const client = new VoiceApiClient({
      baseUrl: "https://voice-lab.peacockery.studio",
      apiKey: "pv_lab_secret_test_key",
      webSocketFactory: () => {
        wsRef = {
          readyState: 1,
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
          send() {
            if (mode === "close") {
              this.readyState = 3;
              this.onclose?.({ code: 1000, reason: "ordinary close" });
            } else if (mode === "throw") {
              throw new Error("socket write failed");
            }
          },
          close(_code, reason) {
            closeReasons.push(reason);
          },
        };
        return wsRef;
      },
    });

    mode = "timeout";
    const conn1 = client.openRealtime(
      { model: "cohere-transcribe-nano", diarize: true },
      { onEvent: () => {} }
    );
    expect(await conn1.discard(30)).toEqual({ confirmed: false });
    expect(closeReasons).toEqual(["discard"]);
    expect(wsRef!.onmessage).toBeNull();

    mode = "close";
    const connClose = client.openRealtime(
      { model: "cohere-transcribe-nano", diarize: true },
      { onEvent: () => {} }
    );
    expect(await connClose.discard(200)).toEqual({ confirmed: false });

    mode = "throw";
    const connThrow = client.openRealtime(
      { model: "cohere-transcribe-nano", diarize: true },
      { onEvent: () => {} }
    );
    expect(await connThrow.discard(200)).toEqual({ confirmed: false });
    // Calling discard again on already closed socket also returns confirmed:false.
    expect(await connThrow.discard(200)).toEqual({ confirmed: false });

    mode = "timeout";
    const conn2 = client.openRealtime(
      { model: "cohere-transcribe", diarize: true },
      { onEvent: () => {} }
    );
    const result = await conn2.finish(30);
    expect(result).toBeNull();
    expect(closeReasons[closeReasons.length - 1]).toBe("done");
    expect(wsRef!.onmessage).toBeNull();
  });

  test("deleteRealtimeSession sends DELETE /v1/realtime/sessions/{id} and handles 200/204/errors", async () => {
    const requests: { url: string; method?: string }[] = [];
    const mockFetch: typeof fetch = (async (input, init) => {
      const url = String(input);
      requests.push({ url, method: init?.method });
      if (url.endsWith("/rt_ok")) {
        return new Response(JSON.stringify({ deleted: true }), { status: 200 });
      }
      if (url.endsWith("/rt_false")) {
        return new Response(JSON.stringify({ deleted: false }), { status: 200 });
      }
      if (url.endsWith("/rt_204")) {
        return new Response(null, { status: 204 });
      }
      return new Response(JSON.stringify({ error: "server failure" }), {
        status: 500,
      });
    }) as typeof fetch;

    const client = new VoiceApiClient({
      baseUrl: "https://voice-lab.peacockery.studio",
      apiKey: "pv_lab_secret_test_key",
      fetchImpl: mockFetch,
    });

    expect(await client.deleteRealtimeSession("rt_ok")).toEqual({
      deleted: true,
    });
    expect(await client.deleteRealtimeSession("rt_false")).toEqual({
      deleted: false,
    });
    expect(await client.deleteRealtimeSession("rt_204")).toEqual({
      deleted: true,
    });
    await expect(client.deleteRealtimeSession("rt_err")).rejects.toThrow(
      /server failure/i
    );
    expect(requests.map((r) => [r.method, r.url])).toEqual([
      ["DELETE", "https://voice-lab.peacockery.studio/v1/realtime/sessions/rt_ok"],
      ["DELETE", "https://voice-lab.peacockery.studio/v1/realtime/sessions/rt_false"],
      ["DELETE", "https://voice-lab.peacockery.studio/v1/realtime/sessions/rt_204"],
      ["DELETE", "https://voice-lab.peacockery.studio/v1/realtime/sessions/rt_err"],
    ]);
  });
});
