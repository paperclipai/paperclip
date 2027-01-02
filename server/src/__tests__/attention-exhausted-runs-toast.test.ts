import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import {
  agentWakeupRequests,
  agents,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
  type Db,
} from "@paperclipai/db";
import { listAttentionExhaustedRuns } from "../services/attention-exhausted-runs.js";
import { listFailedRunsWithNewerRun } from "../services/attention-source-eligibility.js";
import { loadBlockedInboxActiveWakes } from "../services/blocked-inbox-liveness-queries.js";
import { loadSharedAttentionLivenessFacts } from "../services/issue-review-attention-queries.js";
import {
  createAttentionServiceHarness,
  describeAttentionEmbeddedPostgres,
} from "./helpers/attention-service-harness.js";
import { captureClientQueries, explainGenericPlan, explainGenericPlanTree } from "./helpers/query-plan.js";

describeAttentionEmbeddedPostgres("attention exhausted runs: zero-TOAST bound lookup", () => {
  const h = createAttentionServiceHarness();
  let db!: ReturnType<typeof createDb>;
  beforeAll(() => { db = h.db; });
  const { seedCompany, insertIssue } = h;

  it("avoids context_snapshot TOAST reads for bound runs while preserving legacy context_snapshot parity", async () => {
    const { companyId, workerId } = await seedCompany("TST");
    const openIssueId = await insertIssue({ companyId, identifier: "TST-1", title: "Open bound", status: "in_progress" });
    const nativeOpenIssueId = await insertIssue({ companyId, identifier: "TST-2", title: "Native open", status: "in_progress" });
    const closedIssueId = await insertIssue({ companyId, identifier: "TST-3", title: "Closed bound", status: "done" });
    const at = new Date("2026-07-09T12:00:00.000Z");

    const incompressibleBlob = Array.from({ length: 16_000 }, (_, i) => ((i * 2654435761) >>> 0).toString(16).padStart(8, "0")).join("");
    const boundRunId = randomUUID();
    const nativeRunId = randomUUID();
    const closedBoundRunId = randomUUID();

    await db.transaction(async (tx) => {
      await tx.insert(heartbeatRuns).values([
        {
          id: boundRunId,
          companyId,
          agentId: workerId,
          scopeKind: "issue",
          issueId: openIssueId,
          status: "failed",
          errorCode: "adapter_failed",
          contextSnapshot: { issueId: openIssueId, blob: incompressibleBlob },
          createdAt: at,
          updatedAt: at,
          finishedAt: at,
        },
        {
          id: nativeRunId,
          companyId,
          agentId: workerId,
          scopeKind: "issue",
          nativeIssueId: nativeOpenIssueId,
          status: "failed",
          errorCode: "adapter_failed",
          contextSnapshot: { blob: incompressibleBlob },
          createdAt: at,
          updatedAt: at,
          finishedAt: at,
        },
        {
          id: closedBoundRunId,
          companyId,
          agentId: workerId,
          scopeKind: "issue",
          issueId: closedIssueId,
          status: "failed",
          errorCode: "adapter_failed",
          contextSnapshot: { issueId: closedIssueId, blob: incompressibleBlob },
          createdAt: at,
          updatedAt: at,
          finishedAt: at,
        },
      ]);
      await tx.insert(heartbeatRunEvents).values(
        [boundRunId, nativeRunId, closedBoundRunId].map((runId) => ({
          companyId,
          agentId: workerId,
          runId,
          seq: 1,
          eventType: "lifecycle",
          message: "Bounded retry exhausted after 4 scheduled attempts",
        })),
      );
      await tx.execute(sql`select pg_stat_force_next_flush()`);
    });

    const compactSql = listAttentionExhaustedRuns(db, companyId, {
      excludeClosedIssues: true,
      compact: true,
    }).toSQL().sql;
    expect(compactSql).toMatch(
      /case\s+when "heartbeat_runs"\."issue_id" is null and "heartbeat_runs"\."native_issue_id" is null\s+then \(case/i,
    );
    expect(compactSql).not.toMatch(
      /"heartbeat_runs"\."issue_id" is null\s+and "heartbeat_runs"\."native_issue_id" is null\s+and case/i,
    );

    const readToastBlocks = async () =>
      db.transaction(async (tx) => {
        await tx.execute(sql`select pg_stat_clear_snapshot()`);
        const rows = await tx.execute<{ total: string | number }>(
          sql`select coalesce(toast_blks_read, 0) + coalesce(toast_blks_hit, 0) as total from pg_statio_user_tables where relname = 'heartbeat_runs'`,
        );
        return Number(rows[0]?.total ?? 0);
      });

    const toastBefore = await readToastBlocks();
    const boundOnlyRows = await db.transaction(async (tx) => {
      const rows = await listAttentionExhaustedRuns(tx as unknown as Db, companyId, {
        excludeClosedIssues: true,
        compact: true,
      });
      await tx.execute(sql`select pg_stat_force_next_flush()`);
      return rows;
    });
    const toastAfterGuarded = await readToastBlocks();

    expect(boundOnlyRows.map((row) => row.id).sort()).toEqual([boundRunId, nativeRunId].sort());
    expect(toastAfterGuarded - toastBefore).toBe(0);

    await db.transaction(async (tx) => {
      await tx.execute(
        sql`select count(*) from ${heartbeatRuns} where ${heartbeatRuns.companyId} = ${companyId} and ${heartbeatRuns.contextSnapshot} ->> 'blob' is not null`,
      );
      await tx.execute(sql`select pg_stat_force_next_flush()`);
    });
    const toastAfterUnguarded = await readToastBlocks();
    expect(toastAfterUnguarded - toastAfterGuarded).toBeGreaterThan(0);

    const legacyOpenIssueId = await insertIssue({ companyId, identifier: "TST-4", title: "Legacy open", status: "in_progress" });
    const legacyTaskIssueId = await insertIssue({ companyId, identifier: "TST-5", title: "Legacy task", status: "in_progress" });
    const legacyClosedIssueId = await insertIssue({ companyId, identifier: "TST-6", title: "Legacy closed", status: "done" });
    const legacyOpenRunId = randomUUID();
    const legacyTaskRunId = randomUUID();
    const legacyEmptyShadowRunId = randomUUID();
    const legacyClosedRunId = randomUUID();
    const unkeyedRunId = randomUUID();

    await db.insert(heartbeatRuns).values([
      {
        id: legacyOpenRunId,
        companyId,
        agentId: workerId,
        scopeKind: "company",
        status: "failed",
        errorCode: "adapter_failed",
        contextSnapshot: { issueId: legacyOpenIssueId },
        createdAt: at,
        updatedAt: at,
        finishedAt: at,
      },
      {
        id: legacyTaskRunId,
        companyId,
        agentId: workerId,
        scopeKind: "company",
        status: "failed",
        errorCode: "adapter_failed",
        contextSnapshot: { taskId: legacyTaskIssueId },
        createdAt: at,
        updatedAt: at,
        finishedAt: at,
      },
      {
        id: legacyEmptyShadowRunId,
        companyId,
        agentId: workerId,
        scopeKind: "company",
        status: "failed",
        errorCode: "adapter_failed",
        contextSnapshot: { issueId: "", taskId: legacyTaskIssueId },
        createdAt: new Date(at.getTime() + 1_000),
        updatedAt: at,
        finishedAt: at,
      },
      {
        id: legacyClosedRunId,
        companyId,
        agentId: workerId,
        scopeKind: "company",
        status: "failed",
        errorCode: "adapter_failed",
        contextSnapshot: { taskId: legacyClosedIssueId },
        createdAt: at,
        updatedAt: at,
        finishedAt: at,
      },
      {
        id: unkeyedRunId,
        companyId,
        agentId: workerId,
        scopeKind: "company",
        status: "failed",
        errorCode: "adapter_failed",
        contextSnapshot: {},
        createdAt: at,
        updatedAt: at,
        finishedAt: at,
      },
    ]);
    await db.insert(heartbeatRunEvents).values(
      [legacyOpenRunId, legacyTaskRunId, legacyEmptyShadowRunId, legacyClosedRunId, unkeyedRunId].map((runId) => ({
        companyId,
        agentId: workerId,
        runId,
        seq: 1,
        eventType: "lifecycle",
        message: "Bounded retry exhausted after 4 scheduled attempts",
      })),
    );

    const mixedRows = await listAttentionExhaustedRuns(db, companyId, {
      excludeClosedIssues: true,
      compact: true,
    });
    // legacyEmptyShadowRunId and unkeyedRunId share the null issue key
    // (an empty issueId string nulls out instead of falling to taskId), so
    // the distinct-on collapse keeps only the newer shadow row.
    expect(mixedRows.map((row) => row.id).sort()).toEqual(
      [boundRunId, nativeRunId, legacyOpenRunId, legacyTaskRunId, legacyEmptyShadowRunId].sort(),
    );
  });

  it("detoasts result_json at most once per exhausted run and preserves usage-limit parity", async () => {
    const { companyId, workerId } = await seedCompany("RJT");
    const normalIssueId = await insertIssue({ companyId, identifier: "RJT-1", title: "Normal failure", status: "in_progress" });
    const limitIssueId = await insertIssue({ companyId, identifier: "RJT-2", title: "Rate limit failure", status: "in_progress" });
    const at = new Date("2026-07-10T12:00:00.000Z");

    const incompressibleBlob = Array.from({ length: 16_000 }, (_, i) => ((i * 2654435761) >>> 0).toString(16).padStart(8, "0")).join("");
    const normalRunId = randomUUID();
    const limitRunId = randomUUID();

    await db.transaction(async (tx) => {
      await tx.insert(heartbeatRuns).values([
        {
          id: normalRunId,
          companyId,
          agentId: workerId,
          scopeKind: "issue",
          issueId: normalIssueId,
          status: "failed",
          errorCode: "adapter_failed",
          resultJson: { transcript: incompressibleBlob },
          createdAt: at,
          updatedAt: at,
          finishedAt: at,
        },
        {
          id: limitRunId,
          companyId,
          agentId: workerId,
          scopeKind: "issue",
          issueId: limitIssueId,
          status: "failed",
          errorCode: "adapter_failed",
          contextSnapshot: { aiConnection: { subscriptionId: "sub-rjt" } },
          resultJson: {
            transcript: incompressibleBlob,
            providerFailure: { category: "rate_limit", retryAt: "2099-02-01T00:00:00.000Z" },
          },
          createdAt: at,
          updatedAt: at,
          finishedAt: at,
        },
      ]);
      await tx.insert(heartbeatRunEvents).values([normalRunId, limitRunId].map((runId) => ({
        companyId,
        agentId: workerId,
        runId,
        seq: 1,
        eventType: "lifecycle",
        message: "Bounded retry exhausted after 4 scheduled attempts",
      })));
      await tx.execute(sql`select pg_stat_force_next_flush()`);
    });

    const readToastBlocks = async () =>
      db.transaction(async (tx) => {
        await tx.execute(sql`select pg_stat_clear_snapshot()`);
        const rows = await tx.execute<{ total: string | number }>(
          sql`select coalesce(toast_blks_read, 0) + coalesce(toast_blks_hit, 0) as total from pg_statio_user_tables where relname = 'heartbeat_runs'`,
        );
        return Number(rows[0]?.total ?? 0);
      });

    const singleBefore = await readToastBlocks();
    await db.transaction(async (tx) => {
      await tx.execute(
        sql`select ${heartbeatRuns.resultJson} -> 'providerFailure' from ${heartbeatRuns} where ${heartbeatRuns.companyId} = ${companyId}`,
      );
      await tx.execute(sql`select pg_stat_force_next_flush()`);
    });
    const singleDelta = (await readToastBlocks()) - singleBefore;
    expect(singleDelta).toBeGreaterThan(0);

    const exhaustedBefore = await readToastBlocks();
    const rows = await db.transaction(async (tx) => {
      const result = await listAttentionExhaustedRuns(tx as unknown as Db, companyId, {
        excludeClosedIssues: true,
        compact: true,
      });
      await tx.execute(sql`select pg_stat_force_next_flush()`);
      return result;
    });
    const exhaustedDelta = (await readToastBlocks()) - exhaustedBefore;

    expect(exhaustedDelta).toBeLessThanOrEqual(singleDelta);
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get(normalRunId)).toMatchObject({
      providerLimited: false,
      providerResumed: false,
      providerRetryAt: null,
      account: null,
    });
    expect(byId.get(limitRunId)).toMatchObject({
      providerLimited: true,
      providerResumed: false,
      providerRetryAt: "2099-02-01T00:00:00.000Z",
      account: "sub-rjt",
    });
  });

  it("probes newer native runs via native_issue_id index with zero context_snapshot TOAST reads", async () => {
    const { companyId, workerId } = await seedCompany("NVR");
    const nativeIssueId = await insertIssue({ companyId, identifier: "NVR-1", title: "Native newer run", status: "in_progress" });
    const legacyIssueId = await insertIssue({ companyId, identifier: "NVR-2", title: "Legacy newer run", status: "in_progress" });
    const noiseIssueId = await insertIssue({ companyId, identifier: "NVR-3", title: "Noise runs", status: "in_progress" });
    const baseAt = new Date("2026-07-11T12:00:00.000Z");
    const laterAt = new Date("2026-07-11T12:05:00.000Z");

    const incompressibleBlob = Array.from({ length: 16_000 }, (_, i) => ((i * 2654435761) >>> 0).toString(16).padStart(8, "0")).join("");
    const nativeFailedId = randomUUID();
    const nativeNewerId = randomUUID();
    const legacyFailedId = randomUUID();
    const legacyNewerId = randomUUID();

    await db.transaction(async (tx) => {
      await tx.insert(heartbeatRuns).values([
        ...Array.from({ length: 80 }, (_, idx) => ({
          id: randomUUID(),
          companyId,
          agentId: workerId,
          nativeIssueId: noiseIssueId,
          status: "succeeded",
          createdAt: new Date(laterAt.getTime() + (idx + 1) * 1_000),
          updatedAt: new Date(laterAt.getTime() + (idx + 1) * 1_000),
        })),
        {
          id: nativeFailedId,
          companyId,
          agentId: workerId,
          nativeIssueId,
          status: "failed",
          contextSnapshot: { blob: incompressibleBlob },
          createdAt: baseAt,
          updatedAt: baseAt,
          finishedAt: baseAt,
        },
        {
          id: nativeNewerId,
          companyId,
          agentId: workerId,
          nativeIssueId,
          status: "succeeded",
          contextSnapshot: { blob: incompressibleBlob },
          createdAt: laterAt,
          updatedAt: laterAt,
          finishedAt: laterAt,
        },
        {
          id: legacyFailedId,
          companyId,
          agentId: workerId,
          status: "failed",
          contextSnapshot: { issueId: legacyIssueId },
          createdAt: baseAt,
          updatedAt: baseAt,
          finishedAt: baseAt,
        },
        {
          id: legacyNewerId,
          companyId,
          agentId: workerId,
          status: "succeeded",
          contextSnapshot: { issueId: legacyIssueId },
          createdAt: laterAt,
          updatedAt: laterAt,
          finishedAt: laterAt,
        },
      ]);
      await tx.execute(sql`select pg_stat_force_next_flush()`);
    });
    await db.$client.unsafe("ANALYZE heartbeat_runs");
    await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_stat_force_next_flush()`);
    });

    const readToastBlocks = async () =>
      db.transaction(async (tx) => {
        await tx.execute(sql`select pg_stat_clear_snapshot()`);
        const rows = await tx.execute<{ total: string | number }>(
          sql`select coalesce(toast_blks_read, 0) + coalesce(toast_blks_hit, 0) as total from pg_statio_user_tables where relname = 'heartbeat_runs'`,
        );
        return Number(rows[0]?.total ?? 0);
      });

    const toastBefore = await readToastBlocks();
    const nativeOnly = await db.transaction(async (tx) => {
      const found = await listFailedRunsWithNewerRun(tx as unknown as Db, companyId, [
        { id: nativeFailedId, agentId: workerId, issueId: nativeIssueId, createdAt: baseAt },
      ]);
      await tx.execute(sql`select pg_stat_force_next_flush()`);
      return found;
    });
    const toastAfter = await readToastBlocks();

    expect(nativeOnly.has(nativeFailedId)).toBe(true);
    expect(toastAfter - toastBefore).toBe(0);

    const { queries } = await captureClientQueries(db, () =>
      listFailedRunsWithNewerRun(db, companyId, [
        { id: nativeFailedId, agentId: workerId, issueId: nativeIssueId, createdAt: baseAt },
      ]),
    );
    const probeQuery = queries.find((q) => q.query.includes("cross join lateral"));
    expect(probeQuery).toBeDefined();
    const planNodes = await explainGenericPlan(db, probeQuery!, { disableSeqScan: true });
    expect(planNodes.some((n) => n.index === "heartbeat_runs_company_native_issue_created_idx")).toBe(true);

    const mixed = await listFailedRunsWithNewerRun(db, companyId, [
      { id: nativeFailedId, agentId: workerId, issueId: nativeIssueId, createdAt: baseAt },
      { id: legacyFailedId, agentId: workerId, issueId: legacyIssueId, createdAt: baseAt },
    ]);
    expect(mixed.has(nativeFailedId)).toBe(true);
    expect(mixed.has(legacyFailedId)).toBe(true);
  });

  it("probes heartbeat_runs by primary key instead of scanning full run history under generic plans", async () => {
    const { companyId, workerId } = await seedCompany("PKP");
    const openIssueId = await insertIssue({
      companyId,
      identifier: "PKP-OPEN",
      title: "Open task with exhausted run",
      status: "in_progress",
    });
    const closedIssueId = await insertIssue({
      companyId,
      identifier: "PKP-DONE",
      title: "Settled task with historical exhausted runs",
      status: "done",
    });
    const { companyId: otherCompanyId, workerId: otherWorkerId } = await seedCompany("PKO");
    await db.execute(sql`
      INSERT INTO ${issues} (id, company_id, identifier, title, status, assignee_agent_id)
      SELECT
        gen_random_uuid(),
        ${companyId}::uuid,
        'PKP-O-' || g,
        'Open task ' || g,
        'blocked',
        ${workerId}::uuid
      FROM generate_series(1, 40) AS g
    `);

    await db.execute(sql`
      INSERT INTO ${heartbeatRuns} (id, company_id, agent_id, scope_kind, issue_id, status, error_code, created_at, updated_at, finished_at)
      SELECT
        gen_random_uuid(),
        CASE WHEN g <= 1000 THEN ${companyId}::uuid ELSE ${otherCompanyId}::uuid END,
        CASE WHEN g <= 1000 THEN ${workerId}::uuid ELSE ${otherWorkerId}::uuid END,
        'company',
        NULL,
        CASE WHEN g <= 1500 THEN 'failed' ELSE 'succeeded' END,
        CASE WHEN g <= 1500 THEN 'adapter_failed' ELSE NULL END,
        timestamptz '2026-07-01T00:00:00Z' + (g || ' seconds')::interval,
        timestamptz '2026-07-01T00:00:00Z' + (g || ' seconds')::interval,
        timestamptz '2026-07-01T00:00:00Z' + (g || ' seconds')::interval
      FROM generate_series(1, 2000) AS g
    `);

    const terminatedAgentId = randomUUID();
    await db.insert(agents).values({
      id: terminatedAgentId,
      companyId,
      name: "Terminated Worker",
      role: "engineer",
      status: "terminated",
    });

    const closedExhaustedIds = Array.from({ length: 240 }, () => randomUUID());
    const openExhaustedIdA = randomUUID();
    const openExhaustedIdB = randomUUID();
    const unkeyedExhaustedId = randomUUID();
    const terminatedExhaustedId = randomUUID();

    await db.insert(heartbeatRuns).values([
      ...closedExhaustedIds.map((id, idx) => ({
        id,
        companyId,
        agentId: workerId,
        scopeKind: "issue" as const,
        issueId: closedIssueId,
        status: "failed",
        errorCode: "adapter_failed",
        createdAt: new Date(Date.UTC(2026, 6, 5, 0, 0, idx)),
        updatedAt: new Date(Date.UTC(2026, 6, 5, 0, 0, idx)),
        finishedAt: new Date(Date.UTC(2026, 6, 5, 0, 0, idx)),
      })),
      {
        id: openExhaustedIdA,
        companyId,
        agentId: workerId,
        scopeKind: "issue",
        issueId: openIssueId,
        status: "failed",
        error: "first open failure",
        errorCode: "adapter_failed",
        createdAt: new Date("2026-07-12T10:00:00.000Z"),
        updatedAt: new Date("2026-07-12T10:00:00.000Z"),
        finishedAt: new Date("2026-07-12T10:00:00.000Z"),
      },
      {
        id: openExhaustedIdB,
        companyId,
        agentId: workerId,
        scopeKind: "issue",
        nativeIssueId: openIssueId,
        status: "timed_out",
        error: "second open timeout",
        errorCode: "adapter_timeout",
        createdAt: new Date("2026-07-12T10:05:00.000Z"),
        updatedAt: new Date("2026-07-12T10:05:00.000Z"),
        finishedAt: new Date("2026-07-12T10:05:00.000Z"),
      },
      {
        id: unkeyedExhaustedId,
        companyId,
        agentId: workerId,
        scopeKind: "company",
        status: "failed",
        error: "company run failure",
        errorCode: "adapter_failed",
        contextSnapshot: {},
        createdAt: new Date("2026-07-12T10:10:00.000Z"),
        updatedAt: new Date("2026-07-12T10:10:00.000Z"),
        finishedAt: new Date("2026-07-12T10:10:00.000Z"),
      },
      {
        id: terminatedExhaustedId,
        companyId,
        agentId: terminatedAgentId,
        scopeKind: "issue",
        issueId: openIssueId,
        status: "failed",
        error: "terminated agent failure",
        errorCode: "adapter_failed",
        createdAt: new Date("2026-07-12T10:15:00.000Z"),
        updatedAt: new Date("2026-07-12T10:15:00.000Z"),
        finishedAt: new Date("2026-07-12T10:15:00.000Z"),
      },
    ]);

    await db.insert(heartbeatRunEvents).values(
      [...closedExhaustedIds, openExhaustedIdA, openExhaustedIdB, unkeyedExhaustedId, terminatedExhaustedId].map((runId) => ({
        companyId,
        agentId: runId === terminatedExhaustedId ? terminatedAgentId : workerId,
        runId,
        seq: 1,
        eventType: "lifecycle",
        message: "Bounded retry exhausted after 4 scheduled attempts",
      })),
    );

    await db.$client.unsafe("ANALYZE heartbeat_runs, heartbeat_run_events, issues, agents");

    const { result: activeRows, queries: activeQueries } = await captureClientQueries(db, () =>
      listAttentionExhaustedRuns(db, companyId, {
        excludeClosedIssues: true,
        compact: true,
      }),
    );
    // The two open-issue runs share one (issue key, agent) pair — A through
    // issueId, B through nativeIssueId — so the collapse keeps only the newer
    // card (B). The unkeyed company run sorts last under the null issue key.
    expect(activeRows.map((row) => row.id)).toEqual([
      openExhaustedIdB,
      unkeyedExhaustedId,
    ]);
    expect(activeRows[0]?.failedAttemptCount).toBe(2);

    const fullHistoryRows = await listAttentionExhaustedRuns(db, companyId, {
      excludeClosedIssues: false,
      compact: false,
    });
    // The 240 closed-issue runs collapse to their newest run; ordering follows
    // the issue-key text sort with the null key last.
    const latestClosedRunId = closedExhaustedIds[closedExhaustedIds.length - 1];
    const keyedIds = closedIssueId < openIssueId
      ? [latestClosedRunId, openExhaustedIdB]
      : [openExhaustedIdB, latestClosedRunId];
    expect(fullHistoryRows.map((row) => row.id)).toEqual([...keyedIds, unkeyedExhaustedId]);
    expect(fullHistoryRows.some((row) => row.id === terminatedExhaustedId)).toBe(false);
    const unkeyedRow = fullHistoryRows.find((row) => row.id === unkeyedExhaustedId);
    expect(unkeyedRow?.error).toBe("company run failure");
    expect(unkeyedRow?.exhaustionMessage).toBe("Bounded retry exhausted after 4 scheduled attempts");
    expect(fullHistoryRows.find((row) => row.id === latestClosedRunId)?.failedAttemptCount).toBe(240);

    const collectNodes = (node: Record<string, unknown>): Array<Record<string, unknown>> => {
      const children = Array.isArray(node.Plans) ? (node.Plans as Array<Record<string, unknown>>) : [];
      return [node, ...children.flatMap(collectNodes)];
    };

    const autoTree = await db.$client.begin(async (tx) => {
      await tx.unsafe("SET LOCAL plan_cache_mode = auto");
      const rows = (await tx.unsafe(
        `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${activeQueries[0]!.query}`,
        activeQueries[0]!.params as never[],
      )) as Array<{ "QUERY PLAN": Array<{ Plan?: Record<string, unknown> }> }>;
      return rows[0]?.["QUERY PLAN"]?.[0]?.Plan ?? {};
    });
    const autoNodes = collectNodes(autoTree);
    const autoBuffers = Number(autoTree["Shared Hit Blocks"] ?? 0) + Number(autoTree["Shared Read Blocks"] ?? 0);
    // candidate_runs reads the company's failed/timed-out runs exactly once
    // (seq or bitmap scan for the status filter); the lateral fetch must probe
    // heartbeat_runs_pkey once per collapsed card — never rescan history per
    // card or walk the attention-history index.
    const autoSeqScansOnRuns = autoNodes.filter(
      (n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "heartbeat_runs",
    );
    expect(autoSeqScansOnRuns.every((n) => Number(n["Actual Loops"] ?? 0) === 1)).toBe(true);
    expect(autoNodes.filter((n) => n["Index Name"] === "heartbeat_runs_attention_history_idx")).toEqual([]);
    const autoPkeyScans = autoNodes.filter((n) => n["Index Name"] === "heartbeat_runs_pkey");
    const autoRunRowsTouched = autoPkeyScans.reduce(
      (sum, n) => sum + Number(n["Actual Rows"] ?? 0) * Number(n["Actual Loops"] ?? 1),
      0,
    );
    expect(autoPkeyScans.length).toBeGreaterThanOrEqual(1);
    expect(autoRunRowsTouched).toBeLessThanOrEqual(8);

    const genericTree = await explainGenericPlanTree(db, activeQueries[0]!);
    const genericNodes = collectNodes(genericTree);
    const genericSeqScansOnRuns = genericNodes.filter(
      (n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "heartbeat_runs",
    );
    const genericHistoryIdxScans = genericNodes.filter(
      (n) => n["Index Name"] === "heartbeat_runs_attention_history_idx",
    );
    const genericBuffers =
      Number(genericTree["Shared Hit Blocks"] ?? 0) + Number(genericTree["Shared Read Blocks"] ?? 0);

    const genericPkeyScans = genericNodes.filter((n) => n["Index Name"] === "heartbeat_runs_pkey");
    const totalGenericRunRowsTouched = genericPkeyScans.reduce(
      (sum, n) => sum + Number(n["Actual Rows"] ?? 0) * Number(n["Actual Loops"] ?? 1),
      0,
    );

    expect(genericSeqScansOnRuns.every((n) => Number(n["Actual Loops"] ?? 0) === 1)).toBe(true);
    expect(genericHistoryIdxScans).toEqual([]);
    expect(genericPkeyScans.length).toBeGreaterThanOrEqual(1);
    expect(totalGenericRunRowsTouched).toBeLessThanOrEqual(8);
    expect(autoBuffers).toBeLessThan(1_500);
    expect(genericBuffers).toBeLessThan(1_500);
  });

  it("eliminates agent_wakeup_requests payload TOAST reads in loadSharedAttentionLivenessFacts when active wakes exceed the 32-key skip-scan and 64-candidate cutoffs", async () => {
    const { companyId, workerId } = await seedCompany("WKT");
    const toastBlob36k = Array.from(
      { length: 4_500 },
      (_, i) => ((i * 2654435761) >>> 0).toString(16).padStart(8, "0"),
    ).join("");

    await db.execute(sql`
      INSERT INTO ${issues} (id, company_id, identifier, title, status, assignee_agent_id)
      SELECT
        gen_random_uuid(),
        ${companyId}::uuid,
        'WKT-B-' || g,
        'Blocked ' || g,
        CASE WHEN g <= 1600 THEN 'blocked' ELSE 'in_review' END,
        ${workerId}::uuid
      FROM generate_series(1, 2100) AS g
    `);

    const allCandidateRows = await db.execute<{ id: string }>(sql`
      SELECT id::text AS id
      FROM ${issues}
      WHERE company_id = ${companyId}::uuid
      ORDER BY id::text ASC
    `);
    const allCandidateIds = Array.from(allCandidateRows).map((row) => row.id);
    expect(allCandidateIds).toHaveLength(2_100);
      const baseWakeIssueIds = Array.from(
        { length: 180 },
        (_, idx) => allCandidateIds[Math.round((idx * (allCandidateIds.length - 1)) / 179)]!,
      );
      baseWakeIssueIds[1] = allCandidateIds[63]!;
      baseWakeIssueIds[2] = allCandidateIds[64]!;
      const wakeIssueIds = [...new Set(baseWakeIssueIds)];
      expect(wakeIssueIds).toHaveLength(180);
      expect(wakeIssueIds[0]).toBe(allCandidateIds[0]);
      expect(wakeIssueIds).toContain(allCandidateIds[63]);
      expect(wakeIssueIds).toContain(allCandidateIds[64]);
      expect(wakeIssueIds[179]).toBe(allCandidateIds[allCandidateIds.length - 1]);

    await db.execute(sql`
      INSERT INTO ${agentWakeupRequests} (id, company_id, agent_id, source, status, reason, payload)
      SELECT
        gen_random_uuid(),
        ${companyId}::uuid,
        ${workerId}::uuid,
        'assignment',
        'deferred_issue_execution',
        'issue_assigned',
        jsonb_build_object('issueId', u.issue_id, 'blob', ${toastBlob36k}::text)
      FROM unnest(${sql.param(wakeIssueIds)}::text[]) AS u(issue_id)
    `);

    // Also seed non-candidate active wakes and historical completed tool-action-response:% wakes
    // so unmatched active wakes never inflate buffer reads or detoast payloads.
    await db.execute(sql`
      INSERT INTO ${agentWakeupRequests} (id, company_id, agent_id, source, status, payload)
      SELECT
        gen_random_uuid(),
        ${companyId}::uuid,
        ${workerId}::uuid,
        'assignment',
        'deferred_issue_execution',
        jsonb_build_object('issueId', gen_random_uuid()::text, 'blob', ${toastBlob36k}::text)
      FROM generate_series(1, 200) AS g
    `);
    await db.execute(sql`
      INSERT INTO ${agentWakeupRequests} (id, company_id, agent_id, source, status, idempotency_key, payload)
      SELECT
        gen_random_uuid(),
        ${companyId}::uuid,
        ${workerId}::uuid,
        'automation',
        'completed',
        'tool-action-response:' || gen_random_uuid()::text,
        jsonb_build_object('issueId', ${wakeIssueIds[0]!}::text, 'blob', ${toastBlob36k}::text)
      FROM generate_series(1, 1000) AS g
    `);

    // Deliberately run ANALYZE without VACUUM so visibility-map all-visible bits stay clear
    // (matching freshly inserted/updated wake rows in production) and any plan that projects
    // `payload ->> 'issueId'` or detoasts heap tuples is caught immediately.
    // Use a dedicated single-connection DB client for ANALYZE, every measured query,
    // and every `pg_stat_force_next_flush()` / `pg_stat_clear_snapshot()` call so
    // backend statistics never split across pooled connections.
    const singleConnDb = createDb(h.connectionString, { maxConnections: 1 });
    try {
      await singleConnDb.$client.unsafe("ANALYZE issues, agent_wakeup_requests");
      const readWakeToastBlocks = async () => {
        await singleConnDb.$client.unsafe("SELECT pg_stat_force_next_flush()");
        await singleConnDb.$client.unsafe("SELECT pg_stat_clear_snapshot()");
        const rows = (await singleConnDb.$client.unsafe(
          `SELECT coalesce(sum(toast_blks_read + toast_blks_hit), 0)::int AS blocks
           FROM pg_statio_user_tables WHERE relname = 'agent_wakeup_requests'`,
        )) as Array<{ blocks: number }>;
        return rows[0]?.blocks ?? 0;
      };

      const toastBefore = await readWakeToastBlocks();
      const { result, queries } = await captureClientQueries(singleConnDb, () =>
        loadSharedAttentionLivenessFacts(singleConnDb, companyId, {
          loadActiveChatEndpoints: false,
          loadReviewFacts: true,
        }),
      );
      const toastDelta = (await readWakeToastBlocks()) - toastBefore;

      expect(queries).toHaveLength(1);
      expect(result.activeWakes).toHaveLength(180);
      expect(result.activeWakes.map((w) => w.issueId).sort()).toEqual([...wakeIssueIds].sort());
      expect(result.activeWakes.every((w) => w.payloadIssueId === w.issueId && w.recoveryActionId === null)).toBe(true);
      expect(toastDelta).toBe(0);

      const autoPlan = await singleConnDb.$client.begin(async (tx) => {
        await tx.unsafe("SET LOCAL plan_cache_mode = auto");
        const rows = (await tx.unsafe(
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${queries[0]!.query}`,
          queries[0]!.params as never[],
        )) as Array<{ "QUERY PLAN": Array<{ Plan?: Record<string, unknown> }> }>;
        return rows[0]?.["QUERY PLAN"]?.[0]?.Plan ?? {};
      });
      const genericPlan = await explainGenericPlanTree(singleConnDb, queries[0]!);

      const autoBuffers = Number(autoPlan["Shared Hit Blocks"] ?? 0) + Number(autoPlan["Shared Read Blocks"] ?? 0);
      const genericBuffers =
        Number(genericPlan["Shared Hit Blocks"] ?? 0) + Number(genericPlan["Shared Read Blocks"] ?? 0);
      const genericJson = JSON.stringify(genericPlan);
      expect(genericJson).toContain("agent_wakeup_requests_company_active_issue_idx");
      expect(genericJson).not.toContain("agent_wakeup_requests_tool_action_delivery_uq");

      // Pre-fix heap-projected control (`SELECT id, payload ->> 'issueId' ... WHERE (payload ->> 'issueId') = ANY(...)`)
      // detoasts all 180 36KB payloads (> 2,000 TOAST blocks and > 2,500 buffers), whereas the
      // bitwise `= ANY` index reconstruction reads 0 TOAST blocks and < 900 total buffers under both modes.
      const controlToastBefore = await readWakeToastBlocks();
      const controlPlan = await explainGenericPlanTree(singleConnDb, {
        query: `SELECT id, payload ->> 'issueId' AS "issueId", payload ->> 'issueId' AS "payloadIssueId"
                FROM agent_wakeup_requests
                WHERE company_id = $1
                  AND status IN ('queued', 'deferred_issue_execution', 'claimed')
                  AND (payload ->> 'issueId') = ANY($2::text[])`,
        params: [companyId, allCandidateIds],
      });
      const controlToastDelta = (await readWakeToastBlocks()) - controlToastBefore;
      const controlBuffers =
        Number(controlPlan["Shared Hit Blocks"] ?? 0) + Number(controlPlan["Shared Read Blocks"] ?? 0);
      expect(controlToastDelta).toBeGreaterThan(2_000);
      expect(controlBuffers).toBeGreaterThan(2_500);
      expect(autoBuffers).toBeLessThan(900);
      expect(genericBuffers).toBeLessThan(900);

      const collectPlanNodes = (node: Record<string, unknown>): Array<Record<string, unknown>> => {
        const children = Array.isArray(node.Plans) ? (node.Plans as Array<Record<string, unknown>>) : [];
        return [node, ...children.flatMap(collectPlanNodes)];
      };
      const assertBucketRangeAndBitPlaneIndexPlan = (plan: Record<string, unknown>) => {
        const nodes = collectPlanNodes(plan);
        expect(
          nodes.filter(
            (n) =>
              n["Node Type"] === "Seq Scan" &&
              n["Relation Name"] === "agent_wakeup_requests" &&
              String(n["Filter"] ?? "").includes("payload"),
          ),
        ).toEqual([]);
        const activeIssueIdxNodes = nodes.filter(
          (n) => n["Index Name"] === "agent_wakeup_requests_company_active_issue_idx",
        );
        expect(activeIssueIdxNodes.length).toBeGreaterThanOrEqual(3);
        expect(
          activeIssueIdxNodes.some((n) => String(n["Index Cond"] ?? "").includes("minId")),
        ).toBe(true);
      };
      assertBucketRangeAndBitPlaneIndexPlan(genericPlan);

      const blockedToastBefore = await readWakeToastBlocks();
      const reversedWithDupCandidates = [...allCandidateIds].reverse().concat([allCandidateIds[63]!, allCandidateIds[64]!]);
      const { result: blockedWakes, queries: blockedWakeQueries } = await captureClientQueries(singleConnDb, () =>
        loadBlockedInboxActiveWakes(singleConnDb, companyId, reversedWithDupCandidates),
      );
      const blockedToastDelta = (await readWakeToastBlocks()) - blockedToastBefore;
      expect(blockedWakeQueries).toHaveLength(1);
      expect(blockedWakes).toHaveLength(180);
      expect(blockedWakes.map((w) => w.issueId).sort()).toEqual([...wakeIssueIds].sort());
      expect(blockedToastDelta).toBe(0);

      const blockedGenericPlan = await explainGenericPlanTree(singleConnDb, blockedWakeQueries[0]!);
      const blockedGenericBuffers =
        Number(blockedGenericPlan["Shared Hit Blocks"] ?? 0) + Number(blockedGenericPlan["Shared Read Blocks"] ?? 0);
      assertBucketRangeAndBitPlaneIndexPlan(blockedGenericPlan);
      expect(blockedGenericBuffers).toBeLessThan(500);

      // Verify recoveryActionId parity when an active wake also carries recoveryActionId.
      const recoveryActionId = randomUUID();
      const recoveryWakeId = randomUUID();
      await singleConnDb.insert(agentWakeupRequests).values({
        id: recoveryWakeId,
        companyId,
        agentId: workerId,
        source: "assignment",
        status: "queued",
        payload: { issueId: wakeIssueIds[0]!, recoveryActionId, blob: toastBlob36k },
      });
      const withRecovery = await loadSharedAttentionLivenessFacts(singleConnDb, companyId, {
        loadActiveChatEndpoints: false,
        loadReviewFacts: true,
      });
      expect(withRecovery.activeWakes.find((w) => w.id === recoveryWakeId)).toMatchObject({
        id: recoveryWakeId,
        issueId: wakeIssueIds[0]!,
        payloadIssueId: wakeIssueIds[0]!,
        recoveryActionId,
      });
    } finally {
      await singleConnDb.$client.end({ timeout: 1 });
    }
  });

  it("reads zero context_snapshot TOAST blocks on non-compact bound exhausted-run reads with positive TOAST control", async () => {
    const { companyId, workerId } = await seedCompany("EXR");
    const openIssueId = await insertIssue({ companyId, identifier: "EXR-1", title: "Open task", status: "in_progress" });
    const at = new Date("2026-07-15T12:00:00.000Z");
    const toastBlob64k = Array.from({ length: 16_000 }, (_, i) => ((i * 2654435761) >>> 0).toString(16).padStart(8, "0")).join("");
    const runIds = Array.from({ length: 12 }, () => randomUUID());

    await db.insert(heartbeatRuns).values(
      runIds.map((id, idx) => ({
        id, companyId, agentId: workerId, scopeKind: "issue" as const,
        issueId: idx % 2 === 0 ? openIssueId : null, nativeIssueId: idx % 2 === 1 ? openIssueId : null,
        status: "failed", error: `Failure ${idx}`, errorCode: "adapter_failed", resultJson: { stopReason: "error" },
        contextSnapshot: { issueId: openIssueId, aiConnection: { subscriptionId: "ignored-sub" }, blob: toastBlob64k },
        createdAt: new Date(at.getTime() + idx * 1_000), updatedAt: new Date(at.getTime() + idx * 1_000),
        finishedAt: new Date(at.getTime() + idx * 1_000),
      })),
    );
    await db.insert(heartbeatRunEvents).values(
      runIds.map((runId) => ({
        companyId, agentId: workerId, runId, seq: 1, eventType: "lifecycle",
        message: "Bounded retry exhausted after 4 scheduled attempts",
      })),
    );

    const singleConnDb = createDb(h.connectionString, { maxConnections: 1 });
    try {
      await singleConnDb.$client.unsafe("ANALYZE heartbeat_runs, heartbeat_run_events, issues, agents");
      const readRunsToastBlocks = async () => {
        await singleConnDb.$client.unsafe("SELECT pg_stat_force_next_flush()");
        await singleConnDb.$client.unsafe("SELECT pg_stat_clear_snapshot()");
        const rows = (await singleConnDb.$client.unsafe(
          `SELECT coalesce(sum(toast_blks_read + toast_blks_hit), 0)::int AS blocks
           FROM pg_statio_user_tables WHERE relname = 'heartbeat_runs'`,
        )) as Array<{ blocks: number }>;
        expect(rows).toHaveLength(1);
        return rows[0]!.blocks;
      };

      const toastBefore = await readRunsToastBlocks();
      const { result: compactRows } = await captureClientQueries(singleConnDb, () =>
        listAttentionExhaustedRuns(singleConnDb as unknown as Db, companyId, { excludeClosedIssues: true, compact: true }),
      );
      const { result: nonCompactRows, queries } = await captureClientQueries(singleConnDb, () =>
        listAttentionExhaustedRuns(singleConnDb as unknown as Db, companyId, { excludeClosedIssues: true, compact: false }),
      );
      const toastDelta = (await readRunsToastBlocks()) - toastBefore;

      expect(compactRows).toHaveLength(12);
      expect(nonCompactRows).toHaveLength(12);
      expect(nonCompactRows.every((r) => r.boundTaskId === openIssueId && r.account === null && !r.providerLimited)).toBe(true);
      expect(toastDelta).toBe(0);

      // Positive control: reading context_snapshot directly on this connection must increment TOAST block stats.
      const controlBefore = await readRunsToastBlocks();
      await singleConnDb.$client.unsafe(
        `SELECT count(*) FROM heartbeat_runs WHERE company_id = $1 AND (context_snapshot ->> 'blob') IS NOT NULL`,
        [companyId],
      );
      expect((await readRunsToastBlocks()) - controlBefore).toBeGreaterThan(0);

      const genericTree = await explainGenericPlanTree(singleConnDb, queries[0]!);
      const genericBuffers = Number(genericTree["Shared Hit Blocks"] ?? 0) + Number(genericTree["Shared Read Blocks"] ?? 0);
      expect(genericBuffers).toBeLessThan(200);

      const limitRunId = randomUUID();
      await singleConnDb.insert(heartbeatRuns).values({
        id: limitRunId, companyId, agentId: workerId, scopeKind: "issue", issueId: openIssueId,
        status: "failed", error: "Quota reached", errorCode: "native_provider_usage_limit",
        resultJson: { providerFailure: { category: "quota_exhausted", retryAt: "2099-03-01T00:00:00.000Z" } },
        contextSnapshot: { aiConnection: { connectionId: "conn-limit-1" }, blob: toastBlob64k },
        createdAt: new Date(at.getTime() + 99_000), updatedAt: new Date(at.getTime() + 99_000),
        finishedAt: new Date(at.getTime() + 99_000),
      });
      await singleConnDb.insert(heartbeatRunEvents).values({
        companyId, agentId: workerId, runId: limitRunId, seq: 1, eventType: "lifecycle",
        message: "Bounded retry exhausted after 4 scheduled attempts",
      });
      const withLimit = await listAttentionExhaustedRuns(singleConnDb as unknown as Db, companyId, {
        excludeClosedIssues: true, compact: false,
      });
      expect(withLimit.find((r) => r.id === limitRunId)).toMatchObject({
        providerLimited: true, providerRetryAt: "2099-03-01T00:00:00.000Z", account: "conn-limit-1",
      });
    } finally {
      await singleConnDb.$client.end({ timeout: 1 });
    }
  });
});
