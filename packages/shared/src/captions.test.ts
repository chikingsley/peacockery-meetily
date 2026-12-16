import { describe, expect, test } from "bun:test";

import {
  captionCacheKey,
  captionLanguage,
  captionSource,
  countSpokenUnits,
  englishSource,
  hasEnglishSpeech,
  isUsefulCaptionTranslation,
  joinTranslatedChunks,
  planCaptionTranslations,
  splitCaptionChunks,
} from "./captions";

describe("captions", () => {
  test("detects ja, ko, zh, and English speech accurately", () => {
    expect(captionLanguage("見積もり")).toBe("ja");
    expect(captionLanguage("견적")).toBe("ko");
    expect(captionLanguage("Schedule 40 的配件。")).toBe("zh");
    expect(captionLanguage("Please quote Schedule 40.")).toBeNull();

    expect(hasEnglishSpeech("[laughter]")).toBe(false);
    expect(hasEnglishSpeech("你好")).toBe(false);
    expect(hasEnglishSpeech("Hey Jordan, can you hear us?")).toBe(true);
  });

  test("extracts CJK vs English cleanly without misrouting part numbers", () => {
    expect(captionSource("[软件铃声] Hello, Morgan.")).toBe("[软件铃声]");
    expect(captionSource("你好。You're muted.")).toBe("你好。");
    expect(captionSource("Hello! 请确认 Schedule 40 的配件。")).toBe(
      "请确认 Schedule 40 的配件。"
    );

    expect(englishSource("Schedule 40 的配件。")).toBe("");
    expect(englishSource("请确认 Schedule 40 的配件。")).toBe("");
    expect(englishSource("[music] Hey Jordan, can you hear us?")).toBe(
      "Hey Jordan, can you hear us?"
    );
    expect(englishSource("你好。You're muted.")).toBe("You're muted.");
    expect(englishSource("Hello! 请确认 Schedule 40 的配件。")).toBe("Hello!");
  });

  test("plans bidirectional translations across all 4 modes", () => {
    expect(planCaptionTranslations("Hey Jordan", "off")).toEqual([]);
    expect(planCaptionTranslations("你好。", "en")).toEqual([
      { sourceLang: "zh", sourceText: "你好。", targetLang: "en" },
    ]);
    expect(planCaptionTranslations("Hey Jordan", "en")).toEqual([]);
    expect(planCaptionTranslations("Schedule 40 的配件。", "zh-TW")).toEqual([]);
    expect(planCaptionTranslations("Hey Jordan, ready?", "zh-TW")).toEqual([
      { sourceLang: "en", sourceText: "Hey Jordan, ready?", targetLang: "zh-TW" },
    ]);
    expect(planCaptionTranslations("你好。You're muted.", "both")).toEqual([
      { sourceLang: "zh", sourceText: "你好。", targetLang: "en" },
      { sourceLang: "en", sourceText: "You're muted.", targetLang: "zh-TW" },
    ]);
  });

  test("builds deterministic cache keys and chunks long turns cleanly", () => {
    expect(
      captionCacheKey({
        sourceLang: "en",
        targetLang: "zh-TW",
        sourceText: "Valve",
      })
    ).toBe("zh-TW:en:Valve");

    const sentence =
      "We need the updated Schedule 40 stainless fitting quote before Friday. ";
    const chunks = splitCaptionChunks(sentence.repeat(12), 600);
    expect(chunks.length).toBe(2);
    expect(chunks.every((c) => Array.from(c).length <= 600)).toBe(true);
    expect(chunks[0].endsWith(".")).toBe(true);

    expect(joinTranslatedChunks(["第一段。", "第二段。"], "zh-TW")).toBe(
      "第一段。第二段。"
    );
    expect(joinTranslatedChunks(["Model A", "316L"], "zh-TW")).toBe(
      "Model A 316L"
    );
    expect(joinTranslatedChunks(["Hello.", "World."], "en")).toBe(
      "Hello. World."
    );
    expect(countSpokenUnits("Hello world how are you")).toBe(5);
    expect(countSpokenUnits("請問這個報價什麼時候給我")).toBe(6);
  });

  test("filters untranslated verbatim echoes from MT output", () => {
    expect(
      isUsefulCaptionTranslation("The wave.", "The wave。", "zh-TW")
    ).toBe(false);
    expect(
      isUsefulCaptionTranslation(
        "Oh, some of this isn't translating right. Yeah, the",
        "Oh, some of this isn't translating right. Yeah, the",
        "zh-TW"
      )
    ).toBe(false);
    expect(
      isUsefulCaptionTranslation(
        "It looks like it's working. Wow!",
        "它看起來好像正在運作。哇！",
        "zh-TW"
      )
    ).toBe(true);
    expect(
      isUsefulCaptionTranslation("你好。", "Hello.", "en")
    ).toBe(true);
    expect(
      isUsefulCaptionTranslation("你好。", "你好。", "en")
    ).toBe(false);
  });
});
