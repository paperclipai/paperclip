import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRuns,
  issues,
  nativeRunFinalizations,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import type { createDeliveryWorkCoordinator } from "../delivery-work-coordinator.js";
import { DELIVERY_QUEUES, type DeliveryQueue } from "../delivery-work-notifications.js";
import { registerLiveRecoveryWork } from "../heartbeat/live-recovery-work.js";
import {
  nextAbandonedNativeOwnerReleaseAt,
  releaseAbandonedNativeOwners,
  resetAbandonedNativeOwnerReleaseForTests,
} from "./native-failed-run-owner-release.js";

type CapturedQuery = { query: string; params: unknown[] };

function formatParam(p: unknown): string {
  if (p === null || p === undefined) return "NULL";
  if (p instanceof Date) return `'${p.toISOString()}'::timestamptz`;
  if (typeof p === "number" || typeof p === "boolean") return String(p);
  return `'${String(p).replaceAll("'", "''")}'`;
}

async function explainGenericPlan(
  client: ReturnType<typeof createDb>["$client"],
  queryText: string,
  params: unknown[],
): Promise<string> {
  const prepName = `plan_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  await client.unsafe("SET plan_cache_mode = 'force_generic_plan'");
  await client.unsafe(`PREPARE ${prepName} AS ${queryText}`);
  try {
    const paramList = params.map(formatParam).join(", ");
    const execSql = params.length
      ? `EXPLAIN (ANALYZE, BUFFERS) EXECUTE ${prepName}(${paramList})`
      : `EXPLAIN (ANALYZE, BUFFERS) EXECUTE ${prepName}`;
    const rows = await client.unsafe(execSql);
    return rows.map((row: Record<string, unknown>) => String(row["QUERY PLAN"] ?? "")).join("\n");
  } finally {
    await client.unsafe(`DEALLOCATE ${prepName}`);
  }
}

async function captureQueries(
  client: ReturnType<typeof createDb>["$client"],
  fn: () => Promise<unknown>,
): Promise<CapturedQuery[]> {
  const captured: CapturedQuery[] = [];
  const original = client.unsafe.bind(client);
  const spy = vi.spyOn(client, "unsafe").mockImplementation(((query: string, params?: unknown[], options?: unknown) => {
    captured.push({ query, params: Array.isArray(params) ? [...params] : [] });
    return original(query, params as never, options as never);
  }) as typeof client.unsafe);
  try {
    await fn();
  } finally {
    spy.mockRestore();
  }
  return captured;
}

describe("native_run_finalizations and live-recovery partial index plans", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  let companyId: string;
  let agentId: string;
  let issueId: string;
  const now = new Date();
  const past = new Date(now.getTime() - 120_000);
  const future = new Date(now.getTime() + 120_000);

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-finalizations-idx-");
    db = createDb(temporary.connectionString, { maxConnections: 4, idleTimeoutSeconds: 0, maxLifetimeSeconds: 0 });
    companyId = randomUUID();
    agentId = randomUUID();
    issueId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Index Perf",
      issuePrefix: `IP${companyId.slice(0, 6)}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Perf Agent",
      status: "idle",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { enabled: true, intervalSec: 0, wakeOnDemand: true } },
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Perf Issue",
      status: "in_progress",
      assigneeAgentId: agentId,
    });

    await db.$client.unsafe(`
      WITH gs AS (SELECT generate_series(1, 3000) AS n),
      runs AS (
        INSERT INTO heartbeat_runs (
          id, company_id, agent_id, scope_kind, issue_id, native_issue_id,
          status, runtime_mode, native_phase, created_at, updated_at, finished_at,
          context_snapshot, result_json, runner_profile_json
        )
        SELECT
          gen_random_uuid(),
          '${companyId}'::uuid,
          '${agentId}'::uuid,
          'issue',
          '${issueId}'::uuid,
          '${issueId}'::uuid,
          CASE
            WHEN n <= 2000 THEN 'succeeded'
            WHEN n <= 2950 THEN 'failed'
            WHEN n <= 2985 THEN 'cancelled'
            WHEN n <= 2995 THEN 'running'
            ELSE 'failed'
          END,
          'native',
          CASE
            WHEN n <= 2000 THEN 'applied'
            WHEN n <= 2985 THEN 'terminal_failure'
            ELSE 'observed'
          END,
          now() - (n || ' seconds')::interval,
          now() - (n || ' seconds')::interval,
          CASE WHEN n <= 2985 OR n > 2995 THEN now() - (n || ' seconds')::interval ELSE NULL END,
          CASE
            WHEN n BETWEEN 2951 AND 2985 THEN '{"nativeQuestionCancellation":{"reason":"answered"}}'::jsonb
            WHEN n IN (2994, 2995) THEN '{"nativeQuestionCancellation":{"reason":"pending"}}'::jsonb
            ELSE '{}'::jsonb
          END,
          '{}'::jsonb,
          '{}'::jsonb
        FROM gs
        RETURNING id, status, native_phase, created_at
      )
      INSERT INTO native_run_finalizations (
        run_id, company_id, issue_id, phase, attempt, lease_owner, lease_expires_at,
        controller_boot_id, controller_pid, controller_host_hash, created_at, updated_at
      )
      SELECT
        id,
        '${companyId}'::uuid,
        '${issueId}'::uuid,
        CASE
          WHEN status = 'succeeded' THEN 'applied'
          WHEN native_phase = 'observed' THEN 'observed'
          ELSE 'terminal_failure'
        END,
        1,
        CASE WHEN native_phase = 'observed' THEN 'native-exec:' || id::text ELSE NULL END,
        CASE
          WHEN status = 'running' THEN '${future.toISOString()}'::timestamptz
          WHEN native_phase = 'observed' THEN '${past.toISOString()}'::timestamptz
          ELSE NULL
        END,
        'foreign-boot',
        99999,
        'foreign-host',
        created_at,
        created_at
      FROM runs
    `);

    const [retryRun] = await db.insert(heartbeatRuns).values({
      companyId,
      agentId,
      scopeKind: "issue",
      issueId,
      nativeIssueId: issueId,
      status: "failed",
      runtimeMode: "native",
      nativePhase: "retryable_failure",
      contextSnapshot: {},
      resultJson: {},
      runnerProfileJson: {},
    }).returning();
    await db.insert(nativeRunFinalizations).values({
      runId: retryRun!.id,
      companyId,
      issueId,
      phase: "retryable_failure",
      attempt: 1,
      nextAttemptAt: future,
      leaseExpiresAt: past,
    });

    await db.$client.unsafe("VACUUM ANALYZE heartbeat_runs");
    await db.$client.unsafe("VACUUM ANALYZE native_run_finalizations");
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    resetAbandonedNativeOwnerReleaseForTests();
    await db?.$client.end({ timeout: 1 });
    await temporary?.cleanup();
  });

  it("explains production abandoned-owner queries using native_run_finalizations_observed_lease_idx", async () => {
    let nextAt: Date | null = null;
    const deadlineQueries = await captureQueries(db.$client, async () => {
      nextAt = await nextAbandonedNativeOwnerReleaseAt(db);
    });
    expect(nextAt).toBeInstanceOf(Date);
    expect(nextAt!.getTime()).toBe(past.getTime());

    const leaseQueries = deadlineQueries.filter((entry) => entry.query.includes('"native_run_finalizations"'));
    expect(leaseQueries).toHaveLength(3);
    for (const entry of leaseQueries) {
      const plan = await explainGenericPlan(db.$client, entry.query, entry.params);
      expect(plan).toContain("native_run_finalizations_observed_lease_idx");
      expect(plan).not.toContain("Seq Scan on native_run_finalizations");
    }

    let released = 0;
    const releaseQueries = await captureQueries(db.$client, async () => {
      released = await releaseAbandonedNativeOwners(db, now, 50);
    });
    expect(released).toBe(5);
    expect(await nextAbandonedNativeOwnerReleaseAt(db)).toBeNull();

    const pageQuery = releaseQueries.find((entry) =>
      entry.query.includes('order by "native_run_finalizations"."run_id" asc'),
    );
    expect(pageQuery).toBeDefined();
    const pagePlan = await explainGenericPlan(db.$client, pageQuery!.query, pageQuery!.params);
    expect(pagePlan).toContain("native_run_finalizations_observed_lease_idx");
    expect(pagePlan).not.toContain("Seq Scan on native_run_finalizations");
  });

  it("explains production live-recovery queries using partial indexes without historical scans", async () => {
    const tasks = new Map<DeliveryQueue, { run: (signal: AbortSignal) => Promise<void> }>();
    const coordinator = {
      register(queue: DeliveryQueue, task: { run: (signal: AbortSignal) => Promise<void> }) {
        tasks.set(queue, task);
        return {
          invalidate() {},
          async stop() {},
          wake() {},
        };
      },
    } as unknown as ReturnType<typeof createDeliveryWorkCoordinator>;

    const handle = registerLiveRecoveryWork(
      db,
      coordinator,
      {
        native: async () => null,
        question: async () => null,
        active: async () => null,
        settled: async () => null,
        orphanLease: async () => null,
        shutdown: async () => null,
        agent: async () => null,
        enabled: async () => true,
      },
      () => true,
    );

    try {
      const controller = new AbortController();

      const nativeQueries = await captureQueries(db.$client, () =>
        tasks.get(DELIVERY_QUEUES.nativeProcessSessions)!.run(controller.signal),
      );
      const nativeQuery = nativeQueries.find((entry) => entry.query.includes("'retryable_failure'"));
      expect(nativeQuery).toBeDefined();
      const nativePlan = await explainGenericPlan(db.$client, nativeQuery!.query, nativeQuery!.params);
      expect(nativePlan).toContain("native_run_finalizations_retryable_failure_idx");
      expect(nativePlan).not.toContain("Seq Scan on native_run_finalizations");
      expect(nativePlan).not.toContain("Seq Scan on heartbeat_runs");

      const questionQueries = await captureQueries(db.$client, () =>
        tasks.get(DELIVERY_QUEUES.nativeQuestionCancellations)!.run(controller.signal),
      );
      const questionQuery = questionQueries.find((entry) => entry.query.includes("nativeQuestionCancellation"));
      expect(questionQuery).toBeDefined();
      const questionPlan = await explainGenericPlan(db.$client, questionQuery!.query, questionQuery!.params);
      expect(questionPlan).toContain("heartbeat_runs_native_question_cancellation_idx");
      expect(questionPlan).not.toContain("Seq Scan on heartbeat_runs");
      expect(questionPlan).not.toContain("Merge Left Join");

      const activeQueries = await captureQueries(db.$client, () =>
        tasks.get(DELIVERY_QUEUES.activeExecutionRecovery)!.run(controller.signal),
      );
      const activeQuery = activeQueries.find((entry) => entry.query.includes("= 'running'"));
      expect(activeQuery).toBeDefined();
      expect(activeQuery!.query).not.toContain("native_run_finalizations");
      const activePlan = await explainGenericPlan(db.$client, activeQuery!.query, activeQuery!.params);
      expect(activePlan).not.toContain("Seq Scan on heartbeat_runs");
      expect(activePlan).not.toContain("native_run_finalizations");
    } finally {
      await handle.stop();
    }
  });
});
