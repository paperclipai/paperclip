import { beforeAll, expect, it } from "vitest";
import { githubChatReviewService } from "../../services/chat-github-reviews.js";
import { type TestDb, describeEmbeddedPostgres } from "./providers.js";
import { createChatChannelHarness } from "./harness.js";
import { createGitHubHarness } from "./github-harness.js";
import { createGitHubReviewHarness } from "./github-review-harness.js";

describeEmbeddedPostgres("chat channels: github empty pull request reviews", () => {
  const h = createChatChannelHarness();
  let db!: TestDb;
  beforeAll(() => { db = h.db; });
  const { publicationRetryFixture } = createGitHubReviewHarness(h, createGitHubHarness(h));

  async function submitEmptyAssessment(input: { changedFiles: number[]; files: Array<Record<string, unknown>> }) {
    const f = await publicationRetryFixture();
    const checks: Array<Record<string, unknown>> = [];
    let pullReads = 0;
    f.setSupplementalProviderFetch(async (request, init) => {
      const url = String(request);
      if (url.endsWith("/pulls/418")) {
        const changedFiles = input.changedFiles[Math.min(pullReads, input.changedFiles.length - 1)];
        pullReads += 1;
        return Response.json({
          number: 418,
          state: "open",
          draft: false,
          changed_files: changedFiles,
          head: { sha: f.head },
          base: { sha: "a".repeat(40), ref: "master" },
          user: { id: 42, login: "octocat", type: "User" },
          labels: [],
        });
      }
      if (url.includes("/files?")) return Response.json(input.files);
      if (url.includes("/pulls/418/comments?")) return Response.json([]);
      if (url.includes("/check-runs?")) return Response.json({ check_runs: checks });
      if (url.includes("/check-runs") && init?.method) {
        const body = JSON.parse(String(init.body));
        const check = checks[0] ?? {
          id: 419,
          external_id: body.external_id,
          app: { id: Number(f.endpoint.botExternalId) },
          html_url: "https://github.com/checks/419",
        };
        if (!checks.length) checks.push(check);
        return Response.json(check);
      }
      return undefined;
    });
    const submit = () => githubChatReviewService(db, f.providerFetch).execute(f.session, "submit_review", {
      ...f.assessment,
      complete: true,
      coverage: { reviewedPaths: [], omittedPaths: [], limitations: [] },
      findings: [],
    });
    return { submit, checks, pullReads: () => pullReads };
  }

  it("refuses a complete empty assessment when the file listing is not empty", async () => {
    const { submit, checks } = await submitEmptyAssessment({
      changedFiles: [0],
      files: [{ filename: "src/math.ts", status: "modified", patch: "@@ -1 +1 @@\n-old\n+new" }],
    });

    await expect(submit()).rejects.toMatchObject({
      status: 400,
      message: "Invalid review assessment: coverage: A complete assessment must identify reviewed files.",
      details: { reasonCode: "github_review_assessment_invalid" },
    });
    expect(checks).toHaveLength(0);
  });

  it("does not publish when the pull request gains files before publication", async () => {
    const { submit, checks, pullReads } = await submitEmptyAssessment({ changedFiles: [0, 1], files: [] });

    expect(await submit()).toMatchObject({
      status: "failed",
      receipt: { code: "publication_failed", retryable: false },
    });
    expect(pullReads()).toBe(2);
    expect(checks).toHaveLength(0);
  });

  it("publishes a complete assessment when the pull request stays empty", async () => {
    const { submit, checks } = await submitEmptyAssessment({ changedFiles: [0], files: [] });

    expect(await submit()).toMatchObject({ status: "processed", score: 3 });
    expect(checks).toHaveLength(1);
  });
});
