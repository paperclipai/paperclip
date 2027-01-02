import { describe, expect, it } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import {
  ZENODO_API_KEY_METHOD,
  ZENODO_API_URL,
  ZENODO_PUBLIC_METHOD,
  ZENODO_TOOLS,
  isCurrentZenodoCatalogEntry,
  isZenodoConnection,
  zenodoClient,
  zenodoRisk,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Zenodo REST connector", () => {
  it("registers in REST_CONNECTORS and matches both rest-public and rest-api-key connections", () => {
    const publicConn = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "zenodo",
        connectionMethodKey: ZENODO_PUBLIC_METHOD,
        url: ZENODO_API_URL,
      },
    };
    const keyConn = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "zenodo",
        methodKey: ZENODO_API_KEY_METHOD,
        url: `${ZENODO_API_URL}/`,
      },
    };
    const wrongConn = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "zenodo",
        connectionMethodKey: "mcp",
        url: ZENODO_API_URL,
      },
    };

    expect(isZenodoConnection(publicConn)).toBe(true);
    expect(isZenodoConnection(keyConn)).toBe(true);
    expect(isZenodoConnection(wrongConn)).toBe(false);
    expect(restConnectorFor(publicConn)?.sourceTemplateKey).toBe("zenodo");
    expect(restConnectorFor(keyConn)?.sourceTemplateKey).toBe("zenodo");
    expect(restConnectorFor(wrongConn)).toBeUndefined();
    expect(ZENODO_TOOLS).toHaveLength(6);
    for (const tool of ZENODO_TOOLS) {
      expect(zenodoRisk(tool.name)).toBe("read");
      expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    }
    expect(zenodoRisk("zenodo_unknown")).toBe("destructive");
    expect(isCurrentZenodoCatalogEntry({
      toolName: "zenodo_search_records",
      versionHash: "stale",
      schemaHash: "stale",
      riskLevel: "read",
    })).toBe(false);
  });

  it("probes without auth and forwards optional Bearer token while redacting it from output", async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const publicClient = zenodoClient({}, async (url, init) => {
      calls.push({ url, headers: (init.headers ?? {}) as Record<string, string> });
      return jsonResponse({ hits: { total: 1, hits: [{ id: 25143008 }] } });
    });

    await expect(publicClient.probe()).resolves.toEqual({
      status: "ok",
      authenticated: false,
      sampleCount: 1,
    });
    expect(calls[0]?.url).toBe("https://zenodo.org/api/records?size=1");
    expect(calls[0]?.headers.Authorization).toBeUndefined();

    const secretToken = "test-zenodo-pat-secret-0001";
    const authedClient = zenodoClient({ Authorization: `Bearer ${secretToken}` }, async (url, init) => {
      calls.push({ url, headers: (init.headers ?? {}) as Record<string, string> });
      return jsonResponse({ id: 25143008, title: `Record ${secretToken}` });
    });

    const rec = await authedClient.invoke("zenodo_get_record", { recordId: "25143008" }) as Record<string, unknown>;
    expect(calls[1]?.headers.Authorization).toBe(`Bearer ${secretToken}`);
    expect(String(rec.title)).not.toContain(secretToken);

    expect(() => zenodoClient({ Authorization: "Basic bad" }, async () => jsonResponse({}))).toThrow(/Bearer/i);
  });

  it("invokes all 6 tools with exact URLs, query parameters, and methods", async () => {
    const calls: Array<{ url: string; method: string }> = [];
    const client = zenodoClient({}, async (url, init) => {
      calls.push({ url, method: init.method ?? "GET" });
      if (url.includes("/communities/cern/records?")) {
        return jsonResponse({ hits: { total: 2, hits: [{ id: 101, title: "LHC Dataset" }] } });
      }
      if (url.endsWith("/communities/zenodo")) {
        return jsonResponse({ id: "comm-uuid", slug: "zenodo", metadata: { title: "Zenodo" } });
      }
      if (url.includes("/communities?")) {
        return jsonResponse({ hits: { total: 1, hits: [{ id: "comm-uuid", slug: "cern" }] } });
      }
      if (url.includes("/vocabularies/licenses?")) {
        return jsonResponse({ hits: { total: 1, hits: [{ id: "mit", title: { en: "MIT License" } }] } });
      }
      if (url.endsWith("/records/25143008")) {
        return jsonResponse({ id: 25143008, doi: "10.5281/zenodo.25143008", title: "Sample Paper" });
      }
      if (url.includes("/records?")) {
        return jsonResponse({ hits: { total: 14180, hits: [{ id: 25143008, title: "Transformer" }] } });
      }
      return jsonResponse({}, 404);
    });

    await expect(client.invoke("zenodo_search_records", {
      q: "transformer",
      size: 5,
      page: 2,
      sort: "mostrecent",
      type: "dataset",
      accessRight: "open",
      communities: "cern",
      allVersions: true,
    })).resolves.toMatchObject({ total: 14180, records: [{ id: 25143008 }] });
    expect(calls[0]).toEqual({
      url: "https://zenodo.org/api/records?q=transformer&size=5&page=2&sort=mostrecent&type=dataset&access_right=open&communities=cern&all_versions=1",
      method: "GET",
    });

    await expect(client.invoke("zenodo_get_record", { recordId: "25143008" })).resolves.toMatchObject({ id: 25143008 });
    expect(calls[1]).toEqual({ url: "https://zenodo.org/api/records/25143008", method: "GET" });

    await expect(client.invoke("zenodo_search_communities", { q: "cern", size: 3, page: 1, sort: "newest" })).resolves.toMatchObject({
      total: 1,
      communities: [{ slug: "cern" }],
    });
    expect(calls[2]).toEqual({
      url: "https://zenodo.org/api/communities?q=cern&size=3&page=1&sort=newest",
      method: "GET",
    });

    await expect(client.invoke("zenodo_get_community", { communityId: "zenodo" })).resolves.toMatchObject({ slug: "zenodo" });
    expect(calls[3]).toEqual({ url: "https://zenodo.org/api/communities/zenodo", method: "GET" });

    await expect(client.invoke("zenodo_list_community_records", {
      communityId: "cern",
      q: "lhc",
      size: 4,
      page: 1,
      sort: "bestmatch",
    })).resolves.toMatchObject({ total: 2, records: [{ id: 101 }] });
    expect(calls[4]).toEqual({
      url: "https://zenodo.org/api/communities/cern/records?q=lhc&size=4&page=1&sort=bestmatch",
      method: "GET",
    });

    await expect(client.invoke("zenodo_search_licenses", { q: "mit", size: 5, page: 1 })).resolves.toMatchObject({
      total: 1,
      licenses: [{ id: "mit" }],
    });
    expect(calls[5]).toEqual({
      url: "https://zenodo.org/api/vocabularies/licenses?q=mit&size=5&page=1",
      method: "GET",
    });
  });

  it("rejects invalid arguments, unknown keys, and path traversal across all tools", async () => {
    const client = zenodoClient({}, async () => jsonResponse({}));

    await expect(client.invoke("zenodo_missing", {})).rejects.toMatchObject({ status: 404 });
    await expect(client.invoke("zenodo_search_records", { size: 0 })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("zenodo_search_records", { extra: true })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("zenodo_search_records", { communities: "../evil" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("zenodo_get_record", { recordId: "abc" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("zenodo_get_record", { recordId: "../123" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("zenodo_search_communities", { sort: "invalid" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("zenodo_get_community", { communityId: "a/b" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("zenodo_list_community_records", { communityId: "foo..bar" })).rejects.toMatchObject({ status: 422 });
    await expect(client.invoke("zenodo_search_licenses", { page: 0 })).rejects.toMatchObject({ status: 422 });
  });

  it("handles HTTP errors, non-array 502 guards, 4 MiB limit, timeouts, stalled-body cancellation, and interrupted streams", async () => {
    const err401 = zenodoClient({}, async () => jsonResponse({ message: "Unauthorized" }, 401));
    await expect(err401.invoke("zenodo_search_records", {})).rejects.toMatchObject({ status: 401 });

    const err404 = zenodoClient({}, async () => jsonResponse({ message: "Not found" }, 404));
    await expect(err404.invoke("zenodo_get_record", { recordId: "999" })).rejects.toMatchObject({ status: 404 });

    const err429 = zenodoClient({}, async () => jsonResponse({ message: "Rate limit" }, 429));
    await expect(err429.invoke("zenodo_search_licenses", {})).rejects.toMatchObject({ status: 429 });

    const err500 = zenodoClient({}, async () => jsonResponse({ message: "Error" }, 500));
    await expect(err500.invoke("zenodo_search_communities", {})).rejects.toMatchObject({ status: 502 });

    const nonArray = zenodoClient({}, async () => jsonResponse({ hits: { hits: "bad" } }));
    await expect(nonArray.invoke("zenodo_search_records", {})).rejects.toMatchObject({ status: 502 });
    await expect(nonArray.invoke("zenodo_search_communities", {})).rejects.toMatchObject({ status: 502 });
    await expect(nonArray.invoke("zenodo_list_community_records", { communityId: "zenodo" })).rejects.toMatchObject({ status: 502 });
    await expect(nonArray.invoke("zenodo_search_licenses", {})).rejects.toMatchObject({ status: 502 });

    const huge = zenodoClient({}, async () => new Response("x".repeat(4 * 1024 * 1024 + 1), { status: 200 }));
    await expect(huge.invoke("zenodo_get_record", { recordId: "25143008" })).rejects.toMatchObject({ status: 502 });

    const stalled = zenodoClient(
      {},
      async (_url, init) => new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
      AbortSignal.timeout(5_000),
      Date.now() + 50,
    );
    await expect(stalled.invoke("zenodo_get_record", { recordId: "25143008" })).rejects.toMatchObject({ status: 504 });

    let readerCancelled = false;
    const stalledBody = zenodoClient(
      {},
      async () => new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"id":25143008'));
        },
        cancel() {
          readerCancelled = true;
        },
      }), { status: 200 }),
      AbortSignal.timeout(5_000),
      Date.now() + 60,
    );
    await expect(stalledBody.invoke("zenodo_get_record", { recordId: "25143008" })).rejects.toMatchObject({ status: 504 });
    expect(readerCancelled).toBe(true);

    const interrupted = zenodoClient({}, async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"id":'));
        controller.error(new Error("reset"));
      },
    }), { status: 200 }));
    await expect(interrupted.invoke("zenodo_get_record", { recordId: "25143008" })).rejects.toMatchObject({ status: 502 });
  });
});
