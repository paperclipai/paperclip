import { describe, expect, it } from "vitest";
import type { HeartbeatRunEvent } from "@paperclipai/shared";
import { nativeRunEventsToTranscript } from "../transcript/native-run-events";
import type { TranscriptEntry } from "@/adapters";
import { buildTurnTimelineRows, paperclipRunnerTimelineItems, settledRunChildren, splitTranscriptAtAnchors, transcriptToTaskChatItems } from "./transcript-adapter";
import type { TaskChatSubagentGroupItem, TaskChatWorkflowItem } from "./task-chat-model";

const RUN_ID = "10000000-0000-4000-8000-000000000001";

function event(seq: number, eventType: string, payload: Record<string, unknown>): HeartbeatRunEvent {
  return {
    id: seq,
    companyId: "10000000-0000-4000-8000-000000000002",
    runId: RUN_ID,
    agentId: "10000000-0000-4000-8000-000000000003",
    seq,
    eventType,
    stream: "system",
    level: "info",
    color: null,
    message: null,
    payload: {
      prpEvent: {
        schema: "paperclip.prp.event.v1",
        sourceEventId: `event-${seq}`,
        sourceSeq: seq,
        sourceInstanceId: "runner-1",
        sourceKind: "runner",
        runId: RUN_ID,
        normalizedSessionId: "session-1",
        eventType,
        schemaVersion: 1,
        priority: 1,
        emittedAt: `2026-11-05T18:00:${String(seq).padStart(2, "0")}.000Z`,
        payload,
      },
    },
    createdAt: new Date("2026-11-05T18:00:00.000Z"),
  };
}

function delegation(seq: number, id: string, status: string, child: Record<string, unknown>) {
  return event(seq, status === "running" ? (seq < 3 ? "delegation.started" : "delegation.updated") : "delegation.completed", {
    schema: "paperclip.delegation.v1",
    delegationId: id,
    action: "spawn",
    status,
    children: [{ childId: id, model: null, status, activitySummary: null, prompt: null, result: null, ...child }],
  });
}

function tool(seq: number, id: string, done: boolean, parentItemId?: string) {
  return event(seq, done ? "tool.execution.completed" : "tool.execution.started", {
    schema: "paperclip.tool.execution.v1",
    executionId: id,
    transport: "builtin",
    operation: "read",
    name: "Read",
    target: "server/src/webhook.ts",
    status: done ? "completed" : "running",
    output: done ? "ok" : null,
    outputBytes: 0,
    outputTruncated: false,
    outputDigest: null,
    ...(parentItemId ? { parentItemId } : {}),
  });
}

function rows(events: HeartbeatRunEvent[], running: boolean) {
  const items = transcriptToTaskChatItems(nativeRunEventsToTranscript(events), { runId: RUN_ID, running });
  return buildTurnTimelineRows(paperclipRunnerTimelineItems(items), running);
}

describe("subagent timeline rows", () => {
  const spawn = [
    delegation(1, "toolu_a", "running", { role: "Explore", summary: "Trace the retry path", prompt: "Find every retry." }),
    delegation(2, "toolu_b", "running", { role: "general-purpose", summary: "Check provider docs" }),
    tool(3, "toolu_a_read", false, "toolu_a"),
    delegation(4, "toolu_a", "running", { role: "Explore", summary: "Trace the retry path", prompt: "Find every retry.", activitySummary: "Found scheduleRetry" }),
    tool(5, "toolu_a_read", true, "toolu_a"),
    tool(6, "toolu_b_fetch", false, "toolu_b"),
  ];

  it("groups parallel subagents into one tree and nests their tools", () => {
    const timeline = rows(spawn, true);
    const groups = timeline.filter((row): row is TaskChatSubagentGroupItem => row.kind === "subagent_group");
    expect(groups).toHaveLength(1);
    const [a, b] = groups[0]!.subagents;
    expect(a).toMatchObject({
      agentType: "Explore",
      description: "Trace the retry path",
      prompt: "Find every retry.",
      status: "running",
      progressSummary: "Found scheduleRetry",
    });
    expect(a!.activity.map((item) => item.kind === "tool" && item.status)).toEqual(["completed"]);
    expect(b!.activity).toHaveLength(1);
    // Child tools never leak into the parent's activity phases.
    expect(timeline.filter((row) => row.kind === "activity_phase")).toHaveLength(0);
  });

  it("hides the spawning call's own tool row", () => {
    const timeline = rows([...spawn, tool(7, "toolu_a", false)], true);
    expect(timeline.filter((row) => row.kind === "activity_phase")).toHaveLength(0);
  });

  it("settles results and marks a child cut off by the run as stopped", () => {
    const timeline = rows([
      ...spawn,
      delegation(7, "toolu_a", "completed", { role: "Explore", summary: "Trace the retry path", result: "Retries drop the event id." }),
      tool(8, "toolu_top", true),
    ], false);
    const group = timeline.find((row): row is TaskChatSubagentGroupItem => row.kind === "subagent_group")!;
    expect(group.subagents.map((subagent) => subagent.status)).toEqual(["completed", "cancelled"]);
    expect(group.subagents[0]!.result).toBe("Retries drop the event id.");
    expect(group.subagents[1]!.activity.every((item) => item.kind !== "tool" || item.status !== "in_progress")).toBe(true);
    // A top-level tool after the tree starts a normal phase.
    expect(timeline.at(-1)?.kind).toBe("activity_phase");
  });

  it("nests live provider-activity tool rows and hides the spawning call", () => {
    const ts = "2026-11-05T18:00:00.000Z";
    const activity = (eventType: string, payload: Record<string, unknown>): TranscriptEntry => ({
      kind: "provider_activity", ts, family: eventType.startsWith("delegation.") ? "delegation" : "tool_execution",
      eventType, status: "running", title: "", summary: "", payload,
    });
    const entries: TranscriptEntry[] = [
      activity("tool.execution.started", { schema: "paperclip.tool.execution.v1", executionId: "toolu_a", name: "Task", status: "running" }),
      activity("delegation.started", { schema: "paperclip.delegation.v1", delegationId: "toolu_a", action: "spawn", status: "running",
        children: [{ childId: "toolu_a", role: "Explore", summary: "Find tests", status: "running" }] }),
      activity("tool.execution.started", { schema: "paperclip.tool.execution.v1", executionId: "toolu_b", name: "Task", status: "running" }),
      activity("delegation.started", { schema: "paperclip.delegation.v1", delegationId: "toolu_b", action: "spawn", status: "running",
        children: [{ childId: "toolu_b", role: "Explore", summary: "Find docs", status: "running" }] }),
      activity("tool.execution.started", { schema: "paperclip.tool.execution.v1", executionId: "toolu_a1", name: "Read", status: "running", parentItemId: "toolu_a" }),
    ];
    const items = transcriptToTaskChatItems(entries, { runId: RUN_ID, running: true });
    const timeline = buildTurnTimelineRows(paperclipRunnerTimelineItems(items), true);
    expect(timeline.map((row) => row.kind)).toEqual(["subagent_group"]);
    const group = timeline[0] as TaskChatSubagentGroupItem;
    expect(group.subagents.map((subagent) => subagent.activity.length)).toEqual([1, 0]);
  });

  it("keeps a settled child's activity text when the provider sends no result", () => {
    const timeline = rows([
      delegation(1, "cursor_child", "completed", { role: "explore", summary: "Find tests", activitySummary: "Look for tests\nDuration: 1200 ms" }),
    ], false);
    const group = timeline[0] as TaskChatSubagentGroupItem;
    expect(group.subagents[0]).toMatchObject({ status: "completed", result: "Look for tests\nDuration: 1200 ms" });
  });

  it("preserves prior non-null child role, model, summary, prompt, and result when later delegation snapshots omit them", () => {
    const timeline = rows([
      delegation(1, "toolu_keep", "running", {
        role: "Explore",
        model: "claude-haiku-5-5",
        summary: "Trace retry path",
        prompt: "Find every retry.",
      }),
      delegation(2, "toolu_keep", "completed", {
        role: null,
        model: null,
        summary: null,
        prompt: null,
        result: "Retries create a new row.",
      }),
    ], false);
    const group = timeline[0] as TaskChatSubagentGroupItem;
    expect(group.subagents[0]).toMatchObject({
      agentType: "Explore",
      model: "claude-haiku-5-5",
      description: "Trace retry path",
      prompt: "Find every retry.",
      status: "completed",
      result: "Retries create a new row.",
    });

    // Also preserves fields across a single-child delegation even if childId changes on completion.
    const singleFallback = rows([
      delegation(1, "cursor_task_1", "running", {
        childId: "cursor_task_1",
        role: "research",
        model: "composer-2",
        summary: "Read alpha.txt",
        prompt: "Read alpha.txt and report the code.",
      }),
      delegation(2, "cursor_task_1", "completed", {
        childId: "cursor_agent_alt_id",
        role: null,
        model: null,
        summary: "Read alpha.txt",
        prompt: null,
        activitySummary: "Duration: 1200 ms",
        result: null,
      }),
    ], false);
    const singleGroup = singleFallback[0] as TaskChatSubagentGroupItem;
    expect(singleGroup.subagents[0]).toMatchObject({
      agentType: "research",
      model: "composer-2",
      description: "Read alpha.txt",
      prompt: "Read alpha.txt and report the code.",
      status: "completed",
      result: "Duration: 1200 ms",
    });
  });
});

describe("workflow timeline rows", () => {
  const agent = (index: number, status: string, extra: Record<string, unknown> = {}) => ({
    childId: `wf-agent-${index}`, role: null, model: "claude-sonnet-5", status, summary: `agent-${index}`, activitySummary: null,
    workflowAgent: { phase: 1, startedAtMs: 1_000, durationMs: null, totalTokens: 10, toolCalls: 2 }, ...extra,
  });
  const workflow = (seq: number, status: string, children: unknown[], total = children.length) =>
    event(seq, status === "running" ? "delegation.updated" : "delegation.completed", {
      schema: "paperclip.delegation.v1", delegationId: "toolu_wf", action: "spawn", status, children,
      workflow: { name: "review-changes", description: "Review the change", startedAtMs: 1_000,
        phases: [{ index: 1, title: "Build", total, done: 0 }], agents: { total, running: 1, completed: 0, failed: 0 },
        totalTokens: 10, toolCalls: 2 },
    });
  const turnCompleted = event(4, "turn.completed", { status: "completed", error: null, awaitingProviderTurn: true });
  const cards = (events: HeartbeatRunEvent[], running: boolean) =>
    rows(events, running).filter((row): row is TaskChatWorkflowItem => row.kind === "workflow");

  it("replaces the launching tool row with one card that keeps updating after its turn", () => {
    const events = [tool(1, "toolu_wf", false), workflow(2, "running", []), tool(3, "toolu_wf", true), turnCompleted,
      workflow(5, "running", [agent(1, "completed"), agent(2, "running", { activitySummary: "Bash: pnpm test" }), agent(3, "waiting")], 70)];
    const timeline = rows(events, true);
    expect(timeline.map((row) => row.kind)).toEqual(["workflow"]);
    expect(timeline[0]).toMatchObject({ name: "review-changes", status: "running", counts: { total: 70 }, finishedAtMs: null });
    expect(cards(events, true)[0]!.agents.map(({ label, status, activity }) => [label, status, activity])).toEqual([
      ["agent-1", "completed", undefined], ["agent-2", "running", "Bash: pnpm test"], ["agent-3", "queued", undefined]]);
  });

  it("shows a workflow its run cut off as stopped, never as still running", () => {
    const [card] = cards([workflow(1, "running", [agent(1, "running"), agent(2, "waiting"), agent(3, "completed")])], false);
    expect(card!.status).toBe("cancelled");
    expect(card!.agents.map((row) => row.status)).toEqual(["cancelled", "cancelled", "completed"]);
  });

  it("draws a card for a workflow that never reported an agent", () => {
    const [card] = cards([workflow(1, "completed", [])], false);
    expect(card).toMatchObject({ status: "completed", agents: [] });
  });

  it("keeps one card, in the latest part of a steered turn that reported it", () => {
    const at = (ts: number, status: string) => ({ kind: "provider_activity", ts: new Date(ts).toISOString(), family: "delegation",
      eventType: "delegation.updated", status, title: "Workflow", summary: "", payload: { delegationId: "toolu_wf", status, children: [],
        workflow: { name: "review-changes", phases: [], agents: {} } } }) as TranscriptEntry;
    const parts = (entries: TranscriptEntry[], live: boolean) => splitTranscriptAtAnchors(entries, 1_000, [5_000]).map((segment) =>
      settledRunChildren(transcriptToTaskChatItems(segment.entries, { runId: RUN_ID, running: false }), live)
        .flatMap((row) => row.kind === "workflow" ? [row.status] : []));
    expect(parts([at(2_000, "running")], true)).toEqual([["running"], []]);
    expect(parts([at(2_000, "running"), at(6_000, "completed")], false)).toEqual([[], ["completed"]]);
  });
});
