import { describe, expect, it } from "vitest";
import { isDispositionRecoveryRetryGuardRequired } from "./disposition-repair.js";

describe("isDispositionRecoveryRetryGuardRequired", () => {
  it.each(["deliberate_wait_without_target", "missing_disposition"] as const)(
    "returns true when retrying %s to todo",
    (recoveryActionKind) => {
      expect(
        isDispositionRecoveryRetryGuardRequired({
          outcome: "restored",
          sourceIssueStatus: "todo",
          recoveryActionKind,
        }),
      ).toBe(true);
    },
  );

  it.each([
    { hasWorkspaceBaseRef: true, hasWorkspaceRetry: false },
    { hasWorkspaceBaseRef: false, hasWorkspaceRetry: true },
  ])(
    "returns true when workspace retry flags are set for a todo restore",
    ({ hasWorkspaceBaseRef, hasWorkspaceRetry }) => {
      expect(
        isDispositionRecoveryRetryGuardRequired({
          outcome: "restored",
          sourceIssueStatus: "todo",
          recoveryActionKind: "workspace_validation",
          hasWorkspaceBaseRef,
          hasWorkspaceRetry,
        }),
      ).toBe(true);
    },
  );

  it.each([
    { outcome: "restored", sourceIssueStatus: "done" },
    { outcome: "restored", sourceIssueStatus: "in_review" },
    { outcome: "restored", sourceIssueStatus: "blocked" },
    { outcome: "restored", sourceIssueStatus: null },
    { outcome: "false_positive", sourceIssueStatus: "todo" },
    { outcome: "cancelled", sourceIssueStatus: "todo" },
    { outcome: "blocked", sourceIssueStatus: "todo" },
  ])(
    "returns false for non-retry resolution ($outcome -> $sourceIssueStatus)",
    ({ outcome, sourceIssueStatus }) => {
      expect(
        isDispositionRecoveryRetryGuardRequired({
          outcome,
          sourceIssueStatus,
          recoveryActionKind: "missing_disposition",
          hasWorkspaceBaseRef: true,
          hasWorkspaceRetry: true,
        }),
      ).toBe(false);
    },
  );

  it.each(["issue_graph_liveness", "active_run_watchdog", "workspace_validation"] as const)(
    "returns false for %s without workspace flags",
    (recoveryActionKind) => {
      expect(
        isDispositionRecoveryRetryGuardRequired({
          outcome: "restored",
          sourceIssueStatus: "todo",
          recoveryActionKind,
        }),
      ).toBe(false);
    },
  );
});
