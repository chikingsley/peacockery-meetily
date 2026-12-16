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

  deleteRequest(req: CaptionTranslationRequest): void {
    this.exact.delete(captionCacheKey(req));
    this.normalized.delete(normalizedPunctuationCacheKey(req));
  }

  deleteKeys(exactKey: string, normKey?: string): void {
    this.exact.delete(exactKey);
    if (normKey) {
      this.normalized.delete(normKey);
    }
  }

  deleteBySourceTexts(texts: readonly string[]): void {
    if (texts.length === 0) {
      return;
    }
    const exactTexts = new Set<string>();
    const normalizedTexts = new Set<string>();
    for (const raw of texts) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      exactTexts.add(trimmed);
      const norm = trimmed.replace(TRAILING_PUNCT_RE, "");
      if (norm) {
        normalizedTexts.add(norm);
      }
    }
    if (exactTexts.size === 0 && normalizedTexts.size === 0) {
      return;
    }
    for (const key of [...this.exact.keys()]) {
      const idx1 = key.indexOf(":");
      const idx2 = idx1 >= 0 ? key.indexOf(":", idx1 + 1) : -1;
      const body = idx2 >= 0 ? key.slice(idx2 + 1).trim() : "";
      if (
        exactTexts.has(body) ||
        normalizedTexts.has(body.replace(TRAILING_PUNCT_RE, ""))
      ) {
        this.exact.delete(key);
      }
    }
    for (const key of [...this.normalized.keys()]) {
      const idx1 = key.indexOf(":");
      const idx2 = idx1 >= 0 ? key.indexOf(":", idx1 + 1) : -1;
      const body = idx2 >= 0 ? key.slice(idx2 + 1).trim() : "";
      if (normalizedTexts.has(body)) {
        this.normalized.delete(key);
      }
    }
  }

  clear(): void {
    this.exact.clear();
    this.normalized.clear();
  }
}
