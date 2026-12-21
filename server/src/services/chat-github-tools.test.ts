import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  chatConversations,
  chatDeliveries,
  chatEndpoints,
  chatMessageLinks,
  companies,
  createDb,
  heartbeatRuns,
  issueComments,
  issues,
  runIdentityContexts,
  toolApplications,
  toolConnections,
  toolPolicies,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { grantLegacyPluginTools } from "../__tests__/helpers/legacy-plugin-tools.js";
import { buildPaperclipRuntimeMcpServers } from "./heartbeat/run-preparation.js";
import { resolveNativeRuntimeMcpSnapshot } from "./native-runtime/runtime-context.js";
import type { PluginToolDispatcher } from "./plugin-tool-dispatcher.js";
import { createToolGatewayService } from "./tool-gateway.js";
import { registerToolGateway } from "./tool-gateway-registry.js";
import { GITHUB_BOT_TOOLS, githubGuestBotConnectionForSession } from "./chat-github-tools.js";

describe("GitHub review tool contract", () => {
  it("discovers the repository-specific finding category constraint", () => {
    const submit = GITHUB_BOT_TOOLS.find(tool => tool.name === "submit_review")!;
    expect(submit.schema).toMatchObject({
      properties: {
        findings: {
          items: {
            properties: {
              category: {
                description: expect.stringContaining("begin_review.findingCategories"),
              },
            },
          },
        },
      },
    });
    expect(submit.schema).not.toHaveProperty("properties.findings.items.properties.category.enum");
  });
  it("tells new bots which review sections Paperclip renders", () => {
    const submit = GITHUB_BOT_TOOLS.find(tool => tool.name === "submit_review")!;
    const properties = submit.schema.properties!;
    expect(properties.summary).toMatchObject({
      description: expect.stringContaining("Review body only"),
      maxLength: 24000,
    });
    expect(properties.summary).toMatchObject({
      description: expect.stringContaining("Paperclip adds"),
    });
    expect(properties.rationale).toMatchObject({
      description: expect.stringContaining("Do not repeat the summary"),
      maxLength: 12000,
    });
    expect(submit.description).toContain("complete: true");
    expect(submit.description).toContain("coverage.omittedPaths must be empty");
  });
});

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("GitHub guest bot connection discovery", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-github-guest-");
    db = createDb(database.connectionString);
  }, 30_000);
  afterAll(async () => { await database?.cleanup(); }, 60_000);

  async function fixture() {
    const [company] = await db.insert(companies).values({ name: "Guest discovery", issuePrefix: randomUUID().slice(0, 8) }).returning();
    const [first, second] = await db.insert(agents).values([
      { companyId: company.id, name: "First agent", role: "general", adapterType: "codex_local" },
      { companyId: company.id, name: "Second agent", role: "general", adapterType: "codex_local" },
    ]).returning();
    const [issue, other] = await db.insert(issues).values([
      { companyId: company.id, title: "Reassigned task", assigneeAgentId: second.id },
      { companyId: company.id, title: "Other task", assigneeAgentId: second.id },
    ]).returning();
    return { company, first, second, issue, other };
  }

  async function continuation(f: Awaited<ReturnType<typeof fixture>>, parent: { agentId: string; issueId: string }) {
    const [source, continued] = await db.insert(heartbeatRuns).values([
      { companyId: f.company.id, agentId: parent.agentId, status: "succeeded", nativeIssueId: parent.issueId, contextSnapshot: {}, responsibleUserId: "requester" },
      { companyId: f.company.id, agentId: f.second.id, status: "running", nativeIssueId: f.issue.id, contextSnapshot: {}, responsibleUserId: "requester" },
    ]).returning();
    const [origin] = await db.insert(runIdentityContexts).values({ companyId: f.company.id, runId: source.id, revision: 1, responsibleUserId: "requester", cause: "dispatch", correlationId: "dispatch" }).returning();
    const [context] = await db.insert(runIdentityContexts).values({ companyId: f.company.id, runId: continued.id, revision: 1, responsibleUserId: "requester", parentContextId: origin.id, cause: "dispatch", correlationId: "dispatch" }).returning();
    await db.update(heartbeatRuns).set({ activeIdentityContextId: context.id }).where(eq(heartbeatRuns.id, continued.id));
    return { companyId: f.company.id, agentId: f.second.id, runId: continued.id, issueId: f.issue.id };
  }

  async function guestSource(f: Awaited<ReturnType<typeof fixture>>, guest: boolean) {
    const endpointId = randomUUID();
    const [application] = await db.insert(toolApplications).values({ companyId: f.company.id, applicationKey: `chat:github:${endpointId}`, name: `GitHub ${endpointId}`, type: "chat", status: "active" }).returning();
    const [connection] = await db.insert(toolConnections).values({ companyId: f.company.id, applicationId: application.id, name: "GitHub", uid: `chat-github-${endpointId}`, connectionPurpose: "channel", transport: "chat_sdk", status: "active", enabled: true }).returning();
    await db.insert(chatEndpoints).values({ id: endpointId, companyId: f.company.id, connectionId: connection.id, provider: "github", publicId: randomUUID(), assignedAgentId: f.second.id, status: "active" });
    const [conversation] = await db.insert(chatConversations).values({ companyId: f.company.id, endpointId, issueId: f.issue.id, externalConversationId: `github:owner/repo:${endpointId}`, externalLabel: "Guest thread" }).returning();
    const [comment] = await db.insert(issueComments).values({ companyId: f.company.id, issueId: f.issue.id, authorType: "user", authorUserId: "requester", body: "Please review" }).returning();
    const [delivery] = await db.insert(chatDeliveries).values({ companyId: f.company.id, endpointId, conversationId: conversation.id, providerEventId: randomUUID(), deduplicationKey: randomUUID(), eventKind: "message", normalizedEvent: { githubAuthority: { guest } }, state: "processed" }).returning();
    await db.insert(chatMessageLinks).values({ companyId: f.company.id, endpointId, conversationId: conversation.id, deliveryId: delivery.id, commentId: comment.id, providerMessageId: randomUUID(), direction: "inbound" });
    return { connectionId: connection.id, commentId: comment.id };
  }

  async function sponsoredRun(f: Awaited<ReturnType<typeof fixture>>, commentId: string) {
    const [run] = await db.insert(heartbeatRuns).values({ companyId: f.company.id, agentId: f.second.id, status: "running", nativeIssueId: f.issue.id, contextSnapshot: {}, responsibleUserId: "requester" }).returning();
    const [context] = await db.insert(runIdentityContexts).values({ companyId: f.company.id, runId: run.id, revision: 1, responsibleUserId: "requester", messageId: commentId, cause: "instruction", correlationId: "message" }).returning();
    await db.update(heartbeatRuns).set({ activeIdentityContextId: context.id }).where(eq(heartbeatRuns.id, run.id));
    return { companyId: f.company.id, agentId: f.second.id, runId: run.id, issueId: f.issue.id };
  }

  it("excludes company plugins from guest assignments, existing gateways and live search", async () => {
    const f = await fixture();
    const source = await guestSource(f, false);
    const binding = await sponsoredRun(f, source.commentId);
    await grantLegacyPluginTools(db, binding.companyId, "fixture");
    const name = "fixture:read_status";
    await db.insert(toolPolicies).values({
      companyId: binding.companyId, name: "Allow plugin", policyType: "allow", selectors: { toolNames: [name] },
    });
    const executeTool = vi.fn(async () => ({ pluginId: "fixture", toolName: "read_status", result: { content: "ready" } }));
    const gateway = createToolGatewayService(db, {
      toolActionSigningSecret: "guest-plugin-test",
      pluginToolDispatcher: {
        listToolsForAgent: () => [{
          name, displayName: "Status", description: "Read a status.", risk: "read", pluginId: "fixture",
          parametersSchema: { type: "object" },
        }],
        executeTool,
      } as unknown as PluginToolDispatcher,
    });
    registerToolGateway(db, gateway);
    vi.stubEnv("PAPERCLIP_API_URL", "https://paperclip.example.test");
    try {
      const input = { db, agent: f.second, runId: binding.runId };
      const [server] = await buildPaperclipRuntimeMcpServers(input);
      const gatewayPublicId = new URL(server!.url).pathname.split("/").at(-1)!;
      const list = async () => (await gateway.listToolsForNamedGateway({ gatewayPublicId, bearerToken: server!.token })).map(t => t.name);
      const session = await gateway.createSession(binding);
      const search = () => gateway.searchRunTools({ ...binding, sessionToken: session.token, query: name });
      expect(await list()).toContain(name);
      const [entry] = (await search()).tools;
      expect(entry?.name).toBe(name);
      const original = await resolveNativeRuntimeMcpSnapshot(input);
      await db.update(chatDeliveries).set({ normalizedEvent: { githubAuthority: { guest: true } } })
        .where(eq(chatDeliveries.companyId, binding.companyId));
      expect(await githubGuestBotConnectionForSession(db, binding)).toBe(source.connectionId);
      expect(await gateway.listPluginToolsForAgent(binding)).toEqual([]);
      expect((await resolveNativeRuntimeMcpSnapshot(input)).digest).not.toBe(original.digest);
      expect(await list()).not.toContain(name);
      expect((await search()).tools).toEqual([]);
      await expect(gateway.executeTool({ gatewayPublicId, sessionToken: server!.token, tool: name }))
        .rejects.toMatchObject({ status: 403, reasonCode: "guest_connection_denied" });
      await expect(gateway.executeTool({ sessionToken: session.token, runTarget: { ...binding, ref: entry!.ref }, parameters: {} }))
        .rejects.toMatchObject({ status: 403, reasonCode: "run_tool_unavailable" });
      expect(executeTool).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(["agent", "task"])("finds no guest sponsor when the run chain continues another %s", async (fault) => {
    const f = await fixture();
    const session = await continuation(f, fault === "agent"
      ? { agentId: f.first.id, issueId: f.issue.id }
      : { agentId: f.second.id, issueId: f.other.id });
    expect(await githubGuestBotConnectionForSession(db, session)).toBeNull();
  });

  it("still refuses a guest-sponsored task whose run chain continues another agent", async () => {
    const f = await fixture();
    await guestSource(f, true);
    const session = await continuation(f, { agentId: f.first.id, issueId: f.issue.id });
    await expect(githubGuestBotConnectionForSession(db, session)).rejects.toMatchObject({ status: 403 });
  });

  it.each([true, false])("resolves the bot connection only for a run sponsored by a GitHub guest (guest=%s)", async (guest) => {
    const f = await fixture();
    const source = await guestSource(f, guest);
    const session = await sponsoredRun(f, source.commentId);
    expect(await githubGuestBotConnectionForSession(db, session)).toBe(guest ? source.connectionId : null);
  });
});
