import type { Agent, Issue, Project } from "@paperclipai/shared";
import { agentChatPinKey, projectPinKey, taskPinKey } from "./navigation-pin-keys";
import { parseRecentActivityTimestamp, type RecentTaskEntry } from "./recent-tasks";

export interface CoordinatorProjectVisits {
  scope: string;
  entries: Record<string, number>;
}

export type CoordinatorRecentItem =
  | { kind: "task"; id: string; time: number; task: RecentTaskEntry }
  | { kind: "chat"; id: string; time: number; agent: Agent }
  | { kind: "project"; id: string; time: number; project: Project };

export function recordProjectRecentVisit(
  previous: CoordinatorProjectVisits,
  scope: string,
  project: Pick<Project, "id" | "updatedAt">,
  now = Date.now(),
): CoordinatorProjectVisits {
  const scopedEntries = previous.scope === scope ? previous.entries : {};
  if (previous.scope === scope && Object.prototype.hasOwnProperty.call(scopedEntries, project.id)) {
    return previous;
  }
  const seededAt = parseRecentActivityTimestamp(project.updatedAt) ?? now;
  return {
    scope,
    entries: { ...scopedEntries, [project.id]: seededAt },
  };
}

export function buildCoordinatorRecents({
  agents,
  chats,
  recentTasks,
  projects,
  projectVisits,
  scope,
  pinnedKeys,
}: {
  agents: readonly Agent[];
  chats: readonly Pick<Issue, "id" | "conversationAgentId" | "updatedAt">[];
  recentTasks: readonly RecentTaskEntry[];
  projects: readonly Project[];
  projectVisits: CoordinatorProjectVisits;
  scope: string;
  pinnedKeys?: ReadonlySet<string>;
}): CoordinatorRecentItem[] {
  const roster = new Map(agents.map(agent => [agent.id, agent]));
  const taskRows: CoordinatorRecentItem[] = [];
  for (const task of recentTasks) {
    if (pinnedKeys?.has(taskPinKey(task.companyId, task.id))) continue;
    taskRows.push({
      kind: "task",
      id: task.id,
      time: task.recordedAt,
      task,
    });
  }
  const chatRows: CoordinatorRecentItem[] = [];
  for (const chat of chats) {
    const agent = chat.conversationAgentId ? roster.get(chat.conversationAgentId) : null;
    if (!agent) continue;
    if (pinnedKeys?.has(agentChatPinKey(agent.companyId, agent.id))) continue;
    chatRows.push({
      kind: "chat",
      id: chat.id,
      time: parseRecentActivityTimestamp(chat.updatedAt) ?? 0,
      agent,
    });
  }
  const projectRows: CoordinatorRecentItem[] = [];
  if (projectVisits.scope === scope) {
    for (const project of projects) {
      if (!Object.prototype.hasOwnProperty.call(projectVisits.entries, project.id)) continue;
      if (pinnedKeys?.has(projectPinKey(project))) continue;
      const recordedTime = projectVisits.entries[project.id]!;
      const updatedTime = parseRecentActivityTimestamp(project.updatedAt);
      projectRows.push({
        kind: "project",
        id: project.id,
        time: updatedTime !== null ? Math.max(recordedTime, updatedTime) : recordedTime,
        project,
      });
    }
  }
  return [...taskRows, ...chatRows, ...projectRows].sort((a, b) => b.time - a.time);
}
