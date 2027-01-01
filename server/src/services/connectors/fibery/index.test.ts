import { describe, expect, it } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import {
  FIBERY_API_SENTINEL_URL,
  FIBERY_METHOD,
  FIBERY_TOOLS,
  fiberyClient,
  fiberyRisk,
  isCurrentFiberyCatalogEntry,
  type FiberyRequest,
} from "./index.js";

const HEADERS = { Authorization: "Bearer fibery-secret-token-123" };
const WORKSPACE = "paperclip-sandbox";
const EXPECTED_URL = "https://paperclip-sandbox.fibery.io/api/commands";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const SAMPLE_SCHEMA = {
  "fibery/version": 10,
  "fibery/types": [
    {
      "fibery/id": "type-task",
      "fibery/name": "Project Tracking/Task",
      "fibery/deleted?": false,
      "fibery/meta": { "fibery/domain?": true, "ui/title?": "Task" },
      "fibery/fields": [
        {
          "fibery/name": "fibery/id",
          "fibery/type": "fibery/uuid",
          "fibery/deleted?": false,
          "fibery/meta": { "fibery/readonly?": true },
        },
        {
          "fibery/name": "Project Tracking/name",
          "fibery/type": "fibery/text",
          "fibery/deleted?": false,
          "fibery/meta": { "fibery/required?": true },
        },
      ],
    },
    {
      "fibery/id": "type-internal",
      "fibery/name": "fibery/Recent~Item",
      "fibery/deleted?": false,
      "fibery/meta": { "fibery/domain?": false },
      "fibery/fields": [],
    },
  ],
};

describe("Fibery REST connector", () => {
  it("registers in REST_CONNECTORS and resolves via restConnectorFor", () => {
    const connector = restConnectorFor({
      transport: "rest_api",
      config: {
        sourceTemplateKey: "fibery",
        connectionMethodKey: FIBERY_METHOD,
        url: FIBERY_API_SENTINEL_URL,
        methodConfig: { workspace: WORKSPACE },
      },
    });
    expect(connector).toBeDefined();
    expect(connector!.sourceTemplateKey).toBe("fibery");
    expect(connector!.tools).toHaveLength(6);
    expect(connector!.risk("fibery_list_databases")).toBe("read");
    expect(connector!.risk("fibery_create_entity")).toBe("write");
    expect(fiberyRisk("unknown_tool")).toBe("destructive");
    expect(isCurrentFiberyCatalogEntry({ toolName: "fibery_list_databases", versionHash: "stale", schemaHash: null, riskLevel: "read" })).toBe(false);
  });

  it("probes workspace schema and invokes all 6 tools with exact URL, Token auth, and command payloads", async () => {
    const captured: Array<{ url: string; method: string; auth: string; body: unknown }> = [];
    const request: FiberyRequest = async (url, init) => {
      const headers = init.headers as Record<string, string>;
      const parsedBody = JSON.parse(String(init.body));
      captured.push({ url, method: String(init.method), auth: headers.Authorization, body: parsedBody });
      const cmd = parsedBody[0]?.command;
      if (cmd === "fibery.schema/query") {
        return jsonResponse([{ success: true, result: SAMPLE_SCHEMA }]);
      }
      if (cmd === "fibery.entity/query") {
        return jsonResponse([
          {
            success: true,
            result: [{ "fibery/id": "a00bb32e-479a-4719-93c1-0d61ebc9149b", "fibery/public-id": "1", "Project Tracking/name": "Paperclip Test Task" }],
          },
        ]);
      }
      if (cmd === "fibery.entity/create") {
        return jsonResponse([{ success: true, result: { "fibery/id": "11111111-1111-4111-8111-111111111111", "fibery/public-id": "2" } }]);
      }
      if (cmd === "fibery.entity/update") {
        return jsonResponse([{ success: true, result: { "fibery/id": "a00bb32e-479a-4719-93c1-0d61ebc9149b" } }]);
      }
      return jsonResponse([], 404);
    };

    const client = fiberyClient(HEADERS, request, WORKSPACE);

    const probeResult = await client.probe();
    expect(probeResult).toEqual({ workspace: WORKSPACE, schemaVersion: 10, databaseCount: 1 });

    const dbs = await client.invoke("fibery_list_databases", {}) as { databases: Array<{ name: string }> };
    expect(dbs.databases.map(d => d.name)).toEqual(["Project Tracking/Task"]);

    const schema = await client.invoke("fibery_get_database_schema", { database: "Project Tracking/Task" }) as { database: { name: string } };
    expect(schema.database.name).toBe("Project Tracking/Task");

    const queried = await client.invoke("fibery_query_entities", {
      database: "Project Tracking/Task",
      select: ["fibery/id", "Project Tracking/name"],
      where: ["=", ["fibery/public-id"], "$pid"],
      params: { $pid: "1" },
      orderBy: [{ field: "fibery/creation-date", direction: "desc" }],
      limit: 10,
      offset: 0,
    }) as { count: number; entities: unknown[] };
    expect(queried.count).toBe(1);

    const fetched = await client.invoke("fibery_get_entity", {
      database: "Project Tracking/Task",
      id: "a00bb32e-479a-4719-93c1-0d61ebc9149b",
      select: ["fibery/id", "Project Tracking/name"],
    }) as { entity: Record<string, unknown> };
    expect(fetched.entity["Project Tracking/name"]).toBe("Paperclip Test Task");

    const created = await client.invoke("fibery_create_entity", {
      database: "Project Tracking/Task",
      entity: { "Project Tracking/name": "New Task" },
    }) as { entity: Record<string, unknown> };
    expect(created.entity["fibery/id"]).toBe("11111111-1111-4111-8111-111111111111");

    const updated = await client.invoke("fibery_update_entity", {
      database: "Project Tracking/Task",
      id: "a00bb32e-479a-4719-93c1-0d61ebc9149b",
      fields: { "Project Tracking/name": "Updated Task" },
    }) as { id: string };
    expect(updated.id).toBe("a00bb32e-479a-4719-93c1-0d61ebc9149b");

    expect(captured).toHaveLength(7);
    for (const call of captured) {
      expect(call.url).toBe(EXPECTED_URL);
      expect(call.method).toBe("POST");
      expect(call.auth).toBe("Token fibery-secret-token-123");
    }
    expect(captured[3].body).toEqual([
      {
        command: "fibery.entity/query",
        args: {
          query: {
            "q/from": "Project Tracking/Task",
            "q/select": ["fibery/id", "Project Tracking/name"],
            "q/where": ["=", ["fibery/public-id"], "$pid"],
            "q/order-by": [[["fibery/creation-date"], "q/desc"]],
            "q/limit": 10,
            "q/offset": 0,
          },
          params: { $pid: "1" },
        },
      },
    ]);
    expect(captured[5].body).toEqual([
      {
        command: "fibery.entity/create",
        args: {
          type: "Project Tracking/Task",
          entity: { "Project Tracking/name": "New Task" },
        },
      },
    ]);
    expect(captured[6].body).toEqual([
      {
        command: "fibery.entity/update",
        args: {
          type: "Project Tracking/Task",
          entity: { "Project Tracking/name": "Updated Task", "fibery/id": "a00bb32e-479a-4719-93c1-0d61ebc9149b" },
        },
      },
    ]);
  });

  it("rejects invalid workspace subdomains, missing credentials, and invalid tool arguments", async () => {
    const noop: FiberyRequest = async () => jsonResponse([]);
    expect(() => fiberyClient({}, noop, WORKSPACE)).toThrow(/Reconnect Fibery/);
    expect(() => fiberyClient(HEADERS, noop, "https://evil.example.com")).toThrow(/workspace subdomain/);
    expect(() => fiberyClient(HEADERS, noop, "../etc")).toThrow(/workspace subdomain/);

    const client = fiberyClient(HEADERS, noop, WORKSPACE);
    await expect(client.invoke("fibery_unknown", {})).rejects.toMatchObject({ status: 404 });
    await expect(client.invoke("fibery_get_entity", { database: "Project Tracking/Task" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("fibery_create_entity", { database: "Project Tracking/Task", entity: {} })).rejects.toMatchObject({ status: 422 });
  });

  it("handles HTTP errors, non-array responses, outcome_unknown on create, and 4 MiB output limit", async () => {
    const unauthClient = fiberyClient(HEADERS, async () => jsonResponse({ error: "nope" }, 401), WORKSPACE);
    await expect(unauthClient.probe()).rejects.toMatchObject({ status: 401 });

    const rateLimitClient = fiberyClient(HEADERS, async () => jsonResponse({ error: "slow down" }, 429), WORKSPACE);
    await expect(rateLimitClient.probe()).rejects.toMatchObject({ status: 429 });

    const nonArrayClient = fiberyClient(HEADERS, async () => jsonResponse({ unexpected: true }, 200), WORKSPACE);
    await expect(nonArrayClient.probe()).rejects.toMatchObject({ status: 502 });

    const missingIdCreateClient = fiberyClient(
      HEADERS,
      async () => jsonResponse([{ success: true, result: { ok: true } }], 200),
      WORKSPACE,
    );
    await expect(
      missingIdCreateClient.invoke("fibery_create_entity", {
        database: "Project Tracking/Task",
        entity: { "Project Tracking/name": "Test" },
      }),
    ).rejects.toMatchObject({ status: 502, details: { code: "fibery_outcome_unknown" } });

    const emptyWrite204Client = fiberyClient(
      HEADERS,
      async () => new Response(null, { status: 204 }),
      WORKSPACE,
    );
    await expect(
      emptyWrite204Client.invoke("fibery_create_entity", {
        database: "Project Tracking/Task",
        entity: { "Project Tracking/name": "Test" },
      }),
    ).rejects.toMatchObject({ status: 502, details: { code: "fibery_outcome_unknown" } });

    const oversizedReadClient = fiberyClient(
      HEADERS,
      async () => new Response("x".repeat(4 * 1024 * 1024 + 64), { status: 200, headers: { "Content-Type": "application/json" } }),
      WORKSPACE,
    );
    await expect(oversizedReadClient.probe()).rejects.toMatchObject({ status: 502, details: { code: "fibery_output_limit" } });

    const expiredReadClient = fiberyClient(
      HEADERS,
      async () => jsonResponse([{ success: true, result: SAMPLE_SCHEMA }]),
      WORKSPACE,
      AbortSignal.timeout(30_000),
      Date.now() - 1,
    );
    await expect(expiredReadClient.probe()).rejects.toMatchObject({ status: 504, details: { code: "fibery_deadline_exceeded" } });
  });
});
