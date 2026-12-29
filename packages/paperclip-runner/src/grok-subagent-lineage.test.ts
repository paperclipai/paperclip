import { describe, expect, it } from "vitest";
import { createGrokSubagentLineageTracker } from "./grok-subagent-lineage.js";
import {
  canonicalProviderEventsFromAcpxRuntimeEvent,
  createAcpxToolEventNormalizer,
  type AcpRuntimeEventShape,
} from "./provider-events.js";
import { validatePrpEvent } from "./protocol/replay-contract.js";

function pipeline() {
  const normalize = createAcpxToolEventNormalizer<AcpRuntimeEventShape>();
  const track = createGrokSubagentLineageTracker<AcpRuntimeEventShape>();
  return (event: AcpRuntimeEventShape) =>
    canonicalProviderEventsFromAcpxRuntimeEvent(track(normalize(event)), "fallback", "turn-1");
}

function valid(event: ReturnType<typeof canonicalProviderEventsFromAcpxRuntimeEvent>[number]) {
  return validatePrpEvent({
    schema: "paperclip.prp.event.v1",
    sourceEventId: "validation:1",
    sourceSeq: 1,
    sourceInstanceId: "validation",
    sourceKind: "runner",
    runId: "validation",
    normalizedSessionId: "validation",
    turnId: "turn-1",
    itemId: event.itemId,
    eventType: event.eventType,
    schemaVersion: 1,
    priority: 1,
    emittedAt: "2026-11-05T00:00:00.000Z",
    payload: event.payload,
  });
}

describe("Grok subagent lineage", () => {
  it("maps a foreground spawn_subagent call to delegation events and links child tools", () => {
    const map = pipeline();
    const started = map({
      type: "tool_call",
      tag: "tool_call",
      toolCallId: "call-spawn-fg",
      title: "spawn_subagent",
      status: "pending",
      rawInput: {
        subagent_type: "explore",
        description: "Read alpha.txt secret",
        prompt: "Read alpha.txt and report its secret code word.",
        background: false,
      },
      _meta: {
        "x.ai/tool": { name: "spawn_subagent", kind: "task", namespace: "grok_build" },
        subagentBackground: false,
      },
    });
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({
      eventType: "delegation.started",
      itemId: "call-spawn-fg",
      payload: {
        schema: "paperclip.delegation.v1",
        delegationId: "call-spawn-fg",
        action: "spawn",
        status: "running",
        children: [
          {
            childId: "call-spawn-fg",
            role: "explore",
            summary: "Read alpha.txt secret",
            prompt: "Read alpha.txt and report its secret code word.",
            result: null,
          },
        ],
      },
    });
    expect(valid(started[0]!).ok).toBe(true);

    const childStart = map({
      type: "tool_call",
      tag: "tool_call",
      toolCallId: "call-child-read",
      title: "read_file",
      status: "pending",
      kind: "read",
      _meta: {
        "x.ai/tool": { name: "read_file", kind: "read" },
        paperclipGrokSubagent: { parentToolCallId: "call-spawn-fg", childSessionId: "child-1" },
      },
    });
    expect(childStart[0]).toMatchObject({
      eventType: "tool.execution.started",
      payload: { parentItemId: "call-spawn-fg" },
    });
    expect(valid(childStart[0]!).ok).toBe(true);

    // Later child update without _meta retains the parent link.
    const childDone = map({
      type: "tool_call",
      tag: "tool_call_update",
      toolCallId: "call-child-read",
      status: "completed",
      rawOutput: { type: "ReadFile", FileContent: { content: "ALPHA_SECRET_42\n" } },
    });
    expect(childDone[0]).toMatchObject({
      eventType: "tool.execution.completed",
      payload: { parentItemId: "call-spawn-fg" },
    });

    const completed = map({
      type: "tool_call",
      tag: "tool_call_update",
      toolCallId: "call-spawn-fg",
      status: "completed",
      rawOutput: {
        type: "SubagentCompleted",
        output: "ALPHA_SECRET_42 (2 lines)",
        subagent_id: "child-1",
        subagent_type: "explore",
        tool_calls: 1,
        turns: 1,
        duration_ms: 1200,
      },
    });
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({
      eventType: "delegation.completed",
      itemId: "call-spawn-fg",
      payload: {
        schema: "paperclip.delegation.v1",
        status: "completed",
        children: [
          {
            childId: "call-spawn-fg",
            role: "explore",
            status: "completed",
            result: "ALPHA_SECRET_42 (2 lines)",
          },
        ],
      },
    });
    expect(valid(completed[0]!).ok).toBe(true);
  });

  it("keeps background spawn_subagent calls running until get_command_or_subagent_output settles them", () => {
    const map = pipeline();

    map({
      type: "tool_call",
      tag: "tool_call",
      toolCallId: "call-bg-1",
      title: "spawn_subagent",
      status: "pending",
      rawInput: {
        subagent_type: "explore",
        description: "Read alpha.txt secret",
        prompt: "Read alpha.txt.",
        background: true,
      },
      _meta: {
        "x.ai/tool": { name: "spawn_subagent", kind: "task" },
        subagentBackground: true,
      },
    });

    const launched1 = map({
      type: "tool_call",
      tag: "tool_call_update",
      toolCallId: "call-bg-1",
      status: "completed",
      rawOutput: {
        type: "Text",
        text: "Subagent started in background.\nsubagent_id: sub-alpha\ntype: explore\ndescription: Read alpha.txt secret",
      },
    });
    expect(launched1).toHaveLength(1);
    expect(launched1[0]).toMatchObject({
      eventType: "delegation.updated",
      itemId: "call-bg-1",
      payload: {
        status: "running",
        children: [{ childId: "call-bg-1", status: "running", result: null }],
      },
    });
    expect(valid(launched1[0]!).ok).toBe(true);

    map({
      type: "tool_call",
      tag: "tool_call",
      toolCallId: "call-bg-2",
      title: "spawn_subagent",
      status: "pending",
      rawInput: {
        subagent_type: "explore",
        description: "Read beta.txt secret",
        prompt: "Read beta.txt.",
        background: true,
      },
      _meta: {
        "x.ai/tool": { name: "spawn_subagent", kind: "task" },
        subagentBackground: true,
      },
    });
    map({
      type: "tool_call",
      tag: "tool_call_update",
      toolCallId: "call-bg-2",
      status: "completed",
      rawOutput: {
        type: "Text",
        text: "Subagent started in background.\nsubagent_id: sub-beta\ntype: explore\ndescription: Read beta.txt secret",
      },
    });

    const waitStart = map({
      type: "tool_call",
      tag: "tool_call",
      toolCallId: "call-wait",
      title: "get_command_or_subagent_output",
      status: "pending",
      rawInput: { task_ids: ["sub-alpha", "sub-beta"], timeout_ms: 120000 },
      _meta: { "x.ai/tool": { name: "get_command_or_subagent_output" } },
    });
    expect(waitStart).toEqual([]);

    const settled = map({
      type: "tool_call",
      tag: "tool_call_update",
      toolCallId: "call-wait",
      status: "completed",
      title: "multi-wait (wait_all)",
      rawOutput: {
        type: "TaskOutput",
        MultiResult: {
          mode: "wait_all",
          results: [
            {
              task_id: "sub-alpha",
              status: "completed",
              output:
                "ALPHA_SECRET_42\n\n<subagent_meta>id=sub-alpha</subagent_meta>\n\n<subagent_result>\nsubagent_id: sub-alpha\n</subagent_result>",
            },
            {
              task_id: "sub-beta",
              status: "failed",
              output: "beta failed",
            },
          ],
        },
      },
    });

    expect(settled).toHaveLength(2);
    expect(settled[0]).toMatchObject({
      eventType: "delegation.completed",
      itemId: "call-bg-1",
      payload: {
        schema: "paperclip.delegation.v1",
        delegationId: "call-bg-1",
        status: "completed",
        children: [{ childId: "call-bg-1", status: "completed", result: "ALPHA_SECRET_42" }],
      },
    });
    expect(settled[1]).toMatchObject({
      eventType: "delegation.completed",
      itemId: "call-bg-2",
      payload: {
        schema: "paperclip.delegation.v1",
        delegationId: "call-bg-2",
        status: "failed",
        children: [{ childId: "call-bg-2", status: "failed", result: "beta failed" }],
      },
    });
    for (const event of settled) expect(valid(event).ok).toBe(true);

    // Waiting a second time on already-settled subagents suppresses both duplicate delegation.completed and redundant tool row.
    const duplicate = map({
      type: "tool_call",
      tag: "tool_call_update",
      toolCallId: "call-wait-2",
      status: "completed",
      rawOutput: {
        type: "TaskOutput",
        MultiResult: {
          mode: "wait_all",
          results: [{ task_id: "sub-alpha", status: "completed", output: "ALPHA_SECRET_42" }],
        },
      },
    });
    expect(duplicate).toEqual([]);
  });

  it("truncates oversized subagent results at the schema bound", () => {
    const map = pipeline();
    map({
      type: "tool_call",
      tag: "tool_call",
      toolCallId: "call-long",
      title: "spawn_subagent",
      status: "pending",
      rawInput: { subagent_type: "explore", description: "Long output" },
      _meta: { "x.ai/tool": { name: "spawn_subagent" } },
    });
    const done = map({
      type: "tool_call",
      tag: "tool_call_update",
      toolCallId: "call-long",
      status: "completed",
      rawOutput: { type: "SubagentCompleted", output: "x".repeat(9_000) },
    });
    const result = (done[0]!.payload.children as Array<{ result: string }>)[0]!.result;
    expect(result.length).toBeLessThanOrEqual(4_000);
    expect(result.endsWith("[Result truncated]")).toBe(true);
    expect(valid(done[0]!).ok).toBe(true);
  });

  it("settles a background spawn_subagent that fails or is cancelled at launch", () => {
    const map = pipeline();
    map({
      type: "tool_call",
      tag: "tool_call",
      toolCallId: "call-bg-fail",
      title: "spawn_subagent",
      status: "pending",
      rawInput: {
        subagent_type: "explore",
        description: "Failing background spawn",
        background: true,
      },
      _meta: { "x.ai/tool": { name: "spawn_subagent" }, subagentBackground: true },
    });
    const failed = map({
      type: "tool_call",
      tag: "tool_call_update",
      toolCallId: "call-bg-fail",
      status: "failed",
      rawOutput: { type: "Text", text: "permission denied" },
    });
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({
      eventType: "delegation.completed",
      itemId: "call-bg-fail",
      payload: {
        status: "failed",
        children: [{ childId: "call-bg-fail", status: "failed", result: "permission denied" }],
      },
    });
    expect(valid(failed[0]!).ok).toBe(true);

    map({
      type: "tool_call",
      tag: "tool_call",
      toolCallId: "call-bg-cancel",
      title: "spawn_subagent",
      status: "pending",
      rawInput: { subagent_type: "explore", description: "Cancelled spawn", background: true },
      _meta: { "x.ai/tool": { name: "spawn_subagent" }, subagentBackground: true },
    });
    const cancelled = map({
      type: "tool_call",
      tag: "tool_call_update",
      toolCallId: "call-bg-cancel",
      status: "cancelled",
    });
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0]).toMatchObject({
      eventType: "delegation.completed",
      itemId: "call-bg-cancel",
      payload: {
        status: "interrupted",
        children: [{ childId: "call-bg-cancel", status: "interrupted" }],
      },
    });
    expect(valid(cancelled[0]!).ok).toBe(true);
  });

  it("keeps a single-task wait running when it returns a nonterminal status with partial output", () => {
    const map = pipeline();
    map({
      type: "tool_call",
      tag: "tool_call",
      toolCallId: "call-bg-partial",
      title: "spawn_subagent",
      status: "pending",
      rawInput: { subagent_type: "explore", description: "Slow task", background: true },
      _meta: { "x.ai/tool": { name: "spawn_subagent" }, subagentBackground: true },
    });
    map({
      type: "tool_call",
      tag: "tool_call_update",
      toolCallId: "call-bg-partial",
      status: "completed",
      rawOutput: {
        type: "Text",
        text: "Subagent started in background.\nsubagent_id: sub-slow\ntype: explore",
      },
    });

    // Timed-out single-task wait returns status="running" with partial output.
    map({
      type: "tool_call",
      tag: "tool_call",
      toolCallId: "call-wait-timeout",
      title: "get_command_or_subagent_output",
      status: "pending",
      rawInput: { task_ids: ["sub-slow"], timeout_ms: 1000 },
      _meta: { "x.ai/tool": { name: "get_command_or_subagent_output" } },
    });
    const partial = map({
      type: "tool_call",
      tag: "tool_call_update",
      toolCallId: "call-wait-timeout",
      status: "completed",
      rawOutput: {
        type: "TaskOutput",
        Result: { task_id: "sub-slow", status: "running", output: "still reading files..." },
      },
    });
    expect(partial).toEqual([]);

    // Subsequent wait returns the terminal result and settles the delegation without leaking a top-level wait row.
    map({
      type: "tool_call",
      tag: "tool_call",
      toolCallId: "call-wait-final",
      title: "get_command_or_subagent_output",
      status: "pending",
      rawInput: { task_ids: ["sub-slow"], timeout_ms: 60000 },
      _meta: { "x.ai/tool": { name: "get_command_or_subagent_output" } },
    });
    const final = map({
      type: "tool_call",
      tag: "tool_call_update",
      toolCallId: "call-wait-final",
      status: "completed",
      rawOutput: {
        type: "TaskOutput",
        Result: { task_id: "sub-slow", status: "completed", output: "Final answer." },
      },
    });
    expect(final).toHaveLength(1);
    expect(final[0]).toMatchObject({
      eventType: "delegation.completed",
      itemId: "call-bg-partial",
      payload: {
        status: "completed",
        children: [{ childId: "call-bg-partial", status: "completed", result: "Final answer." }],
      },
    });
    expect(valid(final[0]!).ok).toBe(true);
  });

  it("settles a background subagent across separate turns when the tracker is session-scoped", () => {
    const track = createGrokSubagentLineageTracker<AcpRuntimeEventShape>();
    const mapTurn = (turnId: string) => {
      const normalize = createAcpxToolEventNormalizer<AcpRuntimeEventShape>();
      return (event: AcpRuntimeEventShape) =>
        canonicalProviderEventsFromAcpxRuntimeEvent(track(normalize(event)), "fallback", turnId);
    };

    // Turn 1 spawns a background subagent and finishes while it is still running.
    const turn1 = mapTurn("turn-1");
    turn1({
      type: "tool_call",
      tag: "tool_call",
      toolCallId: "call-bg-cross-turn",
      title: "spawn_subagent",
      status: "pending",
      rawInput: { subagent_type: "explore", description: "Cross-turn task", background: true },
      _meta: { "x.ai/tool": { name: "spawn_subagent" }, subagentBackground: true },
    });
    const launched = turn1({
      type: "tool_call",
      tag: "tool_call_update",
      toolCallId: "call-bg-cross-turn",
      status: "completed",
      rawOutput: {
        type: "Text",
        text: "Subagent started in background.\nsubagent_id: sub-cross-turn\ntype: explore",
      },
    });
    expect(launched[0]).toMatchObject({ eventType: "delegation.updated", payload: { status: "running" } });

    // Turn 2 (with a fresh tool normalizer, same session tracker) waits and settles it.
    const turn2 = mapTurn("turn-2");
    turn2({
      type: "tool_call",
      tag: "tool_call",
      toolCallId: "call-wait-turn2",
      title: "get_command_or_subagent_output",
      status: "pending",
      rawInput: { task_ids: ["sub-cross-turn"], timeout_ms: 60000 },
      _meta: { "x.ai/tool": { name: "get_command_or_subagent_output" } },
    });
    const settled = turn2({
      type: "tool_call",
      tag: "tool_call_update",
      toolCallId: "call-wait-turn2",
      status: "completed",
      rawOutput: {
        type: "TaskOutput",
        Result: { task_id: "sub-cross-turn", status: "completed", output: "Done on turn 2." },
      },
    });
    expect(settled).toHaveLength(1);
    expect(settled[0]).toMatchObject({
      eventType: "delegation.completed",
      itemId: "call-bg-cross-turn",
      payload: {
        status: "completed",
        children: [{ childId: "call-bg-cross-turn", status: "completed", result: "Done on turn 2." }],
      },
    });
    expect(valid(settled[0]!).ok).toBe(true);
  });

  it("strips trailers linearly without backtracking on huge whitespace or unclosed tags", () => {
    const map = pipeline();
    map({
      type: "tool_call",
      tag: "tool_call",
      toolCallId: "call-adversarial",
      title: "spawn_subagent",
      status: "pending",
      rawInput: { subagent_type: "explore", description: "Adversarial output" },
      _meta: { "x.ai/tool": { name: "spawn_subagent" } },
    });
    const adversarial = `${" ".repeat(20_000)}<subagent_meta>${" ".repeat(20_000)}unclosed${"<subagent_result>".repeat(500)}`;
    const startMs = Date.now();
    const done = map({
      type: "tool_call",
      tag: "tool_call_update",
      toolCallId: "call-adversarial",
      status: "completed",
      rawOutput: { type: "SubagentCompleted", output: adversarial },
    });
    expect(Date.now() - startMs).toBeLessThan(200);
    const result = (done[0]!.payload.children as Array<{ result: string }>)[0]!.result;
    expect(result.length).toBeLessThanOrEqual(4_000);
    expect(valid(done[0]!).ok).toBe(true);
  });

  it("leaves top-level non-subagent tools and shell get_command_or_subagent_output waits unchanged", () => {
    const map = pipeline();
    const events = map({
      type: "tool_call",
      tag: "tool_call",
      toolCallId: "call-read",
      title: "read_file",
      status: "pending",
      kind: "read",
      _meta: { "x.ai/tool": { name: "read_file", kind: "read" } },
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ eventType: "tool.execution.started" });
    expect(events[0]!.payload).not.toHaveProperty("parentItemId");

    // Waiting on a background shell command (not a tracked subagent) keeps its tool.execution rows.
    const cmdWaitStart = map({
      type: "tool_call",
      tag: "tool_call",
      toolCallId: "call-cmd-wait",
      title: "get_command_or_subagent_output",
      status: "pending",
      rawInput: { task_id: "cmd-shell-1", timeout_ms: 5000 },
      _meta: { "x.ai/tool": { name: "get_command_or_subagent_output" } },
    });
    expect(cmdWaitStart).toHaveLength(1);
    expect(cmdWaitStart[0]).toMatchObject({ eventType: "tool.execution.started", itemId: "call-cmd-wait" });

    const cmdWaitDone = map({
      type: "tool_call",
      tag: "tool_call_update",
      toolCallId: "call-cmd-wait",
      status: "completed",
      rawOutput: {
        type: "TaskOutput",
        Result: { task_id: "cmd-shell-1", status: "completed", output: "server ready" },
      },
    });
    expect(cmdWaitDone).toHaveLength(1);
    expect(cmdWaitDone[0]).toMatchObject({ eventType: "tool.execution.completed", itemId: "call-cmd-wait" });
  });

  it("populates model from subagent_spawned, live activitySummary from subagent_progress, settles on subagent_finished, and deduplicates identical updates", () => {
    const map = pipeline();

    const started = map({
      type: "tool_call",
      tag: "tool_call",
      toolCallId: "call-live-1",
      title: "spawn_subagent",
      status: "pending",
      rawInput: {
        subagent_type: "explore",
        description: "Count source files",
        prompt: "Count files in src/.",
        background: true,
      },
      _meta: { "x.ai/tool": { name: "spawn_subagent" }, subagentBackground: true },
    });
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({
      eventType: "delegation.started",
      payload: { children: [{ model: null, activitySummary: null, status: "running" }] },
    });

    // Rewritten _x.ai/session_notification subagent_spawned populates model.
    const spawned = map({
      type: "tool_call",
      tag: "tool_call_update",
      toolCallId: "call-live-1",
      _meta: {
        paperclipGrokSubagent: {
          parentToolCallId: "call-live-1",
          childSessionId: "child-live-1",
          event: "spawned",
          model: "grok-4.7",
          subagentType: "explore",
          description: "Count source files",
        },
      },
    });
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toMatchObject({
      eventType: "delegation.updated",
      itemId: "call-live-1",
      payload: {
        status: "running",
        children: [{ childId: "call-live-1", model: "grok-4.7", status: "running" }],
      },
    });
    expect(valid(spawned[0]!).ok).toBe(true);

    // Identical no-op launch update is deduplicated.
    const dupLaunch = map({
      type: "tool_call",
      tag: "tool_call_update",
      toolCallId: "call-live-1",
      status: "completed",
      rawOutput: {
        type: "Text",
        text: "Subagent started in background.\nsubagent_id: child-live-1\ntype: explore",
      },
    });
    expect(dupLaunch).toEqual([]);

    // subagent_progress populates concise activitySummary.
    const progress1 = map({
      type: "tool_call",
      tag: "tool_call_update",
      toolCallId: "call-live-1",
      _meta: {
        paperclipGrokSubagent: {
          parentToolCallId: "call-live-1",
          childSessionId: "child-live-1",
          event: "progress",
          progress: {
            durationMs: 4200,
            turnCount: 2,
            toolCallCount: 3,
            tokensUsed: 1850,
            contextUsagePct: 12.5,
            toolsUsed: ["list_dir", "read_file", "grep_search"],
          },
        },
      },
    });
    expect(progress1).toHaveLength(1);
    expect(progress1[0]).toMatchObject({
      eventType: "delegation.updated",
      itemId: "call-live-1",
      payload: {
        status: "running",
        children: [
          {
            childId: "call-live-1",
            model: "grok-4.7",
            status: "running",
            activitySummary: "3 tool calls (grep_search) · 4s · 1.9k tokens",
          },
        ],
      },
    });
    expect(valid(progress1[0]!).ok).toBe(true);

    // Identical progress snapshot is deduplicated.
    const progressDup = map({
      type: "tool_call",
      tag: "tool_call_update",
      toolCallId: "call-live-1",
      _meta: {
        paperclipGrokSubagent: {
          parentToolCallId: "call-live-1",
          childSessionId: "child-live-1",
          event: "progress",
          progress: {
            durationMs: 4300,
            turnCount: 2,
            toolCallCount: 3,
            tokensUsed: 1850,
            contextUsagePct: 12.5,
            toolsUsed: ["list_dir", "read_file", "grep_search"],
          },
        },
      },
    });
    expect(progressDup).toEqual([]);

    // subagent_finished settles immediately with stripped result.
    const finished = map({
      type: "tool_call",
      tag: "tool_call_update",
      toolCallId: "call-live-1",
      rawOutput: {
        type: "SubagentFinished",
        output: "42 files in src/\n\n<subagent_meta>id=child-live-1</subagent_meta>",
      },
      _meta: {
        paperclipGrokSubagent: {
          parentToolCallId: "call-live-1",
          childSessionId: "child-live-1",
          event: "finished",
          status: "completed",
        },
      },
    });
    expect(finished).toHaveLength(1);
    expect(finished[0]).toMatchObject({
      eventType: "delegation.completed",
      itemId: "call-live-1",
      payload: {
        status: "completed",
        children: [
          {
            childId: "call-live-1",
            model: "grok-4.7",
            status: "completed",
            activitySummary: null,
            result: "42 files in src/",
          },
        ],
      },
    });
    expect(valid(finished[0]!).ok).toBe(true);

    // Later get_command_or_subagent_output for the already-settled subagent emits nothing.
    const lateWait = map({
      type: "tool_call",
      tag: "tool_call_update",
      toolCallId: "call-late-wait",
      status: "completed",
      rawOutput: {
        type: "TaskOutput",
        Result: { task_id: "child-live-1", status: "completed", output: "42 files in src/" },
      },
    });
    expect(lateWait).toEqual([]);
  });

  it("keeps failed or cancelled subagent wait calls visible, ignores late progress after foreground completion, and decodes Grok Bash byte-array output", () => {
    const map = pipeline();

    // Foreground spawn completes, then a late synthetic progress arrives -> ignored, card stays completed.
    map({
      type: "tool_call",
      tag: "tool_call",
      toolCallId: "call-fg-done",
      title: "spawn_subagent",
      status: "pending",
      rawInput: { subagent_type: "explore", description: "Check file", background: false },
      _meta: { "x.ai/tool": { name: "spawn_subagent" } },
    });
    const fgDone = map({
      type: "tool_call",
      tag: "tool_call_update",
      toolCallId: "call-fg-done",
      status: "completed",
      rawOutput: { type: "SubagentCompleted", output: "FG_ANSWER", subagent_id: "sub-fg-done" },
    });
    expect(fgDone[0]).toMatchObject({
      eventType: "delegation.completed",
      payload: { status: "completed", children: [{ status: "completed", result: "FG_ANSWER" }] },
    });
    const lateFgProgress = map({
      type: "tool_call",
      tag: "tool_call_update",
      toolCallId: "call-fg-done",
      _meta: {
        paperclipGrokSubagent: {
          parentToolCallId: "call-fg-done",
          childSessionId: "sub-fg-done",
          event: "progress",
          progress: { toolCallCount: 2, toolsUsed: ["read_file"] },
        },
      },
    });
    expect(lateFgProgress).toEqual([]);

    // Background spawn + wait that fails -> failed wait row stays visible instead of vanishing.
    map({
      type: "tool_call",
      tag: "tool_call",
      toolCallId: "call-bg-wait-fail",
      title: "spawn_subagent",
      status: "pending",
      rawInput: { subagent_type: "explore", description: "Bg task", background: true },
      _meta: { "x.ai/tool": { name: "spawn_subagent" }, subagentBackground: true },
    });
    map({
      type: "tool_call",
      tag: "tool_call_update",
      toolCallId: "call-bg-wait-fail",
      status: "completed",
      rawOutput: { type: "Text", text: "Subagent started in background.\nsubagent_id: sub-wait-fail" },
    });
    expect(
      map({
        type: "tool_call",
        tag: "tool_call",
        toolCallId: "call-wait-err",
        title: "get_command_or_subagent_output",
        status: "pending",
        rawInput: { task_ids: ["sub-wait-fail"] },
        _meta: { "x.ai/tool": { name: "get_command_or_subagent_output" } },
      }),
    ).toEqual([]);
    const failedWait = map({
      type: "tool_call",
      tag: "tool_call_update",
      toolCallId: "call-wait-err",
      status: "failed",
      rawOutput: { type: "Text", text: "wait timed out with error" },
    });
    expect(failedWait).toHaveLength(1);
    expect(failedWait[0]).toMatchObject({
      eventType: "tool.execution.completed",
      itemId: "call-wait-err",
      payload: { status: "failed" },
    });

    // Child Bash tool call decodes Grok UTF-8 byte array output in lineage tracker too.
    const childBash = map({
      type: "tool_call",
      tag: "tool_call_update",
      toolCallId: "call-child-bash",
      title: "run_terminal_command",
      kind: "execute",
      status: "completed",
      rawOutput: { type: "Bash", output: Array.from(Buffer.from("   5 files\n", "utf8")) },
      _meta: { paperclipGrokSubagent: { parentToolCallId: "call-bg-wait-fail", childSessionId: "sub-wait-fail" } },
    });
    expect(childBash).toHaveLength(1);
    expect(childBash[0]).toMatchObject({
      eventType: "tool.execution.completed",
      payload: { parentItemId: "call-bg-wait-fail", output: "   5 files\n" },
    });
  });
});
