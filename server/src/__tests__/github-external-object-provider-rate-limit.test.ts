import type { Db } from "@paperclipai/db";
import { recognizeLinkPreview } from "@paperclipai/shared";
import { describe, expect, it, vi } from "vitest";
import { createGitHubExternalObjectProvider } from "../services/github-external-object-provider.js";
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
      expect(mergeDetails).toEqual({ state: "unknown", headRef: null, headSha: null });
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      nowSpy.mockRestore();
    }
  });
});
