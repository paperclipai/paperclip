import { and, eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { chatActions, heartbeatRuns } from "@paperclipai/db";
import { githubResponseCommentService } from "../../services/chat-github-response-comments.js";
import { githubChatReviewService } from "../../services/chat-github-reviews.js";
import { type TestDb, describeEmbeddedPostgres, makeThread, makeMessage } from "./providers.js";
import { createChatChannelHarness } from "./harness.js";
import { createGitHubHarness } from "./github-harness.js";
import { createGitHubReviewHarness } from "./github-review-harness.js";

describeEmbeddedPostgres("chat channels: github review suppressed publications", () => {
  const h = createChatChannelHarness();
  let db!: TestDb;
  beforeAll(() => { db = h.db; });
  const gh = createGitHubHarness(h);
  const rev = createGitHubReviewHarness(h, gh);
  const { chatWakeContext, deliverMessage } = h;
  const { publicationRetryFixture, toolReplyFixture } = rev;

  const nextSession = async (f: Awaited<ReturnType<typeof publicationRetryFixture>>, providerMessageId: string) => {
    const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.assignedAgentId,
      status: "running", runtimeMode: "native", contextSnapshot: await chatWakeContext({
        endpointId: f.endpoint.id, issueId: f.conversation.issueId!, provider: "github", providerMessageId,
      }) }).returning();
    return { run, session: { ...f.session, runId: run.id } };
  };

  const removeStoppedCode = async (endpointId: string) => {
    for (const kind of ["github_pr_response_comment", "github_response_comment"]) {
      const [row] = await db.select().from(chatActions).where(and(eq(chatActions.endpointId, endpointId),
        eq(chatActions.kind, kind)));
      const result = { ...row!.result } as Record<string, unknown>;
      delete result.code;
      await db.update(chatActions).set({ result }).where(eq(chatActions.id, row!.id));
    }
  };

  it("replaces an older stopped notice when a score-only review and formal approval publish", async () => {
    const f = await publicationRetryFixture();
    const config = await f.management.configuration(f.endpoint.id, "owner-user");
    await f.management.saveConfiguration(f.endpoint.id, {
      expectedRevision: config.revision,
      configuration: { ...config.configuration, defaults: { ...config.configuration.defaults,
        publishSummary: false, publishInline: false, allowApprove: true, ratingThreshold: 3 } },
    }, "owner-user");
    const reviews: Array<{ id: number; html_url: string; body: string }> = [];
    f.setSupplementalProviderFetch(async (input, init) => {
      const url = String(input);
      if (url.includes("/pulls/418/reviews?") && (!init?.method || init.method === "GET")) return Response.json(reviews);
      if (url.endsWith("/pulls/418/reviews") && init?.method === "POST") {
        const item = { id: 901, html_url: "https://github.com/paperclipai/paperclip/pull/418#pullrequestreview-901",
          body: JSON.parse(String(init.body)).body };
        reviews.push(item);
        return Response.json(item);
      }
      return f.provider(input, init);
    });
    await db.update(heartbeatRuns).set({ status: "interrupted", updatedAt: new Date(Date.now() - 60_000) })
      .where(eq(heartbeatRuns.id, f.run.id));
    const responses = githubResponseCommentService(db, f.providerFetch);
    await responses.processPending();
    const [mainId] = [...f.responseComments.keys()];
    expect(f.responseComments.get(mainId)?.body).toContain("This turn stopped before completing.");
    const { session } = await nextSession(f, "41801");
    await f.service.execute(session, "begin_review", { reviewedCommit: f.head });
    await f.service.execute(session, "submit_review", f.assessment, "score-only-review");
    await f.service.execute(session, "formal_review", { body: "Approved", event: "APPROVE",
      reviewedCommit: f.head, idempotencyKey: "approve-review" });
    for (let pass = 0; pass < 3; pass++) await responses.processPending();
    expect([...f.responseComments.keys()]).toEqual([mainId]);
    expect(f.responseComments.get(mainId)?.body).toContain("This request has been handled.");
    expect(f.responseComments.get(mainId)?.body).not.toContain("stopped before completing");
  });

  it("replaces an older stopped notice when an inline-only review publishes without a summary", async () => {
    const f = await publicationRetryFixture();
    const config = await f.management.configuration(f.endpoint.id, "owner-user");
    await f.management.saveConfiguration(f.endpoint.id, {
      expectedRevision: config.revision,
      configuration: { ...config.configuration, defaults: { ...config.configuration.defaults,
        publishSummary: false, minimumCommentSeverity: "warning" } },
    }, "owner-user");
    await db.update(heartbeatRuns).set({ status: "interrupted", updatedAt: new Date(Date.now() - 60_000) })
      .where(eq(heartbeatRuns.id, f.run.id));
    const responses = githubResponseCommentService(db, f.providerFetch);
    await responses.processPending();
    const [mainId] = [...f.responseComments.keys()];
    expect(f.responseComments.get(mainId)?.body).toContain("This turn stopped before completing.");
    const { session } = await nextSession(f, "41801");
    await f.service.execute(session, "begin_review", { reviewedCommit: f.head });
    await f.service.execute(session, "submit_review", { ...f.assessment, findings: [{ key: "stopped-note",
      path: "src/math.ts", line: 1, side: "RIGHT", severity: "error", category: "correctness",
      body: "Fix the calculation" }] }, "inline-only-review");
    for (let pass = 0; pass < 3; pass++) await responses.processPending();
    expect(f.inline).toHaveLength(1);
    expect([...f.responseComments.keys()]).toEqual([mainId]);
    expect(f.responseComments.get(mainId)?.body).toContain("Review complete. See the [review finding]");
    expect(f.responseComments.get(mainId)?.body).not.toContain("stopped before completing");
  });

  it.each(["interrupted", "cancelled"] as const)(
    "records the kind of a %s run's stopped notice with its versionAt", async status => {
    const f = await toolReplyFixture("github:paperclipai/paperclip:418");
    await db.update(heartbeatRuns).set({ status, updatedAt: new Date(Date.now() - 60_000) })
      .where(eq(heartbeatRuns.id, f.run.id));
    await githubResponseCommentService(db, f.providerFetch).processPending();
    const [main] = await db.select().from(chatActions).where(and(eq(chatActions.endpointId, f.endpoint.id),
      eq(chatActions.kind, "github_pr_response_comment")));
    const [request] = await db.select().from(chatActions).where(and(eq(chatActions.endpointId, f.endpoint.id),
      eq(chatActions.kind, "github_response_comment")));
    const expected = { final: true, code: status === "cancelled" ? "run_cancelled" : "run_stopped" };
    expect(main!.result).toMatchObject(expected);
    expect(request!.result).toMatchObject({ ...expected, versionAt: main!.result?.versionAt });
  });

  it.each(["score-only", "inline"] as const)(
    "replaces a stopped notice saved without a code after a %s review", async mode => {
    const f = await publicationRetryFixture();
    const config = await f.management.configuration(f.endpoint.id, "owner-user");
    await f.management.saveConfiguration(f.endpoint.id, {
      expectedRevision: config.revision,
      configuration: { ...config.configuration, defaults: { ...config.configuration.defaults,
        publishSummary: false, minimumCommentSeverity: "warning" } },
    }, "owner-user");
    await db.update(heartbeatRuns).set({ status: "interrupted", updatedAt: new Date(Date.now() - 60_000) })
      .where(eq(heartbeatRuns.id, f.run.id));
    const responses = githubResponseCommentService(db, f.providerFetch);
    await responses.processPending();
    const [mainId] = [...f.responseComments.keys()];
    expect(f.responseComments.get(mainId)?.body).toContain("This turn stopped before completing.");
    await removeStoppedCode(f.endpoint.id);
    const { session } = await nextSession(f, "41801");
    await f.service.execute(session, "begin_review", { reviewedCommit: f.head });
    await f.service.execute(session, "submit_review", mode === "inline"
      ? { ...f.assessment, findings: [{ key: "legacy-stopped-note", path: "src/math.ts", line: 1, side: "RIGHT",
          severity: "error", category: "correctness", body: "Fix the calculation" }] }
      : f.assessment, "legacy-node-review");
    for (let pass = 0; pass < 3; pass++) await responses.processPending();
    expect([...f.responseComments.keys()]).toEqual([mainId]);
    expect(f.responseComments.get(mainId)?.body).toContain(mode === "inline"
      ? "Review complete. See the [review finding]" : "This request has been handled.");
    expect(f.responseComments.get(mainId)?.body).not.toContain("stopped before completing");
  });

  it.each(["score-only", "inline"] as const)(
    "preserves a final answer when a later %s review publishes without a summary", async mode => {
    const f = await publicationRetryFixture();
    const config = await f.management.configuration(f.endpoint.id, "owner-user");
    await f.management.saveConfiguration(f.endpoint.id, {
      expectedRevision: config.revision,
      configuration: { ...config.configuration, defaults: { ...config.configuration.defaults,
        publishSummary: false, minimumCommentSeverity: "warning" } },
    }, "owner-user");
    await f.service.execute(f.session, "comment", { body: "Final answer", idempotencyKey: "final-answer" });
    const [mainId] = [...f.responseComments.keys()];
    expect(f.responseComments.get(mainId)?.body).toContain("Final answer");
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, f.run.id));
    const { session } = await nextSession(f, "41801");
    await f.service.execute(session, "begin_review", { reviewedCommit: f.head });
    await f.service.execute(session, "submit_review", mode === "inline"
      ? { ...f.assessment, findings: [{ key: "final-answer-note", path: "src/math.ts", line: 1, side: "RIGHT",
          severity: "error", category: "correctness", body: "Fix the calculation" }] }
      : f.assessment, "later-review");
    expect(f.inline).toHaveLength(mode === "inline" ? 1 : 0);
    expect([...f.responseComments.keys()]).toEqual([mainId]);
    expect(f.responseComments.get(mainId)?.body).toContain("Final answer");
    expect(f.responseComments.get(mainId)?.body).not.toContain("This request has been handled.");
    expect(f.responseComments.get(mainId)?.body).not.toContain("Review complete.");
  });

  it.each(["score-only", "inline"] as const)(
    "preserves a stopped notice newer than the review action for a %s review", async mode => {
    const f = await publicationRetryFixture();
    const config = await f.management.configuration(f.endpoint.id, "owner-user");
    await f.management.saveConfiguration(f.endpoint.id, {
      expectedRevision: config.revision,
      configuration: { ...config.configuration, defaults: { ...config.configuration.defaults,
        publishSummary: false, minimumCommentSeverity: "warning" } },
    }, "owner-user");
    await db.update(heartbeatRuns).set({ status: "interrupted", updatedAt: new Date(Date.now() - 60_000) })
      .where(eq(heartbeatRuns.id, f.run.id));
    await githubResponseCommentService(db, f.providerFetch).processPending();
    const [mainId] = [...f.responseComments.keys()];
    expect(f.responseComments.get(mainId)?.body).toContain("This turn stopped before completing.");
    const future = new Date(Date.now() + 60_000).toISOString();
    for (const kind of ["github_pr_response_comment", "github_response_comment"]) {
      const [row] = await db.select().from(chatActions).where(and(eq(chatActions.endpointId, f.endpoint.id),
        eq(chatActions.kind, kind)));
      await db.update(chatActions).set({ result: { ...row!.result, versionAt: future } }).where(eq(chatActions.id, row!.id));
    }
    const { session } = await nextSession(f, "41801");
    await f.service.execute(session, "begin_review", { reviewedCommit: f.head });
    await f.service.execute(session, "submit_review", mode === "inline"
      ? { ...f.assessment, findings: [{ key: "newer-notice-note", path: "src/math.ts", line: 1, side: "RIGHT",
          severity: "error", category: "correctness", body: "Fix the calculation" }] }
      : f.assessment, "later-review");
    expect([...f.responseComments.keys()]).toEqual([mainId]);
    expect(f.responseComments.get(mainId)?.body).toContain("This turn stopped before completing.");
    expect(f.responseComments.get(mainId)?.body).not.toContain("This request has been handled.");
    expect(f.responseComments.get(mainId)?.body).not.toContain("Review complete.");
  });

  it("preserves another request's final answer when an inline-only review closes the old stopped request", async () => {
    const f = await publicationRetryFixture();
    const config = await f.management.configuration(f.endpoint.id, "owner-user");
    await f.management.saveConfiguration(f.endpoint.id, {
      expectedRevision: config.revision,
      configuration: { ...config.configuration, defaults: { ...config.configuration.defaults,
        publishSummary: false, minimumCommentSeverity: "warning" } },
    }, "owner-user");
    await db.update(heartbeatRuns).set({ status: "interrupted", updatedAt: new Date(Date.now() - 60_000) })
      .where(eq(heartbeatRuns.id, f.run.id));
    await githubResponseCommentService(db, f.providerFetch).processPending();
    const [mainId] = [...f.responseComments.keys()];
    expect(f.responseComments.get(mainId)?.body).toContain("This turn stopped before completing.");
    const thread = makeThread({ channelId: "paperclipai/paperclip", id: f.conversation.externalThreadId }).thread;
    await deliverMessage({ callbacks: f.callbacks, endpointId: f.endpoint.id, provider: "github", thread,
      trigger: "mention", message: makeMessage({ id: "41802", text: "Answer this too", userId: "42", userName: "octocat", mentioned: true }) });
    const answer = await nextSession(f, "41802");
    await f.service.execute(answer.session, "comment", { body: "Final answer", idempotencyKey: "second-answer" });
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, answer.run.id));
    expect(f.responseComments.get(mainId)?.body).toContain("Final answer");
    await new Promise(resolve => setTimeout(resolve, 20));
    const review = await nextSession(f, "41801");
    await f.service.execute(review.session, "begin_review", { reviewedCommit: f.head });
    await f.service.execute(review.session, "submit_review", { ...f.assessment, findings: [{ key: "answer-protection",
      path: "src/math.ts", line: 1, side: "RIGHT", severity: "error", category: "correctness",
      body: "Fix the calculation" }] }, "answer-protection-review");
    expect(f.inline).toHaveLength(1);
    expect(f.responseComments.get(mainId)?.body).toContain("Final answer");
    expect(f.responseComments.get(mainId)?.body).not.toContain("Review complete.");
  });

  it("settles a deleted stopped notice before publishing a score-only review check", async () => {
    const f = await publicationRetryFixture();
    const config = await f.management.configuration(f.endpoint.id, "owner-user");
    await f.management.saveConfiguration(f.endpoint.id, {
      expectedRevision: config.revision,
      configuration: { ...config.configuration, defaults: { ...config.configuration.defaults,
        publishSummary: false, publishInline: false } },
    }, "owner-user");
    await db.update(heartbeatRuns).set({ status: "interrupted", updatedAt: new Date(Date.now() - 60_000) })
      .where(eq(heartbeatRuns.id, f.run.id));
    await githubResponseCommentService(db, f.providerFetch).processPending();
    const [mainId] = [...f.responseComments.keys()];
    expect(f.responseComments.get(mainId)?.body).toContain("This turn stopped before completing.");
    f.responseComments.delete(mainId);
    const { session } = await nextSession(f, "41801");
    await f.service.execute(session, "begin_review", { reviewedCommit: f.head });
    await f.service.execute(session, "submit_review", f.assessment, "deleted-stopped-review");
    expect(f.responseComments.size).toBe(0);
    expect(f.checks).toHaveLength(1);
    expect(f.writes.some(write => write.path.includes("/check-runs"))).toBe(true);
    for (const kind of ["github_pr_response_comment", "github_response_comment"]) {
      const [row] = await db.select().from(chatActions).where(and(eq(chatActions.endpointId, f.endpoint.id),
        eq(chatActions.kind, kind)));
      expect(row?.result).toMatchObject({ final: true, code: "response_deleted" });
    }
  });
});
