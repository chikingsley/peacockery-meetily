/**
 * Scoped Workspace Sync coordinator and pure helpers for Mobile.
 * Zero React Native / Expo runtime imports so Bun unit tests cover every invariant directly.
 */

import {
  canonicalPersonName,
  isGenericSpeakerLabel,
  normalizeWorkspaceUrl,
  WorkspaceApiClient,
  type WorkspaceAgendaEvent,
  type WorkspaceAgendaResponse,
  type WorkspaceBrief,
  type WorkspaceContact,
  type WorkspaceStatusResponse,
} from "@peacockery-meetily/shared";

import { rankSearchMatch } from "./search-rank";

export interface WorkspaceSyncSnapshot {
  workspaceScope: string;
  agenda: WorkspaceAgendaResponse | null;
  briefsByKey: Record<string, WorkspaceBrief>;
  contacts: WorkspaceContact[];
  lastSyncedAt: string | null;
  syncing: boolean;
  lastSyncError: string | null;
}

export function createEmptyWorkspaceSnapshot(
  workspaceScope = ""
): WorkspaceSyncSnapshot {
  return {
    workspaceScope,
    agenda: null,
    briefsByKey: {},
    contacts: [],
    lastSyncedAt: null,
    syncing: false,
    lastSyncError: null,
  };
}

export interface MeetingContextHints {
  keyterms: string[];
  priorLabels: string[];
  participantNames: string[];
  participantEmails: string[];
}

const TRAILING_PARENS_RE = /\s*[(\uFF08][^()\uFF08\uFF09]*[)\uFF09]\s*$/;
const UNCLOSED_PAREN_RE = /^(.+?)\s*[(\uFF08][^()\uFF08\uFF09]+$/;
const CREDENTIAL_OR_CORP_SUFFIX_RE =
  /^(?:jr\.?|sr\.?|ii|iii|iv|v|phd|ph\.d\.?|md|m\.d\.?|pe|p\.e\.?|cpa|esq\.?|inc\.?|llc|ltd\.?|corp\.?|co\.?)$/i;

/** Strip generic trailing organization tags and normalize whitespace / `Last, First`. */
function cleanAgendaPersonName(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let value = raw.trim().replace(/\s+/g, " ");
  if (!value || value.includes("@")) return null;

  while (TRAILING_PARENS_RE.test(value)) {
    value = value.replace(TRAILING_PARENS_RE, "").trim();
  }
  const unclosed = value.match(UNCLOSED_PAREN_RE);
  if (unclosed?.[1]?.trim()) {
    value = unclosed[1].trim();
  }

  const comma = value.indexOf(",");
  if (comma !== -1 && !value.includes(",", comma + 1)) {
    const left = value.slice(0, comma).trim();
    const right = value.slice(comma + 1).trim();
    if (left && right && !CREDENTIAL_OR_CORP_SUFFIX_RE.test(right)) {
      value = `${right} ${left}`;
    }
  }

  const cleaned = value.trim().replace(/\s+/g, " ");
  if (!cleaned || cleaned.length > 60 || !/\p{L}/u.test(cleaned)) {
    return null;
  }
  return cleaned;
}

/**
 * Extract cleaned invitee & organizer hints for ASR `keyterms`, voiceprint `prior_labels`,
 * and quick-pick speaker rename suggestions on Mobile.
 */
export function extractMeetingContextHints(
  event: WorkspaceAgendaEvent | null | undefined,
  meLabel?: string | null
): MeetingContextHints {
  if (!event) {
    return {
      keyterms: [],
      priorLabels: [],
      participantNames: [],
      participantEmails: [],
    };
  }

  const candidates = event.organizer
    ? [event.organizer, ...event.invitees]
    : [...event.invitees];

  const keyterms: string[] = [];
  const priorLabels: string[] = [];
  const participantNames: string[] = [];
  const participantEmails: string[] = [];
  const seenKeyterms = new Set<string>();
  const seenPriors = new Set<string>();
  const seenParticipants = new Set<string>();
  const seenEmails = new Set<string>();

  for (const person of candidates) {
    const rawEmail = person.email?.trim();
    if (rawEmail && rawEmail.includes("@")) {
      const emailLow = rawEmail.toLowerCase();
      if (!seenEmails.has(emailLow)) {
        seenEmails.add(emailLow);
        participantEmails.push(rawEmail);
      }
    }

    const cleaned = cleanAgendaPersonName(person.name);
    if (!cleaned) continue;
    const low = cleaned.toLowerCase();

    if (!seenParticipants.has(low) && !isGenericSpeakerLabel(cleaned)) {
      seenParticipants.add(low);
      participantNames.push(cleaned);
    }

    if (keyterms.length < 12 && !seenKeyterms.has(low)) {
      seenKeyterms.add(low);
      keyterms.push(cleaned);
    }

    const canon = canonicalPersonName(cleaned, meLabel);
    if (canon) {
      const canonLow = canon.toLowerCase();
      if (!seenPriors.has(canonLow)) {
        seenPriors.add(canonLow);
        priorLabels.push(canon);
      }
    }
  }

  return { keyterms, priorLabels, participantNames, participantEmails };
}

const GENERIC_MEETING_TITLES = new Set([
  "meeting",
  "new recording",
  "recording",
  "untitled",
]);
const AUTO_GENERATED_MEETING_TITLE_RE =
  /^(?:meeting\s+\d{4}-\d{2}-\d{2}|recording\b|untitled\b|new\s+recording\b)/i;
const AGENDA_MATCH_LEAD_MS = 10 * 60_000;
const AGENDA_TITLE_FALLBACK_WINDOW_MS = 6 * 3600_000;

function normalizeTitleForMatch(raw: string | null | undefined): string {
  return (raw ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

function isPlaceholderMeetingTitle(normalizedTitle: string): boolean {
  return (
    normalizedTitle.length < 3 ||
    GENERIC_MEETING_TITLES.has(normalizedTitle) ||
    AUTO_GENERATED_MEETING_TITLE_RE.test(normalizedTitle)
  );
}

function resolveAgendaReferenceTimeMs(
  meeting: {
    created_at?: string | null;
    referenceTimeMs?: number | null;
  },
  options?: { referenceTimeMs?: number | null }
): number {
  if (meeting.created_at) {
    const parsed = Date.parse(meeting.created_at);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  const explicit = options?.referenceTimeMs ?? meeting.referenceTimeMs;
  if (typeof explicit === "number" && Number.isFinite(explicit)) {
    return explicit;
  }
  return Number.NaN;
}

/**
 * Derive the best matching calendar event for a meeting.
 * Requires a valid recording timestamp (`meeting.created_at` or `options.referenceTimeMs`).
 * Prefers events whose `[start - 10min, end]` window contains the reference timestamp
 * (boosting title matches among overlapping events), falling back to an exact
 * case-insensitive non-placeholder title match strictly within +/-6 hours.
 */
export function matchAgendaEventForMeeting(
  meeting:
    | {
        title?: string | null;
        created_at?: string | null;
        referenceTimeMs?: number | null;
      }
    | null
    | undefined,
  events: readonly WorkspaceAgendaEvent[] | null | undefined,
  options?: { referenceTimeMs?: number | null }
): WorkspaceAgendaEvent | null {
  if (!meeting || !events || events.length === 0) {
    return null;
  }

  const referenceMs = resolveAgendaReferenceTimeMs(meeting, options);
  if (!Number.isFinite(referenceMs)) {
    return null;
  }

  const meetingTitleNorm = normalizeTitleForMatch(meeting.title);
  const isPlaceholderTitle = isPlaceholderMeetingTitle(meetingTitleNorm);

  const timeMatches: {
    event: WorkspaceAgendaEvent;
    titleScore: number;
    startDelta: number;
    duration: number;
  }[] = [];

  for (const ev of events) {
    const startMs = Date.parse(ev.start);
    const endMs = Date.parse(ev.end);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) continue;
    const effectiveEndMs = Math.max(startMs, endMs);
    if (
      referenceMs >= startMs - AGENDA_MATCH_LEAD_MS &&
      referenceMs <= effectiveEndMs
    ) {
      const evTitleNorm = normalizeTitleForMatch(ev.title);
      let titleScore = 0;
      if (!isPlaceholderTitle && evTitleNorm) {
        if (evTitleNorm === meetingTitleNorm) {
          titleScore = 2;
        } else if (
          meetingTitleNorm.length >= 4 &&
          evTitleNorm.length >= 4 &&
          (evTitleNorm.includes(meetingTitleNorm) ||
            meetingTitleNorm.includes(evTitleNorm))
        ) {
          titleScore = 1;
        }
      }
      timeMatches.push({
        event: ev,
        titleScore,
        startDelta: Math.abs(referenceMs - startMs),
        duration: Math.max(0, effectiveEndMs - startMs),
      });
    }
  }

  if (timeMatches.length > 0) {
    timeMatches.sort(
      (a, b) =>
        b.titleScore - a.titleScore ||
        a.startDelta - b.startDelta ||
        a.duration - b.duration
    );
    return timeMatches[0].event;
  }

  if (isPlaceholderTitle) {
    return null;
  }

  const titleMatches: {
    event: WorkspaceAgendaEvent;
    windowDistance: number;
    startDelta: number;
    duration: number;
  }[] = [];

  for (const ev of events) {
    if (normalizeTitleForMatch(ev.title) !== meetingTitleNorm) continue;
    const startMs = Date.parse(ev.start);
    const endMs = Date.parse(ev.end);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) continue;
    const effectiveEndMs = Math.max(startMs, endMs);
    const windowDistance =
      referenceMs < startMs
        ? startMs - referenceMs
        : referenceMs > effectiveEndMs
          ? referenceMs - effectiveEndMs
          : 0;
    if (windowDistance <= AGENDA_TITLE_FALLBACK_WINDOW_MS) {
      titleMatches.push({
        event: ev,
        windowDistance,
        startDelta: Math.abs(referenceMs - startMs),
        duration: Math.max(0, effectiveEndMs - startMs),
      });
    }
  }

  if (titleMatches.length === 0) {
    return null;
  }

  titleMatches.sort(
    (a, b) =>
      a.windowDistance - b.windowDistance ||
      a.startDelta - b.startDelta ||
      a.duration - b.duration
  );
  return titleMatches[0].event;
}

/** Select active and upcoming meetings within [-2h, +48h], sorted chronologically. */
export function selectUpcomingAgendaEvents(
  events: readonly WorkspaceAgendaEvent[],
  nowMs = Date.now()
): WorkspaceAgendaEvent[] {
  const minEndMs = nowMs - 2 * 3600_000;
  const maxStartMs = nowMs + 48 * 3600_000;
  return events
    .filter((ev) => {
      const startMs = Date.parse(ev.start);
      const endMs = Date.parse(ev.end);
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return false;
      return endMs >= minEndMs && startMs <= maxStartMs;
    })
    .sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
}

/**
 * Filter workspace contacts without collapsing distinct same-name people.
 * Case-sensitive `id` is preserved verbatim on every entry.
 */
export function filterWorkspaceContacts(
  contacts: readonly WorkspaceContact[],
  query: string,
  options?: { limit?: number }
): WorkspaceContact[] {
  const q = query.trim().toLowerCase();
  if (!q) {
    return options?.limit !== undefined
      ? contacts.slice(0, options.limit)
      : [...contacts];
  }

  const scored: { contact: WorkspaceContact; rank: number }[] = [];

  for (const contact of contacts) {
    const rank = rankSearchMatch(
      {
        name: contact.display_name,
        company: contact.company,
        emails: contact.email ? [contact.email] : [],
        phones: contact.phone ? [contact.phone] : [],
        role: contact.role,
      },
      q
    );
    if (rank >= 0) {
      scored.push({ contact, rank });
    }
  }

  scored.sort(
    (a, b) =>
      a.rank - b.rank ||
      a.contact.display_name.localeCompare(b.contact.display_name, undefined, {
        sensitivity: "base",
      }) ||
      (a.contact.id < b.contact.id ? -1 : a.contact.id > b.contact.id ? 1 : 0)
  );

  const list = scored.map((entry) => entry.contact);
  return options?.limit !== undefined ? list.slice(0, options.limit) : list;
}

export interface WorkspaceSyncRequest {
  client: WorkspaceApiClient;
}

/**
 * Scoped Workspace Sync coordinator with explicit active target scope and generation invalidation.
 * Binding `activeTargetScope` via `setActiveScope(scope)` and clearing it to `null` on `clear()`
 * ensures stale clients are rejected before any HTTP request is issued or any state is published.
 */
export class WorkspaceSyncCoordinator {
  private activeTargetScope: string | null = null;
  private generation = 0;
  private snapshot: WorkspaceSyncSnapshot = createEmptyWorkspaceSnapshot("");

  constructor(
    private readonly onSnapshot: (snapshot: WorkspaceSyncSnapshot) => void
  ) {}

  getActiveScope(): string | null {
    return this.activeTargetScope;
  }

  getGeneration(): number {
    return this.generation;
  }

  getSnapshot(): WorkspaceSyncSnapshot {
    return this.snapshot;
  }

  setActiveScope(scope: string | null): void {
    const normalized = scope?.trim() ? scope.trim() : null;
    if (this.activeTargetScope === normalized) {
      return;
    }
    this.activeTargetScope = normalized;
    this.generation += 1;
    this.snapshot = createEmptyWorkspaceSnapshot(normalized ?? "");
    this.onSnapshot(this.snapshot);
  }

  clear(): void {
    this.activeTargetScope = null;
    this.generation += 1;
    this.snapshot = createEmptyWorkspaceSnapshot("");
    this.onSnapshot(this.snapshot);
  }

  async requestSync(
    request: WorkspaceSyncRequest
  ): Promise<WorkspaceSyncSnapshot | null> {
    const scope = request.client.workspaceScope.trim();
    if (
      !scope ||
      this.activeTargetScope === null ||
      scope !== this.activeTargetScope
    ) {
      return null;
    }

    this.generation += 1;
    const gen = this.generation;
    this.snapshot = {
      ...this.snapshot,
      workspaceScope: scope,
      syncing: true,
      lastSyncError: null,
    };
    this.onSnapshot(this.snapshot);

    const [agendaRes, briefsRes, contactsRes] = await Promise.allSettled([
      request.client.getAgenda(),
      request.client.listBriefs(),
      request.client.listContacts(),
    ]);

    // Discard late response immediately if user disconnected, switched workspaces,
    // or a newer sync superseded this one mid-flight.
    if (gen !== this.generation || this.activeTargetScope !== scope) {
      return null;
    }

    const errors: string[] = [];
    let agenda = this.snapshot.agenda;
    let briefsByKey = this.snapshot.briefsByKey;
    let contacts = this.snapshot.contacts;

    if (agendaRes.status === "fulfilled") {
      agenda = agendaRes.value;
    } else {
      errors.push(
        agendaRes.reason instanceof Error
          ? agendaRes.reason.message
          : String(agendaRes.reason)
      );
    }

    if (briefsRes.status === "fulfilled") {
      const nextBriefs: Record<string, WorkspaceBrief> = {};
      for (const brief of briefsRes.value.briefs) {
        if (brief.item_key) {
          nextBriefs[brief.item_key] = brief;
        }
      }
      briefsByKey = nextBriefs;
    } else {
      errors.push(
        briefsRes.reason instanceof Error
          ? briefsRes.reason.message
          : String(briefsRes.reason)
      );
    }

    if (contactsRes.status === "fulfilled") {
      contacts = contactsRes.value.contacts;
    } else {
      errors.push(
        contactsRes.reason instanceof Error
          ? contactsRes.reason.message
          : String(contactsRes.reason)
      );
    }

    const anySucceeded =
      agendaRes.status === "fulfilled" ||
      briefsRes.status === "fulfilled" ||
      contactsRes.status === "fulfilled";

    this.snapshot = {
      workspaceScope: scope,
      agenda,
      briefsByKey,
      contacts,
      lastSyncedAt: anySucceeded
        ? new Date().toISOString()
        : this.snapshot.lastSyncedAt,
      syncing: false,
      lastSyncError: errors.length > 0 ? errors.join("; ") : null,
    };
    this.onSnapshot(this.snapshot);
    return this.snapshot;
  }
}

function tryNormalizeWorkspaceUrl(
  raw: string | null | undefined
): string | null {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) {
    return null;
  }
  try {
    return normalizeWorkspaceUrl(trimmed);
  } catch {
    return null;
  }
}

/**
 * Returns true only when `requestedUrl` normalizes to the exact same canonical
 * Workspace URL as `savedUrl` (same scheme, host/port, and case-sensitive path).
 * Never returns true when `savedUrl` is empty or when the target URL changed.
 */
export function canReuseSavedWorkspaceToken(
  savedUrl: string | null | undefined,
  requestedUrl: string | null | undefined
): boolean {
  const normalizedSaved = tryNormalizeWorkspaceUrl(savedUrl);
  const normalizedRequested = tryNormalizeWorkspaceUrl(requestedUrl);
  return normalizedSaved !== null && normalizedSaved === normalizedRequested;
}

interface ResolveWorkspaceAuthInput {
  savedUrl: string | null | undefined;
  requestedUrl: string;
  enteredToken?: string | null;
  readSavedToken: (expectedUrl?: string | null) => Promise<string | null>;
}

interface ResolvedWorkspaceAuth {
  normalizedUrl: string;
  token: string;
  reusedSavedToken: boolean;
  urlChanged: boolean;
}

/**
 * Resolve Workspace URL + Bearer token for connection testing or saving.
 * Never reuses a saved bearer token when the normalized workspace URL changed
 * (different origin, host, port, scheme, or case-sensitive path) or when no
 * workspace URL was previously saved.
 */
async function resolveWorkspaceAuth(
  input: ResolveWorkspaceAuthInput
): Promise<ResolvedWorkspaceAuth> {
  const rawUrl = input.requestedUrl.trim();
  if (!rawUrl) {
    throw new Error("Enter a Workspace URL first.");
  }

  const normalizedUrl = normalizeWorkspaceUrl(rawUrl);
  const normalizedSavedUrl = tryNormalizeWorkspaceUrl(input.savedUrl);
  const urlChanged = normalizedSavedUrl !== normalizedUrl;
  const enteredToken = input.enteredToken?.trim() ?? "";

  if (enteredToken) {
    return {
      normalizedUrl,
      token: enteredToken,
      reusedSavedToken: false,
      urlChanged,
    };
  }

  if (urlChanged) {
    if (normalizedSavedUrl !== null) {
      throw new Error(
        "Workspace URL changed. Enter a new bearer token for this workspace instead of reusing the saved token."
      );
    }
    throw new Error("Enter a Workspace bearer token first.");
  }

  const savedToken = (await input.readSavedToken(normalizedUrl))?.trim() ?? "";
  if (!savedToken) {
    throw new Error("Enter a Workspace bearer token first.");
  }

  return {
    normalizedUrl,
    token: savedToken,
    reusedSavedToken: true,
    urlChanged: false,
  };
}

export interface WorkspaceSecureStoreLike {
  getItemAsync?: (key: string) => Promise<string | null>;
  setItemAsync: (key: string, value: string) => Promise<void>;
  deleteItemAsync: (key: string) => Promise<void>;
}

interface BoundWorkspaceTokenEnvelope {
  v: 1;
  url: string;
  token: string;
}

/**
 * Bind a Workspace bearer token to its normalized target URL in a versioned JSON envelope
 * so a token saved for Workspace B can NEVER be decoded for Workspace A (or vice versa)
 * under any partial write, rollback failure, or deletion failure.
 */
export function encodeBoundWorkspaceToken(url: string, token: string): string {
  const normalizedUrl = normalizeWorkspaceUrl(url);
  const cleanToken = token.trim();
  if (!cleanToken) {
    throw new Error("Workspace bearer token is empty.");
  }
  const envelope: BoundWorkspaceTokenEnvelope = {
    v: 1,
    url: normalizedUrl,
    token: cleanToken,
  };
  return JSON.stringify(envelope);
}

/**
 * Decode a stored workspace credential strictly for `expectedUrl`.
 * Requires a valid versioned `{ v: 1, url, token }` JSON envelope matching
 * `expectedUrl`; returns `null` for plain/malformed tokens, mismatched URLs,
 * or whenever no workspace URL is currently configured.
 */
export function decodeBoundWorkspaceTokenForUrl(
  raw: string | null | undefined,
  expectedUrl: string | null | undefined
): string | null {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed || !trimmed.startsWith("{")) {
    return null;
  }
  const normalizedExpected = tryNormalizeWorkspaceUrl(expectedUrl);
  if (!normalizedExpected) {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed) as Partial<BoundWorkspaceTokenEnvelope>;
    if (
      parsed.v !== 1 ||
      typeof parsed.url !== "string" ||
      typeof parsed.token !== "string"
    ) {
      return null;
    }
    const envUrl = tryNormalizeWorkspaceUrl(parsed.url);
    const cleanToken = parsed.token.trim();
    if (!envUrl || !cleanToken) {
      return null;
    }
    return envUrl === normalizedExpected ? cleanToken : null;
  } catch {
    return null;
  }
}

export async function readWorkspaceTokenFromStore(
  store: Pick<WorkspaceSecureStoreLike, "getItemAsync">,
  key: string,
  expectedUrl: string | null | undefined
): Promise<string | null> {
  if (!store.getItemAsync) {
    return null;
  }
  const raw = await store.getItemAsync(key);
  return decodeBoundWorkspaceTokenForUrl(raw, expectedUrl);
}

/**
 * Remove the workspace bearer token from secure storage and propagate any
 * deletion failure explicitly so callers never assume credentials were wiped
 * while the token remains on disk.
 */
export async function clearWorkspaceTokenInStore(
  store: Pick<WorkspaceSecureStoreLike, "deleteItemAsync">,
  key: string
): Promise<void> {
  try {
    await store.deleteItemAsync(key);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Failed to delete Workspace bearer token from secure storage: ${detail}`
    );
  }
}

export async function storeWorkspaceTokenInStore(
  store: Pick<WorkspaceSecureStoreLike, "setItemAsync" | "deleteItemAsync">,
  key: string,
  token: string,
  workspaceUrl?: string | null
): Promise<void> {
  const trimmed = token.trim();
  if (!trimmed) {
    await clearWorkspaceTokenInStore(store, key);
    return;
  }
  const normalizedUrl = tryNormalizeWorkspaceUrl(workspaceUrl);
  if (!normalizedUrl) {
    throw new Error(
      "Enter a Workspace URL before saving a workspace bearer token."
    );
  }
  const serialized = encodeBoundWorkspaceToken(normalizedUrl, trimmed);
  await store.setItemAsync(key, serialized);
}

export async function disconnectWorkspaceCredentialsWithDeps<TSettings>(params: {
  clearToken: () => Promise<void>;
  clearSettings: () => Promise<TSettings>;
}): Promise<TSettings> {
  await params.clearToken();
  return params.clearSettings();
}

/**
 * One-time bootstrap of an optional local sideload Workspace Sync seed on first launch.
 * Never runs after `alreadyBootstrapped` is true (so disconnecting stays disconnected)
 * and never overwrites an already-configured workspace URL.
 */
export async function bootstrapWorkspaceSeedWithDeps(params: {
  seed:
    | { url?: string | null; label?: string | null; token?: string | null }
    | null
    | undefined;
  alreadyBootstrapped: boolean;
  existingUrl: string | null;
  storeToken: (token: string, workspaceUrl: string) => Promise<void>;
  clearToken: () => Promise<void>;
  saveAtomic: (entries: readonly (readonly [string, string])[]) => Promise<void>;
}): Promise<{
  workspaceUrl: string | null;
  workspaceLabel: string | null;
  bootstrapped: boolean;
}> {
  if (params.alreadyBootstrapped || params.existingUrl) {
    return {
      workspaceUrl: params.existingUrl,
      workspaceLabel: null,
      bootstrapped: false,
    };
  }
  const normalizedUrl = tryNormalizeWorkspaceUrl(params.seed?.url);
  const cleanToken = params.seed?.token?.trim() ?? "";
  if (!normalizedUrl || !cleanToken) {
    return {
      workspaceUrl: null,
      workspaceLabel: null,
      bootstrapped: false,
    };
  }
  const cleanLabel = params.seed?.label?.trim() ?? "";
  await params.storeToken(cleanToken, normalizedUrl);
  try {
    await params.saveAtomic([
      ["workspace_url", normalizedUrl],
      ["workspace_label", cleanLabel],
      ["workspace_seed_bootstrapped", "1"],
    ]);
  } catch (error) {
    await params.clearToken().catch(() => {});
    throw error;
  }
  return {
    workspaceUrl: normalizedUrl,
    workspaceLabel: cleanLabel || null,
    bootstrapped: true,
  };
}

export async function executeTestWorkspaceConnection(params: {
  savedUrl: string | null | undefined;
  draft?: { url?: string; token?: string };
  readSavedToken: (expectedUrl?: string | null) => Promise<string | null>;
  fetchImpl?: typeof fetch;
}): Promise<WorkspaceStatusResponse> {
  const requestedUrl =
    params.draft && params.draft.url !== undefined
      ? params.draft.url
      : (params.savedUrl ?? "");
  const auth = await resolveWorkspaceAuth({
    savedUrl: params.savedUrl,
    requestedUrl,
    enteredToken: params.draft?.token,
    readSavedToken: params.readSavedToken,
  });
  const testClient = new WorkspaceApiClient({
    baseUrl: auth.normalizedUrl,
    token: auth.token,
    client: "mobile",
    fetchImpl: params.fetchImpl,
  });
  return testClient.getStatus();
}

export async function executeSaveWorkspaceConfig<TSettings>(params: {
  savedUrl: string | null | undefined;
  input: { url: string; label?: string; token?: string };
  readSavedToken: (expectedUrl?: string | null) => Promise<string | null>;
  storeToken: (token: string, workspaceUrl?: string | null) => Promise<void>;
  saveSettings: (patch: {
    workspaceUrl: string | null;
    workspaceLabel: string | null;
  }) => Promise<TSettings>;
  getTokenStatus: (
    expectedUrl?: string | null
  ) => Promise<{ configured: boolean; masked: string | null }>;
  coordinator: WorkspaceSyncCoordinator;
  onBeginCommit?: () => () => boolean;
  onCommit: (result: {
    settings: TSettings;
    tokenStatus: { configured: boolean; masked: string | null };
    client: WorkspaceApiClient;
  }) => void;
  onRollbackClient?: () => void;
  fetchImpl?: typeof fetch;
}): Promise<void> {
  const auth = await resolveWorkspaceAuth({
    savedUrl: params.savedUrl,
    requestedUrl: params.input.url,
    enteredToken: params.input.token,
    readSavedToken: params.readSavedToken,
  });
  const nextClient = new WorkspaceApiClient({
    baseUrl: auth.normalizedUrl,
    token: auth.token,
    client: "mobile",
    fetchImpl: params.fetchImpl,
  });

  const isCurrent = params.onBeginCommit ? params.onBeginCommit() : () => true;
  const normalizedSavedUrl = tryNormalizeWorkspaceUrl(params.savedUrl);
  const previousToken = auth.reusedSavedToken
    ? null
    : await params.readSavedToken(normalizedSavedUrl).catch(() => null);

  if (!auth.reusedSavedToken) {
    await params.storeToken(auth.token, auth.normalizedUrl);
  }
  let updated: TSettings;
  try {
    updated = await params.saveSettings({
      workspaceUrl: auth.normalizedUrl,
      workspaceLabel: params.input.label?.trim() || null,
    });
  } catch (error) {
    if (!auth.reusedSavedToken) {
      // Roll back the token store so the new workspace's credential never remains
      // paired with the previous saved URL after a failed settings write.
      let rolledBack = false;
      if (previousToken && previousToken.trim()) {
        try {
          await params.storeToken(previousToken, normalizedSavedUrl);
          rolledBack = true;
        } catch {
          rolledBack = false;
        }
      }
      if (!rolledBack) {
        try {
          await params.storeToken("");
        } catch {
          // Best-effort clear; URL-bound envelopes still guarantee the previous URL cannot decode the new token.
        }
      }
      params.onRollbackClient?.();
      params.coordinator.clear();
    }
    throw error;
  }

  const tokenStatus = await params.getTokenStatus(auth.normalizedUrl);
  if (!isCurrent()) {
    return;
  }

  params.coordinator.setActiveScope(nextClient.workspaceScope);
  params.onCommit({
    settings: updated,
    tokenStatus,
    client: nextClient,
  });
  void params.coordinator.requestSync({ client: nextClient });
}

export async function executeDisconnectWorkspace<TSettings>(params: {
  coordinator: WorkspaceSyncCoordinator;
  onClearSyncState: () => void;
  clearCredentialsAndSettings: () => Promise<TSettings>;
  onCredentialsCleared: (updatedSettings: TSettings) => void;
  onClearFailed?: () => Promise<void> | void;
}): Promise<TSettings> {
  // Synchronously clear active client ref/state, selected meeting state, and
  // coordinator scope + cached agenda/briefs/contacts BEFORE any async deletion.
  params.onClearSyncState();
  params.coordinator.clear();

  try {
    const updated = await params.clearCredentialsAndSettings();
    params.onCredentialsCleared(updated);
    return updated;
  } catch (error) {
    await params.onClearFailed?.();
    throw error;
  }
}
