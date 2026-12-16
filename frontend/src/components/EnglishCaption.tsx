"use client";

import { useEffect, useMemo, useState } from "react";

import {
  captionCacheKey,
  getCachedCaptionTranslation,
  planCaptionTranslations,
  requestCaptionTranslation,
  useCaptionTranslationMode,
} from "@/lib/captions";
import type {
  CaptionTranslationMode,
  CaptionTranslationRequest,
} from "@/lib/captions";

interface ResolvedEntry {
  text: string;
  delayed: boolean;
}

interface ResolvedEntriesState {
  scope: string;
  entries: Record<string, ResolvedEntry>;
}

function mergeResolvedEntry(
  prev: ResolvedEntriesState,
  scope: string,
  key: string,
  entry: ResolvedEntry
): ResolvedEntriesState {
  const entries: Record<string, ResolvedEntry> =
    prev.scope === scope ? { ...prev.entries } : {};

  entries[key] = entry;

  return { entries, scope };
}

export function TranslatedCaption({
  text,
  live = false,
  mode,
}: {
  text: string;
  live?: boolean;
  mode?: CaptionTranslationMode;
}) {
  const [subscribedMode] = useCaptionTranslationMode();
  const activeMode = mode ?? subscribedMode;

  const plans = useMemo(
    () => planCaptionTranslations(text, activeMode),
    [text, activeMode]
  );

  const scope = `${activeMode}\0${text}`;

  const [resolved, setResolved] = useState<ResolvedEntriesState>({
    entries: {},
    scope: "",
  });

  useEffect(() => {
    if (plans.length === 0) {
      return;
    }

    let mounted = true;
    const retries = new Map<string, ReturnType<typeof setTimeout>>();

    const translatePlan = (plan: CaptionTranslationRequest) => {
      const key = captionCacheKey(plan);

      if (getCachedCaptionTranslation(plan) !== undefined) {
        return;
      }

      void requestCaptionTranslation(plan, live)
        .then((translated) => {
          if (!mounted) {
            return;
          }

          setResolved((prev) =>
            mergeResolvedEntry(prev, scope, key, {
              delayed: false,
              text: translated,
            })
          );
        })
        .catch(() => {
          if (!mounted) {
            return;
          }

          setResolved((prev) =>
            mergeResolvedEntry(prev, scope, key, {
              delayed: true,
              text: "Translation delayed",
            })
          );

          const timer = setTimeout(() => {
            retries.delete(key);
            translatePlan(plan);
          }, 30_000);

          retries.set(key, timer);
        });
    };

    for (const plan of plans) {
      translatePlan(plan);
    }

    return () => {
      mounted = false;
      retries.forEach((timer) => clearTimeout(timer));
      retries.clear();
    };
  }, [plans, scope, live]);

  if (plans.length === 0) {
    return null;
  }

  const lines = plans.flatMap((plan) => {
    const key = captionCacheKey(plan);
    const cached = getCachedCaptionTranslation(plan);

    const entry =
      cached === undefined
        ? resolved.scope === scope
          ? resolved.entries[key]
          : undefined
        : { delayed: false, text: cached };

    if (!entry || !entry.text.trim()) {
      return [];
    }

    return [
      {
        key,
        lang: entry.delayed
          ? "en"
          : plan.targetLang === "zh-TW"
            ? "zh-Hant"
            : "en",
        text: entry.text,
      },
    ];
  });

  if (lines.length === 0) {
    return null;
  }

  return (
    <>
      {lines.map((item) => (
        <span
          key={item.key}
          lang={item.lang}
          className="block text-sm leading-relaxed text-muted-foreground"
        >
          {item.text}
        </span>
      ))}
    </>
  );
}

export function EnglishCaption({
  text,
  live = false,
  mode,
}: {
  text: string;
  live?: boolean;
  mode?: CaptionTranslationMode;
}) {
  return <TranslatedCaption text={text} live={live} mode={mode} />;
}
