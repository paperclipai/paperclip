import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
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

async function explainGeneric(
  db: ReturnType<typeof createDb>,
  stmtName: string,
  prepSql: string,
  execSql: string,
) {
  return db.transaction(async (tx) => {
    await tx.execute(sql.raw("SET LOCAL plan_cache_mode = force_generic_plan"));
    await tx.execute(sql.raw(`PREPARE ${stmtName} AS ${prepSql}`));
    const res = await tx.execute(sql.raw(`EXPLAIN (ANALYZE, BUFFERS) EXECUTE ${stmtName}${execSql}`));
    await tx.execute(sql.raw(`DEALLOCATE ${stmtName}`));
    return res.map((row) => String(Object.values(row)[0])).join("\n");
  });
}

describePg("decisionService.list fast path", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  let companyId: string;
  let emptyCompanyId: string;
  let agentId: string;
  let originIssueId: string;
  let targetIssueId: string;
  let staleTargetIssueId: string;
  let runId: string;
  let bundleId: string;

  beforeAll(async () => {
    if (!externalUrl) tempDb = await startEmbeddedPostgresTestDatabase("paperclip-decisions-perf-");
    db = createDb(externalUrl ?? tempDb!.connectionString, { maxConnections: 6, idleTimeoutSeconds: 0, maxLifetimeSeconds: 0 });

    companyId = randomUUID();
    emptyCompanyId = randomUUID();
    agentId = randomUUID();
    originIssueId = randomUUID();
    targetIssueId = randomUUID();
    staleTargetIssueId = randomUUID();
    runId = randomUUID();
    bundleId = randomUUID();

    const now = Date.now();
    const targetUpdatedAt = new Date(now - 5000);
    const staleUpdatedAt = new Date(now - 1000);

    await db.insert(companies).values([
      { id: companyId, name: "Main", issuePrefix: `M${companyId.slice(0, 6)}`, requireBoardApprovalForNewAgents: false },
      { id: emptyCompanyId, name: "Empty", issuePrefix: `E${emptyCompanyId.slice(0, 6)}`, requireBoardApprovalForNewAgents: false },
    ]);
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Agent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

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
      const id = randomUUID();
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
    const planOpen = await explainGeneric(
      db,
      "q_decisions_fast_open",
      `WITH matched_decisions AS (
        SELECT d.*
        FROM decisions d
        WHERE d.company_id = $1 AND d.status = 'open'
        ORDER BY d.created_at DESC
        LIMIT $2
      )
      SELECT
        d.id,
        issue_targets.rows AS "currentIssueTargets",
        attention_targets.rows AS "currentAttentionStates",
        exec_rows.rows AS "terminalExecutions"
      FROM matched_decisions d
      LEFT JOIN LATERAL (
        SELECT COALESCE(jsonb_agg(jsonb_build_object('id', i.id, 'updatedAt', i.updated_at)), '[]'::jsonb) AS rows
        FROM decision_target_issues dti
        INNER JOIN issues i ON i.company_id = $1 AND i.id = dti.issue_id
        WHERE d.status = 'open' AND dti.company_id = $1 AND dti.decision_id = d.id
      ) issue_targets ON true
      LEFT JOIN LATERAL (
        SELECT COALESCE(jsonb_agg(jsonb_build_object('sourceKind', dr.source_kind, 'sourceId', dr.source_id, 'version', dr.version, 'sourceActivityAt', dr.source_activity_at, 'archivedAt', dr.archived_at)), '[]'::jsonb) AS rows
        FROM jsonb_each(d.target_snapshots) AS snap(key, val)
        INNER JOIN decision_retention dr
          ON dr.company_id = $1
         AND dr.source_kind = snap.val -> 'attentionArchive' ->> 'sourceKind'
         AND dr.source_id = snap.val -> 'attentionArchive' ->> 'sourceId'
        WHERE d.status = 'open'
          AND snap.key LIKE 'attention:%'
          AND jsonb_typeof(snap.val -> 'attentionArchive') = 'object'
      ) attention_targets ON true
      LEFT JOIN LATERAL (
        SELECT COALESCE(jsonb_agg(jsonb_build_object('id', e.id) ORDER BY e.effect_index ASC), '[]'::jsonb) AS rows
        FROM decision_effect_executions e
        WHERE d.status <> 'open' AND e.decision_id = d.id
      ) exec_rows ON true
      ORDER BY d.created_at DESC`,
      `('${companyId}', 50)`,
    );

    expect(planOpen).toContain("decisions_company_status_expires_at_idx");
    expect(planOpen).toContain("decision_retention_company_source_uq");
    expect(planOpen).not.toContain("Seq Scan on decisions");
    expect(planOpen).not.toContain("Seq Scan on decision_retention");
    expect(planOpen).not.toContain("Seq Scan on issues");
    expect(planOpen).not.toContain("Seq Scan on decision_effect_executions");

    const planTarget = await explainGeneric(
      db,
      "q_decisions_fast_target",
      `WITH matched_decisions AS (
        SELECT d.*
        FROM decisions d
        WHERE d.company_id = $1
          AND EXISTS (
            SELECT 1
            FROM decision_target_issues dti
            WHERE dti.company_id = $1
              AND dti.issue_id = $2
              AND dti.decision_id = d.id
          )
        ORDER BY d.created_at DESC
        LIMIT $3
      )
      SELECT d.id
      FROM matched_decisions d
      ORDER BY d.created_at DESC`,
      `('${companyId}', '${staleTargetIssueId}', 50)`,
    );

    expect(planTarget).toContain("decision_target_issues_issue_idx");
    expect(planTarget).not.toContain("Seq Scan on decision_target_issues");
  });
});
