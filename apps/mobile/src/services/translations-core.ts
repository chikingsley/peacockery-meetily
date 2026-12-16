import {
  captionCacheKey,
  isUsefulCaptionTranslation,
  planCaptionTranslations,
  type CaptionTranslationMode,
  type CaptionTranslationRequest,
  type VoiceApiClient,
} from "@peacockery-meetily/shared";

import {
  normalizedPunctuationCacheKey,
  TranslationMemoryCache,
} from "./translation-cache";

export interface TranslationDbAdapter {
  getCachedTranslationFromDb: (
    sourceLang: string,
    targetLang: string,
    sourceText: string
  ) => Promise<string | null>;
  saveTranslationToDb: (
    sourceLang: string,
    targetLang: string,
    sourceText: string,
    translatedText: string,
    meetingId?: string
  ) => Promise<void>;
}

const MAX_CONCURRENT_JOBS = 3;
const MAX_DISCARDED_TRACKED = 200;

interface QueueJob {
  live: boolean;
  meetingId?: string;
  key: string;
  cancel: () => void;
  run: () => Promise<void>;
}

const memoryCache = new TranslationMemoryCache();
const inFlight = new Map<string, Promise<string>>();
const meetingTranslationKeys = new Map<
  string,
  Set<{ exactKey: string; normKey: string }>
>();
const discardedMeetingIds = new Set<string>();
const queue: QueueJob[] = [];
let activeJobs = 0;
let resumeAt = 0;
let wakeupTimer: ReturnType<typeof setTimeout> | null = null;

let dbAdapter: TranslationDbAdapter = {
  getCachedTranslationFromDb: async () => null,
  saveTranslationToDb: async () => {},
};

export function configureTranslationDb(adapter: TranslationDbAdapter): void {
  dbAdapter = adapter;
}

export function isMeetingDiscarded(
  meetingId: string | null | undefined
): boolean {
  const trimmed = meetingId?.trim();
  if (!trimmed) {
    return false;
  }
  return discardedMeetingIds.has(trimmed);
}

function markMeetingDiscarded(meetingId: string): void {
  if (discardedMeetingIds.has(meetingId)) {
    discardedMeetingIds.delete(meetingId);
  }
  discardedMeetingIds.add(meetingId);
  if (discardedMeetingIds.size > MAX_DISCARDED_TRACKED) {
    const oldest = discardedMeetingIds.values().next().value;
    if (oldest !== undefined) {
      discardedMeetingIds.delete(oldest);
    }
  }
}

function trackMeetingKey(
  meetingId: string | undefined,
  req: CaptionTranslationRequest
): void {
  const trimmed = meetingId?.trim();
  if (!trimmed) return;
  let set = meetingTranslationKeys.get(trimmed);
  if (!set) {
    set = new Set();
    meetingTranslationKeys.set(trimmed, set);
  }
  set.add({
    exactKey: captionCacheKey(req),
    normKey: normalizedPunctuationCacheKey(req),
  });
}

function drainQueue(): void {
  if (activeJobs >= MAX_CONCURRENT_JOBS || queue.length === 0) {
    return;
  }
  const delay = resumeAt - Date.now();
  if (delay > 0) {
    if (!wakeupTimer) {
      wakeupTimer = setTimeout(() => {
        wakeupTimer = null;
        drainQueue();
      }, delay);
    }
    return;
  }

  const liveIdx = queue.findIndex((j) => j.live);
  const [job] = queue.splice(Math.max(0, liveIdx), 1);
  activeJobs += 1;
  void job.run().finally(() => {
    activeJobs -= 1;
    drainQueue();
  });
}

export function getMemoryCachedTranslation(
  req: CaptionTranslationRequest
): string | undefined {
  return memoryCache.get(req);
}

export function rememberTranslatedCaption(
  req: CaptionTranslationRequest,
  translated: string,
  meetingId?: string
): void {
  const trimmed = meetingId?.trim();
  if (trimmed && discardedMeetingIds.has(trimmed)) {
    return;
  }
  memoryCache.rememberUseful(req, translated);
  trackMeetingKey(trimmed, req);
}

export function rememberLiveInterimTranslation(params: {
  req: CaptionTranslationRequest;
  translated: string;
  meetingId: string | null | undefined;
  activeMeetingId: string | null | undefined;
  discardedMeetingIds?: ReadonlySet<string>;
}): boolean {
  const trimmed = params.meetingId?.trim();
  if (!trimmed) {
    return false;
  }
  if (trimmed !== params.activeMeetingId?.trim()) {
    return false;
  }
  if (
    params.discardedMeetingIds?.has(trimmed) ||
    isMeetingDiscarded(trimmed)
  ) {
    return false;
  }
  rememberTranslatedCaption(params.req, params.translated, trimmed);
  return true;
}

export function clearTranslationsForTexts(texts: readonly string[]): void {
  memoryCache.deleteBySourceTexts(texts);
}

export function clearLiveTranslationsForMeeting(
  meetingId: string,
  texts?: readonly string[]
): void {
  const trimmed = meetingId.trim();
  if (!trimmed) {
    if (texts && texts.length > 0) {
      clearTranslationsForTexts(texts);
    }
    return;
  }
  markMeetingDiscarded(trimmed);

  // Drop any queued jobs belonging to the discarded meeting before they hit the network/DB.
  for (let i = queue.length - 1; i >= 0; i -= 1) {
    if (queue[i].meetingId === trimmed) {
      const [removed] = queue.splice(i, 1);
      inFlight.delete(removed.key);
      removed.cancel();
    }
  }

  const tracked = meetingTranslationKeys.get(trimmed);
  if (tracked) {
    for (const entry of tracked) {
      memoryCache.deleteKeys(entry.exactKey, entry.normKey);
      inFlight.delete(entry.exactKey);
    }
    meetingTranslationKeys.delete(trimmed);
  }

  if (texts && texts.length > 0) {
    memoryCache.deleteBySourceTexts(texts);
  }
}

export function translateCommittedCaption(
  client: VoiceApiClient,
  req: CaptionTranslationRequest,
  live: boolean,
  meetingId?: string
): Promise<string> {
  const trimmedMeetingId = meetingId?.trim() || undefined;
  if (trimmedMeetingId && discardedMeetingIds.has(trimmedMeetingId)) {
    return Promise.resolve("");
  }
  const mem = memoryCache.get(req);
  if (mem !== undefined) {
    trackMeetingKey(trimmedMeetingId, req);
    return Promise.resolve(mem);
  }
  const key = captionCacheKey(req);
  const existing = inFlight.get(key);
  if (existing) {
    trackMeetingKey(trimmedMeetingId, req);
    return existing;
  }

  trackMeetingKey(trimmedMeetingId, req);

  const promise = new Promise<string>((resolve, reject) => {
    const enqueue = async () => {
      if (trimmedMeetingId && discardedMeetingIds.has(trimmedMeetingId)) {
        inFlight.delete(key);
        resolve("");
        return;
      }
      try {
        const dbHit = await dbAdapter.getCachedTranslationFromDb(
          req.sourceLang,
          req.targetLang,
          req.sourceText
        );
        if (trimmedMeetingId && discardedMeetingIds.has(trimmedMeetingId)) {
          inFlight.delete(key);
          resolve("");
          return;
        }
        if (
          dbHit !== null &&
          isUsefulCaptionTranslation(req.sourceText, dbHit, req.targetLang)
        ) {
          memoryCache.set(req, dbHit);
          inFlight.delete(key);
          resolve(dbHit);
          return;
        }
      } catch {
        // Proceed to network translation if SQLite read fails.
      }

      if (trimmedMeetingId && discardedMeetingIds.has(trimmedMeetingId)) {
        inFlight.delete(key);
        resolve("");
        return;
      }

      queue.push({
        live,
        meetingId: trimmedMeetingId,
        key,
        cancel: () => resolve(""),
        run: async () => {
          if (trimmedMeetingId && discardedMeetingIds.has(trimmedMeetingId)) {
            inFlight.delete(key);
            resolve("");
            return;
          }
          try {
            const rawTranslated = await client.translateCaption(
              req.sourceLang,
              req.targetLang,
              req.sourceText
            );
            if (trimmedMeetingId && discardedMeetingIds.has(trimmedMeetingId)) {
              inFlight.delete(key);
              resolve("");
              return;
            }
            const translated = isUsefulCaptionTranslation(
              req.sourceText,
              rawTranslated,
              req.targetLang
            )
              ? rawTranslated.trim()
              : "";
            memoryCache.set(req, translated);
            inFlight.delete(key);
            if (translated) {
              void dbAdapter
                .saveTranslationToDb(
                  req.sourceLang,
                  req.targetLang,
                  req.sourceText,
                  translated,
                  trimmedMeetingId
                )
                .catch(() => {});
            }
            resolve(translated);
          } catch (error) {
            resumeAt = Date.now() + 3_000;
            inFlight.delete(key);
            reject(error);
          }
        },
      });
      drainQueue();
    };

    void enqueue();
  });

  inFlight.set(key, promise);
  return promise;
}

export function prefetchCommittedLine(
  client: VoiceApiClient | null,
  text: string,
  mode: CaptionTranslationMode,
  meetingId?: string
): void {
  if (!client || mode === "off") {
    return;
  }
  const trimmedMeetingId = meetingId?.trim() || undefined;
  if (trimmedMeetingId && discardedMeetingIds.has(trimmedMeetingId)) {
    return;
  }
  const plans = planCaptionTranslations(text, mode);
  for (const plan of plans) {
    void translateCommittedCaption(client, plan, true, trimmedMeetingId).catch(
      () => {}
    );
  }
}
