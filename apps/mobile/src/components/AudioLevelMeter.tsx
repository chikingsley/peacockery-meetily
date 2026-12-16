import React, { useEffect, useRef } from "react";
import { Animated, StyleSheet, View } from "react-native";

import { useApp } from "../state/AppContext";
import { useTheme } from "../theme/tokens";

const BAR_COUNT = 28;
const BAR_HEIGHT = 24;
const MIN_SCALE = 0.14;

interface Props {
  active: boolean;
  paused: boolean;
}

/**
 * Rolling 28-bar live audio waveform driven directly from the isolated 10 Hz
 * audio-level subscription via native-driver scaleY transforms (zero React
 * re-renders per frame).
 */
export const AudioLevelMeter = React.memo(function AudioLevelMeter({
  active,
  paused,
}: Props) {
  const theme = useTheme();
  const { subscribeAudioLevel } = useApp();

  const barScales = useRef<Animated.Value[]>(
    Array.from({ length: BAR_COUNT }, () => new Animated.Value(MIN_SCALE))
  ).current;
  const samplesRef = useRef<number[]>(new Array<number>(BAR_COUNT).fill(0));
  const pausedRef = useRef(paused);
  pausedRef.current = paused;

  useEffect(() => {
    if (!active) {
      samplesRef.current.fill(0);
      for (let i = 0; i < BAR_COUNT; i += 1) {
        barScales[i].setValue(MIN_SCALE);
      }
      return;
    }

    const unsubscribe = subscribeAudioLevel((rms) => {
      const clamped = pausedRef.current ? 0 : Math.max(0, Math.min(1, rms));
      const arr = samplesRef.current;
      for (let i = 0; i < BAR_COUNT - 1; i += 1) {
        arr[i] = arr[i + 1];
      }
      arr[BAR_COUNT - 1] = clamped;

      for (let i = 0; i < BAR_COUNT; i += 1) {
        const sample = arr[i];
        const target =
          MIN_SCALE + Math.pow(sample, 0.78) * (1 - MIN_SCALE);
        Animated.timing(barScales[i], {
          toValue: target,
          duration: 85,
          useNativeDriver: true,
        }).start();
      }
    });

    return unsubscribe;
  }, [active, subscribeAudioLevel, barScales]);

  useEffect(() => {
    if (paused) {
      samplesRef.current.fill(0);
      for (let i = 0; i < BAR_COUNT; i += 1) {
        Animated.timing(barScales[i], {
          toValue: MIN_SCALE,
          duration: 140,
          useNativeDriver: true,
        }).start();
      }
    }
  }, [paused, barScales]);

  const barColor = paused ? theme.warning : theme.text;

  return (
    <View
      style={styles.bars}
      accessibilityLabel={
        paused ? "Microphone paused" : "Live microphone level"
      }
    >
      {barScales.map((scaleY, idx) => {
        const ageAlpha = 0.28 + (idx / (BAR_COUNT - 1)) * 0.72;
        return (
          <Animated.View
            key={idx}
            style={[
              styles.bar,
              {
                backgroundColor: barColor,
                opacity: paused ? 0.38 : ageAlpha,
                transform: [{ scaleY }],
              },
            ]}
          />
        );
      })}
    </View>
  );
});

const styles = StyleSheet.create({
  bars: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    height: BAR_HEIGHT,
  },
  bar: {
    width: 2.5,
    height: BAR_HEIGHT,
    borderRadius: 1.5,
  },
});
