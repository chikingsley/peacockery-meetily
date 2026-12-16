import { processCallChanges } from "./lib/call-changes.mjs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
// GMK operator command. Deliver only the selected CICA calendar to Simon's CICA PC.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  assignedCalls,
  augmentEventInvitees,
  buildDefaultEventBrief,
  isSkippableMeeting,
  loadMirrorCompanyIndex,
  loadSentMeetingForwards,
  matchMirrorCompany,
  recordingCommand,
  stageReviewedTranscripts,
  stripCompanySuffix,
  syncVoiceprintGallery,
} from "./lib/meeting-workspace.mjs";

if (
  ["--list-recordings", "--read-recording", "--edit-recording"].includes(
    process.argv[2]
  )
) {
  await recordingCommand(
    "cica",
    process.argv[2],
    process.argv[3],
    process.argv[4]
  );
  process.exit(0);
}
if (process.argv[2] === "--stage-transcripts") {
  await stageReviewedTranscripts("cica");
  process.exit(0);
}
if (process.argv[2] === "--sync-voiceprints") {
  const summary = await syncVoiceprintGallery("cica", { force: true });
  console.log(JSON.stringify(summary, null, 2));
  process.exit(0);
}

const root = join(homedir(), ".config/cica-portal");
const load = async (file) =>
  JSON.parse(await readFile(join(root, file), "utf8"));
const config = await load("calendar.json");
const calendar = config.calendars.find(
  (c) => c.slug === "chi" && c.owner === "chi.ejimofor.00018@cicahuntek.us"
);
if (!calendar?.outlook_calendar_id)
  throw Error("Missing verified CICA calendar");
const source = await load("calendar/chi.json");
const age = Date.now() - Date.parse(source.observed);
if (!source.complete || !(age >= 0 && age < 900000))
  throw Error("Calendar source needs refresh");
const day = (date) =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Phoenix",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
const since = day(Date.now() - 7 * 86_400_000);
const through = day(Date.now() + 7 * 86_400_000);
const person = (p) => ({
  name: stripCompanySuffix(p?.EmailAddress?.Name ?? ""),
  email: String(p?.EmailAddress?.Address ?? "").trim(),
});
const sentForwards = !process.argv[2] ? loadSentMeetingForwards() : [];
const events = source.events
  .filter(
    (e) =>
      !e.cancelled &&
      !e.all_day &&
      day(new Date(e.end)) >= since &&
      day(new Date(e.start)) <= through
  )
  .map((e) => {
    const organizer = e.raw.Organizer ? person(e.raw.Organizer) : null;
    const baseInvitees = (e.raw.Attendees ?? [])
      .filter((a) => a.Type !== "Resource")
      .map(person);
    const invitees = augmentEventInvitees(
      {
        title: e.title,
        start: e.start,
        end: e.end,
        iCalUId: e.raw?.iCalUId ?? "",
        provider_uid: e.provider_uid ?? "",
        uid: e.uid ?? "",
        organizer,
        invitees: baseInvitees,
      },
      sentForwards,
      { ownerEmail: calendar.owner }
    );
    return {
      id: e.provider_id,
      title: e.title,
      start: e.start,
      end: e.end,
      location: e.raw.Location?.DisplayName ?? "",
      online:
        Boolean(e.raw.OnlineMeetingUrl) ||
        /teams\.microsoft\.com\/|zoom\.us\/|meet\.google\.com\//i.test(
          e.raw.Body?.Content ?? ""
        ),
      organizer,
      invitees,
      _notes: e.notes ?? "",
    };
  });
const cacheDir = join(homedir(), ".cache/cica-portal");
const cacheFile = join(cacheDir, "meetily-calls-chi.json");
const stored = await readFile(cacheFile, "utf8")
  .then(JSON.parse)
  .catch(() => null);
const cached =
  stored?.calendar === calendar.outlook_calendar_id ? stored : null;
let calls = cached?.calls ?? null;
let callsStale = false;
if (!process.argv[2]) {
  try { await processCallChanges(calendar.outlook_calendar_id); }
  catch (error) { console.warn("Call changes pending:", error.message); }
}
if (!process.argv[2] || !cached || Date.now() - cached.observed > 300000) {
  try {
    calls = await assignedCalls("Chi Ejimofor");
    await mkdir(cacheDir, { recursive: true });
    const temporary = cacheFile + "." + process.pid;
    await writeFile(
      temporary,
      JSON.stringify({
        calendar: calendar.outlook_calendar_id,
        observed: Date.now(),
        calls,
      }),
      { mode: 0o600 }
    );
    await rename(temporary, cacheFile);
  } catch (error) {
    callsStale = true;
    console.warn(error.message);
  }
}
const defaultBriefs = {};
const seededEventHashes = {};
if (!process.argv[2]) {
  const mirrorIndex = loadMirrorCompanyIndex();
  const nowMs = Date.now();
  for (const ev of events) {
    const endMs = Date.parse(ev.end);
    if (Number.isFinite(endMs) && endMs < nowMs) continue;
    if (
      isSkippableMeeting({
        title: ev.title,
        invitees: ev.invitees,
        organizer: ev.organizer,
        ownerEmail: calendar.owner,
      })
    ) {
      continue;
    }
    const companyState = matchMirrorCompany(mirrorIndex, {
      title: ev.title,
      invitees: ev.invitees,
      organizer: ev.organizer,
    });
    const brief = buildDefaultEventBrief({
      title: ev.title,
      notes: ev._notes,
      location: ev.location,
      online: ev.online,
      organizer: ev.organizer,
      invitees: ev.invitees,
      companyState,
      ownerEmail: calendar.owner,
    });
    if (brief) {
      const itemKey = "event:" + ev.id;
      defaultBriefs[itemKey] = brief;
      seededEventHashes[itemKey] = createHash("sha256")
        .update(brief, "utf8")
        .digest("hex");
    }
  }
}
const cleanEvents = events.map(({ _notes, ...rest }) => rest);
const cleanCalls = (calls ?? []).map(({ _defaultBrief, ...rest }) => {
  if (!rest.completed && _defaultBrief) {
    defaultBriefs[`task:${rest.id}`] = _defaultBrief;
  }
  return rest;
});
const packet = {
  calendar: calendar.outlook_calendar_id,
  snapshot: {
    account: calendar.owner,
    observed: source.observed,
    events: cleanEvents,
    calls: cleanCalls,
    calls_stale: callsStale,
  },
};
// Run on the authenticated SSH user's PC. A disabled or different calendar gets no file.
if (process.argv[2] === "--list") {
  console.log(
    JSON.stringify(
      [
        ...events.map((e) => ({
          key: "event:" + e.id,
          title: e.title,
          start: e.start,
        })),
        ...(calls ?? [])
          .filter((c) => !c.completed)
          .map((c) => ({
            key: "task:" + c.id,
            title: c.title,
            due: c.due,
            source: c.source,
          })),
      ],
      null,
      2
    )
  );
  process.exit(0);
}
if (["--read-prep", "--save-prep"].includes(process.argv[2])) {
  const [, , action, key, version] = process.argv;
  if (
    ![
      ...events.map((e) => "event:" + e.id),
      ...(calls ?? []).map((t) => "task:" + t.id),
    ].includes(key)
  )
    throw Error("Select a key from --list");
  const save = action === "--save-prep";
  const notes = save
    ? await new Promise((resolve, reject) => {
        let text = "";
        process.stdin.setEncoding("utf8");
        process.stdin.on("data", (chunk) => (text += chunk));
        process.stdin.on("end", () => resolve(text));
        process.stdin.on("error", reject);
      })
    : "";
  if (
    save &&
    (!Number.isSafeInteger(Number(version)) ||
      Number(version) < 0 ||
      version === undefined ||
      Buffer.byteLength(notes) > 131072)
  )
    throw Error(
      "Supply the current note version and up to 128 KiB of notes on stdin"
    );
  const remote = `
const fs=require('fs'),path=require('path'),base=path.join(process.env.APPDATA,'studio.peacockery.meetily');
const selected=JSON.parse(fs.readFileSync(path.join(base,'outlook-calendar.json')));
if(selected.disabled || selected.calendar!==${JSON.stringify(calendar.outlook_calendar_id)})throw Error('Selected calendar changed');
const db=new(require('node:sqlite').DatabaseSync)(path.join(base,'peacockery-meetily.sqlite'));
const key=${JSON.stringify(key)},notes=${JSON.stringify(notes)},version=${Number(version) || 0};
if(${save}){const change=version===0?db.prepare("INSERT INTO meeting_briefs(item_key,notes,version) VALUES(?,?,1) ON CONFLICT DO NOTHING").run(key,notes):db.prepare("UPDATE meeting_briefs SET notes=?,version=version+1 WHERE item_key=? AND version=?").run(notes,key,version);if(change.changes!==1)throw Error('Prep changed: read it again');}
console.log(JSON.stringify(db.prepare("SELECT notes,version FROM meeting_briefs WHERE item_key=?").get(key)??{notes:"",version:0}));`;
  const result = spawnSync(
    "ssh",
    ["-o", "BatchMode=yes", "cica", "node --no-warnings -"],
    { input: remote, encoding: "utf8" }
  );
  if (result.status !== 0)
    throw Error("Prep operation failed or the saved version changed");
  console.log(result.stdout.trim());
  process.exit(0);
}
// The PC already uses Node for prep and transcript readback. Send the agenda over
// stdin as data and replace the file on the same volume after the account check.
function receiveAgenda(packet, keepCalls, defaultBriefs, knownEventSeedHashes) {
  const fs = require("node:fs");
  const path = require("node:path");
  const { createHash } = require("node:crypto");
  const base = path.join(process.env.APPDATA, "studio.peacockery.meetily");
  const file = path.join(base, "managed-agenda.json");
  const selected = JSON.parse(
    fs.readFileSync(path.join(base, "outlook-calendar.json"), "utf8")
  );
  if (selected.disabled || selected.calendar !== packet.calendar) {
    fs.rmSync(file, { force: true });
    return;
  }
  if (keepCalls && fs.existsSync(file)) {
    const previous = JSON.parse(fs.readFileSync(file, "utf8"));
    if (previous.calendar === packet.calendar)
      packet.snapshot.calls = previous.snapshot.calls ?? [];
  }
  const temporary = file + "." + process.pid + ".tmp";
  try {
    fs.writeFileSync(temporary, JSON.stringify(packet));
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  const entries = Object.entries(defaultBriefs ?? {}).filter(([, n]) => Boolean(n));
  const dbPath = path.join(base, "peacockery-meetily.sqlite");
  if (entries.length && fs.existsSync(dbPath)) {
    try {
      const db = new (require("node:sqlite").DatabaseSync)(dbPath);
      db.exec("PRAGMA busy_timeout=5000");
      const selectExisting = db.prepare(
        "SELECT version, notes FROM meeting_briefs WHERE item_key = ?"
      );
      const upsertEvent = db.prepare(
        "INSERT INTO meeting_briefs (item_key, notes, version) VALUES (?, ?, 1) " +
          "ON CONFLICT(item_key) DO UPDATE SET notes = excluded.notes " +
          "WHERE meeting_briefs.version = 1 AND meeting_briefs.notes != excluded.notes"
      );
      const insertTask = db.prepare(
        "INSERT OR IGNORE INTO meeting_briefs (item_key, notes, version) VALUES (?, ?, 1)"
      );
      for (const [key, notes] of entries) {
        if (key.startsWith("event:")) {
          if (knownEventSeedHashes && typeof knownEventSeedHashes === "object") {
            const existing = selectExisting.get(key);
            if (existing) {
              if (Number(existing.version) !== 1) continue;
              const existingSha = createHash("sha256")
                .update(String(existing.notes ?? ""), "utf8")
                .digest("hex");
              const allowed = knownEventSeedHashes[key];
              if (!Array.isArray(allowed) || !allowed.includes(existingSha)) {
                continue;
              }
            }
          }
          upsertEvent.run(key, notes);
        } else {
          insertTask.run(key, notes);
        }
      }
      db.close();
    } catch {
      // Agenda delivery still succeeded; brief seeding retries on the next tick.
    }
  }
}
const seededFile = join(cacheDir, "meetily-seeded-events.json");
const prevSeeded = await readFile(seededFile, "utf8")
  .then(JSON.parse)
  .catch(() => ({}));
const knownEventSeedHashes = {};
for (const [k, entry] of Object.entries(prevSeeded ?? {})) {
  const hashes = Array.isArray(entry?.hashes)
    ? entry.hashes.filter((h) => typeof h === "string" && h)
    : typeof entry?.sha256 === "string" && entry.sha256
      ? [entry.sha256]
      : [];
  if (hashes.length) knownEventSeedHashes[k] = hashes;
}
const result = spawnSync(
  "ssh",
  [
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=5",
    "cica",
    "node --no-warnings -",
  ],
  {
    input: `(${receiveAgenda.toString()})(${JSON.stringify(packet)},${calls === null},${JSON.stringify(defaultBriefs)},${JSON.stringify(knownEventSeedHashes)});`,
    timeout: 30000,
  }
);
if (result.status !== 0) {
  throw Error(
    "CICA agenda delivery failed: " +
      (result.error?.code ?? result.signal ?? result.status)
  );
}
if (Object.keys(seededEventHashes).length > 0) {
  const nowIso = new Date().toISOString();
  const cutoffMs = Date.now() - 30 * 86_400_000;
  const nextSeeded = {};
  for (const [k, entry] of Object.entries(prevSeeded ?? {})) {
    const updatedMs = Date.parse(entry?.updated_at ?? "");
    if (!Number.isFinite(updatedMs) || updatedMs >= cutoffMs) {
      const hashes = Array.isArray(entry?.hashes)
        ? entry.hashes.filter((h) => typeof h === "string" && h)
        : typeof entry?.sha256 === "string" && entry.sha256
          ? [entry.sha256]
          : [];
      if (hashes.length) {
        nextSeeded[k] = {
          hashes: hashes.slice(-10),
          updated_at: entry?.updated_at ?? nowIso,
        };
      }
    }
  }
  for (const [k, hash] of Object.entries(seededEventHashes)) {
    const existingHashes = nextSeeded[k]?.hashes ?? [];
    const merged = [...new Set([...existingHashes, hash])].slice(-10);
    nextSeeded[k] = { hashes: merged, updated_at: nowIso };
  }
  await mkdir(cacheDir, { recursive: true });
  const seededTmp = seededFile + "." + process.pid;
  await writeFile(seededTmp, JSON.stringify(nextSeeded, null, 2) + "\n", {
    mode: 0o600,
  });
  await rename(seededTmp, seededFile);
}
await stageReviewedTranscripts("cica");
try {
  await syncVoiceprintGallery("cica");
} catch (error) {
  console.warn("Voiceprint gallery sync skipped:", error.message);
}
