import { describe, expect, test } from "bun:test";

import type { AudioDevice, CalendarEvent } from "@/types/voice";

import { systemDevices } from "./audio-devices";
import {
  callAttemptStatusLabel,
  callContactButtonLabel,
  callContacts,
  callRecordingTitle,
  calendarPhase,
  calendarTimeLeft,
  formatAgendaDay,
  formatAgendaTime,
  formatCallOutcome,
  formatPhoenixDate,
  formatPhoenixDateTime,
  formatShortPhoenixDay,
  orderedCalls,
  meetingPlatform,
  eventsToday,
  phoenixDateTimeToIso,
  suggestedMode,
} from "./recording-context";

const event: CalendarEvent = {
  id: "x",
  title: "Weekly engineering",
  start: "2026-11-16T16:30:00Z",
  end: "2026-11-16T17:30:00Z",
  location: "2F Large Conference Room",
  online: true,
  organizer: null,
  invitees: [],
};

describe("calendar recording context", () => {
  test("calendar rows change at the scheduled boundaries", () => {
    expect(calendarPhase(event, Date.parse(event.start) - 1)).toBe("upcoming");
    expect(calendarPhase(event, Date.parse(event.start))).toBe("current");
    expect(calendarTimeLeft(event.end, Date.parse(event.end) - 1)).toBe(
      "1 min left"
    );
    expect(calendarPhase(event, Date.parse(event.end))).toBe("ended");
  });
  test("an automatically added Teams link does not override a physical room", () => {
    expect(suggestedMode(event)).toBe("in_person");
    expect(
      suggestedMode({ ...event, location: "Microsoft Teams Meeting" })
    ).toBe("online");
    expect(suggestedMode({ ...event, location: "", online: false })).toBe(
      "in_person"
    );
  });
  test("Zoom in the Outlook location enables computer audio even when Outlook says offline", () => {
    const location = "https://asu.zoom.us/j/12345";
    expect(suggestedMode({ ...event, online: false, location })).toBe("online");
    expect(meetingPlatform(location)).toBe("Zoom");
    expect(
      suggestedMode({
        ...event,
        online: false,
        location: "https://maps.google.com",
      })
    ).toBe("in_person");
  });
  test("today follows Arizona midnight rather than the computer timezone", () => {
    expect(eventsToday([event], new Date("2026-11-17T06:59:00Z"))).toHaveLength(
      1
    );
    expect(eventsToday([event], new Date("2026-11-17T07:00:00Z"))).toHaveLength(
      0
    );
  });
});

test("call priorities respect the Phoenix day and keep undated calls last", () => {
  const base = { id: "", title: "", number: "", company: "", source: "" };

  const calls = [
    { ...base, title: "undated", due: "", highPriority: true },
    { ...base, title: "future", due: "2026-11-25T16:00Z", highPriority: true },
    { ...base, title: "normal", due: "2026-11-24T14:00Z" },
    { ...base, title: "urgent", due: "2026-11-24T14:30Z", highPriority: true },
  ];

  expect(
    orderedCalls(calls, Date.parse("2026-11-25T01:00Z")).map((c) => c.title)
  ).toEqual(["urgent", "normal", "future", "undated"]);
});

test("an ordered call keeps alternate people and numbers on the same task", () => {
  const task = {
    id: "t",
    due: "",
    company: "Supplier",
    source: "",
    number: "+12025550100",
    title:
      "Call Frank Smith at 202-555-0100 to confirm a tour. If Frank is unavailable, call Jake Zemer at 202-555-0101, then the office at 202-555-0102.",
  };

  expect(callContacts(task)).toEqual([
    { name: "Frank Smith", number: "+12025550100" },
    { name: "Jake Zemer", number: "+12025550101" },
    { name: "office", number: "+12025550102" },
  ]);
});

test("callRecordingTitle produces clean short starting titles for call tasks", () => {
  expect(
    callRecordingTitle(
      {
        company: "GEMU | Intro",
        title:
          "Call Brad Standridge at 678-429-9399 about budgetary pricing for our GEMU CleanStar C60/C67 and 677 valve BOM.",
      },
      { name: "Brad Standridge" }
    )
  ).toBe("Call Brad Standridge — GEMU");

  expect(
    callRecordingTitle(
      {
        company: "Asahi | Intro",
        title: "Call Steve Cardwell ... then the office at 800-343-3618.",
      },
      { name: "office" }
    )
  ).toBe("Call Asahi (office)");

  expect(
    callRecordingTitle(
      {
        company: "Dircks Logistics | Intro",
        title: "Call Dircks Logistics at 602-267-9401 for pallet positions.",
      },
      { name: "Dircks Logistics" }
    )
  ).toBe("Call Dircks Logistics");

  expect(
    callRecordingTitle(
      {
        company: "Quicksilver Express Courier | Intro",
        title: "Call Quicksilver Phoenix dispatch at 602-272-7200.",
      },
      { name: "Quicksilver Phoenix dispatch" }
    )
  ).toBe("Call Quicksilver Phoenix dispatch");

  expect(
    callRecordingTitle(
      {
        company: "Supplier outreach | November 30 follow-up batch",
        title: "Call Luis Ledezma at Crescent Electric.",
      },
      { name: "Luis Ledezma" }
    )
  ).toBe("Call Luis Ledezma");

  expect(
    callRecordingTitle(
      {
        company: "GEMU | Intro",
        title: "Call Brad Standridge at 678-429-9399.",
      },
      undefined
    )
  ).toBe("Call GEMU");

  expect(
    callRecordingTitle(
      {
        company: "",
        title: "Call Andrew at Piedmont Plastics for product line card.",
      },
      { name: "Andrew at Piedmont Plastics" }
    )
  ).toBe("Call Andrew at Piedmont Plastics");
});

test("call outcomes map to consistent human labels", () => {
  expect(formatCallOutcome("conversation")).toBe("Spoke with contact");
  expect(formatCallOutcome("voicemail_left")).toBe("Voicemail left");
  expect(formatCallOutcome("no_answer")).toBe("No answer");
  expect(formatCallOutcome("undetermined")).toBe("Outcome unclear");
  expect(formatCallOutcome("unknown")).toBe("Outcome unclear");
  expect(formatCallOutcome(null)).toBe("Outcome unclear");
});

test("callAttemptStatusLabel distinguishes live recording from awaiting review", () => {
  const baseRow = {
    meeting_id: "meeting-live",
    manual_outcome: null,
    reviewed: false,
    outcomes: [],
  };

  expect(callAttemptStatusLabel(baseRow, "meeting-live")).toEqual({
    isLiveRecording: true,
    label: "Recording now",
  });

  expect(
    callAttemptStatusLabel(
      { ...baseRow, manual_outcome: "no_answer" },
      "meeting-live"
    )
  ).toEqual({
    isLiveRecording: true,
    label: "Recording now · No answer",
  });

  expect(callAttemptStatusLabel(baseRow, "meeting-other")).toEqual({
    isLiveRecording: false,
    label: "Awaiting transcript review",
  });

  expect(callAttemptStatusLabel({ ...baseRow, reviewed: true }, null)).toEqual({
    isLiveRecording: false,
    label: "Outcome unclear",
  });

  expect(
    callAttemptStatusLabel(
      { ...baseRow, outcomes: [{ kind: "voicemail_left" }] },
      null
    )
  ).toEqual({
    isLiveRecording: false,
    label: "Voicemail left",
  });
});

test("callContactButtonLabel switches to End & call while a recording is active", () => {
  expect(callContactButtonLabel("Alice Alpha")).toBe("Call Alice Alpha");
  expect(callContactButtonLabel("Alice Alpha", false)).toBe("Call Alice Alpha");
  expect(callContactButtonLabel("Alice Alpha", true)).toBe(
    "End & call Alice Alpha"
  );
});

test("Phoenix date and time helpers format in America/Phoenix without DST", () => {
  const iso = "2026-11-16T16:30:00Z";
  expect(formatAgendaTime(iso)).toBe("9:30 AM");
  expect(formatAgendaDay(iso)).toBe("Monday, November 16");
  expect(formatShortPhoenixDay(Date.parse(iso))).toBe("Mon, Nov 16");
  expect(formatPhoenixDateTime(iso)).toBe("Nov 16, 9:30 AM");
  expect(formatPhoenixDate(iso)).toBe("Nov 16, 2026");
  expect(phoenixDateTimeToIso("2026-11-16T09:30")).toBe(
    "2026-11-16T16:30:00.000Z"
  );
});

test("systemDevices orders all-system loopback first, then Chrome, then endpoints", () => {
  const devices: AudioDevice[] = [
    { name: "Speakers (Realtek)", device_type: "Output" },
    { name: "app:chrome", device_type: "Output", label: "Chrome" },
    { name: "Microphone", device_type: "Input" },
    { name: "app:system", device_type: "Output", label: "All computer audio" },
  ];

  expect(systemDevices(devices).map((d) => d.name)).toEqual([
    "app:system",
    "app:chrome",
    "Speakers (Realtek)",
  ]);
});
