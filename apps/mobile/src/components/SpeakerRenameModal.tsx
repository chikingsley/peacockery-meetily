import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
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
import { Ionicons } from "@expo/vector-icons";
import {
  isGenericSpeakerLabel,
  type WorkspaceContact,
} from "@peacockery-meetily/shared";

import type { VoiceprintSummary } from "../db/database";
import {
  loadPhoneContactsIfGranted,
  requestAndLoadPhoneContacts,
  type ContactsPermissionStatus,
  type PhoneContact,
} from "../services/contacts";
import { useTheme } from "../theme/tokens";
import {
  buildSpeakerPickerSections,
  executeSpeakerRenameSubmit,
} from "./speaker-picker-filter";

export interface SpeakerRenameSelection {
  name: string;
  email?: string | null;
  company?: string | null;
  phone?: string | null;
  contactRef?: string | null;
}

interface Props {
  visible: boolean;
  currentSpeaker: string | null;
  meetingSpeakers?: string[];
  meetingParticipants?: string[];
  suggestedNames?: string[];
  voiceprintSpeakers: VoiceprintSummary[];
  workspaceContacts?: readonly WorkspaceContact[];
  meLabel?: string;
  onClose: () => void;
  onConfirm: (
    fromSpeaker: string,
    selection: SpeakerRenameSelection
  ) => void | Promise<void>;
}

export function SpeakerRenameModal({
  visible,
  currentSpeaker,
  meetingSpeakers = [],
  meetingParticipants = [],
  suggestedNames = [],
  voiceprintSpeakers,
  workspaceContacts = [],
  meLabel,
  onClose,
  onConfirm,
}: Props) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const [name, setName] = useState("");
  const [contactsStatus, setContactsStatus] =
    useState<ContactsPermissionStatus>("undetermined");
  const [phoneContacts, setPhoneContacts] = useState<PhoneContact[]>([]);
  const [loadingContacts, setLoadingContacts] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const submittingRef = useRef(false);

  useEffect(() => {
    if (!visible || !currentSpeaker) return;
    setName(isGenericSpeakerLabel(currentSpeaker) ? "" : currentSpeaker);
    setErrorMessage(null);
    setSubmitting(false);
    submittingRef.current = false;

    // Silently read contacts if permission was already granted; never nag on open.
    let active = true;
    void loadPhoneContactsIfGranted().then((res) => {
      if (!active) return;
      setContactsStatus(res.status);
      if (res.status === "granted") {
        setPhoneContacts(res.contacts);
      }
    });
    return () => {
      active = false;
    };
  }, [visible, currentSpeaker]);

  const sections = useMemo(() => {
    if (!currentSpeaker) {
      return {
        meetingOptions: [],
        cloudSpeakers: [],
        workspaceContacts: [],
        totalWorkspaceContactsCount: 0,
        contacts: [],
        totalContactsCount: 0,
        isFiltered: false,
      };
    }
    return buildSpeakerPickerSections({
      currentSpeaker,
      query: name,
      meLabel,
      meetingSpeakers,
      meetingParticipants,
      suggestedNames,
      voiceprintSpeakers,
      workspaceContacts,
      phoneContacts,
    });
  }, [
    currentSpeaker,
    name,
    meLabel,
    meetingSpeakers,
    meetingParticipants,
    suggestedNames,
    voiceprintSpeakers,
    workspaceContacts,
    phoneContacts,
  ]);

  if (!currentSpeaker) return null;

  const trimmed = name.trim();
  const canSave = !submitting && trimmed.length > 0 && trimmed !== currentSpeaker;

  const handleRequestClose = () => {
    if (submittingRef.current) return;
    onClose();
  };

  const handleConfirm = (selection: SpeakerRenameSelection) => {
    void executeSpeakerRenameSubmit({
      inFlightRef: submittingRef,
      fromSpeaker: currentSpeaker,
      selection,
      onConfirm,
      onSubmittingChange: setSubmitting,
      onError: setErrorMessage,
      onClose,
    });
  };

  const handleSave = () => {
    if (!canSave) return;
    handleConfirm({ name: trimmed });
  };

  const handleLoadContacts = async () => {
    if (loadingContacts) return;
    setLoadingContacts(true);
    try {
      const res = await requestAndLoadPhoneContacts();
      setContactsStatus(res.status);
      setPhoneContacts(res.contacts);
    } finally {
      setLoadingContacts(false);
    }
  };

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      onRequestClose={handleRequestClose}
    >
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : "height"}
        style={[styles.backdrop, { backgroundColor: theme.scrim }]}
      >
        <Pressable style={StyleSheet.absoluteFill} onPress={handleRequestClose} />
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
            Updates every turn for “{currentSpeaker}” and updates their
            voiceprint for future meetings.
          </Text>

          <View
            style={[
              styles.inputWrap,
              {
                backgroundColor: theme.surfaceMuted,
                borderColor: theme.borderStrong,
              },
            ]}
          >
            <Ionicons name="search" size={16} color={theme.textMuted} />
            <TextInput
              value={name}
              onChangeText={(val) => {
                setName(val);
                if (errorMessage) setErrorMessage(null);
              }}
              editable={!submitting}
              placeholder="Search people or enter a name"
              placeholderTextColor={theme.textMuted}
              autoFocus
              selectTextOnFocus
              returnKeyType="done"
              onSubmitEditing={handleSave}
              style={[styles.input, { color: theme.text }]}
            />
            {name.length > 0 && !submitting && (
              <Pressable
                onPress={() => {
                  setName("");
                  if (errorMessage) setErrorMessage(null);
                }}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel="Clear search"
              >
                <Ionicons
                  name="close-circle"
                  size={17}
                  color={theme.textMuted}
                />
              </Pressable>
            )}
          </View>

          {errorMessage && (
            <View
              accessibilityRole="alert"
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
            </View>
          )}

          <ScrollView
            style={styles.resultsScroll}
            contentContainerStyle={styles.resultsContent}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
          >
            {/* 1. Current meeting / voiceprint suggestions */}
            {sections.meetingOptions.length > 0 && (
              <View style={styles.sectionBlock}>
                <Text style={[styles.sectionLabel, { color: theme.textMuted }]}>
                  In this meeting
                </Text>
                <View style={styles.chipWrap}>
                  {sections.meetingOptions.map((opt) => (
                    <Pressable
                      key={`mtg:${opt.name}`}
                      onPress={() => handleConfirm({ name: opt.name })}
                      disabled={submitting}
                      style={({ pressed }) => [
                        styles.quickChip,
                        {
                          backgroundColor:
                            opt.badge === "Suggested"
                              ? theme.accentSoft
                              : theme.surfaceMuted,
                          borderColor:
                            opt.badge === "Suggested"
                              ? theme.accentBorder
                              : theme.borderStrong,
                          opacity: pressed ? 0.72 : 1,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.quickChipText,
                          {
                            color:
                              opt.badge === "Suggested"
                                ? theme.accent
                                : theme.text,
                          },
                        ]}
                      >
                        {opt.name}
                      </Text>
                      <Text
                        style={[
                          styles.quickChipMeta,
                          { color: theme.textMuted },
                        ]}
                      >
                        {opt.badge}
                      </Text>
                    </Pressable>
                  ))}
                </View>
              </View>
            )}

            {/* 2. Cloud Voiceprints */}
            {sections.cloudSpeakers.length > 0 && (
              <View style={styles.sectionBlock}>
                <Text style={[styles.sectionLabel, { color: theme.textMuted }]}>
                  Cloud Voiceprints ({sections.cloudSpeakers.length})
                </Text>
                <View
                  style={[
                    styles.listCard,
                    {
                      backgroundColor: theme.surface,
                      borderColor: theme.border,
                    },
                  ]}
                >
                  {sections.cloudSpeakers.map((spk, idx) => {
                    const subtitle = [spk.company, spk.email]
                      .filter(Boolean)
                      .join(" · ");
                    const isLast = idx === sections.cloudSpeakers.length - 1;
                    return (
                      <Pressable
                        key={spk.id ?? `vp:${spk.speaker_name}`}
                        disabled={submitting}
                        onPress={() =>
                          handleConfirm({
                            name: spk.speaker_name,
                            email: spk.email,
                            company: spk.company,
                            phone: spk.phone,
                            contactRef: spk.contact_ref,
                          })
                        }
                        style={({ pressed }) => [
                          styles.personRow,
                          !isLast && {
                            borderBottomWidth: StyleSheet.hairlineWidth,
                            borderBottomColor: theme.border,
                          },
                          pressed && { backgroundColor: theme.surfacePressed },
                        ]}
                      >
                        <View style={styles.personTextWrap}>
                          <Text
                            style={[styles.personName, { color: theme.text }]}
                            numberOfLines={1}
                          >
                            {spk.speaker_name}
                          </Text>
                          {subtitle.length > 0 && (
                            <Text
                              style={[
                                styles.personSub,
                                { color: theme.textMuted },
                              ]}
                              numberOfLines={1}
                            >
                              {subtitle}
                            </Text>
                          )}
                        </View>
                        <View
                          style={[
                            styles.badgePill,
                            {
                              backgroundColor: theme.surfaceMuted,
                              borderColor: theme.border,
                            },
                          ]}
                        >
                          <Text
                            style={[
                              styles.badgeText,
                              { color: theme.textSecondary },
                            ]}
                          >
                            {spk.sample_count > 0
                              ? `${spk.sample_count}×`
                              : "Cloud"}
                          </Text>
                        </View>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            )}

            {/* 3. Workspace Contacts */}
            {sections.workspaceContacts.length > 0 && (
              <View style={styles.sectionBlock}>
                <Text style={[styles.sectionLabel, { color: theme.textMuted }]}>
                  Workspace Contacts ({sections.workspaceContacts.length}
                  {sections.isFiltered ||
                  sections.workspaceContacts.length ===
                    sections.totalWorkspaceContactsCount
                    ? ""
                    : ` of ${sections.totalWorkspaceContactsCount}`}
                  )
                </Text>
                <View
                  style={[
                    styles.listCard,
                    {
                      backgroundColor: theme.surface,
                      borderColor: theme.border,
                    },
                  ]}
                >
                  {sections.workspaceContacts.map((contact, idx) => {
                    const subtitle = [
                      contact.company,
                      contact.role,
                      contact.email ?? contact.phone,
                    ]
                      .filter(Boolean)
                      .join(" · ");
                    const isLast = idx === sections.workspaceContacts.length - 1;
                    return (
                      <Pressable
                        key={`workspace:${contact.id}`}
                        disabled={submitting}
                        onPress={() =>
                          handleConfirm({
                            name: contact.display_name,
                            email: contact.email,
                            company: contact.company,
                            phone: contact.phone,
                            contactRef: `workspace:${contact.id}`,
                          })
                        }
                        style={({ pressed }) => [
                          styles.personRow,
                          !isLast && {
                            borderBottomWidth: StyleSheet.hairlineWidth,
                            borderBottomColor: theme.border,
                          },
                          pressed && { backgroundColor: theme.surfacePressed },
                        ]}
                      >
                        <View style={styles.personTextWrap}>
                          <Text
                            style={[styles.personName, { color: theme.text }]}
                            numberOfLines={1}
                          >
                            {contact.display_name}
                          </Text>
                          {subtitle.length > 0 && (
                            <Text
                              style={[
                                styles.personSub,
                                { color: theme.textMuted },
                              ]}
                              numberOfLines={1}
                            >
                              {subtitle}
                            </Text>
                          )}
                        </View>
                        <View
                          style={[
                            styles.badgePill,
                            {
                              backgroundColor: theme.surfaceMuted,
                              borderColor: theme.border,
                            },
                          ]}
                        >
                          <Text
                            style={[
                              styles.badgeText,
                              { color: theme.textSecondary },
                            ]}
                          >
                            Workspace
                          </Text>
                        </View>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            )}

            {/* 4. Phone Contacts */}
            {contactsStatus !== "unavailable" && (
              <View style={styles.sectionBlock}>
                <Text style={[styles.sectionLabel, { color: theme.textMuted }]}>
                  Phone Contacts
                  {contactsStatus === "granted" && sections.totalContactsCount > 0
                    ? ` (${sections.contacts.length}${sections.isFiltered ? "" : ` of ${sections.totalContactsCount}`})`
                    : ""}
                </Text>

                {contactsStatus !== "granted" ? (
                  <View style={styles.contactsPromptWrap}>
                    <Pressable
                      onPress={() => void handleLoadContacts()}
                      disabled={loadingContacts}
                      style={({ pressed }) => [
                        styles.loadContactsChip,
                        {
                          backgroundColor: theme.surfaceMuted,
                          borderColor: theme.borderStrong,
                          opacity: pressed ? 0.72 : 1,
                        },
                      ]}
                    >
                      {loadingContacts ? (
                        <ActivityIndicator size="small" color={theme.text} />
                      ) : (
                        <Ionicons
                          name="people-outline"
                          size={15}
                          color={theme.text}
                        />
                      )}
                      <Text
                        style={[
                          styles.loadContactsText,
                          { color: theme.text },
                        ]}
                      >
                        Load phone contacts
                      </Text>
                    </Pressable>
                    {contactsStatus === "denied" && (
                      <Text
                        style={[styles.contactHint, { color: theme.textMuted }]}
                      >
                        Contacts permission is off. Grant access in device
                        settings to pick contacts.
                      </Text>
                    )}
                  </View>
                ) : sections.contacts.length === 0 ? (
                  <Text
                    style={[styles.contactHint, { color: theme.textMuted }]}
                  >
                    {sections.isFiltered
                      ? "No matching phone contacts."
                      : "No phone contacts found on device."}
                  </Text>
                ) : (
                  <View
                    style={[
                      styles.listCard,
                      {
                        backgroundColor: theme.surface,
                        borderColor: theme.border,
                      },
                    ]}
                  >
                    {sections.contacts.map((contact, idx) => {
                      const subtitle = [
                        contact.company,
                        contact.email ?? contact.phone,
                      ]
                        .filter(Boolean)
                        .join(" · ");
                      const isLast = idx === sections.contacts.length - 1;
                      return (
                        <Pressable
                          key={contact.contactRef}
                          disabled={submitting}
                          onPress={() =>
                            handleConfirm({
                              name: contact.name,
                              email: contact.email,
                              company: contact.company,
                              phone: contact.phone,
                              contactRef: contact.contactRef,
                            })
                          }
                          style={({ pressed }) => [
                            styles.personRow,
                            !isLast && {
                              borderBottomWidth: StyleSheet.hairlineWidth,
                              borderBottomColor: theme.border,
                            },
                            pressed && {
                              backgroundColor: theme.surfacePressed,
                            },
                          ]}
                        >
                          <View style={styles.personTextWrap}>
                            <Text
                              style={[styles.personName, { color: theme.text }]}
                              numberOfLines={1}
                            >
                              {contact.name}
                            </Text>
                            {subtitle.length > 0 && (
                              <Text
                                style={[
                                  styles.personSub,
                                  { color: theme.textMuted },
                                ]}
                                numberOfLines={1}
                              >
                                {subtitle}
                              </Text>
                            )}
                          </View>
                          <View
                            style={[
                              styles.badgePill,
                              {
                                backgroundColor: theme.accentSoft,
                                borderColor: theme.accentBorder,
                              },
                            ]}
                          >
                            <Text
                              style={[
                                styles.badgeText,
                                { color: theme.accent },
                              ]}
                            >
                              Contact
                            </Text>
                          </View>
                        </Pressable>
                      );
                    })}
                  </View>
                )}
              </View>
            )}
          </ScrollView>

          <View style={styles.actions}>
            <Pressable
              onPress={handleRequestClose}
              disabled={submitting}
              style={({ pressed }) => [
                styles.button,
                {
                  backgroundColor: theme.surfaceMuted,
                  opacity: pressed || submitting ? 0.6 : 1,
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
                  backgroundColor:
                    canSave || submitting ? theme.primary : theme.surfaceMuted,
                  opacity: (pressed && canSave) || submitting ? 0.85 : 1,
                },
              ]}
            >
              {submitting ? (
                <ActivityIndicator size="small" color={theme.primaryText} />
              ) : (
                <Text
                  style={[
                    styles.buttonText,
                    { color: canSave ? theme.primaryText : theme.textMuted },
                  ]}
                >
                  Save & Learn Voice
                </Text>
              )}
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
    maxWidth: 540,
    maxHeight: "84%",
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
    marginBottom: 12,
  },
  inputWrap: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    paddingHorizontal: 12,
    height: 44,
  },
  input: {
    flex: 1,
    fontSize: 15,
    paddingVertical: 8,
  },
  errorBox: {
    marginTop: 10,
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  errorText: {
    fontSize: 13,
    lineHeight: 18,
    fontWeight: "500",
  },
  resultsScroll: {
    marginTop: 12,
    maxHeight: 320,
  },
  resultsContent: {
    gap: 14,
    paddingBottom: 4,
  },
  sectionBlock: {
    gap: 6,
  },
  sectionLabel: {
    fontSize: 11,
    fontWeight: "600",
    textTransform: "uppercase",
    letterSpacing: 0.6,
  },
  chipWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  quickChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 11,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  quickChipText: {
    fontSize: 13,
    fontWeight: "600",
  },
  quickChipMeta: {
    fontSize: 11,
    fontWeight: "500",
  },
  listCard: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  personRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 10,
  },
  personTextWrap: {
    flex: 1,
    minWidth: 0,
  },
  personName: {
    fontSize: 14.5,
    fontWeight: "500",
  },
  personSub: {
    fontSize: 12,
    marginTop: 1,
  },
  badgePill: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  badgeText: {
    fontSize: 11,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  contactsPromptWrap: {
    alignItems: "flex-start",
    gap: 6,
  },
  loadContactsChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  loadContactsText: {
    fontSize: 13,
    fontWeight: "600",
  },
  contactHint: {
    fontSize: 12,
    lineHeight: 17,
  },
  actions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: 10,
    marginTop: 14,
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
