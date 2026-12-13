import { describe, expect, it } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import {
  SERPER_API_URL,
  SERPER_METHOD,
  SERPER_TOOLS,
  isCurrentSerperCatalogEntry,
  serperClient,
  serperRisk,
} from "./index.js";

const SECRET = "serper_secret_key_for_unit_tests_123456";
const AUTH_HEADERS = { Authorization: `Bearer ${SECRET}` };

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Serper Track B REST connector", () => {
  it("registers in restConnectorFor with exact and trailing-slash URLs and exposes valid tool contracts", () => {
    for (const url of [SERPER_API_URL, `${SERPER_API_URL}/`]) {
      const connector = restConnectorFor({
        transport: "rest_api",
        config: { sourceTemplateKey: "serper", connectionMethodKey: SERPER_METHOD, url },
      });
      expect(connector?.sourceTemplateKey).toBe("serper");
      expect(connector?.tools).toHaveLength(7);
    }

    expect(restConnectorFor({
      transport: "rest_api",
      config: { sourceTemplateKey: "serper", connectionMethodKey: SERPER_METHOD, url: "https://evil.example.com" },
    })).toBeUndefined();

    for (const tool of SERPER_TOOLS) {
      expect(tool.inputSchema.type).toBe("object");
      expect(serperRisk(tool.name)).toBe("read");
      expect(isCurrentSerperCatalogEntry({
        toolName: tool.name,
        versionHash: descriptorHash(tool, serperRisk(tool.name)),
        schemaHash: stableHash(tool.inputSchema),
        riskLevel: serperRisk(tool.name),
      })).toBe(true);
    }
    expect(serperRisk("serper_unknown")).toBe("destructive");
  });

  it("rewrites Authorization Bearer to X-API-KEY on the wire and exercises probe + all 7 tools", async () => {
    const calls: Array<{ url: string; method: string; apiKey: string | null; auth: string | null; body: unknown }> = [];
    const client = serperClient(AUTH_HEADERS, async (url, init) => {
      const h = new Headers(init.headers);
      calls.push({
        url,
        method: init.method ?? "GET",
        apiKey: h.get("X-API-KEY"),
        auth: h.get("Authorization"),
        body: init.body ? JSON.parse(String(init.body)) : undefined,
      });
      if (url === `${SERPER_API_URL}/account`) return jsonResponse({ balance: 2499, rateLimit: 5, extraSecret: SECRET });
      if (url === `${SERPER_API_URL}/search`) {
        return jsonResponse({
          searchParameters: { q: "paperclip", gl: "us", num: 2, type: "search", engine: "google" },
          credits: 1,
          organic: [{ title: "Paperclip", link: "https://paperclip.ing", snippet: `echo ${SECRET}`, position: 1 }],
          peopleAlsoAsk: [{ question: "What is Paperclip?", snippet: "Control plane", title: "Paperclip", link: "https://paperclip.ing" }],
          relatedSearches: [{ query: "paperclip ai" }],
        });
      }
      if (url === `${SERPER_API_URL}/news`) {
        return jsonResponse({ searchParameters: { q: "ai", type: "news" }, news: [{ title: "Headline", link: "https://news.example", source: "Tech", position: 1 }] });
      }
      if (url === `${SERPER_API_URL}/images`) {
        return jsonResponse({ searchParameters: { q: "cat", type: "images" }, images: [{ title: "Cat", imageUrl: "https://img.example/cat.png", position: 1 }] });
      }
      if (url === `${SERPER_API_URL}/places`) {
        return jsonResponse({ searchParameters: { q: "coffee", type: "places" }, places: [{ title: "Cafe", address: "123 Main", rating: 4.8, position: 1 }] });
      }
      if (url === `${SERPER_API_URL}/scholar`) {
        return jsonResponse({ searchParameters: { q: "llm", type: "scholar" }, organic: [{ title: "Attention", link: "https://arxiv.org/1", year: 2017, citedBy: 100 }] });
      }
      if (url === `${SERPER_API_URL}/shopping`) {
        return jsonResponse({ searchParameters: { q: "keyboard", type: "shopping" }, shopping: [{ title: "Mech KB", price: "$99", source: "Shop", position: 1 }] });
      }
      return jsonResponse({ error: "unexpected" }, 404);
    });

    const probed = await client.probe();
    expect(probed).toEqual({ balance: 2499, rateLimit: 5 });

    const account = await client.invoke("serper_get_account", {});
    expect(account).toEqual({ balance: 2499, rateLimit: 5 });

    const search = await client.invoke("serper_search", { q: "paperclip", gl: "us", num: 2 }) as { organic: Array<{ snippet: string }> };
    expect(search.organic[0]?.snippet).not.toContain(SECRET);
    expect(search.organic[0]?.snippet).toContain("[REDACTED]");

    expect(await client.invoke("serper_news", { q: "ai", tbs: "qdr:d" })).toMatchObject({ news: [{ title: "Headline" }] });
    expect(await client.invoke("serper_images", { q: "cat", num: 5 })).toMatchObject({ images: [{ title: "Cat" }] });
    expect(await client.invoke("serper_places", { q: "coffee", location: "Austin, TX" })).toMatchObject({ places: [{ title: "Cafe" }] });
    expect(await client.invoke("serper_scholar", { q: "llm", hl: "en" })).toMatchObject({ organic: [{ title: "Attention" }] });
    expect(await client.invoke("serper_shopping", { q: "keyboard", gl: "us" })).toMatchObject({ shopping: [{ title: "Mech KB" }] });

    expect(calls).toHaveLength(8);
    for (const c of calls) {
      expect(c.apiKey).toBe(SECRET);
      expect(c.auth).toBeNull();
    }
    expect(calls[0]).toMatchObject({ url: `${SERPER_API_URL}/account`, method: "GET" });
    expect(calls[2]).toMatchObject({ url: `${SERPER_API_URL}/search`, method: "POST", body: { q: "paperclip", gl: "us", num: 2 } });
    expect(calls[3]).toMatchObject({ url: `${SERPER_API_URL}/news`, method: "POST", body: { q: "ai", tbs: "qdr:d" } });
    expect(calls[4]).toMatchObject({ url: `${SERPER_API_URL}/images`, method: "POST", body: { q: "cat", num: 5 } });
    expect(calls[5]).toMatchObject({ url: `${SERPER_API_URL}/places`, method: "POST", body: { q: "coffee", location: "Austin, TX" } });
    expect(calls[6]).toMatchObject({ url: `${SERPER_API_URL}/scholar`, method: "POST", body: { q: "llm", hl: "en" } });
    expect(calls[7]).toMatchObject({ url: `${SERPER_API_URL}/shopping`, method: "POST", body: { q: "keyboard", gl: "us" } });
  });

  it("rejects invalid arguments, missing credentials, HTTP errors, 4 MiB responses, and mid-flight abort", async () => {
    expect(() => serperClient({}, async () => jsonResponse({}))).toThrow(/Reconnect Serper/);

    const client = serperClient(AUTH_HEADERS, async () => jsonResponse({ message: "Unauthorized" }, 401));
    await expect(client.invoke("serper_unknown", {})).rejects.toMatchObject({ status: 404 });
    await expect(client.invoke("serper_search", { q: "" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("serper_search", { q: "test", gl: "USA" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("serper_search", { q: "test", extraField: true })).rejects.toMatchObject({ status: 422 });
    await expect(client.probe()).rejects.toMatchObject({ status: 401 });

    const oversized = serperClient(AUTH_HEADERS, async () =>
      new Response("x".repeat(4 * 1024 * 1024 + 1024), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    await expect(oversized.invoke("serper_search", { q: "big" })).rejects.toMatchObject({
      status: 502,
      details: { code: "serper_output_limit" },
    });

    const errorOnly = serperClient(AUTH_HEADERS, async () => jsonResponse({ message: "Unavailable" }, 200));
    await expect(errorOnly.invoke("serper_search", { q: "bad-payload" })).rejects.toMatchObject({
      status: 502,
      details: { code: "serper_invalid_response" },
    });

    const controller = new AbortController();
    const aborting = serperClient(
      AUTH_HEADERS,
      async (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
          controller.abort();
        }),
      controller.signal,
    );
    await expect(aborting.invoke("serper_search", { q: "slow" })).rejects.toMatchObject({
      status: 504,
      details: { code: "serper_deadline_exceeded" },
    });
  });
});
