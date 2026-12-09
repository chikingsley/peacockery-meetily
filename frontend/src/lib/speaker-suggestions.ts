import type { CalendarEvent, CalendarPerson } from "@/types/voice";

export interface SpeakerSuggestion {
  name: string;
  isMe?: boolean;
  badge?: string;
}

export interface VoiceprintHint {
  label: string;
  candidate_name: string;
  score: number;
  reason: string;
}

export interface SpeakerSuggestionGroups {
  /** User's own name + meeting respondents / call contact. */
  people: SpeakerSuggestion[];
  /** Other speaker labels already present in the transcript (for merging). */
  transcript: SpeakerSuggestion[];
}

export interface SpeakerSuggestionInput {
  currentSpeaker: string | null;
  meLabel?: string | null;
  themLabel?: string | null;
  /** Connected Outlook account email, used to avoid duplicating the user's own calendar entry. */
  selfEmail?: string | null;
  calendarEvents?: CalendarEvent[];
  contactName?: string | null;
  existingSpeakers?: string[];
  voiceprintSuggestions?: VoiceprintHint[];
}

const CREDENTIAL_OR_CORP_SUFFIX =
  /^(?:jr\.?|sr\.?|ii|iii|iv|v|phd|ph\.d\.?|md|m\.d\.?|pe|p\.e\.?|cpa|esq\.?|inc\.?|llc|ltd\.?|corp\.?|co\.?)$/i;

const GENERIC_SPEAKER_LABEL = /^(?:Speaker|Them|Local speaker)\s+\d+$/i;

function stripTrailingOrgTags(value: string): string {
  let result = value;

  while (/\s*[(\uFF08][^()\uFF08\uFF09]*[)\uFF09]\s*$/.test(result)) {
    result = result
      .replace(/\s*[(\uFF08][^()\uFF08\uFF09]*[)\uFF09]\s*$/, "")
      .trim();
  }

  // Handle Outlook entries cut off mid-tag (e.g. "Watson Tseng （Cicahuntek").
  const unclosed = result.match(/^(.+?)\s*[(\uFF08][^()\uFF08\uFF09]+$/);

  if (unclosed?.[1]?.trim()) {
    result = unclosed[1].trim();
  }

  return result;
}

function flipLastFirst(value: string): string {
  const commaIndex = value.indexOf(",");

  if (commaIndex === -1 || value.includes(",", commaIndex + 1)) {
    return value;
  }

  const left = value.slice(0, commaIndex).trim();
  const right = value.slice(commaIndex + 1).trim();

  if (!left || !right || CREDENTIAL_OR_CORP_SUFFIX.test(right)) {
    return value;
  }

  return `${right} ${left}`;
}

/** Normalize an Outlook / contact display name for speaker quick-pick chips. */
export function cleanParticipantName(raw: string): string | null {
  const collapsed = raw.trim().replaceAll(/\s+/g, " ");

  if (!collapsed || collapsed.includes("@")) {
    return null;
  }

  const cleaned = flipLastFirst(stripTrailingOrgTags(collapsed))
    .trim()
    .replaceAll(/\s+/g, " ");

  if (!cleaned || cleaned.length > 60 || !/\p{L}/u.test(cleaned)) {
    return null;
  }

  return cleaned;
}

/** True for automatic diarization labels or configured generic labels rather than real names. */
export function isGenericSpeakerLabel(
  label: string,
  themLabel?: string | null
): boolean {
  const trimmed = label.trim();

  if (!trimmed) {
    return true;
  }

  if (
    trimmed === "Me" ||
    trimmed === "Them" ||
    trimmed === "Local speaker" ||
    trimmed === "Automated operator" ||
    GENERIC_SPEAKER_LABEL.test(trimmed)
  ) {
    return true;
  }

  const customThem = themLabel?.trim();

  return !!customThem && trimmed === customThem;
}

/** Resolve relevant calendar event(s) for a meeting via context, brief key, or timestamp overlap. */
export function calendarEventsForMeeting(params: {
  calendarEvent?: CalendarEvent | null;
  briefKey?: string | null;
  contactName?: string | null;
  snapshotEvents?: CalendarEvent[] | null;
  timestampMs?: number | null;
}): CalendarEvent[] {
  if (params.calendarEvent) {
    return [params.calendarEvent];
  }

  const events = params.snapshotEvents ?? [];

  if (params.briefKey?.startsWith("event:")) {
    const matched = events.find((e) => `event:${e.id}` === params.briefKey);

    return matched ? [matched] : [];
  }

  const ts = params.timestampMs;

  if (
    params.contactName ||
    params.briefKey?.startsWith("task:") ||
    ts === null ||
    ts === undefined ||
    !Number.isFinite(ts) ||
    events.length === 0
  ) {
    return [];
  }

  return events.filter((e) => {
    const start = Date.parse(e.start);
    const end = Date.parse(e.end);

    return (
      Number.isFinite(start) &&
      Number.isFinite(end) &&
      ts >= start - 10 * 60_000 &&
      ts <= end
    );
  });
}

function emailLocalTokens(email: string): string[] {
  const atIndex = email.indexOf("@");

  const local = (atIndex === -1 ? email : email.slice(0, atIndex))
    .trim()
    .toLowerCase();

  return local ? local.split(/[._+-]+/).filter(Boolean) : [];
}

/**
 * True when a calendar participant represents the same person as a custom `meLabel`
 * (e.g. `meLabel = "Chi"` and Outlook entry `"Chibuzor Ejimofor"` / `chi.ejimofor...@...`),
 * so the rename picker does not offer the user twice under two different names.
 */
function isCalendarSelfDuplicate(
  person: CalendarPerson,
  cleanedName: string,
  meLabel: string | null | undefined,
  selfEmail: string | null | undefined,
  firstWordCounts: Map<string, number>
): boolean {
  const meNorm = meLabel?.trim().toLowerCase() ?? "";

  if (!meNorm || meNorm === "me") {
    return false;
  }

  const personEmail = person.email.trim().toLowerCase();
  const normalizedSelfEmail = selfEmail?.trim().toLowerCase() ?? "";

  if (
    normalizedSelfEmail &&
    personEmail &&
    personEmail === normalizedSelfEmail
  ) {
    return true;
  }

  if (meNorm.length < 2) {
    return false;
  }

  const firstWord =
    cleanedName
      .toLowerCase()
      .split(/\s+/)
      .find((part) => part.length > 0) ?? "";

  const meFirst = meNorm.split(/\s+/)[0] ?? "";

  if (!firstWord) {
    return false;
  }

  // Exact first-name match (e.g. "Chi" vs "Chi Ejimofor") when unambiguous in this meeting.
  if (firstWord === meFirst && (firstWordCounts.get(firstWord) ?? 0) === 1) {
    return true;
  }

  // Nickname/prefix match confirmed by an exact email local-part token
  // (e.g. "Chi" + "Chibuzor Ejimofor" + "chi.ejimofor.00018@cicahuntek.us").
  const prefixMatch =
    firstWord.startsWith(meFirst) || meFirst.startsWith(firstWord);

  if (prefixMatch && personEmail) {
    const tokens = emailLocalTokens(personEmail);

    if (tokens.includes(meFirst)) {
      return true;
    }
  }

  return false;
}

function addParticipantSuggestions(
  input: SpeakerSuggestionInput,
  tryAdd: (raw: string | null | undefined) => string | null
): SpeakerSuggestion[] {
  const people: SpeakerSuggestion[] = [];

  const currentLabel = input.currentSpeaker?.trim().toLowerCase() ?? "";

  if (currentLabel && input.voiceprintSuggestions?.length) {
    for (const hint of input.voiceprintSuggestions) {
      if (hint.label.trim().toLowerCase() !== currentLabel) {
        continue;
      }

      const added = tryAdd(hint.candidate_name);

      if (added) {
        const badge =
          hint.reason === "voiceprint" && hint.score > 0
            ? `${Math.round(hint.score * 100)}% voice`
            : "Likely";

        people.push({ badge, name: added });
      }
    }
  }

  const me = tryAdd(input.meLabel);

  if (me) {
    people.push({ isMe: true, name: me });
  }

  const contactRaw = input.contactName?.trim();

  if (contactRaw && contactRaw.toLowerCase() !== "primary contact") {
    const contact = tryAdd(cleanParticipantName(contactRaw));

    if (contact) {
      people.push({ name: contact });
    }
  }

  const rawParticipants: { person: CalendarPerson; cleaned: string }[] = [];
  const firstWordCounts = new Map<string, number>();
  const countedIdentities = new Set<string>();

  for (const event of input.calendarEvents ?? []) {
    const candidates = event.organizer
      ? [event.organizer, ...event.invitees]
      : event.invitees;

    for (const person of candidates) {
      const cleaned = cleanParticipantName(person.name);

      if (!cleaned) {
        continue;
      }

      rawParticipants.push({ cleaned, person });

      const identityKey =
        person.email.trim().toLowerCase() || cleaned.toLowerCase();

      if (!countedIdentities.has(identityKey)) {
        countedIdentities.add(identityKey);
        const firstWord = cleaned.toLowerCase().split(/\s+/)[0] ?? "";

        if (firstWord) {
          firstWordCounts.set(
            firstWord,
            (firstWordCounts.get(firstWord) ?? 0) + 1
          );
        }
      }
    }
  }

  for (const { person, cleaned } of rawParticipants) {
    if (
      isCalendarSelfDuplicate(
        person,
        cleaned,
        input.meLabel,
        input.selfEmail,
        firstWordCounts
      )
    ) {
      continue;
    }

    const added = tryAdd(cleaned);

    if (added) {
      people.push({ name: added });
    }
  }

  return people;
}

function addTranscriptSuggestions(
  input: SpeakerSuggestionInput,
  tryAdd: (raw: string | null | undefined) => string | null
): SpeakerSuggestion[] {
  const transcript: SpeakerSuggestion[] = [];
  const existing = input.existingSpeakers ?? [];

  for (const label of existing) {
    if (!isGenericSpeakerLabel(label, input.themLabel)) {
      const added = tryAdd(label);

      if (added) {
        transcript.push({ name: added });
      }
    }
  }

  for (const label of [...existing, input.themLabel]) {
    if (label && isGenericSpeakerLabel(label, input.themLabel)) {
      const added = tryAdd(label);

      if (added) {
        transcript.push({ name: added });
      }
    }
  }

  return transcript;
}

/** Build deduplicated quick-pick speaker rename suggestions grouped by people vs transcript labels. */
export function buildSpeakerSuggestions(
  input: SpeakerSuggestionInput
): SpeakerSuggestionGroups {
  const currentKey = (input.currentSpeaker?.trim() ?? "").toLowerCase();
  const seen = new Set<string>();

  const tryAdd = (raw: string | null | undefined): string | null => {
    const trimmed = raw?.trim();

    if (!trimmed) {
      return null;
    }

    const key = trimmed.toLowerCase();

    if (key === currentKey || seen.has(key)) {
      return null;
    }

    seen.add(key);

    return trimmed;
  };

  const people = addParticipantSuggestions(input, tryAdd);
  const transcript = addTranscriptSuggestions(input, tryAdd);

  return { people, transcript };
}
