import { describe, expect, it } from "vitest";
import { enrichPromotedWakeContext } from "./context.js";

describe("enrichPromotedWakeContext", () => {
  it("clears stale derived comment projections when the canonical id list is empty, but keeps an independent interaction continuation", () => {
    const contextSnapshot: Record<string, unknown> = {
      // Normalization already dropped the canonical wake comment ids upstream
      // of this function; no wakeCommentIds field remains on the snapshot.
      paperclipWake: { commentId: "comment-2" },
      paperclipWakeComment: { id: "comment-2", body: "stale body" },
      paperclipTaskMarkdown: "stale markdown",
      paperclipTaskMarkdownCompact: "stale compact markdown",
      // Independent interaction continuation the promoted run must keep.
      interactionId: "interaction-1",
      interactionKind: "request_confirmation",
      interactionStatus: "accepted",
    };

    const result = enrichPromotedWakeContext({
      contextSnapshot,
      reason: "issue_execution_promoted",
      source: "automation",
      triggerDetail: null,
      payload: { mutation: "interaction" },
    });

    expect(result.contextSnapshot.wakeCommentIds).toBeUndefined();
    expect(result.contextSnapshot.commentId).toBeUndefined();
    expect(result.contextSnapshot.wakeCommentId).toBeUndefined();
    expect(result.contextSnapshot.paperclipWake).toBeUndefined();
    expect(result.contextSnapshot.paperclipWakeComment).toBeUndefined();
    expect(result.contextSnapshot.paperclipTaskMarkdown).toBeUndefined();
    expect(result.contextSnapshot.paperclipTaskMarkdownCompact).toBeUndefined();
    // The independent interaction continuation survives the clear.
    expect(result.contextSnapshot.interactionId).toBe("interaction-1");
    expect(result.contextSnapshot.interactionStatus).toBe("accepted");
  });

  it("carries the interaction mutation into promoted wake context and drops it for non-interaction wakes", () => {
    const interaction = enrichPromotedWakeContext({
      contextSnapshot: {
        interactionId: "interaction-1",
        interactionKind: "request_confirmation",
        interactionStatus: "rejected",
      },
      reason: "issue_commented",
      source: "automation",
      triggerDetail: null,
      payload: { mutation: "interaction" },
    });
    expect(interaction.contextSnapshot).toMatchObject({
      mutation: "interaction",
      interactionId: "interaction-1",
      interactionStatus: "rejected",
    });

    const cleared = enrichPromotedWakeContext({
      contextSnapshot: {
        mutation: "interaction",
        interactionId: "interaction-1",
        interactionKind: "request_confirmation",
        interactionStatus: "rejected",
      },
      reason: "issue_commented",
      source: "automation",
      triggerDetail: null,
      payload: {},
    });
    expect(cleared.contextSnapshot).not.toHaveProperty("mutation");
    expect(cleared.contextSnapshot).not.toHaveProperty("interactionId");
  });

  it("sets the canonical id and latest-id fields when the recomputed list has entries, and still clears the stale projections", () => {
    const contextSnapshot: Record<string, unknown> = {
      wakeCommentIds: ["comment-1"],
      paperclipWake: { commentId: "comment-1" },
      paperclipWakeComment: { id: "comment-1", body: "will be rebuilt" },
      paperclipTaskMarkdown: "will be rebuilt",
      paperclipTaskMarkdownCompact: "will be rebuilt",
    };

    const result = enrichPromotedWakeContext({
      contextSnapshot,
      reason: "issue_execution_promoted",
      source: "automation",
      triggerDetail: null,
      payload: {},
    });

    expect(result.contextSnapshot.wakeCommentIds).toEqual(["comment-1"]);
    expect(result.contextSnapshot.commentId).toBe("comment-1");
    expect(result.contextSnapshot.wakeCommentId).toBe("comment-1");
    // The derived projections are cleared so the run rebuilds them from the
    // canonical ids instead of carrying forward a queue-time snapshot.
    expect(result.contextSnapshot.paperclipWake).toBeUndefined();
    expect(result.contextSnapshot.paperclipWakeComment).toBeUndefined();
    expect(result.contextSnapshot.paperclipTaskMarkdown).toBeUndefined();
    expect(result.contextSnapshot.paperclipTaskMarkdownCompact).toBeUndefined();
  });

  it("adds a new id from the payload to the canonical list and clears the stale projections", () => {
    const contextSnapshot: Record<string, unknown> = {
      wakeCommentIds: ["comment-1"],
      paperclipWakeComment: { id: "comment-1", body: "stale body" },
    };

    const result = enrichPromotedWakeContext({
      contextSnapshot,
      reason: "issue_execution_promoted",
      source: "automation",
      triggerDetail: null,
      payload: { commentId: "comment-2" },
    });

    expect(result.contextSnapshot.wakeCommentIds).toEqual(["comment-1", "comment-2"]);
    expect(result.contextSnapshot.commentId).toBe("comment-2");
    expect(result.contextSnapshot.wakeCommentId).toBe("comment-2");
    expect(result.contextSnapshot.paperclipWakeComment).toBeUndefined();
  });

  it("keeps the raw issue, execution-stage, and accepted-plan fields a dispatch rebuild needs, alongside the cleared text projections", () => {
    const contextSnapshot: Record<string, unknown> = {
      wakeCommentIds: ["comment-1"],
      paperclipWake: { commentId: "comment-1" },
      paperclipTaskMarkdown: "stale markdown",
      paperclipTaskMarkdownCompact: "stale compact markdown",
      // Raw context a dispatch-time rebuild reads directly off the promoted
      // run; none of it is derived from the comment ids above, so none of it
      // should be cleared alongside the stale text projections.
      issueId: "issue-1",
      executionStage: { stage: "review" },
      planReviewInteraction: { acceptedTargetRevision: { revisionId: "revision-1" } },
      acceptedPlanWakeRouting: { targetAgentId: "agent-1" },
      workspaceRefreshReason: "accepted_plan_confirmation",
    };

    const result = enrichPromotedWakeContext({
      contextSnapshot,
      reason: "issue_execution_promoted",
      source: "automation",
      triggerDetail: null,
      payload: {},
    });

    // The rendered text is cleared; dispatch rebuilds it from the raw fields.
    expect(result.contextSnapshot.paperclipWake).toBeUndefined();
    expect(result.contextSnapshot.paperclipTaskMarkdown).toBeUndefined();
    expect(result.contextSnapshot.paperclipTaskMarkdownCompact).toBeUndefined();
    // The raw fields the rebuild needs are untouched.
    expect(result.contextSnapshot.issueId).toBe("issue-1");
    expect(result.contextSnapshot.executionStage).toEqual({ stage: "review" });
    expect(result.contextSnapshot.planReviewInteraction).toEqual({
      acceptedTargetRevision: { revisionId: "revision-1" },
    });
    expect(result.contextSnapshot.acceptedPlanWakeRouting).toEqual({ targetAgentId: "agent-1" });
    expect(result.contextSnapshot.workspaceRefreshReason).toBe("accepted_plan_confirmation");
  });

  it("restores the issue scope of a payload-only receipt without overwriting a queued context", () => {
    const payloadOnly = enrichPromotedWakeContext({
      contextSnapshot: {},
      reason: "task_retry",
      source: "on_demand",
      triggerDetail: "manual",
      payload: { issueId: "issue-1", taskRetry: { schema: "paperclip.task-retry.v1" } },
    });
    expect(payloadOnly.contextSnapshot).toMatchObject({
      issueId: "issue-1", taskId: "issue-1", taskKey: "issue-1", wakeReason: "task_retry",
    });

    const queued = enrichPromotedWakeContext({
      contextSnapshot: { issueId: "issue-1", taskId: "task-1", taskKey: "TASK-1" },
      reason: "issue_commented",
      source: "automation",
      triggerDetail: null,
      payload: { issueId: "issue-2" },
    });
    expect(queued.contextSnapshot).toMatchObject({ issueId: "issue-1", taskId: "task-1", taskKey: "TASK-1" });
  });
});

describe("context compaction wakes", () => {
  it("never merge with ordinary wakes, in either order", async () => {
    const { wakeMustNotJoinActiveRun } = await import("./context.js");
    const compaction = { issueId: "issue-1", contextCompactionRequestId: "req-1" };
    const comment = { issueId: "issue-1", wakeCommentId: "comment-1" };
    expect(wakeMustNotJoinActiveRun(compaction, comment, false)).toBe(true);
    expect(wakeMustNotJoinActiveRun(comment, compaction, false)).toBe(true);
    expect(wakeMustNotJoinActiveRun(comment, { issueId: "issue-1", wakeCommentId: "comment-2" }, false)).toBe(false);
  });

  it("never lets a wake for one issue join an active run scoped to a different issue", async () => {
    const { wakeMustNotJoinActiveRun } = await import("./context.js");
    const runOnIssueA = { issueId: "issue-a", taskId: "issue-a", wakeCommentId: "comment-a" };
    const wakeForIssueB = { issueId: "issue-b", taskId: "issue-b", wakeReason: "issue_assigned" };
    expect(wakeMustNotJoinActiveRun(runOnIssueA, wakeForIssueB, false)).toBe(true);
    expect(
      wakeMustNotJoinActiveRun(
        { wakeCommentId: "comment-a" },
        wakeForIssueB,
        false,
        { activeRunIssueId: "issue-a", wakeIssueId: "issue-b" },
      ),
    ).toBe(true);
    expect(
      wakeMustNotJoinActiveRun(
        runOnIssueA,
        { issueId: "issue-a", wakeReason: "issue_assigned" },
        false,
        { activeRunIssueId: "issue-a", wakeIssueId: "issue-a" },
      ),
    ).toBe(false);
  });
});
