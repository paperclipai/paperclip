import { spawn } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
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
import { openAntigravityAcpRuntime } from "./antigravity-acp-runtime.js";
import { createAntigravityToolEventProjection } from "./antigravity-activity.js";
import { createAntigravitySubagentLineageTracker } from "./antigravity-subagent-lineage.js";
import { createAntigravitySubagentTail } from "./antigravity-subagent-tail.js";
import { antigravitySwarmEvent } from "./antigravity-swarm-presentation.js";
import { ANTIGRAVITY_RUNTIME_VERSION } from "./generated-profiles.js";
import { QUALIFIED_ACPX_PROFILES } from "./qualified-profiles.js";
import type { AcpxRuntimePortOpenOptions } from "./runtime-host.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function createProjectionPipeline() {
  const projectTool = createAntigravityToolEventProjection();
  const normalize = createAcpxToolEventNormalizer<AcpRuntimeEventShape>({ now: () => 0 });
  const track = createAntigravitySubagentLineageTracker<AcpRuntimeEventShape>();
  const map = (raw: AcpRuntimeEvent | null) => {
    if (!raw) return [];
    const projected = projectTool(raw);
    if (!projected) return [];
    return canonicalProviderEventsFromAcpxRuntimeEvent(
      track(normalize(projected as AcpRuntimeEventShape)),
      "fallback",
      "turn-1",
    );
  };
  map.settle = () =>
    track.settle().flatMap((event) =>
      canonicalProviderEventsFromAcpxRuntimeEvent(event, "fallback", "turn-1"),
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
    emittedAt: "2026-12-22T21:30:00.000Z",
    payload: event.payload,
  });
}

describe("Antigravity subagent and swarm tailing", () => {
  it("suppresses unlinked <childUUID>:<callId> tool projections and groups linked ones into delegation cards", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "paperclip-ag-tail-")));
    roots.push(root);
    const workspace = join(root, "ws");
    const stateDir = join(root, "gemini-dir");
    const sessionId = "coord-sess-1";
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
      initialPollMs: 50,
      maxPollMs: 100,
      enableWatch: false,
    });

    const map = createProjectionPipeline();
    expect(tail.activeCount()).toBe(0);

    const unlinkedChildUpdate = {
      sessionUpdate: "tool_call",
      toolCallId: `${childUuid}:call_early`,
      name: "read_file",
      title: `File ${workspace}/alpha.txt`,
      kind: "read",
      status: "in_progress",
    };
    const unlinkedEvent = antigravitySwarmEvent(unlinkedChildUpdate, workspace);
    expect(tail.handleSessionUpdate(unlinkedChildUpdate, unlinkedEvent)).toBe(true);
    expect(emitted).toHaveLength(0);

    const directProjection = createAntigravityToolEventProjection();
    expect(
      directProjection({
        type: "tool_call",
        tag: "tool_call",
        toolCallId: `${childUuid}:call_orphan`,
        title: "Read alpha.txt",
        status: "running",
      }),
    ).toBeNull();

    const addUpdate = {
      sessionUpdate: "tool_call",
      toolCallId: "call_swarm_add_1",
      name: "swarm",
      args: { action: "add", name: "logic-writer", brief: "Implement convert.js in workspace." },
      rawInput: { action: "add", name: "logic-writer", brief: "Implement convert.js in workspace." },
      status: "in_progress",
      kind: "other",
      title: "Run swarm",
    };
    const addEvent = antigravitySwarmEvent(addUpdate, workspace)!;
    expect(tail.handleSessionUpdate(addUpdate, addEvent)).toBe(false);
    expect(tail.activeCount()).toBe(1);

    const canonicalEvents = [...map(addEvent)];

    await writeFile(
      join(swarmDir, "members.json"),
      JSON.stringify({
        title: "Unit converter",
        members: {
          "logic-writer": {
            conversation_id: childUuid,
            applied_model: "gemini-4-neon-high",
            role: "worker",
            wake_mode: "working",
            killed: false,
          },
        },
      }),
    );
    await writeFile(
      join(swarmDir, "plan.json"),
      JSON.stringify({
        goal: { title: "Unit converter", line: "Build files" },
        tasks: { "logic-writer": "Write convert.js and tests" },
      }),
    );
    await writeFile(
      join(childLogs, "transcript.jsonl"),
      `${JSON.stringify({
        PLANNER_RESPONSE: {
          model: "gemini-4-neon-high",
          tool_calls: [
            {
              id: "step_1",
              name: "write_file",
              args: { Path: `${workspace}/convert.js`, toolSummary: "Write convert.js" },
            },
          ],
        },
      })}\n`,
    );

    await tail.refreshNow();

    const linkedChildUpdate = {
      sessionUpdate: "tool_call",
      toolCallId: `${childUuid}:call_live_2`,
      name: "run_command",
      title: "node --check convert.js",
      kind: "execute",
      status: "completed",
      rawInput: { CommandLine: "node --check convert.js" },
    };
    const linkedEvent = antigravitySwarmEvent(linkedChildUpdate, workspace);
    expect(tail.handleSessionUpdate(linkedChildUpdate, linkedEvent)).toBe(true);

    await writeFile(
      join(swarmDir, "members.json"),
      JSON.stringify({
        title: "Unit converter",
        members: {
          "logic-writer": {
            conversation_id: childUuid,
            applied_model: "gemini-4-neon-high",
            role: "worker",
            wake_mode: "mentions",
            killed: false,
          },
        },
      }),
    );
    await writeFile(
      join(swarmDir, "board.jsonl"),
      `${JSON.stringify({
        seq: 1,
        agent: "logic-writer",
        text: "@verifier [done] convert.js verified cleanly",
        time: "2026-12-22T21:31:00Z",
      })}\n`,
    );

    await tail.drain();
    expect(tail.activeCount()).toBe(1);

    for (const evt of emitted) {
      canonicalEvents.push(...map(evt));
    }
    canonicalEvents.push(...map.settle());

    for (const evt of canonicalEvents) {
      expect(validateCanonical(evt).ok).toBe(true);
    }

    const delegations = canonicalEvents.filter((evt) => evt.payload.schema === "paperclip.delegation.v1");
    expect(delegations.some((evt) => {
      const child = (evt.payload.children as Array<Record<string, unknown>>)[0];
      return child?.model === "gemini-4-neon-high" && child?.summary === "Write convert.js and tests";
    })).toBe(true);
    expect(delegations.some((evt) => {
      const child = (evt.payload.children as Array<Record<string, unknown>>)[0];
      return child?.status === "waiting";
    })).toBe(true);
    expect(delegations.at(-1)).toMatchObject({
      eventType: "delegation.completed",
      payload: {
        delegationId: "call_swarm_add_1",
        status: "completed",
        children: [
          {
            childId: "call_swarm_add_1",
            role: "logic-writer",
            model: "gemini-4-neon-high",
            status: "completed",
            result: "convert.js verified cleanly",
          },
        ],
      },
    });

    const childTools = canonicalEvents.filter(
      (evt) => evt.payload.schema === "paperclip.tool.execution.v1",
    );
    expect(childTools.length).toBeGreaterThanOrEqual(2);
    for (const tool of childTools) {
      expect(tool.payload.parentItemId).toBe("call_swarm_add_1");
    }
  });

  it("suppresses <childUUID>:<callId> on session/update while forwarding child session/request_permission intact in openAntigravityAcpRuntime", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "paperclip-ag-acp-subagent-")));
    roots.push(root);
    const cwd = join(root, "workspace");
    const stateDirectory = join(root, "state");
    const antigravityStateDirectory = join(root, "gemini-dir");
    const sessionId = "sess-ordinary-subagent-1";
    const childUuid = "33333333-4444-4555-8666-777777777777";
    const childLogs = join(antigravityStateDirectory, "antigravity-cli", "brain", childUuid, ".system_generated", "logs");
    const subagentsDir = join(antigravityStateDirectory, "antigravity-cli", "brain", sessionId, ".system_generated", "subagents");
    await mkdir(cwd, { recursive: true });
    await mkdir(stateDirectory, { recursive: true });
    await mkdir(childLogs, { recursive: true });
    await mkdir(subagentsDir, { recursive: true });

    await writeFile(
      join(subagentsDir, `${childUuid}.json`),
      JSON.stringify({
        conversation_id: childUuid,
        tool_call_id: "call_inv_sub_1",
        role: "Alpha Reader",
        type_name: "research",
        applied_model: "gemini-3.8-flash-high",
      }),
    );
    await writeFile(
      join(childLogs, "transcript.jsonl"),
      `${JSON.stringify({
        PLANNER_RESPONSE: {
          model: "gemini-3.8-flash-high",
          tool_calls: [
            { id: "child_read_1", name: "read_file", args: { Path: `${cwd}/alpha.txt`, toolSummary: "Read alpha.txt" } },
          ],
          response: "Alpha code is ORBIT.",
        },
        type: "turn_complete",
        status: "completed",
      })}\n`,
    );

    const peer = join(root, "fake-agy-subagent.cjs");
    await writeFile(
      peer,
      `
const readline = require("node:readline");
const write = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
let pendingPerm = null;
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === undefined) {
    if (pendingPerm && msg.id === pendingPerm.id) {
      pendingPerm.resolve(msg.result);
      pendingPerm = null;
    }
    return;
  }
  const { id, method } = msg;
  if (method === "initialize") {
    write({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "Antigravity ACP Server", version: ${JSON.stringify(ANTIGRAVITY_RUNTIME_VERSION)} },
        agentCapabilities: { loadSession: true, _meta: { antigravity: { systemPrompt: { append: true } } } },
      },
    });
    return;
  }
  if (method === "session/new") {
    write({
      jsonrpc: "2.0",
      id,
      result: {
        sessionId: ${JSON.stringify(sessionId)},
        models: { currentModelId: "gemini-4-argon-medium", availableModels: [{ modelId: "gemini-4-argon-medium" }] },
        configOptions: [
          { id: "model", category: "model", currentValue: "gemini-4-argon" },
          { id: "thought_level", category: "thought_level", currentValue: "medium" },
          { id: "mode", category: "mode", currentValue: "default" },
        ],
      },
    });
    return;
  }
  if (method === "session/prompt") {
    write({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: ${JSON.stringify(sessionId)},
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "99999999-aaaa-4bbb-8ccc-dddddddddddd:call_unlinked_noise",
          name: "read_file",
          kind: "read",
          title: "File alpha.txt",
          status: "in_progress",
        },
      },
    });
    write({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: ${JSON.stringify(sessionId)},
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call_inv_sub_1",
          name: "invoke_subagent",
          kind: "other",
          title: "Run invoke_subagent",
          status: "in_progress",
          rawInput: { Prompt: "Read alpha.txt", Role: "Alpha Reader", TypeName: "research" },
        },
      },
    });
    write({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: ${JSON.stringify(sessionId)},
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "call_inv_sub_1",
          name: "invoke_subagent",
          kind: "other",
          title: "Run invoke_subagent",
          status: "completed",
        },
      },
    });
    const permPromise = new Promise((resolve) => { pendingPerm = { id: "perm-child-1", resolve }; });
    write({
      jsonrpc: "2.0",
      id: "perm-child-1",
      method: "session/request_permission",
      params: {
        sessionId: ${JSON.stringify(sessionId)},
        toolCall: {
          toolCallId: ${JSON.stringify(`${childUuid}:call_child_perm`)},
          title: "Run git status",
          kind: "execute",
          rawInput: { CommandLine: "git status" },
        },
        options: [
          { optionId: "allow", name: "Allow once", kind: "allow_once" },
          { optionId: "deny", name: "Reject once", kind: "reject_once" },
        ],
      },
    });
    permPromise.then(() => {
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: ${JSON.stringify(sessionId)},
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Subagent finished." } },
        },
      });
      write({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    });
  }
});
`,
    );

    const openOptions: AcpxRuntimePortOpenOptions = {
      profile: { ...QUALIFIED_ACPX_PROFILES.antigravity, reportedModelId: "gemini-4-argon-medium" },
      providerSessionKey: "test-subagent-session",
      cwd,
      stateDirectory,
      antigravityStateDirectory,
      launchEnvironment: { PATH: process.env.PATH ?? "" },
      command: {
        command: process.execPath,
        baseArguments: [peer],
        spawn: (args, opts) =>
          spawn(process.execPath, [peer, ...args], {
            cwd: opts.cwd,
            env: opts.env,
            stdio: ["pipe", "pipe", "pipe"],
          }),
      },
      mcpServers: [],
      permissionMode: "ask",
      retainFailedAdmissionCleanup: () => {},
    };

    const runtime = await openAntigravityAcpRuntime(openOptions, {
      awaitProviderOwnership: async () => undefined,
    });

    const permissionToolCallIds: string[] = [];
    const seenEvents: AcpRuntimeEvent[] = [];
    try {
      const turn = runtime.startTurn({
        requestId: "req-1",
        text: "Delegate reading alpha.txt",
        onPermissionRequest: async (request) => {
          const tc = (request.raw as { toolCall?: { toolCallId?: string } }).toolCall;
          if (tc?.toolCallId) permissionToolCallIds.push(tc.toolCallId);
          return { outcome: "allow_once" };
        },
      });
      for await (const event of turn.events) {
        seenEvents.push(event);
      }
      const result = await turn.result;
      expect(result.status).toBe("completed");
    } finally {
      await runtime.close();
    }

    expect(permissionToolCallIds).toEqual([`${childUuid}:call_child_perm`]);

    const map = createProjectionPipeline();
    const canonical = seenEvents.flatMap((event) => map(event));
    canonical.push(...map.settle());

    const leakedUnlinked = canonical.filter(
      (evt) =>
        evt.payload.schema === "paperclip.tool.execution.v1" &&
        !evt.payload.parentItemId &&
        String(evt.payload.executionId).includes("call_unlinked_noise"),
    );
    expect(leakedUnlinked).toHaveLength(0);

    const nestedChildTools = canonical.filter(
      (evt) =>
        evt.payload.schema === "paperclip.tool.execution.v1" &&
        evt.payload.parentItemId === "call_inv_sub_1",
    );
    expect(nestedChildTools).toHaveLength(1);
    expect(nestedChildTools[0]!.payload).toMatchObject({
      name: "read_file",
      target: "alpha.txt",
      parentItemId: "call_inv_sub_1",
    });

    const completedDelegation = canonical
      .filter((evt) => evt.payload.schema === "paperclip.delegation.v1")
      .at(-1);
    expect(completedDelegation).toMatchObject({
      eventType: "delegation.completed",
      payload: {
        delegationId: "call_inv_sub_1",
        status: "completed",
        children: [
          {
            childId: "call_inv_sub_1",
            role: "research",
            model: "gemini-3.8-flash-high",
            status: "completed",
            result: "Alpha code is ORBIT.",
          },
        ],
      },
    });
  });

  it("stops cleanly on abort without lingering timers even when 1.5.19 omits transcript cancel entries", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "paperclip-ag-abort-")));
    roots.push(root);
    const workspace = join(root, "ws");
    const stateDir = join(root, "gemini-dir");
    await mkdir(workspace, { recursive: true });
    await mkdir(join(stateDir, "antigravity-cli"), { recursive: true });

    const controller = new AbortController();
    const emitted: AcpRuntimeEvent[] = [];
    const tail = createAntigravitySubagentTail({
      sessionId: "sess-abort-1",
      stateDirectory: stateDir,
      workspace,
      pushEvent: (event) => emitted.push(event),
      initialPollMs: 25,
      maxPollMs: 50,
      enableWatch: false,
      signal: controller.signal,
    });

    tail.handleSessionUpdate(
      {
        sessionUpdate: "tool_call",
        toolCallId: "call_inv_abort",
        name: "invoke_subagent",
        status: "in_progress",
        rawInput: { Prompt: "Long job", Role: "Worker", TypeName: "self" },
      },
      null,
    );
    expect(tail.activeCount()).toBe(1);

    controller.abort();
    const countAtAbort = emitted.length;
    await tail.refreshNow();
    expect(emitted.length).toBe(countAtAbort);
  });
});
