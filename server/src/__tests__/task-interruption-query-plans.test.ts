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
  heartbeatRuns,
  issueApprovals,
  issueRecoveryActions,
  issues,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
} from "@paperclipai/db";
import { NATIVE_AGENT_BLOCKER_HANDOFF_CODE } from "../services/native-runtime/native-agent-blocker.js";
import { taskInterruptionPresentations } from "../services/task-interruption-presentation.js";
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
});
