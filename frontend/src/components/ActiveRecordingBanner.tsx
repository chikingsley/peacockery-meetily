"use client";

import { Loader2, Square, Trash2 } from "lucide-react";
import { useState } from "react";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { navigateWorkspace } from "@/components/WorkspaceLink";
import { useMeetings } from "@/contexts/MeetingContext";
import {
  STOPPING_MESSAGE,
  useRecordingState,
} from "@/contexts/RecordingStateContext";
import { useRecordingStop } from "@/contexts/RecordingStopContext";
import { formatElapsedDuration } from "@/lib/recording-state";

/** Compact persistent banner shown on non-home routes while a recording is active or transitioning. */
export function ActiveRecordingBanner() {
  const {
    activeDuration,
    isPaused,
    isRecording,
    isStartingRecording,
    isStopping,
    meetingId: recordingMeetingId,
    recordingDuration,
    statusMessage,
  } = useRecordingState();

  const { stopRecording, discardRecording } = useRecordingStop();
  const { meetings } = useMeetings();
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  const transitioning = isStartingRecording || isStopping;

  const statusLabel = isStartingRecording
    ? (statusMessage ?? "Starting recording…")
    : isStopping
      ? (statusMessage ?? STOPPING_MESSAGE)
      : isPaused
        ? "Paused"
        : "Recording";

  const activeTitle = recordingMeetingId
    ? (meetings.find((m) => m.id === recordingMeetingId)?.title ?? null)
    : null;

  function handleDiscardConfirm() {
    setConfirmDiscard(false);
    void discardRecording();
  }

  return (
    <>
      <div
        role="region"
        aria-label="Active recording"
        className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b bg-muted/40 px-4 py-2 text-sm"
      >
        <div className="flex min-w-0 items-center gap-2">
          {transitioning ? (
            <Loader2 className="size-3.5 shrink-0 animate-spin text-muted-foreground" />
          ) : isPaused ? (
            <span
              aria-hidden="true"
              className="size-2 shrink-0 rounded-full bg-warning"
            />
          ) : (
            <span
              aria-hidden="true"
              className="size-2 shrink-0 animate-pulse rounded-full bg-destructive"
            />
          )}
          <span className="shrink-0 font-medium">{statusLabel}</span>
          {isRecording && (
            <span className="shrink-0 text-muted-foreground tabular-nums">
              {formatElapsedDuration(activeDuration ?? recordingDuration)}
            </span>
          )}
          {activeTitle && (
            <span className="min-w-0 truncate text-muted-foreground">
              · {activeTitle}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => navigateWorkspace("/")}
          >
            Return
          </Button>
          <Button
            type="button"
            variant="default"
            size="sm"
            disabled={transitioning}
            onClick={() => void stopRecording()}
          >
            <Square className="size-3 fill-destructive text-destructive" />
            Stop
          </Button>
          <Button
            type="button"
            variant="destructive-ghost"
            size="sm"
            disabled={transitioning}
            onClick={() => setConfirmDiscard(true)}
          >
            <Trash2 />
            Discard
          </Button>
        </div>
      </div>

      <AlertDialog
        open={confirmDiscard && isRecording}
        onOpenChange={setConfirmDiscard}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Discard this recording?</AlertDialogTitle>
            <AlertDialogDescription>
              This stops recording and permanently deletes the audio and live
              transcript from this PC. Nothing will be saved or published.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep recording</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={handleDiscardConfirm}
            >
              Discard recording
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
