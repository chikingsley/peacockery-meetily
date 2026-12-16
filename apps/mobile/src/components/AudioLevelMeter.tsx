import React from "react";
import { StyleSheet, View } from "react-native";

import { useTheme } from "../theme/tokens";

const BAR_WEIGHTS = [
  0.35, 0.55, 0.72, 0.9, 1.0, 0.85, 0.65, 0.95, 1.0, 0.8, 0.6, 0.88, 0.7, 0.5,
  0.38,
];

interface Props {
  level: number; // 0..1
  active: boolean;
  paused: boolean;
}

export function AudioLevelMeter({ level, active, paused }: Props) {
  const theme = useTheme();
  const clamped = Math.max(0, Math.min(1, level));

  return (
    <View style={styles.container}>
      {BAR_WEIGHTS.map((weight, idx) => {
        const energy = active && !paused ? Math.min(1, clamped * weight * 1.25) : 0;
        const height = 4 + Math.round(energy * 22);
        const color = !active
          ? theme.borderStrong
          : paused
            ? theme.warning
            : energy > 0.75
              ? theme.danger
              : energy > 0.35
                ? theme.accent
                : theme.primary;
        return (
          <View
            key={idx}
            style={[
              styles.bar,
              {
                height,
                backgroundColor: color,
                opacity: active && !paused ? 0.4 + energy * 0.6 : 0.45,
              },
            ]}
          />
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    height: 28,
  },
  bar: {
    width: 3,
    borderRadius: 2,
  },
});
