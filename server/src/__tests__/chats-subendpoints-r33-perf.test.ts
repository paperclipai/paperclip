import { getTableName, sql, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import type { AuthorizationActor } from "../services/authorization.js";
import { createAttentionReadTiming } from "../services/attention-read-timing.js";

const mocks = vi.hoisted(() => ({
  loadSharedAttentionLivenessFacts: vi.fn(),
  loadIdleExternalChatIssueIds: vi.fn(),
  loadBlockedAttentionRootsFast: vi.fn(),
  issueSummaryMap: vi.fn(),
  listAttentionExhaustedRuns: vi.fn(),
  listFailedRunsWithNewerRun: vi.fn(),
  loadNewestSettledConfirmationAt: vi.fn(),
  providerHoldRuns: vi.fn(),
  scheduledProviderWaits: vi.fn(),
  listOpenIncidents: vi.fn(),
  listReviewAttention: vi.fn(),
  listBlockerAttentionBatch: vi.fn(),
  issueReadSqlCondition: vi.fn(),
  taskQuestions: vi.fn(),
  runLogStoreRead: vi.fn(),
}));

vi.mock("../services/issue-review-attention-queries.js", async () => {
  const actual = await vi.importActual<typeof import("../services/issue-review-attention-queries.js")>(
    "../services/issue-review-attention-queries.js",
  );
  return {
    ...actual,
    loadSharedAttentionLivenessFacts: mocks.loadSharedAttentionLivenessFacts,
  };
});

vi.mock("../services/attention-feed-presentation.js", async () => {
  const actual = await vi.importActual<typeof import("../services/attention-feed-presentation.js")>(
    "../services/attention-feed-presentation.js",
  );
  return {
    ...actual,
    loadIdleExternalChatIssueIds: mocks.loadIdleExternalChatIssueIds,
    loadBlockedAttentionRootsFast: mocks.loadBlockedAttentionRootsFast,
    issueSummaryMap: mocks.issueSummaryMap,
  };
});

vi.mock("../services/attention-exhausted-runs.js", () => ({
  listAttentionExhaustedRuns: mocks.listAttentionExhaustedRuns,
}));

vi.mock("../services/attention-provider-limits.js", () => ({
  providerHoldRuns: mocks.providerHoldRuns,
  scheduledProviderWaits: mocks.scheduledProviderWaits,
}));

vi.mock("../services/attention-source-eligibility.js", async () => {
  const actual = await vi.importActual<typeof import("../services/attention-source-eligibility.js")>(
    "../services/attention-source-eligibility.js",
  );
  return {
    ...actual,
    listFailedRunsWithNewerRun: mocks.listFailedRunsWithNewerRun,
    loadNewestSettledConfirmationAt: mocks.loadNewestSettledConfirmationAt,
  };
});

vi.mock("../services/budgets.js", () => ({
  budgetService: () => ({
    listOpenIncidents: mocks.listOpenIncidents,
  }),
}));

vi.mock("../services/issues.js", async () => {
  const actual = await vi.importActual<typeof import("../services/issues.js")>("../services/issues.js");
  return {
    ...actual,
    issueService: () => ({
      listReviewAttention: mocks.listReviewAttention,
      listBlockerAttentionBatch: mocks.listBlockerAttentionBatch,
    }),
  };
});

vi.mock("../services/authorization.js", async () => {
  const actual = await vi.importActual<typeof import("../services/authorization.js")>(
    "../services/authorization.js",
  );
  return {
    ...actual,
    issueReadSqlCondition: (...args: unknown[]) => mocks.issueReadSqlCondition(...args),
  };
});

vi.mock("../services/attention.js", async () => {
  const actual = await vi.importActual<typeof import("../services/attention.js")>(
    "../services/attention.js",
  );
  return {
    ...actual,
    attentionService: () => ({
      taskQuestions: (...args: unknown[]) => mocks.taskQuestions(...args),
    }),
  };
});

vi.mock("../services/run-log-store.js", async () => {
  const actual = await vi.importActual<typeof import("../services/run-log-store.js")>(
    "../services/run-log-store.js",
  );
  return {
    ...actual,
    getRunLogStore: () => ({
      read: (...args: unknown[]) => mocks.runLogStoreRead(...args),
    }),
  };
});

import { loadAttentionSourceLanes } from "../services/attention-source-lanes.js";
import { conversationDecisionReceiptsService } from "../services/conversation-decision-receipts.js";
import {
  enrichCommentsWithDerivedAgentAttribution,
  enrichIssueCommentsWithDb,
} from "../services/issue-comment-enrichment.js";

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const CONVERSATION_ID = "22222222-2222-4222-8222-222222222222";
const ISSUE_ID_A = "33333333-3333-4333-8333-333333333333";
const ISSUE_ID_B = "44444444-4444-4444-8444-444444444444";
const AGENT_ID = "55555555-5555-4555-8555-555555555555";
const RUN_ID_A = "66666666-6666-4666-8666-666666666666";
const RUN_ID_B = "77777777-7777-4777-8777-777777777777";
const COMMENT_ID_A = "88888888-8888-4888-8888-888888888888";
const COMMENT_ID_B = "99999999-9999-4999-8999-999999999999";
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
    conversationSessionGeneration: 0,
    conversationBoundaryCommentId: null,
    createdAt: new Date("2026-10-06T12:00:00Z"),
  };
}

function makeCommentRow(overrides: Record<string, unknown> = {}) {
  return {
    id: COMMENT_ID_A,
    companyId: COMPANY_ID,
    issueId: ISSUE_ID_A,
    authorAgentId: AGENT_ID,
    authorUserId: null,
    authorType: "agent",
    body: "Hello world",
    presentation: null,
    metadata: null,
    createdByRunId: null,
    derivedAuthorAgentId: null,
    derivedCreatedByRunId: null,
    derivedAuthorSource: null,
    fastResponseRequestId: null,
    deletedAt: null,
    deletedByType: null,
    deletedByAgentId: null,
    deletedByUserId: null,
    deletedByRunId: null,
    createdAt: new Date("2026-10-06T12:05:00Z"),
    updatedAt: new Date("2026-10-06T12:05:00Z"),
    ...overrides,
  };
}

function createFakeReadDb(rowsByCall: unknown[][] = []) {
  let index = 0;
  const makeBuilder = () => {
    const rows = rowsByCall[index++] ?? [];
    const promise = Promise.resolve(rows);
    const builder: Record<string, unknown> = {
      from: () => builder,
      innerJoin: () => builder,
      leftJoin: () => builder,
      where: () => builder,
      orderBy: () => builder,
      limit: () => builder,
      then: promise.then.bind(promise),
      catch: promise.catch.bind(promise),
      finally: promise.finally.bind(promise),
    };
    return builder;
  };
  return {
    select: vi.fn(() => makeBuilder()),
  } as unknown as Db;
}

describe("Round 33 Chats sub-endpoints performance", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.loadIdleExternalChatIssueIds.mockResolvedValue(["idle-chat-1"]);
    mocks.loadBlockedAttentionRootsFast.mockResolvedValue([]);
    mocks.issueSummaryMap.mockResolvedValue(new Map());
    mocks.listAttentionExhaustedRuns.mockResolvedValue([]);
    mocks.listFailedRunsWithNewerRun.mockResolvedValue(new Set());
    mocks.loadNewestSettledConfirmationAt.mockResolvedValue(new Map());
    mocks.providerHoldRuns.mockResolvedValue(new Set());
    mocks.scheduledProviderWaits.mockResolvedValue(new Map());
    mocks.listOpenIncidents.mockResolvedValue([]);
    mocks.listReviewAttention.mockResolvedValue(new Map());
    mocks.listBlockerAttentionBatch.mockResolvedValue({
      attention: new Map(),
      deferredRootIds: new Set(),
      nodeCount: 0,
      edgeCount: 0,
    });
    mocks.issueReadSqlCondition.mockResolvedValue(sql`true`);
    mocks.taskQuestions.mockResolvedValue([]);
    mocks.runLogStoreRead.mockResolvedValue({ content: "", nextOffset: undefined });
  });

  describe("attention-source-lanes idle external chat gating", () => {
    it("skips loadIdleExternalChatIssueIds when questionIssueIds is scoped without approvals or all sources", async () => {
      const readDb = createFakeReadDb([
        [
          {
            id: "inter-1",
            issueId: ISSUE_ID_A,
            kind: "ask_user_questions",
            status: "pending",
            continuationPolicy: "pause",
            sourceRunId: null,
            title: "Need input",
            summary: null,
            changeContent: "h1",
            payload: {},
            addresseeAgentId: null,
            addresseeUserId: USER_ID,
            createdByAgentId: AGENT_ID,
            createdByUserId: null,
            requestedResolverPolicy: null,
            effectiveResolverPolicy: null,
            resolverPolicyProvenance: null,
            effectiveResolverPolicySource: null,
            createdAt: new Date("2026-10-06T12:00:00Z"),
            updatedAt: new Date("2026-10-06T12:00:00Z"),
            active: true,
            required: true,
            isDashboardIssue: false,
          },
        ],
      ]);

      await loadAttentionSourceLanes({
        readDb,
        companyId: COMPANY_ID,
        readCondition: sql<boolean>`true`,
        dismissals: new Map(),
        timing: createAttentionReadTiming(),
        summaryOnly: false,
        countsOnly: false,
        includeQueues: false,
        includeApprovals: false,
        includeAllSources: false,
        includeJoins: false,
        all: true,
        openDecisionLimit: 20,
        questionIssueIds: [ISSUE_ID_A],
      });

      expect(mocks.loadIdleExternalChatIssueIds).not.toHaveBeenCalled();
      expect(mocks.issueSummaryMap).toHaveBeenCalledWith(
        readDb,
        COMPANY_ID,
        [ISSUE_ID_A],
        expect.anything(),
        true,
        false,
        [],
      );
    });

    it("loads idleExternalChatIssueIds when includeApprovals is true", async () => {
      const readDb = createFakeReadDb([[], []]);

      await loadAttentionSourceLanes({
        readDb,
        companyId: COMPANY_ID,
        readCondition: sql<boolean>`true`,
        dismissals: new Map(),
        timing: createAttentionReadTiming(),
        summaryOnly: false,
        countsOnly: false,
        includeQueues: false,
        includeApprovals: true,
        includeAllSources: false,
        includeJoins: false,
        all: true,
        openDecisionLimit: 20,
      });

      expect(mocks.loadIdleExternalChatIssueIds).toHaveBeenCalledTimes(1);
      expect(mocks.loadIdleExternalChatIssueIds).toHaveBeenCalledWith(readDb, COMPANY_ID);
    });
  });

  describe("conversation-decision-receipts listPendingQuestions concurrency", () => {
    it("overlaps loadPendingQuestionIssueIds() with source() on the non-preauthorized path", async () => {
      let resolveSource!: (rows: unknown[]) => void;
      const executedTables: string[] = [];

      const db = {
        select: vi.fn(() => {
          let tableName = "<unknown>";
          const chain: Record<string, unknown> = {};
          const pass = () => chain;
          chain.from = (table: Parameters<typeof getTableName>[0]) => {
            tableName = getTableName(table);
            return chain;
          };
          chain.innerJoin = pass;
          chain.unionAll = pass;
          chain.where = pass;
          chain.orderBy = pass;
          chain.limit = pass;
          chain.then = (resolve: (value: unknown) => unknown, reject?: (err: unknown) => unknown) => {
            executedTables.push(tableName);
            if (tableName === "issues") {
              return new Promise<unknown[]>((res) => {
                resolveSource = res;
              }).then(resolve, reject);
            }
            return Promise.resolve([]).then(resolve, reject);
          };
          return chain;
        }),
      } as unknown as Db;

      const service = conversationDecisionReceiptsService(db);
      const pendingPromise = service.listPendingQuestions(COMPANY_ID, CONVERSATION_ID, {
        actor,
        userId: USER_ID,
      });

      // Let microtasks flush while source() is still pending.
      await Promise.resolve();
      await Promise.resolve();

      expect(executedTables).toEqual(["issues", "issue_thread_interactions"]);

      resolveSource([makeConversationRow()]);
      const items = await pendingPromise;
      expect(items).toEqual([]);
      expect(mocks.taskQuestions).not.toHaveBeenCalled();
    });

    it("fails closed with 404 without leaking data or unhandled rejections when source() misses while pending-questions query rejects", async () => {
      let rejectPending!: (err: Error) => void;
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason);
      };
      process.on("unhandledRejection", onUnhandled);

      try {
        const db = {
          select: vi.fn(() => {
            let tableName = "<unknown>";
            const chain: Record<string, unknown> = {};
            const pass = () => chain;
            chain.from = (table: Parameters<typeof getTableName>[0]) => {
              tableName = getTableName(table);
              return chain;
            };
            chain.innerJoin = pass;
            chain.unionAll = pass;
            chain.where = pass;
            chain.orderBy = pass;
            chain.limit = pass;
            chain.then = (resolve: (value: unknown) => unknown, reject?: (err: unknown) => unknown) => {
              if (tableName === "issues") {
                return Promise.resolve([]).then(resolve, reject);
              }
              return new Promise<unknown[]>((_, rej) => {
                rejectPending = rej;
              }).then(resolve, reject);
            };
            return chain;
          }),
        } as unknown as Db;

        const service = conversationDecisionReceiptsService(db);
        await expect(
          service.listPendingQuestions(COMPANY_ID, CONVERSATION_ID, {
            actor,
            userId: USER_ID,
          }),
        ).rejects.toMatchObject({
          status: 404,
          message: "Conversation not found",
        });

        // Reject the background pending-questions query after 404 was thrown.
        rejectPending(new Error("transient db error"));
        await new Promise((resolve) => setTimeout(resolve, 10));

        expect(unhandled).toEqual([]);
        expect(mocks.taskQuestions).not.toHaveBeenCalled();
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    });
  });

  describe("issue-comment-enrichment short-circuit and Tier-1 PK fast path", () => {
    function makeAttributionMockDb(selectResponses: unknown[][]) {
      const pgDialect = new PgDialect();
      let selectIndex = 0;
      const recordedQueries: Array<{
        table: string;
        hasInnerJoin: boolean;
        joinSql: string;
        joinParams: unknown[];
        whereSql: string;
      }> = [];
      const executeCalls: string[] = [];

      const db = {
        select: vi.fn(() => {
          let tableName = "<unknown>";
          let hasInnerJoin = false;
          let joinSql = "";
          let joinParams: unknown[] = [];
          let whereSql = "";
          const chain: Record<string, unknown> = {};
          const pass = () => chain;
          chain.from = (table: Parameters<typeof getTableName>[0]) => {
            tableName = getTableName(table);
            return chain;
          };
          chain.innerJoin = (target: unknown) => {
            hasInnerJoin = true;
            if (target && typeof target === "object") {
              try {
                const compiled = pgDialect.sqlToQuery(target as SQL);
                joinSql = compiled.sql;
                joinParams = compiled.params;
              } catch {
                joinSql = String(target);
              }
            }
            return chain;
          };
          chain.where = (cond?: SQL) => {
            if (cond) {
              whereSql = pgDialect.sqlToQuery(cond).sql;
            }
            return chain;
          };
          chain.orderBy = pass;
          chain.then = (resolve: (value: unknown) => unknown, reject?: (err: unknown) => unknown) => {
            recordedQueries.push({ table: tableName, hasInnerJoin, joinSql, joinParams, whereSql });
            const rows = selectResponses[selectIndex++] ?? [];
            return Promise.resolve(rows).then(resolve, reject);
          };
          return chain;
        }),
        execute: vi.fn(async (query: SQL) => {
          executeCalls.push(pgDialect.sqlToQuery(query).sql);
          return [];
        }),
      } as unknown as Db;

      return { db, recordedQueries, executeCalls };
    }

    it("executes 0 DB queries in enrichIssueCommentsWithDb when no comments qualify for enrichment", async () => {
      const { db, recordedQueries, executeCalls } = makeAttributionMockDb([]);
      const rows = [
        makeCommentRow({ id: COMMENT_ID_A, authorAgentId: AGENT_ID, authorUserId: null }),
        makeCommentRow({
          id: COMMENT_ID_B,
          authorAgentId: null,
          authorUserId: "local-board",
          derivedAuthorAgentId: AGENT_ID,
          derivedCreatedByRunId: RUN_ID_A,
          derivedAuthorSource: "run_id",
        }),
      ] as Parameters<typeof enrichIssueCommentsWithDb>[1];

      const enriched = await enrichIssueCommentsWithDb(db, rows, {
        instanceSettings: {
          getGeneral: async () => ({
            censorUsernameInLogs: false,
            feedbackDataSharingPreference: "prompt",
            backupRetention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 3 },
            holdBackgroundWakes: true,
            holdCommentWakes: true,
            wakeHoldMinutes: 5,
          }),
        },
      });

      expect(enriched).toHaveLength(2);
      expect(recordedQueries).toEqual([]);
      expect(executeCalls).toEqual([]);
      expect(db.select).not.toHaveBeenCalled();
    });

    it("resolves Tier-1 createdByRunId candidates via direct heartbeat_runs PK lookup with 0 context_snapshot/activity_log scans", async () => {
      const { db, recordedQueries, executeCalls } = makeAttributionMockDb([
        [
          {
            runId: RUN_ID_A,
            agentId: AGENT_ID,
            createdAt: new Date("2026-10-06T12:04:00Z"),
            startedAt: new Date("2026-10-06T12:04:00Z"),
            finishedAt: new Date("2026-10-06T12:05:30Z"),
            logStore: "local_file",
            logRef: "run-a.log",
            logBytes: 1200,
          },
        ],
      ]);

      const comments = [
        makeCommentRow({
          id: COMMENT_ID_A,
          authorAgentId: null,
          authorUserId: "local-board",
          createdByRunId: RUN_ID_A,
          derivedAuthorAgentId: null,
        }),
      ];

      const enriched = await enrichCommentsWithDerivedAgentAttribution(db, comments);

      expect(enriched[0]).toMatchObject({
        id: COMMENT_ID_A,
        derivedAuthorAgentId: AGENT_ID,
        derivedCreatedByRunId: RUN_ID_A,
        derivedAuthorSource: "run_id",
      });
      expect(recordedQueries).toHaveLength(1);
      expect(recordedQueries[0]?.table).toBe("heartbeat_runs");
      expect(recordedQueries[0]?.hasInnerJoin).toBe(false);
      expect(recordedQueries[0]?.joinSql).not.toContain("context_snapshot");
      expect(recordedQueries[0]?.joinSql).not.toContain("activity_log");
      expect(recordedQueries[0]?.whereSql).toContain('"company_id"');
      expect(mocks.runLogStoreRead).not.toHaveBeenCalled();
      expect(executeCalls).toHaveLength(1);
    });

    it("falls back to window scan and log read only for issues with unresolved legacy candidates lacking createdByRunId", async () => {
      const { db, recordedQueries, executeCalls } = makeAttributionMockDb([
        // Phase 1: direct PK lookup for Issue A's createdByRunId
        [
          {
            runId: RUN_ID_A,
            agentId: AGENT_ID,
            createdAt: new Date("2026-10-06T12:04:00Z"),
            startedAt: new Date("2026-10-06T12:04:00Z"),
            finishedAt: new Date("2026-10-06T12:05:30Z"),
            logStore: "local_file",
            logRef: "run-a.log",
            logBytes: 1200,
          },
        ],
        // Phase 2: fallback window scan only for Issue B's legacy comment
        [
          {
            targetIssueId: ISSUE_ID_B,
            runId: RUN_ID_B,
            agentId: AGENT_ID,
            createdAt: new Date("2026-10-06T12:04:00Z"),
            startedAt: new Date("2026-10-06T12:04:00Z"),
            finishedAt: new Date("2026-10-06T12:05:30Z"),
            logStore: "local_file",
            logRef: "run-b.log",
            logBytes: 512,
          },
        ],
      ]);

      mocks.runLogStoreRead.mockResolvedValueOnce({
        content: `posted comment id: ${COMMENT_ID_B}\n`,
        nextOffset: undefined,
      });

      const comments = [
        makeCommentRow({
          id: COMMENT_ID_A,
          issueId: ISSUE_ID_A,
          authorAgentId: null,
          authorUserId: "local-board",
          createdByRunId: RUN_ID_A,
          derivedAuthorAgentId: null,
        }),
        makeCommentRow({
          id: COMMENT_ID_B,
          issueId: ISSUE_ID_B,
          authorAgentId: null,
          authorUserId: "local-board",
          createdByRunId: null,
          derivedAuthorAgentId: null,
        }),
      ];

      const enriched = await enrichCommentsWithDerivedAgentAttribution(db, comments);

      expect(enriched[0]).toMatchObject({
        id: COMMENT_ID_A,
        derivedAuthorAgentId: AGENT_ID,
        derivedCreatedByRunId: RUN_ID_A,
        derivedAuthorSource: "run_id",
      });
      expect(enriched[1]).toMatchObject({
        id: COMMENT_ID_B,
        derivedAuthorAgentId: AGENT_ID,
        derivedCreatedByRunId: RUN_ID_B,
        derivedAuthorSource: "run_log_comment_post",
      });

      expect(recordedQueries).toHaveLength(2);
      expect(recordedQueries[0]?.table).toBe("heartbeat_runs");
      expect(recordedQueries[0]?.hasInnerJoin).toBe(false);
      expect(recordedQueries[1]?.table).toBe("heartbeat_runs");
      expect(recordedQueries[1]?.hasInnerJoin).toBe(true);
      expect(recordedQueries[1]?.joinSql).toContain("context_snapshot");
      expect(recordedQueries[1]?.joinSql).toContain("activity_log");
      expect(mocks.runLogStoreRead).toHaveBeenCalledTimes(1);
      expect(executeCalls).toHaveLength(1);
    });

    it("subtracts the 60s end-slack allowance from the fallback min timestamp in same-issue mixed batches", async () => {
      const { db, recordedQueries } = makeAttributionMockDb([
        // Phase 1: earlier comment on ISSUE_ID_A resolves via Tier-1 run A
        [
          {
            runId: RUN_ID_A,
            agentId: AGENT_ID,
            createdAt: new Date("2026-10-06T12:00:00Z"),
            startedAt: new Date("2026-10-06T12:00:00Z"),
            finishedAt: new Date("2026-10-06T12:01:00Z"),
            logStore: "local_file",
            logRef: "run-a.log",
            logBytes: 512,
          },
        ],
        // Phase 2: run B finished at 12:05:00, within 60s slack of legacy comment at 12:05:10
        [
          {
            targetIssueId: ISSUE_ID_A,
            runId: RUN_ID_B,
            agentId: AGENT_ID,
            createdAt: new Date("2026-10-06T12:04:00Z"),
            startedAt: new Date("2026-10-06T12:04:00Z"),
            finishedAt: new Date("2026-10-06T12:05:00Z"),
            logStore: "local_file",
            logRef: "run-b.log",
            logBytes: 512,
          },
        ],
      ]);

      mocks.runLogStoreRead.mockResolvedValueOnce({
        content: `posted comment id: ${COMMENT_ID_B}\n`,
        nextOffset: undefined,
      });

      const comments = [
        makeCommentRow({
          id: COMMENT_ID_A,
          issueId: ISSUE_ID_A,
          authorAgentId: null,
          authorUserId: "local-board",
          createdByRunId: RUN_ID_A,
          derivedAuthorAgentId: null,
          createdAt: new Date("2026-10-06T12:00:30Z"),
        }),
        makeCommentRow({
          id: COMMENT_ID_B,
          issueId: ISSUE_ID_A,
          authorAgentId: null,
          authorUserId: "local-board",
          createdByRunId: null,
          derivedAuthorAgentId: null,
          createdAt: new Date("2026-10-06T12:05:10Z"),
        }),
      ];

      const enriched = await enrichCommentsWithDerivedAgentAttribution(db, comments);

      expect(enriched[0]).toMatchObject({
        id: COMMENT_ID_A,
        derivedAuthorAgentId: AGENT_ID,
        derivedCreatedByRunId: RUN_ID_A,
        derivedAuthorSource: "run_id",
      });
      expect(enriched[1]).toMatchObject({
        id: COMMENT_ID_B,
        derivedAuthorAgentId: AGENT_ID,
        derivedCreatedByRunId: RUN_ID_B,
        derivedAuthorSource: "run_log_comment_post",
      });

      // Verify the fallback window's min_iso param includes the 60s end-slack allowance
      // (12:05:10 - 60s = 12:04:10 <= run B's finishedAt 12:05:00).
      expect(recordedQueries).toHaveLength(2);
      const fallbackParams = recordedQueries[1]?.joinParams ?? [];
      expect(fallbackParams).toContainEqual(["2026-10-06T12:04:10.000Z"]);
      expect(fallbackParams).toContainEqual(["2026-10-06T12:06:10.000Z"]);
    });
  });
});
