"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { voiceService } from "@/services/voiceService";
import type {
  KeyStatus,
  OutlookContact,
  OutlookContactsSearchResult,
  VoiceprintSpeakerItem,
  WorkspaceContact,
  WorkspaceContactsSearchResult,
} from "@/types/voice";

const SPEAKERS_TTL_MS = 60_000;
const CONTACTS_TTL_MS = 5 * 60_000;
const CONTACT_SEARCH_DEBOUNCE_MS = 200;
const CALENDAR_CHANGED_EVENT = "meetily-calendar-changed";
const WORKSPACE_CHANGED_EVENT = "meetily-workspace-changed";

interface ScopedCacheEntry<T> {
  scopeKey: string;
  data: T;
  fetchedAt: number;
}

let speakersCache: ScopedCacheEntry<VoiceprintSpeakerItem[]> | null = null;
let contactsCache: ScopedCacheEntry<OutlookContactsSearchResult> | null = null;

let workspaceContactsCache: ScopedCacheEntry<WorkspaceContactsSearchResult> | null =
  null;

let speakersCacheEpoch = 0;
let contactsCacheEpoch = 0;
let workspaceContactsCacheEpoch = 0;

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

function normalizeWorkspaceScope(
  workspaceScope: string | null | undefined
): string {
  return (workspaceScope ?? "").trim();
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

function workspaceContactToDirectoryContact(
  contact: WorkspaceContact
): OutlookContact {
  return {
    company: contact.company,
    contact_ref: contact.contact_ref || `workspace:${contact.id}`,
    display_name: contact.display_name,
    email: contact.email,
    phone: contact.phone,
  };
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
  const seenEmailsAll = new Set<string>();
  const seenEmailsWithoutRef = new Set<string>();

  for (const contact of base) {
    // Contact IDs / contact_ref are exact case-sensitive identifiers;
    // email addresses are case-insensitive and only deduplicate when at least one record has no ref.
    const ref = contact.contact_ref?.trim() ?? "";
    const email = contact.email?.trim().toLowerCase() ?? "";

    if (ref) {
      seenRefs.add(ref);
    }

    if (email) {
      seenEmailsAll.add(email);

      if (!ref) {
        seenEmailsWithoutRef.add(email);
      }
    }
  }

  for (const contact of extra) {
    const ref = contact.contact_ref?.trim() ?? "";
    const email = contact.email?.trim().toLowerCase() ?? "";

    if (ref) {
      if (seenRefs.has(ref)) {
        continue;
      }

      if (email && seenEmailsWithoutRef.has(email)) {
        continue;
      }

      seenRefs.add(ref);

      if (email) {
        seenEmailsAll.add(email);
      }
    } else {
      if (email && seenEmailsAll.has(email)) {
        continue;
      }

      if (email) {
        seenEmailsAll.add(email);
        seenEmailsWithoutRef.add(email);
      }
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

/** Drop cached Workspace contacts immediately on workspace disconnect or switch. */
export function clearWorkspaceContactsCache(): void {
  workspaceContactsCacheEpoch += 1;
  workspaceContactsCache = null;
}

/** Drop speaker, Outlook contact, and Workspace contact caches (useful in tests or disconnect). */
export function clearSpeakerDirectoryCache(): void {
  invalidateVoiceprintSpeakersCache();
  clearOutlookContactsCache();
  clearWorkspaceContactsCache();
}

export interface SpeakerDirectoryOptions {
  accountKey?: string | null;
  namespaceKey?: string | null;
  voiceAccountKey?: string | null;
  workspaceScope?: string | null;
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
 * Lazily loads enrolled voiceprint speakers, Outlook contacts, and optional Workspace Sync
 * contacts when a speaker rename dialog opens, scoping caches by active Outlook account,
 * Voice API account + namespace, and Workspace Sync fingerprint.
 */
export function useSpeakerDirectory(
  enabled: boolean,
  options?: SpeakerDirectoryOptions
): SpeakerDirectoryState {
  const accountKey = normalizeAccountKey(options?.accountKey);
  const namespaceKey = normalizeNamespaceKey(options?.namespaceKey);
  const voiceAccountKey = normalizeVoiceAccountKey(options?.voiceAccountKey);
  const workspaceScope = normalizeWorkspaceScope(options?.workspaceScope);
  const speakersScopeKey = `${voiceAccountKey}::${namespaceKey}`;

  const [calendarResetTick, setCalendarResetTick] = useState(0);
  const [workspaceResetTick, setWorkspaceResetTick] = useState(0);
  const [searchQuery, setSearchQuery] = useState("");

  const [voiceprintSpeakers, setVoiceprintSpeakers] = useState<
    VoiceprintSpeakerItem[]
  >(() =>
    speakersCache?.scopeKey === speakersScopeKey ? speakersCache.data : []
  );

  const [baseContacts, setBaseContacts] = useState<OutlookContact[]>(() =>
    contactsCache?.scopeKey === accountKey ? contactsCache.data.contacts : []
  );

  const [outlookTruncated, setOutlookTruncated] = useState<boolean>(() =>
    contactsCache?.scopeKey === accountKey
      ? contactsCache.data.truncated
      : false
  );

  const [workspaceContacts, setWorkspaceContacts] = useState<OutlookContact[]>(
    () =>
      workspaceScope && workspaceContactsCache?.scopeKey === workspaceScope
        ? workspaceContactsCache.data.contacts.map(
            workspaceContactToDirectoryContact
          )
        : []
  );

  const [workspaceTruncated, setWorkspaceTruncated] = useState<boolean>(() =>
    workspaceScope && workspaceContactsCache?.scopeKey === workspaceScope
      ? workspaceContactsCache.data.truncated
      : false
  );

  const [remoteSearchContacts, setRemoteSearchContacts] = useState<
    OutlookContact[]
  >([]);

  const [loading, setLoading] = useState(false);
  const [searchingContacts, setSearchingContacts] = useState(false);

  const prevAccountKeyRef = useRef(accountKey);
  const prevSpeakersScopeKeyRef = useRef(speakersScopeKey);
  const prevWorkspaceScopeRef = useRef(workspaceScope);
  const searchGenerationRef = useRef(0);

  const searchContacts = useCallback((query: string) => {
    setSearchQuery(query.trim());
  }, []);

  const activeQuery =
    options?.query === undefined ? searchQuery : (options.query ?? "").trim();

  // Immediately clear cached Outlook contacts when Outlook disconnects or switches accounts.
  useEffect(() => {
    if (prevAccountKeyRef.current !== accountKey) {
      prevAccountKeyRef.current = accountKey;
      clearOutlookContactsCache();
      searchGenerationRef.current += 1;
      setBaseContacts([]);
      setOutlookTruncated(false);
      setRemoteSearchContacts([]);
      setSearchingContacts(false);
    }
  }, [accountKey]);

  // Immediately clear cached Workspace contacts when Workspace disconnects or switches scope.
  useEffect(() => {
    if (prevWorkspaceScopeRef.current !== workspaceScope) {
      prevWorkspaceScopeRef.current = workspaceScope;
      clearWorkspaceContactsCache();
      searchGenerationRef.current += 1;
      setWorkspaceContacts([]);
      setWorkspaceTruncated(false);
      setRemoteSearchContacts([]);
      setSearchingContacts(false);
    }
  }, [workspaceScope]);

  // Immediately clear cached speakers when Voice account OR namespace changes.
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
      setOutlookTruncated(false);
      setRemoteSearchContacts([]);
      setSearchingContacts(false);
      setCalendarResetTick((tick) => tick + 1);
    };

    const onWorkspaceChanged = () => {
      clearWorkspaceContactsCache();
      searchGenerationRef.current += 1;
      setWorkspaceContacts([]);
      setWorkspaceTruncated(false);
      setRemoteSearchContacts([]);
      setSearchingContacts(false);
      setWorkspaceResetTick((tick) => tick + 1);
    };

    window.addEventListener(CALENDAR_CHANGED_EVENT, onCalendarChanged);
    window.addEventListener(WORKSPACE_CHANGED_EVENT, onWorkspaceChanged);

    return () => {
      window.removeEventListener(CALENDAR_CHANGED_EVENT, onCalendarChanged);
      window.removeEventListener(WORKSPACE_CHANGED_EVENT, onWorkspaceChanged);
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

    const needWorkspaceContacts =
      workspaceScope.length > 0 &&
      !isFreshForScope(workspaceContactsCache, workspaceScope, CONTACTS_TTL_MS);

    if (!needSpeakers && !needContacts && !needWorkspaceContacts) {
      setVoiceprintSpeakers(
        speakersCache?.scopeKey === speakersScopeKey ? speakersCache.data : []
      );
      setBaseContacts(
        contactsCache?.scopeKey === accountKey
          ? contactsCache.data.contacts
          : []
      );
      setOutlookTruncated(
        contactsCache?.scopeKey === accountKey
          ? contactsCache.data.truncated
          : false
      );
      setWorkspaceContacts(
        workspaceScope && workspaceContactsCache?.scopeKey === workspaceScope
          ? workspaceContactsCache.data.contacts.map(
              workspaceContactToDirectoryContact
            )
          : []
      );
      setWorkspaceTruncated(
        workspaceScope && workspaceContactsCache?.scopeKey === workspaceScope
          ? workspaceContactsCache.data.truncated
          : false
      );

      return;
    }

    let cancelled = false;
    const reqSpeakersEpoch = speakersCacheEpoch;
    const reqContactsEpoch = contactsCacheEpoch;
    const reqWorkspaceEpoch = workspaceContactsCacheEpoch;
    setLoading(true);

    const load = async () => {
      const [speakersRes, contactsRes, workspaceRes] = await Promise.allSettled(
        [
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
          needWorkspaceContacts
            ? voiceService.searchWorkspaceContacts()
            : Promise.resolve(
                workspaceScope &&
                  workspaceContactsCache?.scopeKey === workspaceScope
                  ? workspaceContactsCache.data
                  : {
                      contacts: [],
                      total: 0,
                      truncated: false,
                      updated_at: null,
                    }
              ),
        ]
      );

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
        setOutlookTruncated(contactsRes.value.truncated);
      }

      if (
        workspaceRes.status === "fulfilled" &&
        reqWorkspaceEpoch === workspaceContactsCacheEpoch
      ) {
        if (needWorkspaceContacts && workspaceScope) {
          workspaceContactsCache = {
            data: workspaceRes.value,
            fetchedAt: Date.now(),
            scopeKey: workspaceScope,
          };
        }

        setWorkspaceContacts(
          workspaceScope
            ? workspaceRes.value.contacts.map(
                workspaceContactToDirectoryContact
              )
            : []
        );
        setWorkspaceTruncated(
          workspaceScope ? workspaceRes.value.truncated : false
        );
      }

      setLoading(false);
    };

    void load();

    return () => {
      cancelled = true;
    };
  }, [
    enabled,
    accountKey,
    speakersScopeKey,
    workspaceScope,
    calendarResetTick,
    workspaceResetTick,
  ]);

  const contactsTruncated = outlookTruncated || workspaceTruncated;

  // Debounced server-side search fallback when either directory cache was truncated.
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
    const reqWorkspaceEpoch = workspaceContactsCacheEpoch;
    setSearchingContacts(true);

    const timer = setTimeout(() => {
      const promises: Promise<OutlookContact[]>[] = [];

      if (outlookTruncated) {
        promises.push(
          voiceService
            .searchOutlookContacts(trimmed)
            .then((res) => res.contacts)
            .catch(() => [])
        );
      }

      if (workspaceTruncated && workspaceScope) {
        promises.push(
          voiceService
            .searchWorkspaceContacts(trimmed)
            .then((res) => res.contacts.map(workspaceContactToDirectoryContact))
            .catch(() => [])
        );
      }

      void Promise.all(promises).then((batches) => {
        if (
          cancelled ||
          reqGen !== searchGenerationRef.current ||
          reqContactsEpoch !== contactsCacheEpoch ||
          reqWorkspaceEpoch !== workspaceContactsCacheEpoch
        ) {
          return;
        }

        let combined: OutlookContact[] = [];

        for (const batch of batches) {
          combined = mergeContacts(combined, batch);
        }

        setRemoteSearchContacts(combined);
        setSearchingContacts(false);
      });
    }, CONTACT_SEARCH_DEBOUNCE_MS);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    enabled,
    contactsTruncated,
    outlookTruncated,
    workspaceTruncated,
    workspaceScope,
    activeQuery,
    accountKey,
    calendarResetTick,
    workspaceResetTick,
  ]);

  const directoryContacts = useMemo(() => {
    const withWorkspace = mergeContacts(baseContacts, workspaceContacts);

    return mergeContacts(withWorkspace, remoteSearchContacts);
  }, [baseContacts, workspaceContacts, remoteSearchContacts]);

  return {
    contactsTruncated,
    directoryContacts,
    loading,
    searchContacts,
    searchingContacts,
    voiceprintSpeakers,
  };
}
