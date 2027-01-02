import { describe, expect, it } from "vitest";
import {
  allowsIssueInteractionWake,
  deriveCommentId,
  extractWakeCommentIds,
  isNonAssigneeWorkspaceBusyRetry,
  wasAdmittedAsNonAssignee,
  isResolvedInteractionContinuationWakeContext,
  WORKSPACE_BUSY_RETRY_REASON,
} from "./wake-context.js";

describe("wake context", () => {
  it.each(["workspace_busy", "ai_connection_busy", "ai_connection_pool_wait", "provider_limit_wait"])(
    "keeps a bounded response classified through a %s resource wait", retryReason => {
      const context = { interactionId: "response", interactionStatus: "answered", mutation: "interaction",
        dependencyBlockedInteraction: true, wakeReason: `${retryReason}_retry`, retryReason };
      expect(isResolvedInteractionContinuationWakeContext(context)).toBe(true);
      expect(isResolvedInteractionContinuationWakeContext({ ...context, dependencyBlockedInteraction: false })).toBe(false);
      expect(isResolvedInteractionContinuationWakeContext({ ...context, mutation: undefined })).toBe(false);
    });
  it("recognizes a retired available connection without accepting ordinary expiry", () => {
    const context = { interactionId: "connection", interactionStatus: "expired", interactionKind: "connection_intent",
      connectionIntentResolution: "existing_connection", mutation: "interaction", wakeReason: "issue_commented" };
    expect(isResolvedInteractionContinuationWakeContext(context)).toBe(true);
    expect(isResolvedInteractionContinuationWakeContext({ ...context, interactionKind: "request_confirmation" })).toBe(false);
    expect(isResolvedInteractionContinuationWakeContext({ ...context, connectionIntentResolution: undefined })).toBe(false);
  });
  it("keeps a resolved interaction continuation through a Runner update wait", () => {
    const context = { interactionId: "interaction-1", interactionStatus: "answered", mutation: "interaction", retryReason: "runner_revision_wait", wakeReason: "runner_revision_retry" };
    expect(isResolvedInteractionContinuationWakeContext(context)).toBe(true);
    expect(isResolvedInteractionContinuationWakeContext({ ...context, mutation: undefined })).toBe(false);
    expect(isResolvedInteractionContinuationWakeContext({ ...context, interactionStatus: "pending" })).toBe(false);
    expect(isResolvedInteractionContinuationWakeContext({ ...context, retryReason: "transient_failure" })).toBe(false);
  });
  it("requires the subscription-specific non-assignee receipt for a subscription wait", () => {
    expect(isNonAssigneeWorkspaceBusyRetry("ai_connection_busy", {
      aiConnectionBusyDeferredWhileAssignee: false,
    })).toBe(true);
    for (const context of [ {}, { aiConnectionBusyDeferredWhileAssignee: true }, { workspaceBusyDeferredWhileAssignee: false } ]) {
      expect(isNonAssigneeWorkspaceBusyRetry("ai_connection_busy", context)).toBe(false);
    }
    expect(isNonAssigneeWorkspaceBusyRetry("transient_failure", { aiConnectionBusyDeferredWhileAssignee: false })).toBe(false);
  });
  it("recognizes only workspace-busy retries deferred outside assignee-ship", () => {
    expect(isNonAssigneeWorkspaceBusyRetry(WORKSPACE_BUSY_RETRY_REASON, {
      workspaceBusyDeferredWhileAssignee: false,
    })).toBe(true);
    expect(isNonAssigneeWorkspaceBusyRetry(WORKSPACE_BUSY_RETRY_REASON, {
      workspaceBusyDeferredWhileAssignee: true,
    })).toBe(false);
    expect(isNonAssigneeWorkspaceBusyRetry("another_reason", {
      workspaceBusyDeferredWhileAssignee: false,
    })).toBe(false);
  });

  it("keeps ordered, unique, non-empty wake comment ids", () => {
    expect(extractWakeCommentIds({
      wakeCommentIds: ["comment-1", "", null, "comment-2", "comment-1"],
    })).toEqual(["comment-1", "comment-2"]);
    expect(extractWakeCommentIds({ wakeCommentIds: "comment-1" })).toEqual([]);
    expect(extractWakeCommentIds(undefined)).toEqual([]);
  });

  it.each([
    [{ wakeCommentIds: ["batch-1", "batch-2"], wakeCommentId: "wake" }, {}, "batch-2"],
    [{ wakeCommentId: "wake", commentId: "context" }, {}, "wake"],
    [{ commentId: "context" }, { commentId: "payload" }, "context"],
    [{}, { commentId: "payload" }, "payload"],
    [{ wakeCommentId: "  " }, { commentId: "  " }, null],
  ])("derives comment ids by canonical precedence", (context, payload, expected) => {
    expect(deriveCommentId(context, payload)).toBe(expected);
  });

  it("allows interaction wakes only for an allowed reason with a comment id", () => {
    const allowed = new Set(["issue_commented"]);
    expect(allowsIssueInteractionWake({
      wakeReason: "issue_commented",
      wakeCommentId: "comment-1",
    }, allowed)).toBe(true);
    expect(allowsIssueInteractionWake({
      wakeReason: "timer",
      wakeCommentId: "comment-1",
    }, allowed)).toBe(false);
    expect(allowsIssueInteractionWake({ wakeReason: "issue_commented" }, allowed)).toBe(false);
  });

  it.each(["accepted", "answered", "cancelled", "rejected"])(
    "recognizes %s issue-comment interaction continuations",
    (interactionStatus) => {
      expect(isResolvedInteractionContinuationWakeContext({
        interactionId: "interaction-1",
        interactionStatus,
        mutation: "interaction",
        wakeReason: "issue_commented",
      })).toBe(true);
    },
  );

  it.each(["accepted", "rejected"])(
    "recognizes %s confirmation continuations without a mutation marker",
    (interactionStatus) => {
      for (const interactionKind of ["request_confirmation", "request_checkbox_confirmation"]) {
        expect(isResolvedInteractionContinuationWakeContext({
          interactionId: "interaction-1",
          interactionKind,
          interactionStatus,
          wakeReason: "issue_commented",
        })).toBe(true);
        expect(isResolvedInteractionContinuationWakeContext({
          interactionId: "interaction-1",
          interactionKind,
          interactionStatus,
          dependencyBlockedInteraction: true,
          retryReason: "workspace_busy",
          wakeReason: "workspace_busy_retry",
        })).toBe(true);
      }
      // Other interaction kinds still need the mutation marker.
      expect(isResolvedInteractionContinuationWakeContext({
        interactionId: "interaction-1",
        interactionKind: "ask_user_questions",
        interactionStatus,
        wakeReason: "issue_commented",
      })).toBe(false);
    },
  );

  it.each(["accepted", "answered", "cancelled", "rejected"])(
    "recognizes %s infrastructure continuations and rejects incomplete contexts",
    (interactionStatus) => {
      const base = { interactionId: "interaction-1", interactionStatus };
      expect(isResolvedInteractionContinuationWakeContext({
        ...base,
        wakeReason: "interaction_continuation_infra_retry",
      })).toBe(true);
      expect(isResolvedInteractionContinuationWakeContext({
        ...base,
        retryReason: "interaction_continuation_infra_retry",
      })).toBe(true);
      expect(isResolvedInteractionContinuationWakeContext({ ...base, interactionStatus: "pending" })).toBe(false);
      expect(isResolvedInteractionContinuationWakeContext({ interactionStatus })).toBe(false);
      expect(isResolvedInteractionContinuationWakeContext(null)).toBe(false);
    },
  );
});

 it("keeps a mentioned agent's authority through a preparation wait only when dispatch recorded it", () => {
   for (const reason of ["runtime_capacity_wait", "runtime_update_wait", "runner_revision_wait", "storage_unavailable_wait"]) {
     expect(isNonAssigneeWorkspaceBusyRetry(reason, { preparationWaitDeferredWhileAssignee: false })).toBe(true);
     expect(isNonAssigneeWorkspaceBusyRetry(reason, { preparationWaitDeferredWhileAssignee: true })).toBe(false);
     expect(isNonAssigneeWorkspaceBusyRetry(reason, {})).toBe(false);
   }
   expect(wasAdmittedAsNonAssignee({ runnerProfileJson: { aiConnectionNonAssigneeCommentWake: true } })).toBe(true);
   expect(wasAdmittedAsNonAssignee({ scheduledRetryReason: "runtime_capacity_wait",
     contextSnapshot: { preparationWaitDeferredWhileAssignee: false } })).toBe(true);
   expect(wasAdmittedAsNonAssignee({ runnerProfileJson: null, scheduledRetryReason: null, contextSnapshot: {} })).toBe(false);
 });
 it("preserves non-assignee pool wait authority", () => {
   expect(isNonAssigneeWorkspaceBusyRetry("ai_connection_pool_wait", { aiConnectionBusyDeferredWhileAssignee: false })).toBe(true);
   expect(isNonAssigneeWorkspaceBusyRetry("ai_connection_pool_wait", { aiConnectionBusyDeferredWhileAssignee: true })).toBe(false);
 });
