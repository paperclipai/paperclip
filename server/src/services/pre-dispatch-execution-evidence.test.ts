import { describe, expect, it } from "vitest";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import type { Db, heartbeatRuns } from "@paperclipai/db";
import { EXECUTION_RECONCILIATION_CAUSES } from "@paperclipai/shared";
import {
  isUnclaimedControlPlaneCancellationCandidate,
  unclaimedControlPlaneCancellationPredicate,
} from "./pre-dispatch-execution-evidence.js";
import {
  isPreDispatchReviewWaitVerified,
  neverStartedDispatchCancellationPredicate,
} from "./pre-dispatch-review-wait.js";
import "./execution-blocker.js";
import { neverStartedDispatchCancellationExclusionSql } from "./execution-blocker-candidates.js";
import { LEGACY_WORKSPACE_RECOVERY_SCHEMA } from "./workspace-restore-recovery-state.js";

type RunRow = typeof heartbeatRuns.$inferSelect;

const dialect = new PgDialect();

const expectedCancellation = {
  source: "control_plane",
  expected: true,
  initiator: { type: "system" },
  reason: "Cancelled because a comment superseded the scheduled retry",
  recordedAt: "2026-12-25T00:00:00.000Z",
};

function makeRun(overrides: Partial<RunRow> = {}): RunRow {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    companyId: "00000000-0000-4000-8000-000000000002",
    agentId: "00000000-0000-4000-8000-000000000003",
    runtimeMode: "legacy",
    status: "cancelled",
    errorCode: "scheduled_retry_superseded",
    finishedAt: new Date("2026-12-25T00:00:01.000Z"),
    startedAt: null,
    runtimeModeResolvedAt: null,
    processPid: null,
    processGroupId: null,
    processStartedAt: null,
    nativeIssueId: null,
    nativeSessionId: null,
    sessionIdAfter: null,
    controllerBootId: null,
    controllerLeaseExpiresAt: null,
    executionStage: null,
    resultJson: { cancellation: expectedCancellation },
    ...overrides,
  } as RunRow;
}

function makeMockDb(rows: Array<{ id: string }>) {
  let calls = 0;
  let capturedWhere: SQL | undefined;
  const db = {
    select: () => ({
      from: () => ({
        where: (where: SQL) => {
          calls += 1;
          capturedWhere = where;
          return {
            limit: async () => rows,
          };
        },
      }),
    }),
  } as unknown as Db;
  return {
    db,
    getCalls: () => calls,
    getWhere: () => capturedWhere,
  };
}

describe("isUnclaimedControlPlaneCancellationCandidate", () => {
  it.each(["cancelled", "scheduled_retry_superseded"] as const)(
    "accepts expected system control_plane cancellation with errorCode %s",
    (errorCode) => {
      expect(isUnclaimedControlPlaneCancellationCandidate(makeRun({ errorCode }))).toBe(true);
    },
  );

  it.each([
    ["other error code", { errorCode: "issue_disposition_repair_superseded" }],
    ["operator cancelled", { errorCode: "operator_cancelled" }],
    ["null error code", { errorCode: null }],
    ["native runtime", { runtimeMode: "native" }],
    ["failed status", { status: "failed" }],
    ["queued status", { status: "queued" }],
    ["missing cancellation", { resultJson: {} }],
    ["null resultJson", { resultJson: null }],
    ["unexpected cancellation", { resultJson: { cancellation: { ...expectedCancellation, expected: false } } }],
    ["operator source", { resultJson: { cancellation: { ...expectedCancellation, source: "operator" } } }],
    ["provider source", { resultJson: { cancellation: { ...expectedCancellation, source: "provider" } } }],
    ["user initiator", { resultJson: { cancellation: { ...expectedCancellation, initiator: { type: "user" } } } }],
    ["agent initiator", { resultJson: { cancellation: { ...expectedCancellation, initiator: { type: "agent" } } } }],
    ["missing recordedAt", { resultJson: { cancellation: { source: "control_plane", expected: true, initiator: { type: "system" }, reason: "x" } } }],
  ])("rejects %s", (_label, overrides) => {
    expect(isUnclaimedControlPlaneCancellationCandidate(makeRun(overrides))).toBe(false);
  });
});

describe("SQL predicates for unclaimed control-plane cancellations", () => {
  const expectedLiteralSql = `"heartbeat_runs"."error_code" in ('cancelled', 'scheduled_retry_superseded')`;

  it("compiles unclaimedControlPlaneCancellationPredicate with literal error codes and no extra bound params", () => {
    const query = dialect.sqlToQuery(unclaimedControlPlaneCancellationPredicate());
    expect(query.sql).toContain(expectedLiteralSql);
    expect(query.params).not.toContain("scheduled_retry_superseded");
    expect(query.params).not.toContain("cancelled");
    expect(query.params).toEqual([...EXECUTION_RECONCILIATION_CAUSES]);
  });

  it("compiles neverStartedDispatchCancellationPredicate with literal error codes and no extra bound params", () => {
    const query = dialect.sqlToQuery(neverStartedDispatchCancellationPredicate()!);
    expect(query.sql).toContain(expectedLiteralSql);
    expect(query.params).not.toContain("scheduled_retry_superseded");
    expect(query.params.filter((param) => param === "cancelled")).toHaveLength(1);
  });

  it("compiles neverStartedDispatchCancellationExclusionSql with literal error codes and no extra bound params", () => {
    const query = dialect.sqlToQuery(neverStartedDispatchCancellationExclusionSql());
    expect(query.sql).toContain(expectedLiteralSql);
    expect(query.params).not.toContain("scheduled_retry_superseded");
    expect(query.params.filter((param) => param === "cancelled")).toHaveLength(1);
  });
});

describe("isPreDispatchReviewWaitVerified", () => {
  it.each(["cancelled", "scheduled_retry_superseded"] as const)(
    "verifies unstarted %s cancellations through the database predicate",
    async (errorCode) => {
      const run = makeRun({ errorCode });
      const matching = makeMockDb([{ id: run.id }]);
      expect(await isPreDispatchReviewWaitVerified(matching.db, run)).toBe(true);
      expect(matching.getCalls()).toBe(1);
      expect(dialect.sqlToQuery(matching.getWhere()!).sql).toContain(
        `"heartbeat_runs"."error_code" in ('cancelled', 'scheduled_retry_superseded')`,
      );

      const unverified = makeMockDb([]);
      expect(await isPreDispatchReviewWaitVerified(unverified.db, run)).toBe(false);
      expect(unverified.getCalls()).toBe(1);
    },
  );

  it.each([
    ["unfinished run", { finishedAt: null }],
    ["startedAt set", { startedAt: new Date("2026-12-25T00:00:00.500Z") }],
    ["runtimeModeResolvedAt set", { runtimeModeResolvedAt: new Date("2026-12-25T00:00:00.500Z") }],
    ["processPid set", { processPid: 12345 }],
    ["processGroupId set", { processGroupId: 12345 }],
    ["processStartedAt set", { processStartedAt: new Date("2026-12-25T00:00:00.500Z") }],
    ["nativeIssueId set", { nativeIssueId: "00000000-0000-4000-8000-000000000009" }],
    ["nativeSessionId set", { nativeSessionId: "session-1" }],
    ["sessionIdAfter set", { sessionIdAfter: "session-2" }],
    ["controllerBootId set", { controllerBootId: "00000000-0000-4000-8000-000000000010" }],
    ["controllerLeaseExpiresAt set", { controllerLeaseExpiresAt: new Date("2026-12-25T00:05:00.000Z") }],
    ["executionStage set", { executionStage: "adapter_running" }],
    ["unsafe workspace restore", { resultJson: { cancellation: expectedCancellation, workspaceRestoreFailure: "restore_unsafe_archive" } }],
    [
      "required workspace recovery",
      {
        resultJson: {
          cancellation: expectedCancellation,
          workspaceRestoreFailure: "restore_failed",
          workspaceRestoreRecovery: { schema: LEGACY_WORKSPACE_RECOVERY_SCHEMA },
        },
      },
    ],
    ["disallowed errorCode", { errorCode: "issue_disposition_repair_superseded" }],
    ["unexpected cancellation", { resultJson: { cancellation: { ...expectedCancellation, expected: false } } }],
    ["user cancellation", { resultJson: { cancellation: { ...expectedCancellation, source: "operator", initiator: { type: "user" } } } }],
  ])("fails closed without querying DB for %s", async (_label, overrides) => {
    const mock = makeMockDb([{ id: "00000000-0000-4000-8000-000000000001" }]);
    expect(await isPreDispatchReviewWaitVerified(mock.db, makeRun(overrides))).toBe(false);
    expect(mock.getCalls()).toBe(0);
  });
});
