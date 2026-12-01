import type { LinearBridgeClient, LinearBridgeIssue, LinearBridgeProject } from "../../services/linear-bridge/linear-client.js";
import type { LinearWorkflowState } from "../../services/linear-bridge/mapping.js";

// Invented Linear data for the project bridge tests. Nothing here talks to Linear.

export const STATES: LinearWorkflowState[] = [
  { id: "st-triage", name: "Triage", type: "triage", position: 0 },
  { id: "st-backlog", name: "Backlog", type: "backlog", position: 1 },
  { id: "st-todo", name: "Todo", type: "unstarted", position: 2 },
  { id: "st-progress", name: "In Progress", type: "started", position: 3 },
  { id: "st-review", name: "In Review", type: "started", position: 4 },
  { id: "st-done", name: "Done", type: "completed", position: 5 },
  { id: "st-canceled", name: "Canceled", type: "canceled", position: 6 },
  { id: "st-duplicate", name: "Duplicate", type: "canceled", position: 7 },
];
export const state = (id: string) => {
  const s = STATES.find((x) => x.id === id)!;
  return { id: s.id, name: s.name, type: s.type };
};

export function linearIssue(n: number, overrides: Partial<LinearBridgeIssue> = {}): LinearBridgeIssue {
  return {
    id: `lin-issue-${n}`,
    identifier: `ACME-${n}`,
    title: `Linear issue ${n}`,
    description: `Body of ${n}`,
    url: `https://linear.app/acme/issue/ACME-${n}/linear-issue-${n}`,
    priority: 3,
    createdAt: `2026-10-0${Math.min(n, 9)}T00:00:00.000Z`,
    updatedAt: "2026-11-02T00:00:00.000Z",
    archivedAt: null,
    state: state("st-todo"),
    labels: [],
    comments: [],
    ...overrides,
  };
}

/** A pretend Linear: holds issues, records every call, supports only the bridge's three mutations. */
export function fakeLinear(initial: LinearBridgeIssue[], states: LinearWorkflowState[] = STATES, project?: LinearBridgeProject) {
  const issues = new Map(initial.map((i) => [i.id, structuredClone(i)]));
  let nextId = 100;
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const client: LinearBridgeClient = {
    async getProject(ref) {
      calls.push({ method: "getProject", args: [ref] });
      return project && (ref === project.id || project.url?.endsWith(ref) || project.url?.includes(ref)) ? project : null;
    },
    async listProjects() {
      calls.push({ method: "listProjects", args: [] });
      return project ? [project] : [];
    },
    async listProjectIssues(projectId) {
      calls.push({ method: "listProjectIssues", args: [projectId] });
      return [...issues.values()].map((i) => structuredClone(i));
    },
    async listTeamStates(teamId) {
      calls.push({ method: "listTeamStates", args: [teamId] });
      return states;
    },
    async createIssue(input) {
      calls.push({ method: "createIssue", args: [input] });
      const n = nextId++;
      const created = linearIssue(n, {
        title: input.title,
        description: input.description,
        priority: input.priority,
        state: input.stateId ? state(input.stateId) : state("st-todo"),
        createdAt: "2026-11-10T00:00:00.000Z",
      });
      issues.set(created.id, created);
      return { id: created.id, identifier: created.identifier, url: created.url, title: created.title, description: created.description, priority: created.priority, updatedAt: created.updatedAt, state: created.state };
    },
    async updateIssue(id, input) {
      calls.push({ method: "updateIssue", args: [id, input] });
      const issue = issues.get(id)!;
      if (input.title !== undefined) issue.title = input.title.trim();
      if (input.description !== undefined) issue.description = input.description;
      if (input.stateId !== undefined) issue.state = state(input.stateId);
      return { id, identifier: issue.identifier, url: issue.url, title: issue.title, description: issue.description, updatedAt: issue.updatedAt, state: issue.state };
    },
    async createComment(issueId, body) {
      calls.push({ method: "createComment", args: [issueId, body] });
      const id = `lin-comment-${nextId++}`;
      issues.get(issueId)!.comments.push({ id, body, createdAt: "2026-11-11T00:00:00.000Z", authorName: "Bridge Bot" });
      return { id, createdAt: "2026-11-11T00:00:00.000Z" };
    },
  };
  return { client, issues, calls, mutations: () => calls.filter((c) => ["createIssue", "updateIssue", "createComment"].includes(c.method)) };
}
