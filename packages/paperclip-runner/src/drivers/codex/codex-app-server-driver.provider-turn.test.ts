import {
  FakeCodexTransport,
  HarnessOperationAlreadyTerminalError,
  HarnessStaleTurnError,
  WORKSPACE,
  collectUntilTerminal,
  describe,
  expect,
  it,
  makeDriver,
  result,
} from "./codex-app-server-driver.test-support.js";
import { RUNNERD_RUN_TERMINAL } from "./codex-driver-values.js";
import type { HarnessSessionRecoveryResult } from "../../contracts/harness-driver.js";

async function completedFirstTurn(awaiting: boolean) {
  const transport = new FakeCodexTransport();
  const session = await makeDriver([transport]).openSession({
    runId: "provider-turn", normalizedSessionId: "provider-turn-session", workingDirectory: WORKSPACE,
  });
  await session.startTurn({ message: { role: "user", text: "Start a background install." } });
  transport.push("turn/started", { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } });
  transport.push("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "completed", items: [] },
    ...(awaiting ? { awaitingProviderTurn: true } : {}) });
  const events = session.events()[Symbol.asyncIterator]();
  const first = await collectUntilTerminal({ [Symbol.asyncIterator]: () => events });
  return { transport, session, events, first };
}

async function restoredAfterFirstTurn(awaiting: boolean) {
  const first = new FakeCodexTransport();
  const second = new FakeCodexTransport();
  const driver = makeDriver([first, second]);
  const original = await driver.openSession({
    runId: "provider-turn", normalizedSessionId: "provider-turn-session", workingDirectory: WORKSPACE,
  });
  await original.startTurn({ message: { role: "user", text: "Start a background install." } });
  first.push("turn/started", { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } });
  first.push("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "completed", items: [] },
    ...(awaiting ? { awaitingProviderTurn: true } : {}) });
  await collectUntilTerminal(original.events());
  const checkpoint = await original.snapshot();
  await original.close({ reason: "controller restarted" });
  second.readResponse = { thread: { id: "thread-1", sessionId: "provider-session-1", cwd: WORKSPACE,
    turns: [{ id: "turn-1", status: "completed", items: [] }] } };
  const recovery = await driver.recoverSession!(checkpoint);
  expect(recovery).toMatchObject({ recovered: true });
  const session = recovery.session!;
  return { transport: second, session, checkpoint, events: session.events()[Symbol.asyncIterator]() };
}

async function reconciledActiveTurn(awaiting: boolean) {
  const first = new FakeCodexTransport();
  const second = new FakeCodexTransport();
  const driver = makeDriver([first, second]);
  const original = await driver.openSession({
    runId: "provider-turn", normalizedSessionId: "provider-turn-session", workingDirectory: WORKSPACE,
  });
  await original.startTurn({ message: { role: "user", text: "Start a background install." } });
  const checkpoint = await original.snapshot();
  expect(checkpoint.activeTurnId).toBe("turn-1");
  await original.close({ reason: "controller restarted" });
  second.readResponse = { thread: { id: "thread-1", sessionId: "provider-session-1", cwd: WORKSPACE,
    turns: [{ id: "turn-1", status: "completed", items: [], ...(awaiting ? { awaitingProviderTurn: true } : {}) }] } };
  const recovery = await driver.recoverSession!(checkpoint);
  expect(recovery).toMatchObject({ recovered: true });
  const session = recovery.session!;
  return { transport: second, session, events: session.events()[Symbol.asyncIterator]() };
}

async function nextUntil(events: AsyncIterator<{ eventType: string; payload: Record<string, unknown> }>, done: (eventType: string) => boolean) {
  const collected: Array<{ eventType: string; payload: Record<string, unknown>; turnId?: string }> = [];
  for (;;) {
    const next = await events.next();
    if (next.done) return collected;
    collected.push(next.value);
    if (done(next.value.eventType)) return collected;
  }
}

describe("Codex app-server driver with provider-started turns", () => {
  it("marks an awaited terminal and adopts the provider's own next turn with its result", async () => {
    const { transport, session, events, first } = await completedFirstTurn(true);
    expect(first.at(-1)).toMatchObject({ eventType: "turn.completed", payload: { status: "completed", awaitingProviderTurn: true } });
    transport.push("turn/started", { threadId: "thread-1", turn: { id: "provider-1", status: "inProgress" }, origin: "provider" });
    transport.push("paperclip/runResult", { threadId: "thread-1", turnId: "provider-1", result });
    transport.push("turn/completed", { threadId: "thread-1", turn: { id: "provider-1", status: "completed", items: [] } });
    const second = await nextUntil(events, eventType => eventType === "turn.completed");
    expect(second.some(event => event.eventType === "session.failed")).toBe(false);
    expect(second.find(event => event.eventType === "turn.started")).toMatchObject({ turnId: "provider-1", payload: { origin: "provider" } });
    expect(second.at(-1)).toMatchObject({ eventType: "turn.completed", turnId: "provider-1" });
    expect(second.at(-1)!.payload).not.toHaveProperty("awaitingProviderTurn");
    expect((await session.snapshot()).semanticResult).toMatchObject({ result, turnId: "provider-1" });
    await session.close({ reason: "fixture complete" });
  });

  it("still fails closed on a provider-started turn the Runner did not await", async () => {
    const { transport, session, events, first } = await completedFirstTurn(false);
    expect(first.at(-1)!.payload).not.toHaveProperty("awaitingProviderTurn");
    transport.push("turn/started", { threadId: "thread-1", turn: { id: "provider-1", status: "inProgress" }, origin: "provider" });
    const failed = await nextUntil(events, eventType => eventType === "session.failed");
    expect(failed.at(-1)).toMatchObject({ eventType: "session.failed", payload: { code: "turn_binding_mismatch" } });
    await session.close({ reason: "fixture complete" }).catch(() => undefined);
  });

  it("acknowledges an interrupt during the wait without sending one to the provider and clears awaitingProviderTurn", async () => {
    const { transport, session, events } = await completedFirstTurn(true);
    await session.interrupt!({ reason: "Stop" });
    const acknowledged = await nextUntil(events, eventType => eventType === "item.completed");
    expect(acknowledged.at(-1)).toMatchObject({ payload: { kind: "interrupt_acknowledgement", status: "provider_turn_wait_ended" } });
    expect(transport.calls.some(request => request.method === "turn/interrupt")).toBe(false);
    expect(await session.snapshot()).not.toHaveProperty("awaitingProviderTurn");
    transport.push("turn/started", { threadId: "thread-1", turn: { id: "provider-1", status: "inProgress" }, origin: "provider" });
    const failed = await nextUntil(events, eventType => eventType === "session.failed");
    expect(failed.at(-1)).toMatchObject({ eventType: "session.failed", payload: { code: "turn_binding_mismatch" } });
    await session.close({ reason: "fixture complete" }).catch(() => undefined);
  });

  it("never interrupts a running provider-started turn for the wait's own end", async () => {
    const { transport, session, events } = await completedFirstTurn(true);
    transport.push("turn/started", { threadId: "thread-1", turn: { id: "provider-1", status: "inProgress" }, origin: "provider" });
    await nextUntil(events, eventType => eventType === "turn.started");
    await expect(session.interrupt!({ turnId: "turn-1", reason: "cap" })).rejects.toBeInstanceOf(HarnessStaleTurnError);
    expect(transport.calls.some(request => request.method === "turn/interrupt")).toBe(false);
    await session.close({ reason: "fixture complete" });
  });

  it("ends the wait on the Runner's run.terminal only while awaiting with no turn, and ignores a forged one", async () => {
    const forged = await completedFirstTurn(true);
    forged.transport.push("paperclip/runTerminal", { threadId: "thread-1" });
    forged.transport.push("turn/started", { threadId: "thread-1", turn: { id: "provider-1", status: "inProgress" }, origin: "provider" });
    const untouched = await nextUntil(forged.events, eventType => eventType === "turn.started");
    expect(untouched.some(event => event.payload.kind === "interrupt_acknowledgement")).toBe(false);
    await forged.session.close({ reason: "fixture complete" });

    const awaiting = await completedFirstTurn(true);
    awaiting.transport.push("paperclip/runTerminal", { [RUNNERD_RUN_TERMINAL]: true, threadId: "thread-1" });
    const ended = await nextUntil(awaiting.events, eventType => eventType === "item.completed");
    expect(ended.filter(event => event.payload.kind === "interrupt_acknowledgement")).toHaveLength(1);
    expect(ended.at(-1)).toMatchObject({ payload: { kind: "interrupt_acknowledgement", status: "provider_turn_wait_ended", cause: "run_terminal" } });
    expect(await awaiting.session.snapshot()).not.toHaveProperty("awaitingProviderTurn");
    awaiting.transport.push("paperclip/runTerminal", { [RUNNERD_RUN_TERMINAL]: true, threadId: "thread-1" });
    awaiting.transport.push("turn/started", { threadId: "thread-1", turn: { id: "provider-1", status: "inProgress" }, origin: "provider" });
    const afterSecond = await nextUntil(awaiting.events, eventType => eventType === "session.failed");
    expect(afterSecond.some(event => event.payload.kind === "interrupt_acknowledgement")).toBe(false);
    await awaiting.session.close({ reason: "fixture complete" }).catch(() => undefined);

    const ordinary = await completedFirstTurn(false);
    ordinary.transport.push("paperclip/runTerminal", { [RUNNERD_RUN_TERMINAL]: true, threadId: "thread-1" });
    ordinary.transport.push("turn/started", { threadId: "thread-1", turn: { id: "provider-1", status: "inProgress" }, origin: "provider" });
    const after = await nextUntil(ordinary.events, eventType => eventType === "session.failed");
    expect(after.some(event => event.payload.kind === "interrupt_acknowledgement")).toBe(false);
    await ordinary.session.close({ reason: "fixture complete" }).catch(() => undefined);
  });

  it("keeps the wait across a controller restart and adopts the provider's own next turn", async () => {
    const { transport, session, checkpoint, events } = await restoredAfterFirstTurn(true);
    expect(checkpoint).toMatchObject({ activeTurnId: null, semanticResult: null, awaitingProviderTurn: true });
    expect(await session.snapshot()).toMatchObject({ awaitingProviderTurn: true });
    transport.push("turn/started", { threadId: "thread-1", turn: { id: "provider-1", status: "inProgress" }, origin: "provider" });
    transport.push("paperclip/runResult", { threadId: "thread-1", turnId: "provider-1", result });
    transport.push("turn/completed", { threadId: "thread-1", turn: { id: "provider-1", status: "completed", items: [] } });
    const adopted = await nextUntil(events, eventType => eventType === "turn.completed" || eventType === "session.failed");
    expect(adopted.some(event => event.eventType === "session.failed")).toBe(false);
    expect(adopted.find(event => event.eventType === "turn.started")).toMatchObject({ turnId: "provider-1", payload: { origin: "provider" } });
    expect(adopted.at(-1)).toMatchObject({ eventType: "turn.completed", turnId: "provider-1" });
    const settled = await session.snapshot();
    expect(settled.semanticResult).toMatchObject({ result, turnId: "provider-1" });
    expect(settled).not.toHaveProperty("awaitingProviderTurn");
    await session.close({ reason: "fixture complete" });
  });

  it("marks a persisted active turn that a restart reconciles as awaiting, then adopts the provider's own next turn", async () => {
    const { transport, session, events } = await reconciledActiveTurn(true);
    const reconciled = await nextUntil(events, eventType => eventType === "turn.completed");
    expect(reconciled.at(-1)).toMatchObject({ eventType: "turn.completed", turnId: "turn-1",
      payload: { status: "completed", awaitingProviderTurn: true } });
    expect(await session.snapshot()).toMatchObject({ activeTurnId: null, semanticResult: null, awaitingProviderTurn: true });
    transport.push("turn/started", { threadId: "thread-1", turn: { id: "provider-1", status: "inProgress" }, origin: "provider" });
    transport.push("paperclip/runResult", { threadId: "thread-1", turnId: "provider-1", result });
    transport.push("turn/completed", { threadId: "thread-1", turn: { id: "provider-1", status: "completed", items: [] } });
    const adopted = await nextUntil(events, eventType => eventType === "turn.completed" || eventType === "session.failed");
    expect(adopted.some(event => event.eventType === "session.failed")).toBe(false);
    expect(adopted.find(event => event.eventType === "turn.started")).toMatchObject({ turnId: "provider-1", payload: { origin: "provider" } });
    expect(adopted.at(-1)).toMatchObject({ eventType: "turn.completed", turnId: "provider-1" });
    expect((await session.snapshot()).semanticResult).toMatchObject({ result, turnId: "provider-1" });
    await session.close({ reason: "fixture complete" });
  });

  it("reconciles an unmarked persisted active turn as an ordinary terminal", async () => {
    const { transport, session, events } = await reconciledActiveTurn(false);
    const reconciled = await nextUntil(events, eventType => eventType === "turn.completed");
    expect(reconciled.at(-1)).toMatchObject({ eventType: "turn.completed", turnId: "turn-1" });
    expect(reconciled.at(-1)!.payload).not.toHaveProperty("awaitingProviderTurn");
    expect(await session.snapshot()).not.toHaveProperty("awaitingProviderTurn");
    transport.push("turn/started", { threadId: "thread-1", turn: { id: "provider-1", status: "inProgress" }, origin: "provider" });
    const failed = await nextUntil(events, eventType => eventType === "session.failed");
    expect(failed.at(-1)).toMatchObject({ eventType: "session.failed", payload: { code: "turn_binding_mismatch" } });
    await session.close({ reason: "fixture complete" }).catch(() => undefined);
  });

  it("writes no wait marker in a snapshot taken outside a wait", async () => {
    const ordinary = await completedFirstTurn(false);
    expect(await ordinary.session.snapshot()).not.toHaveProperty("awaitingProviderTurn");
    await ordinary.session.close({ reason: "fixture complete" });
    const opened = await makeDriver([new FakeCodexTransport()]).openSession({
      runId: "provider-turn", normalizedSessionId: "provider-turn-session", workingDirectory: WORKSPACE,
    });
    expect(await opened.snapshot()).not.toHaveProperty("awaitingProviderTurn");
    await opened.close({ reason: "fixture complete" });
  });

  it("still fails closed on a provider-started turn after a restore with no wait", async () => {
    const { transport, session, checkpoint, events } = await restoredAfterFirstTurn(false);
    expect(checkpoint).not.toHaveProperty("awaitingProviderTurn");
    transport.push("turn/started", { threadId: "thread-1", turn: { id: "provider-1", status: "inProgress" }, origin: "provider" });
    const failed = await nextUntil(events, eventType => eventType === "session.failed");
    expect(failed.at(-1)).toMatchObject({ eventType: "session.failed", payload: { code: "turn_binding_mismatch" } });
    await session.close({ reason: "fixture complete" }).catch(() => undefined);
  });

  it("acknowledges an interrupt during a restored wait without sending one to the provider", async () => {
    const { transport, session, events } = await restoredAfterFirstTurn(true);
    await session.interrupt!({ reason: "Stop" });
    let acknowledged = await events.next();
    while (!acknowledged.done && acknowledged.value.payload.kind !== "interrupt_acknowledgement") acknowledged = await events.next();
    expect(acknowledged.value).toMatchObject({ payload: { kind: "interrupt_acknowledgement", status: "provider_turn_wait_ended" } });
    expect(transport.calls.some(request => request.method === "turn/interrupt")).toBe(false);
    await session.close({ reason: "fixture complete" });
  });

  it("keeps rejecting an interrupt after a terminal that does not await", async () => {
    const { session } = await completedFirstTurn(false);
    await expect(session.interrupt!({ reason: "Stop" })).rejects.toBeInstanceOf(HarnessOperationAlreadyTerminalError);
    await session.close({ reason: "fixture complete" });
  });
});

type StreamEvent = { eventType: string; payload: Record<string, unknown>; turnId?: string };

async function restartedDuringWait(history: Array<Record<string, unknown>>, awaiting = true) {
  const first = new FakeCodexTransport();
  const second = new FakeCodexTransport();
  const driver = makeDriver([first, second]);
  const original = await driver.openSession({
    runId: "provider-turn", normalizedSessionId: "provider-turn-session", workingDirectory: WORKSPACE,
  });
  await original.startTurn({ message: { role: "user", text: "Start a background install." } });
  first.push("turn/started", { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } });
  first.push("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "completed", items: [] },
    ...(awaiting ? { awaitingProviderTurn: true } : {}) });
  await collectUntilTerminal(original.events());
  const checkpoint = await original.snapshot();
  await original.close({ reason: "controller restarted" });
  second.readResponse = { thread: { id: "thread-1", sessionId: "provider-session-1", cwd: WORKSPACE,
    turns: [{ id: "turn-1", status: "completed", items: [], ...(awaiting ? { awaitingProviderTurn: true } : {}) }, ...history] } };
  return { recovery: await driver.recoverSession!(checkpoint), transport: second };
}

async function restartedDuringActiveTurn(turns: Array<Record<string, unknown>>, beforeRecovery?: (transport: FakeCodexTransport) => void) {
  const first = new FakeCodexTransport();
  const second = new FakeCodexTransport();
  const driver = makeDriver([first, second]);
  const original = await driver.openSession({
    runId: "provider-turn", normalizedSessionId: "provider-turn-session", workingDirectory: WORKSPACE,
  });
  await original.startTurn({ message: { role: "user", text: "Start a background install." } });
  const checkpoint = await original.snapshot();
  expect(checkpoint.activeTurnId).toBe("turn-1");
  await original.close({ reason: "controller restarted" });
  second.readResponse = { thread: { id: "thread-1", sessionId: "provider-session-1", cwd: WORKSPACE, turns } };
  beforeRecovery?.(second);
  return { recovery: await driver.recoverSession!(checkpoint).catch((error: unknown): HarnessSessionRecoveryResult => ({ recovered: false, reason: String(error) })), transport: second };
}

const agentMessage = (turnId: string) => ({ id: `msg-${turnId}`, type: "agentMessage", text: `work in ${turnId}` });

function releaseProviderTurn(transport: FakeCodexTransport, turnId: string, options: { complete: boolean; awaiting?: boolean; withResult?: boolean }) {
  transport.push("turn/started", { threadId: "thread-1", turn: { id: turnId, status: "inProgress" }, origin: "provider" });
  transport.push("item/completed", { threadId: "thread-1", turnId, item: agentMessage(turnId) });
  transport.push("thread/tokenUsage/updated", { threadId: "thread-1", turnId,
    tokenUsage: { total: { inputTokens: turnId === "provider-1" ? 100 : 200, outputTokens: 10 } } });
  if (options.withResult) transport.push("paperclip/runResult", { threadId: "thread-1", turnId, result });
  if (options.complete) {
    transport.push("turn/completed", { threadId: "thread-1", turn: { id: turnId, status: "completed", items: [] },
      ...(options.awaiting ? { awaitingProviderTurn: true } : {}) });
  }
}

async function streamUntil(events: AsyncIterator<StreamEvent>, done: (event: StreamEvent) => boolean) {
  const collected: StreamEvent[] = [];
  for (;;) {
    const next = await events.next();
    if (next.done) return collected;
    collected.push(next.value);
    if (next.value.eventType === "session.failed" || done(next.value)) return collected;
  }
}

const startedTurns = (events: StreamEvent[]) => events.filter(event => event.eventType === "turn.started").map(event => ({ turnId: event.turnId, origin: event.payload.origin }));
const itemTurns = (events: StreamEvent[]) => events.filter(event => event.eventType === "item.completed" && event.payload.kind === "agentMessage").map(event => event.turnId);
const usageTurns = (events: StreamEvent[]) => events.filter(event => event.payload.kind === "usage").map(event => event.turnId);
const completedTurn = (turnId: string) => (event: StreamEvent) => event.eventType === "turn.completed" && event.turnId === turnId;
const startedTurn = (turnId: string) => (event: StreamEvent) => event.eventType === "turn.started" && event.turnId === turnId;

describe("Codex app-server driver after a controller restart during a wait for the provider's turn", () => {
  it("lets the stream deliver one later provider-started turn that is still in progress", async () => {
    const { recovery, transport } = await restartedDuringWait([{ id: "provider-1", status: "inProgress", items: [agentMessage("provider-1")] }]);
    expect(recovery).toMatchObject({ recovered: true });
    const session = recovery.session!;
    expect(await session.snapshot()).toMatchObject({ activeTurnId: null, awaitingProviderTurn: true, dispositionOnlyRecoveryConsumed: false });
    const events = session.events()[Symbol.asyncIterator]() as AsyncIterator<StreamEvent>;
    releaseProviderTurn(transport, "provider-1", { complete: true, withResult: true });
    const seen = await streamUntil(events, completedTurn("provider-1"));
    expect(seen.filter(event => event.eventType === "session.failed")).toEqual([]);
    expect(startedTurns(seen)).toEqual([{ turnId: "provider-1", origin: "provider" }]);
    expect(itemTurns(seen)).toEqual(["provider-1"]);
    expect(usageTurns(seen)).toEqual(["provider-1"]);
    const snapshot = await session.snapshot();
    expect(snapshot.semanticResult).toMatchObject({ result, turnId: "provider-1" });
    expect(snapshot).toMatchObject({ dispositionOnlyRecoveryConsumed: false, dispositionOnlyRecoveryTurnId: null });
    await session.close({ reason: "fixture complete" });
  });

  it("lets the stream deliver a finished provider-started turn and the next one in progress", async () => {
    const { recovery, transport } = await restartedDuringWait([
      { id: "provider-1", status: "completed", items: [agentMessage("provider-1")], awaitingProviderTurn: true },
      { id: "provider-2", status: "inProgress", items: [agentMessage("provider-2")] },
    ]);
    expect(recovery).toMatchObject({ recovered: true });
    const session = recovery.session!;
    const events = session.events()[Symbol.asyncIterator]() as AsyncIterator<StreamEvent>;
    releaseProviderTurn(transport, "provider-1", { complete: true, awaiting: true });
    releaseProviderTurn(transport, "provider-2", { complete: false });
    const seen = await streamUntil(events, event => event.payload.kind === "usage" && event.turnId === "provider-2");
    expect(seen.filter(event => event.eventType === "session.failed")).toEqual([]);
    expect(startedTurns(seen)).toEqual([{ turnId: "provider-1", origin: "provider" }, { turnId: "provider-2", origin: "provider" }]);
    expect(itemTurns(seen)).toEqual(["provider-1", "provider-2"]);
    expect(usageTurns(seen)).toEqual(["provider-1", "provider-2"]);
    expect(seen.find(completedTurn("provider-1"))).toMatchObject({ payload: { awaitingProviderTurn: true } });
    expect(await session.snapshot()).toMatchObject({ activeTurnId: "provider-2", dispositionOnlyRecoveryConsumed: false });
    await session.close({ reason: "fixture complete" });
  });

  it("lets the stream deliver two finished provider-started turns and settles the last one's result", async () => {
    const { recovery, transport } = await restartedDuringWait([
      { id: "provider-1", status: "completed", items: [agentMessage("provider-1")], awaitingProviderTurn: true },
      { id: "provider-2", status: "completed", items: [agentMessage("provider-2")] },
    ]);
    expect(recovery).toMatchObject({ recovered: true });
    const session = recovery.session!;
    const events = session.events()[Symbol.asyncIterator]() as AsyncIterator<StreamEvent>;
    releaseProviderTurn(transport, "provider-1", { complete: true, awaiting: true });
    releaseProviderTurn(transport, "provider-2", { complete: true, withResult: true });
    const seen = await streamUntil(events, completedTurn("provider-2"));
    expect(seen.filter(event => event.eventType === "session.failed")).toEqual([]);
    expect(startedTurns(seen)).toEqual([{ turnId: "provider-1", origin: "provider" }, { turnId: "provider-2", origin: "provider" }]);
    expect(itemTurns(seen)).toEqual(["provider-1", "provider-2"]);
    expect(usageTurns(seen)).toEqual(["provider-1", "provider-2"]);
    expect(seen.find(completedTurn("provider-1"))).toMatchObject({ payload: { awaitingProviderTurn: true } });
    expect(seen.find(completedTurn("provider-2"))!.payload).not.toHaveProperty("awaitingProviderTurn");
    const snapshot = await session.snapshot();
    expect(snapshot.semanticResult).toMatchObject({ result, turnId: "provider-2" });
    expect(snapshot).toMatchObject({ dispositionOnlyRecoveryConsumed: false });
    await session.close({ reason: "fixture complete" });
  });

  it("still refuses two later turns after a checkpoint that was not waiting", async () => {
    const { recovery } = await restartedDuringWait([
      { id: "turn-2", status: "completed", items: [] },
      { id: "turn-3", status: "inProgress", items: [] },
    ], false);
    expect(recovery).toEqual({ recovered: false, reason: "provider exposed multiple uncheckpointed disposition recovery turns" });
  });

  it("settles a persisted active turn the read reports awaited and lets the stream deliver the provider's turn after it", async () => {
    const { recovery, transport } = await restartedDuringActiveTurn([
      { id: "turn-1", status: "completed", items: [], awaitingProviderTurn: true },
      { id: "provider-1", status: "inProgress", items: [] },
    ]);
    expect(recovery).toMatchObject({ recovered: true });
    const session = recovery.session!;
    const events = session.events()[Symbol.asyncIterator]() as AsyncIterator<StreamEvent>;
    const reconciled = await streamUntil(events, completedTurn("turn-1"));
    expect(reconciled.at(-1)).toMatchObject({ eventType: "turn.completed", turnId: "turn-1", payload: { awaitingProviderTurn: true } });
    expect(await session.snapshot()).toMatchObject({ activeTurnId: null, awaitingProviderTurn: true });
    releaseProviderTurn(transport, "provider-1", { complete: true, withResult: true });
    const adopted = await streamUntil(events, completedTurn("provider-1"));
    expect(adopted.filter(event => event.eventType === "session.failed")).toEqual([]);
    expect(adopted.find(startedTurn("provider-1"))).toMatchObject({ payload: { origin: "provider" } });
    expect((await session.snapshot()).semanticResult).toMatchObject({ result, turnId: "provider-1" });
    await session.close({ reason: "fixture complete" });
  });

  it("reconciles the persisted turn before admitting a provider start queued before the recovery", async () => {
    const closeReasons: unknown[] = [];
    const { recovery } = await restartedDuringActiveTurn([
      { id: "turn-1", status: "completed", items: [], awaitingProviderTurn: true },
      { id: "provider-1", status: "inProgress", items: [] },
    ], transport => {
      const close = transport.close.bind(transport);
      transport.close = async (reason?: string) => { closeReasons.push(reason); await close(); };
      releaseProviderTurn(transport, "provider-1", { complete: true, withResult: true });
    });
    expect(closeReasons).toEqual([]);
    expect(recovery).toMatchObject({ recovered: true });
    const session = recovery.session!;
    const events = session.events()[Symbol.asyncIterator]() as AsyncIterator<StreamEvent>;
    const seen = await streamUntil(events, completedTurn("provider-1"));
    expect(seen.filter(event => event.eventType === "session.failed")).toEqual([]);
    expect(seen.find(completedTurn("turn-1"))).toMatchObject({ payload: { awaitingProviderTurn: true } });
    expect(seen.findIndex(completedTurn("turn-1"))).toBeLessThan(seen.findIndex(startedTurn("provider-1")));
    expect(startedTurns(seen)).toEqual([{ turnId: "provider-1", origin: "provider" }]);
    expect(itemTurns(seen)).toEqual(["provider-1"]);
    expect((await session.snapshot()).semanticResult).toMatchObject({ result, turnId: "provider-1" });
    await session.close({ reason: "fixture complete" });
  });

  it("accepts the provider's turn in progress when the stream already settled the persisted turn into a wait before the reconciliation judged it", async () => {
    const { recovery, transport } = await restartedDuringActiveTurn([
      { id: "turn-1", status: "completed", items: [], awaitingProviderTurn: true },
      { id: "provider-1", status: "inProgress", items: [] },
    ], second => second.push("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "completed", items: [] }, awaitingProviderTurn: true }));
    expect(recovery.reason).toBeUndefined();
    const session = recovery.session!;
    expect(await session.snapshot()).toMatchObject({ activeTurnId: null, awaitingProviderTurn: true });
    const events = session.events()[Symbol.asyncIterator]() as AsyncIterator<StreamEvent>;
    releaseProviderTurn(transport, "provider-1", { complete: true, withResult: true });
    const seen = await streamUntil(events, completedTurn("provider-1"));
    expect(seen.filter(event => event.eventType === "session.failed")).toEqual([]);
    expect(seen.filter(completedTurn("turn-1"))).toHaveLength(1);
    expect(seen.find(completedTurn("turn-1"))).toMatchObject({ payload: { awaitingProviderTurn: true } });
    expect(startedTurns(seen)).toEqual([{ turnId: "provider-1", origin: "provider" }]);
    expect((await session.snapshot()).semanticResult).toMatchObject({ result, turnId: "provider-1" });
    await session.close({ reason: "fixture complete" });
  });

  it("admits at once a provider start that arrives after the stream settled the persisted turn into a wait, while the reconciliation is still reading", async () => {
    const { recovery, transport } = await restartedDuringActiveTurn([
      { id: "turn-1", status: "completed", items: [], awaitingProviderTurn: true },
      { id: "provider-1", status: "inProgress", items: [] },
    ], second => {
      second.push("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "completed", items: [] }, awaitingProviderTurn: true });
      second.push("turn/started", { threadId: "thread-1", turn: { id: "provider-1", status: "inProgress" }, origin: "provider" });
    });
    expect(recovery.reason).toBeUndefined();
    const session = recovery.session!;
    const events = session.events()[Symbol.asyncIterator]() as AsyncIterator<StreamEvent>;
    const seen = await streamUntil(events, event => event.eventType === "session.reconciled");
    expect(seen.filter(event => event.eventType === "session.failed")).toEqual([]);
    expect(startedTurns(seen)).toEqual([{ turnId: "provider-1", origin: "provider" }]);
    expect(seen.at(-1)).toMatchObject({ eventType: "session.reconciled", payload: { activeTurnId: "provider-1" } });
    transport.push("paperclip/runResult", { threadId: "thread-1", turnId: "provider-1", result });
    transport.push("turn/completed", { threadId: "thread-1", turn: { id: "provider-1", status: "completed", items: [] } });
    await streamUntil(events, completedTurn("provider-1"));
    expect((await session.snapshot()).semanticResult).toMatchObject({ result, turnId: "provider-1" });
    await session.close({ reason: "fixture complete" });
  });

  type ReportedTurn = { id: string; status: string; awaitingProviderTurn?: boolean };
  const ended = (id: string, awaitingProviderTurn = true): ReportedTurn => ({ id, status: "completed", ...(awaitingProviderTurn ? { awaitingProviderTurn } : {}) });
  const running = (id: string): ReportedTurn => ({ id, status: "inProgress" });
  const RECONCILIATION_LIST = 2;

  function pushChanges(transport: FakeCodexTransport, changes: ReportedTurn[]) {
    for (const { id, status, awaitingProviderTurn } of changes) {
      if (status === "inProgress") transport.push("turn/started", { threadId: "thread-1", turn: { id, status }, origin: "provider" });
      else transport.push("turn/completed", { threadId: "thread-1", turn: { id, status, items: [] }, ...(awaitingProviderTurn ? { awaitingProviderTurn } : {}) });
    }
  }

  async function turnsChangeDuringTheRead(reported: ReportedTurn[], changes: ReportedTurn[], threadId = "thread-1", afterChanges?: (transport: FakeCodexTransport) => void) {
    let lists = 0;
    return restartedDuringActiveTurn([], second => {
      const thread = (id: string) => ({ thread: { id, sessionId: "provider-session-1", cwd: WORKSPACE, turns: reported.map(turn => ({ ...turn, items: [] })) } });
      second.readResponse = thread("thread-1");
      const request = second.request.bind(second);
      second.request = async (method: string, params: Record<string, unknown>) => {
        if (method === "thread/read" && lists === RECONCILIATION_LIST - 1) second.readResponse = thread(threadId);
        const response = await request(method, params);
        if (method !== "thread/turns/list") return response;
        lists += 1;
        if (lists !== RECONCILIATION_LIST) return response;
        pushChanges(second, changes);
        afterChanges?.(second);
        await new Promise(done => setTimeout(done, 20));
        return response;
      };
    });
  }

  it.each([
    ["the active turn ends", [running("turn-1")], [ended("turn-1")], [], null],
    ["the active turn ends and the provider's turn starts", [running("turn-1")], [ended("turn-1"), running("provider-1")], ["provider-1"], "provider-1"],
    ["the provider's reported turn starts and ends", [ended("turn-1"), running("provider-1")], [ended("turn-1"), running("provider-1"), ended("provider-1", false)], ["provider-1"], null],
    ["three turns end one after another", [running("turn-1")], [ended("turn-1"), running("provider-1"), ended("provider-1"), running("provider-2"), ended("provider-2", false)], ["provider-1", "provider-2"], null],
  ])("recovers when the list of turns is old because %s during the read", async (_case, reported, changes, started, activeTurnId) => {
    const { recovery } = await turnsChangeDuringTheRead(reported, changes);
    expect(recovery.reason).toBeUndefined();
    const session = recovery.session!;
    const events = session.events()[Symbol.asyncIterator]() as AsyncIterator<StreamEvent>;
    const seen = await streamUntil(events, event => event.eventType === "session.reconciled");
    expect(seen.filter(event => event.eventType === "session.failed")).toEqual([]);
    expect(startedTurns(seen)).toEqual(started.map(turnId => ({ turnId, origin: "provider" })));
    for (const turn of changes.filter(change => change.status === "completed")) expect(seen.filter(completedTurn(turn.id))).toHaveLength(1);
    expect(seen.at(-1)).toMatchObject({ payload: { activeTurnId } });
    await session.close({ reason: "fixture complete" });
  });

  it.each([
    ["the active turn ended", [ended("turn-1", false)], [], [ended("turn-1", false)], null],
    ["the active turn ended and the provider's turn runs", [ended("turn-1"), running("provider-1")], [], [ended("turn-1"), running("provider-1")], "provider-1"],
    ["the provider's turn ended, and only its start arrived", [ended("turn-1"), ended("provider-1", false)], [ended("turn-1"), running("provider-1")], [ended("provider-1", false)], null],
    ["the provider's next turn runs, and only the start of the one before arrived", [ended("turn-1"), ended("provider-1"), running("provider-2")], [ended("turn-1"), running("provider-1")], [ended("provider-1"), running("provider-2")], "provider-2"],
  ])("does not continue with an old turn when the list already shows that %s", async (_case, reported, changes, late, activeTurnId) => {
    const { recovery, transport } = await turnsChangeDuringTheRead(reported, changes);
    expect(recovery.reason).toBeUndefined();
    const session = recovery.session!;
    const beforeLate = (await session.snapshot()).activeTurnId;
    expect(reported.filter(turn => turn.status === "completed").map(turn => turn.id)).not.toContain(beforeLate);
    pushChanges(transport, late);
    await new Promise(done => setTimeout(done, 20));
    expect((await session.snapshot()).activeTurnId).toBe(activeTurnId);
    await session.close({ reason: "fixture complete" });
    const seen = await streamUntil(session.events()[Symbol.asyncIterator]() as AsyncIterator<StreamEvent>, () => false);
    expect(seen.filter(event => event.eventType === "session.failed")).toEqual([]);
    for (const turn of reported.filter(turn => turn.status === "completed")) expect(seen.filter(completedTurn(turn.id))).toHaveLength(1);
  });

  const PHASES = ["before", "during", "after"] as const;
  const STEPS = ["old turn ends", "new turn starts", "result", "item", "new turn ends"] as const;
  const orders = (from = 0, left: number = STEPS.length): number[][] => left === 0 ? [[]]
    : PHASES.flatMap((_phase, phase) => phase < from ? [] : orders(phase, left - 1).map(rest => [phase, ...rest]));
  const LIST_AGES = [["as old as the start of the read", 0], ["as new as the end of the read", 1], ["newer than the events", 2]] as const;

  it.each(LIST_AGES.flatMap(([age, listPhase]) => orders().map(order =>
    [age, STEPS.map((step, index) => `${step} ${PHASES[order[index]!]}`).join(", "), listPhase, order] as const,
  )))("keeps every turn complete with a list %s: %s", async (_age, _order, listPhase, order) => {
    const happened = (step: number, phase: number) => order[step]! <= phase;
    const reported = (phase: number) => [
      { id: "turn-1", items: [], ...(happened(0, phase) ? { status: "completed", awaitingProviderTurn: true } : { status: "inProgress" }) },
      ...(happened(1, phase) ? [{ id: "provider-1", status: happened(4, phase) ? "completed" : "inProgress", items: [
        ...(happened(3, phase) ? [agentMessage("provider-1")] : []),
        ...(happened(2, phase) ? [{ id: "runner-result-1", type: "agentMessage", text: JSON.stringify(result) }] : []),
      ] }] : []),
    ];
    const list = (phase: number) => ({ thread: { id: "thread-1", sessionId: "provider-session-1", cwd: WORKSPACE, turns: reported(phase) } });
    const push = (transport: FakeCodexTransport, phase: number) => {
      if (order[0] === phase) pushChanges(transport, [ended("turn-1")]);
      if (order[1] === phase) pushChanges(transport, [running("provider-1")]);
      if (order[2] === phase) transport.push("paperclip/runResult", { threadId: "thread-1", turnId: "provider-1", result });
      if (order[3] === phase) transport.push("item/completed", { threadId: "thread-1", turnId: "provider-1", item: agentMessage("provider-1") });
      if (order[4] === phase) pushChanges(transport, [ended("provider-1", false)]);
    };
    let lists = 0;
    const { recovery, transport } = await restartedDuringActiveTurn([{ id: "turn-1", status: "inProgress", items: [] }], second => {
      const request = second.request.bind(second);
      second.request = async (method: string, params: Record<string, unknown>) => {
        const response = await request(method, params);
        if (method !== "thread/turns/list") return response;
        lists += 1;
        if (lists > RECONCILIATION_LIST) return response;
        push(second, lists - 1);
        if (lists < RECONCILIATION_LIST) second.readResponse = list(listPhase);
        await new Promise(done => setTimeout(done, 5));
        return response;
      };
    });
    expect(recovery.reason).toBeUndefined();
    const session = recovery.session!;
    push(transport, 2);
    await new Promise(done => setTimeout(done, 10));
    expect((await session.snapshot()).activeTurnId).toBeNull();
    await session.close({ reason: "fixture complete" });
    const seen = await streamUntil(session.events()[Symbol.asyncIterator]() as AsyncIterator<StreamEvent>, () => false);
    expect(seen.filter(event => event.eventType === "session.failed")).toEqual([]);
    expect(seen.filter(event => ["turn.started", "run.result.proposed", "turn.completed"].includes(event.eventType)).map(event => [event.eventType, event.turnId]).sort())
      .toEqual([["run.result.proposed", "provider-1"], ["turn.completed", "provider-1"], ["turn.completed", "turn-1"], ["turn.started", "provider-1"]]);
    const listEndedTheTurnBeforeItsMessage = listPhase === 2 && order[1]! < 2 && order[3] === 2;
    if (listEndedTheTurnBeforeItsMessage) expect(itemTurns(seen).length).toBeLessThanOrEqual(1);
    else expect(itemTurns(seen)).toEqual(["provider-1"]);
  });

  it("keeps a turn active that started and gave its result during the read of an older list", async () => {
    const { recovery, transport } = await turnsChangeDuringTheRead([running("turn-1")], [ended("turn-1"), running("provider-1")], "thread-1", second =>
      second.push("paperclip/runResult", { threadId: "thread-1", turnId: "provider-1", result }));
    expect(recovery.reason).toBeUndefined();
    const session = recovery.session!;
    expect((await session.snapshot()).activeTurnId).toBe("provider-1");
    transport.push("item/completed", { threadId: "thread-1", turnId: "provider-1", item: agentMessage("provider-1") });
    pushChanges(transport, [ended("provider-1", false)]);
    const seen = await streamUntil(session.events()[Symbol.asyncIterator]() as AsyncIterator<StreamEvent>, completedTurn("provider-1"));
    expect(seen.filter(event => event.eventType === "session.failed")).toEqual([]);
    expect(itemTurns(seen)).toEqual(["provider-1"]);
    expect(seen.filter(completedTurn("provider-1"))).toHaveLength(1);
    await session.close({ reason: "fixture complete" });
  });

  it.each([
    ["reports an active turn that no event started", [ended("turn-1"), running("foreign-turn")], "thread-1", "thread/read exposed active turn foreign-turn instead of persisted active turn none"],
    ["belongs to another session", [ended("turn-1"), running("provider-1")], "thread-2", "thread/read returned a different driver session"],
  ])("still refuses a list that %s when a turn also ends during the read", async (_case, reported, threadId, reason) => {
    const { recovery } = await turnsChangeDuringTheRead(reported, [ended("turn-1"), running("provider-1"), ended("provider-1", false)], threadId);
    expect(recovery).toMatchObject({ recovered: false, reason: expect.stringContaining(reason) });
  });

  it.each([
    ["two turns are in progress", [
      { id: "turn-1", status: "completed", items: [], awaitingProviderTurn: true },
      { id: "provider-1", status: "inProgress", items: [] }, { id: "provider-2", status: "inProgress", items: [] }]],
    ["the turn in progress is listed before the settled turn", [
      { id: "provider-1", status: "inProgress", items: [] }, { id: "turn-1", status: "completed", items: [], awaitingProviderTurn: true }]],
  ])("still refuses another active turn after the stream settled the persisted turn into a wait when %s", async (_case, turns) => {
    const { recovery } = await restartedDuringActiveTurn(turns,
      second => second.push("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "completed", items: [] }, awaitingProviderTurn: true }));
    expect(recovery).toMatchObject({ recovered: false, reason: expect.stringContaining("thread/read exposed active turn provider-1 instead of persisted active turn none") });
  });

  it.each([
    ["the persisted turn finished without the wait marker", [
      { id: "turn-1", status: "completed", items: [] }, { id: "provider-1", status: "inProgress", items: [] }]],
    ["the persisted turn is still in progress", [
      { id: "turn-1", status: "inProgress", items: [] }, { id: "provider-1", status: "inProgress", items: [] }]],
    ["the other active turn is listed before the persisted turn", [
      { id: "provider-1", status: "inProgress", items: [] }, { id: "turn-1", status: "completed", items: [], awaitingProviderTurn: true }]],
    ["the reconciled persisted turn settles a result", [
      { id: "turn-1", status: "completed", awaitingProviderTurn: true,
        items: [{ id: "result-1", type: "agentMessage", text: JSON.stringify(result) }] },
      { id: "provider-1", status: "inProgress", items: [] }]],
  ])("still refuses another active turn when %s", async (_case, turns) => {
    const { recovery } = await restartedDuringActiveTurn(turns);
    expect(recovery).toMatchObject({ recovered: false, reason: expect.stringContaining("thread/read exposed active turn provider-1 instead of persisted active turn turn-1") });
  });
});

describe("Codex app-server driver after a restart during a wait whose disposition marker is consumed", () => {
  it("keeps reading notifications, admits the provider's own turn and still refuses a controller turn", async () => {
    const first = new FakeCodexTransport();
    const second = new FakeCodexTransport();
    const driver = makeDriver([first, second]);
    const original = await driver.openSession({
      runId: "provider-turn", normalizedSessionId: "provider-turn-session", workingDirectory: WORKSPACE,
    });
    await original.startTurn({ message: { role: "user", text: "Start a background install." } });
    first.push("turn/started", { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } });
    first.push("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "completed", items: [] }, awaitingProviderTurn: true });
    await collectUntilTerminal(original.events());
    const checkpoint = { ...await original.snapshot(), dispositionOnlyRecoveryConsumed: true, dispositionOnlyRecoveryTurnId: "turn-1" };
    expect(checkpoint).toMatchObject({ activeTurnId: null, awaitingProviderTurn: true, semanticResult: null });
    await original.close({ reason: "controller restarted" });
    second.readResponse = { thread: { id: "thread-1", sessionId: "provider-session-1", cwd: WORKSPACE,
      turns: [{ id: "turn-1", status: "completed", items: [], awaitingProviderTurn: true }] } };
    const recovery = await driver.recoverSession!(checkpoint);
    expect(recovery).toMatchObject({ recovered: true });
    const session = recovery.session!;
    expect(await session.snapshot()).toMatchObject({ activeTurnId: null, awaitingProviderTurn: true, dispositionOnlyRecoveryConsumed: true });
    await expect(session.startTurn({ message: { role: "user", text: "Report the disposition." } })).rejects.toThrow("session cannot start another turn");
    expect(second.calls.filter(call => call.method === "turn/start")).toEqual([]);
    const events = session.events()[Symbol.asyncIterator]() as AsyncIterator<StreamEvent>;
    releaseProviderTurn(second, "provider-1", { complete: true, withResult: true });
    const seen = await streamUntil(events, completedTurn("provider-1"));
    expect(seen.filter(event => event.eventType === "session.failed")).toEqual([]);
    expect(startedTurns(seen)).toEqual([{ turnId: "provider-1", origin: "provider" }]);
    expect(itemTurns(seen)).toEqual(["provider-1"]);
    expect((await session.snapshot()).semanticResult).toMatchObject({ result, turnId: "provider-1" });
    await session.close({ reason: "fixture complete" });
  });
});

describe("Codex app-server driver boundary snapshots for provider-started turns", () => {
  const sourceSeq = (value: unknown) => (value as { sourceSeq: number }).sourceSeq;

  it("keeps the state as of the awaiting terminal and of the provider start after the driver moved on", async () => {
    const { transport, session, events, first } = await completedFirstTurn(true);
    const terminalSeq = sourceSeq(first.at(-1));
    transport.push("turn/started", { threadId: "thread-1", turn: { id: "provider-1", status: "inProgress" }, origin: "provider" });
    transport.push("paperclip/runResult", { threadId: "thread-1", turnId: "provider-1", result });
    transport.push("turn/completed", { threadId: "thread-1", turn: { id: "provider-1", status: "completed", items: [] } });
    const second = await nextUntil(events, eventType => eventType === "turn.completed");
    const startSeq = sourceSeq(second.find(value => value.eventType === "turn.started"));
    const current = await session.snapshot();
    expect(current).toMatchObject({ activeTurnId: null, semanticResult: { turnId: "provider-1" } });
    expect(current.lastSourceSequence).toBeGreaterThan(startSeq);
    expect(session.boundarySnapshot!(terminalSeq - 1)).toBeNull();
    expect(session.boundarySnapshot!(terminalSeq)).toMatchObject({ activeTurnId: null, awaitingProviderTurn: true, semanticResult: null, lastSourceSequence: terminalSeq });
    expect(session.boundarySnapshot!(terminalSeq)).toBeNull();
    const atStart = session.boundarySnapshot!(startSeq);
    expect(atStart).toMatchObject({ activeTurnId: "provider-1", semanticResult: null, lastSourceSequence: startSeq });
    expect(atStart).not.toHaveProperty("awaitingProviderTurn");
    expect(session.boundarySnapshot!(startSeq)).toBeNull();
    await session.close({ reason: "fixture complete" });
  });

  it("drops an earlier boundary once a later one is asked for", async () => {
    const { transport, session, events, first } = await completedFirstTurn(true);
    const terminalSeq = sourceSeq(first.at(-1));
    transport.push("turn/started", { threadId: "thread-1", turn: { id: "provider-1", status: "inProgress" }, origin: "provider" });
    const started = await nextUntil(events, eventType => eventType === "turn.started");
    expect(session.boundarySnapshot!(sourceSeq(started.at(-1)))).toMatchObject({ activeTurnId: "provider-1" });
    expect(session.boundarySnapshot!(terminalSeq)).toBeNull();
    await session.close({ reason: "fixture complete" });
  });

  it("captures no boundary for a terminal that does not await", async () => {
    const { session, first } = await completedFirstTurn(false);
    expect(session.boundarySnapshot!(sourceSeq(first.at(-1)))).toBeNull();
    await session.close({ reason: "fixture complete" });
  });

  it("keeps the disposition request owed in the boundary of a restart continuation that ends awaiting", async () => {
    const transport = new FakeCodexTransport();
    const session = await makeDriver([transport]).openSession({
      runId: "run-awaiting-continuation", normalizedSessionId: "session-awaiting-continuation", workingDirectory: WORKSPACE,
    });
    await session.startTurn({ message: { role: "user", text: "Finish the request." } });
    transport.push("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "failed",
      error: { code: "provider_turn_lost_on_restore", recoverable: true }, items: [] } });
    await collectUntilTerminal(session.events());
    transport.turnStartResponse = Promise.resolve({ turn: { id: "turn-2", status: "inProgress", items: [] } });
    await expect(session.startTurn({ message: { role: "user", text: "Continue." }, continuation: true }))
      .resolves.toMatchObject({ borrowedDispositionMarker: true });
    expect(await session.snapshot()).toMatchObject({ dispositionOnlyRecoveryConsumed: true, dispositionOnlyRecoveryTurnId: "turn-2" });
    transport.push("turn/completed", { threadId: "thread-1", turn: { id: "turn-2", status: "completed", items: [] }, awaitingProviderTurn: true });
    const continuation = await collectUntilTerminal(session.events());
    const terminal = continuation.at(-1)!;
    expect(terminal).toMatchObject({ eventType: "turn.completed", turnId: "turn-2", payload: { awaitingProviderTurn: true } });
    expect(session.boundarySnapshot!(terminal.sourceSeq)).toMatchObject({ activeTurnId: null, awaitingProviderTurn: true,
      dispositionOnlyRecoveryConsumed: false, dispositionOnlyRecoveryTurnId: null, lastSourceSequence: terminal.sourceSeq });
    await session.close({ reason: "fixture complete" });
  });
});

it("keeps a refused relaunch as its own error so the caller can start ordinary recovery", async () => {
  const first = new FakeCodexTransport();
  const second = new FakeCodexTransport();
  const third = new FakeCodexTransport();
  const driver = makeDriver([first, second, third]);
  const original = await driver.openSession({
    runId: "provider-turn", normalizedSessionId: "provider-turn-session", workingDirectory: WORKSPACE,
  });
  const checkpoint = await original.snapshot();
  await original.close({ reason: "released" });
  second.rejectMethods.set("thread/resume", new Error("native_runner_reuse_unavailable"));
  await expect(driver.recoverSession!(checkpoint)).rejects.toThrow(/^native_runner_reuse_unavailable$/);
  third.rejectMethods.set("thread/resume", new Error("native_runner_other_failure"));
  await expect(driver.recoverSession!(checkpoint)).resolves.toMatchObject({ recovered: false, reason: expect.stringContaining("native_runner_other_failure") });
});
