import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  PUSHER_DEFAULT_URL,
  PUSHER_METHOD,
  PUSHER_TOOLS,
  isCurrentPusherCatalogEntry,
  isPusherConnection,
  pusherClient,
  pusherRisk,
} from "./index.js";

const TEST_KEY = "pub_key_12345";
const TEST_SECRET = "sec_secret_98765";
const TEST_URL = `https://${TEST_KEY}:${TEST_SECRET}@api-us2.pusher.com/apps/2219645`;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("pusher connector", () => {
  it("registers in REST_CONNECTORS with reviewed read/write catalog and descriptor hashes", () => {
    const conn = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "pusher",
        connectionMethodKey: PUSHER_METHOD,
        url: PUSHER_DEFAULT_URL,
      },
    };
    expect(isPusherConnection(conn)).toBe(true);
    expect(
      isPusherConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "pusher",
          connectionMethodKey: PUSHER_METHOD,
          url: "https://evil.example",
        },
      }),
    ).toBe(false);
    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("pusher");

    expect(PUSHER_TOOLS.map(tool => tool.name)).toEqual([
      "pusher_list_channels",
      "pusher_get_channel",
      "pusher_get_channel_users",
      "pusher_trigger_event",
      "pusher_trigger_batch",
    ]);
    for (const tool of PUSHER_TOOLS) {
      const risk = pusherRisk(tool.name);
      expect(
        isCurrentPusherCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, risk),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(true);
    }
    expect(pusherRisk("pusher_list_channels")).toBe("read");
    expect(pusherRisk("pusher_trigger_event")).toBe("write");
    expect(pusherRisk("pusher_unlisted")).toBe("write");
  });

  it("signs GET and POST requests with HMAC-SHA256 (stripping Authorization), handles all 5 tools, and redacts secrets", async () => {
    const fixedTs = 1797177000;
    const calls: Array<{ url: string; method: string; auth: string | null; body?: string }> = [];
    const client = pusherClient(
      { Authorization: `Bearer ${TEST_URL}` },
      async (url, init) => {
        const headers = new Headers(init.headers);
        calls.push({
          url,
          method: init.method ?? "GET",
          auth: headers.get("authorization"),
          body: typeof init.body === "string" ? init.body : undefined,
        });
        if (url.includes("/channels/presence-lobby/users")) {
          return jsonResponse({ users: [{ id: `u1_${TEST_SECRET}` }] });
        }
        if (url.includes("/channels/my-chan")) {
          return jsonResponse({ occupied: true, subscription_count: 3, note: TEST_KEY });
        }
        if (url.includes("/channels")) {
          return jsonResponse({ channels: { "my-chan": { subscription_count: 3, secret: TEST_SECRET } } });
        }
        return jsonResponse({ echo: TEST_SECRET });
      },
      undefined,
      undefined,
      () => fixedTs,
    );

    const probed = await client.probe();
    expect(probed).toEqual({
      connected: true,
      cluster: "us2",
      appId: "2219645",
      occupiedChannelCount: 1,
    });

    const list = (await client.invoke("pusher_list_channels", {
      filter_by_prefix: "my-",
      info: ["subscription_count"],
    })) as Record<string, unknown>;
    expect(list.count).toBe(1);
    expect(JSON.stringify(list)).not.toContain(TEST_SECRET);

    const chan = (await client.invoke("pusher_get_channel", {
      channel_name: "my-chan",
      info: ["subscription_count"],
    })) as Record<string, unknown>;
    expect(chan.occupied).toBe(true);
    expect(JSON.stringify(chan)).not.toContain(TEST_KEY);

    const users = (await client.invoke("pusher_get_channel_users", {
      channel_name: "presence-lobby",
    })) as Record<string, unknown>;
    expect(users.count).toBe(1);
    expect(JSON.stringify(users)).not.toContain(TEST_SECRET);

    const trig = (await client.invoke("pusher_trigger_event", {
      channels: ["my-chan"],
      name: "ping",
      data: { hello: "world" },
      socket_id: "123.456",
    })) as Record<string, unknown>;
    expect(trig.triggered).toBe(true);
    expect(JSON.stringify(trig)).not.toContain(TEST_SECRET);

    const batch = (await client.invoke("pusher_trigger_batch", {
      batch: [{ channel: "my-chan", name: "ping", data: "hi" }],
    })) as Record<string, unknown>;
    expect(batch.count).toBe(1);
    expect(JSON.stringify(batch)).not.toContain(TEST_SECRET);

    const protoClient = pusherClient({ Authorization: `Bearer ${TEST_URL}` }, async () =>
      new Response(`{"channels":{"__proto__":{"polluted":true,"secret":"${TEST_SECRET}"}}}`, {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const protoList = (await protoClient.invoke("pusher_list_channels", {})) as {
      channels: Record<string, unknown>;
    };
    expect(Object.prototype.hasOwnProperty.call(protoList.channels, "__proto__")).toBe(true);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(JSON.stringify(protoList)).not.toContain(TEST_SECRET);

    expect(calls).toHaveLength(6);
    for (const call of calls) {
      expect(call.auth).toBeNull();
    }

    const trigCall = calls[4]!;
    const trigUrl = new URL(trigCall.url);
    expect(trigCall.method).toBe("POST");
    expect(trigUrl.origin + trigUrl.pathname).toBe("https://api-us2.pusher.com/apps/2219645/events");
    const expectedMd5 = createHash("md5").update(trigCall.body!, "utf8").digest("hex");
    expect(trigUrl.searchParams.get("body_md5")).toBe(expectedMd5);
    const canonical = `auth_key=${TEST_KEY}&auth_timestamp=${fixedTs}&auth_version=1.0&body_md5=${expectedMd5}`;
    const expectedSig = createHmac("sha256", TEST_SECRET)
      .update(`POST\n/apps/2219645/events\n${canonical}`)
      .digest("hex");
    expect(trigUrl.searchParams.get("auth_signature")).toBe(expectedSig);
  });

  it("rejects malformed app URLs, path-traversal channel names, non-presence users, oversized payloads, and unknown keys", async () => {
    expect(() => pusherClient({ Authorization: "Bearer https://evil.example/apps/1" }, async () => jsonResponse({}))).toThrow(
      /Pusher Channels App URL/i,
    );

    const client = pusherClient({ Authorization: `Bearer ${TEST_URL}` }, async () => {
      throw new Error("should not call upstream");
    });

    await expect(client.invoke("pusher_list_channels", { extra: 1 })).rejects.toMatchObject({
      status: 422,
      details: { code: "pusher_invalid_arguments" },
    });
    await expect(client.invoke("pusher_get_channel", { channel_name: ".." })).rejects.toMatchObject({
      status: 422,
      details: { code: "pusher_invalid_arguments" },
    });
    await expect(client.invoke("pusher_get_channel", { channel_name: "." })).rejects.toMatchObject({
      status: 422,
      details: { code: "pusher_invalid_arguments" },
    });
    await expect(client.invoke("pusher_get_channel", { channel_name: "ok", extra: 1 })).rejects.toMatchObject({
      status: 422,
      details: { code: "pusher_invalid_arguments" },
    });
    await expect(client.invoke("pusher_get_channel_users", { channel_name: "public-chan" })).rejects.toMatchObject({
      status: 422,
      details: { code: "pusher_invalid_arguments" },
    });
    await expect(client.invoke("pusher_get_channel_users", { channel_name: "presence-ok", extra: 1 })).rejects.toMatchObject({
      status: 422,
      details: { code: "pusher_invalid_arguments" },
    });
    await expect(
      client.invoke("pusher_trigger_event", {
        channels: ["ok"],
        name: "ev",
        data: "x".repeat(10 * 1024 + 1),
      }),
    ).rejects.toMatchObject({
      status: 422,
      details: { code: "pusher_invalid_arguments" },
    });
    await expect(
      client.invoke("pusher_trigger_event", { channels: ["ok"], name: "ev", data: "hi", extra: 1 }),
    ).rejects.toMatchObject({
      status: 422,
      details: { code: "pusher_invalid_arguments" },
    });
    await expect(client.invoke("pusher_trigger_batch", { batch: [] })).rejects.toMatchObject({
      status: 422,
      details: { code: "pusher_invalid_arguments" },
    });
    await expect(
      client.invoke("pusher_trigger_batch", { batch: [{ channel: "ok", name: "ev", data: "hi", extra: 1 }] }),
    ).rejects.toMatchObject({
      status: 422,
      details: { code: "pusher_invalid_arguments" },
    });
    await expect(client.invoke("pusher_unknown", {})).rejects.toMatchObject({
      status: 404,
      details: { code: "pusher_unknown_tool" },
    });
  });

  it("maps HTTP errors, guards malformed responses, preserves pre-aborted write deadline vs in-flight write outcome_unknown, and enforces 4 MiB cap", async () => {
    const authClient = pusherClient({ Authorization: `Bearer ${TEST_URL}` }, async () =>
      new Response("Invalid signature", { status: 401 }),
    );
    await expect(authClient.probe()).rejects.toMatchObject({
      status: 401,
      details: { code: "pusher_auth_failed" },
    });

    const badChannels = pusherClient({ Authorization: `Bearer ${TEST_URL}` }, async () => jsonResponse({}));
    await expect(badChannels.probe()).rejects.toMatchObject({
      status: 502,
      details: { code: "pusher_invalid_response" },
    });

    const badWrite = pusherClient({ Authorization: `Bearer ${TEST_URL}` }, async () => jsonResponse(["not-an-object"]));
    await expect(
      badWrite.invoke("pusher_trigger_event", { channels: ["c"], name: "e", data: "d" }),
    ).rejects.toMatchObject({
      status: 502,
      details: { code: "pusher_outcome_unknown" },
    });

    const preAborted = new AbortController();
    preAborted.abort();
    let preAbortedCalls = 0;
    const preAbortedClient = pusherClient(
      { Authorization: `Bearer ${TEST_URL}` },
      async () => {
        preAbortedCalls++;
        return jsonResponse({});
      },
      preAborted.signal,
    );
    await expect(
      preAbortedClient.invoke("pusher_trigger_event", { channels: ["c"], name: "e", data: "d" }),
    ).rejects.toMatchObject({
      status: 504,
      details: { code: "pusher_deadline_exceeded" },
    });
    expect(preAbortedCalls).toBe(0);

    const midFlight = new AbortController();
    const midFlightClient = pusherClient(
      { Authorization: `Bearer ${TEST_URL}` },
      async () => {
        midFlight.abort();
        return await new Promise<Response>(() => {});
      },
      midFlight.signal,
    );
    await expect(
      midFlightClient.invoke("pusher_trigger_event", { channels: ["c"], name: "e", data: "d" }),
    ).rejects.toMatchObject({
      status: 504,
      details: { code: "pusher_outcome_unknown" },
    });

    const oversized = pusherClient({ Authorization: `Bearer ${TEST_URL}` }, async () =>
      new Response("x".repeat(4 * 1024 * 1024 + 64), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await expect(oversized.probe()).rejects.toMatchObject({
      status: 502,
      details: { code: "pusher_output_limit" },
    });
  });

  it("signs percent-encoded query strings identically to the transmitted URL", async () => {
    const fixedTs = 1797177000;
    let capturedUrl = "";
    const client = pusherClient(
      { Authorization: `Bearer ${TEST_URL}` },
      async (url) => {
        capturedUrl = url;
        return jsonResponse({ channels: {} });
      },
      undefined,
      undefined,
      () => fixedTs,
    );
    await client.invoke("pusher_list_channels", {
      info: ["user_count", "subscription_count"],
    });
    const parsed = new URL(capturedUrl);
    const sig = parsed.searchParams.get("auth_signature");
    parsed.searchParams.delete("auth_signature");
    const transmittedQuery = parsed.searchParams.toString();
    expect(transmittedQuery).toContain("info=user_count%2Csubscription_count");
    const expectedSig = createHmac("sha256", TEST_SECRET)
      .update(`GET\n${parsed.pathname}\n${transmittedQuery}`, "utf8")
      .digest("hex");
    expect(sig).toBe(expectedSig);
  });
});
