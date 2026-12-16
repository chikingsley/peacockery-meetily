import {
  captionCacheKey,
  planCaptionTranslations,
  type CaptionTranslationMode,
  type CaptionTranslationRequest,
  type VoiceApiClient,
} from "@peacockery-meetily/shared";

import {
  getCachedTranslationFromDb,
  saveTranslationToDb,
} from "../db/database";

export {
  LiveInterimTranslator,
  type InterimTranslationItem,
} from "./live-interim-translator";

const MAX_MEMORY_ENTRIES = 1024;

interface QueueJob {
  live: boolean;
  run: () => Promise<void>;
}

const memoryCache = new Map<string, string>();
const inFlight = new Map<string, Promise<string>>();
const queue: QueueJob[] = [];
let activeJobs = 0;
let resumeAt = 0;
let wakeupTimer: ReturnType<typeof setTimeout> | null = null;

function rememberInMemory(key: string, value: string): void {
  if (memoryCache.has(key)) {
    memoryCache.delete(key);
  }
  memoryCache.set(key, value);
  if (memoryCache.size > MAX_MEMORY_ENTRIES) {
    const oldest = memoryCache.keys().next().value;
    if (oldest !== undefined) {
      memoryCache.delete(oldest);
    }
  }
}

function drainQueue(): void {
  if (activeJobs >= 2 || queue.length === 0) {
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
  return memoryCache.get(captionCacheKey(req));
}

export function translateCommittedCaption(
  client: VoiceApiClient,
  req: CaptionTranslationRequest,
  live: boolean
): Promise<string> {
  const key = captionCacheKey(req);
  const mem = memoryCache.get(key);
  if (mem !== undefined) {
    return Promise.resolve(mem);
  }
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
        if (dbHit !== null) {
          rememberInMemory(key, dbHit);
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
            const translated = await client.translateCaption(
              req.sourceLang,
              req.targetLang,
              req.sourceText
            );
            rememberInMemory(key, translated);
            inFlight.delete(key);
            void saveTranslationToDb(
              req.sourceLang,
              req.targetLang,
              req.sourceText,
              translated
            ).catch(() => {});
            resolve(translated);
          } catch (error) {
            resumeAt = Date.now() + 8_000;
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
