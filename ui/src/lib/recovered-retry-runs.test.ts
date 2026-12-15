import { describe, expect, it } from "vitest";
import { indexRecoveredRetryRuns } from "./recovered-retry-runs";

type MockRun = {
  id: string;
  status: string;
  agentId?: string;
  issueId?: string | null;
  retryOfRunId?: string | null;
  createdAt: string;
  resultJson?: Record<string, unknown> | null;
};

describe("indexRecoveredRetryRuns", () => {
  it("folds a single-hop failed run under its succeeding retry", () => {
    const runs: MockRun[] = [
      { id: "run-2", status: "succeeded", agentId: "a1", retryOfRunId: "run-1", createdAt: "2026-12-15T10:02:00Z" },
      { id: "run-1", status: "failed", agentId: "a1", createdAt: "2026-12-15T10:00:00Z" },
    ];
    const index = indexRecoveredRetryRuns(runs, (r) => r.id);
    expect(index.recoveredByRunId.get("run-1")).toBe("run-2");
    expect(index.recoveredByRunId.has("run-2")).toBe(false);
    expect(index.healedAttemptsByWinnerId.get("run-2")?.map((r) => r.id)).toEqual(["run-1"]);
  });

  it("folds multi-hop failed and timed-out attempts in chronological order under the winning run", () => {
    const runs: MockRun[] = [
      { id: "run-3", status: "succeeded", agentId: "a1", retryOfRunId: "run-2", createdAt: "2026-12-15T10:04:00Z" },
      { id: "run-2", status: "timed_out", agentId: "a1", retryOfRunId: "run-1", createdAt: "2026-12-15T10:02:00Z" },
      { id: "run-1", status: "failed", agentId: "a1", createdAt: "2026-12-15T10:00:00Z" },
    ];
    const index = indexRecoveredRetryRuns(runs, (r) => r.id);
    expect(index.recoveredByRunId.get("run-1")).toBe("run-3");
    expect(index.recoveredByRunId.get("run-2")).toBe("run-3");
    expect(index.healedAttemptsByWinnerId.get("run-3")?.map((r) => r.id)).toEqual(["run-1", "run-2"]);
  });

  it("keeps unhealed failure chains visible and marks active scheduled retries", () => {
    const exhausted: MockRun[] = [
      { id: "run-2", status: "failed", agentId: "a1", retryOfRunId: "run-1", createdAt: "2026-12-15T10:02:00Z" },
      { id: "run-1", status: "failed", agentId: "a1", createdAt: "2026-12-15T10:00:00Z" },
    ];
    const exhaustedIndex = indexRecoveredRetryRuns(exhausted, (r) => r.id);
    expect(exhaustedIndex.recoveredByRunId.size).toBe(0);
    expect(exhaustedIndex.healedAttemptsByWinnerId.size).toBe(0);
    expect(exhaustedIndex.activeRetryByRunId.size).toBe(0);

    const retrying: MockRun[] = [
      { id: "run-2", status: "scheduled_retry", agentId: "a1", retryOfRunId: "run-1", createdAt: "2026-12-15T10:01:00Z" },
      { id: "run-1", status: "failed", agentId: "a1", createdAt: "2026-12-15T10:00:00Z" },
    ];
    const retryingIndex = indexRecoveredRetryRuns(retrying, (r) => r.id);
    expect(retryingIndex.recoveredByRunId.size).toBe(0);
    expect(retryingIndex.activeRetryByRunId.get("run-1")).toBe("run-2");
  });

  it("folds fresh-continuation superseded failures when a newer same-agent run on the task succeeds", () => {
    const runs: MockRun[] = [
      { id: "run-2", status: "succeeded", agentId: "a1", issueId: "iss-1", createdAt: "2026-12-15T10:05:00Z" },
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

  it("guards against cyclic retryOfRunId graphs and indexes 500 runs in O(N)", () => {
    const cyclic: MockRun[] = [
      { id: "run-a", status: "failed", retryOfRunId: "run-b", createdAt: "2026-12-15T10:00:00Z" },
      { id: "run-b", status: "failed", retryOfRunId: "run-a", createdAt: "2026-12-15T10:01:00Z" },
    ];
    expect(indexRecoveredRetryRuns(cyclic, (r) => r.id).recoveredByRunId.size).toBe(0);

    const large: MockRun[] = [];
    for (let i = 0; i < 500; i += 2) {
      const failedId = `run-${i}`;
      const winnerId = `run-${i + 1}`;
      large.push(
        { id: failedId, status: "failed", agentId: "a1", createdAt: new Date(1_700_000_000_000 + i * 1000).toISOString() },
        { id: winnerId, status: "succeeded", agentId: "a1", retryOfRunId: failedId, createdAt: new Date(1_700_000_000_000 + (i + 1) * 1000).toISOString() },
      );
    }
    const start = performance.now();
    const index = indexRecoveredRetryRuns(large, (r) => r.id);
    const elapsedMs = performance.now() - start;
    expect(index.recoveredByRunId.size).toBe(250);
    expect(elapsedMs).toBeLessThan(50);
  });
});
