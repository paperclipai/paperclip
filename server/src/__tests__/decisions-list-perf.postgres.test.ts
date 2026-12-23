import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, asc, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  createDb,
  decisionBundles,
  decisionEffectExecutions,
  decisionRetention,
  decisions,
  decisionTargetIssues,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import type { AttentionArchiveManifestEntry } from "@paperclipai/shared";
import { errorHandler } from "../middleware/error-handler.js";
import { decisionRoutes } from "../routes/decisions.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { decisionService } from "../services/decisions.js";

const externalUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_DECISIONS_TEST_DATABASE_URL");
const support = externalUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describePg = support.supported ? describe : describe.skip;

type Snapshot = {
  status: string;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  updatedAt: string;
  attentionArchive?: unknown;
};

async function legacyListDecisions(
  db: ReturnType<typeof createDb>,
  companyId: string,
  filter: { status?: string; bundleId?: string; targetIssueId?: string; originAgentId?: string; limit?: number } = {},
) {
  const conditions = [eq(decisions.companyId, companyId)];
  if (filter.status) conditions.push(eq(decisions.status, filter.status));
  if (filter.bundleId) conditions.push(eq(decisions.bundleId, filter.bundleId));
  if (filter.originAgentId) conditions.push(eq(decisions.originAgentId, filter.originAgentId));
  if (filter.targetIssueId) {
    const links = await db.select({ id: decisionTargetIssues.decisionId }).from(decisionTargetIssues)
      .where(and(eq(decisionTargetIssues.companyId, companyId), eq(decisionTargetIssues.issueId, filter.targetIssueId)));
    if (!links.length) return [];
    conditions.push(inArray(decisions.id, links.map((row) => row.id)));
  }
  const rows = await db.select().from(decisions).where(and(...conditions)).orderBy(desc(decisions.createdAt)).limit(Math.min(filter.limit ?? 50, 100));
  const openDecisionIds = rows.filter((decision) => decision.status === "open").map((decision) => decision.id);
  const currentIssueTargetIds = rows.flatMap((decision) => Object.keys(decision.targetSnapshots as Record<string, Snapshot>))
    .filter((id) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id));
  const currentTargets = openDecisionIds.length && currentIssueTargetIds.length
    ? await db.select({ id: issues.id, updatedAt: issues.updatedAt })
      .from(decisionTargetIssues)
      .innerJoin(issues, and(eq(issues.companyId, companyId), eq(issues.id, decisionTargetIssues.issueId)))
      .where(and(eq(decisionTargetIssues.companyId, companyId), inArray(decisionTargetIssues.decisionId, openDecisionIds), inArray(issues.id, currentIssueTargetIds)))
    : [];
  const currentTargetsById = new Map(currentTargets.map((target) => [target.id, target.updatedAt]));
  const attentionSnapshotIds = rows.flatMap((decision) => Object.values(decision.targetSnapshots as Record<string, Snapshot>))
    .map((snapshot) => snapshot.attentionArchive as AttentionArchiveManifestEntry | undefined)
    .filter((entry): entry is AttentionArchiveManifestEntry => Boolean(entry))
    .map((entry) => entry.sourceId);
  const currentAttentionStates = attentionSnapshotIds.length
    ? await db.select().from(decisionRetention).where(and(
      eq(decisionRetention.companyId, companyId),
      inArray(decisionRetention.sourceId, attentionSnapshotIds),
    ))
    : [];
  const currentAttentionByKey = new Map(currentAttentionStates.map((state) => [
    `attention:${state.sourceKind}:${state.sourceId}`,
    state,
  ]));
  const terminalDecisionIds = rows.filter((decision) => decision.status !== "open").map((decision) => decision.id);
  const terminalExecutions = terminalDecisionIds.length
    ? await db.select().from(decisionEffectExecutions)
      .where(inArray(decisionEffectExecutions.decisionId, terminalDecisionIds))
      .orderBy(asc(decisionEffectExecutions.decisionId), asc(decisionEffectExecutions.effectIndex))
    : [];
  const executionsByDecision = new Map<string, typeof terminalExecutions>();
  for (const execution of terminalExecutions) {
    const grouped = executionsByDecision.get(execution.decisionId) ?? [];
    grouped.push(execution);
    executionsByDecision.set(execution.decisionId, grouped);
  }
  return rows.map((decision) => {
    const changed: Record<string, boolean> = {};
    if (decision.status === "open") {
      for (const [id, snapshot] of Object.entries(decision.targetSnapshots as Record<string, Snapshot>)) {
        if (id.startsWith("attention:")) {
          const entry = snapshot.attentionArchive as AttentionArchiveManifestEntry | undefined;
          const current = currentAttentionByKey.get(id);
          changed[id] = !entry || !current || current.version !== entry.expectedVersion
            || current.sourceActivityAt.toISOString() !== entry.activityAt || Boolean(current.archivedAt);
          continue;
        }
        const currentUpdatedAt = currentTargetsById.get(id);
        changed[id] = !currentUpdatedAt || currentUpdatedAt.toISOString() !== snapshot.updatedAt;
      }
    }
    return {
      ...decision,
      targetChanged: changed,
      ...(decision.status === "open" ? {} : { executions: executionsByDecision.get(decision.id) ?? [] }),
    };
  });
}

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

async function captureServiceListQuery(
  db: ReturnType<typeof createDb>,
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
  return { queryText, formattedParams };
}

async function explainServiceList(
  db: ReturnType<typeof createDb>,
  stmtName: string,
  run: () => Promise<unknown>,
) {
  const { queryText, formattedParams } = await captureServiceListQuery(db, run);
  return db.transaction(async (tx) => {
    await tx.execute(sql.raw("SET LOCAL plan_cache_mode = force_generic_plan"));
    await tx.execute(sql.raw(`PREPARE ${stmtName} AS ${queryText}`));
    const res = await tx.execute(sql.raw(`EXPLAIN (ANALYZE, BUFFERS) EXECUTE ${stmtName}(${formattedParams})`));
    await tx.execute(sql.raw(`DEALLOCATE ${stmtName}`));
    return res.map((row) => String(Object.values(row)[0])).join("\n");
  });
}

async function explainServiceListJson(
  db: ReturnType<typeof createDb>,
  stmtName: string,
  run: () => Promise<unknown>,
) {
  const { queryText, formattedParams } = await captureServiceListQuery(db, run);
  const planJson = await db.transaction(async (tx) => {
    await tx.execute(sql.raw("SET LOCAL plan_cache_mode = force_generic_plan"));
    await tx.execute(sql.raw(`PREPARE ${stmtName} AS ${queryText}`));
    const res = await tx.execute(sql.raw(`EXPLAIN (ANALYZE, COSTS OFF, FORMAT JSON) EXECUTE ${stmtName}(${formattedParams})`));
    await tx.execute(sql.raw(`DEALLOCATE ${stmtName}`));
    const first = res[0] as Record<string, unknown>;
    const raw = Object.values(first)[0];
    return (typeof raw === "string" ? JSON.parse(raw) : raw) as Array<{ Plan: ExplainPlanNode }>;
  });
  return { queryText, nodes: flattenPlanNodes(planJson[0]!.Plan) };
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

describePg("decisionService.list fast path", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  let companyId: string;
  let emptyCompanyId: string;
  let agentId: string;
  let otherAgentId: string;
  let originIssueId: string;
  let targetIssueId: string;
  let staleTargetIssueId: string;
  let runId: string;
  let bundleId: string;
  let decidedDecisionId: string;

  beforeAll(async () => {
    if (!externalUrl) tempDb = await startEmbeddedPostgresTestDatabase("paperclip-decisions-perf-");
    db = createDb(externalUrl ?? tempDb!.connectionString, { maxConnections: 6, idleTimeoutSeconds: 0, maxLifetimeSeconds: 0 });

    companyId = randomUUID();
    emptyCompanyId = randomUUID();
    agentId = randomUUID();
    otherAgentId = randomUUID();
    originIssueId = randomUUID();
    targetIssueId = randomUUID();
    staleTargetIssueId = randomUUID();
    runId = randomUUID();
    bundleId = randomUUID();
    decidedDecisionId = randomUUID();

    const now = Date.now();
    const targetUpdatedAt = new Date(now - 5000);
    const staleUpdatedAt = new Date(now - 1000);

    await db.insert(companies).values([
      { id: companyId, name: "Main", issuePrefix: `M${companyId.slice(0, 6)}`, requireBoardApprovalForNewAgents: false },
      { id: emptyCompanyId, name: "Empty", issuePrefix: `E${emptyCompanyId.slice(0, 6)}`, requireBoardApprovalForNewAgents: false },
    ]);
    await db.insert(agents).values([
      {
        id: agentId,
        companyId,
        name: "Agent",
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
    for (let i = 0; i < 1500; i++) {
      issueRows.push({ id: randomUUID(), companyId, title: `Issue ${i}`, status: "todo", priority: "medium", updatedAt: targetUpdatedAt });
    }
    for (let i = 0; i < issueRows.length; i += 500) {
      await db.insert(issues).values(issueRows.slice(i, i + 500));
    }

    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      contextSnapshot: { issueId: originIssueId },
    });

    await db.insert(decisionBundles).values({
      id: bundleId,
      companyId,
      title: "Bundle",
      summary: "Summary",
      originAgentId: agentId,
      originIssueId,
      originRunId: runId,
    });

    const retentionRows = [];
    for (let i = 0; i < 2000; i++) {
      const sourceKind = i % 2 === 0 ? "decision" : "approval";
      const sourceId = randomUUID();
      retentionRows.push({
        id: randomUUID(),
        companyId,
        sourceKind,
        sourceId,
        sourceActivityAt: new Date(now - i * 1000),
        version: i === 1997 ? 2 : 1,
        archivedAt: i === 1999 ? new Date(now - 500) : null,
        archivedByType: i === 1999 ? "system" : null,
      });
    }
    for (let i = 0; i < retentionRows.length; i += 500) {
      await db.insert(decisionRetention).values(retentionRows.slice(i, i + 500));
    }

    const decisionRows = [];
    const targetLinkRows = [];
    const execRows = [];
    const bigBody = "x".repeat(4000);
    for (let i = 0; i < 2000; i++) {
      const id = i === 1977 ? decidedDecisionId : randomUUID();
      const isOpen = i >= 1980;
      const status = isOpen ? "open" : i % 3 === 0 ? "decided" : i % 3 === 1 ? "expired" : "cancelled";
      const ret = retentionRows[i]!;
      const createdAt = new Date(now - (2000 - i) * 1000);
      const useStaleIssue = i === 1998;
      const chosenTargetId = useStaleIssue ? staleTargetIssueId : targetIssueId;
      const targetSnapshots = i % 2 === 0
        ? {
            [chosenTargetId]: {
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
        bundleId: i >= 1995 ? bundleId : null,
        originAgentId: agentId,
        originIssueId,
        originRunId: runId,
        title: `Decision ${i}`,
        body: bigBody,
        options: [{ id: "yes", label: "Yes", effects: [] }],
        status,
        expiresAt: new Date(now + 86_400_000),
        signedSpec: "sig",
        targetSnapshots,
        createdAt,
        updatedAt: createdAt,
      });
      if (i % 2 === 0) {
        targetLinkRows.push({ decisionId: id, issueId: chosenTargetId, companyId });
      }
      if (status === "decided") {
        execRows.push({
          id: randomUUID(),
          decisionId: id,
          effectIndex: 0,
          effectType: "comment_on_issue",
          targetIssueId: chosenTargetId,
          status: "executed",
          executedAt: createdAt,
        });
        if (id === decidedDecisionId) {
          execRows.push({
            id: randomUUID(),
            decisionId: id,
            effectIndex: 1,
            effectType: "update_issue_status",
            targetIssueId: chosenTargetId,
            status: "executed",
            executedAt: createdAt,
          });
        }
      }
    }
    for (let i = 0; i < decisionRows.length; i += 250) {
      await db.insert(decisions).values(decisionRows.slice(i, i + 250));
    }
    for (let i = 0; i < targetLinkRows.length; i += 500) {
      await db.insert(decisionTargetIssues).values(targetLinkRows.slice(i, i + 500));
    }
    for (let i = 0; i < execRows.length; i += 500) {
      await db.insert(decisionEffectExecutions).values(execRows.slice(i, i + 500));
    }

    await db.execute(sql.raw("ANALYZE decisions; ANALYZE decision_target_issues; ANALYZE decision_retention; ANALYZE decision_effect_executions; ANALYZE issues;"));
  }, 60_000);

  afterAll(async () => {
    if (db && companyId && emptyCompanyId) {
      const scopedCompanyIds = [companyId, emptyCompanyId];
      const scopedDecisions = await db
        .select({ id: decisions.id })
        .from(decisions)
        .where(inArray(decisions.companyId, scopedCompanyIds));
      const scopedDecisionIds = scopedDecisions.map((row) => row.id);
      if (scopedDecisionIds.length > 0) {
        await db.delete(decisionEffectExecutions).where(inArray(decisionEffectExecutions.decisionId, scopedDecisionIds));
      }
      await db.delete(decisionTargetIssues).where(inArray(decisionTargetIssues.companyId, scopedCompanyIds));
      await db.delete(decisions).where(inArray(decisions.companyId, scopedCompanyIds));
      await db.delete(decisionBundles).where(inArray(decisionBundles.companyId, scopedCompanyIds));
      await db.delete(decisionRetention).where(inArray(decisionRetention.companyId, scopedCompanyIds));
      await db.delete(heartbeatRuns).where(inArray(heartbeatRuns.companyId, scopedCompanyIds));
      await db.delete(issues).where(inArray(issues.companyId, scopedCompanyIds));
      await db.delete(agents).where(inArray(agents.companyId, scopedCompanyIds));
      await db.delete(companies).where(inArray(companies.id, scopedCompanyIds));
    }
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  it("matches legacy response parity across all filter combinations in a single SQL query", async () => {
    const svc = decisionService(db, { wakeOriginAgent: async () => {} });
    const filters: Array<{ label: string; cid: string; filter: Parameters<typeof svc.list>[1]; legacyMinQueries: number }> = [
      { label: "all", cid: companyId, filter: {}, legacyMinQueries: 4 },
      { label: "status=open", cid: companyId, filter: { status: "open" }, legacyMinQueries: 3 },
      { label: "status=decided", cid: companyId, filter: { status: "decided" }, legacyMinQueries: 3 },
      { label: "bundleId", cid: companyId, filter: { bundleId }, legacyMinQueries: 3 },
      { label: "targetIssueId", cid: companyId, filter: { targetIssueId }, legacyMinQueries: 4 },
      { label: "originAgentId+limit", cid: companyId, filter: { originAgentId: agentId, limit: 15 }, legacyMinQueries: 3 },
      { label: "empty-company", cid: emptyCompanyId, filter: {}, legacyMinQueries: 1 },
      { label: "empty-company-open", cid: emptyCompanyId, filter: { status: "open" }, legacyMinQueries: 1 },
      { label: "missing-targetIssueId", cid: companyId, filter: { targetIssueId: randomUUID() }, legacyMinQueries: 1 },
    ];

    for (const item of filters) {
      const legacySelectSpy = vi.spyOn(db, "select");
      const legacyResult = await legacyListDecisions(db, item.cid, item.filter);
      const legacyCalls = legacySelectSpy.mock.calls.length;
      legacySelectSpy.mockRestore();

      const fastSelectSpy = vi.spyOn(db, "select");
      const fastExecuteSpy = vi.spyOn(db, "execute");
      const fastResult = await svc.list(item.cid, item.filter);
      const fastSelectCalls = fastSelectSpy.mock.calls.length;
      const fastExecuteCalls = fastExecuteSpy.mock.calls.length;
      fastSelectSpy.mockRestore();
      fastExecuteSpy.mockRestore();

      expect(legacyCalls, `${item.label} legacy query count`).toBeGreaterThanOrEqual(item.legacyMinQueries);
      expect(fastSelectCalls, `${item.label} fast select count`).toBe(0);
      expect(fastExecuteCalls, `${item.label} fast execute count`).toBe(1);
      expect(fastResult, `${item.label} parity`).toEqual(legacyResult);
    }
  });

  it("uses indexed lookups under force_generic_plan for open decisions and retention", async () => {
    const svc = decisionService(db, { wakeOriginAgent: async () => {} });
    const planOpen = await explainServiceList(
      db,
      "q_decisions_fast_open",
      () => svc.list(companyId, { status: "open" }),
    );

    expect(planOpen).toContain("decisions_company_status_expires_at_idx");
    expect(planOpen).toContain("decision_retention_company_source_uq");
    expect(planOpen).not.toContain("Seq Scan on decisions");
    expect(planOpen).not.toContain("Seq Scan on decision_retention");
    expect(planOpen).not.toContain("Seq Scan on issues");
    expect(planOpen).not.toContain("Seq Scan on decision_effect_executions");

    const planTarget = await explainServiceList(
      db,
      "q_decisions_fast_target",
      () => svc.list(companyId, { targetIssueId: staleTargetIssueId }),
    );

    expect(planTarget).toContain("decision_target_issues_issue_idx");
    expect(planTarget).not.toContain("Seq Scan on decision_target_issues");
  });

  it("prunes inactive lateral subqueries and inlines bounded LIMIT literals under force_generic_plan", async () => {
    const svc = decisionService(db, { wakeOriginAgent: async () => {} });

    const openPlan = await explainServiceListJson(
      db,
      "q_decisions_pruned_open",
      () => svc.list(companyId, { status: "open", limit: 25 }),
    );
    expect(openPlan.queryText).toContain("LIMIT 25");
    expect(openPlan.nodes.some((n) => n["Relation Name"] === "decision_effect_executions")).toBe(false);

    const decidedPlan = await explainServiceListJson(
      db,
      "q_decisions_pruned_decided",
      () => svc.list(companyId, { status: "decided", limit: 20 }),
    );
    expect(decidedPlan.queryText).toContain("LIMIT 20");
    expect(decidedPlan.nodes.some((n) => n["Relation Name"] === "decision_target_issues")).toBe(false);
    expect(decidedPlan.nodes.some((n) => n["Relation Name"] === "issues")).toBe(false);
    expect(decidedPlan.nodes.some((n) => n["Relation Name"] === "decision_retention")).toBe(false);

    const zeroSpy = vi.spyOn(db, "execute");
    const empty = await svc.list(companyId, { limit: 0 });
    expect(empty).toEqual([]);
    expect(zeroSpy).not.toHaveBeenCalled();
    zeroSpy.mockRestore();
  });

  it("overlaps decision and execution reads in a single concurrent wave for outcome(id)", async () => {
    const svc = decisionService(db, { wakeOriginAgent: async () => {} });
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
      companyIds: [emptyCompanyId],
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
