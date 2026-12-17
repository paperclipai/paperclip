import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, chatActions, chatGitHubReviews, chatMessageLinks, createDb, heartbeatRuns, type Db } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { captureReviewWaitQueries, seedGitHubReviewCheck, seedGitHubReviewWait,
  type CapturedReviewWaitQuery } from "./helpers/github-review-wait.js";
import { githubReviewCheckState } from "../services/chat-channels/github/review-check-state.js";
import { readInheritedGitHubReviewWait } from "../services/chat-channels/github/review-wait.js";

describe("GitHub review lookups by source comment and delivery", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  beforeAll(async () => {
    if (process.env.PAPERCLIP_TEST_DATABASE_URL) {
      db = createDb(process.env.PAPERCLIP_TEST_DATABASE_URL);
    } else {
      temporary = await startEmbeddedPostgresTestDatabase("github-review-check-state-");
      db = createDb(temporary.connectionString);
    }
  }, 30_000);
  afterAll(async () => { await db?.$client.end({ timeout: 0 }); await temporary?.cleanup(); });

  it("finds only the newest same-agent run woken by the delivery's comment", async () => {
    const f = await seedGitHubReviewCheck(db);
    const other = await seedGitHubReviewWait(db);
    const otherAgentId = randomUUID(), at = (seconds: number) => new Date(Date.now() + seconds * 1_000);
    await db.insert(agents).values({ id: otherAgentId, companyId: f.companyId, name: "Other", adapterType: "process" });
    // A delivery link without a comment cannot select a run.
    await db.insert(chatMessageLinks).values({ companyId: f.companyId, endpointId: f.endpointId,
      conversationId: f.conversationId, deliveryId: f.chatDeliveryId, providerMessageId: "outbound-reply", direction: "outbound" });
    await db.insert(heartbeatRuns).values([
      // Same comment, but another agent or company: never the review's run.
      { companyId: f.companyId, agentId: otherAgentId, status: "succeeded", createdAt: at(60),
        contextSnapshot: { wakeCommentId: f.commentId } },
      { companyId: other.companyId, agentId: other.agentId, status: "succeeded", createdAt: at(60),
        contextSnapshot: { wakeCommentId: f.commentId } },
      // Text comparison: noncanonical, non-string and list-only values do not match.
      { companyId: f.companyId, agentId: f.agentId, status: "failed", createdAt: at(60),
        contextSnapshot: { wakeCommentId: f.commentId.toUpperCase() } },
      { companyId: f.companyId, agentId: f.agentId, status: "failed", createdAt: at(60),
        contextSnapshot: { wakeCommentId: [f.commentId] } },
      { companyId: f.companyId, agentId: f.agentId, status: "failed", createdAt: at(60),
        contextSnapshot: { wakeCommentIds: [f.commentId] } },
      { companyId: f.companyId, agentId: f.agentId, status: "failed", createdAt: at(60), contextSnapshot: null },
      { companyId: f.companyId, agentId: f.agentId, status: "succeeded", createdAt: at(-60),
        contextSnapshot: { wakeCommentId: f.commentId } },
    ]);
    expect(await githubReviewCheckState(db, f.action)).toMatchObject({
      disposition: "publish", run: { id: f.wakeRunId, status: "running" }, state: "running", status: "in_progress",
    });

    const [newest] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId,
      status: "succeeded", createdAt: at(120), contextSnapshot: { wakeCommentId: f.commentId } }).returning();
    expect(await githubReviewCheckState(db, f.action)).toMatchObject({
      run: { id: newest!.id, status: "succeeded" }, state: "incomplete", status: "completed",
    });

    // Another delivery id on the same endpoint selects no run; queued reviews
    // still report GitHub status `in_progress` so they appear in "In progress checks".
    const unmatched = { ...f.action, payload: { ...f.action.payload,
      event: { ...f.event, deliveryId: randomUUID() } } };
    expect(await githubReviewCheckState(db, unmatched)).toMatchObject({
      run: undefined, state: "queued", status: "in_progress",
    });
  });

  it("reads source comments, deliveries and wake runs through their indexes", async () => {
    const f = await seedGitHubReviewCheck(db);
    const wait = await seedGitHubReviewWait(db);
    // A run history in which each run was woken by another comment. With its
    // statistics, the planner must prefer the wake-comment index to walking
    // the history by creation time.
    await db.$client.unsafe(`insert into heartbeat_runs (company_id, agent_id, status, context_snapshot, created_at)
      select $1::uuid, $2::uuid, 'succeeded', jsonb_build_object('wakeCommentId', gen_random_uuid()::text),
        now() + make_interval(secs => g) from generate_series(1, 2000) g`, [f.companyId, f.agentId]);
    await db.$client.unsafe("analyze heartbeat_runs");
    const queries: CapturedReviewWaitQuery[] = [];
    await githubReviewCheckState(captureReviewWaitQueries(db, queries), f.action);
    await readInheritedGitHubReviewWait(captureReviewWaitQueries(db, queries), wait.run);
    const comments = queries.find(query => query.sql.includes('from "chat_deliveries" inner join "chat_message_links"'));
    const wakeRun = queries.find(query => query.sql.includes('from "heartbeat_runs"') && query.sql.includes("wakeCommentId"));
    const inherited = queries.find(query => query.sql.includes('join "chat_github_reviews"'));
    expect(comments && wakeRun && inherited).toBeTruthy();
    const plan = (query: CapturedReviewWaitQuery) => db.$client.begin(async sql => {
      // Small test tables favour sequential scans; disable them to prove the
      // generated predicates can use the partial indexes at all.
      await sql.unsafe("set local enable_seqscan = off");
      return JSON.stringify(await sql.unsafe(`explain (format json) ${query.sql}`, query.params as never[]));
    });
    const commentsPlan = await plan(comments!), wakeRunPlan = await plan(wakeRun!), inheritedPlan = await plan(inherited!);
    expect(commentsPlan).toContain("chat_deliveries_github_automatic_delivery_idx");
    expect(commentsPlan).toContain("chat_message_links_delivery_idx");
    expect(wakeRunPlan).toContain("heartbeat_runs_company_wake_comment_idx");
    expect(inheritedPlan).toContain("chat_message_links_company_comment_idx");
  });

  it("preserves a published score for discussion corrections but lets fresh automatic reviews publish their own check state", async () => {
    const f = await seedGitHubReviewCheck(db);
    const at = (seconds: number) => new Date(Date.now() + seconds * 1_000);
    const [priorReview] = await db
      .update(chatGitHubReviews)
      .set({
        runId: f.reviewRunId,
        state: "completed",
        checkId: "419",
        assessment: {
          reviewedCommit: f.headSha,
          score: 5,
          complete: true,
          summary: "Reviewed",
          rationale: "Reviewed",
          coverage: { reviewedPaths: [], omittedPaths: [], limitations: [] },
          findings: [],
        },
      })
      .where(eq(chatGitHubReviews.id, f.reviewId))
      .returning();

    const correctionRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: correctionRunId,
      companyId: f.companyId,
      agentId: f.agentId,
      nativeIssueId: f.issueId,
      status: "running",
    });
    await db.insert(chatGitHubReviews).values({
      companyId: f.companyId,
      endpointId: f.endpointId,
      issueId: f.issueId,
      runId: correctionRunId,
      repositoryId: priorReview!.repositoryId,
      repository: priorReview!.repository,
      pullNumber: priorReview!.pullNumber,
      headSha: f.headSha,
      deliveryId: `run:${correctionRunId}:${f.headSha}`,
      configurationRevision: priorReview!.configurationRevision,
      policySnapshot: priorReview!.policySnapshot,
      event: { ...priorReview!.event, event: "comment", deliveryId: randomUUID() },
      state: "running",
      assessment: null,
      createdAt: at(10),
    });

    expect(await githubReviewCheckState(db, f.action)).toEqual({
      disposition: "assessment_owns_check",
      reviewId: f.reviewId,
    });

    const reopenedDeliveryId = randomUUID();
    const reopenedEvent = { ...priorReview!.event, event: "reopened" as const, deliveryId: reopenedDeliveryId };
    const [reopenedReview] = await db
      .insert(chatGitHubReviews)
      .values({
        companyId: f.companyId,
        endpointId: f.endpointId,
        issueId: f.issueId,
        runId: null,
        repositoryId: priorReview!.repositoryId,
        repository: priorReview!.repository,
        pullNumber: priorReview!.pullNumber,
        headSha: f.headSha,
        deliveryId: reopenedDeliveryId,
        configurationRevision: priorReview!.configurationRevision,
        policySnapshot: priorReview!.policySnapshot,
        event: reopenedEvent,
        state: "queued",
        assessment: null,
        createdAt: at(20),
      })
      .returning();
    const [reopenedAction] = await db
      .insert(chatActions)
      .values({
        companyId: f.companyId,
        endpointId: f.endpointId,
        kind: "github_review_check",
        providerActionId: `github_review_check:${reopenedDeliveryId}`,
        payload: { event: reopenedEvent, admitted: true, runtimeGeneration: 0 },
      })
      .returning();

    expect(await githubReviewCheckState(db, reopenedAction!)).toMatchObject({
      disposition: "publish",
      review: { id: reopenedReview!.id },
      state: "queued",
      status: "in_progress",
    });

    const failedReopenedRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: failedReopenedRunId,
      companyId: f.companyId,
      agentId: f.agentId,
      nativeIssueId: f.issueId,
      status: "failed",
    });
    await db
      .update(chatGitHubReviews)
      .set({ runId: failedReopenedRunId, state: "running" })
      .where(eq(chatGitHubReviews.id, reopenedReview!.id));

    expect(await githubReviewCheckState(db, reopenedAction!)).toMatchObject({
      disposition: "publish",
      review: { id: reopenedReview!.id },
      run: { id: failedReopenedRunId, status: "failed" },
      state: "error",
      status: "completed",
    });
  });
});
