import { describe, expect, it } from "vitest";
import { indexRecoveredRetryRuns } from "./recovered-retry-runs";

type MockRun = {
  id: string;
  status: string;
  agentId?: string;
  issueId?: string | null;
  retryOfRunId?: string | null;
  invocationSource?: string | null;
  triggerDetail?: string | null;
  scheduledRetryReason?: string | null;
  scheduledRetryAttempt?: number | null;
  createdAt: string;
  resultJson?: Record<string, unknown> | null;
  contextSnapshot?: Record<string, unknown> | null;
};

describe("indexRecoveredRetryRuns", () => {
  it("folds a single-hop failed run under its succeeding automatic retry", () => {
    const runs: MockRun[] = [
      {
        id: "run-2",
        status: "succeeded",
        agentId: "a1",
        retryOfRunId: "run-1",
        invocationSource: "automation",
        scheduledRetryReason: "transient_failure",
        scheduledRetryAttempt: 1,
        createdAt: "2026-12-15T10:02:00Z",
      },
      { id: "run-1", status: "failed", agentId: "a1", createdAt: "2026-12-15T10:00:00Z" },
    ];
    const index = indexRecoveredRetryRuns(runs, (r) => r.id);
    expect(index.recoveredByRunId.get("run-1")).toBe("run-2");
    expect(index.recoveredByRunId.has("run-2")).toBe(false);
    expect(index.healedAttemptsByWinnerId.get("run-2")?.map((r) => r.id)).toEqual(["run-1"]);
  });

  it("does not fold failures recovered by a manual person-initiated retry", () => {
    const manualRuns: MockRun[] = [
      {
        id: "run-manual",
        status: "succeeded",
        agentId: "a1",
        retryOfRunId: "run-failed",
        invocationSource: "on_demand",
        triggerDetail: "manual",
        contextSnapshot: { triggeredBy: "board" },
        createdAt: "2026-12-15T10:05:00Z",
      },
      { id: "run-failed", status: "failed", agentId: "a1", createdAt: "2026-12-15T10:00:00Z" },
    ];
    const index = indexRecoveredRetryRuns(manualRuns, (r) => r.id);
    expect(index.recoveredByRunId.size).toBe(0);
    expect(index.healedAttemptsByWinnerId.size).toBe(0);
  });

  it("folds multi-hop failed and timed-out attempts in chronological order under the winning run", () => {
    const runs: MockRun[] = [
      {
        id: "run-3",
        status: "succeeded",
        agentId: "a1",
        retryOfRunId: "run-2",
        scheduledRetryReason: "transient_failure",
        scheduledRetryAttempt: 2,
        createdAt: "2026-12-15T10:04:00Z",
      },
      {
        id: "run-2",
        status: "timed_out",
        agentId: "a1",
        retryOfRunId: "run-1",
        scheduledRetryReason: "transient_failure",
        scheduledRetryAttempt: 1,
        createdAt: "2026-12-15T10:02:00Z",
      },
      { id: "run-1", status: "failed", agentId: "a1", createdAt: "2026-12-15T10:00:00Z" },
    ];
    const index = indexRecoveredRetryRuns(runs, (r) => r.id);
    expect(index.recoveredByRunId.get("run-1")).toBe("run-3");
    expect(index.recoveredByRunId.get("run-2")).toBe("run-3");
    expect(index.healedAttemptsByWinnerId.get("run-3")?.map((r) => r.id)).toEqual(["run-1", "run-2"]);
  });

  it("keeps unhealed failure chains visible and marks active scheduled retries", () => {
    const exhausted: MockRun[] = [
      {
        id: "run-2",
        status: "failed",
        agentId: "a1",
        retryOfRunId: "run-1",
        scheduledRetryReason: "transient_failure",
        createdAt: "2026-12-15T10:02:00Z",
      },
      { id: "run-1", status: "failed", agentId: "a1", createdAt: "2026-12-15T10:00:00Z" },
    ];
    const exhaustedIndex = indexRecoveredRetryRuns(exhausted, (r) => r.id);
    expect(exhaustedIndex.recoveredByRunId.size).toBe(0);
    expect(exhaustedIndex.healedAttemptsByWinnerId.size).toBe(0);
    expect(exhaustedIndex.activeRetryByRunId.size).toBe(0);

    const retrying: MockRun[] = [
      {
        id: "run-2",
        status: "scheduled_retry",
        agentId: "a1",
        retryOfRunId: "run-1",
        scheduledRetryReason: "transient_failure",
        createdAt: "2026-12-15T10:01:00Z",
      },
      { id: "run-1", status: "failed", agentId: "a1", createdAt: "2026-12-15T10:00:00Z" },
    ];
    const retryingIndex = indexRecoveredRetryRuns(retrying, (r) => r.id);
    expect(retryingIndex.recoveredByRunId.size).toBe(0);
    expect(retryingIndex.activeRetryByRunId.get("run-1")).toBe("run-2");
  });

  it("folds fresh-continuation superseded failures when a newer automatic same-agent run on the task succeeds", () => {
    const runs: MockRun[] = [
      {
        id: "run-2",
        status: "succeeded",
        agentId: "a1",
        issueId: "iss-1",
        invocationSource: "automation",
        createdAt: "2026-12-15T10:05:00Z",
      },
      {
        id: "run-1",
        status: "failed",
        agentId: "a1",
        issueId: "iss-1",
        createdAt: "2026-12-15T10:00:00Z",
        resultJson: { freshContinuationSupersededAt: "2026-12-15T10:04:55Z" },
      },
    ];
    const index = indexRecoveredRetryRuns(runs, (r) => r.id, { sameScope: true });
    expect(index.recoveredByRunId.get("run-1")).toBe("run-2");
    expect(index.healedAttemptsByWinnerId.get("run-2")?.map((r) => r.id)).toEqual(["run-1"]);
  });

  it("guards against cyclic retryOfRunId graphs and bounds 500-run work deterministically with all grouping modes active", () => {
    const cyclic: MockRun[] = [
      {
        id: "run-a",
        status: "failed",
        retryOfRunId: "run-b",
        scheduledRetryReason: "transient_failure",
        createdAt: "2026-12-15T10:00:00Z",
      },
      {
        id: "run-b",
        status: "failed",
        retryOfRunId: "run-a",
        scheduledRetryReason: "transient_failure",
        createdAt: "2026-12-15T10:01:00Z",
      },
    ];
    expect(indexRecoveredRetryRuns(cyclic, (r) => r.id).recoveredByRunId.size).toBe(0);

    const totalRuns = 500;
    const large: MockRun[] = [];
    for (let i = 0; i < totalRuns; i += 2) {
      const failedId = `run-${i}`;
      const winnerId = `run-${i + 1}`;
      const useSupersededPath = i % 4 === 0;
      const issueId = `issue-${i % 10}`;
      const agentId = `agent-${i % 5}`;
      large.push(
        {
          id: failedId,
          status: "failed",
          agentId,
          issueId,
          createdAt: new Date(1_700_000_000_000 + i * 1000).toISOString(),
          ...(useSupersededPath
            ? { resultJson: { freshContinuationSupersededAt: new Date(1_700_000_000_000 + i * 1000 + 500).toISOString() } }
            : {}),
        },
        {
          id: winnerId,
          status: "succeeded",
          agentId,
          issueId,
          invocationSource: "automation",
          ...(useSupersededPath
            ? {}
            : { retryOfRunId: failedId, scheduledRetryReason: "transient_failure", scheduledRetryAttempt: 1 }),
          createdAt: new Date(1_700_000_000_000 + (i + 1) * 1000).toISOString(),
        },
      );
    }

    let keyReads = 0;
    let visits = 0;
    const maxKeyReads = totalRuns;
    const maxVisits = totalRuns * 7;
    const index = indexRecoveredRetryRuns(
      large,
      (r) => {
        keyReads += 1;
        if (keyReads > maxKeyReads) {
          throw new Error(`Exceeded one-per-item key normalization budget: ${keyReads} > ${maxKeyReads}`);
        }
        return r.id;
      },
      {
        onVisit: () => {
          visits += 1;
          if (visits > maxVisits) {
            throw new Error(`Exceeded linear visit budget: ${visits} > ${maxVisits}`);
          }
        },
      },
    );

    expect(keyReads).toBe(totalRuns);
    expect(index.recoveredByRunId.size).toBe(250);
  });
});
