import type { Db } from "@paperclipai/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { recognizeLinkPreview } from "@paperclipai/shared";
import { createGitHubLinkPreviewProvider, resolveLinkPreviewGitHubCredential } from "../services/github-link-preview.js";
import { resolveGitHubApiCredential, resolveManagedGitHubCredential } from "../services/git-credentials.js";

vi.mock("../services/git-credentials.js", async original => ({
  ...await original<typeof import("../services/git-credentials.js")>(),
  resolveManagedGitHubCredential: vi.fn(), resolveGitHubApiCredential: vi.fn(),
}));
vi.mock("../services/secrets.js", () => ({ secretService: () => ({}) }));
const db = null as unknown as Db;
const scope = { companyId: "company-a", userId: "alice" };
const target = recognizeLinkPreview("https://github.com/acme/web/pull/42")!;
beforeEach(() => vi.resetAllMocks());

describe("GitHub link preview boundary", () => {
  it("uses only the current viewer's managed identity with no standing delegation", async () => {
    vi.mocked(resolveManagedGitHubCredential).mockResolvedValue({ configured: true, credential: { token: "token", source: "managed_connection", secretName: null } });
    expect(await resolveLinkPreviewGitHubCredential(db, scope)).toEqual({ token: "token", source: "managed_connection", secretName: null });
    expect(resolveManagedGitHubCredential).toHaveBeenCalledWith(db, {}, scope.companyId, { responsibleUserId: "alice", allowStandingDelegation: false });
    expect(resolveGitHubApiCredential).not.toHaveBeenCalled();
  });
  it("does not bypass a configured connection that cannot supply credentials", async () => {
    vi.mocked(resolveManagedGitHubCredential).mockResolvedValue({ configured: true });
    await expect(resolveLinkPreviewGitHubCredential(db, scope)).rejects.toThrow();
    expect(resolveGitHubApiCredential).not.toHaveBeenCalled();
  });
  it("uses the existing company/public fallback only without a managed connection", async () => {
    vi.mocked(resolveManagedGitHubCredential).mockResolvedValue({ configured: false });
    vi.mocked(resolveGitHubApiCredential).mockResolvedValue(null);
    expect(await resolveLinkPreviewGitHubCredential(db, scope)).toBeNull();
    expect(resolveGitHubApiCredential).toHaveBeenCalledWith(db, scope.companyId);
  });
  it.each([
    [{ state: "open" }, "open"], [{ state: "open", mergeable: false }, "conflicts"],
    [{ state: "open", mergeable: null }, "open"], [{ state: "open", draft: true }, "draft"],
    [{ state: "open", draft: true, mergeable: false }, "draft"],
    [{ state: "closed", merged: true }, "merged"], [{ state: "closed" }, "closed"],
  ])("normalizes state %j as %s without fetching checks or reviews", async (fields, expected) => {
    const fetcher = vi.fn(async () => Response.json({ title: "A change", updated_at: "2026-11-10T12:00:00Z", user: { login: "alice" }, ...fields }));
    const provider = createGitHubLinkPreviewProvider(db, { fetch: fetcher, credentialProvider: () => null });
    const result = await provider.resolve(target, scope, new AbortController().signal);
    expect(result.preview).toMatchObject({ title: "A change", state: expected, author: "alice", target });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith("https://api.github.com/repos/acme/web/pulls/42", expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });
  it.each([401, 403, 429, 500])("returns a quiet absence for GitHub HTTP %s", async status => {
    const provider = createGitHubLinkPreviewProvider(db, { fetch: async () => new Response(null, { status }), credentialProvider: () => null });
    expect((await provider.resolve(target, scope, new AbortController().signal)).preview).toBeNull();
  });
  it("retains the instance-token public-repository boundary", async () => {
    const fetcher = vi.fn(async () => Response.json({ private: true }));
    const provider = createGitHubLinkPreviewProvider(db, { fetch: fetcher, credentialProvider: () => ({ token: "instance", source: "server_env", secretName: null }) });
    expect((await provider.resolve(target, scope, new AbortController().signal)).preview).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith("https://api.github.com/repos/acme/web", expect.any(Object));
  });
  it("reports queued when an authenticated open pull request is in the merge queue", async () => {
    const fetcher = vi.fn(async (url: string) => {
      if (url === "https://api.github.com/graphql") {
        return Response.json({ data: { repository: { pullRequest: { mergeQueueEntry: { state: "QUEUED" } } } } });
      }
      return Response.json({ title: "Queued change", state: "open", draft: false, mergeable: true, updated_at: "2026-11-10T12:00:00Z", user: { login: "alice" } });
    });
    const provider = createGitHubLinkPreviewProvider(db, {
      fetch: fetcher,
      credentialProvider: () => ({ token: "gho_user", source: "managed_connection", secretName: null }),
    });
    const result = await provider.resolve(target, scope, new AbortController().signal);
    expect(result.preview).toMatchObject({ title: "Queued change", state: "queued", author: "alice", target });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenNthCalledWith(2, "https://api.github.com/graphql", expect.objectContaining({ method: "POST" }));
  });
  it("stays open when GraphQL reports no merge queue entry or fails", async () => {
    for (const graphqlResponse of [
      () => Response.json({ data: { repository: { pullRequest: { mergeQueueEntry: null } } } }),
      () => new Response(null, { status: 500 }),
    ]) {
      const fetcher = vi.fn(async (url: string) => {
        if (url === "https://api.github.com/graphql") return graphqlResponse();
        return Response.json({ title: "Open change", state: "open", draft: false, updated_at: "2026-11-10T12:00:00Z", user: { login: "alice" } });
      });
      const provider = createGitHubLinkPreviewProvider(db, {
        fetch: fetcher,
        credentialProvider: () => ({ token: "gho_user", source: "managed_connection", secretName: null }),
      });
      const result = await provider.resolve(target, scope, new AbortController().signal);
      expect(result.preview).toMatchObject({ title: "Open change", state: "open", author: "alice", target });
    }
  });
  it.each([
    { state: "open", draft: true },
    { state: "closed", merged: true },
    { state: "closed", merged: false },
  ])("skips the merge-queue GraphQL lookup for non-queueable state %j", async (fields) => {
    const fetcher = vi.fn(async () => Response.json({ title: "A change", updated_at: "2026-11-10T12:00:00Z", user: { login: "alice" }, ...fields }));
    const provider = createGitHubLinkPreviewProvider(db, {
      fetch: fetcher,
      credentialProvider: () => ({ token: "gho_user", source: "managed_connection", secretName: null }),
    });
    await provider.resolve(target, scope, new AbortController().signal);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("falls back to open when the optional merge-queue GraphQL lookup exceeds its own timeout", async () => {
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "https://api.github.com/graphql") {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")), { once: true });
        });
      }
      return Response.json({ title: "Slow queue check", state: "open", draft: false, updated_at: "2026-11-10T12:00:00Z", user: { login: "alice" } });
    });
    const provider = createGitHubLinkPreviewProvider(db, {
      fetch: fetcher,
      mergeQueueTimeoutMs: 25,
      credentialProvider: () => ({ token: "gho_user", source: "managed_connection", secretName: null }),
    });
    const result = await provider.resolve(target, scope, new AbortController().signal);
    expect(result.preview).toMatchObject({ title: "Slow queue check", state: "open", author: "alice", target });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it("caches merge-queue GraphQL lookups per credential within the short TTL", async () => {
    let token = "gho_user_a";
    const fetcher = vi.fn(async (url: string) => {
      if (url === "https://api.github.com/graphql") {
        return Response.json({ data: { repository: { pullRequest: { mergeQueueEntry: { state: "QUEUED" } } } } });
      }
      return Response.json({ title: "Queued change", state: "open", draft: false, updated_at: "2026-11-10T12:00:00Z", user: { login: "alice" } });
    });
    const provider = createGitHubLinkPreviewProvider(db, {
      fetch: fetcher,
      mergeQueueCacheTtlMs: 30_000,
      credentialProvider: () => ({ token, source: "managed_connection", secretName: null }),
    });
    const first = await provider.resolve(target, scope, new AbortController().signal);
    const second = await provider.resolve(target, scope, new AbortController().signal);
    expect(first.preview?.state).toBe("queued");
    expect(second.preview?.state).toBe("queued");
    expect(fetcher.mock.calls.filter(([url]) => url === "https://api.github.com/graphql")).toHaveLength(1);

    token = "gho_user_b";
    await provider.resolve(target, scope, new AbortController().signal);
    expect(fetcher.mock.calls.filter(([url]) => url === "https://api.github.com/graphql")).toHaveLength(2);
  });
  it("assigns 24-hour TTL to merged PRs, 2-hour TTL to closed PRs, and 5-minute TTLs to active PR states", async () => {
    for (const [fields, expectedState, expectedMaxAgeMs] of [
      [{ state: "closed", merged: true }, "merged", 24 * 60 * 60_000],
      [{ state: "closed", merged: false }, "closed", 2 * 60 * 60_000],
      [{ state: "open", draft: false }, "open", 5 * 60_000],
      [{ state: "open", draft: true }, "draft", 5 * 60_000],
      [{ state: "open", mergeable: false }, "conflicts", 5 * 60_000],
    ] as const) {
      const provider = createGitHubLinkPreviewProvider(db, {
        fetch: async () => Response.json({ title: "PR", updated_at: "2026-11-10T12:00:00Z", user: { login: "alice" }, ...fields }),
        credentialProvider: () => null,
      });
      const result = await provider.resolve(target, scope, new AbortController().signal);
      expect(result.preview?.state).toBe(expectedState);
      expect(result.maxAgeMs).toBe(expectedMaxAgeMs);
    }
  });
  it("reuses repository visibility probeCache within the 5-minute window and rotates expired resolver state", async () => {
    const baseNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);
    try {
      const fetcher = vi.fn(async (url: string) => {
        if (url === "https://api.github.com/repos/acme/web") {
          return Response.json({ private: false });
        }
        return new Response(null, { status: 404 });
      });
      const provider = createGitHubLinkPreviewProvider(db, {
        fetch: fetcher,
        credentialProvider: () => ({ token: "gho_user", source: "managed_connection", secretName: null }),
      });
      const secondTarget = recognizeLinkPreview("https://github.com/acme/web/pull/43")!;
      await provider.resolve(target, scope, new AbortController().signal);
      await provider.resolve(secondTarget, scope, new AbortController().signal);
      expect(fetcher.mock.calls.filter(([url]) => url === "https://api.github.com/repos/acme/web")).toHaveLength(1);

      // Advance past the 5-minute probeCache window so the hoisted resolver rotates and releases old entries.
      nowSpy.mockReturnValue(baseNow + 5 * 60_000 + 1);
      await provider.resolve(target, scope, new AbortController().signal);
      expect(fetcher.mock.calls.filter(([url]) => url === "https://api.github.com/repos/acme/web")).toHaveLength(2);
    } finally {
      nowSpy.mockRestore();
    }
  });
  it("coalesces concurrent credential lookups, revokes managed grants immediately, and caches only non-DB fallback absence", async () => {
    const realDb = {} as unknown as Db;
    const secondTarget = recognizeLinkPreview("https://github.com/acme/web/pull/43")!;
    vi.mocked(resolveManagedGitHubCredential)
      .mockResolvedValueOnce({ configured: true }) // first fails -> quiet null preview
      .mockResolvedValueOnce({
        configured: true,
        credential: { token: "alice-token", source: "managed_connection", secretName: null },
      })
      .mockResolvedValueOnce({ configured: true }) // Alice's grant revoked on next settled request!
      .mockResolvedValue({ configured: false });
    vi.mocked(resolveGitHubApiCredential).mockResolvedValue(null);

    const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (!headers.authorization) {
        return new Response(null, { status: 404 });
      }
      return Response.json({ title: "Private PR", state: "closed", merged: true, updated_at: "2026-11-10T12:00:00Z", user: { login: "alice" } });
    });
    const provider = createGitHubLinkPreviewProvider(realDb, { fetch: fetcher });

    // First call rejects inside credential resolution -> quiet null preview.
    expect((await provider.resolve(target, scope, new AbortController().signal)).preview).toBeNull();
    expect(resolveManagedGitHubCredential).toHaveBeenCalledTimes(1);

    // Concurrent calls for Alice coalesce into a single in-flight managed credential lookup.
    const [resA, resB] = await Promise.all([
      provider.resolve(target, scope, new AbortController().signal),
      provider.resolve(secondTarget, scope, new AbortController().signal),
    ]);
    expect(resA.preview?.state).toBe("merged");
    expect(resB.preview?.state).toBe("merged");
    expect(resolveManagedGitHubCredential).toHaveBeenCalledTimes(2);

    // Immediately after grant revocation, the next request rechecks access and fails closed instead of reusing alice-token.
    const afterRevocation = await provider.resolve(secondTarget, scope, new AbortController().signal);
    expect(afterRevocation.preview).toBeNull();
    expect(resolveManagedGitHubCredential).toHaveBeenCalledTimes(3);

    // When no managed connection is configured and no company secret exists, fallback absence is cached for 30s
    // while still checking Bob's managed identity on every settled request.
    await provider.resolve(target, { companyId: "company-a", userId: "bob" }, new AbortController().signal);
    await provider.resolve(secondTarget, { companyId: "company-a", userId: "bob" }, new AbortController().signal);
    expect(resolveManagedGitHubCredential).toHaveBeenCalledTimes(5);
    expect(resolveGitHubApiCredential).toHaveBeenCalledTimes(1);
  });

  it("reuses fresh or terminal external_objects for company/public viewers without calling GitHub", async () => {
    vi.mocked(resolveManagedGitHubCredential).mockResolvedValue({ configured: false });
    vi.mocked(resolveGitHubApiCredential).mockResolvedValue(null);
    const cachedDb = {
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({
            limit: vi.fn(async () => [{
              statusKey: "merged",
              isTerminal: true,
              liveness: "fresh",
              nextRefreshAt: null,
              remoteVersion: "2026-12-24T01:00:00Z",
              data: {
                title: "Cached Merged PR",
                state: "closed",
                merged: true,
                authorLogin: "mayer",
              },
            }]),
          })),
        })),
      })),
    } as unknown as Db;
    const fetcher = vi.fn(async () => Response.json({ title: "Should not fetch" }));
    const provider = createGitHubLinkPreviewProvider(cachedDb, { fetch: fetcher });

    const result = await provider.resolve(target, scope, new AbortController().signal);
    expect(result.preview).toMatchObject({
      title: "Cached Merged PR",
      state: "merged",
      author: "mayer",
      updatedAt: "2026-12-24T01:00:00Z",
    });
    expect(result.maxAgeMs).toBe(24 * 60 * 60_000);
    expect(fetcher).not.toHaveBeenCalled();
  });
});
