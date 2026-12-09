"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
} from "react";
import type { ReactNode } from "react";
import { toast } from "sonner";

import { navigateWorkspace } from "@/components/WorkspaceLink";
import { useMeetings } from "@/contexts/MeetingContext";
import { useTranscripts } from "@/contexts/TranscriptContext";
import { voiceService, errorMessage } from "@/services/voiceService";

import {
  useRecordingState,
  RecordingStatus,
  DISCARDING_MESSAGE,
  STOPPING_MESSAGE,
} from "./RecordingStateContext";

/**
 * The one owner of "recording ended": Stop calls `stopRecording()` (or tray/shortcut emits
 * `recording-stopped`) and opens the meeting once; Discard calls `discardRecording()` (or
 * `recording-discarded`), clears live transcripts, refreshes the sidebar and returns to setup.
 */

export interface StopRecordingOptions {
  navigate?: boolean;
}

interface RecordingStopContextType {
  stopRecording: (options?: StopRecordingOptions) => Promise<boolean>;
  discardRecording: () => Promise<void>;
}

const RecordingStopContext = createContext<RecordingStopContextType | null>(
  null
);

export function useRecordingStop() {
  const ctx = useContext(RecordingStopContext);

  if (!ctx) {
    throw new Error(
      "useRecordingStop must be used within RecordingStopProvider"
    );
  }

  return ctx;
}

export function RecordingStopProvider({ children }: { children: ReactNode }) {
  const { setStatus } = useRecordingState();
  const { clearTranscripts } = useTranscripts();

  const { currentMeeting, refetchMeetings, setCurrentMeeting } = useMeetings();
  const currentMeetingIdRef = useRef<string | null>(null);
  currentMeetingIdRef.current = currentMeeting?.id ?? null;

  const settledMeetingIdRef = useRef<string | null>(null);
  const stopInProgressRef = useRef(false);
  const suppressNextStopNavigationRef = useRef(false);

  const openStoppedMeeting = useCallback(
    async (meetingId: string, title?: string, navigate = true) => {
      if (settledMeetingIdRef.current === meetingId) {
        return;
      }

      settledMeetingIdRef.current = meetingId;
      void refetchMeetings().catch((error) =>
        console.error("Meeting list refresh failed", error)
      );

      if (!navigate || suppressNextStopNavigationRef.current) {
        return;
      }

      if (title) {
        setCurrentMeeting({ id: meetingId, title });
      }

      const origin = await voiceService
        .getMeetingMetadata(meetingId)
        .then((m) => m.recording_context?.brief_key)
        .catch(() => null);

      if (origin?.startsWith("task:")) {
        navigateWorkspace(`/calls?task=${encodeURIComponent(origin)}`);

        return;
      }

      navigateWorkspace(`/meeting-details?id=${encodeURIComponent(meetingId)}`);
    },
    [refetchMeetings, setCurrentMeeting]
  );

  const finishDiscardedMeeting = useCallback(
    (meetingId: string, briefKey: string | null) => {
      if (settledMeetingIdRef.current === meetingId) {
        return;
      }

      settledMeetingIdRef.current = meetingId;
      clearTranscripts();
      void refetchMeetings().catch((error) =>
        console.error("Meeting list refresh failed", error)
      );

      if (currentMeetingIdRef.current === meetingId) {
        setCurrentMeeting(null);
      }

      toast.success("Recording discarded");

      if (briefKey?.startsWith("task:")) {
        navigateWorkspace(`/calls?task=${encodeURIComponent(briefKey)}`);

        return;
      }

      navigateWorkspace("/");
    },
    [clearTranscripts, refetchMeetings, setCurrentMeeting]
  );

  const stopRecording = useCallback(
    async (options?: StopRecordingOptions): Promise<boolean> => {
      if (stopInProgressRef.current) {
        return false;
      }

      const shouldNavigate = options?.navigate !== false;
      stopInProgressRef.current = true;

      if (!shouldNavigate) {
        suppressNextStopNavigationRef.current = true;
      }

      setStatus(RecordingStatus.STOPPING, STOPPING_MESSAGE);

      try {
        // Resolves once capture ends and the audio journal is closed; the audio
        // file is encoded afterwards (`recording-audio`). A failed save still resolves and is
        // reported once through `recording-error`.
        const result = await voiceService.stopRecording();
        setStatus(RecordingStatus.IDLE);
        await openStoppedMeeting(result.meeting_id, undefined, shouldNavigate);

        return true;
      } catch (error) {
        // Only "No recording in progress": nothing is stopping, so the controls go back to idle.
        setStatus(RecordingStatus.IDLE);
        toast.error("Failed to stop recording", {
          description: errorMessage(error),
        });

        return false;
      } finally {
        suppressNextStopNavigationRef.current = false;
        stopInProgressRef.current = false;
      }
    },
    [openStoppedMeeting, setStatus]
  );

  const discardRecording = useCallback(async () => {
    if (stopInProgressRef.current) {
      return;
    }

    stopInProgressRef.current = true;
    setStatus(RecordingStatus.STOPPING, DISCARDING_MESSAGE);

    try {
      const result = await voiceService.discardRecording();
      setStatus(RecordingStatus.IDLE);
      finishDiscardedMeeting(result.meeting_id, result.brief_key);
    } catch (error) {
      setStatus(RecordingStatus.IDLE);
      toast.error("Failed to discard recording", {
        description: errorMessage(error),
      });
    } finally {
      stopInProgressRef.current = false;
    }
  }, [finishDiscardedMeeting, setStatus]);

  useEffect(() => {
    let cancelled = false;
    const unlisteners: (() => void)[] = [];

    const keep = (fn: () => void) => {
      if (cancelled) {
        fn();
      } else {
        unlisteners.push(fn);
      }
    };

    (async () => {
      keep(
        await voiceService.onRecordingStopped(
          ({ meeting_id, meeting_name }) => {
            void openStoppedMeeting(meeting_id, meeting_name);
          }
        )
      );
      keep(
        await voiceService.onRecordingDiscarded(({ meeting_id, brief_key }) => {
          finishDiscardedMeeting(meeting_id, brief_key);
        })
      );
      keep(
        await voiceService.onRecordingStarted(() => {
          settledMeetingIdRef.current = null;
        })
      );
    })().catch((error) =>
      console.error("Native event synchronization failed", error)
    );

    return () => {
      cancelled = true;
      unlisteners.forEach((fn) => fn());
    };
  }, [finishDiscardedMeeting, openStoppedMeeting]);

  return (
    <RecordingStopContext.Provider value={{ discardRecording, stopRecording }}>
      {children}
    </RecordingStopContext.Provider>
  );
}
