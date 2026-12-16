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

import {
  applyRecordingStoppedEvent,
  applySystemDeviceChangedEvent,
  DISCARDING_MESSAGE,
  INITIAL_RECORDING_STATE,
  reconcileRecordingStateFromBackend,
  RecordingStatus,
  STOPPING_MESSAGE,
} from "@/lib/recording-state";
import type { RecordingStateSnapshot } from "@/lib/recording-state";
import { voiceService } from "@/services/voiceService";

export {
  applyRecordingStoppedEvent,
  applySystemDeviceChangedEvent,
  DISCARDING_MESSAGE,
  reconcileRecordingStateFromBackend,
  RecordingStatus,
  STOPPING_MESSAGE,
} from "@/lib/recording-state";

/**
 * Single source of truth for the recording lifecycle, synced with the Rust core through
 * events (§9) plus a poll of `get_recording_state` while recording (durations).
 */

interface RecordingStateContextType extends RecordingStateSnapshot {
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

export function RecordingStateProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  const [state, setState] = useState<RecordingStateSnapshot>(
    INITIAL_RECORDING_STATE
  );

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

      setState((prev) => reconcileRecordingStateFromBackend(prev, backend));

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
    if (!state.isRecording && state.status !== RecordingStatus.STOPPING) {
      stopPolling();
    }
  }, [state.isRecording, state.status, stopPolling]);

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
                  activeDuration: null,
                  activeMicName: null,
                  activeSystemName: null,
                  meetingId: null,
                  micUnavailable: false,
                  progress: undefined,
                  recordingDuration: null,
                  status: RecordingStatus.STARTING,
                  statusMessage: "Starting recording...",
                  systemUnavailable: false,
                }
          );
        })
      );
      keep(
        await voiceService.onRecordingStarted(({ meeting_id }) => {
          lifecycleEpochRef.current += 1;
          setState((prev) => ({
            ...prev,
            activeDuration: null,
            isActive: true,
            isPaused: false,
            isRecording: true,
            meetingId: meeting_id,
            progress: undefined,
            recordingDuration: null,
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

      const resetIdle = (payload?: { meeting_id?: string }) => {
        setState((prev) => {
          const next = applyRecordingStoppedEvent(prev, payload);

          if (next !== prev) {
            lifecycleEpochRef.current += 1;
          }

          return next;
        });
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
        await voiceService.onSystemDeviceChanged((payload) => {
          setState((prev) => applySystemDeviceChangedEvent(prev, payload));
        })
      );
      keep(
        await voiceService.onMicIsolationChanged(
          ({ active, expected_active, override_enabled }) => {
            setState((prev) => ({
              ...prev,
              micIsolationActive: active,
              micIsolationExpectedActive: expected_active ?? active,
              micIsolationOverride: override_enabled,
            }));
          }
        )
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
