import { randomUUID } from "node:crypto";
import { and, desc, eq, gt, sql } from "drizzle-orm";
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
import { scheduledProviderWaits } from "../services/attention-provider-limits.js";
import { budgetService } from "../services/budgets.js";
import { issueService } from "../services/issues.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { captureClientQueries, type CapturedQuery, type GenericPlanNode } from "./helpers/query-plan.js";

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

function flattenPlanJson(node: Record<string, unknown>, out: GenericPlanNode[] = []): GenericPlanNode[] {
  out.push({
    type: String(node["Node Type"] ?? ""),
    index: typeof node["Index Name"] === "string" ? node["Index Name"] : undefined,
    relation: typeof node["Relation Name"] === "string" ? node["Relation Name"] : undefined,
    sortKey: Array.isArray(node["Sort Key"]) ? node["Sort Key"].map(String) : undefined,
    loops: typeof node["Actual Loops"] === "number" ? node["Actual Loops"] : undefined,
    removed: Number(node["Rows Removed by Filter"] ?? 0),
  });
  if (Array.isArray(node.Plans)) {
    for (const child of node.Plans) flattenPlanJson(child as Record<string, unknown>, out);
  }
  return out;
}

async function explainPreparedGenericPlanNoSeqScan(
  planDb: ReturnType<typeof createDb>,
  captured: CapturedQuery,
): Promise<GenericPlanNode[]> {
  const stmtName = `plan_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  return planDb.$client.begin(async (tx) => {
    await tx.unsafe("SET LOCAL enable_seqscan = off");
    await tx.unsafe("SET LOCAL plan_cache_mode = 'force_generic_plan'");
    await tx.unsafe(`PREPARE ${stmtName} AS ${captured.query}`);
    try {
      const [meta] = await tx`
        select parameter_types::text[] as parameter_types
        from pg_prepared_statements
        where name = ${stmtName}
      `;
      const paramTypes = (meta?.parameter_types as string[] | undefined) ?? [];
      const argsSql = captured.params
        .map((val, idx) => {
          const typ = paramTypes[idx] ?? "text";
          if (val === null || val === undefined) return `NULL::${typ}`;
          if (val instanceof Date) return `'${val.toISOString()}'::${typ}`;
          if (Array.isArray(val)) {
            return `ARRAY[${val.map((v) => `'${String(v).replace(/'/g, "''")}'`).join(",")}]::${typ}`;
          }
          return `'${String(val).replace(/'/g, "''")}'::${typ}`;
        })
        .join(", ");
      const execSql = captured.params.length > 0 ? `EXECUTE ${stmtName}(${argsSql})` : `EXECUTE ${stmtName}`;
      const [explained] = await tx.unsafe(`EXPLAIN (FORMAT JSON) ${execSql}`);
      const rootPlan = (explained["QUERY PLAN"] as Array<{ Plan: Record<string, unknown> }>)[0]!.Plan;
      return flattenPlanJson(rootPlan);
    } finally {
      await tx.unsafe(`DEALLOCATE ${stmtName}`).catch(() => {});
    }
  });
}

describe.skipIf(!support.supported)("attention and budget concurrent partial indexes", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    if (externalDatabaseUrl) await applyPendingMigrations(externalDatabaseUrl);
    database = externalDatabaseUrl
      ? { connectionString: externalDatabaseUrl, cleanup: async () => {} }
      : await startEmbeddedPostgresTestDatabase("attention-budget-partial-indexes-");
    db = createDb(database.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });

  it("creates all five partial indexes valid and ready and re-applies idempotently", async () => {
    await applyPendingMigrations(database.connectionString);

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
      INSERT INTO chat_conversations (
        company_id, endpoint_id, issue_id, external_conversation_id,
        external_thread_id, session_generation, external_label, state
      )
      SELECT
        ${companyId},
        ${endpointId},
        ${interactionIssue!.id},
        'C-HIST-' || g,
        'T-HIST-' || g,
        1,
        'Completed thread ' || g,
        CASE WHEN g % 3 = 0 THEN 'active' ELSE 'completed' END
      FROM generate_series(1, 250) g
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

    // 5. Historical resolved interactions + pending interaction for issue_thread_interactions_company_pending_created_idx
    await db.$client`
      INSERT INTO issue_thread_interactions (
        company_id, issue_id, kind, status, payload, resolved_at, created_at, updated_at
      )
      SELECT
        ${companyId},
        ${interactionIssue!.id},
        'ask_user_questions',
        'answered',
        '{"questions":[]}'::jsonb,
        now() - ((300 - g) * interval '1 minute'),
        now() - ((300 - g) * interval '1 minute'),
        now() - ((300 - g) * interval '1 minute')
      FROM generate_series(1, 250) g
    `;
    await db.insert(issueThreadInteractions).values({
      companyId,
      issueId: interactionIssue!.id,
      kind: "ask_user_questions",
      status: "pending",
      payload: { questions: [] } as unknown as (typeof issueThreadInteractions.$inferInsert)["payload"],
    });

    await db.$client.unsafe(
      "ANALYZE heartbeat_runs, budget_policies, issue_relations, issue_recovery_actions, chat_endpoints, chat_conversations, issue_thread_interactions, issues, agents",
    );

    // Query 1: budgetService(db).overview pending cost accounting branch
    const budgetCapture = await captureClientQueries(db, () => budgetService(db).overview(companyId));
    const budgetQuery = budgetCapture.queries.find((q) => q.query.includes("cost_accounting_pending = true"));
    expect(budgetQuery, "expected budget overview query with cost_accounting_pending = true").toBeDefined();
    const budgetPlan = await explainPreparedGenericPlanNoSeqScan(db, budgetQuery!);
    expect(
      budgetPlan.some(
        (node) => node.index === "heartbeat_runs_company_cost_pending_idx" && INDEX_SCAN_NODE_TYPES.has(node.type),
      ),
      `expected heartbeat_runs_company_cost_pending_idx in plan: ${JSON.stringify(budgetPlan)}`,
    ).toBe(true);

    // Query 2: scheduledProviderWaits active retry probe
    const providerWaitCapture = await captureClientQueries(db, () => scheduledProviderWaits(db, companyId));
    expect(providerWaitCapture.result).toHaveLength(1);
    const providerWaitQuery = providerWaitCapture.queries.find((q) => q.query.includes("scheduled_provider_retry"));
    expect(providerWaitQuery, "expected scheduledProviderWaits query").toBeDefined();
    const providerWaitPlan = await explainPreparedGenericPlanNoSeqScan(db, providerWaitQuery!);
    expect(
      providerWaitPlan.some(
        (node) => node.index === "heartbeat_runs_company_retry_of_active_idx" && INDEX_SCAN_NODE_TYPES.has(node.type),
      ),
      `expected heartbeat_runs_company_retry_of_active_idx in plan: ${JSON.stringify(providerWaitPlan)}`,
    ).toBe(true);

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
    const liveRecoveryPlan = await explainPreparedGenericPlanNoSeqScan(db, liveRecoveryRunQuery!);
    expect(
      liveRecoveryPlan.some(
        (node) =>
          node.index === "heartbeat_runs_company_live_recovery_action_idx" && INDEX_SCAN_NODE_TYPES.has(node.type),
      ),
      `expected heartbeat_runs_company_live_recovery_action_idx in plan: ${JSON.stringify(liveRecoveryPlan)}`,
    ).toBe(true);

    // Query 4: loadIdleExternalChatIssueIds waiting conversation probe
    const idleChatCapture = await captureClientQueries(db, () => loadIdleExternalChatIssueIds(db, companyId));
    expect(idleChatCapture.result).toEqual([waitingChatIssue!.id]);
    expect(idleChatCapture.queries).toHaveLength(1);
    const idleChatPlan = await explainPreparedGenericPlanNoSeqScan(db, idleChatCapture.queries[0]!);
    expect(
      idleChatPlan.some(
        (node) =>
          node.index === "chat_conversations_company_waiting_endpoint_issue_idx" &&
          INDEX_SCAN_NODE_TYPES.has(node.type),
      ),
      `expected chat_conversations_company_waiting_endpoint_issue_idx in plan: ${JSON.stringify(idleChatPlan)}`,
    ).toBe(true);

    // Query 5: company-scoped pending issue_thread_interactions ordered/filtered by created_at
    const cutoff = new Date(Date.now() - 60_000);
    const pendingInteractionsCapture = await captureClientQueries(db, () =>
      db
        .select({
          id: issueThreadInteractions.id,
          issueId: issueThreadInteractions.issueId,
          createdAt: issueThreadInteractions.createdAt,
        })
        .from(issueThreadInteractions)
        .where(
          and(
            eq(issueThreadInteractions.companyId, companyId),
            sql`${issueThreadInteractions.status} = 'pending'`,
            gt(issueThreadInteractions.createdAt, cutoff),
          ),
        )
        .orderBy(desc(issueThreadInteractions.createdAt)),
    );
    expect(pendingInteractionsCapture.result).toHaveLength(1);
    const pendingInteractionsPlan = await explainPreparedGenericPlanNoSeqScan(
      db,
      pendingInteractionsCapture.queries[0]!,
    );
    expect(
      pendingInteractionsPlan.some(
        (node) =>
          node.index === "issue_thread_interactions_company_pending_created_idx" &&
          INDEX_SCAN_NODE_TYPES.has(node.type),
      ),
      `expected issue_thread_interactions_company_pending_created_idx in plan: ${JSON.stringify(pendingInteractionsPlan)}`,
    ).toBe(true);
  });
});
