import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  companies,
  createDb,
  documents,
  issueComments,
  issueDocuments,
  issues,
} from "@paperclipai/db";
import { companySearchQuerySchema } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { captureClientQueries, explainGenericPlanTree } from "./helpers/query-plan.js";
import { companySearchService } from "../services/company-search.js";
import {
  createSnippet,
  enrichIssueSnippets,
  matchTerms,
  type IssueSearchRow,
} from "../services/company-search-snippets.js";
import { parseTaskSearch } from "../services/task-search.js";

const externalDatabaseUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_COMPANY_SEARCH_TEST_DATABASE_URL");
const embeddedPostgresSupport = externalDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("enrichIssueSnippets optimization and parity", () => {
  let db!: ReturnType<typeof createDb>;
  let svc!: ReturnType<typeof companySearchService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    if (!externalDatabaseUrl) tempDb = await startEmbeddedPostgresTestDatabase("paperclip-company-search-snippets-");
    db = createDb(externalDatabaseUrl ?? tempDb!.connectionString, { maxConnections: 1 });
    if (externalDatabaseUrl) await db.execute(sql`TRUNCATE TABLE companies CASCADE`);
    svc = companySearchService(db);
    await db.execute(sql.raw("CREATE EXTENSION IF NOT EXISTS pg_trgm"));
  }, 20_000);

  afterEach(async () => {
    await db.delete(issueDocuments);
    await db.delete(documents);
    await db.delete(issueComments);
    await db.delete(issues);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompany() {
    const id = randomUUID();
    const issuePrefix = `S${id.replace(/-/g, "").slice(0, 5).toUpperCase()}`;
    await db.insert(companies).values({
      id,
      name: "Snippet Co",
      issuePrefix,
      issueCounter: 0,
    });
    return { id, issuePrefix };
  }

  async function seedIssue(companyId: string, prefix: string, num: number, title: string) {
    const id = randomUUID();
    await db.insert(issues).values({
      id,
      companyId,
      issueNumber: num,
      identifier: `${prefix}-${num}`,
      title,
      status: "todo",
      priority: "medium",
    });
    return id;
  }

  it("matches full-body createSnippet parity for long TOAST bodies, multi-byte UTF-8, code fences, images, and case-insensitive terms", async () => {
    const company = await seedCompany();
    const issueId = await seedIssue(company.id, company.issuePrefix, 1, "Unrelated task title");

    const leadingPadding = "Café naïve résumé 日本語テスト 🚀 ".repeat(350);
    const fencedBlock = "```ts\n" + "const padding = 1;\n".repeat(120) + "```\n";
    const trailingPadding = " trailing context words ".repeat(400);
    const longDocBody = `![hero](https://cdn.example.com/toast-hero.png)\n\n${leadingPadding}\n${fencedBlock}Intro around the ZEBRA_NEEDLE_MATCH token with café 🚀 details.${trailingPadding}`;

    const docId = randomUUID();
    await db.insert(documents).values({
      id: docId,
      companyId: company.id,
      title: "Architecture Spec",
      format: "markdown",
      latestBody: longDocBody,
      latestRevisionNumber: 1,
    });
    await db.insert(issueDocuments).values({
      id: randomUUID(),
      companyId: company.id,
      issueId,
      documentId: docId,
      key: "spec",
    });

    const queryText = "zebra_needle_match";
    const parsedSearch = parseTaskSearch(queryText);
    const baseRow: IssueSearchRow = {
      id: issueId,
      identifier: `${company.issuePrefix}-1`,
      title: "Unrelated task title",
      description: null,
      status: "todo",
      displayStatus: "todo",
      priority: "medium",
      assigneeAgentId: null,
      assigneeUserId: null,
      projectId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      score: 2000,
      matchedFields: ["document"],
      commentSnippet: null,
      commentId: null,
      documentSnippet: null,
      documentTitle: null,
      documentKey: null,
    };

    const enriched = await enrichIssueSnippets(db, company.id, [baseRow], parsedSearch);
    expect(enriched).toHaveLength(1);
    expect(enriched[0]!.documentSnippet).not.toBeNull();
    expect(enriched[0]!.documentSnippet!.length).toBeLessThan(longDocBody.length);
    expect(enriched[0]!.documentSnippet!.length).toBeLessThanOrEqual(4096);
    expect(enriched[0]!.documentPreviewImageUrl).toBe("https://cdn.example.com/toast-hero.png");

    const response = await svc.search(
      company.id,
      companySearchQuerySchema.parse({ q: queryText, scope: "all" }),
    );
    expect(response.results).toHaveLength(1);
    const result = response.results[0]!;
    const terms = matchTerms(parsedSearch.normalizedQuery, parsedSearch.tokens);
    const expectedSnippet = createSnippet(
      "document",
      "Architecture Spec",
      `Architecture Spec ${longDocBody}`,
      terms,
    );

    expect(result.matchedFields).toContain("document");
    expect(result.snippet).toBe(expectedSnippet?.text ?? null);
    expect(result.snippets[0]).toEqual(expectedSnippet);
    expect(result.previewImageUrl).toBe("https://cdn.example.com/toast-hero.png");
  });

  it("preserves comment vs document precedence when multi-token hits are far apart in a TOAST document", async () => {
    const company = await seedCompany();
    const issueId = await seedIssue(company.id, company.issuePrefix, 2, "Neutral task");

    const farApartDocBody = `${"alpha_token ".padEnd(50, "x")}${"filler word ".repeat(900)}omega_token end`;
    const docId = randomUUID();
    await db.insert(documents).values({
      id: docId,
      companyId: company.id,
      title: "Far Apart Doc",
      format: "markdown",
      latestBody: farApartDocBody,
      latestRevisionNumber: 1,
    });
    await db.insert(issueDocuments).values({
      id: randomUUID(),
      companyId: company.id,
      issueId,
      documentId: docId,
      key: "far-doc",
    });

    await db.insert(issueComments).values({
      id: randomUUID(),
      companyId: company.id,
      issueId,
      body: "Comment mentions only alpha_token once.",
    });

    const response = await svc.search(
      company.id,
      companySearchQuerySchema.parse({ q: "alpha_token omega_token", scope: "all" }),
    );

    expect(response.results).toHaveLength(1);
    const result = response.results[0]!;
    expect(result.snippets[0]?.field).toBe("document");
    expect(result.snippets[0]?.label).toBe("Far Apart Doc");
    expect(result.snippets[1]?.field).toBe("comment");
  });

  it("skips unneeded snippet queries, avoids LATERAL unnest rescans, and eliminates single-token body ILIKE in ORDER BY", async () => {
    const company = await seedCompany();
    const issueId = await seedIssue(company.id, company.issuePrefix, 3, "Plain task");

    await db.insert(issueComments).values({
      id: randomUUID(),
      companyId: company.id,
      issueId,
      body: "Focused comment containing quorum_marker for verification.",
    });

    const parsedSearch = parseTaskSearch("quorum_marker");
    const row: IssueSearchRow = {
      id: issueId,
      identifier: `${company.issuePrefix}-3`,
      title: "Plain task",
      description: null,
      status: "todo",
      displayStatus: "todo",
      priority: "medium",
      assigneeAgentId: null,
      assigneeUserId: null,
      projectId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      score: 2000,
      matchedFields: ["comment"],
      commentSnippet: null,
      commentId: null,
      documentSnippet: null,
      documentTitle: null,
      documentKey: null,
    };

    const { queries } = await captureClientQueries(db, () =>
      enrichIssueSnippets(db, company.id, [row], parsedSearch),
    );

    expect(queries).toHaveLength(1);
    const snippetSql = queries[0]!.query;
    expect(snippetSql).not.toMatch(/LEFT JOIN LATERAL/i);
    expect(snippetSql).not.toMatch(/unnest\(/i);
    expect(snippetSql).toMatch(/SELECT DISTINCT ON/i);
    const orderBySection = snippetSql.split(/ORDER BY/i)[1] ?? "";
    expect(orderBySection).not.toMatch(/ILIKE/i);

    const planTree = await explainGenericPlanTree(db, queries[0]!);
    const planText = JSON.stringify(planTree);
    expect(planText).toContain("Unique");
    expect(planText).not.toContain("Function Scan");
  });

  it("falls back to full body when a Markdown link URL hides a later visible match beyond the SQL window", async () => {
    const company = await seedCompany();
    const issueId = await seedIssue(company.id, company.issuePrefix, 4, "Neutral link task");

    const filler = "ordinary paragraph text without match ".repeat(140);
    const longDocBody = `See [docs](https://example.com/hidden_url_needle) first. ${filler}Visible hit for hidden_url_needle near the end.`;
    const docId = randomUUID();
    await db.insert(documents).values({
      id: docId,
      companyId: company.id,
      title: "Link Spec",
      format: "markdown",
      latestBody: longDocBody,
      latestRevisionNumber: 1,
    });
    await db.insert(issueDocuments).values({
      id: randomUUID(),
      companyId: company.id,
      issueId,
      documentId: docId,
      key: "link-spec",
    });

    const queryText = "hidden_url_needle";
    const parsedSearch = parseTaskSearch(queryText);
    const response = await svc.search(
      company.id,
      companySearchQuerySchema.parse({ q: queryText, scope: "all" }),
    );
    expect(response.results).toHaveLength(1);
    const result = response.results[0]!;
    const terms = matchTerms(parsedSearch.normalizedQuery, parsedSearch.tokens);
    const expectedSnippet = createSnippet(
      "document",
      "Link Spec",
      `Link Spec ${longDocBody}`,
      terms,
    );

    expect(result.snippet).toBe(expectedSnippet?.text ?? null);
    expect(result.snippets[0]).toEqual(expectedSnippet);
    expect(result.snippets[0]?.highlights.length).toBeGreaterThan(0);
  });

  it("preserves substring token coverage parity for short terms when ranking comment vs document evidence", async () => {
    const company = await seedCompany();
    const issueId = await seedIssue(company.id, company.issuePrefix, 5, "API rollout task");

    const docId = randomUUID();
    const longDocBody = `Deploy through Capistrano for release automation. ${"padding words ".repeat(350)}`;
    await db.insert(documents).values({
      id: docId,
      companyId: company.id,
      title: "Release Guide",
      format: "markdown",
      latestBody: longDocBody,
      latestRevisionNumber: 1,
    });
    await db.insert(issueDocuments).values({
      id: randomUUID(),
      companyId: company.id,
      issueId,
      documentId: docId,
      key: "deploy-doc",
    });

    await db.insert(issueComments).values({
      id: randomUUID(),
      companyId: company.id,
      issueId,
      body: "Deploy notes for the rollout.",
    });

    const response = await svc.search(
      company.id,
      companySearchQuerySchema.parse({ q: "api deploy", scope: "all" }),
    );
    expect(response.results).toHaveLength(1);
    const result = response.results[0]!;
    expect(result.snippets[0]?.field).toBe("document");
    expect(result.snippets[0]?.label).toBe("Release Guide");
    expect(result.href).toContain("#document-deploy-doc");
  });

  it("falls back to full body when a >1,024-char Markdown link URL crosses the left window boundary", async () => {
    const company = await seedCompany();
    const issueId = await seedIssue(company.id, company.issuePrefix, 6, "Clipped link boundary task");

    const urlPadding = "a".repeat(1200);
    const trailingProse = "regular prose context ".repeat(160);
    const longDocBody = `Leading intro before link. [label](https://example.com/${urlPadding}/clipped_url_token) ${trailingProse}Visible clipped_url_token occurrence in prose.`;
    const docId = randomUUID();
    await db.insert(documents).values({
      id: docId,
      companyId: company.id,
      title: "Clipped Link Doc",
      format: "markdown",
      latestBody: longDocBody,
      latestRevisionNumber: 1,
    });
    await db.insert(issueDocuments).values({
      id: randomUUID(),
      companyId: company.id,
      issueId,
      documentId: docId,
      key: "clipped-link",
    });

    const queryText = "clipped_url_token";
    const parsedSearch = parseTaskSearch(queryText);
    const response = await svc.search(
      company.id,
      companySearchQuerySchema.parse({ q: queryText, scope: "all" }),
    );
    expect(response.results).toHaveLength(1);
    const result = response.results[0]!;
    const terms = matchTerms(parsedSearch.normalizedQuery, parsedSearch.tokens);
    const expectedSnippet = createSnippet(
      "document",
      "Clipped Link Doc",
      `Clipped Link Doc ${longDocBody}`,
      terms,
    );

    expect(result.snippet).toBe(expectedSnippet?.text ?? null);
    expect(result.snippets[0]).toEqual(expectedSnippet);
  });

  it("falls back to full body when a >1,024-char whitespace and heading prefix collapses to <= 80 visible chars before the match", async () => {
    const company = await seedCompany();
    const issueId = await seedIssue(company.id, company.issuePrefix, 7, "Collapsed prefix task");

    const visibleLead = "Important earlier paragraph context that must appear in the 80-char prefix window before the collapsed spacing. ";
    const collapsedPrefix = `${"   \n###   ".repeat(140)}Short `;
    const trailing = " trailing prose words ".repeat(160);
    const longDocBody = `${visibleLead}${collapsedPrefix}collapsed_prefix_token found here.${trailing}`;
    const docId = randomUUID();
    await db.insert(documents).values({
      id: docId,
      companyId: company.id,
      title: "Collapsed Prefix Doc",
      format: "markdown",
      latestBody: longDocBody,
      latestRevisionNumber: 1,
    });
    await db.insert(issueDocuments).values({
      id: randomUUID(),
      companyId: company.id,
      issueId,
      documentId: docId,
      key: "collapsed-prefix",
    });

    const queryText = "collapsed_prefix_token";
    const parsedSearch = parseTaskSearch(queryText);
    const response = await svc.search(
      company.id,
      companySearchQuerySchema.parse({ q: queryText, scope: "all" }),
    );
    expect(response.results).toHaveLength(1);
    const result = response.results[0]!;
    const terms = matchTerms(parsedSearch.normalizedQuery, parsedSearch.tokens);
    const expectedSnippet = createSnippet(
      "document",
      "Collapsed Prefix Doc",
      `Collapsed Prefix Doc ${longDocBody}`,
      terms,
    );

    expect(result.snippet).toBe(expectedSnippet?.text ?? null);
    expect(result.snippets[0]).toEqual(expectedSnippet);
  });

  it("falls back to full body when a title-matched >4,096-char body collapses to < 240 visible chars inside the first 3,072 raw chars", async () => {
    const company = await seedCompany();
    const issueId = await seedIssue(company.id, company.issuePrefix, 8, "Title match collapse task");

    const heavyMarkdownLinks = `[x](https://example.com/${"p".repeat(150)}) `.repeat(24);
    const laterVisibleText = "Real readable summary text appearing after heavy markdown link syntax so the 240-character snippet stays full and accurate. ".repeat(10);
    const longDocBody = `${heavyMarkdownLinks}${laterVisibleText}`;
    const docId = randomUUID();
    await db.insert(documents).values({
      id: docId,
      companyId: company.id,
      title: "TitleMatchCollapseSpec",
      format: "markdown",
      latestBody: longDocBody,
      latestRevisionNumber: 1,
    });
    await db.insert(issueDocuments).values({
      id: randomUUID(),
      companyId: company.id,
      issueId,
      documentId: docId,
      key: "title-collapse",
    });

    const queryText = "titlematchcollapsespec";
    const parsedSearch = parseTaskSearch(queryText);
    const response = await svc.search(
      company.id,
      companySearchQuerySchema.parse({ q: queryText, scope: "all" }),
    );
    expect(response.results).toHaveLength(1);
    const result = response.results[0]!;
    const terms = matchTerms(parsedSearch.normalizedQuery, parsedSearch.tokens);
    const expectedSnippet = createSnippet(
      "document",
      "TitleMatchCollapseSpec",
      `TitleMatchCollapseSpec ${longDocBody}`,
      terms,
    );

    expect(result.snippet).toBe(expectedSnippet?.text ?? null);
    expect(result.snippets[0]).toEqual(expectedSnippet);
  });

  it("does not trigger full-body fallback for plain [TODO] or [1] brackets later in a >10KB right-truncated body", async () => {
    const company = await seedCompany();
    const issueId = await seedIssue(company.id, company.issuePrefix, 9, "Plain bracket task");

    const earlyHit = "Intro sentence with early_bracket_token right near the start of the document. ";
    const middlePadding = "ordinary prose filler words ".repeat(80);
    const tailPadding = "more trailing notes ".repeat(450);
    const longDocBody = `${earlyHit}${middlePadding}[TODO] follow up on item [1] later. ${tailPadding}`;
    expect(longDocBody.length).toBeGreaterThan(10_000);

    const docId = randomUUID();
    await db.insert(documents).values({
      id: docId,
      companyId: company.id,
      title: "Bracket Notes",
      format: "markdown",
      latestBody: longDocBody,
      latestRevisionNumber: 1,
    });
    await db.insert(issueDocuments).values({
      id: randomUUID(),
      companyId: company.id,
      issueId,
      documentId: docId,
      key: "bracket-notes",
    });

    const parsedSearch = parseTaskSearch("early_bracket_token");
    const row: IssueSearchRow = {
      id: issueId,
      identifier: `${company.issuePrefix}-9`,
      title: "Plain bracket task",
      description: null,
      status: "todo",
      displayStatus: "todo",
      priority: "medium",
      assigneeAgentId: null,
      assigneeUserId: null,
      projectId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      score: 2000,
      matchedFields: ["document"],
      commentSnippet: null,
      commentId: null,
      documentSnippet: null,
      documentTitle: null,
      documentKey: null,
    };

    const { result: enriched, queries } = await captureClientQueries(db, () =>
      enrichIssueSnippets(db, company.id, [row], parsedSearch),
    );

    expect(queries).toHaveLength(1);
    expect(enriched[0]!.documentSnippet).not.toBeNull();
    expect(enriched[0]!.documentSnippet!.length).toBeLessThanOrEqual(400);

    const terms = matchTerms(parsedSearch.normalizedQuery, parsedSearch.tokens);
    const actualSnippet = createSnippet(
      "document",
      "Bracket Notes",
      enriched[0]!.documentSnippet,
      terms,
      { preNormalized: true },
    );
    const expectedSnippet = createSnippet(
      "document",
      "Bracket Notes",
      `Bracket Notes ${longDocBody}`,
      terms,
    );
    expect(actualSnippet).toEqual(expectedSnippet);
  });

  it("falls back to full body when a parenthesized >1,024-char link destination crosses the left window boundary", async () => {
    const company = await seedCompany();
    const issueId = await seedIssue(company.id, company.issuePrefix, 10, "Parenthesized URL task");

    const urlPadding = "a".repeat(1100);
    const trailingProse = "regular prose context ".repeat(160);
    const longDocBody = `Leading intro before link. [docs](https://example.com/${urlPadding}/wiki_(bar)/paren_url_needle) ${trailingProse}Visible paren_url_needle in prose.`;
    const docId = randomUUID();
    await db.insert(documents).values({
      id: docId,
      companyId: company.id,
      title: "Paren URL Doc",
      format: "markdown",
      latestBody: longDocBody,
      latestRevisionNumber: 1,
    });
    await db.insert(issueDocuments).values({
      id: randomUUID(),
      companyId: company.id,
      issueId,
      documentId: docId,
      key: "paren-url",
    });

    const queryText = "paren_url_needle";
    const parsedSearch = parseTaskSearch(queryText);
    const response = await svc.search(
      company.id,
      companySearchQuerySchema.parse({ q: queryText, scope: "all" }),
    );
    expect(response.results).toHaveLength(1);
    const result = response.results[0]!;
    const terms = matchTerms(parsedSearch.normalizedQuery, parsedSearch.tokens);
    const expectedSnippet = createSnippet(
      "document",
      "Paren URL Doc",
      `Paren URL Doc ${longDocBody}`,
      terms,
    );

    expect(result.snippet).toBe(expectedSnippet?.text ?? null);
    expect(result.snippets[0]).toEqual(expectedSnippet);
  });

  it("preserves exact parity when raw offset ~3,072 lands between ] and (destination) of a Markdown link", async () => {
    const company = await seedCompany();
    const issueId = await seedIssue(company.id, company.issuePrefix, 11, "Split link boundary task");

    const prefix = "Early split_link_token hit in opening sentence. ";
    const padToBoundary = "x".repeat(3072 - prefix.length - "[label]".length);
    const longDocBody = `${prefix}${padToBoundary}[label](https://example.com/destination-tail) ${"trailing text ".repeat(150)}`;
    const docId = randomUUID();
    await db.insert(documents).values({
      id: docId,
      companyId: company.id,
      title: "Split Link Doc",
      format: "markdown",
      latestBody: longDocBody,
      latestRevisionNumber: 1,
    });
    await db.insert(issueDocuments).values({
      id: randomUUID(),
      companyId: company.id,
      issueId,
      documentId: docId,
      key: "split-link",
    });

    const queryText = "split_link_token";
    const parsedSearch = parseTaskSearch(queryText);
    const response = await svc.search(
      company.id,
      companySearchQuerySchema.parse({ q: queryText, scope: "all" }),
    );
    expect(response.results).toHaveLength(1);
    const result = response.results[0]!;
    const terms = matchTerms(parsedSearch.normalizedQuery, parsedSearch.tokens);
    const expectedSnippet = createSnippet(
      "document",
      "Split Link Doc",
      `Split Link Doc ${longDocBody}`,
      terms,
    );

    expect(result.snippet).toBe(expectedSnippet?.text ?? null);
    expect(result.snippets[0]).toEqual(expectedSnippet);
  });

  it("preserves exact parity when a >1,024-char single-backtick inline code span crosses the match prefix", async () => {
    const company = await seedCompany();
    const issueId = await seedIssue(company.id, company.issuePrefix, 12, "Long inline code span task");

    const longInlineCode = `\`${"code_segment_".repeat(120)}inline_span_token_here\``;
    const trailing = " trailing prose context ".repeat(180);
    const longDocBody = `Opening intro sentence. ${longInlineCode} after inline code.${trailing}`;
    const docId = randomUUID();
    await db.insert(documents).values({
      id: docId,
      companyId: company.id,
      title: "Inline Code Doc",
      format: "markdown",
      latestBody: longDocBody,
      latestRevisionNumber: 1,
    });
    await db.insert(issueDocuments).values({
      id: randomUUID(),
      companyId: company.id,
      issueId,
      documentId: docId,
      key: "inline-code",
    });

    const queryText = "inline_span_token_here";
    const parsedSearch = parseTaskSearch(queryText);
    const response = await svc.search(
      company.id,
      companySearchQuerySchema.parse({ q: queryText, scope: "all" }),
    );
    expect(response.results).toHaveLength(1);
    const result = response.results[0]!;
    const terms = matchTerms(parsedSearch.normalizedQuery, parsedSearch.tokens);
    const expectedSnippet = createSnippet(
      "document",
      "Inline Code Doc",
      `Inline Code Doc ${longDocBody}`,
      terms,
    );

    expect(result.snippet).toBe(expectedSnippet?.text ?? null);
    expect(result.snippets[0]).toEqual(expectedSnippet);
    expect(result.snippet).not.toContain("`");
  });

  it("matches JS Unicode whitespace handling under C locale for nbsp and ideographic spaces around Markdown markers", async () => {
    const company = await seedCompany();
    const issueId = await seedIssue(company.id, company.issuePrefix, 13, "Unicode whitespace task");

    const leading = `Intro\u00a0text\u202fwith\u3000spaces `.repeat(150);
    const trailing = `\u00a0trailing\u202fwords\u3000here `.repeat(150);
    const longDocBody = `![alt](\u00a0https://example.com/nbsp-img.png\u00a0)\u00a0${leading}Lead\u00a0##\u00a0unicode_ws_needle\u202f**\u3000tail${trailing}\u00a0`;
    const docId = randomUUID();
    await db.insert(documents).values({
      id: docId,
      companyId: company.id,
      title: "Unicode Whitespace Doc",
      format: "markdown",
      latestBody: longDocBody,
      latestRevisionNumber: 1,
    });
    await db.insert(issueDocuments).values({
      id: randomUUID(),
      companyId: company.id,
      issueId,
      documentId: docId,
      key: "unicode-ws",
    });

    const queryText = "unicode_ws_needle";
    const parsedSearch = parseTaskSearch(queryText);
    const response = await svc.search(
      company.id,
      companySearchQuerySchema.parse({ q: queryText, scope: "all" }),
    );
    expect(response.results).toHaveLength(1);
    const result = response.results[0]!;
    const terms = matchTerms(parsedSearch.normalizedQuery, parsedSearch.tokens);
    const expectedSnippet = createSnippet(
      "document",
      "Unicode Whitespace Doc",
      `Unicode Whitespace Doc ${longDocBody}`,
      terms,
    );

    expect(result.snippet).toBe(expectedSnippet?.text ?? null);
    expect(result.snippets[0]).toEqual(expectedSnippet);
    expect(result.previewImageUrl).toBe("https://example.com/nbsp-img.png");
    expect(result.snippet).not.toContain("##");
    expect(result.snippet).not.toContain("\u00a0");
  });
});
