import React from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";

import { getSpeakerChipColors, useTheme } from "../theme/tokens";

interface Props {
  speaker: string;
  meLabel?: string;
  onPress?: () => void;
  compact?: boolean;
}

export function SpeakerChip({
  speaker,
  meLabel = "Me",
  onPress,
  compact = false,
}: Props) {
  const theme = useTheme();
  const colors = getSpeakerChipColors(speaker, theme.isDark, meLabel);

  const inner = (
    <View
      style={[
        styles.chip,
        compact && styles.chipCompact,
        { backgroundColor: colors.bg },
      ]}
    >
      <View style={[styles.dot, { backgroundColor: colors.dot }]} />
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
  );

  if (!onPress) {
    return inner;
  }

  return (
    <Pressable
      onPress={onPress}
      hitSlop={6}
      style={({ pressed }) => ({ opacity: pressed ? 0.72 : 1 })}
      accessibilityRole="button"
      accessibilityLabel={`Rename speaker ${speaker}`}
    >
      {inner}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  chip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
    alignSelf: "flex-start",
    maxWidth: 220,
  },
  chipCompact: {
    paddingHorizontal: 8,
    paddingVertical: 2.5,
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  label: {
    fontSize: 12.5,
    fontWeight: "600",
  },
  labelCompact: {
    fontSize: 11.5,
  },
});
