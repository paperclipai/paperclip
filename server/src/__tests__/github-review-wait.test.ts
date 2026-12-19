import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, chatActions, chatConversations, chatEndpointResources, chatEndpoints, chatGitHubReviews,
  chatMessageLinks, companies, createDb, heartbeatRuns, issueComments, issues, runIdentityContexts, toolApplications,
  toolConnections, type Db } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { captureReviewWaitQueries, seedGitHubReviewWait, setGitHubReviewAssessment,
  type CapturedReviewWaitQuery } from "./helpers/github-review-wait.js";
import { captureClientQueries, explainGenericPlanTree } from "./helpers/query-plan.js";
import {
  hasPublishedGitHubReview,
  readInheritedGitHubReviewWait,
  readInheritedGitHubReviewWaits,
} from "../services/chat-channels/github/review-wait.js";
import { chatRunSourceMessageId, chatRunSourceMessageIds } from "../services/chat-channels/run-origin.js";
import { HttpError } from "../errors.js";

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
    // One recursive provenance read and one combined review+publication read,
    // for any number of runs.
    expect({ few: few.sql.length, many: many.sql.length }).toEqual({ few: 2, many: 2 });
    expect(many.sql.filter(text => /from "run_identity_contexts"/i.test(text))).toHaveLength(1);
    expect(many.sql.filter(text => /from "chat_message_links"/i.test(text))).toHaveLength(2);
    expect(many.sql.filter(text => /from "chat_actions"/i.test(text))).toHaveLength(1);
  });

  it("matches single-run provenance decisions across multi-hop chains, cycles, and requester changes in constant statements", async () => {
    const base = await seedGitHubReviewWait(db);
    const { companyId, agentId } = base;

    // 1. 3-hop board-comment + parent-context chain leading to a published GitHub review.
    const hop3 = await seedGitHubReviewWait(db, { companyId, agentId });
    const hop3MidRunId = randomUUID(), hop3LeafRunId = randomUUID();
    const hop3MidCommentId = randomUUID(), hop3LeafCommentId = randomUUID();
    const hop3MidCtxId = randomUUID(), hop3LeafCtxId = randomUUID();
    await db.insert(heartbeatRuns).values([
      { id: hop3MidRunId, companyId, agentId, nativeIssueId: hop3.issueId, responsibleUserId: "operator", activeIdentityContextId: hop3MidCtxId, status: "succeeded" },
      { id: hop3LeafRunId, companyId, agentId, nativeIssueId: hop3.issueId, responsibleUserId: "operator", activeIdentityContextId: hop3LeafCtxId, status: "succeeded" },
    ]);
    await db.insert(issueComments).values([
      { id: hop3MidCommentId, companyId, issueId: hop3.issueId, authorType: "user", authorUserId: "operator", body: "Follow-up 1" },
      { id: hop3LeafCommentId, companyId, issueId: hop3.issueId, authorType: "user", authorUserId: "operator", body: "Follow-up 2" },
    ]);
    await db.insert(runIdentityContexts).values([
      { id: hop3MidCtxId, companyId, runId: hop3MidRunId, revision: 1, responsibleUserId: "operator", messageId: hop3MidCommentId, parentContextId: hop3.activeIdentityContextId, cause: "board", correlationId: "hop3-mid", status: "accepted" },
      { id: hop3LeafCtxId, companyId, runId: hop3LeafRunId, revision: 1, responsibleUserId: "operator", messageId: hop3LeafCommentId, parentContextId: hop3MidCtxId, cause: "board", correlationId: "hop3-leaf", status: "accepted" },
    ]);
    const [hop3LeafRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, hop3LeafRunId));

    // 2. Legacy parent sourceRun with nativeIssueId = null falling back to contextSnapshot.issueId.
    const legacyParent = await seedGitHubReviewWait(db, { companyId, agentId });
    const legacySourceRunId = randomUUID(), legacyLeafRunId = randomUUID();
    const legacyOriginCtxId = randomUUID(), legacyLeafCtxId = randomUUID();
    await db.insert(heartbeatRuns).values([
      { id: legacySourceRunId, companyId, agentId, nativeIssueId: null, issueId: null, responsibleUserId: "operator", contextSnapshot: { issueId: legacyParent.issueId }, status: "succeeded" },
      { id: legacyLeafRunId, companyId, agentId, nativeIssueId: legacyParent.issueId, responsibleUserId: "operator", activeIdentityContextId: legacyLeafCtxId, status: "succeeded" },
    ]);
    await db.insert(runIdentityContexts).values([
      { id: legacyOriginCtxId, companyId, runId: legacySourceRunId, revision: 1, responsibleUserId: "operator", messageId: legacyParent.commentId, cause: "chat", correlationId: "legacy-origin", status: "accepted" },
      { id: legacyLeafCtxId, companyId, runId: legacyLeafRunId, revision: 1, responsibleUserId: "operator", messageId: null, parentContextId: legacyOriginCtxId, cause: "issue_tree_resumed", correlationId: "legacy-leaf", status: "accepted" },
    ]);
    const [legacyLeafRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, legacyLeafRunId));

    // 3. Cycle in parentContextId (must revoke without infinite recursion).
    const cycleRunId = randomUUID(), cycleCtxAId = randomUUID(), cycleCtxBId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: cycleRunId, companyId, agentId, nativeIssueId: base.issueId, responsibleUserId: "operator", activeIdentityContextId: cycleCtxAId, status: "succeeded" });
    await db.insert(runIdentityContexts).values([
      { id: cycleCtxAId, companyId, runId: cycleRunId, revision: 1, responsibleUserId: "operator", messageId: null, parentContextId: cycleCtxBId, cause: "test", correlationId: "cycle-a", status: "accepted" },
      { id: cycleCtxBId, companyId, runId: cycleRunId, revision: 2, responsibleUserId: "operator", messageId: null, parentContextId: cycleCtxAId, cause: "test", correlationId: "cycle-b", status: "accepted" },
    ]);
    const [cycleRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, cycleRunId));

    // 4. Changed requester after an accepted board message (returns null, not revoked)
    //    vs changed requester before any accepted message (revoked).
    const afterBoardRunId = randomUUID(), afterBoardCommentId = randomUUID(), afterBoardCtxId = randomUUID();
    const beforeMsgRunId = randomUUID(), beforeMsgCtxId = randomUUID();
    await db.insert(heartbeatRuns).values([
      { id: afterBoardRunId, companyId, agentId, nativeIssueId: hop3.issueId, responsibleUserId: "other-user", activeIdentityContextId: afterBoardCtxId, status: "succeeded" },
      { id: beforeMsgRunId, companyId, agentId, nativeIssueId: hop3.issueId, responsibleUserId: "other-user", activeIdentityContextId: beforeMsgCtxId, status: "succeeded" },
    ]);
    await db.insert(issueComments).values({ id: afterBoardCommentId, companyId, issueId: hop3.issueId, authorType: "user", authorUserId: "other-user", body: "Other requester" });
    await db.insert(runIdentityContexts).values([
      { id: afterBoardCtxId, companyId, runId: afterBoardRunId, revision: 1, responsibleUserId: "other-user", messageId: afterBoardCommentId, parentContextId: hop3.activeIdentityContextId, cause: "board", correlationId: "after-board", status: "accepted" },
      { id: beforeMsgCtxId, companyId, runId: beforeMsgRunId, revision: 1, responsibleUserId: "other-user", messageId: null, parentContextId: hop3.activeIdentityContextId, cause: "board", correlationId: "before-msg", status: "accepted" },
    ]);
    const [afterBoardRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, afterBoardRunId));
    const [beforeMsgRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, beforeMsgRunId));

    // 5. NULL responsibleUserId on null-message chain terminating cleanly (null)
    //    vs NULL responsibleUserId on board-message context (revoked).
    const nullUserCleanRunId = randomUUID(), nullUserCleanCtxId = randomUUID();
    const nullUserBoardRunId = randomUUID(), nullUserBoardCtxId = randomUUID();
    await db.insert(heartbeatRuns).values([
      { id: nullUserCleanRunId, companyId, agentId, nativeIssueId: hop3.issueId, responsibleUserId: null, activeIdentityContextId: nullUserCleanCtxId, status: "succeeded" },
      { id: nullUserBoardRunId, companyId, agentId, nativeIssueId: hop3.issueId, responsibleUserId: null, activeIdentityContextId: nullUserBoardCtxId, status: "succeeded" },
    ]);
    await db.insert(runIdentityContexts).values([
      { id: nullUserCleanCtxId, companyId, runId: nullUserCleanRunId, revision: 1, responsibleUserId: null, messageId: null, parentContextId: null, cause: "test", correlationId: "null-clean", status: "accepted" },
      { id: nullUserBoardCtxId, companyId, runId: nullUserBoardRunId, revision: 1, responsibleUserId: null, messageId: hop3MidCommentId, parentContextId: null, cause: "test", correlationId: "null-board", status: "accepted" },
    ]);
    const [nullUserCleanRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, nullUserCleanRunId));
    const [nullUserBoardRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, nullUserBoardRunId));

    // 6. Parent sourceRun bound to another task (revoked).
    const wrongTaskRunId = randomUUID(), wrongTaskCtxId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: wrongTaskRunId, companyId, agentId, nativeIssueId: base.issueId, responsibleUserId: "operator", activeIdentityContextId: wrongTaskCtxId, status: "succeeded" });
    await db.insert(runIdentityContexts).values({ id: wrongTaskCtxId, companyId, runId: wrongTaskRunId, revision: 1, responsibleUserId: "operator", messageId: null, parentContextId: hop3.activeIdentityContextId, cause: "test", correlationId: "wrong-task", status: "accepted" });
    const [wrongTaskRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, wrongTaskRunId));

    const runs = [
      hop3LeafRun!,
      legacyLeafRun!,
      cycleRun!,
      afterBoardRun!,
      beforeMsgRun!,
      nullUserCleanRun!,
      nullUserBoardRun!,
      wrongTaskRun!,
    ];
    const expected = [];
    for (const run of runs) expected.push(await readInheritedGitHubReviewWait(db, run));
    expect(expected.map(item => item?.kind ?? null)).toEqual([
      "published",
      "published",
      "revoked",
      null,
      "revoked",
      null,
      "revoked",
      "revoked",
    ]);

    const batch = await withStatements(db, () => readInheritedGitHubReviewWaits(db, runs));
    expect(batch.result).toEqual(expected);
    // Single recursive provenance statement + single combined review/publication statement,
    // regardless of 3-hop chains or cycles.
    expect(batch.sql).toHaveLength(2);

    // Direct parity between `chatRunSourceMessageIds` and `chatRunSourceMessageId`
    // across `provider`, `allowLegacyWakeComment`, and exact 403 messages.
    const legacyParentRunId = randomUUID();
    const legacyParentCtxId = randomUUID();
    const legacyChildRunId = randomUUID();
    const legacyChildCtxId = randomUUID();
    const boardClearsLegacyRunId = randomUUID();
    const boardClearsLegacyCtxId = randomUUID();
    const noCtxLegacyRunId = randomUUID();
    await db.insert(heartbeatRuns).values([
      {
        id: legacyParentRunId, companyId, agentId,
        nativeIssueId: hop3.issueId, responsibleUserId: "operator", status: "succeeded",
        contextSnapshot: { wakeCommentId: "legacy-parent-comment" },
      },
      {
        id: legacyChildRunId, companyId, agentId,
        nativeIssueId: hop3.issueId, responsibleUserId: "operator", status: "succeeded",
        contextSnapshot: {},
      },
      {
        id: boardClearsLegacyRunId, companyId, agentId,
        nativeIssueId: hop3.issueId, responsibleUserId: "operator", status: "succeeded",
        contextSnapshot: { wakeCommentId: "should-be-cleared-by-board-comment" },
      },
      {
        id: noCtxLegacyRunId, companyId, agentId,
        nativeIssueId: hop3.issueId, responsibleUserId: "operator", status: "succeeded",
        contextSnapshot: { wakeCommentId: "legacy-no-ctx-comment" },
      },
    ]);
    await db.insert(runIdentityContexts).values([
      {
        id: legacyParentCtxId, companyId, runId: legacyParentRunId,
        revision: 1, responsibleUserId: "operator", cause: "board", correlationId: "legacy-parent", status: "accepted",
      },
      {
        id: legacyChildCtxId, companyId, runId: legacyChildRunId,
        revision: 1, responsibleUserId: "operator", parentContextId: legacyParentCtxId, cause: "board", correlationId: "legacy-child", status: "accepted",
      },
      {
        id: boardClearsLegacyCtxId, companyId, runId: boardClearsLegacyRunId,
        revision: 1, responsibleUserId: "operator", messageId: hop3MidCommentId, cause: "board", correlationId: "board-clears-legacy", status: "accepted",
      },
    ]);
    await db.update(heartbeatRuns).set({ activeIdentityContextId: legacyChildCtxId }).where(eq(heartbeatRuns.id, legacyChildRunId));
    await db.update(heartbeatRuns).set({ activeIdentityContextId: boardClearsLegacyCtxId }).where(eq(heartbeatRuns.id, boardClearsLegacyRunId));
    const [legacyChildRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, legacyChildRunId));
    const [boardClearsLegacyRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, boardClearsLegacyRunId));
    const [noCtxLegacyRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, noCtxLegacyRunId));

    const allOriginRuns = [...runs, legacyChildRun!, boardClearsLegacyRun!, noCtxLegacyRun!];
    const normalizeOrigin = (value: { messageId: string | null } | { forbidden: HttpError }) =>
      "forbidden" in value ? { forbidden: value.forbidden.message } : value;
    const singleOrigin = async (
      run: typeof allOriginRuns[number],
      opts: Parameters<typeof chatRunSourceMessageIds>[2],
    ) => {
      try {
        return { messageId: await chatRunSourceMessageId(db, run, opts) };
      } catch (error) {
        if (error instanceof HttpError && error.status === 403) return { forbidden: error.message };
        throw error;
      }
    };

    for (const opts of [
      { provider: "github" as const },
      { provider: "github" as const, allowLegacyWakeComment: true },
      {},
      { allowLegacyWakeComment: true },
    ]) {
      const expectedOrigins = [];
      for (const run of allOriginRuns) expectedOrigins.push(await singleOrigin(run, opts));
      const batchedOrigins = await withStatements(db, () => chatRunSourceMessageIds(db, allOriginRuns, opts));
      expect(batchedOrigins.result.map(normalizeOrigin)).toEqual(expectedOrigins);
      expect(batchedOrigins.sql).toHaveLength(1);
    }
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

    // Generic prepared plan: chat_github_reviews_company_endpoint_issue_latest_idx
    // must satisfy latestGitHubReviewSubquery (ORDER BY created_at DESC, id DESC LIMIT 1)
    // without a Sort or Seq Scan on chat_github_reviews.
    const planConnectionString = process.env.PAPERCLIP_TEST_DATABASE_URL ?? temporary.connectionString;
    const planDb = createDb(planConnectionString, { maxConnections: 1 });
    try {
      const genericRun = await captureClientQueries(planDb, () => readInheritedGitHubReviewWaits(planDb, runs));
      expect(genericRun.result.map(wait => wait?.kind)).toEqual(runs.map(() => "published"));
      const genericReviewQ = genericRun.queries.find((q) => /from "chat_github_reviews"/i.test(q.query));
      expect(genericReviewQ).toBeDefined();
      const reviewTree = await explainGenericPlanTree(planDb, genericReviewQ!);
      let latestReviewAncestors: Record<string, unknown>[] | null = null;
      let hasReviewSeqScan = false;
      const walkReviewTree = (node: Record<string, unknown>, ancestors: Record<string, unknown>[]) => {
        if (node["Node Type"] === "Seq Scan" && node["Relation Name"] === "chat_github_reviews") {
          hasReviewSeqScan = true;
        }
        if (node["Index Name"] === "chat_github_reviews_company_endpoint_issue_latest_idx") {
          latestReviewAncestors = ancestors;
        }
        for (const child of (node.Plans as Array<Record<string, unknown>> | undefined) ?? []) {
          walkReviewTree(child, [...ancestors, node]);
        }
      };
      walkReviewTree(reviewTree, []);
      expect(latestReviewAncestors, `reviewTree: ${JSON.stringify(reviewTree)}`).not.toBeNull();
      expect(hasReviewSeqScan, `reviewTree: ${JSON.stringify(reviewTree)}`).toBe(false);
      // Walk up the real ancestor chain to the lateral `latest_github_review` Limit and
      // confirm no Sort or Incremental Sort sits between that Limit and the ordered index scan.
      const ancestors = latestReviewAncestors!;
      let nearestLimitIdx = -1;
      for (let i = ancestors.length - 1; i >= 0; i--) {
        if (ancestors[i]!["Node Type"] === "Limit") {
          nearestLimitIdx = i;
          break;
        }
      }
      expect(nearestLimitIdx, `ancestors: ${JSON.stringify(ancestors.map(a => a["Node Type"]))}`).toBeGreaterThanOrEqual(0);
      const innerNodes = ancestors.slice(nearestLimitIdx + 1).map(a => String(a["Node Type"] ?? ""));
      expect(
        innerNodes.filter(type => type === "Sort" || type === "Incremental Sort"),
        `innerNodes: ${JSON.stringify(innerNodes)}`,
      ).toEqual([]);
    } finally {
      await planDb.$client.end({ timeout: 1 });
    }
  });

  it("resolves single-run multi-hop provenance in one SQL statement with and without a preloaded context", async () => {
    const base = await seedGitHubReviewWait(db);
    const { companyId, agentId, issueId, commentId } = base;
    let parentCtxId = base.activeIdentityContextId!;
    let leafRunId = base.run.id;
    let leafCtxId = parentCtxId;

    for (let i = 0; i < 10; i += 1) {
      const runId = randomUUID();
      const ctxId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId,
        agentId,
        nativeIssueId: issueId,
        responsibleUserId: "operator",
        activeIdentityContextId: ctxId,
        status: "succeeded",
      });
      await db.insert(runIdentityContexts).values({
        id: ctxId,
        companyId,
        runId,
        revision: 1,
        responsibleUserId: "operator",
        messageId: null,
        parentContextId: parentCtxId,
        cause: "dispatch",
        correlationId: `single-hop-${i}`,
        status: "accepted",
      });
      parentCtxId = ctxId;
      leafRunId = runId;
      leafCtxId = ctxId;
    }

    const [leafRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, leafRunId));
    const [leafCtx] = await db.select().from(runIdentityContexts).where(eq(runIdentityContexts.id, leafCtxId));
    const [baseCtx] = await db.select().from(runIdentityContexts).where(eq(runIdentityContexts.id, base.activeIdentityContextId!));

    const withoutCtx = await withStatements(db, () => chatRunSourceMessageId(db, leafRun!, { provider: "github", allowLegacyWakeComment: true }));
    expect(withoutCtx.result).toBe(commentId);
    expect(withoutCtx.sql).toHaveLength(1);

    const withCtx = await withStatements(db, () => chatRunSourceMessageId(db, leafRun!, { context: leafCtx! }));
    expect(withCtx.result).toBe(commentId);
    expect(withCtx.sql).toHaveLength(1);

    const withCtxProvider = await withStatements(db, () => chatRunSourceMessageId(db, leafRun!, { context: leafCtx!, provider: "github" }));
    expect(withCtxProvider.result).toBe(commentId);
    expect(withCtxProvider.sql).toHaveLength(1);

    const withNullCtx = await withStatements(db, () => chatRunSourceMessageId(db, leafRun!, { context: null, provider: "github" }));
    expect(withNullCtx.result).toBe(commentId);
    expect(withNullCtx.sql).toHaveLength(1);

    const directHit = await withStatements(db, () => chatRunSourceMessageId(db, base.run, { context: baseCtx! }));
    expect(directHit.result).toBe(commentId);
    expect(directHit.sql).toHaveLength(0);

    const directHitProvider = await withStatements(db, () => chatRunSourceMessageId(db, base.run, { context: baseCtx!, provider: "github" }));
    expect(directHitProvider.result).toBe(commentId);
    expect(directHitProvider.sql).toHaveLength(1);

    const terminalLeaf = await withStatements(db, () => chatRunSourceMessageId(db, {
      ...leafRun!,
      contextSnapshot: { wakeCommentId: "legacy-wake-id" },
    }, {
      context: { ...leafCtx!, messageId: null, parentContextId: null },
      allowLegacyWakeComment: true,
    }));
    expect(terminalLeaf.result).toBe("legacy-wake-id");
    expect(terminalLeaf.sql).toHaveLength(0);

    const invalidContexts = [
      { ...leafCtx!, status: "pending" as const },
      { ...leafCtx!, responsibleUserId: "someone-else" },
      { ...leafCtx!, companyId: randomUUID() },
      { ...leafCtx!, runId: randomUUID() },
      { ...leafCtx!, id: randomUUID() },
    ];
    for (const invalidCtx of invalidContexts) {
      const captured = await withStatements(db, async () => {
        try {
          await chatRunSourceMessageId(db, leafRun!, { context: invalidCtx });
          return null;
        } catch (error) {
          return error;
        }
      });
      expect(captured.result).toBeInstanceOf(HttpError);
      expect((captured.result as HttpError).status).toBe(403);
      expect((captured.result as HttpError).message).toBe("Chat requester provenance changed");
      expect(captured.sql).toHaveLength(0);
    }

    const otherCompanyId = randomUUID();
    const crossCompanyParentCtxId = randomUUID();
    const crossCompanyRunId = randomUUID();
    const crossCompanyChildRunId = randomUUID();
    const crossCompanyChildCtxId = randomUUID();
    await db.insert(companies).values({ id: otherCompanyId, name: "Cross Company", issuePrefix: otherCompanyId });
    const otherAgentId = randomUUID();
    await db.insert(agents).values({ id: otherAgentId, companyId: otherCompanyId, name: "Other Agent", adapterType: "process" });
    await db.insert(heartbeatRuns).values([
      { id: crossCompanyRunId, companyId: otherCompanyId, agentId: otherAgentId, nativeIssueId: issueId, responsibleUserId: "operator", status: "succeeded" },
      { id: crossCompanyChildRunId, companyId, agentId, nativeIssueId: issueId, responsibleUserId: "operator", activeIdentityContextId: crossCompanyChildCtxId, status: "succeeded" },
    ]);
    await db.insert(runIdentityContexts).values([
      { id: crossCompanyParentCtxId, companyId: otherCompanyId, runId: crossCompanyRunId, revision: 1, responsibleUserId: "operator", messageId: commentId, cause: "chat", correlationId: "cross-parent", status: "accepted" },
      { id: crossCompanyChildCtxId, companyId, runId: crossCompanyChildRunId, revision: 1, responsibleUserId: "operator", messageId: null, parentContextId: crossCompanyParentCtxId, cause: "dispatch", correlationId: "cross-child", status: "accepted" },
    ]);
    const [crossChildRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, crossCompanyChildRunId));
    const [crossChildCtx] = await db.select().from(runIdentityContexts).where(eq(runIdentityContexts.id, crossCompanyChildCtxId));
    await expect(chatRunSourceMessageId(db, crossChildRun!, { context: crossChildCtx! })).rejects.toMatchObject({
      status: 403,
      message: "Chat requester provenance changed",
    });

    const pendingParentCtxId = randomUUID();
    const pendingParentRunId = randomUUID();
    const pendingChildRunId = randomUUID();
    const pendingChildCtxId = randomUUID();
    await db.insert(heartbeatRuns).values([
      { id: pendingParentRunId, companyId, agentId, nativeIssueId: issueId, responsibleUserId: "operator", status: "succeeded" },
      { id: pendingChildRunId, companyId, agentId, nativeIssueId: issueId, responsibleUserId: "operator", activeIdentityContextId: pendingChildCtxId, status: "succeeded" },
    ]);
    await db.insert(runIdentityContexts).values([
      { id: pendingParentCtxId, companyId, runId: pendingParentRunId, revision: 1, responsibleUserId: "operator", messageId: commentId, cause: "chat", correlationId: "pending-parent", status: "pending" },
      { id: pendingChildCtxId, companyId, runId: pendingChildRunId, revision: 1, responsibleUserId: "operator", messageId: null, parentContextId: pendingParentCtxId, cause: "dispatch", correlationId: "pending-child", status: "accepted" },
    ]);
    const [pendingChildRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, pendingChildRunId));
    const [pendingChildCtx] = await db.select().from(runIdentityContexts).where(eq(runIdentityContexts.id, pendingChildCtxId));
    await expect(chatRunSourceMessageId(db, pendingChildRun!, { context: pendingChildCtx! })).rejects.toMatchObject({
      status: 403,
      message: "Chat requester provenance changed",
    });

    const selfCycleRunId = randomUUID();
    const selfCycleCtxId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: selfCycleRunId,
      companyId,
      agentId,
      nativeIssueId: issueId,
      responsibleUserId: "operator",
      activeIdentityContextId: selfCycleCtxId,
      status: "succeeded",
    });
    await db.insert(runIdentityContexts).values({
      id: selfCycleCtxId,
      companyId,
      runId: selfCycleRunId,
      revision: 1,
      responsibleUserId: "operator",
      messageId: null,
      parentContextId: selfCycleCtxId,
      cause: "test",
      correlationId: "self-cycle",
      status: "accepted",
    });
    const [selfCycleRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, selfCycleRunId));
    const [selfCycleCtx] = await db.select().from(runIdentityContexts).where(eq(runIdentityContexts.id, selfCycleCtxId));
    await expect(chatRunSourceMessageId(db, selfCycleRun!, { context: selfCycleCtx! })).rejects.toMatchObject({
      status: 403,
      message: "Chat source provenance could not be verified",
    });
  });

  it("materializes endpoints and resources once and skips revoked probes under force_generic_plan", async () => {
    const first = await seedGitHubReviewWait(db);
    await db.$client.unsafe(
      `with apps as (
         select g, gen_random_uuid() as app_id, gen_random_uuid() as conn_id
         from generate_series(1, 80) g
       ),
       ins_apps as (
         insert into tool_applications (id, company_id, name, type)
         select app_id, $1::uuid, 'App ' || g, 'chat' from apps
       ),
       ins_conns as (
         insert into tool_connections (id, company_id, application_id, name, uid, transport, connection_purpose, enabled, status)
         select conn_id, $1::uuid, app_id, 'Conn ' || g, conn_id::text, 'chat_sdk', 'channel', true, 'active' from apps
       )
       insert into chat_endpoint_resources (company_id, endpoint_id, type, provider_resource_id, label, metadata)
       select $1::uuid, $2::uuid, 'repository', 'org/repo-' || g, 'org/repo-' || g, jsonb_build_object('providerRepositoryId', g::text)
       from generate_series(1, 120) g`,
      [first.companyId, first.endpointId],
    );
    await db.$client.unsafe(
      `with batch as (
         select g, gen_random_uuid() as issue_id, gen_random_uuid() as conv_id,
           gen_random_uuid() as comment_id, gen_random_uuid() as run_id,
           gen_random_uuid() as ctx_id, gen_random_uuid() as review_id
         from generate_series(1, 200) g
       ),
       ins_issues as (
         insert into issues (id, company_id, title, assignee_agent_id)
         select issue_id, $1::uuid, 'Batch ' || g, $2::uuid from batch
       ),
       ins_comments as (
         insert into issue_comments (id, company_id, issue_id, author_type, author_user_id, body)
         select comment_id, $1::uuid, issue_id, 'user', 'operator', 'Body ' || g from batch
       ),
       ins_convs as (
         insert into chat_conversations (id, company_id, endpoint_id, resource_id, issue_id, external_conversation_id, external_thread_id, external_label)
         select conv_id, $1::uuid, $3::uuid, $4::uuid, issue_id, 'synthetic/repository', 'github:synthetic/repository:' || (500 + g), 'Batch' from batch
       ),
       ins_runs as (
         insert into heartbeat_runs (id, company_id, agent_id, native_issue_id, responsible_user_id, active_identity_context_id, status)
         select run_id, $1::uuid, $2::uuid, issue_id, 'operator', ctx_id, 'succeeded' from batch
       ),
       ins_ctxs as (
         insert into run_identity_contexts (id, company_id, run_id, revision, responsible_user_id, message_id, cause, correlation_id, status)
         select ctx_id, $1::uuid, run_id, 1, 'operator', comment_id, 'chat', 'batch-' || g, 'accepted' from batch
       ),
       ins_reviews as (
         insert into chat_github_reviews (id, company_id, endpoint_id, issue_id, run_id, repository_id, repository, pull_number, head_sha, delivery_id, configuration_revision, state, policy_snapshot, event, assessment, created_at)
         select
           case when r = 2 then review_id else gen_random_uuid() end,
           $1::uuid, $3::uuid, issue_id, run_id, '42', 'synthetic/repository', 500 + g,
           repeat('b', 40), 'batch-del-' || g || '-' || r, 1,
           case when r = 2 and (g % 2 = 0) then 'queued' else 'completed' end,
           '{}'::jsonb, '{}'::jsonb,
           jsonb_build_object('reviewedCommit', repeat('b', 40), 'summary', repeat('x', 800)),
           now() + (r * interval '1 minute')
         from batch cross join generate_series(1, 2) r
       ),
       ins_links_in as (
         insert into chat_message_links (company_id, endpoint_id, conversation_id, comment_id, provider_message_id, direction)
         select $1::uuid, $3::uuid, conv_id, comment_id, 'batch-in-' || g, 'inbound' from batch
       ),
       ins_links_out as (
         insert into chat_message_links (company_id, endpoint_id, conversation_id, comment_id, provider_message_id, direction)
         select $1::uuid, $3::uuid, conv_id, null, 'batch-out-' || g || '-' || m, 'outbound'
         from batch cross join generate_series(1, 15) m
       )
       insert into chat_actions (company_id, endpoint_id, kind, provider_action_id, status)
       select $1::uuid, $3::uuid, 'github_review_publication',
         'github_publication:' || issue_id::text || ':assessment:' || encode(sha256(('"' || review_id::text || '"')::bytea), 'hex'),
         'processed'
       from batch`,
      [first.companyId, first.agentId, first.endpointId, first.resourceId],
    );
    await db.$client.unsafe(
      "analyze chat_endpoints, chat_endpoint_resources, chat_conversations, chat_message_links, chat_github_reviews, heartbeat_runs, tool_connections, chat_actions, run_identity_contexts",
    );

    const sampleRuns = await db.$client.unsafe(
      `select id, company_id as "companyId", agent_id as "agentId",
         responsible_user_id as "responsibleUserId",
         active_identity_context_id as "activeIdentityContextId",
         native_issue_id as "nativeIssueId",
         issue_id as "issueId",
         context_snapshot as "contextSnapshot"
       from heartbeat_runs
       where company_id = $1::uuid and active_identity_context_id is not null and id <> $2::uuid
       order by id
       limit 40`,
      [first.companyId, first.run.id],
    ) as unknown as Array<typeof first.run>;

    const expected = [];
    for (const run of sampleRuns) expected.push(await readInheritedGitHubReviewWait(db, run));
    const publishedCount = expected.filter(item => item?.kind === "published").length;
    const revokedCount = expected.filter(item => item?.kind === "revoked").length;
    expect(publishedCount).toBeGreaterThan(0);
    expect(revokedCount).toBeGreaterThan(0);

    const planConnectionString = process.env.PAPERCLIP_TEST_DATABASE_URL ?? temporary.connectionString;
    const planDb = createDb(planConnectionString, { maxConnections: 1 });
    try {
      const captured = await captureClientQueries(planDb, () => readInheritedGitHubReviewWaits(planDb, sampleRuns));
      expect(captured.result).toEqual(expected);
      const reviewQ = captured.queries.find((q) => /inherited_github_endpoints/i.test(q.query));
      expect(reviewQ).toBeDefined();
      const tree = await explainGenericPlanTree(planDb, reviewQ!);

      const nodes: Array<{
        type: string;
        relation?: string;
        index?: string;
        loops: number;
        searches: number;
      }> = [];
      const walk = (node: Record<string, unknown>) => {
        nodes.push({
          type: String(node["Node Type"] ?? ""),
          relation: typeof node["Relation Name"] === "string" ? node["Relation Name"] : undefined,
          index: typeof node["Index Name"] === "string" ? node["Index Name"] : undefined,
          loops: Number(node["Actual Loops"] ?? 0),
          searches: Number(node["Index Searches"] ?? 0),
        });
        for (const child of (node.Plans as Array<Record<string, unknown>> | undefined) ?? []) walk(child);
      };
      walk(tree);

      const toolConnNodes = nodes.filter(n => n.relation === "tool_connections");
      expect(toolConnNodes.length).toBeGreaterThan(0);
      for (const n of toolConnNodes) expect(n.loops).toBe(1);

      const resourceNodes = nodes.filter(n => n.relation === "chat_endpoint_resources");
      expect(resourceNodes.length).toBeGreaterThan(0);
      for (const n of resourceNodes) expect(n.loops).toBe(1);

      const linkNodes = nodes.filter(n => n.relation === "chat_message_links");
      expect(linkNodes.length).toBeGreaterThan(0);
      for (const n of linkNodes) expect(n.index).toBe("chat_message_links_company_comment_idx");

      const actionNodes = nodes.filter(n => n.relation === "chat_actions");
      expect(actionNodes.length).toBeGreaterThan(0);
      for (const n of actionNodes) expect(n.loops).toBe(publishedCount);

      const hasPublished = await captureClientQueries(planDb, () =>
        hasPublishedGitHubReview(planDb, {
          companyId: first.companyId,
          issueId: first.issueId,
          runId: first.reviewRunId,
        }));
      expect(hasPublished.result).toBe(true);
      expect(hasPublished.queries).toHaveLength(1);

      const missingPublished = await captureClientQueries(planDb, () =>
        hasPublishedGitHubReview(planDb, {
          companyId: first.companyId,
          issueId: first.issueId,
          runId: randomUUID(),
        }));
      expect(missingPublished.result).toBe(false);
      expect(missingPublished.queries).toHaveLength(1);
    } finally {
      await planDb.$client.end({ timeout: 1 });
    }
  });

  describe("a continued run whose ancestor carries another task's message", () => {
    async function fixture() {
      const [company] = await db.insert(companies).values({ name: "Channel continuation", issuePrefix: randomUUID().slice(0, 8) }).returning();
      const [agent] = await db.insert(agents).values({ companyId: company.id, name: "Channel agent", role: "general", adapterType: "codex_local" }).returning();
      const [issue] = await db.insert(issues).values({ companyId: company.id, title: "Channel task", assigneeAgentId: agent.id }).returning();
      const [source, continued] = await db.insert(heartbeatRuns).values([
        { companyId: company.id, agentId: agent.id, status: "succeeded", contextSnapshot: { issueId: issue.id }, responsibleUserId: "requester" },
        { companyId: company.id, agentId: agent.id, status: "running", nativeIssueId: issue.id, contextSnapshot: {}, responsibleUserId: "requester" },
      ]).returning();
      const messageId = randomUUID();
      const [origin] = await db.insert(runIdentityContexts).values({ companyId: company.id, runId: source.id, revision: 1, responsibleUserId: "requester", messageId, cause: "instruction", correlationId: "message" }).returning();
      const [context] = await db.insert(runIdentityContexts).values({ companyId: company.id, runId: continued.id, revision: 1, responsibleUserId: "requester", parentContextId: origin.id, cause: "monitor", correlationId: "dispatch" }).returning();
      const [run] = await db.update(heartbeatRuns).set({ activeIdentityContextId: context.id }).where(eq(heartbeatRuns.id, continued.id)).returning();
      return { company, agent, issue, source, run, origin, context, messageId };
    }

    it("withholds chat tools from a same-task continuation whose ancestor carries a comment of another task", async () => {
      const f = await fixture();
      const [other] = await db.insert(issues).values({ companyId: f.company.id, title: "Other task" }).returning();
      const [foreign] = await db.insert(issueComments).values({
        companyId: f.company.id, issueId: other.id, authorType: "user", authorUserId: "requester", body: "Cross-task comment",
      }).returning();
      await db.update(runIdentityContexts).set({ messageId: foreign.id }).where(eq(runIdentityContexts.id, f.origin.id));
      await expect(chatRunSourceMessageId(db, f.run, { provider: "github" })).resolves.toBeNull();
      await expect(chatRunSourceMessageId(db, f.run)).resolves.toBe(foreign.id);
    });

    it("withholds chat tools from a same-task continuation whose ancestor links to another task's chat", async () => {
      const f = await fixture();
      const other = await seedGitHubReviewWait(db, { companyId: f.company.id, agentId: f.agent.id });
      await db.update(runIdentityContexts).set({ messageId: other.commentId }).where(eq(runIdentityContexts.id, f.origin.id));
      const [run] = await db.update(heartbeatRuns)
        .set({ contextSnapshot: { wakeCommentId: f.messageId } })
        .where(eq(heartbeatRuns.id, f.run.id)).returning();
      await expect(chatRunSourceMessageId(db, run, { provider: "github" })).resolves.toBeNull();
      await expect(chatRunSourceMessageId(db, run, { provider: "github", allowLegacyWakeComment: true }))
        .resolves.toBe(f.messageId);
    });
  });
});
