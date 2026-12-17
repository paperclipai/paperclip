import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import {
  isImmediateAttentionActivityEvent,
  resolveTargetChatIdsForDecisionPanels,
  shouldInvalidateAttentionHistory,
  shouldRefreshAttentionForHeartbeatRun,
} from "./live-invalidation-policy";
import { queryKeys } from "./queryKeys";

const COMPANY = "company-1";
const ACTOR = { userId: "viewer", agentId: null };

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

    // Failure/retry statuses always refresh attention.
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

    // Unrelated running/succeeded/cancelled runs are skipped (including items only in history).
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

    // Matches on tracked issue, taskIndex, failed_run agentId, or providerLimit agentId/runId refresh.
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

  it("limits attention/history invalidation to resolution, triage, and close/reopen actions", () => {
    // Routine background events do NOT invalidate attention/history.
    expect(shouldInvalidateAttentionHistory({ entityType: "issue", action: "issue.created" })).toBe(false);
    expect(shouldInvalidateAttentionHistory({ entityType: "issue", action: "issue.updated" })).toBe(false);
    expect(
      shouldInvalidateAttentionHistory({
        entityType: "issue",
        action: "issue.updated",
        details: { status: "in_progress", statusFrom: "todo" },
      }),
    ).toBe(false);
    expect(
      shouldInvalidateAttentionHistory({ entityType: "issue", action: "issue.conversation_session_started" }),
    ).toBe(false);
    expect(shouldInvalidateAttentionHistory({ entityType: "approval", action: "approval.created" })).toBe(false);
    expect(
      shouldInvalidateAttentionHistory({ entityType: "issue", action: "issue.thread_interaction_created" }),
    ).toBe(false);

    // Resolutions, triage, and close/reopen events DO invalidate attention/history.
    expect(shouldInvalidateAttentionHistory({ entityType: "approval", action: "approval.approved" })).toBe(true);
    expect(shouldInvalidateAttentionHistory({ entityType: "decision", action: "decision.decided" })).toBe(true);
    expect(
      shouldInvalidateAttentionHistory({ entityType: "issue", action: "issue.thread_interaction_answered" }),
    ).toBe(true);
    expect(shouldInvalidateAttentionHistory({ entityType: "issue", action: "inbox.dismissed" })).toBe(true);
    expect(shouldInvalidateAttentionHistory({ entityType: "issue", action: "attention.closed" })).toBe(true);
    expect(shouldInvalidateAttentionHistory({ entityType: "issue", action: "board.task.completed" })).toBe(true);
    expect(
      shouldInvalidateAttentionHistory({
        entityType: "issue",
        action: "issue.updated",
        details: { status: "done" },
      }),
    ).toBe(true);
    expect(
      shouldInvalidateAttentionHistory({
        entityType: "issue",
        action: "issue.updated",
        details: { reopened: true, status: "in_progress" },
      }),
    ).toBe(true);
  });

  it("distinguishes immediate attention activity events from background throttled issue churn", () => {
    expect(
      isImmediateAttentionActivityEvent(
        { entityType: "issue", action: "issue.updated", actorType: "agent", actorId: "agent-1" },
        ACTOR,
      ),
    ).toBe(false);
    expect(
      isImmediateAttentionActivityEvent(
        { entityType: "issue", action: "issue.created", actorType: "agent", actorId: "agent-1" },
        ACTOR,
      ),
    ).toBe(false);
    expect(
      isImmediateAttentionActivityEvent(
        { entityType: "issue", action: "issue.thread_interaction_created", actorType: "agent", actorId: "agent-1" },
        ACTOR,
      ),
    ).toBe(true);
    expect(
      isImmediateAttentionActivityEvent(
        { entityType: "approval", action: "approval.created", actorType: "agent", actorId: "agent-1" },
        ACTOR,
      ),
    ).toBe(true);
    expect(
      isImmediateAttentionActivityEvent(
        { entityType: "issue", action: "issue.updated", actorType: "user", actorId: "viewer" },
        ACTOR,
      ),
    ).toBe(true);
  });

  it("scopes chat decision-panel targets by cached handoffs/questions/receipts and falls back when unprovable", () => {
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

    const fallbackUnknown = resolveTargetChatIdsForDecisionPanels(client, {
      entityType: "issue",
      entityId: "unknown-new-task",
      action: "issue.created",
    });
    expect(fallbackUnknown.scoped).toBe(false);
    expect(fallbackUnknown.chatIds.size).toBe(0);

    client.clear();
  });
});
