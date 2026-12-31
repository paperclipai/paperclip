import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { NativeSessionCloseUnrecoverableError } from "../contracts/native-session-backend.js";
import { DurablePrpControlPlane } from "../control-plane/durable-prp-control-plane.js";
import { codexSemanticToolSpecs } from "../drivers/codex/codex-app-server-driver.js";
import { createCapabilityRunnerdCodexTransport, runnerdRecoveryInternals } from "./runnerd-codex-transport.js";
import { defaultCapabilityRunnerdBinary, fakeCodex, fakeCodexArgs } from "../../test/support/runnerd-transport.js";

const pause = (ms: number) => new Promise<void>(resolveWait => setTimeout(resolveWait, ms));

function identityFor(label: string) {
  return {
    runnerInstanceId: `runner-${label}`,
    environmentLeaseId: `lease-${label}`,
    runId: `run-${label}`,
    normalizedSessionId: `session-${label}`,
    turnId: `turn-${label}`,
    itemId: `item-${label}`,
  };
}

function settlementOf(diagnostics: readonly string[]) {
  const line = diagnostics.find(message => message.startsWith("native_session_settlement_incomplete "));
  return line ? JSON.parse(line.slice("native_session_settlement_incomplete ".length)) as Record<string, unknown> : null;
}

it("proves a completed suspend on its own read window when the durable state read outlasts the close grace", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "runnerd-close-proof-slow-"));
  const identity = identityFor("close-proof-slow");
  const diagnostics: string[] = [];
  const readRunnerState = vi.fn(async () => {
    await pause(9_000);
    return { schema: "paperclip.runner.durable.state.v1", ...identity, lifecycle: "suspended" };
  });
  const bundle = createCapabilityRunnerdCodexTransport({
    runnerBinary: defaultCapabilityRunnerdBinary(),
    codexCommand: fakeCodex,
    codexArgs: fakeCodexArgs(stateDirectory),
    stateDirectory,
    closeGraceMs: 6_000,
    lifecyclePolicy: { mode: "per_turn", idleTimeoutMs: null },
    prpIdentity: identity,
    readRunnerState,
    onDiagnostic: message => diagnostics.push(message),
  });
  bundle.transport.setServerRequestHandler(async () => ({ success: true, contentItems: [] }));
  try {
    await bundle.transport.request("thread/start", { cwd: tmpdir(), dynamicTools: [] });
    await expect(bundle.transport.close("warm native session idle timeout")).resolves.toBeUndefined();
    expect(settlementOf(diagnostics)).toBeNull();
    expect(readRunnerState).toHaveBeenCalled();
  } finally {
    await bundle.transport.close().catch(() => undefined);
    await rm(stateDirectory, { recursive: true, force: true });
  }
}, 30_000);

it.each([
  { title: "retires a predecessor whose earlier close could not read its completed suspension", later: "suspended", retired: true },
  { title: "keeps a predecessor unretired when its durable state still is not suspended", later: "ready", retired: false },
] as const)("$title", async ({ later, retired }) => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "runnerd-close-proof-retry-"));
  const identity = identityFor("close-proof-retry");
  const diagnostics: string[] = [];
  let readable = false;
  const readRunnerState = vi.fn(async () => {
    if (!readable) throw new Error("remote runner state read failed");
    return { schema: "paperclip.runner.durable.state.v1", ...identity, lifecycle: later };
  });
  const bundle = createCapabilityRunnerdCodexTransport({
    runnerBinary: defaultCapabilityRunnerdBinary(),
    codexCommand: fakeCodex,
    codexArgs: fakeCodexArgs(stateDirectory),
    stateDirectory,
    closeGraceMs: 6_000,
    closeProofReadMs: 500,
    lifecyclePolicy: { mode: "per_turn", idleTimeoutMs: null },
    prpIdentity: identity,
    readRunnerState,
    onDiagnostic: message => diagnostics.push(message),
  });
  bundle.transport.setServerRequestHandler(async () => ({ success: true, contentItems: [] }));
  try {
    await bundle.transport.request("thread/start", { cwd: tmpdir(), dynamicTools: [] });
    const failed = await bundle.transport.close("warm native session idle timeout").catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(NativeSessionCloseUnrecoverableError);
    expect((failed as NativeSessionCloseUnrecoverableError).settlement).toMatchObject({
      runnerSuspended: false,
      suspensionState: { commandStatus: "completed" },
    });
    readable = true;
    const successor = bundle.transport.close("warm Runner held the sandbox Runner port for another session");
    if (retired) {
      await expect(successor).resolves.toBeUndefined();
      expect(diagnostics.join("\n")).toContain("runner suspension proven from its durable state");
      await expect(bundle.transport.close()).resolves.toBeUndefined();
    } else {
      const unproven = await successor.catch((error: unknown) => error);
      expect(unproven).toBeInstanceOf(NativeSessionCloseUnrecoverableError);
      expect((unproven as NativeSessionCloseUnrecoverableError).settlement).toMatchObject({
        runnerSuspended: false,
        timings: expect.objectContaining({ suspendMs: expect.any(Number), lateProofReadMs: expect.any(Number), totalMs: expect.any(Number) }),
      });
    }
  } finally {
    await bundle.transport.close().catch(() => undefined);
    await rm(stateDirectory, { recursive: true, force: true });
  }
}, 30_000);

async function adoptedIdleRunnerClosesWithSlowLivenessProbe(label: string, probeDelayMs: number) {
  const stateDirectory = await mkdtemp(join(tmpdir(), `runnerd-close-proof-${label}-`));
  const server = createServer();
  let authority = null as DurablePrpControlPlane | null;
  server.on("upgrade", (request, socket, head) => {
    if (!authority) {
      socket.destroy();
      return;
    }
    authority.handleUpgrade(request, socket, "/runner", head);
  });
  await new Promise<void>(resolveListen => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected close proof listener");
  const registration = async (next: DurablePrpControlPlane) => {
    authority = next;
    return {
      connectUrl: `ws://127.0.0.1:${address.port}/runner`,
      release: async () => {
        if (authority === next) authority = null;
      },
    };
  };
  const options = {
    runnerBinary: defaultCapabilityRunnerdBinary(),
    codexCommand: fakeCodex,
    codexArgs: fakeCodexArgs(stateDirectory),
    stateDirectory,
    prpIdentity: identityFor(label),
    lifecyclePolicy: { mode: "warm" as const, idleTimeoutMs: 60_000 },
    controlPlaneRegistration: registration,
  };
  const first = createCapabilityRunnerdCodexTransport(options);
  let adopted: ReturnType<typeof createCapabilityRunnerdCodexTransport> | null = null;
  let runnerPid: number | null = null;
  const diagnostics: string[] = [];
  try {
    const opened = await first.transport.request("thread/start", { cwd: tmpdir(), dynamicTools: codexSemanticToolSpecs() });
    runnerPid = first.evidence().runnerPid;
    const startedAt = first.transport.processInfo!().startedAt;
    await first.detachControllerForRestart();
    const controlPlaneStatePath = join(stateDirectory, "control-plane", "control-plane-state.json");
    const controlPlaneState = JSON.parse(await readFile(controlPlaneStatePath, "utf8")) as { committedEvents: Array<{ eventType: string }> };
    controlPlaneState.committedEvents = controlPlaneState.committedEvents.filter(event =>
      !["harness.ready", "session.started", "session.resumed"].includes(event.eventType));
    await writeFile(controlPlaneStatePath, `${JSON.stringify(controlPlaneState, null, 2)}\n`, { mode: 0o600 });
    const thread = opened.thread as Record<string, unknown>;
    let slowProbes = false;
    const pid = runnerPid!;
    adopted = createCapabilityRunnerdCodexTransport({
      ...options,
      closeGraceMs: 6_000,
      onDiagnostic: message => diagnostics.push(message),
      resumeDynamicTools: [],
      resumeProviderSession: { driverSessionId: String(thread.id), providerSessionId: String(thread.sessionId) },
      runnerProcessLauncher: () => { throw new Error("duplicate runner spawn attempted"); },
      adoptExistingRunner: {
        pid,
        processGroupId: pid,
        startedAt,
        signal: () => true,
        isAlive: async () => {
          if (slowProbes) await pause(probeDelayMs);
          try {
            process.kill(pid, 0);
            return true;
          } catch {
            return false;
          }
        },
      },
    });
    await adopted.transport.request("thread/read", {});
    slowProbes = true;
    const closed = await adopted.transport.close("warm native session idle timeout", { retainUnsettledRemoteRunner: true })
      .then(() => null, (error: unknown) => error);
    const state = JSON.parse(await readFile(join(stateDirectory, "runner", "runner-state.json"), "utf8")) as Record<string, unknown>;
    return { closed, lifecycle: state.lifecycle, settlement: settlementOf(diagnostics) };
  } finally {
    await adopted?.transport.close().catch(() => undefined);
    if (runnerPid) {
      try { process.kill(runnerPid, "SIGKILL"); } catch { /* already gone */ }
    }
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolveClose => server.close(() => resolveClose()));
    await rm(stateDirectory, { recursive: true, force: true });
  }
}

it("suspends five adopted idle Runners whose liveness probes stall together, instead of spending the close on the probe", async () => {
  const results = await Promise.all(Array.from({ length: 5 }, (_, index) =>
    adoptedIdleRunnerClosesWithSlowLivenessProbe(`adopted-${index}`, 10_000)));
  for (const result of results) {
    expect(result.closed).toBeNull();
    expect(result.lifecycle).toBe("suspended");
    expect(result.settlement).toBeNull();
  }
}, 120_000);

it.each([
  {
    title: "suspends a connected runner when a pre-startup transport failure aborts recovery",
    rejectSuspendQueue: false,
    expectSuspended: true,
  },
  {
    title: "does not mask a pre-startup transport failure when retirement commands cannot be queued",
    rejectSuspendQueue: true,
    expectSuspended: false,
  },
] as const)("$title", async ({ rejectSuspendQueue, expectSuspended }) => {
  const stateDirectory = await mkdtemp(join(tmpdir(), `runnerd-prestartup-fail-${rejectSuspendQueue ? "full" : "suspend"}-`));
  const identity = identityFor(`prestartup-fail-${rejectSuspendQueue ? "full" : "suspend"}`);
  const first = createCapabilityRunnerdCodexTransport({
    runnerBinary: defaultCapabilityRunnerdBinary(),
    codexCommand: fakeCodex,
    codexArgs: fakeCodexArgs(stateDirectory),
    stateDirectory,
    closeGraceMs: 6_000,
    lifecyclePolicy: { mode: "per_turn", idleTimeoutMs: null },
    prpIdentity: identity,
  });
  first.transport.setServerRequestHandler(async () => ({ success: true, contentItems: [] }));
  let second: ReturnType<typeof createCapabilityRunnerdCodexTransport> | null = null;
  let queueSpy: ReturnType<typeof vi.spyOn> | null = null;
  try {
    const opened = (await first.transport.request("thread/start", { cwd: tmpdir(), dynamicTools: [] })).thread as {
      id: string;
      sessionId: string;
    };
    await expect(first.transport.close("attempt 1 finished")).resolves.toBeUndefined();

    const controlPlaneStatePath = join(stateDirectory, "control-plane", "control-plane-state.json");
    const cpState = JSON.parse(await readFile(controlPlaneStatePath, "utf8")) as {
      committedEvents: Array<Record<string, unknown>>;
      ackedSourceSeq: number;
    };
    const nextSeq = cpState.ackedSourceSeq;
    cpState.committedEvents.push({
      sourceEventId: `${identity.runnerInstanceId}:${identity.runId}:${nextSeq}:semantic`,
      sourceSeq: nextSeq,
      eventType: "semantic_tool.input",
      priority: 1,
      deliveryCount: 1,
      logicalEffectCount: 1,
      envelope: {
        schema: "paperclip.prp.event.v1",
        payload: {
          schema: "paperclip.prp.event.v1",
          schemaVersion: 1,
          sourceInstanceId: identity.runnerInstanceId,
          sourceEventId: `${identity.runnerInstanceId}:${identity.runId}:${nextSeq}:semantic`,
          sourceSeq: nextSeq,
          sourceKind: "runner",
          runId: identity.runId,
          normalizedSessionId: identity.normalizedSessionId,
          turnId: identity.turnId,
          itemId: identity.itemId,
          eventType: "semantic_tool.input",
          priority: 1,
          emittedAt: new Date().toISOString(),
          payload: {
            semantic_tool: {
              callId: "exec-unsettled-1",
              operationId: "call_api",
              input: { path: "/api/test" },
              correlation: {
                runId: identity.runId,
                normalizedSessionId: identity.normalizedSessionId,
                turnId: identity.turnId,
                itemId: identity.itemId,
              },
            },
          },
        },
      },
    });
    await writeFile(controlPlaneStatePath, `${JSON.stringify(cpState, null, 2)}\n`, { mode: 0o600 });

    const runnerStatePath = join(stateDirectory, "runner", "runner-state.json");
    if (rejectSuspendQueue) {
      const originalQueueCommand = DurablePrpControlPlane.prototype.queueCommand;
      queueSpy = vi.spyOn(DurablePrpControlPlane.prototype, "queueCommand").mockImplementation(function (this: DurablePrpControlPlane, ...args) {
        if (args[0] === "runner.suspend") {
          throw new Error("Durable PRP command journal bound exceeded: command_journal_full.");
        }
        return originalQueueCommand.apply(this, args);
      });
    }

    const diagnostics: string[] = [];
    second = createCapabilityRunnerdCodexTransport({
      runnerBinary: defaultCapabilityRunnerdBinary(),
      codexCommand: fakeCodex,
      codexArgs: fakeCodexArgs(stateDirectory),
      stateDirectory,
      closeGraceMs: 6_000,
      lifecyclePolicy: { mode: "per_turn", idleTimeoutMs: null },
      prpIdentity: identity,
      resumeDynamicTools: [],
      resumeProviderSession: { driverSessionId: opened.id, providerSessionId: opened.sessionId },
      recoverSemanticToolInput: async () => {
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          const state = JSON.parse(await readFile(runnerStatePath, "utf8")) as { lifecycle?: string };
          if (state.lifecycle === "ready") break;
          await pause(20);
        }
        throw new Error("Durable PRP command journal bound exceeded: command_journal_full.");
      },
      onDiagnostic: message => diagnostics.push(message),
    });
    second.transport.setServerRequestHandler(async () => ({ success: true, contentItems: [] }));

    await expect(
      second.transport.request("thread/read", {}),
    ).rejects.toThrow(/command_journal_full/);
    await expect(second.transport.close("recovery failed")).resolves.toBeUndefined();
    expect(second.evidence().runnerExited).toBe(true);
    expect(settlementOf(diagnostics)).toBeNull();

    const runnerState = JSON.parse(await readFile(runnerStatePath, "utf8")) as {
      lifecycle: string;
      outbox: unknown[];
    };
    if (expectSuspended) {
      expect(runnerState.lifecycle).toBe("suspended");
      expect(runnerState.outbox).toEqual([]);
    } else {
      expect(runnerState.lifecycle).toBe("ready");
    }
  } finally {
    queueSpy?.mockRestore();
    await second?.transport.close().catch(() => undefined);
    await first.transport.close().catch(() => undefined);
    await rm(stateDirectory, { recursive: true, force: true });
  }
}, 30_000);

it("gives a pre-startup connected failure with remote options the 30s close grace when drain and suspend exceed 10s", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "runnerd-prestartup-remote-slow-"));
  const identity = identityFor("prestartup-remote-slow");
  const diagnostics: string[] = [];
  const binary = defaultCapabilityRunnerdBinary();
  const first = createCapabilityRunnerdCodexTransport({
    runnerBinary: binary,
    codexCommand: fakeCodex,
    codexArgs: fakeCodexArgs(stateDirectory),
    stateDirectory,
    closeGraceMs: 6_000,
    lifecyclePolicy: { mode: "per_turn", idleTimeoutMs: null },
    prpIdentity: identity,
  });
  first.transport.setServerRequestHandler(async () => ({ success: true, contentItems: [] }));
  let second: ReturnType<typeof createCapabilityRunnerdCodexTransport> | null = null;
  let queueSpy: ReturnType<typeof vi.spyOn> | null = null;
  let attachSpy: ReturnType<typeof vi.spyOn> | null = null;
  try {
    const opened = (await first.transport.request("thread/start", { cwd: tmpdir(), dynamicTools: [] })).thread as {
      id: string;
      sessionId: string;
    };
    await expect(first.transport.close("attempt 1 finished")).resolves.toBeUndefined();

    const controlPlaneStatePath = join(stateDirectory, "control-plane", "control-plane-state.json");
    const cpState = JSON.parse(await readFile(controlPlaneStatePath, "utf8")) as {
      committedEvents: Array<Record<string, unknown>>;
      ackedSourceSeq: number;
    };
    const nextSeq = cpState.ackedSourceSeq;
    cpState.committedEvents.push({
      sourceEventId: `${identity.runnerInstanceId}:${identity.runId}:${nextSeq}:semantic`,
      sourceSeq: nextSeq,
      eventType: "semantic_tool.input",
      priority: 1,
      deliveryCount: 1,
      logicalEffectCount: 1,
      envelope: {
        schema: "paperclip.prp.event.v1",
        payload: {
          schema: "paperclip.prp.event.v1",
          schemaVersion: 1,
          sourceInstanceId: identity.runnerInstanceId,
          sourceEventId: `${identity.runnerInstanceId}:${identity.runId}:${nextSeq}:semantic`,
          sourceSeq: nextSeq,
          sourceKind: "runner",
          runId: identity.runId,
          normalizedSessionId: identity.normalizedSessionId,
          turnId: identity.turnId,
          itemId: identity.itemId,
          eventType: "semantic_tool.input",
          priority: 1,
          emittedAt: new Date().toISOString(),
          payload: {
            semantic_tool: {
              callId: "exec-unsettled-remote-1",
              operationId: "call_api",
              input: { path: "/api/test" },
              correlation: {
                runId: identity.runId,
                normalizedSessionId: identity.normalizedSessionId,
                turnId: identity.turnId,
                itemId: identity.itemId,
              },
            },
          },
        },
      },
    });
    await writeFile(controlPlaneStatePath, `${JSON.stringify(cpState, null, 2)}\n`, { mode: 0o600 });

    let delayCloseCommands = false;
    let activeDelayedCommandType: "runner.drain" | "runner.suspend" | null = null;
    const delayedCommandTypes: Array<"runner.drain" | "runner.suspend"> = [];
    let holdUntilMs = 0;
    let sendChain = Promise.resolve();
    const originalAttach = DurablePrpControlPlane.prototype.attachWireConnection;
    attachSpy = vi.spyOn(DurablePrpControlPlane.prototype, "attachWireConnection").mockImplementation(function (
      this: DurablePrpControlPlane,
      wire,
    ) {
      const wrapped: typeof wire = {
        sendJson: (value) => {
          if (activeDelayedCommandType !== null) {
            delayedCommandTypes.push(activeDelayedCommandType);
            holdUntilMs = Math.max(holdUntilMs, Date.now() + 11_000);
          }
          const targetMs = holdUntilMs;
          if (targetMs <= Date.now()) {
            wire.sendJson(value);
            return;
          }
          sendChain = sendChain.then(async () => {
            const remaining = targetMs - Date.now();
            if (remaining > 0) await pause(remaining);
            wire.sendJson(value);
          });
        },
        close: () => wire.close(),
        onJson: (receive) => wire.onJson(receive),
        onClose: (listener) => wire.onClose(listener),
      };
      return originalAttach.call(this, wrapped);
    });
    const originalQueueCommand = DurablePrpControlPlane.prototype.queueCommand;
    queueSpy = vi.spyOn(DurablePrpControlPlane.prototype, "queueCommand").mockImplementation(function (
      this: DurablePrpControlPlane,
      type,
      ...rest
    ) {
      if (delayCloseCommands && (type === "runner.drain" || type === "runner.suspend")) {
        activeDelayedCommandType = type;
        try {
          return originalQueueCommand.call(this, type, ...rest);
        } finally {
          activeDelayedCommandType = null;
        }
      }
      return originalQueueCommand.call(this, type, ...rest);
    });

    const runnerStatePath = join(stateDirectory, "runner", "runner-state.json");
    second = createCapabilityRunnerdCodexTransport({
      runnerBinary: binary,
      codexCommand: fakeCodex,
      codexArgs: fakeCodexArgs(stateDirectory),
      stateDirectory,
      externallySandboxed: true,
      runnerProcessLauncher: (spec) => {
        const child = spawn(binary, [...spec.args], { env: spec.environment, stdio: "ignore" });
        return {
          child,
          completion: new Promise((resolveExit, reject) => {
            child.once("error", reject);
            child.once("exit", (code, signal) => resolveExit({ code, signal, stdout: "", stderr: "" }));
          }),
        };
      },
      lifecyclePolicy: { mode: "per_turn", idleTimeoutMs: null },
      prpIdentity: identity,
      resumeDynamicTools: [],
      resumeProviderSession: { driverSessionId: opened.id, providerSessionId: opened.sessionId },
      recoverSemanticToolInput: async () => {
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          const state = JSON.parse(await readFile(runnerStatePath, "utf8")) as { lifecycle?: string };
          if (state.lifecycle === "ready") break;
          await pause(20);
        }
        delayCloseCommands = true;
        throw new Error("Durable PRP command journal bound exceeded: command_journal_full.");
      },
      onDiagnostic: message => diagnostics.push(message),
    });
    second.transport.setServerRequestHandler(async () => ({ success: true, contentItems: [] }));

    await expect(second.transport.request("thread/read", {})).rejects.toThrow(/command_journal_full/);
    const closeStartedAt = Date.now();
    await expect(second.transport.close("recovery failed")).resolves.toBeUndefined();
    const closeElapsedMs = Date.now() - closeStartedAt;
    expect(delayedCommandTypes).toEqual(["runner.suspend"]);
    expect(second.evidence().runnerExited).toBe(true);
    expect(settlementOf(diagnostics)).toBeNull();

    const runnerState = JSON.parse(await readFile(runnerStatePath, "utf8")) as {
      lifecycle: string;
      outbox: unknown[];
    };
    expect(runnerState.lifecycle).toBe("suspended");
    expect(runnerState.outbox).toEqual([]);
    expect(attachSpy).toHaveBeenCalledTimes(1);
    expect(closeElapsedMs).toBeGreaterThanOrEqual(10_500);
  } finally {
    queueSpy?.mockRestore();
    attachSpy?.mockRestore();
    await second?.transport.close().catch(() => undefined);
    await first.transport.close().catch(() => undefined);
    await rm(stateDirectory, { recursive: true, force: true });
  }
}, 40_000);

it("keeps the 30s remote close grace when close starts while startup is in flight and then aborts with a connected runner", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "runnerd-inflight-close-remote-"));
  const identity = identityFor("inflight-close-remote");
  const diagnostics: string[] = [];
  const binary = defaultCapabilityRunnerdBinary();
  const first = createCapabilityRunnerdCodexTransport({
    runnerBinary: binary,
    codexCommand: fakeCodex,
    codexArgs: fakeCodexArgs(stateDirectory),
    stateDirectory,
    closeGraceMs: 6_000,
    lifecyclePolicy: { mode: "per_turn", idleTimeoutMs: null },
    prpIdentity: identity,
  });
  first.transport.setServerRequestHandler(async () => ({ success: true, contentItems: [] }));
  let second: ReturnType<typeof createCapabilityRunnerdCodexTransport> | null = null;
  let queueSpy: ReturnType<typeof vi.spyOn> | null = null;
  let attachSpy: ReturnType<typeof vi.spyOn> | null = null;
  try {
    const opened = (await first.transport.request("thread/start", { cwd: tmpdir(), dynamicTools: [] })).thread as {
      id: string;
      sessionId: string;
    };
    await expect(first.transport.close("attempt 1 finished")).resolves.toBeUndefined();

    let delayCloseCommands = false;
    let inboundFrames = 0;
    let heldInflightFrame = false;
    let inflightStartupReady!: () => void;
    const inflightStartupReadyPromise = new Promise<void>(resolveReady => { inflightStartupReady = resolveReady; });
    let releaseInflightFrame!: () => void;
    const inflightFrameGate = new Promise<void>(resolveRelease => { releaseInflightFrame = resolveRelease; });
    let activeDelayedCommandType: "runner.drain" | "runner.suspend" | null = null;
    const delayedCommandTypes: Array<"runner.drain" | "runner.suspend"> = [];
    let holdUntilMs = 0;
    let sendChain = Promise.resolve();
    const originalAttach = DurablePrpControlPlane.prototype.attachWireConnection;
    attachSpy = vi.spyOn(DurablePrpControlPlane.prototype, "attachWireConnection").mockImplementation(function (
      this: DurablePrpControlPlane,
      wire,
    ) {
      const wrapped: typeof wire = {
        sendJson: (value) => {
          if (activeDelayedCommandType !== null) {
            delayedCommandTypes.push(activeDelayedCommandType);
            holdUntilMs = Math.max(holdUntilMs, Date.now() + 6_000);
          }
          const targetMs = holdUntilMs;
          if (targetMs <= Date.now()) {
            sendChain = sendChain.then(() => {
              wire.sendJson(value);
            });
            return;
          }
          sendChain = sendChain.then(async () => {
            const remaining = targetMs - Date.now();
            if (remaining > 0) await pause(remaining);
            wire.sendJson(value);
          });
        },
        close: () => wire.close(),
        onJson: (receive) => wire.onJson((value) => {
          inboundFrames += 1;
          if (!heldInflightFrame && inboundFrames === 4) {
            heldInflightFrame = true;
            inflightStartupReady();
            void inflightFrameGate.then(() => receive(value));
            return;
          }
          receive(value);
        }),
        onClose: (listener) => wire.onClose(listener),
      };
      return originalAttach.call(this, wrapped);
    });
    const originalQueueCommand = DurablePrpControlPlane.prototype.queueCommand;
    queueSpy = vi.spyOn(DurablePrpControlPlane.prototype, "queueCommand").mockImplementation(function (
      this: DurablePrpControlPlane,
      type,
      ...rest
    ) {
      if (delayCloseCommands && (type === "runner.drain" || type === "runner.suspend")) {
        activeDelayedCommandType = type;
      }
      try {
        return originalQueueCommand.call(this, type, ...rest);
      } finally {
        activeDelayedCommandType = null;
      }
    });

    const runnerStatePath = join(stateDirectory, "runner", "runner-state.json");
    second = createCapabilityRunnerdCodexTransport({
      runnerBinary: binary,
      codexCommand: fakeCodex,
      codexArgs: fakeCodexArgs(stateDirectory),
      stateDirectory,
      externallySandboxed: true,
      runnerProcessLauncher: (spec) => {
        const child = spawn(binary, [...spec.args], { env: spec.environment, stdio: "ignore" });
        return {
          child,
          completion: new Promise((resolveExit, reject) => {
            child.once("error", reject);
            child.once("exit", (code, signal) => resolveExit({ code, signal, stdout: "", stderr: "" }));
          }),
        };
      },
      lifecyclePolicy: { mode: "per_turn", idleTimeoutMs: null },
      prpIdentity: identity,
      resumeDynamicTools: [],
      resumeProviderSession: { driverSessionId: opened.id, providerSessionId: opened.sessionId },
      onDiagnostic: message => diagnostics.push(message),
    });
    second.transport.setServerRequestHandler(async () => ({ success: true, contentItems: [] }));

    const readPromise = second.transport.request("thread/read", {});
    const readAssertion = expect(readPromise).rejects.toThrow(/runnerd transport closed/);
    await inflightStartupReadyPromise;
    delayCloseCommands = true;
    const closeStartedAt = Date.now();
    const closePromise = second.transport.close("close while startup in flight");
    releaseInflightFrame();
    await readAssertion;
    await expect(closePromise).resolves.toBeUndefined();
    const closeElapsedMs = Date.now() - closeStartedAt;

    expect(delayedCommandTypes).toEqual(expect.arrayContaining(["runner.drain", "runner.suspend"]));
    expect(delayedCommandTypes.at(-1)).toBe("runner.suspend");
    expect(second.evidence().runnerExited).toBe(true);
    expect(settlementOf(diagnostics)).toBeNull();
    const runnerState = JSON.parse(await readFile(runnerStatePath, "utf8")) as {
      lifecycle: string;
      outbox: unknown[];
    };
    expect(runnerState.lifecycle).toBe("suspended");
    expect(runnerState.outbox).toEqual([]);
    expect(attachSpy).toHaveBeenCalledTimes(1);
    expect(closeElapsedMs).toBeGreaterThanOrEqual(10_500);
  } finally {
    queueSpy?.mockRestore();
    attachSpy?.mockRestore();
    await second?.transport.close().catch(() => undefined);
    await first.transport.close().catch(() => undefined);
    await rm(stateDirectory, { recursive: true, force: true });
  }
}, 40_000);

it("uses a remote close grace default when remote options are present", () => {
  expect(runnerdRecoveryInternals.runnerCloseGraceMs({ provider: "codex" })).toBe(10_000);
  expect(runnerdRecoveryInternals.runnerCloseGraceMs({ provider: "acpx", acpxAgent: "pi" })).toBe(45_000);
  expect(runnerdRecoveryInternals.runnerCloseGraceMs({
    provider: "codex",
    externallySandboxed: true,
  })).toBe(30_000);
  expect(runnerdRecoveryInternals.runnerCloseGraceMs({
    provider: "codex",
    runnerFilesystemRoot: "/guest/.paperclip/runner",
  })).toBe(30_000);
  expect(runnerdRecoveryInternals.runnerCloseGraceMs({
    provider: "codex",
    externallySandboxed: false,
  })).toBe(10_000);
  expect(runnerdRecoveryInternals.runnerCloseGraceMs({
    provider: "codex",
    externallySandboxed: true,
    closeGraceMs: 6_000,
  })).toBe(6_000);
});

it("does not miss completion or stall retries behind pre-completion slow remote state reads", async () => {
  vi.useFakeTimers();
  try {
    const commands: Array<{ commandId: string; type: string; status: string }> = [];
    let lifecycle = "ready";
    const queueSuspend = vi.fn((commandId: string) => {
      commands.push({ commandId, type: "runner.suspend", status: "pending" });
    });
    const readRunnerState = vi.fn(async () => {
      await pause(2_500);
      return { lifecycle };
    });
    let elapsed = 0;
    const barrierPromise = runnerdRecoveryInternals.awaitRunnerSuspensionBarrier({
      commands: () => commands,
      queueSuspend,
      readRunnerState,
      runnerHasExited: async () => false,
      pump: () => {
        if (commands.length === 1 && commands[0]!.status === "pending" && elapsed >= 10) {
          commands[0]!.status = "failed";
        } else if (commands.length === 2 && commands[1]!.status === "pending" && elapsed >= 3_200) {
          commands[1]!.status = "completed";
          lifecycle = "suspended";
        }
      },
      deadline: Date.now() + 3_500,
      proofWindowMs: 10_000,
      pollIntervalMs: 10,
    });
    // Attempt 1 fails at 10ms while readRunnerState #1 (2_500ms) is in flight.
    // Retry #2 is queued at ~2_750ms and completes at 3_200ms. Without throttling
    // pre-completion state reads, readRunnerState #2 starts at 2_750ms, eats past
    // the 3_500ms close deadline, returns pre-suspend "ready", and forces a 3rd read.
    for (let step = 0; step < 360; step += 1) {
      elapsed += 10;
      await vi.advanceTimersByTimeAsync(10);
    }
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(barrierPromise).resolves.toBe(true);
    expect(queueSuspend).toHaveBeenCalledTimes(2);
    expect(readRunnerState).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it("settles remote close when a slow close runner.drain completes with retainedEventsDrained before runner.suspend", async () => {
  const stateDirectory = await mkdtemp(join(tmpdir(), "runnerd-close-late-drain-"));
  const identity = identityFor("close-late-drain");
  const diagnostics: string[] = [];
  const checkpoints: Array<"settled" | "unsettled"> = [];
  const binary = defaultCapabilityRunnerdBinary();
  let delayCloseDrain = false;
  let activeDelayedCommandType: "runner.drain" | null = null;
  const delayedDrainCommands: string[] = [];
  let sendChain = Promise.resolve();
  const originalAttach = DurablePrpControlPlane.prototype.attachWireConnection;
  const attachSpy = vi.spyOn(DurablePrpControlPlane.prototype, "attachWireConnection").mockImplementation(function (
    this: DurablePrpControlPlane,
    wire,
  ) {
    const wrapped: typeof wire = {
      sendJson: (value) => {
        if (activeDelayedCommandType === "runner.drain") {
          delayedDrainCommands.push(activeDelayedCommandType);
          const targetMs = Date.now() + 2_800;
          sendChain = sendChain.then(async () => {
            const remaining = targetMs - Date.now();
            if (remaining > 0) await pause(remaining);
            wire.sendJson(value);
          });
          return;
        }
        sendChain = sendChain.then(() => {
          wire.sendJson(value);
        });
      },
      close: () => wire.close(),
      onJson: (receive) => wire.onJson(receive),
      onClose: (listener) => wire.onClose(listener),
    };
    return originalAttach.call(this, wrapped);
  });
  const originalQueueCommand = DurablePrpControlPlane.prototype.queueCommand;
  const queueSpy = vi.spyOn(DurablePrpControlPlane.prototype, "queueCommand").mockImplementation(function (
    this: DurablePrpControlPlane,
    type,
    ...rest
  ) {
    if (delayCloseDrain && type === "runner.drain") {
      activeDelayedCommandType = "runner.drain";
    }
    try {
      return originalQueueCommand.call(this, type, ...rest);
    } finally {
      activeDelayedCommandType = null;
    }
  });
  const bundle = createCapabilityRunnerdCodexTransport({
    runnerBinary: binary,
    codexCommand: fakeCodex,
    codexArgs: fakeCodexArgs(stateDirectory),
    stateDirectory,
    externallySandboxed: true,
    closeGraceMs: 5_000,
    lifecyclePolicy: { mode: "per_turn", idleTimeoutMs: null },
    prpIdentity: identity,
    controlPlaneRegistration: async (authority) => {
      const server = createServer();
      server.on("upgrade", (req, socket, head) => authority.handleUpgrade(req, socket, "/runner", head));
      await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected test server address");
      return {
        connectUrl: `ws://127.0.0.1:${address.port}/runner`,
        checkpoint: async (settlement) => { checkpoints.push(settlement); },
        release: async () => {
          server.closeAllConnections();
          if (server.listening) await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
        },
      };
    },
    onDiagnostic: message => diagnostics.push(message),
  });
  bundle.transport.setServerRequestHandler(async () => ({ success: true, contentItems: [] }));
  try {
    await bundle.transport.request("thread/start", { cwd: tmpdir(), dynamicTools: [] });
    await bundle.transport.request("thread/read", {});
    // Let the runner's idle poll drain the initial startup events so the
    // session is quiescent when close() runs (matching a warm-recovered session).
    const providerStatePath = join(stateDirectory, "runner", "codex-provider-state.json");
    const settleDeadline = Date.now() + 5_000;
    while (Date.now() < settleDeadline) {
      try {
        const providerState = JSON.parse(await readFile(providerStatePath, "utf8")) as { pendingEvents?: unknown[] };
        if (Array.isArray(providerState.pendingEvents) && providerState.pendingEvents.length === 0) break;
      } catch {
        // Wait for initial provider state write.
      }
      await pause(25);
    }
    // With closeGraceMs=5_000, preparationDeadline is +2_500ms (and drainCapMs is capped
    // to preparationDeadline - now). Delaying the close runner.drain frame by 2_800ms
    // pushes its completion past preparationDeadline so drain times out at +2_500ms
    // and completes right before runner.suspend within the 5_000ms closeDeadline.
    delayCloseDrain = true;
    await expect(bundle.transport.close("recovered warm session requires current process configuration")).resolves.toBeUndefined();
    expect(delayedDrainCommands).toEqual(["runner.drain"]);
    expect(checkpoints).toEqual(["settled"]);
    expect(settlementOf(diagnostics)).toBeNull();
    expect(diagnostics).toContain("close drain proof completed before runner suspension");
    const runnerState = JSON.parse(await readFile(join(stateDirectory, "runner", "runner-state.json"), "utf8")) as {
      lifecycle: string;
      outbox: unknown[];
    };
    expect(runnerState.lifecycle).toBe("suspended");
    expect(runnerState.outbox).toEqual([]);
  } finally {
    queueSpy.mockRestore();
    attachSpy.mockRestore();
    await bundle.transport.close().catch(() => undefined);
    await rm(stateDirectory, { recursive: true, force: true });
  }
}, 30_000);

it("only accepts a late close drain proof when the exact close drain returned retainedEventsDrained=true strictly before suspend", () => {
  const drainedResult = { result: { retainedEventsDrained: true, status: "completed" } };
  const undrainedResult = { result: { retainedEventsDrained: false, status: "completed" } };

  // Positive: exact close drain completed with retainedEventsDrained=true before completed suspend (including after a retried suspend).
  expect(runnerdRecoveryInternals.closeDrainCompletedBeforeSuspend({
    commands: [
      { commandId: "close-drain-1", controllerSeq: 10, type: "runner.drain", status: "completed", result: drainedResult },
      { commandId: "close-suspend-1", controllerSeq: 11, type: "runner.suspend", status: "failed" },
      { commandId: "close-suspend-2", controllerSeq: 12, type: "runner.suspend", status: "completed" },
    ],
    drainCommandId: "close-drain-1",
    suspendCommandId: "close-suspend-2",
  })).toBe(true);

  // Negative: retainedEventsDrained=false must stay fail-closed.
  expect(runnerdRecoveryInternals.closeDrainCompletedBeforeSuspend({
    commands: [
      { commandId: "close-drain-1", controllerSeq: 10, type: "runner.drain", status: "completed", result: undrainedResult },
      { commandId: "close-suspend-1", controllerSeq: 11, type: "runner.suspend", status: "completed" },
    ],
    drainCommandId: "close-drain-1",
    suspendCommandId: "close-suspend-1",
  })).toBe(false);

  // Negative: pending or failed drain must stay fail-closed.
  expect(runnerdRecoveryInternals.closeDrainCompletedBeforeSuspend({
    commands: [
      { commandId: "close-drain-1", controllerSeq: 10, type: "runner.drain", status: "pending" },
      { commandId: "close-suspend-1", controllerSeq: 11, type: "runner.suspend", status: "completed" },
    ],
    drainCommandId: "close-drain-1",
    suspendCommandId: "close-suspend-1",
  })).toBe(false);

  // Negative: an older historical drain cannot satisfy a close that did not queue its own drain.
  expect(runnerdRecoveryInternals.closeDrainCompletedBeforeSuspend({
    commands: [
      { commandId: "recovery-probe-drain", controllerSeq: 3, type: "runner.drain", status: "completed", result: drainedResult },
      { commandId: "close-suspend-1", controllerSeq: 11, type: "runner.suspend", status: "completed" },
    ],
    drainCommandId: null,
    suspendCommandId: "close-suspend-1",
  })).toBe(false);

  // Negative: any non-suspend command between drain and suspend invalidates the proof.
  expect(runnerdRecoveryInternals.closeDrainCompletedBeforeSuspend({
    commands: [
      { commandId: "close-drain-1", controllerSeq: 10, type: "runner.drain", status: "completed", result: drainedResult },
      { commandId: "tool-result-1", controllerSeq: 11, type: "semantic_tool.result", status: "completed" },
      { commandId: "close-suspend-1", controllerSeq: 12, type: "runner.suspend", status: "completed" },
    ],
    drainCommandId: "close-drain-1",
    suspendCommandId: "close-suspend-1",
  })).toBe(false);

  // Negative: suspend must be completed and strictly after drain.
  expect(runnerdRecoveryInternals.closeDrainCompletedBeforeSuspend({
    commands: [
      { commandId: "close-drain-1", controllerSeq: 10, type: "runner.drain", status: "completed", result: drainedResult },
      { commandId: "close-suspend-1", controllerSeq: 11, type: "runner.suspend", status: "pending" },
    ],
    drainCommandId: "close-drain-1",
    suspendCommandId: "close-suspend-1",
  })).toBe(false);
});
