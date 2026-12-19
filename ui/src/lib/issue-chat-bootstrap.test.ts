// @vitest-environment jsdom

import { QueryClient } from "@tanstack/react-query";
import type { Issue, IssueRecentComments } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL,
  EARLY_CHAT_BOOTSTRAP_GLOBAL,
} from "./issue-detail-preload-events";
import {
  adoptHardLoadChatBootstrap,
  CHAT_BOOTSTRAP_BACKGROUND_REPEAT_MS,
  CHAT_BOOTSTRAP_SHARE_DEADLINE_MS,
  getAdoptedEarlyAgentChatBootstrap,
  issueChatBootstrapEntryCountForTest,
  loadIssueChatBootstraps,
  readFromIssueChatBootstrap,
  resetIssueChatBootstrapsForTest,
  resolveCanonicalIssueId,
  scheduleBackgroundIssueChatBootstrap,
  startIssueChatBootstrap,
  type ChatBootstrapItem,
  type EarlyAgentChatBootstrapPayload,
} from "./issue-chat-bootstrap";
import { queryKeys } from "./queryKeys";
import { ISSUE_CHAT_BOOTSTRAP_FRESH_MS } from "./issueChatBootstrapCache";
import { recentIssueActivityQueryKey } from "./issue-chat-history-queries";

const chatBootstrap = vi.hoisted(() => vi.fn());
vi.mock("@/api/issues", () => ({ issuesApi: { chatBootstrap } }));

function idFor(number: number) {
  return `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
}

function item(ref: string, overrides: Partial<ChatBootstrapItem> = {}): ChatBootstrapItem {
  const number = Number(ref.split("-").pop() ?? 1);
  const comment = { id: `comment-${number}`, body: "Latest reply", createdAt: "2026-11-09T00:00:00Z" };
  return {
    ref,
    issue: { id: idFor(number), identifier: `ABC-${number}`, companyId: "company-1", title: `Task ${ref}`, status: "done" } as unknown as Issue,
    recentComments: { comments: [comment], latestCommentId: comment.id, hasMore: false } as unknown as IssueRecentComments,
    commentInputFacts: [{ id: `fact-${number}` }] as never,
    recentActivity: [{ id: `event-${number}` }] as never,
    recentRuns: [{ runId: `run-${number}-b` }, { runId: `run-${number}-a` }] as never,
    interactions: [],
    attachments: [],
    liveRuns: [],
    activeRun: null,
    ...overrides,
  };
}

function respondWith(refs: readonly string[]) {
  return { items: refs.map((ref) => item(ref)) };
}

const requestedRefs = () => chatBootstrap.mock.calls.map((call) => (call[1] as string[]).join(","));

let client: QueryClient;
beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  resetIssueChatBootstrapsForTest();
  chatBootstrap.mockReset();
  chatBootstrap.mockImplementation(async (_companyId: string, refs: string[]) => respondWith(refs));
});
afterEach(() => {
  client.clear();
  vi.useRealTimers();
  delete (window as unknown as Record<string, unknown>)[EARLY_CHAT_BOOTSTRAP_GLOBAL];
  delete (window as unknown as Record<string, unknown>)[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL];
});

describe("loadIssueChatBootstraps", () => {
  it("loads 30 tasks as three requests of ten, one at a time, and seeds the page's keys", async () => {
    let concurrent = 0;
    let maxConcurrent = 0;
    chatBootstrap.mockImplementation(async (_companyId: string, refs: string[]) => {
      maxConcurrent = Math.max(maxConcurrent, ++concurrent);
      await Promise.resolve();
      concurrent--;
      return respondWith(refs);
    });
    const refs = Array.from({ length: 30 }, (_, index) => `ABC-${index + 1}`);
    await loadIssueChatBootstraps(client, "company-1", refs);
    expect(chatBootstrap.mock.calls.map((call) => (call[1] as string[]).length)).toEqual([10, 10, 10]);
    expect(chatBootstrap.mock.calls[0]![0]).toBe("company-1");
    expect(chatBootstrap.mock.calls[0]![1][0]).toBe("ABC-1");
    expect(maxConcurrent).toBe(1);
    expect(client.getQueryData([...queryKeys.issues.detail("ABC-30"), "core"])).toMatchObject({ identifier: "ABC-30" });
    expect(client.getQueryData([...queryKeys.issues.detail(idFor(30)), "core"])).toMatchObject({ identifier: "ABC-30" });
  });

  it("skips tasks loaded recently and reloads them once they are stale", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await loadIssueChatBootstraps(client, "company-1", ["ABC-1", "ABC-2"]);
    await loadIssueChatBootstraps(client, "company-1", ["ABC-2", "ABC-3"]);
    expect(requestedRefs()).toEqual(["ABC-1,ABC-2", "ABC-3"]);
    vi.setSystemTime(Date.now() + ISSUE_CHAT_BOOTSTRAP_FRESH_MS + 1);
    await loadIssueChatBootstraps(client, "company-1", ["ABC-1"]);
    expect(requestedRefs()).toEqual(["ABC-1,ABC-2", "ABC-3", "ABC-1"]);
  });

  it("does not load a task again under its other reference (a list by identifier, Recents by id)", async () => {
    await loadIssueChatBootstraps(client, "company-1", ["ABC-4"]);
    await loadIssueChatBootstraps(client, "company-1", [{ id: idFor(4), identifier: "ABC-4" }, { id: idFor(5), identifier: "ABC-5" }]);
    expect(requestedRefs()).toEqual(["ABC-4", idFor(5)]);
  });

  it("does not wait for or repeat a request already in flight for the same task", async () => {
    let answer!: (value: unknown) => void;
    chatBootstrap.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    const first = loadIssueChatBootstraps(client, "company-1", ["ABC-6"]);
    await Promise.resolve();
    await loadIssueChatBootstraps(client, "company-1", ["abc-6"]);
    expect(chatBootstrap).toHaveBeenCalledOnce();
    answer(respondWith(["ABC-6"]));
    await first;
  });

  it("stops later requests when aborted, but keeps the one in flight usable by the page", async () => {
    let answer!: (value: unknown) => void;
    chatBootstrap.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    const controller = new AbortController();
    const refs = Array.from({ length: 12 }, (_, index) => `ABC-${index + 1}`);
    const loading = loadIssueChatBootstraps(client, "company-1", refs, { signal: controller.signal });
    await Promise.resolve();
    // The click that opens a task unmounts the list and aborts its preload.
    controller.abort();
    const ownRead = vi.fn();
    const interactions = readFromIssueChatBootstrap(client, ["unread", "ABC-3"], "ABC-3", (bootstrap) => bootstrap.recentActivity, ownRead);
    answer(respondWith(refs.slice(0, 10)));
    await loading;
    await expect(interactions).resolves.toEqual([{ id: "event-3" }]);
    expect(ownRead).not.toHaveBeenCalled();
    expect(chatBootstrap).toHaveBeenCalledOnce();
    expect(chatBootstrap.mock.calls[0]![2]).toBeUndefined();
  });

  it("lets a failed preload fall back to the page's own reads and be retried", async () => {
    chatBootstrap.mockRejectedValueOnce(new Error("busy"));
    await loadIssueChatBootstraps(client, "company-1", ["ABC-1"]);
    const read = vi.fn().mockResolvedValue("from server");
    await expect(readFromIssueChatBootstrap(client, ["unread", "ABC-1"], "ABC-1", (bootstrap) => bootstrap.interactions, read)).resolves.toBe("from server");
    expect(read).toHaveBeenCalledOnce();
    await loadIssueChatBootstraps(client, "company-1", ["ABC-1"]);
    expect(chatBootstrap).toHaveBeenCalledTimes(2);
  });

  it("never shares or seeds a task that belongs to another company", async () => {
    chatBootstrap.mockResolvedValueOnce({ items: [item("ABC-7", { issue: { ...item("ABC-7").issue, companyId: "company-2" } })] });
    await loadIssueChatBootstraps(client, "company-1", ["ABC-7"]);
    expect(client.getQueryData([...queryKeys.issues.detail("ABC-7"), "core"])).toBeUndefined();
    const read = vi.fn().mockResolvedValue([]);
    await readFromIssueChatBootstrap(client, ["unread", "ABC-7"], "ABC-7", (bootstrap) => bootstrap.interactions, read);
    expect(read).toHaveBeenCalledOnce();
  });
});

describe("readFromIssueChatBootstrap", () => {
  it("lets a cold open's reads share one loading bootstrap instead of sending their own", async () => {
    let answer!: (value: unknown) => void;
    chatBootstrap.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    void loadIssueChatBootstraps(client, "company-1", ["ABC-9"]);
    await Promise.resolve();
    const ownRead = vi.fn();
    const interactions = readFromIssueChatBootstrap(client, ["unread", "abc-9"], "abc-9", (bootstrap) => bootstrap.interactions, ownRead);
    const activity = readFromIssueChatBootstrap(client, ["unread", "ABC-9"], "ABC-9", (bootstrap) => bootstrap.recentActivity, ownRead);
    answer(respondWith(["ABC-9"]));
    await expect(interactions).resolves.toEqual([]);
    await expect(activity).resolves.toEqual([{ id: "event-9" }]);
    expect(ownRead).not.toHaveBeenCalled();
    expect(chatBootstrap).toHaveBeenCalledOnce();
  });

  it("reads from the server when the bootstrap omits the task, is not loading, or is no longer new", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    chatBootstrap.mockResolvedValueOnce({ items: [] });
    await loadIssueChatBootstraps(client, "company-1", ["ABC-4"]);
    const read = vi.fn().mockResolvedValue(["server"]);
    await expect(readFromIssueChatBootstrap(client, ["unread", "ABC-4"], "ABC-4", (bootstrap) => bootstrap.attachments, read)).resolves.toEqual(["server"]);
    await expect(readFromIssueChatBootstrap(client, ["unread", "ABC-5"], "ABC-5", (bootstrap) => bootstrap.attachments, read)).resolves.toEqual(["server"]);
    await loadIssueChatBootstraps(client, "company-1", ["ABC-8"]);
    // A later read of a loaded task is a refresh: it asks the server.
    vi.setSystemTime(Date.now() + 5_000);
    await expect(readFromIssueChatBootstrap(client, ["unread", "ABC-8"], "ABC-8", (bootstrap) => bootstrap.attachments, read)).resolves.toEqual(["server"]);
    expect(read).toHaveBeenCalledTimes(3);
  });
});

describe("startIssueChatBootstrap", () => {
  it("adopts the hard load's early fetch instead of sending a request", async () => {
    (window as unknown as Record<string, unknown>)[EARLY_CHAT_BOOTSTRAP_GLOBAL] = { ref: "abc-3", promise: Promise.resolve(item("ABC-3")) };
    startIssueChatBootstrap(client, null, "ABC-3");
    const ownRead = vi.fn();
    await expect(readFromIssueChatBootstrap(client, ["unread", "ABC-3"], "ABC-3", (bootstrap) => bootstrap.recentActivity, ownRead)).resolves.toEqual([{ id: "event-3" }]);
    expect(client.getQueryData([...queryKeys.issues.detail("ABC-3"), "core"])).toMatchObject({ identifier: "ABC-3" });
    expect(chatBootstrap).not.toHaveBeenCalled();
    expect(ownRead).not.toHaveBeenCalled();
    expect((window as unknown as Record<string, unknown>)[EARLY_CHAT_BOOTSTRAP_GLOBAL]).toBeUndefined();
  });

  it("does not use an early answer for a task of another company than the page's", async () => {
    (window as unknown as Record<string, unknown>)[EARLY_CHAT_BOOTSTRAP_GLOBAL] = { ref: "ABC-3", promise: Promise.resolve(item("ABC-3")) };
    startIssueChatBootstrap(client, "company-2", "ABC-3");
    const read = vi.fn().mockResolvedValue([]);
    await readFromIssueChatBootstrap(client, ["unread", "ABC-3"], "ABC-3", (bootstrap) => bootstrap.recentActivity, read);
    expect(read).toHaveBeenCalledOnce();
    expect(client.getQueryData([...queryKeys.issues.detail("ABC-3"), "core"])).toBeUndefined();
  });

  it("falls back to the page's reads when the early fetch failed", async () => {
    (window as unknown as Record<string, unknown>)[EARLY_CHAT_BOOTSTRAP_GLOBAL] = { ref: "ABC-3", promise: Promise.resolve(null) };
    startIssueChatBootstrap(client, null, "ABC-3");
    const read = vi.fn().mockResolvedValue([]);
    await readFromIssueChatBootstrap(client, ["unread", "ABC-3"], "ABC-3", (bootstrap) => bootstrap.recentActivity, read);
    expect(read).toHaveBeenCalledOnce();
  });

  it("opens a task on its own request instead of waiting for a slow preload of ten tasks", async () => {
    // Recents' preload of ten tasks is still loading (each task costs the server time).
    let answerBatch!: (value: unknown) => void;
    chatBootstrap.mockImplementationOnce(() => new Promise((resolve) => { answerBatch = resolve; }));
    const batchRefs = Array.from({ length: 10 }, (_, index) => ({ id: idFor(index + 1), identifier: `ABC-${index + 1}` }));
    void loadIssueChatBootstraps(client, "company-1", batchRefs);
    await Promise.resolve();
    // The person opens one of them: the page reads by identifier, a later read by id.
    startIssueChatBootstrap(client, "company-1", "ABC-4");
    const ownRead = vi.fn();
    const byIdentifier = readFromIssueChatBootstrap(client, ["unread", "ABC-4"], "ABC-4", (bootstrap) => bootstrap.recentActivity, ownRead);
    const byId = readFromIssueChatBootstrap(client, ["unread", idFor(4)], idFor(4), (bootstrap) => bootstrap.issue.identifier, ownRead);
    await expect(byIdentifier).resolves.toEqual([{ id: "event-4" }]);
    await expect(byId).resolves.toBe("ABC-4");
    expect(ownRead).not.toHaveBeenCalled();
    expect(requestedRefs()).toEqual([batchRefs.map((task) => task.id).join(","), "ABC-4"]);
    // The preload's later answer seeds the other tasks and does not replace the newer read.
    answerBatch({ items: batchRefs.map((task) => item(task.id, { recentActivity: [{ id: "stale" }] as never })) });
    await vi.waitFor(() => expect(client.getQueryData([...queryKeys.issues.detail("ABC-5"), "core"])).toMatchObject({ identifier: "ABC-5" }));
    expect(client.getQueryData(recentIssueActivityQueryKey("ABC-4"))).toEqual([{ id: "event-4" }]);
  });

  it("still shares a loading request that was made for this task alone", async () => {
    let answer!: (value: unknown) => void;
    chatBootstrap.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    startIssueChatBootstrap(client, "company-1", "ABC-7");
    await Promise.resolve();
    startIssueChatBootstrap(client, "company-1", "ABC-7");
    answer(respondWith(["ABC-7"]));
    await expect(readFromIssueChatBootstrap(client, ["unread", "ABC-7"], "ABC-7", (bootstrap) => bootstrap.issue.identifier, vi.fn())).resolves.toBe("ABC-7");
    expect(requestedRefs()).toEqual(["ABC-7"]);
  });

  it("ignores an early fetch for another task and loads this one through the company endpoint", async () => {
    (window as unknown as Record<string, unknown>)[EARLY_CHAT_BOOTSTRAP_GLOBAL] = { ref: "ABC-1", promise: Promise.resolve(item("ABC-1")) };
    startIssueChatBootstrap(client, "company-1", "ABC-2");
    await Promise.resolve();
    await expect(readFromIssueChatBootstrap(client, ["unread", "ABC-2"], "ABC-2", (bootstrap) => bootstrap.issue.identifier, vi.fn())).resolves.toBe("ABC-2");
    expect(requestedRefs()).toEqual(["ABC-2"]);
  });
});

describe("background preloads", () => {
  it("do not preload a task again for five minutes while a list stays open, but an open still loads it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await loadIssueChatBootstraps(client, "company-1", ["ABC-1", "ABC-2"], { background: true });
    // Past the 30-second freshness: the list re-renders after a live reorder.
    vi.setSystemTime(Date.now() + ISSUE_CHAT_BOOTSTRAP_FRESH_MS + 1);
    await loadIssueChatBootstraps(client, "company-1", ["ABC-2", "ABC-1", "ABC-3"], { background: true });
    expect(requestedRefs()).toEqual(["ABC-1,ABC-2", "ABC-3"]);
    // Open intent is not a background preload.
    await loadIssueChatBootstraps(client, "company-1", ["ABC-1"]);
    expect(requestedRefs()).toEqual(["ABC-1,ABC-2", "ABC-3", "ABC-1"]);
    vi.setSystemTime(Date.now() + CHAT_BOOTSTRAP_BACKGROUND_REPEAT_MS);
    await loadIssueChatBootstraps(client, "company-1", ["ABC-2"], { background: true });
    expect(requestedRefs()).toEqual(["ABC-1,ABC-2", "ABC-3", "ABC-1", "ABC-2"]);
  });

  it("leave a seeded key that a live event invalidated to the page's own read", async () => {
    await loadIssueChatBootstraps(client, "company-1", ["ABC-4"], { background: true });
    const key = queryKeys.issues.interactions("ABC-4");
    // An event for this task (the fast live lane) marks the seeded key stale.
    await client.invalidateQueries({ queryKey: key });
    expect(client.getQueryState(key)?.isInvalidated).toBe(true);
    const read = vi.fn().mockResolvedValue([{ id: "new" }]);
    await expect(readFromIssueChatBootstrap(client, key, "ABC-4", (bootstrap) => bootstrap.interactions, read)).resolves.toEqual([{ id: "new" }]);
    expect(read).toHaveBeenCalledOnce();
  });

  it("serializes concurrent background warmups and skips tasks warmed under another alias", async () => {
    let concurrent = 0;
    let maxConcurrent = 0;
    let releaseFirst!: () => void;
    chatBootstrap.mockImplementationOnce(async (_companyId: string, refs: string[]) => {
      maxConcurrent = Math.max(maxConcurrent, ++concurrent);
      await new Promise<void>((resolve) => { releaseFirst = resolve; });
      concurrent--;
      return respondWith(refs);
    }).mockImplementation(async (_companyId: string, refs: string[]) => {
      maxConcurrent = Math.max(maxConcurrent, ++concurrent);
      await Promise.resolve();
      concurrent--;
      return respondWith(refs);
    });

    const first = loadIssueChatBootstraps(client, "company-1", ["ABC-1", "ABC-2"], { background: true });
    await Promise.resolve();
    // Second caller asks by UUID only for ABC-1 plus a cold task ABC-3 while the first is in flight.
    const second = loadIssueChatBootstraps(client, "company-1", [
      { id: idFor(1), identifier: null },
      { id: idFor(3), identifier: "ABC-3" },
    ], { background: true });
    await Promise.resolve();
    expect(chatBootstrap).toHaveBeenCalledTimes(1);

    releaseFirst();
    await Promise.all([first, second]);
    expect(maxConcurrent).toBe(1);
    expect(requestedRefs()).toEqual(["ABC-1,ABC-2", idFor(3)]);
  });

  it("lets a foreground open bypass an in-flight background warmup immediately", async () => {
    let releaseBackground!: () => void;
    chatBootstrap.mockImplementationOnce(async (_companyId: string, refs: string[]) => {
      await new Promise<void>((resolve) => { releaseBackground = resolve; });
      return respondWith(refs);
    });

    const bg = loadIssueChatBootstraps(client, "company-1", ["ABC-1", "ABC-2"], { background: true });
    await Promise.resolve();
    const fg = startIssueChatBootstrap(client, "company-1", "ABC-9");
    await fg;
    expect(requestedRefs()).toEqual(["ABC-1,ABC-2", "ABC-9"]);
    releaseBackground();
    await bg;
  });

  it("deduplicates mixed identifier and id+identifier aliases within one call", async () => {
    await loadIssueChatBootstraps(client, "company-1", [
      "ABC-4",
      { id: idFor(4), identifier: "ABC-4" },
      { id: idFor(5), identifier: "ABC-5" },
      "ABC-5",
    ], { background: true });
    expect(requestedRefs()).toEqual([`ABC-4,${idFor(5)}`]);
  });
});

describe("safeguards", () => {
  it("does not request a task again by its identifier while its id's request is in flight", async () => {
    let answer!: (value: unknown) => void;
    chatBootstrap.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    // Recents asks by id (and knows the identifier); the list then asks by identifier.
    const recents = loadIssueChatBootstraps(client, "company-1", [{ id: idFor(5), identifier: "ABC-5" }]);
    await Promise.resolve();
    await loadIssueChatBootstraps(client, "company-1", ["ABC-5"]);
    expect(chatBootstrap).toHaveBeenCalledOnce();
    answer({ items: [item("ABC-5", { ref: idFor(5) })] });
    await recents;
  });

  it("stops waiting for a stalled bootstrap, so the page and its Retry read the server", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    chatBootstrap.mockImplementationOnce(() => new Promise(() => {}));
    void loadIssueChatBootstraps(client, "company-1", ["ABC-6"]);
    await Promise.resolve();
    const read = vi.fn().mockResolvedValue(["server"]);
    const first = readFromIssueChatBootstrap(client, ["unread"], "ABC-6", (bootstrap) => bootstrap.attachments, read);
    await vi.advanceTimersByTimeAsync(CHAT_BOOTSTRAP_SHARE_DEADLINE_MS);
    await expect(first).resolves.toEqual(["server"]);
    // A retry does not join the stuck request again.
    await expect(readFromIssueChatBootstrap(client, ["unread"], "ABC-6", (bootstrap) => bootstrap.attachments, read)).resolves.toEqual(["server"]);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("never shares a bootstrap with a refresh of a key that already holds data", async () => {
    let answer!: (value: unknown) => void;
    chatBootstrap.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    void loadIssueChatBootstraps(client, "company-1", ["ABC-9"]);
    await Promise.resolve();
    // An accepted confirmation was written and its key invalidated: the refresh
    // must read the server, not the bootstrap's older pending interaction.
    const key = queryKeys.issues.interactions("ABC-9");
    client.setQueryData(key, [{ id: "accepted" }]);
    const read = vi.fn().mockResolvedValue([{ id: "accepted" }]);
    await expect(readFromIssueChatBootstrap(client, key, "ABC-9", (bootstrap) => bootstrap.interactions, read)).resolves.toEqual([{ id: "accepted" }]);
    expect(read).toHaveBeenCalledOnce();
    answer(respondWith(["ABC-9"]));
  });

  it("never gives one account's bootstrap to another account", async () => {
    client.setQueryData(queryKeys.auth.session, { user: { id: "user-1" } });
    await loadIssueChatBootstraps(client, "company-1", ["ABC-3"]);
    client.clear();
    client.setQueryData(queryKeys.auth.session, { user: { id: "user-2" } });
    const read = vi.fn().mockResolvedValue(["server"]);
    await expect(readFromIssueChatBootstrap(client, ["unread"], "ABC-3", (bootstrap) => bootstrap.attachments, read)).resolves.toEqual(["server"]);
    expect(read).toHaveBeenCalledOnce();
    // The new account loads the task for itself.
    await loadIssueChatBootstraps(client, "company-1", ["ABC-3"]);
    expect(requestedRefs()).toEqual(["ABC-3", "ABC-3"]);
  });

  it("drops an early answer when the account changes before it arrives", async () => {
    client.setQueryData(queryKeys.auth.session, { user: { id: "user-1" } });
    let answer!: (value: unknown) => void;
    (window as unknown as Record<string, unknown>)[EARLY_CHAT_BOOTSTRAP_GLOBAL] = {
      ref: "ABC-3", startedAt: Date.now(), promise: new Promise((resolve) => { answer = resolve; }),
    };
    startIssueChatBootstrap(client, null, "ABC-3");
    client.setQueryData(queryKeys.auth.session, { user: { id: "user-2" } });
    answer(item("ABC-3"));
    const read = vi.fn().mockResolvedValue([]);
    await readFromIssueChatBootstrap(client, ["unread"], "ABC-3", (bootstrap) => bootstrap.recentActivity, read);
    expect(read).toHaveBeenCalledOnce();
    expect(client.getQueryData([...queryKeys.issues.detail("ABC-3"), "core"])).toBeUndefined();
  });

  it("binds an early answer adopted before the session loaded to the first account that uses it", async () => {
    (window as unknown as Record<string, unknown>)[EARLY_CHAT_BOOTSTRAP_GLOBAL] = { ref: "ABC-3", startedAt: Date.now(), promise: Promise.resolve(item("ABC-3")) };
    // The page renders the task before its first session read finishes.
    await startIssueChatBootstrap(client, null, "ABC-3");
    client.setQueryData(queryKeys.auth.session, { user: { id: "user-1" } });
    const ownRead = vi.fn();
    await expect(readFromIssueChatBootstrap(client, ["unread"], "ABC-3", (bootstrap) => bootstrap.recentActivity, ownRead)).resolves.toEqual([{ id: "event-3" }]);
    expect(ownRead).not.toHaveBeenCalled();
    // Once used by user-1, another account cannot use it.
    client.setQueryData(queryKeys.auth.session, { user: { id: "user-2" } });
    const read = vi.fn().mockResolvedValue([]);
    await readFromIssueChatBootstrap(client, ["unread"], "ABC-3", (bootstrap) => bootstrap.recentActivity, read);
    expect(read).toHaveBeenCalledOnce();
  });

  it("never seeds a pre-session early answer after a sign-out, nor for the next account", async () => {
    let answer!: (value: unknown) => void;
    (window as unknown as Record<string, unknown>)[EARLY_CHAT_BOOTSTRAP_GLOBAL] = {
      ref: "ABC-3", startedAt: Date.now(), promise: new Promise((resolve) => { answer = resolve; }),
    };
    // Adopted before the first session read finishes.
    startIssueChatBootstrap(client, null, "ABC-3");
    client.setQueryData(queryKeys.auth.session, { user: { id: "user-1" } });
    // user-1 signs out, then user-2 signs in, before the answer arrives.
    client.setQueryData(queryKeys.auth.session, null);
    client.setQueryData(queryKeys.auth.session, { user: { id: "user-2" } });
    answer(item("ABC-3"));
    await Promise.resolve();
    await Promise.resolve();
    expect(client.getQueryData([...queryKeys.issues.detail("ABC-3"), "core"])).toBeUndefined();
    const read = vi.fn().mockResolvedValue([]);
    await readFromIssueChatBootstrap(client, ["unread"], "ABC-3", (bootstrap) => bootstrap.recentActivity, read);
    expect(read).toHaveBeenCalledOnce();
  });

  it("revokes a pre-session early answer when the first session has no user", async () => {
    (window as unknown as Record<string, unknown>)[EARLY_CHAT_BOOTSTRAP_GLOBAL] = { ref: "ABC-3", startedAt: Date.now(), promise: new Promise(() => {}) };
    startIssueChatBootstrap(client, null, "ABC-3");
    client.setQueryData(queryKeys.auth.session, null);
    client.setQueryData(queryKeys.auth.session, { user: { id: "user-2" } });
    const read = vi.fn().mockResolvedValue([]);
    await readFromIssueChatBootstrap(client, ["unread"], "ABC-3", (bootstrap) => bootstrap.recentActivity, read);
    expect(read).toHaveBeenCalledOnce();
  });

  it("stamps an early answer with its request time and ignores one that is already stale", async () => {
    const startedAt = Date.now() - 5_000;
    (window as unknown as Record<string, unknown>)[EARLY_CHAT_BOOTSTRAP_GLOBAL] = { ref: "ABC-3", startedAt, promise: Promise.resolve(item("ABC-3")) };
    await startIssueChatBootstrap(client, null, "ABC-3");
    expect(client.getQueryState([...queryKeys.issues.detail("ABC-3"), "core"])?.dataUpdatedAt).toBe(startedAt);

    (window as unknown as Record<string, unknown>)[EARLY_CHAT_BOOTSTRAP_GLOBAL] = {
      ref: "ABC-4", startedAt: Date.now() - ISSUE_CHAT_BOOTSTRAP_FRESH_MS - 1, promise: Promise.resolve(item("ABC-4")),
    };
    startIssueChatBootstrap(client, "company-1", "ABC-4");
    await Promise.resolve();
    // The page read the task itself instead of seeding the stale answer.
    expect(requestedRefs()).toEqual(["ABC-4"]);
  });

  it("drops expired answers so they do not stay in memory", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await loadIssueChatBootstraps(client, "company-1", ["ABC-1"]);
    await Promise.resolve();
    vi.setSystemTime(Date.now() + ISSUE_CHAT_BOOTSTRAP_FRESH_MS + 1);
    client.clear();
    await loadIssueChatBootstraps(client, "company-1", ["ABC-2"]);
    await Promise.resolve();
    // Only ABC-2 remains, under its identifier and its id.
    expect(issueChatBootstrapEntryCountForTest()).toBe(2);
  });
});

describe("readFromIssueChatBootstrap in-flight fallback coalescing", () => {
  it("coalesces 4 simultaneous live-runs reads across identifier and UUID aliases into 1 fetch", async () => {
    const issueUuid = idFor(123);
    client.setQueryData(queryKeys.issues.detail(issueUuid), {
      id: issueUuid,
      identifier: "ABC-123",
      companyId: "company-1",
    });

    let resolveRead!: (value: Array<{ id: string }>) => void;
    const read = vi.fn(() => new Promise<Array<{ id: string }>>((resolve) => { resolveRead = resolve; }));

    const p1 = readFromIssueChatBootstrap(client, queryKeys.issues.liveRuns("ABC-123"), "ABC-123", (b) => b.liveRuns as unknown as Array<{ id: string }>, read);
    const p2 = readFromIssueChatBootstrap(client, queryKeys.issues.liveRuns(issueUuid), issueUuid, (b) => b.liveRuns as unknown as Array<{ id: string }>, read);
    const p3 = readFromIssueChatBootstrap(client, queryKeys.issues.liveRuns("abc-123"), "abc-123", (b) => b.liveRuns as unknown as Array<{ id: string }>, read);
    const p4 = readFromIssueChatBootstrap(client, queryKeys.issues.liveRuns(issueUuid), issueUuid, (b) => b.liveRuns as unknown as Array<{ id: string }>, read);

    expect(read).toHaveBeenCalledTimes(1);
    const payload = [{ id: "run-123" }];
    resolveRead(payload);

    await expect(Promise.all([p1, p2, p3, p4])).resolves.toEqual([payload, payload, payload, payload]);
  });

  it("rejects an aborted subscriber immediately without aborting the shared fetch until all subscribers abort", async () => {
    const issueUuid = idFor(124);
    client.setQueryData(queryKeys.issues.detail("ABC-124"), {
      id: issueUuid,
      identifier: "ABC-124",
      companyId: "company-1",
    });

    let sharedSignal: AbortSignal | undefined;
    let resolveRead!: (value: Array<{ id: string }>) => void;
    const read = vi.fn((options?: { signal?: AbortSignal }) => {
      sharedSignal = options?.signal;
      return new Promise<Array<{ id: string }>>((resolve, reject) => {
        resolveRead = resolve;
        options?.signal?.addEventListener("abort", () => {
          reject(new DOMException("The operation was aborted.", "AbortError"));
        }, { once: true });
      });
    });

    const c1 = new AbortController();
    const c2 = new AbortController();
    const c3 = new AbortController();

    const p1 = readFromIssueChatBootstrap(client, queryKeys.issues.liveRuns("ABC-124"), "ABC-124", (b) => b.liveRuns as unknown as Array<{ id: string }>, read, { signal: c1.signal });
    const p2 = readFromIssueChatBootstrap(client, queryKeys.issues.liveRuns(issueUuid), issueUuid, (b) => b.liveRuns as unknown as Array<{ id: string }>, read, { signal: c2.signal });
    const p3 = readFromIssueChatBootstrap(client, queryKeys.issues.liveRuns("ABC-124"), "ABC-124", (b) => b.liveRuns as unknown as Array<{ id: string }>, read, { signal: c3.signal });

    expect(read).toHaveBeenCalledTimes(1);
    c1.abort();
    await expect(p1).rejects.toMatchObject({ name: "AbortError" });
    expect(sharedSignal?.aborted).toBe(false);

    const payload = [{ id: "run-124" }];
    resolveRead(payload);
    await expect(Promise.all([p2, p3])).resolves.toEqual([payload, payload]);

    // When every active subscriber aborts, the shared fetch aborts too.
    const c4 = new AbortController();
    const c5 = new AbortController();
    const p4 = readFromIssueChatBootstrap(client, queryKeys.issues.liveRuns("ABC-124"), "ABC-124", (b) => b.liveRuns as unknown as Array<{ id: string }>, read, { signal: c4.signal });
    const p5 = readFromIssueChatBootstrap(client, queryKeys.issues.liveRuns(issueUuid), issueUuid, (b) => b.liveRuns as unknown as Array<{ id: string }>, read, { signal: c5.signal });
    expect(read).toHaveBeenCalledTimes(2);
    c4.abort();
    await expect(p4).rejects.toMatchObject({ name: "AbortError" });
    expect(sharedSignal?.aborted).toBe(false);
    c5.abort();
    await expect(p5).rejects.toMatchObject({ name: "AbortError" });
    expect(sharedSignal?.aborted).toBe(true);
  });

  it("coalesces concurrent refreshes even when cached data already exists and starts fresh after settlement", async () => {
    const issueUuid = idFor(125);
    client.setQueryData(queryKeys.issues.detail(issueUuid), {
      id: issueUuid,
      identifier: "ABC-125",
      companyId: "company-1",
    });
    client.setQueryData(queryKeys.issues.liveRuns("ABC-125"), []);
    client.setQueryData(queryKeys.issues.liveRuns(issueUuid), []);

    let resolveFirst!: (value: Array<{ id: string }>) => void;
    const read = vi.fn()
      .mockImplementationOnce(() => new Promise<Array<{ id: string }>>((resolve) => { resolveFirst = resolve; }))
      .mockResolvedValueOnce([{ id: "run-125-next" }]);

    const p1 = readFromIssueChatBootstrap(client, queryKeys.issues.liveRuns("ABC-125"), "ABC-125", (b) => b.liveRuns as unknown as Array<{ id: string }>, read);
    const p2 = readFromIssueChatBootstrap(client, queryKeys.issues.liveRuns(issueUuid), issueUuid, (b) => b.liveRuns as unknown as Array<{ id: string }>, read);
    expect(read).toHaveBeenCalledTimes(1);
    resolveFirst([{ id: "run-125" }]);
    await expect(Promise.all([p1, p2])).resolves.toEqual([[{ id: "run-125" }], [{ id: "run-125" }]]);

    // After settlement, a subsequent refresh fetches fresh data.
    await expect(
      readFromIssueChatBootstrap(client, queryKeys.issues.liveRuns("ABC-125"), "ABC-125", (b) => b.liveRuns as unknown as Array<{ id: string }>, read),
    ).resolves.toEqual([{ id: "run-125-next" }]);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("does not coalesce receipt-sensitive slices like comment-inputs or work-products", async () => {
    let resolveFirst!: (value: Array<{ id: string }>) => void;
    const readFirst = vi.fn(() => new Promise<Array<{ id: string }>>((resolve) => { resolveFirst = resolve; }));
    const readFresh = vi.fn().mockResolvedValue([{ id: "post-steer-fact" }]);

    const commentInputsKey = ["issues", "comment-inputs", "ABC-126", "batch", ["c-1"]] as const;
    const p1 = readFromIssueChatBootstrap(client, commentInputsKey, "ABC-126", (b) => b.commentInputFacts as unknown as Array<{ id: string }>, readFirst);
    const p2 = readFromIssueChatBootstrap(client, commentInputsKey, "ABC-126", (b) => b.commentInputFacts as unknown as Array<{ id: string }>, readFresh);

    expect(readFirst).toHaveBeenCalledTimes(1);
    expect(readFresh).toHaveBeenCalledTimes(1);
    await expect(p2).resolves.toEqual([{ id: "post-steer-fact" }]);
    resolveFirst([{ id: "pre-steer-fact" }]);
    await expect(p1).resolves.toEqual([{ id: "pre-steer-fact" }]);
  });

  it("recovers an active subscriber if a peer caller with a closure-bound signal aborts", async () => {
    const issueUuid = idFor(127);
    client.setQueryData(queryKeys.issues.detail(issueUuid), {
      id: issueUuid,
      identifier: "ABC-127",
      companyId: "company-1",
    });

    const peerController = new AbortController();
    const peerRead = vi.fn(() => new Promise<Array<{ id: string }>>((_resolve, reject) => {
      peerController.signal.addEventListener("abort", () => {
        reject(new DOMException("The operation was aborted.", "AbortError"));
      }, { once: true });
    }));
    const activeRead = vi.fn().mockResolvedValue([{ id: "run-127" }]);
    const activeController = new AbortController();

    const pPeer = readFromIssueChatBootstrap(client, queryKeys.issues.liveRuns(issueUuid), issueUuid, (b) => b.liveRuns as unknown as Array<{ id: string }>, peerRead);
    const pActive = readFromIssueChatBootstrap(client, queryKeys.issues.liveRuns("ABC-127"), "ABC-127", (b) => b.liveRuns as unknown as Array<{ id: string }>, activeRead, { signal: activeController.signal });

    expect(peerRead).toHaveBeenCalledTimes(1);
    expect(activeRead).not.toHaveBeenCalled();

    peerController.abort();
    await expect(pPeer).rejects.toMatchObject({ name: "AbortError" });
    await expect(pActive).resolves.toEqual([{ id: "run-127" }]);
    expect(activeRead).toHaveBeenCalledTimes(1);
  });

  it("rejects promptly when aborted while waiting on an in-flight bootstrap", async () => {
    chatBootstrap.mockImplementationOnce(() => new Promise(() => {}));
    void loadIssueChatBootstraps(client, "company-1", ["ABC-128"]);
    await Promise.resolve();

    const controller = new AbortController();
    const ownRead = vi.fn();
    const pending = readFromIssueChatBootstrap(
      client,
      queryKeys.issues.liveRuns("ABC-128"),
      "ABC-128",
      (b) => b.liveRuns,
      ownRead,
      { signal: controller.signal },
    );

    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(ownRead).not.toHaveBeenCalled();
  });

  it("coalesces concurrent live-runs and active-run fallback reads across UUID and identifier aliases from agent-chat and agent-chats caches before issues.detail is seeded", async () => {
    const detailUuid = idFor(129);
    client.setQueryData(queryKeys.agentChats.detail("company-1", "user-1", "agent-a"), {
      id: detailUuid,
      identifier: "ABC-129",
      companyId: "company-1",
    });

    let resolveLiveRuns!: (value: Array<{ id: string }>) => void;
    const readLiveRuns = vi.fn(
      () => new Promise<Array<{ id: string }>>((resolve) => { resolveLiveRuns = resolve; }),
    );
    const p1 = readFromIssueChatBootstrap(client, queryKeys.issues.liveRuns("ABC-129"), "ABC-129", (b) => b.liveRuns as unknown as Array<{ id: string }>, readLiveRuns);
    const p2 = readFromIssueChatBootstrap(client, queryKeys.issues.liveRuns(detailUuid), detailUuid, (b) => b.liveRuns as unknown as Array<{ id: string }>, readLiveRuns);
    expect(readLiveRuns).toHaveBeenCalledTimes(1);
    resolveLiveRuns([{ id: "run-129" }]);
    await expect(Promise.all([p1, p2])).resolves.toEqual([[{ id: "run-129" }], [{ id: "run-129" }]]);

    const listUuid = idFor(130);
    client.setQueryData(queryKeys.agentChats.list("company-1", "user-1"), [
      { id: listUuid, identifier: "ABC-130", companyId: "company-1" },
    ]);

    let resolveActiveRun!: (value: { id: string } | null) => void;
    const readActiveRun = vi.fn(
      () => new Promise<{ id: string } | null>((resolve) => { resolveActiveRun = resolve; }),
    );
    const p3 = readFromIssueChatBootstrap(client, queryKeys.issues.activeRun("ABC-130"), "ABC-130", (b) => b.activeRun as unknown as { id: string } | null, readActiveRun);
    const p4 = readFromIssueChatBootstrap(client, queryKeys.issues.activeRun(listUuid), listUuid, (b) => b.activeRun as unknown as { id: string } | null, readActiveRun);
    expect(readActiveRun).toHaveBeenCalledTimes(1);
    resolveActiveRun({ id: "run-130" });
    await expect(Promise.all([p3, p4])).resolves.toEqual([{ id: "run-130" }, { id: "run-130" }]);
  });

  it("shares an in-flight chat-bootstrap across UUID and identifier aliases via agent-chats cache and keeps repeated lookups O(1) across large query caches", async () => {
    const DETAIL_COUNT = 300;
    const AGENT_CHAT_COUNT = 50;
    const CHAT_COUNT = 300;
    let propertyReads = 0;
    const maxReads = (DETAIL_COUNT + AGENT_CHAT_COUNT + CHAT_COUNT) * 6;
    const wrap = <T extends object>(base: T): T =>
      new Proxy(base, {
        get(target, prop, receiver) {
          if (typeof prop === "string" && ++propertyReads > maxReads) {
            throw new Error(`alias lookup exceeded linear budget (${propertyReads} > ${maxReads})`);
          }
          return Reflect.get(target, prop, receiver);
        },
      });

    // Seed a realistically large query cache across issues.detail, agent-chat, and agent-chats.
    for (let index = 0; index < DETAIL_COUNT; index += 1) {
      const uuid = idFor(1000 + index);
      client.setQueryData(
        queryKeys.issues.detail(uuid),
        wrap({ id: uuid, identifier: `TASK-${1000 + index}`, companyId: "company-1" }),
      );
    }
    for (let index = 0; index < AGENT_CHAT_COUNT; index += 1) {
      const uuid = idFor(2000 + index);
      client.setQueryData(
        queryKeys.agentChats.detail("company-1", "user-1", `agent-detail-${index}`),
        wrap({ id: uuid, identifier: `CHAT-${2000 + index}`, companyId: "company-1" }),
      );
    }
    const chats = Array.from({ length: CHAT_COUNT }, (_, index) =>
      wrap({
        id: idFor(200 + index),
        identifier: `ABC-${200 + index}`,
        companyId: "company-1",
      }),
    );
    client.setQueryData(queryKeys.agentChats.list("company-1", "user-1"), chats);

    const getQueriesDataSpy = vi.spyOn(client, "getQueriesData");
    const getAllSpy = vi.spyOn(client.getQueryCache(), "getAll");

    let resolveBootstrap!: (value: { items: ChatBootstrapItem[] }) => void;
    chatBootstrap.mockImplementationOnce(
      () => new Promise<{ items: ChatBootstrapItem[] }>((resolve) => { resolveBootstrap = resolve; }),
    );

    const targetUuid = idFor(450);
    const targetIdentifier = "ABC-450";
    void startIssueChatBootstrap(client, "company-1", targetUuid);
    void startIssueChatBootstrap(client, "company-1", targetIdentifier);
    await Promise.resolve();
    expect(chatBootstrap).toHaveBeenCalledTimes(1);

    const fallbackRead = vi.fn().mockResolvedValue([{ id: "fallback" }]);
    const liveRunsPromise = readFromIssueChatBootstrap(
      client,
      queryKeys.issues.liveRuns(targetIdentifier),
      targetIdentifier,
      (b) => b.liveRuns as unknown as Array<{ id: string }>,
      fallbackRead,
    );

    // Repeated lookups against the large cache must stay strictly O(1):
    // 0 getQueriesData scans, 0 additional getAll scans, and 0 extra property reads.
    const readsAfterIndex = propertyReads;
    const getAllCallsAfterIndex = getAllSpy.mock.calls.length;
    for (let i = 0; i < 50; i += 1) {
      void startIssueChatBootstrap(client, "company-1", targetIdentifier);
    }
    expect(getQueriesDataSpy).not.toHaveBeenCalled();
    expect(getAllSpy.mock.calls.length).toBe(getAllCallsAfterIndex);
    expect(propertyReads).toBe(readsAfterIndex);
    expect(chatBootstrap).toHaveBeenCalledTimes(1);

    resolveBootstrap({
      items: [item(targetUuid, { liveRuns: [{ id: "boot-run-450" }] as never })],
    });
    await expect(liveRunsPromise).resolves.toEqual([{ id: "boot-run-450" }]);
    expect(fallbackRead).not.toHaveBeenCalled();
  });

  it("evicts indexed aliases when their last owning query is removed even while unrelated queries remain cached", () => {
    const uuid = idFor(901);
    const identifier = "EVICT-901";
    client.setQueryData(queryKeys.auth.session, { user: { id: "user-1" } });
    client.setQueryData(queryKeys.agentChats.detail("company-1", "user-1", "agent-evict"), {
      id: uuid,
      identifier,
      companyId: "company-1",
    });
    client.setQueryData(queryKeys.agentChats.list("company-1", "user-1"), [
      { id: uuid, identifier, companyId: "company-1" },
    ]);

    expect(resolveCanonicalIssueId(client, identifier)).toBe(uuid);

    // Removing one owner keeps the alias alive while the other owner remains.
    client.removeQueries({ queryKey: queryKeys.agentChats.detail("company-1", "user-1", "agent-evict"), exact: true });
    expect(resolveCanonicalIssueId(client, identifier)).toBe(uuid);

    // Removing the last owner evicts the alias even though auth.session is still in cache.
    client.removeQueries({ queryKey: queryKeys.agentChats.list("company-1", "user-1"), exact: true });
    expect(resolveCanonicalIssueId(client, identifier)).toBe(identifier);
  });
});

describe("early agent chat bootstrap adoption", () => {
  function makeEarlyPayload(overrides: Partial<EarlyAgentChatBootstrapPayload> = {}): EarlyAgentChatBootstrapPayload {
    const boot = item("ABC-55");
    const chatIssue = {
      ...boot.issue,
      companyId: "company-1",
      conversationAgentId: "agent-codie",
      conversationUserId: "user-1",
    } as Issue;
    return {
      companyId: "company-1",
      userId: "user-1",
      agentRef: "codie",
      agent: { id: "agent-codie", companyId: "company-1", name: "Codie", urlKey: "codie" } as never,
      chat: chatIssue,
      bootstrap: { ...boot, ref: chatIssue.id, issue: chatIssue },
      ...overrides,
    };
  }

  it("adopts early agent chat bootstrap at app start, seeds chat & bootstrap caches, and suppresses duplicate chat-bootstrap fetches", async () => {
    const payload = makeEarlyPayload();
    (window as unknown as Record<string, unknown>)[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL] = {
      prefix: "PAP",
      agentRef: "codie",
      startedAt: Date.now(),
      promise: Promise.resolve(payload),
    };

    adoptHardLoadChatBootstrap(client);
    expect((window as unknown as Record<string, unknown>)[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL]).toBeUndefined();

    const handle = getAdoptedEarlyAgentChatBootstrap(client, "pap", "codie");
    expect(handle).not.toBeNull();
    await expect(handle!.promise).resolves.toEqual(payload);

    // Chat detail and issue chat-bootstrap caches are seeded.
    expect(client.getQueryData(queryKeys.agentChats.detail("company-1", "user-1", "agent-codie"))).toEqual(payload.chat);
    expect(client.getQueryData([...queryKeys.issues.detail(payload.chat!.id), "core"])).toMatchObject({ id: payload.chat!.id });
    expect(client.getQueryData(queryKeys.issues.liveRuns(payload.chat!.id))).toEqual([]);

    // Subsequent startIssueChatBootstrap reuses it with 0 network calls.
    await startIssueChatBootstrap(client, "company-1", payload.chat!.id, [payload.chat!.id, payload.chat!.identifier]);
    expect(chatBootstrap).not.toHaveBeenCalled();

    // A cold/unseeded read for the tracked issue shares the recently settled bootstrap with 0 fallback calls.
    const fallback = vi.fn().mockResolvedValue([{ id: "fallback" }]);
    const customSlice = await readFromIssueChatBootstrap(
      client,
      ["issues", "custom-early-slice", payload.chat!.id],
      payload.chat!.id,
      (b) => b.liveRuns,
      fallback,
    );
    expect(customSlice).toEqual([]);
    expect(fallback).not.toHaveBeenCalled();
  });

  it("rejects early agent chat bootstrap when session belongs to another user or has no user", async () => {
    const payload = makeEarlyPayload({ userId: "user-1" });
    client.setQueryData(queryKeys.auth.session, { user: { id: "user-other" } });
    (window as unknown as Record<string, unknown>)[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL] = {
      prefix: "PAP",
      agentRef: "codie",
      startedAt: Date.now(),
      promise: Promise.resolve(payload),
    };

    adoptHardLoadChatBootstrap(client);
    const handle = getAdoptedEarlyAgentChatBootstrap(client, "PAP", "codie");
    if (handle) {
      await expect(handle.promise).resolves.toBeNull();
    }
    expect(client.getQueryData(queryKeys.agentChats.detail("company-1", "user-1", "agent-codie"))).toBeUndefined();
    expect(getAdoptedEarlyAgentChatBootstrap(client, "PAP", "codie")).toBeNull();

    // Anonymous session (null) also revokes early bootstrap.
    resetIssueChatBootstrapsForTest();
    client.setQueryData(queryKeys.auth.session, null);
    (window as unknown as Record<string, unknown>)[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL] = {
      prefix: "PAP",
      agentRef: "codie",
      startedAt: Date.now(),
      promise: Promise.resolve(payload),
    };
    adoptHardLoadChatBootstrap(client);
    expect(getAdoptedEarlyAgentChatBootstrap(client, "PAP", "codie")).toBeNull();
  });

  it("ignores stale or non-matching prefix/agentRef early agent chat bootstraps", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const payload = makeEarlyPayload();
    (window as unknown as Record<string, unknown>)[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL] = {
      prefix: "PAP",
      agentRef: "codie",
      startedAt: Date.now(),
      promise: Promise.resolve(payload),
    };

    expect(getAdoptedEarlyAgentChatBootstrap(client, "OTHER", "codie")).toBeNull();
    expect(getAdoptedEarlyAgentChatBootstrap(client, "PAP", "other-agent")).toBeNull();
    expect(getAdoptedEarlyAgentChatBootstrap(client, "PAP", "codie")).not.toBeNull();

    vi.setSystemTime(Date.now() + ISSUE_CHAT_BOOTSTRAP_FRESH_MS + 1);
    expect(getAdoptedEarlyAgentChatBootstrap(client, "PAP", "codie")).toBeNull();
  });

  it("excludes the early-bootstrapped active chat from background warmup even when session resolves after bootstrap settles", async () => {
    const base = makeEarlyPayload();
    const lateChat = { ...base.chat!, conversationUserId: "user-late-session" } as Issue;
    const payload = makeEarlyPayload({
      userId: "user-late-session",
      chat: lateChat,
      bootstrap: { ...base.bootstrap!, issue: lateChat },
    });
    (window as unknown as Record<string, unknown>)[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL] = {
      prefix: "DEMO",
      agentRef: "codie",
      startedAt: Date.now(),
      promise: Promise.resolve(payload),
    };

    // Session is NOT loaded yet when early bootstrap resolves.
    adoptHardLoadChatBootstrap(client);
    const handle = getAdoptedEarlyAgentChatBootstrap(client, "DEMO", "codie");
    await handle!.promise;

    // Now session loads and one query key on the active chat is invalidated so
    // hasFreshIssueChatFirstFrame alone would return false.
    client.setQueryData(queryKeys.auth.session, { user: { id: "user-late-session" } });
    await client.invalidateQueries({ queryKey: queryKeys.issues.liveRuns(payload.chat!.id) });

    // Background warmup must still skip the active chat (keyed by payload.userId)
    // and only fetch genuinely cold other tasks.
    await loadIssueChatBootstraps(
      client,
      "company-1",
      [
        { id: payload.chat!.id, identifier: payload.chat!.identifier },
        { id: "other-chat-id", identifier: "ABC-99" },
      ],
      { background: true },
    );

    expect(chatBootstrap).toHaveBeenCalledTimes(1);
    expect(chatBootstrap).toHaveBeenCalledWith("company-1", ["other-chat-id"]);
  });

  it("defers coordinated background chat-bootstrap while early agent-chat bootstrap is in flight and during initial settle", async () => {
    vi.useFakeTimers();
    const payload = makeEarlyPayload({ userId: "user-1" });
    let resolveEarly!: (value: EarlyAgentChatBootstrapPayload | null) => void;
    const earlyPromise = new Promise<EarlyAgentChatBootstrapPayload | null>((resolve) => {
      resolveEarly = resolve;
    });
    (window as unknown as Record<string, unknown>)[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL] = {
      prefix: "DEMO",
      agentRef: "codie",
      startedAt: Date.now(),
      promise: earlyPromise,
    };

    adoptHardLoadChatBootstrap(client);
    const stop = scheduleBackgroundIssueChatBootstrap(client, {
      companyId: "company-1",
      priority: "sidebar",
      getTargets: () => [
        { id: payload.chat!.id, identifier: payload.chat!.identifier },
        { id: "cold-other-id", identifier: "ABC-77" },
      ],
    });

    try {
      // While early agent-chat bootstrap is in flight, no background chat-bootstrap may fire.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(chatBootstrap).not.toHaveBeenCalled();

      // Early bootstrap resolves; background warmup must stay deferred during the initial 2s load window.
      resolveEarly(payload);
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(1_500);
      expect(chatBootstrap).not.toHaveBeenCalled();

      // After the post-settle defer window elapses, background warmup runs once
      // and excludes the active chat seeded by the early bootstrap.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(chatBootstrap).toHaveBeenCalledTimes(1);
      expect(chatBootstrap).toHaveBeenCalledWith("company-1", ["cold-other-id"]);
    } finally {
      stop();
    }
  });

  it("recovers background chat-bootstrap preloads when an early agent-chat bootstrap stalls past the share deadline", async () => {
    vi.useFakeTimers();
    const neverSettlingEarly = new Promise<EarlyAgentChatBootstrapPayload | null>(() => {});
    (window as unknown as Record<string, unknown>)[EARLY_AGENT_CHAT_BOOTSTRAP_GLOBAL] = {
      prefix: "DEMO",
      agentRef: "codie",
      startedAt: Date.now(),
      promise: neverSettlingEarly,
    };

    adoptHardLoadChatBootstrap(client);
    const stop = scheduleBackgroundIssueChatBootstrap(client, {
      companyId: "company-1",
      priority: "sidebar",
      getTargets: () => [{ id: "cold-after-stall", identifier: "ABC-88" }],
    });

    try {
      // Stays deferred while within the early share deadline.
      await vi.advanceTimersByTimeAsync(CHAT_BOOTSTRAP_SHARE_DEADLINE_MS - 500);
      expect(chatBootstrap).not.toHaveBeenCalled();

      // Once the early bootstrap exceeds the share deadline, settle + defer completes and preloads run.
      await vi.advanceTimersByTimeAsync(4_000);
      expect(chatBootstrap).toHaveBeenCalledTimes(1);
      expect(chatBootstrap).toHaveBeenCalledWith("company-1", ["cold-after-stall"]);
    } finally {
      stop();
    }
  });
});
