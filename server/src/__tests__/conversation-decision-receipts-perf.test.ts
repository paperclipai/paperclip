import { sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import type { AuthorizationActor } from "../services/authorization.js";

const issueReadSqlConditionMock = vi.fn();

vi.mock("../services/authorization.js", async () => {
  const actual = await vi.importActual<typeof import("../services/authorization.js")>(
    "../services/authorization.js",
  );
  return {
    ...actual,
    issueReadSqlCondition: (...args: unknown[]) => issueReadSqlConditionMock(...args),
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
    conversationSessionGeneration: 0,
    conversationBoundaryCommentId: null,
    createdAt: new Date("2026-10-06T12:00:00Z"),
  };
}

function makeMockDb(results: unknown[][]) {
  let callIndex = 0;
  const nextResult = () => results[callIndex++] ?? [];
  const makeChain = () => {
    const chain: Record<string, unknown> = {};
    const pass = () => chain;
    chain.from = pass;
    chain.innerJoin = pass;
    chain.where = pass;
    chain.orderBy = pass;
    chain.limit = pass;
    chain.then = (resolve: (value: unknown) => unknown, reject?: (err: unknown) => unknown) =>
      Promise.resolve(nextResult()).then(resolve, reject);
    return chain;
  };
  return {
    select: vi.fn(() => makeChain()),
  } as unknown as Db;
}

describe("conversationDecisionReceiptsService ACL deduplication", () => {
  beforeEach(() => {
    issueReadSqlConditionMock.mockReset();
    issueReadSqlConditionMock.mockResolvedValue(sql`true`);
  });

  it("evaluates issueReadSqlCondition once across source() and taskScopes() for list() on empty scope", async () => {
    const db = makeMockDb([
      [makeConversationRow()], // source()
      [], // handoffTasks
      [], // directTasks
    ]);
    const service = conversationDecisionReceiptsService(db);

    const page = await service.list(COMPANY_ID, CONVERSATION_ID, {
      actor,
      userId: USER_ID,
    });

    expect(page).toEqual({ items: [], nextCursor: null });
    expect(issueReadSqlConditionMock).toHaveBeenCalledTimes(1);
    expect(issueReadSqlConditionMock).toHaveBeenCalledWith(db, actor);
  });

  it("evaluates issueReadSqlCondition once across source() and taskScopes() for listPendingQuestions() on empty scope", async () => {
    const db = makeMockDb([
      [makeConversationRow()], // source()
      [], // handoffTasks
      [], // directTasks
    ]);
    const service = conversationDecisionReceiptsService(db);

    const items = await service.listPendingQuestions(COMPANY_ID, CONVERSATION_ID, {
      actor,
      userId: USER_ID,
    });

    expect(items).toEqual([]);
    expect(issueReadSqlConditionMock).toHaveBeenCalledTimes(1);
    expect(issueReadSqlConditionMock).toHaveBeenCalledWith(db, actor);
  });

  it("evaluates issueReadSqlCondition once across source() and handoffs query for listCreatedTasks() including non-empty rows", async () => {
    const taskId = "44444444-4444-4444-8444-444444444444";
    const createdAt = new Date("2026-10-06T12:05:00Z");
    const db = makeMockDb([
      [makeConversationRow()], // source()
      [
        {
          issueId: taskId,
          identifier: "CHAT-101",
          title: "Follow-up task",
          status: "in_progress",
          createdAt,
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
    expect(page.nextCursor).toBeNull();
    expect(issueReadSqlConditionMock).toHaveBeenCalledTimes(1);
    expect(issueReadSqlConditionMock).toHaveBeenCalledWith(db, actor);
  });

  it("preserves fail-closed notFound when source() returns no readable conversation", async () => {
    const db = makeMockDb([
      [], // source() blocked by ACL / company boundary
    ]);
    const service = conversationDecisionReceiptsService(db);

    await expect(
      service.list(COMPANY_ID, CONVERSATION_ID, { actor, userId: USER_ID }),
    ).rejects.toThrow("Conversation not found");
    expect(issueReadSqlConditionMock).toHaveBeenCalledTimes(1);
  });
});
