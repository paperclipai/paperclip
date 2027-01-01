import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NativeSessionCloseUnrecoverableError } from "../contracts/native-session-backend.js";
import { DurablePrpControlPlane } from "../control-plane/durable-prp-control-plane.js";
import { codexSemanticToolSpecs } from "../drivers/codex/codex-app-server-driver.js";
import { CodexHarnessSession } from "../drivers/codex/codex-harness-session.js";
import { createHarnessDriverBackend } from "../backends/harness-driver-backend.js";
import {
  readSessionConsumptionFailureCause,
  recordSessionConsumptionFailureCause,
} from "../native-session-consumption-cause.js";
import { defaultCapabilityRunnerdBinary, fakeCodex, fakeCodexArgs } from "../../test/support/runnerd-transport.js";
import {
  coldAdmissionTimeoutMs,
  createCapabilityRunnerdCodexTransport,
  runnerdRecoveryInternals,
} from "./runnerd-codex-transport.js";

afterEach(() => vi.useRealTimers());

describe("runner startup, close settlement, and restore terminal preservation", () => {
  it("gives ACPX Claude/Antigravity/Pi, OpenCode, and Codex admissions a 60s budget while preserving 30s for other providers", () => {
    for (const agent of ["claude", "antigravity", "pi"] as const) {
      expect(coldAdmissionTimeoutMs("acpx", agent, false)).toBe(60_000);
    }
    expect(coldAdmissionTimeoutMs("opencode", undefined, false)).toBe(60_000);
    expect(coldAdmissionTimeoutMs("codex", undefined, false)).toBe(60_000);
    expect(coldAdmissionTimeoutMs("codex", undefined, true)).toBe(60_000);
    expect(coldAdmissionTimeoutMs("cursor_cloud", undefined, false)).toBe(30_000);
    expect(coldAdmissionTimeoutMs("cursor_cloud", undefined, true)).toBe(30_000);
  });

  it("retries transient isAlive rejections during adopted runner authentication within the deadline", async () => {
    let probes = 0;
    let connections = 0;
    await expect(
      runnerdRecoveryInternals.awaitAdoptedRunnerAuthentication({
        timeoutMs: 500,
        probeIntervalMs: 5,
        isAlive: async () => {
          probes += 1;
          if (probes <= 2) throw new Error("transient status rpc error");
          connections = 1;
          return true;
        },
        activeConnectionCount: () => connections,
        throwIfFailed: () => {},
        failure: new Promise<never>(() => {}),
      }),
    ).resolves.toBeUndefined();
    expect(probes).toBe(3);
  });

  it("cancels in-flight warm-attachment readiness polling on close instead of throwing NativeSessionCloseUnrecoverableError", async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "runnerd-attach-close-"));
    const server = createServer();
    let authority: DurablePrpControlPlane | null = null;
    server.on("upgrade", (request, socket, head) => {
      if (!authority) {
        socket.destroy();
        return;
      }
      authority.handleUpgrade(request, socket, "/runner", head);
    });
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected test server address");

    const identity1 = {
      runnerInstanceId: "runner-attach-close",
      environmentLeaseId: "lease-attach-close",
      runId: "run-1",
      normalizedSessionId: "session-attach-close",
      turnId: "turn-1",
      itemId: "item-1",
    };
    const identity2 = {
      ...identity1,
      runId: "run-2",
      turnId: "turn-2",
      itemId: "item-2",
    };
    let queuedAttachReadinessSnapshot = false;
    let attachAttempt = 0;
    const registration = vi.fn(async (next: DurablePrpControlPlane) => {
      attachAttempt += 1;
      if (attachAttempt === 1) {
        const originalQueueCommand = next.queueCommand.bind(next);
        next.queueCommand = ((type: string, payload: Record<string, unknown>, commandId: string, internal?: boolean) => {
          if (type === "session.snapshot" && payload?.quiesceForWarmAttach === true) {
            queuedAttachReadinessSnapshot = true;
            // Hold the warm-attach quiescence snapshot pending (simulating slow readiness when startup expires)
            // without dispatching it to runnerd.
            return originalQueueCommand("session.snapshot", { ...payload, holdInTest: true }, `hold_${commandId}`, internal);
          }
          return originalQueueCommand(type, payload, commandId, internal);
        }) as typeof next.queueCommand;
      }
      authority = next;
      return {
        connectUrl: `ws://127.0.0.1:${address.port}/runner`,
        release: async () => {
          if (authority === next) authority = null;
        },
      };
    });

    const runner = createCapabilityRunnerdCodexTransport({
      runnerBinary: defaultCapabilityRunnerdBinary(),
      codexCommand: fakeCodex,
      codexArgs: fakeCodexArgs(stateDirectory),
      stateDirectory,
      prpIdentity: identity1,
      lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
      closeGraceMs: 2_000,
      controlPlaneRegistration: registration,
    });
    try {
      await runner.transport.request("thread/start", { cwd: tmpdir(), dynamicTools: codexSemanticToolSpecs() });
      const attachPromise = runner.transport.attachRun!({
        runId: identity2.runId,
        turnId: identity2.turnId,
        itemId: identity2.itemId,
        completionContract: { revision: "1", criterionIds: [] },
      }).catch((error: unknown) => error);
      await vi.waitFor(() => expect(queuedAttachReadinessSnapshot).toBe(true));

      // Closing while warm-attach readiness is awaiting session.snapshot must abort the wait
      // promptly instead of timing out preparationDeadline -> NativeSessionCloseUnrecoverableError.
      const closeResult = await runner.transport.close("native_execution_startup_expired", {
        retainUnsettledRemoteRunner: true,
      }).then(() => "closed", (error: unknown) => error);
      expect(closeResult).toBe("closed");
      expect(closeResult).not.toBeInstanceOf(NativeSessionCloseUnrecoverableError);
      expect(await attachPromise).toBeInstanceOf(Error);
    } finally {
      await runner.transport.close().catch(() => undefined);
      server.closeAllConnections();
      if (server.listening) await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      await rm(stateDirectory, { recursive: true, force: true });
    }
  }, 30_000);

  it("honors runnerReconnectGraceMs on transient adopted isAlive rejections even when activeRunnerConnectionCount is zero", async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "runnerd-adopted-grace-"));
    const server = createServer();
    let authority: DurablePrpControlPlane | null = null;
    server.on("upgrade", (request, socket, head) => {
      if (!authority) {
        socket.destroy();
        return;
      }
      authority.handleUpgrade(request, socket, "/runner", head);
    });
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected test server address");

    const identity = {
      runnerInstanceId: "runner-adopted-grace",
      environmentLeaseId: "lease-adopted-grace",
      runId: "run-adopted-grace",
      normalizedSessionId: "session-adopted-grace",
      turnId: "turn-adopted-grace",
      itemId: "item-adopted-grace",
    };

    const seed = createCapabilityRunnerdCodexTransport({
      runnerBinary: defaultCapabilityRunnerdBinary(),
      codexCommand: fakeCodex,
      codexArgs: fakeCodexArgs(stateDirectory),
      stateDirectory,
      prpIdentity: identity,
      lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
      closeGraceMs: 2_000,
      controlPlaneRegistration: async (next) => {
        authority = next;
        return {
          connectUrl: `ws://127.0.0.1:${address.port}/runner`,
          release: async () => {
            if (authority === next) authority = null;
          },
        };
      },
    });
    let runnerPid: number | null = null;
    let adopted: ReturnType<typeof createCapabilityRunnerdCodexTransport> | undefined;
    try {
      await seed.transport.request("thread/start", { cwd: tmpdir(), dynamicTools: codexSemanticToolSpecs() });
      runnerPid = seed.evidence().runnerPid;
      await seed.detachControllerForRestart();

      let failOnce = true;
      adopted = createCapabilityRunnerdCodexTransport({
        runnerBinary: defaultCapabilityRunnerdBinary(),
        codexCommand: fakeCodex,
        codexArgs: fakeCodexArgs(stateDirectory),
        stateDirectory,
        prpIdentity: identity,
        lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
        runnerReconnectGraceMs: 2_000,
        closeGraceMs: 2_000,
        controlPlaneRegistration: async (next) => {
          // Delay opening websocket slightly so activeRunnerConnectionCount() === 0 while monitor probes.
          await new Promise((resolve) => setTimeout(resolve, 60));
          authority = next;
          return {
            connectUrl: `ws://127.0.0.1:${address.port}/runner`,
            release: async () => {
              if (authority === next) authority = null;
            },
          };
        },
        adoptExistingRunner: {
          pid: runnerPid,
          processGroupId: runnerPid,
          startedAt: null,
          signal: () => false,
          isAlive: async () => {
            if (failOnce) {
              failOnce = false;
              throw new Error("transient status rpc timeout");
            }
            return true;
          },
        },
      });

      const snapshot = await adopted.transport.request("thread/read", {});
      expect(snapshot.thread).toBeTruthy();
    } finally {
      await adopted?.transport.close().catch(() => undefined);
      await seed.transport.close().catch(() => undefined);
      if (runnerPid) {
        try { process.kill(runnerPid, "SIGKILL"); } catch { /* already dead */ }
      }
      server.closeAllConnections();
      if (server.listening) await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      await rm(stateDirectory, { recursive: true, force: true });
    }
  }, 30_000);

  it("preserves the event consumption failure cause in runnerdStoppedTurnTerminal instead of masking it", () => {
    const outcome = runnerdRecoveryInternals.runnerdStoppedTurnTerminal(
      [
        {
          type: "turn.start",
          status: "completed",
          result: { result: { providerTurnId: "provider-1" } },
        },
        {
          type: "turn.interrupt",
          status: "completed",
          payload: {
            turnId: "provider-1",
            reason: "Native session event consumption failed.",
          },
          result: { result: {} },
        },
        {
          type: "turn.stop",
          status: "completed",
          payload: {
            reason: "Native session event consumption failed.",
            failureCause: "appendEvent deadlock detected",
          },
          result: { result: { status: "stopped", providerExitConfirmed: true, providerTurnId: "provider-1" } },
        },
      ],
      "provider-1",
      [],
      "run-1",
    );

    expect(outcome).toMatchObject({
      status: "failed",
      error: {
        code: "provider_turn_lost_on_restore",
        recoverable: true,
        eventConsumptionFailure: true,
        cause: "appendEvent deadlock detected",
      },
    });
    const stoppedMessage = (outcome?.error as unknown as { message?: string } | undefined)?.message;
    expect(stoppedMessage).toContain("appendEvent deadlock detected");
    expect(stoppedMessage).not.toBe(
      "The runner stopped this turn before suspension without a recorded terminal.",
    );
  });

  it("redacts credentials from saved consumption failure causes before persisting turn.stop payloads", () => {
    const fakeSession = {};
    recordSessionConsumptionFailureCause(
      fakeSession,
      "Native session event consumption failed.",
      new Error(
        "fetch https://ops:super-secret-pass@ingest.example.test/events?token=tok_leak_123 failed: Bearer eyJhbGciOiJIUzI1NiJ9.secret",
      ),
    );
    const recorded = readSessionConsumptionFailureCause(fakeSession);
    expect(recorded?.causeMessage).not.toContain("super-secret-pass");
    expect(recorded?.causeMessage).not.toContain("tok_leak_123");
    expect(recorded?.causeMessage).not.toContain("eyJhbGciOiJIUzI1NiJ9.secret");
    expect(recorded?.causeMessage).toContain("[REDACTED]");

    const outcome = runnerdRecoveryInternals.runnerdStoppedTurnTerminal(
      [
        {
          type: "turn.start",
          status: "completed",
          result: { result: { providerTurnId: "provider-cred-1" } },
        },
        {
          type: "turn.stop",
          status: "completed",
          payload: {
            reason: recorded!.reason,
            failureCause: recorded!.causeMessage,
          },
          result: { result: { status: "stopped", providerExitConfirmed: true, providerTurnId: "provider-cred-1" } },
        },
      ],
      "provider-cred-1",
      [],
      "run-cred-1",
    );
    const outcomeMsg = (outcome?.error as unknown as { message?: string } | undefined)?.message;
    expect(outcomeMsg).not.toContain("super-secret-pass");
    expect(outcomeMsg).not.toContain("tok_leak_123");
    expect(outcomeMsg).not.toContain("eyJhbGciOiJIUzI1NiJ9.secret");
  });

  it("forwards session consumption failure cause through HarnessNativeSession.close into RunnerdCodexTransport", async () => {
    const closeTransport = vi.fn(async () => undefined);
    const transport = {
      request: vi.fn(async () => ({})),
      notify: vi.fn(),
      onNotification: () => () => undefined,
      setServerRequestHandler: () => undefined,
      close: closeTransport,
    };
    const harnessSession = new CodexHarnessSession({
      transport: transport as never,
      runId: "run-cause",
      normalizedSessionId: "session-cause",
      opened: {
        threadId: "thread-cause",
        providerSessionId: "provider-cause",
        createdAt: "2026-12-28T00:00:00.000Z",
        lineage: { threadId: "thread-cause", parentThreadId: null, depth: 0 },
        context: { model: "gpt-5", modelProvider: "openai", codexVersion: "1.0.0" },
      } as never,
      taskEnvelope: {
        runId: "run-cause",
        taskKey: "task-cause",
        prompt: "p",
        environment: {},
      } as never,
      conversationMode: "task",
      resumed: false,
      sourceSequence: 0,
      now: () => new Date(),
      runnerInstanceId: "runner-cause",
      driverKind: "codex_app_server",
      capabilities: {
        resume: true,
        typedEvents: true,
        steering: false,
        interruption: true,
        structuredResult: true,
        goals: false,
        turnReasoning: false,
      } as never,
      goalCapability: { supported: false, actions: [] } as never,
      goalAvailability: { supported: false, reasonCode: null, reason: null } as never,
      goalReasonCode: null,
      goalReason: null,
      dynamicTools: [],
    });
    const backend = createHarnessDriverBackend({
      descriptor: async () => ({
        kind: "codex_app_server",
        name: "codex",
        displayName: "Codex",
        version: "1",
        capabilities: {
          resume: true,
          typedEvents: true,
          steering: false,
          interruption: true,
          structuredResult: true,
        },
      }),
      openSession: async () => harnessSession,
    });
    const nativeSession = await backend.openSession({
      identity: {
        companyId: "company-cause",
        agentId: "agent-cause",
        runId: "run-cause",
        issueId: "issue-cause",
        sessionId: "session-cause",
      },
    });
    recordSessionConsumptionFailureCause(
      nativeSession,
      "Native session event consumption failed.",
      new Error("appendEvent network timeout"),
    );
    await nativeSession.close({ reason: "native session execution complete" });
    expect(closeTransport).toHaveBeenCalled();
    expect(readSessionConsumptionFailureCause(transport)).toEqual({
      reason: "Native session event consumption failed.",
      causeMessage: "appendEvent network timeout",
    });
  });
});
