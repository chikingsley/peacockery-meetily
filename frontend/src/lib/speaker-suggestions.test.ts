import { describe, expect, test } from "bun:test";

import type {
  CalendarEvent,
  OutlookContact,
  VoiceprintSpeakerItem,
} from "@/types/voice";

import {
  buildSpeakerSuggestions,
  calendarEventsForMeeting,
  cleanParticipantName,
  filterSpeakerSuggestions,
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
    expect(cleanParticipantName("Alexander Rivera (AcmeCorp)")).toBe(
      "Alexander Rivera"
    );
    expect(cleanParticipantName("Watson Tseng （AcmeCorp）")).toBe(
      "Watson Tseng"
    );
    expect(cleanParticipantName("Howard Hsu (AcmeCorp）")).toBe("Howard Hsu");
    expect(cleanParticipantName("Watson Tseng （AcmeCorp")).toBe(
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
        { email: "a@acme.example", name: "Alex (AcmeCorp)" },
        { email: "raw@example.com", name: "raw@example.com" },
        { email: "h@acme.example", name: "Howard Hsu (AcmeCorp）" },
      ],
      organizer: { email: "m@jh.com", name: "Brown-Williams, Michole" },
    });

    const groups = buildSpeakerSuggestions({
      calendarEvents: [event],
      contactName: "Chris Morrison",
      currentSpeaker: "Speaker 2",
      existingSpeakers: ["Speaker 2", "Alex", "Dana Reyes", "Speaker 3"],
      meLabel: "Alex",
      themLabel: "Them",
    });

    expect(groups.people).toEqual([
      { isMe: true, name: "Alex" },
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
      meLabel: "Alex",
    });

    expect(groups.people).toEqual([{ isMe: true, name: "Alex" }]);
    expect(groups.transcript).toEqual([{ name: "speaker 1" }]);
  });

  test("deduplicates the user's formal calendar name against meLabel via selfEmail or email token", () => {
    const event = makeEvent({
      invitees: [
        {
          email: "alex.rivera.00018@acme.example",
          name: "Alexander Rivera (AcmeCorp)",
        },
        { email: "alexis.jones@vendor.com", name: "Alexis Jones" },
        { email: "howard@acme.example", name: "Howard Hsu (AcmeCorp)" },
      ],
    });

    // Works via connected Outlook account email even for arbitrary nicknames.
    const withSelfEmail = buildSpeakerSuggestions({
      calendarEvents: [event],
      currentSpeaker: "Local speaker 1",
      meLabel: "Alex",
      selfEmail: "alex.rivera.00018@acme.example",
    });

    expect(withSelfEmail.people).toEqual([
      { isMe: true, name: "Alex" },
      { name: "Alexis Jones" },
      { name: "Howard Hsu" },
    ]);

    // Also works without selfEmail via nickname prefix + exact email local-part token,
    // without falsely dropping "Alexis Jones".
    const withoutSelfEmail = buildSpeakerSuggestions({
      calendarEvents: [event],
      currentSpeaker: "Local speaker 1",
      meLabel: "Alex",
    });

    expect(withoutSelfEmail.people).toEqual([
      { isMe: true, name: "Alex" },
      { name: "Alexis Jones" },
      { name: "Howard Hsu" },
    ]);
  });

  test("keeps calendar full name when meLabel is still the generic Me", () => {
    const groups = buildSpeakerSuggestions({
      calendarEvents: [
        makeEvent({
          invitees: [
            {
              email: "alex.rivera.00018@acme.example",
              name: "Alexander Rivera (AcmeCorp)",
            },
          ],
        }),
      ],
      currentSpeaker: "Speaker 1",
      meLabel: "Me",
      selfEmail: "alex.rivera.00018@acme.example",
    });

    expect(groups.people).toEqual([
      { isMe: true, name: "Me" },
      { name: "Alexander Rivera" },
    ]);
  });

  test("prioritizes voiceprint and elimination suggestions for the selected speaker without duplicates", () => {
    const groups = buildSpeakerSuggestions({
      calendarEvents: [
        makeEvent({
          invitees: [
            { email: "howard@acme.example", name: "Howard Hsu (AcmeCorp)" },
            {
              email: "david@acme.example",
              name: "David Kenzler (AcmeCorp)",
            },
          ],
        }),
      ],
      currentSpeaker: "Speaker 2",
      meLabel: "Alex",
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
      { isMe: true, name: "Alex" },
      { name: "David Kenzler" },
    ]);
  });

  test("ranks all 7 sources cleanly, deduplicates across groups, and attaches contact metadata", () => {
    const voiceprintSpeakers: VoiceprintSpeakerItem[] = [
      {
        aliases: ["Alex"],
        company: "Acme Corp",
        contact_ref: "outlook:contact:1",
        display_name: "Alex Rivera",
        email: "alex@acme.example",
        id: "spk_1",
        namespace: "team-alpha",
        notes: null,
        phone: "+1-555-0101",
        sample_count: 3,
        source: "cloud",
        speech_seconds: 95,
        updated_at: "2026-12-16T00:00:00Z",
      },
      {
        aliases: ["Mo"],
        company: "Northwind Labs",
        contact_ref: null,
        display_name: "Morgan Lee",
        email: "morgan@northwind.example",
        id: "spk_2",
        namespace: "team-alpha",
        notes: null,
        phone: null,
        sample_count: 1,
        source: "cloud",
        speech_seconds: 24,
        updated_at: "2026-12-16T00:00:00Z",
      },
    ];

    const directoryContacts: OutlookContact[] = [
      {
        company: "Acme Corp",
        contact_ref: "outlook:contact:1",
        display_name: "Alex Rivera (Acme Corp)",
        email: "alex@acme.example",
        phone: "+1-555-0101",
      },
      {
        company: "Fabrikam",
        contact_ref: "outlook:contact:3",
        display_name: "Patel, Jordan (Fabrikam)",
        email: "jordan@fabrikam.example",
        phone: "+1-555-0303",
      },
      {
        company: "Self Org",
        contact_ref: "outlook:contact:self",
        display_name: "Taylor Kim",
        email: "taylor@example.org",
        phone: null,
      },
    ];

    const groups = buildSpeakerSuggestions({
      calendarEvents: [
        makeEvent({
          invitees: [
            { email: "alex@acme.example", name: "Alex Rivera (Acme Corp)" },
          ],
        }),
      ],
      contactName: "Sam Carter",
      currentSpeaker: "Speaker 2",
      directoryContacts,
      existingSpeakers: ["Speaker 2", "Dana Brooks", "Speaker 3"],
      meLabel: "Taylor",
      selfEmail: "taylor@example.org",
      themLabel: "Them",
      voiceprintSpeakers,
      voiceprintSuggestions: [
        {
          candidate_name: "Riley Vance",
          label: "Speaker 2",
          reason: "voiceprint",
          score: 0.61,
        },
      ],
    });

    // (1) voiceprint hint, (2) meLabel, (3) call destination, (4) calendar invitee
    expect(groups.people).toEqual([
      { badge: "61% voice", name: "Riley Vance" },
      { isMe: true, name: "Taylor" },
      { name: "Sam Carter" },
      { name: "Alex Rivera" },
    ]);

    // (5) other transcript speakers
    expect(groups.transcript).toEqual([
      { name: "Dana Brooks" },
      { name: "Speaker 3" },
      { name: "Them" },
    ]);

    // (6) enrolled voiceprint speakers (Alex Rivera deduplicated because already in invitees)
    expect(groups.voiceprints).toEqual([
      {
        badge: "1 sample",
        name: "Morgan Lee",
        searchText: "Morgan Lee Mo Northwind Labs morgan@northwind.example",
        subtitle: "Northwind Labs · morgan@northwind.example",
      },
    ]);

    // (7) directory contacts (Alex deduplicated, Taylor selfEmail skipped, Jordan included with metadata)
    expect(groups.contacts).toEqual([
      {
        contact: {
          company: "Fabrikam",
          contact_ref: "outlook:contact:3",
          display_name: "Jordan Patel",
          email: "jordan@fabrikam.example",
          phone: "+1-555-0303",
        },
        name: "Jordan Patel",
        searchText:
          "Jordan Patel Patel, Jordan (Fabrikam) Fabrikam jordan@fabrikam.example +1-555-0303",
        subtitle: "Fabrikam · jordan@fabrikam.example",
      },
    ]);
  });

  test("filters across 100+ voiceprints and contacts without truncating matches", () => {
    const manyVoiceprints: VoiceprintSpeakerItem[] = Array.from(
      { length: 120 },
      (_, idx) => ({
        aliases: idx === 115 ? ["AliasTarget"] : [],
        company: idx === 115 ? "Contoso Precision" : "Vendor Co",
        contact_ref: null,
        display_name: `Enrolled Person ${idx + 1}`,
        email: `person${idx + 1}@vendor.example`,
        id: `spk_${idx + 1}`,
        namespace: "default",
        notes: null,
        phone: null,
        sample_count: 2,
        source: "cloud",
        speech_seconds: 30,
        updated_at: "2026-12-16T00:00:00Z",
      })
    );

    const groups = buildSpeakerSuggestions({
      currentSpeaker: "Speaker 1",
      directoryContacts: [
        {
          company: "Contoso Precision",
          contact_ref: "outlook:contact:99",
          display_name: "Casey Lin",
          email: "casey@contoso.example",
          phone: null,
        },
      ],
      meLabel: "Host",
      voiceprintSpeakers: manyVoiceprints,
    });

    // Initial state where input equals currentSpeaker stays unfiltered across all 120 entries.
    const initial = filterSpeakerSuggestions(groups, "Speaker 1", "Speaker 1");
    expect(initial.voiceprints).toHaveLength(120);
    expect(initial.contacts).toHaveLength(1);

    // Multi-source search matches both voiceprint #116 (by company/alias) and contact Casey Lin.
    const byCompany = filterSpeakerSuggestions(groups, "contoso", "Speaker 1");
    expect(byCompany.voiceprints.map((item) => item.name)).toEqual([
      "Enrolled Person 116",
    ]);
    expect(byCompany.contacts.map((item) => item.name)).toEqual(["Casey Lin"]);

    const byAlias = filterSpeakerSuggestions(
      groups,
      "aliastarget",
      "Speaker 1"
    );

    expect(byAlias.voiceprints.map((item) => item.name)).toEqual([
      "Enrolled Person 116",
    ]);
  });

  test("keeps distinct same-name directory contacts as separate rows with their own metadata", () => {
    const groups = buildSpeakerSuggestions({
      currentSpeaker: "Speaker 1",
      directoryContacts: [
        {
          company: "Acme Corp",
          contact_ref: "outlook:contact:1",
          display_name: "John Smith",
          email: "john@acme.example",
          phone: "+1-555-1000",
        },
        {
          company: "Beta LLC",
          contact_ref: "outlook:contact:2",
          display_name: "John Smith",
          email: "john@beta.example",
          phone: "+1-555-2000",
        },
        {
          company: "Gamma Inc",
          contact_ref: "outlook:contact:3",
          display_name: "John Smith",
          email: null,
          phone: "+1-555-3000",
        },
      ],
      meLabel: "Host",
    });

    expect(groups.contacts).toHaveLength(3);
    expect(groups.contacts.map((c) => c.contact?.contact_ref)).toEqual([
      "outlook:contact:1",
      "outlook:contact:2",
      "outlook:contact:3",
    ]);
    expect(groups.contacts.map((c) => c.subtitle)).toEqual([
      "Acme Corp · john@acme.example",
      "Beta LLC · john@beta.example",
      "Gamma Inc",
    ]);
  });

  test("preserves case-distinct contact_ref IDs as separate suggestions without collapsing", () => {
    const groups = buildSpeakerSuggestions({
      currentSpeaker: "Speaker 1",
      directoryContacts: [
        {
          company: "Acme Corp",
          contact_ref: "outlook:contact:AAMkAbc",
          display_name: "Alice Chen",
          email: "alice.one@acme.example",
          phone: "+1-555-1100",
        },
        {
          company: "Beta LLC",
          contact_ref: "outlook:contact:AAMkabc",
          display_name: "Alice Chen",
          email: "alice.two@beta.example",
          phone: "+1-555-2200",
        },
        {
          company: "Gamma Inc",
          contact_ref: "outlook:contact:AAMkXyz",
          display_name: "Morgan Lee",
          email: null,
          phone: null,
        },
        {
          company: "Delta Co",
          contact_ref: "outlook:contact:AAMkxyz",
          display_name: "Morgan Lee",
          email: null,
          phone: null,
        },
      ],
      meLabel: "Host",
    });

    expect(groups.contacts).toHaveLength(4);
    expect(groups.contacts.map((c) => c.contact?.contact_ref)).toEqual([
      "outlook:contact:AAMkAbc",
      "outlook:contact:AAMkabc",
      "outlook:contact:AAMkXyz",
      "outlook:contact:AAMkxyz",
    ]);
    expect(groups.contacts.map((c) => c.contact?.email)).toEqual([
      "alice.one@acme.example",
      "alice.two@beta.example",
      null,
      null,
    ]);
  });

  test("never collapses distinct case-sensitive contact_ref IDs sharing one email, but deduplicates when a record lacks contact_ref", () => {
    const groups = buildSpeakerSuggestions({
      currentSpeaker: "Speaker 1",
      directoryContacts: [
        {
          company: "Acme Corp",
          contact_ref: "workspace:AbC",
          display_name: "Alice Alpha",
          email: "shared@acme.example",
          phone: "+1-555-1001",
        },
        {
          company: "Acme Corp",
          contact_ref: "workspace:aBc",
          display_name: "Bob Beta",
          email: "SHARED@acme.example",
          phone: "+1-555-1002",
        },
        {
          company: "Acme Corp",
          contact_ref: "workspace:AbC",
          display_name: "Alice Exact Dup",
          email: "shared@acme.example",
          phone: null,
        },
        {
          company: "Acme Corp",
          contact_ref: null,
          display_name: "Shared Inbox Refless",
          email: "shared@acme.example",
          phone: null,
        },
        {
          company: "Beta Co",
          contact_ref: null,
          display_name: "Support Desk",
          email: "support@beta.example",
          phone: null,
        },
        {
          company: "Beta Co",
          contact_ref: "workspace:support-1",
          display_name: "Support Desk Named",
          email: "SUPPORT@beta.example",
          phone: null,
        },
      ],
      meLabel: "Host",
    });

    expect(groups.contacts.map((c) => c.contact?.contact_ref)).toEqual([
      "workspace:AbC",
      "workspace:aBc",
      null,
    ]);
    expect(groups.contacts.map((c) => c.name)).toEqual([
      "Alice Alpha",
      "Bob Beta",
      "Support Desk",
    ]);
  });
});
