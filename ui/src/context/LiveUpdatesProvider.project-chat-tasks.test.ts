// @vitest-environment jsdom

import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { setVisibleProjectChatLanes } from "@/lib/project-chat-active-lane";
import { queryKeys } from "@/lib/queryKeys";
import { __liveUpdatesTestUtils } from "./LiveUpdatesProvider";

function makeToastGate() {
  return {
    cooldownHits: new Map<string, number[]>(),
    suppressUntil: 0,
    observedRunOutcomes: new Set<string>(),
  };
}

describe("LiveUpdatesProvider project chat tasks run-change invalidation", () => {
  it("invalidates project chat-tasks queries on heartbeat.run.status and heartbeat.run.queued without an issue update", () => {
    const client = new QueryClient();
    const projectATasksKey = [
      ...queryKeys.issues.listChatTasksByProject("company-1", "project-a"),
      "user-1",
      "",
    ] as const;
    const projectBTasksKey = [
      ...queryKeys.issues.listChatTasksByProject("company-1", "project-b"),
      "user-1",
      "",
    ] as const;
    const otherProjectListKey = queryKeys.issues.listByProject("company-1", "project-a");

    client.setQueryData(projectATasksKey, { pages: [{ items: [], nextCursor: null }], pageParams: [null] });
    client.setQueryData(projectBTasksKey, { pages: [{ items: [], nextCursor: null }], pageParams: [null] });
    client.setQueryData(otherProjectListKey, []);

    __liveUpdatesTestUtils.handleLiveEvent(
      client,
      "company-1",
      "/PAP/projects/project-a",
      {
        id: 1,
        companyId: "company-1",
        type: "heartbeat.run.status",
        createdAt: "2026-12-29T19:50:00.000Z",
        payload: { runId: "run-1", issueId: "issue-1", agentId: "agent-1", status: "succeeded" },
      },
      () => null,
      makeToastGate(),
      { userId: "user-1", agentId: null },
    );

    expect(client.getQueryState(projectATasksKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(projectBTasksKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(otherProjectListKey)?.isInvalidated).toBe(false);

    client.setQueryData(projectATasksKey, { pages: [{ items: [], nextCursor: null }], pageParams: [null] });
    client.setQueryData(projectBTasksKey, { pages: [{ items: [], nextCursor: null }], pageParams: [null] });

    __liveUpdatesTestUtils.handleLiveEvent(
      client,
      "company-1",
      "/PAP/projects/project-a",
      {
        id: 2,
        companyId: "company-1",
        type: "heartbeat.run.queued",
        createdAt: "2026-12-29T19:51:00.000Z",
        payload: { runId: "run-2", issueId: "issue-2", projectId: "project-a", agentId: "agent-1", status: "queued" },
      },
      () => null,
      makeToastGate(),
      { userId: "user-1", agentId: null },
    );

    expect(client.getQueryState(projectATasksKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(projectBTasksKey)?.isInvalidated).toBe(false);

    client.setQueryData(queryKeys.liveRuns("company-1"), [
      { id: "run-3", status: "running", issueId: "issue-3", agentId: "agent-1" },
    ]);
    client.setQueryData(projectATasksKey, { pages: [{ items: [], nextCursor: null }], pageParams: [null] });

    __liveUpdatesTestUtils.handleLiveEvent(
      client,
      "company-1",
      "/PAP/projects/project-a",
      {
        id: 3,
        companyId: "company-1",
        type: "heartbeat.run.status",
        createdAt: "2026-12-29T19:52:00.000Z",
        payload: { runId: "run-3", issueId: "issue-3", agentId: "agent-1", status: "running" },
      },
      () => null,
      makeToastGate(),
      { userId: "user-1", agentId: null },
    );

    expect(client.getQueryState(projectATasksKey)?.isInvalidated).toBe(false);
    client.clear();
  });
});

describe("LiveUpdatesProvider notices about conversations in an open project chat", () => {
  it("stay quiet for every conversation on screen, and only there", () => {
    const client = new QueryClient();
    const activity = (issueId: string, path: string, isForegrounded = true) =>
      __liveUpdatesTestUtils.shouldSuppressActivityToastForVisibleIssue(client, path, { entityType: "issue", entityId: issueId }, { isForegrounded });
    const run = (issueId: string, path: string) =>
      __liveUpdatesTestUtils.shouldSuppressRunStatusToastForVisibleIssue(client, path, { issueId, runId: "run-1" }, { isForegrounded: true });
    const close = setVisibleProjectChatLanes(["lane-mine", "lane-sam"]);
    for (const lane of ["lane-mine", "lane-sam"]) {
      expect(activity(lane, "/PAP/projects/website")).toBe(true);
      expect(run(lane, "/PAP/projects/website")).toBe(true);
    }
    expect(activity("lane-elsewhere", "/PAP/projects/website")).toBe(false);
    expect(activity("lane-sam", "/PAP/issues/PAP-1")).toBe(false);
    expect(activity("lane-sam", "/PAP/projects/website", false)).toBe(false);
    close();
    expect(activity("lane-sam", "/PAP/projects/website")).toBe(false);
  });
});

describe("LiveUpdatesProvider timelines of open project chats", () => {
  it("refresh for a conversation that the page does not know yet, and only in its project", () => {
    const client = new QueryClient();
    const timeline = (projectId: string) => queryKeys.projectChat.timeline("company-1", projectId);
    for (const action of ["issue.conversation_opened", "issue.comment_added"]) {
      for (const projectId of ["project-a", "project-b"]) {
        client.setQueryData(timeline(projectId), { pages: [{ lanes: [], entries: [], nextCursor: null }], pageParams: [null] });
      }
      __liveUpdatesTestUtils.handleLiveEvent(
        client,
        "company-1",
        "/PAP/projects/project-a",
        {
          id: 1,
          companyId: "company-1",
          type: "activity.logged",
          createdAt: "2026-12-29T19:50:00.000Z",
          payload: { action, entityType: "issue", entityId: "new-lane", conversationProjectId: "project-a" },
        },
        () => null,
        makeToastGate(),
        { userId: "user-1", agentId: null },
      );
      expect(client.getQueryState(timeline("project-a"))?.isInvalidated).toBe(true);
      expect(client.getQueryState(timeline("project-b"))?.isInvalidated).toBe(false);
    }
    client.clear();
  });
});
