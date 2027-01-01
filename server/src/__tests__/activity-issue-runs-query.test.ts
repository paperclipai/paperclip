import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { environmentLeases, heartbeatRuns } from "@paperclipai/db";
import { buildMatchedRunsForIssuesSubquery } from "../services/activity-issue-queries.js";
import * as executionProjectionModule from "../services/execution-projection.js";
import { activityService } from "../services/activity.js";

const dialect = new PgDialect();

const COMPANY_ID = "10000000-0000-4000-8000-000000000001";
const ISSUE_ID_A = "20000000-0000-4000-8000-000000000001";
const ISSUE_ID_B = "20000000-0000-4000-8000-000000000002";
const RUN_ID_1 = "30000000-0000-4000-8000-000000000001";
const RUN_ID_2 = "30000000-0000-4000-8000-000000000002";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("buildMatchedRunsForIssuesSubquery selectedRunIds pushdown", () => {
  it("anchors directly on heartbeat_runs PK with EXISTS activity_log fallback for single-issue selectedRunIds reads", () => {
    const query = dialect.sqlToQuery(
      buildMatchedRunsForIssuesSubquery({
        companyId: COMPANY_ID,
        validIssueIds: [ISSUE_ID_A],
        selectedRunIds: [RUN_ID_1, RUN_ID_2, RUN_ID_1],
      }),
    );

    expect(query.sql).not.toMatch(/\bunion\b/i);
    expect(query.sql).not.toMatch(/select distinct al\.run_id/i);
    expect(query.sql).toMatch(/hr2\.id\s*=\s*any\(\$\d+::uuid\[\]\)/i);
    expect(query.sql).toMatch(/exists\s*\(\s*select 1\s+from "activity_log" al[\s\S]*?al\.run_id\s*=\s*hr2\.id/i);
    expect(query.params).toContainEqual([RUN_ID_1, RUN_ID_2]);
  });

  it("anchors directly on heartbeat_runs PK with EXISTS activity_log fallback for multi-issue selectedRunIds reads", () => {
    const query = dialect.sqlToQuery(
      buildMatchedRunsForIssuesSubquery({
        companyId: COMPANY_ID,
        validIssueIds: [ISSUE_ID_A, ISSUE_ID_B],
        selectedRunIds: [RUN_ID_1],
      }),
    );

    expect(query.sql).not.toMatch(/\bunion\b/i);
    expect(query.sql).toMatch(/hr2\.id\s*=\s*any\(\$\d+::uuid\[\]\)/i);
    expect(query.sql).toMatch(/exists\s*\(\s*select 1\s+from "activity_log" al[\s\S]*?al\.run_id\s*=\s*hr2\.id/i);
    expect(query.params).toContainEqual([RUN_ID_1]);
  });

  it("omits selectedRunIds filters when no runIds are provided", () => {
    const query = dialect.sqlToQuery(
      buildMatchedRunsForIssuesSubquery({
        companyId: COMPANY_ID,
        validIssueIds: [ISSUE_ID_A],
      }),
    );

    expect(query.sql).not.toMatch(/al\.run_id\s*=\s*any/i);
    expect(query.sql).not.toMatch(/hr2\.id\s*=\s*any/i);
  });

  it("bounds the activity_log arm with index-ordered LIMIT and direct-run created_at cutoff when limitPerIssue is set", () => {
    for (const validIssueIds of [[ISSUE_ID_A], [ISSUE_ID_A, ISSUE_ID_B]]) {
      const query = dialect.sqlToQuery(
        buildMatchedRunsForIssuesSubquery({
          companyId: COMPANY_ID,
          validIssueIds,
          limitPerIssue: 2,
        }),
      );

      expect(query.sql).toMatch(/with\s+company_agents\s+as\s*\(/i);
      expect(query.sql).toMatch(/direct_runs\s+as\s*\(/i);
      expect(query.sql).toMatch(/direct_bounds\s+as\s*\(/i);
      expect(query.sql).toMatch(/recent_activity_rows\s+as\s*\(/i);
      expect(query.sql).toMatch(/order\s+by\s+al\.created_at\s+desc,\s*al\.id\s+desc\s+limit\s+100\s+offset\s+0/i);
      expect(query.sql).toMatch(/al\.created_at\s*>=\s*\(select\s+min_created_at\s+from\s+direct_bounds\)/i);
      expect(query.sql).toMatch(/with\s+recursive\s+_activity_run_walk\s+as\s*\(/i);
      expect(query.sql).toMatch(/al\.created_at\s*<\s*w\.cursor_at\s+or\s+al\.id\s*<\s*w\.cursor_id/i);
      expect(query.sql).toMatch(/w\.raw_rows_read\s*<\s*868/i);
      expect(query.sql).toMatch(/where\s+exists\s*\(\s*select\s+1\s+from\s+walk_final\s+wf\s+where\s+not\s+wf\.exhausted\s*\)/i);
      expect(query.sql).not.toMatch(/al\.run_id::text/i);
    }
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeOverlapMockDb(primaryDeferred: ReturnType<typeof deferred<unknown[]>>, leaseDeferred: ReturnType<typeof deferred<unknown[]>>) {
  let leaseStarted = false;
  let primaryStarted = false;
  const db = {
    select: () => ({
      from: (table: unknown) => {
        if (table === environmentLeases) {
          const builder = {
            innerJoin: () => builder,
            where: () => builder,
            orderBy: () => builder,
            then: (onFulfilled?: (value: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) => {
              leaseStarted = true;
              return leaseDeferred.promise.then(onFulfilled, onRejected);
            },
          };
          return builder;
        }
        if (table === heartbeatRuns) {
          const builder = {
            innerJoin: () => builder,
            where: () => builder,
            orderBy: () => {
              primaryStarted = true;
              return primaryDeferred.promise;
            },
          };
          return builder;
        }
        throw new Error("Unexpected table select");
      },
    }),
  } as unknown as Db;
  return {
    db,
    isLeaseStarted: () => leaseStarted,
    isPrimaryStarted: () => primaryStarted,
  };
}

describe("runsForIssue selectedRunIds eager overlap and rejection safety", () => {
  it("eagerly starts environment_leases query while primary heartbeat_runs read is still pending", async () => {
    const primary = deferred<unknown[]>();
    const lease = deferred<unknown[]>();
    const projection = deferred<Map<string, never>>();
    vi.spyOn(executionProjectionModule, "executionProjectionsForRuns").mockReturnValue(projection.promise);
    const { db, isLeaseStarted, isPrimaryStarted } = makeOverlapMockDb(primary, lease);

    const pending = activityService(db).runsForIssue(
      COMPANY_ID,
      ISSUE_ID_A,
      null,
      undefined,
      [RUN_ID_1],
      { skipLivenessBackfill: true },
    );

    expect(isPrimaryStarted()).toBe(true);
    await Promise.resolve();
    expect(isLeaseStarted()).toBe(true);

    primary.resolve([]);
    expect(await pending).toEqual([]);

    lease.resolve([]);
    projection.resolve(new Map<string, never>());
  });

  it("rethrows primary heartbeat_runs errors immediately without waiting on pending projection or lease reads", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const primary = deferred<unknown[]>();
      const lease = deferred<unknown[]>();
      const projection = deferred<Map<string, never>>();
      vi.spyOn(executionProjectionModule, "executionProjectionsForRuns").mockReturnValue(projection.promise);
      const { db } = makeOverlapMockDb(primary, lease);

      const pending = activityService(db).runsForIssue(
        COMPANY_ID,
        ISSUE_ID_A,
        null,
        undefined,
        [RUN_ID_1],
        { skipLivenessBackfill: true },
      );

      primary.reject(new Error("primary boom"));
      await expect(pending).rejects.toThrow("primary boom");

      projection.reject(new Error("late projection boom"));
      lease.reject(new Error("late lease boom"));
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("handles projection and lease rejections while primary read is still pending without unhandledRejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const primaryEmpty = deferred<unknown[]>();
      const leaseFail1 = deferred<unknown[]>();
      const projFail1 = deferred<Map<string, never>>();
      const spy = vi.spyOn(executionProjectionModule, "executionProjectionsForRuns").mockReturnValueOnce(projFail1.promise);
      const mock1 = makeOverlapMockDb(primaryEmpty, leaseFail1);

      const pendingEmpty = activityService(mock1.db).runsForIssue(
        COMPANY_ID,
        ISSUE_ID_A,
        null,
        undefined,
        [RUN_ID_1],
        { skipLivenessBackfill: true },
      );

      projFail1.reject(new Error("projection boom"));
      leaseFail1.reject(new Error("lease boom"));
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(unhandled).toEqual([]);

      primaryEmpty.resolve([]);
      expect(await pendingEmpty).toEqual([]);

      const primaryRow = deferred<unknown[]>();
      const leaseOk = deferred<unknown[]>();
      const projFail2 = deferred<Map<string, never>>();
      spy.mockReturnValueOnce(projFail2.promise);
      const mock2 = makeOverlapMockDb(primaryRow, leaseOk);

      const pendingRow = activityService(mock2.db).runsForIssue(
        COMPANY_ID,
        ISSUE_ID_A,
        null,
        undefined,
        [RUN_ID_1],
        { skipLivenessBackfill: true },
      );

      projFail2.reject(new Error("projection boom 2"));
      leaseOk.resolve([]);
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(unhandled).toEqual([]);

      primaryRow.resolve([{
        runId: RUN_ID_1,
        status: "succeeded",
        resultJson: null,
        failureCause: null,
        retryOfRunId: null,
        taskRetryRequestId: null,
        wakeupRequestId: null,
        invocationSource: "on_demand",
      }]);
      await expect(pendingRow).rejects.toThrow("projection boom 2");
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("attaches a rejection handler to skipped live-only precomputedExecutionProjections for settled runs", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const primaryRow = deferred<unknown[]>();
      const leaseOk = deferred<unknown[]>();
      const precomputedFail = deferred<Map<string, never>>();
      const spy = vi.spyOn(executionProjectionModule, "executionProjectionsForRuns").mockResolvedValueOnce(new Map());
      const { db } = makeOverlapMockDb(primaryRow, leaseOk);

      const pending = activityService(db).runsForIssue(
        COMPANY_ID,
        ISSUE_ID_A,
        null,
        2,
        undefined,
        {
          skipLivenessBackfill: true,
          precomputedExecutionProjections: precomputedFail.promise,
          precomputedExecutionProjectionsLiveOnly: true,
        },
      );

      primaryRow.resolve([{
        runId: RUN_ID_1,
        status: "succeeded",
        runtimeMode: "legacy",
        agentId: "00000000-0000-4000-8000-000000000099",
        retryOfRunId: null,
        wakeupRequestId: null,
        invocationSource: "on_demand",
        _resultBundle: null,
        _ctxBundle: null,
        _driverKind: null,
        _executionControlDeadlineAt: null,
        _lastOutputAt: null,
        _nativeIssueId: null,
        _processPid: null,
      }]);
      leaseOk.resolve([]);

      const result = await pending;
      expect(result).toHaveLength(1);
      expect(spy).toHaveBeenCalledTimes(1);

      precomputedFail.reject(new Error("presence failed after settled run read"));
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
