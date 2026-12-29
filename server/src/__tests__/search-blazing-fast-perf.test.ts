import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  assets,
  companies,
  createDb,
  documents,
  issueAttachments,
  issueComments,
  issueDocuments,
  issueWorkProducts,
  issues,
  projects,
} from "@paperclipai/db";
import { companySearchQuerySchema } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import { captureClientQueries, captureTransactionQueries, flattenRawPlan } from "./helpers/query-plan.js";
import { companySearchService } from "../services/company-search.js";
import { hasUsableTrigramLiteral, probeBroadDocumentArtifactSearch } from "../services/company-artifact-search.js";
import { issueService } from "../services/issues.js";
import { hasUsableWordTrigram } from "../services/task-search-probe.js";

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

describeEmbeddedPostgres("search performance baseline & regression", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db!: ReturnType<typeof createDb>;
  let connectionString = "";
  const companyId = randomUUID();
  const agentId = randomUUID();
  const projectId = randomUUID();
  const totalIssues = 4000;
  const listBase = { listProjection: "index" as const, includeRoutineExecutions: true, includeAgentCreatedTasks: true, limit: 100, offset: 0, sortField: "updated" as const, sortDir: "desc" as const };
  // Tests that add rows number each attempt, so a Vitest retry never reuses a unique identifier.
  let fixtureAttempt = 0;

  beforeAll(async () => {
    if (externalDatabaseUrl) {
      connectionString = externalDatabaseUrl;
      db = createDb(externalDatabaseUrl, { maxConnections: 6 });
      await db.execute(sql`TRUNCATE TABLE companies CASCADE`);
    } else {
      tempDb = await startEmbeddedPostgresTestDatabase("paperclip-search-bench-");
      connectionString = tempDb.connectionString;
      db = createDb(tempDb.connectionString, { maxConnections: 6 });
    }
    await db.execute(sql.raw("CREATE EXTENSION IF NOT EXISTS pg_trgm"));
    await db.execute(sql.raw("CREATE EXTENSION IF NOT EXISTS fuzzystrmatch"));

    await db.insert(companies).values({ id: companyId, name: "Bench Co", issuePrefix: "BNCH" });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Agent Worker", role: "engineer", status: "idle", adapterType: "process",
    });
    await db.insert(projects).values({
      id: projectId, companyId, name: "Agent Platform", description: "Core agent runtime",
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
      const isRare = i === 123 || i === 456 || i === 789;
      issueBatch.push({
        id,
        companyId,
        identifier: `BNCH-${i + 1}`,
        title: isRare
          ? `Agent quantumflux workflow ${i}`
          : titleMatches
            ? `Agent workflow task ${i}`
            : `Background job ${i}`,
        description: makeToastPayload(i, 500, descMatches ? "agent execution summary" : "plain summary"),
        status: i < 3200 ? "done" : i < 3800 ? "todo" : "in_progress",
        priority: i % 4 === 0 ? "high" : "medium",
        assigneeAgentId: agentId,
        projectId,
        createdAt: updatedAt,
        updatedAt,
      });
    }
    for (let i = 0; i < issueBatch.length; i += 250) {
      await db.insert(issues).values(issueBatch.slice(i, i + 250));
    }

    const commentBatch: Array<typeof issueComments.$inferInsert> = [];
    for (let i = 0; i < totalIssues; i++) {
      const issueHasAgentComment = i < 1800;
      for (let c = 0; c < 3; c++) {
        const matches = issueHasAgentComment && (c >= 1 || i < 400);
        const rareComment = i === 999 && c === 0;
        commentBatch.push({
          companyId,
          issueId: issueIds[i]!,
          authorAgentId: agentId,
          body: makeToastPayload(
            50000 + i * 3 + c,
            450,
            rareComment ? "agent quantumflux comment detail" : matches ? "agent progress update" : "plain status update",
          ),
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
    for (let i = 0; i < 1500; i++) {
      const docId = randomUUID();
      const titleMatches = i % 10 === 0;
      const bodyMatches = i % 3 === 0;
      docBatch.push({
        id: docId,
        companyId,
        title: titleMatches ? `Agent spec ${i}` : `Design note ${i}`,
        latestBody: makeToastPayload(10000 + i, 550, bodyMatches ? "agent architecture notes" : "plain design notes"),
        createdByAgentId: agentId,
        updatedAt: new Date(baseMs + i * 60_000),
      });
      issueDocBatch.push({
        companyId,
        issueId: issueIds[i % 1200]!,
        documentId: docId,
        key: `spec-${i}`,
      });
    }
    for (let i = 0; i < docBatch.length; i += 200) {
      await db.insert(documents).values(docBatch.slice(i, i + 200));
      await db.insert(issueDocuments).values(issueDocBatch.slice(i, i + 200));
    }

    const assetBatch: Array<typeof assets.$inferInsert> = [];
    const attBatch: Array<typeof issueAttachments.$inferInsert> = [];
    const wpBatch: Array<typeof issueWorkProducts.$inferInsert> = [];
    for (let i = 0; i < 600; i++) {
      const assetId = randomUUID();
      const attId = randomUUID();
      assetBatch.push({
        id: assetId, companyId, provider: "local", objectKey: `obj-${i}`,
        contentType: "text/plain", byteSize: 100, sha256: `sha-${i}`,
        originalFilename: `agent-report-${i}.txt`, createdByAgentId: agentId,
      });
      attBatch.push({
        id: attId, companyId, issueId: issueIds[i]!, assetId, updatedAt: new Date(baseMs + i * 60_000),
      });
      wpBatch.push({
        companyId, issueId: issueIds[i]!, type: "artifact", provider: "paperclip",
        title: `Agent output ${i}`, status: "ready", summary: `Generated by agent ${i}`,
        metadata: i % 2 === 0 ? { attachmentId: attId } : {}, updatedAt: new Date(baseMs + i * 60_000),
      });
    }
    await db.insert(assets).values(assetBatch);
    await db.insert(issueAttachments).values(attBatch);
    await db.insert(issueWorkProducts).values(wpBatch);

    await db.execute(
      sql.raw("VACUUM ANALYZE issues, issue_comments, documents, issue_documents, issue_work_products, issue_attachments, assets, agents, projects"),
    );
  }, 180_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  it("benchmarks all /search and /issues search shapes", async () => {
    const searchSvc = companySearchService(db);
    const issuesSvc = issueService(db);

    async function bench(label: string, fn: () => Promise<unknown>) {
      await fn();
      const times: number[] = [];
      let count = 0;
      for (let r = 0; r < 3; r++) {
        const t0 = performance.now();
        const res = await fn();
        times.push(performance.now() - t0);
        if (Array.isArray(res)) count = res.length;
        else if (res && typeof res === "object" && "results" in res) count = (res as { results: unknown[] }).results.length;
      }
      times.sort((a, b) => a - b);
      console.log(`${label.padEnd(48)} median=${times[1]!.toFixed(1).padStart(7)}ms  min=${times[0]!.toFixed(1).padStart(7)}ms  rows=${count}`);
    }

    console.log("\n=== /search (companySearchService.search) ===");
    await bench("/search q='agent' scope=all", () => searchSvc.search(companyId, companySearchQuerySchema.parse({ q: "agent", scope: "all", limit: 20 })));
    await bench("/search q='agent' scope=issues", () => searchSvc.search(companyId, companySearchQuerySchema.parse({ q: "agent", scope: "issues", limit: 20 })));
    await bench("/search q='agent' scope=agents", () => searchSvc.search(companyId, companySearchQuerySchema.parse({ q: "agent", scope: "agents", limit: 20 })));
    await bench("/search q='agent' scope=projects", () => searchSvc.search(companyId, companySearchQuerySchema.parse({ q: "agent", scope: "projects", limit: 20 })));
    await bench("/search q='agent' scope=artifacts", () => searchSvc.search(companyId, companySearchQuerySchema.parse({ q: "agent", scope: "artifacts", limit: 20 })));
    await bench("/search q='quantumflux' scope=all", () => searchSvc.search(companyId, companySearchQuerySchema.parse({ q: "quantumflux", scope: "all", limit: 20 })));
    await bench("/search q='agent quantumflux' scope=all", () => searchSvc.search(companyId, companySearchQuerySchema.parse({ q: "agent quantumflux", scope: "all", limit: 20 })));
    await bench("/search q='agent workflow' scope=all", () => searchSvc.search(companyId, companySearchQuerySchema.parse({ q: "agent workflow", scope: "all", limit: 20 })));
    await bench("/search q='BNCH-42' scope=all", () => searchSvc.search(companyId, companySearchQuerySchema.parse({ q: "BNCH-42", scope: "all", limit: 20 })));
    await bench("/search q='workflwo' (fuzzy) scope=all", () => searchSvc.search(companyId, companySearchQuerySchema.parse({ q: "workflwo", scope: "all", limit: 20 })));
    await bench("/search q='nonexistentxyz123' scope=all", () => searchSvc.search(companyId, companySearchQuerySchema.parse({ q: "nonexistentxyz123", scope: "all", limit: 20 })));

    console.log("\n=== /issues (issueService.list, limit=100, index) ===");
    await bench("/issues q='agent' (broad)", () => issuesSvc.list(companyId, { ...listBase, q: "agent" }));
    await bench("/issues q='quantumflux' (selective)", () => issuesSvc.list(companyId, { ...listBase, q: "quantumflux" }));
    await bench("/issues q='agent quantumflux' (multi rare)", () => issuesSvc.list(companyId, { ...listBase, q: "agent quantumflux" }));
    await bench("/issues q='agent workflow' (multi broad)", () => issuesSvc.list(companyId, { ...listBase, q: "agent workflow" }));
    await bench("/issues q='BNCH-42' (exact ident)", () => issuesSvc.list(companyId, { ...listBase, q: "BNCH-42" }));
    await bench("/issues q='workflwo' (fuzzy)", () => issuesSvc.list(companyId, { ...listBase, q: "workflwo" }));
    await bench("/issues q='nonexistentxyz123' (0 hits)", () => issuesSvc.list(companyId, { ...listBase, q: "nonexistentxyz123" }));
    await bench("/issues q='agent' sort=created", () => issuesSvc.list(companyId, { ...listBase, q: "agent", sortField: "created" }));
    await bench("/issues q='quantumflux' sort=created", () => issuesSvc.list(companyId, { ...listBase, q: "quantumflux", sortField: "created" }));

    // Regression assertions proving the fast query paths are taken:
    // 1. Non-issue /search scopes skip taskSearchCtes completely.
    for (const scope of ["agents", "projects", "artifacts"] as const) {
      const cap = await captureClientQueries(db, () =>
        captureTransactionQueries(db, (txDb) =>
          companySearchService(txDb).search(companyId, companySearchQuerySchema.parse({ q: "agent", scope, limit: 20 })),
        ),
      );
      const allQueries = [...cap.queries, ...cap.result.queries];
      expect(allQueries.some((q) => q.query.includes("comment_masks AS MATERIALIZED"))).toBe(false);
      expect(cap.result.result.results.length).toBeGreaterThan(0);
    }

    // 2. Multi-token /search with a rare sibling token prunes via rare-token probe inside random_page_cost=2.0 tx.
    const multiCap = await captureClientQueries(db, () =>
      captureTransactionQueries(db, (txDb) =>
        companySearchService(txDb).search(companyId, companySearchQuerySchema.parse({ q: "agent quantumflux", scope: "all", limit: 20 })),
      ),
    );
    const multiTxQueries = multiCap.result.queries;
    expect(multiTxQueries.some((q) => /SET\s+LOCAL\s+random_page_cost/i.test(q.query))).toBe(true);
    expect(multiTxQueries.some((q) => q.query.includes("comment_masks AS MATERIALIZED") && q.query.includes("issues.id = ANY("))).toBe(true);
    expect(multiCap.result.result.countsByType.issue).toBe(3);
    expect(multiCap.result.result.countsByType.comment).toBe(4);

    // 3. Fuzzy /search and /issues set pg_trgm.word_similarity_threshold and use `<% issues.title` backed by GIN index.
    const fuzzyCap = await captureClientQueries(db, () =>
      captureTransactionQueries(db, (txDb) =>
        companySearchService(txDb).search(companyId, companySearchQuerySchema.parse({ q: "workflwo", scope: "issues", limit: 20 })),
      ),
    );
    expect(fuzzyCap.result.queries.some((q) => /SET\s+LOCAL\s+pg_trgm\.word_similarity_threshold/i.test(q.query))).toBe(true);
    const fuzzyMainQuery = fuzzyCap.result.queries.find((q) => q.query.includes("<% issues.title"));
    expect(fuzzyMainQuery).toBeDefined();
    expect(fuzzyCap.result.result.results).toHaveLength(20);

    // EXPLAIN (ANALYZE, BUFFERS) proof that GIN trigram index is used on fuzzy `<%` and rare-token probe.
    async function explainUsedIndexes(
      queryText: string,
      params: unknown[],
      settings: string[],
    ): Promise<Set<string>> {
      const used = new Set<string>();
      await db.$client.begin(async (tx) => {
        for (const stmt of settings) await tx.unsafe(stmt);
        const rows = await tx.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${queryText}`, params as never[]);
        const plan = (rows[0] as unknown as { "QUERY PLAN": Array<Record<string, unknown>> })["QUERY PLAN"][0]!;
        for (const node of flattenRawPlan(plan.Plan as Record<string, unknown>)) {
          if (typeof node["Index Name"] === "string") used.add(node["Index Name"]);
        }
      });
      return used;
    }

    const fuzzyIndexes = await explainUsedIndexes(
      fuzzyMainQuery!.query,
      fuzzyMainQuery!.params,
      ["SET LOCAL random_page_cost = 2.0", "SET LOCAL pg_trgm.word_similarity_threshold = 0.15"],
    );
    expect(fuzzyIndexes.has("issues_title_search_idx")).toBe(true);

    const rareProbeQuery = multiTxQueries.find((q) => q.query.includes("'dt'::text AS src"));
    expect(rareProbeQuery).toBeDefined();
    const rareProbeIndexes = await explainUsedIndexes(
      rareProbeQuery!.query,
      rareProbeQuery!.params,
      ["SET LOCAL random_page_cost = 2.0", "SET LOCAL cpu_tuple_cost = 0.5"],
    );
    expect(rareProbeIndexes.has("issues_title_search_idx")).toBe(true);
    expect(rareProbeIndexes.has("issue_comments_body_search_idx")).toBe(true);

    // 4. Selective /issues search runs inside random_page_cost=2.0 tx and prunes candidates via rare-token probe.
    const selectiveIssuesCap = await captureClientQueries(db, () =>
      captureTransactionQueries(db, (txDb) =>
        issueService(txDb).list(companyId, { ...listBase, q: "quantumflux" }),
      ),
    );
    expect(selectiveIssuesCap.result.queries.some((q) => /SET\s+LOCAL\s+random_page_cost/i.test(q.query))).toBe(true);
    expect(selectiveIssuesCap.result.queries.some((q) => q.query.includes("candidate_issue_docs AS MATERIALIZED") && q.query.includes("issues.id = ANY("))).toBe(true);
    expect(selectiveIssuesCap.result.result).toHaveLength(4);

    // 4b. 0-hit /issues search uses documents_latest_body_search_idx via 2-phase GIN probe (no full documents scan).
    const zeroHitCap = await captureClientQueries(db, () =>
      captureTransactionQueries(db, (txDb) =>
        issueService(txDb).list(companyId, { ...listBase, q: "nonexistentxyz123" }),
      ),
    );
    const zeroHitProbe = zeroHitCap.result.queries.find((q) => q.query.includes("non_toast_hits AS MATERIALIZED"));
    expect(zeroHitProbe).toBeDefined();
    const zeroHitProbeIndexes = await explainUsedIndexes(
      zeroHitProbe!.query,
      zeroHitProbe!.params,
      ["SET LOCAL random_page_cost = 2.0", "SET LOCAL cpu_tuple_cost = 0.5"],
    );
    expect(zeroHitProbeIndexes.has("documents_latest_body_search_idx")).toBe(true);
    expect(zeroHitCap.result.result).toHaveLength(0);

    // 4c. Fuzzy /search reuses issue_masks instead of detoasting issues.description on fuzzy_candidates.
    expect(fuzzyMainQuery!.query).toContain("FROM fuzzy_candidates fc");
    expect(fuzzyMainQuery!.query).toContain("FROM issue_masks GROUP BY id");

    // 4d. Punctuation-only queries do not count as usable word trigrams and do not raise cpu_tuple_cost.
    expect(hasUsableWordTrigram("!!!")).toBe(false);
    expect(hasUsableTrigramLiteral("%!!!%")).toBe(false);
    expect(hasUsableWordTrigram("abc")).toBe(true);
    expect(hasUsableTrigramLiteral("%abc%")).toBe(true);
    const punctCap = await captureClientQueries(db, () =>
      captureTransactionQueries(db, (txDb) =>
        companySearchService(txDb).search(companyId, companySearchQuerySchema.parse({ q: "!!!", scope: "all", limit: 20 })),
      ),
    );
    const punctQueries = [...punctCap.queries, ...punctCap.result.queries];
    expect(punctQueries.some((q) => /cpu_tuple_cost/i.test(q.query))).toBe(false);

    // 5. Statement metering proves overlapped enrichment wave on /search scope=issues and minimal queries on scope=agents.
    const meteredDb = createDb(connectionString, { maxConnections: 6 });
    const meter = meterDatabaseStatements(meteredDb, connectionString);
    try {
      await companySearchService(meteredDb).search(companyId, companySearchQuerySchema.parse({ q: "agent", scope: "agents", limit: 20 }));
      const beforeAgents = meter.read();
      await companySearchService(meteredDb).search(companyId, companySearchQuerySchema.parse({ q: "agent", scope: "agents", limit: 20 }));
      const afterAgents = meter.read();
      expect(afterAgents.statements - beforeAgents.statements).toBeLessThanOrEqual(3);
      expect(afterAgents.waits - beforeAgents.waits).toBeLessThanOrEqual(2);

      const beforeIssues = meter.read();
      await companySearchService(meteredDb).search(companyId, companySearchQuerySchema.parse({ q: "quantumflux", scope: "issues", limit: 20 }));
      const afterIssues = meter.read();
      // The company lookup runs beside one search transaction, then one
      // overlapped enrichment wave (snippets + externalConversationState +
      // blockerAttention) follows. The driver awaits BEGIN before it sends SET
      // TRANSACTION, so whether those two statements share the company
      // lookup's wait depends on timing: 6 waits when both overlap it, 8 when
      // the lookup returns first. The statement and transaction counts do not
      // depend on timing.
      expect(afterIssues.transactions - beforeIssues.transactions).toBe(1);
      expect(afterIssues.statements - beforeIssues.statements).toBeLessThanOrEqual(8);
      expect(afterIssues.waits - beforeIssues.waits).toBeLessThanOrEqual(8);
    } finally {
      meter.uninstall();
      await meteredDb.$client.end({ timeout: 1 });
    }
  }, 180_000);

  // These cases add rows to the shared fixture, so they run after the benchmark
  // and its query-plan checks. A retry of the benchmark then sees the same data.
  it("keeps company_id and comment token filters on small-company and busy-issue searches", async () => {
    // 4e. Small company alongside the 4,000-issue company keeps company_id inside document body scans.
    const attempt = ++fixtureAttempt;
    const smallPrefix = `TINY${attempt}`;
    const smallCompanyId = randomUUID();
    await db.insert(companies).values({ id: smallCompanyId, name: "Tiny Co", issuePrefix: smallPrefix });
    const smallAgentId = randomUUID();
    await db.insert(agents).values({
      id: smallAgentId, companyId: smallCompanyId, name: "Tiny Bot", role: "engineer", status: "idle", adapterType: "process",
    });
    const smallDocId = randomUUID();
    const smallIssueId = randomUUID();
    await db.insert(issues).values({
      id: smallIssueId, companyId: smallCompanyId, identifier: `${smallPrefix}-1`, title: "Tiny task", description: "plain",
      status: "todo", priority: "medium", assigneeAgentId: smallAgentId,
    });
    await db.insert(documents).values({
      id: smallDocId, companyId: smallCompanyId, title: "Tiny note", latestBody: "agent small body", createdByAgentId: smallAgentId,
    });
    await db.insert(issueDocuments).values({ companyId: smallCompanyId, issueId: smallIssueId, documentId: smallDocId, key: "tiny" });
    const smallProbeBroad = await probeBroadDocumentArtifactSearch(db, smallCompanyId, "%agent%", { agentAuthoredOnly: true });
    expect(smallProbeBroad).toBe(false);
    const smallSearchCap = await captureClientQueries(db, () =>
      captureTransactionQueries(db, (txDb) =>
        companySearchService(txDb).search(smallCompanyId, companySearchQuerySchema.parse({ q: "agent", scope: "all", limit: 20 })),
      ),
    );
    const smallSearchQueries = [...smallSearchCap.queries, ...smallSearchCap.result.queries];
    // No OFFSET 0 barrier strips company_id from the document body scan.
    expect(smallSearchQueries.some((q) => /\bOFFSET\s+0\b/i.test(q.query))).toBe(false);
    expect(smallSearchCap.result.result.countsByType.document).toBe(1);

    // 4f. Busy issue with a long comment history keeps comment_masks token-filtered (indexed) on rare queries.
    const busyIssueId = randomUUID();
    await db.insert(issues).values({
      id: busyIssueId, companyId, identifier: `BNCH-${99999 - attempt}`, title: "Busy ultrararethread issue",
      description: "plain", status: "todo", priority: "medium", assigneeAgentId: agentId, projectId,
    });
    const busyComments: Array<typeof issueComments.$inferInsert> = Array.from({ length: 250 }, (_, idx) => ({
      companyId,
      issueId: busyIssueId,
      authorAgentId: agentId,
      body: idx === 0 ? "agent ultrararethread hit" : makeToastPayload(90000 + idx, 100, "unrelated conversation noise"),
    }));
    await db.insert(issueComments).values(busyComments);
    const busyCap = await captureClientQueries(db, () =>
      captureTransactionQueries(db, (txDb) =>
        issueService(txDb).list(companyId, { ...listBase, q: "agent ultrararethread" }),
      ),
    );
    const busyMainQuery = busyCap.result.queries.find((q) => q.query.includes("comment_masks AS MATERIALIZED"));
    expect(busyMainQuery).toBeDefined();
    expect(busyMainQuery!.query).toContain("c.body ILIKE");
    expect(busyCap.result.result.some((row) => row.id === busyIssueId)).toBe(true);
  }, 60_000);
});
