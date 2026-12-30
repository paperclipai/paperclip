import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  PIXABAY_BASE_URL,
  PIXABAY_METHOD,
  PIXABAY_TOOLS,
  isCurrentPixabayCatalogEntry,
  isPixabayConnection,
  pixabayClient,
  pixabayRisk,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("pixabay connector", () => {
  it("registers in REST_CONNECTORS with reviewed read-only catalog and descriptor hashes", () => {
    const conn = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "pixabay",
        connectionMethodKey: PIXABAY_METHOD,
        url: PIXABAY_BASE_URL,
      },
    };
    expect(isPixabayConnection(conn)).toBe(true);
    expect(
      isPixabayConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "pixabay",
          connectionMethodKey: PIXABAY_METHOD,
          url: "https://evil.example/api",
        },
      }),
    ).toBe(false);
    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("pixabay");

    expect(PIXABAY_TOOLS.map(tool => tool.name)).toEqual([
      "pixabay_search_images",
      "pixabay_get_image",
      "pixabay_search_videos",
      "pixabay_get_video",
    ]);
    for (const tool of PIXABAY_TOOLS) {
      const risk = pixabayRisk(tool.name);
      expect(risk).toBe("read");
      expect(
        isCurrentPixabayCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, risk),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(true);
    }
    expect(pixabayRisk("pixabay_unlisted")).toBe("write");
  });

  it("injects key query param (stripping Authorization), handles all 4 read tools, and redacts raw + encoded keys", async () => {
    const secret = "px_key+123/abc=99";
    const encodedSecret = encodeURIComponent(secret);
    const calls: Array<{ url: string; method: string; auth: string | null }> = [];
    const client = pixabayClient({ Authorization: `Bearer ${secret}` }, async (url, init) => {
      const headers = new Headers(init.headers);
      calls.push({ url, method: init.method ?? "GET", auth: headers.get("authorization") });
      if (url.includes("/api/videos/")) {
        return jsonResponse({
          total: 100,
          totalHits: 100,
          hits: [
            {
              id: 244754,
              pageURL: `https://pixabay.com/videos/id-244754/?k=${encodedSecret}`,
              type: "film",
              tags: `ocean ${secret}`,
              duration: 30,
            },
          ],
        });
      }
      return jsonResponse({
        total: 5000,
        totalHits: 500,
        hits: [
          {
            id: 113735,
            pageURL: `https://pixabay.com/photos/flower-113735/?k=${encodedSecret}`,
            type: "photo",
            tags: `yellow flower ${secret}`,
          },
        ],
      });
    });

    const probed = await client.probe();
    expect(probed).toEqual({ connected: true, total: 5000, totalHits: 500, sampleCount: 1 });

    const imgs = (await client.invoke("pixabay_search_images", {
      q: "yellow flower",
      image_type: "photo",
      orientation: "horizontal",
      category: "nature",
      per_page: 5,
      page: 2,
    })) as { count: number; hits: Array<Record<string, unknown>> };
    expect(imgs.count).toBe(1);
    expect(JSON.stringify(imgs)).not.toContain(secret);
    expect(JSON.stringify(imgs)).not.toContain(encodedSecret);

    const img = (await client.invoke("pixabay_get_image", { id: 113735 })) as Record<string, unknown>;
    expect(img.id).toBe(113735);
    expect(JSON.stringify(img)).not.toContain(secret);

    const vids = (await client.invoke("pixabay_search_videos", {
      q: "ocean",
      video_type: "film",
      per_page: 4,
    })) as { count: number };
    expect(vids.count).toBe(1);
    expect(JSON.stringify(vids)).not.toContain(secret);
    expect(JSON.stringify(vids)).not.toContain(encodedSecret);

    const vid = (await client.invoke("pixabay_get_video", { id: 244754 })) as Record<string, unknown>;
    expect(vid.id).toBe(244754);
    expect(JSON.stringify(vid)).not.toContain(secret);

    expect(calls).toHaveLength(5);
    for (const call of calls) {
      expect(call.method).toBe("GET");
      expect(call.auth).toBeNull();
      expect(new URL(call.url).searchParams.get("key")).toBe(secret);
    }

    const searchImgUrl = new URL(calls[1]!.url);
    expect(searchImgUrl.origin + searchImgUrl.pathname).toBe(`${PIXABAY_BASE_URL}/`);
    expect(searchImgUrl.searchParams.get("q")).toBe("yellow flower");
    expect(searchImgUrl.searchParams.get("image_type")).toBe("photo");
    expect(searchImgUrl.searchParams.get("orientation")).toBe("horizontal");
    expect(searchImgUrl.searchParams.get("category")).toBe("nature");
    expect(searchImgUrl.searchParams.get("per_page")).toBe("5");
    expect(searchImgUrl.searchParams.get("page")).toBe("2");
    expect(searchImgUrl.searchParams.get("safesearch")).toBe("true");

    const getImgUrl = new URL(calls[2]!.url);
    expect(getImgUrl.origin + getImgUrl.pathname).toBe(`${PIXABAY_BASE_URL}/`);
    expect(getImgUrl.searchParams.get("id")).toBe("113735");

    const searchVidUrl = new URL(calls[3]!.url);
    expect(searchVidUrl.origin + searchVidUrl.pathname).toBe(`${PIXABAY_BASE_URL}/videos/`);
    expect(searchVidUrl.searchParams.get("q")).toBe("ocean");
    expect(searchVidUrl.searchParams.get("video_type")).toBe("film");
    expect(searchVidUrl.searchParams.get("per_page")).toBe("4");

    const getVidUrl = new URL(calls[4]!.url);
    expect(getVidUrl.origin + getVidUrl.pathname).toBe(`${PIXABAY_BASE_URL}/videos/`);
    expect(getVidUrl.searchParams.get("id")).toBe("244754");
  });

  it("rejects invalid arguments, per_page < 3, unknown keys, and unknown tools with zero upstream calls", async () => {
    const client = pixabayClient({ Authorization: "Bearer test_key" }, async () => {
      throw new Error("should not call upstream");
    });

    await expect(client.invoke("pixabay_search_images", { per_page: 2 })).rejects.toMatchObject({
      status: 422,
      details: { code: "pixabay_invalid_arguments" },
    });
    await expect(client.invoke("pixabay_search_images", { extra: 1 })).rejects.toMatchObject({
      status: 422,
      details: { code: "pixabay_invalid_arguments" },
    });
    await expect(client.invoke("pixabay_search_images", { q: "a".repeat(101) })).rejects.toMatchObject({
      status: 422,
      details: { code: "pixabay_invalid_arguments" },
    });
    await expect(client.invoke("pixabay_get_image", { id: 0 })).rejects.toMatchObject({
      status: 422,
      details: { code: "pixabay_invalid_arguments" },
    });
    await expect(client.invoke("pixabay_get_image", { id: 1, extra: 1 })).rejects.toMatchObject({
      status: 422,
      details: { code: "pixabay_invalid_arguments" },
    });
    await expect(client.invoke("pixabay_search_videos", { per_page: 2 })).rejects.toMatchObject({
      status: 422,
      details: { code: "pixabay_invalid_arguments" },
    });
    await expect(client.invoke("pixabay_search_videos", { video_type: "invalid" })).rejects.toMatchObject({
      status: 422,
      details: { code: "pixabay_invalid_arguments" },
    });
    await expect(client.invoke("pixabay_search_videos", { extra: 1 })).rejects.toMatchObject({
      status: 422,
      details: { code: "pixabay_invalid_arguments" },
    });
    await expect(client.invoke("pixabay_get_video", { id: -5 })).rejects.toMatchObject({
      status: 422,
      details: { code: "pixabay_invalid_arguments" },
    });
    await expect(client.invoke("pixabay_get_video", { id: 1, extra: 1 })).rejects.toMatchObject({
      status: 422,
      details: { code: "pixabay_invalid_arguments" },
    });
    await expect(client.invoke("pixabay_unknown", {})).rejects.toMatchObject({
      status: 404,
      details: { code: "pixabay_unknown_tool" },
    });
  });

  it("maps HTTP errors, guards malformed responses, handles missing get_by_id as 404, enforces 4 MiB cap, and respects AbortSignal", async () => {
    const authClient = pixabayClient({ Authorization: "Bearer bad" }, async () =>
      new Response("Invalid API key", { status: 401 }),
    );
    await expect(authClient.probe()).rejects.toMatchObject({
      status: 401,
      details: { code: "pixabay_auth_failed" },
    });

    const rateClient = pixabayClient({ Authorization: "Bearer ok" }, async () =>
      new Response("Rate limit exceeded", { status: 429 }),
    );
    await expect(rateClient.invoke("pixabay_search_images", { q: "cat" })).rejects.toMatchObject({
      status: 429,
      details: { code: "pixabay_rate_limited" },
    });

    const emptyClient = pixabayClient({ Authorization: "Bearer ok" }, async () =>
      jsonResponse({ total: 0, totalHits: 0, hits: [] }),
    );
    await expect(emptyClient.invoke("pixabay_get_image", { id: 999999 })).rejects.toMatchObject({
      status: 404,
      details: { code: "pixabay_not_found" },
    });

    for (const badBody of [{}, [], { total: 1, totalHits: 1, hits: "bad" }, { total: 1, totalHits: 1, hits: [{}] }]) {
      const badClient = pixabayClient({ Authorization: "Bearer ok" }, async () => jsonResponse(badBody));
      await expect(badClient.probe()).rejects.toMatchObject({
        status: 502,
        details: { code: "pixabay_invalid_response" },
      });
    }

    const oversizedClient = pixabayClient({ Authorization: "Bearer ok" }, async () =>
      new Response("x".repeat(4 * 1024 * 1024 + 64), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await expect(oversizedClient.invoke("pixabay_search_images", { q: "cat" })).rejects.toMatchObject({
      status: 502,
      details: { code: "pixabay_output_limit" },
    });

    const controller = new AbortController();
    controller.abort();
    const abortedClient = pixabayClient(
      { Authorization: "Bearer ok" },
      async () => jsonResponse({ total: 1, totalHits: 1, hits: [{ id: 1, pageURL: "https://pixabay.com/1" }] }),
      controller.signal,
    );
    await expect(abortedClient.probe()).rejects.toMatchObject({
      status: 504,
      details: { code: "pixabay_deadline_exceeded" },
    });
  });
});
