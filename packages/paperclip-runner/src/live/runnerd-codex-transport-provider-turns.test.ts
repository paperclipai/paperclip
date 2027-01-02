// Provider-started turn restart recovery tests split out of
// runnerd-codex-transport.test.ts so Vitest schedules them in parallel with the
// core transport suite instead of serializing them on one worker.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { DurablePrpControlPlane } from "../control-plane/durable-prp-control-plane.js";
import * as durableControlPlane from "../control-plane/durable-prp-control-plane.js";
import {
  createCapabilityRunnerdCodexTransport,
  createRunnerdTurnStartCursor,
  runnerdRestoredStopTerminal,
  runnerdTurnOutcome,
  rehydrateRunnerdItemNotification,
  rehydrateRunnerdTurnNotification,
} from "./runnerd-codex-transport.js";
import {
  defaultCapabilityRunnerdBinary,
  fakeCodex,
  fakeCodexArgs,
} from "../../test/support/runnerd-transport.js";

const providerTurnStart = (turnId: string, origin: string | null = "provider") => ({ provider: "acpx", providerTurnId: turnId, status: "inProgress",
  turn: { id: turnId, status: "inProgress" }, ...(origin ? { origin } : {}) });
const providerTurnItem = (turnId: string) => ({ provider: "acpx", itemId: `message-${turnId}`, kind: "agentMessage", status: "completed", text: `${turnId} is done.` });
const providerTurnTerminal = (turnId: string) => ({ provider: "acpx", providerTurnId: turnId, status: "completed", error: null });
const optedInClaude = { provider: "acpx" as const, acpxAgent: "claude" as const, providerStartedTurns: true };

async function deliverProviderTurnEventsAfterRestart(input: {
  options: Record<string, unknown>;
  resumeActiveTurnId?: string;
  acknowledged: Array<[string, Record<string, unknown>]>;
  redelivered: Array<[string, Record<string, unknown>]>;
  removed?: number[];
  finishCall?: boolean;
}) {
  const stateDirectory = await mkdtemp(join(tmpdir(), "runnerd-provider-turn-start-"));
  const OriginalCore = durableControlPlane.DurablePrpControlPlane;
  let callbacks!: ConstructorParameters<typeof OriginalCore>[0];
  let core!: DurablePrpControlPlane;
  const coreSpy = vi.spyOn(durableControlPlane, "DurablePrpControlPlane").mockImplementation(function (options) {
    callbacks = options;
    return core = new OriginalCore(options);
  });
  onTestFinished(() => coreSpy.mockRestore());
  const bundle = createCapabilityRunnerdCodexTransport({
    runnerBinary: defaultCapabilityRunnerdBinary(), codexCommand: fakeCodex, codexArgs: fakeCodexArgs(stateDirectory), stateDirectory,
    ...(input.resumeActiveTurnId ? { resumeActiveTurnId: input.resumeActiveTurnId } : {}),
  });
  const toolCalls: Array<Record<string, unknown>> = [];
  bundle.transport.setServerRequestHandler(async request => {
    toolCalls.push(structuredClone(request.params));
    return { success: true, contentItems: [{ type: "inputText" as const, text: "{\"done\":true}" }] };
  });
  const delivered: Array<{ method: string; params: Record<string, any> }> = [];
  try {
    await bundle.transport.request("thread/start", { cwd: tmpdir() });
    const reader = bundle.transport.notifications()[Symbol.asyncIterator]();
    void (async () => { for (let next = await reader.next(); !next.done; next = await reader.next()) delivered.push(next.value); })().catch(() => undefined);
    await new Promise(done => setTimeout(done, 100));
    const before = delivered.length;
    const transport = bundle.transport as unknown as { options: Record<string, unknown> };
    transport.options = { ...transport.options, ...input.options };
    const identity = core.store.state.identity;
    const window = core.store.state.committedEvents;
    const envelope = (eventType: string, payload: Record<string, unknown>) =>
      ({ runId: identity.runId, turnId: identity.turnId, payload: { eventType, turnId: identity.turnId, payload } });
    input.acknowledged.forEach(([eventType, payload], index) => {
      const at = window.length - input.acknowledged.length + index;
      window[at] = { ...window[at]!, eventType, envelope: envelope(eventType, payload) };
    });
    for (const at of [...input.removed ?? []].sort((left, right) => right - left)) window.splice(window.length - input.acknowledged.length + at, 1);
    let seq = window.at(-1)!.sourceSeq;
    const commit = (eventType: string, payload: Record<string, unknown>) => {
      seq += 1;
      window.push({ sourceSeq: seq, sourceEventId: `provider-turn-start-${seq}`, eventType, priority: 1,
        envelope: envelope(eventType, payload), deliveryCount: 1, logicalEffectCount: 1 });
      return `provider-turn-start-${seq}`;
    };
    for (const [eventType, payload] of input.redelivered) commit(eventType, payload);
    (core.store as unknown as { onChange: (() => void) | null }).onChange?.();
    if (input.finishCall) {
      const sourceEventId = commit("tool.execution.started", { executionId: "exec-provider-finish", transport: "dynamic", name: "paperclip_finish", status: "running" });
      const outcome = await callbacks.onSemanticToolInput!({ callId: "exec-provider-finish", operationId: "paperclip_finish",
        input: { summary: "Done" }, sourceEventId, sourceEventType: "semantic_tool.input", correlation: identity });
      expect(outcome.isError).not.toBe(true);
    }
    await new Promise(done => setTimeout(done, 200));
    return { notifications: delivered.slice(before).filter(notification => notification.method.startsWith("turn/") || notification.method.startsWith("item/")), toolCalls };
  } finally {
    coreSpy.mockRestore();
    await bundle.transport.close().catch(() => undefined);
    await rm(stateDirectory, { recursive: true, force: true });
  }
}

const notificationTurns = (notifications: Array<{ method: string; params: Record<string, any> }>) =>
  notifications.map(notification => [notification.method, notification.params.turnId, notification.params.origin ?? null]);

it("gives the driver a provider turn's start before its next event when the start was acknowledged before a restart", async () => {
  const { notifications } = await deliverProviderTurnEventsAfterRestart({ options: optedInClaude,
    acknowledged: [["turn.started", providerTurnStart("provider-1")]],
    redelivered: [["item.completed", providerTurnItem("provider-1")], ["turn.completed", providerTurnTerminal("provider-1")]] });
  expect(notificationTurns(notifications)).toEqual([["turn/started", "provider-1", "provider"], ["item/completed", "provider-1", null], ["turn/completed", "provider-1", null]]);
  expect(notifications[0]!.params).toEqual(rehydrateRunnerdTurnNotification(providerTurnStart("provider-1"), notifications[1]!.params.threadId, "provider-1", "turn/started"));
}, 20_000);

it.each(["antigravity", "claude", "grok", "pi"] as const)("keeps a %s session running after it reports that it can steer", async acpxAgent => {
  const { notifications } = await deliverProviderTurnEventsAfterRestart({ options: { provider: "acpx", acpxAgent },
    acknowledged: [],
    redelivered: [["session.capabilities.updated", { turnControls: { steering: true, queuedFollowUp: false } }], ["item.completed", providerTurnItem("provider-1")]] });
  expect(notifications.map(notification => notification.method)).toEqual(["item/completed"]);
}, 20_000);

it("gives the driver a provider turn's start before its next event when the window removed events after the start", async () => {
  const { notifications } = await deliverProviderTurnEventsAfterRestart({ options: optedInClaude,
    acknowledged: [["turn.started", providerTurnStart("provider-1")], ["item.completed", providerTurnItem("provider-1")], ["item.completed", providerTurnItem("provider-1")]],
    removed: [1],
    redelivered: [["item.completed", providerTurnItem("provider-1")], ["turn.completed", providerTurnTerminal("provider-1")]] });
  expect(notificationTurns(notifications)).toEqual([["turn/started", "provider-1", "provider"], ["item/completed", "provider-1", null], ["turn/completed", "provider-1", null]]);
}, 20_000);

it("labels each provider turn's events with that turn when the recovery read names a later turn", async () => {
  const { notifications } = await deliverProviderTurnEventsAfterRestart({ options: optedInClaude, resumeActiveTurnId: "provider-2",
    acknowledged: [["turn.started", providerTurnStart("provider-1")]],
    redelivered: [["item.completed", providerTurnItem("provider-1")], ["turn.completed", providerTurnTerminal("provider-1")],
      ["turn.started", providerTurnStart("provider-2")], ["item.completed", providerTurnItem("provider-2")]] });
  expect(notificationTurns(notifications)).toEqual([["turn/started", "provider-1", "provider"], ["item/completed", "provider-1", null],
    ["turn/completed", "provider-1", null], ["turn/started", "provider-2", "provider"], ["item/completed", "provider-2", null]]);
}, 20_000);

it("gives no second start to the provider turn that the recovered driver already has as its active turn", async () => {
  const { notifications } = await deliverProviderTurnEventsAfterRestart({ options: optedInClaude, resumeActiveTurnId: "provider-1",
    acknowledged: [["turn.started", providerTurnStart("provider-1")]],
    redelivered: [["item.completed", providerTurnItem("provider-1")], ["turn.completed", providerTurnTerminal("provider-1")]] });
  expect(notificationTurns(notifications)).toEqual([["item/completed", "provider-1", null], ["turn/completed", "provider-1", null]]);
}, 20_000);

it("gives no second start to a provider turn whose start is delivered again", async () => {
  const { notifications } = await deliverProviderTurnEventsAfterRestart({ options: optedInClaude, acknowledged: [],
    redelivered: [["turn.started", providerTurnStart("provider-1")], ["item.completed", providerTurnItem("provider-1")], ["turn.completed", providerTurnTerminal("provider-1")]] });
  expect(notificationTurns(notifications)).toEqual([["turn/started", "provider-1", "provider"], ["item/completed", "provider-1", null], ["turn/completed", "provider-1", null]]);
}, 20_000);

it.each([
  ["not opted in", { provider: "acpx", acpxAgent: "claude" }, "provider"],
  ["a non-Claude agent", { provider: "acpx", acpxAgent: "codex", providerStartedTurns: true }, "provider"],
  ["another provider", { providerStartedTurns: true }, "provider"],
  ["a controller-started turn", optedInClaude, null],
] as const)("delivers a restarted turn's events as before for %s", async (_case, options, origin) => {
  const { notifications } = await deliverProviderTurnEventsAfterRestart({ options, resumeActiveTurnId: "controller-turn",
    acknowledged: [["turn.started", providerTurnStart("provider-1", origin)]],
    redelivered: [["item.completed", providerTurnItem("provider-1")], ["turn.completed", providerTurnTerminal("provider-1")]] });
  const threadId = notifications[0]!.params.threadId;
  expect(notifications).toEqual([
    { method: "item/completed", params: rehydrateRunnerdItemNotification(providerTurnItem("provider-1"), threadId, "controller-turn") },
    { method: "turn/completed", params: rehydrateRunnerdTurnNotification(providerTurnTerminal("provider-1"), threadId, "controller-turn", "turn/completed") },
  ]);
}, 20_000);

it("binds the finish call of a provider turn whose start was acknowledged before a restart to that turn", async () => {
  const { notifications, toolCalls } = await deliverProviderTurnEventsAfterRestart({ options: optedInClaude, resumeActiveTurnId: "provider-2",
    acknowledged: [["turn.started", providerTurnStart("provider-1")]], redelivered: [], finishCall: true });
  expect(notificationTurns(notifications)).toEqual([["turn/started", "provider-1", "provider"]]);
  expect(toolCalls).toEqual([expect.objectContaining({ turnId: "provider-1", tool: "paperclip_finish", callId: "exec-provider-finish" })]);
}, 20_000);

const loggedEvent = (sourceSeq: number, eventType: string, payload: Record<string, unknown>, runId = "run-1") =>
  ({ sourceSeq, eventType, envelope: { runId, payload: { eventType, payload } } });

it.each([
  ["Codex, OpenCode, Cursor Cloud and managed agents", (id: string) => ({ provider: "codex", providerTurnId: id })],
  ["ACPX agents (Claude, Grok, Copilot, Antigravity, Cursor)", (id: string) => providerTurnStart(id)],
  ["external agents", (id: string) => ({ provider: "dot", providerTurnId: id, turnId: id })],
  ["a turn id without a provider turn id", (id: string) => ({ turnId: id })],
  ["a nested turn id", (id: string) => ({ turn: { id } })],
] as const)("waits for the active turn's start, and only briefly once the bound turn has ended, from %s", (_source, payload) => {
  const log = [loggedEvent(1, "turn.started", payload("turn-1"))];
  const behind = (...events: typeof log) => createRunnerdTurnStartCursor("run-1", "turn-3", "turn-1").behind([...log, ...events]);
  expect(behind()).toBe(true);
  expect(behind(loggedEvent(2, "turn.started", payload("turn-2")), loggedEvent(3, "turn.completed", payload("turn-2")))).toBe(true);
  expect(behind(loggedEvent(2, "turn.completed", payload("turn-1"), "run-2"))).toBe(true);
  expect(behind(loggedEvent(2, "turn.completed", payload("turn-1")))).toBe(true);
  expect(behind(loggedEvent(2, "turn.completed", payload("turn-1")), loggedEvent(65, "item.delta", {}))).toBe(true);
  expect(behind(loggedEvent(2, "turn.completed", payload("turn-1")), loggedEvent(66, "item.delta", {}))).toBe(false);
  expect(behind(loggedEvent(2, "turn.started", payload("turn-3")))).toBe(false);
});

it("does not wait when the controller already has the active turn or has no turn", () => {
  const earlier = loggedEvent(1, "turn.started", providerTurnStart("turn-1"));
  expect(createRunnerdTurnStartCursor("run-1", "turn-2", "turn-2").behind([earlier])).toBe(false);
  expect(createRunnerdTurnStartCursor("run-1", "turn-2", "").behind([earlier])).toBe(false);
});

it("reads each replayed event once while it waits for the active turn's start", () => {
  let reads = 0;
  const events = [loggedEvent(1, "turn.started", providerTurnStart("turn-1"))];
  const cursor = createRunnerdTurnStartCursor("run-1", "turn-2", "turn-1");
  for (let sourceSeq = 2; sourceSeq <= 10_000; sourceSeq += 1) {
    const event = loggedEvent(sourceSeq, "item.delta", {});
    events.push(Object.defineProperty(event, "eventType", { get: () => { reads += 1; return "item.delta"; } }));
    expect(cursor.behind(events)).toBe(true);
  }
  expect(reads).toBe(9_999);
  expect(cursor.behind([...events, loggedEvent(10_001, "turn.started", providerTurnStart("turn-2"))])).toBe(false);
});

const command = (type: string, providerTurnId: string, result: Record<string, unknown> = {}, status: "completed" | "pending" = "completed") =>
  ({ type, status, result: status === "pending" ? null : { result: { providerTurnId, ...result } } });
const confirmedStop = (turnId: string) => command("turn.stop", turnId, { status: "stopped", providerExitConfirmed: true });

it("ends a turn only from a confirmed stop of an earlier attempt that no later controller turn followed", () => {
  const events = [loggedEvent(1, "turn.started", providerTurnStart("provider-2")), loggedEvent(2, "session.resumed", {})];
  const end = (commands: Array<ReturnType<typeof command>>, options: { own?: boolean; turnId?: string; events?: typeof events; nextTurnStarts?: boolean } = {}) =>
    runnerdRestoredStopTerminal({ commands: commands.map((entry, index) => ({ ...entry, controllerSeq: index + 1 })), committedEvents: options.events ?? events, identity: { runId: "run-1" } },
      options.turnId ?? "provider-2", { restoredThroughControllerSeq: options.own ? 0 : 10, nextTurnStarts: options.nextTurnStarts ?? false })?.status ?? null;
  const emptyStop = { type: "turn.stop", status: "completed" as const, result: { result: { status: "stopped", providerTurnId: null as unknown as string, providerExitConfirmed: true } } };
  expect(end([command("turn.start", "turn-1"), confirmedStop("provider-2")])).toBe("failed");
  expect(end([confirmedStop("provider-2"), emptyStop])).toBe("failed");
  expect(end([confirmedStop("provider-2")], { own: true })).toBeNull();
  expect(end([confirmedStop("provider-2")], { turnId: "provider-3" })).toBeNull();
  expect(end([command("turn.stop", "provider-2", {}, "pending")])).toBeNull();
  expect(end([command("turn.stop", "provider-2", { status: "stopped", providerExitConfirmed: false })])).toBeNull();
  expect(end([confirmedStop("provider-2"), command("turn.start", "turn-3")])).toBeNull();
  expect(end([confirmedStop("provider-2")], { events: events.slice(0, 1) })).toBeNull();
  expect(end([confirmedStop("provider-2")], { events: events.slice(0, 1), nextTurnStarts: true })).toBe("failed");
  expect(end([confirmedStop("provider-2")], { events: [events[0]!, loggedEvent(2, "turn.completed", providerTurnTerminal("provider-2"))], nextTurnStarts: true })).toBeNull();
});

const CRASH = "crash";
const stopOrders = [
  ["turn start", "stop requested", "stop confirmed", "resumed", "next turn start"],
  ["turn start", "stop requested", "resumed", "stop confirmed", "next turn start"],
].flatMap(order => Array.from({ length: order.length + 1 }, (_, at) => [...order.slice(0, at), CRASH, ...order.slice(at)]))
  .flatMap(steps => [true, false].flatMap(acknowledged => [true, false].map(together => ({ steps, acknowledged, together }))))
  .filter(({ steps, acknowledged }) => !acknowledged || steps[0] !== CRASH);

it("ends a stopped turn once and before the next turn in every order of start, stop, crash and resume (a next turn needs a resumed provider and a processed stop, so it is never earlier)", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "runnerd-stopped-turn-orders-"));
  const OriginalCore = durableControlPlane.DurablePrpControlPlane;
  let core!: DurablePrpControlPlane;
  const coreSpy = vi.spyOn(durableControlPlane, "DurablePrpControlPlane").mockImplementation(function (options) { return core = new OriginalCore(options); });
  const bundle = createCapabilityRunnerdCodexTransport({ runnerBinary: defaultCapabilityRunnerdBinary(), codexCommand: fakeCodex, codexArgs: fakeCodexArgs(stateDirectory), stateDirectory });
  const delivered: Array<{ method: string; params: Record<string, any> }> = [];
  let failure: unknown = null;
  try {
    await bundle.transport.request("thread/start", { cwd: tmpdir() });
    const reader = bundle.transport.notifications()[Symbol.asyncIterator]();
    void (async () => { for (let next = await reader.next(); !next.done; next = await reader.next()) delivered.push(next.value); })().catch(error => { failure = error; });
    await new Promise(done => setTimeout(done, 100));
    const transport = bundle.transport as unknown as { options: Record<string, unknown> };
    transport.options = { ...transport.options, ...optedInClaude };
    const liveStore = core.store as unknown as { onChange: (() => void) | null };
    const state = structuredClone(core.store.state), window = state.committedEvents;
    Object.defineProperty(core, "store", { configurable: true, value: { state } });
    const commands = state.commands as unknown as Array<Record<string, unknown>>;
    const changed = () => liveStore.onChange?.();
    const stored = (eventType: string, payload: Record<string, unknown>) =>
      ({ eventType, envelope: { runId: state.identity.runId, turnId: state.identity.turnId, payload: { eventType, turnId: state.identity.turnId, payload } } });
    const commit = (eventType: string, payload: Record<string, unknown>) => {
      const sourceSeq = window.at(-1)!.sourceSeq + 1;
      window.push({ ...stored(eventType, payload), sourceSeq, sourceEventId: `stopped-turn-${sourceSeq}`, priority: 1, deliveryCount: 1, logicalEffectCount: 1 });
      changed();
    };
    const deliverAll = async (marker: string) => {
      for (const name of [`${marker}-1`, `${marker}-2`]) {
        commit("item.completed", providerTurnItem(name));
        await vi.waitFor(() => expect(JSON.stringify(delivered)).toContain(`message-${name}`), { timeout: 5_000, interval: 2 });
      }
    };
    await deliverAll("ready");
    const actual: Record<string, string[]> = {}, expected: Record<string, string[]> = {};
    for (const [index, { steps, acknowledged, together }] of stopOrders.entries()) {
      const stopped = `stopped-${index}`, next = `next-${index}`, crashAt = steps.indexOf(CRASH);
      const restoredStop = steps.indexOf("stop requested") < crashAt;
      const events: Record<string, [string, Record<string, unknown>]> = { "turn start": ["turn.started", providerTurnStart(stopped)], resumed: ["session.resumed", {}], "next turn start": ["turn.started", providerTurnStart(next)] };
      const stop: Record<string, unknown> = { commandId: `stop-${index}`, controllerSeq: restoredStop ? 0 : 1_000_000, type: "turn.stop", payload: {}, status: "pending", result: null };
      const apply = (step: string) => {
        if (step === "stop requested") restoredStop ? commands.unshift(stop) : commands.push(stop);
        if (step === "stop confirmed") Object.assign(stop, { status: "completed", result: { result: { providerTurnId: stopped, status: "stopped", providerExitConfirmed: true } } });
      };
      const before = steps.slice(0, crashAt), from = delivered.length;
      const acknowledgedEvents = acknowledged ? before.filter(step => step in events) : [];
      acknowledgedEvents.forEach((step, at) => Object.assign(window.at(at - acknowledgedEvents.length)!, stored(...events[step]!)));
      before.forEach(apply);
      if (!acknowledged) for (const step of before) if (step in events) commit(...events[step]!);
      for (const step of steps.slice(crashAt + 1)) {
        if (!together) await new Promise(done => setTimeout(done, 5));
        if (step in events) commit(...events[step]!);
        else { apply(step); changed(); }
      }
      const endedEarlier = acknowledged && before.includes("next turn start");
      if (!endedEarlier) await vi.waitFor(() => expect(delivered.slice(from).map(({ method, params }) => `${method} ${params.turnId}`), steps.join(", ")).toContain(`turn/started ${next}`), { timeout: 5_000, interval: 2 });
      await deliverAll(`after-${index}`);
      commands.splice(commands.indexOf(stop), 1);
      const order = `${steps.join(", ")} (${acknowledged ? "acknowledged" : "not acknowledged"}, ${together ? "together" : "one at a time"})`;
      const turns = delivered.slice(from).filter(({ method }) => method === "turn/started" || method === "turn/completed").map(({ method, params }) => `${method} ${params.turnId}`);
      const ends = restoredStop && !endedEarlier;
      actual[order] = ends ? turns : turns.filter(turn => turn.startsWith("turn/completed"));
      expected[order] = ends ? [`turn/started ${stopped}`, `turn/completed ${stopped}`, `turn/started ${next}`] : [];
    }
    expect(Object.keys(actual)).toHaveLength(44);
    expect(actual).toEqual(expected);
    expect(failure).toBeNull();
  } finally {
    Reflect.deleteProperty(core, "store");
    coreSpy.mockRestore();
    await bundle.transport.close().catch(() => undefined);
    await rm(stateDirectory, { recursive: true, force: true });
  }
}, 60_000);

it("keeps the recorded end of a stopped turn and creates an end only when there is none", () => {
  const state = (...committedEvents: ReturnType<typeof loggedEvent>[]) => ({ commands: [confirmedStop("provider-2")], committedEvents, identity: { runId: "run-1" } });
  const start = loggedEvent(1, "turn.started", providerTurnStart("provider-2"));
  expect(runnerdTurnOutcome(state(start, loggedEvent(2, "turn.completed", providerTurnTerminal("provider-2"))), "provider-2")).toEqual({ recorded: true, terminal: { status: "completed", error: null } });
  expect(runnerdTurnOutcome(state(start), "provider-2")).toMatchObject({ recorded: false, terminal: { status: "failed", error: { code: "provider_turn_lost_on_restore" } } });
  expect(runnerdTurnOutcome(state(start), "provider-3")).toBeNull();
});

it("never removes the latest turn start from the event window", () => {
  const event = (sourceSeq: number, eventType: string) => ({ sourceSeq, sourceEventId: `event-${sourceSeq}`, eventType, priority: 1 as const, envelope: {}, deliveryCount: 1, logicalEffectCount: 1 });
  const identity = { runnerInstanceId: "runner", environmentLeaseId: "lease", runId: "run-1", normalizedSessionId: "session", turnId: "turn", itemId: "item" };
  const committedEvents = [event(1, "turn.started"), event(2, "turn.started")];
  for (let seq = 3; seq < 5_000; seq += 1) {
    committedEvents.push(event(seq, "item.delta"));
    if (committedEvents.length > 64) committedEvents.splice(durableControlPlane.evictionCandidate({ committedEvents, commands: [], identity }), 1);
  }
  expect(committedEvents.filter(item => item.eventType === "turn.started").map(item => item.sourceSeq)).toEqual([2]);
});
