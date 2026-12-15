import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { REST_CONNECTORS, restConnectorFor } from "../rest-registry.js";
import {
  NOCODB_API_URL,
  NOCODB_METHOD,
  NOCODB_TOOLS,
  isCurrentNocoDbCatalogEntry,
  isNocoDbConnection,
  nocodbClient,
  nocodbRisk,
} from "./index.js";

const TEST_SECRET = "nc_tok_9876543210abcdef_secret";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("nocodb REST connector", () => {
  it("registers in REST_CONNECTORS, matches with or without trailing slash, and validates catalog hashes and risk parity", () => {
    expect(REST_CONNECTORS.some((c) => c.sourceTemplateKey === "nocodb")).toBe(true);
    const conn = {
      transport: "rest_api",
      config: {
        url: `${NOCODB_API_URL}/`,
        sourceTemplateKey: "nocodb",
        connectionMethodKey: NOCODB_METHOD,
      },
    };
    expect(isNocoDbConnection(conn)).toBe(true);
    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("nocodb");
    expect(
      isNocoDbConnection({
        transport: "rest_api",
        config: { url: "https://evil.example", sourceTemplateKey: "nocodb", connectionMethodKey: NOCODB_METHOD },
      }),
    ).toBe(false);

    expect(NOCODB_TOOLS).toHaveLength(8);
    const readTools = [
      "nocodb_list_workspaces",
      "nocodb_list_bases",
      "nocodb_list_tables",
      "nocodb_list_records",
      "nocodb_get_record",
    ];
    const writeTools = [
      "nocodb_create_record",
      "nocodb_update_record",
    ];
    for (const tool of NOCODB_TOOLS) {
      const expectedRisk = readTools.includes(tool.name)
        ? "read"
        : tool.name === "nocodb_delete_record"
          ? "destructive"
          : "write";
      expect(nocodbRisk(tool.name)).toBe(expectedRisk);
      expect(
        isCurrentNocoDbCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, expectedRisk),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: expectedRisk,
        }),
      ).toBe(true);
    }
    expect(writeTools.every((n) => nocodbRisk(n) === "write")).toBe(true);
    expect(nocodbRisk("nocodb_delete_record")).toBe("destructive");
    expect(
      isCurrentNocoDbCatalogEntry({
        toolName: "nocodb_list_workspaces",
        versionHash: "stale",
        schemaHash: "stale",
        riskLevel: "read",
      }),
    ).toBe(false);
  });

  it("sends xc-token without Authorization and executes probe plus all 8 read/write tools with exact URLs and bodies", async () => {
    const calls: Array<{ method: string; url: string; body: unknown }> = [];
    const request = async (url: string, init: RequestInit): Promise<Response> => {
      const headers = new Headers(init.headers);
      expect(headers.get("xc-token")).toBe(TEST_SECRET);
      expect(headers.get("authorization")).toBeNull();
      const parsedBody = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
      const method = init.method ?? "GET";
      calls.push({ method, url, body: parsedBody });
      const parsed = new URL(url);

      if (method === "GET" && parsed.pathname === "/api/v1/workspaces") {
        return jsonResponse({ list: [{ id: "w49wgsth", title: "dotta", plan: "free", role: "super" }] });
      }
      if (method === "GET" && parsed.pathname === "/api/v1/workspaces/w49wgsth/bases") {
        return jsonResponse({ list: [{ id: "prj659shwr89q6z", title: "Getting Started", description: null, created_at: "2026-12-13", updated_at: "2026-12-13" }] });
      }
      if (method === "GET" && parsed.pathname === "/api/v2/meta/bases/prj659shwr89q6z/tables") {
        return jsonResponse({ list: [{ id: "me06drkcctsz957", title: "Paperclip Test Items", table_name: "Paperclip Test Items", type: "table", enabled: true }] });
      }
      if (method === "GET" && parsed.pathname === "/api/v2/tables/me06drkcctsz957/records") {
        expect(parsed.searchParams.get("limit")).toBe("10");
        expect(parsed.searchParams.get("offset")).toBe("0");
        expect(parsed.searchParams.get("fields")).toBe("Id,Title");
        expect(parsed.searchParams.get("where")).toBe("(Title,eq,Alpha)");
        expect(parsed.searchParams.get("sort")).toBe("-CreatedAt");
        return jsonResponse({
          list: [{ Id: 1, Title: "Alpha" }],
          pageInfo: { totalRows: 1, page: 1, pageSize: 10, isFirstPage: true, isLastPage: true },
        });
      }
      if (method === "GET" && parsed.pathname === "/api/v2/tables/me06drkcctsz957/records/1") {
        expect(parsed.searchParams.get("fields")).toBe("Id,Title");
        return jsonResponse({ Id: 1, Title: "Alpha" });
      }
      if (method === "POST" && parsed.pathname === "/api/v2/tables/me06drkcctsz957/records") {
        expect(parsedBody).toEqual({ Title: "Beta" });
        return jsonResponse({ Id: 2, Title: "Beta" }, 200);
      }
      if (method === "PATCH" && parsed.pathname === "/api/v2/tables/me06drkcctsz957/records") {
        expect(parsedBody).toEqual({ Id: 2, Title: "Beta Updated" });
        return jsonResponse({ Id: 2, Title: "Beta Updated" }, 200);
      }
      if (method === "DELETE" && parsed.pathname === "/api/v2/tables/me06drkcctsz957/records") {
        expect(parsedBody).toEqual({ Id: 2 });
        return jsonResponse({ Id: 2 }, 200);
      }
      throw new Error(`Unexpected ${method} ${url}`);
    };

    const client = nocodbClient({ "xc-token": TEST_SECRET }, request);
    expect(await client.probe()).toEqual({ ok: true, workspaceCount: 1, sampleWorkspace: "dotta" });

    const ws = (await client.invoke("nocodb_list_workspaces", {})) as { count: number; workspaces: Array<{ id: string }> };
    expect(ws.count).toBe(1);
    expect(ws.workspaces[0]?.id).toBe("w49wgsth");

    const bases = (await client.invoke("nocodb_list_bases", { workspaceId: "w49wgsth" })) as { count: number; bases: Array<{ id: string }> };
    expect(bases.bases[0]?.id).toBe("prj659shwr89q6z");

    const tables = (await client.invoke("nocodb_list_tables", { baseId: "prj659shwr89q6z" })) as { count: number; tables: Array<{ id: string }> };
    expect(tables.tables[0]?.id).toBe("me06drkcctsz957");

    const records = (await client.invoke("nocodb_list_records", {
      tableId: "me06drkcctsz957",
      fields: ["Id", "Title"],
      where: "(Title,eq,Alpha)",
      sort: "-CreatedAt",
      limit: 10,
      offset: 0,
    })) as { count: number; pageInfo: { totalRows: number } };
    expect(records.count).toBe(1);
    expect(records.pageInfo.totalRows).toBe(1);

    const rec = (await client.invoke("nocodb_get_record", {
      tableId: "me06drkcctsz957",
      recordId: 1,
      fields: ["Id", "Title"],
    })) as unknown as { record: { Title: string } };
    expect(rec.record.Title).toBe("Alpha");

    const created = (await client.invoke("nocodb_create_record", {
      tableId: "me06drkcctsz957",
      fields: { Title: "Beta" },
    })) as { id: number };
    expect(created.id).toBe(2);

    const updated = (await client.invoke("nocodb_update_record", {
      tableId: "me06drkcctsz957",
      recordId: 2,
      fields: { Title: "Beta Updated" },
    })) as { id: number };
    expect(updated.id).toBe(2);

    const deleted = (await client.invoke("nocodb_delete_record", {
      tableId: "me06drkcctsz957",
      recordId: 2,
    })) as { id: number; deleted: boolean };
    expect(deleted).toEqual({ tableId: "me06drkcctsz957", id: 2, deleted: true });
    expect(calls).toHaveLength(9);
  });

  it("rejects missing token, invalid inputs, and unknown keys for all 8 tools with zero network calls", async () => {
    let calls = 0;
    const request = async (): Promise<Response> => {
      calls += 1;
      return jsonResponse({});
    };

    expect(() => nocodbClient({}, request)).toThrow(/token/i);
    const client = nocodbClient({ Authorization: `Bearer ${TEST_SECRET}` }, request);
    await expect(client.invoke("nocodb_unknown", {})).rejects.toMatchObject({ status: 404 });

    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ["nocodb_list_workspaces", { unexpected: true }],
      ["nocodb_list_bases", { workspaceId: "../bad" }],
      ["nocodb_list_bases", { workspaceId: "w49wgsth", unexpected: true }],
      ["nocodb_list_tables", { baseId: "../bad" }],
      ["nocodb_list_tables", { baseId: "prj659shwr89q6z", unexpected: true }],
      ["nocodb_list_records", { tableId: "../bad" }],
      ["nocodb_list_records", { tableId: "me06drkcctsz957", limit: 999 }],
      ["nocodb_list_records", { tableId: "me06drkcctsz957", unexpected: true }],
      ["nocodb_get_record", { tableId: "me06drkcctsz957", recordId: "../1" }],
      ["nocodb_get_record", { tableId: "me06drkcctsz957", recordId: 1, unexpected: true }],
      ["nocodb_create_record", { tableId: "me06drkcctsz957", fields: {} }],
      ["nocodb_create_record", { tableId: "me06drkcctsz957", fields: { Title: "x" }, unexpected: true }],
      ["nocodb_update_record", { tableId: "me06drkcctsz957", recordId: 1, fields: {} }],
      ["nocodb_update_record", { tableId: "me06drkcctsz957", recordId: 1, fields: { Title: "x" }, unexpected: true }],
      ["nocodb_delete_record", { tableId: "me06drkcctsz957", recordId: "../1" }],
      ["nocodb_delete_record", { tableId: "me06drkcctsz957", recordId: 1, unexpected: true }],
    ];

    for (const [tool, params] of invalidCases) {
      await expect(client.invoke(tool, params)).rejects.toMatchObject({
        status: 422,
        details: { code: "nocodb_invalid_arguments" },
      });
    }
    expect(calls).toBe(0);
  });

  it("redacts xc-token on HTTP errors, rejects malformed payloads, enforces write outcome_unknown, 4 MiB limit, and active abort", async () => {
    for (const status of [401, 403, 404, 422, 429, 500]) {
      const client = nocodbClient(
        { "xc-token": TEST_SECRET },
        async () => new Response(`upstream error echoing ${TEST_SECRET}`, { status }),
      );
      await expect(client.invoke("nocodb_list_workspaces", {})).rejects.toSatisfy((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        return !msg.includes(TEST_SECRET) && !msg.includes(TEST_SECRET.slice(0, 8));
      });
    }

    const malformedListClient = nocodbClient({ "xc-token": TEST_SECRET }, async () => jsonResponse({ list: [null] }));
    await expect(malformedListClient.invoke("nocodb_list_workspaces", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "nocodb_invalid_response" },
    });

    const missingIdWriteClient = nocodbClient({ "xc-token": TEST_SECRET }, async () => jsonResponse({ ok: true }));
    await expect(
      missingIdWriteClient.invoke("nocodb_create_record", { tableId: "me06drkcctsz957", fields: { Title: "x" } }),
    ).rejects.toMatchObject({ status: 502, details: { code: "nocodb_outcome_unknown" } });

    const preAborted = new AbortController();
    preAborted.abort();
    const preAbortedClient = nocodbClient(
      { "xc-token": TEST_SECRET },
      async () => jsonResponse({ Id: 1 }),
      preAborted.signal,
    );
    await expect(
      preAbortedClient.invoke("nocodb_create_record", { tableId: "me06drkcctsz957", fields: { Title: "x" } }),
    ).rejects.toMatchObject({ status: 504, details: { code: "nocodb_deadline_exceeded" } });

    const hugeClient = nocodbClient(
      { "xc-token": TEST_SECRET },
      async () => new Response("x".repeat(4 * 1024 * 1024 + 128), { status: 200 }),
    );
    await expect(hugeClient.invoke("nocodb_list_workspaces", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "nocodb_output_limit" },
    });

    const controller = new AbortController();
    let dispatched = false;
    let signalAborted = false;
    let resolveDispatched!: () => void;
    const dispatchedPromise = new Promise<void>((resolve) => {
      resolveDispatched = resolve;
    });
    const abortClient = nocodbClient(
      { "xc-token": TEST_SECRET },
      async (_url, init) => {
        dispatched = true;
        resolveDispatched();
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            signalAborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      },
      controller.signal,
    );
    const pending = abortClient.invoke("nocodb_create_record", { tableId: "me06drkcctsz957", fields: { Title: "x" } });
    await dispatchedPromise;
    controller.abort();
    await expect(pending).rejects.toMatchObject({ status: 504, details: { code: "nocodb_outcome_unknown" } });
    expect(dispatched).toBe(true);
    expect(signalAborted).toBe(true);
  });
});
