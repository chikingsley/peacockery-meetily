export type CaptionTranslationMode = "en" | "zh-TW" | "both" | "off";

export type CaptionTargetLanguage = "en" | "zh-TW";

export const CAPTION_TRANSLATION_MODE_STORAGE_KEY =
  "peacockery-meetily.captionTranslationMode";

export interface CaptionTranslationOption {
  value: CaptionTranslationMode;
  buttonLabel: string;
  menuLabel: string;
  description: string;
}

export const CAPTION_TRANSLATION_OPTIONS: readonly CaptionTranslationOption[] = [
  {
    value: "en",
    buttonLabel: "EN",
    menuLabel: "English",
    description: "Translate Chinese/foreign speech to English",
  },
  {
    value: "zh-TW",
    buttonLabel: "繁體中文",
    menuLabel: "繁體中文",
    description: "Translate English speech to Traditional Chinese",
  },
  {
    value: "both",
    buttonLabel: "EN ↔ 繁中",
    menuLabel: "Both (EN ↔ 繁中)",
    description: "Translate both directions",
  },
  {
    value: "off",
    buttonLabel: "Off",
    menuLabel: "Off",
    description: "Hide inline translations",
  },
];

export interface CaptionTranslationRequest {
  sourceLang: string;
  targetLang: CaptionTargetLanguage;
  sourceText: string;
}

const kana = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
const hangul = /\p{Script=Hangul}/u;
const han = /\p{Script=Han}/u;

const cjkCharGlobal =
  /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Han}]/gu;

const stageDirection = /(\[[^\]]+\])/u;
const stageDirectionGlobal = /\[[^\]]+\]/gu;
const latinText = /[A-Za-z]/u;
const englishWord = /[A-Za-z]{2,}/u;
const englishWordsGlobal = /[A-Za-z]{2,}/gu;

const sentenceSegmenter =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter("zh", { granularity: "sentence" })
    : null;

function splitSentences(text: string): string[] {
  if (sentenceSegmenter) {
    return Array.from(sentenceSegmenter.segment(text), ({ segment }) => segment);
  }
  const out: string[] = [];
  let start = 0;
  const re = /[.?!。？！\n]+(?:\s+|$)|[。？！]/gu;
  for (const match of text.matchAll(re)) {
    const end = (match.index ?? 0) + match[0].length;
    out.push(text.slice(start, end));
    start = end;
  }
  if (start < text.length) {
    out.push(text.slice(start));
  }
  return out;
}

export function isCaptionTranslationMode(
  value: string | null | undefined
): value is CaptionTranslationMode {
  return (
    value === "en" || value === "zh-TW" || value === "both" || value === "off"
  );
}

export function normalizeCaptionTargetLanguage(
  value: string | null | undefined
): CaptionTargetLanguage {
  if (value === "zh-TW" || value === "zh-Hant") {
    return "zh-TW";
  }
  return "en";
}

export function captionLanguage(text: string): "ja" | "ko" | "zh" | null {
  if (kana.test(text)) {
    return "ja";
  }
  if (hangul.test(text)) {
    return "ko";
  }
  if (han.test(text)) {
    return "zh";
  }
  return null;
}

export function hasEnglishSpeech(text: string): boolean {
  return englishWord.test(text.replace(stageDirectionGlobal, " "));
}

/**
 * Extract non-English (CJK) sentences and cues from a potentially mixed turn
 * while keeping pure English sentences out of foreign -> en translation.
 */
export function captionSource(text: string): string {
  if (!latinText.test(text)) {
    return text;
  }

  return text
    .split(stageDirection)
    .flatMap((part) =>
      splitSentences(part)
        .map((segment) => segment.trim())
        .filter((segment) => captionLanguage(segment))
    )
    .join(" ");
}

function isPredominantlyEnglish(segment: string): boolean {
  const latinWords = segment.match(englishWordsGlobal)?.length ?? 0;
  const cjkChars = segment.match(cjkCharGlobal)?.length ?? 0;

  return latinWords >= 4 && latinWords > cjkChars;
}

/**
 * Extract English speech to translate into Traditional Chinese.
 * Pure CJK sentences (including ones with embedded part numbers like
 * "Schedule 40 的配件。") stay out of en -> zh-TW translation.
 */
export function englishSource(text: string): string {
  if (!captionLanguage(text)) {
    const cleaned = text
      .replace(stageDirectionGlobal, " ")
      .replace(/\s+/gu, " ")
      .trim();

    return englishWord.test(cleaned) ? cleaned : "";
  }

  return text
    .split(stageDirection)
    .filter((part) => !stageDirection.test(part))
    .flatMap((part) =>
      splitSentences(part)
        .map((segment) => segment.trim())
        .filter(
          (segment) =>
            englishWord.test(segment) &&
            (!captionLanguage(segment) || isPredominantlyEnglish(segment))
        )
    )
    .join(" ");
}

export function planCaptionTranslations(
  text: string,
  mode: CaptionTranslationMode
): CaptionTranslationRequest[] {
  if (mode === "off") {
    return [];
  }

  const plans: CaptionTranslationRequest[] = [];

  if (mode === "en" || mode === "both") {
    const sourceLang = captionLanguage(text);

    if (sourceLang) {
      const sourceText = captionSource(text).trim();

      if (sourceText) {
        plans.push({ sourceLang, sourceText, targetLang: "en" });
      }
    }
  }

  if (mode === "zh-TW" || mode === "both") {
    const sourceText = englishSource(text);

    if (sourceText) {
      plans.push({ sourceLang: "en", sourceText, targetLang: "zh-TW" });
    }
  }

  return plans;
}

export function captionCacheKey(request: CaptionTranslationRequest): string {
  return `${request.targetLang}:${request.sourceLang}:${request.sourceText}`;
}

const stripPunctAndSpace = /[\s\p{P}\p{S}]+/gu;

/**
 * Guard against MT models occasionally echoing the untranslated source text
 * verbatim (or only swapping `.` for `。`) on short/incomplete ASR fragments.
 */
export function isUsefulCaptionTranslation(
  sourceText: string,
  translatedText: string,
  targetLang: CaptionTargetLanguage
): boolean {
  const trimmed = translatedText.trim();
  if (!trimmed) {
    return false;
  }
  const normSource = sourceText.replace(stripPunctAndSpace, "").toLowerCase();
  const normTarget = trimmed.replace(stripPunctAndSpace, "").toLowerCase();
  if (!normTarget || normSource === normTarget) {
    return false;
  }
  if (targetLang === "zh-TW" && !han.test(trimmed)) {
    return false;
  }
  if (targetLang === "en" && !latinText.test(trimmed)) {
    return false;
  }
  return true;
}

/**
 * Count approximate spoken units (Latin words + CJK characters) for live interim
 * translation debouncing (e.g., refresh after 5+ new words/units).
 */
export function countSpokenUnits(text: string): number {
  const cleaned = text.replace(stageDirectionGlobal, " ").trim();
  if (!cleaned) {
    return 0;
  }
  const cjk = cleaned.match(cjkCharGlobal)?.length ?? 0;
  const nonCjk = cleaned.replace(cjkCharGlobal, " ").trim();
  const latin = nonCjk ? nonCjk.split(/\s+/u).filter(Boolean).length : 0;
  return latin + Math.ceil(cjk / 2);
}

/**
 * Split long ASR turns into chunks of at most `maxChars` Unicode code points,
 * preferring sentence punctuation (`.?!。？！\n`), then whitespace, then a clean char boundary.
 */
export function splitCaptionChunks(text: string, maxChars = 600): string[] {
  const chunks: string[] = [];
  let remaining = Array.from(text.trim());
  const limitMax = Math.max(1, Math.floor(maxChars));
  const sentenceStops = new Set([".", "?", "!", "。", "？", "！", "\n"]);

  while (remaining.length > 0) {
    let end = Math.min(limitMax, remaining.length);
    if (end < remaining.length) {
      const minSplit = Math.floor(limitMax / 2);
      let splitAt = -1;
      for (let i = end - 1; i >= minSplit; i -= 1) {
        if (sentenceStops.has(remaining[i])) {
          splitAt = i + 1;
          break;
        }
      }
      if (splitAt === -1) {
        for (let i = end - 1; i >= minSplit; i -= 1) {
          if (/\s/u.test(remaining[i])) {
            splitAt = i + 1;
            break;
          }
        }
      }
      if (splitAt !== -1) {
        end = splitAt;
      }
    }

    const piece = remaining.slice(0, end).join("").trimEnd();
    if (piece.length > 0) {
      chunks.push(piece);
    }
    remaining = Array.from(remaining.slice(end).join("").trimStart());
  }

  return chunks;
}

export function joinTranslatedChunks(
  chunks: readonly string[],
  targetLang: string
): string {
  if (targetLang !== "zh-TW") {
    return chunks
      .map((c) => c.trim())
      .filter(Boolean)
      .join(" ");
  }

  let out = "";
  for (const chunk of chunks) {
    const piece = chunk.trim();
    if (!piece) {
      continue;
    }
    if (
      out.length > 0 &&
      /[A-Za-z0-9]$/.test(out) &&
      /^[A-Za-z0-9]/.test(piece)
    ) {
      out += " ";
    }
    out += piece;
  }
  return out;
}
