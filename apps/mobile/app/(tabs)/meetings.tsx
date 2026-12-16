import React, { useCallback, useEffect, useState } from "react";
import {
  Alert,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useFocusEffect, useRouter } from "expo-router";
import { SafeAreaView } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import { LegendList } from "@legendapp/list/react-native";
import { formatDurationLabel } from "@peacockery-meetily/shared";

import { SpeakerChip } from "../../src/components/SpeakerChip";
import { deleteMeeting, type MeetingListSummary } from "../../src/db/database";
import { useApp } from "../../src/state/AppContext";
import { useTheme } from "../../src/theme/tokens";

function formatSmartDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;

  const now = new Date();
  const startOfToday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate()
  );
  const startOfDate = new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate()
  );
  const diffDays = Math.round(
    (startOfToday.getTime() - startOfDate.getTime()) / 86_400_000
  );

  const timeStr = date.toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
  });

  if (diffDays === 0) {
    return `Today, ${timeStr}`;
  }
  if (diffDays === 1) {
    return `Yesterday, ${timeStr}`;
  }
  const dateStr = date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });
  return `${dateStr}, ${timeStr}`;
}

export default function MeetingsScreen() {
  const theme = useTheme();
  const router = useRouter();
  const { meetings, settings, refreshMeetings } = useApp();
  const [query, setQuery] = useState("");

  useFocusEffect(
    useCallback(() => {
      void refreshMeetings(query);
    }, [query, refreshMeetings])
  );

  useEffect(() => {
    const timer = setTimeout(() => {
      void refreshMeetings(query);
    }, 180);
    return () => clearTimeout(timer);
  }, [query, refreshMeetings]);

  const confirmDelete = (meeting: MeetingListSummary) => {
    Alert.alert(
      "Delete meeting?",
      `Remove “${meeting.title}” and its transcript permanently?`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Delete",
          style: "destructive",
          onPress: async () => {
            await deleteMeeting(meeting.id);
            await refreshMeetings(query);
          },
        },
      ]
    );
  };

  const renderItem = ({ item }: { item: MeetingListSummary }) => (
    <Pressable
      onPress={() => router.push(`/meeting/${item.id}`)}
      onLongPress={() => confirmDelete(item)}
      style={({ pressed }) => [
        styles.row,
        {
          borderBottomColor: theme.border,
          backgroundColor: pressed ? theme.surfacePressed : theme.bg,
        },
      ]}
    >
      <View style={styles.rowTop}>
        <Text
          style={[styles.rowTitle, { color: theme.text }]}
          numberOfLines={1}
        >
          {item.title}
        </Text>
        <Text style={[styles.durationText, { color: theme.textMuted }]}>
          {formatDurationLabel(item.duration_seconds)}
        </Text>
      </View>

      <View style={styles.metaLine}>
        <Text style={[styles.dateText, { color: theme.textMuted }]}>
          {formatSmartDate(item.created_at)} · {item.line_count}{" "}
          {item.line_count === 1 ? "line" : "lines"}
        </Text>
        {item.has_summary && (
          <Text style={[styles.summaryLabel, { color: theme.accent }]}>
            Summary
          </Text>
        )}
      </View>

      {item.speakers.length > 0 && (
        <View style={styles.speakersRow}>
          {item.speakers.slice(0, 3).map((spk) => (
            <SpeakerChip
              key={spk}
              speaker={spk}
              meLabel={settings.meLabel}
              variant="inline"
              compact
            />
          ))}
          {item.speakers.length > 3 && (
            <Text style={[styles.moreSpeakers, { color: theme.textMuted }]}>
              +{item.speakers.length - 3}
            </Text>
          )}
        </View>
      )}
    </Pressable>
  );

  return (
    <SafeAreaView
      edges={["top"]}
      style={[styles.safe, { backgroundColor: theme.bg }]}
    >
      <View style={[styles.header, { backgroundColor: theme.bg }]}>
        <Text style={[styles.heading, { color: theme.text }]}>Meetings</Text>
        <View
          style={[styles.searchBox, { backgroundColor: theme.surfaceMuted }]}
        >
          <Ionicons name="search" size={16} color={theme.textMuted} />
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder="Search meetings, speakers, transcripts"
            placeholderTextColor={theme.textMuted}
            style={[styles.searchInput, { color: theme.text }]}
            clearButtonMode="while-editing"
          />
          {query.length > 0 && (
            <Pressable onPress={() => setQuery("")} hitSlop={8}>
              <Ionicons
                name="close-circle"
                size={16}
                color={theme.textMuted}
              />
            </Pressable>
          )}
        </View>
      </View>

      {meetings.length === 0 ? (
        <View style={styles.empty}>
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
              name="document-text-outline"
              size={21}
              color={theme.textSecondary}
            />
          </View>
          <Text style={[styles.emptyTitle, { color: theme.text }]}>
            {query ? "No matching meetings" : "No recordings yet"}
          </Text>
          <Text style={[styles.emptySub, { color: theme.textMuted }]}>
            {query
              ? "Try another speaker name or keyword."
              : "Recorded meetings appear here with searchable transcripts, playback, and summaries."}
          </Text>
        </View>
      ) : (
        <LegendList
          data={meetings}
          renderItem={renderItem}
          keyExtractor={(item) => item.id}
          estimatedItemSize={96}
          contentContainerStyle={styles.listContent}
        />
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: {
    flex: 1,
  },
  header: {
    paddingHorizontal: 20,
    paddingTop: 12,
    paddingBottom: 12,
    gap: 12,
  },
  heading: {
    fontSize: 26,
    fontWeight: "700",
    letterSpacing: -0.5,
  },
  searchBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    height: 38,
    borderRadius: 10,
  },
  searchInput: {
    flex: 1,
    fontSize: 14.5,
    paddingVertical: 0,
  },
  listContent: {
    paddingBottom: 24,
  },
  row: {
    paddingHorizontal: 20,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 5,
  },
  rowTop: {
    flexDirection: "row",
    alignItems: "baseline",
    justifyContent: "space-between",
    gap: 12,
  },
  rowTitle: {
    flex: 1,
    fontSize: 16,
    fontWeight: "600",
    letterSpacing: -0.2,
  },
  durationText: {
    fontSize: 13,
    fontWeight: "500",
    fontVariant: ["tabular-nums"],
  },
  metaLine: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  dateText: {
    fontSize: 12.5,
  },
  summaryLabel: {
    fontSize: 12,
    fontWeight: "600",
  },
  speakersRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 12,
    marginTop: 3,
  },
  moreSpeakers: {
    fontSize: 12,
    fontWeight: "500",
  },
  empty: {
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
});
