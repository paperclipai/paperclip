import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  companies,
  createDb,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import {
  preparedRunInteractionDeliveryDenied,
  recheckQueuedRunInteractions,
} from "../services/agent-interaction-delivery.js";
import { heartbeatService } from "../services/heartbeat.js";
import { findExistingRunLivenessContinuationWake } from "../services/recovery/run-liveness-continuations.js";
import { OWNABLE_KINDS } from "../services/recovery/ownership-registry.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

vi.setConfig({ testTimeout: 90_000 });

type TableScanStats = {
  seqScan: number;
  seqTupRead: number;
  idxScan: number;
  idxTupFetch: number;
};

describe("agent_wakeup_requests scan performance", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let companyId: string;
  let agentId: string;
  let issueId: string;
  let targetRunId: string;
  let targetWakeId: string;

  async function readWakeupStats(): Promise<TableScanStats> {
    // Force backend stats flush on the single pooled connection, then clear local stats snapshot.
    await db.execute(sql`select pg_stat_force_next_flush()`);
    await db.execute(sql`select pg_stat_clear_snapshot()`);
    const rows = await db.execute<{
      seq_scan: string | number;
      seq_tup_read: string | number;
      idx_scan: string | number;
      idx_tup_fetch: string | number;
    }>(sql`
      select seq_scan, seq_tup_read, idx_scan, idx_tup_fetch
      from pg_stat_user_tables
      where relname = 'agent_wakeup_requests'
    `);
    const row = rows[0];
    return {
      seqScan: Number(row?.seq_scan ?? 0),
      seqTupRead: Number(row?.seq_tup_read ?? 0),
      idxScan: Number(row?.idx_scan ?? 0),
      idxTupFetch: Number(row?.idx_tup_fetch ?? 0),
    };
  }

  async function measureScans<T>(_label: string, fn: () => Promise<T>): Promise<{ result: T; delta: TableScanStats }> {
    const before = await readWakeupStats();
    const result = await fn();
    const after = await readWakeupStats();
    const delta = {
      seqScan: after.seqScan - before.seqScan,
      seqTupRead: after.seqTupRead - before.seqTupRead,
      idxScan: after.idxScan - before.idxScan,
      idxTupFetch: after.idxTupFetch - before.idxTupFetch,
    };
    return { result, delta };
  }

  beforeAll(async () => {
    process.env.DATABASE_POOL_MAX = "1";
    process.env.DATABASE_PREPARED_STATEMENTS = "true";
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-wakeup-scan-perf-");
    db = createDb(tempDb.connectionString);

    companyId = randomUUID();
    agentId = randomUUID();
    issueId = randomUUID();
    targetRunId = randomUUID();
    targetWakeId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Scan Perf Co",
      issuePrefix: "SPF",
      status: "active",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Perf Agent",
      status: "idle",
      adapterType: "claude_local",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Perf test issue",
      status: "in_progress",
      assigneeAgentId: agentId,
    });

    // Seed 1,500 historical wakeup requests for the same (company, agent) with realistic ~900B payloads
    // to match staging's hot-company shape.
    const padding = "x".repeat(700);
    const batchSize = 300;
    for (let batch = 0; batch < 5; batch++) {
      const rows = Array.from({ length: batchSize }, (_, idx) => {
        const n = batch * batchSize + idx;
        return {
          id: randomUUID(),
          companyId,
          agentId,
          source: "automation",
          reason: "issue_status_changed",
          status: n % 3 === 0 ? "coalesced" : "completed",
          requestedByActorType: "system",
          requestedByActorId: "native-status-committer",
          idempotencyKey: `native-status:hist-${n}:continuation`,
          payload: {
            issueId: randomUUID(),
            padding,
            seq: n,
          },
          finishedAt: new Date(Date.now() - 60_000 - n * 1000),
        };
      });
      await db.insert(agentWakeupRequests).values(rows);
    }

    // Insert one target queued run + its primary wake
    await db.insert(agentWakeupRequests).values({
      id: targetWakeId,
      companyId,
      agentId,
      source: "assignment",
      reason: "issue_assigned",
      status: "queued",
      requestedByActorType: "user",
      requestedByActorId: "user-1",
      idempotencyKey: `native-status:${targetWakeId}:continuation`,
      payload: { issueId },
    });
    await db.insert(heartbeatRuns).values({
      id: targetRunId,
      companyId,
      agentId,
      invocationSource: "assignment",
      status: "queued",
      wakeupRequestId: targetWakeId,
      contextSnapshot: { issueId, wakeReason: "issue_assigned" },
    });
    await db.execute(sql`update agent_wakeup_requests set run_id = ${targetRunId}::uuid where id = ${targetWakeId}::uuid`);
    await db.execute(sql`analyze agent_wakeup_requests`);
    // Simulate a warm server where prepared statements have switched to generic plans.
    await db.execute(sql`set plan_cache_mode = force_generic_plan`);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("looks up (company_id, idempotency_key) via partial composite index without scanning company history", async () => {
    const key = `native-status:${targetWakeId}:continuation`;
    const explainRows = await db.execute<{ "QUERY PLAN": Array<{ Plan: Record<string, unknown> }> }>(sql`
      explain (analyze, buffers, format json)
      select id, status from agent_wakeup_requests
      where company_id = ${companyId}::uuid
        and idempotency_key = ${key}
      limit 1
    `);
    const planText = JSON.stringify(explainRows[0]?.["QUERY PLAN"] ?? []);
    expect(planText).toContain("agent_wakeup_requests_company_idempotency_key_idx");

    const { result, delta } = await measureScans("idempotency_key", () =>
      findExistingRunLivenessContinuationWake(db, {
        companyId,
        idempotencyKey: key,
      }),
    );

    expect(result?.id).toBe(targetWakeId);
    expect(delta.seqScan).toBe(0);
    expect(delta.seqTupRead + delta.idxTupFetch).toBeLessThanOrEqual(5);
  });

  it("lists claimed and deferred wakeups in ownership-registry without Seq Scans", async () => {
    const claimedKind = OWNABLE_KINDS.find((k) => k.id === "wake_request_claimed")!;
    const deferredKind = OWNABLE_KINDS.find((k) => k.id === "wake_request_deferred")!;

    const claimed = await measureScans("ownership.wake_request_claimed", () => claimedKind.listInProgress!(db, 50, 0));
    const deferred = await measureScans("ownership.wake_request_deferred", () => deferredKind.listInProgress!(db, 50, 0));

    expect(claimed.delta.seqScan).toBe(0);
    expect(claimed.delta.seqTupRead + claimed.delta.idxTupFetch).toBeLessThanOrEqual(5);
    expect(deferred.delta.seqScan).toBe(0);
    expect(deferred.delta.seqTupRead + deferred.delta.idxTupFetch).toBeLessThanOrEqual(5);
  });

  it("recheckQueuedRunInteractions and preparedRunInteractionDeliveryDenied do not scan agent wakeup history", async () => {
    const [run] = await db
      .select()
      .from(heartbeatRuns)
      .where(sql`${heartbeatRuns.id} = ${targetRunId}::uuid`);

    const recheck = await measureScans("recheckQueuedRunInteractions", () => recheckQueuedRunInteractions(db, run!));
    expect(recheck.result.denied).toBe(false);
    expect(recheck.delta.seqScan).toBe(0);
    expect(recheck.delta.seqTupRead + recheck.delta.idxTupFetch).toBeLessThanOrEqual(10);

    const prepared = await measureScans("preparedRunInteractionDeliveryDenied", () => preparedRunInteractionDeliveryDenied(db, run!));
    expect(prepared.result).toBe(false);
    expect(prepared.delta.seqScan).toBe(0);
    expect(prepared.delta.seqTupRead + prepared.delta.idxTupFetch).toBeLessThanOrEqual(10);
  });

  it("resumeDeferredExecutionReceipts (unscoped and scoped) avoids Seq Scans and fanout", async () => {
    const heartbeat = heartbeatService(db);

    const unscoped = await measureScans("resumeDeferredExecutionReceipts(unscoped)", () => heartbeat.resumeDeferredExecutionReceipts());
    expect(unscoped.delta.seqScan).toBe(0);
    expect(unscoped.delta.seqTupRead + unscoped.delta.idxTupFetch).toBeLessThanOrEqual(20);

    // Scoped call for a non-deferred receipt should short-circuit on 1 PK lookup
    const scoped = await measureScans("resumeDeferredExecutionReceipts(scoped)", () =>
      heartbeat.resumeDeferredExecutionReceipts({ companyId, requestId: targetWakeId }),
    );
    expect(scoped.delta.seqScan).toBe(0);
    expect(scoped.delta.idxScan).toBeLessThanOrEqual(2);
    expect(scoped.delta.seqTupRead + scoped.delta.idxTupFetch).toBeLessThanOrEqual(5);
  });
});
