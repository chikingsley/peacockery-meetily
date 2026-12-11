import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";

import { act, create } from "react-test-renderer";
import type { ReactTestInstance, ReactTestRenderer } from "react-test-renderer";

const originalCalendar = {
  ...(await import("../src/contexts/CalendarContext")),
};

const originalMeeting = { ...(await import("../src/contexts/MeetingContext")) };

const originalVoiceService = {
  ...(await import("../src/services/voiceService")),
};

afterAll(() => {
  mock.module("../src/contexts/CalendarContext", () => originalCalendar);
  mock.module("../src/contexts/MeetingContext", () => originalMeeting);
  mock.module("../src/services/voiceService", () => originalVoiceService);
});

const now = Date.parse("2026-11-30T16:00:00Z");

const snapshot = {
  observed: "2026-11-30T15:59:00Z",
  events: [
    {
      id: "evt-a",
      title: "Morning Standup",
      start: "2026-11-30T17:00:00Z",
      end: "2026-11-30T17:30:00Z",
      location: "Microsoft Teams Meeting",
      online: true,
      organizer: null,
      invitees: [],
    },
    {
      id: "evt-b",
      title: "Vendor Sync",
      start: "2026-11-30T19:00:00Z",
      end: "2026-11-30T20:00:00Z",
      location: "Conference Room B",
      online: false,
      organizer: null,
      invitees: [],
    },
  ],
  calls: [],
};

const briefReads: string[] = [];

mock.module("../src/contexts/CalendarContext", () => ({
  ...originalCalendar,
  useCalendar: () => ({ snapshot, now, checked: true, error: "" }),
}));

mock.module("../src/contexts/MeetingContext", () => ({
  ...originalMeeting,
  useMeetings: () => ({ meetings: [] }),
}));

mock.module("../src/services/voiceService", () => ({
  ...originalVoiceService,
  voiceService: {
    ...originalVoiceService.voiceService,
    callAttempts: async () => [],
    meetingBrief: async (key: string) => {
      briefReads.push(key);

      return { notes: `Notes for ${key}`, version: 1 };
    },
  },
}));

const { RecordingSetup } =
  await import("../src/app/_components/RecordingSetup");

let renderer: ReactTestRenderer | undefined;

afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = undefined;
  briefReads.length = 0;
});

function textOf(node: ReactTestInstance): string {
  return node.children
    .map((child) => (child instanceof Object ? textOf(child) : child))
    .join("");
}

describe("RecordingSetup inline Meeting Prep", () => {
  test("toggles read-first MeetingBrief inline on scheduled meetings and opens editor on Edit", async () => {
    await act(async () => {
      renderer = create(<RecordingSetup canStart onEventChange={() => {}} />);
    });

    const root = renderer!.root;
    expect(root.findAllByType("textarea")).toHaveLength(0);
    expect(textOf(root)).not.toContain("Notes for event:evt-a");

    const prepButtons = root
      .findAllByType("button")
      .filter((b) => textOf(b) === "Prep");

    expect(prepButtons).toHaveLength(2);

    await act(async () => {
      prepButtons[0].props.onClick();
    });

    // Read-first mode shows the saved notes without a raw textarea wall.
    expect(root.findAllByType("textarea")).toHaveLength(0);
    expect(textOf(root)).toContain("Notes for event:evt-a");
    expect(briefReads).toContain("event:evt-a");

    const editButton = root
      .findAllByType("button")
      .find((b) => textOf(b).includes("Edit"));

    expect(editButton).toBeDefined();

    await act(async () => {
      editButton!.props.onClick();
    });

    const editors = root.findAllByType("textarea");
    expect(editors).toHaveLength(1);
    expect(editors[0].props.value).toBe("Notes for event:evt-a");

    await act(async () => {
      prepButtons[1].props.onClick();
    });

    expect(root.findAllByType("textarea")).toHaveLength(0);
    expect(textOf(root)).toContain("Notes for event:evt-b");
    expect(briefReads).toContain("event:evt-b");

    await act(async () => {
      prepButtons[1].props.onClick();
    });

    expect(textOf(root)).not.toContain("Notes for event:evt-b");
  });
});
