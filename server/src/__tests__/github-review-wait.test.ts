import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, chatActions, chatConversations, chatEndpointResources, chatEndpoints, chatGitHubReviews,
  chatMessageLinks, companies, createDb, heartbeatRuns, issueComments, runIdentityContexts, toolApplications,
  toolConnections, type Db } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { captureReviewWaitQueries, seedGitHubReviewWait, setGitHubReviewAssessment,
  type CapturedReviewWaitQuery } from "./helpers/github-review-wait.js";
import { readInheritedGitHubReviewWait, readInheritedGitHubReviewWaits } from "../services/chat-channels/github/review-wait.js";

const reviewWaitChanges = ["disabled", "inactive", "review_state", "review_agent", "repository", "repository_id",
  "thread", "publication", "identity", "endpoint_agent", "company"] as const;

async function applyReviewWaitChange(db: Db, f: Awaited<ReturnType<typeof seedGitHubReviewWait>>,
  change: typeof reviewWaitChanges[number]) {
  if (change === "disabled") await db.update(toolConnections).set({ enabled: false }).where(eq(toolConnections.id, f.connectionId));
  if (change === "inactive") await db.update(toolConnections).set({ status: "disabled" }).where(eq(toolConnections.id, f.connectionId));
  if (change === "review_state") await db.update(chatGitHubReviews).set({ state: "queued" }).where(eq(chatGitHubReviews.id, f.reviewId));
  if (change === "review_agent" || change === "endpoint_agent") {
    const [other] = await db.insert(agents).values({ companyId: f.companyId, name: "Other", adapterType: "process" }).returning();
    if (change === "review_agent") await db.update(heartbeatRuns).set({ agentId: other!.id }).where(eq(heartbeatRuns.id, f.reviewRunId));
    else await db.update(chatEndpoints).set({ assignedAgentId: other!.id }).where(eq(chatEndpoints.id, f.endpointId));
  }
  if (change === "repository") await db.update(chatEndpointResources).set({ providerResourceId: "other/repository" }).where(eq(chatEndpointResources.id, f.resourceId));
  if (change === "repository_id") await db.update(chatEndpointResources).set({ metadata: { providerRepositoryId: "43" } }).where(eq(chatEndpointResources.id, f.resourceId));
  if (change === "thread") await db.update(chatConversations).set({ externalThreadId: "github:synthetic/repository:8" }).where(eq(chatConversations.id, f.conversationId));
  if (change === "publication") await db.update(chatActions).set({ status: "received" }).where(eq(chatActions.id, f.publicationId));
  if (change === "identity") await db.update(runIdentityContexts).set({ status: "rejected" }).where(eq(runIdentityContexts.id, f.activeIdentityContextId!));
  if (change === "company") {
    const otherCompanyId = randomUUID();
    await db.insert(companies).values({ id: otherCompanyId, name: "Other", issuePrefix: otherCompanyId });
    f.run = { ...f.run, companyId: otherCompanyId };
  }
}

/** Record the SQL text of every statement that the client sends. */
async function withStatements<T>(db: Db, read: () => Promise<T>) {
  const client = db.$client as unknown as { unsafe: (query: string, ...rest: unknown[]) => unknown };
  const unsafe = client.unsafe;
  const sql: string[] = [];
  const calls: CapturedReviewWaitQuery[] = [];
  client.unsafe = (query: string, ...rest: unknown[]) => {
    sql.push(query);
    calls.push({ sql: query, params: Array.isArray(rest[0]) ? rest[0] : [] });
    return unsafe.call(client, query, ...rest);
  };
  try { return { result: await read(), sql, calls }; } finally { client.unsafe = unsafe; }
}

describe("inherited GitHub review wait projection", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  beforeAll(async () => {
    if (process.env.PAPERCLIP_TEST_DATABASE_URL) {
      db = createDb(process.env.PAPERCLIP_TEST_DATABASE_URL);
    } else {
      temporary = await startEmbeddedPostgresTestDatabase("github-review-wait-");
      db = createDb(temporary.connectionString);
    }
  }, 30_000);
  afterAll(async () => { await db?.$client.end({ timeout: 0 }); await temporary?.cleanup(); });

  it("reads the typed commit without transferring the assessment document", async () => {
    const f = await seedGitHubReviewWait(db);
    const assessment = { reviewedCommit: f.headSha, summary: "Large summary ".repeat(600), findings: [{ body: "retained" }] };
    await setGitHubReviewAssessment(db, f.reviewId, assessment);
    const queries: CapturedReviewWaitQuery[] = [];
    expect(await readInheritedGitHubReviewWait(captureReviewWaitQueries(db, queries), f.run)).toMatchObject({
      kind: "published", reviewId: f.reviewId, headSha: f.headSha, context: { wakeCommentId: f.commentId },
    });
    const query = queries.find(query => query.sql.includes('join "chat_github_reviews"'))!;
    const rows = await db.$client.unsafe(query.sql, query.params as never[]).raw();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.reduce((bytes, value) => bytes + (value?.byteLength ?? 0), 0)).toBeLessThan(1_000);
    const [stored] = await db.select({ assessment: chatGitHubReviews.assessment }).from(chatGitHubReviews)
      .where(eq(chatGitHubReviews.id, f.reviewId));
    expect(stored!.assessment).toEqual(assessment);
  });

  it("preserves strict equality for malformed, missing, and valid JSON values", async () => {
    const f = await seedGitHubReviewWait(db);
    for (const assessment of [null, false, 123, f.headSha, [], [f.headSha], {}, { reviewedCommit: null },
      { reviewedCommit: 1 }, { reviewedCommit: true }, { reviewedCommit: [f.headSha] },
      { reviewedCommit: { value: f.headSha } }, { reviewedCommit: ` ${f.headSha}` },
      { reviewedCommit: "2".repeat(40) }, { reviewedCommit: f.headSha }]) {
      await setGitHubReviewAssessment(db, f.reviewId, assessment);
      const expected = (assessment as { reviewedCommit?: unknown } | null)?.reviewedCommit === f.headSha;
      expect((await readInheritedGitHubReviewWait(db, f.run))?.kind).toBe(expected ? "published" : "revoked");
      expect((await readInheritedGitHubReviewWaits(db, [f.run]))[0]?.kind).toBe(expected ? "published" : "revoked");
    }
    await db.$client.unsafe("UPDATE chat_github_reviews SET head_sha = '1', assessment = '{\"reviewedCommit\":1}' WHERE id = $1", [f.reviewId]);
    expect(await readInheritedGitHubReviewWait(db, f.run)).toEqual({ kind: "revoked" });
    expect(await readInheritedGitHubReviewWaits(db, [f.run])).toEqual([{ kind: "revoked" }]);
    await db.$client.unsafe("UPDATE chat_github_reviews SET assessment = NULL WHERE id = $1", [f.reviewId]);
    expect(await readInheritedGitHubReviewWait(db, f.run)).toEqual({ kind: "revoked" });
    expect(await readInheritedGitHubReviewWaits(db, [f.run])).toEqual([{ kind: "revoked" }]);
  });

  it.each(reviewWaitChanges)(
    "continues to reject a changed %s binding", async change => {
      const f = await seedGitHubReviewWait(db);
      expect((await readInheritedGitHubReviewWait(db, f.run))?.kind).toBe("published");
      await applyReviewWaitChange(db, f, change);
      expect((await readInheritedGitHubReviewWait(db, f.run))?.kind).not.toBe("published");
      expect((await readInheritedGitHubReviewWaits(db, [f.run]))[0]?.kind).not.toBe("published");
    },
  );

  it("reads the waits of many runs with one review read and the same results", async () => {
    const [companyId, agentId] = [randomUUID(), randomUUID()];
    await db.insert(companies).values({ id: companyId, name: "Batch", issuePrefix: companyId });
    await db.insert(agents).values({ id: agentId, companyId, name: "Reviewer", adapterType: "process" });
    const fixtures: Array<Awaited<ReturnType<typeof seedGitHubReviewWait>>> = [];
    for (const change of [null, ...reviewWaitChanges, "newer_head", "no_identity", "no_issue", null] as const) {
      const f = await seedGitHubReviewWait(db, change === "company" ? undefined : { companyId, agentId });
      if (change === "newer_head") {
        const [review] = await db.select().from(chatGitHubReviews).where(eq(chatGitHubReviews.id, f.reviewId));
        await db.insert(chatGitHubReviews).values({ ...review!, id: randomUUID(), deliveryId: randomUUID(),
          headSha: "2".repeat(40), state: "queued", createdAt: new Date(review!.createdAt.getTime() + 1_000) });
      } else if (change === "no_identity") f.run = { ...f.run, activeIdentityContextId: null };
      else if (change === "no_issue") f.run = { ...f.run, nativeIssueId: null };
      else if (change) await applyReviewWaitChange(db, f, change);
      fixtures.push(f);
    }
    // A run can be read twice in one pass.
    const [first] = fixtures;
    // The "company" wait moved its run to a third company; its own company
    // also has one published wait.
    const otherCompany = await seedGitHubReviewWait(db);
    const runs = [...fixtures.map(f => f.run), first!.run, otherCompany.run];
    const single = [];
    for (const run of runs) single.push(await readInheritedGitHubReviewWait(db, run));
    expect(single.filter(wait => wait?.kind === "published")).toHaveLength(4);
    // No identity, no task, and an endpoint of another agent have no inherited wait.
    expect(single.filter(wait => wait === null)).toHaveLength(3);
    expect(single.filter(wait => wait?.kind === "revoked")).toHaveLength(runs.length - 7);

    const { result, sql } = await withStatements(db, () => readInheritedGitHubReviewWaits(db, runs));
    expect(result).toEqual(single);
    // One review read and one publication read for each company with a source
    // comment, not one of each for every run.
    expect(sql.filter(text => /from "chat_github_reviews"/i.test(text))).toHaveLength(2);
    expect(sql.filter(text => /from "chat_actions"/i.test(text))).toHaveLength(2);
    expect(await readInheritedGitHubReviewWaits(db, [])).toEqual([]);
  });

  it("reads the waits of forty runs with the statements of four runs", async () => {
    const first = await seedGitHubReviewWait(db);
    const runs = [first.run];
    while (runs.length < 40) runs.push((await seedGitHubReviewWait(db, { companyId: first.companyId, agentId: first.agentId })).run);
    const few = await withStatements(db, () => readInheritedGitHubReviewWaits(db, runs.slice(0, 4)));
    const many = await withStatements(db, () => readInheritedGitHubReviewWaits(db, runs));
    expect(many.result.map(wait => wait?.kind)).toEqual(runs.map(() => "published"));
    expect(many.result.slice(0, 4)).toEqual(few.result);
    // The requester lineage, the source message link, the reviews and the
    // publications: one statement each, for any number of runs.
    expect({ few: few.sql.length, many: many.sql.length }).toEqual({ few: 4, many: 4 });
    expect(many.sql.filter(text => /from "run_identity_contexts"/i.test(text))).toHaveLength(1);
    expect(many.sql.filter(text => /from "chat_message_links"/i.test(text))).toHaveLength(2);
  });

  it("binds each call afresh while reusing the compiled query", async () => {
    const first = await seedGitHubReviewWait(db), second = await seedGitHubReviewWait(db);
    const queries: CapturedReviewWaitQuery[] = [];
    const captured = captureReviewWaitQueries(db, queries);
    for (const f of [first, second, first]) {
      expect(await readInheritedGitHubReviewWait(captured, f.run)).toMatchObject({ reviewId: f.reviewId });
    }
    const joined = queries.filter(query => query.sql.includes('join "chat_github_reviews"'));
    expect(joined).toHaveLength(3);
    expect(joined[0]).toEqual(joined[2]);
    expect(joined[0]!.sql).toBe(joined[1]!.sql);
    expect(joined[0]!.params).not.toEqual(joined[1]!.params);
  });

  it("keeps transaction and savepoint reads on their own sessions", async () => {
    const f = await seedGitHubReviewWait(db);
    expect((await readInheritedGitHubReviewWait(db, f.run))?.kind).toBe("published");
    await expect(db.transaction(async tx => {
      const scoped = tx as unknown as Db;
      await tx.update(toolConnections).set({ enabled: false }).where(eq(toolConnections.id, f.connectionId));
      expect(await readInheritedGitHubReviewWait(scoped, f.run)).toEqual({ kind: "revoked" });
      await expect(tx.transaction(async savepoint => {
        await savepoint.update(toolConnections).set({ enabled: true }).where(eq(toolConnections.id, f.connectionId));
        expect((await readInheritedGitHubReviewWait(savepoint as unknown as Db, f.run))?.kind).toBe("published");
        throw new Error("rollback savepoint");
      })).rejects.toThrow("rollback savepoint");
      expect(await readInheritedGitHubReviewWait(scoped, f.run)).toEqual({ kind: "revoked" });
      throw new Error("rollback transaction");
    })).rejects.toThrow("rollback transaction");
    expect((await readInheritedGitHubReviewWait(db, f.run))?.kind).toBe("published");
  });

  it("does not reuse an older completed review when a newer head is queued", async () => {
    const f = await seedGitHubReviewWait(db);
    expect((await readInheritedGitHubReviewWait(db, f.run))?.kind).toBe("published");
    const [review] = await db.select().from(chatGitHubReviews).where(eq(chatGitHubReviews.id, f.reviewId));
    await db.insert(chatGitHubReviews).values({ ...review!, id: randomUUID(), deliveryId: randomUUID(),
      headSha: "2".repeat(40), state: "queued", createdAt: new Date(review!.createdAt.getTime() + 1_000) });
    expect(await readInheritedGitHubReviewWait(db, f.run)).toEqual({ kind: "revoked" });
    expect(await readInheritedGitHubReviewWait(db, { ...f.run, nativeIssueId: null })).toBeNull();
    expect(await readInheritedGitHubReviewWait(db, { ...f.run, activeIdentityContextId: null })).toBeNull();
  });

  it("matches only exact (comment, issue, agent) tuples and binds links to the conversation endpoint", async () => {
    const first = await seedGitHubReviewWait(db);
    const secondAgentId = randomUUID(), secondAppId = randomUUID(), secondConnId = randomUUID();
    const secondEndpointId = randomUUID(), secondResourceId = randomUUID(), secondConversationId = randomUUID();
    const secondCommentId = randomUUID(), secondReviewRunId = randomUUID(), secondReviewId = randomUUID();
    await db.insert(agents).values({ id: secondAgentId, companyId: first.companyId, name: "Second", adapterType: "process" });
    await db.insert(toolApplications).values({ id: secondAppId, companyId: first.companyId, name: "GitHub B", type: "chat" });
    await db.insert(toolConnections).values({ id: secondConnId, companyId: first.companyId, applicationId: secondAppId,
      name: "GitHub B", uid: secondConnId, transport: "chat_sdk", connectionPurpose: "channel", enabled: true, status: "active" });
    await db.insert(chatEndpoints).values({ id: secondEndpointId, companyId: first.companyId, connectionId: secondConnId,
      provider: "github", publicId: secondEndpointId, assignedAgentId: secondAgentId });
    await db.insert(chatEndpointResources).values({ id: secondResourceId, companyId: first.companyId, endpointId: secondEndpointId,
      type: "repository", providerResourceId: "synthetic/repository", label: "synthetic/repository",
      metadata: { providerRepositoryId: "42" } });
    await db.insert(chatConversations).values({ id: secondConversationId, companyId: first.companyId,
      endpointId: secondEndpointId, resourceId: secondResourceId, issueId: first.issueId,
      externalConversationId: "synthetic/repository", externalThreadId: "github:synthetic/repository:7", externalLabel: "Review" });
    await db.insert(issueComments).values({ id: secondCommentId, companyId: first.companyId, issueId: first.issueId,
      authorUserId: "operator", body: "Second review" });
    await db.insert(chatMessageLinks).values({ companyId: first.companyId, endpointId: secondEndpointId,
      conversationId: secondConversationId, commentId: secondCommentId, providerMessageId: secondCommentId, direction: "inbound" });
    await db.insert(heartbeatRuns).values({ id: secondReviewRunId, companyId: first.companyId, agentId: secondAgentId,
      nativeIssueId: first.issueId, status: "succeeded" });
    const [firstReview] = await db.select().from(chatGitHubReviews).where(eq(chatGitHubReviews.id, first.reviewId));
    await db.insert(chatGitHubReviews).values({ ...firstReview!, id: secondReviewId, endpointId: secondEndpointId,
      runId: secondReviewRunId, deliveryId: secondReviewId });

    const crossRunAId = randomUUID(), crossCtxAId = randomUUID(), crossRunBId = randomUUID(), crossCtxBId = randomUUID();
    await db.insert(heartbeatRuns).values([
      { id: crossRunAId, companyId: first.companyId, agentId: secondAgentId, nativeIssueId: first.issueId,
        responsibleUserId: "operator", activeIdentityContextId: crossCtxAId },
      { id: crossRunBId, companyId: first.companyId, agentId: first.agentId, nativeIssueId: first.issueId,
        responsibleUserId: "operator", activeIdentityContextId: crossCtxBId },
    ]);
    await db.insert(runIdentityContexts).values([
      { id: crossCtxAId, companyId: first.companyId, runId: crossRunAId, revision: 1,
        responsibleUserId: "operator", messageId: first.commentId, cause: "test", correlationId: "test", status: "accepted" },
      { id: crossCtxBId, companyId: first.companyId, runId: crossRunBId, revision: 1,
        responsibleUserId: "operator", messageId: secondCommentId, cause: "test", correlationId: "test", status: "accepted" },
    ]);
    const [crossRunA] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, crossRunAId));
    const [crossRunB] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, crossRunBId));

    expect(await readInheritedGitHubReviewWait(db, crossRunA!)).toBeNull();
    expect(await readInheritedGitHubReviewWait(db, crossRunB!)).toBeNull();
    const crossBatch = await withStatements(db, () => readInheritedGitHubReviewWaits(db, [crossRunA!, crossRunB!]));
    expect(crossBatch.result).toEqual([null, null]);
    const reviewCall = crossBatch.calls.find(call => /from "chat_github_reviews"/i.test(call.sql))!;
    expect(reviewCall).toBeTruthy();
    const rawCrossRows = await db.$client.unsafe(reviewCall.sql, reviewCall.params as never[]);
    expect(rawCrossRows).toHaveLength(0);

    await db.update(chatMessageLinks).set({ endpointId: secondEndpointId })
      .where(and(eq(chatMessageLinks.companyId, first.companyId), eq(chatMessageLinks.commentId, first.commentId)));
    expect(await readInheritedGitHubReviewWait(db, first.run)).toBeNull();
    expect(await readInheritedGitHubReviewWaits(db, [first.run])).toEqual([null]);
  });

  it("avoids skip-scanning chat_message_links and joins heartbeat_runs only for the latest review per key", async () => {
    const first = await seedGitHubReviewWait(db);
    const fixtures = [first];
    while (fixtures.length < 24) {
      fixtures.push(await seedGitHubReviewWait(db, { companyId: first.companyId, agentId: first.agentId }));
    }
    const largeAssessment = { reviewedCommit: first.headSha, summary: "Large summary ".repeat(400), findings: [] };
    for (const f of fixtures) {
      await setGitHubReviewAssessment(db, f.reviewId, largeAssessment);
      const [review] = await db.select().from(chatGitHubReviews).where(eq(chatGitHubReviews.id, f.reviewId));
      const olderRuns = Array.from({ length: 3 }, () => randomUUID());
      await db.insert(heartbeatRuns).values(olderRuns.map(id => ({
        id, companyId: f.companyId, agentId: f.agentId, nativeIssueId: f.issueId, status: "succeeded",
      })));
      await db.insert(chatGitHubReviews).values(olderRuns.map((runId, idx) => ({
        ...review!, id: randomUUID(), deliveryId: randomUUID(), runId,
        createdAt: new Date(review!.createdAt.getTime() - (idx + 1) * 60_000),
      })));
      await db.insert(chatMessageLinks).values(Array.from({ length: 20 }, (_, idx) => ({
        companyId: f.companyId, endpointId: f.endpointId, conversationId: f.conversationId,
        commentId: null, providerMessageId: `out-${f.conversationId}-${idx}`, direction: "outbound" as const,
      })));
    }
    await db.$client.unsafe(
      `with eps as (
         select g, gen_random_uuid() as company_id, gen_random_uuid() as endpoint_id,
           gen_random_uuid() as app_id, gen_random_uuid() as conn_id, gen_random_uuid() as agent_id,
           gen_random_uuid() as conv_id, gen_random_uuid() as issue_id
         from generate_series(1, 40) g
       ),
       ins_co as (
         insert into companies (id, name, issue_prefix)
         select company_id, 'Noise ' || g, company_id::text from eps
       ),
       ins_ag as (
         insert into agents (id, company_id, name, adapter_type)
         select agent_id, company_id, 'Noise', 'process' from eps
       ),
       ins_app as (
         insert into tool_applications (id, company_id, name, type)
         select app_id, company_id, 'Slack', 'chat' from eps
       ),
       ins_conn as (
         insert into tool_connections (id, company_id, application_id, name, uid, transport, connection_purpose, enabled, status)
         select conn_id, company_id, app_id, 'Slack', conn_id::text, 'chat_sdk', 'channel', true, 'active' from eps
       ),
       ins_ep as (
         insert into chat_endpoints (id, company_id, connection_id, provider, public_id, assigned_agent_id, status)
         select endpoint_id, company_id, conn_id, 'slack', endpoint_id::text, agent_id, 'active' from eps
       ),
       ins_issue as (
         insert into issues (id, company_id, title, assignee_agent_id)
         select issue_id, company_id, 'Noise', agent_id from eps
       ),
       ins_conv as (
         insert into chat_conversations (id, company_id, endpoint_id, issue_id, external_conversation_id, external_thread_id, external_label)
         select conv_id, company_id, endpoint_id, issue_id, 'ch', 't-' || g, 'Noise' from eps
       )
       insert into chat_message_links (company_id, endpoint_id, conversation_id, comment_id, provider_message_id, direction)
       select eps.company_id, eps.endpoint_id, eps.conv_id, null, 'noise-' || m, 'outbound'
       from eps cross join generate_series(1, 150) m`,
    );
    await db.$client.unsafe(
      "analyze chat_endpoints, chat_endpoint_resources, chat_conversations, chat_message_links, chat_github_reviews, heartbeat_runs, tool_connections",
    );

    const runs = fixtures.map(f => f.run);
    const { result, calls } = await withStatements(db, () => readInheritedGitHubReviewWaits(db, runs));
    expect(result.map(wait => wait?.kind)).toEqual(runs.map(() => "published"));
    const reviewCall = calls.find(call => /from "chat_github_reviews"/i.test(call.sql))!;
    expect(reviewCall).toBeTruthy();

    const rawRows = await db.$client.unsafe(reviewCall.sql, reviewCall.params as never[]).raw();
    expect(rawRows).toHaveLength(runs.length);
    for (const row of rawRows) {
      expect(row.reduce((bytes, value) => bytes + (value?.byteLength ?? 0), 0)).toBeLessThan(1_000);
    }

    const [plan] = await db.$client.begin(async sql => {
      await sql.unsafe("set local enable_seqscan = off");
      const [row] = await sql.unsafe(
        `explain (analyze, buffers, format json) ${reviewCall.sql}`,
        reviewCall.params as never[],
      );
      return row!["QUERY PLAN"] as Array<{ Plan: Record<string, unknown> }>;
    });
    const linkIndexScans: Array<{ indexName: string; indexCond: string }> = [];
    const heartbeatScans: Array<{ actualLoops: number }> = [];
    const collectBitmapIndexes = (node: Record<string, unknown>) => {
      if (node["Node Type"] === "Bitmap Index Scan") {
        linkIndexScans.push({ indexName: String(node["Index Name"] ?? ""), indexCond: String(node["Index Cond"] ?? "") });
      }
      for (const child of (node.Plans as Array<Record<string, unknown>> | undefined) ?? []) collectBitmapIndexes(child);
    };
    const walk = (node: Record<string, unknown>) => {
      const children = (node.Plans as Array<Record<string, unknown>> | undefined) ?? [];
      if (node["Relation Name"] === "chat_message_links") {
        if (node["Node Type"] === "Bitmap Heap Scan") collectBitmapIndexes(node);
        else linkIndexScans.push({ indexName: String(node["Index Name"] ?? ""), indexCond: String(node["Index Cond"] ?? "") });
      }
      if (node["Relation Name"] === "heartbeat_runs") {
        heartbeatScans.push({ actualLoops: Number(node["Actual Loops"] ?? 0) });
      }
      for (const child of children) walk(child);
    };
    walk(plan!.Plan);
    expect(linkIndexScans.length).toBeGreaterThan(0);
    for (const { indexName, indexCond } of linkIndexScans) {
      expect(
        indexName === "chat_message_links_company_comment_idx" ||
        (indexName === "chat_message_links_provider_message_uq" &&
          indexCond.includes("endpoint_id") && indexCond.includes("conversation_id")),
      ).toBe(true);
    }
    expect(heartbeatScans.length).toBeGreaterThan(0);
    for (const scan of heartbeatScans) {
      expect(scan.actualLoops).toBeLessThanOrEqual(runs.length);
    }
  });
});
