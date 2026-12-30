import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  HIGHTOUCH_API_URL,
  HIGHTOUCH_METHOD,
  HIGHTOUCH_TOOLS,
  hightouchClient,
  hightouchRisk,
  isCurrentHightouchCatalogEntry,
  isHightouchConnection,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Hightouch REST connector", () => {
  it("registers in REST_CONNECTORS via partner registry and matches rest-api-key connections", () => {
    const conn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "hightouch", connectionMethodKey: HIGHTOUCH_METHOD, url: HIGHTOUCH_API_URL },
    };
    const trailingSlashConn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "hightouch", connectionMethodKey: HIGHTOUCH_METHOD, url: `${HIGHTOUCH_API_URL}/` },
    };
    expect(isHightouchConnection(conn)).toBe(true);
    expect(isHightouchConnection(trailingSlashConn)).toBe(true);
    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("hightouch");
    expect(restConnectorFor({ transport: "mcp_remote", config: { sourceTemplateKey: "hightouch" } })).toBeUndefined();
    expect(
      isHightouchConnection({
        transport: "rest_api",
        config: { sourceTemplateKey: "hightouch", connectionMethodKey: "oauth", url: HIGHTOUCH_API_URL },
      }),
    ).toBe(false);

    expect(HIGHTOUCH_TOOLS).toHaveLength(7);
    expect(HIGHTOUCH_TOOLS.filter((t) => hightouchRisk(t.name) === "read")).toHaveLength(6);
    expect(HIGHTOUCH_TOOLS.filter((t) => hightouchRisk(t.name) === "write").map((t) => t.name)).toEqual([
      "hightouch_trigger_sync",
    ]);

    for (const tool of HIGHTOUCH_TOOLS) {
      const risk = hightouchRisk(tool.name);
      expect(
        isCurrentHightouchCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, risk),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(true);
      expect(
        isCurrentHightouchCatalogEntry({
          toolName: tool.name,
          versionHash: "stale",
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(false);
    }
    expect(hightouchRisk("hightouch_unknown")).toBe("destructive");
  });

  it("dispatches probe and all 7 tools with exact URLs, query params, methods, bodies, and Bearer header", async () => {
    const calls: Array<{
      url: string;
      method: string;
      authorization: string | null;
      body: unknown;
    }> = [];

    const request = async (url: string, init: RequestInit): Promise<Response> => {
      const headers = new Headers(init.headers);
      calls.push({
        url,
        method: init.method ?? "GET",
        authorization: headers.get("authorization"),
        body: typeof init.body === "string" ? JSON.parse(init.body) : null,
      });
      if (url.endsWith("/syncs/sync_123/trigger") && init.method === "POST") {
        return jsonResponse({ id: "run_999" }, 200);
      }
      if (url.includes("/syncs/sync_123/runs")) {
        return jsonResponse({ data: [{ id: "run_1", status: "success" }], hasMore: false });
      }
      if (url.endsWith("/syncs/sync_123")) {
        return jsonResponse({ id: "sync_123", status: "success", modelId: "model_1" });
      }
      if (url.includes("/syncs")) {
        return jsonResponse({ data: [{ id: "sync_123", status: "success" }], hasMore: true });
      }
      if (url.includes("/models")) {
        return jsonResponse({ data: [{ id: "model_1", name: "Active Users" }], hasMore: false });
      }
      if (url.includes("/destinations")) {
        return jsonResponse({ data: [{ id: "dest_1", name: "HubSpot" }], hasMore: false });
      }
      if (url.includes("/sources")) {
        return jsonResponse({ data: [{ id: "src_1", name: "Snowflake" }], hasMore: false });
      }
      return jsonResponse({ message: "unexpected" }, 404);
    };

    const client = hightouchClient({ Authorization: "Bearer ht_live_key_123" }, request);
    await expect(client.probe()).resolves.toEqual({ status: "ok", syncCount: 1, hasMore: true });
    await expect(
      client.invoke("hightouch_list_syncs", { modelId: "model_1", limit: 10, after: "cur_1" }),
    ).resolves.toMatchObject({ count: 1, hasMore: true });
    await expect(client.invoke("hightouch_get_sync", { syncId: "sync_123" })).resolves.toMatchObject({
      id: "sync_123",
      modelId: "model_1",
    });
    await expect(
      client.invoke("hightouch_list_sync_runs", { syncId: "sync_123", within: 7, limit: 20 }),
    ).resolves.toMatchObject({ count: 1, hasMore: false });
    await expect(
      client.invoke("hightouch_trigger_sync", { syncId: "sync_123", fullResync: true, resetCDC: false }),
    ).resolves.toEqual({ id: "run_999" });
    await expect(client.invoke("hightouch_list_models", { limit: 25 })).resolves.toMatchObject({ count: 1 });
    await expect(client.invoke("hightouch_list_destinations", { limit: 25 })).resolves.toMatchObject({ count: 1 });
    await expect(client.invoke("hightouch_list_sources", { limit: 25 })).resolves.toMatchObject({ count: 1 });

    expect(calls).toHaveLength(8);
    expect(calls.every((call) => call.authorization === "Bearer ht_live_key_123")).toBe(true);
    expect(calls[0]?.url).toBe(`${HIGHTOUCH_API_URL}/syncs?limit=1`);
    expect(calls[1]?.url).toBe(`${HIGHTOUCH_API_URL}/syncs?modelId=model_1&limit=10&after=cur_1`);
    expect(calls[2]?.url).toBe(`${HIGHTOUCH_API_URL}/syncs/sync_123`);
    expect(calls[3]?.url).toBe(`${HIGHTOUCH_API_URL}/syncs/sync_123/runs?within=7&limit=20`);
    expect(calls[4]).toMatchObject({
      url: `${HIGHTOUCH_API_URL}/syncs/sync_123/trigger`,
      method: "POST",
      body: { fullResync: true, resetCDC: false },
    });
    expect(calls[5]?.url).toBe(`${HIGHTOUCH_API_URL}/models?limit=25`);
    expect(calls[6]?.url).toBe(`${HIGHTOUCH_API_URL}/destinations?limit=25`);
    expect(calls[7]?.url).toBe(`${HIGHTOUCH_API_URL}/sources?limit=25`);
  });

  it("rejects missing credentials, invalid arguments, and malformed write responses", async () => {
    const noopRequest = async () => jsonResponse({});
    expect(() => hightouchClient({}, noopRequest)).toThrow(/Reconnect Hightouch/);

    let invalidCalls = 0;
    const strictClient = hightouchClient({ Authorization: "Bearer ht_key" }, async () => {
      invalidCalls += 1;
      return jsonResponse({ ok: true });
    });

    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ["hightouch_list_syncs", { modelId: "../bad" }],
      ["hightouch_list_syncs", { destinationId: "bad/id" }],
      ["hightouch_list_syncs", { limit: 0 }],
      ["hightouch_list_syncs", { limit: 101 }],
      ["hightouch_list_syncs", { orderBy: "invalid" }],
      ["hightouch_list_syncs", { extra: true }],
      ["hightouch_get_sync", { syncId: "../etc/passwd" }],
      ["hightouch_get_sync", { syncId: "" }],
      ["hightouch_get_sync", { syncId: "sync_1", extra: true }],
      ["hightouch_list_sync_runs", { syncId: "../bad" }],
      ["hightouch_list_sync_runs", { syncId: "sync_1", runId: "a/b" }],
      ["hightouch_list_sync_runs", { syncId: "sync_1", within: 0 }],
      ["hightouch_list_sync_runs", { syncId: "sync_1", within: 366 }],
      ["hightouch_list_sync_runs", { syncId: "sync_1", limit: 101 }],
      ["hightouch_list_sync_runs", { syncId: "sync_1", orderBy: "createdAt" }],
      ["hightouch_list_sync_runs", { syncId: "sync_1", extra: true }],
      ["hightouch_trigger_sync", { syncId: "../bad" }],
      ["hightouch_trigger_sync", { syncId: "sync_1", fullResync: "yes" }],
      ["hightouch_trigger_sync", { syncId: "sync_1", resetCDC: 1 }],
      ["hightouch_trigger_sync", { syncId: "sync_1", extra: true }],
      ["hightouch_list_models", { limit: 0 }],
      ["hightouch_list_models", { limit: 101 }],
      ["hightouch_list_models", { after: "" }],
      ["hightouch_list_models", { extra: true }],
      ["hightouch_list_destinations", { limit: 0 }],
      ["hightouch_list_destinations", { limit: 101 }],
      ["hightouch_list_destinations", { orderBy: "bad" }],
      ["hightouch_list_destinations", { extra: true }],
      ["hightouch_list_sources", { limit: 0 }],
      ["hightouch_list_sources", { limit: 101 }],
      ["hightouch_list_sources", { orderBy: "bad" }],
      ["hightouch_list_sources", { extra: true }],
    ];

    for (const [toolName, args] of invalidCases) {
      await expect(strictClient.invoke(toolName, args)).rejects.toMatchObject({
        status: 422,
      });
    }
    await expect(strictClient.invoke("hightouch_unknown", {})).rejects.toMatchObject({
      status: 404,
    });
    expect(invalidCalls).toBe(0);

    const client = hightouchClient({ Authorization: "Bearer ht_key" }, async () => jsonResponse({ ok: true }));
    await expect(client.invoke("hightouch_trigger_sync", { syncId: "sync_123" })).rejects.toMatchObject({
      status: 502,
      details: { code: "hightouch_outcome_unknown" },
    });
  });
});
