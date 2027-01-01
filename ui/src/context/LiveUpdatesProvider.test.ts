// @vitest-environment node

const { getCommentMock } = vi.hoisted(() => ({
  getCommentMock: vi.fn(),
}));

vi.mock("../api/issues", () => ({
  issuesApi: {
    getComment: getCommentMock,
    recentComments: vi.fn(),
    listComments: vi.fn(),
  },
}));

import { describe, expect, it, vi } from "vitest";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { ONBOARDING_FIRST_TASK_ORIGIN_KIND } from "@paperclipai/shared";
import { __liveUpdatesTestUtils } from "./LiveUpdatesProvider";
import { issuesApi } from "../api/issues";
import { getIssueRecentCommentsQueryOptions, mergeWindowComments } from "../lib/issue-comment-window-query";
import { chatCommentPositions } from "../lib/chat-session-order";
import { createConnectivityStore } from "../lib/connectivity";
import { issueCommentInputFactsQueryKey, recentIssueActivityQueryKey } from "../lib/issue-chat-history-queries";
import { createLiveInvalidationBatcher } from "../lib/live-invalidation-batcher";
import { createAppQueryClient } from "../lib/query-client";
import { issueListOlderPageKey, parseMineOlderPageKey, queryKeys } from "../lib/queryKeys";

describe("LiveUpdatesProvider issue invalidation", () => {
  it.each([1, 20])("refreshes history and only the changed comment in %i mounted batches", async count => {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
    const ref = "chat-1", base = issueCommentInputFactsQueryKey(ref);
    const batches = Array.from({ length: count }, (_, i) => [`comment-${i}`]);
    client.setQueryData([...base, "batch-ids"], batches);
    const reads = vi.fn(async (_id: string) => []);
    const subscribe = (queryKey: readonly unknown[], queryFn: () => Promise<never[]>) => {
      client.setQueryData(queryKey, []);
      return new QueryObserver(client, { queryKey, queryFn }).subscribe(() => {});
    };
    const history = vi.fn(async () => []);
    const unsubscribe = [
      subscribe(recentIssueActivityQueryKey(ref), history),
      ...batches.map(batch => subscribe([...base, "batch", batch], () => reads(batch[0]!))),
    ];
    const event = (action: string, hint = {}) => __liveUpdatesTestUtils.invalidateActivityQueries(client, "company-1",
      { entityType: "issue", entityId: ref, action, ...hint }, { userId: "viewer", agentId: null });
    try {
      event("issue.updated");
      await vi.waitFor(() => expect(history).toHaveBeenCalledOnce());
      expect(reads).not.toHaveBeenCalled();
      event("issue.queued_comment_steered", { commentInputId: "comment-0" });
      await vi.waitFor(() => expect(reads.mock.calls).toEqual([["comment-0"]]));
      event("issue.comment_added", { notificationDetails: { commentId: "new-comment" } });
      expect(reads).toHaveBeenCalledOnce();
      event("issue.comment_added", { notificationDetails: { commentId: "comment-0" } });
      await vi.waitFor(() => expect(reads.mock.calls).toEqual([["comment-0"], ["comment-0"]]));
      event("issue.queued_comment_steered");
      await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(2 + count));
    } finally {
      unsubscribe.forEach(stop => stop());
      client.clear();
    }
  });
  it("replaces an initial read that started before the steer receipt arrived", async () => {
    const client = new QueryClient();
    const base = issueCommentInputFactsQueryKey("chat-1");
    const batch = ["comment-1"];
    const key = [...base, "batch", batch];
    client.setQueryData([...base, "batch-ids"], [batch]);
    let finishInitial!: (value: string[]) => void;
    const original = new Promise<string[]>(resolve => { finishInitial = resolve; });
    const read = vi.fn().mockReturnValueOnce(original).mockResolvedValue(["steered"]);
    const stop = new QueryObserver(client, { queryKey: key, queryFn: read }).subscribe(() => {});
    try {
      expect(read).toHaveBeenCalledOnce();
      __liveUpdatesTestUtils.invalidateActivityQueries(client, "company-1", {
        action: "issue.queued_comment_steered", entityType: "issue", entityId: "chat-1", commentInputId: "comment-1",
      }, { userId: "viewer", agentId: null });
      await vi.waitFor(() => expect(client.getQueryData(key)).toEqual(["steered"]));
      finishInitial([]);
      await original;
      expect(client.getQueryData(key)).toEqual(["steered"]);
    } finally {
      stop();
      client.clear();
    }
  });

  it("keeps linked-task panels cached on chat progress and refreshes them on task or scope changes", () => {
    const client = new QueryClient();
    const keys = ["chat-handoffs", "pending-questions", "decision-receipts"].map(kind => ["issues", kind, "chat-1", "viewer"]);
    const event = (action: string, entityId: string, hint = {}) => __liveUpdatesTestUtils.invalidateActivityQueries(client, "company-1",
      { action, entityType: "issue", entityId, ...hint }, { userId: "viewer", agentId: null });
    for (const [action, entityId, hint, refreshed] of [
      ["issue.updated", "chat-1", { chatTaskPanelsUnchanged: true }, false],
      ["issue.updated", "linked-task", {}, true],
      ["issue.status_decision_recorded", "linked-task", {}, true],
      ["issue.updated", "unrelated-task", {}, false],
      ["issue.status_decision_recorded", "chat-1", {}, true],
      ["issue.updated", "chat-1", {}, true],
      ["issue.conversation_session_started", "chat-1", {}, true],
    ] as const) {
      client.setQueryData(keys[0]!, { pages: [{ items: [{ id: "linked-task" }], nextCursor: null }], pageParams: [null] });
      client.setQueryData(keys[1]!, []);
      client.setQueryData(keys[2]!, []);
      event(action, entityId, hint);
      expect(keys.map(key => client.getQueryState(key)?.isInvalidated)).toEqual(keys.map(() => refreshed));
    }
    client.clear();
  });

  it("discovers first proactive deliveries without invalidating another human's chat list", () => {
    const client = new QueryClient();
    const mine = queryKeys.agentChats.list("company-1", "user-1");
    const theirs = queryKeys.agentChats.list("company-1", "user-2");
    client.setQueryData(mine, []);
    client.setQueryData(theirs, []);
    __liveUpdatesTestUtils.invalidateActivityQueries(client, "company-1", {
      entityType: "issue", entityId: "new-chat", action: "issue.comment_added",
      details: { conversationUserId: "user-1", conversationAgentId: "kodi", commentId: "digest" },
    }, { userId: "user-1", agentId: null });
    expect(client.getQueryState(mine)?.isInvalidated).toBe(true);
    expect(client.getQueryState(theirs)?.isInvalidated).toBe(false);
    client.clear();
  });
  it.each(["issue.thread_interaction_accepted", "issue.thread_interaction_answered", "decision.decided", "decision.effect_succeeded", "decision.effect_failed", "inbox.dismissed", "inbox.snoozed", "inbox.restored"])("refreshes canonical attention, history and source-chat projections after %s", action => {
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const cancel = vi.spyOn(client, "cancelQueries");
    __liveUpdatesTestUtils.invalidateActivityQueries(client, "company-1", {
      entityType: action.startsWith("decision.") ? "decision" : "issue", entityId: "task-1", action,
    }, { userId: "user-1", agentId: null });
    if (action.startsWith("issue.thread_interaction_")) {
      expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.attention("company-1") });
    } else {
      expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.attention("company-1") }, { cancelRefetch: false });
    }
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["decisions", "company-1"] });
    for (const queryKey of [["issues", "decision-receipts"], ["issues", "chat-handoffs"], ["issues", "pending-questions"]]) {
      expect(invalidate).toHaveBeenCalledWith({ queryKey }, { cancelRefetch: false });
    }
    if (action.startsWith("issue.thread_interaction_")) {
      expect(cancel).toHaveBeenCalledWith({ queryKey: queryKeys.attention("company-1") });
      expect(cancel).toHaveBeenCalledWith({ queryKey: ["issues", "interactions"] });
    }
    client.clear();
  });
  it("refreshes cached tasks whose relation summaries embed a changed blocker", () => {
    const client = new QueryClient();
    const blocker = { id: "blocker-uuid", identifier: "PAP-3808", title: "Blocker", status: "blocked" };
    const dependentKey = queryKeys.issues.detail("PAP-3797");
    const dependentByIdKey = queryKeys.issues.detail("dependent-uuid");
    const blockedTaskKey = queryKeys.issues.detail("PAP-3900");
    const unrelatedKey = queryKeys.issues.detail("PAP-1");
    client.setQueryData(dependentKey, { id: "dependent-uuid", identifier: "PAP-3797", blockedBy: [blocker], blocks: [] });
    client.setQueryData(dependentByIdKey, { id: "dependent-uuid", identifier: "PAP-3797", blockedBy: [blocker], blocks: [] });
    client.setQueryData(blockedTaskKey, { id: "blocked-uuid", identifier: "PAP-3900", blockedBy: [], blocks: [blocker] });
    client.setQueryData(unrelatedKey, { id: "other-uuid", identifier: "PAP-1", blockedBy: [], blocks: [] });
    // Authenticated events can carry only the UUID; the dependent cache is still found by its summary id.
    __liveUpdatesTestUtils.invalidateActivityQueries(client, "company-1", {
      entityType: "issue", entityId: "blocker-uuid", action: "issue.updated", actorType: "user", actorId: "user-1",
      details: { status: "done", _previous: { status: "blocked" } },
    }, { userId: "user-1", agentId: null });
    expect(client.getQueryState(dependentKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(dependentByIdKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(blockedTaskKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(unrelatedKey)?.isInvalidated).toBe(false);
    client.clear();
  });
  describe("one record, many views (PAP-771)", () => {
    // Signed-in sessions get only action, entityType and entityId; the
    // server strips `details` from activity events.
    const seed = (client: QueryClient, keys: ReadonlyArray<readonly unknown[]>) => {
      for (const key of keys) client.setQueryData(key, { cached: true });
    };
    const invalidated = (client: QueryClient, key: readonly unknown[]) => client.getQueryState(key)?.isInvalidated === true;

    it.each(["attention.claimed", "attention.transferred"])("refreshes the task's interactions after %s", action => {
      const client = new QueryClient();
      client.setQueryData(queryKeys.issues.detail("issue-1"), { id: "issue-1", identifier: "NEE-39" });
      const feed = [...queryKeys.attention("company-1"), "user-2", "mine", "coordinator", "pending"];
      seed(client, [queryKeys.issues.interactions("issue-1"), queryKeys.issues.interactions("NEE-39"), queryKeys.issues.interactions("issue-2"), feed]);
      __liveUpdatesTestUtils.invalidateActivityQueries(client, "company-1", {
        entityType: "issue", entityId: "issue-1", action,
      }, { userId: "user-2", agentId: null });
      expect(invalidated(client, queryKeys.issues.interactions("issue-1"))).toBe(true);
      expect(invalidated(client, queryKeys.issues.interactions("NEE-39"))).toBe(true);
      expect(invalidated(client, feed)).toBe(true);
      expect(invalidated(client, queryKeys.issues.interactions("issue-2"))).toBe(false);
      client.clear();
    });

    it("refreshes an open approval page when the approval is answered elsewhere", () => {
      const client = new QueryClient();
      const own = [queryKeys.approvals.detail("approval-1"), queryKeys.approvals.comments("approval-1"), queryKeys.approvals.issues("approval-1")];
      seed(client, [...own, queryKeys.approvals.detail("approval-2")]);
      __liveUpdatesTestUtils.invalidateActivityQueries(client, "company-1", {
        entityType: "approval", entityId: "approval-1", action: "approval.approved",
      }, { userId: "user-2", agentId: null });
      for (const key of own) expect(invalidated(client, key)).toBe(true);
      expect(invalidated(client, queryKeys.approvals.detail("approval-2"))).toBe(false);
      client.clear();
    });

    it("refreshes an open decision, whose detail key sits outside the company prefix", () => {
      const client = new QueryClient();
      seed(client, [queryKeys.decisions.detail("decision-1"), queryKeys.decisions.detail("decision-2")]);
      __liveUpdatesTestUtils.invalidateActivityQueries(client, "company-1", {
        entityType: "decision", entityId: "decision-1", action: "decision.decided",
      }, { userId: "user-2", agentId: null });
      expect(invalidated(client, queryKeys.decisions.detail("decision-1"))).toBe(true);
      expect(invalidated(client, queryKeys.decisions.detail("decision-2"))).toBe(false);
      client.clear();
    });

    it("announces a message from a person, but not to its author or to an open conversation", () => {
      const client = new QueryClient();
      client.setQueryData(queryKeys.access.companyUserDirectory("company-1"), {
        users: [{ principalId: "user-2", user: { name: "Dana Sender", email: null } }],
      });
      const payload = { action: "direct_chat.message_created", entityType: "direct_chat", entityId: "chat-1", actorType: "user", actorId: "user-2" };
      const build = (viewer: string, pathname: string) =>
        __liveUpdatesTestUtils.buildDirectChatToast(client, "company-1", payload, { userId: viewer, agentId: null }, pathname);
      expect(build("user-1", "/PAP/inbox")).toMatchObject({
        title: "New message from Dana Sender", action: { label: "Open chat", href: "/PAP/chats/people/user-2" },
        dedupeKey: "direct-chat:company-1:user-2",
      });
      expect(build("user-2", "/PAP/inbox")).toBeNull();
      expect(build("user-1", "/PAP/chats/people/user-2")).toBeNull();
      const share = { action: "chat_share.created", entityType: "chat_share", entityId: "share-1", actorType: "user", actorId: "user-2" };
      const buildShare = (viewer: string, pathname: string) =>
        __liveUpdatesTestUtils.buildDirectChatToast(client, "company-1", share, { userId: viewer, agentId: null }, pathname);
      expect(buildShare("user-1", "/PAP/issues")).toMatchObject({
        title: "Dana Sender shared messages with you", action: { label: "Open chat", href: "/PAP/chats/people/user-2?share=share-1" },
      });
      expect(buildShare("user-2", "/PAP/issues")).toBeNull();
      expect(buildShare("user-1", "/PAP/chats/people/user-2")).toBeNull();
      expect(__liveUpdatesTestUtils.buildDirectChatToast(
        client, "company-1", { ...share, action: "chat_share.read" }, { userId: "user-1", agentId: null }, "/PAP/issues",
      )).toBeNull();
      expect(__liveUpdatesTestUtils.buildDirectChatToast(
        client, "company-1", { ...payload, action: "direct_chat.read" }, { userId: "user-1", agentId: null }, "/PAP/inbox",
      )).toBeNull();
      client.clear();
    });

    it("refreshes conversations, share lists and open share pages on a conversation event", () => {
      const client = new QueryClient();
      const own = [
        queryKeys.directChats.list("company-1"), queryKeys.chatShares.received("company-1"),
        queryKeys.chatShares.sent("company-1"), queryKeys.chatShares.detail("company-1", "share-9"),
      ];
      seed(client, [...own, queryKeys.chatShares.detail("company-2", "share-9")]);
      __liveUpdatesTestUtils.invalidateActivityQueries(client, "company-1", {
        entityType: "direct_chat", entityId: "user-2", action: "direct_chat.read",
      }, { userId: "user-1", agentId: null });
      for (const key of own) expect(invalidated(client, key)).toBe(true);
      expect(invalidated(client, queryKeys.chatShares.detail("company-2", "share-9"))).toBe(false);
      client.clear();
    });

    it("refreshes received shares and the sidebar badges when a chat share arrives", () => {
      const client = new QueryClient();
      const own = [
        queryKeys.chatShares.received("company-1"), queryKeys.sidebarBadges("company-1"),
        queryKeys.chatShares.sent("company-1"), queryKeys.chatShares.detail("company-1", "share-1"),
      ];
      seed(client, [...own, queryKeys.chatShares.received("company-2"), queryKeys.chatShares.detail("company-1", "share-2"), queryKeys.access.joinRequests("company-1")]);
      __liveUpdatesTestUtils.invalidateActivityQueries(client, "company-1", {
        entityType: "chat_share", entityId: "share-1", action: "chat_share.created",
      }, { userId: "user-2", agentId: null });
      for (const key of own) expect(invalidated(client, key)).toBe(true);
      expect(invalidated(client, queryKeys.chatShares.received("company-2"))).toBe(false);
      expect(invalidated(client, queryKeys.chatShares.detail("company-1", "share-2"))).toBe(false);
      expect(invalidated(client, queryKeys.access.joinRequests("company-1"))).toBe(false);
      client.clear();
    });

    it.each(["budget.incident_resolved", "budget.hard_threshold_crossed", "budget.policy_upserted"])("refreshes the budget owner's Needs You after %s", action => {
      const client = new QueryClient();
      const feed = [...queryKeys.attention("company-1"), "scott", "mine", "coordinator", "pending"];
      const keys = [feed, queryKeys.budgets.overview("company-1"), queryKeys.approvals.list("company-1", "pending"), queryKeys.approvals.detail("approval-9")];
      seed(client, keys);
      __liveUpdatesTestUtils.invalidateActivityQueries(client, "company-1", {
        entityType: action === "budget.policy_upserted" ? "budget_policy" : "budget_incident", entityId: "incident-1", action,
      }, { userId: "scott", agentId: null });
      for (const key of keys) expect(invalidated(client, key)).toBe(true);
      client.clear();
    });
  });
  it("drops cached decision content when its access is revoked", () => {
    const client = new QueryClient();
    const receiptKey = ["issues", "decision-receipts", "chat-1", "user-1"];
    const historyKey = [...queryKeys.attention("company-1"), "history"];
    const questionKey = ["issues", "pending-questions", "chat-1", "user-1"];
    const taskRecordKey = queryKeys.decisions.taskRecord("company-1", "task-1", "user-1", "decision-1");
    client.setQueryData(taskRecordKey, { title: "Private decision" });
    client.setQueryData(questionKey, [{ title: "Private question" }]);
    client.setQueryData(receiptKey, { items: [{ title: "Private decision" }] });
    client.setQueryData(historyKey, { items: [{ title: "Private decision" }] });
    __liveUpdatesTestUtils.invalidateActivityQueries(client, "company-1", {
      entityType: "issue_access_grant", entityId: "grant-1", action: "issue_access_grant.revoked",
    }, { userId: "user-1", agentId: null });
    expect(client.getQueryData(receiptKey)).toBeUndefined();
    expect(client.getQueryData(historyKey)).toBeUndefined();
    expect(client.getQueryData(questionKey)).toBeUndefined();
    expect(client.getQueryData(taskRecordKey)).toBeUndefined();
    client.clear();
  });
  it("refreshes saved project access with permission saves and live agent activity", async () => {
    const client = new QueryClient();
    const target = queryKeys.agents.projectAccess("agent-1");
    const other = queryKeys.agents.projectAccess("agent-2");
    client.setQueryData(target, { projectIds: [] });
    client.setQueryData(other, { projectIds: ["other-project"] });
    await client.invalidateQueries({ queryKey: queryKeys.agents.detail("agent-1") });
    expect(client.getQueryState(target)?.isInvalidated).toBe(true);
    expect(client.getQueryState(other)?.isInvalidated).toBe(false);
    client.setQueryData(target, { projectIds: ["project-1"] });
    __liveUpdatesTestUtils.invalidateActivityQueries(client, "company-1", {
      entityType: "agent", entityId: "agent-1", action: "agent.permissions_updated",
    }, { userId: "user-1", agentId: null });
    expect(client.getQueryState(target)?.isInvalidated).toBe(true);
    expect(client.getQueryState(other)?.isInvalidated).toBe(false);
    client.clear();
  });

  it('refreshes sources, legacy repositories and installed skills after a background import', () => {
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    __liveUpdatesTestUtils.invalidateActivityQueries(client, 'company-1', {
      entityType: 'company_skill_source', entityId: 'source-1', action: 'company.skill_source_refreshed',
    }, { userId: 'user-1', agentId: null });
    for (const queryKey of [queryKeys.skillSources.all('company-1'), queryKeys.skillSources.projects('company-1'), queryKeys.companySkills.list('company-1')]) {
      expect(invalidate).toHaveBeenCalledWith({ queryKey });
    }
    client.clear();
  });
  it.each([
    ["join_request", "join.approved", true],
    ["company_membership", "company_member.access_updated", true],
    ["company_membership", "company_member.archived", true],
    ["join_request", "join.rejected", false],
    ["issue", "issue.comment_added", false],
  ])("refreshes the cached list of people when who is in the company changes: %s %s", (entityType, action, refresh) => {
    const client = new QueryClient();
    const people = queryKeys.access.companyUserDirectory("company-1");
    const members = queryKeys.access.companyMembers("company-1");
    const otherCompany = queryKeys.access.companyUserDirectory("company-2");
    for (const key of [people, members, otherCompany]) client.setQueryData(key, { users: [] });
    __liveUpdatesTestUtils.invalidateActivityQueries(client, "company-1", {
      entityType, entityId: "entity-1", action, actorType: "user", actorId: "user-2",
    }, { userId: "user-1", agentId: null });
    expect(client.getQueryState(people)?.isInvalidated).toBe(refresh);
    expect(client.getQueryState(members)?.isInvalidated).toBe(refresh);
    expect(client.getQueryState(otherCompany)?.isInvalidated).toBe(false);
    client.clear();
  });
  it("refreshes personal membership state when a primary changes on another device", () => {
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    __liveUpdatesTestUtils.invalidateActivityQueries(client, "company-1", {
      entityType: "user_preference", entityId: "user-1", action: "primary_agent.updated",
      actorType: "user", actorId: "user-1",
    }, { userId: "user-1", agentId: null });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["primary-agent", "company-1"] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.resourceMemberships.mine("company-1") });
    client.clear();
  });

  it.each([
    ["chat-1", "issue.comment_added", "agent", "agent-1", true],
    ["task-1", "issue.comment_added", "agent", "agent-1", false],
    ["chat-2", "issue.conversation_opened", "user", "user-1", true],
    ["chat-2", "issue.conversation_opened", "user", "user-2", false],
  ])("refreshes only the owner's chat list for relevant activity: %s %s %s %s", (entityId, action, actorType, actorId, refresh) => {
    const client = new QueryClient();
    const key = queryKeys.agentChats.list("company-1", "user-1");
    client.setQueryData(key, [{ id: "chat-1" }]);
    const invalidate = vi.spyOn(client, "invalidateQueries");
    __liveUpdatesTestUtils.invalidateActivityQueries(client, "company-1", {
      entityType: "issue", entityId, action, actorType, actorId,
    }, { userId: "user-1", agentId: null });
    if (refresh) expect(invalidate).toHaveBeenCalledWith({ queryKey: key });
    else expect(invalidate).not.toHaveBeenCalledWith({ queryKey: key });
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: queryKeys.agentChats.list("company-1", "user-2") });
    client.clear();
  });

  it("refreshes the source task activity when a company skill is created", () => {
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    __liveUpdatesTestUtils.invalidateActivityQueries(client, "company-1", {
      entityType: "company_skill", entityId: "skill-1", action: "company.skill_created",
      details: { sourceIssueId: "issue-1" },
    }, { userId: "user-1", agentId: null });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.issues.activity("issue-1") });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.companySkills.detail("company-1", "skill-1") });
    client.clear();
  });
  it("refreshes the source task activity for signed-in record events using top-level sourceIssueId without details", () => {
    const client = new QueryClient();
    client.setQueryData(queryKeys.issues.detail("PAP-123"), { id: "issue-1", companyId: "company-1", identifier: "PAP-123" });
    const invalidate = vi.spyOn(client, "invalidateQueries");
    __liveUpdatesTestUtils.invalidateActivityQueries(client, "company-1", {
      entityType: "record", entityId: "rec-1", action: "record.created",
      sourceIssueId: "issue-1",
    }, { userId: "user-1", agentId: null }, { pathname: "/PAP/issues/PAP-123", isForegrounded: true });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.issues.activity("issue-1") });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.issues.activity("PAP-123") });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.records.all("company-1") });
    client.clear();
  });
  it.each(["issue.attachment_added", "issue.attachment_removed", "issue.work_product_created", "issue.work_product_updated"])("refreshes visible delivered files for %s", action => {
    const client = new QueryClient();
    client.setQueryData(queryKeys.issues.detail("issue-1"), { id: "issue-1", companyId: "company-1", identifier: "PAP-1" });
    const invalidate = vi.spyOn(client, "invalidateQueries");
    __liveUpdatesTestUtils.invalidateActivityQueries(client, "company-1", {
      entityType: "issue", entityId: "issue-1", actorType: "agent", actorId: "agent-1", action,
    }, { userId: "user-1", agentId: null }, { pathname: "/PAP/issues/PAP-1", isForegrounded: true });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.issues.attachments("issue-1") });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.issues.workProducts("issue-1") });
    client.clear();
  });
  it("connects trusted local boards without admitting signed-out authenticated users", () => {
    const canConnect = __liveUpdatesTestUtils.canUseLiveSession;
    expect(canConnect("success", false, "local_trusted")).toBe(true);
    expect(canConnect("success", false, "authenticated")).toBe(false);
    expect(canConnect("success", false, undefined)).toBe(false);
    expect(canConnect("pending", false, "local_trusted")).toBe(false);
    expect(canConnect("success", true, "authenticated")).toBe(true);
  });
  it("uses the current person's canonical chat for live updates and refreshes reset boundaries", () => {
    const client = new QueryClient();
    client.setQueryData(queryKeys.auth.session, { user: { id: "user-1" } });
    client.setQueryData(queryKeys.companies.list("user-1"), { companies: [{ id: "company-1", issuePrefix: "PAP" }], unauthorized: false });
    client.setQueryData(queryKeys.agents.list("company-1"), [{ id: "agent-1", name: "Coder", urlKey: "coder" }]);
    const chat = { id: "chat-1", companyId: "company-1", identifier: "PAP-1", assigneeAgentId: "agent-1" };
    client.setQueryData(queryKeys.agentChats.detail("company-1", "user-1", "agent-1"), chat);
    client.setQueryData(queryKeys.agentChats.detail("company-1", "user-2", "agent-1"), { ...chat, id: "other-chat" });
    client.setQueryData(queryKeys.issues.detail("chat-1"), chat);
    expect(__liveUpdatesTestUtils.shouldSuppressRunStatusToastForVisibleIssue(client, "/PAP/chats/agent-1", { issueId: "chat-1", runId: "run-1" }, { isForegrounded: true })).toBe(true);
    expect(__liveUpdatesTestUtils.shouldSuppressRunStatusToastForVisibleIssue(client, "/PAP/chats/agent-1", { issueId: "other-chat", runId: "run-2" }, { isForegrounded: true })).toBe(false);
    const invalidate = vi.spyOn(client, "invalidateQueries");
    __liveUpdatesTestUtils.invalidateActivityQueries(client, "company-1", { entityType: "issue", entityId: "chat-1", action: "issue.conversation_session_started", actorType: "system" }, { userId: "user-1", agentId: null }, { pathname: "/PAP/chats/agent-1", isForegrounded: true });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.issues.comments("chat-1") });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["issues", "tree-control-state", "chat-1"] });
    invalidate.mockClear();
    __liveUpdatesTestUtils.invalidateVisibleIssueRunQueries(client, "/PAP/chats/agent-1", { agentId: "agent-1", runId: "run-1", status: "succeeded" }, { isForegrounded: true });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.issues.comments("chat-1") });
    client.clear();
  });
  function openChat(client: QueryClient) {
    client.setQueryData(queryKeys.auth.session, { user: { id: "user-1" } });
    client.setQueryData(queryKeys.companies.list("user-1"), { companies: [{ id: "company-1", issuePrefix: "PAP" }], unauthorized: false });
    client.setQueryData(queryKeys.agents.list("company-1"), [{ id: "agent-1", name: "Coder", urlKey: "coder" }]);
    const chat = { id: "chat-1", companyId: "company-1", identifier: "PAP-1", assigneeAgentId: "agent-1" };
    client.setQueryData(queryKeys.agentChats.detail("company-1", "user-1", "agent-1"), chat);
    client.setQueryData(queryKeys.issues.detail("chat-1"), chat);
  }
  it.each([16, 18, 19, 20])("refreshes a retained reset after its prior reply lands behind %i queued messages", async count => {
    const connectivity = createConnectivityStore({ browserOnline: true });
    const client = createAppQueryClient({ connectivity }, { defaultOptions: { queries: { staleTime: 30_000 } } });
    openChat(client);
    const batcher = createLiveInvalidationBatcher(client, "company-1");
    const message = (id: string, time: number) => ({
      id, issueId: "chat-1", companyId: "company-1", body: id, authorType: "user" as const, authorUserId: "user-1",
      authorAgentId: null, createdAt: new Date(time), updatedAt: new Date(time), presentation: null, metadata: null,
    });
    const reset = { ...message("reset", 3), body: "/new" };
    const applied = { ...reset, conversationSessionGeneration: 1, conversationSessionStartedAt: new Date(51) };
    const questions = Array.from({ length: count }, (_, i) => message("q" + i, i + 6));
    const reply = { ...message("prior reply", 50), authorType: "agent" as const, authorAgentId: "agent-1", authorUserId: null };
    const pending = count === 20 ? { ...reset, conversationSessionGeneration: 1 } : reset;
    const two = count === 16;
    const next = { ...message("next", 5), body: "/new" };
    const middle = [message("b", 4), next];
    const previous = [message("question", 1), message("correction", 2), pending, ...(two ? middle : []), ...questions];
    const latest = two ? { ...next, conversationSessionGeneration: 2, conversationSessionStartedAt: new Date(61) } : applied;
    const replies = two ? [reply, { ...reply, id: "second reply", createdAt: new Date(60) }] : [reply];
    const options = getIssueRecentCommentsQueryOptions(client, "chat-1");
    client.setQueryData(options.queryKey, { comments: previous, oldestCommentId: "question", latestCommentId: questions.at(-1)!.id, hasMore: true });
    const snapshot = { comments: [...replies.slice().reverse(), ...questions.slice().reverse(), latest, middle[0]!].slice(0, 20),
      latestCommentId: replies.at(-1)!.id, hasMore: true, conversationBoundaryCommentId: latest.id };
    vi.mocked(issuesApi.recentComments).mockResolvedValue(snapshot);
    vi.mocked(issuesApi.listComments).mockImplementation(async (_, opts) => opts?.order === "desc" ? [middle[0]!, applied] : replies);
    getCommentMock.mockReset().mockResolvedValue(applied);
    const observer = new QueryObserver(client, options);
    const stop = observer.subscribe(() => {});
    const deliver = async () => {
      __liveUpdatesTestUtils.invalidateActivityQueries(batcher.clientForEvent(false), "company-1",
        { entityType: "issue", entityId: "chat-1", action: "issue.conversation_session_started", actorType: "system" },
        { userId: "user-1", agentId: null }, { pathname: "/PAP/chats/agent-1", isForegrounded: true });
      await batcher.flush();
    };
    try {
      await deliver();
      const data = observer.getCurrentResult().data!;
      expect(data).toMatchObject({ oldestCommentId: "question", latestCommentId: replies.at(-1)!.id });
      expect(data.comments.find(row => row.id === reset.id)).toMatchObject(applied);
      const merged = mergeWindowComments(data.comments, [reset]);
      const positions = chatCommentPositions(merged, "conversation");
      expect(merged).toHaveLength(previous.length + replies.length);
      expect(positions.get(reset.id)!.ms).toBeGreaterThan(positions.get(reply.id)!.ms);
      expect(positions.get("q0")!.order).toBeGreaterThan(positions.get(latest.id)!.order);
      await deliver();
      expect(getCommentMock).toHaveBeenCalledTimes(count <= 18 ? 0 : 1);
      expect(vi.mocked(issuesApi.listComments).mock.calls.filter(([, opts]) => opts?.order === "desc")).toHaveLength(two ? 1 : 0);
      if (count > 18) expect(getCommentMock).toHaveBeenCalledWith("chat-1", "reset", expect.objectContaining({ fresh: true }));
    } finally {
      batcher.dispose();
      stop();
      client.clear();
      connectivity.dispose();
      getCommentMock.mockReset();
      vi.mocked(issuesApi.recentComments).mockReset();
      vi.mocked(issuesApi.listComments).mockReset();
    }
  });

  it.each([true, false])("keeps a message sent from another tab after the queue clears (focused: %s)", async isForegrounded => {
    const connectivity = createConnectivityStore({ browserOnline: true });
    const client = createAppQueryClient({ connectivity }, { defaultOptions: { queries: { staleTime: 30_000 } } });
    openChat(client);
    const batcher = createLiveInvalidationBatcher(client, "company-1");
    const previous = [{ id: "first" }, { id: "reply" }];
    const question = { id: "question", body: "Full saved question" };
    const recentKey = [...queryKeys.issues.comments("chat-1"), "recent"];
    const queueKey = queryKeys.issues.queuedComments("chat-1");
    const readHistory = vi.fn(async () => ({ comments: [...previous, question], latestCommentId: question.id, hasMore: false }));
    client.setQueryData(recentKey, { comments: previous, oldestCommentId: "first", latestCommentId: "reply", hasMore: false });
    client.setQueryData(queueKey, { entries: [{ comment: question }] });
    const stopHistory = new QueryObserver(client, { queryKey: recentKey, queryFn: readHistory }).subscribe(() => {});
    const stopQueue = new QueryObserver(client, { queryKey: queueKey, queryFn: async () => ({ entries: [] }) }).subscribe(() => {});
    const deliver = (commentId: string) => __liveUpdatesTestUtils.invalidateActivityQueries(batcher.clientForEvent(false), "company-1", {
      entityType: "issue", entityId: "chat-1", action: "issue.comment_added", actorType: "user", actorId: "user-1",
      notificationDetails: { commentId, bodySnippet: "Full…" },
    }, { userId: "user-1", agentId: null }, { pathname: "/PAP/chats/agent-1", isForegrounded });
    try {
      deliver(question.id);
      await batcher.flush();
      expect(client.getQueryData(queueKey)).toEqual({ entries: [] });
      expect(client.getQueryData(recentKey)).toMatchObject({ comments: [...previous, question] });
      expect(readHistory).toHaveBeenCalledOnce();
      deliver(question.id);
      client.setQueryData(queryKeys.issues.acknowledgedComments("chat-1"), [{ id: "local" }]);
      deliver("local");
      await batcher.flush();
      expect(readHistory).toHaveBeenCalledOnce();
    } finally {
      batcher.dispose();
      stopHistory();
      stopQueue();
      client.clear();
      connectivity.dispose();
    }
  });
  it("fetches the open chat's saved comments when its conversation is updated, and not for other tasks", () => {
    const client = new QueryClient();
    openChat(client);
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const deliver = (path: string, entityId: string, action: string) => __liveUpdatesTestUtils.invalidateActivityQueries(client, "company-1",
      { entityType: "issue", entityId, action, actorType: "system", actorId: "system" }, { userId: "user-1", agentId: null }, { pathname: path, isForegrounded: true });
    const commentCalls = (ref: string) => invalidate.mock.calls.filter(([arg]) => JSON.stringify((arg as { queryKey?: unknown }).queryKey) === JSON.stringify(queryKeys.issues.comments(ref)));
    const commentInvalidations = (ref: string) => commentCalls(ref).length;
    deliver("/PAP/chats/agent-1", "other-task", "issue.updated");
    expect(commentInvalidations("other-task")).toBe(0);
    deliver("/PAP/issues/PAP-9", "chat-1", "issue.updated");
    expect(commentInvalidations("chat-1")).toBe(0);
    deliver("/PAP/chats/agent-1", "chat-1", "issue.updated");
    expect(commentInvalidations("chat-1")).toBe(1);
    expect((commentCalls("chat-1")[0]![0] as { refetchType?: string }).refetchType).toBeUndefined();
    client.clear();
  });
  it.each(["ai_connection.default_changed", "ai_connection.reconnected", "connection_grant.revoked"])(
    "refreshes company AI account previews after %s", (action) => {
      const invalidateQueries = vi.fn();
      __liveUpdatesTestUtils.invalidateActivityQueries(
        // `ai_connection.*` also resets the session replay source check.
        { invalidateQueries, resetQueries: vi.fn(), getQueryData: () => undefined, getQueryCache: () => ({ findAll: () => [] }) } as never,
        "company-1", { entityType: "connection_grant", entityId: "grant-1", action },
        { userId: "owner", agentId: null },
      );
      expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ["ai-connections", "company-1"] });
      expect(invalidateQueries).not.toHaveBeenCalledWith({ queryKey: ["ai-connections"] });
    },
  );

  it("refreshes touched inbox queries and only the changed issue data for issue updates", () => {
    const invalidations: unknown[] = [];
    const queryClient = {
      getQueryCache: () => ({ findAll: () => [] }),
      invalidateQueries: (input: unknown) => {
        invalidations.push(input);
      },
      getQueryData: () => undefined,
    };

    __liveUpdatesTestUtils.invalidateActivityQueries(
      queryClient as never,
      "company-1",
      {
        entityType: "issue",
        entityId: "issue-1",
        action: "issue.updated",
        details: null,
      },
      { userId: null, agentId: null },
    );

    expect(invalidations).toContainEqual({
      queryKey: queryKeys.issues.listMineByMe("company-1"),
    });
    expect(invalidations).toContainEqual({
      queryKey: queryKeys.issues.listTouchedByMe("company-1"),
    });
    expect(invalidations).toContainEqual({
      queryKey: queryKeys.issues.listUnreadTouchedByMe("company-1"),
    });
    expect(invalidations).toContainEqual({
      queryKey: queryKeys.issues.detail("issue-1"),
    });
    expect(invalidations).toContainEqual({
      queryKey: queryKeys.issues.activity("issue-1"),
    });
    expect(invalidations).not.toContainEqual({
      queryKey: queryKeys.issues.comments("issue-1"),
    });
    expect(invalidations).not.toContainEqual({
      queryKey: queryKeys.issues.runs("issue-1"),
    });
    expect(invalidations).not.toContainEqual({
      queryKey: queryKeys.issues.documents("issue-1"),
    });
    expect(invalidations).not.toContainEqual({
      queryKey: queryKeys.issues.attachments("issue-1"),
    });
    expect(invalidations).not.toContainEqual({
      queryKey: queryKeys.issues.approvals("issue-1"),
    });
    expect(invalidations).not.toContainEqual({
      queryKey: queryKeys.issues.liveRuns("issue-1"),
    });
    expect(invalidations).not.toContainEqual({
      queryKey: queryKeys.issues.activeRun("issue-1"),
    });
  });

  it("still refreshes comments when a comment activity event arrives", () => {
    const invalidations: unknown[] = [];
    const queryClient = {
      getQueryCache: () => ({ findAll: () => [] }),
      cancelQueries: vi.fn(),
      invalidateQueries: (input: unknown) => {
        invalidations.push(input);
      },
      getQueryData: () => undefined,
    };

    __liveUpdatesTestUtils.invalidateActivityQueries(
      queryClient as never,
      "company-1",
      {
        entityType: "issue",
        entityId: "issue-1",
        action: "issue.comment_added",
        details: null,
      },
      { userId: null, agentId: null },
    );

    expect(invalidations).toContainEqual({
      queryKey: queryKeys.issues.comments("issue-1"),
    });
  });

  it("keeps heartbeat progress invalidation scoped away from hot list queries", () => {
    const invalidations: unknown[] = [];
    const queryClient = {
      getQueryCache: () => ({ findAll: () => [] }),
      invalidateQueries: (input: unknown) => {
        invalidations.push(input);
      },
    };

    __liveUpdatesTestUtils.invalidateHeartbeatProgressQueries(
      queryClient as never,
      "company-1",
      {
        agentId: "agent-1",
        runId: "run-1",
      },
    );

    expect(invalidations).toContainEqual({
      queryKey: queryKeys.agents.detail("agent-1"),
    });
    expect(invalidations).not.toContainEqual({
      queryKey: queryKeys.liveRuns("company-1"),
    });
    expect(invalidations).not.toContainEqual({
      queryKey: queryKeys.heartbeats("company-1"),
    });
    expect(invalidations).not.toContainEqual({
      queryKey: queryKeys.heartbeats("company-1", "agent-1"),
    });
    expect(invalidations).not.toContainEqual({
      queryKey: queryKeys.agents.list("company-1"),
    });
    expect(invalidations).not.toContainEqual({
      queryKey: queryKeys.dashboard("company-1"),
    });
    expect(invalidations).not.toContainEqual({
      queryKey: queryKeys.costs("company-1"),
    });
    expect(invalidations).not.toContainEqual({
      queryKey: queryKeys.sidebarBadges("company-1"),
    });
  });

  it("refreshes the selected run detail after lifecycle events", () => {
    const invalidations: unknown[] = [];
    const queryClient = {
      getQueryCache: () => ({ findAll: () => [] }),
      invalidateQueries: (input: unknown) => {
        invalidations.push(input);
      },
    };

    __liveUpdatesTestUtils.invalidateHeartbeatQueries(
      queryClient as never,
      "company-1",
      { runId: "run-1", agentId: "agent-1" },
    );

    expect(invalidations).toContainEqual({
      queryKey: queryKeys.runDetail("run-1"),
    });
  });

  it("patches progress without refetching visible task history but refreshes actual activity and terminal runs", async () => {
    vi.stubGlobal("document", { visibilityState: "visible" });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    const issue = { id: "issue-1", identifier: "DEMO-1", companyId: "company-1", assigneeAgentId: "agent-1", executionRunId: "run-1" };
    const run = { id: "run-1", agentId: "agent-1", status: "running" };
    const snapshots = [
      [queryKeys.issues.detail("DEMO-1"), issue],
      [queryKeys.issues.activity("DEMO-1"), []],
      [queryKeys.issues.runs("DEMO-1"), [{ runId: "run-1" }]],
      [queryKeys.issues.liveRuns("DEMO-1"), [run]],
      [queryKeys.issues.activeRun("DEMO-1"), run],
      [queryKeys.issues.comments("DEMO-1"), { pages: [[]], pageParams: [null] }],
    ] as const;
    const readers = snapshots.map(() => vi.fn(async () => undefined as unknown));
    const observers = snapshots.map(([queryKey, data], index) => {
      client.setQueryData(queryKey, data);
      readers[index].mockResolvedValue(data);
      return new QueryObserver(client, { queryKey, queryFn: readers[index], staleTime: Infinity });
    });
    const unsubscribe = observers.map(observer => observer.subscribe(() => {}));
    const gate = { cooldownHits: new Map<string, number[]>(), suppressUntil: 0, observedRunOutcomes: new Set<string>() };
    const deliver = (event: Parameters<typeof __liveUpdatesTestUtils.handleLiveEvent>[3]) =>
      __liveUpdatesTestUtils.handleLiveEvent(client, "company-1", "/DEMO/issues/DEMO-1", event, () => null, gate,
        { userId: "viewer", agentId: null });
    try {
      for (let id = 1; id <= 3; id++) {
        deliver({ id, companyId: "company-1", type: "heartbeat.run.progress", createdAt: "2020-01-01T00:00:00Z",
          payload: { runId: "run-1", issueId: "issue-1", agentId: "agent-1", phase: "working", message: `Step ${id}`,
            currentToolName: "read_task", updatedAt: "2020-01-01T00:00:00Z" } });
      }
      await Promise.resolve();
      expect(readers.map(reader => reader.mock.calls.length)).toEqual([0, 0, 0, 0, 0, 0]);
      expect(client.getQueryData(queryKeys.issues.activeRun("DEMO-1"))).toMatchObject({ currentStatusMessage: "Step 3", currentToolName: "read_task" });
      expect(client.getQueryData(queryKeys.issues.liveRuns("DEMO-1"))).toMatchObject([{ currentStatusMessage: "Step 3" }]);
      deliver({ id: 4, companyId: "company-1", type: "heartbeat.run.progress", createdAt: "2020-01-01T00:00:01Z",
        payload: { runId: "unknown-run", issueId: "issue-1", agentId: "agent-1", message: "New run" } });
      await vi.waitFor(() => {
        expect(readers.slice(0, 5).every(reader => reader.mock.calls.length > 0)).toBe(true);
        expect(client.isFetching()).toBe(0);
      });
      readers.forEach(reader => reader.mockClear());
      deliver({ id: 5, companyId: "company-1", type: "activity.logged", createdAt: "2020-01-01T00:00:02Z",
        payload: { entityType: "issue", entityId: "issue-1", action: "issue.comment_added", actorType: "user", actorId: "another-viewer" } });
      await vi.waitFor(() => {
        expect(readers[1]).toHaveBeenCalled();
        expect(readers[5]).toHaveBeenCalled();
        expect(client.isFetching()).toBe(0);
      });
      readers.forEach(reader => reader.mockClear());
      deliver({ id: 6, companyId: "company-1", type: "heartbeat.run.status", createdAt: "2020-01-01T00:00:03Z",
        payload: { runId: "run-1", issueId: "issue-1", agentId: "agent-1", status: "succeeded" } });
      await vi.waitFor(() => {
        expect(readers.every(reader => reader.mock.calls.length > 0)).toBe(true);
        expect(client.isFetching()).toBe(0);
      });
    } finally {
      unsubscribe.forEach(stop => stop());
      observers.forEach(observer => observer.destroy());
      client.clear();
      vi.unstubAllGlobals();
    }
  });

  it("applies heartbeat progress payloads directly to cached visible issue runs", () => {
    const cache = new Map<string, unknown>([
      [JSON.stringify(queryKeys.liveRuns("company-1")), [{ id: "run-1", currentStatusMessage: null }]],
      [JSON.stringify(queryKeys.issues.detail("DEMO-759")), {
        id: "issue-1",
        identifier: "DEMO-759",
        assigneeAgentId: "agent-1",
      }],
      [JSON.stringify(queryKeys.issues.detail("issue-1")), {
        id: "issue-1",
        identifier: "DEMO-759",
        assigneeAgentId: "agent-1",
      }],
      [JSON.stringify(queryKeys.issues.activeRun("DEMO-759")), {
        id: "run-1",
        currentStatusMessage: null,
      }],
      [JSON.stringify(queryKeys.issues.activeRun("issue-1")), {
        id: "run-1",
        currentStatusMessage: null,
      }],
      [JSON.stringify(queryKeys.issues.liveRuns("DEMO-759")), [{ id: "run-1", currentStatusMessage: null }]],
      [JSON.stringify(queryKeys.issues.liveRuns("issue-1")), [{ id: "run-1", currentStatusMessage: null }]],
      [JSON.stringify(queryKeys.issues.runs("DEMO-759")), [{ runId: "run-1" }]],
    ]);
    const queryClient = {
      getQueryCache: () => ({ findAll: () => [] }),
      getQueryData: (key: unknown) => cache.get(JSON.stringify(key)),
      setQueryData: (key: unknown, updater: unknown) => {
        const cacheKey = JSON.stringify(key);
        const current = cache.get(cacheKey);
        cache.set(cacheKey, typeof updater === "function" ? updater(current) : updater);
      },
    };

    const changed = __liveUpdatesTestUtils.applyRunLiveStatusPatchToCaches(
      queryClient as never,
      "company-1",
      "/DEMO/issues/DEMO-759",
      {
        runId: "run-1",
        agentId: "agent-1",
        issueId: "issue-1",
        message: "Syncing workspace",
        updatedAt: "2026-04-06T12:00:05.000Z",
        currentToolName: "bash",
        lastAssistantSnippet: "Reading package.json",
        lastEventAt: "2026-04-06T12:00:08.000Z",
      },
      { isForegrounded: true },
    );

    expect(changed).toBe(true);
    expect(cache.get(JSON.stringify(queryKeys.liveRuns("company-1")))).toEqual([
      expect.objectContaining({
        id: "run-1",
        currentStatusMessage: "Syncing workspace",
        currentStatusUpdatedAt: "2026-04-06T12:00:05.000Z",
        currentToolName: "bash",
        lastAssistantSnippet: "Reading package.json",
        lastEventAt: "2026-04-06T12:00:08.000Z",
      }),
    ]);
    expect(cache.get(JSON.stringify(queryKeys.issues.activeRun("DEMO-759")))).toMatchObject({
      currentToolName: "bash",
      lastAssistantSnippet: "Reading package.json",
    });
    expect(cache.get(JSON.stringify(queryKeys.issues.liveRuns("issue-1")))).toEqual([
      expect.objectContaining({
        currentStatusMessage: "Syncing workspace",
        currentToolName: "bash",
      }),
    ]);
  });

  it("patches a run's startup stage and drops unknown stages", () => {
    const read = (stage: unknown, sessionResumed?: unknown) =>
      __liveUpdatesTestUtils.readRunLiveStatusPatchFromPayload(
        { runId: "run-1", agentId: "agent-1", issueId: "issue-1", stage, sessionResumed },
        "2026-04-06T12:00:09.000Z",
        "heartbeat.run.startup_stage",
      );
    expect(read("connecting_tools")).toEqual({
      runId: "run-1", agentId: "agent-1", issueId: "issue-1",
      startupStage: "connecting_tools", startupSessionResumed: false,
    });
    expect(read("starting_agent", true)).toMatchObject({ startupStage: "starting_agent", startupSessionResumed: true });
    expect(read(null)).toMatchObject({ startupStage: null });
    expect(read("made_up_stage")).toMatchObject({ startupStage: null });

    const client = new QueryClient();
    client.setQueryData(queryKeys.liveRuns("company-1"), [{ id: "run-1", status: "running", startupStage: "getting_ready" }]);
    __liveUpdatesTestUtils.applyRunLiveStatusPatchToCaches(client, "company-1", "/", read("restoring_session")!);
    expect(client.getQueryData(queryKeys.liveRuns("company-1"))).toEqual([
      expect.objectContaining({ startupStage: "restoring_session", startupSessionResumed: false }),
    ]);
  });

  it("leaves cached runs alone when streamed output only moves the activity time a little", () => {
    const client = new QueryClient();
    const keys = [queryKeys.liveRuns("company-1"), queryKeys.issues.liveRuns("issue-1")];
    const activeRunKey = queryKeys.issues.activeRun("issue-1");
    const run = { id: "run-1", status: "running", currentToolName: null, lastEventAt: "2026-04-06T12:00:00.000Z" };
    for (const key of keys) client.setQueryData(key, [run]);
    client.setQueryData(activeRunKey, run);
    const read = () => [...keys, activeRunKey].map((key) => client.getQueryData(key));
    const patch = (second: number, currentToolName: string | null = null) =>
      __liveUpdatesTestUtils.applyRunLiveStatusPatchToCaches(client, "company-1", "/", {
        runId: "run-1", agentId: "agent-1", issueId: "issue-1", currentToolName,
        lastEventAt: `2026-04-06T12:00:0${second}.000Z`,
      });

    const before = read();
    expect(patch(4)).toBe(true);
    read().forEach((value, index) => expect(value).toBe(before[index]));

    expect(patch(4, "bash")).toBe(true);
    expect(client.getQueryData(activeRunKey)).toMatchObject({ currentToolName: "bash" });

    patch(9, "bash");
    expect(client.getQueryData(activeRunKey)).toMatchObject({ lastEventAt: "2026-04-06T12:00:09.000Z" });
    expect(client.getQueryData(keys[0])).toEqual([expect.objectContaining({ lastEventAt: "2026-04-06T12:00:09.000Z" })]);
    client.clear();
  });

  it("refreshes the task's execution projection when assignment progress changes", () => {
    const client = new QueryClient();
    const companyId = "company-1";
    const issueId = "issue-1";
    const activeRunKey = queryKeys.issues.activeRun(issueId);
    const liveRunsKey = queryKeys.issues.liveRuns(issueId);
    const otherRunKey = queryKeys.issues.activeRun("other-issue");
    const run = { id: "run-1", status: "running", currentStatusMessage: "Existing activity" };
    client.setQueryData(activeRunKey, run);
    client.setQueryData(liveRunsKey, [run]);
    client.setQueryData(otherRunKey, { id: "other-run", status: "running" });

    __liveUpdatesTestUtils.handleLiveEvent(client, companyId, "/", {
      id: 1, companyId, type: "heartbeat.run.progress", createdAt: "2026-04-06T12:00:09.000Z",
      payload: { runId: run.id, issueId, executionProjectionChanged: true },
    }, () => null, { cooldownHits: new Map<string, number[]>(), suppressUntil: 0, observedRunOutcomes: new Set<string>() }, { userId: null, agentId: null });

    expect(client.getQueryState(activeRunKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(liveRunsKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(otherRunKey)?.isInvalidated).toBe(false);
    expect(client.getQueryData(activeRunKey)).toEqual(run);
    client.clear();
  });

  it("uses the heartbeat event timestamp for run event status patches", () => {
    expect(
      __liveUpdatesTestUtils.readRunLiveStatusPatchFromPayload(
        {
          runId: "run-1",
          agentId: "agent-1",
          issueId: "issue-1",
          message: "Tool started",
          currentToolName: "bash",
          lastAssistantSnippet: "Checking workspace",
        },
        "2026-04-06T12:00:09.000Z",
        "heartbeat.run.event",
      ),
    ).toEqual({
      runId: "run-1",
      agentId: "agent-1",
      issueId: "issue-1",
      message: "Tool started",
      updatedAt: "2026-04-06T12:00:09.000Z",
      currentToolName: "bash",
      lastAssistantSnippet: "Checking workspace",
      lastEventAt: "2026-04-06T12:00:09.000Z",
    });
  });

  it("does not clear run tool context from null heartbeat event fields", () => {
    const patch = __liveUpdatesTestUtils.readRunLiveStatusPatchFromPayload(
      {
        runId: "run-1",
        agentId: "agent-1",
        issueId: "issue-1",
        message: null,
        currentToolName: null,
        lastAssistantSnippet: null,
        lastEventAt: "2026-04-06T12:00:10.000Z",
      },
      "2026-04-06T12:00:09.000Z",
      "heartbeat.run.event",
    );

    expect(patch).toEqual({
      runId: "run-1",
      agentId: "agent-1",
      issueId: "issue-1",
      updatedAt: "2026-04-06T12:00:09.000Z",
      lastEventAt: "2026-04-06T12:00:10.000Z",
    });
    expect(patch).not.toHaveProperty("message");
    expect(patch).not.toHaveProperty("currentToolName");
    expect(patch).not.toHaveProperty("lastAssistantSnippet");
  });

  it("refreshes issue document caches when a document activity event arrives", () => {
    const invalidations: unknown[] = [];
    const queryClient = {
      getQueryCache: () => ({ findAll: () => [] }),
      invalidateQueries: (input: unknown) => {
        invalidations.push(input);
      },
      getQueryData: () => undefined,
    };

    __liveUpdatesTestUtils.invalidateActivityQueries(
      queryClient as never,
      "company-1",
      {
        entityType: "issue",
        entityId: "issue-1",
        action: "issue.document_updated",
        actorType: "agent",
        actorId: "agent-1",
        details: {
          identifier: "PAP-9403",
          key: "plan",
        },
      },
      { userId: "user-1", agentId: null },
      { pathname: "/PAP/issues/PAP-9403", isForegrounded: true },
    );

    expect(invalidations).toContainEqual({
      queryKey: queryKeys.issues.detail("issue-1"),
    });
    expect(invalidations).toContainEqual({
      queryKey: queryKeys.issues.documents("issue-1"),
    });
    expect(invalidations).toContainEqual({
      queryKey: queryKeys.issues.document("issue-1", "plan"),
    });
    expect(invalidations).toContainEqual({
      queryKey: queryKeys.issues.documentRevisions("issue-1", "plan"),
    });
    expect(invalidations).toContainEqual({
      queryKey: ["issues", "document-annotations", "issue-1", "plan"],
    });
    expect(invalidations).toContainEqual({
      queryKey: queryKeys.issues.documents("PAP-9403"),
    });
    expect(invalidations).toContainEqual({
      queryKey: queryKeys.issues.document("PAP-9403", "plan"),
    });
    expect(invalidations).toContainEqual({
      queryKey: queryKeys.issues.documentRevisions("PAP-9403", "plan"),
    });
    expect(invalidations).toContainEqual({
      queryKey: ["issues", "document-annotations", "PAP-9403", "plan"],
    });
    expect(invalidations).not.toContainEqual({
      queryKey: queryKeys.issues.documents("issue-1"),
      refetchType: "inactive",
    });
    for (const ref of ["issue-1", "PAP-9403"]) {
      expect(invalidations).toContainEqual({
        queryKey: queryKeys.issues.interactions(ref),
      });
    }
  });

  it("refreshes all issue document caches when document activity omits a document key", () => {
    const invalidations: unknown[] = [];
    const queryClient = {
      getQueryCache: () => ({ findAll: () => [] }),
      invalidateQueries: (input: unknown) => {
        invalidations.push(input);
      },
      getQueryData: () => undefined,
    };

    __liveUpdatesTestUtils.invalidateActivityQueries(
      queryClient as never,
      "company-1",
      {
        entityType: "issue",
        entityId: "issue-1",
        action: "issue.document_deleted",
        actorType: "agent",
        actorId: "agent-1",
        details: null,
      },
      { userId: "user-1", agentId: null },
    );

    expect(invalidations).toContainEqual({
      queryKey: queryKeys.issues.documents("issue-1"),
    });
    expect(invalidations).toContainEqual({
      queryKey: ["issues", "document", "issue-1"],
    });
    expect(invalidations).toContainEqual({
      queryKey: ["issues", "document-revisions", "issue-1"],
    });
    expect(invalidations).toContainEqual({
      queryKey: ["issues", "document-annotations", "issue-1"],
    });
  });

  it("refreshes server-side Recents only on the owner's clients", () => {
    const client = new QueryClient();
    const recentsKey = queryKeys.recentTasks.list("company-1", "user-1");
    const badgesKey = queryKeys.sidebarBadges("company-1");
    client.setQueryData(recentsKey, { entries: [] });
    client.setQueryData(badgesKey, {});
    const event = (userId: string) => ({
      entityType: "company", entityId: "company-1", action: "recent_tasks.recorded",
      actorType: "user", actorId: userId, details: { userId, issueId: "issue-1" },
    });

    __liveUpdatesTestUtils.invalidateActivityQueries(client, "company-1", event("user-2"), { userId: "user-1", agentId: null });
    expect(client.getQueryState(recentsKey)?.isInvalidated).toBe(false);

    __liveUpdatesTestUtils.invalidateActivityQueries(client, "company-1", event("user-1"), { userId: "user-1", agentId: null });
    expect(client.getQueryState(recentsKey)?.isInvalidated).toBe(true);
    // Personal navigation receipts do not refresh shared company views.
    expect(client.getQueryState(badgesKey)?.isInvalidated).toBe(false);
    client.clear();
  });

  it("refreshes document annotation caches when annotation activity arrives", () => {
    const invalidations: unknown[] = [];
    const queryClient = {
      getQueryCache: () => ({ findAll: () => [] }),
      invalidateQueries: (input: unknown) => {
        invalidations.push(input);
      },
      getQueryData: () => undefined,
    };

    __liveUpdatesTestUtils.invalidateActivityQueries(
      queryClient as never,
      "company-1",
      {
        entityType: "issue",
        entityId: "issue-1",
        action: "issue.document_annotation_comment_added",
        actorType: "user",
        actorId: "user-2",
        details: {
          identifier: "PAP-9403",
          documentKey: "plan",
          threadId: "thread-1",
          commentId: "comment-1",
        },
      },
      { userId: "user-1", agentId: null },
    );

    expect(invalidations).toContainEqual({
      queryKey: ["issues", "document-annotations", "issue-1", "plan"],
    });
    expect(invalidations).toContainEqual({
      queryKey: ["issues", "document-annotations", "PAP-9403", "plan"],
    });
    expect(invalidations).not.toContainEqual({
      queryKey: queryKeys.issues.documents("issue-1"),
    });
  });

  it("refreshes the comments of record notes when a suggestion changes", () => {
    const invalidateQueries = vi.fn();
    __liveUpdatesTestUtils.invalidateActivityQueries(
      { invalidateQueries, getQueryData: () => undefined } as never,
      "company-1",
      { entityType: "record", entityId: "record-1", action: "record.document_suggestion_updated", actorType: "user", actorId: "user-2" },
      { userId: "user-1", agentId: null },
    );
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: queryKeys.records.documentAnnotations("record-1", "notes") });
  });

  it("refreshes routine description annotation caches when routine annotation activity arrives", () => {
    const invalidations: unknown[] = [];
    const queryClient = {
      getQueryCache: () => ({ findAll: () => [] }),
      invalidateQueries: (input: unknown) => {
        invalidations.push(input);
      },
      getQueryData: () => undefined,
    };

    __liveUpdatesTestUtils.invalidateActivityQueries(
      queryClient as never,
      "company-1",
      {
        entityType: "routine",
        entityId: "routine-1",
        action: "routine.document_annotation_comment_added",
        actorType: "user",
        actorId: "user-2",
        details: {
          documentKey: "description",
          threadId: "thread-1",
          commentId: "comment-1",
        },
      },
      { userId: "user-1", agentId: null },
    );

    expect(invalidations).toContainEqual({
      queryKey: ["routines"],
    });
    expect(invalidations).toContainEqual({
      queryKey: ["routines", "document-annotations", "routine-1", "description"],
    });
  });

  it("keeps self-authored comment events from refetching the active issue tree", () => {
    const invalidations: unknown[] = [];
    const queryClient = {
      getQueryCache: () => ({ findAll: () => [] }),
      cancelQueries: vi.fn(),
      invalidateQueries: (input: unknown) => {
        invalidations.push(input);
      },
      getQueryData: () => undefined,
    };

    __liveUpdatesTestUtils.invalidateActivityQueries(
      queryClient as never,
      "company-1",
      {
        entityType: "issue",
        entityId: "issue-1",
        action: "issue.comment_added",
        actorType: "user",
        actorId: "user-1",
        details: null,
      },
      { userId: "user-1", agentId: null },
    );

    expect(invalidations).toContainEqual({
      queryKey: queryKeys.issues.detail("issue-1"),
      refetchType: "inactive",
    });
    expect(invalidations).toContainEqual({
      queryKey: queryKeys.issues.activity("issue-1"),
      refetchType: "inactive",
    });
    expect(invalidations).toContainEqual({
      queryKey: queryKeys.issues.comments("issue-1"),
      refetchType: "inactive",
    });
  });

  it("treats self-authored comment-driven issue updates as inactive-only refreshes", () => {
    const invalidations: unknown[] = [];
    const queryClient = {
      getQueryCache: () => ({ findAll: () => [] }),
      invalidateQueries: (input: unknown) => {
        invalidations.push(input);
      },
      getQueryData: () => undefined,
    };

    __liveUpdatesTestUtils.invalidateActivityQueries(
      queryClient as never,
      "company-1",
      {
        entityType: "issue",
        entityId: "issue-1",
        action: "issue.updated",
        actorType: "user",
        actorId: "user-1",
        details: { source: "comment" },
      },
      { userId: "user-1", agentId: null },
    );

    expect(invalidations).toContainEqual({
      queryKey: queryKeys.issues.detail("issue-1"),
      refetchType: "inactive",
    });
    expect(invalidations).toContainEqual({
      queryKey: queryKeys.issues.activity("issue-1"),
      refetchType: "inactive",
    });
    expect(invalidations).not.toContainEqual({
      queryKey: queryKeys.issues.comments("issue-1"),
      refetchType: "inactive",
    });
  });

  it("keeps visible issue detail refetches inactive for downstream agent updates", () => {
    const invalidations: unknown[] = [];
    const queryClient = {
      getQueryCache: () => ({ findAll: () => [] }),
      invalidateQueries: (input: unknown) => {
        invalidations.push(input);
      },
      getQueryData: (key: unknown) => {
        if (JSON.stringify(key) === JSON.stringify(queryKeys.issues.detail("PAP-759"))) {
          return {
            id: "issue-1",
            identifier: "PAP-759",
            assigneeAgentId: "agent-1",
          };
        }
        return undefined;
      },
    };

    __liveUpdatesTestUtils.invalidateActivityQueries(
      queryClient as never,
      "company-1",
      {
        entityType: "issue",
        entityId: "issue-1",
        action: "issue.updated",
        actorType: "system",
        actorId: "heartbeat",
        details: {
          identifier: "PAP-759",
          source: "deferred_comment_wake",
        },
      },
      { userId: null, agentId: null },
      { pathname: "/PAP/issues/PAP-759", isForegrounded: true },
    );

    expect(invalidations).toContainEqual({
      queryKey: queryKeys.issues.detail("issue-1"),
      refetchType: "inactive",
    });
    expect(invalidations).toContainEqual({
      queryKey: queryKeys.issues.activity("issue-1"),
      refetchType: "inactive",
    });
  });

  it("still actively refetches visible issue detail for board-authored updates", () => {
    const invalidations: unknown[] = [];
    const queryClient = {
      getQueryCache: () => ({ findAll: () => [] }),
      invalidateQueries: (input: unknown) => {
        invalidations.push(input);
      },
      getQueryData: (key: unknown) => {
        if (JSON.stringify(key) === JSON.stringify(queryKeys.issues.detail("PAP-759"))) {
          return {
            id: "issue-1",
            identifier: "PAP-759",
            assigneeAgentId: "agent-1",
          };
        }
        return undefined;
      },
    };

    __liveUpdatesTestUtils.invalidateActivityQueries(
      queryClient as never,
      "company-1",
      {
        entityType: "issue",
        entityId: "issue-1",
        action: "issue.updated",
        actorType: "user",
        actorId: "user-2",
        details: {
          identifier: "PAP-759",
          status: "in_progress",
        },
      },
      { userId: "user-1", agentId: null },
      { pathname: "/PAP/issues/PAP-759", isForegrounded: true },
    );

    expect(invalidations).toContainEqual({
      queryKey: queryKeys.issues.detail("issue-1"),
    });
    expect(invalidations).toContainEqual({
      queryKey: queryKeys.issues.activity("issue-1"),
    });
    expect(invalidations).not.toContainEqual({
      queryKey: queryKeys.issues.detail("issue-1"),
      refetchType: "inactive",
    });
  });

  it("actively refreshes interactions materialized by a visible native status decision", () => {
    const invalidations: unknown[] = [];
    const queryClient = {
      getQueryCache: () => ({ findAll: () => [] }),
      invalidateQueries: (input: unknown) => {
        invalidations.push(input);
      },
      getQueryData: (key: unknown) => {
        if (JSON.stringify(key) === JSON.stringify(queryKeys.issues.detail("PAP-759"))) {
          return {
            id: "issue-1",
            identifier: "PAP-759",
            assigneeAgentId: "agent-1",
          };
        }
        return undefined;
      },
    };

    __liveUpdatesTestUtils.invalidateActivityQueries(
      queryClient as never,
      "company-1",
      {
        entityType: "issue",
        entityId: "issue-1",
        action: "issue.updated",
        actorType: "system",
        actorId: "native-status-committer",
        details: {
          identifier: "PAP-759",
          source: "native_status_decision",
          toStatus: "in_review",
          reasonCode: "external_verification_required",
          effectCount: 2,
        },
      },
      { userId: null, agentId: null },
      { pathname: "/PAP/issues/PAP-759", isForegrounded: true },
    );

    expect(invalidations).toContainEqual({
      queryKey: queryKeys.issues.detail("issue-1"),
      refetchType: "inactive",
    });
    expect(invalidations).toContainEqual({
      queryKey: queryKeys.issues.interactions("issue-1"),
    });
    expect(invalidations).not.toContainEqual({
      queryKey: queryKeys.issues.interactions("issue-1"),
      refetchType: "inactive",
    });
  });

  it("keeps visible issue comment updates inactive-only instead of active refetching", () => {
    const invalidations: unknown[] = [];
    const queryClient = {
      getQueryCache: () => ({ findAll: () => [] }),
      invalidateQueries: (input: unknown) => {
        invalidations.push(input);
      },
      getQueryData: (key: unknown) => {
        if (JSON.stringify(key) === JSON.stringify(queryKeys.issues.detail("PAP-759"))) {
          return {
            id: "issue-1",
            identifier: "PAP-759",
            assigneeAgentId: "agent-1",
          };
        }
        return undefined;
      },
    };

    __liveUpdatesTestUtils.invalidateActivityQueries(
      queryClient as never,
      "company-1",
      {
        entityType: "issue",
        entityId: "issue-1",
        action: "issue.comment_added",
        actorType: "agent",
        actorId: "agent-1",
        details: {
          identifier: "PAP-759",
          commentId: "comment-1",
          bodySnippet: "New agent comment",
        },
      },
      { userId: null, agentId: null },
      { pathname: "/PAP/issues/PAP-759", isForegrounded: true },
    );

    expect(invalidations).toContainEqual({
      queryKey: queryKeys.issues.detail("issue-1"),
      refetchType: "inactive",
    });
    expect(invalidations).toContainEqual({
      queryKey: queryKeys.issues.activity("issue-1"),
      refetchType: "inactive",
    });
    expect(invalidations).toContainEqual({
      queryKey: queryKeys.issues.comments("issue-1"),
      refetchType: "inactive",
    });
  });

  it("refetches visible comments when an authenticated event omits hydration details", () => {
    const client = new QueryClient();
    client.setQueryData(queryKeys.issues.detail("PAP-759"), {
      id: "issue-1", companyId: "company-1", identifier: "PAP-759",
    });
    const invalidate = vi.spyOn(client, "invalidateQueries");
    __liveUpdatesTestUtils.invalidateActivityQueries(client, "company-1", {
      entityType: "issue", entityId: "issue-1", action: "issue.comment_added",
      actorType: "user", actorId: "another-user",
    }, { userId: "viewer", agentId: null }, {
      pathname: "/PAP/issues/PAP-759", isForegrounded: true,
    });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.issues.comments("PAP-759") });
    expect(invalidate).not.toHaveBeenCalledWith({
      queryKey: queryKeys.issues.comments("PAP-759"), refetchType: "inactive",
    });
    client.clear();
  });

  it("actively refreshes an open unfocused issue page on headless pc reply even as local-board", () => {
    const client = new QueryClient();
    client.setQueryData(queryKeys.issues.detail("DEM-1"), {
      id: "issue-dem-1",
      companyId: "company-1",
      identifier: "DEM-1",
      title: "Demo issue",
    });
    const invalidate = vi.spyOn(client, "invalidateQueries");

    __liveUpdatesTestUtils.invalidateActivityQueries(
      client,
      "company-1",
      {
        entityType: "issue",
        entityId: "issue-dem-1",
        action: "issue.comment_added",
        actorType: "user",
        actorId: "local-board",
        details: {
          commentId: "comment-pc-1",
          identifier: "DEM-1",
          internal: false,
          source: "headless",
          actorProfile: "ci-bot",
        },
      },
      { userId: "local-board", agentId: null },
      { pathname: "/DEM/issues/DEM-1", isForegrounded: false },
    );

    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.issues.detail("DEM-1") });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.issues.activity("DEM-1") });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.issues.comments("DEM-1") });
    expect(invalidate).not.toHaveBeenCalledWith({
      queryKey: queryKeys.issues.comments("DEM-1"),
      refetchType: "inactive",
    });
    client.clear();
  });

  it("actively refreshes an unfocused issue detail keyed by identifier on authenticated board.comment.posted with stripped details", () => {
    const client = new QueryClient();
    client.setQueryData(queryKeys.issues.detail("DEM-1"), {
      id: "issue-dem-1",
      companyId: "company-1",
      identifier: "DEM-1",
      title: "Demo issue",
    });
    const invalidate = vi.spyOn(client, "invalidateQueries");

    __liveUpdatesTestUtils.invalidateActivityQueries(
      client,
      "company-1",
      {
        entityType: "issue",
        entityId: "issue-dem-1",
        action: "board.comment.posted",
        actorType: "user",
        actorId: "user-1",
      },
      { userId: "user-1", agentId: null },
      { pathname: "/DEM/issues/DEM-1", isForegrounded: false },
    );

    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.issues.detail("DEM-1") });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.issues.activity("DEM-1") });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.issues.comments("DEM-1") });
    expect(invalidate).not.toHaveBeenCalledWith({
      queryKey: queryKeys.issues.comments("DEM-1"),
      refetchType: "inactive",
    });
    client.clear();
  });

  it("refreshes open issue details, related blockers, and attention views on headless board task events", () => {
    const client = new QueryClient();
    client.setQueryData(queryKeys.issues.detail("DEM-1"), {
      id: "issue-dem-1",
      companyId: "company-1",
      identifier: "DEM-1",
      title: "Demo blocker",
    });
    client.setQueryData(queryKeys.issues.detail("DEM-2"), {
      id: "issue-dem-2",
      companyId: "company-1",
      identifier: "DEM-2",
      title: "Blocked downstream task",
      blockedBy: [{ id: "issue-dem-1", identifier: "DEM-1" }],
    });
    const invalidate = vi.spyOn(client, "invalidateQueries");

    __liveUpdatesTestUtils.invalidateActivityQueries(
      client,
      "company-1",
      {
        entityType: "issue",
        entityId: "issue-dem-1",
        action: "board.task.completed",
        actorType: "user",
        actorId: "local-board",
      },
      { userId: "local-board", agentId: null },
      { pathname: "/DEM/issues/DEM-1", isForegrounded: false },
    );

    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.issues.detail("DEM-1") });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.issues.activity("DEM-1") });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.issues.comments("DEM-1") });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.attention("company-1") }, { cancelRefetch: false });
    expect(invalidate).toHaveBeenCalledWith(
      expect.objectContaining({
        queryKey: ["issues", "detail"],
        predicate: expect.any(Function),
      }),
    );
    client.clear();
  });

  it("refreshes open comments, related blockers, and attention views on pc fail, handoff, and dependency changes", () => {
    const client = new QueryClient();
    client.setQueryData(queryKeys.issues.detail("DEM-1"), {
      id: "issue-dem-1",
      companyId: "company-1",
      identifier: "DEM-1",
      title: "Demo blocker",
    });
    client.setQueryData(queryKeys.issues.detail("DEM-2"), {
      id: "issue-dem-2",
      companyId: "company-1",
      identifier: "DEM-2",
      title: "Blocked downstream task",
      blockedBy: [{ id: "issue-dem-1", identifier: "DEM-1" }],
    });
    const invalidate = vi.spyOn(client, "invalidateQueries");

    for (const action of [
      "board.task.failed",
      "board.task.handed_off",
      "board.task.dependencies_changed",
    ] as const) {
      invalidate.mockClear();
      __liveUpdatesTestUtils.invalidateActivityQueries(
        client,
        "company-1",
        {
          entityType: "issue",
          entityId: "issue-dem-1",
          action,
          actorType: "user",
          actorId: "local-board",
        },
        { userId: "local-board", agentId: null },
        { pathname: "/DEM/issues/DEM-1", isForegrounded: false },
      );

      expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.issues.detail("DEM-1") });
      expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.issues.comments("DEM-1") });
      if (action === "board.task.failed") {
        expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.attention("company-1") }, { cancelRefetch: false });
      } else {
        expect(invalidate).toHaveBeenCalledWith(
          expect.objectContaining({
            queryKey: queryKeys.attention("company-1"),
            predicate: expect.any(Function),
          }),
          { cancelRefetch: false },
        );
      }
      expect(invalidate).toHaveBeenCalledWith(
        expect.objectContaining({
          queryKey: ["issues", "detail"],
          predicate: expect.any(Function),
        }),
      );
    }
    client.clear();
  });

  it("refreshes visible issue run queries when the displayed run changes status", () => {
    const invalidations: unknown[] = [];
    const cache = new Map<string, unknown>([
      [JSON.stringify(queryKeys.issues.detail("PAP-759")), {
        id: "issue-1",
        identifier: "PAP-759",
        assigneeAgentId: "agent-1",
        executionRunId: "run-1",
        executionAgentNameKey: "codexcoder",
        executionLockedAt: new Date("2026-04-08T21:00:00.000Z"),
      }],
      [JSON.stringify(queryKeys.issues.detail("issue-1")), {
        id: "issue-1",
        identifier: "PAP-759",
        assigneeAgentId: "agent-1",
        executionRunId: "run-1",
        executionAgentNameKey: "codexcoder",
        executionLockedAt: new Date("2026-04-08T21:00:00.000Z"),
      }],
      [JSON.stringify(queryKeys.issues.activeRun("PAP-759")), {
        id: "run-1",
      }],
      [JSON.stringify(queryKeys.issues.activeRun("issue-1")), {
        id: "run-1",
      }],
      [JSON.stringify(queryKeys.issues.liveRuns("PAP-759")), [{ id: "run-1" }]],
      [JSON.stringify(queryKeys.issues.liveRuns("issue-1")), [{ id: "run-1" }]],
      [JSON.stringify(queryKeys.issues.runs("PAP-759")), [{ runId: "run-1" }]],
      [JSON.stringify(queryKeys.issues.runs("issue-1")), [{ runId: "run-1" }]],
    ]);
    const queryClient = {
      getQueryCache: () => ({ findAll: () => [] }),
      getQueryState: () => undefined,
      invalidateQueries: (input: unknown) => {
        invalidations.push(input);
      },
      getQueryData: (key: unknown) => {
        return cache.get(JSON.stringify(key));
      },
      setQueryData: (key: unknown, updater: unknown) => {
        const cacheKey = JSON.stringify(key);
        const current = cache.get(cacheKey);
        cache.set(cacheKey, typeof updater === "function" ? updater(current) : updater);
      },
    };

    const invalidated = __liveUpdatesTestUtils.invalidateVisibleIssueRunQueries(
      queryClient as never,
      "/PAP/issues/PAP-759",
      {
        runId: "run-1",
        agentId: "agent-1",
        status: "succeeded",
      },
      { isForegrounded: true },
    );

    expect(invalidated).toBe(true);
    expect(invalidations).toContainEqual({
      queryKey: queryKeys.issues.detail("PAP-759"),
    });
    expect(invalidations).toContainEqual({
      queryKey: queryKeys.issues.activity("PAP-759"),
    });
    expect(invalidations).toContainEqual({
      queryKey: queryKeys.issues.runs("PAP-759"),
    });
    expect(invalidations).toContainEqual({
      queryKey: queryKeys.issues.liveRuns("PAP-759"),
    });
    expect(invalidations).toContainEqual({
      queryKey: queryKeys.issues.activeRun("PAP-759"),
    });
    expect(invalidations).toContainEqual({
      queryKey: queryKeys.issues.activeRun("issue-1"),
    });
    // A native finalizer can persist its selected response without a separate
    // comment_added event. Terminal refresh must pick up that canonical reply.
    expect(invalidations).toContainEqual({
      queryKey: queryKeys.issues.comments("PAP-759"),
    });
    expect(invalidations).toContainEqual({
      queryKey: queryKeys.issues.comments("issue-1"),
    });
    for (const ref of ["PAP-759", "issue-1"]) {
      expect(invalidations).toContainEqual({ queryKey: queryKeys.issues.workProductPullRequestRefresh(ref) });
    }
    expect(cache.get(JSON.stringify(queryKeys.issues.activeRun("PAP-759")))).toBeNull();
    expect(cache.get(JSON.stringify(queryKeys.issues.liveRuns("PAP-759")))).toEqual([]);
    expect(cache.get(JSON.stringify(queryKeys.issues.detail("PAP-759")))).toMatchObject({
      executionRunId: null,
      executionAgentNameKey: null,
      executionLockedAt: null,
    });
    expect(cache.get(JSON.stringify(queryKeys.issues.activeRun("issue-1")))).toBeNull();
    expect(cache.get(JSON.stringify(queryKeys.issues.liveRuns("issue-1")))).toEqual([]);
    expect(cache.get(JSON.stringify(queryKeys.issues.detail("issue-1")))).toMatchObject({
      executionRunId: null,
      executionAgentNameKey: null,
      executionLockedAt: null,
    });
  });

  it.each(["running", "queued", undefined])(
    "does not refetch comments on nonterminal run progress: %s",
    (status) => {
      const invalidations: unknown[] = [];
      const queryClient = {
      getQueryCache: () => ({ findAll: () => [] }),
        invalidateQueries: (input: unknown) => invalidations.push(input),
        getQueryData: (key: unknown) => {
          if (JSON.stringify(key) === JSON.stringify(queryKeys.issues.detail("PAP-759"))) {
            return { id: "issue-1", identifier: "PAP-759", assigneeAgentId: "agent-1" };
          }
          if (JSON.stringify(key) === JSON.stringify(queryKeys.issues.activeRun("PAP-759"))) {
            return { id: "run-1" };
          }
          return undefined;
        },
      };
      expect(__liveUpdatesTestUtils.invalidateVisibleIssueRunQueries(
        queryClient as never,
        "/PAP/issues/PAP-759",
        { runId: "run-1", agentId: "agent-1", status },
        { isForegrounded: true },
      )).toBe(true);
      for (const ref of ["PAP-759", "issue-1"]) {
        expect(invalidations).not.toContainEqual({ queryKey: queryKeys.issues.comments(ref) });
        expect(invalidations).not.toContainEqual({ queryKey: queryKeys.issues.workProductPullRequestRefresh(ref) });
      }
    },
  );

  it("ignores run status events for other issues", () => {
    const invalidations: unknown[] = [];
    const queryClient = {
      getQueryCache: () => ({ findAll: () => [] }),
      invalidateQueries: (input: unknown) => {
        invalidations.push(input);
      },
      getQueryData: (key: unknown) => {
        if (JSON.stringify(key) === JSON.stringify(queryKeys.issues.detail("PAP-759"))) {
          return {
            id: "issue-1",
            identifier: "PAP-759",
            assigneeAgentId: "agent-1",
          };
        }
        if (JSON.stringify(key) === JSON.stringify(queryKeys.issues.activeRun("PAP-759"))) {
          return {
            id: "run-1",
          };
        }
        if (JSON.stringify(key) === JSON.stringify(queryKeys.issues.liveRuns("PAP-759"))) {
          return [{ id: "run-1" }];
        }
        if (JSON.stringify(key) === JSON.stringify(queryKeys.issues.runs("PAP-759"))) {
          return [{ runId: "run-1" }];
        }
        return undefined;
      },
      setQueryData: vi.fn(),
    };

    const invalidated = __liveUpdatesTestUtils.invalidateVisibleIssueRunQueries(
      queryClient as never,
      "/PAP/issues/PAP-759",
      {
        runId: "run-2",
        agentId: "agent-2",
        status: "succeeded",
      },
      { isForegrounded: true },
    );

    expect(invalidated).toBe(false);
    expect(invalidations).toEqual([]);
  });
});

describe("LiveUpdatesProvider visible issue comment hydration", () => {
  it("keeps a live chat reply separate from fetched pages and the observed cursor", async () => {
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    client.setQueryData(queryKeys.issues.detail("PAP-759"), {
      id: "issue-1", identifier: "PAP-759", conversationAgentId: "agent-1",
    });
    const recentKey = [...queryKeys.issues.comments("PAP-759"), "recent"];
    client.setQueryData(recentKey, { comments: [], latestCommentId: "observed", hasMore: true });
    const comment = { id: "new-reply", issueId: "issue-1", body: "A saved live reply" };
    getCommentMock.mockResolvedValueOnce(comment);
    await __liveUpdatesTestUtils.hydrateVisibleIssueComment(client, "/PAP/issues/PAP-759", {
      entityType: "issue", entityId: "issue-1", action: "issue.comment_added", details: { commentId: comment.id },
    }, { isForegrounded: true });
    for (const ref of ["PAP-759", "issue-1"]) {
      expect(client.getQueryData(queryKeys.issues.acknowledgedComments(ref))).toEqual([comment]);
      expect(client.getQueryData(queryKeys.issues.comments(ref))).toBeUndefined();
      expect(invalidate).toHaveBeenCalledWith({ queryKey: [...queryKeys.issues.comments(ref), "recent"] });
    }
    expect(client.getQueryData(recentKey)).toMatchObject({ latestCommentId: "observed", hasMore: true });
    client.clear();
  });

  it("hydrates the visible issue comments cache with only the new comment", async () => {
    getCommentMock.mockResolvedValueOnce({
      id: "comment-2",
      companyId: "company-1",
      issueId: "issue-1",
      authorAgentId: "agent-1",
      authorUserId: null,
      body: "Second comment",
      createdAt: "2026-04-13T15:00:00.000Z",
      updatedAt: "2026-04-13T15:00:00.000Z",
    });

    const setCalls: Array<{ key: unknown; value: unknown }> = [];
    const queryClient = {
      getQueryCache: () => ({ findAll: () => [] }),
      getQueryData: (key: unknown) => {
        if (JSON.stringify(key) === JSON.stringify(queryKeys.issues.detail("PAP-759"))) {
          return {
            id: "issue-1",
            identifier: "PAP-759",
            assigneeAgentId: "agent-1",
          };
        }
        if (JSON.stringify(key) === JSON.stringify(queryKeys.issues.comments("PAP-759"))) {
          return {
            pages: [[{
              id: "comment-1",
              companyId: "company-1",
              issueId: "issue-1",
              authorAgentId: null,
              authorUserId: "user-1",
              body: "First comment",
              createdAt: "2026-04-13T14:00:00.000Z",
              updatedAt: "2026-04-13T14:00:00.000Z",
            }]],
            pageParams: [null],
          };
        }
        return undefined;
      },
      setQueryData: (key: unknown, updater: (value: unknown) => unknown) => {
        const current = queryClient.getQueryData(key);
        setCalls.push({ key, value: updater(current) });
      },
      invalidateQueries: vi.fn(),
    };

    await __liveUpdatesTestUtils.hydrateVisibleIssueComment(
      queryClient as never,
      "/PAP/issues/PAP-759",
      {
        entityType: "issue",
        entityId: "issue-1",
        action: "issue.comment_added",
        details: {
          identifier: "PAP-759",
          commentId: "comment-2",
        },
      },
      { isForegrounded: true },
    );

    expect(getCommentMock).toHaveBeenCalledWith("PAP-759", "comment-2");
    expect(setCalls).toHaveLength(1);
    expect(setCalls[0]?.key).toEqual(queryKeys.issues.comments("PAP-759"));
    expect(setCalls[0]?.value).toEqual({
      pages: [[
        {
          id: "comment-2",
          companyId: "company-1",
          issueId: "issue-1",
          authorAgentId: "agent-1",
          authorUserId: null,
          body: "Second comment",
          createdAt: "2026-04-13T15:00:00.000Z",
          updatedAt: "2026-04-13T15:00:00.000Z",
        },
        {
          id: "comment-1",
          companyId: "company-1",
          issueId: "issue-1",
          authorAgentId: null,
          authorUserId: "user-1",
          body: "First comment",
          createdAt: "2026-04-13T14:00:00.000Z",
          updatedAt: "2026-04-13T14:00:00.000Z",
        },
      ]],
      pageParams: [null],
    });
  });
});

describe("LiveUpdatesProvider visible issue toast suppression", () => {
  it("suppresses activity toasts for the issue page currently in view", () => {
    const queryClient = {
      getQueryCache: () => ({ findAll: () => [] }),
      getQueryData: (key: unknown) => {
        if (JSON.stringify(key) === JSON.stringify(queryKeys.issues.detail("PAP-759"))) {
          return {
            id: "issue-1",
            identifier: "PAP-759",
            assigneeAgentId: "agent-1",
          };
        }
        return undefined;
      },
    };

    expect(
      __liveUpdatesTestUtils.shouldSuppressActivityToastForVisibleIssue(
        queryClient as never,
        "/PAP/issues/PAP-759",
        {
          entityType: "issue",
          entityId: "issue-1",
          details: { identifier: "PAP-759" },
        },
        { isForegrounded: true },
      ),
    ).toBe(true);

    expect(
      __liveUpdatesTestUtils.shouldSuppressActivityToastForVisibleIssue(
        queryClient as never,
        "/PAP/issues/PAP-759",
        {
          entityType: "issue",
          entityId: "issue-2",
          details: { identifier: "PAP-760" },
        },
        { isForegrounded: true },
      ),
    ).toBe(false);
  });

  it("suppresses run and agent status toasts for the assignee of the visible issue", () => {
    const queryClient = {
      getQueryCache: () => ({ findAll: () => [] }),
      getQueryData: (key: unknown) => {
        if (JSON.stringify(key) === JSON.stringify(queryKeys.issues.activeRun("PAP-759"))) return { id: "run-1" };
        if (JSON.stringify(key) === JSON.stringify(queryKeys.issues.detail("PAP-759"))) {
          return {
            id: "issue-1",
            identifier: "PAP-759",
            assigneeAgentId: "agent-1",
          };
        }
        return undefined;
      },
    };

    expect(
      __liveUpdatesTestUtils.shouldSuppressRunStatusToastForVisibleIssue(
        queryClient as never,
        "/PAP/issues/PAP-759",
        {
          runId: "run-1",
          agentId: "agent-1",
        },
        { isForegrounded: true },
      ),
    ).toBe(true);

    expect(
      __liveUpdatesTestUtils.shouldSuppressAgentStatusToastForVisibleIssue(
        queryClient as never,
        "/PAP/issues/PAP-759",
        {
          agentId: "agent-1",
          status: "running",
        },
        { isForegrounded: true },
      ),
    ).toBe(true);
  });
});

describe("LiveUpdatesProvider run lifecycle toasts", () => {
  it("does not notify each task held before provider work for the same usage limit", () => {
    expect(__liveUpdatesTestUtils.buildRunStatusToast({
      runId: "held-run", agentId: "agent-1", status: "cancelled", errorCode: "provider_limit_wait",
      error: "Waiting to recheck the provider usage limit",
    }, () => "Assistant")).toBeNull();
  });
  it("does not build start or success toasts for agent runs", () => {
    const queryClient = {
      getQueryCache: () => ({ findAll: () => [] }),
      getQueryData: () => [],
    };

    expect(
      __liveUpdatesTestUtils.buildAgentStatusToast(
        {
          agentId: "agent-1",
          status: "running",
        },
        () => "CodexCoder",
        queryClient as never,
        "company-1",
      ),
    ).toBeNull();

    expect(
      __liveUpdatesTestUtils.buildRunStatusToast(
        {
          runId: "run-1",
          agentId: "agent-1",
          status: "succeeded",
        },
        () => "CodexCoder",
      ),
    ).toBeNull();
  });

  it.each(["cancelled", "failed"])("does not toast an intentional legacy interruption reported as %s", (status) => {
    expect(__liveUpdatesTestUtils.buildRunStatusToast({
      runId: "interrupted-run", agentId: "agent-1", status,
      errorCode: "operator_interrupted", error: "Interrupted to send queued messages",
    }, () => "Assistant")).toBeNull();
  });

  it("still builds failure toasts for agent errors and failed runs", () => {
    const queryClient = {
      getQueryCache: () => ({ findAll: () => [] }),
      getQueryData: () => [
        {
          id: "agent-1",
          title: "Software Engineer",
        },
      ],
    };

    expect(
      __liveUpdatesTestUtils.buildAgentStatusToast(
        {
          agentId: "agent-1",
          status: "error",
        },
        () => "CodexCoder",
        queryClient as never,
        "company-1",
      ),
    ).toMatchObject({
      title: "CodexCoder errored",
      body: "Software Engineer",
      tone: "error",
    });

    expect(
      __liveUpdatesTestUtils.buildRunStatusToast(
        {
          runId: "run-1",
          agentId: "agent-1",
          status: "failed",
          error: "boom",
        },
        () => "CodexCoder",
      ),
    ).toMatchObject({
      title: "CodexCoder run failed",
      body: "boom",
      tone: "error",
    });
  });

  it("turns an unlinked chat isolation precondition into one actionable warning without an agent UUID", () => {
    expect(
      __liveUpdatesTestUtils.buildRunStatusToast(
        {
          runId: "run-low-trust",
          agentId: "31f56712-3944-423e-b7c7-404bb8fbb993",
          status: "failed",
          error: "Low-trust execution requires isolated workspaces to be enabled.",
          errorCode: "low_trust_isolation_unavailable",
          contextSource: "chat:slack",
        },
        () => "Maya E2E",
      ),
    ).toEqual({
      title: "Maya E2E couldn't start this chat",
      body: "This external chat identity isn't linked, and isolated guest workspaces are disabled. Link the identity in Connectors or enable isolated workspaces, then start a new task.",
      tone: "warn",
      ttlMs: 10_000,
      action: { label: "Open chat connections", href: "/apps" },
      dedupeKey: "run-status:run-low-trust:failed",
    });

    expect(
      __liveUpdatesTestUtils.buildRunStatusToast(
        {
          runId: "run-low-trust-uncached",
          agentId: "31f56712-3944-423e-b7c7-404bb8fbb993",
          status: "failed",
          errorCode: "low_trust_isolation_unavailable",
          contextSource: "chat:slack",
        },
        () => null,
      )?.title,
    ).toBe("Agent couldn't start this chat");
  });

  it("keeps non-chat and genuine runtime failures on the ordinary error path", () => {
    expect(
      __liveUpdatesTestUtils.buildRunStatusToast(
        {
          runId: "run-low-trust-board",
          agentId: "agent-1",
          status: "failed",
          error: "Low-trust execution requires isolated workspaces to be enabled.",
          errorCode: "low_trust_isolation_unavailable",
          contextSource: "issue.assignment",
        },
        () => "CodexCoder",
      ),
    ).toMatchObject({
      title: "CodexCoder run failed",
      tone: "error",
      action: { label: "View run" },
    });

    expect(
      __liveUpdatesTestUtils.buildRunStatusToast(
        {
          runId: "run-adapter-failure",
          agentId: "agent-1",
          status: "failed",
          error: "Adapter process exited",
          errorCode: "adapter_failed",
          contextSource: "chat:slack",
        },
        () => "CodexCoder",
      ),
    ).toMatchObject({
      title: "CodexCoder run failed",
      body: "Adapter process exited",
      tone: "error",
      action: { label: "View run" },
    });
  });

  it("suppresses error toasts for routine computer, capacity and Runner update waits", () => {
    for (const errorCode of ["workspace_runtime_updating", "workspace_runtime_capacity_unavailable", "runner_revision_mismatch"]) {
      expect(
        __liveUpdatesTestUtils.buildRunStatusToast(
          {
            runId: `run-${errorCode}`,
            agentId: "agent-1",
            status: "failed",
            error: "The selected runtime is updating",
            errorCode,
          },
          () => "Antigravity",
        ),
      ).toBeNull();
    }
  });

  it("suppresses error toasts for any failed or timed-out run with an automatic retry scheduled", () => {
    for (const payload of [
      {
        runId: "run-auto-1",
        agentId: "agent-1",
        status: "failed",
        error: "Workspace storage operation timed out",
        errorCode: "workspace_storage_incomplete",
        autoRetryScheduled: true,
      },
      {
        runId: "run-auto-2",
        agentId: "agent-1",
        status: "failed",
        autoRetryScheduled: true,
      },
      {
        runId: "run-auto-3",
        agentId: "agent-1",
        status: "timed_out",
        error: "Transient upstream timeout",
        autoRetryScheduled: true,
      },
    ]) {
      expect(__liveUpdatesTestUtils.buildRunStatusToast(payload, () => "Codie")).toBeNull();
    }

    expect(
      __liveUpdatesTestUtils.buildRunStatusToast(
        {
          runId: "run-exhausted",
          agentId: "agent-1",
          status: "failed",
          error: "Workspace storage operation timed out",
          errorCode: "workspace_storage_incomplete",
          autoRetryScheduled: false,
        },
        () => "Codie",
      ),
    ).toMatchObject({
      title: "Codie run failed",
      tone: "error",
    });
  });
});

describe("applyRunLifecycleToCompanyLiveRuns", () => {
  function makeClient(initial: Array<{ id: string; status: string }>) {
    const initialDetail = initial.find((run) => run.id === "run-1");
    const cache = new Map<string, unknown>([
      [JSON.stringify(queryKeys.liveRuns("company-1")), initial],
      [JSON.stringify(queryKeys.runDetail("run-1")), initialDetail],
    ]);
    const client = {
      getQueryData: (key: unknown) => cache.get(JSON.stringify(key)),
      setQueryData: (key: unknown, updater: unknown) => {
        const cacheKey = JSON.stringify(key);
        const current = cache.get(cacheKey);
        cache.set(cacheKey, typeof updater === "function" ? updater(current) : updater);
      },
    };
    const read = () => cache.get(JSON.stringify(queryKeys.liveRuns("company-1")));
    const readDetail = () => cache.get(JSON.stringify(queryKeys.runDetail("run-1")));
    return { client, read, readDetail };
  }

  it("removes a run on a terminal status (patched, no refetch needed)", () => {
    const { client, read, readDetail } = makeClient([{ id: "run-1", status: "running" }, { id: "run-2", status: "running" }]);
    const patched = __liveUpdatesTestUtils.applyRunLifecycleToCompanyLiveRuns(
      client as never,
      "company-1",
      {
        runId: "run-1",
        status: "succeeded",
        finishedAt: "2026-07-24T10:00:00.000Z",
        error: null,
        errorCode: null,
      },
    );
    expect(patched).toBe(true);
    expect(read()).toEqual([{ id: "run-2", status: "running" }]);
    expect(readDetail()).toEqual(expect.objectContaining({
      status: "succeeded",
      finishedAt: "2026-07-24T10:00:00.000Z",
      error: null,
      errorCode: null,
    }));
  });

  it("patches status in place for a run already in the list", () => {
    const { client, read } = makeClient([{ id: "run-1", status: "queued" }]);
    const patched = __liveUpdatesTestUtils.applyRunLifecycleToCompanyLiveRuns(
      client as never,
      "company-1",
      { runId: "run-1", status: "running" },
    );
    expect(patched).toBe(true);
    expect(read()).toEqual([{ id: "run-1", status: "running" }]);
  });

  it("patches the selected run detail when a queued run starts", () => {
    const { client, readDetail } = makeClient([{ id: "run-1", status: "queued" }]);

    __liveUpdatesTestUtils.applyRunLifecycleToCompanyLiveRuns(
      client as never,
      "company-1",
      {
        runId: "run-1",
        status: "running",
        startedAt: "2026-07-24T09:59:00.000Z",
        error: null,
        errorCode: null,
      },
    );

    expect(readDetail()).toEqual(expect.objectContaining({
      id: "run-1",
      status: "running",
      startedAt: "2026-07-24T09:59:00.000Z",
      error: null,
      errorCode: null,
    }));
  });

  it("reports not-patched for a genuinely new run so the caller refetches", () => {
    const { client, read } = makeClient([{ id: "run-1", status: "running" }]);
    const patched = __liveUpdatesTestUtils.applyRunLifecycleToCompanyLiveRuns(
      client as never,
      "company-1",
      { runId: "run-new", status: "running" },
    );
    expect(patched).toBe(false);
    expect(read()).toEqual([{ id: "run-1", status: "running" }]); // unchanged
  });
});

describe("dispatchLiveEventToSubscribers", () => {
  const baseEvent = {
    id: 1,
    companyId: "company-1",
    type: "heartbeat.run.progress" as const,
    createdAt: "2026-07-15T00:00:00.000Z",
    payload: { issueId: "issue-1" },
  };

  it("delivers events for the active company to every subscriber", () => {
    const received: unknown[] = [];
    const subscribers = new Set<(event: never) => void>([
      (event) => received.push(["a", event]),
      (event) => received.push(["b", event]),
    ]);

    __liveUpdatesTestUtils.dispatchLiveEventToSubscribers(
      subscribers as never,
      "company-1",
      baseEvent as never,
    );

    expect(received).toHaveLength(2);
  });

  it("drops events for other companies", () => {
    const received: unknown[] = [];
    const subscribers = new Set<(event: never) => void>([() => received.push("hit")]);

    __liveUpdatesTestUtils.dispatchLiveEventToSubscribers(
      subscribers as never,
      "company-2",
      baseEvent as never,
    );

    expect(received).toHaveLength(0);
  });

  it("isolates a throwing subscriber from the rest", () => {
    const received: string[] = [];
    const subscribers = new Set<(event: never) => void>([
      () => {
        throw new Error("boom");
      },
      () => received.push("still-called"),
    ]);

    expect(() =>
      __liveUpdatesTestUtils.dispatchLiveEventToSubscribers(
        subscribers as never,
        "company-1",
        baseEvent as never,
      ),
    ).not.toThrow();
    expect(received).toEqual(["still-called"]);
  });
});

describe("task subtree notification context", () => {
  const root = { id: "root", companyId: "company", identifier: "PAP-204", assigneeAgentId: "parent-agent" };
  const descendants = [{ id: "child", identifier: "PAP-205", assigneeAgentId: "child-agent", executionRunId: "child-run" }];
  const queryClient = {
      getQueryCache: () => ({ findAll: () => [] }),
    getQueryData: (key: unknown) => {
      if (JSON.stringify(key) === JSON.stringify(queryKeys.issues.detail("PAP-204"))) return root;
      if (JSON.stringify(key) === JSON.stringify(queryKeys.issues.listByDescendantRoot("company", "root"))) return descendants;
    },
  };
  it("suppresses descendant cancellation and activity on the visible subtree", () => {
    expect(__liveUpdatesTestUtils.shouldSuppressRunStatusToastForVisibleIssue(queryClient as never, "/PAP/issues/PAP-204", { runId: "child-run", agentId: "child-agent", status: "cancelled" }, { isForegrounded: true })).toBe(true);
    expect(__liveUpdatesTestUtils.shouldSuppressActivityToastForVisibleIssue(queryClient as never, "/PAP/issues/PAP-204", { entityType: "issue", entityId: "child" }, { isForegrounded: true })).toBe(true);
  });
  it("uses the event task when a terminal run has already left the cache", () => {
    expect(__liveUpdatesTestUtils.shouldSuppressRunStatusToastForVisibleIssue(queryClient as never, "/PAP/issues/PAP-204", { issueId: "root", runId: "finished-run" }, { isForegrounded: true })).toBe(true);
    expect(__liveUpdatesTestUtils.shouldSuppressRunStatusToastForVisibleIssue(queryClient as never, "/PAP/issues/PAP-204", { issueId: "unrelated", runId: "child-run", agentId: "child-agent" }, { isForegrounded: true })).toBe(false);
  });
  it("retains notifications for unrelated tasks and background pages", () => {
    for (const [agentId, foregrounded] of [["other-agent", true], ["child-agent", true], ["child-agent", false]] as const) {
      expect(__liveUpdatesTestUtils.shouldSuppressRunStatusToastForVisibleIssue(queryClient as never, "/PAP/issues/PAP-204", { agentId, runId: "another-run", status: "cancelled" }, { isForegrounded: foregrounded })).toBe(false);
    }
  });
  it("suppresses the run shown on its own run detail page", () => {
    expect(__liveUpdatesTestUtils.shouldSuppressRunStatusToastForVisibleIssue(queryClient as never, "/PAP/agents/alex/runs/child-run", { runId: "child-run" }, { isForegrounded: true })).toBe(true);
  });
  it("does not invalidate visible task run queries when the assignee emits run events on another task", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData([...queryKeys.issues.detail("ACME-42"), "core"], {
      id: "issue-42",
      companyId: "company-1",
      identifier: "ACME-42",
      assigneeAgentId: "agent-1",
    });
    const liveRunsKey = queryKeys.issues.liveRuns("ACME-42");
    client.setQueryData(liveRunsKey, []);

    expect(
      __liveUpdatesTestUtils.invalidateVisibleIssueRunQueries(
        client,
        "/ACME/issues/ACME-42",
        { issueId: "unrelated-issue", agentId: "agent-1", runId: "other-run", status: "running" },
        { isForegrounded: true },
      ),
    ).toBe(false);
    expect(client.getQueryState(liveRunsKey)?.isInvalidated).toBe(false);

    expect(
      __liveUpdatesTestUtils.invalidateVisibleIssueRunQueries(
        client,
        "/ACME/issues/ACME-42",
        { issueId: "issue-42", agentId: "agent-2", runId: "run-42", status: "running" },
        { isForegrounded: true },
      ),
    ).toBe(true);
    expect(client.getQueryState(liveRunsKey)?.isInvalidated).toBe(true);
    client.clear();
  });
});

describe("activity toast attribution", () => {
  const build = __liveUpdatesTestUtils.buildActivityToast;
  const payload = { action: "issue.created", entityType: "issue", entityId: "task-1", issueIdentifier: "PAP-1234", issueTitle: "Fix task notifications", actorType: "user", actorId: "user-1", actorName: "Alex Example", actorImage: "/alex.png" };
  const viewer = { userId: "other-user", agentId: null };
  it.each([
    ["issue.created", {}, "Alex Example created the task"],
    ["issue.updated", { status: "in_review", statusFrom: "in_progress" }, "Alex Example changed status from in progress to in review"],
  ])("shows the task title and useful content for %s with an empty cache", (action, notificationDetails, body) => {
    const toast = build(new QueryClient(), "company", { ...payload, action, notificationDetails }, viewer);
    expect(toast?.title).toBe("Fix task notifications");
    expect(toast?.body).toBe(body);
    expect(toast?.action).toEqual({ label: "View task", href: "/issues/PAP-1234" });
  });
  it("shows the commenter as the title and preserves comment markdown in the body", () => {
    const toast = build(new QueryClient(), "company", { ...payload, action: "issue.comment_added", notificationDetails: { commentId: "c", bodySnippet: "## Ready **for review**\nSee [the plan](/plan)." } }, viewer);
    expect(toast?.title).toBe("Alex Example");
    expect(toast?.body).toBe("## Ready **for review**\nSee [the plan](/plan).");
    expect(toast?.bodyFormat).toBe("markdown");
    expect(toast?.action).toEqual({ label: "View task", href: "/issues/PAP-1234" });

    const prefix = "a".repeat(100) + " ";
    const cutoffToast = build(new QueryClient(), "company", { ...payload, action: "issue.comment_added", notificationDetails: { commentId: "c2", bodySnippet: `${prefix}See [the plan][p] and **bold` } }, viewer);
    expect(cutoffToast?.body).toBe(`${prefix}See the plan and bold`);
    expect(cutoffToast?.bodyFormat).toBe("markdown");

    const fallbackToast = build(new QueryClient(), "company", { ...payload, action: "issue.comment_added" }, viewer);
    expect(fallbackToast?.bodyFormat).toBeUndefined();
  });
  it("uses a generic task title when the title and identifier are unavailable", () => {
    const toast = build(new QueryClient(), "company", { ...payload, issueTitle: undefined, issueIdentifier: undefined }, viewer);
    expect(toast?.title).toBe("Task");
    expect(toast?.body).toBe("Alex Example created the task");
    expect(toast?.action).toEqual({ label: "View task", href: "/issues/task-1" });
  });
  it("resolves cached task titles for older servers, and prefers a fresh server title", () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(queryKeys.issues.detail("PAP-1234"), { id: "task-1", identifier: "PAP-1234", title: "Cached title" });
    expect(build(queryClient, "company", { ...payload, issueTitle: undefined }, viewer)?.title).toBe("Cached title");
    expect(build(queryClient, "company", payload, viewer)?.title).toBe("Fix task notifications");
  });
  it("keeps routine or unspecified updates quiet, even with a cached title", () => {
    for (const details of [undefined, {}, { executionRunId: "run" }, { source: "comment", status: "done" }]) {
      expect(build(new QueryClient(), "company", { ...payload, action: "issue.updated", notificationDetails: details }, viewer)).toBeNull();
    }
  });
  it("does not announce title changes", () => {
    for (const details of [{ titleChanged: true }, { title: "Renamed task" }]) {
      expect(build(new QueryClient(), "company", { ...payload, action: "issue.updated", notificationDetails: details }, viewer)).toBeNull();
    }
    const toast = build(new QueryClient(), "company", { ...payload, action: "issue.updated", notificationDetails: { titleChanged: true, priority: "high" } }, viewer);
    expect(toast?.body).toBe("Alex Example set priority to high");
  });
  it("does not fall back to raw details when the server projected an empty update", () => {
    expect(build(new QueryClient(), "company", { ...payload, action: "issue.updated", notificationDetails: {}, details: { status: "done" } }, viewer)).toBeNull();
  });
  it("keeps actor names, priority and description changes in the body", () => {
    const toast = build(new QueryClient(), "company", { ...payload, action: "issue.updated", notificationDetails: { priority: "high", descriptionChanged: true } }, viewer);
    expect(toast?.body).toBe("Alex Example set priority to high, changed the description");
  });
  it("combines a comment with its status change without repeating the task title", () => {
    const toast = build(new QueryClient(), "company", { ...payload, action: "issue.comment_added", notificationDetails: { commentId: "c", bodySnippet: "Finished the fix", status: "done", statusFrom: "in_progress" } }, viewer);
    expect(toast?.title).toBe("Alex Example");
    expect(toast?.body).toBe("Changed status from in progress to done: Finished the fix");
  });
  it("reports a projected reopen once and retains other changes and the comment", () => {
    const toast = build(new QueryClient(), "company", { ...payload, action: "issue.comment_added", notificationDetails: {
      commentId: "reopen-comment", bodySnippet: "One more fix", reopened: true, reopenedFrom: "done",
      status: "todo", statusFrom: "done", priority: "high", descriptionChanged: true,
    } }, viewer);
    expect(toast?.body).toBe("Reopened from done to to do, set priority to high, changed the description: One more fix");
    expect(toast?.body).not.toContain("changed status");
  });
  it("includes reopen context and uses a clear fallback when the comment is unavailable", () => {
    expect(build(new QueryClient(), "company", { ...payload, action: "issue.comment_added", notificationDetails: { reopened: true, reopenedFrom: "done", bodySnippet: "One more fix" } }, viewer)?.body)
      .toBe("Reopened from done: One more fix");
    expect(build(new QueryClient(), "company", { ...payload, action: "issue.comment_added" }, viewer)?.body).toBe("Commented on Fix task notifications");
    expect(build(new QueryClient(), "company", { ...payload, issueTitle: undefined, issueIdentifier: undefined, action: "issue.comment_added" }, viewer)?.body).toBe("Added a comment");
  });
  it("retains legacy comment snippets and change details", () => {
    expect(build(new QueryClient(), "company", { ...payload, action: "issue.comment_added", details: { bodySnippet: "Ready" } }, viewer)?.body).toBe("Ready");
    expect(build(new QueryClient(), "company", { ...payload, action: "issue.updated", details: { status: "blocked" } }, viewer)?.body).toBe("Alex Example changed status to blocked");
  });
  it("bounds long names and comments while retaining the actor", () => {
    const toast = build(new QueryClient(), "company", { ...payload, actorName: "Alex ".repeat(50), action: "issue.comment_added", notificationDetails: { bodySnippet: "Comment ".repeat(100) } }, viewer);
    expect(toast?.title.length).toBeLessThanOrEqual(120);
    expect(toast?.title).toMatch(/^Alex Alex/);
    expect(toast?.body?.length).toBeLessThanOrEqual(240);
    expect(toast?.body).toMatch(/^Comment/);
    expect(toast?.body).toMatch(/…$/);
  });
  it("deduplicates by comment ID rather than the task", () => {
    const make = (id: string) => build(new QueryClient(), "company", { ...payload, action: "issue.comment_added", notificationDetails: { commentId: id } }, viewer);
    expect(make("first")?.dedupeKey).not.toBe(make("second")?.dedupeKey);
  });
  it.each(["issue.created", "issue.updated", "issue.comment_added"])("hides the viewer's own %s", (action) => {
    expect(build(new QueryClient(), "company", { ...payload, action }, { userId: "user-1", agentId: null })).toBeNull();
  });
  it("hides an agent's own action", () => {
    expect(build(new QueryClient(), "company", { ...payload, actorType: "agent", actorId: "agent-1" }, { userId: null, agentId: "agent-1" })).toBeNull();
  });
  it("uses the real name and photo with an empty directory cache", () => {
    expect(build(new QueryClient(), "company", payload, viewer)?.actor).toMatchObject({ type: "user", name: "Alex Example", image: "/alex.png" });
  });
  it("uses the agent's custom avatar with an empty agent cache", () => {
    const appearance = { schemaVersion: 1, characterVersion: "cap-v1", paletteId: "bubblegum-sky", customAvatarAssetId: "11111111-1111-4111-8111-111111111111" };
    const toast = build(new QueryClient(), "company", { ...payload, actorType: "agent", actorId: "agent-1", actorName: "Coder", actorAppearance: appearance }, viewer);
    expect(toast?.body).toBe("Coder created the task");
    expect(toast?.actor?.appearance).toEqual(appearance);
  });
  it("keeps system activity distinct from people and explains the change", () => {
    const toast = build(new QueryClient(), "company", { ...payload, action: "issue.updated", actorType: "system", actorName: undefined, notificationDetails: { status: "blocked" } }, viewer);
    expect(toast?.title).toBe("Fix task notifications");
    expect(toast?.body).toBe("System changed status to blocked");
    expect(toast?.actor).toBeUndefined();
  });
  it("shows the agent name and top-right avatar for fast-response comments", () => {
    const appearance = { schemaVersion: 1, characterVersion: "cap-v1", paletteId: "bubblegum-sky" };
    const toast = build(new QueryClient(), "company", {
      ...payload,
      action: "issue.comment_added",
      actorType: "agent",
      actorId: "agent-1",
      actorName: "Coder",
      actorAppearance: appearance,
      notificationDetails: {
        commentId: "comment-fr",
        bodySnippet: "I'll check where the toast screenshots are.",
        origin: "fast_response",
      },
    }, viewer);
    expect(toast).toMatchObject({
      title: "Coder",
      body: "I'll check where the toast screenshots are.",
      actor: { type: "agent", id: "agent-1", name: "Coder", appearance },
      actorPosition: "top-right",
    });

    const regular = build(new QueryClient(), "company", {
      ...payload,
      action: "issue.comment_added",
      actorType: "agent",
      actorId: "agent-1",
      actorName: "Coder",
      actorAppearance: appearance,
      notificationDetails: { commentId: "comment-regular", bodySnippet: "Done." },
    }, viewer);
    expect(regular?.actorPosition).toBeUndefined();

    const concierge = build(new QueryClient(), "company", {
      ...payload,
      action: "issue.comment_added",
      actorType: "system",
      actorId: "paperclip-fast-response",
      actorName: undefined,
      notificationDetails: {
        commentId: "comment-concierge",
        bodySnippet: "Concierge acknowledgement.",
        origin: "fast_response",
      },
    }, viewer);
    expect(concierge).toMatchObject({
      title: "System",
      body: "Concierge acknowledgement.",
    });
    expect(concierge?.actor).toBeUndefined();
    expect(concierge?.actorPosition).toBeUndefined();
  });
});

describe("task-list fan-out guards in LiveUpdatesProvider", () => {
  const companyId = "company-1";
  const actor = { userId: "viewer", agentId: null };
  const gate = () => ({ cooldownHits: new Map<string, number[]>(), suppressUntil: 0, observedRunOutcomes: new Set<string>() });

  it("keeps labels out of issue activity invalidations and refreshes them on label events", () => {
    const client = new QueryClient();
    const labelsKey = queryKeys.issues.labels(companyId);
    const mineKey = queryKeys.issues.listMineByMe(companyId);
    client.setQueryData(labelsKey, [{ id: "lbl-1", name: "bug" }]);
    client.setQueryData(mineKey, []);

    __liveUpdatesTestUtils.invalidateActivityQueries(
      client,
      companyId,
      { entityType: "issue", entityId: "issue-1", action: "issue.comment_added", actorType: "agent", actorId: "agent-1" },
      actor,
    );
    expect(client.getQueryState(labelsKey)?.isInvalidated).toBe(false);
    expect(client.getQueryState(mineKey)?.isInvalidated).toBe(true);

    __liveUpdatesTestUtils.invalidateActivityQueries(
      client,
      companyId,
      { entityType: "label", entityId: "lbl-2", action: "label.created", actorType: "user", actorId: "user-2" },
      actor,
    );
    expect(client.getQueryState(labelsKey)?.isInvalidated).toBe(true);
    client.clear();
  });

  it("only refreshes onboardingFirstTask when an unfinished onboarding task is cached or a task is created on empty cache", () => {
    const client = new QueryClient();
    const key = queryKeys.issues.onboardingFirstTask(companyId);

    // Completed onboarding -> routine issue updates must not refetch it.
    client.setQueryData(key, [{ id: "t-1", originKind: ONBOARDING_FIRST_TASK_ORIGIN_KIND, status: "done" }]);
    __liveUpdatesTestUtils.invalidateActivityQueries(
      client,
      companyId,
      { entityType: "issue", entityId: "t-2", action: "issue.updated", actorType: "agent", actorId: "agent-1" },
      actor,
    );
    expect(client.getQueryState(key)?.isInvalidated).toBe(false);

    // Empty cache -> ignores comment/update, refreshes on issue.created.
    client.setQueryData(key, []);
    __liveUpdatesTestUtils.invalidateActivityQueries(
      client,
      companyId,
      { entityType: "issue", entityId: "t-2", action: "issue.comment_added", actorType: "agent", actorId: "agent-1" },
      actor,
    );
    expect(client.getQueryState(key)?.isInvalidated).toBe(false);
    __liveUpdatesTestUtils.invalidateActivityQueries(
      client,
      companyId,
      { entityType: "issue", entityId: "t-3", action: "issue.created", actorType: "user", actorId: "user-1" },
      actor,
    );
    expect(client.getQueryState(key)?.isInvalidated).toBe(true);

    // Active onboarding task -> issue.updated invalidates so AnnouncementWell unlocks without reload.
    client.setQueryData(key, [{ id: "t-1", originKind: ONBOARDING_FIRST_TASK_ORIGIN_KIND, status: "in_progress" }]);
    __liveUpdatesTestUtils.invalidateActivityQueries(
      client,
      companyId,
      { entityType: "issue", entityId: "t-1", action: "issue.updated", actorType: "agent", actorId: "agent-1" },
      actor,
    );
    expect(client.getQueryState(key)?.isInvalidated).toBe(true);
    client.clear();
  });

  it("keeps visible-row-details out of routine issue/run ticks and invalidates it for visible terminal runs and diagnostic actions", () => {
    const client = new QueryClient();
    const rowDetailsKey = [...queryKeys.issues.list(companyId), "visible-row-details", ["task-1", "task-2"]] as const;
    client.setQueryData(rowDetailsKey, []);

    // Routine issue comment does not force a full 25-row refetch (delta hydration handles updatedAt bumps).
    __liveUpdatesTestUtils.invalidateActivityQueries(
      client,
      companyId,
      { entityType: "issue", entityId: "task-1", action: "issue.comment_added", actorType: "agent", actorId: "agent-1" },
      actor,
    );
    expect(client.getQueryState(rowDetailsKey)?.isInvalidated).toBe(false);

    // Non-visible task terminal run status does not invalidate the visible rows.
    __liveUpdatesTestUtils.handleLiveEvent(
      client,
      companyId,
      "/issues?view=mine",
      { id: 1, companyId, type: "heartbeat.run.status", createdAt: "2026-11-09T00:00:00.000Z", payload: { runId: "r1", agentId: "a1", issueId: "task-99", status: "failed" } } as never,
      () => null,
      gate(),
      actor,
    );
    expect(client.getQueryState(rowDetailsKey)?.isInvalidated).toBe(false);

    // Visible task terminal run status invalidates visible-row-details so interruption/retry badges update.
    __liveUpdatesTestUtils.handleLiveEvent(
      client,
      companyId,
      "/issues?view=mine",
      { id: 2, companyId, type: "heartbeat.run.status", createdAt: "2026-11-09T00:00:00.000Z", payload: { runId: "r2", agentId: "a1", issueId: "task-2", status: "failed" } } as never,
      () => null,
      gate(),
      actor,
    );
    expect(client.getQueryState(rowDetailsKey)?.isInvalidated).toBe(true);

    // Reset and verify recovery, handoff, reviewer, and blocker/relation server actions invalidate visible rows.
    for (const action of [
      "issue.recovery_action_resolved",
      "issue.execution_recovery_settled",
      "issue.successful_run_handoff_resolved",
      "issue.reviewers_updated",
      "issue.approval_linked",
      "issue.monitor_scheduled",
      "issue.review_path_recovery_started",
      "issue.workspace_recovery_started",
      "issue.monitor_recovery_started",
      "issue.blockers_updated",
      "issue.blockers.updated",
      "issue.blockers_resolved_wake_emitted",
      "issue.relations.updated",
    ]) {
      client.setQueryData(rowDetailsKey, []);
      __liveUpdatesTestUtils.invalidateActivityQueries(
        client,
        companyId,
        { entityType: "issue", entityId: "task-1", action, actorType: "user", actorId: "viewer" },
        actor,
      );
      expect(client.getQueryState(rowDetailsKey)?.isInvalidated, action).toBe(true);
    }
    client.clear();
  });

  it("patches agent.status directly into the cached agents list without refetching it, falling back when unknown", () => {
    const client = new QueryClient();
    const listKey = queryKeys.agents.list(companyId);
    const detailKey = queryKeys.agents.detail("agent-1");
    const initial = [{ id: "agent-1", name: "Coder", status: "idle" }];
    client.setQueryData(listKey, initial);
    client.setQueryData(detailKey, initial[0]);

    __liveUpdatesTestUtils.handleLiveEvent(
      client,
      companyId,
      "/issues?view=mine",
      { id: 10, companyId, type: "agent.status", createdAt: "2026-11-09T00:00:00.000Z", payload: { agentId: "agent-1", status: "running" } } as never,
      () => null,
      gate(),
      actor,
    );
    expect(client.getQueryData<Array<{ id: string; status: string }>>(listKey)?.[0]?.status).toBe("running");
    expect(client.getQueryState(listKey)?.isInvalidated).toBe(false);
    expect(client.getQueryState(detailKey)?.isInvalidated).toBe(true);

    // Unknown agent falls back to invalidating the list so the roster discovers it.
    __liveUpdatesTestUtils.handleLiveEvent(
      client,
      companyId,
      "/issues?view=mine",
      { id: 11, companyId, type: "agent.status", createdAt: "2026-11-09T00:00:00.000Z", payload: { agentId: "agent-new", status: "running" } } as never,
      () => null,
      gate(),
      actor,
    );
    expect(client.getQueryState(listKey)?.isInvalidated).toBe(true);
    client.clear();
  });

  it("skips static and derived reads on initial healthy socket open while preserving live task reconciliation", () => {
    const check = __liveUpdatesTestUtils.shouldReconcileOnInitialHealthyOpen;
    expect(check(companyId, { queryKey: queryKeys.issues.labels(companyId), state: { data: [] } })).toBe(false);
    expect(check(companyId, { queryKey: [...queryKeys.issues.list(companyId), "visible-row-details", ["t-1"]], state: { data: [] } })).toBe(false);
    expect(check(companyId, { queryKey: queryKeys.issues.starPromptDone(companyId), state: { data: [] } })).toBe(false);
    expect(check(companyId, { queryKey: queryKeys.access.companyUserDirectory(companyId), state: { data: { users: [] } } })).toBe(false);
    expect(check(companyId, { queryKey: queryKeys.cloud.stacks, state: { data: { stacks: [] } } })).toBe(false);
    expect(check(companyId, { queryKey: queryKeys.issues.onboardingFirstTask(companyId), state: { data: [] } })).toBe(false);
    expect(check(companyId, {
      queryKey: queryKeys.issues.onboardingFirstTask(companyId),
      state: { data: [{ id: "t-1", originKind: ONBOARDING_FIRST_TASK_ORIGIN_KIND, status: "in_progress" }] },
    })).toBe(true);
    // Stale/uncached live company queries still reconcile so messages saved during socket setup are never missed.
    expect(check(companyId, { queryKey: queryKeys.issues.listMineByMe(companyId), state: { data: [] } })).toBe(true);
    expect(check(companyId, { queryKey: queryKeys.issues.summaries(companyId), state: { data: [] } })).toBe(true);
    expect(check(companyId, { queryKey: queryKeys.agents.list(companyId), state: { data: [] } })).toBe(true);
    expect(check(companyId, { queryKey: queryKeys.attention(companyId), state: { data: {} } })).toBe(true);

    // Freshly fetched boot reads (within 10s, not restored-only) and in-flight reads do not double-fire 1s after mount.
    const openAt = 100_000;
    const fresh = { data: [], dataUpdatedAt: openAt - 500, fetchStatus: "idle" };
    for (const key of [
      queryKeys.issues.listMineByMe(companyId),
      queryKeys.issues.summaries(companyId),
      queryKeys.agents.list(companyId),
      queryKeys.liveRuns(companyId),
      [...queryKeys.attention(companyId), "viewer", "summary"] as const,
      queryKeys.access.currentBoardAccess,
      [...queryKeys.access.currentBoardAccess, "viewer"] as const,
      queryKeys.companies.list("viewer"),
      queryKeys.primaryAgent.mine(companyId, "viewer"),
      queryKeys.cloudInference.status(companyId),
      queryKeys.resourceMemberships.mine(companyId),
      queryKeys.projects.list(companyId),
      queryKeys.approvals.list(companyId),
      queryKeys.access.joinRequests(companyId),
      queryKeys.inboxDismissals(companyId),
      queryKeys.recentTasks.all(companyId),
      queryKeys.tools.effectiveProfilesForAgent(companyId, "agent-1"),
      queryKeys.tools.connections(companyId),
      queryKeys.tools.applications(companyId),
      queryKeys.tools.connection("conn-1"),
      queryKeys.tools.gateways(companyId),
      queryKeys.issues.liveRuns("task-1"),
      queryKeys.issues.activeRun("task-1"),
      [...queryKeys.agents.detail("agent-1"), companyId] as const,
      queryKeys.pluginChatEmbeds.list("task-1"),
      [...queryKeys.attention(companyId), "coordinator", "viewer", "mine"] as const,
      [...queryKeys.attention(companyId), "history", "recent", "mine"] as const,
    ]) {
      expect(check(companyId, { queryKey: key, state: fresh }, { now: openAt, isRestoredSavedRead: false, onAttentionSurface: false }), JSON.stringify(key)).toBe(false);
    }
    expect(check(companyId, { queryKey: [...queryKeys.attention(companyId), "coordinator", "viewer", "mine"], state: fresh }, { now: openAt, isRestoredSavedRead: false, onAttentionSurface: true })).toBe(true);
    expect(check(companyId, { queryKey: [...queryKeys.attention(companyId), "history", "recent", "mine"], state: fresh }, { now: openAt, isRestoredSavedRead: false, onAttentionSurface: true })).toBe(true);
    expect(check(companyId, { queryKey: queryKeys.issues.detail("task-1"), state: { data: {}, dataUpdatedAt: openAt - 500, fetchStatus: "fetching" } }, { now: openAt })).toBe(false);

    // Per-entity detail queries (read-before-subscribe gap), restored-only saved reads, and stale boot reads (>10s) still reconcile on initial healthy open.
    expect(check(companyId, { queryKey: queryKeys.issues.detail("task-1"), state: { data: {}, dataUpdatedAt: openAt - 500, fetchStatus: "idle" } }, { now: openAt, isRestoredSavedRead: false })).toBe(true);
    expect(check(companyId, { queryKey: queryKeys.issues.detail("task-1"), state: { data: {}, dataUpdatedAt: openAt - 500, fetchStatus: "idle" } }, { now: openAt, isRestoredSavedRead: true })).toBe(true);
    expect(check(companyId, { queryKey: queryKeys.issues.detail("task-1"), state: { data: {}, dataUpdatedAt: openAt - 12_000, fetchStatus: "idle" } }, { now: openAt, isRestoredSavedRead: false })).toBe(true);
    expect(check(companyId, { queryKey: queryKeys.issues.listMineByMe(companyId), state: fresh }, { now: openAt, isRestoredSavedRead: true })).toBe(true);
    expect(check(companyId, { queryKey: [...queryKeys.access.currentBoardAccess, "viewer"], state: fresh }, { now: openAt, isRestoredSavedRead: true })).toBe(true);
    expect(check(companyId, { queryKey: queryKeys.companies.list("viewer"), state: fresh }, { now: openAt, isRestoredSavedRead: true })).toBe(true);
    expect(check(companyId, { queryKey: queryKeys.primaryAgent.mine(companyId, "viewer"), state: { data: {}, dataUpdatedAt: openAt - 12_000, fetchStatus: "idle" } }, { now: openAt, isRestoredSavedRead: false })).toBe(true);
    expect(check(companyId, { queryKey: queryKeys.cloudInference.status(companyId), state: { data: {}, dataUpdatedAt: openAt - 12_000, fetchStatus: "idle" } }, { now: openAt, isRestoredSavedRead: false })).toBe(true);
    expect(check(companyId, { queryKey: queryKeys.tools.effectiveProfilesForAgent(companyId, "agent-1"), state: { data: {}, dataUpdatedAt: openAt - 12_000, fetchStatus: "idle" } }, { now: openAt, isRestoredSavedRead: false })).toBe(true);
    expect(check(companyId, { queryKey: queryKeys.issues.listMineByMe(companyId), state: { data: [], dataUpdatedAt: openAt - 12_000, fetchStatus: "idle" } }, { now: openAt, isRestoredSavedRead: false })).toBe(true);
    expect(check(companyId, { queryKey: [...queryKeys.attention(companyId), "coordinator", "viewer", "mine"], state: { data: [], dataUpdatedAt: openAt - 12_000, fetchStatus: "idle" } }, { now: openAt, isRestoredSavedRead: false, onAttentionSurface: true })).toBe(true);
  });

  it("classifies attention surfaces, inbox/mine locations, and direct attention live events accurately", () => {
    const { isAttentionSurfaceLocation, isDirectAttentionLiveEvent, isInboxMineLocation } = __liveUpdatesTestUtils;
    expect(isAttentionSurfaceLocation("/DEMO/decisions", "")).toBe(true);
    expect(isAttentionSurfaceLocation("/DEMO/decisions/queues/ops", "")).toBe(true);
    expect(isAttentionSurfaceLocation("/decisions", "")).toBe(true);
    expect(isAttentionSurfaceLocation("/DEMO/issues", "?view=needs_attention")).toBe(true);
    expect(isAttentionSurfaceLocation("/DEMO/issues", "?view=mine")).toBe(false);
    expect(isAttentionSurfaceLocation("/DEMO/chats", "")).toBe(false);

    expect(isInboxMineLocation("/DEMO/issues", "?view=mine")).toBe(true);
    expect(isInboxMineLocation("/DEMO/issues", "")).toBe(false);
    expect(isInboxMineLocation("/DEMO/inbox/mine", "")).toBe(true);
    expect(isInboxMineLocation("/DEMO/issues", "?view=all")).toBe(false);
    expect(isInboxMineLocation("/DEMO/decisions", "")).toBe(false);

    // Current user's own attention mutations (resolving/claiming/dismissing/snoozing) bypass the off-surface calm lane.
    expect(isDirectAttentionLiveEvent({ type: "activity.logged", payload: { entityType: "issue", action: "attention.claimed", actorType: "user", actorId: "viewer" } }, actor)).toBe(true);
    expect(isDirectAttentionLiveEvent({ type: "activity.logged", payload: { entityType: "issue", action: "attention.transferred", actorType: "user", actorId: "viewer" } }, actor)).toBe(true);
    expect(isDirectAttentionLiveEvent({ type: "activity.logged", payload: { entityType: "issue", action: "issue.thread_interaction_answered", actorType: "user", actorId: "viewer" } }, actor)).toBe(true);
    expect(isDirectAttentionLiveEvent({ type: "activity.logged", payload: { entityType: "company", action: "inbox.dismissed", actorType: "user", actorId: "viewer" } }, actor)).toBe(true);
    expect(isDirectAttentionLiveEvent({ type: "activity.logged", payload: { entityType: "decision", action: "decision.decided", actorType: "system", actorId: "decision-executor", details: { decidedByUserId: "viewer" } } }, actor)).toBe(true);
    // Authenticated sockets strip actorType/actorId on non-issue board resolution actions.
    expect(isDirectAttentionLiveEvent({ type: "activity.logged", payload: { entityType: "company", action: "inbox.dismissed" } }, actor)).toBe(true);
    expect(isDirectAttentionLiveEvent({ type: "activity.logged", payload: { entityType: "company", action: "inbox.snoozed" } }, actor)).toBe(true);
    expect(isDirectAttentionLiveEvent({ type: "activity.logged", payload: { entityType: "approval", action: "approval.approved" } }, actor)).toBe(true);
    expect(isDirectAttentionLiveEvent({ type: "activity.logged", payload: { entityType: "decision", action: "decision.decided" } }, actor)).toBe(true);

    // Background agent/system/other-user attention churn stays on the 45s calm lane while off /decisions.
    expect(isDirectAttentionLiveEvent({ type: "activity.logged", payload: { entityType: "approval", action: "approval.created", actorType: "agent", actorId: "agent-1" } }, actor)).toBe(false);
    expect(isDirectAttentionLiveEvent({ type: "activity.logged", payload: { entityType: "approval", action: "approval.created" } }, actor)).toBe(false);
    expect(isDirectAttentionLiveEvent({ type: "activity.logged", payload: { entityType: "join_request", action: "join_request.created" } }, actor)).toBe(false);
    expect(isDirectAttentionLiveEvent({ type: "activity.logged", payload: { entityType: "decision", action: "decision.created" } }, actor)).toBe(false);
    expect(isDirectAttentionLiveEvent({ type: "activity.logged", payload: { entityType: "decision", action: "decision.effect_succeeded" } }, actor)).toBe(false);
    expect(isDirectAttentionLiveEvent({ type: "activity.logged", payload: { entityType: "budget_incident", action: "budget.hard_threshold_crossed" } }, actor)).toBe(false);
    expect(isDirectAttentionLiveEvent({ type: "activity.logged", payload: { entityType: "issue", action: "issue.status_decision_recorded", actorType: "system", actorId: "native-status-committer" } }, actor)).toBe(false);
    expect(isDirectAttentionLiveEvent({ type: "activity.logged", payload: { entityType: "issue", action: "issue.thread_interaction_created", actorType: "agent", actorId: "agent-1" } }, actor)).toBe(false);
    expect(isDirectAttentionLiveEvent({ type: "activity.logged", payload: { entityType: "issue", action: "issue.thread_interaction_resolved", actorType: "system", actorId: "system" } }, actor)).toBe(false);
    expect(isDirectAttentionLiveEvent({ type: "activity.logged", payload: { entityType: "issue", action: "issue.thread_interaction_accepted", actorType: "agent", actorId: "agent-1" } }, actor)).toBe(false);
    expect(isDirectAttentionLiveEvent({ type: "activity.logged", payload: { entityType: "issue", action: "attention.claimed", actorType: "user", actorId: "other-user" } }, actor)).toBe(false);
    expect(isDirectAttentionLiveEvent({ type: "activity.logged", payload: { entityType: "issue", action: "issue.recovery_action_resolved", actorType: "system", actorId: "recovery" } }, actor)).toBe(false);
    expect(isDirectAttentionLiveEvent({ type: "activity.logged", payload: { entityType: "issue", action: "issue.comment_added", actorType: "agent", actorId: "agent-1" } }, actor)).toBe(false);
    expect(isDirectAttentionLiveEvent({ type: "activity.logged", payload: { entityType: "issue", action: "issue.updated", actorType: "agent", actorId: "agent-1" } }, actor)).toBe(false);
    expect(isDirectAttentionLiveEvent({ type: "heartbeat.run.status", payload: { runId: "r-1", status: "running" } }, actor)).toBe(false);
  });

  it("classifies inbox/mine activity and heartbeat refresh urgency accurately across tracked, user-relevant, calm, and unrelated events", () => {
    const client = new QueryClient();
    const { classifyInboxMineActivityRefresh, classifyInboxMineHeartbeatRefresh } = __liveUpdatesTestUtils;
    const contextKey = [...queryKeys.issues.list(companyId), "mine-context", "viewer"] as const;

    // Without a cached snapshot, fall back to regular ambient refresh.
    expect(classifyInboxMineActivityRefresh(client, companyId, {
      entityType: "issue", entityId: "other-1", action: "issue.comment_added", actorType: "agent", actorId: "agent-1", recentSubtaskParentIds: [],
    }, actor, { toastEligible: false })).toBe("ambient");

    client.setQueryData(contextKey, {
      userId: "viewer",
      issues: [{ id: "mine-1", identifier: "DEMO-1", interruption: null }],
      contextIssues: [{ id: "ctx-parent", identifier: "DEMO-0" }],
      failureRuns: [{ id: "fail-1", agentId: "agent-failed", issueId: "fail-issue" }],
      failureIssueIds: ["fail-issue"],
    });

    // Tracked Mine tasks, context issues, failure issues, Mine subtasks, own activity, toastEligible: true, and explicit viewer details refresh on ambient.
    expect(classifyInboxMineActivityRefresh(client, companyId, {
      entityType: "issue", entityId: "mine-1", action: "issue.comment_added", actorType: "agent", actorId: "agent-1", recentSubtaskParentIds: [],
    }, actor, { toastEligible: false })).toBe("ambient");
    expect(classifyInboxMineActivityRefresh(client, companyId, {
      entityType: "issue", entityId: "ctx-parent", action: "issue.updated", actorType: "agent", actorId: "agent-1", recentSubtaskParentIds: [],
    }, actor, { toastEligible: false })).toBe("ambient");
    expect(classifyInboxMineActivityRefresh(client, companyId, {
      entityType: "issue", entityId: "child-1", action: "issue.updated", actorType: "agent", actorId: "agent-1", recentSubtaskParentIds: ["mine-1"],
    }, actor, { toastEligible: false })).toBe("ambient");
    expect(classifyInboxMineActivityRefresh(client, companyId, {
      entityType: "issue", entityId: "new-task", action: "issue.created", actorType: "user", actorId: "viewer", recentSubtaskParentIds: [],
    }, actor, { toastEligible: false })).toBe("ambient");
    expect(classifyInboxMineActivityRefresh(client, companyId, {
      entityType: "issue", entityId: "mentioned-task", action: "issue.comment_added", actorType: "agent", actorId: "agent-1", recentSubtaskParentIds: [],
    }, actor, { toastEligible: true })).toBe("ambient");
    expect(classifyInboxMineActivityRefresh(client, companyId, {
      entityType: "issue", entityId: "assigned-task", action: "issue.updated", actorType: "user", actorId: "other", details: { assigneeUserId: "viewer" }, recentSubtaskParentIds: [],
    }, actor)).toBe("ambient");

    // Provably unrelated high-frequency background company activity skips inbox/mine completely.
    for (const action of [
      "issue.created",
      "issue.updated",
      "issue.comment_added",
      "issue.checked_out",
      "issue.released",
      "issue.document_updated",
      "issue.thread_interaction_resolved",
      "board.comment.posted",
    ]) {
      expect(classifyInboxMineActivityRefresh(client, companyId, {
        entityType: "issue", entityId: "unrelated-task", action, actorType: "agent", actorId: "agent-1", recentSubtaskParentIds: [],
      }, actor, { toastEligible: false }), action).toBe("none");
    }

    // Untracked events that could still add a pending interaction/assignment when details are stripped
    // (or server participation / unlisted / unknown actions) fail safe to the 60s calm lane.
    for (const action of [
      "issue.thread_interaction_created",
      "issue.thread_interaction_answered",
      "issue.thread_interaction_accepted",
      "issue.thread_interaction_rejected",
      "issue.thread_interaction_item_verdicts_submitted",
      "issue.status_decision_recorded",
      "board.task.assigned",
      "board.task.completed",
      "issue.reviewers_updated",
      "issue.future_custom_action",
    ]) {
      expect(classifyInboxMineActivityRefresh(client, companyId, {
        entityType: "issue", entityId: "unrelated-task", action, actorType: "agent", actorId: "agent-1", recentSubtaskParentIds: [],
      }, actor, { toastEligible: false }), action).toBe("calm");
    }
    // Missing toastEligible / recentSubtaskParentIds on untracked update falls back calmly instead of hammering every 10s.
    expect(classifyInboxMineActivityRefresh(client, companyId, {
      entityType: "issue", entityId: "unrelated-task", action: "issue.updated", actorType: "agent", actorId: "agent-1", recentSubtaskParentIds: [],
    }, actor)).toBe("calm");
    expect(classifyInboxMineActivityRefresh(client, companyId, {
      entityType: "issue", entityId: "unrelated-task", action: "issue.comment_added", actorType: "agent", actorId: "agent-1",
    }, actor, { toastEligible: false })).toBe("calm");

    // Heartbeat urgency: unrelated failed/timed_out/scheduled_retry with toastEligible: false space calmly;
    // cancelled/queued/interrupted skip; relevant runs stay ambient.
    expect(classifyInboxMineHeartbeatRefresh(client, companyId, {
      status: "failed", agentId: "agent-other", issueId: "unrelated-task", recentSubtaskParentIds: [],
    }, "heartbeat.run.status", { toastEligible: false })).toBe("calm");
    expect(classifyInboxMineHeartbeatRefresh(client, companyId, {
      status: "timed_out", agentId: "agent-other", issueId: "unrelated-task", recentSubtaskParentIds: [],
    }, "heartbeat.run.status", { toastEligible: false })).toBe("calm");
    expect(classifyInboxMineHeartbeatRefresh(client, companyId, {
      status: "scheduled_retry", agentId: "agent-other", issueId: "unrelated-task", recentSubtaskParentIds: [],
    }, "heartbeat.run.status", { toastEligible: false })).toBe("calm");
    expect(classifyInboxMineHeartbeatRefresh(client, companyId, {
      status: "cancelled", agentId: "agent-other", issueId: "unrelated-task", recentSubtaskParentIds: [],
    }, "heartbeat.run.status", { toastEligible: false })).toBe("none");
    expect(classifyInboxMineHeartbeatRefresh(client, companyId, {
      status: "queued", agentId: "agent-other", issueId: "unrelated-task", recentSubtaskParentIds: [],
    }, "heartbeat.run.status", { toastEligible: false })).toBe("none");
    expect(classifyInboxMineHeartbeatRefresh(client, companyId, {
      status: "interrupted", agentId: "agent-other", issueId: "unrelated-task", recentSubtaskParentIds: [],
    }, "heartbeat.run.status", { toastEligible: false })).toBe("none");
    expect(classifyInboxMineHeartbeatRefresh(client, companyId, {
      status: "failed", agentId: "agent-other", issueId: "mine-1", recentSubtaskParentIds: [],
    }, "heartbeat.run.status", { toastEligible: false })).toBe("ambient");
    expect(classifyInboxMineHeartbeatRefresh(client, companyId, {
      status: "failed", agentId: "agent-other", issueId: "other-assigned", recentSubtaskParentIds: [],
    }, "heartbeat.run.status", { toastEligible: true })).toBe("ambient");
    expect(classifyInboxMineHeartbeatRefresh(client, companyId, {
      status: "failed", agentId: "agent-other", issueId: null, recentSubtaskParentIds: [],
    }, "heartbeat.run.status", { toastEligible: false })).toBe("ambient");

    // Off-surface calm interaction activity must not cancel in-flight attention queries while still cancelling interaction views.
    const cancelSpy = vi.spyOn(client, "cancelQueries");
    __liveUpdatesTestUtils.invalidateActivityQueries(
      client,
      companyId,
      { entityType: "issue", entityId: "unrelated-task", action: "issue.thread_interaction_created", actorType: "agent", actorId: "agent-1", recentSubtaskParentIds: [] },
      actor,
      { calmAttention: true, toastEligible: false },
    );
    expect(cancelSpy).not.toHaveBeenCalledWith({ queryKey: queryKeys.attention(companyId) });
    expect(cancelSpy).toHaveBeenCalledWith({ queryKey: ["issues", "interactions"] });
    client.clear();
  });

  it("tracks cached paginated older Mine pages and falls back to calm when Mine pages are truncated", () => {
    const client = new QueryClient();
    const { classifyInboxMineActivityRefresh, classifyInboxMineHeartbeatRefresh } = __liveUpdatesTestUtils;
    const contextKey = [...queryKeys.issues.list(companyId), "mine-context", "viewer"] as const;
    const baseMineKey = queryKeys.issues.listMineByMeIndex(companyId, "viewer", 100);

    const fullPageOne = Array.from({ length: 100 }, (_, i) => ({
      id: `mine-p1-${i}`,
      identifier: `DEMO-${i + 1}`,
      interruption: null,
    }));
    client.setQueryData(contextKey, {
      userId: "viewer",
      issues: fullPageOne,
      contextIssues: [],
      failureRuns: [],
      failureIssueIds: [],
    });

    // Truncated at page 1 (100 rows, no older pages loaded yet):
    // Non-toast actions and non-toast-covered run transitions on untracked tasks fall back to "calm"
    // so an uncached task (#101+) jumping onto page 1 still refreshes within 60s.
    expect(classifyInboxMineActivityRefresh(client, companyId, {
      entityType: "issue", entityId: "uncached-older-task", action: "issue.checked_out", actorType: "agent", actorId: "agent-1", recentSubtaskParentIds: [],
    }, actor, { toastEligible: false })).toBe("calm");
    expect(classifyInboxMineActivityRefresh(client, companyId, {
      entityType: "issue", entityId: "uncached-older-task", action: "issue.thread_interaction_resolved", actorType: "user", actorId: "other-user", recentSubtaskParentIds: [],
    }, actor, { toastEligible: false })).toBe("calm");
    expect(classifyInboxMineHeartbeatRefresh(client, companyId, {
      status: "succeeded", agentId: "agent-1", issueId: "uncached-older-task", recentSubtaskParentIds: [],
    }, "heartbeat.run.status", { toastEligible: false })).toBe("calm");
    expect(classifyInboxMineHeartbeatRefresh(client, companyId, {
      status: "scheduled_retry", agentId: "agent-1", issueId: "uncached-older-task", recentSubtaskParentIds: [],
    }, "heartbeat.run.status", { toastEligible: false })).toBe("calm");
    // Server-DB-authoritative toastEligible: false on create/update/comment/cancelled stays "none" even when truncated.
    expect(classifyInboxMineActivityRefresh(client, companyId, {
      entityType: "issue", entityId: "unrelated-task", action: "issue.comment_added", actorType: "agent", actorId: "agent-1", recentSubtaskParentIds: [],
    }, actor, { toastEligible: false })).toBe("none");
    expect(classifyInboxMineHeartbeatRefresh(client, companyId, {
      status: "cancelled", agentId: "agent-1", issueId: "unrelated-task", recentSubtaskParentIds: [],
    }, "heartbeat.run.status", { toastEligible: false })).toBe("none");

    // Once page 2 is loaded (partial final page of 12 rows -> entire Mine set is cached):
    client.setQueryData(issueListOlderPageKey(baseMineKey, 100), [
      { id: "mine-p2-0", identifier: "DEMO-101", interruption: null },
      { id: "mine-p2-interrupted", identifier: "DEMO-102", interruption: { state: "stopped" } },
    ]);

    // Events on cached older-page tasks (and their subtasks) refresh promptly on "ambient".
    expect(classifyInboxMineActivityRefresh(client, companyId, {
      entityType: "issue", entityId: "mine-p2-0", action: "issue.checked_out", actorType: "agent", actorId: "agent-1", recentSubtaskParentIds: [],
    }, actor, { toastEligible: false })).toBe("ambient");
    expect(classifyInboxMineActivityRefresh(client, companyId, {
      entityType: "issue", entityId: "mine-p2-0", action: "issue.thread_interaction_resolved", actorType: "user", actorId: "other-user", recentSubtaskParentIds: [],
    }, actor, { toastEligible: false })).toBe("ambient");
    expect(classifyInboxMineActivityRefresh(client, companyId, {
      entityType: "issue", entityId: "subtask-of-p2", action: "issue.checked_out", actorType: "agent", actorId: "agent-1", recentSubtaskParentIds: ["mine-p2-0"],
    }, actor, { toastEligible: false })).toBe("ambient");
    expect(classifyInboxMineHeartbeatRefresh(client, companyId, {
      status: "running", agentId: "agent-1", issueId: "mine-p2-interrupted", recentSubtaskParentIds: [],
    }, "heartbeat.run.status", { toastEligible: false })).toBe("ambient");
    expect(classifyInboxMineHeartbeatRefresh(client, companyId, {
      status: "succeeded", agentId: "agent-1", issueId: "mine-p2-0", recentSubtaskParentIds: [],
    }, "heartbeat.run.status", { toastEligible: false })).toBe("ambient");

    // Because the last loaded older page has <100 rows, all Mine tasks are cached and unrelated non-participation events skip ("none").
    expect(classifyInboxMineActivityRefresh(client, companyId, {
      entityType: "issue", entityId: "truly-unrelated", action: "issue.checked_out", actorType: "agent", actorId: "agent-1", recentSubtaskParentIds: [],
    }, actor, { toastEligible: false })).toBe("none");
    expect(classifyInboxMineHeartbeatRefresh(client, companyId, {
      status: "succeeded", agentId: "agent-1", issueId: "truly-unrelated", recentSubtaskParentIds: [],
    }, "heartbeat.run.status", { toastEligible: false })).toBe("none");
    client.clear();
  });

  it("skips cascading refetches on coalesced heartbeat.run.queued and unchanged active running ticks", () => {
    const client = new QueryClient();
    const liveRunsKey = queryKeys.liveRuns(companyId);
    const mineContextKey = [...queryKeys.issues.list(companyId), "mine-context", "viewer"] as const;
    const mineKey = [...queryKeys.issues.listMineByMe(companyId), "index", "with-routine-executions", "live-descendant-summary", 100, "viewer"] as const;
    const summariesKey = queryKeys.issues.summaryBatch(companyId, "viewer", ["task-1"]);
    const agentsKey = queryKeys.agents.list(companyId);
    const attentionKey = [...queryKeys.attention(companyId), "viewer", "summary"] as const;

    client.setQueryData(liveRunsKey, [{
      id: "run-1",
      status: "running",
      invocationSource: "assignment",
      triggerDetail: null,
      startedAt: "2026-11-09T00:00:00.000Z",
      finishedAt: null,
      createdAt: "2026-11-09T00:00:00.000Z",
      agentId: "agent-1",
      agentName: "Agent One",
      adapterType: "claude_local",
      issueId: "task-1",
    }]);
    client.setQueryData(mineContextKey, {
      userId: "viewer",
      issues: [{ id: "task-1", interruption: null }],
      contextIssues: [],
      failureRuns: [],
      failureIssueIds: [],
    });
    client.setQueryData(mineKey, [{ id: "task-1", interruption: null }]);
    client.setQueryData(summariesKey, [{ id: "task-1", title: "Task 1" }]);
    client.setQueryData(agentsKey, [{ id: "agent-1", name: "Agent One", status: "running" }]);
    client.setQueryData(attentionKey, { deskBadgeCount: 0 });

    // Coalesced server heartbeat.run.queued omits status, issueId, and recentSubtaskParentIds.
    __liveUpdatesTestUtils.handleLiveEvent(
      client,
      companyId,
      "/DEMO/issues?view=mine",
      { id: 100, companyId, type: "heartbeat.run.queued", createdAt: "2026-11-09T00:00:01.000Z", payload: { runId: "run-1", agentId: "agent-1" } } as never,
      () => null,
      gate(),
      actor,
    );
    // Redundant heartbeat.run.status with unchanged running status.
    __liveUpdatesTestUtils.handleLiveEvent(
      client,
      companyId,
      "/DEMO/issues?view=mine",
      { id: 101, companyId, type: "heartbeat.run.status", createdAt: "2026-11-09T00:00:02.000Z", payload: { runId: "run-1", agentId: "agent-1", issueId: "task-1", status: "running", recentSubtaskParentIds: [] } } as never,
      () => null,
      gate(),
      actor,
    );
    // Brand-new queued run (omitting issueId) refetches liveRuns once, NOT inbox/mine or summaries or agents.
    __liveUpdatesTestUtils.handleLiveEvent(
      client,
      companyId,
      "/DEMO/issues?view=mine",
      { id: 1015, companyId, type: "heartbeat.run.queued", createdAt: "2026-11-09T00:00:02.500Z", payload: { runId: "run-new", agentId: "agent-1" } } as never,
      () => null,
      gate(),
      actor,
    );

    expect(client.getQueryData<Array<{ id: string; status: string }>>(liveRunsKey)?.[0]?.status).toBe("running");
    expect(client.getQueryState(liveRunsKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(mineKey)?.isInvalidated).toBe(false);
    expect(client.getQueryState(summariesKey)?.isInvalidated).toBe(false);
    expect(client.getQueryState(agentsKey)?.isInvalidated).toBe(false);
    expect(client.getQueryState(attentionKey)?.isInvalidated).toBe(false);

    // Failed run still refreshes inbox/mine and removes the run from liveRuns in place.
    client.setQueryData(liveRunsKey, [{
      id: "run-1",
      status: "running",
      invocationSource: "assignment",
      triggerDetail: null,
      startedAt: "2026-11-09T00:00:00.000Z",
      finishedAt: null,
      createdAt: "2026-11-09T00:00:00.000Z",
      agentId: "agent-1",
      agentName: "Agent One",
      adapterType: "claude_local",
      issueId: "task-1",
    }]);
    __liveUpdatesTestUtils.handleLiveEvent(
      client,
      companyId,
      "/DEMO/issues?view=mine",
      { id: 102, companyId, type: "heartbeat.run.status", createdAt: "2026-11-09T00:00:03.000Z", payload: { runId: "run-1", agentId: "agent-1", issueId: "task-1", status: "failed", recentSubtaskParentIds: [] } } as never,
      () => null,
      gate(),
      actor,
    );
    expect(client.getQueryData<unknown[]>(liveRunsKey)).toEqual([]);
    expect(client.getQueryState(liveRunsKey)?.isInvalidated).toBe(false);
    expect(client.getQueryState(mineKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(agentsKey)?.isInvalidated).toBe(false);
    expect(client.getQueryState(attentionKey)?.isInvalidated).toBe(true);
    client.clear();
  });

  it("gates inbox/mine heartbeat refreshes across queued, running, succeeded, parent, and failure-run branches", () => {
    const client = new QueryClient();
    const check = __liveUpdatesTestUtils.shouldRefreshInboxMineForHeartbeat;
    const contextKey = [...queryKeys.issues.list(companyId), "mine-context", "viewer"] as const;

    // Without a cached snapshot, fall back to refreshing.
    expect(check(client, companyId, { agentId: "agent-1" }, "heartbeat.run.queued")).toBe(true);

    client.setQueryData(contextKey, {
      userId: "viewer",
      issues: [
        { id: "mine-clean", interruption: null },
        { id: "mine-interrupted", interruption: { state: "stopped" } },
      ],
      contextIssues: [{ id: "ctx-parent" }],
      failureRuns: [
        { id: "fail-1", agentId: "agent-failed", issueId: null, contextSnapshot: { issueId: "fail-ctx-issue" } },
        { id: "fail-2", agentId: "agent-failed-2", issueId: null, contextSnapshot: { taskId: "fail-task-id" } },
      ],
      failureIssueIds: ["fail-ctx-issue", "fail-task-id"],
    });

    // Server heartbeat.run.queued without issueId skips unrelated agent, refreshes failed agent.
    expect(check(client, companyId, { runId: "r-new", agentId: "agent-ok" }, "heartbeat.run.queued")).toBe(false);
    expect(check(client, companyId, { runId: "r-retry", agentId: "agent-failed" }, "heartbeat.run.queued")).toBe(true);

    // Running ticks skip non-interrupted Mine or unrelated tasks; refresh interrupted Mine task or Mine parent.
    expect(check(client, companyId, { status: "running", agentId: "agent-ok", issueId: "mine-clean", recentSubtaskParentIds: [] })).toBe(false);
    expect(check(client, companyId, { status: "running", agentId: "agent-ok", issueId: "other-task", recentSubtaskParentIds: [] })).toBe(false);
    expect(check(client, companyId, { status: "running", agentId: "agent-ok", issueId: "mine-interrupted", recentSubtaskParentIds: [] })).toBe(true);
    expect(check(client, companyId, { status: "running", agentId: "agent-ok", issueId: "child-task", recentSubtaskParentIds: ["mine-clean"] })).toBe(true);

    // Succeeded ticks refresh Mine and contextIssues tasks, skip unrelated tasks.
    expect(check(client, companyId, { status: "succeeded", agentId: "agent-ok", issueId: "mine-clean", recentSubtaskParentIds: [] })).toBe(true);
    expect(check(client, companyId, { status: "succeeded", agentId: "agent-ok", issueId: "ctx-parent", recentSubtaskParentIds: [] })).toBe(true);
    expect(check(client, companyId, { status: "succeeded", agentId: "agent-ok", issueId: "other-task", recentSubtaskParentIds: [] })).toBe(false);

    // Failure runs matched via contextSnapshot.issueId / contextSnapshot.taskId trigger refresh.
    expect(check(client, companyId, { status: "running", agentId: "agent-ok", issueId: "fail-ctx-issue", recentSubtaskParentIds: [] })).toBe(true);
    expect(check(client, companyId, { status: "running", agentId: "agent-ok", issueId: "fail-task-id", recentSubtaskParentIds: [] })).toBe(true);

    // Failure or retry statuses always refresh.
    for (const status of ["failed", "timed_out", "cancelled", "scheduled_retry"]) {
      expect(check(client, companyId, { status, agentId: "agent-ok", issueId: "other-task", recentSubtaskParentIds: [] }), status).toBe(true);
    }

    // Old servers without recentSubtaskParentIds fall back safely.
    expect(check(client, companyId, { status: "running", agentId: "agent-ok", issueId: "other-task" })).toBe(true);
    client.clear();
  });

  it("refreshes agents list on heartbeat only on /agents or for unknown agents", () => {
    const client = new QueryClient();
    client.setQueryData(queryKeys.agents.list(companyId), [{ id: "agent-1", name: "Coder", status: "idle" }]);
    const check = __liveUpdatesTestUtils.shouldRefreshAgentsListForHeartbeat;
    expect(check(client, companyId, { agentId: "agent-1" }, "/DEMO/issues?view=mine")).toBe(false);
    expect(check(client, companyId, { agentId: "agent-1" }, "/DEMO/agents")).toBe(true);
    expect(check(client, companyId, { agentId: "agent-unknown" }, "/DEMO/issues?view=mine")).toBe(true);
    client.clear();
  });

  it("shares a single typed older-page query-key contract between producer and parser", () => {
    const indexKey = queryKeys.issues.listMineByMeIndex(companyId, "viewer", 100);
    expect(parseMineOlderPageKey(companyId, issueListOlderPageKey(indexKey, 200))).toEqual({
      userId: "viewer",
      offset: 200,
    });
    // Legacy compact Mine key without trailing userId still parses with userId: null.
    const legacyKey = [...queryKeys.issues.listMineByMe(companyId), "compact", "with-routine-executions", "live-descendant-summary", 100] as const;
    expect(parseMineOlderPageKey(companyId, issueListOlderPageKey(legacyKey, 100))).toEqual({
      userId: null,
      offset: 100,
    });
    // Non-older keys, base keys, and other companies return null.
    expect(parseMineOlderPageKey(companyId, indexKey)).toBeNull();
    expect(parseMineOlderPageKey("other-company", issueListOlderPageKey(indexKey, 100))).toBeNull();
    expect(parseMineOlderPageKey(companyId, issueListOlderPageKey(queryKeys.issues.list(companyId), 100))).toBeNull();
  });

  it("binds clientForEvent lane modes immutably with no ambient state leakage across interleaved calls", async () => {
    vi.useFakeTimers();
    try {
      const client = new QueryClient();
      const invalidateSpy = vi.spyOn(client, "invalidateQueries").mockResolvedValue(undefined);
      const batcher = __liveUpdatesTestUtils.createLiveInvalidationBatcher(client, companyId);
      const calmClient = batcher.clientForEvent({ useCalmAttention: true, useCalmInboxMine: true });
      const promptClient = batcher.clientForEvent({ useCalmAttention: false, useCalmInboxMine: false });
      expect(batcher.clientForEvent({ useCalmAttention: true, useCalmInboxMine: true })).toBe(calmClient);
      expect(batcher.clientForEvent({ useCalmAttention: false, useCalmInboxMine: false })).toBe(promptClient);

      batcher.markBaseline(Date.now());
      // Obtain promptClient AFTER calmClient, then invalidate via calmClient (simulating an async/deferred call):
      // calmClient must STILL route to the 45s/60s calm lanes instead of leaking promptClient's mode.
      void calmClient.invalidateQueries({ queryKey: queryKeys.attention(companyId) });
      void calmClient.invalidateQueries({ queryKey: queryKeys.issues.listMineByMe(companyId) });

      await vi.advanceTimersByTimeAsync(1_000);
      expect(invalidateSpy).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(45_000);
      expect(invalidateSpy).toHaveBeenCalledTimes(1);
      expect(invalidateSpy).toHaveBeenCalledWith(
        { queryKey: queryKeys.attention(companyId) },
        { cancelRefetch: false },
      );

      await vi.advanceTimersByTimeAsync(15_000);
      expect(invalidateSpy).toHaveBeenCalledTimes(2);
      expect(invalidateSpy).toHaveBeenLastCalledWith(
        { queryKey: queryKeys.issues.listMineByMe(companyId) },
        { cancelRefetch: false },
      );
      batcher.dispose();
      client.clear();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shares task-index and mention-pool 30s throttle clocks across distinct clientForEvent mode wrappers", async () => {
    vi.useFakeTimers();
    try {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const batcher = __liveUpdatesTestUtils.createLiveInvalidationBatcher(client, companyId);
      const listIndexKey = queryKeys.issues.listIndex(companyId);
      const mentionPoolKey = queryKeys.issues.mentionPool(companyId);

      // Slow 5s reads so a second event in a different mode arrives while the first read is still in flight.
      const listIndexFetch = vi.fn(() => new Promise<unknown[]>((resolve) => setTimeout(() => resolve([]), 5_000)));
      const mentionPoolFetch = vi.fn(() => new Promise<unknown[]>((resolve) => setTimeout(() => resolve([]), 5_000)));
      const unsubIndex = new QueryObserver(client, { queryKey: listIndexKey, queryFn: listIndexFetch, staleTime: 30_000 }).subscribe(() => {});
      const unsubPool = new QueryObserver(client, { queryKey: mentionPoolKey, queryFn: mentionPoolFetch, staleTime: 30_000 }).subscribe(() => {});

      await vi.advanceTimersByTimeAsync(5_000);
      expect(listIndexFetch).toHaveBeenCalledTimes(1);
      expect(mentionPoolFetch).toHaveBeenCalledTimes(1);

      // Move past the 30s window so the first event triggers an immediate trailing refresh (which takes 5s).
      await vi.advanceTimersByTimeAsync(31_000);
      const calmClient = batcher.clientForEvent({ useCalmAttention: true, useCalmInboxMine: true });
      const promptClient = batcher.clientForEvent({ useCalmAttention: false, useCalmInboxMine: false });

      // Event 1 via calmClient schedules the refresh for both task-index and mention-pool.
      __liveUpdatesTestUtils.invalidateActivityQueries(
        calmClient,
        companyId,
        { entityType: "issue", entityId: "outside-1", action: "issue.comment_added", actorType: "agent", actorId: "agent-1", recentSubtaskParentIds: [] },
        actor,
        { calmAttention: true, inboxMineUrgency: "none", toastEligible: false },
      );
      await vi.advanceTimersByTimeAsync(1_000);
      // Event 2 via a DIFFERENT mode wrapper arrives while the 5s refresh from Event 1 is still in flight.
      __liveUpdatesTestUtils.invalidateActivityQueries(
        promptClient,
        companyId,
        { entityType: "issue", entityId: "outside-2", action: "issue.comment_added", actorType: "agent", actorId: "agent-1", recentSubtaskParentIds: [] },
        actor,
        { calmAttention: false, inboxMineUrgency: "ambient", toastEligible: true },
      );

      // Over the next 20s (still within the 30s window), neither query should refetch a second time.
      await vi.advanceTimersByTimeAsync(20_000);
      expect(listIndexFetch).toHaveBeenCalledTimes(2);
      expect(mentionPoolFetch).toHaveBeenCalledTimes(2);

      unsubIndex();
      unsubPool();
      batcher.dispose();
      client.clear();
    } finally {
      vi.useRealTimers();
    }
  });

  it("marks non-visible preloaded task run caches stale on heartbeat events without triggering background refetches", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData([...queryKeys.issues.detail("ACME-1"), "core"], {
      id: "issue-1",
      identifier: "ACME-1",
      companyId,
      assigneeAgentId: "agent-1",
    });
    client.setQueryData(queryKeys.issues.liveRuns("ACME-1"), []);
    client.setQueryData([...queryKeys.issues.detail("ACME-2"), "core"], {
      id: "issue-2",
      identifier: "ACME-2",
      companyId,
      assigneeAgentId: "agent-2",
    });
    client.setQueryData(queryKeys.issues.liveRuns("issue-2"), []);
    client.setQueryData(queryKeys.issues.liveRuns("ACME-2"), []);
    client.setQueryData(queryKeys.issues.activeRun("ACME-2"), null);

    __liveUpdatesTestUtils.handleLiveEvent(
      client,
      companyId,
      "/DEMO/issues/ACME-1",
      {
        id: 205,
        companyId,
        type: "heartbeat.run.status",
        createdAt: "2026-11-09T00:00:05.000Z",
        payload: {
          runId: "run-2",
          agentId: "agent-2",
          issueId: "issue-2",
          status: "running",
          recentSubtaskParentIds: [],
        },
      } as never,
      () => null,
      gate(),
      actor,
    );

    expect(client.getQueryState(queryKeys.issues.liveRuns("ACME-1"))?.isInvalidated).toBe(false);
    expect(client.getQueryState(queryKeys.issues.liveRuns("issue-2"))?.isInvalidated).toBe(true);
    expect(client.getQueryState(queryKeys.issues.liveRuns("ACME-2"))?.isInvalidated).toBe(true);
    expect(client.getQueryState(queryKeys.issues.activeRun("ACME-2"))?.isInvalidated).toBe(true);
    client.clear();
  });
});
