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

import type { DiscardRecordingResult } from "@/types/voice";

const originalAlertDialog = {
  ...(await import("../src/components/ui/alert-dialog")),
};

const originalLiveAudioStrip = {
  ...(await import("../src/components/LiveAudioStrip")),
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
  mock.module("../src/components/LiveAudioStrip", () => originalLiveAudioStrip);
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
  isRecording: true,
  isPaused: false,
  isStartingRecording: false,
  isStopping: false,
  statusMessage: undefined as string | undefined,
  setStatus: mock(() => {}),
};

const clearTranscriptsMock = mock(() => {});
const refetchMeetingsMock = mock(async () => {});
const setCurrentMeetingMock = mock(() => {});
const navigateWorkspaceMock = mock(() => {});
const toastSuccessMock = mock(() => {});
const toastErrorMock = mock(() => {});

let discardResponse: DiscardRecordingResult = {
  meeting_id: "meeting-123",
  brief_key: null,
};

const discardRecordingIpcMock = mock(async () => discardResponse);

mock.module("../src/components/ui/alert-dialog", () => ({
  ...originalAlertDialog,
  AlertDialog: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? <div data-testid="discard-dialog">{children}</div> : null,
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

mock.module("../src/components/LiveAudioStrip", () => ({
  ...originalLiveAudioStrip,
  LiveAudioStrip: () => <div data-testid="live-audio-strip" />,
}));

mock.module("../src/contexts/RecordingStateContext", () => ({
  ...originalRecordingState,
  useRecordingState: () => recordingState,
}));

mock.module("../src/contexts/MeetingContext", () => ({
  ...originalMeeting,
  useMeetings: () => ({
    currentMeeting: { id: "meeting-123", title: "Scratch call" },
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
    success: toastSuccessMock,
    error: toastErrorMock,
  },
}));

mock.module("../src/services/voiceService", () => ({
  ...originalVoiceService,
  voiceService: {
    ...originalVoiceService.voiceService,
    discardRecording: discardRecordingIpcMock,
    onRecordingStopped: async () => () => {},
    onRecordingDiscarded: async () => () => {},
    onRecordingStarted: async () => () => {},
  },
}));

const { RecordingStopProvider } =
  await import("../src/contexts/RecordingStopContext");

const { RecordingControls } =
  await import("../src/components/RecordingControls");

function textOf(node: ReactTestInstance): string {
  return node.children
    .map((child) => (child instanceof Object ? textOf(child) : child))
    .join("");
}

let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
  recordingState.isRecording = true;
  recordingState.isPaused = false;
  recordingState.isStartingRecording = false;
  recordingState.isStopping = false;
  recordingState.statusMessage = undefined;
  recordingState.setStatus.mockClear();
  clearTranscriptsMock.mockClear();
  refetchMeetingsMock.mockClear();
  setCurrentMeetingMock.mockClear();
  navigateWorkspaceMock.mockClear();
  toastSuccessMock.mockClear();
  toastErrorMock.mockClear();
  discardRecordingIpcMock.mockClear();
  discardResponse = { meeting_id: "meeting-123", brief_key: null };
});

afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = undefined;
});

describe("RecordingControls discard flow", () => {
  test("requires confirmation before discarding and cleans up back to Home", async () => {
    await act(async () => {
      renderer = create(
        <RecordingStopProvider>
          <RecordingControls />
        </RecordingStopProvider>
      );
    });

    const root = renderer!.root;
    expect(
      root.findAllByProps({ "data-testid": "discard-dialog" })
    ).toHaveLength(0);

    const discardTrigger = root
      .findAllByType("button")
      .find((b) => textOf(b) === "Discard");

    expect(discardTrigger).toBeDefined();

    await act(async () => {
      discardTrigger!.props.onClick();
    });

    expect(discardRecordingIpcMock).not.toHaveBeenCalled();
    expect(
      root.findAllByProps({ "data-testid": "discard-dialog" })
    ).toHaveLength(1);

    const confirmButton = root
      .findAllByType("button")
      .find((b) => textOf(b) === "Discard recording");

    expect(confirmButton).toBeDefined();

    await act(async () => {
      confirmButton!.props.onClick();
    });

    expect(discardRecordingIpcMock).toHaveBeenCalledTimes(1);
    expect(clearTranscriptsMock).toHaveBeenCalledTimes(1);
    expect(refetchMeetingsMock).toHaveBeenCalledTimes(1);
    expect(setCurrentMeetingMock).toHaveBeenCalledWith(null);
    expect(toastSuccessMock).toHaveBeenCalledWith("Recording discarded");
    expect(navigateWorkspaceMock).toHaveBeenCalledWith("/");
  });

  test("returns to the originating call task when discarding a phone call", async () => {
    discardResponse = { meeting_id: "meeting-456", brief_key: "task:abc-1" };

    await act(async () => {
      renderer = create(
        <RecordingStopProvider>
          <RecordingControls />
        </RecordingStopProvider>
      );
    });

    const root = renderer!.root;

    const discardTrigger = root
      .findAllByType("button")
      .find((b) => textOf(b) === "Discard");

    await act(async () => {
      discardTrigger!.props.onClick();
    });

    const confirmButton = root
      .findAllByType("button")
      .find((b) => textOf(b) === "Discard recording");

    await act(async () => {
      confirmButton!.props.onClick();
    });

    expect(navigateWorkspaceMock).toHaveBeenCalledWith(
      "/calls?task=task%3Aabc-1"
    );
  });

  test("renders the discarding status message while tearing down", async () => {
    recordingState.isRecording = false;
    recordingState.isStopping = true;
    recordingState.statusMessage = "Discarding recording…";

    await act(async () => {
      renderer = create(
        <RecordingStopProvider>
          <RecordingControls />
        </RecordingStopProvider>
      );
    });

    const status = renderer!.root.findByProps({ role: "status" });
    expect(textOf(status)).toContain("Discarding recording…");
  });
});
