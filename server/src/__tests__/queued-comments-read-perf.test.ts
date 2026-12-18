import { describe, expect, it, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  costEvents,
  heartbeatRuns,
  issueComments,
  type Db,
} from "@paperclipai/db";
import { readBoardQueuedComments } from "../modules/wake-queue/adapters/queued-comment-board-postgres.js";
import { heldConversationComments } from "../services/agent-conversations.js";

function tableName(table: unknown): string {
  if (table === agents) return "agents";
  if (table === agentWakeupRequests) return "agent_wakeup_requests";
  if (table === issueComments) return "issue_comments";
  if (table === heartbeatRuns) return "heartbeat_runs";
  if (table === costEvents) return "cost_events";
  return "unknown";
}

type TableHandler = (table: string) => unknown[];

function createTrackingDb(handler: TableHandler) {
  const queriedTables: string[] = [];

  const makeChain = (table: string) => {
    const resolve = () => Promise.resolve(handler(table));
    const chain: Record<string, unknown> = {
      leftJoin: () => chain,
      where: () => chain,
      orderBy: () => chain,
      limit: () => chain,
      then: (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
        resolve().then(onFulfilled, onRejected),
      catch: (onRejected: (e: unknown) => unknown) => resolve().catch(onRejected),
      finally: (onFinally: () => void) => resolve().finally(onFinally),
    };
    return chain;
  };

  const db = {
    select: () => ({
      from: (table: unknown) => {
        const name = tableName(table);
        queriedTables.push(name);
        return makeChain(name);
      },
    }),
  } as unknown as Db;

  return { db, queriedTables };
}

const actor = {
  actorType: "user" as const,
  actorId: "user-1",
  agentId: null,
  runId: null,
  agentApiKeyId: null,
};

function makeComment(id: string) {
  const now = new Date("2026-04-01T12:00:00.000Z");
  return {
    id,
    companyId: "company-1",
    issueId: "issue-1",
    authorAgentId: null,
    authorUserId: "user-1",
    authorType: "user" as const,
    body: "Follow-up message",
    origin: "comment",
    clientRequestId: `req-${id}`,
    deletedAt: null,
    createdAt: now,
    updatedAt: now,
  };
}

function makeWake(commentIds: string[], status: "deferred_issue_execution" | "queued" = "deferred_issue_execution") {
  return {
    id: "wake-1",
    companyId: "company-1",
    agentId: "agent-1",
    status,
    runId: status === "queued" ? "run-queued" : null,
    reason: "issue_commented",
    requestedByActorType: "user",
    requestedByActorId: "user-1",
    payload: {
      issueId: "issue-1",
      _paperclipWakeContext: { wakeCommentIds: commentIds },
    },
  };
}

describe("readBoardQueuedComments fast-path", () => {
  it("skips the agents lookup when queueState is null (empty queue)", async () => {
    const { db, queriedTables } = createTrackingDb((table) => {
      if (table === "agent_wakeup_requests") return [];
      if (table === "agents") return [{ adapterType: "paperclip_runner" }];
      return [];
    });

    const queue = await readBoardQueuedComments({
      executor: db,
      issue: {
        id: "issue-1",
        companyId: "company-1",
        assigneeAgentId: "agent-1",
        conversationAgentId: "agent-1",
      },
      activeRun: null,
      actor,
    });

    expect(queriedTables).toEqual(["agent_wakeup_requests"]);
    expect(queriedTables).not.toContain("agents");
    expect(queue).toMatchObject({
      issueId: "issue-1",
      queueId: null,
      state: null,
      targetRunId: null,
      steeringDisposition: "unsupported",
      entries: [],
    });
  });

  it("skips the agents lookup when all queued comments are empty/claimed", async () => {
    const { db, queriedTables } = createTrackingDb((table) => {
      if (table === "issue_comments") return [];
      if (table === "agents") return [{ adapterType: "paperclip_runner" }];
      return [];
    });

    const queue = await readBoardQueuedComments({
      executor: db,
      issue: {
        id: "issue-1",
        companyId: "company-1",
        assigneeAgentId: "agent-1",
        conversationAgentId: null,
      },
      activeRun: null,
      actor,
      queueState: {
        wake: makeWake(["comment-1"]),
        state: "deferred",
        queueRun: null,
      },
    });

    expect(queriedTables).not.toContain("agents");
    expect(queue.entries).toEqual([]);
  });

  it("skips the agents lookup for conversation issues and keeps steeringDisposition unsupported", async () => {
    const comment = makeComment("comment-1");
    const { db, queriedTables } = createTrackingDb((table) => {
      if (table === "issue_comments") return [comment];
      if (table === "agents") return [{ adapterType: "paperclip_runner" }];
      return [];
    });

    const queue = await readBoardQueuedComments({
      executor: db,
      issue: {
        id: "issue-1",
        companyId: "company-1",
        assigneeAgentId: "agent-1",
        conversationAgentId: "agent-1",
      },
      activeRun: null,
      actor,
      queueState: {
        wake: makeWake([comment.id]),
        state: "deferred",
        queueRun: null,
      },
    });

    expect(queriedTables).not.toContain("agents");
    expect(queue.steeringDisposition).toBe("unsupported");
    expect(queue.entries).toHaveLength(1);
    expect(queue.entries[0]?.comment.id).toBe(comment.id);
  });

  it("skips the agents lookup when the active or queued run already has a persisted runtimeMode", async () => {
    const comment = makeComment("comment-1");
    const { db, queriedTables } = createTrackingDb((table) => {
      if (table === "issue_comments") return [comment];
      if (table === "agents") return [{ adapterType: "codex_local" }];
      return [];
    });

    const queue = await readBoardQueuedComments({
      executor: db,
      issue: {
        id: "issue-1",
        companyId: "company-1",
        assigneeAgentId: "agent-1",
        conversationAgentId: null,
      },
      activeRun: {
        id: "run-1",
        status: "running",
        runtimeMode: "native",
        runtimeModeResolvedAt: new Date("2026-04-01T12:00:00.000Z"),
        runnerProfileJson: null,
        contextSnapshot: null,
      },
      actor,
      queueState: {
        wake: makeWake([comment.id]),
        state: "deferred",
        queueRun: null,
      },
      steeringDisposition: "available",
    });

    expect(queriedTables).not.toContain("agents");
    expect(queue).toMatchObject({
      protocol: "paperclip_runner_v1",
      steeringDisposition: "available",
    });
    expect(queue.entries).toHaveLength(1);
  });

  it("queries agents when a non-conversation queue has live comments and no persisted runtimeMode", async () => {
    const comment = makeComment("comment-1");
    const { db, queriedTables } = createTrackingDb((table) => {
      if (table === "issue_comments") return [comment];
      if (table === "agents") return [{ adapterType: "paperclip_runner" }];
      return [];
    });

    const queue = await readBoardQueuedComments({
      executor: db,
      issue: {
        id: "issue-1",
        companyId: "company-1",
        assigneeAgentId: "agent-1",
        conversationAgentId: null,
      },
      activeRun: null,
      actor,
      queueState: {
        wake: makeWake([comment.id]),
        state: "deferred",
        queueRun: null,
      },
    });

    expect(queriedTables).toContain("agents");
    expect(queue).toMatchObject({
      protocol: "paperclip_runner_v1",
      steeringDisposition: "temporarily_unavailable",
    });
  });

  it("skips resolveActiveRun when queueState is null or queued, and invokes it when deferred", async () => {
    const comment = makeComment("comment-1");
    const resolveEmpty = vi.fn(async () => null);
    const { db: emptyDb } = createTrackingDb(() => []);
    await readBoardQueuedComments({
      executor: emptyDb,
      issue: { id: "issue-1", companyId: "company-1", assigneeAgentId: "agent-1", conversationAgentId: null },
      resolveActiveRun: resolveEmpty,
      actor,
    });
    expect(resolveEmpty).not.toHaveBeenCalled();

    const resolveQueued = vi.fn(async () => null);
    const { db: queuedDb } = createTrackingDb((table) => (table === "issue_comments" ? [comment] : []));
    const queued = await readBoardQueuedComments({
      executor: queuedDb,
      issue: { id: "issue-1", companyId: "company-1", assigneeAgentId: "agent-1", conversationAgentId: null },
      resolveActiveRun: resolveQueued,
      actor,
      queueState: { wake: makeWake([comment.id], "queued"), state: "queued", queueRun: { runtimeMode: "native" } },
    });
    expect(resolveQueued).not.toHaveBeenCalled();
    expect(queued).toMatchObject({ state: "queued", targetRunId: null, protocol: "paperclip_runner_v1" });

    const resolveDeferred = vi.fn(async () => ({
      id: "run-live-1",
      status: "running",
      runtimeMode: "native",
      runtimeModeResolvedAt: new Date("2026-04-01T12:00:00.000Z"),
      runnerProfileJson: null,
      contextSnapshot: null,
    }));
    const { db: deferredDb } = createTrackingDb((table) => (table === "issue_comments" ? [comment] : []));
    const deferred = await readBoardQueuedComments({
      executor: deferredDb,
      issue: { id: "issue-1", companyId: "company-1", assigneeAgentId: "agent-1", conversationAgentId: null },
      resolveActiveRun: resolveDeferred,
      actor,
      queueState: { wake: makeWake([comment.id], "deferred_issue_execution"), state: "deferred", queueRun: null },
      steeringDisposition: "available",
    });
    expect(resolveDeferred).toHaveBeenCalledTimes(1);
    expect(deferred).toMatchObject({ state: "deferred", targetRunId: "run-live-1", steeringDisposition: "available" });
  });
});

describe("heldConversationComments fast-path", () => {
  it("returns null without querying DB when conversationAgentId is absent", async () => {
    const { db, queriedTables } = createTrackingDb(() => []);

    const held = await heldConversationComments(db, {
      id: "issue-1",
      companyId: "company-1",
      conversationAgentId: null,
    });

    expect(held).toBeNull();
    expect(queriedTables).toEqual([]);
  });

  it("skips undelivered-comment and daily-cap queries for uncapped agents", async () => {
    const comment = makeComment("comment-pending-1");
    const { db, queriedTables } = createTrackingDb((table) => {
      if (table === "issue_comments") return [comment];
      if (table === "agents") {
        return [{
          id: "agent-1",
          companyId: "company-1",
          name: "Assistant",
          runtimeConfig: {},
        }];
      }
      return [];
    });

    const held = await heldConversationComments(db, {
      id: "issue-1",
      companyId: "company-1",
      conversationAgentId: "agent-1",
    });

    expect(held).toBeNull();
    expect(queriedTables).toEqual(["agents"]);
    expect(queriedTables).not.toContain("issue_comments");
    expect(queriedTables).not.toContain("heartbeat_runs");
    expect(queriedTables).not.toContain("cost_events");
  });

  it("checks undeliveredConversationComments before daily-cap scans for capped agents and skips cap scans when empty", async () => {
    const { db, queriedTables } = createTrackingDb((table) => {
      if (table === "issue_comments") return [];
      if (table === "agents") {
        return [{
          id: "agent-1",
          companyId: "company-1",
          name: "Assistant",
          runtimeConfig: { heartbeat: { maxDailyRuns: 1 } },
        }];
      }
      if (table === "heartbeat_runs") return [{ total: 5 }];
      return [];
    });

    const held = await heldConversationComments(db, {
      id: "issue-1",
      companyId: "company-1",
      conversationAgentId: "agent-1",
    });

    expect(held).toBeNull();
    expect(queriedTables).toEqual(["agents", "issue_comments"]);
    expect(queriedTables).not.toContain("heartbeat_runs");
    expect(queriedTables).not.toContain("cost_events");
  });

  it("returns the hold and undelivered comments when a capped agent has undelivered messages and hits its cap", async () => {
    const comment = makeComment("comment-held-1");
    const { db, queriedTables } = createTrackingDb((table) => {
      if (table === "issue_comments") return [comment];
      if (table === "agents") {
        return [{
          id: "agent-1",
          companyId: "company-1",
          name: "Assistant",
          runtimeConfig: { heartbeat: { maxDailyRuns: 1 } },
        }];
      }
      if (table === "heartbeat_runs") return [{ total: 1 }];
      return [];
    });

    const held = await heldConversationComments(db, {
      id: "issue-1",
      companyId: "company-1",
      conversationAgentId: "agent-1",
    });

    expect(queriedTables).toEqual(["agents", "issue_comments", "heartbeat_runs"]);
    expect(held).not.toBeNull();
    expect(held?.hold).toMatchObject({
      reason: "heartbeat.daily_run_limit",
    });
    expect(held?.hold.message).toContain("Assistant reached its daily run limit.");
    expect(held?.comments).toEqual([comment]);
  });

  it("returns null when a capped agent has undelivered comments but has not reached its daily cap", async () => {
    const comment = makeComment("comment-pending-1");
    const { db, queriedTables } = createTrackingDb((table) => {
      if (table === "issue_comments") return [comment];
      if (table === "agents") {
        return [{
          id: "agent-1",
          companyId: "company-1",
          name: "Assistant",
          runtimeConfig: { heartbeat: { maxDailyRuns: 5 } },
        }];
      }
      if (table === "heartbeat_runs") return [{ total: 1 }];
      return [];
    });

    const held = await heldConversationComments(db, {
      id: "issue-1",
      companyId: "company-1",
      conversationAgentId: "agent-1",
    });

    expect(held).toBeNull();
    expect(queriedTables).toEqual(["agents", "issue_comments", "heartbeat_runs"]);
  });
});
