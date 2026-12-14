import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
import {
  nextAbandonedNativeOwnerReleaseAt,
  releaseAbandonedNativeOwners,
  resetAbandonedNativeOwnerReleaseForTests,
} from "./native-failed-run-owner-release.js";

async function explainGenericPlan(
  client: ReturnType<typeof createDb>["$client"],
  queryText: string,
  params: unknown[],
): Promise<string> {
  const prepName = `plan_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  await client.unsafe("SET plan_cache_mode = 'force_generic_plan'");
  await client.unsafe(`PREPARE ${prepName} AS ${queryText}`);
  try {
    const paramList = params
      .map((p) => {
        if (p === null) return "NULL";
        if (p instanceof Date) return `'${p.toISOString()}'::timestamptz`;
        if (typeof p === "number") return `${p}`;
        return `'${String(p).replaceAll("'", "''")}'`;
      })
      .join(", ");
    const execSql = params.length
      ? `EXPLAIN (ANALYZE, BUFFERS) EXECUTE ${prepName}(${paramList})`
      : `EXPLAIN (ANALYZE, BUFFERS) EXECUTE ${prepName}`;
    const rows = await client.unsafe(execSql);
    return rows.map((row: Record<string, unknown>) => String(row["QUERY PLAN"] ?? "")).join("\n");
  } finally {
    await client.unsafe(`DEALLOCATE ${prepName}`);
  }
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

  it("uses native_run_finalizations_observed_lease_idx under force_generic_plan for abandoned owner queries", async () => {
    const plan = await explainGenericPlan(
      db.$client,
      `
      SELECT "native_run_finalizations"."lease_expires_at"
      FROM "native_run_finalizations"
      INNER JOIN "heartbeat_runs"
        ON ("heartbeat_runs"."id" = "native_run_finalizations"."run_id"
          AND "heartbeat_runs"."company_id" = "native_run_finalizations"."company_id")
      WHERE ("heartbeat_runs"."runtime_mode" = $1
        AND "heartbeat_runs"."status" IN ($2, $3, $4)
        AND "native_run_finalizations"."phase" = 'observed'
        AND "native_run_finalizations"."result_id" IS NULL
        AND "native_run_finalizations"."lease_owner" IS NOT NULL
        AND "native_run_finalizations"."lease_expires_at" IS NOT NULL)
      ORDER BY "native_run_finalizations"."lease_expires_at" ASC
      LIMIT 1
      `,
      ["native", "failed", "timed_out", "interrupted"],
    );

    expect(plan).toContain("native_run_finalizations_observed_lease_idx");
    expect(plan).not.toContain("Seq Scan on native_run_finalizations");

    const nextAt = await nextAbandonedNativeOwnerReleaseAt(db);
    expect(nextAt?.getTime()).toBe(past.getTime());

    const released = await releaseAbandonedNativeOwners(db, now, 50);
    expect(released).toBe(5);
    expect(await nextAbandonedNativeOwnerReleaseAt(db)).toBeNull();
  });

  it("uses native_run_finalizations_retryable_failure_idx under force_generic_plan for live-recovery native query", async () => {
    const plan = await explainGenericPlan(
      db.$client,
      `
      SELECT "native_run_finalizations"."run_id", "native_run_finalizations"."company_id",
             "native_run_finalizations"."next_attempt_at", "native_run_finalizations"."lease_expires_at"
      FROM "native_run_finalizations"
      INNER JOIN "heartbeat_runs"
        ON ("heartbeat_runs"."id" = "native_run_finalizations"."run_id"
          AND "heartbeat_runs"."company_id" = "native_run_finalizations"."company_id")
      WHERE ("native_run_finalizations"."phase" = 'retryable_failure'
        AND "native_run_finalizations"."result_id" IS NULL
        AND "heartbeat_runs"."runtime_mode" = $1
        AND "heartbeat_runs"."status" IN ($2, $3)
        AND "heartbeat_runs"."runner_profile_json"->'legacyWorkspaceRecoveryMigration' IS NULL
        AND "heartbeat_runs"."context_snapshot"->'nativeQuestionCancellation' IS NULL)
      ORDER BY "native_run_finalizations"."run_id" ASC
      LIMIT 100
      `,
      ["native", "running", "failed"],
    );

    expect(plan).toContain("native_run_finalizations_retryable_failure_idx");
    expect(plan).not.toContain("Seq Scan on native_run_finalizations");
    expect(plan).not.toContain("Seq Scan on heartbeat_runs");
  });

  it("uses heartbeat_runs_native_question_cancellation_idx under force_generic_plan for live-recovery question query", async () => {
    const plan = await explainGenericPlan(
      db.$client,
      `
      SELECT "heartbeat_runs"."id", "heartbeat_runs"."company_id"
      FROM "heartbeat_runs"
      WHERE ("heartbeat_runs"."context_snapshot"->'nativeQuestionCancellation' IS NOT NULL
        AND "heartbeat_runs"."status" IN ('queued', 'running', 'scheduled_retry', 'failed')
        AND ("heartbeat_runs"."status" IN ($1, $2, $3)
          OR ("heartbeat_runs"."runtime_mode" = 'native' AND "heartbeat_runs"."status" = 'failed'
            AND exists (select 1 from "native_run_finalizations"
              where "native_run_finalizations"."run_id" = "heartbeat_runs"."id"
                and "native_run_finalizations"."company_id" = "heartbeat_runs"."company_id"
                and "native_run_finalizations"."issue_id" = "heartbeat_runs"."native_issue_id"
                and "native_run_finalizations"."phase" = 'retryable_failure'
                and "native_run_finalizations"."result_id" is null))))
      ORDER BY "heartbeat_runs"."id" ASC
      LIMIT 100
      `,
      ["queued", "running", "scheduled_retry"],
    );

    expect(plan).toContain("heartbeat_runs_native_question_cancellation_idx");
    expect(plan).not.toContain("Seq Scan on heartbeat_runs");
    expect(plan).not.toContain("Merge Left Join");
  });
});
