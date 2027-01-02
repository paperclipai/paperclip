import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
} from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { connect, type Socket } from "node:net";
import nodeFs from "node:fs";
import fsPromises from "node:fs/promises";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { configuredEnvironmentProjection } from "../configured-environment.js";
import { NativeSessionProtocolIntegrityError } from "../contracts/native-session-backend.js";
import { canonicalNativeRuntimeContextDigest, type NativeRuntimeContextSnapshot } from "../contracts/runtime-context.js";
import { authorizedToolSetForProvider, createCapabilityRunnerdCodexTransport, createCapabilityRunnerdProviderEnvironment, runnerCodexDynamicToolsFit, waitForRunnerCommand } from "../live/runnerd-codex-transport.js";
import { providerTurnStartBefore } from "../live/provider-turn-tool-order.js";
import { ACPX_CREDENTIAL_BINDING_ENV, createAcpxSidecarHostEnvironment } from "../drivers/acpx/environment.js";
import { validatePrpEvent } from "../protocol/replay-contract.js";
import { digestPaperclipSemanticContent } from "../semantic-tools/receipts.js";
import {
  DurablePrpControlPlane,
  decodeDurablePrpCheckpoint,
  captureLegacyDurablePrpCheckpoint,
  inspectDurablePrpCheckpointHeader,
  inspectUnauthenticatedBootstrapCheckpoint,
  inspectUnauthenticatedContinuationCheckpoint,
  inspectUnclaimedBootstrapCheckpoint,
  inspectUnclaimedBootstrapState,
  inspectStagedRunAttachment,
  inspectRetainedRunInstructions,
  inspectStagedRunAttachmentHeader,
  type DurablePrpCheckpoint,
  type DurablePrpControlPlaneStore,
  type RunnerProcessHandle,
  durableRecoveryInternals,
  runAttachToolCatalogFits,
  SemanticToolNotDispatchedError,
  inspectWarmRunTransition,
  spawnRunner,
  waitForProcess,
  type RunnerProcessLaunchSpec,
} from "./durable-prp-control-plane.js";
import {
  dispatchToolCallback,
  recoverToolCallback,
  TOOL_CALLBACK_INTERRUPTED_CODE,
  toolCallbackOwnedByThisProcess,
  toolCallbackRunningInThisProcess,
} from "./orphaned-tool-callback.js";
import type { DurableRecoveryIdentity } from "./prp-transport-types.js";

type WritableCoreStore = DurablePrpControlPlaneStore & {
  save(): void;
  commit(candidate: DurablePrpControlPlaneStore["state"]): void;
};

function restartRunner(handle: RunnerProcessHandle, ticket: string): void {
  if (!handle.restart) throw new Error("Runner handle does not support restart");
  handle.restart(ticket);
}

const identity: DurableRecoveryIdentity = {
  runnerInstanceId: "runner-test-1",
  environmentLeaseId: "environment-test-1",
  runId: "00000000-0000-4000-8000-000000000001",
  normalizedSessionId: "session-test-1",
  turnId: "turn-test-1",
  itemId: "item-test-1",
};
const expectedRunnerVersion = "0.3.0";
const expectedRunnerDigest = `sha256:${"a".repeat(64)}`;

it("admits only source maintenance while the authenticated owner differs", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-authority-admission-"));
  let owner = identity.runId;
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest,
    get authorityRunId() { return owner; } });
  try {
    const prior = core.queueCommand("turn.start", { text: "Owned same-run work" }, "same-run-command");
    expect(prior.type).toBe("turn.start");
    owner = "new-owner";
    const count = core.store.state.commands.length;
    for (const type of ["turn.start", "session.goal.set", "semantic_tool.result", "session.open"]) {
      expect(() => core.queueCommand(type, {})).toThrow("source_attachment_pending");
    }
    expect(core.store.state.commands).toHaveLength(count);
    expect(core.queueCommand("session.snapshot").type).toBe("session.snapshot");
    expect(core.queueCommand("turn.stop").type).toBe("turn.stop");
    expect(() => core.enableSemanticInputDispatch(identity)).toThrow("source_attachment_pending");
  } finally { await core.stop(); rmSync(root, { recursive: true, force: true }); }
});

function fillAndRetireCommandJournal(core: DurablePrpControlPlane): void {
  for (let index = 0; index < 500; index += 1) {
    core.queueCommand("semantic_tool.result", { callId: `call-${index}`, result: { ok: true }, isError: false },
      `command_tool_full_${index}`);
  }
  expect(() => core.queueCommand("turn.start", { text: "more work" })).toThrow("command_journal_full");
  expect(() => core.queueCommand("session.snapshot")).toThrow("command_journal_full");
  for (const type of ["turn.stop", "runner.drain", "runner.suspend", "session.close"]) {
    expect(core.queueCommand(type, {}, `command_retire_${type.replace(".", "_")}`).type).toBe(type);
  }
}

it("keeps room to retire a session whose work filled the command journal", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-full-journal-retirement-"));
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest });
  let reopened: DurablePrpControlPlane | undefined;
  try {
    fillAndRetireCommandJournal(core);
    expect(core.store.state.commands).toHaveLength(504);
    await core.stop();
    reopened = new DurablePrpControlPlane({ stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest });
    expect(reopened.store.state.commands).toHaveLength(504);
    expect(reopened.queueCommand("runner.suspend", {}, "command_retire_again").type).toBe("runner.suspend");
  } finally {
    await reopened?.stop();
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it("bounds the retirement reserve and leaves the journal unchanged when it is full", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-full-journal-reserve-bound-"));
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest });
  try {
    fillAndRetireCommandJournal(core);
    for (let index = 504; index < 563; index += 1) {
      core.queueCommand("runner.suspend", {}, `command_retire_suspend_${index}`);
    }
    expect(core.store.state.commands).toHaveLength(563);
    expect(core.queueCommand("session.close", {}, "command_retire_last").controllerSeq).toBe(564);
    expect(core.store.state.commands).toHaveLength(564);
    const before = JSON.stringify(core.store.state.commands);
    expect(() => core.queueCommand("runner.suspend", {}, "command_retire_overflow")).toThrow("command_journal_full");
    expect(() => core.queueCommand("session.snapshot")).toThrow("command_journal_full");
    expect(JSON.stringify(core.store.state.commands)).toBe(before);
  } finally {
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it("allows terminal completion semantic_tool.result commands in a bounded slice of the retirement reserve", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-full-journal-terminal-tool-"));
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest });
  try {
    for (let index = 0; index < 500; index += 1) {
      core.queueCommand("semantic_tool.result", { callId: `call-${index}`, operationId: "call_api", result: { ok: true }, isError: false },
        `command_tool_full_${index}`);
    }
    expect(() => core.queueCommand("semantic_tool.result", {
      callId: "call-overflow", operationId: "call_api", result: { ok: true }, isError: false,
    }, "command_tool_overflow")).toThrow("command_journal_full");
    // Queue retirement commands first (500..516) to verify terminal completion
    // tool results still receive their 16-slot allowance regardless of ordering.
    for (let index = 0; index < 16; index += 1) {
      core.queueCommand("turn.stop", {}, `command_retire_first_${index}`);
    }
    expect(core.queueCommand("semantic_tool.result", {
      callId: "call-finish-1", operationId: "paperclip_finish", result: { accepted: true }, isError: false,
    }, "command_finish_1").controllerSeq).toBe(517);
    expect(core.queueCommand("semantic_tool.result", {
      callId: "call-block-1", operationId: "paperclip_block", result: { accepted: true }, isError: false,
    }, "command_block_1").controllerSeq).toBe(518);
    for (let index = 2; index < 16; index += 1) {
      core.queueCommand("semantic_tool.result", {
        callId: `call-finish-${index}`, operationId: "paperclip_finish", result: { accepted: true }, isError: false,
      }, `command_finish_${index}`);
    }
    expect(() => core.queueCommand("semantic_tool.result", {
      callId: "call-finish-overflow", operationId: "paperclip_finish", result: { accepted: true }, isError: false,
    }, "command_finish_overflow")).toThrow("command_journal_full");
    // Retirement commands still have room after the terminal tool reserve is exhausted.
    expect(core.queueCommand("runner.suspend", {}, "command_retire_suspend").type).toBe("runner.suspend");
    expect(core.queueCommand("session.close", {}, "command_retire_close").type).toBe("session.close");
  } finally {
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
}, 15_000);

it("checkpoints a retired session whose work filled the command journal", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-full-journal-checkpoint-"));
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest });
  let checkpoint!: DurablePrpCheckpoint;
  core.setCheckpointPersistence(async value => { checkpoint = value; });
  try {
    fillAndRetireCommandJournal(core);
    await core.flushCheckpoint();
    expect(core.store.state.commands).toHaveLength(504);
    const restored = decodeDurablePrpCheckpoint(checkpoint.records);
    expect([...restored.records.keys()].filter(key => key.startsWith("command:"))).toHaveLength(504);
  } finally {
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

function writePreviousReleaseUncompactedState(
  stateDirectory: string,
  commands: Array<{ type: string; commandId: string; payload?: Record<string, unknown>; status?: "completed" | "failed" | "indeterminate" }>,
  options?: { committedEvents?: Array<Record<string, unknown>>; ackedSourceSeq?: number },
): void {
  const now = new Date().toISOString();
  const builtCommands = commands.map((entry, index) => {
    const controllerSeq = index + 1;
    const status = entry.status ?? "completed";
    return {
      schema: "paperclip.prp.command.v1",
      commandId: entry.commandId,
      controllerSeq,
      type: entry.type,
      issuedAt: now,
      payload: entry.payload ?? {},
      status,
      result: {
        commandId: entry.commandId,
        commandType: entry.type,
        controllerSeq,
        status,
        result: { ok: status === "completed" },
      },
    };
  });
  const commandDeliveryCounts = Object.fromEntries(
    builtCommands.map(command => [command.commandId, 1]),
  );
  // Previous-release v2 control-plane-state.json shape (no compactedThroughControllerSeq field).
  const state = {
    schema: "paperclip.runner.durable.control-plane-state.v2",
    identity,
    tickets: {},
    leases: {},
    commands: builtCommands,
    committedEvents: options?.committedEvents ?? [],
    ackedSourceSeq: options?.ackedSourceSeq ?? 0,
    connectionCount: 1,
    commandDeliveryCounts,
    replayDeliveries: 0,
    duplicateCommandResults: 0,
    freshBootstraps: 1,
    malformedFrames: 0,
    lastLeaseId: null,
    lastLeaseExpiresAt: null,
  };
  const filePath = resolve(stateDirectory, "control-plane-state.json");
  chmodSync(stateDirectory, 0o700);
  writeFileSync(filePath, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  chmodSync(filePath, 0o600);
}

it("upgrades previous-release uncompacted state past 500 commands, preserves cleanup anchors, and reconnects an active Runner across mid-run restart", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-compact-command-journal-"));
  const checkpointRoot = mkdtempSync(resolve(tmpdir(), "runner-compact-command-journal-ckpt-"));
  const restoredRoot = mkdtempSync(resolve(tmpdir(), "runner-compact-command-journal-restored-"));
  const initialCommands = [
    { type: "run.prepare", commandId: "cmd_prepare", payload: { completionContractId: "contract-1" } },
    { type: "session.open", commandId: "cmd_open" },
    { type: "turn.start", commandId: "cmd_turn_1", payload: { text: "initial turn" } },
    ...Array.from({ length: 497 }, (_, index) => ({
      type: "semantic_tool.result",
      commandId: `cmd_tool_${index + 1}`,
      payload: { callId: `call-${index + 1}`, result: { ok: true }, isError: false },
    })),
  ];
  writePreviousReleaseUncompactedState(root, initialCommands);
  writePreviousReleaseUncompactedState(checkpointRoot, initialCommands);
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest });
  const ckptCore = new DurablePrpControlPlane({ stateDirectory: checkpointRoot, identity, expectedRunnerVersion, expectedRunnerDigest });
  let reopened: DurablePrpControlPlane | undefined;
  let fromCheckpoint: DurablePrpControlPlane | undefined;
  let client: AuthenticatedClient | null = null;
  let reconnected: AuthenticatedClient | null = null;
  const checkpoints: DurablePrpCheckpoint[] = [];
  try {
    ckptCore.setCheckpointPersistence(async value => { checkpoints.push(value); });
    await ckptCore.flushCheckpoint();
    expect(core.store.state.commands).toHaveLength(500);

    // Connect an active Runner on the upgraded controller before crossing the 500-command boundary.
    await core.start();
    client = (await authenticate(core, core.issueBootstrapTicket()))!;
    const leaseToken = client.leaseToken!;
    expect(leaseToken).toBeTruthy();

    // Queuing more work must compact the oldest evictable settled commands instead of throwing command_journal_full.
    const next1 = core.queueCommand("semantic_tool.result", { callId: "call-498", result: { ok: true }, isError: false }, "cmd_tool_498");
    const next2 = core.queueCommand("session.snapshot", {}, "cmd_snapshot_502");
    expect(next1.controllerSeq).toBe(501);
    expect(next2.controllerSeq).toBe(502);
    expect(core.store.state.commands).toHaveLength(500);
    // Both run.prepare (retained cleanup evidence) and latest completed turn.start anchors must stay in the journal.
    expect(core.store.state.commands.some(command => command.commandId === "cmd_prepare")).toBe(true);
    expect(core.store.state.commands.some(command => command.commandId === "cmd_turn_1")).toBe(true);
    // Oldest non-anchor settled commands (session.open at seq 2 and cmd_tool_1 at seq 4) were compacted.
    expect(core.store.state.commands.some(command => command.commandId === "cmd_open")).toBe(false);
    expect(core.store.state.commands.some(command => command.commandId === "cmd_tool_1")).toBe(false);
    expect(core.store.state.commandDeliveryCounts["cmd_open"]).toBeUndefined();
    expect(core.store.state.commandDeliveryCounts["cmd_tool_1"]).toBeUndefined();

    // Mid-run restart while compacted-journal commands 501 and 502 are pending: reconnect the active Runner using its lease.
    client.socket.destroy();
    client = null;
    await core.stop();
    reopened = new DurablePrpControlPlane({ stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest });
    expect(reopened.store.state.commands).toHaveLength(500);
    await reopened.start();
    reconnected = (await authenticate(reopened, leaseToken))!;
    expect(reconnected.welcome.payload).toMatchObject({
      pendingCommands: [
        expect.objectContaining({ commandId: "cmd_tool_498", controllerSeq: 501 }),
        expect.objectContaining({ commandId: "cmd_snapshot_502", controllerSeq: 502 }),
      ],
    });
    const next3 = reopened.queueCommand("session.snapshot", {}, "cmd_snapshot_503");
    expect(next3.controllerSeq).toBe(503);
    expect(reopened.store.state.commands).toHaveLength(500);

    // Checkpoint round-trip: evicted commands appear in removedRecords and restored checkpoint opens cleanly.
    ckptCore.queueCommand("semantic_tool.result", { callId: "call-498", result: { ok: true }, isError: false }, "cmd_tool_498");
    ckptCore.queueCommand("session.snapshot", {}, "cmd_snapshot_502");
    await ckptCore.flushCheckpoint();
    const latest = checkpoints.at(-1)!;
    expect(latest.removedRecords).toEqual(expect.arrayContaining(["command:2", "command:4"]));
    const decoded = decodeDurablePrpCheckpoint(latest.records);
    expect([...decoded.records.keys()].filter(key => key.startsWith("command:"))).toHaveLength(500);

    decoded.restoreSessionDirectory(restoredRoot);
    fromCheckpoint = new DurablePrpControlPlane({
      stateDirectory: resolve(restoredRoot, "control-plane"),
      identity,
      expectedRunnerVersion,
      expectedRunnerDigest,
    });
    expect(fromCheckpoint.store.state.commands).toHaveLength(500);
    expect(fromCheckpoint.store.state.commands.at(-1)?.controllerSeq).toBe(502);
    expect(fromCheckpoint.store.state.commands.some(command => command.commandId === "cmd_prepare")).toBe(true);
  } finally {
    reconnected?.socket.destroy();
    client?.socket.destroy();
    await fromCheckpoint?.stop();
    await reopened?.stop();
    await ckptCore.stop();
    await core.stop();
    rmSync(root, { recursive: true, force: true });
    rmSync(checkpointRoot, { recursive: true, force: true });
    rmSync(restoredRoot, { recursive: true, force: true });
  }
});

it("evicts paired settled semantic_tool.input events, does not repeat compacted inputs during recovery, and keeps unsettled ones", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-compact-semantic-pair-"));
  const unsettledCallId = "call-unsettled-1";
  const settledCallId = "call-paired-1";
  const settledCommandId = `command_tool_${createHash("sha256").update(`${identity.runId}\0${settledCallId}`).digest("hex").slice(0, 32)}`;
  const correlation = {
    runId: identity.runId,
    normalizedSessionId: identity.normalizedSessionId,
    turnId: identity.turnId,
    itemId: identity.itemId,
  };
  const input = { query: "test" };
  const inputDigest = createHash("sha256").update(JSON.stringify(input)).digest("hex");
  const unsettledEventId = `${identity.runnerInstanceId}:${identity.runId}:1`;
  const settledEventId = `${identity.runnerInstanceId}:${identity.runId}:2`;
  const makeInputEvent = (sourceSeq: number, sourceEventId: string, callId: string) => ({
    sourceSeq,
    sourceEventId,
    eventType: "semantic_tool.input",
    priority: 0,
    envelope: {
      payload: {
        runId: identity.runId,
        normalizedSessionId: identity.normalizedSessionId,
        sourceEventId,
        eventType: "semantic_tool.input",
        itemId: identity.itemId,
        payload: {
          semantic_tool: {
            callId,
            operationId: "search_api",
            input,
            correlation,
          },
        },
      },
    },
    deliveryCount: 1,
    logicalEffectCount: 1,
  });
  writePreviousReleaseUncompactedState(
    root,
    [
      {
        type: "semantic_tool.result",
        commandId: settledCommandId,
        payload: {
          callId: settledCallId,
          operationId: "search_api",
          sourceEventId: settledEventId,
          sourceEventType: "semantic_tool.input",
          correlation,
          inputDigest,
          result: { ok: true },
          isError: false,
        },
      },
      {
        type: "semantic_tool.result",
        commandId: "cmd_failed_tool",
        status: "failed",
        payload: { callId: "call-failed", result: { ok: false }, isError: true },
      },
      ...Array.from({ length: 498 }, (_, index) => ({
        type: "semantic_tool.result",
        commandId: `cmd_fill_${index + 1}`,
        payload: { callId: `call-fill-${index + 1}`, result: { ok: true }, isError: false },
      })),
    ],
    {
      // Place the unsettled input BEFORE the settled input so recovering the unsettled input
      // queues seq 501 and compacts the later settled input during the same recovery pass.
      committedEvents: [
        makeInputEvent(1, unsettledEventId, unsettledCallId),
        makeInputEvent(2, settledEventId, settledCallId),
      ],
      ackedSourceSeq: 2,
    },
  );
  const recoveredCallIds: string[] = [];
  const core = new DurablePrpControlPlane({
    stateDirectory: root,
    identity,
    expectedRunnerVersion,
    expectedRunnerDigest,
    recoverSemanticToolInput: async (call) => {
      recoveredCallIds.push(call.callId);
      return { result: { ok: true }, isError: false };
    },
  });
  try {
    await core.recoverPendingSemanticInputs();
    expect(recoveredCallIds).toEqual([unsettledCallId]);
    // Compacting seq 1 evicted both settledCommandId and its paired settledEventId.
    expect(core.store.state.commands.some(command => command.commandId === settledCommandId)).toBe(false);
    expect(core.store.state.committedEvents.some(event => event.sourceEventId === settledEventId)).toBe(false);
    // The failed semantic_tool.result must NOT be evicted even when another command is queued.
    const next2 = core.queueCommand("session.snapshot", {}, "cmd_after_failed");
    expect(next2.controllerSeq).toBe(502);
    expect(core.store.state.commands.some(command => command.commandId === "cmd_failed_tool")).toBe(true);
    expect(core.semanticToolResultsSettled()).toBe(false);
  } finally {
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it("settles every orphaned source tool input even when settling compacts a full command journal", async () => {
  // Queuing the first interrupted result compacts the oldest settled command and
  // its paired input event. That splice must not make the next orphan skip.
  const root = mkdtempSync(resolve(tmpdir(), "runner-orphan-source-full-journal-"));
  const correlation = { runId: identity.runId, normalizedSessionId: identity.normalizedSessionId, turnId: identity.turnId, itemId: identity.itemId };
  const toolCommandId = (callId: string) => `command_tool_${createHash("sha256").update(`${identity.runId}\0${callId}`).digest("hex").slice(0, 32)}`;
  const eventId = (sourceSeq: number) => `${identity.runnerInstanceId}:${identity.runId}:${sourceSeq}`;
  const event = (sourceSeq: number, eventType: string, payload: Record<string, unknown>) => ({
    sourceSeq, sourceEventId: eventId(sourceSeq), eventType, priority: 0, deliveryCount: 1, logicalEffectCount: 1,
    envelope: { payload: { runId: identity.runId, normalizedSessionId: identity.normalizedSessionId,
      sourceEventId: eventId(sourceSeq), eventType, itemId: identity.itemId, payload } },
  });
  const input = (sourceSeq: number, callId: string) =>
    event(sourceSeq, "semantic_tool.input", { semantic_tool: { callId, operationId: "search_api", input: { query: callId }, correlation } });
  writePreviousReleaseUncompactedState(
    root,
    [
      { type: "semantic_tool.result", commandId: toolCommandId("call-answered"), payload: { callId: "call-answered", operationId: "search_api",
        sourceEventId: eventId(1), sourceEventType: "semantic_tool.input", correlation, input: { query: "call-answered" }, result: { ok: true }, isError: false } },
      ...Array.from({ length: 499 }, (_, index) => ({ type: "session.snapshot", commandId: `cmd_fill_${index + 1}` })),
    ],
    {
      committedEvents: [input(1, "call-answered"), input(2, "call-orphan-1"), input(3, "call-orphan-2"),
        event(4, "turn.completed", {})],
      ackedSourceSeq: 4,
    },
  );
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest,
    authorityRunId: "00000000-0000-4000-8000-000000000002" });
  try {
    expect(core.semanticToolResultsSettled()).toBe(false);
    const queued = await core.settleOrphanedSourceToolInputs();
    expect(queued).toEqual([toolCommandId("call-orphan-1"), toolCommandId("call-orphan-2")]);
    // The first result compacted the answered call and its input.
    expect(core.store.state.committedEvents.some(saved => saved.sourceEventId === eventId(1))).toBe(false);
    expect(core.store.state.commands).toHaveLength(500);
    for (const commandId of queued) {
      expect(core.getCommand(commandId)).toMatchObject({ type: "semantic_tool.result", payload: { isError: true } });
      expect(JSON.stringify(core.getCommand(commandId)?.payload.result)).toContain(TOOL_CALLBACK_INTERRUPTED_CODE);
    }
  } finally { await core.stop(); rmSync(root, { recursive: true, force: true }); }
});

it("resets command compaction state when rotating run identity", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-compact-rotate-"));
  writePreviousReleaseUncompactedState(
    root,
    Array.from({ length: 500 }, (_, index) => ({
      type: "session.snapshot",
      commandId: `cmd_snap_${index + 1}`,
    })),
  );
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest });
  let client: AuthenticatedClient | null = null;
  try {
    await core.start();
    client = (await authenticate(core, core.issueBootstrapTicket()))!;
    const compacted = core.queueCommand("session.snapshot", {}, "cmd_snap_501", true);
    expect(compacted.controllerSeq).toBe(501);
    expect(await receiveSecure(client)).toMatchObject({ kind: "command", payload: { commandId: "cmd_snap_501", controllerSeq: 501 } });
    sendSecure(client, {
      protocol: "paperclip.runner",
      version: 1,
      kind: "command_result",
      payload: {
        commandId: "cmd_snap_501",
        commandType: "session.snapshot",
        controllerSeq: 501,
        status: "completed",
        result: { ok: true },
      },
    });
    await vi.waitFor(() => expect(core.commandOutcome("cmd_snap_501")?.status).toBe("completed"));

    core.rotateRunIdentity({ ...identity, runId: "run_rotated_after_compaction" });
    const fresh = core.queueCommand("session.snapshot", {}, "cmd_fresh_1");
    expect(fresh.controllerSeq).toBe(1);
    expect(core.store.state.commands).toHaveLength(1);
  } finally {
    client?.socket.destroy();
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it("renumbers remaining pending commands monotonically when withdrawing terminal commands after compaction", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-compact-withdraw-"));
  writePreviousReleaseUncompactedState(
    root,
    Array.from({ length: 500 }, (_, index) => ({
      type: "session.snapshot",
      commandId: `cmd_snap_${index + 1}`,
    })),
  );
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest });
  let reopened: DurablePrpControlPlane | undefined;
  try {
    // Queue a terminal command followed by a pending non-terminal command past the 500 limit.
    const suspend = core.queueCommand("runner.suspend", {}, "cmd_suspend_501");
    const followUp = core.queueCommand("session.snapshot", {}, "cmd_snap_502");
    expect(suspend.controllerSeq).toBe(501);
    expect(followUp.controllerSeq).toBe(502);
    expect(core.withdrawUndeliveredTerminalCommands()).toEqual(["runner.suspend"]);
    expect(core.getCommand("cmd_snap_502")?.controllerSeq).toBe(501);
    expect(core.store.state.commands.at(-1)?.controllerSeq).toBe(501);
    await core.stop();
    reopened = new DurablePrpControlPlane({ stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest });
    expect(reopened.getCommand("cmd_snap_502")?.controllerSeq).toBe(501);
  } finally {
    await reopened?.stop();
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it("keeps already-dispatching target work independent of predecessor completion", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-target-dispatch-"));
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest,
    authorityRunId: identity.runId });
  try {
    core.queueCommand("turn.start", { text: "Current target work" });
    const settled = vi.spyOn(core, "semanticToolResultsSettled").mockReturnValue(false);
    expect(() => core.enableSemanticInputDispatch(identity)).not.toThrow();
    expect(settled).not.toHaveBeenCalled();
    expect(core.queueCommand("session.goal.set", { status: "active" }).type).toBe("session.goal.set");
    expect(() => core.enableSemanticInputDispatch({ ...identity, runId: "foreign" })).toThrow("source_attachment_pending");
  } finally { await core.stop(); rmSync(root, { recursive: true, force: true }); }
});

it("recognizes a complete unclaimed bootstrap through cold checkpoint restoration", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-unclaimed-bootstrap-"));
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest });
  let checkpoint!: DurablePrpCheckpoint;
  core.setCheckpointPersistence(async value => { checkpoint = value; });
  try {
    const template = { provider: { provider: "codex", command: "fixture" }, authorizedTools: {} };
    core.persistRunAttachTemplate(template);
    core.queueCommand("run.prepare", template);
    core.queueCommand("session.open", { reuse: "same_session" });
    await core.flushCheckpoint();
    const proof = inspectUnclaimedBootstrapCheckpoint(checkpoint.records, identity);
    expect(proof).toEqual({ fingerprint: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
      runnerVersion: expectedRunnerVersion, runnerDigest: expectedRunnerDigest });
    expect(core.unclaimedBootstrapCheckpoint()).toEqual(proof);
    const projection = resolve(root, "projection");
    checkpoint.restoreSessionDirectory(projection);
    const local = JSON.parse(readFileSync(resolve(projection, "control-plane", "control-plane-state.json"), "utf8"));
    const artifact = { version: expectedRunnerVersion, digest: expectedRunnerDigest };
    expect(inspectUnclaimedBootstrapState(JSON.stringify(local), identity, artifact)).toEqual(proof);
    const event = { schema: "paperclip.prp.event.v1", schemaVersion: 1, sourceKind: "runner",
      sourceInstanceId: identity.runnerInstanceId, sourceEventId: "local-progress", sourceSeq: 1,
      runId: identity.runId, normalizedSessionId: identity.normalizedSessionId, turnId: identity.turnId,
      itemId: identity.itemId, eventType: "item.delta", priority: 2, emittedAt: "2026-01-01T00:00:00.000Z",
      payload: { delta: "Prior local progress" } };
    const progressed = { ...local, committedEvents: [{ sourceSeq: 1, sourceEventId: event.sourceEventId,
      eventType: event.eventType, priority: 2, envelope: { kind: "event", payload: event }, deliveryCount: 1, logicalEffectCount: 1 }] };
    expect(inspectUnclaimedBootstrapState(JSON.stringify(progressed), identity, artifact)).toBeNull();
    delete local.checkpointEventPolicy;
    expect(inspectUnclaimedBootstrapState(JSON.stringify(local), identity, artifact)).toBeNull();
    expect(inspectUnclaimedBootstrapCheckpoint(decodeDurablePrpCheckpoint(checkpoint.records).records, identity)).toEqual(proof);
    for (const field of Object.keys(identity) as Array<keyof DurableRecoveryIdentity>) {
      expect(inspectUnclaimedBootstrapCheckpoint(checkpoint.records, { ...identity, [field]: "foreign" })).toBeNull();
    }
    for (const omitted of ["header", "cursor", "command:1", "command:2"]) {
      const truncated = new Map(checkpoint.records); truncated.delete(omitted);
      expect(inspectUnclaimedBootstrapCheckpoint(truncated, identity)).toBeNull();
    }
    for (const mutate of [
      (header: { state: Record<string, unknown> }) => { delete header.state.freshBootstraps; },
      (header: { schema: string }) => { header.schema = "unsupported.checkpoint"; },
      (header: { state: Record<string, unknown> }) => { header.state.schema = "paperclip.runner.durable.control-plane-state.v1"; },
      (header: { state: Record<string, unknown> }) => { delete header.state.bootstrapHistory; },
      (header: { state: Record<string, unknown> }) => { delete header.state.checkpointEventPolicy; },
      (header: { state: Record<string, unknown> }) => { header.state.connectionCount = 1; },
      (header: { state: Record<string, unknown> }) => { header.state.commandDeliveryCounts = { previouslyDelivered: 1 }; },
      (header: { state: Record<string, unknown> }) => { header.state.warmTransition = {}; },
      (header: { state: Record<string, unknown> }) => { header.state.stagedRunAttachment = {}; },
    ]) {
      const changed = new Map(checkpoint.records), header = JSON.parse(changed.get("header")!);
      mutate(header); changed.set("header", JSON.stringify(header));
      expect(inspectUnclaimedBootstrapCheckpoint(changed, identity)).toBeNull();
    }
    core.queueCommand("turn.start", { prompt: "must not be treated as unused" });
    expect(core.unclaimedBootstrapCheckpoint()).toBeNull();
    await core.flushCheckpoint();
    expect(inspectUnclaimedBootstrapCheckpoint(checkpoint.records, identity)).toBeNull();
  } finally { await core.stop(); rmSync(root, { recursive: true, force: true }); }
});

it("proves a launched bootstrap never authenticated after its credentials were issued", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-unauthenticated-bootstrap-"));
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest });
  let checkpoint!: DurablePrpCheckpoint;
  core.setCheckpointPersistence(async value => { checkpoint = value; });
  try {
    const template = { provider: { provider: "codex", command: "fixture" }, authorizedTools: {} };
    core.persistRunAttachTemplate(template);
    core.queueCommand("run.prepare", template);
    core.queueCommand("session.open", { reuse: "same_session" });
    core.issueBootstrapTicket(60_000);
    core.issueBootstrapTicket(60_000);
    await core.flushCheckpoint();
    expect(inspectUnclaimedBootstrapCheckpoint(checkpoint.records, identity)).toBeNull();
    expect(inspectUnauthenticatedBootstrapCheckpoint(checkpoint.records, identity)).toBe(true);
    expect(inspectUnauthenticatedBootstrapCheckpoint(checkpoint.records, { ...identity, runId: "foreign" })).toBe(false);
    for (const mutate of [
      (header: { state: Record<string, unknown> }) => { header.state.connectionCount = 1; },
      (header: { state: Record<string, unknown> }) => { header.state.lastLeaseId = "lease"; },
      (header: { state: Record<string, unknown> }) => {
        const tickets = header.state.tickets as Record<string, Record<string, unknown>>;
        for (const ticket of Object.values(tickets)) ticket.usedAt = "2026-01-01T00:00:00.000Z";
      },
    ]) {
      const changed = new Map(checkpoint.records), header = JSON.parse(changed.get("header")!);
      mutate(header); changed.set("header", JSON.stringify(header));
      expect(inspectUnauthenticatedBootstrapCheckpoint(changed, identity)).toBe(false);
    }
    core.queueCommand("turn.start", { prompt: "queued but never delivered" });
    await core.flushCheckpoint();
    expect(inspectUnauthenticatedBootstrapCheckpoint(checkpoint.records, identity)).toBe(true);
  } finally { await core.stop(); rmSync(root, { recursive: true, force: true }); }
});

it("proves a rotated continuation checkpoint never authenticated before connection", async () => {
  for (const withAttachCommand of [false, true]) {
    const root = mkdtempSync(resolve(tmpdir(), "runner-unauthenticated-continuation-"));
    const core = new DurablePrpControlPlane({ stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest });
    let checkpoint!: DurablePrpCheckpoint;
    core.setCheckpointPersistence(async value => { checkpoint = value; });
    try {
      const template = { provider: { provider: "codex", command: "fixture" }, authorizedTools: {} };
      if (withAttachCommand) {
        core.persistRunAttachTemplate(template);
        core.queueCommand("run.attach", template);
      }
      core.issueBootstrapTicket(60_000);
      await core.flushCheckpoint();
      expect(inspectUnauthenticatedBootstrapCheckpoint(checkpoint.records, identity)).toBe(false);
      expect(inspectUnauthenticatedContinuationCheckpoint(checkpoint.records, identity)).toBe(true);
      expect(inspectUnauthenticatedContinuationCheckpoint(checkpoint.records, { ...identity, runId: "foreign" })).toBe(false);
      for (const mutate of [
        (header: { state: Record<string, unknown> }) => { header.state.connectionCount = 1; },
        (header: { state: Record<string, unknown> }) => { header.state.lastLeaseId = "lease"; },
        (header: { state: Record<string, unknown> }) => {
          const tickets = header.state.tickets as Record<string, Record<string, unknown>>;
          for (const ticket of Object.values(tickets)) ticket.usedAt = "2026-01-01T00:00:00.000Z";
        },
        (header: { state: Record<string, unknown> }) => {
          if (header.state.bootstrapHistory) (header.state.bootstrapHistory as Record<string, unknown>).adopted = true;
        },
      ]) {
        const changed = new Map(checkpoint.records), header = JSON.parse(changed.get("header")!);
        mutate(header); changed.set("header", JSON.stringify(header));
        expect(inspectUnauthenticatedContinuationCheckpoint(changed, identity)).toBe(false);
      }
      core.queueCommand("turn.start", { prompt: "disallowed in continuation pre-auth check" });
      await core.flushCheckpoint();
      expect(inspectUnauthenticatedContinuationCheckpoint(checkpoint.records, identity)).toBe(false);
    } finally { await core.stop(); rmSync(root, { recursive: true, force: true }); }
  }
});

it("admits replacement-bootstrap [run.prepare, session.open] continuation checkpoints only while unauthenticated", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-unauthenticated-replacement-cont-"));
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest });
  let checkpoint!: DurablePrpCheckpoint;
  core.setCheckpointPersistence(async value => { checkpoint = value; });
  try {
    const template = { provider: { provider: "codex", command: "fixture" }, authorizedTools: {} };
    core.persistRunAttachTemplate(template);
    core.queueCommand("run.prepare", template);
    core.queueCommand("session.open", { reuse: "same_session" });
    core.issueBootstrapTicket(60_000);
    await core.flushCheckpoint();
    expect(inspectUnauthenticatedContinuationCheckpoint(checkpoint.records, identity)).toBe(true);
    expect(inspectUnauthenticatedContinuationCheckpoint(checkpoint.records, { ...identity, runId: "foreign" })).toBe(false);
    for (const mutate of [
      (header: { state: Record<string, unknown> }, _changed: Map<string, string>) => { header.state.connectionCount = 1; },
      (header: { state: Record<string, unknown> }, _changed: Map<string, string>) => { header.state.lastLeaseId = "lease"; },
      (_header: { state: Record<string, unknown> }, changed: Map<string, string>) => {
        const raw = changed.get("command:1");
        if (raw) {
          const cmd = JSON.parse(raw) as Record<string, unknown>;
          cmd.status = "completed";
          changed.set("command:1", JSON.stringify(cmd));
        }
      },
      (header: { state: Record<string, unknown> }, _changed: Map<string, string>) => {
        header.state.commandDeliveryCounts = { cmd_1: 1 };
      },
      (header: { state: Record<string, unknown> }, _changed: Map<string, string>) => {
        const tickets = header.state.tickets as Record<string, Record<string, unknown>>;
        for (const ticket of Object.values(tickets)) ticket.usedAt = "2026-01-01T00:00:00.000Z";
      },
      (header: { state: Record<string, unknown> }, _changed: Map<string, string>) => {
        if (header.state.bootstrapHistory) (header.state.bootstrapHistory as Record<string, unknown>).adopted = true;
      },
    ]) {
      const changed = new Map(checkpoint.records);
      const header = JSON.parse(changed.get("header")!);
      mutate(header, changed);
      changed.set("header", JSON.stringify(header));
      expect(inspectUnauthenticatedContinuationCheckpoint(changed, identity)).toBe(false);
    }
    core.queueCommand("turn.start", { prompt: "disallowed in replacement continuation pre-auth check" });
    await core.flushCheckpoint();
    expect(inspectUnauthenticatedContinuationCheckpoint(checkpoint.records, identity)).toBe(false);
  } finally { await core.stop(); rmSync(root, { recursive: true, force: true }); }
});

it("resumes a checkpoint saved for the parked build on a relaunched newer build, across a restart before authentication", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-relaunched-build-cutover-"));
  const relaunched = { version: "0.3.1", digest: `sha256:${"b".repeat(64)}` };
  let checkpoint!: DurablePrpCheckpoint;
  const parked = new DurablePrpControlPlane({ stateDirectory: resolve(root, "parked"), identity, expectedRunnerVersion, expectedRunnerDigest });
  parked.setCheckpointPersistence(async value => { checkpoint = value; });
  let claiming: DurablePrpControlPlane | undefined, restarted: DurablePrpControlPlane | undefined;
  let client: AuthenticatedClient | null = null;
  try {
    parked.queueCommand("session.open", { reuse: "same_session" });
    await parked.flushCheckpoint();
    await parked.stop();
    expect(checkpoint).toMatchObject({ runnerVersion: expectedRunnerVersion, runnerDigest: expectedRunnerDigest });
    checkpoint.restoreSessionDirectory(resolve(root, "claiming"));
    claiming = new DurablePrpControlPlane({ stateDirectory: resolve(root, "claiming", "control-plane"), identity,
      expectedRunnerVersion: checkpoint.runnerVersion, expectedRunnerDigest: checkpoint.runnerDigest });
    claiming.setCheckpointPersistence(async value => { checkpoint = value; });
    const ticket = claiming.issueBootstrapTicket();
    expect(claiming.expectedRunner()).toEqual({ version: expectedRunnerVersion, digest: expectedRunnerDigest });
    claiming.acceptRelaunchedRunner(ticket, relaunched);
    expect(claiming.expectedRunner()).toEqual(relaunched);
    await claiming.flushCheckpoint();
    expect(checkpoint).toMatchObject({ runnerVersion: relaunched.version, runnerDigest: relaunched.digest });
    await claiming.stop();
    checkpoint.restoreSessionDirectory(resolve(root, "restarted"));
    restarted = new DurablePrpControlPlane({ stateDirectory: resolve(root, "restarted", "control-plane"), identity,
      expectedRunnerVersion: checkpoint.runnerVersion, expectedRunnerDigest: checkpoint.runnerDigest });
    await restarted.start();
    expect(await authenticate(restarted, ticket, identity, expectedRunnerDigest, undefined, false, 1, 0, expectedRunnerVersion)).toBeNull();
    client = await authenticate(restarted, ticket, identity, relaunched.digest, undefined, false, 1, 0, relaunched.version);
    expect(client).not.toBeNull();
    expect(restarted.activeRunnerConnectionCount()).toBe(1);
  } finally {
    client?.socket.destroy();
    await claiming?.stop(); await restarted?.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it("hands the ticket refresh to the process owner for the first launch only", () => {
  const launches: RunnerProcessLaunchSpec[] = [];
  const refreshBootstrapTicket = vi.fn(async () => "fresh-ticket");
  const handle = spawnRunner({
    connection: { mode: "connect", connectUrl: "ws://127.0.0.1:43127" },
    stateDirectory: "/tmp/paperclip-runner-refresh-test", identity, ticket: "bootstrap-ticket",
    maxOutboxBytes: 256 * 1024, p0ReserveBytes: 64 * 1024,
    runnerVersion: expectedRunnerVersion, runnerDigest: expectedRunnerDigest,
    refreshBootstrapTicket,
    processLauncher: spec => {
      launches.push(spec);
      return { child: { pid: 42, exitCode: null, kill: () => true },
        completion: Promise.resolve({ code: 0, signal: null, stdout: "", stderr: "" }), isExitConfirmed: () => true };
    },
  });
  expect(launches[0]?.refreshBootstrapTicket).toBe(refreshBootstrapTicket);
  expect(launches[0]?.environment.PAPERCLIP_RUNNER_BOOTSTRAP_TICKET).toBe("bootstrap-ticket");
  handle.restart!("replacement-ticket");
  expect(launches[1]?.refreshBootstrapTicket).toBeUndefined();
  expect(launches[1]?.environment.PAPERCLIP_RUNNER_BOOTSTRAP_TICKET).toBe("replacement-ticket");
});

it("retains ever-issued bootstrap history after credential pruning and cold restore", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-issued-bootstrap-"));
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest });
  let checkpoint!: DurablePrpCheckpoint;
  core.setCheckpointPersistence(async value => { checkpoint = value; });
  try {
    const template = { provider: { provider: "codex", command: "fixture" }, authorizedTools: {} };
    core.persistRunAttachTemplate(template);
    core.queueCommand("run.prepare", template);
    core.queueCommand("session.open", { reuse: "same_session" });
    core.issueBootstrapTicket();
    expect(core.unclaimedBootstrapCheckpoint()).toBeNull();
    await core.flushCheckpoint();
    const records = new Map(checkpoint.records), header = JSON.parse(records.get("header")!);
    expect(header.state.freshBootstraps).toBe(1);
    header.state.tickets = {}; records.set("header", JSON.stringify(header));
    const restored = decodeDurablePrpCheckpoint(records);
    expect(inspectUnclaimedBootstrapCheckpoint(restored.records, identity)).toBeNull();
    await core.start();
    const client = await authenticate(core, core.issueBootstrapTicket());
    expect(client).not.toBeNull();
    await core.flushCheckpoint();
    expect(inspectUnclaimedBootstrapCheckpoint(checkpoint.records, identity)).toBeNull();
    client!.socket.destroy();
  } finally { await core.stop(); rmSync(root, { recursive: true, force: true }); }
});

it("never blesses bootstrap history after run identity reuse or an older producer restore", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-bootstrap-history-rotation-"));
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest });
  let checkpoint!: DurablePrpCheckpoint;
  core.setCheckpointPersistence(async value => { checkpoint = value; });
  try {
    core.issueBootstrapTicket();
    core.store.state.tickets = {};
    const next = { ...identity, runId: "next-run", turnId: "next-turn", itemId: "next-item" };
    core.rotateRunIdentity(next);
    core.rotateRunIdentity(identity);
    const template = { provider: { provider: "codex", command: "fixture" } };
    core.persistRunAttachTemplate(template);
    core.queueCommand("run.prepare", template);
    core.queueCommand("session.open", { reuse: "same_session" });
    await core.flushCheckpoint();
    expect(core.store.state.freshBootstraps).toBe(0);
    expect(core.store.state.bootstrapHistory).toMatchObject({ credentialsIssued: 1, adopted: true });
    expect(inspectUnclaimedBootstrapCheckpoint(checkpoint.records, identity)).toBeNull();
    const records = new Map(checkpoint.records), header = JSON.parse(records.get("header")!);
    delete header.state.bootstrapHistory;
    header.state.schema = "paperclip.runner.durable.control-plane-state.v1";
    records.set("header", JSON.stringify(header));
    expect(inspectUnclaimedBootstrapCheckpoint(decodeDurablePrpCheckpoint(records).records, identity)).toBeNull();
  } finally { await core.stop(); rmSync(root, { recursive: true, force: true }); }
});

it("recovers only the matching run's admitted instructions from a valid checkpoint", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-retained-instructions-"));
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest });
  const digest = "b".repeat(64);
  const expected = { runId: identity.runId, normalizedSessionId: identity.normalizedSessionId, runtimeContextDigest: digest };
  const template = { provider: { instructions: "Exact admitted instructions.\n", runtimeContext: { aggregateDigest: digest } } };
  try {
    core.persistRunAttachTemplate(template);
    expect(inspectRetainedRunInstructions(core.store.state, expected)).toBe(template.provider.instructions);
    for (const field of ["runId", "normalizedSessionId", "runtimeContextDigest"] as const) {
      expect(inspectRetainedRunInstructions(core.store.state, { ...expected, [field]: "foreign" })).toBeNull();
    }
    expect(inspectRetainedRunInstructions({ ...core.store.state, commands: null }, expected)).toBeNull();
    expect(inspectRetainedRunInstructions({ ...core.store.state, runAttachTemplate: { provider: { ...template.provider, instructions: "" } } }, expected)).toBeNull();
    const target = { ...identity, runId: "00000000-0000-4000-8000-000000000002", turnId: "next-turn", itemId: "next-item" };
    const targetTemplate = { provider: { instructions: "Target instructions", runtimeContext: { aggregateDigest: "c".repeat(64) } } };
    core.stageRunAttachment(target, targetTemplate);
    const targetExpected = { ...expected, runId: target.runId, runtimeContextDigest: "c".repeat(64) };
    expect(inspectRetainedRunInstructions(core.store.state, targetExpected)).toBe("Target instructions");
    expect(inspectRetainedRunInstructions(core.store.state, { ...targetExpected, runtimeContextDigest: digest })).toBeNull();
    expect(inspectRetainedRunInstructions(core.store.state, expected)).toBe(template.provider.instructions);
    const corrupted = structuredClone(core.store.state);
    corrupted.stagedRunAttachment = { ...corrupted.stagedRunAttachment!, templateDigest: `sha256:${"f".repeat(64)}` };
    expect(inspectRetainedRunInstructions(corrupted, targetExpected)).toBeNull();
  } finally { await core.stop(); rmSync(root, { recursive: true, force: true }); }
});

it("recovers retained instructions across an authorized MCP-only tool refresh while failing closed on non-MCP changes", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-retained-instructions-mcp-"));
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest });
  const promptText = "Follow Paperclip instructions.";
  const promptDigest = createHash("sha256").update(promptText).digest("hex");
  const buildContext = (
    mcpDigest: string,
    instructionsBundleDigest = "a".repeat(64),
  ): NativeRuntimeContextSnapshot => {
    const base: Omit<NativeRuntimeContextSnapshot, "aggregateDigest"> = {
      prompt: { revision: "paperclip-execution.v8", text: promptText, digest: promptDigest },
      instructions: {
        entryPath: "AGENTS.md",
        bundle: {
          schema: "paperclip.runtime-asset.v1",
          rootPath: "/remote/context/instructions",
          digest: instructionsBundleDigest,
          manifestDigest: "b".repeat(64),
          fileCount: 1,
          totalBytes: 128,
        },
      },
      skills: [],
      mcp: { assignmentSetId: `sha256:${mcpDigest}`, digest: mcpDigest, bindingId: `native-mcp:${identity.runId}` },
    };
    return { ...base, aggregateDigest: canonicalNativeRuntimeContextDigest(base) };
  };
  const priorContext = buildContext("1".repeat(64));
  const refreshedContext = buildContext("2".repeat(64));
  const changedInstructionsContext = buildContext("2".repeat(64), "c".repeat(64));
  const template = { provider: { instructions: "Exact admitted instructions.\n", runtimeContext: priorContext } };
  try {
    core.persistRunAttachTemplate(template);
    // Without tool-refresh MCP allowance, a different aggregateDigest still fails closed.
    expect(inspectRetainedRunInstructions(core.store.state, {
      runId: identity.runId,
      normalizedSessionId: identity.normalizedSessionId,
      runtimeContextDigest: refreshedContext.aggregateDigest,
    })).toBeNull();
    // With an authorized MCP-only refresh, retained instructions are recovered.
    expect(inspectRetainedRunInstructions(core.store.state, {
      runId: identity.runId,
      normalizedSessionId: identity.normalizedSessionId,
      runtimeContextDigest: refreshedContext.aggregateDigest,
      runtimeContextMcp: refreshedContext.mcp,
    })).toBe(template.provider.instructions);
    // Any non-MCP change (e.g. instructions bundle digest) still fails closed.
    expect(inspectRetainedRunInstructions(core.store.state, {
      runId: identity.runId,
      normalizedSessionId: identity.normalizedSessionId,
      runtimeContextDigest: changedInstructionsContext.aggregateDigest,
      runtimeContextMcp: changedInstructionsContext.mcp,
    })).toBeNull();
    // A tampered/malformed stored runtimeContext still fails closed.
    const tampered = structuredClone(core.store.state);
    (tampered.runAttachTemplate as { provider: { runtimeContext: { aggregateDigest: string } } }).provider.runtimeContext.aggregateDigest = "f".repeat(64);
    expect(inspectRetainedRunInstructions(tampered, {
      runId: identity.runId,
      normalizedSessionId: identity.normalizedSessionId,
      runtimeContextDigest: refreshedContext.aggregateDigest,
      runtimeContextMcp: refreshedContext.mcp,
    })).toBeNull();
  } finally { await core.stop(); rmSync(root, { recursive: true, force: true }); }
});

it("persists an undispatched source-to-target attachment before bootstrap and preserves it after cache loss", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-staged-attachment-"));
  const target = { ...identity, runId: "00000000-0000-4000-8000-000000000002", turnId: "next-turn", itemId: "next-item" };
  const template = { provider: { provider: "codex", command: "fixture", instructions: "assigned instructions ".repeat(1_500) }, authorizedTools: {} };
  const core = new DurablePrpControlPlane({ stateDirectory: resolve(root, "first"), identity, expectedRunnerVersion, expectedRunnerDigest });
  let checkpoint!: DurablePrpCheckpoint, templateWrites = 0;
  core.setCheckpointPersistence(async value => { checkpoint = value; if (value.changedRecords.has("staged-attachment-template")) templateWrites++; });
  let restored: DurablePrpControlPlane | undefined;
  let client: AuthenticatedClient | null = null;
  try {
    core.stageRunAttachment(target, template);
    await core.flushCheckpoint();
    expect(checkpoint.runId).toBe(target.runId);
    expect(checkpoint.predecessor).toEqual({ runId: identity.runId, normalizedSessionId: identity.normalizedSessionId });
    expect(checkpoint.workCommandIds).toEqual([]);
    expect(inspectUnclaimedBootstrapCheckpoint(checkpoint.records, target)).toBeNull();
    const proof = inspectStagedRunAttachmentHeader(checkpoint.records.get("header")!);
    expect(proof).toMatchObject({ attachment: { sourceIdentity: identity, targetIdentity: target, commandId: null } });
    expect(proof?.attachment).not.toHaveProperty("runAttachTemplate");
    expect(checkpoint.records.get("header")!.length).toBeLessThan(JSON.stringify(template).length / 2);
    expect(JSON.parse(checkpoint.records.get("staged-attachment-template")!)).toEqual(template);
    expect(proof?.runnerVersion).toBe(expectedRunnerVersion);
    expect(proof?.runnerDigest).toBe(expectedRunnerDigest);
    checkpoint.restoreSessionDirectory(resolve(root, "replacement"));
    restored = new DurablePrpControlPlane({ stateDirectory: resolve(root, "replacement", "control-plane"), identity, expectedRunnerVersion, expectedRunnerDigest });
    expect(inspectStagedRunAttachment(restored.store.state, target)).toMatchObject({ ...proof?.attachment, runAttachTemplate: template });
    expect(restored.store.state.commands).toEqual([]);
    expect(() => restored!.stageRunAttachment({ ...target, itemId: "foreign" }, template)).toThrow("conflicts");
    expect(() => restored!.queueCommand("turn.start", {})).toThrow("maintenance only");
    expect(() => restored!.queueCommand("run.attach", { ...template, paperclipNextAuthority: { identity: { ...target, itemId: "foreign" } } })).toThrow("conflicts");
    const corruptedRecords = new Map(checkpoint.records);
    corruptedRecords.set("staged-attachment-template", JSON.stringify({ provider: { command: "changed" } }));
    expect(() => decodeDurablePrpCheckpoint(corruptedRecords)).toThrow("native_runner_checkpoint_invalid");
    expect(inspectStagedRunAttachment(restored.store.state, { ...target, turnId: "foreign" })).toBeNull();
    for (const field of ["runnerInstanceId", "environmentLeaseId", "normalizedSessionId"] as const) {
      const changed = JSON.parse(checkpoint.records.get("header")!);
      changed.state.stagedRunAttachment.targetIdentity[field] = "foreign";
      expect(inspectStagedRunAttachmentHeader(JSON.stringify(changed))).toBeNull();
    }
    const downgraded = JSON.parse(checkpoint.records.get("header")!);
    downgraded.state.schema = "paperclip.runner.durable.control-plane-state.v1";
    expect(inspectStagedRunAttachmentHeader(JSON.stringify(downgraded))).toBeNull();
    const beforeRetry = checkpoint;
    core.stageRunAttachment(target, template); await core.flushCheckpoint(); expect(checkpoint).toBe(beforeRetry);
    core.queueCommand("session.snapshot", {}); await core.flushCheckpoint();
    expect(checkpoint.changedRecords.has("staged-attachment-template")).toBe(false);
    await core.start(); client = await authenticate(core, core.issueBootstrapTicket());
    expect(client).not.toBeNull();
    core.queueCommand("run.attach", { ...template, paperclipNextAuthority: { identity: target,
      connection: { mode: "connect", connectUrl: core.connectUrl } } }, "staged-next-attach");
    await core.flushCheckpoint();
    expect(templateWrites).toBe(1);
    expect(checkpoint.records.has("staged-attachment-template")).toBe(false);
    expect(checkpoint.removedRecords).toContain("staged-attachment-template");
    expect(() => decodeDurablePrpCheckpoint(checkpoint.records)).not.toThrow();
  } finally {
    client?.socket.destroy();
    await restored?.stop(); await core.stop(); rmSync(root, { recursive: true, force: true });
  }
});

function denseToolCatalog(toolCount: number, valuesPerTool: number): Record<string, unknown>[] {
  return Array.from({ length: toolCount }, (_, tool) => ({
    name: `connector_tool_${tool}`,
    description: "Dense connector tool",
    inputSchema: {
      type: "object",
      properties: Object.fromEntries(Array.from({ length: valuesPerTool / 10 }, (_, property) => [
        `p${property}`, { type: "string", enum: Array.from({ length: 10 }, (_, value) => String(value)) },
      ])),
    },
  }));
}

it("stages and restores a run attachment for every tool catalog the provider protocol admits", async () => {
  let valuesPerTool = 10;
  while (runnerCodexDynamicToolsFit(denseToolCatalog(250, valuesPerTool + 10))) valuesPerTool += 10;
  const tools = denseToolCatalog(250, valuesPerTool);
  expect(runnerCodexDynamicToolsFit(tools)).toBe(true);
  const connectorCatalog = denseToolCatalog(180, 400);
  expect(Buffer.byteLength(JSON.stringify(connectorCatalog))).toBeLessThan(768 * 1024);
  expect(runnerCodexDynamicToolsFit(connectorCatalog)).toBe(false);
  const root = mkdtempSync(resolve(tmpdir(), "runner-large-catalog-"));
  const target = { ...identity, runId: "00000000-0000-4000-8000-000000000003", turnId: "catalog-turn", itemId: "catalog-item" };
  const template = { provider: { provider: "acpx", command: "fixture", instructions: "assigned" }, authorizedTools: authorizedToolSetForProvider("acpx", tools) };
  const core = new DurablePrpControlPlane({ stateDirectory: resolve(root, "first"), identity, expectedRunnerVersion, expectedRunnerDigest });
  let checkpoint!: DurablePrpCheckpoint;
  core.setCheckpointPersistence(async value => { checkpoint = value; });
  try {
    core.stageRunAttachment(target, template);
    await core.flushCheckpoint();
    expect(() => decodeDurablePrpCheckpoint(checkpoint.records)).not.toThrow();
    checkpoint.restoreSessionDirectory(resolve(root, "replacement"));
    const restored = new DurablePrpControlPlane({ stateDirectory: resolve(root, "replacement", "control-plane"), identity, expectedRunnerVersion, expectedRunnerDigest });
    try {
      expect(inspectStagedRunAttachment(restored.store.state, target)).toMatchObject({ runAttachTemplate: template });
    } finally {
      await restored.stop();
    }
  } finally {
    await core.stop(); rmSync(root, { recursive: true, force: true });
  }
});

it("refuses rather than throws for a tool schema nested past the canonical depth", () => {
  let schema: Record<string, unknown> = { type: "string" };
  for (let depth = 0; depth < 70; depth += 1) schema = { type: "object", properties: { child: schema } };
  expect(runnerCodexDynamicToolsFit([{ name: "deep_tool", description: "Deep", inputSchema: schema }])).toBe(false);
});

it("admits a tool catalog exactly up to the run attachment command budget", () => {
  const catalog = authorizedToolSetForProvider("acpx", denseToolCatalog(40, 100));
  const catalogBytes = Buffer.byteLength(durableRecoveryInternals.controllerJson(catalog));
  const commandBudget = Math.floor((1024 * 1024 - 4 * 1024) / 2);
  const reserveAtLimit = commandBudget - 32 * 1024 - catalogBytes;
  expect(runAttachToolCatalogFits(catalog, reserveAtLimit)).toBe(true);
  expect(runAttachToolCatalogFits(catalog, reserveAtLimit + 1)).toBe(false);
});

it("leaves room in the run attachment for the instructions it reserves", async () => {
  const instructions = "Large agent instructions. ".repeat(6_000);
  const runtimeContext = { skills: Array.from({ length: 200 }, (_, index) => ({ runtimeName: `skill-${index}`, description: "Skill summary ".repeat(6) })) };
  const criterionIds = Array.from({ length: 400 }, (_, index) => `criterion-${index}-with-a-longer-identifier`);
  const reserved = Buffer.byteLength(JSON.stringify(instructions)) + Buffer.byteLength(JSON.stringify(runtimeContext))
    + Buffer.byteLength(JSON.stringify(criterionIds));
  let valuesPerTool = 10;
  while (runnerCodexDynamicToolsFit(denseToolCatalog(100, valuesPerTool + 10))) valuesPerTool += 10;
  const unreserved = denseToolCatalog(100, valuesPerTool);
  expect(runnerCodexDynamicToolsFit(unreserved, reserved)).toBe(false);
  let fitting = 10;
  while (runnerCodexDynamicToolsFit(denseToolCatalog(100, fitting + 10), reserved)) fitting += 10;
  const tools = denseToolCatalog(100, fitting);
  const root = mkdtempSync(resolve(tmpdir(), "runner-reserved-catalog-"));
  const target = { ...identity, runId: "00000000-0000-4000-8000-000000000004", turnId: "reserved-turn", itemId: "reserved-item" };
  const template = { observeCredentials: true, authorizedTools: authorizedToolSetForProvider("acpx", tools),
    completionContract: { revision: 1, criterionIds },
    provider: { provider: "acpx", command: "fixture", instructions, runtimeContext } };
  const core = new DurablePrpControlPlane({ stateDirectory: resolve(root, "first"), identity, expectedRunnerVersion, expectedRunnerDigest });
  let checkpoint!: DurablePrpCheckpoint;
  core.setCheckpointPersistence(async value => { checkpoint = value; });
  let client: AuthenticatedClient | null = null;
  try {
    expect(() => core.stageRunAttachment(target, template)).not.toThrow();
    await core.flushCheckpoint();
    await core.start(); client = await authenticate(core, core.issueBootstrapTicket());
    expect(client).not.toBeNull();
    expect(() => core.queueCommand("run.attach", { ...template, paperclipNextAuthority: { identity: target,
      connection: { mode: "connect", connectUrl: core.connectUrl } } }, "reserved-next-attach")).not.toThrow();
    await core.flushCheckpoint();
    expect(() => decodeDurablePrpCheckpoint(checkpoint.records)).not.toThrow();
  } finally {
    client?.socket.destroy();
    await core.stop(); rmSync(root, { recursive: true, force: true });
  }
});

it("continues externally persisted commands after losing the local controller directory", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-external-store-"));
  const options = { stateDirectory: resolve(root, "control-plane"), identity, expectedRunnerVersion, expectedRunnerDigest };
  const core = new DurablePrpControlPlane(options);
  let checkpoint!: DurablePrpCheckpoint;
  core.setCheckpointPersistence(async saved => { checkpoint = saved; });
  let restored: DurablePrpControlPlane | undefined;
  try {
    await core.start();
    const client = (await authenticate(core, core.issueBootstrapTicket()))!;
    rmSync(options.stateDirectory, { recursive: true });
    core.queueCommand("session.snapshot", {}, "external-only-command", true);
    expect(await receiveSecure(client)).toMatchObject({ kind: "command", payload: { commandId: "external-only-command" } });
    await core.flushCheckpoint();
    expect(existsSync(options.stateDirectory)).toBe(false);
    client.socket.destroy();
    await core.stop();
    checkpoint.restoreSessionDirectory(root);
    restored = new DurablePrpControlPlane(options);
    expect(restored.getCommand("external-only-command")).toMatchObject({ type: "session.snapshot" });
  } finally {
    await restored?.stop();
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it("requires the external checkpoint instead of accepting a stale local controller file", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-external-store-restart-"));
  const options = { stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest };
  const core = new DurablePrpControlPlane(options);
  core.setCheckpointPersistence(async () => {});
  try {
    core.queueCommand("session.snapshot", {}, "external-command");
    await core.flushCheckpoint();
    await core.stop();
    expect(() => new DurablePrpControlPlane(options)).toThrow(/external checkpoint/i);
  } finally {
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it("keeps a prepared launch's policy with its configuration binding through checkpoint restore", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-checkpoint-launch-policy-"));
  const options = { stateDirectory: resolve(root, "control-plane"), identity, expectedRunnerVersion, expectedRunnerDigest };
  const policy = { approvalPolicy: "never", readOnly: false, preparedConversation: true, includeCollaborationModeInstructions: true } as const;
  const first = new DurablePrpControlPlane(options);
  let checkpoint!: DurablePrpCheckpoint;
  first.setCheckpointPersistence(async saved => { checkpoint = saved; });
  let restored: DurablePrpControlPlane | undefined;
  try {
    expect(() => first.persistPreparedLaunchConfiguration(identity, "configuration",
      { ...policy, approvalPolicy: "always" } as never)).toThrow("runner_prepared_launch_configuration_invalid");
    // A binding saved before the policy was kept has none, and gains it from the same configuration.
    first.persistPreparedLaunchConfiguration(identity, "configuration");
    expect(first.preparedLaunchPolicy(identity)).toBeUndefined();
    first.persistPreparedLaunchConfiguration(identity, "configuration", policy);
    expect(first.preparedLaunchPolicy(identity)).toEqual(policy);
    expect(() => first.persistPreparedLaunchConfiguration(identity, "configuration", { ...policy, preparedConversation: false }))
      .toThrow("runner_prepared_launch_configuration_changed");
    await first.flushCheckpoint();
    await first.stop();
    rmSync(options.stateDirectory, { recursive: true });
    decodeDurablePrpCheckpoint(new Map(checkpoint.records)).restoreSessionDirectory(root);
    restored = new DurablePrpControlPlane(options);
    expect(restored.preparedLaunchConfigurationId(identity)).toBe("configuration");
    expect(restored.preparedLaunchPolicy(identity)).toEqual(policy);
    expect(restored.preparedLaunchPolicy({ ...identity, runId: "unrelated" })).toBeUndefined();
  } finally {
    await first.stop();
    await restored?.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it("restores authentication and commands from opaque checkpoint records", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-checkpoint-codec-"));
  const options = { stateDirectory: resolve(root, "control-plane"), identity, expectedRunnerVersion, expectedRunnerDigest };
  const first = new DurablePrpControlPlane(options);
  let checkpoint!: DurablePrpCheckpoint;
  first.setCheckpointPersistence(async saved => { checkpoint = saved; });
  let restored: DurablePrpControlPlane | undefined;
  try {
    const ticket = first.issueBootstrapTicket();
    first.queueCommand("session.snapshot", {}, "maintenance");
    first.queueCommand("turn.stop", {}, "retirement-maintenance");
    first.queueCommand("turn.start", {}, "execution");
    first.persistPreparedLaunchConfiguration(identity, "retained-configuration");
    await first.flushCheckpoint();
    expect(checkpoint.workCommandIds).toEqual(["execution"]);
    await first.stop();
    rmSync(options.stateDirectory, { recursive: true });
    decodeDurablePrpCheckpoint(new Map(checkpoint.records)).restoreSessionDirectory(root);
    restored = new DurablePrpControlPlane(options);
    expect(restored.preparedLaunchConfigurationId(identity)).toBe("retained-configuration");
    expect(restored.preparedLaunchConfigurationId({ ...identity, runId: "unrelated" })).toBeUndefined();
    expect(() => restored!.persistPreparedLaunchConfiguration(identity, "substituted-configuration")).toThrow("configuration_changed");
    expect(restored.getCommand("execution")).toMatchObject({ type: "turn.start" });
    await restored.start();
    const client = (await authenticate(restored, ticket))!;
    expect(client.welcome.kind).toBe("welcome");
    client.socket.destroy();
  } finally {
    await restored?.stop();
    await first.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it("imports the authenticated legacy authority without changing its source and restores it in an empty home", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-legacy-import-"));
  const options = { stateDirectory: resolve(root, "old/control-plane"), identity, expectedRunnerVersion, expectedRunnerDigest };
  const core = new DurablePrpControlPlane(options);
  let restored: DurablePrpControlPlane | undefined;
  try {
    await core.start();
    const client = (await authenticate(core, core.issueBootstrapTicket()))!;
    core.queueCommand("session.snapshot", {}, "retained-maintenance");
    client.socket.destroy();
    await core.stop();
    const file = resolve(options.stateDirectory, "control-plane-state.json");
    const source = readFileSync(file, "utf8");
    const checkpoint = captureLegacyDurablePrpCheckpoint(source, identity);
    expect(readFileSync(file, "utf8")).toBe(source);
    expect(checkpoint.runnerDigest).toBe(expectedRunnerDigest);
    expect(checkpoint.recoveryEvidence.authenticatedConnectionCount).toBe(1);
    rmSync(resolve(root, "old"), { recursive: true });
    checkpoint.restoreSessionDirectory(resolve(root, "new"));
    restored = new DurablePrpControlPlane({ ...options, stateDirectory: resolve(root, "new/control-plane") });
    expect(restored.getCommand("retained-maintenance")).toMatchObject({ type: "session.snapshot" });
    expect(() => captureLegacyDurablePrpCheckpoint(source, { ...identity, runId: "another-run" })).toThrow("binding_mismatch");
    const state = JSON.parse(source);
    expect(() => captureLegacyDurablePrpCheckpoint(JSON.stringify({ ...state, tickets: {} }), identity)).toThrow("artifact_unproven");
    expect(captureLegacyDurablePrpCheckpoint(JSON.stringify({ ...state, tickets: {} }), identity,
      { version: expectedRunnerVersion, digest: expectedRunnerDigest }).runnerDigest).toBe(expectedRunnerDigest);
    expect(() => captureLegacyDurablePrpCheckpoint(source, identity,
      { version: expectedRunnerVersion, digest: `sha256:${"0".repeat(64)}` })).toThrow("artifact_unproven");
    expect(() => captureLegacyDurablePrpCheckpoint(JSON.stringify({ schema: "paperclip.runner.external-control-plane-state.v1", identity }), identity)).toThrow("binding_mismatch");
  } finally {
    await restored?.stop(); await core.stop(); rmSync(root, { recursive: true, force: true });
  }
});

it.each(["missing record", "invalid state", "wrong sequence", "invalid preparation identity", "duplicate preparation", "malformed header", "malformed cursor"])("rejects %s at checkpoint decoding", async fault => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-checkpoint-invalid-"));
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest });
  let checkpoint!: DurablePrpCheckpoint;
  core.setCheckpointPersistence(async saved => { checkpoint = saved; });
  try {
    core.queueCommand("session.snapshot", {}, "saved-command");
    await core.flushCheckpoint();
    const records = new Map(checkpoint.records);
    if (fault === "missing record") records.delete("command:1");
    if (fault === "malformed header") records.set("header", "{");
    if (fault === "malformed cursor") records.set("cursor", "{");
    if (fault === "invalid state") {
      const cursor = JSON.parse(records.get("cursor")!);
      cursor.ackedSourceSeq = -1;
      records.set("cursor", JSON.stringify(cursor));
    }
    if (fault === "wrong sequence") {
      const command = JSON.parse(records.get("command:1")!);
      command.controllerSeq = 2;
      records.set("command:1", JSON.stringify(command));
    }
    if (fault === "invalid preparation identity" || fault === "duplicate preparation") {
      const header = JSON.parse(records.get("header")!);
      const binding = { identity, configurationId: "retained-configuration" };
      header.state.preparedLaunchConfigurations = fault === "duplicate preparation" ? [binding, binding]
        : [{ ...binding, identity: { runId: identity.runId } }];
      records.set("header", JSON.stringify(header));
    }
    expect(() => decodeDurablePrpCheckpoint(records)).toThrow(/native_runner_checkpoint_/);
  } finally {
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it("restores the previous checkpoint format and upgrades it on the next capture", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-checkpoint-v1-"));
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest });
  let checkpoint!: DurablePrpCheckpoint;
  core.setCheckpointPersistence(async saved => { checkpoint = saved; });
  try {
    core.queueCommand("session.snapshot", {}, "old-command");
    await core.flushCheckpoint();
    const records = new Map(checkpoint.records);
    const header = JSON.parse(records.get("header")!);
    expect(inspectDurablePrpCheckpointHeader(records.get("header")!)).toEqual(identity);
    expect(inspectDurablePrpCheckpointHeader("{}")).toBeNull();
    expect(inspectDurablePrpCheckpointHeader("{")).toBeNull();
    expect(inspectDurablePrpCheckpointHeader(JSON.stringify({ ...header, schema: "paperclip.runner.controller-checkpoint.v1" }))).toBeNull();
    const cursor = JSON.parse(records.get("cursor")!);
    records.delete("cursor");
    records.set("header", JSON.stringify({ ...header, schema: "paperclip.runner.controller-checkpoint.v1",
      state: { ...header.state, ackedSourceSeq: cursor.ackedSourceSeq, replayDeliveries: cursor.replayDeliveries },
      commands: ["command:1"], events: [] }));
    const upgraded = decodeDurablePrpCheckpoint(records);
    expect(upgraded.records.get("command:1")).toContain("old-command");
    expect(JSON.parse(upgraded.records.get("header")!).schema).toBe("paperclip.runner.controller-checkpoint.v2");
    expect(upgraded.reset).toBe(true);
  } finally {
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

function ordinaryOutput(sourceSeq: number): Record<string, unknown> {
  const envelope = semanticInputEvent(sourceSeq);
  Object.assign(envelope.payload as Record<string, unknown>, {
    sourceEventId: `output-${sourceSeq}`, eventType: "item.delta", priority: 2,
    payload: { text: "streaming output" },
  });
  return envelope;
}

it("streams output without checkpoint writes and recovers its authenticated cursor on empty disk", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-control-checkpoint-"));
  const options = { stateDirectory: resolve(root, "control-plane"), identity, expectedRunnerVersion, expectedRunnerDigest };
  const core = new DurablePrpControlPlane(options);
  const snapshots: DurablePrpCheckpoint[] = [];
  core.setCheckpointPersistence(async saved => { snapshots.push(saved); });
  let restored: DurablePrpControlPlane | undefined;
  try {
    await core.start();
    const client = (await authenticate(core, core.issueBootstrapTicket()))!;
    const before = snapshots.length;
    const localState = readFileSync(core.store.path, "utf8");
    for (let seq = 1; seq <= 64; seq++) {
      sendSecure(client, ordinaryOutput(seq));
      expect(await receiveSecure(client)).toMatchObject({ kind: "ack", payload: { ackedSourceSeq: seq } });
    }
    await core.flushCheckpoint();
    expect(snapshots).toHaveLength(before);
    expect(readFileSync(core.store.path, "utf8")).toBe(localState);
    const saved = snapshots.at(-1)!;
    expect(saved.recoveryEvidence).toEqual({ runnerInstanceId: identity.runnerInstanceId,
      normalizedSessionId: identity.normalizedSessionId, authenticatedConnectionCount: 1, highestRecordedSourceSeq: 0 });
    expect(decodeDurablePrpCheckpoint(saved.records).recoveryEvidence).toEqual(saved.recoveryEvidence);
    expect(JSON.parse(saved.records.get("cursor")!).ackedSourceSeq).toBe(0);
    expect([...saved.records.keys()].filter(key => key.startsWith("event:"))).toEqual([]);
    const token = client.leaseToken!;
    client.socket.destroy();
    await core.stop();
    await core.drainPendingConnectionProcessing();
    rmSync(options.stateDirectory, { recursive: true });
    decodeDurablePrpCheckpoint(saved.records).restoreSessionDirectory(root);
    restored = new DurablePrpControlPlane(options);
    restored.setCheckpointPersistence(async saved => { snapshots.push(saved); });
    await restored.start();
    const replacement = (await authenticate(restored, token, identity, expectedRunnerDigest, undefined, false, 1, 64))!;
    expect(replacement.welcome.payload).toMatchObject({ ackedSourceSeq: 64 });
    expect(restored.recoveredSourceSeq).toBe(64);
    expect(snapshots.at(-1)!.recoveryEvidence).toMatchObject({ authenticatedConnectionCount: 2, highestRecordedSourceSeq: 64 });
    sendSecure(replacement, ordinaryOutput(65));
    expect(await receiveSecure(replacement)).toMatchObject({ kind: "ack", payload: { ackedSourceSeq: 65 } });
    // Commands remain an immediate durable barrier, without copying text.
    const count = snapshots.length;
    restored.queueCommand("session.snapshot", {}, "after-reconnect");
    await restored.flushCheckpoint();
    expect(snapshots).toHaveLength(count + 1);
    expect([...snapshots.at(-1)!.records.values()].join("\n")).not.toContain("streaming output");
    replacement.socket.destroy();
  } finally {
    await restored?.stop();
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it("does not rewrite the state file for non-checkpoint streamed events", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-streamed-commit-cost-"));
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest });
  try {
    await core.start();
    const journal = core.store as unknown as {
      commitEvent: (
        build: (state: { committedEvents: unknown[] }) => { state: { committedEvents: unknown[] }; delta: unknown } | null,
        isCurrentOwner: () => boolean,
        checkpointRequired: boolean,
      ) => Promise<boolean>;
    };
    const statePath = resolve(root, "control-plane-state.json");
    const existedAtStart = nodeFs.existsSync(statePath);
    const before = existedAtStart ? nodeFs.readFileSync(statePath, "utf8") : null;
    const deltaEvent = storedTurnEvent(1, "item.delta", { text: "streamed" }, 2);
    expect(await journal.commitEvent(
      (state) => ({
        state: { ...state, committedEvents: [...state.committedEvents, deltaEvent] },
        delta: { kind: "append", added: deltaEvent },
      }),
      () => true,
      false,
    )).toBe(true);
    expect(core.store.state.committedEvents).toHaveLength(1);
    if (before !== null) expect(nodeFs.readFileSync(statePath, "utf8")).toBe(before);
    else expect(nodeFs.existsSync(statePath)).toBe(false);
    const checkpointEvent = storedTurnEvent(2, "turn.completed", { ok: true });
    expect(await journal.commitEvent(
      (state) => ({
        state: { ...state, committedEvents: [...state.committedEvents, checkpointEvent] },
        delta: { kind: "append", added: checkpointEvent },
      }),
      () => true,
      true,
    )).toBe(true);
    const persisted = JSON.parse(nodeFs.readFileSync(statePath, "utf8")) as { committedEvents: unknown[] };
    expect(persisted.committedEvents).toHaveLength(2);
  } finally {
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it("adopts a reconnecting runner's acknowledged cursor after losing memory-only streamed commits", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-cursor-recovery-"));
  const options = { stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest };
  const core = new DurablePrpControlPlane(options);
  let restored: DurablePrpControlPlane | undefined;
  try {
    await core.start();
    const client = (await authenticate(core, core.issueBootstrapTicket()))!;
    sendSecure(client, ordinaryOutput(1));
    expect(await receiveSecure(client)).toMatchObject({ kind: "ack", payload: { ackedSourceSeq: 1 } });
    // The streamed event committed in memory only; an abrupt stop leaves the
    // state file one cursor behind the runner's durable view.
    expect(JSON.parse(readFileSync(core.store.path, "utf8")).ackedSourceSeq).toBe(0);
    const token = client.leaseToken!;
    client.socket.destroy();
    await core.stop();
    restored = new DurablePrpControlPlane(options);
    await restored.start();
    const replacement = (await authenticate(restored, token, identity, expectedRunnerDigest, undefined, false, 1, 1))!;
    expect(replacement.welcome.payload).toMatchObject({ ackedSourceSeq: 1 });
    expect(restored.recoveredSourceSeq).toBe(1);
    sendSecure(replacement, ordinaryOutput(2));
    expect(await receiveSecure(replacement)).toMatchObject({ kind: "ack", payload: { ackedSourceSeq: 2 } });
    replacement.socket.destroy();
  } finally {
    await restored?.stop();
    await restored?.drainPendingConnectionProcessing();
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it("keeps a successor's newer state file when the retired controller drains again", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-retired-drain-"));
  const options = { stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest };
  const core = new DurablePrpControlPlane(options);
  let restored: DurablePrpControlPlane | undefined;
  try {
    await core.start();
    const client = (await authenticate(core, core.issueBootstrapTicket()))!;
    sendSecure(client, ordinaryOutput(1));
    expect(await receiveSecure(client)).toMatchObject({ kind: "ack", payload: { ackedSourceSeq: 1 } });
    const token = client.leaseToken!;
    client.socket.destroy();
    await core.stop();
    await core.drainPendingConnectionProcessing();
    core.retireSemanticToolCallbacks();
    expect(JSON.parse(readFileSync(core.store.path, "utf8")).ackedSourceSeq).toBe(1);
    restored = new DurablePrpControlPlane(options);
    await restored.start();
    const replacement = (await authenticate(restored, token, identity, expectedRunnerDigest, undefined, false, 1, 1))!;
    sendSecure(replacement, ordinaryOutput(2));
    expect(await receiveSecure(replacement)).toMatchObject({ kind: "ack", payload: { ackedSourceSeq: 2 } });
    restored.queueCommand("session.snapshot", {}, "successor-command");
    const successorState = readFileSync(restored.store.path, "utf8");
    expect(successorState).toContain('"commandId":"successor-command"');
    // A repeated drain of the retired controller must not roll the file back
    // over the successor's durable writes.
    await core.drainPendingConnectionProcessing();
    expect(readFileSync(restored.store.path, "utf8")).toBe(successorState);
    replacement.socket.destroy();
  } finally {
    await restored?.stop();
    await restored?.drainPendingConnectionProcessing();
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it("excludes streamed output from checkpoints even when the live window is full", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-checkpoint-window-"));
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest });
  core.store.state.committedEvents = Array.from({ length: 4096 }, (_, index) => ({
    sourceSeq: index + 1, sourceEventId: `output-${index + 1}`, eventType: "item.delta", priority: 2 as const,
    envelope: ordinaryOutput(index + 1), deliveryCount: 1, logicalEffectCount: 1 as const,
  }));
  const anchor = core.store.state.committedEvents[0]!;
  anchor.eventType = "turn.started";
  (anchor.envelope.payload as Record<string, unknown>).eventType = "turn.started";
  core.store.state.ackedSourceSeq = 4096;
  (core.store as WritableCoreStore).save();
  const snapshots: DurablePrpCheckpoint[] = [];
  core.setCheckpointPersistence(async saved => { snapshots.push(saved); });
  try {
    await core.start();
    const client = (await authenticate(core, core.issueBootstrapTicket()))!;
    const before = snapshots.length;
    sendSecure(client, ordinaryOutput(4097));
    expect(await receiveSecure(client)).toMatchObject({ kind: "ack", payload: { ackedSourceSeq: 4097 } });
    expect(snapshots).toHaveLength(before);
    const checkpoint = snapshots.at(-1)!;
    expect(core.store.state.committedEvents[0]!.eventType).toBe("turn.started");
    expect(checkpoint.records.size).toBe(3); // authority + cursor + turn anchor, zero output rows.
    expect(decodeDurablePrpCheckpoint(checkpoint.records).records).toEqual(checkpoint.records);
    client.socket.destroy();
  } finally {
    await core.stop();
    await core.drainPendingConnectionProcessing();
    rmSync(root, { recursive: true, force: true });
  }
});

function turnEvent(sourceSeq: number, eventType: string, payload: Record<string, unknown>, priority = 0): Record<string, unknown> {
  const envelope = semanticInputEvent(sourceSeq);
  Object.assign(envelope.payload as Record<string, unknown>, { sourceEventId: `turn-event-${sourceSeq}`, eventType, priority, payload });
  return envelope;
}

function storedTurnEvent(sourceSeq: number, eventType: string, payload: Record<string, unknown>, priority: 0 | 1 | 2 = 0) {
  return { sourceSeq, sourceEventId: `turn-event-${sourceSeq}`, eventType, priority,
    envelope: turnEvent(sourceSeq, eventType, payload, priority), deliveryCount: 1, logicalEffectCount: 1 as const };
}

const providerStart = (turnId: string) => ({ provider: "acpx", providerTurnId: turnId, status: "inProgress",
  turn: { id: turnId, status: "inProgress" }, origin: "provider" });
const failedTurn = (turnId: string) => ({ provider: "acpx", providerTurnId: turnId, status: "failed" });

async function commitThroughFullWindow(prefix: ReturnType<typeof storedTurnEvent>[], sent: Array<[string, Record<string, unknown>]>) {
  const root = mkdtempSync(resolve(tmpdir(), "runner-provider-turn-window-"));
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest });
  core.store.state.committedEvents = [...prefix, ...Array.from({ length: 4096 - prefix.length }, (_, index) =>
    storedTurnEvent(prefix.length + index + 1, "item.delta", { text: "streaming output" }, 2))];
  core.store.state.ackedSourceSeq = 4096;
  (core.store as WritableCoreStore).save();
  try {
    await core.start();
    const client = (await authenticate(core, core.issueBootstrapTicket()))!;
    for (const [index, [eventType, payload]] of sent.entries()) {
      sendSecure(client, turnEvent(4097 + index, eventType, payload));
      expect(await receiveSecure(client)).toMatchObject({ kind: "ack", payload: { ackedSourceSeq: 4097 + index } });
    }
    client.socket.destroy();
    return core.store.state.committedEvents.map(event => ({ ...event }));
  } finally {
    await core.stop();
    await core.drainPendingConnectionProcessing();
    rmSync(root, { recursive: true, force: true });
  }
}

it("finds a provider turn's start across ordinary events the full window removed", async () => {
  const window = await commitThroughFullWindow([storedTurnEvent(1, "turn.started", providerStart("provider-a"))],
    [["item.completed", { provider: "acpx", itemId: "message-a", kind: "agentMessage", status: "completed", text: "Done." }]]);
  expect(window.map(event => event.sourceSeq).slice(0, 3)).toEqual([1, 3, 4]);
  expect(providerTurnStartBefore(window, 4097)?.turnId).toBe("provider-a");
});

it("finds no provider turn start once the window removed that turn's terminal for a later startless one", async () => {
  const window = await commitThroughFullWindow(
    [storedTurnEvent(1, "turn.started", providerStart("provider-a")), storedTurnEvent(2, "turn.failed", failedTurn("provider-a"))],
    [["harness.diagnostic", {}], ["turn.failed", failedTurn("controller-b")], ["harness.diagnostic", {}]]);
  expect(window.map(event => event.sourceSeq).slice(0, 2)).toEqual([1, 5]);
  expect(window.slice(-3).map(event => event.eventType)).toEqual(["harness.diagnostic", "turn.failed", "harness.diagnostic"]);
  for (const sourceSeq of [4097, 4098, 4099]) expect(providerTurnStartBefore(window, sourceSeq)).toBeNull();
});

it("finds a provider turn's start in a restored checkpoint that dropped the turn's streamed deltas", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-provider-turn-checkpoint-"));
  const options = { stateDirectory: resolve(root, "control-plane"), identity, expectedRunnerVersion, expectedRunnerDigest };
  const core = new DurablePrpControlPlane(options);
  core.store.state.committedEvents = [storedTurnEvent(1, "turn.started", providerStart("provider-a")),
    storedTurnEvent(2, "item.delta", { text: "streaming output" }, 2), storedTurnEvent(3, "item.delta", { text: "streaming output" }, 2),
    storedTurnEvent(4, "item.completed", { provider: "acpx", itemId: "message-a", kind: "agentMessage", status: "completed", text: "Done." }, 1)];
  core.store.state.ackedSourceSeq = 4;
  (core.store as WritableCoreStore).save();
  const snapshots: DurablePrpCheckpoint[] = [];
  core.setCheckpointPersistence(async saved => { snapshots.push(saved); });
  const restoredRoot = mkdtempSync(resolve(tmpdir(), "runner-provider-turn-restored-"));
  let restored: DurablePrpControlPlane | undefined;
  try {
    core.queueCommand("session.snapshot", {}, "provider-turn-checkpoint");
    await core.flushCheckpoint();
    decodeDurablePrpCheckpoint(snapshots.at(-1)!.records).restoreSessionDirectory(restoredRoot);
    restored = new DurablePrpControlPlane({ ...options, stateDirectory: resolve(restoredRoot, "control-plane") });
    const window = restored.store.state.committedEvents;
    expect(window.map(event => event.sourceSeq)).toEqual([1, 4]);
    expect(providerTurnStartBefore(window, 4)?.turnId).toBe("provider-a");
  } finally {
    await restored?.stop();
    await core.stop();
    rmSync(root, { recursive: true, force: true });
    rmSync(restoredRoot, { recursive: true, force: true });
  }
});

it.each(["unsupported", "invalid cursor", "invalid proof"])("does not advance recovery from an unauthenticated cursor: %s", async fault => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-recovery-cursor-auth-"));
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest });
  core.setCheckpointPersistence(async () => {});
  try {
    await core.start();
    const material = credentialMaterial(core.issueBootstrapTicket());
    const { socket, reader } = await upgradeSocket(core.connectUrl);
    const hello = authHello(material.credentialId);
    const payload = hello.payload as Record<string, unknown>;
    payload.resume = { ackedSourceSeq: 50, nextSourceEventSeq: 51 };
    if (fault === "unsupported") delete payload.recoveryCursorVersion;
    if (fault === "invalid cursor") payload.resume = { ackedSourceSeq: 50, nextSourceEventSeq: 50 };
    sendMaskedJson(socket, hello);
    if (fault === "invalid proof") {
      const challenge = (await reader.next())!.payload as Record<string, unknown>;
      expect(challenge.recoveryAckedSourceSeq).toBe(50);
      expect(core.store.state.ackedSourceSeq).toBe(0);
      sendMaskedJson(socket, { protocol: "paperclip.runner", version: 1, kind: "auth_response", payload: {
        credentialId: material.credentialId, clientNonce: challenge.clientNonce,
        serverNonce: challenge.serverNonce, clientProof: "0".repeat(64),
      } });
    }
    expect(await reader.next()).toBeNull();
    expect(core.store.state.ackedSourceSeq).toBe(0);
    expect(core.recoveredSourceSeq).toBe(0);
    socket.destroy();
  } finally {
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it.each(["before challenge", "after challenge", "during admission"])("closes an aborted relaunch without granting a lease (%s)", async timing => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-relaunch-aborted-"));
  const admit = vi.fn(async () => { hold.abort(); });
  const core = new DurablePrpControlPlane({
    stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest,
    beforeAuthenticatedConnection: admit,
  });
  const hold = core.holdCheckpointPersistenceForRun(identity.runId, { releaseOnAuthentication: true });
  const persist = vi.fn(async () => {});
  core.setCheckpointPersistence(persist);
  try {
    await core.start();
    const material = credentialMaterial(core.issueBootstrapTicket());
    const { socket, reader } = await upgradeSocket(core.connectUrl);
    if (timing === "before challenge") hold.abort();
    sendMaskedJson(socket, authHello(material.credentialId));
    const challenge = await reader.next();
    if (timing === "before challenge") {
      expect(challenge).toBeNull();
    } else {
      expect(challenge?.kind).toBe("auth_challenge");
      if (timing === "after challenge") hold.abort();
      const client = await answerChallenge(socket, reader, material, challenge!);
      expect(client).toBeNull();
    }
    expect(admit).toHaveBeenCalledTimes(timing === "during admission" ? 1 : 0);
    const state = core.capturePreClaimState();
    expect(state.tickets[material.credentialId]!.usedAt).toBeNull();
    expect(state.leases).toEqual({});
    expect(core.isUnauthenticatedPreActivationState()).toBe(true);
    expect(persist).not.toHaveBeenCalled();
  } finally {
    hold.abort();
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it.each(["saved", "failed", "suppressed"])("challenges a held relaunch but waits for the checkpoint before welcoming the Runner (%s)", async outcome => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-relaunch-welcome-"));
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest });
  const hold = core.holdCheckpointPersistenceForRun(identity.runId, { releaseOnAuthentication: true });
  let release!: () => void, started!: () => void;
  const commit = new Promise<void>(done => { release = done; });
  const writing = new Promise<void>(done => { started = done; });
  const writes: DurablePrpCheckpoint[] = [];
  core.setCheckpointPersistence(async snapshot => {
    writes.push(snapshot);
    started();
    await commit;
    if (outcome === "failed") throw new Error("Checkpoint storage unavailable");
  });
  try {
    await core.start();
    let welcomed = false;
    const connecting = authenticate(core, core.issueBootstrapTicket()).then(client => {
      welcomed = client !== null;
      return client;
    });
    await Promise.race([writing, connecting]);
    expect(writes).toHaveLength(1);
    expect(core.activeRunnerConnectionCount()).toBe(1);
    await new Promise<void>(done => setImmediate(done));
    expect(welcomed).toBe(false);
    if (outcome === "suppressed") hold.abort();
    release();
    const client = await connecting;
    if (outcome !== "saved") {
      expect(welcomed).toBe(false);
      expect(client).toBeNull();
      return;
    }
    expect(client).not.toBeNull();
    expect(writes[0]!.records.get("header")).toContain(client!.welcome.connectionLeaseId);
    client!.socket.destroy();
  } finally {
    release();
    hold.release();
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it("persists authentication and commands before the runner can observe them", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-external-journal-"));
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest });
  let release!: () => void;
  let pending: Promise<void> = Promise.resolve();
  const snapshots: DurablePrpCheckpoint[] = [];
  core.setCheckpointPersistence(async snapshot => { await pending; snapshots.push(snapshot); });
  try {
    await core.start();
    const client = (await authenticate(core, core.issueBootstrapTicket()))!;
    expect(snapshots.at(-1)).toMatchObject({ runnerVersion: expectedRunnerVersion, runId: identity.runId });
    expect(snapshots.at(-1)!.records.get("header")).toContain(client.welcome.connectionLeaseId);
    pending = new Promise<void>(resolveCommit => { release = resolveCommit; });
    core.queueCommand("session.snapshot", {}, "checkpoint-command", true);
    let received = false;
    const command = receiveSecure(client).then(value => { received = true; return value; });
    await new Promise<void>(resolveTurn => setImmediate(resolveTurn));
    expect(received).toBe(false);
    release();
    expect(await command).toMatchObject({ kind: "command", payload: { commandId: "checkpoint-command" } });
    expect([...snapshots.at(-1)!.records.values()].join("\n")).toContain("checkpoint-command");
    client.socket.destroy();
  } finally {
    release?.();
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it("does not dispatch after the authenticated owner changes during checkpoint persistence", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-tool-owner-race-"));
  let owner = identity.runId, entered = false, release!: () => void;
  const barrier = new Promise<void>(resolveWrite => { release = resolveWrite; });
  const dispatch = vi.fn(async () => ({ result: "must not run" }));
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest,
    get authorityRunId() { return owner; }, onSemanticToolInput: dispatch });
  core.setCheckpointPersistence(async checkpoint => {
    if (JSON.parse(checkpoint.records.get("cursor")!).ackedSourceSeq > 0) { entered = true; await barrier; }
  });
  try {
    await core.start();
    const client = (await authenticate(core, core.issueBootstrapTicket()))!;
    await vi.waitFor(() => expect(core.checkProtocolIntegrityIfIdle()).toBe(true));
    sendSecure(client, semanticInputEvent());
    await vi.waitFor(() => expect(entered).toBe(true));
    expect(core.checkProtocolIntegrityIfIdle()).toBe(false);
    owner = "replacement-owner"; release();
    const ack = await receiveSecure(client);
    expect(dispatch).not.toHaveBeenCalled();
    expect(ack!.kind).toBe("ack");
    expect(core.store.state.commands).toEqual([]);
    expect(core.checkProtocolIntegrityIfIdle()).toBe(false);
    client.socket.destroy();
  } finally { release(); await core.stop(); rmSync(root, { recursive: true, force: true }); }
});

it("does not dispatch a semantic effect when external journal persistence fails", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-external-journal-failure-"));
  const dispatch = vi.fn(async () => ({ result: "written" }));
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity, expectedRunnerVersion,
    expectedRunnerDigest, onSemanticToolInput: dispatch });
  core.setCheckpointPersistence(async snapshot => {
    if (JSON.parse(snapshot.records.get("cursor")!).ackedSourceSeq > 0) throw new Error("database unavailable");
  });
  try {
    await core.start();
    const client = (await authenticate(core, core.issueBootstrapTicket()))!;
    sendSecure(client, semanticInputEvent());
    await vi.waitFor(() => expect(core.activeRunnerConnectionCount()).toBe(0));
    expect(dispatch).not.toHaveBeenCalled();
    await expect(core.flushCheckpoint()).rejects.toThrow("database unavailable");
    client.socket.destroy();
  } finally {
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it.each([false, true])("recovers checkpoint persistence and the same connection lease after a failed write (committed=%s)", async committed => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-checkpoint-retry-"));
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest });
  const stored = new Map<string, string>();
  const attempts: DurablePrpCheckpoint[] = [];
  let fail = false;
  core.setCheckpointPersistence(async snapshot => {
    attempts.push(snapshot);
    if (!fail || committed) {
      if (snapshot.reset) stored.clear();
      for (const key of snapshot.removedRecords) stored.delete(key);
      for (const [key, value] of snapshot.changedRecords) stored.set(key, value);
    }
    if (fail) throw new Error("checkpoint response lost");
  });
  try {
    await core.start();
    const client = (await authenticate(core, core.issueBootstrapTicket()))!;
    fail = true;
    core.queueCommand("session.snapshot", {}, "retry-command", true);
    await expect(core.flushCheckpoint()).rejects.toThrow("checkpoint response lost");
    expect(await receiveSecure(client)).toBeNull();
    fail = false;
    await core.flushCheckpoint();
    expect(attempts.at(-1)!.reset).toBe(true);
    expect(stored).toEqual(attempts.at(-1)!.records);
    const settledAttempts = attempts.length;
    await core.flushCheckpoint();
    expect(attempts).toHaveLength(settledAttempts);
    const resumed = (await authenticate(core, client.leaseToken!))!;
    expect(resumed).not.toBeNull();
    expect(resumed.welcome.payload).toMatchObject({ pendingCommands: [{ commandId: "retry-command" }] });
    expect(attempts.at(-1)!.reset).toBe(false);
    expect(stored).toEqual(attempts.at(-1)!.records);
    resumed.socket.destroy();
    client.socket.destroy();
  } finally {
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it("keeps one waiting checkpoint behind a slow write and saves every queued command before resolving", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-checkpoint-coalesce-"));
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest });
  const stored = new Map<string, string>();
  const writes: DurablePrpCheckpoint[] = [];
  let release!: () => void;
  let gate: Promise<void> = Promise.resolve();
  core.setCheckpointPersistence(async snapshot => {
    writes.push(snapshot);
    await gate;
    if (snapshot.reset) stored.clear();
    for (const key of snapshot.removedRecords) stored.delete(key);
    for (const [key, value] of snapshot.changedRecords) stored.set(key, value);
  });
  try {
    await core.flushCheckpoint();
    gate = new Promise<void>(resolveWrite => { release = resolveWrite; });
    core.queueCommand("session.snapshot", {}, "in-flight-command");
    const inFlight = core.flushCheckpoint();
    await vi.waitFor(() => expect(writes).toHaveLength(2));
    const settled: string[] = [];
    const waiting = Array.from({ length: 40 }, (_, index) => {
      const commandId = `waiting-command-${index}`;
      core.queueCommand("session.snapshot", {}, commandId);
      return core.flushCheckpoint().then(() => {
        expect([...stored.values()].join("\n")).toContain(commandId);
        settled.push(commandId);
      });
    });
    await new Promise<void>(resolveTurn => setImmediate(resolveTurn));
    expect(writes).toHaveLength(2);
    expect(settled).toEqual([]);
    release();
    await inFlight;
    await Promise.all(waiting);
    expect(writes).toHaveLength(3);
    expect(settled).toHaveLength(40);
    expect(stored).toEqual(writes.at(-1)!.records);
    expect(decodeDurablePrpCheckpoint(stored).records).toEqual(writes.at(-1)!.records);
    await core.flushCheckpoint();
    expect(writes).toHaveLength(3);
  } finally {
    release?.();
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it("writes a waiting checkpoint for each run in order when the run changes behind a slow write", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-checkpoint-coalesce-handoff-"));
  const target = { ...identity, runId: "00000000-0000-4000-8000-000000000002", turnId: "next-turn", itemId: "next-item" };
  const template = { provider: { provider: "codex", command: "fixture" }, authorizedTools: {} };
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest });
  const writes: DurablePrpCheckpoint[] = [];
  let release!: () => void;
  let gate: Promise<void> = Promise.resolve();
  core.setCheckpointPersistence(async snapshot => { writes.push(snapshot); await gate; });
  const contents = (checkpoint: DurablePrpCheckpoint) => [...checkpoint.records.values()].join("\n");
  try {
    await core.flushCheckpoint();
    gate = new Promise<void>(resolveWrite => { release = resolveWrite; });
    core.queueCommand("session.snapshot", {}, "source-in-flight");
    const inFlight = core.flushCheckpoint();
    await vi.waitFor(() => expect(writes).toHaveLength(2));
    core.queueCommand("session.snapshot", {}, "source-waiting");
    const sourceWaiting = core.flushCheckpoint();
    core.stageRunAttachment(target, template);
    const targetWaiting = core.flushCheckpoint();
    core.queueCommand("session.snapshot", {}, "target-later");
    const targetLater = core.flushCheckpoint();
    expect(targetLater).toBe(targetWaiting);
    expect(sourceWaiting).not.toBe(targetWaiting);
    release();
    await Promise.all([inFlight, sourceWaiting, targetWaiting, targetLater]);
    expect(writes.map(write => write.runId)).toEqual([identity.runId, identity.runId, identity.runId, target.runId]);
    expect(contents(writes[2]!)).toContain("source-waiting");
    expect(contents(writes[2]!)).not.toContain("target-later");
    expect(writes[2]!.records.has("staged-attachment-template")).toBe(false);
    expect(writes[3]).toMatchObject({ reset: true, predecessor: { runId: identity.runId } });
    expect(contents(writes[3]!)).toContain("target-later");
    expect(writes[3]!.records.has("staged-attachment-template")).toBe(true);
    await core.flushCheckpoint();
    expect(writes).toHaveLength(4);
  } finally {
    release?.();
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it("rejects every caller waiting on a coalesced checkpoint whose write fails", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-checkpoint-coalesce-failure-"));
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest });
  const writes: DurablePrpCheckpoint[] = [];
  let release!: () => void;
  let gate: Promise<void> = Promise.resolve();
  let fail = true;
  core.setCheckpointPersistence(async snapshot => {
    writes.push(snapshot);
    await gate;
    if (fail && [...snapshot.records.values()].join("\n").includes("second-waiting")) throw new Error("coalesced write failed");
  });
  try {
    await core.flushCheckpoint();
    gate = new Promise<void>(resolveWrite => { release = resolveWrite; });
    core.queueCommand("session.snapshot", {}, "in-flight-command");
    const inFlight = core.flushCheckpoint();
    await vi.waitFor(() => expect(writes).toHaveLength(2));
    const waiting = ["first-waiting", "second-waiting"].map(commandId => {
      core.queueCommand("session.snapshot", {}, commandId);
      return core.flushCheckpoint();
    });
    const rejected = waiting.map(promise => expect(promise).rejects.toThrow("coalesced write failed"));
    release();
    await inFlight;
    await Promise.all(rejected);
    expect(writes).toHaveLength(3);
    fail = false;
    await core.flushCheckpoint();
    expect(writes.at(-1)!.reset).toBe(true);
    expect([...writes.at(-1)!.records.values()].join("\n")).toContain("second-waiting");
  } finally {
    release?.();
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it("rebuilds a queued checkpoint after the preceding write fails", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-checkpoint-queued-retry-"));
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest });
  let reject!: (error: Error) => void;
  let pending: Promise<void> = Promise.resolve();
  const snapshots: DurablePrpCheckpoint[] = [];
  core.setCheckpointPersistence(async snapshot => { await pending; snapshots.push(snapshot); });
  try {
    await core.flushCheckpoint();
    pending = new Promise<void>((_resolve, rejectWrite) => { reject = rejectWrite; });
    core.queueCommand("session.snapshot", {}, "first-command");
    const first = core.flushCheckpoint();
    await new Promise<void>(resolveTurn => setImmediate(resolveTurn));
    core.queueCommand("session.snapshot", {}, "second-command");
    const second = core.flushCheckpoint();
    const failed = expect(first).rejects.toThrow("first write failed");
    reject(new Error("first write failed"));
    pending = Promise.resolve();
    await failed;
    await second;
    expect(snapshots).toHaveLength(2);
    expect(snapshots.at(-1)).toMatchObject({ reset: true });
    expect([...snapshots.at(-1)!.changedRecords.values()].join("\n")).toContain("first-command");
    expect([...snapshots.at(-1)!.changedRecords.values()].join("\n")).toContain("second-command");
    await core.flushCheckpoint();
    expect(snapshots).toHaveLength(2);
  } finally {
    reject?.(new Error("cleanup"));
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it.each(["get_task_context", "paperclip_finish", "paperclip_block"].flatMap(operationId =>
  [false, true].map(callbacksConfigured => ({ operationId, callbacksConfigured })),
))(
  "retains unseen $operationId input without dispatch or reply (callbacks: $callbacksConfigured)",
  async ({ operationId, callbacksConfigured }) => {
    const root = mkdtempSync(resolve(tmpdir(), "runner-cleanup-semantic-intake-"));
    const dispatch = vi.fn(async () => ({ result: "must not dispatch" }));
    const recover = vi.fn(async () => ({ result: "must not recover" }));
    // Keep intake, checkpointing, and cancellation on the actual authenticated
    // Core. Retention must suppress even accidentally configured callbacks.
    const core = new DurablePrpControlPlane({
      stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest,
      semanticInputMode: "retain_only",
      ...(callbacksConfigured ? { onSemanticToolInput: dispatch, recoverSemanticToolInput: recover } : {}),
    });
    let client: AuthenticatedClient | null = null;
    try {
      await core.start();
      client = await authenticate(core, core.issueBootstrapTicket());
      expect(client).not.toBeNull();
      const event = semanticInputEvent();
      const payload = (event.payload as Record<string, unknown>).payload as Record<string, unknown>;
      (payload.semantic_tool as Record<string, unknown>).operationId = operationId;
      sendSecure(client!, event);
      expect(await receiveSecure(client!)).toMatchObject({
        kind: "ack", payload: { ackedSourceSeq: 1 },
      });
      expect(core.store.state.committedEvents).toHaveLength(1);
      expect(core.store.state.committedEvents[0]).toMatchObject({
        eventType: "semantic_tool.input",
        envelope: { payload: { payload: { semantic_tool: { operationId } } } },
      });
      expect(core.semanticToolResultsSettled()).toBe(false);
      expect(core.store.state.commands).toEqual([]);
      await core.recoverPendingSemanticInputs();
      await core.flushCheckpoint();
      expect(core.semanticToolResultsSettled()).toBe(false);
      expect(core.store.state.commands).toEqual([]);
      expect(dispatch).not.toHaveBeenCalled();
      expect(recover).not.toHaveBeenCalled();
      core.queueCommand("turn.stop", { reason: "cleanup" }, "cleanup-stop", true);
      // The next real wire frame must be cancellation, never a synthetic tool
      // reply or a provider-start command that could resume execution.
      expect(await receiveSecure(client!)).toMatchObject({
        kind: "command", payload: { commandId: "cleanup-stop", type: "turn.stop" },
      });
      expect(core.store.state.commands.map(command => command.type)).toEqual(["turn.stop"]);
    } finally {
      client?.socket.destroy();
      await core.stop();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it("rejects unseen semantic input without a dispatcher in the default execution mode", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-missing-semantic-dispatch-"));
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest });
  let client: AuthenticatedClient | null = null;
  try {
    await core.start();
    client = await authenticate(core, core.issueBootstrapTicket());
    expect(client).not.toBeNull();
    sendSecure(client!, semanticInputEvent());
    expect(await receiveSecure(client!)).toBeNull();
    expect(core.store.state.committedEvents).toEqual([]);
    expect(core.store.state.commands).toEqual([]);
  } finally {
    client?.socket.destroy();
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it.each([true, false])("reconciles a saved semantic input only from an authoritative outcome (known=%s)", async known => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-recovered-semantic-"));
  const dispatch = vi.fn(() => new Promise<{ result: unknown }>(() => undefined));
  const options = { stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest };
  const first = new DurablePrpControlPlane({ ...options, onSemanticToolInput: dispatch });
  let recovered: DurablePrpControlPlane | undefined;
  try {
    await first.start();
    const client = (await authenticate(first, first.issueBootstrapTicket()))!;
    sendSecure(client, semanticInputEvent());
    expect((await receiveSecure(client))!.kind).toBe("ack");
    expect(dispatch).toHaveBeenCalledTimes(1);
    await first.stop();
    const recovery = vi.fn(async () => known ? { result: { savedReceipt: "exact-effect" } } : null);
    const redispatch = vi.fn(async () => ({ result: "must not execute again" }));
    recovered = new DurablePrpControlPlane({ ...options, onSemanticToolInput: redispatch,
      recoverSemanticToolInput: recovery });
    await recovered.start();
    const next = (await authenticate(recovered, client.leaseToken!))!;
    await recovered.recoverPendingSemanticInputs();
    expect(recovery).toHaveBeenCalledTimes(1);
    expect(redispatch).not.toHaveBeenCalled();
    if (known) {
      expect(await receiveSecure(next)).toMatchObject({ kind: "command", payload: {
        type: "semantic_tool.result", payload: { result: { savedReceipt: "exact-effect" } },
      } });
    } else {
      expect(recovered.store.state.commands).toHaveLength(0);
      expect(recovered.semanticToolResultsSettled()).toBe(false);
    }
    next.socket.destroy();
  } finally {
    await recovered?.stop();
    await first.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it.each([false, true])("resolves a saved semantic input only once across overlapping recovery calls (owner changed: %s)", async changedOwner => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-saved-semantic-race-"));
  let owner = identity.runId;
  const options = { stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest };
  const original = new DurablePrpControlPlane({ ...options,
    onSemanticToolInput: () => new Promise<{ result: unknown }>(() => undefined) });
  let resolveOutcome!: (value: { result: unknown }) => void;
  const outcome = new Promise<{ result: unknown }>(resolveResult => { resolveOutcome = resolveResult; });
  const recover = vi.fn(async () => outcome);
  let replacement: DurablePrpControlPlane | undefined;
  const pending: Promise<void>[] = [];
  try {
    await original.start();
    const client = (await authenticate(original, original.issueBootstrapTicket()))!;
    sendSecure(client, semanticInputEvent());
    expect((await receiveSecure(client))!.kind).toBe("ack");
    client.socket.destroy();
    await original.stop();
    replacement = new DurablePrpControlPlane({ ...options, get authorityRunId() { return owner; }, recoverSemanticToolInput: recover });
    pending.push(replacement.recoverPendingSemanticInputs());
    await vi.waitFor(() => expect(recover).toHaveBeenCalledOnce());
    pending.push(replacement.recoverPendingSemanticInputs());
    await new Promise<void>(resolveTurn => setImmediate(resolveTurn));
    expect(recover).toHaveBeenCalledOnce();
    if (changedOwner) owner = "replacement-owner";
    resolveOutcome({ result: { receipt: "one-authoritative-outcome" } });
    await Promise.all(pending);
    await replacement.recoverPendingSemanticInputs();
    expect(recover).toHaveBeenCalledOnce();
    expect(replacement.store.state.commands.filter(command => command.type === "semantic_tool.result")).toHaveLength(changedOwner ? 0 : 1);
  } finally {
    resolveOutcome({ result: { receipt: "one-authoritative-outcome" } });
    await Promise.allSettled(pending);
    await replacement?.stop();
    await original.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it.each([false, true])("dispatches a fresh semantic input once when recovery overlaps its checkpoint (saved outcome: %s)", async known => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-fresh-semantic-race-"));
  let releaseWrite!: () => void;
  const writeBarrier = new Promise<void>(resolveWrite => { releaseWrite = resolveWrite; });
  let releaseRecovery!: () => void;
  const recoveryBarrier = new Promise<void>(resolveRecovery => { releaseRecovery = resolveRecovery; });
  let releaseDispatch!: () => void;
  const dispatchBarrier = new Promise<void>(resolveDispatch => { releaseDispatch = resolveDispatch; });
  const recover = vi.fn(async () => { await recoveryBarrier; return known ? { result: "stale recovery outcome" } : null; });
  const dispatch = vi.fn(async () => { await dispatchBarrier; return { result: "original live outcome" }; });
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity, expectedRunnerVersion,
    expectedRunnerDigest, onSemanticToolInput: dispatch, recoverSemanticToolInput: recover });
  let writeHeld = false;
  core.setCheckpointPersistence(async saved => {
    if (JSON.parse(saved.records.get("cursor")!).ackedSourceSeq > 0) { writeHeld = true; await writeBarrier; }
  });
  const pending: Promise<void>[] = [];
  let client: AuthenticatedClient | null = null;
  try {
    await core.start();
    client = (await authenticate(core, core.issueBootstrapTicket()))!;
    sendSecure(client, semanticInputEvent());
    await vi.waitFor(() => expect(writeHeld).toBe(true));
    expect(core.store.state.committedEvents).toHaveLength(0);
    pending.push(core.recoverPendingSemanticInputs());
    await new Promise<void>(resolveTurn => setImmediate(resolveTurn));
    expect(dispatch).not.toHaveBeenCalled(); // The durability barrier still applies.
    releaseWrite();
    expect((await receiveSecure(client))!.kind).toBe("ack");
    releaseRecovery();
    await Promise.all(pending);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(recover).not.toHaveBeenCalled();
    await core.recoverPendingSemanticInputs();
    expect(recover).not.toHaveBeenCalled();
    releaseDispatch();
    expect(await receiveSecure(client)).toMatchObject({ kind: "command", payload: {
      type: "semantic_tool.result", payload: { result: "original live outcome" },
    } });
    expect(core.store.state.commands.filter(command => command.type === "semantic_tool.result")).toHaveLength(1);
  } finally {
    releaseWrite(); releaseRecovery(); releaseDispatch();
    await Promise.allSettled(pending);
    client?.socket.destroy();
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
it.each(["turn.completed", "run.result.proposed", "tool.execution.progressed", "command_result"] as const)(
  "publishes %s to transport readers only after its external checkpoint commits", async mode => {
    for (const rejectWrite of [false, true]) {
      const root = mkdtempSync(resolve(tmpdir(), "runner-published-checkpoint-"));
      const core = new DurablePrpControlPlane({ stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest });
      let release!: () => void;
      const gate = new Promise<void>(resolveGate => { release = resolveGate; });
      let entered = false;
      let hold = false;
      let lastSaved!: DurablePrpCheckpoint;
      core.setCheckpointPersistence(async checkpoint => {
        if (hold) {
          entered = true;
          await gate;
          if (rejectWrite) throw new Error("controlled checkpoint rejection");
        }
        lastSaved = checkpoint;
      });
      let client: AuthenticatedClient | null = null;
      let pump: ReturnType<typeof setInterval> | undefined;
      let polls = 0;
      const observed = vi.fn();
      try {
        await core.start();
        client = (await authenticate(core, core.issueBootstrapTicket()))!;
        core.queueCommand("session.snapshot", {}, "publication-command", true);
        expect(await receiveSecure(client)).toMatchObject({ kind: "command" });
        await core.flushCheckpoint();
        hold = true;
        pump = setInterval(() => {
          polls++;
          const visible = mode === "command_result"
            ? core.getCommand("publication-command")?.status === "completed"
              || core.store.state.commands.some(command => command.commandId === "publication-command" && command.status === "completed")
            : core.store.state.committedEvents.some(event => event.eventType === mode);
          if (visible && observed.mock.calls.length === 0) observed();
        }, 5);
        if (mode === "command_result") {
          sendSecure(client, { protocol: "paperclip.runner", version: 1, kind: "command_result",
            payload: { commandId: "publication-command", commandType: "session.snapshot", controllerSeq: 1,
              status: "completed", result: { snapshot: true } } });
        } else {
          const event = semanticInputEvent();
          const payload = event.payload as Record<string, unknown>;
          payload.eventType = mode;
          payload.priority = mode === "tool.execution.progressed" ? 1 : 0;
          payload.payload = mode === "run.result.proposed" ? {
            schema: "paperclip.run_result.v1", reportedWorkDisposition: "done", summary: "complete",
            completionClaim: { contractRevision: "test-v1", objectiveSatisfied: true, criteria: [], remainingWork: [] },
            evidence: [], verification: [], attentionRequests: [], artifacts: [],
          } : mode === "tool.execution.progressed" ? {
            schema: "paperclip.tool.execution.v1", executionId: "publication-progress", transport: "process", operation: "execute",
            status: "running", output: "working", outputBytes: 7, outputTruncated: false, outputDigest: null,
          } : { status: "completed" };
          expect(validatePrpEvent(payload)).toMatchObject({ ok: true });
          sendSecure(client, event);
        }
        await vi.waitFor(() => expect(entered).toBe(true));
        await vi.waitFor(() => expect(polls).toBeGreaterThan(2));
        expect(observed).not.toHaveBeenCalled();
        release();
        if (rejectWrite) {
          await expect(core.flushCheckpoint()).rejects.toThrow("controlled checkpoint rejection");
          expect(observed).not.toHaveBeenCalled();
          hold = false;
          await core.flushCheckpoint();
        } else await core.flushCheckpoint();
        await vi.waitFor(() => expect(observed).toHaveBeenCalledOnce());
        if (mode === "command_result") {
          expect(JSON.parse(lastSaved.records.get("command:1")!).status).toBe("completed");
        } else expect(lastSaved.records.has("event:1")).toBe(true);
      } finally {
        hold = false;
        release();
        if (pump) clearInterval(pump);
        client?.socket.destroy();
        await core.stop();
        await core.drainPendingConnectionProcessing();
        rmSync(root, { recursive: true, force: true });
      }
    }
  },
);

it.each(["event", "progress", "lifecycle", "lifecycle_priority_one", "usage", "credentials", "newer_command", "command_burst", "command_failure", "authority_conflict", "replacement", "write_failure", "usage_write_failure", "drain", "usage_drain", "semantic_replacement"] as const)(
  "keeps HTTP responsive during a durable event write and preserves %s", async (mode) => {
    if (mode === "command_failure" && process.platform === "win32") return;
    const root = mkdtempSync(resolve(tmpdir(), "runner-event-io-"));
    const dispatch = vi.fn(async () => {
      expect(JSON.parse(readFileSync(resolve(root, "control-plane-state.json"), "utf8")).ackedSourceSeq).toBe(1);
      return { result: { ok: true } };
    });
    const effects = new Set<string>();
    const commit = vi.fn(async (event: { sourceEventId: string }) => { effects.add(event.sourceEventId); });
    const core = new DurablePrpControlPlane({ stateDirectory: root, identity,
      expectedRunnerVersion, expectedRunnerDigest, onCommittedEvent: commit, onSemanticToolInput: dispatch });
    const http = createServer((_req, res) => res.end("responsive"));
    let release!: () => void;
    const barrier = new Promise<void>(resolveWrite => { release = resolveWrite; });
    const originalOpen = fsPromises.open;
    let staged = false;
    let stagedWrites = 0;
    let holdFirst = true;
    let client: AuthenticatedClient | null = null;
    let replacement: AuthenticatedClient | null = null;
    let restoreCommandSync = () => {};
    const open = vi.spyOn(fsPromises, "open").mockImplementation(async (...args) => {
      const file = await originalOpen(...args);
      if (String(args[0]).includes(".control-plane-state.json.")) stagedWrites++;
      if (holdFirst && String(args[0]).includes(".control-plane-state.json.")) {
        holdFirst = false;
        const sync = file.sync.bind(file);
        file.sync = async () => {
          staged = true;
          await barrier;
          if (mode === "write_failure" || mode === "usage_write_failure") throw new Error("controlled disk failure");
          await sync();
        };
      }
      return file;
    });
    try {
      await core.start();
      await new Promise<void>(resolveListen => http.listen(0, "127.0.0.1", resolveListen));
      client = (await authenticate(core, core.issueBootstrapTicket()))!;
      const event = semanticInputEvent();
      const payload = event.payload as Record<string, unknown>;
      if (mode !== "semantic_replacement") {
        // Modes exercising the held durable-write path need a checkpointed
        // event: streamed events commit without a staged write, so only
        // "event"/"usage" mode families keep streaming payloads.
        payload.eventType = "tool.execution.progressed";
        payload.priority = 1;
        payload.payload = { schema: "paperclip.tool.execution.v1", executionId: "progress-1",
          transport: "process", operation: "execute", status: "running", output: "working",
          outputBytes: 7, outputTruncated: false, outputDigest: null };
        if (mode === "event") {
          payload.eventType = "item.delta";
          payload.priority = 2;
          payload.payload = { delta: "output while the volume is slow" };
        } else if (mode === "lifecycle" || mode === "lifecycle_priority_one") {
          payload.eventType = "turn.completed";
          // Direct TypeScript producers can label turn.completed as P1.
          payload.priority = mode === "lifecycle_priority_one" ? 1 : 0;
          payload.payload = { status: "completed" };
        } else if (mode === "usage" || mode === "usage_drain" || mode === "usage_write_failure") {
          payload.eventType = "usage.reported";
          payload.priority = 1;
          payload.payload = { inputTokens: 100, outputTokens: 20 };
        } else if (mode === "credentials") {
          payload.eventType = "auth.credentials.updated";
          payload.priority = 0;
          payload.payload = { schema: "paperclip.auth.credentials.updated.v1", provider: "codex",
            bindingId: "harness-auth", revision: 1, detection: "credential_store" };
        }
      }
      expect(validatePrpEvent(payload)).toMatchObject({ ok: true });
      sendSecure(client, event);
      await vi.waitFor(() => expect(staged || dispatch.mock.calls.length > 0 || core.store.state.ackedSourceSeq > 0).toBe(true));
      if (mode === "semantic_replacement") {
        replacement = (await authenticate(core, client.leaseToken!))!;
        release();
        await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(1));
        await vi.waitFor(() => expect(core.store.state.commands.some(command => command.type === "semantic_tool.result")).toBe(true));
        return;
      }
      if (payload.priority !== 0 && (payload.eventType === "item.delta" || payload.eventType === "usage.reported")) {
        // Streaming events commit in memory without a staged write: no fsync
        // barrier is held and readers see the event immediately. The state
        // file only carries them after the next durable write.
        expect(staged).toBe(false);
        expect(core.store.state.ackedSourceSeq).toBe(1);
        expect(core.store.state.committedEvents).toHaveLength(1);
        expect(JSON.parse(readFileSync(core.store.path, "utf8")).ackedSourceSeq).toBe(0);
        const address = http.address() as { port: number };
        expect(await (await fetch(`http://127.0.0.1:${address.port}`)).text()).toBe("responsive");
        expect(await receiveSecure(client)).toMatchObject({ kind: "ack", payload: { ackedSourceSeq: 1 } });
        release();
        if (mode === "usage_write_failure") {
          // The streamed event never armed a staged write; the next durable
          // write (the command journal's synchronous path) is where a disk
          // failure can surface.
          const originalSync = nodeFs.fsyncSync;
          const failFileSync = vi.spyOn(nodeFs, "fsyncSync").mockImplementation(fd => {
            if (!nodeFs.fstatSync(fd).isDirectory()) throw new Error("controlled disk failure");
            originalSync(fd);
          });
          syncBuiltinESMExports();
          restoreCommandSync = () => { failFileSync.mockRestore(); syncBuiltinESMExports(); };
          expect(() => core.queueCommand("session.snapshot", {}, "command_after_stream")).toThrow("controlled disk failure");
          expect(() => core.queueCommand("session.snapshot")).toThrow("indeterminate");
        } else if (mode === "usage_drain") {
          // Retirement joins admitted work and persists the memory-only
          // streamed event for the successor controller.
          await core.stop();
          expect(await receiveSecure(client)).toBeNull();
          await core.drainPendingConnectionProcessing();
          expect(JSON.parse(readFileSync(core.store.path, "utf8")).ackedSourceSeq).toBe(1);
          const restored = new DurablePrpControlPlane({ stateDirectory: root, identity,
            expectedRunnerVersion, expectedRunnerDigest, onCommittedEvent: commit });
          expect(restored.store.state.ackedSourceSeq).toBe(1);
          expect(restored.store.state.committedEvents).toHaveLength(1);
          await restored.start();
          try {
            replacement = (await authenticate(restored, client.leaseToken!))!;
            sendSecure(replacement, event);
            expect(await receiveSecure(replacement)).toMatchObject({ kind: "ack", payload: { ackedSourceSeq: 1 } });
            expect(commit).toHaveBeenCalledTimes(2);
            expect(effects.size).toBe(1);
          } finally {
            replacement?.socket.destroy();
            await restored.stop();
            await restored.drainPendingConnectionProcessing();
          }
        } else {
          core.queueCommand("session.snapshot", {}, "command_after_stream");
          expect(JSON.parse(readFileSync(core.store.path, "utf8")).ackedSourceSeq).toBe(1);
        }
        return;
      }
      if (mode === "lifecycle" || mode === "lifecycle_priority_one" || mode === "credentials") {
        expect(staged).toBe(false);
        expect(JSON.parse(readFileSync(core.store.path, "utf8")).ackedSourceSeq).toBe(1);
        expect(await receiveSecure(client)).toMatchObject({ kind: "ack", payload: { ackedSourceSeq: 1 } });
        return;
      }
      // The actual socket request completes while the real file's fsync is held.
      const address = http.address() as { port: number };
      expect(await (await fetch(`http://127.0.0.1:${address.port}`)).text()).toBe("responsive");
      expect(JSON.parse(readFileSync(core.store.path, "utf8")).ackedSourceSeq).toBe(0);
      // Lifecycle readers and replacement handshakes must not observe an event
      // whose snapshot is still waiting for its first durable write.
      expect(core.store.state.ackedSourceSeq).toBe(0);
      expect(core.store.state.committedEvents).toEqual([]);
      if (mode === "newer_command" || mode === "command_burst") {
        core.queueCommand("session.snapshot", {}, "command_during_event");
        if (mode === "command_burst") core.queueCommand("session.snapshot", {}, "second_command_during_event");
        const saved = JSON.parse(readFileSync(core.store.path, "utf8"));
        // The command's existing durable write can also publish the pending
        // event. It must not need another full staged write afterward.
        expect(saved.ackedSourceSeq).toBe(1);
        expect(core.store.state.ackedSourceSeq).toBe(1);
        expect(saved.commands.some((command: { commandId: string }) => command.commandId === "command_during_event")).toBe(true);
      }
      if (mode === "command_failure") {
        const originalSync = nodeFs.fsyncSync;
        const failDirectorySync = vi.spyOn(nodeFs, "fsyncSync").mockImplementation(fd => {
          if (nodeFs.fstatSync(fd).isDirectory()) throw new Error("controlled directory sync failure");
          originalSync(fd);
        });
        syncBuiltinESMExports();
        restoreCommandSync = () => { failDirectorySync.mockRestore(); syncBuiltinESMExports(); };
        expect(() => core.queueCommand("session.snapshot", {}, "failed_command_during_event")).toThrow("controlled directory sync failure");
        expect(JSON.parse(readFileSync(core.store.path, "utf8")).ackedSourceSeq).toBe(1);
        expect(core.store.state.ackedSourceSeq).toBe(0);
        expect(() => core.queueCommand("session.snapshot")).toThrow("indeterminate");
      }
      if (mode === "authority_conflict") {
        (core.store as WritableCoreStore).commit(structuredClone(core.store.state));
        core.queueCommand("session.snapshot", {}, "command_after_authority");
        expect(JSON.parse(readFileSync(core.store.path, "utf8")).ackedSourceSeq).toBe(0);
        expect(core.store.state.ackedSourceSeq).toBe(0);
      }
      let drained = false;
      const retirement = mode === "drain" || mode === "usage_drain" ? (async () => {
        await core.stop();
        await core.drainPendingConnectionProcessing();
        drained = true;
      })() : null;
      if (retirement) {
        await new Promise<void>(resolveTurn => setImmediate(resolveTurn));
        expect(drained).toBe(false);
      }
      if (mode === "replacement") {
        replacement = (await authenticate(core, client.leaseToken!))!;
        expect(replacement.welcome.payload).toMatchObject({ ackedSourceSeq: 0 });
        sendSecure(replacement, event);
        expect(await receiveSecure(replacement)).toMatchObject({ kind: "ack", payload: { ackedSourceSeq: 1 } });
        const second = structuredClone(event);
        const next = second.payload as Record<string, unknown>;
        next.sourceSeq = 2;
        next.sourceEventId = "output-event-2";
        sendSecure(replacement, second);
        expect(await receiveSecure(replacement)).toMatchObject({ kind: "ack", payload: { ackedSourceSeq: 2 } });
      }
      release();
      if (retirement) {
        expect(await receiveSecure(client)).toBeNull();
        await retirement;
        expect(drained).toBe(true);
      } else if (mode === "authority_conflict") {
        expect(await receiveSecure(client)).toBeNull();
        expect(stagedWrites).toBe(1);
      } else if (mode === "write_failure" || mode === "usage_write_failure" || mode === "command_failure") {
        expect(await receiveSecure(client)).toBeNull();
        expect(() => core.queueCommand("session.snapshot")).toThrow("indeterminate");
      } else if (mode !== "replacement") {
        expect(await receiveSecure(client)).toMatchObject({ kind: "ack", payload: { ackedSourceSeq: 1 } });
      }
      await core.stop();
      await core.drainPendingConnectionProcessing();
      const restored = new DurablePrpControlPlane({ stateDirectory: root, identity,
        expectedRunnerVersion, expectedRunnerDigest, onCommittedEvent: commit });
      const expectedEvents = mode === "replacement" ? 2 : mode === "write_failure" || mode === "usage_write_failure" || mode === "authority_conflict" ? 0 : 1;
      expect(restored.store.state.ackedSourceSeq).toBe(expectedEvents);
      expect(restored.store.state.committedEvents).toHaveLength(expectedEvents);
      if (mode === "newer_command" || mode === "command_burst") {
        expect(restored.store.state.commands.some(command => command.commandId === "command_during_event")).toBe(true);
        expect(commit).toHaveBeenCalledTimes(1);
        expect(stagedWrites).toBe(1);
        expect(restored.store.state.committedEvents[0].deliveryCount).toBe(1);
        if (mode === "command_burst") {
          expect(restored.store.state.commands.some(command => command.commandId === "second_command_during_event")).toBe(true);
        }
      }
      if (mode === "replacement") {
        expect(commit).toHaveBeenCalledTimes(3);
        expect(effects.size).toBe(2);
      }
      if (mode === "command_failure") {
        expect(restored.store.state.commands.some(command => command.commandId === "failed_command_during_event")).toBe(true);
        expect(stagedWrites).toBe(1);
      }
      if (mode === "drain" || mode === "usage_drain" || mode === "authority_conflict") {
        await restored.start();
        try {
          replacement = (await authenticate(restored, client.leaseToken!))!;
          sendSecure(replacement, event);
          expect(await receiveSecure(replacement)).toMatchObject({ kind: "ack", payload: { ackedSourceSeq: 1 } });
          expect(commit).toHaveBeenCalledTimes(2);
          expect(effects.size).toBe(1);
        } finally {
          replacement?.socket.destroy();
          await restored.stop();
          await restored.drainPendingConnectionProcessing();
        }
      }
      expect(nodeFs.readdirSync(root).filter(name => name.endsWith(".tmp"))).toEqual([]);
    } finally {
      release();
      restoreCommandSync();
      open.mockRestore();
      client?.socket.destroy();
      replacement?.socket.destroy();
      await core.stop();
      await core.drainPendingConnectionProcessing();
      await new Promise<void>(resolveClose => http.close(() => resolveClose()));
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it("commits credential updates before ACK and preserves replay identity", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-credential-update-"));
  let release!: () => void;
  const barrier = new Promise<void>(resolveCommit => { release = resolveCommit; });
  const commits = vi.fn(async () => barrier);
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity,
    expectedRunnerVersion, expectedRunnerDigest, onCommittedEvent: commits });
  try {
    await core.start();
    const client = (await authenticate(core, core.issueBootstrapTicket()))!;
    const frame = semanticInputEvent();
    const event = frame.payload as Record<string, unknown>;
    event.sourceEventId = "credential-update-1";
    event.eventType = "auth.credentials.updated";
    event.payload = { schema: "paperclip.auth.credentials.updated.v1", provider: "codex",
      bindingId: "harness-auth", revision: 1, detection: "credential_store" };
    sendSecure(client, frame);
    await vi.waitFor(() => expect(commits).toHaveBeenCalledTimes(1));
    expect(core.store.state.ackedSourceSeq).toBe(0);
    release();
    const ack = (await receiveSecure(client))!;
    expect(ack.kind).toBe("ack");
    expect(core.store.state.ackedSourceSeq).toBe(1);
    expect(commits).toHaveBeenCalledWith(expect.objectContaining({
      eventType: "auth.credentials.updated", payload: event.payload,
    }));
    sendSecure(client, frame);
    expect((await receiveSecure(client))!.kind).toBe("ack");
    expect(core.store.state.committedEvents).toHaveLength(1);
    expect(core.store.state.committedEvents[0].deliveryCount).toBe(2);
    expect(core.store.state.committedEvents[0].logicalEffectCount).toBe(1);
    client.socket.destroy();
  } finally {
    release();
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it("probes the local integrity latch only with an idle authenticated owner", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-idle-integrity-"));
  let release!: () => void;
  const barrier = new Promise<void>(resolveCommit => { release = resolveCommit; });
  const fault = new NativeSessionProtocolIntegrityError("source_event_replay_conflict");
  const commits = vi.fn(async () => {
    await barrier;
    throw fault;
  });
  const onProtocolIntegrityError = vi.fn();
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity,
    expectedRunnerVersion, expectedRunnerDigest, onCommittedEvent: commits, onProtocolIntegrityError });
  const envelope = semanticInputEvent(1);
  const event = envelope.payload as Record<string, unknown>;
  event.sourceEventId = "idle-integrity-1";
  event.eventType = "auth.credentials.updated";
  event.payload = { schema: "paperclip.auth.credentials.updated.v1", provider: "codex",
    bindingId: "harness-auth", revision: 1, detection: "credential_store" };
  try {
    expect(core.checkProtocolIntegrityIfIdle()).toBe(false);
    await core.start();
    const client = (await authenticate(core, core.issueBootstrapTicket()))!;
    await vi.waitFor(() => expect(core.checkProtocolIntegrityIfIdle()).toBe(true));
    sendSecure(client, envelope);
    await vi.waitFor(() => expect(commits).toHaveBeenCalledOnce());
    expect(core.checkProtocolIntegrityIfIdle()).toBe(false);
    release();
    await vi.waitFor(() => expect(onProtocolIntegrityError).toHaveBeenCalledWith(fault));
    expect(() => core.checkProtocolIntegrityIfIdle()).toThrow(fault);
    expect(core.store.state.commands).toHaveLength(0);
  } finally {
    release();
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it.each(["success", "integrity_failure"] as const)("ignores a replaced connection's late credential commit %s", async outcome => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-credential-reconnect-"));
  let release!: () => void;
  const barrier = new Promise<void>(resolveCommit => { release = resolveCommit; });
  let first = true;
  const commits = vi.fn(async () => {
    if (!first) return;
    first = false;
    await barrier;
    if (outcome === "integrity_failure") throw new NativeSessionProtocolIntegrityError("source_event_replay_conflict");
  });
  const onProtocolIntegrityError = vi.fn();
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity,
    expectedRunnerVersion, expectedRunnerDigest, onCommittedEvent: commits, onProtocolIntegrityError });
  const frame = (seq: number) => {
    const envelope = semanticInputEvent(seq);
    const event = envelope.payload as Record<string, unknown>;
    event.sourceEventId = `credential-reconnect-${seq}`;
    event.eventType = "auth.credentials.updated";
    event.payload = { schema: "paperclip.auth.credentials.updated.v1", provider: "codex",
      bindingId: "harness-auth", revision: seq, detection: "credential_store" };
    return envelope;
  };
  try {
    await core.start();
    const old = (await authenticate(core, core.issueBootstrapTicket()))!;
    sendSecure(old, frame(1));
    await vi.waitFor(() => expect(commits).toHaveBeenCalledTimes(1));
    const replacement = (await authenticate(core, old.leaseToken!))!;
    for (const seq of [1, 2]) {
      sendSecure(replacement, frame(seq));
      expect(await receiveSecure(replacement)).toMatchObject({ kind: "ack", payload: { ackedSourceSeq: seq } });
    }
    release();
    await new Promise<void>(resolveTurn => setImmediate(resolveTurn));
    expect(core.store.state.ackedSourceSeq).toBe(2);
    expect(core.store.state.committedEvents.map(event => event.sourceSeq)).toEqual([1, 2]);
    expect(onProtocolIntegrityError).not.toHaveBeenCalled();
    sendSecure(replacement, frame(3));
    expect(await receiveSecure(replacement)).toMatchObject({ kind: "ack", payload: { ackedSourceSeq: 3 } });
    const saved = JSON.parse(readFileSync(core.store.path, "utf8"));
    expect(saved.ackedSourceSeq).toBe(3);
    expect(saved.committedEvents.map((event: { sourceSeq: number }) => event.sourceSeq)).toEqual([1, 2, 3]);
    replacement.socket.destroy();
  } finally {
    release();
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it("fails closed with the schema issue when the runner keeps redelivering an invalid event (restart chaos t01)", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-event-schema-stall-"));
  const commits = vi.fn(async () => undefined);
  const onProtocolIntegrityError = vi.fn();
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity,
    expectedRunnerVersion, expectedRunnerDigest, onCommittedEvent: commits, onProtocolIntegrityError });
  const envelope = semanticInputEvent(1);
  const event = envelope.payload as Record<string, unknown>;
  event.sourceEventId = "invalid-write-target-1";
  event.eventType = "auth.credentials.updated";
  event.payload = { schema: "paperclip.auth.credentials.updated.v1", provider: "codex",
    bindingId: "harness-auth", revision: 1, detection: "credential_store" };
  delete event.schemaVersion;
  event.priority = 7;
  const now = vi.spyOn(Date, "now");
  let clock = 1_000_000;
  now.mockImplementation(() => clock);
  try {
    await core.start();
    let lease: string | null = null;
    for (let attempt = 1; attempt <= 20; attempt += 1) {
      const client: AuthenticatedClient = (await authenticate(core, lease ?? core.issueBootstrapTicket()))!;
      lease = client.leaseToken ?? lease;
      sendSecure(client, envelope);
      await vi.waitFor(() => expect(client.socket.destroyed || client.socket.readyState === "closed"
        || onProtocolIntegrityError.mock.calls.length > 0).toBe(true));
      clock += 3_000;
      client.socket.destroy();
    }
    expect(commits).not.toHaveBeenCalled();
    expect(onProtocolIntegrityError).toHaveBeenCalledOnce();
    const failure = onProtocolIntegrityError.mock.calls[0]![0] as { reason: string; detail: string };
    expect(failure.reason).toBe("runner_event_commit_stalled");
    expect(failure.detail).toMatch(/^event_schema_invalid:\/\S* at source seq 1$/);
  } finally {
    now.mockRestore();
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it("fails closed at once when the journal cannot record a runner event", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-event-journal-failure-"));
  const onProtocolIntegrityError = vi.fn();
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity,
    expectedRunnerVersion, expectedRunnerDigest, onCommittedEvent: vi.fn(async () => undefined), onProtocolIntegrityError });
  const envelope = semanticInputEvent(1);
  const event = envelope.payload as Record<string, unknown>;
  event.sourceEventId = "journal-failure-1";
  event.eventType = "auth.credentials.updated";
  event.payload = { schema: "paperclip.auth.credentials.updated.v1", provider: "codex",
    bindingId: "harness-auth", revision: 1, detection: "credential_store" };
  try {
    await core.start();
    const client: AuthenticatedClient = (await authenticate(core, core.issueBootstrapTicket()))!;
    const journal = core.store as unknown as { commit: (...args: unknown[]) => void; commitEvent: (...args: unknown[]) => Promise<boolean> };
    const diskFull = Object.assign(new Error("no space on /private/disk"), { code: "ENOSPC" });
    vi.spyOn(journal, "commit").mockImplementation(() => { throw diskFull; });
    vi.spyOn(journal, "commitEvent").mockRejectedValue(diskFull);
    sendSecure(client, envelope);
    await vi.waitFor(() => expect(onProtocolIntegrityError).toHaveBeenCalledOnce());
    const failure = onProtocolIntegrityError.mock.calls[0]![0] as Error & { reason: string; detail: string };
    expect(failure).toMatchObject({ reason: "runner_event_commit_stalled", detail: "journal_write_failed:ENOSPC at source seq 1" });
    expect(failure.message).not.toContain("/private/disk");
    client.socket.destroy();
  } finally {
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it("fails closed when checkpoint storage keeps failing before a reconnect authenticates", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-checkpoint-stall-"));
  const onProtocolIntegrityError = vi.fn();
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity,
    expectedRunnerVersion, expectedRunnerDigest, onCommittedEvent: vi.fn(async () => undefined), onProtocolIntegrityError });
  let checkpointUp = true;
  core.setCheckpointPersistence(async () => {
    if (!checkpointUp) throw Object.assign(new Error("connect to private-db-host refused"), { code: "ECONNREFUSED" });
  });
  const now = vi.spyOn(Date, "now");
  let clock = 1_000_000;
  now.mockImplementation(() => clock);
  try {
    await core.start();
    const tickets = Array.from({ length: 20 }, () => core.issueBootstrapTicket(60_000));
    await core.flushCheckpoint();
    checkpointUp = false;
    for (const ticket of tickets) {
      const client = await authenticate(core, ticket);
      client?.socket.destroy();
      clock += 3_000;
      if (onProtocolIntegrityError.mock.calls.length > 0) break;
    }
    expect(onProtocolIntegrityError).toHaveBeenCalledOnce();
    const failure = onProtocolIntegrityError.mock.calls[0]![0] as Error & { reason: string; detail: string };
    expect(failure.reason).toBe("runner_event_commit_stalled");
    expect(failure.detail).toMatch(/^checkpoint_flush_failed:ECONNREFUSED at source seq 1$/);
    expect(failure.message).not.toContain("private-db-host");
  } finally {
    now.mockRestore();
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it.each([
  { code: "native_runner_checkpoint_owner_lost" },
  { code: "native_runner_checkpoint_retired" },
])("closes the connection without escalating $code into runner_event_commit_stalled", async ({ code }) => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-checkpoint-owner-lost-"));
  const onProtocolIntegrityError = vi.fn();
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity,
    expectedRunnerVersion, expectedRunnerDigest, onCommittedEvent: vi.fn(async () => undefined), onProtocolIntegrityError });
  let checkpointOwned = true;
  core.setCheckpointPersistence(async () => {
    if (!checkpointOwned) throw Object.assign(new Error(code), { code });
  });
  const now = vi.spyOn(Date, "now");
  let clock = 1_000_000;
  now.mockImplementation(() => clock);
  try {
    await core.start();
    const tickets = Array.from({ length: 25 }, () => core.issueBootstrapTicket(60_000));
    await core.flushCheckpoint();
    checkpointOwned = false;
    for (const ticket of tickets) {
      const client = await authenticate(core, ticket);
      await vi.waitFor(() => expect(core.activeRunnerConnectionCount()).toBe(0));
      client?.socket.destroy();
      clock += 2_400;
    }
    expect(onProtocolIntegrityError).not.toHaveBeenCalled();
  } finally {
    now.mockRestore();
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it.each([
  { code: "native_runner_checkpoint_owner_lost" as const },
  { code: "native_runner_checkpoint_retired" as const },
])("closes the connection without counting $code toward event commit stall during post-commit event flush", async ({ code }) => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-event-checkpoint-owner-lost-"));
  const onProtocolIntegrityError = vi.fn();
  const commits = vi.fn(async () => undefined);
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity,
    expectedRunnerVersion, expectedRunnerDigest, onCommittedEvent: commits, onProtocolIntegrityError });
  let mode: "ok" | "ownership_lost" | "storage_error" = "ok";
  let ownershipLostHits = 0;
  core.setCheckpointPersistence(async () => {
    if (mode === "ownership_lost") {
      ownershipLostHits += 1;
      throw Object.assign(new Error(code), { code });
    }
    if (mode === "storage_error") {
      throw Object.assign(new Error("connect refused"), { code: "ECONNREFUSED" });
    }
  });
  const envelope = semanticInputEvent(1);
  const event = envelope.payload as Record<string, unknown>;
  event.sourceEventId = `event-flush-${code}-1`;
  event.eventType = "auth.credentials.updated";
  event.payload = { schema: "paperclip.auth.credentials.updated.v1", provider: "codex",
    bindingId: "harness-auth", revision: 1, detection: "credential_store" };
  const now = vi.spyOn(Date, "now");
  let clock = 1_000_000;
  now.mockImplementation(() => clock);
  try {
    await core.start();
    const tickets = Array.from({ length: 21 }, () => core.issueBootstrapTicket(60_000));
    await core.flushCheckpoint();

    // Authenticate cleanly, then fail the post-commit event checkpoint flush with ownership loss.
    const firstClient = (await authenticate(core, tickets[0]!))!;
    expect(firstClient).not.toBeNull();
    mode = "ownership_lost";
    sendSecure(firstClient, envelope);
    await vi.waitFor(() => expect(ownershipLostHits).toBe(1));
    await vi.waitFor(() => expect(core.activeRunnerConnectionCount()).toBe(0));
    firstClient.socket.destroy();
    expect(onProtocolIntegrityError).not.toHaveBeenCalled();

    // 19 subsequent storage errors across >45s must not trip the 20-failure threshold,
    // proving the post-commit event flush ownership loss was not counted toward stall.
    mode = "storage_error";
    for (let attempt = 1; attempt <= 19; attempt += 1) {
      clock += 2_600;
      const client = await authenticate(core, tickets[attempt]!);
      await vi.waitFor(() => expect(core.activeRunnerConnectionCount()).toBe(0));
      client?.socket.destroy();
    }
    expect(onProtocolIntegrityError).not.toHaveBeenCalled();

    // The 20th storage error trips the stall threshold with its bounded cause.
    clock += 2_600;
    const finalClient = await authenticate(core, tickets[20]!);
    finalClient?.socket.destroy();
    await vi.waitFor(() => expect(onProtocolIntegrityError).toHaveBeenCalledOnce());
    expect(onProtocolIntegrityError.mock.calls[0]![0]).toMatchObject({
      reason: "runner_event_commit_stalled",
      detail: "checkpoint_flush_failed:ECONNREFUSED at source seq 2",
    });
  } finally {
    now.mockRestore();
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it("still fails closed with bounded cause code on repeated native_runner_checkpoint_binding_mismatch", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-checkpoint-binding-mismatch-"));
  const onProtocolIntegrityError = vi.fn();
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity,
    expectedRunnerVersion, expectedRunnerDigest, onCommittedEvent: vi.fn(async () => undefined), onProtocolIntegrityError });
  let mismatch = false;
  core.setCheckpointPersistence(async () => {
    if (mismatch) {
      throw Object.assign(new Error("native_runner_checkpoint_binding_mismatch"), {
        code: "native_runner_checkpoint_binding_mismatch",
      });
    }
  });
  const now = vi.spyOn(Date, "now");
  let clock = 1_000_000;
  now.mockImplementation(() => clock);
  try {
    await core.start();
    const tickets = Array.from({ length: 20 }, () => core.issueBootstrapTicket(60_000));
    await core.flushCheckpoint();
    mismatch = true;
    for (const ticket of tickets) {
      const client = await authenticate(core, ticket);
      client?.socket.destroy();
      clock += 3_000;
      if (onProtocolIntegrityError.mock.calls.length > 0) break;
    }
    expect(onProtocolIntegrityError).toHaveBeenCalledOnce();
    const failure = onProtocolIntegrityError.mock.calls[0]![0] as Error & { reason: string; detail: string };
    expect(failure.reason).toBe("runner_event_commit_stalled");
    expect(failure.detail).toBe("checkpoint_flush_failed:native_runner_checkpoint_binding_mismatch at source seq 1");
  } finally {
    now.mockRestore();
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it.each([
  { label: "an out-of-order event", seq: 5, failCommit: false, stepMs: 3_000, failsClosed: true,
    detail: "event_sequence_mismatch at source seq 5" },
  { label: "20 failures inside 45 s", seq: 1, failCommit: true, stepMs: 1_000, failsClosed: false, detail: null },
])("bounds commit-stall reconnects for $label", async ({ seq, failCommit, stepMs, failsClosed, detail }) => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-event-stall-bound-"));
  const commits = vi.fn(async () => {
    if (failCommit) throw Object.assign(new Error("transient"), { code: "ECONNRESET" });
  });
  const onProtocolIntegrityError = vi.fn();
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity,
    expectedRunnerVersion, expectedRunnerDigest, onCommittedEvent: commits, onProtocolIntegrityError });
  const envelope = semanticInputEvent(seq);
  const event = envelope.payload as Record<string, unknown>;
  event.sourceEventId = `stall-bound-${seq}`;
  event.eventType = "auth.credentials.updated";
  event.payload = { schema: "paperclip.auth.credentials.updated.v1", provider: "codex",
    bindingId: "harness-auth", revision: 1, detection: "credential_store" };
  const now = vi.spyOn(Date, "now");
  let clock = 1_000_000;
  now.mockImplementation(() => clock);
  try {
    await core.start();
    let lease: string | null = null;
    for (let attempt = 1; attempt <= 20; attempt += 1) {
      const client: AuthenticatedClient = (await authenticate(core, lease ?? core.issueBootstrapTicket()))!;
      lease = client.leaseToken ?? lease;
      sendSecure(client, envelope);
      if (failCommit) await vi.waitFor(() => expect(commits).toHaveBeenCalledTimes(attempt));
      await new Promise<void>(resolveTurn => setTimeout(resolveTurn, 20));
      clock += stepMs;
      client.socket.destroy();
    }
    if (failsClosed) {
      expect(onProtocolIntegrityError).toHaveBeenCalledOnce();
      expect(onProtocolIntegrityError.mock.calls[0]![0]).toMatchObject({ reason: "runner_event_commit_stalled", detail });
    } else {
      expect(onProtocolIntegrityError).not.toHaveBeenCalled();
    }
  } finally {
    now.mockRestore();
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it.each([
  { label: "a direct error code", failure: Object.assign(new Error("private-host-fixture"), { code: "ECONNRESET" }), code: "ECONNRESET" },
  { label: "a wrapped database error", failure: new Error("private SQL and parameters", { cause: Object.assign(new Error("private-host-fixture"), { code: "40001" }) }), code: "40001" },
  { label: "a wrapped transport error", failure: new Error("private query", { cause: new Error("private SQL", { cause: Object.assign(new Error("private-host-fixture"), { code: "ECONNRESET" }) }) }), code: "ECONNRESET" },
  { label: "a cyclic cause", failure: (() => { const error = new Error("private query"); error.cause = error; return error; })(), code: "Error" },
  { label: "an unsafe nested code", failure: new Error("private query", { cause: Object.assign(new Error("private-host-fixture"), { code: "private SQL with spaces" }) }), code: "Error" },
  { label: "an outer code before a nested code", failure: Object.assign(new Error("private query", { cause: Object.assign(new Error("private-host-fixture"), { code: "40001" }) }), { code: "OUTER_FAILURE" }), code: "OUTER_FAILURE" },
  { label: "a cause beyond the depth limit", failure: new Error("private query", { cause: new Error("private query", { cause: new Error("private query", { cause: new Error("private query", { cause: Object.assign(new Error("private-host-fixture"), { code: "40001" }) }) }) }) }), code: "Error" },
])("fails closed with $label when runner events keep failing to commit without progress", async ({ failure: callbackFailure, code }) => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-event-delivery-stall-"));
  const commits = vi.fn(async () => {
    throw callbackFailure;
  });
  const onProtocolIntegrityError = vi.fn();
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity,
    expectedRunnerVersion, expectedRunnerDigest, onCommittedEvent: commits, onProtocolIntegrityError });
  const envelope = semanticInputEvent(1);
  const event = envelope.payload as Record<string, unknown>;
  event.sourceEventId = "stalled-delivery-1";
  event.eventType = "auth.credentials.updated";
  event.payload = { schema: "paperclip.auth.credentials.updated.v1", provider: "codex",
    bindingId: "harness-auth", revision: 1, detection: "credential_store" };
  const now = vi.spyOn(Date, "now");
  let clock = 1_000_000;
  now.mockImplementation(() => clock);
  try {
    await core.start();
    let lease: string | null = null;
    for (let attempt = 1; attempt <= 20; attempt += 1) {
      const client: AuthenticatedClient = (await authenticate(core, lease ?? core.issueBootstrapTicket()))!;
      lease = client.leaseToken ?? lease;
      sendSecure(client, envelope);
      await vi.waitFor(() => expect(commits).toHaveBeenCalledTimes(attempt));
      await new Promise<void>(resolveTurn => setImmediate(resolveTurn));
      if (attempt < 20) expect(onProtocolIntegrityError).not.toHaveBeenCalled();
      clock += 3_000;
      client.socket.destroy();
    }
    expect(onProtocolIntegrityError).toHaveBeenCalledOnce();
    const failure = onProtocolIntegrityError.mock.calls[0]![0] as Error;
    expect(failure).toMatchObject({ reason: "runner_event_commit_stalled", detail: `${code} at source seq 1` });
    expect(core.store.state.ackedSourceSeq).toBe(0);
    expect(core.store.state.committedEvents).toHaveLength(0);
    expect(failure.message).toContain("runner_event_commit_stalled");
    expect(failure.message).not.toContain("private-host-fixture");
    expect(failure.message).not.toContain("private query");
    expect(failure.message).not.toContain("private SQL");
  } finally {
    now.mockRestore();
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

function renewalRequest(client: AuthenticatedClient, expiresAt: number): Record<string, unknown> {
  return {
    protocol: "paperclip.runner", version: client.welcome.version,
    kind: "lease_renew", ...identity,
    connectionId: client.welcome.connectionId,
    connectionLeaseId: client.welcome.connectionLeaseId,
    payload: {
      connectionLeaseExpiresAtUnixMs: expiresAt,
      connectionLeaseRevocationEpoch: (client.welcome.payload as Record<string, unknown>).connectionLeaseRevocationEpoch,
    },
  };
}

it("renews one authenticated connection for three weeks without replacing its authority", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-lease-renewal-"));
  let now = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  const ttl = 6 * 60 * 60 * 1_000;
  const core = new DurablePrpControlPlane({
    stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest,
    connectionLeaseTtlMs: ttl,
  });
  try {
    await core.start();
    const client = (await authenticate(core, core.issueBootstrapTicket()))!;
    let expiry = Number((client.welcome.payload as Record<string, unknown>).connectionLeaseExpiresAtUnixMs);
    const leaseId = client.welcome.connectionLeaseId;
    for (let hour = 0; hour < 21 * 24; hour += 3) {
      now += ttl / 2;
      const request = renewalRequest(client, expiry);
      sendSecure(client, request);
      const reply = (await receiveSecure(client))!;
      expect(reply.kind).toBe("lease_renewed");
      expect(reply.connectionLeaseId).toBe(leaseId);
      expect(reply.connectionId).toBe(client.welcome.connectionId);
      const next = Number((reply.payload as Record<string, unknown>).connectionLeaseExpiresAtUnixMs);
      expect(next).toBe(now + ttl);
      // A lost reply can be retried without another authority extension.
      now += 1;
      sendSecure(client, request);
      expect((await receiveSecure(client))!.payload).toEqual(reply.payload);
      expiry = next;
    }
    expect(core.store.state.connectionCount).toBe(1);
    expect(Object.keys(core.store.state.leases)).toHaveLength(1);
    expect(core.store.state.commands).toEqual([]);
    client.socket.destroy();
    await core.stop();
    const restored = new DurablePrpControlPlane({
      stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest,
      connectionLeaseTtlMs: ttl,
    });
    try {
      await restored.start();
      const resumed = (await authenticate(restored, client.leaseToken!))!;
      expect(resumed.welcome.connectionLeaseId).toBe(leaseId);
      expect((resumed.welcome.payload as Record<string, unknown>).connectionLeaseExpiresAtUnixMs).toBe(expiry);
      resumed.socket.destroy();
    } finally { await restored.stop(); }
  } finally {
    clock.mockRestore();
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

async function receiveSecureWithin(client: AuthenticatedClient, ms: number): Promise<Record<string, unknown> | "timeout" | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      receiveSecure(client),
      new Promise<"timeout">(resolveTimeout => { timer = setTimeout(() => resolveTimeout("timeout"), ms); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function credentialEvent(sourceSeq: number): Record<string, unknown> {
  const frame = semanticInputEvent(sourceSeq);
  const event = frame.payload as Record<string, unknown>;
  event.sourceEventId = `slow-commit-${sourceSeq}`;
  event.eventType = "auth.credentials.updated";
  event.payload = { schema: "paperclip.auth.credentials.updated.v1", provider: "codex",
    bindingId: "harness-auth", revision: sourceSeq, detection: "credential_store" };
  return frame;
}

it("answers lease renewal while an earlier event commit is still in flight", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-lease-renewal-slow-commit-"));
  let release!: () => void;
  const barrier = new Promise<void>(resolveCommit => { release = resolveCommit; });
  const commits = vi.fn(async () => barrier);
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity,
    expectedRunnerVersion, expectedRunnerDigest, onCommittedEvent: commits });
  try {
    await core.start();
    const client = (await authenticate(core, core.issueBootstrapTicket()))!;
    const expiry = Number((client.welcome.payload as Record<string, unknown>).connectionLeaseExpiresAtUnixMs);
    // A tool event whose business commit stalls must not starve the lease.
    sendSecure(client, credentialEvent(1));
    await vi.waitFor(() => expect(commits).toHaveBeenCalledTimes(1));
    sendSecure(client, renewalRequest(client, expiry));
    const reply = await receiveSecureWithin(client, 2_000);
    expect(reply).not.toBe("timeout");
    expect(reply).toMatchObject({ kind: "lease_renewed", payload: { previousExpiresAtUnixMs: expiry } });
    const renewed = Number(((reply as Record<string, unknown>).payload as Record<string, unknown>).connectionLeaseExpiresAtUnixMs);
    expect(renewed).toBeGreaterThanOrEqual(expiry);
    expect(core.store.state.ackedSourceSeq).toBe(0);
    // Ordering for state-changing frames is unchanged: the event still
    // commits, ACKs, and the renewed lease survives that later commit.
    release();
    expect(await receiveSecure(client)).toMatchObject({ kind: "ack", payload: { ackedSourceSeq: 1 } });
    sendSecure(client, credentialEvent(2));
    expect(await receiveSecure(client)).toMatchObject({ kind: "ack", payload: { ackedSourceSeq: 2 } });
    const saved = JSON.parse(readFileSync(core.store.path, "utf8"));
    expect(saved.ackedSourceSeq).toBe(2);
    expect(saved.leases[Object.keys(saved.leases)[0]!].expiresAtUnixMs).toBe(renewed);
    client.socket.destroy();
  } finally {
    release();
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

function replayBacklogCore(root: string, commitMs: number) {
  let stopped = false;
  const commits = vi.fn(async () => {
    if (stopped) throw new Error("replay_test_stopped");
    await new Promise<void>(resolveCommit => setTimeout(resolveCommit, commitMs));
  });
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity,
    expectedRunnerVersion, expectedRunnerDigest, onCommittedEvent: commits });
  return { core, commits, stop: () => { stopped = true; } };
}

function commandResultFrame(client: AuthenticatedClient, command: { commandId: string; type: string; controllerSeq: number },
  result: Record<string, unknown> = { status: "completed" }, status = "completed"): Record<string, unknown> {
  return { protocol: "paperclip.runner", version: client.welcome.version, kind: "command_result",
    payload: { commandId: command.commandId, commandType: command.type, controllerSeq: command.controllerSeq, status, result } };
}

async function receiveCommand(client: AuthenticatedClient): Promise<Record<string, unknown>> {
  for (;;) {
    const frame = await receiveSecure(client);
    if (frame === null) throw new Error("connection closed before the command arrived");
    if (frame.kind === "command") return frame;
  }
}

it("answers a command issued during a 1,000-event replay within its deadline", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-command-under-replay-"));
  const { core, commits, stop } = replayBacklogCore(root, 50);
  try {
    await core.start();
    const client = (await authenticate(core, core.issueBootstrapTicket()))!;
    for (let seq = 1; seq <= 1_000; seq++) sendSecure(client, ordinaryOutput(seq));
    await vi.waitFor(() => expect(commits).toHaveBeenCalled());
    const snapshot = core.queueCommand("session.snapshot", {}, "snapshot-during-replay", true);
    expect((await receiveCommand(client)).payload).toMatchObject({ commandId: snapshot.commandId });
    sendSecure(client, commandResultFrame(client, snapshot));
    await vi.waitFor(() => expect(core.commandOutcome(snapshot.commandId)?.status).toBe("completed"),
      { timeout: 30_000, interval: 10 });
    expect(core.store.state.ackedSourceSeq).toBeLessThan(1_000);
    client.socket.destroy();
  } finally {
    stop();
    await core.stop();
    await core.drainPendingConnectionProcessing();
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

it("keeps a failed command result behind the events the Runner sent before it", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-failed-result-order-"));
  const { core, stop } = replayBacklogCore(root, 20);
  try {
    await core.start();
    const client = (await authenticate(core, core.issueBootstrapTicket()))!;
    const snapshot = core.queueCommand("session.snapshot", {}, "failed-after-evidence", true);
    await receiveCommand(client);
    for (let seq = 1; seq <= 20; seq++) sendSecure(client, ordinaryOutput(seq));
    sendSecure(client, commandResultFrame(client, snapshot, { code: "command_execution_failed" }, "failed"));
    await vi.waitFor(() => expect(core.commandOutcome(snapshot.commandId)?.status).toBe("failed"), { timeout: 10_000 });
    expect(core.store.state.ackedSourceSeq).toBe(20);
    client.socket.destroy();
  } finally {
    stop();
    await core.stop();
    await core.drainPendingConnectionProcessing();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

function staleToolResult(core: DurablePrpControlPlane) {
  return core.queueCommand("semantic_tool.result", { callId: "call-earlier-generation", operationId: "get_task_context",
    sourceEventId: "tool-input-earlier-generation", sourceEventType: "semantic_tool.input", inputDigest: "digest",
    correlation: { ...identity }, result: { ok: true }, isError: false }, "command_tool_earlier_generation");
}

it("delivers every command pending at attach so an earlier generation's result cannot hold the recovery probe", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-stale-pending-at-attach-"));
  const { core, stop } = replayBacklogCore(root, 50);
  try {
    const stale = staleToolResult(core);
    const probe = core.queueCommand("runner.drain", {}, "command_resume_probe_attach");
    await core.start();
    const client = (await authenticate(core, core.issueBootstrapTicket()))!;
    const pending = (client.welcome.payload as { pendingCommands: Array<{ commandId: string }> }).pendingCommands;
    expect(pending.map(command => command.commandId)).toEqual([stale.commandId, probe.commandId]);
    sendSecure(client, commandResultFrame(client, stale));
    sendSecure(client, commandResultFrame(client, probe, { status: "completed", retainedEventsDrained: false }));
    for (let seq = 1; seq <= 1_000; seq++) sendSecure(client, ordinaryOutput(seq));
    await vi.waitFor(() => expect(core.commandOutcome(probe.commandId)?.status).toBe("completed"), { timeout: 5_000 });
    expect(core.commandOutcome(stale.commandId)?.status).toBe("completed");
    expect(core.store.state.commandDeliveryCounts).toEqual({ [stale.commandId]: 1, [probe.commandId]: 1 });
    client.socket.destroy();
  } finally {
    stop();
    await core.stop();
    await core.drainPendingConnectionProcessing();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

it("never delivers a lifecycle command ahead of its turn at attach", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-attach-lifecycle-fence-"));
  const { core, stop } = replayBacklogCore(root, 1);
  try {
    const stale = staleToolResult(core);
    const drain = core.queueCommand("runner.drain", {}, "command_drain_before_suspend");
    core.queueCommand("runner.suspend", {}, "command_suspend_after_drain");
    core.queueCommand("session.snapshot", {}, "command_snapshot_after_suspend");
    await core.start();
    const client = (await authenticate(core, core.issueBootstrapTicket()))!;
    const pending = (client.welcome.payload as { pendingCommands: Array<{ commandId: string }> }).pendingCommands;
    expect(pending.map(command => command.commandId)).toEqual([stale.commandId, drain.commandId]);
    sendSecure(client, commandResultFrame(client, stale));
    sendSecure(client, commandResultFrame(client, drain, { status: "completed", retainedEventsDrained: true }));
    expect((await receiveCommand(client)).payload).toMatchObject({ commandId: "command_suspend_after_drain" });
    client.socket.destroy();
  } finally {
    stop();
    await core.stop();
    await core.drainPendingConnectionProcessing();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

function completedItem(sourceSeq: number): Record<string, unknown> {
  const envelope = ordinaryOutput(sourceSeq);
  Object.assign(envelope.payload as Record<string, unknown>, {
    sourceEventId: `completed-${sourceSeq}`, eventType: "item.completed", priority: 1,
    payload: { item: { id: `item-${sourceSeq}` } },
  });
  return envelope;
}

it("acknowledges a replayed burst once per batch, never ahead of its durable checkpoint", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-batched-ack-"));
  const { core, stop } = replayBacklogCore(root, 5);
  let persistedCursor = 0;
  const persisted: number[] = [];
  core.setCheckpointPersistence(async saved => {
    await new Promise<void>(resolveWrite => setTimeout(resolveWrite, 5));
    persistedCursor = JSON.parse(saved.records.get("cursor")!).ackedSourceSeq;
    persisted.push(persistedCursor);
  });
  try {
    await core.start();
    const client = (await authenticate(core, core.issueBootstrapTicket()))!;
    const before = persisted.length;
    for (let seq = 1; seq <= 300; seq++) sendSecure(client, completedItem(seq));
    const acks: number[] = [];
    while (acks.at(-1) !== 300) {
      const frame = await receiveSecure(client);
      if (frame === null) throw new Error("connection closed before the burst was acknowledged");
      if (frame.kind !== "ack") continue;
      const acked = (frame.payload as { ackedSourceSeq: number }).ackedSourceSeq;
      expect(acked).toBeLessThanOrEqual(persistedCursor);
      acks.push(acked);
    }
    expect(acks).toEqual([...acks].sort((left, right) => left - right));
    expect(acks.length).toBeLessThan(300 / 16);
    expect(persisted.length - before).toBeLessThan(300 / 16);
    expect(core.store.state.committedEvents.map(event => event.sourceSeq)).toEqual(Array.from({ length: 300 }, (_, index) => index + 1));
    client.socket.destroy();
  } finally {
    stop();
    await core.stop();
    await core.drainPendingConnectionProcessing();
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

it("still acknowledges a lifecycle event inside a burst before the next frame", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-batched-ack-lifecycle-"));
  const { core, stop } = replayBacklogCore(root, 5);
  try {
    await core.start();
    const client = (await authenticate(core, core.issueBootstrapTicket()))!;
    const turn = completedItem(11);
    Object.assign(turn.payload as Record<string, unknown>, { sourceEventId: "turn-11", eventType: "turn.completed", priority: 0,
      payload: { turnId: identity.turnId } });
    for (let seq = 1; seq <= 20; seq++) sendSecure(client, seq === 11 ? turn : completedItem(seq));
    const acks: number[] = [];
    while (acks.at(-1) !== 20) {
      const frame = await receiveSecure(client);
      if (frame === null) throw new Error("connection closed before the burst was acknowledged");
      if (frame.kind === "ack") acks.push((frame.payload as { ackedSourceSeq: number }).ackedSourceSeq);
    }
    expect(acks).toContain(11);
    client.socket.destroy();
  } finally {
    stop();
    await core.stop();
    await core.drainPendingConnectionProcessing();
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

it("answers a snapshot from a Runner whose provider stays wedged until its whole replay is acknowledged", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-wedged-provider-replay-"));
  const { core, stop } = replayBacklogCore(root, 20);
  try {
    await core.start();
    const client = (await authenticate(core, core.issueBootstrapTicket()))!;
    const backlog = 250;
    for (let seq = 1; seq <= backlog; seq++) sendSecure(client, completedItem(seq));
    const snapshot = core.queueCommand("session.snapshot", {}, "snapshot-behind-wedged-provider", true);
    const runner = (async () => {
      let delivered = false;
      let acked = 0;
      while (!delivered || acked < backlog) {
        const frame = await receiveSecure(client, null);
        if (frame === null) return;
        if (frame.kind === "command") delivered = true;
        if (frame.kind === "ack") acked = (frame.payload as { ackedSourceSeq: number }).ackedSourceSeq;
      }
      sendSecure(client, commandResultFrame(client, snapshot));
    })();
    await waitForRunnerCommand({
      type: "session.snapshot",
      deadline: Date.now() + 2_000,
      abortOnClose: false,
      isClosed: () => false,
      throwIfFailed: () => undefined,
      command: () => core.getCommand(snapshot.commandId),
      runnerHasExited: async () => false,
      failureCode: () => "provider_transport_failed",
      answeredProgressAt: () => core.queuedCommandResultProgressAt(snapshot.commandId),
      replayProgressAt: () => core.committedEventProgressAt?.() ?? null,
    });
    expect(core.store.state.ackedSourceSeq).toBe(backlog);
    await runner;
    client.socket.destroy();
  } finally {
    stop();
    await core.stop();
    await core.drainPendingConnectionProcessing();
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

it("keeps a staged tool-progress write when a lease renewal lands mid-write", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-lease-renewal-staged-write-"));
  let release!: () => void;
  const barrier = new Promise<void>(resolveWrite => { release = resolveWrite; });
  let staged = false;
  let hold = true;
  const originalOpen = fsPromises.open;
  const open = vi.spyOn(fsPromises, "open").mockImplementation(async (...args) => {
    const file = await originalOpen(...args);
    if (hold && String(args[0]).includes(".control-plane-state.json.")) {
      hold = false;
      const sync = file.sync.bind(file);
      file.sync = async () => {
        staged = true;
        await barrier;
        await sync();
      };
    }
    return file;
  });
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity,
    expectedRunnerVersion, expectedRunnerDigest });
  try {
    await core.start();
    const client = (await authenticate(core, core.issueBootstrapTicket()))!;
    const expiry = Number((client.welcome.payload as Record<string, unknown>).connectionLeaseExpiresAtUnixMs);
    const event = semanticInputEvent();
    const payload = event.payload as Record<string, unknown>;
    payload.eventType = "tool.execution.progressed";
    payload.priority = 2;
    payload.payload = { schema: "paperclip.tool.execution.v1", executionId: "long-shell",
      transport: "process", operation: "execute", status: "running", output: "",
      outputBytes: 0, outputTruncated: false, outputDigest: null };
    expect(validatePrpEvent(payload)).toMatchObject({ ok: true });
    sendSecure(client, event);
    await vi.waitFor(() => expect(staged).toBe(true));
    sendSecure(client, renewalRequest(client, expiry));
    const reply = await receiveSecureWithin(client, 2_000);
    expect(reply).toMatchObject({ kind: "lease_renewed" });
    release();
    // The renewal absorbed the admitted event instead of invalidating it.
    expect(await receiveSecure(client)).toMatchObject({ kind: "ack", payload: { ackedSourceSeq: 1 } });
    const saved = JSON.parse(readFileSync(core.store.path, "utf8"));
    expect(saved.ackedSourceSeq).toBe(1);
    expect(saved.leases[Object.keys(saved.leases)[0]!].expiresAtUnixMs).toBe(
      ((reply as Record<string, unknown>).payload as Record<string, unknown>).connectionLeaseExpiresAtUnixMs);
    client.socket.destroy();
  } finally {
    release();
    open.mockRestore();
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it("reports an expired connection lease instead of closing silently", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-lease-expired-"));
  let now = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity,
    expectedRunnerVersion, expectedRunnerDigest, connectionLeaseTtlMs: 60_000 });
  try {
    await core.start();
    const client = (await authenticate(core, core.issueBootstrapTicket()))!;
    const expiry = Number((client.welcome.payload as Record<string, unknown>).connectionLeaseExpiresAtUnixMs);
    expect(core.connectionLeaseFailure).toBeNull();
    now = expiry + 1;
    sendSecure(client, renewalRequest(client, expiry));
    expect(await receiveSecureWithin(client, 2_000)).toBeNull();
    expect(core.connectionLeaseFailure).toMatchObject({
      code: "connection_lease_expired",
      leaseId: client.welcome.connectionLeaseId,
      expiresAtUnixMs: expiry,
    });
    // A fresh authenticated connection clears the stale reason.
    now = Date.now();
    const replacement = (await authenticate(core, core.issueBootstrapTicket()))!;
    expect(core.connectionLeaseFailure).toBeNull();
    replacement.socket.destroy();
    client.socket.destroy();
  } finally {
    clock.mockRestore();
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it("reports how long the authenticated Runner has been disconnected", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-disconnect-age-"));
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest });
  try {
    await core.start();
    expect(core.runnerDisconnectedForMs()).toBeNull();
    // An unauthenticated peer closing is not a Runner disconnect.
    let closeUnauthenticated = () => {};
    const unauthenticated = core.attachWireConnection({
      onJson: () => {},
      onClose: (listener) => {
        closeUnauthenticated = () => listener({ message: "closed" });
      },
      close: () => closeUnauthenticated(),
      sendJson: () => {},
    });
    expect(unauthenticated.isAuthenticated()).toBe(false);
    closeUnauthenticated();
    expect(core.runnerDisconnectedForMs()).toBeNull();
    const client = (await authenticate(core, core.issueBootstrapTicket()))!;
    expect(core.runnerDisconnectedForMs()).toBeNull();
    const before = Date.now();
    client.socket.destroy();
    await vi.waitFor(() => expect(core.activeRunnerConnectionCount()).toBe(0), { timeout: 1_000 });
    const after = Date.now();
    expect(core.runnerDisconnectedForMs(after + 300_000)).toBeGreaterThanOrEqual(300_000);
    expect(core.runnerDisconnectedForMs(after + 300_000)).toBeLessThanOrEqual(300_000 + after - before);
    const resumed = (await authenticate(core, client.leaseToken!))!;
    expect(core.runnerDisconnectedForMs()).toBeNull();
    resumed.socket.destroy();
  } finally {
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

it.each(["expired", "revoked", "wrong-run", "wrong-connection", "wrong-epoch", "future-expiry"])(
  "cannot renew a lease with %s authority",
  async (fault) => {
    const root = mkdtempSync(resolve(tmpdir(), "runner-lease-denial-"));
    const core = new DurablePrpControlPlane({ stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest });
    let clock: ReturnType<typeof vi.spyOn> | undefined;
    try {
      await core.start();
      const client = (await authenticate(core, core.issueBootstrapTicket()))!;
      const expiry = Number((client.welcome.payload as Record<string, unknown>).connectionLeaseExpiresAtUnixMs);
      const request = renewalRequest(client, expiry);
      if (fault === "expired") clock = vi.spyOn(Date, "now").mockReturnValue(expiry);
      if (fault === "revoked") Object.values(core.store.state.leases)[0]!.revokedAt = new Date().toISOString();
      if (fault === "wrong-run") request.runId = "different-run";
      if (fault === "wrong-connection") request.connectionId = "different-connection";
      if (fault === "wrong-epoch") (request.payload as Record<string, unknown>).connectionLeaseRevocationEpoch = 999;
      if (fault === "future-expiry") (request.payload as Record<string, unknown>).connectionLeaseExpiresAtUnixMs = expiry + 1;
      sendSecure(client, request);
      expect(await receiveSecure(client)).toBeNull();
      expect(Object.values(core.store.state.leases)[0]!.expiresAtUnixMs).toBe(expiry);
    } finally {
      clock?.mockRestore();
      await core.stop();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it("persists the initial warm attachment seed idempotently and rejects replacement", () => {
  const root = mkdtempSync(
    resolve(tmpdir(), "runner-initial-attachment-seed-test-"),
  );
  const template = {
    provider: {
      kind: "codex",
      runId: identity.runId,
      normalizedSessionId: identity.normalizedSessionId,
    },
    authorizedTools: {},
  };
  try {
    const core = new DurablePrpControlPlane({
      stateDirectory: root,
      identity,
      expectedRunnerVersion,
      expectedRunnerDigest,
    });
    core.persistRunAttachTemplate(template);
    core.persistRunAttachTemplate(structuredClone(template));

    expect(
      JSON.parse(
        readFileSync(resolve(root, "control-plane-state.json"), "utf8"),
      ).runAttachTemplate,
    ).toEqual(template);
    expect(() =>
      core.persistRunAttachTemplate({
        ...template,
        provider: { ...template.provider, kind: "opencode" },
      }),
    ).toThrow("attachment template conflicts");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("replaces an unclaimed bootstrap template and run.prepare payload while failing closed once claimed or ticketed", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-unclaimed-replace-"));
  const initialTemplate = {
    provider: { kind: "codex", command: "codex-attempt-1" },
    authorizedTools: {},
  };
  const updatedTemplate = {
    provider: { kind: "codex", command: "codex-attempt-2" },
    authorizedTools: {},
  };
  const checkpoints: DurablePrpCheckpoint[] = [];
  const core = new DurablePrpControlPlane({
    stateDirectory: root,
    identity,
    expectedRunnerVersion,
    expectedRunnerDigest,
  });
  core.setCheckpointPersistence(async (snapshot) => {
    checkpoints.push(snapshot);
  });
  try {
    core.persistRunAttachTemplate(initialTemplate);
    core.persistPreparedLaunchConfiguration(identity, "config-1");
    const prepareCmd = core.queueCommand("run.prepare", initialTemplate);
    const openCmd = core.queueCommand("session.open", { reuse: "same_session" });
    await core.flushCheckpoint();
    const initialProof = core.unclaimedBootstrapCheckpoint();
    expect(initialProof).not.toBeNull();

    expect(() => core.persistRunAttachTemplate(updatedTemplate)).toThrow("Durable PRP run attachment template conflicts.");
    expect(() =>
      core.replaceUnclaimedBootstrapAttachTemplate({
        provider: { kind: "codex", command: "codex-oversized" },
        authorizedTools: {
          schema: "paperclip.runner.authorized-tools.v1",
          schemaVersion: 1,
          catalogDigest: "sha256:oversized",
          operations: [{ padding: "x".repeat(600_000) }],
        },
      }, { identity, configurationId: "config-oversized" }),
    ).toThrow("command_payload_too_large");
    expect(core.preparedLaunchConfigurationId(identity)).toBe("config-1");

    core.replaceUnclaimedBootstrapAttachTemplate(updatedTemplate, { identity, configurationId: "config-2" });
    expect(core.preparedLaunchConfigurationId(identity)).toBe("config-2");

    await core.flushCheckpoint();
    expect(core.store.state.runAttachTemplate).toEqual(updatedTemplate);
    expect(core.store.state.commands[0]).toMatchObject({
      commandId: prepareCmd.commandId,
      type: "run.prepare",
      payload: updatedTemplate,
    });
    expect(core.store.state.commands[1]?.commandId).toBe(openCmd.commandId);
    const delta = checkpoints.at(-1)!;
    expect(delta.changedRecords.has("run-attach-template")).toBe(true);
    expect(delta.changedRecords.has("command:1")).toBe(true);
    expect(JSON.parse(delta.records.get("run-attach-template")!)).toEqual(updatedTemplate);
    expect(JSON.parse(delta.records.get("command:1")!).payload).toEqual(updatedTemplate);
    const updatedProof = core.unclaimedBootstrapCheckpoint();
    expect(updatedProof).not.toBeNull();
    expect(updatedProof!.fingerprint).not.toBe(initialProof!.fingerprint);
    expect(inspectUnclaimedBootstrapCheckpoint(delta.records, identity)).toEqual(updatedProof);

    const ticket = core.issueBootstrapTicket(60_000);
    expect(core.unclaimedBootstrapCheckpoint()).toBeNull();
    expect(() => core.replaceUnclaimedBootstrapAttachTemplate(initialTemplate, { identity, configurationId: "config-3" })).toThrow(
      "Durable PRP run attachment template conflicts.",
    );
    expect(() => core.persistPreparedLaunchConfiguration(identity, "config-3")).toThrow(
      "runner_prepared_launch_configuration_changed",
    );
    expect(core.preparedLaunchConfigurationId(identity)).toBe("config-2");

    await core.start();
    const client = (await authenticate(core, ticket))!;
    try {
      expect(() => core.replaceUnclaimedBootstrapAttachTemplate(initialTemplate)).toThrow(
        "Durable PRP run attachment template conflicts.",
      );
    } finally {
      client.socket.destroy();
    }
  } finally {
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it("persists a connection-free warm attachment seed when rotating run identity", () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-attachment-seed-test-"));
  const nextIdentity: DurableRecoveryIdentity = {
    ...identity,
    runId: "00000000-0000-4000-8000-000000000002",
    turnId: "turn-test-2",
    itemId: "item-test-2",
  };
  const template = {
    provider: {
      kind: "acpx",
      runId: nextIdentity.runId,
      normalizedSessionId: nextIdentity.normalizedSessionId,
    },
    workspace: { cwd: "/workspace" },
  };
  try {
    const core = new DurablePrpControlPlane({
      stateDirectory: root,
      identity,
      expectedRunnerVersion,
      expectedRunnerDigest,
    });
    core.rotateRunIdentity(nextIdentity, template);

    const stored = JSON.parse(
      readFileSync(resolve(root, "control-plane-state.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(stored.identity).toEqual(nextIdentity);
    expect(stored.commands).toEqual([]);
    expect(stored.runAttachTemplate).toEqual(template);

    expect(
      () =>
        new DurablePrpControlPlane({
          stateDirectory: root,
          identity: nextIdentity,
          expectedRunnerVersion,
          expectedRunnerDigest,
        }),
    ).not.toThrow();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === "win32")(
  "never persists raw child stdout or stderr as durable diagnostics",
  async () => {
    const root = mkdtempSync(resolve(tmpdir(), "runner-diagnostics-test-"));
    const executable = resolve(root, "noisy-runner");
    const diagnosticsDirectory = resolve(root, "diagnostics");
    writeFileSync(
      executable,
      [
        "#!/usr/bin/env node",
        'process.stdout.write("token=raw-stdout-secret " + "o".repeat(256 * 1024));',
        'process.stderr.write("Authorization: Bearer raw-stderr-secret " + "e".repeat(256 * 1024));',
      ].join("\n"),
      { mode: 0o700 },
    );
    chmodSync(executable, 0o700);
    try {
      const handle = spawnRunner({
        connection: { mode: "connect", connectUrl: "ws://127.0.0.1:43127" },
        stateDirectory: resolve(root, "state"),
        identity,
        ticket: "bootstrap-ticket",
        maxOutboxBytes: 256 * 1024,
        p0ReserveBytes: 64 * 1024,
        runnerVersion: expectedRunnerVersion,
        runnerDigest: expectedRunnerDigest,
        runnerBinaryPath: executable,
        diagnosticsDirectory,
      });
      const result = await handle.completion;
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe("");

      for (const name of ["runnerd.stdout.log", "runnerd.stderr.log"]) {
        const filePath = resolve(diagnosticsDirectory, name);
        expect(readFileSync(filePath, "utf8")).toBe("");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it("retains process birth identity published after an external launch returns", async () => {
  let startedAt: string | undefined;
  const birth = "2026-10-26T12:00:00.000Z";
  const handle = spawnRunner({
    connection: { mode: "connect", connectUrl: "ws://127.0.0.1:43127" },
    stateDirectory: "/tmp/paperclip-runner-deferred-identity", identity, ticket: "bootstrap-ticket",
    maxOutboxBytes: 256 * 1024, p0ReserveBytes: 64 * 1024,
    runnerVersion: expectedRunnerVersion, runnerDigest: expectedRunnerDigest,
    processLauncher: () => ({
      child: { pid: 42, exitCode: null, kill: () => true },
      completion: new Promise(() => {}),
      get startedAt() { return startedAt; },
    }),
  });
  expect(handle.startedAt).toBeUndefined();
  // The remote process marker arrives after the provider dispatch returns.
  await Promise.resolve().then(() => { startedAt = birth; });
  expect(handle.startedAt).toBe(birth);
});

it("does not release or replace a remote runner until its exit is confirmed", async () => {
  let exited = false;
  const launch = vi.fn(() => ({
    child: { pid: 42, exitCode: null, kill: () => true },
    completion: Promise.resolve({ code: null, signal: null, stdout: "", stderr: "health probe unavailable" }),
    isExitConfirmed: () => exited,
  }));
  const handle = spawnRunner({
    connection: { mode: "connect", connectUrl: "ws://127.0.0.1:43127" },
    stateDirectory: "/tmp/paperclip-runner-exit-test", identity, ticket: "bootstrap-ticket",
    maxOutboxBytes: 256 * 1024, p0ReserveBytes: 64 * 1024,
    runnerVersion: expectedRunnerVersion, runnerDigest: expectedRunnerDigest,
    processLauncher: launch,
  });
  expect(() => handle.restart!("replacement-ticket")).toThrow("runner_process_termination_unconfirmed");
  await expect(waitForProcess(handle)).rejects.toThrow("runner_process_termination_unconfirmed");
  expect(launch).toHaveBeenCalledTimes(1);
  exited = true;
  await expect(waitForProcess(handle)).resolves.toMatchObject({ code: null });
  handle.restart!("replacement-ticket");
  expect(launch).toHaveBeenCalledTimes(2);
});

it("pins the ACPX launch profile in runner startup arguments and restarts", () => {
  const launches: RunnerProcessLaunchSpec[] = [];
  const handle = spawnRunner({
    connection: { mode: "connect", connectUrl: "ws://127.0.0.1:43127" },
    stateDirectory: "/tmp/paperclip-runner-test",
    identity,
    ticket: "bootstrap-ticket",
    maxOutboxBytes: 256 * 1024,
    p0ReserveBytes: 64 * 1024,
    runnerVersion: expectedRunnerVersion,
    runnerDigest: expectedRunnerDigest,
    acpxLaunchProfile: {
      authorityDigest: `sha256:${"d".repeat(64)}`,
      command: "/provider-pack/node",
      commandSha256: `sha256:${"b".repeat(64)}`,
      sidecarScript: "/provider-pack/acpx-sidecar.js",
      sidecarScriptSha256: `sha256:${"c".repeat(64)}`,
    },
    processLauncher: (spec) => {
      launches.push(spec);
      return {
        child: {
          pid: 42,
          exitCode: null,
          signalCode: null,
          kill: () => true,
        },
        completion: Promise.resolve({
          code: 0,
          signal: null,
          stdout: "",
          stderr: "",
        }),
      };
    },
  });

  restartRunner(handle, "replacement-ticket");
  expect(launches).toHaveLength(2);
  for (const launch of launches) {
    expect(launch.args).toContain("--acpx-launch-authority-digest");
    expect(launch.args).toContain("--acpx-sidecar-command");
    expect(launch.args).toContain(`sha256:${"d".repeat(64)}`);
    expect(launch.args).toContain("/provider-pack/node");
    expect(launch.args).toContain(`sha256:${"b".repeat(64)}`);
    expect(launch.args).toContain("/provider-pack/acpx-sidecar.js");
    expect(launch.args).toContain(`sha256:${"c".repeat(64)}`);
  }
});

it("pins the OpenCode launch profile in runner startup arguments and restarts", () => {
  const launches: RunnerProcessLaunchSpec[] = [];
  const profile = {
    command: "/provider-pack/node",
    commandSha256: `sha256:${"b".repeat(64)}`,
    proxyScript: "/provider-pack/opencode-proxy.js",
    proxyScriptSha256: `sha256:${"c".repeat(64)}`,
    executable: "/provider-pack/opencode.exe",
    executableSha256: `sha256:${"d".repeat(64)}`,
  };
  const handle = spawnRunner({
    connection: { mode: "connect", connectUrl: "ws://127.0.0.1:43127" },
    stateDirectory: "/tmp/paperclip-runner-test",
    identity,
    ticket: "bootstrap-ticket",
    maxOutboxBytes: 256 * 1024,
    p0ReserveBytes: 64 * 1024,
    runnerVersion: expectedRunnerVersion,
    runnerDigest: expectedRunnerDigest,
    opencodeLaunchProfile: profile,
    processLauncher: (spec) => {
      launches.push(spec);
      return {
        child: {
          pid: 42,
          exitCode: null,
          signalCode: null,
          kill: () => true,
        },
        completion: Promise.resolve({
          code: 0,
          signal: null,
          stdout: "",
          stderr: "",
        }),
      };
    },
  });

  restartRunner(handle, "replacement-ticket");
  expect(launches).toHaveLength(2);
  for (const launch of launches) {
    expect(launch.args).toEqual(
      expect.arrayContaining([
        "--opencode-proxy-command",
        profile.command,
        "--opencode-proxy-command-sha256",
        profile.commandSha256,
        "--opencode-proxy-script",
        profile.proxyScript,
        "--opencode-proxy-script-sha256",
        profile.proxyScriptSha256,
        "--opencode-executable",
        profile.executable,
        "--opencode-executable-sha256",
        profile.executableSha256,
      ]),
    );
  }
});

it("preserves an explicit OpenCode permission mode at the runner spawn boundary", () => {
  const launches: RunnerProcessLaunchSpec[] = [];
  spawnRunner({
    connection: { mode: "connect", connectUrl: "ws://127.0.0.1:43127" },
    stateDirectory: "/tmp/paperclip-runner-test",
    identity,
    ticket: "bootstrap-ticket",
    maxOutboxBytes: 256 * 1024,
    p0ReserveBytes: 64 * 1024,
    runnerVersion: expectedRunnerVersion,
    runnerDigest: expectedRunnerDigest,
    environment: {
      PATH: "/bin",
      PAPERCLIP_AGENT_KEY_ID: "sha256:identity",
      PAPERCLIP_AGENT_PUBLIC_KEY: "public-pem",
      PAPERCLIP_AGENT_PRIVATE_KEY: "private-pem",
      OPENROUTER_API_KEY: "provider-key",
      PAPERCLIP_AI_PROVIDER_KEY: "managed-provider-key",
      ANTHROPIC_AUTH_TOKEN: "managed-claude-key",
      ANTHROPIC_BASE_URL: "https://gateway.example",
      PAPERCLIP_OPENCODE_PERMISSION_MODE: "deny",
      PAPERCLIP_OPENCODE_RUNTIME_DIR: "/runner/opencode",
      PAPERCLIP_NATIVE_MCP_STDIO: "[]",
      PAPERCLIP_NATIVE_MCP_PROXY: "/runner/paperclip-runnerd",
      PAPERCLIP_ACPX_AUTH_JSON_FILE: "/host/auth.json",
      DATABASE_URL: "must-not-reach-runnerd",
      PAPERCLIP_API_KEY: "must-not-reach-runnerd",
      NODE_OPTIONS: "--require=/untrusted/bootstrap.cjs",
    },
    processLauncher: (spec) => {
      launches.push(spec);
      return {
        child: {
          pid: 42,
          exitCode: null,
          signalCode: null,
          kill: () => true,
        },
        completion: Promise.resolve({
          code: 0,
          signal: null,
          stdout: "",
          stderr: "",
        }),
      };
    },
  });

  expect(launches).toHaveLength(1);
  expect(launches[0]!.environment).toMatchObject({
    PATH: "/bin",
    PAPERCLIP_AGENT_KEY_ID: "sha256:identity",
    PAPERCLIP_AGENT_PUBLIC_KEY: "public-pem",
    PAPERCLIP_AGENT_PRIVATE_KEY: "private-pem",
    OPENROUTER_API_KEY: "provider-key",
    PAPERCLIP_AI_PROVIDER_KEY: "managed-provider-key",
    ANTHROPIC_AUTH_TOKEN: "managed-claude-key",
    ANTHROPIC_BASE_URL: "https://gateway.example",
    PAPERCLIP_OPENCODE_PERMISSION_MODE: "deny",
    PAPERCLIP_OPENCODE_RUNTIME_DIR: "/runner/opencode",
    PAPERCLIP_NATIVE_MCP_STDIO: "[]",
    PAPERCLIP_NATIVE_MCP_PROXY: "/runner/paperclip-runnerd",
    PAPERCLIP_ACPX_AUTH_JSON_FILE: "/host/auth.json",
  });
  expect(launches[0]!.environment.DATABASE_URL).toBeUndefined();
  expect(launches[0]!.environment.PAPERCLIP_API_KEY).toBeUndefined();
  expect(launches[0]!.environment.NODE_OPTIONS).toBeUndefined();
  expect(launches[0]!.environment.PAPERCLIP_OPENCODE_COMMAND).toBeUndefined();
});

it.each([undefined, {}, {
  CURSOR_API_KEY: "explicit-cloud-key",
  PAPERCLIP_CURSOR_CLOUD_CONFIG_PATH: "/private/cloud/config.json",
  PAPERCLIP_CURSOR_CLOUD_ARTIFACT_ROOT: "/private/cloud/artifacts",
  PAPERCLIP_CURSOR_CLOUD_RELAY_SOCKET_PATH: "/private/cloud/mcp.sock",
  PAPERCLIP_CURSOR_CLOUD_RELAY_TOKEN: "explicit-cloud-relay",
  PAPERCLIP_CURSOR_CLOUD_RELAY_URL: "https://relay.example.test/mcp/native-runs/run",
  PAPERCLIP_CURSOR_CLOUD_RELAY_EXPIRES_AT: "2000000000000",
  PAPERCLIP_CURSOR_CLOUD_UNRELATED: "must-not-cross",
}])("forwards only explicitly supplied Cloud launch bindings at the runner boundary (%j)", (environment: NodeJS.ProcessEnv | undefined) => {
  const names = [
    "CURSOR_API_KEY", "PAPERCLIP_CURSOR_CLOUD_CONFIG_PATH", "PAPERCLIP_CURSOR_CLOUD_ARTIFACT_ROOT",
    "PAPERCLIP_CURSOR_CLOUD_RELAY_SOCKET_PATH", "PAPERCLIP_CURSOR_CLOUD_RELAY_TOKEN",
    "PAPERCLIP_CURSOR_CLOUD_RELAY_URL", "PAPERCLIP_CURSOR_CLOUD_RELAY_EXPIRES_AT",
  ] as const;
  for (const name of names) vi.stubEnv(name, "ambient-must-not-cross");
  const launches: RunnerProcessLaunchSpec[] = [];
  try {
    spawnRunner({
      connection: { mode: "connect", connectUrl: "ws://127.0.0.1:43127" },
      stateDirectory: "/tmp/paperclip-runner-test", identity, ticket: "bootstrap-ticket",
      maxOutboxBytes: 256 * 1024, p0ReserveBytes: 64 * 1024,
      runnerVersion: expectedRunnerVersion, runnerDigest: expectedRunnerDigest, environment,
      processLauncher: spec => {
        launches.push(spec);
        return { child: { pid: 42, exitCode: null, signalCode: null, kill: () => true },
          completion: Promise.resolve({ code: 0, signal: null, stdout: "", stderr: "" }) };
      },
    });
    expect(launches).toHaveLength(1);
    for (const name of names) expect(launches[0]!.environment[name]).toBe(environment?.[name]);
    expect(launches[0]!.environment.PAPERCLIP_CURSOR_CLOUD_UNRELATED).toBeUndefined();
  } finally { vi.unstubAllEnvs(); }
});

it.each([undefined, {}, {
  AZURE_FOUNDRY_BEARER_TOKEN: "explicit-foundry-bearer",
  AZURE_FOUNDRY_AUTH_MODE: "entra_service_principal",
  AZURE_FOUNDRY_TOKEN_REFRESH_URL: "https://relay.example.test/api/mcp/foundry-runs/11111111-1111-4111-8111-111111111111",
  AZURE_FOUNDRY_TOKEN_REFRESH_BEARER: "explicit-foundry-refresh-token",
  AZURE_FOUNDRY_TOKEN_EXPIRES_AT_UNIX: "1800000000",
  PAPERCLIP_FOUNDRY_MCP_URL: "https://relay.example.test/api/mcp/foundry-runs/token-1",
  PAPERCLIP_FOUNDRY_MCP_BEARER_TOKEN: "explicit-foundry-mcp-token",
  PAPERCLIP_ALLOW_LOOPBACK_FOUNDRY_ENDPOINT: "1",
  AZURE_FOUNDRY_UNRELATED_SECRET: "must-not-cross",
}])("forwards only explicitly supplied Azure Foundry launch bindings at the runner boundary (%j)", (environment: NodeJS.ProcessEnv | undefined) => {
  const names = [
    "AZURE_FOUNDRY_BEARER_TOKEN",
    "AZURE_FOUNDRY_AUTH_MODE",
    "AZURE_FOUNDRY_TOKEN_REFRESH_URL",
    "AZURE_FOUNDRY_TOKEN_REFRESH_BEARER",
    "AZURE_FOUNDRY_TOKEN_EXPIRES_AT_UNIX",
    "PAPERCLIP_FOUNDRY_MCP_URL",
    "PAPERCLIP_FOUNDRY_MCP_BEARER_TOKEN",
    "PAPERCLIP_ALLOW_LOOPBACK_FOUNDRY_ENDPOINT",
  ] as const;
  for (const name of names) vi.stubEnv(name, "ambient-must-not-cross");
  const launches: RunnerProcessLaunchSpec[] = [];
  try {
    spawnRunner({
      connection: { mode: "connect", connectUrl: "ws://127.0.0.1:43127" },
      stateDirectory: "/tmp/paperclip-runner-test", identity, ticket: "bootstrap-ticket",
      maxOutboxBytes: 256 * 1024, p0ReserveBytes: 64 * 1024,
      runnerVersion: expectedRunnerVersion, runnerDigest: expectedRunnerDigest, environment,
      processLauncher: spec => {
        launches.push(spec);
        return { child: { pid: 42, exitCode: null, signalCode: null, kill: () => true },
          completion: Promise.resolve({ code: 0, signal: null, stdout: "", stderr: "" }) };
      },
    });
    expect(launches).toHaveLength(1);
    for (const name of names) expect(launches[0]!.environment[name]).toBe(environment?.[name]);
    expect(launches[0]!.environment.AZURE_FOUNDRY_UNRELATED_SECRET).toBeUndefined();
  } finally { vi.unstubAllEnvs(); }
});

it.each([undefined, {}, {
  AWS_AGENTCORE_ACCESS_KEY_ID: "explicit-aws-access-key",
  AWS_AGENTCORE_SECRET_ACCESS_KEY: "explicit-aws-secret-key",
  AWS_AGENTCORE_SESSION_TOKEN: "explicit-aws-session-token",
  AWS_AGENTCORE_CREDENTIALS_EXPIRES_AT_UNIX: "1800000000",
  AWS_AGENTCORE_CREDENTIALS_REFRESH_URL: "https://relay.example.test/api/mcp/foundry-run/11111111-1111-4111-8111-111111111111",
  AWS_AGENTCORE_CREDENTIALS_REFRESH_BEARER: "explicit-aws-refresh-token",
  AWS_AGENTCORE_ENDPOINT_OVERRIDE: "http://127.0.0.1:43129",
  PAPERCLIP_AGENTCORE_MCP_URL: "https://relay.example.test/api/mcp/foundry-run/11111111-1111-4111-8111-111111111111",
  PAPERCLIP_AGENTCORE_MCP_BEARER_TOKEN: "explicit-agentcore-mcp-token",
  PAPERCLIP_ALLOW_LOOPBACK_AGENTCORE_ENDPOINT: "1",
  AWS_AGENTCORE_UNRELATED_SECRET: "must-not-cross",
}])("forwards only explicitly supplied AWS AgentCore launch bindings at the runner boundary (%j)", (environment: NodeJS.ProcessEnv | undefined) => {
  const names = [
    "AWS_AGENTCORE_ACCESS_KEY_ID",
    "AWS_AGENTCORE_SECRET_ACCESS_KEY",
    "AWS_AGENTCORE_SESSION_TOKEN",
    "AWS_AGENTCORE_CREDENTIALS_EXPIRES_AT_UNIX",
    "AWS_AGENTCORE_CREDENTIALS_REFRESH_URL",
    "AWS_AGENTCORE_CREDENTIALS_REFRESH_BEARER",
    "AWS_AGENTCORE_ENDPOINT_OVERRIDE",
    "PAPERCLIP_AGENTCORE_MCP_URL",
    "PAPERCLIP_AGENTCORE_MCP_BEARER_TOKEN",
    "PAPERCLIP_ALLOW_LOOPBACK_AGENTCORE_ENDPOINT",
  ] as const;
  for (const name of names) vi.stubEnv(name, "ambient-must-not-cross");
  const launches: RunnerProcessLaunchSpec[] = [];
  try {
    spawnRunner({
      connection: { mode: "connect", connectUrl: "ws://127.0.0.1:43127" },
      stateDirectory: "/tmp/paperclip-runner-test", identity, ticket: "bootstrap-ticket",
      maxOutboxBytes: 256 * 1024, p0ReserveBytes: 64 * 1024,
      runnerVersion: expectedRunnerVersion, runnerDigest: expectedRunnerDigest, environment,
      processLauncher: spec => {
        launches.push(spec);
        return { child: { pid: 42, exitCode: null, signalCode: null, kill: () => true },
          completion: Promise.resolve({ code: 0, signal: null, stdout: "", stderr: "" }) };
      },
    });
    expect(launches).toHaveLength(1);
    for (const name of names) expect(launches[0]!.environment[name]).toBe(environment?.[name]);
    expect(launches[0]!.environment.AWS_AGENTCORE_UNRELATED_SECRET).toBeUndefined();
  } finally { vi.unstubAllEnvs(); }
});

it("preserves only bounded GitHub credential projection at the runner spawn boundary", () => {
  const launches: RunnerProcessLaunchSpec[] = [];
  spawnRunner({
    connection: { mode: "connect", connectUrl: "ws://127.0.0.1:43127" },
    stateDirectory: "/tmp/paperclip-runner-test",
    identity,
    ticket: "bootstrap-ticket",
    maxOutboxBytes: 256 * 1024,
    p0ReserveBytes: 64 * 1024,
    runnerVersion: expectedRunnerVersion,
    runnerDigest: expectedRunnerDigest,
    environment: {
      PATH: "/bin",
      GH_TOKEN: "github-token",
      GITHUB_TOKEN: "github-token",
      PAPERCLIP_GIT_TOKEN: "github-token",
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "credential.https://github.com.helper",
      GIT_CONFIG_VALUE_0: "!trusted-helper",
      GIT_CONFIG_KEY_1: "must.not.cross",
      GIT_CONFIG_VALUE_1: "must-not-cross",
      PAPERCLIP_RUNNER_EXTERNAL_SANDBOX: "1",
      DATABASE_URL: "must-not-cross",
    },
    processLauncher: (spec) => {
      launches.push(spec);
      return {
        child: {
          pid: 42,
          exitCode: null,
          signalCode: null,
          kill: () => true,
        },
        completion: Promise.resolve({
          code: 0,
          signal: null,
          stdout: "",
          stderr: "",
        }),
      };
    },
  });

  expect(launches).toHaveLength(1);
  expect(launches[0]!.environment).toMatchObject({
    GH_TOKEN: "github-token",
    GITHUB_TOKEN: "github-token",
    PAPERCLIP_GIT_TOKEN: "github-token",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "credential.https://github.com.helper",
    GIT_CONFIG_VALUE_0: "!trusted-helper",
    PAPERCLIP_RUNNER_EXTERNAL_SANDBOX: "1",
  });
  expect(launches[0]!.environment.GIT_CONFIG_KEY_1).toBeUndefined();
  expect(launches[0]!.environment.GIT_CONFIG_VALUE_1).toBeUndefined();
  expect(launches[0]!.environment.DATABASE_URL).toBeUndefined();
});

it("passes structured inputs to an external owner and preserves its replacement veto", () => {
  const process = { child: { exitCode: null, signalCode: null, kill: () => true },
    completion: Promise.resolve({ code: 0, signal: null, stdout: "", stderr: "" }), restart: null };
  const launcher = vi.fn((_spec: RunnerProcessLaunchSpec) => process);
  const options = { connection: { mode: "external" as const }, stateDirectory: "/unused", identity,
    ticket: "synthetic-ticket", maxOutboxBytes: 262144, p0ReserveBytes: 65536,
    runnerVersion: expectedRunnerVersion, runnerDigest: expectedRunnerDigest,
    lifecyclePolicy: { mode: "per_turn" as const, idleTimeoutMs: null } };
  expect(() => spawnRunner(options)).toThrow("requires a process owner");
  expect(spawnRunner({ ...options, processLauncher: launcher })).toBe(process);
  expect(launcher).toHaveBeenCalledWith(expect.objectContaining({ nativeRunner: expect.objectContaining(options) }));
  expect(launcher.mock.calls[0]![0].args).not.toContain("--connect-url");
});

it("preserves the controller-selected ACPX provider package root", () => {
  const launches: RunnerProcessLaunchSpec[] = [];
  spawnRunner({
    connection: { mode: "connect", connectUrl: "ws://127.0.0.1:43127" },
    stateDirectory: "/tmp/paperclip-runner-test",
    identity,
    ticket: "bootstrap-ticket",
    maxOutboxBytes: 256 * 1024,
    p0ReserveBytes: 64 * 1024,
    runnerVersion: expectedRunnerVersion,
    runnerDigest: expectedRunnerDigest,
    environment: {
      PATH: "/bin",
      PAPERCLIP_ACPX_PROVIDER_PACKAGE_ROOT: "/verified/provider-pack",
      PAPERCLIP_ACPX_PROVIDER_PACKAGE_MANIFEST:
        "/verified/provider-pack/package.json",
      NODE_PATH: "/untrusted/modules",
    },
    processLauncher: (spec) => {
      launches.push(spec);
      return {
        child: {
          pid: 42,
          exitCode: null,
          signalCode: null,
          kill: () => true,
        },
        completion: Promise.resolve({
          code: 0,
          signal: null,
          stdout: "",
          stderr: "",
        }),
      };
    },
  });

  expect(launches).toHaveLength(1);
  expect(launches[0]!.environment.PAPERCLIP_ACPX_PROVIDER_PACKAGE_ROOT).toBe(
    "/verified/provider-pack",
  );
  expect(
    launches[0]!.environment.PAPERCLIP_ACPX_PROVIDER_PACKAGE_MANIFEST,
  ).toBe("/verified/provider-pack/package.json");
  expect(launches[0]!.environment.NODE_PATH).toBeUndefined();
});

it.each([
  ["pi", "OPENROUTER_API_KEY"],
  ["pi", "AWS_BEARER_TOKEN_BEDROCK"],
  ["pi", "CUSTOM_PI_API_KEY"],
  ["cursor", "CURSOR_API_KEY"],
  ["cursor", "CURSOR_AUTH_TOKEN"],
  ["copilot", "COPILOT_GITHUB_TOKEN"],
] as const)("preserves explicit %s %s binding through the actual runner launch boundary", (agent, key) => {
  const launches: RunnerProcessLaunchSpec[] = [];
  vi.stubEnv(key, "ambient-must-not-cross");
  vi.stubEnv(ACPX_CREDENTIAL_BINDING_ENV, "ambient-forged-marker");
  const iam = agent === "pi" ? configuredEnvironmentProjection({ AWS_ACCESS_KEY_ID: "general-key", AWS_SECRET_ACCESS_KEY: "general-secret", AWS_SESSION_TOKEN: "general-session", CUSTOM_SETTING: "allowed" }) : {};
  const custom = key === "CUSTOM_PI_API_KEY" ? { PAPERCLIP_PI_PROVIDERS: JSON.stringify({ private: { baseUrl: "https://provider.invalid", apiKey: key } }) } : {};
  try {
    for (const explicit of [true, false]) {
      const environment = createCapabilityRunnerdProviderEnvironment({
        provider: "acpx", identity, codexHome: "/fixture/home",
        runtimeContextPath: "/fixture/context.json", hasRuntimeContext: false,
        options: { acpxAgent: agent,
          environment: explicit ? { ...custom, ...iam, [key]: "explicit-fixture-credential", [ACPX_CREDENTIAL_BINDING_ENV]: "caller-forged-marker", DATABASE_URL: "must-not-cross" } : undefined },
      });
      const handle = spawnRunner({
        connection: { mode: "connect", connectUrl: "ws://127.0.0.1:43127" },
        stateDirectory: "/tmp/paperclip-runner-test", identity,
        ticket: "bootstrap-ticket", maxOutboxBytes: 256 * 1024, p0ReserveBytes: 64 * 1024,
        runnerVersion: expectedRunnerVersion, runnerDigest: expectedRunnerDigest, environment,
        processLauncher: spec => {
          launches.push(spec);
          return { child: { pid: 42, exitCode: null, signalCode: null, kill: () => true },
            completion: Promise.resolve({ code: 0, signal: null, stdout: "", stderr: "" }) };
        },
      });
      restartRunner(handle, "replacement-ticket");
      for (const launch of launches.splice(0)) {
        expect(launch.environment[key]).toBe(explicit ? "explicit-fixture-credential" : undefined);
        const receipt = launch.environment[ACPX_CREDENTIAL_BINDING_ENV];
        expect(receipt).toBeDefined();
        expect(JSON.parse(receipt!)).toEqual({ schema: "paperclip.acpx_credential_binding.v1", agent,
          sessionId: identity.normalizedSessionId, names: explicit ? [...(key === "CUSTOM_PI_API_KEY" ? ["PAPERCLIP_PI_PROVIDERS"] : []), key] : [] });
        expect(receipt).not.toContain("fixture-credential");
        expect(launch.environment.DATABASE_URL).toBeUndefined();
        if (agent === "pi") {
          for (const name of ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"]) expect(launch.environment).not.toHaveProperty(name);
          if (explicit) expect(launch.environment.CUSTOM_SETTING).toBe("allowed");
        }
        const provider = createAcpxSidecarHostEnvironment(launch.environment, agent, identity.normalizedSessionId);
        expect(provider[key]).toBe(explicit ? "explicit-fixture-credential" : undefined);
        expect(provider[ACPX_CREDENTIAL_BINDING_ENV]).toBeUndefined();
        expect(() => createAcpxSidecarHostEnvironment(launch.environment, agent, "stale-session"))
          .toThrow("explicit matching session binding");
      }
    }
  } finally { vi.unstubAllEnvs(); }
});

it("preserves file-backed AWS workload identity at the runner spawn boundary", () => {
  const launches: RunnerProcessLaunchSpec[] = [];
  spawnRunner({
    connection: { mode: "connect", connectUrl: "ws://127.0.0.1:43127" },
    stateDirectory: "/tmp/paperclip-runner-test",
    identity,
    ticket: "bootstrap-ticket",
    maxOutboxBytes: 256 * 1024,
    p0ReserveBytes: 64 * 1024,
    runnerVersion: expectedRunnerVersion,
    runnerDigest: expectedRunnerDigest,
    environment: {
      AWS_PROFILE: "host-profile",
      AWS_CONFIG_FILE: "/host/home/.aws/config",
      AWS_SHARED_CREDENTIALS_FILE: "/host/home/.aws/credentials",
      AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://127.0.0.1:9001/credentials",
      AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: "/identity/container-token",
      AWS_ACCESS_KEY_ID: "must-not-reach-runnerd",
      AWS_SECRET_ACCESS_KEY: "must-not-reach-runnerd",
    },
    processLauncher: (spec) => {
      launches.push(spec);
      return {
        child: {
          pid: 42,
          exitCode: null,
          signalCode: null,
          kill: () => true,
        },
        completion: Promise.resolve({
          code: 0,
          signal: null,
          stdout: "",
          stderr: "",
        }),
      };
    },
  });

  expect(launches).toHaveLength(1);
  expect(launches[0]!.environment).toMatchObject({
    AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://127.0.0.1:9001/credentials",
    AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: "/identity/container-token",
  });
  expect(launches[0]!.environment.AWS_ACCESS_KEY_ID).toBeUndefined();
  expect(launches[0]!.environment.AWS_SECRET_ACCESS_KEY).toBeUndefined();
  expect(launches[0]!.environment.AWS_PROFILE).toBeUndefined();
  expect(launches[0]!.environment.AWS_CONFIG_FILE).toBeUndefined();
  expect(launches[0]!.environment.AWS_SHARED_CREDENTIALS_FILE).toBeUndefined();
});

function domainDigest(domain: string, parts: readonly Buffer[]): Buffer {
  const digest = createHash("sha256")
    .update(domain)
    .update(Buffer.from([0]));
  for (const part of parts) {
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(part.length));
    digest.update(length).update(part);
  }
  return digest.digest();
}

function domainHmac(
  key: Buffer,
  domain: string,
  parts: readonly Buffer[],
): Buffer {
  const digest = createHmac("sha256", key)
    .update(domain)
    .update(Buffer.from([0]));
  for (const part of parts) {
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(part.length));
    digest.update(length).update(part);
  }
  return digest.digest();
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function credentialMaterial(token: string): {
  credentialId: string;
  authKey: Buffer;
} {
  const bytes = Buffer.from(token);
  const authKey = domainDigest("paperclip-runner-auth-key-v1", [bytes]);
  return {
    credentialId: `sha256:${domainDigest("paperclip-runner-credential-id-v1", [bytes]).toString("hex")}`,
    authKey,
  };
}

class ServerFrameReader {
  #buffer = Buffer.alloc(0);
  #frames: Array<Record<string, unknown> | null> = [];
  #waiters: Array<(value: Record<string, unknown> | null) => void> = [];

  constructor(socket: Socket) {
    socket.on("data", (chunk: Buffer) => {
      this.#buffer = Buffer.concat([this.#buffer, chunk]);
      this.#drain();
    });
    socket.once("close", () => this.#publish(null));
  }

  next(timeoutMs: number | null = 2_000): Promise<Record<string, unknown> | null> {
    const queued = this.#frames.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    return new Promise((resolveFrame, rejectFrame) => {
      const timer = timeoutMs === null ? undefined : setTimeout(
        () => rejectFrame(new Error("Server WebSocket frame timed out.")),
        timeoutMs,
      );
      this.#waiters.push((value) => {
        clearTimeout(timer);
        resolveFrame(value);
      });
    });
  }

  #publish(value: Record<string, unknown> | null): void {
    const waiter = this.#waiters.shift();
    if (waiter) waiter(value);
    else this.#frames.push(value);
  }

  #drain(): void {
    while (this.#buffer.length >= 2) {
      let length = this.#buffer[1]! & 0x7f;
      let cursor = 2;
      if (length === 126) {
        if (this.#buffer.length < 4) return;
        length = this.#buffer.readUInt16BE(2);
        cursor = 4;
      } else if (length === 127) {
        if (this.#buffer.length < 10) return;
        length = Number(this.#buffer.readBigUInt64BE(2));
        cursor = 10;
      }
      if (this.#buffer.length < cursor + length) return;
      const payload = this.#buffer.subarray(cursor, cursor + length);
      this.#buffer = this.#buffer.subarray(cursor + length);
      this.#publish(
        JSON.parse(payload.toString("utf8")) as Record<string, unknown>,
      );
    }
  }
}

async function upgradeSocket(url: string): Promise<{
  socket: Socket;
  reader: ServerFrameReader;
}> {
  const parsed = new URL(url);
  const socket = await new Promise<Socket>((resolveSocket, rejectSocket) => {
    const candidate = connect(Number(parsed.port), parsed.hostname);
    let response = Buffer.alloc(0);
    const onData = (chunk: Buffer): void => {
      response = Buffer.concat([response, chunk]);
      const boundary = response.indexOf("\r\n\r\n");
      if (boundary < 0) return;
      candidate.off("data", onData);
      const status = Number(
        response.toString("utf8").match(/^HTTP\/1\.1 (\d{3})/)?.[1],
      );
      if (status !== 101) {
        candidate.destroy();
        rejectSocket(new Error(`WebSocket upgrade returned ${String(status)}`));
      } else {
        resolveSocket(candidate);
      }
    };
    candidate.once("error", rejectSocket);
    candidate.once("connect", () => {
      candidate.write(
        [
          `GET ${parsed.pathname} HTTP/1.1`,
          `Host: ${parsed.host}`,
          "Upgrade: websocket",
          "Connection: Upgrade",
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
          "Sec-WebSocket-Version: 13",
          "\r\n",
        ].join("\r\n"),
      );
    });
    candidate.on("data", onData);
  });
  return { socket, reader: new ServerFrameReader(socket) };
}

it("closes an owned upgraded socket when its peer ends without a WebSocket close frame", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-prp-half-close-"));
  const core = new DurablePrpControlPlane({
    stateDirectory: root,
    identity,
    expectedRunnerVersion,
    expectedRunnerDigest,
  });
  let socket: Socket | undefined;
  try {
    await core.start();
    ({ socket } = await upgradeSocket(core.connectUrl));
    let closed = false;
    socket.once("close", () => {
      closed = true;
    });
    socket.end();
    await vi.waitFor(() => expect(closed).toBe(true), { timeout: 500 });
    expect(core.activeRunnerConnectionCount()).toBe(0);
    expect(core.store.state.commands).toHaveLength(0);
  } finally {
    socket?.destroy();
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

function sendMaskedJson(socket: Socket, value: unknown): void {
  const payload = Buffer.from(JSON.stringify(value));
  const mask = Buffer.from([0x11, 0x22, 0x33, 0x44]);
  const header: number[] = [0x81];
  if (payload.length <= 125) {
    header.push(0x80 | payload.length);
  } else if (payload.length <= 0xffff) {
    header.push(0x80 | 126, payload.length >>> 8, payload.length & 0xff);
  } else {
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(payload.length));
    header.push(0x80 | 127, ...length);
  }
  const masked = Buffer.from(payload);
  for (let index = 0; index < masked.length; index += 1) {
    masked[index] = masked[index]! ^ mask[index % mask.length]!;
  }
  socket.write(Buffer.concat([Buffer.from(header), mask, masked]));
}

interface AuthenticatedClient {
  socket: Socket;
  reader: ServerFrameReader;
  authKey: Buffer;
  sessionId: string;
  sendCounter: bigint;
  receiveCounter: bigint;
  leaseToken: string | null;
  welcome: Record<string, unknown>;
}

function authHello(
  credentialId: string,
  selectedIdentity: DurableRecoveryIdentity = identity,
): Record<string, unknown> {
  return {
    protocol: "paperclip.runner",
    version: 1,
    kind: "auth_hello",
    payload: {
      credentialId,
      clientNonce: "client-nonce-test",
      protocolMin: 1,
      protocolMax: 1,
      warmTransitionVersion: 1,
      recoveryCursorVersion: 1,
      resume: { ackedSourceSeq: 0, nextSourceEventSeq: 1 },
      ...selectedIdentity,
      runnerVersion: expectedRunnerVersion,
      runnerDigest: expectedRunnerDigest,
    },
  };
}

async function authenticate(
  controlPlane: DurablePrpControlPlane,
  token: string,
  selectedIdentity: DurableRecoveryIdentity = identity,
  runnerDigest = expectedRunnerDigest,
  warmTransitionId?: string,
  withoutWarmCapability = false,
  protocolMax = 1,
  acknowledgedSourceSeq = 0,
  runnerVersion = expectedRunnerVersion,
): Promise<AuthenticatedClient | null> {
  const { socket, reader } = await upgradeSocket(controlPlane.connectUrl);
  const material = credentialMaterial(token);
  const hello = authHello(material.credentialId, selectedIdentity);
  (hello.payload as Record<string, unknown>).protocolMax = protocolMax;
  (hello.payload as Record<string, unknown>).resume = { ackedSourceSeq: acknowledgedSourceSeq, nextSourceEventSeq: acknowledgedSourceSeq + 1 };
  (hello.payload as Record<string, unknown>).runnerDigest = runnerDigest;
  (hello.payload as Record<string, unknown>).runnerVersion = runnerVersion;
  if (warmTransitionId !== undefined)
    (hello.payload as Record<string, unknown>).warmTransitionId =
      warmTransitionId;
  if (withoutWarmCapability)
    delete (hello.payload as Record<string, unknown>).warmTransitionVersion;
  sendMaskedJson(socket, hello);
  const challenge = await reader.next();
  if (challenge === null) return null;
  return answerChallenge(socket, reader, material, challenge);
}

async function answerChallenge(
  socket: Socket,
  reader: ServerFrameReader,
  material: ReturnType<typeof credentialMaterial>,
  challenge: Record<string, unknown>,
): Promise<AuthenticatedClient | null> {
  const challengePayload = challenge.payload as Record<string, unknown>;
  const serverProof = challengePayload.serverProof;
  if (typeof serverProof !== "string") throw new Error("Missing server proof.");
  const canonicalPayload = { ...challengePayload };
  delete canonicalPayload.serverProof;
  const canonicalChallenge = canonicalJson(canonicalPayload);
  const expectedServerProof = domainHmac(
    material.authKey,
    "paperclip-runner-server-proof-v1",
    [Buffer.from(canonicalChallenge)],
  ).toString("hex");
  expect(serverProof).toBe(expectedServerProof);
  const clientProof = domainHmac(
    material.authKey,
    "paperclip-runner-client-proof-v1",
    [Buffer.from(canonicalChallenge), Buffer.from(serverProof)],
  ).toString("hex");
  sendMaskedJson(socket, {
    protocol: "paperclip.runner",
    version: challengePayload.selectedVersion,
    kind: "auth_response",
    payload: {
      credentialId: material.credentialId,
      clientNonce: challengePayload.clientNonce,
      serverNonce: challengePayload.serverNonce,
      clientProof,
    },
  });
  const binding = domainDigest("paperclip-runner-session-binding-v1", [
    Buffer.from(canonicalChallenge),
    Buffer.from(serverProof),
    Buffer.from(clientProof),
  ]);
  const client: AuthenticatedClient = {
    socket,
    reader,
    authKey: material.authKey,
    sessionId: `sha256:${binding.toString("hex")}`,
    sendCounter: 0n,
    receiveCounter: 0n,
    leaseToken: null,
    welcome: {},
  };
  const welcome = await receiveSecure(client);
  if (welcome === null) return null;
  expect(welcome.kind).toBe("welcome");
  client.welcome = welcome;
  const leaseToken = (welcome.payload as Record<string, unknown>)
    .connectionLeaseToken;
  client.leaseToken = typeof leaseToken === "string" ? leaseToken : null;
  return client;
}

function secureNonce(prefix: "P3C1" | "P3S1", counter: bigint): Buffer {
  const nonce = Buffer.alloc(12);
  nonce.write(prefix, 0, "ascii");
  nonce.writeBigUInt64BE(counter, 4);
  return nonce;
}

it.each([
  "allow", "reject", "expire", "replace", "stop", "competing_proof",
] as const)(
  "holds authenticated command admission until durable ownership settles (%s)",
  async (outcome) => {
    const root = mkdtempSync(resolve(tmpdir(), "runner-auth-admission-test-"));
    let release!: () => void;
    let reject!: (error: Error) => void;
    const gate = new Promise<void>((resolveGate, rejectGate) => {
      release = resolveGate;
      reject = rejectGate;
    });
    let entered!: () => void;
    const waiting = new Promise<void>((resolveEntered) => {
      entered = resolveEntered;
    });
    let admissions = 0;
    const core = new DurablePrpControlPlane({
      stateDirectory: root,
      identity,
      expectedRunnerVersion,
      expectedRunnerDigest,
      beforeAuthenticatedConnection: () => {
        admissions++;
        entered();
        return gate;
      },
    });
    let authenticating: Promise<AuthenticatedClient | null> | undefined;
    let competing: Promise<AuthenticatedClient | null> | undefined;
    let client: AuthenticatedClient | null = null;
    try {
      await core.start();
      const command = core.queueCommand("turn.stop", {});
      const ticket = core.issueBootstrapTicket();
      const ticketId = credentialMaterial(ticket).credentialId;
      authenticating = authenticate(core, ticket);
      await waiting;
      if (outcome === "competing_proof") {
        competing = authenticate(core, ticket);
        await vi.waitFor(() => expect(admissions).toBe(2));
      }
      expect(core.store.state.connectionCount).toBe(0);
      expect(core.store.state.commandDeliveryCounts).toEqual({});
      expect(core.store.state.tickets[ticketId]!.usedAt).toBeNull();
      expect(Object.keys(core.store.state.leases)).toHaveLength(0);
      if (outcome === "expire")
        core.store.state.tickets[ticketId]!.expiresAtUnixMs = Date.now() - 1;
      if (outcome === "replace")
        core.store.state.tickets[ticketId]!.recordId = "changed-record";
      if (outcome === "stop") await core.stop();
      if (outcome === "reject") reject(new Error("durable ownership failed"));
      else release();
      client = await authenticating;
      if (outcome === "allow" || outcome === "competing_proof") {
        expect(client).not.toBeNull();
        if (competing) expect(await competing).toBeNull();
        expect(
          (client!.welcome.payload as Record<string, unknown>).pendingCommands,
        ).toEqual([
          expect.objectContaining({
            commandId: command.commandId,
            type: "turn.stop",
          }),
        ]);
        expect(core.store.state.connectionCount).toBe(1);
        expect(core.store.state.commandDeliveryCounts[command.commandId]).toBe(
          1,
        );
      } else {
        expect(client).toBeNull();
        expect(core.store.state.connectionCount).toBe(0);
        expect(core.store.state.commandDeliveryCounts).toEqual({});
        expect(core.store.state.tickets[ticketId]!.usedAt).toBeNull();
        expect(Object.keys(core.store.state.leases)).toHaveLength(0);
      }
    } finally {
      release();
      client?.socket.destroy();
      await core.stop();
      await authenticating?.catch(() => undefined);
      await competing?.catch(() => undefined);
      rmSync(root, { recursive: true, force: true });
    }
  },
);

function secureAad(
  client: AuthenticatedClient,
  direction: "client_to_core" | "core_to_client",
  counter: bigint,
): Buffer {
  return Buffer.from(
    `paperclip.runner.secure-frame.v1\0${client.sessionId}\0${direction}\0${counter}`,
  );
}

it("denies held admission if the previous authenticated owner latches integrity failure", async () => {
  const root = mkdtempSync(
    resolve(tmpdir(), "runner-auth-integrity-gate-test-"),
  );
  let hold = false;
  let release!: () => void;
  const gate = new Promise<void>((resolveGate) => {
    release = resolveGate;
  });
  let entered!: () => void;
  const waiting = new Promise<void>((resolveEntered) => {
    entered = resolveEntered;
  });
  const integrity = vi.fn();
  const core = new DurablePrpControlPlane({
    stateDirectory: root,
    identity,
    expectedRunnerVersion,
    expectedRunnerDigest,
    onProtocolIntegrityError: integrity,
    onSemanticToolInput: async () => ({ result: {} }),
    beforeAuthenticatedConnection: async () => {
      if (!hold) return;
      entered();
      await gate;
    },
  });
  let old: AuthenticatedClient | null = null;
  let successor: AuthenticatedClient | null = null;
  let admission: Promise<AuthenticatedClient | null> | undefined;
  try {
    await core.start();
    old = await authenticate(core, core.issueBootstrapTicket());
    expect(old).not.toBeNull();
    const command = core.queueCommand("turn.stop", {});
    const ticket = core.issueBootstrapTicket();
    const ticketId = credentialMaterial(ticket).credentialId;
    hold = true;
    admission = authenticate(core, ticket);
    await waiting;
    sendSecure(old!, corruptSemanticInputDigest());
    expect(await receiveSecure(old!)).toBeNull();
    expect(integrity).toHaveBeenCalledOnce();
    release();
    successor = await admission;
    expect(successor).toBeNull();
    expect(core.store.state.connectionCount).toBe(1);
    expect(core.store.state.tickets[ticketId]!.usedAt).toBeNull();
    expect(
      core.store.state.commandDeliveryCounts[command.commandId],
    ).toBeUndefined();
  } finally {
    release();
    old?.socket.destroy();
    successor?.socket.destroy();
    await core.stop();
    await admission?.catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
});

function sendSecure(
  client: AuthenticatedClient,
  value: Record<string, unknown>,
): void {
  const binding = Buffer.from(client.sessionId.slice("sha256:".length), "hex");
  const key = domainHmac(
    client.authKey,
    "paperclip-runner-client-to-core-key-v1",
    [binding],
  );
  const counter = client.sendCounter;
  const cipher = createCipheriv(
    "aes-256-gcm",
    key,
    secureNonce("P3C1", counter),
  );
  cipher.setAAD(secureAad(client, "client_to_core", counter));
  const encrypted = Buffer.concat([
    cipher.update(Buffer.from(JSON.stringify(value))),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  sendMaskedJson(client.socket, {
    schema: "paperclip.runner.secure-frame.v1",
    counter: Number(counter),
    ciphertext: encrypted.toString("hex"),
  });
  client.sendCounter += 1n;
}

async function receiveSecure(
  client: AuthenticatedClient,
  frameTimeoutMs: number | null = 2_000,
): Promise<Record<string, unknown> | null> {
  const frame = await client.reader.next(frameTimeoutMs);
  if (frame === null) return null;
  const counter = BigInt(frame.counter as number);
  expect(counter).toBe(client.receiveCounter);
  const binding = Buffer.from(client.sessionId.slice("sha256:".length), "hex");
  const key = domainHmac(
    client.authKey,
    "paperclip-runner-core-to-client-key-v1",
    [binding],
  );
  const sealed = Buffer.from(String(frame.ciphertext), "hex");
  const decipher = createDecipheriv(
    "aes-256-gcm",
    key,
    secureNonce("P3S1", counter),
  );
  decipher.setAAD(secureAad(client, "core_to_client", counter));
  decipher.setAuthTag(sealed.subarray(-16));
  const value = JSON.parse(
    Buffer.concat([
      decipher.update(sealed.subarray(0, -16)),
      decipher.final(),
    ]).toString("utf8"),
  ) as Record<string, unknown>;
  client.receiveCounter += 1n;
  return value;
}

const semanticInputDigestFixtures = JSON.parse(readFileSync(
  new URL("../../test/fixtures/semantic-input-digests.json", import.meta.url),
  "utf8",
)) as Array<{ name: string; input: Record<string, unknown>; digest: string }>;

function rawSemanticInputDigest(input: unknown): string {
  return `sha256:${createHash("sha256")
    .update(durableRecoveryInternals.canonicalJson(input)).digest("hex")}`;
}

function semanticInputEvent(sourceSeq = 1, input: Record<string, unknown> = {}, digest?: string): Record<string, unknown> {
  return {
    protocol: "paperclip.runner",
    version: 1,
    kind: "event",
    runnerInstanceId: identity.runnerInstanceId,
    environmentLeaseId: identity.environmentLeaseId,
    runId: identity.runId,
    normalizedSessionId: identity.normalizedSessionId,
    turnId: identity.turnId,
    itemId: identity.itemId,
    payload: {
      sourceSeq,
      sourceEventId: `semantic-event-${sourceSeq}`,
      sourceInstanceId: identity.runnerInstanceId,
      sourceKind: "runner",
      runId: identity.runId,
      normalizedSessionId: identity.normalizedSessionId,
      turnId: identity.turnId,
      itemId: identity.itemId,
      eventType: "semantic_tool.input",
      schema: "paperclip.prp.event.v1",
      schemaVersion: 1,
      priority: 0,
      emittedAt: "2026-08-25T18:00:00.000Z",
      payload: {
        semantic_tool: {
          schema: "paperclip.prp.semantic_tool.v1",
          schemaVersion: 1,
          phase: "input",
          callId: "call-1",
          operationId: "get_task_context",
          correlation: {
            runId: identity.runId,
            normalizedSessionId: identity.normalizedSessionId,
            turnId: identity.turnId,
            itemId: identity.itemId,
          },
          idempotencyKey: null,
          content: {
            digest: digest ?? rawSemanticInputDigest(input),
            redactionDisposition: "digest_only",
            references: [],
          },
          input,
        },
      },
    },
  };
}

function corruptSemanticInputDigest(
  event = semanticInputEvent(),
): Record<string, unknown> {
  const payload = (event.payload as Record<string, unknown>).payload as Record<
    string,
    unknown
  >;
  const semantic = payload.semantic_tool as Record<string, unknown>;
  (semantic.content as Record<string, unknown>).digest =
    `sha256:${"0".repeat(64)}`;
  return event;
}

it.each(["committed", "rejected"] as const)(
  "holds explicit maintenance retirement through a closed connection's queued processing (%s)",
  async (suffixOutcome) => {
    const root = mkdtempSync(resolve(tmpdir(), "runner-processing-drain-"));
    const releases: Array<() => void> = [];
    const gates = [0, 1].map(
      () => new Promise<void>((release) => releases.push(release)),
    );
    const onCommittedEvent = vi.fn(async (event: { sourceSeq: number }) => {
      await gates[event.sourceSeq - 1];
      if (event.sourceSeq === 2 && suffixOutcome === "rejected")
        throw new Error("retained suffix commit rejected");
    });
    const core = new DurablePrpControlPlane({
      stateDirectory: root,
      identity,
      expectedRunnerVersion,
      expectedRunnerDigest,
      onCommittedEvent,
    });
    let admittedFrames = 0;
    const attachWire = core.attachWireConnection.bind(core);
    const wireSpy = vi
      .spyOn(core, "attachWireConnection")
      .mockImplementation((wire) =>
        attachWire({
          onJson: (listener) =>
            wire.onJson((value) => {
              admittedFrames += 1;
              listener(value);
            }),
          onClose: wire.onClose.bind(wire),
          close: wire.close.bind(wire),
          sendJson: wire.sendJson.bind(wire),
        }),
      );
    let client: AuthenticatedClient | null = null;
    let retirement: Promise<void> | undefined;
    const retired = vi.fn();
    try {
      await core.start();
      client = (await authenticate(core, core.issueBootstrapTicket()))!;
      const beforeFrames = admittedFrames;
      for (const sourceSeq of [1, 2]) {
        const envelope = semanticInputEvent(sourceSeq);
        envelope.payload = {
          ...(envelope.payload as Record<string, unknown>),
          eventType: "item.delta",
          priority: 2,
          payload: { delta: `retained-${sourceSeq}` },
        };
        expect(validatePrpEvent(envelope.payload)).toMatchObject({ ok: true });
        sendSecure(client, envelope);
      }
      await vi.waitFor(() => {
        expect(admittedFrames).toBe(beforeFrames + 2);
        expect(onCommittedEvent).toHaveBeenCalledTimes(1);
      });
      // Both frames have entered the real authenticated processing chain;
      // socket shutdown does not settle either of their durable callbacks.
      await core.stop();
      expect(core.activeRunnerConnectionCount()).toBe(0);
      retirement = core
        .drainPendingConnectionProcessing()
        .then(() => retired());
      await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
      expect(retired).not.toHaveBeenCalled();
      expect(core.store.state.ackedSourceSeq).toBe(0);

      releases[0]!();
      await vi.waitFor(() => expect(onCommittedEvent).toHaveBeenCalledTimes(2));
      expect(core.store.state.ackedSourceSeq).toBe(1);
      expect(retired).not.toHaveBeenCalled();
      releases[1]!();
      await retirement;
      expect(retired).toHaveBeenCalledOnce();
      expect(core.store.state.ackedSourceSeq).toBe(
        suffixOutcome === "committed" ? 2 : 1,
      );
      // The drain's closing write persists the streamed commits that skipped
      // their own durable write, so a successor sees the settled window.
      const stored = JSON.parse(
        readFileSync(resolve(root, "control-plane-state.json"), "utf8"),
      );
      expect(stored.ackedSourceSeq).toBe(suffixOutcome === "committed" ? 2 : 1);
      expect(
        stored.committedEvents.map(
          (event: { sourceSeq: number }) => event.sourceSeq,
        ),
      ).toEqual(suffixOutcome === "committed" ? [1, 2] : [1]);
      expect(stored.commands).toEqual([]);
    } finally {
      releases.forEach((release) => release());
      client?.socket.destroy();
      await core.stop();
      await core.drainPendingConnectionProcessing();
      await vi.waitFor(() => expect(onCommittedEvent).toHaveBeenCalledTimes(2));
      await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
      await retirement;
      wireSpy.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it.each([false, true])(
  "joins held authentication processing after stop without consuming its revoked admission (reopened ingress: %s)",
  async (reopenedIngress) => {
    const root = mkdtempSync(
      resolve(tmpdir(), "runner-auth-processing-drain-"),
    );
    let release!: () => void;
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate;
    });
    let entered!: () => void;
    const waiting = new Promise<void>((resolveEntered) => {
      entered = resolveEntered;
    });
    const core = new DurablePrpControlPlane({
      stateDirectory: root,
      identity,
      expectedRunnerVersion,
      expectedRunnerDigest,
      beforeAuthenticatedConnection: async () => {
        entered();
        await gate;
      },
    });
    let authenticating: Promise<AuthenticatedClient | null> | undefined;
    let drained: Promise<void> | undefined;
    try {
      await core.start();
      const ticket = core.issueBootstrapTicket();
      const ticketId = credentialMaterial(ticket).credentialId;
      authenticating = authenticate(core, ticket);
      await waiting;
      await core.stop();
      const settled = vi.fn();
      drained = core.drainPendingConnectionProcessing().then(() => settled());
      void drained.catch(() => undefined);
      await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
      expect(settled).not.toHaveBeenCalled();
      if (reopenedIngress) await core.start();
      release();
      if (reopenedIngress) {
        await expect(drained).rejects.toThrow("stopped ingress");
        expect(settled).not.toHaveBeenCalled();
        await core.stop();
      } else {
        await drained;
        expect(settled).toHaveBeenCalledOnce();
      }
      await expect(authenticating).resolves.toBeNull();
      expect(core.store.state.tickets[ticketId]!.usedAt).toBeNull();
      expect(core.store.state.leases).toEqual({});
      expect(core.store.state.connectionCount).toBe(0);
      expect(core.store.state.commandDeliveryCounts).toEqual({});
      await expect(
        core.drainPendingConnectionProcessing(),
      ).resolves.toBeUndefined();
    } finally {
      release();
      await core.stop();
      await core.drainPendingConnectionProcessing();
      await authenticating?.catch(() => undefined);
      await drained?.catch(() => undefined);
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it.each(["message", "close"] as const)("settles a wire that delivers buffered %s during subscription", async buffered => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-buffered-subscription-"));
  const core = new DurablePrpControlPlane({ stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest });
  let closed = () => {};
  try {
    core.attachWireConnection({
      onJson: listener => { if (buffered === "message") listener({ invalid: "buffered frame" }); },
      onClose: listener => {
        closed = () => listener({ message: "closed" });
        if (buffered === "close") closed();
      },
      close: () => closed(),
      sendJson: () => {},
    });
    await new Promise<void>(resolveTurn => setImmediate(resolveTurn));
    // The invalid frame closes its wire. A completed callback must not leave a
    // ghost connection or a settled promise that makes drain spin forever.
    expect(() => core.retireSemanticToolCallbacks()).not.toThrow();
    await core.drainPendingConnectionProcessing();
  } finally {
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

it("refuses a processing-drain absence claim while local or remote ingress remains admitted", async () => {
  const root = mkdtempSync(
    resolve(tmpdir(), "runner-processing-drain-ingress-"),
  );
  const core = new DurablePrpControlPlane({
    stateDirectory: root,
    identity,
    expectedRunnerVersion,
    expectedRunnerDigest,
  });
  try {
    await core.start();
    await expect(core.drainPendingConnectionProcessing()).rejects.toThrow(
      "stopped ingress",
    );
    await core.stop();
    let closed = () => {};
    core.attachWireConnection({
      onJson: () => {},
      onClose: (listener) => {
        closed = () => listener({ message: "closed" });
      },
      close: () => closed(),
      sendJson: () => {},
    });
    await expect(core.drainPendingConnectionProcessing()).rejects.toThrow(
      "stopped ingress",
    );
    await core.stop();
    await expect(
      core.drainPendingConnectionProcessing(),
    ).resolves.toBeUndefined();
  } finally {
    await core.stop();
    await core.drainPendingConnectionProcessing();
    rmSync(root, { recursive: true, force: true });
  }
});

describe("DurablePrpControlPlane", () => {
  it.each(["pending_first", "all_pending", "completed_first"] as const)(
    "retains unanswered semantic input across the bounded event window (%s)",
    async (mode) => {
      const root = mkdtempSync(
        resolve(tmpdir(), "paperclip-prp-semantic-window-"),
      );
      const onCommittedEvent = vi.fn(async () => undefined);
      const onSemanticToolInput = vi.fn(
        async () => new Promise<{ result: unknown }>(() => undefined),
      );
      const options = {
        stateDirectory: root,
        identity,
        expectedRunnerVersion,
        expectedRunnerDigest,
        onCommittedEvent,
        onSemanticToolInput,
      };
      const core = new DurablePrpControlPlane(options);
      const eventAt = (sourceSeq: number, semanticInput: boolean) => {
        const envelope = semanticInputEvent(sourceSeq);
        const event = envelope.payload as Record<string, unknown>;
        if (semanticInput) {
          (
            (event.payload as Record<string, unknown>).semantic_tool as Record<
              string,
              unknown
            >
          ).callId = `call-${sourceSeq}`;
        } else {
          event.eventType = "harness.diagnostic";
          event.payload = {};
        }
        return {
          sourceSeq,
          sourceEventId: String(event.sourceEventId),
          eventType: String(event.eventType),
          priority: 0 as const,
          envelope,
          deliveryCount: 1,
          logicalEffectCount: 1 as const,
        };
      };
      core.store.state.committedEvents = Array.from(
        { length: 4096 },
        (_, index) => eventAt(index + 1, index === 0 || mode === "all_pending"),
      );
      core.store.state.ackedSourceSeq = 4096;
      if (mode === "completed_first") {
        const semantic = (
          (
            core.store.state.committedEvents[0]!.envelope.payload as Record<
              string,
              unknown
            >
          ).payload as Record<string, unknown>
        ).semantic_tool as Record<string, unknown>;
        const commandId = `command_tool_${createHash("sha256").update(`${identity.runId}\0call-1`).digest("hex").slice(0, 32)}`;
        core.store.state.commands.push({
          schema: "paperclip.prp.command.v1",
          commandId,
          controllerSeq: 1,
          type: "semantic_tool.result",
          issuedAt: new Date().toISOString(),
          status: "completed",
          payload: {
            callId: "call-1",
            operationId: semantic.operationId,
            input: semantic.input,
            sourceEventId: "semantic-event-1",
            sourceEventType: "semantic_tool.input",
            correlation: semantic.correlation,
          },
          result: {
            commandId,
            controllerSeq: 1,
            commandType: "semantic_tool.result",
            status: "completed",
            result: {},
          },
        });
        expect(core.semanticToolResultsSettled()).toBe(true);
        const completed = core.store.state.commands.pop()!;
        expect(core.semanticToolResultsSettled()).toBe(false); // Missing/pruned receipt is never completion evidence.
        core.store.state.commands.push(completed);
        for (const corruption of [
          "operation",
          "run",
          "source",
          "receipt",
        ] as const) {
          const changed = structuredClone(completed);
          if (corruption === "operation")
            changed.payload.operationId = "different_operation";
          if (corruption === "run")
            changed.payload.correlation = {
              ...(changed.payload.correlation as Record<string, unknown>),
              runId: "different-run",
            };
          if (corruption === "source")
            changed.payload.sourceEventId = "different-event";
          if (corruption === "receipt")
            changed.result = {
              ...(changed.result as Record<string, unknown>),
              controllerSeq: 2,
            };
          core.store.state.commands[0] = changed;
          expect(core.semanticToolResultsSettled()).toBe(false);
        }
        core.store.state.commands[0] = completed;
      }
      writeFileSync(core.store.path, JSON.stringify(core.store.state), {
        mode: 0o600,
      });
      try {
        await core.start();
        const client = (await authenticate(core, core.issueBootstrapTicket()))!;
        const before = readFileSync(core.store.path, "utf8");
        sendSecure(client, eventAt(4097, true).envelope);
        if (mode === "all_pending") {
          await expect(receiveSecure(client)).resolves.toBeNull();
          expect(core.store.state.ackedSourceSeq).toBe(4096);
          expect(readFileSync(core.store.path, "utf8")).toBe(before);
          expect(onCommittedEvent).not.toHaveBeenCalled();
          expect(onSemanticToolInput).not.toHaveBeenCalled();
        } else {
          await expect(receiveSecure(client)).resolves.toMatchObject({
            kind: "ack",
            payload: { ackedSourceSeq: 4097 },
          });
          expect(onCommittedEvent).toHaveBeenCalledTimes(1);
          expect(
            core.store.state.committedEvents.some(
              (event) => event.sourceSeq === 1,
            ),
          ).toBe(mode === "pending_first");
          expect(core.store.state.committedEvents.at(-1)?.sourceSeq).toBe(4097);
        }
        expect(core.store.state.committedEvents).toHaveLength(4096);
        const reopened = new DurablePrpControlPlane(options);
        expect(reopened.semanticToolResultsSettled()).toBe(false);
        await reopened.stop();
      } finally {
        await core.stop();
        rmSync(root, { recursive: true, force: true });
      }
    },
    15_000,
  );
  it.each([false, true])(
    "promptly fails the real transport request and notification paths on authenticated bad semantic input (throwing observer: %s)",
    async (throwingObserver) => {
      const root = mkdtempSync(
        resolve(tmpdir(), "paperclip-prp-transport-integrity-"),
      );
      let authority: DurablePrpControlPlane | undefined;
      let launched = false;
      const diagnostics: string[] = [];
      // The launcher never executes this file. Use a small artifact so cold
      // reads of the Linux Node executable do not consume the failure deadline.
      const runnerBinary = resolve(root, "synthetic-runner");
      writeFileSync(runnerBinary, "synthetic runner artifact\n", { mode: 0o600 });
      const runnerDigest = `sha256:${createHash("sha256").update(readFileSync(runnerBinary)).digest("hex")}`;
      const handler = vi.fn(async () => ({ success: true, contentItems: [] }));
      const bundle = createCapabilityRunnerdCodexTransport({
        stateDirectory: root,
        prpIdentity: identity,
        runnerBinary,
        codexCommand: process.execPath,
        codexArgs: [],
        sourceCodexHome: null,
        environment: {},
        runnerReconnectGraceMs: 900_000,
        onDiagnostic: (message) => {
          diagnostics.push(message);
          if (
            throwingObserver &&
            message.includes("native_event_replay_conflict")
          ) {
            throw new Error("diagnostic observer failed");
          }
        },
        controlPlaneRegistration: async (core) => {
          authority = core;
          await core.start();
          return { connectUrl: core.connectUrl, release: () => core.stop() };
        },
        // Only the runner process is synthetic. Authentication, encrypted frames,
        // authority validation, transport latching, and both consumers are real.
        runnerProcessLauncher: () => {
          launched = true;
          return {
            child: { exitCode: null, kill: () => true },
            completion: new Promise(() => undefined),
          };
        },
      });
      bundle.transport.setServerRequestHandler(handler);
      const requestFailure = bundle.transport
        .request("thread/start", { cwd: tmpdir() })
        .catch((error: unknown) => error);
      const notificationFailure = (async () => {
        for await (const _notification of bundle.transport.notifications()) {
          // No provider content is expected before startup completes.
        }
        return null;
      })().catch((error: unknown) => error);
      try {
        await vi.waitFor(() => expect(launched).toBe(true));
        const core = authority!;
        const client = (await authenticate(
          core,
          core.issueBootstrapTicket(),
          identity,
          runnerDigest,
        ))!;
        const event = corruptSemanticInputDigest();
        const semantic = (
          (event.payload as Record<string, unknown>).payload as Record<
            string,
            unknown
          >
        ).semantic_tool as Record<string, unknown>;
        semantic.input = { summary: "DO-NOT-LEAK-integrity-test" };
        sendSecure(client, event);
        await expect(receiveSecure(client)).resolves.toBeNull();
        const requestError = await requestFailure;
        expect(requestError).toBeInstanceOf(
          NativeSessionProtocolIntegrityError,
        );
        expect(await notificationFailure).toBe(requestError);
        await expect(bundle.transport.request("initialize", {})).rejects.toBe(
          requestError,
        );
        expect(handler).not.toHaveBeenCalled();
        expect(core.store.state.ackedSourceSeq).toBe(0);
        expect(core.store.state.committedEvents).toEqual([]);
        expect(diagnostics.join("\n")).not.toContain("DO-NOT-LEAK");
        expect(
          diagnostics.filter((message) =>
            message.includes("native_event_replay_conflict"),
          ),
        ).toHaveLength(1);
      } finally {
        await bundle.detachControllerForRestart();
        await authority?.stop();
        await Promise.allSettled([requestFailure, notificationFailure]);
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.each(semanticInputDigestFixtures.flatMap((fixture) =>
    ["semantic_tool.input", "mcp_app.tool_input"].map((eventType) => ({ ...fixture, eventType })),
  ))(
    "accepts the Rust wire digest and preserves exact input: $eventType / $name",
    async ({ input, digest, eventType }) => {
      // The JSON transport normalizes negative zero before the receiver sees it.
      const wireInput = JSON.parse(JSON.stringify(input)) as Record<string, unknown>;
      const root = mkdtempSync(resolve(tmpdir(), "paperclip-prp-raw-input-"));
      const onProtocolIntegrityError = vi.fn();
      const onSemanticToolInput = vi.fn(async () => ({ result: { ok: true } }));
      const core = new DurablePrpControlPlane({
        stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest,
        onProtocolIntegrityError, onSemanticToolInput,
      });
      try {
        await core.start();
        const client = (await authenticate(core, core.issueBootstrapTicket()))!;
        const event = semanticInputEvent(1, wireInput);
        (event.payload as any).eventType = eventType;
        const semantic = (event.payload as any).payload.semantic_tool;
        // This shared golden also runs against the Rust producer's hash.
        semantic.content.digest = digest;
        expect(rawSemanticInputDigest(input)).toBe(digest);
        sendSecure(client, event);
        const frames = [await receiveSecure(client), await receiveSecure(client)];
        expect(frames).toContainEqual(expect.objectContaining({
          kind: "ack", payload: expect.objectContaining({ ackedSourceSeq: 1 }),
        }));
        const command = frames.find((frame) => frame?.kind === "command")!.payload as any;
        expect(command.payload.inputDigest).toBe(digest.slice("sha256:".length));
        expect(onSemanticToolInput).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ input: wireInput }));
        expect(core.store.state.committedEvents).toHaveLength(1);
        expect(core.store.state.committedEvents[0]?.envelope).toEqual(event);
        expect(onProtocolIntegrityError).not.toHaveBeenCalled();
        client.socket.destroy();
      } finally { await core.stop(); rmSync(root, { recursive: true, force: true }); }
    },
  );

  it.each(["semantic_tool.input", "mcp_app.tool_input"] as const)(
    "accepts and replays valid semantic inputs over 10,000 JSON nodes within the wire size bound: %s",
    async (eventType) => {
      const root = mkdtempSync(resolve(tmpdir(), "paperclip-prp-large-input-"));
      const onProtocolIntegrityError = vi.fn();
      const onSemanticToolInput = vi.fn(async () => ({ result: { ok: true } }));
      const core = new DurablePrpControlPlane({
        stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest,
        onProtocolIntegrityError, onSemanticToolInput,
      });
      // Model a run_paperclip_script batch with 1,500 rows (13,504 JSON nodes, ~110 KB < 480 KiB).
      const input = {
        args: {
          rows: Array.from({ length: 1_500 }, (_, index) => [
            `issue-${index}`,
            `TASK-${10_000 + index}`,
            "user-1",
            "chat_channel",
            "origin-1",
            null,
            "done",
            "2026-12-19T08:00:00.000Z",
          ]),
        },
        code: "return args.rows.length;",
        readOnly: true,
        timeoutMs: 60_000,
      };
      const digest = `sha256:${createHash("sha256")
        .update(durableRecoveryInternals.controllerJson(input)).digest("hex")}`;
      try {
        await core.start();
        const client = (await authenticate(core, core.issueBootstrapTicket()))!;
        const event = semanticInputEvent(1, input, digest);
        (event.payload as any).eventType = eventType;
        const semantic = (event.payload as any).payload.semantic_tool;
        semantic.operationId = "run_paperclip_script";
        sendSecure(client, event);
        const firstFrame = await receiveSecure(client);
        expect(onProtocolIntegrityError).not.toHaveBeenCalled();
        expect(firstFrame).not.toBeNull();
        const frames = [firstFrame, await receiveSecure(client)];
        expect(frames).toContainEqual(expect.objectContaining({
          kind: "ack", payload: expect.objectContaining({ ackedSourceSeq: 1 }),
        }));
        const command = frames.find((frame) => frame?.kind === "command")!.payload as any;
        expect(command.payload.inputDigest).toBe(digest.slice("sha256:".length));
        expect(onSemanticToolInput).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ input }));
        expect(core.store.state.committedEvents).toHaveLength(1);
        expect(onProtocolIntegrityError).not.toHaveBeenCalled();

        // Replaying the same large input on reconnect must also succeed cleanly.
        client.socket.destroy();
        const replay = (await authenticate(core, client.leaseToken!))!;
        sendSecure(replay, event);
        await expect(receiveSecure(replay)).resolves.toMatchObject({
          kind: "ack", payload: expect.objectContaining({ ackedSourceSeq: 1 }),
        });
        expect(onSemanticToolInput).toHaveBeenCalledTimes(1);
        expect(onProtocolIntegrityError).not.toHaveBeenCalled();
        replay.socket.destroy();
      } finally { await core.stop(); rmSync(root, { recursive: true, force: true }); }
    },
  );

  it("accepts and replays valid semantic inputs nested up to canonical depth 64", async () => {
    const root = mkdtempSync(resolve(tmpdir(), "paperclip-prp-deep-replay-"));
    const onProtocolIntegrityError = vi.fn();
    const onSemanticToolInput = vi.fn(async () => ({ result: { ok: true } }));
    const core = new DurablePrpControlPlane({
      stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest,
      onProtocolIntegrityError, onSemanticToolInput,
    });
    let nested: Record<string, unknown> = {};
    for (let depth = 0; depth < 64; depth += 1) nested = { child: nested };
    const digest = `sha256:${createHash("sha256")
      .update(durableRecoveryInternals.controllerJson(nested)).digest("hex")}`;
    try {
      await core.start();
      const client = (await authenticate(core, core.issueBootstrapTicket()))!;
      const event = semanticInputEvent(1, nested, digest);
      sendSecure(client, event);
      const frames = [await receiveSecure(client), await receiveSecure(client)];
      expect(frames).toContainEqual(expect.objectContaining({
        kind: "ack", payload: expect.objectContaining({ ackedSourceSeq: 1 }),
      }));
      expect(onSemanticToolInput).toHaveBeenCalledTimes(1);
      expect(onProtocolIntegrityError).not.toHaveBeenCalled();

      client.socket.destroy();
      const replay = (await authenticate(core, client.leaseToken!))!;
      sendSecure(replay, event);
      const replayAck = await receiveSecure(replay);
      expect(replayAck).toMatchObject({
        kind: "ack", payload: expect.objectContaining({ ackedSourceSeq: 1 }),
      });
      expect(onSemanticToolInput).toHaveBeenCalledTimes(1);
      expect(onProtocolIntegrityError).not.toHaveBeenCalled();
      replay.socket.destroy();
    } finally { await core.stop(); rmSync(root, { recursive: true, force: true }); }
  });

  it.each([
    "redacted_digest", "protected_field_tampering", "forged_digest",
    "over_node_limit", "over_depth_limit",
  ] as const)(
    "rejects invalid raw semantic integrity without commit, dispatch or ACK: %s",
    async (fault) => {
      const root = mkdtempSync(resolve(tmpdir(), "paperclip-prp-raw-integrity-"));
      const onProtocolIntegrityError = vi.fn();
      const onCommittedEvent = vi.fn(async () => undefined);
      const onSemanticToolInput = vi.fn(async () => ({ result: { ok: true } }));
      const core = new DurablePrpControlPlane({
        stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest,
        onProtocolIntegrityError, onCommittedEvent, onSemanticToolInput,
      });
      try {
        await core.start();
        const client = (await authenticate(core, core.issueBootstrapTicket()))!;
        const input = { password: "fixture-before", safe: true };
        const event = semanticInputEvent(1, input);
        const semantic = (event.payload as any).payload.semantic_tool;
        const redactedDigest = digestPaperclipSemanticContent(input);
        expect(redactedDigest).not.toBe(semantic.content.digest);
        if (fault === "redacted_digest") semantic.content.digest = redactedDigest;
        if (fault === "forged_digest") semantic.content.digest = `sha256:${"0".repeat(64)}`;
        if (fault === "protected_field_tampering") {
          semantic.input = { ...input, password: "fixture-after" };
          // Redacted receipt hashes intentionally cannot prove byte integrity.
          expect(digestPaperclipSemanticContent(semantic.input)).toBe(redactedDigest);
        }
        if (fault === "over_node_limit") semantic.input = { values: Array(250_001).fill(0) };
        if (fault === "over_depth_limit") {
          let nested: unknown = {};
          for (let depth = 0; depth < 65; depth += 1) nested = { child: nested };
          semantic.input = nested;
        }
        if (fault === "over_node_limit" || fault === "over_depth_limit") {
          // Each fixture object has one key, so JSON.stringify is canonical.
          // Hash independently of the bounded helper: the limits themselves
          // must reject even a matching raw digest and keep the permanent fence.
          semantic.content.digest = `sha256:${createHash("sha256")
            .update(JSON.stringify(semantic.input)).digest("hex")}`;
        }
        sendSecure(client, event);
        await expect(receiveSecure(client)).resolves.toBeNull();
        expect(onProtocolIntegrityError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          code: "native_event_replay_conflict", reason: "semantic_input_digest_mismatch",
          recovery: "operator_required",
        }));
        expect(core.store.state.ackedSourceSeq).toBe(0);
        expect(core.store.state.committedEvents).toEqual([]);
        expect(onCommittedEvent).not.toHaveBeenCalled();
        expect(onSemanticToolInput).not.toHaveBeenCalled();
        expect(JSON.stringify(onProtocolIntegrityError.mock.calls)).not.toContain("fixture-before");
        expect(JSON.stringify(onProtocolIntegrityError.mock.calls)).not.toContain("fixture-after");
        const replay = (await authenticate(core, client.leaseToken!))!;
        sendSecure(replay, semanticInputEvent());
        await expect(receiveSecure(replay)).resolves.toBeNull();
        expect(onProtocolIntegrityError).toHaveBeenCalledTimes(1);
        expect(onSemanticToolInput).not.toHaveBeenCalled();
      } finally { await core.stop(); rmSync(root, { recursive: true, force: true }); }
    },
  );

  it.each(["authentication", "envelope", "event", "correlation"] as const)(
    "rejects raw semantic input outside its exact authenticated scope: %s",
    async (boundary) => {
      const root = mkdtempSync(resolve(tmpdir(), "paperclip-prp-raw-scope-"));
      const onProtocolIntegrityError = vi.fn();
      const onCommittedEvent = vi.fn(async () => undefined);
      const onSemanticToolInput = vi.fn(async () => ({ result: { ok: true } }));
      const core = new DurablePrpControlPlane({
        stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest,
        onProtocolIntegrityError, onCommittedEvent, onSemanticToolInput,
      });
      try {
        await core.start();
        const wrongRunId = "00000000-0000-4000-8000-000000000999";
        const client = await authenticate(core, core.issueBootstrapTicket(),
          boundary === "authentication" ? { ...identity, runId: wrongRunId } : identity);
        if (boundary === "authentication") {
          expect(client).toBeNull();
        } else {
          const event = semanticInputEvent(1, { password: "fixture-only" });
          const payload = event.payload as any;
          if (boundary === "envelope") event.runId = wrongRunId;
          if (boundary === "event") payload.runId = wrongRunId;
          if (boundary === "correlation") payload.payload.semantic_tool.correlation.runId = wrongRunId;
          sendSecure(client!, event);
          await expect(receiveSecure(client!)).resolves.toBeNull();
        }
        expect(core.store.state.ackedSourceSeq).toBe(0);
        expect(core.store.state.committedEvents).toEqual([]);
        expect(onCommittedEvent).not.toHaveBeenCalled();
        expect(onSemanticToolInput).not.toHaveBeenCalled();
        expect(onProtocolIntegrityError).not.toHaveBeenCalled();
      } finally { await core.stop(); rmSync(root, { recursive: true, force: true }); }
    },
  );

  it.each(["dispatch", "retain_only"] as const)("latches an authenticated semantic integrity fault without ACK or dispatch and still permits suspension (%s)", async semanticInputMode => {
    const root = mkdtempSync(resolve(tmpdir(), "paperclip-prp-integrity-"));
    const onProtocolIntegrityError = vi.fn();
    const onCommittedEvent = vi.fn(async () => undefined);
    const onSemanticToolInput = vi.fn(async () => ({ result: { ok: true } }));
    const core = new DurablePrpControlPlane({
      stateDirectory: root,
      identity,
      expectedRunnerVersion,
      expectedRunnerDigest,
      semanticInputMode,
      onProtocolIntegrityError,
      onCommittedEvent,
      onSemanticToolInput,
    });
    try {
      await core.start();
      const client = (await authenticate(core, core.issueBootstrapTicket()))!;
      sendSecure(client, corruptSemanticInputDigest());
      await expect(receiveSecure(client)).resolves.toBeNull();
      expect(onProtocolIntegrityError).toHaveBeenCalledTimes(1);
      const error = onProtocolIntegrityError.mock.calls[0]![0];
      expect(error).toBeInstanceOf(NativeSessionProtocolIntegrityError);
      expect(error).toMatchObject({
        code: "native_event_replay_conflict",
        reason: "semantic_input_digest_mismatch",
        recovery: "operator_required",
      });
      expect(core.store.state.ackedSourceSeq).toBe(0);
      expect(core.store.state.committedEvents).toEqual([]);
      expect(onCommittedEvent).not.toHaveBeenCalled();
      expect(onSemanticToolInput).not.toHaveBeenCalled();

      // A reconnect cannot reclassify this owner as healthy, even if it now
      // supplies valid bytes for the failed sequence. Its callback is one-shot.
      const replay = (await authenticate(core, client.leaseToken!))!;
      sendSecure(replay, semanticInputEvent());
      await expect(receiveSecure(replay)).resolves.toBeNull();
      expect(onProtocolIntegrityError).toHaveBeenCalledTimes(1);
      expect(core.store.state.ackedSourceSeq).toBe(0);
      expect(onCommittedEvent).not.toHaveBeenCalled();
      expect(onSemanticToolInput).not.toHaveBeenCalled();
      expect(() =>
        core.rotateRunIdentity({ ...identity, runId: "other-run" }),
      ).toThrow(error);

      const suspend = core.queueCommand(
        "runner.suspend",
        {},
        "suspend-after-integrity-fault",
      );
      const cleanup = (await authenticate(core, client.leaseToken!))!;
      expect(cleanup.welcome.payload).toMatchObject({
        pendingCommands: [
          expect.objectContaining({ commandId: suspend.commandId }),
        ],
      });
      sendSecure(cleanup, {
        protocol: "paperclip.runner",
        version: 1,
        kind: "command_result",
        payload: {
          commandId: suspend.commandId,
          commandType: suspend.type,
          controllerSeq: suspend.controllerSeq,
          status: "completed",
          result: { suspended: true },
        },
      });
      await expect(receiveSecure(cleanup)).resolves.toMatchObject({
        kind: "command_result_ack",
      });
      expect(core.store.state.commands[0]?.status).toBe("completed");
      expect(core.store.state.ackedSourceSeq).toBe(0);
      cleanup.socket.destroy();
    } finally {
      await core.stop();
      rmSync(root, { recursive: true, force: true });
    }
    },
    15_000,
  );

  it.each([
    "semantic_input_digest_mismatch",
    "source_event_replay_conflict",
  ] as const)(
    "preserves a typed integrity fault from the trusted commit boundary (%s)",
    async (reason) => {
      const root = mkdtempSync(
        resolve(tmpdir(), "paperclip-prp-typed-commit-integrity-"),
      );
      const error = new NativeSessionProtocolIntegrityError(reason);
      const onProtocolIntegrityError = vi.fn();
      const onCommittedEvent = vi.fn(async () => {
        throw error;
      });
      const onSemanticToolInput = vi.fn(async () => ({ result: { ok: true } }));
      const core = new DurablePrpControlPlane({
        stateDirectory: root,
        identity,
        expectedRunnerVersion,
        expectedRunnerDigest,
        onProtocolIntegrityError,
        onCommittedEvent,
        onSemanticToolInput,
      });
      try {
        await core.start();
        const client = (await authenticate(core, core.issueBootstrapTicket()))!;
        sendSecure(client, semanticInputEvent());
        await expect(receiveSecure(client)).resolves.toBeNull();
        expect(onProtocolIntegrityError).toHaveBeenCalledExactlyOnceWith(error);
        expect(core.store.state.ackedSourceSeq).toBe(0);
        expect(onSemanticToolInput).not.toHaveBeenCalled();
        const retry = (await authenticate(core, client.leaseToken!))!;
        sendSecure(retry, semanticInputEvent());
        await expect(receiveSecure(retry)).resolves.toBeNull();
        expect(onProtocolIntegrityError).toHaveBeenCalledExactlyOnceWith(error);
        expect(onCommittedEvent).toHaveBeenCalledTimes(1);
      } finally {
        await core.stop();
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("latches an authenticated replay conflict against exactly committed bytes", async () => {
    const root = mkdtempSync(
      resolve(tmpdir(), "paperclip-prp-replay-integrity-"),
    );
    const onProtocolIntegrityError = vi.fn();
    const onCommittedEvent = vi.fn(async () => undefined);
    const onSemanticToolInput = vi.fn(
      async () => new Promise<{ result: unknown }>(() => undefined),
    );
    const core = new DurablePrpControlPlane({
      stateDirectory: root,
      identity,
      expectedRunnerVersion,
      expectedRunnerDigest,
      onProtocolIntegrityError,
      onCommittedEvent,
      onSemanticToolInput,
    });
    try {
      await core.start();
      const client = (await authenticate(core, core.issueBootstrapTicket()))!;
      sendSecure(client, semanticInputEvent());
      await expect(receiveSecure(client)).resolves.toMatchObject({
        kind: "ack",
        payload: { ackedSourceSeq: 1 },
      });
      const changed = semanticInputEvent();
      const semantic = (
        (changed.payload as Record<string, unknown>).payload as Record<
          string,
          unknown
        >
      ).semantic_tool as Record<string, unknown>;
      semantic.input = { changed: true };
      (semantic.content as Record<string, unknown>).digest =
        rawSemanticInputDigest(semantic.input);
      sendSecure(client, changed);
      await expect(receiveSecure(client)).resolves.toBeNull();
      expect(onProtocolIntegrityError).toHaveBeenCalledTimes(1);
      expect(onProtocolIntegrityError.mock.calls[0]![0]).toBeInstanceOf(
        NativeSessionProtocolIntegrityError,
      );
      expect(onProtocolIntegrityError.mock.calls[0]![0]).toMatchObject({
        reason: "source_event_replay_conflict",
      });
      expect(onCommittedEvent).toHaveBeenCalledTimes(1);
      expect(onSemanticToolInput).toHaveBeenCalledTimes(1);
      expect(core.store.state.ackedSourceSeq).toBe(1);
      expect(core.store.state.committedEvents).toHaveLength(1);
      expect(core.store.state.committedEvents[0]?.envelope).toEqual(
        semanticInputEvent(),
      );
    } finally {
      await core.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    "unauthenticated",
    "envelope_runner",
    "envelope_environment",
    "envelope_run",
    "envelope_session",
    "envelope_turn",
    "envelope_item",
    "event_run",
    "event_runner",
    "event_session",
    "event_turn",
    "event_item",
    "source_seq_gap",
    "semantic_run",
    "semantic_session",
    "semantic_turn",
    "semantic_item",
    "malformed_semantic",
  ])(
    "rejects %s malformed input without poisoning the legitimate owner",
    async (mismatch) => {
      const root = mkdtempSync(
        resolve(tmpdir(), "paperclip-prp-unbound-integrity-"),
      );
      const onProtocolIntegrityError = vi.fn();
      const onCommittedEvent = vi.fn(async () => undefined);
      const onSemanticToolInput = vi.fn(async () => ({ result: { ok: true } }));
      const core = new DurablePrpControlPlane({
        stateDirectory: root,
        identity,
        expectedRunnerVersion,
        expectedRunnerDigest,
        onProtocolIntegrityError,
        onCommittedEvent,
        onSemanticToolInput,
      });
      try {
        await core.start();
        const event = corruptSemanticInputDigest();
        const canonical = event.payload as Record<string, unknown>;
        const semantic = (canonical.payload as Record<string, unknown>)
          .semantic_tool as Record<string, unknown>;
        if (mismatch.startsWith("envelope_")) {
          const key = {
            envelope_runner: "runnerInstanceId",
            envelope_environment: "environmentLeaseId",
            envelope_run: "runId",
            envelope_session: "normalizedSessionId",
            envelope_turn: "turnId",
            envelope_item: "itemId",
          }[mismatch]!;
          event[key] = "another-owner";
        } else if (mismatch.startsWith("event_")) {
          const key = {
            event_runner: "sourceInstanceId",
            event_run: "runId",
            event_session: "normalizedSessionId",
            event_turn: "turnId",
            event_item: "itemId",
          }[mismatch]!;
          canonical[key] = "another-owner";
        } else if (mismatch === "source_seq_gap") canonical.sourceSeq = 2;
        else if (mismatch === "malformed_semantic") delete semantic.callId;
        else if (mismatch.startsWith("semantic_")) {
          const key = {
            semantic_run: "runId",
            semantic_session: "normalizedSessionId",
            semantic_turn: "turnId",
            semantic_item: "itemId",
          }[mismatch]!;
          (semantic.correlation as Record<string, unknown>)[key] =
            "another-owner";
        }
        if (mismatch === "unauthenticated") {
          const client = await upgradeSocket(core.connectUrl);
          sendMaskedJson(client.socket, event);
          await expect(client.reader.next()).resolves.toBeNull();
        } else {
          const client = (await authenticate(
            core,
            core.issueBootstrapTicket(),
          ))!;
          sendSecure(client, event);
          await expect(receiveSecure(client)).resolves.toBeNull();
        }
        expect(onProtocolIntegrityError).not.toHaveBeenCalled();
        expect(onCommittedEvent).not.toHaveBeenCalled();
        expect(onSemanticToolInput).not.toHaveBeenCalled();
        const legitimate = (await authenticate(
          core,
          core.issueBootstrapTicket(),
        ))!;
        sendSecure(legitimate, semanticInputEvent());
        await expect(receiveSecure(legitimate)).resolves.toMatchObject({
          kind: "ack",
          payload: { ackedSourceSeq: 1 },
        });
        expect(onProtocolIntegrityError).not.toHaveBeenCalled();
        expect(onCommittedEvent).toHaveBeenCalledTimes(1);
        expect(onSemanticToolInput).toHaveBeenCalledTimes(1);
        legitimate.socket.destroy();
      } finally {
        await core.stop();
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("does not dispatch an earlier in-flight commit after a replacement connection proves an integrity fault", async () => {
    const root = mkdtempSync(
      resolve(tmpdir(), "paperclip-prp-integrity-commit-race-"),
    );
    let releaseCommit!: () => void;
    const commitBarrier = new Promise<void>((resolveCommit) => {
      releaseCommit = resolveCommit;
    });
    const onCommittedEvent = vi.fn(async () => commitBarrier);
    const onProtocolIntegrityError = vi.fn();
    const onSemanticToolInput = vi.fn(async () => ({ result: { ok: true } }));
    const core = new DurablePrpControlPlane({
      stateDirectory: root,
      identity,
      expectedRunnerVersion,
      expectedRunnerDigest,
      onCommittedEvent,
      onProtocolIntegrityError,
      onSemanticToolInput,
    });
    try {
      await core.start();
      const first = (await authenticate(core, core.issueBootstrapTicket()))!;
      sendSecure(first, semanticInputEvent());
      await vi.waitFor(() => expect(onCommittedEvent).toHaveBeenCalledTimes(1));
      const replacement = (await authenticate(core, first.leaseToken!))!;
      sendSecure(replacement, corruptSemanticInputDigest());
      await expect(receiveSecure(replacement)).resolves.toBeNull();
      expect(onProtocolIntegrityError).toHaveBeenCalledTimes(1);
      releaseCommit();
      await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
      expect(core.store.state.ackedSourceSeq).toBe(0);
      expect(core.store.state.committedEvents).toEqual([]);
      expect(onSemanticToolInput).not.toHaveBeenCalled();
    } finally {
      releaseCommit();
      await core.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not turn a missing semantic handler into an integrity fault", async () => {
    const root = mkdtempSync(
      resolve(tmpdir(), "paperclip-prp-integrity-no-handler-"),
    );
    const onProtocolIntegrityError = vi.fn();
    const core = new DurablePrpControlPlane({
      stateDirectory: root,
      identity,
      expectedRunnerVersion,
      expectedRunnerDigest,
      onProtocolIntegrityError,
    });
    try {
      await core.start();
      const client = (await authenticate(core, core.issueBootstrapTicket()))!;
      sendSecure(client, corruptSemanticInputDigest());
      await expect(receiveSecure(client)).resolves.toBeNull();
      expect(onProtocolIntegrityError).not.toHaveBeenCalled();
      expect(core.store.state.ackedSourceSeq).toBe(0);
    } finally {
      await core.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    new Error("database temporarily unavailable"),
    Object.assign(new Error("untrusted native_event_replay_conflict prose"), {
      code: "native_event_replay_conflict",
    }),
  ])(
    "keeps a non-typed commit failure retryable on the same authenticated authority (%s)",
    async (commitFailure) => {
      const root = mkdtempSync(
        resolve(tmpdir(), "paperclip-prp-transient-commit-"),
      );
      const onProtocolIntegrityError = vi.fn();
      const onCommittedEvent = vi
        .fn()
        .mockRejectedValueOnce(commitFailure)
        .mockResolvedValue(undefined);
      const onSemanticToolInput = vi.fn(async () => ({ result: { ok: true } }));
      const core = new DurablePrpControlPlane({
        stateDirectory: root,
        identity,
        expectedRunnerVersion,
        expectedRunnerDigest,
        onProtocolIntegrityError,
        onCommittedEvent,
        onSemanticToolInput,
      });
      try {
        await core.start();
        const first = (await authenticate(core, core.issueBootstrapTicket()))!;
        sendSecure(first, semanticInputEvent());
        await expect(receiveSecure(first)).resolves.toBeNull();
        expect(core.store.state.ackedSourceSeq).toBe(0);
        expect(onSemanticToolInput).not.toHaveBeenCalled();
        const retry = (await authenticate(core, first.leaseToken!))!;
        sendSecure(retry, semanticInputEvent());
        await expect(receiveSecure(retry)).resolves.toMatchObject({
          kind: "ack",
          payload: { ackedSourceSeq: 1 },
        });
        expect(onProtocolIntegrityError).not.toHaveBeenCalled();
        expect(onCommittedEvent).toHaveBeenCalledTimes(2);
        expect(onSemanticToolInput).toHaveBeenCalledTimes(1);
        retry.socket.destroy();
      } finally {
        await core.stop();
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("requires a fresh bootstrap to replace a v1 lease with v2 on the same authority", async () => {
    const root = mkdtempSync(
      resolve(tmpdir(), "paperclip-prp-version-bootstrap-"),
    );
    const core = new DurablePrpControlPlane({
      stateDirectory: root,
      identity,
      expectedRunnerVersion,
      expectedRunnerDigest,
    });
    const clients: AuthenticatedClient[] = [];
    try {
      await core.start();
      const first = (await authenticate(core, core.issueBootstrapTicket()))!;
      clients.push(first);
      expect(first.welcome.version).toBe(1);
      first.socket.destroy();
      const reconnect = (await authenticate(
        core,
        first.leaseToken!,
        identity,
        expectedRunnerDigest,
        undefined,
        false,
        2,
      ))!;
      clients.push(reconnect);
      expect(reconnect.welcome.version).toBe(1);
      reconnect.socket.destroy();
      // A replacement process has no in-memory lease. Its owner issues the
      // normal one-use bootstrap for the unchanged, validated run authority.
      const freshTicket = core.issueBootstrapTicket();
      const replacement = (await authenticate(
        core,
        freshTicket,
        identity,
        expectedRunnerDigest,
        undefined,
        false,
        2,
      ))!;
      clients.push(replacement);
      expect(replacement.welcome.version).toBe(2);
      expect(core.store.state.identity).toEqual(identity);
      expect(core.store.state.commands).toEqual([]);
      expect(core.store.state.committedEvents).toEqual([]);
      expect(
        await authenticate(
          core,
          freshTicket,
          identity,
          expectedRunnerDigest,
          undefined,
          false,
          2,
        ),
      ).toBeNull();
    } finally {
      for (const client of clients) client.socket.destroy();
      await core.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });
  it("exchanges a one-use bootstrap for a run-bound reconnect lease", async () => {
    const root = mkdtempSync(resolve(tmpdir(), "paperclip-prp-auth-"));
    const controlPlane = new DurablePrpControlPlane({
      stateDirectory: root,
      identity,
      expectedRunnerVersion,
      expectedRunnerDigest,
    });
    try {
      await controlPlane.start();
      const cancel = controlPlane.queueCommand(
        "run.cancel",
        { reason: "test" },
        "command-cancel-1",
      );
      expect(
        controlPlane.queueCommand(
          "run.cancel",
          { reason: "test" },
          "command-cancel-1",
        ),
      ).toEqual(cancel);
      expect(() =>
        controlPlane.queueCommand(
          "run.cancel",
          { reason: "different" },
          "command-cancel-1",
        ),
      ).toThrow("command replay conflicts");
      expect(() => controlPlane.queueCommand("unknown.command")).toThrow(
        "command is invalid",
      );
      const ticket = controlPlane.issueBootstrapTicket();
      const first = await authenticate(controlPlane, ticket);
      expect(first?.leaseToken).toEqual(expect.any(String));
      first?.socket.destroy();

      const reused = await authenticate(controlPlane, ticket);
      expect(reused).toBeNull();

      const lease = await authenticate(controlPlane, first!.leaseToken!);
      expect(lease).not.toBeNull();
      expect(lease?.leaseToken).toBeNull();
      lease?.socket.destroy();

      const wrongRun = await authenticate(
        controlPlane,
        controlPlane.issueBootstrapTicket(),
        {
          ...identity,
          runId: "00000000-0000-4000-8000-000000000999",
        },
      );
      expect(wrongRun).toBeNull();
    } finally {
      await controlPlane.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("delivers a large lossless result without copying its large input into the command", async () => {
    const root = mkdtempSync(resolve(tmpdir(), "paperclip-large-tool-result-"));
    const content = "日本語🦀".repeat(34_000) + "END";
    const args = { content };
    const handler = vi.fn(async () => ({ result: { content } }));
    const options = { stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest, onSemanticToolInput: handler };
    const core = new DurablePrpControlPlane(options);
    try {
      await core.start();
      const client = (await authenticate(core, core.issueBootstrapTicket()))!;
      const event = semanticInputEvent();
      const semantic = ((event.payload as any).payload as any).semantic_tool;
      semantic.input = args;
      semantic.content.digest = rawSemanticInputDigest(args);
      sendSecure(client, event);
      const frames = [await receiveSecure(client), await receiveSecure(client)];
      const wire = frames.find((frame) => frame?.kind === "command")!.payload as any;
      expect(wire.payload.result.content).toBe(content);
      expect(wire.payload.input).toBeUndefined();
      expect(wire.payload.inputDigest).toBe(rawSemanticInputDigest(args).slice("sha256:".length));
      expect(Buffer.byteLength(JSON.stringify(wire))).toBeLessThan(1024 * 1024);
      sendSecure(client, { protocol: "paperclip.runner", version: 1, kind: "command_result", payload: {
        commandId: wire.commandId, controllerSeq: wire.controllerSeq, commandType: wire.type,
        status: "completed", result: { status: "delivered", callId: "call-1" },
      } });
      await vi.waitFor(() => expect(core.store.state.commands[0]?.status).toBe("completed"));
      expect(core.semanticToolResultsSettled()).toBe(true);
      const savedDigest = core.store.state.commands[0]!.payload.inputDigest;
      core.store.state.commands[0]!.payload.inputDigest = `sha256:${"0".repeat(64)}`;
      expect(core.semanticToolResultsSettled()).toBe(false);
      core.store.state.commands[0]!.payload.inputDigest = savedDigest;
      const reopened = new DurablePrpControlPlane(options);
      expect(reopened.semanticToolResultsSettled()).toBe(true);
      await reopened.stop();
      expect(handler).toHaveBeenCalledTimes(1);
      client.socket.destroy();
    } finally { await core.stop(); rmSync(root, { recursive: true, force: true }); }
  });

  it("reports an oversized semantic result without exposing its content or redispatching", async () => {
    const root = mkdtempSync(resolve(tmpdir(), "paperclip-result-limit-"));
    const handler = vi.fn(async () => ({ result: { privateContent: "x".repeat(600_000) } }));
    const core = new DurablePrpControlPlane({ stateDirectory: root, identity,
      expectedRunnerVersion, expectedRunnerDigest, onSemanticToolInput: handler });
    try {
      await core.start();
      const client = (await authenticate(core, core.issueBootstrapTicket()))!;
      sendSecure(client, semanticInputEvent());
      await vi.waitFor(() => expect(core.semanticToolSettlementDiagnostics()).toMatchObject({
        persistenceFailed: true,
        failures: [{ callId: "call-1", operationId: "get_task_context", stage: "persist_result", code: "command_payload_too_large" }],
      }));
      expect(core.store.state.commands).toEqual([]);
      expect(core.semanticToolResultsSettled()).toBe(false);
      expect(JSON.stringify(core.semanticToolSettlementDiagnostics())).not.toContain("privateContent");
      expect(handler).toHaveBeenCalledOnce();
      client.socket.destroy();
    } finally { await core.stop(); rmSync(root, { recursive: true, force: true }); }
  });

  it.each(["before_dispatch", "during_effect"] as const)("settles only proven pre-dispatch cancellation (%s)", async (stage) => {
    const root = mkdtempSync(resolve(tmpdir(), "paperclip-tool-dispatch-boundary-"));
    const handler = vi.fn(async () => {
      if (stage === "before_dispatch") throw new SemanticToolNotDispatchedError();
      throw new Error("connection lost after possibly committing a write");
    });
    const core = new DurablePrpControlPlane({ stateDirectory: root, identity,
      expectedRunnerVersion, expectedRunnerDigest, onSemanticToolInput: handler });
    try {
      await core.start();
      const client = (await authenticate(core, core.issueBootstrapTicket()))!;
      sendSecure(client, semanticInputEvent());
      await receiveSecure(client);
      await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
      if (stage === "before_dispatch") {
        await vi.waitFor(() => expect(core.store.state.commands).toHaveLength(1));
        expect(core.store.state.commands[0]).toMatchObject({ type: "semantic_tool.result", payload: {
          callId: "call-1", isError: true, result: { error: { code: "semantic_tool_not_dispatched" } },
        } });
      } else {
        await vi.waitFor(() => expect(core.semanticToolSettlementDiagnostics()).toMatchObject({ persistenceFailed: true }));
        expect(core.store.state.commands).toEqual([]);
      }
      expect(core.semanticToolResultsSettled()).toBe(false);
      client.socket.destroy();
    } finally { await core.stop(); rmSync(root, { recursive: true, force: true }); }
  });

  it("retains an uncertain semantic outcome without redispatching after a coordinator restart", async () => {
    const root = mkdtempSync(resolve(tmpdir(), "paperclip-prp-recovery-"));
    let firstCalls = 0;
    const first = new DurablePrpControlPlane({
      stateDirectory: root,
      identity,
      expectedRunnerVersion,
      expectedRunnerDigest,
      onSemanticToolInput: async () => {
        firstCalls += 1;
        return new Promise(() => undefined);
      },
    });
    let leaseToken: string;
    try {
      await first.start();
      const client = await authenticate(first, first.issueBootstrapTicket());
      leaseToken = client!.leaseToken!;
      const validation = validatePrpEvent(semanticInputEvent().payload);
      expect(validation, JSON.stringify(validation)).toMatchObject({
        ok: true,
      });
      sendSecure(client!, semanticInputEvent());
      const ack = await receiveSecure(client!);
      expect(ack).toMatchObject({ kind: "ack" });
      expect(firstCalls).toBe(1);
      client?.socket.destroy();
    } finally {
      await first.stop();
    }

    let recoveredCalls = 0;
    const recovered = new DurablePrpControlPlane({
      stateDirectory: root,
      identity,
      expectedRunnerVersion,
      expectedRunnerDigest,
      onSemanticToolInput: async (call) => {
        recoveredCalls += 1;
        return {
          result: { ok: true, operationId: call.operationId },
        };
      },
    });
    try {
      await recovered.start();
      const client = await authenticate(recovered, leaseToken!);
      sendSecure(client!, semanticInputEvent());
      await expect(receiveSecure(client!)).resolves.toMatchObject({ kind: "ack" });
      expect(recoveredCalls).toBe(0);
      expect(recovered.semanticToolResultsSettled()).toBe(false);
      expect(recovered.semanticToolSettlementDiagnostics()).toMatchObject({
        pending: [{ callId: "call-1", operationId: "get_task_context" }], deliveries: [],
      });
      expect(recovered.store.state.commands.filter((entry) => entry.type === "semantic_tool.result")).toEqual([]);

      const tampered = semanticInputEvent(2);
      const tamperedEvent = tampered.payload as Record<string, unknown>;
      const tamperedPayload = tamperedEvent.payload as Record<string, unknown>;
      const tamperedSemantic = tamperedPayload.semantic_tool as Record<
        string,
        unknown
      >;
      tamperedSemantic.content = {
        ...(tamperedSemantic.content as Record<string, unknown>),
        digest: `sha256:${"0".repeat(64)}`,
      };
      sendSecure(client!, tampered);
      await expect(receiveSecure(client!)).resolves.toBeNull();
      client?.socket.destroy();
    } finally {
      await recovered.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not acknowledge an event before the caller commits it", async () => {
    const root = mkdtempSync(resolve(tmpdir(), "paperclip-prp-commit-order-"));
    const first = new DurablePrpControlPlane({
      stateDirectory: root,
      identity,
      expectedRunnerVersion,
      expectedRunnerDigest,
      onSemanticToolInput: async () => ({ result: { ok: true } }),
      onCommittedEvent: async () => {
        throw new Error("database commit failed");
      },
    });
    let leaseToken: string;
    try {
      await first.start();
      const client = await authenticate(first, first.issueBootstrapTicket());
      leaseToken = client!.leaseToken!;
      sendSecure(client!, semanticInputEvent());
      await expect(receiveSecure(client!)).resolves.toBeNull();
    } finally {
      await first.stop();
    }

    let committed = 0;
    const recovered = new DurablePrpControlPlane({
      stateDirectory: root,
      identity,
      expectedRunnerVersion,
      expectedRunnerDigest,
      onSemanticToolInput: async () => ({ result: { ok: true } }),
      onCommittedEvent: async () => {
        committed += 1;
      },
    });
    try {
      await recovered.start();
      const client = await authenticate(recovered, leaseToken!);
      expect(client?.welcome.payload).toMatchObject({ ackedSourceSeq: 0 });
      sendSecure(client!, semanticInputEvent());
      await expect(receiveSecure(client!)).resolves.toMatchObject({
        kind: "ack",
        payload: { ackedSourceSeq: 1 },
      });
      expect(committed).toBe(1);
      client?.socket.destroy();
    } finally {
      await recovered.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps a recovered runner attached when it reports an indeterminate command", async () => {
    const root = mkdtempSync(resolve(tmpdir(), "paperclip-prp-indeterminate-"));
    const controlPlane = new DurablePrpControlPlane({
      stateDirectory: root,
      identity,
      expectedRunnerVersion,
      expectedRunnerDigest,
    });
    try {
      await controlPlane.start();
      const journaled = controlPlane.queueCommand(
        "semantic_tool.result",
        { callId: "call-1" },
        "command-tool-1",
      );
      const client = await authenticate(
        controlPlane,
        controlPlane.issueBootstrapTicket(),
      );
      expect(client?.welcome.payload).toMatchObject({
        pendingCommands: [
          expect.objectContaining({ commandId: "command-tool-1" }),
        ],
      });
      controlPlane.queueCommand(
        "turn.interrupt",
        { turnId: "turn-1" },
        "command-interrupt-1",
      );

      // Exactly what runnerd replays after it is killed between journaling a
      // command and confirming its effect. Its durable contract promotes such a
      // command to `indeterminate` so that it is never executed twice.
      const indeterminateResult = {
        protocol: "paperclip.runner",
        version: 1,
        kind: "command_result",
        payload: {
          commandId: journaled.commandId,
          commandType: journaled.type,
          controllerSeq: journaled.controllerSeq,
          status: "indeterminate",
          result: {
            code: "execution_indeterminate",
            message:
              "runner recovered after journaling this command; it will not execute twice",
          },
        },
      };
      sendSecure(client!, indeterminateResult);

      // The authority has to accept that terminal status and hand out the next
      // command. Closing the connection instead strands the runner in a silent
      // reconnect loop that never re-reports its provider identity.
      await expect(receiveSecure(client!)).resolves.toMatchObject({
        kind: "command",
        payload: { commandId: "command-interrupt-1" },
      });
      expect(controlPlane.store.state.commands).toMatchObject([
        { commandId: "command-tool-1", status: "indeterminate" },
        { commandId: "command-interrupt-1", status: "pending" },
      ]);

      // The runner replays its journal on every reconnect, so the same
      // indeterminate result arrives again. It has to be absorbed as a
      // duplicate rather than treated as a conflicting result.
      sendSecure(client!, indeterminateResult);
      await expect(receiveSecure(client!)).resolves.toMatchObject({
        kind: "command",
        payload: { commandId: "command-interrupt-1" },
      });
      expect(controlPlane.store.state.duplicateCommandResults).toBe(1);

      client?.socket.destroy();
      await controlPlane.stop();

      // That result is now persisted, so a control plane restarted over the
      // same directory has to be able to read its own state back.
      const restarted = new DurablePrpControlPlane({
        stateDirectory: root,
        identity,
        expectedRunnerVersion,
        expectedRunnerDigest,
      });
      expect(restarted.store.state.commands).toMatchObject([
        { commandId: "command-tool-1", status: "indeterminate" },
        { commandId: "command-interrupt-1", status: "pending" },
      ]);
    } finally {
      await controlPlane.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("retains an old warm attach result replay lane when its result ACK is lost after core rotation", async () => {
    const root = mkdtempSync(
      resolve(tmpdir(), "paperclip-prp-attach-result-ack-loss-"),
    );
    const controlPlane = new DurablePrpControlPlane({
      stateDirectory: root,
      identity,
      expectedRunnerVersion,
      expectedRunnerDigest,
    });
    const nextIdentity = {
      ...identity,
      runId: "00000000-0000-4000-8000-000000000002",
      turnId: "turn-ack-loss-2",
      itemId: "item-ack-loss-2",
    };
    let client: AuthenticatedClient | null = null;
    let replay: AuthenticatedClient | null = null;
    try {
      await controlPlane.start();
      client = await authenticate(
        controlPlane,
        controlPlane.issueBootstrapTicket(),
      );
      expect(client).not.toBeNull();
      const command = controlPlane.queueCommand(
        "run.attach",
        {
          paperclipNextAuthority: {
            identity: nextIdentity,
            connection: {
              mode: "connect",
              connectUrl: controlPlane.connectUrl,
            },
          },
        },
        "command-attach-ack-loss",
        true,
      );
      await expect(receiveSecure(client!)).resolves.toMatchObject({
        kind: "command",
      });
      const leaseToken = client!.leaseToken!;
      const result = {
        protocol: "paperclip.runner",
        version: 1,
        kind: "command_result",
        payload: {
          commandId: command.commandId,
          commandType: command.type,
          controllerSeq: command.controllerSeq,
          status: "completed",
          result: { attached: true },
        },
      };
      sendSecure(client!, result);
      await vi.waitFor(() =>
        expect(controlPlane.store.state.commands[0]?.status).toBe("completed"),
      );
      expect(
        JSON.parse(readFileSync(controlPlane.store.path, "utf8")).commands[0]
          .result,
      ).toEqual(result.payload);
      // The result ACK remains unread on this lost connection. Observing the
      // result must not delete the old receipt or activate its new identity.
      controlPlane.rotateRunIdentity(nextIdentity);
      expect(controlPlane.store.state.identity).toEqual(identity);
      client!.socket.destroy();
      replay = await authenticate(controlPlane, leaseToken, identity);
      expect(
        replay,
        "the exact old result must remain replayable until authenticated new activation",
      ).not.toBeNull();
      sendSecure(replay!, result);
      await expect(receiveSecure(replay!)).resolves.toMatchObject({
        kind: "command_result_ack",
        payload: {
          commandId: command.commandId,
          controllerSeq: command.controllerSeq,
        },
      });
    } finally {
      client?.socket.destroy();
      replay?.socket.destroy();
      await controlPlane.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    "activate",
    "activate-v2",
    "foreign-receipt",
    "foreign-key",
    "old-event",
    "bootstrap",
    "bootstrap-v2",
    "bootstrap-before-result",
    "bootstrap-lost-welcome",
    "revoked-bootstrap",
    "expired-bootstrap",
    "revoked-live-peer",
    "expired-tombstone",
    "completed-replay",
    "completed-revoked",
    "completed-expired",
    "completed-foreign-key",
  ] as const)("keeps warm handoff authority closed across %s", async (mode) => {
    const selectedProtocol = mode.endsWith("-v2") ? 2 : 1;
    const authenticateVersion: typeof authenticate = (...args) => {
      args[6] = selectedProtocol;
      return authenticate(...args);
    };
    const root = mkdtempSync(
      resolve(tmpdir(), "paperclip-prp-attach-transition-"),
    );
    let externalCheckpoint: DurablePrpCheckpoint | undefined;
    let core = new DurablePrpControlPlane({
      stateDirectory: resolve(root, "control-plane"),
      identity,
      expectedRunnerVersion,
      expectedRunnerDigest,
    });
    const usesExternalPersistence = mode === "activate" || mode === "activate-v2";
    if (usesExternalPersistence) core.setCheckpointPersistence(async checkpoint => { externalCheckpoint = checkpoint; });
    const nextIdentity = {
      ...identity,
      runId: "00000000-0000-4000-8000-000000000002",
      turnId: "turn-transition-2",
      itemId: "item-transition-2",
    };
    let peer: AuthenticatedClient | null = null;
    let successor: AuthenticatedClient | null = null;
    try {
      await core.start();
      const unusedTicket = core.issueBootstrapTicket();
      peer = await authenticateVersion(core, core.issueBootstrapTicket());
      const oldToken = peer!.leaseToken!;
      core.persistRunAttachTemplate({ provider: { kind: "mock", run: "prior" } });
      core.persistPreparedLaunchConfiguration(identity, "prior-configuration");
      core.persistPreparedLaunchConfiguration(nextIdentity, "next-configuration");
      if (usesExternalPersistence) rmSync(resolve(root, "control-plane"), { recursive: true });
      const transitionCatalog = authorizedToolSetForProvider("acpx", denseToolCatalog(100, 200));
      const command = core.queueCommand(
        "run.attach",
        {
          provider: { kind: "mock", run: "next" },
          authorizedTools: transitionCatalog,
          paperclipNextAuthority: {
            identity: nextIdentity,
            connection: { mode: "connect", connectUrl: core.connectUrl },
          },
        },
        "command-transition",
        true,
      );
      await expect(receiveSecure(peer!)).resolves.toMatchObject({
        kind: "command",
      });
      const beforeResult = usesExternalPersistence ? null : readFileSync(core.store.path, "utf8");
      const result = {
        commandId: command.commandId,
        commandType: command.type,
        controllerSeq: command.controllerSeq,
        status: "completed",
        result: { attached: true },
      };
      sendSecure(peer!, {
        protocol: "paperclip.runner",
        version: selectedProtocol,
        kind: "command_result",
        payload: result,
      });
      const ack = await receiveSecure(peer!);
      const receipt = (ack!.payload as Record<string, unknown>)
        .warmTransition as Record<string, unknown>;
      const transitionId = receipt.transitionId as string;
      expect(core.store.state.identity).toEqual(identity);
      expect(() => core.queueCommand("turn.start", {})).toThrow(
        "exact cached attachment replay",
      );
      expect(() => core.issueBootstrapTicket()).toThrow(
        "explicit one-use bootstrap",
      );
      if (mode === "revoked-live-peer") {
        core.store.state.leases[
          core.store.state.warmTransition!.credentialId
        ]!.revokedAt = new Date().toISOString();
        sendSecure(peer!, {
          protocol: "paperclip.runner",
          version: selectedProtocol,
          kind: "command_result",
          payload: result,
        });
        expect(await peer!.reader.next()).toBeNull();
        expect(core.store.state.warmTransition?.phase).toBe("prepared");
        return;
      }
      peer!.socket.destroy();
      await core.stop();
      if (mode === "bootstrap-before-result")
        writeFileSync(core.store.path, beforeResult!);
      externalCheckpoint?.restoreSessionDirectory(root);
      core = new DurablePrpControlPlane({
        stateDirectory: resolve(root, "control-plane"),
        identity,
        expectedRunnerVersion,
        expectedRunnerDigest,
      });
      await core.start();
      if (mode === "foreign-receipt") {
        expect(
          await authenticateVersion(
            core,
            oldToken,
            nextIdentity,
            expectedRunnerDigest,
            "f".repeat(64),
          ),
        ).toBeNull();
      } else if (mode === "foreign-key") {
        expect(
          await authenticateVersion(
            core,
            unusedTicket,
            nextIdentity,
            expectedRunnerDigest,
            transitionId,
          ),
        ).toBeNull();
      } else if (mode === "old-event") {
        successor = await authenticateVersion(
          core,
          oldToken,
          identity,
          expectedRunnerDigest,
          transitionId,
        );
        sendSecure(successor!, {
          protocol: "paperclip.runner",
          version: selectedProtocol,
          kind: "event",
          payload: { sourceSeq: 1 },
        });
        expect(await successor!.reader.next()).toBeNull();
        expect(core.store.state.committedEvents).toEqual([]);
        expect(core.store.state.identity).toEqual(identity);
      } else if (mode.includes("bootstrap")) {
        const { status: _status, result: _result, ...wire } = command;
        const runnerState = {
          schema: "paperclip.runner.durable.state.warm-transition.v1",
          ...identity,
          ackedSourceSeq: receipt.oldAckedSourceSeq,
          nextSourceSeq: Number(receipt.oldAckedSourceSeq) + 1,
          outbox: [],
          pendingTerminalDelivery: null,
          warmTransition: {
            receipt,
            phase: "prepared",
            command: { ...wire, deadlineAt: null, precondition: null },
            result,
          },
        };
        const inspection = {
          controlPlaneState: core.store.state,
          runnerState,
          expectedNewIdentity: nextIdentity,
          expectedRunnerVersion,
          expectedRunnerDigest,
        };
        const beforeInspection = JSON.stringify([
          core.store.state,
          runnerState,
        ]);
        expect(inspectWarmRunTransition(inspection)).toMatchObject({
          receipt,
          runnerIdentity: identity,
          controllerIdentity: identity,
          phase:
            mode === "bootstrap-before-result" ? "awaiting_result" : "prepared",
        });
        expect(JSON.stringify([core.store.state, runnerState])).toBe(
          beforeInspection,
        );
        expect(
          inspectWarmRunTransition({
            ...inspection,
            expectedNewIdentity: identity,
          }),
        ).toBeNull();
        expect(
          inspectWarmRunTransition({
            ...inspection,
            expectedRunnerDigest: `sha256:${"b".repeat(64)}`,
          }),
        ).toBeNull();
        expect(
          inspectWarmRunTransition({
            ...inspection,
            now: Number(receipt.leaseExpiresAtUnixMs),
          }),
        ).toBeNull();
        expect(
          inspectWarmRunTransition({
            ...inspection,
            runnerState: { ...runnerState, outbox: [{}] },
          }),
        ).toBeNull();
        expect(
          inspectWarmRunTransition({
            ...inspection,
            runnerState: { ...runnerState, pendingProviderCleanup: {} },
          }),
        ).toBeNull();
        expect(
          inspectWarmRunTransition({
            ...inspection,
            runnerState: {
              ...runnerState,
              warmTransition: {
                ...runnerState.warmTransition,
                result: { ...result, status: "failed" },
              },
            },
          }),
        ).toBeNull();
        expect(() =>
          core.issueWarmTransitionBootstrapTicket({
            transitionId,
            runnerState: { ...runnerState, runId: nextIdentity.runId },
          }),
        ).toThrow("snapshot");
        const originalLease = structuredClone(
          Object.values(core.store.state.leases).find(
            (lease) =>
              lease.leaseId === receipt.leaseId && lease.revokedAt === null,
          )!,
        );
        if (mode === "revoked-bootstrap") {
          core.store.state.leases[originalLease.credentialId]!.revokedAt =
            new Date().toISOString();
          expect(() =>
            core.issueWarmTransitionBootstrapTicket({
              transitionId,
              runnerState,
            }),
          ).toThrow("not authorized");
        } else if (mode === "expired-bootstrap") {
          vi.spyOn(Date, "now").mockReturnValue(
            originalLease.expiresAtUnixMs + 1,
          );
          expect(() =>
            core.issueWarmTransitionBootstrapTicket({
              transitionId,
              runnerState,
            }),
          ).toThrow("not authorized");
        } else {
          let ticket = core.issueWarmTransitionBootstrapTicket({
            transitionId,
            runnerState,
          });
          if (mode === "bootstrap-before-result") {
            expect(core.store.state.warmTransition?.phase).toBe(
              "awaiting_result",
            );
            expect(core.getCommand(command.commandId)?.status).toBe("pending");
            await core.stop();
            core = new DurablePrpControlPlane({
              stateDirectory: resolve(root, "control-plane"),
              identity,
              expectedRunnerVersion,
              expectedRunnerDigest,
            });
            await core.start();
          }
          if (mode === "bootstrap-lost-welcome") {
            const attachWire = core.attachWireConnection.bind(core);
            let dropped = false;
            const wireSpy = vi
              .spyOn(core, "attachWireConnection")
              .mockImplementation((wire) =>
                attachWire({
                  onJson: wire.onJson.bind(wire),
                  onClose: wire.onClose.bind(wire),
                  close: wire.close.bind(wire),
                  sendJson: (value) => {
                    if (
                      !dropped &&
                      (value as { schema?: string }).schema ===
                        "paperclip.runner.secure-frame.v1"
                    ) {
                      dropped = true;
                      wire.close();
                      return;
                    }
                    wire.sendJson(value);
                  },
                }),
              );
            expect(
              await authenticateVersion(
                core,
                ticket,
                identity,
                expectedRunnerDigest,
                transitionId,
              ),
            ).toBeNull();
            expect(dropped).toBe(true);
            expect(
              await authenticateVersion(
                core,
                oldToken,
                identity,
                expectedRunnerDigest,
                transitionId,
              ),
            ).toBeNull();
            expect(
              await authenticateVersion(
                core,
                ticket,
                identity,
                expectedRunnerDigest,
                transitionId,
              ),
            ).toBeNull();
            wireSpy.mockRestore();
            ticket = core.issueWarmTransitionBootstrapTicket({
              transitionId,
              runnerState,
            });
          }
          successor = await authenticateVersion(
            core,
            ticket,
            identity,
            expectedRunnerDigest,
            transitionId,
          );
          expect(successor).not.toBeNull();
          expect(
            core.store.state.leases[
              core.store.state.warmTransition!.credentialId
            ],
          ).toMatchObject({
            leaseId: originalLease.leaseId,
            expiresAtUnixMs: originalLease.expiresAtUnixMs,
            revocationEpoch: originalLease.revocationEpoch,
          });
          expect(
            await authenticateVersion(
              core,
              oldToken,
              identity,
              expectedRunnerDigest,
              transitionId,
            ),
          ).toBeNull();
          expect(
            await authenticateVersion(
              core,
              ticket,
              identity,
              expectedRunnerDigest,
              transitionId,
            ),
          ).toBeNull();
          if (mode === "bootstrap-before-result")
            expect(core.getCommand(command.commandId)?.status).toBe("pending");
          sendSecure(successor!, {
            protocol: "paperclip.runner",
            version: selectedProtocol,
            kind: "command_result",
            payload: result,
          });
          await expect(receiveSecure(successor!)).resolves.toMatchObject({
            kind: "command_result_ack",
            payload: { warmTransition: receipt },
          });
          expect(core.getCommand(command.commandId)?.status).toBe("completed");
        }
      } else {
        successor = await authenticateVersion(
          core,
          oldToken,
          nextIdentity,
          expectedRunnerDigest,
          transitionId,
        );
        expect(successor).not.toBeNull();
        expect(core.store.state.identity).toEqual(nextIdentity);
        expect(core.preparedLaunchConfigurationId(nextIdentity)).toBe("next-configuration");
        core.persistPreparedLaunchConfiguration({ ...nextIdentity, runId: "third-run" }, "third-configuration");
        expect(core.preparedLaunchConfigurationId(identity)).toBeUndefined();
        expect(core.store.state.preparedLaunchConfigurations).toHaveLength(2);
        expect(core.store.state.runAttachTemplate).toEqual({ provider: { kind: "mock", run: "next" }, authorizedTools: transitionCatalog });
        expect(
          (successor!.welcome.payload as Record<string, unknown>)
            .pendingCommands,
        ).toEqual([]);
        expect(
          await authenticateVersion(
            core,
            oldToken,
            identity,
            expectedRunnerDigest,
            transitionId,
          ),
        ).toBeNull();
        const next = core.queueCommand(
          "session.snapshot",
          {},
          "next-snapshot",
          true,
        );
        expect(
          core.store.state.commandDeliveryCounts[next.commandId],
        ).toBeUndefined();
        sendSecure(successor!, {
          protocol: "paperclip.runner",
          version: selectedProtocol,
          kind: "warm_transition_activated",
          payload: { transitionId },
        });
        await expect(receiveSecure(successor!)).resolves.toMatchObject({
          kind: "warm_transition_activated_ack",
          payload: { transitionId },
        });
        await vi.waitFor(() =>
          expect(core.store.state.warmTransition).toBeUndefined(),
        );
        if (mode === "activate" || mode === "activate-v2") {
          expect(core.store.state.checkpointEventPolicy).toBe("control-v1");
        }
        expect(core.store.state.schema).toBe(
          "paperclip.runner.durable.control-plane-state.v2",
        );
        await expect(receiveSecure(successor!)).resolves.toMatchObject({
          kind: "command",
          payload: { commandId: next.commandId },
        });
        if (mode.startsWith("completed-")) {
          successor!.socket.destroy();
          const deliveriesBefore =
            core.store.state.commandDeliveryCounts[next.commandId];
          if (mode === "completed-revoked") {
            Object.values(core.store.state.leases).find(
              (lease) => lease.leaseId === receipt.leaseId,
            )!.revokedAt = new Date().toISOString();
          }
          if (mode === "completed-expired")
            vi.spyOn(Date, "now").mockReturnValue(
              Number(receipt.leaseExpiresAtUnixMs),
            );
          successor = await authenticateVersion(
            core,
            mode === "completed-foreign-key" ? unusedTicket : oldToken,
            nextIdentity,
            expectedRunnerDigest,
            transitionId,
          );
          if (mode !== "completed-replay") {
            expect(successor).toBeNull();
            expect(core.store.state.commandDeliveryCounts[next.commandId]).toBe(
              deliveriesBefore,
            );
            return;
          }
          expect(successor).not.toBeNull();
          expect(
            (successor!.welcome.payload as Record<string, unknown>)
              .pendingCommands,
          ).toEqual([]);
          expect(core.store.state.commandDeliveryCounts[next.commandId]).toBe(
            deliveriesBefore,
          );
          sendSecure(successor!, {
            protocol: "paperclip.runner",
            version: selectedProtocol,
            kind: "warm_transition_activated",
            payload: { transitionId },
          });
          await expect(receiveSecure(successor!)).resolves.toMatchObject({
            kind: "warm_transition_activated_ack",
            payload: { transitionId },
          });
          await expect(receiveSecure(successor!)).resolves.toMatchObject({
            kind: "command",
            payload: { commandId: next.commandId },
          });
        }
        if (mode === "expired-tombstone") {
          vi.spyOn(Date, "now").mockReturnValue(
            Number(receipt.leaseExpiresAtUnixMs) + 1,
          );
          core.issueBootstrapTicket();
          expect(Object.values(core.store.state.leases)).toHaveLength(0);
          vi.restoreAllMocks();
          successor!.socket.destroy();
          await core.stop();
          core = new DurablePrpControlPlane({
            stateDirectory: resolve(root, "control-plane"),
            identity: nextIdentity,
            expectedRunnerVersion,
            expectedRunnerDigest,
          });
          expect(core.getCommand(command.commandId)?.status).toBe("completed");
        }
      }
    } finally {
      vi.restoreAllMocks();
      peer?.socket.destroy();
      successor?.socket.destroy();
      await core.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails closed after a warm receipt rename when parent directory fsync fails", async () => {
    const root = mkdtempSync(
      resolve(tmpdir(), "paperclip-prp-transition-fsync-"),
    );
    const rootInode = nodeFs.statSync(root).ino;
    let core = new DurablePrpControlPlane({
      stateDirectory: root,
      identity,
      expectedRunnerVersion,
      expectedRunnerDigest,
    });
    let client: AuthenticatedClient | null = null;
    let replay: AuthenticatedClient | null = null;
    let syncSpy: { mockRestore(): void } | undefined;
    try {
      await core.start();
      client = await authenticate(core, core.issueBootstrapTicket());
      const token = client!.leaseToken!;
      const command = core.queueCommand(
        "run.attach",
        {
          paperclipNextAuthority: {
            identity: {
              ...identity,
              runId: "fsync-next",
              turnId: "fsync-turn",
              itemId: "fsync-item",
            },
            connection: { mode: "connect", connectUrl: core.connectUrl },
          },
        },
        "fsync-attach",
        true,
      );
      await receiveSecure(client!);
      const result = {
        protocol: "paperclip.runner",
        version: 1,
        kind: "command_result",
        payload: {
          commandId: command.commandId,
          commandType: command.type,
          controllerSeq: command.controllerSeq,
          status: "completed",
          result: { attached: true },
        },
      };
      const sync = nodeFs.fsyncSync;
      let injected = false;
      syncSpy = vi.spyOn(nodeFs, "fsyncSync").mockImplementation((fd) => {
        const metadata = nodeFs.fstatSync(fd);
        if (
          !injected &&
          metadata.isDirectory() &&
          metadata.ino === rootInode &&
          JSON.parse(readFileSync(core.store.path, "utf8")).warmTransition
            ?.phase === "prepared"
        ) {
          injected = true;
          throw new Error("fixture parent fsync failure after receipt rename");
        }
        sync(fd);
      });
      syncBuiltinESMExports();
      sendSecure(client!, result);
      expect(await client!.reader.next()).toBeNull();
      expect(injected).toBe(true);
      const disk = readFileSync(core.store.path, "utf8");
      expect(JSON.parse(disk).warmTransition.phase).toBe("prepared");
      expect(core.store.state.commands[0]?.status).toBe("pending");
      expect(() => core.queueCommand("turn.start", {})).toThrow(
        "indeterminate; reload",
      );
      expect(() => core.issueBootstrapTicket()).toThrow(
        "indeterminate; reload",
      );
      expect(readFileSync(core.store.path, "utf8")).toBe(disk);
      syncSpy.mockRestore();
      syncBuiltinESMExports();
      await core.stop();
      core = new DurablePrpControlPlane({
        stateDirectory: root,
        identity,
        expectedRunnerVersion,
        expectedRunnerDigest,
      });
      await core.start();
      replay = await authenticate(
        core,
        token,
        identity,
        expectedRunnerDigest,
        JSON.parse(disk).warmTransition.receipt.transitionId,
      );
      sendSecure(replay!, result);
      await expect(receiveSecure(replay!)).resolves.toMatchObject({
        kind: "command_result_ack",
      });
    } finally {
      syncSpy?.mockRestore();
      syncBuiltinESMExports();
      client?.socket.destroy();
      replay?.socket.destroy();
      await core.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["nonparticipant", "no-capability"] as const)(
    "rejects a held old authentication proof after warm preparation (%s)",
    async (mode) => {
      const root = mkdtempSync(
        resolve(tmpdir(), "paperclip-prp-transition-held-auth-"),
      );
      let release!: () => void;
      let entered!: () => void;
      const gate = new Promise<void>((resolveGate) => {
        release = resolveGate;
      });
      const held = new Promise<void>((resolveHeld) => {
        entered = resolveHeld;
      });
      let armed = false;
      const core = new DurablePrpControlPlane({
        stateDirectory: root,
        identity,
        expectedRunnerVersion,
        expectedRunnerDigest,
        beforeAuthenticatedConnection: async () => {
          if (armed) {
            entered();
            await gate;
          }
        },
      });
      let first: AuthenticatedClient | null = null;
      let participant: AuthenticatedClient | null = null;
      let pending: Promise<AuthenticatedClient | null> | undefined;
      try {
        await core.start();
        first = await authenticate(core, core.issueBootstrapTicket());
        const unrelatedToken = first!.leaseToken!;
        first!.socket.destroy();
        participant = await authenticate(core, core.issueBootstrapTicket());
        const command = core.queueCommand(
          "run.attach",
          {
            paperclipNextAuthority: {
              identity: {
                ...identity,
                runId: "held-next-run",
                turnId: "held-next-turn",
                itemId: "held-next-item",
              },
              connection: { mode: "connect", connectUrl: core.connectUrl },
            },
          },
          "held-proof-attach",
          true,
        );
        await receiveSecure(participant!);
        armed = true;
        pending = authenticate(
          core,
          mode === "nonparticipant" ? unrelatedToken : participant!.leaseToken!,
          identity,
          expectedRunnerDigest,
          undefined,
          mode === "no-capability",
        );
        await held;
        const result = {
          protocol: "paperclip.runner",
          version: 1,
          kind: "command_result",
          payload: {
            commandId: command.commandId,
            commandType: command.type,
            controllerSeq: command.controllerSeq,
            status: "completed",
            result: { attached: true },
          },
        };
        sendSecure(participant!, result);
        await expect(receiveSecure(participant!)).resolves.toMatchObject({
          kind: "command_result_ack",
        });
        release();
        expect(await pending).toBeNull();
        expect(core.activeRunnerConnectionCount()).toBe(1);
        sendSecure(participant!, result);
        await expect(receiveSecure(participant!)).resolves.toMatchObject({
          kind: "command_result_ack",
        });
        expect(core.store.state.identity).toEqual(identity);
      } finally {
        release();
        await pending
          ?.then((client) => client?.socket.destroy())
          .catch(() => undefined);
        first?.socket.destroy();
        participant?.socket.destroy();
        await core.stop();
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("delivers a fresh suspension after a rejected one on the same connection", async () => {
    const root = mkdtempSync(resolve(tmpdir(), "paperclip-prp-rejected-suspend-"));
    const controlPlane = new DurablePrpControlPlane({
      stateDirectory: root,
      identity,
      expectedRunnerVersion,
      expectedRunnerDigest,
    });
    try {
      await controlPlane.start();
      const rejected = controlPlane.queueCommand("runner.suspend", {}, "command-suspend-rejected");
      const client = await authenticate(controlPlane, controlPlane.issueBootstrapTicket());
      const retry = controlPlane.queueCommand("runner.suspend", {}, "command-suspend-retry", true);
      expect(controlPlane.store.state.commandDeliveryCounts[retry.commandId]).toBeUndefined();
      sendSecure(client!, {
        protocol: "paperclip.runner", version: 1, kind: "command_result",
        payload: {
          commandId: rejected.commandId, commandType: rejected.type, controllerSeq: rejected.controllerSeq,
          status: "failed",
          result: { code: "command_execution_failed", message: "ACPX session is not at a safe suspension point" },
        },
      });
      await expect(receiveSecure(client!)).resolves.toMatchObject({
        kind: "command_result_ack", payload: { commandId: "command-suspend-rejected", status: "failed" },
      });
      // The runner keeps serving after a rejected suspension, so the retry is
      // delivered on the same connection instead of waiting behind the fence.
      await expect(receiveSecure(client!)).resolves.toMatchObject({
        kind: "command", payload: { commandId: "command-suspend-retry" },
      });
      expect(controlPlane.store.state.commandDeliveryCounts[retry.commandId]).toBe(1);
      client?.socket.destroy();
    } finally {
      await controlPlane.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("acknowledges an indeterminate suspension in the Runner's journal status and keeps its fence", async () => {
    // A runnerd killed inside runner.suspend journals it as indeterminate. The
    // next runnerd replays it from the welcome as `failed` with
    // execution_indeterminate and then exits as suspended. Shipped Runners
    // compare the acknowledgement with their journal status and exited with
    // "terminal command result acknowledgement changed its durable identity".
    const root = mkdtempSync(resolve(tmpdir(), "paperclip-prp-indeterminate-suspend-"));
    const controlPlane = new DurablePrpControlPlane({
      stateDirectory: root,
      identity,
      expectedRunnerVersion,
      expectedRunnerDigest,
    });
    try {
      await controlPlane.start();
      const stale = controlPlane.queueCommand("runner.suspend", {}, "command-suspend-stale");
      const next = controlPlane.queueCommand("session.snapshot", {}, "command-snapshot-next");
      const client = await authenticate(controlPlane, controlPlane.issueBootstrapTicket());
      sendSecure(client!, {
        protocol: "paperclip.runner", version: 1, kind: "command_result",
        payload: {
          commandId: stale.commandId, commandType: stale.type, controllerSeq: stale.controllerSeq,
          status: "failed",
          result: {
            code: "execution_indeterminate",
            message: "runner recovered after journaling this command; it will not execute twice",
          },
        },
      });
      await expect(receiveSecure(client!)).resolves.toMatchObject({
        kind: "command_result_ack",
        payload: {
          commandId: "command-suspend-stale",
          commandType: "runner.suspend",
          controllerSeq: stale.controllerSeq,
          status: "indeterminate",
        },
      });
      expect(controlPlane.getCommand(stale.commandId)?.status).toBe("failed");
      // The Runner is leaving as suspended; nothing may follow on this connection.
      expect(controlPlane.store.state.commandDeliveryCounts[next.commandId]).toBeUndefined();
      client?.socket.destroy();
    } finally {
      await controlPlane.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("acknowledges terminal command results after persisting them", async () => {
    const root = mkdtempSync(resolve(tmpdir(), "paperclip-prp-terminal-ack-"));
    const controlPlane = new DurablePrpControlPlane({
      stateDirectory: root,
      identity,
      expectedRunnerVersion,
      expectedRunnerDigest,
    });
    try {
      await controlPlane.start();
      const command = controlPlane.queueCommand(
        "runner.suspend",
        {},
        "command-suspend-1",
      );
      const client = await authenticate(
        controlPlane,
        controlPlane.issueBootstrapTicket(),
      );
      const nextAuthorityCommand = controlPlane.queueCommand(
        "runner.drain",
        {},
        "command-after-suspend-1",
        true,
      );
      expect(
        controlPlane.store.state.commandDeliveryCounts[command.commandId],
      ).toBe(1);
      const terminalResult = {
        protocol: "paperclip.runner",
        version: 1,
        kind: "command_result",
        payload: {
          commandId: command.commandId,
          commandType: command.type,
          controllerSeq: command.controllerSeq,
          status: "completed",
          result: { suspended: true },
        },
      };

      sendSecure(client!, terminalResult);
      await expect(receiveSecure(client!)).resolves.toMatchObject({
        kind: "command_result_ack",
        payload: {
          commandId: "command-suspend-1",
          commandType: "runner.suspend",
          controllerSeq: command.controllerSeq,
          status: "completed",
        },
      });
      expect(controlPlane.store.state.commands).toMatchObject([
        { commandId: "command-suspend-1", status: "completed" },
        { commandId: "command-after-suspend-1", status: "pending" },
      ]);
      expect(
        controlPlane.store.state.commandDeliveryCounts[
          nextAuthorityCommand.commandId
        ],
      ).toBeUndefined();

      sendSecure(client!, terminalResult);
      await expect(receiveSecure(client!)).resolves.toMatchObject({
        kind: "command_result_ack",
        payload: { commandId: "command-suspend-1" },
      });
      expect(controlPlane.store.state.duplicateCommandResults).toBe(1);
      expect(
        controlPlane.store.state.commandDeliveryCounts[
          nextAuthorityCommand.commandId
        ],
      ).toBeUndefined();
      const leaseToken = client!.leaseToken!;
      client?.socket.destroy();
      const successor = await authenticate(controlPlane, leaseToken);
      expect(successor?.welcome.payload).toMatchObject({
        pendingCommands: [
          expect.objectContaining({
            commandId: nextAuthorityCommand.commandId,
          }),
        ],
      });
      successor?.socket.destroy();
    } finally {
      await controlPlane.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

it("retires late semantic receipts without overwriting a successor journal or replaying the write", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "runner-semantic-retirement-"));
  let release!: () => void;
  const held = new Promise<void>(resolveHeld => { release = resolveHeld; });
  const handler = vi.fn(async () => { await held; return { result: { committed: true } }; });
  const options = { stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest, onSemanticToolInput: handler };
  const core = new DurablePrpControlPlane(options);
  let successor: DurablePrpControlPlane | undefined;
  let client: AuthenticatedClient | null = null;
  let replay: AuthenticatedClient | null = null;
  try {
    await core.start();
    expect(() => core.retireSemanticToolCallbacks()).toThrow("drained, stopped ingress");
    client = await authenticate(core, core.issueBootstrapTicket());
    sendSecure(client!, semanticInputEvent());
    await vi.waitFor(() => expect(handler).toHaveBeenCalledOnce());
    await core.stop();
    await core.drainPendingConnectionProcessing();
    core.retireSemanticToolCallbacks();
    successor = new DurablePrpControlPlane(options);
    const command = successor.queueCommand("turn.stop", {}, "successor-stop");
    release();
    await new Promise<void>(resolveTurn => setImmediate(resolveTurn));
    const saved = JSON.parse(readFileSync(resolve(root, "control-plane-state.json"), "utf8"));
    expect(saved.commands.map((entry: { commandId: string }) => entry.commandId)).toEqual([command.commandId]);
    expect(successor.semanticToolResultsSettled()).toBe(false);
    await successor.start();
    replay = await authenticate(successor, successor.issueBootstrapTicket());
    sendSecure(replay!, semanticInputEvent());
    await vi.waitFor(() => expect(successor!.store.state.ackedSourceSeq).toBe(1));
    await new Promise<void>(resolveTurn => setImmediate(resolveTurn));
    expect(handler).toHaveBeenCalledOnce();
    expect(successor.store.state.commands.some(entry => entry.type === "semantic_tool.result")).toBe(false);
  } finally {
    release();
    client?.socket.destroy(); replay?.socket.destroy();
    await core.stop(); await core.drainPendingConnectionProcessing();
    await successor?.stop(); await successor?.drainPendingConnectionProcessing();
    rmSync(root, { recursive: true, force: true });
  }
});

describe("host-tool callback orphaned by a server restart", () => {
  // Incident shape: a callback started at 14:29:25, the server restarted at
  // 14:29:28 before it returned, the replacement controller adopted the runner
  // and the provider turn completed at 14:38:26. Close then needs every
  // admitted callback's durable result (`semanticToolResultsSettled`).
  const startedAt = "2026-11-10T14:29:25.000Z";
  const turnCompletedAt = "2026-11-10T14:38:26.000Z";
  type RecoveryCall = Parameters<NonNullable<ConstructorParameters<typeof DurablePrpControlPlane>[0]["recoverSemanticToolInput"]>>[0];

  function callbackInput(operationId: string, callId: string): Record<string, unknown> {
    const event = semanticInputEvent(1, { name: "submit_report", arguments: { draft: true } });
    const payload = event.payload as Record<string, unknown>;
    payload.emittedAt = startedAt;
    const tool = (payload.payload as Record<string, unknown>).semantic_tool as Record<string, unknown>;
    tool.operationId = operationId;
    tool.callId = callId;
    return event;
  }

  function turnCompleted(sourceSeq: number): Record<string, unknown> {
    const event = semanticInputEvent(sourceSeq);
    const payload = event.payload as Record<string, unknown>;
    payload.sourceEventId = `turn-completed-${sourceSeq}`;
    payload.eventType = "turn.completed";
    payload.emittedAt = turnCompletedAt;
    payload.payload = { status: "completed" };
    return event;
  }

  // The server's recovery (SessionAuthorityEpoch.recover): replay a durable
  // receipt, else settle a callback whose owner is gone. These tools keep no
  // receipt, so the authority returns null, as PaperclipRunnerToolAuthority does.
  const serverRecovery = (authorityRecover: () => Promise<{ result: unknown } | null> = async () => null) =>
    vi.fn((call: RecoveryCall) => recoverToolCallback({ runId: call.correlation.runId, admission: call.admission,
      call: { tool: call.operationId, callId: call.callId, arguments: call.input }, recover: authorityRecover }));

  async function restartWithPendingCallback(operationId: string, callId: string, dispatch: () => Promise<{ result: unknown }>) {
    const root = mkdtempSync(resolve(tmpdir(), "runner-orphaned-callback-"));
    const options = { stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest };
    const original = new DurablePrpControlPlane({ ...options, onSemanticToolInput: dispatch });
    await original.start();
    const client = (await authenticate(original, original.issueBootstrapTicket()))!;
    sendSecure(client, callbackInput(operationId, callId));
    expect((await receiveSecure(client))!.kind).toBe("ack");
    // The server restarts 3s later: the controller detaches and retires its
    // callback journal writer before the callback returns.
    await original.stop();
    await original.drainPendingConnectionProcessing();
    original.retireSemanticToolCallbacks();
    client.socket.destroy();
    return { root, options, leaseToken: client.leaseToken! };
  }

  // The adopted runner resumes after the callback input the old controller ACKed.
  const resumeRunner = (core: DurablePrpControlPlane, leaseToken: string) =>
    authenticate(core, leaseToken, identity, expectedRunnerDigest, undefined, false, 1, 1);

  async function settle(core: DurablePrpControlPlane, runner: AuthenticatedClient) {
    const command = (await receiveSecure(runner))!;
    expect(command).toMatchObject({ kind: "command", payload: { type: "semantic_tool.result" } });
    const payload = command.payload as Record<string, unknown>;
    // runnerd accepts a late result after its turn closed (`settled_after_turn`).
    sendSecure(runner, { protocol: "paperclip.runner", version: 1, kind: "command_result", payload: {
      commandId: payload.commandId, commandType: payload.type, controllerSeq: payload.controllerSeq,
      status: "completed", result: { status: "settled_after_turn", callId: (payload.payload as Record<string, unknown>).callId },
    } });
    await vi.waitFor(() => expect(core.commandOutcome(String(payload.commandId))?.status).toBe("completed"));
    await core.flushCheckpoint();
    return payload.payload as Record<string, unknown>;
  }

  it.each([
    // An assigned app tool call, adopted after the restart.
    { operationId: "paperclip_call_assigned_tool", callId: "exec-d7e28482-f90d-48e6-abdd-c8a0a94dbfb0" },
    // A connection search, adopted after a later restart.
    { operationId: "connections_search", callId: "exec-0c3b0462-a1e1-488a-a4ee-e4748f30ce29" },
  ])("settles $operationId as interrupted after the turn completed, so close drains", async ({ operationId, callId }) => {
    // The earlier server process owned this dispatch; it never returns here.
    const { root, options, leaseToken } = await restartWithPendingCallback(operationId, callId,
      () => new Promise<{ result: unknown }>(() => undefined));
    const authorityRecover = vi.fn(async () => null);
    const recover = serverRecovery(authorityRecover);
    const redispatch = vi.fn(async () => ({ result: "must not execute again" }));
    const replacement = new DurablePrpControlPlane({ ...options, onSemanticToolInput: redispatch, recoverSemanticToolInput: recover });
    try {
      await replacement.start();
      const runner = (await resumeRunner(replacement, leaseToken))!;
      sendSecure(runner, turnCompleted(2));
      expect((await receiveSecure(runner))!.kind).toBe("ack");
      expect(replacement.semanticToolResultsSettled()).toBe(false);
      await replacement.recoverPendingSemanticInputs();
      expect(recover).toHaveBeenCalledWith(expect.objectContaining({ callId, operationId, admission: "earlier_controller" }));
      expect(authorityRecover).toHaveBeenCalledOnce();
      const delivered = await settle(replacement, runner);
      expect(delivered).toMatchObject({ callId, operationId, isError: true,
        result: { error: { code: TOOL_CALLBACK_INTERRUPTED_CODE, outcome: "unknown", retryable: false } } });
      expect(delivered).not.toHaveProperty("admission");
      expect(redispatch).not.toHaveBeenCalled();
      // Close requires exactly this to prove the provider drained.
      expect(replacement.semanticToolResultsSettled()).toBe(true);
      runner.socket.destroy();
    } finally {
      await replacement.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("replays a durable receipt instead of settling the callback as interrupted", async () => {
    const callId = "exec-receipted";
    const { root, options, leaseToken } = await restartWithPendingCallback("call_api", callId,
      () => new Promise<{ result: unknown }>(() => undefined));
    const recover = serverRecovery(async () => ({ result: { saved: "receipt" } }));
    const replacement = new DurablePrpControlPlane({ ...options, recoverSemanticToolInput: recover });
    try {
      await replacement.start();
      const runner = (await resumeRunner(replacement, leaseToken))!;
      await replacement.recoverPendingSemanticInputs();
      expect(await settle(replacement, runner)).toMatchObject({ callId, isError: false, result: { saved: "receipt" } });
      expect(replacement.semanticToolResultsSettled()).toBe(true);
      runner.socket.destroy();
    } finally {
      await replacement.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    { admission: "earlier_controller" as const, settles: true },
    { admission: "this_controller" as const, settles: false },
  ])("treats an authority's unknown outcome by owner ($admission)", async ({ admission, settles }) => {
    // The receipt owner proves the effect may have happened, with no result.
    const unknown = Object.assign(new Error("paperclip_runner_instruction_outcome_unknown"), { code: "semantic_tool_outcome_unknown" });
    const call = { runId: identity.runId, admission, call: { tool: "update_agent_instructions", callId: `exec-unknown-${admission}`, arguments: {} },
      recover: async () => { throw unknown; } };
    if (settles) {
      await expect(recoverToolCallback(call)).resolves.toMatchObject({ isError: true,
        result: { error: { code: TOOL_CALLBACK_INTERRUPTED_CODE, outcome: "unknown" } } });
    } else {
      // A callback this controller owns keeps the earlier fail-closed rejection.
      await expect(recoverToolCallback(call)).rejects.toBe(unknown);
    }
    // Any other rejection is never turned into a settlement.
    await expect(recoverToolCallback({ ...call, recover: async () => { throw new Error("authority unavailable"); } }))
      .rejects.toThrow("authority unavailable");
  });

  it("keeps a callback pending while this process still runs it", async () => {
    const callId = "exec-still-running";
    // This process still owns the dispatch (for example a session recreated in
    // the same server). Its owner is alive, so it is never settled as abandoned.
    let finish!: (value: { result: unknown }) => void;
    const running = dispatchToolCallback(identity.runId, callId,
      () => new Promise<{ result: unknown }>(resolveCall => { finish = resolveCall; }));
    const { root, options, leaseToken } = await restartWithPendingCallback("paperclip_call_assigned_tool", callId, () => running);
    const recover = serverRecovery();
    const replacement = new DurablePrpControlPlane({ ...options, recoverSemanticToolInput: recover });
    try {
      await replacement.start();
      const runner = (await resumeRunner(replacement, leaseToken))!;
      await replacement.recoverPendingSemanticInputs();
      expect(recover).toHaveBeenCalledWith(expect.objectContaining({ callId, admission: "earlier_controller" }));
      expect(replacement.store.state.commands).toEqual([]);
      expect(replacement.semanticToolResultsSettled()).toBe(false);
      // Once that owner finishes, its retired journal cannot record the
      // result, so the next recovery pass settles the callback.
      expect(toolCallbackRunningInThisProcess(identity.runId, callId)).toBe(true);
      finish({ result: "late" });
      await running;
      expect(toolCallbackRunningInThisProcess(identity.runId, callId)).toBe(false);
      await replacement.recoverPendingSemanticInputs();
      expect(await settle(replacement, runner)).toMatchObject({ callId,
        result: { error: { code: TOOL_CALLBACK_INTERRUPTED_CODE } } });
      expect(replacement.semanticToolResultsSettled()).toBe(true);
      runner.socket.destroy();
    } finally {
      await replacement.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps a callback this controller dispatched pending when its dispatcher rejected", async () => {
    const root = mkdtempSync(resolve(tmpdir(), "runner-own-callback-"));
    const recover = serverRecovery();
    const core = new DurablePrpControlPlane({ stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest,
      // A rejected dispatcher does not prove that its effect rolled back.
      onSemanticToolInput: () => dispatchToolCallback(identity.runId, "call-1", async () => { throw new Error("uncertain"); }),
      recoverSemanticToolInput: recover });
    try {
      await core.start();
      const client = (await authenticate(core, core.issueBootstrapTicket()))!;
      sendSecure(client, semanticInputEvent());
      expect((await receiveSecure(client))!.kind).toBe("ack");
      await vi.waitFor(() => expect(core.semanticToolSettlementDiagnostics()).toMatchObject({ failures: [expect.anything()] }));
      expect(toolCallbackRunningInThisProcess(identity.runId, "call-1")).toBe(false);
      expect(toolCallbackOwnedByThisProcess(identity.runId, "call-1")).toBe(true);
      await core.recoverPendingSemanticInputs();
      expect(recover).toHaveBeenCalledWith(expect.objectContaining({ callId: "call-1", admission: "this_controller" }));
      expect(core.store.state.commands).toEqual([]);
      expect(core.semanticToolResultsSettled()).toBe(false);
      client.socket.destroy();
    } finally {
      await core.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reuses an unexecuted cleanup turn.stop, trims trailing probes, and recovers interrupted ready cleanup stops", async () => {
    const setupCore = (suffix: string) => {
      const root = mkdtempSync(resolve(tmpdir(), `runner-cleanup-stop-${suffix}-`));
      const core = new DurablePrpControlPlane({
        stateDirectory: root,
        identity,
        expectedRunnerVersion,
        expectedRunnerDigest,
      });
      const store = core.store as WritableCoreStore;
      const candidate = structuredClone(store.state);
      const suspendCommand = {
        schema: "paperclip.prp.command.v3" as const,
        commandId: "cmd-suspend-1",
        controllerSeq: 1,
        type: "runner.suspend",
        payload: {},
        status: "completed" as const,
        issuedAt: "2026-12-12T10:00:00.000Z",
        result: { commandId: "cmd-suspend-1", controllerSeq: 1, commandType: "runner.suspend", status: "completed", result: {} },
      };
      candidate.commands = [suspendCommand];
      store.commit(candidate);
      return { root, core, store };
    };

    const baseRunnerState = (overrides: Record<string, unknown> = {}) => ({
      schema: "paperclip.runner.durable.state.v1",
      ...identity,
      lifecycle: "suspended",
      lastControllerCommandSeq: 1,
      outbox: [],
      pendingTerminalDelivery: null,
      pendingProviderCleanup: {
        commandId: "cmd-suspend-1",
        controllerSeq: 1,
        commandType: "runner.suspend",
        lifecycle: "suspended",
      },
      processedCommands: {
        "cmd-suspend-1": { commandId: "cmd-suspend-1", controllerSeq: 1, commandType: "runner.suspend", status: "completed" },
      },
      ...overrides,
    });

    // 1. Reuses an unexecuted pending turn.stop at seq+1 while dropping trailing probes past it.
    {
      const { root, core } = setupCore("reuse");
      try {
        const reused = core.queueCommand("turn.stop", {}, "cmd-existing-stop");
        core.queueCommand("session.open", {}, "cmd-trailing-open");
        const chosen = core.prepareTurnStopForProviderCleanup(baseRunnerState());
        expect(chosen).toBe(reused.commandId);
        expect(core.store.state.commands.map(c => c.commandId)).toEqual(["cmd-suspend-1", "cmd-existing-stop"]);
      } finally {
        await core.stop();
        rmSync(root, { recursive: true, force: true });
      }
    }

    // 2. Recovers ready-before-begin_command (reuses turn.stop at seq 2) and ready-after-begin_command (queues new turn.stop at seq 3).
    {
      const { root, core } = setupCore("ready-crash");
      try {
        const firstStop = core.queueCommand("turn.stop", {}, "cmd-stop-1");
        core.queueCommand("session.open", {}, "cmd-open-1");

        // Crash before begin_command: lifecycle="ready", cursor still at 1.
        const reused = core.prepareTurnStopForProviderCleanup(baseRunnerState({ lifecycle: "ready", lastControllerCommandSeq: 1 }));
        expect(reused).toBe(firstStop.commandId);
        expect(core.store.state.commands.map(c => c.commandId)).toEqual(["cmd-suspend-1", "cmd-stop-1"]);

        // Re-queue session.open, then simulate crash after begin_command for cmd-stop-1 (cursor at 2, pending in processedCommands).
        core.queueCommand("session.open", {}, "cmd-open-2");
        const nextStopId = core.prepareTurnStopForProviderCleanup(baseRunnerState({
          lifecycle: "ready",
          lastControllerCommandSeq: 2,
          processedCommands: {
            "cmd-suspend-1": { commandId: "cmd-suspend-1", controllerSeq: 1, commandType: "runner.suspend", status: "completed" },
            "cmd-stop-1": { commandId: "cmd-stop-1", controllerSeq: 2, commandType: "turn.stop", status: "pending" },
          },
        }));
        expect(nextStopId).not.toBe(firstStop.commandId);
        expect(core.store.state.commands.map(c => ({ id: c.commandId, type: c.type, seq: c.controllerSeq }))).toEqual([
          { id: "cmd-suspend-1", type: "runner.suspend", seq: 1 },
          { id: "cmd-stop-1", type: "turn.stop", seq: 2 },
          { id: nextStopId, type: "turn.stop", seq: 3 },
        ]);
      } finally {
        await core.stop();
        rmSync(root, { recursive: true, force: true });
      }
    }

    // 3. Rejects interrupted non-stop commands and unsafe trailing commands.
    {
      const { root, core } = setupCore("reject");
      try {
        core.queueCommand("session.open", {}, "cmd-open-interrupted");
        expect(() => core.prepareTurnStopForProviderCleanup(baseRunnerState({
          lifecycle: "ready",
          lastControllerCommandSeq: 2,
          processedCommands: {
            "cmd-suspend-1": { commandId: "cmd-suspend-1", controllerSeq: 1, commandType: "runner.suspend", status: "completed" },
            "cmd-open-interrupted": { commandId: "cmd-open-interrupted", controllerSeq: 2, commandType: "session.open", status: "pending" },
          },
        }))).toThrow();
      } finally {
        await core.stop();
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  it("defers checkpoint flush on quiesceForWarmAttach session.snapshot results and coalesces them into the next command write", async () => {
    const root = mkdtempSync(resolve(tmpdir(), "runner-quiesce-snapshot-defer-"));
    const core = new DurablePrpControlPlane({
      stateDirectory: root,
      identity,
      expectedRunnerVersion,
      expectedRunnerDigest,
    });
    const persisted: DurablePrpCheckpoint[] = [];
    core.setCheckpointPersistence(async checkpoint => {
      persisted.push(checkpoint);
    });
    let stateChanges = 0;
    const unsubscribe = core.onReadableStateChange(() => {
      stateChanges += 1;
    });
    let client: AuthenticatedClient | null = null;
    try {
      await core.start();
      client = (await authenticate(core, core.issueBootstrapTicket()))!;
      const baselineFlushes = persisted.length;

      const probe1 = core.queueCommand("session.snapshot", { quiesceForWarmAttach: true }, "cmd_quiesce_1", true);
      expect(await receiveSecure(client)).toMatchObject({ kind: "command", payload: { commandId: "cmd_quiesce_1" } });
      expect(persisted.length).toBe(baselineFlushes + 1);

      const changesBeforeResult = stateChanges;
      sendSecure(client, {
        protocol: "paperclip.runner",
        version: 1,
        kind: "command_result",
        payload: {
          commandId: probe1.commandId,
          commandType: "session.snapshot",
          controllerSeq: probe1.controllerSeq,
          status: "completed",
          result: { warmAttachReady: true, warmAttachBlockers: [] },
        },
      });
      await vi.waitFor(() => expect(core.getCommand(probe1.commandId)?.status).toBe("completed"));
      expect(stateChanges).toBeGreaterThan(changesBeforeResult);
      expect(persisted.length).toBe(baselineFlushes + 1);

      const probe2 = core.queueCommand("session.snapshot", { quiesceForWarmAttach: true }, "cmd_quiesce_2", true);
      expect(await receiveSecure(client)).toMatchObject({ kind: "command", payload: { commandId: "cmd_quiesce_2" } });
      expect(persisted.length).toBe(baselineFlushes + 2);
      const coalesced = decodeDurablePrpCheckpoint(persisted.at(-1)!.records);
      const savedProbe1 = JSON.parse(coalesced.records.get(`command:${probe1.controllerSeq}`) ?? "{}") as { status?: string };
      const savedProbe2 = JSON.parse(coalesced.records.get(`command:${probe2.controllerSeq}`) ?? "{}") as { status?: string };
      expect(savedProbe1.status).toBe("completed");
      expect(savedProbe2.status).toBe("pending");

      sendSecure(client, {
        protocol: "paperclip.runner",
        version: 1,
        kind: "command_result",
        payload: {
          commandId: probe2.commandId,
          commandType: "session.snapshot",
          controllerSeq: probe2.controllerSeq,
          status: "completed",
          result: { warmAttachReady: true, warmAttachBlockers: [] },
        },
      });
      await vi.waitFor(() => expect(core.getCommand(probe2.commandId)?.status).toBe("completed"));
      expect(persisted.length).toBe(baselineFlushes + 2);

      const openCmd = core.queueCommand("session.open", {}, "cmd_open_flush", true);
      expect(await receiveSecure(client)).toMatchObject({ kind: "command", payload: { commandId: "cmd_open_flush" } });
      expect(persisted.length).toBe(baselineFlushes + 3);
      sendSecure(client, {
        protocol: "paperclip.runner",
        version: 1,
        kind: "command_result",
        payload: {
          commandId: openCmd.commandId,
          commandType: "session.open",
          controllerSeq: openCmd.controllerSeq,
          status: "completed",
          result: { ok: true },
        },
      });
      await vi.waitFor(() => expect(persisted.length).toBe(baselineFlushes + 4));
      expect(core.getCommand(openCmd.commandId)?.status).toBe("completed");
    } finally {
      unsubscribe();
      client?.socket.destroy();
      await core.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("records persistence failure instead of throwing when recovered semantic tool result exceeds command journal limit", async () => {
    const root = mkdtempSync(resolve(tmpdir(), "paperclip-recover-result-limit-"));
    const options = { stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest };
    const first = new DurablePrpControlPlane({
      ...options,
      onSemanticToolInput: async () => new Promise(() => undefined),
    });
    let leaseToken: string;
    try {
      await first.start();
      const client = (await authenticate(first, first.issueBootstrapTicket()))!;
      leaseToken = client.leaseToken!;
      sendSecure(client, semanticInputEvent());
      expect((await receiveSecure(client))!.kind).toBe("ack");
      client.socket.destroy();
    } finally {
      await first.stop();
      await first.drainPendingConnectionProcessing();
      first.retireSemanticToolCallbacks();
    }

    const recovered = new DurablePrpControlPlane({
      ...options,
      recoverSemanticToolInput: async () => ({ result: { privateContent: "x".repeat(600_000) } }),
    });
    try {
      await recovered.start();
      const runner = (await authenticate(recovered, leaseToken, identity, expectedRunnerDigest, undefined, false, 1, 1))!;
      await expect(recovered.recoverPendingSemanticInputs()).resolves.toBeUndefined();
      expect(recovered.semanticToolSettlementDiagnostics()).toMatchObject({
        persistenceFailed: true,
        failures: [{ callId: "call-1", operationId: "get_task_context", stage: "persist_result", code: "command_payload_too_large" }],
      });
      expect(recovered.semanticToolResultsSettled()).toBe(false);
      runner.socket.destroy();
    } finally {
      await recovered.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("treats runner-expired semantic tool calls (semantic_tool_result_expired) as settled, including late callbacks", async () => {
    const root = mkdtempSync(resolve(tmpdir(), "paperclip-expired-semantic-tool-"));
    let finishLate!: (value: { result: unknown }) => void;
    const core = new DurablePrpControlPlane({
      stateDirectory: root,
      identity,
      expectedRunnerVersion,
      expectedRunnerDigest,
      onSemanticToolInput: () => new Promise<{ result: unknown }>((resolveCall) => { finishLate = resolveCall; }),
    });
    try {
      await core.start();
      const client = (await authenticate(core, core.issueBootstrapTicket()))!;
      sendSecure(client, semanticInputEvent(1));
      expect((await receiveSecure(client))!.kind).toBe("ack");
      expect(core.semanticToolResultsSettled()).toBe(false);

      // Simulate runnerd expiring the closed-turn pending call on turn.start / run.attach.
      const base = semanticInputEvent(2);
      const basePayload = base.payload as Record<string, unknown>;
      const expiredDiagnostic = {
        ...base,
        payload: {
          ...basePayload,
          sourceEventId: "evt_expired_1",
          eventType: "harness.diagnostic",
          payload: {
            provider: "codex",
            code: "semantic_tool_result_expired",
            severity: "warning",
            calls: [{ callId: "call-1", operationId: "get_task_context" }],
          },
        },
      };
      sendSecure(client, expiredDiagnostic);
      expect((await receiveSecure(client))!.kind).toBe("ack");

      // Late callback finishes after runner already expired the call: must not wedge settlement.
      finishLate({ result: { ok: true } });
      await vi.waitFor(() => expect(core.semanticToolResultsSettled()).toBe(true), { timeout: 2_000 });
      client.socket.destroy();
    } finally {
      await core.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("retains semantic_tool_result_expired evidence across full event-window eviction while an expired callback remains pending", async () => {
    const root = mkdtempSync(resolve(tmpdir(), "paperclip-expired-window-eviction-"));
    let finishLate!: (value: { result: unknown }) => void;
    const core = new DurablePrpControlPlane({
      stateDirectory: root,
      identity,
      expectedRunnerVersion,
      expectedRunnerDigest,
      onSemanticToolInput: () => new Promise<{ result: unknown }>((resolveCall) => { finishLate = resolveCall; }),
    });
    try {
      await core.start();
      const client = (await authenticate(core, core.issueBootstrapTicket()))!;
      sendSecure(client, semanticInputEvent(1));
      expect((await receiveSecure(client))!.kind).toBe("ack");
      expect(core.semanticToolResultsSettled()).toBe(false);

      const base = semanticInputEvent(2);
      const basePayload = base.payload as Record<string, unknown>;
      sendSecure(client, {
        ...base,
        payload: {
          ...basePayload,
          sourceEventId: "evt_expired_window_1",
          eventType: "harness.diagnostic",
          payload: {
            provider: "codex",
            code: "semantic_tool_result_expired",
            severity: "warning",
            calls: [{ callId: "call-1", operationId: "get_task_context" }],
          },
        },
      });
      expect((await receiveSecure(client))!.kind).toBe("ack");
      expect(core.semanticToolResultsSettled()).toBe(true);

      // Fill past the 4,096-event window while the expired callback is still running.
      const fillerEvents = Array.from({ length: 4094 }, (_, index) => {
        const sourceSeq = index + 3;
        const deltaBase = semanticInputEvent(sourceSeq);
        const deltaPayload = deltaBase.payload as Record<string, unknown>;
        const envelope = {
          ...deltaBase,
          payload: {
            ...deltaPayload,
            sourceEventId: `evt_filler_${sourceSeq}`,
            eventType: "harness.diagnostic",
            payload: {},
          },
        };
        return {
          sourceSeq,
          sourceEventId: `evt_filler_${sourceSeq}`,
          eventType: "harness.diagnostic",
          priority: 0 as const,
          envelope,
          deliveryCount: 1,
          logicalEffectCount: 1 as const,
        };
      });
      core.store.state.committedEvents.push(...fillerEvents);
      core.store.state.ackedSourceSeq = 4096;

      for (const nextSeq of [4097, 4098]) {
        const nextBase = semanticInputEvent(nextSeq);
        const nextPayload = nextBase.payload as Record<string, unknown>;
        sendSecure(client, {
          ...nextBase,
          payload: {
            ...nextPayload,
            sourceEventId: `evt_after_window_${nextSeq}`,
            eventType: "harness.diagnostic",
            payload: {},
          },
        });
        expect((await receiveSecure(client))!.kind).toBe("ack");
      }

      expect(core.store.state.committedEvents).toHaveLength(4096);
      expect(core.store.state.committedEvents.some((event) => event.sourceSeq === 1)).toBe(false);
      // Even after the input event is evicted, the expiry diagnostic must stay so the still-pending callback remains settled.
      expect(core.semanticToolResultsSettled()).toBe(true);

      finishLate({ result: { ok: true } });
      await vi.waitFor(() => expect(core.semanticToolResultsSettled()).toBe(true), { timeout: 2_000 });
      client.socket.destroy();
    } finally {
      await core.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not permanently block settlement after >20 recovery failures once all failed calls expire, while still blocking unexpired failures", async () => {
    const root = mkdtempSync(resolve(tmpdir(), "paperclip-expired-failure-history-"));
    const options = { stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest };
    const first = new DurablePrpControlPlane({
      ...options,
      onSemanticToolInput: async () => new Promise(() => undefined),
    });
    let leaseToken: string;
    try {
      await first.start();
      const client = (await authenticate(first, first.issueBootstrapTicket()))!;
      leaseToken = client.leaseToken!;
      sendSecure(client, semanticInputEvent(1));
      expect((await receiveSecure(client))!.kind).toBe("ack");
      client.socket.destroy();
    } finally {
      await first.stop();
      await first.drainPendingConnectionProcessing();
      first.retireSemanticToolCallbacks();
    }

    const recovered = new DurablePrpControlPlane({
      ...options,
      recoverSemanticToolInput: async () => ({ result: { privateContent: "x".repeat(600_000) } }),
    });
    try {
      await recovered.start();
      const runner = (await authenticate(recovered, leaseToken, identity, expectedRunnerDigest, undefined, false, 1, 1))!;
      // Trigger 21 persistence failures on the same oversized recovered result.
      for (let attempt = 0; attempt < 21; attempt += 1) {
        await recovered.recoverPendingSemanticInputs();
      }
      expect(recovered.semanticToolResultsSettled()).toBe(false);

      // Runner now expires call-1 on turn.start/run.attach: settlement must unblock despite >20 failure history entries.
      const base = semanticInputEvent(2);
      const basePayload = base.payload as Record<string, unknown>;
      sendSecure(runner, {
        ...base,
        payload: {
          ...basePayload,
          sourceEventId: "evt_expired_after_failures",
          eventType: "harness.diagnostic",
          payload: {
            provider: "codex",
            code: "semantic_tool_result_expired",
            severity: "warning",
            calls: [{ callId: "call-1", operationId: "get_task_context" }],
          },
        },
      });
      expect((await receiveSecure(runner))!.kind).toBe("ack");
      expect(recovered.semanticToolResultsSettled()).toBe(true);
      runner.socket.destroy();
    } finally {
      await recovered.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("clears an unresolved persistence failure once recovery subsequently queues semantic_tool.result, while preserving unexpired failures beyond 20 history entries", async () => {
    const root = mkdtempSync(resolve(tmpdir(), "paperclip-recovered-failure-clears-"));
    const options = { stateDirectory: root, identity, expectedRunnerVersion, expectedRunnerDigest };
    const first = new DurablePrpControlPlane({
      ...options,
      onSemanticToolInput: async () => new Promise(() => undefined),
    });
    let leaseToken: string;
    try {
      await first.start();
      const client = (await authenticate(first, first.issueBootstrapTicket()))!;
      leaseToken = client.leaseToken!;
      const evt1 = semanticInputEvent(1);
      sendSecure(client, evt1);
      expect((await receiveSecure(client))!.kind).toBe("ack");
      const evt2 = semanticInputEvent(2);
      ((evt2.payload as Record<string, unknown>).payload as Record<string, unknown> & { semantic_tool: Record<string, unknown> }).semantic_tool.callId = "call-2";
      sendSecure(client, evt2);
      expect((await receiveSecure(client))!.kind).toBe("ack");
      client.socket.destroy();
    } finally {
      await first.stop();
      await first.drainPendingConnectionProcessing();
      first.retireSemanticToolCallbacks();
    }

    let call2Attempts = 0;
    const recovered = new DurablePrpControlPlane({
      ...options,
      recoverSemanticToolInput: async (call) => {
        if (call.callId === "call-1") return { result: { privateContent: "x".repeat(600_000) } };
        call2Attempts += 1;
        if (call2Attempts === 1) return { result: { privateContent: "y".repeat(600_000) } };
        return { result: { ok: true } };
      },
    });
    try {
      await recovered.start();
      const runner = (await authenticate(recovered, leaseToken, identity, expectedRunnerDigest, undefined, false, 2, 1))!;
      for (let attempt = 0; attempt < 22; attempt += 1) {
        await recovered.recoverPendingSemanticInputs();
      }
      // Complete call-2's queued semantic_tool.result command.
      const cmdFrame = await receiveSecure(runner);
      expect(cmdFrame?.kind).toBe("command");
      const cmd = cmdFrame!.payload as { commandId: string; controllerSeq: number; type: string };
      sendSecure(runner, {
        protocol: "paperclip.runner",
        version: 1,
        kind: "command_result",
        payload: {
          commandId: cmd.commandId,
          controllerSeq: cmd.controllerSeq,
          commandType: cmd.type,
          status: "completed",
          result: { status: "delivered", callId: "call-2" },
        },
      });
      await vi.waitFor(() => expect(recovered.store.state.commands[0]?.status).toBe("completed"), { timeout: 2_000 });

      // call-1 never succeeded or expired, so settlement MUST stay false.
      expect(recovered.semanticToolResultsSettled()).toBe(false);

      // Now expire call-1: call-2's earlier failure was cleared by recovery and call-1 expired, so settlement must succeed.
      const base = semanticInputEvent(3);
      const basePayload = base.payload as Record<string, unknown>;
      sendSecure(runner, {
        ...base,
        payload: {
          ...basePayload,
          sourceEventId: "evt_expired_call_1",
          eventType: "harness.diagnostic",
          payload: {
            provider: "codex",
            code: "semantic_tool_result_expired",
            severity: "warning",
            calls: [{ callId: "call-1", operationId: "get_task_context" }],
          },
        },
      });
      expect((await receiveSecure(runner))!.kind).toBe("ack");
      expect(recovered.semanticToolResultsSettled()).toBe(true);
      runner.socket.destroy();
    } finally {
      await recovered.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("clears run-scoped failures on run replacement and prevents old callbacks from blocking the new run", async () => {
    const root = mkdtempSync(resolve(tmpdir(), "paperclip-run-scoped-failures-"));
    let rejectCall1!: (error: Error) => void;
    let rejectCall2!: (error: Error) => void;
    const core = new DurablePrpControlPlane({
      stateDirectory: root,
      identity,
      expectedRunnerVersion,
      expectedRunnerDigest,
      onSemanticToolInput: (call) =>
        new Promise<{ result: unknown }>((_resolve, reject) => {
          if (call.callId === "call-1") rejectCall1 = reject;
          else rejectCall2 = reject;
        }),
    });
    try {
      await core.start();
      const client = (await authenticate(core, core.issueBootstrapTicket()))!;
      const leaseToken = client.leaseToken!;
      sendSecure(client, semanticInputEvent(1));
      expect((await receiveSecure(client))!.kind).toBe("ack");

      const evt2 = semanticInputEvent(2);
      ((evt2.payload as Record<string, unknown>).payload as Record<string, unknown> & { semantic_tool: Record<string, unknown> }).semantic_tool.callId = "call-2";
      sendSecure(client, evt2);
      expect((await receiveSecure(client))!.kind).toBe("ack");

      // Fail call-2 before expiry (records an unresolved failure and disconnects client).
      rejectCall2(new Error("boom"));
      await vi.waitFor(() => expect(core.semanticToolSettlementDiagnostics()).toMatchObject({
        persistenceFailed: true,
        failures: [{ callId: "call-2", stage: "dispatch" }],
      }), { timeout: 2_000 });
      client.socket.destroy();

      // Reconnect and expire both call-1 (still in-flight) and call-2 (failed).
      const reconnected = (await authenticate(core, leaseToken, identity, expectedRunnerDigest, undefined, false, 2, 1))!;
      const base = semanticInputEvent(3);
      const basePayload = base.payload as Record<string, unknown>;
      sendSecure(reconnected, {
        ...base,
        payload: {
          ...basePayload,
          sourceEventId: "evt_expire_both",
          eventType: "harness.diagnostic",
          payload: {
            provider: "codex",
            code: "semantic_tool_result_expired",
            severity: "warning",
            calls: [
              { callId: "call-1", operationId: "get_task_context" },
              { callId: "call-2", operationId: "get_task_context" },
            ],
          },
        },
      });
      expect((await receiveSecure(reconnected))!.kind).toBe("ack");
      expect(core.semanticToolResultsSettled()).toBe(true);
      reconnected.socket.destroy();

      // Replace the run (wipes committedEvents just like warm activation / rotation).
      core.rotateRunIdentity({ ...identity, runId: "run_replacement_2" });
      expect(core.semanticToolResultsSettled()).toBe(true);

      // Old call-1 callback rejects after replacement: must not re-add a failure or block the new run.
      rejectCall1(new Error("late old callback failure"));
      await Promise.resolve();
      await Promise.resolve();
      expect(core.semanticToolResultsSettled()).toBe(true);
      expect(core.store.state.commands).toHaveLength(0);
    } finally {
      await core.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("replaces unpaired UTF-16 surrogates in queued semantic_tool.result commands, allows idempotent retries, and sanitizes pre-upgrade checkpoints on restore", async () => {
    const root = mkdtempSync(resolve(tmpdir(), "paperclip-surrogate-prp-"));
    const restoredRoot = mkdtempSync(resolve(tmpdir(), "paperclip-surrogate-prp-restored-"));
    const core = new DurablePrpControlPlane({
      stateDirectory: root,
      identity,
      expectedRunnerVersion,
      expectedRunnerDigest,
    });
    let restored: DurablePrpControlPlane | null = null;
    try {
      await core.start();
      const client = (await authenticate(core, core.issueBootstrapTicket()))!;
      const leaseToken = client.leaseToken!;
      const rawPayload = {
        callId: "call-surrogate-1",
        operationId: "run_paperclip_script",
        result: {
          slicedLow: "\udee1tail",
          slicedHigh: "head\ud83d",
          validEmoji: "🚀",
          literalEscape: "\\udee1",
        },
        isError: false,
      };
      const queued = core.queueCommand("semantic_tool.result", rawPayload, "cmd_surrogate_1", true);

      // Repeating the identical commandId with the raw unpaired-surrogate payload
      // must be treated as an idempotent replay, not a conflict.
      const replayed = core.queueCommand("semantic_tool.result", rawPayload, "cmd_surrogate_1", false);
      expect(replayed.commandId).toBe("cmd_surrogate_1");
      expect(replayed.controllerSeq).toBe(queued.controllerSeq);

      const delivered1 = await receiveSecure(client);
      expect(delivered1?.kind).toBe("command");
      expect(JSON.stringify(delivered1)).not.toMatch(/(?<!\\)(?:\\\\)*\\ud[89a-f][0-9a-f]{2}/i);
      const wireCmd1 = delivered1!.payload as { commandId: string; payload: { result: unknown } };
      expect(wireCmd1.commandId).toBe("cmd_surrogate_1");
      expect(wireCmd1.payload.result).toEqual({
        slicedLow: "\ufffdtail",
        slicedHigh: "head\ufffd",
        validEmoji: "🚀",
        literalEscape: "\\udee1",
      });

      sendSecure(client, {
        protocol: "paperclip.runner",
        version: 1,
        kind: "command_result",
        payload: {
          commandId: "cmd_surrogate_1",
          commandType: "semantic_tool.result",
          controllerSeq: queued.controllerSeq,
          status: "completed",
          result: { ok: true },
        },
      });
      await vi.waitFor(() => expect(core.commandOutcome("cmd_surrogate_1")?.status).toBe("completed"));

      // Simulate a pre-upgrade checkpoint saved by an older release while a
      // pending semantic_tool.result command with unpaired surrogates was in flight.
      const legacy = core.queueCommand(
        "semantic_tool.result",
        {
          callId: "call-surrogate-legacy",
          operationId: "run_paperclip_script",
          result: { text: "placeholder" },
          isError: false,
        },
        "cmd_surrogate_legacy",
        false,
      );
      (legacy.payload.result as { text: string }).text = "\udee1legacy\ud83d";
      const preUpgradeCheckpoint = durableRecoveryInternals.captureCheckpoint(
        core.store.state,
        expectedRunnerVersion,
        expectedRunnerDigest,
      );
      expect(preUpgradeCheckpoint.records.get(`command:${legacy.controllerSeq}`)).toContain("\\udee1legacy\\ud83d");

      client.socket.destroy();
      await core.stop();

      // Restore the pre-upgrade checkpoint into a fresh controller directory,
      // reconnect the runner, and confirm the command is sanitized, delivered,
      // and completed.
      decodeDurablePrpCheckpoint(preUpgradeCheckpoint.records).restoreSessionDirectory(restoredRoot);
      restored = new DurablePrpControlPlane({
        stateDirectory: resolve(restoredRoot, "control-plane"),
        identity,
        expectedRunnerVersion,
        expectedRunnerDigest,
      });
      await restored.start();
      const reconnected = (await authenticate(restored, leaseToken))!;
      expect(JSON.stringify(reconnected.welcome)).not.toMatch(/(?<!\\)(?:\\\\)*\\ud[89a-f][0-9a-f]{2}/i);
      const pendingCommands = (reconnected.welcome.payload as {
        pendingCommands: Array<{ commandId: string; controllerSeq: number; payload: { result: { text: string } } }>;
      }).pendingCommands;
      const wireCmd2 = pendingCommands.find((cmd) => cmd.commandId === "cmd_surrogate_legacy");
      expect(wireCmd2).toBeDefined();
      expect(wireCmd2!.payload.result.text).toBe("\ufffdlegacy\ufffd");

      sendSecure(reconnected, {
        protocol: "paperclip.runner",
        version: 1,
        kind: "command_result",
        payload: {
          commandId: "cmd_surrogate_legacy",
          commandType: "semantic_tool.result",
          controllerSeq: wireCmd2!.controllerSeq,
          status: "completed",
          result: { ok: true },
        },
      });
      await vi.waitFor(() => expect(restored!.commandOutcome("cmd_surrogate_legacy")?.status).toBe("completed"));
      reconnected.socket.destroy();
    } finally {
      await core.stop();
      await restored?.stop();
      rmSync(root, { recursive: true, force: true });
      rmSync(restoredRoot, { recursive: true, force: true });
    }
  });

  it("preserves staged attachment digest matching across checkpoint restore and sanitizes run.attach on reconnect", async () => {
    const root = mkdtempSync(resolve(tmpdir(), "paperclip-surrogate-staged-"));
    const restoredRoot = mkdtempSync(resolve(tmpdir(), "paperclip-surrogate-staged-restored-"));
    const target = {
      ...identity,
      runId: "00000000-0000-4000-8000-000000000099",
      turnId: "surrogate-attach-turn",
      itemId: "surrogate-attach-item",
    };
    const template = {
      provider: {
        provider: "codex",
        command: "fixture",
        instructions: "\udee1staged instructions\ud83d",
      },
      authorizedTools: {},
    };
    const core = new DurablePrpControlPlane({
      stateDirectory: root,
      identity,
      expectedRunnerVersion,
      expectedRunnerDigest,
    });
    let restored: DurablePrpControlPlane | null = null;
    try {
      await core.start();
      const client = (await authenticate(core, core.issueBootstrapTicket()))!;
      const leaseToken = client.leaseToken!;

      core.stageRunAttachment(target, template);
      const attachCmd = core.queueCommand(
        "run.attach",
        {
          ...template,
          paperclipNextAuthority: {
            identity: target,
            connection: { mode: "connect", connectUrl: core.connectUrl },
          },
        },
        "cmd_staged_surrogate_attach",
        false,
      );

      const checkpoint = durableRecoveryInternals.captureCheckpoint(
        core.store.state,
        expectedRunnerVersion,
        expectedRunnerDigest,
      );
      expect(checkpoint.records.get(`command:${attachCmd.controllerSeq}`)).toContain("\\udee1staged instructions\\ud83d");

      // Binding check remains strict: mutating the stored command breaks digest matching.
      const tampered = new Map(checkpoint.records);
      tampered.set(
        `command:${attachCmd.controllerSeq}`,
        checkpoint.records.get(`command:${attachCmd.controllerSeq}`)!.replace("\\udee1", "\\ufffd"),
      );
      expect(() => decodeDurablePrpCheckpoint(tampered)).toThrow("native_runner_checkpoint_invalid");

      client.socket.destroy();
      await core.stop();

      decodeDurablePrpCheckpoint(checkpoint.records).restoreSessionDirectory(restoredRoot);
      restored = new DurablePrpControlPlane({
        stateDirectory: resolve(restoredRoot, "control-plane"),
        identity,
        expectedRunnerVersion,
        expectedRunnerDigest,
      });
      await restored.start();

      // Persisted staged attachment binding still matches exact original template.
      expect(inspectStagedRunAttachment(restored.store.state, target)?.runAttachTemplate).toEqual(template);
      expect(() =>
        restored!.queueCommand("run.attach", {
          ...template,
          provider: { ...template.provider, instructions: "\ufffdstaged instructions\ufffd" },
          paperclipNextAuthority: {
            identity: target,
            connection: { mode: "connect", connectUrl: restored!.connectUrl },
          },
        }, "cmd_staged_surrogate_attach", false),
      ).toThrow("conflicts");

      // Reconnecting delivers a sanitized wire copy without unpaired surrogates.
      const reconnected = (await authenticate(restored, leaseToken))!;
      expect(JSON.stringify(reconnected.welcome)).not.toMatch(/(?<!\\)(?:\\\\)*\\ud[89a-f][0-9a-f]{2}/i);
      const pendingCommands = (reconnected.welcome.payload as {
        pendingCommands: Array<{ commandId: string; type: string; payload: { provider: { instructions: string } } }>;
      }).pendingCommands;
      const wireAttach = pendingCommands.find((cmd) => cmd.commandId === "cmd_staged_surrogate_attach");
      expect(wireAttach).toBeDefined();
      expect(wireAttach!.type).toBe("run.attach");
      expect(wireAttach!.payload.provider.instructions).toBe("\ufffdstaged instructions\ufffd");

      // Completing the warm run.attach must produce a receipt whose
      // commandFingerprint matches the sanitized wire command Rust received.
      sendSecure(reconnected, {
        protocol: "paperclip.runner",
        version: 1,
        kind: "command_result",
        payload: {
          commandId: "cmd_staged_surrogate_attach",
          commandType: "run.attach",
          controllerSeq: attachCmd.controllerSeq,
          status: "completed",
          result: { ok: true },
        },
      });
      const ack = await receiveSecure(reconnected);
      expect(ack?.kind).toBe("command_result_ack");
      const ackReceipt = (ack?.payload as {
        warmTransition?: {
          transitionId: string;
          commandFingerprint: string;
          oldAckedSourceSeq: number;
        };
      })?.warmTransition;
      expect(ackReceipt).toBeDefined();
      const expectedFingerprint = createHash("sha256")
        .update(
          durableRecoveryInternals.controllerJson({
            ...wireAttach,
            deadlineAt: null,
            precondition: null,
          }),
        )
        .digest("hex");
      expect(ackReceipt!.commandFingerprint).toBe(expectedFingerprint);

      // Warm-transition recovery (inspectWarmRunTransition & bootstrap ticket
      // issuance) must match runnerd's sanitized pending.command against the
      // controller's raw stored warmTransition.command.
      const runnerState = {
        schema: "paperclip.runner.durable.state.warm-transition.v1",
        ...identity,
        ackedSourceSeq: ackReceipt!.oldAckedSourceSeq,
        nextSourceSeq: Number(ackReceipt!.oldAckedSourceSeq) + 1,
        outbox: [],
        pendingTerminalDelivery: null,
        warmTransition: {
          receipt: ackReceipt,
          phase: "prepared",
          command: { ...wireAttach, deadlineAt: null, precondition: null },
          result: {
            commandId: "cmd_staged_surrogate_attach",
            commandType: "run.attach",
            controllerSeq: attachCmd.controllerSeq,
            status: "completed",
            result: { ok: true },
          },
        },
      };
      expect(
        inspectWarmRunTransition({
          controlPlaneState: restored.store.state,
          runnerState,
          expectedNewIdentity: target,
          expectedRunnerVersion,
          expectedRunnerDigest,
        }),
      ).toMatchObject({
        receipt: ackReceipt,
        runnerIdentity: identity,
        controllerIdentity: identity,
        phase: "prepared",
      });
      const bootstrapTicket = restored.issueWarmTransitionBootstrapTicket({
        transitionId: ackReceipt!.transitionId,
        runnerState,
      });
      expect(bootstrapTicket).toEqual(expect.any(String));
      reconnected.socket.destroy();
    } finally {
      await core.stop();
      await restored?.stop();
      rmSync(root, { recursive: true, force: true });
      rmSync(restoredRoot, { recursive: true, force: true });
    }
  });

  it("sanitizes replaced unclaimed bootstrap attach templates on reconnect without weakening binding checks", async () => {
    const root = mkdtempSync(resolve(tmpdir(), "paperclip-surrogate-bootstrap-"));
    const restoredRoot = mkdtempSync(resolve(tmpdir(), "paperclip-surrogate-bootstrap-restored-"));
    const initialTemplate = {
      provider: { kind: "codex", command: "fixture", instructions: "initial" },
      authorizedTools: {},
    };
    const replacementTemplate = {
      provider: { kind: "codex", command: "fixture", instructions: "\udee1replaced bootstrap\ud83d" },
      authorizedTools: {},
    };
    const core = new DurablePrpControlPlane({
      stateDirectory: root,
      identity,
      expectedRunnerVersion,
      expectedRunnerDigest,
    });
    let checkpoint!: DurablePrpCheckpoint;
    core.setCheckpointPersistence(async (snapshot) => {
      checkpoint = snapshot;
    });
    let restored: DurablePrpControlPlane | null = null;
    try {
      core.persistRunAttachTemplate(initialTemplate);
      core.persistPreparedLaunchConfiguration(identity, "config-1");
      const prepareCmd = core.queueCommand("run.prepare", initialTemplate, "cmd_bootstrap_prepare", false);
      core.queueCommand("session.open", { reuse: "same_session" });

      core.replaceUnclaimedBootstrapAttachTemplate(replacementTemplate, {
        identity,
        configurationId: "config-2",
      });
      await core.flushCheckpoint();
      expect(core.store.state.runAttachTemplate).toEqual(replacementTemplate);
      expect(core.store.state.commands[0]?.payload).toEqual(replacementTemplate);
      expect(inspectUnclaimedBootstrapCheckpoint(checkpoint.records, identity)).toEqual(
        core.unclaimedBootstrapCheckpoint(),
      );
      await core.stop();

      decodeDurablePrpCheckpoint(checkpoint.records).restoreSessionDirectory(restoredRoot);
      restored = new DurablePrpControlPlane({
        stateDirectory: resolve(restoredRoot, "control-plane"),
        identity,
        expectedRunnerVersion,
        expectedRunnerDigest,
      });
      const ticket = restored.issueBootstrapTicket(60_000);
      expect(() =>
        restored!.replaceUnclaimedBootstrapAttachTemplate(initialTemplate, {
          identity,
          configurationId: "config-3",
        }),
      ).toThrow("Durable PRP run attachment template conflicts.");

      await restored.start();
      const reconnected = (await authenticate(restored, ticket))!;
      expect(JSON.stringify(reconnected.welcome)).not.toMatch(/(?<!\\)(?:\\\\)*\\ud[89a-f][0-9a-f]{2}/i);
      const pendingCommands = (reconnected.welcome.payload as {
        pendingCommands: Array<{ commandId: string; type: string; payload: { provider: { instructions: string } } }>;
      }).pendingCommands;
      const wirePrepare = pendingCommands.find((cmd) => cmd.commandId === prepareCmd.commandId);
      expect(wirePrepare).toBeDefined();
      expect(wirePrepare!.type).toBe("run.prepare");
      expect(wirePrepare!.payload.provider.instructions).toBe("\ufffdreplaced bootstrap\ufffd");
      reconnected.socket.destroy();
    } finally {
      await core.stop();
      await restored?.stop();
      rmSync(root, { recursive: true, force: true });
      rmSync(restoredRoot, { recursive: true, force: true });
    }
  });
});
