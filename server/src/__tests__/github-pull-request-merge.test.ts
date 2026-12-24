import type { Db } from "@paperclipai/db";
import { describe, expect, it, vi } from "vitest";
import { createPullRequestMergeDetailsResolver } from "../services/github-pull-request-merge.js";

const db = null as unknown as Db;

describe("createPullRequestMergeDetailsResolver", () => {
  it("maps a queued pull request to open merge and work-product state", async () => {
    const fetcher = vi.fn(async (url: string) => {
      if (url === "https://api.github.com/graphql") {
        return Response.json({
          data: {
            repository: {
              pullRequest: {
                mergeQueueEntry: { state: "QUEUED" },
              },
            },
          },
        });
      }
      return Response.json({
        title: "Queued PR",
        state: "open",
        draft: false,
        merged: false,
        head: { ref: "feat/queue", sha: "abc123" },
        base: { ref: "master" },
        additions: 10,
        deletions: 2,
        changed_files: 3,
      });
    });

    const resolveDetails = createPullRequestMergeDetailsResolver(db, {
      fetch: fetcher,
      credentialProvider: () => ({ token: "gho_user", source: "company_secret", secretName: null }),
    });

    const details = await resolveDetails("company-a", {
      host: "github.com",
      owner: "acme",
      repo: "web",
      number: 42,
    });

    expect(details).toEqual({
      state: "open",
      workProductState: "open",
      headRef: "feat/queue",
      headSha: "abc123",
      draft: false,
      baseRef: "master",
      additions: 10,
      deletions: 2,
      changedFiles: 3,
    });
  });

  it("serves terminal and fresh PRs from external_objects without calling GitHub, and handles 304 Not Modified on stale rows", async () => {
    let cachedRow: Record<string, unknown> | null = {
      id: "ext-1",
      companyId: "company-a",
      providerKey: "github",
      objectType: "pull_request",
      externalId: "acme/web#pull/42",
      statusKey: "merged",
      isTerminal: true,
      liveness: "fresh",
      etag: 'W/"etag-42"',
      lastResolvedAt: new Date("2026-12-24T00:00:00Z"),
      nextRefreshAt: null,
      data: {
        merged: true,
        draft: false,
        headRef: "feat/done",
        headSha: "sha42",
        baseRef: "master",
        additions: 5,
        deletions: 1,
        changedFiles: 2,
      },
    };
    const updateSet = vi.fn(() => ({ where: vi.fn(async () => undefined) }));
    const mockDb = {
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({
            limit: vi.fn(async () => (cachedRow ? [cachedRow] : [])),
          })),
        })),
      })),
      insert: vi.fn(() => ({
        values: vi.fn(() => ({
          onConflictDoUpdate: vi.fn(async () => undefined),
        })),
      })),
      update: vi.fn(() => ({ set: updateSet })),
    } as unknown as Db;

    const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (headers["if-none-match"] === 'W/"etag-open"') {
        return new Response(null, { status: 304, headers: { etag: 'W/"etag-open"' } });
      }
      return Response.json({
        title: "Live PR",
        state: "open",
        draft: false,
        merged: false,
        head: { ref: "feat/live", sha: "shalive" },
        base: { ref: "master" },
      });
    });

    const resolveDetails = createPullRequestMergeDetailsResolver(mockDb, { fetch: fetcher });

    // Terminal merged PR in external_objects -> 0 GitHub fetches.
    const merged = await resolveDetails("company-a", { host: "github.com", owner: "acme", repo: "web", number: 42 });
    expect(merged).toMatchObject({ state: "merged", workProductState: "merged", headRef: "feat/done", headSha: "sha42" });
    expect(fetcher).not.toHaveBeenCalled();

    // Stale open PR with etag -> sends If-None-Match, gets 304, touches external_objects, returns cached details.
    cachedRow = {
      ...cachedRow,
      statusKey: "open",
      isTerminal: false,
      etag: 'W/"etag-open"',
      nextRefreshAt: new Date(Date.now() - 60_000),
      data: { merged: false, draft: false, headRef: "feat/open", headSha: "shaopen", baseRef: "master" },
    };
    const notModified = await resolveDetails("company-a", { host: "github.com", owner: "acme", repo: "web", number: 42 });
    expect(notModified).toMatchObject({ state: "open", workProductState: "open", headRef: "feat/open", headSha: "shaopen" });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(updateSet).toHaveBeenCalledTimes(1);

    // terminal_only mode bypasses cached open PRs so newly-merged PRs are verified live.
    fetcher.mockResolvedValueOnce(Response.json({
      title: "Now Merged",
      state: "closed",
      draft: false,
      merged: true,
      head: { ref: "feat/open", sha: "shaopen" },
      base: { ref: "master" },
    }));
    const terminalOnly = createPullRequestMergeDetailsResolver(mockDb, {
      fetch: fetcher,
      credentialProvider: () => ({ token: "gho_run", source: "managed_connection", secretName: null }),
      cacheMode: "terminal_only",
    });
    const verified = await terminalOnly("company-a", { host: "github.com", owner: "acme", repo: "web", number: 42 });
    expect(verified).toMatchObject({ state: "merged", workProductState: "merged" });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});
