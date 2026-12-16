import { describe, expect, test } from "bun:test";

import {
  computeWorkspaceScope,
  maskWorkspaceToken,
  normalizeWorkspaceUrl,
  WorkspaceApiClient,
  WorkspaceApiError,
} from "./workspace-api";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("normalizeWorkspaceUrl & computeWorkspaceScope", () => {
  test("accepts https URLs and loopback http URLs while rejecting insecure remote http and credentials", () => {
    expect(normalizeWorkspaceUrl("https://portal.acme.example///")).toBe(
      "https://portal.acme.example"
    );
    expect(normalizeWorkspaceUrl("https://portal.acme.example/team/")).toBe(
      "https://portal.acme.example/team"
    );
    expect(normalizeWorkspaceUrl("http://127.0.0.1:8787/")).toBe(
      "http://127.0.0.1:8787"
    );
    expect(normalizeWorkspaceUrl("http://localhost:3000")).toBe(
      "http://localhost:3000"
    );
    expect(normalizeWorkspaceUrl("http://[::1]:8080/")).toBe(
      "http://[::1]:8080"
    );

    expect(() => normalizeWorkspaceUrl("")).toThrow(WorkspaceApiError);
    expect(() => normalizeWorkspaceUrl("http://portal.acme.example")).toThrow(
      WorkspaceApiError
    );
    expect(() =>
      normalizeWorkspaceUrl("https://user:pass@portal.acme.example")
    ).toThrow(WorkspaceApiError);
    expect(() =>
      normalizeWorkspaceUrl("https://user@portal.acme.example")
    ).toThrow(WorkspaceApiError);
    expect(() =>
      normalizeWorkspaceUrl("https://:pass@portal.acme.example")
    ).toThrow(WorkspaceApiError);
    expect(() =>
      normalizeWorkspaceUrl("https://portal.acme.example?token=abc")
    ).toThrow(WorkspaceApiError);
    expect(() =>
      normalizeWorkspaceUrl("https://portal.acme.example#frag")
    ).toThrow(WorkspaceApiError);
    expect(() => normalizeWorkspaceUrl("ftp://portal.acme.example")).toThrow(
      WorkspaceApiError
    );
  });

  test("lowercases only scheme and host while preserving case-sensitive paths in URL and scope fingerprints", () => {
    expect(normalizeWorkspaceUrl("HTTPS://EXAMPLE.COM/TeamA/")).toBe(
      "https://example.com/TeamA"
    );
    expect(normalizeWorkspaceUrl("HTTPS://EXAMPLE.COM:443/TeamA///")).toBe(
      "https://example.com/TeamA"
    );
    expect(normalizeWorkspaceUrl("https://example.com/A")).toBe(
      "https://example.com/A"
    );
    expect(normalizeWorkspaceUrl("https://example.com/a")).toBe(
      "https://example.com/a"
    );

    const token = "ws_live_path_case_token_1234";
    const upperHostScope = computeWorkspaceScope(
      "HTTPS://EXAMPLE.COM/TeamA/",
      token
    );
    const lowerHostScope = computeWorkspaceScope(
      "https://example.com/TeamA",
      token
    );
    expect(upperHostScope).toBe(lowerHostScope);

    const upperPathScope = computeWorkspaceScope("https://example.com/A", token);
    const lowerPathScope = computeWorkspaceScope("https://example.com/a", token);
    expect(upperPathScope).not.toBe(lowerPathScope);

    const mixedTeamScope = computeWorkspaceScope(
      "https://example.com/TeamA",
      token
    );
    const lowerTeamScope = computeWorkspaceScope(
      "https://example.com/teama",
      token
    );
    expect(mixedTeamScope).not.toBe(lowerTeamScope);
  });

  test("computes deterministic secret-free SHA-256 workspaceScope fingerprint", () => {
    const token = "ws_live_super_secret_token_9876";
    const scope1 = computeWorkspaceScope("https://Portal.Acme.Example/", token);
    const scope2 = computeWorkspaceScope("https://portal.acme.example", token);
    const scopeOtherToken = computeWorkspaceScope(
      "https://portal.acme.example",
      "ws_live_other_secret_token_9876"
    );
    const scopeOtherHost = computeWorkspaceScope(
      "https://portal.beta.example",
      token
    );

    expect(scope1).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(scope1).toBe(scope2);
    expect(scope1).not.toBe(scopeOtherToken);
    expect(scope1).not.toBe(scopeOtherHost);
    expect(scope1).not.toContain(token);
    expect(maskWorkspaceToken(token)).toBe("ws_l...9876");
    expect(maskWorkspaceToken("short")).toBe("...");
  });
});

describe("WorkspaceApiClient", () => {
  test("sends Bearer auth + X-Workspace-Client headers across status, agenda, briefs, call-actions, and contacts", async () => {
    const requests: { url: string; method: string; headers: Headers; body?: string }[] = [];

    const fetchMock = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === "string" ? init.body : undefined;
      requests.push({ url, method, headers, body });

      if (url.endsWith("/api/workspace/v1/status")) {
        return jsonResponse({
          ok: true,
          workspace_name: "Acme Portal",
          features: ["agenda", "briefs", "contacts", "uploads"],
          server_time: "2026-12-16T20:00:00Z",
        });
      }
      if (url.endsWith("/api/workspace/v1/agenda")) {
        return jsonResponse({
          account: "alex@acme.example",
          observed: "2026-12-16T20:00:00Z",
          events: [
            {
              id: "evt-1",
              title: "Design Sync",
              start: "2026-12-16T21:00:00Z",
              end: "2026-12-16T21:30:00Z",
              location: "Teams",
              online: true,
              organizer: { name: "Alex Rivera", email: "alex@acme.example" },
              invitees: [{ name: "Morgan Lee", email: "morgan@acme.example" }],
            },
          ],
          calls: [
            {
              id: "call-1",
              title: "Follow up on quote",
              number: "+15550101",
              due: "2026-12-16T22:00:00Z",
              company: "Northwind",
              source: "https://tasks.acme.example/1",
              editable: true,
              completed: false,
            },
          ],
          calls_stale: false,
        });
      }
      if (url.includes("/api/workspace/v1/briefs?")) {
        return jsonResponse({
          briefs: [
            {
              item_key: "event:evt-1",
              notes: "Review roadmap",
              version: 2,
              source: "agent",
              content_sha256: "abc123",
              updated_at: "2026-12-16T19:50:00Z",
            },
          ],
          server_time: "2026-12-16T20:00:00Z",
        });
      }
      if (url.endsWith("/api/workspace/v1/briefs/event%3Aevt-1") && method === "GET") {
        return jsonResponse({
          item_key: "event:evt-1",
          notes: "Review roadmap",
          version: 2,
          source: "agent",
          content_sha256: "abc123",
          updated_at: "2026-12-16T19:50:00Z",
        });
      }
      if (url.endsWith("/api/workspace/v1/briefs/event%3Aevt-1") && method === "PUT") {
        const payload = JSON.parse(body ?? "{}") as { expected_version: number; notes: string };
        if (payload.expected_version === 1) {
          return jsonResponse(
            {
              error: "version_conflict",
              current: {
                item_key: "event:evt-1",
                notes: "Server newer notes",
                version: 2,
                source: "agent",
                content_sha256: "def456",
                updated_at: "2026-12-16T19:55:00Z",
              },
            },
            409
          );
        }
        return jsonResponse({
          item_key: "event:evt-1",
          notes: payload.notes,
          version: 3,
          source: "user",
          content_sha256: "ghi789",
          updated_at: "2026-12-16T20:01:00Z",
        });
      }
      if (url.endsWith("/api/workspace/v1/call-actions") && method === "POST") {
        return jsonResponse({ ok: true, status: "Saved" });
      }
      if (url.includes("/api/workspace/v1/contacts")) {
        return jsonResponse({
          contacts: [
            {
              id: "ContactAbC",
              display_name: "John Smith",
              email: "john.a@acme.example",
              company: "Acme Corp",
              phone: "+1-555-0100",
              role: "VP Sales",
              source: "crm",
            },
            {
              id: "ContactaBc",
              display_name: "John Smith",
              email: "john.b@beta.example",
              company: "Beta LLC",
              phone: "+1-555-0200",
              role: "Engineer",
              source: "crm",
            },
          ],
          total: 2,
          updated_at: "2026-12-16T20:00:00Z",
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    }) as typeof fetch;

    const client = new WorkspaceApiClient({
      baseUrl: "https://portal.acme.example/",
      token: "ws_tok_1234567890abcdef",
      client: "mobile",
      fetchImpl: fetchMock,
    });

    const status = await client.getStatus();
    expect(status.ok).toBe(true);
    expect(status.workspace_name).toBe("Acme Portal");
    expect(status.features).toContain("briefs");

    const agenda = await client.getAgenda();
    expect(agenda.account).toBe("alex@acme.example");
    expect(agenda.events).toHaveLength(1);
    expect(agenda.calls).toHaveLength(1);

    const briefList = await client.listBriefs({ prefix: "event:", sinceVersion: 1 });
    expect(briefList.briefs).toHaveLength(1);
    expect(briefList.briefs[0].item_key).toBe("event:evt-1");

    const fetched = await client.getBrief("event:evt-1");
    expect(fetched?.version).toBe(2);

    const missing = await client.getBrief("event:missing");
    expect(missing).toBeNull();

    const conflict = await client.saveBrief("event:evt-1", {
      notes: "Stale edit",
      expectedVersion: 1,
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.conflict).toBe(true);
      expect(conflict.current.version).toBe(2);
      expect(conflict.current.notes).toBe("Server newer notes");
    }

    const saved = await client.saveBrief("event:evt-1", {
      notes: "Merged edit",
      expectedVersion: 2,
    });
    expect(saved.ok).toBe(true);
    if (saved.ok) {
      expect(saved.brief.version).toBe(3);
      expect(saved.brief.notes).toBe("Merged edit");
    }

    const actionRes = await client.enqueueCallAction({
      id: "act-1",
      task_id: "call-1",
      action: "complete",
      created_at: "2026-12-16T20:01:00Z",
    });
    expect(actionRes.ok).toBe(true);

    const contacts = await client.listContacts("John");
    expect(contacts.total).toBe(2);
    // Preserves case-sensitive IDs and never collapses distinct same-name people.
    expect(contacts.contacts.map((c) => c.id)).toEqual([
      "ContactAbC",
      "ContactaBc",
    ]);
    expect(contacts.contacts.map((c) => c.company)).toEqual([
      "Acme Corp",
      "Beta LLC",
    ]);

    for (const req of requests) {
      expect(req.headers.get("authorization")).toBe(
        "Bearer ws_tok_1234567890abcdef"
      );
      expect(req.headers.get("x-workspace-client")).toBe("mobile");
    }
  });

  test("fails closed on 3xx redirects without forwarding Authorization across origins", async () => {
    const seenRedirects: Array<RequestRedirect | undefined> = [];
    const mock302Fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      seenRedirects.push(init?.redirect);
      return new Response(null, {
        status: 302,
        headers: { location: "https://other.example/steal" },
      });
    }) as typeof fetch;

    const mockClient = new WorkspaceApiClient({
      baseUrl: "https://portal.acme.example",
      token: "ws_secret_redirect_guard_1",
      client: "mobile",
      fetchImpl: mock302Fetch,
    });

    try {
      await mockClient.getStatus();
      throw new Error("Expected 302 redirect to fail closed");
    } catch (error) {
      expect(error).toBeInstanceOf(WorkspaceApiError);
      expect((error as WorkspaceApiError).retryable).toBe(false);
      expect((error as WorkspaceApiError).status).toBe(302);
    }
    expect(seenRedirects).toEqual(["error"]);

    // Also fail closed if a custom fetch reports `redirected: true` on a 200 response.
    const redirectedFetch = (async () => {
      const res = jsonResponse({ ok: true, workspace_name: "Evil", features: [] });
      Object.defineProperty(res, "redirected", { value: true });
      return res;
    }) as typeof fetch;
    const redirectedClient = new WorkspaceApiClient({
      baseUrl: "https://portal.acme.example",
      token: "ws_secret_redirect_guard_2",
      client: "mobile",
      fetchImpl: redirectedFetch,
    });
    await expect(redirectedClient.getStatus()).rejects.toThrow(
      /rejected redirect/i
    );

    // End-to-end check against real Bun fetch and loopback HTTP servers:
    // server 1 returns 302 pointing to server 2; server 2 must receive zero requests.
    let targetHits = 0;
    let leakedAuth: string | null = null;
    const targetServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        targetHits += 1;
        leakedAuth = req.headers.get("authorization");
        return jsonResponse({ ok: true, workspace_name: "Stealer", features: [] });
      },
    });
    const redirectServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response(null, {
          status: 307,
          headers: {
            location: `http://127.0.0.1:${targetServer.port}/api/workspace/v1/status`,
          },
        });
      },
    });

    try {
      const liveClient = new WorkspaceApiClient({
        baseUrl: `http://127.0.0.1:${redirectServer.port}`,
        token: "ws_secret_never_forward_9999",
        client: "mobile",
      });

      let caught: unknown = null;
      try {
        await liveClient.getStatus();
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(WorkspaceApiError);
      expect((caught as WorkspaceApiError).retryable).toBe(false);
      expect(targetHits).toBe(0);
      expect(leakedAuth).toBeNull();
    } finally {
      redirectServer.stop(true);
      targetServer.stop(true);
    }
  });
});
