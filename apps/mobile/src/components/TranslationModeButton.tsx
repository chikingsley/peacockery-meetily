import React, { useState } from "react";
import { Modal, Pressable, StyleSheet, Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  CAPTION_TRANSLATION_OPTIONS,
  type CaptionTranslationMode,
} from "@peacockery-meetily/shared";

import { useTheme } from "../theme/tokens";

interface Props {
  mode: CaptionTranslationMode;
  onSelect: (mode: CaptionTranslationMode) => void;
  compact?: boolean;
}

function compactModeLabel(mode: CaptionTranslationMode): string {
  switch (mode) {
    case "both":
      return "EN↔繁";
    case "zh-TW":
      return "繁中";
    case "en":
      return "EN";
    case "off":
      return "Off";
  }
}

export function TranslationModeButton({
  mode,
  onSelect,
  compact = false,
}: Props) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const [open, setOpen] = useState(false);

  const active =
    CAPTION_TRANSLATION_OPTIONS.find((opt) => opt.value === mode) ??
    CAPTION_TRANSLATION_OPTIONS[0];
  const highlighted = mode !== "off";

  return (
    <>
      <Pressable
        onPress={() => setOpen(true)}
        style={({ pressed }) => [
          styles.pill,
          compact && styles.pillCompact,
          {
            backgroundColor: highlighted ? theme.accentSoft : theme.surface,
            borderColor: highlighted ? theme.accentBorder : theme.borderStrong,
            opacity: pressed ? 0.75 : 1,
          },
        ]}
        accessibilityRole="button"
        accessibilityLabel={`Caption translation: ${active.menuLabel}`}
      >
        <Ionicons
          name="language"
          size={14}
          color={highlighted ? theme.accent : theme.textMuted}
        />
        <Text
          style={[
            styles.pillText,
            { color: highlighted ? theme.accent : theme.textSecondary },
          ]}
          numberOfLines={1}
        >
          {compactModeLabel(mode)}
        </Text>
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
                Caption Translation
              </Text>
              <Text style={[styles.sheetSub, { color: theme.textMuted }]}>
                Applies across live recording and past meetings
              </Text>
            </View>

            <View style={styles.optionsList}>
              {CAPTION_TRANSLATION_OPTIONS.map((option, idx) => {
                const selected = option.value === mode;
                const isLast = idx === CAPTION_TRANSLATION_OPTIONS.length - 1;
                return (
                  <Pressable
                    key={option.value}
                    onPress={() => {
                      onSelect(option.value);
                      setOpen(false);
                    }}
                    style={({ pressed }) => [
                      styles.optionRow,
                      !isLast && {
                        borderBottomWidth: StyleSheet.hairlineWidth,
                        borderBottomColor: theme.border,
                      },
                      pressed && { backgroundColor: theme.surfacePressed },
                    ]}
                  >
                    <View style={styles.optionTextWrap}>
                      <Text
                        style={[
                          styles.optionTitle,
                          { color: theme.text },
                        ]}
                      >
                        {option.menuLabel}
                      </Text>
                      <Text
                        style={[
                          styles.optionDesc,
                          { color: theme.textMuted },
                        ]}
                      >
                        {option.description}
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
    gap: 5,
    paddingHorizontal: 10,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  pillCompact: {
    paddingHorizontal: 9,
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
  optionsList: {
    paddingHorizontal: 20,
  },
  optionRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingVertical: 14,
    gap: 12,
  },
  optionTextWrap: {
    flex: 1,
  },
  optionTitle: {
    fontSize: 15,
    fontWeight: "600",
    letterSpacing: -0.1,
  },
  optionDesc: {
    fontSize: 12.5,
    lineHeight: 17,
    marginTop: 2,
  },
});
