// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, Project } from "@paperclipai/shared";
import type { RecentTaskEntry } from "./recent-tasks";
import {
  COORDINATOR_PROJECT_VISITS_STORAGE_PREFIX,
  MAX_COORDINATOR_PROJECT_VISITS,
  buildCoordinatorRecents,
  getCoordinatorProjectVisitsScope,
  persistCoordinatorProjectVisit,
  readCoordinatorProjectVisits,
  recordProjectRecentVisit,
  resetCoordinatorProjectVisitsForTests,
  subscribeCoordinatorProjectVisits,
  type CoordinatorProjectVisits,
} from "./coordinator-recents";

const makeAgent = (id: string, name = `Agent ${id}`): Agent => ({
  id,
  companyId: "company-1",
  name,
  urlKey: id,
  role: "engineer",
  title: name,
  icon: null,
  status: "idle",
  reportsTo: null,
  capabilities: null,
  adapterType: "claude_local",
  adapterConfig: {},
  runtimeConfig: {},
  budgetMonthlyCents: 0,
  spentMonthlyCents: 0,
  pauseReason: null,
  pausedAt: null,
  permissions: { canCreateAgents: false },
  lastHeartbeatAt: null,
  metadata: null,
  createdAt: new Date(1_000),
  updatedAt: new Date(1_000),
});

const makeProject = (id: string, updatedAt: number): Project => ({
  id,
  companyId: "company-1",
  urlKey: id,
  goalId: null,
  goalIds: [],
  goals: [],
  name: `Project ${id}`,
  description: null,
  status: "in_progress",
  leadAgentId: null,
  targetDate: null,
  color: null,
  icon: null,
  env: null,
  pauseReason: null,
  pausedAt: null,
  executionWorkspacePolicy: null,
  codebase: {
    workspaceId: null,
    repoUrl: null,
    repoRef: null,
    defaultRef: null,
    repoName: null,
    localFolder: null,
    managedFolder: "",
    effectiveLocalFolder: "",
    origin: "managed_checkout",
  },
  workspaces: [],
  primaryWorkspace: null,
  archivedAt: null,
  createdAt: new Date(1_000),
  updatedAt: new Date(updatedAt),
});

const makeTask = (id: string, recordedAt: number): RecentTaskEntry => ({
  id,
  companyId: "company-1",
  title: `Task ${id}`,
  identifier: `PAP-${id}`,
  status: "todo",
  recordedAt,
});

describe("CoordinatorSidebar Recents ordering", () => {
  beforeEach(() => {
    localStorage.clear();
    resetCoordinatorProjectVisitsForTests();
  });

  afterEach(() => {
    localStorage.clear();
    resetCoordinatorProjectVisitsForTests();
    vi.restoreAllMocks();
  });

  it("records an unseen project visit at visit time (or newer updatedAt) and keeps the entry stable on revisit", () => {
    const scope = "company-1:user-1";
    const initial: CoordinatorProjectVisits = { scope, entries: {} };
    const olderProject = makeProject("proj-1", 5_000);

    // Visiting an older project surfaces it at visit time rather than burying it at its old updatedAt.
    const first = recordProjectRecentVisit(initial, scope, olderProject, 10_000);
    expect(first).toEqual({ scope, entries: { "proj-1": 10_000 } });

    // Revisiting/clicking the same project must not bump its timestamp or replace state.
    const revisit = recordProjectRecentVisit(first, scope, olderProject, 20_000);
    expect(revisit).toBe(first);
    expect(revisit.entries["proj-1"]).toBe(10_000);

    // A project whose updatedAt is ahead of local clock keeps the newer timestamp.
    const aheadProject = makeProject("proj-ahead", 18_000);
    const second = recordProjectRecentVisit(first, scope, aheadProject, 15_000);
    expect(second.entries["proj-ahead"]).toBe(18_000);
    expect(recordProjectRecentVisit(second, scope, aheadProject, 25_000)).toBe(second);

    // Falls back to `now` when updatedAt is epoch 0 / invalid.
    const noTimestamp = makeProject("proj-no-ts", 0);
    const third = recordProjectRecentVisit(second, scope, noTimestamp, 15_000);
    expect(third.entries["proj-no-ts"]).toBe(15_000);
    expect(recordProjectRecentVisit(third, scope, noTimestamp, 25_000)).toBe(third);

    // Switching scopes clears prior scope entries.
    const otherScope = recordProjectRecentVisit(third, "company-2:user-1", olderProject, 30_000);
    expect(otherScope).toEqual({ scope: "company-2:user-1", entries: { "proj-1": 30_000 } });
  });

  it("interleaves tasks, chats, and projects by activity without re-sorting on click", () => {
    const scope = "company-1:user-1";
    const agent = makeAgent("agent-1", "Chief of Staff");
    const projectA = makeProject("proj-a", 1_500);
    const projectB = makeProject("proj-b", 3_500);
    let projectVisits: CoordinatorProjectVisits = { scope, entries: {} };
    projectVisits = recordProjectRecentVisit(projectVisits, scope, projectA, 1_500);
    projectVisits = recordProjectRecentVisit(projectVisits, scope, projectB, 3_500);

    const tasks = [makeTask("task-new", 4_000), makeTask("task-old", 1_000)];
    const chats = [{ id: "chat-1", conversationAgentId: agent.id, updatedAt: new Date(2_500) }];

    const beforeClick = buildCoordinatorRecents({
      agents: [agent],
      chats,
      recentTasks: tasks,
      projects: [projectA, projectB],
      projectVisits,
      scope,
    });
    expect(beforeClick.map((item) => `${item.kind}:${item.id}`)).toEqual([
      "task:task-new",
      "project:proj-b",
      "chat:chat-1",
      "project:proj-a",
      "task:task-old",
    ]);

    // Clicking an older project does not move it to the top.
    projectVisits = recordProjectRecentVisit(projectVisits, scope, projectA, 99_000);
    const afterClick = buildCoordinatorRecents({
      agents: [agent],
      chats,
      recentTasks: tasks,
      projects: [projectA, projectB],
      projectVisits,
      scope,
    });
    expect(afterClick.map((item) => `${item.kind}:${item.id}`)).toEqual(
      beforeClick.map((item) => `${item.kind}:${item.id}`),
    );

    // Real activity on a chat, task, or project moves that item to the top.
    const afterActivity = buildCoordinatorRecents({
      agents: [agent],
      chats: [{ id: "chat-1", conversationAgentId: agent.id, updatedAt: new Date(5_000) }],
      recentTasks: [makeTask("task-new", 4_000), makeTask("task-old", 6_000)],
      projects: [makeProject("proj-a", 7_000), projectB],
      projectVisits,
      scope,
    });
    expect(afterActivity.map((item) => `${item.kind}:${item.id}`)).toEqual([
      "project:proj-a",
      "task:task-old",
      "chat:chat-1",
      "task:task-new",
      "project:proj-b",
    ]);
  });

  it("persists visited projects per company/user scope, caps entries, and notifies subscribers", () => {
    const scope = getCoordinatorProjectVisitsScope("company-1", "user-1");
    const otherScope = getCoordinatorProjectVisitsScope("company-2", "user-1");
    const listener = vi.fn();
    const unsubscribe = subscribeCoordinatorProjectVisits(scope, listener);

    const projectA = makeProject("proj-a", 1_000);
    persistCoordinatorProjectVisit("company-1", "user-1", projectA, 5_000);
    expect(listener).toHaveBeenCalledTimes(1);

    // Revisiting the same project is a no-op and does not fire another notification.
    persistCoordinatorProjectVisit("company-1", "user-1", projectA, 9_000);
    expect(listener).toHaveBeenCalledTimes(1);

    // Persisted entries survive a fresh in-memory cache reset (simulating a page reload).
    resetCoordinatorProjectVisitsForTests();
    const reloaded = readCoordinatorProjectVisits(scope);
    expect(reloaded).toEqual({ scope, entries: { "proj-a": 5_000 } });
    expect(readCoordinatorProjectVisits(otherScope)).toEqual({ scope: otherScope, entries: {} });

    // Stable object reference across repeated reads when storage has not changed.
    expect(readCoordinatorProjectVisits(scope)).toBe(reloaded);

    // Cross-tab storage events invalidate cache and notify listeners.
    const storageKey = `${COORDINATOR_PROJECT_VISITS_STORAGE_PREFIX}${encodeURIComponent(scope)}`;
    localStorage.setItem(storageKey, JSON.stringify({ "proj-a": 5_000, "proj-b": 8_000 }));
    window.dispatchEvent(new StorageEvent("storage", { key: storageKey }));
    expect(listener).toHaveBeenCalledTimes(2);
    expect(readCoordinatorProjectVisits(scope).entries).toEqual({ "proj-a": 5_000, "proj-b": 8_000 });

    // Capping retains only the newest MAX_COORDINATOR_PROJECT_VISITS entries.
    for (let index = 0; index < MAX_COORDINATOR_PROJECT_VISITS + 5; index += 1) {
      persistCoordinatorProjectVisit("company-1", "user-1", makeProject(`proj-cap-${index}`, 100), 10_000 + index);
    }
    const capped = readCoordinatorProjectVisits(scope);
    expect(Object.keys(capped.entries)).toHaveLength(MAX_COORDINATOR_PROJECT_VISITS);
    expect(capped.entries[`proj-cap-${MAX_COORDINATOR_PROJECT_VISITS + 4}`]).toBe(
      10_000 + MAX_COORDINATOR_PROJECT_VISITS + 4,
    );
    expect(capped.entries["proj-a"]).toBeUndefined();

    unsubscribe();
  });

  it("falls back to in-memory storage when localStorage throws", () => {
    const scope = getCoordinatorProjectVisitsScope("company-1", "user-1");
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("storage disabled");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("storage disabled");
    });

    persistCoordinatorProjectVisit("company-1", "user-1", makeProject("proj-mem", 1_000), 7_000);
    expect(readCoordinatorProjectVisits(scope)).toEqual({ scope, entries: { "proj-mem": 7_000 } });
  });

  it("keeps visits visible when storage is full (only setItem throws)", () => {
    const scope = getCoordinatorProjectVisitsScope("company-1", "user-1");
    const storageKey = `${COORDINATOR_PROJECT_VISITS_STORAGE_PREFIX}${encodeURIComponent(scope)}`;
    localStorage.setItem(storageKey, JSON.stringify({ "proj-existing": 3_000 }));

    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("QuotaExceededError", "QuotaExceededError");
    });

    persistCoordinatorProjectVisit("company-1", "user-1", makeProject("proj-new", 1_000), 8_000);
    const visits = readCoordinatorProjectVisits(scope);
    expect(visits).toEqual({
      scope,
      entries: { "proj-existing": 3_000, "proj-new": 8_000 },
    });
    expect(readCoordinatorProjectVisits(scope)).toBe(visits);
  });

  it("reconciles concurrent cross-tab writes without losing visits or looping", () => {
    const scope = getCoordinatorProjectVisitsScope("company-1", "user-1");
    const storageKey = `${COORDINATOR_PROJECT_VISITS_STORAGE_PREFIX}${encodeURIComponent(scope)}`;
    const listener = vi.fn();
    const unsubscribe = subscribeCoordinatorProjectVisits(scope, listener);

    // Tab A records proj-a.
    persistCoordinatorProjectVisit("company-1", "user-1", makeProject("proj-a", 1_000), 5_000);
    expect(listener).toHaveBeenCalledTimes(1);

    // Tab B concurrently overwrites storage with only proj-b.
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
    const concurrentPayload = JSON.stringify({ "proj-b": 6_000 });
    localStorage.setItem(storageKey, concurrentPayload);
    setItemSpy.mockClear();

    window.dispatchEvent(new StorageEvent("storage", { key: storageKey, newValue: concurrentPayload }));

    // Tab A reconciles and restores proj-a alongside proj-b in storage.
    expect(setItemSpy).toHaveBeenCalledTimes(1);
    const reconciledRaw = localStorage.getItem(storageKey)!;
    expect(JSON.parse(reconciledRaw)).toEqual({ "proj-a": 5_000, "proj-b": 6_000 });
    expect(readCoordinatorProjectVisits(scope).entries).toEqual({ "proj-a": 5_000, "proj-b": 6_000 });

    // Receiving the already-reconciled payload does not trigger another write.
    setItemSpy.mockClear();
    window.dispatchEvent(new StorageEvent("storage", { key: storageKey, newValue: reconciledRaw }));
    expect(setItemSpy).not.toHaveBeenCalled();

    unsubscribe();
  });

  it("ignores other scopes, tolerates invalid chat timestamps, and scans large collections linearly", () => {
    const scope = "company-1:user-1";
    const agents = Array.from({ length: 150 }, (_, index) => makeAgent(`agent-${index}`));
    const chats = agents.map((agent, index) => ({
      id: `chat-${index}`,
      conversationAgentId: agent.id,
      updatedAt: index === 0 ? new Date("invalid") : new Date(10_000 + index * 3),
    }));
    const recentTasks = Array.from({ length: 150 }, (_, index) =>
      makeTask(`task-${index}`, 10_000 + index * 3 + 1),
    );
    const projects = Array.from({ length: 150 }, (_, index) =>
      makeProject(`proj-${index}`, 10_000 + index * 3 + 2),
    );
    const projectVisits: CoordinatorProjectVisits = {
      scope,
      entries: Object.fromEntries(projects.map((project, index) => [project.id, 10_000 + index * 3 + 2])),
    };

    let reads = 0;
    const maxReads = (agents.length + chats.length + recentTasks.length + projects.length) * 3;
    const bounded = <T,>(items: T[]): T[] =>
      new Proxy(items, {
        get(target, property, receiver) {
          if (typeof property === "string" && /^\d+$/.test(property)) {
            reads += 1;
            if (reads > maxReads) {
              throw new Error(`Recents builder exceeded linear read budget (${reads} > ${maxReads})`);
            }
          }
          return Reflect.get(target, property, receiver);
        },
      });

    const sorted = buildCoordinatorRecents({
      agents: bounded(agents),
      chats: bounded(chats),
      recentTasks: bounded(recentTasks),
      projects: bounded(projects),
      projectVisits,
      scope,
    });
    expect(sorted).toHaveLength(450);
    expect(reads).toBeLessThanOrEqual(maxReads);
    expect(sorted[0]).toMatchObject({ kind: "project", id: "proj-149" });
    expect(sorted.at(-1)).toMatchObject({ kind: "chat", id: "chat-0", time: 0 });
    for (let index = 1; index < sorted.length; index += 1) {
      expect(sorted[index - 1]!.time).toBeGreaterThanOrEqual(sorted[index]!.time);
    }

    const largePinnedKeys = new Set<string>();
    for (let index = 0; index < 150; index += 2) {
      largePinnedKeys.add(`task:company-1:task-${index}`);
      largePinnedKeys.add(`agent-chat:company-1:agent-${index}`);
      largePinnedKeys.add(`project:company-1:proj-${index}`);
    }

    reads = 0;
    const filtered = buildCoordinatorRecents({
      agents: bounded(agents),
      chats: bounded(chats),
      recentTasks: bounded(recentTasks),
      projects: bounded(projects),
      projectVisits,
      scope,
      pinnedKeys: largePinnedKeys,
    });
    expect(filtered).toHaveLength(225);
    expect(reads).toBeLessThanOrEqual(maxReads);
    expect(filtered[0]).toMatchObject({ kind: "project", id: "proj-149" });
    expect(filtered.at(-1)).toMatchObject({ kind: "chat", id: "chat-1" });
    for (const item of filtered) {
      const index = Number(item.id.split("-")[1]);
      expect(index % 2).toBe(1);
    }
    for (let index = 1; index < filtered.length; index += 1) {
      expect(filtered[index - 1]!.time).toBeGreaterThanOrEqual(filtered[index]!.time);
    }

    const wrongScope = buildCoordinatorRecents({
      agents,
      chats: [],
      recentTasks: [],
      projects,
      projectVisits,
      scope: "company-2:user-1",
    });
    expect(wrongScope).toEqual([]);
  });

  it("excludes pinned tasks, chats, and projects without hiding items pinned in other companies", () => {
    const scope = "company-1:user-1";
    const codie = makeAgent("agent-codie", "Codie");
    const mayer = makeAgent("agent-mayer", "Mayer");
    const speko = makeAgent("agent-speko", "Speko");
    const pinnedProject = makeProject("proj-pinned", 4_500);
    const unpinnedProject = makeProject("proj-open", 2_500);
    let projectVisits: CoordinatorProjectVisits = { scope, entries: {} };
    projectVisits = recordProjectRecentVisit(projectVisits, scope, pinnedProject, 9_000);
    projectVisits = recordProjectRecentVisit(projectVisits, scope, unpinnedProject, 9_100);

    const pinnedTask = makeTask("11111111-1111-4111-8111-111111111111", 5_000);
    const unpinnedTask = makeTask("22222222-2222-4222-8222-222222222222", 1_500);
    const chats = [
      { id: "chat-codie", conversationAgentId: codie.id, updatedAt: new Date(4_000) },
      { id: "chat-mayer", conversationAgentId: mayer.id, updatedAt: new Date(3_500) },
      { id: "chat-speko", conversationAgentId: speko.id, updatedAt: new Date(3_000) },
    ];

    const pinnedKeys = new Set([
      "task:company-1:11111111-1111-4111-8111-111111111111",
      "agent-chat:company-1:agent-codie",
      "agent-chat:company-1:agent-mayer",
      "project:company-1:proj-pinned",
      "task:company-2:22222222-2222-4222-8222-222222222222",
      "agent-chat:company-2:agent-speko",
      "project:company-2:proj-open",
    ]);

    const result = buildCoordinatorRecents({
      agents: [codie, mayer, speko],
      chats,
      recentTasks: [pinnedTask, unpinnedTask],
      projects: [pinnedProject, unpinnedProject],
      projectVisits,
      scope,
      pinnedKeys,
    });

    expect(result.map((item) => `${item.kind}:${item.id}`)).toEqual([
      "project:proj-open",
      "chat:chat-speko",
      "task:22222222-2222-4222-8222-222222222222",
    ]);
  });
});
