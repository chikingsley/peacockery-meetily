import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useLocalSearchParams, useRouter } from "expo-router";
import { SafeAreaView } from "react-native-safe-area-context";
import { useAudioPlayer, useAudioPlayerStatus } from "expo-audio";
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

import { SimpleMarkdown } from "../../src/components/SimpleMarkdown";
import { SpeakerChip } from "../../src/components/SpeakerChip";
import { SpeakerRenameModal } from "../../src/components/SpeakerRenameModal";
import { TranslatedCaptionLine } from "../../src/components/TranslatedCaptionLine";
import { TranslationModeButton } from "../../src/components/TranslationModeButton";
import {
  getMeeting,
  getMeetingTranscripts,
  renameSpeakerInMeeting,
  updateMeetingTitle,
  type MeetingRow,
  type TranscriptRow,
} from "../../src/db/database";
import { generateMeetingSummary } from "../../src/services/summarizer";
import {
  identifyMeetingSpeakers,
  passivelyEnrollSpeaker,
  type SuggestedSpeakerMatch,
} from "../../src/services/voiceprints";
import { useApp } from "../../src/state/AppContext";
import { useTheme } from "../../src/theme/tokens";

export default function MeetingDetailScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();
  const theme = useTheme();
  const {
    settings,
    voiceClient,
    voiceprints,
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
  const [summarizing, setSummarizing] = useState(false);
  const [identifying, setIdentifying] = useState(false);
  const [suggestions, setSuggestions] = useState<SuggestedSpeakerMatch[]>([]);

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

  const audioUri = useMemo(() => {
    const p = meeting?.audio_path;
    if (!p) return null;
    return p.startsWith("file://") ? p : `file://${p}`;
  }, [meeting?.audio_path]);

  const player = useAudioPlayer(audioUri);
  const playerStatus = useAudioPlayerStatus(player);

  const currentPlaybackSec = playerStatus.playing || playerStatus.currentTime > 0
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

  const knownSpeakers = useMemo(() => {
    const names = new Set<string>();
    if (settings.meLabel && settings.meLabel !== "Me") {
      names.add(settings.meLabel);
    }
    for (const r of rows) {
      if (r.speaker) names.add(r.speaker);
    }
    for (const vp of voiceprints.speakers) {
      names.add(vp.speaker_name);
    }
    return [...names];
  }, [settings.meLabel, rows, voiceprints.speakers]);

  const handleSeekTo = async (seconds: number) => {
    if (!audioUri) return;
    void Haptics.selectionAsync().catch(() => {});
    try {
      await player.seekTo(Math.max(0, seconds));
      if (!playerStatus.playing) {
        player.play();
      }
    } catch {
      // Ignore seek errors on unavailable audio.
    }
  };

  const handleTogglePlay = () => {
    if (!audioUri) return;
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    if (playerStatus.playing) {
      player.pause();
    } else {
      player.play();
    }
  };

  const handleRenameSpeaker = async (fromSpeaker: string, toSpeaker: string) => {
    if (!meeting) return;
    const trimmed = toSpeaker.trim();
    if (!trimmed) return;
    await renameSpeakerInMeeting(meeting.id, fromSpeaker, trimmed);
    const updatedRows = rows.map((r) =>
      r.speaker === fromSpeaker ? { ...r, speaker: trimmed } : r
    );
    setRows(updatedRows);
    setSuggestions((prev) => prev.filter((s) => s.speaker !== fromSpeaker));
    void refreshMeetings();

    if (voiceClient && meeting.audio_path) {
      void passivelyEnrollSpeaker({
        client: voiceClient,
        meetingId: meeting.id,
        audioPath: meeting.audio_path,
        speakerName: trimmed,
        rows: updatedRows,
        selfCanonical: settings.meLabel,
      })
        .then((res) => {
          if (res.enrolled) {
            void refreshVoiceprints();
          }
        })
        .catch(() => {});
    }
  };

  const handleIdentifySpeakers = async () => {
    if (!meeting || !meeting.audio_path) {
      Alert.alert("No audio", "Audio file is unavailable for speaker matching.");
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

  if (loading || !meeting) {
    return (
      <SafeAreaView
        style={[styles.safe, styles.center, { backgroundColor: theme.bg }]}
      >
        <ActivityIndicator color={theme.primary} />
      </SafeAreaView>
    );
  }

  const durationSec = Math.max(
    playerStatus.duration || 0,
    meeting.duration_seconds || 0
  );
  const progressRatio =
    durationSec > 0 ? Math.min(1, (playerStatus.currentTime || 0) / durationSec) : 0;

  const renderTranscriptRow = ({ item }: { item: TranscriptRow }) => {
    const isActive = activeRowId === item.id;
    return (
      <Pressable
        onPress={() => void handleSeekTo(item.audio_start_time)}
        style={[
          styles.turnCard,
          {
            backgroundColor: isActive ? theme.primarySoft : theme.surface,
            borderColor: isActive ? theme.primary : theme.border,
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
          <Text
            style={[
              styles.timestamp,
              { color: isActive ? theme.primary : theme.textMuted },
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
        />
      </Pressable>
    );
  };

  return (
    <SafeAreaView
      edges={["top", "bottom"]}
      style={[styles.safe, { backgroundColor: theme.bg }]}
    >
      {/* Top Header */}
      <View
        style={[
          styles.header,
          { backgroundColor: theme.surface, borderBottomColor: theme.border },
        ]}
      >
        <View style={styles.navRow}>
          <Pressable
            onPress={() => router.back()}
            hitSlop={10}
            style={styles.backBtn}
          >
            <Ionicons name="chevron-back" size={24} color={theme.text} />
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
              style={{ flex: 1 }}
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
        </View>

        {/* Action Toolbar */}
        <View style={styles.actionRow}>
          <Pressable
            onPress={() => void handleSummarize()}
            disabled={summarizing}
            style={[
              styles.toolBtn,
              {
                backgroundColor: theme.primarySoft,
                borderColor: theme.primary,
              },
            ]}
          >
            {summarizing ? (
              <ActivityIndicator size="small" color={theme.primary} />
            ) : (
              <>
                <Ionicons name="sparkles" size={14} color={theme.primary} />
                <Text style={[styles.toolBtnText, { color: theme.primary }]}>
                  Summarize
                </Text>
              </>
            )}
          </Pressable>

          <Pressable
            onPress={() => void handleIdentifySpeakers()}
            disabled={identifying}
            style={[
              styles.toolBtn,
              {
                backgroundColor: theme.surfaceMuted,
                borderColor: theme.border,
              },
            ]}
          >
            {identifying ? (
              <ActivityIndicator size="small" color={theme.textSecondary} />
            ) : (
              <>
                <Ionicons
                  name="people-outline"
                  size={14}
                  color={theme.textSecondary}
                />
                <Text
                  style={[styles.toolBtnText, { color: theme.textSecondary }]}
                >
                  Identify Speakers
                </Text>
              </>
            )}
          </Pressable>

          <Pressable
            onPress={() => void handleShareOrCopy()}
            style={[
              styles.toolIconBtn,
              {
                backgroundColor: theme.surfaceMuted,
                borderColor: theme.border,
              },
            ]}
            accessibilityLabel="Share or copy transcript"
          >
            <Ionicons
              name="share-outline"
              size={16}
              color={theme.textSecondary}
            />
          </Pressable>
        </View>

        {/* Segmented Switch: Transcript | Summary */}
        <View
          style={[
            styles.segmentWrap,
            { backgroundColor: theme.surfaceMuted },
          ]}
        >
          {(["transcript", "summary"] as const).map((key) => {
            const active = tab === key;
            return (
              <Pressable
                key={key}
                onPress={() => setTab(key)}
                style={[
                  styles.segmentBtn,
                  active && {
                    backgroundColor: theme.surface,
                    shadowColor: theme.shadowColor,
                    shadowOpacity: 0.08,
                    shadowRadius: 4,
                    elevation: 2,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.segmentText,
                    { color: active ? theme.text : theme.textMuted },
                  ]}
                >
                  {key === "transcript"
                    ? `Transcript (${rows.length})`
                    : "Summary"}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      {/* Voiceprint Suggestions Banner */}
      {suggestions.length > 0 && (
        <View
          style={[
            styles.suggestionsWrap,
            {
              backgroundColor: theme.warningSoft,
              borderBottomColor: theme.border,
            },
          ]}
        >
          {suggestions.map((sug) => (
            <View key={sug.speaker} style={styles.suggestionRow}>
              <Text style={[styles.suggestionText, { color: theme.text }]}>
                {sug.speaker} →{" "}
                <Text style={{ fontWeight: "700" }}>{sug.candidateName}</Text> (
                {Math.round(sug.score * 100)}%)
              </Text>
              <Pressable
                onPress={() =>
                  void handleRenameSpeaker(sug.speaker, sug.candidateName)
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

      {/* Body: Transcript or Summary */}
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
              estimatedItemSize={108}
              contentContainerStyle={styles.listContent}
            />
          )
        ) : (
          <ScrollView contentContainerStyle={styles.summaryScroll}>
            {meeting.summary_markdown ? (
              <View
                style={[
                  styles.summaryCard,
                  {
                    backgroundColor: theme.surface,
                    borderColor: theme.border,
                  },
                ]}
              >
                <SimpleMarkdown markdown={meeting.summary_markdown} />
                {meeting.summary_model && (
                  <Text style={[styles.summaryMeta, { color: theme.textMuted }]}>
                    Generated with {meeting.summary_model}
                  </Text>
                )}
              </View>
            ) : (
              <View style={styles.emptySummary}>
                <Ionicons
                  name="sparkles-outline"
                  size={36}
                  color={theme.primary}
                />
                <Text style={[styles.emptyTitle, { color: theme.text }]}>
                  No summary yet
                </Text>
                <Text style={[styles.emptySub, { color: theme.textMuted }]}>
                  Generate structured meeting notes, key decisions, and action
                  items from this transcript.
                </Text>
                <Pressable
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
                </Pressable>
              </View>
            )}
          </ScrollView>
        )}
      </View>

      {/* Audio Playback Bar */}
      {audioUri && (
        <View
          style={[
            styles.playerBar,
            {
              backgroundColor: theme.surface,
              borderTopColor: theme.border,
            },
          ]}
        >
          <Pressable
            onPress={() =>
              void handleSeekTo(Math.max(0, (playerStatus.currentTime || 0) - 10))
            }
            hitSlop={8}
          >
            <Ionicons name="play-back" size={20} color={theme.textSecondary} />
          </Pressable>

          <Pressable
            onPress={handleTogglePlay}
            style={[styles.playBtn, { backgroundColor: theme.primary }]}
          >
            <Ionicons
              name={playerStatus.playing ? "pause" : "play"}
              size={20}
              color={theme.primaryText}
            />
          </Pressable>

          <Pressable
            onPress={() =>
              void handleSeekTo(
                Math.min(durationSec, (playerStatus.currentTime || 0) + 10)
              )
            }
            hitSlop={8}
          >
            <Ionicons
              name="play-forward"
              size={20}
              color={theme.textSecondary}
            />
          </Pressable>

          <View style={styles.progressWrap}>
            <View
              style={[
                styles.progressTrack,
                { backgroundColor: theme.surfaceMuted },
              ]}
            >
              <View
                style={[
                  styles.progressFill,
                  {
                    width: `${Math.round(progressRatio * 100)}%`,
                    backgroundColor: theme.primary,
                  },
                ]}
              />
            </View>
            <View style={styles.timeRow}>
              <Text style={[styles.timeText, { color: theme.textMuted }]}>
                {formatClockDuration(playerStatus.currentTime)}
              </Text>
              <Text style={[styles.timeText, { color: theme.textMuted }]}>
                {formatClockDuration(durationSec)}
              </Text>
            </View>
          </View>
        </View>
      )}

      <SpeakerRenameModal
        visible={renameTarget !== null}
        currentSpeaker={renameTarget}
        knownSpeakers={knownSpeakers}
        onClose={() => setRenameTarget(null)}
        onConfirm={(from, to) => void handleRenameSpeaker(from, to)}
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
    paddingHorizontal: 14,
    paddingTop: 8,
    paddingBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 10,
  },
  navRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  backBtn: {
    padding: 4,
  },
  title: {
    fontSize: 17,
    fontWeight: "700",
  },
  titleInput: {
    flex: 1,
    fontSize: 17,
    fontWeight: "700",
    paddingVertical: 2,
  },
  actionRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  toolBtn: {
    flex: 1,
    height: 36,
    borderRadius: 10,
    borderWidth: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  toolBtnText: {
    fontSize: 13,
    fontWeight: "600",
  },
  toolIconBtn: {
    width: 36,
    height: 36,
    borderRadius: 10,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  segmentWrap: {
    flexDirection: "row",
    padding: 3,
    borderRadius: 11,
    gap: 4,
  },
  segmentBtn: {
    flex: 1,
    paddingVertical: 7,
    borderRadius: 9,
    alignItems: "center",
  },
  segmentText: {
    fontSize: 13,
    fontWeight: "600",
  },
  suggestionsWrap: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 6,
  },
  suggestionRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  suggestionText: {
    fontSize: 13,
  },
  confirmBtn: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 8,
  },
  confirmBtnText: {
    fontSize: 12,
    fontWeight: "600",
  },
  listContent: {
    padding: 14,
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
    fontSize: 15,
    lineHeight: 22,
  },
  summaryScroll: {
    padding: 14,
  },
  summaryCard: {
    padding: 16,
    borderRadius: 16,
    borderWidth: 1,
  },
  summaryMeta: {
    fontSize: 12,
    marginTop: 14,
  },
  emptySummary: {
    alignItems: "center",
    paddingVertical: 48,
    paddingHorizontal: 24,
    gap: 10,
  },
  emptyTitle: {
    fontSize: 18,
    fontWeight: "700",
  },
  emptySub: {
    fontSize: 14,
    lineHeight: 20,
    textAlign: "center",
  },
  generateBtn: {
    marginTop: 8,
    paddingHorizontal: 20,
    paddingVertical: 12,
    borderRadius: 12,
  },
  generateBtnText: {
    fontSize: 14.5,
    fontWeight: "700",
  },
  playerBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  playBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: "center",
    justifyContent: "center",
  },
  progressWrap: {
    flex: 1,
    gap: 5,
  },
  progressTrack: {
    height: 5,
    borderRadius: 3,
    overflow: "hidden",
  },
  progressFill: {
    height: "100%",
    borderRadius: 3,
  },
  timeRow: {
    flexDirection: "row",
    justifyContent: "space-between",
  },
  timeText: {
    fontSize: 11.5,
    fontVariant: ["tabular-nums"],
  },
});
