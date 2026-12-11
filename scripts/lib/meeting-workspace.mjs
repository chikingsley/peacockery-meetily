// GMK owns the CRM mirror and the portal's staged recording folders.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

function cleanCardMarkdown(text) {
  return String(text ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, "$1")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .trim();
}

export function buildDefaultCallBrief({ title, cardDesc = "", cardUrl = "" }) {
  const cleanTitle = String(title ?? "").trim();
  const raw = String(cardDesc ?? "").replace(/\r\n/g, "\n").trim();
  const parts = [];
  if (cleanTitle) parts.push(`Objective: ${cleanTitle}`);
  if (raw) {
    const sections = raw.split(/\n(?=\*\*Contacts\*\*|##\s*Contacts\b)/i);
    const introRaw = sections[0] ?? "";
    const introLines = introRaw
      .split("\n")
      .map((l) => cleanCardMarkdown(l))
      .filter((l) => l && !/^Source:\s/i.test(l));
    if (introLines.length) {
      parts.push(`Context:\n${introLines.join("\n")}`);
    }
    if (sections.length > 1) {
      const contactsRaw = sections
        .slice(1)
        .join("\n")
        .split(/\n(?=##\s*Documents\b|\*\*Related work\*\*|\*\*NDA documents\*\*)/i)[0]
        .replace(/^(?:\*\*Contacts\*\*|##\s*Contacts)\s*\n?/i, "")
        .trim();
      const cleanedContacts = cleanCardMarkdown(contactsRaw);
      if (
        cleanedContacts &&
        !/^Each supplier's email address and phone number is on its checklist item/i.test(
          cleanedContacts
        )
      ) {
        parts.push(`Contacts:\n${cleanedContacts}`);
      }
    }
  }
  const body = parts.join("\n\n").trim();
  if (!body) return "";
  return cardUrl ? `${body}\n\n${cardUrl}` : body;
}

export async function assignedCalls(memberName, includeClosed = false) {
  const key = (
    await readFile(join(homedir(), "github/cica/crm/.agent-api-key"), "utf8")
  ).trim();
  async function records(collection, filters = {}) {
    const rows = [];
    let cursor;
    do {
      const url = new URL("/rest/" + collection, "http://127.0.0.1:3020");
      url.search = new URLSearchParams({ limit: "60", depth: "0", ...filters });
      if (cursor) url.searchParams.set("starting_after", cursor);
      const response = await fetch(url, {
        headers: { authorization: "Bearer " + key },
        signal: AbortSignal.timeout(7000),
      });
      if (!response.ok)
        throw Error("CRM call list returned " + response.status);
      const page = await response.json();
      rows.push(...page.data[collection]);
      cursor = page.pageInfo?.hasNextPage ? page.pageInfo.endCursor : null;
    } while (cursor);
    return rows;
  }
  const members = (await records("workspaceMembers")).filter(
    (m) => [m.name.firstName, m.name.lastName].join(" ") === memberName
  );
  if (members.length !== 1)
    throw Error("Expected a unique assigned workspace member");
  const tasks = await records("tasks");
  const items = new Map();
  for (const boardId of ["RIThNnjq", "9oHuXxuB"]) {
    const board = spawnSync(
      join(homedir(), ".local/bin/trello"),
      [
        "api",
        "GET",
        `/boards/${boardId}/cards`,
        "-q",
        "fields=name,desc,labels,shortUrl",
        "-q",
        "checklists=all",
        "-q",
        "checkItem_fields=name,state,due",
      ],
      { encoding: "utf8", timeout: 30000, maxBuffer: 16 * 1024 * 1024 }
    );
    if (board.status !== 0) throw Error("Trello call list unavailable");
    for (const card of JSON.parse(board.stdout)) {
      const highPriority = card.labels.some((label) => label.name === "P1");
      for (const list of card.checklists) {
        for (const item of list.checkItems)
          items.set(item.id, {
            ...item,
            highPriority,
            cardId: card.id,
            cardDesc: card.desc ?? "",
            cardUrl: card.shortUrl ?? "",
          });
      }
    }
  }
  const mapped = tasks
    .filter(
      (t) =>
        t.assigneeId === members[0].id &&
        t.taskType === "CALL" &&
        !t.deletedAt
    )
    .map((t) => {
      const item = items.get(t.trelloItemId);
      const completed = item
        ? item.state === "complete"
        : t.status === "DONE";
      const phone = t.phone ?? {};
      const digits = (phone.primaryPhoneNumber ?? "").replace(/\D/g, "");
      const title = item?.name ?? t.title;
      const source = t.trelloCard?.primaryLinkUrl ?? item?.cardUrl ?? "";
      return {
        id: t.id,
        editable: Boolean(item),
        completed,
        ...(includeClosed && item
          ? { cardId: item.cardId, itemId: item.id, state: item.state }
          : {}),
        title,
        company: t.trelloCard?.primaryLinkLabel ?? "",
        source,
        number: digits ? (phone.primaryPhoneCallingCode ?? "") + digits : "",
        due: (item ? item.due : t.dueAt) ?? "",
        highPriority: item?.highPriority ?? false,
        _defaultBrief: !completed
          ? buildDefaultCallBrief({
              title,
              cardDesc: item?.cardDesc ?? "",
              cardUrl: source,
            })
          : "",
        _sortAt: Date.parse(t.updatedAt || t.dueAt || "") || 0,
      };
    });
  if (includeClosed) {
    return mapped.map(({ _sortAt, _defaultBrief, ...rest }) => rest);
  }
  const open = mapped.filter((t) => !t.completed);
  const done = mapped
    .filter((t) => t.completed)
    .sort((a, b) => b._sortAt - a._sortAt)
    .slice(0, 25);
  return [...open, ...done].map(({ _sortAt, ...rest }) => rest);
}

export async function stageReviewedTranscripts(host) {
  // Stage finished recorder uploads once final/end review completes, and keep
  // updating them when speakers are renamed or the upload publishes.
  const read = `
const fs=require("node:fs"),path=require("node:path"),{DatabaseSync}=require("node:sqlite");
const db=new DatabaseSync(path.join(process.env.APPDATA,"studio.peacockery.meetily","peacockery-meetily.sqlite"),{readOnly:true});
if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='named_transcripts'").get())process.exit(0);
const records=db.prepare("SELECT p.meeting_id,p.upload_id FROM meeting_publications p JOIN meeting_reviews r ON r.meeting_id=p.meeting_id WHERE p.state IN ('uploading','processing','published') AND p.upload_id IS NOT NULL AND r.revision LIKE 'end:%'").all();
const turns=db.prepare("SELECT speaker,audio_start_time AS at,transcript AS text FROM named_transcripts WHERE meeting_id=? AND source=CASE WHEN EXISTS(SELECT 1 FROM transcripts WHERE meeting_id=? AND source='final') THEN 'final' ELSE 'live' END ORDER BY audio_start_time,sequence");
console.log(JSON.stringify(records.map(r=>({id:r.upload_id,turns:turns.all(r.meeting_id,r.meeting_id)}))));`;
  const result = spawnSync(
    "ssh",
    [
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=5",
      host,
      "node --no-warnings -",
    ],
    {
      input: read,
      encoding: "utf8",
      timeout: 15000,
      maxBuffer: 32 * 1024 * 1024,
    }
  );
  if (result.status !== 0)
    throw Error("Desktop transcript readback unavailable");
  for (const row of JSON.parse(result.stdout.trim() || "[]")) {
    if (!/^[a-z0-9-]+$/.test(row.id) || !row.turns.length) continue;
    const folder = join(
      homedir(),
      "github/cica/reference/company-context-live/meetings",
      row.id
    );
    const names = await readdir(folder).catch(() => []);
    const name = "Meetily Transcript.md";
    if (
      !names.includes("source.json") ||
      names.some((n) => n !== name && /(?:transcript|moss).*\.md$/i.test(n))
    )
      continue;
    const source = JSON.parse(
      await readFile(join(folder, "source.json"), "utf8")
    );
    if (
      source.partial_capture ||
      source.transcript_end_seconds ||
      source.capture_note ||
      names.includes("held-from-company-folder")
    )
      continue;
    const content =
      row.turns
        .map((t) => {
          const s = Math.max(0, Math.floor(t.at ?? 0));
          const time = [
            Math.floor(s / 3600),
            Math.floor((s % 3600) / 60),
            s % 60,
          ]
            .map((n) => String(n).padStart(2, "0"))
            .join(":");
          return (
            time +
            " " +
            (t.speaker || "Speaker").replace(/[:\r\n]/g, " ") +
            ": " +
            t.text.replace(/[\r\n]+/g, " ")
          );
        })
        .join("\n") + "\n";
    const file = join(folder, name);
    if ((await readFile(file, "utf8").catch(() => null)) !== content) {
      const temporary = file + "." + process.pid + ".tmp";
      await writeFile(temporary, content, { mode: 0o600 });
      await rename(temporary, file);
    }
  }
}

// Executed by the desktop's Node runtime, against the same data used by Meetily.
function editRecording(action, id, expected, patch) {
  const path = require("node:path");
  const { createHash } = require("node:crypto");
  const { DatabaseSync } = require("node:sqlite");
  const dir = path.join(process.env.APPDATA, "studio.peacockery.meetily");
  const db = new DatabaseSync(path.join(dir, "peacockery-meetily.sqlite"), {
    readOnly: action !== "--edit-recording",
  });
  db.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000");
  if (action === "--list-recordings") {
    return db
      .prepare(
        "SELECT id,title,created_at FROM meetings ORDER BY created_at DESC"
      )
      .all();
  }
  function read() {
    const meeting = db
      .prepare("SELECT id,title,status FROM meetings WHERE id=?")
      .get(id);
    if (!meeting) throw Error("Unknown recording");
    const summary = db
      .prepare(
        "SELECT status,result,metadata FROM summary_processes WHERE meeting_id=?"
      )
      .get(id);
    const speakers = db
      .prepare(
        "SELECT t.source,t.speaker AS label,n.name,count(*) AS turns FROM transcripts t LEFT JOIN speaker_names n ON (n.meeting_id,n.source,n.label)=(t.meeting_id,t.source,t.speaker) WHERE t.meeting_id=? AND t.speaker IS NOT NULL GROUP BY t.source,t.speaker ORDER BY t.source,t.speaker"
      )
      .all(id);
    const version = createHash("sha256")
      .update(JSON.stringify([meeting, summary, speakers]))
      .digest("hex");
    return {
      ...meeting,
      version,
      markdown: JSON.parse(summary?.result ?? "null")?.markdown ?? "",
      speakers,
      summaryStatus: summary?.status,
    };
  }
  db.exec(action === "--edit-recording" ? "BEGIN IMMEDIATE" : "BEGIN");
  const record = read();
  if (action === "--edit-recording") {
    if (record.version !== expected || record.status === "recording")
      throw Error("Read the recording again before editing");
    if (
      !patch ||
      !Object.keys(patch).length ||
      Object.keys(patch).some(
        (k) => !["title", "markdown", "speaker"].includes(k)
      )
    )
      throw Error("Expected title, markdown or speaker");
    const now = new Date().toISOString();
    if ("title" in patch) {
      if (typeof patch.title !== "string" || !patch.title.trim())
        throw Error("Title required");
      const hasAutoTitle = db
        .prepare("PRAGMA table_info(meetings)")
        .all()
        .some((col) => col.name === "auto_title");
      db.prepare(
        hasAutoTitle
          ? "UPDATE meetings SET title=?,updated_at=?,auto_title=0 WHERE id=?"
          : "UPDATE meetings SET title=?,updated_at=? WHERE id=?"
      ).run(patch.title.trim(), now, id);
    }
    if ("markdown" in patch) {
      if (
        typeof patch.markdown !== "string" ||
        !patch.markdown.trim() ||
        record.summaryStatus?.toLowerCase() === "pending"
      )
        throw Error("Enter notes after generation finishes");
      db.prepare(
        "INSERT INTO summary_processes(meeting_id,status,result,created_at,updated_at) VALUES(?,'completed',?,?,?) ON CONFLICT(meeting_id) DO UPDATE SET result=excluded.result,status='completed',updated_at=excluded.updated_at,metadata=json_remove(metadata,'$.publication_id')"
      ).run(id, JSON.stringify({ markdown: patch.markdown }), now, now);
    }
    if ("speaker" in patch) {
      const { source, label, name } = patch.speaker;
      if (
        !record.speakers.some(
          (s) => s.source === source && s.label === label
        ) ||
        typeof name !== "string" ||
        !name.trim()
      )
        throw Error("Select a source and label from the recording");
      db.prepare(
        "INSERT INTO speaker_names(meeting_id,source,label,name,evidence,manual) VALUES(?,?,?,?,'Agent edit',1) ON CONFLICT(meeting_id,source,label) DO UPDATE SET name=excluded.name,evidence=excluded.evidence,manual=1"
      ).run(id, source, label, name.trim());
    }
    db.prepare("UPDATE meetings SET updated_at=? WHERE id=?").run(now, id);
  }
  const saved = action === "--edit-recording" ? read() : record;
  db.exec("COMMIT");
  return saved;
}

export async function recordingCommand(host, action, id, version) {
  const chunks = [];
  if (action === "--edit-recording")
    for await (const chunk of process.stdin) chunks.push(chunk);
  const patch = chunks.length
    ? JSON.parse(Buffer.concat(chunks).toString("utf8"))
    : null;
  const input = `console.log(JSON.stringify((${editRecording.toString()})(...${JSON.stringify([action, id, version, patch])})))`;
  const result = spawnSync(
    "ssh",
    ["-o", "BatchMode=yes", host, "node --no-warnings -"],
    { input, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }
  );
  if (result.status !== 0)
    throw Error(
      result.stderr.match(/^Error: (.+)$/m)?.[1] ?? "Recording command failed"
    );
  console.log(result.stdout.trim());
}

function parseVoiceprintsApiKey(envText) {
  for (const rawLine of envText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    if (key !== "VOICEPRINTS_API_KEY") continue;
    let value = line.slice(eq + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    if (value) return value;
  }
  return null;
}

async function writeJsonAtomic(filePath, data) {
  await mkdir(dirname(filePath), { recursive: true });
  const temporary = filePath + "." + process.pid + ".tmp";
  await writeFile(temporary, JSON.stringify(data, null, 2) + "\n", {
    mode: 0o600,
  });
  await rename(temporary, filePath);
}

// Executed on the CICA PC over SSH to replace synced-voiceprints.json atomically on the same volume.
function receiveSyncedVoiceprints(payload) {
  const fs = require("node:fs");
  const path = require("node:path");
  const base = path.join(process.env.APPDATA, "studio.peacockery.meetily");
  fs.mkdirSync(base, { recursive: true });
  const file = path.join(base, "synced-voiceprints.json");
  const temporary = file + "." + process.pid + ".tmp";
  try {
    fs.writeFileSync(temporary, JSON.stringify(payload));
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export async function syncVoiceprintGallery(host, { force = false } = {}) {
  const stateFile = join(
    homedir(),
    ".cache/cica-portal/meetily-vp-sync.json"
  );
  const state =
    (await readFile(stateFile, "utf8")
      .then((text) => JSON.parse(text))
      .catch(() => null)) ?? {};

  // Step A (Meetily -> GMK): inspect CICA voiceprint_samples read-only and sync if changed.
  const probeScript = `
const fs=require("node:fs"),path=require("node:path"),{DatabaseSync}=require("node:sqlite");
const base=path.join(process.env.APPDATA,"studio.peacockery.meetily");
const dbPath=path.join(base,"peacockery-meetily.sqlite");
const syncedExists=fs.existsSync(path.join(base,"synced-voiceprints.json"));
if(!fs.existsSync(dbPath)){console.log(JSON.stringify({table_exists:false,count:0,max_updated_at:"",synced_exists:syncedExists}));process.exit(0);}
const db=new DatabaseSync(dbPath,{readOnly:true});
const hasTable=Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='voiceprint_samples'").get());
if(!hasTable){console.log(JSON.stringify({table_exists:false,count:0,max_updated_at:"",synced_exists:syncedExists}));process.exit(0);}
const row=db.prepare("SELECT COUNT(*) AS count, COALESCE(MAX(updated_at), '') AS max_updated_at FROM voiceprint_samples").get();
console.log(JSON.stringify({table_exists:true,count:Number(row.count)||0,max_updated_at:String(row.max_updated_at||""),synced_exists:syncedExists}));`;

  const probe = spawnSync(
    "ssh",
    [
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=5",
      host,
      "node --no-warnings -",
    ],
    {
      input: probeScript,
      encoding: "utf8",
      timeout: 15000,
      maxBuffer: 4 * 1024 * 1024,
    }
  );
  if (probe.status !== 0) {
    throw Error(
      "CICA voiceprint probe failed: " +
        (probe.error?.code ?? probe.signal ?? probe.status)
    );
  }
  const cicaState = JSON.parse(probe.stdout.trim());
  const localChanged =
    state.cica_count !== cicaState.count ||
    state.cica_max_updated_at !== cicaState.max_updated_at;

  let stepA;
  if (!cicaState.table_exists) {
    stepA = {
      status: "table_absent",
      count: 0,
      max_updated_at: "",
    };
  } else if (force || localChanged) {
    const vpProject = join(
      homedir(),
      "github/gpu/peacockery-voice/deployments/voiceprints"
    );
    const localUv = join(homedir(), ".local/bin/uv");
    const uvBin = existsSync(localUv) ? localUv : "uv";
    const syncRun = spawnSync(
      uvBin,
      [
        "run",
        "--project",
        vpProject,
        "--locked",
        join(vpProject, "gallery_sync.py"),
        "sync-meetily",
      ],
      {
        cwd: vpProject,
        encoding: "utf8",
        timeout: 25000,
        maxBuffer: 8 * 1024 * 1024,
      }
    );
    if (syncRun.status === 0) {
      state.cica_count = cicaState.count;
      state.cica_max_updated_at = cicaState.max_updated_at;
      await writeJsonAtomic(stateFile, state);
      let syncDetails = null;
      try {
        syncDetails = JSON.parse(syncRun.stdout.trim());
      } catch {
        syncDetails = null;
      }
      stepA = {
        status: "synced",
        count: cicaState.count,
        max_updated_at: cicaState.max_updated_at,
        ...(syncDetails?.cica_sync ? { cica_sync: syncDetails.cica_sync } : {}),
      };
    } else {
      const detail =
        syncRun.stderr?.trim() ||
        syncRun.error?.message ||
        String(syncRun.signal ?? syncRun.status);
      console.warn("Voiceprint Meetily->GMK sync warning:", detail);
      stepA = {
        status: "warning",
        count: cicaState.count,
        max_updated_at: cicaState.max_updated_at,
        error: detail,
      };
    }
  } else {
    stepA = {
      status: "unchanged",
      count: cicaState.count,
      max_updated_at: cicaState.max_updated_at,
    };
  }

  // Step B (GMK -> Meetily): export unified cica gallery and atomically deliver if changed or missing.
  const envPath = join(homedir(), ".config/voiceprints/service.env");
  const envText = await readFile(envPath, "utf8");
  const apiKey = parseVoiceprintsApiKey(envText);
  if (!apiKey) {
    throw Error("VOICEPRINTS_API_KEY not found in " + envPath);
  }
  const response = await fetch(
    "http://127.0.0.1:8047/v1/galleries/cica/export",
    {
      headers: { authorization: "Bearer " + apiKey },
      signal: AbortSignal.timeout(10000),
    }
  );
  if (!response.ok) {
    throw Error("GMK voiceprint gallery export returned " + response.status);
  }
  const payload = await response.json();
  if (!payload || typeof payload.model !== "string" || !Array.isArray(payload.samples)) {
    throw Error("Invalid GMK voiceprint gallery export payload");
  }

  const galleryChanged =
    state.pushed_updated_at !== (payload.updated_at ?? null) ||
    state.pushed_sample_count !== payload.sample_count ||
    state.pushed_speaker_count !== payload.speaker_count;
  const shouldPush = force || galleryChanged || !cicaState.synced_exists;

  let stepB;
  if (shouldPush) {
    const push = spawnSync(
      "ssh",
      [
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=5",
        host,
        "node --no-warnings -",
      ],
      {
        input: `(${receiveSyncedVoiceprints.toString()})(${JSON.stringify(payload)});`,
        encoding: "utf8",
        timeout: 25000,
        maxBuffer: 16 * 1024 * 1024,
      }
    );
    if (push.status !== 0) {
      throw Error(
        "CICA voiceprint gallery delivery failed: " +
          (push.stderr?.trim() || push.error?.code || push.signal || push.status)
      );
    }
    state.pushed_updated_at = payload.updated_at ?? null;
    state.pushed_speaker_count = payload.speaker_count;
    state.pushed_sample_count = payload.sample_count;
    await writeJsonAtomic(stateFile, state);
    stepB = {
      status: "pushed",
      updated_at: payload.updated_at ?? null,
      speaker_count: payload.speaker_count,
      sample_count: payload.sample_count,
    };
  } else {
    stepB = {
      status: "unchanged",
      updated_at: payload.updated_at ?? null,
      speaker_count: payload.speaker_count,
      sample_count: payload.sample_count,
    };
  }

  return {
    host,
    force,
    meetily_to_gmk: stepA,
    gmk_to_meetily: stepB,
  };
}
