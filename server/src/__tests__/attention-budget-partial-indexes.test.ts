import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  applyPendingMigrations,
  budgetPolicies,
  chatConversations,
  chatEndpoints,
  companies,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRuns,
  issueRecoveryActions,
  issueRelations,
  issues,
  issueThreadInteractions,
  toolApplications,
  toolConnections,
} from "@paperclipai/db";
import { loadIdleExternalChatIssueIds } from "../services/attention-feed-presentation.js";
import { attentionService } from "../services/attention.js";
import { scheduledProviderWaits } from "../services/attention-provider-limits.js";
import { listAttentionRetentionCandidates } from "../services/attention-retention.js";
import { budgetService } from "../services/budgets.js";
import { pendingUserRequestInteractionCondition } from "../services/issue-participation.js";
import { issueService } from "../services/issues.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { captureClientQueries, explainGenericPlan, type GenericPlanNode } from "./helpers/query-plan.js";

const externalDatabaseUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_ATTENTION_BUDGET_INDEX_TEST_DATABASE_URL");
const support = externalDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();

const EXPECTED_PARTIAL_INDEXES = [
  "heartbeat_runs_company_cost_pending_idx",
  "heartbeat_runs_company_retry_of_active_idx",
  "heartbeat_runs_company_live_recovery_action_idx",
  "chat_conversations_company_waiting_endpoint_issue_idx",
  "issue_thread_interactions_company_pending_created_idx",
] as const;

const INDEX_SCAN_NODE_TYPES = new Set([
  "Index Scan",
  "Index Only Scan",
  "Bitmap Index Scan",
]);

function expectIndexedGenericPlanWithoutSeqScan(
  plan: GenericPlanNode[],
  expectedIndex: (typeof EXPECTED_PARTIAL_INDEXES)[number],
  targetRelation: string,
) {
  expect(
    plan.some((node) => node.index === expectedIndex && INDEX_SCAN_NODE_TYPES.has(node.type)),
    `expected ${expectedIndex} in generic plan: ${JSON.stringify(plan)}`,
  ).toBe(true);
  expect(
    plan.some((node) => node.type === "Seq Scan" && node.relation === targetRelation),
    `unexpected Seq Scan on ${targetRelation} in generic plan: ${JSON.stringify(plan)}`,
  ).toBe(false);
}

describe.skipIf(!support.supported)("attention and budget concurrent partial indexes", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    if (externalDatabaseUrl) await applyPendingMigrations(externalDatabaseUrl);
    database = externalDatabaseUrl
      ? { connectionString: externalDatabaseUrl, cleanup: async () => {} }
      : await startEmbeddedPostgresTestDatabase("attention-budget-partial-indexes-");
    db = createDb(database.connectionString, { maxConnections: 1 });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });

  it("creates all five partial indexes valid and ready and re-executes top-level DDL idempotently", async () => {
    const migrationSql = await readFile(
      new URL("../../../packages/db/src/migrations/0548_abnormal_namor.sql", import.meta.url),
      "utf8",
    );
    const migrationHash = createHash("sha256").update(migrationSql).digest("hex");
    const journalTables = await db.$client<{ schema_name: string }[]>`
      SELECT n.nspname AS schema_name
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relname = '__drizzle_migrations' AND c.relkind = 'r'
    `;
    expect(journalTables.length).toBeGreaterThan(0);
    const schemaName = journalTables[0]!.schema_name === "public" ? "public" : "drizzle";
    const deleted = await db.$client.unsafe<{ id: number }[]>(
      `DELETE FROM "${schemaName}"."__drizzle_migrations"
       WHERE hash = $1
       RETURNING id`,
      [migrationHash],
    );
    expect(deleted).toHaveLength(1);

    await applyPendingMigrations(database.connectionString);

    const [history] = await db.$client.unsafe<{ count: number }[]>(
      `SELECT count(*)::int AS count
       FROM "${schemaName}"."__drizzle_migrations"
       WHERE hash = $1`,
      [migrationHash],
    );
    expect(history?.count).toBe(1);

    const rows = await db.$client<{ relname: string; indisvalid: boolean; indisready: boolean }[]>`
      SELECT c.relname, i.indisvalid, i.indisready
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relname = ANY(${[...EXPECTED_PARTIAL_INDEXES]}::text[])
      ORDER BY c.relname
    `;

    expect(rows).toHaveLength(EXPECTED_PARTIAL_INDEXES.length);
    for (const expectedName of EXPECTED_PARTIAL_INDEXES) {
      const match = rows.find((row) => row.relname === expectedName);
      expect(match, `expected index ${expectedName} in pg_index`).toEqual({
        relname: expectedName,
        indisvalid: true,
        indisready: true,
      });
    }
  });

  it("selects each new partial index under force_generic_plan on parameterized target queries", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Partial Index Plan Proof",
      issuePrefix: `PI${companyId.slice(0, 6).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Plan Proof Agent",
      adapterType: "paperclip_runner",
    });
    await db.insert(budgetPolicies).values({
      companyId,
      scopeType: "company",
      scopeId: companyId,
      metric: "billed_cents",
      windowKind: "calendar_month_utc",
      amount: 50_000,
    });

    const [
      blockedRoot,
      blockerOne,
      blockerTwo,
      providerLimitIssue,
      waitingChatIssue,
      interactionIssue,
    ] = await db
      .insert(issues)
      .values([
        { companyId, title: "Blocked root", status: "blocked", assigneeAgentId: agentId },
        { companyId, title: "Blocker one", status: "blocked", assigneeAgentId: agentId },
        { companyId, title: "Blocker two", status: "blocked", assigneeAgentId: agentId },
        { companyId, title: "Provider limit wait task", status: "in_progress", assigneeAgentId: agentId },
        { companyId, title: "Idle waiting Slack review", status: "in_review", assigneeAgentId: agentId },
        { companyId, title: "Pending interaction task", status: "in_progress", assigneeAgentId: agentId },
      ])
      .returning();

    // Seed realistic settled history across heartbeat_runs so generic planner prefers partial indexes.
    await db.$client`
      INSERT INTO heartbeat_runs (
        company_id, agent_id, scope_kind, runtime_mode, issue_id, native_issue_id,
        status, cost_accounting_pending, created_at, finished_at, context_snapshot, result_json
      )
      SELECT
        ${companyId},
        ${agentId},
        'company',
        'native',
        NULL,
        NULL,
        'succeeded',
        false,
        now() - ((600 - g) * interval '1 minute'),
        now() - ((600 - g) * interval '1 minute') + interval '5 seconds',
        jsonb_build_object('noise', g),
        jsonb_build_object('ok', true)
      FROM generate_series(1, 400) g
    `;

    // 1. Pending cost accounting run for budgetService.overview
    await db.insert(heartbeatRuns).values({
      companyId,
      agentId,
      scopeKind: "issue",
      issueId: interactionIssue!.id,
      status: "running",
      costAccountingPending: true,
      usageJson: { billedCostCents: 42 },
    });

    // 2. Source provider-limit run + scheduled retry run for scheduledProviderWaits
    const [sourceLimitRun] = await db
      .insert(heartbeatRuns)
      .values({
        companyId,
        agentId,
        scopeKind: "issue",
        issueId: providerLimitIssue!.id,
        status: "failed",
        errorCode: "provider_limit_wait",
        error: "Rate limit wait",
        resultJson: {
          providerLimitWait: {
            resetAt: "2099-01-01T00:00:00.000Z",
            resetReported: true,
          },
        },
      })
      .returning();
    await db.insert(heartbeatRuns).values({
      companyId,
      agentId,
      scopeKind: "issue",
      issueId: providerLimitIssue!.id,
      status: "scheduled_retry",
      retryOfRunId: sourceLimitRun!.id,
      scheduledRetryAt: new Date("2099-01-01T00:00:00.000Z"),
    });

    // 3. Blocker graph with two agent-owned active recovery actions + live recovery run
    //    (multi-element IN ($2, $3) proves generic-plan matching on (context_snapshot ->> 'recoveryActionId') IS NOT NULL)
    await db.insert(issueRelations).values([
      { companyId, issueId: blockerOne!.id, relatedIssueId: blockedRoot!.id, type: "blocks" },
      { companyId, issueId: blockerTwo!.id, relatedIssueId: blockedRoot!.id, type: "blocks" },
    ]);
    const [recoveryOne, recoveryTwo] = await db
      .insert(issueRecoveryActions)
      .values([
        {
          companyId,
          sourceIssueId: blockerOne!.id,
          kind: "retry_execution",
          status: "active",
          ownerType: "agent",
          ownerAgentId: agentId,
          cause: "interrupted_run",
          fingerprint: `fp-1-${companyId}`,
          nextAction: "Resume blocker one",
        },
        {
          companyId,
          sourceIssueId: blockerTwo!.id,
          kind: "retry_execution",
          status: "active",
          ownerType: "agent",
          ownerAgentId: agentId,
          cause: "interrupted_run",
          fingerprint: `fp-2-${companyId}`,
          nextAction: "Resume blocker two",
        },
      ])
      .returning();
    await db.insert(heartbeatRuns).values({
      companyId,
      agentId,
      scopeKind: "issue",
      issueId: blockerOne!.id,
      status: "running",
      contextSnapshot: {
        issueId: blockerOne!.id,
        recoveryActionId: recoveryOne!.id,
      },
    });

    // 4. Slack endpoint + completed conversation history + waiting conversation for loadIdleExternalChatIssueIds
    const applicationId = randomUUID();
    const connectionId = randomUUID();
    const endpointId = randomUUID();
    await db.insert(toolApplications).values({
      id: applicationId,
      companyId,
      applicationKey: `chat:slack:${endpointId}`,
      name: "Slack",
      type: "chat",
      status: "active",
    });
    await db.insert(toolConnections).values({
      id: connectionId,
      companyId,
      applicationId,
      name: "Slack",
      uid: `chat-slack-${endpointId}`,
      connectionPurpose: "channel",
      transport: "chat_sdk",
      status: "active",
      enabled: true,
    });
    await db.insert(chatEndpoints).values({
      id: endpointId,
      companyId,
      connectionId,
      provider: "slack",
      publicId: randomUUID(),
      providerAccountId: "T-plan-proof",
      status: "active",
      assignedAgentId: agentId,
    });
    await db.$client`
      WITH historical_chat_issues AS (
        INSERT INTO issues (company_id, title, status, assignee_agent_id)
        SELECT ${companyId}, 'Historical chat task ' || g, 'done', ${agentId}
        FROM generate_series(1, 250) g
        RETURNING id
      ),
      numbered AS (
        SELECT id, row_number() OVER () AS rn FROM historical_chat_issues
      )
      INSERT INTO chat_conversations (
        company_id, endpoint_id, issue_id, external_conversation_id,
        external_thread_id, session_generation, external_label, state
      )
      SELECT
        ${companyId},
        ${endpointId},
        h.id,
        'C-HIST-' || h.rn,
        'T-HIST-' || h.rn,
        1,
        'Completed thread ' || h.rn,
        CASE WHEN h.rn % 3 = 0 THEN 'active' ELSE 'completed' END
      FROM numbered h
    `;
    await db.insert(chatConversations).values({
      companyId,
      endpointId,
      issueId: waitingChatIssue!.id,
      externalConversationId: "C-WAITING-1",
      externalThreadId: "T-WAITING-1",
      externalLabel: "Waiting Slack thread",
      state: "waiting",
    });

    // 5. Historical resolved interactions across distinct issues + pending board & user interactions for
    //    listAttentionRetentionCandidates and pendingUserRequestInteractionCondition
    const targetUserId = `user-${randomUUID()}`;
    await db.$client`
      WITH historical_issues AS (
        SELECT id, row_number() OVER () AS rn
        FROM issues
        WHERE company_id = ${companyId} AND status = 'done'
      )
      INSERT INTO issue_thread_interactions (
        company_id, issue_id, kind, status, addressee_user_id, payload, resolved_at, created_at, updated_at
      )
      SELECT
        ${companyId},
        h.id,
        'ask_user_questions',
        'answered',
        CASE WHEN h.rn % 2 = 0 THEN ${targetUserId} ELSE NULL END,
        jsonb_build_object('questions', jsonb_build_array(jsonb_build_object('prompt', repeat('detail ', 100)))),
        now() - ((300 - h.rn) * interval '1 minute'),
        now() - ((300 - h.rn) * interval '1 minute'),
        now() - ((300 - h.rn) * interval '1 minute')
      FROM historical_issues h
    `;
    const [pendingBoardInteraction, pendingUserInteraction] = await db
      .insert(issueThreadInteractions)
      .values([
        {
          companyId,
          issueId: interactionIssue!.id,
          kind: "ask_user_questions",
          status: "pending",
          addresseeUserId: null,
          payload: { questions: [] } as unknown as (typeof issueThreadInteractions.$inferInsert)["payload"],
        },
        {
          companyId,
          issueId: interactionIssue!.id,
          kind: "ask_user_questions",
          status: "pending",
          addresseeUserId: targetUserId,
          payload: { questions: [] } as unknown as (typeof issueThreadInteractions.$inferInsert)["payload"],
        },
      ])
      .returning();

    await db.$client.unsafe(
      "ANALYZE heartbeat_runs, budget_policies, issue_relations, issue_recovery_actions, chat_endpoints, chat_conversations, issue_thread_interactions, issues, agents, companies",
    );

    // Query 1: budgetService(db).overview pending cost accounting branch
    const budgetCapture = await captureClientQueries(db, () => budgetService(db).overview(companyId));
    const budgetQuery = budgetCapture.queries.find((q) => q.query.includes("cost_accounting_pending = true"));
    expect(budgetQuery, "expected budget overview query with cost_accounting_pending = true").toBeDefined();
    const budgetPlan = await explainGenericPlan(db, budgetQuery!);
    expectIndexedGenericPlanWithoutSeqScan(budgetPlan, "heartbeat_runs_company_cost_pending_idx", "heartbeat_runs");

    // Query 2: scheduledProviderWaits active retry probe
    const providerWaitCapture = await captureClientQueries(db, () => scheduledProviderWaits(db, companyId));
    expect(providerWaitCapture.result).toHaveLength(1);
    const providerWaitQuery = providerWaitCapture.queries.find((q) => q.query.includes("scheduled_provider_retry"));
    expect(providerWaitQuery, "expected scheduledProviderWaits query").toBeDefined();
    const providerWaitPlan = await explainGenericPlan(db, providerWaitQuery!);
    expectIndexedGenericPlanWithoutSeqScan(
      providerWaitPlan,
      "heartbeat_runs_company_retry_of_active_idx",
      "heartbeat_runs",
    );

    // Query 3: readIssueBlockerAttentionBatch live recoveryActionId probe on heartbeat_runs
    const blockedRoots = await issueService(db).listBlockerAttentionRoots(companyId, { status: "blocked" });
    const blockerCapture = await captureClientQueries(db, () =>
      issueService(db).listBlockerAttentionBatch(companyId, blockedRoots),
    );
    expect(recoveryTwo!.id).toBeDefined();
    const liveRecoveryRunQuery = blockerCapture.queries.find(
      (q) => q.query.includes("from \"heartbeat_runs\"") && q.query.includes("recoveryActionId"),
    );
    expect(liveRecoveryRunQuery, "expected heartbeat_runs recoveryActionId query").toBeDefined();
    const liveRecoveryPlan = await explainGenericPlan(db, liveRecoveryRunQuery!);
    expectIndexedGenericPlanWithoutSeqScan(
      liveRecoveryPlan,
      "heartbeat_runs_company_live_recovery_action_idx",
      "heartbeat_runs",
    );

    // Query 4: loadIdleExternalChatIssueIds waiting conversation probe
    const idleChatCapture = await captureClientQueries(db, () => loadIdleExternalChatIssueIds(db, companyId));
    expect(idleChatCapture.result).toEqual([waitingChatIssue!.id]);
    expect(idleChatCapture.queries).toHaveLength(1);
    const idleChatPlan = await explainGenericPlan(db, idleChatCapture.queries[0]!);
    expectIndexedGenericPlanWithoutSeqScan(
      idleChatPlan,
      "chat_conversations_company_waiting_endpoint_issue_idx",
      "chat_conversations",
    );

    // Query 5a: listAttentionRetentionCandidates company-wide pending interaction scan
    const retentionCapture = await captureClientQueries(db, () =>
      listAttentionRetentionCandidates(db, { companyId, sourceKind: "issue_thread_interaction" }),
    );
    expect(retentionCapture.result.map((row) => row.sourceId)).toEqual([pendingBoardInteraction!.id]);
    expect(retentionCapture.queries).toHaveLength(1);
    const retentionPlan = await explainGenericPlan(db, retentionCapture.queries[0]!);
    expectIndexedGenericPlanWithoutSeqScan(
      retentionPlan,
      "issue_thread_interactions_company_pending_created_idx",
      "issue_thread_interactions",
    );

    // Query 5b: pendingUserRequestInteractionCondition unread/participation cutoff probe on (company_id, created_at) WHERE status = 'pending'
    const cutoff = new Date(Date.now() - 60_000);
    const pendingRequestCapture = await captureClientQueries(db, () =>
      db
        .select({ id: issueThreadInteractions.id })
        .from(issueThreadInteractions)
        .where(pendingUserRequestInteractionCondition(companyId, targetUserId, sql`${cutoff.toISOString()}::timestamptz`)),
    );
    expect(pendingRequestCapture.result).toEqual([{ id: pendingUserInteraction!.id }]);
    const pendingRequestPlan = await explainGenericPlan(db, pendingRequestCapture.queries[0]!);
    expectIndexedGenericPlanWithoutSeqScan(
      pendingRequestPlan,
      "issue_thread_interactions_company_pending_created_idx",
      "issue_thread_interactions",
    );

    // Query 5c: loadInteractionLane inside attentionService.list uses literal status = 'pending'
    // so force_generic_plan selects issue_thread_interactions_company_pending_created_idx.
    const attentionCapture = await captureClientQueries(db, () =>
      attentionService(db).list(companyId, {
        userId: targetUserId,
        view: "mine",
        all: true,
        allowUnscopedAll: true,
      }),
    );
    const interactionLaneQuery = attentionCapture.queries.find(
      (q) =>
        q.query.includes('from "issue_thread_interactions"') &&
        q.query.includes("propose_dashboard_changes"),
    );
    expect(interactionLaneQuery, "expected loadInteractionLane query").toBeDefined();
    const interactionLanePlan = await explainGenericPlan(db, interactionLaneQuery!);
    expectIndexedGenericPlanWithoutSeqScan(
      interactionLanePlan,
      "issue_thread_interactions_company_pending_created_idx",
      "issue_thread_interactions",
    );
  });
});
