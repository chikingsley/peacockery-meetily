import { memo, useMemo, useState } from "react";
import { toast } from "sonner";

import { EnglishCaption } from "@/components/EnglishCaption";
import { SpeakerRenameDialog } from "@/components/MeetingDetails/SpeakerRenameDialog";
import { useWorkspaceSettings } from "@/components/Publication";
import { SpeakerChip } from "@/components/SpeakerChip";
import { useCalendar } from "@/contexts/CalendarContext";
import { useConfig } from "@/contexts/ConfigContext";
import {
  buildVoiceAccountKey,
  useSpeakerDirectory,
} from "@/hooks/useSpeakerDirectory";
import {
  buildSpeakerSuggestions,
  calendarEventsForMeeting,
} from "@/lib/speaker-suggestions";
import { formatRecordingTime } from "@/lib/transcript-format";
import { errorMessage, voiceService } from "@/services/voiceService";
import type { LiveLine, TranscriptInterim } from "@/types/voice";

type MeetingReviewData = Awaited<ReturnType<typeof voiceService.meetingReview>>;

interface LiveTranscriptViewProps {
  meetingId: string | null;
  meetingTitle?: string | null;
  prepNotes?: string | null;
  review: MeetingReviewData;
  refreshReview: () => Promise<void>;
  lines: LiveLine[];
  interims: TranscriptInterim[];
  isRecording: boolean;
  isPaused: boolean;
  isStopping: boolean;
  liveEnabled: boolean;
}

const Line = memo(
  ({
    line,
    speaker,
    rename,
  }: {
    line: LiveLine;
    speaker: string | null;
    rename: (name: string) => void;
  }) => (
    <div className="mb-3 flex items-start gap-2 motion-safe:animate-in motion-safe:duration-150 motion-safe:fade-in motion-safe:slide-in-from-bottom-1">
      <span className="mt-1 min-w-[50px] shrink-0 text-xs text-muted-foreground tabular-nums">
        {formatRecordingTime(line.audio_start_time)}
      </span>
      <div className="flex-1">
        {speaker && (
          <span className="mr-2">
            <SpeakerChip
              speaker={speaker}
              onClick={() => rename(speaker)}
              title="Rename this speaker"
            />
          </span>
        )}
        <span className="text-base leading-relaxed text-foreground">
          {line.text}
        </span>
        <EnglishCaption text={line.text} live />
      </div>
    </div>
  )
);

/** Finalized live lines plus one italic preview line per channel. The parent scrolls. */
export const LiveTranscriptView = memo(
  ({
    meetingId,
    meetingTitle,
    prepNotes,
    review,
    refreshReview,
    lines,
    interims,
    isRecording,
    isPaused,
    isStopping,
    liveEnabled,
  }: LiveTranscriptViewProps) => {
    const { account, now, snapshot } = useCalendar();
    const { voiceSettings, keyStatus } = useConfig();
    const { settings: workspaceSettings } = useWorkspaceSettings();

    const [renaming, setRenaming] = useState<string | null>(null);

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

    const empty = lines.length === 0 && interims.length === 0;

    const calendarEvents = useMemo(
      () =>
        calendarEventsForMeeting({
          briefKey: review.brief_key,
          calendarEvent: review.calendar_event,
          contactName: review.contact_name,
          snapshotEvents: snapshot?.events,
          timestampMs: now > 0 ? now : null,
        }),
      [
        review.brief_key,
        review.calendar_event,
        review.contact_name,
        snapshot?.events,
        now,
      ]
    );

    const existingSpeakers = useMemo(() => {
      const names = lines
        .map((line) =>
          line.speaker ? (review.names[line.speaker] ?? line.speaker) : null
        )
        .filter((s): s is string => !!s);

      return [...names, ...Object.values(review.names)];
    }, [lines, review.names]);

    const speakerSuggestions = useMemo(
      () =>
        buildSpeakerSuggestions({
          calendarEvents,
          contactName: review.contact_name,
          currentSpeaker: renaming,
          directoryContacts,
          existingSpeakers,
          meLabel: voiceSettings?.me_label,
          meetingTitle,
          prepNotes,
          selfEmail: snapshot?.account,
          themLabel: voiceSettings?.them_label,
          voiceprintSpeakers,
          voiceprintSuggestions: review.voiceprint_suggestions,
        }),
      [
        calendarEvents,
        directoryContacts,
        meetingTitle,
        prepNotes,
        review.contact_name,
        review.voiceprint_suggestions,
        renaming,
        existingSpeakers,
        snapshot?.account,
        voiceprintSpeakers,
        voiceSettings?.me_label,
        voiceSettings?.them_label,
      ]
    );

    return (
      <div>
        <SpeakerRenameDialog
          speaker={renaming}
          themLabel={voiceSettings?.them_label}
          suggestions={speakerSuggestions}
          loadingDirectory={loadingDirectory || searchingContacts}
          onQueryChange={searchContacts}
          onClose={() => setRenaming(null)}
          onRename={async (from, to) => {
            if (!meetingId) {
              return;
            }

            try {
              await voiceService.renameSpeaker(meetingId, from, to);
              await refreshReview();
              toast.success(`Renamed "${from}" to "${to}"`);
            } catch (error) {
              toast.error("Failed to rename speaker", {
                description: errorMessage(error),
              });
              throw error;
            }
          }}
        />
        {empty ? (
          <div className="mt-10 text-center text-muted-foreground">
            {isRecording ? (
              <>
                <div className="mb-3 flex items-center justify-center">
                  <div
                    className={`size-3 rounded-full ${isPaused ? "bg-warning" : "animate-pulse bg-info"}`}
                  />
                </div>
                <p className="text-sm text-muted-foreground">
                  {isPaused
                    ? "Recording paused"
                    : liveEnabled
                      ? "Listening for speech…"
                      : "Recording (live transcript is off)"}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {isPaused
                    ? "Resume to continue recording"
                    : liveEnabled
                      ? "Live lines appear here as people speak"
                      : "The final transcript runs after you stop"}
                </p>
              </>
            ) : (
              <>
                <p className="text-lg font-semibold">Peacockery Meetily</p>
                <p className="mt-1 text-xs">
                  Start recording to see the live transcript
                </p>
              </>
            )}
          </div>
        ) : (
          <div>
            {lines.map((line) => (
              <Line
                key={`${line.meeting_id}-${line.sequence_id}`}
                line={line}
                speaker={
                  line.speaker
                    ? (review.names[line.speaker] ?? line.speaker)
                    : null
                }
                rename={setRenaming}
              />
            ))}
            {interims.map((interim) => (
              <div
                key={interim.channel}
                className="mb-3 flex items-start gap-2 text-muted-foreground italic"
              >
                <span className="mt-1 min-w-[50px] shrink-0 text-xs text-muted-foreground">
                  [live]
                </span>
                <div className="flex-1">
                  {interim.speaker && (
                    <span className="mr-2">
                      <SpeakerChip
                        speaker={
                          review.names[interim.speaker] ?? interim.speaker
                        }
                      />
                    </span>
                  )}
                  <span className="text-base leading-relaxed">
                    {interim.text}
                  </span>
                </div>
              </div>
            ))}
            {!isStopping &&
              isRecording &&
              !isPaused &&
              interims.length === 0 && (
                <div className="mt-4 flex items-center gap-2 text-muted-foreground">
                  <div className="size-2 animate-pulse rounded-full bg-info" />
                  <span className="text-sm">Listening…</span>
                </div>
              )}
          </div>
        )}
      </div>
    );
  }
);

LiveTranscriptView.displayName = "LiveTranscriptView";

Line.displayName = "LiveTranscriptLine";
