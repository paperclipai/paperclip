import { describe, expect, it } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import {
  SVIX_API_URL,
  SVIX_TOOLS,
  isCurrentSvixCatalogEntry,
  isSvixConnection,
  resolveSvixBaseUrl,
  svixClient,
  svixRisk,
} from "./index.js";

const SECRET_KEY = "testsk_secret_token_9a8b7c6d.us";
const AUTH_HEADERS = { Authorization: `Bearer ${SECRET_KEY}` };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Svix reviewed REST connector", () => {
  it("registers in restConnectorFor, resolves regional base URLs, and maintains catalog parity", () => {
    expect(SVIX_TOOLS).toHaveLength(7);
    expect(resolveSvixBaseUrl("testsk_abc.us")).toBe("https://api.us.svix.com/api/v1");
    expect(resolveSvixBaseUrl("testsk_abc.eu")).toBe("https://api.eu.svix.com/api/v1");
    expect(resolveSvixBaseUrl("testsk_abc.in")).toBe("https://api.in.svix.com/api/v1");
    expect(resolveSvixBaseUrl("testsk_abc")).toBe(SVIX_API_URL);

    expect(isSvixConnection({ transport: "rest_api", config: { sourceTemplateKey: "svix" } })).toBe(true);
    expect(isSvixConnection({ transport: "rest_api", config: { url: SVIX_API_URL } })).toBe(true);
    expect(isSvixConnection({ transport: "rest_api", config: { url: "https://api.us.svix.com/api/v1/" } })).toBe(true);
    expect(isSvixConnection({ transport: "mcp", config: { url: SVIX_API_URL } })).toBe(false);
    expect(
      restConnectorFor({ transport: "rest_api", config: { url: `${SVIX_API_URL}/` } })?.sourceTemplateKey,
    ).toBe("svix");

    const writeNames = new Set(["svix_create_app", "svix_create_message"]);
    for (const tool of SVIX_TOOLS) {
      expect(tool.inputSchema.type).toBe("object");
      expect(svixRisk(tool.name)).toBe(writeNames.has(tool.name) ? "write" : "read");
      expect(
        isCurrentSvixCatalogEntry({
          toolName: tool.name,
          riskLevel: svixRisk(tool.name),
          schemaHash: stableHash(tool.inputSchema),
          versionHash: descriptorHash(tool, svixRisk(tool.name)),
        }),
      ).toBe(true);
    }
    expect(svixRisk("svix_unknown")).toBe("write");
    expect(
      isCurrentSvixCatalogEntry({
        toolName: "svix_unknown",
        riskLevel: "read",
        schemaHash: null,
        versionHash: "stale",
      }),
    ).toBe(false);
  });

  it("probes regional /app?limit=1 with Bearer auth and redacts secrets", async () => {
    const seen: Array<{ url: string; auth: string | null }> = [];
    const client = svixClient(AUTH_HEADERS, async (url, init) => {
      const h = new Headers(init.headers);
      seen.push({ url, auth: h.get("authorization") });
      return jsonResponse({ data: [{ id: "app_1", name: `Demo ${SECRET_KEY}` }], done: true, iterator: null });
    });

    const probed = await client.probe() as { ok: boolean; baseUrl: string; sampleCount: number };
    expect(probed).toEqual({ ok: true, baseUrl: "https://api.us.svix.com/api/v1", sampleCount: 1 });
    expect(seen).toEqual([
      {
        url: "https://api.us.svix.com/api/v1/app?limit=1",
        auth: `Bearer ${SECRET_KEY}`,
      },
    ]);

    expect(() => svixClient({}, async () => jsonResponse({}))).toThrow(/missing or malformed/i);
  });

  it("handles all 7 read & write tools with exact URLs/bodies, strips endpoint URL credentials, and guards malformed responses", async () => {
    const seen: Array<{ method: string; url: string; body: unknown }> = [];
    const client = svixClient(AUTH_HEADERS, async (url, init) => {
      const parsedBody = typeof init.body === "string" ? JSON.parse(init.body) : null;
      seen.push({ method: init.method ?? "GET", url, body: parsedBody });
      if (url.includes("/endpoint")) {
        return jsonResponse({
          data: [
            {
              id: "ep_1",
              url: "https://alice:shortpass@hooks.example.com/svix?code=opaque-callback-value#frag",
              description: `Hook ${SECRET_KEY}`,
              disabled: false,
            },
          ],
          iterator: "ep_1",
          done: true,
        });
      }
      if (url.includes("/msg") && init.method === "POST") {
        return jsonResponse({ id: "msg_2", eventType: "invoice.paid", eventId: "evt_1" });
      }
      if (url.includes("/msg")) {
        return jsonResponse({
          data: [{ id: "msg_1", eventType: "invoice.paid", timestamp: "2026-12-13T00:00:00Z" }],
          iterator: null,
          done: true,
        });
      }
      if (url.includes("/event-type")) {
        return jsonResponse({
          data: [{ name: "invoice.paid", description: "Invoice paid", archived: false }],
          iterator: null,
          done: true,
        });
      }
      if (url.endsWith("/app/app_1")) {
        return jsonResponse({ id: "app_1", uid: "demo-app", name: "Demo App" });
      }
      if (url.endsWith("/app") && init.method === "POST") {
        return jsonResponse({ id: "app_2", uid: "new-app", name: "New App" });
      }
      return jsonResponse({
        data: [{ id: "app_1", uid: "demo-app", name: "Demo App" }],
        iterator: "app_1",
        done: true,
      });
    });

    const apps = await client.invoke("svix_list_apps", { limit: 10, order: "descending" }) as { count: number };
    expect(apps.count).toBe(1);

    const app = await client.invoke("svix_get_app", { appId: "app_1" }) as { application: Record<string, unknown> };
    expect(app.application.uid).toBe("demo-app");

    const endpoints = await client.invoke("svix_list_endpoints", { appId: "app_1", limit: 5 }) as {
      endpoints: Array<Record<string, unknown>>;
    };
    expect(endpoints.endpoints[0]?.url).toBe("https://hooks.example.com/svix");
    expect(String(endpoints.endpoints[0]?.url)).not.toContain("shortpass");
    expect(String(endpoints.endpoints[0]?.url)).not.toContain("opaque-callback-value");
    expect(String(endpoints.endpoints[0]?.url)).not.toContain("frag");
    expect(String(endpoints.endpoints[0]?.description)).not.toContain(SECRET_KEY);

    const msgs = await client.invoke("svix_list_messages", {
      appId: "app_1",
      limit: 5,
      eventTypes: ["invoice.paid"],
    }) as { count: number };
    expect(msgs.count).toBe(1);

    const eventTypes = await client.invoke("svix_list_event_types", { limit: 5, includeArchived: false }) as {
      count: number;
    };
    expect(eventTypes.count).toBe(1);

    const createdApp = await client.invoke("svix_create_app", { name: "New App", uid: "new-app" }) as {
      application: Record<string, unknown>;
    };
    expect(createdApp.application.id).toBe("app_2");

    const createdMsg = await client.invoke("svix_create_message", {
      appId: "app_1",
      eventType: "invoice.paid",
      payload: { amount: 42 },
      eventId: "evt_1",
    }) as { message: Record<string, unknown> };
    expect(createdMsg.message.id).toBe("msg_2");

    expect(seen).toEqual([
      { method: "GET", url: "https://api.us.svix.com/api/v1/app?limit=10&order=descending", body: null },
      { method: "GET", url: "https://api.us.svix.com/api/v1/app/app_1", body: null },
      { method: "GET", url: "https://api.us.svix.com/api/v1/app/app_1/endpoint?limit=5", body: null },
      { method: "GET", url: "https://api.us.svix.com/api/v1/app/app_1/msg?limit=5&event_types=invoice.paid", body: null },
      { method: "GET", url: "https://api.us.svix.com/api/v1/event-type?limit=5&include_archived=false", body: null },
      { method: "POST", url: "https://api.us.svix.com/api/v1/app", body: { name: "New App", uid: "new-app" } },
      {
        method: "POST",
        url: "https://api.us.svix.com/api/v1/app/app_1/msg",
        body: { eventType: "invoice.paid", payload: { amount: 42 }, eventId: "evt_1" },
      },
    ]);

    for (const [toolName, args, badBody, expectedCode] of [
      ["svix_list_apps", {}, { data: [null] }, "svix_invalid_response"],
      ["svix_list_event_types", {}, { data: "bad" }, "svix_invalid_response"],
      ["svix_get_app", { appId: "app_1" }, {}, "svix_invalid_response"],
      ["svix_create_app", { name: "X" }, {}, "svix_outcome_unknown"],
      ["svix_create_message", { appId: "app_1", eventType: "e", payload: {} }, {}, "svix_outcome_unknown"],
    ] as const) {
      const badClient = svixClient(AUTH_HEADERS, async () => jsonResponse(badBody));
      await expect(badClient.invoke(toolName, args)).rejects.toMatchObject({
        status: 502,
        details: { code: expectedCode },
      });
    }
  });

  it("enforces 4 MiB cap, active vs pre-aborted write timeout semantics, and per-tool invalid/unknown argument rejection", async () => {
    const oversized = "x".repeat(4 * 1024 * 1024 + 128);
    const bigClient = svixClient(AUTH_HEADERS, async () =>
      new Response(oversized, { status: 200, headers: { "content-type": "application/json" } }),
    );
    await expect(bigClient.invoke("svix_list_apps", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "svix_output_limit" },
    });

    const preAborted = new AbortController();
    preAborted.abort();
    let preAbortCalls = 0;
    const preAbortClient = svixClient(
      AUTH_HEADERS,
      async () => {
        preAbortCalls++;
        return jsonResponse({ id: "app_9" });
      },
      preAborted.signal,
    );
    await expect(preAbortClient.invoke("svix_create_app", { name: "NeverSent" })).rejects.toMatchObject({
      status: 504,
      details: { code: "svix_deadline_exceeded" },
    });
    expect(preAbortCalls).toBe(0);

    const activeAbort = new AbortController();
    let dispatched = false;
    let markDispatched!: () => void;
    const dispatchedPromise = new Promise<void>(resolve => {
      markDispatched = resolve;
    });
    const activeWriteClient = svixClient(
      AUTH_HEADERS,
      async (_url, init) => {
        dispatched = true;
        markDispatched();
        return await new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        });
      },
      activeAbort.signal,
    );
    const pendingWrite = activeWriteClient.invoke("svix_create_app", { name: "InFlight" });
    await dispatchedPromise;
    activeAbort.abort();
    await expect(pendingWrite).rejects.toMatchObject({
      status: 504,
      details: { code: "svix_outcome_unknown" },
    });
    expect(dispatched).toBe(true);

    let upstreamCalls = 0;
    const strictClient = svixClient(AUTH_HEADERS, async () => {
      upstreamCalls++;
      return jsonResponse({});
    });
    const badCases: Array<[string, Record<string, unknown>]> = [
      ["svix_list_apps", { limit: 0 }],
      ["svix_list_apps", { extra: 1 }],
      ["svix_get_app", { appId: "../bad" }],
      ["svix_get_app", { appId: "." }],
      ["svix_get_app", { appId: ".." }],
      ["svix_get_app", { appId: "app_1", extra: 1 }],
      ["svix_list_endpoints", { appId: "" }],
      ["svix_list_endpoints", { appId: "app_1", extra: 1 }],
      ["svix_list_messages", { appId: "app_1", eventTypes: [] }],
      ["svix_list_messages", { appId: "app_1", extra: 1 }],
      ["svix_list_event_types", { limit: 500 }],
      ["svix_list_event_types", { extra: 1 }],
      ["svix_create_app", { name: "" }],
      ["svix_create_app", { name: "Demo", extra: 1 }],
      ["svix_create_message", { appId: "app_1", eventType: "", payload: {} }],
      ["svix_create_message", { appId: "app_1", eventType: "e", payload: {}, extra: 1 }],
    ];
    for (const [toolName, args] of badCases) {
      await expect(strictClient.invoke(toolName, args)).rejects.toMatchObject({
        status: 422,
        details: { code: "svix_invalid_arguments" },
      });
    }
    expect(upstreamCalls).toBe(0);
  });

  it("maps HTTP 401/403, 404, 422, 429, and 5xx provider failures without leaking the API token", async () => {
    for (const [httpStatus, expectedStatus, pattern] of [
      [401, 401, /rejected this API token/i],
      [403, 401, /rejected this API token/i],
      [404, 404, /could not find/i],
      [409, 422, /rejected the request/i],
      [422, 422, /rejected the request/i],
      [429, 429, /rate-limited/i],
      [500, 502, /HTTP 500/i],
    ] as const) {
      const errClient = svixClient(AUTH_HEADERS, async () =>
        new Response(JSON.stringify({ detail: `Leaked ${SECRET_KEY}` }), {
          status: httpStatus,
          headers: { "content-type": "application/json" },
        }),
      );
      let caught: unknown;
      try {
        await errClient.invoke("svix_list_apps", {});
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({ status: expectedStatus, details: { code: "svix_request_failed" } });
      expect((caught as Error).message).toMatch(pattern);
      expect((caught as Error).message).not.toContain(SECRET_KEY);
    }
  });
});
