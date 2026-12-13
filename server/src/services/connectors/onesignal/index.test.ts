import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { REST_CONNECTORS, restConnectorFor } from "../rest-registry.js";
import {
  isCurrentOneSignalCatalogEntry,
  isOneSignalConnection,
  ONESIGNAL_API_URL,
  ONESIGNAL_METHOD,
  ONESIGNAL_TOOLS,
  onesignalClient,
  onesignalRisk,
} from "./index.js";

const TEST_APP_ID = "f1c3bd29-6280-4aea-9515-1b1cfb72d317";
const TEST_SECRET = "os_v2_app_secret_test_token_123456";
const AUTH_HEADERS = { Authorization: `Key ${TEST_SECRET}` };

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
      sourceTemplateKey: "onesignal",
      connectionMethodKey: ONESIGNAL_METHOD,
      url: ONESIGNAL_API_URL,
      methodConfig: { appId: TEST_APP_ID },
      ...overrides,
    },
  };
}

describe("onesignal REST connector", () => {
  it("registers in REST_CONNECTORS, matches with or without trailing slash, and validates catalog hashes and risk parity", () => {
    const entry = REST_CONNECTORS.find((c) => c.sourceTemplateKey === "onesignal");
    expect(entry).toBeDefined();
    expect(restConnectorFor(makeConnection())).toBe(entry);
    expect(restConnectorFor(makeConnection({ url: `${ONESIGNAL_API_URL}/` }))).toBe(entry);
    expect(isOneSignalConnection(makeConnection({ url: "https://evil.example.com" }))).toBe(false);

    expect(ONESIGNAL_TOOLS).toHaveLength(8);
    expect(ONESIGNAL_TOOLS.filter((t) => onesignalRisk(t.name) === "read")).toHaveLength(6);
    expect(ONESIGNAL_TOOLS.filter((t) => onesignalRisk(t.name) === "write")).toHaveLength(2);
    expect(onesignalRisk("onesignal_unknown")).toBe("destructive");

    for (const tool of ONESIGNAL_TOOLS) {
      const riskLevel = onesignalRisk(tool.name);
      expect(
        isCurrentOneSignalCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, riskLevel),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel,
        }),
      ).toBe(true);
    }
  });

  it("probes app metadata, redacts secrets, omits certificates, and runs all 8 tools with pagination", async () => {
    const calls: Array<{ url: string; method: string; body: string | null }> = [];
    const request = async (url: string, init: RequestInit): Promise<Response> => {
      const method = init.method ?? "GET";
      const body = typeof init.body === "string" ? init.body : null;
      calls.push({ url, method, body });
      const parsed = new URL(url);
      const auth = new Headers(init.headers).get("Authorization");
      expect(auth).toBe(`Key ${TEST_SECRET}`);

      if (method === "GET" && parsed.pathname === `/apps/${TEST_APP_ID}`) {
        return jsonResponse({
          id: TEST_APP_ID,
          name: `Paperclip Sandbox ${TEST_SECRET}`,
          players: 42,
          messageable_players: 40,
          basic_auth_key: "SHOULD_NOT_BE_EXPOSED",
          safari_apns_certificate: "PRIVATE_CERT",
          chrome_web_key: "PRIVATE_KEY",
        });
      }
      if (method === "GET" && parsed.pathname === "/notifications") {
        expect(parsed.searchParams.get("app_id")).toBe(TEST_APP_ID);
        const offset = Number(parsed.searchParams.get("offset") ?? "0");
        const limit = Number(parsed.searchParams.get("limit") ?? "20");
        if (offset === 0) {
          return jsonResponse({
            total_count: 2,
            offset: 0,
            limit,
            notifications: [
              { id: "notif-1", name: "Launch", headings: { en: "Hi" }, contents: { en: "Body" }, successful: 10, failed: 0, canceled: false },
            ],
          });
        }
        return jsonResponse({
          total_count: 2,
          offset: 1,
          limit,
          notifications: [
            { id: "notif-2", name: "Followup", headings: { en: "Hi 2" }, contents: { en: "Body 2" }, successful: 5, failed: 0, canceled: false },
          ],
        });
      }
      if (method === "GET" && parsed.pathname === "/notifications/notif-1") {
        expect(parsed.searchParams.get("app_id")).toBe(TEST_APP_ID);
        return jsonResponse({
          id: "notif-1",
          name: "Launch",
          headings: { en: "Hi" },
          contents: { en: "Body" },
          successful: 10,
          included_segments: ["Active Users"],
        });
      }
      if (method === "GET" && parsed.pathname === `/apps/${TEST_APP_ID}/segments`) {
        return jsonResponse({
          total_count: 1,
          offset: 0,
          limit: 50,
          segments: [{ id: "seg-1", name: "Total Users", is_active: true, read_only: false, source: "default", status: "active" }],
        });
      }
      if (method === "GET" && parsed.pathname === "/templates") {
        expect(parsed.searchParams.get("app_id")).toBe(TEST_APP_ID);
        expect(parsed.searchParams.get("channel")).toBe("push");
        return jsonResponse({
          total_count: 1,
          offset: 0,
          limit: 20,
          templates: [{ id: "tpl-1", name: "Welcome", channel: "push" }],
        });
      }
      if (method === "GET" && parsed.pathname === `/apps/${TEST_APP_ID}/outcomes`) {
        expect(parsed.searchParams.get("outcome_names")).toBe("os__click.count");
        expect(parsed.searchParams.get("outcome_time_range")).toBe("1d");
        expect(parsed.searchParams.get("outcome_platforms")).toBe("0,1");
        return jsonResponse({
          outcomes: [{ id: "os__click", aggregation: "count", value: 7 }],
        });
      }
      if (method === "POST" && parsed.pathname === "/notifications") {
        expect(JSON.parse(body ?? "{}")).toEqual({
          app_id: TEST_APP_ID,
          target_channel: "push",
          included_segments: ["Active Users"],
          contents: { en: "Release shipped" },
          headings: { en: "Update" },
          name: "Release push",
          url: "https://paperclip.ing",
        });
        return jsonResponse({ id: "notif-created-1" });
      }
      if (method === "DELETE" && parsed.pathname === "/notifications/notif-created-1") {
        expect(parsed.searchParams.get("app_id")).toBe(TEST_APP_ID);
        return jsonResponse({ success: true });
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    };

    const client = onesignalClient(AUTH_HEADERS, request, TEST_APP_ID);
    const probe = (await client.probe()) as Record<string, unknown>;
    expect(probe.ok).toBe(true);
    expect(JSON.stringify(probe)).not.toContain(TEST_SECRET);
    expect(JSON.stringify(probe)).not.toContain(TEST_SECRET.slice(0, 3));

    const app = (await client.invoke("onesignal_get_app", {})) as Record<string, unknown>;
    expect(app.id).toBe(TEST_APP_ID);
    expect(app.players).toBe(42);
    expect(JSON.stringify(app)).not.toContain(TEST_SECRET);
    expect(JSON.stringify(app)).not.toContain(TEST_SECRET.slice(0, 3));
    expect(JSON.stringify(app)).not.toContain("SHOULD_NOT_BE_EXPOSED");
    expect(JSON.stringify(app)).not.toContain("PRIVATE_CERT");

    const p1 = (await client.invoke("onesignal_list_notifications", { limit: 1, offset: 0, kind: 1 })) as {
      hasMore: boolean;
      nextOffset: number | null;
      notifications: Array<{ id: string }>;
    };
    expect(p1.hasMore).toBe(true);
    expect(p1.nextOffset).toBe(1);
    expect(p1.notifications[0]?.id).toBe("notif-1");

    const p2 = (await client.invoke("onesignal_list_notifications", { limit: 1, offset: p1.nextOffset })) as {
      hasMore: boolean;
      nextOffset: number | null;
      notifications: Array<{ id: string }>;
    };
    expect(p2.hasMore).toBe(false);
    expect(p2.nextOffset).toBeNull();
    expect(p2.notifications[0]?.id).toBe("notif-2");

    const notif = (await client.invoke("onesignal_get_notification", { notificationId: "notif-1" })) as { id: string };
    expect(notif.id).toBe("notif-1");

    const segs = (await client.invoke("onesignal_list_segments", {})) as { segments: Array<{ name: string }> };
    expect(segs.segments[0]?.name).toBe("Total Users");

    const tpls = (await client.invoke("onesignal_list_templates", { channel: "push" })) as { templates: Array<{ id: string }> };
    expect(tpls.templates[0]?.id).toBe("tpl-1");

    const outcomes = (await client.invoke("onesignal_get_outcomes", {
      outcomeNames: ["os__click.count"],
      outcomeTimeRange: "1d",
      outcomePlatforms: [0, 1],
    })) as { outcomes: Array<{ value: number }> };
    expect(outcomes.outcomes[0]?.value).toBe(7);

    const created = (await client.invoke("onesignal_create_notification", {
      includedSegments: ["Active Users"],
      contents: { en: "Release shipped" },
      headings: { en: "Update" },
      name: "Release push",
      url: "https://paperclip.ing",
    })) as { id: string };
    expect(created.id).toBe("notif-created-1");

    const canceled = (await client.invoke("onesignal_cancel_notification", {
      notificationId: "notif-created-1",
    })) as { canceled: boolean };
    expect(canceled.canceled).toBe(true);
    expect(calls).toHaveLength(10);
  });

  it("rejects missing appId and invalid inputs before making network calls", async () => {
    let calls = 0;
    const request = async (): Promise<Response> => {
      calls += 1;
      return jsonResponse({});
    };

    expect(() => onesignalClient(AUTH_HEADERS, request, "")).toThrow(/App ID/i);
    const client = onesignalClient(AUTH_HEADERS, request, TEST_APP_ID);

    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ["onesignal_get_app", { unexpected: true }],
      ["onesignal_list_notifications", { limit: 0 }],
      ["onesignal_list_notifications", { unexpected: true }],
      ["onesignal_get_notification", { notificationId: "../etc/passwd" }],
      ["onesignal_get_notification", { notificationId: "notif-1", unexpected: true }],
      ["onesignal_list_segments", { limit: 301 }],
      ["onesignal_list_segments", { unexpected: true }],
      ["onesignal_list_templates", { channel: "fax" }],
      ["onesignal_list_templates", { unexpected: true }],
      ["onesignal_get_outcomes", { outcomeNames: ["../bad"] }],
      ["onesignal_get_outcomes", { outcomeNames: ["os__click.count"], unexpected: true }],
      ["onesignal_create_notification", { includedSegments: ["Active Users"], contents: { en: "Hi" }, url: "javascript:alert(1)" }],
      ["onesignal_create_notification", { includedSegments: ["Active Users"], contents: { en: "Hi" }, unexpected: true }],
      ["onesignal_cancel_notification", { notificationId: "../bad" }],
      ["onesignal_cancel_notification", { notificationId: "notif-1", unexpected: true }],
    ];

    for (const [toolName, args] of invalidCases) {
      await expect(client.invoke(toolName, args)).rejects.toMatchObject({ status: 400 });
    }
    expect(calls).toBe(0);
  });

  it("handles HTTP 401/429, malformed collections, write outcome_unknown on 504/unconfirmed 2xx, 4 MiB output_limit, and mid-flight abort", async () => {
    const err401 = onesignalClient(AUTH_HEADERS, async () => jsonResponse({ errors: ["Invalid"] }, 401), TEST_APP_ID);
    await expect(err401.invoke("onesignal_get_app", {})).rejects.toMatchObject({ status: 401 });

    const err429 = onesignalClient(AUTH_HEADERS, async () => jsonResponse({ errors: ["Rate limit"] }, 429), TEST_APP_ID);
    await expect(err429.invoke("onesignal_list_segments", {})).rejects.toMatchObject({ status: 429 });

    const badCollection = onesignalClient(AUTH_HEADERS, async () => jsonResponse({ segments: "oops" }), TEST_APP_ID);
    await expect(badCollection.invoke("onesignal_list_segments", {})).rejects.toMatchObject({ status: 502 });

    const missingId = onesignalClient(AUTH_HEADERS, async () => jsonResponse({ id: "" }), TEST_APP_ID);
    await expect(
      missingId.invoke("onesignal_create_notification", { includedSegments: ["Active Users"], contents: { en: "Hi" } }),
    ).rejects.toMatchObject({ status: 502, details: { code: "onesignal_outcome_unknown" } });

    const writeAbort = new AbortController();
    const timeoutWrite = onesignalClient(
      AUTH_HEADERS,
      async (_url, init) =>
        await new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            const err = new Error("Timeout");
            err.name = "AbortError";
            reject(err);
          });
        }),
      TEST_APP_ID,
      writeAbort.signal,
    );
    const pendingWrite = timeoutWrite.invoke("onesignal_create_notification", {
      includedSegments: ["Active Users"],
      contents: { en: "Hi" },
    });
    writeAbort.abort();
    await expect(pendingWrite).rejects.toMatchObject({ status: 504, details: { code: "onesignal_outcome_unknown" } });

    const unconfirmedCancel = onesignalClient(AUTH_HEADERS, async () => jsonResponse({ success: false }), TEST_APP_ID);
    await expect(
      unconfirmedCancel.invoke("onesignal_cancel_notification", { notificationId: "notif-1" }),
    ).rejects.toMatchObject({ status: 502, details: { code: "onesignal_outcome_unknown" } });

    const oversized = onesignalClient(
      AUTH_HEADERS,
      async () => jsonResponse({ id: TEST_APP_ID, pad: "x".repeat(4 * 1024 * 1024 + 64) }),
      TEST_APP_ID,
    );
    await expect(oversized.invoke("onesignal_get_app", {})).rejects.toMatchObject({
      details: { code: "onesignal_output_limit" },
    });

    const controller = new AbortController();
    const abortable = onesignalClient(
      AUTH_HEADERS,
      async (_url, init) =>
        await new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          });
        }),
      TEST_APP_ID,
      controller.signal,
    );
    const pending = abortable.invoke("onesignal_list_segments", {});
    controller.abort();
    await expect(pending).rejects.toMatchObject({ status: 504 });
  });
});
