import { describe, expect, it } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import {
  MICROLINK_API_URL,
  MICROLINK_TOOLS,
  isCurrentMicrolinkCatalogEntry,
  isMicrolinkConnection,
  microlinkClient,
  microlinkRisk,
} from "./index.js";

const PRO_KEY = "ml_pro_secret_9a8b7c6d5e4f";
const PRO_HEADERS = { Authorization: `Bearer ${PRO_KEY}` };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Microlink reviewed REST connector", () => {
  it("registers in restConnectorFor, validates schemas, and maintains catalog parity", () => {
    expect(MICROLINK_TOOLS).toHaveLength(5);
    expect(isMicrolinkConnection({ transport: "rest_api", config: { sourceTemplateKey: "microlink" } })).toBe(true);
    expect(isMicrolinkConnection({ transport: "rest_api", config: { url: MICROLINK_API_URL } })).toBe(true);
    expect(isMicrolinkConnection({ transport: "rest_api", config: { serverUrl: `${MICROLINK_API_URL}/` } })).toBe(true);
    expect(isMicrolinkConnection({ transport: "mcp", config: { url: MICROLINK_API_URL } })).toBe(false);
    expect(
      restConnectorFor({ transport: "rest_api", config: { url: `${MICROLINK_API_URL}/` } })?.sourceTemplateKey,
    ).toBe("microlink");

    for (const tool of MICROLINK_TOOLS) {
      expect(tool.inputSchema.type).toBe("object");
      expect(microlinkRisk(tool.name)).toBe("read");
      expect(
        isCurrentMicrolinkCatalogEntry({
          toolName: tool.name,
          riskLevel: microlinkRisk(tool.name),
          schemaHash: stableHash(tool.inputSchema),
          versionHash: descriptorHash(tool, microlinkRisk(tool.name)),
        }),
      ).toBe(true);
    }
    expect(microlinkRisk("microlink_unknown")).toBe("write");
    expect(
      isCurrentMicrolinkCatalogEntry({
        toolName: "microlink_unknown",
        riskLevel: "read",
        schemaHash: null,
        versionHash: "stale",
      }),
    ).toBe(false);
  });

  it("supports keyless public probing and Pro x-api-key wire auth with secret redaction", async () => {
    const publicSeen: Array<{ url: string; auth: string | null; xApiKey: string | null }> = [];
    const publicClient = microlinkClient({}, async (url, init) => {
      const h = new Headers(init.headers);
      publicSeen.push({ url, auth: h.get("authorization"), xApiKey: h.get("x-api-key") });
      return jsonResponse({
        status: "success",
        statusCode: 200,
        data: { title: "Example public page", url: "https://example.com/" },
      });
    });
    const publicProbe = await publicClient.probe() as { ok: boolean; mode: string; title: string };
    expect(publicProbe).toEqual({ ok: true, mode: "public", title: "Example public page", statusCode: 200 });
    expect(publicSeen).toEqual([
      {
        url: "https://api.microlink.io/?url=https%3A%2F%2Fexample.com",
        auth: null,
        xApiKey: null,
      },
    ]);

    const proSeen: Array<{ url: string; auth: string | null; xApiKey: string | null }> = [];
    const proClient = microlinkClient(PRO_HEADERS, async (url, init) => {
      const h = new Headers(init.headers);
      proSeen.push({ url, auth: h.get("authorization"), xApiKey: h.get("x-api-key") });
      return jsonResponse({
        status: "success",
        statusCode: 200,
        data: { title: `Leaked ${PRO_KEY}`, url: "https://example.com/" },
      });
    });
    const proProbe = await proClient.probe() as { ok: boolean; mode: string; title: string };
    expect(proProbe.ok).toBe(true);
    expect(proProbe.mode).toBe("pro");
    expect(proProbe.title).not.toContain(PRO_KEY);
    expect(proSeen).toEqual([
      {
        url: "https://api.microlink.io/?url=https%3A%2F%2Fexample.com",
        auth: null,
        xApiKey: PRO_KEY,
      },
    ]);

    expect(() => microlinkClient({ Authorization: "Bearer bad key with space" }, async () => jsonResponse({}))).toThrow(
      /malformed/i,
    );
  });

  it("handles all 5 read tools with exact URLs, strips sensitive headers, and guards malformed responses", async () => {
    const seen: Array<{ method: string; url: string }> = [];
    const client = microlinkClient({}, async (url, init) => {
      seen.push({ method: init.method ?? "GET", url });
      if (url.includes("screenshot=true")) {
        return jsonResponse({
          status: "success",
          data: {
            url: "https://example.com/",
            screenshot: {
              url: "https://iad.microlink.io/shot.png",
              type: "png",
              size: 12000,
              size_pretty: "12 kB",
              width: 1280,
              height: 800,
            },
          },
        });
      }
      if (url.includes("pdf=true")) {
        return jsonResponse({
          status: "success",
          data: {
            url: "https://example.com/",
            pdf: {
              url: "https://iad.microlink.io/page.pdf",
              type: "pdf",
              size: 42000,
              size_pretty: "42 kB",
            },
          },
        });
      }
      if (url.includes("insights.technologies")) {
        return jsonResponse({
          status: "success",
          data: {
            url: "https://example.com/",
            insights: {
              technologies: [{ name: "Cloudflare", categories: ["CDN"] }],
            },
          },
        });
      }
      return jsonResponse({
        status: "success",
        statusCode: 200,
        redirects: ["https://www.example.com/"],
        headers: {
          "content-type": "text/html; charset=utf-8",
          server: "cloudflare",
          "set-cookie": "session=secret",
          authorization: "Bearer leaked",
        },
        data: {
          url: "https://example.com/",
          title: "Example Domain",
          description: "Documentation example.",
          publisher: "example.com",
          lang: "en",
        },
      });
    });

    const meta = await client.invoke("microlink_extract_metadata", {
      url: "https://example.com",
      prerender: false,
      palette: true,
    }) as { statusCode: number; metadata: Record<string, unknown> };
    expect(meta.statusCode).toBe(200);
    expect(meta.metadata.title).toBe("Example Domain");

    const shot = await client.invoke("microlink_capture_screenshot", {
      url: "https://example.com",
      fullPage: true,
      type: "png",
      viewportWidth: 1280,
      viewportHeight: 800,
      colorScheme: "dark",
    }) as { screenshot: Record<string, unknown> };
    expect(shot.screenshot.url).toBe("https://iad.microlink.io/shot.png");

    const pdf = await client.invoke("microlink_render_pdf", {
      url: "https://example.com",
      format: "A4",
      landscape: true,
      scale: 1,
    }) as { pdf: Record<string, unknown> };
    expect(pdf.pdf.url).toBe("https://iad.microlink.io/page.pdf");

    const hdrs = await client.invoke("microlink_inspect_headers", {
      url: "https://example.com",
      prerender: false,
    }) as { statusCode: number; redirects: unknown[]; headers: Record<string, unknown> };
    expect(hdrs.statusCode).toBe(200);
    expect(hdrs.redirects).toEqual(["https://www.example.com/"]);
    expect(hdrs.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(hdrs.headers["set-cookie"]).toBeUndefined();
    expect(hdrs.headers.authorization).toBeUndefined();

    const insights = await client.invoke("microlink_get_insights", {
      url: "https://example.com",
      technologies: true,
      lighthouse: false,
    }) as unknown as { insights: { technologies: Array<{ name: string }> } };
    expect(insights.insights.technologies[0]?.name).toBe("Cloudflare");

    expect(seen).toEqual([
      { method: "GET", url: "https://api.microlink.io/?url=https%3A%2F%2Fexample.com&prerender=false&palette=true" },
      {
        method: "GET",
        url: "https://api.microlink.io/?url=https%3A%2F%2Fexample.com&screenshot=true&meta=false&screenshot.fullPage=true&screenshot.type=png&viewport.width=1280&viewport.height=800&colorScheme=dark",
      },
      {
        method: "GET",
        url: "https://api.microlink.io/?url=https%3A%2F%2Fexample.com&pdf=true&meta=false&pdf.format=A4&pdf.landscape=true&pdf.scale=1",
      },
      { method: "GET", url: "https://api.microlink.io/?url=https%3A%2F%2Fexample.com&prerender=false" },
      {
        method: "GET",
        url: "https://api.microlink.io/?url=https%3A%2F%2Fexample.com&meta=false&insights.technologies=true&insights.lighthouse=false",
      },
    ]);

    for (const [toolName, badBody] of [
      ["microlink_extract_metadata", {}],
      ["microlink_extract_metadata", null],
      ["microlink_extract_metadata", { status: "fail", data: {} }],
      ["microlink_capture_screenshot", { status: "success", data: {} }],
      ["microlink_render_pdf", { status: "success", data: { pdf: {} } }],
      ["microlink_inspect_headers", { status: "success", data: {}, redirects: "not-an-array" }],
      ["microlink_get_insights", { status: "success", data: {} }],
    ] as const) {
      const badClient = microlinkClient({}, async () => jsonResponse(badBody));
      await expect(badClient.invoke(toolName, { url: "https://example.com" })).rejects.toMatchObject({
        status: 502,
        details: { code: "microlink_invalid_response" },
      });
    }
  });

  it("enforces 4 MiB output cap, mid-flight abort cancellation, and per-tool invalid/unknown argument rejection", async () => {
    const oversized = "x".repeat(4 * 1024 * 1024 + 128);
    const bigClient = microlinkClient({}, async () =>
      new Response(oversized, { status: 200, headers: { "content-type": "application/json" } }),
    );
    await expect(
      bigClient.invoke("microlink_extract_metadata", { url: "https://example.com" }),
    ).rejects.toMatchObject({
      status: 502,
      details: { code: "microlink_output_limit" },
    });

    const abortController = new AbortController();
    let dispatched = false;
    let signalAborted = false;
    let markDispatched!: () => void;
    const dispatchedPromise = new Promise<void>(resolve => {
      markDispatched = resolve;
    });
    const abortClient = microlinkClient(
      {},
      async (_url, init) => {
        dispatched = true;
        markDispatched();
        return await new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            signalAborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      },
      abortController.signal,
    );
    const pending = abortClient.invoke("microlink_extract_metadata", { url: "https://example.com" });
    await dispatchedPromise;
    abortController.abort();
    await expect(pending).rejects.toMatchObject({
      status: 504,
      details: { code: "microlink_deadline_exceeded" },
    });
    expect(dispatched).toBe(true);
    expect(signalAborted).toBe(true);

    let upstreamCalls = 0;
    const strictClient = microlinkClient({}, async () => {
      upstreamCalls++;
      return jsonResponse({ status: "success", data: {} });
    });
    const badCases: Array<[string, Record<string, unknown>]> = [
      ["microlink_extract_metadata", { url: "file:///etc/passwd" }],
      ["microlink_extract_metadata", { url: "https://user:pass@example.com" }],
      ["microlink_extract_metadata", { url: "http://localhost:3100" }],
      ["microlink_extract_metadata", { url: "http://127.0.0.1" }],
      ["microlink_extract_metadata", { url: "http://10.0.0.1" }],
      ["microlink_extract_metadata", { url: "http://172.16.0.1" }],
      ["microlink_extract_metadata", { url: "http://192.168.1.1" }],
      ["microlink_extract_metadata", { url: "http://169.254.169.254/latest/meta-data" }],
      ["microlink_extract_metadata", { url: "http://100.64.0.1" }],
      ["microlink_extract_metadata", { url: "http://0.0.0.0" }],
      ["microlink_extract_metadata", { url: "http://[::1]" }],
      ["microlink_extract_metadata", { url: "http://[fc00::1]" }],
      ["microlink_extract_metadata", { url: "http://[fe80::1]" }],
      ["microlink_extract_metadata", { url: "http://[::ffff:127.0.0.1]" }],
      ["microlink_extract_metadata", { url: "https://example.com", extra: 1 }],
      ["microlink_capture_screenshot", { url: "https://example.com", viewportWidth: 100 }],
      ["microlink_capture_screenshot", { url: "https://example.com", extra: 1 }],
      ["microlink_render_pdf", { url: "https://example.com", scale: 5 }],
      ["microlink_render_pdf", { url: "https://example.com", extra: 1 }],
      ["microlink_inspect_headers", { url: "ftp://example.com" }],
      ["microlink_inspect_headers", { url: "https://example.com", extra: 1 }],
      ["microlink_get_insights", { url: "not-a-url" }],
      ["microlink_get_insights", { url: "https://example.com", extra: 1 }],
    ];
    for (const [toolName, args] of badCases) {
      await expect(strictClient.invoke(toolName, args)).rejects.toMatchObject({
        status: 422,
        details: { code: "microlink_invalid_arguments" },
      });
    }
    expect(upstreamCalls).toBe(0);
  });

  it("maps HTTP 401/403, 400/422, 429, and 5xx provider failures without leaking Pro API keys", async () => {
    for (const [httpStatus, expectedStatus, pattern] of [
      [401, 401, /rejected this API key/i],
      [403, 401, /rejected this API key/i],
      [400, 422, /rejected the target URL/i],
      [422, 422, /rejected the target URL/i],
      [429, 429, /rate-limited/i],
      [500, 502, /HTTP 500/i],
    ] as const) {
      const errClient = microlinkClient(PRO_HEADERS, async () =>
        new Response(JSON.stringify({ status: "fail", message: `Error leaking ${PRO_KEY}` }), {
          status: httpStatus,
          headers: { "content-type": "application/json" },
        }),
      );
      let caught: unknown;
      try {
        await errClient.invoke("microlink_extract_metadata", { url: "https://example.com" });
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({ status: expectedStatus, details: { code: "microlink_request_failed" } });
      expect((caught as Error).message).toMatch(pattern);
      expect((caught as Error).message).not.toContain(PRO_KEY);
    }
  });
});
