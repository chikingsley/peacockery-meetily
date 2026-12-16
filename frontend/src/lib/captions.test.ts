import { afterEach, beforeEach, expect, test } from "bun:test";

import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { z } from "zod";

import {
  CAPTION_TRANSLATION_MODE_STORAGE_KEY,
  captionCacheKey,
  captionLanguage,
  captionSource,
  englishCaption,
  englishSource,
  getCachedCaptionTranslation,
  getCaptionTranslationMode,
  hasEnglishSpeech,
  planCaptionTranslations,
  readStoredCaptionTranslationMode,
  requestCaptionTranslation,
  resetCaptionTranslationState,
  setCaptionTranslationMode,
  translateCaptions,
} from "./captions";

const translatePayloadSchema = z.object({
  language: z.string(),
  targetLanguage: z.enum(["en", "zh-TW"]),
  text: z.string(),
});

const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");

const previousLocalStorage = Object.getOwnPropertyDescriptor(
  globalThis,
  "localStorage"
);

function installMockStorage() {
  const store = new Map<string, string>();

  const storage: Storage = {
    clear: () => {
      store.clear();
    },
    getItem: (key: string) => store.get(key) ?? null,
    key: (index: number) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
  };

  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {},
  });
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: storage,
  });

  return store;
}

function restoreGlobals() {
  if (previousWindow) {
    Object.defineProperty(globalThis, "window", previousWindow);
  } else {
    Reflect.deleteProperty(globalThis, "window");
  }

  if (previousLocalStorage) {
    Object.defineProperty(globalThis, "localStorage", previousLocalStorage);
  } else {
    Reflect.deleteProperty(globalThis, "localStorage");
  }
}

beforeEach(() => {
  resetCaptionTranslationState();
  installMockStorage();
});

afterEach(() => {
  clearMocks();
  resetCaptionTranslationState();
  restoreGlobals();
});

test("Chinese turns keep Latin part numbers and share one translation across views", async () => {
  const text = "Schedule 40 的配件。";
  const requests: z.infer<typeof translatePayloadSchema>[] = [];

  mockIPC((_cmd, args) => {
    requests.push(translatePayloadSchema.parse(args));

    return "Schedule 40 fittings.";
  });

  const live = englishCaption(text, true);
  const replay = englishCaption(text, false);

  expect(replay).toBe(live);
  expect(await replay).toBe("Schedule 40 fittings.");
  expect(requests).toEqual([{ language: "zh", targetLanguage: "en", text }]);
  expect(englishCaption("Please quote Schedule 40.", true)).toBeNull();
  expect(captionLanguage("見積もり")).toBe("ja");
  expect(captionLanguage("견적")).toBe("ko");
});

test("mixed turns extract Chinese and English sentences cleanly without misrouting part numbers", () => {
  expect(captionSource("[软件铃声] Hello, Jerry.")).toBe("[软件铃声]");
  expect(captionSource("你好。You're muted.")).toBe("你好。");
  expect(captionSource("Hello! 请确认 Schedule 40 的配件。")).toBe(
    "请确认 Schedule 40 的配件。"
  );

  expect(englishSource("Hey Luke, can you hear us?")).toBe(
    "Hey Luke, can you hear us?"
  );
  expect(englishSource("[laughter]")).toBe("");
  expect(englishSource("[music] Hey Luke, can you hear us?")).toBe(
    "Hey Luke, can you hear us?"
  );
  expect(englishSource("你好，請問報價是多少？")).toBe("");
  expect(englishSource("Schedule 40 的配件。")).toBe("");
  expect(englishSource("请确认 Schedule 40 的配件。")).toBe("");
  expect(englishSource("[软件铃声] Hello, Jerry.")).toBe("Hello, Jerry.");
  expect(englishSource("你好。You're muted.")).toBe("You're muted.");
  expect(englishSource("Hello! 请确认 Schedule 40 的配件。")).toBe("Hello!");

  expect(hasEnglishSpeech("[laughter]")).toBe(false);
  expect(hasEnglishSpeech("你好")).toBe(false);
  expect(hasEnglishSpeech("Hey Luke, can you hear us?")).toBe(true);
});

test("routing plans cover en, zh-TW, both, and off modes including bilingual turns", () => {
  expect(planCaptionTranslations("Hey Luke, can you hear us?", "off")).toEqual(
    []
  );
  expect(planCaptionTranslations("你好。", "off")).toEqual([]);

  expect(planCaptionTranslations("Hey Luke, can you hear us?", "en")).toEqual(
    []
  );
  expect(planCaptionTranslations("你好。", "en")).toEqual([
    { sourceLang: "zh", sourceText: "你好。", targetLang: "en" },
  ]);

  expect(planCaptionTranslations("你好。", "zh-TW")).toEqual([]);
  expect(planCaptionTranslations("Schedule 40 的配件。", "zh-TW")).toEqual([]);
  expect(
    planCaptionTranslations("Hey Luke, can you hear us?", "zh-TW")
  ).toEqual([
    {
      sourceLang: "en",
      sourceText: "Hey Luke, can you hear us?",
      targetLang: "zh-TW",
    },
  ]);

  expect(planCaptionTranslations("你好。", "both")).toEqual([
    { sourceLang: "zh", sourceText: "你好。", targetLang: "en" },
  ]);
  expect(planCaptionTranslations("Hey Luke, can you hear us?", "both")).toEqual(
    [
      {
        sourceLang: "en",
        sourceText: "Hey Luke, can you hear us?",
        targetLang: "zh-TW",
      },
    ]
  );
  expect(planCaptionTranslations("你好。You're muted.", "both")).toEqual([
    { sourceLang: "zh", sourceText: "你好。", targetLang: "en" },
    { sourceLang: "en", sourceText: "You're muted.", targetLang: "zh-TW" },
  ]);
  expect(
    planCaptionTranslations("Hello! 请确认 Schedule 40 的配件。", "both")
  ).toEqual([
    {
      sourceLang: "zh",
      sourceText: "请确认 Schedule 40 的配件。",
      targetLang: "en",
    },
    { sourceLang: "en", sourceText: "Hello!", targetLang: "zh-TW" },
  ]);
});

test("in-memory cache isolates target languages and translates mixed bilingual turns in both mode", async () => {
  const requests: z.infer<typeof translatePayloadSchema>[] = [];

  mockIPC((_cmd, args) => {
    const payload = translatePayloadSchema.parse(args);

    requests.push(payload);

    if (payload.targetLanguage === "zh-TW") {
      return `繁中:${payload.text}`;
    }

    return `EN:${payload.text}`;
  });

  // Same sourceLang + sourceText cached independently for "en" vs "zh-TW".
  const toEnReq = {
    sourceLang: "en",
    sourceText: "Valve",
    targetLang: "en" as const,
  };

  const toZhReq = {
    sourceLang: "en",
    sourceText: "Valve",
    targetLang: "zh-TW" as const,
  };

  expect(captionCacheKey(toEnReq)).toBe("en:en:Valve");
  expect(captionCacheKey(toZhReq)).toBe("zh-TW:en:Valve");

  const [enRes, zhRes] = await Promise.all([
    requestCaptionTranslation(toEnReq, true),
    requestCaptionTranslation(toZhReq, true),
  ]);

  expect(enRes).toBe("EN:Valve");
  expect(zhRes).toBe("繁中:Valve");
  expect(getCachedCaptionTranslation(toEnReq)).toBe("EN:Valve");
  expect(getCachedCaptionTranslation(toZhReq)).toBe("繁中:Valve");

  // Mixed bilingual turn in "both" mode produces 2 translations.
  const mixed = translateCaptions("你好。You're muted.", true, "both");

  expect(mixed.map((item) => item.targetLang)).toEqual(["en", "zh-TW"]);
  expect(await Promise.all(mixed.map((item) => item.promise))).toEqual([
    "EN:你好。",
    "繁中:You're muted.",
  ]);
  expect(requests).toEqual([
    { language: "en", targetLanguage: "en", text: "Valve" },
    { language: "en", targetLanguage: "zh-TW", text: "Valve" },
    { language: "zh", targetLanguage: "en", text: "你好。" },
    { language: "en", targetLanguage: "zh-TW", text: "You're muted." },
  ]);
});

test("caption translation mode defaults to en and persists valid modes in localStorage", () => {
  expect(getCaptionTranslationMode()).toBe("en");
  expect(readStoredCaptionTranslationMode()).toBe("en");

  setCaptionTranslationMode("zh-TW");
  expect(getCaptionTranslationMode()).toBe("zh-TW");
  expect(localStorage.getItem(CAPTION_TRANSLATION_MODE_STORAGE_KEY)).toBe(
    "zh-TW"
  );

  // Reset in-memory mode and confirm reload reads persisted choice from localStorage.
  resetCaptionTranslationState();
  expect(getCaptionTranslationMode()).toBe("zh-TW");

  setCaptionTranslationMode("both");
  expect(localStorage.getItem(CAPTION_TRANSLATION_MODE_STORAGE_KEY)).toBe(
    "both"
  );

  setCaptionTranslationMode("off");
  expect(localStorage.getItem(CAPTION_TRANSLATION_MODE_STORAGE_KEY)).toBe(
    "off"
  );

  // Invalid stored value falls back cleanly to "en".
  localStorage.setItem(CAPTION_TRANSLATION_MODE_STORAGE_KEY, "invalid");
  resetCaptionTranslationState();
  expect(getCaptionTranslationMode()).toBe("en");
});
