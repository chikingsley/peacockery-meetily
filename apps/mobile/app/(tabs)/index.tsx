import React, { useMemo, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Pressable,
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
  CURATED_LIVE_MODELS,
  formatClockDuration,
  formatRecordingTime,
} from "@peacockery-meetily/shared";

import { AudioLevelMeter } from "../../src/components/AudioLevelMeter";
import { SpeakerChip } from "../../src/components/SpeakerChip";
import { SpeakerRenameModal } from "../../src/components/SpeakerRenameModal";
import { TranslatedCaptionLine } from "../../src/components/TranslatedCaptionLine";
import { TranslationModeButton } from "../../src/components/TranslationModeButton";
import type { TranscriptRow } from "../../src/db/database";
import { useApp } from "../../src/state/AppContext";
import { useTheme } from "../../src/theme/tokens";

export default function RecordScreen() {
  const theme = useTheme();
  const router = useRouter();
  const {
    settings,
    keyStatus,
    voiceClient,
    voiceprints,
    recording,
    setTranslationMode,
    setMeetingTitleDraft,
    startRecording,
    pauseRecording,
    resumeRecording,
    stopRecording,
    discardRecording,
    renameLiveSpeaker,
    dismissSuggestion,
  } = useApp();

  const [renameTarget, setRenameTarget] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);

  const engineMeta = useMemo(
    () =>
      CURATED_LIVE_MODELS.find((m) => m.id === recording.activeModel) ??
      CURATED_LIVE_MODELS[0],
    [recording.activeModel]
  );

  const knownSpeakers = useMemo(() => {
    const names = new Set<string>();
    if (settings.meLabel && settings.meLabel !== "Me") {
      names.add(settings.meLabel);
    }
    for (const row of recording.lines) {
      if (row.speaker) names.add(row.speaker);
    }
    for (const vp of voiceprints.speakers) {
      names.add(vp.speaker_name);
    }
    return [...names];
  }, [settings.meLabel, recording.lines, voiceprints.speakers]);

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

  const statusText =
    recording.isPaused
      ? "Paused"
      : recording.sessionStatus === "live"
        ? "Live"
        : recording.sessionStatus === "connecting"
          ? "Connecting"
          : recording.sessionStatus === "reconnecting"
            ? "Reconnecting"
            : recording.sessionStatus === "fallback"
              ? "Nova Fallback"
              : recording.sessionStatus === "stopping"
                ? "Finishing"
                : recording.sessionStatus === "offline"
                  ? "Offline"
                  : "Ready";

  const renderLine = ({ item }: { item: TranscriptRow }) => (
    <View
      style={[
        styles.turnCard,
        {
          backgroundColor: theme.surface,
          borderColor: theme.border,
        },
      ]}
    >
      <View style={styles.turnHeader}>
        {item.speaker ? (
          <SpeakerChip
            speaker={item.speaker}
            meLabel={settings.meLabel}
            onPress={() => setRenameTarget(item.speaker)}
          />
        ) : (
          <View />
        )}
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
          styles.interimCard,
          {
            backgroundColor: theme.primarySoft,
            borderColor: theme.primary,
          },
        ]}
      >
        <View style={styles.turnHeader}>
          <View style={styles.liveChipRow}>
            <View style={[styles.livePulse, { backgroundColor: theme.primary }]} />
            <Text style={[styles.interimBadge, { color: theme.primary }]}>
              {recording.preview.speaker ?? "Speaking…"}
            </Text>
          </View>
          <Text style={[styles.timestamp, { color: theme.primary }]}>Live</Text>
        </View>
        <Text style={[styles.interimText, { color: theme.text }]}>
          {recording.preview.text}
        </Text>
        {recording.interimTranslations.length > 0 && (
          <View
            style={[
              styles.interimTransWrap,
              { borderLeftColor: theme.accent },
            ]}
          >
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
      {/* Top Bar */}
      <View
        style={[
          styles.topBar,
          {
            backgroundColor: theme.surface,
            borderBottomColor: theme.border,
          },
        ]}
      >
        <View style={styles.titleRow}>
          <TextInput
            value={recording.meetingTitle}
            onChangeText={setMeetingTitleDraft}
            placeholder="Meeting title"
            placeholderTextColor={theme.textMuted}
            style={[styles.titleInput, { color: theme.text }]}
            returnKeyType="done"
          />
          <TranslationModeButton
            mode={settings.captionTranslationMode}
            onSelect={(mode) => void setTranslationMode(mode)}
          />
        </View>

        <View style={styles.metaRow}>
          <View
            style={[
              styles.engineBadge,
              { backgroundColor: theme.surfaceMuted },
            ]}
          >
            <View style={[styles.statusDot, { backgroundColor: statusColor }]} />
            <Text
              style={[styles.engineBadgeText, { color: theme.textSecondary }]}
              numberOfLines={1}
            >
              {engineMeta.shortLabel} • {statusText}
            </Text>
          </View>

          <View
            style={[
              styles.engineBadge,
              { backgroundColor: theme.surfaceMuted },
            ]}
          >
            <Ionicons
              name="people-outline"
              size={13}
              color={theme.textSecondary}
            />
            <Text
              style={[styles.engineBadgeText, { color: theme.textSecondary }]}
            >
              {voiceprints.speakerCount} voices
            </Text>
          </View>
        </View>
      </View>

      {/* Live Voiceprint Auto-Name & Suggestion Banners */}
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
          <Ionicons name="sparkles" size={15} color={theme.success} />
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
              backgroundColor: theme.warningSoft,
              borderBottomColor: theme.border,
            },
          ]}
        >
          {recording.suggestions.map((sug) => (
            <View key={sug.speaker} style={styles.suggestionRow}>
              <Text
                style={[styles.suggestionText, { color: theme.text }]}
                numberOfLines={1}
              >
                {sug.speaker} sounds like{" "}
                <Text style={{ fontWeight: "700" }}>{sug.candidateName}</Text> (
                {Math.round(sug.score * 100)}%)
              </Text>
              <View style={styles.suggestionBtns}>
                <Pressable
                  onPress={() =>
                    void renameLiveSpeaker(sug.speaker, sug.candidateName)
                  }
                  style={[
                    styles.sugBtn,
                    { backgroundColor: theme.primary },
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
                  <Ionicons name="close" size={18} color={theme.textMuted} />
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
          <Ionicons name="key-outline" size={15} color={theme.warning} />
          <Text style={[styles.bannerText, { color: theme.warning }]}>
            Activate in Settings for live transcription & EN ↔ 繁中 translation
          </Text>
        </Pressable>
      )}

      {/* Live Transcript Feed (LegendList) */}
      <View style={styles.listWrap}>
        {recording.lines.length === 0 && !recording.preview?.text ? (
          <View style={styles.emptyState}>
            <View
              style={[
                styles.emptyIconCircle,
                { backgroundColor: theme.primarySoft },
              ]}
            >
              <Ionicons
                name={recording.isRecording ? "radio" : "mic-outline"}
                size={34}
                color={theme.primary}
              />
            </View>
            <Text style={[styles.emptyTitle, { color: theme.text }]}>
              {recording.isRecording
                ? "Listening for speech…"
                : "Ready to record"}
            </Text>
            <Text style={[styles.emptySub, { color: theme.textMuted }]}>
              {recording.isRecording
                ? "Live diarized lines, real-time EN ↔ 繁體中文 captions, and automatic speaker recognition will appear here."
                : "Tap Start Recording to capture 16 kHz audio in the foreground or background with instant bilingual captions."}
            </Text>
          </View>
        ) : (
          <LegendList
            data={recording.lines}
            renderItem={renderLine}
            keyExtractor={(item) => item.id}
            estimatedItemSize={110}
            maintainScrollAtEnd
            maintainScrollAtEndThreshold={0.25}
            contentContainerStyle={styles.listContent}
            ListFooterComponent={renderFooter}
          />
        )}
      </View>

      {/* Bottom Recording Dock */}
      <View
        style={[
          styles.dock,
          {
            backgroundColor: theme.surface,
            borderTopColor: theme.border,
          },
        ]}
      >
        <View style={styles.meterRow}>
          <AudioLevelMeter
            level={recording.audioLevel}
            active={recording.isRecording}
            paused={recording.isPaused}
          />
          <Text style={[styles.clock, { color: theme.text }]}>
            {formatClockDuration(recording.recordingSeconds)}
          </Text>
        </View>

        {!recording.isRecording ? (
          <Pressable
            onPress={() => void handleStart()}
            disabled={starting}
            style={({ pressed }) => [
              styles.startButton,
              {
                backgroundColor: theme.primary,
                opacity: pressed || starting ? 0.85 : 1,
              },
            ]}
          >
            {starting ? (
              <ActivityIndicator color={theme.primaryText} />
            ) : (
              <>
                <Ionicons name="mic" size={20} color={theme.primaryText} />
                <Text
                  style={[styles.startButtonText, { color: theme.primaryText }]}
                >
                  Start Recording
                </Text>
              </>
            )}
          </Pressable>
        ) : (
          <View style={styles.activeControls}>
            <Pressable
              onPress={handleDiscard}
              disabled={recording.isStopping}
              style={({ pressed }) => [
                styles.iconActionBtn,
                {
                  backgroundColor: theme.surfaceMuted,
                  opacity: pressed ? 0.75 : 1,
                },
              ]}
              accessibilityLabel="Discard recording"
            >
              <Ionicons name="trash-outline" size={20} color={theme.danger} />
            </Pressable>

            <Pressable
              onPress={() =>
                void (recording.isPaused ? resumeRecording() : pauseRecording())
              }
              disabled={recording.isStopping}
              style={({ pressed }) => [
                styles.pauseBtn,
                {
                  backgroundColor: recording.isPaused
                    ? theme.warningSoft
                    : theme.surfaceMuted,
                  borderColor: recording.isPaused
                    ? theme.warning
                    : theme.border,
                  opacity: pressed ? 0.8 : 1,
                },
              ]}
            >
              <Ionicons
                name={recording.isPaused ? "play" : "pause"}
                size={18}
                color={recording.isPaused ? theme.warning : theme.text}
              />
              <Text
                style={[
                  styles.pauseBtnText,
                  { color: recording.isPaused ? theme.warning : theme.text },
                ]}
              >
                {recording.isPaused ? "Resume" : "Pause"}
              </Text>
            </Pressable>

            <Pressable
              onPress={() => void handleStop()}
              disabled={recording.isStopping}
              style={({ pressed }) => [
                styles.stopBtn,
                {
                  backgroundColor: theme.danger,
                  opacity: pressed || recording.isStopping ? 0.8 : 1,
                },
              ]}
            >
              {recording.isStopping ? (
                <ActivityIndicator color="#FFFFFF" size="small" />
              ) : (
                <>
                  <Ionicons name="stop" size={18} color="#FFFFFF" />
                  <Text style={styles.stopBtnText}>Stop & Save</Text>
                </>
              )}
            </Pressable>
          </View>
        )}
      </View>

      <SpeakerRenameModal
        visible={renameTarget !== null}
        currentSpeaker={renameTarget}
        knownSpeakers={knownSpeakers}
        onClose={() => setRenameTarget(null)}
        onConfirm={(from, to) => void renameLiveSpeaker(from, to)}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: {
    flex: 1,
  },
  topBar: {
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  titleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  titleInput: {
    flex: 1,
    fontSize: 18,
    fontWeight: "700",
    paddingVertical: 4,
  },
  metaRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  engineBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
  },
  statusDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  engineBadgeText: {
    fontSize: 12,
    fontWeight: "600",
  },
  banner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 9,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  bannerText: {
    flex: 1,
    fontSize: 12.5,
    fontWeight: "600",
  },
  suggestionsWrap: {
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 6,
  },
  suggestionRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  suggestionText: {
    flex: 1,
    fontSize: 13,
  },
  suggestionBtns: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  sugBtn: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 8,
  },
  sugBtnText: {
    fontSize: 12,
    fontWeight: "600",
  },
  listWrap: {
    flex: 1,
  },
  listContent: {
    padding: 14,
    gap: 10,
  },
  turnCard: {
    padding: 14,
    borderRadius: 14,
    borderWidth: 1,
    marginBottom: 10,
  },
  turnHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: 7,
  },
  timestamp: {
    fontSize: 12,
    fontVariant: ["tabular-nums"],
  },
  turnText: {
    fontSize: 15.5,
    lineHeight: 22.5,
  },
  interimCard: {
    padding: 14,
    borderRadius: 14,
    borderWidth: 1,
    borderStyle: "dashed",
    marginBottom: 24,
  },
  liveChipRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  livePulse: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  interimBadge: {
    fontSize: 12.5,
    fontWeight: "700",
  },
  interimText: {
    fontSize: 15.5,
    lineHeight: 22,
    opacity: 0.9,
  },
  interimTransWrap: {
    marginTop: 6,
    paddingLeft: 10,
    borderLeftWidth: 2,
    gap: 2,
  },
  interimTransText: {
    fontSize: 14,
    lineHeight: 20,
    fontStyle: "italic",
  },
  emptyState: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 32,
  },
  emptyIconCircle: {
    width: 72,
    height: 72,
    borderRadius: 36,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: 16,
  },
  emptyTitle: {
    fontSize: 19,
    fontWeight: "700",
    marginBottom: 8,
  },
  emptySub: {
    fontSize: 14,
    lineHeight: 21,
    textAlign: "center",
    maxWidth: 320,
  },
  dock: {
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 14,
    borderTopWidth: StyleSheet.hairlineWidth,
    gap: 12,
  },
  meterRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  clock: {
    fontSize: 22,
    fontWeight: "700",
    fontVariant: ["tabular-nums"],
  },
  startButton: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    height: 52,
    borderRadius: 16,
  },
  startButtonText: {
    fontSize: 16,
    fontWeight: "700",
  },
  activeControls: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  iconActionBtn: {
    width: 48,
    height: 48,
    borderRadius: 14,
    alignItems: "center",
    justifyContent: "center",
  },
  pauseBtn: {
    flex: 1,
    height: 48,
    borderRadius: 14,
    borderWidth: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  pauseBtnText: {
    fontSize: 15,
    fontWeight: "600",
  },
  stopBtn: {
    flex: 1.3,
    height: 48,
    borderRadius: 14,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  stopBtnText: {
    color: "#FFFFFF",
    fontSize: 15,
    fontWeight: "700",
  },
});
