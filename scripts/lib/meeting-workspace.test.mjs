import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  CICA_ARCHIVE_SCOPE,
  applyDefaultBriefs,
  augmentEventInvitees,
  buildDefaultCallBrief,
  buildDefaultEventBrief,
  cleanEventNotes,
  isSkippableMeeting,
  loadMirrorCompanyIndex,
  loadSentMeetingForwards,
  matchMirrorCompany,
  stripCompanySuffix,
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

test("stripCompanySuffix strips ASCII, fullwidth, and mixed Cicahuntek parentheses", () => {
  assert.equal(stripCompanySuffix("Watson Tseng (Cicahuntek)"), "Watson Tseng");
  assert.equal(stripCompanySuffix("Watson Tseng （Cicahuntek）"), "Watson Tseng");
  assert.equal(stripCompanySuffix("Watson Tseng (Cicahuntek）"), "Watson Tseng");
  assert.equal(stripCompanySuffix("Howard Hsu （Cicahuntek)"), "Howard Hsu");
  assert.equal(stripCompanySuffix("Luna Chen (Cicahuntnek)"), "Luna Chen");

  const brief = buildDefaultEventBrief({
    title: "Meet Autodesk Forma: What It Means for Construction",
    invitees: [
      { name: "Watson Tseng (Cicahuntek）", email: "watson.tseng@cicahuntek.us" },
      { name: "Howard Hsu （Cicahuntek）", email: "howard.hsu.00005@cicahuntek.us" },
      { name: "Jerry Liu (Cicahuntek)", email: "jerry.liu.00019@cicahuntek.us" },
    ],
  });
  assert.match(brief, /- Internal: Watson Tseng, Howard Hsu, Jerry Liu/);
  assert.doesNotMatch(brief, /Cicahuntek/i);
  assert.doesNotMatch(brief, /[（(）)]/);
});

test("loadSentMeetingForwards and augmentEventInvitees augment FW invites safely", () => {
  const dir = mkdtempSync(join(tmpdir(), "meetily-archive-"));
  try {
    const dbPath = join(dir, "index.sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE documents (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        scope TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        metadata TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE meeting_uids (
        document TEXT NOT NULL,
        uid TEXT NOT NULL,
        PRIMARY KEY(document, uid)
      );
      CREATE TABLE participants (
        document TEXT NOT NULL,
        email TEXT NOT NULL,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        PRIMARY KEY(document, email, role)
      );
    `);

    const insertDoc = db.prepare(
      "INSERT INTO documents (id, kind, scope, title, body, metadata, active) VALUES (?, 'email', ?, ?, ?, ?, 1)"
    );
    const insertUid = db.prepare("INSERT INTO meeting_uids (document, uid) VALUES (?, ?)");
    const insertPart = db.prepare(
      "INSERT INTO participants (document, email, name, role) VALUES (?, ?, ?, ?)"
    );

    const agruUid = "040000008200E00074C5B7101A82E00800000000F03B7880BE88DD0100000000000000001000000036A87D83D07A3142A472493D4EE0429C";
    const tsForward = Date.parse("2026-12-15T23:42:00Z") / 1000;

    // 1) Forwarded AGRU invite to Watson (with fullwidth close paren)
    insertDoc.run(
      "doc-agru-1",
      CICA_ARCHIVE_SCOPE,
      "FW: AGRU Introduction to Cica-Huntek",
      "BEGIN:VCALENDAR\nUID:" + agruUid,
      JSON.stringify({
        mailbox: "Sent Items",
        draft: 0,
        date_received: tsForward,
        subject: "FW: AGRU Introduction to Cica-Huntek",
        sender: "DBirx@AgruAmerica.com",
        recipients: '"Watson Tseng (Cicahuntek）" <watson.tseng@cicahuntek.us>, , ',
      })
    );
    insertUid.run("doc-agru-1", agruUid);
    insertPart.run("doc-agru-1", "dbirx@agruamerica.com", "Daniel Birx", "From");
    insertPart.run("doc-agru-1", "watson.tseng@cicahuntek.us", "Watson Tseng (Cicahuntek）", "To");

    // 2) Forwarded AGRU invite to Kiefer + duplicate Watson + owner Chi
    insertDoc.run(
      "doc-agru-2",
      CICA_ARCHIVE_SCOPE,
      "FW: AGRU Introduction to Cica-Huntek",
      "BEGIN:VCALENDAR\nUID:" + agruUid,
      JSON.stringify({
        mailbox: "Sent Items",
        draft: 0,
        date_received: tsForward + 60,
        subject: "FW: AGRU Introduction to Cica-Huntek",
        sender: "DBirx@AgruAmerica.com",
        recipients: '"Kiefer Koehle (Cicahuntek)" <kiefer.koehle.00011@cicahuntek.us>',
      })
    );
    insertUid.run("doc-agru-2", agruUid);
    insertPart.run("doc-agru-2", "kiefer.koehle.00011@cicahuntek.us", "Kiefer Koehle (Cicahuntek)", "To");
    insertPart.run("doc-agru-2", "watson.tseng@cicahuntek.us", "Watson Tseng", "Cc");
    insertPart.run("doc-agru-2", "chi.ejimofor.00018@cicahuntek.us", "Chi", "Cc");

    // 3) Plain non-calendar email forward with same subject -> MUST NOT match
    insertDoc.run(
      "doc-plain-fw",
      CICA_ARCHIVE_SCOPE,
      "Fw: AGRU Introduction to Cica-Huntek",
      "FYI forwarding an email thread about AGRU, not a calendar invite.",
      JSON.stringify({
        mailbox: "Sent Items",
        draft: 0,
        date_received: tsForward + 120,
        subject: "Fw: AGRU Introduction to Cica-Huntek",
        sender: "chi.ejimofor.00018@cicahuntek.us",
      })
    );
    insertPart.run("doc-plain-fw", "plain@cicahuntek.us", "Plain Email Person", "To");

    // 4) Forward outside 14-day window -> MUST NOT match
    insertDoc.run(
      "doc-old-fw",
      CICA_ARCHIVE_SCOPE,
      "FW: AGRU Introduction to Cica-Huntek",
      "BEGIN:VCALENDAR",
      JSON.stringify({
        mailbox: "Sent Items",
        draft: 0,
        date_received: Date.parse("2026-11-25T10:00:00Z") / 1000,
        subject: "FW: AGRU Introduction to Cica-Huntek",
      })
    );
    insertUid.run("doc-old-fw", agruUid);
    insertPart.run("doc-old-fw", "too.old@cicahuntek.us", "Too Old", "To");

    // 5) Google vCal-Uid wrapped forward (WinSupply style)
    const googleUid = "4mek44nf69renhcdnt1dug1h33@google.com";
    const wrappedExchangeUid =
      "040000008200E00074C5B7101A82E0080000000000000000000000000000000000000000320000007643616C2D55696401000000" +
      Buffer.from(googleUid, "utf8").toString("hex").toUpperCase() +
      "00";
    insertDoc.run(
      "doc-winsupply",
      CICA_ARCHIVE_SCOPE,
      "FW: West Phoenix WinSupply Site Visit",
      "BEGIN:VCALENDAR",
      JSON.stringify({
        mailbox: "Sent Items",
        draft: 0,
        date_received: Date.parse("2026-12-10T01:30:00Z") / 1000,
        subject: "FW: West Phoenix WinSupply Site Visit",
      })
    );
    insertUid.run("doc-winsupply", googleUid);
    insertPart.run("doc-winsupply", "kiefer.koehle.00011@cicahuntek.us", "Kiefer Koehle (Cicahuntek)", "To");

    // 6) Forward with DIFFERENT UID but same title -> MUST NOT cross-leak when both UIDs exist
    insertDoc.run(
      "doc-diff-uid",
      CICA_ARCHIVE_SCOPE,
      "FW: AGRU Introduction to Cica-Huntek",
      "BEGIN:VCALENDAR",
      JSON.stringify({
        mailbox: "Sent Items",
        draft: 0,
        date_received: tsForward + 180,
        subject: "FW: AGRU Introduction to Cica-Huntek",
      })
    );
    insertUid.run("doc-diff-uid", "different-event-uid-999");
    insertPart.run("doc-diff-uid", "wrong.event@cicahuntek.us", "Wrong Event", "To");

    db.close();

    const nowMs = Date.parse("2026-12-16T17:00:00Z");
    const forwards = loadSentMeetingForwards(dbPath, { nowMs, lookbackDays: 30 });
    assert.equal(forwards.length, 5);

    const agruEvent = {
      title: "AGRU Introduction to Cica-Huntek",
      start: "2026-12-16T16:00:00+00:00",
      end: "2026-12-16T16:30:00+00:00",
      iCalUId: agruUid,
      organizer: { name: "Daniel Birx", email: "DBirx@AgruAmerica.com" },
      invitees: [
        { name: "Daniel Birx", email: "DBirx@AgruAmerica.com" },
        { name: "Francisco Pizarro", email: "FPizarro@AgruAmerica.com" },
      ],
    };
    const augmentedAgru = augmentEventInvitees(agruEvent, forwards);
    assert.deepEqual(
      augmentedAgru.map((p) => p.email),
      [
        "DBirx@AgruAmerica.com",
        "FPizarro@AgruAmerica.com",
        "watson.tseng@cicahuntek.us",
        "kiefer.koehle.00011@cicahuntek.us",
      ]
    );
    assert.equal(augmentedAgru[2].name, "Watson Tseng");
    assert.equal(augmentedAgru[3].name, "Kiefer Koehle");

    // Existing attendee with same normalized name under another email is not duplicated
    const dedupeByNameEvent = {
      ...agruEvent,
      invitees: [
        ...agruEvent.invitees,
        { name: "Watson Tseng", email: "watson.alt@example.com" },
      ],
    };
    const deduped = augmentEventInvitees(dedupeByNameEvent, forwards);
    assert.equal(
      deduped.filter((p) => p.name.toLowerCase() === "watson tseng").length,
      1
    );

    // Unwrapped vCal-Uid matches Google Calendar UID even if title changed
    const winsupplyEvent = {
      title: "Renamed WinSupply Visit",
      start: "2026-12-16T21:00:00+00:00",
      end: "2026-12-16T22:00:00+00:00",
      iCalUId: wrappedExchangeUid,
      organizer: { name: "Cory Henke", email: "cjhenke@winsupply.com" },
      invitees: [{ name: "Cory Henke", email: "cjhenke@winsupply.com" }],
    };
    const augmentedWs = augmentEventInvitees(winsupplyEvent, forwards);
    assert.deepEqual(
      augmentedWs.map((p) => p.email),
      ["cjhenke@winsupply.com", "kiefer.koehle.00011@cicahuntek.us"]
    );

    // Fails open cleanly on missing or corrupted archive DB
    assert.deepEqual(loadSentMeetingForwards(join(dir, "missing.sqlite")), []);
    const badPath = join(dir, "corrupt.sqlite");
    writeFileSync(badPath, "not a sqlite file", "utf8");
    assert.deepEqual(loadSentMeetingForwards(badPath), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("applyDefaultBriefs refreshes v1 seeded events while preserving v2 and custom v1 briefs", () => {
  const dir = mkdtempSync(join(tmpdir(), "meetily-briefs-"));
  try {
    const db = new DatabaseSync(join(dir, "meetily.sqlite"));
    db.exec(`
      CREATE TABLE meeting_briefs (
        item_key TEXT PRIMARY KEY,
        notes TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1
      );
    `);

    const oldSeed = "Who is on the call:\n- Internal: Kiefer Koehle";
    const newSeed = "Who is on the call:\n- Internal: Kiefer Koehle, Watson Tseng, Jerry Liu";
    const customV1 = "Custom hand-written v1 event brief";
    const upgradedV2 = "Tailored v2 brief with manual Chi notes";
    const customTaskV1 = "Purpose: Reach branch manager directly";
    const sha = (s) => createHash("sha256").update(s, "utf8").digest("hex");

    db.prepare("INSERT INTO meeting_briefs (item_key, notes, version) VALUES (?, ?, ?)").run(
      "event:forma",
      oldSeed,
      1
    );
    db.prepare("INSERT INTO meeting_briefs (item_key, notes, version) VALUES (?, ?, ?)").run(
      "event:daja",
      customV1,
      1
    );
    db.prepare("INSERT INTO meeting_briefs (item_key, notes, version) VALUES (?, ?, ?)").run(
      "event:agru",
      upgradedV2,
      2
    );
    db.prepare("INSERT INTO meeting_briefs (item_key, notes, version) VALUES (?, ?, ?)").run(
      "task:call-1",
      customTaskV1,
      1
    );

    applyDefaultBriefs(
      db,
      {
        "event:forma": newSeed,
        "event:daja": "Should not overwrite custom v1",
        "event:agru": "Should not overwrite v2",
        "event:brand-new": "Brand new v1 seed",
        "task:call-1": "Objective: Should not overwrite task v1",
        "task:call-2": "Objective: New task v1 seed",
      },
      {
        knownEventSeedHashes: {
          "event:forma": [sha(oldSeed)],
        },
      }
    );

    const rows = Object.fromEntries(
      db
        .prepare("SELECT item_key, notes, version FROM meeting_briefs")
        .all()
        .map((r) => [r.item_key, { notes: r.notes, version: r.version }])
    );

    assert.deepEqual(rows["event:forma"], { notes: newSeed, version: 1 });
    assert.deepEqual(rows["event:daja"], { notes: customV1, version: 1 });
    assert.deepEqual(rows["event:agru"], { notes: upgradedV2, version: 2 });
    assert.deepEqual(rows["event:brand-new"], { notes: "Brand new v1 seed", version: 1 });
    assert.deepEqual(rows["task:call-1"], { notes: customTaskV1, version: 1 });
    assert.deepEqual(rows["task:call-2"], { notes: "Objective: New task v1 seed", version: 1 });
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
