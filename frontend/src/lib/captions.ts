import { useSyncExternalStore } from "react";

import { voiceService } from "@/services/voiceService";

export type CaptionTranslationMode = "en" | "zh-TW" | "both" | "off";

export type CaptionTargetLanguage = "en" | "zh-TW";

export const CAPTION_TRANSLATION_MODE_STORAGE_KEY =
  "peacockery-meetily.captionTranslationMode";

export interface CaptionTranslationRequest {
  sourceLang: string;
  targetLang: CaptionTargetLanguage;
  sourceText: string;
}

export interface CaptionTranslation extends CaptionTranslationRequest {
  promise: Promise<string>;
}

const kana = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
const hangul = /\p{Script=Hangul}/u;
const han = /\p{Script=Han}/u;

const cjkCharGlobal =
  /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Han}]/gu;

const sentenceSegments = new Intl.Segmenter("zh", { granularity: "sentence" });
const stageDirection = /(\[[^\]]+\])/u;
const stageDirectionGlobal = /\[[^\]]+\]/gu;
const latinText = /[A-Za-z]/u;
const englishWord = /[A-Za-z]{2,}/u;
const englishWordsGlobal = /[A-Za-z]{2,}/gu;

const MAX_CACHE_ENTRIES = 512;

function isCaptionTranslationMode(
  value: string | null
): value is CaptionTranslationMode {
  return (
    value === "en" || value === "zh-TW" || value === "both" || value === "off"
  );
}

let currentMode: CaptionTranslationMode | null = null;
const modeListeners = new Set<() => void>();

export function readStoredCaptionTranslationMode(): CaptionTranslationMode {
  if (typeof window === "undefined") {
    return "en";
  }

  try {
    const stored = localStorage.getItem(CAPTION_TRANSLATION_MODE_STORAGE_KEY);

    if (isCaptionTranslationMode(stored)) {
      return stored;
    }
  } catch {
    // Storage persistence is optional.
  }

  return "en";
}

export function getCaptionTranslationMode(): CaptionTranslationMode {
  if (currentMode === null) {
    currentMode = readStoredCaptionTranslationMode();
  }

  return currentMode;
}

export function setCaptionTranslationMode(mode: CaptionTranslationMode): void {
  const normalized: CaptionTranslationMode = isCaptionTranslationMode(mode)
    ? mode
    : "en";

  currentMode = normalized;

  try {
    if (typeof window !== "undefined") {
      localStorage.setItem(CAPTION_TRANSLATION_MODE_STORAGE_KEY, normalized);
    }
  } catch {
    // Storage persistence is optional.
  }

  modeListeners.forEach((listener) => listener());
}

export function subscribeCaptionTranslationMode(
  listener: () => void
): () => void {
  modeListeners.add(listener);

  const onStorage = (event: StorageEvent) => {
    if (
      event.key === CAPTION_TRANSLATION_MODE_STORAGE_KEY ||
      event.key === null
    ) {
      const next = readStoredCaptionTranslationMode();

      if (next !== currentMode) {
        currentMode = next;
        listener();
      }
    }
  };

  let attached = false;

  if (typeof window !== "undefined") {
    try {
      window.addEventListener("storage", onStorage);
      attached = true;
    } catch {
      // Minimal test environments may stub window without event listeners.
    }
  }

  return () => {
    modeListeners.delete(listener);

    if (attached && typeof window !== "undefined") {
      try {
        window.removeEventListener("storage", onStorage);
      } catch {
        // Ignore cleanup errors on stubbed window objects.
      }
    }
  };
}

function getServerCaptionTranslationMode(): CaptionTranslationMode {
  return "en";
}

export function useCaptionTranslationMode(): [
  CaptionTranslationMode,
  (mode: CaptionTranslationMode) => void,
] {
  const mode = useSyncExternalStore(
    subscribeCaptionTranslationMode,
    getCaptionTranslationMode,
    getServerCaptionTranslationMode
  );

  return [mode, setCaptionTranslationMode];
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
  return englishWord.test(text.replaceAll(stageDirectionGlobal, " "));
}

// ASR turns can contain whole English sentences or a Chinese sound cue
// immediately followed by English. Keep English sentences in the source
// line and translate the foreign speech and cues beneath it.
export function captionSource(text: string): string {
  if (!latinText.test(text)) {
    return text;
  }

  return text
    .split(stageDirection)
    .flatMap((part) =>
      Array.from(sentenceSegments.segment(part), ({ segment }) =>
        segment.trim()
      ).filter((segment) => captionLanguage(segment))
    )
    .join(" ");
}

function isPredominantlyEnglish(segment: string): boolean {
  const latinWords = segment.match(englishWordsGlobal)?.length ?? 0;
  const cjkChars = segment.match(cjkCharGlobal)?.length ?? 0;

  return latinWords >= 4 && latinWords > cjkChars;
}

// Extract English speech to translate into Traditional Chinese.
// Pure CJK sentences (including ones with embedded part numbers like
// "Schedule 40 的配件。") stay out of en -> zh-TW translation.
export function englishSource(text: string): string {
  if (!captionLanguage(text)) {
    const cleaned = text
      .replaceAll(stageDirectionGlobal, " ")
      .replaceAll(/\s+/gu, " ")
      .trim();

    return englishWord.test(cleaned) ? cleaned : "";
  }

  return text
    .split(stageDirection)
    .filter((part) => !stageDirection.test(part))
    .flatMap((part) =>
      Array.from(sentenceSegments.segment(part), ({ segment }) =>
        segment.trim()
      ).filter(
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

interface Job {
  run: () => Promise<void>;
  live: boolean;
}

const queue: Job[] = [];
const captions = new Map<string, Promise<string>>();
const resolvedCaptions = new Map<string, string>();
let active = 0;
let resumeAt = 0;
let wakeup: ReturnType<typeof setTimeout> | null = null;
const completed = new Set<string>();

function drain() {
  if (active >= 2 || !queue.length) {
    return;
  }

  const delay = resumeAt - Date.now();

  if (delay > 0) {
    wakeup ??= setTimeout(() => {
      wakeup = null;
      drain();
    }, delay);

    return;
  }

  const nextLive = queue.findIndex((job) => job.live);
  const [job] = queue.splice(Math.max(0, nextLive), 1);

  active += 1;
  void job.run().finally(() => {
    active -= 1;
    drain();
  });
}

export function getCachedCaptionTranslation(
  request: CaptionTranslationRequest
): string | undefined {
  return resolvedCaptions.get(captionCacheKey(request));
}

export function requestCaptionTranslation(
  request: CaptionTranslationRequest,
  live: boolean
): Promise<string> {
  const key = captionCacheKey(request);
  const cached = captions.get(key);

  if (cached) {
    if (completed.delete(key)) {
      completed.add(key);
    }

    return cached;
  }

  const pending = new Promise<string>((resolve, reject) => {
    queue.push({
      live,
      run: async () => {
        try {
          const translated = await voiceService.translateCaption(
            request.sourceLang,
            request.sourceText,
            request.targetLang
          );

          resolvedCaptions.set(key, translated);
          completed.delete(key);
          completed.add(key);

          if (completed.size > MAX_CACHE_ENTRIES) {
            const oldest = completed.values().next().value;

            if (oldest !== undefined) {
              completed.delete(oldest);
              captions.delete(oldest);
              resolvedCaptions.delete(oldest);
            }
          }

          resolve(translated);
        } catch (error) {
          resumeAt = Date.now() + 30_000;
          captions.delete(key);
          resolvedCaptions.delete(key);
          reject(error);
        }
      },
    });
  });

  captions.set(key, pending);
  drain();

  return pending;
}

export function translateCaptions(
  text: string,
  live: boolean,
  mode: CaptionTranslationMode = getCaptionTranslationMode()
): CaptionTranslation[] {
  return planCaptionTranslations(text, mode).map((plan) => ({
    ...plan,
    promise: requestCaptionTranslation(plan, live),
  }));
}

export function prefetchCaptions(text: string, live = true): void {
  for (const translation of translateCaptions(
    text,
    live,
    getCaptionTranslationMode()
  )) {
    void translation.promise.catch(() => null);
  }
}

export function englishCaption(
  text: string,
  live: boolean
): Promise<string> | null {
  const [first] = translateCaptions(text, live, "en");

  return first?.promise ?? null;
}

export function resetCaptionTranslationState(): void {
  queue.length = 0;
  captions.clear();
  resolvedCaptions.clear();
  completed.clear();
  resumeAt = 0;

  if (wakeup !== null) {
    clearTimeout(wakeup);
    wakeup = null;
  }

  currentMode = null;
}
