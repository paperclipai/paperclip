import { getTableName, sql, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import type { AuthorizationActor } from "../services/authorization.js";

const issueReadSqlConditionMock = vi.fn();
const approvalReadSqlConditionMock = vi.fn();
const enrichIssueCommentsWithDbMock = vi.fn();

vi.mock("../services/comment-reactions.js", async (original) => ({
  ...await original<typeof import("../services/comment-reactions.js")>(),
  loadCommentReactions: async () => new Map(),
}));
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

vi.mock("../services/issue-comment-enrichment.js", async () => {
  const actual = await vi.importActual<typeof import("../services/issue-comment-enrichment.js")>(
    "../services/issue-comment-enrichment.js",
  );
  return {
    ...actual,
    enrichIssueCommentsWithDb: (...args: unknown[]) => enrichIssueCommentsWithDbMock(...args),
  };
});

import { decisionHistoryService } from "../services/decision-history.js";
import { readRecentCommentWindowsWithSidecarsForIssues } from "../services/issue-chat-bootstrap.js";

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const HANDOFF_ISSUE_ID = "55555555-5555-4555-8555-555555555555";
const DIRECT_ISSUE_ID = "66666666-6666-4666-8666-666666666666";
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

function makeDecisionHistoryMockDb(handlers: Record<string, () => Promise<unknown[]>>) {
  const executedTables: string[] = [];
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
    chain.as = pass;
    chain.where = (condition?: SQL) => {
      whereByTable.set(tableName, condition);
      return chain;
    };
    chain.orderBy = pass;
    chain.limit = pass;
    chain.then = (resolve: (value: unknown) => unknown, reject?: (err: unknown) => unknown) => {
      executedTables.push(tableName);
      const handler = handlers[tableName];
      const result = handler ? handler() : Promise.resolve([]);
      return result.then(resolve, reject);
    };
    return chain;
  };
  return {
    db: {
      select: vi.fn(() => makeChain()),
    } as unknown as Db,
    executedTables,
    whereByTable,
  };
}

function makeCommentBootstrapMockDb(rows: unknown[]) {
  const makeChain = () => {
    const chain: Record<string, unknown> = {};
    const pass = () => chain;
    chain.from = pass;
    chain.innerJoin = pass;
    chain.leftJoin = pass;
    chain.where = pass;
    chain.orderBy = pass;
    chain.limit = pass;
    chain.then = (resolve: (value: unknown) => unknown, reject?: (err: unknown) => unknown) =>
      Promise.resolve(rows).then(resolve, reject);
    return chain;
  };
  return {
    select: vi.fn(() => makeChain()),
  } as unknown as Db;
}

describe("decisionHistoryService coalesced scopes and precomputed ACL overlap", () => {
  beforeEach(() => {
    issueReadSqlConditionMock.mockReset();
    issueReadSqlConditionMock.mockResolvedValue(sql`true`);
    approvalReadSqlConditionMock.mockReset();
    approvalReadSqlConditionMock.mockResolvedValue(sql`true`);
  });

  it("overlaps companies, approval ACL, interactions, and decisions in one wave and compiles coalesced issueScopes", async () => {
    const companyDeferred = makeDeferred<unknown[]>();
    const approvalAclDeferred = makeDeferred<SQL>();
    const interactionsDeferred = makeDeferred<unknown[]>();
    const decisionsDeferred = makeDeferred<unknown[]>();
    approvalReadSqlConditionMock.mockImplementationOnce(() => approvalAclDeferred.promise);

    const { db, executedTables, whereByTable } = makeDecisionHistoryMockDb({
      companies: () => companyDeferred.promise,
      issue_thread_interactions: () => interactionsDeferred.promise,
      decisions: () => decisionsDeferred.promise,
      approvals: () => Promise.resolve([]),
    });

    const precomputed = sql<boolean>`"issues"."company_id" = ${COMPANY_ID}`;
    const directSince = "2026-10-06T12:00:00.000Z";
    const listPromise = decisionHistoryService(db).list(COMPANY_ID, {
      actor,
      userId: USER_ID,
      sort: "newest",
      precomputedReadCondition: precomputed,
      issueScopes: [
        { issueIds: [HANDOFF_ISSUE_ID] },
        { issueIds: [DIRECT_ISSUE_ID], since: directSince },
      ],
    });

    await new Promise((resolve) => setImmediate(resolve));
    expect(issueReadSqlConditionMock).not.toHaveBeenCalled();
    expect(approvalReadSqlConditionMock).toHaveBeenCalledTimes(1);
    expect(executedTables).toHaveLength(3);
    expect(new Set(executedTables)).toEqual(new Set(["companies", "issue_thread_interactions", "decisions"]));

    companyDeferred.resolve([{ prefix: "TST", budgetOwnerUserId: null }]);
    approvalAclDeferred.resolve(sql`true`);
    interactionsDeferred.resolve([]);
    decisionsDeferred.resolve([]);

    const page = await listPromise;
    expect(page).toEqual({ items: [], nextCursor: null });
    expect(executedTables).toHaveLength(4);
    expect(executedTables[3]).toBe("approvals");

    const pgDialect = new PgDialect();
    for (const table of ["issue_thread_interactions", "decisions", "approvals"]) {
      const compiled = pgDialect.sqlToQuery(whereByTable.get(table)!);
      expect(compiled.sql).toMatch(/= any\(\$\d+::uuid\[\]\)/);
      expect(compiled.params).toContainEqual([HANDOFF_ISSUE_ID]);
      expect(compiled.params).toContainEqual([DIRECT_ISSUE_ID]);
      expect(compiled.params).toContain(directSince);
    }
  });

  it("short-circuits without querying approvals when company is missing on the precomputed fast path", async () => {
    const { db, executedTables } = makeDecisionHistoryMockDb({
      companies: () => Promise.resolve([]),
      issue_thread_interactions: () => Promise.resolve([]),
      decisions: () => Promise.resolve([]),
      approvals: () => Promise.resolve([]),
    });

    const page = await decisionHistoryService(db).list(COMPANY_ID, {
      actor,
      userId: USER_ID,
      sort: "newest",
      precomputedReadCondition: sql<boolean>`true`,
      issueScopes: [{ issueIds: [HANDOFF_ISSUE_ID] }],
    });

    expect(page).toEqual({ items: [], nextCursor: null });
    expect(executedTables).toHaveLength(3);
    expect(new Set(executedTables)).toEqual(new Set(["companies", "issue_thread_interactions", "decisions"]));
  });
});

describe("readRecentCommentWindowsWithSidecarsForIssues overlap and settlement", () => {
  beforeEach(() => {
    enrichIssueCommentsWithDbMock.mockReset();
  });

  it.each([4, 20])("keeps the fast reply and its source at the %i-comment boundary", async (size) => {
    const conversation = size === 20;
    const rows = Array.from({ length: size + 2 }, (_, index) => ({
      targetIssueId: HANDOFF_ISSUE_ID,
      sliceKind: conversation ? "conv_recent" : "ord_recent",
      ord: index + 1,
      comment: {
        id: String(index), issueId: HANDOFF_ISSUE_ID, companyId: COMPANY_ID, createdAt: new Date(),
        origin: index === size ? "fast_response" : "comment",
        authorAgentId: index > size ? null : "agent", authorUserId: index > size ? USER_ID : null,
      },
    }));
    enrichIssueCommentsWithDbMock.mockImplementationOnce(async (_db, comments) => comments);
    const empty = async () => null;
    const result = await readRecentCommentWindowsWithSidecarsForIssues(
      makeCommentBootstrapMockDb(rows), COMPANY_ID,
      [{ id: HANDOFF_ISSUE_ID, companyId: COMPANY_ID, conversationAgentId: conversation ? "agent" : null }],
      { loadSwarmMarkers: empty, prepareRedactor: empty, loadInputFacts: empty },
    );
    const window = result.commentWindowsByIssue.get(HANDOFF_ISSUE_ID)!;
    expect(window.comments.map(c => c.id)).toEqual(rows.map(row => row.comment.id));
    expect(window.hasMore).toBe(false);
    if (window.conversation) expect(window.oldestCommentId).toBe(String(size + 1));
  });

  it("overlaps comment enrichment with swarm markers, redactor preparation, and input facts from raw comment rows", async () => {
    const createdAt = new Date("2026-10-06T12:15:00.000Z");
    const commentId = "77777777-7777-4777-8777-777777777777";
    const rawComment = {
      id: commentId,
      companyId: COMPANY_ID,
      issueId: HANDOFF_ISSUE_ID,
      authorAgentId: null,
      authorUserId: USER_ID,
      authorType: "user",
      body: "/swarm check this",
      createdAt,
      updatedAt: createdAt,
      createdByRunId: null,
      derivedAuthorAgentId: null,
      derivedCreatedByRunId: null,
      derivedAuthorSource: null,
      fastResponseRequestId: null,
      metadata: null,
      presentation: null,
    };
    const db = makeCommentBootstrapMockDb([
      {
        targetIssueId: HANDOFF_ISSUE_ID,
        sliceKind: "conv_recent",
        ord: 1,
        comment: rawComment,
        authorUserExists: true,
      },
    ]);

    const enrichDeferred = makeDeferred<unknown[]>();
    const swarmDeferred = makeDeferred<Map<string, Set<string>>>();
    const redactorDeferred = makeDeferred<(issueId: string, payload: unknown) => unknown>();
    const factsDeferred = makeDeferred<Map<string, unknown[]>>();
    enrichIssueCommentsWithDbMock.mockImplementationOnce(() => enrichDeferred.promise);

    const started: string[] = [];
    const loadSwarmMarkers = vi.fn((inputs) => {
      started.push("swarm");
      expect(inputs.swarmCandidateIssueIds).toEqual([HANDOFF_ISSUE_ID]);
      expect(inputs.swarmCandidateActorIds).toEqual([USER_ID]);
      expect(inputs.minSwarmCandidateCreatedAt?.toISOString()).toBe("2026-10-06T12:14:00.000Z");
      return swarmDeferred.promise;
    });
    const prepareRedactor = vi.fn((inputs) => {
      started.push("redactor");
      expect(inputs.redactionIssueIds).toEqual([HANDOFF_ISSUE_ID]);
      return redactorDeferred.promise;
    });
    const loadInputFacts = vi.fn((inputs) => {
      started.push("facts");
      expect(inputs.commentIdsByIssue.get(HANDOFF_ISSUE_ID)).toEqual([commentId]);
      expect(inputs.minCreatedAtByIssue.get(HANDOFF_ISSUE_ID)?.toISOString()).toBe("2026-10-06T12:14:00.000Z");
      return factsDeferred.promise;
    });

    const resultPromise = readRecentCommentWindowsWithSidecarsForIssues(
      db,
      COMPANY_ID,
      [{ id: HANDOFF_ISSUE_ID, companyId: COMPANY_ID, conversationAgentId: "agent-1" }],
      { loadSwarmMarkers, prepareRedactor, loadInputFacts },
    );

    await new Promise((resolve) => setImmediate(resolve));
    expect(enrichIssueCommentsWithDbMock).toHaveBeenCalledTimes(1);
    expect(started).toEqual(["swarm", "redactor", "facts"]);

    enrichDeferred.resolve([{ ...rawComment, body: "enriched" }]);
    swarmDeferred.resolve(new Map([[HANDOFF_ISSUE_ID, new Set([commentId])]]));
    redactorDeferred.resolve((_issueId, payload) => payload);
    factsDeferred.resolve(new Map([[HANDOFF_ISSUE_ID, []]]));

    const result = await resultPromise;
    expect(result.commentWindowsByIssue.get(HANDOFF_ISSUE_ID)?.comments[0]?.body).toBe("enriched");
    expect(result.swarmMarkers.get(HANDOFF_ISSUE_ID)?.has(commentId)).toBe(true);
  });

  it("waits for all started promises to settle before rethrowing when one sidecar rejects", async () => {
    const db = makeCommentBootstrapMockDb([]);
    const enrichDeferred = makeDeferred<unknown[]>();
    const factsDeferred = makeDeferred<Map<string, unknown[]>>();
    let enrichSettled = false;
    let factsSettled = false;
    let caughtError: unknown = null;
    enrichIssueCommentsWithDbMock.mockImplementationOnce(() =>
      enrichDeferred.promise.finally(() => {
        enrichSettled = true;
      }),
    );

    const promise = readRecentCommentWindowsWithSidecarsForIssues(
      db,
      COMPANY_ID,
      [{ id: HANDOFF_ISSUE_ID, companyId: COMPANY_ID, conversationAgentId: "agent-1" }],
      {
        loadSwarmMarkers: () => Promise.reject(new Error("swarm lookup failed")),
        prepareRedactor: () => Promise.resolve((_id: string, payload: unknown) => payload),
        loadInputFacts: () => factsDeferred.promise.finally(() => { factsSettled = true; }),
      },
    ).catch((err) => {
      caughtError = err;
    });

    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(caughtError).toBeNull();
    expect(enrichSettled).toBe(false);
    expect(factsSettled).toBe(false);

    enrichDeferred.resolve([]);
    factsDeferred.resolve(new Map());
    await promise;

    expect(enrichSettled).toBe(true);
    expect(factsSettled).toBe(true);
    expect(caughtError).toBeInstanceOf(Error);
    expect((caughtError as Error).message).toBe("swarm lookup failed");
  });
});
