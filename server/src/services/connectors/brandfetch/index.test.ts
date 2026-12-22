import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { REST_CONNECTORS, restConnectorFor } from "../rest-registry.js";
import {
  BRANDFETCH_API_URL,
  BRANDFETCH_METHOD,
  BRANDFETCH_TOOLS,
  brandfetchClient,
  brandfetchRisk,
  isBrandfetchConnection,
  isCurrentBrandfetchCatalogEntry,
} from "./index.js";

const TEST_SECRET = "bf_live_secret_token_9876543210";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("brandfetch REST connector", () => {
  it("registers in REST_CONNECTORS, matches with or without trailing slash, and validates catalog hashes and risk parity", () => {
    expect(REST_CONNECTORS.some((c) => c.sourceTemplateKey === "brandfetch")).toBe(true);
    const conn = {
      transport: "rest_api",
      config: {
        url: `${BRANDFETCH_API_URL}/`,
        sourceTemplateKey: "brandfetch",
        connectionMethodKey: BRANDFETCH_METHOD,
      },
    };
    expect(isBrandfetchConnection(conn)).toBe(true);
    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("brandfetch");
    expect(
      isBrandfetchConnection({
        transport: "rest_api",
        config: { url: "https://evil.example", sourceTemplateKey: "brandfetch", connectionMethodKey: BRANDFETCH_METHOD },
      }),
    ).toBe(false);

    expect(BRANDFETCH_TOOLS).toHaveLength(4);
    for (const tool of BRANDFETCH_TOOLS) {
      expect(brandfetchRisk(tool.name)).toBe("read");
      expect(
        isCurrentBrandfetchCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, "read"),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: "read",
        }),
      ).toBe(true);
    }
    expect(
      isCurrentBrandfetchCatalogEntry({
        toolName: "brandfetch_search_brands",
        versionHash: "stale",
        schemaHash: "stale",
        riskLevel: "read",
      }),
    ).toBe(false);
  });

  it("sends Bearer authorization and executes probe plus all 4 read tools with exact URLs and asset filtering", async () => {
    const calls: string[] = [];
    const sampleBrand = {
      id: "id_0dwKPKT",
      name: "Nike",
      domain: "nike.com",
      claimed: true,
      description: "NIKE, Inc.",
      qualityScore: 0.99,
      links: [{ name: "website", url: "https://nike.com" }],
      logos: [
        { type: "logo", theme: "dark", formats: [{ format: "svg", src: "https://cdn.brandfetch.io/nike-dark.svg", width: 200, height: 80 }] },
        { type: "symbol", theme: "light", formats: [{ format: "svg", src: "https://cdn.brandfetch.io/nike-light.svg", width: 64, height: 64 }] },
      ],
      colors: [{ hex: "#111111", type: "dark", brightness: 17 }],
      fonts: [{ name: "Helvetica", type: "title", origin: "custom" }],
      company: {
        employees: 79000,
        foundedYear: 1964,
        kind: "PUBLIC_COMPANY",
        location: { city: "Beaverton", state: "Oregon", country: "United States", countryCode: "US" },
        industries: [{ name: "Apparel" }],
      },
    };

    const request = async (url: string, init: RequestInit): Promise<Response> => {
      const headers = new Headers(init.headers);
      expect(headers.get("authorization")).toBe(`Bearer ${TEST_SECRET}`);
      calls.push(url);
      const parsed = new URL(url);
      if (parsed.pathname === "/v2/brands/brandfetch.com") {
        return jsonResponse({ id: "idL0iThUh6", name: "Brandfetch", domain: "brandfetch.com" });
      }
      if (parsed.pathname === "/v2/search/stripe") {
        return jsonResponse([
          { brandId: "idxAg10C0L", name: "Stripe", domain: "stripe.com", claimed: true, verified: true, qualityScore: 0.99, icon: "https://cdn.brandfetch.io/stripe.png" },
          { brandId: "id2", name: "Stripe Press", domain: "press.stripe.com", claimed: false, verified: false, qualityScore: 0.7, icon: null },
        ]);
      }
      if (parsed.pathname === "/v2/brands/nike.com") {
        return jsonResponse(sampleBrand);
      }
      if (parsed.pathname === "/v2/brands/ticker/AAPL") {
        return jsonResponse({ ...sampleBrand, id: "idnrCPuv87", name: "Apple", domain: "apple.com" });
      }
      throw new Error(`Unexpected request: ${url}`);
    };

    const client = brandfetchClient({ Authorization: `Bearer ${TEST_SECRET}` }, request);
    expect(await client.probe()).toEqual({ ok: true, sampleBrand: "Brandfetch", sampleDomain: "brandfetch.com" });

    const searchRes = (await client.invoke("brandfetch_search_brands", { query: "stripe", limit: 1 })) as {
      count: number;
      brands: Array<{ domain: string }>;
    };
    expect(searchRes.count).toBe(1);
    expect(searchRes.brands[0]?.domain).toBe("stripe.com");

    const domainRes = (await client.invoke("brandfetch_get_brand_by_domain", { domain: "NIKE.COM" })) as {
      name: string;
      domain: string;
      company: { foundedYear: number };
    };
    expect(domainRes.name).toBe("Nike");
    expect(domainRes.domain).toBe("nike.com");
    expect(domainRes.company.foundedYear).toBe(1964);

    const tickerRes = (await client.invoke("brandfetch_get_brand_by_ticker", { ticker: "aapl" })) as {
      name: string;
      domain: string;
    };
    expect(tickerRes.name).toBe("Apple");
    expect(tickerRes.domain).toBe("apple.com");

    const assetsRes = (await client.invoke("brandfetch_get_brand_assets", {
      domain: "nike.com",
      theme: "light",
      logoType: "symbol",
    })) as { logos: Array<{ type: string; theme: string }>; colors: Array<{ hex: string }> };
    expect(assetsRes.logos).toHaveLength(1);
    expect(assetsRes.logos[0]?.type).toBe("symbol");
    expect(assetsRes.logos[0]?.theme).toBe("light");
    expect(assetsRes.colors[0]?.hex).toBe("#111111");
    expect(calls).toHaveLength(5);
  });

  it("rejects missing key, invalid inputs, and unknown keys for all 4 tools with zero network calls", async () => {
    let calls = 0;
    const request = async (): Promise<Response> => {
      calls += 1;
      return jsonResponse({});
    };

    expect(() => brandfetchClient({}, request)).toThrow(/API key/i);
    const client = brandfetchClient({ Authorization: `Bearer ${TEST_SECRET}` }, request);
    await expect(client.invoke("brandfetch_unknown", {})).rejects.toMatchObject({ status: 404 });

    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ["brandfetch_search_brands", { query: "../bad" }],
      ["brandfetch_search_brands", { query: "stripe", limit: 99 }],
      ["brandfetch_search_brands", { query: "stripe", unexpected: true }],
      ["brandfetch_get_brand_by_domain", { domain: "not_a_domain" }],
      ["brandfetch_get_brand_by_domain", { domain: "nike.com", unexpected: true }],
      ["brandfetch_get_brand_by_ticker", { ticker: "." }],
      ["brandfetch_get_brand_by_ticker", { ticker: ".." }],
      ["brandfetch_get_brand_by_ticker", { ticker: "../AAPL" }],
      ["brandfetch_get_brand_by_ticker", { ticker: "AAPL", unexpected: true }],
      ["brandfetch_get_brand_assets", { domain: "bad domain" }],
      ["brandfetch_get_brand_assets", { domain: "nike.com", theme: "neon" }],
      ["brandfetch_get_brand_assets", { domain: "nike.com", unexpected: true }],
    ];

    for (const [tool, params] of invalidCases) {
      await expect(client.invoke(tool, params)).rejects.toMatchObject({
        status: 422,
        details: { code: "brandfetch_invalid_arguments" },
      });
    }
    expect(calls).toBe(0);
  });

  it("redacts API key on HTTP errors, rejects malformed payloads, enforces 4 MiB limit, and propagates active abort", async () => {
    for (const status of [401, 403, 404, 429, 500]) {
      const client = brandfetchClient(
        { Authorization: `Bearer ${TEST_SECRET}` },
        async () => new Response(`upstream error echoing ${TEST_SECRET}`, { status }),
      );
      await expect(client.invoke("brandfetch_search_brands", { query: "stripe" })).rejects.toSatisfy((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        return !msg.includes(TEST_SECRET);
      });
    }

    const emptyProbeClient = brandfetchClient(
      { Authorization: `Bearer ${TEST_SECRET}` },
      async () => jsonResponse({}),
    );
    await expect(emptyProbeClient.probe()).rejects.toMatchObject({
      status: 502,
      details: { code: "brandfetch_invalid_response" },
    });

    const malformedSearchClient = brandfetchClient(
      { Authorization: `Bearer ${TEST_SECRET}` },
      async () => jsonResponse([null]),
    );
    await expect(malformedSearchClient.invoke("brandfetch_search_brands", { query: "stripe" })).rejects.toMatchObject({
      status: 502,
      details: { code: "brandfetch_invalid_response" },
    });

    const hugeClient = brandfetchClient(
      { Authorization: `Bearer ${TEST_SECRET}` },
      async () => new Response("x".repeat(4 * 1024 * 1024 + 128), { status: 200 }),
    );
    await expect(hugeClient.invoke("brandfetch_get_brand_by_domain", { domain: "nike.com" })).rejects.toMatchObject({
      status: 502,
      details: { code: "brandfetch_output_limit" },
    });

    const controller = new AbortController();
    let dispatched = false;
    let signalAborted = false;
    let resolveDispatched!: () => void;
    const dispatchedPromise = new Promise<void>((resolve) => {
      resolveDispatched = resolve;
    });
    const abortClient = brandfetchClient(
      { Authorization: `Bearer ${TEST_SECRET}` },
      async (_url, init) => {
        dispatched = true;
        resolveDispatched();
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            signalAborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      },
      controller.signal,
    );
    const pending = abortClient.invoke("brandfetch_get_brand_by_domain", { domain: "nike.com" });
    await dispatchedPromise;
    controller.abort();
    await expect(pending).rejects.toMatchObject({ status: 504, details: { code: "brandfetch_deadline_exceeded" } });
    expect(dispatched).toBe(true);
    expect(signalAborted).toBe(true);
  });
});
