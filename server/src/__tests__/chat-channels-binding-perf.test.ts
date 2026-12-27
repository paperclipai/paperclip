import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import {
  agents, aiConnectionPools, authUsers, chatConversations, chatEndpoints, companies,
  companyMemberships, createDb, heartbeatRuns, issues, principalPermissionGrants,
  toolApplications, toolConnections, type Db,
} from "@paperclipai/db";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/error-handler.js";
import { chatChannelRoutes } from "../routes/chat-channels.js";
import { chatChannelService } from "../services/chat-channels.js";
import { connectionManagementService } from "../services/connection-management.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import {
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
  type EmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

describeDb("GET /api/issues/:issueId/chat-binding auth context reuse (Postgres)", () => {
  let pg: EmbeddedPostgresTestDatabase;
  let db: Db;
  let meter: ReturnType<typeof meterDatabaseStatements>;
  let companyId: string;
  let otherCompanyId: string;
  let appId: string;
  let agentId: string;
  let otherAgentId: string;
  let connectionId: string;
  let otherConnectionId: string;
  let endpointId: string;
  let issueId: string;
  let otherIssueId: string;
  let runId: string;
  const userId = `user-${randomUUID()}`;
  const nonMemberUserId = `nonmember-${randomUUID()}`;

  async function measure<T>(work: () => Promise<T>) {
    const before = meter.read();
    meter.startLog();
    try {
      const result = await work();
      const statements = meter.stopLog();
      const after = meter.read();
      return { result, statements, waits: after.waits - before.waits };
    } catch (error) {
      meter.stopLog();
      throw error;
    }
  }

  function buildApp(actor: Express.Request["actor"]) {
    const app = express();
    app.use((req, _res, next) => { req.actor = actor; next(); });
    const heartbeat = { wakeup: vi.fn() };
    app.use("/api", chatChannelRoutes(db, { heartbeat, service: chatChannelService(db, { heartbeat }) }));
    app.use(errorHandler);
    return app;
  }

  beforeAll(async () => {
    pg = await startEmbeddedPostgresTestDatabase("paperclip-chat-binding-perf-");
    db = createDb(pg.connectionString);
    meter = meterDatabaseStatements(db, pg.connectionString);

    const now = new Date();
    await db.insert(authUsers).values([
      { id: userId, name: "Board User", email: `${userId}@example.com`, emailVerified: true, createdAt: now, updatedAt: now },
      { id: nonMemberUserId, name: "Outside User", email: `${nonMemberUserId}@example.com`, emailVerified: true, createdAt: now, updatedAt: now },
    ]);
    const [c1, c2] = await db.insert(companies).values([
      { name: "Primary Co", issuePrefix: "PRM" },
      { name: "Other Co", issuePrefix: "OTH" },
    ]).returning();
    companyId = c1!.id;
    otherCompanyId = c2!.id;

    const [a1, a2] = await db.insert(agents).values([
      { companyId, name: "Primary Agent", adapterType: "process", status: "idle" },
      { companyId: otherCompanyId, name: "Other Agent", adapterType: "process", status: "idle" },
    ]).returning();
    agentId = a1!.id;
    otherAgentId = a2!.id;

    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: userId, membershipRole: "operator", status: "active" },
      { companyId, principalType: "agent", principalId: agentId, membershipRole: "member", status: "active" },
    ]);
    await db.insert(principalPermissionGrants).values([
      { companyId, principalType: "agent", principalId: agentId, permissionKey: "tools:manage_connections", scope: null },
      { companyId, principalType: "user", principalId: userId, permissionKey: "agents:configure", scope: null },
    ]);

    const [ta1, ta2] = await db.insert(toolApplications).values([
      { companyId, name: "Primary App", type: "mcp_http" },
      { companyId: otherCompanyId, name: "Other App", type: "mcp_http" },
    ]).returning();
    appId = ta1!.id;

    const [conn1, conn2] = await db.insert(toolConnections).values([
      { companyId, applicationId: appId, uid: randomUUID(), name: "Slack Bot", connectionPurpose: "channel", transport: "chat_sdk", authKind: "none", createdByUserId: userId },
      { companyId: otherCompanyId, applicationId: ta2!.id, uid: randomUUID(), name: "Other Bot", connectionPurpose: "channel", transport: "chat_sdk", authKind: "none", createdByUserId: userId },
    ]).returning();
    connectionId = conn1!.id;
    otherConnectionId = conn2!.id;

    const [ep] = await db.insert(chatEndpoints).values({
      companyId, connectionId, provider: "slack", publicId: `pub-${randomUUID()}`, assignedAgentId: agentId,
    }).returning();
    endpointId = ep!.id;

    const [i1, i2] = await db.insert(issues).values([
      { companyId, title: "Bound task", status: "in_progress", priority: "medium", assigneeAgentId: agentId },
      { companyId: otherCompanyId, title: "Foreign task", status: "in_progress", priority: "medium", assigneeAgentId: otherAgentId },
    ]).returning();
    issueId = i1!.id;
    otherIssueId = i2!.id;

    await db.insert(chatConversations).values({
      companyId, endpointId, issueId, externalConversationId: "C123", externalThreadId: "1710000000.000200", externalLabel: "#engineering",
    });
    const [run] = await db.insert(heartbeatRuns).values({
      companyId, agentId, invocationSource: "assignment", status: "running",
      responsibleUserId: userId, issueId, contextSnapshot: { issueId },
    }).returning();
    runId = run!.id;
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterEach(() => { delete process.env.PAPERCLIP_MEMBERSHIP_READ_CACHE_TTL_MS; });
  afterAll(async () => { meter?.uninstall(); await pg?.cleanup(); });

  it("reuses guard auth context for board callers without re-querying admin or membership and verifies connection + agent in parallel", async () => {
    process.env.PAPERCLIP_MEMBERSHIP_READ_CACHE_TTL_MS = "0";
    const boardActor: Express.Request["actor"] = { type: "board", source: "session", userId, companyIds: [companyId] };
    const { result, statements } = await measure(() =>
      request(buildApp(boardActor)).get(`/api/issues/${issueId}/chat-binding`).expect(200),
    );
    expect(result.body.endpointId).toBe(endpointId);
    expect(statements.filter((s) => s.sql.includes('"instance_user_roles"'))).toHaveLength(1);
    expect(statements.filter((s) => s.sql.includes('"company_memberships"'))).toHaveLength(1);
    expect(statements.filter((s) => s.sql.includes('"tool_connections"'))).toHaveLength(1);
    expect(statements.filter((s) => s.sql.includes('"agents"'))).toHaveLength(1);

    const management = connectionManagementService(db);
    const guardCtx = await management.authorize(boardActor, "connections:read", {
      type: "connection_management", companyId, purpose: "chat", operation: "GET /issues/:issueId/chat-binding", readOnly: true,
    }, { mutation: false });
    const parallel = await measure(() =>
      management.authorize(boardActor, "connections:read", {
        ...guardCtx.resource, connectionId, targetAgentId: agentId,
      }, { mutation: false, readContext: guardCtx }),
    );
    expect(parallel.statements).toHaveLength(2);
    expect(parallel.waits).toBe(1);
  });

  it("enforces 401/403/404 denials, foreign-company ownership, AI pool expansion, and fresh reauthorize on real Postgres", async () => {
    process.env.PAPERCLIP_MEMBERSHIP_READ_CACHE_TTL_MS = "0";
    const boardActor: Express.Request["actor"] = { type: "board", source: "session", userId, companyIds: [companyId] };
    const noMemberActor: Express.Request["actor"] = { type: "board", source: "session", userId: nonMemberUserId, companyIds: [companyId] };

    const unauth = await measure(() =>
      request(buildApp({ type: "none", source: "none" })).get(`/api/issues/${issueId}/chat-binding`).expect(401),
    );
    expect(unauth.statements).toHaveLength(0);

    const noMember = await measure(() =>
      request(buildApp(noMemberActor)).get(`/api/issues/${issueId}/chat-binding`).expect(403),
    );
    expect(noMember.statements.filter((s) => s.sql.includes('"chat_conversations"'))).toHaveLength(0);

    const foreignIssue = await measure(() =>
      request(buildApp(boardActor)).get(`/api/issues/${otherIssueId}/chat-binding`).expect(404),
    );
    expect(foreignIssue.statements.filter((s) => s.sql.includes('"chat_conversations"'))).toHaveLength(0);

    const management = connectionManagementService(db);
    const guardCtx = await management.authorize(boardActor, "connections:read", {
      type: "connection_management", companyId, purpose: "chat", operation: "GET /issues/:issueId/chat-binding", readOnly: true,
    }, { mutation: false });

    await expect(management.authorize(boardActor, "connections:read", {
      ...guardCtx.resource, connectionId: otherConnectionId, targetAgentId: agentId,
    }, { mutation: false, readContext: guardCtx })).rejects.toThrow("Connection is unavailable in this company");

    await expect(management.authorize(boardActor, "connections:read", {
      ...guardCtx.resource, connectionId, targetAgentId: otherAgentId,
    }, { mutation: false, readContext: guardCtx })).rejects.toThrow("Target agent is outside this company");

    const [aiPoolConn] = await db.insert(toolConnections).values({
      companyId, applicationId: appId, uid: randomUUID(), name: "AI Pool", connectionPurpose: "ai", transport: "runtime_auth", authKind: "none", createdByUserId: userId,
    }).returning();
    await db.insert(aiConnectionPools).values({
      id: aiPoolConn!.id,
      companyId,
      pluginKey: "test-ai",
      config: {
        strategy: "round_robin",
        members: [{ id: "m1", binding: { connectionId: otherConnectionId }, enabled: true }],
      } as never,
    });
    await expect(management.authorize(boardActor, "connections:read", {
      ...guardCtx.resource, connectionId: aiPoolConn!.id, targetAgentId: agentId,
    }, { mutation: false, readContext: guardCtx })).rejects.toThrow("Connection is unavailable in this company");

    const now = new Date();
    const ephemeralUserId = `ephemeral-${randomUUID()}`;
    await db.insert(authUsers).values({ id: ephemeralUserId, name: "Temp User", email: `${ephemeralUserId}@example.com`, emailVerified: true, createdAt: now, updatedAt: now });
    const [ephemeralMembership] = await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: ephemeralUserId, membershipRole: "operator", status: "active",
    }).returning();
    const tempActor: Express.Request["actor"] = { type: "board", source: "session", userId: ephemeralUserId, companyIds: [companyId] };
    const tempGuard = await management.authorize(tempActor, "connections:read", {
      type: "connection_management", companyId, purpose: "chat", operation: "GET /issues/:issueId/chat-binding", readOnly: true,
    }, { mutation: false });
    const boundCtx = await management.authorize(tempActor, "connections:read", {
      ...tempGuard.resource, connectionId, targetAgentId: agentId,
    }, { mutation: false, readContext: tempGuard });
    await db.delete(companyMemberships).where(eq(companyMemberships.id, ephemeralMembership!.id));
    await expect(boundCtx.reauthorize()).rejects.toThrow("Connection management requires an active, eligible company membership.");
  });

  it("reuses guard run-identity capture for agent callers without capabilityProbe", async () => {
    const agentActor: Express.Request["actor"] = {
      type: "agent", source: "agent_jwt", agentId, companyId, runId,
      onBehalfOfUserId: userId,
      onBehalfOfMemberships: [{ companyId, membershipRole: "operator", status: "active" }],
    };
    const { statements } = await measure(() =>
      request(buildApp(agentActor)).get(`/api/issues/${issueId}/chat-binding`).expect(200),
    );
    expect(statements.filter((s) => s.sql.includes('"run_identity_contexts"'))).toHaveLength(1);
  });
});
