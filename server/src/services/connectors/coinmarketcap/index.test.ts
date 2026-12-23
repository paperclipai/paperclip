import { describe, expect, it } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import {
  COINMARKETCAP_API_URL,
  COINMARKETCAP_METHOD,
  COINMARKETCAP_TOOLS,
  coinmarketcapClient,
  coinmarketcapRisk,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("CoinMarketCap reviewed REST connector", () => {
  const headers = { "X-CMC_PRO_API_KEY": "cmc_test_secret_key_987654321" };

  it("registers in REST_CONNECTORS and matches only pinned coinmarketcap rest_api connections", () => {
    expect(
      restConnectorFor({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "coinmarketcap",
          connectionMethodKey: COINMARKETCAP_METHOD,
          url: COINMARKETCAP_API_URL,
        },
      })?.sourceTemplateKey,
    ).toBe("coinmarketcap");

    expect(
      restConnectorFor({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "coinmarketcap",
          connectionMethodKey: COINMARKETCAP_METHOD,
          url: "https://evil.example.com/v1",
        },
      }),
    ).toBeUndefined();

    expect(COINMARKETCAP_TOOLS).toHaveLength(7);
    expect(COINMARKETCAP_TOOLS.every((t) => coinmarketcapRisk(t.name) === "read")).toBe(true);
    for (const toolName of [
      "coinmarketcap_get_quotes",
      "coinmarketcap_get_metadata",
      "coinmarketcap_convert_price",
    ]) {
      const schema = COINMARKETCAP_TOOLS.find((t) => t.name === toolName)?.inputSchema;
      expect(Array.isArray(schema?.anyOf)).toBe(true);
    }
  });

  it("probes /key/info with X-CMC_PRO_API_KEY header and redacts leaked secrets in probe and invoke", async () => {
    const seen: Array<{ url: string; method?: string; cmcKey: string | null; auth: string | null }> = [];
    const client = coinmarketcapClient(headers, async (url, init) => {
      const h = new Headers(init.headers);
      seen.push({
        url,
        method: init.method,
        cmcKey: h.get("x-cmc_pro_api_key"),
        auth: h.get("authorization"),
      });
      return jsonResponse({
        data: {
          plan: { credit_limit_monthly: 15000, echo: "cmc_test_secret_key_987654321" },
          usage: { current_month: { credits_used: 0 } },
        },
      });
    });

    const probeRes = await client.probe();
    expect(probeRes).toMatchObject({ ok: true });
    expect(JSON.stringify(probeRes)).not.toContain("cmc_test_secret_key_987654321");
    expect(seen).toEqual([
      {
        url: `${COINMARKETCAP_API_URL}/key/info`,
        method: "GET",
        cmcKey: "cmc_test_secret_key_987654321",
        auth: null,
      },
    ]);

    const invokeRes = await client.invoke("coinmarketcap_get_key_info", {});
    expect(JSON.stringify(invokeRes)).not.toContain("cmc_test_secret_key_987654321");
  });

  it("invokes all 7 tools with exact URLs, methods, and query params", async () => {
    const calls: Array<{ url: string; method: string }> = [];
    const client = coinmarketcapClient(headers, async (url, init) => {
      calls.push({ url, method: init.method ?? "GET" });
      if (url.includes("/listings/latest") || url.includes("/cryptocurrency/map")) {
        return jsonResponse({ data: [{ id: 1, symbol: "BTC" }], status: { error_code: 0 } });
      }
      return jsonResponse({ data: { BTC: { id: 1 } }, status: { error_code: 0 } });
    });

    await client.invoke("coinmarketcap_get_key_info", {});
    await client.invoke("coinmarketcap_list_listings", { limit: 5, start: 1, convert: "usd", sort: "market_cap" });
    await client.invoke("coinmarketcap_get_quotes", { symbol: "btc,eth", convert: "usd" });
    await client.invoke("coinmarketcap_get_metadata", { slug: "Bitcoin" });
    await client.invoke("coinmarketcap_list_map", { symbol: "btc", limit: 10, start: 1 });
    await client.invoke("coinmarketcap_get_global_metrics", { convert: "eur" });
    await client.invoke("coinmarketcap_convert_price", { amount: 2.5, symbol: "btc", convert: "usd" });

    expect(calls).toEqual([
      { url: `${COINMARKETCAP_API_URL}/key/info`, method: "GET" },
      {
        url: `${COINMARKETCAP_API_URL}/cryptocurrency/listings/latest?limit=5&start=1&convert=USD&sort=market_cap`,
        method: "GET",
      },
      {
        url: `${COINMARKETCAP_API_URL}/cryptocurrency/quotes/latest?symbol=BTC%2CETH&convert=USD`,
        method: "GET",
      },
      { url: `${COINMARKETCAP_API_URL}/cryptocurrency/info?slug=bitcoin`, method: "GET" },
      { url: `${COINMARKETCAP_API_URL}/cryptocurrency/map?symbol=BTC&limit=10&start=1`, method: "GET" },
      { url: `${COINMARKETCAP_API_URL}/global-metrics/quotes/latest?convert=EUR`, method: "GET" },
      { url: `${COINMARKETCAP_API_URL}/tools/price-conversion?amount=2.5&convert=USD&symbol=BTC`, method: "GET" },
    ]);
  });

  it("rejects invalid inputs, ambiguous selectors, unknown keys, and malformed payloads", async () => {
    const badClient = coinmarketcapClient(headers, async () => jsonResponse({ data: "not-array" }));
    await expect(badClient.invoke("coinmarketcap_list_listings", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "coinmarketcap_invalid_response" },
    });

    await expect(
      badClient.invoke("coinmarketcap_get_quotes", { symbol: "BTC", slug: "bitcoin" }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(badClient.invoke("coinmarketcap_get_quotes", {})).rejects.toMatchObject({ status: 400 });
    await expect(
      badClient.invoke("coinmarketcap_get_key_info", { extraKey: true }),
    ).rejects.toMatchObject({ status: 400 });
  });
});
