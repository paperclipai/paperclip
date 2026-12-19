import express from "express";
import request from "supertest";
import { getTableName, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import {
  agents, authUsers, chatConversations, companyMemberships, heartbeatRuns,
  instanceUserRoles, issues, principalPermissionGrants, runIdentityContexts, toolConnections, type Db,
} from "@paperclipai/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/error-handler.js";
import { chatChannelRoutes } from "../routes/chat-channels.js";
import { chatChannelService } from "../services/chat-channels.js";

const companyId = "11111111-1111-4111-8111-111111111111";
const otherCompanyId = "99999999-9999-4999-8999-999999999999";
const issueId = "22222222-2222-4222-8222-222222222222";
const endpointId = "33333333-3333-4333-8333-333333333333";
const conversationId = "44444444-4444-4444-8444-444444444444";
const connectionId = "55555555-5555-4555-8555-555555555555";
const agentId = "66666666-6666-4666-8666-666666666666";
const runId = "77777777-7777-4777-8777-777777777777";
const userId = "test-board-user";
const pgDialect = new PgDialect();

const bindingRow = {
  conversationId, externalLabel: "#engineering", providerUrl: "https://slack.example/archives/C2/p2",
  isDirectMessage: false, externalThreadId: "1710000000.000200", endpointId, provider: "slack",
  botDisplayName: "EngBot", botUsername: "engbot", publicationState: null,
  endpointCompanyId: companyId, endpointConnectionId: connectionId, endpointAssignedAgentId: agentId,
};

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

function filterRowsByWhere(rows: Record<string, unknown>[], condition: SQL | undefined) {
  if (!condition) return rows;
  const { sql, params } = pgDialect.sqlToQuery(condition);
  const predicates: Array<{ column: string; value: unknown }> = [];
  const pattern = /"([a-z_]+)"\s*=\s*\$(\d+)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(sql)) !== null) {
    predicates.push({ column: match[1]!, value: params[Number(match[2]) - 1] });
  }
  const fieldForColumn: Record<string, string> = { id: "id", company_id: "companyId" };
  return rows.filter((row) =>
    predicates.every(({ column, value }) => {
      const field = fieldForColumn[column];
      return field === undefined || row[field] === value;
    }),
  );
}

type FixtureOptions = {
  actor: Express.Request["actor"];
  binding?: Record<string, unknown> | null;
  includeMembership?: boolean;
  includeToolConnection?: boolean;
  includeAgent?: boolean;
  connectionCompanyId?: string;
  agentCompanyId?: string;
  deferConnectionAndAgent?: boolean;
  issueCompanyId?: string;
};

function createTestApp(options: FixtureOptions) {
  const queriedTables: string[] = [];
  const deferredConnection = options.deferConnectionAndAgent ? createDeferred<Record<string, unknown>[]>() : null;
  const deferredAgent = options.deferConnectionAndAgent ? createDeferred<Record<string, unknown>[]>() : null;
  let connectionDispatched = false;
  let agentDispatched = false;
  let connectionResolved = false;
  let agentResolved = false;
  let dispatchedConcurrently = false;

  const toolConnectionRow = {
    id: connectionId, companyId: options.connectionCompanyId ?? companyId, connectionPurpose: "channel",
    credentialPolicy: "shared", createdByUserId: userId, config: {}, transportConfig: {},
  };
  const agentRow = { id: agentId, companyId: options.agentCompanyId ?? companyId, status: "idle" };

  const maybeResolveDeferred = () => {
    if (deferredConnection && deferredAgent && connectionDispatched && agentDispatched && !connectionResolved && !agentResolved) {
      dispatchedConcurrently = true;
      connectionResolved = true;
      agentResolved = true;
      deferredConnection.resolve([toolConnectionRow]);
      deferredAgent.resolve([agentRow]);
    }
  };

  const transaction = vi.fn((fn: (tx: unknown) => unknown) => fn(db));
  const db = {
    transaction,
    execute: vi.fn().mockResolvedValue([]),
    select: vi.fn(() => ({
      from(table: Parameters<typeof getTableName>[0]) {
        queriedTables.push(getTableName(table));
        let whereCondition: SQL | undefined;
        let resultPromise: Promise<Record<string, unknown>[]>;
        if (table === toolConnections && deferredConnection) {
          connectionDispatched = true;
          maybeResolveDeferred();
          setTimeout(() => {
            if (!connectionResolved) {
              connectionResolved = true;
              deferredConnection.resolve([toolConnectionRow]);
            }
          }, 25);
          resultPromise = deferredConnection.promise;
        } else if (table === agents && deferredAgent) {
          agentDispatched = true;
          maybeResolveDeferred();
          setTimeout(() => {
            if (!agentResolved) {
              agentResolved = true;
              deferredAgent.resolve([agentRow]);
            }
          }, 25);
          resultPromise = deferredAgent.promise;
        } else {
          const rows: Record<string, unknown>[] =
            table === issues
              ? [{ id: issueId, companyId: options.issueCompanyId ?? companyId, projectId: null, assigneeAgentId: agentId, status: "in_progress", workMode: "standard" }]
              : table === companyMemberships
                ? options.includeMembership === false ? [] : [
                    { companyId, principalType: "user", principalId: userId, membershipRole: "operator", status: "active" },
                    { companyId, principalType: "agent", principalId: agentId, membershipRole: "member", status: "active" },
                  ]
                : table === instanceUserRoles ? []
                : table === chatConversations ? (options.binding === null ? [] : [options.binding ?? bindingRow])
                : table === toolConnections ? (options.includeToolConnection === false ? [] : [toolConnectionRow])
                : table === agents ? (options.includeAgent === false ? [] : [agentRow])
                : table === heartbeatRuns ? [{ id: runId, companyId, agentId, status: "running", responsibleUserId: userId, issueId, contextSnapshot: { issueId } }]
                : table === runIdentityContexts ? []
                : table === authUsers ? [{ id: userId }]
                : table === principalPermissionGrants ? [{ companyId, principalType: "agent", principalId: agentId, permissionKey: "connections:read", scope: null }]
                : [];
          resultPromise = Promise.resolve(rows);
        }
        const evaluate = () =>
          table === toolConnections || table === agents
            ? resultPromise.then((rows) => filterRowsByWhere(rows, whereCondition))
            : resultPromise;
        const query = {
          innerJoin: () => query,
          leftJoin: () => query,
          where: (condition?: SQL) => { whereCondition = condition; return query; },
          orderBy: () => query,
          for: () => query,
          limit: () => evaluate(),
          then: (resolve: (value: unknown[]) => unknown, reject: (err: unknown) => unknown) =>
            evaluate().then(resolve, reject),
        };
        return query;
      },
    })),
  } as unknown as Db;

  const app = express();
  app.use((req, _res, next) => { req.actor = options.actor; next(); });
  const heartbeat = { wakeup: vi.fn() };
  const service = chatChannelService(db, { heartbeat });
  app.use("/api", chatChannelRoutes(db, { heartbeat, service }));
  app.use(errorHandler);
  return {
    app,
    queriedTables,
    getDispatchedConcurrently: () => dispatchedConcurrently,
    getTransactionCalls: () => transaction.mock.calls.length,
  };
}

describe("GET /api/issues/:issueId/chat-binding auth context reuse", () => {
  const boardActor: Express.Request["actor"] = {
    type: "board",
    source: "session",
    userId,
    companyIds: [companyId],
  };

  afterEach(() => { delete process.env.PAPERCLIP_MEMBERSHIP_READ_CACHE_TTL_MS; });

  it("reuses guard auth context for board callers without re-querying admin or membership and verifies connection + agent in parallel", async () => {
    process.env.PAPERCLIP_MEMBERSHIP_READ_CACHE_TTL_MS = "0";
    const fixture = createTestApp({ actor: boardActor, deferConnectionAndAgent: true });
    const res = await request(fixture.app).get(`/api/issues/${issueId}/chat-binding`).expect(200);
    expect(res.body.endpointId).toBe(endpointId);
    expect(fixture.queriedTables.filter((t) => t === "instance_user_roles")).toHaveLength(1);
    expect(fixture.queriedTables.filter((t) => t === "company_memberships")).toHaveLength(1);
    expect(fixture.queriedTables.filter((t) => t === "tool_connections")).toHaveLength(1);
    expect(fixture.queriedTables.filter((t) => t === "agents")).toHaveLength(1);
    expect(fixture.getDispatchedConcurrently()).toBe(true);
  });

  it("enforces 401/403/404 denials including foreign-company connection and agent rows", async () => {
    const unauth = createTestApp({ actor: { type: "none", source: "none" } });
    await request(unauth.app).get(`/api/issues/${issueId}/chat-binding`).expect(401);
    expect(unauth.queriedTables).toHaveLength(0);

    const noMembership = createTestApp({ actor: boardActor, includeMembership: false });
    await request(noMembership.app).get(`/api/issues/${issueId}/chat-binding`).expect(403);
    expect(noMembership.queriedTables.filter((t) => t === "chat_conversations")).toHaveLength(0);

    const foreignIssue = createTestApp({ actor: boardActor, issueCompanyId: otherCompanyId });
    await request(foreignIssue.app).get(`/api/issues/${issueId}/chat-binding`).expect(404);
    expect(foreignIssue.queriedTables.filter((t) => t === "chat_conversations")).toHaveLength(0);

    const foreignEndpoint = createTestApp({ actor: boardActor, binding: { ...bindingRow, endpointCompanyId: otherCompanyId } });
    await request(foreignEndpoint.app).get(`/api/issues/${issueId}/chat-binding`).expect(404);

    for (const opts of [{ includeToolConnection: false }, { connectionCompanyId: otherCompanyId }]) {
      const res = await request(createTestApp({ actor: boardActor, ...opts }).app).get(`/api/issues/${issueId}/chat-binding`).expect(403);
      expect(res.body.error).toBe("Connection is unavailable in this company");
    }
    for (const opts of [{ includeAgent: false }, { agentCompanyId: otherCompanyId }]) {
      const res = await request(createTestApp({ actor: boardActor, ...opts }).app).get(`/api/issues/${issueId}/chat-binding`).expect(403);
      expect(res.body.error).toBe("Target agent is outside this company");
    }
  });

  it("reuses guard run-identity context for agent callers instead of re-querying run identity", async () => {
    const agentActor: Express.Request["actor"] = {
      type: "agent",
      source: "agent_jwt",
      agentId,
      companyId,
      runId,
      onBehalfOfUserId: userId,
      onBehalfOfMemberships: [{ companyId, membershipRole: "operator", status: "active" }],
    };
    const fixture = createTestApp({ actor: agentActor });
    await request(fixture.app).get(`/api/issues/${issueId}/chat-binding`).expect(200);
    expect(fixture.getTransactionCalls()).toBe(1);
    expect(fixture.queriedTables.filter((t) => t === "run_identity_contexts")).toHaveLength(1);
  });
});
