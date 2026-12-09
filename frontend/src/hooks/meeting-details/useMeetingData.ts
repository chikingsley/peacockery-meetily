import { useState, useCallback, useRef, useEffect } from "react";
import { toast } from "sonner";

import type { BlockNoteSummaryViewRef } from "@/components/AISummary/BlockNoteSummaryView";
import { useMeetings } from "@/contexts/MeetingContext";
import { hasVisibleSummaryContent } from "@/lib/summary-content";
import { voiceService } from "@/services/voiceService";
import type { MeetingSummary } from "@/types";
import type { MeetingMetadata } from "@/types/voice";

interface UseMeetingDataProps {
  meeting: MeetingMetadata;
  summaryData: MeetingSummary | null;
}

export function useMeetingData({ meeting, summaryData }: UseMeetingDataProps) {
  const [meetingTitle, setMeetingTitle] = useState(meeting.title);

  const [aiSummary, setAiSummary] = useState<MeetingSummary | null>(
    summaryData
  );

  const [isSaving, setIsSaving] = useState(false);
  const [isSummaryDirty, setIsSummaryDirty] = useState(false);

  // Ref for BlockNoteSummaryView
  const blockNoteSummaryRef = useRef<BlockNoteSummaryViewRef>(null);

  // Sidebar context
  const {
    setCurrentMeeting,
    setMeetings,
    meetings: sidebarMeetings,
  } = useMeetings();

  // Sync aiSummary state when summaryData prop changes (fixes display of fetched summaries)
  useEffect(() => {
    setAiSummary(summaryData);
  }, [summaryData]); // Only trigger when parent prop changes, not when aiSummary changes

  useEffect(() => {
    setMeetingTitle(meeting.title);
  }, [meeting.title]);

  const handleSaveSummary = useCallback(
    async (summary: MeetingSummary) => {
      if (!hasVisibleSummaryContent(summary)) {
        throw new Error("Summary contains no visible content to save.");
      }

      await voiceService.saveMeetingSummary(meeting.id, summary);
    },
    [meeting.id]
  );

  const saveAllChanges = useCallback(async () => {
    setIsSaving(true);

    try {
      // Save BlockNote editor changes if dirty
      if (blockNoteSummaryRef.current?.isDirty) {
        await blockNoteSummaryRef.current.saveSummary();
      } else if (aiSummary) {
        await handleSaveSummary(aiSummary);
      }

      toast.success("Changes saved successfully");
    } catch (error) {
      console.error("Failed to save changes:", error);
      toast.error("Failed to save changes", { description: String(error) });
    } finally {
      setIsSaving(false);
    }
  }, [aiSummary, handleSaveSummary]);

  // Update meeting title from external source (e.g., AI summary)
  const updateMeetingTitle = useCallback(
    (newTitle: string) => {
      setMeetingTitle(newTitle);

      const updatedMeetings = sidebarMeetings.map((m) =>
        m.id === meeting.id ? { ...m, title: newTitle } : m
      );

      setMeetings(updatedMeetings);
      setCurrentMeeting({ id: meeting.id, title: newTitle });
    },
    [meeting.id, sidebarMeetings, setMeetings, setCurrentMeeting]
  );

  return {
    // State
    meetingTitle,
    aiSummary,
    isSaving,
    isSummaryDirty,
    blockNoteSummaryRef,

    // Setters
    setMeetingTitle,
    setAiSummary,
    setIsSummaryDirty,

    // Handlers
    handleSaveSummary,
    saveAllChanges,
    updateMeetingTitle,
  };
}
