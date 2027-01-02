import { describe, expect, it } from "vitest";
import { HttpError } from "../../../errors.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  DATAFORSEO_API_URL,
  DATAFORSEO_METHOD,
  DATAFORSEO_TOOLS,
  dataForSeoClient,
  dataForSeoRisk,
  isCurrentDataForSeoCatalogEntry,
  isDataForSeoConnection,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const TEST_LOGIN_PASS = "user@example.com:dfs_secret+pass=123";
const TEST_BASIC = Buffer.from(TEST_LOGIN_PASS, "utf8").toString("base64");

describe("DataForSEO REST connector", () => {
  it("matches only host-pinned DataForSEO connections and exposes current catalog parity", () => {
    const valid = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "dataforseo",
        connectionMethodKey: DATAFORSEO_METHOD,
        url: DATAFORSEO_API_URL,
      },
    };
    expect(isDataForSeoConnection(valid)).toBe(true);
    expect(restConnectorFor(valid)?.sourceTemplateKey).toBe("dataforseo");
    expect(
      isDataForSeoConnection({
        transport: "rest_api",
        config: { sourceTemplateKey: "dataforseo", connectionMethodKey: DATAFORSEO_METHOD, url: "https://evil.example.com" },
      }),
    ).toBe(false);
    expect(
      isDataForSeoConnection({
        transport: "mcp_remote",
        config: { sourceTemplateKey: "dataforseo", connectionMethodKey: DATAFORSEO_METHOD, url: DATAFORSEO_API_URL },
      }),
    ).toBe(false);

    expect(DATAFORSEO_TOOLS.map((tool) => tool.name)).toEqual([
      "dataforseo_get_account_info",
      "dataforseo_google_serp_live",
      "dataforseo_google_ads_search_volume",
      "dataforseo_domain_technologies",
    ]);

    for (const tool of DATAFORSEO_TOOLS) {
      const risk = dataForSeoRisk(tool.name);
      expect(
        isCurrentDataForSeoCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, risk),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(true);
    }
    expect(dataForSeoRisk("dataforseo_unknown")).toBe("destructive");
  });

  it("rewrites auth to Basic, executes zero-cost probe plus all 4 read tools with wire POST rewrites", async () => {
    const calls: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
    const client = dataForSeoClient({ Authorization: `Bearer ${TEST_LOGIN_PASS}` }, async (url, init) => {
      const headers = new Headers(init.headers);
      const body = typeof init.body === "string" ? JSON.parse(init.body) : null;
      calls.push({ url, method: init.method ?? "GET", auth: headers.get("authorization"), body });

      if (url === `${DATAFORSEO_API_URL}/v3/appendix/user_data`) {
        return jsonResponse({
          status_code: 20000,
          cost: 0,
          tasks: [
            {
              status_code: 20000,
              result: [
                {
                  login: "private@example.com",
                  timezone: "America/Chicago",
                  money: { total: 10, balance: 8.5, limits: { day: { total: 1000 } } },
                },
              ],
            },
          ],
        });
      }
      if (url === `${DATAFORSEO_API_URL}/v3/serp/google/organic/live/advanced` && init.method === "POST") {
        return jsonResponse({
          status_code: 20000,
          cost: 0.002,
          tasks: [
            {
              status_code: 20000,
              result: [
                {
                  keyword: "paperclip ai",
                  se_domain: "google.com",
                  se_results_count: 120000,
                  items: [
                    {
                      type: "organic",
                      rank_group: 1,
                      rank_absolute: 1,
                      domain: "paperclip.ing",
                      title: "Paperclip",
                      url: "https://paperclip.ing/",
                      description: "Open-source agent control plane",
                    },
                  ],
                },
              ],
            },
          ],
        });
      }
      if (url === `${DATAFORSEO_API_URL}/v3/keywords_data/google_ads/search_volume/live` && init.method === "POST") {
        return jsonResponse({
          status_code: 20000,
          cost: 0.05,
          tasks: [
            {
              status_code: 20000,
              result: [
                {
                  keyword: "ai agents",
                  search_volume: 49500,
                  competition: "HIGH",
                  competition_index: 78,
                  cpc: 3.45,
                  low_top_of_page_bid: 1.2,
                  high_top_of_page_bid: 6.8,
                },
              ],
            },
          ],
        });
      }
      if (url === `${DATAFORSEO_API_URL}/v3/domain_analytics/technologies/domain_technologies/live` && init.method === "POST") {
        return jsonResponse({
          status_code: 20000,
          cost: 0.01,
          tasks: [
            {
              status_code: 20000,
              result: [
                {
                  domain: "example.com",
                  title: "Example Domain",
                  description: "Example site",
                  country_iso_code: "US",
                  language_code: "en",
                  technologies: {
                    servers: { cdn: ["Cloudflare"], web_servers: ["Nginx"] },
                  },
                },
              ],
            },
          ],
        });
      }
      throw new Error(`Unexpected request: ${init.method} ${url}`);
    });

    expect(await client.probe()).toEqual({ ok: true, balance: 8.5, timezone: "America/Chicago" });
    const acct = await client.invoke("dataforseo_get_account_info", {});
    expect(acct).toEqual({ timezone: "America/Chicago", balance: 8.5, totalDeposited: 10, dailySpendLimit: 1000 });
    expect(JSON.stringify(acct)).not.toContain("private@example.com");

    expect(await client.invoke("dataforseo_google_serp_live", { keyword: "paperclip ai" })).toEqual({
      keyword: "paperclip ai",
      seDomain: "google.com",
      totalResultsCount: 120000,
      cost: 0.002,
      items: [
        {
          type: "organic",
          rankGroup: 1,
          rankAbsolute: 1,
          domain: "paperclip.ing",
          title: "Paperclip",
          url: "https://paperclip.ing/",
          description: "Open-source agent control plane",
        },
      ],
    });

    expect(await client.invoke("dataforseo_google_ads_search_volume", { keywords: ["ai agents"] })).toEqual({
      count: 1,
      cost: 0.05,
      results: [
        {
          keyword: "ai agents",
          searchVolume: 49500,
          competition: "HIGH",
          competitionIndex: 78,
          cpc: 3.45,
          lowTopOfPageBid: 1.2,
          highTopOfPageBid: 6.8,
        },
      ],
    });

    expect(await client.invoke("dataforseo_domain_technologies", { target: "Example.com" })).toEqual({
      domain: "example.com",
      title: "Example Domain",
      description: "Example site",
      countryIsoCode: "US",
      languageCode: "en",
      cost: 0.01,
      technologies: [
        { category: "servers/cdn", name: "Cloudflare" },
        { category: "servers/web_servers", name: "Nginx" },
      ],
    });

    expect(calls.every((call) => call.auth === `Basic ${TEST_BASIC}`)).toBe(true);
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `GET ${DATAFORSEO_API_URL}/v3/appendix/user_data`,
      `GET ${DATAFORSEO_API_URL}/v3/appendix/user_data`,
      `POST ${DATAFORSEO_API_URL}/v3/serp/google/organic/live/advanced`,
      `POST ${DATAFORSEO_API_URL}/v3/keywords_data/google_ads/search_volume/live`,
      `POST ${DATAFORSEO_API_URL}/v3/domain_analytics/technologies/domain_technologies/live`,
    ]);
    expect(calls[2]?.body).toEqual([
      { keyword: "paperclip ai", location_code: 2840, language_code: "en", device: "desktop", depth: 10 },
    ]);
  });

  it("rejects invalid and unknown-key arguments across all 4 tools with zero upstream calls", async () => {
    let calls = 0;
    const client = dataForSeoClient({ Authorization: `Bearer ${TEST_BASIC}` }, async () => {
      calls += 1;
      return jsonResponse({ status_code: 20000, tasks: [] });
    });

    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ["dataforseo_get_account_info", { extra: true }],
      ["dataforseo_google_serp_live", { keyword: "" }],
      ["dataforseo_google_serp_live", { keyword: "seo", depth: 0 }],
      ["dataforseo_google_serp_live", { keyword: "seo", languageCode: "english" }],
      ["dataforseo_google_serp_live", { keyword: "seo", extra: true }],
      ["dataforseo_google_ads_search_volume", { keywords: [] }],
      ["dataforseo_google_ads_search_volume", { keywords: ["seo"], extra: true }],
      ["dataforseo_domain_technologies", { target: "." }],
      ["dataforseo_domain_technologies", { target: ".." }],
      ["dataforseo_domain_technologies", { target: "https://example.com" }],
      ["dataforseo_domain_technologies", { target: "example.com", extra: true }],
    ];

    for (const [tool, params] of invalidCases) {
      await expect(client.invoke(tool, params)).rejects.toMatchObject({
        status: 422,
        details: { code: "dataforseo_arguments_invalid" },
      });
    }

    await expect(client.invoke("dataforseo_unknown", {})).rejects.toMatchObject({
      status: 404,
      details: { code: "dataforseo_tool_not_found" },
    });
    expect(calls).toBe(0);
  });

  it("validates malformed payloads, maps DataForSEO status codes, redacts raw and Basic credentials, enforces 4 MiB cap, and handles active aborts", async () => {
    const emptyObj = dataForSeoClient({ Authorization: `Bearer ${TEST_LOGIN_PASS}` }, async () => jsonResponse({}));
    await expect(emptyObj.probe()).rejects.toMatchObject({
      status: 502,
      details: { code: "dataforseo_invalid_response" },
    });

    const nullTask = dataForSeoClient({ Authorization: `Bearer ${TEST_LOGIN_PASS}` }, async () =>
      jsonResponse({ status_code: 20000, tasks: [null] }),
    );
    await expect(nullTask.invoke("dataforseo_get_account_info", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "dataforseo_invalid_response" },
    });

    const leakySuccess = dataForSeoClient({ Authorization: `Bearer ${TEST_LOGIN_PASS}` }, async () =>
      jsonResponse({
        status_code: 20000,
        tasks: [
          {
            status_code: 20000,
            result: [{ timezone: `raw ${TEST_LOGIN_PASS} basic ${TEST_BASIC}`, money: { balance: 1 } }],
          },
        ],
      }),
    );
    const sanitized = JSON.stringify(await leakySuccess.invoke("dataforseo_get_account_info", {}));
    expect(sanitized).not.toContain(TEST_LOGIN_PASS);
    expect(sanitized).not.toContain(TEST_BASIC);

    for (const [dfsCode, expectedStatus, expectedCode] of [
      [40100, 401, "dataforseo_unauthorized"],
      [40104, 403, "dataforseo_forbidden"],
      [40202, 429, "dataforseo_rate_limited"],
      [40501, 422, "dataforseo_arguments_invalid"],
    ] as const) {
      const apiErr = dataForSeoClient({ Authorization: `Bearer ${TEST_LOGIN_PASS}` }, async () =>
        jsonResponse({ status_code: dfsCode, status_message: `Failed ${TEST_LOGIN_PASS} ${TEST_BASIC}` }, 200),
      );
      const err = await apiErr.invoke("dataforseo_get_account_info", {}).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(HttpError);
      if (!(err instanceof HttpError)) throw new Error("Expected HttpError");
      expect(err.status).toBe(expectedStatus);
      expect(err.details).toMatchObject({ code: expectedCode });
      expect(err.message).not.toContain(TEST_LOGIN_PASS);
      expect(err.message).not.toContain(TEST_BASIC);
    }

    for (const [status, expectedStatus, expectedCode] of [
      [401, 401, "dataforseo_unauthorized"],
      [403, 403, "dataforseo_forbidden"],
      [404, 404, "dataforseo_not_found"],
      [429, 429, "dataforseo_rate_limited"],
      [500, 502, "dataforseo_request_failed"],
    ] as const) {
      const failing = dataForSeoClient({ Authorization: `Bearer ${TEST_LOGIN_PASS}` }, async () =>
        jsonResponse({ status_message: `Rejected ${TEST_BASIC}` }, status),
      );
      const err = await failing.invoke("dataforseo_get_account_info", {}).catch((thrown: unknown) => thrown);
      expect(err).toBeInstanceOf(HttpError);
      if (!(err instanceof HttpError)) throw new Error("Expected HttpError");
      expect(err.status).toBe(expectedStatus);
      expect(err.details).toMatchObject({ code: expectedCode });
      expect(err.message).not.toContain(TEST_BASIC);
    }

    const huge = dataForSeoClient(
      { Authorization: `Bearer ${TEST_BASIC}` },
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(4 * 1024 * 1024 + 64));
              controller.close();
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    await expect(huge.invoke("dataforseo_get_account_info", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "dataforseo_output_limit" },
    });

    const controller = new AbortController();
    let markDispatched!: () => void;
    const dispatchedPromise = new Promise<void>((resolve) => {
      markDispatched = resolve;
    });
    let signalAborted = false;
    const slow = dataForSeoClient(
      { Authorization: `Bearer ${TEST_BASIC}` },
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            signalAborted = true;
            reject(init.signal?.reason ?? new Error("aborted"));
          });
          markDispatched();
        }),
      controller.signal,
      Date.now() + 5_000,
    );
    const pending = slow.invoke("dataforseo_get_account_info", {});
    await dispatchedPromise;
    controller.abort(new DOMException("timeout", "TimeoutError"));
    await expect(pending).rejects.toMatchObject({
      status: 504,
      details: { code: "dataforseo_deadline_exceeded" },
    });
    expect(signalAborted).toBe(true);
  });
});
