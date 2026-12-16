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

function formatShortDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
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
        styles.card,
        {
          backgroundColor: theme.surface,
          borderColor: theme.border,
          opacity: pressed ? 0.85 : 1,
        },
      ]}
    >
      <View style={styles.cardTop}>
        <Text
          style={[styles.cardTitle, { color: theme.text }]}
          numberOfLines={1}
        >
          {item.title}
        </Text>
        <View
          style={[
            styles.durationBadge,
            { backgroundColor: theme.surfaceMuted },
          ]}
        >
          <Text style={[styles.durationText, { color: theme.textSecondary }]}>
            {formatDurationLabel(item.duration_seconds)}
          </Text>
        </View>
      </View>

      <View style={styles.metaLine}>
        <Text style={[styles.dateText, { color: theme.textMuted }]}>
          {formatShortDate(item.created_at)} • {item.line_count} lines
        </Text>
        {item.has_summary && (
          <View
            style={[
              styles.summaryBadge,
              { backgroundColor: theme.accentSoft },
            ]}
          >
            <Ionicons name="sparkles" size={11} color={theme.accent} />
            <Text style={[styles.summaryBadgeText, { color: theme.accent }]}>
              Summary
            </Text>
          </View>
        )}
      </View>

      {item.speakers.length > 0 && (
        <View style={styles.speakersRow}>
          {item.speakers.slice(0, 3).map((spk) => (
            <SpeakerChip
              key={spk}
              speaker={spk}
              meLabel={settings.meLabel}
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
      <View
        style={[
          styles.header,
          { backgroundColor: theme.surface, borderBottomColor: theme.border },
        ]}
      >
        <Text style={[styles.heading, { color: theme.text }]}>Meetings</Text>
        <View
          style={[
            styles.searchBox,
            {
              backgroundColor: theme.surfaceMuted,
              borderColor: theme.border,
            },
          ]}
        >
          <Ionicons name="search" size={17} color={theme.textMuted} />
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder="Search titles, speakers, transcripts…"
            placeholderTextColor={theme.textMuted}
            style={[styles.searchInput, { color: theme.text }]}
            clearButtonMode="while-editing"
          />
          {query.length > 0 && (
            <Pressable onPress={() => setQuery("")} hitSlop={8}>
              <Ionicons name="close-circle" size={17} color={theme.textMuted} />
            </Pressable>
          )}
        </View>
      </View>

      {meetings.length === 0 ? (
        <View style={styles.empty}>
          <Ionicons
            name="document-text-outline"
            size={42}
            color={theme.borderStrong}
          />
          <Text style={[styles.emptyTitle, { color: theme.text }]}>
            {query ? "No matching meetings" : "No recordings yet"}
          </Text>
          <Text style={[styles.emptySub, { color: theme.textMuted }]}>
            {query
              ? "Try another speaker name or keyword."
              : "Recorded meetings appear here with searchable transcripts, translations, audio playback, and AI summaries."}
          </Text>
        </View>
      ) : (
        <LegendList
          data={meetings}
          renderItem={renderItem}
          keyExtractor={(item) => item.id}
          estimatedItemSize={116}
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
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 10,
  },
  heading: {
    fontSize: 24,
    fontWeight: "800",
  },
  searchBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    height: 40,
    borderRadius: 12,
    borderWidth: 1,
  },
  searchInput: {
    flex: 1,
    fontSize: 14.5,
  },
  listContent: {
    padding: 14,
  },
  card: {
    padding: 15,
    borderRadius: 16,
    borderWidth: 1,
    marginBottom: 10,
    gap: 8,
  },
  cardTop: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  cardTitle: {
    flex: 1,
    fontSize: 16,
    fontWeight: "700",
  },
  durationBadge: {
    paddingHorizontal: 9,
    paddingVertical: 3,
    borderRadius: 999,
  },
  durationText: {
    fontSize: 12,
    fontWeight: "600",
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
  summaryBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 2.5,
    borderRadius: 999,
  },
  summaryBadgeText: {
    fontSize: 11.5,
    fontWeight: "600",
  },
  speakersRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
  },
  moreSpeakers: {
    fontSize: 12,
    fontWeight: "600",
  },
  empty: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 32,
    gap: 8,
  },
  emptyTitle: {
    fontSize: 17,
    fontWeight: "700",
    marginTop: 6,
  },
  emptySub: {
    fontSize: 14,
    lineHeight: 20,
    textAlign: "center",
  },
});
