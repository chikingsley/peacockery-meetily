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
  sampleCount?: number;
  contact?: SpeakerContactMetadata;
}

interface VoiceprintHint {
  label: string;
  candidate_name: string;
  score: number;
  reason: string;
}

export interface SpeakerSuggestionGroups {
  /** User's own name + unassigned meeting attendees / call contact + voiceprint hints. */
  people: SpeakerSuggestion[];
  /** Meeting-relevant voiceprints and contacts surfaced from title, prep notes, or domains. */
  related: SpeakerSuggestion[];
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
  meetingTitle?: string | null;
  prepNotes?: string | null;
  calendarEvents?: CalendarEvent[];
  contactName?: string | null;
  existingSpeakers?: string[];
  voiceprintSuggestions?: VoiceprintHint[];
  voiceprintSpeakers?: VoiceprintSpeakerItem[];
  directoryContacts?: OutlookContact[];
}

interface DirectoryIndexes {
  contactsByEmail: Map<string, OutlookContact[]>;
  contactsByRef: Map<string, OutlookContact>;
  vpByEmail: Map<string, VoiceprintSpeakerItem[]>;
  vpByName: Map<string, VoiceprintSpeakerItem[]>;
}

interface RelatedCandidate {
  suggestion: SpeakerSuggestion;
  emails: string[];
  companies: string[];
  names: string[];
  isVoiceprint: boolean;
  sampleCount: number;
}

interface CalendarParticipantEntry {
  person: CalendarPerson;
  cleaned: string;
  emailKey: string;
}

interface CalendarParticipantsIndex {
  rawParticipants: CalendarParticipantEntry[];
  firstWordCounts: Map<string, number>;
}

interface DeduplicatedNameEntries {
  distinctEmailEntries: CalendarParticipantEntry[];
  emptyEmailCount: number;
}

interface ParticipantSuggestionsResult {
  people: SpeakerSuggestion[];
  assignedParticipants: SpeakerSuggestion[];
}

interface MeetingSignals {
  externalDomains: Set<string>;
  selfDomain: string | null;
  isInternalOnlyMeeting: boolean;
  meetingContext: string;
}

const CREDENTIAL_OR_CORP_SUFFIX =
  /^(?:jr\.?|sr\.?|ii|iii|iv|v|phd|ph\.d\.?|md|m\.d\.?|pe|p\.e\.?|cpa|esq\.?|inc\.?|llc|ltd\.?|corp\.?|co\.?)$/i;

const GENERIC_SPEAKER_LABEL = /^(?:Speaker|Them|Local speaker)\s+\d+$/i;

const CONSUMER_EMAIL_DOMAINS = new Set([
  "gmail.com",
  "googlemail.com",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "msn.com",
  "yahoo.com",
  "ymail.com",
  "icloud.com",
  "me.com",
  "mac.com",
  "proton.me",
  "protonmail.com",
  "pm.me",
  "aol.com",
  "comcast.net",
  "verizon.net",
  "att.net",
  "fastmail.com",
  "hey.com",
  "zoho.com",
]);

const GENERIC_MAILBOX_LOCAL_PARTS = new Set([
  "support",
  "help",
  "helpdesk",
  "info",
  "sales",
  "service",
  "services",
  "service-general",
  "customer",
  "customerservice",
  "custserv",
  "billing",
  "accounting",
  "accounts",
  "ap",
  "ar",
  "orders",
  "order",
  "quotes",
  "rfq",
  "noreply",
  "no-reply",
  "donotreply",
  "notifications",
  "alerts",
  "admin",
  "webmaster",
  "contact",
  "general",
  "office",
  "reception",
  "hr",
  "careers",
  "jobs",
  "legal",
  "privacy",
  "security",
  "marketing",
  "press",
  "media",
  "mailer",
  "postmaster",
  "techsupport",
  "technicalsupport",
]);

const GENERIC_MAILBOX_NAME_RE =
  /(?<![\p{L}\p{M}\p{N}])(?:customer\s+(?:service|support|care)|technical\s+support|tech\s+support|help\s*desk|accounts?\s+(?:payable|receivable)|billing|order\s+desk|no[\s-]*reply|do\s+not\s+reply|sales\s+(?:team|dept|department|support)|support\s+team)(?![\p{L}\p{M}\p{N}])/iu;

const CJK_SCRIPT_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

const SINGLE_TRAILING_CORP_SUFFIX_RE =
  /[\s,.-]+(?:inc|llc|corp|corporation|ltd|co|company|group|usa|us|america|americas|international|solutions|services|systems|technologies|technology)\.?\s*$/i;

const CORPORATE_SUFFIX_WORDS = new Set([
  "inc",
  "llc",
  "corp",
  "corporation",
  "ltd",
  "co",
  "company",
  "group",
  "usa",
  "us",
  "america",
  "americas",
  "international",
  "solutions",
  "services",
  "systems",
  "technologies",
  "technology",
]);

const GENERIC_COMPANY_STOPWORDS = new Set([
  "home",
  "work",
  "self",
  "none",
  "other",
  "team",
  "call",
  "meeting",
  "client",
  "vendor",
  "supplier",
  "project",
  "general",
  "internal",
  "external",
]);

const MAX_RELATED_SUGGESTIONS = 5;
const PREP_NOTES_SCAN_LIMIT = 16_000;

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

function extractEmailDomain(email: string | null | undefined): string | null {
  const normalized = email?.trim().toLowerCase() ?? "";
  const atIndex = normalized.lastIndexOf("@");

  if (atIndex <= 0 || atIndex === normalized.length - 1) {
    return null;
  }

  const domain = normalized.slice(atIndex + 1).trim();

  return domain.includes(".") ? domain : null;
}

function extractNonGenericDomain(
  email: string | null | undefined
): string | null {
  const domain = extractEmailDomain(email);

  if (!domain || CONSUMER_EMAIL_DOMAINS.has(domain)) {
    return null;
  }

  return domain;
}

function isGenericMailboxEmail(email: string): boolean {
  const normalized = email.trim().toLowerCase();
  const atIndex = normalized.indexOf("@");

  if (atIndex <= 0) {
    return false;
  }

  const local = normalized.slice(0, atIndex);

  if (GENERIC_MAILBOX_LOCAL_PARTS.has(local)) {
    return true;
  }

  const plusBase = local.split("+")[0] ?? local;

  if (!plusBase) {
    return false;
  }

  const plusBaseNoDigits = plusBase.replace(/\d+$/, "");

  if (
    GENERIC_MAILBOX_LOCAL_PARTS.has(plusBase) ||
    (plusBaseNoDigits && GENERIC_MAILBOX_LOCAL_PARTS.has(plusBaseNoDigits))
  ) {
    return true;
  }

  const collapsed = plusBase.replaceAll(/[._-]+/g, "");
  const collapsedNoDigits = collapsed.replace(/\d+$/, "");

  if (
    (collapsed.length >= 4 && GENERIC_MAILBOX_LOCAL_PARTS.has(collapsed)) ||
    (collapsedNoDigits.length >= 4 &&
      GENERIC_MAILBOX_LOCAL_PARTS.has(collapsedNoDigits))
  ) {
    return true;
  }

  const tokens = plusBase.split(/[._-]+/).filter(Boolean);

  for (const token of tokens) {
    const tokenBase = token.replace(/\d+$/, "");

    if (tokenBase.length >= 3 && GENERIC_MAILBOX_LOCAL_PARTS.has(tokenBase)) {
      return true;
    }
  }

  const leadingToken = (tokens[0] ?? "").replace(/\d+$/, "");

  return (
    leadingToken.length >= 2 &&
    tokens.length >= 2 &&
    GENERIC_MAILBOX_LOCAL_PARTS.has(leadingToken)
  );
}

function isGenericMailbox(emails: string[], names: string[]): boolean {
  if (emails.some((email) => isGenericMailboxEmail(email))) {
    return true;
  }

  return names.some((name) => GENERIC_MAILBOX_NAME_RE.test(name));
}

function isCjkFullName(normalized: string): boolean {
  const chars = [...normalized.replaceAll(/\s+/g, "")];

  return chars.length >= 2 && chars.every((ch) => CJK_SCRIPT_RE.test(ch));
}

function isFullNameMentionCandidate(normalized: string): boolean {
  if (isCjkFullName(normalized)) {
    return true;
  }

  const words = normalized.split(" ").filter(Boolean);

  if (words.length >= 2 && normalized.length >= 5) {
    return true;
  }

  const hyphenParts = normalized.split(/[\s-]+/).filter(Boolean);

  return (
    hyphenParts.length >= 2 &&
    normalized.length >= 5 &&
    hyphenParts.every((part) => [...part].length >= 2)
  );
}

function normalizeCoreCompanyName(
  company: string | null | undefined
): string | null {
  const raw = company?.trim().replaceAll(/\s+/g, " ") ?? "";

  if (!raw) {
    return null;
  }

  let current = raw;

  while (SINGLE_TRAILING_CORP_SUFFIX_RE.test(current)) {
    const next = current.replace(SINGLE_TRAILING_CORP_SUFFIX_RE, "").trim();

    if (!next || next === current) {
      break;
    }

    current = next;
  }

  const core = current
    .replaceAll(/^[\s,.-]+|[\s,.-]+$/g, "")
    .replaceAll(/\s+/g, " ")
    .normalize("NFC")
    .toLowerCase();

  const hasLetter = /\p{L}/u.test(core);
  const hasSymbol = /[^\p{L}\p{M}\p{N}\s]/u.test(core);
  const isCjkCore = CJK_SCRIPT_RE.test(core);
  const minLength = hasSymbol || isCjkCore ? 2 : 4;

  if (
    !hasLetter ||
    [...core].length < minLength ||
    GENERIC_COMPANY_STOPWORDS.has(core) ||
    CORPORATE_SUFFIX_WORDS.has(core)
  ) {
    return null;
  }

  return core;
}

function escapeRegExp(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function containsWholePhrase(
  normalizedContext: string,
  normalizedPhrase: string
): boolean {
  const context = normalizedContext.normalize("NFC");
  const phrase = normalizedPhrase.normalize("NFC");

  if (!context || !phrase || !context.includes(phrase)) {
    return false;
  }

  const chars = [...phrase];
  const firstChar = chars[0] ?? "";
  const lastChar = chars.at(-1) ?? "";
  const isDottedAbbreviation = phrase.includes(".");

  const leftBoundary = CJK_SCRIPT_RE.test(firstChar)
    ? ""
    : isDottedAbbreviation && /[\p{L}\p{N}]/u.test(firstChar)
      ? "(?<![\\p{L}\\p{M}\\p{N}]|[\\p{L}\\p{N}]\\.)"
      : "(?<![\\p{L}\\p{M}\\p{N}])";

  const rightBoundary = CJK_SCRIPT_RE.test(lastChar)
    ? ""
    : isDottedAbbreviation && /[\p{L}\p{N}]/u.test(lastChar)
      ? "(?![\\p{L}\\p{M}\\p{N}]|\\.[\\p{L}\\p{N}])"
      : "(?![\\p{L}\\p{M}\\p{N}])";

  const pattern = new RegExp(
    `${leftBoundary}${escapeRegExp(phrase)}${rightBoundary}`,
    "u"
  );

  return pattern.test(context);
}

function buildSearchText(
  parts: (string | null | undefined)[]
): string | undefined {
  const unique: string[] = [];
  const seenParts = new Set<string>();

  for (const part of parts) {
    const trimmed = part?.trim();

    if (!trimmed) {
      continue;
    }

    const key = trimmed.toLowerCase();

    if (seenParts.has(key)) {
      continue;
    }

    seenParts.add(key);
    unique.push(trimmed);
  }

  return unique.length > 1 ? unique.join(" ") : undefined;
}

function buildDirectoryIndexes(
  input: SpeakerSuggestionInput
): DirectoryIndexes {
  const contactsByEmail = new Map<string, OutlookContact[]>();
  const contactsByRef = new Map<string, OutlookContact>();

  for (const contact of input.directoryContacts ?? []) {
    const refKey = contact.contact_ref?.trim() ?? "";
    const emailKey = contact.email?.trim().toLowerCase() ?? "";

    if (refKey && !contactsByRef.has(refKey)) {
      contactsByRef.set(refKey, contact);
    }

    if (emailKey) {
      const existing = contactsByEmail.get(emailKey) ?? [];

      const alreadySameRef =
        Boolean(refKey) &&
        existing.some((item) => item.contact_ref?.trim() === refKey);

      if (!alreadySameRef) {
        existing.push(contact);
        contactsByEmail.set(emailKey, existing);
      }
    }
  }

  const vpByEmail = new Map<string, VoiceprintSpeakerItem[]>();
  const vpByName = new Map<string, VoiceprintSpeakerItem[]>();

  for (const speaker of input.voiceprintSpeakers ?? []) {
    if (isGenericSpeakerLabel(speaker.display_name, input.themLabel)) {
      continue;
    }

    const emailKey = speaker.email?.trim().toLowerCase() ?? "";
    const nameKey = speaker.display_name.trim().toLowerCase();

    if (emailKey) {
      const existing = vpByEmail.get(emailKey) ?? [];
      existing.push(speaker);
      vpByEmail.set(emailKey, existing);
    }

    if (nameKey) {
      const existing = vpByName.get(nameKey) ?? [];
      existing.push(speaker);
      vpByName.set(nameKey, existing);
    }
  }

  return { contactsByEmail, contactsByRef, vpByEmail, vpByName };
}

function findUnambiguousContactByEmail(
  indexes: DirectoryIndexes,
  emailKey: string
): OutlookContact | null {
  if (!emailKey) {
    return null;
  }

  const matches = indexes.contactsByEmail.get(emailKey);

  return matches && matches.length === 1 ? (matches[0] ?? null) : null;
}

function findUnambiguousVpByEmail(
  indexes: DirectoryIndexes,
  emailKey: string
): VoiceprintSpeakerItem | null {
  if (!emailKey) {
    return null;
  }

  const matches = indexes.vpByEmail.get(emailKey);

  return matches && matches.length === 1 ? (matches[0] ?? null) : null;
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

function formatContactSubtitle(
  company: string | null | undefined,
  email: string | null | undefined
): string | undefined {
  const parts = [company?.trim(), email?.trim()].filter(
    (part): part is string => Boolean(part)
  );

  return parts.length > 0 ? parts.join(" · ") : undefined;
}

function findMatchingVoiceprintForParticipant(
  name: string,
  emailKey: string,
  indexes: DirectoryIndexes,
  allowNameFallback = true
): VoiceprintSpeakerItem | null {
  const vpByEmail = findUnambiguousVpByEmail(indexes, emailKey);

  if (vpByEmail) {
    return vpByEmail;
  }

  if (!allowNameFallback) {
    return null;
  }

  const nameMatches = indexes.vpByName.get(name.toLowerCase());

  if (!nameMatches || nameMatches.length !== 1) {
    return null;
  }

  const [vpByNameCandidate] = nameMatches;

  if (!vpByNameCandidate) {
    return null;
  }

  const vpNameEmail = vpByNameCandidate.email?.trim().toLowerCase() ?? "";

  if (!emailKey || !vpNameEmail || vpNameEmail === emailKey) {
    return vpByNameCandidate;
  }

  return null;
}

function recordParticipantContactMatch(params: {
  name: string;
  emailKey: string;
  matchedContact: OutlookContact | null;
  indexes: DirectoryIndexes;
  suggestion: SpeakerSuggestion;
  seenEmailsAll: Set<string>;
  seenEmailsWithoutRef: Set<string>;
  seenContactRefs: Set<string>;
}): void {
  const {
    name,
    emailKey,
    matchedContact,
    indexes,
    suggestion,
    seenEmailsAll,
    seenEmailsWithoutRef,
    seenContactRefs,
  } = params;

  if (!matchedContact) {
    if (
      emailKey &&
      (indexes.contactsByEmail.get(emailKey)?.length ?? 0) === 0
    ) {
      seenEmailsAll.add(emailKey);
      seenEmailsWithoutRef.add(emailKey);
    }

    return;
  }

  suggestion.contact = {
    company: matchedContact.company,
    contact_ref: matchedContact.contact_ref,
    display_name: name,
    email: matchedContact.email,
    phone: matchedContact.phone,
  };

  const subtitle = formatContactSubtitle(
    matchedContact.company,
    matchedContact.email
  );

  if (subtitle) {
    suggestion.subtitle = subtitle;
  }

  const matchedRef = matchedContact.contact_ref?.trim() ?? "";

  if (matchedRef) {
    seenContactRefs.add(matchedRef);

    if (emailKey) {
      seenEmailsAll.add(emailKey);
    }
  } else if (emailKey) {
    seenEmailsAll.add(emailKey);
    seenEmailsWithoutRef.add(emailKey);
  }
}

function recordParticipantVoiceprintMatch(params: {
  matchedVp: VoiceprintSpeakerItem | null;
  suggestion: SpeakerSuggestion;
  seenContactRefs: Set<string>;
  consumedVoiceprints: Set<VoiceprintSpeakerItem>;
}): void {
  const { matchedVp, suggestion, seenContactRefs, consumedVoiceprints } =
    params;

  if (!matchedVp) {
    return;
  }

  consumedVoiceprints.add(matchedVp);

  if (matchedVp.sample_count > 0) {
    suggestion.sampleCount = matchedVp.sample_count;
  }

  if (!suggestion.subtitle) {
    const vpSubtitle = formatContactSubtitle(
      matchedVp.company,
      matchedVp.email
    );

    if (vpSubtitle) {
      suggestion.subtitle = vpSubtitle;
    }
  }

  const vpRef = matchedVp.contact_ref?.trim() ?? "";

  if (vpRef) {
    seenContactRefs.add(vpRef);
  }
}

function enrichParticipantSuggestion(params: {
  name: string;
  rawEmail: string;
  indexes: DirectoryIndexes;
  seenEmailsAll: Set<string>;
  seenEmailsWithoutRef: Set<string>;
  seenContactRefs: Set<string>;
  consumedVoiceprints: Set<VoiceprintSpeakerItem>;
  allowNameFallback?: boolean;
  includeContactMetadata?: boolean;
  fallbackEmailSubtitle?: boolean;
  base?: Partial<SpeakerSuggestion>;
}): SpeakerSuggestion {
  const {
    name,
    rawEmail,
    indexes,
    seenEmailsAll,
    seenEmailsWithoutRef,
    seenContactRefs,
    consumedVoiceprints,
    allowNameFallback = true,
    includeContactMetadata = true,
    fallbackEmailSubtitle = false,
    base,
  } = params;

  const emailKey = rawEmail.trim().toLowerCase();
  const matchedContact = findUnambiguousContactByEmail(indexes, emailKey);

  const matchedVp = findMatchingVoiceprintForParticipant(
    name,
    emailKey,
    indexes,
    allowNameFallback
  );

  const suggestion: SpeakerSuggestion = { ...base, name };

  recordParticipantContactMatch({
    emailKey,
    indexes,
    matchedContact,
    name,
    seenContactRefs,
    seenEmailsAll,
    seenEmailsWithoutRef,
    suggestion,
  });

  if (!includeContactMetadata) {
    delete suggestion.contact;
  }

  recordParticipantVoiceprintMatch({
    consumedVoiceprints,
    matchedVp,
    seenContactRefs,
    suggestion,
  });

  if (fallbackEmailSubtitle && !suggestion.subtitle && rawEmail.trim()) {
    suggestion.subtitle = rawEmail.trim();
  }

  const searchText = buildSearchText([
    name,
    rawEmail,
    matchedContact?.display_name,
    matchedContact?.company,
    matchedContact?.email,
    matchedContact?.phone,
    matchedVp?.display_name,
    ...(matchedVp?.aliases ?? []),
    matchedVp?.company,
    matchedVp?.email,
    matchedVp?.phone,
  ]);

  if (searchText) {
    suggestion.searchText = searchText;
  }

  return suggestion;
}

function collectCalendarParticipants(
  calendarEvents: CalendarEvent[]
): CalendarParticipantsIndex {
  const rawParticipants: CalendarParticipantEntry[] = [];
  const firstWordCounts = new Map<string, number>();
  const countedIdentities = new Set<string>();

  for (const event of calendarEvents) {
    const candidates = event.organizer
      ? [event.organizer, ...event.invitees]
      : event.invitees;

    for (const person of candidates) {
      const cleaned = cleanParticipantName(person.name);

      if (!cleaned) {
        continue;
      }

      const emailKey = person.email.trim().toLowerCase();
      rawParticipants.push({ cleaned, emailKey, person });

      const nameKey = cleaned.toLowerCase();
      const identityKey = emailKey || nameKey;

      if (!countedIdentities.has(identityKey)) {
        countedIdentities.add(identityKey);
        const firstWord = nameKey.split(/\s+/)[0] ?? "";

        if (firstWord) {
          firstWordCounts.set(
            firstWord,
            (firstWordCounts.get(firstWord) ?? 0) + 1
          );
        }
      }
    }
  }

  return { firstWordCounts, rawParticipants };
}

function deduplicateNameEntries(
  entries: CalendarParticipantEntry[]
): DeduplicatedNameEntries {
  const seenEmails = new Set<string>();
  const distinctEmailEntries: CalendarParticipantEntry[] = [];
  let emptyEmailCount = 0;

  for (const entry of entries) {
    if (!entry.emailKey) {
      emptyEmailCount += 1;
      continue;
    }

    if (!seenEmails.has(entry.emailKey)) {
      seenEmails.add(entry.emailKey);
      distinctEmailEntries.push(entry);
    }
  }

  return { distinctEmailEntries, emptyEmailCount };
}

function addCalendarParticipantGroup(params: {
  nameKey: string;
  entries: CalendarParticipantEntry[];
  tryAdd: (raw: string | null | undefined) => string | null;
  assignedLabelsByKey: Map<string, string>;
  indexes: DirectoryIndexes;
  seenEmailsAll: Set<string>;
  seenEmailsWithoutRef: Set<string>;
  seenContactRefs: Set<string>;
  consumedVoiceprints: Set<VoiceprintSpeakerItem>;
  people: SpeakerSuggestion[];
  assignedParticipants: SpeakerSuggestion[];
}): void {
  const {
    nameKey,
    entries,
    tryAdd,
    assignedLabelsByKey,
    indexes,
    seenEmailsAll,
    seenEmailsWithoutRef,
    seenContactRefs,
    consumedVoiceprints,
    people,
    assignedParticipants,
  } = params;

  const [primary] = entries;

  if (!primary) {
    return;
  }

  const added = tryAdd(primary.cleaned);

  if (!added) {
    return;
  }

  const { distinctEmailEntries, emptyEmailCount } =
    deduplicateNameEntries(entries);

  const assignedLabel = assignedLabelsByKey.get(nameKey);

  const isSingleUnambiguousEmail =
    distinctEmailEntries.length === 1 && emptyEmailCount === 0;

  const isDistinctMultiEmail =
    distinctEmailEntries.length > 1 && emptyEmailCount === 0;

  if (assignedLabel) {
    // Transcript merge targets are pure label merges: preserve exact existing casing
    // and NEVER carry `.contact` metadata.
    const [singleEntry] = distinctEmailEntries;

    if (isSingleUnambiguousEmail && singleEntry) {
      const suggestion = enrichParticipantSuggestion({
        consumedVoiceprints,
        includeContactMetadata: false,
        indexes,
        name: assignedLabel,
        rawEmail: singleEntry.person.email,
        seenContactRefs,
        seenEmailsAll,
        seenEmailsWithoutRef,
      });

      assignedParticipants.push(suggestion);
    } else {
      assignedParticipants.push({ name: assignedLabel });
    }

    return;
  }

  if (isDistinctMultiEmail) {
    for (const entry of distinctEmailEntries) {
      const suggestion = enrichParticipantSuggestion({
        allowNameFallback: false,
        consumedVoiceprints,
        fallbackEmailSubtitle: true,
        indexes,
        name: added,
        rawEmail: entry.person.email,
        seenContactRefs,
        seenEmailsAll,
        seenEmailsWithoutRef,
      });

      people.push(suggestion);
    }

    return;
  }

  const [singleEntry] = distinctEmailEntries;

  if (isSingleUnambiguousEmail && singleEntry) {
    const suggestion = enrichParticipantSuggestion({
      consumedVoiceprints,
      indexes,
      name: added,
      rawEmail: singleEntry.person.email,
      seenContactRefs,
      seenEmailsAll,
      seenEmailsWithoutRef,
    });

    people.push(suggestion);

    return;
  }

  if (distinctEmailEntries.length === 0 && emptyEmailCount === 1) {
    const suggestion = enrichParticipantSuggestion({
      consumedVoiceprints,
      indexes,
      name: added,
      rawEmail: "",
      seenContactRefs,
      seenEmailsAll,
      seenEmailsWithoutRef,
    });

    people.push(suggestion);

    return;
  }

  // Multiple invitees share this display name without distinct emails for every entry:
  // emit a clean name pick without ambiguous contact or voiceprint metadata.
  people.push({ name: added });
}

function addVoiceprintHintSuggestions(params: {
  hints: VoiceprintHint[] | undefined;
  currentLabel: string;
  meNorm: string;
  groupedByName: Map<string, CalendarParticipantEntry[]>;
  tryAdd: (raw: string | null | undefined) => string | null;
  assignedLabelsByKey: Map<string, string>;
  indexes: DirectoryIndexes;
  seenEmailsAll: Set<string>;
  seenEmailsWithoutRef: Set<string>;
  seenContactRefs: Set<string>;
  consumedVoiceprints: Set<VoiceprintSpeakerItem>;
  people: SpeakerSuggestion[];
}): void {
  const {
    hints,
    currentLabel,
    meNorm,
    groupedByName,
    tryAdd,
    assignedLabelsByKey,
    indexes,
    seenEmailsAll,
    seenEmailsWithoutRef,
    seenContactRefs,
    consumedVoiceprints,
    people,
  } = params;

  if (!currentLabel || !hints?.length) {
    return;
  }

  for (const hint of hints) {
    if (hint.label.trim().toLowerCase() !== currentLabel) {
      continue;
    }

    const added = tryAdd(hint.candidate_name);

    if (!added) {
      continue;
    }

    const badge =
      hint.reason === "voiceprint" && hint.score > 0
        ? `${Math.round(hint.score * 100)}% voice`
        : "Likely";

    const hintKey = added.toLowerCase();
    const isMe = Boolean(meNorm) && hintKey === meNorm;
    const base = isMe ? { badge, isMe: true } : { badge };
    const assignedLabel = assignedLabelsByKey.get(hintKey);
    const matchingEntries = groupedByName.get(hintKey) ?? [];

    const { distinctEmailEntries, emptyEmailCount } =
      deduplicateNameEntries(matchingEntries);

    const isSingleUnambiguousEmail =
      distinctEmailEntries.length === 1 && emptyEmailCount === 0;

    const isDistinctMultiEmail =
      distinctEmailEntries.length > 1 && emptyEmailCount === 0;

    if (assignedLabel) {
      // Merging into an already-assigned transcript cluster: preserve exact existing
      // spelling and NEVER attach `.contact` metadata implicitly.
      const [singleEntry] = distinctEmailEntries;

      const suggestion = enrichParticipantSuggestion({
        base,
        consumedVoiceprints,
        includeContactMetadata: false,
        indexes,
        name: assignedLabel,
        rawEmail:
          isSingleUnambiguousEmail && singleEntry
            ? singleEntry.person.email
            : "",
        seenContactRefs,
        seenEmailsAll,
        seenEmailsWithoutRef,
      });

      people.push(suggestion);
      continue;
    }

    if (isDistinctMultiEmail) {
      // Keep distinct namesake invitees separate even when an acoustic hint matches
      // their shared name (before or after directory contacts finish loading).
      for (const entry of distinctEmailEntries) {
        const suggestion = enrichParticipantSuggestion({
          allowNameFallback: false,
          base,
          consumedVoiceprints,
          fallbackEmailSubtitle: true,
          indexes,
          name: added,
          rawEmail: entry.person.email,
          seenContactRefs,
          seenEmailsAll,
          seenEmailsWithoutRef,
        });

        people.push(suggestion);
      }

      continue;
    }

    if (isSingleUnambiguousEmail && distinctEmailEntries[0]) {
      const suggestion = enrichParticipantSuggestion({
        base,
        consumedVoiceprints,
        indexes,
        name: added,
        rawEmail: distinctEmailEntries[0].person.email,
        seenContactRefs,
        seenEmailsAll,
        seenEmailsWithoutRef,
      });

      people.push(suggestion);
      continue;
    }

    if (matchingEntries.length <= 1) {
      const suggestion = enrichParticipantSuggestion({
        base,
        consumedVoiceprints,
        includeContactMetadata: false,
        indexes,
        name: added,
        rawEmail: "",
        seenContactRefs,
        seenEmailsAll,
        seenEmailsWithoutRef,
      });

      people.push(suggestion);
      continue;
    }

    people.push({ ...base, name: added });
  }
}

function addParticipantSuggestions(params: {
  input: SpeakerSuggestionInput;
  tryAdd: (raw: string | null | undefined) => string | null;
  assignedLabelsByKey: Map<string, string>;
  indexes: DirectoryIndexes;
  seenEmailsAll: Set<string>;
  seenEmailsWithoutRef: Set<string>;
  seenContactRefs: Set<string>;
  consumedVoiceprints: Set<VoiceprintSpeakerItem>;
}): ParticipantSuggestionsResult {
  const {
    input,
    tryAdd,
    assignedLabelsByKey,
    indexes,
    seenEmailsAll,
    seenEmailsWithoutRef,
    seenContactRefs,
    consumedVoiceprints,
  } = params;

  const people: SpeakerSuggestion[] = [];
  const assignedParticipants: SpeakerSuggestion[] = [];

  const currentLabel = input.currentSpeaker?.trim().toLowerCase() ?? "";
  const meNorm = input.meLabel?.trim().toLowerCase() ?? "";

  const { rawParticipants, firstWordCounts } = collectCalendarParticipants(
    input.calendarEvents ?? []
  );

  const groupedByName = new Map<string, CalendarParticipantEntry[]>();

  for (const entry of rawParticipants) {
    if (
      isCalendarSelfDuplicate(
        entry.person,
        entry.cleaned,
        input.meLabel,
        input.selfEmail,
        firstWordCounts
      )
    ) {
      continue;
    }

    const nameKey = entry.cleaned.toLowerCase();
    const bucket = groupedByName.get(nameKey) ?? [];
    bucket.push(entry);
    groupedByName.set(nameKey, bucket);
  }

  // Acoustic voiceprint suggestions always stay at the top of `people`, even if already in transcript.
  addVoiceprintHintSuggestions({
    assignedLabelsByKey,
    consumedVoiceprints,
    currentLabel,
    groupedByName,
    hints: input.voiceprintSuggestions,
    indexes,
    meNorm,
    people,
    seenContactRefs,
    seenEmailsAll,
    seenEmailsWithoutRef,
    tryAdd,
  });

  const me = tryAdd(input.meLabel);

  if (me) {
    const assignedLabel = assignedLabelsByKey.get(me.toLowerCase());

    if (assignedLabel) {
      assignedParticipants.push({ isMe: true, name: assignedLabel });
    } else {
      people.push({ isMe: true, name: me });
    }
  }

  const contactRaw = input.contactName?.trim();

  if (contactRaw && contactRaw.toLowerCase() !== "primary contact") {
    const contact = tryAdd(cleanParticipantName(contactRaw));

    if (contact) {
      const assignedLabel = assignedLabelsByKey.get(contact.toLowerCase());

      if (assignedLabel) {
        assignedParticipants.push({ name: assignedLabel });
      } else {
        people.push({ name: contact });
      }
    }
  }

  for (const [nameKey, entries] of groupedByName) {
    addCalendarParticipantGroup({
      assignedLabelsByKey,
      assignedParticipants,
      consumedVoiceprints,
      entries,
      indexes,
      nameKey,
      people,
      seenContactRefs,
      seenEmailsAll,
      seenEmailsWithoutRef,
      tryAdd,
    });
  }

  return { assignedParticipants, people };
}

function addTranscriptSuggestions(
  input: SpeakerSuggestionInput,
  tryAdd: (raw: string | null | undefined) => string | null,
  assignedParticipants: SpeakerSuggestion[]
): SpeakerSuggestion[] {
  const transcript: SpeakerSuggestion[] = assignedParticipants.map(
    ({ contact: _stripped, ...rest }) => rest
  );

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

function recordVoiceprintIdentity(params: {
  contactRefKey: string;
  emailKey: string;
  matchedContact: OutlookContact | null;
  indexes: DirectoryIndexes;
  seenContactRefs: Set<string>;
  seenEmailsAll: Set<string>;
  seenEmailsWithoutRef: Set<string>;
}): void {
  const {
    contactRefKey,
    emailKey,
    matchedContact,
    indexes,
    seenContactRefs,
    seenEmailsAll,
    seenEmailsWithoutRef,
  } = params;

  if (contactRefKey) {
    seenContactRefs.add(contactRefKey);

    if (emailKey) {
      seenEmailsAll.add(emailKey);
    }
  }

  const matchedRef = matchedContact?.contact_ref?.trim() ?? "";

  if (matchedRef) {
    seenContactRefs.add(matchedRef);

    if (emailKey) {
      seenEmailsAll.add(emailKey);
    }
  } else if (!contactRefKey && emailKey) {
    const matchingContactsCount =
      indexes.contactsByEmail.get(emailKey)?.length ?? 0;

    if (matchingContactsCount <= 1) {
      seenEmailsAll.add(emailKey);
      seenEmailsWithoutRef.add(emailKey);
    }
  }
}

function buildVoiceprintCandidate(
  added: string,
  speaker: VoiceprintSpeakerItem,
  matchedContact: OutlookContact | null
): RelatedCandidate {
  const effectiveCompany =
    speaker.company?.trim() || matchedContact?.company?.trim() || null;

  const effectiveEmail =
    speaker.email?.trim() || matchedContact?.email?.trim() || null;

  const subtitle = formatContactSubtitle(effectiveCompany, effectiveEmail);

  const searchText = buildSearchText([
    added,
    ...speaker.aliases,
    speaker.company,
    speaker.email,
    speaker.phone,
    matchedContact?.display_name,
    matchedContact?.company,
    matchedContact?.email,
    matchedContact?.phone,
  ]);

  const suggestion: SpeakerSuggestion = { name: added };

  if (speaker.sample_count > 0) {
    suggestion.badge = `${speaker.sample_count} ${speaker.sample_count === 1 ? "sample" : "samples"}`;
    suggestion.sampleCount = speaker.sample_count;
  }

  if (subtitle) {
    suggestion.subtitle = subtitle;
  }

  if (searchText) {
    suggestion.searchText = searchText;
  }

  if (matchedContact) {
    suggestion.contact = {
      company: matchedContact.company ?? speaker.company,
      contact_ref: matchedContact.contact_ref,
      display_name: added,
      email: matchedContact.email ?? speaker.email,
      phone: matchedContact.phone ?? speaker.phone,
    };
  }

  const candidateNames = [added];

  const matchedCleaned = matchedContact
    ? cleanParticipantName(matchedContact.display_name)
    : null;

  if (matchedCleaned && matchedCleaned.toLowerCase() !== added.toLowerCase()) {
    candidateNames.push(matchedCleaned);
  }

  const candidateEmails = [speaker.email, matchedContact?.email].filter(
    (value): value is string => Boolean(value?.trim())
  );

  const candidateCompanies = [speaker.company, matchedContact?.company].filter(
    (value): value is string => Boolean(value?.trim())
  );

  return {
    companies: candidateCompanies,
    emails: candidateEmails,
    isVoiceprint: true,
    names: candidateNames,
    sampleCount: Math.max(0, speaker.sample_count),
    suggestion,
  };
}

function addVoiceprintSpeakerSuggestions(params: {
  input: SpeakerSuggestionInput;
  tryAdd: (raw: string | null | undefined) => string | null;
  indexes: DirectoryIndexes;
  seenEmailsAll: Set<string>;
  seenEmailsWithoutRef: Set<string>;
  seenContactRefs: Set<string>;
  consumedVoiceprints: Set<VoiceprintSpeakerItem>;
  relatedCandidates: RelatedCandidate[];
}): SpeakerSuggestion[] {
  const {
    input,
    tryAdd,
    indexes,
    seenEmailsAll,
    seenEmailsWithoutRef,
    seenContactRefs,
    consumedVoiceprints,
    relatedCandidates,
  } = params;

  const voiceprints: SpeakerSuggestion[] = [];
  const normalizedSelfEmail = input.selfEmail?.trim().toLowerCase() ?? "";

  const meIsCustom =
    Boolean(input.meLabel?.trim()) &&
    input.meLabel?.trim().toLowerCase() !== "me";

  for (const speaker of input.voiceprintSpeakers ?? []) {
    if (
      consumedVoiceprints.has(speaker) ||
      isGenericSpeakerLabel(speaker.display_name, input.themLabel)
    ) {
      continue;
    }

    const emailKey = speaker.email?.trim().toLowerCase() ?? "";
    const contactRefKey = speaker.contact_ref?.trim() ?? "";

    if (meIsCustom && normalizedSelfEmail && emailKey === normalizedSelfEmail) {
      continue;
    }

    if (contactRefKey && seenContactRefs.has(contactRefKey)) {
      continue;
    }

    const matchedContact = contactRefKey
      ? (indexes.contactsByRef.get(contactRefKey) ?? null)
      : findUnambiguousContactByEmail(indexes, emailKey);

    const added = tryAdd(speaker.display_name);

    recordVoiceprintIdentity({
      contactRefKey,
      emailKey,
      indexes,
      matchedContact,
      seenContactRefs,
      seenEmailsAll,
      seenEmailsWithoutRef,
    });

    if (!added) {
      continue;
    }

    const candidate = buildVoiceprintCandidate(added, speaker, matchedContact);
    voiceprints.push(candidate.suggestion);
    relatedCandidates.push(candidate);
  }

  return voiceprints;
}

function isDuplicateDirectoryContact(params: {
  contactRefKey: string;
  emailKey: string;
  nameKey: string;
  seen: Set<string>;
  seenContactRefs: Set<string>;
  seenEmailsAll: Set<string>;
  seenEmailsWithoutRef: Set<string>;
}): boolean {
  const {
    contactRefKey,
    emailKey,
    nameKey,
    seen,
    seenContactRefs,
    seenEmailsAll,
    seenEmailsWithoutRef,
  } = params;

  if (contactRefKey) {
    return (
      seenContactRefs.has(contactRefKey) ||
      (Boolean(emailKey) && seenEmailsWithoutRef.has(emailKey))
    );
  }

  if (emailKey) {
    return seenEmailsAll.has(emailKey);
  }

  // Only deduplicate by display name when no stable contact identifier or email is present.
  return seen.has(nameKey);
}

function addDirectoryContactSuggestions(params: {
  input: SpeakerSuggestionInput;
  currentKey: string;
  seen: Set<string>;
  seenEmailsAll: Set<string>;
  seenEmailsWithoutRef: Set<string>;
  seenContactRefs: Set<string>;
  relatedCandidates: RelatedCandidate[];
}): SpeakerSuggestion[] {
  const {
    input,
    currentKey,
    seen,
    seenEmailsAll,
    seenEmailsWithoutRef,
    seenContactRefs,
    relatedCandidates,
  } = params;

  const contacts: SpeakerSuggestion[] = [];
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

    if (
      isDuplicateDirectoryContact({
        contactRefKey,
        emailKey,
        nameKey,
        seen,
        seenContactRefs,
        seenEmailsAll,
        seenEmailsWithoutRef,
      })
    ) {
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

    const searchText = buildSearchText([
      cleaned,
      contact.display_name,
      contact.company,
      contact.email,
      contact.phone,
    ]);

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

    if (searchText) {
      suggestion.searchText = searchText;
    }

    contacts.push(suggestion);

    relatedCandidates.push({
      companies: contact.company?.trim() ? [contact.company] : [],
      emails: contact.email?.trim() ? [contact.email] : [],
      isVoiceprint: false,
      names: [cleaned],
      sampleCount: 0,
      suggestion,
    });
  }

  return contacts;
}

function scoreRelatedCandidate(params: {
  candidate: RelatedCandidate;
  meetingContext: string;
  externalDomains: Set<string>;
  selfDomain: string | null;
  isInternalOnlyMeeting: boolean;
}): number {
  const {
    candidate,
    meetingContext,
    externalDomains,
    selfDomain,
    isInternalOnlyMeeting,
  } = params;

  if (isGenericMailbox(candidate.emails, candidate.names)) {
    return 0;
  }

  let baseScore = 0;

  if (meetingContext) {
    const hasFullNameMatch = candidate.names.some((name) => {
      const normalized = name
        .trim()
        .replaceAll(/\s+/g, " ")
        .normalize("NFC")
        .toLowerCase();

      return (
        isFullNameMentionCandidate(normalized) &&
        containsWholePhrase(meetingContext, normalized)
      );
    });

    if (hasFullNameMatch) {
      baseScore += 100;
    }
  }

  const candidateDomains = candidate.emails
    .map((email) => extractNonGenericDomain(email))
    .filter((domain): domain is string => domain !== null);

  if (candidateDomains.some((domain) => externalDomains.has(domain))) {
    baseScore += 80;
  }

  if (meetingContext) {
    const hasCompanyMatch = candidate.companies.some((company) => {
      const core = normalizeCoreCompanyName(company);

      return core !== null && containsWholePhrase(meetingContext, core);
    });

    if (hasCompanyMatch) {
      baseScore += 50;
    }
  }

  if (
    isInternalOnlyMeeting &&
    selfDomain &&
    candidateDomains.some((domain) => domain === selfDomain)
  ) {
    baseScore += 40;
  }

  if (baseScore <= 0) {
    return 0;
  }

  const voiceprintBonus = candidate.isVoiceprint
    ? 15 + Math.min(candidate.sampleCount, 10)
    : 0;

  return baseScore + voiceprintBonus;
}

function extractMeetingSignals(input: SpeakerSuggestionInput): MeetingSignals {
  const selfEmailNorm = input.selfEmail?.trim().toLowerCase() ?? "";
  const selfDomain = extractNonGenericDomain(input.selfEmail);
  const externalDomains = new Set<string>();
  let hasNonSelfInternalParticipant = false;
  let hasNonSelfConsumerOrExternalParticipant = false;

  for (const event of input.calendarEvents ?? []) {
    const people = event.organizer
      ? [event.organizer, ...event.invitees]
      : event.invitees;

    for (const person of people) {
      const emailNorm = person.email.trim().toLowerCase();

      if (!emailNorm) {
        continue;
      }

      const rawDomain = extractEmailDomain(emailNorm);

      if (!rawDomain) {
        continue;
      }

      const nonGenericDomain = extractNonGenericDomain(emailNorm);

      if (nonGenericDomain && nonGenericDomain !== selfDomain) {
        externalDomains.add(nonGenericDomain);
      }

      const isSelf = Boolean(selfEmailNorm) && emailNorm === selfEmailNorm;

      if (isSelf) {
        continue;
      }

      if (selfDomain && nonGenericDomain === selfDomain) {
        hasNonSelfInternalParticipant = true;
      } else {
        hasNonSelfConsumerOrExternalParticipant = true;
      }
    }
  }

  const isInternalOnlyMeeting =
    externalDomains.size === 0 &&
    selfDomain !== null &&
    hasNonSelfInternalParticipant &&
    !hasNonSelfConsumerOrExternalParticipant;

  const meetingContext = [
    input.meetingTitle,
    ...(input.calendarEvents ?? []).map((event) => event.title),
    input.prepNotes?.slice(0, PREP_NOTES_SCAN_LIMIT),
  ]
    .filter((part): part is string => Boolean(part?.trim()))
    .join("\n")
    .normalize("NFC")
    .toLowerCase()
    .replaceAll(/\s+/g, " ")
    .trim();

  return {
    externalDomains,
    isInternalOnlyMeeting,
    meetingContext,
    selfDomain,
  };
}

function deduplicateRelatedSuggestions(
  scored: { candidate: RelatedCandidate; score: number }[]
): SpeakerSuggestion[] {
  const related: SpeakerSuggestion[] = [];
  const seenRefs = new Set<string>();
  const seenEmailsWithoutRef = new Set<string>();
  const seenEmailsAll = new Set<string>();
  const seenNamesWithoutRef = new Set<string>();
  const seenNamesAll = new Set<string>();

  for (const { candidate } of scored) {
    if (related.length >= MAX_RELATED_SUGGESTIONS) {
      break;
    }

    const refKey = candidate.suggestion.contact?.contact_ref?.trim() ?? "";

    const emailKey =
      candidate.emails[0]?.trim().toLowerCase() ??
      candidate.suggestion.contact?.email?.trim().toLowerCase() ??
      "";

    const nameKey = candidate.suggestion.name.trim().toLowerCase();

    if (refKey) {
      if (
        seenRefs.has(refKey) ||
        (emailKey && seenEmailsWithoutRef.has(emailKey)) ||
        seenNamesWithoutRef.has(nameKey)
      ) {
        continue;
      }

      seenRefs.add(refKey);
      seenNamesAll.add(nameKey);

      if (emailKey) {
        seenEmailsAll.add(emailKey);
      }
    } else {
      if (
        (emailKey && seenEmailsAll.has(emailKey)) ||
        seenNamesAll.has(nameKey)
      ) {
        continue;
      }

      seenNamesAll.add(nameKey);
      seenNamesWithoutRef.add(nameKey);

      if (emailKey) {
        seenEmailsAll.add(emailKey);
        seenEmailsWithoutRef.add(emailKey);
      }
    }

    related.push(candidate.suggestion);
  }

  return related;
}

function buildRelatedSuggestions(
  input: SpeakerSuggestionInput,
  candidates: RelatedCandidate[]
): SpeakerSuggestion[] {
  if (candidates.length === 0) {
    return [];
  }

  const signals = extractMeetingSignals(input);

  if (
    !signals.meetingContext &&
    signals.externalDomains.size === 0 &&
    !signals.isInternalOnlyMeeting
  ) {
    return [];
  }

  const scored: { candidate: RelatedCandidate; score: number }[] = [];

  for (const candidate of candidates) {
    const score = scoreRelatedCandidate({
      candidate,
      externalDomains: signals.externalDomains,
      isInternalOnlyMeeting: signals.isInternalOnlyMeeting,
      meetingContext: signals.meetingContext,
      selfDomain: signals.selfDomain,
    });

    if (score > 0) {
      scored.push({ candidate, score });
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) {
      return b.score - a.score;
    }

    return a.candidate.suggestion.name.localeCompare(
      b.candidate.suggestion.name,
      undefined,
      { sensitivity: "base" }
    );
  });

  return deduplicateRelatedSuggestions(scored);
}

function extractSecondarySearchTargets(item: SpeakerSuggestion): string[] {
  const targets: string[] = [];

  const pushWordParts = (raw: string | null | undefined) => {
    const lower = raw?.trim().toLowerCase();

    if (!lower) {
      return;
    }

    for (const segment of lower.split("·")) {
      const trimmedSegment = segment.trim();

      if (!trimmedSegment) {
        continue;
      }

      targets.push(trimmedSegment);

      for (const word of trimmedSegment.split(/[\s/]+/).filter(Boolean)) {
        targets.push(word);

        const atIndex = word.indexOf("@");

        if (atIndex > 0 && atIndex < word.length - 1) {
          const local = word.slice(0, atIndex);
          const domain = word.slice(atIndex + 1);
          targets.push(local, domain);

          for (const part of local.split(/[._+-]+/).filter(Boolean)) {
            targets.push(part);
          }

          for (const part of domain.split(/[.-]+/).filter(Boolean)) {
            targets.push(part);
          }
        } else {
          for (const part of word.split(/[.-]+/).filter(Boolean)) {
            targets.push(part);
          }
        }
      }
    }
  };

  pushWordParts(item.subtitle);
  pushWordParts(item.contact?.company);
  pushWordParts(item.contact?.email);

  if (item.searchText) {
    for (const token of item.searchText.split(/\s+/)) {
      if (token.includes("@")) {
        pushWordParts(token);
      }
    }
  }

  return targets;
}

function searchRelevanceTier(
  item: SpeakerSuggestion,
  queryLower: string,
  tokens: string[]
): number {
  const nameLower = item.name.trim().toLowerCase();

  if (nameLower === queryLower) {
    return 0;
  }

  if (nameLower.startsWith(queryLower)) {
    return 1;
  }

  const nameWords = nameLower.split(/[\s-]+/).filter(Boolean);

  if (
    tokens.every((token) => nameWords.some((word) => word.startsWith(token)))
  ) {
    return 2;
  }

  const firstToken = tokens[0] ?? "";
  const secondaryTargets = extractSecondarySearchTargets(item);

  if (
    secondaryTargets.some(
      (target) => target.startsWith(queryLower) || target.startsWith(firstToken)
    )
  ) {
    return 3;
  }

  return 4;
}

function filterAndRankGroup(
  items: SpeakerSuggestion[],
  queryLower: string,
  tokens: string[]
): SpeakerSuggestion[] {
  const matched: { item: SpeakerSuggestion; tier: number }[] = [];

  for (const item of items) {
    const haystack = [item.name, item.subtitle ?? "", item.searchText ?? ""]
      .join(" ")
      .toLowerCase();

    if (tokens.every((token) => haystack.includes(token))) {
      matched.push({
        item,
        tier: searchRelevanceTier(item, queryLower, tokens),
      });
    }
  }

  matched.sort((a, b) => {
    if (a.tier !== b.tier) {
      return a.tier - b.tier;
    }

    const sampleDiff = (b.item.sampleCount ?? 0) - (a.item.sampleCount ?? 0);

    if (sampleDiff !== 0) {
      return sampleDiff;
    }

    return a.item.name.localeCompare(b.item.name, undefined, {
      sensitivity: "base",
    });
  });

  return matched.map((entry) => entry.item);
}

/** Filter and relevance-rank all suggestion groups across name, aliases, company, and email. */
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

  const queryLower = trimmed.toLowerCase().replaceAll(/\s+/g, " ");
  const tokens = queryLower.split(" ").filter((token) => token.length > 0);

  if (tokens.length === 0) {
    return groups;
  }

  return {
    contacts: filterAndRankGroup(groups.contacts, queryLower, tokens),
    people: filterAndRankGroup(groups.people, queryLower, tokens),
    related: filterAndRankGroup(groups.related, queryLower, tokens),
    transcript: filterAndRankGroup(groups.transcript, queryLower, tokens),
    voiceprints: filterAndRankGroup(groups.voiceprints, queryLower, tokens),
  };
}

/** Build deduplicated quick-pick speaker rename suggestions across all ranked sources. */
export function buildSpeakerSuggestions(
  input: SpeakerSuggestionInput
): SpeakerSuggestionGroups {
  const currentKey = (input.currentSpeaker?.trim() ?? "").toLowerCase();
  const seen = new Set<string>();
  const seenEmailsAll = new Set<string>();
  const seenEmailsWithoutRef = new Set<string>();
  const seenContactRefs = new Set<string>();
  const consumedVoiceprints = new Set<VoiceprintSpeakerItem>();
  const relatedCandidates: RelatedCandidate[] = [];

  const assignedLabelsByKey = new Map<string, string>();

  for (const label of input.existingSpeakers ?? []) {
    const trimmed = label.trim();
    const key = trimmed.toLowerCase();

    if (key && key !== currentKey && !assignedLabelsByKey.has(key)) {
      assignedLabelsByKey.set(key, trimmed);
    }
  }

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

  const indexes = buildDirectoryIndexes(input);

  const { people, assignedParticipants } = addParticipantSuggestions({
    assignedLabelsByKey,
    consumedVoiceprints,
    indexes,
    input,
    seenContactRefs,
    seenEmailsAll,
    seenEmailsWithoutRef,
    tryAdd,
  });

  const transcript = addTranscriptSuggestions(
    input,
    tryAdd,
    assignedParticipants
  );

  const voiceprints = addVoiceprintSpeakerSuggestions({
    consumedVoiceprints,
    indexes,
    input,
    relatedCandidates,
    seenContactRefs,
    seenEmailsAll,
    seenEmailsWithoutRef,
    tryAdd,
  });

  const contacts = addDirectoryContactSuggestions({
    currentKey,
    input,
    relatedCandidates,
    seen,
    seenContactRefs,
    seenEmailsAll,
    seenEmailsWithoutRef,
  });

  const related = buildRelatedSuggestions(input, relatedCandidates);

  return { contacts, people, related, transcript, voiceprints };
}
