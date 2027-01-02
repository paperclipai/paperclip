import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { afterEach, expect, it, vi } from "vitest";

import {
  DurablePrpControlPlane,
  decodeDurablePrpCheckpoint,
  durableRecoveryInternals,
  inspectReconcilableSuspendReceiptState,
  inspectUnclaimedBootstrapCheckpoint,
  inspectUnclaimedBootstrapState,
  isDefinitivelyFailedRecoveryProbeDrainCommand,
  type DurablePrpCheckpoint,
  type DurablePrpControlPlaneStore,
} from "./durable-prp-control-plane.js";
import type { DurableRecoveryIdentity } from "./prp-transport-types.js";
import { authenticatePrpClient, makeStreamingEvent, receiveSecure, sendSecure } from "./test-helpers/prp-test-client.js";

type CoreState = DurablePrpControlPlaneStore["state"];
type CoreCommand = CoreState["commands"][number];
type CoreEvent = CoreState["committedEvents"][number];

const identity: DurableRecoveryIdentity = {
  runnerInstanceId: "runner-checkpoint-records-1",
  environmentLeaseId: "environment-checkpoint-records-1",
  runId: "00000000-0000-4000-8000-000000000101",
  normalizedSessionId: "session-checkpoint-records-1",
  turnId: "turn-checkpoint-records-1",
  itemId: "item-checkpoint-records-1",
};
const runnerVersion = "0.3.0";
const runnerDigest = `sha256:${"a".repeat(64)}`;
const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function temporaryRoot(): string {
  const root = mkdtempSync(resolve(tmpdir(), "runner-checkpoint-records-"));
  roots.push(root);
  return root;
}

function command(controllerSeq: number, status: CoreCommand["status"] = "completed"): CoreCommand {
  return {
    schema: "paperclip.prp.command.v1", commandId: `command-${controllerSeq}`, controllerSeq,
    type: "session.snapshot", issuedAt: "2026-11-13T00:00:00.000Z",
    payload: { request: controllerSeq, text: "x".repeat(64) },
    status, result: status === "pending" ? null : { snapshot: `snapshot-${controllerSeq}` },
  };
}

function event(sourceSeq: number, eventType = "item.completed"): CoreEvent {
  const streaming = eventType === "item.delta" || eventType === "usage.reported";
  return {
    sourceSeq, sourceEventId: `event-${sourceSeq}`, eventType, priority: streaming ? 2 : 1,
    envelope: { kind: "event", runId: identity.runId, payload: { sourceSeq, eventType, text: "y".repeat(128) } },
    deliveryCount: 1, logicalEffectCount: 1,
  };
}

function entries(checkpoint: DurablePrpCheckpoint): Array<[string, string]> {
  return [...checkpoint.records];
}

it("serialises only the new command when one command is added to a full journal", async () => {
  const root = temporaryRoot();
  const options = { stateDirectory: resolve(root, "control-plane"), identity,
    expectedRunnerVersion: runnerVersion, expectedRunnerDigest: runnerDigest };
  const core = new DurablePrpControlPlane(options);
  const commands = Array.from({ length: 499 }, (_, index) => command(index + 1));
  const events = Array.from({ length: 4_000 }, (_, index) => event(index + 1));
  const working = core.store.state;
  working.commands = commands;
  working.committedEvents = events;
  working.ackedSourceSeq = events.length;
  (core.store as DurablePrpControlPlaneStore & { save(): void }).save();
  const saved: DurablePrpCheckpoint[] = [];
  core.setCheckpointPersistence(async checkpoint => { saved.push(checkpoint); });
  let restored: DurablePrpControlPlane | undefined;
  try {
    await core.flushCheckpoint();
    const existing = new Set<object>([...commands, ...events]);
    const stringify = vi.spyOn(JSON, "stringify");
    core.queueCommand("session.snapshot", {}, "probe-command");
    await core.flushCheckpoint();
    const recordCalls = stringify.mock.calls.filter(([value]) => value !== null && typeof value === "object"
      && ("controllerSeq" in value || "sourceSeq" in value));
    stringify.mockRestore();
    // The new command is serialised for its size check and once for the checkpoint.
    expect(recordCalls.filter(([value]) => existing.has(value as object))).toHaveLength(0);
    expect(recordCalls.length).toBeLessThanOrEqual(2);

    const checkpoint = saved.at(-1)!;
    expect(checkpoint.reset).toBe(false);
    expect([...checkpoint.changedRecords.keys()].filter(key => key.startsWith("command:") || key.startsWith("event:")))
      .toEqual(["command:500"]);
    expect(checkpoint.removedRecords).toEqual([]);

    await core.stop();
    rmSync(options.stateDirectory, { recursive: true });
    decodeDurablePrpCheckpoint(new Map(checkpoint.records)).restoreSessionDirectory(root);
    restored = new DurablePrpControlPlane(options);
    expect(restored.store.state.commands).toHaveLength(500);
    expect(restored.store.state.committedEvents).toHaveLength(4_000);
    expect(restored.getCommand("probe-command")).toMatchObject({ controllerSeq: 500, status: "pending" });
    // The restored journal produces byte-identical records without any cache.
    expect(entries(durableRecoveryInternals.captureCheckpoint(restored.store.state, runnerVersion, runnerDigest)))
      .toEqual(entries(checkpoint));
  } finally {
    await restored?.stop();
    await core.stop();
  }
});

/** Small deterministic generator (mulberry32), so a failure is reproducible. */
function random(seed: number): () => number {
  let value = seed >>> 0;
  return () => {
    value = (value + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(value ^ (value >>> 15), 1 | value);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

it.each([1, 2, 3, 4, 5])("produces the same records as a full serialisation across varied journal edits (seed %i)", seed => {
  const core = new DurablePrpControlPlane({ stateDirectory: temporaryRoot(), identity,
    expectedRunnerVersion: runnerVersion, expectedRunnerDigest: runnerDigest });
  let state: CoreState = structuredClone(core.store.state);
  const next = random(seed);
  const pick = <T>(values: readonly T[]): T | undefined => values[Math.floor(next() * values.length)];
  let sourceSeq = 0;
  const eventTypes = ["item.completed", "item.delta", "usage.reported", "turn.started", "turn.completed", "harness.ready"];
  const operations: Array<() => void> = [
    () => { if (state.commands.length < 500) state.commands.push(command(state.commands.length + 1, "pending")); },
    () => {
      const pending = pick(state.commands.filter(candidate => candidate.status === "pending"));
      if (pending) { pending.status = pick(["completed", "failed", "rejected"] as const)!; pending.result = { value: next() }; }
    },
    () => {
      if (state.commands.length === 0) return;
      state.commands.splice(Math.floor(next() * state.commands.length), 1);
      state.commands.forEach((candidate, index) => { candidate.controllerSeq = index + 1; });
    },
    () => {
      if (state.committedEvents.length >= 64) state.committedEvents.splice(0, 1);
      state.committedEvents.push(event(++sourceSeq, pick(eventTypes)));
      state.ackedSourceSeq = sourceSeq;
    },
    () => {
      const index = Math.floor(next() * state.committedEvents.length);
      const replay = state.committedEvents[index];
      if (!replay) return;
      state = { ...state, committedEvents: state.committedEvents.map((candidate, position) =>
        position === index ? { ...replay, deliveryCount: replay.deliveryCount + 1 } : candidate),
      replayDeliveries: state.replayDeliveries + 1 };
    },
    () => { state = structuredClone(state); },
    () => { state = { ...state, commands: [...state.commands], committedEvents: [...state.committedEvents] }; },
    () => {
      state.connectionCount += 1;
      const target = pick(state.commands);
      if (target) state.commandDeliveryCounts[target.commandId] = (state.commandDeliveryCounts[target.commandId] ?? 0) + 1;
    },
    () => {
      // Same values, different key order: JSON output changes.
      const target = pick(state.commands);
      if (!target) return;
      const { payload } = target;
      delete (target as Partial<CoreCommand>).payload;
      target.payload = payload;
    },
    () => {
      const target = pick(state.commands);
      if (target) target.status = target.status; // eslint-disable-line no-self-assign
    },
    () => { state.malformedFrames += 1; },
  ];
  const cache = durableRecoveryInternals.createCheckpointRecordCache();
  for (let step = 0; step < 600; step += 1) {
    pick(operations)!();
    const cached = durableRecoveryInternals.captureCheckpoint(state, runnerVersion, runnerDigest, cache);
    const fresh = durableRecoveryInternals.captureCheckpoint(state, runnerVersion, runnerDigest);
    expect(entries(cached), `seed ${seed}, step ${step}`).toEqual(entries(fresh));
  }
  expect(state.commands.length + state.committedEvents.length).toBeGreaterThan(0);
});

it("keeps incremental flushCheckpoint byte-identical to full capture across streaming, usage, eviction, replay, command updates, compaction, and retry", async () => {
  const root = temporaryRoot();
  const options = {
    stateDirectory: resolve(root, "control-plane"),
    identity,
    expectedRunnerVersion: runnerVersion,
    expectedRunnerDigest: runnerDigest,
  };
  const core = new DurablePrpControlPlane(options);
  const working = core.store as DurablePrpControlPlaneStore & {
    commit(candidate: CoreState, checkpointRequired?: boolean): void;
  };
  const persisted: DurablePrpCheckpoint[] = [];
  let failNext = false;
  try {
    working.commit({
      ...working.state,
      runAttachTemplate: { instructions: "a".repeat(16_384), tools: [{ name: "t1" }] },
      commands: Array.from({ length: 50 }, (_, index) => command(index + 1)),
      committedEvents: Array.from({ length: 64 }, (_, index) => event(index + 1, index % 3 === 0 ? "item.delta" : "item.completed")),
      ackedSourceSeq: 64,
    });
    core.setCheckpointPersistence(async checkpoint => {
      if (failNext) {
        failNext = false;
        throw new Error("simulated_write_failure");
      }
      persisted.push(checkpoint);
    });
    await core.flushCheckpoint();

    let sourceSeq = 64;
    const assertMatchesFresh = (checkpoint: DurablePrpCheckpoint, prev?: DurablePrpCheckpoint, expectReset = false) => {
      const fresh = durableRecoveryInternals.captureCheckpoint(working.state, runnerVersion, runnerDigest);
      expect(entries(checkpoint)).toEqual(entries(fresh));
      expect(checkpoint.recoveryEvidence).toEqual(fresh.recoveryEvidence);
      expect(checkpoint.predecessor).toEqual(fresh.predecessor);
      expect(checkpoint.workCommandIds).toEqual(fresh.workCommandIds);
      expect(checkpoint.runId).toBe(fresh.runId);
      expect(checkpoint.reset).toBe(expectReset);
      if (expectReset || !prev) {
        expect([...checkpoint.changedRecords]).toEqual(entries(fresh));
        expect(checkpoint.removedRecords).toEqual([]);
      } else {
        const expectedChanged = new Map<string, string>();
        for (const [k, v] of fresh.records) if (prev.records.get(k) !== v) expectedChanged.set(k, v);
        const expectedRemoved: string[] = [];
        for (const k of prev.records.keys()) if (!fresh.records.has(k)) expectedRemoved.push(k);
        expect([...checkpoint.changedRecords].sort(([a], [b]) => a.localeCompare(b)))
          .toEqual([...expectedChanged].sort(([a], [b]) => a.localeCompare(b)));
        expect([...checkpoint.removedRecords].sort()).toEqual(expectedRemoved.sort());
      }
    };

    assertMatchesFresh(persisted.at(-1)!, undefined, true);

    const stringifySpy = vi.spyOn(JSON, "stringify");
    const parseSpy = vi.spyOn(JSON, "parse");
    for (let i = 0; i < 10; i += 1) {
      sourceSeq += 1;
      const state = working.state;
      working.commit({
        ...state,
        ackedSourceSeq: sourceSeq,
        committedEvents: [...state.committedEvents.slice(1), event(sourceSeq, "item.delta")],
      }, false);
    }
    sourceSeq += 1;
    working.commit({
      ...working.state,
      ackedSourceSeq: sourceSeq,
      committedEvents: [...working.state.committedEvents.slice(1), event(sourceSeq, "usage.reported")],
    }, false);
    sourceSeq += 1;
    working.commit({
      ...working.state,
      ackedSourceSeq: sourceSeq,
      committedEvents: [...working.state.committedEvents.slice(1), event(sourceSeq, "item.completed")],
    }, true);
    await core.flushCheckpoint();

    const headerStringifies = stringifySpy.mock.calls.filter(([value]) =>
      value !== null && typeof value === "object" && "schema" in value
      && (value as { schema?: unknown }).schema === "paperclip.runner.controller-checkpoint.v2");
    const headerParses = parseSpy.mock.calls.filter(([text]) =>
      typeof text === "string" && text.includes("paperclip.runner.controller-checkpoint.v2"));
    expect(headerStringifies).toHaveLength(0);
    expect(headerParses).toHaveLength(0);
    stringifySpy.mockRestore();
    parseSpy.mockRestore();

    assertMatchesFresh(persisted.at(-1)!, persisted.at(-2)!, false);

    const earlierSnapshot = persisted[0]!;
    const earlierEntries = entries(earlierSnapshot);

    for (let step = 0; step < 450; step += 1) {
      sourceSeq += 1;
      const eventType = step % 15 === 0 ? "usage.reported" : step % 3 === 0 ? "item.delta" : "item.completed";
      const state = working.state;
      working.commit({
        ...state,
        ackedSourceSeq: sourceSeq,
        committedEvents: [...state.committedEvents.slice(1), event(sourceSeq, eventType)],
      }, eventType === "item.completed");
      if (eventType === "item.completed") {
        await core.flushCheckpoint();
      }
    }
    expect(persisted.length).toBeGreaterThan(260);
    assertMatchesFresh(persisted.at(-1)!, persisted.at(-2)!, false);
    expect(entries(earlierSnapshot)).toEqual(earlierEntries);

    const replayTargetIndex = working.state.committedEvents.findIndex(entry => entry.eventType === "item.completed");
    expect(replayTargetIndex).toBeGreaterThanOrEqual(0);
    const replayTarget = working.state.committedEvents[replayTargetIndex]!;
    working.commit({
      ...working.state,
      replayDeliveries: working.state.replayDeliveries + 1,
      committedEvents: working.state.committedEvents.map((entry, idx) =>
        idx === replayTargetIndex ? { ...replayTarget, deliveryCount: replayTarget.deliveryCount + 1 } : entry),
    }, true);
    await core.flushCheckpoint();
    assertMatchesFresh(persisted.at(-1)!, persisted.at(-2)!, false);

    const usageReplayIndex = working.state.committedEvents.findLastIndex(entry => entry.eventType === "usage.reported");
    expect(usageReplayIndex).toBeGreaterThanOrEqual(0);
    const usageReplayTarget = working.state.committedEvents[usageReplayIndex]!;
    working.commit({
      ...working.state,
      replayDeliveries: working.state.replayDeliveries + 1,
      committedEvents: working.state.committedEvents.map((entry, idx) =>
        idx === usageReplayIndex ? { ...usageReplayTarget, deliveryCount: usageReplayTarget.deliveryCount + 1 } : entry),
    }, true);
    await core.flushCheckpoint();
    assertMatchesFresh(persisted.at(-1)!, persisted.at(-2)!, false);

    core.queueCommand("session.snapshot", { step: "after-compaction" }, "cmd-after-compaction");
    await core.flushCheckpoint();
    assertMatchesFresh(persisted.at(-1)!, persisted.at(-2)!, false);

    failNext = true;
    sourceSeq += 1;
    working.commit({
      ...working.state,
      ackedSourceSeq: sourceSeq,
      committedEvents: [...working.state.committedEvents.slice(1), event(sourceSeq, "item.completed")],
    }, true);
    await expect(core.flushCheckpoint()).rejects.toThrow("simulated_write_failure");

    sourceSeq += 1;
    working.commit({
      ...working.state,
      ackedSourceSeq: sourceSeq,
      committedEvents: [...working.state.committedEvents.slice(1), event(sourceSeq, "item.completed")],
    }, true);
    await core.flushCheckpoint();
    assertMatchesFresh(persisted.at(-1)!, persisted.at(-2)!, true);
  } finally {
    await core.stop();
  }
});

it("splits runAttachTemplate out of header so header updates stay inline and do not rewrite the template", async () => {
  const root = temporaryRoot();
  const options = {
    stateDirectory: resolve(root, "control-plane"),
    identity,
    expectedRunnerVersion: runnerVersion,
    expectedRunnerDigest: runnerDigest,
  };
  const core = new DurablePrpControlPlane(options);
  const working = core.store as DurablePrpControlPlaneStore & {
    commit(candidate: CoreState, checkpointRequired?: boolean): void;
  };
  const saved: DurablePrpCheckpoint[] = [];
  core.setCheckpointPersistence(async checkpoint => { saved.push(checkpoint); });
  let restored: DurablePrpControlPlane | undefined;
  try {
    const largeTemplate = {
      provider: { kind: "codex", instructions: "prompt-line\n".repeat(15_000) },
      authorizedTools: { search: { description: "tool-schema ".repeat(500) } },
    };
    core.persistRunAttachTemplate(largeTemplate);
    core.queueCommand("run.prepare", largeTemplate, "cmd-prepare");
    core.queueCommand("session.open", { reuse: "same_session" }, "cmd-open");
    await core.flushCheckpoint();

    const initial = saved.at(-1)!;
    expect(initial.records.has("run-attach-template")).toBe(true);
    expect(Buffer.byteLength(initial.records.get("header")!, "utf8")).toBeLessThan(2_048);

    const stringifySpy = vi.spyOn(JSON, "stringify");
    working.commit({
      ...working.state,
      connectionCount: 1,
      lastLeaseId: "lease-1",
      lastLeaseExpiresAt: "2099-01-01T00:00:00.000Z",
      commandDeliveryCounts: { "cmd-prepare": 1 },
    }, true);
    await core.flushCheckpoint();

    const templateStringifies = stringifySpy.mock.calls.filter(([value]) => value === working.state.runAttachTemplate);
    stringifySpy.mockRestore();
    expect(templateStringifies).toHaveLength(0);

    const delta = saved.at(-1)!;
    expect(delta.reset).toBe(false);
    expect([...delta.changedRecords.keys()]).toEqual(["header"]);
    expect(Buffer.byteLength(delta.changedRecords.get("header")!, "utf8")).toBeLessThan(2_048);

    const truncated = new Map(delta.records);
    truncated.delete("run-attach-template");
    expect(() => decodeDurablePrpCheckpoint(truncated)).toThrow("native_runner_checkpoint_incomplete");

    await core.stop();
    rmSync(options.stateDirectory, { recursive: true });
    decodeDurablePrpCheckpoint(new Map(delta.records)).restoreSessionDirectory(root);
    restored = new DurablePrpControlPlane(options);
    expect(restored.store.state.runAttachTemplate).toEqual(largeTemplate);
  } finally {
    await restored?.stop();
    await core.stop();
  }
});

it("decodes previous-release inline runAttachTemplate headers and preserves unclaimed bootstrap fingerprints across upgrade", async () => {
  const root = temporaryRoot();
  const core = new DurablePrpControlPlane({
    stateDirectory: resolve(root, "control-plane"),
    identity,
    expectedRunnerVersion: runnerVersion,
    expectedRunnerDigest: runnerDigest,
  });
  let checkpoint!: DurablePrpCheckpoint;
  core.setCheckpointPersistence(async value => { checkpoint = value; });
  try {
    const template = { provider: { provider: "codex", command: "fixture" }, authorizedTools: {} };
    core.persistRunAttachTemplate(template);
    core.queueCommand("run.prepare", template);
    core.queueCommand("session.open", { reuse: "same_session" });
    await core.flushCheckpoint();

    const legacyRecords = new Map(checkpoint.records);
    legacyRecords.delete("run-attach-template");
    const legacyHeader = JSON.parse(legacyRecords.get("header")!) as {
      hasRunAttachTemplatePart?: boolean;
      state: Record<string, unknown>;
    };
    delete legacyHeader.hasRunAttachTemplatePart;
    legacyHeader.state.runAttachTemplate = template;
    legacyRecords.set("header", JSON.stringify(legacyHeader));

    expect(legacyRecords.size).toBe(4);
    const decoded = decodeDurablePrpCheckpoint(legacyRecords);
    expect(decoded.records.has("run-attach-template")).toBe(true);

    const projection = resolve(root, "projection");
    decoded.restoreSessionDirectory(projection);
    const localJson = readFileSync(resolve(projection, "control-plane", "control-plane-state.json"), "utf8");
    const legacyProof = inspectUnclaimedBootstrapCheckpoint(legacyRecords, identity);
    const newProof = inspectUnclaimedBootstrapCheckpoint(checkpoint.records, identity);
    const localProof = inspectUnclaimedBootstrapState(localJson, identity, { version: runnerVersion, digest: runnerDigest });
    expect(legacyProof).not.toBeNull();
    expect(legacyProof).toEqual(newProof);
    expect(localProof).toEqual(newProof);
  } finally {
    await core.stop();
  }
});

it("saves each usage report in the checkpoint before it acknowledges the report", async () => {
  const core = new DurablePrpControlPlane({ stateDirectory: temporaryRoot(), identity,
    expectedRunnerVersion: runnerVersion, expectedRunnerDigest: runnerDigest });
  let release!: () => void;
  const gate = new Promise<void>(resolvePromise => { release = resolvePromise; });
  let entered = false;
  let saved: string[] = [];
  core.setCheckpointPersistence(async checkpoint => {
    const keys = [...checkpoint.records.keys()].filter(key => key.startsWith("event:"));
    if (keys.length > 0) {
      entered = true;
      await gate;
    }
    saved = keys;
  });
  try {
    await core.start();
    const client = await authenticatePrpClient(core, core.issueBootstrapTicket(), identity);
    const sendUsage = (sourceSeq: number) => {
      const frame = makeStreamingEvent(identity, sourceSeq);
      Object.assign(frame.payload as Record<string, unknown>, {
        eventType: "usage.reported", priority: 1, payload: { inputTokens: 10, outputTokens: sourceSeq },
      });
      sendSecure(client, frame);
    };
    try {
      sendUsage(1);
      await vi.waitFor(() => expect(entered || core.store.state.ackedSourceSeq > 0).toBe(true));
      expect(core.store.state.ackedSourceSeq).toBe(0);
      expect(saved).toEqual([]);

      release();
      expect(await receiveSecure(client)).toMatchObject({ kind: "ack", payload: { ackedSourceSeq: 1 } });
      expect(saved).toEqual(["event:1"]);

      sendUsage(2);
      expect(await receiveSecure(client)).toMatchObject({ kind: "ack", payload: { ackedSourceSeq: 2 } });
      expect(saved).toEqual(["event:1", "event:2"]);
    } finally {
      client.socket.destroy();
    }
  } finally {
    release();
    await core.stop();
    await core.drainPendingConnectionProcessing();
  }
});

it("classifies definitively failed recovery-probe drains and enforces fail-closed trailing rules in inspectReconcilableSuspendReceiptState", () => {
  const validFailedResult = (overrides: Record<string, unknown> = {}) => ({
    commandId: "command_resume_probe_1",
    commandType: "runner.drain",
    controllerSeq: 3,
    status: "failed",
    result: { code: "command_execution_failed", message: "Codex thread/resume response timed out" },
    ...overrides,
  });

  const validFailedProbe = {
    schema: "paperclip.prp.command.v1",
    commandId: "command_resume_probe_1",
    controllerSeq: 3,
    type: "runner.drain",
    issuedAt: "2026-11-13T00:00:00.000Z",
    payload: {},
    status: "failed",
    result: validFailedResult(),
  };

  expect(isDefinitivelyFailedRecoveryProbeDrainCommand(validFailedProbe)).toBe(true);
  expect(isDefinitivelyFailedRecoveryProbeDrainCommand({
    ...validFailedProbe,
    result: { code: "command_execution_failed" },
  })).toBe(true);

  const rejectedProbes: Record<string, unknown>[] = [
    { ...validFailedProbe, commandId: "command_close_drain_1", result: validFailedResult({ commandId: "command_close_drain_1" }) },
    { ...validFailedProbe, payload: { extra: true } },
    { ...validFailedProbe, result: null },
    { ...validFailedProbe, result: { code: "   " } },
    { ...validFailedProbe, result: { code: "execution_indeterminate" } },
    { ...validFailedProbe, result: { code: " execution_indeterminate " } },
    { ...validFailedProbe, result: validFailedResult({ result: { code: "execution_indeterminate" } }) },
    { ...validFailedProbe, result: validFailedResult({ result: { code: "  execution_indeterminate\t" } }) },
    { ...validFailedProbe, result: validFailedResult({ code: " execution_indeterminate " }) },
    { ...validFailedProbe, result: validFailedResult({ status: "completed" }) },
    { ...validFailedProbe, result: validFailedResult({ commandId: "command_resume_probe_other" }) },
    { ...validFailedProbe, result: validFailedResult({ commandType: "runner.suspend" }) },
    { ...validFailedProbe, result: validFailedResult({ controllerSeq: 4 }) },
  ];
  for (const probe of rejectedProbes) {
    expect(isDefinitivelyFailedRecoveryProbeDrainCommand(probe)).toBe(false);
  }

  const suspendFenceState = (trailing: Record<string, unknown>, processedCommands: Record<string, unknown> = {}) => ({
    runnerState: {
      schema: "paperclip.runner.durable.state.v1",
      ...identity,
      lifecycle: "suspended",
      outbox: [],
      warmTransition: null,
      lastControllerCommandSeq: 2,
      pendingTerminalDelivery: {
        commandId: "suspend-2",
        commandType: "runner.suspend",
        controllerSeq: 2,
        lifecycle: "suspended",
      },
      pendingProviderCleanup: null,
      processedCommands: {
        "suspend-2": {
          commandId: "suspend-2",
          commandType: "runner.suspend",
          controllerSeq: 2,
          status: "completed",
          result: { suspended: true },
        },
        ...processedCommands,
      },
    },
    controlPlaneState: {
      schema: "paperclip.runner.durable.control-plane-state.v1",
      identity,
      warmTransition: null,
      commands: [
        { commandId: "turn-1", controllerSeq: 1, type: "turn.start", status: "completed", result: null },
        { commandId: "suspend-2", controllerSeq: 2, type: "runner.suspend", status: "pending", result: null },
        trailing,
      ],
    },
    expectedIdentity: identity,
    allowTrailingRecoveryProbes: true,
  });

  const accepted = inspectReconcilableSuspendReceiptState(suspendFenceState(validFailedProbe));
  expect(accepted).toMatchObject({ ok: true, kind: "fence", fenceCommandId: "suspend-2" });
  if (accepted.ok && accepted.kind === "fence") {
    expect(accepted.trailingCommands).toHaveLength(1);
    expect(accepted.trailingCommands[0]?.commandId).toBe("command_resume_probe_1");
  }

  // Rejects when the failed probe was recorded in runnerState.processedCommands.
  expect(inspectReconcilableSuspendReceiptState(
    suspendFenceState(validFailedProbe, { [validFailedProbe.commandId]: validFailedProbe.result }),
  )).toEqual({ ok: false, reason: "interrupted_command_unsafe" });
  expect(inspectReconcilableSuspendReceiptState(
    suspendFenceState(validFailedProbe, { [validFailedProbe.commandId]: { status: "failed" } }),
  )).toEqual({ ok: false, reason: "trailing_command_unsafe" });

  // Rejects every malformed, indeterminate, or non-probe trailing command.
  for (const probe of rejectedProbes) {
    expect(inspectReconcilableSuspendReceiptState(suspendFenceState(probe))).toEqual({
      ok: false,
      reason: "trailing_command_unsafe",
    });
  }
});
