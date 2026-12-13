import { describe, expect, it } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import {
  DESCOPE_API_URL,
  DESCOPE_TOOLS,
  descopeClient,
  descopeRisk,
  isCurrentDescopeCatalogEntry,
  isDescopeConnection,
} from "./index.js";

const PROJECT_ID = "P3NQLniuMVbAlkV7X9i12uMjS4ft";
const MGMT_KEY = "K3_secret_mgmt_key_9a8b7c6d5e";
const AUTH_HEADERS = { Authorization: `Bearer ${MGMT_KEY}` };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Descope reviewed REST connector", () => {
  it("registers in restConnectorFor, validates schemas, and maintains catalog parity", () => {
    expect(DESCOPE_TOOLS).toHaveLength(7);
    expect(isDescopeConnection({ transport: "rest_api", config: { sourceTemplateKey: "descope" } })).toBe(true);
    expect(isDescopeConnection({ transport: "rest_api", config: { url: DESCOPE_API_URL } })).toBe(true);
    expect(isDescopeConnection({ transport: "rest_api", config: { serverUrl: `${DESCOPE_API_URL}/` } })).toBe(true);
    expect(isDescopeConnection({ transport: "mcp", config: { url: DESCOPE_API_URL } })).toBe(false);
    expect(
      restConnectorFor({ transport: "rest_api", config: { url: `${DESCOPE_API_URL}/` } })?.sourceTemplateKey,
    ).toBe("descope");

    const writeNames = new Set(["descope_create_user", "descope_create_tenant"]);
    for (const tool of DESCOPE_TOOLS) {
      expect(tool.inputSchema.type).toBe("object");
      expect(descopeRisk(tool.name)).toBe(writeNames.has(tool.name) ? "write" : "read");
      expect(
        isCurrentDescopeCatalogEntry({
          toolName: tool.name,
          riskLevel: descopeRisk(tool.name),
          schemaHash: stableHash(tool.inputSchema),
          versionHash: descriptorHash(tool, descopeRisk(tool.name)),
        }),
      ).toBe(true);
    }
    expect(descopeRisk("descope_unknown")).toBe("write");
    expect(
      isCurrentDescopeCatalogEntry({
        toolName: "descope_unknown",
        riskLevel: "read",
        schemaHash: null,
        versionHash: "stale",
      }),
    ).toBe(false);
  });

  it("probes /tenant/all with projectId:key Bearer auth and redacts secrets", async () => {
    const seen: Array<{ url: string; auth: string | null }> = [];
    const client = descopeClient(AUTH_HEADERS, async (url, init) => {
      const h = new Headers(init.headers);
      seen.push({ url, auth: h.get("authorization") });
      return jsonResponse({
        tenants: [{ id: "t1", name: `Acme ${MGMT_KEY}` }],
      });
    }, PROJECT_ID);

    const probed = await client.probe() as { ok: boolean; projectId: string; tenantCount: number };
    expect(probed).toEqual({ ok: true, projectId: PROJECT_ID, tenantCount: 1 });
    expect(seen).toEqual([
      {
        url: "https://api.descope.com/v1/mgmt/tenant/all",
        auth: `Bearer ${PROJECT_ID}:${MGMT_KEY}`,
      },
    ]);

    expect(() => descopeClient({}, async () => jsonResponse({}), PROJECT_ID)).toThrow(/missing or malformed/i);
    expect(() => descopeClient(AUTH_HEADERS, async () => jsonResponse({}), "bad")).toThrow(/Project ID/i);
  });

  it("handles all 7 read & write tools with exact URLs/bodies, omits sensitive user fields, and guards malformed responses", async () => {
    const seen: Array<{ method: string; url: string; body: unknown }> = [];
    const client = descopeClient(AUTH_HEADERS, async (url, init) => {
      const parsedBody = typeof init.body === "string" ? JSON.parse(init.body) : null;
      seen.push({ method: init.method ?? "GET", url, body: parsedBody });
      if (url.endsWith("/user/search")) {
        return jsonResponse({
          users: [
            {
              userId: "U1",
              loginIds: ["alice@example.com"],
              name: `Alice ${MGMT_KEY}`,
              email: "alice@example.com",
              verifiedEmail: true,
              status: "enabled",
              TOTP: true,
              recoveryCodes: true,
              password: true,
            },
          ],
        });
      }
      if (url.includes("/user?")) {
        return jsonResponse({
          user: { userId: "U1", loginIds: ["alice@example.com"], email: "alice@example.com", status: "enabled", TOTP: true },
        });
      }
      if (url.endsWith("/tenant/all")) {
        return jsonResponse({ tenants: [{ id: "T1", name: "Acme", selfProvisioningDomains: ["acme.test"] }] });
      }
      if (url.endsWith("/role/all")) {
        return jsonResponse({ roles: [{ name: "Admin", description: "Full access", permissionNames: ["read"] }] });
      }
      if (url.endsWith("/permission/all")) {
        return jsonResponse({ permissions: [{ name: "read", description: "Read access", systemDefault: false }] });
      }
      if (url.endsWith("/user/create")) {
        return jsonResponse({
          user: { userId: "U2", loginIds: ["bob@example.com"], email: "bob@example.com", name: "Bob", status: "enabled" },
        });
      }
      if (url.endsWith("/tenant/create")) {
        return jsonResponse({ id: "T2" });
      }
      return jsonResponse({});
    }, PROJECT_ID);

    const search = await client.invoke("descope_search_users", { text: "alice", limit: 10, page: 0 }) as {
      count: number;
      users: Array<Record<string, unknown>>;
    };
    expect(search.count).toBe(1);
    expect(search.users[0]?.name).not.toContain(MGMT_KEY);
    expect(search.users[0]?.TOTP).toBeUndefined();
    expect(search.users[0]?.recoveryCodes).toBeUndefined();

    const user = await client.invoke("descope_get_user", { identifier: "alice@example.com" }) as {
      user: Record<string, unknown>;
    };
    expect(user.user.userId).toBe("U1");
    expect(user.user.TOTP).toBeUndefined();

    const tenants = await client.invoke("descope_list_tenants", {}) as { count: number };
    expect(tenants.count).toBe(1);

    const roles = await client.invoke("descope_list_roles", {}) as { count: number };
    expect(roles.count).toBe(1);

    const perms = await client.invoke("descope_list_permissions", {}) as { count: number };
    expect(perms.count).toBe(1);

    const createdUser = await client.invoke("descope_create_user", {
      loginId: "bob@example.com",
      email: "bob@example.com",
      name: "Bob",
      verifiedEmail: true,
    }) as { user: Record<string, unknown> };
    expect(createdUser.user.userId).toBe("U2");

    const createdTenant = await client.invoke("descope_create_tenant", {
      name: "Beta Corp",
      selfProvisioningDomains: ["beta.test"],
    }) as { id: string; name: string };
    expect(createdTenant).toEqual({ id: "T2", name: "Beta Corp" });

    expect(seen).toEqual([
      { method: "POST", url: "https://api.descope.com/v1/mgmt/user/search", body: { text: "alice", limit: 10, page: 0 } },
      { method: "GET", url: "https://api.descope.com/v1/mgmt/user?identifier=alice%40example.com", body: null },
      { method: "GET", url: "https://api.descope.com/v1/mgmt/tenant/all", body: null },
      { method: "GET", url: "https://api.descope.com/v1/mgmt/role/all", body: null },
      { method: "GET", url: "https://api.descope.com/v1/mgmt/permission/all", body: null },
      {
        method: "POST",
        url: "https://api.descope.com/v1/mgmt/user/create",
        body: { identifier: "bob@example.com", email: "bob@example.com", name: "Bob", verifiedEmail: true },
      },
      {
        method: "POST",
        url: "https://api.descope.com/v1/mgmt/tenant/create",
        body: { name: "Beta Corp", selfProvisioningDomains: ["beta.test"] },
      },
    ]);

    for (const [toolName, args, badBody, expectedCode] of [
      ["descope_search_users", {}, { users: [null] }, "descope_invalid_response"],
      ["descope_list_tenants", {}, { tenants: "bad" }, "descope_invalid_response"],
      ["descope_get_user", { userId: "U1" }, { user: {} }, "descope_invalid_response"],
      ["descope_create_user", { loginId: "x@test.com" }, { user: {} }, "descope_outcome_unknown"],
      ["descope_create_tenant", { name: "X" }, {}, "descope_outcome_unknown"],
    ] as const) {
      const badClient = descopeClient(AUTH_HEADERS, async () => jsonResponse(badBody), PROJECT_ID);
      await expect(badClient.invoke(toolName, args)).rejects.toMatchObject({
        status: 502,
        details: { code: expectedCode },
      });
    }
  });

  it("enforces 4 MiB cap, active vs pre-aborted write timeout semantics, and per-tool invalid/unknown argument rejection", async () => {
    const oversized = "x".repeat(4 * 1024 * 1024 + 128);
    const bigClient = descopeClient(AUTH_HEADERS, async () =>
      new Response(oversized, { status: 200, headers: { "content-type": "application/json" } }),
    PROJECT_ID);
    await expect(bigClient.invoke("descope_list_tenants", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "descope_output_limit" },
    });

    const preAborted = new AbortController();
    preAborted.abort();
    let preAbortCalls = 0;
    const preAbortClient = descopeClient(
      AUTH_HEADERS,
      async () => {
        preAbortCalls++;
        return jsonResponse({ id: "T9" });
      },
      PROJECT_ID,
      preAborted.signal,
    );
    await expect(preAbortClient.invoke("descope_create_tenant", { name: "NeverSent" })).rejects.toMatchObject({
      status: 504,
      details: { code: "descope_deadline_exceeded" },
    });
    expect(preAbortCalls).toBe(0);

    const activeAbort = new AbortController();
    let dispatched = false;
    let markDispatched!: () => void;
    const dispatchedPromise = new Promise<void>(resolve => {
      markDispatched = resolve;
    });
    const activeWriteClient = descopeClient(
      AUTH_HEADERS,
      async (_url, init) => {
        dispatched = true;
        markDispatched();
        return await new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        });
      },
      PROJECT_ID,
      activeAbort.signal,
    );
    const pendingWrite = activeWriteClient.invoke("descope_create_tenant", { name: "InFlight" });
    await dispatchedPromise;
    activeAbort.abort();
    await expect(pendingWrite).rejects.toMatchObject({
      status: 504,
      details: { code: "descope_outcome_unknown" },
    });
    expect(dispatched).toBe(true);

    let upstreamCalls = 0;
    const strictClient = descopeClient(AUTH_HEADERS, async () => {
      upstreamCalls++;
      return jsonResponse({});
    }, PROJECT_ID);
    const badCases: Array<[string, Record<string, unknown>]> = [
      ["descope_search_users", { limit: 0 }],
      ["descope_search_users", { extra: 1 }],
      ["descope_get_user", {}],
      ["descope_get_user", { userId: "U1", identifier: "a@b.com" }],
      ["descope_get_user", { userId: "U1", extra: 1 }],
      ["descope_list_tenants", { extra: 1 }],
      ["descope_list_roles", { extra: 1 }],
      ["descope_list_permissions", { extra: 1 }],
      ["descope_create_user", { loginId: "" }],
      ["descope_create_user", { loginId: "a@b.com", email: "not-email" }],
      ["descope_create_user", { loginId: "a@b.com", extra: 1 }],
      ["descope_create_tenant", { name: "" }],
      ["descope_create_tenant", { name: "Acme", extra: 1 }],
    ];
    for (const [toolName, args] of badCases) {
      await expect(strictClient.invoke(toolName, args)).rejects.toMatchObject({
        status: 422,
        details: { code: "descope_invalid_arguments" },
      });
    }
    expect(upstreamCalls).toBe(0);
  });

  it("maps HTTP 401, 403, 404, 422, 429, and 5xx provider failures without leaking the Management Key", async () => {
    for (const [httpStatus, expectedStatus, pattern] of [
      [401, 401, /rejected this Project ID or Management Key/i],
      [403, 403, /denied access/i],
      [404, 404, /could not find/i],
      [422, 422, /rejected the request/i],
      [429, 429, /rate-limited/i],
      [500, 502, /HTTP 500/i],
    ] as const) {
      const errClient = descopeClient(
        AUTH_HEADERS,
        async () =>
          new Response(JSON.stringify({ errorMessage: `Leaked ${MGMT_KEY}` }), {
            status: httpStatus,
            headers: { "content-type": "application/json" },
          }),
        PROJECT_ID,
      );
      let caught: unknown;
      try {
        await errClient.invoke("descope_list_tenants", {});
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({ status: expectedStatus, details: { code: "descope_request_failed" } });
      expect((caught as Error).message).toMatch(pattern);
      expect((caught as Error).message).not.toContain(MGMT_KEY);
    }

    const search500Client = descopeClient(
      AUTH_HEADERS,
      async () => new Response(JSON.stringify({ errorMessage: `Leaked ${MGMT_KEY}` }), { status: 500 }),
      PROJECT_ID,
    );
    await expect(search500Client.invoke("descope_search_users", { text: "alice" })).rejects.toMatchObject({
      status: 502,
      details: { code: "descope_request_failed" },
    });

    const searchBadJsonClient = descopeClient(
      AUTH_HEADERS,
      async () => new Response("not-json", { status: 200, headers: { "content-type": "application/json" } }),
      PROJECT_ID,
    );
    await expect(searchBadJsonClient.invoke("descope_search_users", { text: "alice" })).rejects.toMatchObject({
      status: 502,
      details: { code: "descope_invalid_response" },
    });

    const searchOversizedClient = descopeClient(
      AUTH_HEADERS,
      async () => new Response("x".repeat(4 * 1024 * 1024 + 128), { status: 200 }),
      PROJECT_ID,
    );
    await expect(searchOversizedClient.invoke("descope_search_users", { text: "alice" })).rejects.toMatchObject({
      status: 502,
      details: { code: "descope_output_limit" },
    });
  });
});
