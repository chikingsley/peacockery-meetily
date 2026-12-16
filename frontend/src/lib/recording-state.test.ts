import { describe, expect, test } from "bun:test";

import type { RecordingState as BackendRecordingState } from "@/types/voice";

import {
  applyRecordingStoppedEvent,
  applySystemDeviceChangedEvent,
  formatElapsedDuration,
  INITIAL_RECORDING_STATE,
  reconcileRecordingStateFromBackend,
  RecordingStatus,
  STOPPING_MESSAGE,
} from "./recording-state";

const IDLE_BACKEND: BackendRecordingState = {
  active_duration: null,
  active_mic_name: null,
  active_system_name: null,
  is_active: false,
  is_paused: false,
  is_recording: false,
  is_stopping: false,
  local_progress: undefined,
  meeting_id: null,
  recording_duration: null,
};

describe("reconcileRecordingStateFromBackend", () => {
  test("resets stuck RECORDING state back to IDLE and clears meetingId when backend is idle", () => {
    const stuck = {
      ...INITIAL_RECORDING_STATE,
      activeDuration: 42,
      activeMicName: "USB Mic",
      isActive: true,
      isRecording: true,
      meetingId: "meeting-stuck-1",
      micUnavailable: true,
      recordingDuration: 42,
      status: RecordingStatus.RECORDING,
      statusMessage: "Live",
    };

    const next = reconcileRecordingStateFromBackend(stuck, IDLE_BACKEND);

    expect(next.status).toBe(RecordingStatus.IDLE);
    expect(next.statusMessage).toBeUndefined();
    expect(next.isRecording).toBe(false);
    expect(next.isActive).toBe(false);
    expect(next.meetingId).toBeNull();
    expect(next.micUnavailable).toBe(false);
    expect(next.activeDuration).toBeNull();
  });

  test("resets stuck STOPPING state back to IDLE and clears meetingId when backend is idle", () => {
    const stuckStopping = {
      ...INITIAL_RECORDING_STATE,
      meetingId: "meeting-stuck-2",
      status: RecordingStatus.STOPPING,
      statusMessage: STOPPING_MESSAGE,
    };

    const next = reconcileRecordingStateFromBackend(
      stuckStopping,
      IDLE_BACKEND
    );

    expect(next.status).toBe(RecordingStatus.IDLE);
    expect(next.statusMessage).toBeUndefined();
    expect(next.meetingId).toBeNull();
  });

  test("preserves STARTING while backend still reports idle before capture opens", () => {
    const starting = {
      ...INITIAL_RECORDING_STATE,
      status: RecordingStatus.STARTING,
      statusMessage: "Preparing recording…",
    };

    const next = reconcileRecordingStateFromBackend(starting, IDLE_BACKEND);

    expect(next).toBe(starting);
    expect(next.status).toBe(RecordingStatus.STARTING);
    expect(next.statusMessage).toBe("Preparing recording…");
  });

  test("promotes IDLE to RECORDING and tracks meetingId when backend is actively recording", () => {
    const activeBackend: BackendRecordingState = {
      active_duration: 18,
      active_mic_name: "Jabra",
      is_active: true,
      is_paused: false,
      is_recording: true,
      is_stopping: false,
      meeting_id: "meeting-live-1",
      recording_duration: 18,
    };

    const next = reconcileRecordingStateFromBackend(
      INITIAL_RECORDING_STATE,
      activeBackend
    );

    expect(next.status).toBe(RecordingStatus.RECORDING);
    expect(next.isRecording).toBe(true);
    expect(next.meetingId).toBe("meeting-live-1");
    expect(next.activeMicName).toBe("Jabra");
    expect(next.activeDuration).toBe(18);
  });

  test("reconciles live mic isolation active, expected_active, and override and clears them on idle", () => {
    const isolatedBackend: BackendRecordingState = {
      active_duration: 5,
      active_mic_name: "Headset (Jabra Evolve 65 SE)",
      is_active: true,
      is_paused: false,
      is_recording: true,
      is_stopping: false,
      meeting_id: "meeting-iso-1",
      mic_isolation_active: false,
      mic_isolation_expected_active: true,
      mic_isolation_override: null,
      recording_duration: 5,
    };

    const live = reconcileRecordingStateFromBackend(
      INITIAL_RECORDING_STATE,
      isolatedBackend
    );

    expect(live.micIsolationActive).toBe(false);
    expect(live.micIsolationExpectedActive).toBe(true);
    expect(live.micIsolationOverride).toBeNull();

    const idle = reconcileRecordingStateFromBackend(live, IDLE_BACKEND);
    expect(idle.micIsolationActive).toBe(false);
    expect(idle.micIsolationExpectedActive).toBe(false);
    expect(idle.micIsolationOverride).toBeNull();
  });

  test("keeps meetingId while backend is still stopping", () => {
    const stoppingPrev = {
      ...INITIAL_RECORDING_STATE,
      meetingId: "meeting-ending-1",
      status: RecordingStatus.STOPPING,
      statusMessage: STOPPING_MESSAGE,
    };

    const stoppingBackend: BackendRecordingState = {
      ...IDLE_BACKEND,
      is_stopping: true,
    };

    const next = reconcileRecordingStateFromBackend(
      stoppingPrev,
      stoppingBackend
    );

    expect(next).toBe(stoppingPrev);
    expect(next.status).toBe(RecordingStatus.STOPPING);
    expect(next.meetingId).toBe("meeting-ending-1");
  });

  test("reconciles authoritative active_system_name, live system-device-changed rollbacks, and unavailable state", () => {
    const liveBackend: BackendRecordingState = {
      active_duration: 12,
      active_mic_name: "Jabra",
      active_system_name: "app:system",
      is_active: true,
      is_paused: false,
      is_recording: true,
      is_stopping: false,
      meeting_id: "meeting-sys-1",
      recording_duration: 12,
    };

    const live = reconcileRecordingStateFromBackend(
      INITIAL_RECORDING_STATE,
      liveBackend
    );

    expect(live.activeSystemName).toBe("app:system");
    expect(live.systemUnavailable).toBe(false);

    const switchedToChrome = applySystemDeviceChangedEvent(live, {
      device_name: "app:chrome",
    });

    expect(switchedToChrome.activeSystemName).toBe("app:chrome");
    expect(switchedToChrome.systemUnavailable).toBe(false);

    const rolledBack = applySystemDeviceChangedEvent(switchedToChrome, {
      device_name: "app:system",
    });

    expect(rolledBack.activeSystemName).toBe("app:system");
    expect(rolledBack.systemUnavailable).toBe(false);

    const unavailable = applySystemDeviceChangedEvent(rolledBack, {
      device_name: null,
    });

    expect(unavailable.activeSystemName).toBeNull();
    expect(unavailable.systemUnavailable).toBe(true);

    const stopped = applyRecordingStoppedEvent(unavailable, {
      meeting_id: "meeting-sys-1",
    });

    expect(stopped.activeSystemName).toBeNull();
    expect(stopped.systemUnavailable).toBe(false);
  });
});

describe("applyRecordingStoppedEvent", () => {
  test("ignores a delayed stop event while the next recording is STARTING", () => {
    const startingNext = {
      ...INITIAL_RECORDING_STATE,
      status: RecordingStatus.STARTING,
      statusMessage: "Preparing recording…",
    };

    const next = applyRecordingStoppedEvent(startingNext, {
      meeting_id: "meeting-old",
    });

    expect(next).toBe(startingNext);
    expect(next.status).toBe(RecordingStatus.STARTING);
  });

  test("ignores a delayed stop event for an older meeting when another meeting is active", () => {
    const recordingNext = {
      ...INITIAL_RECORDING_STATE,
      activeDuration: 3,
      isActive: true,
      isRecording: true,
      meetingId: "meeting-new",
      recordingDuration: 3,
      status: RecordingStatus.RECORDING,
    };

    const next = applyRecordingStoppedEvent(recordingNext, {
      meeting_id: "meeting-old",
    });

    expect(next).toBe(recordingNext);
    expect(next.isRecording).toBe(true);
    expect(next.meetingId).toBe("meeting-new");
  });

  test("resets to IDLE when the stop event matches the active meetingId", () => {
    const recording = {
      ...INITIAL_RECORDING_STATE,
      activeDuration: 25,
      activeMicName: "USB Mic",
      isActive: true,
      isRecording: true,
      meetingId: "meeting-current",
      micUnavailable: false,
      recordingDuration: 25,
      status: RecordingStatus.RECORDING,
    };

    const next = applyRecordingStoppedEvent(recording, {
      meeting_id: "meeting-current",
    });

    expect(next.status).toBe(RecordingStatus.IDLE);
    expect(next.isRecording).toBe(false);
    expect(next.isActive).toBe(false);
    expect(next.meetingId).toBeNull();
    expect(next.activeDuration).toBeNull();
    expect(next.recordingDuration).toBeNull();
  });
});

describe("formatElapsedDuration", () => {
  test("formats seconds into zero-padded MM:SS", () => {
    expect(formatElapsedDuration(null)).toBe("00:00");
    expect(formatElapsedDuration(0)).toBe("00:00");
    expect(formatElapsedDuration(-5)).toBe("00:00");
    expect(formatElapsedDuration(65.9)).toBe("01:05");
    expect(formatElapsedDuration(3661)).toBe("61:01");
  });
});
