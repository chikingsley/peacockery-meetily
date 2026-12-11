"use client";

import { usePathname } from "next/navigation";
import type { ReactNode } from "react";

import { ActiveRecordingBanner } from "@/components/ActiveRecordingBanner";
import { PublicationProgress } from "@/components/Publication";
import { Separator } from "@/components/ui/separator";
import { SidebarInset, SidebarTrigger } from "@/components/ui/sidebar";
import { useMeetings } from "@/contexts/MeetingContext";
import { useRecordingState } from "@/contexts/RecordingStateContext";
import { useDesktopRuntime } from "@/hooks/useDesktopRuntime";

import { MeetingTitle } from "./MeetingTitle";

function workspaceTitle(path: string, recording: boolean) {
  switch (path) {
    case "/calls": {
      return "Calls";
    }

    case "/settings": {
      return "Settings";
    }

    default: {
      return recording ? "Recording workspace" : "New meeting";
    }
  }
}

export default function MainContent({ children }: { children: ReactNode }) {
  const { currentMeeting, meetings } = useMeetings();
  const path = usePathname();
  const desktop = useDesktopRuntime();

  const {
    isRecording,
    isStartingRecording,
    isStopping,
    meetingId: recordingMeetingId,
  } = useRecordingState();

  const showActiveBanner =
    (isRecording || isStartingRecording || isStopping) && path !== "/";

  const recordingOnHome =
    path === "/" && isRecording && !isStopping && Boolean(recordingMeetingId);

  const activeRecordingTitle =
    path === "/" && recordingMeetingId
      ? (meetings.find((m) => m.id === recordingMeetingId)?.title ?? null)
      : null;

  const publicationMeetingId =
    path === "/meeting-details"
      ? (currentMeeting?.id ?? null)
      : recordingOnHome
        ? recordingMeetingId
        : null;

  return (
    <SidebarInset className="h-svh overflow-hidden">
      <header className="flex h-14 shrink-0 items-center gap-3 border-b px-4">
        <SidebarTrigger />
        <Separator orientation="vertical" className="h-4" />
        {path === "/meeting-details" ? (
          <MeetingTitle />
        ) : (
          <span className="truncate text-sm font-medium">
            {activeRecordingTitle ?? workspaceTitle(path, isRecording)}
          </span>
        )}
        {publicationMeetingId && (
          <PublicationProgress
            key={publicationMeetingId}
            meetingId={publicationMeetingId}
            recording={recordingOnHome}
          />
        )}
      </header>
      {showActiveBanner && <ActiveRecordingBanner />}
      {!desktop && (
        <p className="border-b px-4 py-2 text-xs text-muted-foreground">
          Browser preview · Open Peacockery Meetily on your PC to record and
          access saved meetings and settings.
        </p>
      )}
      <div className="min-h-0 flex-1 overflow-hidden">{children}</div>
    </SidebarInset>
  );
}
