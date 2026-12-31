import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  applyPendingMigrations,
  companies,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRuns,
  issueRecoveryActions,
  issues,
  projects,
} from "@paperclipai/db";
import { NATIVE_AGENT_BLOCKER_HANDOFF_CODE } from "../services/native-runtime/native-agent-blocker.js";
import { createRunSecretRedactionRegistry } from "../services/run-secret-redaction.js";
import { taskInterruptionPresentations } from "../services/task-interruption-presentation.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { captureClientQueries, explainGenericPlan } from "./helpers/query-plan.js";

const externalDatabaseUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_TASK_INTERRUPTION_TEST_DATABASE_URL");
const support = externalDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("active task interruption query plans", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    if (externalDatabaseUrl) await applyPendingMigrations(externalDatabaseUrl);
    database = externalDatabaseUrl
      ? { connectionString: externalDatabaseUrl, cleanup: async () => {} }
      : await startEmbeddedPostgresTestDatabase("interruption-active-plans-");
    db = createDb(database.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });

  it("consolidates active Wave 1 context, indexes batched recovery actions without historical scans, skips Wave 2 for live/healthy runs, covers older queued continuations, and preloads secret redaction", async () => {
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

    await db.$client`
      with noise_issues as (
        insert into issues (company_id, title, status, assignee_agent_id)
        select ${companyId}, 'Noise recovery ' || g, 'done', ${agentId}
        from generate_series(1, 100) g
        returning id
      )
      insert into issue_recovery_actions (company_id, source_issue_id, kind, status, owner_type, cause, fingerprint, next_action, evidence, created_at, updated_at)
      select ${companyId}, n.id, 'active_run_watchdog', 'resolved', 'system', 'native_restart_recovery_blocked',
        'noise-bg-' || n.id::text || '-' || g, 'Done',
        jsonb_build_object('runId', gen_random_uuid()::text),
        now() - ((500 + g) * interval '1 minute'), now() - ((500 + g) * interval '1 minute')
      from noise_issues n cross join generate_series(1, 5) g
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
