import express from "express";
import request from "supertest";
import { getTableName, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import {
  agents,
  approvals,
  chatConversations,
  chatEndpoints,
  companyMemberships,
  instanceUserRoles,
  issueApprovals,
  issueWorkProducts,
  issues,
  toolConnections,
  workspaceRuntimeServices,
  type Db,
} from "@paperclipai/db";
import { describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/error-handler.js";
import { chatChannelRoutes } from "../routes/chat-channels.js";
import * as chatChannelBinding from "../services/chat-channel-binding.js";
import { chatChannelService } from "../services/chat-channels.js";
import { issueApprovalService } from "../services/issue-approvals.js";
import { workProductService } from "../services/work-products.js";

const companyId = "11111111-1111-4111-8111-111111111111";
const otherCompanyId = "99999999-9999-4999-8999-999999999999";
const issueId = "22222222-2222-4222-8222-222222222222";
const issueId2 = "22222222-2222-4222-8222-222222222223";
const approvalId = "33333333-3333-4333-8333-333333333333";
const endpointId = "44444444-4444-4444-8444-444444444444";
const conversationId = "55555555-5555-4555-8555-555555555555";
const connectionId = "66666666-6666-4666-8666-666666666666";
const agentId = "77777777-7777-4777-8777-777777777777";
const runtimeServiceId = "88888888-8888-4888-8888-888888888888";

const dialect = new PgDialect();

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function workProductRow(overrides: Record<string, unknown> = {}) {
  const now = new Date("2026-12-15T00:00:00.000Z");
  return {
    id: "wp-1",
    companyId,
    projectId: null,
    issueId,
    executionWorkspaceId: null,
    runtimeServiceId: null,
    type: "pull_request",
    provider: "github",
    externalId: null,
    title: "PR 1",
    url: "https://example.com/pr/1",
    status: "open",
    reviewState: "draft",
    isPrimary: true,
    healthStatus: "unknown",
    summary: null,
    metadata: null,
    sourceTrust: null,
    createdByRunId: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe("chat-channel-binding single-query optimization", () => {
  it("narrows getExternalChannelBindingSummary projection instead of selecting full tables", async () => {
    const capturedSelections: Array<Record<string, unknown> | undefined> = [];
    const db = {
      select: vi.fn((fields?: Record<string, unknown>) => {
        capturedSelections.push(fields);
        const query = {
          from: () => query,
          innerJoin: () => query,
          leftJoin: () => query,
          where: () => query,
          orderBy: () => query,
          limit: () =>
            Promise.resolve([
              {
                conversationId,
                externalLabel: "#general",
                providerUrl: "https://slack.example/archives/C1/p1",
                isDirectMessage: false,
                externalThreadId: "1710000000.000100",
                endpointId,
                provider: "slack",
                botDisplayName: "ClipBot",
                botUsername: "clipbot",
                publicationState: "delivered",
              },
            ]),
        };
        return query;
      }),
    } as unknown as Db;

    const summary = await chatChannelBinding.getExternalChannelBindingSummary(
      db,
      companyId,
      issueId,
    );

    expect(summary).toEqual({
      endpointId,
      provider: "slack",
      botLabel: "ClipBot",
      externalLabel: "#general",
      externalUrl: "https://slack.example/archives/C1/p1",
      conversationId,
      publicationState: "delivered",
      assignedAgentLocked: true,
    });
    expect(capturedSelections).toHaveLength(1);
    const fields = capturedSelections[0] ?? {};
    expect(Object.values(fields)).not.toContain(chatConversations);
    expect(Object.values(fields)).not.toContain(chatEndpoints);
  });

  it("exposes getExternalChannelBindingWithEndpointAuth returning binding and endpoint auth in 1 query", async () => {
    const fn = (
      chatChannelBinding as unknown as {
        getExternalChannelBindingWithEndpointAuth?: (
          db: Db,
          companyId: string,
          issueId: string,
        ) => Promise<{
          binding: unknown;
          endpoint: {
            id: string;
            companyId: string;
            connectionId: string;
            assignedAgentId: string;
          };
        } | null>;
      }
    ).getExternalChannelBindingWithEndpointAuth;
    expect(typeof fn).toBe("function");

    const whereClauses: string[] = [];
    const select = vi.fn(() => {
      const query = {
        from: () => query,
        innerJoin: () => query,
        leftJoin: () => query,
        where: (condition: SQL) => {
          whereClauses.push(dialect.sqlToQuery(condition).sql);
          return query;
        },
        orderBy: () => query,
        limit: () =>
          Promise.resolve([
            {
              conversationId,
              externalLabel: "DM with Alice",
              providerUrl: "https://t.me/alice",
              isDirectMessage: true,
              externalThreadId: "telegram:42",
              endpointId,
              provider: "telegram",
              botDisplayName: "TeleBot",
              botUsername: "tele_bot",
              publicationState: "queued",
              endpointCompanyId: companyId,
              endpointConnectionId: connectionId,
              endpointAssignedAgentId: agentId,
            },
          ]),
      };
      return query;
    });

    const result = await fn!({ select } as unknown as Db, companyId, issueId);
    expect(select).toHaveBeenCalledTimes(1);
    expect(whereClauses).toHaveLength(1);
    expect(whereClauses[0]).toContain('"chat_conversations"."company_id"');
    expect(whereClauses[0]).toContain('"chat_conversations"."issue_id"');
    expect(result).toEqual({
      binding: {
        endpointId,
        provider: "telegram",
        botLabel: "TeleBot",
        externalLabel: "DM with Alice",
        externalUrl: "https://t.me/tele_bot",
        conversationId,
        publicationState: "queued",
        assignedAgentLocked: true,
      },
      endpoint: {
        id: endpointId,
        companyId,
        connectionId,
        assignedAgentId: agentId,
      },
    });
  });

  it("serves GET /api/issues/:issueId/chat-binding in 1 binding query with injected chatChannelService and enforces cross-company denial", async () => {
    const boardActor: Express.Request["actor"] = {
      type: "board",
      source: "session",
      userId: "test-board-user",
      companyIds: [companyId],
    };

    function createRouteApp(
      actor: Express.Request["actor"],
      bindingRow: Record<string, unknown> | null,
      options: { includeToolConnection?: boolean } = {},
    ) {
      const queriedTables: string[] = [];
      const db = {
        select: vi.fn(() => ({
          from(table: Parameters<typeof getTableName>[0]) {
            const name = getTableName(table);
            queriedTables.push(name);
            const rows =
              table === issues
                ? [{ id: issueId, companyId, projectId: null }]
                : table === companyMemberships
                  ? [
                      {
                        companyId,
                        principalType: "user",
                        principalId: "test-board-user",
                        membershipRole: "operator",
                        status: "active",
                      },
                    ]
                  : table === instanceUserRoles
                    ? []
                    : table === chatConversations
                      ? bindingRow
                        ? [bindingRow]
                        : []
                      : table === toolConnections && options.includeToolConnection !== false
                        ? [
                            {
                              id: connectionId,
                              companyId,
                              connectionPurpose: "channel",
                              credentialPolicy: "shared",
                              config: {},
                              transportConfig: {},
                            },
                          ]
                        : table === agents
                          ? [{ id: agentId }]
                          : [];
            const query = {
              innerJoin: () => query,
              leftJoin: () => query,
              where: () => query,
              orderBy: () => query,
              limit: () => Promise.resolve(rows),
              then: (
                resolve: (value: unknown[]) => unknown,
                reject: (err: unknown) => unknown,
              ) => Promise.resolve(rows).then(resolve, reject),
            };
            return query;
          },
        })),
      } as unknown as Db;

      const instance = express();
      instance.use((req, _res, next) => {
        req.actor = actor;
        next();
      });
      const heartbeat = { wakeup: vi.fn() };
      const chatChannels = chatChannelService(db, { heartbeat });
      instance.use(
        "/api",
        chatChannelRoutes(db, {
          heartbeat,
          service: chatChannels,
        }),
      );
      instance.use(errorHandler);
      return { instance, queriedTables };
    }

    const row = {
      conversationId,
      externalLabel: "#engineering",
      providerUrl: "https://slack.example/archives/C2/p2",
      isDirectMessage: false,
      externalThreadId: "1710000000.000200",
      endpointId,
      provider: "slack",
      botDisplayName: "EngBot",
      botUsername: "engbot",
      publicationState: null,
      endpointCompanyId: companyId,
      endpointConnectionId: connectionId,
      endpointAssignedAgentId: agentId,
    };

    const allowed = createRouteApp(boardActor, row);
    const res = await request(allowed.instance)
      .get(`/api/issues/${issueId}/chat-binding`)
      .expect(200);
    expect(res.body).toEqual({
      endpointId,
      provider: "slack",
      botLabel: "EngBot",
      externalLabel: "#engineering",
      externalUrl: "https://slack.example/archives/C2/p2",
      conversationId,
      publicationState: null,
      assignedAgentLocked: true,
    });
    // Only 1 issues query (in managementGuard) and 1 chat_conversations query (no follow-up chat_endpoints or extra issues read).
    expect(allowed.queriedTables.filter((t) => t === "chat_conversations")).toHaveLength(1);
    expect(allowed.queriedTables.filter((t) => t === "chat_endpoints")).toHaveLength(0);
    expect(allowed.queriedTables.filter((t) => t === "issues")).toHaveLength(1);

    // Cross-company endpoint row must still be denied (404) identically to the injected-service path.
    const crossCompany = createRouteApp(boardActor, {
      ...row,
      endpointCompanyId: otherCompanyId,
    });
    await request(crossCompany.instance)
      .get(`/api/issues/${issueId}/chat-binding`)
      .expect(404);

    // Endpoint connection authorization denial (403) must remain enforced.
    const deniedAuth = createRouteApp(boardActor, row, { includeToolConnection: false });
    await request(deniedAuth.instance)
      .get(`/api/issues/${issueId}/chat-binding`)
      .expect(403);

    // Unbound issue returns null with 1 binding query and 0 follow-up queries.
    const unbound = createRouteApp(boardActor, null);
    await request(unbound.instance)
      .get(`/api/issues/${issueId}/chat-binding`)
      .expect(200, "null");
    expect(unbound.queriedTables.filter((t) => t === "chat_conversations")).toHaveLength(1);
    expect(unbound.queriedTables.filter((t) => t === "chat_endpoints")).toHaveLength(0);
    expect(unbound.queriedTables.filter((t) => t === "tool_connections")).toHaveLength(0);
  });
});

describe("issueApprovalService narrowed + parallel reads", () => {
  it("listApprovalsForIssue narrows issue select and runs in parallel with issueApprovals", async () => {
    const issueDeferred = createDeferred<Array<{ id: string; companyId: string }>>();
    const approvalsDeferred = createDeferred<Array<Record<string, unknown>>>();
    const capturedSelections: Array<{ table: string; fields: Record<string, unknown> | undefined }> = [];

    const db = {
      select: vi.fn((fields?: Record<string, unknown>) => ({
        from(table: Parameters<typeof getTableName>[0]) {
          const tableName = getTableName(table);
          capturedSelections.push({ table: tableName, fields });
          const query = {
            innerJoin: () => query,
            where: () => query,
            orderBy: () => query,
            then: (
              resolve: (value: unknown) => unknown,
              reject: (err: unknown) => unknown,
            ) => {
              if (table === issues) return issueDeferred.promise.then(resolve, reject);
              if (table === issueApprovals) return approvalsDeferred.promise.then(resolve, reject);
              throw new Error(`Unexpected table: ${tableName}`);
            },
          };
          return query;
        },
      })),
    } as unknown as Db;

    const svc = issueApprovalService(db);
    const pending = svc.listApprovalsForIssue(issueId);

    // Both queries must be dispatched immediately in parallel before either resolves.
    expect(capturedSelections.map((s) => s.table)).toEqual(["issues", "issue_approvals"]);
    expect(Object.keys(capturedSelections[0]!.fields ?? {}).sort()).toEqual(["companyId", "id"]);

    issueDeferred.resolve([{ id: issueId, companyId }]);
    approvalsDeferred.resolve([
      {
        id: approvalId,
        companyId,
        type: "hire_agent",
        requestedByAgentId: null,
        requestedByUserId: "user-1",
        status: "pending",
        payload: { apiKey: "secret-value", role: "engineer" },
        decisionNote: null,
        decidedByUserId: null,
        decidedAt: null,
        createdAt: new Date("2026-12-15T00:00:00.000Z"),
        updatedAt: new Date("2026-12-15T00:00:00.000Z"),
      },
    ]);

    const result = await pending;
    expect(result).toHaveLength(1);
    expect(result[0]!.id).toBe(approvalId);
  });

  it("listApprovalsForIssue still throws 404 when issue does not exist", async () => {
    const db = {
      select: vi.fn(() => ({
        from(table: Parameters<typeof getTableName>[0]) {
          const rows = table === issues ? [] : [];
          const query = {
            innerJoin: () => query,
            where: () => query,
            orderBy: () => query,
            then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
              Promise.resolve(rows).then(resolve, reject),
          };
          return query;
        },
      })),
    } as unknown as Db;

    await expect(issueApprovalService(db).listApprovalsForIssue(issueId)).rejects.toMatchObject({
      status: 404,
      message: "Issue not found",
    });
  });

  it("listIssuesForApproval narrows approval select and runs in parallel with issueApprovals", async () => {
    const approvalDeferred = createDeferred<Array<{ id: string; companyId: string }>>();
    const issuesDeferred = createDeferred<Array<Record<string, unknown>>>();
    const capturedSelections: Array<{ table: string; fields: Record<string, unknown> | undefined }> = [];

    const db = {
      select: vi.fn((fields?: Record<string, unknown>) => ({
        from(table: Parameters<typeof getTableName>[0]) {
          const tableName = getTableName(table);
          capturedSelections.push({ table: tableName, fields });
          const query = {
            innerJoin: () => query,
            where: () => query,
            orderBy: () => query,
            then: (
              resolve: (value: unknown) => unknown,
              reject: (err: unknown) => unknown,
            ) => {
              if (table === approvals) return approvalDeferred.promise.then(resolve, reject);
              if (table === issueApprovals) return issuesDeferred.promise.then(resolve, reject);
              throw new Error(`Unexpected table: ${tableName}`);
            },
          };
          return query;
        },
      })),
    } as unknown as Db;

    const svc = issueApprovalService(db);
    const pending = svc.listIssuesForApproval(approvalId);

    expect(capturedSelections.map((s) => s.table)).toEqual(["approvals", "issue_approvals"]);
    expect(Object.keys(capturedSelections[0]!.fields ?? {}).sort()).toEqual(["companyId", "id"]);

    approvalDeferred.resolve([{ id: approvalId, companyId }]);
    issuesDeferred.resolve([{ id: issueId, companyId, title: "Linked task" }]);

    const result = await pending;
    expect(result).toEqual([{ id: issueId, companyId, title: "Linked task" }]);
  });

  it("link narrows issue and approval checks and preserves 422 cross-company error", async () => {
    const capturedSelections: Array<{ table: string; fields: Record<string, unknown> | undefined }> = [];
    const db = {
      select: vi.fn((fields?: Record<string, unknown>) => ({
        from(table: Parameters<typeof getTableName>[0]) {
          const tableName = getTableName(table);
          capturedSelections.push({ table: tableName, fields });
          const rows =
            table === issues
              ? [{ id: issueId, companyId }]
              : table === approvals
                ? [{ id: approvalId, companyId: otherCompanyId }]
                : [];
          const query = {
            where: () => query,
            then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
              Promise.resolve(rows).then(resolve, reject),
          };
          return query;
        },
      })),
    } as unknown as Db;

    await expect(issueApprovalService(db).link(issueId, approvalId)).rejects.toMatchObject({
      status: 422,
      message: "Issue and approval must belong to the same company",
    });
    expect(capturedSelections.map((s) => s.table)).toEqual(["issues", "approvals"]);
    expect(Object.keys(capturedSelections[0]!.fields ?? {}).sort()).toEqual(["companyId", "id"]);
    expect(Object.keys(capturedSelections[1]!.fields ?? {}).sort()).toEqual(["companyId", "id"]);
  });
});

describe("workProductService single LEFT JOIN reads", () => {
  function createJoinFixture(
    rows: Array<{
      product: ReturnType<typeof workProductRow>;
      runtimeService: {
        id: string;
        url: string | null;
        status: string;
        healthStatus: string;
      } | null;
    }>,
  ) {
    const joins: Array<{ table: string; onSql: string }> = [];
    const select = vi.fn(() => ({
      from(table: Parameters<typeof getTableName>[0]) {
        expect(getTableName(table)).toBe("issue_work_products");
        const query = {
          leftJoin(joinTable: Parameters<typeof getTableName>[0], onCondition: SQL) {
            joins.push({
              table: getTableName(joinTable),
              onSql: dialect.sqlToQuery(onCondition).sql,
            });
            return query;
          },
          where: () => query,
          orderBy: () => query,
          then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
            Promise.resolve(rows).then(resolve, reject),
        };
        return query;
      },
    }));
    const service = workProductService({ select } as unknown as Db, {
      resolvePullRequestDetails: vi.fn(),
      resolveCommitDetails: vi.fn(),
    });
    return { service, select, joins };
  }

  it("listForIssue executes a single company-scoped LEFT JOIN and reconciles runtime services", async () => {
    const liveRow = workProductRow({
      id: "wp-runtime-live",
      type: "runtime_service",
      runtimeServiceId,
      url: "http://old-port:3000",
      status: "active",
      healthStatus: "unhealthy",
    });
    const missingRuntimeRow = workProductRow({
      id: "wp-runtime-gone",
      type: "runtime_service",
      runtimeServiceId: "88888888-8888-4888-8888-888888888889",
      url: "http://stale-port:3001",
      status: "active",
      healthStatus: "healthy",
    });
    const prRow = workProductRow({
      id: "wp-pr",
      type: "pull_request",
      runtimeServiceId: null,
    });

    const fixture = createJoinFixture([
      {
        product: liveRow,
        runtimeService: {
          id: runtimeServiceId,
          url: "http://new-port:4000",
          status: "running",
          healthStatus: "healthy",
        },
      },
      {
        product: missingRuntimeRow,
        runtimeService: null,
      },
      {
        product: prRow,
        runtimeService: null,
      },
    ]);

    const products = await fixture.service.listForIssue(issueId, { companyId });

    expect(fixture.select).toHaveBeenCalledTimes(1);
    expect(fixture.joins).toHaveLength(1);
    expect(fixture.joins[0]!.table).toBe("workspace_runtime_services");
    expect(fixture.joins[0]!.onSql).toContain('"workspace_runtime_services"."company_id"');
    expect(fixture.joins[0]!.onSql).toContain('"issue_work_products"."company_id"');

    expect(products).toHaveLength(3);
    expect(products[0]).toMatchObject({
      id: "wp-runtime-live",
      url: "http://new-port:4000",
      status: "active",
      healthStatus: "healthy",
    });
    expect(products[1]).toMatchObject({
      id: "wp-runtime-gone",
      url: "http://stale-port:3001",
      status: "closed",
      healthStatus: "unhealthy",
    });
    expect(products[2]).toMatchObject({
      id: "wp-pr",
      status: "open",
      healthStatus: "unknown",
    });
  });

  it("listForIssues executes a single company-scoped LEFT JOIN across multiple issues", async () => {
    const fixture = createJoinFixture([
      {
        product: workProductRow({
          id: "wp-1",
          issueId,
          type: "runtime_service",
          runtimeServiceId,
          url: "http://old:3000",
          status: "active",
          healthStatus: "healthy",
        }),
        runtimeService: {
          id: runtimeServiceId,
          url: "http://old:3000",
          status: "stopped",
          healthStatus: "unhealthy",
        },
      },
      {
        product: workProductRow({
          id: "wp-2",
          issueId: issueId2,
          type: "pull_request",
        }),
        runtimeService: null,
      },
    ]);

    const byIssue = await fixture.service.listForIssues(companyId, [issueId, issueId2]);

    expect(fixture.select).toHaveBeenCalledTimes(1);
    expect(fixture.joins).toHaveLength(1);
    expect(fixture.joins[0]!.table).toBe("workspace_runtime_services");
    expect(fixture.joins[0]!.onSql).toContain('"workspace_runtime_services"."company_id"');
    expect(byIssue.get(issueId)).toMatchObject([
      { id: "wp-1", status: "closed", healthStatus: "unhealthy" },
    ]);
    expect(byIssue.get(issueId2)).toMatchObject([{ id: "wp-2", status: "open" }]);
  });
});
