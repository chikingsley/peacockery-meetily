import React, { useMemo, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useRouter } from "expo-router";
import { SafeAreaView } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import { LegendList } from "@legendapp/list/react-native";
import {
  formatClockDuration,
  formatRecordingTime,
} from "@peacockery-meetily/shared";

import { AudioLevelMeter } from "../../src/components/AudioLevelMeter";
import { EnginePickerButton } from "../../src/components/EnginePickerButton";
import { ScalePressable } from "../../src/components/ScalePressable";
import { SpeakerChip } from "../../src/components/SpeakerChip";
import { SpeakerRenameModal } from "../../src/components/SpeakerRenameModal";
import { TranslatedCaptionLine } from "../../src/components/TranslatedCaptionLine";
import { TranslationModeButton } from "../../src/components/TranslationModeButton";
import type { TranscriptRow } from "../../src/db/database";
import {
  extractMeetingContextHints,
  matchAgendaEventForMeeting,
  selectUpcomingAgendaEvents,
} from "../../src/services/workspace-sync";
import { useApp } from "../../src/state/AppContext";
import { useTheme } from "../../src/theme/tokens";

const ROUTINE_STATUS_MESSAGES = new Set([
  "Connecting live speech...",
  "Finishing transcript...",
]);

export default function RecordScreen() {
  const theme = useTheme();
  const router = useRouter();
  const {
    settings,
    keyStatus,
    voiceClient,
    voiceprints,
    workspace,
    selectedAgendaEvent,
    setSelectedAgendaEvent,
    recording,
    updateSettings,
    setTranslationMode,
    setMeetingTitleDraft,
    startRecording,
    pauseRecording,
    resumeRecording,
    stopRecording,
    discardRecording,
    renameLiveSpeaker,
    dismissSuggestion,
    dismissStatusMessage,
  } = useApp();

  const [renameTarget, setRenameTarget] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleInputValue, setTitleInputValue] = useState("");
  const [upcomingExpanded, setUpcomingExpanded] = useState(true);
  const [prepExpanded, setPrepExpanded] = useState(false);

  const upcomingEvents = useMemo(
    () =>
      workspace.configured && workspace.agenda
        ? selectUpcomingAgendaEvents(workspace.agenda.events)
        : [],
    [workspace.configured, workspace.agenda]
  );

  const matchedAgendaEvent = useMemo(() => {
    const events = workspace.agenda?.events ?? [];
    if (recording.isRecording) {
      if (recording.activeBriefKey?.startsWith("event:")) {
        const eventId = recording.activeBriefKey.slice("event:".length);
        const byId = events.find((ev) => ev.id === eventId);
        if (byId) return byId;
        if (selectedAgendaEvent?.id === eventId) return selectedAgendaEvent;
      }
      if (events.length > 0) {
        return matchAgendaEventForMeeting(
          {
            title: recording.meetingTitle,
            created_at: recording.startedAt,
          },
          events,
          { referenceTimeMs: recording.startedAt ? undefined : Date.now() }
        );
      }
      return null;
    }
    return selectedAgendaEvent;
  }, [
    workspace.agenda,
    recording.isRecording,
    recording.activeBriefKey,
    recording.meetingTitle,
    recording.startedAt,
    selectedAgendaEvent,
  ]);

  const matchedAgendaHints = useMemo(
    () => extractMeetingContextHints(matchedAgendaEvent, settings.meLabel),
    [matchedAgendaEvent, settings.meLabel]
  );

  const effectiveMeetingParticipants = useMemo(
    () =>
      recording.meetingParticipants.length > 0
        ? recording.meetingParticipants
        : matchedAgendaHints.participantNames,
    [recording.meetingParticipants, matchedAgendaHints.participantNames]
  );

  const effectiveMeetingParticipantEmails = useMemo(
    () =>
      recording.meetingParticipantEmails.length > 0
        ? recording.meetingParticipantEmails
        : matchedAgendaHints.participantEmails,
    [recording.meetingParticipantEmails, matchedAgendaHints.participantEmails]
  );

  const activeBriefKey = recording.isRecording
    ? recording.activeBriefKey
    : selectedAgendaEvent
      ? `event:${selectedAgendaEvent.id}`
      : null;

  const activeBriefNotes = activeBriefKey
    ? (workspace.briefsByKey[activeBriefKey]?.notes?.trim() ?? "")
    : "";

  const modalPrepNotes =
    activeBriefNotes ||
    (matchedAgendaEvent
      ? (workspace.briefsByKey[`event:${matchedAgendaEvent.id}`]?.notes?.trim() ??
        "")
      : "");

  const meetingSpeakers = useMemo(() => {
    const names = new Set<string>();
    for (const row of recording.lines) {
      if (row.speaker) names.add(row.speaker);
    }
    return [...names];
  }, [recording.lines]);

  const suggestedForTarget = useMemo(() => {
    if (!renameTarget) return [];
    return recording.suggestions
      .filter((s) => s.speaker === renameTarget)
      .map((s) => s.candidateName);
  }, [recording.suggestions, renameTarget]);

  const openTitleEdit = () => {
    setTitleInputValue(recording.meetingTitle);
    setEditingTitle(true);
  };

  const commitTitleEdit = () => {
    setMeetingTitleDraft(titleInputValue.trim());
    setEditingTitle(false);
  };

  const handleStart = async () => {
    if (starting || recording.isRecording) return;
    setStarting(true);
    try {
      await startRecording(recording.meetingTitle);
    } catch (error) {
      Alert.alert(
        "Unable to start recording",
        error instanceof Error ? error.message : String(error)
      );
    } finally {
      setStarting(false);
    }
  };

  const handleStop = async () => {
    try {
      const savedId = await stopRecording();
      if (savedId) {
        router.push(`/meeting/${savedId}`);
      }
    } catch (error) {
      Alert.alert(
        "Stop failed",
        error instanceof Error ? error.message : String(error)
      );
    }
  };

  const handleDiscard = () => {
    Alert.alert(
      "Discard recording?",
      "This permanently deletes the current audio and live transcript.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Discard",
          style: "destructive",
          onPress: () => void discardRecording(),
        },
      ]
    );
  };

  const statusColor =
    recording.sessionStatus === "live"
      ? theme.success
      : recording.sessionStatus === "fallback" ||
          recording.sessionStatus === "reconnecting" ||
          recording.sessionStatus === "connecting"
        ? theme.warning
        : recording.sessionStatus === "offline"
          ? theme.danger
          : theme.textMuted;

  const displayTitle = recording.meetingTitle.trim() || "New recording";

  const statusMessageText = recording.statusMessage?.trim() ?? "";
  const showStatusWarningBanner =
    statusMessageText.length > 0 &&
    (!ROUTINE_STATUS_MESSAGES.has(statusMessageText) ||
      recording.sessionStatus === "offline" ||
      recording.sessionStatus === "reconnecting" ||
      recording.sessionStatus === "fallback" ||
      !recording.isRecording);
  const isErrorTone =
    !recording.isRecording ||
    recording.sessionStatus === "offline" ||
    /fail|error|unconfirmed|could not|dropped|unsaved|timed out/i.test(
      statusMessageText
    );
  const statusBannerBg = isErrorTone ? theme.dangerSoft : theme.warningSoft;
  const statusBannerAccent = isErrorTone ? theme.danger : theme.warning;
  const statusBannerTextColor = isErrorTone
    ? theme.isDark
      ? "#FCA5A5"
      : "#991B1B"
    : theme.isDark
      ? "#FCD34D"
      : "#92400E";

  const renderLine = ({ item }: { item: TranscriptRow }) => (
    <View style={styles.turnRow}>
      <View style={styles.turnMeta}>
        {item.speaker ? (
          <>
            <SpeakerChip
              speaker={item.speaker}
              meLabel={settings.meLabel}
              onPress={() => setRenameTarget(item.speaker)}
            />
            <Text style={[styles.metaDot, { color: theme.textMuted }]}>·</Text>
          </>
        ) : null}
        <Text style={[styles.timestamp, { color: theme.textMuted }]}>
          {formatRecordingTime(item.audio_start_time)}
        </Text>
      </View>
      <Text style={[styles.turnText, { color: theme.text }]}>
        {item.transcript}
      </Text>
      <TranslatedCaptionLine
        text={item.transcript}
        mode={settings.captionTranslationMode}
        client={voiceClient}
        live
        meetingId={recording.meetingId ?? undefined}
      />
    </View>
  );

  const renderFooter = () => {
    if (!recording.preview?.text) {
      return <View style={{ height: 24 }} />;
    }
    return (
      <View
        style={[
          styles.interimWrap,
          { borderLeftColor: theme.success },
        ]}
      >
        <View style={styles.turnMeta}>
          {recording.preview.speaker ? (
            <>
              <SpeakerChip
                speaker={recording.preview.speaker}
                meLabel={settings.meLabel}
                onPress={() => setRenameTarget(recording.preview!.speaker)}
              />
              <Text style={[styles.metaDot, { color: theme.textMuted }]}>·</Text>
            </>
          ) : null}
          <Text style={[styles.liveLabel, { color: theme.success }]}>Live</Text>
        </View>
        <Text style={[styles.interimText, { color: theme.text }]}>
          {recording.preview.text}
        </Text>
        {recording.interimTranslations.length > 0 && (
          <View style={styles.interimTransWrap}>
            {recording.interimTranslations.map((item, idx) => (
              <Text
                key={`${item.targetLang}-${idx}`}
                style={[
                  styles.interimTransText,
                  { color: theme.textSecondary },
                ]}
              >
                {item.text}
              </Text>
            ))}
          </View>
        )}
      </View>
    );
  };

  return (
    <SafeAreaView
      edges={["top"]}
      style={[styles.safe, { backgroundColor: theme.bg }]}
    >
      {/* Single 52px native top bar */}
      <View
        style={[
          styles.topBar,
          {
            backgroundColor: theme.bg,
            borderBottomColor: theme.border,
          },
        ]}
      >
        <View style={styles.titleWrap}>
          {editingTitle ? (
            <TextInput
              value={titleInputValue}
              onChangeText={setTitleInputValue}
              placeholder="New recording"
              placeholderTextColor={theme.textMuted}
              autoFocus
              returnKeyType="done"
              onSubmitEditing={commitTitleEdit}
              onBlur={commitTitleEdit}
              style={[styles.titleInput, { color: theme.text }]}
            />
          ) : (
            <Pressable
              onPress={openTitleEdit}
              hitSlop={6}
              style={({ pressed }) => [
                styles.titleTrigger,
                { opacity: pressed ? 0.65 : 1 },
              ]}
              accessibilityRole="button"
              accessibilityLabel="Edit recording title"
            >
              <Text
                style={[
                  styles.titleText,
                  {
                    color: recording.meetingTitle.trim()
                      ? theme.text
                      : theme.textSecondary,
                  },
                ]}
                numberOfLines={1}
              >
                {displayTitle}
              </Text>
              <Ionicons name="pencil" size={12} color={theme.textMuted} />
            </Pressable>
          )}
        </View>

        <View style={styles.topPills}>
          <EnginePickerButton
            modelId={recording.activeModel}
            statusColor={statusColor}
            disabled={recording.isRecording}
            onSelect={(modelId) => void updateSettings({ liveModel: modelId })}
          />
          <TranslationModeButton
            mode={settings.captionTranslationMode}
            onSelect={(mode) => void setTranslationMode(mode)}
          />
        </View>
      </View>

      {/* Dismissible Status Warning / Error Banner */}
      {showStatusWarningBanner && (
        <View
          style={[
            styles.statusWarningBanner,
            {
              backgroundColor: statusBannerBg,
              borderLeftColor: statusBannerAccent,
              borderBottomColor: theme.border,
            },
          ]}
          accessibilityRole="alert"
        >
          <Ionicons
            name={isErrorTone ? "alert-circle" : "warning"}
            size={16}
            color={statusBannerAccent}
            style={styles.statusWarningIcon}
          />
          <Text
            style={[
              styles.statusWarningText,
              { color: statusBannerTextColor },
            ]}
            numberOfLines={3}
          >
            {statusMessageText}
          </Text>
          <Pressable
            onPress={dismissStatusMessage}
            hitSlop={10}
            style={({ pressed }) => [
              styles.statusWarningDismiss,
              { opacity: pressed ? 0.6 : 1 },
            ]}
            accessibilityRole="button"
            accessibilityLabel="Dismiss warning"
          >
            <Ionicons name="close" size={16} color={statusBannerAccent} />
          </Pressable>
        </View>
      )}

      {/* Live Voiceprint Auto-Name & Suggestion Strips */}
      {recording.lastAutoNamedBanner && recording.isRecording && (
        <View
          style={[
            styles.banner,
            {
              backgroundColor: theme.successSoft,
              borderBottomColor: theme.border,
            },
          ]}
        >
          <View style={[styles.bannerDot, { backgroundColor: theme.success }]} />
          <Text
            style={[styles.bannerText, { color: theme.success }]}
            numberOfLines={2}
          >
            Recognized: {recording.lastAutoNamedBanner}
          </Text>
        </View>
      )}

      {recording.suggestions.length > 0 && recording.isRecording && (
        <View
          style={[
            styles.suggestionsWrap,
            {
              backgroundColor: theme.surface,
              borderBottomColor: theme.border,
            },
          ]}
        >
          {recording.suggestions.map((sug) => (
            <View key={sug.speaker} style={styles.suggestionRow}>
              <Text
                style={[styles.suggestionText, { color: theme.textSecondary }]}
                numberOfLines={1}
              >
                {sug.speaker} sounds like{" "}
                <Text style={{ fontWeight: "600", color: theme.text }}>
                  {sug.candidateName}
                </Text>{" "}
                ({Math.round(sug.score * 100)}%)
              </Text>
              <View style={styles.suggestionBtns}>
                <Pressable
                  onPress={() =>
                    void renameLiveSpeaker(sug.speaker, sug.candidateName)
                  }
                  style={({ pressed }) => [
                    styles.sugBtn,
                    {
                      backgroundColor: theme.primary,
                      opacity: pressed ? 0.8 : 1,
                    },
                  ]}
                >
                  <Text
                    style={[styles.sugBtnText, { color: theme.primaryText }]}
                  >
                    Confirm
                  </Text>
                </Pressable>
                <Pressable
                  onPress={() => dismissSuggestion(sug.speaker)}
                  hitSlop={8}
                >
                  <Ionicons name="close" size={17} color={theme.textMuted} />
                </Pressable>
              </View>
            </View>
          ))}
        </View>
      )}

      {!keyStatus.configured && (
        <Pressable
          onPress={() => router.push("/(tabs)/settings")}
          style={[
            styles.banner,
            {
              backgroundColor: theme.warningSoft,
              borderBottomColor: theme.border,
            },
          ]}
        >
          <Ionicons name="key-outline" size={14} color={theme.warning} />
          <Text style={[styles.bannerText, { color: theme.warning }]}>
            Activate in Settings for live transcription & bilingual captions
          </Text>
        </Pressable>
      )}

      {/* Collapsible Upcoming & Prep Strip (only shown when Workspace Sync is configured) */}
      {workspace.configured &&
        (upcomingEvents.length > 0 || activeBriefNotes.length > 0) && (
          <View
            style={[
              styles.workspaceCard,
              {
                backgroundColor: theme.surface,
                borderBottomColor: theme.border,
              },
            ]}
          >
            {!recording.isRecording && upcomingEvents.length > 0 && (
              <>
                <Pressable
                  onPress={() => setUpcomingExpanded((v) => !v)}
                  style={styles.workspaceCardHeader}
                >
                  <View style={styles.workspaceCardHeaderLeft}>
                    <Ionicons
                      name="calendar-outline"
                      size={14}
                      color={theme.accent}
                    />
                    <Text
                      style={[
                        styles.workspaceCardTitle,
                        { color: theme.textSecondary },
                      ]}
                    >
                      Upcoming ({upcomingEvents.length})
                    </Text>
                  </View>
                  <View style={styles.workspaceCardHeaderRight}>
                    {selectedAgendaEvent && (
                      <Pressable
                        onPress={() => {
                          setSelectedAgendaEvent(null);
                          setMeetingTitleDraft("");
                        }}
                        hitSlop={8}
                      >
                        <Text
                          style={[
                            styles.workspaceClearText,
                            { color: theme.accent },
                          ]}
                        >
                          Clear
                        </Text>
                      </Pressable>
                    )}
                    <Ionicons
                      name={upcomingExpanded ? "chevron-up" : "chevron-down"}
                      size={15}
                      color={theme.textMuted}
                    />
                  </View>
                </Pressable>
                {upcomingExpanded && (
                  <ScrollView
                    horizontal
                    showsHorizontalScrollIndicator={false}
                    contentContainerStyle={styles.agendaChipsRow}
                  >
                    {upcomingEvents.slice(0, 8).map((ev) => {
                      const isSelected = selectedAgendaEvent?.id === ev.id;
                      const startLabel = new Date(ev.start).toLocaleTimeString(
                        [],
                        { hour: "numeric", minute: "2-digit" }
                      );
                      return (
                        <Pressable
                          key={ev.id}
                          onPress={() => {
                            if (isSelected) {
                              setSelectedAgendaEvent(null);
                              setMeetingTitleDraft("");
                            } else {
                              setSelectedAgendaEvent(ev);
                            }
                          }}
                          style={({ pressed }) => [
                            styles.agendaChip,
                            {
                              backgroundColor: isSelected
                                ? theme.accentSoft
                                : theme.surfaceMuted,
                              borderColor: isSelected
                                ? theme.accentBorder
                                : theme.border,
                              opacity: pressed ? 0.78 : 1,
                            },
                          ]}
                        >
                          <Text
                            style={[
                              styles.agendaChipTime,
                              {
                                color: isSelected
                                  ? theme.accent
                                  : theme.textMuted,
                              },
                            ]}
                          >
                            {startLabel}
                            {ev.invitees.length > 0
                              ? ` · ${ev.invitees.length} invitee${ev.invitees.length === 1 ? "" : "s"}`
                              : ""}
                          </Text>
                          <Text
                            style={[
                              styles.agendaChipTitle,
                              { color: theme.text },
                            ]}
                            numberOfLines={1}
                          >
                            {ev.title}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </ScrollView>
                )}
              </>
            )}

            {activeBriefNotes.length > 0 && (
              <View style={styles.prepSection}>
                <Pressable
                  onPress={() => setPrepExpanded((v) => !v)}
                  style={styles.workspaceCardHeader}
                >
                  <View style={styles.workspaceCardHeaderLeft}>
                    <Ionicons
                      name="document-text-outline"
                      size={14}
                      color={theme.accent}
                    />
                    <Text
                      style={[
                        styles.workspaceCardTitle,
                        { color: theme.textSecondary },
                      ]}
                    >
                      Meeting prep
                    </Text>
                  </View>
                  <Ionicons
                    name={prepExpanded ? "chevron-up" : "chevron-down"}
                    size={15}
                    color={theme.textMuted}
                  />
                </Pressable>
                {prepExpanded ? (
                  <ScrollView style={styles.prepScroll} nestedScrollEnabled>
                    <Text style={[styles.prepBody, { color: theme.text }]}>
                      {activeBriefNotes}
                    </Text>
                  </ScrollView>
                ) : (
                  <Text
                    style={[styles.prepPreview, { color: theme.textMuted }]}
                    numberOfLines={2}
                  >
                    {activeBriefNotes}
                  </Text>
                )}
              </View>
            )}
          </View>
        )}

      {/* Cardless Editorial Transcript Stream */}
      <View style={styles.listWrap}>
        {recording.lines.length === 0 && !recording.preview?.text ? (
          <View style={styles.emptyState}>
            <View
              style={[
                styles.emptyEmblem,
                {
                  backgroundColor: theme.surface,
                  borderColor: theme.borderStrong,
                },
              ]}
            >
              <Ionicons
                name={recording.isRecording ? "radio-outline" : "mic-outline"}
                size={21}
                color={
                  recording.isRecording ? theme.success : theme.textSecondary
                }
              />
            </View>
            <Text style={[styles.emptyTitle, { color: theme.text }]}>
              {recording.isRecording ? "Listening..." : "Ready to record"}
            </Text>
            <Text style={[styles.emptySub, { color: theme.textMuted }]}>
              {recording.isRecording
                ? "Speak naturally. Live captions and speaker labels will appear here."
                : "Tap record to capture clear audio with live captions and speaker recognition."}
            </Text>
          </View>
        ) : (
          <LegendList
            data={recording.lines}
            renderItem={renderLine}
            keyExtractor={(item) => item.id}
            estimatedItemSize={96}
            maintainScrollAtEnd
            maintainScrollAtEndThreshold={0.25}
            contentContainerStyle={styles.listContent}
            ListFooterComponent={renderFooter}
          />
        )}
      </View>

      {/* Voice Memos Studio Bottom Dock */}
      <View
        style={[
          styles.dock,
          {
            backgroundColor: theme.bg,
            borderTopColor: theme.border,
          },
        ]}
      >
        {!recording.isRecording ? (
          <View style={styles.idleDockWrap}>
            <ScalePressable
              onPress={() => void handleStart()}
              disabled={starting}
              pressScale={0.94}
              style={[
                styles.recordOuterRing,
                { borderColor: theme.borderStrong },
              ]}
              accessibilityRole="button"
              accessibilityLabel="Start recording"
            >
              {starting ? (
                <ActivityIndicator color={theme.danger} />
              ) : (
                <View
                  style={[
                    styles.recordInnerDisc,
                    { backgroundColor: theme.danger },
                  ]}
                />
              )}
            </ScalePressable>
          </View>
        ) : (
          <>
            <View style={styles.meterRow}>
              <AudioLevelMeter
                active={recording.isRecording}
                paused={recording.isPaused}
              />
              <View style={styles.timerGroup}>
                <View
                  style={[
                    styles.timerDot,
                    {
                      backgroundColor: recording.isPaused
                        ? theme.warning
                        : theme.danger,
                    },
                  ]}
                />
                <Text style={[styles.clock, { color: theme.text }]}>
                  {formatClockDuration(recording.recordingSeconds)}
                </Text>
              </View>
            </View>

            <View style={styles.activeControls}>
              <ScalePressable
                onPress={handleDiscard}
                disabled={recording.isStopping}
                style={[
                  styles.sideCircleBtn,
                  {
                    backgroundColor: theme.surfaceMuted,
                    borderColor: theme.border,
                  },
                ]}
                accessibilityRole="button"
                accessibilityLabel="Discard recording"
              >
                <Ionicons
                  name="trash-outline"
                  size={20}
                  color={theme.textSecondary}
                />
              </ScalePressable>

              <ScalePressable
                onPress={() => void handleStop()}
                disabled={recording.isStopping}
                pressScale={0.94}
                style={[
                  styles.recordOuterRing,
                  { borderColor: theme.borderStrong },
                ]}
                accessibilityRole="button"
                accessibilityLabel="Stop and save recording"
              >
                {recording.isStopping ? (
                  <ActivityIndicator color={theme.danger} />
                ) : (
                  <View
                    style={[
                      styles.stopInnerSquare,
                      { backgroundColor: theme.danger },
                    ]}
                  />
                )}
              </ScalePressable>

              <ScalePressable
                onPress={() =>
                  void (recording.isPaused
                    ? resumeRecording()
                    : pauseRecording())
                }
                disabled={recording.isStopping}
                style={[
                  styles.sideCircleBtn,
                  {
                    backgroundColor: recording.isPaused
                      ? theme.warningSoft
                      : theme.surfaceMuted,
                    borderColor: recording.isPaused
                      ? theme.warning
                      : theme.border,
                  },
                ]}
                accessibilityRole="button"
                accessibilityLabel={
                  recording.isPaused ? "Resume recording" : "Pause recording"
                }
              >
                <Ionicons
                  name={recording.isPaused ? "play" : "pause"}
                  size={20}
                  color={recording.isPaused ? theme.warning : theme.text}
                />
              </ScalePressable>
            </View>
          </>
        )}
      </View>

      <SpeakerRenameModal
        visible={renameTarget !== null}
        currentSpeaker={renameTarget}
        meetingTitle={recording.meetingTitle}
        prepNotes={modalPrepNotes || null}
        meetingSpeakers={meetingSpeakers}
        meetingParticipants={effectiveMeetingParticipants}
        meetingParticipantEmails={effectiveMeetingParticipantEmails}
        selfEmail={workspace.agenda?.account ?? null}
        suggestedNames={suggestedForTarget}
        voiceprintSpeakers={voiceprints.speakers}
        workspaceContacts={workspace.contacts}
        meLabel={settings.meLabel}
        onClose={() => setRenameTarget(null)}
        onConfirm={(from, selection) =>
          renameLiveSpeaker(from, selection.name, {
            email: selection.email,
            company: selection.company,
            phone: selection.phone,
            contactRef: selection.contactRef,
          })
        }
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: {
    flex: 1,
  },
  topBar: {
    height: 52,
    paddingHorizontal: 16,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  titleWrap: {
    flex: 1,
    minWidth: 0,
  },
  titleTrigger: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingVertical: 6,
  },
  titleText: {
    fontSize: 16.5,
    fontWeight: "600",
    letterSpacing: -0.3,
    flexShrink: 1,
  },
  titleInput: {
    fontSize: 16.5,
    fontWeight: "600",
    letterSpacing: -0.3,
    paddingVertical: 4,
  },
  topPills: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  banner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 20,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  bannerDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  bannerText: {
    flex: 1,
    fontSize: 12.5,
    fontWeight: "600",
  },
  statusWarningBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingLeft: 16,
    paddingRight: 14,
    paddingVertical: 10,
    borderLeftWidth: 3,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  statusWarningIcon: {
    flexShrink: 0,
  },
  statusWarningText: {
    flex: 1,
    fontSize: 13,
    lineHeight: 18,
    fontWeight: "600",
  },
  statusWarningDismiss: {
    padding: 4,
    borderRadius: 999,
  },
  suggestionsWrap: {
    paddingHorizontal: 20,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  suggestionRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  suggestionText: {
    flex: 1,
    fontSize: 13,
  },
  suggestionBtns: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  sugBtn: {
    paddingHorizontal: 11,
    paddingVertical: 5,
    borderRadius: 999,
  },
  sugBtnText: {
    fontSize: 12,
    fontWeight: "600",
  },
  listWrap: {
    flex: 1,
  },
  listContent: {
    paddingTop: 8,
    paddingBottom: 16,
  },
  turnRow: {
    paddingHorizontal: 20,
    paddingVertical: 11,
  },
  turnMeta: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginBottom: 4,
  },
  metaDot: {
    fontSize: 12,
  },
  timestamp: {
    fontSize: 12,
    fontVariant: ["tabular-nums"],
  },
  turnText: {
    fontSize: 16,
    lineHeight: 24,
    letterSpacing: -0.1,
  },
  interimWrap: {
    marginHorizontal: 20,
    marginTop: 6,
    marginBottom: 24,
    paddingLeft: 12,
    paddingVertical: 4,
    borderLeftWidth: 2,
  },
  liveLabel: {
    fontSize: 12,
    fontWeight: "600",
  },
  interimText: {
    fontSize: 16,
    lineHeight: 24,
    letterSpacing: -0.1,
    opacity: 0.72,
  },
  interimTransWrap: {
    marginTop: 5,
    gap: 2,
  },
  interimTransText: {
    fontSize: 14.5,
    lineHeight: 21,
    fontStyle: "italic",
  },
  emptyState: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 36,
  },
  emptyEmblem: {
    width: 48,
    height: 48,
    borderRadius: 24,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: 14,
  },
  emptyTitle: {
    fontSize: 17,
    fontWeight: "600",
    letterSpacing: -0.2,
    marginBottom: 6,
  },
  emptySub: {
    fontSize: 14,
    lineHeight: 20,
    textAlign: "center",
    maxWidth: 280,
  },
  dock: {
    paddingHorizontal: 20,
    paddingTop: 14,
    paddingBottom: 16,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  idleDockWrap: {
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: 4,
  },
  meterRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: 16,
  },
  timerGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
  },
  timerDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  clock: {
    fontSize: 18,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
    letterSpacing: -0.2,
  },
  activeControls: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-around",
  },
  recordOuterRing: {
    width: 72,
    height: 72,
    borderRadius: 36,
    borderWidth: 2.5,
    alignItems: "center",
    justifyContent: "center",
  },
  recordInnerDisc: {
    width: 56,
    height: 56,
    borderRadius: 28,
  },
  stopInnerSquare: {
    width: 26,
    height: 26,
    borderRadius: 6,
  },
  sideCircleBtn: {
    width: 48,
    height: 48,
    borderRadius: 24,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  workspaceCard: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  workspaceCardHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  workspaceCardHeaderLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  workspaceCardHeaderRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  workspaceCardTitle: {
    fontSize: 12,
    fontWeight: "600",
    letterSpacing: 0.2,
  },
  workspaceClearText: {
    fontSize: 12,
    fontWeight: "600",
  },
  agendaChipsRow: {
    gap: 8,
    paddingVertical: 2,
  },
  agendaChip: {
    width: 176,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 2,
  },
  agendaChipTime: {
    fontSize: 11,
    fontWeight: "500",
  },
  agendaChipTitle: {
    fontSize: 13,
    fontWeight: "600",
  },
  prepSection: {
    gap: 4,
  },
  prepScroll: {
    maxHeight: 120,
  },
  prepBody: {
    fontSize: 12.5,
    lineHeight: 18,
  },
  prepPreview: {
    fontSize: 12.5,
    lineHeight: 17,
  },
});
