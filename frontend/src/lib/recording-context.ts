import type {
  CallContact,
  CallTask,
  CalendarEvent,
  RecordingMode,
} from "@/types/voice";

export const PHOENIX_TIME_ZONE = "America/Phoenix";

export const CALL_OUTCOME_LABELS = {
  conversation: "Spoke with contact",
  voicemail_left: "Voicemail left",
  no_answer: "No answer",
  undetermined: "Outcome unclear",
} as const;

export function formatCallOutcome(kind: string | null | undefined): string {
  if (!kind) {
    return "Outcome unclear";
  }

  return (
    Object.entries(CALL_OUTCOME_LABELS).find(([key]) => key === kind)?.[1] ??
    "Outcome unclear"
  );
}

export interface CallAttemptStatusRow {
  meeting_id: string;
  manual_outcome: string | null;
  reviewed: boolean;
  outcomes: { kind: string }[];
}

export interface CallAttemptStatus {
  isLiveRecording: boolean;
  label: string;
}

export function callAttemptStatusLabel(
  row: CallAttemptStatusRow,
  activeRecordingMeetingId?: string | null
): CallAttemptStatus {
  const outcome = row.manual_outcome ?? row.outcomes.at(-1)?.kind;

  const isLiveRecording = Boolean(
    activeRecordingMeetingId && row.meeting_id === activeRecordingMeetingId
  );

  if (isLiveRecording) {
    return {
      isLiveRecording: true,
      label: outcome
        ? `Recording now · ${formatCallOutcome(outcome)}`
        : "Recording now",
    };
  }

  return {
    isLiveRecording: false,
    label: outcome
      ? formatCallOutcome(outcome)
      : row.reviewed
        ? "Outcome unclear"
        : "Awaiting transcript review",
  };
}

export function callContactButtonLabel(
  contactName: string,
  isRecordingActive = false
): string {
  return isRecordingActive
    ? `End & call ${contactName}`
    : `Call ${contactName}`;
}

export function formatAgendaTime(value: string) {
  return new Date(value).toLocaleTimeString("en-US", {
    timeZone: PHOENIX_TIME_ZONE,
    hour: "numeric",
    minute: "2-digit",
  });
}

export function formatAgendaDay(value: string | number) {
  return new Date(value).toLocaleDateString("en-US", {
    timeZone: PHOENIX_TIME_ZONE,
    weekday: "long",
    month: "long",
    day: "numeric",
  });
}

export function formatShortPhoenixDay(value: number) {
  return new Date(value).toLocaleDateString("en-US", {
    timeZone: PHOENIX_TIME_ZONE,
    weekday: "short",
    month: "short",
    day: "numeric",
  });
}

export function formatPhoenixDateTime(value: string) {
  return new Date(value).toLocaleString("en-US", {
    timeZone: PHOENIX_TIME_ZONE,
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function formatPhoenixDate(value: string) {
  return new Date(value).toLocaleDateString("en-US", {
    timeZone: PHOENIX_TIME_ZONE,
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

/** Arizona does not observe DST, so Phoenix local time is always UTC-07:00. */
export function phoenixDateTimeToIso(localDateTime: string) {
  return new Date(`${localDateTime}-07:00`).toISOString();
}

export function meetingPlatform(location: string): string | undefined {
  const value = location.trim();
  const host = URL.canParse(value) ? new URL(value).hostname.toLowerCase() : "";

  if (
    /^(?:zoom(?: meeting)?)$/i.test(value) ||
    /(^|\.)zoom\.(us|com)$/.test(host)
  ) {
    return "Zoom";
  }

  if (
    /^(?:microsoft )?teams(?: meeting)?$/i.test(value) ||
    ["teams.microsoft.com", "teams.live.com"].includes(host)
  ) {
    return "Microsoft Teams";
  }

  if (/^google meet$/i.test(value) || host === "meet.google.com") {
    return "Google Meet";
  }

  if (/^webex(?: meeting)?$/i.test(value) || /(^|\.)webex\.com$/.test(host)) {
    return "Webex";
  }

  if (/^online(?: meeting)?$/i.test(value)) {
    return "Online meeting";
  }

  return undefined;
}

export function suggestedMode(event: CalendarEvent): RecordingMode {
  if (meetingPlatform(event.location)) {
    return "online";
  }

  const location = event.location.trim();

  return event.online && (!location || /^https?:\/\//i.test(location))
    ? "online"
    : "in_person";
}

export function calendarPhase(event: CalendarEvent, now: number) {
  if (now >= Date.parse(event.end)) {
    return "ended";
  }

  return now >= Date.parse(event.start) ? "current" : "upcoming";
}

export function calendarTimeLeft(end: string, now: number) {
  const minutes = Math.ceil((Date.parse(end) - now) / 60_000);

  return minutes > 0 ? `${minutes} min left` : "Scheduled time ended";
}

export function eventsToday(events: CalendarEvent[], now = new Date()) {
  const day = (date: Date) =>
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Phoenix",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(date);

  return events
    .filter((event) => day(new Date(event.start)) === day(now))
    .toSorted((a, b) => Date.parse(a.start) - Date.parse(b.start));
}

export function orderedCalls(calls: CallTask[], now: number) {
  const day = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Phoenix",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });

  const today = day.format(now);

  function rank(call: CallTask) {
    const time = Date.parse(call.due);

    if (!Number.isFinite(time)) {
      return ["2", "", 0, 0] as const;
    }

    const date = day.format(time);

    return [
      date <= today ? "0" : "1",
      date,
      call.highPriority ? 0 : 1,
      time,
    ] as const;
  }

  return calls.toSorted((a, b) => {
    const x = rank(a);
    const y = rank(b);

    return (
      x[0].localeCompare(y[0]) ||
      x[1].localeCompare(y[1]) ||
      x[2] - y[2] ||
      x[3] - y[3] ||
      a.title.localeCompare(b.title)
    );
  });
}

/** The assigned CRM number is authoritative. Additional destinations must be
 * explicitly written as “call Name at number” or “then Name at number”. */
export function callContacts(task: CallTask) {
  const primary = task.title.match(
    /^call (?:or email )?(.+?)(?= again\b| at\b| about\b| if\b| to\b| for\b| re\b|[,;:]|$)/i
  )?.[1];

  const contacts = task.number
    ? [
        {
          name: primary || task.company || "Primary contact",
          number: canonicalNumber(task.number) || task.number,
        },
      ]
    : [];

  for (const match of task.title.matchAll(
    /[,;]\s*(?:(?:then\s+)?call\s+|then\s+)([\p{L}][\p{L}'’ -]{0,50}?)\s+at\s+(\+?\(?\d[\d ()-]{5,20}\d)(?=[.,;\s]|$)/giu
  )) {
    const number = canonicalNumber(match[2]);

    if (number && !contacts.some((c) => c.number === number)) {
      contacts.push({ name: match[1].replace(/^the /i, ""), number });
    }
  }

  return contacts;
}

function canonicalNumber(raw: string) {
  const digits = raw.replaceAll(/\D/g, "");

  if (raw.startsWith("+") && digits.length >= 7 && digits.length <= 15) {
    return `+${digits}`;
  }

  if (digits.length === 10) {
    return `+1${digits}`;
  }

  return digits.length === 11 && digits.startsWith("1") ? `+${digits}` : "";
}

export function callPurpose(task: CallTask) {
  const [first] = task.title.split(/\.\s+If [^.,]+,\s*call /i);

  const match = first.match(
    /^call (?:or email )?[^,;:.]+?(?: at [+(\d][+\d() -]+)? (to|about|if|again if) (.+)/i
  );

  if (!match) {
    return task.title;
  }

  const reason = (
    match[1].endsWith("if") ? `Follow up if ${match[2]}` : match[2]
  ).replace(/:\s*[+\d][\d ()-]{6,}$/, "");

  return reason.charAt(0).toUpperCase() + reason.slice(1);
}

const GENERIC_CALL_BUCKETS = new Set(["supplier outreach"]);

const GENERIC_DESK_ROLE =
  /^(?:the\s+)?(office|dispatch|front desk|reception|main line)$/i;

function normalizedTitleKey(value: string): string {
  return value
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, " ")
    .trim();
}

function firstSignificantWord(value: string): string {
  const first = normalizedTitleKey(value).split(" ")[0] ?? "";

  return first.length >= 4 ? first : "";
}

function trimTitleToLength(value: string, maxLength: number): string {
  const cleaned = value.replaceAll(/\s+/g, " ").trim();

  if (cleaned.length <= maxLength) {
    return cleaned;
  }

  const hard = cleaned.slice(0, maxLength);
  const boundary = hard.lastIndexOf(" ");

  const cut =
    boundary >= Math.floor(maxLength / 2) ? hard.slice(0, boundary) : hard;

  return cut.replace(/[.,;:\-\u2014\s]+$/, "").trim() || hard.trim();
}

/**
 * Clean, concise starting title when launching a recording from a workspace call task
 * (e.g. `Call Brad Standridge - GEMU`) instead of the full checklist wording.
 */
export function callRecordingTitle(
  task: Pick<CallTask, "company" | "title">,
  contact?: Pick<CallContact, "name">
): string {
  const rawCompany = task.company.split(" | ")[0]?.trim() ?? "";
  const rawContact = contact?.name?.trim() ?? "";
  const contactName = /^primary contact$/i.test(rawContact) ? "" : rawContact;

  const company =
    contactName && GENERIC_CALL_BUCKETS.has(rawCompany.toLowerCase())
      ? ""
      : rawCompany;

  const deskMatch = contactName.match(GENERIC_DESK_ROLE);

  if (deskMatch && company) {
    return trimTitleToLength(
      `Call ${company} (${deskMatch[1].toLowerCase()})`,
      80
    );
  }

  if (contactName && company) {
    const contactKey = normalizedTitleKey(contactName);
    const companyKey = normalizedTitleKey(company);
    const firstCompanyWord = firstSignificantWord(company);

    const sameOrg =
      (companyKey && contactKey.includes(companyKey)) ||
      (firstCompanyWord &&
        firstCompanyWord === firstSignificantWord(contactName));

    if (sameOrg) {
      return trimTitleToLength(`Call ${contactName}`, 80);
    }

    if (contactKey && companyKey.includes(contactKey)) {
      return trimTitleToLength(`Call ${company}`, 80);
    }

    return trimTitleToLength(`Call ${contactName} - ${company}`, 80);
  }

  if (contactName) {
    return trimTitleToLength(`Call ${contactName}`, 80);
  }

  if (company) {
    return trimTitleToLength(`Call ${company}`, 80);
  }

  return trimTitleToLength(task.title, 60) || "Phone call";
}
