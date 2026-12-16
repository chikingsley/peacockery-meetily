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
  /** Authoritative active system audio source while recording (`app:system`, `app:chrome`, endpoint name, or null if unavailable). */
  activeSystemName: string | null;
  /** True when close-mic voice isolation is currently active on the live mic stream. */
  micIsolationActive: boolean;
  /** Expected voice isolation state computed by the backend for the saved preference + active mic + override. */
  micIsolationExpectedActive: boolean;
  /** Per-recording manual override; null means following the saved preference (Auto/On/Off). */
  micIsolationOverride: boolean | null;
  /** True when capture has no working microphone and is waiting for one to reconnect. */
  micUnavailable: boolean;
  /** True when the backend reported no active system audio source during a live recording. */
  systemUnavailable: boolean;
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
  activeSystemName: null,
  isActive: false,
  isPaused: false,
  isRecording: false,
  meetingId: null,
  micIsolationActive: false,
  micIsolationExpectedActive: false,
  micIsolationOverride: null,
  micUnavailable: false,
  recordingDuration: null,
  status: RecordingStatus.IDLE,
  statusMessage: undefined,
  systemUnavailable: false,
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

function isSameSnapshot(
  prev: RecordingStateSnapshot,
  next: RecordingStateSnapshot
): boolean {
  return (
    prev.activeDuration === next.activeDuration &&
    prev.activeMicName === next.activeMicName &&
    prev.activeSystemName === next.activeSystemName &&
    prev.recordingDuration === next.recordingDuration &&
    prev.isActive === next.isActive &&
    prev.isPaused === next.isPaused &&
    prev.isRecording === next.isRecording &&
    prev.meetingId === next.meetingId &&
    prev.micIsolationActive === next.micIsolationActive &&
    prev.micIsolationExpectedActive === next.micIsolationExpectedActive &&
    prev.micIsolationOverride === next.micIsolationOverride &&
    prev.micUnavailable === next.micUnavailable &&
    prev.systemUnavailable === next.systemUnavailable &&
    prev.status === next.status &&
    prev.statusMessage === next.statusMessage &&
    sameProgress(prev.progress, next.progress)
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

  const hasBackendSystem = backend.active_system_name !== undefined;

  const nextActiveSystemName = backend.is_recording
    ? hasBackendSystem
      ? (backend.active_system_name ?? null)
      : prev.activeSystemName
    : null;

  const nextSystemUnavailable =
    backend.is_recording && hasBackendSystem
      ? backend.active_system_name === null
      : backend.is_recording
        ? prev.systemUnavailable
        : false;

  const nextMicIsolationActive = backend.is_recording
    ? (backend.mic_isolation_active ?? prev.micIsolationActive)
    : false;

  const nextMicIsolationExpectedActive = backend.is_recording
    ? (backend.mic_isolation_expected_active ??
      backend.mic_isolation_active ??
      prev.micIsolationExpectedActive)
    : false;

  const nextMicIsolationOverride = backend.is_recording
    ? backend.mic_isolation_override === undefined
      ? prev.micIsolationOverride
      : backend.mic_isolation_override
    : null;

  const next: RecordingStateSnapshot = {
    ...prev,
    progress: backend.local_progress,
    activeDuration: backend.active_duration,
    activeMicName: nextActiveMicName,
    activeSystemName: nextActiveSystemName,
    isActive: backend.is_active,
    isPaused: backend.is_paused,
    isRecording: backend.is_recording,
    meetingId: nextMeetingId,
    micIsolationActive: nextMicIsolationActive,
    micIsolationExpectedActive: nextMicIsolationExpectedActive,
    micIsolationOverride: nextMicIsolationOverride,
    micUnavailable: nextMicUnavailable,
    recordingDuration: backend.recording_duration,
    status,
    statusMessage,
    systemUnavailable: nextSystemUnavailable,
  };

  return isSameSnapshot(prev, next) ? prev : next;
}

/**
 * Applies a live `system-device-changed` event from Rust (`app:system`, `app:chrome`, endpoint
 * name, or `null` when system capture is unavailable).
 */
export function applySystemDeviceChangedEvent(
  prev: RecordingStateSnapshot,
  payload: { device_name: string | null }
): RecordingStateSnapshot {
  const nextActiveSystemName = payload.device_name;
  const nextSystemUnavailable = payload.device_name === null;

  if (
    prev.activeSystemName === nextActiveSystemName &&
    prev.systemUnavailable === nextSystemUnavailable
  ) {
    return prev;
  }

  return {
    ...prev,
    activeSystemName: nextActiveSystemName,
    systemUnavailable: nextSystemUnavailable,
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
    activeSystemName: null,
    isActive: false,
    isPaused: false,
    isRecording: false,
    meetingId: null,
    micIsolationActive: false,
    micIsolationExpectedActive: false,
    micIsolationOverride: null,
    micUnavailable: false,
    recordingDuration: null,
    status: RecordingStatus.IDLE,
    statusMessage: undefined,
    systemUnavailable: false,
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
