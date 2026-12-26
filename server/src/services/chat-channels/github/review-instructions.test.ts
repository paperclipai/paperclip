import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { defaultGitHubReviewPolicy } from "@paperclipai/shared";
import { renderPaperclipWakePrompt } from "@paperclipai/adapter-utils/server-utils";
import { githubManualMessagePrompt } from "../../chat-github-review-policy.js";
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
  const guestTrust = { preset: "low_trust_review", disposition: "quarantined", sourceIssueId: "task" };
  it.each([
    { kind: "linked user", authorType: "user", authorId: "owner", sourceTrust: null },
    { kind: "sponsored guest", authorType: "system", authorId: null, sourceTrust: guestTrust },
  ])("keeps every $kind request without replaying identical guidance", async ({ authorType, authorId, sourceTrust }) => {
    const large = { ...policy, instructions: "Review checklist. ".repeat(1300) + "POLICY_END" };
    const messages = Array.from({ length: 36 }, (_, index) => ({
      id: String(index), authorType, authorId, deleted: false, sourceTrust,
      body: githubManualMessagePrompt({
        event: index % 2 ? "comment" : "mention", policy: large, repository: "example/repo",
        thread: "github:example/repo:1", sender: { id: "1", login: "author" },
        message: `Request #${index} ends here.\n\nGitHub message context:\n\n{}`,
      }),
    }));
    const last = messages.at(-1)!;
    const admitted = delivery(last.id, 1, "comment", large);
    const wake = {
      issue: { id: "task", title: "Review" }, externalChatProvider: "github",
      githubReviewConfigurations: await load([admitted], [last.id]),
      comments: [last], commentIds: [last.id], latestCommentId: last.id,
      executionContinuation: {
        version: 1, issueId: "task", messages, originCommentIds: [last.id],
        resumeDelta: { baseRunId: "previous", messages: [last] },
      },
    };
    const saved = JSON.stringify(wake);
    const full = renderPaperclipWakePrompt(wake);
    for (const { id } of messages) expect(full.split(`Request #${id} ends here.`)).toHaveLength(2);
    expect(full.length).toBeLessThan(100_000);
    const batch = renderPaperclipWakePrompt({
      ...wake, comments: messages, commentIds: messages.map(m => m.id),
    });
    expect(batch.length).toBeLessThan(100_000);
    for (const { id } of messages) expect(batch.split(`Request #${id} ends here.`)).toHaveLength(2);
    const resumed = renderPaperclipWakePrompt(wake, { resumedSession: true });
    expect(resumed).toContain("Request #35 ends here.");
    expect(resumed).not.toContain("Request #34 ends here.");
    expect(resumed).toContain("POLICY_END");
    expect(JSON.stringify(wake)).toBe(saved);
  });

  it("only shares guest guidance within the same sender and quarantined issue", async () => {
    const guest = (id: string, senderId: string) => ({
      id, authorType: "system", authorId: null, deleted: false, sourceTrust: guestTrust,
      body: githubManualMessagePrompt({
        event: "comment", policy, repository: "example/repo", thread: "thread",
        sender: { id: senderId, login: null }, message: `Request ${id}`,
      }),
    });
    const messages = [
      guest("first", "1"), guest("second", "2"),
      ...["a", "b"].flatMap(id => [
        { ...guest("system-" + id, "1"), sourceTrust: null },
        { ...guest("other-" + id, "1"), sourceTrust: { ...guestTrust, sourceIssueId: "other" } },
        guest("missing-" + id, ""),
        { ...guest("malformed-" + id, "1"), body: guest(id, "1").body.replace('"sender":', '"sender":!') },
      ]),
      guest("third", "1"), guest("last", "2"),
    ];
    const rendered = renderPaperclipWakePrompt({
      githubReviewConfigurations: await load([delivery("last", 1)], ["last"]),
      executionContinuation: { version: 1, issueId: "task", messages },
    });
    expect(rendered.match(/Identical GitHub guidance in message [^\]]+/g)).toEqual([
      "Identical GitHub guidance in message third", "Identical GitHub guidance in message last",
    ]);
  });

  it("keeps distinct policy, trust and author boundaries and leaves unbound histories alone", async () => {
    const body = githubManualMessagePrompt({
      event: "comment", policy, repository: "example/repo", thread: "thread",
      sender: { id: "1", login: "author" }, message: "Please check the update.",
    });
    const entry = { authorType: "user", authorId: "owner", body, deleted: false, sourceTrust: null };
    const messages = [
      { ...entry, id: "first" },
      { ...entry, id: "changed", body: body.replace("REVIEW_POLICY", "OLDER_POLICY") },
      { ...entry, id: "other", authorId: "other" },
      { ...entry, id: "trust", sourceTrust: { kind: "external" } },
      { ...entry, id: "run", createdByRunId: "run" },
      { ...entry, id: "last" },
    ];
    const wake = { executionContinuation: { version: 1, issueId: "task", messages } };
    const unbound = renderPaperclipWakePrompt(wake);
    expect(unbound.match(/REVIEW_POLICY/g)).toHaveLength(5);
    const bound = renderPaperclipWakePrompt({
      ...wake, githubReviewConfigurations: await load([delivery("last", 1)], ["last"]),
    });
    expect(bound.match(/REVIEW_POLICY/g)).toHaveLength(5);
    expect(bound.match(/OLDER_POLICY/g)).toHaveLength(1);
    expect(bound.match(/Please check the update\./g)).toHaveLength(6);
  });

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
