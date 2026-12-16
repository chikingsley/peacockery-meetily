import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";

import { act, create } from "react-test-renderer";
import type { ReactTestRenderer, ReactTestInstance } from "react-test-renderer";

const originalNavigation = { ...(await import("next/navigation")) };

const originalCalendar = {
  ...(await import("../src/contexts/CalendarContext")),
};

const originalRecordingState = {
  ...(await import("../src/contexts/RecordingStateContext")),
};

const originalRecordingStop = {
  ...(await import("../src/contexts/RecordingStopContext")),
};

const originalRecordingStart = {
  ...(await import("../src/hooks/useRecordingStart")),
};

const originalWorkspaceLink = {
  ...(await import("../src/components/WorkspaceLink")),
};

const originalVoiceService = {
  ...(await import("../src/services/voiceService")),
};

const originalPublication = {
  ...(await import("../src/components/Publication")),
};

afterAll(() => {
  mock.module("next/navigation", () => originalNavigation);
  mock.module("../src/contexts/CalendarContext", () => originalCalendar);
  mock.module(
    "../src/contexts/RecordingStateContext",
    () => originalRecordingState
  );
  mock.module(
    "../src/contexts/RecordingStopContext",
    () => originalRecordingStop
  );
  mock.module("../src/hooks/useRecordingStart", () => originalRecordingStart);
  mock.module("../src/components/WorkspaceLink", () => originalWorkspaceLink);
  mock.module("../src/services/voiceService", () => originalVoiceService);
  mock.module("../src/components/Publication", () => originalPublication);
});

const now = Date.parse("2026-11-30T16:00:00Z");

const snapshot = {
  observed: "2026-11-30T15:59:00Z",
  events: [
    {
      id: "evt-1",
      title: "Upcoming Review",
      start: "2026-11-30T18:00:00Z",
      end: "2026-11-30T19:00:00Z",
      location: "Teams",
      online: true,
      organizer: null,
      invitees: [],
    },
  ],
  calls: [
    {
      id: "call-a",
      editable: true,
      title: "Call Alice Alpha at 480-555-0101 about valve quote",
      number: "+14805550101",
      due: "2026-11-30T17:00:00Z",
      highPriority: false,
      company: "Alpha Valves | Intro",
      source: "https://tracker.example.test/c/alpha",
    },
    {
      id: "call-b",
      editable: true,
      title: "Call Bob Beta at 602-555-0202 about pump delivery",
      number: "+16025550202",
      due: "2026-11-30T18:00:00Z",
      highPriority: false,
      company: "Beta Pumps | Intro",
      source: "https://tracker.example.test/c/beta",
    },
    {
      id: "call-c",
      editable: true,
      completed: true,
      title: "Call Carol Gamma at 602-555-0303 about gasket spec",
      number: "+16025550303",
      due: "2026-11-29T18:00:00Z",
      highPriority: false,
      company: "Gamma Seals | Intro",
      source: "https://tracker.example.test/c/gamma",
    },
  ],
};

mock.module("next/navigation", () => ({
  ...originalNavigation,
  useSearchParams: () => new URLSearchParams(),
}));

mock.module("../src/contexts/CalendarContext", () => ({
  ...originalCalendar,
  useCalendar: () => ({
    snapshot,
    now,
    checked: true,
    error: "",
    refresh: async () => {},
  }),
}));

const mockRecordingState = {
  isRecording: false,
  isStartingRecording: false,
  isStopping: false,
  meetingId: null as string | null,
};

let stopResult = true;
const stopCalls: unknown[][] = [];

mock.module("../src/contexts/RecordingStateContext", () => ({
  ...originalRecordingState,
  useRecordingState: () => mockRecordingState,
}));

mock.module("../src/contexts/RecordingStopContext", () => ({
  ...originalRecordingStop,
  useRecordingStop: () => ({
    stopRecording: async (...args: unknown[]) => {
      stopCalls.push(args);

      return stopResult;
    },
    discardRecording: async () => {},
  }),
}));

const startCalls: unknown[][] = [];
let nextStartId: string | undefined;

mock.module("../src/hooks/useRecordingStart", () => ({
  useRecordingStart: () => ({
    startRecording: async (...args: unknown[]) => {
      startCalls.push(args);

      return nextStartId;
    },
  }),
}));

const navigatedTo: string[] = [];

mock.module("../src/components/WorkspaceLink", () => ({
  ...originalWorkspaceLink,
  navigateWorkspace: (href: string) => {
    navigatedTo.push(href);
  },
}));

let mockAttempts: {
  meeting_id: string;
  title: string;
  created_at: string;
  number: string | null;
  name: string | null;
  manual_outcome: string | null;
  reviewed: boolean;
  editable: boolean;
  outcomes: { kind: string }[];
}[] = [];

const dialedNumbers: string[] = [];

mock.module("../src/services/voiceService", () => ({
  ...originalVoiceService,
  voiceService: {
    ...originalVoiceService.voiceService,
    callAttempts: async () => mockAttempts,
    callChangeStatus: async () => null,
    dialPhone: async (number: string) => {
      dialedNumbers.push(number);
    },
    meetingBrief: async () => ({ notes: "", version: 0 }),
  },
}));

mock.module("../src/components/Publication", () => ({
  ...originalPublication,
  PublicationChoice: ({
    enabled,
    onChange,
  }: {
    enabled: boolean | null;
    onChange: (value: boolean) => void;
  }) => (
    <button
      type="button"
      role="switch"
      data-testid="publication-choice"
      aria-checked={Boolean(enabled)}
      onClick={() => onChange(!enabled)}
    >
      {enabled ? "Publish on" : "Publish off"}
    </button>
  ),
}));

const { default: Calls } = await import("../src/app/calls/page");

let renderer: ReactTestRenderer | undefined;

afterEach(async () => {
  startCalls.length = 0;
  stopCalls.length = 0;
  navigatedTo.length = 0;
  dialedNumbers.length = 0;
  mockAttempts = [];
  stopResult = true;
  nextStartId = undefined;
  mockRecordingState.isRecording = false;
  mockRecordingState.isStartingRecording = false;
  mockRecordingState.isStopping = false;
  mockRecordingState.meetingId = null;
  await act(() => renderer?.unmount());
  renderer = undefined;
});

function textOf(node: ReactTestInstance): string {
  return node.children
    .map((child) => (child instanceof Object ? textOf(child) : child))
    .join("");
}

function findButtonByText(root: ReactTestInstance, match: string) {
  return root.findAllByType("button").find((b) => textOf(b).includes(match));
}

describe("Calls page selection and separation", () => {
  test("switching between editable call tasks replaces details without stacking contacts", async () => {
    await act(async () => {
      renderer = create(<Calls />);
    });

    const root = renderer!.root;
    const allText = textOf(root);
    expect(allText).not.toContain("Meeting Prep");
    expect(allText).not.toContain("Upcoming Review");

    const alphaRow = findButtonByText(root, "Alpha Valves");
    expect(alphaRow).toBeDefined();

    await act(async () => {
      alphaRow!.props.onClick();
    });

    expect(root.findAllByProps({ "aria-label": "Call contacts" })).toHaveLength(
      1
    );
    expect(textOf(root)).toContain("Call Alice Alpha");
    expect(textOf(root)).toContain("(480) 555-0101");
    expect(textOf(root)).not.toContain("Call Bob Beta");

    const betaRow = findButtonByText(root, "Beta Pumps");
    expect(betaRow).toBeDefined();

    await act(async () => {
      betaRow!.props.onClick();
    });

    expect(root.findAllByProps({ "aria-label": "Call contacts" })).toHaveLength(
      1
    );
    expect(textOf(root)).toContain("Call Bob Beta");
    expect(textOf(root)).toContain("(602) 555-0202");
    expect(textOf(root)).not.toContain("Call Alice Alpha");
    expect(textOf(root)).not.toContain("(480) 555-0101");

    await act(async () => {
      alphaRow!.props.onClick();
    });

    expect(root.findAllByProps({ "aria-label": "Call contacts" })).toHaveLength(
      1
    );
    expect(textOf(root)).toContain("Call Alice Alpha");
    expect(textOf(root)).not.toContain("Call Bob Beta");
  });

  test("defaults call publication to off and allows toggling before starting", async () => {
    await act(async () => {
      renderer = create(<Calls />);
    });

    const root = renderer!.root;
    const alphaRow = findButtonByText(root, "Alpha Valves");
    expect(alphaRow).toBeDefined();
    await act(async () => {
      alphaRow!.props.onClick();
    });

    const pubToggle = root.findByProps({ "data-testid": "publication-choice" });
    expect(pubToggle.props["aria-checked"]).toBe(false);

    const dialButton = findButtonByText(root, "Call Alice Alpha");
    expect(dialButton).toBeDefined();
    await act(async () => {
      dialButton!.props.onClick();
    });
    expect(startCalls[0]?.[0]).toBe("Call Alice Alpha - Alpha Valves");
    expect(startCalls[0]?.[3]).toBe(false);

    await act(async () => {
      pubToggle.props.onClick();
    });
    expect(pubToggle.props["aria-checked"]).toBe(true);

    await act(async () => {
      dialButton!.props.onClick();
    });
    expect(startCalls[1]?.[3]).toBe(true);
  });

  test("groups completed calls under a collapsible Completed section with Reopen", async () => {
    await act(async () => {
      renderer = create(<Calls />);
    });

    const root = renderer!.root;
    expect(textOf(root)).toContain("Alpha Valves");
    expect(textOf(root)).not.toContain("Gamma Seals");

    const completedToggle = findButtonByText(root, "Completed (1)");
    expect(completedToggle).toBeDefined();
    expect(completedToggle!.props["aria-expanded"]).toBe(false);

    await act(async () => {
      completedToggle!.props.onClick();
    });

    expect(textOf(root)).toContain("Gamma Seals");
    const gammaRow = findButtonByText(root, "Gamma Seals");
    expect(gammaRow).toBeDefined();

    await act(async () => {
      gammaRow!.props.onClick();
    });

    expect(textOf(root)).toContain("Reopen");
    expect(textOf(root)).not.toContain("Mark complete");
  });

  test("shows Recording now and supports one-click End & call handoff while recording", async () => {
    mockRecordingState.isRecording = true;
    mockRecordingState.meetingId = "meeting-active-1";
    nextStartId = "meeting-next-2";
    mockAttempts = [
      {
        meeting_id: "meeting-active-1",
        title: "Call Alice Alpha - Alpha Valves",
        created_at: "2026-11-30T16:05:00Z",
        number: "+14805550101",
        name: "Alice Alpha",
        manual_outcome: null,
        reviewed: false,
        editable: true,
        outcomes: [],
      },
    ];

    await act(async () => {
      renderer = create(<Calls />);
    });

    const root = renderer!.root;
    const alphaRow = findButtonByText(root, "Alpha Valves");
    expect(alphaRow).toBeDefined();

    await act(async () => {
      alphaRow!.props.onClick();
    });

    expect(textOf(root)).toContain("Recording now");
    expect(textOf(root)).not.toContain("Awaiting transcript review");

    const handoffButton = findButtonByText(root, "End & call Alice Alpha");
    expect(handoffButton).toBeDefined();
    expect(handoffButton!.props.disabled).toBe(false);

    await act(async () => {
      await handoffButton!.props.onClick();
    });

    expect(stopCalls).toEqual([[{ navigate: false }]]);
    expect(startCalls).toHaveLength(1);
    expect(startCalls[0]?.[0]).toBe("Call Alice Alpha - Alpha Valves");
    expect(startCalls[0]?.[6]).toEqual({ afterStop: true });
    expect(navigatedTo).toEqual(["/"]);
    expect(dialedNumbers).toEqual(["+14805550101"]);
  });

  test("aborts back-to-back call start if stopRecording fails and disables while stopping", async () => {
    mockRecordingState.isRecording = true;
    mockRecordingState.meetingId = "meeting-active-1";
    stopResult = false;

    await act(async () => {
      renderer = create(<Calls />);
    });

    const root = renderer!.root;
    const alphaRow = findButtonByText(root, "Alpha Valves");
    await act(async () => {
      alphaRow!.props.onClick();
    });

    const handoffButton = findButtonByText(root, "End & call Alice Alpha");
    await act(async () => {
      await handoffButton!.props.onClick();
    });

    expect(stopCalls).toEqual([[{ navigate: false }]]);
    expect(startCalls).toHaveLength(0);

    await act(() => renderer?.unmount());
    renderer = undefined;

    mockRecordingState.isRecording = false;
    mockRecordingState.isStopping = true;

    await act(async () => {
      renderer = create(<Calls />);
    });

    const stoppingRoot = renderer!.root;
    const row = findButtonByText(stoppingRoot, "Alpha Valves");
    await act(async () => {
      row!.props.onClick();
    });

    const callButton = findButtonByText(stoppingRoot, "Call Alice Alpha");
    expect(callButton!.props.disabled).toBe(true);
  });
});
