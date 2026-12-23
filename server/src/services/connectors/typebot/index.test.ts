import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { REST_CONNECTORS, restConnectorFor } from "../rest-registry.js";
import {
  isCurrentTypebotCatalogEntry,
  isTypebotConnection,
  TYPEBOT_API_URL,
  TYPEBOT_METHOD,
  TYPEBOT_TOOLS,
  typebotClient,
  typebotRisk,
} from "./index.js";

const TEST_SECRET = "tb_secret_api_token_987654";
const AUTH_HEADERS = { Authorization: `Bearer ${TEST_SECRET}` };
const WS_ID = "cmxlwg0xn000308jp5p93nqcv";
const BOT_ID = "cmxlwgkxz000107jmwe5a2lsv";

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function makeConnection(overrides: Record<string, unknown> = {}) {
  return {
    transport: "rest_api",
    config: {
      sourceTemplateKey: "typebot",
      connectionMethodKey: TYPEBOT_METHOD,
      url: TYPEBOT_API_URL,
      ...overrides,
    },
  };
}

describe("typebot REST connector", () => {
  it("registers in REST_CONNECTORS, matches with or without trailing slash, and validates catalog hashes and risk parity", () => {
    const entry = REST_CONNECTORS.find((c) => c.sourceTemplateKey === "typebot");
    expect(entry).toBeDefined();
    expect(restConnectorFor(makeConnection())).toBe(entry);
    expect(restConnectorFor(makeConnection({ url: `${TYPEBOT_API_URL}/` }))).toBe(entry);
    expect(isTypebotConnection(makeConnection({ url: "https://evil.example.com" }))).toBe(false);

    expect(TYPEBOT_TOOLS).toHaveLength(8);
    expect(TYPEBOT_TOOLS.filter((t) => typebotRisk(t.name) === "read")).toHaveLength(6);
    expect(TYPEBOT_TOOLS.filter((t) => typebotRisk(t.name) === "write")).toHaveLength(2);
    expect(typebotRisk("typebot_unknown")).toBe("destructive");

    for (const tool of TYPEBOT_TOOLS) {
      const riskLevel = typebotRisk(tool.name);
      expect(
        isCurrentTypebotCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, riskLevel),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel,
        }),
      ).toBe(true);
    }
  });

  it("probes workspaces, redacts secrets, omits stripeId/credentials, and runs all 8 tools with URL-encoded cursor pagination", async () => {
    const calls: Array<{ url: string; method: string; body: string | null }> = [];
    const encodedCursor = "cur+abc/123==";
    const request = async (url: string, init: RequestInit): Promise<Response> => {
      const method = init.method ?? "GET";
      const body = typeof init.body === "string" ? init.body : null;
      calls.push({ url, method, body });
      const parsed = new URL(url);
      expect(new Headers(init.headers).get("Authorization")).toBe(`Bearer ${TEST_SECRET}`);

      if (method === "GET" && parsed.pathname === "/api/v1/workspaces") {
        return jsonResponse({
          workspaces: [{ id: WS_ID, name: `Workspace ${TEST_SECRET}`, plan: "FREE" }],
        });
      }
      if (method === "GET" && parsed.pathname === `/api/v1/workspaces/${WS_ID}`) {
        return jsonResponse({
          workspace: { id: WS_ID, name: "Dotta B's workspace", plan: "FREE", stripeId: "cus_secret_123", isSuspended: false },
          currentUserMode: "write",
        });
      }
      if (method === "GET" && parsed.pathname === "/api/v1/typebots") {
        expect(parsed.searchParams.get("workspaceId")).toBe(WS_ID);
        return jsonResponse({
          typebots: [{ id: BOT_ID, name: "Paperclip Test Bot", accessRight: "write" }],
        });
      }
      if (method === "GET" && parsed.pathname === `/api/v1/typebots/${BOT_ID}`) {
        return jsonResponse({
          typebot: {
            id: BOT_ID,
            name: "Paperclip Test Bot",
            version: "6.1",
            workspaceId: WS_ID,
            whatsAppCredentialsId: "wa_secret_id",
            groups: [{}],
            variables: [{}, {}],
            edges: [],
            isArchived: false,
            isClosed: false,
          },
          currentUserMode: "write",
        });
      }
      if (method === "GET" && parsed.pathname === `/api/v1/typebots/${BOT_ID}/results`) {
        const cursor = parsed.searchParams.get("cursor");
        if (!cursor) {
          return jsonResponse({
            results: [{ id: "res-1", isCompleted: true, hasStarted: true, variables: [], answers: [] }],
            nextCursor: encodedCursor,
          });
        }
        expect(cursor).toBe(encodedCursor);
        return jsonResponse({
          results: [{ id: "res-2", isCompleted: false, hasStarted: true, variables: [], answers: [] }],
          nextCursor: null,
        });
      }
      if (method === "GET" && parsed.pathname === `/api/v1/typebots/${BOT_ID}/analytics/stats`) {
        expect(parsed.searchParams.get("timeFilter")).toBe("last7Days");
        return jsonResponse({ stats: { totalViews: 120, totalStarts: 80, totalCompleted: 45 } });
      }
      if (method === "POST" && parsed.pathname === "/api/v1/typebots") {
        expect(JSON.parse(body ?? "{}")).toEqual({
          workspaceId: WS_ID,
          typebot: { name: "Onboarding Bot", icon: "🤖" },
        });
        return jsonResponse({
          typebot: { id: "bot-new-1", name: "Onboarding Bot", workspaceId: WS_ID, groups: [], variables: [], edges: [] },
        });
      }
      if (method === "POST" && parsed.pathname === `/api/v1/typebots/${BOT_ID}/publish`) {
        return jsonResponse({ message: "Published" });
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    };

    const client = typebotClient(AUTH_HEADERS, request);
    const probe = (await client.probe()) as { ok: boolean; workspaceCount: number };
    expect(probe).toEqual({ ok: true, workspaceCount: 1 });

    const wsList = (await client.invoke("typebot_list_workspaces", {})) as { workspaces: Array<{ name: string }> };
    expect(wsList.workspaces[0]?.name).not.toContain(TEST_SECRET);

    const wsDetail = (await client.invoke("typebot_get_workspace", { workspaceId: WS_ID })) as Record<string, unknown>;
    expect(JSON.stringify(wsDetail)).not.toContain("cus_secret_123");

    const botList = (await client.invoke("typebot_list_typebots", { workspaceId: WS_ID })) as { typebots: Array<{ id: string }> };
    expect(botList.typebots[0]?.id).toBe(BOT_ID);

    const botDetail = (await client.invoke("typebot_get_typebot", { typebotId: BOT_ID })) as {
      typebot: { groupCount: number; variableCount: number };
    };
    expect(botDetail.typebot.groupCount).toBe(1);
    expect(botDetail.typebot.variableCount).toBe(2);
    expect(JSON.stringify(botDetail)).not.toContain("wa_secret_id");

    const page1 = (await client.invoke("typebot_list_results", { typebotId: BOT_ID, limit: 1 })) as {
      results: Array<{ id: string }>;
      nextCursor: string | null;
      hasMore: boolean;
    };
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBe(encodedCursor);

    const page2 = (await client.invoke("typebot_list_results", {
      typebotId: BOT_ID,
      limit: 1,
      cursor: page1.nextCursor,
    })) as { results: Array<{ id: string }>; nextCursor: string | null; hasMore: boolean };
    expect(page2.hasMore).toBe(false);
    expect(page2.results[0]?.id).toBe("res-2");

    const stats = (await client.invoke("typebot_get_analytics_stats", {
      typebotId: BOT_ID,
      timeFilter: "last7Days",
    })) as { totalViews: number; totalCompleted: number };
    expect(stats.totalViews).toBe(120);
    expect(stats.totalCompleted).toBe(45);

    const created = (await client.invoke("typebot_create_typebot", {
      workspaceId: WS_ID,
      name: "Onboarding Bot",
      icon: "🤖",
    })) as { typebot: { id: string } };
    expect(created.typebot.id).toBe("bot-new-1");

    const published = (await client.invoke("typebot_publish_typebot", { typebotId: BOT_ID })) as { published: boolean };
    expect(published.published).toBe(true);
    expect(calls).toHaveLength(10);
  });

  it("rejects missing credentials, invalid inputs, and unknown keys for all 8 tools with zero network calls", async () => {
    let calls = 0;
    const request = async (): Promise<Response> => {
      calls += 1;
      return jsonResponse({});
    };

    expect(() => typebotClient({}, request)).toThrow(/Reconnect Typebot/);
    const client = typebotClient(AUTH_HEADERS, request);
    await expect(client.invoke("typebot_unknown", {})).rejects.toMatchObject({ status: 404 });

    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ["typebot_list_workspaces", { unexpected: true }],
      ["typebot_get_workspace", { workspaceId: "../bad" }],
      ["typebot_get_workspace", { workspaceId: WS_ID, unexpected: true }],
      ["typebot_list_typebots", { workspaceId: ".." }],
      ["typebot_list_typebots", { workspaceId: WS_ID, unexpected: true }],
      ["typebot_get_typebot", { typebotId: "a/b" }],
      ["typebot_get_typebot", { typebotId: BOT_ID, unexpected: true }],
      ["typebot_list_results", { typebotId: BOT_ID, limit: 0 }],
      ["typebot_list_results", { typebotId: BOT_ID, unexpected: true }],
      ["typebot_get_analytics_stats", { typebotId: BOT_ID, timeFilter: "invalid" }],
      ["typebot_get_analytics_stats", { typebotId: BOT_ID, unexpected: true }],
      ["typebot_create_typebot", { workspaceId: WS_ID, name: "" }],
      ["typebot_create_typebot", { workspaceId: WS_ID, name: "Ok", unexpected: true }],
      ["typebot_publish_typebot", { typebotId: "." }],
      ["typebot_publish_typebot", { typebotId: BOT_ID, unexpected: true }],
    ];

    for (const [toolName, args] of invalidCases) {
      await expect(client.invoke(toolName, args)).rejects.toMatchObject({ status: 400 });
    }
    expect(calls).toBe(0);
  });

  it("handles HTTP 401/429, malformed collections, write outcome_unknown on 504/unconfirmed 2xx, 4 MiB output_limit, and mid-flight read abort", async () => {
    const err401 = typebotClient(AUTH_HEADERS, async () => jsonResponse({ message: "Unauthorized" }, 401));
    await expect(err401.probe()).rejects.toMatchObject({ status: 401 });

    const err429 = typebotClient(AUTH_HEADERS, async () => jsonResponse({ message: "Rate limit" }, 429));
    await expect(err429.invoke("typebot_list_workspaces", {})).rejects.toMatchObject({ status: 429 });

    const badList = typebotClient(AUTH_HEADERS, async () => jsonResponse({ workspaces: "oops" }));
    await expect(badList.invoke("typebot_list_workspaces", {})).rejects.toMatchObject({ status: 502 });

    const missingId = typebotClient(AUTH_HEADERS, async () => jsonResponse({ typebot: {} }));
    await expect(
      missingId.invoke("typebot_create_typebot", { workspaceId: WS_ID, name: "Draft" }),
    ).rejects.toMatchObject({ status: 502, details: { code: "typebot_outcome_unknown" } });

    const unconfirmedPublish = typebotClient(AUTH_HEADERS, async () => jsonResponse({}));
    await expect(
      unconfirmedPublish.invoke("typebot_publish_typebot", { typebotId: BOT_ID }),
    ).rejects.toMatchObject({ status: 502, details: { code: "typebot_outcome_unknown" } });

    const writeAbort = new AbortController();
    const timeoutWrite = typebotClient(
      AUTH_HEADERS,
      async (_url, init) =>
        await new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            const err = new Error("Timeout");
            err.name = "AbortError";
            reject(err);
          });
        }),
      writeAbort.signal,
    );
    const pendingWrite = timeoutWrite.invoke("typebot_create_typebot", { workspaceId: WS_ID, name: "Draft" });
    writeAbort.abort();
    await expect(pendingWrite).rejects.toMatchObject({ status: 504, details: { code: "typebot_outcome_unknown" } });

    const oversized = typebotClient(AUTH_HEADERS, async () =>
      jsonResponse({ workspaces: [{ id: WS_ID, name: "x".repeat(4 * 1024 * 1024 + 64) }] }),
    );
    await expect(oversized.invoke("typebot_list_workspaces", {})).rejects.toMatchObject({
      details: { code: "typebot_output_limit" },
    });

    const readAbort = new AbortController();
    const abortable = typebotClient(
      AUTH_HEADERS,
      async (_url, init) =>
        await new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          });
        }),
      readAbort.signal,
    );
    const pendingRead = abortable.invoke("typebot_list_workspaces", {});
    readAbort.abort();
    await expect(pendingRead).rejects.toMatchObject({ status: 504 });
  });
});
