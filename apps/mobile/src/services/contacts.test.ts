import { describe, expect, test } from "bun:test";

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
      { name: "Alex Guest", badge: "In meeting" },
    ]);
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
});
