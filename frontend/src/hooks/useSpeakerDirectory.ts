"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { voiceService } from "@/services/voiceService";
import type {
  KeyStatus,
  OutlookContact,
  OutlookContactsSearchResult,
  VoiceprintSpeakerItem,
} from "@/types/voice";

const SPEAKERS_TTL_MS = 60_000;
const CONTACTS_TTL_MS = 5 * 60_000;
const CONTACT_SEARCH_DEBOUNCE_MS = 200;
const CALENDAR_CHANGED_EVENT = "meetily-calendar-changed";

interface ScopedCacheEntry<T> {
  scopeKey: string;
  data: T;
  fetchedAt: number;
}

let speakersCache: ScopedCacheEntry<VoiceprintSpeakerItem[]> | null = null;
let contactsCache: ScopedCacheEntry<OutlookContactsSearchResult> | null = null;
let speakersCacheEpoch = 0;
let contactsCacheEpoch = 0;

function normalizeAccountKey(accountKey: string | null | undefined): string {
  return (accountKey ?? "").trim().toLowerCase();
}

function normalizeNamespaceKey(
  namespaceKey: string | null | undefined
): string {
  return (namespaceKey ?? "").trim();
}

function normalizeVoiceAccountKey(
  voiceAccountKey: string | null | undefined
): string {
  return (voiceAccountKey ?? "").trim();
}

/**
 * Derive a deterministic, secret-free Voice API account key from base_url + KeyStatus
 * so switching Voice API servers or API keys invalidates cached speakers even on the same namespace.
 */
export function buildVoiceAccountKey(
  baseUrl: string | null | undefined,
  keyStatus:
    | Pick<KeyStatus, "configured" | "fingerprint" | "masked">
    | null
    | undefined
): string {
  const normalizedUrl = (baseUrl ?? "")
    .trim()
    .replace(/\/+$/, "")
    .toLowerCase();

  const keyToken = keyStatus?.configured
    ? (keyStatus.fingerprint ?? keyStatus.masked ?? "configured").trim()
    : "unconfigured";

  return `${normalizedUrl}|${keyToken}`;
}

function isFreshForScope<T>(
  entry: ScopedCacheEntry<T> | null,
  scopeKey: string,
  ttlMs: number
): boolean {
  return (
    entry !== null &&
    entry.scopeKey === scopeKey &&
    Date.now() - entry.fetchedAt < ttlMs
  );
}

function mergeContacts(
  base: OutlookContact[],
  extra: OutlookContact[]
): OutlookContact[] {
  if (extra.length === 0) {
    return base;
  }

  const merged = [...base];
  const seenRefs = new Set<string>();
  const seenEmails = new Set<string>();

  for (const contact of base) {
    // Contact IDs / contact_ref are case-sensitive; email addresses are case-insensitive.
    const ref = contact.contact_ref?.trim();
    const email = contact.email?.trim().toLowerCase();

    if (ref) {
      seenRefs.add(ref);
    }

    if (email) {
      seenEmails.add(email);
    }
  }

  for (const contact of extra) {
    const ref = contact.contact_ref?.trim();
    const email = contact.email?.trim().toLowerCase();

    if ((ref && seenRefs.has(ref)) || (email && seenEmails.has(email))) {
      continue;
    }

    if (ref) {
      seenRefs.add(ref);
    }

    if (email) {
      seenEmails.add(email);
    }

    merged.push(contact);
  }

  return merged;
}

/** Drop cached voiceprint speakers after sync, account/namespace change, or edits in Settings. */
export function invalidateVoiceprintSpeakersCache(): void {
  speakersCacheEpoch += 1;
  speakersCache = null;
}

/** Drop cached Outlook contacts immediately on account disconnect or switch. */
export function clearOutlookContactsCache(): void {
  contactsCacheEpoch += 1;
  contactsCache = null;
}

/** Drop both speaker and directory contact caches (useful in tests or disconnect). */
export function clearSpeakerDirectoryCache(): void {
  invalidateVoiceprintSpeakersCache();
  clearOutlookContactsCache();
}

export interface SpeakerDirectoryOptions {
  accountKey?: string | null;
  namespaceKey?: string | null;
  voiceAccountKey?: string | null;
  query?: string | null;
}

export interface SpeakerDirectoryState {
  voiceprintSpeakers: VoiceprintSpeakerItem[];
  directoryContacts: OutlookContact[];
  contactsTruncated: boolean;
  searchingContacts: boolean;
  loading: boolean;
  searchContacts: (query: string) => void;
}

/**
 * Lazily loads enrolled voiceprint speakers and Outlook contacts when a speaker
 * rename dialog opens, scoping caches by active Outlook account, Voice API account,
 * and voiceprint namespace. When Outlook contacts are truncated past the cached page
 * ceiling, supports debounced server-side `$search` queries merged cleanly into results.
 */
export function useSpeakerDirectory(
  enabled: boolean,
  options?: SpeakerDirectoryOptions
): SpeakerDirectoryState {
  const accountKey = normalizeAccountKey(options?.accountKey);
  const namespaceKey = normalizeNamespaceKey(options?.namespaceKey);
  const voiceAccountKey = normalizeVoiceAccountKey(options?.voiceAccountKey);
  const speakersScopeKey = `${voiceAccountKey}::${namespaceKey}`;

  const [calendarResetTick, setCalendarResetTick] = useState(0);
  const [searchQuery, setSearchQuery] = useState("");

  const [voiceprintSpeakers, setVoiceprintSpeakers] = useState<
    VoiceprintSpeakerItem[]
  >(() =>
    speakersCache?.scopeKey === speakersScopeKey ? speakersCache.data : []
  );

  const [baseContacts, setBaseContacts] = useState<OutlookContact[]>(() =>
    contactsCache?.scopeKey === accountKey ? contactsCache.data.contacts : []
  );

  const [contactsTruncated, setContactsTruncated] = useState<boolean>(() =>
    contactsCache?.scopeKey === accountKey
      ? contactsCache.data.truncated
      : false
  );

  const [remoteSearchContacts, setRemoteSearchContacts] = useState<
    OutlookContact[]
  >([]);

  const [loading, setLoading] = useState(false);
  const [searchingContacts, setSearchingContacts] = useState(false);

  const prevAccountKeyRef = useRef(accountKey);
  const prevSpeakersScopeKeyRef = useRef(speakersScopeKey);
  const searchGenerationRef = useRef(0);

  const searchContacts = useCallback((query: string) => {
    setSearchQuery(query.trim());
  }, []);

  const activeQuery =
    options?.query === undefined ? searchQuery : (options.query ?? "").trim();

  // Immediately clear cached contacts and invalidate in-flight fetches when Outlook disconnects or switches accounts.
  useEffect(() => {
    if (prevAccountKeyRef.current !== accountKey) {
      prevAccountKeyRef.current = accountKey;
      clearOutlookContactsCache();
      searchGenerationRef.current += 1;
      setBaseContacts([]);
      setContactsTruncated(false);
      setRemoteSearchContacts([]);
      setSearchingContacts(false);
    }
  }, [accountKey]);

  // Immediately clear cached speakers and invalidate in-flight fetches when Voice account OR namespace changes.
  useEffect(() => {
    if (prevSpeakersScopeKeyRef.current !== speakersScopeKey) {
      prevSpeakersScopeKeyRef.current = speakersScopeKey;
      invalidateVoiceprintSpeakersCache();
      setVoiceprintSpeakers([]);
    }
  }, [speakersScopeKey]);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }

    const onCalendarChanged = () => {
      clearOutlookContactsCache();
      searchGenerationRef.current += 1;
      setBaseContacts([]);
      setContactsTruncated(false);
      setRemoteSearchContacts([]);
      setSearchingContacts(false);
      setCalendarResetTick((tick) => tick + 1);
    };

    window.addEventListener(CALENDAR_CHANGED_EVENT, onCalendarChanged);

    return () => {
      window.removeEventListener(CALENDAR_CHANGED_EVENT, onCalendarChanged);
    };
  }, []);

  useEffect(() => {
    if (!enabled) {
      return;
    }

    const needSpeakers = !isFreshForScope(
      speakersCache,
      speakersScopeKey,
      SPEAKERS_TTL_MS
    );

    const needContacts = !isFreshForScope(
      contactsCache,
      accountKey,
      CONTACTS_TTL_MS
    );

    if (!needSpeakers && !needContacts) {
      setVoiceprintSpeakers(
        speakersCache?.scopeKey === speakersScopeKey ? speakersCache.data : []
      );
      setBaseContacts(
        contactsCache?.scopeKey === accountKey
          ? contactsCache.data.contacts
          : []
      );
      setContactsTruncated(
        contactsCache?.scopeKey === accountKey
          ? contactsCache.data.truncated
          : false
      );

      return;
    }

    let cancelled = false;
    const reqSpeakersEpoch = speakersCacheEpoch;
    const reqContactsEpoch = contactsCacheEpoch;
    setLoading(true);

    const load = async () => {
      const [speakersRes, contactsRes] = await Promise.allSettled([
        needSpeakers
          ? voiceService.listVoiceprintSpeakers()
          : Promise.resolve(
              speakersCache?.scopeKey === speakersScopeKey
                ? speakersCache.data
                : []
            ),
        needContacts
          ? voiceService.searchOutlookContacts()
          : Promise.resolve(
              contactsCache?.scopeKey === accountKey
                ? contactsCache.data
                : { contacts: [], truncated: false }
            ),
      ]);

      if (cancelled) {
        return;
      }

      if (
        speakersRes.status === "fulfilled" &&
        reqSpeakersEpoch === speakersCacheEpoch
      ) {
        if (needSpeakers) {
          speakersCache = {
            data: speakersRes.value,
            fetchedAt: Date.now(),
            scopeKey: speakersScopeKey,
          };
        }

        setVoiceprintSpeakers(speakersRes.value);
      }

      if (
        contactsRes.status === "fulfilled" &&
        reqContactsEpoch === contactsCacheEpoch
      ) {
        if (needContacts) {
          contactsCache = {
            data: contactsRes.value,
            fetchedAt: Date.now(),
            scopeKey: accountKey,
          };
        }

        setBaseContacts(contactsRes.value.contacts);
        setContactsTruncated(contactsRes.value.truncated);
      }

      setLoading(false);
    };

    void load();

    return () => {
      cancelled = true;
    };
  }, [enabled, accountKey, speakersScopeKey, calendarResetTick]);

  // Debounced server-side `$search` fallback when the cached Outlook directory was truncated.
  useEffect(() => {
    if (!enabled || !contactsTruncated) {
      searchGenerationRef.current += 1;
      setSearchingContacts(false);

      if (!enabled) {
        setRemoteSearchContacts([]);
        setSearchQuery("");
      }

      return;
    }

    const trimmed = activeQuery.trim();

    if (!trimmed) {
      searchGenerationRef.current += 1;
      setSearchingContacts(false);
      setRemoteSearchContacts([]);

      return;
    }

    let cancelled = false;
    const reqGen = searchGenerationRef.current + 1;
    searchGenerationRef.current = reqGen;
    const reqContactsEpoch = contactsCacheEpoch;
    setSearchingContacts(true);

    const timer = setTimeout(() => {
      void voiceService
        .searchOutlookContacts(trimmed)
        .then((result) => {
          if (
            cancelled ||
            reqGen !== searchGenerationRef.current ||
            reqContactsEpoch !== contactsCacheEpoch
          ) {
            return;
          }

          setRemoteSearchContacts(result.contacts);
          setSearchingContacts(false);
        })
        .catch(() => {
          if (
            cancelled ||
            reqGen !== searchGenerationRef.current ||
            reqContactsEpoch !== contactsCacheEpoch
          ) {
            return;
          }

          setSearchingContacts(false);
        });
    }, CONTACT_SEARCH_DEBOUNCE_MS);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [enabled, contactsTruncated, activeQuery, accountKey, calendarResetTick]);

  const directoryContacts = useMemo(
    () => mergeContacts(baseContacts, remoteSearchContacts),
    [baseContacts, remoteSearchContacts]
  );

  return {
    contactsTruncated,
    directoryContacts,
    loading,
    searchContacts,
    searchingContacts,
    voiceprintSpeakers,
  };
}
