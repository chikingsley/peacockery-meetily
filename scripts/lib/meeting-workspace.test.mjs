import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  buildDefaultCallBrief,
  buildDefaultEventBrief,
  cleanEventNotes,
  isSkippableMeeting,
  loadMirrorCompanyIndex,
  matchMirrorCompany,
} from "./meeting-workspace.mjs";

test("buildDefaultCallBrief extracts objective, context, contacts, and trailing Trello URL", () => {
  const brief = buildDefaultCallBrief({
    title: "Call Ryan Lien at PCI at 480-753-6033",
    cardDesc: [
      "**Last real touch:** Never emailed | **Waiting on:** Chi",
      "",
      "Interior contractor for framing, drywall, insulation and firestopping.",
      "",
      "**Contacts**",
      "",
      "**Ryan Lien**",
      "General Manager | PCI Phoenix Commercial",
      "Branch main line: 480-753-6033",
      "",
      "## Documents",
      "",
      "[Company folder](https://example.com/folder)",
    ].join("\n"),
    cardUrl: "https://trello.com/c/A3cYfKoT",
  });

  assert.match(brief, /^Objective: Call Ryan Lien at PCI at 480-753-6033/);
  assert.match(brief, /Context:\nLast real touch: Never emailed/);
  assert.match(brief, /Interior contractor for framing, drywall, insulation and firestopping\./);
  assert.match(brief, /Contacts:\nRyan Lien\nGeneral Manager \| PCI Phoenix Commercial/);
  assert.doesNotMatch(brief, /Documents/);
  assert.ok(brief.endsWith("\n\nhttps://trello.com/c/A3cYfKoT"));
});

test("buildDefaultCallBrief omits generic batch-card contacts note", () => {
  const brief = buildDefaultCallBrief({
    title: "Call Industrial Automation Services at 480-413-0899",
    cardDesc: [
      "Second touch for suppliers.",
      "",
      "Source: Supplier Contacts sheet of BOM and Supplier List.xlsx",
      "",
      "**Contacts**",
      "",
      "Each supplier's email address and phone number is on its checklist item and in the Supplier Contacts sheet.",
    ].join("\n"),
    cardUrl: "https://trello.com/c/12z0q0FL",
  });

  assert.match(brief, /Objective: Call Industrial Automation Services/);
  assert.doesNotMatch(brief, /Contacts:/);
  assert.doesNotMatch(brief, /Source:/);
  assert.ok(brief.endsWith("\n\nhttps://trello.com/c/12z0q0FL"));
});

test("isSkippableMeeting filters solo blocks and social parties but keeps Lunch & Learn", () => {
  const owner = "chi.ejimofor.00018@cicahuntek.us";
  assert.equal(
    isSkippableMeeting({ title: "Lunch", invitees: [], organizer: { email: owner } }),
    true
  );
  assert.equal(
    isSkippableMeeting({
      title: "Company Holiday Lunch ",
      invitees: [{ email: "lisa@cicahuntek.us" }],
    }),
    true
  );
  assert.equal(
    isSkippableMeeting({
      title: "Sparkle & Shine jerr",
      invitees: [{ email: "watson@cicahuntek.us" }],
    }),
    true
  );
  assert.equal(
    isSkippableMeeting({
      title: "Pozzetta/Flowell Lunch & Learn [In-person]",
      invitees: [{ email: "ben.pugliese@pozzetta.com" }],
    }),
    false
  );
  assert.equal(
    isSkippableMeeting({
      title: "DAJA <> CicaHuntek Intro - Stainless Piping",
      invitees: [{ email: "david_pan@yhmco.com.tw" }],
    }),
    false
  );
});

test("cleanEventNotes strips Teams footer, Chi signature, and Google Calendar invite wrapper", () => {
  const teamsNotes = [
    "All,",
    "This will be a 30-minute intro call between Moxa Americas and CicaHuntek.",
    "Let me know if this time doesn't work for anyone.",
    "Best,",
    "--",
    "Chi Ejimofor",
    "________________________________________________________________________________",
    "Microsoft Teams meeting",
    "Join: https://teams.microsoft.com/meet/123",
  ].join("\n");
  assert.equal(
    cleanEventNotes(teamsNotes),
    "This will be a 30-minute intro call between Moxa Americas and CicaHuntek."
  );

  const googleInvite = [
    "Introduction to ERGIL's Pressure Vessels",
    "Join with Google Meet \u2013 You have been invited by Rizzah Robles to attend an event named Introduction to ERGIL's Pressure Vessels on Tuesday Dec 15, 2026.",
    "When",
    "Tuesday Dec 15, 2026",
    "Sent by",
    "Google Calendar",
  ].join("\n");
  assert.equal(cleanEventNotes(googleInvite), "");
});

test("loadMirrorCompanyIndex, matchMirrorCompany, and buildDefaultEventBrief work end-to-end", () => {
  const dir = mkdtempSync(join(tmpdir(), "meetily-mirror-"));
  try {
    const dbPath = join(dir, "mirror.sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE companies (
        slug TEXT PRIMARY KEY,
        canonical_name TEXT NOT NULL,
        aliases_json TEXT NOT NULL,
        domains_json TEXT NOT NULL,
        state_json TEXT NOT NULL
      );
    `);
    const sampleState = {
      slug: "moxa-americas",
      canonical_name: "Moxa Americas",
      bom_rows: [
        {
          role: "Manufacturer",
          status: "In Discussion",
          pricing_status: "Not Requested",
          nda_status: "NDA Not Sent",
          note: "2nd source industrial Ethernet switches & serial servers.",
        },
      ],
      trello_cards: [
        {
          is_completed_list: false,
          url: "https://trello.com/c/Moxa1234",
          open_items: [{ name: "Hold intro call on EDS-508A-MM-SC" }],
        },
      ],
      emails: [
        {
          is_automated: false,
          date_iso: "2026-12-10T10:00:00-07:00",
          direction: "outbound",
          subject: "Moxa <> CicaHuntek Intro",
        },
      ],
    };
    db.prepare(
      "INSERT INTO companies (slug, canonical_name, aliases_json, domains_json, state_json) VALUES (?, ?, ?, ?, ?)"
    ).run(
      "moxa-americas",
      "Moxa Americas",
      JSON.stringify(["Moxa"]),
      JSON.stringify(["moxa.com"]),
      JSON.stringify(sampleState)
    );
    db.close();

    const index = loadMirrorCompanyIndex(dbPath);
    const matched = matchMirrorCompany(index, {
      title: "Moxa <> CicaHuntek - 2nd Source Supply Options",
      invitees: [{ name: "Dan DeGuzman", email: "Daniel.DeGuzman@moxa.com" }],
    });
    assert.equal(matched?.canonical_name, "Moxa Americas");

    const brief = buildDefaultEventBrief({
      title: "Moxa <> CicaHuntek - 2nd Source Supply Options",
      notes: "All,\nDiscuss 2nd source options.\nBest,\n--\nChi Ejimofor",
      location: "Microsoft Teams Meeting",
      online: true,
      invitees: [
        { name: "Dan DeGuzman", email: "Daniel.DeGuzman@moxa.com" },
        { name: "Kiefer Koehle (Cicahuntek)", email: "kiefer.koehle.00011@cicahuntek.us" },
      ],
      companyState: matched,
    });
    assert.doesNotMatch(brief, /\u2014/);
    assert.match(brief, /^What they do:\nMoxa Americas \(Manufacturer\)\./);
    assert.match(brief, /Who is on the call:\n- Dan DeGuzman \(Daniel\.DeGuzman@moxa\.com\)\n- Internal: Kiefer Koehle/);
    assert.match(brief, /Context:\nDiscuss 2nd source options\./);
    assert.match(brief, /- Open: Hold intro call on EDS-508A-MM-SC/);
    assert.match(brief, /Basics to cover:/);
    assert.match(brief, /Prior touch:\n- 2026-12-10 \(out\): Moxa <> CicaHuntek Intro/);
    assert.ok(brief.endsWith("\n\nhttps://trello.com/c/Moxa1234"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
