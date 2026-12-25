import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  SCREENSHOTONE_BASE_URL,
  SCREENSHOTONE_METHOD,
  SCREENSHOTONE_TOOLS,
  isCurrentScreenshotOneCatalogEntry,
  isScreenshotOneConnection,
  screenshotOneClient,
  screenshotOneRisk,
} from "./index.js";

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

describe("screenshotone connector", () => {
  it("registers in REST_CONNECTORS with reviewed read-only catalog and descriptor hashes", () => {
    const conn = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "screenshotone",
        connectionMethodKey: SCREENSHOTONE_METHOD,
        url: SCREENSHOTONE_BASE_URL,
      },
    };
    expect(isScreenshotOneConnection(conn)).toBe(true);
    expect(
      isScreenshotOneConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "screenshotone",
          connectionMethodKey: SCREENSHOTONE_METHOD,
          url: "https://evil.example",
        },
      }),
    ).toBe(false);
    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("screenshotone");

    expect(SCREENSHOTONE_TOOLS.map(tool => tool.name)).toEqual([
      "screenshotone_get_usage",
      "screenshotone_take",
      "screenshotone_extract_md",
    ]);
    for (const tool of SCREENSHOTONE_TOOLS) {
      const risk = screenshotOneRisk(tool.name);
      expect(risk).toBe("read");
      expect(
        isCurrentScreenshotOneCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, risk),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(true);
    }
    expect(screenshotOneRisk("screenshotone_unlisted_tool")).toBe("write");
  });

  it("sends X-Access-Key (stripping Authorization), probes usage, captures screenshots, extracts markdown, and redacts secrets", async () => {
    const secret = "s1_live_secret_token_98765";
    const calls: Array<{ url: string; method: string; accessKey: string | null; authorization: string | null }> = [];
    const client = screenshotOneClient({ Authorization: `Bearer ${secret}` }, async (url, init) => {
      const headers = new Headers(init.headers);
      calls.push({
        url,
        method: init.method ?? "GET",
        accessKey: headers.get("x-access-key"),
        authorization: headers.get("authorization"),
      });
      if (url.startsWith(`${SCREENSHOTONE_BASE_URL}/usage`)) {
        return jsonResponse({
          total: 100,
          available: 98,
          used: 2,
          concurrency: { limit: 20, remaining: 20, reset: 1797176385827563968 },
          echo: `leaked ${secret}`,
        });
      }
      if (url.includes("format=markdown")) {
        return jsonResponse({
          screenshot_url: "https://files.screenshotonecache.com/example.md",
          metadata: { page_title: `Example ${secret}` },
        });
      }
      return jsonResponse({
        screenshot_url: "https://files.screenshotonecache.com/example.jpg",
        metadata: { image_size: { width: "800", height: "600" }, page_title: `Example ${secret}` },
      });
    });

    const probed = await client.probe();
    expect(probed).toEqual({ connected: true, total: 100, available: 98, used: 2 });

    const usage = (await client.invoke("screenshotone_get_usage", {})) as Record<string, unknown>;
    expect(usage.available).toBe(98);
    expect(JSON.stringify(usage)).not.toContain(secret);

    const shot = (await client.invoke("screenshotone_take", {
      url: "https://example.com",
      format: "jpg",
      viewport_width: 800,
      viewport_height: 600,
      block_ads: true,
      metadata_open_graph: true,
    })) as Record<string, unknown>;
    expect(shot.screenshot_url).toBe("https://files.screenshotonecache.com/example.jpg");
    expect(JSON.stringify(shot)).not.toContain(secret);

    const md = (await client.invoke("screenshotone_extract_md", {
      url: "https://example.com/docs",
      block_cookie_banners: true,
    })) as Record<string, unknown>;
    expect(md.screenshot_url).toBe("https://files.screenshotonecache.com/example.md");
    expect(JSON.stringify(md)).not.toContain(secret);

    expect(calls).toHaveLength(4);
    for (const call of calls) {
      expect(call.method).toBe("GET");
      expect(call.accessKey).toBe(secret);
      expect(call.authorization).toBeNull();
    }
    expect(calls[0]?.url).toBe(`${SCREENSHOTONE_BASE_URL}/usage`);
    expect(calls[1]?.url).toBe(`${SCREENSHOTONE_BASE_URL}/usage`);

    const takeUrl = new URL(calls[2]!.url);
    expect(takeUrl.origin + takeUrl.pathname).toBe(`${SCREENSHOTONE_BASE_URL}/take`);
    expect(takeUrl.searchParams.get("url")).toBe("https://example.com/");
    expect(takeUrl.searchParams.get("format")).toBe("jpg");
    expect(takeUrl.searchParams.get("response_type")).toBe("json");
    expect(takeUrl.searchParams.get("viewport_width")).toBe("800");
    expect(takeUrl.searchParams.get("viewport_height")).toBe("600");
    expect(takeUrl.searchParams.get("block_ads")).toBe("true");
    expect(takeUrl.searchParams.get("metadata_image_size")).toBe("true");
    expect(takeUrl.searchParams.get("metadata_page_title")).toBe("true");
    expect(takeUrl.searchParams.get("metadata_open_graph")).toBe("true");

    const mdUrl = new URL(calls[3]!.url);
    expect(mdUrl.origin + mdUrl.pathname).toBe(`${SCREENSHOTONE_BASE_URL}/take`);
    expect(mdUrl.searchParams.get("url")).toBe("https://example.com/docs");
    expect(mdUrl.searchParams.get("format")).toBe("markdown");
    expect(mdUrl.searchParams.get("response_type")).toBe("json");
    expect(mdUrl.searchParams.get("block_cookie_banners")).toBe("true");
    expect(mdUrl.searchParams.get("metadata_page_title")).toBe("true");
  });

  it("rejects invalid arguments, unknown keys, non-public URLs, private IPv4/IPv6 literals, and credentials in URLs", async () => {
    const client = screenshotOneClient({ Authorization: "Bearer test_key" }, async () => {
      throw new Error("should not call upstream");
    });

    await expect(client.invoke("screenshotone_get_usage", { extra: 1 })).rejects.toMatchObject({
      status: 422,
      details: { code: "screenshotone_invalid_arguments" },
    });
    await expect(client.invoke("screenshotone_take", { url: "https://example.com", extra: 1 })).rejects.toMatchObject({
      status: 422,
      details: { code: "screenshotone_invalid_arguments" },
    });
    await expect(client.invoke("screenshotone_extract_md", { url: "https://example.com", extra: 1 })).rejects.toMatchObject({
      status: 422,
      details: { code: "screenshotone_invalid_arguments" },
    });
    await expect(client.invoke("screenshotone_take", { url: "https://example.com", format: "bmp" })).rejects.toMatchObject({
      status: 422,
      details: { code: "screenshotone_invalid_arguments" },
    });
    await expect(client.invoke("screenshotone_take", { url: "https://example.com", viewport_width: 50 })).rejects.toMatchObject({
      status: 422,
      details: { code: "screenshotone_invalid_arguments" },
    });
    await expect(client.invoke("screenshotone_take", { url: "https://example.com", delay: 16 })).rejects.toMatchObject({
      status: 422,
      details: { code: "screenshotone_invalid_arguments" },
    });
    await expect(client.invoke("screenshotone_extract_md", { url: "https://example.com", delay: 16 })).rejects.toMatchObject({
      status: 422,
      details: { code: "screenshotone_invalid_arguments" },
    });

    const badUrls = [
      "file:///etc/passwd",
      "ftp://example.com",
      "https://user:pass@example.com",
      "http://localhost:3100",
      "http://sub.localhost/test",
      "http://service.internal/health",
      "http://printer.local",
      "http://127.0.0.1/",
      "http://10.0.0.1/",
      "http://169.254.169.254/latest/meta-data/",
      "http://172.16.0.1/",
      "http://192.168.1.1/",
      "http://100.64.0.1/",
      "http://[::1]/",
      "http://[fc00::1]/",
      "http://[fe80::1]/",
      "http://[::ffff:127.0.0.1]/",
      "http://[::ffff:7f00:1]/",
    ];
    for (const url of badUrls) {
      await expect(client.invoke("screenshotone_take", { url })).rejects.toMatchObject({
        status: 422,
        details: { code: "screenshotone_invalid_arguments" },
      });
      await expect(client.invoke("screenshotone_extract_md", { url })).rejects.toMatchObject({
        status: 422,
        details: { code: "screenshotone_invalid_arguments" },
      });
    }

    await expect(client.invoke("screenshotone_unknown", {})).rejects.toMatchObject({
      status: 404,
      details: { code: "screenshotone_unknown_tool" },
    });
  });

  it("maps auth/rate/server errors, guards invalid response shapes, enforces 4 MiB cap, and respects AbortSignal", async () => {
    const authClient = screenshotOneClient({ Authorization: "Bearer bad" }, async () =>
      jsonResponse({ is_successful: false, error_code: "access_key_invalid" }, 401),
    );
    await expect(authClient.probe()).rejects.toMatchObject({
      status: 401,
      details: { code: "screenshotone_auth_failed" },
    });

    const rateClient = screenshotOneClient({ Authorization: "Bearer ok" }, async () =>
      jsonResponse({ is_successful: false, error_code: "rate_limit_exceeded" }, 429),
    );
    await expect(rateClient.invoke("screenshotone_take", { url: "https://example.com" })).rejects.toMatchObject({
      status: 429,
      details: { code: "screenshotone_rate_limited" },
    });

    const badUsageClient = screenshotOneClient({ Authorization: "Bearer ok" }, async () =>
      jsonResponse(["unexpected-array"]),
    );
    await expect(badUsageClient.probe()).rejects.toMatchObject({
      status: 502,
      details: { code: "screenshotone_invalid_response" },
    });

    const badTakeClient = screenshotOneClient({ Authorization: "Bearer ok" }, async () =>
      jsonResponse({ metadata: { page_title: "Missing url" } }),
    );
    await expect(badTakeClient.invoke("screenshotone_take", { url: "https://example.com" })).rejects.toMatchObject({
      status: 502,
      details: { code: "screenshotone_invalid_response" },
    });

    const oversizedClient = screenshotOneClient({ Authorization: "Bearer ok" }, async () =>
      new Response("x".repeat(4 * 1024 * 1024 + 64), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await expect(oversizedClient.invoke("screenshotone_get_usage", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "screenshotone_output_limit" },
    });

    const controller = new AbortController();
    controller.abort();
    const abortedClient = screenshotOneClient(
      { Authorization: "Bearer ok" },
      async () => jsonResponse({ total: 100, available: 100, used: 0 }),
      controller.signal,
    );
    await expect(abortedClient.probe()).rejects.toMatchObject({
      status: 504,
      details: { code: "screenshotone_deadline_exceeded" },
    });
  });
});
