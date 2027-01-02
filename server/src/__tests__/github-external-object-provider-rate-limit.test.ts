import type { Db } from "@paperclipai/db";
import { recognizeLinkPreview } from "@paperclipai/shared";
import { describe, expect, it, vi } from "vitest";
import { createGitHubExternalObjectProvider } from "../services/github-external-object-provider.js";
import { computeFailureBackoffSeconds, computeResolvedTtlSeconds } from "../services/external-objects.js";
import { createGitHubLinkPreviewProvider } from "../services/github-link-preview.js";
import { createPullRequestMergeDetailsResolver } from "../services/github-pull-request-merge.js";

function makeDb() {
  return {} as unknown as Db;
}

function makePrObject(owner: string, repo: string, number: number) {
  return {
    externalId: `${owner}/${repo}#pull/${number}`,
    sanitizedCanonicalUrl: `https://github.com/${owner}/${repo}/pull/${number}`,
  };
}

describe("GitHub external object provider rate-limit and inaccessible-repo backoff", () => {
  it("short-circuits subsequent requests under the same credential after a 429 without issuing more HTTP calls", async () => {
    const baseNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);
    try {
      const fetch = vi.fn(async () => new Response("", { status: 429, headers: { "retry-after": "120" } }));
      const provider = createGitHubExternalObjectProvider(makeDb(), { fetch, credentialProvider: () => null });
      const prResolver = provider.resolvers.find((r) => r.objectType === "pull_request")!;

      const first = await prResolver.resolve({ companyId: "co-1", object: makePrObject("paperclipai", "paperclip", 27028) });
      expect(first).toMatchObject({ ok: false, liveness: "rate_limited", errorCode: "github_rate_limited", retryAfterSeconds: 120 });
      expect(fetch).toHaveBeenCalledTimes(1);

      const second = await prResolver.resolve({ companyId: "co-1", object: makePrObject("paperclipai", "paperclip", 27029) });
      expect(second).toMatchObject({ ok: false, liveness: "rate_limited", errorCode: "github_rate_limited" });
      expect(fetch).toHaveBeenCalledTimes(1);

      nowSpy.mockReturnValue(baseNow + 121_000);
      fetch.mockResolvedValueOnce(Response.json({ title: "Promote Environments", state: "closed", merged: true, updated_at: "2026-12-23T23:00:00Z" }));
      const third = await prResolver.resolve({ companyId: "co-1", object: makePrObject("paperclipai", "paperclip", 27028) });
      expect(third).toMatchObject({ ok: true, snapshot: expect.objectContaining({ statusKey: "merged", isTerminal: true }) });
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("classifies secondary rate-limit 403 responses with retry-after as rate_limited and isolates backoff per credential", async () => {
    const baseNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);
    try {
      let currentCred: { token: string; source: "managed_connection"; secretName: null } | null = null;
      const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        if (!headers.authorization) {
          return new Response("", {
            status: 403,
            headers: { "x-ratelimit-remaining": "42", "retry-after": "180" },
          });
        }
        return Response.json({ title: "Merged PR", state: "closed", merged: true, updated_at: "2026-12-23T23:00:00Z" });
      });
      const provider = createGitHubExternalObjectProvider(makeDb(), {
        fetch,
        credentialProvider: () => currentCred,
      });
      const prResolver = provider.resolvers.find((r) => r.objectType === "pull_request")!;

      const anonFirst = await prResolver.resolve({ companyId: "co-1", object: makePrObject("paperclipai", "paperclip", 27028) });
      expect(anonFirst).toMatchObject({ ok: false, liveness: "rate_limited", errorCode: "github_rate_limited", retryAfterSeconds: 180 });
      expect(fetch).toHaveBeenCalledTimes(1);

      const anonSecond = await prResolver.resolve({ companyId: "co-1", object: makePrObject("paperclipai", "paperclip", 27029) });
      expect(anonSecond).toMatchObject({ ok: false, liveness: "rate_limited", errorCode: "github_rate_limited" });
      expect(fetch).toHaveBeenCalledTimes(1);

      currentCred = { token: "gho_viewer_token", source: "managed_connection", secretName: null };
      const authed = await prResolver.resolve({ companyId: "co-1", object: makePrObject("paperclipai", "paperclip", 27028) });
      expect(authed).toMatchObject({ ok: true, snapshot: expect.objectContaining({ statusKey: "merged", isTerminal: true }) });
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("short-circuits subsequent PR fetches in a cached hidden private repo while preserving 5-minute retry TTL", async () => {
    const baseNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);
    try {
      let token: string | null = null;
      const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        if (!headers.authorization) {
          return new Response(null, { status: 404 });
        }
        return Response.json({ title: "Private PR", state: "closed", merged: true, updated_at: "2026-12-23T23:00:00Z" });
      });
      const provider = createGitHubExternalObjectProvider(makeDb(), {
        fetch,
        credentialProvider: () => (token ? { token, source: "company_secret", secretName: "GITHUB_TOKEN" } : null),
      });
      const prResolver = provider.resolvers.find((r) => r.objectType === "pull_request")!;

      const first = await prResolver.resolve({ companyId: "co-1", object: makePrObject("paperclipai", "paperclip-cloud", 1072) });
      expect(first).toMatchObject({
        ok: false,
        liveness: "auth_required",
        errorCode: "github_repo_not_accessible",
        retryAfterSeconds: 300,
      });
      expect(fetch).toHaveBeenCalledTimes(2);

      const second = await prResolver.resolve({ companyId: "co-1", object: makePrObject("paperclipai", "paperclip-cloud", 1082) });
      expect(second).toMatchObject({
        ok: false,
        liveness: "auth_required",
        errorCode: "github_repo_not_accessible",
        retryAfterSeconds: 300,
      });
      expect(fetch).toHaveBeenCalledTimes(2);

      token = "ghp_company_token";
      const third = await prResolver.resolve({ companyId: "co-1", object: makePrObject("paperclipai", "paperclip-cloud", 1082) });
      expect(third).toMatchObject({ ok: true, snapshot: expect.objectContaining({ statusKey: "merged", isTerminal: true }) });
      expect(fetch).toHaveBeenCalledTimes(3);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("preserves the later rate-limit deadline when concurrent responses finish out of order", async () => {
    const baseNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);
    try {
      let releaseSecondary!: (response: Response) => void;
      const secondaryPromise = new Promise<Response>((resolve) => {
        releaseSecondary = resolve;
      });
      const primaryResetEpoch = Math.floor(baseNow / 1000) + 600;
      const fetch = vi.fn(async (url: string) => {
        if (url.endsWith("/pulls/1")) {
          return new Response("", {
            status: 403,
            headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(primaryResetEpoch) },
          });
        }
        return secondaryPromise;
      });
      const provider = createGitHubExternalObjectProvider(makeDb(), { fetch, credentialProvider: () => null });
      const prResolver = provider.resolvers.find((r) => r.objectType === "pull_request")!;

      const firstPromise = prResolver.resolve({ companyId: "co-1", object: makePrObject("paperclipai", "paperclip", 1) });
      const secondPromise = prResolver.resolve({ companyId: "co-1", object: makePrObject("paperclipai", "paperclip", 2) });

      const first = await firstPromise;
      expect(first).toMatchObject({ ok: false, liveness: "rate_limited", retryAfterSeconds: 600 });

      releaseSecondary(new Response("", { status: 429, headers: { "retry-after": "60" } }));
      const second = await secondPromise;
      expect(second).toMatchObject({ ok: false, liveness: "rate_limited", retryAfterSeconds: 60 });

      nowSpy.mockReturnValue(baseNow + 120_000);
      const third = await prResolver.resolve({ companyId: "co-1", object: makePrObject("paperclipai", "paperclip", 3) });
      expect(third).toMatchObject({ ok: false, liveness: "rate_limited", errorCode: "github_rate_limited" });
      if (!third.ok) {
        expect(third.retryAfterSeconds).toBeGreaterThanOrEqual(479);
      }
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("shares rate-limit backoff across external objects, link previews, and pull request merge details for the same db", async () => {
    const baseNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);
    try {
      const sharedDb = makeDb();
      const fetch = vi.fn(async () => new Response("", { status: 429, headers: { "retry-after": "240" } }));
      const externalObjectsProvider = createGitHubExternalObjectProvider(sharedDb, { fetch, credentialProvider: () => null });
      const linkPreviewProvider = createGitHubLinkPreviewProvider(sharedDb, { fetch, credentialProvider: () => null });
      const mergeDetailsResolver = createPullRequestMergeDetailsResolver(sharedDb, { fetch, credentialProvider: () => null });

      const prResolver = externalObjectsProvider.resolvers.find((r) => r.objectType === "pull_request")!;
      const first = await prResolver.resolve({ companyId: "co-1", object: makePrObject("paperclipai", "paperclip", 27028) });
      expect(first).toMatchObject({ ok: false, liveness: "rate_limited", retryAfterSeconds: 240 });
      expect(fetch).toHaveBeenCalledTimes(1);

      const previewTarget = recognizeLinkPreview("https://github.com/paperclipai/paperclip/pull/27029")!;
      const previewResult = await linkPreviewProvider.resolve(previewTarget, { companyId: "co-1", userId: null }, new AbortController().signal);
      expect(previewResult.preview).toBeNull();
      expect(previewResult.maxAgeMs).toBeGreaterThanOrEqual(240_000);
      expect(fetch).toHaveBeenCalledTimes(1);

      const mergeDetails = await mergeDetailsResolver("co-1", { host: "github.com", owner: "paperclipai", repo: "paperclip", number: 27030 });
      expect(mergeDetails).toEqual({ state: "unknown", headRef: null, headSha: null, retryAtMs: baseNow + 240_000 });
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("sends If-None-Match for previously resolved objects and handles 304 Not Modified without calling GraphQL", async () => {
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      expect(headers["if-none-match"]).toBe('W/"etag-v1"');
      return new Response(null, { status: 304, headers: { etag: 'W/"etag-v1"' } });
    });
    const provider = createGitHubExternalObjectProvider(makeDb(), {
      fetch,
      credentialProvider: () => ({ token: "ghp_company", source: "company_secret", secretName: null }),
    });
    const prResolver = provider.resolvers.find((r) => r.objectType === "pull_request")!;

    const result = await prResolver.resolve({
      companyId: "co-1",
      object: {
        ...makePrObject("paperclipai", "paperclip", 27069),
        etag: 'W/"etag-v1"',
        lastResolvedAt: new Date("2026-12-24T00:00:00Z"),
        statusKey: "open",
      },
    });
    expect(result).toEqual({
      ok: true,
      notModified: true,
      etag: 'W/"etag-v1"',
      ttlSeconds: 300,
      isTerminal: false,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("shares merge-queue cache across providers for the same db and records GraphQL 429 in shared backoff", async () => {
    const baseNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);
    try {
      const sharedDb = makeDb();
      let graphqlCalls = 0;
      const fetch = vi.fn(async (url: string) => {
        if (url === "https://api.github.com/graphql") {
          graphqlCalls += 1;
          return Response.json({ data: { repository: { pullRequest: { mergeQueueEntry: { state: "QUEUED" } } } } });
        }
        return Response.json({ title: "Open PR", state: "open", draft: false, merged: false, updated_at: "2026-12-24T00:00:00Z" });
      });
      const providerA = createGitHubExternalObjectProvider(sharedDb, {
        fetch,
        credentialProvider: () => ({ token: "ghp_company", source: "company_secret", secretName: null }),
      });
      const providerB = createGitHubExternalObjectProvider(sharedDb, {
        fetch,
        credentialProvider: () => ({ token: "ghp_company", source: "company_secret", secretName: null }),
      });
      const prA = providerA.resolvers.find((r) => r.objectType === "pull_request")!;
      const prB = providerB.resolvers.find((r) => r.objectType === "pull_request")!;

      await prA.resolve({ companyId: "co-1", object: makePrObject("paperclipai", "paperclip", 900) });
      nowSpy.mockReturnValue(baseNow + 120_000);
      await prB.resolve({ companyId: "co-1", object: makePrObject("paperclipai", "paperclip", 900) });
      expect(graphqlCalls).toBe(1);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("caches private-repo denials for server_env tokens while never caching public verdicts", async () => {
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith("/repos/paperclipai/paperclip-cloud")) {
        return Response.json({ private: true });
      }
      return Response.json({ title: "Private PR", state: "open", draft: false, merged: false });
    });
    const provider = createGitHubExternalObjectProvider(makeDb(), {
      fetch,
      credentialProvider: () => ({ token: "ghp_env", source: "server_env", secretName: null }),
    });
    const prResolver = provider.resolvers.find((r) => r.objectType === "pull_request")!;

    const first = await prResolver.resolve({ companyId: "co-1", object: makePrObject("paperclipai", "paperclip-cloud", 1) });
    const second = await prResolver.resolve({ companyId: "co-1", object: makePrObject("paperclipai", "paperclip-cloud", 2) });
    expect(first).toMatchObject({ ok: false, liveness: "auth_required", errorCode: "github_repo_requires_company_token" });
    expect(second).toMatchObject({ ok: false, liveness: "auth_required", errorCode: "github_repo_requires_company_token" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("applies exponential backoff for repeated auth_required/unreachable errors and age-based backoff for unchanged objects", () => {
    const t0 = new Date("2026-12-24T00:00:00Z");
    const first = computeFailureBackoffSeconds(
      { liveness: "fresh", lastErrorAt: null, nextRefreshAt: null },
      { liveness: "auth_required", retryAfterSeconds: 300 },
    );
    expect(first).toBe(300);

    const second = computeFailureBackoffSeconds(
      { liveness: "auth_required", lastErrorAt: t0, nextRefreshAt: new Date(t0.getTime() + 300_000) },
      { liveness: "auth_required", retryAfterSeconds: 300 },
    );
    expect(second).toBe(600);

    const cappedAuth = computeFailureBackoffSeconds(
      { liveness: "auth_required", lastErrorAt: t0, nextRefreshAt: new Date(t0.getTime() + 10_000_000) },
      { liveness: "auth_required", retryAfterSeconds: 300 },
    );
    expect(cappedAuth).toBe(4 * 3_600);

    const rateLimited = computeFailureBackoffSeconds(
      { liveness: "rate_limited", lastErrorAt: t0, nextRefreshAt: new Date(t0.getTime() + 600_000) },
      { liveness: "rate_limited", retryAfterSeconds: 120 },
    );
    expect(rateLimited).toBe(120);

    const now = new Date("2026-12-24T00:00:00Z");
    expect(computeResolvedTtlSeconds({ lastChangedAt: now, createdAt: now }, 300, false, now)).toBe(300);
    expect(computeResolvedTtlSeconds(
      { lastChangedAt: new Date(now.getTime() - 2 * 24 * 60 * 60_000), createdAt: now },
      300,
      false,
      now,
    )).toBe(15 * 60);
    expect(computeResolvedTtlSeconds(
      { lastChangedAt: new Date(now.getTime() - 10 * 24 * 60 * 60_000), createdAt: now },
      300,
      false,
      now,
    )).toBe(60 * 60);
    expect(computeResolvedTtlSeconds(
      { lastChangedAt: new Date(now.getTime() - 10 * 24 * 60 * 60_000), createdAt: now },
      300,
      true,
      now,
    )).toBe(300);
  });

  it("isolates GraphQL merge-queue 429 backoff from REST PR resolution", async () => {
    let graphqlCalls = 0;
    let restCalls = 0;
    const fetch = vi.fn(async (url: string) => {
      if (url === "https://api.github.com/graphql") {
        graphqlCalls += 1;
        return new Response(JSON.stringify({ message: "GraphQL rate limit" }), {
          status: 429,
          headers: { "retry-after": "180" },
        });
      }
      restCalls += 1;
      return Response.json({
        title: `PR ${restCalls}`,
        state: "open",
        draft: false,
        merged: false,
        user: { login: "alice" },
      });
    });

    const provider = createGitHubExternalObjectProvider(null as never, {
      fetch,
      credentialProvider: async () => ({ token: "gho_company", source: "company_secret", secretName: null }),
      rateLimitBackoff: new Map(),
      mergeQueueCache: new Map(),
    });
    const resolver = provider.resolvers.find((candidate) => candidate.objectType === "pull_request")!;

    const first = await resolver.resolve({ companyId: "company-1", object: makePrObject("acme", "app", 301) });
    const second = await resolver.resolve({ companyId: "company-1", object: makePrObject("acme", "app", 302) });

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(restCalls).toBe(2);
    expect(graphqlCalls).toBe(1);
  });

  it("preserves isTerminal: true on 304 Not Modified for closed pull requests", async () => {
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      expect(headers["if-none-match"]).toBe('W/"etag-closed"');
      return new Response(null, { status: 304, headers: { etag: 'W/"etag-closed"' } });
    });

    const provider = createGitHubExternalObjectProvider(null as never, {
      fetch,
      credentialProvider: async () => ({ token: "gho_company", source: "company_secret", secretName: null }),
      rateLimitBackoff: new Map(),
      mergeQueueCache: new Map(),
    });
    const resolver = provider.resolvers.find((candidate) => candidate.objectType === "pull_request")!;

    const result = await resolver.resolve({
      companyId: "company-1",
      object: {
        ...makePrObject("acme", "app", 303),
        etag: 'W/"etag-closed"',
        lastResolvedAt: new Date("2026-12-24T00:00:00Z"),
        statusKey: "closed",
      },
    });

    expect(result).toMatchObject({
      ok: true,
      notModified: true,
      isTerminal: true,
    });
  });

  it("omits ETag when GraphQL merge-queue lookup fails so a subsequent refresh recovers the queued badge", async () => {
    let graphqlFailing = true;
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (url.endsWith("/graphql")) {
        if (graphqlFailing) {
          return new Response(JSON.stringify({ message: "GraphQL unavailable" }), { status: 503 });
        }
        return Response.json({ data: { repository: { pullRequest: { mergeQueueEntry: { state: "QUEUED" } } } } });
      }
      if (headers["if-none-match"]) {
        return new Response(null, { status: 304, headers: { etag: 'W/"etag-queued"' } });
      }
      return new Response(JSON.stringify({
        title: "Queued PR",
        state: "open",
        draft: false,
        merged: false,
        user: { login: "alice" },
      }), { status: 200, headers: { "content-type": "application/json", etag: 'W/"etag-queued"' } });
    });

    const provider = createGitHubExternalObjectProvider(null as never, {
      fetch,
      credentialProvider: async () => ({ token: "gho_company", source: "company_secret", secretName: null }),
      rateLimitBackoff: new Map(),
      mergeQueueCache: new Map(),
    });
    const resolver = provider.resolvers.find((candidate) => candidate.objectType === "pull_request")!;

    const first = await resolver.resolve({ companyId: "company-1", object: makePrObject("acme", "app", 304) });
    expect(first.ok).toBe(true);
    if (!first.ok || "notModified" in first) throw new Error("expected snapshot");
    expect(first.snapshot.statusKey).toBe("open");
    expect(first.snapshot.etag).toBeNull();

    graphqlFailing = false;
    const second = await resolver.resolve({
      companyId: "company-1",
      object: {
        ...makePrObject("acme", "app", 304),
        etag: first.snapshot.etag,
        lastResolvedAt: new Date(),
        statusKey: first.snapshot.statusKey,
      },
    });
    expect(second.ok).toBe(true);
    if (!second.ok || "notModified" in second) throw new Error("expected recovered snapshot");
    expect(second.snapshot.statusKey).toBe("queued");
    expect(second.snapshot.etag).toBe('W/"etag-queued"');
  });
});
