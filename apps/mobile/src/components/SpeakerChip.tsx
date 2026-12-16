import React from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";

import { getSpeakerChipColors, useTheme } from "../theme/tokens";

interface Props {
  speaker: string;
  meLabel?: string;
  onPress?: () => void;
  compact?: boolean;
  variant?: "inline" | "pill";
}

export function SpeakerChip({
  speaker,
  meLabel = "Me",
  onPress,
  compact = false,
  variant = "inline",
}: Props) {
  const theme = useTheme();
  const colors = getSpeakerChipColors(speaker, theme.isDark, meLabel);

  const inner =
    variant === "pill" ? (
      <View
        style={[
          styles.pill,
          compact && styles.pillCompact,
          { backgroundColor: colors.bg },
        ]}
      >
        <View style={[styles.dotSmall, { backgroundColor: colors.dot }]} />
        <Text
          style={[
            styles.label,
            compact && styles.labelCompact,
            { color: colors.text },
          ]}
          numberOfLines={1}
        >
          {speaker}
        </Text>
      </View>
    ) : (
      <View style={styles.inline}>
        <View
          style={[
            compact ? styles.dotSmall : styles.dot,
            { backgroundColor: colors.dot },
          ]}
        />
        <Text
          style={[
            styles.inlineLabel,
            compact && styles.inlineLabelCompact,
            { color: colors.text },
          ]}
          numberOfLines={1}
        >
          {speaker}
        </Text>
      </View>
    );

  if (!onPress) {
    return inner;
  }

  return (
    <Pressable
      onPress={onPress}
      hitSlop={8}
      style={({ pressed }) => ({ opacity: pressed ? 0.65 : 1 })}
      accessibilityRole="button"
      accessibilityLabel={`Rename speaker ${speaker}`}
    >
      {inner}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  inline: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    alignSelf: "flex-start",
    maxWidth: 220,
  },
  dot: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
  },
  dotSmall: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  inlineLabel: {
    fontSize: 13,
    fontWeight: "600",
    letterSpacing: -0.1,
  },
  inlineLabelCompact: {
    fontSize: 12,
    fontWeight: "500",
  },
  pill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
    alignSelf: "flex-start",
    maxWidth: 220,
  },
  pillCompact: {
    paddingHorizontal: 8,
    paddingVertical: 2.5,
  },
  label: {
    fontSize: 12.5,
    fontWeight: "600",
  },
  labelCompact: {
    fontSize: 11.5,
  },
});
