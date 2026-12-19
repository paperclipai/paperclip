import { describe, expect, it } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import {
  TMDB_API_URL,
  TMDB_METHOD,
  TMDB_TOOLS,
  isCurrentTmdbCatalogEntry,
  tmdbClient,
  tmdbRisk,
} from "./index.js";

const SECRET = "tmdb_read_access_token_for_unit_tests_1234";
const AUTH_HEADERS = { Authorization: `Bearer ${SECRET}` };

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("TMDB Track B REST connector", () => {
  it("registers in restConnectorFor with exact and trailing-slash URLs and exposes valid tool contracts", () => {
    for (const url of [TMDB_API_URL, `${TMDB_API_URL}/`]) {
      const connector = restConnectorFor({
        transport: "rest_api",
        config: { sourceTemplateKey: "tmdb", connectionMethodKey: TMDB_METHOD, url },
      });
      expect(connector?.sourceTemplateKey).toBe("tmdb");
      expect(connector?.tools).toHaveLength(7);
    }

    expect(restConnectorFor({
      transport: "rest_api",
      config: { sourceTemplateKey: "tmdb", connectionMethodKey: TMDB_METHOD, url: "https://evil.example.com" },
    })).toBeUndefined();

    for (const tool of TMDB_TOOLS) {
      expect(tool.inputSchema.type).toBe("object");
      expect(tmdbRisk(tool.name)).toBe("read");
      expect(isCurrentTmdbCatalogEntry({
        toolName: tool.name,
        versionHash: descriptorHash(tool, tmdbRisk(tool.name)),
        schemaHash: stableHash(tool.inputSchema),
        riskLevel: tmdbRisk(tool.name),
      })).toBe(true);
    }
    expect(tmdbRisk("tmdb_unknown")).toBe("destructive");
  });

  it("exercises probe and all 7 tools with exact URLs, query params, and secret redaction", async () => {
    const calls: Array<{ url: string; method: string; auth: string | null }> = [];
    const client = tmdbClient(AUTH_HEADERS, async (url, init) => {
      const h = new Headers(init.headers);
      calls.push({ url, method: init.method ?? "GET", auth: h.get("Authorization") });

      if (url === `${TMDB_API_URL}/authentication`) return jsonResponse({ success: true });
      if (url.startsWith(`${TMDB_API_URL}/search/movie`)) {
        return jsonResponse({ page: 1, total_pages: 1, total_results: 1, results: [{ id: 27205, title: "Inception", overview: `echo ${SECRET}` }] });
      }
      if (url.startsWith(`${TMDB_API_URL}/search/tv`)) {
        return jsonResponse({ page: 1, total_pages: 1, total_results: 1, results: [{ id: 1399, name: "Game of Thrones" }] });
      }
      if (url.startsWith(`${TMDB_API_URL}/search/person`)) {
        return jsonResponse({ page: 1, total_pages: 1, total_results: 1, results: [{ id: 525, name: "Christopher Nolan", known_for_department: "Directing" }] });
      }
      if (url.startsWith(`${TMDB_API_URL}/movie/550`)) {
        return jsonResponse({ id: 550, title: "Fight Club", status: "Released", genres: [{ id: 18, name: "Drama" }] });
      }
      if (url.startsWith(`${TMDB_API_URL}/tv/1399`)) {
        return jsonResponse({ id: 1399, name: "Game of Thrones", number_of_seasons: 8, genres: [{ id: 10765, name: "Sci-Fi & Fantasy" }], networks: [{ id: 49, name: "HBO" }] });
      }
      if (url.startsWith(`${TMDB_API_URL}/person/525`)) {
        return jsonResponse({ id: 525, name: "Christopher Nolan", known_for_department: "Directing" });
      }
      if (url.startsWith(`${TMDB_API_URL}/trending/movie/week`)) {
        return jsonResponse({ page: 1, total_pages: 10, total_results: 200, results: [{ id: 550, media_type: "movie", title: "Fight Club" }] });
      }
      return jsonResponse({ status_message: "Not found" }, 404);
    });

    expect(await client.probe()).toEqual({ authenticated: true });

    const movies = await client.invoke("tmdb_search_movies", { query: "Inception", year: 2010 }) as { results: Array<{ overview: string }> };
    expect(movies.results[0]?.overview).not.toContain(SECRET);
    expect(movies.results[0]?.overview).toContain("[REDACTED]");

    expect(await client.invoke("tmdb_search_tv", { query: "Game of Thrones", firstAirDateYear: 2011 })).toMatchObject({ results: [{ id: 1399 }] });
    expect(await client.invoke("tmdb_search_people", { query: "Christopher Nolan" })).toMatchObject({ results: [{ id: 525 }] });
    expect(await client.invoke("tmdb_get_movie", { movieId: 550 })).toMatchObject({ id: 550, title: "Fight Club", genres: [{ name: "Drama" }] });
    expect(await client.invoke("tmdb_get_tv_show", { tvId: 1399 })).toMatchObject({ id: 1399, networks: [{ name: "HBO" }] });
    expect(await client.invoke("tmdb_get_person", { personId: 525 })).toMatchObject({ id: 525, name: "Christopher Nolan" });
    expect(await client.invoke("tmdb_get_trending", { mediaType: "movie", timeWindow: "week", page: 2 })).toMatchObject({ results: [{ id: 550 }] });

    expect(calls).toHaveLength(8);
    for (const c of calls) {
      expect(c.method).toBe("GET");
      expect(c.auth).toBe(`Bearer ${SECRET}`);
    }
    expect(calls.map(c => c.url)).toEqual([
      `${TMDB_API_URL}/authentication`,
      `${TMDB_API_URL}/search/movie?query=Inception&year=2010&language=en-US&include_adult=false&page=1`,
      `${TMDB_API_URL}/search/tv?query=Game+of+Thrones&first_air_date_year=2011&language=en-US&include_adult=false&page=1`,
      `${TMDB_API_URL}/search/person?query=Christopher+Nolan&language=en-US&include_adult=false&page=1`,
      `${TMDB_API_URL}/movie/550?language=en-US`,
      `${TMDB_API_URL}/tv/1399?language=en-US`,
      `${TMDB_API_URL}/person/525?language=en-US`,
      `${TMDB_API_URL}/trending/movie/week?language=en-US&page=2`,
    ]);
  });

  it("rejects invalid inputs with 0 upstream calls, malformed lists, HTTP errors, 4 MiB responses, and mid-flight abort", async () => {
    expect(() => tmdbClient({}, async () => jsonResponse({}))).toThrow(/Reconnect TMDB/);

    let upstreamCalls = 0;
    const client = tmdbClient(AUTH_HEADERS, async () => {
      upstreamCalls++;
      return jsonResponse({ status_message: `bad ${SECRET}` }, 401);
    });

    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ["tmdb_search_movies", { query: "" }],
      ["tmdb_search_tv", { query: "x", extra: 1 }],
      ["tmdb_search_people", { query: "x", page: 0 }],
      ["tmdb_get_movie", { movieId: -1 }],
      ["tmdb_get_tv_show", { tvId: 0 }],
      ["tmdb_get_person", { personId: 1, language: "invalid_lang" }],
      ["tmdb_get_trending", { mediaType: "music", timeWindow: "week" }],
    ];
    for (const [tool, params] of invalidCases) {
      await expect(client.invoke(tool, params)).rejects.toMatchObject({ status: 422 });
    }
    expect(upstreamCalls).toBe(0);

    for (const status of [401, 403, 404, 429, 500]) {
      const errClient = tmdbClient(AUTH_HEADERS, async () => jsonResponse({ status_message: `leak ${SECRET}` }, status));
      const err = (await errClient.invoke("tmdb_get_movie", { movieId: 550 }).catch((e) => e)) as { status?: number; message?: unknown };
      expect(err.status).toBe(status === 500 ? 502 : status);
      expect(String(err.message)).not.toContain(SECRET);
    }

    const badList = tmdbClient(AUTH_HEADERS, async () => jsonResponse({ page: 1, results: [null] }, 200));
    await expect(badList.invoke("tmdb_search_movies", { query: "test" })).rejects.toMatchObject({
      status: 502,
      details: { code: "tmdb_invalid_response" },
    });

    const oversized = tmdbClient(AUTH_HEADERS, async () =>
      new Response("x".repeat(4 * 1024 * 1024 + 1024), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    await expect(oversized.invoke("tmdb_get_movie", { movieId: 550 })).rejects.toMatchObject({
      status: 502,
      details: { code: "tmdb_output_limit" },
    });

    const controller = new AbortController();
    const aborting = tmdbClient(
      AUTH_HEADERS,
      async (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
          controller.abort();
        }),
      controller.signal,
    );
    await expect(aborting.invoke("tmdb_get_movie", { movieId: 550 })).rejects.toMatchObject({
      status: 504,
      details: { code: "tmdb_deadline_exceeded" },
    });
  });
});
