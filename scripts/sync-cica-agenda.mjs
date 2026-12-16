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
  persistSeededEventHashes,
  receiveAgenda,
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
if (
  process.argv[2] === "--sync-voiceprints" ||
  process.argv[2] === "--legacy-ssh-voiceprints"
) {
  const legacySsh = process.argv.includes("--legacy-ssh-voiceprints")
    ? true
    : undefined;
  const summary = await syncVoiceprintGallery("cica", {
    force: true,
    legacySsh,
  });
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
const allPeerEvents = source.events
  .filter((e) => !e.cancelled && !e.all_day)
  .map((e) => ({
    id: e.provider_id,
    title: e.title,
    start: e.start,
    end: e.end,
    iCalUId: e.raw?.iCalUId ?? "",
    provider_uid: e.provider_uid ?? "",
    uid: e.uid ?? "",
  }));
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
        id: e.provider_id,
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
      { ownerEmail: calendar.owner, peerEvents: allPeerEvents }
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
    encoding: "utf8",
    timeout: 30000,
  }
);
await persistSeededEventHashes({
  seededFile,
  prevSeeded,
  seededEventHashes,
  deliveryResult: result,
});
await stageReviewedTranscripts("cica");
try {
  await syncVoiceprintGallery("cica");
} catch (error) {
  console.warn("Voiceprint gallery sync skipped:", error.message);
}
