import { describe, expect, it } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import {
  NHOST_DEFAULT_URL,
  NHOST_METHOD,
  NHOST_TOOLS,
  isCurrentNhostCatalogEntry,
  isNhostConnection,
  nhostClient,
  nhostRisk,
} from "./index.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

const ADMIN_SECRET = "nhost_admin_secret+abc/999";
const HEADERS = { Authorization: `Bearer ${ADMIN_SECRET}` };
const SUBDOMAIN = "demo1234";
const REGION = "eu-central-1";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Nhost Track B REST/GraphQL connector", () => {
  it("matches restConnectorFor and exposes 6 tools (4R/2W) with accurate annotations and hashes", () => {
    const conn = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "nhost",
        connectionMethodKey: NHOST_METHOD,
        url: NHOST_DEFAULT_URL,
        methodConfig: { subdomain: SUBDOMAIN, region: REGION },
      },
    };
    expect(isNhostConnection(conn)).toBe(true);
    expect(isNhostConnection({
      transport: "rest_api",
      config: { sourceTemplateKey: "nhost", connectionMethodKey: NHOST_METHOD, url: `${NHOST_DEFAULT_URL}/` },
    })).toBe(true);
    expect(isNhostConnection({
      transport: "rest_api",
      config: { sourceTemplateKey: "nhost", connectionMethodKey: NHOST_METHOD, url: "https://evil.example.com" },
    })).toBe(false);

    const registered = restConnectorFor(conn);
    expect(registered?.sourceTemplateKey).toBe("nhost");
    expect(NHOST_TOOLS.map((t) => t.name)).toEqual([
      "nhost_get_version",
      "nhost_introspect_schema",
      "nhost_list_tables",
      "nhost_query_graphql",
      "nhost_mutate_graphql",
      "nhost_reload_metadata",
    ]);

    for (const tool of NHOST_TOOLS) {
      const risk = nhostRisk(tool.name);
      expect(tool.annotations).toEqual({
        readOnlyHint: risk === "read",
        destructiveHint: false,
      });
      expect(
        isCurrentNhostCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, risk),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(true);
      expect(
        isCurrentNhostCatalogEntry({
          toolName: tool.name,
          versionHash: "stale-hash",
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(false);
    }
  });

  it("executes probe and all 6 tools with stripped Authorization, x-hasura-admin-secret, secret redaction, and safe metadata", async () => {
    const calls: Array<{ method: string; url: string; auth: string | null; secretHeader: string | null; body: string | null }> = [];
    const client = nhostClient(HEADERS, async (url, init) => {
      const h = new Headers(init.headers);
      calls.push({
        method: init.method ?? "GET",
        url,
        auth: h.get("authorization"),
        secretHeader: h.get("x-hasura-admin-secret"),
        body: typeof init.body === "string" ? init.body : null,
      });
      if (url.endsWith("/v1/version")) {
        return jsonResponse({ server_type: "ce", version: "v2.48.10-ce" });
      }
      if (url.endsWith("/v1/metadata")) {
        const parsed = JSON.parse(String(init.body));
        if (parsed.type === "export_metadata") {
          return jsonResponse({
            version: 3,
            sources: [
              {
                name: "default",
                kind: "postgres",
                configuration: { connection_info: { database_url: `postgres://secret:${ADMIN_SECRET}@db` } },
                tables: [
                  { table: { schema: "public", name: "todos" }, select_permissions: [{ role: "user" }] },
                  { table: { schema: "auth", name: "users" }, select_permissions: [{ role: "admin" }] },
                ],
              },
            ],
          });
        }
        if (parsed.type === "reload_metadata") {
          return jsonResponse({ message: "success", is_consistent: true, inconsistent_objects: [] });
        }
      }
      if (url.endsWith("/v1")) {
        const parsed = JSON.parse(String(init.body));
        if (String(parsed.query).includes("__schema")) {
          return jsonResponse({
            data: {
              __schema: {
                queryType: { name: "query_root" },
                mutationType: { name: "mutation_root" },
                subscriptionType: null,
                types: [
                  { name: "__Schema", kind: "OBJECT", description: "internal" },
                  { name: "todos", kind: "OBJECT", description: `Table with ${ADMIN_SECRET}` },
                  { name: "users", kind: "OBJECT", description: "Users" },
                ],
              },
            },
          });
        }
        return jsonResponse({
          data: { todos: [{ id: 1, title: `Leak ${ADMIN_SECRET} and ${encodeURIComponent(ADMIN_SECRET)}` }] },
        });
      }
      return jsonResponse({}, 404);
    }, SUBDOMAIN, REGION);

    expect(await client.probe()).toEqual({
      ok: true,
      subdomain: SUBDOMAIN,
      region: REGION,
      hasuraVersion: "v2.48.10-ce",
      queryRoot: "query_root",
    });

    expect(await client.invoke("nhost_get_version", {})).toEqual({
      version: "v2.48.10-ce",
      serverType: "ce",
    });

    const schema = await client.invoke("nhost_introspect_schema", { offset: 0, limit: 1 }) as {
      totalCount: number;
      hasMore: boolean;
      nextOffset: number | null;
      types: Array<{ name: string; description: string | null }>;
    };
    expect(schema.totalCount).toBe(2);
    expect(schema.hasMore).toBe(true);
    expect(schema.nextOffset).toBe(1);
    expect(schema.types[0]?.name).toBe("todos");
    expect(schema.types[0]?.description).not.toContain(ADMIN_SECRET);

    const tables = await client.invoke("nhost_list_tables", { schema: "public" }) as {
      totalCount: number;
      tables: Array<{ name: string; selectRoles: string[] }>;
    };
    expect(tables.totalCount).toBe(1);
    expect(tables.tables[0]?.name).toBe("todos");
    expect(tables.tables[0]?.selectRoles).toEqual(["user"]);
    expect(JSON.stringify(tables)).not.toContain("database_url");
    expect(JSON.stringify(tables)).not.toContain(ADMIN_SECRET);

    const queryRes = await client.invoke("nhost_query_graphql", {
      query: "{ todos { id title } }",
    }) as { data: { todos: Array<{ title: string }> } };
    expect(queryRes.data.todos[0]?.title).not.toContain(ADMIN_SECRET);
    expect(queryRes.data.todos[0]?.title).not.toContain(encodeURIComponent(ADMIN_SECRET));

    // Valid query named "mutation" must be allowed on read-only query tool
    const namedQueryRes = await client.invoke("nhost_query_graphql", {
      query: "query mutation { __typename }",
    }) as { data: unknown };
    expect(namedQueryRes.data).toBeTruthy();

    const mutRes = await client.invoke("nhost_mutate_graphql", {
      mutation: "mutation InsertTodo { insert_todos_one(object: { title: \"hi\" }) { id } }",
    }) as { data: unknown };
    expect(mutRes.data).toBeTruthy();

    const reloadRes = await client.invoke("nhost_reload_metadata", { reloadSources: true }) as {
      message: string;
      isConsistent: boolean;
    };
    expect(reloadRes.message).toBe("success");
    expect(reloadRes.isConsistent).toBe(true);

    for (const c of calls) {
      expect(c.auth).toBeNull();
      expect(c.secretHeader).toBe(ADMIN_SECRET);
    }
    expect(calls.some((c) => c.method === "POST" && c.url === `https://${SUBDOMAIN}.graphql.${REGION}.nhost.run/v1`)).toBe(true);
    expect(calls.some((c) => c.method === "POST" && c.url === `https://${SUBDOMAIN}.hasura.${REGION}.nhost.run/v1/metadata`)).toBe(true);
  });

  it("blocks mutations on read tool, rejects invalid config/inputs with 0 calls, and enforces write outcome_unknown vs pre-abort", async () => {
    expect(() => nhostClient(HEADERS, async () => jsonResponse({}), "../bad", REGION)).toThrow();
    expect(() => nhostClient(HEADERS, async () => jsonResponse({}), SUBDOMAIN, "bad region")).toThrow();

    let calls = 0;
    const guardClient = nhostClient(HEADERS, async () => {
      calls += 1;
      return jsonResponse({});
    }, SUBDOMAIN, REGION);

    // Block GraphQL mutation and subscription on read-only tool (including CR line-ending comment bypass)
    await expect(guardClient.invoke("nhost_query_graphql", {
      query: "mutation DeleteAll { delete_todos(where: {}) { affected_rows } }",
    })).rejects.toMatchObject({ status: 422, details: { code: "nhost_mutation_not_allowed" } });

    await expect(guardClient.invoke("nhost_query_graphql", {
      query: "# comment\rmutation DeleteAll { delete_todos(where: {}) { affected_rows } }",
    })).rejects.toMatchObject({ status: 422, details: { code: "nhost_mutation_not_allowed" } });

    await expect(guardClient.invoke("nhost_query_graphql", {
      query: "subscription Watch { todos { id } }",
    })).rejects.toMatchObject({ status: 422, details: { code: "nhost_mutation_not_allowed" } });

    // Oversized variables on read-only POST rejected with 413 nhost_input_limit and 0 upstream calls
    await expect(guardClient.invoke("nhost_query_graphql", {
      query: "query Big($blob: String) { __typename }",
      variables: { blob: "x".repeat(4 * 1024 * 1024 + 128) },
    })).rejects.toMatchObject({ status: 413, details: { code: "nhost_input_limit" } });

    // Require mutation keyword on write tool
    await expect(guardClient.invoke("nhost_mutate_graphql", {
      mutation: "query NotAMutation { todos { id } }",
    })).rejects.toMatchObject({ status: 422, details: { code: "nhost_invalid_arguments" } });

    expect(calls).toBe(0);

    // Unexpected {} response -> 502 nhost_invalid_response on reads, 502 nhost_outcome_unknown on writes
    await expect(guardClient.invoke("nhost_get_version", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "nhost_invalid_response" },
    });
    await expect(guardClient.invoke("nhost_reload_metadata", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "nhost_outcome_unknown" },
    });

    // Pre-aborted write -> 504 nhost_deadline_exceeded with 0 calls
    let abortedCalls = 0;
    const preAborted = new AbortController();
    preAborted.abort();
    const preAbortClient = nhostClient(HEADERS, async () => {
      abortedCalls += 1;
      return jsonResponse({ message: "success", is_consistent: true });
    }, SUBDOMAIN, REGION, preAborted.signal);
    await expect(preAbortClient.invoke("nhost_reload_metadata", {})).rejects.toMatchObject({
      status: 504,
      details: { code: "nhost_deadline_exceeded" },
    });
    expect(abortedCalls).toBe(0);

    // 4 MiB cap
    const hugeClient = nhostClient(HEADERS, async () =>
      new Response("x".repeat(4 * 1024 * 1024 + 128), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
      SUBDOMAIN,
      REGION,
    );
    await expect(hugeClient.invoke("nhost_get_version", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "nhost_response_too_large" },
    });
  });
});
