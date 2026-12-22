import { describe, expect, it } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import {
  SCRAPINGBEE_API_URL,
  SCRAPINGBEE_METHOD,
  SCRAPINGBEE_TOOLS,
  isCurrentScrapingbeeCatalogEntry,
  scrapingbeeClient,
  scrapingbeeRisk,
} from "./index.js";

const SECRET = "scrapingbee_secret_key_for_unit_tests_1234";
const AUTH_HEADERS = { Authorization: `Bearer ${SECRET}` };

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("ScrapingBee Track B REST connector", () => {
  it("registers in restConnectorFor with exact and trailing-slash URLs and exposes valid tool contracts", () => {
    for (const url of [SCRAPINGBEE_API_URL, `${SCRAPINGBEE_API_URL}/`]) {
      const connector = restConnectorFor({
        transport: "rest_api",
        config: { sourceTemplateKey: "scrapingbee", connectionMethodKey: SCRAPINGBEE_METHOD, url },
      });
      expect(connector?.sourceTemplateKey).toBe("scrapingbee");
      expect(connector?.tools).toHaveLength(4);
    }

    expect(restConnectorFor({
      transport: "rest_api",
      config: { sourceTemplateKey: "scrapingbee", connectionMethodKey: SCRAPINGBEE_METHOD, url: "https://evil.example.com" },
    })).toBeUndefined();

    for (const tool of SCRAPINGBEE_TOOLS) {
      expect(tool.inputSchema.type).toBe("object");
      expect(scrapingbeeRisk(tool.name)).toBe("read");
      expect(isCurrentScrapingbeeCatalogEntry({
        toolName: tool.name,
        versionHash: descriptorHash(tool, scrapingbeeRisk(tool.name)),
        schemaHash: stableHash(tool.inputSchema),
        riskLevel: scrapingbeeRisk(tool.name),
      })).toBe(true);
    }
    expect(scrapingbeeRisk("scrapingbee_unknown")).toBe("destructive");
  });

  it("rewrites Authorization Bearer to api_key query param without sending Authorization and exercises probe + all 4 tools", async () => {
    const calls: Array<{ url: URL; method: string; auth: string | null }> = [];
    const client = scrapingbeeClient(AUTH_HEADERS, async (url, init) => {
      const parsed = new URL(url);
      const h = new Headers(init.headers);
      calls.push({ url: parsed, method: init.method ?? "GET", auth: h.get("Authorization") });

      if (parsed.pathname === "/api/v1/usage") {
        return jsonResponse({ max_api_credit: 1000, used_api_credit: 5, max_concurrency: 5, current_concurrency: 0, renewal_subscription_date: "2026-12-28T00:00:00", extra: SECRET });
      }
      if (parsed.pathname === "/api/v1/store/google") {
        return jsonResponse({ meta_data: { url: "https://google.com" }, organic_results: [{ title: "Paperclip", url: "https://paperclip.ing", position: 1 }] });
      }
      if (parsed.searchParams.has("extract_rules")) {
        return jsonResponse({ body: { heading: "Example Domain" }, "resolved-url": "https://example.com/", "initial-status-code": 200, cost: 1, cookies: [{ name: "sid", value: "secret" }] });
      }
      return jsonResponse({ body: `# Example ${SECRET}`, "resolved-url": "https://example.com/", "initial-status-code": 200, cost: 1, cookies: [{ name: "sid", value: "secret" }] });
    });

    expect(await client.probe()).toEqual({
      max_api_credit: 1000,
      used_api_credit: 5,
      max_concurrency: 5,
      current_concurrency: 0,
      renewal_subscription_date: "2026-12-28T00:00:00",
    });
    expect(await client.invoke("scrapingbee_get_usage", {})).toMatchObject({ max_api_credit: 1000 });

    const scraped = await client.invoke("scrapingbee_scrape_url", { url: "https://example.com", format: "markdown", renderJs: false }) as Record<string, unknown>;
    expect(String(scraped.body)).not.toContain(SECRET);
    expect(String(scraped.body)).toContain("[REDACTED]");
    expect(scraped).not.toHaveProperty("cookies");

    const extracted = await client.invoke("scrapingbee_extract_url", { url: "https://example.com", extractRules: { heading: "h1" } });
    expect(extracted).toMatchObject({ extracted: { heading: "Example Domain" }, statusCode: 200 });

    const google = await client.invoke("scrapingbee_google_search", { search: "paperclip ai", countryCode: "us", nbResults: 2 });
    expect(google).toMatchObject({ organic_results: [{ title: "Paperclip" }] });

    expect(calls).toHaveLength(5);
    for (const c of calls) {
      expect(c.url.searchParams.get("api_key")).toBe(SECRET);
      expect(c.auth).toBeNull();
    }
    expect(calls[2]?.url.searchParams.get("json_response")).toBe("true");
    expect(calls[2]?.url.searchParams.get("return_page_markdown")).toBe("true");
    expect(calls[3]?.url.searchParams.get("extract_rules")).toBe(JSON.stringify({ heading: "h1" }));
    expect(calls[4]?.url.searchParams.get("search")).toBe("paperclip ai");
  });

  it("rejects invalid inputs with 0 upstream calls, HTTP errors, invalid payloads, 4 MiB responses, and mid-flight abort", async () => {
    expect(() => scrapingbeeClient({}, async () => jsonResponse({}))).toThrow(/Reconnect ScrapingBee/);

    let upstreamCalls = 0;
    const client = scrapingbeeClient(AUTH_HEADERS, async () => {
      upstreamCalls++;
      return jsonResponse({ message: "Unauthorized" }, 401);
    });

    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ["scrapingbee_get_usage", { extra: 1 }],
      ["scrapingbee_scrape_url", { url: "ftp://example.com" }],
      ["scrapingbee_extract_url", { url: "https://example.com", extractRules: {} }],
      ["scrapingbee_google_search", { search: "", nbResults: 5 }],
    ];
    for (const [tool, params] of invalidCases) {
      await expect(client.invoke(tool, params)).rejects.toMatchObject({ status: 422 });
    }
    expect(upstreamCalls).toBe(0);
    await expect(client.probe()).rejects.toMatchObject({ status: 401 });

    const malformed = scrapingbeeClient(AUTH_HEADERS, async () => jsonResponse({ message: "Unavailable" }, 200));
    await expect(malformed.invoke("scrapingbee_google_search", { search: "test" })).rejects.toMatchObject({
      status: 502,
      details: { code: "scrapingbee_invalid_response" },
    });

    const oversized = scrapingbeeClient(AUTH_HEADERS, async () =>
      new Response("x".repeat(4 * 1024 * 1024 + 1024), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    await expect(oversized.invoke("scrapingbee_scrape_url", { url: "https://example.com" })).rejects.toMatchObject({
      status: 502,
      details: { code: "scrapingbee_output_limit" },
    });

    const controller = new AbortController();
    const aborting = scrapingbeeClient(
      AUTH_HEADERS,
      async (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
          controller.abort();
        }),
      controller.signal,
    );
    await expect(aborting.invoke("scrapingbee_scrape_url", { url: "https://example.com" })).rejects.toMatchObject({
      status: 504,
      details: { code: "scrapingbee_deadline_exceeded" },
    });
  });
});
