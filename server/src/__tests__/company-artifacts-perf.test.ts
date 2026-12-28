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
import { companySearchQuerySchema, ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import { captureClientQueries, captureTransactionQueries, explainGenericPlan, explainGenericPlanTree, flattenPlan, flattenRawPlan } from "./helpers/query-plan.js";
import { errorHandler } from "../middleware/index.js";
import { companyRoutes } from "../routes/companies.js";
import { issueReadSqlCondition } from "../services/authorization.js";
import { companyArtifactsService } from "../services/company-artifacts.js";
import { companySearchService } from "../services/company-search.js";
import { forgetRunCopies } from "../services/tool-access/connections/run-copies.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("companyArtifactsService flat-view document body deferral", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-company-artifacts-perf-");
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

  it("defers documents.latest_body on flat views so non-winning documents never detoast and winning documents hydrate only top-N", async () => {
    const companyId = "91111111-1111-4111-8111-111111111111";
    const agentId = "92222222-2222-4222-8222-222222222222";
    const issueId = "93333333-3333-4333-8333-333333333333";

    await db.insert(companies).values({
      id: companyId,
      name: "PerfCo",
      issuePrefix: "PRF",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Builder",
      role: "engineer",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      identifier: "PRF-1",
      title: "Generate artifacts",
      status: "done",
      priority: "medium",
    });

    // Two older documents with large TOASTable bodies.
    const docIds = [
      "94444444-4444-4444-8444-444444444401",
      "94444444-4444-4444-8444-444444444402",
    ] as const;
    for (let i = 0; i < docIds.length; i += 1) {
      const updatedAt = new Date(`2026-06-0${i + 1}T00:00:00.000Z`);
      await db.insert(documents).values({
        id: docIds[i],
        companyId,
        title: `Doc ${i + 1}`,
        format: "markdown",
        latestBody: `# Doc ${i + 1}\n\nSummary for doc ${i + 1}. ${"payload ".repeat(5_000)}`,
        createdByAgentId: agentId,
        updatedByAgentId: agentId,
        createdAt: updatedAt,
        updatedAt,
      });
      await db.insert(issueDocuments).values({
        companyId,
        issueId,
        documentId: docIds[i],
        key: `report-${i + 1}`,
        createdAt: updatedAt,
        updatedAt,
      });
    }

    // Two newer image attachments that outrank both documents in kind=all limit=2.
    for (let i = 0; i < 2; i += 1) {
      const assetId = `95555555-5555-4555-8555-55555555550${i + 1}`;
      const attachmentId = `96666666-6666-4666-8666-66666666660${i + 1}`;
      const updatedAt = new Date(`2026-06-1${i + 1}T00:00:00.000Z`);
      await db.insert(assets).values({
        id: assetId,
        companyId,
        provider: "local_disk",
        objectKey: `img-${i + 1}.png`,
        contentType: "image/png",
        byteSize: 1024,
        sha256: `sha-${i + 1}`,
        originalFilename: `img-${i + 1}.png`,
        createdByAgentId: agentId,
        createdAt: updatedAt,
        updatedAt,
      });
      await db.insert(issueAttachments).values({
        id: attachmentId,
        companyId,
        issueId,
        assetId,
        createdAt: updatedAt,
        updatedAt,
      });
    }

    const svc = companyArtifactsService(db);
    const statements = meterDatabaseStatements(db, tempDb!.connectionString);
    try {
      // Case 1: kind=all, limit=2 — the 2 newer images win, so 0 documents make the page.
      // Initial issue_documents scan must NOT select latest_body, and 0 hydration queries should run.
      statements.startLog();
      const imagesWin = await svc.list(companyId, { groupBy: "none", kind: "all", limit: 2 });
      const imagesWinLog = statements.stopLog();

      expect(imagesWin.artifacts).toHaveLength(2);
      expect(imagesWin.artifacts.every((artifact) => artifact.source === "attachment")).toBe(true);
      const scanQueries1 = imagesWinLog.filter((entry) => /from\s+"issue_documents"/i.test(entry.sql));
      expect(scanQueries1).toHaveLength(1);
      expect(scanQueries1[0]!.sql).not.toMatch(/latest_body/i);
      const hydrationQueries1 = imagesWinLog.filter((entry) => /from\s+"documents"/i.test(entry.sql));
      expect(hydrationQueries1).toHaveLength(0);

      // Case 2: kind=document, limit=1 — only the newest document wins.
      // Initial scan still avoids latest_body; hydration query fetches only the 1 winning doc with left().
      statements.startLog();
      const docsWin = await svc.list(companyId, { groupBy: "none", kind: "document", limit: 1 });
      const docsWinLog = statements.stopLog();

      expect(docsWin.artifacts).toHaveLength(1);
      expect(docsWin.artifacts[0]?.title).toBe("Doc 2");
      expect(docsWin.artifacts[0]?.previewText).toContain("Doc 2 Summary for doc 2.");
      const scanQueries2 = docsWinLog.filter((entry) => /from\s+"issue_documents"/i.test(entry.sql));
      expect(scanQueries2).toHaveLength(1);
      expect(scanQueries2[0]!.sql).not.toMatch(/latest_body/i);
      const hydrationQueries2 = docsWinLog.filter((entry) => /from\s+"documents"/i.test(entry.sql));
      expect(hydrationQueries2).toHaveLength(1);
      expect(hydrationQueries2[0]!.sql).toMatch(/\bleft\s*\(/i);

      // Verify DB row still intact.
      const [row] = await db.select({ id: documents.id }).from(documents).where(eq(documents.id, docIds[1]));
      expect(row?.id).toBe(docIds[1]);
    } finally {
      statements.uninstall();
    }
  });

  it("uses GIN trigram indexes, literal LIMITs, and single-pass counts for artifact search while preserving exact parity and wildcard escaping", async () => {
    await db.execute(sql.raw("CREATE EXTENSION IF NOT EXISTS pg_trgm"));

    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    const agentId = randomUUID();
    const otherAgentId = randomUUID();

    await db.insert(companies).values([
      {
        id: companyId,
        name: "SearchPerfCo",
        issuePrefix: "SPF",
        requireBoardApprovalForNewAgents: false,
      },
      {
        id: otherCompanyId,
        name: "OtherTenantCo",
        issuePrefix: "OTH",
        requireBoardApprovalForNewAgents: false,
      },
    ]);
    await db.insert(agents).values([
      { id: agentId, companyId, name: "Indexer", role: "engineer" },
      { id: otherAgentId, companyId: otherCompanyId, name: "OtherIndexer", role: "engineer" },
    ]);

    // Seed 3,000 filler issues + incompressible TOASTed documents (>2KB each) so Postgres's
    // default cost model (random_page_cost=4.0) prefers GIN trigram Bitmap Index Scans
    // over company_id B-tree scans when asserting index eligibility (enable_seqscan=off).
    const fillerCount = 3000;
    const fillerIssues = Array.from({ length: fillerCount }, (_, idx) => ({
      id: randomUUID(),
      companyId,
      identifier: `SPF-${idx + 100}`,
      title: `Routine maintenance task number ${idx}`,
      status: "done" as const,
      priority: "low" as const,
      updatedAt: new Date(Date.UTC(2026, 0, 1, 0, idx)),
    }));
    await db.insert(issues).values(fillerIssues);

    // Deterministic high-entropy alphanumeric payload (>3KB) that resists LZ/pglz
    // compression so Postgres actually stores documents.latest_body out-of-line in TOAST.
    const alphabet = "bcdfghjklmnpqrstvwxyz0123456789";
    let seed = 0x12345678;
    const nextChunk = (len: number) => {
      let out = "";
      for (let i = 0; i < len; i += 1) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        out += alphabet[seed % alphabet.length];
      }
      return out;
    };
    const incompressibleBlock = Array.from({ length: 110 }, () => nextChunk(20)).join(" ");
    const fillerDocs = fillerIssues.map((issue, idx) => ({
      id: randomUUID(),
      companyId,
      title: `Routine doc ${idx}`,
      format: "markdown",
      latestBody: `Ordinary boilerplate ${idx}: ${incompressibleBlock}`,
      createdByAgentId: agentId,
      updatedByAgentId: agentId,
      createdAt: issue.updatedAt,
      updatedAt: issue.updatedAt,
    }));
    await db.insert(documents).values(fillerDocs);
    await db.insert(issueDocuments).values(
      fillerDocs.map((doc, idx) => ({
        companyId,
        issueId: fillerIssues[idx]!.id,
        documentId: doc.id,
        key: `filler-${idx}`,
        createdAt: doc.updatedAt,
        updatedAt: doc.updatedAt,
      })),
    );

    // Seed 400 filler work products and attachments so the planner drives their
    // issue-match UNION arms from issues GIN indexes instead of probing issues by PK.
    const fillerNonDocCount = 400;
    await db.insert(issueWorkProducts).values(
      fillerIssues.slice(0, fillerNonDocCount).map((issue, idx) => ({
        companyId,
        issueId: issue.id,
        type: "artifact",
        provider: "paperclip",
        externalId: `filler-wp-${idx}`,
        title: `Routine artifact ${idx}`,
        summary: `Ordinary output ${idx}`,
        status: "ready",
        updatedAt: issue.updatedAt,
      })),
    );
    const fillerAssets = fillerIssues.slice(0, fillerNonDocCount).map((issue, idx) => ({
      id: randomUUID(),
      companyId,
      provider: "local_disk",
      objectKey: `filler-asset-${idx}.png`,
      contentType: "image/png",
      byteSize: 256,
      sha256: `sha-filler-${idx}`,
      originalFilename: `routine-capture-${idx}.png`,
      createdByAgentId: agentId,
      createdAt: issue.updatedAt,
      updatedAt: issue.updatedAt,
    }));
    await db.insert(assets).values(fillerAssets);
    await db.insert(issueAttachments).values(
      fillerAssets.map((asset, idx) => ({
        companyId,
        issueId: fillerIssues[idx]!.id,
        assetId: asset.id,
        createdAt: asset.updatedAt,
        updatedAt: asset.updatedAt,
      })),
    );

    // Matching issues & artifacts in target company across all match arms:
    // 1. Document matched by title
    // 2. Document matched by latest_body
    // 3. Document matched by issue title (doc title/body do NOT contain needle)
    // 4. Document matched by issue identifier
    // 5. Work product matched by title
    // 6. Work product backed by an attachment (must dedupe the attachment!)
    // 7. Standalone attachment matched by original_filename
    // 8. Wildcard-character documents: literal "%", "_", and "\"
    const baseIssueId = randomUUID();
    const issueTitleMatchId = randomUUID();
    const issueIdentMatchId = randomUUID();
    const wildcardIssueId = randomUUID();
    const otherIssueId = randomUUID();

    await db.insert(issues).values([
      {
        id: baseIssueId,
        companyId,
        identifier: "SPF-1",
        title: "Neutral host task",
        status: "in_progress",
        priority: "medium",
      },
      {
        id: issueTitleMatchId,
        companyId,
        identifier: "SPF-2",
        title: "Investigate quantumflux latency spike",
        status: "todo",
        priority: "high",
      },
      {
        id: issueIdentMatchId,
        companyId,
        identifier: "QFLUX-99",
        title: "Unrelated issue heading",
        status: "todo",
        priority: "medium",
      },
      {
        id: wildcardIssueId,
        companyId,
        identifier: "SPF-3",
        title: "Wildcard escaping task",
        status: "todo",
        priority: "medium",
      },
      {
        id: otherIssueId,
        companyId: otherCompanyId,
        identifier: "OTH-1",
        title: "Cross-tenant quantumflux leak guard",
        status: "todo",
        priority: "medium",
      },
    ]);

    const docTitleMatchId = randomUUID();
    const docBodyMatchId = randomUUID();
    const docByIssueTitleId = randomUUID();
    const docByIssueIdentId = randomUUID();
    const docWildcardPctId = randomUUID();
    const docWildcardUnderId = randomUUID();
    const docWildcardSlashId = randomUUID();
    const docNonWildcardControlId = randomUUID();
    const otherCompanyDocId = randomUUID();

    await db.insert(documents).values([
      {
        id: docTitleMatchId,
        companyId,
        title: "Quantumflux architecture spec",
        format: "markdown",
        latestBody: "General body text.",
        createdByAgentId: agentId,
        updatedByAgentId: agentId,
        updatedAt: new Date("2026-07-01T00:05:00.000Z"),
      },
      {
        id: docBodyMatchId,
        companyId,
        title: "Quarterly digest",
        format: "markdown",
        latestBody: "Deep dive on quantumflux indexing behavior.",
        createdByAgentId: agentId,
        updatedByAgentId: agentId,
        updatedAt: new Date("2026-07-01T00:04:00.000Z"),
      },
      {
        id: docByIssueTitleId,
        companyId,
        title: "Plain notes",
        format: "markdown",
        latestBody: "No keyword in document itself.",
        createdByAgentId: agentId,
        updatedByAgentId: agentId,
        updatedAt: new Date("2026-07-01T00:03:00.000Z"),
      },
      {
        id: docByIssueIdentId,
        companyId,
        title: "Identifier match notes",
        format: "markdown",
        latestBody: "Matched via issue identifier.",
        createdByAgentId: agentId,
        updatedByAgentId: agentId,
        updatedAt: new Date("2026-07-01T00:02:00.000Z"),
      },
      {
        id: docWildcardPctId,
        companyId,
        title: "100% coverage report",
        format: "markdown",
        latestBody: "Literal percent sign",
        createdByAgentId: agentId,
        updatedByAgentId: agentId,
        updatedAt: new Date("2026-07-01T00:01:00.000Z"),
      },
      {
        id: docWildcardUnderId,
        companyId,
        title: "foo_bar_baz spec",
        format: "markdown",
        latestBody: "Literal underscore",
        createdByAgentId: agentId,
        updatedByAgentId: agentId,
        updatedAt: new Date("2026-07-01T00:00:50.000Z"),
      },
      {
        id: docWildcardSlashId,
        companyId,
        title: "path\\to\\file doc",
        format: "markdown",
        latestBody: "Literal backslash",
        createdByAgentId: agentId,
        updatedByAgentId: agentId,
        updatedAt: new Date("2026-07-01T00:00:40.000Z"),
      },
      {
        id: docNonWildcardControlId,
        companyId,
        title: "1000 coverage and fooXbarXbaz",
        format: "markdown",
        latestBody: "Should NOT match literal % or _",
        createdByAgentId: agentId,
        updatedByAgentId: agentId,
        updatedAt: new Date("2026-07-01T00:00:30.000Z"),
      },
      {
        id: otherCompanyDocId,
        companyId: otherCompanyId,
        title: "Quantumflux secret in another company",
        format: "markdown",
        latestBody: "quantumflux",
        createdByAgentId: otherAgentId,
        updatedByAgentId: otherAgentId,
        updatedAt: new Date("2026-07-01T00:06:00.000Z"),
      },
    ]);

    await db.insert(issueDocuments).values([
      { companyId, issueId: baseIssueId, documentId: docTitleMatchId, key: "spec-title" },
      { companyId, issueId: baseIssueId, documentId: docBodyMatchId, key: "spec-body" },
      { companyId, issueId: issueTitleMatchId, documentId: docByIssueTitleId, key: "spec-issue-title" },
      { companyId, issueId: issueIdentMatchId, documentId: docByIssueIdentId, key: "spec-issue-ident" },
      { companyId, issueId: wildcardIssueId, documentId: docWildcardPctId, key: "wc-pct" },
      { companyId, issueId: wildcardIssueId, documentId: docWildcardUnderId, key: "wc-under" },
      { companyId, issueId: wildcardIssueId, documentId: docWildcardSlashId, key: "wc-slash" },
      { companyId, issueId: wildcardIssueId, documentId: docNonWildcardControlId, key: "wc-ctrl" },
      { companyId: otherCompanyId, issueId: otherIssueId, documentId: otherCompanyDocId, key: "other-doc" },
    ]);

    const dedupedAssetId = randomUUID();
    const standaloneAssetId = randomUUID();
    const issueMatchedAssetId = randomUUID();
    const dedupedAttachmentId = randomUUID();
    const standaloneAttachmentId = randomUUID();
    const issueMatchedAttachmentId = randomUUID();
    const wpSummaryMatchId = randomUUID();
    const wpIssueTitleMatchId = randomUUID();
    await db.insert(assets).values([
      {
        id: dedupedAssetId,
        companyId,
        provider: "local_disk",
        objectKey: "quantumflux-deduped.png",
        contentType: "image/png",
        byteSize: 512,
        sha256: "sha-deduped",
        originalFilename: "quantumflux-deduped.png",
        createdByAgentId: agentId,
      },
      {
        id: standaloneAssetId,
        companyId,
        provider: "local_disk",
        objectKey: "quantumflux-raw.png",
        contentType: "image/png",
        byteSize: 512,
        sha256: "sha-raw",
        originalFilename: "quantumflux-raw.png",
        createdByAgentId: agentId,
      },
      {
        id: issueMatchedAssetId,
        companyId,
        provider: "local_disk",
        objectKey: "plain-capture.png",
        contentType: "image/png",
        byteSize: 512,
        sha256: "sha-plain-capture",
        originalFilename: "plain-capture.png",
        createdByAgentId: agentId,
      },
    ]);
    await db.insert(issueAttachments).values([
      {
        id: dedupedAttachmentId,
        companyId,
        issueId: baseIssueId,
        assetId: dedupedAssetId,
        updatedAt: new Date("2026-07-01T00:04:30.000Z"),
      },
      {
        id: standaloneAttachmentId,
        companyId,
        issueId: baseIssueId,
        assetId: standaloneAssetId,
        updatedAt: new Date("2026-07-01T00:03:30.000Z"),
      },
      {
        id: issueMatchedAttachmentId,
        companyId,
        issueId: issueTitleMatchId,
        assetId: issueMatchedAssetId,
        updatedAt: new Date("2026-07-01T00:03:20.000Z"),
      },
    ]);
    await db.insert(issueWorkProducts).values([
      {
        companyId,
        issueId: baseIssueId,
        type: "artifact",
        provider: "paperclip",
        externalId: `wp-${randomUUID()}`,
        title: "Quantumflux work product",
        summary: "Standalone work product summary",
        status: "ready",
        updatedAt: new Date("2026-07-01T00:05:30.000Z"),
      },
      {
        companyId,
        issueId: baseIssueId,
        type: "artifact",
        provider: "paperclip",
        externalId: `wp-${randomUUID()}`,
        title: "Quantumflux attachment-backed work product",
        summary: "Backed by deduped attachment",
        status: "ready",
        metadata: { attachmentId: dedupedAttachmentId, contentType: "image/png" },
        updatedAt: new Date("2026-07-01T00:04:40.000Z"),
      },
      {
        id: wpSummaryMatchId,
        companyId,
        issueId: baseIssueId,
        type: "artifact",
        provider: "paperclip",
        externalId: `wp-${randomUUID()}`,
        title: "Neutral artifact title",
        summary: "Mentions quantumflux only in the summary field",
        status: "ready",
        updatedAt: new Date("2026-07-01T00:03:10.000Z"),
      },
      {
        id: wpIssueTitleMatchId,
        companyId,
        issueId: issueTitleMatchId,
        type: "artifact",
        provider: "paperclip",
        externalId: `wp-${randomUUID()}`,
        title: "Plain build output",
        summary: "Matched solely via linked issue title",
        status: "ready",
        updatedAt: new Date("2026-07-01T00:03:05.000Z"),
      },
    ]);

    await db.execute(sql.raw("VACUUM ANALYZE documents, issues, issue_documents, issue_work_products, issue_attachments, assets"));

    const artifactsSvc = companyArtifactsService(db);
    const searchSvc = companySearchService(db);

    // 1. Capture companyArtifactsService.list with q="quantumflux" and inspect SQL + EXPLAIN plans.
    const listCapture = await captureTransactionQueries(db, (txDb) =>
      companyArtifactsService(txDb).list(companyId, { q: "quantumflux", limit: 3 }),
    );
    expect(listCapture.result.artifacts).toHaveLength(3);
    expect(listCapture.result.nextCursor).not.toBeNull();

    // Cursor pagination must walk all 9 matching artifacts cleanly
    // (3 docs + 4 work products [title, attachment-backed, summary-only, issue-title] + 2 standalone attachments [filename, issue-title]).
    const page2 = await artifactsSvc.list(companyId, {
      q: "quantumflux",
      limit: 10,
      cursor: listCapture.result.nextCursor!,
    });
    const allIds = [...listCapture.result.artifacts, ...page2.artifacts].map((a) => a.id);
    expect(allIds).toHaveLength(9);
    expect(new Set(allIds).size).toBe(9);
    expect(allIds).toContain(`work_product:${wpSummaryMatchId}`);
    expect(allIds).toContain(`work_product:${wpIssueTitleMatchId}`);
    expect(allIds).toContain(`attachment:${issueMatchedAttachmentId}`);
    expect(allIds).not.toContain(`document:${otherCompanyDocId}`);
    expect(allIds).not.toContain(`attachment:${dedupedAttachmentId}`);

    // Issue-identifier match arm also works.
    const identRes = await artifactsSvc.list(companyId, { q: "QFLUX-99", limit: 10 });
    expect(identRes.artifacts.map((a) => a.id)).toEqual([`document:${docByIssueIdentId}`]);

    // LIKE wildcard escaping: %, _, and \ must match literally, never as SQL wildcards.
    const pctRes = await artifactsSvc.list(companyId, { q: "100%", limit: 10 });
    expect(pctRes.artifacts.map((a) => a.id)).toEqual([`document:${docWildcardPctId}`]);
    const underRes = await artifactsSvc.list(companyId, { q: "foo_bar", limit: 10 });
    expect(underRes.artifacts.map((a) => a.id)).toEqual([`document:${docWildcardUnderId}`]);
    const slashRes = await artifactsSvc.list(companyId, { q: "path\\to\\file", limit: 10 });
    expect(slashRes.artifacts.map((a) => a.id)).toEqual([`document:${docWildcardSlashId}`]);

    // Check literal LIMITs and absence of coalesce/ESCAPE on all three artifact arm queries.
    const docListQuery = listCapture.queries.find((q) => /from\s+"issue_documents"/i.test(q.query));
    const wpListQuery = listCapture.queries.find((q) => /from\s+"issue_work_products"/i.test(q.query));
    const attListQuery = listCapture.queries.find((q) => /from\s+"issue_attachments"/i.test(q.query));
    expect(docListQuery).toBeDefined();
    expect(wpListQuery).toBeDefined();
    expect(attListQuery).toBeDefined();
    for (const armQuery of [docListQuery!, wpListQuery!, attListQuery!]) {
      expect(armQuery.query).not.toMatch(/\blimit\s+\$\d+/i);
      expect(armQuery.query).toMatch(/\blimit\s+4\b/i);
      expect(armQuery.query).not.toMatch(/coalesce\([^)]+\)\s+ILIKE/i);
      expect(armQuery.query).not.toMatch(/\bESCAPE\b/i);
    }

    // Trigger countArtifacts (via zero-result filter recovery) so we can also EXPLAIN it.
    const zeroResultCapture = await captureClientQueries(db, () =>
      searchSvc.search(
        companyId,
        companySearchQuerySchema.parse({ q: "quantumflux", scope: "artifacts", status: ["cancelled"], limit: 5 }),
      ),
    );
    expect(zeroResultCapture.result.zeroResults?.unfilteredTotal).toBe(9);
    const countDocQuery = zeroResultCapture.queries.find(
      (q) => /select\s+count\(\*\)::int/i.test(q.query) && /from\s+"issue_documents"/i.test(q.query),
    );
    expect(countDocQuery).toBeDefined();
    expect(listCapture.queries.some((q) => /SET LOCAL random_page_cost\s*=\s*2\.0/i.test(q.query))).toBe(true);

    // Check EXPLAIN plans under default cost settings (random_page_cost=4.0, with
    // enable_seqscan = off to assert GIN index eligibility on the 1,200-row fixture)
    // for both plan_cache_mode = auto and force_generic_plan across all three artifact arms + countArtifacts!
    const planDb = createDb(tempDb!.connectionString, { maxConnections: 1 });
    try {
      await planDb.$client.unsafe("SET enable_seqscan = off");
      const explainAuto = async (captured: { query: string; params: unknown[] }) => {
        await planDb.$client.unsafe("SET plan_cache_mode = auto");
        const rows = await planDb.$client.unsafe(
          `EXPLAIN (COSTS OFF) ${captured.query}`,
          captured.params as never[],
        );
        return rows.map((r: Record<string, unknown>) => String(r["QUERY PLAN"] ?? "")).join("\n");
      };

      for (const queryToPlan of [docListQuery!, countDocQuery!]) {
        const autoPlan = await explainAuto(queryToPlan);
        const genericNodes = await explainGenericPlan(planDb, queryToPlan);
        const genericIndexes = new Set(genericNodes.map((n) => n.index).filter(Boolean));
        expect(autoPlan).toContain("documents_title_search_idx");
        expect(autoPlan).toContain("documents_latest_body_search_idx");
        expect(autoPlan).toContain("issues_title_search_idx");
        expect(autoPlan).toContain("issues_identifier_search_idx");
        expect(genericIndexes.has("documents_title_search_idx")).toBe(true);
        expect(genericIndexes.has("documents_latest_body_search_idx")).toBe(true);
        expect(genericIndexes.has("issues_title_search_idx")).toBe(true);
        expect(genericIndexes.has("issues_identifier_search_idx")).toBe(true);
      }

      // Work-product and attachment arms also use the issues GIN trigram indexes on their issue-match UNION arms.
      for (const armQuery of [wpListQuery!, attListQuery!]) {
        const autoPlan = await explainAuto(armQuery);
        const genericNodes = await explainGenericPlan(planDb, armQuery);
        const genericIndexes = new Set(genericNodes.map((n) => n.index).filter(Boolean));
        expect(autoPlan).toContain("issues_title_search_idx");
        expect(autoPlan).toContain("issues_identifier_search_idx");
        expect(genericIndexes.has("issues_title_search_idx")).toBe(true);
        expect(genericIndexes.has("issues_identifier_search_idx")).toBe(true);
      }
    } finally {
      await planDb.$client.unsafe("RESET enable_seqscan").catch(() => {});
      await planDb.$client.end({ timeout: 1 });
    }

    // 2. Global search scope=all saturated (limit=1) must return exact artifact count=9
    // WITHOUT running a serial second-pass SELECT count(*)::int over artifacts!
    const searchCapture = await captureClientQueries(db, () =>
      captureTransactionQueries(db, (txDb) =>
        companySearchService(txDb).search(companyId, companySearchQuerySchema.parse({ q: "quantumflux", scope: "all", limit: 1 })),
      ),
    );
    expect(searchCapture.result.result.countsByType.artifact).toBe(9);

    const allSearchQueries = [...searchCapture.queries, ...searchCapture.result.queries];
    const separateArtifactCountQueries = allSearchQueries.filter(
      (q) =>
        /select\s+count\(\*\)::int/i.test(q.query) &&
        /\bfrom\s+"?(issue_documents|issue_work_products|issue_attachments)"?/i.test(q.query),
    );
    expect(separateArtifactCountQueries).toHaveLength(0);

    const flatDocCapture = await captureClientQueries(db, () =>
      artifactsSvc.list(companyId, { groupBy: "none", kind: "document", limit: 10 }),
    );
    const flatDocQuery = flatDocCapture.queries.find(
      (q) => /from\s+"issue_documents"/i.test(q.query) && /\blimit\s+11\b/i.test(q.query),
    );
    expect(flatDocQuery).toBeDefined();

    const groupedCapture = await captureTransactionQueries(db, (txDb) =>
      companyArtifactsService(txDb).list(companyId, { groupBy: "task", limit: 30 }),
    );
    expect(groupedCapture.result.groups?.length).toBe(30);
    expect(groupedCapture.queries.some((q) => /SET LOCAL random_page_cost\s*=\s*2\.0/i.test(q.query))).toBe(true);
    const topUpDocGroupQuery = groupedCapture.queries.find(
      (q) => /from\s+"issue_documents"/i.test(q.query) && /\blimit\s+1000\b/i.test(q.query),
    );
    expect(topUpDocGroupQuery).toBeDefined();
    const naturalPlanDb = createDb(tempDb!.connectionString, { maxConnections: 1 });
    try {
      const flatTree = await explainGenericPlanTree(naturalPlanDb, flatDocQuery!);
      const flatNodes = flattenPlan(flatTree);
      expect(flatNodes.some((n) => n.index === "documents_company_updated_idx")).toBe(true);
      expect(flatNodes.some((n) => n.type === "Sort")).toBe(false);
      await naturalPlanDb.$client.unsafe("SET random_page_cost = 2.0");
      const topUpTree = await explainGenericPlanTree(naturalPlanDb, topUpDocGroupQuery!);
      const topUpNodes = flattenPlan(topUpTree);
      expect(topUpNodes.some((n) => n.index === "issue_documents_company_issue_updated_idx")).toBe(true);
    } finally {
      await naturalPlanDb.$client.unsafe("RESET random_page_cost").catch(() => {});
      await naturalPlanDb.$client.end({ timeout: 1 });
    }
  });

  it("parallelizes non-search grouped reads, uses Hash Anti Join for attachment dedupe under prepared generic plans, caches document previews by revision, adapts parent_task first-page reads, and emits Server-Timing", async () => {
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
    // plus 2 older archive work products on the newest root (root 40) sitting beyond rank 240!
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
    //    Company-wide `_artifact_non_doc_snapshot` uses Hash Anti Join against `issue_work_products`
    //    for attachment deduplication instead of 240 correlated Nested Loop B-tree lookups.
    const nonDocWave1Query = nonDocSnapshots[0];
    expect(nonDocWave1Query).toBeDefined();
    const attGenericTree = await explainGenericPlanTree(db, nonDocWave1Query!);
    const attRawNodes = flattenRawPlan(attGenericTree);
    const antiJoinNode = attRawNodes.find(
      (n) => n["Node Type"] === "Hash Join" && String(n["Join Type"] ?? "").includes("Anti"),
    );
    expect(antiJoinNode).toBeDefined();
    const wpScanNodes = attRawNodes.filter((n) => n["Relation Name"] === "issue_work_products");
    expect(wpScanNodes).toHaveLength(2);
    for (const wpNode of wpScanNodes) {
      expect(Number(wpNode["Actual Loops"] ?? 0)).toBe(1);
    }

    // 3. Revision- and body-size-keyed document preview LRU cache + `forgetRunCopies` deletion invalidation:
    //    First call hydrates from `documents`; second call across `groupBy=task` executes 0 `documents` preview queries;
    //    bumping `latestRevisionNumber` invalidates; and `forgetRunCopies` clearing a starred continuation summary's
    //    `latestBody` without touching `latestRevisionNumber` or `updatedAt` immediately hides deleted text on both
    //    same-process and separate-instance caches.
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

    // 4. Route-level Server-Timing header emits phases without leaking companyId or search literals.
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
