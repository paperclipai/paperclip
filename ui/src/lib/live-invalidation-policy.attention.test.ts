import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import {
  classifyDecisionProjectionActivity,
  resolveTargetChatIdsForDecisionPanels,
  shouldRefreshAttentionForHeartbeatRun,
} from "./live-invalidation-policy";
import { queryKeys } from "./queryKeys";

const COMPANY = "company-1";
const ACTOR = { userId: "viewer", agentId: null };
const BOARD_ACTIONS = new Set([
  "board.task.completed",
  "board.task.cancelled",
  "board.task.reopened",
  "board.task.failed",
  "board.task.handed_off",
]);

describe("live-invalidation-policy attention & chat panel helpers", () => {
  it("classifies heartbeat.run.status attention refreshes across failure, tracked item, providerLimit, taskIndex, and unrelated runs", () => {
    const client = new QueryClient();
    const feedKey = [...queryKeys.attention(COMPANY), "viewer", "mine", "coordinator", "pending"] as const;
    const taskIndexKey = [...queryKeys.attention(COMPANY), "tasks", "viewer"] as const;
    const historyKey = [...queryKeys.attention(COMPANY), "history", "recent", "mine"] as const;

    client.setQueryData(feedKey, {
      items: [
        {
          id: "item-1",
          sourceKind: "issue_thread_interaction",
          subject: { kind: "interaction", id: "int-1", metadata: { issueId: "issue-1" } },
          relatedIssue: { kind: "issue", id: "issue-1", identifier: "DEMO-1" },
        },
        {
          id: "item-2",
          sourceKind: "failed_run",
          subject: { kind: "run", id: "run-failed", metadata: { agentId: "agent-failed" } },
          relatedIssue: null,
          providerLimit: { agentId: "agent-limited", runId: "run-limited" },
        },
      ],
    });
    client.setQueryData(taskIndexKey, { taskIds: ["indexed-issue"] });
    client.setQueryData(historyKey, {
      items: [
        {
          id: "hist-1",
          sourceKind: "failed_run",
          subject: { kind: "run", id: "old-run", metadata: { agentId: "old-agent", issueId: "old-issue" } },
        },
      ],
    });

    for (const status of ["failed", "timed_out", "scheduled_retry"]) {
      expect(
        shouldRefreshAttentionForHeartbeatRun(client, COMPANY, {
          runId: "any-run",
          agentId: "any-agent",
          issueId: "any-issue",
          status,
        }),
      ).toBe(true);
    }

    for (const status of ["running", "succeeded", "cancelled"]) {
      expect(
        shouldRefreshAttentionForHeartbeatRun(client, COMPANY, {
          runId: "unrelated-run",
          agentId: "other-agent",
          issueId: "unrelated-issue",
          status,
        }),
      ).toBe(false);
      expect(
        shouldRefreshAttentionForHeartbeatRun(client, COMPANY, {
          runId: "old-run",
          agentId: "old-agent",
          issueId: "old-issue",
          status,
        }),
      ).toBe(false);
    }

    expect(
      shouldRefreshAttentionForHeartbeatRun(client, COMPANY, {
        runId: "run-2",
        agentId: "other-agent",
        issueId: "issue-1",
        status: "succeeded",
      }),
    ).toBe(true);
    expect(
      shouldRefreshAttentionForHeartbeatRun(client, COMPANY, {
        runId: "run-3",
        agentId: "other-agent",
        issueId: "indexed-issue",
        status: "running",
      }),
    ).toBe(true);
    expect(
      shouldRefreshAttentionForHeartbeatRun(client, COMPANY, {
        runId: "run-4",
        agentId: "agent-failed",
        issueId: "unrelated-issue",
        status: "succeeded",
      }),
    ).toBe(true);
    expect(
      shouldRefreshAttentionForHeartbeatRun(client, COMPANY, {
        runId: "run-5",
        agentId: "agent-limited",
        issueId: "unrelated-issue",
        status: "succeeded",
      }),
    ).toBe(true);

    client.clear();
  });

  it("classifies decision-projection activity events in one place for projection, immediacy, history, and session-reset expiry", () => {
    const client = new QueryClient();
    const classify = (payload: Record<string, unknown>) =>
      classifyDecisionProjectionActivity(payload, ACTOR, BOARD_ACTIONS, { queryClient: client, companyId: COMPANY });

    // Background routine issue churn: throttled, no history.
    expect(classify({ entityType: "issue", action: "issue.created", actorType: "agent", actorId: "agent-1" })).toEqual({
      decisionProjectionChanged: true,
      immediate: false,
      includeHistory: false,
    });
    expect(
      classify({
        entityType: "issue",
        action: "issue.updated",
        actorType: "agent",
        actorId: "agent-1",
        details: { status: "in_progress", statusFrom: "todo" },
      }),
    ).toEqual({ decisionProjectionChanged: true, immediate: false, includeHistory: false });

    // Issue close/reopen updates history; own user action is immediate.
    expect(
      classify({
        entityType: "issue",
        action: "issue.updated",
        actorType: "user",
        actorId: "viewer",
        details: { status: "done" },
      }),
    ).toEqual({ decisionProjectionChanged: true, immediate: true, includeHistory: true });
    expect(
      classify({
        entityType: "issue",
        action: "issue.updated",
        actorType: "agent",
        actorId: "agent-1",
        details: { reopened: true, status: "in_progress" },
      }),
    ).toEqual({ decisionProjectionChanged: true, immediate: false, includeHistory: true });

    // Approvals, questions, decisions, triage.
    expect(classify({ entityType: "approval", action: "approval.created", actorType: "agent", actorId: "agent-1" })).toEqual({
      decisionProjectionChanged: true,
      immediate: true,
      includeHistory: false,
    });
    expect(classify({ entityType: "approval", action: "approval.approved", actorType: "user", actorId: "viewer" })).toEqual({
      decisionProjectionChanged: true,
      immediate: true,
      includeHistory: true,
    });
    expect(classify({ entityType: "issue", action: "issue.thread_interaction_created", actorType: "agent", actorId: "agent-1" })).toEqual({
      decisionProjectionChanged: true,
      immediate: true,
      includeHistory: false,
    });
    expect(classify({ entityType: "issue", action: "issue.thread_interaction_answered", actorType: "user", actorId: "viewer" })).toEqual({
      decisionProjectionChanged: true,
      immediate: true,
      includeHistory: true,
    });
    expect(classify({ entityType: "decision", action: "decision.decided" })).toEqual({
      decisionProjectionChanged: true,
      immediate: true,
      includeHistory: true,
    });
    expect(classify({ entityType: "issue", action: "inbox.dismissed" })).toEqual({
      decisionProjectionChanged: true,
      immediate: true,
      includeHistory: true,
    });

    // Conversation session start without expired or cached pending interactions skips attention.
    expect(
      classify({ entityType: "issue", entityId: "chat-clean", action: "issue.conversation_session_started" }),
    ).toEqual({ decisionProjectionChanged: false, immediate: false, includeHistory: false });

    // Conversation session start with explicit expiredInteractionIds refreshes attention + history.
    expect(
      classify({
        entityType: "issue",
        entityId: "chat-clean",
        action: "issue.conversation_session_started",
        details: { expiredInteractionIds: ["int-1"] },
      }),
    ).toEqual({ decisionProjectionChanged: true, immediate: true, includeHistory: true });

    // Stripped conversation session start when chat has cached pending questions refreshes attention + history.
    client.setQueryData(["issues", "pending-questions", "chat-with-q", "viewer"], [{ id: "q-1" }]);
    expect(
      classify({ entityType: "issue", entityId: "chat-with-q", action: "issue.conversation_session_started" }),
    ).toEqual({ decisionProjectionChanged: true, immediate: true, includeHistory: true });

    client.clear();
  });

  it("scopes chat decision-panel targets only when owning chat is proven and never lets ordinary task parents suppress fallback", () => {
    const client = new QueryClient();
    client.setQueryData(["issues", "chat-handoffs", "chat-1", "viewer"], {
      pages: [{ items: [{ id: "task-1", identifier: "DEMO-1" }], nextCursor: null }],
    });
    client.setQueryData(["issues", "pending-questions", "chat-2", "viewer"], [
      { id: "q-1", relatedIssue: { id: "task-2", identifier: "DEMO-2" } },
    ]);

    const scopedHandoff = resolveTargetChatIdsForDecisionPanels(client, {
      entityType: "issue",
      entityId: "task-1",
      action: "issue.updated",
    });
    expect(scopedHandoff.scoped).toBe(true);
    expect([...scopedHandoff.chatIds]).toEqual(["chat-1"]);

    const scopedQuestion = resolveTargetChatIdsForDecisionPanels(client, {
      entityType: "issue",
      entityId: "task-2",
      action: "issue.thread_interaction_answered",
    });
    expect(scopedQuestion.scoped).toBe(true);
    expect([...scopedQuestion.chatIds]).toEqual(["chat-2"]);

    // Ordinary non-chat parent in recentSubtaskParentIds or details.parentId MUST NOT suppress fallback!
    const ordinaryParentFallback = resolveTargetChatIdsForDecisionPanels(
      client,
      {
        entityType: "issue",
        entityId: "child-first-question",
        action: "issue.thread_interaction_created",
        details: { parentId: "ordinary-non-chat-parent" },
      },
      ["ordinary-non-chat-parent"],
    );
    expect(ordinaryParentFallback.scoped).toBe(false);
    expect(ordinaryParentFallback.chatIds.size).toBe(0);

    // When the parent IS a cached chat, scoping to that chat works.
    const chatParentScoped = resolveTargetChatIdsForDecisionPanels(
      client,
      { entityType: "issue", entityId: "subtask-of-chat-1", action: "issue.created" },
      ["chat-1"],
    );
    expect(chatParentScoped.scoped).toBe(true);
    expect([...chatParentScoped.chatIds]).toEqual(["chat-1"]);

    client.clear();
  });
});
