import { describe, expect, it, vi } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import {
  TURSO_API_URL,
  TURSO_CATALOG_TOOLS,
  TURSO_METHOD,
  TURSO_TOOLS,
  isCurrentTursoCatalogEntry,
  isTursoConnection,
  tursoClient,
  tursoRisk,
} from "./index.js";

const ORG = "dotta-paperclip";
const DB_NAME = "paperclip-sandbox";
const DB_ID = "01a26e2c-f001-7f20-8943-5c381330da25";

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Turso REST connector", () => {
  it("registers in restConnectorFor, checks transport/template/method/url, and validates risk + catalog currency", () => {
    const validConn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "turso", connectionMethodKey: TURSO_METHOD, url: TURSO_API_URL },
    };
    expect(restConnectorFor(validConn)?.sourceTemplateKey).toBe("turso");
    expect(isTursoConnection(validConn)).toBe(true);
    expect(isTursoConnection({ transport: "mcp", config: validConn.config })).toBe(false);
    expect(
      isTursoConnection({
        transport: "rest_api",
        config: { sourceTemplateKey: "turso", connectionMethodKey: TURSO_METHOD, url: "https://evil.example/v1" },
      }),
    ).toBe(false);

    expect(tursoRisk("turso_list_databases")).toBe("read");
    expect(tursoRisk("turso_create_database")).toBe("write");
    expect(tursoRisk("turso_delete_database")).toBe("destructive");
    expect(tursoRisk("turso_unknown")).toBe("destructive");

    const first = TURSO_CATALOG_TOOLS[0]!;
    expect(
      isCurrentTursoCatalogEntry({
        toolName: first.name,
        schemaHash: stableHash(first.inputSchema),
        versionHash: descriptorHash(first, "read"),
        riskLevel: "read",
      }),
    ).toBe(true);
    expect(
      isCurrentTursoCatalogEntry({
        toolName: first.name,
        schemaHash: "stale",
        versionHash: "stale",
        riskLevel: "read",
      }),
    ).toBe(false);
  });

  it("invokes all 8 tools with exact URLs, methods, decoded POST body, and Bearer auth header", async () => {
    const seen: Array<{ url: string; method: string; headers: Record<string, string>; body?: unknown }> = [];
    const request = vi.fn(async (url: string, init: RequestInit) => {
      const headers = (init.headers ?? {}) as Record<string, string>;
      const method = (init.method ?? "GET").toUpperCase();
      seen.push({
        url,
        method,
        headers,
        body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      });

      if (url === "https://api.turso.tech/v1/organizations" && method === "GET") {
        return jsonResponse([{ id: "65d4f182-9db0-4767-b331-6e8b439f7daa", name: "personal", slug: ORG, type: "personal", plan_id: "starter" }]);
      }
      if (url === `https://api.turso.tech/v1/organizations/${ORG}/groups` && method === "GET") {
        return jsonResponse({ groups: [{ uuid: "ec8e471a-bd39-4daa-948e-f83934ae1dc1", name: "default", primary: "aws-us-east-1", locations: ["aws-us-east-1"] }] });
      }
      if (url === `https://api.turso.tech/v1/organizations/${ORG}/databases?group=default` && method === "GET") {
        return jsonResponse({
          databases: [{ Name: DB_NAME, DbId: DB_ID, Hostname: `${DB_NAME}-${ORG}.aws-us-east-1.turso.io`, group: "default", primaryRegion: "aws-us-east-1", regions: ["aws-us-east-1"] }],
        });
      }
      if (url === `https://api.turso.tech/v1/organizations/${ORG}/databases/${DB_NAME}` && method === "GET") {
        return jsonResponse({
          database: { Name: DB_NAME, DbId: DB_ID, Hostname: `${DB_NAME}-${ORG}.aws-us-east-1.turso.io`, group: "default", primaryRegion: "aws-us-east-1", regions: ["aws-us-east-1"], database_type: "libsql" },
        });
      }
      if (url === `https://api.turso.tech/v1/organizations/${ORG}/databases/${DB_NAME}/usage` && method === "GET") {
        return jsonResponse({
          database: { uuid: DB_ID },
          total: { rows_read: 42, rows_written: 7, storage_bytes: 4096, bytes_synced: 1024 },
        });
      }
      if (url === "https://api.turso.tech/v1/locations" && method === "GET") {
        return jsonResponse({ locations: { "aws-us-east-1": "AWS US East (Virginia)" } });
      }
      if (url === `https://api.turso.tech/v1/organizations/${ORG}/databases` && method === "POST") {
        return jsonResponse({
          database: { Name: "staging-db", DbId: "01a26e2c-f001-7f20-8943-000000000002", Hostname: "staging-db.turso.io", group: "default" },
        }, 200);
      }
      if (url === `https://api.turso.tech/v1/organizations/${ORG}/databases/staging-db` && method === "DELETE") {
        return jsonResponse({ database: "staging-db" }, 200);
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });

    const client = tursoClient({ Authorization: "Bearer turso_secret_token_123" }, request);
    await expect(client.probe()).resolves.toEqual({ connected: true, organizationCount: 1 });

    const orgs = await client.invoke("turso_list_organizations", {});
    const groups = await client.invoke("turso_list_groups", { orgSlug: ORG });
    const dbs = await client.invoke("turso_list_databases", { orgSlug: ORG, group: "default" });
    const db = await client.invoke("turso_get_database", { orgSlug: ORG, databaseName: DB_NAME });
    const usage = await client.invoke("turso_get_database_usage", { orgSlug: ORG, databaseName: DB_NAME });
    const locs = await client.invoke("turso_list_locations", {});
    const created = await client.invoke("turso_create_database", {
      orgSlug: ORG,
      name: "staging-db",
      group: "default",
      sizeLimit: "500mb",
      isSchema: false,
    });
    const deleted = await client.invoke("turso_delete_database", { orgSlug: ORG, databaseName: "staging-db" });

    expect(orgs).toMatchObject({ count: 1, organizations: [expect.objectContaining({ slug: ORG, planId: "starter" })] });
    expect(groups).toMatchObject({ count: 1, groups: [expect.objectContaining({ name: "default", primary: "aws-us-east-1" })] });
    expect(dbs).toMatchObject({ count: 1, databases: [expect.objectContaining({ name: DB_NAME, dbId: DB_ID })] });
    expect(db).toMatchObject({ name: DB_NAME, dbId: DB_ID, databaseType: "libsql" });
    expect(usage).toEqual({ databaseUuid: DB_ID, total: { rowsRead: 42, rowsWritten: 7, storageBytes: 4096, bytesSynced: 1024 } });
    expect(locs).toMatchObject({ count: 1, locations: [{ code: "aws-us-east-1", label: "AWS US East (Virginia)" }] });
    expect(created).toMatchObject({ name: "staging-db" });
    expect(deleted).toEqual({ deleted: true, orgSlug: ORG, databaseName: "staging-db" });

    const createPost = seen.find((c) => c.method === "POST" && c.url === `https://api.turso.tech/v1/organizations/${ORG}/databases`);
    expect(createPost?.body).toEqual({ name: "staging-db", group: "default", size_limit: "500mb", is_schema: false });

    for (const call of seen) {
      expect(call.headers.Authorization).toBe("Bearer turso_secret_token_123");
    }
  });

  it("rejects invalid inputs, missing creds, incomplete writes (null/array/empty), HTTP errors, 4 MiB cap, and AbortSignal", async () => {
    expect(() => tursoClient({}, vi.fn(async () => jsonResponse([])))).toThrow(/Turso Platform API token is missing/);

    const client = tursoClient({ Authorization: "Bearer turso_test_token" }, vi.fn(async () => jsonResponse([])));
    const invalidCases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      ["turso_list_organizations", { extra: true }, { extra: 1 }],
      ["turso_list_groups", { orgSlug: "../etc" }, { orgSlug: ORG, extra: true }],
      ["turso_list_databases", { orgSlug: "BAD_SLUG" }, { orgSlug: ORG, extra: true }],
      ["turso_get_database", { orgSlug: ORG, databaseName: ".." }, { orgSlug: ORG, databaseName: DB_NAME, extra: true }],
      ["turso_get_database_usage", { orgSlug: ORG, databaseName: "BAD" }, { orgSlug: ORG, databaseName: DB_NAME, extra: true }],
      ["turso_list_locations", { extra: true }, { extra: 1 }],
      ["turso_create_database", { orgSlug: ORG, name: "db1", group: "default", sizeLimit: "500tb" }, { orgSlug: ORG, name: "db1", group: "default", extra: true }],
      ["turso_delete_database", { orgSlug: ORG, databaseName: "../db" }, { orgSlug: ORG, databaseName: DB_NAME, extra: true }],
    ];
    expect(invalidCases.map(([n]) => n).sort()).toEqual(TURSO_TOOLS.map((t) => t.name).sort());
    for (const [toolName, invalidArgs, unknownKeyArgs] of invalidCases) {
      await expect(client.invoke(toolName, invalidArgs)).rejects.toMatchObject({ status: 422 });
      await expect(client.invoke(toolName, unknownKeyArgs)).rejects.toMatchObject({ status: 422 });
    }
    await expect(client.invoke("turso_unknown", {})).rejects.toMatchObject({ status: 404 });

    for (const badBody of [null, [], { ok: true }]) {
      const incompleteWrite = tursoClient({ Authorization: "Bearer turso_test_token" }, vi.fn(async () => jsonResponse(badBody)));
      await expect(
        incompleteWrite.invoke("turso_create_database", { orgSlug: ORG, name: "staging-db", group: "default" }),
      ).rejects.toMatchObject({ status: 502, details: { code: "turso_outcome_unknown" } });
    }

    const unauthClient = tursoClient({ Authorization: "Bearer bad" }, vi.fn(async () => new Response("Unauthorized", { status: 401 })));
    await expect(unauthClient.probe()).rejects.toMatchObject({ status: 401 });

    const rateLimitedClient = tursoClient({ Authorization: "Bearer tok" }, vi.fn(async () => new Response("Too Many Requests", { status: 429 })));
    await expect(rateLimitedClient.probe()).rejects.toMatchObject({ status: 429 });

    const hugeClient = tursoClient(
      { Authorization: "Bearer tok" },
      vi.fn(async () => new Response("x".repeat(4 * 1024 * 1024 + 64), { status: 200, headers: { "Content-Type": "application/json" } })),
    );
    await expect(hugeClient.invoke("turso_list_organizations", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "turso_output_limit" },
    });

    const abortController = new AbortController();
    abortController.abort();
    const abortedClient = tursoClient({ Authorization: "Bearer tok" }, vi.fn(async () => jsonResponse([])), abortController.signal);
    await expect(abortedClient.probe()).rejects.toMatchObject({ status: 504 });
  });
});
