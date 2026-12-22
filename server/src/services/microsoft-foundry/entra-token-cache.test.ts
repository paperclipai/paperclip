import { describe, expect, it, vi } from "vitest";
import {
  EntraTokenCache,
  EntraTokenError,
  FOUNDRY_AGENT_TOKEN_SCOPE,
  FOUNDRY_INFERENCE_TOKEN_SCOPE,
} from "./entra-token-cache.js";

const TENANT_ID = "11111111-1111-4111-8111-111111111111";
const CLIENT_ID = "22222222-2222-4222-8222-222222222222";
const CLIENT_SECRET = "super-secret-entra-value-xyz";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("EntraTokenCache", () => {
  it("exchanges client credentials on cold miss and returns warm hits in 0ms without re-fetching or creating setInterval timers", async () => {
    let nowMs = 1_700_000_000_000;
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe(
        `https://login.microsoftonline.com/${TENANT_ID}/oauth2/v2.0/token`,
      );
      expect(init?.method).toBe("POST");
      expect(init?.redirect).toBe("error");
      const params = new URLSearchParams(String(init?.body));
      expect(params.get("grant_type")).toBe("client_credentials");
      expect(params.get("client_id")).toBe(CLIENT_ID);
      expect(params.get("client_secret")).toBe(CLIENT_SECRET);
      expect(params.get("scope")).toBe(FOUNDRY_AGENT_TOKEN_SCOPE);
      return jsonResponse({ access_token: "token-1", expires_in: 3600 });
    });

    const cache = new EntraTokenCache({
      fetch: fetchMock,
      now: () => nowMs,
    });

    const first = await cache.getAccessToken({
      companyId: "comp-1",
      connectionId: "conn-1",
      secretRevisionOrHash: "v1",
      tenantId: TENANT_ID,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
    });
    expect(first).toBe("token-1");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Advance 10 minutes (still 50 minutes left -> warm cache hit, 0 network calls)
    nowMs += 10 * 60 * 1000;
    const second = await cache.getAccessToken({
      companyId: "comp-1",
      connectionId: "conn-1",
      secretRevisionOrHash: "v1",
      tenantId: TENANT_ID,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
    });
    expect(second).toBe("token-1");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(setIntervalSpy).not.toHaveBeenCalled();
    setIntervalSpy.mockRestore();
  });

  it("returns valid cached token immediately within the 5-minute refresh window while proactively refreshing in the background", async () => {
    let nowMs = 1_700_000_000_000;
    let resolveBackgroundRefresh!: (res: Response) => void;
    let callCount = 0;

    const fetchMock = vi.fn<typeof fetch>(async () => {
      callCount += 1;
      if (callCount === 1) {
        return jsonResponse({ access_token: "token-v1", expires_in: 3600 });
      }
      return new Promise<Response>((resolve) => {
        resolveBackgroundRefresh = resolve;
      });
    });

    const cache = new EntraTokenCache({
      fetch: fetchMock,
      now: () => nowMs,
    });

    const req = {
      companyId: "comp-1",
      connectionId: "conn-1",
      secretRevisionOrHash: "v1",
      tenantId: TENANT_ID,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
    };

    expect(await cache.getAccessToken(req)).toBe("token-v1");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Move to 3 minutes before expiry (inside the 5-minute proactive refresh window)
    nowMs += 57 * 60 * 1000;

    // Must return the still-valid token immediately without waiting for background refresh!
    const warm1 = await cache.getAccessToken(req);
    const warm2 = await cache.getAccessToken(req);
    expect(warm1).toBe("token-v1");
    expect(warm2).toBe("token-v1");
    // Background refresh was deduplicated across both warm calls
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(cache.stats().inFlightRefreshes).toBe(1);

    // Complete background refresh
    resolveBackgroundRefresh(
      jsonResponse({ access_token: "token-v2", expires_in: 3600 }),
    );
    await vi.waitFor(() => {
      expect(cache.stats().inFlightRefreshes).toBe(0);
    });

    // Next call gets the freshly refreshed token in 0ms
    const warm3 = await cache.getAccessToken(req);
    expect(warm3).toBe("token-v2");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("deduplicates concurrent cold refreshes into a single upstream request", async () => {
    let resolveFetch!: (res: Response) => void;
    const fetchMock = vi.fn<typeof fetch>(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );

    const cache = new EntraTokenCache({ fetch: fetchMock });
    const req = {
      companyId: "comp-1",
      connectionId: "conn-1",
      secretRevisionOrHash: "v1",
      tenantId: TENANT_ID,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
    };

    const promises = Array.from({ length: 5 }, () => cache.getAccessToken(req));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    resolveFetch(jsonResponse({ access_token: "shared-token", expires_in: 3600 }));
    const results = await Promise.all(promises);
    expect(results).toEqual([
      "shared-token",
      "shared-token",
      "shared-token",
      "shared-token",
      "shared-token",
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("caches tokens independently by scope and secret revision, and supports invalidation", async () => {
    let counter = 0;
    const fetchMock = vi.fn<typeof fetch>(async () => {
      counter += 1;
      return jsonResponse({ access_token: `tok-${counter}`, expires_in: 3600 });
    });

    const cache = new EntraTokenCache({ fetch: fetchMock });
    const base = {
      companyId: "comp-1",
      connectionId: "conn-1",
      secretRevisionOrHash: "v1",
      tenantId: TENANT_ID,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
    };

    const agentTok = await cache.getAccessToken({
      ...base,
      scope: FOUNDRY_AGENT_TOKEN_SCOPE,
    });
    const inferenceTok = await cache.getAccessToken({
      ...base,
      scope: FOUNDRY_INFERENCE_TOKEN_SCOPE,
    });
    const rotatedTok = await cache.getAccessToken({
      ...base,
      secretRevisionOrHash: "v2",
      scope: FOUNDRY_AGENT_TOKEN_SCOPE,
    });
    const inPlaceRotatedSecretTok = await cache.getAccessToken({
      ...base,
      secretRevisionOrHash: "v2",
      clientSecret: "newly-rotated-secret-bytes-999",
      scope: FOUNDRY_AGENT_TOKEN_SCOPE,
    });

    expect(agentTok).toBe("tok-1");
    expect(inferenceTok).toBe("tok-2");
    expect(rotatedTok).toBe("tok-3");
    expect(inPlaceRotatedSecretTok).toBe("tok-4");
    expect(fetchMock).toHaveBeenCalledTimes(4);

    cache.invalidate("comp-1", "conn-1");
    expect(cache.stats().cachedEntries).toBe(0);
  });

  it("recovers cleanly when background refresh fails and redacts secrets from errors", async () => {
    let nowMs = 1_700_000_000_000;
    let attempt = 0;
    const fetchMock = vi.fn<typeof fetch>(async () => {
      attempt += 1;
      if (attempt === 1) {
        return jsonResponse({ access_token: "initial-tok", expires_in: 3600 });
      }
      if (attempt === 2) {
        return jsonResponse(
          {
            error: "temporarily_unavailable",
            error_description: `Upstream failed while checking ${CLIENT_SECRET}`,
          },
          503,
        );
      }
      return jsonResponse({ access_token: "recovered-tok", expires_in: 3600 });
    });

    const cache = new EntraTokenCache({
      fetch: fetchMock,
      now: () => nowMs,
    });
    const req = {
      companyId: "comp-1",
      connectionId: "conn-1",
      secretRevisionOrHash: "v1",
      tenantId: TENANT_ID,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
    };

    expect(await cache.getAccessToken(req)).toBe("initial-tok");

    // Enter 5-minute refresh window -> background refresh fails, still returns initial-tok
    nowMs += 57 * 60 * 1000;
    expect(await cache.getAccessToken(req)).toBe("initial-tok");
    await vi.waitFor(() => {
      expect(cache.stats().inFlightRefreshes).toBe(0);
    });

    // Advance past hard expiry -> foreground refresh runs and recovers cleanly
    nowMs += 3 * 60 * 1000;
    expect(await cache.getAccessToken(req)).toBe("recovered-tok");
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // Verify error sanitization never leaks clientSecret
    const failFetch = vi.fn<typeof fetch>(async () =>
      jsonResponse(
        {
          error: "invalid_client",
          error_description: `Bad secret ${CLIENT_SECRET} rejected`,
        },
        401,
      ),
    );
    const failCache = new EntraTokenCache({ fetch: failFetch });
    await expect(failCache.getAccessToken(req)).rejects.toThrowError(
      EntraTokenError,
    );
    try {
      await failCache.getAccessToken(req);
    } catch (err) {
      expect((err as Error).message).not.toContain(CLIENT_SECRET);
      expect((err as Error).message).toContain("[REDACTED]");
    }
  });

  it("synchronously refreshes near-expiry tokens when minRemainingMs exceeds remaining lifetime (capped at half TTL)", async () => {
    let nowMs = 1_700_000_000_000;
    let calls = 0;
    const fetchMock = vi.fn<typeof fetch>(async () => {
      calls += 1;
      return jsonResponse({
        access_token: `tok-${calls}`,
        expires_in: 3600,
      });
    });

    const cache = new EntraTokenCache({
      fetch: fetchMock,
      now: () => nowMs,
    });
    const req = {
      companyId: "comp-1",
      connectionId: "conn-1",
      secretRevisionOrHash: "v1",
      tenantId: TENANT_ID,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
    };

    expect(await cache.getAccessToken(req, { minRemainingMs: 15 * 60_000 })).toBe(
      "tok-1",
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 40 minutes left (> 15m minRemainingMs) -> warm 0ms hit
    nowMs += 20 * 60_000;
    expect(await cache.getAccessToken(req, { minRemainingMs: 15 * 60_000 })).toBe(
      "tok-1",
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Advance until only 45 seconds remain -> default getAccessToken() would return
    // tok-1 + background refresh, whereas minRemainingMs: 15m MUST synchronously
    // await a fresh token before launching a run!
    nowMs += 39 * 60_000 + 15_000;
    expect(await cache.getAccessToken(req, { minRemainingMs: 15 * 60_000 })).toBe(
      "tok-2",
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
