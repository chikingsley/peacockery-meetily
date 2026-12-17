"use client";

import { useCallback, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import { useWorkspaceSettings } from "@/components/Publication";
import { Textarea } from "@/components/ui/textarea";
import { useCalendar } from "@/contexts/CalendarContext";
import { useConfig } from "@/contexts/ConfigContext";
import type { FinalTranscriptView } from "@/hooks/meeting-details/useFinalTranscript";
import { useMeetingBrief } from "@/hooks/useMeetingBrief";
import { useMeetingReview } from "@/hooks/useMeetingReview";
import {
  buildVoiceAccountKey,
  useSpeakerDirectory,
} from "@/hooks/useSpeakerDirectory";
import { formatCallOutcome } from "@/lib/recording-context";
import {
  buildSpeakerSuggestions,
  calendarEventsForMeeting,
} from "@/lib/speaker-suggestions";
import { activeTranscriptId, speakersOf } from "@/lib/transcript-format";
import {
  liveTranscriptLabel,
  modelLabel,
  retryModel,
} from "@/lib/voice-models";
import { errorMessage } from "@/services/voiceService";
import type {
  MeetingMetadata,
  Transcript,
  TranscriptSource,
} from "@/types/voice";

import { FinalTranscriptBanner } from "./FinalTranscriptBanner";
import { MeetingAudioPlayer } from "./MeetingAudioPlayer";
import { MeetingTranscriptView } from "./MeetingTranscriptView";
import { SpeakerRenameDialog } from "./SpeakerRenameDialog";
import { TranscriptButtonGroup } from "./TranscriptButtonGroup";

interface TranscriptPanelProps {
  meeting: MeetingMetadata;
  transcripts: Transcript[];
  source: TranscriptSource | null;
  finalTranscript: FinalTranscriptView & { isRunning: boolean };
  customPrompt: string;
  onPromptChange: (value: string) => void;
  onToggleSource: () => void;
  onCopyTranscript: () => void;
  onOpenMeetingFolder: () => void;
  onStartFinalTranscript: (model: string | null) => void;
  onRenameSpeaker: (from: string, to: string) => Promise<void>;
  hasMore: boolean;
  isLoadingMore: boolean;
  totalCount: number;
  onLoadMore: () => void;
}

interface AudioPathState {
  audioSaving: boolean;
  audioPath: string | null;
}

function resolveAudioPath(meeting: MeetingMetadata): AudioPathState {
  const audioSaving = meeting.status !== "recording" && meeting.audio_saving;

  const audioPath =
    meeting.status === "recording" || audioSaving ? null : meeting.audio_path;

  return { audioPath, audioSaving };
}

function resolvePrepNotes(brief: {
  body: string;
  saved: { notes: string } | null;
}): string | null {
  return brief.body || brief.saved?.notes || null;
}

export function TranscriptPanel({
  meeting,
  transcripts,
  source,
  finalTranscript,
  customPrompt,
  onPromptChange,
  onToggleSource,
  onCopyTranscript,
  onOpenMeetingFolder,
  onStartFinalTranscript,
  onRenameSpeaker,
  hasMore,
  isLoadingMore,
  totalCount,
  onLoadMore,
}: TranscriptPanelProps) {
  const { voiceSettings, voiceModels, keyStatus } = useConfig();
  const { account, snapshot } = useCalendar();
  const { settings: workspaceSettings } = useWorkspaceSettings();
  const { review } = useMeetingReview(meeting.id);
  const audioRef = useRef<HTMLAudioElement>(null);
  const [playhead, setPlayhead] = useState<number | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);

  const effectiveBriefKey =
    meeting.recording_context?.brief_key ?? review.brief_key ?? null;

  const brief = useMeetingBrief(renaming ? effectiveBriefKey : null, {
    showAttempts: false,
  });

  const {
    directoryContacts,
    loading: loadingDirectory,
    searchContacts,
    searchingContacts,
    voiceprintSpeakers,
  } = useSpeakerDirectory(renaming !== null, {
    accountKey: account,
    namespaceKey: voiceSettings?.voiceprint_namespace ?? null,
    voiceAccountKey: buildVoiceAccountKey(voiceSettings?.base_url, keyStatus),
    workspaceScope: workspaceSettings?.workspace_scope ?? null,
  });

  const finalModelLabel = modelLabel(
    voiceModels?.final,
    finalTranscript.model ?? meeting.final_model
  );

  const activeId = useMemo(
    () => activeTranscriptId(transcripts, playhead),
    [transcripts, playhead]
  );

  const { audioSaving, audioPath } = resolveAudioPath(meeting);

  const liveLabel = meeting.has_final
    ? "Live transcript"
    : liveTranscriptLabel(
        meeting,
        voiceModels ? [...voiceModels.live, ...voiceModels.final] : undefined
      );

  const prepNotes = resolvePrepNotes(brief);

  const speakerSuggestions = useMemo(() => {
    const calendarEvents = calendarEventsForMeeting({
      briefKey: effectiveBriefKey,
      calendarEvent:
        meeting.recording_context?.calendar_event ?? review.calendar_event,
      contactName: review.contact_name,
      snapshotEvents: snapshot?.events,
      timestampMs: meeting.created_at ? Date.parse(meeting.created_at) : null,
    });

    return buildSpeakerSuggestions({
      calendarEvents,
      contactName: review.contact_name,
      currentSpeaker: renaming,
      directoryContacts,
      existingSpeakers: speakersOf(transcripts),
      meLabel: voiceSettings?.me_label,
      meetingTitle: meeting.title,
      prepNotes,
      selfEmail: snapshot?.account,
      themLabel: voiceSettings?.them_label,
      voiceprintSpeakers,
      voiceprintSuggestions: review.voiceprint_suggestions,
    });
  }, [
    effectiveBriefKey,
    meeting.recording_context?.calendar_event,
    meeting.created_at,
    meeting.title,
    prepNotes,
    review.calendar_event,
    review.contact_name,
    review.voiceprint_suggestions,
    snapshot?.account,
    snapshot?.events,
    renaming,
    directoryContacts,
    transcripts,
    voiceprintSpeakers,
    voiceSettings?.me_label,
    voiceSettings?.them_label,
  ]);

  const seek = useCallback((seconds: number) => {
    const audio = audioRef.current;

    if (!audio) {
      return;
    }

    audio.currentTime = seconds;
    setPlayhead(seconds);
    audio
      .play()
      .catch((error) =>
        toast.error("Playback failed", { description: String(error) })
      );
  }, []);

  const rename = useCallback(
    async (from: string, to: string) => {
      try {
        await onRenameSpeaker(from, to);
        toast.success(`Renamed "${from}" to "${to}"`);
      } catch (error) {
        toast.error("Failed to rename speaker", {
          description: errorMessage(error),
        });
        throw error;
      }
    },
    [onRenameSpeaker]
  );

  return (
    <div className="@container relative flex h-full w-full min-w-0 flex-col bg-background">
      <div className="space-y-3 border-b border-border p-4">
        <TranscriptButtonGroup
          transcriptCount={totalCount}
          source={source}
          hasFinal={meeting.has_final}
          hasLive={meeting.has_live}
          finalModelLabel={modelLabel(voiceModels?.final, meeting.final_model)}
          liveLabel={liveLabel}
          isFinalRunning={finalTranscript.isRunning}
          onToggleSource={onToggleSource}
          onCopyTranscript={onCopyTranscript}
          onOpenMeetingFolder={onOpenMeetingFolder}
          onStartFinalTranscript={onStartFinalTranscript}
        />
        {review.manual_outcome && (
          <p className="text-sm">
            {formatCallOutcome(review.manual_outcome)} · Edited
          </p>
        )}
        {!review.manual_outcome &&
          review.outcomes.map((item, index) => (
            <p
              className="text-sm"
              key={`${item.seconds}-${index}`}
              title={item.quote}
            >
              {formatCallOutcome(item.kind)} · {Math.floor(item.seconds / 60)}m{" "}
              {Math.floor(item.seconds % 60)}s
            </p>
          ))}
        <FinalTranscriptBanner
          view={finalTranscript}
          modelLabel={finalModelLabel}
          hasFinal={meeting.has_final}
          onRetry={() =>
            onStartFinalTranscript(
              retryModel(finalTranscript.model, voiceModels?.final)
            )
          }
        />
        {audioSaving && (
          <p className="text-center text-xs text-muted-foreground">
            Saving audio…
          </p>
        )}
        {audioPath && (
          <MeetingAudioPlayer
            key={audioPath}
            ref={audioRef}
            audioPath={audioPath}
            onTimeUpdate={setPlayhead}
          />
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-hidden">
        <MeetingTranscriptView
          transcripts={transcripts}
          hasMore={hasMore}
          isLoadingMore={isLoadingMore}
          totalCount={totalCount}
          onLoadMore={onLoadMore}
          onSpeakerClick={setRenaming}
          onSeek={audioPath ? seek : undefined}
          activeId={activeId}
        />
      </div>

      {transcripts.length > 0 && (
        <div className="border-t border-border p-3">
          <Textarea
            placeholder="Add context for the summary: people involved, meeting purpose, objective..."
            className="min-h-[80px] resize-y"
            value={customPrompt}
            onChange={(e) => onPromptChange(e.target.value)}
          />
        </div>
      )}

      <SpeakerRenameDialog
        speaker={renaming}
        themLabel={voiceSettings?.them_label}
        suggestions={speakerSuggestions}
        loadingDirectory={loadingDirectory || searchingContacts}
        onQueryChange={searchContacts}
        onClose={() => setRenaming(null)}
        onRename={rename}
      />
    </div>
  );
}
