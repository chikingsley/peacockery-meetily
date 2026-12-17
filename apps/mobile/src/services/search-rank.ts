/**
 * Pure 5-tier relevance ranking for people search across Cloud Voiceprints,
 * Workspace Contacts, and Phone Contacts.
 *
 * Tiers (lower is better):
 *  - 0: exact lowercase name match
 *  - 1: name starts with query
 *  - 2: every query token starts a word in name
 *  - 3: query starts a word in company, email local-part, or email domain
 *  - 4: substring match anywhere across searchable fields
 * Returns -1 when not all space-separated tokens match.
 */

interface SearchablePersonFields {
  name: string;
  aliases?: readonly string[];
  company?: string | null;
  emails?: readonly string[];
  phones?: readonly string[];
  role?: string | null;
}

const WORD_SPLIT_RE = /[\s\-_.,/()]+/;

function splitWords(value: string): string[] {
  if (!value) return [];
  return value.split(WORD_SPLIT_RE).filter(Boolean);
}

export function rankSearchMatch(
  fields: SearchablePersonFields,
  rawQuery: string
): number {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return 0;

  const tokens = q.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return 0;

  const nameLow = fields.name.trim().toLowerCase();
  const companyLow = fields.company?.trim().toLowerCase() ?? "";
  const roleLow = fields.role?.trim().toLowerCase() ?? "";
  const aliasesLow = (fields.aliases ?? [])
    .map((alias) => alias.trim().toLowerCase())
    .filter(Boolean);
  const emailsLow = (fields.emails ?? [])
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);
  const phonesLow = (fields.phones ?? [])
    .map((phone) => phone.trim().toLowerCase())
    .filter(Boolean);

  const haystack = [
    nameLow,
    ...aliasesLow,
    companyLow,
    ...emailsLow,
    ...phonesLow,
    roleLow,
  ]
    .filter(Boolean)
    .join(" ");

  if (!tokens.every((tok) => haystack.includes(tok))) {
    return -1;
  }

  if (nameLow === q) {
    return 0;
  }
  if (nameLow.startsWith(q)) {
    return 1;
  }

  const nameWords = splitWords(nameLow);
  if (tokens.every((tok) => nameWords.some((word) => word.startsWith(tok)))) {
    return 2;
  }

  const contextWords: string[] = [];
  if (companyLow) {
    contextWords.push(companyLow, ...splitWords(companyLow));
  }
  for (const email of emailsLow) {
    const atIdx = email.indexOf("@");
    const localPart = atIdx >= 0 ? email.slice(0, atIdx) : email;
    const domain = atIdx >= 0 ? email.slice(atIdx + 1) : "";
    if (localPart) {
      contextWords.push(localPart, ...splitWords(localPart));
    }
    if (domain) {
      contextWords.push(domain, ...splitWords(domain));
    }
  }

  if (
    contextWords.some((word) => word.startsWith(q)) ||
    (tokens.length > 1 &&
      tokens.every((tok) => contextWords.some((word) => word.startsWith(tok))))
  ) {
    return 3;
  }

  return 4;
}
