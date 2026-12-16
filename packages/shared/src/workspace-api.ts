/**
 * Pure fetch client for Meetily's optional generic Workspace Sync API (`/api/workspace/v1/*`).
 * Zero DOM or Node-only dependencies so both Desktop and Mobile clients share identical rules.
 */

import { sha256Hex } from "./voice-api";

export type WorkspaceClientKind = "desktop" | "mobile";

export interface WorkspaceClientConfig {
  baseUrl: string;
  token: string;
  client?: WorkspaceClientKind;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface WorkspaceStatusResponse {
  ok: boolean;
  workspace_name: string | null;
  features: string[];
  server_time: string | null;
}

export interface WorkspaceAgendaPerson {
  name: string;
  email: string;
}

export interface WorkspaceAgendaEvent {
  id: string;
  title: string;
  start: string;
  end: string;
  location: string;
  online: boolean;
  organizer: WorkspaceAgendaPerson | null;
  invitees: WorkspaceAgendaPerson[];
}

export interface WorkspaceCallTask {
  id: string;
  title: string;
  number: string;
  due: string;
  company: string;
  source: string;
  editable?: boolean;
  completed?: boolean;
  highPriority?: boolean;
  pendingStatus?: string | null;
}

export interface WorkspaceAgendaResponse {
  account: string | null;
  observed: string;
  events: WorkspaceAgendaEvent[];
  calls: WorkspaceCallTask[];
  calls_stale: boolean;
}

export interface WorkspaceBrief {
  item_key: string;
  notes: string;
  version: number;
  source: string | null;
  content_sha256: string | null;
  updated_at: string | null;
}

export interface WorkspaceBriefListResponse {
  briefs: WorkspaceBrief[];
  server_time: string | null;
}

export type WorkspaceBriefSaveResult =
  | { ok: true; conflict: false; brief: WorkspaceBrief }
  | { ok: false; conflict: true; current: WorkspaceBrief };

export type WorkspaceCallActionKind = "complete" | "reopen" | "reschedule";

export interface WorkspaceCallActionRequest {
  id: string;
  task_id: string;
  action: WorkspaceCallActionKind;
  due?: string | null;
  note?: string | null;
  created_at: string;
}

export interface WorkspaceCallActionResponse {
  ok: boolean;
  status?: string | null;
}

export interface WorkspaceContact {
  /** Case-sensitive contact identifier preserved verbatim from the workspace directory. */
  id: string;
  display_name: string;
  email: string | null;
  company: string | null;
  phone: string | null;
  role: string | null;
  source: string | null;
}

export interface WorkspaceContactsResponse {
  contacts: WorkspaceContact[];
  total: number;
  updated_at: string | null;
}

export class WorkspaceApiError extends Error {
  readonly status: number;
  readonly body: string;
  readonly retryable: boolean;

  constructor(
    message: string,
    options: { status?: number; body?: string; retryable?: boolean } = {}
  ) {
    super(message);
    this.name = "WorkspaceApiError";
    this.status = options.status ?? 0;
    this.body = options.body ?? "";
    this.retryable =
      options.retryable ??
      (this.status === 408 ||
        this.status === 429 ||
        (this.status >= 500 && this.status < 600));
  }
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const DEFAULT_TIMEOUT_MS = 20_000;

/**
 * Validate and normalize a Workspace Sync base URL.
 * Requires `https://`, except loopback `http://127.0.0.1`, `http://localhost`, or `http://[::1]`
 * for local development and automated tests. Rejects embedded credentials, queries, and fragments.
 */
export function normalizeWorkspaceUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new WorkspaceApiError("Workspace URL is empty.", { status: 400 });
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new WorkspaceApiError("Workspace URL is not a valid URL.", {
      status: 400,
    });
  }

  if (parsed.username || parsed.password) {
    throw new WorkspaceApiError(
      "Workspace URL must not include embedded credentials.",
      { status: 400 }
    );
  }

  if (parsed.search || parsed.hash) {
    throw new WorkspaceApiError(
      "Workspace URL must not include a query string or fragment.",
      { status: 400 }
    );
  }

  const protocol = parsed.protocol.toLowerCase();
  const hostname = parsed.hostname.toLowerCase();
  if (protocol === "https:") {
    if (!hostname) {
      throw new WorkspaceApiError("Workspace URL requires a hostname.", {
        status: 400,
      });
    }
  } else if (protocol === "http:") {
    if (!LOOPBACK_HOSTS.has(hostname)) {
      throw new WorkspaceApiError(
        "Workspace URL must use https:// (http:// is allowed only for localhost / 127.0.0.1).",
        { status: 400 }
      );
    }
  } else {
    throw new WorkspaceApiError("Workspace URL must use https://.", {
      status: 400,
    });
  }

  const rawHost = parsed.host.toLowerCase();
  const normalizedHost =
    protocol === "https:" && rawHost.endsWith(":443")
      ? rawHost.slice(0, -4)
      : protocol === "http:" && rawHost.endsWith(":80")
        ? rawHost.slice(0, -3)
        : rawHost;
  const normalizedPath = parsed.pathname.replace(/\/+$/, "");
  return `${protocol}//${normalizedHost}${normalizedPath}`;
}

/**
 * Secret-free masked token display (never exposes full bearer tokens).
 */
export function maskWorkspaceToken(token: string): string {
  const trimmed = token.trim();
  if (!trimmed) {
    return "";
  }
  const chars = Array.from(trimmed);
  if (chars.length <= 10) {
    return "...";
  }
  const head = chars.slice(0, 4).join("");
  const tail = chars.slice(-4).join("");
  return `${head}...${tail}`;
}

/**
 * Compute an irreversible SHA-256 scope fingerprint bound to `(baseUrl, token)`
 * so caches and local queues stay strictly isolated per workspace without persisting the token.
 */
export function computeWorkspaceScope(baseUrl: string, token: string): string {
  const normalizedUrl = normalizeWorkspaceUrl(baseUrl);
  const trimmedToken = token.trim();
  if (!trimmedToken) {
    return "";
  }
  return `sha256:${sha256Hex(`meetily-workspace-scope-v1\0${normalizedUrl}\0${trimmedToken}`)}`;
}

function asStringOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asStringPreservingCaseOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function parsePerson(raw: unknown): WorkspaceAgendaPerson | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const name = typeof obj.name === "string" ? obj.name : "";
  const email = typeof obj.email === "string" ? obj.email : "";
  if (!name.trim() && !email.trim()) return null;
  return { name, email };
}

function parseBrief(raw: unknown, fallbackItemKey = ""): WorkspaceBrief {
  const obj =
    raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const inner =
    obj.brief && typeof obj.brief === "object"
      ? (obj.brief as Record<string, unknown>)
      : obj;
  return {
    item_key:
      asStringPreservingCaseOrNull(inner.item_key) ?? fallbackItemKey,
    notes: typeof inner.notes === "string" ? inner.notes : "",
    version: asNumber(inner.version, 0),
    source: asStringOrNull(inner.source),
    content_sha256: asStringOrNull(inner.content_sha256),
    updated_at: asStringOrNull(inner.updated_at),
  };
}

function parseContact(raw: unknown): WorkspaceContact | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const id = asStringPreservingCaseOrNull(obj.id);
  const displayName = asStringOrNull(obj.display_name);
  if (!id || !displayName) return null;
  return {
    id,
    display_name: displayName,
    email: asStringOrNull(obj.email),
    company: asStringOrNull(obj.company),
    phone: asStringOrNull(obj.phone),
    role: asStringOrNull(obj.role),
    source: asStringOrNull(obj.source),
  };
}

export class WorkspaceApiClient {
  readonly baseUrl: string;
  readonly clientKind: WorkspaceClientKind;
  readonly workspaceScope: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(config: WorkspaceClientConfig) {
    this.baseUrl = normalizeWorkspaceUrl(config.baseUrl);
    const trimmedToken = config.token.trim();
    if (!trimmedToken) {
      throw new WorkspaceApiError("Workspace bearer token is empty.", {
        status: 400,
      });
    }
    this.token = trimmedToken;
    this.clientKind = config.client ?? "mobile";
    this.workspaceScope = computeWorkspaceScope(this.baseUrl, this.token);
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    return {
      Authorization: `Bearer ${this.token}`,
      "X-Workspace-Client": this.clientKind,
      Accept: "application/json",
      ...extra,
    };
  }

  private async request(
    path: string,
    init: {
      method?: string;
      headers?: Record<string, string>;
      body?: string;
    } = {}
  ): Promise<Response> {
    const controller =
      typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer =
      controller && this.timeoutMs > 0
        ? setTimeout(() => controller.abort(), this.timeoutMs)
        : null;
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: init.method ?? "GET",
        headers: this.headers(init.headers),
        body: init.body,
        redirect: "error",
        signal: controller?.signal,
      });
    } catch (error) {
      if (error instanceof WorkspaceApiError) {
        throw error;
      }
      const detail = error instanceof Error ? error.message : String(error);
      const isRedirectError = /redirect/i.test(detail);
      throw new WorkspaceApiError(
        isRedirectError
          ? `Workspace API redirect rejected: ${detail}`
          : `Workspace request failed: ${detail}`,
        {
          retryable: !isRedirectError,
        }
      );
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }

    if (
      response.type === "opaqueredirect" ||
      response.redirected ||
      (response.status >= 300 && response.status < 400)
    ) {
      throw new WorkspaceApiError(
        `Workspace API rejected redirect response (HTTP ${response.status || "redirect"}).`,
        {
          status: response.status,
          retryable: false,
        }
      );
    }

    return response;
  }

  private async parseJsonOrThrow(response: Response): Promise<unknown> {
    const raw = await response.text();
    if (!response.ok) {
      let detail = `Workspace API returned HTTP ${response.status}.`;
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        const msg =
          asStringOrNull(parsed.message) ?? asStringOrNull(parsed.error);
        if (msg) {
          detail = msg;
        }
      } catch {
        // Keep generic HTTP status detail.
      }
      throw new WorkspaceApiError(detail, {
        status: response.status,
        body: raw,
      });
    }
    if (!raw.trim()) {
      return {};
    }
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      throw new WorkspaceApiError(
        "Workspace API returned an unreadable JSON response.",
        { status: response.status, body: raw }
      );
    }
  }

  async getStatus(): Promise<WorkspaceStatusResponse> {
    const response = await this.request("/api/workspace/v1/status");
    const data = (await this.parseJsonOrThrow(response)) as Record<
      string,
      unknown
    >;
    return {
      ok: Boolean(data.ok),
      workspace_name: asStringOrNull(data.workspace_name),
      features: Array.isArray(data.features)
        ? data.features.filter((f): f is string => typeof f === "string")
        : [],
      server_time: asStringOrNull(data.server_time),
    };
  }

  async getAgenda(): Promise<WorkspaceAgendaResponse> {
    const response = await this.request("/api/workspace/v1/agenda");
    const data = (await this.parseJsonOrThrow(response)) as Record<
      string,
      unknown
    >;
    const rawEvents = Array.isArray(data.events) ? data.events : [];
    const events: WorkspaceAgendaEvent[] = [];
    for (const entry of rawEvents) {
      if (!entry || typeof entry !== "object") continue;
      const obj = entry as Record<string, unknown>;
      const id = asStringPreservingCaseOrNull(obj.id);
      const start = asStringOrNull(obj.start);
      const end = asStringOrNull(obj.end);
      if (!id || !start || !end) continue;
      const invitees = Array.isArray(obj.invitees)
        ? obj.invitees
            .map(parsePerson)
            .filter((p): p is WorkspaceAgendaPerson => p !== null)
        : [];
      events.push({
        id,
        title: asStringOrNull(obj.title) ?? "Meeting",
        start,
        end,
        location: typeof obj.location === "string" ? obj.location : "",
        online: Boolean(obj.online),
        organizer: parsePerson(obj.organizer),
        invitees,
      });
    }

    const rawCalls = Array.isArray(data.calls) ? data.calls : [];
    const calls: WorkspaceCallTask[] = [];
    for (const entry of rawCalls) {
      if (!entry || typeof entry !== "object") continue;
      const obj = entry as Record<string, unknown>;
      const id = asStringPreservingCaseOrNull(obj.id);
      if (!id) continue;
      calls.push({
        id,
        title: typeof obj.title === "string" ? obj.title : "",
        number: typeof obj.number === "string" ? obj.number : "",
        due: typeof obj.due === "string" ? obj.due : "",
        company: typeof obj.company === "string" ? obj.company : "",
        source: typeof obj.source === "string" ? obj.source : "",
        editable: Boolean(obj.editable),
        completed: Boolean(obj.completed),
        highPriority: Boolean(obj.highPriority),
        pendingStatus: asStringOrNull(obj.pendingStatus),
      });
    }

    return {
      account: asStringOrNull(data.account),
      observed: asStringOrNull(data.observed) ?? new Date().toISOString(),
      events,
      calls,
      calls_stale: Boolean(data.calls_stale),
    };
  }

  async listBriefs(options?: {
    prefix?: string;
    sinceVersion?: number;
  }): Promise<WorkspaceBriefListResponse> {
    const pageLimit = 500;
    const maxPages = 100;
    let offset = 0;
    let serverTime: string | null = null;
    const allBriefs: WorkspaceBrief[] = [];

    for (let page = 0; page < maxPages; page += 1) {
      const params = new URLSearchParams();
      if (options?.prefix?.trim()) {
        params.set("prefix", options.prefix.trim());
      }
      if (
        options?.sinceVersion !== undefined &&
        Number.isFinite(options.sinceVersion)
      ) {
        params.set(
          "since_version",
          String(Math.max(0, Math.floor(options.sinceVersion)))
        );
      }
      if (page > 0) {
        params.set("limit", String(pageLimit));
        params.set("offset", String(offset));
      }
      const qs = params.toString();
      const response = await this.request(
        `/api/workspace/v1/briefs${qs ? `?${qs}` : ""}`
      );
      const data = (await this.parseJsonOrThrow(response)) as Record<
        string,
        unknown
      >;
      serverTime = asStringOrNull(data.server_time) ?? serverTime;
      const rawBriefs = Array.isArray(data.briefs) ? data.briefs : [];
      const batch = rawBriefs
        .map((item) => parseBrief(item))
        .filter((brief) => brief.item_key.length > 0);
      allBriefs.push(...batch);

      const total =
        typeof data.total === "number" && Number.isFinite(data.total)
          ? data.total
          : null;
      const hasMore =
        typeof data.has_more === "boolean"
          ? data.has_more
          : total !== null && offset + rawBriefs.length < total;
      if (!hasMore || rawBriefs.length === 0) {
        break;
      }
      const nextOffset =
        typeof data.next_offset === "number" &&
        Number.isFinite(data.next_offset) &&
        data.next_offset > offset
          ? data.next_offset
          : offset + rawBriefs.length;
      offset = nextOffset;
    }

    return {
      briefs: allBriefs,
      server_time: serverTime,
    };
  }

  async getBrief(itemKey: string): Promise<WorkspaceBrief | null> {
    const trimmed = itemKey.trim();
    if (!trimmed) {
      throw new WorkspaceApiError("Brief item_key is required.", {
        status: 400,
      });
    }
    const response = await this.request(
      `/api/workspace/v1/briefs/${encodeURIComponent(trimmed)}`
    );
    if (response.status === 404) {
      return null;
    }
    const data = await this.parseJsonOrThrow(response);
    return parseBrief(data, trimmed);
  }

  async saveBrief(
    itemKey: string,
    input: {
      notes: string;
      expectedVersion: number;
      source?: string;
    }
  ): Promise<WorkspaceBriefSaveResult> {
    const trimmed = itemKey.trim();
    if (!trimmed) {
      throw new WorkspaceApiError("Brief item_key is required.", {
        status: 400,
      });
    }
    const response = await this.request(
      `/api/workspace/v1/briefs/${encodeURIComponent(trimmed)}`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          notes: input.notes,
          expected_version: input.expectedVersion,
          source: input.source ?? "user",
        }),
      }
    );

    if (response.status === 409) {
      const raw = await response.text();
      let current: WorkspaceBrief;
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        current = parseBrief(parsed.current ?? parsed, trimmed);
      } catch {
        throw new WorkspaceApiError("Brief version conflict with invalid body.", {
          status: 409,
          body: raw,
        });
      }
      return { ok: false, conflict: true, current };
    }

    const data = await this.parseJsonOrThrow(response);
    return { ok: true, conflict: false, brief: parseBrief(data, trimmed) };
  }

  async enqueueCallAction(
    action: WorkspaceCallActionRequest
  ): Promise<WorkspaceCallActionResponse> {
    const response = await this.request("/api/workspace/v1/call-actions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: action.id,
        task_id: action.task_id,
        action: action.action,
        ...(action.due !== undefined ? { due: action.due } : {}),
        ...(action.note !== undefined ? { note: action.note } : {}),
        created_at: action.created_at,
      }),
    });
    const data = (await this.parseJsonOrThrow(response)) as Record<
      string,
      unknown
    >;
    return {
      ok: data.ok === undefined ? true : Boolean(data.ok),
      status: asStringOrNull(data.status),
    };
  }

  async listContacts(query?: string): Promise<WorkspaceContactsResponse> {
    const params = new URLSearchParams();
    const trimmed = query?.trim() ?? "";
    if (trimmed) {
      params.set("q", trimmed);
    }
    const qs = params.toString();
    const response = await this.request(
      `/api/workspace/v1/contacts${qs ? `?${qs}` : ""}`
    );
    const data = (await this.parseJsonOrThrow(response)) as Record<
      string,
      unknown
    >;
    const rawContacts = Array.isArray(data.contacts) ? data.contacts : [];

    // Preserve exact case-sensitive `id` and never merge distinct people sharing the same name.
    const seenIds = new Set<string>();
    const contacts: WorkspaceContact[] = [];
    for (const item of rawContacts) {
      const parsed = parseContact(item);
      if (!parsed) continue;
      if (seenIds.has(parsed.id)) continue;
      seenIds.add(parsed.id);
      contacts.push(parsed);
    }

    return {
      contacts,
      total: asNumber(data.total, contacts.length),
      updated_at: asStringOrNull(data.updated_at),
    };
  }
}
