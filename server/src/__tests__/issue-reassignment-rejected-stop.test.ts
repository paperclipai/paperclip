import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  chatConversations,
  chatEndpoints,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueRelations,
  issues,
  toolApplications,
  toolConnections,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping rejected-reassignment stop tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("a refused reassignment does not stop the assignee's run", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companySequence = 0;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-reassign-refused-");
    db = createDb(tempDb.connectionString);
  }, 30_000);

  afterAll(async () => {
    await db?.$client.end();
    await tempDb?.cleanup();
  });

  function app(companyId: string) {
    const testApp = express();
    testApp.use(express.json());
    testApp.use((req, _res, next) => {
      (req as any).actor = {
        type: "board",
        source: "session",
        userId: "board-owner",
        companyIds: [companyId],
        memberships: [{ companyId, status: "active", membershipRole: "owner" }],
        isInstanceAdmin: false,
      };
      next();
    });
    testApp.use("/api", issueRoutes(db, {} as any, {}));
    testApp.use(errorHandler);
    return testApp;
  }

  async function seed(status: "todo" | "in_progress" = "in_progress", options: { conversation?: boolean } = {}) {
    const companyId = randomUUID();
    const ownerId = randomUUID();
    const targetId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const issuePrefix = `RRS${++companySequence}`;
    await db.insert(companies).values({
      id: companyId, name: "Refused reassign Co", issuePrefix, requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values([ownerId, targetId].map((id, index) => ({
      id, companyId, name: index === 0 ? "Owner" : "Target", role: "engineer",
      status: "idle", adapterType: "paperclip_runner", adapterConfig: {},
      runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } }, permissions: {},
    })));
    await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: "board-owner", status: "active", membershipRole: "owner",
    });
    await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId: ownerId, invocationSource: "assignment", triggerDetail: "system",
      status: "running", startedAt: new Date(), contextSnapshot: { issueId, wakeReason: "issue_assigned" },
    });
    await db.insert(issues).values({
      id: issueId, companyId, identifier: `${issuePrefix}-1`, title: "Ship the fix", status,
      priority: "medium", assigneeAgentId: ownerId, executionRunId: runId,
      ...(options.conversation ? {
        conversationAgentId: ownerId, conversationUserId: "board-owner", conversationState: "active",
      } : {}),
    });
    return { companyId, ownerId, targetId, issueId, runId, issuePrefix };
  }

  async function expectUntouched(f: Awaited<ReturnType<typeof seed>>) {
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
    expect({ status: run!.status, errorCode: run!.errorCode }).toEqual({ status: "running", errorCode: null });
    const [issue] = await db.select().from(issues).where(eq(issues.id, f.issueId));
    expect({ assigneeAgentId: issue!.assigneeAgentId, executionRunId: issue!.executionRunId })
      .toEqual({ assigneeAgentId: f.ownerId, executionRunId: f.runId });
  }

  it("keeps the run when the patch would leave two assignees", async () => {
    const f = await seed();
    const res = await request(app(f.companyId)).patch(`/api/issues/${f.issueId}`)
      .send({ assigneeUserId: "board-owner" });
    expect(res.status).toBe(422);
    expect(res.body.error).toBe("Issue can only have one assignee");
    await expectUntouched(f);
  });

  it("keeps the run when the patch would leave an in_progress task with no assignee", async () => {
    const f = await seed();
    const res = await request(app(f.companyId)).patch(`/api/issues/${f.issueId}`)
      .send({ assigneeAgentId: null, status: "in_progress" });
    expect(res.status).toBe(422);
    expect(res.body.error).toBe("in_progress issues require an assignee");
    await expectUntouched(f);
  });

  it("keeps the run when the new assignee would start a task with an open blocker", async () => {
    const f = await seed("todo");
    const blockerId = randomUUID();
    await db.insert(issues).values({
      id: blockerId, companyId: f.companyId, identifier: `${f.issuePrefix}-2`, title: "Blocker",
      status: "todo", priority: "medium",
    });
    await db.insert(issueRelations).values({
      companyId: f.companyId, issueId: blockerId, relatedIssueId: f.issueId, type: "blocks",
    } as never);
    const res = await request(app(f.companyId)).patch(`/api/issues/${f.issueId}`)
      .send({ assigneeAgentId: f.targetId, status: "in_progress" });
    expect(res.status).toBe(422);
    expect(res.body.error).toBe("Issue is blocked by unresolved blockers");
    await expectUntouched(f);
  });

  it("keeps the run when the task is a conversation that cannot change hands", async () => {
    const f = await seed("in_progress", { conversation: true });
    const res = await request(app(f.companyId)).patch(`/api/issues/${f.issueId}`)
      .send({ assigneeAgentId: f.targetId });
    expect(res.status).toBe(422);
    expect(res.body.error).toMatch(/Conversation identity is fixed/);
    await expectUntouched(f);
  });

  it("keeps the run when the task is bound to an external channel", async () => {
    const f = await seed();
    const endpointId = randomUUID();
    const applicationId = randomUUID();
    const connectionId = randomUUID();
    await db.insert(toolApplications).values({ id: applicationId, companyId: f.companyId, name: "Slack", type: "chat" });
    await db.insert(toolConnections).values({
      id: connectionId, companyId: f.companyId, applicationId, name: "Slack",
      uid: connectionId, transport: "chat_sdk", connectionPurpose: "channel",
    });
    await db.insert(chatEndpoints).values({
      id: endpointId, companyId: f.companyId, connectionId, provider: "slack",
      publicId: randomUUID(), assignedAgentId: f.ownerId,
    });
    await db.insert(chatConversations).values({
      companyId: f.companyId, endpointId, issueId: f.issueId,
      externalConversationId: randomUUID(), externalLabel: "Support thread",
    });
    const res = await request(app(f.companyId)).patch(`/api/issues/${f.issueId}`)
      .send({ assigneeAgentId: f.targetId });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("chat_binding_agent_locked");
    await expectUntouched(f);
  });

  it("keeps the run when the patch names a project workspace that no longer exists", async () => {
    const f = await seed();
    const res = await request(app(f.companyId)).patch(`/api/issues/${f.issueId}`)
      .send({ assigneeAgentId: f.targetId, projectWorkspaceId: randomUUID() });
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Project workspace not found");
    await expectUntouched(f);
  });

  it("still stops the run and reassigns when the patch is valid", async () => {
    const f = await seed();
    await request(app(f.companyId)).patch(`/api/issues/${f.issueId}`)
      .send({ assigneeAgentId: f.targetId }).expect(200);
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
    expect(run).toMatchObject({ status: "cancelled", errorCode: "issue_reassigned" });
    const [issue] = await db.select().from(issues).where(eq(issues.id, f.issueId));
    expect(issue!.assigneeAgentId).toBe(f.targetId);
  });
});
