import { existsSync } from "node:fs";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { createRunnerdCodexTransport, createRunnerProviderLaunch, defaultCapabilityRunnerdBinary,
  runnerLaunchRequirementsDigest, readRunnerdArtifactBinding, type RunnerProcessLaunchSpec, type RunnerProviderLaunchRequirements } from "@paperclipai/paperclip-runner";
import { createPluginRunnerTaskOwner } from "./plugin-runner-task.js";
import { inspectPluginRunnerCheckpointSettlement, pendingPluginRunnerSuspend } from "./plugin-runner-checkpoint-recovery.js";

const fakeCodex = resolve(import.meta.dirname, "../../../../packages/paperclip-runner/runner/target/debug/fake-codex-app-server");

it.skipIf(!existsSync(defaultCapabilityRunnerdBinary()) || !existsSync(fakeCodex))(
  "keeps the current plugin owner through a real ordinary warm attachment", async () => {
    const root = await mkdtemp(join(tmpdir(), "plugin-warm-owner-")), calls = join(root, "calls");
    const source = { runnerInstanceId: "warm-runner", environmentLeaseId: "warm-lease", runId: "first-run",
      normalizedSessionId: "warm-session", turnId: "first-turn", itemId: "first-item" };
    const target = { ...source, runId: "second-run", turnId: "second-turn", itemId: "second-item" };
    let spec: RunnerProcessLaunchSpec | undefined, child: ReturnType<typeof spawn> | undefined;
    let submits = 0, stopped = false;
    const task = async (operation: unknown): Promise<unknown> => {
      const op = operation as { kind: string; requirements: RunnerProviderLaunchRequirements; configurationId: string; provider: string };
      if (op.kind === "prepare") return { kind: "prepared", taskId: "warm-task", launch: {
        configurationId: `configuration-${op.requirements.identity.runId}`, requirementsDigest: runnerLaunchRequirementsDigest(op.requirements),
        provider: createRunnerProviderLaunch(op.requirements, { options: { codexArgs: ["--state-file", join(root, "fake.json"), "--call-log", calls, "--record-process-start"] },
          root, cwd: root, codexHome: join(root, "codex-home"), codexCommand: fakeCodex, providerNodeCommand: process.execPath,
          opencodeProxyPath: "", acpxSidecarPath: "" }),
      } };
      if (op.kind === "check_project_auth") return { kind: "project_auth", taskId: "warm-task", configurationId: op.configurationId, provider: op.provider, allowed: true };
      if (op.kind === "submit") {
        submits++;
        child = spawn(spec!.command, [...spec!.args], { cwd: spec!.cwd, env: spec!.environment, stdio: "ignore", detached: true });
      }
      if (op.kind === "stop") { stopped = true; if (child?.pid) process.kill(-child.pid, "SIGTERM"); }
      if (op.kind === "status") return { kind: "status", taskId: "warm-task", phase: stopped ? "cancelled" : "running",
        executionStopped: stopped && child?.exitCode != null, sessionStateAvailable: false };
      if (op.kind === "describe") return { kind: "description", taskId: "warm-task", warmTaskVersion: 1,
        runner: { version: "fixture", digest: `sha256:${"a".repeat(64)}` } };
      return { kind: "accepted", taskId: "warm-task" };
    };
    const input = { taskId: "warm-task", task, harness: "codex", projectIds: [], projectAuthCheckVersion: 1 as const,
      authorityRunId: source.runId, accountIdentity: "synthetic-account", warmTaskVersion: 1 as const, pollMs: 5 };
    const owner = createPluginRunnerTaskOwner(input);
    const launcher = owner.driver.runnerProcessLauncher!;
    const cores = new Set<import("@paperclipai/paperclip-runner").DurablePrpControlPlane>();
    const bundle = createRunnerdCodexTransport({ ...owner.driver,
      get authorityRunId() { return owner.driver.authorityRunId; },
      runnerProcessLauncher: next => { spec = next; return launcher(next); },
      stateDirectory: root, runnerBinary: defaultCapabilityRunnerdBinary(), runnerArtifact: readRunnerdArtifactBinding(defaultCapabilityRunnerdBinary()), prpIdentity: source,
      codexCommand: fakeCodex, lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
      // This fixture isolates ordinary owner rotation from hosted ingress timing.
      controlPlaneRegistration: async core => {
        if (!cores.has(core)) { cores.add(core); await core.start(); }
        return { connectUrl: core.connectUrl, release: () => {} };
      },
    });
    try {
      const opened = await bundle.transport.request("thread/start", { cwd: root, dynamicTools: [] });
      const turn = async () => {
        await bundle.transport.request("turn/start", { input: [{ type: "text", text: "Complete once." }] });
        for await (const event of bundle.transport.notifications()) if (event.method === "turn/completed") return;
        throw new Error("Warm fixture ended without completion");
      };
      await turn();
      const pid = child!.pid;
      owner.rebind({ ...input, authorityRunId: target.runId });
      await bundle.transport.attachRun!(target);
      await turn();
      const retained = await bundle.transport.request("thread/read", {});
      expect(retained.thread).toMatchObject({ id: (opened.thread as { id: string }).id });
      expect(child!.pid).toBe(pid); expect(submits).toBe(1);
      const methods = (await readFile(calls, "utf8")).trim().split(/\r?\n/);
      expect(methods.filter(method => method === "process-start")).toHaveLength(1);
      expect(methods.filter(method => method === "turn/start")).toHaveLength(2);
    } finally {
      const providerPid = bundle.evidence().providerPid;
      await bundle.detachControllerForRestart().catch(() => undefined);
      for (const pid of [providerPid, child?.pid]) if (pid) try { process.kill(-pid, "SIGKILL"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
      for (const core of cores) await core.stop();
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000,
);

it.skipIf(!existsSync(defaultCapabilityRunnerdBinary()) || !existsSync(fakeCodex)).each([false, true])(
  "retains a real per-turn plugin Runner session across close (suspend acknowledgement lost=%s)", async lostAcknowledgement => {
    const root = await mkdtemp(join(tmpdir(), "plugin-per-turn-owner-")), calls = join(root, "calls");
    const runnerStateDir = join(root, "runner-state");
    const identity = { runnerInstanceId: "per-turn-runner", environmentLeaseId: "per-turn-lease", runId: "per-turn-run",
      normalizedSessionId: "per-turn-session", turnId: "per-turn-turn", itemId: "per-turn-item" };
    let spec: RunnerProcessLaunchSpec | undefined, child: ReturnType<typeof spawn> | undefined;
    let exited = false, runningObserved = false, turnActive = false, midTurnStatusCalls = 0;
    const retained = { count: 0 };
    const task = async (operation: unknown): Promise<unknown> => {
      const op = operation as { kind: string; requirements: RunnerProviderLaunchRequirements; configurationId: string; provider: string };
      if (op.kind === "prepare") return { kind: "prepared", taskId: "per-turn-task", launch: {
        configurationId: `configuration-${op.requirements.identity.runId}`, requirementsDigest: runnerLaunchRequirementsDigest(op.requirements),
        provider: createRunnerProviderLaunch(op.requirements, { options: { codexArgs: ["--state-file", join(root, "fake.json"), "--call-log", calls, "--durable-turn-ids"] },
          root, cwd: root, codexHome: join(root, "codex-home"), codexCommand: fakeCodex, providerNodeCommand: process.execPath,
          opencodeProxyPath: "", acpxSidecarPath: "" }),
      } };
      if (op.kind === "check_project_auth") return { kind: "project_auth", taskId: "per-turn-task", configurationId: op.configurationId, provider: op.provider, allowed: true };
      if (op.kind === "submit") {
        exited = false;
        child = spawn(spec!.command, [...spec!.args], { cwd: spec!.cwd, env: spec!.environment, stdio: "ignore", detached: true });
        child.once("exit", () => { exited = true; });
        return { kind: "accepted", taskId: "per-turn-task" };
      }
      if (op.kind === "stop") {
        if (child?.pid && !exited) try { process.kill(-child.pid, "SIGTERM"); } catch { /* already exited */ }
        return { kind: "accepted", taskId: "per-turn-task" };
      }
      if (op.kind === "status") {
        if (turnActive) {
          midTurnStatusCalls++;
          throw new Error("Launcher status unreachable during active turn");
        }
        runningObserved = true;
        return { kind: "status", taskId: "per-turn-task", phase: exited ? "completed" : "running",
          ...(exited ? { exitCode: child?.exitCode ?? 0 } : {}), executionStopped: exited, sessionStateAvailable: exited };
      }
      if (op.kind === "read_state") {
        return { kind: "state", taskId: "per-turn-task", state: JSON.parse(await readFile(join(runnerStateDir, "runner-state.json"), "utf8")) };
      }
      if (op.kind === "archive_state") {
        const archiveKey = (op as unknown as { archiveKey: string }).archiveKey;
        const statePath = join(runnerStateDir, "runner-state.json");
        const archivedPath = join(runnerStateDir, `archive-${archiveKey}.json`);
        try { await rename(statePath, archivedPath); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        return { kind: "state", taskId: "per-turn-task", state: JSON.parse(await readFile(archivedPath, "utf8")) };
      }
      return { kind: "accepted", taskId: "per-turn-task" };
    };
    const owner = createPluginRunnerTaskOwner({
      taskId: "per-turn-task", task, harness: "codex", projectIds: [], projectAuthCheckVersion: 1,
      authorityRunId: identity.runId, pollMs: 5, onSessionRetained: async () => { retained.count++; },
    });
    const launcher = owner.driver.runnerProcessLauncher!;
    const cores = new Set<import("@paperclipai/paperclip-runner").DurablePrpControlPlane>();
    const bundle = createRunnerdCodexTransport({ ...owner.driver,
      runnerStateDirectory: runnerStateDir,
      runnerProcessLauncher: next => { spec = next; return launcher(next); },
      stateDirectory: join(root, "controller"), runnerBinary: defaultCapabilityRunnerdBinary(),
      runnerArtifact: readRunnerdArtifactBinding(defaultCapabilityRunnerdBinary()), prpIdentity: identity,
      codexCommand: fakeCodex, lifecyclePolicy: { mode: "per_turn", idleTimeoutMs: null },
      controlPlaneRegistration: async (core, regIdentity, signal) => {
        if (!cores.has(core)) { cores.add(core); await core.start(); }
        const inner = await owner.driver.controlPlaneRegistration!(core, regIdentity, signal);
        return {
          connectUrl: core.connectUrl,
          get failure() { return inner.failure; },
          checkpoint: inner.checkpoint,
          quiesce: inner.quiesce,
          release: inner.release,
        };
      },
    });
    try {
      const opened = (await bundle.transport.request("thread/start", { cwd: root, dynamicTools: [],
        completionContract: { revision: "1", criterionIds: ["objective"] } })).thread as { id: string; sessionId: string };
      expect(runningObserved).toBe(true);
      turnActive = true;
      await bundle.transport.request("turn/start", { input: [{ type: "text", text: "Complete once." }] });
      for await (const event of bundle.transport.notifications()) {
        if (event.method === "turn/completed") break;
      }
      await new Promise(resolve => setTimeout(resolve, 25));
      expect(midTurnStatusCalls).toBe(0);
      turnActive = false;

      const closeStartedAt = Date.now();
      await bundle.transport.close();
      expect(Date.now() - closeStartedAt).toBeLessThan(5_000);
      expect(retained.count).toBe(1);

      const controlPath = join(root, "controller", "control-plane", "control-plane-state.json");
      const runnerPath = join(runnerStateDir, "runner-state.json");
      const control = JSON.parse(await readFile(controlPath, "utf8"));
      const runnerState = JSON.parse(await readFile(runnerPath, "utf8"));
      const journalSummary = JSON.stringify({ identity: control.identity,
        events: control.committedEvents.map((event: { eventType: string }) => event.eventType),
        commands: control.commands.map((command: { type: string; status: string }) => ({ type: command.type, status: command.status })) });
      if (lostAcknowledgement) {
        const suspend = control.commands.at(-1);
        expect(suspend.type).toBe("runner.suspend");
        expect(runnerState.processedCommands[suspend.commandId].status).toBe("completed");
        suspend.status = "pending";
        suspend.result = null;
        runnerState.pendingTerminalDelivery = { commandId: suspend.commandId, controllerSeq: suspend.controllerSeq,
          commandType: suspend.type, lifecycle: "suspended" };
        expect(pendingPluginRunnerSuspend(control, identity), journalSummary).not.toBeNull();
        await writeFile(controlPath, JSON.stringify(control));
        await writeFile(runnerPath, JSON.stringify(runnerState));
      }
      expect(inspectPluginRunnerCheckpointSettlement(control, identity, runnerState), journalSummary).toBe("settled");

      // Resume the retained per-turn session on a second run and verify thread continuity.
      const nextIdentity = { ...identity, runId: "per-turn-run-2", turnId: "per-turn-turn-2", itemId: "per-turn-item-2" };
      const nextOwner = createPluginRunnerTaskOwner({
        taskId: "per-turn-task", task, harness: "codex", projectIds: [], projectAuthCheckVersion: 1,
        authorityRunId: nextIdentity.runId, resumeFrom: "per-turn-task", priorIdentity: identity, pollMs: 5,
      });
      const nextLauncher = nextOwner.driver.runnerProcessLauncher!;
      const resumed = createRunnerdCodexTransport({ ...nextOwner.driver,
        runnerStateDirectory: runnerStateDir,
        runnerProcessLauncher: next => { spec = next; return nextLauncher(next); },
        stateDirectory: join(root, "controller"), runnerBinary: defaultCapabilityRunnerdBinary(),
        runnerArtifact: readRunnerdArtifactBinding(defaultCapabilityRunnerdBinary()), prpIdentity: nextIdentity,
        resumeProviderSession: { driverSessionId: opened.id, providerSessionId: opened.sessionId } as never,
        codexCommand: fakeCodex, lifecyclePolicy: { mode: "per_turn", idleTimeoutMs: null },
        controlPlaneRegistration: async (core, regIdentity, signal) => {
          if (!cores.has(core)) { cores.add(core); await core.start(); }
          const inner = await nextOwner.driver.controlPlaneRegistration!(core, regIdentity, signal);
          return {
            connectUrl: core.connectUrl,
            get failure() { return inner.failure; },
            checkpoint: inner.checkpoint,
            quiesce: inner.quiesce,
            release: inner.release,
          };
        },
      });
      try {
        const readThread = await resumed.transport.request("thread/read", {});
        expect(readThread.thread).toMatchObject({ id: opened.id, sessionId: opened.sessionId });
        turnActive = true;
        await resumed.transport.request("turn/start", { input: [{ type: "text", text: "Complete second turn." }] });
        for await (const event of resumed.transport.notifications()) {
          if (event.method === "turn/completed") break;
        }
        expect(midTurnStatusCalls).toBe(0);
        turnActive = false;
      } finally {
        turnActive = false;
        await resumed.transport.close();
      }
      const methods = (await readFile(calls, "utf8")).trim().split(/\r?\n/);
      expect(methods.filter(method => method === "turn/start")).toHaveLength(2);
    } finally {
      turnActive = false;
      const providerPid = bundle.evidence().providerPid;
      await bundle.transport.close().catch(() => undefined);
      for (const pid of [providerPid, child?.pid]) if (pid) try { process.kill(-pid, "SIGKILL"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
      for (const core of cores) await core.stop();
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000,
);
