import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { asc, eq, sql } from "drizzle-orm";
import {
  agents,
  agentWakeupRequests,
  authUsers,
  companies,
  createDb,
  environmentLeases,
  heartbeatRuns,
  issues,
  mcpEventDeliveries,
  mcpEventSubscriptions,
  mcpOauthClients,
  mcpOauthGrants,
  nativeRunFinalizations,
  nativeRunnerCheckpoints,
  type Db,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { OWNABLE_KINDS } from "../services/recovery/ownership-registry.js";
import {
  createOwnershipReportState,
  runOwnershipReconciliationPass,
} from "../services/recovery/ownership-invariant-report.js";
import { completedTurnCleanupHoldWhere } from "../services/native-runtime/completed-turn-cleanup-hold-settlement.js";
import { listUnscopedNativeFinalizationCandidateRunIds } from "../services/native-runtime/native-finalization-candidates.js";
import { nativeHarnessBackupExpirationService } from "../services/native-runtime/native-harness-backup-expiration.js";
import { readIdleSleepSafety } from "../services/idle-sleep-safety.js";
import { finishedIdleRun } from "../services/idle-work-proof.js";

type ExplainNode = Record<string, unknown>;

function collectPlanScans(root: ExplainNode): string[] {
  const scans: string[] = [];
  const walk = (node: ExplainNode) => {
    const nodeType = String(node["Node Type"] ?? "");
    const relation =
      typeof node["Relation Name"] === "string" ? node["Relation Name"] : "";
    const indexName =
      typeof node["Index Name"] === "string" ? node["Index Name"] : "";
    if (relation || indexName) {
      scans.push(
        indexName
          ? `${relation || "*"}:${nodeType}:${indexName}`
          : `${relation}:${nodeType}`,
      );
    }
    for (const child of (node.Plans as ExplainNode[] | undefined) ?? []) {
      walk(child);
    }
  };
  walk(root);
  return scans;
}

async function explainSql(
  db: Db,
  query: string,
  params: unknown[] = [],
): Promise<string[]> {
  const [row] = await db.$client.unsafe(
    `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`,
    params as never[],
  );
  const plan = (row!["QUERY PLAN"] as Array<{ Plan: ExplainNode }>)[0]!.Plan;
  return collectPlanScans(plan);
}

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

describeEmbeddedPostgres(
  "ownership reconciliation, checkpoint expiration, idle-sleep-safety, and MCP delivery partial-index plans",
  () => {
    let temporary: Awaited<
      ReturnType<typeof startEmbeddedPostgresTestDatabase>
    > | null = null;
    let db!: Db;

    let companyId!: string;
    let agentId!: string;
    let issueId!: string;
    let subscriptionId!: string;
    let seededRunIds: string[] = [];

    beforeAll(async () => {
      temporary = await startEmbeddedPostgresTestDatabase(
        "ownership-idle-scans-perf-",
      );
      db = createDb(temporary.connectionString);

      companyId = randomUUID();
      agentId = randomUUID();
      issueId = randomUUID();
      const userId = `user_${randomUUID()}`;
      const clientId = `client_${randomUUID()}`;
      const grantId = randomUUID();
      subscriptionId = `sub_${randomUUID()}`;

      await db.insert(companies).values({
        id: companyId,
        name: "Scan Perf Co",
        issuePrefix: "SPF",
        requireBoardApprovalForNewAgents: false,
      });
      await db.insert(agents).values({
        id: agentId,
        companyId,
        name: "Scan Perf Agent",
        role: "engineer",
        status: "idle",
        adapterType: "process",
        adapterConfig: {},
        runtimeConfig: { heartbeat: { wakeOnDemand: true, intervalSec: 0 } },
        permissions: {},
      });
      const checkpointIssueId = randomUUID();
      const oldTime = new Date(Date.now() - 10 * 86_400_000);
      await db.insert(issues).values([
        {
          id: issueId,
          companyId,
          title: "Completed historical task",
          status: "done",
          priority: "medium",
          assigneeAgentId: agentId,
          completedAt: oldTime,
          createdAt: oldTime,
          updatedAt: oldTime,
        },
        {
          id: checkpointIssueId,
          companyId,
          title: "Completed checkpoint expiration task",
          status: "done",
          priority: "medium",
          assigneeAgentId: agentId,
          completedAt: oldTime,
          createdAt: oldTime,
          updatedAt: oldTime,
        },
      ]);
      const now = new Date();
      await db.insert(authUsers).values({
        id: userId,
        name: "Scan Perf User",
        email: `scan-perf-${userId}@example.com`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      });
      await db.insert(mcpOauthClients).values({
        id: clientId,
        name: "Scan Perf Client",
        redirectUris: ["https://example.com/cb"],
      });
      await db.insert(mcpOauthGrants).values({
        id: grantId,
        companyId,
        userId,
        clientId,
        resource: "https://example.com/mcp",
        scopes: ["paperclip:read"],
      });
      await db.insert(mcpEventSubscriptions).values({
        id: subscriptionId,
        companyId,
        grantId,
        name: "paperclip.task.status_changed",
        taskId: issueId,
        arguments: { companyId, taskId: issueId },
        deliveryMaterial: { encrypted: "stub" },
        verifiedAt: new Date(Date.now() - 60_000),
        expiresAt: new Date(Date.now() + 86_400_000),
      });

      const recentTime = new Date(Date.now() - 60_000);
      const bulkCount = 1000;
      const runRows: Array<typeof heartbeatRuns.$inferInsert> = [];
      const nrfRows: Array<typeof nativeRunFinalizations.$inferInsert> = [];
      const checkpointRows: Array<typeof nativeRunnerCheckpoints.$inferInsert> = [];
      const wakeRows: Array<typeof agentWakeupRequests.$inferInsert> = [];
      const leaseRows: Array<typeof environmentLeases.$inferInsert> = [];
      const deliveryRows: Array<typeof mcpEventDeliveries.$inferInsert> = [];
      seededRunIds = [];

      // Deterministic sorted UUIDs for checkpoint headers so batch 1 (250 rows)
      // has 2 eligible old checkpoints and 248 recent ones, forcing a second
      // header batch when maxEntries=5.
      const checkpointRunIds: string[] = [];
      for (let i = 0; i < 260; i++) {
        checkpointRunIds.push(`00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`);
      }

      for (let i = 0; i < bulkCount; i++) {
        const isCheckpointRow = i < checkpointRunIds.length;
        const runId = isCheckpointRow ? checkpointRunIds[i]! : randomUUID();
        const isEligibleCheckpoint = isCheckpointRow && (i < 2 || i >= 250);
        const isRecentCheckpoint = isCheckpointRow && !isEligibleCheckpoint;
        const finishedAt = isRecentCheckpoint ? recentTime : oldTime;
        const rowIssueId = isEligibleCheckpoint ? checkpointIssueId : issueId;
        const isHistoricalFailed = !isCheckpointRow && i < 290;
        seededRunIds.push(runId);
        runRows.push({
          id: runId,
          companyId,
          agentId,
          scopeKind: "issue",
          issueId: rowIssueId,
          nativeIssueId: rowIssueId,
          nativeSessionId: isEligibleCheckpoint ? randomUUID() : null,
          runtimeMode: "native",
          status: isHistoricalFailed ? "failed" : "succeeded",
          error: isHistoricalFailed ? "historical_failure" : null,
          startedAt: finishedAt,
          finishedAt,
          updatedAt: finishedAt,
          createdAt: finishedAt,
          costAccountingPending: false,
        });
        nrfRows.push({
          runId,
          companyId,
          issueId: rowIssueId,
          phase: "committed",
          leaseOwner: null,
          leaseExpiresAt: null,
          recoveryState: null,
          updatedAt: finishedAt,
          createdAt: finishedAt,
        });
        if (isCheckpointRow) {
          checkpointRows.push({
            companyId,
            runId,
            issueId: rowIssueId,
            part: "header",
            material: { version: 1 },
            updatedAt: finishedAt,
          });
        }
        wakeRows.push({
          id: randomUUID(),
          companyId,
          agentId,
          source: "on_demand",
          status: i < 5 ? "coalesced" : "completed",
          runId,
          finishedAt: oldTime,
          updatedAt: oldTime,
          createdAt: oldTime,
        });
        leaseRows.push({
          id: randomUUID(),
          companyId,
          issueId: rowIssueId,
          heartbeatRunId: runId,
          status: isEligibleCheckpoint ? "expired" : "released",
          leasePolicy: "ephemeral",
          releasedAt: oldTime,
          updatedAt: oldTime,
          createdAt: oldTime,
        });
        deliveryRows.push({
          id: randomUUID(),
          subscriptionId,
          activityId: randomUUID(),
          event: { eventId: `evt_${i}` },
          nextAttemptAt: oldTime,
          finishedAt: oldTime,
          outcome: "delivered",
        });
      }

      await db.insert(heartbeatRuns).values(runRows);
      await db.insert(nativeRunFinalizations).values(nrfRows);
      await db.insert(nativeRunnerCheckpoints).values(checkpointRows);
      await db.insert(agentWakeupRequests).values(wakeRows);
      await db.insert(environmentLeases).values(leaseRows);
      await db.insert(mcpEventDeliveries).values(deliveryRows);

      await db.execute(sql`
        VACUUM ANALYZE heartbeat_runs,
          native_run_finalizations,
          native_runner_checkpoints,
          agent_wakeup_requests,
          environment_leases,
          mcp_event_deliveries,
          mcp_event_subscriptions
      `);
    }, 120_000);

    afterAll(async () => {
      if (db) await db.$client.end({ timeout: 5 });
      if (temporary) await temporary.cleanup();
    });

    it("uses partial indexes for ownership-registry heartbeat_runs and native_run_finalizations queries", async () => {
      // 1. native_executor_claim -> native_run_finalizations_observed_lease_idx
      const executorClaimScans = await explainSql(
        db,
        `SELECT run_id FROM native_run_finalizations
         WHERE phase = 'observed' AND result_id IS NULL
           AND lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL
           AND lease_owner NOT LIKE 'native-finalizer:%'
           AND lease_owner NOT LIKE 'native-cleanup:%'
           AND recovery_state IS NULL
         ORDER BY run_id ASC LIMIT 201`,
      );
      expect(executorClaimScans.some((s) => s.includes("native_run_finalizations_observed_lease_idx"))).toBe(true);
      expect(executorClaimScans.some((s) => s.includes("native_run_finalizations:Seq Scan"))).toBe(false);

      // 2. scheduled_retry_run -> heartbeat_runs_scheduled_retry_id_idx
      const scheduledRetryScans = await explainSql(
        db,
        `SELECT id FROM heartbeat_runs
         WHERE status = 'scheduled_retry'
         ORDER BY id ASC LIMIT 201`,
      );
      expect(scheduledRetryScans.some((s) => s.includes("heartbeat_runs_scheduled_retry_id_idx"))).toBe(true);
      expect(scheduledRetryScans.some((s) => s.includes("heartbeat_runs:Seq Scan"))).toBe(false);

      // 3. legacy_interrupted_preparation_hold -> heartbeat_runs_legacy_interrupted_prep_idx
      const interruptedPrepScans = await explainSql(
        db,
        `SELECT id FROM heartbeat_runs
         WHERE status IN ('interrupted', 'failed')
           AND runtime_mode = 'legacy'
           AND runtime_mode_resolved_at IS NULL
           AND execution_stage = 'preparing'
         ORDER BY id ASC LIMIT 201`,
      );
      expect(interruptedPrepScans).toEqual(
        expect.arrayContaining([expect.stringContaining("heartbeat_runs_legacy_interrupted_prep_idx")]),
      );
      expect(interruptedPrepScans.some((s) => s.includes("heartbeat_runs:Seq Scan"))).toBe(false);

      // 4. Production completedTurnCleanupHoldWhere() builder avoids Seq Scans on
      // both native_run_finalizations and heartbeat_runs, and the run subquery
      // hits heartbeat_runs_completed_turn_cleanup_quarantined_idx.
      const cleanupQuery = db
        .select({ runId: nativeRunFinalizations.runId })
        .from(nativeRunFinalizations)
        .where(completedTurnCleanupHoldWhere())
        .orderBy(asc(nativeRunFinalizations.runId))
        .limit(201)
        .toSQL();
      const cleanupHoldScans = await explainSql(db, cleanupQuery.sql, cleanupQuery.params);
      expect(cleanupHoldScans.some((s) => s.includes("native_run_finalizations:Seq Scan"))).toBe(false);
      expect(cleanupHoldScans.some((s) => s.includes("heartbeat_runs:Seq Scan"))).toBe(false);

      const quarantinedRunScans = await explainSql(
        db,
        `SELECT nrf.run_id FROM native_run_finalizations nrf
         WHERE nrf.lease_owner IS NULL
           AND EXISTS (
             SELECT 1 FROM heartbeat_runs run
             WHERE run.company_id = nrf.company_id
               AND run.id = nrf.run_id
               AND run.runtime_mode = 'native'
               AND run.status = 'failed'
               AND run.error_code = 'native_session_cleanup_quarantined'
           )
         ORDER BY nrf.run_id ASC LIMIT 201`,
      );
      expect(
        quarantinedRunScans.some((s) => s.includes("heartbeat_runs_completed_turn_cleanup_quarantined_idx")),
      ).toBe(true);
      expect(quarantinedRunScans.some((s) => s.includes("native_run_finalizations:Seq Scan"))).toBe(false);
      expect(quarantinedRunScans.some((s) => s.includes("heartbeat_runs:Seq Scan"))).toBe(false);
    });

    it("uses partial indexes for I3 admission-independence, I4 intent scans, and advances empty cursors", async () => {
      const since = new Date(Date.now() - 3_600_000).toISOString();
      const zeroUuid = "00000000-0000-0000-0000-000000000000";

      const i3WakeScans = await explainSql(
        db,
        `SELECT id FROM agent_wakeup_requests
         WHERE (updated_at, id) > ($1::timestamptz, $2::uuid)
           AND (error IS NOT NULL OR (payload->'executionWait'->>'message') IS NOT NULL)
           AND (coalesce(error, '') || ' ' || coalesce(payload->'executionWait'->>'message', '')) ~* 'await(s|ing)? accounting'
         ORDER BY updated_at ASC, id ASC LIMIT 200`,
        [since, zeroUuid],
      );
      expect(i3WakeScans.some((s) => s.includes("agent_wakeup_requests_admission_refusal_updated_idx"))).toBe(true);
      expect(i3WakeScans.some((s) => s.includes("agent_wakeup_requests:Seq Scan"))).toBe(false);

      const i3RunScans = await explainSql(
        db,
        `SELECT id FROM heartbeat_runs
         WHERE (updated_at, id) > ($1::timestamptz, $2::uuid)
           AND status IN ('cancelled', 'failed')
           AND (error IS NOT NULL OR (result_json->>'admissionBlockReason') IS NOT NULL)
           AND (coalesce(error, '') || ' ' || coalesce(result_json->>'admissionBlockReason', '')) ~* 'await(s|ing)? accounting'
         ORDER BY updated_at ASC, id ASC LIMIT 200`,
        [since, zeroUuid],
      );
      expect(i3RunScans, `got: ${JSON.stringify(i3RunScans)}`).toEqual(
        expect.arrayContaining([expect.stringContaining("heartbeat_runs_admission_refusal_updated_idx")]),
      );
      expect(i3RunScans.some((s) => s.includes("heartbeat_runs:Seq Scan"))).toBe(false);

      const i4IntentScans = await explainSql(
        db,
        `SELECT id FROM agent_wakeup_requests
         WHERE status IN ('skipped', 'failed')
           AND (updated_at, id) > ($1::timestamptz, $2::uuid)
         ORDER BY updated_at ASC, id ASC LIMIT 200`,
        [since, zeroUuid],
      );
      expect(i4IntentScans.some((s) => s.includes("agent_wakeup_requests_skipped_failed_updated_idx"))).toBe(true);
      expect(i4IntentScans.some((s) => s.includes("agent_wakeup_requests:Seq Scan"))).toBe(false);

      const state = createOwnershipReportState();
      const t1 = new Date();
      await runOwnershipReconciliationPass(db, {
        state,
        kinds: OWNABLE_KINDS.filter((k) => k.id === "native_executor_claim"),
        now: t1,
        record: false,
      });
      const expectedFloorT1 = t1.getTime() - 60_000;
      expect(Date.parse(state.admissionWakeCursor!.at)).toBeGreaterThanOrEqual(expectedFloorT1);
      expect(Date.parse(state.admissionRunCursor!.at)).toBeGreaterThanOrEqual(expectedFloorT1);
      expect(Date.parse(state.intentCursor!.at)).toBeGreaterThanOrEqual(expectedFloorT1);

      const t2 = new Date(t1.getTime() + 120_000);
      await runOwnershipReconciliationPass(db, {
        state,
        kinds: OWNABLE_KINDS.filter((k) => k.id === "native_executor_claim"),
        now: t2,
        record: false,
      });
      const expectedFloorT2 = t2.getTime() - 60_000;
      expect(Date.parse(state.admissionWakeCursor!.at)).toBeGreaterThanOrEqual(expectedFloorT2);
      expect(Date.parse(state.admissionRunCursor!.at)).toBeGreaterThanOrEqual(expectedFloorT2);
      expect(Date.parse(state.intentCursor!.at)).toBeGreaterThanOrEqual(expectedFloorT2);
    });

    it("covers reconciler candidate superset, MCP delivery partial index, and checkpoint expiration cursor resume", async () => {
      // Partial index checks for reconciler candidate branches & MCP deliveries
      const uncommittedScans = await explainSql(
        db,
        `SELECT run_id FROM native_run_finalizations
         WHERE result_id IS NOT NULL AND lease_owner IS NULL AND phase NOT IN ('committed', 'terminal_failure')`,
      );
      expect(uncommittedScans.some((s) => s.includes("native_run_finalizations_uncommitted_unleased_result_idx"))).toBe(true);
      expect(uncommittedScans.some((s) => s.includes("native_run_finalizations:Seq Scan"))).toBe(false);

      const recentFinishedScans = await explainSql(
        db,
        `SELECT id FROM heartbeat_runs
         WHERE runtime_mode = 'native' AND finished_at IS NOT NULL AND finished_at >= $1::timestamptz`,
        [new Date(Date.now() - 3_600_000).toISOString()],
      );
      expect(recentFinishedScans.some((s) => s.includes("heartbeat_runs_native_finished_at_idx"))).toBe(true);
      expect(recentFinishedScans.some((s) => s.includes("heartbeat_runs:Seq Scan"))).toBe(false);

      const nonSettledTerminalScans = await explainSql(
        db,
        `SELECT id FROM heartbeat_runs
         WHERE runtime_mode = 'native'
           AND status NOT IN ('queued', 'running', 'scheduled_retry')
           AND (finished_at IS NULL OR status NOT IN ('succeeded', 'failed', 'cancelled', 'timed_out'))`,
      );
      expect(nonSettledTerminalScans.some((s) => s.includes("heartbeat_runs_native_non_settled_terminal_idx"))).toBe(true);
      expect(nonSettledTerminalScans.some((s) => s.includes("heartbeat_runs:Seq Scan"))).toBe(false);

      const mcpDeliveryScans = await explainSql(
        db,
        `SELECT min(d.next_attempt_at)
         FROM mcp_event_deliveries d
         INNER JOIN mcp_event_subscriptions s ON s.id = d.subscription_id
         WHERE d.finished_at IS NULL AND s.task_id IS NOT NULL`,
      );
      expect(mcpDeliveryScans.some((s) => s.includes("mcp_event_deliveries_unfinished_due_idx"))).toBe(true);
      expect(mcpDeliveryScans.some((s) => s.includes("mcp_event_deliveries:Seq Scan"))).toBe(false);

      // Semantic superset test for listUnscopedNativeFinalizationCandidateRunIds
      const recentRunId = randomUUID();
      const scheduledRetryRunId = randomUUID();
      const interruptedRunId = randomUUID();
      const now = new Date();
      await db.insert(heartbeatRuns).values([
        {
          id: recentRunId,
          companyId,
          agentId,
          scopeKind: "issue",
          issueId,
          nativeIssueId: issueId,
          runtimeMode: "native",
          status: "succeeded",
          startedAt: new Date(now.getTime() - 120_000),
          finishedAt: new Date(now.getTime() - 60_000),
        },
        {
          id: scheduledRetryRunId,
          companyId,
          agentId,
          scopeKind: "issue",
          issueId,
          nativeIssueId: issueId,
          runtimeMode: "native",
          status: "scheduled_retry",
          startedAt: new Date(now.getTime() - 10 * 86_400_000),
          finishedAt: null,
        },
        {
          id: interruptedRunId,
          companyId,
          agentId,
          scopeKind: "issue",
          issueId,
          nativeIssueId: issueId,
          runtimeMode: "native",
          status: "interrupted",
          startedAt: new Date(now.getTime() - 10 * 86_400_000),
          finishedAt: new Date(now.getTime() - 10 * 86_400_000),
        },
      ]);
      await db.insert(nativeRunFinalizations).values([
        { runId: recentRunId, companyId, issueId, phase: "committed" },
        { runId: scheduledRetryRunId, companyId, issueId, phase: "committed" },
        { runId: interruptedRunId, companyId, issueId, phase: "committed" },
      ]);

      const upkeepId = seededRunIds[300]!;
      const candidates = await listUnscopedNativeFinalizationCandidateRunIds(db, now, [upkeepId]);
      expect(candidates).toContain(recentRunId);
      expect(candidates).toContain(scheduledRetryRunId);
      expect(candidates).toContain(interruptedRunId);
      expect(candidates).toContain(upkeepId);
      // Old settled run not in upkeep should NOT be included
      expect(candidates).not.toContain(seededRunIds[301]!);

      for (const id of [recentRunId, scheduledRetryRunId, interruptedRunId]) {
        await db.delete(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, id));
        await db.delete(heartbeatRuns).where(eq(heartbeatRuns.id, id));
      }

      // Checkpoint expiration pause/resume cursor test: batch 1 (250 headers) yields
      // 2 eligible candidates (< maxEntries+1=6) and loops to fetch batch 2. When
      // shouldContinue() turns false at the start of batch 2, checkpointCursor must
      // NOT advance past those 2 unprocessed candidates, so the resumed tick visits
      // all 12 eligible checkpoints (2 from batch 1 + 10 from batch 2).
      const expiration = nativeHarnessBackupExpirationService(db);
      let checks = 0;
      const paused = await expiration.tickCheckpoints({
        dryRun: true,
        maxEntries: 5,
        shouldContinue: () => {
          checks += 1;
          // 1: tickCheckpoints entry, 2: header batch 1 -> collects 2 candidates,
          // 3: top of header batch 2 -> false (hits `if (candidates.length > 0) break;`)
          return checks <= 2;
        },
      });
      expect(paused.truncated).toBe(true);
      expect(paused.checkpointCandidates).toBe(0);
      const resumed = await expiration.tickCheckpoints({
        dryRun: true,
        maxEntries: 50,
        shouldContinue: () => true,
      });
      expect(resumed.truncated).toBe(false);
      expect(resumed.checkpointCandidates).toBe(12);
    });

    it("uses partial indexes for complete idle-sleep-safety wake and lease checks while preserving semantics", async () => {
      // Complete 4-branch agent_wakeup_requests query (all branches indexed)
      const fullWakeScans = await explainSql(
        db,
        `SELECT EXISTS (
           SELECT 1 FROM agent_wakeup_requests w
           WHERE w.status IN ('queued', 'deferred_issue_execution', 'claimed')
           UNION ALL
           SELECT 1 FROM agent_wakeup_requests w
           WHERE w.status NOT IN ('completed', 'failed', 'cancelled', 'skipped', 'timed_out', 'coalesced', 'queued', 'deferred_issue_execution', 'claimed')
           UNION ALL
           SELECT 1 FROM agent_wakeup_requests w
           WHERE w.status = 'coalesced' AND w.finished_at IS NULL
           UNION ALL
           SELECT 1 FROM agent_wakeup_requests w
           WHERE w.status = 'coalesced' AND w.finished_at IS NOT NULL AND NOT EXISTS (
             SELECT 1 FROM heartbeat_runs r WHERE r.id = w.run_id
               AND r.company_id = w.company_id AND r.agent_id = w.agent_id
               AND ${finishedIdleRun("r")})
         )`,
      );
      expect(fullWakeScans.some((s) => s.includes("agent_wakeup_requests_active_status_idx"))).toBe(true);
      expect(fullWakeScans.some((s) => s.includes("agent_wakeup_requests_unknown_status_idx"))).toBe(true);
      expect(fullWakeScans.some((s) => s.includes("agent_wakeup_requests_coalesced_unfinished_idx"))).toBe(true);
      expect(fullWakeScans.some((s) => s.includes("agent_wakeup_requests_coalesced_finished_run_idx"))).toBe(true);
      expect(fullWakeScans.some((s) => s.includes("agent_wakeup_requests:Seq Scan"))).toBe(false);

      const leaseBranch1Scans = await explainSql(
        db,
        `SELECT 1 FROM environment_leases l
         WHERE l.status NOT IN ('released', 'expired', 'failed')
         LIMIT 1`,
      );
      expect(leaseBranch1Scans.some((s) => s.includes("environment_leases_live_status_id_idx"))).toBe(true);
      expect(leaseBranch1Scans.some((s) => s.includes("environment_leases:Seq Scan"))).toBe(false);

      const leaseBranch2Scans = await explainSql(
        db,
        `SELECT 1 FROM environment_leases l
         WHERE l.status = 'failed'
         LIMIT 1`,
      );
      expect(leaseBranch2Scans.some((s) => s.includes("environment_leases_failed_status_id_idx"))).toBe(true);
      expect(leaseBranch2Scans.some((s) => s.includes("environment_leases:Seq Scan"))).toBe(false);

      const ownerId = "owner-scan-test";
      const drain = {
        ownerId,
        draining: true,
        startedAt: new Date(Date.now() - 1000),
        expiresAt: new Date(Date.now() + 60_000),
        activeRuns: 0,
        pendingWakes: 0,
      };
      const drainStatus = () => drain;

      const failedLeaseId = randomUUID();
      await db.insert(environmentLeases).values({
        id: failedLeaseId,
        companyId,
        issueId,
        status: "failed",
        leasePolicy: "ephemeral",
        releasedAt: null,
      });
      const leaseBlocked = await readIdleSleepSafety(
        db,
        drainStatus,
        Date.now,
        ownerId,
        async () => "none",
        undefined,
        undefined,
        false,
        false,
        { collectDiagnostics: true },
      );
      expect(leaseBlocked.diagnostics?.checks.find((c) => c.reason === "environment_leases")?.state).toBe("present");
      await db.delete(environmentLeases).where(sql`id = ${failedLeaseId}::uuid`);

      const coalescedWakeId = randomUUID();
      await db.insert(agentWakeupRequests).values({
        id: coalescedWakeId,
        companyId,
        agentId,
        source: "on_demand",
        status: "coalesced",
        finishedAt: null,
      });
      const wakeBlocked = await readIdleSleepSafety(
        db,
        drainStatus,
        Date.now,
        ownerId,
        async () => "none",
        undefined,
        undefined,
        false,
        false,
        { collectDiagnostics: true },
      );
      expect(wakeBlocked.diagnostics?.checks.find((c) => c.reason === "agent_wakeup_requests")?.state).toBe("present");
      await db.delete(agentWakeupRequests).where(sql`id = ${coalescedWakeId}::uuid`);
    });
  },
);
