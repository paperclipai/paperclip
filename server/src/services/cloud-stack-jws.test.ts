import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  cloudStackAuthConfigFromEnv,
  CloudStackJwsError,
  createCloudStackJwsClient,
  parseEd25519PrivateKey,
  signCloudStackRequest,
  type CloudStackAuthConfig,
} from "./cloud-stack-jws.js";
import { MCP_MIRROR_MAX_BINDING_BYTES } from "./public-mcp/client-mirror-wire.js";

function makeConfig(overrides: Partial<CloudStackAuthConfig> = {}) {
  const signing = generateKeyPairSync("ed25519");
  const sealing = generateKeyPairSync("x25519");
  const signPrivateKey = signing.privateKey.export({ format: "pem", type: "pkcs8" }).toString().trim();
  const sealPrivateKey = sealing.privateKey.export({ format: "pem", type: "pkcs8" }).toString().trim();
  const signJwk = signing.privateKey.export({ format: "jwk" }) as { d: string };
  const config: CloudStackAuthConfig = {
    baseUrl: "https://my.paperclip.app",
    instanceId: "inst_stack_jws_test",
    environment: "production",
    signPrivateKey,
    sealPrivateKey,
    ...overrides,
  };
  return { config, signing, sealing, rawSignPrivateKey: signJwk.d };
}

describe("cloud-stack-jws", () => {
  it("parses PEM and raw 32-byte base64url Ed25519 private keys and rejects non-Ed25519 keys", () => {
    const { config, signing, sealing, rawSignPrivateKey } = makeConfig();
    const pemKey = parseEd25519PrivateKey(config.signPrivateKey);
    const rawKey = parseEd25519PrivateKey(rawSignPrivateKey);
    const jwsFromPem = signCloudStackRequest({ iss: "inst", op: "mcp-client-mirror" }, pemKey);
    const jwsFromRaw = signCloudStackRequest({ iss: "inst", op: "mcp-client-mirror" }, rawKey);

    for (const token of [jwsFromPem, jwsFromRaw]) {
      const [header, payload, signature] = token.split(".");
      expect(JSON.parse(Buffer.from(header!, "base64url").toString("utf8"))).toEqual({
        alg: "EdDSA",
        typ: "paperclip-cloud-connector-request+jwt",
      });
      expect(
        verify(null, Buffer.from(`${header}.${payload}`), signing.publicKey, Buffer.from(signature!, "base64url")),
      ).toBe(true);
    }

    const x25519Pem = sealing.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    expect(() => parseEd25519PrivateKey(x25519Pem)).toThrow(CloudStackJwsError);
  });

  it("loads managed stack auth config from env and enforces broker/environment invariants", () => {
    const { config } = makeConfig();
    expect(cloudStackAuthConfigFromEnv({})).toBeNull();

    const parsed = cloudStackAuthConfigFromEnv({
      PAPERCLIP_CLOUD_CONNECTOR_INSTANCE_ID: config.instanceId,
      PAPERCLIP_CLOUD_CONNECTOR_SIGN_PRIVATE_KEY: config.signPrivateKey,
      PAPERCLIP_CLOUD_CONNECTOR_SEAL_PRIVATE_KEY: config.sealPrivateKey,
      PAPERCLIP_CLOUD_CONNECTOR_ENVIRONMENT: "staging",
      PAPERCLIP_CLOUD_CONNECTOR_BASE_URL: "https://my-staging.paperclip.app/",
    });
    expect(parsed).toEqual({
      ...config,
      environment: "staging",
      baseUrl: "https://my-staging.paperclip.app",
    });

    expect(() =>
      cloudStackAuthConfigFromEnv({
        PAPERCLIP_CLOUD_CONNECTOR_INSTANCE_ID: config.instanceId,
        PAPERCLIP_CLOUD_CONNECTOR_SIGN_PRIVATE_KEY: config.signPrivateKey,
        PAPERCLIP_CLOUD_CONNECTOR_SEAL_PRIVATE_KEY: config.sealPrivateKey,
        PAPERCLIP_CLOUD_CONNECTOR_ENVIRONMENT: "staging",
        PAPERCLIP_CLOUD_CONNECTOR_BASE_URL: "https://my.paperclip.app",
      }),
    ).toThrow(CloudStackJwsError);
  });

  it("signs mcp-client-mirror with exact wire claims and enforces mirror envelope bounds", async () => {
    const { config, signing } = makeConfig();
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const client = createCloudStackJwsClient({
      config,
      now: () => 1_700_000_000_000,
      request: async (url, init) => {
        calls.push({ url: String(url), init });
        return new Response(
          JSON.stringify({ mcpClientMirror: { complete: false, nextSequence: 0, receivedRecords: 0 } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    const binding = JSON.stringify({ version: 1, operation: "begin" });
    const result = await client.syncMcpClientMirror(binding);
    expect(result).toEqual({ complete: false, nextSequence: 0, receivedRecords: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://my.paperclip.app/v1/connector/mcp-client-mirror");

    const body = JSON.parse(String(calls[0]!.init?.body)) as { request: string; binding: string };
    expect(body.binding).toBe(binding);
    const [header, payload, signature] = body.request.split(".");
    expect(
      verify(null, Buffer.from(`${header}.${payload}`), signing.publicKey, Buffer.from(signature!, "base64url")),
    ).toBe(true);
    const claims = JSON.parse(Buffer.from(payload!, "base64url").toString("utf8")) as Record<string, unknown>;
    expect(claims).toMatchObject({
      iss: config.instanceId,
      aud: "https://my.paperclip.app/v1/connector/mcp-client-mirror",
      sub: "instance-client-metadata",
      cid: "instance-client-metadata",
      env: "production",
      op: "mcp-client-mirror",
      iat: 1_700_000_000,
      exp: 1_700_000_060,
      sh: createHash("sha256").update(binding, "utf8").digest("base64url"),
    });

    await expect(
      client.syncMcpClientMirror(JSON.stringify({ padding: "x".repeat(MCP_MIRROR_MAX_BINDING_BYTES + 1) })),
    ).rejects.toThrow(/bounded wire contract/);
  });

  it("signs mcp-revocation-index and mcp-dot-subscription-authority with redirect=error and size guards", async () => {
    const { config, signing } = makeConfig();
    const request = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith("/mcp-revocation-index")) {
        return new Response(JSON.stringify({ mcpRevocationIndex: { complete: true } }), { status: 200 });
      }
      expect(init?.redirect).toBe("error");
      return new Response(JSON.stringify({ dotSubscriptionAuthority: { version: 1 } }), { status: 200 });
    });
    const client = createCloudStackJwsClient({ config, request, now: () => 1_700_000_000_000 });

    const revResult = await client.syncMcpRevocationIndex({
      subject: "user-1",
      companyId: "company-1",
      serialized: JSON.stringify({ operation: "complete" }),
    });
    expect(revResult).toEqual({ complete: true });

    const dotResult = await client.dotSubscriptionAuthority({
      subject: "user-2",
      companyId: "company-2",
      serialized: JSON.stringify({ proof: "opaque" }),
    });
    expect(dotResult).toEqual({ version: 1 });

    const dotBody = JSON.parse(String(request.mock.calls[1]![1]?.body)) as { request: string };
    const [h, p, s] = dotBody.request.split(".");
    expect(verify(null, Buffer.from(`${h}.${p}`), signing.publicKey, Buffer.from(s!, "base64url"))).toBe(true);
    expect(JSON.parse(Buffer.from(p!, "base64url").toString("utf8"))).toMatchObject({
      op: "mcp-dot-subscription-authority",
      sub: "user-2",
      cid: "company-2",
    });

    await expect(
      client.dotSubscriptionAuthority({
        subject: "user-2",
        companyId: "company-2",
        serialized: "x".repeat(28_001),
      }),
    ).rejects.toMatchObject({ code: "CONNECTOR_CONFIG_INVALID" });
  });

  it("exposes only allowlisted broker rejection reasons and Retry-After on HTTP failure", async () => {
    const { config } = makeConfig();
    const client = createCloudStackJwsClient({
      config,
      now: () => 1_700_000_000_000,
      request: async () =>
        new Response(JSON.stringify({ error: "RATE_LIMITED", detail: "secret-should-never-surface" }), {
          status: 429,
          headers: { "retry-after": "30" },
        }),
    });

    await expect(client.syncMcpClientMirror("{}")).rejects.toMatchObject({
      name: "CloudStackJwsError",
      code: "CONNECTOR_REQUEST_FAILED",
      status: 429,
      brokerReason: "RATE_LIMITED",
      retryAt: 1_700_000_030_000,
    });

    const unknownClient = createCloudStackJwsClient({
      config,
      request: async () =>
        new Response(JSON.stringify({ error: "ARBITRARY_SECRET_TOKEN_12345" }), { status: 403 }),
    });
    await expect(unknownClient.syncMcpClientMirror("{}")).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(CloudStackJwsError);
      const err = error as CloudStackJwsError;
      expect(err.brokerReason).toBe("UNKNOWN_BROKER_ERROR");
      expect(err.message).not.toContain("ARBITRARY_SECRET_TOKEN_12345");
      return true;
    });
  });
});
