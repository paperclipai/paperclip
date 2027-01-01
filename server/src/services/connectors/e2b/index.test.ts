import { describe, expect, it, vi } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import {
  E2B_API_URL,
  E2B_METHOD,
  E2B_TOOLS,
  e2bClient,
  e2bRisk,
  isCurrentE2bCatalogEntry,
  isE2bConnection,
} from "./index.js";

function jsonResponse(body: unknown, status = 200, extraHeaders: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  });
}

describe("E2B REST connector", () => {
  it("registers in restConnectorFor, checks methodKey, and validates risk + catalog currency", () => {
    const conn = { transport: "rest_api", config: { sourceTemplateKey: "e2b", connectionMethodKey: E2B_METHOD, url: E2B_API_URL } };
    expect(isE2bConnection(conn)).toBe(true);
    expect(isE2bConnection({ transport: "rest_api", config: { sourceTemplateKey: "e2b", connectionMethodKey: "other", url: E2B_API_URL } })).toBe(false);
    expect(isE2bConnection({ transport: "rest_api", config: { sourceTemplateKey: "e2b", url: E2B_API_URL } })).toBe(false);
    expect(isE2bConnection({ transport: "rest_api", config: { sourceTemplateKey: "e2b", connectionMethodKey: E2B_METHOD, url: "https://evil.example.com" } })).toBe(false);
    expect(isE2bConnection({ transport: "mcp_remote", config: { sourceTemplateKey: "e2b" } })).toBe(false);

    const registered = restConnectorFor(conn);
    expect(registered).toBeDefined();
    expect(registered?.sourceTemplateKey).toBe("e2b");
    expect(registered?.tools).toHaveLength(6);

    expect(e2bRisk("e2b_list_sandboxes")).toBe("read");
    expect(e2bRisk("e2b_get_sandbox")).toBe("read");
    expect(e2bRisk("e2b_list_templates")).toBe("read");
    expect(e2bRisk("e2b_create_sandbox")).toBe("write");
    expect(e2bRisk("e2b_set_sandbox_timeout")).toBe("write");
    expect(e2bRisk("e2b_kill_sandbox")).toBe("destructive");
    expect(e2bRisk("e2b_unknown")).toBe("write");

    expect(
      isCurrentE2bCatalogEntry({
        toolName: "e2b_list_sandboxes",
        versionHash: "wrong",
        schemaHash: "wrong",
        riskLevel: "read",
      }),
    ).toBe(false);
  });

  it("invokes all 6 tools with exact URLs, methods, bodies, X-API-Key header, and zero Authorization header", async () => {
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

      if (url === "https://api.e2b.dev/v2/sandboxes?limit=1" && method === "GET") {
        return jsonResponse([]);
      }
      if (url === "https://api.e2b.dev/v2/sandboxes?state=running&limit=10" && method === "GET") {
        return jsonResponse(
          [
            {
              sandboxID: "sbx_123456",
              templateID: "base",
              alias: "base",
              clientID: "cli_1",
              state: "running",
              cpuCount: 2,
              memoryMB: 512,
              diskSizeMB: 1024,
              startedAt: "2026-12-12T00:00:00Z",
              endAt: "2026-12-12T00:05:00Z",
              metadata: { env: "test" },
            },
          ],
          200,
          { "x-next-token": "tok_next_1" },
        );
      }
      if (url === "https://api.e2b.dev/sandboxes/sbx_123456" && method === "GET") {
        return jsonResponse({
          sandboxID: "sbx_123456",
          templateID: "base",
          state: "running",
          cpuCount: 2,
          memoryMB: 512,
        });
      }
      if (url === "https://api.e2b.dev/templates" && method === "GET") {
        return jsonResponse([
          {
            templateID: "tpl_abc",
            buildID: "bld_1",
            aliases: ["python-data"],
            cpuCount: 4,
            memoryMB: 1024,
            public: false,
          },
        ]);
      }
      if (url === "https://api.e2b.dev/sandboxes" && method === "POST") {
        return jsonResponse({
          sandboxID: "sbx_new_999",
          templateID: "base",
          clientID: "cli_2",
          envdVersion: "0.2.0",
        }, 201);
      }
      if (url === "https://api.e2b.dev/sandboxes/sbx_new_999/timeout" && method === "POST") {
        return new Response(null, { status: 204 });
      }
      if (url === "https://api.e2b.dev/sandboxes/sbx_new_999" && method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });

    const client = e2bClient({ "X-API-Key": "e2b_test_secret_key_value" }, request);
    await expect(client.probe()).resolves.toEqual({ connected: true, runningSampleCount: 0 });

    const list = await client.invoke("e2b_list_sandboxes", { state: "running", limit: 10 });
    const detail = await client.invoke("e2b_get_sandbox", { sandboxId: "sbx_123456" });
    const templates = await client.invoke("e2b_list_templates", {});
    const created = await client.invoke("e2b_create_sandbox", {
      templateId: "base",
      timeout: 600,
      metadata: { owner: "qa" },
      allowInternetAccess: true,
    });
    const updated = await client.invoke("e2b_set_sandbox_timeout", { sandboxId: "sbx_new_999", timeout: 900 });
    const killed = await client.invoke("e2b_kill_sandbox", { sandboxId: "sbx_new_999" });

    expect(list).toMatchObject({
      count: 1,
      nextToken: "tok_next_1",
      sandboxes: [expect.objectContaining({ sandboxId: "sbx_123456", state: "running" })],
    });
    expect(detail).toMatchObject({ sandboxId: "sbx_123456", cpuCount: 2, memoryMB: 512 });
    expect(templates).toMatchObject({
      count: 1,
      templates: [expect.objectContaining({ templateId: "tpl_abc", aliases: ["python-data"] })],
    });
    expect(created).toMatchObject({ sandboxId: "sbx_new_999", templateId: "base" });
    expect(updated).toEqual({ sandboxId: "sbx_new_999", timeout: 900, updated: true });
    expect(killed).toEqual({ sandboxId: "sbx_new_999", killed: true });

    for (const call of seen) {
      expect(call.headers["X-API-Key"]).toBe("e2b_test_secret_key_value");
      expect(Object.keys(call.headers).map((k) => k.toLowerCase())).not.toContain("authorization");
    }

    expect(seen.map(({ url, method, body }) => ({ url, method, body }))).toEqual([
      { url: "https://api.e2b.dev/v2/sandboxes?limit=1", method: "GET", body: undefined },
      { url: "https://api.e2b.dev/v2/sandboxes?state=running&limit=10", method: "GET", body: undefined },
      { url: "https://api.e2b.dev/sandboxes/sbx_123456", method: "GET", body: undefined },
      { url: "https://api.e2b.dev/templates", method: "GET", body: undefined },
      {
        url: "https://api.e2b.dev/sandboxes",
        method: "POST",
        body: { templateID: "base", timeout: 600, metadata: { owner: "qa" }, allow_internet_access: true },
      },
      { url: "https://api.e2b.dev/sandboxes/sbx_new_999/timeout", method: "POST", body: { timeout: 900 } },
      { url: "https://api.e2b.dev/sandboxes/sbx_new_999", method: "DELETE", body: undefined },
    ]);
  });

  it("rejects invalid inputs, missing creds, incomplete writes, HTTP errors, 4 MiB cap, and AbortSignal", async () => {
    expect(() => e2bClient({}, vi.fn(async () => jsonResponse([])))).toThrow(/E2B API key is missing/);

    const client = e2bClient({ "X-API-Key": "e2b_test_key" }, vi.fn(async () => jsonResponse([])));
    const invalidCases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      ["e2b_list_sandboxes", { state: "invalid" }, { limit: 10, extra: true }],
      ["e2b_get_sandbox", { sandboxId: "../bad" }, { sandboxId: "sbx_1234", extra: true }],
      ["e2b_list_templates", { bad: 1 }, { extra: true }],
      ["e2b_create_sandbox", { timeout: 5 }, { templateId: "base", extra: true }],
      ["e2b_set_sandbox_timeout", { sandboxId: "sbx_1234", timeout: 99999 }, { sandboxId: "sbx_1234", timeout: 60, extra: true }],
      ["e2b_kill_sandbox", { sandboxId: "" }, { sandboxId: "sbx_1234", extra: true }],
    ];
    expect(invalidCases.map(([n]) => n).sort()).toEqual(E2B_TOOLS.map((t) => t.name).sort());
    for (const [toolName, invalidArgs, unknownKeyArgs] of invalidCases) {
      await expect(client.invoke(toolName, invalidArgs)).rejects.toMatchObject({ status: 422 });
      await expect(client.invoke(toolName, unknownKeyArgs)).rejects.toMatchObject({ status: 422 });
    }
    await expect(client.invoke("e2b_unknown", {})).rejects.toMatchObject({ status: 404 });

    const incompleteCreate = e2bClient({ "X-API-Key": "e2b_test_key" }, vi.fn(async () => jsonResponse({ ok: true })));
    await expect(incompleteCreate.invoke("e2b_create_sandbox", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "e2b_outcome_unknown" },
    });

    const unauthClient = e2bClient({ "X-API-Key": "e2b_bad" }, vi.fn(async () => new Response("Unauthorized", { status: 401 })));
    await expect(unauthClient.probe()).rejects.toMatchObject({ status: 401 });

    const notFoundClient = e2bClient({ "X-API-Key": "e2b_test_key" }, vi.fn(async () => new Response("Not Found", { status: 404 })));
    await expect(notFoundClient.invoke("e2b_get_sandbox", { sandboxId: "sbx_missing" })).rejects.toMatchObject({ status: 404 });

    const rateLimitedClient = e2bClient({ "X-API-Key": "e2b_test_key" }, vi.fn(async () => new Response("Rate Limited", { status: 429 })));
    await expect(rateLimitedClient.probe()).rejects.toMatchObject({ status: 429 });

    const hugeClient = e2bClient(
      { "X-API-Key": "e2b_test_key" },
      vi.fn(async () => new Response("x".repeat(4 * 1024 * 1024 + 64), { status: 200, headers: { "Content-Type": "application/json" } })),
    );
    await expect(hugeClient.invoke("e2b_list_sandboxes", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "e2b_output_limit" },
    });

    const abortController = new AbortController();
    abortController.abort();
    const abortedClient = e2bClient({ "X-API-Key": "e2b_test_key" }, vi.fn(async () => jsonResponse([])), abortController.signal);
    await expect(abortedClient.probe()).rejects.toMatchObject({ status: 504 });
  });
});
