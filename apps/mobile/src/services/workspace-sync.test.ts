import { describe, expect, test } from "bun:test";
import {
  WorkspaceApiClient,
  type WorkspaceAgendaEvent,
  type WorkspaceContact,
} from "@peacockery-meetily/shared";

import { Database } from "bun:sqlite";
import { buildSpeakerPickerSections } from "../components/speaker-picker-filter";
import {
  initializeDatabaseSchema,
  writeSettingsAtomically,
  type SqliteBindValue,
  type SqliteDatabaseLike,
} from "../db/schema-sql";
import {
  bootstrapWorkspaceSeedWithDeps,
  canReuseSavedWorkspaceToken,
  clearWorkspaceTokenInStore,
  decodeBoundWorkspaceTokenForUrl,
  disconnectWorkspaceCredentialsWithDeps,
  encodeBoundWorkspaceToken,
  executeDisconnectWorkspace,
  executeSaveWorkspaceConfig,
  executeTestWorkspaceConnection,
  extractMeetingContextHints,
  filterWorkspaceContacts,
  matchAgendaEventForMeeting,
  readWorkspaceTokenFromStore,
  selectUpcomingAgendaEvents,
  storeWorkspaceTokenInStore,
  WorkspaceSyncCoordinator,
  type WorkspaceSyncSnapshot,
} from "./workspace-sync";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("mobile WorkspaceSyncCoordinator & helpers", () => {
  test("extracts ASR keyterms, voiceprint priors, and invitee rename suggestions from agenda events", () => {
    const event: WorkspaceAgendaEvent = {
      id: "evt-42",
      title: "Architecture Sync",
      start: "2026-12-16T21:00:00Z",
      end: "2026-12-16T21:30:00Z",
      location: "Teams",
      online: true,
      organizer: { name: "Alex Rivera (Acme Corp)", email: "alex@acme.example" },
      invitees: [
        { name: "Patel, Jordan", email: "jordan@northwind.example" },
        { name: "Morgan Lee （Northwind）", email: "morgan@northwind.example" },
        { name: "room@acme.example", email: "room@acme.example" },
      ],
    };

    const hints = extractMeetingContextHints(event, "Alex Rivera");
    expect(hints.participantNames).toEqual([
      "Alex Rivera",
      "Jordan Patel",
      "Morgan Lee",
    ]);
    expect(hints.keyterms).toEqual([
      "Alex Rivera",
      "Jordan Patel",
      "Morgan Lee",
    ]);
    expect(hints.priorLabels).toEqual([
      "Alex Rivera",
      "Jordan Patel",
      "Morgan Lee",
    ]);
    expect(hints.participantEmails).toEqual([
      "alex@acme.example",
      "jordan@northwind.example",
      "morgan@northwind.example",
      "room@acme.example",
    ]);

    const nowMs = Date.parse("2026-12-16T20:30:00Z");
    const upcoming = selectUpcomingAgendaEvents(
      [
        {
          ...event,
          id: "old",
          start: "2026-12-15T10:00:00Z",
          end: "2026-12-15T11:00:00Z",
        },
        event,
      ],
      nowMs
    );
    expect(upcoming.map((e) => e.id)).toEqual(["evt-42"]);

    // matchAgendaEventForMeeting matches within [start - 10min, end] and falls back to title match.
    const allDayEvent: WorkspaceAgendaEvent = {
      id: "evt-allday",
      title: "Team Offsite",
      start: "2026-12-16T00:00:00Z",
      end: "2026-12-16T23:59:59Z",
      location: "",
      online: false,
      organizer: null,
      invitees: [],
    };
    const nextWeekSameTitle: WorkspaceAgendaEvent = {
      ...event,
      id: "evt-next-week",
      start: "2026-12-23T21:00:00Z",
      end: "2026-12-23T21:30:00Z",
    };

    // 8 minutes before start falls inside [start - 10min, end] and prefers closer start over all-day block.
    expect(
      matchAgendaEventForMeeting(
        { title: "New recording", created_at: "2026-12-16T20:52:00Z" },
        [allDayEvent, event, nextWeekSameTitle]
      )?.id
    ).toBe("evt-42");

    // Outside [start - 10min, end], falls back to exact case-insensitive title match (closest occurrence).
    expect(
      matchAgendaEventForMeeting(
        { title: "  architecture sync ", created_at: "2026-12-16T19:00:00Z" },
        [event, nextWeekSameTitle]
      )?.id
    ).toBe("evt-42");

    // Generic title outside any event window returns null.
    expect(
      matchAgendaEventForMeeting(
        { title: "New recording", created_at: "2026-12-16T19:00:00Z" },
        [event]
      )
    ).toBeNull();
  });

  test("preserves exact case-sensitive contact IDs and never collapses distinct same-name people", () => {
    const contacts: WorkspaceContact[] = [
      {
        id: "WsIdAbC",
        display_name: "John Smith",
        email: "john.a@acme.example",
        company: "Acme Corp",
        phone: "+1-555-0100",
        role: "VP",
        source: "crm",
      },
      {
        id: "WsIdaBc",
        display_name: "John Smith",
        email: "john.b@beta.example",
        company: "Beta LLC",
        phone: "+1-555-0200",
        role: "Engineer",
        source: "crm",
      },
    ];

    const filtered = filterWorkspaceContacts(contacts, "john");
    expect(filtered.map((c) => c.id)).toEqual(["WsIdAbC", "WsIdaBc"]);

    const emptySections = buildSpeakerPickerSections({
      currentSpeaker: "Speaker 1",
      query: "",
      meLabel: "Alex Rivera",
      meetingParticipants: ["Jordan Patel"],
      voiceprintSpeakers: [],
      workspaceContacts: contacts,
      phoneContacts: [],
    });
    expect(emptySections.meetingOptions).toEqual([
      { name: "Alex Rivera", badge: "You" },
      { name: "Jordan Patel", badge: "Invitee" },
    ]);
    // Progressive disclosure hides raw alphabetical workspace contacts on empty query while preserving total count.
    expect(emptySections.workspaceContacts).toEqual([]);
    expect(emptySections.totalWorkspaceContactsCount).toBe(2);

    const searchSections = buildSpeakerPickerSections({
      currentSpeaker: "Speaker 1",
      query: "john",
      meLabel: "Alex Rivera",
      meetingParticipants: ["Jordan Patel"],
      voiceprintSpeakers: [],
      workspaceContacts: contacts,
      phoneContacts: [],
    });
    expect(searchSections.workspaceContacts.map((c) => c.id)).toEqual([
      "WsIdAbC",
      "WsIdaBc",
    ]);
  });

  test("clears cached workspace data immediately on disconnect or switch and discards late in-flight responses", async () => {
    const snapshots: WorkspaceSyncSnapshot[] = [];
    const coordinator = new WorkspaceSyncCoordinator((snap) => {
      snapshots.push(snap);
    });

    let resolveInflight: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      resolveInflight = resolve;
    });

    const slowFetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      await gate;
      if (url.endsWith("/api/workspace/v1/agenda")) {
        return jsonResponse({
          account: "alex@acme.example",
          observed: "2026-12-16T20:00:00Z",
          events: [],
          calls: [],
          calls_stale: false,
        });
      }
      if (url.endsWith("/api/workspace/v1/briefs")) {
        return jsonResponse({
          briefs: [
            {
              item_key: "event:secret",
              notes: "Workspace A secret brief",
              version: 1,
              source: "agent",
              content_sha256: "abc",
              updated_at: "2026-12-16T20:00:00Z",
            },
          ],
          server_time: "2026-12-16T20:00:00Z",
        });
      }
      return jsonResponse({
        contacts: [
          {
            id: "ws-secret-1",
            display_name: "Leaked Contact",
            email: "leaked@acme.example",
            company: "Acme Corp",
            phone: null,
            role: null,
            source: "crm",
          },
        ],
        total: 1,
        updated_at: "2026-12-16T20:00:00Z",
      });
    }) as typeof fetch;

    const clientA = new WorkspaceApiClient({
      baseUrl: "https://portal-a.example.test",
      token: "ws_token_alpha_12345",
      client: "mobile",
      fetchImpl: slowFetch,
    });

    coordinator.setActiveScope(clientA.workspaceScope);
    const inflight = coordinator.requestSync({ client: clientA });
    // User clicks Disconnect while sync is still in flight!
    coordinator.clear();
    expect(coordinator.getActiveScope()).toBeNull();
    expect(coordinator.getSnapshot().workspaceScope).toBe("");
    expect(coordinator.getSnapshot().contacts).toEqual([]);
    expect(coordinator.getSnapshot().briefsByKey).toEqual({});

    resolveInflight?.();
    const lateResult = await inflight;
    expect(lateResult).toBeNull();

    // Late response from disconnected Workspace A MUST NOT repopulate cache.
    expect(coordinator.getSnapshot().workspaceScope).toBe("");
    expect(coordinator.getSnapshot().contacts).toEqual([]);
    expect(coordinator.getSnapshot().briefsByKey).toEqual({});
    expect(coordinator.getSnapshot().agenda).toBeNull();
  });

  test("rejects saving or testing a different workspace URL with a blank token without reusing the saved bearer credential", async () => {
    expect(
      canReuseSavedWorkspaceToken(
        "https://portal-a.example.test/TeamA",
        "HTTPS://PORTAL-A.EXAMPLE.TEST/TeamA/"
      )
    ).toBe(true);
    expect(
      canReuseSavedWorkspaceToken(
        "https://portal-a.example.test/TeamA",
        "https://portal-b.example.test/TeamA"
      )
    ).toBe(false);
    expect(
      canReuseSavedWorkspaceToken(
        "https://portal-a.example.test/TeamA",
        "https://portal-a.example.test/teama"
      )
    ).toBe(false);
    expect(
      canReuseSavedWorkspaceToken(null, "https://portal-a.example.test")
    ).toBe(false);

    let readTokenCalls = 0;
    const readSavedToken = async () => {
      readTokenCalls += 1;
      return "ws_saved_token_alpha_1234";
    };

    const sentRequests: Array<{ url: string; auth: string | null }> = [];
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = new Headers(init?.headers);
      sentRequests.push({ url, auth: headers.get("authorization") });
      if (url.endsWith("/api/workspace/v1/status")) {
        return jsonResponse({
          ok: true,
          workspace_name: "Portal",
          features: ["agenda"],
          server_time: "2026-12-16T20:00:00Z",
        });
      }
      if (url.endsWith("/api/workspace/v1/agenda")) {
        return jsonResponse({
          account: null,
          observed: "2026-12-16T20:00:00Z",
          events: [],
          calls: [],
          calls_stale: false,
        });
      }
      if (url.endsWith("/api/workspace/v1/briefs")) {
        return jsonResponse({ briefs: [], server_time: null });
      }
      return jsonResponse({ contacts: [], total: 0, updated_at: null });
    }) as typeof fetch;

    // 1. Test connection to a different origin with blank token MUST fail closed.
    await expect(
      executeTestWorkspaceConnection({
        savedUrl: "https://portal-a.example.test",
        draft: { url: "https://portal-b.example.test", token: "" },
        readSavedToken,
        fetchImpl: mockFetch,
      })
    ).rejects.toThrow(/Workspace URL changed/i);
    expect(readTokenCalls).toBe(0);
    expect(sentRequests).toEqual([]);

    // 2. Test connection to a different case-sensitive path with blank token MUST fail closed.
    await expect(
      executeTestWorkspaceConnection({
        savedUrl: "https://portal-a.example.test/TeamA",
        draft: { url: "https://portal-a.example.test/teama", token: "   " },
        readSavedToken,
        fetchImpl: mockFetch,
      })
    ).rejects.toThrow(/Workspace URL changed/i);
    expect(readTokenCalls).toBe(0);
    expect(sentRequests).toEqual([]);

    // 3. Save config for a different origin with blank token MUST fail closed without mutating storage.
    const coordinator = new WorkspaceSyncCoordinator(() => {});
    let storedTokens: string[] = [];
    let savedPatches: Array<{
      workspaceUrl: string | null;
      workspaceLabel: string | null;
    }> = [];
    let committedClients: WorkspaceApiClient[] = [];

    await expect(
      executeSaveWorkspaceConfig({
        savedUrl: "https://portal-a.example.test",
        input: {
          url: "https://portal-b.example.test",
          label: "Portal B",
          token: "",
        },
        readSavedToken,
        storeToken: async (tok) => {
          storedTokens.push(tok);
        },
        saveSettings: async (patch) => {
          savedPatches.push(patch);
          return patch;
        },
        getTokenStatus: async () => ({ configured: true, masked: "ws_s...1234" }),
        coordinator,
        onCommit: ({ client }) => {
          committedClients.push(client);
        },
        fetchImpl: mockFetch,
      })
    ).rejects.toThrow(/Workspace URL changed/i);
    expect(readTokenCalls).toBe(0);
    expect(storedTokens).toEqual([]);
    expect(savedPatches).toEqual([]);
    expect(committedClients).toEqual([]);
    expect(sentRequests).toEqual([]);

    // 4. First-time save (no savedUrl) with blank token MUST fail closed even if an orphan token exists.
    await expect(
      executeSaveWorkspaceConfig({
        savedUrl: null,
        input: { url: "https://portal-a.example.test", token: "" },
        readSavedToken,
        storeToken: async (tok) => {
          storedTokens.push(tok);
        },
        saveSettings: async (patch) => {
          savedPatches.push(patch);
          return patch;
        },
        getTokenStatus: async () => ({ configured: true, masked: "ws_s...1234" }),
        coordinator,
        onCommit: ({ client }) => {
          committedClients.push(client);
        },
        fetchImpl: mockFetch,
      })
    ).rejects.toThrow(/Enter a Workspace bearer token first/i);
    expect(readTokenCalls).toBe(0);
    expect(storedTokens).toEqual([]);
    expect(savedPatches).toEqual([]);

    // 5. Same normalized URL (uppercase host + trailing slash) MAY reuse the saved token.
    const status = await executeTestWorkspaceConnection({
      savedUrl: "https://portal-a.example.test/TeamA",
      draft: { url: "HTTPS://PORTAL-A.EXAMPLE.TEST/TeamA/", token: "" },
      readSavedToken,
      fetchImpl: mockFetch,
    });
    expect(status.ok).toBe(true);
    expect(readTokenCalls).toBe(1);
    expect(sentRequests).toEqual([
      {
        url: "https://portal-a.example.test/TeamA/api/workspace/v1/status",
        auth: "Bearer ws_saved_token_alpha_1234",
      },
    ]);

    // 6. Changing URL WITH an explicit new token succeeds and writes token before settings.
    const writeOrder: string[] = [];
    await executeSaveWorkspaceConfig({
      savedUrl: "https://portal-a.example.test",
      input: {
        url: "https://portal-b.example.test/TeamB/",
        label: "Portal B",
        token: "ws_new_token_beta_5678",
      },
      readSavedToken,
      storeToken: async (tok) => {
        writeOrder.push(`store:${tok}`);
        storedTokens.push(tok);
      },
      saveSettings: async (patch) => {
        writeOrder.push(`settings:${patch.workspaceUrl}`);
        savedPatches.push(patch);
        return patch;
      },
      getTokenStatus: async () => ({ configured: true, masked: "ws_n...5678" }),
      coordinator,
      onCommit: ({ client }) => {
        committedClients.push(client);
      },
      fetchImpl: mockFetch,
    });
    // Step 6 may snapshot the previous token solely for atomic rollback on settings failure,
    // while storing and committing ONLY the explicit new token for Workspace B.
    expect(readTokenCalls).toBe(2);
    expect(storedTokens).toEqual(["ws_new_token_beta_5678"]);
    expect(writeOrder).toEqual([
      "store:ws_new_token_beta_5678",
      "settings:https://portal-b.example.test/TeamB",
    ]);
    expect(committedClients).toHaveLength(1);
    expect(committedClients[0].baseUrl).toBe(
      "https://portal-b.example.test/TeamB"
    );
    expect(coordinator.getActiveScope()).toBe(committedClients[0].workspaceScope);
  });

  test("rejects stale-client requestSync calls immediately after clear() or scope switch with zero HTTP calls", async () => {
    const snapshots: WorkspaceSyncSnapshot[] = [];
    const coordinator = new WorkspaceSyncCoordinator((snap) => {
      snapshots.push(snap);
    });

    let clientAHits = 0;
    const fetchA = (async (input: RequestInfo | URL) => {
      clientAHits += 1;
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/workspace/v1/agenda")) {
        return jsonResponse({
          account: "a@acme.example",
          observed: "2026-12-16T20:00:00Z",
          events: [],
          calls: [],
          calls_stale: false,
        });
      }
      if (url.endsWith("/api/workspace/v1/briefs")) {
        return jsonResponse({ briefs: [], server_time: null });
      }
      return jsonResponse({
        contacts: [
          {
            id: "a-1",
            display_name: "Alice Alpha",
            email: "alice@acme.example",
            company: "Alpha",
            phone: null,
            role: null,
            source: "crm",
          },
        ],
        total: 1,
        updated_at: null,
      });
    }) as typeof fetch;

    let clientBHits = 0;
    const fetchB = (async (input: RequestInfo | URL) => {
      clientBHits += 1;
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/workspace/v1/agenda")) {
        return jsonResponse({
          account: "b@beta.example",
          observed: "2026-12-16T20:00:00Z",
          events: [],
          calls: [],
          calls_stale: false,
        });
      }
      if (url.endsWith("/api/workspace/v1/briefs")) {
        return jsonResponse({ briefs: [], server_time: null });
      }
      return jsonResponse({
        contacts: [
          {
            id: "b-1",
            display_name: "Bob Beta",
            email: "bob@beta.example",
            company: "Beta",
            phone: null,
            role: null,
            source: "crm",
          },
        ],
        total: 1,
        updated_at: null,
      });
    }) as typeof fetch;

    const clientA = new WorkspaceApiClient({
      baseUrl: "https://portal-a.example.test",
      token: "ws_token_alpha_12345",
      client: "mobile",
      fetchImpl: fetchA,
    });
    const clientB = new WorkspaceApiClient({
      baseUrl: "https://portal-b.example.test",
      token: "ws_token_beta_67890",
      client: "mobile",
      fetchImpl: fetchB,
    });

    // Before setActiveScope: activeTargetScope is null -> rejected with zero HTTP calls.
    expect(coordinator.getActiveScope()).toBeNull();
    expect(await coordinator.requestSync({ client: clientA })).toBeNull();
    expect(clientAHits).toBe(0);
    expect(snapshots).toHaveLength(0);

    // Bind Workspace A and sync once.
    coordinator.setActiveScope(clientA.workspaceScope);
    const syncedA = await coordinator.requestSync({ client: clientA });
    expect(syncedA?.contacts.map((c) => c.id)).toEqual(["a-1"]);
    const hitsBeforeClear = clientAHits;
    expect(hitsBeforeClear).toBe(3);

    // Call clear() -> activeTargetScope becomes null. Subsequent requestSync(clientA) MUST be dropped with zero HTTP calls.
    coordinator.clear();
    const snapshotsAfterClear = snapshots.length;
    expect(coordinator.getActiveScope()).toBeNull();
    expect(await coordinator.requestSync({ client: clientA })).toBeNull();
    expect(clientAHits).toBe(hitsBeforeClear);
    expect(snapshots).toHaveLength(snapshotsAfterClear);
    expect(coordinator.getSnapshot().contacts).toEqual([]);

    // Bind Workspace B -> stale clientA requestSync MUST be dropped with zero HTTP calls; clientB succeeds.
    coordinator.setActiveScope(clientB.workspaceScope);
    const snapshotsAfterSwitch = snapshots.length;
    expect(await coordinator.requestSync({ client: clientA })).toBeNull();
    expect(clientAHits).toBe(hitsBeforeClear);
    expect(snapshots).toHaveLength(snapshotsAfterSwitch);

    const syncedB = await coordinator.requestSync({ client: clientB });
    expect(clientBHits).toBe(3);
    expect(syncedB?.contacts.map((c) => c.id)).toEqual(["b-1"]);
  });

  test("async disconnect clears active client, selected meeting, and coordinator state synchronously before storage deletion completes", async () => {
    const coordinator = new WorkspaceSyncCoordinator(() => {});
    let httpCalls = 0;
    const mockFetch = (async (input: RequestInfo | URL) => {
      httpCalls += 1;
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/workspace/v1/agenda")) {
        return jsonResponse({
          account: "alex@acme.example",
          observed: "2026-12-16T20:00:00Z",
          events: [
            {
              id: "evt-1",
              title: "Quarterly Review",
              start: "2026-12-16T21:00:00Z",
              end: "2026-12-16T22:00:00Z",
              location: "Room A",
              online: false,
              organizer: null,
              invitees: [],
            },
          ],
          calls: [],
          calls_stale: false,
        });
      }
      if (url.endsWith("/api/workspace/v1/briefs")) {
        return jsonResponse({
          briefs: [
            {
              item_key: "event:evt-1",
              notes: "Confidential prep notes",
              version: 1,
              source: "user",
              content_sha256: "abc",
              updated_at: "2026-12-16T20:00:00Z",
            },
          ],
          server_time: "2026-12-16T20:00:00Z",
        });
      }
      return jsonResponse({
        contacts: [
          {
            id: "c-1",
            display_name: "Alex Rivera",
            email: "alex@acme.example",
            company: "Acme",
            phone: null,
            role: null,
            source: "crm",
          },
        ],
        total: 1,
        updated_at: "2026-12-16T20:00:00Z",
      });
    }) as typeof fetch;

    const clientA = new WorkspaceApiClient({
      baseUrl: "https://portal-a.example.test",
      token: "ws_token_alpha_disconnect_1",
      client: "mobile",
      fetchImpl: mockFetch,
    });
    coordinator.setActiveScope(clientA.workspaceScope);
    await coordinator.requestSync({ client: clientA });
    expect(coordinator.getSnapshot().contacts).toHaveLength(1);
    expect(Object.keys(coordinator.getSnapshot().briefsByKey)).toEqual([
      "event:evt-1",
    ]);
    const callsBeforeDisconnect = httpCalls;

    const clientRef: { current: WorkspaceApiClient | null } = {
      current: clientA,
    };
    const selectedEventRef: { current: WorkspaceAgendaEvent | null } = {
      current: coordinator.getSnapshot().agenda!.events[0],
    };
    let clearedSettingsCommitted = false;

    let finishStorageDelete!: () => void;
    const storageDeleteGate = new Promise<void>((resolve) => {
      finishStorageDelete = resolve;
    });

    // Start async disconnect while SecureStore delete is still pending.
    const disconnectPromise = executeDisconnectWorkspace({
      coordinator,
      onClearSyncState: () => {
        clientRef.current = null;
        selectedEventRef.current = null;
      },
      clearCredentialsAndSettings: async () => {
        await storageDeleteGate;
        return { workspaceUrl: null, workspaceLabel: null };
      },
      onCredentialsCleared: () => {
        clearedSettingsCommitted = true;
      },
    });

    // SYNCHRONOUSLY before awaiting storage deletion: client, selected event,
    // coordinator scope, and all cached workspace data MUST already be cleared!
    expect(clientRef.current).toBeNull();
    expect(selectedEventRef.current).toBeNull();
    expect(coordinator.getActiveScope()).toBeNull();
    expect(coordinator.getSnapshot().workspaceScope).toBe("");
    expect(coordinator.getSnapshot().agenda).toBeNull();
    expect(coordinator.getSnapshot().briefsByKey).toEqual({});
    expect(coordinator.getSnapshot().contacts).toEqual([]);
    expect(clearedSettingsCommitted).toBe(false);

    // Any concurrent sync attempt during async teardown MUST issue zero HTTP calls.
    expect(await coordinator.requestSync({ client: clientA })).toBeNull();
    expect(httpCalls).toBe(callsBeforeDisconnect);

    finishStorageDelete();
    await disconnectPromise;
    expect(clearedSettingsCommitted).toBe(true);
  });

  test("propagates SecureStore deletion failures instead of swallowing errors during credential clear and disconnect", async () => {
    const failingStore = {
      setItemAsync: async () => {},
      deleteItemAsync: async () => {
        throw new Error("Android Keystore unavailable");
      },
    };

    await expect(
      clearWorkspaceTokenInStore(failingStore, "peacockery_meetily_workspace_token")
    ).rejects.toThrow(
      /Failed to delete Workspace bearer token from secure storage: Android Keystore unavailable/
    );

    await expect(
      storeWorkspaceTokenInStore(
        failingStore,
        "peacockery_meetily_workspace_token",
        ""
      )
    ).rejects.toThrow(/Android Keystore unavailable/);

    let settingsCleared = false;
    await expect(
      disconnectWorkspaceCredentialsWithDeps({
        clearToken: () =>
          clearWorkspaceTokenInStore(
            failingStore,
            "peacockery_meetily_workspace_token"
          ),
        clearSettings: async () => {
          settingsCleared = true;
          return { workspaceUrl: null, workspaceLabel: null };
        },
      })
    ).rejects.toThrow(/Android Keystore unavailable/);
    expect(settingsCleared).toBe(false);

    const coordinator = new WorkspaceSyncCoordinator(() => {});
    const clientA = new WorkspaceApiClient({
      baseUrl: "https://portal-a.example.test",
      token: "ws_token_alpha_delete_err",
      client: "mobile",
    });
    coordinator.setActiveScope(clientA.workspaceScope);

    const clientRef: { current: WorkspaceApiClient | null } = {
      current: clientA,
    };
    let onCredentialsClearedCalled = false;
    let onClearFailedCalled = false;

    await expect(
      executeDisconnectWorkspace({
        coordinator,
        onClearSyncState: () => {
          clientRef.current = null;
        },
        clearCredentialsAndSettings: () =>
          disconnectWorkspaceCredentialsWithDeps({
            clearToken: () =>
              clearWorkspaceTokenInStore(
                failingStore,
                "peacockery_meetily_workspace_token"
              ),
            clearSettings: async () => {
              settingsCleared = true;
              return { workspaceUrl: null, workspaceLabel: null };
            },
          }),
        onCredentialsCleared: () => {
          onCredentialsClearedCalled = true;
        },
        onClearFailed: () => {
          onClearFailedCalled = true;
        },
      })
    ).rejects.toThrow(/Android Keystore unavailable/);

    // In-memory client and coordinator were still torn down synchronously,
    // settings were NOT falsely cleared, and the SecureStore failure propagated!
    expect(clientRef.current).toBeNull();
    expect(coordinator.getActiveScope()).toBeNull();
    expect(settingsCleared).toBe(false);
    expect(onCredentialsClearedCalled).toBe(false);
    expect(onClearFailedCalled).toBe(true);
  });

  test("rolls back stored token on failed settings write so Test Connection never sends Workspace B token to Workspace A", async () => {
    const coordinator = new WorkspaceSyncCoordinator(() => {});
    let storedToken: string | null = "ws_token_alpha_saved";
    let savedUrl: string | null = "https://portal-a.example.test";
    const sentAuthByUrl: Array<{ url: string; auth: string | null }> = [];

    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = new Headers(init?.headers);
      sentAuthByUrl.push({ url, auth: headers.get("Authorization") });
      return jsonResponse({
        ok: true,
        workspace_name: "Portal A",
        features: ["agenda"],
        server_time: "2026-12-16T20:00:00Z",
      });
    }) as typeof fetch;

    await expect(
      executeSaveWorkspaceConfig({
        savedUrl,
        input: {
          url: "https://portal-b.example.test",
          label: "Portal B",
          token: "ws_token_beta_secret",
        },
        readSavedToken: async () => storedToken,
        storeToken: async (tok: string) => {
          storedToken = tok.trim() ? tok.trim() : null;
        },
        saveSettings: async () => {
          throw new Error("SQLite disk full");
        },
        getTokenStatus: async () => ({
          configured: Boolean(storedToken),
          masked: storedToken ? "ws_t...aved" : null,
        }),
        coordinator,
        onCommit: () => {},
        fetchImpl: mockFetch,
      })
    ).rejects.toThrow(/SQLite disk full/);

    // Token MUST have been rolled back to Workspace A's original token (never left as B's token).
    expect(storedToken).toBe("ws_token_alpha_saved");

    await executeTestWorkspaceConnection({
      savedUrl,
      draft: { url: "https://portal-a.example.test", token: "" },
      readSavedToken: async () => storedToken,
      fetchImpl: mockFetch,
    });

    expect(sentAuthByUrl).toHaveLength(1);
    expect(sentAuthByUrl[0]).toEqual({
      url: "https://portal-a.example.test/api/workspace/v1/status",
      auth: "Bearer ws_token_alpha_saved",
    });

    // When there was NO previous token (first-time setup), failed saveSettings clears the token.
    storedToken = null;
    savedUrl = null;
    await expect(
      executeSaveWorkspaceConfig({
        savedUrl,
        input: {
          url: "https://portal-b.example.test",
          token: "ws_token_beta_new",
        },
        readSavedToken: async () => storedToken,
        storeToken: async (tok: string) => {
          storedToken = tok.trim() ? tok.trim() : null;
        },
        saveSettings: async () => {
          throw new Error("Settings write failed");
        },
        getTokenStatus: async () => ({ configured: false, masked: null }),
        coordinator,
        onCommit: () => {},
        fetchImpl: mockFetch,
      })
    ).rejects.toThrow(/Settings write failed/);
    expect(storedToken).toBeNull();
  });

  test("enforces URL-bound token envelopes and atomic SQLite settings writes under partial write and double rollback failure", async () => {
    const key = "peacockery_meetily_workspace_token";
    const backing = new Map<string, string>();
    const secureStore = {
      getItemAsync: async (k: string) => backing.get(k) ?? null,
      setItemAsync: async (k: string, v: string) => {
        backing.set(k, v);
      },
      deleteItemAsync: async (k: string) => {
        backing.delete(k);
      },
    };

    // 1. Direct URL-bound envelope checks.
    const envA = encodeBoundWorkspaceToken(
      "https://portal-a.example.test/TeamA",
      "ws_token_alpha_orig"
    );
    expect(
      decodeBoundWorkspaceTokenForUrl(
        envA,
        "HTTPS://PORTAL-A.EXAMPLE.TEST/TeamA/"
      )
    ).toBe("ws_token_alpha_orig");
    expect(
      decodeBoundWorkspaceTokenForUrl(envA, "https://portal-b.example.test")
    ).toBeNull();
    expect(decodeBoundWorkspaceTokenForUrl(envA, null)).toBeNull();
    expect(
      decodeBoundWorkspaceTokenForUrl(
        "ws_plain_legacy_token",
        "https://portal-a.example.test/TeamA"
      )
    ).toBeNull();
    await expect(
      storeWorkspaceTokenInStore(secureStore, key, "ws_token_unbound", null)
    ).rejects.toThrow(/Enter a Workspace URL/i);

    // 2. Partial settings write fault (workspace_url updated to B before throw) + rollback to A:
    //    Even if a non-atomic store mutated workspace_url to B before throwing, Workspace B CANNOT
    //    decode Workspace A's rolled-back envelope!
    await storeWorkspaceTokenInStore(
      secureStore,
      key,
      "ws_token_alpha_orig",
      "https://portal-a.example.test"
    );
    let persistedUrl: string | null = "https://portal-a.example.test";
    const coordinator = new WorkspaceSyncCoordinator(() => {});
    await expect(
      executeSaveWorkspaceConfig({
        savedUrl: persistedUrl,
        input: {
          url: "https://portal-b.example.test",
          label: "Portal B",
          token: "ws_token_beta_secret",
        },
        readSavedToken: (expectedUrl) =>
          readWorkspaceTokenFromStore(secureStore, key, expectedUrl ?? persistedUrl),
        storeToken: (tok, url) =>
          storeWorkspaceTokenInStore(secureStore, key, tok, url),
        saveSettings: async (patch) => {
          persistedUrl = patch.workspaceUrl;
          throw new Error("workspace_label write failed");
        },
        getTokenStatus: async () => ({ configured: false, masked: null }),
        coordinator,
        onCommit: () => {},
      })
    ).rejects.toThrow(/workspace_label write failed/);
    expect(
      await readWorkspaceTokenFromStore(secureStore, key, persistedUrl)
    ).toBeNull();

    // 3. Double failure: saveSettings fails AND BOTH rollback restore AND delete fail!
    //    B's envelope remains in SecureStore while persistedUrl stays A -> reading for A MUST return null.
    await storeWorkspaceTokenInStore(
      secureStore,
      key,
      "ws_token_alpha_orig",
      "https://portal-a.example.test"
    );
    persistedUrl = "https://portal-a.example.test";
    let setCalls = 0;
    const flakyStore = {
      getItemAsync: secureStore.getItemAsync,
      setItemAsync: async (k: string, v: string) => {
        setCalls += 1;
        if (setCalls === 1) {
          backing.set(k, v);
          return;
        }
        throw new Error("Keystore restore failed");
      },
      deleteItemAsync: async () => {
        throw new Error("Keystore delete failed");
      },
    };
    await expect(
      executeSaveWorkspaceConfig({
        savedUrl: persistedUrl,
        input: {
          url: "https://portal-b.example.test",
          label: "Portal B",
          token: "ws_token_beta_secret",
        },
        readSavedToken: (expectedUrl) =>
          readWorkspaceTokenFromStore(flakyStore, key, expectedUrl ?? persistedUrl),
        storeToken: (tok, url) =>
          storeWorkspaceTokenInStore(flakyStore, key, tok, url),
        saveSettings: async () => {
          throw new Error("SQLite disk full");
        },
        getTokenStatus: async () => ({ configured: false, masked: null }),
        coordinator,
        onCommit: () => {},
      })
    ).rejects.toThrow(/SQLite disk full/);
    // Workspace A MUST NOT decode Workspace B's stranded envelope.
    expect(
      await readWorkspaceTokenFromStore(flakyStore, key, "https://portal-a.example.test")
    ).toBeNull();

    // 4. Real SQLite atomic settings batch: failing on `workspace_label` rolls back `workspace_url`.
    const rawDb = new Database(":memory:");
    let failOnLabel = false;
    const sqliteAdapter: SqliteDatabaseLike = {
      execAsync: async (sql: string) => {
        rawDb.exec(sql);
      },
      runAsync: async (sql: string, params: SqliteBindValue[]) => {
        if (failOnLabel && params[0] === "workspace_label") {
          throw new Error("simulated workspace_label write error");
        }
        const res = rawDb.query(sql).run(...params);
        return { changes: Number(res.changes ?? 0) };
      },
      getFirstAsync: async <T>(sql: string, params: SqliteBindValue[]) =>
        (rawDb.query(sql).get(...params) as T | null) ?? null,
      getAllAsync: async <T>(sql: string, params: SqliteBindValue[]) =>
        rawDb.query(sql).all(...params) as T[],
      withTransactionAsync: async (task: () => Promise<void>) => {
        rawDb.exec("BEGIN IMMEDIATE");
        try {
          await task();
          rawDb.exec("COMMIT");
        } catch (err) {
          rawDb.exec("ROLLBACK");
          throw err;
        }
      },
    };
    await initializeDatabaseSchema(sqliteAdapter);
    await writeSettingsAtomically(sqliteAdapter, [
      ["workspace_url", "https://portal-a.example.test"],
      ["workspace_label", "Portal A"],
    ]);
    failOnLabel = true;
    await expect(
      writeSettingsAtomically(sqliteAdapter, [
        ["workspace_url", "https://portal-b.example.test"],
        ["workspace_label", "Portal B"],
      ])
    ).rejects.toThrow(/simulated workspace_label write error/);
    const urlRow = await sqliteAdapter.getFirstAsync<{ value: string }>(
      "SELECT value FROM settings WHERE key = ?",
      ["workspace_url"]
    );
    const labelRow = await sqliteAdapter.getFirstAsync<{ value: string }>(
      "SELECT value FROM settings WHERE key = ?",
      ["workspace_label"]
    );
    expect(urlRow?.value).toBe("https://portal-a.example.test");
    expect(labelRow?.value).toBe("Portal A");
    rawDb.close();
  });

  test("bootstraps optional local sideload workspace seed once without re-connecting after disconnect", async () => {
    const key = "peacockery_meetily_workspace_token";
    const backing = new Map<string, string>();
    const secureStore = {
      getItemAsync: async (k: string) => backing.get(k) ?? null,
      setItemAsync: async (k: string, v: string) => {
        backing.set(k, v);
      },
      deleteItemAsync: async (k: string) => {
        backing.delete(k);
      },
    };
    const settings = new Map<string, string>();
    const saveAtomic = async (entries: readonly (readonly [string, string])[]) => {
      for (const [k, v] of entries) {
        settings.set(k, v);
      }
    };

    const first = await bootstrapWorkspaceSeedWithDeps({
      seed: {
        url: "HTTPS://PORTAL-A.EXAMPLE.TEST/",
        label: "Acme Portal",
        token: "ws_seed_token_123456",
      },
      alreadyBootstrapped: settings.get("workspace_seed_bootstrapped") === "1",
      existingUrl: settings.get("workspace_url") || null,
      storeToken: (tok, url) =>
        storeWorkspaceTokenInStore(secureStore, key, tok, url),
      clearToken: () => clearWorkspaceTokenInStore(secureStore, key),
      saveAtomic,
    });
    expect(first).toEqual({
      workspaceUrl: "https://portal-a.example.test",
      workspaceLabel: "Acme Portal",
      bootstrapped: true,
    });
    expect(settings.get("workspace_seed_bootstrapped")).toBe("1");
    expect(
      await readWorkspaceTokenFromStore(
        secureStore,
        key,
        "https://portal-a.example.test"
      )
    ).toBe("ws_seed_token_123456");

    // Simulate user disconnecting: url, label, and token are cleared while bootstrapped marker remains.
    await clearWorkspaceTokenInStore(secureStore, key);
    settings.set("workspace_url", "");
    settings.set("workspace_label", "");

    const afterDisconnect = await bootstrapWorkspaceSeedWithDeps({
      seed: {
        url: "https://portal-a.example.test",
        label: "Acme Portal",
        token: "ws_seed_token_123456",
      },
      alreadyBootstrapped: settings.get("workspace_seed_bootstrapped") === "1",
      existingUrl: settings.get("workspace_url") || null,
      storeToken: (tok, url) =>
        storeWorkspaceTokenInStore(secureStore, key, tok, url),
      clearToken: () => clearWorkspaceTokenInStore(secureStore, key),
      saveAtomic,
    });
    expect(afterDisconnect.bootstrapped).toBe(false);
    expect(backing.has(key)).toBe(false);
  });

  test("bounds matchAgendaEventForMeeting by +/-6h, rejects placeholder titles and missing timestamps, and picks closest recurring occurrence", () => {
    const makeEvent = (
      id: string,
      title: string,
      start: string,
      end: string
    ): WorkspaceAgendaEvent => ({
      id,
      title,
      start,
      end,
      location: "",
      online: true,
      organizer: null,
      invitees: [],
    });

    const weeklyThreeDaysLater = makeEvent(
      "evt-weekly-3d",
      "Weekly Sync",
      "2026-12-20T09:00:00Z",
      "2026-12-20T09:30:00Z"
    );
    const weeklyMorning = makeEvent(
      "evt-weekly-am",
      "Weekly Sync",
      "2026-12-17T06:00:00Z",
      "2026-12-17T06:30:00Z"
    );
    const weeklyMidday = makeEvent(
      "evt-weekly-mid",
      "Weekly Sync",
      "2026-12-17T11:30:00Z",
      "2026-12-17T12:00:00Z"
    );
    const autoTitleEvent = makeEvent(
      "evt-auto-title",
      "Meeting 2026-12-17 09:00",
      "2026-12-17T10:30:00Z",
      "2026-12-17T11:00:00Z"
    );
    const shortTitleEvent = makeEvent(
      "evt-short",
      "Q1",
      "2026-12-17T10:30:00Z",
      "2026-12-17T11:00:00Z"
    );

    // 1. Recurring "Weekly Sync" 3 days later MUST NOT match via unbounded title fallback.
    expect(
      matchAgendaEventForMeeting(
        { title: "Weekly Sync", created_at: "2026-12-17T09:00:00Z" },
        [weeklyThreeDaysLater]
      )
    ).toBeNull();

    // 2. Just outside +/-6 hours (6h 1m before start / after end) MUST return null.
    expect(
      matchAgendaEventForMeeting(
        { title: "Weekly Sync", created_at: "2026-12-17T05:29:00Z" },
        [weeklyMidday]
      )
    ).toBeNull();
    expect(
      matchAgendaEventForMeeting(
        { title: "Weekly Sync", created_at: "2026-12-17T18:01:00Z" },
        [weeklyMidday]
      )
    ).toBeNull();

    // 3. Within +/-6 hours picks the closest recurring occurrence (11:30 is 1h30m away vs 06:00-06:30 is 3h30m away).
    expect(
      matchAgendaEventForMeeting(
        { title: "Weekly Sync", created_at: "2026-12-17T10:00:00Z" },
        [weeklyThreeDaysLater, weeklyMorning, weeklyMidday]
      )?.id
    ).toBe("evt-weekly-mid");

    // Boundary check at exactly 6 hours before start and 6 hours after end.
    expect(
      matchAgendaEventForMeeting(
        { title: "Weekly Sync", created_at: "2026-12-17T05:30:00Z" },
        [weeklyMidday]
      )?.id
    ).toBe("evt-weekly-mid");
    expect(
      matchAgendaEventForMeeting(
        { title: "Weekly Sync", created_at: "2026-12-17T18:00:00Z" },
        [weeklyMidday]
      )?.id
    ).toBe("evt-weekly-mid");

    // 4. Auto-generated and placeholder titles MUST be rejected from title fallback even within +/-6h.
    expect(
      matchAgendaEventForMeeting(
        { title: "Meeting 2026-12-17 09:00", created_at: "2026-12-17T09:00:00Z" },
        [autoTitleEvent]
      )
    ).toBeNull();
    expect(
      matchAgendaEventForMeeting(
        { title: "Untitled Meeting", created_at: "2026-12-17T09:00:00Z" },
        [makeEvent("evt-u", "Untitled Meeting", "2026-12-17T10:00:00Z", "2026-12-17T10:30:00Z")]
      )
    ).toBeNull();
    expect(
      matchAgendaEventForMeeting(
        { title: "Recording 2", created_at: "2026-12-17T09:00:00Z" },
        [makeEvent("evt-r", "Recording 2", "2026-12-17T10:00:00Z", "2026-12-17T10:30:00Z")]
      )
    ).toBeNull();
    expect(
      matchAgendaEventForMeeting(
        { title: "Q1", created_at: "2026-12-17T09:00:00Z" },
        [shortTitleEvent]
      )
    ).toBeNull();

    // 5. Missing, null, or invalid timestamp MUST return null (never match blindly by title).
    expect(
      matchAgendaEventForMeeting(
        { title: "Weekly Sync", created_at: null },
        [weeklyMidday]
      )
    ).toBeNull();
    expect(
      matchAgendaEventForMeeting(
        { title: "Weekly Sync" },
        [weeklyMidday]
      )
    ).toBeNull();
    expect(
      matchAgendaEventForMeeting(
        { title: "Weekly Sync", created_at: "not-a-timestamp" },
        [weeklyMidday]
      )
    ).toBeNull();

    // 6. Explicit live referenceTimeMs works for strict overlap and +/-6h title fallback.
    expect(
      matchAgendaEventForMeeting(
        { title: "Meeting 2026-12-17 09:00", created_at: null },
        [weeklyMidday],
        { referenceTimeMs: Date.parse("2026-12-17T11:25:00Z") }
      )?.id
    ).toBe("evt-weekly-mid");
    expect(
      matchAgendaEventForMeeting(
        { title: "Weekly Sync", created_at: null },
        [weeklyThreeDaysLater],
        { referenceTimeMs: Date.parse("2026-12-17T11:25:00Z") }
      )
    ).toBeNull();
  });
});
