import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  isCurrentShortIoCatalogEntry,
  isShortIoConnection,
  SHORT_IO_TOOLS,
  shortIoClient,
  shortIoRisk,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Short.io REST connector", () => {
  it("registers in REST_CONNECTORS and matches rest-api-key connections", () => {
    const connection = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "short-io",
        connectionMethodKey: "rest-api-key",
        url: "https://api.short.io",
      },
    };
    expect(isShortIoConnection(connection)).toBe(true);
    expect(restConnectorFor(connection)?.sourceTemplateKey).toBe("short-io");
    expect(
      isShortIoConnection({
        ...connection,
        config: { ...connection.config, url: "https://evil.example.com" },
      }),
    ).toBe(false);
    expect(SHORT_IO_TOOLS).toHaveLength(7);
    for (const tool of SHORT_IO_TOOLS) {
      const riskLevel = shortIoRisk(tool.name);
      expect(["read", "write"]).toContain(riskLevel);
      expect(tool.inputSchema.type).toBe("object");
      expect(
        isCurrentShortIoCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, riskLevel),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel,
        }),
      ).toBe(true);
    }
    expect(
      isCurrentShortIoCatalogEntry({
        toolName: "short_io_unknown",
        versionHash: "bad",
        schemaHash: "bad",
        riskLevel: "read",
      }),
    ).toBe(false);
  });

  it("dispatches probe and all 7 tools with exact URLs, raw Authorization header, cursor paging, and stripped presigned URLs", async () => {
    const calls: Array<{
      url: string;
      method: string;
      authorization: string | null;
      body: unknown;
    }> = [];

    const request = async (url: string, init: RequestInit): Promise<Response> => {
      const headers = new Headers(init.headers);
      calls.push({
        url,
        method: init.method ?? "GET",
        authorization: headers.get("authorization"),
        body: typeof init.body === "string" ? JSON.parse(init.body) : null,
      });
      if (url.endsWith("/api/domains")) {
        return jsonResponse([
          {
            id: 2336424,
            hostname: "paperclip-factory.s.gy",
            state: "configured",
            segmentKey: "seg_should_be_stripped",
            posthogProjectApiKey: "ph_should_be_stripped",
          },
        ]);
      }
      if (url.includes("/api/links") && url.includes("pageToken=")) {
        return jsonResponse({
          count: 2,
          nextPageToken: null,
          links: [{ idString: "link_2", shortURL: "https://paperclip-factory.s.gy/p2", originalURL: "https://example.org", path: "p2" }],
        });
      }
      if (url.includes("/api/links")) {
        return jsonResponse({
          count: 2,
          nextPageToken: "cursor/2+a=b",
          links: [
            {
              idString: "link_1",
              shortURL: "https://paperclip-factory.s.gy/paperclip-test-1",
              originalURL: "https://example.com",
              path: "paperclip-test-1",
              User: { photoURL: "https://s3.amazonaws.com/secret?X-Amz-Security-Token=LEAK" },
            },
          ],
        });
      }
      if (url.includes("/links/expand")) {
        return jsonResponse({ idString: "link_1", shortURL: "https://paperclip-factory.s.gy/paperclip-test-1", originalURL: "https://example.com", path: "paperclip-test-1" });
      }
      if (url.includes("/links/by-original-url")) {
        return jsonResponse({ idString: "link_1", shortURL: "https://paperclip-factory.s.gy/paperclip-test-1", originalURL: "https://example.com", path: "paperclip-test-1" });
      }
      if (url.endsWith("/links/archive")) return jsonResponse({ success: true });
      if (url.includes("/links/link_1") && init.method === "POST") {
        return jsonResponse({ idString: "link_1", title: "Updated Title", originalURL: "https://example.com" });
      }
      if (url.endsWith("/links") && init.method === "POST") {
        return jsonResponse({ idString: "link_3", shortURL: "https://paperclip-factory.s.gy/launch", originalURL: "https://example.com/launch", path: "launch" }, 201);
      }
      return jsonResponse({ error: "unexpected" }, 404);
    };

    const client = shortIoClient({ Authorization: "Bearer sk_shortio_secret_123" }, request);

    await expect(client.probe()).resolves.toEqual({
      status: "ok",
      domainCount: 1,
      primaryDomain: "paperclip-factory.s.gy",
    });

    const domains = await client.invoke("short_io_list_domains", {});
    expect(domains).toMatchObject({ count: 1 });
    expect(JSON.stringify(domains)).not.toContain("seg_should_be_stripped");
    expect(JSON.stringify(domains)).not.toContain("ph_should_be_stripped");

    const page1 = (await client.invoke("short_io_list_links", { domainId: 2336424, limit: 1 })) as {
      nextPageToken: string;
    };
    expect(page1.nextPageToken).toBe("cursor/2+a=b");
    expect(JSON.stringify(page1)).not.toContain("X-Amz-Security-Token");

    await expect(
      client.invoke("short_io_list_links", { domainId: 2336424, limit: 1, pageToken: page1.nextPageToken }),
    ).resolves.toMatchObject({ count: 2, nextPageToken: null });

    await expect(
      client.invoke("short_io_expand_link", { domain: "paperclip-factory.s.gy", path: "paperclip-test-1" }),
    ).resolves.toMatchObject({ id: "link_1" });

    await expect(
      client.invoke("short_io_get_link_by_original_url", {
        domain: "paperclip-factory.s.gy",
        originalURL: "https://example.com",
      }),
    ).resolves.toMatchObject({ id: "link_1" });

    await expect(
      client.invoke("short_io_create_link", {
        domain: "paperclip-factory.s.gy",
        originalURL: "https://example.com/launch",
        path: "launch",
        title: "Launch",
        tags: ["campaign"],
      }),
    ).resolves.toMatchObject({ id: "link_3", path: "launch" });

    await expect(
      client.invoke("short_io_update_link", { linkId: "link_1", title: "Updated Title" }),
    ).resolves.toMatchObject({ id: "link_1", title: "Updated Title" });

    await expect(client.invoke("short_io_archive_link", { linkId: "link_1" })).resolves.toEqual({
      success: true,
      linkId: "link_1",
    });

    expect(calls).toHaveLength(9);
    for (const call of calls) {
      expect(call.authorization).toBe("sk_shortio_secret_123");
    }
    expect(calls[3].url).toBe("https://api.short.io/api/links?domain_id=2336424&limit=1&pageToken=cursor%2F2%2Ba%3Db");
    expect(calls[6].method).toBe("POST");
    expect(calls[6].body).toEqual({
      domain: "paperclip-factory.s.gy",
      originalURL: "https://example.com/launch",
      path: "launch",
      title: "Launch",
      tags: ["campaign"],
    });
    expect(calls[7].body).toEqual({ title: "Updated Title" });
    expect(calls[8].body).toEqual({ link_id: "link_1" });
  });

  it("rejects missing credentials, invalid inputs, path traversal, empty updates, and unknown tools", async () => {
    expect(() => shortIoClient({})).toThrow(/missing/i);

    const client = shortIoClient({ Authorization: "Bearer sk_key" }, async () => jsonResponse([]));

    await expect(client.invoke("short_io_list_domains", { extra: 1 })).rejects.toMatchObject({ status: 400 });
    await expect(client.invoke("short_io_expand_link", { domain: "bad domain", path: "ok" })).rejects.toMatchObject({ status: 400 });
    await expect(client.invoke("short_io_expand_link", { domain: "paperclip-factory.s.gy", path: "../etc" })).rejects.toMatchObject({ status: 400 });
    await expect(client.invoke("short_io_create_link", { domain: "paperclip-factory.s.gy", originalURL: "ftp://example.com" })).rejects.toMatchObject({ status: 400 });
    await expect(client.invoke("short_io_update_link", { linkId: "link_1" })).rejects.toMatchObject({ status: 400 });
    await expect(client.invoke("short_io_nonexistent", {})).rejects.toMatchObject({ status: 404 });
  });

  it("handles HTTP errors, incomplete 2xx writes, write 5xx/timeout warnings, redaction, 4 MiB limit, and mid-flight cancellation", async () => {
    const secret = "sk_shortio_super_secret_99";

    const unauth = shortIoClient({ Authorization: `Bearer ${secret}` }, async () =>
      new Response(`denied ${secret}`, { status: 401 }),
    );
    await expect(unauth.probe()).rejects.toSatisfy((err: { status?: number; message?: string }) => {
      return err.status === 401 && !String(err.message).includes(secret);
    });

    const leakInResponse = shortIoClient({ Authorization: `Bearer ${secret}` }, async () =>
      jsonResponse({ idString: "link_1", title: `echo ${secret}` }),
    );
    const out = await leakInResponse.invoke("short_io_expand_link", { domain: "paperclip-factory.s.gy", path: "p1" });
    expect(JSON.stringify(out)).not.toContain(secret);

    const incompleteCreate = shortIoClient({ Authorization: `Bearer ${secret}` }, async () => jsonResponse({}));
    await expect(
      incompleteCreate.invoke("short_io_create_link", { domain: "paperclip-factory.s.gy", originalURL: "https://example.com" }),
    ).rejects.toMatchObject({ status: 502, details: { code: "short_io_outcome_unknown" } });

    const failedArchive = shortIoClient({ Authorization: `Bearer ${secret}` }, async () =>
      jsonResponse({ success: false }),
    );
    await expect(failedArchive.invoke("short_io_archive_link", { linkId: "link_1" })).rejects.toMatchObject({
      status: 502,
      details: { code: "short_io_outcome_unknown" },
    });

    const write500 = shortIoClient({ Authorization: `Bearer ${secret}` }, async () =>
      new Response("upstream error", { status: 500 }),
    );
    await expect(
      write500.invoke("short_io_create_link", { domain: "paperclip-factory.s.gy", originalURL: "https://example.com" }),
    ).rejects.toSatisfy((err: { status?: number; message?: string; details?: { code?: string } }) => {
      return (
        err.status === 502 &&
        err.details?.code === "short_io_outcome_unknown" &&
        /before retrying/i.test(String(err.message))
      );
    });

    const writeTimeout = shortIoClient(
      { Authorization: `Bearer ${secret}` },
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        }),
      undefined,
      Date.now() + 20,
    );
    await expect(
      writeTimeout.invoke("short_io_create_link", { domain: "paperclip-factory.s.gy", originalURL: "https://example.com" }),
    ).rejects.toSatisfy((err: { status?: number; message?: string; details?: { code?: string } }) => {
      return (
        err.status === 504 &&
        err.details?.code === "short_io_outcome_unknown" &&
        /before retrying/i.test(String(err.message))
      );
    });

    const overLimit = shortIoClient({ Authorization: `Bearer ${secret}` }, async () =>
      new Response("x".repeat(4 * 1024 * 1024 + 10), { status: 200 }),
    );
    await expect(overLimit.invoke("short_io_list_domains", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "short_io_output_limit" },
    });

    const controller = new AbortController();
    let dispatched = false;
    let fetchSignalAborted = false;
    const inFlight = shortIoClient(
      { Authorization: `Bearer ${secret}` },
      async (_url, init) => {
        dispatched = true;
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            fetchSignalAborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          });
          controller.abort();
        });
      },
      controller.signal,
      Date.now() + 5_000,
    );
    await expect(inFlight.invoke("short_io_list_domains", {})).rejects.toMatchObject({
      status: 504,
      details: { code: "short_io_deadline_exceeded" },
    });
    expect(dispatched).toBe(true);
    expect(fetchSignalAborted).toBe(true);
  });
});
