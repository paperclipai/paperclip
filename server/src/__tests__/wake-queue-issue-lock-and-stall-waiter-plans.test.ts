import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agentWakeupRequests,
  agents,
  applyPendingMigrations,
  companies,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRuns,
  issueRelations,
  issues,
} from "@paperclipai/db";
import { createPostgresWakeQueueAdapter, type WakeQueuePostgresAdapterDeps } from "../modules/wake-queue/adapters/postgres.js";
import { issueBlockerStalledWakeKey, stallWaiterPageStatement } from "../services/recovery/blocker-stall-wakeups.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { captureClientQueries, explainGenericPlan, explainGenericPlanTree } from "./helpers/query-plan.js";

const externalDatabaseUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_WAKE_QUEUE_PLAN_TEST_DATABASE_URL");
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
                if (typeof query === "string") {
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

describe.skipIf(!support.supported)("wake-queue issue lock and blocker stall waiter query plans", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    if (externalDatabaseUrl) await applyPendingMigrations(externalDatabaseUrl);
    database = externalDatabaseUrl
      ? { connectionString: externalDatabaseUrl, cleanup: async () => {} }
      : await startEmbeddedPostgresTestDatabase("wq-issue-plans-");
    db = createDb(database.connectionString, { maxConnections: 4 });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });

  it("uses indexed generic plans and preserves exact parity across 20,000+ issues", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const stalledIssueId = randomUUID();
    const parentWaiterId = randomUUID();
    const blockerWaiterAId = randomUUID();
    const blockerWaiterBId = randomUUID();
    const alreadyWokenWaiterId = randomUUID();
    const actionId = randomUUID();
    const contextIssueId = randomUUID();
    const execSiblingIssueId = randomUUID();
    const checkoutSiblingIssueId = randomUUID();
    const runId = randomUUID();
    const noContextRunId = randomUUID();
    const otherRunId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Wake Queue Plan Proof",
      issuePrefix: `WQ${companyId.slice(0, 5).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Plan Worker",
      adapterType: "paperclip_runner",
    });
    await db.insert(heartbeatRuns).values([
      {
        id: runId,
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "succeeded",
        finishedAt: new Date(),
        contextSnapshot: { issueId: contextIssueId },
      },
      {
        id: noContextRunId,
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "succeeded",
        finishedAt: new Date(),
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
    ]);

    await db.insert(issues).values([
      { id: parentWaiterId, companyId, title: "Parent waiter", status: "in_progress", assigneeAgentId: agentId },
      { id: stalledIssueId, companyId, title: "Stalled child", status: "blocked", parentId: parentWaiterId, assigneeAgentId: agentId },
      { id: blockerWaiterAId, companyId, title: "Blocked waiter A", status: "todo", assigneeAgentId: agentId },
      { id: blockerWaiterBId, companyId, title: "Blocked waiter B", status: "blocked", assigneeAgentId: agentId },
      { id: alreadyWokenWaiterId, companyId, title: "Already woken waiter", status: "in_review", assigneeAgentId: agentId },
      { id: contextIssueId, companyId, title: "Context issue", status: "in_progress", assigneeAgentId: agentId, executionRunId: runId, checkoutRunId: runId },
      { id: execSiblingIssueId, companyId, title: "Exec sibling", status: "in_progress", assigneeAgentId: agentId, executionRunId: runId },
      { id: checkoutSiblingIssueId, companyId, title: "Checkout sibling", status: "in_progress", assigneeAgentId: agentId, executionRunId: otherRunId, checkoutRunId: runId },
    ]);

    await db.insert(issueRelations).values([
      { companyId, issueId: stalledIssueId, relatedIssueId: parentWaiterId, type: "blocks" },
      { companyId, issueId: stalledIssueId, relatedIssueId: blockerWaiterAId, type: "blocks" },
      { companyId, issueId: stalledIssueId, relatedIssueId: blockerWaiterBId, type: "blocks" },
      { companyId, issueId: stalledIssueId, relatedIssueId: alreadyWokenWaiterId, type: "blocks" },
    ]);

    await db.insert(agentWakeupRequests).values({
      companyId,
      agentId,
      source: "automation",
      status: "completed",
      idempotencyKey: issueBlockerStalledWakeKey({ waiterIssueId: alreadyWokenWaiterId, stalledIssueId, recoveryActionId: actionId }),
      payload: { issueId: alreadyWokenWaiterId },
    });

    await db.$client`
      insert into issues (id, company_id, title, status, assignee_agent_id)
      select
        gen_random_uuid(),
        ${companyId}::uuid,
        'Bulk issue ' || g,
        case when g % 4 = 0 then 'todo' when g % 4 = 1 then 'in_progress' when g % 4 = 2 then 'blocked' else 'in_review' end,
        ${agentId}::uuid
      from generate_series(1, 20000) as g
    `;
    await db.$client`
      insert into agent_wakeup_requests (id, company_id, agent_id, source, status, idempotency_key, payload)
      select
        gen_random_uuid(),
        ${companyId}::uuid,
        ${agentId}::uuid,
        'automation',
        case when g % 3 = 0 then 'completed' when g % 3 = 1 then 'queued' else 'skipped' end,
        'issue_blocker_stalled:' || gen_random_uuid()::text || ':' || ${stalledIssueId}::text || ':' || gen_random_uuid()::text,
        jsonb_build_object('issueId', ${stalledIssueId}::text)
      from generate_series(1, 5000) as g
    `;
    await db.$client`analyze issues, issue_relations, agent_wakeup_requests, heartbeat_runs`;

    const stallWithParent = { companyId, issueId: stalledIssueId, actionId, parentId: parentWaiterId };
    const stallWithoutParent = { companyId, issueId: stalledIssueId, actionId, parentId: null };

    const withParentCapture = await captureClientQueries(db, async () => {
      const { statement, values } = stallWaiterPageStatement(db, { stall: stallWithParent, onlyIssueId: null, after: null });
      return statement.execute(values);
    });
    const expectedIds = [parentWaiterId, blockerWaiterAId, blockerWaiterBId].sort();
    expect(withParentCapture.result.map((r) => r.id)).toEqual(expectedIds);
    expect(withParentCapture.result.find((r) => r.id === parentWaiterId)?.relation).toBe("child");
    expect(withParentCapture.result.find((r) => r.id === blockerWaiterAId)?.relation).toBe("blocker");

    const withoutParentCapture = await captureClientQueries(db, async () => {
      const { statement, values } = stallWaiterPageStatement(db, { stall: stallWithoutParent, onlyIssueId: null, after: null });
      return statement.execute(values);
    });
    expect(withoutParentCapture.result.map((r) => r.id)).toEqual(expectedIds);
    expect(withoutParentCapture.result.every((r) => r.relation === "blocker")).toBe(true);

    const onlyOneCapture = await captureClientQueries(db, async () => {
      const { statement, values } = stallWaiterPageStatement(db, { stall: stallWithParent, onlyIssueId: blockerWaiterAId, after: null });
      return statement.execute(values);
    });
    expect(onlyOneCapture.result.map((r) => r.id)).toEqual([blockerWaiterAId]);

    const afterCapture = await captureClientQueries(db, async () => {
      const { statement, values } = stallWaiterPageStatement(db, { stall: stallWithParent, onlyIssueId: null, after: expectedIds[0]! });
      return statement.execute(values);
    });
    expect(afterCapture.result.map((r) => r.id)).toEqual(expectedIds.slice(1));

    const parentTree = await explainGenericPlanTree(db, withParentCapture.queries[0]!);
    const parentNodes = await explainGenericPlan(db, withParentCapture.queries[0]!);
    const blockerTree = await explainGenericPlanTree(db, withoutParentCapture.queries[0]!);
    const blockerNodes = await explainGenericPlan(db, withoutParentCapture.queries[0]!);

    expect(parentNodes.some((n) => n.relation === "issues" && n.type === "Seq Scan")).toBe(false);
    expect(parentNodes.some((n) => n.relation === "agent_wakeup_requests" && n.index === "agent_wakeup_requests_issue_blocker_stalled_uq")).toBe(true);
    expect(totalSharedBuffers(parentTree)).toBeLessThan(100);
    expect(blockerNodes.some((n) => n.relation === "issues" && n.type === "Seq Scan")).toBe(false);
    expect(blockerNodes.some((n) => n.relation === "agent_wakeup_requests" && n.index === "agent_wakeup_requests_issue_blocker_stalled_uq")).toBe(true);
    expect(totalSharedBuffers(blockerTree)).toBeLessThan(100);

    const lockCapture = await captureTransactionQueries(db, async (wrappedDb) => {
      const adapter = createPostgresWakeQueueAdapter(wrappedDb, stubDeps);
      return adapter.withIssueExecutionLock({ companyId, runId, now: new Date() }, async (locked) => {
        expect(locked.primaryIssue.id).toBe(contextIssueId);
        return { outcome: { kind: "released" as const }, postCommitEffects: [] };
      });
    });

    const [ctxAfter] = await db.select().from(issues).where(eq(issues.id, contextIssueId));
    const [execAfter] = await db.select().from(issues).where(eq(issues.id, execSiblingIssueId));
    const [checkoutAfter] = await db.select().from(issues).where(eq(issues.id, checkoutSiblingIssueId));
    expect(ctxAfter?.executionRunId).toBeNull();
    expect(ctxAfter?.checkoutRunId).toBeNull();
    expect(execAfter?.executionRunId).toBeNull();
    expect(checkoutAfter?.executionRunId).toBe(otherRunId);
    expect(checkoutAfter?.checkoutRunId).toBeNull();

    const lockQuery = lockCapture.queries.find((q) => q.query.toLowerCase().includes("for update"));
    expect(lockQuery).toBeDefined();
    const candidateQuery = lockCapture.queries.find(
      (q) => q.query.toLowerCase().includes('from "issues"') && !q.query.toLowerCase().includes("for update"),
    );
    expect(candidateQuery).toBeDefined();

    const lockNodes = await explainGenericPlan(db, lockQuery!);
    expect(lockNodes.some((n) => n.relation === "issues" && n.index === "issues_company_execution_run_idx")).toBe(true);
    expect(lockNodes.some((n) => n.relation === "issues" && (n.index === "issues_pkey" || n.index === "issues_company_id_uq"))).toBe(true);

    const candTree = await explainGenericPlanTree(db, candidateQuery!);
    const candNodes = await explainGenericPlan(db, candidateQuery!);
    expect(candNodes.some((n) => n.relation === "issues" && n.type === "Seq Scan")).toBe(false);
    expect(totalSharedBuffers(candTree)).toBeLessThan(50);

    const noContextCapture = await captureTransactionQueries(db, async (wrappedDb) => {
      const adapter = createPostgresWakeQueueAdapter(wrappedDb, stubDeps);
      return adapter.withIssueExecutionLock({ companyId, runId: noContextRunId, now: new Date() }, async () => {
        throw new Error("no candidate issues should exist");
      });
    });
    expect(noContextCapture.result.outcome.kind).toBe("released");
    expect(
      noContextCapture.queries.some((q) => q.query.toLowerCase().includes('update "issues"')),
    ).toBe(false);
  }, 60_000);
});
