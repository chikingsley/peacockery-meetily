import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Modal,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  TextInput,
  View,
  type GestureResponderEvent,
  type LayoutChangeEvent,
} from "react-native";
import { useLocalSearchParams, useRouter } from "expo-router";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import {
  setAudioModeAsync,
  useAudioPlayer,
  useAudioPlayerStatus,
} from "expo-audio";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import { Ionicons } from "@expo/vector-icons";
import { LegendList } from "@legendapp/list/react-native";
import {
  activeTranscriptId,
  formatClockDuration,
  formatRecordingTime,
  formatTranscriptText,
} from "@peacockery-meetily/shared";

import { ScalePressable } from "../../src/components/ScalePressable";
import { SimpleMarkdown } from "../../src/components/SimpleMarkdown";
import { SpeakerChip } from "../../src/components/SpeakerChip";
import {
  SpeakerRenameModal,
  type SpeakerRenameSelection,
} from "../../src/components/SpeakerRenameModal";
import { TranslatedCaptionLine } from "../../src/components/TranslatedCaptionLine";
import { TranslationModeButton } from "../../src/components/TranslationModeButton";
import {
  deleteMeeting,
  getMeeting,
  getMeetingTranscripts,
  renameSpeakerInMeeting,
  updateMeetingTitle,
  type MeetingRow,
  type TranscriptRow,
} from "../../src/db/database";
import { generateMeetingSummary } from "../../src/services/summarizer";
import {
  enrollSpeakerFromMeeting,
  identifyMeetingSpeakers,
  type SuggestedSpeakerMatch,
} from "../../src/services/voiceprints";
import {
  extractMeetingContextHints,
  matchAgendaEventForMeeting,
} from "../../src/services/workspace-sync";
import { useApp } from "../../src/state/AppContext";
import { useTheme } from "../../src/theme/tokens";

const PLAYBACK_RATES = [1, 1.25, 1.5, 2] as const;

async function configureSpeakerPlaybackMode(): Promise<void> {
  await setAudioModeAsync({
    playsInSilentMode: true,
    allowsRecording: false,
    shouldPlayInBackground: false,
    interruptionMode: "doNotMix",
    shouldRouteThroughEarpiece: false,
  });
}

function formatRateLabel(rate: number): string {
  return `${rate}×`;
}

export default function MeetingDetailScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const {
    settings,
    voiceClient,
    voiceprints,
    workspace,
    setTranslationMode,
    refreshMeetings,
    refreshVoiceprints,
  } = useApp();

  const [meeting, setMeeting] = useState<MeetingRow | null>(null);
  const [rows, setRows] = useState<TranscriptRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<"transcript" | "summary">("transcript");
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [renameTarget, setRenameTarget] = useState<string | null>(null);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [summarizing, setSummarizing] = useState(false);
  const [identifying, setIdentifying] = useState(false);
  const [suggestions, setSuggestions] = useState<SuggestedSpeakerMatch[]>([]);
  const [rateIndex, setRateIndex] = useState(0);

  // Scrubber state
  const scrubberWidthRef = useRef(0);
  const [isScrubbing, setIsScrubbing] = useState(false);
  const [scrubSeconds, setScrubSeconds] = useState<number | null>(null);

  const loadData = useCallback(async () => {
    if (!id) return;
    const [m, t] = await Promise.all([
      getMeeting(id),
      getMeetingTranscripts(id, "best"),
    ]);
    setMeeting(m);
    setTitleDraft(m?.title ?? "");
    setRows(t);
    setLoading(false);
  }, [id]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  // Route meeting playback cleanly to media speakers on enter.
  useEffect(() => {
    void configureSpeakerPlaybackMode().catch(() => {});
  }, []);

  const audioUri = useMemo(() => {
    const p = meeting?.audio_path;
    if (!p) return null;
    return p.startsWith("file://") ? p : `file://${p}`;
  }, [meeting?.audio_path]);

  const player = useAudioPlayer(audioUri, { updateInterval: 150 });
  const playerStatus = useAudioPlayerStatus(player);

  const durationSec = Math.max(
    playerStatus.duration || 0,
    meeting?.duration_seconds || 0
  );

  const displayTimeSec =
    isScrubbing && scrubSeconds !== null
      ? scrubSeconds
      : playerStatus.currentTime || 0;

  const currentPlaybackSec =
    playerStatus.playing || playerStatus.currentTime > 0
      ? playerStatus.currentTime
      : null;

  const activeRowId = useMemo(
    () =>
      activeTranscriptId(
        rows.map((r) => ({ id: r.id, audio_start_time: r.audio_start_time })),
        currentPlaybackSec
      ),
    [rows, currentPlaybackSec]
  );

  const meetingSpeakers = useMemo(() => {
    const names = new Set<string>();
    for (const r of rows) {
      if (r.speaker) names.add(r.speaker);
    }
    return [...names];
  }, [rows]);

  const suggestedForTarget = useMemo(() => {
    if (!renameTarget) return [];
    return suggestions
      .filter((s) => s.speaker === renameTarget)
      .map((s) => s.candidateName);
  }, [suggestions, renameTarget]);

  const matchedAgendaEvent = useMemo(
    () =>
      meeting && workspace.agenda?.events?.length
        ? matchAgendaEventForMeeting(meeting, workspace.agenda.events)
        : null,
    [meeting, workspace.agenda]
  );

  const matchedMeetingHints = useMemo(
    () => extractMeetingContextHints(matchedAgendaEvent, settings.meLabel),
    [matchedAgendaEvent, settings.meLabel]
  );

  const matchedPrepNotes = matchedAgendaEvent
    ? workspace.briefsByKey[`event:${matchedAgendaEvent.id}`]?.notes?.trim() ||
      null
    : null;

  const handleSeekTo = async (seconds: number, autoPlay = true) => {
    if (!audioUri) return;
    const clamped = Math.max(
      0,
      durationSec > 0 ? Math.min(durationSec, seconds) : seconds
    );
    try {
      await player.seekTo(clamped);
      if (autoPlay && !playerStatus.playing) {
        await configureSpeakerPlaybackMode().catch(() => {});
        player.play();
      }
    } catch {
      // Ignore seek errors on unavailable audio.
    }
  };

  const handleTogglePlay = async () => {
    if (!audioUri) return;
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    if (playerStatus.playing) {
      player.pause();
    } else {
      await configureSpeakerPlaybackMode().catch(() => {});
      player.play();
    }
  };

  const handleCyclePlaybackRate = () => {
    if (!audioUri) return;
    void Haptics.selectionAsync().catch(() => {});
    const nextIdx = (rateIndex + 1) % PLAYBACK_RATES.length;
    const nextRate = PLAYBACK_RATES[nextIdx];
    setRateIndex(nextIdx);
    try {
      player.shouldCorrectPitch = true;
      player.setPlaybackRate(nextRate);
    } catch {
      // Non-fatal if player not ready yet.
    }
  };

  const positionToSeconds = (locationX: number): number => {
    const w = scrubberWidthRef.current;
    if (w <= 0 || durationSec <= 0) return 0;
    const ratio = Math.max(0, Math.min(1, locationX / w));
    return ratio * durationSec;
  };

  const handleScrubLayout = (e: LayoutChangeEvent) => {
    scrubberWidthRef.current = e.nativeEvent.layout.width;
  };

  const handleScrubGrant = (e: GestureResponderEvent) => {
    if (!audioUri || durationSec <= 0) return;
    setIsScrubbing(true);
    setScrubSeconds(positionToSeconds(e.nativeEvent.locationX));
  };

  const handleScrubMove = (e: GestureResponderEvent) => {
    if (!audioUri || durationSec <= 0) return;
    setScrubSeconds(positionToSeconds(e.nativeEvent.locationX));
  };

  const handleScrubRelease = (e: GestureResponderEvent) => {
    if (!audioUri || durationSec <= 0) {
      setIsScrubbing(false);
      setScrubSeconds(null);
      return;
    }
    const target = positionToSeconds(e.nativeEvent.locationX);
    setIsScrubbing(false);
    setScrubSeconds(null);
    void Haptics.selectionAsync().catch(() => {});
    void handleSeekTo(target, playerStatus.playing);
  };

  const handleRenameSpeaker = async (
    fromSpeaker: string,
    selection: SpeakerRenameSelection
  ) => {
    if (!meeting) return;
    const trimmed = selection.name.trim();
    if (!trimmed) return;
    const affectedRawSpeakers = await renameSpeakerInMeeting(
      meeting.id,
      fromSpeaker,
      trimmed
    );
    const updatedRows = rows.map((r) =>
      r.speaker === fromSpeaker
        ? {
            ...r,
            raw_speaker: r.raw_speaker ?? r.speaker,
            speaker: trimmed,
          }
        : r
    );
    setRows(updatedRows);
    setSuggestions((prev) => prev.filter((s) => s.speaker !== fromSpeaker));
    void refreshMeetings();

    if (voiceClient || meeting.audio_path) {
      void enrollSpeakerFromMeeting({
        client: voiceClient,
        meetingId: meeting.id,
        audioPath: meeting.audio_path,
        speakerName: trimmed,
        rawSpeakerLabels: affectedRawSpeakers,
        rows: updatedRows,
        namespace: settings.voiceprintNamespace,
        contact: {
          email: selection.email,
          company: selection.company,
          phone: selection.phone,
          contactRef: selection.contactRef,
        },
        selfCanonical: settings.meLabel,
        deferCloudUpload: meeting.status === "recording",
      })
        .then((res) => {
          if (res.enrolled || res.syncedToCloud) {
            void refreshVoiceprints();
          }
        })
        .catch(() => {});
    }
  };

  const handleIdentifySpeakers = async () => {
    if (!meeting || !meeting.audio_path) {
      Alert.alert(
        "No audio",
        "Audio file is unavailable for speaker matching."
      );
      return;
    }
    if (!voiceClient) {
      Alert.alert(
        "Activation needed",
        "Connect Peacockery Voice in Settings to identify speakers."
      );
      return;
    }
    setIdentifying(true);
    try {
      const res = await identifyMeetingSpeakers({
        client: voiceClient,
        meetingId: meeting.id,
        audioPath: meeting.audio_path,
        rows,
        isLiveProbe: false,
        namespace: settings.voiceprintNamespace,
        selfCanonical: settings.meLabel,
      });
      await loadData();
      void refreshMeetings();
      setSuggestions(res.suggestions);
      void Haptics.notificationAsync(
        Haptics.NotificationFeedbackType.Success
      ).catch(() => {});
      Alert.alert(
        "Speaker Identification",
        res.autoNamed.length > 0 || res.suggestions.length > 0
          ? `Auto-named ${res.autoNamed.length} speaker(s)${res.suggestions.length > 0 ? ` and found ${res.suggestions.length} suggestion(s).` : "."}`
          : "No additional known speakers matched above threshold."
      );
    } catch (error) {
      Alert.alert(
        "Identification failed",
        error instanceof Error ? error.message : String(error)
      );
    } finally {
      setIdentifying(false);
    }
  };

  const handleSummarize = async () => {
    if (!meeting) return;
    if (!voiceClient) {
      Alert.alert(
        "Activation needed",
        "Connect Peacockery Voice in Settings to generate AI summaries."
      );
      return;
    }
    setSummarizing(true);
    try {
      await generateMeetingSummary({
        client: voiceClient,
        meetingId: meeting.id,
        meetingTitle: meeting.title,
        rows,
        model: settings.summaryModel,
      });
      await loadData();
      void refreshMeetings();
      setTab("summary");
      void Haptics.notificationAsync(
        Haptics.NotificationFeedbackType.Success
      ).catch(() => {});
    } catch (error) {
      Alert.alert(
        "Summary failed",
        error instanceof Error ? error.message : String(error)
      );
    } finally {
      setSummarizing(false);
    }
  };

  const handleShareOrCopy = async () => {
    if (!meeting) return;
    const text =
      tab === "summary" && meeting.summary_markdown
        ? `# ${meeting.title}\n\n${meeting.summary_markdown}`
        : `${meeting.title}\n\n${formatTranscriptText(
            rows.map((r) => ({
              audio_start_time: r.audio_start_time,
              speaker: r.speaker,
              text: r.transcript,
            }))
          )}`;
    await Clipboard.setStringAsync(text);
    void Share.share({ message: text, title: meeting.title }).catch(() => {});
  };

  const handleSaveTitle = async () => {
    if (!meeting) return;
    const next = titleDraft.trim();
    if (next && next !== meeting.title) {
      await updateMeetingTitle(meeting.id, next);
      setMeeting({ ...meeting, title: next });
      void refreshMeetings();
    }
    setEditingTitle(false);
  };

  const handleDeleteMeeting = () => {
    if (!meeting) return;
    Alert.alert(
      "Delete meeting?",
      `Remove “${meeting.title}” and its transcript permanently?`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Delete",
          style: "destructive",
          onPress: async () => {
            if (playerStatus.playing) {
              player.pause();
            }
            await deleteMeeting(meeting.id);
            await refreshMeetings();
            router.back();
          },
        },
      ]
    );
  };

  if (loading || !meeting) {
    return (
      <SafeAreaView
        style={[styles.safe, styles.center, { backgroundColor: theme.bg }]}
      >
        <ActivityIndicator color={theme.text} />
      </SafeAreaView>
    );
  }

  const progressRatio =
    durationSec > 0 ? Math.max(0, Math.min(1, displayTimeSec / durationSec)) : 0;
  const remainingSec = Math.max(0, durationSec - displayTimeSec);
  const currentRate = PLAYBACK_RATES[rateIndex];
  const hasSummary = Boolean(
    meeting.summary_markdown && meeting.summary_markdown.trim()
  );

  const renderTranscriptRow = ({ item }: { item: TranscriptRow }) => {
    const isActive = activeRowId === item.id;
    return (
      <Pressable
        onPress={() => {
          void Haptics.selectionAsync().catch(() => {});
          void handleSeekTo(item.audio_start_time, true);
        }}
        style={({ pressed }) => [
          styles.turnRow,
          isActive && {
            backgroundColor: theme.surfacePressed,
            borderLeftWidth: 2.5,
            borderLeftColor: theme.text,
            paddingLeft: 17.5,
          },
          !isActive && pressed && { backgroundColor: theme.surfacePressed },
        ]}
      >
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
          <Text
            style={[
              styles.timestamp,
              { color: isActive ? theme.text : theme.textMuted },
            ]}
          >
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
          meetingId={meeting.id}
        />
      </Pressable>
    );
  };

  return (
    <SafeAreaView
      edges={["top", "bottom"]}
      style={[styles.safe, { backgroundColor: theme.bg }]}
    >
      {/* Collapsed 2-row header (~88px total) directly on theme.bg */}
      <View
        style={[
          styles.header,
          { backgroundColor: theme.bg, borderBottomColor: theme.border },
        ]}
      >
        <View style={styles.navRow}>
          <Pressable
            onPress={() => router.back()}
            style={({ pressed }) => [
              styles.iconHit,
              { opacity: pressed ? 0.6 : 1 },
            ]}
            accessibilityRole="button"
            accessibilityLabel="Back"
          >
            <Ionicons name="chevron-back" size={23} color={theme.text} />
          </Pressable>

          {editingTitle ? (
            <TextInput
              value={titleDraft}
              onChangeText={setTitleDraft}
              autoFocus
              returnKeyType="done"
              onSubmitEditing={() => void handleSaveTitle()}
              onBlur={() => void handleSaveTitle()}
              style={[styles.titleInput, { color: theme.text }]}
            />
          ) : (
            <Pressable
              onPress={() => setEditingTitle(true)}
              style={styles.titleWrap}
            >
              <Text
                style={[styles.title, { color: theme.text }]}
                numberOfLines={1}
              >
                {meeting.title}
              </Text>
            </Pressable>
          )}

          <TranslationModeButton
            mode={settings.captionTranslationMode}
            onSelect={(mode) => void setTranslationMode(mode)}
            compact
          />

          <Pressable
            onPress={() => setActionsOpen(true)}
            style={({ pressed }) => [
              styles.iconHit,
              { opacity: pressed ? 0.6 : 1 },
            ]}
            accessibilityRole="button"
            accessibilityLabel="Meeting actions"
          >
            {summarizing || identifying ? (
              <ActivityIndicator size="small" color={theme.textSecondary} />
            ) : (
              <Ionicons
                name="ellipsis-horizontal"
                size={21}
                color={theme.text}
              />
            )}
          </Pressable>
        </View>

        {/* 40px underline tab bar */}
        <View style={styles.tabRow}>
          <Pressable
            onPress={() => setTab("transcript")}
            style={styles.tabItem}
          >
            <Text
              style={[
                styles.tabLabel,
                {
                  color: tab === "transcript" ? theme.text : theme.textMuted,
                },
              ]}
            >
              Transcript ({rows.length})
            </Text>
            {tab === "transcript" && (
              <View
                style={[styles.tabIndicator, { backgroundColor: theme.text }]}
              />
            )}
          </Pressable>

          <Pressable onPress={() => setTab("summary")} style={styles.tabItem}>
            <View style={styles.tabSummaryInner}>
              <Text
                style={[
                  styles.tabLabel,
                  {
                    color: tab === "summary" ? theme.text : theme.textMuted,
                  },
                ]}
              >
                Summary
              </Text>
              {hasSummary && (
                <View
                  style={[styles.summaryDot, { backgroundColor: theme.accent }]}
                />
              )}
            </View>
            {tab === "summary" && (
              <View
                style={[styles.tabIndicator, { backgroundColor: theme.text }]}
              />
            )}
          </Pressable>
        </View>
      </View>

      {/* Voiceprint Suggestions Banner */}
      {suggestions.length > 0 && (
        <View
          style={[
            styles.suggestionsWrap,
            {
              backgroundColor: theme.surface,
              borderBottomColor: theme.border,
            },
          ]}
        >
          {suggestions.map((sug) => (
            <View key={sug.speaker} style={styles.suggestionRow}>
              <Text
                style={[styles.suggestionText, { color: theme.textSecondary }]}
              >
                {sug.speaker} →{" "}
                <Text style={{ fontWeight: "600", color: theme.text }}>
                  {sug.candidateName}
                </Text>{" "}
                ({Math.round(sug.score * 100)}%)
              </Text>
              <Pressable
                onPress={() =>
                  void handleRenameSpeaker(sug.speaker, {
                    name: sug.candidateName,
                  })
                }
                style={[styles.confirmBtn, { backgroundColor: theme.primary }]}
              >
                <Text
                  style={[styles.confirmBtnText, { color: theme.primaryText }]}
                >
                  Apply
                </Text>
              </Pressable>
            </View>
          ))}
        </View>
      )}

      {/* Body: Cardless Transcript or Cardless Summary */}
      <View style={{ flex: 1 }}>
        {tab === "transcript" ? (
          rows.length === 0 ? (
            <View style={styles.center}>
              <Text style={{ color: theme.textMuted, fontSize: 14 }}>
                No transcript lines recorded for this meeting.
              </Text>
            </View>
          ) : (
            <LegendList
              data={rows}
              renderItem={renderTranscriptRow}
              keyExtractor={(item) => item.id}
              estimatedItemSize={96}
              contentContainerStyle={styles.listContent}
            />
          )
        ) : (
          <ScrollView contentContainerStyle={styles.summaryScroll}>
            {hasSummary ? (
              <View style={styles.summaryBody}>
                <SimpleMarkdown markdown={meeting.summary_markdown!} />
                <View
                  style={[
                    styles.summaryFooter,
                    { borderTopColor: theme.border },
                  ]}
                >
                  <Text style={[styles.summaryMeta, { color: theme.textMuted }]}>
                    {meeting.summary_model
                      ? `Generated with ${meeting.summary_model}`
                      : "Generated summary"}
                  </Text>
                  <Pressable
                    onPress={() => void handleSummarize()}
                    disabled={summarizing}
                    hitSlop={8}
                  >
                    <Text
                      style={[
                        styles.regenerateLink,
                        { color: theme.textSecondary },
                      ]}
                    >
                      {summarizing ? "Updating..." : "Regenerate"}
                    </Text>
                  </Pressable>
                </View>
              </View>
            ) : (
              <View style={styles.emptySummary}>
                <View
                  style={[
                    styles.emptySummaryEmblem,
                    {
                      backgroundColor: theme.surface,
                      borderColor: theme.borderStrong,
                    },
                  ]}
                >
                  <Ionicons
                    name="sparkles-outline"
                    size={21}
                    color={theme.textSecondary}
                  />
                </View>
                <Text style={[styles.emptyTitle, { color: theme.text }]}>
                  No summary yet
                </Text>
                <Text style={[styles.emptySub, { color: theme.textMuted }]}>
                  Generate structured meeting notes, key decisions, and action
                  items from this transcript.
                </Text>
                <ScalePressable
                  onPress={() => void handleSummarize()}
                  disabled={summarizing}
                  style={[
                    styles.generateBtn,
                    { backgroundColor: theme.primary },
                  ]}
                >
                  {summarizing ? (
                    <ActivityIndicator color={theme.primaryText} />
                  ) : (
                    <Text
                      style={[
                        styles.generateBtnText,
                        { color: theme.primaryText },
                      ]}
                    >
                      Generate Summary
                    </Text>
                  )}
                </ScalePressable>
              </View>
            )}
          </ScrollView>
        )}
      </View>

      {/* Interactive Bottom Audio Player Bar */}
      {audioUri && (
        <View
          style={[
            styles.playerBar,
            {
              backgroundColor: theme.bg,
              borderTopColor: theme.border,
            },
          ]}
        >
          {/* Row 1: 28px touch-to-seek scrubber + elapsed/-remaining */}
          <View style={styles.scrubberSection}>
            <View
              style={styles.scrubberTouchArea}
              onLayout={handleScrubLayout}
              onStartShouldSetResponder={() => true}
              onMoveShouldSetResponder={() => true}
              onResponderGrant={handleScrubGrant}
              onResponderMove={handleScrubMove}
              onResponderRelease={handleScrubRelease}
              onResponderTerminate={() => {
                setIsScrubbing(false);
                setScrubSeconds(null);
              }}
            >
              <View
                style={[
                  styles.scrubberTrack,
                  { backgroundColor: theme.surfaceMuted },
                ]}
              >
                <View
                  style={[
                    styles.scrubberFill,
                    {
                      width: `${progressRatio * 100}%`,
                      backgroundColor: theme.text,
                    },
                  ]}
                />
                <View
                  style={[
                    styles.scrubberThumb,
                    {
                      left: `${progressRatio * 100}%`,
                      width: isScrubbing ? 16 : 12,
                      height: isScrubbing ? 16 : 12,
                      borderRadius: isScrubbing ? 8 : 6,
                      marginLeft: isScrubbing ? -8 : -6,
                      marginTop: isScrubbing ? -6.5 : -4.5,
                      backgroundColor: theme.text,
                    },
                  ]}
                />
              </View>
            </View>

            <View style={styles.timeRow}>
              <Text style={[styles.timeText, { color: theme.textMuted }]}>
                {formatClockDuration(displayTimeSec)}
              </Text>
              <Text style={[styles.timeText, { color: theme.textMuted }]}>
                -{formatClockDuration(remainingSec)}
              </Text>
            </View>
          </View>

          {/* Row 2: Speed pill | -10s Play/Pause +10s | Share */}
          <View style={styles.transportRow}>
            <ScalePressable
              onPress={handleCyclePlaybackRate}
              style={[
                styles.speedPill,
                {
                  backgroundColor: theme.surfaceMuted,
                  borderColor: theme.border,
                },
              ]}
              accessibilityRole="button"
              accessibilityLabel={`Playback speed ${formatRateLabel(currentRate)}`}
            >
              <Text style={[styles.speedText, { color: theme.text }]}>
                {formatRateLabel(currentRate)}
              </Text>
            </ScalePressable>

            <View style={styles.transportCenter}>
              <ScalePressable
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => {});
                  void handleSeekTo(
                    Math.max(0, (playerStatus.currentTime || 0) - 10),
                    playerStatus.playing
                  );
                }}
                style={styles.skipBtn}
                accessibilityRole="button"
                accessibilityLabel="Rewind 10 seconds"
              >
                <Ionicons
                  name="play-back-outline"
                  size={20}
                  color={theme.textSecondary}
                />
                <Text style={[styles.skipLabel, { color: theme.textMuted }]}>
                  10
                </Text>
              </ScalePressable>

              <ScalePressable
                onPress={() => void handleTogglePlay()}
                pressScale={0.93}
                style={[styles.playBtn, { backgroundColor: theme.primary }]}
                accessibilityRole="button"
                accessibilityLabel={playerStatus.playing ? "Pause" : "Play"}
              >
                <Ionicons
                  name={playerStatus.playing ? "pause" : "play"}
                  size={21}
                  color={theme.primaryText}
                  style={playerStatus.playing ? undefined : { marginLeft: 2 }}
                />
              </ScalePressable>

              <ScalePressable
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => {});
                  void handleSeekTo(
                    Math.min(durationSec, (playerStatus.currentTime || 0) + 10),
                    playerStatus.playing
                  );
                }}
                style={styles.skipBtn}
                accessibilityRole="button"
                accessibilityLabel="Forward 10 seconds"
              >
                <Ionicons
                  name="play-forward-outline"
                  size={20}
                  color={theme.textSecondary}
                />
                <Text style={[styles.skipLabel, { color: theme.textMuted }]}>
                  10
                </Text>
              </ScalePressable>
            </View>

            <ScalePressable
              onPress={() => void handleShareOrCopy()}
              style={styles.shareIconBtn}
              accessibilityRole="button"
              accessibilityLabel="Share or copy"
            >
              <Ionicons
                name="share-outline"
                size={20}
                color={theme.textSecondary}
              />
            </ScalePressable>
          </View>
        </View>
      )}

      {/* Flush Meeting Actions Bottom Sheet */}
      <Modal
        visible={actionsOpen}
        transparent
        animationType="slide"
        onRequestClose={() => setActionsOpen(false)}
      >
        <View style={[styles.sheetBackdrop, { backgroundColor: theme.scrim }]}>
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={() => setActionsOpen(false)}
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

            <View style={styles.sheetList}>
              <Pressable
                onPress={() => {
                  setActionsOpen(false);
                  void handleSummarize();
                }}
                disabled={summarizing}
                style={({ pressed }) => [
                  styles.sheetRow,
                  {
                    borderBottomColor: theme.border,
                    backgroundColor: pressed
                      ? theme.surfacePressed
                      : "transparent",
                  },
                ]}
              >
                <Ionicons
                  name="sparkles-outline"
                  size={19}
                  color={theme.text}
                />
                <Text style={[styles.sheetRowText, { color: theme.text }]}>
                  {hasSummary ? "Regenerate summary" : "Summarize meeting"}
                </Text>
              </Pressable>

              <Pressable
                onPress={() => {
                  setActionsOpen(false);
                  void handleIdentifySpeakers();
                }}
                disabled={identifying}
                style={({ pressed }) => [
                  styles.sheetRow,
                  {
                    borderBottomColor: theme.border,
                    backgroundColor: pressed
                      ? theme.surfacePressed
                      : "transparent",
                  },
                ]}
              >
                <Ionicons
                  name="people-outline"
                  size={19}
                  color={theme.text}
                />
                <Text style={[styles.sheetRowText, { color: theme.text }]}>
                  Identify speakers
                </Text>
              </Pressable>

              <Pressable
                onPress={() => {
                  setActionsOpen(false);
                  void handleShareOrCopy();
                }}
                style={({ pressed }) => [
                  styles.sheetRow,
                  {
                    borderBottomColor: theme.border,
                    backgroundColor: pressed
                      ? theme.surfacePressed
                      : "transparent",
                  },
                ]}
              >
                <Ionicons name="share-outline" size={19} color={theme.text} />
                <Text style={[styles.sheetRowText, { color: theme.text }]}>
                  Copy & share
                </Text>
              </Pressable>

              <Pressable
                onPress={() => {
                  setActionsOpen(false);
                  setEditingTitle(true);
                }}
                style={({ pressed }) => [
                  styles.sheetRow,
                  {
                    borderBottomColor: theme.border,
                    backgroundColor: pressed
                      ? theme.surfacePressed
                      : "transparent",
                  },
                ]}
              >
                <Ionicons name="pencil-outline" size={19} color={theme.text} />
                <Text style={[styles.sheetRowText, { color: theme.text }]}>
                  Rename meeting
                </Text>
              </Pressable>

              <Pressable
                onPress={() => {
                  setActionsOpen(false);
                  handleDeleteMeeting();
                }}
                style={({ pressed }) => [
                  styles.sheetRowLast,
                  {
                    backgroundColor: pressed
                      ? theme.surfacePressed
                      : "transparent",
                  },
                ]}
              >
                <Ionicons name="trash-outline" size={19} color={theme.danger} />
                <Text style={[styles.sheetRowText, { color: theme.danger }]}>
                  Delete meeting
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>

      <SpeakerRenameModal
        visible={renameTarget !== null}
        currentSpeaker={renameTarget}
        meetingTitle={meeting?.title ?? null}
        prepNotes={matchedPrepNotes}
        meetingSpeakers={meetingSpeakers}
        meetingParticipants={matchedMeetingHints.participantNames}
        meetingParticipantEmails={matchedMeetingHints.participantEmails}
        selfEmail={workspace.agenda?.account ?? null}
        suggestedNames={suggestedForTarget}
        voiceprintSpeakers={voiceprints.speakers}
        workspaceContacts={workspace.contacts}
        meLabel={settings.meLabel}
        onClose={() => setRenameTarget(null)}
        onConfirm={(from, selection) => handleRenameSpeaker(from, selection)}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: {
    flex: 1,
  },
  center: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  header: {
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  navRow: {
    height: 48,
    paddingHorizontal: 8,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  iconHit: {
    width: 40,
    height: 40,
    alignItems: "center",
    justifyContent: "center",
  },
  titleWrap: {
    flex: 1,
    minWidth: 0,
    paddingRight: 6,
  },
  title: {
    fontSize: 16.5,
    fontWeight: "600",
    letterSpacing: -0.3,
  },
  titleInput: {
    flex: 1,
    fontSize: 16.5,
    fontWeight: "600",
    letterSpacing: -0.3,
    paddingVertical: 4,
    paddingRight: 6,
  },
  tabRow: {
    height: 40,
    flexDirection: "row",
    paddingHorizontal: 16,
  },
  tabItem: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    position: "relative",
  },
  tabSummaryInner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  tabLabel: {
    fontSize: 13.5,
    fontWeight: "600",
    letterSpacing: -0.1,
  },
  summaryDot: {
    width: 5,
    height: 5,
    borderRadius: 2.5,
  },
  tabIndicator: {
    position: "absolute",
    left: 16,
    right: 16,
    bottom: 0,
    height: 2,
    borderRadius: 1,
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
  confirmBtn: {
    paddingHorizontal: 11,
    paddingVertical: 5,
    borderRadius: 999,
  },
  confirmBtnText: {
    fontSize: 12,
    fontWeight: "600",
  },
  listContent: {
    paddingTop: 8,
    paddingBottom: 20,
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
  summaryScroll: {
    flexGrow: 1,
  },
  summaryBody: {
    paddingHorizontal: 20,
    paddingVertical: 18,
  },
  summaryFooter: {
    marginTop: 22,
    paddingTop: 14,
    borderTopWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  summaryMeta: {
    fontSize: 12,
  },
  regenerateLink: {
    fontSize: 12.5,
    fontWeight: "600",
  },
  emptySummary: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 36,
    paddingVertical: 48,
  },
  emptySummaryEmblem: {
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
    marginBottom: 20,
  },
  generateBtn: {
    paddingHorizontal: 20,
    height: 42,
    borderRadius: 999,
    alignItems: "center",
    justifyContent: "center",
  },
  generateBtnText: {
    fontSize: 14,
    fontWeight: "600",
  },
  playerBar: {
    paddingHorizontal: 20,
    paddingTop: 8,
    paddingBottom: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  scrubberSection: {
    marginBottom: 6,
  },
  scrubberTouchArea: {
    height: 28,
    justifyContent: "center",
  },
  scrubberTrack: {
    height: 3,
    borderRadius: 1.5,
    position: "relative",
    overflow: "visible",
  },
  scrubberFill: {
    height: 3,
    borderRadius: 1.5,
  },
  scrubberThumb: {
    position: "absolute",
    top: 0,
  },
  timeRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    marginTop: 1,
  },
  timeText: {
    fontSize: 11.5,
    fontVariant: ["tabular-nums"],
  },
  transportRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginTop: 4,
  },
  speedPill: {
    minWidth: 46,
    height: 30,
    paddingHorizontal: 10,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  speedText: {
    fontSize: 12.5,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  transportCenter: {
    flexDirection: "row",
    alignItems: "center",
    gap: 20,
  },
  skipBtn: {
    width: 40,
    height: 40,
    alignItems: "center",
    justifyContent: "center",
  },
  skipLabel: {
    fontSize: 9.5,
    fontWeight: "700",
    marginTop: -2,
    fontVariant: ["tabular-nums"],
  },
  playBtn: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: "center",
    justifyContent: "center",
  },
  shareIconBtn: {
    width: 40,
    height: 40,
    alignItems: "center",
    justifyContent: "center",
  },
  sheetBackdrop: {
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
  sheetList: {
    paddingHorizontal: 20,
  },
  sheetRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 14,
    paddingVertical: 15,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  sheetRowLast: {
    flexDirection: "row",
    alignItems: "center",
    gap: 14,
    paddingVertical: 15,
  },
  sheetRowText: {
    fontSize: 15.5,
    fontWeight: "500",
  },
});
