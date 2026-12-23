import express from "express";
import request from "supertest";
import { PgDialect } from "drizzle-orm/pg-core";
import { sql, type SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { approvalComments, approvals, issueApprovals, issues } from "@paperclipai/db";
import { hoistModuleGraph } from "./helpers/hoist-module-graph.js";

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const mockInstanceSettingsGetGeneral = vi.hoisted(() => vi.fn());
const mockAccessDecide = vi.hoisted(() => vi.fn());
const mockApprovalReadSqlCondition = vi.hoisted(() => vi.fn());
const mockCanActorReadApproval = vi.hoisted(() => vi.fn());
const mockRedactCurrentUserText = vi.hoisted(() => vi.fn());

function registerModuleMocks() {
  vi.doMock("../services/instance-settings.js", () => ({
    instanceSettingsService: () => ({
      getGeneral: mockInstanceSettingsGetGeneral,
    }),
  }));
  vi.doMock("../services/authorization.js", async (importActual) => ({
    ...await importActual<typeof import("../services/authorization.js")>(),
    canActorReadApproval: (...args: unknown[]) => mockCanActorReadApproval(...args),
    approvalReadSqlCondition: (...args: unknown[]) => mockApprovalReadSqlCondition(...args),
  }));
  vi.doMock("../log-redaction.js", () => ({
    redactCurrentUserText: (...args: unknown[]) => mockRedactCurrentUserText(...args),
  }));
  vi.doMock("../services/index.js", async (importActual) => {
    const actual = await importActual<typeof import("../services/index.js")>();
    const { approvalService } = await import("../services/approvals.js");
    const { issueApprovalService } = await import("../services/issue-approvals.js");
    return {
      ...actual,
      accessService: () => ({
        decide: mockAccessDecide,
      }),
      approvalService,
      issueApprovalService,
      heartbeatService: () => ({ wakeup: vi.fn() }),
      logActivity: vi.fn(),
      secretService: () => ({
        normalizeHireApprovalPayloadForPersistence: vi.fn(async (_c: string, payload: unknown) => payload),
      }),
    };
  });
}

const loadedModules = hoistModuleGraph(registerModuleMocks, async () => {
  const { errorHandler } = await import("../middleware/index.js");
  const { approvalRoutes } = await import("../routes/approvals.js");
  const { approvalService } = await import("../services/approvals.js");
  const { issueApprovalService } = await import("../services/issue-approvals.js");
  return { errorHandler, approvalRoutes, approvalService, issueApprovalService };
});

type StoredApproval = {
  id: string;
  companyId: string;
  type: string;
  requestedByAgentId: string | null;
  requestedByUserId: string | null;
  status: string;
  payload: Record<string, unknown>;
  decisionNote: string | null;
  decidedByUserId: string | null;
  decidedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

type StoredComment = {
  id: string;
  companyId: string;
  approvalId: string;
  authorAgentId: string | null;
  authorUserId: string | null;
  body: string;
  createdAt: Date;
  updatedAt: Date;
};

type StoredIssue = {
  id: string;
  companyId: string;
  projectId: string | null;
  goalId: string | null;
  parentId: string | null;
  title: string;
  description: string | null;
  status: string;
  priority: string;
  assigneeAgentId: string | null;
  createdByAgentId: string | null;
  createdByUserId: string | null;
  issueNumber: number;
  identifier: string;
  requestDepth: number;
  billingCode: string | null;
  startedAt: Date | null;
  completedAt: Date | null;
  cancelledAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

function createQueryRecordingDb(seed: {
  approvals?: StoredApproval[];
  comments?: StoredComment[];
  issues?: StoredIssue[];
  issueApprovalLinks?: Array<{ approvalId: string; issueId: string; companyId: string }>;
  onCommentsSelect?: () => void;
}) {
  const pgDialect = new PgDialect();
  const tableQueries: Array<{ table: unknown; sqlText: string; params: unknown[] }> = [];

  const approvalRows = seed.approvals ?? [];
  const commentRows = seed.comments ?? [];
  const issueRows = seed.issues ?? [];
  const linkRows = seed.issueApprovalLinks ?? [];

  const db = {
    select: vi.fn(() => ({
      from: vi.fn((table: unknown) => {
        const executeWhere = (condition: SQL | undefined) => {
          const compiled = condition ? pgDialect.sqlToQuery(condition) : { sql: "", params: [] };
          tableQueries.push({ table, sqlText: compiled.sql, params: compiled.params });

          let result: unknown[] = [];
          if (table === approvals) {
            const matchesId = compiled.sql.includes('"approvals"."id"');
            const matchesCompany = compiled.sql.includes('"approvals"."company_id"');
            result = approvalRows.filter((row) => {
              if (matchesId && !compiled.params.includes(row.id)) return false;
              if (matchesCompany && !compiled.params.includes(row.companyId)) return false;
              return true;
            });
          } else if (table === approvalComments) {
            seed.onCommentsSelect?.();
            const matchesApproval = compiled.sql.includes('"approval_comments"."approval_id"');
            const matchesCompany = compiled.sql.includes('"approval_comments"."company_id"');
            result = commentRows.filter((row) => {
              if (matchesApproval && !compiled.params.includes(row.approvalId)) return false;
              if (matchesCompany && !compiled.params.includes(row.companyId)) return false;
              return true;
            });
          } else if (table === issueApprovals) {
            const matchesApproval = compiled.sql.includes('"issue_approvals"."approval_id"');
            const matchesLinkCompany = compiled.sql.includes('"issue_approvals"."company_id"');
            const matchesIssueCompany = compiled.sql.includes('"issues"."company_id"');
            result = linkRows
              .map((link) => {
                const issue = issueRows.find((item) => item.id === link.issueId);
                return issue ? { link, issue } : null;
              })
              .filter((entry): entry is { link: { approvalId: string; issueId: string; companyId: string }; issue: StoredIssue } => {
                if (!entry) return false;
                if (matchesApproval && !compiled.params.includes(entry.link.approvalId)) return false;
                if (matchesLinkCompany && !compiled.params.includes(entry.link.companyId)) return false;
                if (matchesIssueCompany && !compiled.params.includes(entry.issue.companyId)) return false;
                return true;
              })
              .map((entry) => entry.issue);
          }

          const promise = Promise.resolve(result);
          return {
            orderBy: vi.fn(() => promise),
            then: promise.then.bind(promise),
          };
        };

        return {
          innerJoin: vi.fn(() => ({
            where: vi.fn(executeWhere),
          })),
          where: vi.fn(executeWhere),
        };
      }),
    })),
  };

  return { db: db as any, tableQueries };
}

function createApprovalRecord(overrides: Partial<StoredApproval> = {}): StoredApproval {
  const now = new Date("2026-01-01T00:00:00.000Z");
  return {
    id: "approval-1",
    companyId: "company-1",
    type: "hire_agent",
    requestedByAgentId: "agent-1",
    requestedByUserId: null,
    status: "pending",
    payload: { name: "Builder" },
    decisionNote: null,
    decidedByUserId: null,
    decidedAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function createCommentRecord(overrides: Partial<StoredComment> = {}): StoredComment {
  const now = new Date("2026-01-01T00:00:00.000Z");
  return {
    id: "comment-1",
    companyId: "company-1",
    approvalId: "approval-1",
    authorAgentId: null,
    authorUserId: "user-1",
    body: "Reviewing /Users/alice/repo",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function createIssueRecord(overrides: Partial<StoredIssue> = {}): StoredIssue {
  const now = new Date("2026-01-01T00:00:00.000Z");
  return {
    id: "issue-1",
    companyId: "company-1",
    projectId: null,
    goalId: null,
    parentId: null,
    title: "Linked task",
    description: null,
    status: "in_review",
    priority: "medium",
    assigneeAgentId: "agent-1",
    createdByAgentId: null,
    createdByUserId: "user-1",
    issueNumber: 1,
    identifier: "CMP-1",
    requestDepth: 0,
    billingCode: null,
    startedAt: null,
    completedAt: null,
    cancelledAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function createApp(db: any, actorOverrides: Record<string, unknown> = {}) {
  const { errorHandler, approvalRoutes } = loadedModules.value;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = {
      type: "board",
      userId: "user-1",
      companyIds: ["company-1"],
      source: "session",
      isInstanceAdmin: false,
      ...actorOverrides,
    };
    next();
  });
  app.use("/api", approvalRoutes(db));
  app.use(errorHandler);
  return app;
}

describe("approvals query waves and redundant PK elimination", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCanActorReadApproval.mockResolvedValue(true);
    mockApprovalReadSqlCondition.mockResolvedValue(sql`true`);
    mockAccessDecide.mockResolvedValue({ allowed: true });
    mockInstanceSettingsGetGeneral.mockResolvedValue({ censorUsernameInLogs: true });
    mockRedactCurrentUserText.mockImplementation((text: string, opts?: { enabled?: boolean }) =>
      opts?.enabled ? text.replace("/Users/alice", "/Users/<redacted>") : text,
    );
  });

  it("GET /approvals/:id/comments skips duplicate approvals PK lookup and overlaps settings with comments query", async () => {
    const settingsDeferred = createDeferred<{ censorUsernameInLogs: boolean }>();
    mockInstanceSettingsGetGeneral.mockReturnValueOnce(settingsDeferred.promise);

    let commentsQueryStartedBeforeSettingsResolved = false;
    let settingsResolved = false;

    const { db, tableQueries } = createQueryRecordingDb({
      approvals: [createApprovalRecord()],
      comments: [
        createCommentRecord({ id: "comment-1", body: "First /Users/alice/a" }),
        createCommentRecord({ id: "comment-2", body: "Second /Users/alice/b" }),
      ],
      onCommentsSelect: () => {
        if (!settingsResolved) {
          commentsQueryStartedBeforeSettingsResolved = true;
          settingsResolved = true;
          settingsDeferred.resolve({ censorUsernameInLogs: true });
        }
      },
    });

    const app = createApp(db);
    const res = await request(app).get("/api/approvals/approval-1/comments");

    expect(res.status).toBe(200);
    expect(commentsQueryStartedBeforeSettingsResolved).toBe(true);
    expect(res.body.map((c: { id: string; body: string }) => ({ id: c.id, body: c.body }))).toEqual([
      { id: "comment-1", body: "First /Users/<redacted>/a" },
      { id: "comment-2", body: "Second /Users/<redacted>/b" },
    ]);

    const approvalQueries = tableQueries.filter((q) => q.table === approvals);
    expect(approvalQueries).toHaveLength(1);

    const commentQueries = tableQueries.filter((q) => q.table === approvalComments);
    expect(commentQueries).toHaveLength(1);
    expect(commentQueries[0]!.sqlText).toContain('"approval_comments"."company_id"');
    expect(commentQueries[0]!.sqlText).toContain('"approval_comments"."approval_id"');
    expect(commentQueries[0]!.params).toContain("company-1");
    expect(commentQueries[0]!.params).toContain("approval-1");
  });

  it("GET /approvals/:id/issues skips duplicate approvals PK lookup and enforces companyId predicate", async () => {
    const { db, tableQueries } = createQueryRecordingDb({
      approvals: [createApprovalRecord()],
      issues: [createIssueRecord({ id: "issue-1", companyId: "company-1" })],
      issueApprovalLinks: [{ approvalId: "approval-1", issueId: "issue-1", companyId: "company-1" }],
    });

    const app = createApp(db);
    const res = await request(app).get("/api/approvals/approval-1/issues");

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(res.body[0].id).toBe("issue-1");

    const approvalQueries = tableQueries.filter((q) => q.table === approvals);
    expect(approvalQueries).toHaveLength(1);

    const linkQueries = tableQueries.filter((q) => q.table === issueApprovals);
    expect(linkQueries).toHaveLength(1);
    expect(linkQueries[0]!.sqlText).toContain('"issue_approvals"."company_id"');
    expect(linkQueries[0]!.sqlText).toContain('"issues"."company_id"');
    expect(linkQueries[0]!.params).toContain("company-1");
    expect(linkQueries[0]!.params).toContain("approval-1");
  });

  it("direct svc.listComments preserves fallback when companyId is omitted and fails closed on mismatched companyId", async () => {
    const { approvalService } = loadedModules.value;
    const { db, tableQueries } = createQueryRecordingDb({
      approvals: [createApprovalRecord()],
      comments: [createCommentRecord({ id: "comment-1", companyId: "company-1", approvalId: "approval-1" })],
    });
    const svc = approvalService(db);

    const directComments = await svc.listComments("approval-1");
    expect(directComments).toHaveLength(1);
    expect(directComments[0]!.body).toBe("Reviewing /Users/<redacted>/repo");
    expect(tableQueries.filter((q) => q.table === approvals)).toHaveLength(1);

    await expect(svc.listComments("missing-approval")).rejects.toMatchObject({
      status: 404,
      message: "Approval not found",
    });

    const countBeforeScoped = tableQueries.filter((q) => q.table === approvals).length;
    const crossCompanyComments = await svc.listComments("approval-1", { companyId: "company-2" });
    expect(crossCompanyComments).toEqual([]);
    expect(tableQueries.filter((q) => q.table === approvals)).toHaveLength(countBeforeScoped);
  });

  it("direct issueApprovalsSvc.listIssuesForApproval preserves fallback when companyId is omitted and fails closed on mismatched companyId", async () => {
    const { issueApprovalService } = loadedModules.value;
    const { db, tableQueries } = createQueryRecordingDb({
      approvals: [createApprovalRecord()],
      issues: [createIssueRecord({ id: "issue-1", companyId: "company-1" })],
      issueApprovalLinks: [{ approvalId: "approval-1", issueId: "issue-1", companyId: "company-1" }],
    });
    const issueApprovalsSvc = issueApprovalService(db);

    const directIssues = await issueApprovalsSvc.listIssuesForApproval("approval-1");
    expect(directIssues).toHaveLength(1);
    expect(directIssues[0]!.id).toBe("issue-1");
    expect(tableQueries.filter((q) => q.table === approvals)).toHaveLength(1);

    await expect(issueApprovalsSvc.listIssuesForApproval("missing-approval")).rejects.toMatchObject({
      status: 404,
      message: "Approval not found",
    });

    const countBeforeScoped = tableQueries.filter((q) => q.table === approvals).length;
    const crossCompanyIssues = await issueApprovalsSvc.listIssuesForApproval("approval-1", {
      companyId: "company-2",
    });
    expect(crossCompanyIssues).toEqual([]);
    expect(tableQueries.filter((q) => q.table === approvals)).toHaveLength(countBeforeScoped);
  });

  it("GET /companies/:companyId/approvals overlaps access decision with read SQL condition", async () => {
    const accessDeferred = createDeferred<{ allowed: boolean }>();
    mockAccessDecide.mockReturnValueOnce(accessDeferred.promise);

    let readConditionStartedBeforeAccessResolved = false;
    mockApprovalReadSqlCondition.mockImplementationOnce(async () => {
      readConditionStartedBeforeAccessResolved = true;
      accessDeferred.resolve({ allowed: true });
      return sql`true`;
    });

    const { db, tableQueries } = createQueryRecordingDb({
      approvals: [createApprovalRecord()],
    });

    const app = createApp(db);
    const res = await request(app).get("/api/companies/company-1/approvals");

    expect(res.status).toBe(200);
    expect(readConditionStartedBeforeAccessResolved).toBe(true);
    expect(res.body).toHaveLength(1);
    expect(tableQueries.filter((q) => q.table === approvals)).toHaveLength(1);
  });

  it("GET /companies/:companyId/approvals denies unauthorized callers with 403 without querying approvals or leaking unhandled rejections", async () => {
    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const readConditionDeferred = createDeferred<SQL<boolean>>();
      mockApprovalReadSqlCondition.mockReturnValueOnce(readConditionDeferred.promise);
      mockAccessDecide.mockResolvedValueOnce({ allowed: false });

      const { db, tableQueries } = createQueryRecordingDb({
        approvals: [createApprovalRecord()],
      });

      const app = createApp(db);
      const res = await request(app).get("/api/companies/company-1/approvals");

      readConditionDeferred.reject(new Error("read condition failed after deny"));
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(res.status).toBe(403);
      expect(tableQueries.filter((q) => q.table === approvals)).toHaveLength(0);
      expect(unhandledRejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
