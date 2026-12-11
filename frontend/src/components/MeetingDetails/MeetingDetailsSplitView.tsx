"use client";

import { FileText, Sparkles } from "lucide-react";
import type { ReactNode } from "react";

import { SplitPaneView } from "@/components/SplitPaneView";

const STORAGE_KEY = "peacockery-meetily.meetingDetails.transcriptPaneRatio";
const DEFAULT_RATIO = 0.5;
const MIN_RATIO = 0.3;
const MAX_RATIO = 0.5;

export type MeetingDetailsTab = "transcript" | "summary";

interface MeetingDetailsSplitViewProps {
  transcript: ReactNode;
  summary: ReactNode;
  activeTab: MeetingDetailsTab;
  onTabChange: (tab: MeetingDetailsTab) => void;
}

export function MeetingDetailsSplitView({
  transcript,
  summary,
  activeTab,
  onTabChange,
}: MeetingDetailsSplitViewProps) {
  return (
    <SplitPaneView
      left={transcript}
      right={summary}
      leftTab={{ icon: FileText, label: "Transcript", value: "transcript" }}
      rightTab={{ icon: Sparkles, label: "Summary", value: "summary" }}
      activeTab={activeTab}
      onTabChange={onTabChange}
      storageKey={STORAGE_KEY}
      defaultRatio={DEFAULT_RATIO}
      minRatio={MIN_RATIO}
      maxRatio={MAX_RATIO}
      resizeLabel="Resize transcript and summary"
    />
  );
}
