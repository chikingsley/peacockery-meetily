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
  ],
};

mock.module("next/navigation", () => ({
  ...originalNavigation,
  useSearchParams: () => new URLSearchParams(),
}));

mock.module("../src/contexts/CalendarContext", () => ({
  ...originalCalendar,
  useCalendar: () => ({ snapshot, now, checked: true, error: "" }),
}));

mock.module("../src/contexts/RecordingStateContext", () => ({
  ...originalRecordingState,
  useRecordingState: () => ({
    isRecording: false,
    isStartingRecording: false,
    isStopping: false,
  }),
}));

mock.module("../src/hooks/useRecordingStart", () => ({
  useRecordingStart: () => ({
    startRecording: async () => {
      /* Test stub. */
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
  usePublicationDefault: () => ({ enabled: true, setEnabled: () => {} }),
  PublicationChoice: () => null,
}));

const { default: Calls } = await import("../src/app/calls/page");

let renderer: ReactTestRenderer | undefined;

afterEach(async () => {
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
});
