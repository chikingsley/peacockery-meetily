/**
 * Lazy, permission-safe Phone Contacts reader & in-memory cache built on
 * `expo-contacts` (SDK 58 `Contact.getAllDetails` API). Never prompts on boot;
 * only prompts on explicit user action, and degrades gracefully to `[]` if
 * permission is denied or when running in non-native test environments.
 */

import type * as ExpoContactsModule from "expo-contacts";

export type ContactsPermissionStatus =
  | "granted"
  | "denied"
  | "undetermined"
  | "unavailable";

export interface PhoneContact {
  id: string;
  name: string;
  email: string | null;
  emails: string[];
  phone: string | null;
  phones: string[];
  company: string | null;
  contactRef: string;
}

export interface RawPhoneContactInput {
  id: string;
  fullName?: string | null;
  givenName?: string | null;
  familyName?: string | null;
  company?: string | null;
  emails?: readonly { address?: string | null; email?: string | null }[];
  phones?: readonly { number?: string | null }[];
}

export interface ContactsAdapter {
  getPermissionStatus(): Promise<ContactsPermissionStatus>;
  requestPermission(): Promise<ContactsPermissionStatus>;
  fetchContacts(): Promise<PhoneContact[]>;
}

const WHITESPACE_RE = /\s+/gu;

function cleanString(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value.trim().replace(WHITESPACE_RE, " ");
  return cleaned.length > 0 ? cleaned : null;
}

export function normalizePhoneContact(
  raw: RawPhoneContactInput
): PhoneContact | null {
  const id = cleanString(raw.id);
  if (!id) return null;

  const fullName = cleanString(raw.fullName);
  const partsName = cleanString(
    [raw.givenName, raw.familyName].filter(Boolean).join(" ")
  );
  const name = fullName ?? partsName;
  if (!name) return null;

  const emails: string[] = [];
  const seenEmails = new Set<string>();
  for (const entry of raw.emails ?? []) {
    const addr = cleanString(entry.address ?? entry.email);
    if (!addr) continue;
    const key = addr.toLowerCase();
    if (!seenEmails.has(key)) {
      seenEmails.add(key);
      emails.push(addr);
    }
  }

  const phones: string[] = [];
  const seenPhones = new Set<string>();
  for (const entry of raw.phones ?? []) {
    const num = cleanString(entry.number);
    if (!num) continue;
    if (!seenPhones.has(num)) {
      seenPhones.add(num);
      phones.push(num);
    }
  }

  const company = cleanString(raw.company);
  const contactRef = id.startsWith("phone:") ? id : `phone:${id}`;

  return {
    id,
    name,
    email: emails[0] ?? null,
    emails,
    phone: phones[0] ?? null,
    phones,
    company,
    contactRef,
  };
}

export function filterPhoneContacts(
  contacts: readonly PhoneContact[],
  query: string,
  options?: { limit?: number }
): PhoneContact[] {
  const q = query.trim().toLowerCase();
  if (!q) {
    return options?.limit !== undefined
      ? contacts.slice(0, options.limit)
      : [...contacts];
  }

  const scored: { contact: PhoneContact; rank: number }[] = [];
  for (const contact of contacts) {
    const nameLow = contact.name.toLowerCase();
    const companyLow = contact.company?.toLowerCase() ?? "";
    const emailMatch = contact.emails.some((e) => e.toLowerCase().includes(q));
    const phoneMatch = contact.phones.some((p) => p.toLowerCase().includes(q));

    let rank = -1;
    if (nameLow === q) {
      rank = 0;
    } else if (nameLow.startsWith(q)) {
      rank = 1;
    } else if (nameLow.includes(q)) {
      rank = 2;
    } else if (companyLow.includes(q)) {
      rank = 3;
    } else if (emailMatch) {
      rank = 4;
    } else if (phoneMatch) {
      rank = 5;
    }

    if (rank >= 0) {
      scored.push({ contact, rank });
    }
  }

  scored.sort(
    (a, b) =>
      a.rank - b.rank ||
      a.contact.name.localeCompare(b.contact.name, undefined, {
        sensitivity: "base",
      })
  );

  const results = scored.map((item) => item.contact);
  return options?.limit !== undefined ? results.slice(0, options.limit) : results;
}

function loadExpoContactsModule(): typeof ExpoContactsModule | null {
  try {
    // Dynamic require avoids evaluating native Expo module classes in Bun unit tests.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require("expo-contacts") as typeof ExpoContactsModule;
  } catch {
    return null;
  }
}

function mapExpoPermission(status: string | undefined): ContactsPermissionStatus {
  if (status === "granted") return "granted";
  if (status === "denied") return "denied";
  if (status === "undetermined") return "undetermined";
  return "unavailable";
}

function createNativeExpoContactsAdapter(): ContactsAdapter {
  return {
    async getPermissionStatus(): Promise<ContactsPermissionStatus> {
      const mod = loadExpoContactsModule();
      if (!mod?.getPermissionsAsync) {
        return "unavailable";
      }
      try {
        const res = await mod.getPermissionsAsync();
        return mapExpoPermission(res?.status);
      } catch {
        return "unavailable";
      }
    },

    async requestPermission(): Promise<ContactsPermissionStatus> {
      const mod = loadExpoContactsModule();
      if (!mod?.requestPermissionsAsync) {
        return "unavailable";
      }
      try {
        const res = await mod.requestPermissionsAsync();
        return mapExpoPermission(res?.status);
      } catch {
        return "unavailable";
      }
    },

    async fetchContacts(): Promise<PhoneContact[]> {
      const mod = loadExpoContactsModule();
      if (!mod?.Contact?.getAllDetails || !mod.ContactField) {
        return [];
      }
      try {
        const fields = [
          mod.ContactField.FULL_NAME,
          mod.ContactField.GIVEN_NAME,
          mod.ContactField.FAMILY_NAME,
          mod.ContactField.COMPANY,
          mod.ContactField.EMAILS,
          mod.ContactField.PHONES,
        ] as const;
        const rows = await mod.Contact.getAllDetails(fields, {
          sortOrder: mod.ContactsSortOrder?.GivenName,
        });
        const out: PhoneContact[] = [];
        for (const row of rows ?? []) {
          const normalized = normalizePhoneContact({
            id: row.id,
            fullName: row.fullName,
            givenName: row.givenName,
            familyName: row.familyName,
            company: row.company,
            emails: row.emails,
            phones: row.phones,
          });
          if (normalized) {
            out.push(normalized);
          }
        }
        return out.sort((a, b) =>
          a.name.localeCompare(b.name, undefined, { sensitivity: "base" })
        );
      } catch {
        return [];
      }
    },
  };
}

export class PhoneContactsService {
  private cache: PhoneContact[] | null = null;
  private inflightFetch: Promise<PhoneContact[]> | null = null;

  constructor(private readonly adapter: ContactsAdapter) {}

  clearCache(): void {
    this.cache = null;
  }

  getCachedContacts(): PhoneContact[] {
    return this.cache ?? [];
  }

  async getPermissionStatus(): Promise<ContactsPermissionStatus> {
    try {
      return await this.adapter.getPermissionStatus();
    } catch {
      return "unavailable";
    }
  }

  /**
   * Checks permission WITHOUT showing any OS dialog. If already granted,
   * loads and caches contacts (or returns cached contacts immediately).
   */
  async loadIfGranted(options?: {
    forceRefresh?: boolean;
  }): Promise<{ status: ContactsPermissionStatus; contacts: PhoneContact[] }> {
    const status = await this.getPermissionStatus();
    if (status !== "granted") {
      return { status, contacts: [] };
    }
    const contacts = await this.loadCached(options?.forceRefresh === true);
    return { status: "granted", contacts };
  }

  /**
   * Explicitly requests Contacts permission on user action. If granted,
   * fetches and caches phone contacts; otherwise returns `[]` cleanly.
   */
  async requestAndLoad(options?: {
    forceRefresh?: boolean;
  }): Promise<{ status: ContactsPermissionStatus; contacts: PhoneContact[] }> {
    let status: ContactsPermissionStatus;
    try {
      status = await this.adapter.requestPermission();
    } catch {
      return { status: "unavailable", contacts: [] };
    }
    if (status !== "granted") {
      return { status, contacts: [] };
    }
    const contacts = await this.loadCached(options?.forceRefresh === true);
    return { status: "granted", contacts };
  }

  private async loadCached(forceRefresh: boolean): Promise<PhoneContact[]> {
    if (!forceRefresh && this.cache !== null) {
      return this.cache;
    }
    if (!forceRefresh && this.inflightFetch) {
      return this.inflightFetch;
    }
    this.inflightFetch = (async () => {
      try {
        const fetched = await this.adapter.fetchContacts();
        this.cache = fetched;
        return fetched;
      } catch {
        return this.cache ?? [];
      } finally {
        this.inflightFetch = null;
      }
    })();
    return this.inflightFetch;
  }
}

const defaultContactsService = new PhoneContactsService(
  createNativeExpoContactsAdapter()
);

export function getContactsPermissionStatus(): Promise<ContactsPermissionStatus> {
  return defaultContactsService.getPermissionStatus();
}

export function loadPhoneContactsIfGranted(options?: {
  forceRefresh?: boolean;
}): Promise<{ status: ContactsPermissionStatus; contacts: PhoneContact[] }> {
  return defaultContactsService.loadIfGranted(options);
}

export function requestAndLoadPhoneContacts(options?: {
  forceRefresh?: boolean;
}): Promise<{ status: ContactsPermissionStatus; contacts: PhoneContact[] }> {
  return defaultContactsService.requestAndLoad(options);
}

export function clearPhoneContactsCache(): void {
  defaultContactsService.clearCache();
}
