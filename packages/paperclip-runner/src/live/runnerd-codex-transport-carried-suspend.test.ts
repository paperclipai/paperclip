import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createCapabilityRunnerdCodexTransport, runnerdRecoveryInternals } from "./runnerd-codex-transport.js";
import { defaultCapabilityRunnerdBinary, fakeCodex, fakeCodexArgs } from "../../test/support/runnerd-transport.js";

/**
 * A server freeze while the controller suspends a finished turn can stop the
 * runner inside `runner.suspend`: the runner journaled the command, its
 * outcome is not recorded, and the controller still lists it as pending. The
 * next same-run attempt starts a new runner. That runner settles the old
 * suspend from the welcome (as `execution_indeterminate`; it never runs it
 * again), records `suspended` and exits with code 0 before it accepts any of
 * this attempt's commands. The attempt restarts the runner in place once, and
 * the resume completes in the same attempt without another provider turn.
 *
 * `fenced` is the state a released build can leave: the controller already
 * recorded the suspend as failed and the runner kept its terminal fence. The
 * next runner reconciles that fence, keeps a provider cleanup fence and exits.
 * That runner would refuse new work, so the attempt is not restarted in place:
 * any exit without the exact proof keeps the earlier failure.
 */
it.each(["journaled", "fenced"] as const)("restarts in place only a runner that settled the previous attempt's suspend (%s)", async (mode) => {
  const root = await mkdtemp(join(tmpdir(), "runnerd-carried-suspend-"));
  const callsPath = join(root, "calls.log");
  const identity = {
    runnerInstanceId: "carried-suspend-runner",
    environmentLeaseId: "carried-suspend-lease",
    runId: "carried-suspend-run",
    normalizedSessionId: "carried-suspend-session",
    turnId: "carried-suspend-turn",
    itemId: "carried-suspend-item",
  };
  const options = {
    runnerBinary: defaultCapabilityRunnerdBinary(),
    codexCommand: fakeCodex,
    codexArgs: fakeCodexArgs(root, "--call-log", callsPath),
    stateDirectory: root,
  };
  const kill = (pid: number | null | undefined) => {
    if (!pid) return;
    try { process.kill(pid, "SIGKILL"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  };
  const first = createCapabilityRunnerdCodexTransport({ ...options, prpIdentity: identity });
  let resumed: ReturnType<typeof createCapabilityRunnerdCodexTransport> | undefined;
  try {
    const opened = await first.transport.request("thread/start", { cwd: tmpdir(), dynamicTools: [] });
    const openedThread = opened.thread as { id: string; sessionId: string };
    const thread = { id: openedThread.id, sessionId: openedThread.sessionId };
    await first.transport.close();

    // Rewrite both journals to the moment of the freeze: the runner journaled
    // the suspend before its effect; the controller never saw its result.
    const controlPath = join(root, "control-plane", "control-plane-state.json");
    const control = JSON.parse(await readFile(controlPath, "utf8"));
    const suspend = control.commands.findLast((command: { type: string }) => command.type === "runner.suspend");
    expect(suspend).toMatchObject({ status: "completed" });
    expect(control.commands.at(-1).commandId).toBe(suspend.commandId);
    const indeterminate = { code: "execution_indeterminate", message: "runner recovered after journaling this command; it will not execute twice" };
    Object.assign(suspend, mode === "journaled" ? { status: "pending", result: null } : {
      status: "failed",
      result: { commandId: suspend.commandId, controllerSeq: suspend.controllerSeq, commandType: "runner.suspend",
        status: "failed", result: indeterminate },
    });
    await writeFile(controlPath, JSON.stringify(control));
    const runnerPath = join(root, "runner", "runner-state.json");
    const runner = JSON.parse(await readFile(runnerPath, "utf8"));
    expect(runner.lastControllerCommandSeq).toBe(suspend.controllerSeq);
    runner.processedCommands[suspend.commandId] = {
      ...runner.processedCommands[suspend.commandId],
      ...(mode === "journaled"
        ? { status: "pending", result: { code: "execution_indeterminate", message: "command was journaled before its effect" } }
        : { status: "indeterminate", result: indeterminate }),
    };
    runner.lifecycle = mode === "journaled" ? "ready" : "suspended";
    runner.pendingTerminalDelivery = mode === "journaled" ? null : {
      commandId: suspend.commandId, controllerSeq: suspend.controllerSeq, commandType: "runner.suspend", lifecycle: "suspended",
    };
    await writeFile(runnerPath, JSON.stringify(runner));
    const callsBefore = (await readFile(callsPath, "utf8")).trim().split(/\r?\n/);

    resumed = createCapabilityRunnerdCodexTransport({
      ...options,
      prpIdentity: identity,
      resumeProviderSession: { driverSessionId: thread.id, providerSessionId: thread.sessionId },
    });
    if (mode === "fenced") {
      await expect(resumed.transport.request("thread/read", {})).rejects.toThrow(
        "runnerd exited unexpectedly with code 0",
      );
      expect(resumed.evidence().diagnostics).not.toContain(
        "runner settled a suspend left by an earlier attempt and exited; restarting it in place",
      );
      return;
    }
    expect((await resumed.transport.request("thread/read", {})).thread).toMatchObject(thread);
    expect(resumed.evidence().diagnostics).toContain(
      "runner settled a suspend left by an earlier attempt and exited; restarting it in place",
    );
    const recovered = JSON.parse(await readFile(controlPath, "utf8"));
    expect(recovered.commands.find((command: { commandId: string }) => command.commandId === suspend.commandId))
      .toMatchObject({ status: "failed", result: { result: { code: "execution_indeterminate" } } });
    const calls = (await readFile(callsPath, "utf8")).trim().split(/\r?\n/).slice(callsBefore.length);
    expect(calls.filter(call => call === "turn/start")).toHaveLength(0);
  } finally {
    await Promise.allSettled([first.transport.close(), resumed?.transport.close()]);
    for (const bundle of [first, resumed]) {
      const evidence = bundle?.evidence();
      kill(evidence?.runnerPid);
      kill(evidence?.providerPid);
    }
    await vi.waitFor(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

it("restarts only for the exact settled suspend left by an earlier attempt", () => {
  const prove = runnerdRecoveryInternals.carriedSuspendSettlementProven;
  const identity = {
    runnerInstanceId: "runner", environmentLeaseId: "lease", runId: "run",
    normalizedSessionId: "session", turnId: "turn", itemId: "item",
  };
  const runnerState = (overrides: Record<string, unknown> = {}) => ({
    schema: "paperclip.runner.durable.state.v1", ...identity, lifecycle: "suspended",
    pendingTerminalDelivery: null, pendingProviderCleanup: null, lastControllerCommandSeq: 3,
    processedCommands: { suspend: { commandId: "suspend", controllerSeq: 3, commandType: "runner.suspend", status: "indeterminate" } },
    ...overrides,
  });
  const commands = (overrides: Record<string, unknown> = {}, later: Record<string, unknown>[] = []) => [
    { commandId: "prepare", controllerSeq: 1, type: "run.prepare", status: "completed" },
    { commandId: "turn", controllerSeq: 2, type: "turn.start", status: "completed" },
    { commandId: "suspend", controllerSeq: 3, type: "runner.suspend", status: "failed", ...overrides },
    { commandId: "probe", controllerSeq: 4, type: "runner.drain", status: "pending" },
    ...later,
  ] as { commandId: string; controllerSeq: number; type: string; status: string }[];
  const proven = (state = runnerState(), journal = commands(), carriedCommandCount = 3) =>
    prove({ runnerState: state, identity, commands: journal, carriedCommandCount });

  expect(proven()).toBe(true);
  // This attempt queued the suspend, as a normal close does.
  expect(proven(runnerState(), commands(), 2)).toBe(false);
  // The controller has not settled it yet.
  expect(proven(runnerState(), commands({ status: "pending" }))).toBe(false);
  // The last command is not a suspend.
  expect(proven(runnerState(), commands({ type: "runner.shutdown" }))).toBe(false);
  // The runner went on to a command of this attempt.
  expect(proven(runnerState({ lastControllerCommandSeq: 4 }))).toBe(false);
  expect(proven(runnerState(), commands({}, []).map(command =>
    command.commandId === "probe" ? { ...command, status: "completed" } : command))).toBe(false);
  // The runner did not rest cleanly suspended.
  expect(proven(runnerState({ lifecycle: "ready" }))).toBe(false);
  expect(proven(runnerState({ pendingTerminalDelivery: { commandId: "suspend" } }))).toBe(false);
  expect(proven(runnerState({ pendingProviderCleanup: { commandId: "suspend" } }))).toBe(false);
  // The runner's receipt names another command or another authority.
  expect(proven(runnerState({ processedCommands: { suspend: { commandId: "suspend", controllerSeq: 3,
    commandType: "runner.shutdown", status: "completed" } } }))).toBe(false);
  expect(proven(runnerState({ processedCommands: {} }))).toBe(false);
  expect(proven(runnerState({ runId: "other-run" }))).toBe(false);
});

it("recovers a staged follow-up after carried-suspend reconciliation leaves pendingProviderCleanup", async () => {
  const root = await mkdtemp(join(tmpdir(), "runnerd-staged-cleanup-"));
  const callsPath = join(root, "calls.log");
  const sourceIdentity = {
    runnerInstanceId: "staged-cleanup-runner",
    environmentLeaseId: "staged-cleanup-lease",
    runId: "staged-cleanup-source-run",
    normalizedSessionId: "staged-cleanup-session",
    turnId: "staged-cleanup-source-turn",
    itemId: "staged-cleanup-source-item",
  };
  const targetIdentity = {
    ...sourceIdentity,
    runId: "staged-cleanup-target-run",
    turnId: "staged-cleanup-target-turn",
    itemId: "staged-cleanup-target-item",
  };
  const options = {
    runnerBinary: defaultCapabilityRunnerdBinary(),
    codexCommand: fakeCodex,
    codexArgs: fakeCodexArgs(root, "--call-log", callsPath),
    stateDirectory: root,
    lifecyclePolicy: { mode: "warm" as const, idleTimeoutMs: 60_000 },
  };
  const kill = (pid: number | null | undefined) => {
    if (!pid) return;
    try { process.kill(pid, "SIGKILL"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  };
  const first = createCapabilityRunnerdCodexTransport({ ...options, prpIdentity: sourceIdentity });
  let attempt1: ReturnType<typeof createCapabilityRunnerdCodexTransport> | undefined;
  let attempt2: ReturnType<typeof createCapabilityRunnerdCodexTransport> | undefined;
  try {
    const opened = await first.transport.request("thread/start", { cwd: tmpdir(), dynamicTools: [] });
    const openedThread = opened.thread as { id: string; sessionId: string };
    const thread = { id: openedThread.id, sessionId: openedThread.sessionId };
    await first.transport.close();

    // Leave runner-state in the fenced undelivered runner.suspend state with
    // codex-provider-state still at session_open (no turn.stop before suspend).
    const controlPath = join(root, "control-plane", "control-plane-state.json");
    const control = JSON.parse(await readFile(controlPath, "utf8"));
    const suspend = control.commands.findLast((command: { type: string }) => command.type === "runner.suspend");
    expect(suspend).toMatchObject({ status: "completed" });
    Object.assign(suspend, {
      status: "failed",
      result: {
        commandId: suspend.commandId,
        controllerSeq: suspend.controllerSeq,
        commandType: "runner.suspend",
        status: "failed",
        result: { code: "execution_indeterminate", message: "controller lost ack before suspend completed" },
      },
    });
    await writeFile(controlPath, JSON.stringify(control));

    const runnerPath = join(root, "runner", "runner-state.json");
    const runner = JSON.parse(await readFile(runnerPath, "utf8"));
    expect(runner.lastControllerCommandSeq).toBe(suspend.controllerSeq);
    runner.processedCommands[suspend.commandId] = {
      ...runner.processedCommands[suspend.commandId],
      status: "indeterminate",
      result: { code: "execution_indeterminate", message: "controller lost ack before suspend completed" },
    };
    runner.lifecycle = "suspended";
    runner.pendingTerminalDelivery = {
      commandId: suspend.commandId,
      controllerSeq: suspend.controllerSeq,
      commandType: "runner.suspend",
      lifecycle: "suspended",
    };
    await writeFile(runnerPath, JSON.stringify(runner));

    const readRunnerState = async () => JSON.parse(await readFile(runnerPath, "utf8"));
    const stagedOptions = {
      ...options,
      prpIdentity: targetIdentity,
      resumeProviderSession: { driverSessionId: thread.id, providerSessionId: thread.sessionId },
      prepareExternalRunnerState: async () => undefined,
      readRunnerState,
      onStagedRunAttachment: async () => undefined,
    };

    // Attempt 1 queues session.open and stages the target run attachment,
    // while runnerd reconciles pendingTerminalDelivery -> pendingProviderCleanup and exits 0.
    attempt1 = createCapabilityRunnerdCodexTransport(stagedOptions);
    await expect(attempt1.transport.request("thread/read", {})).rejects.toThrow(
      /runnerd exited/,
    );
    await attempt1.transport.close().catch(() => undefined);

    const afterAttempt1 = await readRunnerState();
    expect(afterAttempt1.lifecycle).toBe("suspended");
    expect(afterAttempt1.pendingTerminalDelivery).toBeNull();
    expect(afterAttempt1.pendingProviderCleanup).toMatchObject({
      commandId: suspend.commandId,
      controllerSeq: suspend.controllerSeq,
      commandType: "runner.suspend",
      lifecycle: "suspended",
    });

    // Attempt 2 retries with pendingProviderCleanup and Attempt 1's unexecuted
    // session.open probe still queued in control-plane-state.json.
    attempt2 = createCapabilityRunnerdCodexTransport(stagedOptions);
    const read = await attempt2.transport.request("thread/read", {});
    expect(read.thread).toMatchObject(thread);

    const turnDone = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for turn/completed")), 10_000);
      void (async () => {
        for await (const event of attempt2!.transport.notifications()) {
          if (event.method === "turn/completed") {
            clearTimeout(timer);
            resolve();
            return;
          }
        }
      })().catch(error => {
        clearTimeout(timer);
        reject(error);
      });
    });
    await attempt2.transport.request("turn/start", {
      input: [{ type: "text", text: "Continue after provider cleanup" }],
    });
    await turnDone;

    const finalRunner = await readRunnerState();
    expect(finalRunner.pendingProviderCleanup ?? null).toBeNull();
    expect(finalRunner.runId).toBe(targetIdentity.runId);
  } finally {
    await Promise.allSettled([first.transport.close(), attempt1?.transport.close(), attempt2?.transport.close()]);
    for (const bundle of [first, attempt1, attempt2]) {
      const evidence = bundle?.evidence();
      kill(evidence?.runnerPid);
      kill(evidence?.providerPid);
    }
    await vi.waitFor(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
}, 45_000);

it("recovers across a crash after cleanup turn.stop begins before pendingProviderCleanup clears", async () => {
  const root = await mkdtemp(join(tmpdir(), "runnerd-staged-stop-crash-"));
  const callsPath = join(root, "calls.log");
  const sourceIdentity = {
    runnerInstanceId: "staged-stop-crash-runner",
    environmentLeaseId: "staged-stop-crash-lease",
    runId: "staged-stop-crash-source-run",
    normalizedSessionId: "staged-stop-crash-session",
    turnId: "staged-stop-crash-source-turn",
    itemId: "staged-stop-crash-source-item",
  };
  const targetIdentity = {
    ...sourceIdentity,
    runId: "staged-stop-crash-target-run",
    turnId: "staged-stop-crash-target-turn",
    itemId: "staged-stop-crash-target-item",
  };
  const options = {
    runnerBinary: defaultCapabilityRunnerdBinary(),
    codexCommand: fakeCodex,
    codexArgs: fakeCodexArgs(root, "--call-log", callsPath),
    stateDirectory: root,
    lifecyclePolicy: { mode: "warm" as const, idleTimeoutMs: 60_000 },
  };
  const kill = (pid: number | null | undefined) => {
    if (!pid) return;
    try { process.kill(pid, "SIGKILL"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  };
  const first = createCapabilityRunnerdCodexTransport({ ...options, prpIdentity: sourceIdentity });
  let attempt1: ReturnType<typeof createCapabilityRunnerdCodexTransport> | undefined;
  let attempt3: ReturnType<typeof createCapabilityRunnerdCodexTransport> | undefined;
  try {
    const opened = await first.transport.request("thread/start", { cwd: tmpdir(), dynamicTools: [] });
    const openedThread = opened.thread as { id: string; sessionId: string };
    const thread = { id: openedThread.id, sessionId: openedThread.sessionId };
    await first.transport.close();

    const controlPath = join(root, "control-plane", "control-plane-state.json");
    const control = JSON.parse(await readFile(controlPath, "utf8"));
    const suspend = control.commands.findLast((command: { type: string }) => command.type === "runner.suspend");
    expect(suspend).toMatchObject({ status: "completed" });
    Object.assign(suspend, {
      status: "failed",
      result: {
        commandId: suspend.commandId,
        controllerSeq: suspend.controllerSeq,
        commandType: "runner.suspend",
        status: "failed",
        result: { code: "execution_indeterminate", message: "controller lost ack before suspend completed" },
      },
    });
    await writeFile(controlPath, JSON.stringify(control));

    const runnerPath = join(root, "runner", "runner-state.json");
    const runner = JSON.parse(await readFile(runnerPath, "utf8"));
    runner.processedCommands[suspend.commandId] = {
      ...runner.processedCommands[suspend.commandId],
      status: "indeterminate",
      result: { code: "execution_indeterminate", message: "controller lost ack before suspend completed" },
    };
    runner.lifecycle = "suspended";
    runner.pendingTerminalDelivery = {
      commandId: suspend.commandId,
      controllerSeq: suspend.controllerSeq,
      commandType: "runner.suspend",
      lifecycle: "suspended",
    };
    await writeFile(runnerPath, JSON.stringify(runner));

    const readRunnerState = async () => JSON.parse(await readFile(runnerPath, "utf8"));
    const stagedOptions = {
      ...options,
      prpIdentity: targetIdentity,
      resumeProviderSession: { driverSessionId: thread.id, providerSessionId: thread.sessionId },
      prepareExternalRunnerState: async () => undefined,
      readRunnerState,
      onStagedRunAttachment: async () => undefined,
    };

    // Attempt 1 reconciles pendingTerminalDelivery into pendingProviderCleanup and exits 0.
    attempt1 = createCapabilityRunnerdCodexTransport(stagedOptions);
    await expect(attempt1.transport.request("thread/read", {})).rejects.toThrow(/runnerd exited/);
    await attempt1.transport.close().catch(() => undefined);

    // Simulate Attempt 2 dying after runnerd saved lifecycle="ready" and
    // journaled the cleanup turn.stop (begin_command) before clearing pendingProviderCleanup.
    const crashedControl = JSON.parse(await readFile(controlPath, "utf8"));
    const stopSeq = Number(suspend.controllerSeq) + 1;
    const stopCommandId = "cmd_cleanup_stop_crashed";
    crashedControl.commands = crashedControl.commands.filter(
      (command: { controllerSeq: number }) => command.controllerSeq <= Number(suspend.controllerSeq),
    );
    crashedControl.commands.push(
      {
        schema: "paperclip.prp.command.v3",
        commandId: stopCommandId,
        controllerSeq: stopSeq,
        type: "turn.stop",
        payload: {},
        status: "pending",
        issuedAt: "2026-12-11T16:26:01.000Z",
        result: null,
      },
      {
        schema: "paperclip.prp.command.v3",
        commandId: "command_resume_probe_crashed",
        controllerSeq: stopSeq + 1,
        type: "session.open",
        payload: {},
        status: "pending",
        issuedAt: "2026-12-11T16:26:01.000Z",
        result: null,
      },
    );
    await writeFile(controlPath, JSON.stringify(crashedControl));

    const crashedRunner = await readRunnerState();
    crashedRunner.lifecycle = "ready";
    crashedRunner.lastControllerCommandSeq = stopSeq;
    crashedRunner.processedCommands[stopCommandId] = {
      commandId: stopCommandId,
      controllerSeq: stopSeq,
      commandType: "turn.stop",
      status: "pending",
      result: { code: "execution_indeterminate", message: "command was journaled before its effect" },
    };
    crashedRunner.processedCommandFingerprints[stopCommandId] = createHash("sha256")
      .update(
        JSON.stringify({
          commandId: stopCommandId,
          controllerSeq: stopSeq,
          deadlineAt: null,
          issuedAt: "2026-12-11T16:26:01.000Z",
          payload: {},
          precondition: null,
          schema: "paperclip.prp.command.v3",
          type: "turn.stop",
        }),
      )
      .digest("hex");
    await writeFile(runnerPath, JSON.stringify(crashedRunner));

    // Attempt 3 recovers across the interrupted cleanup stop, clears pendingProviderCleanup
    // with a fresh turn.stop at stopSeq + 1, opens the session, and runs the target turn.
    attempt3 = createCapabilityRunnerdCodexTransport(stagedOptions);
    const read = await attempt3.transport.request("thread/read", {});
    expect(read.thread).toMatchObject(thread);

    const turnDone = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for turn/completed")), 10_000);
      void (async () => {
        for await (const event of attempt3!.transport.notifications()) {
          if (event.method === "turn/completed") {
            clearTimeout(timer);
            resolve();
            return;
          }
        }
      })().catch(error => {
        clearTimeout(timer);
        reject(error);
      });
    });
    await attempt3.transport.request("turn/start", {
      input: [{ type: "text", text: "Continue after crashed cleanup stop" }],
    });
    await turnDone;

    const finalRunner = await readRunnerState();
    expect(finalRunner.pendingProviderCleanup ?? null).toBeNull();
    expect(finalRunner.runId).toBe(targetIdentity.runId);
  } finally {
    await Promise.allSettled([first.transport.close(), attempt1?.transport.close(), attempt3?.transport.close()]);
    for (const bundle of [first, attempt1, attempt3]) {
      const evidence = bundle?.evidence();
      kill(evidence?.runnerPid);
      kill(evidence?.providerPid);
    }
    await vi.waitFor(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
}, 45_000);
