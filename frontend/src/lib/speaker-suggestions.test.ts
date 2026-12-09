import { describe, expect, test } from "bun:test";

import type { CalendarEvent } from "@/types/voice";

import {
  buildSpeakerSuggestions,
  calendarEventsForMeeting,
  cleanParticipantName,
  isGenericSpeakerLabel,
} from "./speaker-suggestions";

function makeEvent(overrides: Partial<CalendarEvent> = {}): CalendarEvent {
  return {
    end: "2026-12-02T17:00:00Z",
    id: "evt-1",
    invitees: [],
    location: "Microsoft Teams",
    online: true,
    organizer: null,
    start: "2026-12-02T16:00:00Z",
    title: "Project Sync",
    ...overrides,
  };
}

describe("cleanParticipantName", () => {
  test("strips ASCII, fullwidth, and unclosed trailing org tags", () => {
    expect(cleanParticipantName("Chibuzor Ejimofor (Cicahuntek)")).toBe(
      "Chibuzor Ejimofor"
    );
    expect(cleanParticipantName("Watson Tseng （Cicahuntek）")).toBe(
      "Watson Tseng"
    );
    expect(cleanParticipantName("Howard Hsu (Cicahuntek）")).toBe("Howard Hsu");
    expect(cleanParticipantName("Watson Tseng （Cicahuntek")).toBe(
      "Watson Tseng"
    );
  });

  test("flips Last, First while preserving credential and corporate suffixes", () => {
    expect(cleanParticipantName("Brown-Williams, Michole")).toBe(
      "Michole Brown-Williams"
    );
    expect(cleanParticipantName("Wilson, Evan")).toBe("Evan Wilson");
    expect(cleanParticipantName("David Cobb, PE")).toBe("David Cobb, PE");
    expect(cleanParticipantName("Robert Smith, Jr.")).toBe("Robert Smith, Jr.");
    expect(cleanParticipantName("Acme, Inc.")).toBe("Acme, Inc.");
  });

  test("rejects email addresses, empty strings, and non-letter entries", () => {
    expect(cleanParticipantName("")).toBeNull();
    expect(cleanParticipantName("   ")).toBeNull();
    expect(cleanParticipantName("ewilson@jensenhughes.com")).toBeNull();
    expect(cleanParticipantName("12345")).toBeNull();
  });
});

describe("isGenericSpeakerLabel", () => {
  test("recognizes numbered, default, and custom them labels", () => {
    expect(isGenericSpeakerLabel("Me")).toBe(true);
    expect(isGenericSpeakerLabel("Them")).toBe(true);
    expect(isGenericSpeakerLabel("Local speaker")).toBe(true);
    expect(isGenericSpeakerLabel("Automated operator")).toBe(true);
    expect(isGenericSpeakerLabel("Speaker 2")).toBe(true);
    expect(isGenericSpeakerLabel("Them 1")).toBe(true);
    expect(isGenericSpeakerLabel("Local speaker 2")).toBe(true);
    expect(isGenericSpeakerLabel("Remote", "Remote")).toBe(true);
    expect(isGenericSpeakerLabel("Evan Wilson")).toBe(false);
  });
});

describe("calendarEventsForMeeting", () => {
  const evt1 = makeEvent({ id: "evt-1" });

  const evt2 = makeEvent({
    end: "2026-12-02T19:00:00Z",
    id: "evt-2",
    start: "2026-12-02T18:00:00Z",
  });

  test("prefers explicit calendarEvent over briefKey and timestamp", () => {
    expect(
      calendarEventsForMeeting({
        briefKey: "event:evt-2",
        calendarEvent: evt1,
        snapshotEvents: [evt1, evt2],
        timestampMs: Date.parse("2026-12-02T18:10:00Z"),
      })
    ).toEqual([evt1]);
  });

  test("falls back to briefKey lookup and then overlapping snapshot events", () => {
    expect(
      calendarEventsForMeeting({
        briefKey: "event:evt-2",
        snapshotEvents: [evt1, evt2],
      })
    ).toEqual([evt2]);

    expect(
      calendarEventsForMeeting({
        snapshotEvents: [evt1, evt2],
        timestampMs: Date.parse("2026-12-02T15:52:00Z"),
      })
    ).toEqual([evt1]);
  });

  test("skips timestamp overlap fallback for outbound phone calls", () => {
    expect(
      calendarEventsForMeeting({
        briefKey: "task:abc",
        contactName: "Chris Morrison",
        snapshotEvents: [evt1],
        timestampMs: Date.parse("2026-12-02T16:15:00Z"),
      })
    ).toEqual([]);
  });
});

describe("buildSpeakerSuggestions", () => {
  test("orders meLabel, contact, calendar respondents, named speakers, and generic labels", () => {
    const event = makeEvent({
      invitees: [
        { email: "m@jh.com", name: "Brown-Williams, Michole" },
        { email: "e@jh.com", name: "Wilson, Evan" },
        { email: "c@cica.us", name: "Chi (Cicahuntek)" },
        { email: "raw@example.com", name: "raw@example.com" },
        { email: "h@cica.us", name: "Howard Hsu (Cicahuntek）" },
      ],
      organizer: { email: "m@jh.com", name: "Brown-Williams, Michole" },
    });

    const groups = buildSpeakerSuggestions({
      calendarEvents: [event],
      contactName: "Chris Morrison",
      currentSpeaker: "Speaker 2",
      existingSpeakers: ["Speaker 2", "Chi", "Dana Reyes", "Speaker 3"],
      meLabel: "Chi",
      themLabel: "Them",
    });

    expect(groups.people).toEqual([
      { isMe: true, name: "Chi" },
      { name: "Chris Morrison" },
      { name: "Michole Brown-Williams" },
      { name: "Evan Wilson" },
      { name: "Howard Hsu" },
    ]);

    expect(groups.transcript).toEqual([
      { name: "Dana Reyes" },
      { name: "Speaker 3" },
      { name: "Them" },
    ]);
  });

  test("skips generic Primary contact and deduplicates case-insensitively", () => {
    const groups = buildSpeakerSuggestions({
      calendarEvents: [
        makeEvent({
          invitees: [{ email: "evan@example.com", name: "evan wilson" }],
        }),
      ],
      contactName: "Primary contact",
      currentSpeaker: "Evan Wilson",
      existingSpeakers: ["speaker 1", "Speaker 1"],
      meLabel: "Chi",
    });

    expect(groups.people).toEqual([{ isMe: true, name: "Chi" }]);
    expect(groups.transcript).toEqual([{ name: "speaker 1" }]);
  });

  test("deduplicates the user's formal calendar name against meLabel via selfEmail or email token", () => {
    const event = makeEvent({
      invitees: [
        {
          email: "chi.ejimofor.00018@cicahuntek.us",
          name: "Chibuzor Ejimofor (Cicahuntek)",
        },
        { email: "chip.jones@vendor.com", name: "Chip Jones" },
        { email: "howard@cicahuntek.us", name: "Howard Hsu (Cicahuntek)" },
      ],
    });

    // Works via connected Outlook account email even for arbitrary nicknames.
    const withSelfEmail = buildSpeakerSuggestions({
      calendarEvents: [event],
      currentSpeaker: "Local speaker 1",
      meLabel: "Chi",
      selfEmail: "chi.ejimofor.00018@cicahuntek.us",
    });

    expect(withSelfEmail.people).toEqual([
      { isMe: true, name: "Chi" },
      { name: "Chip Jones" },
      { name: "Howard Hsu" },
    ]);

    // Also works without selfEmail via nickname prefix + exact email local-part token,
    // without falsely dropping "Chip Jones".
    const withoutSelfEmail = buildSpeakerSuggestions({
      calendarEvents: [event],
      currentSpeaker: "Local speaker 1",
      meLabel: "Chi",
    });

    expect(withoutSelfEmail.people).toEqual([
      { isMe: true, name: "Chi" },
      { name: "Chip Jones" },
      { name: "Howard Hsu" },
    ]);
  });

  test("keeps calendar full name when meLabel is still the generic Me", () => {
    const groups = buildSpeakerSuggestions({
      calendarEvents: [
        makeEvent({
          invitees: [
            {
              email: "chi.ejimofor.00018@cicahuntek.us",
              name: "Chibuzor Ejimofor (Cicahuntek)",
            },
          ],
        }),
      ],
      currentSpeaker: "Speaker 1",
      meLabel: "Me",
      selfEmail: "chi.ejimofor.00018@cicahuntek.us",
    });

    expect(groups.people).toEqual([
      { isMe: true, name: "Me" },
      { name: "Chibuzor Ejimofor" },
    ]);
  });

  test("prioritizes voiceprint and elimination suggestions for the selected speaker without duplicates", () => {
    const groups = buildSpeakerSuggestions({
      calendarEvents: [
        makeEvent({
          invitees: [
            { email: "howard@cicahuntek.us", name: "Howard Hsu (Cicahuntek)" },
            {
              email: "david@cicahuntek.us",
              name: "David Kenzler (Cicahuntek)",
            },
          ],
        }),
      ],
      currentSpeaker: "Speaker 2",
      meLabel: "Chi",
      voiceprintSuggestions: [
        {
          candidate_name: "Howard Hsu",
          label: "Speaker 2",
          reason: "voiceprint",
          score: 0.52,
        },
        {
          candidate_name: "David Kenzler",
          label: "Speaker 3",
          reason: "calendar_elimination",
          score: 0,
        },
      ],
    });

    expect(groups.people).toEqual([
      { badge: "52% voice", name: "Howard Hsu" },
      { isMe: true, name: "Chi" },
      { name: "David Kenzler" },
    ]);
  });
});
