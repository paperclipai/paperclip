import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  invalidatePaperclipCloudConnectorCapabilities,
  paperclipCloudConnectorCapabilitiesFromEnv,
  type PaperclipCloudConnectorConfig,
} from "./paperclip-cloud-connector.js";

function rawPrivateKey(key: KeyObject): string {
  const jwk = key.export({ format: "jwk" }) as { d?: string };
  if (!jwk.d) throw new Error("missing private key bytes");
  return jwk.d;
}

function config(instanceId = "inst_swr_test"): PaperclipCloudConnectorConfig {
  return {
    baseUrl: "https://my.example.test",
    instanceId,
    environment: "staging",
    signPrivateKey: rawPrivateKey(generateKeyPairSync("ed25519").privateKey),
    sealPrivateKey: rawPrivateKey(generateKeyPairSync("x25519").privateKey),
  };
}

function managedEnv(keys: PaperclipCloudConnectorConfig): NodeJS.ProcessEnv {
  return {
    PAPERCLIP_CLOUD_CONNECTOR_BASE_URL: keys.baseUrl,
    PAPERCLIP_CLOUD_CONNECTOR_INSTANCE_ID: keys.instanceId,
    PAPERCLIP_CLOUD_CONNECTOR_ENVIRONMENT: keys.environment,
    PAPERCLIP_CLOUD_CONNECTOR_SIGN_PRIVATE_KEY: keys.signPrivateKey,
    PAPERCLIP_CLOUD_CONNECTOR_SEAL_PRIVATE_KEY: keys.sealPrivateKey,
  };
}

const active = (profiles: string[]) =>
  Response.json({ active: true, status: "active", profiles });

describe("Paperclip Cloud connector capability stale-while-revalidate cache", () => {
  beforeEach(() => invalidatePaperclipCloudConnectorCapabilities());
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    invalidatePaperclipCloudConnectorCapabilities();
  });

  it("serves confirmed cached capabilities immediately after soft TTL expiry while coalescing one background refresh", async () => {
    const env = managedEnv(config());
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 10, 23, 12, 0, 0) });

    let resolveRefresh!: (response: Response) => void;
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(active(["github.code"]))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => {
        resolveRefresh = resolve;
      }));

    // Cold start blocks on broker and populates the cache
    await expect(paperclipCloudConnectorCapabilitiesFromEnv(env)).resolves.toEqual(["github.code"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Within soft TTL (60s), cache serves fresh with zero broker calls
    vi.advanceTimersByTime(30_000);
    await expect(paperclipCloudConnectorCapabilitiesFromEnv(env)).resolves.toEqual(["github.code"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Past 60s soft TTL (within max-stale window): returns stale immediately without blocking
    // and deduplicates concurrent callers onto a single background refresh
    vi.advanceTimersByTime(31_000);
    const [firstStale, secondStale] = await Promise.all([
      paperclipCloudConnectorCapabilitiesFromEnv(env),
      paperclipCloudConnectorCapabilitiesFromEnv(env),
    ]);
    expect(firstStale).toEqual(["github.code"]);
    expect(secondStale).toEqual(["github.code"]);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Once the background refresh completes, subsequent reads observe the updated capabilities
    resolveRefresh(active(["github.code", "asana.mcp"]));
    await vi.waitFor(async () => {
      await expect(paperclipCloudConnectorCapabilitiesFromEnv(env)).resolves.toEqual([
        "github.code",
        "asana.mcp",
      ]);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("blocks on broker again after the max-stale window expires", async () => {
    const env = managedEnv(config("inst_swr_expired"));
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 10, 23, 12, 0, 0) });

    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(active(["github.code"]))
      .mockResolvedValueOnce(active(["asana.mcp"]));

    await expect(paperclipCloudConnectorCapabilitiesFromEnv(env)).resolves.toEqual(["github.code"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Advance past 60s soft TTL + 10m max-stale window
    vi.advanceTimersByTime(12 * 60_000);
    await expect(paperclipCloudConnectorCapabilitiesFromEnv(env)).resolves.toEqual(["asana.mcp"]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("coalesces concurrent cold-start requests onto a single broker call", async () => {
    const env = managedEnv(config("inst_swr_cold"));
    let resolveCold!: (response: Response) => void;
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementationOnce(
      () => new Promise<Response>((resolve) => { resolveCold = resolve; }),
    );

    const p1 = paperclipCloudConnectorCapabilitiesFromEnv(env);
    const p2 = paperclipCloudConnectorCapabilitiesFromEnv(env);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    resolveCold(active(["github.code"]));
    await expect(Promise.all([p1, p2])).resolves.toEqual([["github.code"], ["github.code"]]);
  });

  it("preserves the confirmed stale window across transient background refresh failures, while dropping capabilities on rejection", async () => {
    const env = managedEnv(config("inst_swr_transient"));
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 10, 23, 12, 0, 0) });

    let resolveRetry!: (response: Response) => void;
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(active(["github.code"]))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: "RATE_LIMITED" }), { status: 429 }))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => {
        resolveRetry = resolve;
      }));

    // Initial confirmed read
    await expect(paperclipCloudConnectorCapabilitiesFromEnv(env)).resolves.toEqual(["github.code"]);

    // Soft TTL expires -> serves stale immediately and triggers background refresh that hits 429
    vi.advanceTimersByTime(61_000);
    await expect(paperclipCloudConnectorCapabilitiesFromEnv(env)).resolves.toEqual(["github.code"]);
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    // After the 5s backoff window, reads STILL serve stale immediately without blocking on the broker
    vi.advanceTimersByTime(6_000);
    await expect(paperclipCloudConnectorCapabilitiesFromEnv(env)).resolves.toEqual(["github.code"]);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // An explicit 401 rejection clears the cached capabilities once the refresh completes
    resolveRetry(new Response("removed", { status: 401 }));
    await vi.waitFor(async () => {
      await expect(paperclipCloudConnectorCapabilitiesFromEnv(env)).resolves.toEqual([]);
    });
  });
});
