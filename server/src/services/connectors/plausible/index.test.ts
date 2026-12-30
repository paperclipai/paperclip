import { describe, expect, it } from "vitest";
import { HttpError } from "../../../errors.js";
import { restConnectorFor } from "../rest-registry.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import {
  PLAUSIBLE_API_BASE_URL,
  PLAUSIBLE_MAX_RESPONSE_BYTES,
  PLAUSIBLE_METHOD,
  PLAUSIBLE_TOOLS,
  isCurrentPlausibleCatalogEntry,
  isPlausibleConnection,
  plausibleClient,
  plausibleRisk,
} from "./index.js";

const SECRET_TOKEN = "plausible_secret_token_9876543210";
const SITE_ID = "paperclip-sandbox.example.com";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("plausible reviewed REST connector", () => {
  it("matches connection shapes, registry lookup, risk levels, and catalog hashes", () => {
    expect(
      isPlausibleConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "plausible",
          connectionMethodKey: PLAUSIBLE_METHOD,
          url: PLAUSIBLE_API_BASE_URL,
        },
      }),
    ).toBe(true);
    expect(
      isPlausibleConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "plausible",
          methodKey: PLAUSIBLE_METHOD,
          serverUrl: `${PLAUSIBLE_API_BASE_URL}/`,
        },
      }),
    ).toBe(true);
    expect(
      isPlausibleConnection({
        transport: "mcp",
        config: {
          sourceTemplateKey: "plausible",
          connectionMethodKey: PLAUSIBLE_METHOD,
          url: PLAUSIBLE_API_BASE_URL,
        },
      }),
    ).toBe(false);
    expect(
      isPlausibleConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "plausible",
          connectionMethodKey: PLAUSIBLE_METHOD,
          url: "https://evil.example.com/api/v1/stats",
        },
      }),
    ).toBe(false);

    const registered = restConnectorFor({
      transport: "rest_api",
      config: {
        sourceTemplateKey: "plausible",
        connectionMethodKey: PLAUSIBLE_METHOD,
        url: PLAUSIBLE_API_BASE_URL,
        methodConfig: { siteId: SITE_ID },
      },
    });
    expect(registered?.sourceTemplateKey).toBe("plausible");
    expect(registered?.tools.map((t) => t.name)).toEqual([
      "plausible_get_realtime_visitors",
      "plausible_get_aggregate",
      "plausible_get_timeseries",
      "plausible_get_breakdown",
    ]);

    for (const tool of PLAUSIBLE_TOOLS) {
      const risk = plausibleRisk(tool.name);
      expect(risk).toBe("read");
      const hash = descriptorHash(tool, risk);
      const schemaHash = stableHash(tool.inputSchema);
      expect(
        isCurrentPlausibleCatalogEntry({
          toolName: tool.name,
          versionHash: hash,
          schemaHash,
          riskLevel: risk,
        }),
      ).toBe(true);
      expect(
        isCurrentPlausibleCatalogEntry({
          toolName: tool.name,
          versionHash: "stale",
          schemaHash,
          riskLevel: risk,
        }),
      ).toBe(false);
    }
  });

  it("pins site_id on all requests, executes probe and all 4 read tools with Bearer auth, and redacts secrets", async () => {
    const calls: Array<{ url: string; auth: string | null }> = [];
    const client = plausibleClient(
      { Authorization: `Bearer ${SECRET_TOKEN}` },
      async (url, init) => {
        const headers = new Headers(init.headers);
        calls.push({ url, auth: headers.get("authorization") });
        const parsed = new URL(url);
        expect(parsed.searchParams.get("site_id")).toBe(SITE_ID);

        if (parsed.pathname === "/api/v1/stats/realtime/visitors") {
          return jsonResponse(7);
        }
        if (parsed.pathname === "/api/v1/stats/aggregate") {
          expect(parsed.searchParams.get("period")).toBe("7d");
          expect(parsed.searchParams.get("metrics")).toBe("visitors,pageviews");
          expect(parsed.searchParams.get("compare")).toBe("previous_period");
          return jsonResponse({
            results: {
              visitors: { value: 120, change: 15 },
              pageviews: { value: 340, change: -5 },
            },
          });
        }
        if (parsed.pathname === "/api/v1/stats/timeseries") {
          expect(parsed.searchParams.get("interval")).toBe("date");
          return jsonResponse({
            results: [
              { date: "2026-12-12", visitors: 50, pageviews: 110 },
              { date: "2026-12-13", visitors: 70, pageviews: 230 },
            ],
          });
        }
        if (parsed.pathname === "/api/v1/stats/breakdown") {
          expect(parsed.searchParams.get("property")).toBe("event:page");
          expect(parsed.searchParams.get("limit")).toBe("5");
          expect(parsed.searchParams.get("page")).toBe("1");
          return jsonResponse({
            results: [
              { page: `/pricing?token=${SECRET_TOKEN}`, visitors: 42, pageviews: 88 },
            ],
          });
        }
        return jsonResponse({}, 404);
      },
      SITE_ID,
    );

    expect(await client.probe()).toEqual({
      ok: true,
      workspaceLabel: SITE_ID,
      details: { realtimeVisitors: 7 },
    });

    expect(await client.invoke("plausible_get_realtime_visitors", {})).toEqual({
      siteId: SITE_ID,
      realtimeVisitors: 7,
    });

    const agg = (await client.invoke("plausible_get_aggregate", {
      period: "7d",
      metrics: ["visitors", "pageviews"],
      compare: "previous_period",
    })) as { results: Record<string, { value: number; change: number }> };
    expect(agg.results.visitors).toEqual({ value: 120, change: 15 });

    const ts = (await client.invoke("plausible_get_timeseries", {
      period: "7d",
      metrics: ["visitors", "pageviews"],
      interval: "date",
    })) as { count: number; series: Array<Record<string, unknown>> };
    expect(ts.count).toBe(2);

    const bd = (await client.invoke("plausible_get_breakdown", {
      property: "event:page",
      period: "7d",
      limit: 5,
      page: 1,
    })) as { count: number; results: Array<Record<string, unknown>> };
    expect(bd.count).toBe(1);
    expect(String(bd.results[0]?.page)).not.toContain(SECRET_TOKEN);

    expect(calls.every((c) => c.auth === `Bearer ${SECRET_TOKEN}`)).toBe(true);
  });

  it("rejects invalid siteId, invalid inputs, and unknown keys with zero network calls", async () => {
    let calls = 0;
    const req = async () => {
      calls += 1;
      return jsonResponse({});
    };

    expect(() => plausibleClient({ Authorization: `Bearer ${SECRET_TOKEN}` }, req, "")).toThrow(HttpError);
    expect(() => plausibleClient({}, req, SITE_ID)).toThrow(HttpError);

    const client = plausibleClient({ Authorization: `Bearer ${SECRET_TOKEN}` }, req, SITE_ID);
    const invalidCases: Array<[string, unknown]> = [
      ["plausible_get_realtime_visitors", { extra: true }],
      ["plausible_get_aggregate", { period: "custom" }],
      ["plausible_get_aggregate", { period: "custom", date: "2026-12-13" }],
      ["plausible_get_aggregate", { date: "2026-02-30" }],
      ["plausible_get_aggregate", { date: "2026-12-13,2026-12-01" }],
      ["plausible_get_aggregate", { unknown: 1 }],
      ["plausible_get_timeseries", { interval: "week" }],
      ["plausible_get_breakdown", { property: "invalid:prop" }],
      ["plausible_get_breakdown", { property: "event:page", limit: 0 }],
      ["plausible_get_breakdown", { property: "event:page", page: 0 }],
    ];

    for (const [toolName, args] of invalidCases) {
      await expect(client.invoke(toolName, args)).rejects.toMatchObject({
        status: 422,
        details: { code: "plausible_invalid_arguments" },
      });
    }
    await expect(client.invoke("plausible_unknown", {})).rejects.toMatchObject({
      status: 404,
      details: { code: "plausible_unknown_tool" },
    });
    expect(calls).toBe(0);
  });

  it("rejects empty/malformed payloads, maps HTTP errors, enforces 4 MiB cap, and propagates active abort", async () => {
    const emptyClient = plausibleClient(
      { Authorization: `Bearer ${SECRET_TOKEN}` },
      async () => jsonResponse({}),
      SITE_ID,
    );
    await expect(emptyClient.probe()).rejects.toMatchObject({
      status: 502,
      details: { code: "plausible_invalid_response" },
    });
    await expect(emptyClient.invoke("plausible_get_realtime_visitors", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "plausible_invalid_response" },
    });
    await expect(emptyClient.invoke("plausible_get_aggregate", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "plausible_invalid_response" },
    });
    await expect(emptyClient.invoke("plausible_get_timeseries", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "plausible_invalid_response" },
    });
    await expect(
      emptyClient.invoke("plausible_get_breakdown", { property: "event:page" }),
    ).rejects.toMatchObject({
      status: 502,
      details: { code: "plausible_invalid_response" },
    });

    const statusCases: Array<[number, number, string]> = [
      [401, 401, "plausible_auth_failed"],
      [403, 403, "plausible_permission_denied"],
      [404, 404, "plausible_not_found"],
      [429, 429, "plausible_rate_limited"],
      [500, 502, "plausible_upstream_failed"],
    ];
    for (const [upstreamStatus, expectedStatus, expectedCode] of statusCases) {
      const errClient = plausibleClient(
        { Authorization: `Bearer ${SECRET_TOKEN}` },
        async () => jsonResponse({ error: "fail" }, upstreamStatus),
        SITE_ID,
      );
      await expect(errClient.invoke("plausible_get_aggregate", {})).rejects.toMatchObject({
        status: expectedStatus,
        details: { code: expectedCode },
      });
    }

    const oversized = "x".repeat(PLAUSIBLE_MAX_RESPONSE_BYTES + 1024);
    const largeClient = plausibleClient(
      { Authorization: `Bearer ${SECRET_TOKEN}` },
      async () => new Response(oversized, { status: 200, headers: { "content-type": "application/json" } }),
      SITE_ID,
    );
    await expect(largeClient.invoke("plausible_get_timeseries", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "plausible_response_too_large" },
    });

    const abortController = new AbortController();
    const abortClient = plausibleClient(
      { Authorization: `Bearer ${SECRET_TOKEN}` },
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
            once: true,
          });
          abortController.abort();
        }),
      SITE_ID,
      abortController.signal,
    );
    await expect(abortClient.invoke("plausible_get_aggregate", {})).rejects.toMatchObject({
      status: 504,
      details: { code: "plausible_deadline_exceeded" },
    });
  });
});
