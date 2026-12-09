import { describe, expect, it } from "vitest";
import {
  dispositionRepairDurablePathReason,
  type DispositionRepairIssue,
  type DurableWaitingFacts,
} from "./disposition-repair.js";

const baseIssue: DispositionRepairIssue = {
  id: "issue-1",
  companyId: "company-1",
  status: "in_progress",
  assigneeAgentId: "agent-1",
  assigneeUserId: null,
  executionPolicy: null,
  executionState: null,
  monitorNextCheckAt: null,
};

const baseFacts: DurableWaitingFacts = {
  hasBlocker: false,
  hasPendingInteraction: false,
  hasPendingApproval: false,
  hasEnabledScheduleRoutine: false,
};

describe("dispositionRepairDurablePathReason — routine_schedule path", () => {
  it("returns routine_schedule when issue has a bound enabled schedule routine", () => {
    expect(
      dispositionRepairDurablePathReason(baseIssue, { ...baseFacts, hasEnabledScheduleRoutine: true }),
    ).toBe("routine_schedule");
  });

  it("returns null when bound routine has no enabled schedule trigger (disabled)", () => {
    expect(
      dispositionRepairDurablePathReason(baseIssue, { ...baseFacts, hasEnabledScheduleRoutine: false }),
    ).toBeNull();
  });

  it("returns null when issue has no bound routine at all", () => {
    expect(dispositionRepairDurablePathReason(baseIssue, baseFacts)).toBeNull();
  });

  it("routine_schedule does not override higher-priority durable paths", () => {
    const facts: DurableWaitingFacts = { ...baseFacts, hasEnabledScheduleRoutine: true };
    expect(dispositionRepairDurablePathReason({ ...baseIssue, assigneeUserId: "user-1" }, facts)).toBe("user_owner");
    expect(dispositionRepairDurablePathReason(baseIssue, { ...facts, hasBlocker: true })).toBe("blocker");
    expect(
      dispositionRepairDurablePathReason(
        { ...baseIssue, monitorNextCheckAt: new Date(Date.now() + 60_000) },
        facts,
      ),
    ).toBe("monitor");
    expect(dispositionRepairDurablePathReason(baseIssue, { ...facts, hasPendingInteraction: true })).toBe("interaction");
    expect(dispositionRepairDurablePathReason(baseIssue, { ...facts, hasPendingApproval: true })).toBe("approval");
  });
});
