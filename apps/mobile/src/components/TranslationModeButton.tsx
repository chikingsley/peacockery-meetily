import React, { useState } from "react";
import {
  Modal,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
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

export function TranslationModeButton({ mode, onSelect, compact = false }: Props) {
  const theme = useTheme();
  const [open, setOpen] = useState(false);

  const active =
    CAPTION_TRANSLATION_OPTIONS.find((opt) => opt.value === mode) ??
    CAPTION_TRANSLATION_OPTIONS[0];
  const highlighted = mode === "both" || mode === "zh-TW" || mode === "en";

  return (
    <>
      <Pressable
        onPress={() => setOpen(true)}
        style={({ pressed }) => [
          styles.pill,
          compact && styles.pillCompact,
          {
            backgroundColor: highlighted ? theme.primarySoft : theme.surfaceMuted,
            borderColor: highlighted ? theme.primary : theme.border,
            opacity: pressed ? 0.8 : 1,
          },
        ]}
        accessibilityRole="button"
        accessibilityLabel={`Caption translation: ${active.menuLabel}`}
      >
        <Ionicons
          name="language"
          size={15}
          color={highlighted ? theme.primary : theme.textMuted}
        />
        <Text
          style={[
            styles.pillText,
            { color: highlighted ? theme.primary : theme.textSecondary },
          ]}
          numberOfLines={1}
        >
          {active.buttonLabel}
        </Text>
        <Ionicons
          name="chevron-down"
          size={13}
          color={highlighted ? theme.primary : theme.textMuted}
        />
      </Pressable>

      <Modal
        visible={open}
        transparent
        animationType="fade"
        onRequestClose={() => setOpen(false)}
      >
        <Pressable style={styles.backdrop} onPress={() => setOpen(false)}>
          <Pressable
            style={[
              styles.sheet,
              {
                backgroundColor: theme.surfaceElevated,
                borderColor: theme.border,
              },
            ]}
            onPress={(e) => e.stopPropagation()}
          >
            <View style={styles.sheetHeader}>
              <Text style={[styles.sheetTitle, { color: theme.text }]}>
                Caption Translation
              </Text>
              <Pressable onPress={() => setOpen(false)} hitSlop={10}>
                <Ionicons name="close" size={22} color={theme.textMuted} />
              </Pressable>
            </View>
            <Text style={[styles.sheetSub, { color: theme.textMuted }]}>
              Applies across live recording and past meetings
            </Text>

            <View style={styles.optionsList}>
              {CAPTION_TRANSLATION_OPTIONS.map((option) => {
                const selected = option.value === mode;
                return (
                  <Pressable
                    key={option.value}
                    onPress={() => {
                      onSelect(option.value);
                      setOpen(false);
                    }}
                    style={({ pressed }) => [
                      styles.optionRow,
                      {
                        backgroundColor: selected
                          ? theme.primarySoft
                          : pressed
                            ? theme.surfaceMuted
                            : "transparent",
                        borderColor: selected ? theme.primary : theme.border,
                      },
                    ]}
                  >
                    <View style={styles.optionTextWrap}>
                      <View style={styles.optionTitleRow}>
                        <Text
                          style={[
                            styles.optionTitle,
                            { color: selected ? theme.primary : theme.text },
                          ]}
                        >
                          {option.menuLabel}
                        </Text>
                        <View
                          style={[
                            styles.badge,
                            { backgroundColor: theme.surfaceMuted },
                          ]}
                        >
                          <Text
                            style={[
                              styles.badgeText,
                              { color: theme.textSecondary },
                            ]}
                          >
                            {option.buttonLabel}
                          </Text>
                        </View>
                      </View>
                      <Text
                        style={[
                          styles.optionDesc,
                          { color: theme.textMuted },
                        ]}
                      >
                        {option.description}
                      </Text>
                    </View>
                    {selected ? (
                      <Ionicons
                        name="checkmark-circle"
                        size={22}
                        color={theme.primary}
                      />
                    ) : (
                      <Ionicons
                        name="ellipse-outline"
                        size={22}
                        color={theme.borderStrong}
                      />
                    )}
                  </Pressable>
                );
              })}
            </View>
          </Pressable>
        </Pressable>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  pill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: 1,
  },
  pillCompact: {
    paddingHorizontal: 9,
    paddingVertical: 5,
  },
  pillText: {
    fontSize: 13,
    fontWeight: "600",
  },
  backdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.45)",
    justifyContent: "flex-end",
    padding: 16,
  },
  sheet: {
    borderRadius: 20,
    borderWidth: 1,
    padding: 20,
    maxWidth: 480,
    width: "100%",
    alignSelf: "center",
  },
  sheetHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  sheetTitle: {
    fontSize: 18,
    fontWeight: "700",
  },
  sheetSub: {
    fontSize: 13,
    marginTop: 4,
    marginBottom: 14,
  },
  optionsList: {
    gap: 10,
  },
  optionRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    padding: 14,
    borderRadius: 14,
    borderWidth: 1,
    gap: 12,
  },
  optionTextWrap: {
    flex: 1,
  },
  optionTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  optionTitle: {
    fontSize: 15,
    fontWeight: "600",
  },
  badge: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 6,
  },
  badgeText: {
    fontSize: 11,
    fontWeight: "600",
  },
  optionDesc: {
    fontSize: 12.5,
    marginTop: 3,
  },
});
