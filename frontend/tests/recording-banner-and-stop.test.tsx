import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";

import type { ReactNode } from "react";
import { act, create } from "react-test-renderer";
import type { ReactTestInstance, ReactTestRenderer } from "react-test-renderer";

import { RecordingStatus } from "@/lib/recording-state";
import type {
  DiscardRecordingResult,
  MeetingListItem,
  RecordingStoppedEvent,
  StopRecordingResult,
} from "@/types/voice";

const originalAlertDialog = {
  ...(await import("../src/components/ui/alert-dialog")),
};

const originalRecordingState = {
  ...(await import("../src/contexts/RecordingStateContext")),
};

const originalMeeting = {
  ...(await import("../src/contexts/MeetingContext")),
};

const originalTranscript = {
  ...(await import("../src/contexts/TranscriptContext")),
};

const originalVoiceService = {
  ...(await import("../src/services/voiceService")),
};

const originalWorkspaceLink = {
  ...(await import("../src/components/WorkspaceLink")),
};

const originalSonner = { ...(await import("sonner")) };

afterAll(() => {
  mock.module("../src/components/ui/alert-dialog", () => originalAlertDialog);
  mock.module(
    "../src/contexts/RecordingStateContext",
    () => originalRecordingState
  );
  mock.module("../src/contexts/MeetingContext", () => originalMeeting);
  mock.module("../src/contexts/TranscriptContext", () => originalTranscript);
  mock.module("../src/services/voiceService", () => originalVoiceService);
  mock.module("../src/components/WorkspaceLink", () => originalWorkspaceLink);
  mock.module("sonner", () => originalSonner);
});

const recordingState = {
  activeDuration: 75 as number | null,
  isPaused: false,
  isRecording: true,
  isStartingRecording: false,
  isStopping: false,
  meetingId: "meeting-123" as string | null,
  recordingDuration: 75 as number | null,
  statusMessage: undefined as string | undefined,
  setStatus: mock(() => {}),
};

let meetingsList: MeetingListItem[] = [];

const clearTranscriptsMock = mock(() => {});
const refetchMeetingsMock = mock(async () => {});
const setCurrentMeetingMock = mock(() => {});
const navigateWorkspaceMock = mock(() => {});
const toastSuccessMock = mock(() => {});
const toastErrorMock = mock(() => {});

let recordingStoppedListener:
  | ((payload: RecordingStoppedEvent) => void)
  | null = null;

let stopHandler: () => Promise<StopRecordingResult> = async () => ({
  folder_path: "C:\\Recordings\\m1",
  meeting_id: "meeting-123",
});

let discardResponse: DiscardRecordingResult = {
  brief_key: null,
  meeting_id: "meeting-123",
};

const stopRecordingIpcMock = mock(async () => stopHandler());
const discardRecordingIpcMock = mock(async () => discardResponse);

const getMeetingMetadataMock = mock(async (meetingId: string) => ({
  id: meetingId,
  recording_context: null as { brief_key?: string | null } | null,
}));

mock.module("../src/components/ui/alert-dialog", () => ({
  ...originalAlertDialog,
  AlertDialog: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? <div data-testid="banner-discard-dialog">{children}</div> : null,
  AlertDialogContent: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
  AlertDialogHeader: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
  AlertDialogTitle: ({ children }: { children: ReactNode }) => (
    <h2>{children}</h2>
  ),
  AlertDialogDescription: ({ children }: { children: ReactNode }) => (
    <p>{children}</p>
  ),
  AlertDialogFooter: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
  AlertDialogCancel: ({
    children,
    onClick,
  }: {
    children: ReactNode;
    onClick?: () => void;
  }) => (
    <button type="button" onClick={onClick}>
      {children}
    </button>
  ),
  AlertDialogAction: ({
    children,
    onClick,
  }: {
    children: ReactNode;
    onClick?: () => void;
  }) => (
    <button type="button" onClick={onClick}>
      {children}
    </button>
  ),
}));

mock.module("../src/contexts/RecordingStateContext", () => ({
  ...originalRecordingState,
  useRecordingState: () => recordingState,
}));

mock.module("../src/contexts/MeetingContext", () => ({
  ...originalMeeting,
  useMeetings: () => ({
    currentMeeting: null,
    meetings: meetingsList,
    refetchMeetings: refetchMeetingsMock,
    setCurrentMeeting: setCurrentMeetingMock,
  }),
}));

mock.module("../src/contexts/TranscriptContext", () => ({
  ...originalTranscript,
  useTranscripts: () => ({
    clearTranscripts: clearTranscriptsMock,
  }),
}));

mock.module("../src/components/WorkspaceLink", () => ({
  ...originalWorkspaceLink,
  navigateWorkspace: navigateWorkspaceMock,
}));

mock.module("sonner", () => ({
  ...originalSonner,
  toast: {
    ...originalSonner.toast,
    error: toastErrorMock,
    success: toastSuccessMock,
  },
}));

mock.module("../src/services/voiceService", () => ({
  ...originalVoiceService,
  voiceService: {
    ...originalVoiceService.voiceService,
    discardRecording: discardRecordingIpcMock,
    getMeetingMetadata: getMeetingMetadataMock,
    onRecordingDiscarded: async () => () => {},
    onRecordingStarted: async () => () => {},
    onRecordingStopped: async (
      cb: (payload: RecordingStoppedEvent) => void
    ) => {
      recordingStoppedListener = cb;

      return () => {
        recordingStoppedListener = null;
      };
    },
    stopRecording: stopRecordingIpcMock,
  },
}));

const { RecordingStopProvider, useRecordingStop } =
  await import("../src/contexts/RecordingStopContext");

const { ActiveRecordingBanner } =
  await import("../src/components/ActiveRecordingBanner");

function textOf(node: ReactTestInstance): string {
  return node.children
    .map((child) => (child instanceof Object ? textOf(child) : child))
    .join("");
}

function findButton(root: ReactTestInstance, label: string) {
  return root.findAllByType("button").find((b) => textOf(b) === label);
}

let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
  recordingState.activeDuration = 75;
  recordingState.isPaused = false;
  recordingState.isRecording = true;
  recordingState.isStartingRecording = false;
  recordingState.isStopping = false;
  recordingState.meetingId = "meeting-123";
  recordingState.recordingDuration = 75;
  recordingState.statusMessage = undefined;
  recordingState.setStatus.mockClear();
  meetingsList = [
    {
      created_at: "2026-12-09T16:00:00Z",
      final_status: null,
      id: "meeting-123",
      title: "Call Brad Standridge — GEMU",
    },
  ];
  clearTranscriptsMock.mockClear();
  refetchMeetingsMock.mockClear();
  setCurrentMeetingMock.mockClear();
  navigateWorkspaceMock.mockClear();
  toastSuccessMock.mockClear();
  toastErrorMock.mockClear();
  stopRecordingIpcMock.mockClear();
  discardRecordingIpcMock.mockClear();
  getMeetingMetadataMock.mockClear();
  recordingStoppedListener = null;
  stopHandler = async () => ({
    folder_path: "C:\\Recordings\\m1",
    meeting_id: "meeting-123",
  });
  discardResponse = {
    brief_key: null,
    meeting_id: "meeting-123",
  };
});

afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = undefined;
});

describe("ActiveRecordingBanner", () => {
  test("displays live status, elapsed MM:SS, title, and Return/Stop/Discard actions", async () => {
    await act(async () => {
      renderer = create(
        <RecordingStopProvider>
          <ActiveRecordingBanner />
        </RecordingStopProvider>
      );
    });

    const root = renderer!.root;
    const text = textOf(root);
    expect(text).toContain("Recording");
    expect(text).toContain("01:15");
    expect(text).toContain("Call Brad Standridge — GEMU");

    const returnButton = findButton(root, "Return");
    expect(returnButton).toBeDefined();
    await act(async () => {
      returnButton!.props.onClick();
    });
    expect(navigateWorkspaceMock).toHaveBeenCalledWith("/");
    navigateWorkspaceMock.mockClear();

    const discardButton = findButton(root, "Discard");
    expect(discardButton).toBeDefined();
    await act(async () => {
      discardButton!.props.onClick();
    });
    expect(discardRecordingIpcMock).not.toHaveBeenCalled();
    expect(
      root.findAllByProps({ "data-testid": "banner-discard-dialog" })
    ).toHaveLength(1);

    const confirmDiscard = findButton(root, "Discard recording");
    expect(confirmDiscard).toBeDefined();
    await act(async () => {
      confirmDiscard!.props.onClick();
    });

    expect(discardRecordingIpcMock).toHaveBeenCalledTimes(1);
    expect(toastSuccessMock).toHaveBeenCalledWith("Recording discarded");
    expect(navigateWorkspaceMock).toHaveBeenCalledWith("/");
  });

  test("falls back cleanly when active meeting is not yet in meetings list and disables Stop/Discard while stopping", async () => {
    meetingsList = [];
    recordingState.isRecording = false;
    recordingState.isStopping = true;
    recordingState.statusMessage = "Stopping recording…";

    await act(async () => {
      renderer = create(
        <RecordingStopProvider>
          <ActiveRecordingBanner />
        </RecordingStopProvider>
      );
    });

    const root = renderer!.root;
    expect(textOf(root)).toContain("Stopping recording…");
    expect(textOf(root)).not.toContain("·");
    expect(findButton(root, "Stop")!.props.disabled).toBe(true);
    expect(findButton(root, "Discard")!.props.disabled).toBe(true);
    expect(findButton(root, "Return")!.props.disabled).toBeUndefined();
  });
});

describe("RecordingStopProvider stop navigation suppression", () => {
  test("suppresses stop navigation when stopRecording({ navigate: false }) races with recording-stopped", async () => {
    let stopApi: ReturnType<typeof useRecordingStop> | null = null;

    function CaptureStop() {
      stopApi = useRecordingStop();

      return null;
    }

    stopHandler = async () => {
      // Simulate Rust emitting `recording-stopped` before `invoke("stop_recording")` resolves.
      recordingStoppedListener?.({
        folder_path: "C:\\Recordings\\m1",
        meeting_id: "meeting-123",
        meeting_name: "Call Brad Standridge — GEMU",
      });

      return {
        folder_path: "C:\\Recordings\\m1",
        meeting_id: "meeting-123",
      };
    };

    await act(async () => {
      renderer = create(
        <RecordingStopProvider>
          <CaptureStop />
        </RecordingStopProvider>
      );
    });

    let stopped = false;
    await act(async () => {
      stopped = await stopApi!.stopRecording({ navigate: false });
    });

    expect(stopped).toBe(true);
    expect(refetchMeetingsMock).toHaveBeenCalledTimes(1);
    expect(setCurrentMeetingMock).not.toHaveBeenCalled();
    expect(navigateWorkspaceMock).not.toHaveBeenCalled();
    expect(recordingState.setStatus).toHaveBeenLastCalledWith(
      RecordingStatus.IDLE
    );
  });

  test("navigates by default and returns false on error", async () => {
    let stopApi: ReturnType<typeof useRecordingStop> | null = null;

    function CaptureStop() {
      stopApi = useRecordingStop();

      return null;
    }

    await act(async () => {
      renderer = create(
        <RecordingStopProvider>
          <CaptureStop />
        </RecordingStopProvider>
      );
    });

    let stopped = false;
    await act(async () => {
      stopped = await stopApi!.stopRecording();
    });

    expect(stopped).toBe(true);
    expect(navigateWorkspaceMock).toHaveBeenCalledWith(
      "/meeting-details?id=meeting-123"
    );

    stopHandler = async () => {
      throw new Error("No recording in progress");
    };

    await act(async () => {
      stopped = await stopApi!.stopRecording({ navigate: false });
    });

    expect(stopped).toBe(false);
    expect(toastErrorMock).toHaveBeenCalledTimes(1);
  });
});
