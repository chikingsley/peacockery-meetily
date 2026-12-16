import React, { useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  Alert,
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
import * as Haptics from "expo-haptics";
import { Ionicons } from "@expo/vector-icons";
import {
  formatDurationLabel,
  VoiceApiError,
  type VoiceApiClient,
} from "@peacockery-meetily/shared";

import type { VoiceprintSummary } from "../db/database";
import {
  deleteCloudSpeaker,
  mergeCloudSpeakers,
  updateCloudSpeakerMetadata,
} from "../services/voiceprints";
import { useTheme } from "../theme/tokens";
import { filterMergeCandidates } from "./speaker-picker-filter";

interface Props {
  visible: boolean;
  speaker: VoiceprintSummary | null;
  allSpeakers: readonly VoiceprintSummary[];
  voiceClient: VoiceApiClient | null;
  onClose: () => void;
  onChanged: (statusMessage?: string) => Promise<void>;
}

function parseAliasesInput(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(",")) {
    const cleaned = part.trim();
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
  }
  return out;
}

export function VoiceprintSpeakerSheet({
  visible,
  speaker,
  allSpeakers,
  voiceClient,
  onClose,
  onChanged,
}: Props) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();

  const [displayName, setDisplayName] = useState("");
  const [company, setCompany] = useState("");
  const [email, setEmail] = useState("");
  const [aliasesInput, setAliasesInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [conflictTarget, setConflictTarget] =
    useState<VoiceprintSummary | null>(null);
  const [showMergePicker, setShowMergePicker] = useState(false);
  const [mergeQuery, setMergeQuery] = useState("");

  useEffect(() => {
    if (!visible || !speaker) return;
    setDisplayName(speaker.speaker_name);
    setCompany(speaker.company ?? "");
    setEmail(speaker.email ?? "");
    setAliasesInput((speaker.aliases ?? []).join(", "));
    setErrorMessage(null);
    setConflictTarget(null);
    setShowMergePicker(false);
    setMergeQuery("");
  }, [visible, speaker]);

  const mergeCandidates = useMemo(
    () => filterMergeCandidates(allSpeakers, speaker?.id, mergeQuery),
    [allSpeakers, speaker?.id, mergeQuery]
  );

  if (!speaker) return null;

  const canEditCloud = Boolean(speaker.id && voiceClient);

  const performMergeInto = async (target: VoiceprintSummary) => {
    if (!voiceClient || !speaker.id || !target.id) return;
    setBusy(true);
    setErrorMessage(null);
    try {
      const merged = await mergeCloudSpeakers(voiceClient, target.id, speaker.id);
      void Haptics.notificationAsync(
        Haptics.NotificationFeedbackType.Success
      ).catch(() => {});
      await onChanged(
        `Merged "${speaker.speaker_name}" into "${merged.speaker.display_name}" (${merged.moved_sample_count} sample(s) moved).`
      );
      onClose();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const confirmMerge = (target: VoiceprintSummary) => {
    Alert.alert(
      "Merge speakers?",
      `Merge "${speaker.speaker_name}" into "${target.speaker_name}"? Samples and aliases will be combined under "${target.speaker_name}".`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Merge",
          onPress: () => void performMergeInto(target),
        },
      ]
    );
  };

  const handleSave = async () => {
    if (!voiceClient || !speaker.id || busy) return;
    const trimmedName = displayName.trim();
    if (!trimmedName) {
      setErrorMessage("Display name cannot be empty.");
      return;
    }

    setBusy(true);
    setErrorMessage(null);
    setConflictTarget(null);
    try {
      const aliases = parseAliasesInput(aliasesInput);
      await updateCloudSpeakerMetadata(voiceClient, speaker.id, {
        display_name: trimmedName,
        company: company.trim() || null,
        email: email.trim() || null,
        aliases,
        ...(speaker.revision != null && speaker.revision > 0
          ? { expected_revision: speaker.revision }
          : {}),
      });
      void Haptics.notificationAsync(
        Haptics.NotificationFeedbackType.Success
      ).catch(() => {});
      await onChanged(`Updated "${trimmedName}".`);
      onClose();
    } catch (err) {
      if (err instanceof VoiceApiError && err.status === 409) {
        const lower = trimmedName.toLowerCase();
        const existingTarget =
          allSpeakers.find(
            (item) =>
              item.id &&
              item.id !== speaker.id &&
              item.speaker_name.trim().toLowerCase() === lower
          ) ?? null;
        setConflictTarget(existingTarget);
        setErrorMessage(
          existingTarget
            ? `A speaker named "${existingTarget.speaker_name}" already exists. Merge instead to combine their samples.`
            : err.message
        );
      } else {
        setErrorMessage(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = () => {
    if (!voiceClient || !speaker.id || busy) return;
    const speakerId = speaker.id;
    Alert.alert(
      "Delete speaker?",
      `Remove "${speaker.speaker_name}" and all ${speaker.sample_count} voiceprint sample(s) from namespace "${speaker.namespace}"?`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Delete",
          style: "destructive",
          onPress: async () => {
            setBusy(true);
            setErrorMessage(null);
            try {
              await deleteCloudSpeaker(voiceClient, speakerId);
              void Haptics.notificationAsync(
                Haptics.NotificationFeedbackType.Success
              ).catch(() => {});
              await onChanged(`Deleted "${speaker.speaker_name}".`);
              onClose();
            } catch (err) {
              setErrorMessage(err instanceof Error ? err.message : String(err));
            } finally {
              setBusy(false);
            }
          },
        },
      ]
    );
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

          <View style={styles.headerRow}>
            <View style={{ flex: 1 }}>
              <Text
                style={[styles.title, { color: theme.text }]}
                numberOfLines={1}
              >
                {speaker.speaker_name}
              </Text>
              <Text style={[styles.subtitle, { color: theme.textMuted }]}>
                {speaker.sample_count} sample
                {speaker.sample_count === 1 ? "" : "s"} ·{" "}
                {formatDurationLabel(speaker.total_speech_seconds)} ·{" "}
                {speaker.namespace}
              </Text>
            </View>
            <Pressable
              onPress={onClose}
              hitSlop={10}
              accessibilityRole="button"
              accessibilityLabel="Close speaker manager"
            >
              <Ionicons name="close" size={20} color={theme.textMuted} />
            </Pressable>
          </View>

          <ScrollView
            style={styles.bodyScroll}
            contentContainerStyle={styles.bodyContent}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
          >
            {!canEditCloud ? (
              <View
                style={[
                  styles.noticeBox,
                  {
                    backgroundColor: theme.surfaceMuted,
                    borderColor: theme.border,
                  },
                ]}
              >
                <Text style={[styles.noticeText, { color: theme.textSecondary }]}>
                  {!voiceClient
                    ? "Connect Peacockery Voice in Settings to manage cloud voiceprints."
                    : "Tap Sync Now in Settings to link this local speaker with the cloud gallery before editing."}
                </Text>
              </View>
            ) : (
              <>
                <View style={styles.fieldGroup}>
                  <Text
                    style={[styles.fieldLabel, { color: theme.textSecondary }]}
                  >
                    Display Name
                  </Text>
                  <TextInput
                    value={displayName}
                    onChangeText={(val) => {
                      setDisplayName(val);
                      setConflictTarget(null);
                    }}
                    placeholder="Speaker name"
                    placeholderTextColor={theme.textMuted}
                    style={[
                      styles.input,
                      {
                        backgroundColor: theme.surfaceMuted,
                        borderColor: theme.borderStrong,
                        color: theme.text,
                      },
                    ]}
                  />
                </View>

                <View style={styles.fieldGroup}>
                  <Text
                    style={[styles.fieldLabel, { color: theme.textSecondary }]}
                  >
                    Company
                  </Text>
                  <TextInput
                    value={company}
                    onChangeText={setCompany}
                    placeholder="Optional company"
                    placeholderTextColor={theme.textMuted}
                    style={[
                      styles.input,
                      {
                        backgroundColor: theme.surfaceMuted,
                        borderColor: theme.border,
                        color: theme.text,
                      },
                    ]}
                  />
                </View>

                <View style={styles.fieldGroup}>
                  <Text
                    style={[styles.fieldLabel, { color: theme.textSecondary }]}
                  >
                    Email
                  </Text>
                  <TextInput
                    value={email}
                    onChangeText={setEmail}
                    placeholder="Optional email"
                    placeholderTextColor={theme.textMuted}
                    keyboardType="email-address"
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={[
                      styles.input,
                      {
                        backgroundColor: theme.surfaceMuted,
                        borderColor: theme.border,
                        color: theme.text,
                      },
                    ]}
                  />
                </View>

                <View style={styles.fieldGroup}>
                  <Text
                    style={[styles.fieldLabel, { color: theme.textSecondary }]}
                  >
                    Aliases (comma-separated)
                  </Text>
                  <TextInput
                    value={aliasesInput}
                    onChangeText={setAliasesInput}
                    placeholder="e.g. Alex, A. Rivera"
                    placeholderTextColor={theme.textMuted}
                    style={[
                      styles.input,
                      {
                        backgroundColor: theme.surfaceMuted,
                        borderColor: theme.border,
                        color: theme.text,
                      },
                    ]}
                  />
                </View>

                {errorMessage && (
                  <View
                    style={[
                      styles.errorBox,
                      {
                        backgroundColor: theme.dangerSoft,
                        borderColor: theme.danger,
                      },
                    ]}
                  >
                    <Text style={[styles.errorText, { color: theme.danger }]}>
                      {errorMessage}
                    </Text>
                    {conflictTarget && (
                      <Pressable
                        onPress={() => confirmMerge(conflictTarget)}
                        disabled={busy}
                        style={({ pressed }) => [
                          styles.conflictBtn,
                          {
                            backgroundColor: theme.primary,
                            opacity: pressed ? 0.85 : 1,
                          },
                        ]}
                      >
                        <Text
                          style={[
                            styles.conflictBtnText,
                            { color: theme.primaryText },
                          ]}
                        >
                          Merge into {conflictTarget.speaker_name} instead
                        </Text>
                      </Pressable>
                    )}
                  </View>
                )}

                <Pressable
                  onPress={() => void handleSave()}
                  disabled={busy}
                  style={({ pressed }) => [
                    styles.primaryFullBtn,
                    {
                      backgroundColor: theme.primary,
                      opacity: pressed || busy ? 0.8 : 1,
                    },
                  ]}
                >
                  {busy ? (
                    <ActivityIndicator size="small" color={theme.primaryText} />
                  ) : (
                    <Text
                      style={[
                        styles.primaryFullBtnText,
                        { color: theme.primaryText },
                      ]}
                    >
                      Save Changes
                    </Text>
                  )}
                </Pressable>

                {/* Merge into another speaker */}
                <View
                  style={[
                    styles.actionSection,
                    { borderTopColor: theme.border },
                  ]}
                >
                  <Pressable
                    onPress={() => setShowMergePicker((v) => !v)}
                    disabled={busy}
                    style={({ pressed }) => [
                      styles.actionRow,
                      {
                        backgroundColor: pressed
                          ? theme.surfacePressed
                          : theme.surface,
                        borderColor: theme.border,
                      },
                    ]}
                  >
                    <Ionicons
                      name="git-merge-outline"
                      size={18}
                      color={theme.text}
                    />
                    <Text style={[styles.actionRowText, { color: theme.text }]}>
                      Merge into another speaker
                    </Text>
                    <Ionicons
                      name={showMergePicker ? "chevron-up" : "chevron-down"}
                      size={17}
                      color={theme.textMuted}
                    />
                  </Pressable>

                  {showMergePicker && (
                    <View style={styles.mergeBox}>
                      <TextInput
                        value={mergeQuery}
                        onChangeText={setMergeQuery}
                        placeholder="Search target speaker"
                        placeholderTextColor={theme.textMuted}
                        style={[
                          styles.input,
                          {
                            backgroundColor: theme.surfaceMuted,
                            borderColor: theme.border,
                            color: theme.text,
                          },
                        ]}
                      />
                      {mergeCandidates.length === 0 ? (
                        <Text
                          style={[styles.emptyMerge, { color: theme.textMuted }]}
                        >
                          No other cloud speakers match.
                        </Text>
                      ) : (
                        <View
                          style={[
                            styles.mergeList,
                            {
                              backgroundColor: theme.surface,
                              borderColor: theme.border,
                            },
                          ]}
                        >
                          {mergeCandidates.map((target, idx) => {
                            const sub = [target.company, target.email]
                              .filter(Boolean)
                              .join(" · ");
                            const isLast = idx === mergeCandidates.length - 1;
                            return (
                              <Pressable
                                key={target.id!}
                                onPress={() => confirmMerge(target)}
                                disabled={busy}
                                style={({ pressed }) => [
                                  styles.mergeRow,
                                  !isLast && {
                                    borderBottomWidth: StyleSheet.hairlineWidth,
                                    borderBottomColor: theme.border,
                                  },
                                  pressed && {
                                    backgroundColor: theme.surfacePressed,
                                  },
                                ]}
                              >
                                <View style={{ flex: 1 }}>
                                  <Text
                                    style={[
                                      styles.mergeName,
                                      { color: theme.text },
                                    ]}
                                    numberOfLines={1}
                                  >
                                    {target.speaker_name}
                                  </Text>
                                  {sub.length > 0 && (
                                    <Text
                                      style={[
                                        styles.mergeSub,
                                        { color: theme.textMuted },
                                      ]}
                                      numberOfLines={1}
                                    >
                                      {sub}
                                    </Text>
                                  )}
                                </View>
                                <Text
                                  style={[
                                    styles.mergeBadge,
                                    { color: theme.accent },
                                  ]}
                                >
                                  Merge
                                </Text>
                              </Pressable>
                            );
                          })}
                        </View>
                      )}
                    </View>
                  )}

                  <Pressable
                    onPress={handleDelete}
                    disabled={busy}
                    style={({ pressed }) => [
                      styles.deleteBtn,
                      {
                        backgroundColor: theme.dangerSoft,
                        borderColor: theme.danger,
                        opacity: pressed || busy ? 0.75 : 1,
                      },
                    ]}
                  >
                    <Ionicons
                      name="trash-outline"
                      size={17}
                      color={theme.danger}
                    />
                    <Text
                      style={[styles.deleteBtnText, { color: theme.danger }]}
                    >
                      Delete Speaker
                    </Text>
                  </Pressable>
                </View>
              </>
            )}
          </ScrollView>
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
    maxWidth: 540,
    maxHeight: "88%",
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
  headerRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 12,
    marginBottom: 14,
  },
  title: {
    fontSize: 17.5,
    fontWeight: "700",
    letterSpacing: -0.3,
  },
  subtitle: {
    fontSize: 12.5,
    marginTop: 2,
    fontVariant: ["tabular-nums"],
  },
  bodyScroll: {
    maxHeight: 500,
  },
  bodyContent: {
    gap: 12,
    paddingBottom: 8,
  },
  noticeBox: {
    padding: 14,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  noticeText: {
    fontSize: 13.5,
    lineHeight: 19,
  },
  fieldGroup: {
    gap: 5,
  },
  fieldLabel: {
    fontSize: 12,
    fontWeight: "600",
  },
  input: {
    height: 42,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    fontSize: 14.5,
  },
  errorBox: {
    padding: 12,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  errorText: {
    fontSize: 13,
    lineHeight: 18,
    fontWeight: "500",
  },
  conflictBtn: {
    alignSelf: "flex-start",
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
  },
  conflictBtnText: {
    fontSize: 12.5,
    fontWeight: "600",
  },
  primaryFullBtn: {
    height: 44,
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
    marginTop: 2,
  },
  primaryFullBtnText: {
    fontSize: 14.5,
    fontWeight: "600",
  },
  actionSection: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 14,
    marginTop: 4,
    gap: 10,
  },
  actionRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  actionRowText: {
    flex: 1,
    fontSize: 14,
    fontWeight: "600",
  },
  mergeBox: {
    gap: 8,
  },
  emptyMerge: {
    fontSize: 12.5,
    paddingHorizontal: 4,
  },
  mergeList: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  mergeRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  mergeName: {
    fontSize: 14,
    fontWeight: "500",
  },
  mergeSub: {
    fontSize: 12,
    marginTop: 1,
  },
  mergeBadge: {
    fontSize: 12.5,
    fontWeight: "600",
  },
  deleteBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    height: 42,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  deleteBtnText: {
    fontSize: 14,
    fontWeight: "600",
  },
});
