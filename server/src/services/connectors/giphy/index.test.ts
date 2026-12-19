import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  GIPHY_API_URL,
  GIPHY_METHOD,
  GIPHY_TOOLS,
  giphyClient,
  giphyRisk,
  isCurrentGiphyCatalogEntry,
  isGiphyConnection,
} from "./index.js";

const SECRET_KEY = "giphy_secret_api_key_do_not_leak_987654321";
const AUTH_HEADERS = { Authorization: `Bearer ${SECRET_KEY}` };

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("GIPHY reviewed REST connector", () => {
  it("registers in restConnectorFor, validates schemas, and maintains catalog parity", () => {
    const conn = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "giphy",
        connectionMethodKey: GIPHY_METHOD,
        url: GIPHY_API_URL,
      },
    };
    const trailingSlashConn = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "giphy",
        connectionMethodKey: GIPHY_METHOD,
        url: `${GIPHY_API_URL}/`,
      },
    };
    expect(isGiphyConnection(conn)).toBe(true);
    expect(isGiphyConnection(trailingSlashConn)).toBe(true);
    expect(isGiphyConnection({ transport: "mcp_remote", config: conn.config })).toBe(false);
    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("giphy");
    expect(restConnectorFor(trailingSlashConn)?.sourceTemplateKey).toBe("giphy");

    expect(GIPHY_TOOLS).toHaveLength(7);
    for (const tool of GIPHY_TOOLS) {
      expect(tool.inputSchema?.type).toBe("object");
      const risk = giphyRisk(tool.name);
      expect(risk).toBe("read");
      expect(
        isCurrentGiphyCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, risk),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(true);
    }
    expect(giphyRisk("giphy_unknown")).toBe("destructive");
  });

  it("probes /trending/searches with query api_key only and redacts secrets from probe and tool outputs", async () => {
    const seen: Array<{ url: string; method: string; auth: string | null }> = [];
    const client = giphyClient(AUTH_HEADERS, async (url, init) => {
      seen.push({
        url,
        method: init.method ?? "GET",
        auth: new Headers(init.headers).get("authorization"),
      });
      if (url === `https://api.giphy.com/v1/trending/searches?api_key=${SECRET_KEY}`) {
        return jsonResponse({ data: ["cat", `leak ${SECRET_KEY}`], meta: { status: 200 } });
      }
      if (url === `https://api.giphy.com/v1/gifs/gif123?api_key=${SECRET_KEY}`) {
        return jsonResponse({
          data: {
            id: "gif123",
            type: "gif",
            title: `Cat ${SECRET_KEY}`,
            slug: "cat-gif123",
            url: "https://giphy.com/gifs/cat-gif123",
            embed_url: "https://giphy.com/embed/gif123",
            rating: "g",
            images: { original: { url: "https://media.giphy.com/media/gif123/giphy.gif" } },
          },
          meta: { status: 200 },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const probeResult = await client.probe();
    expect(seen[0]).toEqual({
      url: `https://api.giphy.com/v1/trending/searches?api_key=${SECRET_KEY}`,
      method: "GET",
      auth: null,
    });
    expect(probeResult).toEqual({ ok: true, trendingTermCount: 2 });
    expect(JSON.stringify(probeResult)).not.toContain(SECRET_KEY);

    const gif = await client.invoke("giphy_get_gif", { gifId: "gif123" }) as { gif: Record<string, unknown> };
    expect(gif.gif.id).toBe("gif123");
    expect(JSON.stringify(gif)).not.toContain(SECRET_KEY);
  });

  it("handles all read endpoints with exact URLs and guards non-array data", async () => {
    const seen: Array<{ url: string; method: string }> = [];
    const client = giphyClient(AUTH_HEADERS, async (url, init) => {
      seen.push({ url, method: init.method ?? "GET" });
      if (url === `https://api.giphy.com/v1/gifs/search?q=cat&limit=2&offset=0&rating=g&lang=en&api_key=${SECRET_KEY}`) {
        return jsonResponse({
          data: [{ id: "g1", type: "gif", title: "Cat" }],
          pagination: { total_count: 10, count: 1, offset: 0 },
        });
      }
      if (url === `https://api.giphy.com/v1/gifs/trending?limit=1&rating=g&api_key=${SECRET_KEY}`) {
        return jsonResponse({ data: [{ id: "g2", type: "gif", title: "Trend" }], pagination: { count: 1 } });
      }
      if (url === `https://api.giphy.com/v1/stickers/search?q=clap&limit=1&api_key=${SECRET_KEY}`) {
        return jsonResponse({ data: [{ id: "s1", type: "sticker", title: "Clap" }], pagination: { count: 1 } });
      }
      if (url === `https://api.giphy.com/v1/stickers/trending?limit=2&rating=g&api_key=${SECRET_KEY}`) {
        return jsonResponse({
          data: [
            {
              id: "st1",
              type: "sticker",
              title: "Clap Sticker",
              slug: "clap-sticker-st1",
              url: "https://giphy.com/stickers/clap-sticker-st1",
              embed_url: "https://giphy.com/embed/st1",
              rating: "g",
              images: {
                original: { url: "https://media.giphy.com/media/st1/giphy.gif" },
                fixed_height: { url: "https://media.giphy.com/media/st1/200.gif" },
              },
            },
          ],
          pagination: { total_count: 50, count: 1, offset: 0 },
        });
      }
      if (url === `https://api.giphy.com/v1/stickers/trending?limit=1&api_key=${SECRET_KEY}`) {
        return jsonResponse({ data: "not-an-array" });
      }
      if (url === `https://api.giphy.com/v1/trending/searches?api_key=${SECRET_KEY}`) {
        return jsonResponse({ data: ["cat", "dog"] });
      }
      if (url === `https://api.giphy.com/v1/gifs/categories?api_key=${SECRET_KEY}`) {
        return jsonResponse({ data: [{ name: "Actions", name_encoded: "actions", subcategories: [{ name: "cooking", name_encoded: "cooking" }] }] });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const searched = await client.invoke("giphy_search_gifs", {
      q: "cat",
      limit: 2,
      offset: 0,
      rating: "g",
      lang: "en",
    }) as { gifs: Array<Record<string, unknown>> };
    expect(searched.gifs[0]?.id).toBe("g1");

    const trending = await client.invoke("giphy_trending_gifs", { limit: 1, rating: "g" }) as {
      gifs: Array<Record<string, unknown>>;
    };
    expect(trending.gifs[0]?.id).toBe("g2");

    const stickers = await client.invoke("giphy_search_stickers", { q: "clap", limit: 1 }) as {
      stickers: Array<Record<string, unknown>>;
    };
    expect(stickers.stickers[0]?.id).toBe("s1");

    const trendingStickers = await client.invoke("giphy_trending_stickers", { limit: 2, rating: "g" }) as {
      pagination: { totalCount?: number; count?: number; offset?: number };
      stickers: Array<Record<string, unknown>>;
    };
    expect(trendingStickers.pagination).toEqual({ totalCount: 50, count: 1, offset: 0 });
    expect(trendingStickers.stickers[0]).toMatchObject({
      id: "st1",
      type: "sticker",
      title: "Clap Sticker",
      rating: "g",
      originalUrl: "https://media.giphy.com/media/st1/giphy.gif",
      fixedHeightUrl: "https://media.giphy.com/media/st1/200.gif",
    });

    await expect(client.invoke("giphy_trending_stickers", { limit: 1 })).rejects.toMatchObject({
      status: 502,
      details: { code: "giphy_invalid_response" },
    });

    const terms = await client.invoke("giphy_trending_searches", {}) as { count: number; terms: string[] };
    expect(terms).toEqual({ count: 2, terms: ["cat", "dog"] });

    const cats = await client.invoke("giphy_list_categories", {}) as { count: number; categories: Array<Record<string, unknown>> };
    expect(cats.count).toBe(1);
    expect(cats.categories[0]?.name).toBe("Actions");

    expect(seen.map(s => `${s.method} ${s.url}`)).toEqual([
      `GET https://api.giphy.com/v1/gifs/search?q=cat&limit=2&offset=0&rating=g&lang=en&api_key=${SECRET_KEY}`,
      `GET https://api.giphy.com/v1/gifs/trending?limit=1&rating=g&api_key=${SECRET_KEY}`,
      `GET https://api.giphy.com/v1/stickers/search?q=clap&limit=1&api_key=${SECRET_KEY}`,
      `GET https://api.giphy.com/v1/stickers/trending?limit=2&rating=g&api_key=${SECRET_KEY}`,
      `GET https://api.giphy.com/v1/stickers/trending?limit=1&api_key=${SECRET_KEY}`,
      `GET https://api.giphy.com/v1/trending/searches?api_key=${SECRET_KEY}`,
      `GET https://api.giphy.com/v1/gifs/categories?api_key=${SECRET_KEY}`,
    ]);
  });

  it("enforces 4 MiB output cap, abort cancellation, missing-key rejection, and per-tool invalid/unknown arguments", async () => {
    expect(() => giphyClient({}, async () => jsonResponse({}))).toThrowError(/Reconnect GIPHY/);

    const oversized = "x".repeat(4 * 1024 * 1024 + 128);
    const bigClient = giphyClient(AUTH_HEADERS, async () =>
      new Response(oversized, { status: 200, headers: { "content-type": "application/json" } }),
    );
    await expect(bigClient.invoke("giphy_trending_searches", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "giphy_output_limit" },
    });

    const abortController = new AbortController();
    const abortClient = giphyClient(
      AUTH_HEADERS,
      async (_url, init) =>
        await new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
          abortController.abort();
        }),
      abortController.signal,
    );
    await expect(abortClient.invoke("giphy_trending_searches", {})).rejects.toMatchObject({
      status: 504,
      details: { code: "giphy_deadline_exceeded" },
    });

    let upstreamCalls = 0;
    const strictClient = giphyClient(AUTH_HEADERS, async () => {
      upstreamCalls++;
      return jsonResponse({});
    });
    const badCases: Array<[string, Record<string, unknown>]> = [
      ["giphy_search_gifs", { q: "" }],
      ["giphy_search_gifs", { q: "cat", extra: 1 }],
      ["giphy_trending_gifs", { limit: 100 }],
      ["giphy_trending_gifs", { extra: 1 }],
      ["giphy_get_gif", { gifId: "../bad" }],
      ["giphy_get_gif", { gifId: "ok", extra: 1 }],
      ["giphy_search_stickers", { q: "hi", rating: "nc-17" }],
      ["giphy_search_stickers", { q: "hi", extra: 1 }],
      ["giphy_trending_stickers", { offset: -1 }],
      ["giphy_trending_stickers", { extra: 1 }],
      ["giphy_trending_searches", { extra: 1 }],
      ["giphy_list_categories", { extra: 1 }],
    ];
    for (const [toolName, args] of badCases) {
      await expect(strictClient.invoke(toolName, args)).rejects.toMatchObject({
        status: 422,
        details: { code: "giphy_invalid_arguments" },
      });
    }
    expect(upstreamCalls).toBe(0);
  });

  it("maps HTTP 401/403, 404, 429, and 5xx provider failures without leaking the API key", async () => {
    for (const [httpStatus, expectedStatus, pattern] of [
      [401, 401, /rejected this API key/i],
      [403, 403, /rejected this API key/i],
      [404, 404, /could not find/i],
      [429, 429, /rate-limited/i],
      [500, 502, /HTTP 500/i],
    ] as const) {
      const errClient = giphyClient(AUTH_HEADERS, async () =>
        new Response(JSON.stringify({ meta: { status: httpStatus, msg: `Leaked ${SECRET_KEY}` } }), {
          status: httpStatus,
          headers: { "content-type": "application/json" },
        }),
      );
      let caught: unknown;
      try {
        await errClient.invoke("giphy_trending_searches", {});
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({ status: expectedStatus, details: { code: "giphy_request_failed" } });
      expect((caught as Error).message).toMatch(pattern);
      expect((caught as Error).message).not.toContain(SECRET_KEY);
    }
  });
});
