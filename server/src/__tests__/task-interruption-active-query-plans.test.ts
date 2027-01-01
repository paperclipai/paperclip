import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agentWakeupRequests,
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
import { captureClientQueries, explainGenericPlan, explainGenericPlanTree } from "./helpers/query-plan.js";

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

  it("skips context_snapshot TOAST reads on non-disclosure terminal runs, detoasts deferred wake payloads once, and avoids O(K^2) recovery pair probes", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const replacedAgentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Toast fast path", issuePrefix: `TF${companyId.slice(0, 5)}` });
    await db.insert(agents).values([
      {
        id: agentId,
        companyId,
        name: "Primary agent",
        adapterType: "paperclip_runner",
        runtimeConfig: { aiConnection: { connectionId: "conn-current" } },
      },
      {
        id: replacedAgentId,
        companyId,
        name: "Replaced agent",
        adapterType: "paperclip_runner",
        runtimeConfig: { aiConnection: { connectionId: "conn-new" } },
      },
    ]);

    const largePrompt = Array.from(
      { length: 8_000 },
      (_, i) => ((i * 2654435761) >>> 0).toString(16).padStart(8, "0"),
    ).join("");
    const nonDisclosureCount = 40;
    const insertedNonDisclosure = await db
      .insert(issues)
      .values(
        Array.from({ length: nonDisclosureCount }, (_, idx) => ({
          companyId,
          title: `Blocked interrupted ${idx}`,
          status: "blocked" as const,
          assigneeAgentId: agentId,
        })),
      )
      .returning();
    const nonDisclosureRunIds = insertedNonDisclosure.map(() => randomUUID());

    const [supersededAuthIssue, supersededBudgetCtxIssue, supersededBudgetResultIssue, activeBudgetIssue] = await db
      .insert(issues)
      .values([
        {
          companyId,
          title: "Superseded AI connection failure",
          status: "blocked",
          assigneeAgentId: replacedAgentId,
        },
        {
          companyId,
          title: "Superseded AI provider budget via contextSnapshot",
          status: "blocked",
          assigneeAgentId: replacedAgentId,
        },
        {
          companyId,
          title: "Superseded AI provider budget via resultJson",
          status: "blocked",
          assigneeAgentId: replacedAgentId,
        },
        {
          companyId,
          title: "Active AI provider budget on current connection",
          status: "blocked",
          assigneeAgentId: replacedAgentId,
        },
      ])
      .returning();

    await db.insert(heartbeatRuns).values([
      ...insertedNonDisclosure.map((issue, idx) => ({
        id: nonDisclosureRunIds[idx]!,
        companyId,
        agentId,
        nativeIssueId: issue.id,
        issueId: issue.id,
        scopeKind: "issue" as const,
        runtimeMode: "native" as const,
        status: idx % 3 === 0 ? "cancelled" : idx % 3 === 1 ? "timed_out" : "failed",
        errorCode: idx % 3 === 2 ? "native_session_interrupted" : null,
        createdAt: new Date(Date.now() - 30_000 - idx * 100),
        finishedAt: new Date(Date.now() - 20_000 - idx * 100),
        contextSnapshot: {
          issueId: issue.id,
          aiConnection: { connectionId: "conn-current" },
          largePrompt,
        },
        resultJson: idx % 3 === 0 ? { cancelledByActorType: "user" } : {},
      })),
      {
        id: randomUUID(),
        companyId,
        agentId: replacedAgentId,
        nativeIssueId: supersededAuthIssue!.id,
        issueId: supersededAuthIssue!.id,
        scopeKind: "issue" as const,
        runtimeMode: "native" as const,
        status: "failed",
        errorCode: "claude_auth_required",
        livenessState: "blocked",
        createdAt: new Date(Date.now() - 15_000),
        finishedAt: new Date(Date.now() - 10_000),
        contextSnapshot: {
          issueId: supersededAuthIssue!.id,
          aiConnection: { connectionId: "conn-old" },
          largePrompt,
        },
        resultJson: {},
      },
      {
        id: randomUUID(),
        companyId,
        agentId: replacedAgentId,
        nativeIssueId: supersededBudgetCtxIssue!.id,
        issueId: supersededBudgetCtxIssue!.id,
        scopeKind: "issue" as const,
        runtimeMode: "native" as const,
        status: "failed",
        errorCode: "ai_provider_budget_exhausted",
        createdAt: new Date(Date.now() - 14_000),
        finishedAt: new Date(Date.now() - 9_000),
        contextSnapshot: {
          issueId: supersededBudgetCtxIssue!.id,
          aiConnection: { connectionId: "conn-old" },
          largePrompt,
        },
        resultJson: {},
      },
      {
        id: randomUUID(),
        companyId,
        agentId: replacedAgentId,
        nativeIssueId: supersededBudgetResultIssue!.id,
        issueId: supersededBudgetResultIssue!.id,
        scopeKind: "issue" as const,
        runtimeMode: "native" as const,
        status: "failed",
        errorCode: "ai_provider_budget_exhausted",
        createdAt: new Date(Date.now() - 13_000),
        finishedAt: new Date(Date.now() - 8_000),
        contextSnapshot: {
          issueId: supersededBudgetResultIssue!.id,
          largePrompt,
        },
        resultJson: {
          aiProviderBudgetExhausted: { connectionId: "conn-old" },
        },
      },
      {
        id: randomUUID(),
        companyId,
        agentId: replacedAgentId,
        nativeIssueId: activeBudgetIssue!.id,
        issueId: activeBudgetIssue!.id,
        scopeKind: "issue" as const,
        runtimeMode: "native" as const,
        status: "failed",
        errorCode: "ai_provider_budget_exhausted",
        createdAt: new Date(Date.now() - 12_000),
        finishedAt: new Date(Date.now() - 7_000),
        contextSnapshot: {
          issueId: activeBudgetIssue!.id,
          aiConnection: { connectionId: "conn-new" },
          largePrompt,
        },
        resultJson: {},
      },
    ]);

    const deferredWakeIssues = insertedNonDisclosure.slice(0, 12);
    await db.insert(agentWakeupRequests).values(
      deferredWakeIssues.flatMap((issue, idx) => [
        {
          companyId,
          agentId,
          source: "on_demand",
          status: "deferred_issue_execution",
          requestedByActorType: "user",
          requestedByActorId: "user-1",
          requestedAt: new Date(Date.now() - 5_000 + idx * 10),
          payload: {
            issueId: issue.id,
            commentId: `comment-${idx}`,
            taskRetry: { sourceRunId: nonDisclosureRunIds[idx]! },
            executionWait: {
              reason: "budget.blocked",
              message: "held while recorded usage has no reliable price",
            },
            largePrompt,
          },
        },
        {
          companyId,
          agentId,
          source: "on_demand",
          status: "deferred_issue_execution",
          requestedByActorType: "user",
          requestedByActorId: "user-1",
          requestedAt: new Date(Date.now() - 15_000 + idx * 10),
          payload: {
            issueId: issue.id,
            taskRetry: { sourceRunId: nonDisclosureRunIds[idx]! },
            largePrompt,
          },
        },
      ]),
    );
    await db.insert(agentWakeupRequests).values(
      Array.from({ length: 200 }, (_, idx) => ({
        companyId,
        agentId,
        source: "automation" as const,
        status: "completed" as const,
        requestedByActorType: "system" as const,
        requestedByActorId: "system",
        requestedAt: new Date(Date.now() - 120_000 - idx * 100),
        payload: {
          issueId: randomUUID(),
          note: "x".repeat(400),
        },
      })),
    );
    await db.$client`
      insert into issue_recovery_actions (
        company_id, source_issue_id, kind, status, owner_type, cause, fingerprint, next_action, evidence, created_at, updated_at
      )
      select
        ${companyId},
        ${insertedNonDisclosure[0]!.id},
        'active_run_watchdog',
        'resolved',
        'system',
        'native_restart_recovery_blocked',
        'hist-batch-' || g,
        'Done',
        jsonb_build_object('runId', gen_random_uuid()::text),
        now() - (g * interval '1 minute'),
        now() - (g * interval '1 minute')
      from generate_series(1, 500) g
    `;

    await db.$client`analyze heartbeat_runs, agent_wakeup_requests, issue_recovery_actions, issues`;

    const planDb = createDb(database.connectionString, { maxConnections: 1 });
    try {
      const readToastBlocks = async (tableName: string) => {
        await planDb.$client`select pg_stat_force_next_flush()`;
        const [row] = await planDb.$client<{ blocks: number | null }[]>`
          select (t.heap_blks_hit + t.heap_blks_read)::int as blocks
          from pg_class c
          join pg_statio_all_tables t on t.relid = c.reltoastrelid
          where c.relname = ${tableName}
        `;
        if (!row || typeof row.blocks !== "number") {
          throw new Error(`Missing pg_statio_all_tables TOAST counter row for ${tableName}`);
        }
        return row.blocks;
      };

      // Positive control (rules/test-budget.mdc): prove both TOAST tables store the
      // 64 KB payloads out of line and increment pg_statio_all_tables on a single read.
      const runsControlBefore = await readToastBlocks("heartbeat_runs");
      const [runSnapLen] = await planDb.$client<{ bytes: number }[]>`
        select octet_length(context_snapshot::text)::int as bytes
        from heartbeat_runs
        where id = ${nonDisclosureRunIds[0]!}
      `;
      expect(runSnapLen?.bytes).toBeGreaterThan(60_000);
      expect((await readToastBlocks("heartbeat_runs")) - runsControlBefore).toBeGreaterThanOrEqual(8);

      const wakesControlBefore = await readToastBlocks("agent_wakeup_requests");
      const [wakePayloadLen] = await planDb.$client<{ bytes: number }[]>`
        select octet_length(payload::text)::int as bytes
        from agent_wakeup_requests
        where company_id = ${companyId} and status = 'deferred_issue_execution'
        limit 1
      `;
      expect(wakePayloadLen?.bytes).toBeGreaterThan(60_000);
      expect((await readToastBlocks("agent_wakeup_requests")) - wakesControlBefore).toBeGreaterThanOrEqual(8);

      const runsToastBefore = await readToastBlocks("heartbeat_runs");
      const wakesToastBefore = await readToastBlocks("agent_wakeup_requests");

      const captured = await captureClientQueries(planDb, () =>
        taskInterruptionPresentations(planDb, companyId, insertedNonDisclosure),
      );

      const runsToastDelta = (await readToastBlocks("heartbeat_runs")) - runsToastBefore;
      const wakesToastDelta = (await readToastBlocks("agent_wakeup_requests")) - wakesToastBefore;

      // 40 non-disclosure terminal runs should read 0 heartbeat_runs TOAST blocks
      // (previously ~40 runs * 3 detoasts * ~9 blocks = ~1,080 blocks).
      expect(runsToastDelta).toBe(0);

      // 24 matched deferred wakes (64 KB each, ~9 TOAST blocks per detoast) should
      // detoast each payload once (~216 blocks), well below multi-field detoasting (>800 blocks).
      expect(wakesToastDelta).toBeGreaterThanOrEqual(180);
      expect(wakesToastDelta).toBeLessThan(320);

      for (const issue of deferredWakeIssues) {
        expect(captured.result.get(issue.id)).toMatchObject({
          retryWait: { reason: "accounting.unpriced_usage" },
        });
      }

      // Batched recovery lookup for 40 (issueId, runId) pairs must probe O(K) pairs,
      // not an O(K^2) = 1,600-pair cross-product.
      const recoveryQ = captured.queries.find((q) => q.query.includes("matched_recovery_actions"));
      expect(recoveryQ).toBeDefined();
      const recoveryPlan = await explainGenericPlanTree(planDb, recoveryQ!);
      const planJson = JSON.stringify(recoveryPlan);
      expect(planJson).toContain("issue_recovery_actions_source_run_idx");
      const totalBuffers =
        Number(recoveryPlan["Shared Hit Blocks"] ?? 0) +
        Number(recoveryPlan["Shared Read Blocks"] ?? 0);
      expect(totalBuffers).toBeLessThan(400);

      // Superseded AI connection on auth-failed and provider-budget-exhausted runs must be detected
      // (whether recorded in contextSnapshot or resultJson.aiProviderBudgetExhausted), while a failure
      // on the current connection still reports ai_provider_budget_exhausted.
      const connectionSwitchPresentations = await taskInterruptionPresentations(planDb, companyId, [
        supersededAuthIssue!,
        supersededBudgetCtxIssue!,
        supersededBudgetResultIssue!,
        activeBudgetIssue!,
      ]);
      expect(connectionSwitchPresentations.get(supersededAuthIssue!.id)?.userAction).not.toBe("reconnect");
      expect(connectionSwitchPresentations.get(supersededBudgetCtxIssue!.id)?.retryWait?.reason).not.toBe(
        "ai_provider_budget_exhausted",
      );
      expect(connectionSwitchPresentations.get(supersededBudgetResultIssue!.id)?.retryWait?.reason).not.toBe(
        "ai_provider_budget_exhausted",
      );
      expect(connectionSwitchPresentations.get(activeBudgetIssue!.id)?.retryWait?.reason).toBe(
        "ai_provider_budget_exhausted",
      );
    } finally {
      await planDb.$client.end({ timeout: 1 });
    }
  });
});
