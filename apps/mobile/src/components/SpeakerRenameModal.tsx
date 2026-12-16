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
import { Ionicons } from "@expo/vector-icons";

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
      .filter((s) => !query || query === currentLow || s.toLowerCase().includes(query))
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
        style={styles.backdrop}
      >
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} />
        <View
          style={[
            styles.sheet,
            {
              backgroundColor: theme.surfaceElevated,
              borderColor: theme.border,
            },
          ]}
        >
          <View style={styles.header}>
            <Text style={[styles.title, { color: theme.text }]}>
              Rename Speaker
            </Text>
            <Pressable onPress={onClose} hitSlop={10}>
              <Ionicons name="close" size={22} color={theme.textMuted} />
            </Pressable>
          </View>

          <Text style={[styles.hint, { color: theme.textMuted }]}>
            Updates every turn for “{currentSpeaker}” and learns their
            voiceprint for future meetings.
          </Text>

          <TextInput
            value={name}
            onChangeText={setName}
            placeholder="Enter speaker name (e.g. Chi Ejimofor)"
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
                Known team voices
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
                        backgroundColor: theme.primarySoft,
                        borderColor: theme.primary,
                        opacity: pressed ? 0.75 : 1,
                      },
                    ]}
                  >
                    <Text
                      style={[styles.quickChipText, { color: theme.primary }]}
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
              style={[
                styles.button,
                { backgroundColor: theme.surfaceMuted },
              ]}
            >
              <Text style={[styles.buttonText, { color: theme.textSecondary }]}>
                Cancel
              </Text>
            </Pressable>
            <Pressable
              onPress={handleSave}
              disabled={!canSave}
              style={[
                styles.button,
                {
                  backgroundColor: canSave ? theme.primary : theme.surfaceMuted,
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
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  title: {
    fontSize: 18,
    fontWeight: "700",
  },
  hint: {
    fontSize: 13,
    lineHeight: 18,
    marginTop: 6,
    marginBottom: 14,
  },
  input: {
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontSize: 15,
  },
  quickSection: {
    marginTop: 14,
  },
  quickLabel: {
    fontSize: 12,
    fontWeight: "600",
    marginBottom: 8,
    textTransform: "uppercase",
    letterSpacing: 0.4,
  },
  quickRow: {
    gap: 8,
    paddingVertical: 2,
  },
  quickChip: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: 1,
  },
  quickChipText: {
    fontSize: 13,
    fontWeight: "600",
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
