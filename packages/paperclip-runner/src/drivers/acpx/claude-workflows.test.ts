import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CanonicalProviderEvent } from "../../provider-events.js";
import { ClaudeWorkflowTracker, WORKFLOW_COUNTER_INTERVAL_MS, WORKFLOW_STATE_INTERVAL_MS } from "./claude-workflows.js";
import { validateAcpxRichEvent } from "./profile-extensions.js";

type Agent = Record<string, unknown>;
type Payload = {
  delegationId: string; status: string;
  children: Array<{ childId: string; status: string; summary: string; activitySummary: string | null; workflowAgent: Record<string, unknown> }>;
  workflow: { name: string; phases: unknown[]; agents: Record<string, number>; totalTokens: number };
};

const spawned = { sessionUpdate: "async_task_spawned", asyncTaskId: "wf", name: "review", taskType: "workflow", description: "Review the change" };
const settled = (state: string) => ({ sessionUpdate: "async_task_state_update", asyncTaskId: "wf", state });
const progress = (agents: Agent[], extra: Record<string, unknown> = {}) => ({
  sessionUpdate: "async_task_progress", asyncTaskId: "wf",
  _meta: { paperclipWorkflow: { version: 1, name: "review-changes", toolCallId: "toolu_1",
    phases: [{ index: 1, title: "Build" }, { index: 2, title: "Critique" }], agents, ...extra } },
});
const agent = (index: number, extra: Agent = {}): Agent => ({ index, label: `agent-${index}`, phaseIndex: 1, state: "progress", startedAt: 1_000, tokens: 5, toolCalls: 1, ...extra });

describe("ClaudeWorkflowTracker", () => {
  let events: CanonicalProviderEvent[];
  let tracker: ClaudeWorkflowTracker;
  const payload = (index = -1) => events.at(index)!.payload as unknown as Payload;
  beforeEach(() => {
    vi.useFakeTimers();
    events = [];
    tracker = new ClaudeWorkflowTracker();
    tracker.subscribe((event) => { validateAcpxRichEvent(event); events.push(event); });
  });
  afterEach(() => { tracker.dispose(); expect(vi.getTimerCount()).toBe(0); vi.useRealTimers(); });

  it("reports phases and one row per agent with its state", () => {
    tracker.observe(spawned);
    tracker.observe(progress([
      agent(1, { state: "done", durationMs: 900 }),
      agent(2, { lastToolName: "Bash", lastToolSummary: "pnpm test" }),
      agent(3, { startedAt: undefined }),
      agent(4, { state: "done", phaseIndex: 2, error: "Agent stopped: usage limit" }),
    ]));
    expect(events.map(event => event.eventType)).toEqual(["delegation.started"]);
    expect(payload().workflow).toMatchObject({ name: "review-changes", totalTokens: 20,
      phases: [{ index: 1, title: "Build", total: 3, done: 1 }, { index: 2, title: "Critique", total: 1, done: 1 }],
      agents: { total: 4, running: 1, completed: 1, failed: 1 } });
    expect(payload().children.map(child => [child.summary, child.status, child.activitySummary])).toEqual([
      ["agent-1", "completed", null], ["agent-2", "running", "Bash: pnpm test"], ["agent-3", "waiting", null],
      ["agent-4", "failed", "Agent stopped: usage limit"]]);
    expect(new Set(payload().children.map(child => child.childId)).size).toBe(4);
  });

  it("publishes a state change within a second and counters alone at the slow interval", () => {
    tracker.observe(spawned);
    tracker.observe(progress([agent(1)]));
    for (let tokens = 6; tokens < 40; tokens += 1) tracker.observe(progress([agent(1, { tokens })]));
    vi.advanceTimersByTime(WORKFLOW_COUNTER_INTERVAL_MS - 1);
    expect(events).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(events).toHaveLength(2);
    expect(payload().children[0]!.workflowAgent.totalTokens).toBe(39);
    tracker.observe(progress([agent(1, { tokens: 41 })]));
    tracker.observe(progress([agent(1, { state: "done" }), agent(2)]));
    vi.advanceTimersByTime(WORKFLOW_STATE_INTERVAL_MS);
    expect(events).toHaveLength(3);
    vi.advanceTimersByTime(WORKFLOW_COUNTER_INTERVAL_MS * 4);
    expect(events).toHaveLength(3);
    expect(new Set(events.map(event => event.itemId)).size).toBe(1);
  });

  it.each([["completed", "completed"], ["failed", "interrupted"], ["stopped", "interrupted"]])(
    "publishes a %s workflow at once and settles its unfinished agents", (state, child) => {
      tracker.observe(spawned);
      tracker.observe(progress([agent(1)]));
      tracker.observe(settled(state));
      expect(events.at(-1)!.eventType).toBe("delegation.completed");
      expect(payload().children[0]!.status).toBe(child);
      expect(payload().status).toBe(state === "stopped" ? "interrupted" : state);
    });

  it("keeps failed and running agents when there are more than one event carries", () => {
    tracker.observe(spawned);
    tracker.observe(progress(Array.from({ length: 200 }, (_, index) =>
      agent(index + 1, index === 0 ? { error: "boom" } : index === 1 ? {} : { state: "done" }))));
    expect(payload().children).toHaveLength(64);
    expect(payload().children.slice(0, 2).map(row => row.status)).toEqual(["failed", "running"]);
    expect(payload().workflow.agents.total).toBe(200);
  });

  it("reports a workflow without a snapshot by name and ignores shells and malformed updates", () => {
    tracker.observe({ ...spawned, asyncTaskId: "shell", taskType: "shell" });
    tracker.observe({ ...settled("completed"), asyncTaskId: "shell" });
    tracker.observe(null);
    tracker.observe({ sessionUpdate: "async_task_progress", asyncTaskId: "unknown" });
    expect(events).toEqual([]);
    tracker.observe({ ...spawned, toolCallId: "toolu_1" });
    tracker.observe({ sessionUpdate: "async_task_progress", asyncTaskId: "wf", _meta: { paperclipWorkflow: { version: 1, agents: [null, { index: -1 }], phases: "x" } } });
    tracker.observe(settled("completed"));
    expect(payload().children).toEqual([]);
    expect(payload().workflow.name).toBe("review");
  });
});
