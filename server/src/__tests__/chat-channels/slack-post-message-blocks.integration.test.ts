import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { SLACK_TOOLS } from "@paperclipai/shared";
import { chatEndpoints, chatExternalPrincipals, chatIdentityLinks, heartbeatRuns, issues, toolCatalogEntries } from "@paperclipai/db";
// Opt-in private physical candidate; normal CI uses the staged pinned package.
vi.mock("@chat-adapter/telegram", async (importOriginal) => {
  const candidate = process.env.PAPERCLIP_TELEGRAM_STOP_ADAPTER_MODULE;
  return candidate ? import(/* @vite-ignore */ candidate) : importOriginal();
});
import { instanceSettingsService } from "../../services/instance-settings.js";
import { initializeRunIdentity } from "../../services/run-identity.js";
import { executeConnectorTool } from "../../services/connector-runtime.js";
import { slackBotCatalogIsCurrent, syncSlackBotTools } from "../../services/connectors/slack-catalog.js";
import { type TestDb, describeEmbeddedPostgres } from "./providers.js";
import { createChatChannelHarness } from "./harness.js";

const table = {
  type: "table",
  column_settings: [null, { align: "right" }],
  rows: [
    [{ type: "raw_text", text: "Page" }, { type: "raw_text", text: "Clicks" }],
    [{ type: "raw_text", text: "/home" }, { type: "raw_number", number: 42 }],
  ],
};

describeEmbeddedPostgres("chat channels: slack_post_message blocks", () => {
  const h = createChatChannelHarness();
  let db!: TestDb;
  beforeAll(() => { db = h.db; });
  const { seedCompany, configuredSlackEndpoint } = h;

  async function routineDm() {
    await instanceSettingsService(db).updateExperimental({ enableChatConnectors: true });
    const fixture = await seedCompany();
    const { endpoint } = await configuredSlackEndpoint(fixture, { allowUnlinkedPeople: false });
    await db.update(chatEndpoints).set({ status: "active" }).where(eq(chatEndpoints.id, endpoint.id));
    const [principal] = await db.insert(chatExternalPrincipals).values({ companyId: fixture.companyId, provider: "slack", providerAccountId: "T-PAPERCLIP", externalId: "UBLOCKS" }).returning();
    await db.insert(chatIdentityLinks).values({ companyId: fixture.companyId, endpointId: endpoint.id, principalId: principal.id, paperclipUserId: "owner-user", status: "linked", confirmedAt: new Date() });
    const [issue] = await db.insert(issues).values({ companyId: fixture.companyId, title: "Daily SEO report", status: "todo", assigneeAgentId: fixture.assignedAgentId, responsibleUserId: "owner-user" }).returning();
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: runId, companyId: fixture.companyId, agentId: fixture.assignedAgentId, status: "running", responsibleUserId: "owner-user", contextSnapshot: { issueId: issue.id, source: "routine" } });
    await initializeRunIdentity(db, { companyId: fixture.companyId, runId, issueId: issue.id, responsibleUserId: "owner-user", cause: "routine" });
    const posts: string[] = [];
    const slack = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = String(input).split("/").at(-1);
      const body = String(init?.body ?? "");
      const args = Object.fromEntries(new URLSearchParams(body));
      if (method === "users.info") return Response.json({ ok: true, user: { id: "UBLOCKS", team_id: "T-PAPERCLIP" } });
      if (method === "conversations.info") return Response.json({ ok: true, channel: { id: args.channel, is_im: true, user: "UBLOCKS" } });
      if (method === "conversations.members") return Response.json({ ok: true, members: ["UBLOCKS"] });
      if (method === "chat.postMessage") {
        posts.push(body);
        return Response.json({ ok: true, channel: args.channel, ts: `8200.${posts.length}` });
      }
      throw new Error(`Unexpected Slack operation ${method}`);
    });
    vi.stubGlobal("fetch", slack);
    onTestFinished(() => { vi.unstubAllGlobals(); });
    const binding = { companyId: fixture.companyId, agentId: fixture.assignedAgentId, runId, issueId: issue.id, endpointId: endpoint.id };
    return { endpoint, binding, slack, posts };
  }

  it("sends a table block with the text fallback, idempotency, thread and unfurl parameters", async () => {
    const { binding, posts } = await routineDm();
    const idempotencyKey = randomUUID();
    const blocks = [{ type: "header", text: { type: "plain_text", text: "Daily SEO" } }, table];
    await expect(executeConnectorTool(db, binding, "slack_post_message", { channel: "DBLOCKS", text: "Daily SEO: 1 page", thread_ts: "8100.0", blocks, idempotencyKey }))
      .resolves.toMatchObject({ status: "completed" });
    expect(posts).toHaveLength(1);
    expect(Object.fromEntries(new URLSearchParams(posts[0]))).toEqual({
      channel: "DBLOCKS",
      text: "Daily SEO: 1 page",
      blocks: JSON.stringify(blocks),
      client_msg_id: idempotencyKey,
      thread_ts: "8100.0",
      unfurl_links: "false",
      unfurl_media: "false",
    });
  });

  it("keeps the request body unchanged for a message without blocks", async () => {
    const { binding, posts } = await routineDm();
    const idempotencyKey = randomUUID();
    await expect(executeConnectorTool(db, binding, "slack_post_message", { channel: "DBLOCKS", text: "Plain update", thread_ts: "8100.0", idempotencyKey }))
      .resolves.toMatchObject({ status: "completed" });
    expect(posts).toEqual([
      `channel=DBLOCKS&text=Plain+update&client_msg_id=${idempotencyKey}&thread_ts=8100.0&unfurl_links=false&unfurl_media=false`,
    ]);
  });

  it("refuses invalid blocks before any Slack call", async () => {
    const { binding, slack } = await routineDm();
    const section = { type: "section", text: { type: "mrkdwn", text: "x".repeat(40_000) } };
    for (const blocks of [
      [{ type: "actions", elements: [{ type: "button", text: { type: "plain_text", text: "Approve" }, action_id: "approve" }] }],
      [{ type: "section", text: { type: "mrkdwn", text: "Approve?" }, accessory: { type: "button", text: { type: "plain_text", text: "Approve" }, action_id: "approve" } }],
      Array(51).fill({ type: "divider" }),
      [],
      [section],
    ])
      await expect(executeConnectorTool(db, binding, "slack_post_message", { channel: "DBLOCKS", text: "Invalid", blocks, idempotencyKey: randomUUID() }))
        .rejects.toThrow();
    expect(slack).not.toHaveBeenCalled();
  });

  it("refreshes the catalog entry to the blocks schema without changing its review", async () => {
    const fixture = await seedCompany();
    const { endpoint } = await configuredSlackEndpoint(fixture);
    const [endpointRow] = await db.select().from(chatEndpoints).where(eq(chatEndpoints.id, endpoint.id));
    await db.transaction(tx => syncSlackBotTools(tx, endpointRow, "owner-user", true));
    const tool = SLACK_TOOLS.find(tool => tool.name === "slack_post_message")!;
    const where = and(eq(toolCatalogEntries.connectionId, endpoint.connectionId), eq(toolCatalogEntries.toolName, tool.name));
    const { blocks: _blocks, ...previousProperties } = tool.inputSchema.properties as Record<string, unknown>;
    const reviewedAt = new Date("2026-10-01T12:00:00Z");
    await db.update(toolCatalogEntries).set({
      inputSchema: { ...tool.inputSchema, properties: previousProperties },
      versionHash: "previous", schemaHash: "previous", status: "removed", reviewedByUserId: "owner-user", reviewedAt,
    }).where(where);
    expect(await slackBotCatalogIsCurrent(db, endpoint)).toBe(false);
    await db.transaction(tx => syncSlackBotTools(tx, endpointRow, "different-operator", true));
    expect(await slackBotCatalogIsCurrent(db, endpoint)).toBe(true);
    const [entry] = await db.select().from(toolCatalogEntries).where(where);
    expect(entry).toMatchObject({ inputSchema: tool.inputSchema, status: "removed", reviewedByUserId: "owner-user", reviewedAt });
    expect((entry!.inputSchema as { properties: Record<string, unknown> }).properties.blocks).toMatchObject({ maxItems: 50 });
  });
});
