import React, { useEffect, useMemo, useState } from "react";
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useTheme } from "../theme/tokens";

interface Props {
  visible: boolean;
  currentSpeaker: string | null;
  knownSpeakers: string[];
  onClose: () => void;
  onConfirm: (fromSpeaker: string, toSpeaker: string) => void;
}

export function SpeakerRenameModal({
  visible,
  currentSpeaker,
  knownSpeakers,
  onClose,
  onConfirm,
}: Props) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const [name, setName] = useState("");

  useEffect(() => {
    if (visible && currentSpeaker) {
      setName(currentSpeaker);
    }
  }, [visible, currentSpeaker]);

  const filteredSuggestions = useMemo(() => {
    const query = name.trim().toLowerCase();
    const currentLow = (currentSpeaker ?? "").trim().toLowerCase();
    return knownSpeakers
      .filter((s) => s.toLowerCase() !== currentLow)
      .filter(
        (s) =>
          !query || query === currentLow || s.toLowerCase().includes(query)
      )
      .slice(0, 14);
  }, [knownSpeakers, name, currentSpeaker]);

  if (!currentSpeaker) return null;

  const canSave = name.trim().length > 0 && name.trim() !== currentSpeaker;

  const handleSave = () => {
    if (!canSave) return;
    onConfirm(currentSpeaker, name.trim());
    onClose();
  };

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      onRequestClose={onClose}
    >
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : "height"}
        style={[styles.backdrop, { backgroundColor: theme.scrim }]}
      >
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} />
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

          <Text style={[styles.title, { color: theme.text }]}>
            Rename Speaker
          </Text>
          <Text style={[styles.hint, { color: theme.textMuted }]}>
            Updates every turn for “{currentSpeaker}” and learns their
            voiceprint for future meetings.
          </Text>

          <TextInput
            value={name}
            onChangeText={setName}
            placeholder="Enter speaker name"
            placeholderTextColor={theme.textMuted}
            autoFocus
            returnKeyType="done"
            onSubmitEditing={handleSave}
            style={[
              styles.input,
              {
                backgroundColor: theme.surfaceMuted,
                borderColor: theme.borderStrong,
                color: theme.text,
              },
            ]}
          />

          {filteredSuggestions.length > 0 && (
            <View style={styles.quickSection}>
              <Text style={[styles.quickLabel, { color: theme.textMuted }]}>
                Known voices
              </Text>
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={styles.quickRow}
                keyboardShouldPersistTaps="handled"
              >
                {filteredSuggestions.map((person) => (
                  <Pressable
                    key={person}
                    onPress={() => {
                      onConfirm(currentSpeaker, person);
                      onClose();
                    }}
                    style={({ pressed }) => [
                      styles.quickChip,
                      {
                        backgroundColor: theme.surfaceMuted,
                        borderColor: theme.borderStrong,
                        opacity: pressed ? 0.7 : 1,
                      },
                    ]}
                  >
                    <Text
                      style={[styles.quickChipText, { color: theme.text }]}
                    >
                      {person}
                    </Text>
                  </Pressable>
                ))}
              </ScrollView>
            </View>
          )}

          <View style={styles.actions}>
            <Pressable
              onPress={onClose}
              style={({ pressed }) => [
                styles.button,
                {
                  backgroundColor: theme.surfaceMuted,
                  opacity: pressed ? 0.75 : 1,
                },
              ]}
            >
              <Text
                style={[styles.buttonText, { color: theme.textSecondary }]}
              >
                Cancel
              </Text>
            </Pressable>
            <Pressable
              onPress={handleSave}
              disabled={!canSave}
              style={({ pressed }) => [
                styles.button,
                {
                  backgroundColor: canSave ? theme.primary : theme.surfaceMuted,
                  opacity: pressed && canSave ? 0.85 : 1,
                },
              ]}
            >
              <Text
                style={[
                  styles.buttonText,
                  { color: canSave ? theme.primaryText : theme.textMuted },
                ]}
              >
                Save & Learn Voice
              </Text>
            </Pressable>
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    justifyContent: "flex-end",
  },
  sheet: {
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 20,
    width: "100%",
    maxWidth: 520,
    alignSelf: "center",
  },
  handleWrap: {
    alignItems: "center",
    paddingTop: 10,
    paddingBottom: 10,
  },
  handle: {
    width: 36,
    height: 4,
    borderRadius: 2,
  },
  title: {
    fontSize: 17,
    fontWeight: "700",
    letterSpacing: -0.3,
  },
  hint: {
    fontSize: 13,
    lineHeight: 18,
    marginTop: 4,
    marginBottom: 14,
  },
  input: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontSize: 15,
  },
  quickSection: {
    marginTop: 14,
  },
  quickLabel: {
    fontSize: 11.5,
    fontWeight: "600",
    marginBottom: 8,
    textTransform: "uppercase",
    letterSpacing: 0.6,
  },
  quickRow: {
    gap: 8,
    paddingVertical: 2,
  },
  quickChip: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  quickChipText: {
    fontSize: 13,
    fontWeight: "500",
  },
  actions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: 10,
    marginTop: 18,
  },
  button: {
    paddingHorizontal: 16,
    paddingVertical: 11,
    borderRadius: 12,
  },
  buttonText: {
    fontSize: 14,
    fontWeight: "600",
  },
});
