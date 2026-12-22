import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  NOVU_DEFAULT_URL,
  NOVU_METHOD,
  NOVU_TOOLS,
  isCurrentNovuCatalogEntry,
  novuClient,
  novuRisk,
} from "./index.js";

const API_KEY = "novu_secret_key_test_99887766";
const HEADERS = { Authorization: `Bearer ${API_KEY}` };

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("Novu Track B REST connector", () => {
  it("matches restConnectorFor and exposes 7 valid tools with accurate risk and catalog hashes", () => {
    expect(restConnectorFor({
      transport: "rest_api",
      config: { sourceTemplateKey: "novu", url: NOVU_DEFAULT_URL, connectionMethodKey: NOVU_METHOD },
    })?.sourceTemplateKey).toBe("novu");
    expect(restConnectorFor({
      transport: "rest_api",
      config: { sourceTemplateKey: "novu", url: `${NOVU_DEFAULT_URL}/`, connectionMethodKey: NOVU_METHOD },
    })?.sourceTemplateKey).toBe("novu");
    expect(restConnectorFor({
      transport: "rest_api",
      config: { sourceTemplateKey: "novu", url: "https://example.com", connectionMethodKey: NOVU_METHOD },
    })).toBeUndefined();

    expect(NOVU_TOOLS).toHaveLength(7);
    const readTools = new Set([
      "novu_list_subscribers",
      "novu_get_subscriber",
      "novu_list_workflows",
      "novu_list_topics",
      "novu_list_notifications",
    ]);
    for (const tool of NOVU_TOOLS) {
      const expectedRisk = readTools.has(tool.name) ? "read" : "write";
      expect(novuRisk(tool.name)).toBe(expectedRisk);
      expect(tool.inputSchema.type).toBe("object");
      expect(isCurrentNovuCatalogEntry({
        toolName: tool.name,
        versionHash: descriptorHash(tool, expectedRisk),
        schemaHash: stableHash(tool.inputSchema),
        riskLevel: expectedRisk,
      })).toBe(true);
      expect(isCurrentNovuCatalogEntry({
        toolName: tool.name,
        versionHash: "stale",
        schemaHash: null,
        riskLevel: expectedRisk,
      })).toBe(false);
    }
    expect(novuRisk("unknown_tool")).toBe("write");
  });

  it("executes probe and all 7 tools with ApiKey auth header, exact URLs, bodies, and redaction", async () => {
    const calls: Array<{ method: string; url: string; auth: string | null; body: unknown }> = [];
    const client = novuClient(HEADERS, async (url, init) => {
      const h = new Headers(init.headers);
      calls.push({
        method: init.method ?? "GET",
        url,
        auth: h.get("authorization"),
        body: typeof init.body === "string" ? JSON.parse(init.body) : null,
      });
      const parsed = new URL(url);
      if (parsed.pathname === "/v1/subscribers" && (init.method ?? "GET") === "GET") {
        return jsonResponse({
          page: 0,
          hasMore: false,
          data: [{ subscriberId: "sub_1", firstName: `Dotta ${API_KEY}`, email: "dotta@paperclip.ing", isOnline: false }],
        });
      }
      if (parsed.pathname === "/v1/subscribers/sub_1" && (init.method ?? "GET") === "GET") {
        return jsonResponse({
          data: { subscriberId: "sub_1", firstName: "Dotta", lastName: "B", email: "dotta@paperclip.ing" },
        });
      }
      if (parsed.pathname === "/v1/workflows") {
        return jsonResponse({ page: 0, totalCount: 1, data: [{ _id: "wf_1", name: "Onboarding", active: true, draft: false, triggers: [] }] });
      }
      if (parsed.pathname === "/v1/topics") {
        return jsonResponse({ page: 0, totalCount: 1, data: [{ key: "alerts", name: "Alerts", subscribers: ["sub_1"] }] });
      }
      if (parsed.pathname === "/v1/notifications") {
        return jsonResponse({ page: 0, hasMore: false, data: [{ _id: "n_1", transactionId: "tx_1", channels: ["in_app"], createdAt: "2026-12-13T15:00:00Z" }] });
      }
      if (parsed.pathname === "/v1/subscribers" && init.method === "POST") {
        return jsonResponse({ data: { subscriberId: "sub_2", email: "test@paperclip.ing" } }, 201);
      }
      if (parsed.pathname === "/v1/events/trigger" && init.method === "POST") {
        return jsonResponse({ data: { acknowledged: true, status: "processed", transactionId: "tx_99" } }, 201);
      }
      return jsonResponse({}, 404);
    });

    expect(await client.probe()).toEqual({ ok: true, subscriberSampleCount: 1 });

    const subs = await client.invoke("novu_list_subscribers", { page: 0, limit: 10 }) as { subscribers: Array<{ firstName: string }> };
    expect(subs.subscribers[0]?.firstName).not.toContain(API_KEY);

    const sub = await client.invoke("novu_get_subscriber", { subscriberId: "sub_1" }) as { subscriberId: string };
    expect(sub.subscriberId).toBe("sub_1");

    const wfs = await client.invoke("novu_list_workflows", { page: 0, limit: 5 }) as { totalCount: number };
    expect(wfs.totalCount).toBe(1);

    const topics = await client.invoke("novu_list_topics", { page: 0, pageSize: 5 }) as { totalCount: number };
    expect(topics.totalCount).toBe(1);

    const notifs = await client.invoke("novu_list_notifications", { page: 0, channels: ["in_app", "email"], transactionId: "tx_1" }) as { count: number };
    expect(notifs.count).toBe(1);

    const created = await client.invoke("novu_create_subscriber", { subscriberId: "sub_2", email: "test@paperclip.ing" }) as { subscriberId: string };
    expect(created.subscriberId).toBe("sub_2");

    const triggered = await client.invoke("novu_trigger_event", {
      name: "onboarding-demo-workflow",
      to: { subscriberId: "sub_2" },
      payload: { hello: "world" },
      transactionId: "tx_99",
    }) as { transactionId: string };
    expect(triggered.transactionId).toBe("tx_99");

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `GET ${NOVU_DEFAULT_URL}/subscribers?page=0&limit=1`,
      `GET ${NOVU_DEFAULT_URL}/subscribers?page=0&limit=10`,
      `GET ${NOVU_DEFAULT_URL}/subscribers/sub_1`,
      `GET ${NOVU_DEFAULT_URL}/workflows?page=0&limit=5`,
      `GET ${NOVU_DEFAULT_URL}/topics?page=0&pageSize=5`,
      `GET ${NOVU_DEFAULT_URL}/notifications?page=0&channels=in_app%2Cemail&transactionId=tx_1`,
      `POST ${NOVU_DEFAULT_URL}/subscribers`,
      `POST ${NOVU_DEFAULT_URL}/events/trigger`,
    ]);
    for (const c of calls) {
      expect(c.auth).toBe(`ApiKey ${API_KEY}`);
    }
    expect(calls[6]?.body).toEqual({ subscriberId: "sub_2", email: "test@paperclip.ing" });
    expect(calls[7]?.body).toEqual({
      name: "onboarding-demo-workflow",
      to: { subscriberId: "sub_2" },
      payload: { hello: "world" },
      transactionId: "tx_99",
    });
  });

  it("rejects invalid/traversal inputs with zero calls and enforces error, 4 MiB, and write-timeout invariants", async () => {
    let calls = 0;
    const guardClient = novuClient(HEADERS, async () => {
      calls += 1;
      return jsonResponse({});
    });

    const badCases: Array<[string, Record<string, unknown>]> = [
      ["novu_list_subscribers", { limit: 0 }],
      ["novu_list_subscribers", { extra: true }],
      ["novu_get_subscriber", { subscriberId: "." }],
      ["novu_get_subscriber", { subscriberId: ".." }],
      ["novu_get_subscriber", { subscriberId: "a..b" }],
      ["novu_list_workflows", { page: -1 }],
      ["novu_list_topics", { pageSize: 101 }],
      ["novu_list_notifications", { channels: ["fax"] }],
      ["novu_create_subscriber", { subscriberId: "sub_1", email: "not-an-email" }],
      ["novu_trigger_event", { name: "..", to: { subscriberId: "sub_1" } }],
    ];
    for (const [tool, params] of badCases) {
      await expect(guardClient.invoke(tool, params)).rejects.toMatchObject({
        status: 422,
        details: { code: "novu_invalid_arguments" },
      });
    }
    expect(calls).toBe(0);

    const nullListClient = novuClient(HEADERS, async () => jsonResponse({ data: [null] }));
    await expect(nullListClient.invoke("novu_list_subscribers", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "novu_invalid_response" },
    });

    const emptyItemClient = novuClient(HEADERS, async () => jsonResponse({ data: [{}] }));
    for (const tool of ["novu_list_workflows", "novu_list_topics", "novu_list_notifications"] as const) {
      await expect(emptyItemClient.invoke(tool, {})).rejects.toMatchObject({
        status: 502,
        details: { code: "novu_invalid_response" },
      });
    }

    const emptyClient = novuClient(HEADERS, async () => jsonResponse({ data: {} }));
    await expect(emptyClient.invoke("novu_get_subscriber", { subscriberId: "sub_1" })).rejects.toMatchObject({
      status: 502,
      details: { code: "novu_invalid_response" },
    });
    await expect(emptyClient.invoke("novu_create_subscriber", { subscriberId: "sub_1" })).rejects.toMatchObject({
      status: 504,
      details: { code: "novu_outcome_unknown" },
    });
    await expect(emptyClient.invoke("novu_trigger_event", { name: "wf", to: { subscriberId: "sub_1" } })).rejects.toMatchObject({
      status: 504,
      details: { code: "novu_outcome_unknown" },
    });

    for (const [status, expectedStatus, expectedCode] of [
      [401, 401, "novu_auth_failed"],
      [403, 403, "novu_auth_failed"],
      [404, 404, "novu_not_found"],
      [409, 409, "novu_conflict"],
      [429, 429, "novu_rate_limited"],
      [500, 502, "novu_request_failed"],
    ] as const) {
      const errClient = novuClient(HEADERS, async () => jsonResponse({ message: `err ${API_KEY}` }, status));
      await errClient.invoke("novu_get_subscriber", { subscriberId: "sub_1" }).then(
        () => { throw new Error("expected rejection"); },
        (err: { status: number; message: string; details?: { code?: string } }) => {
          expect(err.status).toBe(expectedStatus);
          expect(err.details?.code).toBe(expectedCode);
          expect(err.message).not.toContain(API_KEY);
        },
      );
    }

    const hugeClient = novuClient(HEADERS, async () =>
      new Response(Buffer.alloc(4 * 1024 * 1024 + 32, 0x61), { status: 200, headers: { "content-type": "application/json" } }),
    );
    await expect(hugeClient.invoke("novu_list_subscribers", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "novu_output_limit" },
    });

    const preAborted = new AbortController();
    preAborted.abort();
    let preDispatched = 0;
    const preClient = novuClient(HEADERS, async () => {
      preDispatched += 1;
      return jsonResponse({ data: { subscriberId: "x" } });
    }, preAborted.signal);
    await expect(preClient.invoke("novu_create_subscriber", { subscriberId: "x" })).rejects.toMatchObject({
      status: 504,
      details: { code: "novu_deadline_exceeded" },
    });
    expect(preDispatched).toBe(0);

    const activeAbort = new AbortController();
    const activeClient = novuClient(HEADERS, async (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
        activeAbort.abort();
      }),
    activeAbort.signal);
    await expect(activeClient.invoke("novu_create_subscriber", { subscriberId: "x" })).rejects.toMatchObject({
      status: 504,
      details: { code: "novu_outcome_unknown" },
    });

    const netFailClient = novuClient(HEADERS, async () => {
      throw new TypeError("fetch failed");
    });
    await netFailClient.invoke("novu_list_subscribers", {}).then(
      () => { throw new Error("expected rejection"); },
      (err: { message: string }) => {
        expect(err.message).not.toContain("duplicate writes");
      },
    );
    await netFailClient.invoke("novu_trigger_event", { name: "wf", to: { subscriberId: "sub_1" } }).then(
      () => { throw new Error("expected rejection"); },
      (err: { message: string }) => {
        expect(err.message).toContain("duplicate writes");
      },
    );
  });
});
