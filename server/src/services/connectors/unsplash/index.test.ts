import { describe, expect, it } from "vitest";
import { HttpError } from "../../../errors.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  UNSPLASH_API_URL,
  UNSPLASH_METHOD,
  UNSPLASH_TOOLS,
  isCurrentUnsplashCatalogEntry,
  isUnsplashConnection,
  unsplashClient,
  unsplashRisk,
  type UnsplashRequest,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const samplePhoto = {
  id: "abc123_XYZ",
  slug: "mountain-sunrise",
  description: "Sunrise over alpine peaks",
  alt_description: "Snowy mountains at dawn",
  width: 4000,
  height: 3000,
  color: "#263238",
  likes: 420,
  created_at: "2026-01-15T10:00:00Z",
  urls: {
    raw: "https://images.unsplash.com/photo-1?raw",
    full: "https://images.unsplash.com/photo-1?full",
    regular: "https://images.unsplash.com/photo-1?regular",
    small: "https://images.unsplash.com/photo-1?small",
    thumb: "https://images.unsplash.com/photo-1?thumb",
  },
  links: { html: "https://unsplash.com/photos/mountain-sunrise" },
  user: {
    name: "Jane Photographer",
    username: "janephoto",
    links: { html: "https://unsplash.com/@janephoto" },
  },
};

describe("Unsplash REST connector", () => {
  it("matches only host-pinned Unsplash connections and exposes current catalog parity", () => {
    const valid = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "unsplash",
        connectionMethodKey: UNSPLASH_METHOD,
        url: UNSPLASH_API_URL,
      },
    };
    expect(isUnsplashConnection(valid)).toBe(true);
    expect(restConnectorFor(valid)?.sourceTemplateKey).toBe("unsplash");
    expect(isUnsplashConnection({
      transport: "rest_api",
      config: { ...valid.config, url: "https://evil.example" },
    })).toBe(false);
    expect(isUnsplashConnection({ ...valid, transport: "mcp_remote" })).toBe(false);

    expect(UNSPLASH_TOOLS).toHaveLength(7);
    for (const tool of UNSPLASH_TOOLS) {
      const risk = unsplashRisk(tool.name);
      expect(risk).toBe("read");
      expect(tool.inputSchema).toMatchObject({ type: "object" });
      expect(isCurrentUnsplashCatalogEntry({
        toolName: tool.name,
        versionHash: descriptorHash(tool, risk),
        schemaHash: stableHash(tool.inputSchema),
        riskLevel: risk,
      })).toBe(true);
    }
    expect(unsplashRisk("unsplash_nonexistent")).toBe("destructive");
  });

  it("sends Authorization: Client-ID and Accept-Version: v1 and executes probe plus all 7 tools", async () => {
    const calls: Array<{ url: string; auth: string | null; version: string | null }> = [];
    const request: UnsplashRequest = async (url, init) => {
      const hdrs = new Headers(init.headers);
      calls.push({ url, auth: hdrs.get("Authorization"), version: hdrs.get("Accept-Version") });
      if (url.includes("/search/photos?")) {
        return jsonResponse({ total: 10005, total_pages: 1001, results: [samplePhoto] });
      }
      if (url.includes("/search/collections?")) {
        return jsonResponse({
          total: 250,
          total_pages: 25,
          results: [{
            id: "304898",
            title: "Office",
            description: "Workspace setups",
            total_photos: 377,
            published_at: "2026-01-01T00:00:00Z",
            links: { html: "https://unsplash.com/collections/304898/office" },
            user: { username: "curator" },
          }],
        });
      }
      if (url.includes("/photos/random")) {
        return jsonResponse(samplePhoto);
      }
      if (url.endsWith("/photos/abc123_XYZ")) {
        return jsonResponse(samplePhoto);
      }
      if (url.includes("/topics")) {
        return jsonResponse([{
          id: "w15HfQoyzXU",
          slug: "nature",
          title: "Nature",
          description: "Wild landscapes",
          featured: true,
          total_photos: 9500,
          links: { html: "https://unsplash.com/t/nature" },
        }]);
      }
      if (url.includes("/users/janephoto/photos")) {
        return jsonResponse([samplePhoto]);
      }
      if (url.includes("/photos")) {
        return jsonResponse([samplePhoto]);
      }
      return jsonResponse({ errors: ["Not Found"] }, 404);
    };

    const client = unsplashClient({ Authorization: "Bearer unsplash-access-key-999" }, request);

    expect(await client.probe()).toEqual({ ok: true, samplePhotoId: "abc123_XYZ" });

    expect(await client.invoke("unsplash_search_photos", {
      query: "mountains",
      perPage: 2,
      orientation: "landscape",
      orderBy: "relevant",
    })).toMatchObject({ total: 10005, results: [{ id: "abc123_XYZ" }] });

    expect(await client.invoke("unsplash_get_photo", { id: "abc123_XYZ" })).toMatchObject({
      id: "abc123_XYZ",
      photographer: { username: "janephoto" },
    });

    expect(await client.invoke("unsplash_get_random_photo", { query: "mountains", orientation: "landscape" })).toMatchObject({
      photos: [{ id: "abc123_XYZ" }],
    });

    expect(await client.invoke("unsplash_list_photos", { perPage: 2, orderBy: "popular" })).toMatchObject({
      photos: [{ id: "abc123_XYZ" }],
    });

    expect(await client.invoke("unsplash_search_collections", { query: "office", perPage: 2 })).toMatchObject({
      total: 250,
      results: [{ id: "304898", title: "Office" }],
    });

    expect(await client.invoke("unsplash_list_topics", { perPage: 2, orderBy: "featured" })).toMatchObject({
      topics: [{ slug: "nature", title: "Nature" }],
    });

    expect(await client.invoke("unsplash_get_user_photos", { username: "janephoto", perPage: 2 })).toMatchObject({
      photos: [{ id: "abc123_XYZ" }],
    });

    expect(calls).toHaveLength(8);
    for (const call of calls) {
      expect(call.auth).toBe("Client-ID unsplash-access-key-999");
      expect(call.version).toBe("v1");
    }
    expect(calls[1].url).toBe("https://api.unsplash.com/search/photos?query=mountains&per_page=2&order_by=relevant&orientation=landscape");
    expect(calls[2].url).toBe("https://api.unsplash.com/photos/abc123_XYZ");
    expect(calls[7].url).toBe("https://api.unsplash.com/users/janephoto/photos?per_page=2");
  });

  it("rejects invalid and unknown-key inputs across all 7 tools without sending upstream requests", async () => {
    let calls = 0;
    const request: UnsplashRequest = async () => {
      calls += 1;
      return jsonResponse([]);
    };
    const client = unsplashClient({ Authorization: "Bearer unsplash-key" }, request);

    const badCases: Array<[string, Record<string, unknown>]> = [
      ["unsplash_search_photos", {}],
      ["unsplash_search_photos", { query: "sky", extra: 1 }],
      ["unsplash_get_photo", { id: "../secret" }],
      ["unsplash_get_photo", { id: "abc123", extra: true }],
      ["unsplash_get_random_photo", { count: 25 }],
      ["unsplash_get_random_photo", { extra: true }],
      ["unsplash_list_photos", { perPage: 50 }],
      ["unsplash_list_photos", { extra: true }],
      ["unsplash_search_collections", {}],
      ["unsplash_search_collections", { query: "desk", extra: true }],
      ["unsplash_list_topics", { orderBy: "invalid" }],
      ["unsplash_list_topics", { extra: true }],
      ["unsplash_get_user_photos", { username: "a/b" }],
      ["unsplash_get_user_photos", { username: "janephoto", extra: true }],
    ];

    for (const [tool, input] of badCases) {
      await expect(client.invoke(tool, input)).rejects.toMatchObject({
        status: 422,
        details: { code: "unsplash_arguments_invalid" },
      });
    }
    await expect(client.invoke("unsplash_unknown", {})).rejects.toMatchObject({
      status: 404,
      details: { code: "unsplash_tool_not_found" },
    });
    expect(calls).toBe(0);
  });

  it("rejects malformed 200 payloads, redacts full access keys, enforces 4 MiB cap, and handles timeouts", async () => {
    const secret = "uKey_SecretToken_987654";
    const malformed = unsplashClient(
      { Authorization: `Bearer ${secret}` },
      async () => jsonResponse({ errors: ["Unavailable"] }),
    );
    await expect(malformed.invoke("unsplash_search_photos", { query: "sky" })).rejects.toMatchObject({
      status: 502,
      details: { code: "unsplash_invalid_response" },
    });
    await expect(malformed.invoke("unsplash_list_topics", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "unsplash_invalid_response" },
    });

    const nullList = unsplashClient(
      { Authorization: `Bearer ${secret}` },
      async () => jsonResponse([null]),
    );
    await expect(nullList.invoke("unsplash_get_random_photo", { count: 2 })).rejects.toMatchObject({
      status: 502,
      details: { code: "unsplash_invalid_response" },
    });
    await expect(nullList.invoke("unsplash_list_photos", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "unsplash_invalid_response" },
    });

    const missingIdSearch = unsplashClient(
      { Authorization: `Bearer ${secret}` },
      async () => jsonResponse({ total: 1, total_pages: 1, results: [{ slug: "no-id" }] }),
    );
    await expect(missingIdSearch.invoke("unsplash_search_photos", { query: "sky" })).rejects.toMatchObject({
      status: 502,
      details: { code: "unsplash_invalid_response" },
    });
    await expect(missingIdSearch.invoke("unsplash_search_collections", { query: "office" })).rejects.toMatchObject({
      status: 502,
      details: { code: "unsplash_invalid_response" },
    });

    const echoed = unsplashClient(
      { Authorization: `Bearer ${secret}` },
      async () => jsonResponse([{ ...samplePhoto, description: `Key ${secret} echoed` }]),
    );
    const sanitized = await echoed.invoke("unsplash_list_photos", {}) as { photos: Array<{ description: string }> };
    expect(sanitized.photos[0].description).not.toContain(secret);
    expect(sanitized.photos[0].description).not.toContain(secret.slice(0, 6));

    for (const [status, expectedStatus, expectedCode] of [
      [401, 401, "unsplash_unauthorized"],
      [403, 403, "unsplash_unauthorized"],
      [404, 404, "unsplash_not_found"],
      [429, 429, "unsplash_rate_limited"],
      [500, 502, "unsplash_request_failed"],
    ] as const) {
      const failing = unsplashClient(
        { Authorization: `Bearer ${secret}` },
        async () => jsonResponse({ errors: [`Failed for ${secret}`] }, status),
      );
      const err = await failing.invoke("unsplash_list_photos", {}).catch((thrown: unknown) => thrown);
      expect(err).toBeInstanceOf(HttpError);
      if (!(err instanceof HttpError)) throw new Error("Expected HttpError");
      expect(err.status).toBe(expectedStatus);
      expect(err.details).toMatchObject({ code: expectedCode });
      expect(err.message).not.toContain(secret);
    }

    const huge = unsplashClient(
      { Authorization: `Bearer ${secret}` },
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
    await expect(huge.invoke("unsplash_list_photos", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "unsplash_output_limit" },
    });

    const controller = new AbortController();
    const slow = unsplashClient(
      { Authorization: `Bearer ${secret}` },
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")));
          controller.abort(new DOMException("timeout", "TimeoutError"));
        }),
      controller.signal,
      Date.now() + 5_000,
    );
    await expect(slow.invoke("unsplash_list_photos", {})).rejects.toMatchObject({
      status: 504,
      details: { code: "unsplash_deadline_exceeded" },
    });
  });
});
