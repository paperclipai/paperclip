import { generateKeyPairSync, verify } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { FAST_RESPONSE_DEFAULT_MODEL } from "@paperclipai/shared";
import {
  CLOUD_FAST_RESPONSE_LONG_COOLDOWN_MS,
  CLOUD_FAST_RESPONSE_SHORT_BACKOFF_MS,
  createCloudFastResponseKeyStore,
  normalizeCloudFastResponseModel,
} from "../services/cloud-fast-response-key-store.js";

function generateEd25519KeyPair() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" });
  const rawSeed = pkcs8.subarray(pkcs8.length - 32);
  return {
    privateKeyBase64Url: rawSeed.toString("base64url"),
    publicKey,
  };
}

function makeHostedEnv(
  privateKeyBase64Url: string,
  overrides: Record<string, string | undefined> = {},
) {
  return {
    PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "fleet-bearer-must-not-be-sent",
    PAPERCLIP_CLOUD_STACK_ID: "stack-fr-123",
    PAPERCLIP_CLOUD_API_ORIGIN: "https://cloud.paperclip.test",
    PAPERCLIP_CLOUD_CONNECTOR_SIGN_PRIVATE_KEY: privateKeyBase64Url,
    ...overrides,
  };
}

function activeCloudResponse(overrides: Record<string, unknown> = {}) {
  return new Response(
    JSON.stringify({
      provider: "openrouter_fast_response",
      status: "active",
      limitUsdCents: 1000,
      limitReset: "monthly",
      spentUsdCents: 25,
      remainingUsdCents: 975,
      defaultModel: "openrouter/openai/gpt-oss-120b",
      apiKey: "sk-or-v1-fast-response-secret-key",
      ...overrides,
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

describe("cloud-fast-response-key-store", () => {
  it("normalizes OpenRouter model names defensively", () => {
    expect(normalizeCloudFastResponseModel("openrouter/openai/gpt-oss-120b")).toBe(
      "openai/gpt-oss-120b",
    );
    expect(normalizeCloudFastResponseModel("  openai/gpt-4o-mini  ")).toBe(
      "openai/gpt-4o-mini",
    );
    expect(normalizeCloudFastResponseModel("openrouter/")).toBe(FAST_RESPONSE_DEFAULT_MODEL);
    expect(normalizeCloudFastResponseModel("")).toBe(FAST_RESPONSE_DEFAULT_MODEL);
    expect(normalizeCloudFastResponseModel(undefined)).toBe(FAST_RESPONSE_DEFAULT_MODEL);
  });

  it("lazily fetches with strict Ed25519 stack auth (no Bearer header), caches in RAM, and deduplicates concurrent cold fetches", async () => {
    const { privateKeyBase64Url, publicKey } = generateEd25519KeyPair();
    const fixedNow = 1_765_000_000_000;
    let resolveFetch!: (response: Response) => void;
    const fetchMock = vi.fn<typeof fetch>(() => {
      return new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      });
    });

    const store = createCloudFastResponseKeyStore({
      env: makeHostedEnv(privateKeyBase64Url),
      fetchImpl: fetchMock,
      now: () => fixedNow,
    });

    // Lazy: zero network requests on construction
    expect(fetchMock).not.toHaveBeenCalled();
    expect(store.isInCooldown()).toBe(false);
    expect(store.getCachedModel()).toBe(FAST_RESPONSE_DEFAULT_MODEL);

    // Two concurrent cold attempts trigger only one cloud request
    const p1 = store.prepareFastResponse();
    const p2 = store.prepareFastResponse();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    resolveFetch(activeCloudResponse({ defaultModel: "openrouter/openai/gpt-4o-mini" }));
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1).toBeTruthy();
    expect(r2).toBeTruthy();
    expect(r1?.credential).toBe("sk-or-v1-fast-response-secret-key");
    expect(r1?.model).toBe("openai/gpt-4o-mini");
    expect(r1?.metadata).toEqual({ provider: "openrouter", method: "api_key" });
    expect(store.getCachedModel()).toBe("openai/gpt-4o-mini");

    // Verify exact URL, method, Ed25519 signature, and absence of fleet Bearer token
    const [calledUrl, calledInit] = fetchMock.mock.calls[0]!;
    expect(String(calledUrl)).toBe("https://cloud.paperclip.test/v1/tenant/fast-response-key");
    expect(calledInit?.method).toBe("POST");
    expect(calledInit?.redirect).toBe("error");
    expect(calledInit?.body).toBe("{}");

    const headers = new Headers(calledInit?.headers);
    expect(headers.get("authorization")).toBeNull();
    expect(headers.get("x-paperclip-cloud-stack-id")).toBe("stack-fr-123");
    const timestamp = headers.get("x-paperclip-cloud-stack-timestamp");
    expect(timestamp).toBe(String(Math.floor(fixedNow / 1000)));
    const signature = headers.get("x-paperclip-cloud-stack-signature");
    expect(signature).toBeTruthy();
    const expectedPayload = Buffer.from(
      `POST\n/v1/tenant/fast-response-key\nstack-fr-123\n${timestamp}`,
      "utf8",
    );
    expect(
      verify(null, expectedPayload, publicKey, Buffer.from(signature!, "base64url")),
    ).toBe(true);

    // Subsequent call hits RAM cache with zero additional cloud fetches
    const r3 = await store.prepareFastResponse();
    expect(r3?.credential).toBe("sk-or-v1-fast-response-secret-key");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("returns null silently with zero network calls on self-hosted instances", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const store = createCloudFastResponseKeyStore({
      env: {},
      fetchImpl: fetchMock,
    });
    expect(await store.prepareFastResponse()).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    { label: "network error", impl: async () => { throw new Error("ECONNREFUSED sk-or-v1-should-not-leak"); } },
    { label: "cloud HTTP 503", impl: async () => new Response("unavailable", { status: 503 }) },
    { label: "invalid JSON", impl: async () => new Response("not-json", { status: 200 }) },
    { label: "active missing apiKey", impl: async () => activeCloudResponse({ apiKey: undefined }) },
  ])("backs off for shortBackoffMs on $label and recovers automatically", async ({ impl }) => {
    const { privateKeyBase64Url } = generateEd25519KeyPair();
    let currentTime = 1_765_000_000_000;
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(impl)
      .mockResolvedValueOnce(activeCloudResponse());

    const store = createCloudFastResponseKeyStore({
      env: makeHostedEnv(privateKeyBase64Url),
      fetchImpl: fetchMock,
      now: () => currentTime,
    });

    expect(await store.prepareFastResponse()).toBeNull();
    expect(store.isInCooldown()).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // During backoff window: returns null immediately without hitting cloud
    currentTime += CLOUD_FAST_RESPONSE_SHORT_BACKOFF_MS - 1_000;
    expect(await store.prepareFastResponse()).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // After backoff expires: automatically retries and recovers
    currentTime += 2_000;
    expect(store.isInCooldown()).toBe(false);
    const recovered = await store.prepareFastResponse();
    expect(recovered?.credential).toBe("sk-or-v1-fast-response-secret-key");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each(["ineligible", "disabled", "exhausted"] as const)(
    "enters long cooldown on cloud status %s and auto-recovers after cooldown",
    async (status) => {
      const { privateKeyBase64Url } = generateEd25519KeyPair();
      let currentTime = 1_765_000_000_000;
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              provider: "openrouter_fast_response",
              status,
              reason: status === "ineligible" ? "feature_disabled" : status,
              limitUsdCents: 1000,
              limitReset: "monthly",
              spentUsdCents: status === "exhausted" ? 1000 : 0,
              remainingUsdCents: 0,
              defaultModel: FAST_RESPONSE_DEFAULT_MODEL,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        )
        .mockResolvedValueOnce(activeCloudResponse());

      const store = createCloudFastResponseKeyStore({
        env: makeHostedEnv(privateKeyBase64Url),
        fetchImpl: fetchMock,
        now: () => currentTime,
      });

      expect(await store.prepareFastResponse()).toBeNull();
      expect(store.isInCooldown()).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Still silent inside 15-minute cooldown
      currentTime += CLOUD_FAST_RESPONSE_LONG_COOLDOWN_MS - 1_000;
      expect(await store.prepareFastResponse()).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Recovers automatically once cooldown elapses (e.g. canary enabled or 1st-of-month reset)
      currentTime += 2_000;
      const recovered = await store.prepareFastResponse();
      expect(recovered?.credential).toBe("sk-or-v1-fast-response-secret-key");
      expect(fetchMock).toHaveBeenCalledTimes(2);
    },
  );

  it.each([401, 402, 403, 429] as const)(
    "invalidates cached key and enters long cooldown silently on OpenRouter HTTP %d, then sends refreshUsage: true on post-cooldown re-fetch",
    async (httpStatus) => {
      const { privateKeyBase64Url } = generateEd25519KeyPair();
      let currentTime = 1_765_000_000_000;
      const customUpstream = "https://openrouter-edge.example.test/api/v1";
      const observedUrls: string[] = [];
      const cloudBodies: Array<Record<string, unknown>> = [];

      const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
        const target = String(url);
        observedUrls.push(target);
        if (target.endsWith("/v1/tenant/fast-response-key")) {
          cloudBodies.push(JSON.parse(String(init?.body ?? "{}")));
          const callNum = cloudBodies.length;
          return activeCloudResponse({
            apiKey: callNum === 1 ? "sk-or-v1-initial-key" : "sk-or-v1-refreshed-key",
          });
        }
        return new Response(JSON.stringify({ error: { message: "limit exceeded" } }), {
          status: httpStatus,
          headers: { "content-type": "application/json" },
        });
      });

      const store = createCloudFastResponseKeyStore({
        env: makeHostedEnv(privateKeyBase64Url, {
          PAPERCLIP_CLOUD_FAST_RESPONSE_OPENROUTER_BASE_URL: customUpstream,
        }),
        fetchImpl: fetchMock,
        now: () => currentTime,
      });

      const first = await store.prepareFastResponse();
      expect(first?.credential).toBe("sk-or-v1-initial-key");
      expect(cloudBodies[0]).toEqual({});

      // Trigger OpenRouter rejection through guarded fetch
      const orResp = await first!.fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
      });
      expect(orResp.status).toBe(httpStatus);
      expect(observedUrls).toContain(`${customUpstream}/chat/completions`);

      // Key is invalidated and store is in long cooldown
      expect(store.isInCooldown()).toBe(true);
      expect(await store.prepareFastResponse()).toBeNull();

      // Still dormant until cooldown expires
      currentTime += CLOUD_FAST_RESPONSE_LONG_COOLDOWN_MS - 1_000;
      expect(await store.prepareFastResponse()).toBeNull();

      // Re-fetches fresh key from paperclip-cloud with { refreshUsage: true } once cooldown expires
      currentTime += 2_000;
      const recovered = await store.prepareFastResponse();
      expect(recovered?.credential).toBe("sk-or-v1-refreshed-key");
      expect(cloudBodies).toEqual([{}, { refreshUsage: true }]);
    },
  );

  it("retains refreshUsage: true across transient cloud 503 after OpenRouter 402 and clears it once cloud returns exhausted", async () => {
    const { privateKeyBase64Url } = generateEd25519KeyPair();
    let currentTime = 1_765_000_000_000;
    const cloudBodies: Array<Record<string, unknown>> = [];
    let cloudAttempt = 0;

    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith("/v1/tenant/fast-response-key")) {
        cloudAttempt += 1;
        cloudBodies.push(JSON.parse(String(init?.body ?? "{}")));
        if (cloudAttempt === 1) return activeCloudResponse();
        if (cloudAttempt === 2) return new Response("unavailable", { status: 503 });
        if (cloudAttempt === 3) {
          return new Response(
            JSON.stringify({
              provider: "openrouter_fast_response",
              status: "exhausted",
              reason: "budget_exhausted",
              limitUsdCents: 1000,
              limitReset: "monthly",
              spentUsdCents: 1000,
              remainingUsdCents: 0,
              defaultModel: FAST_RESPONSE_DEFAULT_MODEL,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return activeCloudResponse({ apiKey: "sk-or-v1-reset-month-key" });
      }
      return new Response(JSON.stringify({ error: { message: "Key limit exceeded" } }), {
        status: 402,
        headers: { "content-type": "application/json" },
      });
    });

    const store = createCloudFastResponseKeyStore({
      env: makeHostedEnv(privateKeyBase64Url),
      fetchImpl: fetchMock,
      now: () => currentTime,
    });

    const first = await store.prepareFastResponse();
    await first!.fetch("https://openrouter.ai/api/v1/chat/completions", { method: "POST" });

    // After 15m cooldown: transient 503 keeps refreshUsage: true pending
    currentTime += CLOUD_FAST_RESPONSE_LONG_COOLDOWN_MS + 1_000;
    expect(await store.prepareFastResponse()).toBeNull();

    // After 60s short backoff: retries with refreshUsage: true and Cloud marks exhausted (clearing flag)
    currentTime += CLOUD_FAST_RESPONSE_SHORT_BACKOFF_MS + 1_000;
    expect(await store.prepareFastResponse()).toBeNull();

    // After next 15m cooldown (e.g. 1st of month reset): sends {} and recovers automatically
    currentTime += CLOUD_FAST_RESPONSE_LONG_COOLDOWN_MS + 1_000;
    const recovered = await store.prepareFastResponse();
    expect(recovered?.credential).toBe("sk-or-v1-reset-month-key");
    expect(cloudBodies).toEqual([
      {},
      { refreshUsage: true },
      { refreshUsage: true },
      {},
    ]);
  });

  it("keeps cached key valid on transient OpenRouter HTTP 500", async () => {
    const { privateKeyBase64Url } = generateEd25519KeyPair();
    const fetchMock = vi.fn<typeof fetch>(async (url) => {
      if (String(url).endsWith("/v1/tenant/fast-response-key")) {
        return activeCloudResponse();
      }
      return new Response("upstream error", { status: 500 });
    });

    const store = createCloudFastResponseKeyStore({
      env: makeHostedEnv(privateKeyBase64Url),
      fetchImpl: fetchMock,
    });

    const first = await store.prepareFastResponse();
    expect(first).toBeTruthy();
    const orResp = await first!.fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
    });
    expect(orResp.status).toBe(500);
    expect(store.isInCooldown()).toBe(false);

    // Cache remains warm — no redundant cloud fetch
    const second = await store.prepareFastResponse();
    expect(second?.credential).toBe("sk-or-v1-fast-response-secret-key");
    expect(
      fetchMock.mock.calls.filter(([u]) => String(u).endsWith("/v1/tenant/fast-response-key")),
    ).toHaveLength(1);
  });

  it("handles missing or malformed signing key silently with backoff", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const store = createCloudFastResponseKeyStore({
      env: makeHostedEnv("too-short"),
      fetchImpl: fetchMock,
    });

    expect(await store.prepareFastResponse()).toBeNull();
    expect(store.isInCooldown()).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
