import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  extractVcalOccurrence,
  isSkippableMeeting,
  loadMirrorCompanyIndex,
  loadSentMeetingForwards,
  matchMirrorCompany,
  persistSeededEventHashes,
  receiveAgenda,
  stripCompanySuffix,
  syncVoiceprintGallery,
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

    // Distinct verified emails with the same display name MUST BOTH be preserved!
    const sameNameDistinctEmailsEvent = {
      ...agruEvent,
      invitees: [
        ...agruEvent.invitees,
        { name: "Watson Tseng", email: "watson.alt@example.com" },
      ],
    };
    const preservedBoth = augmentEventInvitees(sameNameDistinctEmailsEvent, forwards);
    assert.deepEqual(
      preservedBoth
        .filter((p) => p.name.toLowerCase() === "watson tseng")
        .map((p) => p.email),
      ["watson.alt@example.com", "watson.tseng@cicahuntek.us"]
    );

    // Email-less existing entry IS deduplicated/upgraded by display name when forward supplies email.
    const namelessExistingEvent = {
      ...agruEvent,
      invitees: [...agruEvent.invitees, { name: "Watson Tseng", email: "" }],
    };
    const upgradedNameless = augmentEventInvitees(namelessExistingEvent, forwards);
    assert.deepEqual(
      upgradedNameless
        .filter((p) => p.name.toLowerCase() === "watson tseng")
        .map((p) => p.email),
      ["watson.tseng@cicahuntek.us"]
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

    const applyRes = applyDefaultBriefs(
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
    assert.deepEqual(applyRes.seededKeys.sort(), ["event:brand-new", "event:forma"]);

    // Finding #7: Even when knownEventSeedHashes is null (no prior recorded seed),
    // a concurrently created manual v1 brief MUST survive INSERT OR IGNORE untouched!
    db.prepare("INSERT INTO meeting_briefs (item_key, notes, version) VALUES (?, ?, 1)").run(
      "event:concurrent-manual",
      "Concurrent manual v1 brief"
    );
    const concurrentRes = applyDefaultBriefs(db, {
      "event:concurrent-manual": "Deterministic seed must not overwrite manual v1",
      "event:fresh-null-hashes": "Inserted via INSERT OR IGNORE",
    });
    const concurrentRow = db
      .prepare("SELECT notes, version FROM meeting_briefs WHERE item_key = ?")
      .get("event:concurrent-manual");
    assert.deepEqual(
      { notes: concurrentRow.notes, version: concurrentRow.version },
      { notes: "Concurrent manual v1 brief", version: 1 }
    );
    const freshRow = db
      .prepare("SELECT notes, version FROM meeting_briefs WHERE item_key = ?")
      .get("event:fresh-null-hashes");
    assert.deepEqual(
      { notes: freshRow.notes, version: freshRow.version },
      { notes: "Inserted via INSERT OR IGNORE", version: 1 }
    );
    assert.deepEqual(concurrentRes.seededKeys, ["event:fresh-null-hashes"]);

    // Finding #7: Deleted previously-seeded row falls back to INSERT OR IGNORE cleanly.
    db.prepare("DELETE FROM meeting_briefs WHERE item_key = ?").run("event:forma");
    const reinserted = applyDefaultBriefs(
      db,
      { "event:forma": "Re-seeded after deletion" },
      { knownEventSeedHashes: { "event:forma": [sha(oldSeed), sha(newSeed)] } }
    );
    assert.deepEqual(reinserted.seededKeys, ["event:forma"]);
    const reinsertedRow = db
      .prepare("SELECT notes, version FROM meeting_briefs WHERE item_key = ?")
      .get("event:forma");
    assert.deepEqual(
      { notes: reinsertedRow.notes, version: reinsertedRow.version },
      { notes: "Re-seeded after deletion", version: 1 }
    );
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("extractVcalOccurrence and recurring forward matching attach to Week 1 only", () => {
  const estVcal = [
    "BEGIN:VCALENDAR",
    "BEGIN:VTIMEZONE",
    "TZID:Eastern Standard Time",
    "BEGIN:STANDARD",
    "DTSTART:16010101T020000",
    "TZOFFSETFROM:-0400",
    "TZOFFSETTO:-0500",
    "END:STANDARD",
    "END:VTIMEZONE",
    "BEGIN:VEVENT",
    "DTSTART;TZID=Eastern Standard Time:20261216T110000",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
  assert.deepEqual(extractVcalOccurrence(estVcal), {
    occurrenceTs: Date.parse("2026-12-16T16:00:00Z") / 1000,
    occurrenceDate: null,
  });

  const recVcal =
    "BEGIN:VCALENDAR\nBEGIN:VEVENT\nRECURRENCE-ID;TZID=US Mountain Standard Time:20261216T090000\nEND:VEVENT\nEND:VCALENDAR";
  assert.deepEqual(extractVcalOccurrence(recVcal), {
    occurrenceTs: Date.parse("2026-12-16T16:00:00Z") / 1000,
    occurrenceDate: null,
  });

  const dateVcal =
    "BEGIN:VCALENDAR\nBEGIN:VEVENT\nDTSTART;VALUE=DATE:20261216\nEND:VEVENT\nEND:VCALENDAR";
  assert.deepEqual(extractVcalOccurrence(dateVcal), {
    occurrenceTs: null,
    occurrenceDate: "2026-12-16",
  });

  const seriesUid = "weekly-series-001";
  const week1 = {
    id: "wk1",
    title: "Weekly Supply Chain Sync",
    start: "2026-12-16T16:00:00+00:00",
    end: "2026-12-16T16:30:00+00:00",
    iCalUId: seriesUid,
    organizer: { name: "Chi Ejimofor", email: "chi.ejimofor.00018@cicahuntek.us" },
    invitees: [{ name: "John Smith", email: "john.smith@acme.com" }],
  };
  const week2 = {
    ...week1,
    id: "wk2",
    start: "2026-12-23T16:00:00+00:00",
    end: "2026-12-23T16:30:00+00:00",
  };
  const peerEvents = [week1, week2];

  const forwards = [
    {
      docId: "fwd-dtstart",
      subject: "FW: Weekly Supply Chain Sync",
      normalizedSubject: "weekly supply chain sync",
      mailTs: Date.parse("2026-12-15T20:00:00Z") / 1000,
      uids: [seriesUid],
      occurrenceTs: Date.parse("2026-12-16T16:00:00Z") / 1000,
      occurrenceDate: null,
      recipients: [{ name: "John Smith", email: "john.smith@other.com" }],
    },
    {
      docId: "fwd-no-dtstart",
      subject: "FW: Weekly Supply Chain Sync",
      normalizedSubject: "weekly supply chain sync",
      mailTs: Date.parse("2026-12-15T21:00:00Z") / 1000,
      uids: [seriesUid],
      occurrenceTs: null,
      occurrenceDate: null,
      recipients: [{ name: "Nearest Only", email: "nearest@vendor.com" }],
    },
    {
      docId: "fwd-value-date",
      subject: "FW: Weekly Supply Chain Sync",
      normalizedSubject: "weekly supply chain sync",
      mailTs: Date.parse("2026-12-15T22:00:00Z") / 1000,
      uids: [seriesUid],
      occurrenceTs: null,
      occurrenceDate: "2026-12-16",
      recipients: [{ name: "Date Guest", email: "date.guest@vendor.com" }],
    },
  ];

  const wk1Invitees = augmentEventInvitees(week1, forwards, { peerEvents });
  const wk2Invitees = augmentEventInvitees(week2, forwards, { peerEvents });

  // Week 1 gets all three forwards AND preserves both "John Smith" distinct emails.
  assert.deepEqual(
    wk1Invitees.map((p) => p.email),
    [
      "john.smith@acme.com",
      "john.smith@other.com",
      "nearest@vendor.com",
      "date.guest@vendor.com",
    ]
  );
  // Week 2 gets NONE of Week 1's forwards!
  assert.deepEqual(
    wk2Invitees.map((p) => p.email),
    ["john.smith@acme.com"]
  );
});

test("persistSeededEventHashes fails closed on SSH/SQLite error and preserves previous hashes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "meetily-seeded-"));
  try {
    const seededFile = join(dir, "meetily-seeded-events.json");
    const prevSeeded = {
      "event:existing": {
        hashes: ["prior-hash-1"],
        updated_at: "2026-12-15T12:00:00.000Z",
      },
    };
    writeFileSync(seededFile, JSON.stringify(prevSeeded, null, 2) + "\n", "utf8");

    // 1) Non-zero SSH / SQLite seeding failure MUST throw and leave meetily-seeded-events.json untouched!
    await assert.rejects(
      () =>
        persistSeededEventHashes({
          seededFile,
          prevSeeded,
          seededEventHashes: { "event:new": "new-hash-999" },
          deliveryResult: { status: 1, stdout: "", stderr: "SQLITE_BUSY" },
          nowMs: Date.parse("2026-12-16T12:00:00Z"),
        }),
      /CICA agenda delivery failed/
    );
    assert.deepEqual(JSON.parse(readFileSync(seededFile, "utf8")), prevSeeded);

    // 2) Remote report with briefs_seeded=false MUST preserve previous hashes without corrupting cache!
    const unconfirmed = await persistSeededEventHashes({
      seededFile,
      prevSeeded,
      seededEventHashes: { "event:new": "new-hash-999" },
      deliveryResult: {
        status: 0,
        stdout: JSON.stringify({
          agenda_written: true,
          briefs_seeded: false,
          reason: "db_missing",
          seeded_keys: [],
        }),
      },
      nowMs: Date.parse("2026-12-16T12:00:00Z"),
    });
    assert.equal(unconfirmed.persisted, false);
    assert.deepEqual(JSON.parse(readFileSync(seededFile, "utf8")), prevSeeded);

    // 3) Confirmed seeding persists ONLY keys in seeded_keys (not skipped custom v1 events).
    const ok = await persistSeededEventHashes({
      seededFile,
      prevSeeded,
      seededEventHashes: {
        "event:new": "new-hash-999",
        "event:custom-skipped": "unused-hash-000",
      },
      deliveryResult: {
        status: 0,
        stdout: JSON.stringify({
          agenda_written: true,
          briefs_seeded: true,
          seeded_keys: ["event:new"],
        }),
      },
      nowMs: Date.parse("2026-12-16T12:00:00Z"),
    });
    assert.equal(ok.persisted, true);
    const saved = JSON.parse(readFileSync(seededFile, "utf8"));
    assert.deepEqual(saved["event:existing"].hashes, ["prior-hash-1"]);
    assert.deepEqual(saved["event:new"].hashes, ["new-hash-999"]);
    assert.equal(saved["event:custom-skipped"], undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("syncVoiceprintGallery disables legacy SSH gallery_sync by default and honors explicit opt-in", async () => {
  const dir = mkdtempSync(join(tmpdir(), "meetily-vp-"));
  const savedLegacyEnv1 = process.env.MEETILY_LEGACY_SSH_VOICEPRINTS;
  const savedLegacyEnv2 = process.env.VOICEPRINTS_LEGACY_SSH;
  delete process.env.MEETILY_LEGACY_SSH_VOICEPRINTS;
  delete process.env.VOICEPRINTS_LEGACY_SSH;
  try {
    const stateFile = join(dir, "meetily-vp-sync.json");
    const envPath = join(dir, "service.env");
    const cloudCursorFile = join(dir, "cloud-voiceprints-cursor.json");
    writeFileSync(envPath, "VOICEPRINTS_API_KEY=local-key\n", "utf8");
    writeFileSync(cloudCursorFile, JSON.stringify({ cursor: "2026-12-16T17:00:00Z" }), "utf8");

    const spawnCalls = [];
    const fakeSpawn = (cmd, args) => {
      spawnCalls.push({ cmd, args });
      if (cmd === "ssh" && args.includes("cica")) {
        // First call is probe, second call is push of synced-voiceprints.json
        if (spawnCalls.filter((c) => c.cmd === "ssh").length === 1) {
          return {
            status: 0,
            stdout: JSON.stringify({
              table_exists: true,
              count: 5,
              max_updated_at: "2026-12-16T17:00:00Z",
              synced_exists: true,
            }),
          };
        }
        return { status: 0, stdout: "" };
      }
      return { status: 0, stdout: JSON.stringify({ cica_sync: { ok: true } }) };
    };
    const fakeFetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        model: "wespeaker-samresnet100-vb2",
        updated_at: "2026-12-16T17:00:00Z",
        speaker_count: 2,
        sample_count: 5,
        samples: [],
      }),
    });

    // Default routine run: NEVER calls gallery_sync.py sync-meetily and preserves cloud cursor!
    const defaultRes = await syncVoiceprintGallery("cica", {
      force: true,
      spawnFn: fakeSpawn,
      fetchFn: fakeFetch,
      stateFile,
      envPath,
      cloudCursorFile,
    });
    assert.equal(defaultRes.legacy_ssh, false);
    assert.equal(defaultRes.meetily_to_gmk.status, "disabled_cloud_authoritative");
    assert.equal(
      spawnCalls.some((c) => c.args.some((a) => String(a).includes("gallery_sync.py"))),
      false
    );
    assert.equal(existsSync(cloudCursorFile), true);

    // Explicit legacySsh=true opt-in runs gallery_sync.py and clears cloud cursor for full reconcile!
    spawnCalls.length = 0;
    const legacyRes = await syncVoiceprintGallery("cica", {
      force: true,
      legacySsh: true,
      spawnFn: fakeSpawn,
      fetchFn: fakeFetch,
      stateFile,
      envPath,
      cloudCursorFile,
    });
    assert.equal(legacyRes.legacy_ssh, true);
    assert.equal(legacyRes.meetily_to_gmk.status, "synced");
    assert.equal(
      spawnCalls.some((c) => c.args.some((a) => String(a).includes("gallery_sync.py"))),
      true
    );
    assert.equal(existsSync(cloudCursorFile), false);
  } finally {
    if (savedLegacyEnv1 !== undefined) process.env.MEETILY_LEGACY_SSH_VOICEPRINTS = savedLegacyEnv1;
    if (savedLegacyEnv2 !== undefined) process.env.VOICEPRINTS_LEGACY_SSH = savedLegacyEnv2;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("receiveAgenda executes atomic CAS in Node child and fails non-zero on SQLite error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "meetily-recv-"));
  try {
    const appData = join(dir, "appdata");
    const meetilyDir = join(appData, "studio.peacockery.meetily");
    mkdirSync(meetilyDir, { recursive: true });
    writeFileSync(
      join(meetilyDir, "outlook-calendar.json"),
      JSON.stringify({ calendar: "cal-123", disabled: false }),
      "utf8"
    );
    const dbPath = join(meetilyDir, "peacockery-meetily.sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE meeting_briefs (
        item_key TEXT PRIMARY KEY,
        notes TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1
      );
    `);
    const oldSeed = "Old deterministic seed";
    const newSeed = "Updated deterministic seed";
    const sha = (s) => createHash("sha256").update(s, "utf8").digest("hex");
    db.prepare("INSERT INTO meeting_briefs (item_key, notes, version) VALUES (?, ?, 1)").run(
      "event:manual",
      "Manual v1 brief created concurrently"
    );
    db.prepare("INSERT INTO meeting_briefs (item_key, notes, version) VALUES (?, ?, 1)").run(
      "event:seeded",
      oldSeed
    );
    db.close();

    const packet = { calendar: "cal-123", snapshot: { events: [], calls: [] } };
    const defaultBriefs = {
      "event:manual": "Must not overwrite manual v1",
      "event:seeded": newSeed,
      "event:new": "Fresh seed",
    };
    const knownHashes = { "event:seeded": [sha(oldSeed)] };

    const run = spawnSync(process.execPath, ["--no-warnings", "-"], {
      env: { ...process.env, APPDATA: appData },
      input: `(${receiveAgenda.toString()})(${JSON.stringify(packet)},false,${JSON.stringify(defaultBriefs)},${JSON.stringify(knownHashes)});`,
      encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stderr);

    const seededFile = join(dir, "meetily-seeded-events.json");
    const persistRes = await persistSeededEventHashes({
      seededFile,
      prevSeeded: {},
      seededEventHashes: {
        "event:manual": sha(defaultBriefs["event:manual"]),
        "event:seeded": sha(newSeed),
        "event:new": sha(defaultBriefs["event:new"]),
      },
      deliveryResult: run,
    });
    assert.equal(persistRes.persisted, true);
    assert.deepEqual(persistRes.keys.sort(), ["event:new", "event:seeded"]);

    const checkDb = new DatabaseSync(dbPath, { readOnly: true });
    assert.equal(
      checkDb.prepare("SELECT notes FROM meeting_briefs WHERE item_key = ?").get("event:manual").notes,
      "Manual v1 brief created concurrently"
    );
    assert.equal(
      checkDb.prepare("SELECT notes FROM meeting_briefs WHERE item_key = ?").get("event:seeded").notes,
      newSeed
    );
    assert.equal(
      checkDb.prepare("SELECT notes FROM meeting_briefs WHERE item_key = ?").get("event:new").notes,
      "Fresh seed"
    );
    checkDb.close();

    // Corrupt SQLite DB -> receiveAgenda MUST fail non-zero and persistSeededEventHashes MUST NOT overwrite cache!
    const beforeCache = readFileSync(seededFile, "utf8");
    writeFileSync(dbPath, "not a valid sqlite file", "utf8");
    const failRun = spawnSync(process.execPath, ["--no-warnings", "-"], {
      env: { ...process.env, APPDATA: appData },
      input: `(${receiveAgenda.toString()})(${JSON.stringify(packet)},false,${JSON.stringify({ "event:broken": "seed" })},{});`,
      encoding: "utf8",
    });
    assert.notEqual(failRun.status, 0);
    await assert.rejects(
      () =>
        persistSeededEventHashes({
          seededFile,
          prevSeeded: JSON.parse(beforeCache),
          seededEventHashes: { "event:broken": sha("seed") },
          deliveryResult: failRun,
        }),
      /CICA agenda delivery failed/
    );
    assert.equal(readFileSync(seededFile, "utf8"), beforeCache);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("syncVoiceprintGallery fails closed when legacy SSH cursor unlink fails with non-ENOENT", async () => {
  const dir = mkdtempSync(join(tmpdir(), "meetily-vp-cursor-fail-"));
  try {
    const stateFile = join(dir, "meetily-vp-sync.json");
    const envPath = join(dir, "service.env");
    const cloudCursorFile = join(dir, "cloud-voiceprints-cursor.json");
    writeFileSync(envPath, "VOICEPRINTS_API_KEY=local-key\n", "utf8");
    writeFileSync(cloudCursorFile, JSON.stringify({ cursor: "2026-12-16T17:00:00Z" }), "utf8");

    const fakeSpawn = (cmd, args) => {
      if (cmd === "ssh" && args.includes("cica")) {
        return {
          status: 0,
          stdout: JSON.stringify({
            table_exists: true,
            count: 5,
            max_updated_at: "2026-12-16T17:00:00Z",
            synced_exists: true,
          }),
        };
      }
      return { status: 0, stdout: JSON.stringify({ cica_sync: { ok: true } }) };
    };
    const fakeFetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        model: "wespeaker-samresnet100-vb2",
        updated_at: "2026-12-16T17:00:00Z",
        speaker_count: 2,
        sample_count: 5,
        samples: [],
      }),
    });

    // Inject EACCES unlink failure -> MUST reject and NOT mark stateFile synced!
    const failingUnlink = async () => {
      const err = new Error("permission denied");
      err.code = "EACCES";
      throw err;
    };
    await assert.rejects(
      () =>
        syncVoiceprintGallery("cica", {
          force: true,
          legacySsh: true,
          spawnFn: fakeSpawn,
          fetchFn: fakeFetch,
          stateFile,
          envPath,
          cloudCursorFile,
          unlinkFn: failingUnlink,
        }),
      /Failed to clear cloud voiceprints cursor/
    );
    assert.equal(existsSync(stateFile), false);
    assert.equal(existsSync(cloudCursorFile), true);

    // Real filesystem non-ENOENT error (cursor path is a directory) ALSO rejects!
    const cursorDir = join(dir, "cursor-is-dir");
    mkdirSync(cursorDir);
    await assert.rejects(
      () =>
        syncVoiceprintGallery("cica", {
          force: true,
          legacySsh: true,
          spawnFn: fakeSpawn,
          fetchFn: fakeFetch,
          stateFile,
          envPath,
          cloudCursorFile: cursorDir,
        }),
      /Failed to clear cloud voiceprints cursor/
    );
    assert.equal(existsSync(stateFile), false);

    // Missing cursor file (ENOENT) succeeds cleanly!
    const missingCursor = join(dir, "does-not-exist-cursor.json");
    const okRes = await syncVoiceprintGallery("cica", {
      force: true,
      legacySsh: true,
      spawnFn: fakeSpawn,
      fetchFn: fakeFetch,
      stateFile,
      envPath,
      cloudCursorFile: missingCursor,
    });
    assert.equal(okRes.meetily_to_gmk.status, "synced");
    assert.equal(existsSync(stateFile), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("augmentEventInvitees binds one dated forward to at most one closest meeting when two same-UID meetings are 6h apart", () => {
  const sharedUid = "same-day-uid-6h";
  const morning = {
    id: "evt-morning",
    title: "Supplier Review",
    start: "2026-12-16T15:00:00+00:00",
    end: "2026-12-16T15:30:00+00:00",
    iCalUId: sharedUid,
    organizer: { name: "Chi Ejimofor", email: "chi.ejimofor.00018@cicahuntek.us" },
    invitees: [{ name: "Base Contact", email: "base@vendor.com" }],
  };
  const afternoon = {
    ...morning,
    id: "evt-afternoon",
    start: "2026-12-16T21:00:00+00:00",
    end: "2026-12-16T21:30:00+00:00",
  };
  const peerEvents = [morning, afternoon];

  const forwards = [
    {
      docId: "fwd-afternoon",
      subject: "FW: Supplier Review",
      normalizedSubject: "supplier review",
      mailTs: Date.parse("2026-12-15T20:00:00Z") / 1000,
      uids: [sharedUid],
      occurrenceTs: Date.parse("2026-12-16T21:00:00Z") / 1000,
      occurrenceDate: null,
      recipients: [{ name: "Afternoon Guest", email: "afternoon@vendor.com" }],
    },
    {
      docId: "fwd-morning",
      subject: "FW: Supplier Review",
      normalizedSubject: "supplier review",
      mailTs: Date.parse("2026-12-15T20:05:00Z") / 1000,
      uids: [sharedUid],
      occurrenceTs: Date.parse("2026-12-16T15:00:00Z") / 1000,
      occurrenceDate: null,
      recipients: [{ name: "Morning Guest", email: "morning@vendor.com" }],
    },
    {
      docId: "fwd-midpoint",
      subject: "FW: Supplier Review",
      normalizedSubject: "supplier review",
      mailTs: Date.parse("2026-12-15T20:10:00Z") / 1000,
      uids: [sharedUid],
      occurrenceTs: Date.parse("2026-12-16T18:00:00Z") / 1000,
      occurrenceDate: null,
      recipients: [{ name: "Midpoint Guest", email: "midpoint@vendor.com" }],
    },
    {
      docId: "fwd-date-only",
      subject: "FW: Supplier Review",
      normalizedSubject: "supplier review",
      mailTs: Date.parse("2026-12-15T20:15:00Z") / 1000,
      uids: [sharedUid],
      occurrenceTs: null,
      occurrenceDate: "2026-12-16",
      recipients: [{ name: "DateOnly Guest", email: "dateonly@vendor.com" }],
    },
  ];

  const morningEmails = augmentEventInvitees(morning, forwards, { peerEvents }).map((p) => p.email);
  const afternoonEmails = augmentEventInvitees(afternoon, forwards, { peerEvents }).map((p) => p.email);

  assert.deepEqual(morningEmails, [
    "base@vendor.com",
    "morning@vendor.com",
    "midpoint@vendor.com",
    "dateonly@vendor.com",
  ]);
  assert.deepEqual(afternoonEmails, [
    "base@vendor.com",
    "afternoon@vendor.com",
  ]);
});
