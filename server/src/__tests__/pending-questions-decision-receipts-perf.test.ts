import { getTableName, sql, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import type { AttentionItem, IssueThreadInteraction } from "@paperclipai/shared";
import type { AuthorizationActor } from "../services/authorization.js";

const issueReadSqlConditionMock = vi.fn();
const approvalReadSqlConditionMock = vi.fn();
const syncItemsMock = vi.fn();
const listInteractionsByIdsMock = vi.fn();

vi.mock("../services/authorization.js", async () => {
  const actual = await vi.importActual<typeof import("../services/authorization.js")>(
    "../services/authorization.js",
  );
  return {
    ...actual,
    issueReadSqlCondition: (...args: unknown[]) => issueReadSqlConditionMock(...args),
    approvalReadSqlCondition: (...args: unknown[]) => approvalReadSqlConditionMock(...args),
  };
});

vi.mock("../services/decision-retention.js", async () => {
  const actual = await vi.importActual<typeof import("../services/decision-retention.js")>(
    "../services/decision-retention.js",
  );
  return {
    ...actual,
    decisionRetentionService: () => ({
      syncItems: (...args: unknown[]) => syncItemsMock(...args),
    }),
  };
});

vi.mock("../services/issue-thread-interactions.js", async () => {
  const actual = await vi.importActual<typeof import("../services/issue-thread-interactions.js")>(
    "../services/issue-thread-interactions.js",
  );
  return {
    ...actual,
    issueThreadInteractionService: () => ({
      listByIds: (...args: unknown[]) => listInteractionsByIdsMock(...args),
    }),
  };
});

import { conversationDecisionReceiptsService } from "../services/conversation-decision-receipts.js";
import { decisionHistoryService } from "../services/decision-history.js";
import { loadTaskQuestions, type TaskQuestionAttentionDeps } from "../services/attention-task-questions.js";

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const CONVERSATION_ID = "22222222-2222-4222-8222-222222222222";
const AGENT_ID = "33333333-3333-4333-8333-333333333333";
const TRIAGE_AGENT_ID = "44444444-4444-4444-8444-444444444444";
const USER_ID = "user-1";

const actor: AuthorizationActor = {
  type: "board",
  userId: USER_ID,
  source: "session",
  companyIds: [COMPANY_ID],
};

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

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

function makeTableRouterMockDb(
  handlers: Record<string, (callIndexForTable: number) => Promise<unknown[]> | unknown[]>,
) {
  const executedTables: string[] = [];
  const tableCounts = new Map<string, number>();
  const whereByTable = new Map<string, SQL | undefined>();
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
      return chain;
    };
    chain.innerJoin = pass;
    chain.leftJoin = pass;
    chain.leftJoinLateral = pass;
    chain.unionAll = pass;
    chain.as = pass;
    chain.where = (condition?: SQL) => {
      whereByTable.set(tableName, condition);
      return chain;
    };
    chain.orderBy = pass;
    chain.limit = pass;
    chain.then = (resolve: (value: unknown) => unknown, reject?: (err: unknown) => unknown) => {
      const count = tableCounts.get(tableName) ?? 0;
      tableCounts.set(tableName, count + 1);
      executedTables.push(tableName);
      const handler = handlers[tableName];
      const result = handler ? Promise.resolve(handler(count)) : Promise.resolve([]);
      return result.then(resolve, reject);
    };
    return chain;
  };
  return {
    db: {
      select: vi.fn(() => makeChain()),
      selectDistinctOn: vi.fn(() => makeChain()),
    } as unknown as Db,
    executedTables,
    tableCounts,
    whereByTable,
  };
}

describe("decision-receipts source-kind pruning and scoped approval semi-join", () => {
  beforeEach(() => {
    issueReadSqlConditionMock.mockReset();
    issueReadSqlConditionMock.mockResolvedValue(sql`true`);
    approvalReadSqlConditionMock.mockReset();
    approvalReadSqlConditionMock.mockResolvedValue(sql`true`);
  });

  it("skips decisions, approvals, and approvalReadSqlCondition when taskScopes reports only resolved interactions", async () => {
    const taskId = "55555555-5555-4555-8555-555555555555";
    const interactionId = "66666666-6666-4666-8666-666666666666";
    const resolvedAt = new Date("2026-10-06T12:15:00.000Z");

    const { db, executedTables } = makeTableRouterMockDb({
      chat_task_handoffs: () => [
        {
          id: taskId,
          isHandoff: true,
          hasInteraction: true,
          hasDecision: false,
          hasApproval: false,
        },
      ],
      companies: () => [{ prefix: "PAP", budgetOwnerUserId: null }],
      issue_thread_interactions: () => [
        {
          sourceId: interactionId,
          issueId: taskId,
          issueIdentifier: "PAP-101",
          issueTitle: "Deploy fix",
          agentId: AGENT_ID,
          agentName: "Codie",
          projectId: null,
          projectName: null,
          title: "Approve deploy?",
          outcome: "accepted",
          resolvedAt,
          resolvedByUserId: USER_ID,
          resolvedByAgentId: null,
          kind: "request_confirmation",
          payloadTarget: { type: "issue_document", key: "plan", revisionId: "rev-1" },
          result: { outcome: null, summary: null, reason: null, cancellationReason: null },
        },
      ],
      activity_log: () => [],
    });

    const page = await conversationDecisionReceiptsService(db).list(COMPANY_ID, CONVERSATION_ID, {
      actor,
      userId: USER_ID,
      conversation: makeConversationRow(),
      precomputedReadCondition: sql<boolean>`true`,
    });

    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({
      id: `issue_thread_interaction:${interactionId}`,
      title: "Approve deploy?",
      label: "Approved",
      target: { kind: "issue_document", key: "plan", revisionId: "rev-1" },
    });
    expect(approvalReadSqlConditionMock).not.toHaveBeenCalled();
    expect(executedTables).not.toContain("decisions");
    expect(executedTables).not.toContain("approvals");
    expect(executedTables).toHaveLength(4);
    expect(executedTables[0]).toBe("chat_task_handoffs");
    expect(new Set(executedTables.slice(1, 3))).toEqual(
      new Set(["companies", "issue_thread_interactions"]),
    );
    expect(executedTables[3]).toBe("activity_log");
  });

  it("adds an issue_approvals semi-join filter on approvals when issueScopes is set and approvals are included", async () => {
    const taskIds = [
      "55555555-5555-4555-8555-555555555551",
      "55555555-5555-4555-8555-555555555552",
    ];
    const { db, whereByTable, executedTables } = makeTableRouterMockDb({
      companies: () => [{ prefix: "PAP", budgetOwnerUserId: null }],
      issue_thread_interactions: () => [],
      decisions: () => [],
      approvals: () => [],
    });

    const page = await decisionHistoryService(db).list(COMPANY_ID, {
      actor,
      userId: USER_ID,
      sort: "newest",
      precomputedReadCondition: sql<boolean>`true`,
      issueScopes: [{ issueIds: taskIds }],
      includeSourceKinds: { interactions: false, decisions: false, approvals: true },
    });

    expect(page).toEqual({ items: [], nextCursor: null });
    expect(executedTables).not.toContain("issue_thread_interactions");
    expect(executedTables).not.toContain("decisions");
    expect(executedTables).toContain("approvals");

    const pgDialect = new PgDialect();
    const compiled = pgDialect.sqlToQuery(whereByTable.get("approvals")!);
    expect(compiled.sql).toContain('from "issue_approvals" scoped_ia');
    expect(compiled.params).toContainEqual(taskIds);
  });

  it("keeps query count constant (no N+1) as the number of handoff tasks grows from 1 to 10", async () => {
    async function runWithTaskCount(count: number) {
      const taskRows = Array.from({ length: count }, (_, idx) => ({
        id: `55555555-5555-4555-8555-${String(idx + 1).padStart(12, "0")}`,
        isHandoff: true,
        hasInteraction: true,
        hasDecision: false,
        hasApproval: false,
      }));
      const interactionRows = taskRows.map((task, idx) => ({
        sourceId: `66666666-6666-4666-8666-${String(idx + 1).padStart(12, "0")}`,
        issueId: task.id,
        issueIdentifier: `PAP-${100 + idx}`,
        issueTitle: `Task ${idx + 1}`,
        agentId: AGENT_ID,
        agentName: "Codie",
        projectId: null,
        projectName: null,
        title: `Question ${idx + 1}`,
        outcome: "answered",
        resolvedAt: new Date(Date.UTC(2026, 9, 6, 12, idx, 0)),
        resolvedByUserId: USER_ID,
        resolvedByAgentId: null,
        kind: "ask_user_questions",
        payloadTarget: null,
        result: { outcome: null, summary: null, reason: null, cancellationReason: null },
      }));

      const { db, executedTables } = makeTableRouterMockDb({
        chat_task_handoffs: () => taskRows,
        companies: () => [{ prefix: "PAP", budgetOwnerUserId: null }],
        issue_thread_interactions: () => interactionRows,
        activity_log: () => [],
      });

      const page = await conversationDecisionReceiptsService(db).list(COMPANY_ID, CONVERSATION_ID, {
        actor,
        userId: USER_ID,
        conversation: makeConversationRow(),
        precomputedReadCondition: sql<boolean>`true`,
      });
      return { page, queryCount: executedTables.length };
    }

    const single = await runWithTaskCount(1);
    const ten = await runWithTaskCount(10);

    expect(single.page.items).toHaveLength(1);
    expect(ten.page.items).toHaveLength(10);
    expect(ten.queryCount).toBe(single.queryCount);
  });
});

describe("loadTaskQuestions wave collapsing and duplicate query elimination", () => {
  beforeEach(() => {
    issueReadSqlConditionMock.mockReset();
    issueReadSqlConditionMock.mockResolvedValue(sql`true`);
    syncItemsMock.mockReset();
    syncItemsMock.mockResolvedValue(new Map());
    listInteractionsByIdsMock.mockReset();
    listInteractionsByIdsMock.mockResolvedValue(new Map<string, IssueThreadInteraction>());
  });

  function makeQuestionFixture(count: number) {
    const now = Date.UTC(2026, 9, 6, 13, 0, 0);
    const issueIds = Array.from({ length: count }, (_, idx) =>
      `77777777-7777-4777-8777-${String(idx + 1).padStart(12, "0")}`,
    );
    const interactionRows = issueIds.map((issueId, idx) => ({
      id: `88888888-8888-4888-8888-${String(idx + 1).padStart(12, "0")}`,
      issueId,
      kind: "ask_user_questions",
      status: "pending",
      continuationPolicy: "wake_assignee",
      sourceRunId: null,
      title: `Need answer ${idx + 1}`,
      summary: `Question summary ${idx + 1}`,
      changeContent: null,
      payload: { questions: [{ id: "q1", prompt: `Prompt ${idx + 1}?` }] },
      addresseeAgentId: null,
      addresseeUserId: USER_ID,
      createdByAgentId: AGENT_ID,
      createdByUserId: null,
      requestedResolverPolicy: "anyone",
      effectiveResolverPolicy: "anyone",
      resolverPolicyProvenance: "inherited",
      effectiveResolverPolicySource: "requested",
      createdAt: new Date(now - (idx + 1) * 60_000),
      updatedAt: new Date(now - (idx + 1) * 30_000),
      active: true,
      required: true,
      isDashboardIssue: false,
    }));
    const issueRows = issueIds.map((issueId, idx) => ({
      id: issueId,
      companyId: COMPANY_ID,
      identifier: `PAP-${200 + idx}`,
      title: `Task ${idx + 1}`,
      status: "in_progress",
      priority: "medium",
      reviewPolicy: null,
      assigneeAgentId: AGENT_ID,
      assigneeUserId: null,
      conversationAgentId: null,
      executionWorkspaceId: null,
      createdAt: new Date(now - 300_000),
      updatedAt: new Date(now - 60_000),
      projectId: "99999999-9999-4999-8999-999999999999",
      projectName: "Core",
      projectColor: "#3366ff",
      projectIcon: "rocket",
      workspaceId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      workspaceName: "main",
    }));
    return { now, issueIds, interactionRows, issueRows };
  }

  function makeDeps(overrides: Partial<TaskQuestionAttentionDeps> = {}): TaskQuestionAttentionDeps {
    return {
      loadCompanyAttentionConfig: vi.fn(async () => ({
        prefix: "PAP",
        defaultDecisionOwnerUserId: null,
        budgetOwnerUserId: null,
      })),
      dismissalByKey: vi.fn(async () => new Map()),
      resolveIssueAudienceContextMap: vi.fn<TaskQuestionAttentionDeps["resolveIssueAudienceContextMap"]>(
        async (_db, _companyId, ids) =>
          new Map(
            ids
              .filter((id): id is string => Boolean(id))
              .map((id) => [
                id,
                {
                  issueId: id,
                  conversationUserId: null,
                  assigneeUserId: null,
                  instigatorUserId: USER_ID,
                  projectId: null,
                  projectDecisionOwnerUserId: null,
                },
              ]),
          ),
      ),
      enrichAttentionItems: vi.fn<TaskQuestionAttentionDeps["enrichAttentionItems"]>(
        async (_db, _companyId, items, _now, preloaded) => {
          const triageByKey = new Map(
            preloaded.triageRows.map((row) => [`${row.sourceKind}:${row.sourceId}`, row]),
          );
          return items.map((item) => {
            const triage = triageByKey.get(`${item.sourceKind}:${item.subject.id}`);
            return {
              ...item,
              decideByAttribution: triage
                ? {
                    type: triage.setByType as NonNullable<AttentionItem["decideByAttribution"]>["type"],
                    agentId: triage.setByAgentId ?? null,
                    agentName: null,
                    userId: triage.setByUserId ?? null,
                    runId: triage.setByRunId ?? null,
                    responsibleUserId: triage.responsibleUserId ?? null,
                    updatedAt: triage.updatedAt.toISOString(),
                  }
                : null,
            };
          });
        },
      ),
      interactionDetail: vi.fn(() => ({ kind: "interaction" } as unknown as NonNullable<AttentionItem["detail"]>)),
      resolveBlockingIssue: vi.fn(() => null),
      issueImages: vi.fn(() => []),
      ...overrides,
    };
  }

  it("overlaps resolveIssueAudienceContextMap in Wave 2, skips duplicate decision_triage and issues context queries, and overlaps presentation with queue/retention", async () => {
    const { now, issueIds, interactionRows, issueRows } = makeQuestionFixture(1);
    const companyConfigDeferred = makeDeferred<{
      prefix: string;
      defaultDecisionOwnerUserId: string | null;
      budgetOwnerUserId: string | null;
    }>();
    const audienceDeferred = makeDeferred<Map<string, any>>();
    const syncDeferred = makeDeferred<Map<string, any>>();
    let audienceStarted = false;
    let presentationStartedWhileSyncPending = false;

    const triageRow = {
      id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      companyId: COMPANY_ID,
      sourceKind: "issue_thread_interaction",
      sourceId: interactionRows[0]!.id,
      decideBy: null,
      decideByDate: null,
      snoozedUntil: null,
      setByType: "agent",
      setByAgentId: TRIAGE_AGENT_ID,
      setByUserId: null,
      setByRunId: null,
      responsibleUserId: null,
      createdAt: new Date(now - 60_000),
      updatedAt: new Date(now - 10_000),
    };

    syncItemsMock.mockImplementationOnce(() => syncDeferred.promise);
    listInteractionsByIdsMock.mockImplementationOnce(async () => {
      presentationStartedWhileSyncPending = true;
      return new Map<string, IssueThreadInteraction>();
    });

    const { db, tableCounts } = makeTableRouterMockDb({
      issue_thread_interactions: () => interactionRows,
      agents: () => [
        { id: AGENT_ID, name: "Codie", status: "idle", reportsTo: null, adapterType: "codex_local" },
        { id: TRIAGE_AGENT_ID, name: "Triager", status: "idle", reportsTo: null, adapterType: "codex_local" },
      ],
      issues: () => issueRows,
      decision_retention: () => [],
      decision_triage: () => [triageRow],
      decision_queues: () => [{ id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", key: "questions", seedRulesEnabled: true }],
      issue_work_products: () => [],
      decision_queue_items: () => [
        {
          sourceKind: "issue_thread_interaction",
          sourceId: interactionRows[0]!.id,
          key: "questions",
          title: "Questions",
          retentionDays: null,
        },
      ],
      issue_attachments: () => [],
      decision_training_examples: () => [],
      activity_log: () => [],
    });

    const deps = makeDeps({
      loadCompanyAttentionConfig: vi.fn(() => companyConfigDeferred.promise),
      resolveIssueAudienceContextMap: vi.fn(() => {
        audienceStarted = true;
        return audienceDeferred.promise;
      }),
    });

    const promise = loadTaskQuestions(
      db,
      COMPANY_ID,
      issueIds,
      { actor, userId: USER_ID, precomputedReadCondition: sql<boolean>`true` },
      now,
      deps,
    );

    // Flush microtasks so Wave 1 completes and Wave 2 begins while companyConfig is still pending.
    await new Promise((resolve) => setImmediate(resolve));
    expect(audienceStarted).toBe(true);

    companyConfigDeferred.resolve({
      prefix: "PAP",
      defaultDecisionOwnerUserId: null,
      budgetOwnerUserId: null,
    });
    audienceDeferred.resolve(
      new Map([
        [
          issueIds[0]!,
          {
            issueId: issueIds[0]!,
            conversationUserId: null,
            assigneeUserId: null,
            instigatorUserId: USER_ID,
            projectId: null,
            projectDecisionOwnerUserId: null,
          },
        ],
      ]),
    );

    // Flush microtasks so Wave 3 starts while decisionRetentionService.syncItems is still pending.
    await new Promise((resolve) => setImmediate(resolve));
    expect(presentationStartedWhileSyncPending).toBe(true);

    syncDeferred.resolve(new Map());
    const items = await promise;

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      rank: 1,
      project: { id: "99999999-9999-4999-8999-999999999999", name: "Core" },
      workspace: { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", name: "main" },
      decideByAttribution: { agentId: TRIAGE_AGENT_ID, agentName: "Triager" },
    });
    // decision_triage is queried ONCE (not twice across Wave 2 and Wave 4)
    expect(tableCounts.get("decision_triage")).toBe(1);
    // issues is queried ONCE (not re-queried in loadAttentionPresentationBundle via loadIssueContextByIds)
    expect(tableCounts.get("issues")).toBe(1);
  });

  it("keeps query count constant (no N+1) as pending questions scale from 1 to 10", async () => {
    async function runWithCount(count: number) {
      const { now, issueIds, interactionRows, issueRows } = makeQuestionFixture(count);
      const { db, executedTables } = makeTableRouterMockDb({
        issue_thread_interactions: () => interactionRows,
        agents: () => [{ id: AGENT_ID, name: "Codie", status: "idle", reportsTo: null, adapterType: "codex_local" }],
        issues: () => issueRows,
        decision_retention: () => [],
        decision_triage: () => [],
        decision_queues: () => [{ id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", key: "questions", seedRulesEnabled: true }],
        issue_work_products: () => [],
        decision_queue_items: () =>
          interactionRows.map((row) => ({
            sourceKind: "issue_thread_interaction",
            sourceId: row.id,
            key: "questions",
            title: "Questions",
            retentionDays: null,
          })),
        issue_attachments: () => [],
        decision_training_examples: () => [],
        activity_log: () => [],
      });

      const items = await loadTaskQuestions(
        db,
        COMPANY_ID,
        issueIds,
        { actor, userId: USER_ID, precomputedReadCondition: sql<boolean>`true` },
        now,
        makeDeps(),
      );
      return { items, queryCount: executedTables.length };
    }

    const one = await runWithCount(1);
    const ten = await runWithCount(10);

    expect(one.items).toHaveLength(1);
    expect(ten.items).toHaveLength(10);
    expect(ten.queryCount).toBe(one.queryCount);
  });
});
