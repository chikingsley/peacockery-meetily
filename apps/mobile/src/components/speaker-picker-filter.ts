/**
 * Pure grouping, meeting-relevance scoring, and uncapped search logic for
 * SpeakerRenameModal so unit tests verify progressive disclosure, merge
 * targets, related people, and 5-tier search ranking without React Native.
 */

import {
  isGenericSpeakerLabel,
  type WorkspaceContact,
} from "@peacockery-meetily/shared";

import type { VoiceprintSummary } from "../db/voiceprint-db";
import { filterPhoneContacts, type PhoneContact } from "../services/contacts";
import { rankSearchMatch } from "../services/search-rank";
import { filterWorkspaceContacts } from "../services/workspace-sync";

interface MeetingSpeakerOption {
  name: string;
  badge: "Suggested" | "You" | "Invitee";
}

interface MergeSpeakerOption {
  name: string;
  badge: "You" | "In meeting" | "Speaker";
}

export interface RelatedSpeakerItem {
  key: string;
  name: string;
  email: string | null;
  company: string | null;
  phone: string | null;
  role: string | null;
  contactRef: string | null;
  sampleCount: number;
  source: "voiceprint" | "workspace";
}

export interface SpeakerPickerSections {
  meetingOptions: MeetingSpeakerOption[];
  mergeOptions: MergeSpeakerOption[];
  relatedPeople: RelatedSpeakerItem[];
  totalVoiceprintsCount: number;
  cloudSpeakers: VoiceprintSummary[];
  workspaceContacts: WorkspaceContact[];
  totalWorkspaceContactsCount: number;
  contacts: PhoneContact[];
  totalContactsCount: number;
  isFiltered: boolean;
}

const MAX_RELATED_PEOPLE = 5;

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
  "zoho.com",
  "fastmail.com",
  "hey.com",
  "gmx.com",
  "gmx.net",
  "mail.com",
  "qq.com",
  "163.com",
  "126.com",
  "foxmail.com",
  "sina.com",
  "naver.com",
  "daum.net",
  "yahoo.co.jp",
  "yahoo.co.uk",
  "hotmail.co.uk",
  "outlook.co.uk",
  "comcast.net",
  "verizon.net",
  "att.net",
  "sbcglobal.net",
]);

const GENERIC_MAILBOX_LOCALS = new Set([
  "support",
  "info",
  "information",
  "sales",
  "noreply",
  "no-reply",
  "no_reply",
  "donotreply",
  "do-not-reply",
  "do_not_reply",
  "service",
  "services",
  "service-general",
  "service_general",
  "customerservice",
  "customer-service",
  "customer_service",
  "customersupport",
  "customer-support",
  "customer_support",
  "techsupport",
  "tech-support",
  "tech_support",
  "technicalsupport",
  "technical-support",
  "help",
  "helpdesk",
  "help-desk",
  "contact",
  "contactus",
  "contact-us",
  "hello",
  "inquiries",
  "inquiry",
  "enquiries",
  "enquiry",
  "general",
  "office",
  "admin",
  "administrator",
  "billing",
  "invoices",
  "invoicing",
  "accounting",
  "accounts",
  "finance",
  "ap",
  "ar",
  "orders",
  "order",
  "quotes",
  "quote",
  "rfq",
  "purchasing",
  "procurement",
  "shipping",
  "logistics",
  "dispatch",
  "reception",
  "frontdesk",
  "marketing",
  "press",
  "media",
  "legal",
  "privacy",
  "security",
  "compliance",
  "hr",
  "careers",
  "jobs",
  "recruiting",
  "team",
  "notifications",
  "notification",
  "alerts",
  "alert",
  "mailer",
  "mailer-daemon",
  "postmaster",
  "webmaster",
  "feedback",
  "bookings",
  "booking",
  "reservations",
  "scheduling",
  "auto",
  "system",
  "bot",
]);

const GENERIC_MAILBOX_PREFIX_RE =
  /^(?:no[-_.]?reply|do[-_.]?not[-_.]?reply|support|service|sales|info|helpdesk|help[-_.]?desk|customer[-_.]?(?:service|support|care)|tech(?:nical)?[-_.]?support|billing|orders|quotes|rfq|inquiries|enquiries|reception|admin|notifications?)(?:[-_.]|$)/i;

const GENERIC_ROLE_EXACT_NAMES = new Set([
  "support",
  "info",
  "information",
  "sales",
  "billing",
  "accounting",
  "accounts",
  "reception",
  "front desk",
  "helpdesk",
  "help desk",
  "service desk",
  "order desk",
  "service",
  "services",
  "service general",
  "general service",
  "customer service",
  "customer support",
  "customer care",
  "technical support",
  "tech support",
  "client services",
  "client service",
  "sales team",
  "support team",
  "general inquiries",
  "general enquiries",
  "no reply",
  "noreply",
  "do not reply",
  "admin",
  "administrator",
  "purchasing",
  "procurement",
  "shipping",
  "orders",
  "inquiries",
  "enquiries",
  "accounts payable",
  "accounts receivable",
]);

const GENERIC_ROLE_NAME_RE =
  /(?:(?<![\p{L}\p{N}])(?:customer\s+(?:service|support|care)|technical\s+support|tech\s+support|help\s*desk|service\s*desk|order\s*desk|front\s*desk|accounts?\s+(?:payable|receivable)|no[\s-]*reply|do\s+not\s+reply|general\s+(?:inquiries|enquiries|support|service)|service[\s-]+general|client\s+services?|sales\s+(?:team|dept|department|desk|support|inquiries)|support\s+(?:team|dept|department|desk)|billing\s+(?:team|dept|department))(?![\p{L}\p{N}])|\s+(?:support|helpdesk|help\s+desk|service\s+desk|customer\s+service|technical\s+support|tech\s+support|sales\s+team|support\s+team|billing|inquiries|enquiries|noreply|no-reply)$)/iu;

const CORPORATE_SUFFIX_TOKENS = new Set([
  "inc",
  "incorporated",
  "llc",
  "llp",
  "lp",
  "ltd",
  "limited",
  "corp",
  "corporation",
  "co",
  "company",
  "plc",
  "gmbh",
  "ag",
  "sa",
  "sas",
  "sarl",
  "bv",
  "nv",
  "pty",
  "pvt",
  "ab",
  "oy",
  "as",
  "srl",
  "spa",
  "kk",
  "kg",
  "sl",
  "ulc",
  "pllc",
  "pc",
  "pa",
  "holdings",
  "holding",
  "group",
  "international",
  "intl",
  "global",
  "usa",
  "us",
  "america",
  "americas",
  "technologies",
  "technology",
  "tech",
  "solutions",
  "systems",
  "services",
  "service",
  "enterprises",
  "enterprise",
  "industries",
  "industry",
  "industrial",
  "manufacturing",
  "mfg",
  "labs",
  "lab",
  "laboratories",
  "laboratory",
  "partners",
  "partner",
  "associates",
  "consulting",
  "consultants",
  "ventures",
  "capital",
  "studio",
  "studios",
  "digital",
  "software",
  "logistics",
  "supply",
  "supplies",
  "products",
  "equipment",
  "engineering",
  "electronics",
  "components",
  "materials",
  "packaging",
  "distribution",
  "distributors",
  "trading",
  "agency",
  "network",
  "networks",
  "communications",
  "media",
  "works",
]);

const COMPANY_STOPWORDS = new Set([
  "meeting",
  "meetings",
  "call",
  "calls",
  "sync",
  "standup",
  "review",
  "update",
  "planning",
  "weekly",
  "daily",
  "monthly",
  "quarterly",
  "annual",
  "team",
  "work",
  "office",
  "home",
  "self",
  "personal",
  "private",
  "independent",
  "freelance",
  "consultant",
  "none",
  "unknown",
  "other",
  "misc",
  "test",
  "demo",
  "sample",
  "client",
  "clients",
  "vendor",
  "vendors",
  "customer",
  "customers",
  "supplier",
  "suppliers",
  "project",
  "projects",
  "sales",
  "support",
  "marketing",
  "finance",
  "legal",
  "admin",
  "general",
  "internal",
  "external",
  "operations",
  "management",
  "development",
  "research",
  "design",
  "product",
  "account",
  "accounts",
  "business",
  "commercial",
  "corporate",
  "organization",
  "organisation",
  "bureau",
  "center",
  "centre",
  "department",
  "division",
  "national",
  "regional",
  "local",
  "state",
  "city",
  "public",
  "united",
  "first",
  "new",
  "open",
  "main",
  "core",
  "base",
  "info",
  "mail",
  "data",
  "cloud",
  "mobile",
  "online",
  "direct",
  "express",
  "standard",
  "custom",
  "quality",
]);

const PAREN_TAG_RE = /\([^()]*\)/g;
const COMPANY_SEP_PUNCT_RE = /[,;:/!?()[\]{}]+/g;
const CJK_CHAR_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const CJK_ONLY_RE =
  /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+$/u;
const NON_ALNUM_SYMBOL_RE = /[^\p{L}\p{N}\s]/u;
const HAS_ALNUM_RE = /[\p{L}\p{N}]/u;

function extractEmailDomain(email: string | null | undefined): string | null {
  if (!email) return null;
  const trimmed = email.trim().toLowerCase();
  const at = trimmed.lastIndexOf("@");
  if (at <= 0 || at === trimmed.length - 1) return null;
  const domain = trimmed.slice(at + 1).replace(/[>,;.\s]+$/g, "");
  if (!domain || !domain.includes(".")) return null;
  return domain;
}

function isGenericRoleOrSupportCandidate(
  name: string,
  email: string | null | undefined
): boolean {
  if (email) {
    const trimmedEmail = email.trim().toLowerCase();
    const at = trimmedEmail.indexOf("@");
    if (at > 0) {
      const localPart = trimmedEmail.slice(0, at);
      const baseLocal = localPart.split("+")[0]?.trim() ?? "";
      const baseNoDigits = baseLocal.replace(/\d+$/g, "");
      const localTokens = baseLocal.split(/[._-]+/).filter(Boolean);
      const leadingToken = localTokens[0] ?? "";
      const leadingNoDigits = leadingToken.replace(/\d+$/g, "");
      const firstTwoJoined =
        localTokens.length >= 2
          ? `${localTokens[0]}-${localTokens[1].replace(/\d+$/g, "")}`
          : "";

      if (
        (baseLocal &&
          (GENERIC_MAILBOX_LOCALS.has(baseLocal) ||
            GENERIC_MAILBOX_LOCALS.has(baseNoDigits) ||
            GENERIC_MAILBOX_PREFIX_RE.test(baseLocal))) ||
        (leadingToken &&
          (GENERIC_MAILBOX_LOCALS.has(leadingToken) ||
            GENERIC_MAILBOX_LOCALS.has(leadingNoDigits))) ||
        (firstTwoJoined && GENERIC_MAILBOX_LOCALS.has(firstTwoJoined))
      ) {
        return true;
      }
    }
  }

  const normalizedName = name.trim().toLowerCase().replace(/\s+/g, " ");
  if (!normalizedName) return true;
  if (GENERIC_ROLE_EXACT_NAMES.has(normalizedName)) return true;
  if (GENERIC_ROLE_NAME_RE.test(normalizedName)) return true;
  return false;
}

function normalizeCoreCompanyName(
  raw: string | null | undefined
): string | null {
  if (!raw) return null;
  const cleaned = raw
    .replace(PAREN_TAG_RE, " ")
    .replace(COMPANY_SEP_PUNCT_RE, " ")
    .trim()
    .toLowerCase();
  if (!cleaned) return null;

  const tokens = cleaned
    .split(/\s+/)
    .map((tok) => tok.replace(/^\.+/, ""))
    .filter(Boolean);
  if (tokens.length > 1 && tokens[0] === "the") {
    tokens.shift();
  }

  while (tokens.length > 0) {
    const last = tokens[tokens.length - 1];
    const lastNoDot = last.replace(/\.+$/g, "");
    if (
      !lastNoDot ||
      CORPORATE_SUFFIX_TOKENS.has(lastNoDot) ||
      lastNoDot === "&" ||
      lastNoDot === "and"
    ) {
      tokens.pop();
    } else {
      break;
    }
  }

  const core = tokens.join(" ").replace(/\.+$/g, "").trim();
  if (!core || !HAS_ALNUM_RE.test(core)) return null;

  const hasSymbol = NON_ALNUM_SYMBOL_RE.test(core);
  const hasCjk = CJK_CHAR_RE.test(core);
  const minLength = hasSymbol || hasCjk ? 2 : 4;
  if ([...core].length < minLength) return null;

  if (COMPANY_STOPWORDS.has(core) || CORPORATE_SUFFIX_TOKENS.has(core)) {
    return null;
  }
  return core;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function createWholePhraseMatcher(text: string): (phrase: string) => boolean {
  const normalizedText = text.normalize("NFC");
  if (!normalizedText) {
    return () => false;
  }
  const cache = new Map<string, boolean>();
  return (phrase: string): boolean => {
    const key = phrase.trim().normalize("NFC").toLowerCase();
    if (!key) return false;
    const cached = cache.get(key);
    if (cached !== undefined) return cached;

    const compact = key.replace(/\s+/g, "");
    if ([...compact].length >= 2 && CJK_ONLY_RE.test(compact)) {
      const cjkPattern = [...compact].map(escapeRegex).join("\\s*");
      const matched = new RegExp(cjkPattern, "u").test(normalizedText);
      cache.set(key, matched);
      return matched;
    }

    const tokens = key.split(/[\s-]+/).filter(Boolean);
    if (tokens.length === 0) {
      cache.set(key, false);
      return false;
    }
    const pattern = tokens.map(escapeRegex).join("[\\s-]+");
    const chars = [...key];
    const firstChar = chars[0] ?? "";
    const lastChar = chars[chars.length - 1] ?? "";
    const isDottedAbbreviation = key.includes(".");
    const prefixBoundary = CJK_CHAR_RE.test(firstChar)
      ? ""
      : isDottedAbbreviation && HAS_ALNUM_RE.test(firstChar)
        ? "(?<![\\p{L}\\p{M}\\p{N}]|[\\p{L}\\p{N}]\\.)"
        : "(?<![\\p{L}\\p{M}\\p{N}])";
    const suffixBoundary = CJK_CHAR_RE.test(lastChar)
      ? ""
      : isDottedAbbreviation && HAS_ALNUM_RE.test(lastChar)
        ? "(?![\\p{L}\\p{M}\\p{N}]|\\.[\\p{L}\\p{N}])"
        : "(?![\\p{L}\\p{M}\\p{N}])";
    const matched = new RegExp(
      `${prefixBoundary}${pattern}${suffixBoundary}`,
      "iu"
    ).test(normalizedText);
    cache.set(key, matched);
    return matched;
  };
}

function isFullNameMention(
  displayName: string,
  matchesPhrase: (phrase: string) => boolean
): boolean {
  const normalized = displayName.trim().normalize("NFC").replace(/\s+/g, " ");
  if (!normalized) return false;

  const compact = normalized.replace(/\s+/g, "");
  if (CJK_ONLY_RE.test(compact)) {
    if ([...compact].length < 2) return false;
    return matchesPhrase(compact);
  }

  if ([...normalized].length < 5) return false;
  const words = normalized.split(/[\s-]+/).filter((part) => [...part].length >= 2);
  if (words.length < 2) return false;
  return matchesPhrase(normalized);
}

export function buildSpeakerPickerSections(params: {
  currentSpeaker: string;
  query: string;
  meLabel?: string | null;
  meetingSpeakers?: readonly string[];
  meetingParticipants?: readonly string[];
  meetingTitle?: string | null;
  prepNotes?: string | null;
  meetingParticipantEmails?: readonly string[];
  selfEmail?: string | null;
  suggestedNames?: readonly string[];
  voiceprintSpeakers: readonly VoiceprintSummary[];
  workspaceContacts?: readonly WorkspaceContact[];
  phoneContacts: readonly PhoneContact[];
}): SpeakerPickerSections {
  const currentLow = params.currentSpeaker.trim().toLowerCase();
  const trimmedQuery = params.query.trim();
  const queryLow = trimmedQuery.toLowerCase();
  const effectiveQuery =
    !queryLow || queryLow === currentLow ? "" : queryLow;
  const isFiltered = effectiveQuery.length > 0;
  const queryTokens = isFiltered
    ? effectiveQuery.split(/\s+/).filter(Boolean)
    : [];
  const matchesQueryTokens = (low: string) =>
    !isFiltered || queryTokens.every((tok) => low.includes(tok));

  // 1. Unassigned meeting options ("On this call") vs already-assigned ("Merge with speaker")
  // Preserve exact transcript spelling from `meetingSpeakers` so SQLite merges clusters cleanly.
  const assignedSpellingByLow = new Map<string, string>();
  for (const raw of params.meetingSpeakers ?? []) {
    const cleaned = raw.trim();
    const low = cleaned.toLowerCase();
    if (cleaned && low !== currentLow && !assignedSpellingByLow.has(low)) {
      assignedSpellingByLow.set(low, cleaned);
    }
  }

  const seen = new Set<string>();
  const meetingOptions: MeetingSpeakerOption[] = [];
  const namedMergeOptions: MergeSpeakerOption[] = [];
  const genericMergeOptions: MergeSpeakerOption[] = [];

  // Acoustic suggestions ALWAYS stay at the top of meetingOptions even if already in meetingSpeakers.
  for (const raw of params.suggestedNames ?? []) {
    const cleaned = raw.trim();
    if (!cleaned) continue;
    const low = cleaned.toLowerCase();
    if (low === currentLow || seen.has(low)) continue;
    if (isGenericSpeakerLabel(cleaned)) continue;
    seen.add(low);
    if (matchesQueryTokens(low)) {
      meetingOptions.push({
        name: assignedSpellingByLow.get(low) ?? cleaned,
        badge: "Suggested",
      });
    }
  }

  // Self label ("You"): stays in meetingOptions if unassigned, moves to mergeOptions if already assigned.
  if (params.meLabel) {
    const cleaned = params.meLabel.trim();
    const low = cleaned.toLowerCase();
    if (
      cleaned &&
      cleaned !== "Me" &&
      !isGenericSpeakerLabel(cleaned) &&
      low !== currentLow &&
      !seen.has(low)
    ) {
      seen.add(low);
      if (matchesQueryTokens(low)) {
        const existingSpelling = assignedSpellingByLow.get(low);
        if (existingSpelling) {
          namedMergeOptions.push({ name: existingSpelling, badge: "You" });
        } else {
          meetingOptions.push({ name: cleaned, badge: "You" });
        }
      }
    }
  }

  // Calendar invitees: stay in meetingOptions if unassigned, move to mergeOptions if already assigned.
  for (const raw of params.meetingParticipants ?? []) {
    const cleaned = raw.trim();
    if (!cleaned) continue;
    const low = cleaned.toLowerCase();
    if (low === currentLow || seen.has(low)) continue;
    if (isGenericSpeakerLabel(cleaned)) continue;
    seen.add(low);
    if (matchesQueryTokens(low)) {
      const existingSpelling = assignedSpellingByLow.get(low);
      if (existingSpelling) {
        namedMergeOptions.push({ name: existingSpelling, badge: "In meeting" });
      } else {
        meetingOptions.push({ name: cleaned, badge: "Invitee" });
      }
    }
  }

  // Remaining speakers in this transcript: named first, then generic labels.
  for (const raw of params.meetingSpeakers ?? []) {
    const cleaned = raw.trim();
    if (!cleaned) continue;
    const low = cleaned.toLowerCase();
    if (low === currentLow || seen.has(low)) continue;
    if (isGenericSpeakerLabel(cleaned)) continue;
    seen.add(low);
    if (matchesQueryTokens(low)) {
      namedMergeOptions.push({ name: cleaned, badge: "In meeting" });
    }
  }
  for (const raw of params.meetingSpeakers ?? []) {
    const cleaned = raw.trim();
    if (!cleaned) continue;
    const low = cleaned.toLowerCase();
    if (low === currentLow || seen.has(low)) continue;
    if (!isGenericSpeakerLabel(cleaned)) continue;
    seen.add(low);
    if (matchesQueryTokens(low)) {
      genericMergeOptions.push({ name: cleaned, badge: "Speaker" });
    }
  }

  const mergeOptions = [...namedMergeOptions, ...genericMergeOptions];
  const rawWorkspaceContacts = params.workspaceContacts ?? [];
  const totalVoiceprintsCount = params.voiceprintSpeakers.length;
  const totalWorkspaceContactsCount = rawWorkspaceContacts.length;
  const totalContactsCount = params.phoneContacts.length;

  // Count lowercase emails across all Workspace Contacts so email-based merging
  // and suppression only ever apply when an email uniquely identifies one contact.
  const workspaceEmailCount = new Map<string, number>();
  for (const contact of rawWorkspaceContacts) {
    const emailLow = contact.email?.trim().toLowerCase();
    if (emailLow) {
      workspaceEmailCount.set(
        emailLow,
        (workspaceEmailCount.get(emailLow) ?? 0) + 1
      );
    }
  }

  // 2. Empty query: progressive disclosure (NEVER dump A-Z directories; surface up to 5 relatedPeople)
  if (!isFiltered) {
    const excludedNames = new Set<string>(seen);
    if (currentLow) {
      excludedNames.add(currentLow);
    }

    const selfEmailLow = params.selfEmail?.trim().toLowerCase() ?? "";
    const rawSelfDomain = extractEmailDomain(selfEmailLow);
    const selfDomain =
      rawSelfDomain && !CONSUMER_EMAIL_DOMAINS.has(rawSelfDomain)
        ? rawSelfDomain
        : null;

    const externalDomains = new Set<string>();
    const otherParticipantEmails: string[] = [];
    for (const rawEmail of params.meetingParticipantEmails ?? []) {
      const cleanedEmail = rawEmail.trim().toLowerCase();
      if (!cleanedEmail || !cleanedEmail.includes("@")) continue;
      const domain = extractEmailDomain(cleanedEmail);
      if (!domain) continue;
      if (cleanedEmail !== selfEmailLow) {
        otherParticipantEmails.push(cleanedEmail);
      }
      if (!CONSUMER_EMAIL_DOMAINS.has(domain) && domain !== selfDomain) {
        externalDomains.add(domain);
      }
    }

    const internalOnlyDomain =
      selfDomain &&
      externalDomains.size === 0 &&
      otherParticipantEmails.length > 0 &&
      otherParticipantEmails.every(
        (email) => extractEmailDomain(email) === selfDomain
      )
        ? selfDomain
        : null;

    const contextText = [params.meetingTitle ?? "", params.prepNotes ?? ""]
      .map((part) => part.trim())
      .filter(Boolean)
      .join("\n");

    const relatedPeople: RelatedSpeakerItem[] = [];

    if (
      externalDomains.size > 0 ||
      internalOnlyDomain !== null ||
      contextText.length > 0
    ) {
      const matchesPhrase = createWholePhraseMatcher(contextText);

      const workspaceByRef = new Map<string, WorkspaceContact>();
      const workspaceByUniqueEmail = new Map<string, WorkspaceContact>();
      for (const contact of rawWorkspaceContacts) {
        workspaceByRef.set(`workspace:${contact.id}`, contact);
        const emailLow = contact.email?.trim().toLowerCase();
        if (emailLow && workspaceEmailCount.get(emailLow) === 1) {
          workspaceByUniqueEmail.set(emailLow, contact);
        }
      }

      const scoreCandidate = (
        displayName: string,
        email: string | null,
        company: string | null
      ): number => {
        let baseScore = 0;
        if (isFullNameMention(displayName, matchesPhrase)) {
          baseScore += 100;
        }
        const domain = extractEmailDomain(email);
        if (domain && !CONSUMER_EMAIL_DOMAINS.has(domain)) {
          if (externalDomains.has(domain)) {
            baseScore += 80;
          } else if (internalOnlyDomain && domain === internalOnlyDomain) {
            baseScore += 40;
          }
        }
        const coreCompany = normalizeCoreCompanyName(company);
        if (coreCompany && matchesPhrase(coreCompany)) {
          baseScore += 50;
        }
        return baseScore;
      };

      const scoredCandidates: { item: RelatedSpeakerItem; score: number }[] =
        [];

      for (const spk of params.voiceprintSpeakers) {
        const displayName = spk.speaker_name.trim();
        const nameLow = displayName.toLowerCase();
        if (
          !displayName ||
          excludedNames.has(nameLow) ||
          isGenericSpeakerLabel(displayName)
        ) {
          continue;
        }

        const spkRef = spk.contact_ref?.trim() || null;
        const spkEmailLow = spk.email?.trim().toLowerCase() ?? "";
        const linkedContact = spkRef
          ? workspaceByRef.get(spkRef)
          : spkEmailLow
            ? workspaceByUniqueEmail.get(spkEmailLow)
            : undefined;

        const email = spk.email?.trim() || linkedContact?.email?.trim() || null;
        const company =
          spk.company?.trim() || linkedContact?.company?.trim() || null;
        const phone = spk.phone?.trim() || linkedContact?.phone?.trim() || null;
        const role = linkedContact?.role?.trim() || null;
        const contactRef =
          spkRef ?? (linkedContact ? `workspace:${linkedContact.id}` : null);

        if (isGenericRoleOrSupportCandidate(displayName, email)) {
          continue;
        }

        const baseScore = scoreCandidate(displayName, email, company);
        if (baseScore <= 0) {
          continue;
        }

        const sampleCount = Math.max(0, spk.sample_count ?? 0);
        const totalScore = baseScore + 15 + Math.min(sampleCount, 10);
        scoredCandidates.push({
          score: totalScore,
          item: {
            key: spk.id ? `vp:${spk.id}` : `vp-name:${nameLow}`,
            name: displayName,
            email,
            company,
            phone,
            role,
            contactRef,
            sampleCount,
            source: "voiceprint",
          },
        });
      }

      for (const contact of rawWorkspaceContacts) {
        const displayName = contact.display_name.trim();
        const nameLow = displayName.toLowerCase();
        if (
          !displayName ||
          excludedNames.has(nameLow) ||
          isGenericSpeakerLabel(displayName)
        ) {
          continue;
        }
        const email = contact.email?.trim() || null;
        const company = contact.company?.trim() || null;
        if (isGenericRoleOrSupportCandidate(displayName, email)) {
          continue;
        }

        const baseScore = scoreCandidate(displayName, email, company);
        if (baseScore <= 0) {
          continue;
        }

        scoredCandidates.push({
          score: baseScore,
          item: {
            key: `ws:${contact.id}`,
            name: displayName,
            email,
            company,
            phone: contact.phone?.trim() || null,
            role: contact.role?.trim() || null,
            contactRef: `workspace:${contact.id}`,
            sampleCount: 0,
            source: "workspace",
          },
        });
      }

      scoredCandidates.sort(
        (a, b) =>
          b.score - a.score ||
          a.item.name.localeCompare(b.item.name, undefined, {
            sensitivity: "base",
          }) ||
          (a.item.key < b.item.key ? -1 : a.item.key > b.item.key ? 1 : 0)
      );

      const seenRefs = new Set<string>();
      const seenUniqueFallbackEmails = new Set<string>();
      const selectedByName = new Map<
        string,
        Array<{ ref: string | null; emailLow: string | null }>
      >();

      for (const entry of scoredCandidates) {
        if (relatedPeople.length >= MAX_RELATED_PEOPLE) {
          break;
        }
        const { item } = entry;
        const ref = item.contactRef?.trim() || null;
        const emailLow = item.email?.trim().toLowerCase() || null;
        const nameLow = item.name.trim().toLowerCase();
        const isAmbiguousWorkspaceEmail =
          emailLow !== null && (workspaceEmailCount.get(emailLow) ?? 0) > 1;

        if (ref && seenRefs.has(ref)) continue;
        if (
          emailLow &&
          !ref &&
          !isAmbiguousWorkspaceEmail &&
          seenUniqueFallbackEmails.has(emailLow)
        ) {
          continue;
        }
        const existingForName = selectedByName.get(nameLow);
        if (
          existingForName?.some((prev) => {
            if (ref && prev.ref && ref !== prev.ref) {
              return false;
            }
            if (
              isAmbiguousWorkspaceEmail &&
              (ref !== null || prev.ref !== null)
            ) {
              return false;
            }
            return !emailLow || !prev.emailLow || prev.emailLow === emailLow;
          })
        ) {
          continue;
        }

        if (ref) seenRefs.add(ref);
        if (emailLow && !ref && !isAmbiguousWorkspaceEmail) {
          seenUniqueFallbackEmails.add(emailLow);
        }
        if (existingForName) {
          existingForName.push({ ref, emailLow });
        } else {
          selectedByName.set(nameLow, [{ ref, emailLow }]);
        }
        relatedPeople.push(item);
      }
    }

    return {
      meetingOptions,
      mergeOptions,
      relatedPeople,
      totalVoiceprintsCount,
      cloudSpeakers: [],
      workspaceContacts: [],
      totalWorkspaceContactsCount,
      contacts: [],
      totalContactsCount,
      isFiltered: false,
    };
  }

  // 3. Active search: uncapped 5-tier relevance-ranked results across all pools
  const scoredCloud: { speaker: VoiceprintSummary; rank: number }[] = [];
  for (const spk of params.voiceprintSpeakers) {
    const nameLow = spk.speaker_name.trim().toLowerCase();
    if (!nameLow || nameLow === currentLow) continue;
    const rank = rankSearchMatch(
      {
        name: spk.speaker_name,
        aliases: spk.aliases,
        company: spk.company,
        emails: spk.email ? [spk.email] : [],
        phones: spk.phone ? [spk.phone] : [],
      },
      effectiveQuery
    );
    if (rank >= 0) {
      scoredCloud.push({ speaker: spk, rank });
    }
  }

  scoredCloud.sort(
    (a, b) =>
      a.rank - b.rank ||
      (b.speaker.sample_count ?? 0) - (a.speaker.sample_count ?? 0) ||
      a.speaker.speaker_name.localeCompare(b.speaker.speaker_name, undefined, {
        sensitivity: "base",
      }) ||
      ((a.speaker.id ?? "") < (b.speaker.id ?? "")
        ? -1
        : (a.speaker.id ?? "") > (b.speaker.id ?? "")
          ? 1
          : 0)
  );
  const cloudSpeakers = scoredCloud.map((entry) => entry.speaker);

  // Deduplicate Workspace Contacts that already matched a Cloud Voiceprint:
  // (a) exact case-sensitive `contact_ref === "workspace:" + contact.id`, OR
  // (b) matched Cloud Voiceprint has no `contact_ref` AND the lowercase email
  //     is unique among Workspace Contacts (count === 1).
  const matchedCloudRefs = new Set<string>();
  const matchedCloudFallbackEmails = new Set<string>();
  for (const spk of cloudSpeakers) {
    const ref = spk.contact_ref?.trim();
    if (ref) {
      matchedCloudRefs.add(ref);
    } else {
      const emailLow = spk.email?.trim().toLowerCase();
      if (emailLow && workspaceEmailCount.get(emailLow) === 1) {
        matchedCloudFallbackEmails.add(emailLow);
      }
    }
  }

  const workspaceContacts = filterWorkspaceContacts(
    rawWorkspaceContacts,
    effectiveQuery
  ).filter((contact) => {
    if (contact.display_name.trim().toLowerCase() === currentLow) {
      return false;
    }
    const wsRef = `workspace:${contact.id}`;
    if (matchedCloudRefs.has(wsRef)) {
      return false;
    }
    const emailLow = contact.email?.trim().toLowerCase();
    if (
      emailLow &&
      workspaceEmailCount.get(emailLow) === 1 &&
      matchedCloudFallbackEmails.has(emailLow)
    ) {
      return false;
    }
    return true;
  });

  const contacts = filterPhoneContacts(
    params.phoneContacts,
    effectiveQuery
  ).filter((c) => c.name.trim().toLowerCase() !== currentLow);

  return {
    meetingOptions,
    mergeOptions,
    relatedPeople: [],
    totalVoiceprintsCount,
    cloudSpeakers,
    workspaceContacts,
    totalWorkspaceContactsCount,
    contacts,
    totalContactsCount,
    isFiltered: true,
  };
}

/**
 * Filter cloud merge targets for `VoiceprintSpeakerSheet` without any truncation cap.
 */
export function filterMergeCandidates(
  allSpeakers: readonly VoiceprintSummary[],
  currentSpeakerId: string | null | undefined,
  query: string
): VoiceprintSummary[] {
  if (!currentSpeakerId) return [];
  const q = query.trim().toLowerCase();
  return allSpeakers.filter((candidate) => {
    if (!candidate.id || candidate.id === currentSpeakerId) return false;
    if (!q) return true;
    return (
      candidate.speaker_name.toLowerCase().includes(q) ||
      (candidate.company?.toLowerCase().includes(q) ?? false) ||
      (candidate.email?.toLowerCase().includes(q) ?? false) ||
      candidate.aliases.some((alias) => alias.toLowerCase().includes(q))
    );
  });
}

export interface SpeakerRenameSubmitSelection {
  name: string;
  email?: string | null;
  company?: string | null;
  phone?: string | null;
  contactRef?: string | null;
}

/**
 * Pure async submission state machine for `SpeakerRenameModal`:
 * - Guards against double-submit via synchronous `inFlightRef`.
 * - Awaits the persistence callback before closing.
 * - Keeps the modal open and surfaces an inline error message on failure.
 */
export async function executeSpeakerRenameSubmit(params: {
  inFlightRef: { current: boolean };
  fromSpeaker: string;
  selection: SpeakerRenameSubmitSelection;
  onConfirm: (
    fromSpeaker: string,
    selection: SpeakerRenameSubmitSelection
  ) => void | Promise<void>;
  onSubmittingChange: (submitting: boolean) => void;
  onError: (message: string | null) => void;
  onClose: () => void;
}): Promise<boolean> {
  if (params.inFlightRef.current) {
    return false;
  }
  params.inFlightRef.current = true;
  params.onSubmittingChange(true);
  params.onError(null);
  try {
    await params.onConfirm(params.fromSpeaker, params.selection);
    params.onClose();
    return true;
  } catch (err) {
    const message =
      err instanceof Error && err.message.trim()
        ? err.message.trim()
        : "Could not save speaker rename. Please try again.";
    params.onError(message);
    return false;
  } finally {
    params.inFlightRef.current = false;
    params.onSubmittingChange(false);
  }
}
