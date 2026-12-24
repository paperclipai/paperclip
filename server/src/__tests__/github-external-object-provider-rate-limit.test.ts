import type { Db } from "@paperclipai/db";
import { describe, expect, it, vi } from "vitest";
import { createGitHubExternalObjectProvider } from "../services/github-external-object-provider.js";

const db = {} as unknown as Db;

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
      const provider = createGitHubExternalObjectProvider(db, { fetch, credentialProvider: () => null });
      const prResolver = provider.resolvers.find((r) => r.objectType === "pull_request")!;

      const first = await prResolver.resolve({ companyId: "co-1", object: makePrObject("paperclipai", "paperclip", 27028) });
      expect(first).toMatchObject({ ok: false, liveness: "rate_limited", errorCode: "github_rate_limited", retryAfterSeconds: 120 });
      expect(fetch).toHaveBeenCalledTimes(1);

      // Second PR under the same anonymous credential must short-circuit without calling fetch.
      const second = await prResolver.resolve({ companyId: "co-1", object: makePrObject("paperclipai", "paperclip", 27029) });
      expect(second).toMatchObject({ ok: false, liveness: "rate_limited", errorCode: "github_rate_limited" });
      expect(fetch).toHaveBeenCalledTimes(1);

      // Once the backoff window expires, requests resume and detect merged state.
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
      const provider = createGitHubExternalObjectProvider(db, {
        fetch,
        credentialProvider: () => currentCred,
      });
      const prResolver = provider.resolvers.find((r) => r.objectType === "pull_request")!;

      const anonFirst = await prResolver.resolve({ companyId: "co-1", object: makePrObject("paperclipai", "paperclip", 27028) });
      expect(anonFirst).toMatchObject({ ok: false, liveness: "rate_limited", errorCode: "github_rate_limited", retryAfterSeconds: 180 });
      expect(fetch).toHaveBeenCalledTimes(1);

      // Anonymous second call short-circuits without hitting GitHub.
      const anonSecond = await prResolver.resolve({ companyId: "co-1", object: makePrObject("paperclipai", "paperclip", 27029) });
      expect(anonSecond).toMatchObject({ ok: false, liveness: "rate_limited", errorCode: "github_rate_limited" });
      expect(fetch).toHaveBeenCalledTimes(1);

      // Authenticated viewer credential is NOT blocked by anonymous backoff.
      currentCred = { token: "gho_viewer_token", source: "managed_connection", secretName: null };
      const authed = await prResolver.resolve({ companyId: "co-1", object: makePrObject("paperclipai", "paperclip", 27028) });
      expect(authed).toMatchObject({ ok: true, snapshot: expect.objectContaining({ statusKey: "merged", isTerminal: true }) });
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("short-circuits subsequent PR fetches in a cached hidden private repo and backs off auth_required for 1 hour", async () => {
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
      const provider = createGitHubExternalObjectProvider(db, {
        fetch,
        credentialProvider: () => (token ? { token, source: "company_secret", secretName: "GITHUB_TOKEN" } : null),
      });
      const prResolver = provider.resolvers.find((r) => r.objectType === "pull_request")!;

      // First PR in hidden private repo: 1 PR 404 + 1 repo probe 404 = 2 fetches.
      const first = await prResolver.resolve({ companyId: "co-1", object: makePrObject("paperclipai", "paperclip-cloud", 1072) });
      expect(first).toMatchObject({
        ok: false,
        liveness: "auth_required",
        errorCode: "github_repo_not_accessible",
        retryAfterSeconds: 3600,
      });
      expect(fetch).toHaveBeenCalledTimes(2);

      // Second PR in the SAME hidden private repo under the same credential: 0 fetches!
      const second = await prResolver.resolve({ companyId: "co-1", object: makePrObject("paperclipai", "paperclip-cloud", 1082) });
      expect(second).toMatchObject({
        ok: false,
        liveness: "auth_required",
        errorCode: "github_repo_not_accessible",
        retryAfterSeconds: 3600,
      });
      expect(fetch).toHaveBeenCalledTimes(2);

      // Once a company token is configured, credentialFingerprint changes and the PR resolves immediately.
      token = "ghp_company_token";
      const third = await prResolver.resolve({ companyId: "co-1", object: makePrObject("paperclipai", "paperclip-cloud", 1082) });
      expect(third).toMatchObject({ ok: true, snapshot: expect.objectContaining({ statusKey: "merged", isTerminal: true }) });
      expect(fetch).toHaveBeenCalledTimes(3);
    } finally {
      nowSpy.mockRestore();
    }
  });
});
