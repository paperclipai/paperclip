import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { sql, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  createDb,
  decisionEffectExecutions,
  decisionRetention,
  decisions,
  decisionTargetIssues,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/error-handler.js";
import { decisionRoutes } from "../routes/decisions.js";
import { decisionService } from "../services/decisions.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";

const externalUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_DECISIONS_TEST_DATABASE_URL");
const support = externalUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describePg = support.supported ? describe : describe.skip;
const pgDialect = new PgDialect();

type ExplainPlanNode = {
  "Node Type"?: string;
  "Relation Name"?: string;
  "Index Name"?: string;
  Plans?: ExplainPlanNode[];
};

function flattenPlanNodes(node: ExplainPlanNode): ExplainPlanNode[] {
  const out: ExplainPlanNode[] = [node];
  for (const child of node.Plans ?? []) {
    out.push(...flattenPlanNodes(child));
  }
  return out;
}

async function captureAndExplainGenericJson(
  db: ReturnType<typeof createDb>,
  stmtName: string,
  run: () => Promise<unknown>,
) {
  let captured: SQL | null = null;
  const spy = vi.spyOn(db, "execute").mockImplementation((async (query: unknown) => {
    captured = query as SQL;
    return [] as never;
  }) as unknown as typeof db.execute);
  try {
    await run();
  } finally {
    spy.mockRestore();
  }
  expect(captured).not.toBeNull();
  const { sql: queryText, params } = pgDialect.sqlToQuery(captured!);
  const formattedParams = params.map((param) => {
    if (typeof param === "number") return String(param);
    if (typeof param === "string") return `'${param.replaceAll("'", "''")}'`;
    throw new Error(`Unsupported param type: ${typeof param}`);
  }).join(", ");
  const planJson = await db.transaction(async (tx) => {
    await tx.execute(sql.raw("SET LOCAL plan_cache_mode = force_generic_plan"));
    await tx.execute(sql.raw(`PREPARE ${stmtName} AS ${queryText}`));
    const res = await tx.execute(sql.raw(`EXPLAIN (ANALYZE, COSTS OFF, FORMAT JSON) EXECUTE ${stmtName}(${formattedParams})`));
    await tx.execute(sql.raw(`DEALLOCATE ${stmtName}`));
    const first = res[0] as Record<string, unknown>;
    const raw = Object.values(first)[0];
    return (typeof raw === "string" ? JSON.parse(raw) : raw) as Array<{ Plan: ExplainPlanNode }>;
  });
  return { queryText, params, nodes: flattenPlanNodes(planJson[0]!.Plan) };
}

function buildRouteApp(db: ReturnType<typeof createDb>, actor: express.Request["actor"]) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use(decisionRoutes(db, { wakeOriginAgent: async () => null }));
  app.use(errorHandler);
  return app;
}

describePg("decisions read performance and wave overlap", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  let companyId: string;
  let otherCompanyId: string;
  let agentId: string;
  let otherAgentId: string;
  let originIssueId: string;
  let targetIssueId: string;
  let staleTargetIssueId: string;
  let runId: string;
  let decidedDecisionId: string;
  let openDecisionId: string;

  beforeAll(async () => {
    if (!externalUrl) tempDb = await startEmbeddedPostgresTestDatabase("paperclip-decisions-read-perf-");
    db = createDb(externalUrl ?? tempDb!.connectionString, { maxConnections: 6, idleTimeoutSeconds: 0, maxLifetimeSeconds: 0 });

    companyId = randomUUID();
    otherCompanyId = randomUUID();
    agentId = randomUUID();
    otherAgentId = randomUUID();
    originIssueId = randomUUID();
    targetIssueId = randomUUID();
    staleTargetIssueId = randomUUID();
    runId = randomUUID();
    decidedDecisionId = randomUUID();
    openDecisionId = randomUUID();

    const now = Date.now();
    const targetUpdatedAt = new Date(now - 5000);
    const staleUpdatedAt = new Date(now - 1000);

    await db.insert(companies).values([
      { id: companyId, name: "Main Co", issuePrefix: `M${companyId.slice(0, 6)}`, requireBoardApprovalForNewAgents: false },
      { id: otherCompanyId, name: "Other Co", issuePrefix: `O${otherCompanyId.slice(0, 6)}`, requireBoardApprovalForNewAgents: false },
    ]);
    await db.insert(agents).values([
      {
        id: agentId,
        companyId,
        name: "Origin Agent",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: otherAgentId,
        companyId,
        name: "Other Agent",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
    ]);

    const issueRows = [
      { id: originIssueId, companyId, title: "Origin", status: "in_progress", priority: "medium", assigneeAgentId: agentId, updatedAt: targetUpdatedAt },
      { id: targetIssueId, companyId, title: "Target", status: "todo", priority: "medium", updatedAt: targetUpdatedAt },
      { id: staleTargetIssueId, companyId, title: "Stale Target", status: "todo", priority: "medium", updatedAt: staleUpdatedAt },
    ];
    for (let i = 0; i < 400; i++) {
      issueRows.push({ id: randomUUID(), companyId, title: `Issue ${i}`, status: "todo", priority: "medium", updatedAt: targetUpdatedAt });
    }
    await db.insert(issues).values(issueRows);
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      contextSnapshot: { issueId: originIssueId },
    });

    const retentionRows = [];
    for (let i = 0; i < 500; i++) {
      retentionRows.push({
        id: randomUUID(),
        companyId,
        sourceKind: i % 2 === 0 ? "decision" : "approval",
        sourceId: randomUUID(),
        sourceActivityAt: new Date(now - i * 1000),
        version: 1,
        archivedAt: null,
        archivedByType: null,
      });
    }
    await db.insert(decisionRetention).values(retentionRows);

    const decisionRows = [];
    const targetLinks = [];
    const execRows = [];

    for (let i = 0; i < 1000; i++) {
      const id = i === 999 ? openDecisionId : i === 900 ? decidedDecisionId : randomUUID();
      const isOpen = i >= 940;
      const status = isOpen ? "open" : i % 3 === 0 ? "decided" : i % 3 === 1 ? "expired" : "cancelled";
      const ret = retentionRows[i % retentionRows.length]!;
      const createdAt = new Date(now - (1000 - i) * 1000);
      const chosenTarget = i === 999 ? staleTargetIssueId : targetIssueId;
      const targetSnapshots = i % 2 === 0 || i === 999
        ? {
            [chosenTarget]: {
              status: "todo",
              assigneeAgentId: null,
              assigneeUserId: null,
              updatedAt: targetUpdatedAt.toISOString(),
            },
          }
        : {
            [`attention:${ret.sourceKind}:${ret.sourceId}`]: {
              status: "attention",
              assigneeAgentId: null,
              assigneeUserId: null,
              updatedAt: ret.sourceActivityAt.toISOString(),
              attentionArchive: {
                companyId,
                sourceKind: ret.sourceKind,
                sourceId: ret.sourceId,
                expectedVersion: 1,
                activityAt: ret.sourceActivityAt.toISOString(),
                reason: "aging",
              },
            },
          };
      decisionRows.push({
        id,
        companyId,
        bundleId: null,
        originAgentId: agentId,
        originIssueId,
        originRunId: runId,
        title: `Decision ${i}`,
        body: "x".repeat(2000),
        options: [{ id: "yes", label: "Yes", effects: [] }],
        status,
        executionStatus: status === "decided" ? "succeeded" : null,
        chosenOptionId: status === "decided" ? "yes" : null,
        expiresAt: new Date(now + 86_400_000),
        signedSpec: "sig",
        targetSnapshots,
        createdAt,
        updatedAt: createdAt,
      });
      if (i % 2 === 0 || i === 999) {
        targetLinks.push({ decisionId: id, issueId: chosenTarget, companyId });
      }
      if (status === "decided") {
        execRows.push({
          id: randomUUID(),
          decisionId: id,
          effectIndex: 0,
          effectType: "comment_on_issue",
          targetIssueId: chosenTarget,
          status: "executed",
          executedAt: createdAt,
        });
        if (id === decidedDecisionId) {
          execRows.push({
            id: randomUUID(),
            decisionId: id,
            effectIndex: 1,
            effectType: "update_issue_status",
            targetIssueId: chosenTarget,
            status: "executed",
            executedAt: createdAt,
          });
        }
      }
    }

    for (let i = 0; i < decisionRows.length; i += 250) {
      await db.insert(decisions).values(decisionRows.slice(i, i + 250));
    }
    for (let i = 0; i < targetLinks.length; i += 500) {
      await db.insert(decisionTargetIssues).values(targetLinks.slice(i, i + 500));
    }
    for (let i = 0; i < execRows.length; i += 500) {
      await db.insert(decisionEffectExecutions).values(execRows.slice(i, i + 500));
    }
    await db.execute(sql.raw("ANALYZE decisions; ANALYZE decision_target_issues; ANALYZE decision_retention; ANALYZE decision_effect_executions; ANALYZE issues;"));
  }, 60_000);

  afterAll(async () => {
    if (db && companyId) {
      await db.delete(decisionTargetIssues).where(sql`${decisionTargetIssues.companyId} = ${companyId}`);
      await db.delete(decisions).where(sql`${decisions.companyId} = ${companyId}`);
      await db.delete(decisionRetention).where(sql`${decisionRetention.companyId} = ${companyId}`);
      await db.delete(heartbeatRuns).where(sql`${heartbeatRuns.companyId} = ${companyId}`);
      await db.delete(issues).where(sql`${issues.companyId} = ${companyId}`);
      await db.delete(agents).where(sql`${agents.companyId} = ${companyId}`);
      await db.delete(companies).where(sql`${companies.id} IN (${companyId}, ${otherCompanyId})`);
    }
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  it("prunes inactive lateral subqueries and inlines bounded LIMIT literals under force_generic_plan", async () => {
    const svc = decisionService(db, { wakeOriginAgent: async () => null });

    const openPlan = await captureAndExplainGenericJson(
      db,
      "q_decisions_read_open",
      () => svc.list(companyId, { status: "open", limit: 25 }),
    );
    expect(openPlan.queryText).toContain("LIMIT 25");
    expect(openPlan.nodes.some((n) => n["Relation Name"] === "decision_effect_executions")).toBe(false);
    expect(openPlan.nodes.some((n) => n["Index Name"] === "decisions_company_status_expires_at_idx" || n["Index Name"] === "decisions_open_expiry_idx")).toBe(true);
    expect(openPlan.nodes.some((n) => n["Index Name"] === "decision_retention_company_source_uq")).toBe(true);
    expect(openPlan.nodes.some((n) => n["Node Type"] === "Seq Scan")).toBe(false);

    const decidedPlan = await captureAndExplainGenericJson(
      db,
      "q_decisions_read_decided",
      () => svc.list(companyId, { status: "decided", limit: 20 }),
    );
    expect(decidedPlan.queryText).toContain("LIMIT 20");
    expect(decidedPlan.nodes.some((n) => n["Relation Name"] === "decision_target_issues")).toBe(false);
    expect(decidedPlan.nodes.some((n) => n["Relation Name"] === "issues")).toBe(false);
    expect(decidedPlan.nodes.some((n) => n["Relation Name"] === "decision_retention")).toBe(false);
    expect(decidedPlan.nodes.some((n) => n["Node Type"] === "Memoize")).toBe(false);
    expect(decidedPlan.nodes.some((n) => n["Index Name"] === "decision_effect_executions_decision_effect_uq")).toBe(true);
    expect(decidedPlan.nodes.some((n) => n["Node Type"] === "Seq Scan")).toBe(false);

    const zeroSpy = vi.spyOn(db, "execute");
    const empty = await svc.list(companyId, { limit: 0 });
    expect(empty).toEqual([]);
    expect(zeroSpy).not.toHaveBeenCalled();
    zeroSpy.mockRestore();

    const openRows = await svc.list(companyId, { status: "open", limit: 5 });
    expect(openRows.length).toBe(5);
    expect(openRows[0]?.id).toBe(openDecisionId);
    expect(openRows[0]?.targetChanged[staleTargetIssueId]).toBe(true);
    expect("executions" in openRows[0]!).toBe(false);

    const decidedRows = await svc.list(companyId, { status: "decided", limit: 5 });
    expect(decidedRows.length).toBe(5);
    for (const row of decidedRows) {
      expect(row.targetChanged).toEqual({});
      expect("executions" in row).toBe(true);
      if ("executions" in row) {
        expect(Array.isArray(row.executions)).toBe(true);
        expect(row.executions.length).toBeGreaterThanOrEqual(1);
      }
    }
  });

  it("overlaps decision and execution reads in a single concurrent wave for outcome(id)", async () => {
    const svc = decisionService(db, { wakeOriginAgent: async () => null });
    const originalSelect = db.select.bind(db);
    let inFlight = 0;
    let maxInFlight = 0;
    let selectCalls = 0;

    const spy = vi.spyOn(db, "select").mockImplementation((...args: Parameters<typeof db.select>) => {
      selectCalls += 1;
      const builder = originalSelect(...args);
      const wrapThenable = (target: object): object => new Proxy(target, {
        get(obj, prop, receiver) {
          if (prop === "then") {
            return (onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) => {
              inFlight += 1;
              maxInFlight = Math.max(maxInFlight, inFlight);
              const originalThen = Reflect.get(obj, "then", obj) as Promise<unknown>["then"];
              return new Promise<unknown>((resolve, reject) => {
                setTimeout(() => {
                  originalThen.call(obj, (val: unknown) => {
                    inFlight -= 1;
                    resolve(val);
                  }, (err: unknown) => {
                    inFlight -= 1;
                    reject(err);
                  });
                }, 15);
              }).then(onFulfilled, onRejected);
            };
          }
          const val = Reflect.get(obj, prop, receiver);
          if (typeof val === "function") {
            return (...fnArgs: unknown[]) => {
              const next = val.apply(obj, fnArgs);
              return next && typeof next === "object" ? wrapThenable(next) : next;
            };
          }
          return val;
        },
      });
      return wrapThenable(builder) as ReturnType<typeof db.select>;
    });

    try {
      const result = await svc.outcome(decidedDecisionId);
      expect(result.id).toBe(decidedDecisionId);
      expect(result.executions.map((e) => e.effectIndex)).toEqual([0, 1]);
      expect(selectCalls).toBe(2);
      expect(maxInFlight).toBe(2);
    } finally {
      spy.mockRestore();
    }

    const prefetched = await svc.get(decidedDecisionId);
    expect(prefetched).not.toBeNull();
    const prefetchedSpy = vi.spyOn(db, "select");
    const withPrefetched = await svc.outcome(decidedDecisionId, prefetched!);
    expect(prefetchedSpy).toHaveBeenCalledTimes(1);
    prefetchedSpy.mockRestore();
    expect(withPrefetched.id).toBe(decidedDecisionId);
    expect(withPrefetched.executions.map((e) => e.effectIndex)).toEqual([0, 1]);
  });

  it("eliminates redundant decisions lookup on GET /decisions/:id while preserving fail-closed auth", async () => {
    const boardApp = buildRouteApp(db, {
      type: "board",
      userId: "board-user",
      companyIds: [companyId],
      source: "session",
    });

    const selectSpy = vi.spyOn(db, "select");
    const boardRes = await request(boardApp).get(`/decisions/${decidedDecisionId}`);
    expect(boardRes.status).toBe(200);
    expect(boardRes.body.id).toBe(decidedDecisionId);
    expect(boardRes.body.executions.map((e: { effectIndex: number }) => e.effectIndex)).toEqual([0, 1]);
    expect(selectSpy).toHaveBeenCalledTimes(2);
    selectSpy.mockClear();

    const originAgentApp = buildRouteApp(db, {
      type: "agent",
      agentId,
      companyId,
      runId,
      source: "agent_jwt",
    });
    const agentRes = await request(originAgentApp).get(`/decisions/${decidedDecisionId}`);
    expect(agentRes.status).toBe(200);
    expect(agentRes.body.id).toBe(decidedDecisionId);
    expect(agentRes.body.executions.length).toBe(2);
    expect(selectSpy).toHaveBeenCalledTimes(2);
    selectSpy.mockClear();

    const otherAgentApp = buildRouteApp(db, {
      type: "agent",
      agentId: otherAgentId,
      companyId,
      runId,
      source: "agent_jwt",
    });
    const deniedAgentRes = await request(otherAgentApp).get(`/decisions/${decidedDecisionId}`);
    expect(deniedAgentRes.status).toBe(403);
    expect(selectSpy).toHaveBeenCalledTimes(1);
    selectSpy.mockClear();

    const crossCompanyApp = buildRouteApp(db, {
      type: "board",
      userId: "other-board-user",
      companyIds: [otherCompanyId],
      source: "session",
    });
    const crossCompanyRes = await request(crossCompanyApp).get(`/decisions/${decidedDecisionId}`);
    expect(crossCompanyRes.status).toBe(404);
    expect(selectSpy).toHaveBeenCalledTimes(1);
    selectSpy.mockClear();

    const unauthApp = buildRouteApp(db, {
      type: "none",
      source: "none",
    });
    const unauthRes = await request(unauthApp).get(`/decisions/${decidedDecisionId}`);
    expect(unauthRes.status).toBe(403);
    expect(selectSpy).toHaveBeenCalledTimes(0);
    selectSpy.mockRestore();
  });
});
