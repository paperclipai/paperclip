import { describe, expect, it, vi } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  COINGECKO_API_URL,
  COINGECKO_TOOLS,
  coingeckoClient,
  coingeckoRisk,
  isCoingeckoConnection,
  isCurrentCoingeckoCatalogEntry,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("CoinGecko REST connector", () => {
  it("registers in REST_CONNECTORS and matches both rest-public and rest-api-key methods", () => {
    const publicConn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "coingecko", connectionMethodKey: "rest-public", url: COINGECKO_API_URL },
    };
    const keyConn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "coingecko", methodKey: "rest-api-key", url: `${COINGECKO_API_URL}/` },
    };
    const wrongUrl = {
      transport: "rest_api",
      config: { sourceTemplateKey: "coingecko", connectionMethodKey: "rest-public", url: "https://evil.test/api/v3" },
    };
    expect(isCoingeckoConnection(publicConn)).toBe(true);
    expect(isCoingeckoConnection(keyConn)).toBe(true);
    expect(isCoingeckoConnection(wrongUrl)).toBe(false);
    expect(restConnectorFor(publicConn)?.sourceTemplateKey).toBe("coingecko");
    expect(restConnectorFor(keyConn)?.sourceTemplateKey).toBe("coingecko");
    expect(COINGECKO_TOOLS).toHaveLength(7);
    for (const tool of COINGECKO_TOOLS) {
      expect(coingeckoRisk(tool.name)).toBe("read");
      expect(
        isCurrentCoingeckoCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, "read"),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: "read",
        }),
      ).toBe(true);
    }
    expect(coingeckoRisk("unknown_tool")).toBe("destructive");
  });

  it("executes all 7 tools with exact URLs and omits Authorization header on public mode", async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const request = vi.fn(async (url: string, init: RequestInit) => {
      const headers = (init.headers ?? {}) as Record<string, string>;
      calls.push({ url, headers });
      if (url.endsWith("/ping")) return jsonResponse({ gecko_says: "(V3) To the Moon!" });
      if (url.includes("/simple/price")) {
        return jsonResponse({ bitcoin: { usd: 95000, usd_24h_change: 2.5 } });
      }
      if (url.includes("/search/trending")) {
        return jsonResponse({
          coins: [{ item: { id: "bitcoin", coin_id: 1, name: "Bitcoin", symbol: "BTC", market_cap_rank: 1, score: 0, slug: "bitcoin" } }],
          nfts: [{ id: "pudgy-penguins", name: "Pudgy Penguins", symbol: "PPG", floor_price_in_native_currency: 12.5 }],
          categories: [{ id: 1, name: "Layer 1", slug: "layer-1", coins_count: 50 }],
        });
      }
      if (url.includes("/search?")) {
        return jsonResponse({
          coins: [{ id: "bitcoin", name: "Bitcoin", api_symbol: "bitcoin", symbol: "BTC", market_cap_rank: 1 }],
          categories: [],
          exchanges: [],
          nfts: [{ id: "cryptopunks", name: "CryptoPunks", symbol: "PUNK", thumb: "https://example.test/punk.png" }],
        });
      }
      if (url.includes("/coins/markets")) {
        return jsonResponse([{ id: "bitcoin", symbol: "btc", name: "Bitcoin", current_price: 95000, market_cap_rank: 1 }]);
      }
      if (url.includes("/coins/bitcoin")) {
        return jsonResponse({
          id: "bitcoin",
          symbol: "btc",
          name: "Bitcoin",
          categories: ["Cryptocurrency"],
          market_cap_rank: 1,
          description: { en: "Peer-to-peer electronic cash." },
          links: { homepage: ["https://bitcoin.org"] },
          market_data: { current_price: { usd: 95000 } },
          localization: { en: "Bitcoin", es: "Bitcoin" },
          tickers: [{ base: "BTC", target: "USD", market: { name: "Coinbase" }, last: 95000, volume: 1000, trust_score: "green" }],
          community_data: { reddit_subscribers: 6000000 },
          developer_data: { stars: 78000, forks: 36000 },
        });
      }
      if (url.endsWith("/global")) {
        return jsonResponse({
          data: { active_cryptocurrencies: 15000, markets: 1200, market_cap_percentage: { btc: 55.2 } },
        });
      }
      return jsonResponse({}, 404);
    });

    const client = coingeckoClient({}, request);
    expect(await client.probe()).toEqual({ gecko_says: "(V3) To the Moon!" });
    expect(await client.invoke("coingecko_ping", {})).toEqual({ gecko_says: "(V3) To the Moon!" });
    expect(
      await client.invoke("coingecko_get_simple_price", {
        ids: ["bitcoin"],
        vsCurrencies: ["usd"],
        include24hrChange: true,
      }),
    ).toEqual({ bitcoin: { usd: 95000, usd_24h_change: 2.5 } });
    expect(await client.invoke("coingecko_search", { query: "btc" })).toMatchObject({
      coins: [{ id: "bitcoin", symbol: "BTC" }],
      nfts: [{ id: "cryptopunks", symbol: "PUNK" }],
    });
    expect(await client.invoke("coingecko_get_coin_markets", { vsCurrency: "usd", perPage: 5 })).toMatchObject({
      markets: [{ id: "bitcoin", current_price: 95000 }],
    });
    expect(
      await client.invoke("coingecko_get_coin", {
        id: "bitcoin",
        localization: true,
        tickers: true,
        communityData: true,
        developerData: true,
      }),
    ).toMatchObject({
      id: "bitcoin",
      name: "Bitcoin",
      market_cap_rank: 1,
      localization: { en: "Bitcoin", es: "Bitcoin" },
      tickers: [{ base: "BTC", target: "USD", market: "Coinbase", last: 95000 }],
      community_data: { reddit_subscribers: 6000000 },
      developer_data: { stars: 78000, forks: 36000 },
    });
    expect(await client.invoke("coingecko_get_trending", {})).toMatchObject({
      coins: [{ id: "bitcoin", symbol: "BTC" }],
      nfts: [{ id: "pudgy-penguins", symbol: "PPG" }],
    });
    expect(await client.invoke("coingecko_get_global", {})).toMatchObject({
      active_cryptocurrencies: 15000,
      markets: 1200,
    });

    expect(calls[2]!.url).toBe(
      `${COINGECKO_API_URL}/simple/price?ids=bitcoin&vs_currencies=usd&include_24hr_change=true`,
    );
    expect(calls[3]!.url).toBe(`${COINGECKO_API_URL}/search?query=btc`);
    expect(calls[4]!.url).toBe(
      `${COINGECKO_API_URL}/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=5&page=1`,
    );
    for (const call of calls) {
      expect(Object.keys(call.headers).map((k) => k.toLowerCase())).not.toContain("authorization");
      expect(Object.keys(call.headers).map((k) => k.toLowerCase())).not.toContain("x-cg-demo-api-key");
    }
  });

  it("forwards x-cg-demo-api-key when configured and redacts it from responses", async () => {
    const secretKey = "CG-secret-demo-key-99999";
    const request = vi.fn(async (_url: string, init: RequestInit) => {
      const headers = (init.headers ?? {}) as Record<string, string>;
      expect(headers["x-cg-demo-api-key"]).toBe(secretKey);
      expect(headers["Authorization"]).toBeUndefined();
      return jsonResponse({ gecko_says: `leaked ${secretKey} ok` });
    });

    const client = coingeckoClient({ "x-cg-demo-api-key": secretKey }, request);
    const out = (await client.probe()) as { gecko_says: string };
    expect(out.gecko_says).not.toContain(secretKey);
  });

  it("rejects invalid inputs, unknown keys, HTTP errors, non-array payloads, oversized responses, and aborted signals", async () => {
    const client = coingeckoClient({}, async () => jsonResponse({ not: "an-array" }));
    await expect(client.invoke("coingecko_get_coin", { id: "../etc/passwd" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("coingecko_ping", { extra: true })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("coingecko_nonexistent", {})).rejects.toMatchObject({ status: 404 });
    await expect(client.invoke("coingecko_get_coin_markets", {})).rejects.toMatchObject({ status: 502 });

    const rateLimited = coingeckoClient({}, async () => jsonResponse({ error: "rate_limited" }, 429));
    await expect(rateLimited.invoke("coingecko_ping", {})).rejects.toMatchObject({ status: 429 });

    const oversized = coingeckoClient({}, async () =>
      new Response(JSON.stringify({ gecko_says: "x".repeat(4 * 1024 * 1024 + 1024) }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await expect(oversized.invoke("coingecko_ping", {})).rejects.toMatchObject({ status: 502 });

    const controller = new AbortController();
    controller.abort();
    const aborted = coingeckoClient({}, async () => jsonResponse({ gecko_says: "ok" }), controller.signal);
    await expect(aborted.invoke("coingecko_ping", {})).rejects.toMatchObject({ status: 504 });
  });
});
