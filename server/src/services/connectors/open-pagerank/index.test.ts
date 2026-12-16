import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  OPEN_PAGERANK_BASE_URL,
  OPEN_PAGERANK_METHOD,
  OPEN_PAGERANK_TOOLS,
  isCurrentOpenPageRankCatalogEntry,
  isOpenPageRankConnection,
  openPageRankClient,
  openPageRankRisk,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("open-pagerank connector", () => {
  it("registers in REST_CONNECTORS with reviewed read-only catalog and descriptor hashes", () => {
    const conn = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "open-pagerank",
        connectionMethodKey: OPEN_PAGERANK_METHOD,
        url: OPEN_PAGERANK_BASE_URL,
      },
    };
    expect(isOpenPageRankConnection(conn)).toBe(true);
    expect(
      isOpenPageRankConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "open-pagerank",
          connectionMethodKey: OPEN_PAGERANK_METHOD,
          url: "https://evil.example/v1",
        },
      }),
    ).toBe(false);
    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("open-pagerank");

    expect(OPEN_PAGERANK_TOOLS.map(tool => tool.name)).toEqual([
      "opr_get_domain_rank",
      "opr_bulk_domain_ranks",
    ]);
    for (const tool of OPEN_PAGERANK_TOOLS) {
      const risk = openPageRankRisk(tool.name);
      expect(risk).toBe("read");
      expect(
        isCurrentOpenPageRankCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, risk),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(true);
    }
    expect(openPageRankRisk("opr_unlisted")).toBe("write");
  });

  it("sends POST /v1/domains/bulk with Bearer auth, supports single + bulk lookups, optional history, and deep redaction", async () => {
    const secret = "opr_secret+key/val=99";
    const encodedSecret = encodeURIComponent(secret);
    const calls: Array<{ url: string; method: string; auth: string | null; contentType: string | null; body: string }> = [];
    const client = openPageRankClient({ Authorization: `Bearer ${secret}` }, async (url, init) => {
      const headers = new Headers(init.headers);
      calls.push({
        url,
        method: init.method ?? "GET",
        auth: headers.get("authorization"),
        contentType: headers.get("content-type"),
        body: typeof init.body === "string" ? init.body : "",
      });
      return jsonResponse({
        as_of: `2026-11-01 ${secret} ${encodedSecret}`,
        count: 2,
        results: [
          {
            domain: "example.com",
            found: true,
            open_page_rank: 9.11,
            rank: 192,
            referring_domains: 59494,
            history: [{ date: "2026-10-01", open_page_rank: 9.1, estimated: false }],
          },
          {
            domain: "paperclip.ing",
            found: false,
            open_page_rank: null,
            rank: null,
            referring_domains: 0,
            history: [],
          },
        ],
      });
    });

    const probed = await client.probe();
    expect(probed).toMatchObject({
      connected: true,
      sampleDomain: "example.com",
      sampleFound: true,
    });
    expect(JSON.stringify(probed)).not.toContain(secret);
    expect(JSON.stringify(probed)).not.toContain(encodedSecret);

    const single = (await client.invoke("opr_get_domain_rank", {
      domain: "Example.COM",
    })) as Record<string, unknown>;
    expect(single.domain).toBe("example.com");
    expect(single.open_page_rank).toBe(9.11);
    expect(single.history).toBeUndefined();
    expect(JSON.stringify(single)).not.toContain(secret);
    expect(JSON.stringify(single)).not.toContain(encodedSecret);

    const bulk = (await client.invoke("opr_bulk_domain_ranks", {
      domains: ["example.com", "paperclip.ing"],
      include_history: true,
    })) as { count: number; results: Array<Record<string, unknown>> };
    expect(bulk.count).toBe(2);
    expect(bulk.results[0]?.history).toEqual([{ date: "2026-10-01", open_page_rank: 9.1, estimated: false }]);
    expect(JSON.stringify(bulk)).not.toContain(secret);

    expect(calls).toEqual([
      {
        url: `${OPEN_PAGERANK_BASE_URL}/domains/bulk`,
        method: "POST",
        auth: `Bearer ${secret}`,
        contentType: "application/json",
        body: JSON.stringify({ domains: ["example.com"] }),
      },
      {
        url: `${OPEN_PAGERANK_BASE_URL}/domains/bulk`,
        method: "POST",
        auth: `Bearer ${secret}`,
        contentType: "application/json",
        body: JSON.stringify({ domains: ["example.com"] }),
      },
      {
        url: `${OPEN_PAGERANK_BASE_URL}/domains/bulk`,
        method: "POST",
        auth: `Bearer ${secret}`,
        contentType: "application/json",
        body: JSON.stringify({ domains: ["example.com", "paperclip.ing"] }),
      },
    ]);
  });

  it("rejects invalid domains, empty/oversized batches, and unknown arguments with zero upstream calls", async () => {
    const client = openPageRankClient({ Authorization: "Bearer test_key" }, async () => {
      throw new Error("should not call upstream");
    });

    await expect(client.invoke("opr_get_domain_rank", { domain: "https://example.com" })).rejects.toMatchObject({
      status: 422,
      details: { code: "open_pagerank_invalid_arguments" },
    });
    await expect(client.invoke("opr_get_domain_rank", { domain: "example.com/path" })).rejects.toMatchObject({
      status: 422,
      details: { code: "open_pagerank_invalid_arguments" },
    });
    await expect(client.invoke("opr_get_domain_rank", { domain: "localhost" })).rejects.toMatchObject({
      status: 422,
      details: { code: "open_pagerank_invalid_arguments" },
    });
    await expect(client.invoke("opr_get_domain_rank", { domain: "example.com", extra: 1 })).rejects.toMatchObject({
      status: 422,
      details: { code: "open_pagerank_invalid_arguments" },
    });
    await expect(client.invoke("opr_bulk_domain_ranks", { domains: [] })).rejects.toMatchObject({
      status: 422,
      details: { code: "open_pagerank_invalid_arguments" },
    });
    await expect(
      client.invoke("opr_bulk_domain_ranks", {
        domains: Array.from({ length: 101 }, (_, i) => `d${i}.example.com`),
      }),
    ).rejects.toMatchObject({
      status: 422,
      details: { code: "open_pagerank_invalid_arguments" },
    });
    await expect(
      client.invoke("opr_bulk_domain_ranks", { domains: ["example.com"], extra: true }),
    ).rejects.toMatchObject({
      status: 422,
      details: { code: "open_pagerank_invalid_arguments" },
    });
    await expect(client.invoke("opr_unknown", {})).rejects.toMatchObject({
      status: 404,
      details: { code: "open_pagerank_unknown_tool" },
    });
  });

  it("uses read error semantics for HTTP 500/401/429/invalid JSON, guards malformed shapes, enforces 4 MiB cap, and respects AbortSignal", async () => {
    const err500Client = openPageRankClient({ Authorization: "Bearer ok" }, async () =>
      jsonResponse({ error: { message: "boom" } }, 500),
    );
    await expect(err500Client.invoke("opr_get_domain_rank", { domain: "example.com" })).rejects.toMatchObject({
      status: 502,
      details: { code: "open_pagerank_upstream_error" },
    });

    const authClient = openPageRankClient({ Authorization: "Bearer bad" }, async () =>
      jsonResponse({ error: { message: "unauthorized" } }, 401),
    );
    await expect(authClient.probe()).rejects.toMatchObject({
      status: 401,
      details: { code: "open_pagerank_auth_failed" },
    });

    const rateClient = openPageRankClient({ Authorization: "Bearer ok" }, async () =>
      jsonResponse({ error: { message: "rate limited" } }, 429),
    );
    await expect(rateClient.invoke("opr_get_domain_rank", { domain: "example.com" })).rejects.toMatchObject({
      status: 429,
      details: { code: "open_pagerank_rate_limited" },
    });

    const badJsonClient = openPageRankClient({ Authorization: "Bearer ok" }, async () =>
      new Response("not-json", { status: 200, headers: { "content-type": "application/json" } }),
    );
    await expect(badJsonClient.invoke("opr_get_domain_rank", { domain: "example.com" })).rejects.toMatchObject({
      status: 502,
      details: { code: "open_pagerank_invalid_response" },
    });

    for (const badBody of [
      {},
      [],
      { as_of: "2026-11-01", count: 1, results: "bad" },
      { as_of: "2026-11-01", count: 1, results: [{}] },
      { as_of: "2026-11-01", count: 1, results: [{ domain: "example.com", found: true, rank: "broken" }] },
      { as_of: "2026-11-01", count: 1, results: [{ domain: "example.com", found: true, open_page_rank: "high" }] },
      { as_of: "2026-11-01", count: 1, results: [{ domain: "example.com", found: true, history: [42] }] },
      { as_of: "2026-11-01", count: 1, results: [{ domain: "example.com", found: true, history: [{ date: "2026-11-01", open_page_rank: "bad" }] }] },
    ]) {
      const badShapeClient = openPageRankClient({ Authorization: "Bearer ok" }, async () => jsonResponse(badBody));
      await expect(
        badShapeClient.invoke("opr_bulk_domain_ranks", { domains: ["example.com"], include_history: true }),
      ).rejects.toMatchObject({
        status: 502,
        details: { code: "open_pagerank_invalid_response" },
      });
    }

    const oversizedClient = openPageRankClient({ Authorization: "Bearer ok" }, async () =>
      new Response("x".repeat(4 * 1024 * 1024 + 64), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await expect(oversizedClient.invoke("opr_get_domain_rank", { domain: "example.com" })).rejects.toMatchObject({
      status: 502,
      details: { code: "open_pagerank_output_limit" },
    });

    const controller = new AbortController();
    controller.abort();
    const abortedClient = openPageRankClient(
      { Authorization: "Bearer ok" },
      async () => jsonResponse({ as_of: "2026-11-01", count: 1, results: [{ domain: "example.com", found: true }] }),
      controller.signal,
    );
    await expect(abortedClient.probe()).rejects.toMatchObject({
      status: 504,
      details: { code: "open_pagerank_deadline_exceeded" },
    });
  });
});
