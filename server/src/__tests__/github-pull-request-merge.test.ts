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
});
