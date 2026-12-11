"use client";

import { Loader2, Pause, Play, Square, Trash2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { LiveAudioStrip } from "@/components/LiveAudioStrip";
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
import {
  useRecordingState,
  STOPPING_MESSAGE,
} from "@/contexts/RecordingStateContext";
import { useRecordingStop } from "@/contexts/RecordingStopContext";
import { voiceService, errorMessage } from "@/services/voiceService";

/** Pause, resume, stop and discard for the active recording; status text while starting or stopping. */
export function RecordingControls() {
  const {
    isRecording,
    isPaused,
    isStartingRecording,
    isStopping,
    statusMessage,
  } = useRecordingState();

  const { stopRecording, discardRecording } = useRecordingStop();
  const [toggling, setToggling] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  async function togglePause() {
    setToggling(true);

    try {
      if (isPaused) {
        await voiceService.resumeRecording();
      } else {
        await voiceService.pauseRecording();
      }
    } catch (error) {
      toast.error("Recording control failed", {
        description: errorMessage(error),
      });
    } finally {
      setToggling(false);
    }
  }

  function handleDiscardConfirm() {
    setConfirmDiscard(false);
    void discardRecording();
  }

  if (isStopping) {
    return (
      <div
        role="status"
        className="flex min-h-10 items-center justify-center gap-3 text-sm"
      >
        <Loader2 className="size-4 animate-spin" />
        {statusMessage ?? STOPPING_MESSAGE}
      </div>
    );
  }

  const busy = toggling || isStartingRecording;

  return (
    <>
      {isRecording ? (
        <div className="mx-auto flex w-full max-w-5xl flex-wrap items-center justify-center gap-4 md:grid md:grid-cols-[1fr_auto_1fr]">
          <div className="flex items-center justify-center md:justify-start">
            <LiveAudioStrip isRecording={isRecording} isPaused={isPaused} />
          </div>
          <div className="flex items-center justify-center gap-2.5">
            <Button
              variant={isPaused ? "warning-outline" : "outline"}
              size="lg"
              disabled={busy}
              onClick={togglePause}
              className="min-w-[108px]"
            >
              {isPaused ? <Play /> : <Pause />}
              {isPaused ? "Resume" : "Pause"}
            </Button>
            <Button
              variant="default"
              size="lg"
              disabled={busy}
              onClick={() => void stopRecording()}
            >
              <Square className="size-3.5 fill-destructive text-destructive" />
              Stop recording
            </Button>
          </div>
          <div className="flex items-center justify-center md:justify-end">
            <Button
              variant="destructive-ghost"
              size="lg"
              disabled={busy}
              onClick={() => setConfirmDiscard(true)}
            >
              <Trash2 />
              Discard
            </Button>
          </div>
        </div>
      ) : (
        // Shown only while active: not recording or stopping means starting.
        <div className="flex min-h-10 flex-wrap items-center justify-center gap-4">
          <div role="status" className="flex items-center gap-2 text-sm">
            <Loader2 className="size-4 animate-spin" />
            Starting…
          </div>
          <LiveAudioStrip isRecording={isRecording} isPaused={isPaused} />
        </div>
      )}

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
