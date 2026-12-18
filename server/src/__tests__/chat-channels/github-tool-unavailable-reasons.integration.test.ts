import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { beforeAll, expect, it, vi } from "vitest";
import {
  agents,
  chatEndpoints,
  chatGitHubConfigurations,
  issues,
  toolCatalogEntries,
  toolConnections,
} from "@paperclipai/db";
vi.mock("@chat-adapter/telegram", async (importOriginal) => {
  const candidate = process.env.PAPERCLIP_TELEGRAM_STOP_ADAPTER_MODULE;
  return candidate ? import(/* @vite-ignore */ candidate) : importOriginal();
});
import { githubBotToolUnavailableReasonForSession, githubBotToolsForSession } from "../../services/chat-github-tools.js";
import { createToolGatewayService } from "../../services/tool-gateway.js";
import { type TestDb, describeEmbeddedPostgres } from "./providers.js";
import { createChatChannelHarness } from "./harness.js";
import { createGitHubHarness } from "./github-harness.js";
import { createGitHubReviewHarness } from "./github-review-harness.js";

describeEmbeddedPostgres("chat channels: github tool unavailable reasons", () => {
  const h = createChatChannelHarness();
  let db!: TestDb;
  beforeAll(() => { db = h.db; });
  const gh = createGitHubHarness(h);
  const { publicationRetryFixture } = createGitHubReviewHarness(h, gh);

  it.each([
    "github_bot_session_unscoped",
    "github_bot_endpoint_not_assigned",
    "github_bot_conversation_unbound",
    "github_bot_endpoint_inactive",
    "github_bot_tools_disabled",
    "github_bot_connection_disabled",
    "github_bot_tool_unknown",
    "github_bot_entry_missing",
    "github_bot_entry_quarantined",
    "github_bot_entry_inactive",
  ] as const)("diagnoses a same-company GitHub bot tool hidden by %s", async reason => {
    const f = await publicationRetryFixture();
    let session: Parameters<typeof githubBotToolsForSession>[1] = { ...f.session };
    let upstreamTool = "comment";
    const entryWhere = and(eq(toolCatalogEntries.connectionId, f.endpoint.connectionId),
      eq(toolCatalogEntries.name, "github_bot:comment"));
    if (reason === "github_bot_session_unscoped") session = { ...session, runId: null };
    if (reason === "github_bot_endpoint_not_assigned") {
      const [other] = await db.insert(agents).values({ companyId: f.companyId, name: "Other reviewer", role: "reviewer",
        adapterType: "process", adapterConfig: {}, runtimeConfig: {}, permissions: {} }).returning();
      await db.update(chatEndpoints).set({ assignedAgentId: other.id }).where(eq(chatEndpoints.id, f.endpoint.id));
    }
    if (reason === "github_bot_conversation_unbound") {
      const [otherIssue] = await db.insert(issues).values({ companyId: f.companyId, title: "Unbound review task",
        status: "in_progress", assigneeAgentId: f.assignedAgentId }).returning();
      session = { ...session, issueId: otherIssue.id };
    }
    if (reason === "github_bot_endpoint_inactive")
      await db.update(chatEndpoints).set({ status: "paused" }).where(eq(chatEndpoints.id, f.endpoint.id));
    if (reason === "github_bot_tools_disabled") {
      const [configuration] = await db.select().from(chatGitHubConfigurations)
        .where(eq(chatGitHubConfigurations.endpointId, f.endpoint.id));
      await db.update(chatGitHubConfigurations).set({ configuration: { ...configuration!.configuration, toolsEnabled: false } })
        .where(eq(chatGitHubConfigurations.endpointId, f.endpoint.id));
    }
    if (reason === "github_bot_connection_disabled")
      await db.update(toolConnections).set({ enabled: false }).where(eq(toolConnections.id, f.endpoint.connectionId));
    if (reason === "github_bot_tool_unknown") upstreamTool = "unknown";
    if (reason === "github_bot_entry_missing") await db.delete(toolCatalogEntries).where(entryWhere);
    if (reason === "github_bot_entry_quarantined")
      await db.update(toolCatalogEntries).set({ quarantinedAt: new Date() }).where(entryWhere);
    if (reason === "github_bot_entry_inactive")
      await db.update(toolCatalogEntries).set({ status: "removed" }).where(entryWhere);

    const toolName = `github-bot.${f.endpoint.id}:${upstreamTool}`;
    expect((await githubBotToolsForSession(db, session)).some(tool => tool.name === toolName)).toBe(false);
    await expect(githubBotToolUnavailableReasonForSession(db, session, toolName)).resolves.toBe(reason);
  });

  it("keeps unknown and cross-company endpoint IDs indistinguishable from an unknown tool", async () => {
    const f = await publicationRetryFixture();
    const other = await publicationRetryFixture();
    await expect(githubBotToolUnavailableReasonForSession(db, f.session,
      `github-bot.${randomUUID()}:comment`)).resolves.toBeNull();
    await expect(githubBotToolUnavailableReasonForSession(db, f.session,
      `github-bot.${other.endpoint.id}:comment`)).resolves.toBeNull();
  });

  it("returns the scoped GitHub bot diagnosis through executeTool without exposing the tool", async () => {
    const f = await publicationRetryFixture();
    await db.update(toolCatalogEntries).set({ quarantinedAt: new Date() }).where(and(
      eq(toolCatalogEntries.connectionId, f.endpoint.connectionId), eq(toolCatalogEntries.name, "github_bot:comment")));
    const gateway = createToolGatewayService(db);
    const gatewaySession = await gateway.createSession({ companyId: f.companyId, agentId: f.assignedAgentId, runId: f.run.id });
    await expect(gateway.executeTool({
      sessionToken: gatewaySession.token,
      tool: `github-bot.${f.endpoint.id}:comment`,
      parameters: { body: "No publication", idempotencyKey: randomUUID() },
    })).rejects.toMatchObject({ status: 404, reasonCode: "github_bot_entry_quarantined" });
  });
});
