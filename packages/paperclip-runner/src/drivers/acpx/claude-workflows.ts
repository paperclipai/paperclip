import type { CanonicalProviderEvent } from "../../provider-events.js";
import { acpxOpaqueToolItemId } from "../../claude-subagent-lineage.js";

/**
 * Claude background workflows (the `Workflow` tool) over claude-agent-acp's
 * `async_task_*` updates.
 *
 * A workflow outlives the turn that launched it, so its updates arrive both
 * inside a turn and while the Runner waits for Claude's own next turn. Each
 * progress update carries, through Paperclip's claude-agent-acp patch, a full
 * snapshot of the phases and agents. This tracker turns that snapshot into a
 * `paperclip.delegation.v1` event whose children are the workflow's agents.
 *
 * Every event is stored, and the provider reports every tool call of every
 * agent. A change of state is published within a second; a change of counters
 * alone waits for the slower interval. Timers exist only while something is
 * unpublished.
 */
export const WORKFLOW_STATE_INTERVAL_MS = 1_000;
export const WORKFLOW_COUNTER_INTERVAL_MS = 15_000;
const MAX_WORKFLOWS = 64;
const MAX_CHILDREN = 64;
const MAX_PHASES = 64;

type Status = "running" | "waiting" | "completed" | "failed" | "interrupted";
type Phase = { index: number; title: string };
type Agent = {
  index: number;
  label: string;
  phase: number | null;
  model: string | null;
  status: Status;
  startedAtMs: number | null;
  durationMs: number | null;
  tokens: number | null;
  toolCalls: number | null;
  activity: string | null;
};
type Workflow = {
  toolCallId: string | null;
  name: string;
  description: string | null;
  startedAtMs: number;
  status: Status;
  phases: Phase[];
  agents: Agent[];
  delegationId: string | null;
  publishedState: string | null;
  timer: ReturnType<typeof setTimeout> | undefined;
  dueAtMs: number;
};

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const records = (value: unknown): Array<Record<string, unknown>> => Array.isArray(value) ? value.map(record) : [];
const text = (value: unknown, max: number): string | null =>
  typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null;
const count = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER ? Math.floor(value) : null;

const TASK_STATUS: Record<string, Status> = {
  running: "running", paused: "waiting", completed: "completed", failed: "failed", stopped: "interrupted",
};
const settled = (status: Status): boolean => status !== "running" && status !== "waiting";

function agentStatus(entry: Record<string, unknown>): Status {
  if (text(entry.error, 1)) return "failed";
  if (entry.state === "done") return "completed";
  // Claude lists an agent as soon as the script asks for it; one held back by
  // the concurrency limit has no start time yet.
  return count(entry.startedAt) === null ? "waiting" : "running";
}

function parseAgent(entry: Record<string, unknown>): Agent | null {
  const index = count(entry.index);
  if (index === null) return null;
  const tool = text(entry.lastToolName, 160);
  const summary = text(entry.lastToolSummary, 400);
  return {
    index,
    label: text(entry.label, 400) ?? `Agent ${index}`,
    phase: count(entry.phaseIndex),
    model: text(entry.model, 240),
    status: agentStatus(entry),
    startedAtMs: count(entry.startedAt),
    durationMs: count(entry.durationMs),
    tokens: count(entry.tokens),
    toolCalls: count(entry.toolCalls),
    activity: text(entry.error, 400) ?? (tool && summary ? `${tool}: ${summary}` : tool ?? summary),
  };
}

/** Keep the rows a person acts on when a workflow has more agents than one event carries. */
function boundedAgents(agents: readonly Agent[]): Agent[] {
  if (agents.length <= MAX_CHILDREN) return [...agents];
  const rank: Record<Status, number> = { failed: 0, running: 1, interrupted: 2, waiting: 3, completed: 4 };
  return [...agents]
    .sort((a, b) => rank[a.status] - rank[b.status] || b.index - a.index)
    .slice(0, MAX_CHILDREN)
    .sort((a, b) => a.index - b.index);
}

export class ClaudeWorkflowTracker {
  readonly #workflows = new Map<string, Workflow>();
  readonly #now: () => number;
  #publish: ((event: CanonicalProviderEvent) => void) | null = null;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  subscribe(publish: (event: CanonicalProviderEvent) => void): void {
    this.#publish = publish;
  }

  observe(updateValue: unknown): void {
    const update = record(updateValue);
    const taskId = text(update.asyncTaskId, 256);
    if (!taskId) return;
    if (update.sessionUpdate === "async_task_spawned") {
      if (update.taskType !== "workflow" || this.#workflows.has(taskId) || this.#workflows.size >= MAX_WORKFLOWS) return;
      this.#workflows.set(taskId, {
        toolCallId: text(update.toolCallId, 512),
        name: text(update.name, 400) ?? "Workflow",
        description: text(update.description, 4_000),
        startedAtMs: this.#now(),
        status: "running",
        phases: [],
        agents: [],
        delegationId: null,
        publishedState: null,
        timer: undefined,
        dueAtMs: 0,
      });
      return;
    }
    const workflow = this.#workflows.get(taskId);
    if (!workflow) return;
    workflow.toolCallId ??= text(update.toolCallId, 512);
    if (update.sessionUpdate === "async_task_progress") {
      const snapshot = record(record(update._meta).paperclipWorkflow);
      if (snapshot.version === 1) this.#snapshot(workflow, snapshot);
      if (workflow.toolCallId) this.#schedule(taskId, workflow);
      return;
    }
    if (update.sessionUpdate !== "async_task_state_update") return;
    workflow.status = TASK_STATUS[String(update.state)] ?? workflow.status;
    if (settled(workflow.status)) {
      // A stopped or failed workflow takes its unfinished agents with it.
      for (const agent of workflow.agents) {
        if (!settled(agent.status)) agent.status = workflow.status === "completed" ? "completed" : "interrupted";
      }
      this.#flush(taskId, workflow);
      this.#workflows.delete(taskId);
      return;
    }
    this.#schedule(taskId, workflow);
  }

  dispose(): void {
    for (const workflow of this.#workflows.values()) clearTimeout(workflow.timer);
    this.#workflows.clear();
    this.#publish = null;
  }

  #snapshot(workflow: Workflow, snapshot: Record<string, unknown>): void {
    workflow.toolCallId = text(snapshot.toolCallId, 512) ?? workflow.toolCallId;
    workflow.name = text(snapshot.name, 400) ?? workflow.name;
    workflow.phases = records(snapshot.phases).flatMap((phase) => {
      const index = count(phase.index);
      return index === null ? [] : [{ index, title: text(phase.title, 400) ?? `Phase ${index}` }];
    }).slice(0, MAX_PHASES);
    workflow.agents = records(snapshot.agents).flatMap((entry) => parseAgent(entry) ?? []);
  }

  #stateOf(workflow: Workflow): string {
    return JSON.stringify([workflow.status, workflow.phases.length, workflow.agents.map((agent) => [agent.index, agent.status])]);
  }

  #schedule(taskId: string, workflow: Workflow): void {
    if (workflow.publishedState === null) return this.#flush(taskId, workflow);
    const interval = this.#stateOf(workflow) === workflow.publishedState ? WORKFLOW_COUNTER_INTERVAL_MS : WORKFLOW_STATE_INTERVAL_MS;
    const dueAtMs = this.#now() + interval;
    if (workflow.timer !== undefined && workflow.dueAtMs <= dueAtMs) return;
    clearTimeout(workflow.timer);
    workflow.dueAtMs = dueAtMs;
    workflow.timer = setTimeout(() => this.#flush(taskId, workflow), interval);
    workflow.timer.unref?.();
  }

  #flush(taskId: string, workflow: Workflow): void {
    clearTimeout(workflow.timer);
    workflow.timer = undefined;
    const first = workflow.publishedState === null;
    // The launching tool call and this card share one identity, so the card
    // replaces the tool row. Fixed once published.
    workflow.delegationId ??= acpxOpaqueToolItemId(workflow.toolCallId ?? taskId);
    workflow.publishedState = this.#stateOf(workflow);
    this.#publish?.(workflowEvent(workflow, workflow.delegationId, first));
  }
}

function workflowEvent(workflow: Workflow, delegationId: string, first: boolean): CanonicalProviderEvent {
  const { agents } = workflow;
  const having = (status: Status) => agents.filter((agent) => agent.status === status).length;
  const sum = (key: "tokens" | "toolCalls") => agents.reduce((total, agent) => total + (agent[key] ?? 0), 0);
  return {
    eventType: settled(workflow.status) ? "delegation.completed" : first ? "delegation.started" : "delegation.updated",
    itemId: delegationId,
    payload: {
      schema: "paperclip.delegation.v1",
      delegationId,
      action: "spawn",
      status: workflow.status,
      children: boundedAgents(agents).map((agent) => ({
        childId: acpxOpaqueToolItemId(`${delegationId}.${agent.index}`),
        role: null,
        model: agent.model,
        status: agent.status,
        summary: agent.label,
        activitySummary: agent.activity,
        workflowAgent: {
          phase: agent.phase,
          startedAtMs: agent.startedAtMs,
          durationMs: agent.durationMs,
          ...(agent.tokens === null ? {} : { totalTokens: agent.tokens }),
          toolCalls: agent.toolCalls,
        },
      })),
      workflow: {
        name: workflow.name,
        description: workflow.description,
        startedAtMs: workflow.startedAtMs,
        phases: workflow.phases.map((phase) => {
          const members = agents.filter((agent) => agent.phase === phase.index);
          return { ...phase, total: members.length, done: members.filter((agent) => settled(agent.status)).length };
        }),
        agents: { total: agents.length, running: having("running"), completed: having("completed"), failed: having("failed") },
        totalTokens: sum("tokens"),
        toolCalls: sum("toolCalls"),
      },
    },
  };
}
