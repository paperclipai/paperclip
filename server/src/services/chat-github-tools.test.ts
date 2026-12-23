import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
  toolCatalogEntries,
  toolConnections,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import {
  GITHUB_BOT_TOOLS,
  githubGuestBotConnectionForSession,
  refreshGitHubBotToolSchemas,
  syncGitHubBotTools,
} from "./chat-github-tools.js";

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
  it("accepts both 40-character SHA-1 and 64-character SHA-256 commit IDs", () => {
    const sha1 = "a".repeat(40);
    const sha256 = "b".repeat(64);
    for (const toolName of ["begin_review", "submit_review", "publish_artifact", "formal_review"] as const) {
      const tool = GITHUB_BOT_TOOLS.find(entry => entry.name === toolName)!;
      const schema = tool.schema.properties!.reviewedCommit as { pattern: string };
      const pattern = new RegExp(schema.pattern);
      expect(pattern.test(sha1), `${toolName} should accept SHA-1`).toBe(true);
      expect(pattern.test(sha256), `${toolName} should accept SHA-256`).toBe(true);
      expect(pattern.test(sha256.toUpperCase()), `${toolName} should accept uppercase SHA-256`).toBe(true);
      expect(pattern.test("c".repeat(39)), `${toolName} should reject 39 chars`).toBe(false);
      expect(pattern.test("c".repeat(52)), `${toolName} should reject 52 chars`).toBe(false);
      expect(pattern.test("c".repeat(65)), `${toolName} should reject 65 chars`).toBe(false);
      expect(pattern.test("g".repeat(64)), `${toolName} should reject non-hex SHA-256`).toBe(false);
    }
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

  it("refreshes stale GitHub bot tool schemas without resetting status, review, or quarantine", async () => {
    const f = await fixture();
    const endpointId = randomUUID();
    const [application] = await db.insert(toolApplications).values({ companyId: f.company.id, applicationKey: `chat:github:${endpointId}`, name: `GitHub ${endpointId}`, type: "chat", status: "active" }).returning();
    const [connection] = await db.insert(toolConnections).values({ companyId: f.company.id, applicationId: application.id, name: "GitHub", uid: `chat-github-${endpointId}`, connectionPurpose: "channel", transport: "chat_sdk", status: "active", enabled: true }).returning();
    const [endpoint] = await db.insert(chatEndpoints).values({ id: endpointId, companyId: f.company.id, connectionId: connection.id, provider: "github", publicId: randomUUID(), assignedAgentId: f.second.id, status: "active" }).returning();
    await db.transaction((tx) => syncGitHubBotTools(tx, endpoint!, "owner-user", true));

    const legacySchema = { type: "object", properties: { reviewedCommit: { type: "string", pattern: "^[a-fA-F0-9]{40}$" } }, required: ["reviewedCommit"], additionalProperties: false };
    const quarantinedAt = new Date("2026-12-01T00:00:00.000Z");
    const entries = await db.select().from(toolCatalogEntries).where(eq(toolCatalogEntries.connectionId, connection.id));
    const beginEntry = entries.find((entry) => entry.name === "github_bot:begin_review")!;
    const formalEntry = entries.find((entry) => entry.name === "github_bot:formal_review")!;

    await db.update(toolCatalogEntries).set({ inputSchema: legacySchema, versionHash: "legacy-hash", schemaHash: "legacy-hash" }).where(eq(toolCatalogEntries.id, beginEntry.id));
    await db.update(toolCatalogEntries).set({ inputSchema: legacySchema, versionHash: "legacy-hash", schemaHash: "legacy-hash", status: "disabled", quarantinedAt }).where(eq(toolCatalogEntries.id, formalEntry.id));

    const first = await refreshGitHubBotToolSchemas(db);
    expect(first.updatedEntries).toBe(2);

    const refreshed = await db.select().from(toolCatalogEntries).where(eq(toolCatalogEntries.connectionId, connection.id));
    const refreshedBegin = refreshed.find((entry) => entry.id === beginEntry.id)!;
    const refreshedFormal = refreshed.find((entry) => entry.id === formalEntry.id)!;
    const beginTool = GITHUB_BOT_TOOLS.find((tool) => tool.name === "begin_review")!;
    expect(refreshedBegin.inputSchema).toEqual(beginTool.schema);
    expect(refreshedBegin.schemaHash).not.toBe("legacy-hash");
    expect(refreshedBegin.status).toBe("active");
    expect(refreshedBegin.reviewedByUserId).toBe("owner-user");
    expect(refreshedBegin.quarantinedAt).toBeNull();
    expect(refreshedFormal.status).toBe("disabled");
    expect(refreshedFormal.quarantinedAt?.toISOString()).toBe(quarantinedAt.toISOString());

    const second = await refreshGitHubBotToolSchemas(db);
    expect(second.updatedEntries).toBe(0);
  });
});
