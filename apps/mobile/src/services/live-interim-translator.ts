import {
  countSpokenUnits,
  isUsefulCaptionTranslation,
  planCaptionTranslations,
  type CaptionTranslationMode,
  type CaptionTranslationRequest,
  type VoiceApiClient,
} from "@peacockery-meetily/shared";

export interface InterimTranslationItem {
  targetLang: "en" | "zh-TW";
  text: string;
}

interface PendingInterimJob {
  client: VoiceApiClient;
  text: string;
  plans: CaptionTranslationRequest[];
  units: number;
  meetingId: string | null;
}

/**
 * Leading + trailing non-canceling streaming translator for mid-sentence live
 * captions. In-flight translations are never discarded when newer words arrive
 * in the same turn; once a request finishes it renders immediately and follows
 * up with the latest accumulated text.
 */
export class LiveInterimTranslator {
  private turnId = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private scheduledAt = 0;
  private abortController: AbortController | null = null;
  private inFlight = false;
  private pending: PendingInterimJob | null = null;
  private lastTranslatedUnits = 0;
  private lastTranslatedText = "";
  private lastTranslatedMeetingId: string | null = null;
  private activeMeetingId: string | null = null;
  private lastStartedAt = 0;

  constructor(
    private readonly onResult: (items: InterimTranslationItem[]) => void,
    private readonly onResolved?: (
      req: CaptionTranslationRequest,
      translated: string,
      meetingId: string | null
    ) => void
  ) {}

  reset(): void {
    this.turnId += 1;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.scheduledAt = 0;
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.inFlight = false;
    this.pending = null;
    this.lastTranslatedUnits = 0;
    this.lastTranslatedText = "";
    this.lastTranslatedMeetingId = null;
    this.activeMeetingId = null;
    this.lastStartedAt = 0;
    this.onResult([]);
  }

  update(
    client: VoiceApiClient | null,
    interimText: string,
    mode: CaptionTranslationMode,
    enabled: boolean,
    meetingId: string | null = null
  ): void {
    const trimmed = interimText.trim();
    if (!enabled || !client || mode === "off" || !trimmed) {
      if (!trimmed || !enabled || mode === "off") {
        this.reset();
      }
      return;
    }

    if (
      this.activeMeetingId !== null &&
      meetingId !== null &&
      this.activeMeetingId !== meetingId
    ) {
      this.reset();
    }
    this.activeMeetingId = meetingId;

    const plans = planCaptionTranslations(trimmed, mode);
    if (plans.length === 0) {
      this.onResult([]);
      return;
    }

    if (
      trimmed === this.lastTranslatedText &&
      meetingId === this.lastTranslatedMeetingId
    ) {
      return;
    }

    const units = countSpokenUnits(trimmed);
    this.pending = { client, text: trimmed, plans, units, meetingId };

    if (this.inFlight) {
      return;
    }

    const deltaUnits = Math.abs(units - this.lastTranslatedUnits);
    const elapsed =
      this.lastStartedAt === 0
        ? Number.POSITIVE_INFINITY
        : Date.now() - this.lastStartedAt;
    const hasPunctuation = /[.?!,。？！，]$/u.test(trimmed);

    let delayMs: number;
    if (this.lastStartedAt === 0) {
      delayMs = units >= 2 || hasPunctuation ? 40 : 140;
    } else if (deltaUnits >= 2 && elapsed >= 180) {
      delayMs = 50;
    } else {
      delayMs = Math.max(60, 180 - elapsed);
    }

    this.scheduleFlush(delayMs);
  }

  private scheduleFlush(delayMs: number): void {
    const fireAt = Date.now() + delayMs;
    if (this.timer && this.scheduledAt <= fireAt) {
      return;
    }
    if (this.timer) {
      clearTimeout(this.timer);
    }
    this.scheduledAt = fireAt;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.scheduledAt = 0;
      void this.flushPending();
    }, delayMs);
  }

  private async flushPending(): Promise<void> {
    if (this.inFlight || !this.pending) {
      return;
    }
    const job = this.pending;
    if (
      job.text === this.lastTranslatedText &&
      job.meetingId === this.lastTranslatedMeetingId
    ) {
      return;
    }

    const currentTurn = this.turnId;
    this.inFlight = true;
    this.lastStartedAt = Date.now();
    const controller = new AbortController();
    this.abortController = controller;

    try {
      const settled = await Promise.all(
        job.plans.map(async (plan) => {
          const translated = await job.client.translateCaption(
            plan.sourceLang,
            plan.targetLang,
            plan.sourceText,
            controller.signal
          );
          return { plan, translated: translated.trim() };
        })
      );

      if (currentTurn !== this.turnId || controller.signal.aborted) {
        return;
      }

      const results: InterimTranslationItem[] = [];
      for (const { plan, translated } of settled) {
        if (isUsefulCaptionTranslation(plan.sourceText, translated, plan.targetLang)) {
          results.push({ targetLang: plan.targetLang, text: translated });
          this.onResolved?.(plan, translated, job.meetingId);
        }
      }

      this.lastTranslatedText = job.text;
      this.lastTranslatedMeetingId = job.meetingId;
      this.lastTranslatedUnits = job.units;
      if (results.length > 0) {
        this.onResult(results);
      }
    } catch {
      // Silently ignore aborted or transient interim errors; committed line translates reliably.
    } finally {
      if (this.abortController === controller) {
        this.abortController = null;
      }
      if (currentTurn === this.turnId) {
        this.inFlight = false;
        if (
          this.pending &&
          (this.pending.text !== this.lastTranslatedText ||
            this.pending.meetingId !== this.lastTranslatedMeetingId)
        ) {
          const nextDelay = Math.max(40, 160 - (Date.now() - this.lastStartedAt));
          this.scheduleFlush(nextDelay);
        }
      }
    }
  }
}
