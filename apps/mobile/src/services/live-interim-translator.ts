import {
  countSpokenUnits,
  planCaptionTranslations,
  type CaptionTranslationMode,
  type CaptionTranslationRequest,
  type VoiceApiClient,
} from "@peacockery-meetily/shared";

export interface InterimTranslationItem {
  targetLang: "en" | "zh-TW";
  text: string;
}

/**
 * Debounced live interim translator (~1.2s / 5+ new spoken units) so listeners
 * see real-time translations while a speaker is still mid-sentence, seamlessly
 * replaced when the turn commits.
 */
export class LiveInterimTranslator {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private abortController: AbortController | null = null;
  private lastTranslatedUnits = 0;
  private lastTranslatedText = "";
  private lastTranslatedAt = 0;
  private latestGeneration = 0;

  constructor(
    private readonly onResult: (items: InterimTranslationItem[]) => void
  ) {}

  reset(): void {
    this.latestGeneration += 1;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.lastTranslatedUnits = 0;
    this.lastTranslatedText = "";
    this.lastTranslatedAt = 0;
    this.onResult([]);
  }

  update(
    client: VoiceApiClient | null,
    interimText: string,
    mode: CaptionTranslationMode,
    enabled: boolean
  ): void {
    const trimmed = interimText.trim();
    if (!enabled || !client || mode === "off" || !trimmed) {
      if (!trimmed || !enabled || mode === "off") {
        this.reset();
      }
      return;
    }

    const plans = planCaptionTranslations(trimmed, mode);
    if (plans.length === 0) {
      this.onResult([]);
      return;
    }

    if (trimmed === this.lastTranslatedText) {
      return;
    }

    const units = countSpokenUnits(trimmed);
    const deltaUnits = Math.abs(units - this.lastTranslatedUnits);
    const elapsed = Date.now() - this.lastTranslatedAt;

    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }

    // Immediate refresh once >= 5 new words arrive and >= 900ms passed since last request,
    // otherwise debounce at 1.2s so mid-sentence captions update smoothly without flooding.
    const delayMs = deltaUnits >= 5 && elapsed >= 900 ? 150 : 1200;
    const gen = ++this.latestGeneration;

    this.timer = setTimeout(() => {
      this.timer = null;
      void this.runTranslation(client, trimmed, plans, units, gen);
    }, delayMs);
  }

  private async runTranslation(
    client: VoiceApiClient,
    text: string,
    plans: CaptionTranslationRequest[],
    units: number,
    gen: number
  ): Promise<void> {
    if (this.abortController) {
      this.abortController.abort();
    }
    const controller = new AbortController();
    this.abortController = controller;
    this.lastTranslatedAt = Date.now();

    try {
      const results: InterimTranslationItem[] = [];
      for (const plan of plans) {
        const translated = await client.translateCaption(
          plan.sourceLang,
          plan.targetLang,
          plan.sourceText,
          controller.signal
        );
        if (gen !== this.latestGeneration || controller.signal.aborted) {
          return;
        }
        if (translated.trim()) {
          results.push({
            targetLang: plan.targetLang,
            text: translated.trim(),
          });
        }
      }
      if (gen === this.latestGeneration) {
        this.lastTranslatedText = text;
        this.lastTranslatedUnits = units;
        this.onResult(results);
      }
    } catch {
      // Silently ignore aborted or transient interim errors; committed line translates reliably.
    }
  }
}
