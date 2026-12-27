import { describe, expect, it } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import {
  SCRAPINGANT_DEFAULT_URL,
  SCRAPINGANT_METHOD,
  SCRAPINGANT_TOOLS,
  isCurrentScrapingAntCatalogEntry,
  isScrapingAntConnection,
  scrapingantClient,
  scrapingantRisk,
} from "./index.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

const API_KEY = "sa_live_key+abc/123";
const HEADERS = { Authorization: `Bearer ${API_KEY}` };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("ScrapingAnt Track B REST connector", () => {
  it("matches restConnectorFor and exposes 4 read-only tools with accurate annotations and hashes", () => {
    const conn = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "scrapingant",
        connectionMethodKey: SCRAPINGANT_METHOD,
        url: SCRAPINGANT_DEFAULT_URL,
      },
    };
    expect(isScrapingAntConnection(conn)).toBe(true);
    expect(isScrapingAntConnection({
      transport: "rest_api",
      config: { sourceTemplateKey: "scrapingant", connectionMethodKey: SCRAPINGANT_METHOD, url: `${SCRAPINGANT_DEFAULT_URL}/` },
    })).toBe(true);
    expect(isScrapingAntConnection({
      transport: "rest_api",
      config: { sourceTemplateKey: "scrapingant", connectionMethodKey: SCRAPINGANT_METHOD, url: "https://evil.example.com/v2" },
    })).toBe(false);

    const registered = restConnectorFor(conn);
    expect(registered?.sourceTemplateKey).toBe("scrapingant");
    expect(SCRAPINGANT_TOOLS.map((t) => t.name)).toEqual([
      "scrapingant_get_usage",
      "scrapingant_scrape_markdown",
      "scrapingant_scrape_extended",
      "scrapingant_extract_data",
    ]);

    for (const tool of SCRAPINGANT_TOOLS) {
      expect(scrapingantRisk(tool.name)).toBe("read");
      expect(tool.annotations).toEqual({ readOnlyHint: true, destructiveHint: false });
      expect(
        isCurrentScrapingAntCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, "read"),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: "read",
        }),
      ).toBe(true);
      expect(
        isCurrentScrapingAntCatalogEntry({
          toolName: tool.name,
          versionHash: "stale-hash",
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: "read",
        }),
      ).toBe(false);
    }
  });

  it("executes probe and all 4 tools with x-api-key, stripped Authorization, cookie omission, and raw+encoded secret redaction", async () => {
    const calls: Array<{ method: string; url: string; auth: string | null; xApiKey: string | null }> = [];
    const client = scrapingantClient(HEADERS, async (url, init) => {
      const h = new Headers(init.headers);
      calls.push({
        method: init.method ?? "GET",
        url,
        auth: h.get("authorization"),
        xApiKey: h.get("x-api-key"),
      });
      const u = new URL(url);
      if (u.pathname.endsWith("/usage")) {
        return jsonResponse({
          plan_name: "Free",
          plan_total_credits: 10000,
          remained_credits: 9990,
          start_date: "2026-12-13T18:00:00",
          end_date: "2027-01-12T18:00:00",
        });
      }
      if (u.pathname.endsWith("/markdown")) {
        return jsonResponse({
          url: "https://example.com",
          markdown: `Hello ${API_KEY} and ${encodeURIComponent(API_KEY)}`,
        });
      }
      if (u.pathname.endsWith("/extended")) {
        return jsonResponse({
          status_code: 200,
          html: "<p>ok</p>",
          text: "a".repeat(600),
          cookies: [{ name: "session", value: "secret_cookie_val" }],
        });
      }
      if (u.pathname.endsWith("/extract")) {
        return jsonResponse({ title: "Example Domain", price: "$0" });
      }
      return jsonResponse({}, 404);
    });

    expect(await client.probe()).toMatchObject({ ok: true, planName: "Free", remainedCredits: 9990 });
    expect(await client.invoke("scrapingant_get_usage", {})).toMatchObject({ planName: "Free", planTotalCredits: 10000 });

    const md = await client.invoke("scrapingant_scrape_markdown", {
      url: "https://example.com",
      browser: false,
      proxyCountry: "us",
    }) as { markdown: string; truncated: boolean };
    expect(md.markdown).not.toContain(API_KEY);
    expect(md.markdown).not.toContain(encodeURIComponent(API_KEY));
    expect(md.truncated).toBe(false);

    const ext = await client.invoke("scrapingant_scrape_extended", {
      url: "https://example.com",
      browser: false,
      maxHtmlChars: 500,
    }) as { statusCode: number; html: string; text: string; truncated: boolean; cookiesCount: number };
    expect(ext.statusCode).toBe(200);
    expect(ext.html).toBe("<p>ok</p>");
    expect(ext.text.length).toBe(500);
    expect(ext.truncated).toBe(true);
    expect(ext.cookiesCount).toBe(1);
    expect(JSON.stringify(ext)).not.toContain("secret_cookie_val");

    const extracted = await client.invoke("scrapingant_extract_data", {
      url: "https://example.com",
      extractProperties: ["title", "price"],
      browser: false,
    }) as unknown as { data: { title: string; price: string } };
    expect(extracted.data).toEqual({ title: "Example Domain", price: "$0" });

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "GET https://api.scrapingant.com/v2/usage",
      "GET https://api.scrapingant.com/v2/usage",
      "GET https://api.scrapingant.com/v2/markdown?url=https%3A%2F%2Fexample.com&browser=false&proxy_country=US",
      "GET https://api.scrapingant.com/v2/extended?url=https%3A%2F%2Fexample.com&browser=false",
      "GET https://api.scrapingant.com/v2/extract?url=https%3A%2F%2Fexample.com&extract_properties=title%2Cprice&browser=false",
    ]);

    for (const c of calls) {
      expect(c.auth).toBeNull();
      expect(c.xApiKey).toBe(API_KEY);
    }
  });

  it("blocks private/loopback/IPv4-mapped SSRF URLs and invalid inputs with 0 calls, and enforces payload/error/4 MiB guards", async () => {
    let calls = 0;
    const guardClient = scrapingantClient(HEADERS, async () => {
      calls += 1;
      return jsonResponse({});
    });

    const badCases: Array<[string, Record<string, unknown>]> = [
      ["scrapingant_scrape_markdown", { url: "http://127.0.0.1/admin" }],
      ["scrapingant_scrape_markdown", { url: "http://169.254.169.254/latest/meta-data" }],
      ["scrapingant_scrape_markdown", { url: "http://[::1]/" }],
      ["scrapingant_scrape_markdown", { url: "http://[::ffff:7f00:1]/" }],
      ["scrapingant_scrape_markdown", { url: "http://localhost:3111/" }],
      ["scrapingant_scrape_markdown", { url: "http://localhost./" }],
      ["scrapingant_scrape_markdown", { url: "http://service.internal/secret" }],
      ["scrapingant_scrape_markdown", { url: "http://service.internal./secret" }],
      ["scrapingant_scrape_markdown", { url: "https://user:pass@example.com/" }],
      ["scrapingant_scrape_markdown", { url: "file:///etc/passwd" }],
      ["scrapingant_scrape_extended", { url: "https://example.com", maxHtmlChars: 10 }],
      ["scrapingant_extract_data", { url: "https://example.com", extractProperties: [] }],
      ["scrapingant_get_usage", { extra: true }],
    ];
    for (const [tool, params] of badCases) {
      await expect(guardClient.invoke(tool, params)).rejects.toMatchObject({
        status: 422,
        details: { code: "scrapingant_invalid_arguments" },
      });
    }
    expect(calls).toBe(0);

    await expect(guardClient.probe()).rejects.toMatchObject({ status: 502, details: { code: "scrapingant_invalid_response" } });
    await expect(guardClient.invoke("scrapingant_scrape_markdown", { url: "https://example.com" })).rejects.toMatchObject({
      status: 502,
      details: { code: "scrapingant_invalid_response" },
    });
    await expect(guardClient.invoke("scrapingant_extract_data", { url: "https://example.com", extractProperties: ["title"] })).rejects.toMatchObject({
      status: 502,
      details: { code: "scrapingant_invalid_response" },
    });

    const authClient = scrapingantClient(HEADERS, async () => jsonResponse({ detail: "Invalid key" }, 401));
    await expect(authClient.probe()).rejects.toMatchObject({ status: 401, details: { code: "scrapingant_auth_failed" } });

    const rateClient = scrapingantClient(HEADERS, async () => jsonResponse({ detail: "Too many requests" }, 429));
    await expect(rateClient.invoke("scrapingant_get_usage", {})).rejects.toMatchObject({
      status: 429,
      details: { code: "scrapingant_rate_limited" },
    });

    const hugeClient = scrapingantClient(HEADERS, async () =>
      new Response("x".repeat(4 * 1024 * 1024 + 128), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await expect(hugeClient.invoke("scrapingant_get_usage", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "scrapingant_response_too_large" },
    });
  });
});
