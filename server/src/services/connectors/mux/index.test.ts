import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  MUX_API_URL,
  MUX_METHOD,
  MUX_TOOLS,
  isCurrentMuxCatalogEntry,
  isMuxConnection,
  muxClient,
  muxRisk,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Mux REST connector", () => {
  it("matches only host-pinned Mux connections and exposes current catalog parity", () => {
    const valid = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "mux",
        connectionMethodKey: MUX_METHOD,
        url: MUX_API_URL,
      },
    };
    expect(isMuxConnection(valid)).toBe(true);
    expect(
      isMuxConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "mux",
          connectionMethodKey: MUX_METHOD,
          url: `${MUX_API_URL}/`,
        },
      }),
    ).toBe(true);
    expect(
      isMuxConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "mux",
          connectionMethodKey: MUX_METHOD,
          url: "https://evil.example",
        },
      }),
    ).toBe(false);
    expect(isMuxConnection({ transport: "mcp_remote", config: valid.config })).toBe(false);

    const registered = restConnectorFor(valid);
    expect(registered?.sourceTemplateKey).toBe("mux");

    expect(MUX_TOOLS).toHaveLength(8);
    for (const tool of MUX_TOOLS) {
      expect(tool.inputSchema.type).toBe("object");
      const riskLevel = muxRisk(tool.name);
      expect(
        isCurrentMuxCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, riskLevel),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel,
        }),
      ).toBe(true);
    }
    expect(muxRisk("mux_create_asset")).toBe("write");
    expect(muxRisk("mux_create_live_stream")).toBe("write");
    expect(muxRisk("mux_list_assets")).toBe("read");
    expect(muxRisk("mux_unknown")).toBe("destructive");
  });

  it("sends HTTP Basic auth on the wire and executes probe plus all 8 Mux tools", async () => {
    const expectedBasic = `Basic ${Buffer.from("tok_id_12345:mux_secret_999", "utf8").toString("base64")}`;
    const calls: Array<{ method: string; url: string; auth: string | null; body: unknown }> = [];
    const request = async (url: string, init: RequestInit): Promise<Response> => {
      const method = init.method ?? "GET";
      const headers = new Headers(init.headers);
      const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method, url, auth: headers.get("Authorization"), body });

      if (url === `${MUX_API_URL}/video/v1/assets?limit=1`) {
        return jsonResponse({ next_cursor: null, data: [] });
      }
      if (url === `${MUX_API_URL}/video/v1/assets?limit=10&cursor=cur_1`) {
        return jsonResponse({
          next_cursor: "cur_2",
          data: [{ id: "asset_1", status: "ready", duration: 12.5, playback_ids: [{ id: "pb_1", policy: "public" }] }],
        });
      }
      if (url === `${MUX_API_URL}/video/v1/assets/asset_1`) {
        return jsonResponse({
          data: { id: "asset_1", status: "ready", duration: 12.5, playback_ids: [{ id: "pb_1", policy: "public" }] },
        });
      }
      if (url === `${MUX_API_URL}/video/v1/live-streams?limit=5&page=1`) {
        return jsonResponse({
          data: [{ id: "ls_1", status: "idle", latency_mode: "low", stream_key: "super_secret_rtmp_key", playback_ids: [] }],
        });
      }
      if (url === `${MUX_API_URL}/video/v1/uploads?limit=5&page=1`) {
        return jsonResponse({ data: [{ id: "up_1", status: "waiting", asset_id: null, timeout: 3600 }] });
      }
      if (url === `${MUX_API_URL}/data/v1/filters`) {
        return jsonResponse({ data: { basic: ["browser", "cdn"], advanced: ["asn"] } });
      }
      if (url === `${MUX_API_URL}/data/v1/errors`) {
        return jsonResponse({ data: [{ id: 1, code: 404, message: "Not found", count: 2, percentage: 0.5 }] });
      }
      if (method === "POST" && url === `${MUX_API_URL}/video/v1/assets`) {
        return jsonResponse({ data: { id: "asset_2", status: "preparing", playback_ids: [] } });
      }
      if (method === "POST" && url === `${MUX_API_URL}/video/v1/live-streams`) {
        return jsonResponse({ data: { id: "ls_2", status: "idle", latency_mode: "low", stream_key: "hidden_key" } });
      }
      return jsonResponse({ error: { type: "not_found" } }, 404);
    };

    const client = muxClient({ Authorization: "Bearer mux_secret_999" }, request, "tok_id_12345");

    expect(await client.probe()).toEqual({ authenticated: true, assetCountSampled: 0 });
    expect(await client.invoke("mux_list_assets", { limit: 10, cursor: "cur_1" })).toMatchObject({
      nextCursor: "cur_2",
      hasNext: true,
    });
    expect(await client.invoke("mux_get_asset", { assetId: "asset_1" })).toMatchObject({ asset: { id: "asset_1" } });

    const streams = await client.invoke("mux_list_live_streams", { limit: 5, page: 1 });
    expect(JSON.stringify(streams)).not.toContain("super_secret_rtmp_key");

    expect(await client.invoke("mux_list_uploads", { limit: 5, page: 1 })).toMatchObject({ page: 1, hasNext: false });
    expect(await client.invoke("mux_list_data_filters", {})).toEqual({ basic: ["browser", "cdn"], advanced: ["asn"] });
    expect(await client.invoke("mux_list_data_errors", {})).toMatchObject({ count: 1 });
    expect(
      await client.invoke("mux_create_asset", {
        inputUrl: "https://example.com/video.mp4",
        playbackPolicy: ["public"],
        passthrough: "demo",
      }),
    ).toMatchObject({ asset: { id: "asset_2" } });

    const createdStream = await client.invoke("mux_create_live_stream", {
      playbackPolicy: ["signed"],
      latencyMode: "low",
      passthrough: "stream-demo",
    });
    expect(createdStream).toMatchObject({ liveStream: { id: "ls_2", latencyMode: "low" } });
    expect(JSON.stringify(createdStream)).not.toContain("hidden_key");

    for (const call of calls) {
      expect(call.auth).toBe(expectedBasic);
    }
    expect(calls[7]?.body).toEqual({
      input: [{ url: "https://example.com/video.mp4" }],
      playback_policy: ["public"],
      passthrough: "demo",
    });
    expect(calls[8]?.body).toEqual({
      playback_policy: ["signed"],
      latency_mode: "low",
      passthrough: "stream-demo",
    });
  });

  it("validates tokenId and inputs, handles incomplete writes and write timeouts, redacts secrets, and enforces 4 MiB cap", async () => {
    expect(() => muxClient({ Authorization: "Bearer secret" }, async () => jsonResponse({}), "bad")).toThrow();

    let upstreamCalls = 0;
    const authFailClient = muxClient(
      { Authorization: "Bearer mux_super_secret" },
      async () => {
        upstreamCalls += 1;
        return jsonResponse({ error: { type: "unauthorized" } }, 401);
      },
      "tok_id_valid_1",
    );

    await expect(
      authFailClient.invoke("mux_create_asset", { inputUrl: "file:///etc/passwd" }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      authFailClient.invoke("mux_get_asset", { assetId: "../etc" }),
    ).rejects.toMatchObject({ status: 422 });
    expect(upstreamCalls).toBe(0);

    await expect(authFailClient.probe()).rejects.toMatchObject({ status: 401 });

    const redactClient = muxClient(
      { Authorization: "Bearer mux_super_secret" },
      async () => jsonResponse({ data: { id: "asset_1", passthrough: "leaked mux_super_secret" } }),
      "tok_id_valid_1",
    );
    const sanitized = await redactClient.invoke("mux_get_asset", { assetId: "asset_1" });
    expect(JSON.stringify(sanitized)).not.toContain("mux_super_secret");

    for (const badBody of [null, [], {}, { data: {} }]) {
      const incompleteWrite = muxClient(
        { Authorization: "Bearer mux_secret" },
        async () => jsonResponse(badBody, 200),
        "tok_id_valid_1",
      );
      await expect(
        incompleteWrite.invoke("mux_create_asset", { inputUrl: "https://example.com/v.mp4" }),
      ).rejects.toMatchObject({ status: 502, details: { code: "mux_outcome_unknown" } });
    }

    const oversized = muxClient(
      { Authorization: "Bearer mux_secret" },
      async () =>
        new Response(JSON.stringify({ data: { id: "asset_1", passthrough: "x".repeat(4 * 1024 * 1024 + 1024) } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      "tok_id_valid_1",
    );
    await expect(oversized.invoke("mux_get_asset", { assetId: "asset_1" })).rejects.toMatchObject({ status: 502 });

    const writeController = new AbortController();
    const slowWrite = muxClient(
      { Authorization: "Bearer mux_secret" },
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          });
          setTimeout(() => writeController.abort(), 15);
        }),
      "tok_id_valid_1",
      writeController.signal,
      Date.now() + 5_000,
    );
    await expect(
      slowWrite.invoke("mux_create_asset", { inputUrl: "https://example.com/v.mp4" }),
    ).rejects.toMatchObject({
      status: 504,
      details: { code: "mux_outcome_unknown" },
      message: expect.stringContaining("Inspect Mux Video before retrying"),
    });
  });
});
