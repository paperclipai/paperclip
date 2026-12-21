import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { defaultGitHubReviewPolicy } from "@paperclipai/shared";
import { resolveGitHubReviewInstructions } from "./review-instructions.js";

const policy = { ...defaultGitHubReviewPolicy(), instructions: "REVIEW_POLICY" };
const delivery = (commentId: string, revision: number, event: "opened" | "synchronize" | "comment" | "mention" = "opened", reviewPolicy = policy) => ({
  endpointId: "endpoint", conversationId: "repository-pr-conversation", commentId,
  event: event === "comment" || event === "mention" ? { githubManual: { revision, policy: reviewPolicy, event } }
    : { githubAutomatic: { revision, policy: reviewPolicy, context: { repositoryId: "repository", event } } },
});

// SQL authorization is exercised by the signed-webhook/database suite. These
// cases exercise policy projection after that bounded read, without PostgreSQL.
function boundRows(rows: ReturnType<typeof delivery>[]): Db {
  const query = { from: vi.fn(), innerJoin: vi.fn(), where: vi.fn(), orderBy: vi.fn(), limit: vi.fn(async () => rows) };
  for (const method of [query.from, query.innerJoin, query.where, query.orderBy]) method.mockReturnValue(query);
  return { select: () => query } as unknown as Db;
}
const load = (rows: ReturnType<typeof delivery>[], commentIds: string[]) => resolveGitHubReviewInstructions({
  db: boundRows(rows), companyId: "company", agentId: "agent", issueId: "task", commentIds,
});

describe("admitted GitHub review configuration projection", () => {
  it.each(["opened", "synchronize", "comment"] as const)("includes the standard channel rule in admitted %s instructions", async (event) => {
    for (const reviewPolicy of [defaultGitHubReviewPolicy(), policy]) {
      const [configuration] = await load([delivery("request", 5, event, reviewPolicy)], ["request"]);
      expect(configuration.instructions).toContain("only on the originating pull request");
      expect(configuration.instructions).toContain("regardless of score");
      if (reviewPolicy === policy) expect(configuration.instructions).toContain(policy.instructions);
    }
  });

  it("keeps the admitted instructions compatible with plain GitHub issue mentions", async () => {
    const issueMention = { ...delivery("issue-mention", 5, "mention"), conversationId: "repository-issue-conversation" };
    const [configuration] = await load([issueMention], ["issue-mention"]);
    expect(configuration.instructions).toContain("For pull request reviews, publish");
    expect(configuration.instructions).toContain("For conversations on a GitHub issue, post replies and follow-up on the originating issue.");
  });

  it("uses the last accepted request's policy when a batch spans revisions", async () => {
    const older = delivery("older", 5);
    const newer = delivery("newer", 6);
    const latest = await load([newer], ["newer"]);
    expect(await load([newer, older], ["older", "newer"])).toEqual(latest);
    expect(await load([newer, older], ["newer", "older"])).toEqual(await load([older], ["older"]));
  });

  it("keeps the same configuration identity across automatic, discussion, and automatic turns", async () => {
    const automatic = await load([delivery("automatic", 5)], ["automatic"]);
    const discussion = await load([delivery("discussion", 5, "comment")], ["discussion"]);
    const nextAutomatic = await load([delivery("next", 5)], ["next"]);
    expect(automatic).toHaveLength(1);
    expect(discussion).toEqual(automatic);
    expect(nextAutomatic).toEqual(discussion);
    expect(await load([delivery("changed", 6, "comment")], ["changed"])).not.toEqual(automatic);
  });
});
