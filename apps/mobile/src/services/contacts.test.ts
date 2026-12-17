import { describe, expect, test } from "bun:test";
import type { WorkspaceContact } from "@peacockery-meetily/shared";

import {
  buildSpeakerPickerSections,
  executeSpeakerRenameSubmit,
  filterMergeCandidates,
} from "../components/speaker-picker-filter";
import type { VoiceprintSummary } from "../db/voiceprint-db";
import {
  filterPhoneContacts,
  normalizePhoneContact,
  PhoneContactsService,
  type ContactsAdapter,
  type PhoneContact,
} from "./contacts";

describe("PhoneContactsService and speaker picker filtering", () => {
  test("normalizes and ranks contacts by name, company, email, and phone", () => {
    const normalized = normalizePhoneContact({
      id: "101",
      givenName: "  Elena ",
      familyName: "Vance ",
      company: "  Contoso Labs ",
      emails: [
        { address: "elena@contoso.example" },
        { address: "ELENA@contoso.example" },
        { address: "e.vance@personal.example" },
      ],
      phones: [{ number: "+1-555-0140" }, { number: "+1-555-0140" }],
    });

    expect(normalized).toEqual({
      id: "101",
      name: "Elena Vance",
      email: "elena@contoso.example",
      emails: ["elena@contoso.example", "e.vance@personal.example"],
      phone: "+1-555-0140",
      phones: ["+1-555-0140"],
      company: "Contoso Labs",
      contactRef: "phone:101",
    });

    // Empty name is skipped cleanly.
    expect(normalizePhoneContact({ id: "102", fullName: "   " })).toBeNull();

    const list: PhoneContact[] = [
      normalized!,
      {
        id: "103",
        name: "Marcus Contoso",
        email: "marcus@other.example",
        emails: ["marcus@other.example"],
        phone: null,
        phones: [],
        company: "Other Co",
        contactRef: "phone:103",
      },
      {
        id: "104",
        name: "Contoso Support",
        email: "help@contoso.example",
        emails: ["help@contoso.example"],
        phone: "+1-555-0199",
        phones: ["+1-555-0199"],
        company: "Contoso Labs",
        contactRef: "phone:104",
      },
    ];

    // Prefix name match ("Contoso Support") ranks ahead of substring name match
    // ("Marcus Contoso"), which ranks ahead of company-only match ("Elena Vance").
    const matches = filterPhoneContacts(list, "contoso");
    expect(matches.map((c) => c.name)).toEqual([
      "Contoso Support",
      "Marcus Contoso",
      "Elena Vance",
    ]);

    expect(filterPhoneContacts(list, "0199").map((c) => c.name)).toEqual([
      "Contoso Support",
    ]);
  });

  test("degrades gracefully when permission is denied or unavailable and caches when granted", async () => {
    let fetchCalls = 0;
    let requestCalls = 0;
    let status: "undetermined" | "granted" | "denied" = "undetermined";

    const adapter: ContactsAdapter = {
      async getPermissionStatus() {
        return status;
      },
      async requestPermission() {
        requestCalls += 1;
        return status;
      },
      async fetchContacts() {
        fetchCalls += 1;
        return [
          {
            id: "1",
            name: "Jordan Kim",
            email: "jordan@example.com",
            emails: ["jordan@example.com"],
            phone: "+1-555-0100",
            phones: ["+1-555-0100"],
            company: "Northwind",
            contactRef: "phone:1",
          },
        ];
      },
    };

    const svc = new PhoneContactsService(adapter);

    // loadIfGranted must NEVER prompt when undetermined.
    const first = await svc.loadIfGranted();
    expect(first).toEqual({ status: "undetermined", contacts: [] });
    expect(requestCalls).toBe(0);
    expect(fetchCalls).toBe(0);

    // Denied permission returns [] cleanly without throwing.
    status = "denied";
    const denied = await svc.requestAndLoad();
    expect(denied).toEqual({ status: "denied", contacts: [] });
    expect(requestCalls).toBe(1);
    expect(fetchCalls).toBe(0);

    // Granted permission fetches once and serves subsequent calls from memory cache.
    status = "granted";
    const granted1 = await svc.requestAndLoad();
    expect(granted1.status).toBe("granted");
    expect(granted1.contacts.length).toBe(1);
    expect(fetchCalls).toBe(1);

    const granted2 = await svc.loadIfGranted();
    expect(granted2.contacts.length).toBe(1);
    expect(fetchCalls).toBe(1);

    // Throwing adapter degrades gracefully to unavailable + [].
    const brokenSvc = new PhoneContactsService({
      async getPermissionStatus() {
        throw new Error("Native contacts unavailable");
      },
      async requestPermission() {
        throw new Error("Native contacts unavailable");
      },
      async fetchContacts() {
        throw new Error("Native contacts unavailable");
      },
    });
    expect(await brokenSvc.loadIfGranted()).toEqual({
      status: "unavailable",
      contacts: [],
    });
    expect(await brokenSvc.requestAndLoad()).toEqual({
      status: "unavailable",
      contacts: [],
    });
  });

  test("speaker picker groups sections cleanly and never caps filtered search at 14 results", () => {
    const cloudSpeakers: VoiceprintSummary[] = Array.from(
      { length: 24 },
      (_, idx) => ({
        id: `spk_${idx}`,
        namespace: "default",
        speaker_name: `Alex Member ${idx + 1}`,
        aliases: idx === 0 ? ["A-One"] : [],
        email: `alex${idx + 1}@acme.example`,
        company: "Acme Corp",
        phone: null,
        contact_ref: null,
        notes: null,
        sample_count: 2,
        total_speech_seconds: 24,
        is_seeded: false,
        is_cloud: true,
        updated_at: "2026-12-16T00:00:00.000Z",
      })
    );

    const phoneContacts: PhoneContact[] = Array.from(
      { length: 20 },
      (_, idx) => ({
        id: `c_${idx}`,
        name: `Alex Contact ${idx + 1}`,
        email: `contact${idx + 1}@acme.example`,
        emails: [`contact${idx + 1}@acme.example`],
        phone: null,
        phones: [],
        company: "Acme Corp",
        contactRef: `phone:c_${idx}`,
      })
    );

    const sections = buildSpeakerPickerSections({
      currentSpeaker: "Speaker 1",
      query: "alex",
      meLabel: "Alex Host",
      meetingSpeakers: ["Speaker 1", "Speaker 2", "Alex Guest"],
      suggestedNames: ["Alex Member 1"],
      voiceprintSpeakers: cloudSpeakers,
      phoneContacts,
    });

    expect(sections.isFiltered).toBe(true);
    expect(sections.meetingOptions).toEqual([
      { name: "Alex Member 1", badge: "Suggested" },
      { name: "Alex Host", badge: "You" },
    ]);
    expect(sections.mergeOptions).toEqual([
      { name: "Alex Guest", badge: "In meeting" },
    ]);
    expect(sections.relatedPeople).toEqual([]);
    expect(sections.totalVoiceprintsCount).toBe(24);
    expect(sections.totalContactsCount).toBe(20);
    // Both cloud voiceprints and phone contacts return ALL matches (> 14!) when filtered.
    expect(sections.cloudSpeakers.length).toBe(24);
    expect(sections.contacts.length).toBe(20);

    // Alias & company queries match cloud speakers too.
    const aliasResult = buildSpeakerPickerSections({
      currentSpeaker: "Speaker 1",
      query: "a-one",
      voiceprintSpeakers: cloudSpeakers,
      phoneContacts: [],
    });
    expect(aliasResult.cloudSpeakers.map((s) => s.speaker_name)).toEqual([
      "Alex Member 1",
    ]);
  });

  test("empty query hides raw A-Z directories, splits unassigned vs assigned merge options, and keeps acoustic suggestions in meetingOptions", () => {
    const cloudSpeakers: VoiceprintSummary[] = Array.from(
      { length: 12 },
      (_, idx) => ({
        id: `vp_${idx}`,
        namespace: "default",
        speaker_name: `Alpha Person ${idx + 1}`,
        aliases: [],
        email: `alpha${idx + 1}@other.example`,
        company: "Other Co",
        phone: null,
        contact_ref: null,
        notes: null,
        sample_count: 3,
        total_speech_seconds: 30,
        is_seeded: false,
        is_cloud: true,
        updated_at: "2026-12-16T00:00:00.000Z",
      })
    );

    const workspaceContacts: WorkspaceContact[] = Array.from(
      { length: 8 },
      (_, idx) => ({
        id: `ws_${idx}`,
        display_name: `Bravo Contact ${idx + 1}`,
        email: `bravo${idx + 1}@other.example`,
        company: "Other Co",
        phone: null,
        role: "Staff",
        source: "crm",
      })
    );

    const phoneContacts: PhoneContact[] = Array.from(
      { length: 6 },
      (_, idx) => ({
        id: `ph_${idx}`,
        name: `Charlie Phone ${idx + 1}`,
        email: `charlie${idx + 1}@personal.example`,
        emails: [`charlie${idx + 1}@personal.example`],
        phone: `+1-555-010${idx}`,
        phones: [`+1-555-010${idx}`],
        company: null,
        contactRef: `phone:ph_${idx}`,
      })
    );

    const sections = buildSpeakerPickerSections({
      currentSpeaker: "Speaker 1",
      query: "",
      meLabel: "Alex Rivera",
      meetingParticipants: ["Alex Rivera", "Jordan Patel", "Morgan Lee"],
      meetingSpeakers: [
        "Speaker 1",
        "Them 1",
        "Alex Rivera",
        "Jordan Patel",
        "Dana Lin",
        "Samira Patel",
        "Speaker 2",
      ],
      suggestedNames: ["Dana Lin"],
      voiceprintSpeakers: cloudSpeakers,
      workspaceContacts,
      phoneContacts,
    });

    expect(sections.isFiltered).toBe(false);
    // Raw alphabetical pools MUST stay hidden on empty query while counts stay populated.
    expect(sections.cloudSpeakers).toEqual([]);
    expect(sections.workspaceContacts).toEqual([]);
    expect(sections.contacts).toEqual([]);
    expect(sections.totalVoiceprintsCount).toBe(12);
    expect(sections.totalWorkspaceContactsCount).toBe(8);
    expect(sections.totalContactsCount).toBe(6);

    // Acoustic suggestion ("Dana Lin") stays at top of meetingOptions even though already in meetingSpeakers,
    // and unassigned invitee ("Morgan Lee") stays in meetingOptions.
    expect(sections.meetingOptions).toEqual([
      { name: "Dana Lin", badge: "Suggested" },
      { name: "Morgan Lee", badge: "Invitee" },
    ]);

    // Assigned meLabel preserves "You" badge; assigned invitees + other named speakers come before generic labels.
    expect(sections.mergeOptions).toEqual([
      { name: "Alex Rivera", badge: "You" },
      { name: "Jordan Patel", badge: "In meeting" },
      { name: "Samira Patel", badge: "In meeting" },
      { name: "Them 1", badge: "Speaker" },
      { name: "Speaker 2", badge: "Speaker" },
    ]);

    // Opening modal on an already-named speaker (query === currentSpeaker) also stays unfiltered.
    const sameAsCurrent = buildSpeakerPickerSections({
      currentSpeaker: "Dana Lin",
      query: "dana lin",
      meLabel: "Alex Rivera",
      meetingSpeakers: ["Dana Lin", "Alex Rivera", "Speaker 2"],
      voiceprintSpeakers: cloudSpeakers,
      workspaceContacts,
      phoneContacts,
    });
    expect(sameAsCurrent.isFiltered).toBe(false);
    expect(sameAsCurrent.cloudSpeakers).toEqual([]);
    expect(sameAsCurrent.workspaceContacts).toEqual([]);
    expect(sameAsCurrent.contacts).toEqual([]);
    expect(sameAsCurrent.mergeOptions).toEqual([
      { name: "Alex Rivera", badge: "You" },
      { name: "Speaker 2", badge: "Speaker" },
    ]);
  });

  test("empty query surfaces up to 5 meeting-relevant relatedPeople and excludes generic support mailboxes and consumer domains", () => {
    const makeVp = (
      id: string,
      name: string,
      opts: Partial<VoiceprintSummary> = {}
    ): VoiceprintSummary => ({
      id,
      namespace: "default",
      speaker_name: name,
      aliases: [],
      email: null,
      company: null,
      phone: null,
      contact_ref: null,
      notes: null,
      sample_count: 2,
      total_speech_seconds: 20,
      is_seeded: false,
      is_cloud: true,
      updated_at: "2026-12-16T00:00:00.000Z",
      ...opts,
    });

    const voiceprints: VoiceprintSummary[] = [
      makeVp("vp_1", "Elena Vance", {
        email: "elena@northwind.example",
        company: "Northwind Systems, Inc.",
        sample_count: 6,
        contact_ref: "workspace:ws_elena",
      }),
      makeVp("vp_2", "Marcus Reid", {
        email: "marcus@northwind.example",
        company: "Northwind Systems",
        sample_count: 15,
      }),
      makeVp("vp_3", "Coworker Taylor", {
        email: "taylor@myorg.example",
        company: "MyOrg LLC",
        sample_count: 10,
      }),
      makeVp("vp_4", "Gmail Friend", {
        email: "friend2@gmail.com",
        company: null,
        sample_count: 5,
      }),
      makeVp("vp_5", "Already Attending", {
        email: "attending@northwind.example",
        company: "Northwind",
        sample_count: 8,
      }),
      makeVp("vp_6", "Support Desk", {
        email: "support@northwind.example",
        company: "Northwind",
        sample_count: 4,
      }),
      makeVp("vp_7", "Unrelated High Samples", {
        email: "someone@unrelated.example",
        company: "Unrelated Corp",
        sample_count: 20,
      }),
    ];

    const workspaceContacts: WorkspaceContact[] = [
      // Duplicate of vp_1 by contact_ref: should be deduplicated.
      {
        id: "ws_elena",
        display_name: "Elena Vance",
        email: "elena@northwind.example",
        company: "Northwind Systems, Inc.",
        phone: "+1-555-0111",
        role: "VP Engineering",
        source: "crm",
      },
      // Full name mentioned in prepNotes (+100).
      {
        id: "ws_priya",
        display_name: "Priya Nair",
        email: "priya@partner.example",
        company: "Partner Co",
        phone: null,
        role: "Director",
        source: "crm",
      },
      // External domain (+80) + company (+50) = 130.
      {
        id: "ws_noah",
        display_name: "Noah Brooks",
        email: "noah@northwind.example",
        company: "Northwind Labs",
        phone: null,
        role: "PM",
        source: "crm",
      },
      // External domain only (+80) x 3 to test max-5 cap.
      {
        id: "ws_liam",
        display_name: "Liam Ortiz",
        email: "liam@northwind.example",
        company: null,
        phone: null,
        role: null,
        source: "crm",
      },
      {
        id: "ws_hannah",
        display_name: "Hannah Kim",
        email: "hannah@northwind.example",
        company: null,
        phone: null,
        role: null,
        source: "crm",
      },
      {
        id: "ws_zoe",
        display_name: "Zoe Foster",
        email: "zoe@northwind.example",
        company: null,
        phone: null,
        role: null,
        source: "crm",
      },
      // Generic support/role mailboxes MUST be excluded from default relatedPeople.
      {
        id: "ws_role_1",
        display_name: "Northwind Info",
        email: "info@northwind.example",
        company: "Northwind",
        phone: null,
        role: null,
        source: "crm",
      },
      {
        id: "ws_role_2",
        display_name: "Sales Team",
        email: "sales@northwind.example",
        company: "Northwind",
        phone: null,
        role: null,
        source: "crm",
      },
      {
        id: "ws_role_3",
        display_name: "Service General",
        email: "service-general@northwind.example",
        company: "Northwind",
        phone: null,
        role: null,
        source: "crm",
      },
      {
        id: "ws_role_4",
        display_name: "Customer Service",
        email: "help@northwind.example",
        company: "Northwind",
        phone: null,
        role: null,
        source: "crm",
      },
      {
        id: "ws_role_5",
        display_name: "Technical Support",
        email: "desk@northwind.example",
        company: "Northwind",
        phone: null,
        role: null,
        source: "crm",
      },
      {
        id: "ws_role_6",
        display_name: "Automated Notice",
        email: "noreply@northwind.example",
        company: "Northwind",
        phone: null,
        role: null,
        source: "crm",
      },
      // Stopword company ("Meeting Solutions LLC") should NOT match "Meeting" in title.
      {
        id: "ws_stopword",
        display_name: "False Positive",
        email: "fp@other.example",
        company: "Meeting Solutions LLC",
        phone: null,
        role: null,
        source: "crm",
      },
    ];

    const sections = buildSpeakerPickerSections({
      currentSpeaker: "Speaker 1",
      query: "",
      meLabel: "Alex Rivera",
      meetingTitle: "Northwind Q4 Meeting with Elena Vance",
      prepNotes: "Confirm timeline with Priya Nair before Friday.",
      meetingParticipants: ["Already Attending"],
      meetingParticipantEmails: [
        "alex@myorg.example",
        "attending@northwind.example",
        "friend@gmail.com",
      ],
      selfEmail: "alex@myorg.example",
      voiceprintSpeakers: voiceprints,
      workspaceContacts,
      phoneContacts: [],
    });

    expect(sections.isFiltered).toBe(false);
    expect(sections.relatedPeople.length).toBe(5);
    // Expected order by score:
    // 1. Elena Vance: full name (+100) + external domain (+80) + company (+50) + vp(15+6) = 251
    // 2. Marcus Reid: external domain (+80) + company (+50) + vp(15+10) = 155
    // 3. Noah Brooks: external domain (+80) + company (+50) = 130
    // 4. Priya Nair: full name in prepNotes (+100) = 100
    // 5. Hannah Kim: external domain (+80), alphabetically before Liam Ortiz & Zoe Foster
    expect(sections.relatedPeople.map((p) => p.name)).toEqual([
      "Elena Vance",
      "Marcus Reid",
      "Noah Brooks",
      "Priya Nair",
      "Hannah Kim",
    ]);
    expect(sections.relatedPeople[0]).toMatchObject({
      name: "Elena Vance",
      email: "elena@northwind.example",
      company: "Northwind Systems, Inc.",
      phone: "+1-555-0111",
      contactRef: "workspace:ws_elena",
      sampleCount: 6,
      source: "voiceprint",
    });

    // Support/role mailboxes stay searchable when typing!
    const searchedSupport = buildSpeakerPickerSections({
      currentSpeaker: "Speaker 1",
      query: "service-general",
      voiceprintSpeakers: voiceprints,
      workspaceContacts,
      phoneContacts: [],
    });
    expect(searchedSupport.workspaceContacts.map((c) => c.id)).toEqual([
      "ws_role_3",
    ]);

    // Internal-only meeting (only self domain colleagues on call) DOES match self domain (+40).
    const internalOnly = buildSpeakerPickerSections({
      currentSpeaker: "Speaker 1",
      query: "",
      meLabel: "Alex Rivera",
      meetingTitle: "Weekly Standup",
      meetingParticipantEmails: ["alex@myorg.example", "sam@myorg.example"],
      selfEmail: "alex@myorg.example",
      voiceprintSpeakers: voiceprints,
      workspaceContacts: [],
      phoneContacts: [],
    });
    expect(internalOnly.relatedPeople.map((p) => p.name)).toEqual([
      "Coworker Taylor",
    ]);

    // No participant emails at all: self domain MUST NOT leak random coworkers into relatedPeople.
    const noParticipants = buildSpeakerPickerSections({
      currentSpeaker: "Speaker 1",
      query: "",
      meLabel: "Alex Rivera",
      meetingTitle: "Quick Memo",
      meetingParticipantEmails: [],
      selfEmail: "alex@myorg.example",
      voiceprintSpeakers: voiceprints,
      workspaceContacts: [],
      phoneContacts: [],
    });
    expect(noParticipants.relatedPeople).toEqual([]);
  });

  test("active search ranks across 5 relevance tiers with sample_count tie-break and deduplicates matched workspace contacts cleanly", () => {
    const makeVp = (
      id: string,
      name: string,
      opts: Partial<VoiceprintSummary> = {}
    ): VoiceprintSummary => ({
      id,
      namespace: "default",
      speaker_name: name,
      aliases: [],
      email: null,
      company: null,
      phone: null,
      contact_ref: null,
      notes: null,
      sample_count: 1,
      total_speech_seconds: 10,
      is_seeded: false,
      is_cloud: true,
      updated_at: "2026-12-16T00:00:00.000Z",
      ...opts,
    });

    const voiceprints: VoiceprintSummary[] = [
      // Tier 4: substring inside name
      makeVp("vp_sub", "Supernova Lee", { sample_count: 20 }),
      // Tier 3: company word-start
      makeVp("vp_co", "Dana Lin", { company: "Nova Logistics", sample_count: 5 }),
      // Tier 3: email domain word-start
      makeVp("vp_dom", "Mei Wu", { email: "mei@novatech.example", sample_count: 9 }),
      // Tier 2: word-start in name
      makeVp("vp_word", "Alex Nova", { sample_count: 3 }),
      // Tier 1: prefix match, lower sample_count
      makeVp("vp_pref_low", "Nova Adams", {
        email: "nova.adams@acme.example",
        contact_ref: "workspace:WsIdAbC",
        sample_count: 2,
      }),
      // Tier 1: prefix match, higher sample_count (MUST beat Nova Adams!)
      makeVp("vp_pref_high", "Nova Chen", {
        email: "nova.chen@acme.example",
        sample_count: 8,
      }),
      // Tier 0: exact lowercase match
      makeVp("vp_exact", "Nova", { sample_count: 1 }),
    ];

    const workspaceContacts: WorkspaceContact[] = [
      // Matched by vp_pref_low contact_ref -> deduplicated.
      {
        id: "WsIdAbC",
        display_name: "Nova Adams",
        email: "nova.adams@acme.example",
        company: "Acme Corp",
        phone: null,
        role: "Lead",
        source: "crm",
      },
      // Distinct same-name person with different case-sensitive id -> MUST remain visible!
      {
        id: "WsIdaBc",
        display_name: "Nova Adams",
        email: "nova.adams@other.example",
        company: "Other Co",
        phone: null,
        role: "Analyst",
        source: "crm",
      },
      // Matched by vp_pref_high email fallback (vp_pref_high has no contact_ref) -> deduplicated.
      {
        id: "ws_chen",
        display_name: "Nova Chen",
        email: "NOVA.CHEN@acme.example",
        company: "Acme Corp",
        phone: null,
        role: "VP",
        source: "crm",
      },
      // Distinct workspace-only contact matching by email local-part (tier 3).
      {
        id: "ws_local",
        display_name: "Sam Park",
        email: "nova.park@partner.example",
        company: "Partner Co",
        phone: null,
        role: null,
        source: "crm",
      },
    ];

    const phoneContacts: PhoneContact[] = [
      {
        id: "p1",
        name: "Supernova Mobile",
        email: null,
        emails: [],
        phone: "+1-555-0101",
        phones: ["+1-555-0101"],
        company: null,
        contactRef: "phone:p1",
      },
      {
        id: "p2",
        name: "Owen Blake",
        email: "owen@novacorp.example",
        emails: ["owen@novacorp.example"],
        phone: null,
        phones: [],
        company: "Other",
        contactRef: "phone:p2",
      },
      {
        id: "p3",
        name: "Clara Nova",
        email: null,
        emails: [],
        phone: null,
        phones: [],
        company: null,
        contactRef: "phone:p3",
      },
      {
        id: "p4",
        name: "Nova Bell",
        email: null,
        emails: [],
        phone: null,
        phones: [],
        company: null,
        contactRef: "phone:p4",
      },
    ];

    const sections = buildSpeakerPickerSections({
      currentSpeaker: "Speaker 1",
      query: "nova",
      voiceprintSpeakers: voiceprints,
      workspaceContacts,
      phoneContacts,
    });

    expect(sections.isFiltered).toBe(true);
    expect(sections.relatedPeople).toEqual([]);
    expect(sections.cloudSpeakers.map((s) => s.speaker_name)).toEqual([
      "Nova", // tier 0
      "Nova Chen", // tier 1, sample_count 8
      "Nova Adams", // tier 1, sample_count 2
      "Alex Nova", // tier 2
      "Mei Wu", // tier 3, sample_count 9
      "Dana Lin", // tier 3, sample_count 5
      "Supernova Lee", // tier 4
    ]);
    expect(sections.workspaceContacts.map((c) => c.id)).toEqual([
      "WsIdaBc",
      "ws_local",
    ]);
    expect(sections.contacts.map((c) => c.name)).toEqual([
      "Nova Bell", // tier 1
      "Clara Nova", // tier 2
      "Owen Blake", // tier 3 (email domain)
      "Supernova Mobile", // tier 4
    ]);

    // Multi-token search spans name + company across space-separated tokens.
    const multiToken = buildSpeakerPickerSections({
      currentSpeaker: "Speaker 1",
      query: "dana logistics",
      voiceprintSpeakers: voiceprints,
      workspaceContacts,
      phoneContacts,
    });
    expect(multiToken.cloudSpeakers.map((s) => s.speaker_name)).toEqual([
      "Dana Lin",
    ]);
  });

  test("VoiceprintSpeakerSheet merge candidate filter does not truncate filtered search results at 30", () => {
    const speakers: VoiceprintSummary[] = Array.from({ length: 45 }, (_, idx) => ({
      id: `spk_${idx}`,
      namespace: "team-a",
      speaker_name: `Jordan Partner ${idx + 1}`,
      aliases: idx === 44 ? ["JP-Last"] : [],
      email: `jordan${idx + 1}@partner.example`,
      company: "Partner Co",
      phone: null,
      contact_ref: null,
      notes: null,
      sample_count: 1,
      total_speech_seconds: 12,
      is_seeded: false,
      is_cloud: true,
      updated_at: "2026-12-16T00:00:00.000Z",
    }));

    const filtered = filterMergeCandidates(speakers, "spk_0", "jordan");
    expect(filtered.length).toBe(44);
    expect(filtered.some((s) => s.id === "spk_44")).toBe(true);

    const byAlias = filterMergeCandidates(speakers, "spk_0", "jp-last");
    expect(byAlias.map((s) => s.id)).toEqual(["spk_44"]);
  });

  test("SpeakerRenameModal submit awaits persistence, prevents double-submit, and stays open with error on failure", async () => {
    const inFlightRef = { current: false };
    const submittingStates: boolean[] = [];
    const errors: (string | null)[] = [];
    let closedCount = 0;
    let confirmCalls = 0;

    let rejectFirst!: (err: Error) => void;
    const firstAttempt = executeSpeakerRenameSubmit({
      inFlightRef,
      fromSpeaker: "Speaker 1",
      selection: { name: "Alice Chen" },
      onConfirm: () => {
        confirmCalls += 1;
        return new Promise<void>((_resolve, reject) => {
          rejectFirst = reject;
        });
      },
      onSubmittingChange: (val) => submittingStates.push(val),
      onError: (msg) => errors.push(msg),
      onClose: () => {
        closedCount += 1;
      },
    });

    // Double-submit while first request is still pending MUST be ignored.
    const dupAttempt = await executeSpeakerRenameSubmit({
      inFlightRef,
      fromSpeaker: "Speaker 1",
      selection: { name: "Alice Chen" },
      onConfirm: () => {
        confirmCalls += 1;
      },
      onSubmittingChange: (val) => submittingStates.push(val),
      onError: (msg) => errors.push(msg),
      onClose: () => {
        closedCount += 1;
      },
    });
    expect(dupAttempt).toBe(false);
    expect(confirmCalls).toBe(1);
    expect(closedCount).toBe(0);

    // Reject persistence -> modal MUST stay open and display the inline error.
    rejectFirst(new Error("SQLite disk full"));
    const firstResult = await firstAttempt;
    expect(firstResult).toBe(false);
    expect(closedCount).toBe(0);
    expect(inFlightRef.current).toBe(false);
    expect(submittingStates).toEqual([true, false]);
    expect(errors).toEqual([null, "SQLite disk full"]);

    // Retry succeeds -> clears error, awaits completion, and closes modal.
    const retryResult = await executeSpeakerRenameSubmit({
      inFlightRef,
      fromSpeaker: "Speaker 1",
      selection: { name: "Alice Chen" },
      onConfirm: async () => {
        confirmCalls += 1;
      },
      onSubmittingChange: (val) => submittingStates.push(val),
      onError: (msg) => errors.push(msg),
      onClose: () => {
        closedCount += 1;
      },
    });
    expect(retryResult).toBe(true);
    expect(confirmCalls).toBe(2);
    expect(closedCount).toBe(1);
    expect(errors[errors.length - 1]).toBeNull();
  });

  test("keeps ambiguous shared-email contacts order-invariant, blocks cross-ref metadata inheritance, and preserves both in filtered search", () => {
    const makeVp = (
      id: string,
      name: string,
      opts: Partial<VoiceprintSummary> = {}
    ): VoiceprintSummary => ({
      id,
      namespace: "default",
      speaker_name: name,
      aliases: [],
      email: null,
      company: null,
      phone: null,
      contact_ref: null,
      notes: null,
      sample_count: 3,
      total_speech_seconds: 30,
      is_seeded: false,
      is_cloud: true,
      updated_at: "2026-12-17T00:00:00.000Z",
      ...opts,
    });

    const contactUpper: WorkspaceContact = {
      id: "AB",
      display_name: "Alex Shared",
      email: "shared@acme.example",
      company: "Acme Alpha",
      phone: "+1-555-0101",
      role: "Director",
      source: "crm",
    };
    const contactLower: WorkspaceContact = {
      id: "ab",
      display_name: "Alex Shared",
      email: "SHARED@acme.example",
      company: "Acme Beta",
      phone: "+1-555-0102",
      role: "Engineer",
      source: "crm",
    };
    const contactSolo: WorkspaceContact = {
      id: "SoloAB",
      display_name: "Jordan Solo",
      email: "solo@acme.example",
      company: "Acme Solo",
      phone: "+1-555-0199",
      role: "VP",
      source: "crm",
    };

    const voiceprints: VoiceprintSummary[] = [
      // Mismatched case contact_ref MUST NEVER inherit phone/company/role from AB or ab.
      makeVp("vp_wrong_ref", "Alex WrongRef", {
        email: "shared@acme.example",
        contact_ref: "workspace:Ab",
        company: null,
        phone: null,
      }),
      // Reference-free voiceprint with ambiguous shared email MUST NOT merge with AB or ab.
      makeVp("vp_ref_free", "Alex Voice", {
        email: "shared@acme.example",
        contact_ref: null,
        company: null,
        phone: null,
      }),
      // Mismatched case contact_ref against a UNIQUE email contact MUST STILL never inherit or suppress.
      makeVp("vp_solo_mismatch", "Jordan Mismatch", {
        email: "solo@acme.example",
        contact_ref: "workspace:SoloAb",
        company: null,
        phone: null,
      }),
    ];

    const forward = buildSpeakerPickerSections({
      currentSpeaker: "Speaker 1",
      query: "",
      meetingParticipantEmails: ["invitee@acme.example"],
      voiceprintSpeakers: voiceprints,
      workspaceContacts: [contactUpper, contactLower, contactSolo],
      phoneContacts: [],
    });
    const reversed = buildSpeakerPickerSections({
      currentSpeaker: "Speaker 1",
      query: "",
      meetingParticipantEmails: ["invitee@acme.example"],
      voiceprintSpeakers: voiceprints,
      workspaceContacts: [contactLower, contactUpper, contactSolo],
      phoneContacts: [],
    });

    // Reversing input order of shared-email contacts MUST yield identical deterministic output.
    expect(forward.relatedPeople).toEqual(reversed.relatedPeople);

    const wrongRefItem = forward.relatedPeople.find(
      (p) => p.key === "vp:vp_wrong_ref"
    );
    expect(wrongRefItem).toMatchObject({
      name: "Alex WrongRef",
      email: "shared@acme.example",
      company: null,
      phone: null,
      role: null,
      contactRef: "workspace:Ab",
    });

    const refFreeItem = forward.relatedPeople.find(
      (p) => p.key === "vp:vp_ref_free"
    );
    expect(refFreeItem).toMatchObject({
      name: "Alex Voice",
      email: "shared@acme.example",
      company: null,
      phone: null,
      role: null,
      contactRef: null,
    });

    const soloMismatchItem = forward.relatedPeople.find(
      (p) => p.key === "vp:vp_solo_mismatch"
    );
    expect(soloMismatchItem).toMatchObject({
      name: "Jordan Mismatch",
      email: "solo@acme.example",
      company: null,
      phone: null,
      role: null,
      contactRef: "workspace:SoloAb",
    });

    // Both AB and ab remain present in relatedPeople when room allows.
    const abOnlyForward = buildSpeakerPickerSections({
      currentSpeaker: "Speaker 1",
      query: "",
      meetingParticipantEmails: ["invitee@acme.example"],
      voiceprintSpeakers: [voiceprints[0], voiceprints[1]],
      workspaceContacts: [contactUpper, contactLower],
      phoneContacts: [],
    });
    const abOnlyReversed = buildSpeakerPickerSections({
      currentSpeaker: "Speaker 1",
      query: "",
      meetingParticipantEmails: ["invitee@acme.example"],
      voiceprintSpeakers: [voiceprints[0], voiceprints[1]],
      workspaceContacts: [contactLower, contactUpper],
      phoneContacts: [],
    });
    expect(abOnlyForward.relatedPeople).toEqual(abOnlyReversed.relatedPeople);
    expect(abOnlyForward.relatedPeople.map((p) => p.key)).toEqual([
      "vp:vp_ref_free",
      "vp:vp_wrong_ref",
      "ws:AB",
      "ws:ab",
    ]);

    // Filtered search: BOTH AB and ab MUST remain visible against ref-free and mismatched-ref voiceprints.
    const filteredForward = buildSpeakerPickerSections({
      currentSpeaker: "Speaker 1",
      query: "shared@acme.example",
      voiceprintSpeakers: voiceprints,
      workspaceContacts: [contactUpper, contactLower, contactSolo],
      phoneContacts: [],
    });
    const filteredReversed = buildSpeakerPickerSections({
      currentSpeaker: "Speaker 1",
      query: "shared@acme.example",
      voiceprintSpeakers: voiceprints,
      workspaceContacts: [contactLower, contactUpper, contactSolo],
      phoneContacts: [],
    });
    expect(filteredForward.workspaceContacts.map((c) => c.id)).toEqual([
      "AB",
      "ab",
    ]);
    expect(filteredReversed.workspaceContacts.map((c) => c.id)).toEqual([
      "AB",
      "ab",
    ]);

    // Mismatched contact_ref (workspace:SoloAb) MUST NOT suppress workspace:SoloAB even though email is unique.
    const filteredSolo = buildSpeakerPickerSections({
      currentSpeaker: "Speaker 1",
      query: "solo@acme.example",
      voiceprintSpeakers: voiceprints,
      workspaceContacts: [contactUpper, contactLower, contactSolo],
      phoneContacts: [],
    });
    expect(filteredSolo.workspaceContacts.map((c) => c.id)).toEqual(["SoloAB"]);

    // Exact case-sensitive contact_ref ("workspace:AB") suppresses ONLY AB, leaving ab visible.
    const exactRefSearch = buildSpeakerPickerSections({
      currentSpeaker: "Speaker 1",
      query: "shared@acme.example",
      voiceprintSpeakers: [
        makeVp("vp_exact_upper", "Alex Upper", {
          email: "shared@acme.example",
          contact_ref: "workspace:AB",
        }),
      ],
      workspaceContacts: [contactUpper, contactLower],
      phoneContacts: [],
    });
    expect(exactRefSearch.workspaceContacts.map((c) => c.id)).toEqual(["ab"]);
  });

  test("preserves exact transcript spelling in mergeOptions when invitees or meLabel match case-insensitively", () => {
    const sections = buildSpeakerPickerSections({
      currentSpeaker: "Speaker 1",
      query: "",
      meLabel: "Alex Rivera",
      meetingParticipants: ["John Smith", "Morgan Lee"],
      meetingSpeakers: ["Speaker 1", "ALEX RIVERA", "JOHN SMITH", "Speaker 2"],
      voiceprintSpeakers: [],
      workspaceContacts: [],
      phoneContacts: [],
    });

    expect(sections.meetingOptions).toEqual([
      { name: "Morgan Lee", badge: "Invitee" },
    ]);
    expect(sections.mergeOptions).toEqual([
      { name: "ALEX RIVERA", badge: "You" },
      { name: "JOHN SMITH", badge: "In meeting" },
      { name: "Speaker 2", badge: "Speaker" },
    ]);

    const filtered = buildSpeakerPickerSections({
      currentSpeaker: "Speaker 1",
      query: "john",
      meLabel: "Alex Rivera",
      meetingParticipants: ["John Smith"],
      meetingSpeakers: ["Speaker 1", "JOHN SMITH"],
      voiceprintSpeakers: [],
      workspaceContacts: [],
      phoneContacts: [],
    });
    expect(filtered.mergeOptions).toEqual([
      { name: "JOHN SMITH", badge: "In meeting" },
    ]);
  });

  test("matches CJK full names, Unicode boundaries, and punctuated company names like A.B. Corp and C++ in relatedPeople", () => {
    const workspaceContacts: WorkspaceContact[] = [
      {
        id: "ws_cjk",
        display_name: "王小明",
        email: "wang@other.example",
        company: null,
        phone: null,
        role: null,
        source: "crm",
      },
      {
        id: "ws_cjk_short",
        display_name: "王",
        email: "single@other.example",
        company: null,
        phone: null,
        role: null,
        source: "crm",
      },
      {
        id: "ws_ab_corp",
        display_name: "Sam Park",
        email: "sam@other.example",
        company: "A.B. Corp",
        phone: null,
        role: null,
        source: "crm",
      },
      {
        id: "ws_cpp",
        display_name: "Casey Wu",
        email: "casey@other.example",
        company: "C++",
        phone: null,
        role: null,
        source: "crm",
      },
      {
        id: "ws_unicode",
        display_name: "José García",
        email: "jose@other.example",
        company: null,
        phone: null,
        role: null,
        source: "crm",
      },
      {
        id: "ws_short_alpha",
        display_name: "Short Alpha",
        email: "short@other.example",
        company: "IBM",
        phone: null,
        role: null,
        source: "crm",
      },
    ];

    const matched = buildSpeakerPickerSections({
      currentSpeaker: "Speaker 1",
      query: "",
      meetingTitle: "和王小明讨论 A.B. Corp 与 C++ 以及 IBM 接口",
      prepNotes: "Loop in José García after the call.",
      voiceprintSpeakers: [],
      workspaceContacts,
      phoneContacts: [],
    });

    expect(matched.relatedPeople.map((p) => p.name)).toEqual([
      "José García",
      "王小明",
      "Casey Wu",
      "Sam Park",
    ]);

    // Dotted abbreviation must not falsely match longer abbreviations or non-dotted tokens,
    // and symbol companies must respect Unicode letter/number boundaries.
    const falseBoundary = buildSpeakerPickerSections({
      currentSpeaker: "Speaker 1",
      query: "",
      meetingTitle: "Call with A.B.C. Corp, AB Corp, AC++, and AJosé García",
      voiceprintSpeakers: [],
      workspaceContacts,
      phoneContacts: [],
    });
    expect(falseBoundary.relatedPeople).toEqual([]);
  });

  test("excludes support/role mailbox +tag, digit, and regional dot variants from default relatedPeople while keeping them searchable", () => {
    const workspaceContacts: WorkspaceContact[] = [
      {
        id: "ws_sup_plus",
        display_name: "Pat Morgan",
        email: "support+mail@northwind.example",
        company: "Northwind",
        phone: null,
        role: null,
        source: "crm",
      },
      {
        id: "ws_sup_digit",
        display_name: "Lee Chen",
        email: "support2@northwind.example",
        company: "Northwind",
        phone: null,
        role: null,
        source: "crm",
      },
      {
        id: "ws_sup_dot",
        display_name: "Drew Kim",
        email: "support.us@northwind.example",
        company: "Northwind",
        phone: null,
        role: null,
        source: "crm",
      },
      {
        id: "ws_sup_combo",
        display_name: "Robin Park",
        email: "support2.us+vip@northwind.example",
        company: "Northwind",
        phone: null,
        role: null,
        source: "crm",
      },
      {
        id: "ws_real_person",
        display_name: "Elena Vance",
        email: "elena+work@northwind.example",
        company: "Northwind",
        phone: null,
        role: null,
        source: "crm",
      },
    ];

    const defaultSections = buildSpeakerPickerSections({
      currentSpeaker: "Speaker 1",
      query: "",
      meetingParticipantEmails: ["invitee@northwind.example"],
      voiceprintSpeakers: [],
      workspaceContacts,
      phoneContacts: [],
    });
    expect(defaultSections.relatedPeople.map((p) => p.name)).toEqual([
      "Elena Vance",
    ]);

    // Typing "support" MUST still surface all support mailbox contacts.
    const searched = buildSpeakerPickerSections({
      currentSpeaker: "Speaker 1",
      query: "support",
      voiceprintSpeakers: [],
      workspaceContacts,
      phoneContacts: [],
    });
    expect(searched.workspaceContacts.map((c) => c.id)).toEqual([
      "ws_sup_dot",
      "ws_sup_digit",
      "ws_sup_plus",
      "ws_sup_combo",
    ]);
  });

  test("resolves acoustic suggestedNames through exact existing transcript spelling", () => {
    const sections = buildSpeakerPickerSections({
      currentSpeaker: "Speaker 2",
      query: "",
      meetingSpeakers: ["Speaker 2", "JOHN SMITH"],
      meetingParticipants: ["John Smith"],
      suggestedNames: ["John Smith"],
      voiceprintSpeakers: [],
      workspaceContacts: [],
      phoneContacts: [],
    });

    expect(sections.meetingOptions).toEqual([
      { name: "JOHN SMITH", badge: "Suggested" },
    ]);
    expect(sections.mergeOptions).toEqual([]);
  });

  test("matches standalone hyphenated Jean-Luc and NFD decomposed Jose Garcia without matching A.B. against A.B.C.", () => {
    const decomposedName = "Jose\u0301 Garci\u0301a";
    const composedContext = "Follow up with Jean-Luc and Jos\u00e9 Garc\u00eda; also review A.B.C. Corp.";

    const sections = buildSpeakerPickerSections({
      currentSpeaker: "Speaker 1",
      query: "",
      meetingTitle: "Roadmap",
      prepNotes: composedContext,
      voiceprintSpeakers: [],
      workspaceContacts: [
        {
          id: "ws_jl",
          display_name: "Jean-Luc",
          email: "jl@example.org",
          company: null,
          phone: null,
          role: null,
          source: "crm",
        },
        {
          id: "ws_jg",
          display_name: decomposedName,
          email: "jg@example.org",
          company: null,
          phone: null,
          role: null,
          source: "crm",
        },
        {
          id: "ws_ab",
          display_name: "Pat Ellis",
          email: "pat@abcorp.example",
          company: "A.B. Corp",
          phone: null,
          role: null,
          source: "crm",
        },
      ],
      phoneContacts: [],
    });

    expect(sections.relatedPeople.map((p) => p.key).sort()).toEqual([
      "ws:ws_jg",
      "ws:ws_jl",
    ]);
  });
});
