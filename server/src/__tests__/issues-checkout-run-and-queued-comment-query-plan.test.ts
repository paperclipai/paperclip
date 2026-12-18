import { randomBytes, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  applyPendingMigrations,
  companies,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRuns,
  issueComments,
  issues,
} from "@paperclipai/db";
import { createPostgresWakeQueueAdapter, type WakeQueuePostgresAdapterDeps } from "../modules/wake-queue/adapters/postgres.js";
import { undeliveredLegacyUserCommentIds } from "../services/queued-comment-delivery.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import {
  captureClientQueries,
  explainGenericPlanTree,
  flattenPlan,
  isPlanInspectionUtilityQuery,
} from "./helpers/query-plan.js";

const externalDatabaseUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_CHECKOUT_QUEUED_PLAN_TEST_DATABASE_URL");
const support = externalDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();

const stubDeps: WakeQueuePostgresAdapterDeps = {
  resolveResponsibleUserId: async () => "responsible-user",
  getRoutineEnv: async () => ({ routineId: null, env: null, responsibleUserId: null }),
  resolveSessionBeforeForWakeup: async () => null,
};

function totalSharedBuffers(plan: Record<string, unknown>): number {
  return Number(plan["Shared Hit Blocks"] ?? 0) + Number(plan["Shared Read Blocks"] ?? 0);
}

async function captureTransactionQueries<T>(
  baseDb: ReturnType<typeof createDb>,
  fn: (wrappedDb: ReturnType<typeof createDb>) => Promise<T>,
): Promise<{ result: T; queries: Array<{ query: string; params: unknown[] }> }> {
  const queries: Array<{ query: string; params: unknown[] }> = [];
  const wrappedDb = new Proxy(baseDb, {
    get(target, prop, receiver) {
      if (prop === "transaction") {
        return (cb: (tx: unknown) => Promise<unknown>, config?: unknown) =>
          target.transaction(async (rawTx) => {
            const txClient = (rawTx as unknown as { session?: { client?: { unsafe: (...args: unknown[]) => unknown } } }).session?.client;
            const origUnsafe = txClient?.unsafe.bind(txClient);
            if (txClient && origUnsafe) {
              txClient.unsafe = (query: unknown, params?: unknown, opts?: unknown) => {
                if (typeof query === "string" && !isPlanInspectionUtilityQuery(query)) {
                  queries.push({ query, params: Array.isArray(params) ? params : [] });
                }
                return origUnsafe(query, params, opts);
              };
            }
            return cb(rawTx);
          }, config as never);
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  return { result: await fn(wrappedDb), queries };
}

describe.skipIf(!support.supported)("issues checkout_run_id and queued-comment-delivery query plans", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    if (externalDatabaseUrl) await applyPendingMigrations(externalDatabaseUrl);
    database = externalDatabaseUrl
      ? { connectionString: externalDatabaseUrl, cleanup: async () => {} }
      : await startEmbeddedPostgresTestDatabase("checkout-qcd-plans-");
    db = createDb(database.connectionString, { maxConnections: 1, idleTimeoutSeconds: 0, maxLifetimeSeconds: 0 });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });

  it("uses indexed generic plans with zero Seq Scans and preserves exact parity across 20,000+ rows", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const otherAgentId = randomUUID();
    const contextIssueId = randomUUID();
    const execSiblingIssueId = randomUUID();
    const checkoutSiblingIssueId = randomUUID();
    const noContextCheckoutIssueId = randomUUID();
    const runId = randomUUID();
    const noContextRunId = randomUUID();
    const otherRunId = randomUUID();
    const commentDeliveredSingleId = randomUUID();
    const commentDeliveredArrayId = randomUUID();
    const commentCancelledBeforeStartId = randomUUID();
    const commentWorkspaceBusyId = randomUUID();
    const commentAgentDirBusyId = randomUUID();
    const commentNonArrayObjId = randomUUID();
    const commentOtherAgentId = randomUUID();
    const commentUndeliveredId = randomUUID();
    const commentNonUserId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Checkout Queued Plan Proof",
      issuePrefix: `CQ${companyId.slice(0, 5).toUpperCase()}`,
    });
    await db.insert(agents).values([
      { id: agentId, companyId, name: "Plan Worker", adapterType: "paperclip_runner" },
      { id: otherAgentId, companyId, name: "Other Worker", adapterType: "paperclip_runner" },
    ]);
    await db.insert(heartbeatRuns).values([
      {
        id: runId,
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "succeeded",
        startedAt: new Date(Date.now() - 120_000),
        finishedAt: new Date(Date.now() - 60_000),
        contextSnapshot: { issueId: contextIssueId, wakeCommentId: commentDeliveredSingleId },
      },
      {
        id: noContextRunId,
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "succeeded",
        startedAt: new Date(Date.now() - 110_000),
        finishedAt: new Date(Date.now() - 50_000),
        contextSnapshot: {},
      },
      {
        id: otherRunId,
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "queued",
        contextSnapshot: { issueId: checkoutSiblingIssueId },
      },
      {
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "succeeded",
        startedAt: new Date(Date.now() - 100_000),
        finishedAt: new Date(Date.now() - 40_000),
        contextSnapshot: { issueId: contextIssueId, wakeCommentIds: [commentDeliveredArrayId] },
      },
      {
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "cancelled",
        startedAt: null,
        finishedAt: new Date(Date.now() - 30_000),
        contextSnapshot: { issueId: contextIssueId, wakeCommentId: commentCancelledBeforeStartId },
      },
      {
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "cancelled",
        errorCode: "workspace_busy",
        startedAt: new Date(Date.now() - 25_000),
        finishedAt: new Date(Date.now() - 24_000),
        resultJson: { executionRecovery: { kind: "workspace_wait", providerWorkStarted: false } },
        contextSnapshot: { issueId: contextIssueId, wakeCommentIds: [commentWorkspaceBusyId] },
      },
      {
        companyId,
        agentId,
        invocationSource: "assignment",
        runtimeMode: "legacy",
        status: "cancelled",
        errorCode: "agent_directory_busy",
        startedAt: new Date(Date.now() - 22_000),
        finishedAt: new Date(Date.now() - 21_000),
        resultJson: {
          executionRecovery: { kind: "agent_directory_wait", providerWorkStarted: false },
          cancellation: { source: "control_plane", expected: true },
        },
        contextSnapshot: { issueId: contextIssueId, wakeCommentId: commentAgentDirBusyId },
      },
      {
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "succeeded",
        startedAt: new Date(Date.now() - 20_000),
        finishedAt: new Date(Date.now() - 19_000),
        contextSnapshot: { issueId: contextIssueId, wakeCommentIds: { [commentNonArrayObjId]: true } },
      },
      {
        companyId,
        agentId: otherAgentId,
        invocationSource: "assignment",
        status: "succeeded",
        startedAt: new Date(Date.now() - 18_000),
        finishedAt: new Date(Date.now() - 17_000),
        contextSnapshot: { issueId: contextIssueId, wakeCommentId: commentOtherAgentId },
      },
    ]);

    await db.insert(issues).values([
      { id: contextIssueId, companyId, title: "Context issue", status: "in_progress", assigneeAgentId: agentId, executionRunId: runId, checkoutRunId: runId },
      { id: execSiblingIssueId, companyId, title: "Exec sibling", status: "in_progress", assigneeAgentId: agentId, executionRunId: runId },
      { id: checkoutSiblingIssueId, companyId, title: "Checkout sibling", status: "in_progress", assigneeAgentId: agentId, executionRunId: otherRunId, checkoutRunId: runId },
      { id: noContextCheckoutIssueId, companyId, title: "No-context checkout", status: "in_progress", assigneeAgentId: agentId, checkoutRunId: noContextRunId },
    ]);

    await db.insert(issueComments).values([
      { id: commentDeliveredSingleId, companyId, issueId: contextIssueId, authorType: "user", authorUserId: "user-1", body: "delivered single" },
      { id: commentDeliveredArrayId, companyId, issueId: contextIssueId, authorType: "user", authorUserId: "user-1", body: "delivered array" },
      { id: commentCancelledBeforeStartId, companyId, issueId: contextIssueId, authorType: "user", authorUserId: "user-1", body: "cancelled before start" },
      { id: commentWorkspaceBusyId, companyId, issueId: contextIssueId, authorType: "user", authorUserId: "user-1", body: "workspace busy" },
      { id: commentAgentDirBusyId, companyId, issueId: contextIssueId, authorType: "user", authorUserId: "user-1", body: "agent dir busy" },
      { id: commentNonArrayObjId, companyId, issueId: contextIssueId, authorType: "user", authorUserId: "user-1", body: "non-array object" },
      { id: commentOtherAgentId, companyId, issueId: contextIssueId, authorType: "user", authorUserId: "user-1", body: "other agent" },
      { id: commentUndeliveredId, companyId, issueId: contextIssueId, authorType: "user", authorUserId: "user-1", body: "undelivered" },
      { id: commentNonUserId, companyId, issueId: contextIssueId, authorType: "agent", authorAgentId: agentId, body: "agent comment" },
    ]);

    await db.$client`
      insert into issues (company_id, title, status, assignee_agent_id)
      select ${companyId}::uuid, 'Noise Issue ' || g, 'done', ${agentId}::uuid
      from generate_series(1, 20000) g
    `;
    // Refresh issues statistics before inserting 20,000 heartbeat_runs so the
    // BEFORE INSERT trigger heartbeat_runs_set_scope_kind uses the issues index
    // instead of caching a Seq Scan across 18,000 trigger invocations.
    await db.$client.unsafe("ANALYZE issues");

    const largeIncompressiblePayload = randomBytes(2500).toString("hex");

    await db.$client`
      insert into heartbeat_runs (
        company_id, agent_id, scope_kind, runtime_mode,
        status, started_at, created_at, finished_at, context_snapshot
      )
      select
        ${companyId}::uuid,
        ${agentId}::uuid,
        'issue',
        'legacy',
        'succeeded',
        now() - ((22000 - g) * interval '1 second'),
        now() - ((22000 - g) * interval '1 second'),
        now() - ((22000 - g) * interval '1 second'),
        case
          when g <= 500 then jsonb_build_object(
            'issueId', ${contextIssueId}::text,
            'wakeCommentId', gen_random_uuid()::text,
            'wakeCommentIds', jsonb_build_array(gen_random_uuid()::text),
            'paperclipTaskMarkdown', ${largeIncompressiblePayload}::text || g::text
          )
          else jsonb_build_object(
            'issueId', ${contextIssueId}::text,
            'wakeCommentId', gen_random_uuid()::text
          )
        end
      from generate_series(1, 2000) g
    `;

    await db.$client`
      insert into heartbeat_runs (
        company_id, agent_id, scope_kind, runtime_mode,
        status, started_at, created_at, finished_at, context_snapshot
      )
      select
        ${companyId}::uuid,
        case when (g % 3) = 0 then ${otherAgentId}::uuid else ${agentId}::uuid end,
        'issue',
        'legacy',
        'succeeded',
        now() - ((20000 - g) * interval '1 second'),
        now() - ((20000 - g) * interval '1 second'),
        now() - ((20000 - g) * interval '1 second'),
        case
          when (g % 10) = 0 then jsonb_build_object(
            'issueId', gen_random_uuid()::text,
            'wakeCommentId', gen_random_uuid()::text,
            'wakeCommentIds', jsonb_build_array(gen_random_uuid()::text)
          )
          else jsonb_build_object(
            'issueId', gen_random_uuid()::text,
            'wakeCommentId', gen_random_uuid()::text
          )
        end
      from generate_series(1, 18000) g
    `;

    await db.$client.unsafe("VACUUM ANALYZE issues");
    await db.$client.unsafe("VACUUM ANALYZE heartbeat_runs");

    const [toastStats] = await db.$client<{ toastBytes: string }[]>`
      select pg_relation_size(reltoastrelid)::text as "toastBytes"
      from pg_class
      where oid = 'heartbeat_runs'::regclass
    `;
    expect(Number(toastStats?.toastBytes ?? 0)).toBeGreaterThan(1024 * 1024);

    const lockCapture = await captureTransactionQueries(db, async (wrappedDb) => {
      const adapter = createPostgresWakeQueueAdapter(wrappedDb, stubDeps);
      return adapter.withIssueExecutionLock({ companyId, runId, now: new Date() }, async () => ({
        outcome: { kind: "released" as const },
        postCommitEffects: [],
      }));
    });
    const lockQuery = lockCapture.queries.find((q) => q.query.includes("for update") && q.query.includes("checkout_run_id"));
    expect(lockQuery).toBeDefined();
    const lockTree = await explainGenericPlanTree(db, lockQuery!);
    const lockNodes = flattenPlan(lockTree);

    expect(lockNodes.filter((n) => n.type === "Seq Scan" && n.relation === "issues")).toEqual([]);
    expect(lockNodes.some((n) => n.index === "issues_company_id_uq" || n.index === "issues_pkey")).toBe(true);
    expect(lockNodes.some((n) => n.index === "issues_company_execution_run_idx")).toBe(true);
    expect(lockNodes.some((n) => n.index === "issues_company_checkout_run_idx")).toBe(true);
    expect(totalSharedBuffers(lockTree)).toBeLessThan(64);

    const [releasedCheckoutSibling] = await db
      .select({ executionRunId: issues.executionRunId, checkoutRunId: issues.checkoutRunId })
      .from(issues)
      .where(eq(issues.id, checkoutSiblingIssueId));
    expect(releasedCheckoutSibling).toEqual({ executionRunId: otherRunId, checkoutRunId: null });

    const noContextLockCapture = await captureTransactionQueries(db, async (wrappedDb) => {
      const adapter = createPostgresWakeQueueAdapter(wrappedDb, stubDeps);
      return adapter.withIssueExecutionLock({ companyId, runId: noContextRunId, now: new Date() }, async () => ({
        outcome: { kind: "released" as const },
        postCommitEffects: [],
      }));
    });
    const noContextLockQuery = noContextLockCapture.queries.find((q) => q.query.includes("for update") && q.query.includes("checkout_run_id"));
    expect(noContextLockQuery).toBeDefined();
    const noContextLockTree = await explainGenericPlanTree(db, noContextLockQuery!);
    const noContextLockNodes = flattenPlan(noContextLockTree);

    expect(noContextLockNodes.filter((n) => n.type === "Seq Scan" && n.relation === "issues")).toEqual([]);
    expect(noContextLockNodes.some((n) => n.index === "issues_company_execution_run_idx")).toBe(true);
    expect(noContextLockNodes.some((n) => n.index === "issues_company_checkout_run_idx")).toBe(true);
    expect(totalSharedBuffers(noContextLockTree)).toBeLessThan(64);

    const [releasedNoContext] = await db
      .select({ checkoutRunId: issues.checkoutRunId })
      .from(issues)
      .where(eq(issues.id, noContextCheckoutIssueId));
    expect(releasedNoContext).toEqual({ checkoutRunId: null });

    const allCandidateCommentIds = [
      commentDeliveredSingleId,
      commentDeliveredArrayId,
      commentCancelledBeforeStartId,
      commentWorkspaceBusyId,
      commentAgentDirBusyId,
      commentNonArrayObjId,
      commentOtherAgentId,
      commentUndeliveredId,
      commentNonUserId,
    ];

    const qcdCapture = await captureClientQueries(db, () =>
      undeliveredLegacyUserCommentIds(db, companyId, contextIssueId, agentId, allCandidateCommentIds),
    );
    expect(qcdCapture.result).toEqual([
      commentCancelledBeforeStartId,
      commentWorkspaceBusyId,
      commentAgentDirBusyId,
      commentNonArrayObjId,
      commentOtherAgentId,
      commentUndeliveredId,
    ]);
    const previousQuery = qcdCapture.queries.find((q) => q.query.includes("candidate_runs") && q.query.includes("wakeCommentIds"));
    expect(previousQuery).toBeDefined();
    const qcdTree = await explainGenericPlanTree(db, previousQuery!);
    const qcdNodes = flattenPlan(qcdTree);

    expect(qcdNodes.filter((n) => n.type === "Seq Scan" && n.relation === "heartbeat_runs")).toEqual([]);
    expect(qcdNodes.some((n) => n.index === "heartbeat_runs_company_wake_comment_idx")).toBe(true);
    expect(qcdNodes.some((n) => n.index === "heartbeat_runs_wake_comment_ids_gin_idx")).toBe(true);
    expect(qcdNodes.some((n) => n.index === "heartbeat_runs_company_ctx_issue_created_idx")).toBe(false);
    expect(Math.max(...qcdNodes.map((n) => n.loops ?? 0))).toBeLessThan(20);
    expect(totalSharedBuffers(qcdTree)).toBeLessThan(128);

    const emptyValidCapture = await captureClientQueries(db, () =>
      undeliveredLegacyUserCommentIds(db, companyId, contextIssueId, agentId, [commentNonUserId]),
    );
    expect(emptyValidCapture.result).toEqual([]);
    expect(emptyValidCapture.queries.some((q) => q.query.includes("heartbeat_runs"))).toBe(false);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
});
