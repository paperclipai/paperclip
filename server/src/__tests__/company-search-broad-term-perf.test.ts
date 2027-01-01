import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  assets,
  companies,
  createDb,
  documents,
  heartbeatRuns,
  issueAttachments,
  issueComments,
  issueDocuments,
  issueLabels,
  issueRecoveryActions,
  issueThreadInteractions,
  issueWorkProducts,
  issues,
  labels,
  projects,
} from "@paperclipai/db";
import { companySearchQuerySchema, type IssueThreadInteractionPayload } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { captureClientQueries, captureTransactionQueries, explainGenericPlanTree, flattenRawPlan } from "./helpers/query-plan.js";
import { companySearchService } from "../services/company-search.js";
import { issueDisplayStatusSql } from "../services/issue-display-status.js";

const externalDatabaseUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_COMPANY_SEARCH_TEST_DATABASE_URL");
const embeddedPostgresSupport = externalDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

function findCorrelatedSubplans(root: Record<string, unknown>, tables: Set<string>): Record<string, unknown>[] {
  const matches: Record<string, unknown>[] = [];
  function walk(node: Record<string, unknown>, inSubplan: boolean) {
    const inside = inSubplan || node["Parent Relationship"] === "SubPlan";
    const rel = typeof node["Relation Name"] === "string" ? node["Relation Name"] : undefined;
    if (inside && rel && tables.has(rel)) {
      matches.push(node);
    }
    if (Array.isArray(node.Plans)) {
      for (const child of node.Plans) {
        walk(child as Record<string, unknown>, inside);
      }
    }
  }
  walk(root, false);
  return matches;
}

describeEmbeddedPostgres("companySearchService broad-term performance and parity", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db!: ReturnType<typeof createDb>;
  let planDb!: ReturnType<typeof createDb>;
  const companyId = randomUUID();
  const agentId = randomUUID();
  const projectId = randomUUID();
  const labelIds = [randomUUID(), randomUUID(), randomUUID()];
  const totalIssues = 3000;
  let activeRunInteractionIssueId = "";
  let activeRecoveryInteractionIssueId = "";
  let pureInteractionIssueId = "";
  let standaloneAttachmentIssueId = "";
  let dedupedByWpTitleIssueId = "";
  let dedupedByIssueTitleIssueId = "";
  let nonDedupedWpIssueId = "";

  beforeAll(async () => {
    if (externalDatabaseUrl) {
      db = createDb(externalDatabaseUrl, { maxConnections: 6 });
      planDb = createDb(externalDatabaseUrl, { maxConnections: 1 });
      await db.execute(sql`TRUNCATE TABLE companies CASCADE`);
    } else {
      tempDb = await startEmbeddedPostgresTestDatabase("paperclip-company-search-broad-perf-");
      db = createDb(tempDb.connectionString, { maxConnections: 6 });
      planDb = createDb(tempDb.connectionString, { maxConnections: 1 });
    }
    await db.execute(sql.raw("CREATE EXTENSION IF NOT EXISTS pg_trgm"));

    await db.insert(companies).values({ id: companyId, name: "Broad Search Co", issuePrefix: "BRDS" });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Agent Worker",
      role: "engineer",
      status: "idle",
      adapterType: "process",
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Agent Platform",
      description: "Core agent runtime",
    });
    await db.insert(labels).values(
      labelIds.map((id, i) => ({ id, companyId, name: `label-${i}`, color: "#333333" })),
    );

    const baseMs = Date.UTC(2026, 0, 1, 0, 0, 0);
    const issueIds: string[] = [];
    const issueBatch: Array<typeof issues.$inferInsert> = [];
    for (let i = 0; i < totalIssues; i++) {
      const id = randomUUID();
      issueIds.push(id);
      const status = i < 2400 ? "done" : i < 2750 ? "cancelled" : i < 2880 ? "todo" : "in_progress";
      const updatedAt = new Date(baseMs + i * 60_000);
      issueBatch.push({
        id,
        companyId,
        identifier: `BRDS-${i + 1}`,
        title: i % 3 === 0 ? `Agent workflow task ${i}` : `Background job ${i}`,
        description: i % 2 === 0 ? `Detailed agent execution notes for task ${i}. ${"payload ".repeat(350)}` : null,
        status,
        priority: i % 4 === 0 ? "high" : "medium",
        assigneeAgentId: i % 5 === 0 ? null : agentId,
        projectId: i % 2 === 0 ? projectId : null,
        createdAt: updatedAt,
        updatedAt,
      });
    }
    for (let i = 0; i < issueBatch.length; i += 500) {
      await db.insert(issues).values(issueBatch.slice(i, i + 500));
    }

    const commentBatch: Array<typeof issueComments.$inferInsert> = [];
    for (let i = 0; i < totalIssues; i++) {
      for (let c = 0; c < 2; c++) {
        commentBatch.push({
          companyId,
          issueId: issueIds[i]!,
          authorAgentId: agentId,
          body: `Agent comment ${c} on task ${i}: progress update for agent run.`,
          createdAt: new Date(baseMs + i * 60_000 + c * 1000),
          updatedAt: new Date(baseMs + i * 60_000 + c * 1000),
        });
      }
    }
    for (let i = 0; i < commentBatch.length; i += 1000) {
      await db.insert(issueComments).values(commentBatch.slice(i, i + 1000));
    }

    const docBatch: Array<typeof documents.$inferInsert> = [];
    const issueDocBatch: Array<typeof issueDocuments.$inferInsert> = [];
    for (let i = 0; i < 600; i++) {
      const docId = randomUUID();
      docBatch.push({
        id: docId,
        companyId,
        title: `Agent spec ${i}`,
        latestBody: `Specification for agent task ${i}.`,
        createdByAgentId: agentId,
        updatedAt: new Date(baseMs + i * 60_000),
      });
      issueDocBatch.push({
        companyId,
        issueId: issueIds[i]!,
        documentId: docId,
        key: `spec-${i}`,
      });
    }
    for (let i = 0; i < docBatch.length; i += 300) {
      await db.insert(documents).values(docBatch.slice(i, i + 300));
      await db.insert(issueDocuments).values(issueDocBatch.slice(i, i + 300));
    }

    const assetBatch: Array<typeof assets.$inferInsert> = [];
    const attBatch: Array<typeof issueAttachments.$inferInsert> = [];
    const wpBatch: Array<typeof issueWorkProducts.$inferInsert> = [];
    for (let i = 0; i < 300; i++) {
      const assetId = randomUUID();
      const attId = randomUUID();
      assetBatch.push({
        id: assetId,
        companyId,
        provider: "local",
        objectKey: `obj-${i}`,
        contentType: "text/plain",
        byteSize: 100,
        sha256: `sha-${i}`,
        originalFilename: `agent-report-${i}.txt`,
        createdByAgentId: agentId,
      });
      attBatch.push({
        id: attId,
        companyId,
        issueId: issueIds[i]!,
        assetId,
        updatedAt: new Date(baseMs + i * 60_000),
      });
      wpBatch.push({
        companyId,
        issueId: issueIds[i]!,
        type: "artifact",
        provider: "paperclip",
        title: `Agent output ${i}`,
        status: "ready",
        summary: `Generated by agent ${i}`,
        metadata: i % 2 === 0 ? { attachmentId: attId } : {},
        updatedAt: new Date(baseMs + i * 60_000),
      });
    }
    await db.insert(assets).values(assetBatch);
    await db.insert(issueAttachments).values(attBatch);
    await db.insert(issueWorkProducts).values(wpBatch);

    const labelBatch: Array<typeof issueLabels.$inferInsert> = [];
    for (let i = 0; i < 1800; i++) {
      labelBatch.push({
        companyId,
        issueId: issueIds[i]!,
        labelId: labelIds[i % labelIds.length]!,
      });
    }
    for (let i = 0; i < labelBatch.length; i += 900) {
      await db.insert(issueLabels).values(labelBatch.slice(i, i + 900));
    }

    activeRunInteractionIssueId = issueIds[2881]!;
    activeRecoveryInteractionIssueId = issueIds[2921]!;
    pureInteractionIssueId = issueIds[2961]!;

    const runBatch: Array<typeof heartbeatRuns.$inferInsert> = [];
    for (let i = 2880; i < 2920; i++) {
      runBatch.push({
        companyId,
        agentId,
        issueId: issueIds[i]!,
        scopeKind: "issue",
        status: "running",
        invocationSource: "assignment",
      });
    }
    await db.insert(heartbeatRuns).values(runBatch);

    const recBatch: Array<typeof issueRecoveryActions.$inferInsert> = [];
    for (let i = 2920; i < 2950; i++) {
      recBatch.push({
        companyId,
        sourceIssueId: issueIds[i]!,
        kind: "workspace_recovery",
        cause: "native_workspace_sync_out_unrecoverable",
        fingerprint: `fp-${i}`,
        nextAction: "retry",
        status: "active",
        ownerAgentId: agentId,
      });
    }
    await db.insert(issueRecoveryActions).values(recBatch);

    const pendingInteractionPayload = { prompt: "Confirm step" } as unknown as IssueThreadInteractionPayload;
    await db.insert(issueThreadInteractions).values([
      {
        companyId,
        issueId: activeRunInteractionIssueId,
        kind: "request_confirmation",
        status: "pending",
        title: "Confirm active run task",
        effectiveResolverPolicy: "anyone",
        effectiveResolverPolicySource: "requested",
        payload: pendingInteractionPayload,
      },
      {
        companyId,
        issueId: activeRecoveryInteractionIssueId,
        kind: "request_confirmation",
        status: "pending",
        title: "Confirm recovery task",
        effectiveResolverPolicy: "anyone",
        effectiveResolverPolicySource: "requested",
        payload: pendingInteractionPayload,
      },
      {
        companyId,
        issueId: pureInteractionIssueId,
        kind: "request_confirmation",
        status: "pending",
        title: "Confirm review task",
        effectiveResolverPolicy: "anyone",
        effectiveResolverPolicySource: "requested",
        payload: pendingInteractionPayload,
      },
    ]);

    standaloneAttachmentIssueId = randomUUID();
    dedupedByWpTitleIssueId = randomUUID();
    dedupedByIssueTitleIssueId = randomUUID();
    nonDedupedWpIssueId = randomUUID();
    const dedupeTestTime = new Date(Date.UTC(2026, 5, 1, 0, 0, 0));
    await db.insert(issues).values([
      {
        id: standaloneAttachmentIssueId,
        companyId,
        identifier: "BRDS-9001",
        title: "Neutral standalone attachment task",
        status: "todo",
        priority: "medium",
        updatedAt: dedupeTestTime,
      },
      {
        id: dedupedByWpTitleIssueId,
        companyId,
        identifier: "BRDS-9002",
        title: "Neutral wp title dedupe task",
        status: "todo",
        priority: "medium",
        updatedAt: dedupeTestTime,
      },
      {
        id: dedupedByIssueTitleIssueId,
        companyId,
        identifier: "BRDS-9003",
        title: "Zephyrprobe issue title dedupe task",
        status: "todo",
        priority: "medium",
        updatedAt: dedupeTestTime,
      },
      {
        id: nonDedupedWpIssueId,
        companyId,
        identifier: "BRDS-9004",
        title: "Neutral non-dedupe task",
        status: "todo",
        priority: "medium",
        updatedAt: dedupeTestTime,
      },
    ]);
    const specialAssets = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const specialAttachments = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await db.insert(assets).values(
      specialAssets.map((id, idx) => ({
        id,
        companyId,
        provider: "local",
        objectKey: `zephyr-${idx}`,
        contentType: "text/plain",
        byteSize: 42,
        sha256: `zephyr-sha-${idx}`,
        originalFilename: `zephyrprobe-file-${idx}.txt`,
        createdByAgentId: agentId,
      })),
    );
    await db.insert(issueAttachments).values([
      { id: specialAttachments[0]!, companyId, issueId: standaloneAttachmentIssueId, assetId: specialAssets[0]!, updatedAt: dedupeTestTime },
      { id: specialAttachments[1]!, companyId, issueId: dedupedByWpTitleIssueId, assetId: specialAssets[1]!, updatedAt: dedupeTestTime },
      { id: specialAttachments[2]!, companyId, issueId: dedupedByIssueTitleIssueId, assetId: specialAssets[2]!, updatedAt: dedupeTestTime },
      { id: specialAttachments[3]!, companyId, issueId: nonDedupedWpIssueId, assetId: specialAssets[3]!, updatedAt: dedupeTestTime },
    ]);
    await db.insert(issueWorkProducts).values([
      {
        companyId,
        issueId: dedupedByWpTitleIssueId,
        type: "artifact",
        provider: "paperclip",
        title: "Zephyrprobe work product match",
        status: "ready",
        metadata: { attachmentId: specialAttachments[1]! },
        updatedAt: dedupeTestTime,
      },
      {
        companyId,
        issueId: dedupedByIssueTitleIssueId,
        type: "artifact",
        provider: "paperclip",
        title: "Plain output title",
        status: "ready",
        metadata: { attachmentId: specialAttachments[2]! },
        updatedAt: dedupeTestTime,
      },
      {
        companyId,
        issueId: nonDedupedWpIssueId,
        type: "artifact",
        provider: "paperclip",
        title: "Plain unrelated output",
        status: "ready",
        metadata: { attachmentId: specialAttachments[3]! },
        updatedAt: dedupeTestTime,
      },
    ]);

    await db.execute(sql`ANALYZE`);
  }, 60_000);

  afterAll(async () => {
    await planDb?.$client.end({ timeout: 1 });
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  it("avoids correlated display-status subplans, double recovery scans, and label facet sorts on broad-term search while preserving exact parity", async () => {
    const query = companySearchQuerySchema.parse({ q: "agent", scope: "all", limit: 20 });
    const { result, queries } = await captureTransactionQueries(db, (txDb) =>
      companySearchService(txDb).search(companyId, query),
    );

    expect(result.countsByType.comment).toBe(totalIssues);
    expect(result.countsByType.document).toBe(600);
    expect(result.countsByType.artifact).toBe(1050);
    expect(result.countsByType.agent).toBe(1);
    expect(result.countsByType.project).toBe(1);

    const referenceDisplayStatuses = await db
      .select({ id: issues.id, displayStatus: issueDisplayStatusSql() })
      .from(issues)
      .where(eq(issues.companyId, companyId));
    const expectedDisplayById = new Map(referenceDisplayStatuses.map((row) => [row.id, row.displayStatus]));

    expect(expectedDisplayById.get(activeRunInteractionIssueId)).toBe("in_progress");
    expect(expectedDisplayById.get(activeRecoveryInteractionIssueId)).toBe("blocked");
    expect(expectedDisplayById.get(pureInteractionIssueId)).toBe("in_review");

    for (const item of result.results) {
      if (item.issue) {
        expect(item.issue.displayStatus).toBe(expectedDisplayById.get(item.issue.id));
      }
    }

    const expectedDisplayCounts: Record<string, number> = {};
    for (const row of referenceDisplayStatuses) {
      if (
        row.id === standaloneAttachmentIssueId ||
        row.id === dedupedByWpTitleIssueId ||
        row.id === dedupedByIssueTitleIssueId ||
        row.id === nonDedupedWpIssueId
      ) {
        continue;
      }
      expectedDisplayCounts[row.displayStatus] = (expectedDisplayCounts[row.displayStatus] ?? 0) + 1;
    }
    expect(result.filterOptionCounts.displayStatus).toEqual(expectedDisplayCounts);
    expect(result.filterOptionCounts.labelId).toEqual({
      [labelIds[0]!]: 600,
      [labelIds[1]!]: 600,
      [labelIds[2]!]: 600,
    });

    const mainSearchQuery = queries.find((q) => q.query.includes("display_recovery_signals"));
    expect(mainSearchQuery).toBeDefined();
    expect(mainSearchQuery!.query).not.toContain("display_active_recoveries");
    expect(mainSearchQuery!.query).not.toContain("display_replay_holds");
    expect(mainSearchQuery!.query).toContain("matched_base AS NOT MATERIALIZED");
    expect(mainSearchQuery!.query).not.toMatch(/count\(DISTINCT\s+m\.id\)/i);

    const mainPlan = await explainGenericPlanTree(planDb, mainSearchQuery!);
    expect(
      findCorrelatedSubplans(
        mainPlan,
        new Set(["heartbeat_runs", "issue_recovery_actions", "issue_thread_interactions"]),
      ),
    ).toEqual([]);
    const recoveryScans = flattenRawPlan(mainPlan).filter(
      (node) => node["Relation Name"] === "issue_recovery_actions",
    );
    expect(recoveryScans.length).toBe(1);
  }, 60_000);

  it("replaces correlated NOT EXISTS in countArtifacts with a set-based anti-join while preserving exact attachment dedupe parity", async () => {
    const svc = companySearchService(db);
    const liveResp = await svc.search(
      companyId,
      companySearchQuerySchema.parse({ q: "zephyrprobe", scope: "artifacts", limit: 20 }),
    );
    expect(liveResp.countsByType.artifact).toBe(4);

    const zeroCapture = await captureClientQueries(db, () =>
      svc.search(
        companyId,
        companySearchQuerySchema.parse({ q: "zephyrprobe", scope: "artifacts", status: ["cancelled"], limit: 20 }),
      ),
    );
    expect(zeroCapture.result.countsByType.artifact).toBe(0);
    expect(zeroCapture.result.zeroResults?.unfilteredTotal).toBe(4);

    const countAttachmentQuery = zeroCapture.queries.find(
      (q) => /select\s+count\(\*\)::int/i.test(q.query) && /from\s+"issue_attachments"/i.test(q.query),
    );
    expect(countAttachmentQuery).toBeDefined();
    expect(countAttachmentQuery!.query).not.toMatch(/\bNOT\s+EXISTS\b/i);

    const attachmentPlan = await explainGenericPlanTree(planDb, countAttachmentQuery!);
    expect(findCorrelatedSubplans(attachmentPlan, new Set(["issue_work_products"]))).toEqual([]);
  }, 60_000);

  it("does not double-count label facets when a filtered search triggers both literal and fuzzy matches on the same task", async () => {
    const labelX = randomUUID();
    const labelY = randomUUID();
    await db.insert(labels).values([
      { id: labelX, companyId, name: "overlap-x", color: "#111111" },
      { id: labelY, companyId, name: "overlap-y", color: "#222222" },
    ]);
    const overlapIssueId = randomUUID();
    await db.insert(issues).values({
      id: overlapIssueId,
      companyId,
      identifier: "BRDS-9099",
      title: "quasarflx overlap task",
      description: "Exact quasarflux token in description",
      status: "todo",
      priority: "medium",
    });
    await db.insert(issueLabels).values({
      companyId,
      issueId: overlapIssueId,
      labelId: labelX,
    });

    const svc = companySearchService(db);
    const resp = await svc.search(
      companyId,
      companySearchQuerySchema.parse({ q: "quasarflux", scope: "all", labelId: labelY, limit: 20 }),
    );
    expect(resp.filterOptionCounts.labelId[labelX]).toBe(1);
    expect(resp.filterOptionCounts.labelId[labelY]).toBeUndefined();
  }, 60_000);

  it("uses title-first probe and split issue/document arms with exact count and ACL parity on moderate broad-term search", async () => {
    const isolatedCompanyId = randomUUID();
    const isolatedAgentId = randomUUID();
    await db.insert(companies).values({ id: isolatedCompanyId, name: "Parity Co", issuePrefix: "PRTY" });
    await db.insert(agents).values({
      id: isolatedAgentId,
      companyId: isolatedCompanyId,
      name: "Parity Worker",
      role: "engineer",
      status: "idle",
      adapterType: "process",
    });

    const baseMs = Date.UTC(2026, 2, 1, 0, 0, 0);
    const isoIssueIds: string[] = [];
    const isoIssues: Array<typeof issues.$inferInsert> = [];
    for (let i = 0; i < 20; i++) {
      const id = randomUUID();
      isoIssueIds.push(id);
      const updatedAt = new Date(baseMs + i * 60_000);
      isoIssues.push({
        id,
        companyId: isolatedCompanyId,
        identifier: `PRTY-${i + 1}`,
        title: i < 8 ? `Orbit task ${i}` : `Plain task ${i}`,
        description: i >= 8 && i < 12 ? `Detailed orbit description ${i}` : `Plain description ${i}`,
        status: "todo",
        priority: "medium",
        assigneeAgentId: isolatedAgentId,
        createdAt: updatedAt,
        updatedAt,
      });
    }
    await db.insert(issues).values(isoIssues);

    const isoComments: Array<typeof issueComments.$inferInsert> = [];
    for (let i = 0; i < 20; i++) {
      for (let c = 0; c < 2; c++) {
        const matches = i < 8 && c === 0;
        isoComments.push({
          companyId: isolatedCompanyId,
          issueId: isoIssueIds[i]!,
          authorAgentId: isolatedAgentId,
          body: matches ? `Orbit comment on task ${i}` : `Plain comment ${c} on task ${i}`,
          createdAt: new Date(baseMs + i * 60_000 + c * 1000),
          updatedAt: new Date(baseMs + i * 60_000 + c * 1000),
        });
      }
    }
    await db.insert(issueComments).values(isoComments);

    const isoDocs: Array<typeof documents.$inferInsert> = [];
    const isoIssueDocs: Array<typeof issueDocuments.$inferInsert> = [];
    for (let i = 0; i < 10; i++) {
      const docId = randomUUID();
      isoDocs.push({
        id: docId,
        companyId: isolatedCompanyId,
        title: i < 3 ? `Orbit doc ${i}` : `Plain doc ${i}`,
        latestBody: i >= 3 && i < 6 ? `Orbit body ${i}` : `Plain body ${i}`,
        createdByAgentId: isolatedAgentId,
        updatedAt: new Date(baseMs + i * 60_000),
      });
      isoIssueDocs.push({
        companyId: isolatedCompanyId,
        issueId: isoIssueIds[i]!,
        documentId: docId,
        key: `doc-${i}`,
      });
    }
    await db.insert(documents).values(isoDocs);
    await db.insert(issueDocuments).values(isoIssueDocs);

    const query = companySearchQuerySchema.parse({ q: "orbit", scope: "all", limit: 20 });
    const captured = await captureTransactionQueries(db, (txDb) =>
      companySearchService(txDb).search(isolatedCompanyId, query),
    );
    expect(captured.result.countsByType.issue).toBe(12);
    expect(captured.result.countsByType.comment).toBe(8);
    expect(captured.result.countsByType.document).toBe(6);
    expect(captured.queries.some((q) => /SET\s+LOCAL\s+random_page_cost/i.test(q.query))).toBe(true);
    const docProbe = captured.queries.find((q) => q.query.includes("FROM issue_documents d") && /LIMIT\s+128\b/i.test(q.query));
    expect(docProbe?.query).toContain("UNION ALL");
    const mainQuery = captured.queries.find((q) => q.query.includes("comment_masks AS MATERIALIZED"));
    expect(mainQuery?.query).not.toContain("FROM issues\n      CROSS JOIN LATERAL");

    const restrictedId = isoIssueIds[0]!;
    const aclResp = await companySearchService(db).search(isolatedCompanyId, query, {
      issueReadCondition: sql<boolean>`${issues.id} <> ${restrictedId}`,
    });
    expect(aclResp.countsByType.issue).toBe(11);
    expect(aclResp.countsByType.comment).toBe(7);
    expect(aclResp.countsByType.document).toBe(5);
    expect(aclResp.results.some((item) => item.id === restrictedId)).toBe(false);
  }, 60_000);
});
