import { randomUUID } from "node:crypto";
import express from "express";
import { eq, sql } from "drizzle-orm";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  assets,
  companies,
  createDb,
  documentMemberships,
  documentRevisions,
  documents,
  heartbeatRuns,
  issueAttachments,
  issueDocuments,
  issues,
  issueWorkProducts,
  projects,
} from "@paperclipai/db";
import { ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import {
  captureClientQueries,
  captureTransactionQueries,
  explainGenericPlanTree,
  flattenRawPlan,
} from "./helpers/query-plan.js";
import { errorHandler } from "../middleware/index.js";
import { companyRoutes } from "../routes/companies.js";
import { issueReadSqlCondition } from "../services/authorization.js";
import { companyArtifactsService } from "../services/company-artifacts.js";
import { forgetRunCopies } from "../services/tool-access/connections/run-copies.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("companyArtifactsService grouped read concurrency, preview cache, and timing", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-company-artifacts-grouped-perf-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(documentMemberships);
    await db.delete(issueWorkProducts);
    await db.delete(issueAttachments);
    await db.delete(assets);
    await db.delete(issueDocuments);
    await db.update(documents).set({ latestRevisionId: null });
    await db.delete(documentRevisions);
    await db.delete(documents);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(projects);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("parallelizes non-search grouped reads, uses bounded Hash Anti Join for grouped attachment dedupe, invalidates cached previews on run erasure, preserves parent_task search windows, and emits Server-Timing", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "GroupedPerfCo",
      issuePrefix: "GPF",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({ id: agentId, companyId, name: "Builder", role: "engineer" });

    // 40 root tasks + 40 child tasks (each child attached to its matching root).
    const rootCount = 40;
    const baseMs = Date.parse("2026-06-01T00:00:00.000Z");
    const rootIds = Array.from({ length: rootCount }, () => randomUUID());
    const childIds = Array.from({ length: rootCount }, () => randomUUID());

    await db.insert(issues).values([
      ...rootIds.map((id, idx) => ({
        id,
        companyId,
        identifier: `GPF-R-${idx + 1}`,
        title: `Root task ${idx + 1}`,
        status: "done" as const,
        priority: "medium" as const,
        updatedAt: new Date(baseMs + idx * 1_000),
      })),
      ...childIds.map((id, idx) => ({
        id,
        companyId,
        parentId: rootIds[idx]!,
        identifier: `GPF-C-${idx + 1}`,
        title: `Child task ${idx + 1}`,
        status: "done" as const,
        priority: "medium" as const,
        updatedAt: new Date(baseMs + idx * 1_000 + 500),
      })),
    ]);

    // 40 roots * 6 child attachment-backed work products = 240 (> 180 adaptive first-page window),
    // plus 2 older archive work products on the newest root (root 40) sitting beyond rank 240.
    const assetRows: Array<typeof assets.$inferInsert> = [];
    const attachmentRows: Array<typeof issueAttachments.$inferInsert> = [];
    const wpRows: Array<typeof issueWorkProducts.$inferInsert> = [];
    let seq = 0;
    for (let round = 0; round < 6; round += 1) {
      for (let idx = 0; idx < rootCount; idx += 1) {
        seq += 1;
        const assetId = randomUUID();
        const attId = randomUUID();
        const updatedAt = new Date(baseMs + 50_000 + (round * 100 + idx) * 1_000);
        assetRows.push({
          id: assetId,
          companyId,
          provider: "local_disk",
          objectKey: `gpf-${seq}.png`,
          contentType: "image/png",
          byteSize: 1024,
          sha256: `gpf-sha-${seq}`,
          originalFilename: `gpf-${seq}.png`,
          createdByAgentId: agentId,
          createdAt: updatedAt,
          updatedAt,
        });
        attachmentRows.push({
          id: attId,
          companyId,
          issueId: childIds[idx]!,
          assetId,
          createdAt: updatedAt,
          updatedAt,
        });
        wpRows.push({
          id: randomUUID(),
          companyId,
          issueId: childIds[idx]!,
          type: "artifact",
          provider: "paperclip",
          title: `Work product ${seq}`,
          summary: `Summary ${seq}`,
          status: "ready",
          metadata: { attachmentId: attId, contentType: "image/png" },
          createdAt: updatedAt,
          updatedAt,
        });
      }
    }
    for (let archiveIdx = 0; archiveIdx < 2; archiveIdx += 1) {
      const archiveAt = new Date(baseMs + archiveIdx * 100);
      wpRows.push({
        id: randomUUID(),
        companyId,
        issueId: rootIds[rootCount - 1]!,
        type: "artifact",
        provider: "paperclip",
        title: `Root archive ${archiveIdx + 1}`,
        summary: `Old root artifact ${archiveIdx + 1}`,
        status: "ready",
        createdAt: archiveAt,
        updatedAt: archiveAt,
      });
    }
    await db.insert(assets).values(assetRows);
    await db.insert(issueAttachments).values(attachmentRows);
    await db.insert(issueWorkProducts).values(wpRows);

    // Seed 1 newest TOAST-sized report document on root 40 to test document preview LRU cache + invalidation.
    const reportDocId = randomUUID();
    const reportAt = new Date(baseMs + 900_000);
    await db.insert(documents).values({
      id: reportDocId,
      companyId,
      title: "Architecture Report",
      format: "markdown",
      latestBody: `# Architecture Report\n\nInitial cached summary. ${"payload ".repeat(2_000)}`,
      latestRevisionNumber: 1,
      createdByAgentId: agentId,
      updatedByAgentId: agentId,
      createdAt: reportAt,
      updatedAt: reportAt,
    });
    await db.insert(issueDocuments).values({
      companyId,
      issueId: rootIds[rootCount - 1]!,
      documentId: reportDocId,
      key: "architecture-report",
      createdAt: reportAt,
      updatedAt: reportAt,
    });

    await db.execute(sql.raw("VACUUM ANALYZE issues, documents, issue_documents, assets, issue_attachments, issue_work_products"));

    const readCondition = await issueReadSqlCondition(db, {
      type: "board",
      userId: "user-1",
      source: "cloud_tenant",
    });
    const svc = companyArtifactsService(db);

    // 1. Cold parent_task read: uses adaptive first-page window (180) + descendant tree top-up (not 1,000-row scan),
    //    rolls child + archive artifacts into newest root (6 child WPs + 2 root archive WPs + 1 doc = 9),
    //    bundles work_products + attachments into one single-statement MVCC snapshot, and opens ZERO REPEATABLE READ
    //    transactions when only work products saturate.
    const coldParentCapture = await captureClientQueries(db, () =>
      captureTransactionQueries(db, (txDb) =>
        companyArtifactsService(txDb).list(companyId, { groupBy: "parent_task", limit: 30 }, { readCondition }),
      ),
    );
    expect(coldParentCapture.result.queries).toHaveLength(0);
    expect(coldParentCapture.result.result.groups).toHaveLength(30);
    expect(coldParentCapture.result.result.groups?.[0]?.issue.identifier).toBe(`GPF-R-${rootCount}`);
    expect(coldParentCapture.result.result.groups?.[0]?.count).toBe(9);
    expect(coldParentCapture.result.result.groups?.[0]?.previewArtifacts[0]?.previewText).toContain("Initial cached summary.");

    const nonDocSnapshots = coldParentCapture.queries.filter((q) =>
      /_artifact_non_doc_snapshot/i.test(q.query),
    );
    expect(nonDocSnapshots).toHaveLength(2);
    expect(nonDocSnapshots[0]!.query).toMatch(/\blimit\s+180\b/i);
    expect(nonDocSnapshots[1]!.query).toMatch(/"issue_work_products"\."issue_id"\s+in\s*\(/i);
    expect(nonDocSnapshots[1]!.query).toMatch(/"issue_attachments"\."issue_id"\s+in\s*\(/i);

    // Small ungrouped (`groupBy=none`) and `listPicker` reads retain correlated indexed `NOT EXISTS` (no `OFFSET 0`).
    const smallFlatCapture = await captureClientQueries(db, () =>
      companyArtifactsService(db).list(companyId, { groupBy: "none", limit: 10 }, { readCondition }),
    );
    const smallFlatNonDoc = smallFlatCapture.queries.find((q) => /_artifact_non_doc_snapshot/i.test(q.query));
    expect(smallFlatNonDoc).toBeDefined();
    expect(smallFlatNonDoc!.query).not.toMatch(/\boffset\s+0\b/i);

    // 1b. Wire-level concurrency & statement-count proof via `meterDatabaseStatements`:
    //     Install meter BEFORE the first statement on a dedicated multi-connection pool so `waits`
    //     directly measures overlapped in-flight SQL waves (a return to serial reads increases `waits`).
    const emptyProjectId = randomUUID();
    await db.insert(projects).values({ id: emptyProjectId, companyId, name: "NonSaturatedProject" });
    const meteredDb = createDb(tempDb!.connectionString, { maxConnections: 5 });
    const meter = meterDatabaseStatements(meteredDb, tempDb!.connectionString);
    try {
      const meteredSvc = companyArtifactsService(meteredDb);

      // Cold saturated `parent_task`: Wave 1 dispatches 3 statements concurrently (`companies`, `issue_documents`,
      // and `_artifact_non_doc_snapshot`) in 1 wait, followed by ancestors (1), descendants (1), top-up (1), and
      // cold preview hydration (1) => 7 statements in 5 waits (2 overlapped Wave 1 statements), 0 transactions.
      const beforeColdParent = meter.read();
      const meteredParentRes = await meteredSvc.list(companyId, { groupBy: "parent_task", limit: 30 }, { readCondition });
      const afterColdParent = meter.read();
      expect(meteredParentRes.groups).toHaveLength(30);
      expect(afterColdParent.transactions - beforeColdParent.transactions).toBe(0);
      expect(afterColdParent.statements - beforeColdParent.statements).toBe(7);
      expect(afterColdParent.waits - beforeColdParent.waits).toBe(5);

      // Warm saturated `task`: Wave 1 dispatches 3 concurrent statements in 1 wait + 1 `top_up_issues` statement in
      // 1 wait + 0 preview statements (warm cache) => 4 statements in 2 waits, 0 transactions.
      const beforeWarmTask = meter.read();
      const meteredTaskRes = await meteredSvc.list(companyId, { groupBy: "task", limit: 30 }, { readCondition });
      const afterWarmTask = meter.read();
      expect(meteredTaskRes.groups).toHaveLength(30);
      expect(afterWarmTask.transactions - beforeWarmTask.transactions).toBe(0);
      expect(afterWarmTask.statements - beforeWarmTask.statements).toBe(4);
      expect(afterWarmTask.waits - beforeWarmTask.waits).toBe(2);

      // Non-saturated `task` Wave 1: all 3 statements (`companies`, `issue_documents`, `_artifact_non_doc_snapshot`)
      // overlap in flight together => 3 statements in 1 single wait, 0 transactions.
      const beforeSingleWave = meter.read();
      await meteredSvc.list(companyId, { groupBy: "task", projectId: emptyProjectId, limit: 30 }, { readCondition });
      const afterSingleWave = meter.read();
      expect(afterSingleWave.transactions - beforeSingleWave.transactions).toBe(0);
      expect(afterSingleWave.statements - beforeSingleWave.statements).toBe(3);
      expect(afterSingleWave.waits - beforeSingleWave.waits).toBe(1);
    } finally {
      meter.uninstall();
      await meteredDb.$client.end({ timeout: 1 });
    }

    // 2. Prepared generic-plan check (`PREPARE` + `EXPLAIN (ANALYZE, BUFFERS) EXECUTE`):
    //    Grouped `_artifact_non_doc_snapshot` uses Hash Anti Join against the attachment-bounded
    //    `dedupe_wp` subquery instead of 240 per-attachment correlated Nested Loop probes.
    const nonDocWave1Query = nonDocSnapshots[0];
    expect(nonDocWave1Query).toBeDefined();
    const attGenericTree = await explainGenericPlanTree(db, nonDocWave1Query!);
    const attRawNodes = flattenRawPlan(attGenericTree);
    const antiJoinNode = attRawNodes.find(
      (n) => n["Node Type"] === "Hash Join" && String(n["Join Type"] ?? "").includes("Anti"),
    );
    expect(antiJoinNode).toBeDefined();
    expect(Number(antiJoinNode?.["Actual Loops"] ?? 0)).toBe(1);
    const wpScanNodes = attRawNodes.filter((n) => n["Relation Name"] === "issue_work_products");
    expect(wpScanNodes.length).toBeGreaterThanOrEqual(2);
    for (const wpNode of wpScanNodes) {
      expect(Number(wpNode["Actual Loops"] ?? 0)).toBeLessThan(240);
    }

    // 3. Revision- and updatedAt-keyed document preview LRU cache + `forgetRunCopies` deletion invalidation:
    //    First call hydrates from `documents`; second call across `groupBy=task` executes 0 `documents` preview queries;
    //    bumping `latestRevisionNumber` invalidates; and `forgetRunCopies` clearing a starred continuation summary's
    //    `latestBody` immediately hides deleted text on both same-process and separate-instance caches.
    const coldSvcCapture = await captureClientQueries(db, () =>
      svc.list(companyId, { groupBy: "parent_task", limit: 30 }, { readCondition }),
    );
    expect(
      coldSvcCapture.queries.filter((q) => /select\s+"id",\s*left\("latest_body"/i.test(q.query)),
    ).toHaveLength(1);

    const warmTaskCapture = await captureClientQueries(db, () =>
      svc.list(companyId, { groupBy: "task", limit: 30 }, { readCondition }),
    );
    expect(
      warmTaskCapture.queries.filter((q) => /select\s+"id",\s*left\("latest_body"/i.test(q.query)),
    ).toHaveLength(0);
    expect(warmTaskCapture.result.groups?.[0]?.previewArtifacts[0]?.previewText).toContain("Initial cached summary.");

    await db
      .update(documents)
      .set({
        latestBody: "# Architecture Report\n\nUpdated revision two summary.",
        latestRevisionNumber: 2,
        updatedAt: new Date(baseMs + 950_000),
      })
      .where(eq(documents.id, reportDocId));

    const updatedCapture = await captureClientQueries(db, () =>
      svc.list(companyId, { groupBy: "task", limit: 30 }, { readCondition }),
    );
    expect(
      updatedCapture.queries.filter((q) => /select\s+"id",\s*left\("latest_body"/i.test(q.query)),
    ).toHaveLength(1);
    expect(updatedCapture.result.groups?.[0]?.previewArtifacts[0]?.previewText).toContain("Updated revision two summary.");

    // Seed a starred continuation summary document created by a run, warm two service instances, then run `forgetRunCopies`.
    const summaryRunId = randomUUID();
    const summaryDocId = randomUUID();
    const summaryRevId = randomUUID();
    const summaryAt = new Date(baseMs + 960_000);
    await db.insert(heartbeatRuns).values({
      id: summaryRunId,
      companyId,
      agentId,
      issueId: rootIds[rootCount - 1]!,
      invocationSource: "on_demand",
      status: "succeeded",
      createdAt: summaryAt,
      updatedAt: summaryAt,
    });
    await db.insert(documents).values({
      id: summaryDocId,
      companyId,
      title: "Continuation Summary",
      format: "markdown",
      latestBody: "Sensitive continuation body before retention erasure.",
      latestRevisionNumber: 1,
      createdByAgentId: agentId,
      updatedByAgentId: agentId,
      createdAt: summaryAt,
      updatedAt: summaryAt,
    });
    await db.insert(documentRevisions).values({
      id: summaryRevId,
      companyId,
      documentId: summaryDocId,
      revisionNumber: 1,
      body: "Sensitive continuation body before retention erasure.",
      createdByAgentId: agentId,
      createdByRunId: summaryRunId,
      createdAt: summaryAt,
    });
    await db.update(documents).set({ latestRevisionId: summaryRevId }).where(eq(documents.id, summaryDocId));
    await db.insert(issueDocuments).values({
      companyId,
      issueId: rootIds[rootCount - 1]!,
      documentId: summaryDocId,
      key: ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY,
      createdAt: summaryAt,
      updatedAt: summaryAt,
    });
    await db.insert(documentMemberships).values({
      companyId,
      documentId: summaryDocId,
      userId: "user-1",
      starredAt: summaryAt,
      createdAt: summaryAt,
      updatedAt: summaryAt,
    });

    const replicaSvc = companyArtifactsService(db);
    const warmStarred1 = await svc.list(companyId, { starred: true, groupBy: "none", limit: 10 }, { userId: "user-1", readCondition });
    const warmStarred2 = await replicaSvc.list(companyId, { starred: true, groupBy: "none", limit: 10 }, { userId: "user-1", readCondition });
    expect(warmStarred1.artifacts[0]?.previewText).toContain("Sensitive continuation body");
    expect(warmStarred2.artifacts[0]?.previewText).toContain("Sensitive continuation body");

    const deletionRunState = { id: summaryRunId, changed: false };
    await forgetRunCopies(db, companyId, deletionRunState, {
      issueId: rootIds[rootCount - 1]!,
      createdAt: summaryAt,
    });
    expect(deletionRunState.changed).toBe(true);

    const postEraseRes = await svc.list(companyId, { starred: true, groupBy: "none", limit: 10 }, { userId: "user-1", readCondition });
    expect(postEraseRes.artifacts[0]?.previewText).toBeNull();
    const postEraseReplica = await replicaSvc.list(companyId, { starred: true, groupBy: "none", limit: 10 }, { userId: "user-1", readCondition });
    expect(postEraseReplica.artifacts[0]?.previewText).toBeNull();

    // 4. `groupBy=parent_task` search (`q=...`) keeps the full grouped fetch window so >180 recent matches
    //    under one parent task never hide older matching parent groups.
    const burstSearchRows = Array.from({ length: 182 }, (_, idx) => {
      const ts = new Date(baseMs + 970_000 + idx * 10);
      return {
        id: randomUUID(),
        companyId,
        issueId: childIds[rootCount - 1]!,
        type: "artifact" as const,
        provider: "paperclip",
        title: `ParentSearchBurst ${idx}`,
        summary: "Recent burst under newest parent",
        status: "ready" as const,
        createdAt: ts,
        updatedAt: ts,
      };
    });
    burstSearchRows.push({
      id: randomUUID(),
      companyId,
      issueId: rootIds[0]!,
      type: "artifact" as const,
      provider: "paperclip",
      title: "ParentSearchBurst older-parent",
      summary: "Older match under first parent",
      status: "ready" as const,
      createdAt: new Date(baseMs + 50),
      updatedAt: new Date(baseMs + 50),
    });
    await db.insert(issueWorkProducts).values(burstSearchRows);

    const parentSearchRes = await svc.list(
      companyId,
      { groupBy: "parent_task", q: "ParentSearchBurst", limit: 30 },
      { readCondition },
    );
    expect(parentSearchRes.groups?.map((g) => g.issue.id)).toEqual([rootIds[rootCount - 1]!, rootIds[0]!]);

    // 5. Route-level Server-Timing header emits phases without leaking companyId or search literals.
    const app = express();
    app.use((req, _res, next) => {
      (req as any).actor = {
        type: "board",
        userId: "user-1",
        source: "local_implicit",
        isInstanceAdmin: true,
      };
      next();
    });
    app.use("/api/companies", companyRoutes(db));
    app.use(errorHandler);

    const res = await request(app).get(`/api/companies/${companyId}/artifacts?groupBy=task&limit=5`);
    expect(res.status).toBe(200);
    const serverTiming = String(res.headers["server-timing"] ?? "");
    expect(serverTiming).toContain("paperclip_artifacts;dur=");
    expect(serverTiming).toContain("artifacts_auth;dur=");
    expect(serverTiming).toContain("artifacts_sources;dur=");
    expect(serverTiming).toContain("artifacts_previews;dur=");
    expect(serverTiming).not.toContain(companyId);
  });
});
