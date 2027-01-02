import { describe, expect, it } from "vitest";
import {
  canonicalProviderEventsFromAcpxRuntimeEvent,
  createAcpxToolEventNormalizer,
  type AcpRuntimeEventShape,
} from "../../provider-events.js";
import { validatePrpEvent } from "../../protocol/replay-contract.js";
import { acpRuntimeEventFromValidatedSessionUpdate } from "./acp-session-update-event.js";
import { createAntigravitySubagentLineageTracker } from "./antigravity-subagent-lineage.js";
import { antigravitySwarmEvent } from "./antigravity-swarm-presentation.js";

function pipeline() {
  const normalize = createAcpxToolEventNormalizer<AcpRuntimeEventShape>({ now: () => 0 });
  const track = createAntigravitySubagentLineageTracker<AcpRuntimeEventShape>();
  const map = (event: AcpRuntimeEventShape | null) => {
    if (!event) return [];
    return canonicalProviderEventsFromAcpxRuntimeEvent(track(normalize(event)), "fallback", "turn-1");
  };
  map.settle = () =>
    track.settle().flatMap((event) =>
      canonicalProviderEventsFromAcpxRuntimeEvent(event, "fallback", "turn-1"),
    );
  return map;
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

describe("Antigravity subagent lineage", () => {
  it("maps captured normal-mode invoke_subagent calls into paperclip.delegation.v1 events", () => {
    const map = pipeline();
    const rawStart = {
      method: "session/update",
      params: {
        sessionId: "sess-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call_3666495067066428043",
          name: "invoke_subagent",
          args: {
            Prompt: "Read the file `/tmp/ws/alpha.txt` and report:\n1. Its exact secret code word.\n2. Its exact line count.",
            Role: "Alpha File Reader",
            TypeName: "research",
            Model: "gemini-3-flash",
          },
          status: "in_progress",
          kind: "other",
          title: "Run invoke_subagent",
          rawInput: {
            Prompt: "Read the file `/tmp/ws/alpha.txt` and report:\n1. Its exact secret code word.\n2. Its exact line count.",
            Role: "Alpha File Reader",
            TypeName: "research",
            Model: "gemini-3-flash",
          },
        },
      },
    };
    const rawComplete = {
      method: "session/update",
      params: {
        sessionId: "sess-1",
        update: {
          ...rawStart.params.update,
          sessionUpdate: "tool_call_update",
          status: "completed",
        },
      },
    };

    const started = map(acpRuntimeEventFromValidatedSessionUpdate(rawStart) as AcpRuntimeEventShape | null);
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({
      eventType: "delegation.started",
      itemId: "call_3666495067066428043",
      payload: {
        schema: "paperclip.delegation.v1",
        delegationId: "call_3666495067066428043",
        action: "spawn",
        status: "running",
        children: [
          {
            childId: "call_3666495067066428043",
            role: "research",
            model: "gemini-3-flash",
            status: "running",
            summary: "Alpha File Reader",
            prompt: "Read the file `/tmp/ws/alpha.txt` and report:\n1. Its exact secret code word.\n2. Its exact line count.",
            result: null,
          },
        ],
      },
    });
    expect(valid(started[0]!).ok).toBe(true);

    // Live `agy acp` completes the `invoke_subagent` tool call in ~50-94ms with no output while
    // the subagent runs asynchronously for 60-157s; keep it running until turn settlement.
    const launched = map(acpRuntimeEventFromValidatedSessionUpdate(rawComplete) as AcpRuntimeEventShape | null);
    expect(launched).toHaveLength(1);
    expect(launched[0]).toMatchObject({
      eventType: "delegation.updated",
      itemId: "call_3666495067066428043",
      payload: {
        schema: "paperclip.delegation.v1",
        delegationId: "call_3666495067066428043",
        action: "spawn",
        status: "running",
        children: [
          {
            childId: "call_3666495067066428043",
            role: "research",
            model: "gemini-3-flash",
            status: "running",
            summary: "Alpha File Reader",
            result: null,
          },
        ],
      },
    });
    expect(valid(launched[0]!).ok).toBe(true);

    const settled = map.settle();
    expect(settled).toHaveLength(1);
    expect(settled[0]).toMatchObject({
      eventType: "delegation.completed",
      itemId: "call_3666495067066428043",
      payload: {
        schema: "paperclip.delegation.v1",
        delegationId: "call_3666495067066428043",
        action: "spawn",
        status: "completed",
        children: [
          {
            childId: "call_3666495067066428043",
            role: "research",
            model: "gemini-3-flash",
            status: "completed",
            summary: "Alpha File Reader",
          },
        ],
      },
    });
    expect(valid(settled[0]!).ok).toBe(true);
    expect(map.settle()).toEqual([]);
  });

  it("completes normal-mode invoke_subagent immediately when output is returned or when failed/cancelled", () => {
    const map = pipeline();
    const withOutput = map(
      acpRuntimeEventFromValidatedSessionUpdate({
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "call_sync_1",
            name: "invoke_subagent",
            status: "completed",
            kind: "other",
            title: "Run invoke_subagent",
            rawInput: { Prompt: "Check alpha", Role: "Checker", TypeName: "research" },
            rawOutput: "Secret code: ORBIT",
          },
        },
      }) as AcpRuntimeEventShape | null,
    );
    expect(withOutput).toHaveLength(1);
    expect(withOutput[0]).toMatchObject({
      eventType: "delegation.completed",
      itemId: "call_sync_1",
      payload: {
        status: "completed",
        children: [{ childId: "call_sync_1", status: "completed", result: "Secret code: ORBIT" }],
      },
    });
    expect(valid(withOutput[0]!).ok).toBe(true);

    const failed = map(
      acpRuntimeEventFromValidatedSessionUpdate({
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "call_fail_1",
            name: "invoke_subagent",
            status: "failed",
            kind: "other",
            title: "Run invoke_subagent",
            rawInput: { Prompt: "Check beta", Role: "Checker" },
          },
        },
      }) as AcpRuntimeEventShape | null,
    );
    expect(failed[0]).toMatchObject({
      eventType: "delegation.completed",
      itemId: "call_fail_1",
      payload: { status: "failed", children: [{ childId: "call_fail_1", status: "failed" }] },
    });
    expect(map.settle()).toEqual([]);
  });

  it("expands swarm(add) with n > 1 or tasks into indexed helper cards settled individually by kill", () => {
    const workspace = "/work/task";
    const map = pipeline();

    const batchAdd = antigravitySwarmEvent(
      {
        sessionUpdate: "tool_call",
        toolCallId: "call_batch_n",
        name: "swarm",
        args: { action: "add", name: "worker", n: 2, brief: "Inspect files in /work/task.", model: "gemini-3-pro" },
        rawInput: { action: "add", name: "worker", n: 2, brief: "Inspect files in /work/task.", model: "gemini-3-pro" },
        status: "in_progress",
        kind: "other",
        title: "Run swarm",
      },
      workspace,
    ) as AcpRuntimeEventShape;

    const started = map(batchAdd);
    expect(started).toHaveLength(2);
    expect(started[0]).toMatchObject({
      eventType: "delegation.started",
      itemId: "call_batch_n:1",
      payload: {
        delegationId: "call_batch_n:1",
        status: "running",
        children: [{ childId: "call_batch_n:1", role: "worker-1", model: "gemini-3-pro", status: "running" }],
      },
    });
    expect(started[1]).toMatchObject({
      eventType: "delegation.started",
      itemId: "call_batch_n:2",
      payload: {
        delegationId: "call_batch_n:2",
        status: "running",
        children: [{ childId: "call_batch_n:2", role: "worker-2", model: "gemini-3-pro", status: "running" }],
      },
    });
    expect(valid(started[0]!).ok).toBe(true);
    expect(valid(started[1]!).ok).toBe(true);

    // Completing the add tool call keeps both helpers running.
    const launched = map(
      antigravitySwarmEvent(
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "call_batch_n",
          name: "swarm",
          args: { action: "add", name: "worker", n: 2, brief: "Inspect files in /work/task.", model: "gemini-3-pro" },
          rawInput: { action: "add", name: "worker", n: 2, brief: "Inspect files in /work/task.", model: "gemini-3-pro" },
          status: "completed",
          kind: "other",
          title: "Run swarm",
        },
        workspace,
      ) as AcpRuntimeEventShape,
    );
    expect(launched).toHaveLength(2);
    expect(launched.map((e) => e.eventType)).toEqual(["delegation.updated", "delegation.updated"]);

    // Killing worker-1 settles only worker-1.
    const kill1 = map(
      antigravitySwarmEvent(
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "call_kill_w1",
          name: "swarm",
          args: { action: "kill", name: "worker-1" },
          rawInput: { action: "kill", name: "worker-1" },
          status: "completed",
          kind: "other",
          title: "Run swarm",
        },
        workspace,
      ) as AcpRuntimeEventShape,
    );
    expect(kill1).toHaveLength(2);
    expect(kill1[1]).toMatchObject({
      eventType: "delegation.completed",
      itemId: "call_batch_n:1",
      payload: {
        delegationId: "call_batch_n:1",
        status: "completed",
        children: [{ childId: "call_batch_n:1", role: "worker-1", status: "completed" }],
      },
    });

    // Sharded tasks array expands <name>-1..k with per-task slices.
    const taskAdd = map(
      antigravitySwarmEvent(
        {
          sessionUpdate: "tool_call",
          toolCallId: "call_batch_tasks",
          name: "swarm",
          args: { action: "add", name: "shard", brief: "Analyze module.", tasks: ["alpha.ts", "beta.ts"] },
          rawInput: { action: "add", name: "shard", brief: "Analyze module.", tasks: ["alpha.ts", "beta.ts"] },
          status: "in_progress",
          kind: "other",
          title: "Run swarm",
        },
        workspace,
      ) as AcpRuntimeEventShape,
    );
    expect(taskAdd).toHaveLength(2);
    expect(taskAdd[0]).toMatchObject({
      itemId: "call_batch_tasks:1",
      payload: { children: [{ role: "shard-1", summary: expect.stringContaining("alpha.ts") }] },
    });
    expect(taskAdd[1]).toMatchObject({
      itemId: "call_batch_tasks:2",
      payload: { children: [{ role: "shard-2", summary: expect.stringContaining("beta.ts") }] },
    });

    // Turn settle closes worker-2, shard-1, and shard-2 (worker-1 already settled).
    const settled = map.settle();
    expect(settled.map((e) => e.itemId)).toEqual(["call_batch_n:2", "call_batch_tasks:1", "call_batch_tasks:2"]);
  });

  it("maps captured /swarm add and kill/remove/stop calls into paperclip.delegation.v1 events", () => {
    const workspace = "/tmp/paperclip-subagent-test/ws-agy-swarm-t2";
    const map = pipeline();

    const add1Start = antigravitySwarmEvent(
      {
        sessionUpdate: "tool_call",
        toolCallId: "call_6951987720773953676",
        name: "swarm",
        args: {
          action: "add",
          name: "helper-1",
          brief: `Read alpha.txt in ${workspace}. Report back to @coordinator.`,
          model: "gemini-3-pro",
        },
        rawInput: {
          action: "add",
          name: "helper-1",
          brief: `Read alpha.txt in ${workspace}. Report back to @coordinator.`,
          model: "gemini-3-pro",
        },
        status: "in_progress",
        kind: "other",
        title: "Run swarm",
      },
      workspace,
    ) as AcpRuntimeEventShape;

    const add1Done = antigravitySwarmEvent(
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "call_6951987720773953676",
        name: "swarm",
        args: {
          action: "add",
          name: "helper-1",
          brief: `Read alpha.txt in ${workspace}. Report back to @coordinator.`,
          model: "gemini-3-pro",
        },
        rawInput: {
          action: "add",
          name: "helper-1",
          brief: `Read alpha.txt in ${workspace}. Report back to @coordinator.`,
          model: "gemini-3-pro",
        },
        status: "completed",
        kind: "other",
        title: "Run swarm",
      },
      workspace,
    ) as AcpRuntimeEventShape;

    const add2Start = antigravitySwarmEvent(
      {
        sessionUpdate: "tool_call",
        toolCallId: "call_6951987720773951545",
        name: "swarm",
        args: {
          action: "add",
          name: "helper-2",
          brief: `Read beta.txt in ${workspace}. Report back to @coordinator.`,
        },
        rawInput: {
          action: "add",
          name: "helper-2",
          brief: `Read beta.txt in ${workspace}. Report back to @coordinator.`,
        },
        status: "in_progress",
        kind: "other",
        title: "Run swarm",
      },
      workspace,
    ) as AcpRuntimeEventShape;

    const started1 = map(add1Start);
    expect(started1[0]).toMatchObject({
      eventType: "delegation.started",
      itemId: "call_6951987720773953676",
      payload: {
        schema: "paperclip.delegation.v1",
        delegationId: "call_6951987720773953676",
        action: "spawn",
        status: "running",
        children: [
          {
            childId: "call_6951987720773953676",
            role: "helper-1",
            model: "gemini-3-pro",
            status: "running",
            summary: "Read alpha.txt in the task folder",
            prompt: "Read alpha.txt in the task folder. Report back to @coordinator.",
            result: null,
          },
        ],
      },
    });
    expect(valid(started1[0]!).ok).toBe(true);

    // The `swarm(action: "add")` tool call completing means the helper was launched,
    // NOT that the helper finished — it stays running until killed/stopped.
    const launched1 = map(add1Done);
    expect(launched1[0]).toMatchObject({
      eventType: "delegation.updated",
      itemId: "call_6951987720773953676",
      payload: {
        schema: "paperclip.delegation.v1",
        delegationId: "call_6951987720773953676",
        status: "running",
        children: [{ childId: "call_6951987720773953676", role: "helper-1", status: "running" }],
      },
    });
    expect(valid(launched1[0]!).ok).toBe(true);

    const started2 = map(add2Start);
    expect(started2[0]).toMatchObject({
      eventType: "delegation.started",
      itemId: "call_6951987720773951545",
      payload: {
        delegationId: "call_6951987720773951545",
        children: [{ childId: "call_6951987720773951545", role: "helper-2", model: null, status: "running" }],
      },
    });

    // Kill helper-1: in_progress does not settle yet; completed settles helper-1's original delegationId.
    const kill1Start = antigravitySwarmEvent(
      {
        sessionUpdate: "tool_call",
        toolCallId: "call_17402020189403988128",
        name: "swarm",
        args: { action: "kill", name: "helper-1" },
        rawInput: { action: "kill", name: "helper-1" },
        status: "in_progress",
        kind: "other",
        title: "Run swarm",
      },
      workspace,
    ) as AcpRuntimeEventShape;
    expect(map(kill1Start)[0]?.eventType).toBe("tool.execution.started");

    const kill1Done = antigravitySwarmEvent(
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "call_17402020189403988128",
        name: "swarm",
        args: { action: "kill", name: "helper-1" },
        rawInput: { action: "kill", name: "helper-1" },
        status: "completed",
        kind: "other",
        title: "Run swarm",
      },
      workspace,
    ) as AcpRuntimeEventShape;
    const settled1 = map(kill1Done);
    expect(settled1).toHaveLength(2);
    expect(settled1[0]).toMatchObject({
      eventType: "tool.execution.completed",
      itemId: "call_17402020189403988128",
      payload: {
        schema: "paperclip.tool.execution.v1",
        executionId: "call_17402020189403988128",
        status: "completed",
      },
    });
    expect(settled1[1]).toMatchObject({
      eventType: "delegation.completed",
      itemId: "call_6951987720773953676",
      payload: {
        schema: "paperclip.delegation.v1",
        delegationId: "call_6951987720773953676",
        action: "spawn",
        status: "completed",
        children: [
          {
            childId: "call_6951987720773953676",
            role: "helper-1",
            model: "gemini-3-pro",
            status: "completed",
            summary: "Read alpha.txt in the task folder",
          },
        ],
      },
    });
    expect(valid(settled1[0]!).ok).toBe(true);
    expect(valid(settled1[1]!).ok).toBe(true);

    // Kill helper-2: completed-only frame (as observed in live capture t2) settles helper-2 immediately.
    const kill2Done = antigravitySwarmEvent(
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "call_17402020189403988397",
        name: "swarm",
        args: { action: "stop", name: "helper-2" },
        rawInput: { action: "stop", name: "helper-2" },
        status: "completed",
        kind: "other",
        title: "Run swarm",
      },
      workspace,
    ) as AcpRuntimeEventShape;
    const settled2 = map(kill2Done);
    expect(settled2).toHaveLength(2);
    expect(settled2[0]).toMatchObject({
      eventType: "tool.execution.completed",
      itemId: "call_17402020189403988397",
    });
    expect(settled2[1]).toMatchObject({
      eventType: "delegation.completed",
      itemId: "call_6951987720773951545",
      payload: {
        delegationId: "call_6951987720773951545",
        status: "completed",
        children: [{ childId: "call_6951987720773951545", role: "helper-2", status: "completed" }],
      },
    });
    expect(valid(settled2[1]!).ok).toBe(true);
  });

  it("settles active swarm helpers on clean turn completion when no explicit stop call was emitted", () => {
    const workspace = "/tmp/paperclip-subagent-test/ws-agy-swarm-t1";
    const map = pipeline();

    for (const [id, name, file] of [
      ["call_11897542078721140029", "helper-1", "alpha.txt"],
      ["call_11897542078721140648", "helper-2", "beta.txt"],
    ] as const) {
      map(
        antigravitySwarmEvent(
          {
            sessionUpdate: "tool_call",
            toolCallId: id,
            name: "swarm",
            args: { action: "add", name, brief: `Read ${file} in ${workspace}.` },
            rawInput: { action: "add", name, brief: `Read ${file} in ${workspace}.` },
            status: "in_progress",
            kind: "other",
            title: "Run swarm",
          },
          workspace,
        ) as AcpRuntimeEventShape,
      );
      map(
        antigravitySwarmEvent(
          {
            sessionUpdate: "tool_call_update",
            toolCallId: id,
            name: "swarm",
            args: { action: "add", name, brief: `Read ${file} in ${workspace}.` },
            rawInput: { action: "add", name, brief: `Read ${file} in ${workspace}.` },
            status: "completed",
            kind: "other",
            title: "Run swarm",
          },
          workspace,
        ) as AcpRuntimeEventShape,
      );
    }

    const settled = map.settle();
    expect(settled).toHaveLength(2);
    expect(settled[0]).toMatchObject({
      eventType: "delegation.completed",
      itemId: "call_11897542078721140029",
      payload: {
        schema: "paperclip.delegation.v1",
        delegationId: "call_11897542078721140029",
        status: "completed",
        children: [{ childId: "call_11897542078721140029", role: "helper-1", status: "completed" }],
      },
    });
    expect(settled[1]).toMatchObject({
      eventType: "delegation.completed",
      itemId: "call_11897542078721140648",
      payload: {
        schema: "paperclip.delegation.v1",
        delegationId: "call_11897542078721140648",
        status: "completed",
        children: [{ childId: "call_11897542078721140648", role: "helper-2", status: "completed" }],
      },
    });
    expect(valid(settled[0]!).ok).toBe(true);
    expect(valid(settled[1]!).ok).toBe(true);
    // Settling again is idempotent.
    expect(map.settle()).toEqual([]);
  });

  it("marks a failed swarm add as failed and leaves non-delegation swarm tools as tool.execution.*", () => {
    const workspace = "/work/task";
    const map = pipeline();

    const titleEvent = antigravitySwarmEvent(
      {
        sessionUpdate: "tool_call",
        toolCallId: "call_title",
        name: "swarm",
        args: { action: "title", title: "Read files" },
        rawInput: { action: "title", title: "Read files" },
        status: "completed",
        kind: "other",
        title: "Run swarm",
      },
      workspace,
    ) as AcpRuntimeEventShape;
    expect(map(titleEvent)[0]?.eventType).toBe("tool.execution.completed");

    const failedAdd = antigravitySwarmEvent(
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "call_add_fail",
        name: "swarm",
        args: { action: "add", name: "helper-bad", brief: "Do something" },
        rawInput: { action: "add", name: "helper-bad", brief: "Do something" },
        status: "failed",
        kind: "other",
        title: "Run swarm",
      },
      workspace,
    ) as AcpRuntimeEventShape;
    const failed = map(failedAdd);
    expect(failed[0]).toMatchObject({
      eventType: "delegation.completed",
      itemId: "call_add_fail",
      payload: {
        delegationId: "call_add_fail",
        status: "failed",
        children: [{ childId: "call_add_fail", role: "helper-bad", status: "failed" }],
      },
    });
    expect(valid(failed[0]!).ok).toBe(true);
  });

  it("hashes multi-member swarm batch delegationIds when parent toolCallId is 160 chars", () => {
    const map = pipeline();
    const workspace = "/tmp/ws";
    const parent160 = `call_swarm_${"s".repeat(149)}`;
    const batchAdd = antigravitySwarmEvent(
      {
        sessionUpdate: "tool_call",
        toolCallId: parent160,
        name: "swarm",
        args: { action: "add", name: "worker", tasks: ["slice A", "slice B"] },
        rawInput: { action: "add", name: "worker", tasks: ["slice A", "slice B"] },
        status: "in_progress",
        kind: "other",
        title: "Run swarm",
      },
      workspace,
    ) as AcpRuntimeEventShape;

    const events = map(batchAdd);
    expect(events).toHaveLength(2);
    const ids = events.map((evt) => String(evt.payload.delegationId));
    expect(new Set(ids).size).toBe(2);
    for (const id of ids) {
      expect(id.length).toBeLessThanOrEqual(160);
      expect(id).not.toBe(parent160);
    }
    for (const evt of events) expect(valid(evt).ok).toBe(true);
  });
});
