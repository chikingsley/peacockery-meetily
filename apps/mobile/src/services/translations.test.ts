import { describe, expect, test } from "bun:test";
import {
  VoiceApiClient,
  type CaptionTranslationRequest,
} from "@peacockery-meetily/shared";

import {
  LiveInterimTranslator,
  type InterimTranslationItem,
} from "./live-interim-translator";
import { TranslationMemoryCache } from "./translation-cache";
import {
  clearLiveTranslationsForMeeting,
  getMemoryCachedTranslation,
  isMeetingDiscarded,
  rememberLiveInterimTranslation,
  rememberTranslatedCaption,
} from "./translations-core";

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

  test("H6: TranslationMemoryCache evicts discarded meeting captions by source text", () => {
    const cache = new TranslationMemoryCache();
    cache.rememberUseful(
      { sourceLang: "en", targetLang: "zh-TW", sourceText: "Secret project update." },
      "機密專案更新。"
    );
    cache.rememberUseful(
      { sourceLang: "en", targetLang: "zh-TW", sourceText: "Keep this caption." },
      "保留這個字幕。"
    );

    cache.deleteBySourceTexts(["Secret project update."]);

    expect(
      cache.get({
        sourceLang: "en",
        targetLang: "zh-TW",
        sourceText: "Secret project update.",
      })
    ).toBeUndefined();
    expect(
      cache.get({
        sourceLang: "en",
        targetLang: "zh-TW",
        sourceText: "Secret project update",
      })
    ).toBeUndefined();
    expect(
      cache.get({
        sourceLang: "en",
        targetLang: "zh-TW",
        sourceText: "Keep this caption.",
      })
    ).toBe("保留這個字幕。");
  });

  test("H3 + H6: late in-flight interim translation resolving after discard never pollutes memoryCache", async () => {
    let releaseFetch!: () => void;
    let fetchStarted!: () => void;
    const fetchStartedPromise = new Promise<void>((resolve) => {
      fetchStarted = resolve;
    });
    const fetchGate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });

    // Mock fetch intentionally ignores AbortSignal to verify that even if a late
    // interim HTTP response resolves after discard clears activeMeetingId, cache stays clean.
    const lateFetch: typeof fetch = (async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { text: string };
      fetchStarted();
      await fetchGate;
      return new Response(
        JSON.stringify({
          model: "tencent/hy-mt2-1.8b",
          text: `機密翻譯：${body.text}`,
        }),
        { status: 200 }
      );
    }) as typeof fetch;

    const client = new VoiceApiClient({
      baseUrl: "https://voice-lab.peacockery.studio",
      apiKey: "pv_lab_testkey",
      fetchImpl: lateFetch,
    });

    const discardedId = `mtg_discard_race_${Date.now()}`;
    const sourceText = "Confidential merger terms must stay private";
    const req: CaptionTranslationRequest = {
      sourceLang: "en",
      targetLang: "zh-TW",
      sourceText,
    };

    let activeMeetingId: string | null = discardedId;
    const resolvedMeetings: (string | null)[] = [];
    const translator = new LiveInterimTranslator(
      () => {},
      (resolvedReq, translated, meetingId) => {
        resolvedMeetings.push(meetingId);
        rememberLiveInterimTranslation({
          req: resolvedReq,
          translated,
          meetingId,
          activeMeetingId,
        });
      }
    );

    translator.update(client, sourceText, "zh-TW", true, discardedId);
    await fetchStartedPromise;

    // Discard happens while the interim translation request is still in flight
    // (before translator.reset() even runs, and with activeMeetingId now null).
    activeMeetingId = null;
    clearLiveTranslationsForMeeting(discardedId, []);
    expect(isMeetingDiscarded(discardedId)).toBe(true);

    // Late response resolves now.
    releaseFetch();
    await new Promise((r) => setTimeout(r, 40));

    expect(resolvedMeetings).toEqual([discardedId]);
    expect(getMemoryCachedTranslation(req)).toBeUndefined();

    // Direct rememberTranslatedCaption for a discarded meeting must also be rejected.
    rememberTranslatedCaption(req, "不應該被快取", discardedId);
    expect(getMemoryCachedTranslation(req)).toBeUndefined();

    // Undefined/null meetingId or mismatched activeMeetingId must never cache via interim guard.
    expect(
      rememberLiveInterimTranslation({
        req,
        translated: "不應該被快取",
        meetingId: null,
        activeMeetingId: null,
      })
    ).toBe(false);
    expect(
      rememberLiveInterimTranslation({
        req,
        translated: "不應該被快取",
        meetingId: "mtg_old_session",
        activeMeetingId: "mtg_new_session",
      })
    ).toBe(false);
    expect(getMemoryCachedTranslation(req)).toBeUndefined();

    // Legitimate active non-discarded meeting caches normally and evicts on discard.
    const validId = `mtg_valid_${Date.now()}`;
    activeMeetingId = validId;
    const validReq: CaptionTranslationRequest = {
      sourceLang: "en",
      targetLang: "zh-TW",
      sourceText: "Active session caption works cleanly",
    };
    expect(
      rememberLiveInterimTranslation({
        req: validReq,
        translated: "進行中的會議字幕正常運作",
        meetingId: validId,
        activeMeetingId,
      })
    ).toBe(true);
    expect(getMemoryCachedTranslation(validReq)).toBe(
      "進行中的會議字幕正常運作"
    );

    clearLiveTranslationsForMeeting(validId);
    expect(getMemoryCachedTranslation(validReq)).toBeUndefined();
    translator.reset();
  });
});
