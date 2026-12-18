import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  completionContracts,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  environmentLeases,
  environments,
  externalObjectMentions,
  externalObjects,
  issues,
  nativeRunFinalizations,
  statusDecisions,
  statusDecisionEffects,
  workAssessments,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { captureClientQueries, captureTransactionQueries, explainGenericPlan } from "./helpers/query-plan.js";
import { OWNABLE_KINDS } from "../services/recovery/ownership-registry.js";
import { nativeEnvironmentSettlementWork } from "../services/native-runtime/native-environment-settlement-work.js";
import { nativeRunProjectionWork } from "../services/native-runtime/native-run-projection-work.js";
import { registerNativePendingEffectWork } from "../services/native-runtime/native-pending-effect-work.js";
import { notifyEnvironmentCleanup } from "../services/environment-cleanup-notifications.js";
import { externalObjectService } from "../services/external-objects.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";

function findKind(id: string) {
  const kind = OWNABLE_KINDS.find((entry) => entry.id === id);
  if (!kind || !kind.listInProgress) throw new Error(`Missing ownable kind ${id}`);
  return { ...kind, listInProgress: kind.listInProgress };
}

describe("finalizations, leases, and external_objects scan storm regressions", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  let companyId: string;
  let agentId: string;
  let environmentId: string;
  let issueId: string;
  let contractId: string;
  let activeSettlementRunId1: string;
  let activeSettlementRunId2: string;
  let observedFailedRunId: string;
  let unprojectedRunId: string;
  let supersededRunningRunId: string;
  let pendingEffectRunId: string;
  let peerActiveLeaseId: string;
  let peerReleasedLeaseId: string;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-finalization-scans-perf-");
    db = createDb(temporary.connectionString, { maxConnections: 1, idleTimeoutSeconds: 0, maxLifetimeSeconds: 0 });
    companyId = randomUUID();
    agentId = randomUUID();
    environmentId = randomUUID();
    issueId = randomUUID();
    contractId = randomUUID();
    activeSettlementRunId1 = randomUUID();
    activeSettlementRunId2 = randomUUID();
    observedFailedRunId = randomUUID();
    unprojectedRunId = randomUUID();
    supersededRunningRunId = randomUUID();
    pendingEffectRunId = randomUUID();
    peerActiveLeaseId = randomUUID();
    peerReleasedLeaseId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Scan Storm Perf Company",
      issuePrefix: `SS${companyId.slice(0, 6)}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Scan Storm Perf Agent",
      status: "idle",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { enabled: true, intervalSec: 0, wakeOnDemand: true } },
    });

    await db.insert(environments).values({
      id: environmentId,
      name: "Scan Storm Sandbox",
      driver: "daytona",
      status: "active",
      config: {},
    });

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Scan Storm Issue",
      status: "in_progress",
      assigneeAgentId: agentId,
    });

    await db.insert(completionContracts).values({
      id: contractId,
      companyId,
      issueId,
      revision: 1,
      schemaVersion: "v1",
      policyVersion: "v1",
      risk: "low",
      completionAuthority: "agent",
      incompleteCriteriaPolicy: "block",
      contractJson: { schema: "paperclip.completion_contract.v1" },
      canonicalSha256: "a".repeat(64),
      createdByActorType: "system",
      createdByActorId: "test",
    });

    // Seed 1,500 historical cleanly committed native runs + accepted results + released leases
    // so PostgreSQL planner has realistic cardinality and chooses partial/narrow indexes.
    await db.$client.unsafe(`
      WITH series AS (
        SELECT
          n,
          gen_random_uuid() AS run_id,
          gen_random_uuid() AS result_id,
          gen_random_uuid() AS assessment_id,
          gen_random_uuid() AS decision_id
        FROM generate_series(1, 1500) AS n
      ),
      ins_runs AS (
        INSERT INTO heartbeat_runs (
          id, company_id, agent_id, scope_kind, issue_id, native_issue_id,
          completion_contract_id, completion_contract_sha256,
          status, runtime_mode, native_phase, created_at, updated_at, finished_at,
          context_snapshot, result_json, runner_profile_json
        )
        SELECT
          run_id, '${companyId}'::uuid, '${agentId}'::uuid, 'issue', '${issueId}'::uuid, '${issueId}'::uuid,
          '${contractId}'::uuid, '${"a".repeat(64)}',
          'succeeded', 'native', 'committed',
          now() - (n || ' minutes')::interval, now() - (n || ' minutes')::interval, now() - (n || ' minutes')::interval,
          jsonb_build_object('issueId', '${issueId}'),
          jsonb_build_object('finalizationPhase', 'committed'),
          jsonb_build_object('nativeResourceDisposition', 'stop_and_retain')
        FROM series
        RETURNING id
      ),
      ins_results AS (
        INSERT INTO native_run_results (
          id, company_id, issue_id, run_id, completion_contract_id,
          server_fingerprint, schema_status, result_json, canonical_sha256
        )
        SELECT
          result_id, '${companyId}'::uuid, '${issueId}'::uuid, run_id, '${contractId}'::uuid,
          'fp-' || n::text, 'accepted',
          jsonb_build_object(
            'terminal', jsonb_build_object('runTerminalState', 'succeeded', 'turnTerminalState', 'completed'),
            'result', jsonb_build_object('schema', 'paperclip.run_result.v1', 'reportedWorkDisposition', 'completed', 'summary', repeat('x', 400))
          ),
          md5(n::text) || md5(n::text)
        FROM series
        RETURNING id
      ),
      ins_fin AS (
        INSERT INTO native_run_finalizations (
          run_id, company_id, issue_id, phase, result_id,
          failure_detail, recovery_history
        )
        SELECT
          run_id, '${companyId}'::uuid, '${issueId}'::uuid, 'committed', result_id,
          jsonb_build_object('note', repeat('f', 500)),
          jsonb_build_array(jsonb_build_object('disposition', 'completed', 'detail', repeat('r', 200)))
        FROM series
        RETURNING run_id
      )
      INSERT INTO environment_leases (
        id, company_id, environment_id, issue_id, heartbeat_run_id,
        status, lease_policy, provider, provider_lease_id, cleanup_status,
        metadata
      )
      SELECT
        gen_random_uuid(), '${companyId}'::uuid, '${environmentId}'::uuid, '${issueId}'::uuid, run_id,
        'released', 'ephemeral', 'daytona', 'hist-sbx-' || n::text, 'success',
        jsonb_build_object('driver', 'daytona', 'blob', repeat('m', 300))
      FROM series
    `);

    // 2 committed runs with active environment leases (must be found by nativeEnvironmentSettlementWork)
    for (const runId of [activeSettlementRunId1, activeSettlementRunId2]) {
      const resultId = randomUUID();
      await db.$client.unsafe(`
        INSERT INTO heartbeat_runs (
          id, company_id, agent_id, scope_kind, issue_id, native_issue_id,
          completion_contract_id, completion_contract_sha256,
          status, runtime_mode, native_phase, created_at, updated_at, finished_at,
          context_snapshot, result_json, runner_profile_json
        ) VALUES (
          '${runId}'::uuid, '${companyId}'::uuid, '${agentId}'::uuid, 'issue', '${issueId}'::uuid, '${issueId}'::uuid,
          '${contractId}'::uuid, '${"a".repeat(64)}',
          'succeeded', 'native', 'committed', now(), now(), now(),
          '{}'::jsonb, '{"finalizationPhase":"committed"}'::jsonb, '{"nativeResourceDisposition":"destroy"}'::jsonb
        );
        INSERT INTO native_run_results (
          id, company_id, issue_id, run_id, completion_contract_id,
          server_fingerprint, schema_status, result_json, canonical_sha256
        ) VALUES (
          '${resultId}'::uuid, '${companyId}'::uuid, '${issueId}'::uuid, '${runId}'::uuid, '${contractId}'::uuid,
          'fp-${runId}', 'accepted',
          '{"terminal":{"runTerminalState":"succeeded"},"result":{"schema":"paperclip.run_result.v1"}}'::jsonb,
          '${"b".repeat(64)}'
        );
        INSERT INTO native_run_finalizations (run_id, company_id, issue_id, phase, result_id)
        VALUES ('${runId}'::uuid, '${companyId}'::uuid, '${issueId}'::uuid, 'committed', '${resultId}'::uuid);
        INSERT INTO environment_leases (
          id, company_id, environment_id, issue_id, heartbeat_run_id,
          status, lease_policy, provider, provider_lease_id
        ) VALUES (
          gen_random_uuid(), '${companyId}'::uuid, '${environmentId}'::uuid, '${issueId}'::uuid, '${runId}'::uuid,
          'active', 'ephemeral', 'daytona', 'active-sbx-${runId}'
        );
      `);
    }

    // 1 expired observed failed run with remoteWorkspace prepared and confirmed stop-and-retain lease
    const observedLeaseId = randomUUID();
    const observedAcquiredAt = new Date(Date.now() - 10 * 60_000).toISOString();
    const observedConfirmedAt = new Date(Date.now() - 6 * 60_000).toISOString();
    const observedReleasedAt = new Date(Date.now() - 5 * 60_000).toISOString();
    await db.$client.unsafe(`
      INSERT INTO heartbeat_runs (
        id, company_id, agent_id, scope_kind, issue_id, native_issue_id,
        status, runtime_mode, created_at, updated_at, finished_at,
        context_snapshot, result_json, runner_profile_json
      ) VALUES (
        '${observedFailedRunId}'::uuid, '${companyId}'::uuid, '${agentId}'::uuid, 'issue', '${issueId}'::uuid, '${issueId}'::uuid,
        'failed', 'native', now() - interval '10 minutes', now() - interval '5 minutes', now() - interval '5 minutes',
        '{}'::jsonb, '{}'::jsonb,
        '{"remoteWorkspace":{"schema":"paperclip.remote-workspace-run.v1","state":"prepared"}}'::jsonb
      );
      INSERT INTO native_run_finalizations (
        run_id, company_id, issue_id, phase, lease_owner, lease_expires_at
      ) VALUES (
        '${observedFailedRunId}'::uuid, '${companyId}'::uuid, '${issueId}'::uuid, 'observed',
        'native-runner:dead', now() - interval '5 minutes'
      );
      INSERT INTO environment_leases (
        id, company_id, environment_id, issue_id, heartbeat_run_id,
        status, lease_policy, provider, provider_lease_id, cleanup_status,
        acquired_at, released_at, metadata
      ) VALUES (
        '${observedLeaseId}'::uuid, '${companyId}'::uuid, '${environmentId}'::uuid, '${issueId}'::uuid, '${observedFailedRunId}'::uuid,
        'released', 'ephemeral', 'daytona', 'observed-sbx-1', 'success',
        '${observedAcquiredAt}'::timestamptz, '${observedReleasedAt}'::timestamptz,
        '${JSON.stringify({
          pluginId: "plugin-daytona",
          remoteExecutionTermination: {
            schema: "paperclip.remote-termination.v1",
            state: "stopped",
            companyId,
            runId: observedFailedRunId,
            leaseId: observedLeaseId,
            provider: "daytona",
            providerLeaseId: "observed-sbx-1",
            confirmedAt: observedConfirmedAt,
          },
          sandboxStopAndRetainReceipt: {
            schema: "paperclip.sandbox-stop-and-retain-receipt.v1",
            companyId,
            runId: observedFailedRunId,
            leaseId: observedLeaseId,
            provider: "daytona",
            providerLeaseId: "observed-sbx-1",
            requestId: "req-observed-1",
            confirmedAt: observedConfirmedAt,
            pluginId: "plugin-daytona",
            method: "environmentStopLease",
          },
        })}'::jsonb
      );
    `);

    // 1 committed run that still needs run projection (heartbeat_runs.status = 'running')
    const unprojResultId = randomUUID();
    await db.$client.unsafe(`
      INSERT INTO heartbeat_runs (
        id, company_id, agent_id, scope_kind, issue_id, native_issue_id,
        completion_contract_id, completion_contract_sha256,
        status, runtime_mode, native_phase, created_at, updated_at,
        context_snapshot, result_json, runner_profile_json
      ) VALUES (
        '${unprojectedRunId}'::uuid, '${companyId}'::uuid, '${agentId}'::uuid, 'issue', '${issueId}'::uuid, '${issueId}'::uuid,
        '${contractId}'::uuid, '${"a".repeat(64)}',
        'running', 'native', 'observed', now(), now(),
        '{}'::jsonb, '{}'::jsonb, '{}'::jsonb
      );
      INSERT INTO native_run_results (
        id, company_id, issue_id, run_id, completion_contract_id,
        server_fingerprint, schema_status, result_json, canonical_sha256
      ) VALUES (
        '${unprojResultId}'::uuid, '${companyId}'::uuid, '${issueId}'::uuid, '${unprojectedRunId}'::uuid, '${contractId}'::uuid,
        'fp-unproj', 'accepted',
        '{"terminal":{"runTerminalState":"succeeded"},"result":{"schema":"paperclip.run_result.v1"}}'::jsonb,
        '${"c".repeat(64)}'
      );
      INSERT INTO native_run_finalizations (run_id, company_id, issue_id, phase, result_id)
      VALUES ('${unprojectedRunId}'::uuid, '${companyId}'::uuid, '${issueId}'::uuid, 'committed', '${unprojResultId}'::uuid);
    `);

    // 1 superseded run still running
    await db.$client.unsafe(`
      INSERT INTO heartbeat_runs (
        id, company_id, agent_id, scope_kind, issue_id, native_issue_id,
        status, runtime_mode, created_at, updated_at,
        context_snapshot, result_json, runner_profile_json
      ) VALUES (
        '${supersededRunningRunId}'::uuid, '${companyId}'::uuid, '${agentId}'::uuid, 'issue', '${issueId}'::uuid, '${issueId}'::uuid,
        'running', 'native', now(), now(),
        '{}'::jsonb, '{}'::jsonb, '{}'::jsonb
      );
      INSERT INTO native_run_finalizations (run_id, company_id, issue_id, phase, failure_code)
      VALUES ('${supersededRunningRunId}'::uuid, '${companyId}'::uuid, '${issueId}'::uuid, 'terminal_failure', 'native_finalization_superseded');
    `);

    // 1 run with a pending status_decision_effect
    const peResultId = randomUUID();
    const peAssessmentId = randomUUID();
    const peDecisionId = randomUUID();
    await db.$client.unsafe(`
      INSERT INTO heartbeat_runs (
        id, company_id, agent_id, scope_kind, issue_id, native_issue_id,
        completion_contract_id, completion_contract_sha256,
        status, runtime_mode, native_phase, created_at, updated_at, finished_at,
        context_snapshot, result_json, runner_profile_json
      ) VALUES (
        '${pendingEffectRunId}'::uuid, '${companyId}'::uuid, '${agentId}'::uuid, 'issue', '${issueId}'::uuid, '${issueId}'::uuid,
        '${contractId}'::uuid, '${"a".repeat(64)}',
        'succeeded', 'native', 'committed', now(), now(), now(),
        '{}'::jsonb, '{"finalizationPhase":"committed"}'::jsonb, '{}'::jsonb
      );
      INSERT INTO native_run_results (
        id, company_id, issue_id, run_id, completion_contract_id,
        server_fingerprint, schema_status, result_json, canonical_sha256
      ) VALUES (
        '${peResultId}'::uuid, '${companyId}'::uuid, '${issueId}'::uuid, '${pendingEffectRunId}'::uuid, '${contractId}'::uuid,
        'fp-pe', 'accepted',
        '{"terminal":{"runTerminalState":"succeeded"},"result":{"schema":"paperclip.run_result.v1"}}'::jsonb,
        '${"d".repeat(64)}'
      );
    `);
    await db.insert(workAssessments).values({
      id: peAssessmentId,
      companyId,
      issueId,
      runId: pendingEffectRunId,
      resultId: peResultId,
      contractId,
      triggerKind: "run_result",
      triggerActorCompanyId: companyId,
      priorIssueStatus: "in_progress",
      priorStatusVersion: 1,
      policyVersion: "v1",
      assessmentJson: {},
      inputDigest: "e".repeat(64),
    });
    await db.insert(statusDecisions).values({
      id: peDecisionId,
      companyId,
      issueId,
      runId: pendingEffectRunId,
      assessmentId: peAssessmentId,
      decisionVersion: 1,
      policyVersion: "v1",
      fromStatus: "in_progress",
      toStatus: "in_review",
      reasonCode: "completed",
      applicationState: "applied",
      decisionJson: {},
      decisionDigest: "f".repeat(64),
    });
    await db.insert(nativeRunFinalizations).values({
      runId: pendingEffectRunId,
      companyId,
      issueId,
      phase: "committed",
      resultId: peResultId,
      assessmentId: peAssessmentId,
      decisionId: peDecisionId,
      nextAttemptAt: new Date(Date.now() + 60_000),
    });
    await db.insert(statusDecisionEffects).values({
      companyId,
      issueId,
      decisionId: peDecisionId,
      ordinal: 1,
      effectKind: "wake_agent",
      targetType: "agent",
      idempotencyKey: `pe-${pendingEffectRunId}`,
      payload: {},
      deliveryState: "pending",
    });

    // Seed 1,500 historical delivered status_decision_effects so PostgreSQL planner sees
    // realistic cardinality and chooses status_decision_effects_pending_delivery_idx.
    const histAssessmentId = randomUUID();
    const histEffectDecisionId = randomUUID();
    await db.insert(workAssessments).values({
      id: histAssessmentId,
      companyId,
      issueId,
      runId: pendingEffectRunId,
      resultId: peResultId,
      contractId,
      triggerKind: "run_result",
      triggerActorCompanyId: companyId,
      priorIssueStatus: "in_progress",
      priorStatusVersion: 1,
      policyVersion: "v1",
      assessmentJson: {},
      inputDigest: "h".repeat(64),
    });
    await db.insert(statusDecisions).values({
      id: histEffectDecisionId,
      companyId,
      issueId,
      runId: pendingEffectRunId,
      assessmentId: histAssessmentId,
      decisionVersion: 2,
      policyVersion: "v1",
      fromStatus: "in_progress",
      toStatus: "in_review",
      reasonCode: "completed",
      applicationState: "applied",
      decisionJson: {},
      decisionDigest: "g".repeat(64),
    });
    await db.$client.unsafe(`
      INSERT INTO status_decision_effects (
        company_id, issue_id, decision_id, ordinal, effect_kind, target_type,
        idempotency_key, payload, delivery_state, delivered_at
      )
      SELECT
        '${companyId}'::uuid, '${issueId}'::uuid, '${histEffectDecisionId}'::uuid, n, 'wake_agent', 'agent',
        'hist-pe-' || n::text, '{}'::jsonb, 'delivered', now() - (n || ' minutes')::interval
      FROM generate_series(1, 1500) AS n
    `);

    // Peer environment leases sharing a providerLeaseId for notifyEnvironmentCleanup test
    await db.insert(environmentLeases).values([
      {
        id: peerActiveLeaseId,
        companyId,
        environmentId,
        issueId,
        status: "active",
        leasePolicy: "reuse_by_environment",
        provider: "daytona",
        providerLeaseId: "shared-peer-sbx",
      },
      {
        id: peerReleasedLeaseId,
        companyId,
        environmentId,
        issueId,
        status: "released",
        leasePolicy: "reuse_by_environment",
        provider: "daytona",
        providerLeaseId: "shared-peer-sbx",
      },
    ]);

    // External objects for summary projection + refresh spin tests
    const extObjId = randomUUID();
    await db.insert(externalObjects).values({
      id: extObjId,
      companyId,
      providerKey: "github",
      objectType: "pull_request",
      externalId: "acme/repo#pull/99",
      displayKey: "acme/repo#99",
      displayTitle: "Perf PR",
      statusCategory: "open",
      statusTone: "info",
      liveness: "fresh",
      isTerminal: false,
      data: { hugePayload: "z".repeat(500) },
      nextRefreshAt: new Date(Date.now() + 60_000),
    });
    await db.insert(externalObjectMentions).values({
      companyId,
      sourceIssueId: issueId,
      sourceKind: "description",
      matchedTextRedacted: "https://github.com/acme/repo/pull/99",
      sanitizedDisplayUrl: "https://github.com/acme/repo/pull/99",
      canonicalIdentityHash: "h".repeat(64),
      canonicalIdentity: { providerKey: "github", objectType: "pull_request", externalId: "acme/repo#pull/99" },
      objectId: extObjId,
      providerKey: "github",
      detectorKey: "github",
      objectType: "pull_request",
    });

    await db.$client.unsafe(
      "ANALYZE heartbeat_runs, native_run_finalizations, native_run_results, environment_leases, status_decision_effects, external_objects, external_object_mentions",
    );
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await temporary?.cleanup();
  });

  it("nativeEnvironmentSettlementWork anchors on live environment_leases and observed_lease_idx with O(1) queries", async () => {
    const work = nativeEnvironmentSettlementWork(db, async () => {});
    const { result, queries } = await captureClientQueries(db, () => work.load({ companyId }));

    const foundIds = result.map((entry) => entry.id).sort();
    expect(foundIds).toEqual([activeSettlementRunId1, activeSettlementRunId2, observedFailedRunId].sort());

    // Previously ran 1 full-company join + N per-row nextRunLeaseReleaseAt/lease queries (4+ queries).
    // Now runs at most 3 bounded queries total regardless of how many active/observed runs exist.
    expect(queries.length).toBeLessThanOrEqual(3);

    // Every query plan under force_generic_plan must use an index, never Seq Scan on the 1,500-row tables.
    const nodes = (await Promise.all(queries.map((q) => explainGenericPlan(db, q)))).flat();
    const indexes = nodes.map((n) => n.index).filter(Boolean);
    expect(indexes).toContain("environment_leases_live_status_id_idx");
    expect(indexes).toContain("native_run_finalizations_observed_lease_idx");
    expect(nodes.some((n) => n.type === "Seq Scan" && n.relation === "native_run_finalizations")).toBe(false);
  });

  it("nativeRunProjectionWork avoids probing native_run_results for cleanly committed runs", async () => {
    const work = nativeRunProjectionWork(db);
    const { result, queries } = await captureClientQueries(db, () => work.load({ companyId }));

    const foundIds = result.map((entry) => entry.id).sort();
    expect(foundIds).toEqual([unprojectedRunId, supersededRunningRunId].sort());

    // Check actual execution stats: native_run_results must NOT be probed for all 1,500 clean runs.
    let totalResultLoops = 0;
    for (const q of queries) {
      if (!q.query.includes("native_run_results")) continue;
      const nodes = await explainGenericPlan(db, q);
      for (const n of nodes) {
        if (n.relation === "native_run_results") totalResultLoops += n.loops ?? 0;
      }
    }
    expect(totalResultLoops).toBeLessThan(20);
  });

  it("ownership-registry uses partial indexes and narrow projections without wide JSONB columns", async () => {
    const nrfKinds = [
      {
        id: "native_executor_claim",
        expectedIndexes: ["native_run_finalizations_active_lease_owner_idx", "native_run_finalizations_observed_lease_idx"],
        forbidLeaseHolder: true,
      },
      {
        id: "native_accepted_result_lease",
        expectedIndexes: ["native_run_finalizations_accepted_result_lease_idx", "native_run_finalizations_active_lease_owner_idx"],
        forbidLeaseHolder: true,
      },
      {
        id: "native_finalizer_lease",
        expectedIndexes: ["native_run_finalizations_finalizer_lease_idx", "native_run_finalizations_active_lease_owner_idx"],
        forbidLeaseHolder: false,
      },
      {
        id: "native_cleanup_lease",
        expectedIndexes: ["native_run_finalizations_cleanup_lease_idx", "native_run_finalizations_active_lease_owner_idx"],
        forbidLeaseHolder: false,
      },
    ] as const;

    for (const spec of nrfKinds) {
      const kind = findKind(spec.id);
      const { queries } = await captureClientQueries(db, () => kind.listInProgress(db, 100, 0));
      const nrfQuery = queries.find((q) => q.query.includes("native_run_finalizations"));
      expect(nrfQuery, `${spec.id} should query native_run_finalizations`).toBeDefined();
      expect(nrfQuery!.query).not.toContain('"failure_detail"');
      expect(nrfQuery!.query).not.toContain('"recovery_history"');
      if (spec.forbidLeaseHolder) {
        expect(nrfQuery!.query).not.toContain('"lease_holder"');
      }
      const nodes = await explainGenericPlan(db, nrfQuery!);
      expect(nodes.some((n) => n.type === "Seq Scan" && n.relation === "native_run_finalizations")).toBe(false);
      const usedIndexes = nodes.map((n) => n.index).filter((i): i is string => Boolean(i));
      expect(
        usedIndexes.some((idx) => (spec.expectedIndexes as readonly string[]).includes(idx)),
        `${spec.id} used indexes ${JSON.stringify(usedIndexes)}`,
      ).toBe(true);
    }

    // runKind must not select runner_profile_json
    const accountingDebt = findKind("run_accounting_debt");
    const { queries: runQueries } = await captureClientQueries(db, () => accountingDebt.listInProgress(db, 100, 0));
    expect(runQueries[0]!.query).not.toContain('"runner_profile_json"');

    // non-metadata leaseKinds must not select metadata column
    const retainedHold = findKind("environment_retained_hold");
    const { queries: leaseQueries } = await captureClientQueries(db, () => retainedHold.listInProgress(db, 100, 0));
    expect(leaseQueries[0]!.query).not.toContain('"metadata"');
  });

  it("nativePendingEffectWork uses partial indexes on status_decision_effects and native_run_finalizations", async () => {
    const errors: unknown[] = [];
    const coordinator = createDeliveryWorkCoordinator({
      owner: db,
      canRun: () => true,
      onError: (err) => errors.push(err),
    });
    const { queries } = await captureClientQueries(db, async () => {
      const worker = registerNativePendingEffectWork(db, coordinator, () => true);
      await worker.ready;
      await coordinator.stop();
    });
    expect(errors).toEqual([]);
    const pendingQuery = queries.find((q) => q.query.includes("status_decision_effects"));
    expect(pendingQuery).toBeDefined();
    const nodes = await explainGenericPlan(db, pendingQuery!);
    expect(nodes.map((n) => n.index)).toContain("status_decision_effects_pending_delivery_idx");
  });

  it("notifyEnvironmentCleanup peer lookup uses provider_lease_idx instead of broad lease scan", async () => {
    const { queries } = await captureTransactionQueries(db, (wrappedDb) =>
      wrappedDb.transaction((tx) => notifyEnvironmentCleanup(tx, { companyId, leaseId: peerReleasedLeaseId })),
    );
    const peerQuery = queries.find((q) => q.query.includes("environment_leases") && q.query.includes("provider_lease_id"));
    expect(peerQuery).toBeDefined();
    const nodes = await explainGenericPlan(db, peerQuery!);
    expect(nodes.map((n) => n.index)).toContain("environment_leases_provider_lease_idx");
    expect(nodes.some((n) => n.type === "Seq Scan" && n.relation === "environment_leases")).toBe(false);
  });

  it("externalObjectService.getIssueSummaries omits wide data JSONB and preserves summary payload", async () => {
    const svc = externalObjectService(db, { github: false });
    const { result, queries } = await captureClientQueries(db, () => svc.getIssueSummaries(companyId, [issueId]));
    const summary = result.get(issueId);
    expect(summary).toBeDefined();
    expect(summary!.total).toBe(1);
    expect(summary!.objects[0]).toMatchObject({
      providerKey: "github",
      objectType: "pull_request",
      displayKey: "acme/repo#99",
      displayTitle: "Perf PR",
      statusCategory: "open",
      statusTone: "info",
      liveness: "fresh",
      isTerminal: false,
    });
    const objQuery = queries.find((q) => q.query.includes("external_objects"));
    expect(objQuery).toBeDefined();
    expect(objQuery!.query).not.toContain('"data"');
    expect(objQuery!.query).not.toContain('"refresh_token"');
  });

  it("externalObjectService.registerRefreshWork preserves retry floor across persistRefresh reload notifications", async () => {
    const slowObjId = randomUUID();
    await db.insert(externalObjects).values({
      id: slowObjId,
      companyId,
      providerKey: "slow_test",
      objectType: "ticket",
      externalId: "slow/1",
      displayKey: "SLOW-1",
      displayTitle: "Slow TTL",
      statusCategory: "open",
      statusTone: "info",
      liveness: "unknown",
      isTerminal: false,
      data: {},
      nextRefreshAt: new Date(Date.now() - 10_000),
    });
    await db.insert(externalObjectMentions).values({
      companyId,
      sourceIssueId: issueId,
      sourceKind: "description",
      matchedTextRedacted: "https://slow.example/1",
      sanitizedDisplayUrl: "https://slow.example/1",
      canonicalIdentityHash: "s".repeat(64),
      canonicalIdentity: { providerKey: "slow_test", objectType: "ticket", externalId: "slow/1" },
      objectId: slowObjId,
      providerKey: "slow_test",
      detectorKey: "slow_test",
      objectType: "ticket",
    });

    let resolveCount = 0;
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    const svc = externalObjectService(db, {
      github: false,
      resolvers: [
        {
          providerKey: "slow_test",
          objectType: "ticket",
          resolve: async () => {
            resolveCount += 1;
            // Advance both Date.now() and new Date() past the 1s TTL (computed from `new Date()`
            // at refresh start) without sleeping on the real clock.
            vi.setSystemTime(Date.now() + 2_000);
            return {
              ok: true,
              snapshot: {
                statusCategory: "open",
                statusTone: "info",
                isTerminal: false,
                ttlSeconds: 1,
              },
            };
          },
        },
      ],
    });

    const errors: unknown[] = [];
    const coordinator = createDeliveryWorkCoordinator({
      owner: db,
      canRun: () => true,
      onError: (err) => errors.push(err),
    });
    try {
      const worker = svc.registerRefreshWork(coordinator, () => true);
      await worker.ready;
      // Let the persistRefresh() settled notification trigger a reload pass.
      await new Promise((r) => setTimeout(r, 100));
      expect(errors).toEqual([]);
      expect(resolveCount).toBe(1);
      const nextWake = coordinator.nextWakeAt();
      expect(nextWake).not.toBeNull();
      expect(nextWake! - Date.now()).toBeGreaterThan(2_000);
    } finally {
      await coordinator.stop();
      vi.useRealTimers();
    }
  });
});
