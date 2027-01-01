import { getTableName, sql, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import type { AttentionItem } from "@paperclipai/shared";
import type { AuthorizationActor } from "../services/authorization.js";

const issueReadSqlConditionMock = vi.fn();
const taskQuestionsMock = vi.fn();
const decisionHistoryListMock = vi.fn();

vi.mock("../services/authorization.js", async () => {
  const actual = await vi.importActual<typeof import("../services/authorization.js")>(
    "../services/authorization.js",
  );
  return {
    ...actual,
    issueReadSqlCondition: (...args: unknown[]) => issueReadSqlConditionMock(...args),
  };
});

vi.mock("../services/attention.js", async () => {
  const actual = await vi.importActual<typeof import("../services/attention.js")>(
    "../services/attention.js",
  );
  return {
    ...actual,
    attentionService: () => ({
      taskQuestions: (...args: unknown[]) => taskQuestionsMock(...args),
    }),
  };
});

vi.mock("../services/decision-history.js", async () => {
  const actual = await vi.importActual<typeof import("../services/decision-history.js")>(
    "../services/decision-history.js",
  );
  return {
    ...actual,
    decisionHistoryService: () => ({
      list: (...args: unknown[]) => decisionHistoryListMock(...args),
    }),
  };
});

import { conversationDecisionReceiptsService } from "../services/conversation-decision-receipts.js";

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const CONVERSATION_ID = "22222222-2222-4222-8222-222222222222";
const AGENT_ID = "33333333-3333-4333-8333-333333333333";
const USER_ID = "user-1";

const actor: AuthorizationActor = {
  type: "board",
  userId: USER_ID,
  source: "session",
  companyIds: [COMPANY_ID],
};

function makeConversationRow() {
  return {
    id: CONVERSATION_ID,
    companyId: COMPANY_ID,
    conversationAgentId: AGENT_ID,
    conversationUserId: USER_ID,
    conversationProjectId: null,
    conversationSessionGeneration: 0,
    conversationBoundaryCommentId: null,
    createdAt: new Date("2026-10-06T12:00:00Z"),
  };
}

function makeMockDb(results: unknown[][]) {
  let callIndex = 0;
  const queriedTables: string[] = [];
  const executedTables: string[] = [];
  const whereConditions: Array<{ table: string; condition: SQL | undefined }> = [];
  const appliedLimits: Array<{ table: string; limit: number }> = [];
  const nextResult = () => results[callIndex++] ?? [];
  const makeChain = () => {
    const chain: Record<string, unknown> = {};
    let tableName = "<unknown>";
    const pass = () => chain;
    chain.from = (table: Parameters<typeof getTableName>[0]) => {
      try {
        tableName = getTableName(table);
      } catch {
        tableName = String(table);
      }
      queriedTables.push(tableName);
      return chain;
    };
    chain.innerJoin = pass;
    chain.unionAll = pass;
    chain.as = pass;
    chain.where = (condition?: SQL) => {
      whereConditions.push({ table: tableName, condition });
      return chain;
    };
    chain.orderBy = pass;
    chain.limit = (limit: number) => {
      appliedLimits.push({ table: tableName, limit });
      return chain;
    };
    chain.then = (resolve: (value: unknown) => unknown, reject?: (err: unknown) => unknown) => {
      executedTables.push(tableName);
      return Promise.resolve(nextResult()).then(resolve, reject);
    };
    return chain;
  };
  return {
    db: {
      select: vi.fn(() => makeChain()),
      execute: vi.fn(async () => []),
    } as unknown as Db,
    queriedTables,
    executedTables,
    whereConditions,
    appliedLimits,
  };
}

describe("conversationDecisionReceiptsService ACL deduplication and pending-questions fast-path", () => {
  beforeEach(() => {
    issueReadSqlConditionMock.mockReset();
    issueReadSqlConditionMock.mockResolvedValue(sql`true`);
    taskQuestionsMock.mockReset();
    taskQuestionsMock.mockResolvedValue([]);
    decisionHistoryListMock.mockReset();
    decisionHistoryListMock.mockResolvedValue({ items: [], nextCursor: null });
  });

  it("evaluates issueReadSqlCondition once across source() and single-query taskScopes() for list() and prunes zero-receipt tasks in SQL", async () => {
    const { db, executedTables, whereConditions } = makeMockDb([
      [makeConversationRow()], // source()
      [], // single issues scope query with receipt-pruning EXISTS
    ]);
    const service = conversationDecisionReceiptsService(db);

    const page = await service.list(COMPANY_ID, CONVERSATION_ID, {
      actor,
      userId: USER_ID,
    });

    expect(page).toEqual({ items: [], nextCursor: null });
    expect(issueReadSqlConditionMock).toHaveBeenCalledTimes(1);
    expect(issueReadSqlConditionMock).toHaveBeenCalledWith(db, actor);
    expect(executedTables).toEqual(["issues", "chat_task_handoffs"]);
    expect(decisionHistoryListMock).not.toHaveBeenCalled();

    const pgDialect = new PgDialect();
    const scopeWheres = whereConditions.slice(1);
    expect(scopeWheres).toHaveLength(5);
    for (const scopeWhere of scopeWheres) {
      expect(scopeWhere.condition).toBeDefined();
      const compiled = pgDialect.sqlToQuery(scopeWhere.condition!);
      expect(compiled.sql).not.toContain("conversation_issue");
      expect(compiled.sql).toContain('from "issue_thread_interactions"');
      expect(compiled.sql).toContain('"resolved_at" is not null');
      expect(compiled.sql).toContain('from "decisions"');
      expect(compiled.sql).toContain('from "issue_approvals"');
      expect(compiled.sql).toContain('join "approvals"');
    }
  });

  it("coalesces handoff and direct task scopes into one decisionHistoryService.list() call with precomputedReadCondition", async () => {
    const handoffTaskId = "55555555-5555-4555-8555-555555555555";
    const directTaskId = "66666666-6666-4666-8666-666666666666";
    const resolvedReadCondition = sql<boolean>`"issues"."company_id" = ${COMPANY_ID}`;
    issueReadSqlConditionMock.mockResolvedValueOnce(resolvedReadCondition);
    const { db, executedTables } = makeMockDb([
      [makeConversationRow()],
      [
        { id: handoffTaskId, isHandoff: true },
        { id: directTaskId, isHandoff: false },
      ],
    ]);
    const service = conversationDecisionReceiptsService(db);

    await service.list(COMPANY_ID, CONVERSATION_ID, {
      actor,
      userId: USER_ID,
    });

    expect(issueReadSqlConditionMock).toHaveBeenCalledTimes(1);
    expect(executedTables).toEqual(["issues", "chat_task_handoffs"]);
    expect(decisionHistoryListMock).toHaveBeenCalledTimes(1);
    expect(decisionHistoryListMock).toHaveBeenCalledWith(
      COMPANY_ID,
      expect.objectContaining({
        issueScopes: [
          { issueIds: [handoffTaskId] },
          {
            issueIds: [directTaskId],
            since: makeConversationRow().createdAt.toISOString(),
          },
        ],
        precomputedReadCondition: resolvedReadCondition,
        sort: "newest",
      }),
    );
  });

  it("reuses precomputedReadCondition in list() without calling issueReadSqlCondition", async () => {
    const handoffTaskId = "55555555-5555-4555-8555-555555555555";
    const precomputed = sql<boolean>`"issues"."company_id" = ${COMPANY_ID}`;
    const { db } = makeMockDb([
      [{ id: handoffTaskId, isHandoff: true }],
    ]);
    const service = conversationDecisionReceiptsService(db);

    await service.list(COMPANY_ID, CONVERSATION_ID, {
      actor,
      userId: USER_ID,
      conversation: makeConversationRow(),
      precomputedReadCondition: precomputed,
    });

    expect(issueReadSqlConditionMock).not.toHaveBeenCalled();
    expect(decisionHistoryListMock).toHaveBeenCalledTimes(1);
    expect(decisionHistoryListMock).toHaveBeenCalledWith(
      COMPANY_ID,
      expect.objectContaining({
        issueScopes: [{ issueIds: [handoffTaskId] }],
        precomputedReadCondition: precomputed,
        sort: "newest",
      }),
    );
  });

  it("evaluates issueReadSqlCondition once and short-circuits listPendingQuestions() without scanning task scopes when 0 pending questions exist", async () => {
    const { db, queriedTables } = makeMockDb([
      [makeConversationRow()], // source()
      [], // pending issue_thread_interactions
    ]);
    const service = conversationDecisionReceiptsService(db);

    const items = await service.listPendingQuestions(COMPANY_ID, CONVERSATION_ID, {
      actor,
      userId: USER_ID,
    });

    expect(items).toEqual([]);
    expect(issueReadSqlConditionMock).toHaveBeenCalledTimes(1);
    expect(issueReadSqlConditionMock).toHaveBeenCalledWith(db, actor);
    expect(queriedTables).toEqual(["issues", "issue_thread_interactions"]);
    expect(taskQuestionsMock).not.toHaveBeenCalled();
  });

  it("short-circuits listPendingQuestions() with preauthorized conversation and 0 pending questions without scanning issues or chat_task_handoffs", async () => {
    const { db, queriedTables } = makeMockDb([
      [], // pending issue_thread_interactions
    ]);
    const service = conversationDecisionReceiptsService(db);

    const items = await service.listPendingQuestions(COMPANY_ID, CONVERSATION_ID, {
      actor,
      userId: USER_ID,
      conversation: makeConversationRow(),
    });

    expect(items).toEqual([]);
    expect(queriedTables).toEqual(["issue_thread_interactions"]);
    expect(taskQuestionsMock).not.toHaveBeenCalled();
  });

  it("short-circuits listPendingQuestions() when the only pending question belongs to the conversation itself", async () => {
    const { db, queriedTables } = makeMockDb([
      [{ issueId: CONVERSATION_ID }], // pending question on the conversation itself
    ]);
    const service = conversationDecisionReceiptsService(db);

    const items = await service.listPendingQuestions(COMPANY_ID, CONVERSATION_ID, {
      actor,
      userId: USER_ID,
      conversation: makeConversationRow(),
    });

    expect(items).toEqual([]);
    expect(queriedTables).toEqual(["issue_thread_interactions"]);
    expect(taskQuestionsMock).not.toHaveBeenCalled();
  });

  it("fails closed with 404 for unauthorized or nonexistent conversations even when 0 pending questions exist", async () => {
    const { db, queriedTables } = makeMockDb([
      [], // source() blocked by ACL or missing conversation
    ]);
    const service = conversationDecisionReceiptsService(db);

    await expect(
      service.listPendingQuestions(COMPANY_ID, CONVERSATION_ID, { actor, userId: USER_ID }),
    ).rejects.toMatchObject({
      status: 404,
      message: "Conversation not found",
    });
    expect(queriedTables).toEqual(["issues", "issue_thread_interactions"]);
    expect(taskQuestionsMock).not.toHaveBeenCalled();
  });

  it("returns pending questions from both handoff and direct tasks when pending interactions exist", async () => {
    const handoffTaskId = "55555555-5555-4555-8555-555555555555";
    const directTaskId = "66666666-6666-4666-8666-666666666666";
    const expectedItems = [
      { id: "q-handoff" },
      { id: "q-direct" },
    ] as unknown as AttentionItem[];
    taskQuestionsMock.mockResolvedValueOnce(expectedItems);

    const { db, queriedTables } = makeMockDb([
      [
        { issueId: handoffTaskId },
        { issueId: directTaskId },
        { issueId: CONVERSATION_ID },
      ], // pending issue_thread_interactions
      [
        { id: handoffTaskId, isHandoff: true },
        { id: directTaskId, isHandoff: false },
      ], // single taskScopes issues query
    ]);
    const service = conversationDecisionReceiptsService(db);

    const items = await service.listPendingQuestions(COMPANY_ID, CONVERSATION_ID, {
      actor,
      userId: USER_ID,
      conversation: makeConversationRow(),
    });

    expect(items).toEqual(expectedItems);
    expect(queriedTables).toEqual([
      "issue_thread_interactions",
      "chat_task_handoffs",
      "chat_task_handoffs",
      "chat_task_follows",
      "chat_task_follows",
      "issues",
    ]);
    expect(taskQuestionsMock).toHaveBeenCalledTimes(1);
    expect(taskQuestionsMock).toHaveBeenCalledWith(
      COMPANY_ID,
      [handoffTaskId, directTaskId],
      expect.objectContaining({ actor, userId: USER_ID }),
    );
  });

  it("bounds pending-question fast-path fetch with LIMIT 501 and passes a single uuid[] parameter when within cap", async () => {
    const unrelatedBacklog = Array.from({ length: 25 }, (_, i) => ({
      issueId: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
    }));
    const { db, executedTables, whereConditions, appliedLimits } = makeMockDb([
      unrelatedBacklog, // pending issue_thread_interactions from other chats/tasks
      [], // single unionAll taskScopes query (none match this conversation)
    ]);
    const service = conversationDecisionReceiptsService(db);

    const items = await service.listPendingQuestions(COMPANY_ID, CONVERSATION_ID, {
      actor,
      userId: USER_ID,
      conversation: makeConversationRow(),
    });

    expect(items).toEqual([]);
    expect(appliedLimits).toEqual([{ table: "issue_thread_interactions", limit: 501 }]);
    expect(executedTables).toEqual([
      "issue_thread_interactions",
      "chat_task_handoffs",
    ]);
    expect(taskQuestionsMock).not.toHaveBeenCalled();

    const pgDialect = new PgDialect();
    const taskScopeWheres = whereConditions.filter(
      (entry) => entry.table === "chat_task_handoffs" || entry.table === "issues",
    );
    expect(taskScopeWheres).toHaveLength(3);
    for (const entry of taskScopeWheres) {
      expect(entry.condition).toBeDefined();
      const compiled = pgDialect.sqlToQuery(entry.condition!);
      expect(compiled.sql).toMatch(/= any\(\$\d+::uuid\[\]\)/);
      expect(compiled.params.length).toBeLessThan(20);
      expect(
        compiled.params.some((param) => Array.isArray(param) && param.length === 25),
      ).toBe(true);
    }
  });

  it("falls back to in-SQL EXISTS without sending a large uuid[] array when company pending questions exceed the 500-row cap", async () => {
    const overflowRows = Array.from({ length: 501 }, (_, i) => ({
      issueId: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
    }));
    const { db, executedTables, whereConditions, appliedLimits } = makeMockDb([
      overflowRows, // capped at LIMIT 501
      [], // single unionAll taskScopes query
    ]);
    const service = conversationDecisionReceiptsService(db);

    const items = await service.listPendingQuestions(COMPANY_ID, CONVERSATION_ID, {
      actor,
      userId: USER_ID,
      conversation: makeConversationRow(),
    });

    expect(items).toEqual([]);
    expect(appliedLimits).toEqual([{ table: "issue_thread_interactions", limit: 501 }]);
    expect(executedTables).toEqual([
      "issue_thread_interactions",
      "chat_task_handoffs",
    ]);
    expect(taskQuestionsMock).not.toHaveBeenCalled();

    const pgDialect = new PgDialect();
    const taskScopeWheres = whereConditions.filter(
      (entry) => entry.table === "chat_task_handoffs" || entry.table === "issues",
    );
    expect(taskScopeWheres).toHaveLength(3);
    for (const entry of taskScopeWheres) {
      expect(entry.condition).toBeDefined();
      const compiled = pgDialect.sqlToQuery(entry.condition!);
      expect(compiled.sql).toContain('exists (select 1 from "issue_thread_interactions"');
      expect(compiled.sql).toContain(`"status" = 'pending'`);
      expect(compiled.sql).not.toMatch(/= any\(\$\d+::uuid\[\]\)/);
      expect(compiled.params.some((param) => Array.isArray(param))).toBe(false);
    }
  });

  it("overlaps boundary comment lookup with issueReadSqlCondition in list() when conversation is preauthorized", async () => {
    const boundaryCommentId = "77777777-7777-4777-8777-777777777777";
    let resolveReadable!: (value: unknown) => void;
    issueReadSqlConditionMock.mockImplementationOnce(
      () => new Promise((resolve) => {
        resolveReadable = resolve;
      }),
    );

    const { db, executedTables } = makeMockDb([
      [{ createdAt: new Date("2026-10-06T12:10:00Z") }], // boundary comment lookup
      [], // single unionAll taskScopes query
    ]);
    const service = conversationDecisionReceiptsService(db);

    const listPromise = service.list(COMPANY_ID, CONVERSATION_ID, {
      actor,
      userId: USER_ID,
      conversation: {
        ...makeConversationRow(),
        conversationSessionGeneration: 1,
        conversationBoundaryCommentId: boundaryCommentId,
      },
    });

    // Let queued microtasks run while issueReadSqlCondition remains blocked and
    // verify the boundary query actually executed (via .then), not just built.
    await Promise.resolve();
    expect(executedTables).toEqual(["issue_comments"]);

    resolveReadable(sql`true`);
    const page = await listPromise;
    expect(page).toEqual({ items: [], nextCursor: null });
    expect(executedTables).toEqual(["issue_comments", "chat_task_handoffs"]);
  });

  it("evaluates issueReadSqlCondition once across source() and handoffs query for listCreatedTasks() including non-empty rows", async () => {
    const taskId = "44444444-4444-4444-8444-444444444444";
    const createdAt = new Date("2026-10-06T12:05:00Z");
    const updatedAt = new Date("2026-10-06T12:15:00Z");
    const { db } = makeMockDb([
      [makeConversationRow()], // source()
      [], // tasks that asked the person something
      [
        {
          issueId: taskId,
          identifier: "CHAT-101",
          title: "Follow-up task",
          status: "in_progress",
          createdAt,
          updatedAt,
          sourceRunId: null,
          createdAtCursor: createdAt.toISOString(),
          suggestionInteractionId: null,
          completionReportCommentId: null,
        },
      ], // created tasks query
    ]);
    const service = conversationDecisionReceiptsService(db);

    const page = await service.listCreatedTasks(COMPANY_ID, CONVERSATION_ID, {
      actor,
      userId: USER_ID,
    });

    expect(page.items).toHaveLength(1);
    expect(page.items[0]?.id).toBe(`chat_handoff:${taskId}`);
    expect(page.items[0]?.updatedAt).toBe(updatedAt.toISOString());
    expect(page.nextCursor).toBeNull();
    expect(issueReadSqlConditionMock).toHaveBeenCalledTimes(1);
    expect(issueReadSqlConditionMock).toHaveBeenCalledWith(db, actor);
  });

  it("preserves fail-closed notFound when source() returns no readable conversation", async () => {
    const { db } = makeMockDb([
      [], // source() blocked by ACL / company boundary
    ]);
    const service = conversationDecisionReceiptsService(db);

    await expect(
      service.list(COMPANY_ID, CONVERSATION_ID, { actor, userId: USER_ID }),
    ).rejects.toThrow("Conversation not found");
    expect(issueReadSqlConditionMock).toHaveBeenCalledTimes(1);
  });

  it("forwards precomputedReadCondition from listPendingQuestions to attentionService.taskQuestions without re-evaluating ACL SQL", async () => {
    const handoffTaskId = "55555555-5555-4555-8555-555555555555";
    const precomputed = sql<boolean>`"issues"."company_id" = ${COMPANY_ID}`;
    const expectedItems = [{ id: "q-handoff" }] as unknown as AttentionItem[];
    taskQuestionsMock.mockResolvedValueOnce(expectedItems);

    const { db } = makeMockDb([
      [{ issueId: handoffTaskId }], // pending issue_thread_interactions
      [{ id: handoffTaskId, isHandoff: true }], // taskScopes
    ]);
    const service = conversationDecisionReceiptsService(db);

    const items = await service.listPendingQuestions(COMPANY_ID, CONVERSATION_ID, {
      actor,
      userId: USER_ID,
      conversation: makeConversationRow(),
      precomputedReadCondition: precomputed,
    });

    expect(items).toEqual(expectedItems);
    expect(issueReadSqlConditionMock).not.toHaveBeenCalled();
    expect(taskQuestionsMock).toHaveBeenCalledWith(
      COMPANY_ID,
      [handoffTaskId],
      expect.objectContaining({
        actor,
        userId: USER_ID,
        precomputedReadCondition: precomputed,
      }),
    );
  });

  it("loads narrow conversation access context via getConversationAccessContext without querying labels or description", async () => {
    const row = {
      ...makeConversationRow(),
      identifier: "CHAT-1",
      projectId: null,
      parentId: null,
      assigneeAgentId: AGENT_ID,
      assigneeUserId: null,
      status: "in_progress",
      originKind: null,
      originId: null,
      responsibleUserId: null,
      executionWorkspaceId: null,
    };
    const { db, queriedTables } = makeMockDb([[row]]);
    const service = conversationDecisionReceiptsService(db);

    expect(await service.getConversationAccessContext("not-an-id")).toBeNull();
    const loaded = await service.getConversationAccessContext(CONVERSATION_ID);
    expect(loaded).toEqual(row);
    expect(queriedTables).toEqual(["issues"]);
  });
});
