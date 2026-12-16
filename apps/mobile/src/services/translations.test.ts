import { describe, expect, test } from "bun:test";
import { VoiceApiClient } from "@peacockery-meetily/shared";

import {
  LiveInterimTranslator,
  type InterimTranslationItem,
} from "./live-interim-translator";

describe("LiveInterimTranslator", () => {
  test("debounces mid-sentence interim captions and clears on reset", async () => {
    let calls = 0;
    const mockFetch: typeof fetch = (async (_url, init) => {
      calls += 1;
      const body = JSON.parse(String(init?.body)) as {
        text: string;
        target_lang: string;
      };
      return new Response(
        JSON.stringify({
          model: "translate-gemma",
          text: `${body.target_lang}:${body.text}`,
        }),
        { status: 200 }
      );
    }) as typeof fetch;

    const client = new VoiceApiClient({
      baseUrl: "https://voice-lab.peacockery.studio",
      apiKey: "pv_lab_testkey",
      fetchImpl: mockFetch,
    });

    const emitted: InterimTranslationItem[][] = [];
    const translator = new LiveInterimTranslator((items) => {
      emitted.push(items);
    });

    // Trigger >= 5 spoken words so debounce runs fast (~150ms when elapsed >= 900ms).
    translator.update(
      client,
      "Please send the updated quote before Friday morning",
      "zh-TW",
      true
    );

    await new Promise((r) => setTimeout(r, 300));
    expect(calls).toBe(1);
    expect(emitted[emitted.length - 1]).toEqual([
      {
        targetLang: "zh-TW",
        text: "zh-TW:Please send the updated quote before Friday morning",
      },
    ]);

    translator.reset();
    expect(emitted[emitted.length - 1]).toEqual([]);
  });

  test("does nothing when disabled or mode is off", async () => {
    let calls = 0;
    const client = new VoiceApiClient({
      baseUrl: "https://voice-lab.peacockery.studio",
      apiKey: "pv_lab_testkey",
      fetchImpl: (async () => {
        calls += 1;
        return new Response(JSON.stringify({ text: "x" }), { status: 200 });
      }) as unknown as typeof fetch,
    });

    const emitted: InterimTranslationItem[][] = [];
    const translator = new LiveInterimTranslator((items) => emitted.push(items));
    translator.update(client, "Hello team how are you doing today", "off", true);
    translator.update(client, "Hello team how are you doing today", "both", false);
    await new Promise((r) => setTimeout(r, 200));
    expect(calls).toBe(0);
  });
});
