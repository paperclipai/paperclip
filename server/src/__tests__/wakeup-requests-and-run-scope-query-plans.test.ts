import { randomUUID } from "node:crypto";
import { inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  agentWakeupRequests,
  applyPendingMigrations,
  companies,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRuns,
} from "@paperclipai/db";
import { createPostgresRunDispatchAdapter } from "../modules/run-dispatch/adapters/postgres.js";
import { agentService } from "../services/agents.js";
import { heartbeatService } from "../services/heartbeat.js";
import { createHeartbeatRunState } from "../services/heartbeat/run-state.js";
import { reconcileTaskChatRetryReceipts } from "../services/task-retry.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { captureClientQueries, explainGenericPlan, explainGenericPlanTree } from "./helpers/query-plan.js";

const externalDatabaseUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_WAKEUP_RUN_SCOPE_PLAN_TEST_DATABASE_URL");
const support = externalDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();

function totalSharedBuffers(plan: Record<string, unknown>): number {
  return Number(plan["Shared Hit Blocks"] ?? 0) + Number(plan["Shared Read Blocks"] ?? 0);
}

describe.skipIf(!support.supported)("wakeup requests and heartbeat_runs scope query plans", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    if (externalDatabaseUrl) await applyPendingMigrations(externalDatabaseUrl);
    database = externalDatabaseUrl
      ? { connectionString: externalDatabaseUrl, cleanup: async () => {} }
      : await startEmbeddedPostgresTestDatabase("wakeup-run-scope-plans-");
    db = createDb(database.connectionString, { maxConnections: 1, idleTimeoutSeconds: 0, maxLifetimeSeconds: 0 });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });

  it("uses indexed generic plans with zero Seq Scans and preserves parity across 20,000+ rows", async () => {
    const companyIds = Array.from({ length: 100 }, () => randomUUID());
    const companyId = companyIds[0]!;
    const agentIds = Array.from({ length: 200 }, (_, i) => ({
      id: randomUUID(),
      companyId: companyIds[i % companyIds.length]!,
      name: `Plan Agent ${i}`,
      adapterType: "paperclip_runner" as const,
    }));
    const agentId = agentIds[0]!.id;
    const dueRetryRunId = randomUUID();
    const futureRetryRunId = randomUUID();
    const startupCancelledRetryRunId = randomUUID();
    const runningRunId = randomUUID();
    const queuedRunId = randomUUID();
    const nativeWakeCandidateId = randomUUID();
    const existingDispatchWakeId = randomUUID();
    const taskRetryChatWakeId = randomUUID();
    const now = new Date();
    const pastDue = new Date(now.getTime() - 10_000);
    const futureDue = new Date(now.getTime() + 60_000);

    try {
      await db.insert(companies).values(
      companyIds.map((id, i) => ({
        id,
        name: `Plan Proof Co ${i}`,
        issuePrefix: `P${String(i).padStart(2, "0")}${id.slice(0, 4).toUpperCase()}`,
      })),
    );
    await db.insert(agents).values(agentIds);

    const companyIdArraySql = sql.raw(`ARRAY[${companyIds.map((id) => `'${id}'::uuid`).join(",")}]`);
    const agentIdArraySql = sql.raw(`ARRAY[${agentIds.map((a) => `'${a.id}'::uuid`).join(",")}]`);

    await db.execute(sql`
      INSERT INTO heartbeat_runs (
        id, company_id, agent_id, invocation_source, status, started_at, finished_at, created_at, updated_at
      )
      SELECT
        gen_random_uuid(),
        (${companyIdArraySql})[1 + (g % 100)],
        (${agentIdArraySql})[1 + (g % 200)],
        'assignment',
        'succeeded',
        now() - ((g + 100) || ' seconds')::interval,
        now() - ((g + 50) || ' seconds')::interval,
        now() - ((g + 100) || ' seconds')::interval,
        now() - ((g + 50) || ' seconds')::interval
      FROM generate_series(1, 20000) AS g
    `);

    await db.execute(sql`
      INSERT INTO agent_wakeup_requests (
        id, company_id, agent_id, source, reason, status, requested_by_actor_type, requested_by_actor_id,
        requested_at, finished_at, created_at, updated_at
      )
      SELECT
        gen_random_uuid(),
        CASE WHEN g <= 10000 THEN ${companyId}::uuid ELSE (${companyIdArraySql})[1 + (g % 100)] END,
        CASE WHEN g <= 10000 THEN ${agentId}::uuid ELSE (${agentIdArraySql})[1 + (g % 200)] END,
        'assignment',
        'issue_assigned',
        'completed',
        'system',
        'historical-worker',
        now() - ((g + 10) || ' seconds')::interval,
        now() - ((g + 5) || ' seconds')::interval,
        now() - ((g + 10) || ' seconds')::interval,
        now() - ((g + 5) || ' seconds')::interval
      FROM generate_series(1, 20000) AS g
    `);

    await db.insert(heartbeatRuns).values([
      {
        id: dueRetryRunId,
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "scheduled_retry",
        scheduledRetryAt: pastDue,
        createdAt: pastDue,
      },
      {
        id: futureRetryRunId,
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "scheduled_retry",
        scheduledRetryAt: futureDue,
        createdAt: now,
      },
      {
        id: startupCancelledRetryRunId,
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "scheduled_retry",
        scheduledRetryAt: pastDue,
        resultJson: { startupCancellation: { reason: "stopped" } },
        createdAt: pastDue,
      },
      {
        id: runningRunId,
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "running",
        startedAt: now,
        createdAt: now,
      },
      {
        id: queuedRunId,
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "queued",
        createdAt: now,
      },
    ]);

    const dispatchActorId = `native-status-wake-dispatch:${nativeWakeCandidateId}`;
    await db.insert(agentWakeupRequests).values([
      {
        id: nativeWakeCandidateId,
        companyId,
        agentId,
        source: "automation",
        reason: "native_status_decision",
        status: "queued",
        requestedByActorType: "system",
        requestedByActorId: "native-status-committer",
        requestedAt: pastDue,
      },
      {
        id: existingDispatchWakeId,
        companyId,
        agentId,
        source: "automation",
        reason: "issue_rewake_throttled",
        status: "skipped",
        requestedByActorType: "system",
        requestedByActorId: dispatchActorId,
        payload: { heartbeatSkip: { nextAllowedAt: futureDue.toISOString() } },
        requestedAt: new Date(now.getTime() - 500_000_000),
      },
      {
        id: taskRetryChatWakeId,
        companyId,
        agentId,
        source: "on_demand",
        reason: "task_retry",
        status: "deferred_issue_execution",
        requestedByActorType: "user",
        requestedByActorId: "user-1",
        payload: { issueId: randomUUID(), taskRetry: { schema: "paperclip.task-retry.v1", chatActionId: randomUUID() } },
        requestedAt: pastDue,
      },
    ]);

    await db.execute(sql`VACUUM ANALYZE heartbeat_runs`);
    await db.execute(sql`VACUUM ANALYZE agent_wakeup_requests`);

    const runDispatch = createPostgresRunDispatchAdapter(db);
    const runState = createHeartbeatRunState(db);
    const agentsSvc = agentService(db);
    const heartbeat = heartbeatService(db);

    const dueRetriesCaptured = await captureClientQueries(db, () =>
      runDispatch.listDueRetries({ now, cutoff: null, limit: 25 }),
    );
    expect(dueRetriesCaptured.result).toEqual([
      {
        runId: dueRetryRunId,
        companyId,
        agentId,
        scheduledRetryAt: pastDue,
        scheduledRetryReason: null,
      },
    ]);
    const dueRetriesQuery = dueRetriesCaptured.queries.find((q) => q.query.includes('from "heartbeat_runs"'));
    expect(dueRetriesQuery).toBeDefined();
    const dueRetriesTree = await explainGenericPlanTree(db, dueRetriesQuery!);
    const dueRetriesNodes = await explainGenericPlan(db, dueRetriesQuery!);

    const nextRetryCaptured = await captureClientQueries(db, () =>
      runDispatch.nextScheduledRetryAt({ cutoff: null }),
    );
    expect(nextRetryCaptured.result).toBe(pastDue.getTime());
    const nextRetryQuery = nextRetryCaptured.queries.find((q) => q.query.includes('from "heartbeat_runs"'));
    expect(nextRetryQuery).toBeDefined();
    const nextRetryTree = await explainGenericPlanTree(db, nextRetryQuery!);
    const nextRetryNodes = await explainGenericPlan(db, nextRetryQuery!);

    const activeRunCaptured = await captureClientQueries(db, () => runState.getActiveRunForAgent(agentId));
    expect(activeRunCaptured.result?.id).toBe(runningRunId);
    const activeRunQuery = activeRunCaptured.queries.find((q) => q.query.includes('from "heartbeat_runs"'));
    expect(activeRunQuery).toBeDefined();
    const activeRunTree = await explainGenericPlanTree(db, activeRunQuery!);
    const activeRunNodes = await explainGenericPlan(db, activeRunQuery!);

    const runningForAgentCaptured = await captureClientQueries(db, () => agentsSvc.runningForAgent(agentId));
    expect(runningForAgentCaptured.result.map((r) => r.id).sort()).toEqual([queuedRunId, runningRunId].sort());
    const runningForAgentQuery = runningForAgentCaptured.queries.find((q) => q.query.includes('from "heartbeat_runs"'));
    expect(runningForAgentQuery).toBeDefined();
    const runningForAgentTree = await explainGenericPlanTree(db, runningForAgentQuery!);
    const runningForAgentNodes = await explainGenericPlan(db, runningForAgentQuery!);

    const taskChatCaptured = await captureClientQueries(db, () =>
      reconcileTaskChatRetryReceipts(db, { settleOnly: true }),
    );
    const taskChatQuery = taskChatCaptured.queries.find((q) =>
      q.query.includes('from "agent_wakeup_requests"') && q.query.includes("taskRetry"),
    );
    expect(taskChatQuery).toBeDefined();
    const taskChatTree = await explainGenericPlanTree(db, taskChatQuery!);
    const taskChatNodes = await explainGenericPlan(db, taskChatQuery!);

    const nativeWakeCaptured = await captureClientQueries(db, () =>
      heartbeat.dispatchPendingNativeStatusWakeups({ limit: 50 }),
    );
    expect(nativeWakeCaptured.result.deferred).toBeGreaterThanOrEqual(1);
    const nativeCandidatesQuery = nativeWakeCaptured.queries.find((q) =>
      q.query.includes('from "agent_wakeup_requests"') && q.query.includes('"run_id" is null'),
    );
    const existingDispatchQuery = nativeWakeCaptured.queries.find((q) =>
      q.query.includes('from "agent_wakeup_requests"') && q.query.includes('order by "agent_wakeup_requests"."requested_at" desc'),
    );
    expect(nativeCandidatesQuery).toBeDefined();
    expect(existingDispatchQuery).toBeDefined();
    const nativeCandidatesTree = await explainGenericPlanTree(db, nativeCandidatesQuery!);
    const nativeCandidatesNodes = await explainGenericPlan(db, nativeCandidatesQuery!);
    const existingDispatchTree = await explainGenericPlanTree(db, existingDispatchQuery!);
    const existingDispatchNodes = await explainGenericPlan(db, existingDispatchQuery!);

    expect(dueRetriesNodes.some((n) => n.type === "Seq Scan")).toBe(false);
    expect(dueRetriesNodes.some((n) => n.index === "heartbeat_runs_scheduled_retry_due_idx")).toBe(true);
    expect(dueRetriesQuery!.query).not.toContain('"context_snapshot"');
    expect(totalSharedBuffers(dueRetriesTree)).toBeLessThan(15);

    expect(nextRetryNodes.some((n) => n.type === "Seq Scan")).toBe(false);
    expect(nextRetryNodes.some((n) => n.index === "heartbeat_runs_scheduled_retry_due_idx")).toBe(true);
    expect(totalSharedBuffers(nextRetryTree)).toBeLessThan(15);

    expect(activeRunNodes.some((n) => n.type === "Seq Scan")).toBe(false);
    expect(activeRunNodes.some((n) => n.index === "heartbeat_runs_agent_active_status_idx")).toBe(true);
    expect(totalSharedBuffers(activeRunTree)).toBeLessThan(15);

    expect(runningForAgentNodes.some((n) => n.type === "Seq Scan")).toBe(false);
    expect(runningForAgentNodes.some((n) => n.index === "heartbeat_runs_agent_active_status_idx")).toBe(true);
    expect(totalSharedBuffers(runningForAgentTree)).toBeLessThan(15);

    expect(taskChatNodes.some((n) => n.type === "Seq Scan")).toBe(false);
    expect(taskChatNodes.some((n) => n.index === "agent_wakeup_requests_active_status_idx")).toBe(true);
    expect(totalSharedBuffers(taskChatTree)).toBeLessThan(15);

    expect(nativeCandidatesNodes.some((n) => n.type === "Seq Scan")).toBe(false);
    expect(nativeCandidatesNodes.some((n) => n.index === "agent_wakeup_requests_active_status_idx")).toBe(true);
    expect(totalSharedBuffers(nativeCandidatesTree)).toBeLessThan(15);

    expect(existingDispatchNodes.some((n) => n.type === "Seq Scan")).toBe(false);
    expect(existingDispatchNodes.some((n) => n.index === "agent_wakeup_requests_company_system_dispatch_actor_idx")).toBe(true);
    expect(totalSharedBuffers(existingDispatchTree)).toBeLessThan(15);
    } finally {
      await db.delete(heartbeatRuns).where(inArray(heartbeatRuns.companyId, companyIds));
      await db.delete(agentWakeupRequests).where(inArray(agentWakeupRequests.companyId, companyIds));
      await db.delete(agents).where(inArray(agents.companyId, companyIds));
      await db.delete(companies).where(inArray(companies.id, companyIds));
    }
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
});
