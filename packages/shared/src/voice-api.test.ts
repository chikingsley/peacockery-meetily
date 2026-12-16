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

    expect(() =>
      buildRealtimeUrl("https://voice-lab.peacockery.studio", {
        model: "cohere-transcribe",
        diarize: true,
      })
    ).toThrow(/does not support live speaker labels/i);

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
    expect(CURATED_LIVE_MODELS[2]?.id).toBe("cohere-transcribe");
    expect(CURATED_LIVE_MODELS[2]?.shortLabel).toBe("Cohere 2.0");

    expect(() =>
      buildRealtimeUrl("https://voice-lab.peacockery.studio", {
        model: "cohere-transcribe-nano",
        diarize: true,
      })
    ).toThrow(/does not support live speaker labels/i);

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
});
