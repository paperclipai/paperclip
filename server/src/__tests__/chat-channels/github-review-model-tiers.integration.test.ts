import { and, eq } from "drizzle-orm";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { agents, chatConversations, chatMessageLinks, heartbeatRuns } from "@paperclipai/db";
// Opt-in private physical candidate; normal CI uses the staged pinned package.
vi.mock("@chat-adapter/telegram", async (importOriginal) => {
  const candidate = process.env.PAPERCLIP_TELEGRAM_STOP_ADAPTER_MODULE;
  return candidate ? import(/* @vite-ignore */ candidate) : importOriginal();
});
import { githubChatReviewService } from "../../services/chat-github-reviews.js";
import { resolveGitHubRunModelTier } from "../../services/chat-channels/github/model-tier.js";
import { type TestDb, describeEmbeddedPostgres, makeThread, makeMessage } from "./providers.js";
import { createChatChannelHarness } from "./harness.js";
import { createGitHubHarness } from "./github-harness.js";
import { createGitHubReviewHarness } from "./github-review-harness.js";

describeEmbeddedPostgres("chat channels: github review model tiers", () => {
  const h = createChatChannelHarness();
  let db!: TestDb;
  beforeAll(() => { db = h.db; });
  const gh = createGitHubHarness(h);
  const rev = createGitHubReviewHarness(h, gh);
  const { deliverMessage } = h;
  const { reviewBotFixture } = rev;

it("scores a pull request's starting tier and lets the reviewer only raise it", async () => {
    const f = await reviewBotFixture();
    await deliverMessage({
      callbacks: f.callbacks,
      endpointId: f.endpoint.id,
      provider: "github",
      thread: makeThread({ channelId: "paperclipai/paperclip", id: "github:paperclipai/paperclip:94", name: "Review PR" }).thread,
      trigger: "mention",
      message: makeMessage({ id: "tier-request", text: "Please review", userId: "42", userName: "octocat", mentioned: true }),
    });
    const [link] = await db.select().from(chatMessageLinks).where(and(eq(chatMessageLinks.endpointId, f.endpoint.id), eq(chatMessageLinks.direction, "inbound")));
    const [conversation] = await db.select().from(chatConversations).where(eq(chatConversations.id, link.conversationId));
    const head = "d".repeat(40);
    let filesUnavailable = false;
    f.setSupplementalProviderFetch(async (input) => {
      const url = String(input);
      if (!url.includes("/repos/paperclipai/paperclip/")) return undefined;
      if (filesUnavailable && url.includes("/pulls/94/files")) return new Response("unavailable", { status: 500 });
      if (url.includes("/pulls/94/files"))
        return Response.json([
          { filename: "src/users/users.repository.ts", status: "modified", additions: 1, deletions: 0, patch: "@@ -1 +1 @@\n+  return this.repo.find({ where: { tenantId } });" },
          { filename: "src/users/users.controller.ts", status: "modified", additions: 1, deletions: 0, patch: "@@ -1 +1 @@\n+  @Get(':id/history')" },
          { filename: "src/users/users.spec.ts", status: "modified", additions: 1, deletions: 0, patch: "@@ -1 +1 @@\n+  expect(jwt.verify(token)).toBe(true);" },
        ]);
      if (url.endsWith("/pulls/94"))
        return Response.json({
          number: 94, title: "Users history", body: "", state: "open", draft: false, changed_files: 3,
          head: { sha: head }, base: { sha: "a".repeat(40), ref: "master" },
          user: { id: 42, login: "octocat", type: "User" }, labels: [],
        });
      return Response.json([]);
    });
    const newRun = async (contextSnapshot: Record<string, unknown> = {}) => (await db.insert(heartbeatRuns).values({
      companyId: f.companyId,
      agentId: f.assignedAgentId,
      invocationSource: "assignment",
      status: "running",
      contextSnapshot: { issueId: conversation.issueId, wakeCommentId: link.commentId, ...contextSnapshot },
    }).returning())[0]!;

    const scoredRun = await newRun();
    const scored = await resolveGitHubRunModelTier(db, { run: scoredRun, issueId: conversation.issueId!, now: new Date(), fetchImpl: f.providerFetch });
    expect(scored).toMatchObject({ tier: "max", source: "rules", scoredHeadSha: head, scoredBaseSha: null, escalations: 0 });
    expect(scored!.reasons.map((reason) => `${reason.signal}:${reason.category}`)).toEqual(
      expect.arrayContaining(["sensitive:tenant_isolation", "side_effect:api_contract"]),
    );
    expect(scored!.reasons.flatMap((reason) => reason.files)).not.toContain("src/users/users.spec.ts");
    filesUnavailable = true;
    expect(await resolveGitHubRunModelTier(db, { run: scoredRun, issueId: conversation.issueId!, now: new Date(), fetchImpl: f.providerFetch }))
      .toMatchObject({ tier: "high", source: "scoring_unavailable" });
    filesUnavailable = false;

    const low = { tier: "low", source: "rules", reasons: [], scoredHeadSha: head, scoredBaseSha: null, escalations: 0, decidedAt: new Date().toISOString() };
    const service = githubChatReviewService(db, f.providerFetch);
    const reason = "The change scopes repository reads by tenant and adds an API route.";
    const run = await newRun({ modelTierSelection: low });
    const session = { companyId: f.companyId, agentId: f.assignedAgentId, issueId: conversation.issueId, runId: run.id };
    await expect(service.execute(session, "escalate_review", { tier: "high", reason })).rejects.toThrow("no model tiers");

    const [agent] = await db.select().from(agents).where(eq(agents.id, f.assignedAgentId));
    await db.update(agents).set({
      adapterType: "claude_local",
      runtimeConfig: { ...(agent!.runtimeConfig as Record<string, unknown>), modelTiers: { enabled: true, adapters: {
        claude_local: { low: { model: "claude-sonnet-5-5" }, high: { model: "claude-opus-5-5" }, max: { model: "claude-fable-5-2" } },
      } } },
    }).where(eq(agents.id, f.assignedAgentId));
    await expect(service.execute(session, "escalate_review", { tier: "high", reason: "too short" })).rejects.toThrow("20 to 600");
    await expect(service.execute(session, "escalate_review", { tier: "high", reason })).resolves.toMatchObject({ status: "escalated", tier: "high" });
    await expect(service.execute(session, "escalate_review", { tier: "max", reason })).resolves.toMatchObject({ status: "escalated", tier: "high" });
    const [marked] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id));
    expect(marked!.contextSnapshot).toMatchObject({ modelTierEscalation: { tier: "high", reason } });
    await expect(service.execute(session, "read_pull_request", { section: "metadata" })).rejects.toThrow("rerun on the high model tier");
    await expect(service.execute(session, "comment", { body: "Done", idempotencyKey: "after-escalation" })).rejects.toThrow("rerun on the high model tier");

    const onMax = await newRun({ modelTierSelection: { ...low, tier: "max" } });
    await expect(service.execute({ ...session, runId: onMax.id }, "escalate_review", { tier: "high", reason })).rejects.toThrow("can only go up");
    const exhausted = await newRun({ modelTierSelection: { ...low, tier: "high", escalations: 2 } });
    await expect(service.execute({ ...session, runId: exhausted.id }, "escalate_review", { tier: "max", reason })).rejects.toThrow("maximum number of times");
  });


it("refuses an escalation after the run already published to the pull request", async () => {
    const f = await reviewBotFixture();
    await deliverMessage({
      callbacks: f.callbacks,
      endpointId: f.endpoint.id,
      provider: "github",
      thread: makeThread({ channelId: "paperclipai/paperclip", id: "github:paperclipai/paperclip:94", name: "Review PR" }).thread,
      trigger: "mention",
      message: makeMessage({ id: "tier-request", text: "Please review", userId: "42", userName: "octocat", mentioned: true }),
    });
    const [link] = await db.select().from(chatMessageLinks).where(and(eq(chatMessageLinks.endpointId, f.endpoint.id), eq(chatMessageLinks.direction, "inbound")));
    const [conversation] = await db.select().from(chatConversations).where(eq(chatConversations.id, link.conversationId));
    const head = "d".repeat(40);
    let filesUnavailable = false;
    f.setSupplementalProviderFetch(async (input) => {
      const url = String(input);
      if (!url.includes("/repos/paperclipai/paperclip/")) return undefined;
      if (filesUnavailable && url.includes("/pulls/94/files")) return new Response("unavailable", { status: 500 });
      if (url.includes("/pulls/94/files"))
        return Response.json([
          { filename: "src/users/users.repository.ts", status: "modified", additions: 1, deletions: 0, patch: "@@ -1 +1 @@\n+  return this.repo.find({ where: { tenantId } });" },
          { filename: "src/users/users.controller.ts", status: "modified", additions: 1, deletions: 0, patch: "@@ -1 +1 @@\n+  @Get(':id/history')" },
          { filename: "src/users/users.spec.ts", status: "modified", additions: 1, deletions: 0, patch: "@@ -1 +1 @@\n+  expect(jwt.verify(token)).toBe(true);" },
        ]);
      if (url.endsWith("/pulls/94"))
        return Response.json({
          number: 94, title: "Users history", body: "", state: "open", draft: false, changed_files: 3,
          head: { sha: head }, base: { sha: "a".repeat(40), ref: "master" },
          user: { id: 42, login: "octocat", type: "User" }, labels: [],
        });
      return Response.json([]);
    });
    const newRun = async (contextSnapshot: Record<string, unknown> = {}) => (await db.insert(heartbeatRuns).values({
      companyId: f.companyId,
      agentId: f.assignedAgentId,
      invocationSource: "assignment",
      status: "running",
      contextSnapshot: { issueId: conversation.issueId, wakeCommentId: link.commentId, ...contextSnapshot },
    }).returning())[0]!;

    const scoredRun = await newRun();
    const scored = await resolveGitHubRunModelTier(db, { run: scoredRun, issueId: conversation.issueId!, now: new Date(), fetchImpl: f.providerFetch });
    expect(scored).toMatchObject({ tier: "max", source: "rules", scoredHeadSha: head, scoredBaseSha: null, escalations: 0 });
    expect(scored!.reasons.map((reason) => `${reason.signal}:${reason.category}`)).toEqual(
      expect.arrayContaining(["sensitive:tenant_isolation", "side_effect:api_contract"]),
    );
    expect(scored!.reasons.flatMap((reason) => reason.files)).not.toContain("src/users/users.spec.ts");
    filesUnavailable = true;
    expect(await resolveGitHubRunModelTier(db, { run: scoredRun, issueId: conversation.issueId!, now: new Date(), fetchImpl: f.providerFetch }))
      .toMatchObject({ tier: "high", source: "scoring_unavailable" });
    filesUnavailable = false;

    const low = { tier: "low", source: "rules", reasons: [], scoredHeadSha: head, scoredBaseSha: null, escalations: 0, decidedAt: new Date().toISOString() };
    const service = githubChatReviewService(db, f.providerFetch);
    const reason = "The change scopes repository reads by tenant and adds an API route.";
    const run = await newRun({ modelTierSelection: low });
    const session = { companyId: f.companyId, agentId: f.assignedAgentId, issueId: conversation.issueId, runId: run.id };
    await expect(service.execute(session, "escalate_review", { tier: "high", reason })).rejects.toThrow("no model tiers");

    const [agent] = await db.select().from(agents).where(eq(agents.id, f.assignedAgentId));
    await db.update(agents).set({
      adapterType: "claude_local",
      runtimeConfig: { ...(agent!.runtimeConfig as Record<string, unknown>), modelTiers: { enabled: true, adapters: {
        claude_local: { low: { model: "claude-sonnet-5-5" }, high: { model: "claude-opus-5-5" }, max: { model: "claude-fable-5-2" } },
      } } },
    }).where(eq(agents.id, f.assignedAgentId));
    await service.execute(session, "comment", { body: "Looks good to me.", idempotencyKey: "before-escalation" });
    await expect(service.execute(session, "escalate_review", { tier: "high", reason })).rejects.toThrow("already published");
  });

});
