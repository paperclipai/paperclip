import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  TINYURL_API_URL,
  TINYURL_METHOD,
  TINYURL_TOOLS,
  isCurrentTinyurlCatalogEntry,
  isTinyurlConnection,
  tinyurlClient,
  tinyurlRisk,
} from "./index.js";

const SECRET_TOKEN = "tiny_secret_api_token_do_not_leak_987654321";
const AUTH_HEADERS = { Authorization: `Bearer ${SECRET_TOKEN}` };

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("TinyURL reviewed REST connector", () => {
  it("registers in restConnectorFor, validates schemas, and maintains catalog parity", () => {
    const conn = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "tinyurl",
        connectionMethodKey: TINYURL_METHOD,
        url: TINYURL_API_URL,
      },
    };
    const trailingSlashConn = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "tinyurl",
        connectionMethodKey: TINYURL_METHOD,
        url: `${TINYURL_API_URL}/`,
      },
    };
    expect(isTinyurlConnection(conn)).toBe(true);
    expect(isTinyurlConnection(trailingSlashConn)).toBe(true);
    expect(isTinyurlConnection({ transport: "mcp_remote", config: conn.config })).toBe(false);
    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("tinyurl");
    expect(restConnectorFor(trailingSlashConn)?.sourceTemplateKey).toBe("tinyurl");

    expect(TINYURL_TOOLS).toHaveLength(7);
    for (const tool of TINYURL_TOOLS) {
      expect(tool.inputSchema?.type).toBe("object");
      const risk = tinyurlRisk(tool.name);
      expect(
        isCurrentTinyurlCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, risk),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(true);
    }
    expect(tinyurlRisk("tinyurl_unknown")).toBe("destructive");
  });

  it("probes /urls/available/count with Bearer auth and redacts secrets from probe and tool outputs", async () => {
    const seen: Array<{ url: string; method: string; auth: string | null }> = [];
    const client = tinyurlClient(AUTH_HEADERS, async (url, init) => {
      seen.push({
        url,
        method: init.method ?? "GET",
        auth: new Headers(init.headers).get("authorization"),
      });
      if (url === "https://api.tinyurl.com/urls/available/count") {
        return jsonResponse({ code: 0, data: { count: 2, leak: SECRET_TOKEN }, errors: [] });
      }
      if (url === "https://api.tinyurl.com/alias/tinyurl.com/paperclip-api-test") {
        return jsonResponse({
          code: 0,
          data: {
            domain: "tinyurl.com",
            alias: "paperclip-api-test",
            tiny_url: "https://tinyurl.com/paperclip-api-test",
            url: "https://www.paperclip.ing/",
            description: `Token ${SECRET_TOKEN}`,
            hits: 5,
          },
          errors: [],
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const probeResult = await client.probe();
    expect(seen[0]).toEqual({
      url: "https://api.tinyurl.com/urls/available/count",
      method: "GET",
      auth: `Bearer ${SECRET_TOKEN}`,
    });
    expect(probeResult).toEqual({ ok: true, availableCount: 2 });
    expect(JSON.stringify(probeResult)).not.toContain(SECRET_TOKEN);

    const detail = await client.invoke("tinyurl_get_link", { alias: "paperclip-api-test" }) as {
      link: Record<string, unknown>;
    };
    expect(detail.link.alias).toBe("paperclip-api-test");
    expect(detail.link.hits).toBe(5);
    expect(JSON.stringify(detail)).not.toContain(SECRET_TOKEN);
  });

  it("handles read endpoints, guards non-array data and non-zero envelopes", async () => {
    const seen: Array<{ url: string; method: string }> = [];
    const client = tinyurlClient(AUTH_HEADERS, async (url, init) => {
      seen.push({ url, method: init.method ?? "GET" });
      if (url === "https://api.tinyurl.com/urls/archived/count?from=2026-01-01") {
        return jsonResponse({ code: 0, data: { count: 1 }, errors: [] });
      }
      if (url === "https://api.tinyurl.com/urls/available") {
        return jsonResponse({
          code: 0,
          data: [{ domain: "tinyurl.com", alias: "495n9jba", tiny_url: "https://tinyurl.com/495n9jba" }],
          errors: [],
        });
      }
      if (url === "https://api.tinyurl.com/urls/archived") {
        return jsonResponse({ code: 0, data: "not-an-array", errors: [] });
      }
      if (url === "https://api.tinyurl.com/alias/tinyurl.com/broken") {
        return jsonResponse({ code: 1, data: {}, errors: ["failure"] });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const count = await client.invoke("tinyurl_count_links", { type: "archived", from: "2026-01-01" });
    expect(count).toEqual({ type: "archived", count: 1 });

    const list = await client.invoke("tinyurl_list_links", {}) as { count: number; links: Array<Record<string, unknown>> };
    expect(list.count).toBe(1);
    expect(list.links[0]?.alias).toBe("495n9jba");

    await expect(client.invoke("tinyurl_list_links", { type: "archived" })).rejects.toMatchObject({
      status: 502,
      details: { code: "tinyurl_invalid_response" },
    });

    await expect(client.invoke("tinyurl_get_link", { alias: "broken" })).rejects.toMatchObject({
      status: 502,
      details: { code: "tinyurl_invalid_response" },
    });

    expect(seen.map(s => `${s.method} ${s.url}`)).toEqual([
      "GET https://api.tinyurl.com/urls/archived/count?from=2026-01-01",
      "GET https://api.tinyurl.com/urls/available",
      "GET https://api.tinyurl.com/urls/archived",
      "GET https://api.tinyurl.com/alias/tinyurl.com/broken",
    ]);
  });

  it("submits writes with exact bodies and guards unconfirmed or timed-out writes", async () => {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    const client = tinyurlClient(AUTH_HEADERS, async (url, init) => {
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, method: init.method ?? "GET", body });
      if (url === "https://api.tinyurl.com/create") {
        if ((body as Record<string, unknown>).alias === "unconfirmed") {
          return jsonResponse({ code: 0, data: { alias: "unconfirmed" }, errors: [] });
        }
        return jsonResponse({
          code: 0,
          data: { domain: "tinyurl.com", alias: "demo", tiny_url: "https://tinyurl.com/demo", url: "https://example.com" },
          errors: [],
        });
      }
      if (url === "https://api.tinyurl.com/update") {
        return jsonResponse({
          code: 0,
          data: { domain: "tinyurl.com", alias: "demo", description: "Updated" },
          errors: [],
        });
      }
      if (url === "https://api.tinyurl.com/change") {
        return jsonResponse({
          code: 0,
          data: { domain: "tinyurl.com", alias: "demo", url: "https://paperclip.ing" },
          errors: [],
        });
      }
      if (url === "https://api.tinyurl.com/archive") {
        if ((body as Record<string, unknown>).alias === "not-archived") {
          return jsonResponse({ code: 0, data: { domain: "tinyurl.com", alias: "not-archived", archived: false }, errors: [] });
        }
        return jsonResponse({
          code: 0,
          data: { domain: "tinyurl.com", alias: "demo", archived: true },
          errors: [],
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const created = await client.invoke("tinyurl_create_link", {
      url: "https://example.com",
      alias: "demo",
      tags: ["launch", "qa"],
      description: "Demo",
    }) as { link: Record<string, unknown> };
    expect(created.link.tiny_url).toBe("https://tinyurl.com/demo");

    const updated = await client.invoke("tinyurl_update_link", {
      alias: "demo",
      description: "Updated",
    }) as { link: Record<string, unknown> };
    expect(updated.link.description).toBe("Updated");

    const changed = await client.invoke("tinyurl_change_destination", {
      alias: "demo",
      url: "https://paperclip.ing",
    }) as { link: Record<string, unknown> };
    expect(changed.link.url).toBe("https://paperclip.ing");

    const archived = await client.invoke("tinyurl_archive_link", { alias: "demo" }) as {
      link: Record<string, unknown>;
    };
    expect(archived.link.archived).toBe(true);

    expect(calls).toEqual([
      {
        url: "https://api.tinyurl.com/create",
        method: "POST",
        body: { url: "https://example.com", domain: "tinyurl.com", alias: "demo", tags: "launch,qa", description: "Demo" },
      },
      {
        url: "https://api.tinyurl.com/update",
        method: "PATCH",
        body: { domain: "tinyurl.com", alias: "demo", description: "Updated" },
      },
      {
        url: "https://api.tinyurl.com/change",
        method: "PATCH",
        body: { domain: "tinyurl.com", alias: "demo", url: "https://paperclip.ing" },
      },
      {
        url: "https://api.tinyurl.com/archive",
        method: "PATCH",
        body: { domain: "tinyurl.com", alias: "demo" },
      },
    ]);

    await expect(
      client.invoke("tinyurl_create_link", { url: "https://example.com", alias: "unconfirmed" }),
    ).rejects.toMatchObject({ status: 502, details: { code: "tinyurl_outcome_unknown" } });

    await expect(
      client.invoke("tinyurl_archive_link", { alias: "not-archived" }),
    ).rejects.toMatchObject({ status: 502, details: { code: "tinyurl_outcome_unknown" } });

    const controller = new AbortController();
    const timeoutClient = tinyurlClient(
      AUTH_HEADERS,
      async (_url, init) =>
        await new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
          controller.abort();
        }),
      controller.signal,
    );
    await expect(
      timeoutClient.invoke("tinyurl_create_link", { url: "https://example.com" }),
    ).rejects.toMatchObject({ status: 504, details: { code: "tinyurl_outcome_unknown" } });
  });

  it("enforces 4 MiB output cap, abort cancellation, and per-tool invalid/unknown argument rejection", async () => {
    const oversized = "x".repeat(4 * 1024 * 1024 + 128);
    const bigClient = tinyurlClient(AUTH_HEADERS, async () =>
      new Response(oversized, { status: 200, headers: { "content-type": "application/json" } }),
    );
    await expect(bigClient.invoke("tinyurl_list_links", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "tinyurl_output_limit" },
    });

    const abortController = new AbortController();
    const abortClient = tinyurlClient(
      AUTH_HEADERS,
      async (_url, init) =>
        await new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
          abortController.abort();
        }),
      abortController.signal,
    );
    await expect(abortClient.invoke("tinyurl_list_links", {})).rejects.toMatchObject({
      status: 504,
      details: { code: "tinyurl_deadline_exceeded" },
    });

    let upstreamCalls = 0;
    const strictClient = tinyurlClient(AUTH_HEADERS, async () => {
      upstreamCalls++;
      return jsonResponse({});
    });
    const badCases: Array<[string, Record<string, unknown>]> = [
      ["tinyurl_count_links", { type: "deleted" }],
      ["tinyurl_count_links", { extra: 1 }],
      ["tinyurl_list_links", { type: "invalid" }],
      ["tinyurl_list_links", { extra: 1 }],
      ["tinyurl_get_link", { alias: "../bad" }],
      ["tinyurl_get_link", { alias: "ok", extra: 1 }],
      ["tinyurl_create_link", { url: "ftp://example.com" }],
      ["tinyurl_create_link", { url: "https://example.com", extra: 1 }],
      ["tinyurl_update_link", { alias: "ok" }],
      ["tinyurl_update_link", { alias: "ok", description: "x", extra: 1 }],
      ["tinyurl_change_destination", { alias: "ok", url: "javascript:alert(1)" }],
      ["tinyurl_change_destination", { alias: "ok", url: "https://example.com", extra: 1 }],
      ["tinyurl_archive_link", { alias: "bad/slash" }],
      ["tinyurl_archive_link", { alias: "ok", extra: 1 }],
    ];
    for (const [toolName, args] of badCases) {
      await expect(strictClient.invoke(toolName, args)).rejects.toMatchObject({
        status: 422,
        details: { code: "tinyurl_invalid_arguments" },
      });
    }
    expect(upstreamCalls).toBe(0);
  });

  it("maps HTTP 401/403, 404, 429, and 5xx provider failures without leaking the API token", async () => {
    for (const [httpStatus, expectedStatus, pattern] of [
      [401, 401, /rejected this API token/i],
      [403, 403, /rejected this API token/i],
      [404, 404, /could not find/i],
      [429, 429, /rate-limited/i],
      [500, 502, /HTTP 500/i],
    ] as const) {
      const errClient = tinyurlClient(AUTH_HEADERS, async () =>
        new Response(JSON.stringify({ code: 1, errors: [`Upstream leaked ${SECRET_TOKEN}`] }), {
          status: httpStatus,
          headers: { "content-type": "application/json" },
        }),
      );
      let caught: unknown;
      try {
        await errClient.invoke("tinyurl_list_links", {});
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({ status: expectedStatus, details: { code: "tinyurl_request_failed" } });
      expect((caught as Error).message).toMatch(pattern);
      expect((caught as Error).message).not.toContain(SECRET_TOKEN);
    }
  });
});
