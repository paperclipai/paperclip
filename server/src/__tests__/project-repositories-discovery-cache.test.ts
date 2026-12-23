import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { findRepositoryCatalogUnavailableError } from "../services/repository-catalog-unavailable-error.js";

const mocks = vi.hoisted(() => ({
  ghFetch: vi.fn(),
}));

vi.mock("../services/github-fetch.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/github-fetch.js")>()),
  ghFetch: (...args: unknown[]) => mocks.ghFetch(...args),
}));

import {
  loadProjectRepositoryVisibility,
  projectRepositoryIsPrivate,
  resetPublicRepositoryDiscoveryCacheForTest,
} from "../services/project-repositories.js";

function createEmptyCatalogDb(): Db {
  return {
    select: () => ({
      from: () => ({
        innerJoin: () => ({
          where: async () => [],
        }),
      }),
    }),
  } as unknown as Db;
}

describe("discoverPublicProjectRepository cache and coalescing", () => {
  beforeEach(() => {
    mocks.ghFetch.mockReset();
    resetPublicRepositoryDiscoveryCacheForTest();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetPublicRepositoryDiscoveryCacheForTest();
  });

  it("caches public discovery for 5 minutes and coalesces concurrent in-flight requests", async () => {
    let nowMs = Date.parse("2026-12-16T00:00:00.000Z");
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    let resolveFetch!: (response: Response) => void;
    mocks.ghFetch.mockImplementationOnce(
      () => new Promise<Response>((resolve) => { resolveFetch = resolve; }),
    );

    const db = createEmptyCatalogDb();
    const workspace = { repoUrl: "https://github.com/acme/public-repo", metadata: null };
    const [checkA, checkB] = await Promise.all([
      loadProjectRepositoryVisibility(db, "company-1"),
      loadProjectRepositoryVisibility(db, "company-1"),
    ]);

    const pA = checkA(workspace);
    const pB = checkB(workspace);
    expect(mocks.ghFetch).toHaveBeenCalledTimes(1);

    resolveFetch(Response.json({ full_name: "acme/public-repo", private: false }));
    expect(await Promise.all([pA, pB])).toEqual([false, false]);

    // 4m later -> served from cache without calling ghFetch again.
    nowMs += 4 * 60_000;
    const checkC = await loadProjectRepositoryVisibility(db, "company-1");
    expect(await checkC(workspace)).toBe(false);
    expect(mocks.ghFetch).toHaveBeenCalledTimes(1);

    // 6m total -> cache expired, refetches.
    nowMs += 2 * 60_000;
    mocks.ghFetch.mockResolvedValueOnce(Response.json({ full_name: "acme/public-repo", private: false }));
    const checkD = await loadProjectRepositoryVisibility(db, "company-1");
    expect(await checkD(workspace)).toBe(false);
    expect(mocks.ghFetch).toHaveBeenCalledTimes(2);
  });

  it("caches definitive 404 responses for 5 minutes without caching transient 5xx or network failures", async () => {
    const db = createEmptyCatalogDb();

    // Definitive 404 -> cached.
    mocks.ghFetch.mockResolvedValueOnce(new Response(null, { status: 404 }));
    const check404A = await loadProjectRepositoryVisibility(db, "company-1");
    await expect(check404A({ repoUrl: "https://github.com/acme/private-repo", metadata: null })).rejects.toThrow(
      "visibility is unavailable",
    );
    const check404B = await loadProjectRepositoryVisibility(db, "company-1");
    await expect(check404B({ repoUrl: "https://github.com/acme/private-repo", metadata: null })).rejects.toThrow(
      "visibility is unavailable",
    );
    expect(mocks.ghFetch).toHaveBeenCalledTimes(1);

    // Transient 503 -> NOT cached, retried on next call.
    mocks.ghFetch
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ full_name: "acme/flaky-repo", private: false }));
    const check503A = await loadProjectRepositoryVisibility(db, "company-1");
    await expect(check503A({ repoUrl: "https://github.com/acme/flaky-repo", metadata: null })).rejects.toThrow(
      "visibility is unavailable",
    );
    const check503B = await loadProjectRepositoryVisibility(db, "company-1");
    expect(await check503B({ repoUrl: "https://github.com/acme/flaky-repo", metadata: null })).toBe(false);
    expect(mocks.ghFetch).toHaveBeenCalledTimes(3);

    // Network error -> NOT cached, retried on next call.
    mocks.ghFetch
      .mockRejectedValueOnce(new TypeError("network down"))
      .mockResolvedValueOnce(Response.json({ full_name: "acme/net-repo", private: false }));
    const checkNetA = await loadProjectRepositoryVisibility(db, "company-1");
    await expect(checkNetA({ repoUrl: "https://github.com/acme/net-repo", metadata: null })).rejects.toThrow(
      "network down",
    );
    const checkNetB = await loadProjectRepositoryVisibility(db, "company-1");
    expect(await checkNetB({ repoUrl: "https://github.com/acme/net-repo", metadata: null })).toBe(false);
    expect(mocks.ghFetch).toHaveBeenCalledTimes(5);
  });

  it("evicts the oldest entry when exceeding 256 cached repositories", async () => {
    const db = createEmptyCatalogDb();
    mocks.ghFetch.mockImplementation(async (url: string) => {
      const fullName = String(url).replace("https://api.github.com/repos/", "");
      return Response.json({ full_name: fullName, private: false });
    });

    const check = await loadProjectRepositoryVisibility(db, "company-1");
    for (let i = 0; i < 257; i += 1) {
      expect(await check({ repoUrl: `https://github.com/acme/repo-${i}`, metadata: null })).toBe(false);
    }
    expect(mocks.ghFetch).toHaveBeenCalledTimes(257);

    // repo-1 is still cached (0 extra fetches); repo-0 was evicted (triggers 1 fetch).
    const checkAgain = await loadProjectRepositoryVisibility(db, "company-1");
    expect(await checkAgain({ repoUrl: "https://github.com/acme/repo-1", metadata: null })).toBe(false);
    expect(mocks.ghFetch).toHaveBeenCalledTimes(257);

    expect(await checkAgain({ repoUrl: "https://github.com/acme/repo-0", metadata: null })).toBe(false);
    expect(mocks.ghFetch).toHaveBeenCalledTimes(258);
  });

  it("bypasses discovery cache in projectRepositoryIsPrivate for security-critical provisioning checks", async () => {
    const db = createEmptyCatalogDb();
    const workspace = { repoUrl: "https://github.com/acme/switched-private", metadata: null };

    mocks.ghFetch.mockResolvedValueOnce(Response.json({ full_name: "acme/switched-private", private: false }));
    const check = await loadProjectRepositoryVisibility(db, "company-1");
    expect(await check(workspace)).toBe(false);
    expect(mocks.ghFetch).toHaveBeenCalledTimes(1);

    // Security-critical resolve path must re-check live visibility rather than trusting a cached public result.
    mocks.ghFetch.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await expect(projectRepositoryIsPrivate(db, "company-1", workspace)).rejects.toThrow("visibility is unavailable");
    expect(mocks.ghFetch).toHaveBeenCalledTimes(2);
  });

  it("tags definitive 404/403 visibility rejections with non-retryable GitHub access codes while leaving 5xx transient", async () => {
    const db = createEmptyCatalogDb();

    // Fresh 404 and cached 404 both carry github_repo_not_accessible.
    mocks.ghFetch.mockResolvedValueOnce(new Response(null, { status: 404 }));
    const check404 = await loadProjectRepositoryVisibility(db, "company-1");
    await expect(check404({ repoUrl: "https://github.com/acme/private-or-missing", metadata: null })).rejects.toMatchObject({
      status: 422,
      details: { code: "github_repo_not_accessible" },
    });
    const check404Cached = await loadProjectRepositoryVisibility(db, "company-1");
    await expect(check404Cached({ repoUrl: "https://github.com/acme/private-or-missing", metadata: null })).rejects.toMatchObject({
      status: 422,
      details: { code: "github_repo_not_accessible" },
    });

    // 401/403 without rate-limit headers carries github_auth_required.
    mocks.ghFetch.mockResolvedValueOnce(new Response(null, { status: 403 }));
    const check403 = await loadProjectRepositoryVisibility(db, "company-1");
    await expect(check403({ repoUrl: "https://github.com/acme/auth-required", metadata: null })).rejects.toMatchObject({
      status: 422,
      details: { code: "github_auth_required" },
    });

    // GitHub 403 rate limits stay uncoded so setup can retry.
    mocks.ghFetch.mockResolvedValueOnce(new Response(null, { status: 403, headers: { "x-ratelimit-remaining": "0" } }));
    const check403RateLimited = await loadProjectRepositoryVisibility(db, "company-1");
    let caught403RateLimited: unknown;
    try {
      await check403RateLimited({ repoUrl: "https://github.com/acme/rate-limited", metadata: null });
    } catch (error) {
      caught403RateLimited = error;
    }
    expect(caught403RateLimited).toMatchObject({ status: 422 });
    expect((caught403RateLimited as { details?: unknown }).details).toBeUndefined();

    // Transient 503 stays uncoded so setup can retry.
    mocks.ghFetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
    const check503 = await loadProjectRepositoryVisibility(db, "company-1");
    let caught503: unknown;
    try {
      await check503({ repoUrl: "https://github.com/acme/transient-503", metadata: null });
    } catch (error) {
      caught503 = error;
    }
    expect(caught503).toMatchObject({ status: 422 });
    expect((caught503 as { details?: unknown }).details).toBeUndefined();
  });

  it("preserves RepositoryCatalogUnavailableError cause on rate limits and 5xx and codes non-401/403/404 4xx rejections", async () => {
    const db = createEmptyCatalogDb();
    const nowMs = Date.parse("2026-12-20T00:00:00.000Z");
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    const resetSeconds = Math.floor((nowMs + 900_000) / 1000);

    // 403 rate limit preserves RepositoryCatalogUnavailableError with retryAt as cause.
    mocks.ghFetch.mockResolvedValueOnce(new Response(null, {
      status: 403,
      headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(resetSeconds) },
    }));
    const checkRateLimited = await loadProjectRepositoryVisibility(db, "company-1");
    const caughtRateLimited = await checkRateLimited({ repoUrl: "https://github.com/acme/rate-limited-2", metadata: null })
      .catch((error: unknown) => error);
    expect(caughtRateLimited).toMatchObject({ status: 422 });
    expect((caughtRateLimited as { details?: unknown }).details).toBeUndefined();
    const catalogRateLimit = findRepositoryCatalogUnavailableError(caughtRateLimited);
    expect(catalogRateLimit).not.toBeNull();
    expect(catalogRateLimit?.retryAt).toBe(resetSeconds * 1000);

    // 429 with retry-after preserves RepositoryCatalogUnavailableError with retryAt.
    mocks.ghFetch.mockResolvedValueOnce(new Response(null, {
      status: 429,
      headers: { "retry-after": "120" },
    }));
    const check429 = await loadProjectRepositoryVisibility(db, "company-1");
    const caught429 = await check429({ repoUrl: "https://github.com/acme/too-many-requests", metadata: null })
      .catch((error: unknown) => error);
    expect(caught429).toMatchObject({ status: 422 });
    expect(findRepositoryCatalogUnavailableError(caught429)?.retryAt).toBe(nowMs + 120_000);

    // 503 and unenumerated 5xx (e.g. 520) preserve RepositoryCatalogUnavailableError as cause.
    for (const status of [503, 520]) {
      mocks.ghFetch.mockResolvedValueOnce(new Response(null, { status }));
      const check5xx = await loadProjectRepositoryVisibility(db, "company-1");
      const caught5xx = await check5xx({ repoUrl: `https://github.com/acme/transient-${status}`, metadata: null })
        .catch((error: unknown) => error);
      expect(caught5xx).toMatchObject({ status: 422 });
      expect(findRepositoryCatalogUnavailableError(caught5xx)).not.toBeNull();
    }

    // Permanent non-401/403/404 4xx (e.g. 410 Gone) carries github_repo_not_accessible instead of uncoded 422.
    mocks.ghFetch.mockResolvedValueOnce(new Response(null, { status: 410 }));
    const check410 = await loadProjectRepositoryVisibility(db, "company-1");
    await expect(check410({ repoUrl: "https://github.com/acme/gone-repo", metadata: null })).rejects.toMatchObject({
      status: 422,
      details: { code: "github_repo_not_accessible" },
    });
  });
});
