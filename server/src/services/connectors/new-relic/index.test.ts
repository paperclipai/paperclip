import { describe, expect, it } from "vitest";
import {
  NEW_RELIC_API_URL,
  NEW_RELIC_METHOD,
  NEW_RELIC_TOOLS,
  isCurrentNewRelicCatalogEntry,
  isNewRelicConnection,
  newRelicClient,
  newRelicRisk,
} from "./index.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";

const VALID_TOKEN = "test-new-relic-user-key-0001";
const AUTH_HEADERS = { Authorization: `Bearer ${VALID_TOKEN}` };
const ACCOUNT_ID = 1234567;
const GUID = "MTIzNDU2N3xWSVp8REFTSEJPQVJEfGRhOjEwMDAwMDAx";

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("new-relic NerdGraph REST connector", () => {
  it("matches only new-relic rest_api connections on the canonical NerdGraph URL", () => {
    const conn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "new-relic", connectionMethodKey: NEW_RELIC_METHOD, url: NEW_RELIC_API_URL },
    };
    expect(isNewRelicConnection(conn)).toBe(true);
    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("new-relic");
    expect(isNewRelicConnection({
      transport: "rest_api",
      config: { sourceTemplateKey: "new-relic", connectionMethodKey: NEW_RELIC_METHOD, url: "https://evil.example/graphql" },
    })).toBe(false);
  });

  it("validates current catalog entry hashes and risk levels for all 8 tools", () => {
    expect(NEW_RELIC_TOOLS).toHaveLength(8);
    for (const tool of NEW_RELIC_TOOLS) {
      expect(isCurrentNewRelicCatalogEntry({
        toolName: tool.name,
        versionHash: descriptorHash(tool, newRelicRisk(tool.name)),
        schemaHash: stableHash(tool.inputSchema),
        riskLevel: newRelicRisk(tool.name),
      })).toBe(true);
    }
    expect(newRelicRisk("new_relic_list_accounts")).toBe("read");
    expect(newRelicRisk("new_relic_create_dashboard")).toBe("write");
    expect(newRelicRisk("new_relic_unknown")).toBe("destructive");
  });

  it("executes probe and all 8 New Relic tools with API-Key header, stripped Authorization, exact variables, and redaction", async () => {
    const calls: Array<{ url: string; method: string; apiKey?: string; auth?: string; body?: { query: string; variables: Record<string, unknown> } }> = [];
    const client = newRelicClient(AUTH_HEADERS, async (url, init) => {
      const headers = init.headers as Record<string, string>;
      const method = init.method ?? "GET";
      const body = typeof init.body === "string" ? JSON.parse(init.body) as { query: string; variables: Record<string, unknown> } : undefined;
      calls.push({ url, method, apiKey: headers["API-Key"], auth: headers.Authorization, body });

      const q = body?.query ?? "";
      if (q.includes("accounts { id name }")) {
        return jsonResponse({ data: { actor: { user: { id: 1, name: `Dotta ${VALID_TOKEN}`, email: "dotta@paperclip.ing" }, accounts: [{ id: ACCOUNT_ID, name: "Account 8845584" }] } } });
      }
      if (q.includes("entitySearch")) {
        return jsonResponse({ data: { actor: { entitySearch: { count: 1, results: { nextCursor: null, entities: [{ guid: GUID, name: "Paperclip Sandbox", entityType: "DASHBOARD_ENTITY", accountId: ACCOUNT_ID }] } } } } });
      }
      if (q.includes("entity(guid:")) {
        return jsonResponse({ data: { actor: { entity: { guid: GUID, name: "Paperclip Sandbox", tags: [{ key: "env", values: ["qa"] }] } } } });
      }
      if (q.includes("nrql(")) {
        return jsonResponse({ data: { actor: { account: { nrql: { results: [{ count: 42 }] } } } } });
      }
      if (q.includes("policiesSearch")) {
        return jsonResponse({ data: { actor: { account: { alerts: { policiesSearch: { nextCursor: null, policies: [{ id: "101", name: "Prod Alerts", incidentPreference: "PER_POLICY" }] } } } } } });
      }
      if (q.includes("alertsPolicyCreate")) {
        return jsonResponse({ data: { alertsPolicyCreate: { id: "102", name: "QA Policy", incidentPreference: "PER_CONDITION" } } });
      }
      if (q.includes("taggingAddTagsToEntity")) {
        return jsonResponse({ data: { taggingAddTagsToEntity: { errors: [] } } });
      }
      if (q.includes("dashboardCreate")) {
        return jsonResponse({ data: { dashboardCreate: { entityResult: { guid: GUID, name: "QA Dashboard" }, errors: [] } } });
      }
      return jsonResponse({}, 404);
    });

    const probe = await client.probe() as { user: Record<string, unknown>; accounts: unknown[] };
    expect(probe.accounts).toHaveLength(1);
    expect(String(probe.user.name)).not.toContain(VALID_TOKEN);
    expect(calls[0]?.apiKey).toBe(VALID_TOKEN);
    expect(calls[0]?.auth).toBeUndefined();
    expect(calls[0]?.method).toBe("POST");

    expect((await client.invoke("new_relic_list_accounts", {}) as { accounts: unknown[] }).accounts).toHaveLength(1);
    expect((await client.invoke("new_relic_search_entities", { query: "type = 'DASHBOARD'" }) as { entities: unknown[] }).entities).toHaveLength(1);
    expect((await client.invoke("new_relic_get_entity", { guid: GUID }) as { entity: { guid: string } }).entity.guid).toBe(GUID);
    expect((await client.invoke("new_relic_run_nrql", { accountId: ACCOUNT_ID, nrql: "SELECT count(*) FROM NrAuditEvent SINCE 1 day ago" }) as { results: Array<{ count: number }> }).results[0]?.count).toBe(42);
    expect((await client.invoke("new_relic_list_alert_policies", { accountId: ACCOUNT_ID }) as { policies: unknown[] }).policies).toHaveLength(1);
    expect((await client.invoke("new_relic_create_alert_policy", { accountId: ACCOUNT_ID, name: "QA Policy", incidentPreference: "PER_CONDITION" }) as { id: string }).id).toBe("102");
    expect((await client.invoke("new_relic_add_entity_tags", { guid: GUID, tags: [{ key: "team", values: ["platform"] }] }) as { errors: unknown[] }).errors).toEqual([]);
    expect((await client.invoke("new_relic_create_dashboard", { accountId: ACCOUNT_ID, name: "QA Dashboard", description: "Test", permissions: "PRIVATE" }) as { entityResult: { guid: string } }).entityResult.guid).toBe(GUID);

    expect(calls.every(c => c.method === "POST" && c.url === NEW_RELIC_API_URL && c.apiKey === VALID_TOKEN && c.auth === undefined)).toBe(true);
    expect(calls[6]?.body?.variables).toEqual({ accountId: ACCOUNT_ID, policy: { name: "QA Policy", incidentPreference: "PER_CONDITION" } });
    expect(calls[7]?.body?.variables).toEqual({ guid: GUID, tags: [{ key: "team", values: ["platform"] }] });
    expect(calls[8]?.body?.variables).toEqual({
      accountId: ACCOUNT_ID,
      dashboard: { name: "QA Dashboard", description: "Test", permissions: "PRIVATE", pages: [{ name: "Overview", widgets: [] }] },
    });
  });

  it("rejects missing token, invalid arguments, GraphQL errors, HTTP errors, and >4 MiB responses", async () => {
    expect(() => newRelicClient({}, async () => jsonResponse({}))).toThrow(/Reconnect New Relic/);
    const client = newRelicClient(AUTH_HEADERS, async () => jsonResponse({}));
    await expect(client.invoke("new_relic_unknown", {})).rejects.toThrow(/not found/);
    await expect(client.invoke("new_relic_get_entity", { guid: "bad" })).rejects.toThrow(/Invalid New Relic/);
    await expect(client.invoke("new_relic_list_accounts", { extra: true })).rejects.toThrow(/Invalid New Relic/);

    const gqlErr = newRelicClient(AUTH_HEADERS, async () => jsonResponse({ errors: [{ message: "Bad query" }] }));
    await expect(gqlErr.invoke("new_relic_list_accounts", {})).rejects.toThrow(/NerdGraph rejected/);

    const err401 = newRelicClient(AUTH_HEADERS, async () => jsonResponse({ error: "unauthorized" }, 401));
    await expect(err401.probe()).rejects.toThrow(/New Relic denied access/);

    const huge = newRelicClient(AUTH_HEADERS, async () => new Response("x".repeat(4 * 1024 * 1024 + 64), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
    await expect(huge.invoke("new_relic_list_accounts", {})).rejects.toThrow(/exceeded 4 MiB/);

    const tagMutationErr = newRelicClient(AUTH_HEADERS, async () => jsonResponse({
      data: { taggingAddTagsToEntity: { errors: [{ message: "Invalid tag key", type: "INVALID_DOMAIN" }] } },
    }));
    await expect(tagMutationErr.invoke("new_relic_add_entity_tags", {
      guid: GUID,
      tags: [{ key: "team", values: ["platform"] }],
    })).rejects.toThrow(/rejected adding entity tags/);

    const dashMutationErr = newRelicClient(AUTH_HEADERS, async () => jsonResponse({
      data: { dashboardCreate: { entityResult: null, errors: [{ description: "Invalid dashboard", type: "INVALID_INPUT" }] } },
    }));
    await expect(dashMutationErr.invoke("new_relic_create_dashboard", {
      accountId: ACCOUNT_ID,
      name: "Broken Dashboard",
    })).rejects.toThrow(/rejected creating the dashboard/);
  });

  it("handles stalled requests (timeout/abort) and interrupted responses for both read and write paths", async () => {
    const stalledRequest = (_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => {
        reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" }));
      }, { once: true });
    });

    const stalledRead = newRelicClient(AUTH_HEADERS, stalledRequest, new AbortController().signal, Date.now() + 25);
    await expect(stalledRead.invoke("new_relic_list_accounts", {})).rejects.toThrow(/timed out/i);

    const stalledWrite = newRelicClient(AUTH_HEADERS, stalledRequest, new AbortController().signal, Date.now() + 25);
    await expect(stalledWrite.invoke("new_relic_create_alert_policy", {
      accountId: ACCOUNT_ID,
      name: "Timeout Policy",
    })).rejects.toThrow(/timed out|Inspect its state/i);

    const interrupted = newRelicClient(AUTH_HEADERS, async () => {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("{\"data\":"));
          controller.error(new Error("connection reset by peer"));
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    await expect(interrupted.invoke("new_relic_list_accounts", {})).rejects.toThrow(/interrupted/i);
    await expect(interrupted.invoke("new_relic_create_alert_policy", {
      accountId: ACCOUNT_ID,
      name: "Interrupted Policy",
    })).rejects.toThrow(/interrupted/i);
  });
});
