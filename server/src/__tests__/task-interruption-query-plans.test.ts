import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  agentWakeupRequests,
  approvals,
  companies,
  createDb,
  applyPendingMigrations,
  executionWorkspaces,
  executionWorkspaceSnapshots,
  heartbeatRuns,
  issueApprovals,
  issueComments,
  issueRecoveryActions,
  issues,
  projects,
  workspaceOperations,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
} from "@paperclipai/db";
import { NATIVE_AGENT_BLOCKER_HANDOFF_CODE } from "../services/native-runtime/native-agent-blocker.js";
import { createRunSecretRedactionRegistry } from "../services/run-secret-redaction.js";
import { taskInterruptionPresentations } from "../services/task-interruption-presentation.js";
import { REMOTE_WORKSPACE_CAPTURE_POLICY_VERSION } from "../services/remote-workspace-snapshot-archive.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { captureClientQueries, explainGenericPlan } from "./helpers/query-plan.js";

const externalDatabaseUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_TASK_INTERRUPTION_TEST_DATABASE_URL");
const support = externalDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("task interruption query plans and sub-phases", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    if (externalDatabaseUrl) await applyPendingMigrations(externalDatabaseUrl);
    database = externalDatabaseUrl
      ? { connectionString: externalDatabaseUrl, cleanup: async () => {} }
      : await startEmbeddedPostgresTestDatabase("interruption-query-plans-");
    db = createDb(database.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });

  it("keeps generic plans indexed, short-circuits lateral fallback scans, skips admission waits for started tasks, preserves blocked/retry resultJson, and reports OTel sub-phases", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Plan proof", issuePrefix: `P${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Plan agent", adapterType: "paperclip_runner" });
    const [
      startedTodo,
      unstartedTodo,
      blockedSucceeded,
      failedWithApproval,
      nonObjectResult,
      blockedAuthRunning,
      scheduledRetryTask,
      noiseIssue,
    ] = await db
      .insert(issues)
      .values([
        { companyId, title: "Started todo", status: "todo", assigneeAgentId: agentId },
        { companyId, title: "Unstarted todo", status: "todo", assigneeAgentId: agentId },
        { companyId, title: "Blocked after success", status: "blocked", assigneeAgentId: agentId },
        { companyId, title: "Failed with approval", status: "in_progress", assigneeAgentId: agentId },
        { companyId, title: "Non-object resultJson", status: "in_progress", assigneeAgentId: agentId },
        { companyId, title: "Blocked auth running", status: "in_progress", assigneeAgentId: agentId },
        { companyId, title: "Scheduled retry task", status: "in_progress", assigneeAgentId: agentId },
        { companyId, title: "Background history", status: "done", assigneeAgentId: agentId },
      ])
      .returning();

    // Seed realistic multi-issue native + legacy run history so PostgreSQL's generic planner sees
    // realistic cardinality across issue_id and context_snapshot->>'issueId' and selects the B-tree indexes.
    await db.$client`
      with noise_issues as (
        insert into issues (company_id, title, status, assignee_agent_id)
        select ${companyId}, 'History ' || g, 'done', ${agentId}
        from generate_series(1, 200) g
        returning id
      ),
      numbered as (
        select id, row_number() over () as rn from noise_issues
      )
      insert into heartbeat_runs (company_id, agent_id, scope_kind, runtime_mode, native_issue_id, issue_id, status, created_at, finished_at, context_snapshot, result_json)
      select ${companyId}, ${agentId}, 'issue', 'native', n.id, n.id, 'succeeded',
        now() - ((700 - (n.rn * 3 + r)) * interval '1 minute'),
        now() - ((700 - (n.rn * 3 + r)) * interval '1 minute') + interval '10 seconds',
        jsonb_build_object('issueId', n.id::text), jsonb_build_object('ok', true)
      from numbered n cross join generate_series(1, 3) r
    `;
    await db.$client`
      insert into heartbeat_runs (company_id, agent_id, scope_kind, runtime_mode, native_issue_id, issue_id, status, created_at, finished_at, context_snapshot, result_json)
      select ${companyId}, ${agentId}, 'company', 'legacy', null, null, 'succeeded',
        now() - ((900 - g) * interval '1 minute'), now() - ((900 - g) * interval '1 minute') + interval '10 seconds',
        jsonb_build_object('issueId', gen_random_uuid()::text), jsonb_build_object('ok', true)
      from generate_series(1, 200) g
    `;
    // Seed 25 native runs (with native_issue_id, issue_id, and context_snapshot.issueId all set) on startedTodo
    // so firstClassCandidate and legacyCandidate must short-circuit via created_at >= native.created_at.
    await db.$client`
      insert into heartbeat_runs (company_id, agent_id, scope_kind, runtime_mode, native_issue_id, issue_id, status, created_at, finished_at, context_snapshot, result_json)
      select ${companyId}, ${agentId}, 'issue', 'native', ${startedTodo!.id}, ${startedTodo!.id}, 'succeeded',
        now() - ((30 - g) * interval '1 minute'), now() - ((30 - g) * interval '1 minute') + interval '10 seconds',
        jsonb_build_object('issueId', ${startedTodo!.id}::text), jsonb_build_object('ok', true)
      from generate_series(1, 25) g
    `;
    const blockedRunId = randomUUID();
    const failedRunId = randomUUID();
    const nonObjRunId = randomUUID();
    const blockedAuthRunId = randomUUID();
    const predFailedRunId = randomUUID();
    const retryRunId = randomUUID();
    await db.insert(heartbeatRuns).values([
      {
        id: blockedRunId,
        companyId,
        agentId,
        nativeIssueId: blockedSucceeded!.id,
        issueId: blockedSucceeded!.id,
        scopeKind: "issue",
        runtimeMode: "native",
        status: "succeeded",
        createdAt: new Date(Date.now() - 30_000),
        finishedAt: new Date(Date.now() - 10_000),
        contextSnapshot: { issueId: blockedSucceeded!.id },
      },
      {
        id: failedRunId,
        companyId,
        agentId,
        nativeIssueId: failedWithApproval!.id,
        issueId: failedWithApproval!.id,
        scopeKind: "issue",
        runtimeMode: "native",
        status: "failed",
        errorCode: "native_restart_recovery_blocked",
        createdAt: new Date(Date.now() - 30_000),
        finishedAt: new Date(Date.now() - 10_000),
        contextSnapshot: { issueId: failedWithApproval!.id },
      },
      {
        id: nonObjRunId,
        companyId,
        agentId,
        nativeIssueId: nonObjectResult!.id,
        issueId: nonObjectResult!.id,
        scopeKind: "issue",
        runtimeMode: "native",
        status: "failed",
        errorCode: "adapter_failed",
        createdAt: new Date(Date.now() - 30_000),
        finishedAt: new Date(Date.now() - 10_000),
        contextSnapshot: { issueId: nonObjectResult!.id },
        resultJson: ["not-an-object"] as unknown as Record<string, unknown>,
      },
      {
        // Running run with livenessState = 'blocked' still reads resultJson via needsResultJson gate.
        id: blockedAuthRunId,
        companyId,
        agentId,
        nativeIssueId: blockedAuthRunning!.id,
        issueId: blockedAuthRunning!.id,
        scopeKind: "issue",
        runtimeMode: "native",
        status: "running",
        livenessState: "blocked",
        errorCode: "configuration_incomplete",
        createdAt: new Date(Date.now() - 20_000),
        contextSnapshot: { issueId: blockedAuthRunning!.id },
        resultJson: { configurationIncomplete: { reason: "ai_connection_unavailable" } },
      },
      {
        id: predFailedRunId,
        companyId,
        agentId,
        nativeIssueId: scheduledRetryTask!.id,
        issueId: scheduledRetryTask!.id,
        scopeKind: "issue",
        runtimeMode: "native",
        status: "failed",
        errorCode: "provider_error",
        createdAt: new Date(Date.now() - 40_000),
        finishedAt: new Date(Date.now() - 30_000),
        contextSnapshot: { issueId: scheduledRetryTask!.id },
        resultJson: {
          providerFailure: {
            schema: "paperclip.provider-failure.v1",
            provider: "anthropic",
            phase: "startup",
            category: "rate_limit",
            httpStatus: 429,
            retryability: "unknown",
            message: "Rate limited by upstream provider.",
          },
        },
      },
      {
        id: retryRunId,
        companyId,
        agentId,
        nativeIssueId: scheduledRetryTask!.id,
        issueId: scheduledRetryTask!.id,
        scopeKind: "issue",
        runtimeMode: "native",
        status: "scheduled_retry",
        retryOfRunId: predFailedRunId,
        scheduledRetryAt: new Date(Date.now() + 60_000),
        createdAt: new Date(Date.now() - 15_000),
        contextSnapshot: { issueId: scheduledRetryTask!.id },
      },
    ]);

    // Seed historical wakeups, approvals, recovery actions, and status_decisions noise so generic plans prove index usage.
    await db.$client`
      insert into agent_wakeup_requests (company_id, agent_id, source, reason, status, requested_by_actor_type, requested_at, payload)
      select ${companyId}, ${agentId}, 'on_demand', 'issue_commented', 'completed', 'user',
        now() - (g * interval '1 minute'),
        jsonb_build_object('issueId', case when g % 5 = 0 then ${startedTodo!.id}::text else ${noiseIssue!.id}::text end)
      from generate_series(1, 2000) g
    `;
    await db.insert(agentWakeupRequests).values([
      {
        companyId,
        agentId,
        source: "assignment",
        reason: "budget.blocked",
        status: "skipped",
        requestedAt: new Date(),
        payload: { issueId: unstartedTodo!.id },
      },
      {
        companyId,
        agentId,
        source: "on_demand",
        reason: "issue_commented",
        status: "deferred_issue_execution",
        requestedByActorType: "user",
        requestedAt: new Date(),
        payload: { issueId: noiseIssue!.id },
      },
    ]);
    await db.$client`
      insert into approvals (company_id, type, status, payload)
      select ${companyId}, 'hire_agent', 'approved', '{}'::jsonb
      from generate_series(1, 1500) g
    `;
    const [pendingApproval] = await db
      .insert(approvals)
      .values({ companyId, type: "hire_agent", status: "pending", payload: {} })
      .returning();
    await db.insert(issueApprovals).values({ companyId, issueId: failedWithApproval!.id, approvalId: pendingApproval!.id });
    await db.insert(issueRecoveryActions).values({
      companyId,
      sourceIssueId: failedWithApproval!.id,
      kind: "active_run_watchdog",
      status: "active",
      ownerType: "system",
      cause: "native_restart_recovery_blocked",
      fingerprint: `replay-blocked:${failedRunId}`,
      nextAction: "recover",
      evidence: { runId: failedRunId, automaticRecovery: { replay: "blocked" } },
    });

    await db.$client.unsafe("alter table status_decisions disable trigger all");
    try {
      await db.$client`
        insert into status_decisions (company_id, issue_id, run_id, assessment_id, decision_version, policy_version, from_status, to_status, reason_code, decision_json, decision_digest, application_state)
        select ${companyId}, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), g, 'v1', 'in_progress', 'done',
          'work_completed', '{}'::jsonb, md5(${companyId}::text || '-' || g::text), 'applied'
        from generate_series(1, 1200) g
      `;
      await db.$client`
        insert into status_decisions (company_id, issue_id, run_id, assessment_id, decision_version, policy_version, from_status, to_status, reason_code, decision_json, decision_digest, application_state)
        values (${companyId}, ${blockedSucceeded!.id}, ${blockedRunId}, gen_random_uuid(), 1, 'v1', 'in_progress', 'blocked',
          ${NATIVE_AGENT_BLOCKER_HANDOFF_CODE}, '{}'::jsonb, md5(${blockedRunId}::text), 'applied')
      `;
    } finally {
      await db.$client.unsafe("alter table status_decisions enable trigger all");
    }
    await db.$client`analyze heartbeat_runs, agent_wakeup_requests, approvals, issue_approvals, status_decisions, issue_recovery_actions`;

    const planDb = createDb(database.connectionString, { maxConnections: 1 });
    try {
      // 1. Started-only todo list must NOT query admissionWaits at all.
      const startedOnly = await captureClientQueries(planDb, () =>
        taskInterruptionPresentations(planDb, companyId, [startedTodo!]),
      );
      expect(
        startedOnly.queries.some((q) => q.query.includes("accounting.unpriced_usage") && !q.query.includes('"chat_actions"')),
      ).toBe(false);

      // 2. Full mixed batch: verify outputs, observed sub-phases, pre-filtered continuation skip, and generic plans.
      const observedPhases: string[] = [];
      const mixed = await captureClientQueries(planDb, () =>
        taskInterruptionPresentations(
          planDb,
          companyId,
          [
            startedTodo!,
            unstartedTodo!,
            blockedSucceeded!,
            failedWithApproval!,
            nonObjectResult!,
            blockedAuthRunning!,
            scheduledRetryTask!,
          ],
          {
            observePhase: (phase, read) => {
              observedPhases.push(phase);
              return read();
            },
          },
        ),
      );
      expect(mixed.result.get(startedTodo!.id)).toMatchObject({ state: "resolved", canRetry: false });
      expect(mixed.result.get(unstartedTodo!.id)).toMatchObject({ state: "working", retryWait: { reason: "budget.blocked" } });
      expect(mixed.result.get(blockedSucceeded!.id)).toMatchObject({
        responsibility: "user",
        state: "waiting_for_user",
        userAction: "unblock",
        canRetry: true,
      });
      expect(mixed.result.get(failedWithApproval!.id)).toMatchObject({
        responsibility: "user",
        state: "waiting_for_user",
        userAction: "approval",
      });
      expect(mixed.result.get(nonObjectResult!.id)).toMatchObject({ state: "failed", canRetry: true });
      expect(mixed.result.get(blockedAuthRunning!.id)).toMatchObject({
        responsibility: "user",
        state: "waiting_for_user",
        userAction: "reconnect",
      });
      expect(mixed.result.get(scheduledRetryTask!.id)).toMatchObject({
        state: "retry_scheduled",
        providerFailure: { category: "rate_limit", message: "Rate limited by upstream provider." },
      });
      expect(observedPhases).toEqual(expect.arrayContaining(["wave1_runs", "wave1_waits", "wave1_gates", "wave2", "redaction"]));
      expect(observedPhases).not.toContain("fresh_continuation");

      // Wave 1 waits: must use partial active-issue index under generic plan
      const waitsQ = mixed.queries.find((q) => q.query.includes('"agent_wakeup_requests"') && q.query.includes('"chat_actions"'));
      expect(waitsQ).toBeDefined();
      const waitsNodes = await explainGenericPlan(planDb, waitsQ!);
      expect(waitsNodes.some((n) => n.index === "agent_wakeup_requests_company_active_issue_idx")).toBe(true);
      expect(waitsNodes.some((n) => n.type === "Seq Scan" && n.relation === "agent_wakeup_requests")).toBe(false);

      // Wave 1 gates: must not Seq Scan approvals under generic plan
      const gatesQ = mixed.queries.find(
        (q) => q.query.includes('"issue_approvals"') && q.query.includes('"issue_thread_interactions"'),
      );
      expect(gatesQ).toBeDefined();
      const gatesNodes = await explainGenericPlan(planDb, gatesQ!);
      expect(gatesNodes.some((n) => n.type === "Seq Scan" && n.relation === "approvals")).toBe(false);

      // Wave 1 runs: nativeCandidate must use the partial native-issue index (no Sort), and
      // firstClass/legacy lateral probes must use their B-tree indexes and short-circuit
      // via created_at >= native.created_at instead of scanning all 25 historical native runs.
      const runsQ = mixed.queries.find((q) => q.query.includes("native_interruption_run"));
      expect(runsQ).toBeDefined();
      const runsNodes = await explainGenericPlan(planDb, runsQ!);
      const nativeNode = runsNodes.find((n) => n.index === "heartbeat_runs_company_native_issue_created_idx");
      const firstClassNode = runsNodes.find((n) => n.index === "heartbeat_runs_company_issue_created_idx");
      const legacyNode = runsNodes.find((n) => n.index === "heartbeat_runs_company_ctx_issue_created_idx");
      expect(nativeNode, `runsNodes: ${JSON.stringify(runsNodes)}`).toBeDefined();
      // Native branch is fully ordered by `(company_id, native_issue_id, created_at DESC NULLS FIRST, id DESC NULLS FIRST)`,
      // so it must not wrap `native_interruption_run` in a `Sort` node (firstClass/legacy still need 1-row Incremental Sort on id).
      const nativeIndexPos = runsNodes.indexOf(nativeNode!);
      const nativePredecessors = runsNodes.slice(Math.max(0, nativeIndexPos - 2), nativeIndexPos);
      expect(
        nativePredecessors.filter((n) => n.type === "Sort" || n.type === "Incremental Sort"),
        `runsNodes: ${JSON.stringify(runsNodes)}`,
      ).toEqual([]);
      expect(firstClassNode, `runsNodes: ${JSON.stringify(runsNodes)}`).toBeDefined();
      expect(legacyNode, `runsNodes: ${JSON.stringify(runsNodes)}`).toBeDefined();
      expect(firstClassNode!.removed).toBeLessThanOrEqual(2);
      expect(legacyNode!.removed).toBeLessThanOrEqual(2);

      // Wave 2 status_decisions: must use company/issue/run unique index instead of Seq Scan under generic plan
      const sdQ = mixed.queries.find((q) => q.query.includes('from "status_decisions"'));
      expect(sdQ).toBeDefined();
      const sdNodes = await explainGenericPlan(planDb, sdQ!);
      expect(sdNodes.some((n) => n.index === "status_decisions_company_issue_run_assessment_id_uq")).toBe(true);
      expect(sdNodes.some((n) => n.type === "Seq Scan" && n.relation === "status_decisions")).toBe(false);

      // 3. Clearing the approval on failedWithApproval must allow fresh_continuation to fire and project working.
      await db.update(approvals).set({ status: "approved" }).where(eq(approvals.id, pendingApproval!.id));
      const continuedPhases: string[] = [];
      const continued = await taskInterruptionPresentations(planDb, companyId, [failedWithApproval!], {
        observePhase: (phase, read) => {
          continuedPhases.push(phase);
          return read();
        },
      });
      expect(continuedPhases).toContain("fresh_continuation");
      expect(continued.get(failedWithApproval!.id)).toMatchObject({ state: "working", canRetry: false });
    } finally {
      await planDb.$client.end({ timeout: 1 });
    }
  });

  it("batches restore_holds in O(1) queries with indexed generic plans and zero seq scans across workspace_operations, environment_leases, and heartbeat_run_events", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const otherAgentId = randomUUID();
    const now = Date.now();
    await db.insert(companies).values({ id: companyId, name: "Restore holds plan proof", issuePrefix: `RH${companyId.slice(0, 5)}` });
    await db.insert(agents).values([
      { id: agentId, companyId, name: "Agent A", adapterType: "paperclip_runner" },
      { id: otherAgentId, companyId, name: "Agent B", adapterType: "paperclip_runner" },
    ]);

    // 1. Active blocked saved-work hold -> restore_holds clears canRetry and sets workspace_repair_required
    const [blockedHold] = await db.insert(issues).values({ companyId, title: "Blocked restore hold", status: "in_progress", assigneeAgentId: agentId }).returning();
    const blockedRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: blockedRunId, companyId, agentId, nativeIssueId: blockedHold!.id, issueId: blockedHold!.id,
      scopeKind: "issue", runtimeMode: "native", status: "failed", errorCode: "adapter_failed",
      createdAt: new Date(now - 60_000), finishedAt: new Date(now - 50_000), contextSnapshot: { issueId: blockedHold!.id },
      runnerProfileJson: { nativeWorkspaceSync: { state: "prepared" } },
    });
    await db.insert(issueRecoveryActions).values({
      companyId, sourceIssueId: blockedHold!.id, kind: "active_run_watchdog", status: "resolved", outcome: "blocked",
      cause: "legacy_execution_requires_reconciliation", fingerprint: `blocked-${blockedRunId}`, nextAction: "Repair workspace.",
      evidence: {
        runId: blockedRunId, automaticRecovery: { replay: "blocked" }, workspaceRestoreFailure: "restore_failed",
        workspaceRestoreRecovery: { schema: "paperclip.workspace-restore-recovery.v1", leaseIds: [] },
        workspaceRecovery: { schema: "paperclip.workspace-recovery.v1", runId: blockedRunId, stage: "verifying_stop", status: "blocked", attempt: 1, requestIds: [] },
      },
    });
    const [savedComment] = await db.insert(issueComments).values({ companyId, issueId: blockedHold!.id, authorUserId: "board-user", authorType: "user", body: "Continue after repair" }).returning();
    await db.insert(agentWakeupRequests).values({
      companyId, agentId, source: "on_demand", reason: "issue_commented", status: "deferred_issue_execution",
      requestedByActorType: "user", requestedAt: new Date(now - 20_000), payload: { issueId: blockedHold!.id, commentId: savedComment!.id },
    });

    // 2. Recovered unchanged remote workspace hold -> verified repair + recovered status keeps canRetry: true
    const [recoveredHold] = await db.insert(issues).values({ companyId, title: "Recovered restore hold", status: "in_progress", assigneeAgentId: agentId }).returning();
    const recWsId = randomUUID(), recEarlierId = randomUUID(), recRunId = randomUUID(), recActionId = randomUUID(), recLeaseId = randomUUID(), recSnapId = randomUUID();
    const recSha = "c".repeat(64), recCwd = "/home/daytona/rec";
    await db.insert(executionWorkspaces).values({
      id: recWsId, companyId, sourceIssueId: recoveredHold!.id, mode: "isolated_workspace", strategyType: "git_worktree", name: "RecWS", providerType: "cloud_sandbox",
      metadata: { remoteWorkspace: { schema: "paperclip.remote-workspace.v1", epoch: 2, dirty: false, source: { kind: "empty" }, location: { leaseId: recLeaseId, providerLeaseId: "sbx-rec", remoteCwd: recCwd, environmentId: randomUUID() }, snapshotId: recSnapId, writerRunId: null } },
    });
    await db.insert(heartbeatRuns).values({ id: recEarlierId, companyId, agentId, issueId: recoveredHold!.id, scopeKind: "issue", runtimeMode: "native", status: "succeeded", createdAt: new Date(now - 300_000), finishedAt: new Date(now - 250_000) });
    const [recEarlierOp] = await db.insert(workspaceOperations).values({ companyId, executionWorkspaceId: recWsId, heartbeatRunId: recEarlierId, issueId: recoveredHold!.id, phase: "remote_workspace_snapshot", status: "succeeded", metadata: { boundary: "final", epoch: 2, snapshotId: recSnapId } }).returning();
    await db.insert(executionWorkspaceSnapshots).values({ id: recSnapId, companyId, executionWorkspaceId: recWsId, sourceOperationId: recEarlierOp!.id, sourceRunId: recEarlierId, generation: 2, epoch: 2, status: "committed", objectKey: `${companyId}/workspace-snapshots/${recWsId}/${recSnapId}/archive`, sha256: recSha, byteSize: 256, key: { kind: "fixture" }, manifestDigest: "d".repeat(64) });
    await db.insert(heartbeatRuns).values({
      id: recRunId, companyId, agentId, nativeIssueId: recoveredHold!.id, issueId: recoveredHold!.id,
      scopeKind: "issue", runtimeMode: "legacy", status: "failed", errorCode: "setup_failed", executionStage: "preparing",
      createdAt: new Date(now - 60_000), finishedAt: new Date(now - 50_000), contextSnapshot: { issueId: recoveredHold!.id },
      runnerProfileJson: { adapterDispatch: { adapterType: "paperclip_runner" }, remoteWorkspace: { schema: "paperclip.remote-workspace-run.v1", workspaceId: recWsId, leaseId: recLeaseId, providerLeaseId: "sbx-rec", remoteCwd: recCwd, epoch: 2, state: "saved", snapshotId: recSnapId } },
      resultJson: { stopReason: "adapter_failed", executionRecovery: { kind: "bootstrap", providerWorkStarted: false }, workspaceRestoreFailure: "restore_failed", workspaceRestoreRecovery: { schema: "paperclip.workspace-restore-recovery.v1", leaseIds: [recLeaseId] } },
    });
    await db.insert(workspaceOperations).values({ companyId, executionWorkspaceId: recWsId, heartbeatRunId: recRunId, issueId: recoveredHold!.id, phase: "remote_workspace_restore", status: "succeeded", metadata: { epoch: 2, snapshotId: recSnapId, exportCleanup: { leaseId: recLeaseId, providerLeaseId: "sbx-rec", remoteCwd: recCwd } } });
    const [recOp] = await db.insert(workspaceOperations).values({ companyId, executionWorkspaceId: recWsId, heartbeatRunId: recRunId, issueId: recoveredHold!.id, phase: "workspace_recovery", status: "succeeded", metadata: { epoch: 2, sha256: recSha, leaseId: recLeaseId, storage: "remote_workspace", generation: 2, snapshotId: recSnapId, providerLeaseId: "sbx-rec", recoveryActionId: recActionId } }).returning();
    await db.insert(issueRecoveryActions).values({
      id: recActionId, companyId, sourceIssueId: recoveredHold!.id, kind: "active_run_watchdog", status: "resolved", outcome: "blocked",
      cause: "legacy_execution_requires_reconciliation", fingerprint: `rec-${recRunId}`, nextAction: "Saved work recovered.",
      evidence: {
        runId: recRunId, automaticRecovery: { replay: "blocked" }, workspaceRestoreFailure: "restore_failed",
        freshContinuationCheck: { kind: "explicit_required" },
        workspaceRestoreRecovery: { schema: "paperclip.workspace-restore-recovery.v1", leaseIds: [recLeaseId] },
        workspaceRecovery: { schema: "paperclip.workspace-recovery.v1", runId: recRunId, stage: "saving_receipts", status: "recovered", attempt: 1, requestIds: [] },
        systemRecovery: { schema: "paperclip.system-recovery.v1", policyVersion: 1, capturePolicyVersion: REMOTE_WORKSPACE_CAPTURE_POLICY_VERSION, phase: "reconcile_effects", state: "complete", sourceRunId: recRunId, preservationOperationIds: [recOp!.id] },
      },
    });

    // 3. Released copyback hold on reassigned owner -> restore_holds releases it so canRetry stays true
    const [releasedHold] = await db.insert(issues).values({ companyId, title: "Released copyback hold", status: "in_progress", assigneeAgentId: otherAgentId }).returning();
    const relRunId = randomUUID(), relActionId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: relRunId, companyId, agentId, nativeIssueId: releasedHold!.id, issueId: releasedHold!.id,
      scopeKind: "issue", runtimeMode: "native", status: "failed", errorCode: "adapter_failed",
      createdAt: new Date(now - 60_000), finishedAt: new Date(now - 50_000), contextSnapshot: { issueId: releasedHold!.id },
    });
    const [relOp] = await db.insert(workspaceOperations).values({ companyId, issueId: releasedHold!.id, heartbeatRunId: relRunId, phase: "workspace_recovery", status: "succeeded", metadata: { recoveryActionId: relActionId } }).returning();
    await db.insert(workspaceOperations).values({ companyId, issueId: releasedHold!.id, heartbeatRunId: relRunId, phase: "workspace_finalize", status: "succeeded", metadata: { owningService: "workspace_recovery", preservationOperationIds: [relOp!.id] } }).returning();
    await db.insert(issueRecoveryActions).values({
      id: relActionId, companyId, sourceIssueId: releasedHold!.id, kind: "active_run_watchdog", status: "resolved", outcome: "blocked",
      cause: "legacy_execution_requires_reconciliation", fingerprint: `rel-${relRunId}`, nextAction: "Released.",
      evidence: {
        runId: relRunId, automaticRecovery: { replay: "blocked" },
        workspaceRestoreRecovery: { schema: "paperclip.workspace-restore-recovery.v1", leaseIds: [] },
        workspaceRecovery: { schema: "paperclip.workspace-recovery.v1", runId: relRunId, stage: "saving_receipts", status: "recovered", attempt: 1, requestIds: [] },
        systemRecovery: { schema: "paperclip.system-recovery.v1", policyVersion: 1, sourceRunId: relRunId, state: "complete", preservationOperationIds: [relOp!.id] },
      },
    });

    // 4. Seven additional active export holds to prove O(1) batch query count scaling
    const extraExportIssues: Array<typeof blockedHold> = [];
    for (let i = 0; i < 7; i++) {
      const [issue] = await db.insert(issues).values({ companyId, title: `Export hold ${i}`, status: "in_progress", assigneeAgentId: agentId }).returning();
      extraExportIssues.push(issue!);
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: runId, companyId, agentId, nativeIssueId: issue!.id, issueId: issue!.id,
        scopeKind: "issue", runtimeMode: "native", status: "failed", errorCode: "adapter_failed",
        createdAt: new Date(now - 60_000), finishedAt: new Date(now - 50_000), contextSnapshot: { issueId: issue!.id },
        runnerProfileJson: { nativeWorkspaceSync: { state: "prepared" } },
      });
      await db.insert(issueRecoveryActions).values({
        companyId, sourceIssueId: issue!.id, kind: "active_run_watchdog", status: "active", ownerType: "board",
        cause: "native_workspace_sync_out_unrecoverable", fingerprint: `extra-exp-${i}`, nextAction: "Inspect export.",
        evidence: { runId },
      });
    }

    // Seed repeated preparation-cancelled legacy turns on blockedHold (no PID/PGID/restore marker/lease)
    // to prove the ownership query filters them out in SQL with indexed lateral lease probes.
    await db.$client`
      insert into heartbeat_runs (company_id, agent_id, issue_id, scope_kind, runtime_mode, status, execution_stage, created_at, finished_at, context_snapshot, runner_profile_json)
      select ${companyId}, ${agentId}, ${blockedHold!.id}, 'issue', 'legacy', 'cancelled', 'preparing',
        now() - ((100 + g) * interval '1 minute'), now() - ((100 + g) * interval '1 minute') + interval '2 seconds',
        jsonb_build_object('issueId', ${blockedHold!.id}::text),
        jsonb_build_object('adapterDispatch', jsonb_build_object('adapterType', 'claude_local'))
      from generate_series(1, 50) g
    `;
    // Seed background noise so generic planner selects B-tree/partial indexes over Seq Scans.
    await db.$client`
      with noise_runs as (
        insert into heartbeat_runs (company_id, agent_id, scope_kind, runtime_mode, status, created_at, finished_at, context_snapshot)
        select ${companyId}, ${agentId}, 'issue', 'legacy', 'failed',
          now() - (g * interval '1 minute'), now() - (g * interval '1 minute') + interval '5 seconds',
          jsonb_build_object('issueId', gen_random_uuid()::text)
        from generate_series(1, 600) g
        returning id
      ),
      ops as (
        insert into workspace_operations (company_id, heartbeat_run_id, phase, status, metadata)
        select ${companyId}, id, 'workspace_recovery', 'succeeded', '{}'::jsonb from noise_runs
      ),
      leases as (
        insert into environment_leases (company_id, heartbeat_run_id, provider, provider_lease_id, status, released_at, cleanup_status)
        select ${companyId}, id, 'daytona', 'sbx-noise-' || id::text, 'released', now(), 'success' from noise_runs
      )
      insert into heartbeat_run_events (company_id, run_id, agent_id, seq, event_type, payload)
      select ${companyId}, id, ${agentId}, 1, 'adapter.invoke', jsonb_build_object('adapterType', 'paperclip_runner') from noise_runs
    `;
    await db.$client`
      insert into agent_wakeup_requests (company_id, agent_id, source, reason, status, requested_by_actor_type, requested_at, payload)
      select ${companyId}, ${agentId}, 'on_demand', 'issue_commented', 'completed', 'user',
        now() - (g * interval '1 minute'), jsonb_build_object('issueId', gen_random_uuid()::text)
      from generate_series(1, 800) g
    `;
    // Seed historical non-restore-hold recovery actions on both the target issues and
    // background issues so loadRestoreHolds selects the partial restore-hold index
    // without an Incremental Sort or scanning non-hold rows.
    const targetIssueIdsForNoise = [blockedHold!.id, recoveredHold!.id, releasedHold!.id, ...extraExportIssues.map((i) => i!.id)];
    await db.$client`
      insert into issue_recovery_actions (company_id, source_issue_id, kind, status, owner_type, cause, fingerprint, next_action, evidence, created_at, updated_at)
      select ${companyId}, issue_id, 'active_run_watchdog', 'resolved', 'system', 'native_restart_recovery_blocked',
        'noise-target-' || issue_id::text || '-' || g, 'Done.', '{}'::jsonb,
        now() - ((200 + g) * interval '1 minute'), now() - ((200 + g) * interval '1 minute')
      from unnest(${targetIssueIdsForNoise}::uuid[]) as issue_id cross join generate_series(1, 30) g
    `;
    await db.$client`
      with noise_issues as (
        insert into issues (company_id, title, status, assignee_agent_id)
        select ${companyId}, 'Noise recovery ' || g, 'done', ${agentId}
        from generate_series(1, 100) g
        returning id
      )
      insert into issue_recovery_actions (company_id, source_issue_id, kind, status, owner_type, cause, fingerprint, next_action, evidence, created_at, updated_at)
      select ${companyId}, n.id, 'active_run_watchdog', 'resolved', 'system', 'native_restart_recovery_blocked',
        'noise-bg-' || n.id::text || '-' || g, 'Done.', '{}'::jsonb,
        now() - ((500 + g) * interval '1 minute'), now() - ((500 + g) * interval '1 minute')
      from noise_issues n cross join generate_series(1, 10) g
    `;
    await db.$client`analyze issue_recovery_actions, heartbeat_runs, workspace_operations, environment_leases, heartbeat_run_events, agent_wakeup_requests, execution_workspaces, execution_workspace_snapshots, issues`;

    const planDb = createDb(database.connectionString, { maxConnections: 1 });
    try {
      const targetIssues = [blockedHold!, recoveredHold!, releasedHold!, ...extraExportIssues.map((i) => i!)];
      const observedPhases: string[] = [];
      let restoreHoldQueries: Awaited<ReturnType<typeof captureClientQueries>>["queries"] = [];
      const presentations = await taskInterruptionPresentations(planDb, companyId, targetIssues, {
        observePhase: async (phase, read) => {
          observedPhases.push(phase);
          if (phase !== "restore_holds") return read();
          const captured = await captureClientQueries(planDb, read);
          restoreHoldQueries = captured.queries;
          return captured.result;
        },
      });

      expect(observedPhases).toContain("restore_holds");
      expect(presentations.get(blockedHold!.id)).toMatchObject({
        canRetry: false,
        retryWait: { reason: "workspace_repair_required" },
      });
      expect(presentations.get(recoveredHold!.id)).toMatchObject({ canRetry: true });
      expect(presentations.get(releasedHold!.id)).toMatchObject({ canRetry: true });
      for (const extra of extraExportIssues) {
        expect(presentations.get(extra!.id)).toMatchObject({ canRetry: false });
      }
      // 10 candidate issues must stay O(1) (<= 14 queries) instead of the previous ~60-90 serial N+1 queries.
      expect(restoreHoldQueries.length).toBeGreaterThan(0);
      expect(restoreHoldQueries.length).toBeLessThanOrEqual(14);

      const holdQ = restoreHoldQueries.find((q) => q.query.includes('from "issue_recovery_actions"'));
      expect(holdQ).toBeDefined();
      const holdNodes = await explainGenericPlan(planDb, holdQ!);
      const holdIndexNode = holdNodes.find((n) => n.index === "issue_recovery_actions_company_source_restore_hold_idx");
      expect(holdIndexNode, `holdNodes: ${JSON.stringify(holdNodes)}`).toBeDefined();
      expect(holdNodes.some((n) => n.type === "Seq Scan" && n.relation === "issue_recovery_actions")).toBe(false);
      expect(
        holdNodes.filter((n) => n.type === "Sort" || n.type === "Incremental Sort"),
        `holdNodes: ${JSON.stringify(holdNodes)}`,
      ).toEqual([]);
      expect(holdIndexNode!.removed, `holdNodes: ${JSON.stringify(holdNodes)}`).toBeLessThanOrEqual(2);
      expect(holdNodes.some((n) => n.index === "heartbeat_runs_pkey"), `holdNodes: ${JSON.stringify(holdNodes)}`).toBe(true);
      expect(holdNodes.some((n) => n.index === "heartbeat_runs_company_status_process_started_idx")).toBe(false);
      expect(holdNodes.some((n) => n.index === "workspace_operations_company_run_started_idx"), `holdNodes: ${JSON.stringify(holdNodes)}`).toBe(true);
      expect(holdNodes.some((n) => n.type === "Seq Scan" && n.relation === "workspace_operations")).toBe(false);

      const ownershipQ = restoreHoldQueries.find((q) => q.query.includes("union all"));
      expect(ownershipQ).toBeDefined();
      const ownershipNodes = await explainGenericPlan(planDb, ownershipQ!);
      expect(ownershipNodes.some((n) => n.index === "environment_leases_heartbeat_run_idx"), `ownershipNodes: ${JSON.stringify(ownershipNodes)}`).toBe(true);
      expect(ownershipNodes.some((n) => n.type === "Seq Scan" && n.relation === "heartbeat_run_events")).toBe(false);
      expect(ownershipNodes.some((n) => n.type === "Seq Scan" && n.relation === "environment_leases")).toBe(false);

      const wakeupsQ = restoreHoldQueries.find((q) => q.query.includes('from "agent_wakeup_requests"'));
      expect(wakeupsQ).toBeDefined();
      const wakeupsNodes = await explainGenericPlan(planDb, wakeupsQ!);
      expect(wakeupsNodes.some((n) => n.index === "agent_wakeup_requests_company_active_issue_idx"), `wakeupsNodes: ${JSON.stringify(wakeupsNodes)}`).toBe(true);
      expect(wakeupsNodes.some((n) => n.type === "Seq Scan" && n.relation === "agent_wakeup_requests")).toBe(false);
    } finally {
      await planDb.$client.end({ timeout: 1 });
    }
  });

  it("skips active-only joins and Wave 2 loaders for done/cancelled issues while preserving exact output parity", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Terminal fast path", issuePrefix: `TF${companyId.slice(0, 5)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Fast agent", adapterType: "paperclip_runner" });

    const [
      doneWithFailedRunAndWait,
      cancelledWithCancelledRun,
      doneWithoutRuns,
      activeRunning,
      activeFailedWithDisclosure,
      unstartedTodo,
    ] = await db
      .insert(issues)
      .values([
        { companyId, title: "Done with failed run", status: "done", assigneeAgentId: agentId },
        { companyId, title: "Cancelled with run", status: "cancelled", assigneeAgentId: agentId },
        { companyId, title: "Done without runs", status: "done", assigneeAgentId: agentId },
        { companyId, title: "Active running", status: "in_progress", assigneeAgentId: agentId },
        { companyId, title: "Active failed disclosure", status: "in_progress", assigneeAgentId: agentId },
        { companyId, title: "Unstarted todo", status: "todo", assigneeAgentId: agentId },
      ])
      .returning();

    const doneFailedRunId = randomUUID();
    const cancelledRunId = randomUUID();
    const olderQueuedOwnerRunId = randomUUID();
    const newerFailedOnActiveRunId = randomUUID();
    const activeFailedRunId = randomUUID();

    await db.insert(heartbeatRuns).values([
      {
        id: doneFailedRunId,
        companyId,
        agentId,
        nativeIssueId: doneWithFailedRunAndWait!.id,
        issueId: doneWithFailedRunAndWait!.id,
        scopeKind: "issue",
        runtimeMode: "native",
        status: "failed",
        errorCode: "ai_authentication_required",
        createdAt: new Date(Date.now() - 30_000),
        finishedAt: new Date(Date.now() - 20_000),
        contextSnapshot: { issueId: doneWithFailedRunAndWait!.id },
      },
      {
        id: cancelledRunId,
        companyId,
        agentId,
        nativeIssueId: cancelledWithCancelledRun!.id,
        issueId: cancelledWithCancelledRun!.id,
        scopeKind: "issue",
        runtimeMode: "native",
        status: "cancelled",
        createdAt: new Date(Date.now() - 30_000),
        finishedAt: new Date(Date.now() - 20_000),
        contextSnapshot: { issueId: cancelledWithCancelledRun!.id },
      },
      {
        id: olderQueuedOwnerRunId,
        companyId,
        agentId,
        nativeIssueId: activeRunning!.id,
        issueId: activeRunning!.id,
        scopeKind: "issue",
        runtimeMode: "native",
        status: "queued",
        createdAt: new Date(Date.now() - 60_000),
        contextSnapshot: { issueId: activeRunning!.id },
      },
      {
        id: newerFailedOnActiveRunId,
        companyId,
        agentId,
        nativeIssueId: activeRunning!.id,
        issueId: activeRunning!.id,
        scopeKind: "issue",
        runtimeMode: "native",
        status: "failed",
        errorCode: "adapter_failed",
        createdAt: new Date(Date.now() - 10_000),
        finishedAt: new Date(Date.now() - 5_000),
        contextSnapshot: { issueId: activeRunning!.id },
      },
      {
        id: activeFailedRunId,
        companyId,
        agentId,
        nativeIssueId: activeFailedWithDisclosure!.id,
        issueId: activeFailedWithDisclosure!.id,
        scopeKind: "issue",
        runtimeMode: "native",
        status: "failed",
        errorCode: "provider_error",
        createdAt: new Date(Date.now() - 15_000),
        finishedAt: new Date(Date.now() - 10_000),
        contextSnapshot: { issueId: activeFailedWithDisclosure!.id },
        resultJson: {
          providerFailure: {
            schema: "paperclip.provider-failure.v1",
            provider: "anthropic",
            phase: "startup",
            category: "rate_limit",
            httpStatus: 429,
            retryability: "unknown",
            message: "Rate limited by upstream provider.",
          },
        },
      },
    ]);

    await db.update(issues).set({ executionRunId: olderQueuedOwnerRunId }).where(eq(issues.id, activeRunning!.id));

    const [doneWait] = await db
      .insert(agentWakeupRequests)
      .values({
        companyId,
        agentId,
        source: "on_demand",
        reason: "issue_commented",
        status: "deferred_issue_execution",
        requestedByActorType: "user",
        requestedAt: new Date(Date.now() - 5_000),
        payload: { issueId: doneWithFailedRunAndWait!.id },
      })
      .returning();

    const [doneApproval] = await db
      .insert(approvals)
      .values({ companyId, type: "hire_agent", status: "pending", payload: {} })
      .returning();
    await db.insert(issueApprovals).values({
      companyId,
      issueId: doneWithFailedRunAndWait!.id,
      approvalId: doneApproval!.id,
    });

    const planDb = createDb(database.connectionString, { maxConnections: 1 });
    try {
      const terminalBatch = [doneWithFailedRunAndWait!, cancelledWithCancelledRun!, doneWithoutRuns!];
      const terminalCaptured = await captureClientQueries(planDb, () =>
        taskInterruptionPresentations(planDb, companyId, terminalBatch),
      );

      expect(terminalCaptured.queries).toHaveLength(2);
      const terminalRunsQ = terminalCaptured.queries.find((q) => q.query.includes("native_interruption_run"));
      expect(terminalRunsQ).toBeDefined();
      expect(terminalRunsQ!.query).not.toContain('left join "agents"');

      expect(terminalCaptured.result.get(doneWithFailedRunAndWait!.id)).toEqual({
        intentId: doneWait!.id,
        responsibility: "system",
        state: "resolved",
        nextRetryAt: null,
        canRetry: false,
        userAction: null,
        sourceRunIds: [doneFailedRunId],
        observedRunId: doneFailedRunId,
        observedRunStatus: "failed",
      });
      expect(terminalCaptured.result.get(cancelledWithCancelledRun!.id)).toEqual({
        intentId: null,
        responsibility: "system",
        state: "resolved",
        nextRetryAt: null,
        canRetry: false,
        userAction: null,
        sourceRunIds: [cancelledRunId],
        observedRunId: cancelledRunId,
        observedRunStatus: "cancelled",
      });
      expect(terminalCaptured.result.get(doneWithoutRuns!.id)).toBeNull();

      const staleBatch = [
        doneWithFailedRunAndWait!,
        cancelledWithCancelledRun!,
        doneWithoutRuns!,
        { ...activeRunning!, executionRunId: null },
        activeFailedWithDisclosure!,
        unstartedTodo!,
      ];

      const mixedCaptured = await captureClientQueries(planDb, () =>
        taskInterruptionPresentations(planDb, companyId, staleBatch),
      );

      expect(
        mixedCaptured.queries.find((q) => q.query.includes("native_interruption_run"))?.query,
      ).toContain('"req_interruption_issue"');
      expect(mixedCaptured.result.get(activeRunning!.id)).toMatchObject({
        state: "working",
        canRetry: false,
        observedRunId: olderQueuedOwnerRunId,
        observedRunStatus: "queued",
      });
      expect(mixedCaptured.result.get(activeFailedWithDisclosure!.id)).toMatchObject({
        state: "failed",
        canRetry: true,
        providerFailure: { category: "rate_limit", message: "Rate limited by upstream provider." },
      });
    } finally {
      await planDb.$client.end({ timeout: 1 });
    }
  });

  it("consolidates active Wave 1 context, indexes batched recovery actions without historical scans, skips Wave 2 for live/healthy runs, and preloads secret redaction", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Active fast path", issuePrefix: `AF${companyId.slice(0, 5)}` });
    await db.insert(projects).values({ id: projectId, companyId, name: "Active project" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Active agent", adapterType: "paperclip_runner" });

    const [
      runningHealthy,
      runningOwnerStop,
      queuedFresh,
      succeededHealthy,
      blockedWithoutHandoff,
      blockedWithHandoff,
      failedWithSecret,
    ] = await db
      .insert(issues)
      .values([
        { companyId, projectId, title: "Running healthy", status: "in_progress", assigneeAgentId: agentId },
        { companyId, projectId, title: "Running owner stop", status: "in_progress", assigneeAgentId: agentId },
        { companyId, projectId, title: "Queued fresh", status: "in_progress", assigneeAgentId: agentId },
        { companyId, projectId, title: "Succeeded healthy", status: "in_review", assigneeAgentId: agentId },
        { companyId, projectId, title: "Blocked without handoff", status: "blocked", assigneeAgentId: agentId },
        { companyId, projectId, title: "Blocked with handoff", status: "blocked", assigneeAgentId: agentId },
        { companyId, projectId, title: "Failed with secret", status: "in_progress", assigneeAgentId: agentId },
      ])
      .returning();

    const runningHealthyRunId = randomUUID();
    const runningOwnerStopRunId = randomUUID();
    const queuedFreshRunId = randomUUID();
    const succeededHealthyRunId = randomUUID();
    const blockedWithoutRunId = randomUUID();
    const blockedWithRunId = randomUUID();
    const failedSecretRunId = randomUUID();
    const secretValue = `sk-test-secret-${randomUUID()}`;

    await db.insert(heartbeatRuns).values([
      {
        id: runningHealthyRunId,
        companyId,
        agentId,
        nativeIssueId: runningHealthy!.id,
        issueId: runningHealthy!.id,
        scopeKind: "issue",
        runtimeMode: "native",
        status: "running",
        createdAt: new Date(Date.now() - 10_000),
        contextSnapshot: { issueId: runningHealthy!.id },
      },
      {
        id: runningOwnerStopRunId,
        companyId,
        agentId,
        nativeIssueId: runningOwnerStop!.id,
        issueId: runningOwnerStop!.id,
        scopeKind: "issue",
        runtimeMode: "native",
        status: "running",
        createdAt: new Date(Date.now() - 10_000),
        contextSnapshot: { issueId: runningOwnerStop!.id },
      },
      {
        id: queuedFreshRunId,
        companyId,
        agentId,
        nativeIssueId: queuedFresh!.id,
        issueId: queuedFresh!.id,
        scopeKind: "issue",
        runtimeMode: "native",
        status: "queued",
        createdAt: new Date(Date.now() - 10_000),
        contextSnapshot: { issueId: queuedFresh!.id },
      },
      {
        id: succeededHealthyRunId,
        companyId,
        agentId,
        nativeIssueId: succeededHealthy!.id,
        issueId: succeededHealthy!.id,
        scopeKind: "issue",
        runtimeMode: "native",
        status: "succeeded",
        createdAt: new Date(Date.now() - 20_000),
        finishedAt: new Date(Date.now() - 10_000),
        contextSnapshot: { issueId: succeededHealthy!.id },
      },
      {
        id: blockedWithoutRunId,
        companyId,
        agentId,
        nativeIssueId: blockedWithoutHandoff!.id,
        issueId: blockedWithoutHandoff!.id,
        scopeKind: "issue",
        runtimeMode: "native",
        status: "succeeded",
        createdAt: new Date(Date.now() - 20_000),
        finishedAt: new Date(Date.now() - 10_000),
        contextSnapshot: { issueId: blockedWithoutHandoff!.id },
      },
      {
        id: blockedWithRunId,
        companyId,
        agentId,
        nativeIssueId: blockedWithHandoff!.id,
        issueId: blockedWithHandoff!.id,
        scopeKind: "issue",
        runtimeMode: "native",
        status: "succeeded",
        createdAt: new Date(Date.now() - 20_000),
        finishedAt: new Date(Date.now() - 10_000),
        contextSnapshot: { issueId: blockedWithHandoff!.id },
      },
      {
        id: failedSecretRunId,
        companyId,
        agentId,
        nativeIssueId: failedWithSecret!.id,
        issueId: failedWithSecret!.id,
        scopeKind: "issue",
        runtimeMode: "native",
        status: "failed",
        errorCode: "provider_error",
        createdAt: new Date(Date.now() - 20_000),
        finishedAt: new Date(Date.now() - 10_000),
        contextSnapshot: { issueId: failedWithSecret!.id },
        resultJson: {
          providerFailure: {
            schema: "paperclip.provider-failure.v1",
            provider: "anthropic",
            phase: "turn",
            category: "rate_limit",
            httpStatus: 429,
            retryability: "unknown",
            message: `Provider failed for ${secretValue}`,
          },
        },
      },
    ]);

    await createRunSecretRedactionRegistry(db).register(companyId, failedSecretRunId, secretValue);

    await db.insert(issueRecoveryActions).values({
      companyId,
      sourceIssueId: runningOwnerStop!.id,
      kind: "active_run_watchdog",
      status: "active",
      ownerType: "board",
      cause: "native_workspace_finalization_owner_unverified",
      fingerprint: `owner-stop:${runningOwnerStopRunId}`,
      nextAction: "Confirm stop",
      evidence: { runId: runningOwnerStopRunId },
    });

    await db.$client`
      insert into issue_recovery_actions (company_id, source_issue_id, kind, status, owner_type, cause, fingerprint, next_action, evidence, created_at, updated_at)
      select ${companyId}, ${failedWithSecret!.id}, 'active_run_watchdog', 'resolved', 'system', 'native_restart_recovery_blocked',
        'hist-failed-' || g, 'Done',
        jsonb_build_object('runId', gen_random_uuid()::text),
        now() - (g * interval '1 hour'), now() - (g * interval '1 hour')
      from generate_series(1, 150) g
    `;

    await db.$client.unsafe("alter table status_decisions disable trigger all");
    try {
      await db.$client`
        insert into status_decisions (company_id, issue_id, run_id, assessment_id, decision_version, policy_version, from_status, to_status, reason_code, decision_json, decision_digest, application_state)
        values (${companyId}, ${blockedWithHandoff!.id}, ${blockedWithRunId}, gen_random_uuid(), 1, 'v1', 'in_progress', 'blocked',
          ${NATIVE_AGENT_BLOCKER_HANDOFF_CODE}, '{}'::jsonb, md5(${blockedWithRunId}::text), 'applied')
      `;
    } finally {
      await db.$client.unsafe("alter table status_decisions enable trigger all");
    }

    await db.$client`analyze issue_recovery_actions, heartbeat_runs, status_decisions, issues`;

    const planDb = createDb(database.connectionString, { maxConnections: 1 });
    try {
      const liveHealthyBatch = [
        runningHealthy!,
        runningOwnerStop!,
        queuedFresh!,
        succeededHealthy!,
        blockedWithoutHandoff!,
      ];
      const liveCaptured = await captureClientQueries(planDb, () =>
        taskInterruptionPresentations(planDb, companyId, liveHealthyBatch),
      );
      expect(liveCaptured.queries).toHaveLength(3);
      expect(liveCaptured.result.get(runningHealthy!.id)).toMatchObject({ state: "working", canRetry: false });
      expect(liveCaptured.result.get(runningOwnerStop!.id)).toMatchObject({
        responsibility: "user",
        state: "waiting_for_user",
        userAction: "confirm_owner_stop",
      });
      expect(liveCaptured.result.get(queuedFresh!.id)).toMatchObject({ state: "working", canRetry: false });
      expect(liveCaptured.result.get(succeededHealthy!.id)).toMatchObject({ state: "resolved", canRetry: false });
      expect(liveCaptured.result.get(blockedWithoutHandoff!.id)).toMatchObject({ state: "resolved", canRetry: false });

      const fullBatch = [...liveHealthyBatch, blockedWithHandoff!, failedWithSecret!];
      let redactionQueries: Awaited<ReturnType<typeof captureClientQueries>>["queries"] = [];
      const fullCaptured = await captureClientQueries(planDb, () =>
        taskInterruptionPresentations(planDb, companyId, fullBatch, {
          observePhase: async (phase, read) => {
            if (phase !== "redaction") return read();
            const captured = await captureClientQueries(planDb, read);
            redactionQueries = captured.queries;
            return captured.result;
          },
        }),
      );

      expect(fullCaptured.result.get(blockedWithHandoff!.id)).toMatchObject({
        responsibility: "user",
        state: "waiting_for_user",
        userAction: "unblock",
        canRetry: true,
      });
      const failedPresentation = fullCaptured.result.get(failedWithSecret!.id);
      expect(failedPresentation).toMatchObject({ state: "failed", canRetry: true });
      expect(failedPresentation?.providerFailure?.message).not.toContain(secretValue);
      expect(failedPresentation?.providerFailure?.message).toContain("***REDACTED***");
      expect(redactionQueries.some((q) => q.query.includes('"heartbeat_runs"'))).toBe(false);

      const recoveryQ = fullCaptured.queries.find((q) => q.query.includes("matched_recovery_actions"));
      expect(recoveryQ).toBeDefined();
      const recoveryNodes = await explainGenericPlan(planDb, recoveryQ!);
      expect(recoveryNodes.some((n) => n.index === "issue_recovery_actions_source_run_idx")).toBe(true);
      expect(recoveryNodes.some((n) => n.index === "issue_recovery_actions_company_source_restore_hold_idx")).toBe(true);
      expect(recoveryNodes.some((n) => n.type === "Seq Scan" && n.relation === "issue_recovery_actions")).toBe(false);
      expect(recoveryNodes.reduce((sum, node) => sum + node.removed, 0)).toBe(0);

      const [olderQueuedIssue] = await db
        .insert(issues)
        .values({ companyId, projectId, title: "Older queued continuation", status: "in_progress", assigneeAgentId: agentId })
        .returning();
      const olderQueuedRunId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: olderQueuedRunId,
        companyId,
        agentId,
        nativeIssueId: olderQueuedIssue!.id,
        issueId: olderQueuedIssue!.id,
        scopeKind: "issue",
        runtimeMode: "native",
        status: "queued",
        createdAt: new Date(Date.now() - 20 * 60_000),
        contextSnapshot: { issueId: olderQueuedIssue!.id },
      });
      await db.insert(issueRecoveryActions).values({
        companyId,
        sourceIssueId: olderQueuedIssue!.id,
        kind: "active_run_watchdog",
        status: "resolved",
        ownerType: "system",
        cause: "native_restart_recovery_blocked",
        fingerprint: `older-queued-cont:${olderQueuedRunId}`,
        nextAction: "Continued",
        evidence: {
          runId: randomUUID(),
          freshContinuation: { schema: "paperclip.fresh-continuation.v1", recordedAt: new Date(Date.now() - 20 * 60_000).toISOString() },
          continuationDelivery: "delivered",
          continuationRunId: olderQueuedRunId,
        },
      });
      await db.$client`
        insert into issue_recovery_actions (company_id, source_issue_id, kind, status, owner_type, cause, fingerprint, next_action, evidence, created_at, updated_at)
        select ${companyId}, ${olderQueuedIssue!.id}, 'active_run_watchdog', 'resolved', 'system', 'native_restart_recovery_blocked',
          'hist-older-queued-' || g, 'Done',
          jsonb_build_object('runId', gen_random_uuid()::text),
          now() - (g * interval '1 hour'), now() - (g * interval '1 hour')
        from generate_series(1, 50) g
      `;
      await db.$client`analyze issue_recovery_actions, heartbeat_runs`;

      const queuedBatch = await captureClientQueries(planDb, () =>
        taskInterruptionPresentations(planDb, companyId, [olderQueuedIssue!, failedWithSecret!]),
      );
      expect(queuedBatch.result.get(olderQueuedIssue!.id)).toMatchObject({
        state: "working",
        canRetry: true,
        retryAction: "move_forward",
      });
      const queuedRecoveryQ = queuedBatch.queries.find(
        (q) => q.query.includes("matched_recovery_actions") && q.query.includes("continuationRunId"),
      );
      expect(queuedRecoveryQ).toBeDefined();
      const queuedRecoveryNodes = await explainGenericPlan(planDb, queuedRecoveryQ!);
      expect(queuedRecoveryNodes.some((n) => n.type === "Seq Scan" && n.relation === "issue_recovery_actions")).toBe(false);
    } finally {
      await planDb.$client.end({ timeout: 1 });
    }
  });
});
