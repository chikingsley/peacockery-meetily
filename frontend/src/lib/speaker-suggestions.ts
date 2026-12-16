import type {
  CalendarEvent,
  CalendarPerson,
  OutlookContact,
  VoiceprintSpeakerItem,
} from "@/types/voice";

export interface SpeakerContactMetadata {
  display_name: string;
  email: string | null;
  company: string | null;
  phone: string | null;
  contact_ref: string | null;
}

export interface SpeakerSuggestion {
  name: string;
  isMe?: boolean;
  badge?: string;
  subtitle?: string;
  searchText?: string;
  contact?: SpeakerContactMetadata;
}

export interface VoiceprintHint {
  label: string;
  candidate_name: string;
  score: number;
  reason: string;
}

export interface SpeakerSuggestionGroups {
  /** User's own name + meeting respondents / call contact + voiceprint hints. */
  people: SpeakerSuggestion[];
  /** Other speaker labels already present in the transcript (for merging). */
  transcript: SpeakerSuggestion[];
  /** Enrolled cloud/local voiceprint speakers across the full gallery. */
  voiceprints: SpeakerSuggestion[];
  /** Directory/Outlook contacts available for 1-click linking. */
  contacts: SpeakerSuggestion[];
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
  voiceprintSpeakers?: VoiceprintSpeakerItem[];
  directoryContacts?: OutlookContact[];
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

  // Handle Outlook entries cut off mid-tag (e.g. "Watson Tseng （AcmeCorp").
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
 * (e.g. `meLabel = "Alex"` and Outlook entry `"Alexander Rivera"` / `alex.rivera...@...`),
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

  // Exact first-name match (e.g. "Alex" vs "Alex Rivera") when unambiguous in this meeting.
  if (firstWord === meFirst && (firstWordCounts.get(firstWord) ?? 0) === 1) {
    return true;
  }

  // Nickname/prefix match confirmed by an exact email local-part token
  // (e.g. "Alex" + "Alexander Rivera" + "alex.rivera.00018@acme.example").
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
  tryAdd: (raw: string | null | undefined) => string | null,
  seenEmails: Set<string>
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
      const email = person.email.trim().toLowerCase();

      if (email) {
        seenEmails.add(email);
      }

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

function formatContactSubtitle(
  company: string | null | undefined,
  email: string | null | undefined
): string | undefined {
  const parts = [company?.trim(), email?.trim()].filter(
    (part): part is string => Boolean(part)
  );

  return parts.length > 0 ? parts.join(" · ") : undefined;
}

function addVoiceprintSpeakerSuggestions(
  input: SpeakerSuggestionInput,
  tryAdd: (raw: string | null | undefined) => string | null,
  seenEmailsWithoutRef: Set<string>,
  seenContactRefs: Set<string>
): SpeakerSuggestion[] {
  const voiceprints: SpeakerSuggestion[] = [];
  const normalizedSelfEmail = input.selfEmail?.trim().toLowerCase() ?? "";

  const meIsCustom =
    Boolean(input.meLabel?.trim()) &&
    input.meLabel?.trim().toLowerCase() !== "me";

  for (const speaker of input.voiceprintSpeakers ?? []) {
    if (isGenericSpeakerLabel(speaker.display_name, input.themLabel)) {
      continue;
    }

    const emailKey = speaker.email?.trim().toLowerCase() ?? "";
    const contactRefKey = speaker.contact_ref?.trim() ?? "";

    if (meIsCustom && normalizedSelfEmail && emailKey === normalizedSelfEmail) {
      continue;
    }

    const added = tryAdd(speaker.display_name);

    if (contactRefKey) {
      seenContactRefs.add(contactRefKey);
    } else if (emailKey) {
      seenEmailsWithoutRef.add(emailKey);
    }

    if (!added) {
      continue;
    }

    const subtitle = formatContactSubtitle(speaker.company, speaker.email);

    const searchParts = [
      added,
      ...speaker.aliases,
      speaker.company,
      speaker.email,
      speaker.phone,
    ].filter((part): part is string => Boolean(part?.trim()));

    const suggestion: SpeakerSuggestion = { name: added };

    if (speaker.sample_count > 0) {
      suggestion.badge = `${speaker.sample_count} ${speaker.sample_count === 1 ? "sample" : "samples"}`;
    }

    if (subtitle) {
      suggestion.subtitle = subtitle;
    }

    if (searchParts.length > 1) {
      suggestion.searchText = searchParts.join(" ");
    }

    voiceprints.push(suggestion);
  }

  return voiceprints;
}

function addDirectoryContactSuggestions(
  input: SpeakerSuggestionInput,
  currentKey: string,
  seen: Set<string>,
  seenEmailsWithoutRef: Set<string>,
  seenContactRefs: Set<string>
): SpeakerSuggestion[] {
  const contacts: SpeakerSuggestion[] = [];
  const seenEmailsAll = new Set<string>(seenEmailsWithoutRef);
  const normalizedSelfEmail = input.selfEmail?.trim().toLowerCase() ?? "";

  const meIsCustom =
    Boolean(input.meLabel?.trim()) &&
    input.meLabel?.trim().toLowerCase() !== "me";

  for (const contact of input.directoryContacts ?? []) {
    const cleaned = cleanParticipantName(contact.display_name);

    if (!cleaned) {
      continue;
    }

    const nameKey = cleaned.toLowerCase();

    if (nameKey === currentKey) {
      continue;
    }

    // Contact IDs / contact_ref are exact case-sensitive identifiers.
    // Never collapse two contacts that have distinct non-empty case-sensitive IDs even if they share an email.
    // Only fall back to lowercase email deduplication when at least one record has no contact_ref.
    const emailKey = contact.email?.trim().toLowerCase() ?? "";
    const contactRefKey = contact.contact_ref?.trim() ?? "";

    if (meIsCustom && normalizedSelfEmail && emailKey === normalizedSelfEmail) {
      continue;
    }

    if (contactRefKey) {
      if (seenContactRefs.has(contactRefKey)) {
        continue;
      }

      if (emailKey && seenEmailsWithoutRef.has(emailKey)) {
        continue;
      }
    } else if (emailKey) {
      if (seenEmailsAll.has(emailKey)) {
        continue;
      }
    } else if (seen.has(nameKey)) {
      // Only deduplicate by display name when no stable contact identifier or email is present.
      continue;
    }

    seen.add(nameKey);

    if (contactRefKey) {
      seenContactRefs.add(contactRefKey);

      if (emailKey) {
        seenEmailsAll.add(emailKey);
      }
    } else if (emailKey) {
      seenEmailsAll.add(emailKey);
      seenEmailsWithoutRef.add(emailKey);
    }

    const subtitle = formatContactSubtitle(contact.company, contact.email);

    const searchParts = [
      cleaned,
      contact.display_name,
      contact.company,
      contact.email,
      contact.phone,
    ].filter((part): part is string => Boolean(part?.trim()));

    const suggestion: SpeakerSuggestion = {
      contact: {
        company: contact.company,
        contact_ref: contact.contact_ref,
        display_name: cleaned,
        email: contact.email,
        phone: contact.phone,
      },
      name: cleaned,
    };

    if (subtitle) {
      suggestion.subtitle = subtitle;
    }

    if (searchParts.length > 1) {
      suggestion.searchText = searchParts.join(" ");
    }

    contacts.push(suggestion);
  }

  return contacts;
}

/** Filter all suggestion groups across name, aliases, company, and email without truncating matches. */
export function filterSpeakerSuggestions(
  groups: SpeakerSuggestionGroups,
  rawQuery: string,
  currentSpeaker?: string | null
): SpeakerSuggestionGroups {
  const trimmed = rawQuery.trim();
  const currentNorm = currentSpeaker?.trim().toLowerCase() ?? "";

  if (!trimmed || (currentNorm && trimmed.toLowerCase() === currentNorm)) {
    return groups;
  }

  const tokens = trimmed
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length > 0);

  if (tokens.length === 0) {
    return groups;
  }

  const matches = (item: SpeakerSuggestion): boolean => {
    const haystack = [item.name, item.subtitle ?? "", item.searchText ?? ""]
      .join(" ")
      .toLowerCase();

    return tokens.every((token) => haystack.includes(token));
  };

  return {
    contacts: groups.contacts.filter(matches),
    people: groups.people.filter(matches),
    transcript: groups.transcript.filter(matches),
    voiceprints: groups.voiceprints.filter(matches),
  };
}

/** Build deduplicated quick-pick speaker rename suggestions across all ranked sources. */
export function buildSpeakerSuggestions(
  input: SpeakerSuggestionInput
): SpeakerSuggestionGroups {
  const currentKey = (input.currentSpeaker?.trim() ?? "").toLowerCase();
  const seen = new Set<string>();
  const seenEmailsWithoutRef = new Set<string>();
  const seenContactRefs = new Set<string>();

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

  const people = addParticipantSuggestions(input, tryAdd, seenEmailsWithoutRef);
  const transcript = addTranscriptSuggestions(input, tryAdd);

  const voiceprints = addVoiceprintSpeakerSuggestions(
    input,
    tryAdd,
    seenEmailsWithoutRef,
    seenContactRefs
  );

  const contacts = addDirectoryContactSuggestions(
    input,
    currentKey,
    seen,
    seenEmailsWithoutRef,
    seenContactRefs
  );

  return { contacts, people, transcript, voiceprints };
}
