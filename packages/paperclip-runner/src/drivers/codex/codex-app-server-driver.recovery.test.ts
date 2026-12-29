import {
  CODEX_BLOCK_RESULT_OUTPUT_SCHEMA,
  CODEX_INVALID_REQUEST,
  CODEX_METHOD_NOT_FOUND,
  CODEX_RESULT_OUTPUT_SCHEMA,
  CodexAppServerDriver,
  CodexRpcError,
  FakeCodexTransport,
  HarnessCapabilityUnavailableError,
  HarnessOperationAlreadyTerminalError,
  HarnessReconciliationError,
  HarnessStaleTurnError,
  WORKSPACE,
  applyPrpEvent,
  collectUntilTerminal,
  createCodexTaskEnvelope,
  createIsolatedCodexAppServerArgs,
  createSessionSnapshotFromMetadata,
  describe,
  envelope,
  expect,
  isSkilllessCodexContext,
  it,
  liveConsoleFixturePath,
  loadLiveConsoleConformanceFixture,
  makeDriver,
  replayPersistedCodexEvents,
  result,
  reverseObjectKeys,
  runCodexCodexTracer,
  traceCompletedProposal,
  validateCodexResultProposal,
  validatePrpEvent,
  vi,
  type CodexAppServerTransport,
  type CodexRpcNotification,
  type CodexRpcServerRequest,
  type CodexServerRequestHandler,
  type CodexTraceInterpretation,
  type HarnessRuntimeRequestResolution,
  type PrpCapabilities,
  type PrpEvent,
  type PrpStructuredRunResult,
} from "./codex-app-server-driver.test-support.js";
import { PROVIDER_STATE_INCOMPATIBLE } from "../../contracts/harness-driver.js";
import { NativeProviderRecoveryDeadlineError, NativeSessionProtocolIntegrityError, nativeRestartInterruptedTurnId } from "../../contracts/native-session-backend.js";
import { canonicalJson, parseProviderIdentity } from "./codex-driver-values.js";

function cursorProviderIdentity(mode: unknown) {
  return {
    kind: "acpx",
    normalizedSessionId: "normalized-cursor-recovery",
    acpxRecordId: "acpx-record-1",
    backendSessionId: "backend-session-1",
    agentSessionId: "agent-session-1",
    profileDigest: `sha256:${"a".repeat(64)}`,
    workspaceDigest: `sha256:${"b".repeat(64)}`,
    requestedModel: "explicit-cursor-model",
    effectiveModel: "explicit-cursor-model",
    permissionMode: "approve-all",
    ...(mode === undefined ? {} : { mode }),
    providerLifetimeFenceCandidates: [60_001, 60_002, 60_003],
  };
}

describe("Codex app-server Codex driver", () => {
  it("keeps one disposition request after a restart continuation completes without a result", async () => {
    const transport = new FakeCodexTransport();
    const session = await makeDriver([transport]).openSession({
      runId: "run-resultless-continuation", normalizedSessionId: "session-resultless-continuation", workingDirectory: WORKSPACE,
    });
    const lost = { code: "provider_turn_lost_on_restore", recoverable: true };
    await session.startTurn({ message: { role: "user", text: "Finish the request." } });
    transport.push("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "failed", error: lost, items: [] } });
    await collectUntilTerminal(session.events());
    transport.turnStartResponse = Promise.resolve({ turn: { id: "turn-2", status: "inProgress", items: [] } });
    await session.startTurn({ message: { role: "user", text: "Continue." }, continuation: true });
    // The provider ends the continuation without paperclip_finish, for
    // example while it says it will wait for a background command.
    transport.push("turn/completed", { threadId: "thread-1", turn: { id: "turn-2", status: "completed", items: [] } });
    await collectUntilTerminal(session.events());
    const afterContinuation = await session.snapshot();
    // The continuation borrowed the one-shot marker for crash adoption; it was
    // not the disposition request, so the allowance is still available.
    expect(afterContinuation).toMatchObject({ activeTurnId: null, semanticResult: null,
      dispositionOnlyRecoveryConsumed: false, dispositionOnlyRecoveryTurnId: null });
    expect(nativeRestartInterruptedTurnId({ ...afterContinuation, semanticResult: null })).toBeNull();
    transport.turnStartResponse = Promise.resolve({ turn: { id: "turn-3", status: "inProgress", items: [] } });
    await expect(session.startTurn({ message: { role: "user", text: "Report the disposition." } }))
      .resolves.toMatchObject({ turnId: "turn-3" });
    expect(await session.snapshot()).toMatchObject({ dispositionOnlyRecoveryConsumed: true, dispositionOnlyRecoveryTurnId: "turn-3" });
    // The disposition request itself is the bound: a resultless answer to it
    // does not re-arm another request.
    transport.push("turn/completed", { threadId: "thread-1", turn: { id: "turn-3", status: "completed", items: [] } });
    await collectUntilTerminal(session.events());
    expect(await session.snapshot()).toMatchObject({ dispositionOnlyRecoveryConsumed: true, dispositionOnlyRecoveryTurnId: "turn-3" });
    await expect(session.startTurn({ message: { role: "user", text: "Again." } })).rejects.toThrow();
    await session.close({ reason: "fixture complete" });
  });

  it("offers another restart continuation when a later restart loses the continuation turn itself", async () => {
    const transport = new FakeCodexTransport();
    const session = await makeDriver([transport]).openSession({
      runId: "run-two-restarts", normalizedSessionId: "session-two-restarts", workingDirectory: WORKSPACE,
    });
    const lost = { code: "provider_turn_lost_on_restore", recoverable: true };
    await session.startTurn({ message: { role: "user", text: "Finish the request." } });
    transport.push("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "failed", error: lost, items: [] } });
    await collectUntilTerminal(session.events());
    expect(nativeRestartInterruptedTurnId({ ...await session.snapshot(), semanticResult: null })).toBe("turn-1");
    // The first restart's continuation is accepted, then a second restart
    // loses it before any result.
    transport.turnStartResponse = Promise.resolve({ turn: { id: "turn-2", status: "inProgress", items: [] } });
    await session.startTurn({ message: { role: "user", text: "Continue." }, continuation: true });
    transport.push("turn/completed", { threadId: "thread-1", turn: { id: "turn-2", status: "failed", error: lost, items: [] } });
    await collectUntilTerminal(session.events());
    const snapshot = await session.snapshot();
    // The lost continuation re-arms the marker exactly like the first loss.
    expect(snapshot.dispositionOnlyRecoveryConsumed).toBe(false);
    expect(nativeRestartInterruptedTurnId({ ...snapshot, semanticResult: null })).toBe("turn-2");
    // A consumed marker still means the allowance is used.
    expect(nativeRestartInterruptedTurnId({ ...snapshot, semanticResult: null, dispositionOnlyRecoveryConsumed: true })).toBeNull();
    await session.close({ reason: "fixture complete" });
  });

  it("re-arms the continuation when recovery finds the checkpointed continuation turn lost", async () => {
    // Controller lost during the first continuation: the checkpoint names the
    // continuation as the active turn and as the consumed marker's turn.
    const lost = { code: "provider_turn_lost_on_restore", recoverable: true };
    const first = new FakeCodexTransport();
    const second = new FakeCodexTransport();
    const driver = makeDriver([first, second]);
    const original = await driver.openSession({
      runId: "run-lost-continuation", normalizedSessionId: "session-lost-continuation", workingDirectory: WORKSPACE,
    });
    await original.startTurn({ message: { role: "user", text: "Finish the request." } });
    first.push("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "failed", error: lost, items: [] } });
    await collectUntilTerminal(original.events());
    first.turnStartResponse = Promise.resolve({ turn: { id: "turn-2", status: "inProgress", items: [] } });
    await original.startTurn({ message: { role: "user", text: "Continue." }, continuation: true });
    const checkpoint = await original.snapshot();
    expect(checkpoint).toMatchObject({ activeTurnId: "turn-2", dispositionOnlyRecoveryConsumed: true,
      dispositionOnlyRecoveryTurnId: "turn-2" });
    await original.close({ reason: "controller lost during the continuation" });
    second.readResponse = { thread: { id: "thread-1", sessionId: "provider-session-1", cwd: WORKSPACE, turns: [
      { id: "turn-1", status: "failed", error: lost, items: [] },
      { id: "turn-2", status: "failed", error: lost, items: [] },
    ] } };
    const recovery = await driver.recoverSession!(checkpoint);
    expect(recovery).toMatchObject({ recovered: true });
    const recovered = recovery.session!;
    const restored = await recovered.snapshot();
    expect(restored.dispositionOnlyRecoveryConsumed).toBe(false);
    expect(nativeRestartInterruptedTurnId({ ...restored, semanticResult: null })).toBe("turn-2");
    second.turnStartResponse = Promise.resolve({ turn: { id: "turn-3", status: "inProgress", items: [] } });
    await expect(recovered.startTurn({ message: { role: "user", text: "Continue." }, continuation: true }))
      .resolves.toMatchObject({ turnId: "turn-3" });
    await recovered.close({ reason: "fixture complete" });
  });

  it.each(["agent", "plan", "ask"])("retains native Cursor %s mode through checkpoint and recovery", async (mode) => {
    const identity = cursorProviderIdentity(mode);
    const first = new FakeCodexTransport("thread-1", "provider-session-1", identity);
    const second = new FakeCodexTransport("thread-1", "provider-session-1", identity);
    const driver = makeDriver([first, second]);
    const original = await driver.openSession({
      runId: "run-cursor-recovery", normalizedSessionId: "normalized-cursor-recovery", workingDirectory: WORKSPACE,
    });
    const snapshot = await original.snapshot();
    expect(snapshot.providerIdentity).toEqual(identity);
    await original.close({ reason: "controller disconnected" });

    const recovery = await driver.recoverSession(snapshot);
    expect(recovery.recovered).toBe(true);
    expect((await recovery.session!.snapshot()).providerIdentity).toEqual(identity);
    await recovery.session!.close({ reason: "test complete" });
  });

  it.each([undefined, "agent", "ask"])("refuses recovery when native Cursor plan mode becomes %s", async (changedMode) => {
    const first = new FakeCodexTransport("thread-1", "provider-session-1", cursorProviderIdentity("plan"));
    const second = new FakeCodexTransport("thread-1", "provider-session-1", cursorProviderIdentity(changedMode));
    const driver = makeDriver([first, second]);
    const original = await driver.openSession({
      runId: "run-cursor-recovery", normalizedSessionId: "normalized-cursor-recovery", workingDirectory: WORKSPACE,
    });
    const snapshot = await original.snapshot();
    await original.close({ reason: "controller disconnected" });

    await expect(driver.recoverSession(snapshot)).resolves.toEqual({
      recovered: false,
      reason: "provider resumed with a different tagged session identity",
      failureClass: PROVIDER_STATE_INCOMPATIBLE,
    });
    expect(second.calls.some((call) => call.method === "turn/start")).toBe(false);
  });

  it.each([null, "", 3])("rejects malformed native provider mode %j before opening a session", async (mode) => {
    const transport = new FakeCodexTransport("thread-1", "provider-session-1", cursorProviderIdentity(mode));
    const driver = makeDriver([transport]);
    await expect(driver.openSession({
      runId: "run-cursor-recovery", normalizedSessionId: "normalized-cursor-recovery", workingDirectory: WORKSPACE,
    })).rejects.toThrow("ACPX provider identity contains an invalid provider mode");
    expect(transport.calls.some((call) => call.method === "turn/start")).toBe(false);
  });

  it.each([null, "checkpointed-prior-turn"])("recovers an autonomous goal turn beyond checkpoint %s", async (checkpointTurnId) => {
    const first = new FakeCodexTransport();
    const second = new FakeCodexTransport();
    const driver = makeDriver([first, second]);
    const original = await driver.openSession({
      runId: "run-goal-recovery", normalizedSessionId: "normalized-goal-recovery", workingDirectory: WORKSPACE,
    });
    await original.goal?.({ action: "set", objective: "Continue across a controller crash" });
    const snapshot = await original.snapshot();
    snapshot.activeTurnId = checkpointTurnId;
    second.goalState = structuredClone(first.goalState);
    second.readResponse = { thread: {
      id: "thread-1", sessionId: "provider-session-1", cwd: WORKSPACE,
      turns: [{ id: "autonomous-live-turn", status: "inProgress", items: [] }],
    } };
    await original.close({ reason: "controller lost before goal turn checkpoint" });
    const recovery = await driver.recoverSession?.(snapshot);
    expect(recovery).toMatchObject({ recovered: true });
    const recovered = recovery!.session!;
    expect(await recovered.snapshot()).toMatchObject({ activeTurnId: "autonomous-live-turn" });
    second.push("item/started", {
      threadId: "thread-1", turnId: "autonomous-live-turn", item: { id: "recovered-item", type: "agentMessage", text: "Continuing" },
    });
    const iterator = recovered.events()[Symbol.asyncIterator]();
    let event: PrpEvent | undefined;
    do { event = (await iterator.next()).value; } while (event && event.eventType !== "item.started" && !event.eventType.startsWith("run."));
    expect(event).toMatchObject({ eventType: "item.started", turnId: "autonomous-live-turn" });
    expect(second.calls.some((call) => call.method === "turn/start" || call.method === "thread/goal/set")).toBe(false);
    await recovered.close({ reason: "test complete" });
  });

  it.each([undefined, [{ id: "", status: "inProgress" }], [
    { id: "first", status: "inProgress" }, { id: "second", status: "inProgress" },
  ]])("rejects ambiguous autonomous goal history %j", async (turns) => {
    const first = new FakeCodexTransport();
    const second = new FakeCodexTransport();
    const driver = makeDriver([first, second]);
    const original = await driver.openSession({
      runId: "run-goal-recovery", normalizedSessionId: "normalized-goal-recovery", workingDirectory: WORKSPACE,
    });
    await original.goal?.({ action: "set", objective: "Continue across a controller crash" });
    const snapshot = await original.snapshot();
    second.goalState = structuredClone(first.goalState);
    second.readResponse = { thread: { id: "thread-1", sessionId: "provider-session-1", cwd: WORKSPACE, turns } };
    await original.close({ reason: "controller lost" });
    await expect(driver.recoverSession?.(snapshot)).resolves.toEqual({
      recovered: false, reason: expect.stringMatching(/ambiguous autonomous goal turn history|codex_history_incomplete/),
    });
    expect(second.calls.some((call) => call.method === "turn/start" || call.method === "thread/goal/set")).toBe(false);
  });
  // Staging: a server replacement left the remote Runner alive mid-turn. The
  // new controller reattached, verified the same process, and its recovery
  // read failed with "PRP command session.snapshot timed out". The failure
  // cleanup then killed the live Runner, so the same-run reattachment found
  // the process gone and the in-flight turn was lost.
  describe("a recovery that fails on its way to a live remote Runner", () => {
    async function recoverWith(fail: (method: string) => Promise<never> | null, signal?: AbortSignal) {
      const originalTransport = new FakeCodexTransport();
      const recoveryTransport = new FakeCodexTransport();
      const request = recoveryTransport.request.bind(recoveryTransport);
      vi.spyOn(recoveryTransport, "request").mockImplementation(async (method, params) =>
        fail(method) ?? request(method, params));
      const close = vi.spyOn(recoveryTransport, "close");
      // The runnerd transport's restart detach: no turn stop, no suspend, no signal.
      const detach = vi.fn(async () => {});
      Object.assign(recoveryTransport, { detachControllerForRestart: detach });
      const driver = makeDriver([originalTransport, recoveryTransport]);
      const original = await driver.openSession({
        runId: "run-runner-kept", normalizedSessionId: "session-runner-kept", workingDirectory: WORKSPACE,
      });
      await original.startTurn({ message: { role: "user", text: "Work." } });
      const checkpoint = await original.snapshot();
      await original.close({ reason: "controller detached for restart" });
      const recovery = driver.recoverSession!(checkpoint, { signal: signal ?? new AbortController().signal });
      return { recovery, close, detach, recoveryTransport };
    }
    const rejectRead = (error: Error) => (method: string) => method === "thread/read" ? Promise.reject(error) : null;

    it.each([
      ["the runner snapshot timed out", new Error("provider_transport_failed: PRP command session.snapshot timed out")],
      ["the history read failed behind a snapshot timeout (the staging message)", new HarnessReconciliationError(
        "codex_history_read_failed: thread/turns/list requires supported paginated history; Error: provider_transport_failed: PRP command session.snapshot timed out")],
    ])("detaches and keeps the Runner and its turn when %s", async (_title, error) => {
      const { recovery, close, detach, recoveryTransport } = await recoverWith(rejectRead(error));
      expect(await recovery).toMatchObject({ recovered: false, reason: expect.stringContaining("session.snapshot timed out") });
      expect(detach).toHaveBeenCalledTimes(1);
      expect(close).not.toHaveBeenCalled();
      expect(recoveryTransport.calls.some(call => ["turn/start", "thread/start", "turn/interrupt"].includes(call.method))).toBe(false);
    });

    async function abortHungRead(reason: Error, recoversForStop = false) {
      const controller = new AbortController();
      const { recovery, close, detach, recoveryTransport } = await recoverWith(method => {
        if (method !== "thread/read") return null;
        setTimeout(() => controller.abort(reason), 0);
        return new Promise<never>(() => {});
      }, controller.signal);
      Object.assign(recoveryTransport, { recoversForStop: () => recoversForStop });
      return { outcome: await recovery.then(() => null, (error: unknown) => error), close, detach };
    }

    it("still stops the Runner when a Stop ends a hung read", async () => {
      const { outcome, close, detach } = await abortHungRead(new Error("Stop requested"));
      expect(outcome).toEqual(new Error("Stop requested"));
      expect(detach).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledTimes(1);
      expect(close.mock.calls[0]).toEqual([]);
    });

    it("detaches and keeps the Runner when the provider recovery deadline ends a hung read", async () => {
      const { outcome, close, detach } = await abortHungRead(new NativeProviderRecoveryDeadlineError(900_000));
      expect(outcome).toBeInstanceOf(NativeProviderRecoveryDeadlineError);
      expect(String(outcome)).toContain("native session provider recovery timed out after 900000ms");
      expect(detach).toHaveBeenCalledTimes(1);
      expect(close).not.toHaveBeenCalled();
    });

    it("still stops the Runner when the provider recovery deadline ends a Stop's cleanup recovery", async () => {
      const { outcome, close, detach } = await abortHungRead(new NativeProviderRecoveryDeadlineError(900_000), true);
      expect(outcome).toBeInstanceOf(NativeProviderRecoveryDeadlineError);
      expect(detach).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledTimes(1);
      expect(close.mock.calls[0]).toEqual([]);
    });

    it.each([
      ["a thrown different-session refusal", new HarnessReconciliationError("thread/read returned a different driver session")],
      ["an adopted provider identity mismatch", new Error("native_adopted_provider_identity_mismatch")],
      ["an identity refusal that also timed out", new Error("provider_transport_failed: PRP command session.snapshot timed out; native_adopted_provider_identity_mismatch")],
      ["an unclassified failure", new Error("codex_history_incomplete: thread/turns/list omitted data")],
    ])("still stops the Runner after %s", async (_title, error) => {
      const { recovery, close, detach } = await recoverWith(rejectRead(error));
      expect(await recovery).toMatchObject({ recovered: false });
      expect(detach).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledTimes(1);
      expect(close.mock.calls[0]).toEqual([]);
    });
  });

  it.each([
    "initial-read",
    "reconcile-read",
    "goal-probe",
    "plan-probe",
  ] as const)(
    "rethrows exact recovery integrity failure after cleanup at %s",
    async (stage) => {
      const originalTransport = new FakeCodexTransport();
      const recoveryTransport = new FakeCodexTransport();
      const fault = new NativeSessionProtocolIntegrityError(
        "semantic_input_digest_mismatch",
      );
      const request = recoveryTransport.request.bind(recoveryTransport);
      let reads = 0;
      vi.spyOn(recoveryTransport, "request").mockImplementation(
        async (method, params) => {
          if (method === "thread/read") reads += 1;
          if (
            (stage === "initial-read" && method === "thread/read") ||
            (stage === "reconcile-read" &&
              method === "thread/read" &&
              reads === 2) ||
            (stage === "goal-probe" && method === "thread/goal/get") ||
            (stage === "plan-probe" && method === "collaborationMode/list")
          )
            throw fault;
          return request(method, params);
        },
      );
      const close = vi.spyOn(recoveryTransport, "close");
      // The integrity error remains primary even when required cleanup rejects.
      close.mockRejectedValue(new Error("secondary cleanup failure"));
      const driver = makeDriver(
        [originalTransport, recoveryTransport],
        stage === "plan-probe" ? { requestedCollaborationMode: "plan" } : {},
      );
      const original = await driver.openSession({
        runId: "run-recovery-integrity",
        normalizedSessionId: "session-recovery-integrity",
        workingDirectory: WORKSPACE,
      });
      await original.startTurn({ message: { role: "user", text: "Work." } });
      const checkpoint = await original.snapshot();
      await original.close({ reason: "fixture disconnect" });
      await expect(
        driver.recoverSession!({
          ...checkpoint,
          providerRecoveryPolicy: "allow_replacement_after_resume_failure",
        }),
      ).rejects.toBe(fault);
      expect(close).toHaveBeenCalledTimes(1);
      // An integrity fault still stops the Runner.
      expect(close.mock.calls[0]).toEqual([]);
      expect(
        recoveryTransport.calls.some((call) => call.method === "thread/start"),
      ).toBe(false);
    },
  );

  it.each(["completed", "interrupted", "failed", "cancelled"])(
    "adopts a checkpointed active turn that became %s while disconnected",
    async (status) => {
      const first = new FakeCodexTransport();
      const second = new FakeCodexTransport();
      second.readResponse = {
        thread: {
          id: "thread-1",
          sessionId: "provider-session-1",
          cwd: WORKSPACE,
          turns: [{ id: "turn-1", status, items: [] }],
        },
      };
      const driver = makeDriver([first, second]);
      const original = await driver.openSession({
        runId: "run-disconnected-terminal",
        normalizedSessionId: "normalized-disconnected-terminal",
        workingDirectory: WORKSPACE,
      });
      await original.startTurn({ message: { role: "user", text: "Work." } });
      const checkpoint = await original.snapshot();
      await original.close({ reason: "transport disconnected" });

      const recovery = await driver.recoverSession!(checkpoint);
      expect(recovery.recovered).toBe(true);
      const recovered = recovery.session!;
      expect(await recovered.snapshot()).toMatchObject({
        activeTurnId: null,
        terminalTurns: [{ turnId: "turn-1" }],
      });
      const events = await collectUntilTerminal(recovered.events());
      expect(
        events.filter((event) => event.eventType === `turn.${status}`),
      ).toHaveLength(1);
      expect(second.calls.some((call) => call.method === "turn/start")).toBe(
        false,
      );
      await recovered.close({ reason: "test complete" });
    },
  );

  it.each([undefined, "agent", "plan", "ask"] as const)("persists and verifies the tagged runnerd provider identity including mode %s on recovery", async (mode) => {
    const providerIdentity = {
      kind: "acpx",
      normalizedSessionId: "normalized-tagged-recovery",
      ...(mode === undefined ? {} : { mode }),
      acpxRecordId: "acpx-record-1",
      backendSessionId: "backend-session-1",
      agentSessionId: "agent-session-1",
      profileDigest: `sha256:${"a".repeat(64)}`,
      workspaceDigest: `sha256:${"b".repeat(64)}`,
      requestedModel: "gpt-5.6-sol",
      effectiveModel: "gpt-5.6-sol",
      permissionMode: "approve-all",
      providerLifetimeFenceCandidates: [60_001, 60_002, 60_003],
    };
    const first = new FakeCodexTransport(
      "thread-1",
      "provider-session-1",
      providerIdentity,
    );
    const second = new FakeCodexTransport("thread-1", "provider-session-1", {
      ...providerIdentity,
      backendSessionId: "backend-session-2",
    });
    const driver = makeDriver([first, second]);
    const original = await driver.openSession({
      runId: "run-tagged-recovery",
      normalizedSessionId: "normalized-tagged-recovery",
      workingDirectory: WORKSPACE,
    });
    const snapshot = await original.snapshot();
    expect(snapshot.providerIdentity).toEqual(providerIdentity);
    await original.close({ reason: "transport lost" });

    await expect(driver.recoverSession?.(snapshot)).resolves.toEqual({
      recovered: false,
      reason: "provider resumed with a different tagged session identity",
      failureClass: PROVIDER_STATE_INCOMPATIBLE,
    });
  });

  it.each([
    { grokEffort: "minimal", grokDisableWebSearch: true },
    { grokEffort: "low", grokDisableWebSearch: false },
    { grokEffort: "medium", grokDisableWebSearch: undefined },
    { grokEffort: "high", grokDisableWebSearch: true },
    { grokEffort: "xhigh", grokDisableWebSearch: false },
    { grokEffort: undefined, grokDisableWebSearch: true },
    { grokEffort: undefined, grokDisableWebSearch: false },
  ] as const)(
    "persists and verifies Grok provider identity fields (%j) across checkpoint and recovery",
    async ({ grokEffort, grokDisableWebSearch }) => {
      const providerIdentity = {
        kind: "acpx",
        normalizedSessionId: "normalized-grok-recovery",
        acpxRecordId: "acpx-record-grok-1",
        backendSessionId: "backend-session-grok-1",
        agentSessionId: "agent-session-grok-1",
        profileDigest: `sha256:${"a".repeat(64)}`,
        workspaceDigest: `sha256:${"b".repeat(64)}`,
        requestedModel: "grok-4",
        effectiveModel: "grok-4",
        permissionMode: "approve-all",
        ...(grokEffort === undefined ? {} : { grokEffort }),
        ...(grokDisableWebSearch === undefined ? {} : { grokDisableWebSearch }),
        providerLifetimeFenceCandidates: [60_001, 60_002, 60_003],
      };
      const mismatchedIdentities = [
        ...(grokEffort !== undefined
          ? [
              {
                ...providerIdentity,
                grokEffort: grokEffort === "high" ? "low" : "high",
              },
            ]
          : []),
        ...(grokDisableWebSearch !== undefined
          ? [
              {
                ...providerIdentity,
                grokDisableWebSearch: !grokDisableWebSearch,
              },
            ]
          : []),
      ];
      const first = new FakeCodexTransport(
        "thread-grok-1",
        "provider-session-grok-1",
        providerIdentity,
      );
      const matchingSecond = new FakeCodexTransport(
        "thread-grok-1",
        "provider-session-grok-1",
        providerIdentity,
      );
      const mismatchTransports = mismatchedIdentities.map(
        (identity) =>
          new FakeCodexTransport(
            "thread-grok-1",
            "provider-session-grok-1",
            identity,
          ),
      );
      const driver = makeDriver([first, matchingSecond, ...mismatchTransports]);
      const original = await driver.openSession({
        runId: "run-grok-recovery",
        normalizedSessionId: "normalized-grok-recovery",
        workingDirectory: WORKSPACE,
      });
      const snapshot = await original.snapshot();
      expect(snapshot.providerIdentity).toEqual(providerIdentity);
      expect(canonicalJson(snapshot.providerIdentity)).toBe(
        canonicalJson(providerIdentity),
      );
      await original.close({ reason: "transport lost" });

      const recovered = await driver.recoverSession?.(snapshot, {
        signal: new AbortController().signal,
      });
      expect(recovered?.recovered).toBe(true);
      expect((await recovered!.session!.snapshot()).providerIdentity).toEqual(
        providerIdentity,
      );
      await recovered!.session!.close({ reason: "transport lost again" });

      for (const _mismatch of mismatchedIdentities) {
        await expect(
          driver.recoverSession?.(snapshot, {
            signal: new AbortController().signal,
          }),
        ).resolves.toEqual({
          recovered: false,
          reason: "provider resumed with a different tagged session identity",
          failureClass: PROVIDER_STATE_INCOMPATIBLE,
        });
      }
    },
  );

  it("refuses previous-release Grok checkpoints missing Grok fields as permanently incompatible", async () => {
    const legacySnapshotIdentity = {
      kind: "acpx" as const,
      normalizedSessionId: "normalized-grok-legacy",
      acpxRecordId: "acpx-record-grok-legacy",
      backendSessionId: "backend-session-grok-legacy",
      agentSessionId: "agent-session-grok-legacy",
      profileDigest: `sha256:${"a".repeat(64)}`,
      workspaceDigest: `sha256:${"b".repeat(64)}`,
      requestedModel: "grok-4",
      effectiveModel: "grok-4",
      permissionMode: "approve-all" as const,
      providerLifetimeFenceCandidates: [60_001, 60_002, 60_003] as const,
    };
    const liveIdentityWithGrokFields = {
      ...legacySnapshotIdentity,
      grokEffort: "high" as const,
      grokDisableWebSearch: true,
    };
    const first = new FakeCodexTransport(
      "thread-grok-legacy",
      "provider-session-grok-legacy",
      legacySnapshotIdentity,
    );
    const resumedDriverMismatch = new FakeCodexTransport(
      "thread-grok-legacy",
      "provider-session-grok-legacy",
      liveIdentityWithGrokFields,
    );
    const resumedAdoptedMismatch = new FakeCodexTransport(
      "thread-grok-legacy",
      "provider-session-grok-legacy",
      liveIdentityWithGrokFields,
    );
    resumedAdoptedMismatch.rejectMethods.set(
      "thread/resume",
      new Error(
        "native_adopted_provider_identity_mismatch: session.resumed did not match the exact durable checkpoint (providerIdentity)",
      ),
    );
    const driver = makeDriver([
      first,
      resumedDriverMismatch,
      resumedAdoptedMismatch,
    ]);
    const original = await driver.openSession({
      runId: "run-grok-legacy",
      normalizedSessionId: "normalized-grok-legacy",
      workingDirectory: WORKSPACE,
    });
    const legacySnapshot = await original.snapshot();
    await original.close({ reason: "deploy cutover" });

    await expect(
      driver.recoverSession?.(legacySnapshot, {
        signal: new AbortController().signal,
      }),
    ).resolves.toEqual({
      recovered: false,
      reason: "provider resumed with a different tagged session identity",
      failureClass: PROVIDER_STATE_INCOMPATIBLE,
    });
    await expect(
      driver.recoverSession?.(legacySnapshot, {
        signal: new AbortController().signal,
      }),
    ).resolves.toMatchObject({
      recovered: false,
      failureClass: PROVIDER_STATE_INCOMPATIBLE,
    });
  });

  it("rejects malformed Grok provider identity fields when parsing", () => {
    const base = {
      kind: "acpx",
      normalizedSessionId: "normalized-grok-parse",
      acpxRecordId: "acpx-record-grok-1",
      backendSessionId: "backend-session-grok-1",
      agentSessionId: "agent-session-grok-1",
      profileDigest: `sha256:${"a".repeat(64)}`,
      workspaceDigest: `sha256:${"b".repeat(64)}`,
      requestedModel: "grok-4",
      effectiveModel: "grok-4",
      permissionMode: "approve-all",
      providerLifetimeFenceCandidates: [60_001, 60_002, 60_003],
    };
    expect(
      parseProviderIdentity({
        ...base,
        grokEffort: "high",
        grokDisableWebSearch: false,
      }),
    ).toEqual({
      ...base,
      grokEffort: "high",
      grokDisableWebSearch: false,
    });
    expect(() =>
      parseProviderIdentity({ ...base, grokEffort: "ultra" }),
    ).toThrow("Grok effort");
    expect(() =>
      parseProviderIdentity({ ...base, grokDisableWebSearch: "true" }),
    ).toThrow("Grok web search policy");
    expect(() =>
      parseProviderIdentity({ ...base, grokDisableWebSearch: null }),
    ).toThrow("Grok web search policy");
  });

  it("resumes and reconciles the exact provider thread after transport loss", async () => {
    const first = new FakeCodexTransport();
    const second = new FakeCodexTransport();
    const driver = makeDriver([first, second]);
    const original = await driver.openSession({
      runId: "run-recover",
      normalizedSessionId: "normalized-recover",
      workingDirectory: WORKSPACE,
    });
    await original.startTurn({ message: { role: "user", text: "Work." } });
    const snapshot = await original.snapshot();
    await original.close({ reason: "transport lost" });
    const recovery = await driver.recoverSession?.(snapshot);
    expect(recovery).toMatchObject({ recovered: true });
    expect(recovery?.session?.ids()).toEqual(original.ids());
    expect(await recovery?.session?.reconcile?.()).toMatchObject({
      thread: { id: "thread-1" },
    });
    expect(second.calls.map((call) => call.method)).toEqual([
      "initialize",
      "thread/read",
      "thread/turns/list",
      "thread/resume",
      "thread/goal/get",
      "thread/read",
      "thread/turns/list",
      "thread/read",
      "thread/turns/list",
    ]);
    expect((await recovery?.session?.snapshot())?.activeTurnId).toBe("turn-1");
  });

  describe("a turn accepted for a controller that died before checkpointing it", () => {
    async function recoverAfterLostAcceptance(acceptedTurnId: string | null) {
      const first = new FakeCodexTransport();
      const second = Object.assign(new FakeCodexTransport(), {
        controllerAcceptedTurnId: () => acceptedTurnId,
      });
      second.readResponse = {
        thread: {
          id: "thread-1",
          sessionId: "provider-session-1",
          cwd: WORKSPACE,
          turns: [{ id: "turn-1", status: "inProgress", items: [] }],
        },
      };
      const driver = makeDriver([first, second]);
      const original = await driver.openSession({
        runId: "run-lost-acceptance",
        normalizedSessionId: "normalized-lost-acceptance",
        workingDirectory: WORKSPACE,
      });
      // RC-59: the dying controller checkpointed the resumed session, sent
      // turn/start, and died before checkpointing the accepted turn.
      const snapshot = await original.snapshot();
      expect(snapshot.activeTurnId ?? null).toBeNull();
      await original.close({ reason: "controller restarted" });
      const recovery = await driver.recoverSession!(snapshot);
      expect(recovery).toMatchObject({ recovered: true });
      // The runner releases the turn's start, held until the thread read
      // bound the recovered turn, then the turn's own terminal.
      second.push("turn/started", { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress", items: [] } });
      second.push("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "completed", items: [] } });
      return recovery.session!;
    }

    it("adopts the turn when the runner's durable turn.start result names it", async () => {
      const recovered = await recoverAfterLostAcceptance("turn-1");
      expect((await recovered.snapshot()).activeTurnId).toBe("turn-1");
      const events = await collectUntilTerminal(recovered.events());
      const turnEvents = events.filter(event => event.eventType.startsWith("turn."));
      expect(turnEvents.map(event => [event.eventType, event.turnId])).toEqual([
        ["turn.accepted", "turn-1"],
        ["turn.started", "turn-1"],
        ["turn.completed", "turn-1"],
      ]);
      await expect(recovered.startTurn({ message: { role: "user", text: "Again." } }))
        .rejects.toThrow();
      await recovered.close({ reason: "test complete" });
    });

    it.each([
      ["no accepted turn.start result", null],
      ["a turn.start result for a different turn", "turn-other"],
    ])("still fails closed on a foreign active turn with %s", async (_label, acceptedTurnId) => {
      const recovered = await recoverAfterLostAcceptance(acceptedTurnId);
      expect((await recovered.snapshot()).activeTurnId ?? null).toBeNull();
      await expect(collectUntilTerminal(recovered.events())).resolves.toBeDefined();
      await expect(recovered.startTurn({ message: { role: "user", text: "Work." } }))
        .rejects.toThrow("Provider started an unexpected turn.");
      await recovered.close({ reason: "test complete" });
    });
  });

  describe("a Codex turn that completed while no controller was attached", () => {
    async function recoverCompleted(status: string) {
      const first = new FakeCodexTransport();
      const second = Object.assign(new FakeCodexTransport(), {
        controllerAcceptedTurnId: () => null,
        controllerAcceptedCompletedTurnId: () => "turn-1",
      });
      second.readResponse = { thread: { id: "thread-1", sessionId: "provider-session-1", cwd: WORKSPACE,
        turns: [{ id: "turn-1", status, items: [] }] } };
      const driver = makeDriver([first, second]);
      const original = await driver.openSession({ runId: "run-completed", normalizedSessionId: "normalized-completed", workingDirectory: WORKSPACE });
      const snapshot = await original.snapshot();
      await original.close({ reason: "controller restarted" });
      const recovery = await driver.recoverSession!(snapshot);
      expect(recovery).toMatchObject({ recovered: true });
      second.push("turn/started", { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress", items: [] } });
      second.push("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "completed", items: [] } });
      return recovery.session!;
    }

    it("adopts the accepted turn when provider history shows it completed", async () => {
      const recovered = await recoverCompleted("completed");
      const events = await collectUntilTerminal(recovered.events());
      expect(events.filter(event => event.eventType.startsWith("turn.")).map(event => [event.eventType, event.turnId]))
        .toEqual(expect.arrayContaining([["turn.accepted", "turn-1"], ["turn.completed", "turn-1"]]));
      expect(events.find(event => event.eventType === "session.failed")).toBeUndefined();
      await recovered.close({ reason: "test complete" });
    });

    it("leaves a turn the runner reports lost to the restart continuation", async () => {
      const recovered = await recoverCompleted("failed");
      expect((await recovered.snapshot()).activeTurnId ?? null).toBeNull();
      await recovered.close({ reason: "test complete" });
    });
  });

  it("rejects a recovered provider thread outside the assigned workspace", async () => {
    const first = new FakeCodexTransport();
    const second = new FakeCodexTransport();
    second.readResponse = {
      thread: {
        id: "thread-1",
        sessionId: "provider-session-1",
        cwd: "/tmp",
        turns: [{ id: "turn-1", status: "inProgress", items: [] }],
      },
    };
    const driver = makeDriver([first, second], {
      environment: {
        PATH: "/bin",
        HOME: "/isolated/home",
        CODEX_HOME: "/isolated/codex",
        PAPERCLIP_WORKSPACE_CWD: WORKSPACE,
      },
    });
    const original = await driver.openSession({
      runId: "run-recover-outside-workspace",
      normalizedSessionId: "normalized-recover-outside-workspace",
      workingDirectory: WORKSPACE,
    });
    await original.startTurn({ message: { role: "user", text: "Work." } });
    const snapshot = await original.snapshot();
    await original.close({ reason: "transport lost" });

    await expect(driver.recoverSession?.(snapshot)).resolves.toEqual({
      recovered: false,
      reason: expect.stringContaining(
        "Agent working directory is outside the assigned workspace",
      ),
    });
  });

  it("ignores an old terminal turn when the persisted active turn is still running", async () => {
    const first = new FakeCodexTransport();
    const second = new FakeCodexTransport();
    second.readResponse = {
      thread: {
        id: "thread-1",
        sessionId: "provider-session-1",
        cwd: WORKSPACE,
        turns: [
          { id: "turn-old", status: "completed", items: [] },
          { id: "turn-1", status: "inProgress", items: [] },
        ],
      },
    };
    const driver = makeDriver([first, second]);
    const original = await driver.openSession({
      runId: "run-history",
      normalizedSessionId: "normalized-history",
      workingDirectory: WORKSPACE,
    });
    await original.startTurn({
      message: { role: "user", text: "Keep working." },
    });
    const snapshot = await original.snapshot();
    await original.close({ reason: "transport lost" });

    const recovery = await driver.recoverSession?.(snapshot);
    const recovered = recovery?.session;
    expect(recovered).toBeDefined();
    await recovered!.reconcile?.();
    expect(await recovered!.snapshot()).toMatchObject({
      activeTurnId: "turn-1",
    });
    await recovered!.close({ reason: "test complete" });
    const events: PrpEvent[] = [];
    for await (const event of recovered!.events()) events.push(event);
    expect(events.some((event) => event.eventType === "turn.completed")).toBe(
      false,
    );
  });

  it("preserves proposal idempotency and rejects a changed result after transport loss", async () => {
    const first = new FakeCodexTransport();
    const second = new FakeCodexTransport();
    const driver = makeDriver([first, second]);
    const original = await driver.openSession({
      runId: "run-proposal-loss",
      normalizedSessionId: "normalized-proposal-loss",
      workingDirectory: WORKSPACE,
    });
    await original.startTurn({ message: { role: "user", text: "Complete." } });
    expect(
      await first.invoke({
        id: "call-before-loss",
        method: "item/tool/call",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          callId: "call-before-loss",
          tool: "paperclip_finish",
          arguments: result,
        },
      }),
    ).toMatchObject({ success: true });
    const snapshot = await original.snapshot();
    expect(snapshot.semanticResult).toMatchObject({
      callId: "call-before-loss",
      turnId: "turn-1",
      result,
    });
    await original.close({ reason: "transport lost after proposal" });
    const originalEvents: PrpEvent[] = [];
    for await (const event of original.events()) originalEvents.push(event);
    expect(
      originalEvents.filter(
        (event) => event.eventType === "run.result.proposed",
      ),
    ).toHaveLength(1);

    const recovery = await driver.recoverSession?.(snapshot);
    const recovered = recovery?.session;
    expect(recovered).toBeDefined();
    const collecting = collectUntilTerminal(recovered!.events());
    await recovered!.reconcile?.();
    expect(
      await second.invoke({
        id: "call-after-loss",
        method: "item/tool/call",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          callId: "call-after-loss",
          tool: "paperclip_finish",
          arguments: reverseObjectKeys(result),
        },
      }),
    ).toMatchObject({ success: true });
    const changed = structuredClone(result);
    changed.summary = "Changed after transport loss.";
    expect(
      await second.invoke({
        id: "changed-after-loss",
        method: "item/tool/call",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          callId: "changed-after-loss",
          tool: "paperclip_finish",
          arguments: changed,
        },
      }),
    ).toMatchObject({ success: false });
    second.push("turn/completed", {
      threadId: "thread-1",
      turn: { id: "turn-1", status: "completed", items: [] },
    });
    const events = await collecting;
    expect(
      events.filter((event) => event.eventType === "run.result.proposed"),
    ).toHaveLength(0);
    expect(
      events.filter((event) => event.eventType === "turn.completed"),
    ).toHaveLength(1);
  });

  it("rejects changed terminal result content discovered during recovery", async () => {
    const first = new FakeCodexTransport();
    const second = new FakeCodexTransport();
    const changed = structuredClone(result);
    changed.summary = "Conflicting recovered terminal result.";
    second.readResponse = {
      thread: {
        id: "thread-1",
        sessionId: "provider-session-1",
        cwd: WORKSPACE,
        turns: [
          {
            id: "turn-1",
            status: "completed",
            items: [
              {
                id: "terminal-result",
                type: "agentMessage",
                text: JSON.stringify(changed),
              },
            ],
          },
        ],
      },
    };
    const driver = makeDriver([first, second]);
    const original = await driver.openSession({
      runId: "run-recovered-result-conflict",
      normalizedSessionId: "normalized-recovered-result-conflict",
      workingDirectory: WORKSPACE,
    });
    await original.startTurn({ message: { role: "user", text: "Complete." } });
    expect(
      await first.invoke({
        id: "tool-result",
        method: "item/tool/call",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          callId: "tool-result",
          tool: "paperclip_finish",
          arguments: result,
        },
      }),
    ).toMatchObject({ success: true });
    first.push("turn/completed", {
      threadId: "thread-1",
      turn: { id: "turn-1", status: "completed", items: [] },
    });
    await collectUntilTerminal(original.events());
    const snapshot = await original.snapshot();
    expect(snapshot.terminalTurns).toHaveLength(1);
    await original.close({ reason: "transport lost after terminal" });

    const recovery = await driver.recoverSession?.(snapshot);
    expect(recovery).toMatchObject({ recovered: true });
    await expect(
      recovery!.session!.reconcile!(),
    ).rejects.toMatchObject<HarnessReconciliationError>({
      name: "HarnessReconciliationError",
      recoverable: true,
      message: expect.stringContaining(
        "contains a conflicting semantic result",
      ),
    });
    expect(
      (await recovery!.session!.snapshot()).semanticResult?.result,
    ).toEqual(result);
    await recovery!.session!.close({ reason: "test complete" });
  });

  it("does not re-emit an already observed terminal after recovery", async () => {
    const first = new FakeCodexTransport();
    const second = new FakeCodexTransport();
    second.readResponse = {
      thread: {
        id: "thread-1",
        sessionId: "provider-session-1",
        cwd: WORKSPACE,
        turns: [{ id: "turn-1", status: "completed", items: [] }],
      },
    };
    const driver = makeDriver([first, second]);
    const original = await driver.openSession({
      runId: "run-terminal-loss",
      normalizedSessionId: "normalized-terminal-loss",
      workingDirectory: WORKSPACE,
    });
    await original.startTurn({ message: { role: "user", text: "Complete." } });
    expect(
      await first.invoke({
        id: "terminal-call",
        method: "item/tool/call",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          callId: "terminal-call",
          tool: "paperclip_finish",
          arguments: result,
        },
      }),
    ).toMatchObject({ success: true });
    first.push("turn/completed", {
      threadId: "thread-1",
      turn: { id: "turn-1", status: "completed", items: [] },
    });
    await collectUntilTerminal(original.events());
    const snapshot = await original.snapshot();
    expect(snapshot.terminalTurns).toHaveLength(1);
    await original.close({ reason: "transport lost after terminal" });

    const recovery = await driver.recoverSession?.(snapshot);
    const recovered = recovery?.session;
    expect(recovered).toBeDefined();
    await recovered!.reconcile?.();
    await recovered!.close({ reason: "test complete" });
    const events: PrpEvent[] = [];
    for await (const event of recovered!.events()) events.push(event);
    expect(events.some((event) => event.eventType.startsWith("turn."))).toBe(
      false,
    );
    expect(
      events.some((event) => event.eventType === "run.result.proposed"),
    ).toBe(false);
  });

  it("clears a checkpointed active turn that already has a durable terminal", async () => {
    const first = new FakeCodexTransport();
    const second = new FakeCodexTransport();
    second.readResponse = {
      thread: {
        id: "thread-1",
        sessionId: "provider-session-1",
        cwd: WORKSPACE,
        turns: [{ id: "turn-1", status: "completed", items: [] }],
      },
    };
    second.turnStartResponse = Promise.resolve({
      turn: { id: "turn-2", status: "inProgress", items: [] },
    });
    const driver = makeDriver([first, second]);
    const original = await driver.openSession({
      runId: "run-terminal-checkpoint-race",
      normalizedSessionId: "normalized-terminal-checkpoint-race",
      workingDirectory: WORKSPACE,
    });
    await original.startTurn({
      message: { role: "user", text: "Complete without a result." },
    });
    first.push("turn/completed", {
      threadId: "thread-1",
      turn: { id: "turn-1", status: "completed", items: [] },
    });
    await collectUntilTerminal(original.events());
    const snapshot = await original.snapshot();
    expect(snapshot).toMatchObject({
      activeTurnId: null,
      semanticResult: null,
      terminalTurns: [{ turnId: "turn-1" }],
    });
    // Model the crash window after the terminal fingerprint was checkpointed
    // but before the subsequent active-turn clear was durable.
    snapshot.activeTurnId = "turn-1";
    await original.close({ reason: "transport lost during terminal checkpoint" });

    const recovery = await driver.recoverSession?.(snapshot);
    const recovered = recovery?.session;
    expect(recovered).toBeDefined();
    await expect(recovered!.snapshot()).resolves.toMatchObject({
      activeTurnId: null,
      semanticResult: null,
      terminalTurns: [{ turnId: "turn-1" }],
    });
    await expect(recovered!.startTurn({
      message: {
        role: "user",
        text: "Recover only the missing disposition.",
      },
    })).resolves.toMatchObject({ turnId: "turn-2" });
    expect(
      second.calls.filter((call) => call.method === "turn/start"),
    ).toHaveLength(1);
    await recovered!.close({ reason: "test complete" });
  });

  it("permits one recovery turn for a result-less terminal task", async () => {
    const first = new FakeCodexTransport();
    const second = new FakeCodexTransport();
    const third = new FakeCodexTransport();
    const fourth = new FakeCodexTransport();
    third.turnStartResponse = Promise.reject(
      new CodexRpcError('{"code":-32602,"message":"invalid params"}', -32_602),
    );
    second.readResponse = {
      thread: {
        id: "thread-1",
        sessionId: "provider-session-1",
        cwd: WORKSPACE,
        turns: [{ id: "turn-1", status: "completed", items: [] }],
      },
    };
    third.readResponse = structuredClone(second.readResponse);
    fourth.readResponse = {
      thread: {
        id: "thread-1",
        sessionId: "provider-session-1",
        cwd: WORKSPACE,
        turns: [
          { id: "turn-1", status: "completed", items: [] },
          { id: "turn-2", status: "completed", items: [] },
        ],
      },
    };
    fourth.turnStartResponse = Promise.resolve({
      turn: { id: "turn-3", status: "inProgress", items: [] },
    });
    const driver = makeDriver([first, second, third, fourth]);
    const original = await driver.openSession({
      runId: "run-result-less-terminal",
      normalizedSessionId: "normalized-result-less-terminal",
      workingDirectory: WORKSPACE,
    });
    await original.startTurn({ message: { role: "user", text: "Complete." } });
    first.push("turn/completed", {
      threadId: "thread-1",
      turn: { id: "turn-1", status: "completed", items: [] },
    });
    await collectUntilTerminal(original.events());
    const snapshot = await original.snapshot();
    expect(snapshot).toMatchObject({
      activeTurnId: null,
      semanticResult: null,
      terminalTurns: [{ turnId: "turn-1" }],
    });
    await original.close({ reason: "transport lost after terminal" });

    const recovery = await driver.recoverSession?.(snapshot);
    const recovered = recovery?.session;
    expect(recovered).toBeDefined();
    await recovered!.reconcile?.();
    await expect(recovered!.snapshot()).resolves.toMatchObject({
      activeTurnId: null,
      dispositionOnlyRecoveryConsumed: false,
      terminalTurns: [{ turnId: "turn-1" }],
    });
    const preStartSnapshot = await recovered!.snapshot();
    await recovered!.close({ reason: "crash before disposition turn submission" });

    const retry = await driver.recoverSession?.(preStartSnapshot);
    const retried = retry?.session;
    expect(retried).toBeDefined();
    await retried!.reconcile?.();
    await expect(retried!.snapshot()).resolves.toMatchObject({
      activeTurnId: null,
      dispositionOnlyRecoveryConsumed: false,
    });
    const recoveryMessage = "Do not execute twice; report disposition only.";
    const recoveryTerminal = collectUntilTerminal(retried!.events());
    await expect(retried!.startTurn({
      message: { role: "user", text: recoveryMessage },
    })).rejects.toThrow("invalid params");
    await expect(retried!.snapshot()).resolves.toMatchObject({
      activeTurnId: null,
      dispositionOnlyRecoveryConsumed: false,
    });
    third.turnStartResponse = Promise.resolve({
      turn: { id: "turn-2", status: "inProgress", items: [] },
    });
    await expect(retried!.startTurn({
      message: { role: "user", text: recoveryMessage },
    })).resolves.toMatchObject({ turnId: "turn-2" });
    await expect(retried!.snapshot()).resolves.toMatchObject({
      activeTurnId: "turn-2",
      dispositionOnlyRecoveryConsumed: true,
    });
    await expect(retried!.startTurn({
      message: { role: "user", text: "Do not start concurrently." },
    })).rejects.toThrow("session cannot start another turn");
    const recoveryStarts = third.calls.filter(
      (call) => call.method === "turn/start",
    );
    expect(recoveryStarts).toHaveLength(2);
    expect(recoveryStarts[0]!.params.input).toEqual([
      { type: "text", text: recoveryMessage, text_elements: [] },
    ]);
    expect(JSON.stringify(recoveryStarts[0]!.params.input)).not.toContain(
      "Complete.",
    );
    third.push("turn/completed", {
      threadId: "thread-1",
      turn: { id: "turn-2", status: "completed", items: [] },
    });
    await recoveryTerminal;
    const spentSnapshot = await retried!.snapshot();
    expect(spentSnapshot).toMatchObject({
      activeTurnId: null,
      semanticResult: null,
      dispositionOnlyRecoveryConsumed: true,
      terminalTurns: [{ turnId: "turn-1" }, { turnId: "turn-2" }],
    });
    await retried!.close({ reason: "simulate another restart" });

    const repeatedRecovery = await driver.recoverSession?.(spentSnapshot);
    expect(repeatedRecovery?.session).toBeDefined();
    await repeatedRecovery!.session!.reconcile?.();
    await expect(repeatedRecovery!.session!.snapshot()).resolves.toMatchObject({
      activeTurnId: null,
      semanticResult: null,
      dispositionOnlyRecoveryConsumed: true,
      dispositionOnlyRecoveryTurnId: "turn-2",
      terminalTurns: [{ turnId: "turn-1" }, { turnId: "turn-2" }],
    });
    await expect(repeatedRecovery!.session!.startTurn({
      message: { role: "user", text: "Do not retry the completed disposition." },
    })).rejects.toThrow("session cannot start another turn");
    expect(
      fourth.calls.filter((call) => call.method === "turn/start"),
    ).toHaveLength(0);
    await repeatedRecovery!.session!.close({ reason: "test complete" });
  });

  it("allows one in-session disposition-only recovery turn after a resultless clean turn.completed and refuses a third", async () => {
    const transport = new FakeCodexTransport();
    const driver = makeDriver([transport]);
    const session = await driver.openSession({
      runId: "run-in-session-disposition",
      normalizedSessionId: "normalized-in-session-disposition",
      workingDirectory: WORKSPACE,
    });
    const events = session.events()[Symbol.asyncIterator]();
    await session.startTurn({ message: { role: "user", text: "Complete the task." } });
    transport.push("turn/completed", {
      threadId: "thread-1",
      turn: { id: "turn-1", status: "completed", items: [] },
    });
    let next = await events.next();
    while (!next.done && next.value.eventType !== "turn.completed") {
      next = await events.next();
    }
    expect(await session.snapshot()).toMatchObject({
      activeTurnId: null,
      semanticResult: null,
      dispositionOnlyRecoveryConsumed: false,
      terminalTurns: [{ turnId: "turn-1" }],
    });

    // Ordinary startTurn without dispositionOnlyRecovery must remain rejected.
    await expect(session.startTurn({
      message: { role: "user", text: "Must not start ordinary turn." },
    })).rejects.toThrow("session cannot start another turn");

    transport.turnStartResponse = Promise.resolve({
      turn: { id: "turn-2", status: "inProgress", items: [] },
    });
    await expect(session.startTurn({
      message: { role: "user", text: "Report disposition only." },
      dispositionOnlyRecovery: true,
    })).resolves.toMatchObject({ turnId: "turn-2" });
    expect(await session.snapshot()).toMatchObject({
      activeTurnId: "turn-2",
      dispositionOnlyRecoveryConsumed: true,
      dispositionOnlyRecoveryTurnId: "turn-2",
    });

    transport.push("turn/completed", {
      threadId: "thread-1",
      turn: { id: "turn-2", status: "completed", items: [] },
    });
    next = await events.next();
    while (!next.done && next.value.eventType !== "turn.completed") {
      next = await events.next();
    }
    await expect(session.startTurn({
      message: { role: "user", text: "Must not start a third turn." },
      dispositionOnlyRecovery: true,
    })).rejects.toThrow("session cannot start another turn");
    await session.close({ reason: "test complete" });
  });

  it("persists disposition recovery consumption across restart in prepared mode and omits skill inputs on recovery turns", async () => {
    const skillInputs = [{ type: "skill" as const, name: "first-task", path: "/runtime/assigned/first-task/SKILL.md" }];
    const first = new FakeCodexTransport();
    const second = new FakeCodexTransport();
    second.readResponse = {
      thread: {
        id: "thread-1",
        sessionId: "provider-session-1",
        cwd: WORKSPACE,
        turns: [
          { id: "turn-1", status: "completed", items: [] },
          { id: "turn-2", status: "completed", items: [] },
        ],
      },
    };
    const driver = makeDriver([first, second], { conversationMode: "prepared", skillInputs });
    const session = await driver.openSession({
      runId: "run-prepared-in-session-disposition",
      normalizedSessionId: "normalized-prepared-in-session-disposition",
      workingDirectory: WORKSPACE,
    });
    const events = session.events()[Symbol.asyncIterator]();
    await session.startTurn({ message: { role: "user", text: "Complete the prepared task." } });
    const firstTurnStart = first.calls.find((call) => call.method === "turn/start");
    expect(firstTurnStart?.params.input).toEqual([
      { type: "text", text: "$first-task\n\nComplete the prepared task.", text_elements: [] },
      ...skillInputs,
    ]);

    first.push("turn/completed", {
      threadId: "thread-1",
      turn: { id: "turn-1", status: "completed", items: [] },
    });
    let next = await events.next();
    while (!next.done && next.value.eventType !== "turn.completed") {
      next = await events.next();
    }

    first.turnStartResponse = Promise.resolve({
      turn: { id: "turn-2", status: "inProgress", items: [] },
    });
    await expect(session.startTurn({
      message: { role: "user", text: "Report disposition only." },
      dispositionOnlyRecovery: true,
    })).resolves.toMatchObject({ turnId: "turn-2" });

    const turnStarts = first.calls.filter((call) => call.method === "turn/start");
    expect(turnStarts).toHaveLength(2);
    expect(turnStarts[1]?.params.input).toEqual([
      { type: "text", text: "Report disposition only.", text_elements: [] },
    ]);
    expect(await session.snapshot()).toMatchObject({
      activeTurnId: "turn-2",
      dispositionOnlyRecoveryConsumed: true,
      dispositionOnlyRecoveryTurnId: "turn-2",
    });

    first.push("turn/completed", {
      threadId: "thread-1",
      turn: { id: "turn-2", status: "completed", items: [] },
    });
    next = await events.next();
    while (!next.done && next.value.eventType !== "turn.completed") {
      next = await events.next();
    }
    const checkpoint = await session.snapshot();
    expect(checkpoint).toMatchObject({
      activeTurnId: null,
      semanticResult: null,
      dispositionOnlyRecoveryConsumed: true,
      dispositionOnlyRecoveryTurnId: "turn-2",
    });
    await session.close({ reason: "simulated controller restart" });

    const recovery = await driver.recoverSession!(checkpoint);
    expect(recovery.recovered).toBe(true);
    expect(await recovery.session!.snapshot()).toMatchObject({
      dispositionOnlyRecoveryConsumed: true,
      dispositionOnlyRecoveryTurnId: "turn-2",
    });
    await expect(recovery.session!.startTurn({
      message: { role: "user", text: "Must not start another disposition turn after restart." },
      dispositionOnlyRecovery: true,
    })).rejects.toThrow("session cannot start another turn");
    await recovery.session!.close({ reason: "test complete" });
  });

  it("allows one explicit dispositionOnlyRecovery turn after an awaitingProviderTurn terminal without prior interrupt", async () => {
    const transport = new FakeCodexTransport();
    const driver = makeDriver([transport]);
    const session = await driver.openSession({
      runId: "run-awaiting-in-session-disposition",
      normalizedSessionId: "normalized-awaiting-in-session-disposition",
      workingDirectory: WORKSPACE,
    });
    const events = session.events()[Symbol.asyncIterator]();
    await session.startTurn({ message: { role: "user", text: "Complete the task." } });
    transport.push("turn/completed", {
      threadId: "thread-1",
      turn: { id: "turn-1", status: "completed", items: [] },
      awaitingProviderTurn: true,
    });
    let next = await events.next();
    while (!next.done && next.value.eventType !== "turn.completed") {
      next = await events.next();
    }
    expect(await session.snapshot()).toMatchObject({
      activeTurnId: null,
      awaitingProviderTurn: true,
      dispositionOnlyRecoveryConsumed: false,
    });

    await expect(session.startTurn({
      message: { role: "user", text: "Ordinary second turn must stay rejected." },
    })).rejects.toThrow("session cannot start another turn");

    transport.turnStartResponse = Promise.resolve({
      turn: { id: "turn-2", status: "inProgress", items: [] },
    });
    await expect(session.startTurn({
      message: { role: "user", text: "Report disposition only." },
      dispositionOnlyRecovery: true,
    })).resolves.toMatchObject({ turnId: "turn-2" });
    const afterDispositionStart = await session.snapshot();
    expect(afterDispositionStart).toMatchObject({
      activeTurnId: "turn-2",
      dispositionOnlyRecoveryConsumed: true,
      dispositionOnlyRecoveryTurnId: "turn-2",
    });
    expect(afterDispositionStart).not.toHaveProperty("awaitingProviderTurn");

    transport.push("turn/completed", {
      threadId: "thread-1",
      turn: { id: "turn-2", status: "completed", items: [] },
      awaitingProviderTurn: true,
    });
    next = await events.next();
    while (!next.done && next.value.eventType !== "turn.completed") {
      next = await events.next();
    }
    await expect(session.startTurn({
      message: { role: "user", text: "Must not start a third turn." },
      dispositionOnlyRecovery: true,
    })).rejects.toThrow("session cannot start another turn");
    await session.close({ reason: "test complete" });
  });

  it("adopts a checkpointed disposition turn before its terminal is durable", async () => {
    const first = new FakeCodexTransport();
    const second = new FakeCodexTransport();
    second.readResponse = {
      thread: {
        id: "thread-1",
        sessionId: "provider-session-1",
        cwd: WORKSPACE,
        turns: [
          { id: "turn-1", status: "completed", items: [] },
          { id: "turn-2", status: "inProgress", items: [] },
        ],
      },
    };
    const driver = makeDriver([first, second]);
    const original = await driver.openSession({
      runId: "run-uncheckpointed-disposition",
      normalizedSessionId: "normalized-uncheckpointed-disposition",
      workingDirectory: WORKSPACE,
    });
    await original.startTurn({ message: { role: "user", text: "Complete." } });
    first.push("turn/completed", {
      threadId: "thread-1",
      turn: { id: "turn-1", status: "completed", items: [] },
    });
    await collectUntilTerminal(original.events());
    const preDispositionSnapshot = await original.snapshot();
    await original.close({ reason: "simulate crash after provider acceptance" });

    const recovery = await driver.recoverSession?.({
      ...preDispositionSnapshot,
      dispositionOnlyRecoveryConsumed: true,
    });
    expect(recovery).toMatchObject({ recovered: true });
    await expect(recovery!.session!.snapshot()).resolves.toMatchObject({
      activeTurnId: "turn-2",
      dispositionOnlyRecoveryConsumed: true,
      dispositionOnlyRecoveryTurnId: "turn-2",
    });
    await expect(recovery!.session!.startTurn({
      message: {
        role: "user",
        text: "Do not duplicate the adopted disposition turn.",
      },
    })).rejects.toThrow("session cannot start another turn");
    expect(
      second.calls.filter((call) => call.method === "turn/start"),
    ).toHaveLength(0);
    await recovery!.session!.close({ reason: "test complete" });
  });

  for (const testCase of [
    {
      history: "omitted",
      turns: undefined,
      dispositionOnlyRecoveryTurnId: null,
    },
    {
      history: "not an array",
      turns: { unavailable: true },
      dispositionOnlyRecoveryTurnId: "turn-2",
    },
  ]) {
    it(
      `preserves disposition recovery ownership when provider history is ${testCase.history}`,
      async () => {
        const first = new FakeCodexTransport();
        const second = new FakeCodexTransport();
        const thread: Record<string, unknown> = {
          id: "thread-1",
          sessionId: "provider-session-1",
          cwd: WORKSPACE,
        };
        if (testCase.turns !== undefined) thread.turns = testCase.turns;
        second.readResponse = { thread };
        const driver = makeDriver([first, second]);
        const original = await driver.openSession({
          runId: `run-unknown-history-${testCase.history.replaceAll(" ", "-")}`,
          normalizedSessionId:
            `normalized-unknown-history-${testCase.history.replaceAll(" ", "-")}`,
          workingDirectory: WORKSPACE,
        });
        await original.startTurn({
          message: { role: "user", text: "Complete." },
        });
        first.push("turn/completed", {
          threadId: "thread-1",
          turn: { id: "turn-1", status: "completed", items: [] },
        });
        await collectUntilTerminal(original.events());
        const checkpoint = await original.snapshot();
        await original.close({
          reason: "simulate unavailable provider history",
        });

        const recovery = await driver.recoverSession?.({
          ...checkpoint,
          dispositionOnlyRecoveryConsumed: true,
          dispositionOnlyRecoveryTurnId:
            testCase.dispositionOnlyRecoveryTurnId,
        });
        expect(recovery).toMatchObject({ recovered: false, reason: expect.stringContaining("codex_history_incomplete") });
        expect(
          second.calls.filter((call) => call.method === "turn/start"),
        ).toHaveLength(0);
      },
    );
  }

  it("preserves disposition recovery ownership when provider history omits the checkpoint terminal", async () => {
    const first = new FakeCodexTransport();
    const second = new FakeCodexTransport();
    second.readResponse = {
      thread: {
        id: "thread-1",
        sessionId: "provider-session-1",
        cwd: WORKSPACE,
        turns: [{ id: "turn-2", status: "inProgress", items: [] }],
      },
    };
    const driver = makeDriver([first, second]);
    const original = await driver.openSession({
      runId: "run-unanchored-history",
      normalizedSessionId: "normalized-unanchored-history",
      workingDirectory: WORKSPACE,
    });
    await original.startTurn({
      message: { role: "user", text: "Complete." },
    });
    first.push("turn/completed", {
      threadId: "thread-1",
      turn: { id: "turn-1", status: "completed", items: [] },
    });
    await collectUntilTerminal(original.events());
    const checkpoint = await original.snapshot();
    await original.close({ reason: "simulate truncated provider history" });

    const recovery = await driver.recoverSession?.({
      ...checkpoint,
      dispositionOnlyRecoveryConsumed: true,
      dispositionOnlyRecoveryTurnId: null,
    });
    expect(recovery).toMatchObject({ recovered: true });
    await expect(recovery!.session!.snapshot()).resolves.toMatchObject({
      activeTurnId: null,
      dispositionOnlyRecoveryConsumed: true,
      dispositionOnlyRecoveryTurnId: null,
    });
    await expect(recovery!.session!.startTurn({
      message: {
        role: "user",
        text: "Do not duplicate the accepted disposition turn.",
      },
    })).rejects.toThrow("session cannot start another turn");
    expect(
      second.calls.filter((call) => call.method === "turn/start"),
    ).toHaveLength(0);
    await recovery!.session!.close({ reason: "test complete" });
  });

  it("releases a legacy disposition marker when provider history has no accepted turn", async () => {
    const first = new FakeCodexTransport();
    const second = new FakeCodexTransport();
    second.readResponse = {
      thread: {
        id: "thread-1",
        sessionId: "provider-session-1",
        cwd: WORKSPACE,
        turns: [{ id: "turn-1", status: "completed", items: [] }],
      },
    };
    second.turnStartResponse = Promise.resolve({
      turn: { id: "turn-2", status: "inProgress", items: [] },
    });
    const driver = makeDriver([first, second]);
    const original = await driver.openSession({
      runId: "run-missing-disposition",
      normalizedSessionId: "normalized-missing-disposition",
      workingDirectory: WORKSPACE,
    });
    await original.startTurn({ message: { role: "user", text: "Complete." } });
    first.push("turn/completed", {
      threadId: "thread-1",
      turn: { id: "turn-1", status: "completed", items: [] },
    });
    await collectUntilTerminal(original.events());
    const checkpoint = await original.snapshot();
    await original.close({ reason: "simulate pre-acceptance checkpoint" });

    const recovery = await driver.recoverSession?.({
      ...checkpoint,
      dispositionOnlyRecoveryConsumed: true,
      dispositionOnlyRecoveryTurnId: null,
    });
    expect(recovery).toMatchObject({ recovered: true });
    await expect(recovery!.session!.snapshot()).resolves.toMatchObject({
      activeTurnId: null,
      dispositionOnlyRecoveryConsumed: false,
      dispositionOnlyRecoveryTurnId: null,
    });
    await expect(recovery!.session!.startTurn({
      message: { role: "user", text: "Recover disposition only." },
    })).resolves.toMatchObject({ turnId: "turn-2" });
    expect(
      second.calls.filter((call) => call.method === "turn/start"),
    ).toHaveLength(1);
    await recovery!.session!.close({ reason: "test complete" });
  });

  it("releases a missing bound disposition turn without restoring the task envelope", async () => {
    const first = new FakeCodexTransport();
    const second = new FakeCodexTransport();
    second.readResponse = {
      thread: {
        id: "thread-1",
        sessionId: "provider-session-1",
        cwd: WORKSPACE,
        turns: [{ id: "turn-1", status: "completed", items: [] }],
      },
    };
    second.turnStartResponse = Promise.resolve({
      turn: { id: "turn-2", status: "inProgress", items: [] },
    });
    const driver = makeDriver([first, second]);
    const original = await driver.openSession({
      runId: "run-missing-bound-disposition",
      normalizedSessionId: "normalized-missing-bound-disposition",
      workingDirectory: WORKSPACE,
    });
    await original.startTurn({ message: { role: "user", text: "Complete." } });
    first.push("turn/completed", {
      threadId: "thread-1",
      turn: { id: "turn-1", status: "completed", items: [] },
    });
    await collectUntilTerminal(original.events());
    const checkpoint = await original.snapshot();
    await original.close({ reason: "simulate missing provider acceptance" });

    const recovery = await driver.recoverSession?.({
      ...checkpoint,
      dispositionOnlyRecoveryConsumed: true,
      dispositionOnlyRecoveryTurnId: "turn-missing-disposition",
    });
    expect(recovery).toMatchObject({ recovered: true });
    await expect(recovery!.session!.snapshot()).resolves.toMatchObject({
      activeTurnId: null,
      dispositionOnlyRecoveryConsumed: false,
      dispositionOnlyRecoveryTurnId: null,
    });
    const recoveryMessage = "Recover disposition only; do not repeat work.";
    await expect(recovery!.session!.startTurn({
      message: { role: "user", text: recoveryMessage },
    })).resolves.toMatchObject({ turnId: "turn-2" });
    const recoveryStarts = second.calls.filter(
      (call) => call.method === "turn/start",
    );
    expect(recoveryStarts).toHaveLength(1);
    expect(recoveryStarts[0]!.params.input).toEqual([
      { type: "text", text: recoveryMessage, text_elements: [] },
    ]);
    expect(JSON.stringify(recoveryStarts[0]!.params.input)).not.toContain(
      "Complete.",
    );
    await recovery!.session!.close({ reason: "test complete" });
  });

  it("fails closed when provider history substitutes a different disposition turn", async () => {
    const first = new FakeCodexTransport();
    const second = new FakeCodexTransport();
    second.readResponse = {
      thread: {
        id: "thread-1",
        sessionId: "provider-session-1",
        cwd: WORKSPACE,
        turns: [
          { id: "turn-1", status: "completed", items: [] },
          { id: "turn-unrelated", status: "inProgress", items: [] },
        ],
      },
    };
    const driver = makeDriver([first, second]);
    const original = await driver.openSession({
      runId: "run-conflicting-bound-disposition",
      normalizedSessionId: "normalized-conflicting-bound-disposition",
      workingDirectory: WORKSPACE,
    });
    await original.startTurn({ message: { role: "user", text: "Complete." } });
    first.push("turn/completed", {
      threadId: "thread-1",
      turn: { id: "turn-1", status: "completed", items: [] },
    });
    await collectUntilTerminal(original.events());
    const checkpoint = await original.snapshot();
    await original.close({ reason: "simulate conflicting provider history" });

    await expect(driver.recoverSession?.({
      ...checkpoint,
      dispositionOnlyRecoveryConsumed: true,
      dispositionOnlyRecoveryTurnId: "turn-missing-disposition",
    })).resolves.toEqual({
      recovered: false,
      reason: "provider changed the bound disposition recovery turn",
    });
    expect(
      second.calls.filter((call) => call.method === "turn/start"),
    ).toHaveLength(0);
  });

  it("keeps a newer result-bearing recovery turn active beside an older result-less terminal", async () => {
    const first = new FakeCodexTransport();
    const second = new FakeCodexTransport();
    second.readResponse = {
      thread: {
        id: "thread-1",
        sessionId: "provider-session-1",
        cwd: WORKSPACE,
        turns: [
          { id: "turn-1", status: "completed", items: [] },
          { id: "turn-2", status: "inProgress", items: [] },
        ],
      },
    };
    const driver = makeDriver([first, second]);
    const original = await driver.openSession({
      runId: "run-result-recovery-loss",
      normalizedSessionId: "normalized-result-recovery-loss",
      workingDirectory: WORKSPACE,
    });
    await original.startTurn({ message: { role: "user", text: "Complete." } });
    expect(await first.invoke({
      id: "result-before-loss",
      method: "item/tool/call",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        callId: "result-before-loss",
        tool: "paperclip_finish",
        arguments: result,
      },
    })).toMatchObject({ success: true });
    first.push("turn/completed", {
      threadId: "thread-1",
      turn: { id: "turn-1", status: "completed", items: [] },
    });
    await collectUntilTerminal(original.events());
    const snapshot = await original.snapshot();
    if (snapshot.semanticResult === null || snapshot.semanticResult === undefined) {
      throw new Error("expected persisted semantic result");
    }
    snapshot.activeTurnId = "turn-2";
    snapshot.semanticResult = {
      ...snapshot.semanticResult,
      turnId: "turn-2",
    };
    snapshot.terminalTurns![0]!.fingerprint =
      '{"error":null,"result":null,"terminalState":"completed"}';
    await original.close({ reason: "transport lost during recovery turn" });

    const recovery = await driver.recoverSession?.(snapshot);
    const recovered = recovery?.session;
    expect(recovered).toBeDefined();
    const collecting = collectUntilTerminal(recovered!.events());
    await recovered!.reconcile?.();
    second.push("turn/completed", {
      threadId: "thread-1",
      turn: { id: "turn-2", status: "completed", items: [] },
    });
    const events = await collecting;
    expect(events.at(-1)).toMatchObject({
      eventType: "turn.completed",
      turnId: "turn-2",
    });
    await recovered!.close({ reason: "test complete" });
  });

  it("fails recovery explicitly when the persisted active turn is missing or replaced", async () => {
    for (const testCase of [
      {
        label: "missing",
        turns: [{ id: "turn-old", status: "completed", items: [] }],
        message: "persisted active turn turn-1 is missing",
      },
      {
        label: "replaced",
        turns: [{ id: "turn-2", status: "inProgress", items: [] }],
        message: "active turn turn-2 instead of persisted active turn turn-1",
      },
    ]) {
      const first = new FakeCodexTransport();
      const second = new FakeCodexTransport();
      second.readResponse = {
        thread: {
          id: "thread-1",
          sessionId: "provider-session-1",
          cwd: WORKSPACE,
          turns: testCase.turns,
        },
      };
      const driver = makeDriver([first, second]);
      const original = await driver.openSession({
        runId: `run-${testCase.label}-turn`,
        normalizedSessionId: `normalized-${testCase.label}-turn`,
        workingDirectory: WORKSPACE,
      });
      await original.startTurn({ message: { role: "user", text: "Work." } });
      const snapshot = await original.snapshot();
      await original.close({ reason: "transport lost" });
      const recovery = await driver.recoverSession?.(snapshot);
      expect(recovery).toMatchObject({
        recovered: false,
        reason: expect.stringContaining(testCase.message),
      });
      expect(recovery?.session).toBeUndefined();
    }
  });

  it("settles a missing persisted turn with the durable result it already proposed", async () => {
    // Provider history lost the turn (for example, it was killed before the
    // turn terminal was flushed), but Paperclip durably holds the result that
    // turn proposed. That result is the turn's outcome: finalize it instead of
    // failing recovery and re-running finished work.
    const first = new FakeCodexTransport();
    const second = new FakeCodexTransport();
    second.readResponse = {
      thread: { id: "thread-1", sessionId: "provider-session-1", cwd: WORKSPACE, turns: [] },
    };
    const driver = makeDriver([first, second]);
    const original = await driver.openSession({
      runId: "run-missing-proposed-turn",
      normalizedSessionId: "normalized-missing-proposed-turn",
      workingDirectory: WORKSPACE,
    });
    await original.startTurn({ message: { role: "user", text: "Complete." } });
    expect(
      await first.invoke({
        id: "call-before-kill",
        method: "item/tool/call",
        params: { threadId: "thread-1", turnId: "turn-1", callId: "call-before-kill", tool: "paperclip_finish", arguments: result },
      }),
    ).toMatchObject({ success: true });
    const snapshot = await original.snapshot();
    expect(snapshot).toMatchObject({ activeTurnId: "turn-1", semanticResult: { turnId: "turn-1", result } });
    await original.close({ reason: "killed before the turn terminal" });

    const recovery = await driver.recoverSession?.(snapshot);
    expect(recovery).toMatchObject({ recovered: true });
    const events = await collectUntilTerminal(recovery!.session!.events());
    expect(events.filter((event) => event.eventType === "turn.completed")).toHaveLength(1);
    expect(events.filter((event) => event.eventType === "run.result.proposed")).toHaveLength(0);
    expect(await recovery!.session!.snapshot()).toMatchObject({
      activeTurnId: null,
      semanticResult: { turnId: "turn-1", result },
      terminalTurns: [expect.objectContaining({ turnId: "turn-1" })],
    });
  });

  it.each([
    { held: true, lost: { code: "provider_turn_lost_on_restore", recoverable: true } },
    { held: false, lost: { code: "provider_turn_lost_on_restore", recoverable: true } },
    { held: true, lost: { code: "acpx_active_turn_recovery_closed", recoverable: false } },
    { held: false, lost: { code: "acpx_active_turn_recovery_closed", recoverable: false } },
  ])("settles a live restart-lost terminal from its durable result only when one is held ($lost.code, held=$held)", async ({ held, lost }) => {
    // ACPX reports the lost turn as a live notification after the session
    // reopens, not through thread/read. When runnerd already recorded the
    // accepted result, it closes the turn instead of restoring it. An accepted
    // result for that exact turn must still finalize as a completed turn.
    const first = new FakeCodexTransport();
    const second = new FakeCodexTransport();
    second.readResponse = {
      thread: { id: "thread-1", sessionId: "provider-session-1", cwd: WORKSPACE,
        turns: [{ id: "turn-1", status: "inProgress", items: [] }] },
    };
    const driver = makeDriver([first, second]);
    const original = await driver.openSession({
      runId: `run-live-lost-${held}`,
      normalizedSessionId: `normalized-live-lost-${held}`,
      workingDirectory: WORKSPACE,
    });
    await original.startTurn({ message: { role: "user", text: "Complete." } });
    if (held) {
      await first.invoke({
        id: "call-before-kill",
        method: "item/tool/call",
        params: { threadId: "thread-1", turnId: "turn-1", callId: "call-before-kill", tool: "paperclip_finish", arguments: result },
      });
    }
    const snapshot = await original.snapshot();
    await original.close({ reason: "killed before the turn terminal" });
    const recovery = await driver.recoverSession?.(snapshot);
    expect(recovery).toMatchObject({ recovered: true });
    const collecting = collectUntilTerminal(recovery!.session!.events());
    second.push("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "failed", error: lost, items: [] } });
    const events = await collecting;
    const terminal = events.find((event) => event.eventType.startsWith("turn."));
    expect(terminal?.eventType).toBe(held ? "turn.completed" : "turn.failed");
    if (!held) expect(terminal?.payload).toMatchObject({ error: lost });
    if (held) expect(events.filter((event) => event.eventType === "run.result.proposed")).toHaveLength(0);
  });

  it("accepts a stored restart-lost failure for a held result without a replay conflict", async () => {
    // A runner from before this rule recorded the restart-lost turn as failed
    // with its held result. Replaying that same terminal is not a conflict.
    // (A held result plus a committed terminal makes the session terminal, so
    // the recovery read is the path that can replay it.)
    const lost = { code: "provider_turn_lost_on_restore", recoverable: true };
    const first = new FakeCodexTransport();
    const second = new FakeCodexTransport();
    second.readResponse = {
      thread: { id: "thread-1", sessionId: "provider-session-1", cwd: WORKSPACE,
        turns: [{ id: "turn-1", status: "failed", error: lost, items: [] }] },
    };
    const driver = makeDriver([first, second]);
    const original = await driver.openSession({
      runId: "run-stored-lost",
      normalizedSessionId: "normalized-stored-lost",
      workingDirectory: WORKSPACE,
    });
    await original.startTurn({ message: { role: "user", text: "Complete." } });
    await first.invoke({
      id: "call-before-kill",
      method: "item/tool/call",
      params: { threadId: "thread-1", turnId: "turn-1", callId: "call-before-kill", tool: "paperclip_finish", arguments: result },
    });
    const snapshot = await original.snapshot();
    await original.close({ reason: "killed before the turn terminal" });
    const stored = canonicalJson({ terminalState: "failed", error: lost, result });
    const recovery = await driver.recoverSession?.({
      ...snapshot,
      activeTurnId: null,
      terminalTurns: [{ turnId: "turn-1", fingerprint: stored }],
    });
    expect(recovery).toMatchObject({ recovered: true });
    await recovery!.session!.reconcile?.();
    const events: string[] = [];
    const draining = (async () => { for await (const event of recovery!.session!.events()) events.push(event.eventType); })();
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    await recovery!.session!.close({ reason: "test complete" });
    await draining;
    expect(events).not.toContain("session.failed");
    expect(events).not.toContain("harness.protocol_failed");
    expect((await recovery!.session!.snapshot().catch((error: unknown) => error)) instanceof Error).toBe(false);
  });

  it.each([true, false])("settles a restore-lost turn from its durable result only when one is held (held=%s)", async (held) => {
    // The runner can report the checkpointed turn lost on restore when it
    // cannot prove the accepted result itself, while Paperclip already holds it.
    const lost = { code: "provider_turn_lost_on_restore", recoverable: true };
    const first = new FakeCodexTransport();
    const second = new FakeCodexTransport();
    second.readResponse = {
      thread: { id: "thread-1", sessionId: "provider-session-1", cwd: WORKSPACE,
        turns: [{ id: "turn-1", status: "failed", error: lost, items: [] }] },
    };
    const driver = makeDriver([first, second]);
    const original = await driver.openSession({
      runId: `run-lost-proposed-${held}`,
      normalizedSessionId: `normalized-lost-proposed-${held}`,
      workingDirectory: WORKSPACE,
    });
    await original.startTurn({ message: { role: "user", text: "Complete." } });
    if (held) {
      await first.invoke({
        id: "call-before-kill",
        method: "item/tool/call",
        params: { threadId: "thread-1", turnId: "turn-1", callId: "call-before-kill", tool: "paperclip_finish", arguments: result },
      });
    }
    const snapshot = await original.snapshot();
    await original.close({ reason: "killed before the turn terminal" });
    const recovery = await driver.recoverSession?.(snapshot);
    expect(recovery).toMatchObject({ recovered: true });
    const events = await collectUntilTerminal(recovery!.session!.events());
    const terminal = events.find((event) => event.eventType.startsWith("turn."));
    expect(terminal?.eventType).toBe(held ? "turn.completed" : "turn.failed");
    if (!held) expect(terminal?.payload).toMatchObject({ error: lost });
  });

  it("does not settle a missing persisted turn with a result another turn proposed", async () => {
    const first = new FakeCodexTransport();
    const second = new FakeCodexTransport();
    second.readResponse = {
      thread: { id: "thread-1", sessionId: "provider-session-1", cwd: WORKSPACE, turns: [] },
    };
    const driver = makeDriver([first, second]);
    const original = await driver.openSession({
      runId: "run-missing-other-turn",
      normalizedSessionId: "normalized-missing-other-turn",
      workingDirectory: WORKSPACE,
    });
    await original.startTurn({ message: { role: "user", text: "Complete." } });
    await first.invoke({
      id: "call-before-kill",
      method: "item/tool/call",
      params: { threadId: "thread-1", turnId: "turn-1", callId: "call-before-kill", tool: "paperclip_finish", arguments: result },
    });
    const snapshot = await original.snapshot();
    await original.close({ reason: "killed before the turn terminal" });
    const recovery = await driver.recoverSession?.({
      ...snapshot,
      semanticResult: { ...snapshot.semanticResult!, turnId: "turn-older" },
    });
    expect(recovery).toMatchObject({
      recovered: false,
      reason: expect.stringContaining("persisted active turn turn-1 is missing"),
    });
  });

  it("reconciles a turn completed during transport loss without replacing either session identity", async () => {
    const first = new FakeCodexTransport(
      "driver-thread-loss",
      "provider-session-loss",
    );
    const second = new FakeCodexTransport(
      "driver-thread-loss",
      "provider-session-loss",
    );
    second.readResponse = {
      thread: {
        id: "driver-thread-loss",
        sessionId: "provider-session-loss",
        cwd: WORKSPACE,
        tokenUsage: { total: { inputTokens: 21, outputTokens: 8 } },
        turns: [
          {
            id: "turn-1",
            status: "completed",
            items: [
              {
                id: "answer-loss",
                type: "agentMessage",
                text: JSON.stringify(result),
              },
            ],
          },
        ],
      },
    };
    const driver = makeDriver([first, second]);
    const original = await driver.openSession({
      runId: "runtime-run-loss",
      normalizedSessionId: "controller-session-loss",
      workingDirectory: WORKSPACE,
    });
    await original.startTurn({
      message: { role: "user", text: "Work through loss." },
    });
    const snapshot = await original.snapshot();
    await original.close({ reason: "transport lost before terminal delivery" });

    const recovery = await driver.recoverSession?.(snapshot);
    expect(recovery).toMatchObject({ recovered: true });
    const recovered = recovery?.session;
    expect(recovered).toBeDefined();
    const collecting = collectUntilTerminal(recovered!.events());
    await recovered!.reconcile?.();
    const events = await collecting;

    expect(recovered!.ids()).toEqual({
      driverSessionId: "driver-thread-loss",
      providerSessionId: "provider-session-loss",
      displayId: "driver-thread-loss",
    });
    expect(await recovered!.snapshot()).toMatchObject({
      runId: "runtime-run-loss",
      normalizedSessionId: "controller-session-loss",
      driverSessionId: "driver-thread-loss",
      providerSessionId: "provider-session-loss",
    });
    expect(
      events.filter((event) => event.eventType === "turn.completed"),
    ).toHaveLength(1);
    expect(
      events.filter((event) => event.eventType === "run.result.proposed"),
    ).toHaveLength(1);
    expect(
      events.every(
        (event, index) =>
          event.sourceSeq === snapshot.lastSourceSequence! + index + 1,
      ),
    ).toBe(true);
    expect(await recovered!.usage?.()).toEqual({
      total: { inputTokens: 21, outputTokens: 8 },
    });
  });

  it("refreshes authorized tools on resume without replacing the provider thread", async () => {
    const first = new FakeCodexTransport();
    const second = new FakeCodexTransport();
    const original = await makeDriver([first], { conversationMode: "prepared", dynamicTools: [] }).openSession({
      runId: "run-connect", normalizedSessionId: "normalized-connect", workingDirectory: WORKSPACE,
    });
    const snapshot = await original.snapshot();
    await original.close({ reason: "waiting for connection" });
    const githubTool = { name: "github_search", description: "Search authorized repositories", inputSchema: { type: "object" } };
    const handler = vi.fn(async () => ({ repositories: ["paperclip"] }));
    const resumedDriver = makeDriver([second], { conversationMode: "prepared", dynamicTools: [githubTool], dynamicToolHandler: handler });
    expect((await resumedDriver.descriptor()).capabilities.toolRefreshOnResume).toBe(true);
    const recovery = await resumedDriver.recoverSession(snapshot);
    expect(recovery.recovered).toBe(true);
    await recovery.session!.startTurn({ message: { role: "user", text: "Continue with GitHub connected" } });
    expect(second.calls.some(call => call.method === "thread/start")).toBe(false);
    expect(second.calls.find(call => call.method === "thread/resume")?.params).toMatchObject({ threadId: "thread-1", dynamicTools: expect.arrayContaining([githubTool]) });
    const result = await second.invoke({ id: "rpc-github", method: "item/tool/call", params: {
      threadId: "thread-1", turnId: "turn-1", callId: "github-call", tool: "github_search", arguments: { query: "paperclip" },
    } });
    expect(result).toMatchObject({ success: true });
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({ tool: "github_search", threadId: "thread-1" }));
    await recovery.session?.close({ reason: "test done" });
  });

  it("preserves the original typed cause when session recovery fails", async () => {
    const first = new FakeCodexTransport();
    const second = new FakeCodexTransport();
    const mismatchError = Object.assign(
      new Error("Plugin-provided Runner execution operation unavailable; reconcile the same task before retrying"),
      {
        data: { schema: "paperclip/environment-task-error-code/v1", errorCode: "runner_revision_mismatch" },
        pluginTaskError: { operation: "prepare", errorCode: "runner_revision_mismatch" },
      },
    );
    (second as CodexAppServerTransport).prepareConversationResume = async () => {
      throw mismatchError;
    };
    const original = await makeDriver([first]).openSession({
      runId: "run-recovery-cause",
      normalizedSessionId: "normalized-recovery-cause",
      workingDirectory: WORKSPACE,
    });
    const snapshot = await original.snapshot();
    await original.close({ reason: "interrupt before resume" });

    const recovery = await makeDriver([second]).recoverSession!(snapshot);
    expect(recovery).toEqual({
      recovered: false,
      reason: expect.stringContaining("Plugin-provided Runner execution operation unavailable"),
    });
    expect(recovery.cause).toBe(mismatchError);
  });

  it("retries boundedly when thread/read initially omits a persisted active turn and reconciles once it flushes", async () => {
    const first = new FakeCodexTransport();
    const second = new FakeCodexTransport();
    const driver = makeDriver([first, second]);
    const original = await driver.openSession({
      runId: "run-reconcile-flush-lag",
      normalizedSessionId: "session-reconcile-flush-lag",
      workingDirectory: WORKSPACE,
    });
    await original.startTurn({ message: { role: "user", text: "Finish the task." } });
    const checkpoint = await original.snapshot();
    expect(checkpoint.activeTurnId).toBe("turn-1");
    await original.close({ reason: "controller disconnected before turn flush" });

    // Pre-resume read + first reconcile read both miss the un-flushed turn;
    // the next reconcile poll observes the flushed terminal turn.
    let turnListCalls = 0;
    const baseRequest = second.request.bind(second);
    vi.spyOn(second, "request").mockImplementation(async (method, params) => {
      if (method === "thread/turns/list") {
        turnListCalls += 1;
        if (turnListCalls <= 2) {
          return { data: [], nextCursor: null };
        }
        second.readResponse = {
          thread: {
            id: "thread-1",
            sessionId: "provider-session-1",
            cwd: WORKSPACE,
            turns: [{ id: "turn-1", status: "completed", items: [] }],
          },
        };
      }
      return baseRequest(method, params);
    });

    const recovery = await driver.recoverSession!(checkpoint);
    expect(recovery).toMatchObject({ recovered: true });
    expect(turnListCalls).toBe(3);
    expect(await recovery.session!.snapshot()).toMatchObject({ activeTurnId: null });
    await recovery.session!.close({ reason: "test done" });
  });

  it("settles cleanly if a live turn/completed notification arrives during the missing-turn reconcile retry wait", async () => {
    const first = new FakeCodexTransport();
    const second = new FakeCodexTransport();
    const driver = makeDriver([first, second]);
    const original = await driver.openSession({
      runId: "run-reconcile-live-complete",
      normalizedSessionId: "session-reconcile-live-complete",
      workingDirectory: WORKSPACE,
    });
    await original.startTurn({ message: { role: "user", text: "Finish the task." } });
    const checkpoint = await original.snapshot();
    await original.close({ reason: "controller disconnected before live terminal" });

    let turnListCalls = 0;
    const baseRequest = second.request.bind(second);
    vi.spyOn(second, "request").mockImplementation(async (method, params) => {
      if (method === "thread/turns/list") {
        turnListCalls += 1;
        if (turnListCalls === 2) {
          setTimeout(() => {
            second.push("turn/completed", {
              threadId: "thread-1",
              turn: { id: "turn-1", status: "completed", items: [] },
            });
          }, 20);
        }
        return { data: [], nextCursor: null };
      }
      return baseRequest(method, params);
    });

    const recovery = await driver.recoverSession!(checkpoint);
    expect(recovery).toMatchObject({ recovered: true });
    expect(await recovery.session!.snapshot()).toMatchObject({ activeTurnId: null });
    await recovery.session!.close({ reason: "test done" });
  });

  it("still fails closed with HarnessReconciliationError when a persisted active turn remains missing after bounded retries", async () => {
    const first = new FakeCodexTransport();
    const second = new FakeCodexTransport();
    const driver = makeDriver([first, second]);
    const original = await driver.openSession({
      runId: "run-reconcile-permanently-missing",
      normalizedSessionId: "session-reconcile-permanently-missing",
      workingDirectory: WORKSPACE,
    });
    await original.startTurn({ message: { role: "user", text: "Finish the task." } });
    const checkpoint = await original.snapshot();
    await original.close({ reason: "controller disconnected with lost turn" });

    let turnListCalls = 0;
    const baseRequest = second.request.bind(second);
    vi.spyOn(second, "request").mockImplementation(async (method, params) => {
      if (method === "thread/turns/list") {
        turnListCalls += 1;
        return { data: [], nextCursor: null };
      }
      return baseRequest(method, params);
    });

    const recovery = await driver.recoverSession!(checkpoint);
    expect(recovery).toMatchObject({
      recovered: false,
      reason: expect.stringContaining("persisted active turn turn-1 is missing from thread/read"),
    });
    // 1 pre-resume read + 1 initial reconcile read + 3 bounded retries = 5 total.
    expect(turnListCalls).toBe(5);
  });

  it("cancels the missing-turn reconcile retry wait immediately when recovery is aborted", async () => {
    const first = new FakeCodexTransport();
    const second = new FakeCodexTransport();
    const driver = makeDriver([first, second]);
    const original = await driver.openSession({
      runId: "run-reconcile-abort-retry",
      normalizedSessionId: "session-reconcile-abort-retry",
      workingDirectory: WORKSPACE,
    });
    await original.startTurn({ message: { role: "user", text: "Finish the task." } });
    const checkpoint = await original.snapshot();
    await original.close({ reason: "controller disconnected before cancel" });

    const abortController = new AbortController();
    const abortReason = new Error("recovery cancelled during reconcile retry");
    let turnListCalls = 0;
    const baseRequest = second.request.bind(second);
    vi.spyOn(second, "request").mockImplementation(async (method, params) => {
      if (method === "thread/turns/list") {
        turnListCalls += 1;
        if (turnListCalls === 2) {
          setTimeout(() => abortController.abort(abortReason), 10);
        }
        return { data: [], nextCursor: null };
      }
      return baseRequest(method, params);
    });

    await expect(driver.recoverSession!(checkpoint, { signal: abortController.signal }))
      .rejects.toThrow("recovery cancelled during reconcile retry");
    // Wait past the first retry backoff (100ms) and verify no stray read ran after abort.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(turnListCalls).toBe(2);
  });

});
