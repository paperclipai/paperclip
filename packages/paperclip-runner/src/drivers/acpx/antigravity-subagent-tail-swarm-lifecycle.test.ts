import { appendFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AcpRuntimeEvent } from "acpx/runtime";
import { afterEach, describe, expect, it } from "vitest";
import {
  canonicalProviderEventsFromAcpxRuntimeEvent,
  createAcpxToolEventNormalizer,
  type AcpRuntimeEventShape,
} from "../../provider-events.js";
import { validatePrpEvent } from "../../protocol/replay-contract.js";
import { createAntigravityToolEventProjection } from "./antigravity-activity.js";
import { createAntigravitySubagentLineageTracker } from "./antigravity-subagent-lineage.js";
import { canonicalChildToolCallId } from "./antigravity-subagent-tail-helpers.js";
import { createAntigravitySubagentTail } from "./antigravity-subagent-tail.js";
import { antigravitySwarmEvent } from "./antigravity-swarm-presentation.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function createProjectionPipeline(workingDirectory?: string) {
  const projectTool = createAntigravityToolEventProjection();
  const normalize = createAcpxToolEventNormalizer<AcpRuntimeEventShape>({ now: () => 0 });
  const track = createAntigravitySubagentLineageTracker<AcpRuntimeEventShape>();
  const context = workingDirectory ? { workingDirectory } : {};
  const map = (raw: AcpRuntimeEvent | null) => {
    if (!raw) return [];
    const projected = projectTool(raw);
    if (!projected) return [];
    return canonicalProviderEventsFromAcpxRuntimeEvent(
      track(normalize(projected as AcpRuntimeEventShape)),
      "fallback",
      "turn-1",
      context,
    );
  };
  map.settle = () =>
    track.settle().flatMap((event) =>
      canonicalProviderEventsFromAcpxRuntimeEvent(event, "fallback", "turn-1", context),
    );
  return map;
}

function validateCanonical(
  event: ReturnType<typeof canonicalProviderEventsFromAcpxRuntimeEvent>[number],
) {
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
    emittedAt: "2026-12-29T18:00:00.000Z",
    payload: event.payload,
  });
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 1_500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error("Timed out waiting for condition");
}

describe("Antigravity swarm helper multi-turn lifecycle", () => {
  it("treats a swarm helper turn_complete as waiting, keeps polling active across wakes, captures later progress and results, and settles on killed", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "paperclip-ag-swarm-wake-")));
    roots.push(root);
    const workspace = join(root, "ws");
    const stateDir = join(root, "gemini-dir");
    const sessionId = "coord-multi-turn-1";
    const childUuid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const swarmDir = join(stateDir, "antigravity-cli", "brain", sessionId, ".system_generated", "swarm");
    const childLogs = join(stateDir, "antigravity-cli", "brain", childUuid, ".system_generated", "logs");
    await mkdir(workspace, { recursive: true });
    await mkdir(swarmDir, { recursive: true });
    await mkdir(childLogs, { recursive: true });

    const emitted: AcpRuntimeEvent[] = [];
    const tail = createAntigravitySubagentTail({
      sessionId,
      stateDirectory: stateDir,
      workspace,
      pushEvent: (event) => emitted.push(event),
      initialPollMs: 15,
      maxPollMs: 30,
      enableWatch: false,
    });

    const map = createProjectionPipeline(workspace);
    const addUpdate = {
      sessionUpdate: "tool_call",
      toolCallId: "call_swarm_multi_1",
      name: "swarm",
      args: { action: "add", name: "worker-a", brief: "Implement feature and address review" },
      rawInput: { action: "add", name: "worker-a", brief: "Implement feature and address review" },
      status: "in_progress",
      kind: "other",
      title: "Run swarm",
    };
    const addEvent = antigravitySwarmEvent(addUpdate, workspace)!;
    expect(tail.handleSessionUpdate(addUpdate, addEvent)).toBe(false);
    const canonical = [...map(addEvent)];

    await writeFile(
      join(swarmDir, "members.json"),
      JSON.stringify({
        members: {
          "worker-a": {
            conversation_id: childUuid,
            applied_model: "gemini-4-neon-high",
            wake_mode: "working",
            killed: false,
          },
        },
      }),
    );
    await writeFile(
      join(childLogs, "transcript.jsonl"),
      `${JSON.stringify({
        PLANNER_RESPONSE: {
          model: "gemini-4-neon-high",
          tool_calls: [
            { id: "turn1_read", name: "read_file", args: { Path: `${workspace}/a.ts`, toolSummary: "Read a.ts" } },
          ],
          response: "Turn 1 draft complete",
        },
        type: "turn_complete",
        status: "completed",
      })}\n`,
    );

    await tail.refreshNow();
    expect(tail.activeCount()).toBe(1);

    const emittedAfterTurn1 = emitted.splice(0);
    for (const evt of emittedAfterTurn1) canonical.push(...map(evt));
    const delegationsAfterTurn1 = canonical.filter((evt) => evt.payload.schema === "paperclip.delegation.v1");
    expect(delegationsAfterTurn1.some((evt) => evt.eventType === "delegation.completed")).toBe(false);
    expect(delegationsAfterTurn1.at(-1)).toMatchObject({
      eventType: "delegation.updated",
      payload: {
        status: "waiting",
        children: [{ status: "waiting", result: null }],
      },
    });

    await writeFile(
      join(swarmDir, "members.json"),
      JSON.stringify({
        members: {
          "worker-a": {
            conversation_id: childUuid,
            applied_model: "gemini-4-neon-high",
            wake_mode: "mentions",
            killed: false,
          },
        },
      }),
    );
    await tail.refreshNow();
    expect(tail.activeCount()).toBe(1);

    await writeFile(
      join(swarmDir, "members.json"),
      JSON.stringify({
        members: {
          "worker-a": {
            conversation_id: childUuid,
            applied_model: "gemini-4-neon-high",
            wake_mode: "working",
            killed: false,
          },
        },
      }),
    );
    await waitForCondition(() =>
      emitted.some((evt) => {
        const meta = (evt as unknown as Record<string, unknown>).paperclipAntigravitySwarm as
          | { action?: string; state?: string }
          | undefined;
        return meta?.action === "progress" && meta.state === "running";
      }),
    );
    expect(tail.activeCount()).toBe(1);

    await appendFile(
      join(childLogs, "transcript.jsonl"),
      `${JSON.stringify({
        PLANNER_RESPONSE: {
          tool_calls: [
            { id: "turn2_edit", name: "edit_file", args: { Path: `${workspace}/a.ts`, toolSummary: "Patch a.ts" } },
          ],
        },
      })}\n`,
    );

    await waitForCondition(() =>
      emitted.some((evt) => evt.type === "tool_call" && evt.toolCallId === "call_swarm_multi_1:turn2_edit"),
    );
    expect(tail.activeCount()).toBe(1);

    const emittedAfterWake = emitted.splice(0);
    for (const evt of emittedAfterWake) canonical.push(...map(evt));
    const delegationsAfterWake = canonical.filter((evt) => evt.payload.schema === "paperclip.delegation.v1");
    expect(delegationsAfterWake.some((evt) => evt.eventType === "delegation.completed")).toBe(false);
    expect(delegationsAfterWake.at(-1)).toMatchObject({
      eventType: "delegation.updated",
      payload: {
        status: "running",
        children: [{ status: "running", activitySummary: "Patch a.ts", result: null }],
      },
    });

    await appendFile(
      join(childLogs, "transcript.jsonl"),
      `${JSON.stringify({
        PLANNER_RESPONSE: {
          response: "Turn 2 final verified patch",
        },
        stop_reason: "end_turn",
      })}\n`,
    );
    await writeFile(
      join(swarmDir, "members.json"),
      JSON.stringify({
        members: {
          "worker-a": {
            conversation_id: childUuid,
            applied_model: "gemini-4-neon-high",
            wake_mode: "mentions",
            killed: true,
          },
        },
      }),
    );

    await tail.drain();
    expect(tail.activeCount()).toBe(0);

    for (const evt of emitted.splice(0)) canonical.push(...map(evt));
    for (const evt of canonical) expect(validateCanonical(evt).ok).toBe(true);

    const finalDelegations = canonical.filter((evt) => evt.payload.schema === "paperclip.delegation.v1");
    expect(finalDelegations.at(-1)).toMatchObject({
      eventType: "delegation.completed",
      payload: {
        delegationId: "call_swarm_multi_1",
        status: "completed",
        children: [
          {
            childId: "call_swarm_multi_1",
            role: "worker-a",
            status: "completed",
            result: "Turn 2 final verified patch",
          },
        ],
      },
    });

    const childTools = canonical.filter((evt) => evt.payload.schema === "paperclip.tool.execution.v1");
    expect(childTools.map((evt) => evt.itemId)).toContain("call_swarm_multi_1:turn1_read");
    expect(childTools.map((evt) => evt.itemId)).toContain("call_swarm_multi_1:turn2_edit");
  });

  it("wakes a waiting swarm helper on new transcript activity without members.json changes and settles on enclosing turn drain and settle", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "paperclip-ag-swarm-drain-")));
    roots.push(root);
    const workspace = join(root, "ws");
    const stateDir = join(root, "gemini-dir");
    const sessionId = "coord-drain-settle-1";
    const childUuid = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
    const swarmDir = join(stateDir, "antigravity-cli", "brain", sessionId, ".system_generated", "swarm");
    const childLogs = join(stateDir, "antigravity-cli", "brain", childUuid, ".system_generated", "logs");
    await mkdir(workspace, { recursive: true });
    await mkdir(swarmDir, { recursive: true });
    await mkdir(childLogs, { recursive: true });

    const emitted: AcpRuntimeEvent[] = [];
    const tail = createAntigravitySubagentTail({
      sessionId,
      stateDirectory: stateDir,
      workspace,
      pushEvent: (event) => emitted.push(event),
      enableWatch: false,
    });
    const map = createProjectionPipeline(workspace);
    const addUpdate = {
      sessionUpdate: "tool_call",
      toolCallId: "call_swarm_drain_1",
      name: "swarm",
      args: { action: "add", name: "analyst", brief: "Analyze reports" },
      rawInput: { action: "add", name: "analyst", brief: "Analyze reports" },
      status: "in_progress",
      kind: "other",
      title: "Run swarm",
    };
    const addEvent = antigravitySwarmEvent(addUpdate, workspace)!;
    tail.handleSessionUpdate(addUpdate, addEvent);
    const canonical = [...map(addEvent)];

    await writeFile(
      join(swarmDir, "members.json"),
      JSON.stringify({
        members: {
          analyst: { conversation_id: childUuid, wake_mode: "mentions", killed: false },
        },
      }),
    );
    await writeFile(
      join(childLogs, "transcript.jsonl"),
      `${JSON.stringify({
        PLANNER_RESPONSE: { response: "Initial pass complete" },
        stop_reason: "end_turn",
      })}\n`,
    );
    await tail.refreshNow();
    expect(tail.activeCount()).toBe(1);

    await appendFile(
      join(childLogs, "transcript.jsonl"),
      `${JSON.stringify({
        PLANNER_RESPONSE: {
          tool_calls: [
            { id: "turn2_search", name: "grep_search", args: { query: "metric", toolSummary: "Search metrics" } },
          ],
        },
      })}\n`,
    );
    await tail.refreshNow();
    expect(tail.activeCount()).toBe(1);

    for (const evt of emitted.splice(0)) canonical.push(...map(evt));
    const midDelegations = canonical.filter((evt) => evt.payload.schema === "paperclip.delegation.v1");
    expect(midDelegations.at(-1)).toMatchObject({
      eventType: "delegation.updated",
      payload: {
        status: "running",
        children: [{ status: "running", activitySummary: "Search metrics", result: null }],
      },
    });

    await appendFile(
      join(childLogs, "transcript.jsonl"),
      `${JSON.stringify({
        PLANNER_RESPONSE: { response: "Second pass final report" },
        type: "turn_complete",
        status: "completed",
      })}\n`,
    );
    await tail.drain();
    expect(tail.activeCount()).toBe(1);

    for (const evt of emitted.splice(0)) canonical.push(...map(evt));
    canonical.push(...map.settle());

    const finalDelegations = canonical.filter((evt) => evt.payload.schema === "paperclip.delegation.v1");
    expect(finalDelegations.at(-1)).toMatchObject({
      eventType: "delegation.completed",
      payload: {
        delegationId: "call_swarm_drain_1",
        status: "completed",
        children: [
          {
            childId: "call_swarm_drain_1",
            role: "analyst",
            status: "completed",
            result: "Second pass final report",
          },
        ],
      },
    });
  });

  it("preserves real failed terminal state for swarm helpers and still completes invoke_subagent immediately on turn_complete", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "paperclip-ag-swarm-vs-invoke-")));
    roots.push(root);
    const workspace = join(root, "ws");
    const stateDir = join(root, "gemini-dir");
    const sessionId = "coord-mixed-1";
    const swarmChildUuid = "11111111-2222-4333-8444-555555555551";
    const invokeChildUuid = "22222222-3333-4444-8555-666666666662";
    const swarmDir = join(stateDir, "antigravity-cli", "brain", sessionId, ".system_generated", "swarm");
    const subagentsDir = join(stateDir, "antigravity-cli", "brain", sessionId, ".system_generated", "subagents");
    const swarmChildLogs = join(stateDir, "antigravity-cli", "brain", swarmChildUuid, ".system_generated", "logs");
    const invokeChildLogs = join(stateDir, "antigravity-cli", "brain", invokeChildUuid, ".system_generated", "logs");
    await mkdir(workspace, { recursive: true });
    await mkdir(swarmDir, { recursive: true });
    await mkdir(subagentsDir, { recursive: true });
    await mkdir(swarmChildLogs, { recursive: true });
    await mkdir(invokeChildLogs, { recursive: true });

    const emitted: AcpRuntimeEvent[] = [];
    const tail = createAntigravitySubagentTail({
      sessionId,
      stateDirectory: stateDir,
      workspace,
      pushEvent: (event) => emitted.push(event),
      enableWatch: false,
    });
    const map = createProjectionPipeline(workspace);

    const swarmAdd = {
      sessionUpdate: "tool_call",
      toolCallId: "call_swarm_fail_1",
      name: "swarm",
      args: { action: "add", name: "crasher", brief: "Run failing build" },
      rawInput: { action: "add", name: "crasher", brief: "Run failing build" },
      status: "in_progress",
      kind: "other",
      title: "Run swarm",
    };
    const invokeCall = {
      sessionUpdate: "tool_call",
      toolCallId: "call_invoke_done_1",
      name: "invoke_subagent",
      args: { Prompt: "Inspect config", Role: "Config Reader", TypeName: "research" },
      rawInput: { Prompt: "Inspect config", Role: "Config Reader", TypeName: "research" },
      status: "in_progress",
      kind: "other",
      title: "Run invoke_subagent",
    };
    const invokeLaunchComplete = {
      ...invokeCall,
      sessionUpdate: "tool_call_update",
      status: "completed",
    };

    const swarmEvent = antigravitySwarmEvent(swarmAdd, workspace)!;
    const invokeStartEvent = antigravitySwarmEvent(invokeCall, workspace)!;
    const invokeLaunchEvent = antigravitySwarmEvent(invokeLaunchComplete, workspace)!;
    tail.handleSessionUpdate(swarmAdd, swarmEvent);
    tail.handleSessionUpdate(invokeCall, invokeStartEvent);
    tail.handleSessionUpdate(invokeLaunchComplete, invokeLaunchEvent);
    const canonical = [...map(swarmEvent), ...map(invokeStartEvent), ...map(invokeLaunchEvent)];
    expect(tail.activeCount()).toBe(2);

    await writeFile(
      join(swarmDir, "members.json"),
      JSON.stringify({
        members: {
          crasher: { conversation_id: swarmChildUuid, wake_mode: "working", killed: false },
        },
      }),
    );
    await writeFile(
      join(subagentsDir, `${invokeChildUuid}.json`),
      JSON.stringify({
        conversation_id: invokeChildUuid,
        tool_call_id: "call_invoke_done_1",
        role: "Config Reader",
        type_name: "research",
      }),
    );
    await writeFile(
      join(swarmChildLogs, "transcript.jsonl"),
      `${JSON.stringify({
        PLANNER_RESPONSE: { response: "Build crashed on missing env" },
        type: "turn_failed",
        status: "failed",
      })}\n`,
    );
    await writeFile(
      join(invokeChildLogs, "transcript.jsonl"),
      `${JSON.stringify({
        PLANNER_RESPONSE: { response: "Config verified OK" },
        type: "turn_complete",
        status: "completed",
      })}\n`,
    );

    await tail.refreshNow();
    expect(tail.activeCount()).toBe(0);

    await writeFile(
      join(swarmDir, "members.json"),
      JSON.stringify({
        members: {
          crasher: { conversation_id: swarmChildUuid, wake_mode: "mentions", killed: true },
        },
      }),
    );
    await tail.drain();
    expect(tail.activeCount()).toBe(0);

    for (const evt of emitted.splice(0)) canonical.push(...map(evt));
    for (const evt of canonical) expect(validateCanonical(evt).ok).toBe(true);

    const delegations = canonical.filter((evt) => evt.payload.schema === "paperclip.delegation.v1");
    const swarmFinal = delegations.filter((evt) => evt.payload.delegationId === "call_swarm_fail_1").at(-1);
    const invokeFinal = delegations.filter((evt) => evt.payload.delegationId === "call_invoke_done_1").at(-1);

    expect(swarmFinal).toMatchObject({
      eventType: "delegation.completed",
      payload: {
        status: "failed",
        children: [{ status: "failed", result: "Build crashed on missing env" }],
      },
    });
    expect(invokeFinal).toMatchObject({
      eventType: "delegation.completed",
      payload: {
        status: "completed",
        children: [{ status: "completed", result: "Config verified OK" }],
      },
    });
  });

  it("defers settling a stopped swarm helper until all pending transcript batches are read and preserves the final answer", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "paperclip-ag-swarm-multibatch-ok-")));
    roots.push(root);
    const workspace = join(root, "ws");
    const stateDir = join(root, "gemini-dir");
    const sessionId = "coord-multibatch-ok-1";
    const childUuid = "33333333-4444-4555-8666-777777777773";
    const swarmDir = join(stateDir, "antigravity-cli", "brain", sessionId, ".system_generated", "swarm");
    const childLogs = join(stateDir, "antigravity-cli", "brain", childUuid, ".system_generated", "logs");
    await mkdir(workspace, { recursive: true });
    await mkdir(swarmDir, { recursive: true });
    await mkdir(childLogs, { recursive: true });

    await writeFile(
      join(swarmDir, "members.json"),
      JSON.stringify({
        members: {
          researcher: { conversation_id: childUuid, wake_mode: "mentions", killed: true },
        },
      }),
    );

    const transcriptLines = [
      JSON.stringify({
        PLANNER_RESPONSE: { response: "Turn 1 preliminary answer" },
        type: "turn_complete",
        status: "completed",
      }),
      ...Array.from({ length: 515 }, (_, index) =>
        JSON.stringify({ type: "progress", step: index + 1 }),
      ),
      JSON.stringify({
        PLANNER_RESPONSE: { response: "Turn 2 final answer" },
        type: "turn_complete",
        status: "completed",
      }),
    ];
    await writeFile(join(childLogs, "transcript.jsonl"), `${transcriptLines.join("\n")}\n`);

    const emitted: AcpRuntimeEvent[] = [];
    const tail = createAntigravitySubagentTail({
      sessionId,
      stateDirectory: stateDir,
      workspace,
      pushEvent: (event) => emitted.push(event),
      enableWatch: false,
      initialPollMs: 25,
    });
    const map = createProjectionPipeline(workspace);

    const swarmAdd = {
      sessionUpdate: "tool_call",
      toolCallId: "call_swarm_multibatch_ok_1",
      name: "swarm",
      args: { action: "add", name: "researcher", brief: "Analyze multi-batch logs" },
      rawInput: { action: "add", name: "researcher", brief: "Analyze multi-batch logs" },
      status: "in_progress",
      kind: "other",
      title: "Run swarm",
    };
    const swarmEvent = antigravitySwarmEvent(swarmAdd, workspace)!;
    tail.handleSessionUpdate(swarmAdd, swarmEvent);
    const canonical = [...map(swarmEvent)];

    await tail.refreshNow();
    expect(tail.activeCount()).toBe(1);
    const afterFirstBatchRaw = emitted.splice(0);
    for (const evt of afterFirstBatchRaw) canonical.push(...map(evt));
    const afterFirstBatch = canonical.filter((evt) => evt.payload.schema === "paperclip.delegation.v1");
    expect(afterFirstBatch.some((evt) => evt.eventType === "delegation.completed")).toBe(false);
    expect(afterFirstBatch.at(-1)).toMatchObject({
      eventType: "delegation.updated",
      payload: {
        delegationId: "call_swarm_multibatch_ok_1",
        status: "waiting",
        children: [{ status: "waiting", result: null }],
      },
    });

    await waitForCondition(() => tail.activeCount() === 0);
    await tail.drain();

    for (const evt of emitted.splice(0)) canonical.push(...map(evt));
    for (const evt of canonical) expect(validateCanonical(evt).ok).toBe(true);

    const delegations = canonical.filter((evt) => evt.payload.schema === "paperclip.delegation.v1");
    expect(delegations.at(-1)).toMatchObject({
      eventType: "delegation.completed",
      payload: {
        delegationId: "call_swarm_multibatch_ok_1",
        status: "completed",
        children: [{ status: "completed", result: "Turn 2 final answer" }],
      },
    });
  });

  it("preserves failed terminal state from a later transcript batch when a swarm helper is already killed", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "paperclip-ag-swarm-multibatch-fail-")));
    roots.push(root);
    const workspace = join(root, "ws");
    const stateDir = join(root, "gemini-dir");
    const sessionId = "coord-multibatch-fail-1";
    const childUuid = "44444444-5555-4666-8777-888888888884";
    const swarmDir = join(stateDir, "antigravity-cli", "brain", sessionId, ".system_generated", "swarm");
    const childLogs = join(stateDir, "antigravity-cli", "brain", childUuid, ".system_generated", "logs");
    await mkdir(workspace, { recursive: true });
    await mkdir(swarmDir, { recursive: true });
    await mkdir(childLogs, { recursive: true });

    await writeFile(
      join(swarmDir, "members.json"),
      JSON.stringify({
        members: {
          crasher: { conversation_id: childUuid, wake_mode: "mentions", killed: true },
        },
      }),
    );

    const transcriptLines = [
      JSON.stringify({
        PLANNER_RESPONSE: { response: "Turn 1 partial output" },
        type: "turn_complete",
        status: "completed",
      }),
      ...Array.from({ length: 280 }, (_, index) =>
        JSON.stringify({ type: "progress", step: index + 1 }),
      ),
      JSON.stringify({
        PLANNER_RESPONSE: { response: "Batch 2 fatal crash" },
        type: "turn_failed",
        status: "failed",
      }),
    ];
    await writeFile(join(childLogs, "transcript.jsonl"), `${transcriptLines.join("\n")}\n`);

    const emitted: AcpRuntimeEvent[] = [];
    const tail = createAntigravitySubagentTail({
      sessionId,
      stateDirectory: stateDir,
      workspace,
      pushEvent: (event) => emitted.push(event),
      enableWatch: false,
      initialPollMs: 5_000,
    });
    const map = createProjectionPipeline(workspace);

    const swarmAdd = {
      sessionUpdate: "tool_call",
      toolCallId: "call_swarm_multibatch_fail_1",
      name: "swarm",
      args: { action: "add", name: "crasher", brief: "Run multi-batch failing build" },
      rawInput: { action: "add", name: "crasher", brief: "Run multi-batch failing build" },
      status: "in_progress",
      kind: "other",
      title: "Run swarm",
    };
    const swarmEvent = antigravitySwarmEvent(swarmAdd, workspace)!;
    tail.handleSessionUpdate(swarmAdd, swarmEvent);
    const canonical = [...map(swarmEvent)];

    await tail.refreshNow();
    expect(tail.activeCount()).toBe(1);

    await tail.drain();
    expect(tail.activeCount()).toBe(0);

    for (const evt of emitted.splice(0)) canonical.push(...map(evt));
    for (const evt of canonical) expect(validateCanonical(evt).ok).toBe(true);

    const delegations = canonical.filter((evt) => evt.payload.schema === "paperclip.delegation.v1");
    expect(delegations.at(-1)).toMatchObject({
      eventType: "delegation.completed",
      payload: {
        delegationId: "call_swarm_multibatch_fail_1",
        status: "failed",
        children: [{ status: "failed", result: "Batch 2 fatal crash" }],
      },
    });
  });

  it("defers settling a stopped swarm helper until pending swarm board batches finish", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "paperclip-ag-swarm-multibatch-board-")));
    roots.push(root);
    const workspace = join(root, "ws");
    const stateDir = join(root, "gemini-dir");
    const sessionId = "coord-multibatch-board-1";
    const childUuid = "55555555-6666-4777-8888-999999999995";
    const swarmDir = join(stateDir, "antigravity-cli", "brain", sessionId, ".system_generated", "swarm");
    await mkdir(workspace, { recursive: true });
    await mkdir(swarmDir, { recursive: true });

    await writeFile(
      join(swarmDir, "members.json"),
      JSON.stringify({
        members: {
          poster: { conversation_id: childUuid, wake_mode: "mentions", killed: true },
        },
      }),
    );

    const boardLines = [
      ...Array.from({ length: 260 }, (_, index) =>
        JSON.stringify({
          seq: index + 1,
          agent: "poster",
          text: `[update] Board step ${index + 1}`,
          kind: "post",
        }),
      ),
      JSON.stringify({
        seq: 261,
        agent: "poster",
        text: "[done] Final board summary",
        kind: "post",
      }),
    ];
    await writeFile(join(swarmDir, "board.jsonl"), `${boardLines.join("\n")}\n`);

    const emitted: AcpRuntimeEvent[] = [];
    const tail = createAntigravitySubagentTail({
      sessionId,
      stateDirectory: stateDir,
      workspace,
      pushEvent: (event) => emitted.push(event),
      enableWatch: false,
      initialPollMs: 5_000,
    });
    const map = createProjectionPipeline(workspace);

    const swarmAdd = {
      sessionUpdate: "tool_call",
      toolCallId: "call_swarm_multibatch_board_1",
      name: "swarm",
      args: { action: "add", name: "poster", brief: "Post board updates" },
      rawInput: { action: "add", name: "poster", brief: "Post board updates" },
      status: "in_progress",
      kind: "other",
      title: "Run swarm",
    };
    const swarmEvent = antigravitySwarmEvent(swarmAdd, workspace)!;
    tail.handleSessionUpdate(swarmAdd, swarmEvent);
    const canonical = [...map(swarmEvent)];

    await tail.refreshNow();
    expect(tail.activeCount()).toBe(1);

    await tail.drain();
    expect(tail.activeCount()).toBe(0);

    for (const evt of emitted.splice(0)) canonical.push(...map(evt));
    for (const evt of canonical) expect(validateCanonical(evt).ok).toBe(true);

    const delegations = canonical.filter((evt) => evt.payload.schema === "paperclip.delegation.v1");
    expect(delegations.at(-1)).toMatchObject({
      eventType: "delegation.completed",
      payload: {
        delegationId: "call_swarm_multibatch_board_1",
        status: "completed",
        children: [{ status: "completed", result: "Final board summary" }],
      },
    });
  });

  it("hashes overlong parent and child tool call IDs deterministically without colliding with parent delegations", () => {
    expect(canonicalChildToolCallId("call_short", "c1")).toBe("call_short:c1");
    const exactParent = `p_${"a".repeat(154)}`;
    expect(canonicalChildToolCallId(exactParent, "c12")).toBe(`${exactParent}:c12`);

    const parent160 = `call_${"a".repeat(155)}`;
    const child160Ids = ["call_1", "call_2", "child:1", "child:2"].map((id) => canonicalChildToolCallId(parent160, id));
    expect(new Set(child160Ids).size).toBe(4);
    expect(canonicalChildToolCallId(parent160, "call_1")).toBe(child160Ids[0]);
    for (const id of child160Ids) {
      expect(id.length).toBeLessThanOrEqual(160);
      expect(Buffer.byteLength(id)).toBeLessThanOrEqual(160);
      expect(id).not.toBe(parent160);
      expect(id).toMatch(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
    }

    const parent240A = `call_${"b".repeat(234)}A`;
    const parent240B = `call_${"b".repeat(234)}B`;
    const child240Ids = [
      canonicalChildToolCallId(parent240A, "call_1"),
      canonicalChildToolCallId(parent240A, "call_2"),
      canonicalChildToolCallId(parent240B, "call_1"),
    ];
    expect(new Set(child240Ids).size).toBe(3);
    expect(canonicalChildToolCallId(parent240A, "call_1")).toBe(child240Ids[0]);
    for (const id of child240Ids) {
      expect(id.length).toBeLessThanOrEqual(160);
      expect(Buffer.byteLength(id)).toBeLessThanOrEqual(160);
      expect(id).not.toBe(parent240A);
      expect(id).not.toBe(parent240A.slice(0, 160));
    }

    const longCallA = canonicalChildToolCallId("call_short", "x".repeat(200));
    const longCallB = canonicalChildToolCallId("call_short", `${"x".repeat(199)}y`);
    expect(longCallA).not.toBe(longCallB);
    expect(longCallA).not.toBe("call_short");
    expect(canonicalChildToolCallId("", "z".repeat(200))).toMatch(/^h_[0-9a-f]{24}$/);

    for (const multiByteParent of ["视".repeat(60), "😀".repeat(50)]) {
      const hashed = canonicalChildToolCallId(multiByteParent, "call_1");
      expect(hashed.length).toBeLessThanOrEqual(160);
      expect(Buffer.byteLength(hashed)).toBeLessThanOrEqual(160);
      expect(hashed.isWellFormed()).toBe(true);
      expect(hashed).not.toBe(multiByteParent);
    }
  });

  it("emits distinct child toolCallIds and reconciles live and artifact updates for 160-char and 240-char parent delegationIds", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "paperclip-ag-long-ids-")));
    roots.push(root);
    const workspace = join(root, "ws");
    const stateDir = join(root, "gemini-dir");
    const sessionId = "coord-long-ids";
    const child160Uuid = "66666666-7777-4888-8999-aaaaaaaaaaa1";
    const child240Uuid = "66666666-7777-4888-8999-aaaaaaaaaaa2";
    const parent160 = `call_parent_${"p".repeat(148)}`;
    const parent240 = `call_parent_${"q".repeat(228)}`;
    const expected240DelegationId = parent240.slice(0, 160);
    const parentLogs = join(stateDir, "antigravity-cli", "brain", sessionId, ".system_generated", "logs");
    const child160Logs = join(stateDir, "antigravity-cli", "brain", child160Uuid, ".system_generated", "logs");
    const child240Logs = join(stateDir, "antigravity-cli", "brain", child240Uuid, ".system_generated", "logs");
    await mkdir(workspace, { recursive: true });
    await mkdir(parentLogs, { recursive: true });
    await mkdir(child160Logs, { recursive: true });
    await mkdir(child240Logs, { recursive: true });

    await writeFile(
      join(parentLogs, "transcript.jsonl"),
      `${[
        JSON.stringify({ tool_call_id: parent160, conversation_id: child160Uuid }),
        JSON.stringify({ tool_call_id: parent240, conversation_id: child240Uuid }),
      ].join("\n")}\n`,
    );

    const emitted: AcpRuntimeEvent[] = [];
    const tail = createAntigravitySubagentTail({
      sessionId,
      stateDirectory: stateDir,
      workspace,
      pushEvent: (event) => emitted.push(event),
      enableWatch: false,
      initialPollMs: 5_000,
    });
    const map = createProjectionPipeline(workspace);
    const canonical: ReturnType<typeof map> = [];

    for (const [id, role] of [[parent160, "Researcher 160"], [parent240, "Researcher 240"]] as const) {
      const update = {
        sessionUpdate: "tool_call",
        toolCallId: id,
        name: "invoke_subagent",
        args: { TypeName: "research", Role: role, Prompt: "Inspect files" },
        rawInput: { TypeName: "research", Role: role, Prompt: "Inspect files" },
        status: "in_progress",
        kind: "other",
        title: "Run invoke_subagent",
      };
      const event = {
        type: "tool_call",
        tag: "tool_call",
        toolCallId: id,
        kind: "other",
        title: "Run invoke_subagent",
        status: "in_progress",
        rawInput: update.rawInput,
        paperclipToolDetail: { toolName: "invoke_subagent" },
      } as unknown as AcpRuntimeEvent;
      tail.handleSessionUpdate(update, event);
      canonical.push(...map(event));
    }

    await tail.refreshNow();
    const liveUpdate = {
      sessionUpdate: "tool_call",
      toolCallId: `${child160Uuid}:call_live_1`,
      name: "read_file",
      title: "read_file src/a.ts",
      status: "in_progress",
      kind: "read",
      rawInput: { path: "src/a.ts" },
    };
    const liveEvent = {
      type: "tool_call",
      tag: "tool_call",
      toolCallId: `${child160Uuid}:call_live_1`,
      kind: "read",
      title: "read_file src/a.ts",
      status: "in_progress",
      paperclipToolDetail: { toolName: "read_file", subject: "read_file src/a.ts" },
    } as unknown as AcpRuntimeEvent;
    expect(tail.handleSessionUpdate(liveUpdate, liveEvent)).toBe(true);

    await writeFile(
      join(child160Logs, "transcript.jsonl"),
      `${[
        JSON.stringify({
          PLANNER_RESPONSE: {
            tool_calls: [
              { id: "call_live_1", name: "read_file", arguments: { path: "src/a.ts" }, status: "completed", output: "ok-a" },
              { id: "call_art_2", name: "read_file", arguments: { path: "src/b.ts" }, status: "completed", output: "ok-b" },
              { name: "read_file", arguments: { path: "src/c.ts" }, status: "completed", output: "ok-c" },
              { name: "read_file", arguments: { path: "src/d.ts" }, status: "completed", output: "ok-d" },
            ],
          },
        }),
        JSON.stringify({ type: "turn_complete", response: "Finished 160-char reads." }),
      ].join("\n")}\n`,
    );
    await writeFile(
      join(child240Logs, "transcript.jsonl"),
      `${[
        JSON.stringify({
          PLANNER_RESPONSE: {
            tool_calls: [
              { id: "c1", name: "read_file", arguments: { path: "src/x.ts" }, status: "completed", output: "ok-x" },
              { id: "c2", name: "read_file", arguments: { path: "src/y.ts" }, status: "completed", output: "ok-y" },
            ],
          },
        }),
        JSON.stringify({ type: "turn_complete", response: "Finished 240-char reads." }),
      ].join("\n")}\n`,
    );

    await tail.drain();
    for (const evt of emitted.splice(0)) canonical.push(...map(evt));
    for (const evt of canonical) expect(validateCanonical(evt).ok).toBe(true);

    const toolEvents = canonical.filter((evt) => evt.payload.schema === "paperclip.tool.execution.v1");
    const tools160 = toolEvents.filter((evt) => evt.payload.parentItemId === parent160);
    const ids160 = new Set(tools160.map((evt) => String(evt.payload.executionId)));
    expect(ids160.size).toBe(4);
    for (const id of ids160) expect(id).not.toBe(parent160);
    const reconciledLive = tools160.filter(
      (evt) => evt.payload.executionId === canonicalChildToolCallId(parent160, "call_live_1"),
    );
    expect(reconciledLive.map((evt) => evt.eventType)).toEqual(["tool.execution.started", "tool.execution.completed"]);

    const tools240 = toolEvents.filter((evt) => evt.payload.parentItemId === expected240DelegationId);
    expect(tools240).toHaveLength(2);
    expect(new Set(tools240.map((evt) => String(evt.payload.executionId))).size).toBe(2);
    for (const evt of tools240) expect(evt.payload.executionId).not.toBe(expected240DelegationId);

    const completed240 = canonical.filter(
      (evt) => evt.eventType === "delegation.completed" && evt.payload.delegationId === expected240DelegationId,
    );
    expect(completed240.at(-1)).toMatchObject({
      payload: { status: "completed", children: [{ status: "completed", result: "Finished 240-char reads." }] },
    });
  });
});
