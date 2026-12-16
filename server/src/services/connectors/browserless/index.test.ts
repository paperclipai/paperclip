import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  BROWSERLESS_DEFAULT_URL,
  BROWSERLESS_METHOD,
  BROWSERLESS_TOOLS,
  browserlessClient,
  browserlessRisk,
  isCurrentBrowserlessCatalogEntry,
} from "./index.js";

const TEST_TOKEN = "bl_test_secret_token_99887766";
const HEADERS = { Authorization: `Bearer ${TEST_TOKEN}` };

describe("Browserless REST connector", () => {
  it("matches restConnectorFor and exposes 4 valid read-only tools", () => {
    expect(restConnectorFor({
      transport: "rest_api",
      config: { sourceTemplateKey: "browserless", url: BROWSERLESS_DEFAULT_URL, connectionMethodKey: BROWSERLESS_METHOD },
    })?.sourceTemplateKey).toBe("browserless");
    expect(restConnectorFor({
      transport: "rest_api",
      config: { sourceTemplateKey: "browserless", url: `${BROWSERLESS_DEFAULT_URL}/`, connectionMethodKey: BROWSERLESS_METHOD },
    })?.sourceTemplateKey).toBe("browserless");
    expect(restConnectorFor({
      transport: "rest_api",
      config: { sourceTemplateKey: "browserless", url: "https://example.com", connectionMethodKey: BROWSERLESS_METHOD },
    })).toBeUndefined();

    expect(BROWSERLESS_TOOLS).toHaveLength(4);
    for (const tool of BROWSERLESS_TOOLS) {
      expect(browserlessRisk(tool.name)).toBe("read");
      expect(tool.inputSchema.type).toBe("object");
      expect(isCurrentBrowserlessCatalogEntry({
        toolName: tool.name,
        versionHash: descriptorHash(tool, browserlessRisk(tool.name)),
        schemaHash: stableHash(tool.inputSchema),
        riskLevel: browserlessRisk(tool.name),
      })).toBe(true);
      expect(isCurrentBrowserlessCatalogEntry({
        toolName: tool.name,
        versionHash: "stale",
        schemaHash: null,
        riskLevel: "read",
      })).toBe(false);
    }
    expect(browserlessRisk("unknown_tool")).toBe("write");
  });

  it("executes probe and all 4 tools with exact URLs, stripped Authorization header, and validated payloads", async () => {
    const calls: Array<{ method: string; url: string; authHeader: string | null; body: unknown }> = [];
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const pdfBytes = Buffer.from("%PDF-1.4\n%test\n");

    const client = browserlessClient(HEADERS, async (url, init) => {
      const headers = new Headers(init.headers);
      calls.push({
        method: init.method ?? "GET",
        url,
        authHeader: headers.get("authorization"),
        body: typeof init.body === "string" ? JSON.parse(init.body) : null,
      });
      const parsed = new URL(url);
      if (parsed.pathname === "/content") {
        const parsedBody = typeof init.body === "string" ? JSON.parse(init.body) : {};
        const html = parsedBody.html
          ? "<html><body><p>ok</p></body></html>"
          : `<html><title>Example</title><body>leaked ${TEST_TOKEN}</body></html>`;
        return new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
      }
      if (parsed.pathname === "/scrape") {
        return new Response(JSON.stringify({
          data: [{
            selector: "a",
            results: [{ text: "Learn more", html: "Learn more", attributes: [{ name: "href", value: "https://iana.org" }] }],
          }],
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (parsed.pathname === "/screenshot") {
        return new Response(pngBytes, { status: 200, headers: { "content-type": "image/png" } });
      }
      if (parsed.pathname === "/pdf") {
        return new Response(pdfBytes, { status: 200, headers: { "content-type": "application/pdf" } });
      }
      return new Response("not found", { status: 404 });
    });

    const probeRes = await client.probe();
    expect(probeRes).toEqual({ ok: true, endpoint: BROWSERLESS_DEFAULT_URL });

    const content = await client.invoke("browserless_get_content", {
      url: "https://example.com",
      waitUntil: "networkidle2",
      maxChars: 500,
    }) as Record<string, unknown>;
    expect(content.html).toContain("[REDACTED]");
    expect(String(content.html)).not.toContain(TEST_TOKEN);

    const scrape = await client.invoke("browserless_scrape", {
      url: "https://example.com",
      selectors: ["a"],
    }) as { data: Array<{ selector: string; count: number }> };
    expect(scrape.data[0]?.selector).toBe("a");
    expect(scrape.data[0]?.count).toBe(1);

    const shot = await client.invoke("browserless_screenshot", {
      url: "https://example.com",
      type: "png",
      fullPage: true,
      width: 1280,
      height: 720,
    }) as Record<string, unknown>;
    expect(shot.contentType).toBe("image/png");
    expect(shot.base64).toBe(pngBytes.toString("base64"));

    const pdf = await client.invoke("browserless_generate_pdf", {
      url: "https://example.com",
      format: "Letter",
      printBackground: true,
    }) as Record<string, unknown>;
    expect(pdf.contentType).toBe("application/pdf");
    expect(pdf.base64).toBe(pdfBytes.toString("base64"));

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `POST ${BROWSERLESS_DEFAULT_URL}/content?token=${TEST_TOKEN}`,
      `POST ${BROWSERLESS_DEFAULT_URL}/content?token=${TEST_TOKEN}`,
      `POST ${BROWSERLESS_DEFAULT_URL}/scrape?token=${TEST_TOKEN}`,
      `POST ${BROWSERLESS_DEFAULT_URL}/screenshot?token=${TEST_TOKEN}`,
      `POST ${BROWSERLESS_DEFAULT_URL}/pdf?token=${TEST_TOKEN}`,
    ]);
    for (const c of calls) {
      expect(c.authHeader).toBeNull();
    }
  });

  it("rejects private/local/credentialed URLs and strict invalid inputs with zero upstream calls", async () => {
    let calls = 0;
    const client = browserlessClient(HEADERS, async () => {
      calls += 1;
      return new Response("{}", { status: 200 });
    });

    const badUrls = [
      "http://localhost/admin",
      "http://127.0.0.1/secret",
      "http://10.0.0.1/internal",
      "http://169.254.169.254/latest/meta-data",
      "http://172.16.0.1/",
      "http://192.168.1.1/",
      "http://[::1]/",
      "http://[::ffff:127.0.0.1]/",
      "https://user:pass@example.com/",
      "file:///etc/passwd",
      "ftp://example.com/file",
    ];
    for (const url of badUrls) {
      await expect(client.invoke("browserless_get_content", { url })).rejects.toMatchObject({
        status: 422,
        details: { code: "browserless_invalid_arguments" },
      });
    }

    const badInputs: Array<[string, Record<string, unknown>]> = [
      ["browserless_get_content", { url: "https://example.com", extra: true }],
      ["browserless_scrape", { url: "https://example.com", selectors: [] }],
      ["browserless_screenshot", { url: "https://example.com", width: 100 }],
      ["browserless_generate_pdf", { url: "https://example.com", format: "A0" }],
    ];
    for (const [tool, params] of badInputs) {
      await expect(client.invoke(tool, params)).rejects.toMatchObject({
        status: 422,
        details: { code: "browserless_invalid_arguments" },
      });
    }

    expect(calls).toBe(0);
  });

  it("handles malformed payloads, HTTP errors with token redaction, 4 MiB limit, and timeouts", async () => {
    const nullListClient = browserlessClient(HEADERS, async () =>
      new Response(JSON.stringify({ data: [null] }), { status: 200, headers: { "content-type": "application/json" } }),
    );
    await expect(nullListClient.invoke("browserless_scrape", { url: "https://example.com", selectors: ["h1"] }))
      .rejects.toMatchObject({ status: 502, details: { code: "browserless_invalid_response" } });

    const badProbeClient = browserlessClient(HEADERS, async () =>
      new Response("<html><body>unexpected</body></html>", { status: 200, headers: { "content-type": "text/html" } }),
    );
    await expect(badProbeClient.probe()).rejects.toMatchObject({
      status: 502,
      details: { code: "browserless_invalid_response" },
    });

    for (const [status, expectedStatus, expectedCode] of [
      [401, 401, "browserless_auth_failed"],
      [403, 403, "browserless_auth_failed"],
      [408, 504, "browserless_page_timeout"],
      [429, 429, "browserless_rate_limited"],
      [500, 502, "browserless_request_failed"],
    ] as const) {
      const errClient = browserlessClient(HEADERS, async () =>
        new Response(`Upstream error for token=${TEST_TOKEN}`, { status }),
      );
      await errClient.invoke("browserless_get_content", { url: "https://example.com" }).then(
        () => { throw new Error("expected rejection"); },
        (err: { status: number; message: string; details?: { code?: string } }) => {
          expect(err.status).toBe(expectedStatus);
          expect(err.details?.code).toBe(expectedCode);
          expect(err.message).not.toContain(TEST_TOKEN);
        },
      );
    }

    const hugeClient = browserlessClient(HEADERS, async () =>
      new Response(Buffer.alloc(4 * 1024 * 1024 + 16, 0x61), { status: 200, headers: { "content-type": "text/html" } }),
    );
    await expect(hugeClient.invoke("browserless_get_content", { url: "https://example.com" }))
      .rejects.toMatchObject({ status: 502, details: { code: "browserless_output_limit" } });

    const aborted = new AbortController();
    aborted.abort();
    const abortedClient = browserlessClient(HEADERS, async () => new Response("ok"), aborted.signal);
    await expect(abortedClient.invoke("browserless_get_content", { url: "https://example.com" }))
      .rejects.toMatchObject({ status: 504, details: { code: "browserless_deadline_exceeded" } });

    let probeSignalPresent = false;
    const defaultDeadlineClient = browserlessClient(HEADERS, async (_url, init) => {
      probeSignalPresent = Boolean(init.signal);
      return new Response("<html><body><p>ok</p></body></html>", { status: 200, headers: { "content-type": "text/html" } });
    });
    expect(await defaultDeadlineClient.probe()).toEqual({ ok: true, endpoint: BROWSERLESS_DEFAULT_URL });
    expect(probeSignalPresent).toBe(true);

    let errorStreamCancelled = false;
    const hugeErrorStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(8192).fill(0x78));
      },
      cancel() {
        errorStreamCancelled = true;
      },
    });
    const hugeErrClient = browserlessClient(HEADERS, async () => new Response(hugeErrorStream, { status: 500 }));
    await expect(hugeErrClient.invoke("browserless_get_content", { url: "https://example.com" }))
      .rejects.toMatchObject({ status: 502, details: { code: "browserless_request_failed" } });
    expect(errorStreamCancelled).toBe(true);
  });
});
