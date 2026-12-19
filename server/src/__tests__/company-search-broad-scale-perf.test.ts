import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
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
import { captureClientQueries, captureTransactionQueries, flattenRawPlan } from "./helpers/query-plan.js";
import { companySearchService } from "../services/company-search.js";
import { parseTaskSearch, taskSearchCtes } from "../services/task-search.js";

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

describeEmbeddedPostgres("companySearchService broad-term scale performance and parity", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db!: ReturnType<typeof createDb>;
  const companyId = randomUUID();
  const agentId = randomUUID();
  const projectId = randomUUID();
  const totalIssues = 5000;
  let restrictedIssueId = "";

  beforeAll(async () => {
    if (externalDatabaseUrl) {
      db = createDb(externalDatabaseUrl, { maxConnections: 6 });
      await db.execute(sql`TRUNCATE TABLE companies CASCADE`);
    } else {
      tempDb = await startEmbeddedPostgresTestDatabase("paperclip-broad-scale-perf-");
      db = createDb(tempDb.connectionString, { maxConnections: 6 });
    }
    await db.execute(sql.raw("CREATE EXTENSION IF NOT EXISTS pg_trgm"));

    await db.insert(companies).values({ id: companyId, name: "Scale Co", issuePrefix: "SCAL" });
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
      const titleMatches = i % 5 < 2;
      const descMatches = i % 5 === 2;
      issueBatch.push({
        id,
        companyId,
        identifier: `SCAL-${i + 1}`,
        title: titleMatches ? `Agent workflow task ${i}` : `Background job ${i}`,
        description: makeToastPayload(i, 600, descMatches ? "agent execution summary" : "plain summary"),
        status: i < 4000 ? "done" : i < 4700 ? "todo" : "in_progress",
        priority: i % 4 === 0 ? "high" : "medium",
        assigneeAgentId: agentId,
        projectId,
        createdAt: updatedAt,
        updatedAt,
      });
    }
    restrictedIssueId = issueIds[0]!;
    for (let i = 0; i < issueBatch.length; i += 250) {
      await db.insert(issues).values(issueBatch.slice(i, i + 250));
    }

    const commentBatch: Array<typeof issueComments.$inferInsert> = [];
    for (let i = 0; i < totalIssues; i++) {
      const issueHasAgentComment = i < 2000;
      for (let c = 0; c < 3; c++) {
        const matches = issueHasAgentComment && (c >= 1 || i < 500);
        commentBatch.push({
          companyId,
          issueId: issueIds[i]!,
          authorAgentId: agentId,
          body: makeToastPayload(50000 + i * 3 + c, 550, matches ? "agent progress update" : "plain status update"),
          createdAt: new Date(baseMs + i * 60_000 + c * 1000),
          updatedAt: new Date(baseMs + i * 60_000 + c * 1000),
        });
      }
    }
    for (let i = 0; i < commentBatch.length; i += 250) {
      await db.insert(issueComments).values(commentBatch.slice(i, i + 250));
    }

    const docBatch: Array<typeof documents.$inferInsert> = [];
    const issueDocBatch: Array<typeof issueDocuments.$inferInsert> = [];
    for (let i = 0; i < 2000; i++) {
      const docId = randomUUID();
      const titleMatches = i % 10 === 0;
      const bodyMatches = i % 3 === 0;
      docBatch.push({
        id: docId,
        companyId,
        title: titleMatches ? `Agent spec ${i}` : `Design note ${i}`,
        latestBody: makeToastPayload(10000 + i, 650, bodyMatches ? "agent architecture notes" : "plain design notes"),
        createdByAgentId: agentId,
        updatedAt: new Date(baseMs + i * 60_000),
      });
      issueDocBatch.push({
        companyId,
        issueId: issueIds[i % 1500]!,
        documentId: docId,
        key: `spec-${i}`,
      });
    }
    for (let i = 0; i < docBatch.length; i += 200) {
      await db.insert(documents).values(docBatch.slice(i, i + 200));
      await db.insert(issueDocuments).values(issueDocBatch.slice(i, i + 200));
    }

    // Flush GIN fastupdate pending lists and refresh visibility/stats after bulk
    // fixture inserts so gincostestimate() reflects steady-state index cost
    // rather than unmerged pending-list pages.
    await db.execute(
      sql.raw("VACUUM ANALYZE issues, issue_comments, documents, issue_documents, agents, projects"),
    );
  }, 180_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  async function explainPlan(queryText: string, params: unknown[], randomPageCost?: number) {
    let result = { blocks: 0, ms: 0, root: {} as Record<string, unknown> };
    await db.$client.begin(async (tx) => {
      if (randomPageCost !== undefined) {
        await tx.unsafe(`SET LOCAL random_page_cost = ${randomPageCost}`);
      }
      const rows = await tx.unsafe(
        `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${queryText}`,
        params as never[],
      );
      const plan = (rows[0] as unknown as { "QUERY PLAN": Array<Record<string, unknown>> })["QUERY PLAN"][0]!;
      const root = plan.Plan as Record<string, unknown>;
      result = {
        blocks: Number(root["Shared Hit Blocks"] ?? 0) + Number(root["Shared Read Blocks"] ?? 0),
        ms: Number(plan["Execution Time"] ?? 0),
        root,
      };
    });
    return result;
  }

  it("uses GIN trigram scans and title-first probing at 5k-issue scale instead of O(|issues|) LATERAL detoasting", async () => {
    const query = companySearchQuerySchema.parse({ q: "agent", scope: "all", limit: 20 });
    const captured = await captureClientQueries(db, () =>
      captureTransactionQueries(db, (txDb) => companySearchService(txDb).search(companyId, query)),
    );
    const result = captured.result.result;
    const txQueries = captured.result.queries;

    expect(result.countsByType.issue).toBe(3000);
    expect(result.countsByType.comment).toBe(2000);
    expect(result.countsByType.document).toBe(600);
    expect(result.countsByType.artifact).toBe(1200);
    expect(result.countsByType.agent).toBe(1);
    expect(result.countsByType.project).toBe(1);
    expect(result.results).toHaveLength(20);

    expect(txQueries.some((q) => /SET\s+LOCAL\s+random_page_cost/i.test(q.query))).toBe(true);

    const docProbeQuery = txQueries.find(
      (q) => q.query.includes("FROM issue_documents d") && /LIMIT\s+128\b/i.test(q.query),
    );
    expect(docProbeQuery).toBeDefined();
    const docProbePlan = await explainPlan(docProbeQuery!.query, docProbeQuery!.params, 2.0);
    expect(docProbePlan.blocks).toBeLessThan(250);

    const mainSearchQuery = txQueries.find((q) => q.query.includes("comment_masks AS MATERIALIZED"));
    expect(mainSearchQuery).toBeDefined();
    expect(mainSearchQuery!.query).not.toContain("FROM issues\n      CROSS JOIN LATERAL");
    expect(mainSearchQuery!.query).not.toContain("FROM remaining_doc_issues r");

    const mainPlan = await explainPlan(mainSearchQuery!.query, mainSearchQuery!.params, 2.0);
    const mainNodes = flattenRawPlan(mainPlan.root);
    const usedIndexes = new Set(
      mainNodes
        .map((node) => (typeof node["Index Name"] === "string" ? node["Index Name"] : null))
        .filter((name): name is string => name !== null),
    );
    expect(usedIndexes.has("issue_comments_body_search_idx")).toBe(true);
    expect(usedIndexes.has("issues_description_search_idx")).toBe(true);

    const legacyLateralCapture = await captureClientQueries(db, () =>
      db.execute(sql`
        ${taskSearchCtes(companyId, parseTaskSearch("agent"), true, undefined, undefined, {
          includeDisplayStatus: true,
          includeFieldMatchFlags: false,
          contextProbe: {
            broadCommentShortCircuit: true,
            broadDocumentShortCircuit: true,
          },
        })}
        SELECT count(*)::int AS total FROM matched m
      `),
    );
    expect(legacyLateralCapture.queries).toHaveLength(1);
    const legacyLateralPlan = await explainPlan(
      legacyLateralCapture.queries[0]!.query,
      legacyLateralCapture.queries[0]!.params,
    );
    expect(mainPlan.blocks).toBeLessThan(Math.floor(legacyLateralPlan.blocks * 0.5));

    const aclResult = await companySearchService(db).search(companyId, query, {
      issueReadCondition: sql<boolean>`${issues.id} <> ${restrictedIssueId}`,
    });
    expect(aclResult.countsByType.issue).toBe(2999);
    expect(aclResult.countsByType.comment).toBe(1999);
    expect(aclResult.countsByType.document).toBe(599);
    expect(aclResult.results.some((item) => item.id === restrictedIssueId)).toBe(false);
  }, 180_000);
});
