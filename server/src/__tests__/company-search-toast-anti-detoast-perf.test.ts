import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  createDb,
  documents,
  issueComments,
  issueDocuments,
  issues,
  projects,
} from "@paperclipai/db";
import { companySearchQuerySchema } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { captureClientQueries, captureTransactionQueries } from "./helpers/query-plan.js";
import { companySearchService } from "../services/company-search.js";
import {
  documentArtifactSearchCondition,
  probeBroadDocumentArtifactSearch,
} from "../services/company-artifact-search.js";
import { parseTaskSearch, runWithTaskSearchContextProbe, taskSearchCtes } from "../services/task-search.js";

const externalDatabaseUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_COMPANY_SEARCH_TEST_DATABASE_URL");
const embeddedPostgresSupport = externalDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const VOCAB = [
  "alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel",
  "india", "juliet", "kilo", "lima", "mike", "november", "oscar", "papa",
  "quebec", "romeo", "sierra", "tango", "uniform", "victor", "whiskey", "xray",
  "yankee", "zulu", "worker", "queue", "stream", "buffer", "socket", "router",
  "schema", "ledger", "metric", "signal", "policy", "budget", "runner", "plugin",
  "thread", "branch", "commit", "review", "deploy", "window", "cursor", "offset",
  "filter", "search", "render", "client", "server", "engine", "module", "packet",
  "record", "status", "health", "bridge", "tunnel", "mirror", "shadow", "beacon",
];

function makeToastPayload(seed: number, wordCount: number, suffix: string): string {
  let state = (seed * 2654435761 + 1013904223) >>> 0;
  const words = new Array<string>(wordCount);
  for (let i = 0; i < wordCount; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    words[i] = `${VOCAB[state % VOCAB.length]!}${(state >>> 16) % 97}`;
  }
  return `${words.join(" ")} ${suffix}`;
}

describeEmbeddedPostgres("companySearchService TOAST anti-detoast performance and parity", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db!: ReturnType<typeof createDb>;
  const companyId = randomUUID();
  const agentId = randomUUID();
  const projectId = randomUUID();
  const totalIssues = 600;
  let restrictedIssueId = "";
  let selectiveDescIssueId = "";
  let selectiveDocIssueId = "";
  let selectiveCommentIssueId = "";

  beforeAll(async () => {
    if (externalDatabaseUrl) {
      db = createDb(externalDatabaseUrl, { maxConnections: 6 });
      await db.execute(sql`TRUNCATE TABLE companies CASCADE`);
    } else {
      tempDb = await startEmbeddedPostgresTestDatabase("paperclip-r18b-toast-perf-");
      db = createDb(tempDb.connectionString, { maxConnections: 6 });
    }
    await db.execute(sql.raw("CREATE EXTENSION IF NOT EXISTS pg_trgm"));

    await db.insert(companies).values({ id: companyId, name: "Toast Bench Co", issuePrefix: "TBCH" });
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

    const baseMs = Date.UTC(2026, 0, 1, 0, 0, 0);
    const issueIds: string[] = [];
    const issueBatch: Array<typeof issues.$inferInsert> = [];
    for (let i = 0; i < totalIssues; i++) {
      const id = randomUUID();
      issueIds.push(id);
      const updatedAt = new Date(baseMs + i * 60_000);
      const titleMatches = i % 5 !== 0 && i % 5 !== 1;
      const descMatches = i % 5 !== 4;
      issueBatch.push({
        id,
        companyId,
        identifier: `TBCH-${i + 1}`,
        title: titleMatches ? `Agent pipeline step ${i}` : `Background job ${i}`,
        description: makeToastPayload(
          i,
          700,
          i === 5
            ? "agent quantumflux execution summary"
            : descMatches
              ? "agent execution summary"
              : "plain summary",
        ),
        status: i < 450 ? "done" : "in_progress",
        priority: "medium",
        assigneeAgentId: agentId,
        projectId,
        createdAt: updatedAt,
        updatedAt,
      });
    }
    restrictedIssueId = issueIds[0]!;
    selectiveDescIssueId = issueIds[5]!;
    selectiveDocIssueId = issueIds[7]!;
    selectiveCommentIssueId = issueIds[9]!;

    for (let i = 0; i < issueBatch.length; i += 200) {
      await db.insert(issues).values(issueBatch.slice(i, i + 200));
    }

    const docBatch: Array<typeof documents.$inferInsert> = [];
    const issueDocBatch: Array<typeof issueDocuments.$inferInsert> = [];
    for (let i = 0; i < 300; i++) {
      for (let d = 0; d < 2; d++) {
        const docId = randomUUID();
        const docTitleMatches = d === 0 && i % 5 !== 0 && i % 5 !== 1;
        docBatch.push({
          id: docId,
          companyId,
          title: docTitleMatches ? `Agent spec ${i}` : `Design note ${i}-${d}`,
          latestBody: makeToastPayload(
            10000 + i * 2 + d,
            800,
            i === 7 && d === 1 ? "agent quantumflux spec" : "agent specification detail",
          ),
          createdByAgentId: agentId,
          updatedAt: new Date(baseMs + i * 60_000 + d * 1000),
        });
        issueDocBatch.push({
          companyId,
          issueId: issueIds[i]!,
          documentId: docId,
          key: `spec-${i}-${d}`,
        });
      }
    }
    for (let i = 0; i < docBatch.length; i += 200) {
      await db.insert(documents).values(docBatch.slice(i, i + 200));
      await db.insert(issueDocuments).values(issueDocBatch.slice(i, i + 200));
    }

    const commentBatch: Array<typeof issueComments.$inferInsert> = [];
    for (let i = 0; i < totalIssues; i++) {
      for (let c = 0; c < 4; c++) {
        commentBatch.push({
          companyId,
          issueId: issueIds[i]!,
          authorAgentId: agentId,
          body: makeToastPayload(
            50000 + i * 4 + c,
            650,
            i === 9 && c === 0 ? "agent quantumflux comment" : "agent progress update",
          ),
          createdAt: new Date(baseMs + i * 60_000 + c * 1000),
          updatedAt: new Date(baseMs + i * 60_000 + c * 1000),
        });
      }
    }
    for (let i = 0; i < commentBatch.length; i += 250) {
      await db.insert(issueComments).values(commentBatch.slice(i, i + 250));
    }

    await db.execute(sql`ANALYZE`);
  }, 60_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  async function explainBlocks(queryText: string, params: unknown[]) {
    const rows = await db.$client.unsafe(
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${queryText}`,
      params as never[],
    );
    const plan = (rows[0] as unknown as { "QUERY PLAN": Array<Record<string, unknown>> })["QUERY PLAN"][0]!;
    const root = plan.Plan as Record<string, unknown>;
    return {
      blocks: Number(root["Shared Hit Blocks"] ?? 0) + Number(root["Shared Read Blocks"] ?? 0),
      ms: Number(plan["Execution Time"] ?? 0),
    };
  }

  it("cuts TOAST buffer reads on broad-term search while preserving exact counts, ranking, and ACL parity", async () => {
    const toastBytes = (await db.execute(sql`
      SELECT relname, pg_total_relation_size(reltoastrelid)::bigint AS toast_bytes
      FROM pg_class
      WHERE relname IN ('issues', 'documents', 'issue_comments')
    `)) as unknown as Array<{ relname: string; toast_bytes: string | number }>;
    for (const row of toastBytes) {
      expect(Number(row.toast_bytes)).toBeGreaterThan(500_000);
    }

    const query = companySearchQuerySchema.parse({ q: "agent", scope: "all", limit: 20 });
    const captured = await captureClientQueries(db, () =>
      captureTransactionQueries(db, (txDb) => companySearchService(txDb).search(companyId, query)),
    );
    const result = captured.result.result;
    const queries = [...captured.queries, ...captured.result.queries];

    expect(result.countsByType.issue).toBe(totalIssues);
    expect(result.countsByType.comment).toBe(totalIssues);
    expect(result.countsByType.document).toBe(300);
    expect(result.countsByType.artifact).toBe(600);
    expect(result.countsByType.agent).toBe(1);
    expect(result.countsByType.project).toBe(1);
    expect(result.results).toHaveLength(20);

    const mainSearchQuery = queries.find((q) => q.query.includes("comment_masks AS MATERIALIZED"));
    expect(mainSearchQuery).toBeDefined();
    expect(mainSearchQuery!.query).toContain("CROSS JOIN LATERAL");
    expect(mainSearchQuery!.query).toContain("doc_title_hits AS MATERIALIZED");

    const taskSearchQueries = queries.filter(
      (q) =>
        q === mainSearchQuery ||
        /LIMIT\s+(256|128|32)\b/i.test(q.query),
    );
    expect(taskSearchQueries.length).toBeGreaterThanOrEqual(5);
    let optimizedTaskSearchTotalBlocks = 0;
    for (const q of taskSearchQueries) {
      optimizedTaskSearchTotalBlocks += (await explainBlocks(q.query, q.params)).blocks;
    }

    const unprobedCapture = await captureClientQueries(db, () =>
      db.execute(sql`
        ${taskSearchCtes(companyId, parseTaskSearch("agent"), true, undefined, undefined, {
          includeDisplayStatus: true,
          includeFieldMatchFlags: false,
        })}
        SELECT count(*)::int AS total FROM matched m
      `),
    );
    expect(unprobedCapture.queries).toHaveLength(1);
    const legacyUnprobedMain = await explainBlocks(
      unprobedCapture.queries[0]!.query,
      unprobedCapture.queries[0]!.params,
    );
    expect(optimizedTaskSearchTotalBlocks).toBeLessThan(legacyUnprobedMain.blocks);

    const artifactProbeQuery = queries.find((q) => q.query.includes("body_match_floor"));
    expect(artifactProbeQuery).toBeDefined();
    const artifactProbeBlocks = (await explainBlocks(artifactProbeQuery!.query, artifactProbeQuery!.params)).blocks;

    const artifactDocQuery = queries.find(
      (q) => q.query.includes("count(*) OVER()::int") && /\bfrom\s+"issue_documents"/i.test(q.query),
    );
    expect(artifactDocQuery).toBeDefined();
    expect(artifactDocQuery!.query).toContain("non_toast_doc_hits");
    expect(artifactDocQuery!.query).toContain("remaining_doc_candidates");
    expect(artifactDocQuery!.query).toContain("body_checked_candidates");
    const optimizedArtifact = await explainBlocks(artifactDocQuery!.query, artifactDocQuery!.params);
    const legacyArtifactUnion = await explainBlocks(
      `SELECT count(*)::int FROM issue_documents
       INNER JOIN documents ON issue_documents.document_id = documents.id AND documents.company_id = issue_documents.company_id
       INNER JOIN issues ON issue_documents.issue_id = issues.id AND issues.company_id = issue_documents.company_id
       WHERE issue_documents.company_id = $1 AND documents.company_id = $1
         AND issue_documents.document_id IN (
           SELECT id FROM documents WHERE company_id = $1 AND title ILIKE $2
           UNION ALL
           SELECT id FROM documents WHERE company_id = $1 AND latest_body ILIKE $2
           UNION ALL
           SELECT id2.document_id FROM issues i2 INNER JOIN issue_documents id2 ON id2.issue_id = i2.id AND id2.company_id = i2.company_id WHERE i2.company_id = $1 AND i2.identifier ILIKE $2
           UNION ALL
           SELECT id3.document_id FROM issues i3 INNER JOIN issue_documents id3 ON id3.issue_id = i3.id AND id3.company_id = i3.company_id WHERE i3.company_id = $1 AND i3.title ILIKE $2
         )`,
      [companyId, "%agent%"],
    );
    expect(optimizedArtifact.blocks + artifactProbeBlocks).toBeLessThan(legacyArtifactUnion.blocks);

    const aclResult = await companySearchService(db).search(companyId, query, {
      issueReadCondition: sql<boolean>`${issues.id} <> ${restrictedIssueId}`,
    });
    expect(aclResult.countsByType.issue).toBe(totalIssues - 1);
    expect(aclResult.countsByType.comment).toBe(totalIssues - 1);
    expect(aclResult.countsByType.document).toBe(299);
    expect(aclResult.countsByType.artifact).toBe(598);
    expect(aclResult.results.some((item) => item.id === restrictedIssueId)).toBe(false);

    const zeroArtifactCapture = await captureClientQueries(db, () =>
      captureTransactionQueries(db, (txDb) =>
        companySearchService(txDb).search(
          companyId,
          companySearchQuerySchema.parse({ q: "agent", scope: "artifacts", status: ["cancelled"], limit: 20 }),
        ),
      ),
    );
    const zeroArtifactQueries = [...zeroArtifactCapture.queries, ...zeroArtifactCapture.result.queries];
    expect(zeroArtifactCapture.result.result.countsByType.artifact).toBe(0);
    expect(zeroArtifactCapture.result.result.zeroResults?.unfilteredTotal).toBe(600);
    const zeroProbeQueries = zeroArtifactQueries.filter((q) => q.query.includes("body_match_floor"));
    expect(zeroProbeQueries).toHaveLength(1);
    const countDocQuery = zeroArtifactQueries.find(
      (q) => /select\s+count\(\*\)::int/i.test(q.query) && /\bfrom\s+"issue_documents"/i.test(q.query),
    );
    expect(countDocQuery).toBeDefined();
    expect(countDocQuery!.query).toContain("body_checked_candidates");
  }, 60_000);

  it("reuses precomputed context issue IDs on selective single-token search and preserves multi-token parity", async () => {
    const svc = companySearchService(db);
    const selectiveCaptured = await captureClientQueries(db, () =>
      captureTransactionQueries(db, (txDb) =>
        companySearchService(txDb).search(companyId, companySearchQuerySchema.parse({ q: "quantumflux", scope: "all", limit: 20 })),
      ),
    );
    const selective = {
      result: selectiveCaptured.result.result,
      queries: [...selectiveCaptured.queries, ...selectiveCaptured.result.queries],
    };

    expect(selective.result.countsByType.issue).toBe(1);
    expect(selective.result.countsByType.comment).toBe(1);
    expect(selective.result.countsByType.document).toBe(1);
    expect(selective.result.countsByType.artifact).toBe(1);
    const selectiveIssueIds = selective.result.results
      .filter((item) => item.type === "issue")
      .map((item) => item.id);
    expect(new Set(selectiveIssueIds)).toEqual(
      new Set([selectiveDescIssueId, selectiveDocIssueId, selectiveCommentIssueId]),
    );

    const selectiveMain = selective.queries.find((q) => q.query.includes("comment_masks AS MATERIALIZED"));
    expect(selectiveMain).toBeDefined();
    expect(selectiveMain!.query).not.toContain("FROM issue_comments c");
    expect(selectiveMain!.query).not.toContain("FROM issue_documents d");
    expect(selectiveMain!.query).toContain("unnest(");

    const multiToken = await svc.search(
      companyId,
      companySearchQuerySchema.parse({ q: "agent quantumflux", scope: "all", limit: 20 }),
    );
    const multiIssueIds = multiToken.results
      .filter((item) => item.type === "issue")
      .map((item) => item.id);
    expect(new Set(multiIssueIds)).toEqual(
      new Set([selectiveDescIssueId, selectiveDocIssueId, selectiveCommentIssueId]),
    );
  }, 60_000);

  it("keeps probe and main search on one REPEATABLE READ snapshot when a comment is deleted mid-search", async () => {
    const token = "snapshotprobeonlytoken";
    const commentId = randomUUID();
    await db.insert(issueComments).values({
      id: commentId,
      companyId,
      issueId: selectiveCommentIssueId,
      authorAgentId: agentId,
      body: `Concurrent deletion test for ${token}`,
    });

    const search = parseTaskSearch(token);
    const snapshotResult = await runWithTaskSearchContextProbe(db, companyId, search, true, async (execDb, contextProbe) => {
      expect(contextProbe?.precomputedCommentIssueIds).toEqual([selectiveCommentIssueId]);
      await db.delete(issueComments).where(eq(issueComments.id, commentId));
      const [liveCommentRows, matchedRows] = await Promise.all([
        execDb.execute(sql`SELECT id FROM issue_comments WHERE id = ${commentId}`) as unknown as Promise<Array<{ id: string }>>,
        execDb.execute(sql`
          ${taskSearchCtes(companyId, search, true, undefined, undefined, { contextProbe })}
          SELECT m.id, m.comment_match FROM matched m
        `) as unknown as Promise<Array<{ id: string; comment_match: boolean }>>,
      ]);
      return { liveCommentRows, matchedRows };
    });

    expect(snapshotResult.liveCommentRows).toHaveLength(1);
    expect(snapshotResult.matchedRows).toEqual([{ id: selectiveCommentIssueId, comment_match: true }]);

    const afterDelete = await companySearchService(db).search(
      companyId,
      companySearchQuerySchema.parse({ q: token, scope: "all", limit: 20 }),
    );
    expect(afterDelete.countsByType.comment).toBe(0);
    expect(afterDelete.results).toHaveLength(0);
  }, 60_000);

  it("probe distinguishes small, title-broad/body-sparse, selective, and middle-concentrated broad sets while preserving exact parity", async () => {
    const probeCompanyId = randomUUID();
    const probeProjectId = randomUUID();
    await db.insert(companies).values({
      id: probeCompanyId,
      name: "Probe Distribution Co",
      issuePrefix: "PRB",
    });
    await db.insert(projects).values({
      id: probeProjectId,
      companyId: probeCompanyId,
      name: "Probe Project",
      status: "in_progress",
    });

    const totalProbeDocs = 280;
    const baseTime = Date.now() - totalProbeDocs * 60_000;
    const docRows: Array<typeof documents.$inferInsert> = [];
    const issueRows: Array<typeof issues.$inferInsert> = [];
    const linkRows: Array<typeof issueDocuments.$inferInsert> = [];

    for (let i = 0; i < totalProbeDocs; i += 1) {
      const createdAt = new Date(baseTime + i * 60_000);
      const isMiddle = i >= 20 && i < 260;
      const docId = `11111111-1111-4111-8111-${i.toString(16).padStart(12, "0")}`;
      const issueId = `22222222-2222-4222-8222-${i.toString(16).padStart(12, "0")}`;
      const bodyParts = [isMiddle ? "middlebroadterm payload" : "background note"];
      if (i < 3) bodyParts.push("titlebroad");
      if (i < 2) bodyParts.push("selectiveterm");
      docRows.push({
        id: docId,
        companyId: probeCompanyId,
        title: i < 60 ? `titlebroad_${i}` : `plain_doc_${i}`,
        format: "markdown",
        latestBody: bodyParts.join(" "),
        latestRevisionId: null,
        latestRevisionNumber: 1,
        createdByAgentId: agentId,
        updatedByAgentId: agentId,
        createdAt,
        updatedAt: createdAt,
      });
      issueRows.push({
        id: issueId,
        companyId: probeCompanyId,
        projectId: probeProjectId,
        title: `Probe Issue ${i}`,
        description: "Probe issue description",
        status: "todo",
        priority: "medium",
        createdByAgentId: agentId,
        identifier: `PRB-${i + 1}`,
        issueNumber: i + 1,
      });
      linkRows.push({
        companyId: probeCompanyId,
        issueId,
        documentId: docId,
        key: "spec",
        createdAt,
        updatedAt: createdAt,
      });
    }
    await db.insert(documents).values(docRows);
    await db.insert(issues).values(issueRows);
    await db.insert(issueDocuments).values(linkRows);
    const sampledRows = (await db.execute(sql`
      SELECT id
      FROM documents
      WHERE company_id = ${probeCompanyId}
      ORDER BY hashtext(id::text)
      LIMIT 24
    `)) as unknown as Array<{ id: string }>;
    const sampledIdSet = new Set(sampledRows.map((row) => row.id));
    const lowDensityIds = docRows
      .map((row) => row.id!)
      .filter((id) => !sampledIdSet.has(id))
      .slice(0, 42);
    await db.execute(sql`
      UPDATE documents
      SET latest_body = latest_body || ' lowdensityterm'
      WHERE company_id = ${probeCompanyId}
        AND id IN (${sql.join(lowDensityIds.map((id) => sql`${id}`), sql`, `)})
    `);
    await db.execute(sql`ANALYZE documents, issues, issue_documents`);

    expect(await probeBroadDocumentArtifactSearch(db, probeCompanyId, "%middlebroadterm%")).toBe(true);
    expect(await probeBroadDocumentArtifactSearch(db, probeCompanyId, "%titlebroad%")).toBe(false);
    expect(await probeBroadDocumentArtifactSearch(db, probeCompanyId, "%lowdensityterm%")).toBe(false);
    expect(await probeBroadDocumentArtifactSearch(db, probeCompanyId, "%selectiveterm%")).toBe(false);
    expect(await probeBroadDocumentArtifactSearch(db, probeCompanyId, "%ab%")).toBe(false);

    const smallCompanyId = randomUUID();
    await db.insert(companies).values({
      id: smallCompanyId,
      name: "Small Overlap Co",
      issuePrefix: "SML",
    });
    const smallDocs: Array<typeof documents.$inferInsert> = Array.from({ length: 18 }, (_, idx) => ({
      id: randomUUID(),
      companyId: smallCompanyId,
      title: `smalldoc_${idx}`,
      format: "markdown",
      latestBody: "smalloverlap body",
      latestRevisionId: null,
      latestRevisionNumber: 1,
      createdByAgentId: agentId,
      updatedByAgentId: agentId,
    }));
    await db.insert(documents).values(smallDocs);
    expect(await probeBroadDocumentArtifactSearch(db, smallCompanyId, "%smalloverlap%")).toBe(false);

    const parityCases: Array<{
      label: string;
      docTitle: string | null;
      docBody: string;
      issueTitle: string;
      issueNumber: number;
      expectedMatch: boolean;
    }> = [
      { label: "title-only", docTitle: "Match paritytoken title", docBody: "unrelated body", issueTitle: "Other", issueNumber: 5001, expectedMatch: true },
      { label: "body-only-null-title", docTitle: null, docBody: "Match paritytoken body", issueTitle: "Other", issueNumber: 5002, expectedMatch: true },
      { label: "body-only-nonmatching-title", docTitle: "Unrelated title", docBody: "Match paritytoken body", issueTitle: "Other", issueNumber: 5003, expectedMatch: true },
      { label: "issue-title-only", docTitle: "Unrelated doc", docBody: "unrelated body", issueTitle: "Issue with paritytoken", issueNumber: 5004, expectedMatch: true },
      { label: "issue-identifier-only", docTitle: "Unrelated doc", docBody: "unrelated body", issueTitle: "Plain issue", issueNumber: 77777, expectedMatch: true },
      { label: "non-matching", docTitle: "Nope", docBody: "Still unrelated", issueTitle: "Plain issue", issueNumber: 5005, expectedMatch: false },
    ];

    const parityCompanyId = randomUUID();
    const parityProjectId = randomUUID();
    await db.insert(companies).values({
      id: parityCompanyId,
      name: "Parity Matrix Co",
      issuePrefix: "PTY",
    });
    await db.insert(projects).values({
      id: parityProjectId,
      companyId: parityCompanyId,
      name: "Parity Project",
      status: "in_progress",
    });

    const expectedDocIdsByTerm = new Map<string, Set<string>>([
      ["%paritytoken%", new Set<string>()],
      ["%PTY-77777%", new Set<string>()],
    ]);
    for (const c of parityCases) {
      const docId = randomUUID();
      const issueId = randomUUID();
      await db.insert(documents).values({
        id: docId,
        companyId: parityCompanyId,
        title: c.docTitle,
        format: "markdown",
        latestBody: c.docBody,
        latestRevisionId: null,
        latestRevisionNumber: 1,
        createdByAgentId: agentId,
        updatedByAgentId: agentId,
      });
      await db.insert(issues).values({
        id: issueId,
        companyId: parityCompanyId,
        projectId: parityProjectId,
        title: c.issueTitle,
        description: "Parity issue",
        status: "todo",
        priority: "medium",
        createdByAgentId: agentId,
        identifier: `PTY-${c.issueNumber}`,
        issueNumber: c.issueNumber,
      });
      await db.insert(issueDocuments).values({
        companyId: parityCompanyId,
        issueId,
        documentId: docId,
        key: `parity-${c.label}`,
      });
      if (c.expectedMatch && c.label !== "issue-identifier-only") {
        expectedDocIdsByTerm.get("%paritytoken%")!.add(docId);
      }
      if (c.label === "issue-identifier-only") {
        expectedDocIdsByTerm.get("%PTY-77777%")!.add(docId);
      }
    }

    for (const [pattern, expectedIds] of expectedDocIdsByTerm) {
      const runMode = async (broadDocumentMatch: boolean) => {
        const rows = await db
          .select({ documentId: issueDocuments.documentId })
          .from(issueDocuments)
          .where(documentArtifactSearchCondition(parityCompanyId, pattern, { broadDocumentMatch }));
        return rows.map((row) => row.documentId).sort();
      };
      const selectiveIds = await runMode(false);
      const broadIds = await runMode(true);
      expect(broadIds).toEqual(selectiveIds);
      expect(new Set(broadIds)).toEqual(expectedIds);
      expect(selectiveIds).toHaveLength(expectedIds.size);
    }
  }, 60_000);
});
