import { describe, expect, it } from "vitest";
import { inspectPluginRunnerCheckpointSettlement, isSettledPluginRunnerControlState, pendingPluginRunnerSuspend } from "./plugin-runner-checkpoint-recovery.js";
import { isSettledRemoteWarmControlState } from "./remote-warm-session-recovery.js";

const identity = { runId: "previous-run", normalizedSessionId: "session", runnerInstanceId: "runner",
  environmentLeaseId: "previous-lease", turnId: "previous-turn", itemId: "previous-item" };

function fixture() {
  const suspend = { commandId: "command_close_suspend_1", controllerSeq: 2, type: "runner.suspend",
    status: "pending", result: null };
  const receipt = { commandId: suspend.commandId, controllerSeq: suspend.controllerSeq,
    commandType: suspend.type, status: "completed", result: { status: "suspended" } };
  const control = { identity, commands: [{ ...suspend, commandId: "prepare", controllerSeq: 1, type: "run.prepare", status: "completed" }, suspend],
    committedEvents: [{ eventType: "run.terminal", envelope: { ...identity } }] };
  const runnerState: Record<string, unknown> = { schema: "paperclip.runner.durable.state.v1", ...identity,
    lifecycle: "suspended", outbox: [], pendingProviderCleanup: null, warmTransition: null,
    lastControllerCommandSeq: suspend.controllerSeq, processedCommands: { [suspend.commandId]: receipt },
    pendingTerminalDelivery: { commandId: suspend.commandId, controllerSeq: suspend.controllerSeq,
      commandType: suspend.type, lifecycle: "suspended" } };
  return { control, runnerState, suspend, receipt };
}

describe("plugin Runner suspension checkpoint recovery", () => {
  it.each([true, false])("recovers the completed shutdown when its delivery fence is retained=%s", retainedFence => {
    const { control, runnerState, suspend } = fixture();
    if (!retainedFence) runnerState.pendingTerminalDelivery = null;
    const before = structuredClone(control);
    expect(pendingPluginRunnerSuspend(control, identity)).toBe(suspend);
    expect(inspectPluginRunnerCheckpointSettlement(control, identity, runnerState)).toBe("settled");
    expect(control).toEqual(before);
    expect(suspend.status).toBe("pending");
  });

  it("requires a matching completed receipt after a shutdown result became indeterminate", () => {
    const { control, runnerState, suspend, receipt } = fixture();
    suspend.status = "indeterminate";
    expect(inspectPluginRunnerCheckpointSettlement(control, identity, runnerState)).toBe("settled");
    receipt.status = "indeterminate";
    expect(inspectPluginRunnerCheckpointSettlement(control, identity, runnerState)).toBe("not_settled");
  });

  it.each([
    ["top-level execution_indeterminate", { code: "execution_indeterminate" }],
    ["nested execution_indeterminate", { result: { code: "execution_indeterminate" } }],
  ] as const)("recovers a failed runner.suspend with %s when the Runner proves completion", (_label, result) => {
    const { control, runnerState, suspend, receipt } = fixture();
    suspend.status = "failed";
    (suspend as Record<string, unknown>).result = result;
    expect(pendingPluginRunnerSuspend(control, identity)).toBe(suspend);
    expect(inspectPluginRunnerCheckpointSettlement(control, identity, runnerState)).toBe("settled");

    receipt.status = "failed";
    expect(inspectPluginRunnerCheckpointSettlement(control, identity, runnerState)).toBe("not_settled");
  });

  it.each([
    ["failed with non-indeterminate code", "failed", { code: "runner_busy" }],
    ["failed without result", "failed", null],
    ["rejected", "rejected", { code: "execution_indeterminate" }],
  ] as const)("refuses a runner.suspend that is %s before reading a checkpoint", (_label, status, result) => {
    const { control, runnerState, suspend } = fixture();
    suspend.status = status;
    (suspend as Record<string, unknown>).result = result;
    expect(pendingPluginRunnerSuspend(control, identity)).toBeNull();
    expect(inspectPluginRunnerCheckpointSettlement(control, identity, runnerState)).toBe("not_settled");
  });

  it.each(Object.keys(identity))("refuses another %s in the retained Runner", field => {
    const { control, runnerState } = fixture();
    runnerState[field] = "different";
    expect(inspectPluginRunnerCheckpointSettlement(control, identity, runnerState)).toBe("identity_mismatch");
  });

  it("prefers identity_mismatch over not_settled when a checkpoint is both foreign and unsettled", () => {
    const { control, runnerState } = fixture();
    Object.assign(runnerState, { turnId: "different", lifecycle: "ready", outbox: [{ sourceSeq: 1 }] });
    expect(inspectPluginRunnerCheckpointSettlement(control, identity, runnerState)).toBe("identity_mismatch");
  });

  it.each([
    ["no completion receipt", { processedCommands: {} }],
    ["an unexecuted shutdown", { lastControllerCommandSeq: 1 }],
    ["a Runner that is still ready", { lifecycle: "ready" }],
    ["undelivered events", { outbox: [{ sourceSeq: 1 }] }],
    ["unfinished provider cleanup", { pendingProviderCleanup: { commandType: "runner.suspend" } }],
    ["an unfinished authority transition", { warmTransition: {} }],
    ["a different terminal fence", { pendingTerminalDelivery: { commandType: "turn.stop" } }],
  ] as const)("refuses %s", (_label, patch) => {
    const { control, runnerState } = fixture();
    Object.assign(runnerState, patch);
    expect(inspectPluginRunnerCheckpointSettlement(control, identity, runnerState)).toBe("not_settled");
  });

  it.each([
    { commandId: "different-command" }, { controllerSeq: 1 }, { commandType: "turn.stop" }, { status: "failed" },
  ])("refuses a contradictory completed command: %j", patch => {
    const { control, runnerState, receipt } = fixture();
    Object.assign(receipt, patch);
    expect(inspectPluginRunnerCheckpointSettlement(control, identity, runnerState)).toBe("not_settled");
  });

  it.each([2, 3])("refuses a second Runner receipt at controller sequence %s", controllerSeq => {
    const { control, runnerState, receipt } = fixture();
    runnerState.processedCommands = { [receipt.commandId]: receipt, other: { ...receipt, commandId: "other", controllerSeq } };
    expect(inspectPluginRunnerCheckpointSettlement(control, identity, runnerState)).toBe("not_settled");
  });

  it.each(["turn.start", "runner.drain", "session.snapshot"])("leaves an unresolved %s to its existing recovery", type => {
    const { control, suspend } = fixture();
    suspend.type = type;
    expect(pendingPluginRunnerSuspend(control, identity)).toBeNull();
  });

  it("refuses new work, duplicate commands and a missing terminal before reading a checkpoint", () => {
    const { control, suspend } = fixture();
    const malformed = [
      { ...control, commands: [...control.commands, { ...suspend, commandId: "later", controllerSeq: 3, type: "turn.start" }] },
      { ...control, commands: [...control.commands, { ...suspend }] },
      { ...control, committedEvents: [] },
      { ...control, committedEvents: [...control.committedEvents, { eventType: "turn.started", envelope: { ...identity } }] },
      { ...control, warmTransition: {} },
      { ...control, stagedRunAttachment: {} },
    ];
    for (const journal of malformed) expect(pendingPluginRunnerSuspend(journal, identity)).toBeNull();
  });

  it("tolerates an unexecuted trailing recovery-probe runner.drain after a settled terminal journal", () => {
    const control = {
      identity,
      commands: [
        { commandId: "prepare", controllerSeq: 1, type: "run.prepare", status: "completed" },
        { commandId: "turn-start", controllerSeq: 2, type: "turn.start", status: "completed" },
        { commandId: "command_resume_probe_abc123", controllerSeq: 3, type: "runner.drain", status: "pending", payload: {} },
      ],
      committedEvents: [{ eventType: "run.terminal", envelope: { ...identity } }],
    };
    expect(isSettledRemoteWarmControlState(control, identity)).toBe(true);
    expect(pendingPluginRunnerSuspend(control, identity)).toBeNull();
  });

  it("tolerates a definitively failed trailing recovery-probe runner.drain after a settled terminal journal", () => {
    const failedProbe = {
      commandId: "command_resume_probe_901f68200ad84d8b82313e2d89f3e56f",
      controllerSeq: 3,
      type: "runner.drain",
      status: "failed",
      payload: {},
      result: {
        commandId: "command_resume_probe_901f68200ad84d8b82313e2d89f3e56f",
        commandType: "runner.drain",
        controllerSeq: 3,
        status: "failed",
        result: {
          code: "command_execution_failed",
          message: "failed to resume Codex provider: failed to start codex provider: Codex thread/resume response timed out",
        },
      },
    };
    const control = {
      identity,
      commands: [
        { commandId: "prepare", controllerSeq: 1, type: "run.prepare", status: "completed" },
        { commandId: "turn-start", controllerSeq: 2, type: "turn.start", status: "completed" },
        failedProbe,
      ],
      committedEvents: [{ eventType: "run.terminal", envelope: { ...identity } }],
    };
    expect(isSettledRemoteWarmControlState(control, identity)).toBe(true);
    expect(pendingPluginRunnerSuspend(control, identity)).toBeNull();
  });

  it("keeps failing closed on non-probe, non-trailing, indeterminate, or malformed runner.drain commands in settled check", () => {
    const baseCommands = [
      { commandId: "prepare", controllerSeq: 1, type: "run.prepare", status: "completed" },
      { commandId: "turn-start", controllerSeq: 2, type: "turn.start", status: "completed" },
    ];
    const settledEvents = [{ eventType: "run.terminal", envelope: { ...identity } }];
    const failedResult = (overrides: Record<string, unknown> = {}) => ({
      commandId: "command_resume_probe_1",
      commandType: "runner.drain",
      controllerSeq: 3,
      status: "failed",
      result: { code: "command_execution_failed", message: "provider resume timed out" },
      ...overrides,
    });
    const unsafe = [
      [...baseCommands, { commandId: "command_close_drain_1", controllerSeq: 3, type: "runner.drain", status: "pending", payload: {} }],
      [...baseCommands, { commandId: "command_close_drain_1", controllerSeq: 3, type: "runner.drain", status: "failed", payload: {}, result: failedResult({ commandId: "command_close_drain_1" }) }],
      [...baseCommands, { commandId: "command_resume_probe_1", controllerSeq: 3, type: "runner.drain", status: "failed", payload: {} }],
      [...baseCommands, { commandId: "command_resume_probe_1", controllerSeq: 3, type: "runner.drain", status: "failed", payload: {}, result: { code: "execution_indeterminate" } }],
      [...baseCommands, { commandId: "command_resume_probe_1", controllerSeq: 3, type: "runner.drain", status: "failed", payload: {}, result: { code: " execution_indeterminate " } }],
      [...baseCommands, { commandId: "command_resume_probe_1", controllerSeq: 3, type: "runner.drain", status: "failed", payload: {}, result: failedResult({ result: { code: "execution_indeterminate" } }) }],
      [...baseCommands, { commandId: "command_resume_probe_1", controllerSeq: 3, type: "runner.drain", status: "failed", payload: {}, result: failedResult({ result: { code: "  execution_indeterminate\t" } }) }],
      [...baseCommands, { commandId: "command_resume_probe_1", controllerSeq: 3, type: "runner.drain", status: "failed", payload: {}, result: failedResult({ status: "completed" }) }],
      [...baseCommands, { commandId: "command_resume_probe_1", controllerSeq: 3, type: "runner.drain", status: "failed", payload: {}, result: failedResult({ commandId: "command_resume_probe_other" }) }],
      [...baseCommands, { commandId: "command_resume_probe_1", controllerSeq: 3, type: "runner.drain", status: "failed", payload: {}, result: failedResult({ commandType: "runner.suspend" }) }],
      [...baseCommands, { commandId: "command_resume_probe_1", controllerSeq: 3, type: "runner.drain", status: "failed", payload: {}, result: failedResult({ controllerSeq: 4 }) }],
      [...baseCommands, { commandId: "command_resume_probe_1", controllerSeq: 3, type: "runner.drain", status: "failed", payload: { extra: true }, result: failedResult() }],
      [...baseCommands, { commandId: "command_resume_probe_1", controllerSeq: 3, type: "runner.drain", status: "failed", payload: {}, result: failedResult() },
        { commandId: "turn-later", controllerSeq: 4, type: "turn.start", status: "completed" }],
      [...baseCommands, { commandId: "command_resume_probe_1", controllerSeq: 3, type: "runner.suspend", status: "failed", payload: {}, result: failedResult({ commandType: "runner.suspend" }) }],
      [...baseCommands, { commandId: "command_resume_probe_1", controllerSeq: 3, type: "runner.drain", status: "indeterminate", payload: {} }],
      [...baseCommands, { commandId: "command_resume_probe_1", controllerSeq: 3, type: "runner.drain", status: "pending", payload: { extra: true } }],
      [...baseCommands, { commandId: "command_resume_probe_1", controllerSeq: 3, type: "runner.drain", status: "pending", payload: {}, result: { ok: true } }],
      [...baseCommands, { commandId: "command_resume_probe_1", controllerSeq: 3, type: "runner.drain", status: "pending", payload: {} },
        { commandId: "turn-later", controllerSeq: 4, type: "turn.start", status: "completed" }],
      [...baseCommands, { commandId: "command_resume_probe_1", controllerSeq: 3, type: "session.open", status: "pending", payload: {} }],
    ];
    for (const commands of unsafe) {
      expect(isSettledRemoteWarmControlState({ identity, commands, committedEvents: settledEvents }, identity)).toBe(false);
    }
    expect(isSettledRemoteWarmControlState({
      identity,
      commands: [...baseCommands, { commandId: "command_resume_probe_1", controllerSeq: 3, type: "runner.drain", status: "pending", payload: {} }],
      committedEvents: [],
    }, identity)).toBe(false);
    expect(isSettledRemoteWarmControlState({
      identity,
      commands: [...baseCommands, { commandId: "command_resume_probe_1", controllerSeq: 3, type: "runner.drain", status: "pending", payload: {} }],
      committedEvents: [...settledEvents, { eventType: "turn.started", envelope: { ...identity } }],
    }, identity)).toBe(false);
  });

  it("recovers a pending runner.suspend followed by an unexecuted or definitively failed trailing recovery-probe runner.drain", () => {
    for (const trailing of [
      {
        commandId: "command_resume_probe_abc123",
        controllerSeq: 3,
        type: "runner.drain",
        status: "pending",
        result: null,
        payload: {},
      },
      {
        commandId: "command_resume_probe_901f68200ad84d8b82313e2d89f3e56f",
        controllerSeq: 3,
        type: "runner.drain",
        status: "failed",
        payload: {},
        result: {
          commandId: "command_resume_probe_901f68200ad84d8b82313e2d89f3e56f",
          commandType: "runner.drain",
          controllerSeq: 3,
          status: "failed",
          result: { code: "command_execution_failed", message: "Codex thread/resume response timed out" },
        },
      },
    ]) {
      const { control, runnerState, suspend } = fixture();
      control.commands.push(trailing as never);
      expect(pendingPluginRunnerSuspend(control, identity)).toBe(suspend);
      expect(inspectPluginRunnerCheckpointSettlement(control, identity, runnerState)).toBe("settled");

      runnerState.pendingTerminalDelivery = null;
      expect(inspectPluginRunnerCheckpointSettlement(control, identity, runnerState)).toBe("settled");
    }
  });

  it("keeps failing closed when runner.suspend is followed by non-probe or session.open trailing commands", () => {
    for (const trailing of [
      { commandId: "command_close_drain_1", controllerSeq: 3, type: "runner.drain", status: "pending", result: null, payload: {} },
      { commandId: "command_resume_probe_open", controllerSeq: 3, type: "session.open", status: "pending", result: null, payload: {} },
      { commandId: "command_resume_probe_payload", controllerSeq: 3, type: "runner.drain", status: "pending", result: null, payload: { mode: "bad" } },
    ]) {
      const { control, runnerState } = fixture();
      control.commands.push(trailing as never);
      expect(pendingPluginRunnerSuspend(control, identity)).toBeNull();
      expect(inspectPluginRunnerCheckpointSettlement(control, identity, runnerState)).toBe("not_settled");
    }
  });

  function stoppedStartup() {
    const { suspend, runnerState } = fixture();
    suspend.status = "completed";
    const attach = { commandId: "attach", controllerSeq: 1, type: "run.attach", status: "completed", result: null };
    const control: Record<string, unknown> = { schema: "paperclip.runner.durable.control-plane-state.v1", identity: { ...identity },
      connectionCount: 1, ackedSourceSeq: 2, commands: [attach, suspend],
      committedEvents: ["session.resumed", "run.attached"].map((eventType, index) => ({ sourceSeq: index + 1, eventType, envelope: { ...identity } })) };
    return { control, runnerState, attach, suspend };
  }

  it("settles a run that was stopped after it attached and before its first turn", () => {
    const { control, runnerState, suspend } = stoppedStartup();
    expect(isSettledRemoteWarmControlState(control, identity)).toBe(false);
    expect(isSettledPluginRunnerControlState(control, identity)).toBe(true);
    expect(inspectPluginRunnerCheckpointSettlement(control, identity, runnerState)).toBe("settled");
    suspend.status = "pending";
    expect(pendingPluginRunnerSuspend(control, identity)).toBe(suspend);
    expect(inspectPluginRunnerCheckpointSettlement(control, identity, runnerState)).toBe("settled");
  });

  it.each([
    ["whose attachment never finished", (value: ReturnType<typeof stoppedStartup>) => { value.attach.status = "pending"; }],
    ["that never attached", (value: ReturnType<typeof stoppedStartup>) => { value.control.commands = [value.suspend]; }],
    ["that was sent a turn", (value: ReturnType<typeof stoppedStartup>) => {
      (value.control.commands as unknown[]).push({ commandId: "turn", controllerSeq: 3, type: "turn.start", status: "completed", result: null });
    }],
    ["that recorded turn activity", (value: ReturnType<typeof stoppedStartup>) => {
      (value.control.committedEvents as Array<{ eventType: string }>)[1]!.eventType = "turn.started";
    }],
    ["with unacknowledged events", (value: ReturnType<typeof stoppedStartup>) => { value.control.ackedSourceSeq = 1; }],
    ["with another identity", (value: ReturnType<typeof stoppedStartup>) => { value.control.identity = { ...identity, turnId: "other" }; }],
  ] as const)("does not settle a stopped startup %s", (_label, change) => {
    const value = stoppedStartup();
    change(value);
    expect(isSettledPluginRunnerControlState(value.control, identity)).toBe(false);
    expect(inspectPluginRunnerCheckpointSettlement(value.control, identity, value.runnerState)).not.toBe("settled");
  });
});
