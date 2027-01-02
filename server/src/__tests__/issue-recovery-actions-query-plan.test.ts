import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  issueRecoveryActions,
  issues,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { captureClientQueries, explainGenericPlan, explainGenericPlanTree } from "./helpers/query-plan.js";
import {
  obsoleteExecutionConversationHold,
  unresolvedExecutionDispositions,
} from "../services/execution-recovery-resolution.js";
import { executionControlSchedule } from "../services/execution-control-work.js";
import {
  heldExecutionsAwaitingFreshContinuation,
  nextFreshContinuationCheckAt,
} from "../services/fresh-continuation-fallback.js";
import { recoveryService } from "../services/recovery/service.js";

function totalBuffers(plan: Record<string, unknown>): number {
  let total =
    Number(plan["Shared Hit Blocks"] ?? 0) +
    Number(plan["Shared Read Blocks"] ?? 0);
  if (Array.isArray(plan.Plans)) {
    for (const child of plan.Plans) {
      total += totalBuffers(child as Record<string, unknown>);
    }
  }
  return total;
}

describe("issue_recovery_actions query plans under force_generic_plan", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  let companyId: string;
  let otherCompanyId: string;
  let agentId: string;
  let activeIssueId: string;
  let heldIssueId: string;
  let obsoleteIssueId: string;
  let pendingDeliveryIssueId: string;
  let activeActionId: string;
  let heldActionId: string;
  let obsoleteActionId: string;
  let pendingDeliveryActionId: string;
  let activeRunId: string;
  let heldRunId: string;
  let obsoleteRunId: string;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-recovery-plan-");
    db = createDb(temporary.connectionString, { maxConnections: 1, idleTimeoutSeconds: 0, maxLifetimeSeconds: 0 });
    companyId = randomUUID();
    otherCompanyId = randomUUID();
    agentId = randomUUID();
    activeIssueId = randomUUID();
    heldIssueId = randomUUID();
    obsoleteIssueId = randomUUID();
    pendingDeliveryIssueId = randomUUID();
    activeActionId = randomUUID();
    heldActionId = randomUUID();
    obsoleteActionId = randomUUID();
    pendingDeliveryActionId = randomUUID();
    activeRunId = randomUUID();
    heldRunId = randomUUID();
    obsoleteRunId = randomUUID();

    await db.insert(companies).values([
      {
        id: companyId,
        name: "Recovery Plan Primary",
        issuePrefix: `RP${companyId.slice(0, 6)}`,
        requireBoardApprovalForNewAgents: false,
      },
      {
        id: otherCompanyId,
        name: "Recovery Plan Secondary",
        issuePrefix: `RS${otherCompanyId.slice(0, 6)}`,
        requireBoardApprovalForNewAgents: false,
      },
    ]);

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Recovery Plan Agent",
      status: "idle",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { enabled: true, intervalSec: 0, wakeOnDemand: true } },
    });

    await db.insert(issues).values([
      { id: activeIssueId, companyId, title: "Active Recovery Issue", status: "in_progress", assigneeAgentId: agentId },
      { id: heldIssueId, companyId, title: "Held Fresh Continuation Issue", status: "blocked", assigneeAgentId: agentId },
      { id: obsoleteIssueId, companyId, title: "Obsolete Conversation Hold Issue", status: "blocked", assigneeAgentId: agentId },
      { id: pendingDeliveryIssueId, companyId, title: "Pending Continuation Delivery Issue", status: "in_progress", assigneeAgentId: agentId },
    ]);

    await db.$client.unsafe(`
      INSERT INTO issues (id, company_id, title, status, assignee_agent_id)
      SELECT gen_random_uuid(), '${companyId}'::uuid, 'Bulk Issue ' || n::text, 'done', '${agentId}'::uuid
      FROM generate_series(1, 2000) AS n
    `);

    await db.$client.unsafe(`
      INSERT INTO heartbeat_runs (
        id, company_id, agent_id, scope_kind, issue_id, native_issue_id,
        status, runtime_mode, error_code, created_at, updated_at, finished_at,
        context_snapshot, result_json, runner_profile_json
      )
      SELECT
        gen_random_uuid(),
        '${companyId}'::uuid,
        '${agentId}'::uuid,
        'issue',
        '${activeIssueId}'::uuid,
        '${activeIssueId}'::uuid,
        'succeeded',
        'native',
        NULL,
        now() - (n || ' minutes')::interval,
        now() - (n || ' minutes')::interval,
        now() - (n || ' minutes')::interval,
        '{}'::jsonb,
        '{}'::jsonb,
        '{}'::jsonb
      FROM generate_series(1, 2000) AS n
    `);

    await db.$client.unsafe(`
      INSERT INTO heartbeat_runs (
        id, company_id, agent_id, scope_kind, issue_id, native_issue_id,
        status, runtime_mode, error_code, created_at, updated_at, finished_at,
        context_snapshot, result_json, runner_profile_json
      ) VALUES
      (
        '${activeRunId}'::uuid, '${companyId}'::uuid, '${agentId}'::uuid, 'issue',
        '${activeIssueId}'::uuid, '${activeIssueId}'::uuid,
        'failed', 'legacy', 'process_lost',
        now() - interval '10 minutes', now() - interval '9 minutes', now() - interval '9 minutes',
        '{"issueId":"${activeIssueId}"}'::jsonb, '{}'::jsonb, '{}'::jsonb
      ),
      (
        '${heldRunId}'::uuid, '${companyId}'::uuid, '${agentId}'::uuid, 'issue',
        '${heldIssueId}'::uuid, '${heldIssueId}'::uuid,
        'interrupted', 'legacy', 'server_shutdown_interrupted',
        now() - interval '8 minutes', now() - interval '7 minutes', now() - interval '7 minutes',
        '{"issueId":"${heldIssueId}"}'::jsonb, '{}'::jsonb, '{}'::jsonb
      ),
      (
        '${obsoleteRunId}'::uuid, '${companyId}'::uuid, '${agentId}'::uuid, 'issue',
        '${obsoleteIssueId}'::uuid, '${obsoleteIssueId}'::uuid,
        'interrupted', 'legacy', 'process_lost',
        now() - interval '6 minutes', now() - interval '5 minutes', now() - interval '5 minutes',
        '{"issueId":"${obsoleteIssueId}"}'::jsonb, '{}'::jsonb, '{"adapterDispatch":{"adapterType":"claude_local"}}'::jsonb
      )
    `);

    await db.$client.unsafe(`
      INSERT INTO issue_recovery_actions (
        id, company_id, source_issue_id, kind, status, owner_type, cause, fingerprint,
        evidence, next_action, outcome, resolved_at, created_at, updated_at
      )
      SELECT
        gen_random_uuid(),
        CASE WHEN n <= 12000 THEN '${companyId}'::uuid ELSE '${otherCompanyId}'::uuid END,
        '${activeIssueId}'::uuid,
        'active_run_watchdog',
        CASE WHEN n % 5 = 0 THEN 'cancelled' ELSE 'resolved' END,
        'agent',
        CASE
          WHEN n % 3 = 0 THEN 'legacy_execution_requires_reconciliation'
          WHEN n % 3 = 1 THEN 'native_continuation_requires_reconciliation'
          ELSE 'stranded_assigned_issue'
        END,
        'hist-' || n::text,
        CASE
          WHEN n % 3 = 1 AND n % 2 = 0 THEN jsonb_build_object(
            'runId', gen_random_uuid()::text,
            'automaticRecovery', jsonb_build_object('replay', 'blocked'),
            'freshContinuation', jsonb_build_object('recordedAt', (now() - interval '5 days')::text),
            'executionReconciliation', jsonb_build_object('resolved', true),
            'continuationDelivery', 'delivered'
          )
          WHEN n % 3 = 0 THEN jsonb_build_object(
            'runId', gen_random_uuid()::text,
            'automaticRecovery', jsonb_build_object('replay', 'conversation_continuation'),
            'continuationDelivery', 'delivered'
          )
          ELSE jsonb_build_object('runId', gen_random_uuid()::text)
        END,
        'historical',
        'recovered',
        now() - (n || ' minutes')::interval,
        now() - (n || ' minutes')::interval,
        now() - (n || ' minutes')::interval
      FROM generate_series(1, 20000) AS n
    `);

    await db.$client.unsafe(`
      INSERT INTO issue_recovery_actions (
        id, company_id, source_issue_id, kind, status, owner_type, cause, fingerprint,
        evidence, next_action, created_at, updated_at
      ) VALUES
      (
        '${activeActionId}'::uuid, '${companyId}'::uuid, '${activeIssueId}'::uuid,
        'active_run_watchdog', 'active', 'agent', 'native_continuation_requires_reconciliation', 'active-fp',
        '{"runId":"${activeRunId}"}'::jsonb, 'reconcile', now(), now()
      ),
      (
        '${heldActionId}'::uuid, '${companyId}'::uuid, '${heldIssueId}'::uuid,
        'active_run_watchdog', 'resolved', 'agent', 'native_continuation_requires_reconciliation', 'held-fp',
        '{"runId":"${heldRunId}","automaticRecovery":{"replay":"blocked"}}'::jsonb, 'hold', now(), now()
      ),
      (
        '${obsoleteActionId}'::uuid, '${companyId}'::uuid, '${obsoleteIssueId}'::uuid,
        'active_run_watchdog', 'resolved', 'agent', 'legacy_execution_requires_reconciliation', 'obsolete-fp',
        '{"runId":"${obsoleteRunId}","automaticRecovery":{"replay":"blocked"}}'::jsonb, 'fold', now(), now()
      ),
      (
        '${pendingDeliveryActionId}'::uuid, '${companyId}'::uuid, '${pendingDeliveryIssueId}'::uuid,
        'active_run_watchdog', 'resolved', 'agent', 'native_continuation_requires_reconciliation', 'delivery-fp',
        '{"continuationDelivery":"pending"}'::jsonb, 'deliver', now(), now()
      )
    `);

    await db.$client.unsafe("VACUUM ANALYZE issue_recovery_actions");
    await db.$client.unsafe("VACUUM ANALYZE issues");
    await db.$client.unsafe("VACUUM ANALYZE heartbeat_runs");
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await temporary?.cleanup();
  });

  it("uses issue_recovery_actions_active_source_uq for reconcileActiveRecoveryActions under force_generic_plan", async () => {
    const service = recoveryService(db, {
      enqueueWakeup: async () => null,
    });

    const withoutCompany = await captureClientQueries(db, () =>
      service.reconcileActiveRecoveryActions(),
    );
    const activeQuery = withoutCompany.queries.find(
      (q) =>
        q.query.includes('"issue_recovery_actions"."recovery_issue_id"') &&
        q.query.includes('from "issue_recovery_actions" inner join "issues"'),
    );
    expect(activeQuery).toBeDefined();
    const nodes = await explainGenericPlan(db, activeQuery!);
    const tree = await explainGenericPlanTree(db, activeQuery!);
    const withCompany = await captureClientQueries(db, () =>
      service.reconcileActiveRecoveryActions({ companyId }),
    );
    const scopedQuery = withCompany.queries.find(
      (q) =>
        q.query.includes('"issue_recovery_actions"."recovery_issue_id"') &&
        q.query.includes('from "issue_recovery_actions" inner join "issues"'),
    );
    expect(scopedQuery).toBeDefined();
    const scopedNodes = await explainGenericPlan(db, scopedQuery!);
    const scopedTree = await explainGenericPlanTree(db, scopedQuery!);
    expect(nodes.some((n) => n.type === "Seq Scan" && n.relation === "issue_recovery_actions")).toBe(false);
    expect(
      nodes.some(
        (n) =>
          n.index === "issue_recovery_actions_active_source_uq" ||
          n.index === "issue_recovery_actions_active_fingerprint_uq" ||
          n.index === "issue_recovery_actions_non_terminal_id_idx",
      ),
    ).toBe(true);
    expect(totalBuffers(tree)).toBeLessThan(100);
    expect(scopedNodes.some((n) => n.type === "Seq Scan" && n.relation === "issue_recovery_actions")).toBe(false);
    expect(
      scopedNodes.some(
        (n) =>
          n.index === "issue_recovery_actions_active_source_uq" ||
          n.index === "issue_recovery_actions_active_fingerprint_uq",
      ),
    ).toBe(true);
    expect(totalBuffers(scopedTree)).toBeLessThan(100);
  });

  it("uses active partial index for unresolvedExecutionDispositions under force_generic_plan", async () => {
    const { result, queries } = await captureClientQueries(db, () =>
      unresolvedExecutionDispositions(db, 25),
    );
    expect(result.map((row) => row.action.id)).toEqual([activeActionId]);

    const query = queries.find((q) => q.query.includes('from "issue_recovery_actions" inner join "heartbeat_runs"'));
    expect(query).toBeDefined();
    const nodes = await explainGenericPlan(db, query!);
    const tree = await explainGenericPlanTree(db, query!);
    expect(nodes.some((n) => n.type === "Seq Scan" && n.relation === "issue_recovery_actions")).toBe(false);
    expect(
      nodes.some(
        (n) =>
          n.index === "issue_recovery_actions_active_source_uq" ||
          n.index === "issue_recovery_actions_active_fingerprint_uq" ||
          n.index === "issue_recovery_actions_non_terminal_id_idx",
      ),
    ).toBe(true);
    expect(totalBuffers(tree)).toBeLessThan(100);
  });

  it("uses issue_recovery_actions_legacy_reconciliation_hold_idx for obsoleteExecutionConversationHold under force_generic_plan", async () => {
    const { result, queries } = await captureClientQueries(db, () =>
      db.select().from(issueRecoveryActions).where(obsoleteExecutionConversationHold()).limit(25),
    );
    expect(result.map((row) => row.id)).toEqual([obsoleteActionId]);

    const query = queries.find((q) => q.query.includes('from "issue_recovery_actions"'));
    expect(query).toBeDefined();
    const nodes = await explainGenericPlan(db, query!);
    const tree = await explainGenericPlanTree(db, query!);
    expect(nodes.some((n) => n.type === "Seq Scan" && n.relation === "issue_recovery_actions")).toBe(false);
    expect(nodes.some((n) => n.index === "issue_recovery_actions_legacy_reconciliation_hold_idx")).toBe(true);
    expect(totalBuffers(tree)).toBeLessThan(100);
  });

  it("uses issue_recovery_actions_held_fresh_continuation_idx for heldExecutionsAwaitingFreshContinuation and nextFreshContinuationCheckAt under force_generic_plan", async () => {
    const now = new Date();
    const { result, queries } = await captureClientQueries(db, () =>
      heldExecutionsAwaitingFreshContinuation(db, now, 5),
    );
    expect(result.map((row) => row.id)).toEqual([obsoleteActionId, heldActionId]);

    const listQuery = queries.find((q) => q.query.includes('from "issue_recovery_actions" inner join "issues"'));
    expect(listQuery).toBeDefined();
    const listNodes = await explainGenericPlan(db, listQuery!);
    const deadlineCapture = await captureClientQueries(db, () =>
      nextFreshContinuationCheckAt(db, now),
    );
    const deadlineQuery = deadlineCapture.queries.find((q) =>
      q.query.includes('from "issue_recovery_actions" inner join "issues"'),
    );
    expect(deadlineQuery).toBeDefined();
    const deadlineNodes = await explainGenericPlan(db, deadlineQuery!);
    const deadlineTree = await explainGenericPlanTree(db, deadlineQuery!);
    expect(listNodes.some((n) => n.type === "Seq Scan" && n.relation === "issue_recovery_actions")).toBe(false);
    expect(listNodes.some((n) => n.index === "issue_recovery_actions_held_fresh_continuation_idx")).toBe(true);
    expect(deadlineNodes.some((n) => n.type === "Seq Scan" && n.relation === "issue_recovery_actions")).toBe(false);
    expect(deadlineNodes.some((n) => n.index === "issue_recovery_actions_held_fresh_continuation_idx")).toBe(true);
    expect(totalBuffers(deadlineTree)).toBeLessThan(100);
  });

  it("uses issue_recovery_actions_pending_continuation_delivery_idx for executionControlWork continuation check under force_generic_plan", async () => {
    const controlWork = executionControlSchedule(db);
    const { queries } = await captureClientQueries(db, () => controlWork.continuation());
    const pendingQuery = queries.find(
      (q) =>
        q.query.includes('from "issue_recovery_actions"') &&
        q.query.includes("continuationDelivery"),
    );
    expect(pendingQuery).toBeDefined();
    const nodes = await explainGenericPlan(db, pendingQuery!);
    const tree = await explainGenericPlanTree(db, pendingQuery!);
    expect(nodes.some((n) => n.type === "Seq Scan" && n.relation === "issue_recovery_actions")).toBe(false);
    expect(nodes.some((n) => n.index === "issue_recovery_actions_pending_continuation_delivery_idx")).toBe(true);
    expect(totalBuffers(tree)).toBeLessThan(100);
  });
});
