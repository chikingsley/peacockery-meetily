import type {
  LocalProgress,
  RecordingState as BackendRecordingState,
} from "@/types/voice";

export enum RecordingStatus {
  IDLE = "idle",
  STARTING = "starting",
  RECORDING = "recording",
  STOPPING = "stopping",
  ERROR = "error",
}

export interface RecordingStateSnapshot {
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

/** Shown from the stop request until `recording-stopped`. */
export const STOPPING_MESSAGE = "Stopping recording…";

/** Shown from the discard request until `recording-discarded`. */
export const DISCARDING_MESSAGE = "Discarding recording…";

export const INITIAL_RECORDING_STATE: RecordingStateSnapshot = {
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
};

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
 * Reconciles frontend recording state against an authoritative `get_recording_state`
 * backend snapshot, including recovering stuck `RECORDING`/`STOPPING` states to `IDLE`
 * when the backend reports no active recording or stop in flight.
 */
export function reconcileRecordingStateFromBackend(
  prev: RecordingStateSnapshot,
  backend: BackendRecordingState
): RecordingStateSnapshot {
  let { status, statusMessage } = prev;

  if (backend.is_stopping) {
    status = RecordingStatus.STOPPING;
    statusMessage = prev.statusMessage ?? STOPPING_MESSAGE;
  } else if (backend.is_recording && status === RecordingStatus.IDLE) {
    status = RecordingStatus.RECORDING;
    statusMessage = undefined;
  } else if (
    !backend.is_recording &&
    (status === RecordingStatus.RECORDING ||
      status === RecordingStatus.STOPPING)
  ) {
    status = RecordingStatus.IDLE;
    statusMessage = undefined;
  }

  const nextMeetingId =
    backend.is_recording || backend.is_stopping
      ? (backend.meeting_id ?? prev.meetingId)
      : null;

  const hasBackendMic = backend.active_mic_name !== undefined;

  const nextActiveMicName = hasBackendMic
    ? (backend.active_mic_name ?? null)
    : prev.activeMicName;

  const nextMicUnavailable =
    backend.is_recording && hasBackendMic
      ? backend.active_mic_name === null
      : backend.is_recording
        ? prev.micUnavailable
        : false;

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
}

/**
 * Applies a `recording-stopped` or `recording-discarded` event while ignoring stale
 * events for an older meeting when a new recording is already starting or active.
 */
export function applyRecordingStoppedEvent(
  prev: RecordingStateSnapshot,
  payload?: { meeting_id?: string | null }
): RecordingStateSnapshot {
  if (prev.status === RecordingStatus.STARTING) {
    return prev;
  }

  if (
    payload?.meeting_id &&
    prev.meetingId &&
    prev.meetingId !== payload.meeting_id
  ) {
    return prev;
  }

  return {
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
  };
}

export function formatElapsedDuration(seconds: number | null): string {
  const safeSeconds =
    seconds === null || !Number.isFinite(seconds)
      ? 0
      : Math.max(0, Math.floor(seconds));

  const mins = Math.floor(safeSeconds / 60);
  const secs = safeSeconds % 60;

  return `${mins.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}`;
}
