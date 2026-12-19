import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { QueryBuilder } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { forbidden, unauthorized } from "../errors.js";

const mockAccessService = vi.hoisted(() => ({
  decide: vi.fn(),
  canUser: vi.fn(),
}));

const mockActivityService = vi.hoisted(() => ({
  list: vi.fn(),
  listWithActorNames: vi.fn(),
  forIssue: vi.fn(),
  inputFactsForIssue: vi.fn(),
  runsForIssue: vi.fn(),
  issuesForRun: vi.fn(),
  create: vi.fn(),
  withActorNames: vi.fn(),
}));

const mockHeartbeatService = vi.hoisted(() => ({
  getRun: vi.fn(),
  getRunReadAccess: vi.fn(),
}));

const mockIssueService = vi.hoisted(() => ({
  getById: vi.fn(),
  getByIdentifier: vi.fn(),
}));

vi.mock("../services/index.js", () => ({
  accessService: () => mockAccessService,
  heartbeatService: () => mockHeartbeatService,
  issueService: () => mockIssueService,
}));

vi.mock("../services/activity.js", () => ({
  activityService: () => mockActivityService,
  normalizeActivityLimit: (limit: number | undefined) => {
    if (!Number.isFinite(limit)) return 100;
    return Math.max(1, Math.min(500, Math.floor(limit ?? 100)));
  },
}));

vi.mock("../services/cloud-support-session.js", () => ({
  withoutGoogleActivityDetailsForSupportSession: vi.fn(
    async (_db: unknown, _actor: unknown, _companyId: unknown, rows: unknown) => rows,
  ),
  withoutGoogleRunContentForSupportSession: vi.fn(
    async (_db: unknown, _actor: unknown, _companyId: unknown, run: unknown) => run,
  ),
}));

vi.mock("../services/records/activity-redaction.js", () => ({
  redactUnauthorizedRecordActivityRows: vi.fn(
    async (_db: unknown, _actor: unknown, _companyId: unknown, rows: unknown) => rows,
  ),
}));

import { agentActionAuditService } from "../services/agent-action-audit.js";
import { activityRoutes } from "../routes/activity.js";

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flushMicrotasks(turns = 6): Promise<void> {
  let chain = Promise.resolve();
  for (let i = 0; i < turns; i += 1) {
    chain = chain.then(() => undefined);
  }
  return chain;
}

type CapturedQuery = {
  sql: string;
  params: unknown[];
};

function createMockDrizzleDb(
  handler: (query: CapturedQuery) => Promise<unknown[]> | unknown[],
) {
  const qb = new QueryBuilder();
  const queries: CapturedQuery[] = [];

  const wrap = (target: any): any => new Proxy(target, {
    get(obj, prop, receiver) {
      if (prop === "then") {
        return (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) => {
          const compiled = obj.toSQL() as CapturedQuery;
          queries.push(compiled);
          return Promise.resolve(handler(compiled)).then(onFulfilled, onRejected);
        };
      }
      const value = Reflect.get(obj, prop, receiver);
      if (typeof value === "function") {
        return (...args: unknown[]) => {
          const next = value.apply(obj, args);
          return next && typeof next === "object" && typeof next.toSQL === "function"
            ? wrap(next)
            : next;
        };
      }
      return value;
    },
  });

  const db = {
    select: (fields?: any) => wrap(fields ? qb.select(fields) : qb.select()),
  } as unknown as Db;

  return { db, queries };
}

function createApp(db: Db, actor: Express.Request["actor"]) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use("/api", activityRoutes(db));
  app.use((error: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(error.status ?? 500).json({ error: error.message ?? "Internal server error" });
  });
  return app;
}

describe("agentActionAuditService perf and hydration waves", () => {
  it("inlines a positive integer SQL literal LIMIT instead of a parameterized LIMIT placeholder", async () => {
    const companyId = randomUUID();
    const { db, queries } = createMockDrizzleDb(() => []);

    const result = await agentActionAuditService(db).list({
      companyId,
      limit: 25,
    });

    expect(result).toEqual({ items: [], nextCursor: null });
    expect(queries).toHaveLength(1);
    const mainSql = queries[0]!.sql.toLowerCase();
    expect(mainSql).toContain('from "activity_log"');
    expect(mainSql).toMatch(/\blimit 26\b/);
    expect(mainSql).not.toMatch(/\blimit \$\d+\b/);
  });

  it("overlaps comment, issue, document, and redactor post-page queries in a single concurrent wave with pagination and redaction parity", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const issueId = randomUUID();
    const commentId = randomUUID();
    const issueDocId = randomUUID();
    const docId = randomUUID();
    const rowIds = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const createdAt = new Date("2026-07-17T00:00:05.000Z");

    const postPageDeferreds = new Map<string, Deferred<unknown[]>>();
    const startedTables: string[] = [];

    const { db } = createMockDrizzleDb((query) => {
      const sqlLower = query.sql.toLowerCase();
      if (sqlLower.includes('from "activity_log"')) {
        return [
          {
            id: rowIds[0]!,
            companyId,
            actorType: "agent",
            actorId: agentId,
            action: "issue.comment.created",
            entityType: "issue_comment",
            entityId: commentId,
            agentId,
            runId,
            responsibleUserId: "user-1",
            details: { token: "secret-value", note: "comment" },
            createdAt,
            cursorCreatedAt: "2026-07-17T00:00:05.000000Z",
          },
          {
            id: rowIds[1]!,
            companyId,
            actorType: "agent",
            actorId: agentId,
            action: "issue.updated",
            entityType: "issue",
            entityId: issueId,
            agentId,
            runId,
            responsibleUserId: "user-1",
            details: { status: "in_progress" },
            createdAt,
            cursorCreatedAt: "2026-07-17T00:00:04.000000Z",
          },
          {
            id: rowIds[2]!,
            companyId,
            actorType: "agent",
            actorId: agentId,
            action: "issue.document.updated",
            entityType: "issue_document",
            entityId: issueDocId,
            agentId,
            runId,
            responsibleUserId: "user-1",
            details: { key: "plan" },
            createdAt,
            cursorCreatedAt: "2026-07-17T00:00:03.000000Z",
          },
          {
            id: rowIds[3]!,
            companyId,
            actorType: "agent",
            actorId: agentId,
            action: "company.updated",
            entityType: "company",
            entityId: companyId,
            agentId,
            runId,
            responsibleUserId: "user-1",
            details: null,
            createdAt,
            cursorCreatedAt: "2026-07-17T00:00:02.000000Z",
          },
        ];
      }

      const tableMatch = sqlLower.match(/from "([a-z_]+)"/);
      const table = tableMatch?.[1] ?? "unknown";
      startedTables.push(table);
      const deferred = createDeferred<unknown[]>();
      postPageDeferreds.set(table, deferred);
      return deferred.promise;
    });

    const listPromise = agentActionAuditService(db).list({
      companyId,
      limit: 3,
    });

    await flushMicrotasks();

    expect(new Set(startedTables)).toEqual(
      new Set(["issue_comments", "issues", "issue_documents", "instance_settings"]),
    );
    expect(startedTables).toHaveLength(4);

    postPageDeferreds.get("issue_comments")!.resolve([
      { id: commentId, body: "  Hello   world  ", issueId, identifier: "TST-1", title: "Target issue" },
    ]);
    postPageDeferreds.get("issues")!.resolve([
      { id: issueId, identifier: "TST-1", title: "Target issue" },
    ]);
    postPageDeferreds.get("issue_documents")!.resolve([
      { id: issueDocId, documentId: docId, key: "plan", issueId, identifier: "TST-1", title: "Target issue" },
    ]);
    postPageDeferreds.get("instance_settings")!.resolve([
      { general: { censorUsernameInLogs: false } },
    ]);

    const result = await listPromise;
    expect(result.items).toHaveLength(3);
    expect(result.nextCursor).toEqual(expect.any(String));
    expect(result.items[0]!.entity.comment).toEqual({ id: commentId, excerpt: "Hello world" });
    expect(result.items[0]!.details).toEqual({ token: "***REDACTED***", note: "comment" });
    expect(result.items[1]!.entity.issue).toEqual({ id: issueId, identifier: "TST-1", title: "Target issue" });
    expect(result.items[2]!.entity.document).toEqual({ id: docId, key: "plan" });
  });

  it("skips empty entity ID queries during post-page hydration", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const { db, queries } = createMockDrizzleDb((query) => {
      const sqlLower = query.sql.toLowerCase();
      if (sqlLower.includes('from "activity_log"')) {
        return [
          {
            id: randomUUID(),
            companyId,
            actorType: "agent",
            actorId: agentId,
            action: "issue.updated",
            entityType: "issue",
            entityId: issueId,
            agentId,
            runId: null,
            responsibleUserId: null,
            details: { ok: true },
            createdAt: new Date("2026-07-17T00:00:05.000Z"),
            cursorCreatedAt: "2026-07-17T00:00:05.000000Z",
          },
        ];
      }
      if (sqlLower.includes('from "issues"')) {
        return [{ id: issueId, identifier: "TST-2", title: "Only issue" }];
      }
      if (sqlLower.includes('from "instance_settings"')) {
        return [{ general: { censorUsernameInLogs: false } }];
      }
      return [];
    });

    const result = await agentActionAuditService(db).list({
      companyId,
      limit: 10,
    });

    expect(result.items).toHaveLength(1);
    const tables = queries.map((q) => q.sql.toLowerCase().match(/from "([a-z_]+)"/)?.[1]);
    expect(tables).toContain("activity_log");
    expect(tables).toContain("issues");
    expect(tables).toContain("instance_settings");
    expect(tables).not.toContain("issue_comments");
    expect(tables).not.toContain("issue_documents");
    expect(tables).not.toContain("heartbeat_runs");
  });

  it("omits heartbeat_runs join on the primary query and overlaps fallback run lookup inside the hydration wave", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const fallbackRunId = randomUUID();
    const directRunId = randomUUID();
    const issueId = randomUUID();
    const createdAt = new Date("2026-07-17T00:00:05.000Z");

    const postPageDeferreds = new Map<string, Deferred<unknown[]>>();
    const startedTables: string[] = [];
    let primarySql = "";

    const { db } = createMockDrizzleDb((query) => {
      const sqlLower = query.sql.toLowerCase();
      if (sqlLower.includes('from "activity_log"')) {
        primarySql = sqlLower;
        return [
          {
            id: randomUUID(),
            companyId,
            actorType: "agent",
            actorId: agentId,
            action: "issue.updated",
            entityType: "issue",
            entityId: issueId,
            agentId,
            runId: fallbackRunId,
            responsibleUserId: null,
            details: { ok: true },
            createdAt,
            cursorCreatedAt: "2026-07-17T00:00:05.000000Z",
          },
          {
            id: randomUUID(),
            companyId,
            actorType: "agent",
            actorId: agentId,
            action: "company.updated",
            entityType: "company",
            entityId: companyId,
            agentId,
            runId: directRunId,
            responsibleUserId: "direct-user",
            details: null,
            createdAt,
            cursorCreatedAt: "2026-07-17T00:00:04.000000Z",
          },
        ];
      }

      const tableMatch = sqlLower.match(/from "([a-z_]+)"/);
      const table = tableMatch?.[1] ?? "unknown";
      startedTables.push(table);
      const deferred = createDeferred<unknown[]>();
      postPageDeferreds.set(table, deferred);
      return deferred.promise;
    });

    const listPromise = agentActionAuditService(db).list({
      companyId,
      actorScope: "all",
      limit: 10,
    });

    await flushMicrotasks();

    expect(primarySql).not.toContain("heartbeat_runs");
    expect(new Set(startedTables)).toEqual(
      new Set(["issues", "heartbeat_runs", "instance_settings"]),
    );
    expect(startedTables).toHaveLength(3);

    postPageDeferreds.get("issues")!.resolve([
      { id: issueId, identifier: "TST-3", title: "Fallback run issue" },
    ]);
    postPageDeferreds.get("heartbeat_runs")!.resolve([
      { id: fallbackRunId, responsibleUserId: "legacy-run-user" },
    ]);
    postPageDeferreds.get("instance_settings")!.resolve([
      { general: { censorUsernameInLogs: false } },
    ]);

    const result = await listPromise;
    expect(result.items).toHaveLength(2);
    expect(result.items[0]!.responsibleUserId).toBe("legacy-run-user");
    expect(result.items[1]!.responsibleUserId).toBe("direct-user");
  });
});

describe("activityRoutes audit auth overlap and error parity", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("overlaps assertCompanyScopeReadAllowed and hasAgentAuditPermission when actorScope=all", async () => {
    const companyId = randomUUID();
    const { db } = createMockDrizzleDb(() => []);
    const decideStarted = createDeferred<void>();
    const decideDeferred = createDeferred<{ allowed: boolean }>();
    const canUserDeferred = createDeferred<boolean>();

    mockAccessService.decide.mockImplementationOnce(() => {
      decideStarted.resolve();
      return decideDeferred.promise;
    });
    mockAccessService.canUser.mockImplementationOnce(() => canUserDeferred.promise);

    const app = createApp(db, {
      type: "board",
      userId: "member-1",
      companyIds: [companyId],
      source: "session",
      isInstanceAdmin: false,
    });

    const reqPromise = request(app)
      .get(`/api/companies/${companyId}/audit/agent-actions?actorScope=all`)
      .then((res) => res);

    await decideStarted.promise;
    await flushMicrotasks();

    expect(mockAccessService.decide).toHaveBeenCalledTimes(1);
    expect(mockAccessService.canUser).toHaveBeenCalledTimes(1);

    decideDeferred.resolve({ allowed: true });
    canUserDeferred.resolve(false);

    const res = await reqPromise;
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ items: [], nextCursor: null, accessTier: "basic" });
  });

  it("preserves 403-before-400 parity for both actorScope=all and default actorScope=agents", async () => {
    const companyId = randomUUID();
    const { db } = createMockDrizzleDb(() => []);
    mockAccessService.canUser.mockResolvedValue(false);

    const app = createApp(db, {
      type: "board",
      userId: "member-1",
      companyIds: [companyId],
      source: "session",
      isInstanceAdmin: false,
    });

    mockAccessService.decide.mockResolvedValueOnce({ allowed: false });
    const allScopeDeniedInvalid = await request(app)
      .get(`/api/companies/${companyId}/audit/agent-actions?actorScope=all&limit=invalid`);
    expect(allScopeDeniedInvalid.status).toBe(403);
    expect(allScopeDeniedInvalid.body.error).toContain("authorization boundary");

    mockAccessService.decide.mockResolvedValueOnce({ allowed: true });
    const allScopeAllowedInvalid = await request(app)
      .get(`/api/companies/${companyId}/audit/agent-actions?actorScope=all&limit=invalid`);
    expect(allScopeAllowedInvalid.status).toBe(400);
    expect(allScopeAllowedInvalid.body.error).toBe("Invalid agent action audit query");

    const defaultScopeInvalid = await request(app)
      .get(`/api/companies/${companyId}/audit/agent-actions?limit=invalid`);
    expect(defaultScopeInvalid.status).toBe(403);
    expect(defaultScopeInvalid.body.error).toContain("audit:view_agent_actions");
  });

  it("emits zero unhandled rejections when scope check throws 403/401 or denies while hasAgentAuditPermission rejects", async () => {
    const companyId = randomUUID();
    const { db } = createMockDrizzleDb(() => []);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const app = createApp(db, {
        type: "board",
        userId: "member-1",
        companyIds: [companyId],
        source: "session",
        isInstanceAdmin: false,
      });

      mockAccessService.decide.mockRejectedValueOnce(forbidden("Scope denied"));
      mockAccessService.canUser.mockImplementationOnce(() =>
        Promise.resolve().then(() => {
          throw new Error("late permission check failure");
        }),
      );

      const res403 = await request(app)
        .get(`/api/companies/${companyId}/audit/agent-actions?actorScope=all`);
      expect(res403.status).toBe(403);
      await flushMicrotasks(10);

      mockAccessService.decide.mockRejectedValueOnce(unauthorized("Session expired"));
      mockAccessService.canUser.mockImplementationOnce(() =>
        Promise.resolve().then(() => {
          throw new Error("late permission check failure 401");
        }),
      );

      const res401 = await request(app)
        .get(`/api/companies/${companyId}/audit/agent-actions?actorScope=all`);
      expect(res401.status).toBe(401);
      await flushMicrotasks(10);

      mockAccessService.decide.mockResolvedValueOnce({ allowed: false });
      mockAccessService.canUser.mockImplementationOnce(() =>
        Promise.resolve().then(() => {
          throw new Error("late permission check failure after 403 response");
        }),
      );

      const resDenied = await request(app)
        .get(`/api/companies/${companyId}/audit/agent-actions?actorScope=all`);
      expect(resDenied.status).toBe(403);
      await flushMicrotasks(10);

      mockAccessService.decide.mockResolvedValueOnce({ allowed: true });
      mockAccessService.canUser.mockRejectedValueOnce(new Error("permission store error"));

      const resPermError = await request(app)
        .get(`/api/companies/${companyId}/audit/agent-actions?actorScope=all`);
      expect(resPermError.status).toBe(500);
      await flushMicrotasks(10);

      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("responds 403 immediately on scope denial without waiting for a pending hasAgentAuditPermission check", async () => {
    const companyId = randomUUID();
    const { db } = createMockDrizzleDb(() => []);
    const neverSettlingPermission = createDeferred<boolean>();

    mockAccessService.decide.mockResolvedValueOnce({ allowed: false });
    mockAccessService.canUser.mockImplementationOnce(() => neverSettlingPermission.promise);

    const app = createApp(db, {
      type: "board",
      userId: "member-1",
      companyIds: [companyId],
      source: "session",
      isInstanceAdmin: false,
    });

    const res = await request(app)
      .get(`/api/companies/${companyId}/audit/agent-actions?actorScope=all`);
    expect(res.status).toBe(403);
    expect(res.body.error).toContain("authorization boundary");
  });
});
