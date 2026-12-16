import React, { useState } from "react";
import { Modal, Pressable, StyleSheet, Text, View } from "react-native";
import * as Haptics from "expo-haptics";
import { Ionicons } from "@expo/vector-icons";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { CURATED_LIVE_MODELS } from "@peacockery-meetily/shared";

import { useTheme } from "../theme/tokens";

interface Props {
  modelId: string;
  statusColor: string;
  disabled?: boolean;
  onSelect: (modelId: string) => void;
}

export function EnginePickerButton({
  modelId,
  statusColor,
  disabled = false,
  onSelect,
}: Props) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const [open, setOpen] = useState(false);

  const active =
    CURATED_LIVE_MODELS.find((m) => m.id === modelId) ?? CURATED_LIVE_MODELS[0];

  return (
    <>
      <Pressable
        onPress={() => {
          if (!disabled) setOpen(true);
        }}
        disabled={disabled}
        style={({ pressed }) => [
          styles.pill,
          {
            backgroundColor: theme.surface,
            borderColor: theme.borderStrong,
            opacity: pressed ? 0.75 : 1,
          },
        ]}
        accessibilityRole="button"
        accessibilityLabel={`Speech engine: ${active.label}`}
      >
        <View style={[styles.dot, { backgroundColor: statusColor }]} />
        <Text
          style={[styles.pillText, { color: theme.text }]}
          numberOfLines={1}
        >
          {active.shortLabel}
        </Text>
        {!disabled && (
          <Ionicons name="chevron-down" size={12} color={theme.textMuted} />
        )}
      </Pressable>

      <Modal
        visible={open}
        transparent
        animationType="slide"
        onRequestClose={() => setOpen(false)}
      >
        <View style={[styles.backdrop, { backgroundColor: theme.scrim }]}>
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={() => setOpen(false)}
          />
          <View
            style={[
              styles.sheet,
              {
                backgroundColor: theme.surfaceElevated,
                borderTopColor: theme.border,
                paddingBottom: Math.max(insets.bottom, 16) + 8,
              },
            ]}
          >
            <View style={styles.handleWrap}>
              <View
                style={[styles.handle, { backgroundColor: theme.borderStrong }]}
              />
            </View>

            <View style={styles.sheetHeader}>
              <Text style={[styles.sheetTitle, { color: theme.text }]}>
                Speech Engine
              </Text>
              <Text style={[styles.sheetSub, { color: theme.textMuted }]}>
                Choose live transcription model for the next recording
              </Text>
            </View>

            <View style={styles.list}>
              {CURATED_LIVE_MODELS.map((model, idx) => {
                const selected = model.id === modelId;
                const isLast = idx === CURATED_LIVE_MODELS.length - 1;
                return (
                  <Pressable
                    key={model.id}
                    onPress={() => {
                      void Haptics.selectionAsync().catch(() => {});
                      onSelect(model.id);
                      setOpen(false);
                    }}
                    style={({ pressed }) => [
                      styles.row,
                      !isLast && {
                        borderBottomWidth: StyleSheet.hairlineWidth,
                        borderBottomColor: theme.border,
                      },
                      pressed && { backgroundColor: theme.surfacePressed },
                    ]}
                  >
                    <View style={styles.rowText}>
                      <View style={styles.rowTitleLine}>
                        <Text
                          style={[
                            styles.rowTitle,
                            { color: theme.text },
                          ]}
                        >
                          {model.label}
                        </Text>
                      </View>
                      <Text
                        style={[styles.rowNote, { color: theme.textMuted }]}
                      >
                        {model.note}
                      </Text>
                    </View>
                    {selected && (
                      <Ionicons
                        name="checkmark"
                        size={20}
                        color={theme.accent}
                      />
                    )}
                  </Pressable>
                );
              })}
            </View>
          </View>
        </View>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  pill: {
    height: 30,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  pillText: {
    fontSize: 12.5,
    fontWeight: "600",
    letterSpacing: -0.1,
  },
  backdrop: {
    flex: 1,
    justifyContent: "flex-end",
  },
  sheet: {
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    borderTopWidth: StyleSheet.hairlineWidth,
    width: "100%",
    maxWidth: 520,
    alignSelf: "center",
  },
  handleWrap: {
    alignItems: "center",
    paddingTop: 10,
    paddingBottom: 6,
  },
  handle: {
    width: 36,
    height: 4,
    borderRadius: 2,
  },
  sheetHeader: {
    paddingHorizontal: 20,
    paddingTop: 6,
    paddingBottom: 12,
  },
  sheetTitle: {
    fontSize: 17,
    fontWeight: "700",
    letterSpacing: -0.3,
  },
  sheetSub: {
    fontSize: 13,
    marginTop: 2,
  },
  list: {
    paddingHorizontal: 20,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingVertical: 14,
    gap: 12,
  },
  rowText: {
    flex: 1,
  },
  rowTitleLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  rowTitle: {
    fontSize: 15,
    fontWeight: "600",
    letterSpacing: -0.1,
  },
  rowNote: {
    fontSize: 12.5,
    lineHeight: 17,
    marginTop: 2,
  },
});
