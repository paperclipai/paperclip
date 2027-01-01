import { randomUUID } from "node:crypto";
import { asc, eq, sql } from "drizzle-orm";
import { beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { chatDeliveries, issueThreadInteractions, toolActionRequests, toolPolicies } from "@paperclipai/db";
import { githubAutomaticReviewEvent } from "../../services/chat-github-events.js";
import { githubBotToolsForSession } from "../../services/chat-github-tools.js";
import { type TestDb, describeEmbeddedPostgres } from "./providers.js";
import { createChatChannelHarness } from "./harness.js";
import { createGitHubHarness } from "./github-harness.js";
import { createGitHubReviewHarness } from "./github-review-harness.js";

describeEmbeddedPostgres("chat channels: github review expiry", () => {
  const h = createChatChannelHarness();
  let db!: TestDb;
  beforeAll(() => { db = h.db; });
  const gh = createGitHubHarness(h);
  const rev = createGitHubReviewHarness(h, gh);
  const { toolReplyFixture } = rev;

  it.each(["open", "closed"])("expires obsolete review approvals on a %s pull request", async state => {
    const f = await toolReplyFixture("github:paperclipai/paperclip:418");
    const [delivery] = await db.select().from(chatDeliveries).where(eq(chatDeliveries.endpointId, f.endpoint.id));
    const context = githubAutomaticReviewEvent({ action: "opened", repository: { id: 97531, full_name: "paperclipai/paperclip" },
      sender: { id: 42, login: "octocat" }, pull_request: { number: 418, title: "Review", body: "", draft: false,
        base: { sha: "a".repeat(40), ref: "master" }, head: { sha: "e".repeat(40) }, user: { id: 42, login: "octocat" }, labels: [] } },
    randomUUID())!;
    await db.update(chatDeliveries).set({ normalizedEvent: { ...delivery.normalizedEvent, githubAutomatic: { context } } })
      .where(eq(chatDeliveries.id, delivery.id));
    f.setSupplementalProviderFetch(async input => String(input).endsWith("/pulls/418")
      ? Response.json({ number: 418, title: "Fix", body: null, state, draft: false, head: { sha: "f".repeat(40) },
        base: { sha: "a".repeat(40), ref: "master" }, user: { id: 42, login: "octocat", type: "User" }, labels: [] })
      : undefined);
    vi.stubGlobal("fetch", f.providerFetch);
    onTestFinished(() => { vi.unstubAllGlobals(); });
    const { createToolGatewayService } = await import("../../services/tool-gateway.js");
    const gateway = createToolGatewayService(db, { toolActionSigningSecret: "test-review-signing-key" });
    const session = await gateway.createSession({ companyId: f.companyId, agentId: f.assignedAgentId, runId: f.run.id });
    const tools = await githubBotToolsForSession(db, f.session);
    const begin = tools.find(t => t.upstreamToolName === "begin_review")!;
    const read = tools.find(t => t.upstreamToolName === "read_pull_request")!;
    await db.insert(toolPolicies).values({ companyId: f.companyId, name: "Ask before review",
      policyType: "require_approval", selectors: { catalogEntryId: begin.catalogEntryId! } });
    for (const head of ["e", "f"]) {
      await expect(gateway.executeTool({ sessionToken: session.token, tool: begin.name,
        parameters: { reviewedCommit: head.repeat(40) }, idempotencyKey: randomUUID() }))
        .rejects.toMatchObject({ reasonCode: "approval_required" });
    }
    const reply = tools.find(t => t.upstreamToolName === "comment")!;
    await db.insert(toolPolicies).values({ companyId: f.companyId, name: "Ask before commenting",
      policyType: "require_approval", selectors: { catalogEntryId: reply.catalogEntryId! } });
    await expect(gateway.executeTool({ sessionToken: session.token, tool: reply.name,
      parameters: { body: "A separate discussion", idempotencyKey: randomUUID() }, idempotencyKey: randomUUID() }))
      .rejects.toMatchObject({ reasonCode: "approval_required" });
    const approvals = () => db.select({ request: toolActionRequests.status, card: issueThreadInteractions.status })
      .from(toolActionRequests).innerJoin(issueThreadInteractions, eq(issueThreadInteractions.id, toolActionRequests.interactionId))
      .where(eq(toolActionRequests.companyId, f.companyId)).orderBy(asc(toolActionRequests.createdAt));
    const pending = { request: "pending", card: "pending" };
    const expired = { request: "expired", card: "expired" };
    expect(await approvals()).toEqual([pending, pending, pending]);
    if (state === "closed") {
      // Simulate a failed card update. Expiry must roll back and allow a retry.
      await db.execute(sql`alter table issue_thread_interactions add constraint test_expiry_failure
        check (status <> 'expired') not valid`);
      try {
        await expect(gateway.executeTool({ sessionToken: session.token, tool: read.name,
          parameters: { section: "metadata" }, idempotencyKey: randomUUID() }))
          .rejects.toMatchObject({ reasonCode: "github_review_superseded" });
        expect(await approvals()).toEqual([pending, pending, pending]);
      } finally {
        await db.execute(sql`alter table issue_thread_interactions drop constraint test_expiry_failure`);
      }
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(gateway.executeTool({ sessionToken: session.token, tool: read.name,
        parameters: { section: "metadata" }, idempotencyKey: randomUUID() }))
        .rejects.toMatchObject({ reasonCode: "github_review_superseded" });
      expect(await approvals()).toEqual([expired, state === "closed" ? expired : pending, pending]);
    }
  });
});
