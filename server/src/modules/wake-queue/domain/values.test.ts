import { describe, expect, it } from "vitest";
import { DEFERRED_WAKE_CONTEXT_KEY } from "../../../lib/queued-comment-context.js";
import { isPersonRecoveryWakeup } from "./values.js";

describe("isPersonRecoveryWakeup", () => {
  it("admits person-initiated recovery wakes by reason", () => {
    for (const reason of ["retry_failed_run", "issue_recovery_action_restored"]) {
      expect(isPersonRecoveryWakeup({ requestedByActorType: "user", reason })).toBe(true);
    }
  });

  it("admits wakes carrying a person-action marker in payload or embedded context", () => {
    for (const marker of [
      "manualUserWake",
      "taskRetry",
      "recoveryActionId",
      "interactionId",
      "approvalId",
      "resumeIntent",
      "interruptedRunId",
      "taskRetryRequestId",
      "failedRunId",
    ]) {
      expect(
        isPersonRecoveryWakeup({ requestedByActorType: "user", payload: { [marker]: "value" } }),
      ).toBe(true);
      expect(
        isPersonRecoveryWakeup({
          requestedByActorType: "user",
          payload: { [DEFERRED_WAKE_CONTEXT_KEY]: { [marker]: "value" } },
        }),
      ).toBe(true);
    }
  });

  it("refuses wakes that are only user-authored work", () => {
    // An issue comment is the case the waiver was too broad for: authored by
    // a person, but carrying no person-initiated recovery signal.
    expect(
      isPersonRecoveryWakeup({
        requestedByActorType: "user",
        reason: "issue_commented",
        payload: { issueId: "issue-1", commentId: "comment-1", mutation: "comment" },
      }),
    ).toBe(false);
    expect(
      isPersonRecoveryWakeup({
        requestedByActorType: "user",
        reason: "issue_commented",
        payload: {
          issueId: "issue-1",
          mutation: "comment",
          annotationCommentId: "annotation-1",
          annotationReaction: "question",
        },
      }),
    ).toBe(false);
    expect(
      isPersonRecoveryWakeup({ requestedByActorType: "user", reason: "issue_assigned" }),
    ).toBe(false);
    expect(
      isPersonRecoveryWakeup({ requestedByActorType: "user", reason: "external_chat_message" }),
    ).toBe(false);
    expect(isPersonRecoveryWakeup({ requestedByActorType: "user" })).toBe(false);
  });

  it("refuses a Slack board comment even though it carries resume markers", () => {
    // The board path marks every message resumeIntent to reopen the issue, so
    // an ordinary Slack reply is continuation work, not a recovery request.
    const payload = {
      issueId: "issue-1",
      commentId: "comment-1",
      resumeIntent: true,
      followUpRequested: true,
      slackBoardComment: true,
      [DEFERRED_WAKE_CONTEXT_KEY]: { resumeIntent: true, followUpRequested: true, slackBoardComment: true },
    };
    expect(
      isPersonRecoveryWakeup({ requestedByActorType: "user", reason: "issue_commented", payload }),
    ).toBe(false);
  });

  it("never treats a non-person wake as recovery", () => {
    expect(
      isPersonRecoveryWakeup({
        requestedByActorType: "system",
        payload: { interactionId: "interaction-1" },
      }),
    ).toBe(false);
    expect(
      isPersonRecoveryWakeup({
        requestedByActorType: "agent",
        reason: "retry_failed_run",
        payload: { manualUserWake: true },
      }),
    ).toBe(false);
    expect(isPersonRecoveryWakeup({ payload: { manualUserWake: true } })).toBe(false);
  });
});
