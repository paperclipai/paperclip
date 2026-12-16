import { describe, expect, it } from "vitest";
import type { Agent, Project } from "@paperclipai/shared";
import type { RecentTaskEntry } from "./recent-tasks";
import {
  buildCoordinatorRecents,
  recordProjectRecentVisit,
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
  it("seeds an unseen project by updatedAt and keeps the entry stable on revisit", () => {
    const scope = "company-1:user-1";
    const initial: CoordinatorProjectVisits = { scope, entries: {} };
    const project = makeProject("proj-1", 5_000);

    const first = recordProjectRecentVisit(initial, scope, project, 10_000);
    expect(first).toEqual({ scope, entries: { "proj-1": 5_000 } });

    // Revisiting/clicking the same project must not bump its timestamp or replace state.
    const revisit = recordProjectRecentVisit(first, scope, project, 20_000);
    expect(revisit).toBe(first);
    expect(revisit.entries["proj-1"]).toBe(5_000);

    // Falls back to `now` when updatedAt is epoch 0 / invalid.
    const noTimestamp = makeProject("proj-no-ts", 0);
    const second = recordProjectRecentVisit(first, scope, noTimestamp, 15_000);
    expect(second.entries["proj-no-ts"]).toBe(15_000);
    expect(recordProjectRecentVisit(second, scope, noTimestamp, 25_000)).toBe(second);

    // Switching scopes clears prior scope entries.
    const otherScope = recordProjectRecentVisit(second, "company-2:user-1", project, 30_000);
    expect(otherScope).toEqual({ scope: "company-2:user-1", entries: { "proj-1": 5_000 } });
  });

  it("interleaves tasks, chats, and projects by activity without re-sorting on click", () => {
    const scope = "company-1:user-1";
    const agent = makeAgent("agent-1", "Chief of Staff");
    const projectA = makeProject("proj-a", 1_500);
    const projectB = makeProject("proj-b", 3_500);
    let projectVisits: CoordinatorProjectVisits = { scope, entries: {} };
    projectVisits = recordProjectRecentVisit(projectVisits, scope, projectA, 9_000);
    projectVisits = recordProjectRecentVisit(projectVisits, scope, projectB, 9_100);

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
      "chat:chat-speko",
      "project:proj-open",
      "task:22222222-2222-4222-8222-222222222222",
    ]);
  });
});
