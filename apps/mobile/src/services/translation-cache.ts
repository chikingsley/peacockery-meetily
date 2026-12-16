import {
  captionCacheKey,
  isUsefulCaptionTranslation,
  type CaptionTranslationRequest,
} from "@peacockery-meetily/shared";

const MAX_MEMORY_ENTRIES = 1024;
const TRAILING_PUNCT_RE = /[.?!,。？！，\s]+$/u;

export function normalizedPunctuationCacheKey(
  req: CaptionTranslationRequest
): string {
  const normalized = req.sourceText.trim().replace(TRAILING_PUNCT_RE, "");
  return `${req.targetLang}:${req.sourceLang}:${normalized}`;
}

function lruSet(map: Map<string, string>, key: string, value: string): void {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
  if (map.size > MAX_MEMORY_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) {
      map.delete(oldest);
    }
  }
}

export class TranslationMemoryCache {
  private readonly exact = new Map<string, string>();
  private readonly normalized = new Map<string, string>();

  get(req: CaptionTranslationRequest): string | undefined {
    const exactHit = this.exact.get(captionCacheKey(req));
    if (exactHit !== undefined) {
      return exactHit;
    }
    const normKey = normalizedPunctuationCacheKey(req);
    return this.normalized.get(normKey);
  }

  set(req: CaptionTranslationRequest, translated: string): void {
    lruSet(this.exact, captionCacheKey(req), translated);
    if (translated) {
      const normKey = normalizedPunctuationCacheKey(req);
      if (normKey) {
        lruSet(this.normalized, normKey, translated);
      }
    }
  }

  rememberUseful(req: CaptionTranslationRequest, translated: string): void {
    if (!isUsefulCaptionTranslation(req.sourceText, translated, req.targetLang)) {
      return;
    }
    this.set(req, translated.trim());
  }

  clear(): void {
    this.exact.clear();
    this.normalized.clear();
  }
}
