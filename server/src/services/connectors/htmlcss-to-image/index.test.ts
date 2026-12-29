import { describe, expect, it, vi } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import {
  HCTI_API_URL,
  HCTI_CATALOG_TOOLS,
  HCTI_METHOD,
  HCTI_TOOLS,
  hctiClient,
  hctiRisk,
  isCurrentHctiCatalogEntry,
  isHctiConnection,
} from "./index.js";

const USER_ID = "01HTESTUSERID0000000000000";
const API_KEY = "hcti_secret_api_key_value";
const IMAGE_ID = "01a26e22-a704-762a-b5d9-8764c011ce5d";
const EXPECTED_BASIC = `Basic ${Buffer.from(`${USER_ID}:${API_KEY}`, "utf8").toString("base64")}`;

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("HCTI REST connector", () => {
  it("registers in restConnectorFor, checks transport/template/method/url, and validates risk + catalog currency", () => {
    const validConn = {
      transport: "rest_api",
      config: { sourceTemplateKey: "htmlcss-to-image", connectionMethodKey: HCTI_METHOD, url: HCTI_API_URL },
    };
    expect(restConnectorFor(validConn)?.sourceTemplateKey).toBe("htmlcss-to-image");
    expect(isHctiConnection(validConn)).toBe(true);
    expect(isHctiConnection({ transport: "mcp", config: validConn.config })).toBe(false);
    expect(
      isHctiConnection({
        transport: "rest_api",
        config: { sourceTemplateKey: "htmlcss-to-image", connectionMethodKey: HCTI_METHOD, url: "https://evil.example/v1" },
      }),
    ).toBe(false);

    expect(hctiRisk("hcti_get_usage")).toBe("read");
    expect(hctiRisk("hcti_create_image")).toBe("write");
    expect(hctiRisk("hcti_delete_image")).toBe("destructive");
    expect(hctiRisk("hcti_unknown")).toBe("destructive");

    const first = HCTI_CATALOG_TOOLS[0]!;
    expect(
      isCurrentHctiCatalogEntry({
        toolName: first.name,
        schemaHash: stableHash(first.inputSchema),
        versionHash: descriptorHash(first, "read"),
        riskLevel: "read",
      }),
    ).toBe(true);
    expect(
      isCurrentHctiCatalogEntry({
        toolName: first.name,
        schemaHash: "stale",
        versionHash: "stale",
        riskLevel: "read",
      }),
    ).toBe(false);
  });

  it("invokes all 5 tools with exact URLs, methods, decoded POST bodies, and HTTP Basic auth header", async () => {
    const seen: Array<{ url: string; method: string; headers: Record<string, string>; body?: unknown }> = [];
    const request = vi.fn(async (url: string, init: RequestInit) => {
      const headers = (init.headers ?? {}) as Record<string, string>;
      const method = (init.method ?? "GET").toUpperCase();
      seen.push({
        url,
        method,
        headers,
        body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      });

      if (url === "https://hcti.io/v1/usage" && method === "GET") {
        return jsonResponse({
          data: { hour: { "2026-12-13T06:00:00Z": 1 }, day: { "2026-12-13T00:00:00Z": 1 }, month: { "2026-12-01T00:00:00Z": 1 } },
          per_billing_period: [{ total_images: 1, start: "2026-12-13T06:39:51Z", end: "2027-01-13T06:39:51Z" }],
        });
      }
      if (url === "https://hcti.io/v1/template?page_start=cursor_1" && method === "GET") {
        return jsonResponse({
          data: [{ template_id: "t-id-123", name: "Social Card", template_version: 2, created_at: "2026-12-13T06:00:00Z" }],
          pagination: { next_page_start: null },
        });
      }
      if (url === "https://hcti.io/v1/image" && method === "POST") {
        return jsonResponse({ url: `https://hcti.io/v1/image/${IMAGE_ID}` }, 200);
      }
      if (url === "https://hcti.io/v1/template" && method === "POST") {
        return jsonResponse({ template_id: "t-id-999", template_version: 1, name: "Banner" }, 200);
      }
      if (url === `https://hcti.io/v1/image/${IMAGE_ID}` && method === "DELETE") {
        return new Response(null, { status: 202 });
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });

    const client = hctiClient({ Authorization: `Bearer ${API_KEY}` }, request, USER_ID);
    await expect(client.probe()).resolves.toEqual({ connected: true, billingPeriodImages: 1 });

    const usage = await client.invoke("hcti_get_usage", {});
    const templates = await client.invoke("hcti_list_templates", { pageStart: "cursor_1" });
    const createdImg = await client.invoke("hcti_create_image", {
      html: "<h1>Hello</h1>",
      css: "h1 { color: red; }",
      googleFonts: "Roboto",
      viewportWidth: 1200,
      viewportHeight: 630,
      deviceScale: 2,
    });
    const createdTpl = await client.invoke("hcti_create_template", {
      html: "<div>{{title}}</div>",
      css: "div { padding: 16px; }",
      name: "Banner",
      msDelay: 250,
    });
    const deleted = await client.invoke("hcti_delete_image", { imageId: IMAGE_ID });

    expect(usage).toMatchObject({ perBillingPeriod: [{ totalImages: 1, start: "2026-12-13T06:39:51Z", end: "2027-01-13T06:39:51Z" }] });
    expect(templates).toMatchObject({ count: 1, templates: [expect.objectContaining({ templateId: "t-id-123", name: "Social Card" })] });
    expect(createdImg).toEqual({ url: `https://hcti.io/v1/image/${IMAGE_ID}`, imageId: IMAGE_ID });
    expect(createdTpl).toEqual({ templateId: "t-id-999", version: 1, name: "Banner" });
    expect(deleted).toEqual({ deleted: true, imageId: IMAGE_ID });

    const imgPost = seen.find((c) => c.method === "POST" && c.url === "https://hcti.io/v1/image");
    expect(imgPost?.body).toEqual({
      html: "<h1>Hello</h1>",
      css: "h1 { color: red; }",
      google_fonts: "Roboto",
      viewport_width: 1200,
      viewport_height: 630,
      device_scale: 2,
    });
    const tplPost = seen.find((c) => c.method === "POST" && c.url === "https://hcti.io/v1/template");
    expect(tplPost?.body).toEqual({
      html: "<div>{{title}}</div>",
      css: "div { padding: 16px; }",
      name: "Banner",
      ms_delay: 250,
    });

    for (const call of seen) {
      expect(call.headers.Authorization).toBe(EXPECTED_BASIC);
    }
  });

  it("rejects invalid inputs, missing creds, incomplete writes (null/array/empty), HTTP errors, 4 MiB cap, and AbortSignal", async () => {
    expect(() => hctiClient({}, vi.fn(async () => jsonResponse({})), USER_ID)).toThrow(/HCTI API key is missing/);
    expect(() => hctiClient({ Authorization: `Bearer ${API_KEY}` }, vi.fn(async () => jsonResponse({})), "")).toThrow(/HCTI User ID is missing/);

    const client = hctiClient({ Authorization: `Bearer ${API_KEY}` }, vi.fn(async () => jsonResponse({})), USER_ID);
    const invalidCases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      ["hcti_get_usage", { extra: true }, { extra: 1 }],
      ["hcti_list_templates", { pageStart: "" }, { extra: true }],
      ["hcti_create_image", { url: "javascript:alert(1)" }, { html: "<p>x</p>", extra: true }],
      ["hcti_create_template", { html: "" }, { html: "<p>x</p>", extra: true }],
      ["hcti_delete_image", { imageId: "../etc" }, { imageId: IMAGE_ID, extra: true }],
    ];
    expect(invalidCases.map(([n]) => n).sort()).toEqual(HCTI_TOOLS.map((t) => t.name).sort());
    for (const [toolName, invalidArgs, unknownKeyArgs] of invalidCases) {
      await expect(client.invoke(toolName, invalidArgs)).rejects.toMatchObject({ status: 422 });
      await expect(client.invoke(toolName, unknownKeyArgs)).rejects.toMatchObject({ status: 422 });
    }
    await expect(client.invoke("hcti_create_image", {})).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("hcti_unknown", {})).rejects.toMatchObject({ status: 404 });

    for (const badBody of [null, [], { ok: true }]) {
      const incompleteWrite = hctiClient({ Authorization: `Bearer ${API_KEY}` }, vi.fn(async () => jsonResponse(badBody)), USER_ID);
      await expect(incompleteWrite.invoke("hcti_create_image", { html: "<p>x</p>" })).rejects.toMatchObject({
        status: 502,
        details: { code: "hcti_outcome_unknown" },
      });
      await expect(incompleteWrite.invoke("hcti_create_template", { html: "<p>x</p>" })).rejects.toMatchObject({
        status: 502,
        details: { code: "hcti_outcome_unknown" },
      });
    }

    const unauthClient = hctiClient({ Authorization: "Bearer bad" }, vi.fn(async () => new Response("Unauthorized", { status: 401 })), USER_ID);
    await expect(unauthClient.probe()).rejects.toMatchObject({ status: 401 });

    const rateLimitedClient = hctiClient({ Authorization: `Bearer ${API_KEY}` }, vi.fn(async () => new Response("Too Many Requests", { status: 429 })), USER_ID);
    await expect(rateLimitedClient.probe()).rejects.toMatchObject({ status: 429 });

    const hugeClient = hctiClient(
      { Authorization: `Bearer ${API_KEY}` },
      vi.fn(async () => new Response("x".repeat(4 * 1024 * 1024 + 64), { status: 200, headers: { "Content-Type": "application/json" } })),
      USER_ID,
    );
    await expect(hugeClient.invoke("hcti_get_usage", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "hcti_output_limit" },
    });

    const abortController = new AbortController();
    abortController.abort();
    const abortedClient = hctiClient({ Authorization: `Bearer ${API_KEY}` }, vi.fn(async () => jsonResponse({})), USER_ID, abortController.signal);
    await expect(abortedClient.probe()).rejects.toMatchObject({ status: 504 });
  });
});
