import { describe, expect, test } from "bun:test";
import { VoiceApiClient } from "@peacockery-meetily/shared";

import {
  LiveInterimTranslator,
  type InterimTranslationItem,
} from "./live-interim-translator";
import { TranslationMemoryCache } from "./translation-cache";

describe("LiveInterimTranslator & TranslationMemoryCache", () => {
  test("streams mid-sentence interim captions rapidly without dropping in-flight results", async () => {
    let calls = 0;
    const mockFetch: typeof fetch = (async (_url, init) => {
      calls += 1;
      const body = JSON.parse(String(init?.body)) as {
        text: string;
        target_lang: string;
      };
      await new Promise((r) => setTimeout(r, 90));
      return new Response(
        JSON.stringify({
          model: "tencent/hy-mt2-1.8b",
          text: `翻譯：${body.text}`,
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
    const cache = new TranslationMemoryCache();
    const translator = new LiveInterimTranslator(
      (items) => emitted.push(items),
      (req, text) => cache.rememberUseful(req, text)
    );

    // First request fires at 40ms once >= 2 words arrive; response lands around ~130ms.
    translator.update(client, "Please send", "zh-TW", true);
    await new Promise((r) => setTimeout(r, 70));
    translator.update(client, "Please send the updated quote", "zh-TW", true);
    await new Promise((r) => setTimeout(r, 110));

    // First in-flight response must have rendered even though newer words arrived!
    expect(emitted.length).toBeGreaterThanOrEqual(1);
    expect(emitted[0]).toEqual([
      { targetLang: "zh-TW", text: "翻譯：Please send" },
    ]);

    translator.update(
      client,
      "Please send the updated quote before Friday",
      "zh-TW",
      true
    );
    await new Promise((r) => setTimeout(r, 340));
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(emitted[emitted.length - 1]).toEqual([
      {
        targetLang: "zh-TW",
        text: "翻譯：Please send the updated quote before Friday",
      },
    ]);

    // When the turn commits with newly appended terminal punctuation, cache hits at 0ms!
    const committedHit = cache.get({
      sourceLang: "en",
      targetLang: "zh-TW",
      sourceText: "Please send the updated quote before Friday.",
    });
    expect(committedHit).toBe(
      "翻譯：Please send the updated quote before Friday"
    );

    translator.reset();
    expect(emitted[emitted.length - 1]).toEqual([]);
  });

  test("reuses memory cache at 0ms across trailing English and CJK punctuation variations", () => {
    const cache = new TranslationMemoryCache();
    cache.rememberUseful(
      { sourceLang: "en", targetLang: "zh-TW", sourceText: "Let us ship today" },
      "我們今天就出貨"
    );

    expect(
      cache.get({
        sourceLang: "en",
        targetLang: "zh-TW",
        sourceText: "Let us ship today.",
      })
    ).toBe("我們今天就出貨");
    expect(
      cache.get({
        sourceLang: "en",
        targetLang: "zh-TW",
        sourceText: "Let us ship today!",
      })
    ).toBe("我們今天就出貨");
    expect(
      cache.get({
        sourceLang: "en",
        targetLang: "zh-TW",
        sourceText: "Let us ship today,",
      })
    ).toBe("我們今天就出貨");

    cache.rememberUseful(
      { sourceLang: "zh", targetLang: "en", sourceText: "請問什麼時候交貨" },
      "When is the delivery?"
    );
    expect(
      cache.get({
        sourceLang: "zh",
        targetLang: "en",
        sourceText: "請問什麼時候交貨？",
      })
    ).toBe("When is the delivery?");
  });

  test("ignores untranslated verbatim echoes from MT model", async () => {
    const echoFetch: typeof fetch = (async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { text: string };
      return new Response(JSON.stringify({ text: body.text }), { status: 200 });
    }) as typeof fetch;

    const client = new VoiceApiClient({
      baseUrl: "https://voice-lab.peacockery.studio",
      apiKey: "pv_lab_testkey",
      fetchImpl: echoFetch,
    });

    const emitted: InterimTranslationItem[][] = [];
    const translator = new LiveInterimTranslator((items) => emitted.push(items));
    translator.update(
      client,
      "Oh, some of this isn't translating right.",
      "zh-TW",
      true
    );
    await new Promise((r) => setTimeout(r, 150));
    expect(emitted).toEqual([]);
  });

  test("does nothing when disabled or mode is off", async () => {
    let calls = 0;
    const client = new VoiceApiClient({
      baseUrl: "https://voice-lab.peacockery.studio",
      apiKey: "pv_lab_testkey",
      fetchImpl: (async () => {
        calls += 1;
        return new Response(JSON.stringify({ text: "你好" }), { status: 200 });
      }) as unknown as typeof fetch,
    });

    const emitted: InterimTranslationItem[][] = [];
    const translator = new LiveInterimTranslator((items) => emitted.push(items));
    translator.update(client, "Hello team how are you doing today", "off", true);
    translator.update(client, "Hello team how are you doing today", "both", false);
    await new Promise((r) => setTimeout(r, 140));
    expect(calls).toBe(0);
  });
});
