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

  it("refuses a resolved approval wake as person-requested recovery", () => {
    for (const payload of [
      { approvalId: "approval-1", approvalStatus: "approved" },
      { [DEFERRED_WAKE_CONTEXT_KEY]: { approvalId: "approval-1", approvalStatus: "approved" } },
    ]) {
      expect(isPersonRecoveryWakeup({ requestedByActorType: "user", payload })).toBe(false);
    }
  });

  it("refuses a rejected approval as person-requested recovery", () => {
    for (const payload of [
      { approvalId: "approval-1", approvalStatus: "rejected" },
      { [DEFERRED_WAKE_CONTEXT_KEY]: { approvalId: "approval-1", approvalStatus: "rejected" } },
    ]) {
      expect(isPersonRecoveryWakeup({ requestedByActorType: "user", payload })).toBe(false);
    }
  });

  it("admits an accepted provider-auth connection repair as person-requested recovery", () => {
    const payload = {
      interactionId: "interaction-1",
      interactionKind: "connection_intent",
      interactionStatus: "accepted",
      repairsProviderAuthentication: true,
    };
    expect(isPersonRecoveryWakeup({ requestedByActorType: "user", payload })).toBe(true);
    expect(
      isPersonRecoveryWakeup({
        requestedByActorType: "user",
        payload: { [DEFERRED_WAKE_CONTEXT_KEY]: payload },
      }),
    ).toBe(true);
  });

  it("admits stored wakes whose deferred context carries the fresh-session repair marker", () => {
    expect(
      isPersonRecoveryWakeup({
        requestedByActorType: "user",
        payload: {
          interactionId: "interaction-1",
          interactionKind: "connection_intent",
          interactionStatus: "accepted",
          [DEFERRED_WAKE_CONTEXT_KEY]: { forceFreshSession: true },
        },
      }),
    ).toBe(true);
  });

  it("refuses an accepted connection intent that does not repair provider authentication", () => {
    for (const payload of [
      {
        interactionId: "interaction-1",
        interactionKind: "connection_intent",
        interactionStatus: "accepted",
      },
      {
        interactionId: "interaction-1",
        interactionKind: "connection_intent",
        interactionStatus: "accepted",
        [DEFERRED_WAKE_CONTEXT_KEY]: { refreshTools: true },
      },
    ]) {
      expect(
        isPersonRecoveryWakeup({ requestedByActorType: "user", reason: "issue_commented", payload }),
      ).toBe(false);
    }
  });

  it("refuses interaction receipts that are not an accepted connection repair", () => {
    for (const payload of [
      { interactionId: "interaction-1" },
      { interactionId: "interaction-1", interactionKind: "request_confirmation", interactionStatus: "accepted" },
      { interactionId: "interaction-1", interactionKind: "connection_intent", interactionStatus: "rejected" },
    ]) {
      expect(
        isPersonRecoveryWakeup({ requestedByActorType: "user", reason: "issue_commented", payload }),
      ).toBe(false);
    }
  });

  it("refuses wakes that are only user-authored work", () => {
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
