import {
  captionCacheKey,
  isUsefulCaptionTranslation,
  planCaptionTranslations,
  type CaptionTranslationMode,
  type CaptionTranslationRequest,
  type VoiceApiClient,
} from "@peacockery-meetily/shared";

import {
  getCachedTranslationFromDb,
  saveTranslationToDb,
} from "../db/database";
import { TranslationMemoryCache } from "./translation-cache";

export {
  LiveInterimTranslator,
  type InterimTranslationItem,
} from "./live-interim-translator";

const MAX_CONCURRENT_JOBS = 3;

interface QueueJob {
  live: boolean;
  run: () => Promise<void>;
}

const memoryCache = new TranslationMemoryCache();
const inFlight = new Map<string, Promise<string>>();
const queue: QueueJob[] = [];
let activeJobs = 0;
let resumeAt = 0;
let wakeupTimer: ReturnType<typeof setTimeout> | null = null;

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
  translated: string
): void {
  memoryCache.rememberUseful(req, translated);
}

export function translateCommittedCaption(
  client: VoiceApiClient,
  req: CaptionTranslationRequest,
  live: boolean
): Promise<string> {
  const mem = memoryCache.get(req);
  if (mem !== undefined) {
    return Promise.resolve(mem);
  }
  const key = captionCacheKey(req);
  const existing = inFlight.get(key);
  if (existing) {
    return existing;
  }

  const promise = new Promise<string>((resolve, reject) => {
    const enqueue = async () => {
      try {
        const dbHit = await getCachedTranslationFromDb(
          req.sourceLang,
          req.targetLang,
          req.sourceText
        );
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

      queue.push({
        live,
        run: async () => {
          try {
            const rawTranslated = await client.translateCaption(
              req.sourceLang,
              req.targetLang,
              req.sourceText
            );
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
              void saveTranslationToDb(
                req.sourceLang,
                req.targetLang,
                req.sourceText,
                translated
              ).catch(() => {});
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
  mode: CaptionTranslationMode
): void {
  if (!client || mode === "off") {
    return;
  }
  const plans = planCaptionTranslations(text, mode);
  for (const plan of plans) {
    void translateCommittedCaption(client, plan, true).catch(() => {});
  }
}
