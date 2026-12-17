"use client";

import {
  AlertTriangle,
  Copy,
  FileText,
  NotebookPen,
  PanelRight,
  Pencil,
  X,
} from "lucide-react";
import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";

import { AudioDeviceWarning } from "@/components/AudioDeviceWarning";
import { CaptionTranslationToggle } from "@/components/CaptionTranslationToggle";
import { MeetingBrief } from "@/components/MeetingBrief";
import { RecordingStatusPopover } from "@/components/RecordingStatusPopover";
import { SplitPaneView } from "@/components/SplitPaneView";
import { Button } from "@/components/ui/button";
import { useCalendar } from "@/contexts/CalendarContext";
import { useConfig } from "@/contexts/ConfigContext";
import { useRecordingState } from "@/contexts/RecordingStateContext";
import { useTranscripts } from "@/contexts/TranscriptContext";
import { useAudioDeviceCheck } from "@/hooks/useAudioDeviceCheck";
import { useSystemSilenceSeconds } from "@/hooks/useAudioLevels";
import { briefSectionTitle, useMeetingBrief } from "@/hooks/useMeetingBrief";
import { useMeetingReview } from "@/hooks/useMeetingReview";
import { useSwitchAudioDevices } from "@/hooks/useSwitchAudioDevices";
import { CHROME_APP_SELECTION } from "@/lib/audio-devices";
import { byChannel } from "@/lib/live-transcript";
import { calendarTimeLeft } from "@/lib/recording-context";
import { voiceService } from "@/services/voiceService";
import { CHROME_APP_DEVICE } from "@/types/voice";

import { LiveTranscriptView } from "./LiveTranscriptView";

const LIVE_SPLIT_STORAGE_KEY =
  "peacockery-meetily.liveRecording.transcriptPaneRatio";

type LiveTab = "transcript" | "prep";

/** Isolated alert so 10 Hz audio-level ticks never re-render TranscriptPanel or LiveTranscriptView. */
function SystemSilenceAlert({ active }: { active: boolean }) {
  const silentSeconds = useSystemSilenceSeconds(active);
  const { activeSystemName, isRecording } = useRecordingState();
  const { selectedDevices } = useConfig();
  const { switchAudioDevices, switching } = useSwitchAudioDevices();

  if (silentSeconds <= 0) {
    return null;
  }

  const onChrome = isRecording
    ? activeSystemName === CHROME_APP_DEVICE
    : selectedDevices.systemDevice === CHROME_APP_SELECTION;

  const switchToChrome = async () => {
    const devices = await voiceService.getAudioDevices().catch(() => []);
    await switchAudioDevices(
      { ...selectedDevices, systemDevice: CHROME_APP_SELECTION },
      devices
    );
  };

  return (
    <div
      role="alert"
      className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-warning/30 bg-warning/10 px-4 py-2 text-sm text-warning"
    >
      <div className="flex min-w-0 items-start gap-2">
        <AlertTriangle className="mt-0.5 size-4 shrink-0" />
        <span>
          No call/system audio detected for {silentSeconds} s. Switch the source
          in the audio strip below or{" "}
          <Link
            href="/settings?tab=recording"
            className="font-medium underline"
          >
            Settings
          </Link>
          .
        </span>
      </div>
      {!onChrome && (
        <Button
          type="button"
          variant="outline"
          size="xs"
          disabled={switching}
          onClick={() => void switchToChrome()}
        >
          Switch to Chrome audio
        </Button>
      )}
    </div>
  );
}

/** Live recording workspace: fixed status bar, resizable Transcript | Prep split view, clean scroll roots. */
export function TranscriptPanel() {
  const {
    lines,
    interims,
    liveStatus,
    transcriptContainerRef,
    copyTranscript,
  } = useTranscripts();

  const { meetingId, isRecording, isPaused, isStopping } = useRecordingState();
  const { voiceSettings } = useConfig();
  const { now, snapshot } = useCalendar();
  const { review, refresh } = useMeetingReview(meetingId);

  const briefKey = review.brief_key ?? null;
  const brief = useMeetingBrief(briefKey, { showAttempts: true });

  const [prepOpen, setPrepOpen] = useState(false);
  const [prepEditing, setPrepEditing] = useState(false);
  const [activeTab, setActiveTab] = useState<LiveTab>("transcript");
  const userToggledRef = useRef(false);
  const lastMeetingIdRef = useRef<string | null>(null);

  if (lastMeetingIdRef.current !== meetingId) {
    lastMeetingIdRef.current = meetingId;
    userToggledRef.current = false;
  }

  useEffect(() => {
    setPrepOpen(false);
    setPrepEditing(false);
    setActiveTab("transcript");
  }, [meetingId]);

  useEffect(() => {
    if (!briefKey) {
      setPrepOpen(false);

      return;
    }

    if (brief.loaded && brief.hasContent && !userToggledRef.current) {
      setPrepOpen(true);
    }
  }, [briefKey, brief.loaded, brief.hasContent]);

  useEffect(() => {
    if (!briefKey) {
      return;
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key === "\\") {
        event.preventDefault();
        userToggledRef.current = true;
        setPrepOpen((prev) => !prev);
      }
    };

    window.addEventListener("keydown", onKeyDown);

    return () => window.removeEventListener("keydown", onKeyDown);
  }, [briefKey]);

  const { check, isChecking, hasMicrophone, hasSystemAudio } =
    useAudioDeviceCheck();

  const interimLines = useMemo(() => byChannel(interims), [interims]);

  const calendarEvent =
    review.calendar_event ??
    (briefKey
      ? snapshot?.events.find((e) => `event:${e.id}` === briefKey)
      : undefined);

  const timeLeft =
    calendarEvent && now > 0 ? calendarTimeLeft(calendarEvent.end, now) : null;

  const prepHeading = briefKey ? briefSectionTitle(briefKey) : "Prep";

  const togglePrep = () => {
    userToggledRef.current = true;
    setPrepOpen((prev) => !prev);
  };

  const transcriptPane = (
    <div
      ref={transcriptContainerRef}
      className="min-h-0 flex-1 overflow-y-auto bg-background"
    >
      {!isRecording && !isChecking && (
        <div className="flex justify-center px-6 pt-4">
          <AudioDeviceWarning
            hasMicrophone={hasMicrophone}
            hasSystemAudio={hasSystemAudio}
            onRecheck={check}
            isRechecking={isChecking}
          />
        </div>
      )}
      <div className="mx-auto w-full max-w-[68ch] px-6 py-4 pb-24">
        <LiveTranscriptView
          meetingId={meetingId}
          meetingTitle={calendarEvent?.title ?? null}
          prepNotes={brief.body || brief.saved?.notes || null}
          review={review}
          refreshReview={refresh}
          lines={lines}
          interims={interimLines}
          isRecording={isRecording}
          isPaused={isPaused}
          isStopping={isStopping}
          liveEnabled={voiceSettings?.live_enabled ?? true}
        />
      </div>
    </div>
  );

  const prepPane = briefKey ? (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-muted/20">
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border/60 px-4">
        <h2 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          {prepHeading}
        </h2>
        <div className="flex items-center gap-1">
          {brief.loaded && brief.hasContent && !prepEditing && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => setPrepEditing(true)}
            >
              <Pencil className="size-3" />
              Edit
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className="hidden md:inline-flex"
            aria-label="Hide prep"
            title="Hide prep (Ctrl+\)"
            onClick={() => {
              userToggledRef.current = true;
              setPrepOpen(false);
            }}
          >
            <X className="size-3.5" />
          </Button>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
        <MeetingBrief
          key={briefKey}
          itemKey={briefKey}
          brief={brief}
          variant="pane"
          showHeader={false}
          showAttempts
          editing={prepEditing}
          onEditingChange={setPrepEditing}
        />
      </div>
    </div>
  ) : null;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
      <div className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border bg-background px-4">
        <div className="min-w-0 flex-1">
          <RecordingStatusPopover liveStatus={liveStatus} timeLeft={timeLeft} />
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <CaptionTranslationToggle />
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={lines.length === 0}
            onClick={copyTranscript}
            title="Copy transcript"
          >
            <Copy />
            <span className="hidden sm:inline">Copy</span>
          </Button>
          {briefKey && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-pressed={prepOpen}
              className="hidden md:inline-flex"
              title="Toggle prep panel (Ctrl+\)"
              onClick={togglePrep}
            >
              <PanelRight />
              <span>Prep</span>
              {brief.hasContent && !prepOpen && (
                <span
                  aria-hidden="true"
                  className="size-1.5 rounded-full bg-info"
                />
              )}
            </Button>
          )}
        </div>
      </div>

      <SystemSilenceAlert active={isRecording && !isPaused} />

      <SplitPaneView
        left={transcriptPane}
        right={prepPane}
        leftTab={{ icon: FileText, label: "Transcript", value: "transcript" }}
        rightTab={{
          icon: NotebookPen,
          indicator: brief.hasContent,
          label: "Prep",
          value: "prep",
        }}
        activeTab={activeTab}
        onTabChange={setActiveTab}
        rightOpen={Boolean(briefKey) && prepOpen}
        showMobileTabs={Boolean(briefKey)}
        storageKey={LIVE_SPLIT_STORAGE_KEY}
        defaultRatio={0.58}
        minRatio={0.35}
        maxRatio={0.72}
        resizeLabel="Resize transcript and prep"
      />
    </div>
  );
}
