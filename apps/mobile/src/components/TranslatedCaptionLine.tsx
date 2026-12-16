import React, { useEffect, useMemo, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import {
  captionCacheKey,
  isUsefulCaptionTranslation,
  planCaptionTranslations,
  type CaptionTranslationMode,
  type VoiceApiClient,
} from "@peacockery-meetily/shared";

import {
  getMemoryCachedTranslation,
  translateCommittedCaption,
} from "../services/translations";
import { useTheme } from "../theme/tokens";

interface Props {
  text: string;
  mode: CaptionTranslationMode;
  client: VoiceApiClient | null;
  live?: boolean;
  meetingId?: string;
}

export const TranslatedCaptionLine = React.memo(function TranslatedCaptionLine({
  text,
  mode,
  client,
  live = false,
  meetingId,
}: Props) {
  const theme = useTheme();
  const plans = useMemo(
    () => planCaptionTranslations(text, mode),
    [text, mode]
  );

  const [resolved, setResolved] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!client || plans.length === 0) return;

    let mounted = true;
    for (const plan of plans) {
      const key = captionCacheKey(plan);
      const mem = getMemoryCachedTranslation(plan);
      if (mem !== undefined) {
        setResolved((prev) =>
          prev[key] === mem ? prev : { ...prev, [key]: mem }
        );
        continue;
      }

      void translateCommittedCaption(client, plan, live, meetingId)
        .then((translated) => {
          if (!mounted) return;
          setResolved((prev) =>
            prev[key] === translated ? prev : { ...prev, [key]: translated }
          );
        })
        .catch(() => {
          // Non-fatal: keep original transcript clean without clutter.
        });
    }

    return () => {
      mounted = false;
    };
  }, [client, plans, live, meetingId]);

  if (plans.length === 0) {
    return null;
  }

  const items = plans.flatMap((plan) => {
    const key = captionCacheKey(plan);
    const val = getMemoryCachedTranslation(plan) ?? resolved[key];
    if (
      !val ||
      !isUsefulCaptionTranslation(plan.sourceText, val, plan.targetLang)
    ) {
      return [];
    }
    return [{ key, targetLang: plan.targetLang, text: val.trim() }];
  });

  if (items.length === 0) {
    return null;
  }

  return (
    <View style={[styles.container, { borderLeftColor: theme.accentBorder }]}>
      {items.map((item) => (
        <Text
          key={item.key}
          style={[styles.translatedText, { color: theme.textSecondary }]}
        >
          {item.text}
        </Text>
      ))}
    </View>
  );
});

const styles = StyleSheet.create({
  container: {
    marginTop: 6,
    paddingLeft: 10,
    borderLeftWidth: 2,
    gap: 3,
  },
  translatedText: {
    fontSize: 14.5,
    lineHeight: 21,
  },
});
