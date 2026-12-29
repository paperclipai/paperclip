import { describe, expect, it, vi } from "vitest";

import type { HarnessDriver, HarnessSession, PersistedHarnessSession } from "../contracts/harness-driver.js";
import {
  NativeRunnerSourceReconciliationRequiredError,
  PROVIDER_ATTACH_REFUSED,
  PROVIDER_SIDE_EFFECT_PENDING,
  PROVIDER_STATE_INCOMPATIBLE,
  runnerRecoveryFailureClass,
} from "../contracts/harness-driver.js";
import type { PrpEvent, PrpStructuredRunResult, PrpTerminalState } from "../protocol/replay-contract.js";
import { NativeSessionProtocolIntegrityError, type NativeSession } from "../contracts/native-session-backend.js";
import { HarnessDriverBackend } from "./harness-driver-backend.js";

const result: PrpStructuredRunResult = {
  schema: "paperclip.run_result.v1",
  reportedWorkDisposition: "done",
  summary: "Backend adapter completed.",
  completionClaim: {
    contractRevision: "1",
    objectiveSatisfied: true,
    criteria: [{ criterionId: "objective", status: "satisfied", evidenceRefs: [] }],
    remainingWork: [],
  },
  evidence: [],
  verification: [{ commandOrCheck: "fake", status: "passed" }],
  attentionRequests: [],
  artifacts: [],
};

const providerIdentity = {
  kind: "acpx" as const,
  normalizedSessionId: "session-1",
  acpxRecordId: "driver-1",
  backendSessionId: "backend-1",
  agentSessionId: "provider-1",
  profileDigest: "sha256:profile",
  workspaceDigest: "sha256:workspace",
  requestedModel: "claude-sonnet-4-20250514",
  effectiveModel: "claude-sonnet-4-20250514",
  providerLifetimeFenceCandidates: [60_001, 60_002, 60_003] as const,
};

function prpEvent(sourceSeq: number, eventType: PrpEvent["eventType"], payload: Record<string, unknown>): PrpEvent {
  return {
    schema: "paperclip.prp.event.v1",
    sourceEventId: `fake:${sourceSeq}`,
    sourceSeq,
    sourceInstanceId: "fake",
    sourceKind: "runner",
    runId: "run-1",
    normalizedSessionId: "session-1",
    turnId: "turn-1",
    eventType,
    schemaVersion: 1,
    priority: 0,
    emittedAt: `2026-08-09T00:00:0${sourceSeq}.000Z`,
    payload,
  };
}

const runtimeResolutions: unknown[] = [];

function cancelSession(session: NativeSession, input: Parameters<NonNullable<NativeSession["cancel"]>>[0]) {
  if (!session.cancel) throw new Error("backend session does not support cancellation");
  return session.cancel(input);
}

class FakeHarnessSession implements HarnessSession {
  ids(): ReturnType<HarnessSession["ids"]> { return { driverSessionId: "driver-1", providerSessionId: "provider-1" }; }
  async *events() {
    yield prpEvent(1, "run.result.proposed", result);
    yield prpEvent(2, "turn.completed", { status: "completed" });
  }
  async startTurn() { return { turnId: "turn-1" }; }
  async resolveRuntimeRequest(input: unknown) {
    runtimeResolutions.push(structuredClone(input));
  }
  async snapshot(): Promise<PersistedHarnessSession> {
    return {
      driverKind: "fake",
      driverSessionId: "driver-1",
      providerSessionId: "provider-1",
      providerIdentity,
      providerRecoveryPolicy: "allow_replacement_after_governed_wait",
      semanticResult: { result, fingerprint: "fingerprint", turnId: "turn-1" },
      lastSourceSequence: 2,
    };
  }
  async close() {}
}

const driver: HarnessDriver = {
  async descriptor() {
    return {
      kind: "fake",
      displayName: "Fake harness",
      version: "1",
      capabilities: {
        resume: false,
        typedEvents: true,
        steering: false,
        interruption: false,
        structuredResult: true,
      },
    };
  },
  async openSession() { return new FakeHarnessSession(); },
};

describe("HarnessDriverBackend", () => {
  it.each(["default", "disabled"] as const)("rejects unsupported reasoning %s before starting provider work", async reasoningMode => {
    const startTurn = vi.fn(async () => ({ turnId: "turn-1" }));
    const session = Object.assign(new FakeHarnessSession(), { startTurn });
    const backend = new HarnessDriverBackend({ ...driver, openSession: async () => session });
    const opened = await backend.openSession({ identity: {
      runId: "run-1", sessionId: "session-1", companyId: "company-1", issueId: "issue-1", agentId: "agent-1",
    } });
    expect((await opened.capabilities()).perTurnReasoning).toBe(false);
    const message = { role: "user" as const, text: "Hi" };
    await expect(opened.startTurn({ message, reasoningMode })).rejects.toThrow("Per-turn reasoning is not supported");
    expect(startTurn).not.toHaveBeenCalled();
    await expect(opened.startTurn({ message })).resolves.toEqual({ turnId: "turn-1" });
    expect(startTurn).toHaveBeenCalledExactlyOnceWith({ message });
  });

  it.each([
    { cancelled: false, failureCleanup: false, retainUnsettledRemoteRunner: true },
    { cancelled: true, failureCleanup: false, retainUnsettledRemoteRunner: false },
    { cancelled: true, failureCleanup: true, retainUnsettledRemoteRunner: true },
  ])("asks to retain an unsettled remote Runner on close only when the run was not stopped (cancelled=$cancelled, failureCleanup=$failureCleanup)",
    async ({ cancelled, failureCleanup, retainUnsettledRemoteRunner }) => {
      const close = vi.fn(async () => {});
      const session = Object.assign(new FakeHarnessSession(), { close });
      const backend = new HarnessDriverBackend({ ...driver, openSession: async () => session });
      const opened = await backend.openSession({ identity: {
        runId: "run-1", sessionId: "session-1", companyId: "company-1", issueId: "issue-1", agentId: "agent-1",
      } });
      if (cancelled) await cancelSession(opened, { reason: failureCleanup ? "Native session event consumption failed." : "Stop requested",
        signal: new AbortController().signal, ...(failureCleanup ? { failureCleanup } : {}) }).cleanup;
      if (failureCleanup) expect(await opened.result()).toBeNull();
      await opened.close({ reason: "native session execution complete" });
      expect(close).toHaveBeenCalledExactlyOnceWith({ reason: "native session execution complete", retainUnsettledRemoteRunner });
    });

  it("forwards reasoning when the provider explicitly supports it", async () => {
    const startTurn = vi.fn(async () => ({ turnId: "turn-1" }));
    const session = Object.assign(new FakeHarnessSession(), { startTurn, supportsTurnReasoning: () => true });
    const backend = new HarnessDriverBackend({ ...driver, openSession: async () => session });
    const opened = await backend.openSession({ identity: {
      runId: "run-1", sessionId: "session-1", companyId: "company-1", issueId: "issue-1", agentId: "agent-1",
    } });
    expect((await opened.capabilities()).perTurnReasoning).toBe(true);
    const input = { message: { role: "user" as const, text: "Hi" }, reasoningMode: "disabled" as const };
    await opened.startTurn(input);
    expect(startTurn).toHaveBeenCalledExactlyOnceWith(input);
  });

  it("refreshes negotiated controls after a warm handshake and separates follow-ups", async () => {
    let controls = { steering: false, queuedFollowUp: false };
    const steer = vi.fn(async () => {});
    const session = Object.assign(new FakeHarnessSession(), { steer, turnControlCapabilities: () => ({ ...controls }) });
    const backend = new HarnessDriverBackend({ ...driver, openSession: async () => session });
    const opened = await backend.openSession({ identity: {
      runId: "run-1", sessionId: "session-1", companyId: "company-1", issueId: "issue-1", agentId: "agent-1",
    } });
    expect(await opened.capabilities()).toMatchObject({ steering: false, queuedFollowUp: false });
    controls = { steering: false, queuedFollowUp: true };
    expect(await opened.capabilities()).toMatchObject(controls);
    expect(() => opened.steer!({ turnId: "turn-1", message: { role: "user", text: "steer" }, correlationId: "c-1" })).toThrow();
    await opened.steer!({ turnId: "turn-1", message: { role: "user", text: "follow" }, correlationId: "c-2", mode: "follow_up" });
    expect(steer).toHaveBeenCalledWith(expect.objectContaining({ mode: "follow_up" }));
    controls = { steering: true, queuedFollowUp: false };
    expect(await opened.capabilities()).toMatchObject(controls);
    expect(() => opened.steer!({ turnId: "turn-1", message: { role: "user", text: "follow" }, correlationId: "c-3", mode: "follow_up" })).toThrow();
  });
  it.each([false, true])("honors driver steering support even when the transport exposes a steer method (%s)", async supported => {
    const steer = vi.fn(async () => { throw new Error("provider does not support steering"); });
    const session = Object.assign(new FakeHarnessSession(), { steer });
    const backend = new HarnessDriverBackend({ ...driver,
      descriptor: async () => ({ ...(await driver.descriptor()), capabilities: {
        ...(await driver.descriptor()).capabilities, steering: supported,
      } }),
      openSession: async () => session,
      recoverSession: async () => ({ recovered: true, session }),
    });
    const opened = await backend.openSession({ identity: {
      runId: "run-1", sessionId: "session-1", companyId: "company-1", issueId: "issue-1", agentId: "agent-1",
    } });
    expect((await opened.capabilities()).steering).toBe(supported);
    const recovered = await backend.recoverSession(await opened.snapshot(), { signal: new AbortController().signal });
    expect(recovered.recovered).toBe(true);
    expect((await recovered.session!.capabilities()).steering).toBe(supported);
    expect(steer).not.toHaveBeenCalled();
  });
  it("preserves a later accepting turn when the same result already has a terminal", async () => {
    class LaterTurnSession extends FakeHarnessSession {
      override async snapshot(): Promise<PersistedHarnessSession> {
        const snapshot = await super.snapshot();
        return {
          ...snapshot, activeTurnId: "turn-2",
          semanticResult: { ...snapshot.semanticResult!, turnId: "turn-2" },
          terminalTurns: [{ turnId: "turn-1", fingerprint: JSON.stringify({
            status: "completed", semanticResult: canonicalTestJson(result),
          }) }],
        };
      }
    }
    const session = new LaterTurnSession();
    const recoverSession = vi.fn(async (_snapshot: PersistedHarnessSession) => ({ recovered: true, session }));
    const backend = new HarnessDriverBackend({ ...driver, openSession: async () => session, recoverSession });
    const opened = await backend.openSession({ identity: {
      runId: "run-1", sessionId: "session-1", companyId: "company-1", issueId: "issue-1", agentId: "agent-1",
    } });
    const checkpoint = JSON.parse(JSON.stringify(await opened.snapshot()));
    await backend.recoverSession(checkpoint, { signal: new AbortController().signal });
    expect(recoverSession.mock.calls[0]![0].semanticResult?.turnId).toBe("turn-2");
    // Legacy checkpoints cannot distinguish a later acceptance from the first terminal.
    delete checkpoint.activeSemanticTurnId;
    await backend.recoverSession(checkpoint, { signal: new AbortController().signal });
    expect(recoverSession.mock.calls[1]![0].semanticResult?.turnId).toBe("turn-1");
  });

  it("retains Codex accounting and startup state through a serialized native checkpoint", async () => {
    const fields = { workingDirectory: "/workspace/selected", codexUsageBaseline: {
      baseline: { inputTokens: 100, outputTokens: 20 },
      latest: { inputTokens: 150, outputTokens: 35 },
    } };
    class RecoveryFieldsSession extends FakeHarnessSession {
      override async snapshot(): Promise<PersistedHarnessSession> {
        return { ...(await super.snapshot()), ...fields, semanticResult: undefined, activeTurnId: null };
      }
    }
    const original = new HarnessDriverBackend({ ...driver, openSession: async () => new RecoveryFieldsSession() });
    const session = await original.openSession({ identity: {
      runId: "run-1", sessionId: "session-1", companyId: "company-1", issueId: "issue-1", agentId: "agent-1",
    }, workingDirectory: fields.workingDirectory });
    const checkpoint = JSON.parse(JSON.stringify(await session.snapshot()));
    expect(checkpoint).toMatchObject(fields);
    const recover = vi.fn(async (_snapshot: PersistedHarnessSession) => ({ recovered: true, session: new RecoveryFieldsSession() }));
    const restarted = new HarnessDriverBackend({ ...driver, recoverSession: recover });
    const restored = await restarted.recoverSession(checkpoint, { signal: new AbortController().signal });
    expect(restored.recovered).toBe(true);
    expect(recover.mock.calls[0]![0]).toMatchObject(fields);
    expect(await restored.session!.snapshot()).toMatchObject(fields);
    checkpoint.codexUsageBaseline.latest.inputTokens = 999;
    expect(recover.mock.calls[0]![0].codexUsageBaseline!.latest.inputTokens).toBe(150);
  });

  it.each([true, false])("carries the provider-turn wait marker through a serialized native checkpoint only while waiting (%s)", async (awaiting) => {
    class WaitSession extends FakeHarnessSession {
      override async snapshot(): Promise<PersistedHarnessSession> {
        return { ...(await super.snapshot()), semanticResult: undefined, activeTurnId: null,
          ...(awaiting ? { awaitingProviderTurn: true } : {}) };
      }
    }
    const original = new HarnessDriverBackend({ ...driver, openSession: async () => new WaitSession() });
    const session = await original.openSession({ identity: {
      runId: "run-1", sessionId: "session-1", companyId: "company-1", issueId: "issue-1", agentId: "agent-1",
    } });
    const checkpoint = JSON.parse(JSON.stringify(await session.snapshot()));
    const recover = vi.fn(async (_snapshot: PersistedHarnessSession) => ({ recovered: true, session: new WaitSession() }));
    await new HarnessDriverBackend({ ...driver, recoverSession: recover })
      .recoverSession(checkpoint, { signal: new AbortController().signal });
    if (awaiting) {
      expect(checkpoint.awaitingProviderTurn).toBe(true);
      expect(recover.mock.calls[0]![0].awaitingProviderTurn).toBe(true);
    } else {
      expect(checkpoint).not.toHaveProperty("awaitingProviderTurn");
      expect(recover.mock.calls[0]![0]).not.toHaveProperty("awaitingProviderTurn");
    }
  });

  it("rejects and closes a provider session without a durable provider identity", async () => {
    let closed = false;
    class MissingProviderIdentitySession extends FakeHarnessSession {
      override ids() {
        return {
          driverSessionId: "driver-missing-provider",
          providerSessionId: null,
        };
      }

      override async close() {
        closed = true;
      }
    }
    const incompleteDriver: HarnessDriver = {
      ...driver,
      async openSession() {
        return new MissingProviderIdentitySession();
      },
    };
    const backend = new HarnessDriverBackend(incompleteDriver);

    await expect(backend.openSession({
      identity: {
        runId: "run-incomplete",
        sessionId: "session-incomplete",
        companyId: "company-1",
        issueId: "issue-1",
        agentId: "agent-1",
      },
      workingDirectory: "/workspace",
    })).rejects.toThrow(
      "provider_initialize_protocol_error: provider=fake stage=session.open missing durable provider session identity",
    );
    expect(closed).toBe(true);
  });

  it("rejects and closes a recovered session without a durable provider identity", async () => {
    let closed = false;
    class MissingRecoveredIdentitySession extends FakeHarnessSession {
      override ids() {
        return {
          driverSessionId: "driver-missing-recovered-provider",
          providerSessionId: null,
        };
      }

      override async close() {
        closed = true;
      }
    }
    const incompleteDriver: HarnessDriver = {
      ...driver,
      async recoverSession() {
        return {
          recovered: true,
          session: new MissingRecoveredIdentitySession(),
        };
      },
    };
    const backend = new HarnessDriverBackend(incompleteDriver);

    await expect(backend.recoverSession({
      backendKind: "runner",
      driverKind: "fake",
      sessionId: "driver-1",
      providerSessionId: "provider-1",
      identity: {
        runId: "run-recover-incomplete",
        sessionId: "session-recover-incomplete",
        companyId: "company-1",
        issueId: "issue-1",
        agentId: "agent-1",
      },
      cursor: "0",
    }, {
      signal: new AbortController().signal,
    })).rejects.toThrow(
      "provider_initialize_protocol_error: provider=fake stage=session.recover missing durable provider session identity",
    );
    expect(closed).toBe(true);
  });

  it("normalizes harness events, result, terminal, and snapshot", async () => {
    const backend = new HarnessDriverBackend(driver);
    const session = await backend.openSession({
      identity: { runId: "run-1", sessionId: "session-1", companyId: "company-1", issueId: "issue-1", agentId: "agent-1" },
      workingDirectory: "/workspace",
    });
    const events: PrpEvent[] = [];
    for await (const event of session.events()) events.push(event);
    expect(events).toHaveLength(2);
    await expect(session.result()).resolves.toMatchObject({ result, turnId: "turn-1", terminal: { runTerminalState: "succeeded" } });
    await expect(session.snapshot()).resolves.toMatchObject({
      driverKind: "fake",
      sessionId: "driver-1",
      providerSessionId: "provider-1",
      providerIdentity,
      providerRecoveryPolicy: "allow_replacement_after_governed_wait",
    });
  });

  it("passes the persisted harness driver kind through recovery", async () => {
    let recoveredDriverKind: string | null = null;
    let recoveredProviderIdentity: PersistedHarnessSession["providerIdentity"];
    let recoveredDispositionAllowance: boolean | undefined;
    const recoveryDriver: HarnessDriver = {
      ...driver,
      async recoverSession(snapshot) {
        recoveredDriverKind = snapshot.driverKind;
        recoveredProviderIdentity = snapshot.providerIdentity;
        recoveredDispositionAllowance =
          snapshot.dispositionOnlyRecoveryConsumed;
        return { recovered: true, session: new FakeHarnessSession() };
      },
    };
    const backend = new HarnessDriverBackend(recoveryDriver);
    const recovery = await backend.recoverSession({
      backendKind: "runner",
      driverKind: "fake",
      sessionId: "driver-1",
      providerSessionId: "provider-1",
      providerIdentity,
      providerRecoveryPolicy: "allow_replacement_after_governed_wait",
      dispositionOnlyRecoveryConsumed: true,
      identity: { runId: "run-2", sessionId: "session-1", companyId: "company-1", issueId: "issue-1", agentId: "agent-1" },
    }, {
      signal: new AbortController().signal,
    });
    expect(recovery.recovered).toBe(true);
    expect(recoveredDriverKind).toBe("fake");
    expect(recoveredProviderIdentity).toEqual(providerIdentity);
    expect(recoveredDispositionAllowance).toBe(true);
  });

  it("keeps the runner's closed class of a failed recovery", async () => {
    const commandFailure = Object.defineProperty(new Error("PRP command run.attach failed"), "runnerCommandResult", {
      value: { status: "failed", commandType: "run.attach",
        result: { code: "command_execution_failed", message: "saved launch profile changed",
          classification: PROVIDER_STATE_INCOMPATIBLE } },
      enumerable: false,
    });
    expect(runnerRecoveryFailureClass(commandFailure)).toBe(PROVIDER_STATE_INCOMPATIBLE);
    expect(runnerRecoveryFailureClass(new Error("wrapped", { cause: commandFailure }))).toBe(PROVIDER_STATE_INCOMPATIBLE);
    expect(runnerRecoveryFailureClass(new Error(`text only: ${PROVIDER_STATE_INCOMPATIBLE}`))).toBeUndefined();
    const unclassified = Object.defineProperty(new Error("PRP command run.attach failed"), "runnerCommandResult", {
      value: { status: "failed", result: { code: "command_execution_failed", classification: "other" } },
      enumerable: false,
    });
    expect(runnerRecoveryFailureClass(unclassified)).toBeUndefined();
    for (const classification of [PROVIDER_ATTACH_REFUSED, PROVIDER_SIDE_EFFECT_PENDING]) {
      const refused = Object.defineProperty(new Error("PRP command run.attach failed"), "runnerCommandResult", {
        value: { status: "failed", result: { code: "command_execution_failed", classification } },
        enumerable: false,
      });
      expect(runnerRecoveryFailureClass(new Error("wrapped", { cause: refused }))).toBe(classification);
    }
    const pendingSource = new NativeRunnerSourceReconciliationRequiredError("semantic");
    expect(pendingSource.message).toBe("native_runner_source_semantic_reconciliation_required");
    expect(runnerRecoveryFailureClass(pendingSource)).toBe(PROVIDER_SIDE_EFFECT_PENDING);
    expect(runnerRecoveryFailureClass(new Error("wrapped", { cause: new NativeRunnerSourceReconciliationRequiredError("runtime") })))
      .toBe(PROVIDER_SIDE_EFFECT_PENDING);
    expect(runnerRecoveryFailureClass(new Error("native_runner_source_semantic_reconciliation_required"))).toBeUndefined();

    const backend = new HarnessDriverBackend({
      ...driver,
      recoverSession: async () => ({ recovered: false, reason: String(commandFailure),
        failureClass: runnerRecoveryFailureClass(commandFailure) }),
    });
    await expect(backend.recoverSession({
      backendKind: "runner", driverKind: "fake", sessionId: "driver-1", providerSessionId: "provider-1",
      providerIdentity,
      identity: { runId: "run-2", sessionId: "session-1", companyId: "company-1", issueId: "issue-1", agentId: "agent-1" },
    }, { signal: new AbortController().signal })).resolves.toEqual({
      recovered: false, reason: "Error: PRP command run.attach failed", failureClass: PROVIDER_STATE_INCOMPATIBLE,
    });

    const mismatchError = Object.assign(
      new Error("Plugin-provided Runner execution operation unavailable; reconcile the same task before retrying"),
      {
        data: { schema: "paperclip/environment-task-error-code/v1", errorCode: "runner_revision_mismatch" },
        pluginTaskError: { operation: "prepare", errorCode: "runner_revision_mismatch" },
      },
    );
    const mismatchBackend = new HarnessDriverBackend({
      ...driver,
      recoverSession: async () => {
        const result = { recovered: false, reason: String(mismatchError) };
        Object.defineProperty(result, "cause", { value: mismatchError, enumerable: false });
        return result;
      },
    });
    const forwarded = await mismatchBackend.recoverSession({
      backendKind: "runner", driverKind: "fake", sessionId: "driver-1", providerSessionId: "provider-1",
      providerIdentity,
      identity: { runId: "run-2", sessionId: "session-1", companyId: "company-1", issueId: "issue-1", agentId: "agent-1" },
    }, { signal: new AbortController().signal });
    expect(forwarded).toEqual({ recovered: false, reason: String(mismatchError) });
    expect(forwarded.cause).toBe(mismatchError);
  });

  it("builds a native snapshot from the driver's boundary snapshot only when asked for that sequence", async () => {
    const boundarySnapshot = vi.fn((sourceSeq: number): PersistedHarnessSession | null => sourceSeq !== 7 ? null : {
      driverKind: "fake", driverSessionId: "driver-1", providerSessionId: "provider-1", providerIdentity,
      activeTurnId: null, semanticResult: null, awaitingProviderTurn: true, lastSourceSequence: 7 });
    class BoundarySession extends FakeHarnessSession {
      boundarySnapshot = boundarySnapshot;
      override async snapshot(): Promise<PersistedHarnessSession> {
        return { ...(await super.snapshot()), activeTurnId: "provider-1", lastSourceSequence: 9 };
      }
    }
    const backend = new HarnessDriverBackend({ ...driver, async openSession() { return new BoundarySession(); } });
    const session = await backend.openSession({ identity: {
      runId: "run-boundary", sessionId: "session-1", companyId: "company-1", issueId: "issue-1", agentId: "agent-1",
    } });
    const signal = new AbortController().signal;
    await expect(session.snapshot({ signal, sourceSeq: 7 })).resolves.toMatchObject({
      cursor: "7", activeTurnId: null, semanticResult: null, awaitingProviderTurn: true });
    expect(boundarySnapshot).toHaveBeenCalledExactlyOnceWith(7);
    const current = await session.snapshot();
    expect(current).toMatchObject({ cursor: "9", activeTurnId: "provider-1" });
    expect(current).not.toHaveProperty("awaitingProviderTurn");
    expect(boundarySnapshot).toHaveBeenCalledOnce();
    await expect(session.snapshot({ signal, sourceSeq: 8 })).resolves.toMatchObject({ cursor: "9", activeTurnId: "provider-1" });
    expect(boundarySnapshot).toHaveBeenLastCalledWith(8);
  });

  it("preserves a consumed disposition allowance in native snapshots", async () => {
    class ConsumedRecoverySession extends FakeHarnessSession {
      override async snapshot(): Promise<PersistedHarnessSession> {
        return {
          ...(await super.snapshot()),
          dispositionOnlyRecoveryConsumed: true,
        };
      }
    }
    const backend = new HarnessDriverBackend({
      ...driver,
      async openSession() {
        return new ConsumedRecoverySession();
      },
    });
    const session = await backend.openSession({
      identity: {
        runId: "run-consumed-recovery",
        sessionId: "session-1",
        companyId: "company-1",
        issueId: "issue-1",
        agentId: "agent-1",
      },
    });

    await expect(session.snapshot()).resolves.toMatchObject({
      dispositionOnlyRecoveryConsumed: true,
    });
  });

  it("forwards the native bootstrap signal to the harness driver", async () => {
    const controller = new AbortController();
    let receivedSignal: AbortSignal | undefined;
    const backend = new HarnessDriverBackend({
      ...driver,
      async openSession(input) {
        receivedSignal = input.signal;
        return new FakeHarnessSession();
      },
    });

    await backend.openSession({
      identity: { runId: "run-signal", sessionId: "session-signal", companyId: "company-1", issueId: "issue-1", agentId: "agent-1" },
      workingDirectory: "/workspace",
      signal: controller.signal,
    });

    expect(receivedSignal).toBe(controller.signal);
  });

  it("forwards the native recovery signal to the harness driver", async () => {
    const controller = new AbortController();
    let receivedSignal: AbortSignal | undefined;
    const backend = new HarnessDriverBackend({
      ...driver,
      async recoverSession(_snapshot, options) {
        receivedSignal = options.signal;
        return { recovered: true, session: new FakeHarnessSession() };
      },
    });

    const recovery = await backend.recoverSession({
      backendKind: "runner",
      driverKind: "fake",
      sessionId: "driver-1",
      providerSessionId: "provider-1",
      providerIdentity,
      identity: { runId: "run-recover-signal", sessionId: "session-1", companyId: "company-1", issueId: "issue-1", agentId: "agent-1" },
    }, {
      signal: controller.signal,
    });

    expect(recovery.recovered).toBe(true);
    expect(receivedSignal).toBe(controller.signal);
  });

  it.each(["result", "missing", "turn", "terminal", "normalized", "transient"] as const)("verifies settled replay evidence (%s)", async (change) => {
    const normalizedSummary = "Backend adapter completed with [REDACTED] output.";
    const saved = {
      backendKind: "runner" as const,
      driverKind: "fake", sessionId: "driver-1", providerSessionId: "provider-1",
      identity: { runId: "run-1", sessionId: "session-1", companyId: "company-1", issueId: "issue-1", agentId: "agent-1" },
      activeTurnId: null, semanticResult: { ...result, summary: normalizedSummary },
      terminal: { schema: "paperclip.prp.terminal.v1", turnTerminalState: "completed",
        runTerminalState: "succeeded", reportedWorkDisposition: "done" } as const,
      terminalTurns: [{ turnId: "turn-1", fingerprint: "terminal-1" }],
    };
    class ReplayedSession extends FakeHarnessSession {
      readonly replaysSettledResult = true;
      private failed = false;
      override async snapshot(): Promise<PersistedHarnessSession> {
        if (change === "transient" && !this.failed) {
          this.failed = true;
          throw new Error("snapshot unavailable");
        }
        return {
          ...await super.snapshot(), activeTurnId: null,
          semanticResult: change === "missing" ? null : {
            turnId: change === "turn" ? "turn-2" : "turn-1", fingerprint: "result",
            result: change === "result" ? { ...result, summary: "Another reply" } : result,
          },
          terminalTurns: [{ turnId: "turn-1", fingerprint: change === "terminal" ? "terminal-2" : "terminal-1" }],
        };
      }
    }
    const backend = new HarnessDriverBackend({
      ...driver, async recoverSession() { return { recovered: true, session: new ReplayedSession() }; },
    });
    const { session } = await backend.recoverSession(saved, {
      signal: new AbortController().signal,
      normalizeReplayPayload: payload => payload.summary === result.summary
        ? { ...payload, summary: normalizedSummary } : payload,
    });
    try {
      const recovery = session!.recoverySnapshot!(saved);
      if (change === "normalized") {
        await expect(recovery).resolves.toMatchObject({ settledResultTurnId: "turn-1" });
      } else if (change === "transient") {
        await expect(recovery).rejects.toThrow("snapshot unavailable");
        await expect(session!.recoverySnapshot!(saved)).resolves.toMatchObject({ settledResultTurnId: "turn-1" });
      } else {
        await expect(recovery).rejects.toMatchObject({
          code: "native_event_replay_conflict", recovery: "operator_required",
        });
        await expect(session!.snapshot()).rejects.toMatchObject({ code: "native_event_replay_conflict" });
        await expect(session!.result()).rejects.toMatchObject({ code: "native_event_replay_conflict" });
      }
    } finally {
      await session!.close({ reason: "test cleanup" });
    }
  });

  it("does not resurrect a settled turn across repeated backend recovery", async () => {
    const terminal: PrpTerminalState = {
      schema: "paperclip.prp.terminal.v1",
      turnTerminalState: "completed",
      runTerminalState: "succeeded",
      reportedWorkDisposition: "done",
    };
    const recoveredSnapshots: PersistedHarnessSession[] = [];

    class SettledRecoveredSession extends FakeHarnessSession {
      readonly #snapshot: PersistedHarnessSession;

      constructor(snapshot: PersistedHarnessSession) {
        super();
        this.#snapshot = structuredClone(snapshot);
      }

      override async *events() {
        // Model the deterministic driver's recovery rule: only an active turn
        // produces a reconstructed result/terminal sequence.
        if (this.#snapshot.activeTurnId === null || this.#snapshot.activeTurnId === undefined) return;
        yield prpEvent(3, "run.result.proposed", result);
        yield prpEvent(4, "turn.completed", { status: "completed" });
        yield prpEvent(5, "run.terminal", terminal);
      }

      override async snapshot(): Promise<PersistedHarnessSession> {
        return structuredClone(this.#snapshot);
      }
    }

    const recoveryDriver: HarnessDriver = {
      ...driver,
      async recoverSession(snapshot) {
        recoveredSnapshots.push(structuredClone(snapshot));
        return { recovered: true, session: new SettledRecoveredSession(snapshot) };
      },
    };
    const backend = new HarnessDriverBackend(recoveryDriver);
    const settledSnapshot = {
      backendKind: "runner" as const,
      driverKind: "fake",
      sessionId: "driver-1",
      providerSessionId: "provider-1",
      identity: {
        runId: "run-1",
        sessionId: "session-1",
        companyId: "company-1",
        issueId: "issue-1",
        agentId: "agent-1",
      },
      cursor: "2",
      semanticResult: result,
      terminal,
      activeTurnId: null,
      terminalTurns: [{ turnId: "turn-1", fingerprint: "terminal-1" }],
    };

    const firstRecovery = await backend.recoverSession(settledSnapshot, {
      signal: new AbortController().signal,
    });
    expect(firstRecovery.recovered).toBe(true);
    const firstSession = firstRecovery.session!;
    const firstRecoveredSnapshot = await firstSession.snapshot();
    await expect(firstSession.recoverySnapshot!(settledSnapshot)).resolves.toEqual({
      checkpoint: firstRecoveredSnapshot, settledResultTurnId: null,
    });
    expect(firstRecoveredSnapshot).toMatchObject({
      activeTurnId: null,
      semanticResult: result,
      terminal,
    });
    await expect(firstSession.result()).resolves.toEqual({
      result,
      terminal,
      turnId: "turn-1",
    });

    const secondRecovery = await backend.recoverSession(firstRecoveredSnapshot, {
      signal: new AbortController().signal,
    });
    expect(secondRecovery.recovered).toBe(true);
    const secondSession = secondRecovery.session!;
    await expect(secondSession.snapshot()).resolves.toMatchObject({
      activeTurnId: null,
      semanticResult: result,
      terminal,
    });
    const replayedEvents: PrpEvent[] = [];
    for await (const event of secondSession.events()) replayedEvents.push(event);
    expect(replayedEvents.filter((event) =>
      event.eventType === "run.result.proposed" || event.eventType === "run.terminal"
    )).toEqual([]);
    expect(recoveredSnapshots.map((snapshot) => snapshot.activeTurnId)).toEqual([null, null]);

    await secondSession.close({ reason: "double recovery complete" });
    await firstSession.close({ reason: "first recovery complete" });
  });

  it("allows only the run id to change when a harness session is attached", async () => {
    const attachedRunIds: string[] = [];
    const grants: unknown[] = [];
    class AttachableHarnessSession extends FakeHarnessSession {
      async attachRun(input: { runId: string; currentRunGrant?: { runtimeContext: null; instructions: string } }) {
        attachedRunIds.push(input.runId);
        grants.push(input.currentRunGrant);
      }
    }
    const backend = new HarnessDriverBackend({
      ...driver,
      async openSession() { return new AttachableHarnessSession(); },
    });
    const originalIdentity = {
      runId: "run-1",
      sessionId: "session-1",
      companyId: "company-1",
      issueId: "issue-1",
      agentId: "agent-1",
    };
    const session = await backend.openSession({
      identity: originalIdentity,
      workingDirectory: "/workspace",
    });

    for (const identity of [
      { ...originalIdentity, runId: "run-forged-company", companyId: "company-2" },
      { ...originalIdentity, runId: "run-forged-issue", issueId: "issue-2" },
      { ...originalIdentity, runId: "run-forged-agent", agentId: "agent-2" },
      { ...originalIdentity, runId: "run-forged-session", sessionId: "session-2" },
    ]) {
      await expect(session.attachRun?.({ identity })).rejects.toThrow(
        "native_session_attach_binding_mismatch",
      );
      expect(session.identity()).toEqual(originalIdentity);
    }
    expect(attachedRunIds).toEqual([]);

    await expect(session.attachRun?.({
      identity: { ...originalIdentity, runId: "run-2" },
      currentRunGrant: { runtimeContext: null, instructions: "Current registered instructions." },
    })).resolves.toBeUndefined();
    expect(attachedRunIds).toEqual(["run-2"]);
    expect(grants).toEqual([{ runtimeContext: null, instructions: "Current registered instructions." }]);
    expect(session.identity()).toEqual({ ...originalIdentity, runId: "run-2" });
  });

  it.each([undefined, 30_000])("preserves the cancellation terminal bound through open and recovery (%s)", async bound => {
    const harness = new FakeHarnessSession();
    const backend = new HarnessDriverBackend({ ...driver, async openSession() { return harness; }, async recoverSession() { return { recovered: true, session: harness }; } }, undefined, bound);
    const identity = { companyId: "company-1", agentId: "agent-1", issueId: "issue-1", runId: "run-1", sessionId: "session-1" };
    const opened = await backend.openSession({ identity });
    const snapshot = await opened.snapshot({ signal: new AbortController().signal });
    const recovered = await backend.recoverSession(snapshot, { signal: new AbortController().signal });
    expect(recovered.recovered).toBe(true);
    for (const session of [opened, recovered.session!]) {
      const cancellation = session.cancel!({ reason: "durable wait", signal: new AbortController().signal });
      expect(cancellation.terminalDrainTimeoutMs).toBe(bound);
      await cancellation.cleanup;
    }
  });

  it("restores a persisted terminal before the recovered stream is consumed", async () => {
    const recoveryDriver: HarnessDriver = {
      ...driver,
      async recoverSession() {
        return { recovered: true, session: new FakeHarnessSession() };
      },
    };
    const backend = new HarnessDriverBackend(recoveryDriver);
    const terminal = {
      schema: "paperclip.prp.terminal.v1" as const,
      turnTerminalState: "completed" as const,
      runTerminalState: "succeeded" as const,
      reportedWorkDisposition: "done" as const,
    };
    const recovery = await backend.recoverSession({
      backendKind: "runner",
      driverKind: "fake",
      sessionId: "driver-1",
      providerSessionId: "provider-1",
      identity: {
        runId: "run-terminal-recovery",
        sessionId: "session-1",
        companyId: "company-1",
        issueId: "issue-1",
        agentId: "agent-1",
      },
      semanticResult: result,
      terminal,
      activeTurnId: "turn-1",
      terminalTurns: [
        { turnId: "turn-1", fingerprint: "terminal-fingerprint" },
      ],
    }, {
      signal: new AbortController().signal,
    });

    expect(recovery).toMatchObject({ recovered: true });
    await expect(recovery.session!.snapshot()).resolves.toMatchObject({
      semanticResult: result,
      terminal,
    });
    await expect(recovery.session!.result()).resolves.toEqual({
      result,
      terminal,
      turnId: "turn-1",
    });
  });

  async function terminalsAfterEachTurnEnd(turnEnds: Array<Record<string, unknown>>) {
    class TurnEndsSession extends FakeHarnessSession {
      override async *events() {
        for (const [index, payload] of turnEnds.entries()) yield prpEvent(index + 1, "turn.completed", payload);
      }
    }
    const backend = new HarnessDriverBackend({ ...driver, async openSession() { return new TurnEndsSession(); } });
    const session = await backend.openSession({
      identity: { runId: "run-1", sessionId: "session-1", companyId: "company-1", issueId: "issue-1", agentId: "agent-1" },
    });
    const terminals: Array<PrpTerminalState | null> = [];
    for await (const _event of session.events()) terminals.push((await session.snapshot()).terminal ?? null);
    return terminals;
  }

  it("leaves the run terminal open when a turn ends waiting for the provider's own next turn", async () => {
    await expect(terminalsAfterEachTurnEnd([{ status: "completed", awaitingProviderTurn: true }])).resolves.toEqual([null]);
  });

  it("sets the run terminal when a turn ends without waiting for the provider", async () => {
    const [terminal] = await terminalsAfterEachTurnEnd([{ status: "completed" }]);
    expect(terminal).toMatchObject({ turnTerminalState: "completed", runTerminalState: "succeeded" });
  });

  it("sets the run terminal at the first turn end that does not wait for the provider", async () => {
    const [waiting, settled] = await terminalsAfterEachTurnEnd([{ status: "completed", awaitingProviderTurn: true }, { status: "completed" }]);
    expect(waiting).toBeNull();
    expect(settled).toMatchObject({ turnTerminalState: "completed", runTerminalState: "succeeded" });
  });

  it("reconstructs a missing top-level terminal from a completed semantic turn", async () => {
    const recoveryDriver: HarnessDriver = {
      ...driver,
      async recoverSession() {
        return { recovered: true, session: new FakeHarnessSession() };
      },
    };
    const backend = new HarnessDriverBackend(recoveryDriver);
    const semanticFingerprint = canonicalTestJson(result);
    const recovery = await backend.recoverSession({
      backendKind: "runner",
      driverKind: "fake",
      sessionId: "driver-1",
      providerSessionId: "provider-1",
      identity: {
        runId: "run-terminal-inference",
        sessionId: "session-1",
        companyId: "company-1",
        issueId: "issue-1",
        agentId: "agent-1",
      },
      semanticResult: result,
      terminal: null,
      activeTurnId: null,
      terminalTurns: [
        {
          turnId: "turn-1",
          fingerprint: JSON.stringify({
            status: "completed",
            semanticResult: semanticFingerprint,
          }),
        },
      ],
    }, {
      signal: new AbortController().signal,
    });

    expect(recovery).toMatchObject({ recovered: true });
    await expect(recovery.session!.result()).resolves.toEqual({
      result,
      terminal: {
        schema: "paperclip.prp.terminal.v1",
        turnTerminalState: "completed",
        runTerminalState: "succeeded",
        reportedWorkDisposition: "done",
      },
      turnId: "turn-1",
    });
  });

  it("does not pair a recovered semantic result with another turn's terminal", async () => {
    let recoveredPersisted: PersistedHarnessSession | null = null;
    class RecoveredHarnessSession extends FakeHarnessSession {
      override async snapshot(): Promise<PersistedHarnessSession> {
        if (recoveredPersisted === null) throw new Error("missing recovered snapshot");
        return structuredClone(recoveredPersisted);
      }
    }
    const recoveryDriver: HarnessDriver = {
      ...driver,
      async recoverSession(snapshot) {
        recoveredPersisted = snapshot;
        return { recovered: true, session: new RecoveredHarnessSession() };
      },
    };
    const backend = new HarnessDriverBackend(recoveryDriver);
    const semanticFingerprint = canonicalTestJson(result);
    const recovery = await backend.recoverSession({
      backendKind: "runner",
      driverKind: "fake",
      sessionId: "driver-1",
      providerSessionId: "provider-1",
      identity: {
        runId: "run-cross-turn-terminal",
        sessionId: "session-1",
        companyId: "company-1",
        issueId: "issue-1",
        agentId: "agent-1",
      },
      semanticResult: result,
      terminal: {
        schema: "paperclip.prp.terminal.v1",
        turnTerminalState: "cancelled",
        runTerminalState: "cancelled",
        reportedWorkDisposition: "yielded",
      },
      activeTurnId: null,
      terminalTurns: [
        {
          turnId: "turn-with-result",
          fingerprint: JSON.stringify({
            status: "completed",
            semanticResult: semanticFingerprint,
          }),
        },
        {
          turnId: "later-cancelled-turn",
          fingerprint: JSON.stringify({ status: "cancelled" }),
        },
      ],
    }, {
      signal: new AbortController().signal,
    });

    expect(recovery).toMatchObject({ recovered: true });
    await expect(recovery.session!.result()).resolves.toEqual({
      result,
      terminal: {
        schema: "paperclip.prp.terminal.v1",
        turnTerminalState: "completed",
        runTerminalState: "succeeded",
        reportedWorkDisposition: "done",
      },
      turnId: "turn-with-result",
    });
  });

  it("rejects oversized terminal history before inspecting the semantic result", async () => {
    const recoverSession = vi.fn(async () => ({
      recovered: true,
      session: new FakeHarnessSession(),
    }));
    const backend = new HarnessDriverBackend({ ...driver, recoverSession });
    const inaccessibleResult = new Proxy(result, {
      ownKeys() {
        throw new Error("semantic result must not be inspected");
      },
    });

    await expect(backend.recoverSession({
      backendKind: "runner",
      driverKind: "fake",
      sessionId: "driver-1",
      providerSessionId: "provider-1",
      identity: {
        runId: "run-oversized-terminals",
        sessionId: "session-1",
        companyId: "company-1",
        issueId: "issue-1",
        agentId: "agent-1",
      },
      semanticResult: inaccessibleResult,
      terminalTurns: Array.from({ length: 4_097 }, (_, index) => ({
        turnId: `turn-${index}`,
        fingerprint: "terminal",
      })),
    }, {
      signal: new AbortController().signal,
    })).resolves.toEqual({
      recovered: false,
      reason: "persisted harness terminal history exceeds its recovery limit",
    });
    expect(recoverSession).not.toHaveBeenCalled();
  });

  it("rejects an oversized semantic result before canonicalization", async () => {
    const recoverSession = vi.fn(async () => ({
      recovered: true,
      session: new FakeHarnessSession(),
    }));
    const backend = new HarnessDriverBackend({ ...driver, recoverSession });

    await expect(backend.recoverSession({
      backendKind: "runner",
      driverKind: "fake",
      sessionId: "driver-1",
      providerSessionId: "provider-1",
      identity: {
        runId: "run-oversized-semantic-result",
        sessionId: "session-1",
        companyId: "company-1",
        issueId: "issue-1",
        agentId: "agent-1",
      },
      semanticResult: {
        ...result,
        summary: "x".repeat(8 * 1024 * 1024),
      },
      terminalTurns: [],
    }, {
      signal: new AbortController().signal,
    })).resolves.toEqual({
      recovered: false,
      reason: "persisted harness semantic result exceeds its recovery limit",
    });
    expect(recoverSession).not.toHaveBeenCalled();
  });

  it("delegates native runtime-request resolutions to the harness session", async () => {
    runtimeResolutions.length = 0;
    const backend = new HarnessDriverBackend(driver);
    const session = await backend.openSession({
      identity: {
        runId: "run-1",
        sessionId: "session-1",
        companyId: "company-1",
        issueId: "issue-1",
        agentId: "agent-1",
      },
      workingDirectory: "/workspace",
    });

    await session.resolveRuntimeRequest?.({
      requestId: "permission-1",
      turnId: "turn-1",
      resolution: { action: "accept_for_session" },
    });

    expect(runtimeResolutions).toEqual([
      {
        requestId: "permission-1",
        turnId: "turn-1",
        resolution: { action: "accept_for_session" },
      },
    ]);
  });

  it.each(["typed", "typed-snapshot", "lookalike", "generic"] as const)(
    "only a typed integrity fault forbids pending-input fallback: %s",
    async (kind) => {
      const typed = kind === "typed" || kind === "typed-snapshot";
      const fault = typed
        ? new NativeSessionProtocolIntegrityError(
            "semantic_input_digest_mismatch",
          )
        : kind === "lookalike"
          ? Object.assign(new Error("native_event_replay_conflict"), {
              code: "native_event_replay_conflict",
              reason: "semantic_input_digest_mismatch",
            })
          : new Error("provider transport lost");
      class PendingInputSession extends FakeHarnessSession {
        override async *events() {
          yield prpEvent(1, "runtime_request.created", {
            request: {
              schema: "paperclip.runtime_request.v2",
              requestKind: "runtime",
              requestId: "input-1",
              type: "input",
              status: "pending",
              turnId: "turn-1",
              itemId: "input-1",
              input: {
                schema: "paperclip.question_set.v1",
                questions: [
                  {
                    id: "color",
                    prompt: "Which color?",
                    required: true,
                    answerMode: "text",
                  },
                ],
              },
            },
          });
          throw kind === "typed-snapshot"
            ? new Error("ordinary stream failure")
            : fault;
        }
        override async snapshot(): Promise<PersistedHarnessSession> {
          if (kind === "typed-snapshot") throw fault;
          return super.snapshot();
        }
      }
      const session = await new HarnessDriverBackend({
        ...driver,
        openSession: async () => new PendingInputSession(),
      }).openSession({
        identity: {
          runId: "run-1",
          sessionId: "session-1",
          companyId: "company-1",
          issueId: "issue-1",
          agentId: "agent-1",
        },
        workingDirectory: "/workspace",
      });
      const events: PrpEvent[] = [];
      const consumed = (async () => {
        for await (const event of session.events()) events.push(event);
      })();
      if (typed) {
        await expect(consumed).rejects.toBe(fault);
        expect(events.map((event) => event.eventType)).toEqual([
          "runtime_request.created",
        ]);
        await expect(session.result()).rejects.toBe(fault);
        await expect(session.snapshot()).rejects.toBe(fault);
      } else {
        await consumed;
        expect(events.map((event) => event.eventType)).toEqual([
          "runtime_request.created",
          "runtime_request.expired",
          "turn.failed",
        ]);
      }
      await session.close({ reason: "fixture complete" });
    },
  );

  it("never exposes an earlier terminal result after a later typed integrity fault", async () => {
    const fault = new NativeSessionProtocolIntegrityError(
      "semantic_input_digest_mismatch",
    );
    class TerminalThenIntegrityFailure extends FakeHarnessSession {
      goal = vi.fn(async () => null);
      steer = vi.fn(async () => {});
      override async *events() {
        yield* super.events();
        throw fault;
      }
    }
    const harness = new TerminalThenIntegrityFailure();
    const session = await new HarnessDriverBackend({
      ...driver,
      openSession: async () => harness,
    }).openSession({
      identity: {
        runId: "run-1",
        sessionId: "session-1",
        companyId: "company-1",
        issueId: "issue-1",
        agentId: "agent-1",
      },
      workingDirectory: "/workspace",
    });
    const iterator = session.events()[Symbol.asyncIterator]();
    await iterator.next();
    await iterator.next();
    await expect(iterator.next()).rejects.toBe(fault);
    await expect(session.result()).rejects.toBe(fault);
    await expect(session.snapshot()).rejects.toBe(fault);
    await expect(Promise.resolve().then(() => session.goal!({ action: "get" }))).rejects.toBe(fault);
    await expect(Promise.resolve().then(() => session.steer!({ turnId: "turn-1", message: { role: "user", text: "must not send" } }))).rejects.toBe(fault);
    await expect(Promise.resolve().then(() => session.resolveRuntimeRequest!({ requestId: "request-1", turnId: "turn-1", resolution: { type: "input", answers: [] } as never }))).rejects.toBe(fault);
    expect(harness.goal).not.toHaveBeenCalled();
    expect(harness.steer).not.toHaveBeenCalled();
    await session.close({ reason: "fixture complete" });
  });

  it("expires pending input without converting provider loss into a successful wait", async () => {
    const questionSet = {
      schema: "paperclip.question_set.v1" as const,
      questions: [{ id: "target", prompt: "Which target?", required: true, answerMode: "text" as const }],
    };
    class LostProviderSession extends FakeHarnessSession {
      override async *events() {
        yield prpEvent(1, "runtime_request.created", { request: {
          schema: "paperclip.runtime_request.v2",
          requestKind: "runtime",
          requestId: "input-1",
          type: "input",
          status: "pending",
          prompt: "Which target?",
          input: questionSet,
          turnId: "turn-1",
          itemId: "input-1",
        } });
        throw new Error("provider transport lost");
      }
      override async snapshot(): Promise<PersistedHarnessSession> {
        return { driverKind: "fake", driverSessionId: "driver-1", lastSourceSequence: 1 };
      }
    }
    const backend = new HarnessDriverBackend({ ...driver, async openSession() { return new LostProviderSession(); } });
    const session = await backend.openSession({
      identity: { runId: "run-1", sessionId: "session-1", companyId: "company-1", issueId: "issue-1", agentId: "agent-1" },
      workingDirectory: "/workspace",
    });
    const iterator = session.events()[Symbol.asyncIterator]();
    await expect(iterator.next()).resolves.toMatchObject({ value: { eventType: "runtime_request.created" } });
    await expect(iterator.next()).resolves.toMatchObject({ value: {
      eventType: "runtime_request.expired",
      sourceSeq: 2,
      payload: {
        requestId: "input-1",
        reason: "provider_process_lost",
        replayAllowed: false,
        request: { input: questionSet },
      },
    } });
    await expect(iterator.next()).resolves.toMatchObject({ value: {
      eventType: "turn.failed",
      sourceSeq: 3,
      payload: { reason: "provider_process_lost" },
    } });
    await expect(iterator.next()).resolves.toMatchObject({ done: true });
    await expect(session.snapshot()).resolves.toMatchObject({ terminal: {
      turnTerminalState: "failed", runTerminalState: "failed",
    } });
  });

  it("does not synthesize a fallback after the input was already resolved", async () => {
    class ResolvedThenLostSession extends FakeHarnessSession {
      override async *events() {
        yield prpEvent(1, "runtime_request.created", { request: {
          schema: "paperclip.runtime_request.v2",
          requestKind: "runtime",
          requestId: "input-1",
          type: "input",
          status: "pending",
          prompt: "Which target?",
          input: { schema: "paperclip.question_set.v1", questions: [{ id: "target", prompt: "Which target?", required: true, answerMode: "text" }] },
        } });
        yield prpEvent(2, "runtime_request.resolved", { requestId: "input-1", action: "submit" });
        throw new Error("provider transport lost after resolution");
      }
    }
    const backend = new HarnessDriverBackend({ ...driver, async openSession() { return new ResolvedThenLostSession(); } });
    const session = await backend.openSession({
      identity: { runId: "run-1", sessionId: "session-1", companyId: "company-1", issueId: "issue-1", agentId: "agent-1" },
      workingDirectory: "/workspace",
    });
    const iterator = session.events()[Symbol.asyncIterator]();
    await iterator.next();
    await iterator.next();
    await expect(iterator.next()).rejects.toThrow("provider transport lost after resolution");
  });

  it.each([false, true])("retains final usage without accepting late output (journal boundary only: %s)", async journalOnly => {
    class AccountingAfterCancelSession extends FakeHarnessSession {
      async interrupt() {}
      override async *events() {
        yield prpEvent(1, "item.completed", { kind: "agentMessage", text: "late answer" });
        yield prpEvent(2, "item.completed", { kind: "usage", usage: { runDelta: { inputTokens: 7, outputTokens: 3 }, runDeltaComplete: true } });
        yield prpEvent(3, "turn.completed", { status: "completed" });
      }
    }
    const backend = new HarnessDriverBackend({ ...driver, async openSession() { return new AccountingAfterCancelSession(); } });
    const session = await backend.openSession({
      identity: { runId: "run-1", sessionId: "session-1", companyId: "company-1", issueId: "issue-1", agentId: "agent-1" }, workingDirectory: "/workspace",
    });
    if (journalOnly) session.revokeTurnPublication!();
    else await cancelSession(session, { reason: "durable governed wait", signal: new AbortController().signal }).cleanup;
    const events = [];
    for await (const event of session.events()) events.push(event);
    expect(events.filter(event => event.payload.kind === "agentMessage")).toHaveLength(0);
    expect(events.find(event => event.payload.kind === "usage")?.payload.usage).toMatchObject({ runDelta: { inputTokens: 7, outputTokens: 3 } });
    expect(events.some(event => event.eventType === "turn.cancelled")).toBe(true);
  });

  it("does not start provider work when Stop arrives before the first turn", async () => {
    const provider = new FakeHarnessSession();
    const start = vi.spyOn(provider, "startTurn");
    const backend = new HarnessDriverBackend({ ...driver, async openSession() { return provider; } });
    const session = await backend.openSession({
      identity: { runId: "run-1", sessionId: "session-1", companyId: "company-1", issueId: "issue-1", agentId: "agent-1" },
      workingDirectory: "/workspace",
    });
    await cancelSession(session, { reason: "user stop during startup", signal: new AbortController().signal }).cleanup;
    await expect(session.startTurn({ message: { role: "user", text: "cancelled work" } }))
      .rejects.toThrow("native_session_cancelled");
    expect(start).not.toHaveBeenCalled();
  });

  it("preserves a failed provider terminal after Stop instead of waiting for timeout", async () => {
    class FailedAfterStop extends FakeHarnessSession {
      override async *events() {
        yield prpEvent(1, "item.delta", { text: "before stop" });
        yield prpEvent(2, "item.delta", { text: "suppressed after stop" });
        yield prpEvent(3, "runtime_request.cancelled", { requestId: "permission-1", turnId: "turn-1" });
        yield prpEvent(4, "turn.failed", { status: "failed" });
      }
      async interrupt() {}
    }
    const backend = new HarnessDriverBackend({ ...driver, async openSession() { return new FailedAfterStop(); } });
    const session = await backend.openSession({
      identity: { runId: "run-1", sessionId: "session-1", companyId: "company-1", issueId: "issue-1", agentId: "agent-1" },
      workingDirectory: "/workspace",
    });
    const iterator = session.events()[Symbol.asyncIterator]();
    await iterator.next();
    await cancelSession(session, { reason: "operator stop", signal: new AbortController().signal }).cleanup;
    await expect(iterator.next()).resolves.toMatchObject({ value: { eventType: "runtime_request.cancelled", sourceSeq: 3 } });
    await expect(iterator.next()).resolves.toMatchObject({ value: { eventType: "turn.failed", sourceSeq: 4 } });
    await expect(iterator.next()).resolves.toMatchObject({ done: true });
  });

  it("settles Stop after provider completion but before its queued terminal is consumed", async () => {
    class CompletedBeforeStop extends FakeHarnessSession {
      override async *events() {
        yield prpEvent(1, "item.delta", { text: "before stop" });
        yield prpEvent(2, "turn.completed", { status: "completed" });
        yield prpEvent(3, "run.terminal", {
          schema: "paperclip.prp.terminal.v1", turnTerminalState: "completed",
          runTerminalState: "succeeded", reportedWorkDisposition: "done",
        });
      }
      async interrupt() { throw new Error("no active provider turn"); }
    }
    const backend = new HarnessDriverBackend({ ...driver, async openSession() { return new CompletedBeforeStop(); } });
    const session = await backend.openSession({
      identity: { runId: "run-1", sessionId: "session-1", companyId: "company-1", issueId: "issue-1", agentId: "agent-1" },
      workingDirectory: "/workspace",
    });
    const iterator = session.events()[Symbol.asyncIterator]();
    await iterator.next();
    await expect(cancelSession(session, { reason: "operator stop", signal: new AbortController().signal }).cleanup).rejects.toThrow("no active provider turn");
    await expect(iterator.next()).resolves.toMatchObject({ value: { eventType: "turn.cancelled", sourceSeq: 2,
      payload: { status: "cancelled", providerTerminalState: "completed", reason: "cancelled_after_provider_completed" } } });
    await expect(iterator.next()).resolves.toMatchObject({ value: { eventType: "run.terminal", sourceSeq: 3,
      payload: { turnTerminalState: "cancelled", runTerminalState: "cancelled", reportedWorkDisposition: "yielded" } } });
    await expect(iterator.next()).resolves.toMatchObject({ done: true });
    await expect(session.result()).resolves.toBeNull();
    await expect(session.snapshot()).resolves.toMatchObject({ terminal: { runTerminalState: "cancelled" } });
  });

  it.each([
    { title: "a Stop", stop: true, terminal: { turnTerminalState: "cancelled", runTerminalState: "cancelled", reportedWorkDisposition: "yielded" } },
    { title: "anything else", stop: false, terminal: null },
  ])("records how a wait for the provider's own next turn ended when $title ends it", async ({ stop, terminal }) => {
    let end!: () => void;
    const ended = new Promise<void>(resolve => { end = resolve; });
    class WaitingSession extends FakeHarnessSession {
      override async *events() {
        yield prpEvent(1, "turn.completed", { status: "completed", awaitingProviderTurn: true });
        await ended;
        yield prpEvent(2, "item.completed", { kind: "interrupt_acknowledgement", status: "provider_turn_wait_ended" });
      }
      async interrupt() { end(); }
      override async snapshot(): Promise<PersistedHarnessSession> {
        return { ...(await super.snapshot()), semanticResult: null, activeTurnId: null, awaitingProviderTurn: true };
      }
    }
    const backend = new HarnessDriverBackend({ ...driver, async openSession() { return new WaitingSession(); } });
    const session = await backend.openSession({
      identity: { runId: "run-1", sessionId: "session-1", companyId: "company-1", issueId: "issue-1", agentId: "agent-1" },
      workingDirectory: "/workspace",
    });
    const iterator = session.events()[Symbol.asyncIterator]();
    await iterator.next();
    await expect(session.snapshot()).resolves.toMatchObject({ terminal: null, awaitingProviderTurn: true });
    if (stop) await cancelSession(session, { reason: "operator stop", signal: new AbortController().signal }).cleanup;
    else end();
    await expect(iterator.next()).resolves.toMatchObject({ value: { eventType: "item.completed", sourceSeq: 2 } });
    const saved = await session.snapshot();
    if (terminal) expect(saved.terminal).toMatchObject(terminal);
    else expect(saved.terminal).toBeNull();
    expect(saved.awaitingProviderTurn).toBeUndefined();
    await expect(session.result()).resolves.toBeNull();
  });

  it("re-enables awaitingProviderTurn on a later turn after an earlier wait ended", async () => {
    class MultiTurnWaitingSession extends FakeHarnessSession {
      override async *events() {
        yield prpEvent(1, "turn.completed", { status: "completed", awaitingProviderTurn: true });
        yield prpEvent(2, "item.completed", { kind: "interrupt_acknowledgement", status: "provider_turn_wait_ended" });
        yield prpEvent(3, "turn.started", { status: "inProgress" });
        yield prpEvent(4, "turn.completed", { status: "completed", awaitingProviderTurn: true });
      }
      override async snapshot(): Promise<PersistedHarnessSession> {
        return { ...(await super.snapshot()), semanticResult: null, activeTurnId: null, awaitingProviderTurn: true };
      }
    }
    const backend = new HarnessDriverBackend({ ...driver, async openSession() { return new MultiTurnWaitingSession(); } });
    const session = await backend.openSession({
      identity: { runId: "run-1", sessionId: "session-1", companyId: "company-1", issueId: "issue-1", agentId: "agent-1" },
      workingDirectory: "/workspace",
    });
    const iterator = session.events()[Symbol.asyncIterator]();
    await iterator.next();
    await expect(session.snapshot()).resolves.toMatchObject({ awaitingProviderTurn: true });
    await iterator.next();
    expect((await session.snapshot()).awaitingProviderTurn).toBeUndefined();
    await iterator.next();
    await iterator.next();
    await expect(session.snapshot()).resolves.toMatchObject({ awaitingProviderTurn: true });
  });

  it("does not synthesize a fallback after explicit run cancellation", async () => {
    class CancelledProviderSession extends FakeHarnessSession {
      override async *events() {
        yield prpEvent(1, "runtime_request.created", { request: {
          schema: "paperclip.runtime_request.v2",
          requestKind: "runtime",
          requestId: "input-1",
          type: "input",
          status: "pending",
          prompt: "Which target?",
          input: { schema: "paperclip.question_set.v1", questions: [{ id: "target", prompt: "Which target?", required: true, answerMode: "text" }] },
        } });
        throw new Error("provider stopped after cancellation");
      }
      async interrupt() {}
    }
    const backend = new HarnessDriverBackend({ ...driver, async openSession() { return new CancelledProviderSession(); } });
    const session = await backend.openSession({
      identity: { runId: "run-1", sessionId: "session-1", companyId: "company-1", issueId: "issue-1", agentId: "agent-1" },
      workingDirectory: "/workspace",
    });
    const iterator = session.events()[Symbol.asyncIterator]();
    await expect(iterator.next()).resolves.toMatchObject({ value: { eventType: "runtime_request.created" } });
    await cancelSession(session, {
      reason: "operator cancelled the run",
      signal: new AbortController().signal,
    }).cleanup;
    await expect(iterator.next()).rejects.toThrow("provider stopped after cancellation");
  });
});

function canonicalTestJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalTestJson).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalTestJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}
