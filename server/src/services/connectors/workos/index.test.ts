import { describe, expect, it, vi } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import {
  isCurrentWorkosCatalogEntry,
  isWorkosConnection,
  WORKOS_TOOLS,
  workosClient,
  workosRisk,
} from "./index.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("WorkOS REST connector", () => {
  const token = "sk_test_secret_workos_key_999";

  it("registers in restConnectorFor and validates risk + catalog currency", () => {
    const conn = { transport: "rest_api", config: { sourceTemplateKey: "workos", connectionMethodKey: "rest-api-key" } };
    expect(isWorkosConnection(conn)).toBe(true);
    expect(isWorkosConnection({ transport: "rest_api", config: { sourceTemplateKey: "workos", methodKey: "rest-api-key" } })).toBe(true);
    expect(isWorkosConnection({ transport: "rest_api", config: { sourceTemplateKey: "workos", connectionMethodKey: "oauth-mcp" } })).toBe(false);
    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("workos");
    expect(WORKOS_TOOLS).toHaveLength(9);

    for (const tool of WORKOS_TOOLS) {
      const risk = workosRisk(tool.name);
      expect(["read", "write"]).toContain(risk);
      expect(
        isCurrentWorkosCatalogEntry({
          toolName: tool.name,
          riskLevel: risk,
          versionHash: descriptorHash(tool, risk),
          schemaHash: stableHash(tool.inputSchema),
        }),
      ).toBe(true);
    }
  });

  it("invokes all 9 tools with exact URLs, HTTP methods, decoded JSON request bodies, and summaries", async () => {
    const seen: Array<{ url: string; method: string; body: unknown; auth: string | null }> = [];
    const request = vi.fn(async (url: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
      seen.push({ url, method: init.method ?? "GET", body, auth: headers.get("Authorization") });

      if (url.startsWith("https://api.workos.com/organizations?") && init.method === "GET") {
        return jsonResponse({
          data: [{ id: "org_1", name: "Paperclip Test Org", domains: [{ id: "dom_1", domain: "paperclip.ing", state: "verified" }] }],
          list_metadata: { before: null, after: "org_1" },
        });
      }
      if (url === "https://api.workos.com/organizations/org_1" && init.method === "GET") {
        return jsonResponse({ id: "org_1", name: "Paperclip Test Org", external_id: "ext_1", domains: [] });
      }
      if (url === "https://api.workos.com/organizations" && init.method === "POST") {
        return jsonResponse({ id: "org_2", name: "Acme", external_id: "acme_1", domains: [{ id: "d2", domain: "acme.com", state: "pending" }] });
      }
      if (url === "https://api.workos.com/organizations/org_1" && init.method === "PUT") {
        return jsonResponse({ id: "org_1", name: "Renamed Org", domains: [] });
      }
      if (url.startsWith("https://api.workos.com/user_management/users?")) {
        return jsonResponse({
          data: [{ id: "user_1", email: "dotta@paperclip.ing", first_name: "Dotta", last_name: "B", email_verified: true }],
          list_metadata: { before: null, after: null },
        });
      }
      if (url === "https://api.workos.com/user_management/users/user_1") {
        return jsonResponse({ id: "user_1", email: "dotta@paperclip.ing", first_name: "Dotta", last_name: "B", email_verified: true });
      }
      if (url.startsWith("https://api.workos.com/connections?")) {
        return jsonResponse({
          data: [{ id: "conn_1", name: "Okta SSO", organization_id: "org_1", connection_type: "OktaSAML", state: "active" }],
          list_metadata: { before: null, after: null },
        });
      }
      if (url.startsWith("https://api.workos.com/directories?")) {
        return jsonResponse({
          data: [{ id: "dir_1", name: "Okta SCIM", organization_id: "org_1", domain: "paperclip.ing", type: "okta scim v2.0", state: "linked" }],
          list_metadata: { before: null, after: null },
        });
      }
      if (url === "https://api.workos.com/user_management/invitations" && init.method === "POST") {
        return jsonResponse({ id: "inv_1", email: "new@paperclip.ing", state: "pending", organization_id: "org_1" });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const client = workosClient({ Authorization: `Bearer ${token}` }, request);
    await expect(client.probe()).resolves.toEqual({ organizationCountSampled: 1 });

    const orgs = await client.invoke("workos_list_organizations", { domains: ["paperclip.ing"], limit: 10 });
    const org = await client.invoke("workos_get_organization", { organizationId: "org_1" });
    const users = await client.invoke("workos_list_users", { organizationId: "org_1", limit: 10 });
    const user = await client.invoke("workos_get_user", { userId: "user_1" });
    const connections = await client.invoke("workos_list_connections", { organizationId: "org_1", limit: 10 });
    const directories = await client.invoke("workos_list_directories", { organizationId: "org_1", limit: 10 });
    const createdOrg = await client.invoke("workos_create_organization", {
      name: "Acme",
      domainData: [{ domain: "acme.com", state: "pending" }],
      externalId: "acme_1",
    });
    const updatedOrg = await client.invoke("workos_update_organization", { organizationId: "org_1", name: "Renamed Org" });
    const invitation = await client.invoke("workos_send_invitation", {
      email: "new@paperclip.ing",
      organizationId: "org_1",
      roleSlug: "member",
      expiresInDays: 7,
    });

    expect(orgs).toMatchObject({ organizations: [expect.objectContaining({ id: "org_1", name: "Paperclip Test Org" })], listMetadata: { after: "org_1" } });
    expect(org).toMatchObject({ id: "org_1", name: "Paperclip Test Org", externalId: "ext_1" });
    expect(users).toMatchObject({ users: [expect.objectContaining({ id: "user_1", email: "dotta@paperclip.ing", emailVerified: true })] });
    expect(user).toMatchObject({ id: "user_1", email: "dotta@paperclip.ing", firstName: "Dotta" });
    expect(connections).toMatchObject({ connections: [expect.objectContaining({ id: "conn_1", connectionType: "OktaSAML", state: "active" })] });
    expect(directories).toMatchObject({ directories: [expect.objectContaining({ id: "dir_1", domain: "paperclip.ing", state: "linked" })] });
    expect(createdOrg).toMatchObject({ id: "org_2", name: "Acme", externalId: "acme_1" });
    expect(updatedOrg).toMatchObject({ id: "org_1", name: "Renamed Org" });
    expect(invitation).toMatchObject({ id: "inv_1", email: "new@paperclip.ing", state: "pending" });

    for (const call of seen) {
      expect(call.auth).toBe(`Bearer ${token}`);
    }

    expect(seen.map(({ url, method, body }) => ({ url, method, body }))).toEqual([
      { url: "https://api.workos.com/organizations?limit=1", method: "GET", body: undefined },
      { url: "https://api.workos.com/organizations?limit=10&domains=paperclip.ing", method: "GET", body: undefined },
      { url: "https://api.workos.com/organizations/org_1", method: "GET", body: undefined },
      { url: "https://api.workos.com/user_management/users?organization_id=org_1&limit=10", method: "GET", body: undefined },
      { url: "https://api.workos.com/user_management/users/user_1", method: "GET", body: undefined },
      { url: "https://api.workos.com/connections?organization_id=org_1&limit=10", method: "GET", body: undefined },
      { url: "https://api.workos.com/directories?organization_id=org_1&limit=10", method: "GET", body: undefined },
      {
        url: "https://api.workos.com/organizations",
        method: "POST",
        body: { name: "Acme", domain_data: [{ domain: "acme.com", state: "pending" }], external_id: "acme_1" },
      },
      { url: "https://api.workos.com/organizations/org_1", method: "PUT", body: { name: "Renamed Org" } },
      {
        url: "https://api.workos.com/user_management/invitations",
        method: "POST",
        body: { email: "new@paperclip.ing", organization_id: "org_1", role_slug: "member", expires_in_days: 7 },
      },
    ]);
  });

  it("handles cursor pagination across pages and rejects invalid inputs, non-array payloads, HTTP errors, and 4 MiB responses", async () => {
    const pagedClient = workosClient(
      { Authorization: `Bearer ${token}` },
      vi.fn(async (url: string) => {
        if (url.includes("after=org_1")) {
          return jsonResponse({ data: [{ id: "org_2", name: "Org 2" }], list_metadata: { before: "org_2", after: null } });
        }
        return jsonResponse({ data: [{ id: "org_1", name: "Org 1" }], list_metadata: { before: null, after: "org_1" } });
      }),
    );
    const p1 = await pagedClient.invoke("workos_list_organizations", { limit: 1 });
    const p2 = await pagedClient.invoke("workos_list_organizations", { limit: 1, after: "org_1" });
    expect(p1).toMatchObject({ organizations: [expect.objectContaining({ id: "org_1" })], listMetadata: { after: "org_1" } });
    expect(p2).toMatchObject({ organizations: [expect.objectContaining({ id: "org_2" })], listMetadata: { after: null } });

    const invalidCases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      ["workos_list_organizations", { limit: 0 }, { limit: 1, extra: true }],
      ["workos_get_organization", { organizationId: "../bad" }, { organizationId: "org_1", extra: true }],
      ["workos_list_users", { email: "not-an-email" }, { limit: 1, extra: true }],
      ["workos_get_user", { userId: "../bad" }, { userId: "user_1", extra: true }],
      ["workos_list_connections", { limit: 101 }, { limit: 1, extra: true }],
      ["workos_list_directories", { order: "invalid" }, { limit: 1, extra: true }],
      ["workos_create_organization", { name: "" }, { name: "Acme", extra: true }],
      ["workos_update_organization", { organizationId: "org_1" }, { organizationId: "org_1", name: "Acme", extra: true }],
      ["workos_send_invitation", { email: "bad-email" }, { email: "ok@example.com", extra: true }],
    ];
    expect(invalidCases.map(([name]) => name).sort()).toEqual(WORKOS_TOOLS.map((t) => t.name).sort());
    for (const [toolName, invalidArgs, unknownKeyArgs] of invalidCases) {
      await expect(pagedClient.invoke(toolName, invalidArgs)).rejects.toMatchObject({ status: 422 });
      await expect(pagedClient.invoke(toolName, unknownKeyArgs)).rejects.toMatchObject({ status: 422 });
    }
    await expect(pagedClient.invoke("workos_unknown", {})).rejects.toMatchObject({ status: 404 });

    const abortController = new AbortController();
    abortController.abort();
    const abortedClient = workosClient(
      { Authorization: `Bearer ${token}` },
      vi.fn(async () => jsonResponse({ data: [] })),
      abortController.signal,
    );
    await expect(abortedClient.invoke("workos_list_organizations", {})).rejects.toMatchObject({
      status: 504,
      details: { code: "workos_deadline_exceeded" },
    });

    const badListClient = workosClient({ Authorization: `Bearer ${token}` }, vi.fn(async () => jsonResponse({ data: "oops" })));
    await expect(badListClient.invoke("workos_list_organizations", {})).rejects.toMatchObject({ status: 502 });

    const deniedClient = workosClient({ Authorization: `Bearer ${token}` }, vi.fn(async () => new Response("denied", { status: 401 })));
    await expect(deniedClient.probe()).rejects.toMatchObject({ status: 401 });

    const hugeClient = workosClient(
      { Authorization: `Bearer ${token}` },
      vi.fn(async () => new Response("x".repeat(4 * 1024 * 1024 + 64), { status: 200, headers: { "Content-Type": "application/json" } })),
    );
    await expect(hugeClient.invoke("workos_list_organizations", {})).rejects.toThrow(/4 MiB/);

    const leakClient = workosClient(
      { Authorization: `Bearer ${token}` },
      vi.fn(async () => jsonResponse({ id: "org_1", name: `leak-${token}` })),
    );
    const leaked = JSON.stringify(await leakClient.invoke("workos_get_organization", { organizationId: "org_1" }));
    expect(leaked).not.toContain(token);
    expect(leaked).toContain("[REDACTED]");
  });
});
