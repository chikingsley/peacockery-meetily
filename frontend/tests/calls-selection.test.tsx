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

const originalRecordingStart = {
  ...(await import("../src/hooks/useRecordingStart")),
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
  mock.module("../src/hooks/useRecordingStart", () => originalRecordingStart);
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
      source: "https://trello.com/c/alpha",
    },
    {
      id: "call-b",
      editable: true,
      title: "Call Bob Beta at 602-555-0202 about pump delivery",
      number: "+16025550202",
      due: "2026-11-30T18:00:00Z",
      highPriority: false,
      company: "Beta Pumps | Intro",
      source: "https://trello.com/c/beta",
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
      source: "https://trello.com/c/gamma",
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

mock.module("../src/contexts/RecordingStateContext", () => ({
  ...originalRecordingState,
  useRecordingState: () => ({
    isRecording: false,
    isStartingRecording: false,
    isStopping: false,
  }),
}));

const startCalls: unknown[][] = [];

mock.module("../src/hooks/useRecordingStart", () => ({
  useRecordingStart: () => ({
    startRecording: async (...args: unknown[]) => {
      startCalls.push(args);
    },
  }),
}));

mock.module("../src/services/voiceService", () => ({
  ...originalVoiceService,
  voiceService: {
    ...originalVoiceService.voiceService,
    callAttempts: async () => [],
    callChangeStatus: async () => null,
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
    expect(startCalls[0]?.[0]).toBe("Call Alice Alpha — Alpha Valves");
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
});
