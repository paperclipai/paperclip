import type { ConversationTaskHandoff } from "@paperclipai/shared";
import { prepareFixtureApi } from "./capability-gaps/api";

export const STORY_USER_ID = "user-board";

export function minutesAgoIso(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

export function createInitialTasks(): ConversationTaskHandoff[] {
  return [
    {
      id: "task-review-1",
      issueId: "task-review-1",
      identifier: "PAP-410",
      title: "Approve billing webhook rollout plan",
      status: "in_review",
      group: "waiting_on_you",
      groupReason: "Ready for your review",
      sourceRunId: null,
      suggestionInteractionId: null,
      createdAt: minutesAgoIso(18),
      updatedAt: minutesAgoIso(3),
    },
    {
      id: "task-work-1",
      issueId: "task-work-1",
      identifier: "PAP-411",
      title: "Refactor Stripe webhook retry queue",
      status: "in_progress",
      group: "working",
      groupReason: "Running",
      sourceRunId: null,
      suggestionInteractionId: null,
      createdAt: minutesAgoIso(14),
      updatedAt: minutesAgoIso(1),
    },
    {
      id: "task-work-2",
      issueId: "task-work-2",
      identifier: "PAP-412",
      title: "Add idempotency keys to invoice sync",
      status: "in_progress",
      group: "working",
      groupReason: "Running",
      sourceRunId: null,
      suggestionInteractionId: null,
      createdAt: minutesAgoIso(25),
      updatedAt: minutesAgoIso(5),
    },
    {
      id: "task-work-3",
      issueId: "task-work-3",
      identifier: "PAP-413",
      title: "Backfill subscription audit events",
      status: "todo",
      group: "working",
      groupReason: "Queued",
      sourceRunId: null,
      suggestionInteractionId: null,
      createdAt: minutesAgoIso(38),
      updatedAt: minutesAgoIso(11),
    },
    {
      id: "task-queued-1",
      issueId: "task-queued-1",
      identifier: "PAP-414",
      title: "Write release notes for connector v2",
      status: "backlog",
      group: "not_started",
      groupReason: "In the backlog",
      sourceRunId: null,
      suggestionInteractionId: null,
      createdAt: minutesAgoIso(52),
      updatedAt: minutesAgoIso(52),
    },
    {
      id: "task-done-1",
      issueId: "task-done-1",
      identifier: "PAP-408",
      title: "Ship expandable search in tasks tab",
      status: "done",
      group: "resolved",
      groupReason: "Done",
      sourceRunId: null,
      suggestionInteractionId: null,
      createdAt: minutesAgoIso(95),
      updatedAt: minutesAgoIso(40),
    },
    {
      id: "task-done-2",
      issueId: "task-done-2",
      identifier: "PAP-407",
      title: "Fix timezone drift on relative badges",
      status: "done",
      group: "resolved",
      groupReason: "Done",
      sourceRunId: null,
      suggestionInteractionId: null,
      createdAt: minutesAgoIso(140),
      updatedAt: minutesAgoIso(85),
    },
  ];
}

export const NEW_TASK_TITLES = [
  "Trace slow query on workspace switch",
  "Verify OAuth token refresh jitter",
  "Audit mobile drawer keyboard focus",
  "Benchmark incremental storybook build",
  "Tighten retry backoff on webhook timeouts",
  "Generate migration rollback smoke test",
];

// Backing store per conversationId so initial HTTP fetch and live React Query
// mutations stay synchronized.
export const fixtureStore = new Map<string, ConversationTaskHandoff[]>();
let storyChatUpdateLevel: "results" | "needs_me" = "results";

export function installTasksPanelFixtures(conversationId: string, initial: ConversationTaskHandoff[]) {
  fixtureStore.set(conversationId, initial);
  return prepareFixtureApi([
    {
      path: "/api/workspace-preferences/me",
      method: "GET",
      read: () => ({
        userId: STORY_USER_ID,
        coordinatorWorkspaceEnabled: true,
        updatedAt: new Date().toISOString(),
      }),
    },
    {
      path: new RegExp(`/api/issues/${conversationId}/chat-handoffs$`),
      method: "GET",
      read: () => ({
        items: fixtureStore.get(conversationId) ?? [],
        nextCursor: null,
      }),
    },
    {
      path: new RegExp(`/api/issues/${conversationId}/chat-settings$`),
      method: "GET",
      read: () => ({
        updateLevel: storyChatUpdateLevel,
        updateNote: null,
        updatedByType: null,
        updatedAt: null,
      }),
    },
    {
      path: new RegExp(`/api/issues/${conversationId}/chat-settings$`),
      method: "PATCH",
      read: ({ body }) => {
        const nextLevel = body?.updateLevel === "needs_me" ? "needs_me" : "results";
        storyChatUpdateLevel = nextLevel;
        return {
          updateLevel: storyChatUpdateLevel,
          updateNote: null,
          updatedByType: "user",
          updatedAt: new Date().toISOString(),
        };
      },
    },
    {
      path: /^\/api\/issues\/PAP-\d+\/(recent-comments|chat-bootstrap)$/,
      read: () => ({ items: [], comments: [], hasMore: false }),
    },
    {
      path: /^\/api\/issues\/PAP-\d+$/,
      read: ({ url }) => {
        const identifier = url.pathname.split("/").pop() ?? "PAP-410";
        const match = (fixtureStore.get(conversationId) ?? []).find((t) => t.identifier === identifier);
        return {
          id: match?.issueId ?? identifier,
          identifier,
          title: match?.title ?? identifier,
          status: match?.status ?? "in_progress",
          priority: "medium",
          companyId: "company-1",
          createdAt: match?.createdAt ?? new Date().toISOString(),
          updatedAt: match?.updatedAt ?? new Date().toISOString(),
        };
      },
    },
  ]).cleanup;
}
