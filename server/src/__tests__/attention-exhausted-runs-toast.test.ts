import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import {
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  type Db,
} from "@paperclipai/db";
import { listAttentionExhaustedRuns } from "../services/attention-exhausted-runs.js";
import {
  createAttentionServiceHarness,
  describeAttentionEmbeddedPostgres,
} from "./helpers/attention-service-harness.js";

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
        createdAt: at,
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
    expect(mixedRows.map((row) => row.id).sort()).toEqual(
      [boundRunId, nativeRunId, legacyOpenRunId, legacyTaskRunId, legacyEmptyShadowRunId, unkeyedRunId].sort(),
    );
  });
});
