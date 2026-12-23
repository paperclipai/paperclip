import { randomUUID } from "node:crypto";
import { and, eq, lte, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  issueRecoveryActions,
  issues,
  sandboxCreationOperations,
} from "@paperclipai/db";
import { nextEnvironmentCleanupAt, recoverableSandboxCreationCondition } from "../services/environment-cleanup-state.js";
import { issueRecoveryActionService } from "../services/issue-recovery-actions.js";
import { nextNativeInterruptionCheckAt } from "../services/native-interruption-continuation.js";
import {
  deliverPendingRecoveryWakes,
  deliverPendingRecoveryWakesForKinds,
  invalidatePendingRecoveryWakeCache,
  REHOME_RECOVERY_WAKE,
  rehomeStrandedLegacyWorkspaceTasks,
} from "../services/recovery/legacy-workspace-rehome.js";
import { OWNABLE_KINDS } from "../services/recovery/ownership-registry.js";
import {
  continueTasksAfterWorkspaceWriterReleased,
  RELEASED_WRITER_RECOVERY_WAKE,
} from "../services/recovery/released-writer-escalation.js";
import { adoptHistoricalWorkspaceRecoveries } from "../services/workspace-recovery-backfill.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { captureClientQueries, explainGenericPlan } from "./helpers/query-plan.js";

vi.setConfig({ testTimeout: 90_000 });

type TableScanStats = {
  seqScan: number;
  seqTupRead: number;
  idxScan: number;
  idxTupFetch: number;
};

describe("sandbox_creation_operations and issue_recovery_actions scan performance", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let companyId: string;
  let agentId: string;
  let sampleIssueId: string;
  let sampleRunId: string;

  async function readTableStats(relname: string): Promise<TableScanStats> {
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
      where relname = ${relname}
    `);
    const row = rows[0];
    return {
      seqScan: Number(row?.seq_scan ?? 0),
      seqTupRead: Number(row?.seq_tup_read ?? 0),
      idxScan: Number(row?.idx_scan ?? 0),
      idxTupFetch: Number(row?.idx_tup_fetch ?? 0),
    };
  }

  async function measureScans<T>(
    relname: string,
    fn: () => Promise<T>,
  ): Promise<{ result: T; delta: TableScanStats }> {
    const before = await readTableStats(relname);
    const result = await fn();
    const after = await readTableStats(relname);
    return {
      result,
      delta: {
        seqScan: after.seqScan - before.seqScan,
        seqTupRead: after.seqTupRead - before.seqTupRead,
        idxScan: after.idxScan - before.idxScan,
        idxTupFetch: after.idxTupFetch - before.idxTupFetch,
      },
    };
  }

  beforeAll(async () => {
    process.env.DATABASE_POOL_MAX = "1";
    process.env.DATABASE_PREPARED_STATEMENTS = "true";
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-sandbox-recovery-scan-perf-");
    db = createDb(tempDb.connectionString, { maxConnections: 1, idleTimeoutSeconds: 0, maxLifetimeSeconds: 0 });

    companyId = randomUUID();
    agentId = randomUUID();
    sampleIssueId = randomUUID();
    sampleRunId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Sandbox & Recovery Scan Perf Co",
      issuePrefix: "SRSP",
      status: "active",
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
      id: sampleIssueId,
      companyId,
      title: "Sample Issue",
      status: "done",
      assigneeAgentId: agentId,
    });

    // Seed 2,000 historical resolved/attached sandbox_creation_operations.
    await db.$client.unsafe(`
      INSERT INTO sandbox_creation_operations (
        id, company_id, original_environment_id, run_id, request_key,
        provider, driver_key, state, config, metadata, next_attempt_at, created_at, updated_at
      )
      SELECT
        gen_random_uuid(),
        '${companyId}'::uuid,
        gen_random_uuid(),
        gen_random_uuid(),
        'run',
        'daytona',
        'plugin',
        CASE WHEN n % 2 = 0 THEN 'resolved' ELSE 'attached' END,
        '{}'::jsonb,
        jsonb_build_object('runnerTaskLease', true, 'seq', n),
        now() - interval '1 hour',
        now() - interval '1 hour',
        now() - interval '1 hour'
      FROM generate_series(1, 2000) AS n
    `);

    // Seed 2,000 historical resolved/cancelled issue_recovery_actions for this company.
    await db.$client.unsafe(`
      INSERT INTO issue_recovery_actions (
        id, company_id, source_issue_id, kind, status, owner_type,
        cause, fingerprint, evidence, next_action, resolved_at, created_at, updated_at
      )
      SELECT
        gen_random_uuid(),
        '${companyId}'::uuid,
        '${sampleIssueId}'::uuid,
        CASE WHEN n % 3 = 0 THEN 'stranded_assigned_issue' ELSE 'active_run_watchdog' END,
        CASE WHEN n % 5 = 0 THEN 'cancelled' ELSE 'resolved' END,
        'system',
        'run_failed',
        'fp-' || n::text,
        jsonb_build_object('seq', n),
        'done',
        now() - interval '1 hour',
        now() - interval '1 hour',
        now() - interval '1 hour'
      FROM generate_series(1, 2000) AS n
    `);

    await db.$client.unsafe("VACUUM ANALYZE sandbox_creation_operations, issue_recovery_actions, issues");
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end({ timeout: 5 }).catch(() => {});
    await tempDb?.cleanup();
  });

  it("eliminates Seq Scans on sandbox_creation_operations across idle-sleep, cleanup, recovery, ownership, and startup checks", async () => {
    // 1. idle-sleep-safety check
    const idlePlan = await explainGenericPlan(db, {
      query: `SELECT 1 FROM sandbox_creation_operations WHERE state IN ('pending', 'needs_reconciliation') LIMIT 1`,
      params: [],
    });
    expect(idlePlan.some((n) => n.type === "Seq Scan" && n.relation === "sandbox_creation_operations")).toBe(false);
    expect(idlePlan.some((n) => n.index === "sandbox_creation_operations_recoverable_next_attempt_idx")).toBe(true);

    // 2. nextEnvironmentCleanupAt (recoverableSandboxCreationCondition)
    const { queries: cleanupQueries } = await captureClientQueries(db, async () => {
      const { delta } = await measureScans("sandbox_creation_operations", () => nextEnvironmentCleanupAt(db));
      expect(delta.seqScan).toBe(0);
      expect(delta.seqTupRead).toBe(0);
      expect(delta.idxTupFetch).toBe(0);
    });
    const cleanupQuery = cleanupQueries.find((q) => q.query.includes('"sandbox_creation_operations"'));
    expect(cleanupQuery).toBeDefined();
    const cleanupPlan = await explainGenericPlan(db, cleanupQuery!);
    expect(cleanupPlan.some((n) => n.type === "Seq Scan" && n.relation === "sandbox_creation_operations")).toBe(false);
    expect(cleanupPlan.some((n) => n.index === "sandbox_creation_operations_recoverable_next_attempt_idx")).toBe(true);

    // 3. recoverSandboxCreations due query
    const { queries: recoverQueries } = await captureClientQueries(db, async () => {
      const rows = await db
        .select()
        .from(sandboxCreationOperations)
        .where(and(recoverableSandboxCreationCondition(), lte(sandboxCreationOperations.nextAttemptAt, new Date())))
        .limit(100);
      expect(rows).toEqual([]);
    });
    const recoverQuery = recoverQueries.find((q) => q.query.includes('"sandbox_creation_operations"'));
    expect(recoverQuery).toBeDefined();
    const recoverPlan = await explainGenericPlan(db, recoverQuery!);
    expect(recoverPlan.some((n) => n.type === "Seq Scan" && n.relation === "sandbox_creation_operations")).toBe(false);
    expect(recoverPlan.some((n) => n.index === "sandbox_creation_operations_recoverable_next_attempt_idx")).toBe(true);

    // 4. ownership-registry sandbox_creation_intent
    const kind = OWNABLE_KINDS.find((k) => k.id === "sandbox_creation_intent");
    expect(kind).toBeDefined();
    const { queries: ownerQueries } = await captureClientQueries(db, async () => {
      const { result, delta } = await measureScans("sandbox_creation_operations", () => kind!.listInProgress!(db, 200, 0));
      expect(result.records).toEqual([]);
      expect(delta.seqScan).toBe(0);
      expect(delta.idxTupFetch).toBe(0);
    });
    const ownerQuery = ownerQueries.find((q) => q.query.includes('"sandbox_creation_operations"'));
    expect(ownerQuery).toBeDefined();
    const ownerPlan = await explainGenericPlan(db, ownerQuery!);
    expect(ownerPlan.some((n) => n.type === "Seq Scan" && n.relation === "sandbox_creation_operations")).toBe(false);

    // 5. assertStartupCreationsStopped company_id + run_id lookup
    const startupPlan = await explainGenericPlan(db, {
      query: `SELECT id FROM sandbox_creation_operations WHERE company_id = $1 AND run_id = $2 AND metadata->>'runnerTaskLease' = 'true'`,
      params: [companyId, sampleRunId],
    });
    expect(startupPlan.some((n) => n.type === "Seq Scan" && n.relation === "sandbox_creation_operations")).toBe(false);
    expect(startupPlan.some((n) => n.index === "sandbox_creation_operations_company_run_idx")).toBe(true);
  });

  it("eliminates Seq Scans and full-company resolved scans on issue_recovery_actions under force_generic_plan", async () => {
    const noopWake = async () => null;

    // 1. idle-sleep-safety check on issue_recovery_actions
    const idlePlan = await explainGenericPlan(db, {
      query: `SELECT 1 FROM issue_recovery_actions a WHERE a.status NOT IN ('resolved', 'cancelled') ORDER BY a.id LIMIT 1`,
      params: [],
    });
    expect(idlePlan.some((n) => n.type === "Seq Scan" && n.relation === "issue_recovery_actions")).toBe(false);
    expect(idlePlan.some((n) => n.index === "issue_recovery_actions_non_terminal_id_idx")).toBe(true);

    // 2. deliverPendingRecoveryWakesForKinds (scoped)
    invalidatePendingRecoveryWakeCache(companyId);
    const { queries: wakesForKindsQueries } = await captureClientQueries(db, async () => {
      const { result, delta } = await measureScans("issue_recovery_actions", () =>
        deliverPendingRecoveryWakesForKinds(db, noopWake, { companyId }, [
          REHOME_RECOVERY_WAKE,
          RELEASED_WRITER_RECOVERY_WAKE,
        ]),
      );
      expect(result).toBeNull();
      expect(delta.seqScan).toBe(0);
      expect(delta.idxTupFetch).toBe(0);
    });
    const wakesForKindsQuery = wakesForKindsQueries.find((q) => q.query.includes('"issue_recovery_actions"'));
    expect(wakesForKindsQuery).toBeDefined();
    const wakesForKindsPlan = await explainGenericPlan(db, wakesForKindsQuery!);
    expect(wakesForKindsPlan.some((n) => n.type === "Seq Scan" && n.relation === "issue_recovery_actions")).toBe(false);
    expect(wakesForKindsPlan.some((n) => n.index === "issue_recovery_actions_pending_recovery_wake_idx")).toBe(true);

    // 3. deliverPendingRecoveryWakes (single kind)
    const { queries: singleWakeQueries } = await captureClientQueries(db, async () => {
      const { result, delta } = await measureScans("issue_recovery_actions", () =>
        deliverPendingRecoveryWakes(db, noopWake, { companyId }, REHOME_RECOVERY_WAKE),
      );
      expect(result).toBeNull();
      expect(delta.seqScan).toBe(0);
      expect(delta.idxTupFetch).toBe(0);
    });
    const singleWakeQuery = singleWakeQueries.find((q) => q.query.includes('"issue_recovery_actions"'));
    expect(singleWakeQuery).toBeDefined();
    const singleWakePlan = await explainGenericPlan(db, singleWakeQuery!);
    expect(singleWakePlan.some((n) => n.type === "Seq Scan" && n.relation === "issue_recovery_actions")).toBe(false);
    expect(singleWakePlan.some((n) => n.index === "issue_recovery_actions_pending_recovery_wake_idx")).toBe(true);

    // 4. rehomeStrandedLegacyWorkspaceTasks & continueTasksAfterWorkspaceWriterReleased
    const { queries: rehomeQueries } = await captureClientQueries(db, async () => {
      const { result, delta } = await measureScans("issue_recovery_actions", () =>
        rehomeStrandedLegacyWorkspaceTasks(db, null, { companyId, skipPendingWakes: true }),
      );
      expect(result.rehomed).toEqual([]);
      expect(delta.seqScan).toBe(0);
      expect(delta.idxTupFetch).toBe(0);
    });
    const rehomeQuery = rehomeQueries.find((q) => q.query.includes('"issue_recovery_actions"'));
    expect(rehomeQuery).toBeDefined();
    const rehomePlan = await explainGenericPlan(db, rehomeQuery!);
    expect(rehomePlan.some((n) => n.type === "Seq Scan" && n.relation === "issue_recovery_actions")).toBe(false);
    expect(
      rehomePlan.some(
        (n) =>
          n.index === "issue_recovery_actions_active_source_uq" ||
          n.index === "issue_recovery_actions_active_fingerprint_uq",
      ),
    ).toBe(true);

    const { queries: writerQueries } = await captureClientQueries(db, async () => {
      const { result, delta } = await measureScans("issue_recovery_actions", () =>
        continueTasksAfterWorkspaceWriterReleased(db, null, { companyId, skipPendingWakes: true }),
      );
      expect(result.continued).toEqual([]);
      expect(delta.seqScan).toBe(0);
      expect(delta.idxTupFetch).toBe(0);
    });
    const writerQuery = writerQueries.find((q) => q.query.includes('"issue_recovery_actions"'));
    expect(writerQuery).toBeDefined();
    const writerPlan = await explainGenericPlan(db, writerQuery!);
    expect(writerPlan.some((n) => n.type === "Seq Scan" && n.relation === "issue_recovery_actions")).toBe(false);
    expect(
      writerPlan.some(
        (n) =>
          n.index === "issue_recovery_actions_active_source_uq" ||
          n.index === "issue_recovery_actions_active_fingerprint_uq",
      ),
    ).toBe(true);

    // 5. ownership-registry issue_recovery_actions kinds
    for (const kindId of [
      "system_recovery_attempt",
      "copyback_owner_hold",
      "observed_workspace_preservation_fence",
      "execution_reconciliation_hold",
    ]) {
      const ownable = OWNABLE_KINDS.find((k) => k.id === kindId);
      expect(ownable).toBeDefined();
      const { queries } = await captureClientQueries(db, async () => {
        const { result, delta } = await measureScans("issue_recovery_actions", () => ownable!.listInProgress!(db, 200, 0));
        expect(result.records).toEqual([]);
        expect(delta.seqScan).toBe(0);
        expect(delta.idxTupFetch).toBe(0);
      });
      const query = queries.find((q) => q.query.includes('"issue_recovery_actions"'));
      expect(query).toBeDefined();
      const plan = await explainGenericPlan(db, query!);
      expect(plan.some((n) => n.type === "Seq Scan" && n.relation === "issue_recovery_actions")).toBe(false);
      if (kindId === "execution_reconciliation_hold") {
        expect(
          plan.some(
            (n) =>
              n.index === "issue_recovery_actions_active_source_uq" ||
              n.index === "issue_recovery_actions_active_fingerprint_uq",
          ),
        ).toBe(true);
      } else {
        expect(plan.some((n) => n.index === "issue_recovery_actions_ownership_active_id_idx")).toBe(true);
      }
    }

    // 6. nextNativeInterruptionCheckAt & adoptHistoricalWorkspaceRecoveries & getActiveForIssue
    const { queries: interruptionQueries } = await captureClientQueries(db, async () => {
      const { result, delta } = await measureScans("issue_recovery_actions", () => nextNativeInterruptionCheckAt(db));
      expect(result).toBeNull();
      expect(delta.seqScan).toBe(0);
      expect(delta.idxTupFetch).toBe(0);
    });
    const interruptionQuery = interruptionQueries.find((q) => q.query.includes('"issue_recovery_actions"'));
    expect(interruptionQuery).toBeDefined();
    const interruptionPlan = await explainGenericPlan(db, interruptionQuery!);
    expect(interruptionPlan.some((n) => n.type === "Seq Scan" && n.relation === "issue_recovery_actions")).toBe(false);

    const { queries: backfillQueries } = await captureClientQueries(db, async () => {
      const { result, delta } = await measureScans("issue_recovery_actions", () =>
        adoptHistoricalWorkspaceRecoveries(db),
      );
      expect(result).toBe(0);
      expect(delta.seqScan).toBe(0);
      expect(delta.idxTupFetch).toBe(0);
    });
    const backfillQuery = backfillQueries.find((q) => q.query.includes('"issue_recovery_actions"'));
    expect(backfillQuery).toBeDefined();
    const backfillPlan = await explainGenericPlan(db, backfillQuery!);
    expect(backfillPlan.some((n) => n.type === "Seq Scan" && n.relation === "issue_recovery_actions")).toBe(false);
    expect(backfillPlan.some((n) => n.index === "issue_recovery_actions_system_recovery_adoption_idx")).toBe(true);

    const svc = issueRecoveryActionService(db);
    const { queries: activeQueries } = await captureClientQueries(db, async () => {
      const { result, delta } = await measureScans("issue_recovery_actions", () =>
        svc.getActiveForIssue(companyId, sampleIssueId),
      );
      expect(result).toBeNull();
      expect(delta.seqScan).toBe(0);
      expect(delta.idxTupFetch).toBe(0);
    });
    const activeQuery = activeQueries.find((q) => q.query.includes('"issue_recovery_actions"'));
    expect(activeQuery).toBeDefined();
    const activePlan = await explainGenericPlan(db, activeQuery!);
    expect(
      activePlan.some(
        (n) =>
          n.index === "issue_recovery_actions_active_source_uq" ||
          n.index === "issue_recovery_actions_active_fingerprint_uq",
      ),
    ).toBe(true);
  });

  it("preserves exact row matching when pending sandbox creation and pending recovery wake rows exist", async () => {
    const pendingSandboxId = randomUUID();
    const pendingWakeActionId = randomUUID();
    await db.insert(sandboxCreationOperations).values({
      id: pendingSandboxId,
      companyId,
      originalEnvironmentId: randomUUID(),
      runId: randomUUID(),
      requestKey: "run",
      provider: "daytona",
      driverKey: "plugin",
      state: "needs_reconciliation",
      config: {},
      metadata: {
        runnerTaskLease: true,
        runnerTaskCreationContextId: "ctx-1",
        creationProviderLeaseId: "lease-1",
      },
      nextAttemptAt: new Date(Date.now() - 1_000),
    });

    await db.insert(issueRecoveryActions).values({
      id: pendingWakeActionId,
      companyId,
      sourceIssueId: sampleIssueId,
      kind: "stranded_assigned_issue",
      status: "resolved",
      ownerType: "board",
      cause: "setup_failed",
      fingerprint: `pending-wake-${pendingWakeActionId}`,
      evidence: { legacyWorkspaceRehome: { wake: "pending", wakeRetryAt: Date.now() + 60_000 } },
      nextAction: "wake",
      resolvedAt: new Date(),
    });

    try {
      const due = await db
        .select({ id: sandboxCreationOperations.id })
        .from(sandboxCreationOperations)
        .where(and(recoverableSandboxCreationCondition(), lte(sandboxCreationOperations.nextAttemptAt, new Date())));
      expect(due.map((r) => r.id)).toContain(pendingSandboxId);

      invalidatePendingRecoveryWakeCache(companyId);
      const nextRetry = await deliverPendingRecoveryWakesForKinds(db, async () => null, { companyId }, [
        REHOME_RECOVERY_WAKE,
        RELEASED_WRITER_RECOVERY_WAKE,
      ]);
      expect(typeof nextRetry).toBe("number");
    } finally {
      await db.delete(sandboxCreationOperations).where(eq(sandboxCreationOperations.id, pendingSandboxId));
      await db.delete(issueRecoveryActions).where(eq(issueRecoveryActions.id, pendingWakeActionId));
    }
  });

  it("proves red-green: without the new partial indexes, PostgreSQL falls back to full 2,000-row scans under force_generic_plan", async () => {
    await db.$client.unsafe(`
      DROP INDEX IF EXISTS sandbox_creation_operations_recoverable_next_attempt_idx;
      DROP INDEX IF EXISTS sandbox_creation_operations_company_run_idx;
      DROP INDEX IF EXISTS issue_recovery_actions_pending_recovery_wake_idx;
      DROP INDEX IF EXISTS issue_recovery_actions_non_terminal_id_idx;
      DROP INDEX IF EXISTS issue_recovery_actions_ownership_active_id_idx;
    `);
    await db.$client.unsafe("ANALYZE sandbox_creation_operations, issue_recovery_actions");

    const idleSandboxPlan = await explainGenericPlan(db, {
      query: `SELECT 1 FROM sandbox_creation_operations WHERE state IN ('pending', 'needs_reconciliation') LIMIT 1`,
      params: [],
    });
    const sandboxSeqNode = idleSandboxPlan.find((n) => n.type === "Seq Scan" && n.relation === "sandbox_creation_operations");
    expect(sandboxSeqNode).toBeDefined();
    expect(sandboxSeqNode!.removed).toBe(2000);

    const idleRecoveryPlan = await explainGenericPlan(db, {
      query: `SELECT 1 FROM issue_recovery_actions a WHERE a.status NOT IN ('resolved', 'cancelled') LIMIT 1`,
      params: [],
    });
    const recoverySeqNode = idleRecoveryPlan.find((n) => n.type === "Seq Scan" && n.relation === "issue_recovery_actions");
    expect(recoverySeqNode).toBeDefined();
    expect(recoverySeqNode!.removed).toBe(2000);

    const pendingWakePlan = await explainGenericPlan(db, {
      query: `SELECT company_id FROM issue_recovery_actions WHERE company_id = $1 AND status = 'resolved' AND ((evidence#>>'{legacyWorkspaceRehome,wake}') = 'pending' OR (evidence#>>'{releasedWorkspaceWriter,wake}') = 'pending') LIMIT 1`,
      params: [companyId],
    });
    const removedByFilter = pendingWakePlan.reduce((sum, n) => sum + n.removed, 0);
    expect(removedByFilter).toBeGreaterThanOrEqual(1000);
  });
});
