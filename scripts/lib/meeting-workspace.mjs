// GMK owns the CRM mirror and the portal's staged recording folders.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const INTERNAL_DOMAINS = new Set(["cicahuntek.us", "cicahuntek.com.tw"]);
export const CICA_ARCHIVE_SCOPE = "F3645E77-E24A-4686-9DA7-2C1C6B7F2578";
export const DEFAULT_ARCHIVE_DB = join(
  homedir(),
  "data/communications-archive/index.sqlite"
);
const CICAHUNTEK_SUFFIX_RE = /\s*[(（]\s*Cicahunt(?:ek|nek)\s*[)）]\s*$/i;
const FW_SUBJECT_PREFIX_RE = /^(?:fw|fwd):\s*/i;
const FW_SUBJECT_STRIP_RE = /^(?:(?:fw|fwd):\s*)+/i;
const VCAL_UID_HEX_MARKER = "7643616C2D556964";
const GENERIC_EMAIL_DOMAINS = new Set([
  "cicahuntek.us",
  "cicahuntek.com.tw",
  "gmail.com",
  "googlemail.com",
  "outlook.com",
  "hotmail.com",
  "yahoo.com",
  "icloud.com",
  "me.com",
  "live.com",
  "msn.com",
  "proton.me",
  "protonmail.com",
  "rainfocusconsulting.com",
]);
const SKIPPABLE_EXACT_TITLE_RE =
  /^\s*(?:lunch|busy|hold|focus(?:\s+time)?|ooo|out\s+of\s+office|blocked|pto|vacation)\s*$/i;
const SKIPPABLE_SOCIAL_TITLE_RE =
  /\b(?:holiday\s+lunch|sparkle\s*&\s*shine|birthday|happy\s+hour)\b/i;
const LUNCH_LEARN_RE = /lunch\s*(?:&|and)\s*learn/i;

function sanitizeNoEmDash(text) {
  return String(text ?? "").replaceAll("\u2014", "-");
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function isSkippableMeeting({
  title = "",
  invitees = [],
  organizer = null,
  ownerEmail = "chi.ejimofor.00018@cicahuntek.us",
} = {}) {
  const owner = String(ownerEmail ?? "").trim().toLowerCase();
  const otherEmails = new Set();
  for (const person of [...(invitees ?? []), ...(organizer ? [organizer] : [])]) {
    const email = String(person?.email ?? "").trim().toLowerCase();
    if (email && email !== owner) {
      otherEmails.add(email);
    }
  }
  if (otherEmails.size === 0) return true;
  const cleanTitle = String(title ?? "").trim();
  if (LUNCH_LEARN_RE.test(cleanTitle)) return false;
  if (SKIPPABLE_EXACT_TITLE_RE.test(cleanTitle)) return true;
  if (SKIPPABLE_SOCIAL_TITLE_RE.test(cleanTitle)) return true;
  return false;
}

export function cleanEventNotes(notes = "") {
  let text = sanitizeNoEmDash(notes)
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "")
    .replaceAll("\u00a0", " ");
  if (!text.trim()) return "";

  if (
    /You have been invited by .+ to attend an event named/is.test(text) &&
    /\nWhen\n/i.test(text) &&
    /\nSent by\nGoogle Calendar/i.test(text)
  ) {
    const descMatch = /\nDescription\n([\s\S]*?)(?:\n(?:When|Location|Guests|Reply for)\n)/i.exec(
      text
    );
    text = descMatch ? descMatch[1] : "";
    if (!text.trim()) return "";
  }

  const cutoffPatterns = [
    /^\s*_{10,}\s*$/m,
    /^\s*-{10,}\s*$/m,
    /^\s*Microsoft Teams(?:\s+meeting|\s+Need help\?)\b/im,
    /^\s*Join Zoom Meeting\b/im,
    /^\s*Join Webex Meeting\b/im,
    /^\s*-::~:~::~:~:/m,
    /^\s*From:\s+.+\n\s*Sent:\s+/im,
    /^\s*本電子郵件及其所有附件/m,
    /^\s*This email\/attachment contains\b/im,
  ];
  let cutoff = text.length;
  for (const re of cutoffPatterns) {
    const match = re.exec(text);
    if (match && match.index < cutoff) {
      cutoff = match.index;
    }
  }
  text = text.slice(0, cutoff);

  text = text.replace(
    /\n(?:Best(?:\s+regards)?|Warm\s+regards|Regards|Thanks|Thank you|Sincerely),?\s*\n[\s\S]*$/i,
    ""
  );
  text = text.replace(/\n--\s*\n[\s\S]*$/m, "");

  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line, index, arr) => {
      if (!line) return true;
      if (
        index === 0 &&
        /^(?:All|Hi(?:\s+[^,\n]{1,40})?|Hello(?:\s+[^,\n]{1,40})?),?$/i.test(line)
      ) {
        return false;
      }
      if (
        index >= arr.length - 2 &&
        /^Let me know if this time doesn'?t work(?:\s+for\s+anyone)?\.?$/i.test(line)
      ) {
        return false;
      }
      return true;
    });

  const collapsed = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  if (collapsed.length <= 450) return collapsed;
  const slice = collapsed.slice(0, 447);
  const lastBreak = Math.max(slice.lastIndexOf("\n"), slice.lastIndexOf(" "));
  return (lastBreak > 280 ? slice.slice(0, lastBreak) : slice).trimEnd() + "...";
}

export function loadMirrorCompanyIndex(
  dbPath = join(homedir(), ".local/state/cica-delta/mirror.sqlite")
) {
  if (!dbPath || !existsSync(dbPath)) return null;
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare(
        "SELECT slug, canonical_name, aliases_json, domains_json, state_json FROM companies"
      )
      .all();
    const byDomain = new Map();
    const entries = [];
    for (const row of rows) {
      let aliases = [];
      let domains = [];
      try {
        aliases = JSON.parse(row.aliases_json || "[]");
      } catch {
        aliases = [];
      }
      try {
        domains = JSON.parse(row.domains_json || "[]");
      } catch {
        domains = [];
      }
      const entry = {
        slug: row.slug,
        canonicalName: row.canonical_name,
        aliases: Array.isArray(aliases) ? aliases : [],
        domains: Array.isArray(domains)
          ? domains.map((d) => String(d).trim().toLowerCase()).filter(Boolean)
          : [],
        stateJson: row.state_json,
        parsedState: null,
      };
      entries.push(entry);
      for (const domain of entry.domains) {
        if (!byDomain.has(domain)) {
          byDomain.set(domain, entry);
        }
      }
    }
    return { byDomain, entries };
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close error
    }
  }
}

function hydrateCompanyEntry(entry) {
  if (!entry) return null;
  if (!entry.parsedState) {
    try {
      entry.parsedState = JSON.parse(entry.stateJson);
    } catch {
      return null;
    }
  }
  return entry.parsedState;
}

export function matchMirrorCompany(
  index,
  { title = "", invitees = [], organizer = null } = {}
) {
  if (!index) return null;
  const people = [...(invitees ?? []), ...(organizer ? [organizer] : [])];
  for (const person of people) {
    const email = String(person?.email ?? "").trim().toLowerCase();
    const at = email.lastIndexOf("@");
    if (at === -1) continue;
    const domain = email.slice(at + 1);
    if (!domain || GENERIC_EMAIL_DOMAINS.has(domain)) continue;
    const hit = index.byDomain.get(domain);
    if (hit) return hydrateCompanyEntry(hit);
  }

  const cleanTitle = String(title ?? "").trim();
  if (!cleanTitle) return null;
  const candidates = [];
  for (const entry of index.entries) {
    for (const term of [entry.canonicalName, ...(entry.aliases ?? [])]) {
      const cleaned = String(term ?? "").trim();
      if (cleaned.length >= 4) {
        candidates.push({ term: cleaned, entry });
      }
    }
  }
  candidates.sort((a, b) => b.term.length - a.term.length);
  for (const { term, entry } of candidates) {
    const re = new RegExp(
      `(?:^|[^A-Za-z0-9])${escapeRegExp(term)}(?:$|[^A-Za-z0-9])`,
      "i"
    );
    if (re.test(cleanTitle)) {
      return hydrateCompanyEntry(entry);
    }
  }
  return null;
}

export function stripCompanySuffix(name = "") {
  return String(name ?? "").trim().replace(CICAHUNTEK_SUFFIX_RE, "").trim();
}

export function normalizeMeetingSubject(subject = "") {
  return String(subject ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

function unwrapMeetingUids(rawUid = "") {
  const out = new Set();
  const trimmed = String(rawUid ?? "").trim();
  if (!trimmed) return out;
  out.add(trimmed.toLowerCase());
  const upper = trimmed.toUpperCase();
  const idx = upper.indexOf(VCAL_UID_HEX_MARKER);
  if (idx !== -1) {
    const rest = upper.slice(idx + VCAL_UID_HEX_MARKER.length);
    if (rest.length > 8) {
      let payloadHex = rest.slice(8);
      if (payloadHex.endsWith("00")) {
        payloadHex = payloadHex.slice(0, -2);
      }
      if (payloadHex.length >= 2 && payloadHex.length % 2 === 0 && /^[0-9A-F]+$/.test(payloadHex)) {
        try {
          const decoded = Buffer.from(payloadHex, "hex")
            .toString("utf8")
            .replace(/\0+$/g, "")
            .trim();
          if (decoded) out.add(decoded.toLowerCase());
        } catch {
          // ignore malformed hex
        }
      }
    }
  }
  return out;
}

function parseAddressList(raw = "") {
  const values = Array.isArray(raw) ? raw : [raw];
  const out = [];
  for (const val of values) {
    const text = String(val ?? "");
    if (!text.trim()) continue;
    const parts = [];
    let current = "";
    let inQuotes = false;
    let inAngle = false;
    let escaped = false;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (escaped) {
        current += ch;
        escaped = false;
        continue;
      }
      if (ch === "\\" && inQuotes) {
        current += ch;
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inQuotes = !inQuotes;
        current += ch;
        continue;
      }
      if (!inQuotes) {
        if (ch === "<") inAngle = true;
        else if (ch === ">") inAngle = false;
        else if (ch === "," && !inAngle) {
          parts.push(current);
          current = "";
          continue;
        }
      }
      current += ch;
    }
    if (current) parts.push(current);

    for (const part of parts) {
      const token = part.trim();
      if (!token) continue;
      const angle = /^(.*?)<\s*([^<>\s@]+@[^<>\s@]+)\s*>$/.exec(token);
      if (angle) {
        let name = angle[1].trim();
        if (name.length >= 2 && name.startsWith('"') && name.endsWith('"')) {
          name = name.slice(1, -1).replace(/\\(["\\])/g, "$1").trim();
        }
        const email = angle[2].trim();
        if (email) out.push({ name, email });
        continue;
      }
      const bare = /^([^\s@<>]+@[^\s@<>]+)$/.exec(token);
      if (bare) {
        out.push({ name: "", email: bare[1].trim() });
      }
    }
  }
  return out;
}

export function loadSentMeetingForwards(
  dbPath = DEFAULT_ARCHIVE_DB,
  { scope = CICA_ARCHIVE_SCOPE, lookbackDays = 30, nowMs = Date.now() } = {}
) {
  if (!dbPath || !existsSync(dbPath)) return [];
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout=5000");
    } catch {
      // ignore pragma errors in read-only mode
    }
    const tables = new Set(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((r) => String(r.name ?? ""))
    );
    if (!tables.has("documents")) return [];
    const hasMeetingUids = tables.has("meeting_uids");
    const hasParticipants = tables.has("participants");
    const sinceSec = nowMs / 1000 - lookbackDays * 86400;

    const sql = hasMeetingUids
      ? `
        SELECT d.id, d.title, d.metadata, m.uid AS meeting_uid,
               instr(coalesce(d.body, ''), 'BEGIN:VCALENDAR') > 0 AS has_vcal,
               coalesce(json_extract(d.metadata, '$.date_received'),
                        json_extract(d.metadata, '$.date_sent')) AS mail_ts
        FROM documents d
        LEFT JOIN meeting_uids m ON m.document = d.id
        WHERE d.kind = 'email' AND d.scope = ? AND d.active = 1
          AND coalesce(json_extract(d.metadata, '$.date_received'),
                       json_extract(d.metadata, '$.date_sent')) >= ?
          AND json_extract(d.metadata, '$.mailbox') = 'Sent Items'
          AND coalesce(json_extract(d.metadata, '$.draft'), 0) = 0
          AND (lower(d.title) LIKE 'fw:%' OR lower(d.title) LIKE 'fwd:%'
               OR lower(coalesce(json_extract(d.metadata, '$.subject'), '')) LIKE 'fw:%'
               OR lower(coalesce(json_extract(d.metadata, '$.subject'), '')) LIKE 'fwd:%')
      `
      : `
        SELECT d.id, d.title, d.metadata, NULL AS meeting_uid,
               instr(coalesce(d.body, ''), 'BEGIN:VCALENDAR') > 0 AS has_vcal,
               coalesce(json_extract(d.metadata, '$.date_received'),
                        json_extract(d.metadata, '$.date_sent')) AS mail_ts
        FROM documents d
        WHERE d.kind = 'email' AND d.scope = ? AND d.active = 1
          AND coalesce(json_extract(d.metadata, '$.date_received'),
                       json_extract(d.metadata, '$.date_sent')) >= ?
          AND json_extract(d.metadata, '$.mailbox') = 'Sent Items'
          AND coalesce(json_extract(d.metadata, '$.draft'), 0) = 0
          AND (lower(d.title) LIKE 'fw:%' OR lower(d.title) LIKE 'fwd:%'
               OR lower(coalesce(json_extract(d.metadata, '$.subject'), '')) LIKE 'fw:%'
               OR lower(coalesce(json_extract(d.metadata, '$.subject'), '')) LIKE 'fwd:%')
      `;

    const rows = db.prepare(sql).all(scope, sinceSec);
    const byDoc = new Map();
    for (const row of rows) {
      const docId = String(row.id ?? "").trim();
      if (!docId) continue;
      let entry = byDoc.get(docId);
      if (!entry) {
        let meta = {};
        try {
          meta = JSON.parse(row.metadata || "{}");
        } catch {
          meta = {};
        }
        const subject = String(meta.subject ?? row.title ?? "").trim();
        if (!FW_SUBJECT_PREFIX_RE.test(subject)) continue;
        const stripped = subject.replace(FW_SUBJECT_STRIP_RE, "");
        const normalizedSubject = normalizeMeetingSubject(stripped);
        if (!normalizedSubject) continue;
        entry = {
          docId,
          subject,
          normalizedSubject,
          mailTs: Number(row.mail_ts ?? 0),
          hasVcal: Boolean(row.has_vcal),
          uids: new Set(),
          meta,
          recipients: [],
        };
        byDoc.set(docId, entry);
      }
      const uid = String(row.meeting_uid ?? "").trim();
      if (uid) entry.uids.add(uid);
      if (row.has_vcal) entry.hasVcal = true;
    }

    const kept = [...byDoc.values()].filter(
      (entry) => entry.uids.size > 0 || entry.hasVcal
    );
    if (!kept.length) return [];

    const participantsByDoc = new Map();
    if (hasParticipants) {
      const ids = kept.map((entry) => entry.docId);
      const placeholders = ids.map(() => "?").join(",");
      const pRows = db
        .prepare(
          `SELECT document, name, email FROM participants ` +
            `WHERE document IN (${placeholders}) AND role IN ('To', 'Cc')`
        )
        .all(...ids);
      for (const p of pRows) {
        const docId = String(p.document ?? "");
        const email = String(p.email ?? "").trim();
        if (!email || !email.includes("@")) continue;
        if (!participantsByDoc.has(docId)) participantsByDoc.set(docId, []);
        participantsByDoc.get(docId).push({
          name: String(p.name ?? "").trim(),
          email,
        });
      }
    }

    return kept.map((entry) => {
      const fromTable = participantsByDoc.get(entry.docId);
      const recipients =
        fromTable && fromTable.length > 0
          ? fromTable
          : [
              ...parseAddressList(entry.meta.recipients),
              ...parseAddressList(entry.meta.cc),
            ];
      return {
        docId: entry.docId,
        subject: entry.subject,
        normalizedSubject: entry.normalizedSubject,
        mailTs: entry.mailTs,
        uids: [...entry.uids],
        recipients,
      };
    });
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close error
    }
  }
}

function normalizePersonKey(name = "") {
  const cleaned = stripCompanySuffix(name).replace(/\s+/g, " ").toLowerCase();
  if (!cleaned || cleaned.includes("@") || cleaned.length < 2) return "";
  return cleaned;
}

export function augmentEventInvitees(
  event,
  forwards = [],
  { ownerEmail = "chi.ejimofor.00018@cicahuntek.us", windowDays = 14 } = {}
) {
  const baseInvitees = Array.isArray(event?.invitees) ? [...event.invitees] : [];
  if (!Array.isArray(forwards) || forwards.length === 0) return baseInvitees;

  const startMs = Date.parse(String(event?.start ?? ""));
  if (!Number.isFinite(startMs)) return baseInvitees;
  const endMs = Date.parse(String(event?.end ?? ""));
  const startSec = startMs / 1000;
  const endSec = Number.isFinite(endMs) ? endMs / 1000 : startSec;
  const windowStartSec = startSec - windowDays * 86400;
  const windowEndSec = Math.max(endSec, startSec + 3600);

  const eventUids = new Set([
    ...unwrapMeetingUids(event?.iCalUId ?? ""),
    ...unwrapMeetingUids(event?.provider_uid ?? ""),
    ...unwrapMeetingUids(event?.uid ?? ""),
  ]);
  const normTitle = normalizeMeetingSubject(event?.title ?? "");

  const ownerLower = String(ownerEmail ?? "").trim().toLowerCase();
  const seenEmails = new Set();
  const seenNames = new Set();
  if (ownerLower) seenEmails.add(ownerLower);
  for (const person of [
    ...baseInvitees,
    ...(event?.organizer ? [event.organizer] : []),
  ]) {
    const email = String(person?.email ?? "").trim().toLowerCase();
    if (email) seenEmails.add(email);
    const nameKey = normalizePersonKey(person?.name ?? "");
    if (nameKey) seenNames.add(nameKey);
  }

  const added = [];
  for (const fwd of forwards) {
    const mailTs = Number(fwd?.mailTs ?? NaN);
    if (!Number.isFinite(mailTs) || mailTs < windowStartSec || mailTs > windowEndSec) {
      continue;
    }
    const fwdUids = new Set();
    for (const u of fwd?.uids ?? []) {
      for (const unwrapped of unwrapMeetingUids(u)) fwdUids.add(unwrapped);
    }
    const uidMatch =
      eventUids.size > 0 &&
      fwdUids.size > 0 &&
      [...fwdUids].some((u) => eventUids.has(u));
    const subjectMatch = Boolean(
      normTitle && fwd?.normalizedSubject === normTitle
    );
    const matched =
      uidMatch ||
      (subjectMatch && (fwdUids.size === 0 || eventUids.size === 0));
    if (!matched) continue;

    for (const rcpt of fwd?.recipients ?? []) {
      const email = String(rcpt?.email ?? "").trim();
      const emailLower = email.toLowerCase();
      if (!emailLower || !emailLower.includes("@")) continue;
      const cleanName = stripCompanySuffix(rcpt?.name ?? "");
      const nameKey = normalizePersonKey(cleanName);
      if (seenEmails.has(emailLower)) continue;
      if (nameKey && seenNames.has(nameKey)) continue;
      seenEmails.add(emailLower);
      if (nameKey) seenNames.add(nameKey);
      added.push({
        name: cleanName || email,
        email,
      });
    }
  }

  return added.length > 0 ? [...baseInvitees, ...added] : baseInvitees;
}

export function applyDefaultBriefs(
  db,
  defaultBriefs,
  { knownEventSeedHashes = null } = {}
) {
  const entries = Object.entries(defaultBriefs ?? {}).filter(([, n]) => Boolean(n));
  if (!entries.length) return;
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
}

function formatDisplayName(person) {
  const rawName = String(person?.name ?? "").trim();
  const email = String(person?.email ?? "").trim();
  const cleanName = stripCompanySuffix(rawName);
  if (cleanName && email && cleanName.toLowerCase() !== email.toLowerCase()) {
    return `${cleanName} (${email})`;
  }
  return cleanName || email;
}

function formatShortInternalName(person) {
  const rawName = String(person?.name ?? "").trim();
  const cleanName = stripCompanySuffix(rawName);
  if (cleanName && !cleanName.includes("@")) return cleanName;
  const email = String(person?.email ?? "").trim();
  if (!email) return "";
  const local = email.split("@")[0].replace(/\.\d+$/, "");
  return local
    .split(/[._-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

export function buildDefaultEventBrief({
  title = "",
  notes = "",
  location = "",
  online = false,
  organizer = null,
  invitees = [],
  companyState = null,
  ownerEmail = "chi.ejimofor.00018@cicahuntek.us",
} = {}) {
  const owner = String(ownerEmail ?? "").trim().toLowerCase();
  const seenEmails = new Set();
  const external = [];
  const internal = [];

  for (const person of [...(invitees ?? []), ...(organizer ? [organizer] : [])]) {
    const email = String(person?.email ?? "").trim().toLowerCase();
    const name = String(person?.name ?? "").trim();
    if (!email && !name) continue;
    if (email === owner) continue;
    const dedupeKey = email || name.toLowerCase();
    if (seenEmails.has(dedupeKey)) continue;
    seenEmails.add(dedupeKey);
    const domain = email.includes("@") ? email.slice(email.lastIndexOf("@") + 1) : "";
    if (INTERNAL_DOMAINS.has(domain)) {
      internal.push(person);
    } else {
      external.push(person);
    }
  }

  const sections = [];
  const bom = companyState?.bom_rows?.[0] ?? null;
  const crm = companyState?.crm_companies?.[0] ?? null;
  const nda = companyState?.nda_rows?.[0] ?? null;
  const activeCard =
    companyState?.trello_cards?.find((c) => !c.is_completed_list) ??
    companyState?.trello_cards?.[0] ??
    null;

  if (companyState) {
    const roleLabel = bom?.role || crm?.supplier_role || "";
    const roleSuffix = roleLabel ? ` (${roleLabel})` : "";
    const statusBits = [];
    if (bom?.status) statusBits.push(`Status: ${bom.status}`);
    if (bom?.pricing_status) statusBits.push(`Pricing: ${bom.pricing_status}`);
    const ndaStatus = bom?.nda_status || nda?.nda_status;
    if (ndaStatus) statusBits.push(`NDA: ${ndaStatus}`);
    const firstLine = `${companyState.canonical_name}${roleSuffix}.`;
    const body = statusBits.length
      ? `${firstLine} ${statusBits.join(" | ")}.`
      : firstLine;
    sections.push(`What they do:\n${body}`);
  }

  const whoLines = [];
  for (const person of external.slice(0, 6)) {
    const label = formatDisplayName(person);
    if (label) whoLines.push(`- ${label}`);
  }
  const internalNames = internal.map(formatShortInternalName).filter(Boolean);
  if (internalNames.length) {
    whoLines.push(`- Internal: ${internalNames.slice(0, 8).join(", ")}`);
  }
  if (whoLines.length) {
    sections.push(`Who is on the call:\n${whoLines.join("\n")}`);
  }

  const contextLines = [];
  const cleanLocation = String(location ?? "").trim();
  if (
    cleanLocation &&
    !/^(?:Microsoft Teams Meeting|Teams Meeting|Online)$/i.test(cleanLocation) &&
    !/^https?:\/\//i.test(cleanLocation)
  ) {
    contextLines.push(`Location: ${cleanLocation}${online ? " (online link also included)" : ""}`);
  }
  const cleanedNotes = cleanEventNotes(notes);
  if (cleanedNotes) {
    contextLines.push(cleanedNotes);
  }
  if (bom?.note) {
    const bomNoteLines = String(bom.note)
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !/^https?:\/\/\S+$/i.test(l))
      .slice(0, 2);
    if (bomNoteLines.length) {
      contextLines.push(...bomNoteLines);
    }
  }
  if (activeCard?.open_items?.length) {
    for (const item of activeCard.open_items.slice(0, 4)) {
      const itemText = String(item?.name ?? "").trim();
      if (itemText) contextLines.push(`- Open: ${itemText}`);
    }
  }
  if (contextLines.length) {
    sections.push(`Context:\n${contextLines.join("\n")}`);
  }

  if (external.length > 0 || companyState) {
    sections.push(
      [
        "Basics to cover:",
        "- Confirm exact product lines/capabilities and manufacturing or supply origin",
        "- Clarify US/Arizona ordering route (direct vs distributor/rep), lead times, and MOQs",
        "- Confirm whether a mutual NDA is needed before sharing BOM/drawings and agree next steps",
      ].join("\n")
    );
  } else if (internal.length > 0 || String(title ?? "").trim()) {
    sections.push(
      [
        "Basics to cover:",
        "- Review open action items, blockers, owners, and target dates",
      ].join("\n")
    );
  }

  const emails = (companyState?.emails ?? [])
    .filter((em) => !em?.is_automated)
    .slice()
    .sort((a, b) => String(b?.date_iso ?? "").localeCompare(String(a?.date_iso ?? "")))
    .slice(0, 2);
  if (emails.length) {
    const touchLines = emails.map((em) => {
      const dateStr = String(em.date_iso ?? "").slice(0, 10) || "Unknown date";
      const dir =
        em.direction === "outbound"
          ? "out"
          : em.direction === "inbound"
            ? "in"
            : em.direction || "mail";
      const subject = String(em.subject ?? "").trim() || "(no subject)";
      return `- ${dateStr} (${dir}): ${subject}`;
    });
    sections.push(`Prior touch:\n${touchLines.join("\n")}`);
  }

  const body = sanitizeNoEmDash(sections.join("\n\n").trim());
  if (!body) return "";
  const cardUrl = String(activeCard?.url ?? "").trim();
  return cardUrl ? `${body}\n\n${cardUrl}` : body;
}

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
