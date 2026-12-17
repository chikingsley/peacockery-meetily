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

function makeVoiceprint(
  overrides: Partial<VoiceprintSpeakerItem> & { display_name: string }
): VoiceprintSpeakerItem {
  return {
    aliases: [],
    company: null,
    contact_ref: null,
    email: null,
    id: `spk_${overrides.display_name.toLowerCase().replaceAll(/\s+/g, "_")}`,
    namespace: "team-alpha",
    notes: null,
    phone: null,
    sample_count: 2,
    source: "cloud",
    speech_seconds: 40,
    updated_at: "2026-12-16T00:00:00Z",
    ...overrides,
  };
}

function makeContact(
  overrides: Partial<OutlookContact> & { display_name: string }
): OutlookContact {
  return {
    company: null,
    contact_ref: null,
    email: null,
    phone: null,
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
    expect(cleanParticipantName("ewilson@northwind.example")).toBeNull();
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
  test("splits unassigned attendees into people and moves already-assigned speakers (preserving isMe) into transcript", () => {
    const event = makeEvent({
      invitees: [
        { email: "m@northwind.example", name: "Brown-Williams, Michole" },
        { email: "e@northwind.example", name: "Wilson, Evan" },
        { email: "a@acme.example", name: "Alex (AcmeCorp)" },
        { email: "raw@example.com", name: "raw@example.com" },
        { email: "h@acme.example", name: "Howard Hsu (AcmeCorp）" },
      ],
      organizer: {
        email: "m@northwind.example",
        name: "Brown-Williams, Michole",
      },
    });

    const groups = buildSpeakerSuggestions({
      calendarEvents: [event],
      contactName: "Chris Morrison",
      currentSpeaker: "Speaker 2",
      directoryContacts: [
        makeContact({
          company: "Northwind Engineering",
          contact_ref: "outlook:evan",
          display_name: "Evan Wilson",
          email: "e@northwind.example",
          phone: "+1-555-0199",
        }),
      ],
      existingSpeakers: [
        "Speaker 2",
        "Alex",
        "Evan Wilson",
        "Dana Reyes",
        "Speaker 3",
      ],
      meLabel: "Alex",
      themLabel: "Them",
    });

    // Unassigned people stay in `people`; already-assigned Alex and Evan Wilson move to `transcript`.
    expect(groups.people.map((item) => item.name)).toEqual([
      "Chris Morrison",
      "Michole Brown-Williams",
      "Howard Hsu",
    ]);

    expect(groups.transcript).toEqual([
      { isMe: true, name: "Alex" },
      {
        name: "Evan Wilson",
        searchText:
          "Evan Wilson e@northwind.example Northwind Engineering +1-555-0199",
        subtitle: "Northwind Engineering · e@northwind.example",
      },
      { name: "Dana Reyes" },
      { name: "Speaker 3" },
      { name: "Them" },
    ]);

    // Enriched calendar attendee moved to transcript is not duplicated in contacts or related.
    expect(groups.contacts).toEqual([]);
    expect(groups.related).toEqual([]);
  });

  test("keeps acoustic voiceprint hints at the top of people even when that person is already assigned in transcript", () => {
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
      existingSpeakers: ["Speaker 2", "Howard Hsu", "Alex"],
      meLabel: "Alex",
      voiceprintSuggestions: [
        {
          candidate_name: "Howard Hsu",
          label: "Speaker 2",
          reason: "voiceprint",
          score: 0.84,
        },
        {
          candidate_name: "David Kenzler",
          label: "Speaker 3",
          reason: "calendar_elimination",
          score: 0,
        },
      ],
    });

    expect(
      groups.people.map((item) => ({ badge: item.badge, name: item.name }))
    ).toEqual([
      { badge: "84% voice", name: "Howard Hsu" },
      { badge: undefined, name: "David Kenzler" },
    ]);

    // Howard Hsu is already shown at the top of people so he is not duplicated in transcript;
    // already-assigned Alex moves cleanly into transcript with isMe preserved.
    expect(groups.transcript).toEqual([{ isMe: true, name: "Alex" }]);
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

    const withSelfEmail = buildSpeakerSuggestions({
      calendarEvents: [event],
      currentSpeaker: "Local speaker 1",
      meLabel: "Alex",
      selfEmail: "alex.rivera.00018@acme.example",
    });

    expect(
      withSelfEmail.people.map((item) => ({ isMe: item.isMe, name: item.name }))
    ).toEqual([
      { isMe: true, name: "Alex" },
      { isMe: undefined, name: "Alexis Jones" },
      { isMe: undefined, name: "Howard Hsu" },
    ]);

    const withoutSelfEmail = buildSpeakerSuggestions({
      calendarEvents: [event],
      currentSpeaker: "Local speaker 1",
      meLabel: "Alex",
    });

    expect(
      withoutSelfEmail.people.map((item) => ({
        isMe: item.isMe,
        name: item.name,
      }))
    ).toEqual([
      { isMe: true, name: "Alex" },
      { isMe: undefined, name: "Alexis Jones" },
      { isMe: undefined, name: "Howard Hsu" },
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

    expect(
      groups.people.map((item) => ({ isMe: item.isMe, name: item.name }))
    ).toEqual([
      { isMe: true, name: "Me" },
      { isMe: undefined, name: "Alexander Rivera" },
    ]);
  });

  test("enriches calendar invitees with unambiguous email match, skips ambiguous duplicate emails, and enriches from voiceprints", () => {
    const groups = buildSpeakerSuggestions({
      calendarEvents: [
        makeEvent({
          invitees: [
            { email: "alex@acme.example", name: "Alex Rivera (Acme Corp)" },
            { email: "shared@beta.example", name: "Shared Invitee" },
            { email: "morgan@northwind.example", name: "Morgan Lee" },
          ],
        }),
      ],
      currentSpeaker: "Speaker 1",
      directoryContacts: [
        makeContact({
          company: "Acme Corp",
          contact_ref: "outlook:contact:alex",
          display_name: "Rivera, Alex (Acme Corp)",
          email: "alex@acme.example",
          phone: "+1-555-0101",
        }),
        makeContact({
          company: "Beta LLC",
          contact_ref: "outlook:contact:shared-1",
          display_name: "Alice Alpha",
          email: "shared@beta.example",
          phone: "+1-555-0201",
        }),
        makeContact({
          company: "Beta LLC",
          contact_ref: "outlook:contact:shared-2",
          display_name: "Bob Beta",
          email: "SHARED@beta.example",
          phone: "+1-555-0202",
        }),
      ],
      meLabel: "Host",
      voiceprintSpeakers: [
        makeVoiceprint({
          company: "Acme Corp",
          contact_ref: "outlook:contact:alex",
          display_name: "Alex Rivera",
          email: "alex@acme.example",
          sample_count: 4,
        }),
        makeVoiceprint({
          company: "Northwind Labs",
          display_name: "Morgan Lee",
          email: "morgan@northwind.example",
          sample_count: 6,
        }),
      ],
    });

    const alex = groups.people.find((item) => item.name === "Alex Rivera");
    expect(alex).toEqual({
      contact: {
        company: "Acme Corp",
        contact_ref: "outlook:contact:alex",
        display_name: "Alex Rivera",
        email: "alex@acme.example",
        phone: "+1-555-0101",
      },
      name: "Alex Rivera",
      sampleCount: 4,
      searchText:
        "Alex Rivera alex@acme.example Rivera, Alex (Acme Corp) Acme Corp +1-555-0101",
      subtitle: "Acme Corp · alex@acme.example",
    });

    // Ambiguous duplicate email: contact metadata MUST remain unset,
    // and both distinct directory contacts stay individually searchable in `contacts`.
    const shared = groups.people.find((item) => item.name === "Shared Invitee");
    expect(shared?.contact).toBeUndefined();
    expect(shared?.subtitle).toBeUndefined();
    expect(groups.contacts.map((c) => c.contact?.contact_ref)).toEqual([
      "outlook:contact:shared-1",
      "outlook:contact:shared-2",
    ]);

    // Voiceprint-only enrichment populates sampleCount and subtitle without fabricating contact metadata.
    const morgan = groups.people.find((item) => item.name === "Morgan Lee");
    expect(morgan?.contact).toBeUndefined();
    expect(morgan?.sampleCount).toBe(6);
    expect(morgan?.subtitle).toBe("Northwind Labs · morgan@northwind.example");

    // Neither Alex Rivera nor Morgan Lee is duplicated into voiceprints or related.
    expect(groups.voiceprints).toEqual([]);
  });

  test("ranks all sources cleanly, deduplicates across groups, and attaches contact metadata", () => {
    const voiceprintSpeakers: VoiceprintSpeakerItem[] = [
      makeVoiceprint({
        aliases: ["Alex"],
        company: "Acme Corp",
        contact_ref: "outlook:contact:1",
        display_name: "Alex Rivera",
        email: "alex@acme.example",
        id: "spk_1",
        phone: "+1-555-0101",
        sample_count: 3,
      }),
      makeVoiceprint({
        aliases: ["Mo"],
        company: "Northwind Labs",
        contact_ref: null,
        display_name: "Morgan Lee",
        email: "morgan@northwind.example",
        id: "spk_2",
        sample_count: 1,
      }),
    ];

    const directoryContacts: OutlookContact[] = [
      makeContact({
        company: "Acme Corp",
        contact_ref: "outlook:contact:1",
        display_name: "Alex Rivera (Acme Corp)",
        email: "alex@acme.example",
        phone: "+1-555-0101",
      }),
      makeContact({
        company: "Fabrikam",
        contact_ref: "outlook:contact:3",
        display_name: "Patel, Jordan (Fabrikam)",
        email: "jordan@fabrikam.example",
        phone: "+1-555-0303",
      }),
      makeContact({
        company: "Self Org",
        contact_ref: "outlook:contact:self",
        display_name: "Taylor Kim",
        email: "taylor@example.org",
      }),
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

    expect(groups.people).toEqual([
      { badge: "61% voice", name: "Riley Vance" },
      { isMe: true, name: "Taylor" },
      { name: "Sam Carter" },
      {
        contact: {
          company: "Acme Corp",
          contact_ref: "outlook:contact:1",
          display_name: "Alex Rivera",
          email: "alex@acme.example",
          phone: "+1-555-0101",
        },
        name: "Alex Rivera",
        sampleCount: 3,
        searchText:
          "Alex Rivera alex@acme.example Alex Rivera (Acme Corp) Acme Corp +1-555-0101 Alex",
        subtitle: "Acme Corp · alex@acme.example",
      },
    ]);

    expect(groups.transcript).toEqual([
      { name: "Dana Brooks" },
      { name: "Speaker 3" },
      { name: "Them" },
    ]);

    expect(groups.voiceprints).toEqual([
      {
        badge: "1 sample",
        name: "Morgan Lee",
        sampleCount: 1,
        searchText: "Morgan Lee Mo Northwind Labs morgan@northwind.example",
        subtitle: "Northwind Labs · morgan@northwind.example",
      },
    ]);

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

    expect(groups.related).toEqual([]);
  });

  test("surfaces meeting-relevant related picks by prep name, external domain, and title company while excluding consumer domains, generic mailboxes, and unrelated A-Z contacts", () => {
    const groups = buildSpeakerSuggestions({
      calendarEvents: [
        makeEvent({
          invitees: [
            { email: "evan@northwind.example", name: "Evan Wilson" },
            { email: "friend@gmail.com", name: "Pat Gmail" },
            { email: "host@selforg.example", name: "Host Person" },
          ],
          title: "Quarterly Review",
        }),
      ],
      currentSpeaker: "Speaker 1",
      directoryContacts: [
        // Matches external domain (+80) and merges cleanly with enrolled voiceprint (+15 + 5 = 100 total).
        makeContact({
          company: "Northwind Labs",
          contact_ref: "outlook:nw-sarah",
          display_name: "Sarah Jenkins",
          email: "sarah@northwind.example",
          phone: "+1-555-1101",
        }),
        // Matches full display name in prepNotes (+100).
        makeContact({
          company: "Delta Partners",
          contact_ref: "outlook:delta-priya",
          display_name: "Priya Nair",
          email: "priya@delta.example",
        }),
        // Matches core company in meetingTitle (+50) after stripping "Technologies, Inc.".
        makeContact({
          company: "Meridian Technologies, Inc.",
          contact_ref: "outlook:meridian-owen",
          display_name: "Owen Park",
          email: "owen@meridian.example",
        }),
        // Generic support mailbox on external domain -> excluded from `related`, kept in `contacts`.
        makeContact({
          company: "Northwind Labs",
          contact_ref: "outlook:nw-support",
          display_name: "Northwind Support",
          email: "support@northwind.example",
        }),
        // Generic display name mailbox on external domain -> excluded from `related`, kept in `contacts`.
        makeContact({
          company: "Northwind Labs",
          contact_ref: "outlook:nw-cs",
          display_name: "Customer Service Desk",
          email: "desk@northwind.example",
        }),
        // Consumer gmail domain -> must NOT match external domain from Pat Gmail.
        makeContact({
          company: "Other Co",
          contact_ref: "outlook:gmail-bob",
          display_name: "Bob Gmailer",
          email: "bob@gmail.com",
        }),
        // Internal colleague on selfDomain -> NOT surfaced when meeting has external domain.
        makeContact({
          company: "Self Org",
          contact_ref: "outlook:self-colleague",
          display_name: "Jamie Coworker",
          email: "jamie@selforg.example",
        }),
        // Unrelated A-Z contact -> must NOT pollute `related`.
        makeContact({
          company: "Aardvark Corp",
          contact_ref: "outlook:unrelated",
          display_name: "Aaron Unrelated",
          email: "aaron@aardvark.example",
        }),
        // Generic stopword company ("Team LLC") mentioned in title -> must NOT match.
        makeContact({
          company: "Team LLC",
          contact_ref: "outlook:stopword-co",
          display_name: "Terry Stopword",
          email: "terry@random.example",
        }),
      ],
      meLabel: "Host",
      meetingTitle: "Meridian Team Kickoff",
      prepNotes: "Follow up with Priya Nair about the schedule and pricing.",
      selfEmail: "host@selforg.example",
      voiceprintSpeakers: [
        makeVoiceprint({
          company: "Northwind Labs",
          contact_ref: "outlook:nw-sarah",
          display_name: "Sarah Jenkins",
          email: "sarah@northwind.example",
          sample_count: 5,
        }),
      ],
    });

    // Scores:
    // 1. Priya Nair: +100 (prep full name)
    // 2. Sarah Jenkins: +80 (external domain) + 15 + 5 (voiceprint bonus) = 100,
    //    tie-broken alphabetically: Priya Nair < Sarah Jenkins.
    // 3. Owen Park: +50 (company Meridian in meetingTitle)
    expect(groups.related.map((item) => item.name)).toEqual([
      "Priya Nair",
      "Sarah Jenkins",
      "Owen Park",
    ]);

    // Voiceprint + contact unambiguous merge preserved both badge and contact metadata on Sarah Jenkins.
    const sarah = groups.related.find((item) => item.name === "Sarah Jenkins");
    expect(sarah?.badge).toBe("5 samples");
    expect(sarah?.sampleCount).toBe(5);
    expect(sarah?.contact).toEqual({
      company: "Northwind Labs",
      contact_ref: "outlook:nw-sarah",
      display_name: "Sarah Jenkins",
      email: "sarah@northwind.example",
      phone: "+1-555-1101",
    });

    // Generic mailboxes were excluded from `related` but remain 100% searchable in `contacts`.
    const supportSearch = filterSpeakerSuggestions(
      groups,
      "support",
      "Speaker 1"
    );

    expect(supportSearch.contacts.map((c) => c.name)).toContain(
      "Northwind Support"
    );

    const csSearch = filterSpeakerSuggestions(
      groups,
      "customer service",
      "Speaker 1"
    );

    expect(csSearch.contacts.map((c) => c.name)).toContain(
      "Customer Service Desk"
    );

    // Promoted `related` items remain searchable in their canonical `voiceprints`/`contacts` groups.
    const sarahSearch = filterSpeakerSuggestions(groups, "sarah", "Speaker 1");
    expect(sarahSearch.voiceprints.map((v) => v.name)).toEqual([
      "Sarah Jenkins",
    ]);

    const priyaSearch = filterSpeakerSuggestions(groups, "priya", "Speaker 1");
    expect(priyaSearch.contacts.map((c) => c.name)).toEqual(["Priya Nair"]);
  });

  test("caps related at 5 items and enables internal-only domain fallback only when externalDomains is empty and selfDomain is in calendarEvents", () => {
    const internalColleagues: OutlookContact[] = Array.from(
      { length: 8 },
      (_, idx) =>
        makeContact({
          company: "Self Org",
          contact_ref: `outlook:colleague:${idx + 1}`,
          display_name: `Colleague ${String.fromCodePoint(65 + idx)} Person`,
          email: `colleague${idx + 1}@selforg.example`,
        })
    );

    const internalMeeting = buildSpeakerSuggestions({
      calendarEvents: [
        makeEvent({
          invitees: [
            { email: "host@selforg.example", name: "Host Person" },
            { email: "lead@selforg.example", name: "Team Lead" },
          ],
          title: "Weekly Standup",
        }),
      ],
      currentSpeaker: "Speaker 1",
      directoryContacts: internalColleagues,
      meLabel: "Host",
      selfEmail: "host@selforg.example",
    });

    expect(internalMeeting.related).toHaveLength(5);
    expect(internalMeeting.related.map((item) => item.name)).toEqual([
      "Colleague A Person",
      "Colleague B Person",
      "Colleague C Person",
      "Colleague D Person",
      "Colleague E Person",
    ]);

    // Without calendar events containing selfDomain, internal colleagues do NOT appear in related.
    const noSignalMeeting = buildSpeakerSuggestions({
      calendarEvents: [],
      currentSpeaker: "Speaker 1",
      directoryContacts: internalColleagues,
      meLabel: "Host",
      meetingTitle: "Quick Chat",
      selfEmail: "host@selforg.example",
    });

    expect(noSignalMeeting.related).toEqual([]);
  });

  test("ranks search matches by relevance tier (exact > prefix > word-start > company/domain > substring) and tie-breaks by sampleCount", () => {
    const groups = buildSpeakerSuggestions({
      currentSpeaker: "Speaker 1",
      directoryContacts: [
        makeContact({
          company: "Other Co",
          contact_ref: "c:sub",
          display_name: "Bob Macme",
          email: "bob@other.example",
        }),
        makeContact({
          company: "Acme Systems",
          contact_ref: "c:company",
          display_name: "Jane Doe",
          email: "jane@acme.example",
        }),
        makeContact({
          company: "Other Co",
          contact_ref: "c:word",
          display_name: "Zara Brown-Acme",
          email: "zara@other.example",
        }),
        makeContact({
          company: "Other Co",
          contact_ref: "c:prefix",
          display_name: "Acme Partner",
          email: "partner@other.example",
        }),
        makeContact({
          company: "Other Co",
          contact_ref: "c:exact",
          display_name: "Acme",
          email: "exact@other.example",
        }),
      ],
      meLabel: "Host",
      voiceprintSpeakers: [
        makeVoiceprint({
          company: "Acme Corp",
          display_name: "Alpha Voice",
          email: "alpha@acme.example",
          sample_count: 1,
        }),
        makeVoiceprint({
          company: "Acme Corp",
          display_name: "Zeta Voice",
          email: "zeta@acme.example",
          sample_count: 9,
        }),
      ],
    });

    const filtered = filterSpeakerSuggestions(groups, "acme", "Speaker 1");

    expect(filtered.contacts.map((c) => c.name)).toEqual([
      "Acme", // tier 0: exact
      "Acme Partner", // tier 1: prefix
      "Zara Brown-Acme", // tier 2: word-start after hyphen
      "Jane Doe", // tier 3: company/domain word start
      "Bob Macme", // tier 4: substring anywhere
    ]);

    // Both voiceprints are tier 3 (company/domain match); higher sampleCount wins before alpha order.
    expect(filtered.voiceprints.map((v) => v.name)).toEqual([
      "Zeta Voice",
      "Alpha Voice",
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
        makeContact({
          company: "Contoso Precision",
          contact_ref: "outlook:contact:99",
          display_name: "Casey Lin",
          email: "casey@contoso.example",
        }),
      ],
      meLabel: "Host",
      voiceprintSpeakers: manyVoiceprints,
    });

    const initial = filterSpeakerSuggestions(groups, "Speaker 1", "Speaker 1");
    expect(initial.voiceprints).toHaveLength(120);
    expect(initial.contacts).toHaveLength(1);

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
        makeContact({
          company: "Acme Corp",
          contact_ref: "outlook:contact:1",
          display_name: "John Smith",
          email: "john@acme.example",
          phone: "+1-555-1000",
        }),
        makeContact({
          company: "Beta LLC",
          contact_ref: "outlook:contact:2",
          display_name: "John Smith",
          email: "john@beta.example",
          phone: "+1-555-2000",
        }),
        makeContact({
          company: "Gamma Inc",
          contact_ref: "outlook:contact:3",
          display_name: "John Smith",
          phone: "+1-555-3000",
        }),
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
        makeContact({
          company: "Acme Corp",
          contact_ref: "outlook:contact:AAMkAbc",
          display_name: "Alice Chen",
          email: "alice.one@acme.example",
          phone: "+1-555-1100",
        }),
        makeContact({
          company: "Beta LLC",
          contact_ref: "outlook:contact:AAMkabc",
          display_name: "Alice Chen",
          email: "alice.two@beta.example",
          phone: "+1-555-2200",
        }),
        makeContact({
          company: "Gamma Inc",
          contact_ref: "outlook:contact:AAMkXyz",
          display_name: "Morgan Lee",
        }),
        makeContact({
          company: "Delta Co",
          contact_ref: "outlook:contact:AAMkxyz",
          display_name: "Morgan Lee",
        }),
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
        makeContact({
          company: "Acme Corp",
          contact_ref: "workspace:AbC",
          display_name: "Alice Alpha",
          email: "shared@acme.example",
          phone: "+1-555-1001",
        }),
        makeContact({
          company: "Acme Corp",
          contact_ref: "workspace:aBc",
          display_name: "Bob Beta",
          email: "SHARED@acme.example",
          phone: "+1-555-1002",
        }),
        makeContact({
          company: "Acme Corp",
          contact_ref: "workspace:AbC",
          display_name: "Alice Exact Dup",
          email: "shared@acme.example",
        }),
        makeContact({
          company: "Acme Corp",
          contact_ref: null,
          display_name: "Shared Inbox Refless",
          email: "shared@acme.example",
        }),
        makeContact({
          company: "Beta Co",
          contact_ref: null,
          display_name: "Support Desk",
          email: "support@beta.example",
        }),
        makeContact({
          company: "Beta Co",
          contact_ref: "workspace:support-1",
          display_name: "Support Desk Named",
          email: "SUPPORT@beta.example",
        }),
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

  test("strips contact metadata on transcript merge chips, preserves exact existing casing, and keeps namesake invitees distinct without first-wins misattribution", () => {
    const namesakeEvent = makeEvent({
      invitees: [
        { email: "john@acme.example", name: "John Smith (Acme Corp)" },
        { email: "john@beta.example", name: "John Smith (Beta LLC)" },
      ],
    });

    const namesakeDirectory: OutlookContact[] = [
      makeContact({
        company: "Acme Corp",
        contact_ref: "outlook:john-acme",
        display_name: "John Smith",
        email: "john@acme.example",
        phone: "+1-555-1001",
      }),
      makeContact({
        company: "Beta LLC",
        contact_ref: "outlook:john-beta",
        display_name: "John Smith",
        email: "john@beta.example",
        phone: "+1-555-2002",
      }),
    ];

    // Case 1: "JOHN SMITH" is already in existingSpeakers -> merge chip preserves exact casing
    // and is completely metadata-free (no contact, no ambiguous subtitle/searchText).
    const assigned = buildSpeakerSuggestions({
      calendarEvents: [namesakeEvent],
      currentSpeaker: "Speaker 2",
      directoryContacts: namesakeDirectory,
      existingSpeakers: ["Speaker 2", "JOHN SMITH"],
      meLabel: "Host",
    });

    expect(assigned.transcript).toEqual([{ name: "JOHN SMITH" }]);
    expect(assigned.transcript[0]?.contact).toBeUndefined();
    expect(assigned.transcript[0]?.subtitle).toBeUndefined();
    expect(assigned.contacts.map((c) => c.contact?.contact_ref)).toEqual([
      "outlook:john-acme",
      "outlook:john-beta",
    ]);

    // Case 2: Unassigned namesake invitees with distinct emails stay distinct in `people`
    // with their own subtitles and contacts (no silent first-wins collapse).
    const unassigned = buildSpeakerSuggestions({
      calendarEvents: [namesakeEvent],
      currentSpeaker: "Speaker 2",
      directoryContacts: namesakeDirectory,
      existingSpeakers: ["Speaker 2"],
      meLabel: "Host",
    });

    const johnPicks = unassigned.people.filter(
      (item) => item.name === "John Smith"
    );

    expect(johnPicks).toHaveLength(2);
    expect(johnPicks.map((item) => item.subtitle)).toEqual([
      "Acme Corp · john@acme.example",
      "Beta LLC · john@beta.example",
    ]);
    expect(johnPicks.map((item) => item.contact?.contact_ref)).toEqual([
      "outlook:john-acme",
      "outlook:john-beta",
    ]);

    // Without directory contacts loaded yet, distinct email subtitles still differentiate them.
    const unassignedWithoutDir = buildSpeakerSuggestions({
      calendarEvents: [namesakeEvent],
      currentSpeaker: "Speaker 2",
      existingSpeakers: ["Speaker 2"],
      meLabel: "Host",
    });

    const emailOnlyJohns = unassignedWithoutDir.people.filter(
      (item) => item.name === "John Smith"
    );

    expect(emailOnlyJohns.map((item) => item.subtitle)).toEqual([
      "john@acme.example",
      "john@beta.example",
    ]);

    // Case 3: Namesake invitees without distinct emails strip `.contact` metadata.
    const ambiguousEmails = buildSpeakerSuggestions({
      calendarEvents: [
        makeEvent({
          invitees: [
            { email: "john@acme.example", name: "John Smith" },
            { email: "", name: "John Smith" },
          ],
        }),
      ],
      currentSpeaker: "Speaker 2",
      directoryContacts: namesakeDirectory,
      existingSpeakers: ["Speaker 2"],
      meLabel: "Host",
    });

    const ambiguousJohn = ambiguousEmails.people.filter(
      (item) => item.name === "John Smith"
    );

    expect(ambiguousJohn).toEqual([{ name: "John Smith" }]);

    // Case 4: Single unambiguous invitee already in existingSpeakers preserves exact casing
    // and NEVER carries `.contact` metadata on the merge chip.
    const singleAssigned = buildSpeakerSuggestions({
      calendarEvents: [
        makeEvent({
          invitees: [{ email: "john@acme.example", name: "John Smith" }],
        }),
      ],
      currentSpeaker: "Speaker 2",
      directoryContacts: [namesakeDirectory[0]],
      existingSpeakers: ["Speaker 2", "JOHN SMITH"],
      meLabel: "Host",
    });

    expect(singleAssigned.transcript).toHaveLength(1);
    expect(singleAssigned.transcript[0]?.name).toBe("JOHN SMITH");
    expect(singleAssigned.transcript[0]?.contact).toBeUndefined();
  });

  test("matches Unicode/CJK full names, punctuated companies (A.B. Corp, C++), hyphen/apostrophe names, and accented names while rejecting short plain words", () => {
    const directoryContacts: OutlookContact[] = [
      makeContact({
        company: "Pacific Parts",
        contact_ref: "c:cjk",
        display_name: "王小明",
        email: "wang@pacific.example",
      }),
      makeContact({
        company: "A.B. Corp",
        contact_ref: "c:ab",
        display_name: "Dana Abbott",
        email: "dana@ab.example",
      }),
      makeContact({
        company: "C++",
        contact_ref: "c:cpp",
        display_name: "Bjarne Dev",
        email: "dev@cpp.example",
      }),
      makeContact({
        company: "O'Brien Corp",
        contact_ref: "c:obrien-co",
        display_name: "Clara Walsh",
        email: "clara@obrien.example",
      }),
      makeContact({
        company: "Emerald Group",
        contact_ref: "c:obrien-person",
        display_name: "Sean O'Brien",
        email: "sean@emerald.example",
      }),
      makeContact({
        company: "Starfleet Labs",
        contact_ref: "c:jeanluc",
        display_name: "Jean-Luc",
        email: "jl@starfleet.example",
      }),
      makeContact({
        company: "Lumiere Studio",
        contact_ref: "c:accented",
        display_name: "Élodie Müller",
        email: "elodie@lumiere.example",
      }),
      makeContact({
        company: "Solis Design",
        contact_ref: "c:nfd",
        display_name: "José García",
        email: "jose@solis.example",
      }),
      // Short plain alphabetic company cores (< 4 chars) MUST NOT false-match.
      makeContact({
        company: "The",
        contact_ref: "c:short-the",
        display_name: "Short The",
        email: "the@short.example",
      }),
      makeContact({
        company: "Inc",
        contact_ref: "c:short-inc",
        display_name: "Short Inc",
        email: "inc@short.example",
      }),
      makeContact({
        company: "Cat",
        contact_ref: "c:short-cat",
        display_name: "Short Cat",
        email: "cat@short.example",
      }),
    ];

    const cjkAndPunctuated = buildSpeakerSuggestions({
      currentSpeaker: "Speaker 1",
      directoryContacts,
      meLabel: "Host",
      meetingTitle: "The Cat Inc Review for A.B. Corp and C++",
      prepNotes: "明天和王小明确认报价，并通知 Jean-Luc。",
    });

    expect(cjkAndPunctuated.related.map((item) => item.name)).toEqual([
      "Jean-Luc",
      "王小明",
      "Bjarne Dev",
      "Dana Abbott",
    ]);

    // Accented names match across NFC and NFD forms; Sean O'Brien + O'Brien Corp match cleanly;
    // ObjC++ must NOT false-match C++.
    const accentedAndBoundary = buildSpeakerSuggestions({
      currentSpeaker: "Speaker 1",
      directoryContacts,
      meLabel: "Host",
      meetingTitle: "O'Brien ObjC++ Sync",
      prepNotes:
        "Follow up with Sean O'Brien, Élodie Müller, and Jose\u0301 Garci\u0301a.",
    });

    expect(accentedAndBoundary.related.map((item) => item.name)).toEqual([
      "Élodie Müller",
      "José García",
      "Sean O'Brien",
      "Clara Walsh",
    ]);
  });

  test("does NOT promote internal colleagues on self-only or self+Gmail meetings", () => {
    const internalColleagues: OutlookContact[] = [
      makeContact({
        company: "Self Org",
        contact_ref: "c:colleague-1",
        display_name: "Jordan Coworker",
        email: "jordan@selforg.example",
      }),
      makeContact({
        company: "Self Org",
        contact_ref: "c:colleague-2",
        display_name: "Riley Teammate",
        email: "riley@selforg.example",
      }),
    ];

    const selfOnly = buildSpeakerSuggestions({
      calendarEvents: [
        makeEvent({
          invitees: [],
          organizer: { email: "host@selforg.example", name: "Host Person" },
          title: "Focus Block",
        }),
      ],
      currentSpeaker: "Speaker 1",
      directoryContacts: internalColleagues,
      meLabel: "Host",
      selfEmail: "host@selforg.example",
    });

    expect(selfOnly.related).toEqual([]);

    const selfPlusGmail = buildSpeakerSuggestions({
      calendarEvents: [
        makeEvent({
          invitees: [
            { email: "host@selforg.example", name: "Host Person" },
            { email: "guest@gmail.com", name: "External Guest" },
          ],
          title: "Intro Chat",
        }),
      ],
      currentSpeaker: "Speaker 1",
      directoryContacts: internalColleagues,
      meLabel: "Host",
      selfEmail: "host@selforg.example",
    });

    expect(selfPlusGmail.related).toEqual([]);

    // Mixed internal + Gmail guest is also NOT an internal-only meeting.
    const internalPlusGmail = buildSpeakerSuggestions({
      calendarEvents: [
        makeEvent({
          invitees: [
            { email: "host@selforg.example", name: "Host Person" },
            { email: "lead@selforg.example", name: "Team Lead" },
            { email: "guest@gmail.com", name: "External Guest" },
          ],
          title: "Candidate Interview",
        }),
      ],
      currentSpeaker: "Speaker 1",
      directoryContacts: internalColleagues,
      meLabel: "Host",
      selfEmail: "host@selforg.example",
    });

    expect(internalPlusGmail.related).toEqual([]);

    // Explicit mention in prepNotes still surfaces a colleague even on a self+Gmail meeting.
    const selfPlusGmailMention = buildSpeakerSuggestions({
      calendarEvents: [
        makeEvent({
          invitees: [
            { email: "host@selforg.example", name: "Host Person" },
            { email: "guest@gmail.com", name: "External Guest" },
          ],
          title: "Intro Chat",
        }),
      ],
      currentSpeaker: "Speaker 1",
      directoryContacts: internalColleagues,
      meLabel: "Host",
      prepNotes: "Hand off to Jordan Coworker afterwards.",
      selfEmail: "host@selforg.example",
    });

    expect(selfPlusGmailMention.related.map((item) => item.name)).toEqual([
      "Jordan Coworker",
    ]);
  });

  test("excludes normalized support/role mailboxes (support2@, support.us@, support+mail@, sales2.west@) from default related while keeping them searchable", () => {
    const groups = buildSpeakerSuggestions({
      calendarEvents: [
        makeEvent({
          invitees: [
            { email: "evan@northwind.example", name: "Evan Wilson" },
            { email: "host@selforg.example", name: "Host Person" },
          ],
          title: "Northwind Sync",
        }),
      ],
      currentSpeaker: "Speaker 1",
      directoryContacts: [
        makeContact({
          company: "Northwind Labs",
          contact_ref: "c:sarah",
          display_name: "Sarah Jenkins",
          email: "sarah@northwind.example",
        }),
        makeContact({
          company: "Northwind Labs",
          contact_ref: "c:sup2",
          display_name: "Northwind Desk Two",
          email: "support2@northwind.example",
        }),
        makeContact({
          company: "Northwind Labs",
          contact_ref: "c:sup-us",
          display_name: "Northwind US Desk",
          email: "support.us@northwind.example",
        }),
        makeContact({
          company: "Northwind Labs",
          contact_ref: "c:sup-plus",
          display_name: "Northwind Mail Desk",
          email: "support+mail@northwind.example",
        }),
        makeContact({
          company: "Northwind Labs",
          contact_ref: "c:sales2-west",
          display_name: "Northwind West Desk",
          email: "sales2.west@northwind.example",
        }),
      ],
      meLabel: "Host",
      selfEmail: "host@selforg.example",
    });

    expect(groups.related.map((item) => item.name)).toEqual(["Sarah Jenkins"]);

    // All four role mailboxes remain searchable when typing.
    const searchedSupport = filterSpeakerSuggestions(
      groups,
      "support",
      "Speaker 1"
    );

    expect(searchedSupport.contacts.map((c) => c.contact?.email)).toEqual([
      "support2@northwind.example",
      "support+mail@northwind.example",
      "support.us@northwind.example",
    ]);

    const searchedSales = filterSpeakerSuggestions(
      groups,
      "sales2",
      "Speaker 1"
    );

    expect(searchedSales.contacts.map((c) => c.contact?.email)).toEqual([
      "sales2.west@northwind.example",
    ]);
  });

  test("acoustic hint preserves uppercase existing transcript spelling without contact metadata and keeps distinct namesake invitees separate before directory load", () => {
    const withExistingUpper = buildSpeakerSuggestions({
      calendarEvents: [
        makeEvent({
          invitees: [{ email: "john@acme.example", name: "John Smith" }],
        }),
      ],
      currentSpeaker: "Speaker 2",
      directoryContacts: [
        makeContact({
          company: "Acme Corp",
          contact_ref: "outlook:john-acme",
          display_name: "John Smith",
          email: "john@acme.example",
        }),
      ],
      existingSpeakers: ["Speaker 2", "JOHN SMITH"],
      voiceprintSuggestions: [
        {
          candidate_name: "John Smith",
          label: "Speaker 2",
          reason: "voiceprint",
          score: 0.88,
        },
      ],
    });

    expect(withExistingUpper.people).toEqual([
      expect.objectContaining({
        badge: "88% voice",
        name: "JOHN SMITH",
      }),
    ]);
    expect(withExistingUpper.people[0]?.contact).toBeUndefined();

    const withTwoInviteesBeforeLoad = buildSpeakerSuggestions({
      calendarEvents: [
        makeEvent({
          invitees: [
            { email: "john@acme.example", name: "John Smith" },
            { email: "john@beta.example", name: "John Smith" },
          ],
        }),
      ],
      currentSpeaker: "Speaker 2",
      directoryContacts: [],
      existingSpeakers: ["Speaker 2"],
      voiceprintSuggestions: [
        {
          candidate_name: "John Smith",
          label: "Speaker 2",
          reason: "voiceprint",
          score: 0.91,
        },
      ],
    });

    expect(withTwoInviteesBeforeLoad.people).toEqual([
      expect.objectContaining({
        badge: "91% voice",
        name: "John Smith",
        subtitle: "john@acme.example",
      }),
      expect.objectContaining({
        badge: "91% voice",
        name: "John Smith",
        subtitle: "john@beta.example",
      }),
    ]);
    expect(withTwoInviteesBeforeLoad.people[0]?.contact).toBeUndefined();
    expect(withTwoInviteesBeforeLoad.people[1]?.contact).toBeUndefined();
  });

  test("does not falsely match dotted abbreviation A.B. Corp against A.B.C. Corp", () => {
    const groups = buildSpeakerSuggestions({
      currentSpeaker: "Speaker 1",
      directoryContacts: [
        makeContact({
          company: "A.B. Corp",
          contact_ref: "c:ab",
          display_name: "Pat Ellis",
          email: "pat@abcorp.example",
        }),
      ],
      meetingTitle: "A.B.C. Corp Technical Review",
      prepNotes: "Discussing X.A.B. Corp and A.B.C. Corp roadmap.",
    });

    expect(groups.related).toEqual([]);
  });
});
