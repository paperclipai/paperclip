import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  environmentLeases,
  environments,
  issues,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { captureClientQueries, explainGenericPlan } from "./helpers/query-plan.js";
import { OWNABLE_KINDS } from "../services/recovery/ownership-registry.js";
import { nextEnvironmentCleanupAt } from "../services/environment-cleanup-state.js";
import { nextWarmSandboxStopAt } from "../services/warm-sandbox-expiry.js";
import { nextRetainedOrphanDueAt } from "../services/environment-retained-orphan-settlement.js";
import { orphanLoginLeases } from "../services/login-cleanup-state.js";

function findKind(id: string) {
  const kind = OWNABLE_KINDS.find((entry) => entry.id === id);
  if (!kind || !kind.listInProgress) throw new Error(`Missing ownable kind ${id}`);
  return { ...kind, listInProgress: kind.listInProgress };
}

describe("environment_leases query plans under force_generic_plan", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  let companyId: string;
  let agentId: string;
  let environmentId: string;
  let issueId: string;
  let terminalRunId: string;
  let shutdownLeaseId: string;
  let activeRunLeaseId: string;
  let loginProbeLeaseId: string;
  let teardownClaimLeaseId: string;
  let pendingCleanupLeaseId: string;
  let stopAndRetainLeaseId: string;
  let nativeExportResumeLeaseId: string;
  let warmRetainedLeaseId: string;
  let legacyRestoreHoldLeaseId: string;
  let retainedOrphanLeaseId: string;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-env-leases-plan-");
    db = createDb(temporary.connectionString, { maxConnections: 1, idleTimeoutSeconds: 0, maxLifetimeSeconds: 0 });
    companyId = randomUUID();
    agentId = randomUUID();
    environmentId = randomUUID();
    issueId = randomUUID();
    terminalRunId = randomUUID();
    shutdownLeaseId = randomUUID();
    activeRunLeaseId = randomUUID();
    loginProbeLeaseId = randomUUID();
    teardownClaimLeaseId = randomUUID();
    pendingCleanupLeaseId = randomUUID();
    stopAndRetainLeaseId = randomUUID();
    nativeExportResumeLeaseId = randomUUID();
    warmRetainedLeaseId = randomUUID();
    legacyRestoreHoldLeaseId = randomUUID();
    retainedOrphanLeaseId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Env Lease Plan Company",
      issuePrefix: `EL${companyId.slice(0, 6)}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Env Lease Plan Agent",
      status: "idle",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { enabled: true, intervalSec: 0, wakeOnDemand: true } },
    });

    await db.insert(environments).values({
      id: environmentId,
      name: "Env Lease Plan Sandbox",
      driver: "daytona",
      status: "active",
      config: {},
    });

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Env Lease Plan Issue",
      status: "done",
      assigneeAgentId: agentId,
    });

    await db.$client.unsafe(`
      INSERT INTO heartbeat_runs (
        id, company_id, agent_id, scope_kind, issue_id, native_issue_id,
        status, runtime_mode, error_code, created_at, updated_at, finished_at,
        context_snapshot, result_json, runner_profile_json
      ) VALUES (
        '${terminalRunId}'::uuid, '${companyId}'::uuid, '${agentId}'::uuid, 'issue',
        '${issueId}'::uuid, '${issueId}'::uuid,
        'succeeded', 'native', NULL,
        now() - interval '15 minutes', now() - interval '10 minutes', now() - interval '10 minutes',
        '{}'::jsonb, '{}'::jsonb, '{}'::jsonb
      )
    `);

    await db.$client.unsafe(`
      INSERT INTO environment_leases (
        id, company_id, environment_id, issue_id, heartbeat_run_id,
        status, lease_policy, provider, provider_lease_id,
        acquired_at, last_used_at, released_at, cleanup_status, metadata, created_at, updated_at
      )
      SELECT
        gen_random_uuid(),
        '${companyId}'::uuid,
        '${environmentId}'::uuid,
        '${issueId}'::uuid,
        CASE WHEN n % 40 = 0 THEN NULL ELSE '${terminalRunId}'::uuid END,
        CASE WHEN n % 10 = 0 THEN 'expired' WHEN n % 7 = 0 THEN 'failed' ELSE 'released' END,
        'ephemeral',
        'daytona',
        'hist-sbx-' || n::text,
        now() - (n || ' minutes')::interval,
        now() - (n || ' minutes')::interval,
        now() - (n || ' minutes')::interval,
        'success',
        jsonb_build_object(
          'driver', 'daytona',
          'agentId', '${agentId}',
          'remoteExecutionTermination', jsonb_build_object('state', 'destroyed')
        ),
        now() - (n || ' minutes')::interval,
        now() - (n || ' minutes')::interval
      FROM generate_series(1, 20000) AS n
    `);

    const now = new Date();
    const future = new Date(now.getTime() + 60 * 60_000);
    await db.insert(environmentLeases).values([
      {
        id: shutdownLeaseId,
        companyId,
        environmentId,
        issueId,
        heartbeatRunId: terminalRunId,
        status: "released",
        leasePolicy: "ephemeral",
        provider: "daytona",
        providerLeaseId: "sbx-shutdown",
        cleanupStatus: "success",
        metadata: {
          legacyShutdownWorkspaceSettlement: {
            schema: "paperclip.legacy-shutdown-workspace-settlement.v1",
            state: "pending",
            runId: terminalRunId,
            controllerBootId: "boot-1",
            deadlineAt: future.toISOString(),
          },
        },
      },
      {
        id: activeRunLeaseId,
        companyId,
        environmentId,
        issueId,
        heartbeatRunId: terminalRunId,
        status: "active",
        leasePolicy: "ephemeral",
        provider: "daytona",
        providerLeaseId: "sbx-active-run",
        metadata: {},
      },
      {
        id: loginProbeLeaseId,
        companyId,
        environmentId,
        heartbeatRunId: null,
        status: "active",
        leasePolicy: "ephemeral",
        provider: "daytona",
        providerLeaseId: "sbx-login-probe",
        metadata: { adapterLoginSessionId: "login-session-1" },
      },
      {
        id: teardownClaimLeaseId,
        companyId,
        environmentId,
        issueId,
        heartbeatRunId: terminalRunId,
        status: "pending_cleanup",
        leasePolicy: "ephemeral",
        provider: "daytona",
        providerLeaseId: "sbx-teardown-claim",
        cleanupStatus: "failed",
        metadata: {
          pendingCleanupInFlight: true,
          pendingCleanupAttemptId: "attempt-1",
          pendingCleanupLeaseExpiresAtMs: future.getTime(),
        },
      },
      {
        id: pendingCleanupLeaseId,
        companyId,
        environmentId,
        issueId,
        heartbeatRunId: terminalRunId,
        status: "pending_cleanup",
        leasePolicy: "ephemeral",
        provider: "daytona",
        providerLeaseId: "sbx-pending-cleanup",
        cleanupStatus: "failed",
        metadata: { pendingCleanupInFlight: false },
      },
      {
        id: stopAndRetainLeaseId,
        companyId,
        environmentId,
        issueId,
        heartbeatRunId: terminalRunId,
        status: "pending_cleanup",
        leasePolicy: "reuse_by_environment",
        provider: "daytona",
        providerLeaseId: "sbx-stop-retain",
        cleanupStatus: "failed",
        metadata: { sandboxStopAndRetain: { requestedAt: now.toISOString() } },
      },
      {
        id: nativeExportResumeLeaseId,
        companyId,
        environmentId,
        issueId,
        heartbeatRunId: terminalRunId,
        status: "pending_cleanup",
        leasePolicy: "ephemeral",
        provider: "daytona",
        providerLeaseId: "sbx-native-export",
        cleanupStatus: "failed",
        metadata: { nativeWorkspaceExportResume: { requestId: "req-1" } },
      },
      {
        id: warmRetainedLeaseId,
        companyId,
        environmentId,
        issueId,
        heartbeatRunId: terminalRunId,
        status: "retained",
        leasePolicy: "reuse_by_environment",
        provider: "daytona",
        providerLeaseId: "sbx-warm-retained",
        cleanupStatus: "success",
        metadata: { warmSandboxIdleTimeoutMs: 60_000 },
      },
      {
        id: legacyRestoreHoldLeaseId,
        companyId,
        environmentId,
        issueId,
        heartbeatRunId: terminalRunId,
        status: "retained",
        leasePolicy: "retain_on_failure",
        provider: "daytona",
        providerLeaseId: "sbx-legacy-restore",
        metadata: { workspaceRestoreRecovery: { schema: "v1" } },
      },
      {
        id: retainedOrphanLeaseId,
        companyId,
        environmentId,
        issueId,
        heartbeatRunId: terminalRunId,
        status: "released",
        leasePolicy: "ephemeral",
        provider: "daytona",
        providerLeaseId: "sbx-retained-orphan",
        cleanupStatus: "success",
        expiresAt: future,
        metadata: {
          orphanedRunLeaseRecovery: { recoveredAt: now.toISOString() },
          sandboxStopAndRetainReceipt: { stoppedAt: now.toISOString() },
          remoteExecutionTermination: {
            state: "stopped",
            leaseId: retainedOrphanLeaseId,
            runId: terminalRunId,
          },
        },
      },
    ]);

    await db.$client.unsafe("VACUUM ANALYZE environment_leases");
    await db.$client.unsafe("VACUUM ANALYZE heartbeat_runs");
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end({ timeout: 5 }).catch(() => {});
    await temporary?.cleanup();
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("uses legacy shutdown partial index with zero Seq Scans", async () => {
    const kind = findKind("legacy_shutdown_settlement_fence");
    const { result, queries } = await captureClientQueries(db, () => kind.listInProgress(db, 50, 0));
    expect(result.records.map((r) => r.recordId)).toEqual([shutdownLeaseId]);
    const leaseQuery = queries.find((q) => q.query.includes('"environment_leases"'));
    expect(leaseQuery).toBeDefined();
    const nodes = await explainGenericPlan(db, leaseQuery!);
    expect(nodes.some((n) => n.type === "Seq Scan" && n.relation === "environment_leases")).toBe(false);
    expect(nodes.some((n) => n.index === "environment_leases_legacy_shutdown_pending_idx")).toBe(true);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("uses live status partial index across ownership-registry lease kinds", async () => {
    const cases: Array<{ id: string; expected: string[] }> = [
      { id: "environment_run_lease_active", expected: [activeRunLeaseId] },
      { id: "environment_login_probe_lease", expected: [loginProbeLeaseId] },
      { id: "environment_teardown_claim", expected: [teardownClaimLeaseId] },
      {
        id: "environment_pending_cleanup",
        expected: [pendingCleanupLeaseId, stopAndRetainLeaseId, nativeExportResumeLeaseId].sort(),
      },
      { id: "environment_stop_and_retain_intent", expected: [stopAndRetainLeaseId] },
      { id: "environment_native_export_resume", expected: [nativeExportResumeLeaseId] },
      { id: "environment_retained_hold", expected: [warmRetainedLeaseId, legacyRestoreHoldLeaseId].sort() },
      { id: "legacy_restore_recovery_hold", expected: [legacyRestoreHoldLeaseId] },
    ];

    for (const entry of cases) {
      const kind = findKind(entry.id);
      const { result, queries } = await captureClientQueries(db, () => kind.listInProgress(db, 50, 0));
      expect(result.records.map((r) => r.recordId).sort()).toEqual(entry.expected);
      const leaseQuery = queries.find((q) => q.query.includes('"environment_leases"'));
      expect(leaseQuery).toBeDefined();
      const nodes = await explainGenericPlan(db, leaseQuery!);
      expect(nodes.some((n) => n.type === "Seq Scan" && n.relation === "environment_leases")).toBe(false);
      expect(nodes.some((n) => n.index === "environment_leases_live_status_id_idx")).toBe(true);
    }
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("uses retained orphan candidate partial index for listing and next due", async () => {
    const kind = findKind("environment_retained_orphan_sandbox");
    const { result, queries } = await captureClientQueries(db, () => kind.listInProgress(db, 50, 0));
    expect(result.records.map((r) => r.recordId)).toEqual([retainedOrphanLeaseId]);
    const listQuery = queries.find((q) => q.query.includes('"environment_leases"'));
    expect(listQuery).toBeDefined();
    const listNodes = await explainGenericPlan(db, listQuery!);
    expect(listNodes.some((n) => n.type === "Seq Scan" && n.relation === "environment_leases")).toBe(false);
    expect(listNodes.some((n) => n.index === "environment_leases_retained_orphan_candidate_idx")).toBe(true);

    const { queries: dueQueries } = await captureClientQueries(db, () => nextRetainedOrphanDueAt(db, new Date()));
    const dueQuery = dueQueries.find((q) => q.query.includes('"environment_leases"'));
    expect(dueQuery).toBeDefined();
    const dueNodes = await explainGenericPlan(db, dueQuery!);
    expect(dueNodes.some((n) => n.type === "Seq Scan" && n.relation === "environment_leases")).toBe(false);
    expect(dueNodes.some((n) => n.index === "environment_leases_retained_orphan_candidate_idx")).toBe(true);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("uses partial indexes for nextEnvironmentCleanupAt, nextWarmSandboxStopAt, and orphanLoginLeases", async () => {
    const cleanup = await captureClientQueries(db, () => nextEnvironmentCleanupAt(db));
    expect(cleanup.result).not.toBeNull();
    const cleanupQuery = cleanup.queries.find((q) => q.query.includes('"environment_leases"'));
    expect(cleanupQuery).toBeDefined();
    const cleanupNodes = await explainGenericPlan(db, cleanupQuery!);
    expect(cleanupNodes.some((n) => n.type === "Seq Scan" && n.relation === "environment_leases")).toBe(false);
    expect(cleanupNodes.some((n) => n.index === "environment_leases_live_status_id_idx")).toBe(true);

    const warm = await captureClientQueries(db, () => nextWarmSandboxStopAt(db));
    expect(warm.result).not.toBeNull();
    const warmQuery = warm.queries.find((q) => q.query.includes('"environment_leases"'));
    expect(warmQuery).toBeDefined();
    const warmNodes = await explainGenericPlan(db, warmQuery!);
    expect(warmNodes.some((n) => n.type === "Seq Scan" && n.relation === "environment_leases")).toBe(false);
    expect(warmNodes.some((n) => n.index === "environment_leases_live_status_id_idx")).toBe(true);

    const login = await captureClientQueries(db, () => orphanLoginLeases(db));
    expect(login.result.map((r) => r.providerLeaseId)).toEqual(["sbx-login-probe"]);
    const loginQuery = login.queries.find((q) => q.query.includes('"environment_leases"'));
    expect(loginQuery).toBeDefined();
    const loginNodes = await explainGenericPlan(db, loginQuery!);
    expect(loginNodes.some((n) => n.type === "Seq Scan" && n.relation === "environment_leases")).toBe(false);
    expect(loginNodes.some((n) => n.index === "environment_leases_orphan_login_idx")).toBe(true);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
});
