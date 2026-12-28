import { describe, expect, it } from "vitest";
import { DEFERRED_WAKE_CONTEXT_KEY } from "./queued-comment-context.js";
import { isErroredAgentRecoveryWakeup, isPersonRecoveryWakeup } from "./wake-reasons.js";

describe("errored-agent recovery wakeups", () => {
  it("refuses resolved approval wakes as person-requested recovery", () => {
    // A person resolving an approval answers the agent's request; it does not
    // repair the failure that errored the agent. Neither an approval nor a
    // cancellation may waive the claim or execution-start gates.
    for (const approvalStatus of ["approved", "cancelled"] as const) {
      for (const payload of [
        { approvalId: "approval-1", approvalStatus },
        { [DEFERRED_WAKE_CONTEXT_KEY]: { approvalId: "approval-1", approvalStatus } },
      ]) {
        expect(isPersonRecoveryWakeup({ requestedByActorType: "user", payload })).toBe(false);
        expect(isErroredAgentRecoveryWakeup({ requestedByActorType: "user", payload })).toBe(false);
      }
    }
  });

  it("refuses a rejected approval wake as person-requested recovery", () => {
    // A rejection is a decision about the agent's request, not a request to
    // retry or repair. It must not waive an errored agent's gate: the agent
    // that receives the wake can be a different agent than the one that
    // requested the approval.
    for (const payload of [
      { approvalId: "approval-1", approvalStatus: "rejected" },
      { [DEFERRED_WAKE_CONTEXT_KEY]: { approvalId: "approval-1", approvalStatus: "rejected" } },
    ]) {
      expect(isPersonRecoveryWakeup({ requestedByActorType: "user", payload })).toBe(false);
      expect(isErroredAgentRecoveryWakeup({ requestedByActorType: "user", payload })).toBe(false);
    }
  });

  it("refuses a rejected approval wake that carries a reason of its own", () => {
    expect(
      isErroredAgentRecoveryWakeup({
        requestedByActorType: "user",
        reason: "approval_rejected",
        payload: { approvalId: "approval-1", approvalStatus: "rejected" },
      }),
    ).toBe(false);
  });
});
