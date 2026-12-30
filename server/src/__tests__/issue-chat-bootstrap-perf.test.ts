import { getTableName } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";

const mockState = vi.hoisted(() => ({
  getGeneral: vi.fn(),
  runLogStoreRead: vi.fn(),
}));

vi.mock("../services/instance-settings.js", () => ({
  instanceSettingsService: () => ({
    getGeneral: mockState.getGeneral,
  }),
}));

vi.mock("../services/run-log-store.js", () => ({
  getRunLogStore: () => ({
    read: mockState.runLogStoreRead,
  }),
  isRunLogStoreType: (value: unknown) => value === "local_file",
}));

import { readRecentCommentWindowsWithSidecarsForIssues } from "../services/issue-chat-bootstrap.js";
import { enrichCommentsWithDerivedAgentAttribution } from "../services/issue-comment-enrichment.js";

const COMPANY_A = "11111111-1111-4111-8111-111111111111";
const COMPANY_B = "22222222-2222-4222-8222-222222222222";
const ISSUE_A = "33333333-3333-4333-8333-333333333333";
const ISSUE_B = "44444444-4444-4444-8444-444444444444";
const COMMENT_A = "55555555-5555-4555-8555-555555555555";
const COMMENT_B = "66666666-6666-4666-8666-666666666666";
const AGENT_A = "77777777-7777-4777-8777-777777777777";
const AGENT_B = "88888888-8888-4888-8888-888888888888";
const RUN_A = "99999999-9999-4999-8999-999999999999";
const RUN_B = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const HUMAN_USER_ID = "user-human-1";

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeAttributionRun(runId: string, agentId: string, logRef: string) {
  return {
    runId,
    agentId,
    createdAt: new Date("2026-10-06T12:14:00.000Z"),
    startedAt: new Date("2026-10-06T12:14:00.000Z"),
    finishedAt: new Date("2026-10-06T12:15:30.000Z"),
    logStore: "local_file",
    logRef,
    logBytes: 128,
  };
}

function makeRawComment(overrides: Partial<Record<string, unknown>> = {}) {
  const createdAt = new Date("2026-10-06T12:15:00.000Z");
  return {
    id: COMMENT_A,
    companyId: COMPANY_A,
    issueId: ISSUE_A,
    authorAgentId: null,
    authorUserId: HUMAN_USER_ID,
    authorType: "user",
    body: "Hello from human",
    createdAt,
    updatedAt: createdAt,
    createdByRunId: null,
    derivedAuthorAgentId: null,
    derivedCreatedByRunId: null,
    derivedAuthorSource: null,
    fastResponseRequestId: null,
    metadata: null,
    presentation: null,
    deletedAt: null,
    deletedByType: null,
    deletedByAgentId: null,
    deletedByUserId: null,
    deletedByRunId: null,
    ...overrides,
  };
}

function makeTableRoutingMockDb(
  handlers: Record<string, (callIndex: number) => Promise<unknown[]>>,
) {
  const queriedTables: string[] = [];
  const leftJoinedTables: string[] = [];
  const callCounts = new Map<string, number>();

  const makeChain = () => {
    let tableName = "<unknown>";
    const chain: Record<string, unknown> = {};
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
    chain.leftJoin = (table: Parameters<typeof getTableName>[0]) => {
      try {
        leftJoinedTables.push(getTableName(table));
      } catch {
        leftJoinedTables.push(String(table));
      }
      return chain;
    };
    chain.where = pass;
    chain.orderBy = pass;
    chain.limit = pass;
    chain.then = (resolve: (value: unknown) => unknown, reject?: (err: unknown) => unknown) => {
      queriedTables.push(tableName);
      const count = callCounts.get(tableName) ?? 0;
      callCounts.set(tableName, count + 1);
      const handler = handlers[tableName];
      const result = handler ? handler(count) : Promise.resolve([]);
      return result.then(resolve, reject);
    };
    return chain;
  };

  return {
    db: {
      select: vi.fn(() => makeChain()),
      execute: vi.fn(async () => ({ rows: [] })),
    } as unknown as Db,
    queriedTables,
    leftJoinedTables,
  };
}

describe("chat-bootstrap comment enrichment and attribution waves", () => {
  beforeEach(() => {
    mockState.getGeneral.mockReset();
    mockState.getGeneral.mockResolvedValue({
      censorUsernameInLogs: false,
      feedbackDataSharingPreference: "prompt",
      backupRetention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 3 },
    });
    mockState.runLogStoreRead.mockReset();
  });

  it("piggybacks auth_users on the comment window query and skips the extra user lookup during enrichment", async () => {
    const rawComment = makeRawComment();
    const { db, queriedTables, leftJoinedTables } = makeTableRoutingMockDb({
      issue_comments: async () => [
        {
          targetIssueId: ISSUE_A,
          sliceKind: "conv_recent",
          ord: 1,
          comment: rawComment,
          authorUserExists: true,
        },
      ],
    });

    const result = await readRecentCommentWindowsWithSidecarsForIssues(
      db,
      COMPANY_A,
      [
        { id: ISSUE_A, companyId: COMPANY_A, conversationAgentId: AGENT_A },
        { id: ISSUE_A, companyId: COMPANY_A, conversationAgentId: AGENT_A },
        { id: ISSUE_B, companyId: COMPANY_B, conversationAgentId: AGENT_B },
      ],
      {
        loadSwarmMarkers: async (inputs) => {
          expect(inputs.swarmCandidateIssueIds).toEqual([ISSUE_A]);
          expect(inputs.swarmCandidateActorIds).toEqual([HUMAN_USER_ID]);
          return new Map([[ISSUE_A, new Set([COMMENT_A])]]);
        },
        prepareRedactor: async (inputs) => {
          expect(inputs.redactionIssueIds).toEqual([ISSUE_A]);
          return (_issueId: string, payload: unknown) => payload;
        },
        loadInputFacts: async (inputs) => {
          expect([...inputs.commentIdsByIssue.keys()]).toEqual([ISSUE_A]);
          return new Map([[ISSUE_A, []]]);
        },
      },
    );

    expect(leftJoinedTables).toContain("user");
    expect(queriedTables).toEqual(["issue_comments", "issue_comment_reactions"]);
    expect(result.commentWindowsByIssue.get(ISSUE_A)?.comments).toHaveLength(1);
    expect(result.commentWindowsByIssue.get(ISSUE_A)?.comments[0]?.body).toBe("Hello from human");
  });

  it("resolves local-board attribution even when auth_users reports authorUserExists true", async () => {
    const sentinelComment = makeRawComment({
      id: COMMENT_A,
      authorUserId: "local-board",
      createdByRunId: RUN_A,
    });
    const { db, queriedTables } = makeTableRoutingMockDb({
      issue_comments: async () => [
        {
          targetIssueId: ISSUE_A,
          sliceKind: "conv_recent",
          ord: 1,
          comment: sentinelComment,
          authorUserExists: true,
        },
      ],
      heartbeat_runs: async () => [makeAttributionRun(RUN_A, AGENT_A, "run-a.log")],
    });

    const result = await readRecentCommentWindowsWithSidecarsForIssues(
      db,
      COMPANY_A,
      [{ id: ISSUE_A, companyId: COMPANY_A, conversationAgentId: AGENT_A }],
      {
        loadSwarmMarkers: async () => new Map(),
        prepareRedactor: async () => (_issueId: string, payload: unknown) => payload,
        loadInputFacts: async () => new Map(),
      },
    );

    expect([...queriedTables].sort()).toEqual(["heartbeat_runs", "issue_comment_reactions", "issue_comments"]);
    expect(result.commentWindowsByIssue.get(ISSUE_A)?.comments[0]).toMatchObject({
      id: COMMENT_A,
      derivedAuthorAgentId: AGENT_A,
      derivedCreatedByRunId: RUN_A,
      derivedAuthorSource: "run_id",
    });
  });

  it("resolves non-sentinel attribution when authorUserExists is false", async () => {
    const missingUserComment = makeRawComment({
      id: COMMENT_B,
      authorUserId: "deleted-user-1",
      createdByRunId: RUN_B,
    });
    const { db, queriedTables } = makeTableRoutingMockDb({
      issue_comments: async () => [
        {
          targetIssueId: ISSUE_A,
          sliceKind: "conv_recent",
          ord: 1,
          comment: missingUserComment,
          authorUserExists: false,
        },
      ],
      heartbeat_runs: async () => [makeAttributionRun(RUN_B, AGENT_B, "run-b.log")],
    });

    const result = await readRecentCommentWindowsWithSidecarsForIssues(
      db,
      COMPANY_A,
      [{ id: ISSUE_A, companyId: COMPANY_A, conversationAgentId: AGENT_A }],
      {
        loadSwarmMarkers: async () => new Map(),
        prepareRedactor: async () => (_issueId: string, payload: unknown) => payload,
        loadInputFacts: async () => new Map(),
      },
    );

    expect([...queriedTables].sort()).toEqual(["heartbeat_runs", "issue_comment_reactions", "issue_comments"]);
    expect(result.commentWindowsByIssue.get(ISSUE_A)?.comments[0]).toMatchObject({
      id: COMMENT_B,
      derivedAuthorAgentId: AGENT_B,
      derivedCreatedByRunId: RUN_B,
      derivedAuthorSource: "run_id",
    });
  });

  it("overlaps auth_users lookup with sentinel Tier-1 heartbeat_runs lookup in one concurrent DB wave", async () => {
    const usersDeferred = makeDeferred<unknown[]>();
    const runsDeferred = makeDeferred<unknown[]>();
    const started: string[] = [];

    const { db, queriedTables } = makeTableRoutingMockDb({
      user: () => {
        started.push("user");
        return usersDeferred.promise;
      },
      heartbeat_runs: () => {
        started.push("heartbeat_runs");
        return runsDeferred.promise;
      },
    });

    const comments = [
      makeRawComment({
        id: COMMENT_A,
        authorUserId: HUMAN_USER_ID,
        createdByRunId: null,
      }),
      makeRawComment({
        id: COMMENT_B,
        authorUserId: "local-board",
        createdByRunId: RUN_A,
      }),
    ];

    const promise = enrichCommentsWithDerivedAgentAttribution(db, comments);
    await new Promise((resolve) => setImmediate(resolve));

    expect(started).toEqual(["user", "heartbeat_runs"]);

    usersDeferred.resolve([{ id: HUMAN_USER_ID }]);
    runsDeferred.resolve([makeAttributionRun(RUN_A, AGENT_A, "run-a.log")]);

    const enriched = await promise;
    expect(queriedTables).toEqual(["user", "heartbeat_runs"]);
    expect(enriched[0]?.derivedAuthorAgentId).toBeNull();
    expect(enriched[1]).toMatchObject({
      id: COMMENT_B,
      derivedAuthorAgentId: AGENT_A,
      derivedCreatedByRunId: RUN_A,
      derivedAuthorSource: "run_id",
    });
  });

  it("overlaps multi-company Tier-1 attribution queries concurrently instead of serially", async () => {
    const runADeferred = makeDeferred<unknown[]>();
    const runBDeferred = makeDeferred<unknown[]>();
    const started: number[] = [];

    const { db } = makeTableRoutingMockDb({
      heartbeat_runs: (callIndex) => {
        started.push(callIndex);
        return callIndex === 0 ? runADeferred.promise : runBDeferred.promise;
      },
    });

    const comments = [
      makeRawComment({
        id: COMMENT_A,
        companyId: COMPANY_A,
        issueId: ISSUE_A,
        authorUserId: "local-board",
        createdByRunId: RUN_A,
      }),
      makeRawComment({
        id: COMMENT_B,
        companyId: COMPANY_B,
        issueId: ISSUE_B,
        authorUserId: "local-board",
        createdByRunId: RUN_B,
      }),
    ];

    const promise = enrichCommentsWithDerivedAgentAttribution(db, comments, new Set());
    await new Promise((resolve) => setImmediate(resolve));

    expect(started).toEqual([0, 1]);

    runADeferred.resolve([makeAttributionRun(RUN_A, AGENT_A, "run-a.log")]);
    runBDeferred.resolve([makeAttributionRun(RUN_B, AGENT_B, "run-b.log")]);

    const enriched = await promise;
    expect(enriched[0]).toMatchObject({
      id: COMMENT_A,
      derivedAuthorAgentId: AGENT_A,
      derivedCreatedByRunId: RUN_A,
      derivedAuthorSource: "run_id",
    });
    expect(enriched[1]).toMatchObject({
      id: COMMENT_B,
      derivedAuthorAgentId: AGENT_B,
      derivedCreatedByRunId: RUN_B,
      derivedAuthorSource: "run_id",
    });
  });
});
