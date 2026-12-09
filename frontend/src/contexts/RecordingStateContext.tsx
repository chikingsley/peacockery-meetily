"use client";

import React, {
  createContext,
  useContext,
  useState,
  useEffect,
  useRef,
  useCallback,
  useMemo,
} from "react";
import { toast } from "sonner";

import { voiceService } from "@/services/voiceService";
import type { LocalProgress } from "@/types/voice";

function sameProgress(
  a: LocalProgress | undefined,
  b: LocalProgress | undefined
): boolean {
  if (a === b) {
    return true;
  }

  if (!a || !b) {
    return false;
  }

  return (
    a.received === b.received &&
    a.saved === b.saved &&
    a.write_failed === b.write_failed &&
    a.mic_gap_seconds === b.mic_gap_seconds &&
    a.system_audio_idle === b.system_audio_idle
  );
}

/**
 * Single source of truth for the recording lifecycle, synced with the Rust core through
 * events (§9) plus a poll of `get_recording_state` while recording (durations).
 */

export enum RecordingStatus {
  IDLE = "idle",
  STARTING = "starting",
  RECORDING = "recording",
  STOPPING = "stopping",
  ERROR = "error",
}

interface RecordingState {
  isRecording: boolean;
  isPaused: boolean;
  isActive: boolean;
  recordingDuration: number | null;
  /** Disk progress from the `get_recording_state` poll. */
  progress?: LocalProgress;
  activeDuration: number | null;
  /** Meeting being recorded (from `recording-started` / `get_recording_state` sync). */
  meetingId: string | null;
  /** Resolved active OS microphone name while recording; null if unavailable or unknown. */
  activeMicName: string | null;
  /** True when capture has no working microphone and is waiting for one to reconnect. */
  micUnavailable: boolean;
  status: RecordingStatus;
  statusMessage?: string;
}

interface RecordingStateContextType extends RecordingState {
  setStatus: (status: RecordingStatus, message?: string) => void;
  setMeetingId: (meetingId: string | null) => void;
  isStopping: boolean;
  isStartingRecording: boolean;
}

const RecordingStateContext = createContext<RecordingStateContextType | null>(
  null
);

export const useRecordingState = () => {
  const context = useContext(RecordingStateContext);

  if (!context) {
    throw new Error(
      "useRecordingState must be used within a RecordingStateProvider"
    );
  }

  return context;
};

const POLL_MS = 500;

/** Shown from the stop request until `recording-stopped`. */
export const STOPPING_MESSAGE = "Stopping recording…";

/** Shown from the discard request until `recording-discarded`. */
export const DISCARDING_MESSAGE = "Discarding recording…";

export function RecordingStateProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  const [state, setState] = useState<RecordingState>({
    activeDuration: null,
    activeMicName: null,
    isActive: false,
    isPaused: false,
    isRecording: false,
    meetingId: null,
    micUnavailable: false,
    recordingDuration: null,
    status: RecordingStatus.IDLE,
    statusMessage: undefined,
  });

  const pollingRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // Bumped by every lifecycle event, so a poll answered after one cannot overwrite it.
  const pollInFlight = useRef(false);
  const lifecycleEpochRef = useRef(0);
  const isRecordingRef = useRef(false);
  useEffect(() => {
    isRecordingRef.current = state.isRecording;
  }, [state.isRecording]);

  const setStatus = useCallback((status: RecordingStatus, message?: string) => {
    setState((prev) => ({ ...prev, status, statusMessage: message }));
  }, []);

  const setMeetingId = useCallback((meetingId: string | null) => {
    setState((prev) => ({ ...prev, meetingId }));
  }, []);

  /** Returns whether a recording is running or still stopping (so the caller keeps polling). */
  const syncWithBackend = useCallback(async (): Promise<boolean> => {
    const epoch = lifecycleEpochRef.current;

    try {
      const backend = await voiceService.getRecordingState();

      if (epoch !== lifecycleEpochRef.current) {
        return true;
      }

      setState((prev) => {
        let { status, statusMessage } = prev;

        if (backend.is_stopping) {
          status = RecordingStatus.STOPPING;
          statusMessage = prev.statusMessage ?? STOPPING_MESSAGE;
        } else if (backend.is_recording && status === RecordingStatus.IDLE) {
          status = RecordingStatus.RECORDING;
          statusMessage = undefined;
        }

        const nextMeetingId = backend.meeting_id ?? prev.meetingId;
        const hasBackendMic = backend.active_mic_name !== undefined;

        const nextActiveMicName = hasBackendMic
          ? (backend.active_mic_name ?? null)
          : prev.activeMicName;

        const nextMicUnavailable =
          backend.is_recording && hasBackendMic
            ? backend.active_mic_name === null
            : prev.micUnavailable;

        if (
          prev.activeDuration === backend.active_duration &&
          prev.activeMicName === nextActiveMicName &&
          prev.recordingDuration === backend.recording_duration &&
          prev.isActive === backend.is_active &&
          prev.isPaused === backend.is_paused &&
          prev.isRecording === backend.is_recording &&
          prev.meetingId === nextMeetingId &&
          prev.micUnavailable === nextMicUnavailable &&
          prev.status === status &&
          prev.statusMessage === statusMessage &&
          sameProgress(prev.progress, backend.local_progress)
        ) {
          return prev;
        }

        return {
          ...prev,
          progress: backend.local_progress,
          activeDuration: backend.active_duration,
          activeMicName: nextActiveMicName,
          isActive: backend.is_active,
          isPaused: backend.is_paused,
          isRecording: backend.is_recording,
          meetingId: nextMeetingId,
          micUnavailable: nextMicUnavailable,
          recordingDuration: backend.recording_duration,
          status,
          statusMessage,
        };
      });

      return backend.is_recording || backend.is_stopping;
    } catch (error) {
      console.error("[RecordingState] get_recording_state failed:", error);

      return false;
    }
  }, []);

  const startPolling = useCallback(() => {
    if (pollingRef.current) {
      clearInterval(pollingRef.current);
    }

    pollingRef.current = setInterval(() => {
      if (pollInFlight.current) {
        return;
      }

      pollInFlight.current = true;
      void syncWithBackend().finally(() => {
        pollInFlight.current = false;
      });
    }, POLL_MS);
  }, [syncWithBackend]);

  const stopPolling = useCallback(() => {
    if (pollingRef.current) {
      clearInterval(pollingRef.current);
      pollingRef.current = null;
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    const unsubscribers: (() => void)[] = [];

    const keep = (fn: () => void) => {
      if (cancelled) {
        fn();
      } else {
        unsubscribers.push(fn);
      }
    };

    (async () => {
      keep(
        await voiceService.onRecordingStarting(() => {
          setState((prev) =>
            prev.status === RecordingStatus.RECORDING
              ? prev
              : {
                  ...prev,
                  activeMicName: null,
                  micUnavailable: false,
                  status: RecordingStatus.STARTING,
                  statusMessage: "Starting recording...",
                }
          );
        })
      );
      keep(
        await voiceService.onRecordingStarted(({ meeting_id }) => {
          lifecycleEpochRef.current += 1;
          setState((prev) => ({
            ...prev,
            isActive: true,
            isPaused: false,
            isRecording: true,
            meetingId: meeting_id,
            status: RecordingStatus.RECORDING,
            statusMessage: undefined,
          }));
          startPolling();
        })
      );
      // Stop or discard requested: Rust is tearing down capture and live sessions.
      keep(
        await voiceService.onRecordingStopping(({ discarding }) => {
          lifecycleEpochRef.current += 1;
          setState((prev) => ({
            ...prev,
            isActive: false,
            isPaused: false,
            isRecording: false,
            status: RecordingStatus.STOPPING,
            statusMessage: discarding ? DISCARDING_MESSAGE : STOPPING_MESSAGE,
          }));
        })
      );

      const resetIdle = () => {
        lifecycleEpochRef.current += 1;
        setState((prev) => ({
          ...prev,
          progress: undefined,
          activeDuration: null,
          activeMicName: null,
          isActive: false,
          isPaused: false,
          isRecording: false,
          meetingId: null,
          micUnavailable: false,
          recordingDuration: null,
          status: RecordingStatus.IDLE,
          statusMessage: undefined,
        }));
        stopPolling();
      };

      keep(await voiceService.onRecordingStopped(resetIdle));
      keep(await voiceService.onRecordingDiscarded(resetIdle));
      keep(
        await voiceService.onRecordingPaused(() => {
          setState((prev) => ({ ...prev, isActive: false, isPaused: true }));
        })
      );
      keep(
        await voiceService.onRecordingResumed(() => {
          setState((prev) => ({ ...prev, isActive: true, isPaused: false }));
        })
      );
      keep(
        await voiceService.onRecordingError(({ message }) => {
          toast.error("Recording error", {
            description: message,
            duration: 10_000,
          });
        })
      );

      // Jabra / Bluetooth mic hot-swap feedback, shown on every page.
      keep(
        await voiceService.onMicDeviceSwitched(({ device_name }) => {
          setState((prev) => ({
            ...prev,
            activeMicName: device_name,
            micUnavailable: false,
          }));
          toast.info(
            `Microphone switched to ${device_name} for this meeting.`,
            { duration: 6000 }
          );
        })
      );
      keep(
        await voiceService.onMicSwapFailed(({ error, device_name }) => {
          if (isRecordingRef.current) {
            toast.error(
              `Microphone fallback failed for ${device_name}: ${error}`,
              {
                duration: 8000,
              }
            );
          }
        })
      );
      keep(
        await voiceService.onMicUnavailable(() => {
          setState((prev) => ({
            ...prev,
            activeMicName: null,
            micUnavailable: true,
          }));
          toast.warning(
            "No microphone connected. Recording computer audio only; your mic will reconnect automatically when available.",
            { duration: 8000 }
          );
        })
      );
      keep(
        await voiceService.onMicRecoveryExhausted(({ device_name }) => {
          if (isRecordingRef.current) {
            setState((prev) => ({
              ...prev,
              activeMicName: null,
              micUnavailable: true,
            }));
            toast.warning(
              `Microphone '${device_name}' could not be recovered. Recording continues without a microphone.`,
              { duration: 10_000 }
            );
          }
        })
      );
    })().catch((error) =>
      console.error("[RecordingState] Failed to set up listeners:", error)
    );

    // Fixes reload desync: the backend may already be recording.
    void syncWithBackend().then((active) => {
      if (!cancelled && active) {
        startPolling();
      }
    });

    return () => {
      cancelled = true;
      unsubscribers.forEach((fn) => fn());
      stopPolling();
    };
  }, [startPolling, stopPolling, syncWithBackend]);

  const value = useMemo<RecordingStateContextType>(
    () => ({
      ...state,
      isStartingRecording: state.status === RecordingStatus.STARTING,
      isStopping: state.status === RecordingStatus.STOPPING,
      setMeetingId,
      setStatus,
    }),
    [state, setStatus, setMeetingId]
  );

  return (
    <RecordingStateContext.Provider value={value}>
      {children}
    </RecordingStateContext.Provider>
  );
}
