import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  AUTH0_DEFAULT_URL,
  AUTH0_METHOD,
  AUTH0_TOOLS,
  auth0Client,
  auth0Risk,
  isAuth0Connection,
  isCurrentAuth0CatalogEntry,
} from "./index.js";

const TEST_DOMAIN = "dev-tenant.us.auth0.com";
const TEST_CLIENT_ID = "cid_12345";
const TEST_CLIENT_SECRET = "csec_secret_98765";
const TEST_TOKEN = "eyJ.minted_access_token_xyz.sig";
const TEST_URL = `https://${TEST_CLIENT_ID}:${TEST_CLIENT_SECRET}@${TEST_DOMAIN}`;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("auth0 connector", () => {
  it("registers in REST_CONNECTORS with reviewed read/write catalog and descriptor hashes", () => {
    const conn = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "auth0",
        connectionMethodKey: AUTH0_METHOD,
        url: AUTH0_DEFAULT_URL,
      },
    };
    expect(isAuth0Connection(conn)).toBe(true);
    expect(
      isAuth0Connection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "auth0",
          connectionMethodKey: AUTH0_METHOD,
          url: "https://evil.example/api/v2",
        },
      }),
    ).toBe(false);
    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("auth0");

    expect(AUTH0_TOOLS.map(tool => tool.name)).toEqual([
      "auth0_list_users",
      "auth0_get_user",
      "auth0_list_roles",
      "auth0_list_clients",
      "auth0_list_logs",
      "auth0_update_user",
      "auth0_create_role",
    ]);
    for (const tool of AUTH0_TOOLS) {
      const risk = auth0Risk(tool.name);
      expect(
        isCurrentAuth0CatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, risk),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(true);
    }
    expect(auth0Risk("auth0_list_users")).toBe("read");
    expect(auth0Risk("auth0_update_user")).toBe("write");
    expect(auth0Risk("auth0_unlisted")).toBe("write");
  });

  it("exchanges M2M client_credentials token once, caches it, handles all 7 tools, omits client_secret, and redacts secrets", async () => {
    const calls: Array<{ url: string; method: string; auth: string | null; body?: string }> = [];
    const client = auth0Client({ Authorization: `Bearer ${TEST_URL}` }, async (url, init) => {
      const headers = new Headers(init.headers);
      calls.push({
        url,
        method: init.method ?? "GET",
        auth: headers.get("authorization"),
        body: typeof init.body === "string" ? init.body : undefined,
      });
      if (url === `https://${TEST_DOMAIN}/oauth/token`) {
        return jsonResponse({ access_token: TEST_TOKEN, expires_in: 3600, token_type: "Bearer" });
      }
      if (url.includes("/api/v2/clients")) {
        return jsonResponse({
          total: 1,
          clients: [
            {
              client_id: "app_1",
              name: `Default App ${TEST_CLIENT_SECRET}`,
              app_type: "spa",
              client_secret: "SUPER_SECRET_CLIENT_KEY_NEVER_EXPOSE",
              signing_keys: [{ key: "PRIVATE_SIGNING_KEY" }],
            },
          ],
        });
      }
      if (url.includes("/api/v2/users/auth0%7C123") && (init.method ?? "GET") === "PATCH") {
        return jsonResponse({ user_id: "auth0|123", name: "Updated", blocked: true });
      }
      if (url.includes("/api/v2/users/auth0%7C123")) {
        return jsonResponse({
          user_id: "auth0|123",
          email: "alice@example.com",
          name: `Alice ${TEST_TOKEN}`,
          identities: [{ connection: "Username-Password-Authentication", provider: "auth0", user_id: "123", access_token: "idp_secret" }],
        });
      }
      if (url.includes("/api/v2/users")) {
        return jsonResponse({
          total: 1,
          users: [{ user_id: "auth0|123", email: "alice@example.com", name: `Alice ${TEST_CLIENT_SECRET}` }],
        });
      }
      if (url.includes("/api/v2/roles") && (init.method ?? "GET") === "POST") {
        return jsonResponse({ id: "rol_1", name: "Editor", description: "Can edit" });
      }
      if (url.includes("/api/v2/roles")) {
        return jsonResponse({ total: 1, roles: [{ id: "rol_1", name: "Editor", description: "Can edit" }] });
      }
      return jsonResponse({
        total: 1,
        logs: [{ log_id: "log_1", date: "2026-12-13T16:42:29.978Z", type: "seccft", description: `ok ${TEST_TOKEN}` }],
      });
    });

    const probed = await client.probe();
    expect(probed).toEqual({ connected: true, domain: TEST_DOMAIN, totalClients: 1 });

    const users = (await client.invoke("auth0_list_users", { q: "email:\"alice@example.com\"", per_page: 5 })) as Record<string, unknown>;
    expect(users.count).toBe(1);
    expect(JSON.stringify(users)).not.toContain(TEST_CLIENT_SECRET);

    const user = (await client.invoke("auth0_get_user", { user_id: "auth0|123" })) as Record<string, unknown>;
    expect(user.user_id).toBe("auth0|123");
    expect(JSON.stringify(user)).not.toContain(TEST_TOKEN);
    expect(JSON.stringify(user)).not.toContain("idp_secret");

    const roles = (await client.invoke("auth0_list_roles", { name_filter: "Ed" })) as Record<string, unknown>;
    expect(roles.count).toBe(1);

    const clients = (await client.invoke("auth0_list_clients", {})) as Record<string, unknown>;
    expect(clients.count).toBe(1);
    expect(JSON.stringify(clients)).not.toContain("SUPER_SECRET_CLIENT_KEY_NEVER_EXPOSE");
    expect(JSON.stringify(clients)).not.toContain("PRIVATE_SIGNING_KEY");
    expect(JSON.stringify(clients)).not.toContain(TEST_CLIENT_SECRET);

    const logs = (await client.invoke("auth0_list_logs", { per_page: 5 })) as Record<string, unknown>;
    expect(logs.count).toBe(1);
    expect(JSON.stringify(logs)).not.toContain(TEST_TOKEN);

    const updated = (await client.invoke("auth0_update_user", { user_id: "auth0|123", blocked: true, name: "Updated" })) as Record<string, unknown>;
    expect(updated.blocked).toBe(true);

    const createdRole = (await client.invoke("auth0_create_role", { name: "Editor", description: "Can edit" })) as Record<string, unknown>;
    expect(createdRole.id).toBe("rol_1");

    const tokenCalls = calls.filter(c => c.url.endsWith("/oauth/token"));
    expect(tokenCalls).toHaveLength(1);
    expect(JSON.parse(tokenCalls[0]!.body!)).toEqual({
      grant_type: "client_credentials",
      client_id: TEST_CLIENT_ID,
      client_secret: TEST_CLIENT_SECRET,
      audience: `https://${TEST_DOMAIN}/api/v2/`,
    });
    const apiCalls = calls.filter(c => !c.url.endsWith("/oauth/token"));
    expect(apiCalls).toHaveLength(8);
    for (const call of apiCalls) {
      expect(call.auth).toBe(`Bearer ${TEST_TOKEN}`);
    }

    let secondInstanceTokenCalls = 0;
    const secondClient = auth0Client({ Authorization: `Bearer ${TEST_URL}` }, async (url, init) => {
      if (url.endsWith("/oauth/token")) {
        secondInstanceTokenCalls++;
        return jsonResponse({ access_token: "unexpected", expires_in: 3600 });
      }
      expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${TEST_TOKEN}`);
      return jsonResponse({ total: 1, clients: [{ client_id: "app_1", name: "Default App" }] });
    });
    expect(await secondClient.probe()).toEqual({ connected: true, domain: TEST_DOMAIN, totalClients: 1 });
    expect(secondInstanceTokenCalls).toBe(0);
  });

  it("rejects non-auth0 tenant URLs, path traversal IDs, empty updates, and unknown keys with zero upstream calls", async () => {
    expect(() =>
      auth0Client({ Authorization: "Bearer https://cid:sec@evil.example" }, async () => jsonResponse({})),
    ).toThrow(/Auth0 M2M Management URL/i);

    const client = auth0Client({ Authorization: `Bearer ${TEST_URL}` }, async () => {
      throw new Error("should not call upstream");
    });

    await expect(client.invoke("auth0_list_users", { extra: 1 })).rejects.toMatchObject({
      status: 422,
      details: { code: "auth0_invalid_arguments" },
    });
    await expect(client.invoke("auth0_get_user", { user_id: ".." })).rejects.toMatchObject({
      status: 422,
      details: { code: "auth0_invalid_arguments" },
    });
    await expect(client.invoke("auth0_get_user", { user_id: "auth0|1", extra: 1 })).rejects.toMatchObject({
      status: 422,
      details: { code: "auth0_invalid_arguments" },
    });
    await expect(client.invoke("auth0_list_roles", { extra: 1 })).rejects.toMatchObject({
      status: 422,
      details: { code: "auth0_invalid_arguments" },
    });
    await expect(client.invoke("auth0_list_clients", { extra: 1 })).rejects.toMatchObject({
      status: 422,
      details: { code: "auth0_invalid_arguments" },
    });
    await expect(client.invoke("auth0_list_logs", { extra: 1 })).rejects.toMatchObject({
      status: 422,
      details: { code: "auth0_invalid_arguments" },
    });
    await expect(client.invoke("auth0_update_user", { user_id: "auth0|1" })).rejects.toMatchObject({
      status: 422,
      details: { code: "auth0_invalid_arguments" },
    });
    await expect(client.invoke("auth0_create_role", { name: "ok", extra: 1 })).rejects.toMatchObject({
      status: 422,
      details: { code: "auth0_invalid_arguments" },
    });
    await expect(client.invoke("auth0_unknown", {})).rejects.toMatchObject({
      status: 404,
      details: { code: "auth0_unknown_tool" },
    });
  });

  it("maps HTTP errors, guards malformed responses, preserves pre-aborted write deadline vs active write outcome_unknown, handles token aborts, and enforces 4 MiB cap", async () => {
    const authFailUrl = `https://cid_authfail:csec_authfail@${TEST_DOMAIN}`;
    const authFailClient = auth0Client({ Authorization: `Bearer ${authFailUrl}` }, async () =>
      jsonResponse({ error: "access_denied" }, 401),
    );
    await expect(authFailClient.probe()).rejects.toMatchObject({
      status: 401,
      details: { code: "auth0_auth_failed" },
    });

    const tokenAbortUrl = `https://cid_tokabort:csec_tokabort@${TEST_DOMAIN}`;
    const tokenAbortController = new AbortController();
    const tokenAbortClient = auth0Client(
      { Authorization: `Bearer ${tokenAbortUrl}` },
      async () => {
        tokenAbortController.abort();
        throw new DOMException("Aborted", "AbortError");
      },
      tokenAbortController.signal,
    );
    await expect(tokenAbortClient.probe()).rejects.toMatchObject({
      status: 504,
      details: { code: "auth0_deadline_exceeded" },
    });

    const badWriteClient = auth0Client({ Authorization: `Bearer ${TEST_URL}` }, async url => {
      if (url.endsWith("/oauth/token")) return jsonResponse({ access_token: TEST_TOKEN, expires_in: 3600 });
      return jsonResponse({ unexpected: true });
    });
    await expect(badWriteClient.invoke("auth0_create_role", { name: "Admin" })).rejects.toMatchObject({
      status: 502,
      details: { code: "auth0_outcome_unknown" },
    });

    const preAborted = new AbortController();
    preAborted.abort();
    let preCalls = 0;
    const preAbortedClient = auth0Client(
      { Authorization: `Bearer ${TEST_URL}` },
      async () => {
        preCalls++;
        return jsonResponse({});
      },
      preAborted.signal,
    );
    await expect(preAbortedClient.invoke("auth0_create_role", { name: "Admin" })).rejects.toMatchObject({
      status: 504,
      details: { code: "auth0_deadline_exceeded" },
    });
    expect(preCalls).toBe(0);

    const midFlight = new AbortController();
    const midFlightClient = auth0Client(
      { Authorization: `Bearer ${TEST_URL}` },
      async url => {
        if (url.endsWith("/oauth/token")) return jsonResponse({ access_token: TEST_TOKEN, expires_in: 3600 });
        midFlight.abort();
        return await new Promise<Response>(() => {});
      },
      midFlight.signal,
    );
    await expect(midFlightClient.invoke("auth0_create_role", { name: "Admin" })).rejects.toMatchObject({
      status: 504,
      details: { code: "auth0_outcome_unknown" },
    });

    const oversizedClient = auth0Client({ Authorization: `Bearer ${TEST_URL}` }, async url => {
      if (url.endsWith("/oauth/token")) return jsonResponse({ access_token: TEST_TOKEN, expires_in: 3600 });
      return new Response("x".repeat(4 * 1024 * 1024 + 64), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    await expect(oversizedClient.probe()).rejects.toMatchObject({
      status: 502,
      details: { code: "auth0_output_limit" },
    });
  });

  it("deduplicates concurrent client_credentials token exchanges for the same cacheKey", async () => {
    const dedupUrl = `https://cid_dedup:csec_dedup@${TEST_DOMAIN}`;
    let tokenCalls = 0;
    let releaseToken!: () => void;
    const tokenGate = new Promise<void>(resolve => {
      releaseToken = resolve;
    });
    const req = async (url: string) => {
      if (url.endsWith("/oauth/token")) {
        tokenCalls++;
        await tokenGate;
        return jsonResponse({ access_token: "tok_dedup_123", expires_in: 3600 });
      }
      return jsonResponse({ clients: [], total: 0 });
    };
    const c1 = auth0Client({ Authorization: `Bearer ${dedupUrl}` }, req);
    const c2 = auth0Client({ Authorization: `Bearer ${dedupUrl}` }, req);
    const p1 = c1.probe();
    const p2 = c2.probe();
    releaseToken();
    await Promise.all([p1, p2]);
    expect(tokenCalls).toBe(1);
  });

  it("isolates per-caller deadlines when sharing a pending token exchange", async () => {
    const splitUrl = `https://cid_split:csec_split@${TEST_DOMAIN}`;
    let tokenCalls = 0;
    let releaseToken!: () => void;
    const tokenGate = new Promise<void>(resolve => {
      releaseToken = resolve;
    });
    const req = async (url: string) => {
      if (url.endsWith("/oauth/token")) {
        tokenCalls++;
        await tokenGate;
        return jsonResponse({ access_token: "tok_split_456", expires_in: 3600 });
      }
      return jsonResponse({ clients: [], total: 0 });
    };
    const shortClient = auth0Client(
      { Authorization: `Bearer ${splitUrl}` },
      req,
      new AbortController().signal,
      Date.now() + 25,
    );
    const longClient = auth0Client(
      { Authorization: `Bearer ${splitUrl}` },
      req,
      new AbortController().signal,
      Date.now() + 5_000,
    );
    const shortPromise = shortClient.probe();
    const longPromise = longClient.probe();

    await expect(shortPromise).rejects.toMatchObject({
      status: 504,
      details: { code: "auth0_deadline_exceeded" },
    });
    releaseToken();
    await expect(longPromise).resolves.toMatchObject({ connected: true, totalClients: 0 });
    expect(tokenCalls).toBe(1);
  });
});
