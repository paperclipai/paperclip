import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import {
  environmentTaskErrorCodeData,
  environmentTaskResultSchema,
  PluginEnvironmentTaskError,
  readEnvironmentTaskErrorCode,
} from "@paperclipai/plugin-sdk";
import type { RunnerProviderLaunchRequirements } from "@paperclipai/paperclip-runner";
import { QUALIFIED_ACPX_PROFILES, runnerLaunchPreparationDigest, runnerLaunchRunDigest, type RunnerProcessLaunchSpec } from "../../vendor/paperclip-runner/index.js";
import { buildPluginTaskOperationError, readPluginTaskError } from "../plugin-task-error.js";
import {
  PROJECT_AUTH_MAX_ATTEMPTS,
  createPluginRunnerTaskOwner,
  projectAuthRetryBackoffMs,
  verifyPluginRunnerTaskReattachment,
} from "./plugin-runner-task.js";
import { retireResumedPluginRunnerTask } from "./plugin-runner-task-retirement.js";
import { readSettledPluginRunnerTaskExitState } from "./predecessor-retirement.js";
import { NativeExecutionContext } from "./native-execution-context.js";
import { RemoteRunnerRecoveryError, formatStoppedPluginTaskCompletionDiagnostic, readRemoteRunnerRecoveryError } from "./remote-runner-recovery-diagnostics.js";

const sockets = vi.hoisted(() => ({ create: null as (() => unknown) | null }));
vi.mock("ws", async importOriginal => {
  const actual = await importOriginal<typeof import("ws")>();
  const ActualWebSocket = actual.default;
  return {
    ...actual,
    default: Object.assign(
      function MockableWebSocket(this: unknown, ...args: ConstructorParameters<typeof ActualWebSocket>) {
        if (sockets.create) return sockets.create();
        return new ActualWebSocket(...args);
      },
      {
        CONNECTING: ActualWebSocket.CONNECTING,
        OPEN: ActualWebSocket.OPEN,
        CLOSING: ActualWebSocket.CLOSING,
        CLOSED: ActualWebSocket.CLOSED,
      },
    ),
  };
});
const ingress = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("../../realtime/runner-prp-outbound.js", () => ({ connectRunnerPrpIngress: ingress.connect }));
const timerDelays = vi.hoisted(() => ({
  capture: null as number[] | null,
  onDelay: null as ((ms: number) => Promise<void> | void) | null,
}));
vi.mock("node:timers/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:timers/promises")>();
  return {
    ...actual,
    setTimeout: (ms?: number, value?: unknown, options?: unknown) => {
      if (timerDelays.capture && typeof ms === "number") {
        timerDelays.capture.push(ms);
        const hook = timerDelays.onDelay?.(ms);
        return hook ? hook.then(() => value) : Promise.resolve(value);
      }
      return actual.setTimeout(ms, value as never, options as never);
    },
  };
});

class FakeSocket extends EventEmitter {
  readyState: number = WebSocket.CONNECTING;
  send = vi.fn();
  ping = vi.fn();
  terminate = vi.fn(() => {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    this.emit("close", 1006, Buffer.alloc(0));
  });
  close = vi.fn((code?: number) => {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    this.emit("close", code ?? 1000, Buffer.alloc(0));
  });
}

function launchSpec(): RunnerProcessLaunchSpec {
  return { command: "unused", args: [], cwd: "/unused", environment: {}, nativeRunner: {
    identity: { runnerInstanceId: "runner", environmentLeaseId: "lease", runId: "run",
      normalizedSessionId: "session", turnId: "turn", itemId: "item" }, ticket: "synthetic-ticket",
    diagnosticsDirectory: "/controller/private/diagnostics",
    stateDirectory: "/state", runnerVersion: "fixture", runnerDigest: `sha256:${"a".repeat(64)}`,
    maxOutboxBytes: 262144, p0ReserveBytes: 65536, lifecyclePolicy: { mode: "per_turn", idleTimeoutMs: null },
  } };
}

const requirements: RunnerProviderLaunchRequirements = {
  schema: "paperclip.runner.launch-requirements.v1", identity: launchSpec().nativeRunner!.identity,
  provider: "codex", model: "fixture", instructions: "Core policy", runtimeContext: null,
  settings: {}, approvalPolicy: "never", readOnly: false, preparedConversation: false,
  includeCollaborationModeInstructions: false,
};
function launchRequirements(harness: string): RunnerProviderLaunchRequirements {
  return harness === "claude" || harness === "antigravity"
    ? { ...requirements, provider: "acpx", settings: { acpxAgent: harness } }
    : requirements;
}
async function prepare(owner: ReturnType<typeof createPluginRunnerTaskOwner>, current = requirements) {
  await owner.driver.prepareLaunch!(current);
}
function provider() {
  let stopped = false;
  const task = vi.fn(async (operation: any): Promise<unknown> => {
    if (operation.kind === "check_project_auth") return { kind: "project_auth", taskId: "task", allowed: true,
      provider: operation.provider, configurationId: operation.configurationId };
    if (operation.kind === "prepare") return { kind: "prepared", taskId: "task", launch: {
      configurationId: "configuration", requirementsDigest: `sha256:${"a".repeat(64)}`, provider: { kind: "codex" },
    } };
    if (operation.kind === "read_state") return { kind: "state", taskId: "task", state: {
      schema: "paperclip.runner.durable.state.v1", ...operation.identity, lifecycle: "suspended",
    } };
    if (operation.kind === "stop") stopped = true;
    if (operation.kind === "status") return { kind: "status", taskId: "task", phase: stopped ? "cancelled" : "running", executionStopped: stopped, sessionStateAvailable: stopped };
    if (operation.kind === "connection") return { kind: "connection", taskId: "task", endpoint: {
      kind: "authenticated_websocket", websocketUrl: "wss://fixture.example.test/connect", generation: "fixture", secretHeaders: [],
    } };
    return { kind: "accepted", taskId: "task" };
  });
  return { task };
}

describe("plugin native Runner ownership", () => {
  it("requires an explicit physical task binding", () => {
    const { task } = provider();
    expect(() => createPluginRunnerTaskOwner({ task, projectIds: [], harness: "codex" } as never)).toThrow("physical task unavailable");
  });

  it("publishes current trusted recovery authority through warm owner rebind", () => {
    const { task } = provider();
    const input = { taskId: "task", task, projectIds: [], harness: "codex", authorityRunId: "first-owner", adoptIdentity: requirements.identity };
    const owner = createPluginRunnerTaskOwner(input);
    expect(owner.driver.authorityRunId).toBe("first-owner");
    owner.rebind({ ...input, authorityRunId: "next-owner" });
    expect(owner.driver.authorityRunId).toBe("next-owner");
  });
  it.each(["codex", "claude"])("refuses to prepare a predecessor's %s launch", async harness => {
    const { task } = provider();
    const owner = createPluginRunnerTaskOwner({ taskId: "task", task, projectIds: [], harness, authorityRunId: "next",
      resumeFrom: "source-task", priorIdentity: requirements.identity, accountIdentity: "selected-account" });
    await expect(prepare(owner)).rejects.toThrow("source reconciliation unavailable");
    expect(task).not.toHaveBeenCalled();
  });
  it("reuses exact adopted A preparation under current B without a source launch", async () => {
    const { task } = provider();
    const context = new NativeExecutionContext({ binding: { companyId: "company", agentId: "agent", runId: "next" } } as never, 1_000);
    const owner = createPluginRunnerTaskOwner({ taskId: "task", task, projectIds: [], harness: "codex", projectAuthCheckVersion: 1,
      executionContext: context, adoptIdentity: requirements.identity });
    const recovery = { configurationId: "retained-configuration", requirementsDigest: `sha256:${"a".repeat(64)}` as const, provider: { kind: "codex" } };
    try {
      await expect(owner.driver.prepareLaunch!(requirements, recovery)).resolves.toEqual(recovery);
      expect(task.mock.calls.map(([operation]) => operation.kind)).toEqual(["check_project_auth"]);
    } finally { context.finish(); }
  });
  it.each(["same-run", "suspended-predecessor"])("keeps ordinary %s preparation", async mode => {
    const { task } = provider();
    const identity = mode === "same-run" ? requirements.identity : { ...requirements.identity, runId: "next" };
    const owner = createPluginRunnerTaskOwner({ taskId: "task", task, projectIds: [], harness: "codex", projectAuthCheckVersion: 1,
      authorityRunId: identity.runId, priorIdentity: requirements.identity, resumeFrom: "source-task" });
    await prepare(owner, { ...requirements, identity });
    expect(task.mock.calls[0][0]).toMatchObject({ kind: "prepare", resumeFrom: "source-task", requirements: { identity } });
    expect(task.mock.calls[0][0]).not.toHaveProperty("recoveryPurpose");
  });
  it("keeps the resume parent on ordinary repeated preparation after launch", async () => {
    const { task } = provider();
    const owner = createPluginRunnerTaskOwner({ taskId: "task", task, projectIds: [], harness: "codex", projectAuthCheckVersion: 1, pollMs: 1,
      authorityRunId: "run", resumeFrom: "source-task", priorIdentity: requirements.identity });
    await prepare(owner);
    const registration = await owner.registration({} as never, "run");
    try {
      owner.launcher(launchSpec());
      await vi.waitFor(() => expect(task.mock.calls.some(([op]) => op.kind === "submit")).toBe(true));
      await prepare(owner);
      expect(task.mock.calls.map(([op]) => op).filter(op => op.kind === "prepare").at(-1)).toMatchObject({ resumeFrom: "source-task" });
    } finally { await registration.release("detach"); }
  });
  it.each(["finish", "rebind"])("does not send startup Stop after the context %s", mode => {
    const context = new NativeExecutionContext({ binding: { companyId: "company", agentId: "agent", runId: "run" } } as never, 1_000);
    const next = new NativeExecutionContext(context.execution, 1_000);
    const remove = vi.spyOn(context.signal, "removeEventListener");
    const { task } = provider();
    const input = { taskId: "task", task, projectIds: [], harness: "codex", executionContext: context, adoptIdentity: requirements.identity };
    const owner = createPluginRunnerTaskOwner(input);
    try {
      if (mode === "finish") context.finish();
      else { owner.rebind({ ...input, executionContext: next }); expect(remove).toHaveBeenCalledWith("abort", expect.any(Function)); }
      context.abort(new Error("later lease loss"));
      expect(task).not.toHaveBeenCalled();
    } finally { context.finish(); next.finish(); }
  });
  it("rechecks revoked grants for unchanged project IDs before adopting retained resources", async () => {
    const { task } = provider();
    const perform = task.getMockImplementation()!;
    let allowed = true;
    task.mockImplementation(async op => op.kind === "check_project_auth"
      ? { ...await perform(op) as object, allowed } : perform(op));
    const input = { taskId: "task", task, projectIds: ["project-retained"], harness: "codex", projectAuthCheckVersion: 1 as const,
      adoptIdentity: requirements.identity };
    const owner = createPluginRunnerTaskOwner(input);
    await owner.driver.authorizeRunnerAdoption!("retained-configuration", requirements.identity);
    allowed = false;
    owner.rebind({ ...input });
    await expect(owner.driver.authorizeRunnerAdoption!("retained-configuration", requirements.identity)).rejects.toThrow("project authentication conflicts");
    expect(task.mock.calls.map(([op]) => op)).toEqual(Array(2).fill({ kind: "check_project_auth",
      configurationId: "retained-configuration", provider: "openai", projectIds: ["project-retained"] }));
  });
  it.each(["identity", "unsupported", "released", "late-release"])("refuses adoption authorization after %s", async mode => {
    const { task } = provider();
    const perform = task.getMockImplementation()!;
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    task.mockImplementation(async op => { if (mode === "late-release" && op.kind === "check_project_auth") await gate; return perform(op); });
    const owner = createPluginRunnerTaskOwner({ taskId: "task", task, projectIds: ["project-current"], harness: "codex",
      projectAuthCheckVersion: mode === "unsupported" ? undefined : 1, adoptIdentity: requirements.identity });
    const registration = await owner.registration({} as never, "run");
    if (mode === "released") await registration.release("detach");
    const attempt = owner.driver.authorizeRunnerAdoption!("retained-configuration",
      mode === "identity" ? { ...requirements.identity, runId: "unrelated" } : requirements.identity);
    const rejection = expect(attempt).rejects.toThrow(mode === "identity" ? "identity mismatch"
      : mode === "unsupported" ? "validation unavailable" : "preparation cancelled");
    if (mode === "late-release") { await registration.release("detach"); finish(); }
    await rejection;
    await registration.release("detach");
    expect(task.mock.calls.map(([op]) => op.kind)).toEqual(mode === "late-release" ? ["check_project_auth"] : []);
  });
  it("adopts the saved task and detaches without preparing, submitting, or stopping it", async () => {
    const { task } = provider();
    const close = vi.fn(async () => {});
    ingress.connect.mockReturnValue({ ready: Promise.resolve(), close });
    const owner = createPluginRunnerTaskOwner({ taskId: "task", task, projectIds: [], harness: "codex",
      adoptIdentity: requirements.identity });
    const registration = await owner.registration({} as never, "run");
    registration.activate(); await registration.ready();
    expect(await owner.driver.adoptExistingRunner!.isAlive()).toBe(true);
    expect(owner.driver.adoptExistingRunner!.pid).toBeNull();
    expect(() => owner.launcher(launchSpec())).toThrow("replacement requires a new task lease");
    await registration.release("detach");
    expect(close).toHaveBeenCalledOnce();
    expect(task.mock.calls.map(([op]) => op.kind)).toEqual(["status", "read_state", "connection", "status"]);
  });
  it.each(["stopped", "wrong-identity", "revoked", "cancelled"])("refuses adoption when the saved task is %s", async mode => {
    const { task } = provider();
    const perform = task.getMockImplementation()!;
    const abort = new AbortController();
    task.mockImplementation(async op => {
      if (mode === "revoked" && op.kind === "read_state") throw new Error("execution lease is not active");
      const result = await perform(op) as any;
      if (mode === "stopped" && op.kind === "status") result.executionStopped = true;
      if (mode === "wrong-identity" && op.kind === "read_state") result.state.runId = "other-run";
      if (mode === "cancelled" && op.kind === "read_state") abort.abort();
      return result;
    });
    ingress.connect.mockClear();
    const owner = createPluginRunnerTaskOwner({ taskId: "task", task, projectIds: [], harness: "codex",
      adoptIdentity: requirements.identity });
    const registration = await owner.registration({} as never, "run", abort.signal);
    registration.activate();
    await expect(registration.ready()).rejects.toThrow();
    await registration.release("detach");
    expect(ingress.connect).not.toHaveBeenCalled();
    expect(task.mock.calls.some(([op]) => ["prepare", "submit", "stop", "complete"].includes(op.kind))).toBe(false);
  });
  it("settles an adopted task through confirmed termination and retained-session ownership", async () => {
    const { task } = provider();
    const retained = vi.fn(async () => {});
    ingress.connect.mockReturnValue({ ready: Promise.resolve(), close: async () => {} });
    const owner = createPluginRunnerTaskOwner({ taskId: "task", task, projectIds: [], harness: "codex",
      adoptIdentity: requirements.identity, onSessionRetained: retained });
    const registration = await owner.registration({} as never, "run");
    registration.activate(); await registration.ready();
    await registration.release(); await registration.checkpoint("settled");
    expect(retained).toHaveBeenCalledWith(expect.objectContaining(requirements.identity));
    expect(task.mock.calls.map(([op]) => op.kind)).toEqual(["status", "read_state", "connection", "stop", "status", "read_state", "complete"]);
  });
  it.each(["settled", "unsettled"] as const)("proves retirement independently of %s checkpoint reuse", async settlement => {
    const { task } = provider();
    const retained = vi.fn(async () => {});
    const owner = createPluginRunnerTaskOwner({ taskId: "task", task, projectIds: [], harness: "codex",
      adoptIdentity: requirements.identity, onSessionRetained: retained });
    const registration = await owner.registration({} as never, "run");
    expect(owner.isRetired()).toBe(false);
    await registration.release();
    expect(owner.isRetired()).toBe(false);
    await registration.checkpoint(settlement);
    expect(owner.isRetired()).toBe(true);
    expect(retained).toHaveBeenCalledTimes(settlement === "settled" ? 1 : 0);
    expect(task.mock.calls.map(([op]) => op.kind)).toEqual(settlement === "settled"
      ? ["stop", "status", "read_state", "complete"] : ["stop", "status", "complete"]);
  });

  it.each(["credentials", "read_state", "complete"])("does not prove retirement when %s obligations fail after execution stops", async failingOperation => {
    const { task } = provider();
    const perform = task.getMockImplementation()!;
    task.mockImplementation(async operation => {
      if (operation.kind === failingOperation) throw new Error("handoff failed");
      if (operation.kind === "credentials") return { kind: "credentials", taskId: "task", credential: null };
      return perform(operation);
    });
    const owner = createPluginRunnerTaskOwner({ taskId: "task", task, projectIds: [], harness: "codex", accountIdentity: "account",
      adoptIdentity: requirements.identity, onCredentials: async () => {}, onSessionRetained: async () => {} });
    const registration = await owner.registration({} as never, "run");
    await registration.release();
    await expect(registration.checkpoint("settled")).rejects.toThrow("handoff failed");
    expect(await owner.driver.adoptExistingRunner!.isAlive()).toBe(false);
    expect(owner.isRetired()).toBe(false);
  });

  it("submits only a prepared identity and configuration ID", async () => {
    const { task } = provider();
    const owner = createPluginRunnerTaskOwner({ taskId: "task", projectAuthCheckVersion: 1, task, projectIds: [], harness: "codex", pollMs: 1 });
    expect(() => owner.launcher(launchSpec())).toThrow("requires preparation");
    await prepare(owner);
    expect(task.mock.calls[0][0]).toEqual({ kind: "prepare", requirements, projectIds: [] });
    expect(task.mock.calls[1][0]).toMatchObject({ kind: "check_project_auth", configurationId: "configuration", provider: "openai" });
    expect(() => owner.launcher({ ...launchSpec(), nativeRunner: { ...launchSpec().nativeRunner!,
      identity: { ...requirements.identity, runId: "other" } } })).toThrow("structured per-turn");
    ingress.connect.mockReturnValue({ ready: Promise.resolve(), close: async () => {} });
    const registration = await owner.registration({} as never, "run");
    const handle = owner.launcher(launchSpec());
    registration.activate(); await registration.ready();
    await registration.release(); await registration.checkpoint("unsettled"); await handle.completion;
    expect(task.mock.calls.find(([op]) => op.kind === "submit")?.[0]).toMatchObject({ preparedLaunchId: "configuration" });
  });
  it("omits duplicate project validation only when the provider enforces it at submission", async () => {
    const { task } = provider();
    const perform = task.getMockImplementation()!;
    task.mockImplementation(async op => op.kind === "prepare"
      ? { ...await perform(op) as object, projectAuthCheckAtSubmit: true } : perform(op));
    const owner = createPluginRunnerTaskOwner({ taskId: "task", projectAuthCheckVersion: 1,
      task, projectIds: [], harness: "codex", pollMs: 1 });
    await prepare(owner);
    expect(task.mock.calls.map(([op]) => op.kind)).toEqual(["prepare"]);
    ingress.connect.mockReturnValue({ ready: Promise.resolve(), close: async () => {} });
    const registration = await owner.registration({} as never, "run");
    const handle = owner.launcher(launchSpec());
    registration.activate(); await registration.ready();
    await registration.release(); await registration.checkpoint("unsettled"); await handle.completion;
    expect(task.mock.calls.filter(([op]) => op.kind === "submit")).toHaveLength(1);
    const unsupported = createPluginRunnerTaskOwner({ taskId: "task", task, projectIds: [], harness: "codex" });
    await expect(prepare(unsupported)).rejects.toThrow("validation unavailable");
  });

  it("does not accept a late preparation after task release", async () => {
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const { task } = provider(); const perform = task.getMockImplementation()!;
    task.mockImplementation(async op => { if (op.kind === "prepare") await gate; return perform(op); });
    const owner = createPluginRunnerTaskOwner({ taskId: "task", projectAuthCheckVersion: 1, task, projectIds: [], harness: "codex" });
    const prepared = prepare(owner);
    const registration = await owner.registration({} as never, "run");
    await registration.release(); finish();
    await expect(prepared).rejects.toThrow("preparation cancelled");
    expect(task.mock.calls.some(([op]) => op.kind === "submit")).toBe(false);
  });
  it("sends Stop before a late preparation can publish a launch", async () => {
    const context = new NativeExecutionContext({ binding: { companyId: "company", agentId: "agent", runId: "run" } } as never, 1_000);
    const { task } = provider(), perform = task.getMockImplementation()!;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    task.mockImplementation(async operation => { if (operation.kind === "prepare") await gate; return perform(operation); });
    const owner = createPluginRunnerTaskOwner({ taskId: "task", task, projectIds: [], harness: "codex", projectAuthCheckVersion: 1, executionContext: context });
    const preparing = prepare(owner);
    await vi.waitFor(() => expect(task).toHaveBeenCalledWith(expect.objectContaining({ kind: "prepare" }), { expectedTaskId: "task" }));
    context.abort(new Error("operator Stop"));
    expect(task).toHaveBeenCalledWith({ kind: "stop" }, { expectedTaskId: "task" });
    release();
    await expect(preparing).rejects.toThrow("preparation cancelled");
    expect(task.mock.calls.some(([operation]) => ["check_project_auth", "connection", "submit"].includes(operation.kind))).toBe(false);
    context.finish();
  });
  it.each(["unsupported", "denied", "wrong-configuration", "wrong-provider"])("withholds credentials when project validation is %s", async mode => {
    const { task } = provider(); const perform = task.getMockImplementation()!;
    task.mockImplementation(async op => op.kind === "check_project_auth"
      ? { kind: "project_auth", taskId: "task", allowed: mode !== "denied",
          configurationId: mode === "wrong-configuration" ? "other" : op.configurationId,
          provider: mode === "wrong-provider" ? "anthropic" : op.provider } : perform(op));
    const owner = createPluginRunnerTaskOwner({ taskId: "task", task, projectIds: [], harness: "codex",
      projectAuthCheckVersion: mode === "unsupported" ? undefined : 1,
      credentialIdentity: "revision", accountIdentity: "account", credential: { type: "auth-file", provider: "codex", content: '{"OPENAI_API_KEY":"never-transfer"}' } });
    await expect(prepare(owner)).rejects.toThrow(mode === "unsupported" ? "validation unavailable" : "conflicts");
    expect(() => owner.launcher(launchSpec())).toThrow("requires preparation");
    expect(JSON.stringify(task.mock.calls)).not.toContain("never-transfer");
    expect(task.mock.calls.some(([op]) => op.kind === "submit")).toBe(false);
  });
  it("rejects an installed account when the plugin lacks project validation", async () => {
    const { task } = provider();
    const owner = createPluginRunnerTaskOwner({ taskId: "task", task, projectIds: [], harness: "codex" });
    await expect(prepare(owner)).rejects.toThrow("validation unavailable");
    expect(task.mock.calls.some(([op]) => op.kind === "submit")).toBe(false);
  });
  it("collects refreshed credentials after process termination and before releasing task grants", async () => {
    const { task } = provider();
    const perform = task.getMockImplementation()!;
    const credential = { type: "auth-file" as const, provider: "codex" as const, content: '{"OPENAI_API_KEY":"fixture-key"}' };
    let copied = false;
    task.mockImplementation(async operation => {
      if (operation.kind === "credentials") {
        expect(task.mock.calls.some(([op]) => op.kind === "stop")).toBe(true);
        return { kind: "credentials", taskId: "task", credential };
      }
      if (operation.kind === "complete") expect(copied).toBe(true);
      return perform(operation);
    });
    ingress.connect.mockReturnValue({ ready: Promise.resolve(), close: async () => {} });
    const owner = createPluginRunnerTaskOwner({ taskId: "task", projectAuthCheckVersion: 1, task, projectIds: [], harness: "codex", credential,
      credentialIdentity: "revision", accountIdentity: "stable-account", pollMs: 1,
      onCredentials: async value => { expect(value).toEqual(credential); copied = true; } });
    await prepare(owner);
    const registration = await owner.registration({} as never, "run");
    const process = owner.launcher(launchSpec()); registration.activate(); await registration.ready();
    expect(task.mock.calls.find(([op]) => op.kind === "submit")?.[0]).toMatchObject({ credential, credentialIdentity: "revision", accountIdentity: "stable-account" });
    await registration.release(); await registration.checkpoint("settled"); await process.completion;
    expect(copied).toBe(true);
  });
  it("retains grants when the credential handoff fails", async () => {
    const { task } = provider();
    const perform = task.getMockImplementation()!;
    task.mockImplementation(async op => op.kind === "credentials" ? { kind: "credentials", taskId: "task", credential: { type: "auth-file", provider: "codex", content: "{}" } } : perform(op));
    ingress.connect.mockReturnValue({ ready: Promise.resolve(), close: async () => {} });
    const owner = createPluginRunnerTaskOwner({ taskId: "task", projectAuthCheckVersion: 1, task, projectIds: [], harness: "codex", accountIdentity: "account", pollMs: 1,
      onCredentials: async () => { throw new Error("credential handoff failed"); } });
    await prepare(owner);
    const registration = await owner.registration({} as never, "run");
    const process = owner.launcher(launchSpec()); registration.activate(); await registration.ready(); await registration.release();
    await expect(registration.checkpoint("settled")).rejects.toThrow("credential handoff failed");
    await process.completion;
    expect(task.mock.calls.some(([op]) => op.kind === "complete")).toBe(false);
  });

  it.each([false, true])("records retained sessions after startup status failures (retry exhausted: %s)", async exhausted => {
    const { task } = provider();
    const perform = task.getMockImplementation()!;
    let failStatus = true;
    let clock = Date.now();
    const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
    task.mockImplementation(async operation => {
      if (operation.kind === "stop") failStatus = false;
      if (operation.kind === "status" && failStatus) {
        failStatus = exhausted;
        if (exhausted) clock += 16_000;
        throw new Error("status connection lost");
      }
      return perform(operation);
    });
    ingress.connect.mockReturnValue({ ready: Promise.resolve(), close: async () => {} });
    const checkpoint = vi.fn(async () => {});
    const owner = createPluginRunnerTaskOwner({ taskId: "task", projectAuthCheckVersion: 1, task, projectIds: [], harness: "codex", onSessionRetained: checkpoint, pollMs: 1,
      });
    await prepare(owner);
    const registration = await owner.registration({} as never, "run");
    const handle = owner.launcher(launchSpec());
    const completed = vi.fn(); void handle.completion.then(completed);
    try {
      registration.activate();
      if (exhausted) {
        await expect(registration.ready()).rejects.toThrow("status unavailable");
        await expect(registration.failure).rejects.toThrow("reconcile the saved task");
      } else {
        await registration.ready();
        expect(failStatus).toBe(false);
      }
      expect(handle.restart).toBeNull();
      expect(completed).not.toHaveBeenCalled();
      await registration.release(); await registration.checkpoint("settled");
      await expect(handle.completion).resolves.toMatchObject({ code: 1 });
      expect(checkpoint).toHaveBeenCalledOnce();
      expect(task.mock.calls.filter(([op]) => op.kind === "submit")).toHaveLength(1);
      expect(task.mock.calls.filter(([op]) => op.kind === "complete")).toHaveLength(1);
    } finally { now.mockRestore(); handle.child.kill(); }
  });

  it("does not poll Launcher status or fail an active per-turn task during a mid-turn status outage", async () => {
    const { task } = provider();
    const perform = task.getMockImplementation()!;
    let failStatus = false;
    let naturalExit = false;
    let clock = Date.now();
    const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
    task.mockImplementation(async operation => {
      if (operation.kind === "status") {
        if (failStatus) {
          clock += 16_000;
          throw new Error("status connection lost during Launcher rollout");
        }
        if (naturalExit) {
          return { kind: "status", taskId: "task", phase: "completed", exitCode: 0, executionStopped: true, sessionStateAvailable: true };
        }
      }
      return perform(operation);
    });
    const quiesce = vi.fn();
    const close = vi.fn(async () => {});
    ingress.connect.mockReset().mockReturnValue({ ready: Promise.resolve(), failure: new Promise<never>(() => {}), quiesce, close });
    const checkpoint = vi.fn(async () => {});
    const owner = createPluginRunnerTaskOwner({
      taskId: "task",
      projectAuthCheckVersion: 1,
      task,
      projectIds: [],
      harness: "antigravity",
      onSessionRetained: checkpoint,
      pollMs: 1,
    });
    await prepare(owner, launchRequirements("antigravity"));
    const registration = await owner.registration({} as never, "run");
    let unexpectedFailure: unknown = null;
    void registration.failure.catch(error => { unexpectedFailure = error; });
    const handle = owner.launcher(launchSpec());
    try {
      registration.activate();
      await registration.ready();
      const statusCallsAtReady = task.mock.calls.filter(([op]) => op.kind === "status").length;
      failStatus = true;
      await new Promise(resolve => setTimeout(resolve, 15));
      expect(unexpectedFailure).toBeNull();
      expect(task.mock.calls.filter(([op]) => op.kind === "status")).toHaveLength(statusCallsAtReady);

      // Launcher recovers before the per-turn Runner commits its close suspend and exits.
      failStatus = false;
      naturalExit = true;
      registration.quiesce();
      expect(quiesce).toHaveBeenCalledOnce();
      await expect(handle.completion).resolves.toMatchObject({ code: 0 });
      await registration.release();
      await registration.checkpoint("settled");
      expect(unexpectedFailure).toBeNull();
      expect(checkpoint).toHaveBeenCalledOnce();
      expect(task.mock.calls.filter(([op]) => op.kind === "complete")).toHaveLength(1);
    } finally {
      now.mockRestore();
      handle.child.kill();
    }
  });

  it("confirms process exit on the first post-auth PRP redial when the sandbox Runner crashed mid-turn without failing on transient status errors", async () => {
    const actualOutbound = await vi.importActual<typeof import("../../realtime/runner-prp-outbound.js")>("../../realtime/runner-prp-outbound.js");
    const { task } = provider();
    const perform = task.getMockImplementation()!;
    let mode: "running" | "transient-error" | "crashed" = "running";
    task.mockImplementation(async operation => {
      if (operation.kind === "status" && mode === "transient-error") {
        throw new Error("Launcher restarting");
      }
      if (operation.kind === "status" && mode === "crashed") {
        return { kind: "status", taskId: "task", phase: "failed", exitCode: 137, executionStopped: true, sessionStateAvailable: false };
      }
      return perform(operation);
    });
    const createdSockets: FakeSocket[] = [];
    sockets.create = () => {
      const socket = new FakeSocket();
      createdSockets.push(socket);
      queueMicrotask(() => {
        if (socket.readyState !== WebSocket.CONNECTING) return;
        socket.readyState = WebSocket.OPEN;
        socket.emit("open");
      });
      return socket;
    };
    let allowAuth = true;
    const authority = {
      connectionLeaseFailure: null,
      attachWireConnection: vi.fn(() => {
        const authenticated = allowAuth;
        return { isAuthenticated: () => authenticated };
      }),
    };
    const observedStates: string[] = [];
    ingress.connect.mockReset().mockImplementation((options: any) =>
      actualOutbound.connectRunnerPrpIngress({
        ...options,
        onStateChange: (state, detail) => {
          observedStates.push(state);
          options.onStateChange?.(state, detail);
        },
      }));
    const owner = createPluginRunnerTaskOwner({ taskId: "task", projectAuthCheckVersion: 1, task, projectIds: [], harness: "antigravity", pollMs: 1 });
    await prepare(owner, launchRequirements("antigravity"));
    const registration = await owner.registration(authority as never, "run");
    let unexpectedFailure: unknown = null;
    void registration.failure.catch(error => { unexpectedFailure = error; });
    try {
      const handle = owner.launcher(launchSpec());
      registration.activate();
      await registration.ready();
      expect(observedStates).toEqual(["connecting", "authenticated"]);
      const statusCallsAtReady = task.mock.calls.filter(([op]) => op.kind === "status").length;
      expect(statusCallsAtReady).toBe(1);
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(task.mock.calls.filter(([op]) => op.kind === "status")).toHaveLength(statusCallsAtReady);
      const completed = vi.fn();
      void handle.completion.then(completed);

      // First post-auth disconnect: connectRunnerPrpIngress resets attempt=0 and emits "connecting".
      mode = "transient-error";
      createdSockets[0]!.terminate();
      await vi.waitFor(() => {
        expect(observedStates).toEqual(["connecting", "authenticated", "connecting", "authenticated"]);
        expect(task.mock.calls.filter(([op]) => op.kind === "status")).toHaveLength(statusCallsAtReady + 1);
      });
      expect(unexpectedFailure).toBeNull();
      expect(completed).not.toHaveBeenCalled();

      // Second post-auth disconnect: proxy accepts the WS upgrade while the crashed Runner never authenticates.
      // Only "connecting" is emitted (never "reconnecting"); the probe must still detect exitCode 137 immediately.
      mode = "crashed";
      allowAuth = false;
      createdSockets[1]!.terminate();
      await expect(handle.completion).resolves.toMatchObject({ code: 137 });
      expect(observedStates).toEqual(["connecting", "authenticated", "connecting", "authenticated", "connecting"]);
      expect(unexpectedFailure).toBeNull();
      await registration.release();
      await registration.checkpoint("unsettled");
    } finally {
      sockets.create = null;
      await registration.release().catch(() => undefined);
    }
  });

  it.each([
    { sessionStateAvailable: false, readStateAvailable: true, identityMismatch: false },
    { sessionStateAvailable: false, readStateAvailable: false, identityMismatch: false },
    { sessionStateAvailable: false, readStateAvailable: true, identityMismatch: true },
    { sessionStateAvailable: true, readStateAvailable: true, identityMismatch: false },
    { sessionStateAvailable: true, readStateAvailable: true, identityMismatch: true },
  ] as const)(
    "captures bounded status and redacted durable state diagnostics in completion stderr on unexpected post-auth stop (sessionStateAvailable=$sessionStateAvailable, readStateAvailable=$readStateAvailable, identityMismatch=$identityMismatch)",
    async ({ sessionStateAvailable, readStateAvailable, identityMismatch }) => {
      const actualOutbound = await vi.importActual<typeof import("../../realtime/runner-prp-outbound.js")>("../../realtime/runner-prp-outbound.js");
      const { task } = provider();
      const perform = task.getMockImplementation()!;
      let crashed = false;
      task.mockImplementation(async operation => {
        if (operation.kind === "status" && crashed) {
          return { kind: "status", taskId: "task", phase: "failed", exitCode: 1, executionStopped: true, sessionStateAvailable };
        }
        if (operation.kind === "read_state" && crashed) {
          if (!readStateAvailable) {
            throw new Error("session state unavailable");
          }
          return {
            kind: "state",
            taskId: "task",
            state: {
              schema: "paperclip.runner.durable.state.v1",
              ...launchSpec().nativeRunner!.identity,
              ...(identityMismatch ? { runId: "foreign-run-id" } : {}),
              lifecycle: sessionStateAvailable ? "failed" : "ready",
              recoverableFailure: identityMismatch ? "foreign_failure" : "transport_reconnect_grace_exceeded",
              diagnostics: [identityMismatch ? "foreign-diagnostic" : "runner stopped after an error: Authorization: Bearer secret-token-value"],
              outbox: [],
            },
          };
        }
        return perform(operation);
      });
      const createdSockets: FakeSocket[] = [];
      sockets.create = () => {
        const socket = new FakeSocket();
        createdSockets.push(socket);
        queueMicrotask(() => {
          if (socket.readyState !== WebSocket.CONNECTING) return;
          socket.readyState = WebSocket.OPEN;
          socket.emit("open");
        });
        return socket;
      };
      let allowAuth = true;
      const authority = {
        connectionLeaseFailure: null,
        attachWireConnection: vi.fn(() => {
          const authenticated = allowAuth;
          return { isAuthenticated: () => authenticated };
        }),
      };
      ingress.connect.mockReset().mockImplementation((options: any) => actualOutbound.connectRunnerPrpIngress(options));
      const owner = createPluginRunnerTaskOwner({ taskId: "task", projectAuthCheckVersion: 1, task, projectIds: [], harness: "antigravity", pollMs: 1 });
      await prepare(owner, launchRequirements("antigravity"));
      const registration = await owner.registration(authority as never, "run");
      void registration.failure.catch(() => undefined);
      try {
        const handle = owner.launcher(launchSpec());
        registration.activate();
        await registration.ready();
        crashed = true;
        allowAuth = false;
        createdSockets[0]!.terminate();
        const result = await handle.completion;
        expect(result.code).toBe(1);
        expect(result.stderr).toContain("phase=failed");
        expect(result.stderr).toContain("exitCode=1");
        expect(result.stderr).toContain(`sessionStateAvailable=${sessionStateAvailable}`);
        if (identityMismatch) {
          expect(result.stderr).toContain("durableState=identity_mismatch");
          expect(result.stderr).not.toContain("foreign_failure");
          expect(result.stderr).not.toContain("foreign-diagnostic");
        } else if (readStateAvailable) {
          expect(result.stderr).toContain(`lifecycle=${sessionStateAvailable ? "failed" : "ready"}`);
          expect(result.stderr).toContain("transport_reconnect_grace_exceeded");
          expect(result.stderr).toContain("runner stopped after an error:");
          expect(result.stderr).not.toContain("secret-token-value");
        } else {
          expect(result.stderr).not.toContain("durableState=read_failed");
          expect(result.stderr).not.toContain("runner stopped after an error:");
        }
      } finally {
        sockets.create = null;
        await registration.release().catch(() => undefined);
      }
    },
  );
  it("sends Stop only once when an aborted execution context is later checkpointed", async () => {
    const context = new NativeExecutionContext({ binding: { companyId: "company", agentId: "agent", runId: "run" } } as never, 1_000);
    const { task } = provider();
    ingress.connect.mockReturnValue({ ready: Promise.resolve(), close: async () => {} });
    const owner = createPluginRunnerTaskOwner({ taskId: "task", projectAuthCheckVersion: 1, task, projectIds: [], harness: "codex", pollMs: 1, executionContext: context });
    await prepare(owner);
    const registration = await owner.registration({} as never, "run");
    const handle = owner.launcher(launchSpec());
    registration.activate();
    await registration.ready();
    context.abort(new Error("operator Stop"));
    await registration.release();
    await registration.checkpoint("unsettled");
    await handle.completion;
    expect(task.mock.calls.filter(([op]) => op.kind === "stop")).toHaveLength(1);
    context.finish();
  });
  it("confirms natural exit on quiesce for an adopted Runner even when the ingress handle omits quiesce", async () => {
    const { task } = provider();
    const perform = task.getMockImplementation()!;
    let naturalExit = false;
    task.mockImplementation(async op => op.kind === "status" && naturalExit
      ? { kind: "status", taskId: "task", phase: "completed", exitCode: 0, executionStopped: true, sessionStateAvailable: true }
      : perform(op));
    ingress.connect.mockReturnValue({ ready: Promise.resolve(), close: async () => {} });
    const owner = createPluginRunnerTaskOwner({
      taskId: "task", task, projectIds: [], harness: "antigravity", projectAuthCheckVersion: 1,
      accountIdentity: "account", adoptIdentity: requirements.identity, pollMs: 1,
    });
    await owner.driver.prepareLaunch!(launchRequirements("antigravity"), { configurationId: "saved", requirementsDigest: `sha256:${"a".repeat(64)}`, provider: {} });
    expect(await owner.driver.adoptExistingRunner!.isAlive()).toBe(true);
    const registration = await owner.registration({} as never, "run");
    registration.activate();
    await registration.ready();
    registration.quiesce();
    naturalExit = true;
    await vi.waitFor(async () => expect(await owner.driver.adoptExistingRunner!.isAlive()).toBe(false));
    expect(task.mock.calls.some(([op]) => op.kind === "stop")).toBe(false);
    await registration.release();
    await registration.checkpoint("settled");
    expect(task.mock.calls.filter(([op]) => op.kind === "stop")).toHaveLength(1);
  });
  it("exposes connection failure before activation and forwards late recovery exhaustion", async () => {
    const { task } = provider();
    let fail!: (error: Error) => void;
    const failure = new Promise<never>((_resolve, reject) => { fail = reject; });
    ingress.connect.mockReturnValue({ ready: Promise.resolve(), failure, close: async () => {} });
    const owner = createPluginRunnerTaskOwner({ taskId: "task", projectAuthCheckVersion: 1, task, projectIds: [], harness: "codex",  pollMs: 1 });
    await prepare(owner);
    const registration = await owner.registration({} as never, "run");
    const observed = registration.failure.catch(error => error);
    const handle = owner.launcher(launchSpec());
    registration.activate(); await registration.ready();
    const error = new Error("runner ingress recovery exhausted"); fail(error);
    expect(await observed).toBe(error);
    expect(task.mock.calls.find(([op]) => op.kind === "stop")).toBeUndefined();
    await registration.release(); await registration.checkpoint("settled"); await handle.completion;
  });
  it("quiesces the Runner's ingress when its exit is committed, before release closes it", async () => {
    const { task } = provider();
    const quiesce = vi.fn();
    const close = vi.fn(async () => {});
    ingress.connect.mockReset().mockReturnValue({ ready: Promise.resolve(), failure: new Promise<never>(() => {}), quiesce, close });
    const owner = createPluginRunnerTaskOwner({ taskId: "task", projectAuthCheckVersion: 1, task, projectIds: [], harness: "codex", pollMs: 1 });
    await prepare(owner);
    const registration = await owner.registration({} as never, "run");
    registration.quiesce();
    const handle = owner.launcher(launchSpec());
    registration.activate(); await registration.ready();
    registration.quiesce();
    expect(quiesce).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
    expect(task.mock.calls.find(([op]) => op.kind === "stop")).toBeUndefined();
    await registration.release(); await registration.checkpoint("settled"); await handle.completion;
    expect(close).toHaveBeenCalledOnce();
  });

  it("surfaces a proven admission rejection without polling or stopping the task", async () => {
    const { task } = provider();
    const perform = task.getMockImplementation()!;
    task.mockImplementation(async op => op.kind === "submit"
      ? { kind: "admission_rejected", taskId: "task", reason: "session_state_unavailable" } : perform(op));
    const owner = createPluginRunnerTaskOwner({ taskId: "task", projectAuthCheckVersion: 1, task, projectIds: [], harness: "codex" });
    await prepare(owner);
    const registration = await owner.registration({} as never, "run");
    const process = owner.launcher(launchSpec());
    registration.activate();
    await expect(registration.ready()).rejects.toThrow("runner_task_admission_rejected: session_state_unavailable");
    await expect(registration.failure).rejects.toThrow("runner_task_admission_rejected: session_state_unavailable");
    await expect(process.completion).resolves.toMatchObject({ code: 1 });
    await registration.checkpoint("unsettled");
    expect(task.mock.calls.map(([op]) => op.kind)).toEqual(["prepare", "check_project_auth", "submit"]);
  });

  it("reconciles a lost submit reply without launching another attempt", async () => {
    const { task } = provider();
    const perform = task.getMockImplementation()!;
    let lost = true, statusLost = true;
    task.mockImplementation(async op => {
      if (op.kind === "submit" && lost) { lost = false; throw new Error("lost submit reply"); }
      if (op.kind === "status" && statusLost) { statusLost = false; throw new Error("status temporarily unavailable"); }
      return perform(op);
    });
    ingress.connect.mockReturnValue({ ready: Promise.resolve(), close: async () => {} });
    const owner = createPluginRunnerTaskOwner({ taskId: "task", projectAuthCheckVersion: 1, task, projectIds: [], harness: "codex",
       pollMs: 1 });
    await prepare(owner);
    const registration = await owner.registration({} as never, "run");
    const process = owner.launcher(launchSpec());
    try {
      registration.activate(); await registration.ready();
      expect(task.mock.calls.filter(([operation]) => operation.kind === "submit")).toHaveLength(1);
      expect(task.mock.calls.find(([operation]) => operation.kind === "submit")?.[0].launch).not.toHaveProperty("diagnosticsDirectory");
      expect(() => owner.launcher(launchSpec())).toThrow("new task lease");
      await registration.release(); await registration.checkpoint("settled"); await process.completion;
      expect(task.mock.calls.filter(([operation]) => operation.kind === "complete")).toHaveLength(1);
    } finally { process.child.kill(); await process.completion.catch(() => {}); }
  });

  it("retains task grants when retention recording fails after route release", async () => {
    const { task } = provider();
    ingress.connect.mockReturnValue({ ready: Promise.resolve(), close: async () => {} });
    const owner = createPluginRunnerTaskOwner({ taskId: "task", projectAuthCheckVersion: 1, task, projectIds: [], harness: "codex", onSessionRetained: async () => { throw new Error("retention write failed"); }, pollMs: 1 });
    await prepare(owner);
    const registration = await owner.registration({} as never, "run");
    const process = owner.launcher(launchSpec());
    registration.activate(); await registration.ready(); await registration.release();
    expect(task.mock.calls.some(([operation]) => operation.kind === "complete")).toBe(false);
    await expect(registration.checkpoint("settled")).rejects.toThrow("retention write failed");
    await process.completion;
    expect(task.mock.calls.some(([operation]) => operation.kind === "complete")).toBe(false);
  });

  it("detaches a controller without stopping its durable task", async () => {
    const { task } = provider();
    const close = vi.fn(async () => {});
    ingress.connect.mockReturnValue({ ready: Promise.resolve(), close });
    const owner = createPluginRunnerTaskOwner({ taskId: "task", projectAuthCheckVersion: 1, task, projectIds: [], harness: "codex",
       pollMs: 1 });
    await prepare(owner);
    const registration = await owner.registration({} as never, "run");
    owner.launcher(launchSpec());
    registration.activate(); await registration.ready(); await registration.release("detach");
    expect(close).toHaveBeenCalledOnce();
    expect(task.mock.calls.some(([operation]) => operation.kind === "stop" || operation.kind === "complete")).toBe(false);
  });

  it("prevents a late submission after cancellation during dispatch recording", async () => {
    let finish!: () => void;
    const prepared = new Promise<void>(resolve => { finish = resolve; });
    const { task } = provider();
    const owner = createPluginRunnerTaskOwner({ taskId: "task", projectAuthCheckVersion: 1, task, projectIds: [], harness: "codex",
      onDispatched: () => prepared, pollMs: 1 });
    await prepare(owner);
    const registration = await owner.registration({} as never, "run");
    const process = owner.launcher(launchSpec());
    registration.activate();
    process.child.kill(); await registration.release(); finish();
    await expect(process.completion).resolves.toMatchObject({ code: 1 });
    await expect(registration.ready()).rejects.toThrow("cancelled");
    expect(task.mock.calls.some(([op]) => op.kind === "submit")).toBe(false);
  });

  it("does not connect a released or aborted startup to the PRP authority", async () => {
    const { task } = provider();
    ingress.connect.mockClear();
    const controller = new AbortController(); controller.abort();
    const owner = createPluginRunnerTaskOwner({ taskId: "task", projectAuthCheckVersion: 1, task, projectIds: [], harness: "codex",
       pollMs: 1 });
    await prepare(owner);
    const registration = await owner.registration({} as never, "run", controller.signal);
    const process = owner.launcher(launchSpec());
    try {
      registration.activate();
      await expect(registration.ready()).rejects.toThrow("cancelled");
      expect(task.mock.calls.filter(([operation]) => operation.kind === "connection")).toHaveLength(0);
      expect(ingress.connect).not.toHaveBeenCalled();
      await registration.release(); await registration.checkpoint("settled"); await process.completion;
    } finally { process.child.kill(); await process.completion.catch(() => {}); }
  });
});


describe("plugin Runner release/resume facade", () => {
  const input = (harness: string) => ({ taskId: "task", projectIds: ["project"], harness,
    warmTaskVersion: 1 as const, releaseResumeVersion: 1 as const,
    accountIdentity: "selected-account", credentialIdentity: "selected-credential",
    adoptIdentity: requirements.identity, authorityRunId: "run" });
  const lifecycleTask = () => vi.fn(async (operation: any): Promise<unknown> => operation.kind === "release"
    ? { kind: "released", taskId: "task" }
    : { kind: "resume", taskId: "task", outcome: "resumed" });

  it.each([true, false])("sends the current Claude credential only for session handoff (%s)", async sessionHandoff => {
    const task = lifecycleTask();
    const environment = { CLAUDE_CODE_OAUTH_TOKEN: "fixture-current-token" };
    const owner = createPluginRunnerTaskOwner({ ...input("claude"), task, sessionHandoff,
      credential: { type: "claude-env", environment } });
    await expect(owner.resume(requirements.identity, "transient-ticket")).resolves.toBe("resumed");
    expect(task).toHaveBeenCalledExactlyOnceWith({
      kind: "resume", identity: requirements.identity, bootstrapTicket: "transient-ticket",
      ...(sessionHandoff ? { handoffCredential: { accountIdentity: "selected-account", environment } } : {}),
    }, { expectedTaskId: "task" });
  });

  it.each([
    ["sends the claimant's Claude credential to a supporting provider", { type: "claude-env" as const, environment: { CLAUDE_CODE_OAUTH_TOKEN: "fixture-current-token" } }, 1 as const, true],
    ["omits the credential when submit would omit it", undefined, 1 as const, false],
    ["omits the credential for a provider without support", { type: "claude-env" as const, environment: { ANTHROPIC_API_KEY: "fixture-current-key" } }, undefined, false],
  ])("%s on resume", async (_label, credential, resumeLaunchInputsVersion, sent) => {
    const task = lifecycleTask();
    const owner = createPluginRunnerTaskOwner({ ...input("claude"), task, resumeLaunchInputsVersion, ...(credential ? { credential } : {}) });
    await expect(owner.resume(requirements.identity, "transient-ticket")).resolves.toBe("resumed");
    expect(task).toHaveBeenCalledExactlyOnceWith({
      kind: "resume", identity: requirements.identity, bootstrapTicket: "transient-ticket",
      ...(sent ? { credential } : {}),
    }, { expectedTaskId: "task" });
  });

  it.each([
    ["reports a relaunched build when the provider supports it", 1 as const, true],
    ["ignores a reported build when the provider never advertised support", undefined, false],
  ])("%s", async (_label, resumeRelaunchedRunnerVersion, reported) => {
    const runner = { version: "0.4.1", digest: `sha256:${"b".repeat(64)}` };
    const task = vi.fn(async (): Promise<unknown> => ({ kind: "resume", taskId: "task", outcome: "resumed", runner }));
    const owner = createPluginRunnerTaskOwner({ ...input("codex"), task, resumeRelaunchedRunnerVersion });
    await expect(owner.resume(requirements.identity, "transient-ticket")).resolves.toEqual(reported ? { outcome: "resumed", runner } : "resumed");
    expect(task).toHaveBeenCalledExactlyOnceWith({
      kind: "resume", identity: requirements.identity, bootstrapTicket: "transient-ticket",
      ...(reported ? { relaunchedRunnerVersion: 1 } : {}),
    }, { expectedTaskId: "task" });
  });

  it.each([
    ["the parked build", undefined],
    ["a relaunched build", { version: "0.4.1", digest: `sha256:${"b".repeat(64)}` }],
  ])("passes the provider's resume outcome through on %s", async (_label, runner) => {
    const task = vi.fn(async (): Promise<unknown> => ({ kind: "resume", taskId: "task", outcome: "resumed", ...(runner ? { runner } : {}) }));
    const owner = createPluginRunnerTaskOwner({ ...input("codex"), task, resumeRelaunchedRunnerVersion: 1 });
    const outcome = await owner.driver.releaseResume!.resume(requirements.identity, "transient-ticket");
    expect(outcome).toEqual(runner ? { outcome: "resumed", runner } : "resumed");
  });

  it("resumes with the credential resolved for the rebound claimant run", async () => {
    const task = lifecycleTask();
    const owner = createPluginRunnerTaskOwner({ ...input("claude"), task, resumeLaunchInputsVersion: 1,
      credential: { type: "claude-env", environment: { CLAUDE_CODE_OAUTH_TOKEN: "fixture-source-token" } } });
    const claimant = { type: "claude-env" as const, environment: { CLAUDE_CODE_OAUTH_TOKEN: "fixture-claimant-token" } };
    owner.rebind({ ...input("claude"), task, resumeLaunchInputsVersion: 1, authorityRunId: "claimant-run", credential: claimant });
    await expect(owner.resume(requirements.identity, "transient-ticket")).resolves.toBe("resumed");
    expect(task).toHaveBeenCalledExactlyOnceWith({
      kind: "resume", identity: requirements.identity, bootstrapTicket: "transient-ticket", credential: claimant,
    }, { expectedTaskId: "task" });
  });

  it.each(["codex", "claude"])("quiesces %s before release and closes only after its ACK", async harness => {
    const { task } = provider();
    const perform = task.getMockImplementation()!;
    const order: string[] = [];
    let acknowledge!: (value: unknown) => void;
    task.mockImplementation(op => {
      if (op.kind !== "release") return perform(op);
      order.push("release");
      return new Promise(resolve => { acknowledge = resolve; });
    });
    const quiesce = vi.fn(() => { order.push("quiesce"); });
    const close = vi.fn(async () => { order.push("close"); });
    ingress.connect.mockReset().mockReturnValue({ ready: Promise.resolve(), quiesce, close });
    const owner = createPluginRunnerTaskOwner({ ...input(harness), task });
    const registration = await owner.registration({} as never, "run");
    registration.activate(); await registration.ready();
    try {
      const releasing = owner.driver.releaseResume!.release(requirements.identity);
      expect(order).toEqual(["quiesce", "release"]);
      expect(close).not.toHaveBeenCalled();
      acknowledge({ kind: "released", taskId: "task" });
      await releasing;
      expect(order).toEqual(["quiesce", "release", "close"]);
      expect(task.mock.calls.at(-1)![0]).toEqual({ kind: "release", identity: requirements.identity });
      expect(ingress.connect).toHaveBeenCalledOnce();
    } finally { await registration.release("detach"); }
  });

  it.each(["codex", "claude"])("keeps an uncertain %s release quiet for an exact retry", async harness => {
    const { task } = provider();
    const perform = task.getMockImplementation()!;
    const lost = new Error("fixture release reply lost");
    let attempts = 0;
    task.mockImplementation(async op => {
      if (op.kind !== "release") return perform(op);
      if (attempts++ === 0) throw lost;
      return { kind: "released", taskId: "task" };
    });
    const quiesce = vi.fn(), close = vi.fn(async () => {});
    ingress.connect.mockReset().mockReturnValue({ ready: Promise.resolve(), quiesce, close });
    const owner = createPluginRunnerTaskOwner({ ...input(harness), task });
    const registration = await owner.registration({} as never, "run");
    registration.activate(); await registration.ready();
    try {
      await expect(owner.driver.releaseResume!.release(requirements.identity)).rejects.toBe(lost);
      expect(quiesce).toHaveBeenCalledOnce();
      expect(close).not.toHaveBeenCalled();
      await owner.driver.releaseResume!.release(requirements.identity);
      expect(quiesce).toHaveBeenCalledTimes(2);
      expect(close).toHaveBeenCalledOnce();
      expect(task.mock.calls.filter(([op]) => op.kind === "release").map(([op]) => op))
        .toEqual([{ kind: "release", identity: requirements.identity }, { kind: "release", identity: requirements.identity }]);
      expect(ingress.connect).toHaveBeenCalledOnce();
    } finally { await registration.release("detach"); }
  });

  it.each(["codex", "claude"])("forwards both %s operations through the current checked owner", async harness => {
    const firstTask = lifecycleTask();
    const currentTask = lifecycleTask();
    const original = { ...input(harness), task: firstTask };
    const owner = createPluginRunnerTaskOwner(original);
    await expect(owner.release(requirements.identity)).resolves.toBeUndefined();
    expect(firstTask).toHaveBeenCalledExactlyOnceWith({ kind: "release", identity: requirements.identity }, { expectedTaskId: "task" });
    expect(() => owner.rebind({ ...original, task: currentTask, authorityRunId: "next", accountIdentity: "changed" })).toThrow("cannot be rebound");
    expect(currentTask).not.toHaveBeenCalled();
    owner.rebind({ ...original, task: currentTask, authorityRunId: "next" });
    await expect(owner.resume(requirements.identity, "transient-ticket")).resolves.toBe("resumed");
    expect(currentTask).toHaveBeenCalledExactlyOnceWith({ kind: "resume", identity: requirements.identity, bootstrapTicket: "transient-ticket" }, { expectedTaskId: "task" });
    currentTask.mockResolvedValueOnce({ kind: "resume", taskId: "task", outcome: "unavailable" });
    await expect(owner.resume(requirements.identity, "transient-ticket")).resolves.toBe("unavailable");
    expect(firstTask).toHaveBeenCalledTimes(1);
  });

  it.each(["codex", "claude"])("requires capability, warm support and account for %s", async harness => {
    for (const missing of ["releaseResumeVersion", "warmTaskVersion", "accountIdentity"] as const) {
      const task = lifecycleTask();
      const owner = createPluginRunnerTaskOwner({ ...input(harness), task, [missing]: undefined });
      await expect(owner.release(requirements.identity)).rejects.toThrow("release/resume unavailable");
      await expect(owner.resume(requirements.identity, "transient-ticket")).rejects.toThrow("release/resume unavailable");
      expect(task).not.toHaveBeenCalled();
    }
  });

  it.each(["released", "detached", "cancelled"] as const)("does not dispatch after the owner is %s", async state => {
    const task = provider().task;
    const context = new NativeExecutionContext({ binding: { companyId: "company", agentId: "agent", runId: "run" } } as never, 1_000);
    const owner = createPluginRunnerTaskOwner({ ...input("codex"), task, executionContext: context });
    try {
      if (state === "cancelled") context.abort(new Error("fixture cancellation"));
      else await (await owner.registration({} as never, "run")).release(state === "detached" ? "detach" : undefined);
      task.mockClear();
      await expect(owner.release(requirements.identity)).rejects.toThrow("operation cancelled");
      await expect(owner.resume(requirements.identity, "transient-ticket")).rejects.toThrow("operation cancelled");
      expect(task).not.toHaveBeenCalled();
    } finally { context.finish(); }
  });

  it.each(["release", "resume"] as const)("does not accept a late %s receipt after detachment", async operation => {
    let reply!: (value: unknown) => void;
    const task = vi.fn(() => new Promise<unknown>(resolve => { reply = resolve; }));
    const owner = createPluginRunnerTaskOwner({ ...input("codex"), task });
    const pending = operation === "release" ? owner.release(requirements.identity) : owner.resume(requirements.identity, "transient-ticket");
    await (await owner.registration({} as never, "run")).release("detach");
    reply(operation === "release" ? { kind: "released", taskId: "task" } : { kind: "resume", taskId: "task", outcome: "resumed" });
    await expect(pending).rejects.toThrow("operation cancelled");
    expect(task).toHaveBeenCalledTimes(1);
  });

  it("can receive unavailable after an observed natural exit", async () => {
    const task = vi.fn(async (operation: any): Promise<unknown> => operation.kind === "status"
      ? { kind: "status", taskId: "task", phase: "completed", executionStopped: true, exitCode: 0 }
      : { kind: "resume", taskId: "task", outcome: "unavailable" });
    const owner = createPluginRunnerTaskOwner({ ...input("codex"), task });
    expect(await owner.driver.adoptExistingRunner!.isAlive()).toBe(false);
    await expect(owner.resume(requirements.identity, "transient-ticket")).resolves.toBe("unavailable");
    expect(task.mock.calls.map(([operation]) => operation.kind)).toEqual(["status", "resume", "status"]);
    expect(owner.retiredBeforeClaim()).toBe(false); // stopped, but no saved session state
  });

  it("records a refused resume as retired only when the exact task stopped with saved session state", async () => {
    for (const [status, retired] of [
      [{ kind: "status", taskId: "task", phase: "cancelled", executionStopped: true, sessionStateAvailable: true }, true],
      [{ kind: "status", taskId: "task", phase: "running", executionStopped: false, sessionStateAvailable: false }, false],
      [new Error("fixture status reply lost"), false],
    ] as const) {
      const task = vi.fn(async (operation: any): Promise<unknown> => {
        if (operation.kind === "resume") return { kind: "resume", taskId: "task", outcome: "unavailable" };
        if (status instanceof Error) throw status;
        return status;
      });
      const owner = createPluginRunnerTaskOwner({ ...input("codex"), task });
      await expect(owner.resume(requirements.identity, "transient-ticket")).resolves.toBe("unavailable");
      expect(owner.retiredBeforeClaim()).toBe(retired);
    }
  });

  it.each(["release", "resume"] as const)("validates exact task and closed %s result", async operation => {
    const task = lifecycleTask();
    const owner = createPluginRunnerTaskOwner({ ...input("codex"), task });
    const invoke = () => operation === "release" ? owner.release(requirements.identity) : owner.resume(requirements.identity, "transient-ticket");
    for (const result of [
      { kind: operation === "release" ? "released" : "resume", taskId: "other-task", ...(operation === "resume" ? { outcome: "resumed" } : {}) },
      { kind: "accepted", taskId: "task" },
      { kind: "resume", taskId: "task", outcome: "unknown" },
    ]) {
      task.mockResolvedValueOnce(result);
      await expect(invoke()).rejects.toThrow();
    }
  });

  it.each(["release", "resume"] as const)("preserves ambiguous %s errors without another operation", async operation => {
    const task = lifecycleTask();
    const owner = createPluginRunnerTaskOwner({ ...input("codex"), task });
    const error = new Error("fixture transport lost its reply");
    task.mockRejectedValueOnce(error);
    await expect(operation === "release" ? owner.release(requirements.identity) : owner.resume(requirements.identity, "transient-ticket")).rejects.toBe(error);
    expect(task).toHaveBeenCalledTimes(1);
  });
});

describe("plugin Runner relaunch as the claimant run", () => {
  const source = requirements.identity;
  const next = { ...source, runId: "next-run", turnId: "turn-next-run", itemId: "item-next-run" };
  const parked = { version: "0.4.0", digest: `sha256:${"c".repeat(64)}` };
  const build = { version: "0.4.1", digest: `sha256:${"b".repeat(64)}` };
  const base = { taskId: "task", projectIds: ["00000000-0000-4000-8000-000000000001"], projectAuthCheckVersion: 1 as const, harness: "codex", warmTaskVersion: 1 as const, releaseResumeVersion: 1 as const,
    accountIdentity: "selected-account", credentialIdentity: "selected-credential" };
  const relaunchSpec = (): RunnerProcessLaunchSpec => {
    const spec = launchSpec();
    return { ...spec, nativeRunner: { ...spec.nativeRunner!, identity: next, lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 } } };
  };
  async function relaunchOwner(resume: (operation: any) => unknown,
    options: { resumeIdentityVersion?: 1; fresh?: true } = { resumeIdentityVersion: 1 }) {
    const { task } = provider();
    const perform = task.getMockImplementation()!;
    task.mockImplementation(async operation => operation.kind === "resume" ? resume(operation) : perform(operation));
    const close = vi.fn(async () => {});
    ingress.connect.mockReset().mockReturnValue({ ready: Promise.resolve(), quiesce: vi.fn(), close });
    const relaunchInput = { ...base, task, authorityRunId: next.runId, resumeRelaunchedRunnerVersion: 1 as const,
      resumeIdentityVersion: options.resumeIdentityVersion, relaunch: { source, runner: parked } };
    const owner = createPluginRunnerTaskOwner(options.fresh ? relaunchInput : { ...base, task, adoptIdentity: source, authorityRunId: source.runId });
    if (!options.fresh) owner.rebind(relaunchInput);
    await prepare(owner, { ...requirements, identity: next });
    const authority = { acceptRelaunchedRunner: vi.fn() };
    const registration = await owner.registration(authority as never, next.runId, undefined, next);
    return { owner, task, authority, registration };
  }

  it("starts the stopped Runner again as the claimant run and accepts the reported build", async () => {
    const { owner, task, authority, registration } = await relaunchOwner(
      () => ({ kind: "resume", taskId: "task", outcome: "resumed", runner: build }));
    expect(owner.driver.relaunchReleasedRunner).toEqual(source);
    expect(owner.driver.adoptExistingRunner).toBeUndefined();
    expect(owner.relaunchMayHaveStarted()).toBe(false);
    owner.launcher(relaunchSpec());
    registration.activate();
    try {
      await registration.ready();
      expect(task.mock.calls.filter(([operation]) => operation.kind === "resume").map(([operation]) => operation)).toEqual([{
        kind: "resume", identity: source, bootstrapTicket: "synthetic-ticket", relaunchedRunnerVersion: 1,
        runner: { runId: next.runId, turnId: next.turnId, itemId: next.itemId },
      }]);
      expect(task.mock.calls.some(([operation]) => operation.kind === "submit")).toBe(false);
      expect(authority.acceptRelaunchedRunner).toHaveBeenCalledExactlyOnceWith("synthetic-ticket", build, parked);
      expect(ingress.connect).toHaveBeenCalledOnce();
      expect(owner.relaunchMayHaveStarted()).toBe(true);
      owner.rebind({ ...base, task, authorityRunId: "later-run", resumeRelaunchedRunnerVersion: 1, resumeIdentityVersion: 1,
        relaunch: { source: next, runner: build } });
      expect(owner.relaunchMayHaveStarted()).toBe(false);
    } finally { await registration.release("detach"); }
  });

  it("relaunches through a new owner, as after a Core restart, without submitting or adopting", async () => {
    const { owner, task, authority, registration } = await relaunchOwner(
      () => ({ kind: "resume", taskId: "task", outcome: "resumed", runner: build }),
      { resumeIdentityVersion: 1, fresh: true });
    expect(task.mock.calls.find(([operation]) => operation.kind === "prepare")?.[0]).toMatchObject({ priorIdentity: source });
    expect(owner.driver.relaunchReleasedRunner).toEqual(source);
    expect(owner.driver.adoptExistingRunner).toBeUndefined();
    owner.launcher(relaunchSpec());
    registration.activate();
    try {
      await registration.ready();
      expect(task.mock.calls.filter(([operation]) => operation.kind === "resume").map(([operation]) => operation.runner))
        .toEqual([{ runId: next.runId, turnId: next.turnId, itemId: next.itemId }]);
      expect(task.mock.calls.some(([operation]) => operation.kind === "submit")).toBe(false);
      expect(authority.acceptRelaunchedRunner).toHaveBeenCalledExactlyOnceWith("synthetic-ticket", build, parked);
    } finally { await registration.release("detach"); }
  });

  it("treats a new owner as a new task when the provider does not advertise relaunch", async () => {
    const { owner, task } = await relaunchOwner(() => { throw new Error("unexpected resume"); }, { fresh: true });
    expect(owner.driver.relaunchReleasedRunner).toBeUndefined();
    expect(task.mock.calls.find(([operation]) => operation.kind === "prepare")?.[0]).not.toHaveProperty("priorIdentity");
  });

  it("retries a lost reply with the same ticket and identity", async () => {
    let attempts = 0;
    const { task, registration, owner } = await relaunchOwner(() => {
      if (attempts++ === 0) throw new Error("fixture resume reply lost");
      return { kind: "resume", taskId: "task", outcome: "resumed", runner: build };
    });
    owner.launcher(relaunchSpec());
    registration.activate();
    try {
      await registration.ready();
      const resumes = task.mock.calls.filter(([operation]) => operation.kind === "resume").map(([operation]) => operation);
      expect(resumes).toHaveLength(2);
      expect(resumes[1]).toEqual(resumes[0]);
    } finally { await registration.release("detach"); }
  });


  it("reports an unavailable relaunch for ordinary recovery", async () => {
    const { registration, owner } = await relaunchOwner(() => ({ kind: "resume", taskId: "task", outcome: "unavailable" }));
    owner.launcher(relaunchSpec());
    registration.activate();
    try {
      await expect(registration.ready()).rejects.toThrow("native_runner_reuse_unavailable");
      expect(ingress.connect).not.toHaveBeenCalled();
      expect(owner.relaunchMayHaveStarted()).toBe(false);
    } finally { await registration.release("detach"); }
  });

  it("keeps the claimant handover when the provider does not advertise relaunch", async () => {
    const { owner, task } = await relaunchOwner(() => { throw new Error("unexpected resume"); }, {});
    expect(owner.driver.relaunchReleasedRunner).toBeUndefined();
    expect(() => owner.launcher(relaunchSpec())).toThrow("Plugin Runner replacement requires a new task lease");
    expect(task.mock.calls.some(([operation]) => operation.kind === "resume")).toBe(false);
  });
});

describe("plugin task workspace file transfer", () => {
  it("reads only a submitted task, validates bytes, and rejects late responses after release", async () => {
    const {task}=provider(); const perform=task.getMockImplementation()!;
    const bytes=Buffer.from("VM proof\n");
    let file={kind:"file",taskId:"task",base64:bytes.toString("base64"),byteSize:bytes.length,sha256:createHash("sha256").update(bytes).digest("hex")};
    let afterRead=async()=>{};
    task.mockImplementation(async op=>{if(op.kind==="read_file"){await afterRead();return file;}return perform(op);});
    const owner=createPluginRunnerTaskOwner({ taskId: "task",projectAuthCheckVersion:1,task,projectIds:[],harness:"codex",pollMs:1});
    await expect(owner.readWorkspaceFile("proof.txt",1024)).rejects.toThrow("unavailable");
    await prepare(owner);
    ingress.connect.mockReturnValue({ready:Promise.resolve(),close:async()=>{}});
    const registration=await owner.registration({} as never,"run");
    const handle=owner.launcher(launchSpec());registration.activate();await registration.ready();
    try {
      await expect(owner.readWorkspaceFile("proof.txt",1024)).resolves.toEqual(bytes);
      await expect(owner.readWorkspaceFile("/home/agent/proof.txt",1024)).resolves.toEqual(bytes);
      expect(task.mock.calls.find(([op])=>op.kind==="read_file")?.[0]).toMatchObject({identity:requirements.identity,path:"proof.txt",projectIds:[]});
      for(const path of ["../escape","//etc/passwd","file:/secret","a/../b","a\\b"]) await expect(owner.readWorkspaceFile(path,1024)).rejects.toThrow();
      await expect(owner.readWorkspaceFile("proof.txt",1)).rejects.toThrow("unavailable");
      file={...file,sha256:"f".repeat(64)};
      await expect(owner.readWorkspaceFile("proof.txt",1024)).rejects.toThrow("integrity");
      afterRead=()=>registration.release();
      await expect(owner.readWorkspaceFile("proof.txt",1024)).rejects.toThrow("unavailable");
    } finally {await registration.release();await registration.checkpoint("unsettled");await handle.completion;}
  });

  it("writes only through a submitted task, verifies reported bytes, and rejects late responses after release", async () => {
    const {task}=provider(); const perform=task.getMockImplementation()!;
    const bytes=Buffer.from("cases\n"), sha256=createHash("sha256").update(bytes).digest("hex");
    let reply:Record<string,unknown>={kind:"file_write",taskId:"task",outcome:"created",byteSize:bytes.length,sha256};
    let afterWrite=async()=>{};
    task.mockImplementation(async op=>{if(op.kind==="write_file"){await afterWrite();return reply;}return perform(op);});
    const owner=createPluginRunnerTaskOwner({ taskId: "task",projectAuthCheckVersion:1,task,projectIds:[],harness:"codex",pollMs:1});
    const file={path:"cases.json",bytes,byteSize:bytes.length,sha256,mode:"create" as const};
    await expect(owner.writeWorkspaceFile(file)).rejects.toThrow("unavailable");
    await prepare(owner);
    ingress.connect.mockReturnValue({ready:Promise.resolve(),close:async()=>{}});
    const registration=await owner.registration({} as never,"run");
    const handle=owner.launcher(launchSpec());registration.activate();await registration.ready();
    try {
      await expect(owner.writeWorkspaceFile(file)).resolves.toBe("created");
      expect(task.mock.calls.find(([op])=>op.kind==="write_file")?.[0]).toEqual({kind:"write_file",identity:requirements.identity,projectIds:[],
        path:"cases.json",mode:"create",base64:bytes.toString("base64"),byteSize:bytes.length,sha256});
      for(const path of ["/abs/cases.json","../escape","a/../b","a\\b"]) await expect(owner.writeWorkspaceFile({...file,path})).rejects.toThrow();
      await expect(owner.writeWorkspaceFile({...file,sha256:"f".repeat(64)})).rejects.toThrow("integrity");
      reply={...reply,sha256:"f".repeat(64)};
      await expect(owner.writeWorkspaceFile(file)).rejects.toThrow("integrity");
      reply={kind:"file_write",taskId:"task",outcome:"created",byteSize:bytes.length,sha256};
      await expect(owner.writeWorkspaceFile({...file,mode:"verify"})).rejects.toThrow("integrity");
      reply={kind:"file_write",taskId:"task",outcome:"conflict"};
      await expect(owner.writeWorkspaceFile(file)).resolves.toBe("conflict");
      // A verify never overtakes a create still in flight for the same path.
      let publish!:()=>void; const published=new Promise<void>(resolve=>{publish=resolve;});
      const modes:string[]=[];
      reply={kind:"file_write",taskId:"task",outcome:"created",byteSize:bytes.length,sha256};
      afterWrite=async()=>{const mode=task.mock.calls.at(-1)![0].mode;modes.push(`start:${mode}`);if(mode==="create")await published;modes.push(`end:${mode}`);};
      const creating=owner.writeWorkspaceFile(file);
      const verifying=owner.writeWorkspaceFile({...file,mode:"verify"}).catch(error=>error);
      await new Promise(resolve=>setTimeout(resolve,10));
      expect(modes).toEqual(["start:create"]);
      publish(); await creating; await verifying;
      expect(modes).toEqual(["start:create","end:create","start:verify","end:verify"]);
      reply={kind:"file_write",taskId:"task",outcome:"conflict"};
      afterWrite=()=>registration.release();
      await expect(owner.writeWorkspaceFile(file)).rejects.toThrow("unavailable");
    } finally {await registration.release();await registration.checkpoint("unsettled");await handle.completion;}
  });
});

it.each(["codex", "claude"])("reuses a warm %s process across run authorities without idle status polling", async harness => {
  const {task} = provider();
  ingress.connect.mockReturnValue({ready:Promise.resolve(),close:async()=>{}});
  const retained = vi.fn(async()=>{});
  const input = {taskId:"task",task,projectIds:[],harness,projectAuthCheckVersion:1 as const,warmTaskVersion:1 as const,
    accountIdentity:"account",credentialIdentity:"revision",pollMs:1,onSessionRetained:retained, githubCredentialBrokerVersion:1 as const,
    githubBroker:{url:"https://core.example.test",token:"first-run-capability"}};
  const owner = createPluginRunnerTaskOwner(input);
  await prepare(owner, launchRequirements(harness));
  const registration = await owner.registration({} as never,"run");
  const spec = launchSpec(); spec.nativeRunner!.lifecyclePolicy = {mode:"warm",idleTimeoutMs:300000};
  const handle = owner.launcher(spec); registration.activate(); await registration.ready();
  const observed = task.mock.calls.length;
  await new Promise(resolve=>setTimeout(resolve,10));
  expect(task.mock.calls).toHaveLength(observed);
  const originalTask=task.getMockImplementation()!;
  const nextTask=vi.fn(async op=>{
    const result=await originalTask(op) as Record<string,unknown>;
    return op.kind === "prepare" ? {...result,projectAuthCheckAtSubmit:true} : result;
  });
  owner.rebind({...input,task:nextTask,githubBroker:{url:"https://core.example.test",token:"next-run-capability"}});
  const nextRegistration=await owner.registration({} as never,"next-run");
  const nextIdentity={...requirements.identity,runId:"next-run",turnId:"next-turn",itemId:"next-item"};
  await owner.driver.prepareLaunch!({...launchRequirements(harness),identity:nextIdentity});
  expect(nextTask.mock.calls[0][0]).toMatchObject({kind:"prepare",priorIdentity:requirements.identity,accountIdentity:"account",githubBroker:{url:"https://core.example.test",token:"next-run-capability"}});
  expect(task.mock.calls.find(([op])=>op.kind === "prepare")?.[0]).toMatchObject({githubBroker:input.githubBroker});
  expect(nextTask.mock.calls.map(([op])=>op.kind)).toEqual(["prepare","check_project_auth"]);
  await registration.release(); nextRegistration.activate(); await nextRegistration.ready();
  expect(nextTask.mock.calls.some(([op])=>op.kind==="submit" || op.kind==="stop" || op.kind==="complete")).toBe(false);
  await nextRegistration.release(); await nextRegistration.checkpoint("settled"); await handle.completion;
  expect(retained).toHaveBeenCalledWith(expect.objectContaining(nextIdentity));
  expect(nextTask.mock.calls.filter(([op])=>op.kind==="stop")).toHaveLength(1);
});

it.each([
  ["advertised", 1 as const],
  ["not advertised", undefined],
] as const)("launch digests are sent on prepare only when the plugin has %s them", async (_label, version) => {
  const {task} = provider();
  ingress.connect.mockReturnValue({ready:Promise.resolve(),close:async()=>{}});
  const input = {taskId:"task",task,projectIds:[],harness:"codex",projectAuthCheckVersion:1 as const,warmTaskVersion:1 as const,
    accountIdentity:"account",credentialIdentity:"revision",pollMs:1,launchDigestVersion:version};
  const owner = createPluginRunnerTaskOwner(input);
  await prepare(owner, launchRequirements("codex"));
  const registration = await owner.registration({} as never,"run");
  const spec = launchSpec(); spec.nativeRunner!.lifecyclePolicy = {mode:"warm",idleTimeoutMs:300000};
  const handle = owner.launcher(spec); registration.activate(); await registration.ready();
  const nextIdentity={...requirements.identity,runId:"next-run",turnId:"next-turn",itemId:"next-item"};
  const nextRegistration=await owner.registration({} as never,"next-run");
  await owner.driver.prepareLaunch!({...launchRequirements("codex"),identity:nextIdentity});
  const prepares=task.mock.calls.map(([op])=>op).filter(op=>op.kind==="prepare");
  expect(prepares).toHaveLength(2);
  if (version === 1) {
    const [first, next] = prepares as Array<{preparationDigest?:string;runDigest?:string}>;
    expect(first.preparationDigest).toBe(runnerLaunchPreparationDigest(launchRequirements("codex")));
    expect(next.preparationDigest).toBe(first.preparationDigest);
    expect(first.runDigest).toBe(runnerLaunchRunDigest(first.preparationDigest!, launchRequirements("codex")));
    expect(next.runDigest).toBe(runnerLaunchRunDigest(first.preparationDigest!, {...launchRequirements("codex"),identity:nextIdentity}));
    expect(next.runDigest).not.toBe(first.runDigest);
  } else {
    for (const op of prepares) expect(op).not.toHaveProperty("preparationDigest");
    for (const op of prepares) expect(op).not.toHaveProperty("runDigest");
  }
  await registration.release(); nextRegistration.activate(); await nextRegistration.ready();
  await nextRegistration.release(); await nextRegistration.checkpoint("settled"); await handle.completion;
});

it.each([
  ["checked inside prepare", true, ["prepare"]],
  ["left to Core", false, ["prepare", "check_project_auth"]],
] as const)("a warm attach whose project authentication is %s makes only the round trips it needs", async (_label, checked, kinds) => {
  const {task} = provider();
  ingress.connect.mockReturnValue({ready:Promise.resolve(),close:async()=>{}});
  const input = {taskId:"task",task,projectIds:[],harness:"codex",projectAuthCheckVersion:1 as const,warmTaskVersion:1 as const,
    accountIdentity:"account",credentialIdentity:"revision",pollMs:1};
  const owner = createPluginRunnerTaskOwner(input);
  await prepare(owner, launchRequirements("codex"));
  const registration = await owner.registration({} as never,"run");
  const spec = launchSpec(); spec.nativeRunner!.lifecyclePolicy = {mode:"warm",idleTimeoutMs:300000};
  const handle = owner.launcher(spec); registration.activate(); await registration.ready();
  const originalTask=task.getMockImplementation()!;
  const nextTask=vi.fn(async op=>{
    const result=await originalTask(op) as Record<string,unknown>;
    return op.kind === "prepare" && checked ? {...result,projectAuthChecked:true} : result;
  });
  owner.rebind({...input,task:nextTask});
  const nextRegistration=await owner.registration({} as never,"next-run");
  const nextIdentity={...requirements.identity,runId:"next-run",turnId:"next-turn",itemId:"next-item"};
  await owner.driver.prepareLaunch!({...launchRequirements("codex"),identity:nextIdentity});
  expect(nextTask.mock.calls.map(([op])=>op.kind)).toEqual(kinds);
  await registration.release(); nextRegistration.activate(); await nextRegistration.ready();
  await nextRegistration.release(); await nextRegistration.checkpoint("settled"); await handle.completion;
});

it("prefetchEndpoint overlaps connection RPC with physical proof and falls back cleanly on transient failure", async () => {
  const {task} = provider();
  ingress.connect.mockReturnValue({ready:Promise.resolve(),close:async()=>{}});
  const input = {taskId:"task",task,projectIds:[],harness:"codex",projectAuthCheckVersion:1 as const,warmTaskVersion:1 as const,
    accountIdentity:"account",credentialIdentity:"revision",pollMs:1};
  const owner = createPluginRunnerTaskOwner(input);
  await prepare(owner, launchRequirements("codex"));
  const registration = await owner.registration({} as never,"run");
  const spec = launchSpec(); spec.nativeRunner!.lifecyclePolicy = {mode:"warm",idleTimeoutMs:300000};
  const handle = owner.launcher(spec); registration.activate(); await registration.ready();

  // Warm attach with prefetchEndpoint: connection is fetched once before activate() and reused.
  let connectionCalls = 0;
  const originalTask = task.getMockImplementation()!;
  const countedTask = vi.fn(async op => {
    if (op.kind === "connection") connectionCalls += 1;
    return originalTask(op);
  });
  owner.rebind({...input, task: countedTask});
  const nextRegistration = await owner.registration({} as never, "next-run");
  nextRegistration.prefetchEndpoint?.();
  await vi.waitFor(() => expect(connectionCalls).toBe(1));
  await registration.release();
  nextRegistration.activate();
  await nextRegistration.ready();
  expect(connectionCalls).toBe(1);
  await nextRegistration.release();

  // Transient prefetch failure falls back to a fresh connection call in activate().
  let failOnce = true;
  let retryConnectionCalls = 0;
  const flakyTask = vi.fn(async op => {
    if (op.kind === "connection") {
      retryConnectionCalls += 1;
      if (failOnce) {
        failOnce = false;
        throw new Error("transient_launcher_connection_error");
      }
    }
    return originalTask(op);
  });
  owner.rebind({...input, task: flakyTask});
  const thirdRegistration = await owner.registration({} as never, "third-run");
  thirdRegistration.prefetchEndpoint?.();
  await vi.waitFor(() => expect(retryConnectionCalls).toBe(1));
  thirdRegistration.activate();
  await thirdRegistration.ready();
  expect(retryConnectionCalls).toBe(2);
  await thirdRegistration.release();
  await thirdRegistration.checkpoint("settled");
  await handle.completion;
});

it("prefetchEndpoint on a fresh launch waits for submit acceptance before calling connection and overlaps with status polling", async () => {
  const { task } = provider();
  ingress.connect.mockReturnValue({ ready: Promise.resolve(), close: async () => {} });
  const originalTask = task.getMockImplementation()!;
  let releaseSubmit!: () => void;
  let submitEntered!: () => void;
  let releaseStatus!: () => void;
  let statusEntered!: () => void;
  const submitStarted = new Promise<void>((resolve) => { submitEntered = resolve; });
  const submitGate = new Promise<void>((resolve) => { releaseSubmit = resolve; });
  const statusStarted = new Promise<void>((resolve) => { statusEntered = resolve; });
  const statusGate = new Promise<void>((resolve) => { releaseStatus = resolve; });
  const events: string[] = [];
  let connectionCalls = 0;

  const gatedTask = vi.fn(async (rawOp: unknown) => {
    const op = rawOp as { kind: string };
    if (op.kind === "submit") {
      events.push("submit:start");
      submitEntered();
      await submitGate;
      events.push("submit:accepted");
      return originalTask(op as never);
    }
    if (op.kind === "status" && !events.includes("status:running")) {
      events.push("status:start");
      statusEntered();
      await statusGate;
      events.push("status:running");
      return originalTask(op as never);
    }
    if (op.kind === "connection") {
      connectionCalls += 1;
      events.push("connection");
      return originalTask(op as never);
    }
    return originalTask(op as never);
  });

  const owner = createPluginRunnerTaskOwner({
    taskId: "task",
    task: gatedTask,
    projectIds: [],
    harness: "codex",
    projectAuthCheckVersion: 1,
    warmTaskVersion: 1,
    accountIdentity: "account",
    credentialIdentity: "revision",
    pollMs: 1,
  });
  await prepare(owner, launchRequirements("codex"));
  const registration = await owner.registration({} as never, "run");
  const spec = launchSpec();
  const handle = owner.launcher(spec);
  registration.prefetchEndpoint?.();

  await submitStarted;
  await new Promise((resolve) => setTimeout(resolve, 15));
  // connection must NOT fire before submit is accepted
  expect(connectionCalls).toBe(0);

  releaseSubmit();
  await statusStarted;
  // connection fires immediately after submit acceptance, while status is still pending
  await vi.waitFor(() => expect(connectionCalls).toBe(1));
  expect(events.indexOf("submit:accepted")).toBeLessThan(events.indexOf("connection"));

  releaseStatus();
  registration.activate();
  await registration.ready();
  // activate() reused the prefetched endpoint without issuing a second connection RPC
  expect(connectionCalls).toBe(1);
  await registration.release();
  await registration.checkpoint("settled");
  await handle.completion;
});

it.each(["codex", "claude"])("adopts a verified retained %s task without submitting a replacement", async harness => {
  const {task}=provider();
  ingress.connect.mockReturnValue({ready:Promise.resolve(),close:async()=>{}});
  const owner=createPluginRunnerTaskOwner({ taskId: "task",task,projectIds:[],harness,projectAuthCheckVersion:1,
    warmTaskVersion:1,accountIdentity:"account",adoptIdentity:requirements.identity,pollMs:1});
  const recovered = {configurationId:"saved",requirementsDigest:`sha256:${"a".repeat(64)}`,provider:{}};
  await expect(owner.driver.prepareLaunch!(launchRequirements(harness),recovered)).resolves.toEqual(recovered);
  expect(task.mock.calls.map(([op])=>op.kind)).toEqual(["check_project_auth"]);
  expect(task.mock.calls[0][0]).toMatchObject({configurationId:"saved",projectIds:[]});
  expect(await owner.driver.adoptExistingRunner!.isAlive()).toBe(true);
  const registration=await owner.registration({} as never,"run");
  registration.activate(); await registration.ready();
  await registration.release(); await registration.checkpoint("settled");
  expect(task.mock.calls.some(([op])=>op.kind==="submit")).toBe(false);
  expect(task.mock.calls.some(([op])=>op.kind==="complete")).toBe(true);
});

it.each(["codex", "claude"])("denies retained %s process adoption when current project authentication is revoked",async harness=>{
  const {task}=provider();
  task.mockImplementation(async op=>op.kind === "check_project_auth"
    ? {kind:"project_auth",taskId:"task",configurationId:op.configurationId,provider:op.provider,allowed:false} as never
    : {kind:"accepted",taskId:"task"} as never);
  const owner=createPluginRunnerTaskOwner({ taskId: "task",task,projectIds:["project"],harness,projectAuthCheckVersion:1,
    warmTaskVersion:1,accountIdentity:"account",adoptIdentity:requirements.identity});
  await expect(owner.driver.prepareLaunch!(launchRequirements(harness),{configurationId:"saved",requirementsDigest:`sha256:${"a".repeat(64)}`,provider:{}}))
    .rejects.toThrow("project authentication conflicts");
  expect(task.mock.calls.map(([op])=>op.kind)).toEqual(["check_project_auth"]);
});

it.each(["codex", "claude", "antigravity"])("refuses warm %s account, harness, project, or credential generation changes", async harness=>{
  const {task}=provider();
  const input={taskId:"task",task,projectIds:[],harness,projectAuthCheckVersion:1 as const,warmTaskVersion:1 as const,
    accountIdentity:"account",credentialIdentity:"revision",pollMs:1};
  const owner=createPluginRunnerTaskOwner(input);
  await prepare(owner, launchRequirements(harness));
  const spec=launchSpec();spec.nativeRunner!.lifecyclePolicy={mode:"warm",idleTimeoutMs:300000};
  const process=owner.launcher(spec);
  expect(()=>owner.rebind({...input,taskId:"replacement"})).toThrow("cannot be rebound");
  expect(()=>owner.rebind({...input,accountIdentity:"other"})).toThrow("cannot be rebound");
  expect(()=>owner.rebind({...input,credentialIdentity:"rotated"})).toThrow("cannot be rebound");
  expect(()=>owner.rebind({...input,harness:harness === "codex" ? "claude" : "codex"})).toThrow("cannot be rebound");
  expect(()=>owner.rebind({...input,projectIds:["foreign"]})).toThrow("cannot be rebound");
  const registration=await owner.registration({} as never,"run");
  await registration.checkpoint("unsettled"); await process.completion;
});

 it("rejects a missing broker capability before handing authority to a plugin", async () => {
  const {task} = provider();
  const owner = createPluginRunnerTaskOwner({ taskId: "task",task,projectIds:[],harness:"codex",
    githubBroker:{url:"https://core.example.test",token:"runtime-capability"}});
  await expect(prepare(owner)).rejects.toThrow("credential broker v1");
  expect(task).not.toHaveBeenCalled();
});

it.each((["codex", "claude"] as const).flatMap(harness => ["prepared", "unprepared", "foreign target"].map(mode => [harness, mode] as const)))(
  "authenticates adopted %s source before activating only its exact %s successor", async (harness, mode) => {
    const { task } = provider(), perform = task.getMockImplementation()!;
    const source = launchRequirements(harness), target = { ...source, identity: { ...source.identity, runId: "successor", turnId: "next-turn", itemId: "next-item" } };
    let nativeIdentity = source.identity;
    task.mockImplementation(async operation => operation.kind === "read_state"
      ? { kind: "state", taskId: "task", state: { schema: "paperclip.runner.durable.state.v1", lifecycle: "ready", ...nativeIdentity } }
      : perform(operation));
    const connect = vi.fn(() => ({ ready: Promise.resolve(), close: async () => {} }));
    ingress.connect.mockImplementation(connect);
    const owner = createPluginRunnerTaskOwner({ taskId: "task", task, projectIds: [], harness, authorityRunId: target.identity.runId,
      projectAuthCheckVersion: 1, accountIdentity: "account", adoptIdentity: source.identity });
    const initial = await owner.driver.controlPlaneRegistration!({} as never, source.identity);
    await initial.activate!(); await initial.ready!();
    expect(task.mock.calls.some(([operation]) => operation.kind === "read_state" && operation.identity.runId === source.identity.runId)).toBe(true);
    const requested = mode === "foreign target" ? { ...target.identity, itemId: "unprepared-item" } : target.identity;
    const next = await owner.driver.controlPlaneRegistration!({} as never, requested);
    if (mode !== "unprepared") await prepare(owner, target);
    nativeIdentity = target.identity;
    try {
      await next.activate!();
      if (mode === "prepared") { await expect(next.ready!()).resolves.toBeUndefined(); expect(connect).toHaveBeenCalledTimes(2); }
      else { await expect(next.ready!()).rejects.toThrow("adoption identity mismatch"); expect(connect).toHaveBeenCalledTimes(1); }
    } finally { await next.release!("detach"); await initial.release!(); }
  },
);

it.each(["codex", "claude"] as const)("rejects a foreign %s source tuple before opening adopted ingress", async harness => {
  const { task } = provider();
  const connect = vi.fn(() => ({ ready: Promise.resolve(), close: async () => {} }));
  ingress.connect.mockImplementation(connect);
  const source = launchRequirements(harness).identity;
  const owner = createPluginRunnerTaskOwner({ taskId: "task", task, projectIds: [], harness, adoptIdentity: source });
  const registration = await owner.driver.controlPlaneRegistration!({} as never, { ...source, itemId: "foreign-item" });
  try {
    await registration.activate!();
    await expect(registration.ready!()).rejects.toThrow("adoption identity mismatch");
    expect(task).not.toHaveBeenCalled(); expect(connect).not.toHaveBeenCalled();
  } finally { await registration.release!("detach"); }
});

it("routes credential notifications to the current warm lease after rebind", async () => {
  const { task } = provider();
  const first = vi.fn(async () => {}), successor = vi.fn(async () => {});
  const input = { taskId: "task", task, projectIds: [], harness: "codex", adoptIdentity: requirements.identity,
    onCredentialsUpdated: first };
  const owner = createPluginRunnerTaskOwner(input);
  const event = { eventType: "auth.credentials.updated" } as never;
  await owner.credentialsUpdated(event);
  owner.rebind({ ...input, onCredentialsUpdated: successor });
  await owner.credentialsUpdated(event);
  expect(first).toHaveBeenCalledExactlyOnceWith(event);
  expect(successor).toHaveBeenCalledExactlyOnceWith(event);
  expect(task).not.toHaveBeenCalled();
});


describe("plugin task configured environment", () => {
  const configuredEnvironment = { STRIPE_SECRET_KEY: "fixture-secret", FEATURE_FLAG: "on" };

  it.each([1, undefined] as const)("submits the variables only to a provider that supports them (%s)", async version => {
    const { task } = provider();
    const owner = createPluginRunnerTaskOwner({ taskId: "task", projectAuthCheckVersion: 1, task, projectIds: [], harness: "codex", pollMs: 1,
      configuredEnvironmentVersion: version, configuredEnvironment });
    await prepare(owner);
    ingress.connect.mockReturnValue({ ready: Promise.resolve(), close: async () => {} });
    const registration = await owner.registration({} as never, "run");
    const handle = owner.launcher(launchSpec());
    registration.activate(); await registration.ready();
    await registration.release(); await registration.checkpoint("unsettled"); await handle.completion;
    const submit = task.mock.calls.find(([op]) => op.kind === "submit")?.[0];
    if (version === 1) expect(submit).toMatchObject({ configuredEnvironment });
    else expect(submit).not.toHaveProperty("configuredEnvironment");
    expect(owner.configuredEnvironmentDelivered()).toBe(version === 1);
    expect(task.mock.calls.find(([op]) => op.kind === "prepare")?.[0]).not.toHaveProperty("configuredEnvironment");
  });

  it.each([true, false])("sends the variables on resume only for a session handoff (%s)", async sessionHandoff => {
    const task = vi.fn(async (_operation: any): Promise<unknown> => ({ kind: "resume", taskId: "task", outcome: "resumed" }));
    const owner = createPluginRunnerTaskOwner({ taskId: "task", projectIds: ["project"], harness: "codex", task,
      warmTaskVersion: 1, releaseResumeVersion: 1, accountIdentity: "selected-account", adoptIdentity: requirements.identity,
      authorityRunId: "run", sessionHandoff, configuredEnvironmentVersion: 1, configuredEnvironment });
    await expect(owner.resume(requirements.identity, "transient-ticket")).resolves.toBe("resumed");
    expect(task).toHaveBeenCalledExactlyOnceWith({
      kind: "resume", identity: requirements.identity, bootstrapTicket: "transient-ticket",
      ...(sessionHandoff ? { configuredEnvironment } : {}),
    }, { expectedTaskId: "task" });
    expect(owner.configuredEnvironmentDelivered()).toBe(sessionHandoff ? true : undefined);
  });

  it.each([1, undefined] as const)("sends the launch inputs on every resume to a provider that supports them (%s)", async configuredEnvironmentVersion => {
    const task = vi.fn(async (_operation: any): Promise<unknown> => ({ kind: "resume", taskId: "task", outcome: "resumed" }));
    const credential = { type: "claude-env" as const, environment: { CLAUDE_CODE_OAUTH_TOKEN: "fixture-claimant-token" } };
    const owner = createPluginRunnerTaskOwner({ taskId: "task", projectIds: ["project"], harness: "claude", task,
      warmTaskVersion: 1, releaseResumeVersion: 1, resumeLaunchInputsVersion: 1, accountIdentity: "selected-account", adoptIdentity: requirements.identity,
      authorityRunId: "run", credential, configuredEnvironmentVersion, configuredEnvironment });
    await expect(owner.resume(requirements.identity, "transient-ticket")).resolves.toBe("resumed");
    expect(task).toHaveBeenCalledExactlyOnceWith({
      kind: "resume", identity: requirements.identity, bootstrapTicket: "transient-ticket", credential,
      ...(configuredEnvironmentVersion === 1 ? { configuredEnvironment } : {}),
    }, { expectedTaskId: "task" });
    expect(owner.configuredEnvironmentDelivered()).toBeUndefined();
  });

  it("exposes releaseResume only for harnesses whose native Runner supports host parking", async () => {
    const task = vi.fn(async (_operation: any): Promise<unknown> => ({ kind: "released", taskId: "task" }));
    for (const harness of ["codex", "claude", "antigravity", "opencode", "grok"]) {
      const owner = createPluginRunnerTaskOwner({
        taskId: "task",
        projectIds: [],
        harness,
        task,
        warmTaskVersion: 1,
        releaseResumeVersion: 1,
        accountIdentity: "selected-account",
        adoptIdentity: requirements.identity,
      });
      expect(owner.driver.releaseResume, harness).toBeDefined();
    }
    const antigravityOwner = createPluginRunnerTaskOwner({
      taskId: "task",
      projectIds: [],
      harness: "antigravity",
      acpxProfile: QUALIFIED_ACPX_PROFILES.antigravity,
      task,
      warmTaskVersion: 1,
      releaseResumeVersion: 1,
      accountIdentity: "selected-account",
      adoptIdentity: requirements.identity,
    });
    expect(antigravityOwner.driver.releaseResume).toBeDefined();
    await antigravityOwner.driver.releaseResume!.release(requirements.identity);
    expect(task).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "release", identity: requirements.identity }),
      expect.objectContaining({ expectedTaskId: "task" }),
    );
    task.mockClear();
    const driftedAntigravityOwner = createPluginRunnerTaskOwner({
      taskId: "task",
      projectIds: [],
      harness: "antigravity",
      acpxProfile: {
        ...QUALIFIED_ACPX_PROFILES.antigravity,
        commandDigest: `sha256:${"0".repeat(64)}`,
      },
      task,
      warmTaskVersion: 1,
      releaseResumeVersion: 1,
      accountIdentity: "selected-account",
      adoptIdentity: requirements.identity,
    });
    expect(driftedAntigravityOwner.driver.releaseResume).toBeUndefined();
    await expect(driftedAntigravityOwner.release(requirements.identity)).rejects.toThrow("Plugin Runner release/resume unavailable");
    const driftedClaudeProfile = {
      ...QUALIFIED_ACPX_PROFILES.claude,
      commandDigest: `sha256:${"0".repeat(64)}`,
    };
    const driftedOwner = createPluginRunnerTaskOwner({
      taskId: "task",
      projectIds: [],
      harness: "claude",
      acpxProfile: driftedClaudeProfile,
      task,
      warmTaskVersion: 1,
      releaseResumeVersion: 1,
      accountIdentity: "selected-account",
      adoptIdentity: requirements.identity,
    });
    expect(driftedOwner.driver.releaseResume).toBeUndefined();
    await expect(driftedOwner.release(requirements.identity)).rejects.toThrow("Plugin Runner release/resume unavailable");
    for (const harness of ["copilot", "cursor", "kimi", "pi"]) {
      const owner = createPluginRunnerTaskOwner({
        taskId: "task",
        projectIds: [],
        harness,
        task,
        warmTaskVersion: 1,
        releaseResumeVersion: 1,
        accountIdentity: "selected-account",
        adoptIdentity: requirements.identity,
      });
      expect(owner.driver.releaseResume, harness).toBeUndefined();
      await expect(owner.release(requirements.identity)).rejects.toThrow("Plugin Runner release/resume unavailable");
      await expect(owner.resume(requirements.identity, "transient-ticket")).rejects.toThrow("Plugin Runner release/resume unavailable");
    }
    expect(task).not.toHaveBeenCalled();
  });
});

describe("verifyPluginRunnerTaskReattachment", () => {
  it("throws structured process_not_running with exited diagnostics when stopped with sessionStateAvailable", async () => {
    const task = vi.fn(async (operation: any): Promise<unknown> => {
      if (operation.kind === "status") {
        return { kind: "status", taskId: "task", phase: "completed", executionStopped: true, sessionStateAvailable: true };
      }
      if (operation.kind === "read_state") {
        return {
          kind: "state",
          taskId: "task",
          state: {
            schema: "paperclip.runner.durable.state.v1",
            ...requirements.identity,
            lifecycle: "recoverable_failure",
            recoverableFailure: "transport_reconnect_grace_exceeded",
            diagnostics: ["Authorization: Bearer secret-token-value"],
            outbox: [],
          },
        };
      }
      throw new Error(`unexpected operation: ${operation.kind}`);
    });

    const caught = await verifyPluginRunnerTaskReattachment(task, requirements.identity).catch(error => error);
    expect(caught).toBeInstanceOf(RemoteRunnerRecoveryError);
    expect((caught as Error).message).toBe("runner_remote_process_identity_unavailable");
    expect(readRemoteRunnerRecoveryError(caught)).toEqual({
      stage: "process_verification",
      reason: "process_not_running",
      runnerLifecycle: "recoverable_failure",
      runnerSettled: true,
      runnerRecoverableFailure: "transport_reconnect_grace_exceeded",
      runnerDiagnostics: [expect.not.stringContaining("secret-token-value")],
      runnerExitEvidence: "== plugin task status\nphase=completed\nexitCode=unreported\nsessionStateAvailable=true\ndurableState=read",
    });
    expect(task.mock.calls.map(([op]) => op.kind)).toEqual(["status", "read_state"]);
  });

  it("captures redacted runner-state.json diagnostics on reattachment when sessionStateAvailable is false after a mid-turn exit", async () => {
    const task = vi.fn(async (operation: any): Promise<unknown> => {
      if (operation.kind === "status") {
        return { kind: "status", taskId: "task", phase: "failed", exitCode: 1, executionStopped: true, sessionStateAvailable: false };
      }
      if (operation.kind === "read_state") {
        return {
          kind: "state",
          taskId: "task",
          state: {
            schema: "paperclip.runner.durable.state.v1",
            ...requirements.identity,
            lifecycle: "ready",
            diagnostics: ["runner stopped after an error: Codex provider failed: Authorization: Bearer top-secret"],
            outbox: [],
          },
        };
      }
      throw new Error(`unexpected operation: ${operation.kind}`);
    });

    const caught = await verifyPluginRunnerTaskReattachment(task, requirements.identity).catch(error => error);
    expect(caught).toBeInstanceOf(RemoteRunnerRecoveryError);
    expect(readRemoteRunnerRecoveryError(caught)).toEqual({
      stage: "process_verification",
      reason: "process_not_running",
      runnerLifecycle: "ready",
      runnerSettled: true,
      runnerDiagnostics: ["runner stopped after an error: Codex provider failed: Authorization: ***REDACTED***"],
      runnerExitEvidence: "== plugin task status\nphase=failed\nexitCode=1\nsessionStateAvailable=false\ndurableState=read",
    });
    expect(task.mock.calls.map(([op]) => op.kind)).toEqual(["status", "read_state"]);
  });

  it("throws structured process_not_running with durableState=not_retained when sessionStateAvailable is false and read_state is unavailable", async () => {
    const task = vi.fn(async (operation: any): Promise<unknown> => {
      if (operation.kind === "status") {
        return { kind: "status", taskId: "task", phase: "failed", executionStopped: true, sessionStateAvailable: false };
      }
      if (operation.kind === "read_state") {
        throw new Error("session state unavailable");
      }
      throw new Error(`unexpected operation: ${operation.kind}`);
    });

    const caught = await verifyPluginRunnerTaskReattachment(task, requirements.identity).catch(error => error);
    expect(caught).toBeInstanceOf(RemoteRunnerRecoveryError);
    expect(readRemoteRunnerRecoveryError(caught)).toEqual({
      stage: "process_verification",
      reason: "process_not_running",
      runnerExitEvidence: "== plugin task status\nphase=failed\nexitCode=unreported\nsessionStateAvailable=false\ndurableState=not_retained",
    });
    expect(task.mock.calls.map(([op]) => op.kind)).toEqual(["status", "read_state"]);
  });

  it("bounds stalled read_state diagnostics on reattachment with the short 1500ms timeout", async () => {
    vi.useFakeTimers();
    try {
      const task = vi.fn(async (operation: any): Promise<unknown> => {
        if (operation.kind === "status") {
          return { kind: "status", taskId: "task", phase: "failed", exitCode: 1, executionStopped: true, sessionStateAvailable: false };
        }
        if (operation.kind === "read_state") {
          return new Promise(() => {});
        }
        throw new Error(`unexpected operation: ${operation.kind}`);
      });

      const pending = verifyPluginRunnerTaskReattachment(task, requirements.identity).catch(error => error);
      await vi.advanceTimersByTimeAsync(1_500);
      const caught = await pending;
      expect(caught).toBeInstanceOf(RemoteRunnerRecoveryError);
      expect(readRemoteRunnerRecoveryError(caught)).toEqual({
        stage: "process_verification",
        reason: "process_not_running",
        runnerExitEvidence: "== plugin task status\nphase=failed\nexitCode=1\nsessionStateAvailable=false\ndurableState=not_retained",
      });
      expect(task.mock.calls.map(([op]) => op.kind)).toEqual(["status", "read_state"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("records the provider's exit code when a Runner killed mid-turn left no saved state", async () => {
    const task = vi.fn(async (operation: any): Promise<unknown> => {
      if (operation.kind === "status") {
        return { kind: "status", taskId: "task", phase: "failed", exitCode: 137, executionStopped: true };
      }
      if (operation.kind === "read_state") {
        throw new Error("session state unavailable");
      }
      throw new Error(`unexpected operation: ${operation.kind}`);
    });

    const caught = await verifyPluginRunnerTaskReattachment(task, requirements.identity).catch(error => error);
    expect(readRemoteRunnerRecoveryError(caught)).toEqual({
      stage: "process_verification",
      reason: "process_not_running",
      runnerExitEvidence: "== plugin task status\nphase=failed\nexitCode=137\nsessionStateAvailable=unreported\ndurableState=not_retained",
    });
    expect(task.mock.calls.map(([op]) => op.kind)).toEqual(["status", "read_state"]);
  });

  it("records the provider's error code when the provider set the stopped Runner's exit code", async () => {
    const task = vi.fn(async (operation: any): Promise<unknown> => {
      if (operation.kind === "status") {
        return {
          kind: "status",
          taskId: "task",
          phase: "failed",
          exitCode: 1,
          executionStopped: true,
          sessionStateAvailable: false,
          errorCode: "task_root_checkin_failed",
        };
      }
      if (operation.kind === "read_state") {
        throw new Error("session state unavailable");
      }
      throw new Error(`unexpected operation: ${operation.kind}`);
    });

    const caught = await verifyPluginRunnerTaskReattachment(task, requirements.identity).catch(error => error);
    expect(readRemoteRunnerRecoveryError(caught)).toEqual({
      stage: "process_verification",
      reason: "process_not_running",
      runnerExitEvidence: "== plugin task status\nphase=failed\nexitCode=1\nsessionStateAvailable=false\nproviderErrorCode=task_root_checkin_failed\ndurableState=not_retained",
    });
  });

  it("includes the provider's error code in the stopped plugin task completion diagnostic", () => {
    const status = environmentTaskResultSchema.parse({
      kind: "status",
      taskId: "task",
      phase: "failed",
      exitCode: 1,
      executionStopped: true,
      sessionStateAvailable: true,
      errorCode: "task_root_checkin_failed",
    });
    if (status.kind !== "status") throw new Error("expected status");
    expect(formatStoppedPluginTaskCompletionDiagnostic({
      status,
      exitedDiagnostics: {},
      durableState: "not_retained",
      redact: text => text,
    })).toBe("plugin task phase=failed exitCode=1 sessionStateAvailable=true providerErrorCode=task_root_checkin_failed");
    expect(environmentTaskResultSchema.safeParse({
      kind: "status", taskId: "task", phase: "failed", errorCode: "bad code with spaces",
    }).success).toBe(false);
  });

  it("keeps the plugin task status and provider error code when long saved Runner diagnostics fill the bound", () => {
    const longDiagnostics = ["a", "b", "c", "d"].map(letter => letter.repeat(500));
    const diagnostic = formatStoppedPluginTaskCompletionDiagnostic({
      status: { phase: "failed", exitCode: 1, sessionStateAvailable: true, errorCode: "task_root_checkin_failed" },
      exitedDiagnostics: { runnerLifecycle: "ready", runnerDiagnostics: longDiagnostics },
      durableState: "read",
      redact: text => text,
    });
    expect(diagnostic.length).toBeLessThanOrEqual(1_000);
    expect(diagnostic.startsWith(
      "plugin task phase=failed exitCode=1 sessionStateAvailable=true providerErrorCode=task_root_checkin_failed lifecycle=ready diagnostics=",
    )).toBe(true);
    expect(diagnostic.endsWith("d".repeat(500))).toBe(true);
  });

  it("still throws process_not_running when best-effort read_state fails or mismatches identity", async () => {
    const failingTask = vi.fn(async (operation: any): Promise<unknown> => {
      if (operation.kind === "status") {
        return { kind: "status", taskId: "task", phase: "completed", executionStopped: true, sessionStateAvailable: true };
      }
      throw new Error("state read transient failure");
    });
    const caughtFailed = await verifyPluginRunnerTaskReattachment(failingTask, requirements.identity).catch(error => error);
    expect(caughtFailed).toBeInstanceOf(RemoteRunnerRecoveryError);
    expect(readRemoteRunnerRecoveryError(caughtFailed)).toEqual({
      stage: "process_verification",
      reason: "process_not_running",
      runnerExitEvidence: "== plugin task status\nphase=completed\nexitCode=unreported\nsessionStateAvailable=true\ndurableState=read_failed",
    });

    const mismatchedTask = vi.fn(async (operation: any): Promise<unknown> => {
      if (operation.kind === "status") {
        return { kind: "status", taskId: "task", phase: "completed", executionStopped: true, sessionStateAvailable: true };
      }
      return {
        kind: "state",
        taskId: "task",
        state: {
          schema: "paperclip.runner.durable.state.v1",
          ...requirements.identity,
          runId: "different-run",
          lifecycle: "failed",
          outbox: [],
        },
      };
    });
    const caughtMismatch = await verifyPluginRunnerTaskReattachment(mismatchedTask, requirements.identity).catch(error => error);
    expect(caughtMismatch).toBeInstanceOf(RemoteRunnerRecoveryError);
    expect(readRemoteRunnerRecoveryError(caughtMismatch)).toEqual({
      stage: "process_verification",
      reason: "process_not_running",
      runnerExitEvidence: "== plugin task status\nphase=completed\nexitCode=unreported\nsessionStateAvailable=true\ndurableState=identity_mismatch",
    });
  });

  it.each([
    ["non-status response", { kind: "accepted", taskId: "task" }],
    ["non-running phase without executionStopped", { kind: "status", taskId: "task", phase: "completed", executionStopped: false }],
    ["malformed status payload", { kind: "status", taskId: "" }],
  ])("reports probe_failed instead of process_not_running for %s", async (_label, response) => {
    const task = vi.fn(async (_operation: any): Promise<unknown> => response);
    const caught = await verifyPluginRunnerTaskReattachment(task, requirements.identity).catch(error => error);
    expect(caught).toBeInstanceOf(RemoteRunnerRecoveryError);
    expect(readRemoteRunnerRecoveryError(caught)).toEqual({
      stage: "process_verification",
      reason: "probe_failed",
    });
    expect(task.mock.calls.map(([op]) => op.kind)).toEqual(["status"]);
  });

  it("attaches probe_transport_failed when the status RPC rejects", async () => {
    const rpcError = new Error("plugin rpc transport timeout");
    const task = vi.fn(async (): Promise<unknown> => {
      throw rpcError;
    });
    const caught = await verifyPluginRunnerTaskReattachment(task, requirements.identity).catch(error => error);
    expect(caught).toBe(rpcError);
    expect(readRemoteRunnerRecoveryError(caught)).toEqual({
      stage: "process_verification",
      reason: "probe_transport_failed",
    });
  });

  it("retries verifyPluginRunnerTaskReattachment on retryable pluginTaskError status failures before succeeding", async () => {
    let attempts = 0;
    const task = vi.fn(async (operation: any): Promise<unknown> => {
      if (operation.kind === "status") {
        if (attempts++ === 0) {
          throw Object.assign(new Error("plugin rpc timeout"), {
            pluginTaskError: {
              operation: "status" as const,
              rpcErrorCode: "rpc_timeout" as const,
              cause: "rpc_timeout" as const,
              retryable: true,
            },
          });
        }
        return {
          kind: "status",
          taskId: "task",
          phase: "running",
          executionStopped: false,
          sessionStateAvailable: true,
        };
      }
      if (operation.kind === "read_state") {
        return {
          kind: "state",
          taskId: "task",
          state: {
            schema: "paperclip.runner.durable.state.v1",
            ...requirements.identity,
            lifecycle: "ready",
            outbox: [],
          },
        };
      }
      throw new Error(`unexpected operation: ${operation.kind}`);
    });
    await expect(verifyPluginRunnerTaskReattachment(task, requirements.identity)).resolves.toBeUndefined();
    expect(task.mock.calls.map(([op]) => op.kind)).toEqual(["status", "status", "read_state"]);
  });

  it("maps adoption activation reattachment errors through mapReattachmentError", async () => {
    const task = vi.fn(async (operation: any): Promise<unknown> => {
      if (operation.kind === "status") {
        return { kind: "status", taskId: "task", phase: "completed", executionStopped: true, sessionStateAvailable: false };
      }
      throw new Error(`unexpected operation: ${operation.kind}`);
    });
    const mapped = new RemoteRunnerRecoveryError({
      stage: "process_verification",
      reason: "process_not_running",
      providerTurnIssued: false,
    });
    const mapReattachmentError = vi.fn(() => mapped);
    const owner = createPluginRunnerTaskOwner({
      taskId: "task",
      task,
      projectIds: [],
      harness: "codex",
      adoptIdentity: requirements.identity,
      mapReattachmentError,
    });
    const registration = await owner.registration({} as never, "run");
    registration.activate();
    const caught = await registration.ready().catch(error => error);
    await registration.release("detach");
    expect(mapReattachmentError).toHaveBeenCalledOnce();
    expect(caught).toBe(mapped);
    expect(readRemoteRunnerRecoveryError(caught)).toEqual({
      stage: "process_verification",
      reason: "process_not_running",
      providerTurnIssued: false,
    });
  });

  it("polls startup status with fast exponential backoff when pollMs is omitted", async () => {
    const recordedDelays: number[] = [];
    timerDelays.capture = recordedDelays;
    try {
      let statusCalls = 0;
      const task = vi.fn(async (operation: any): Promise<unknown> => {
        if (operation.kind === "check_project_auth") {
          return { kind: "project_auth", taskId: "task", allowed: true, provider: operation.provider, configurationId: operation.configurationId };
        }
        if (operation.kind === "prepare") {
          return { kind: "prepared", taskId: "task", launch: { configurationId: "configuration", requirementsDigest: `sha256:${"a".repeat(64)}`, provider: { kind: "codex" } } };
        }
        if (operation.kind === "submit") return { kind: "accepted", taskId: "task" };
        if (operation.kind === "status") {
          statusCalls += 1;
          // Return starting for 6 polls to exercise the full [50, 100, 200, 350, 500] ramp and 500ms cap,
          // then running on the 7th poll.
          const running = statusCalls >= 7;
          return { kind: "status", taskId: "task", phase: running ? "running" : "starting", executionStopped: false, sessionStateAvailable: false };
        }
        if (operation.kind === "connection") {
          return { kind: "connection", taskId: "task", endpoint: { kind: "authenticated_websocket", websocketUrl: "wss://fixture.example.test/connect", generation: "fixture", secretHeaders: [] } };
        }
        return { kind: "accepted", taskId: "task" };
      });
      ingress.connect.mockReturnValue({ ready: Promise.resolve(), close: vi.fn(async () => {}) });

      const owner = createPluginRunnerTaskOwner({
        taskId: "task",
        task,
        projectIds: [],
        harness: "codex",
        projectAuthCheckVersion: 1,
      });
      await prepare(owner);
      const registration = await owner.registration({} as never, "run");
      owner.launcher(launchSpec());
      registration.activate();
      await registration.ready();

      expect(statusCalls).toBe(7);
      expect(recordedDelays).toEqual([50, 100, 200, 350, 500, 500]);

      await registration.release("detach");
    } finally {
      timerDelays.capture = null;
    }
  });

  it("reports preparation cancellation when release races a failing prepare RPC", async () => {
    let rejectPrepare!: (error: Error) => void;
    const task = vi.fn(async (operation: any): Promise<unknown> => {
      if (operation.kind === "prepare") {
        return new Promise((_resolve, reject) => { rejectPrepare = reject; });
      }
      return { kind: "accepted", taskId: "task" };
    });
    const owner = createPluginRunnerTaskOwner({
      taskId: "task",
      task,
      projectIds: [],
      harness: "codex",
      projectAuthCheckVersion: 1,
    });
    const preparing = prepare(owner);
    await vi.waitFor(() => expect(task).toHaveBeenCalledWith(expect.objectContaining({ kind: "prepare" }), expect.anything()));
    const registration = await owner.registration({} as never, "run");
    await registration.release();
    rejectPrepare(new Error("Plugin-provided Runner execution operation unavailable; reconcile the same task before retrying"));
    await expect(preparing).rejects.toThrow("Plugin Runner preparation cancelled");
  });

  it("attaches state_read_failed when read_state RPC rejects on a running task", async () => {
    const readError = new Error("read_state rpc transport failure");
    const task = vi.fn(async (operation: any): Promise<unknown> => {
      if (operation.kind === "status") {
        return { kind: "status", taskId: "task", phase: "running", executionStopped: false };
      }
      if (operation.kind === "read_state") {
        throw readError;
      }
      throw new Error(`unexpected operation: ${operation.kind}`);
    });
    const caught = await verifyPluginRunnerTaskReattachment(task, requirements.identity).catch(error => error);
    expect(caught).toBe(readError);
    expect(readRemoteRunnerRecoveryError(caught)).toEqual({
      stage: "runner_state",
      reason: "state_read_failed",
    });
  });

  it.each([
    ["non-state response", { kind: "accepted", taskId: "task" }],
    ["malformed state payload", { kind: "state", taskId: "" }],
  ])("throws structured state_invalid when read_state returns %s", async (_label, response) => {
    const task = vi.fn(async (operation: any): Promise<unknown> => {
      if (operation.kind === "status") {
        return { kind: "status", taskId: "task", phase: "running", executionStopped: false };
      }
      if (operation.kind === "read_state") return response;
      throw new Error(`unexpected operation: ${operation.kind}`);
    });
    const caught = await verifyPluginRunnerTaskReattachment(task, requirements.identity).catch(error => error);
    expect(caught).toBeInstanceOf(RemoteRunnerRecoveryError);
    expect(readRemoteRunnerRecoveryError(caught)).toEqual({
      stage: "runner_state",
      reason: "state_invalid",
    });
  });

  it("attaches process_identity_changed while keeping adoption identity mismatch message", async () => {
    const task = vi.fn(async (operation: any): Promise<unknown> => {
      if (operation.kind === "status") {
        return { kind: "status", taskId: "task", phase: "running", executionStopped: false };
      }
      if (operation.kind === "read_state") {
        return {
          kind: "state",
          taskId: "task",
          state: {
            schema: "paperclip.runner.durable.state.v1",
            ...requirements.identity,
            runId: "wrong-run",
          },
        };
      }
      throw new Error(`unexpected operation: ${operation.kind}`);
    });
    const caught = await verifyPluginRunnerTaskReattachment(task, requirements.identity).catch(error => error);
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe("Plugin Runner adoption identity mismatch");
    expect(readRemoteRunnerRecoveryError(caught)).toEqual({
      stage: "process_verification",
      reason: "process_identity_changed",
    });
  });

  it.each(["rpc-reject", "non-connection"] as const)(
    "attaches recovery diagnostic when adoption endpoint() fails (%s)",
    async mode => {
      const endpointError = new Error("connection rpc failed");
      const task = vi.fn(async (operation: any): Promise<unknown> => {
        if (operation.kind === "status") {
          return { kind: "status", taskId: "task", phase: "running", executionStopped: false };
        }
        if (operation.kind === "read_state") {
          return {
            kind: "state",
            taskId: "task",
            state: { schema: "paperclip.runner.durable.state.v1", lifecycle: "ready", ...requirements.identity },
          };
        }
        if (operation.kind === "connection") {
          if (mode === "rpc-reject") throw endpointError;
          return { kind: "accepted", taskId: "task" };
        }
        throw new Error(`unexpected operation: ${operation.kind}`);
      });
      const owner = createPluginRunnerTaskOwner({
        taskId: "task",
        task,
        projectIds: [],
        harness: "codex",
        adoptIdentity: requirements.identity,
      });
      const registration = await owner.driver.controlPlaneRegistration!({} as never, requirements.identity);
      registration.activate!();
      const caught = await registration.ready!().catch(error => error);
      await registration.release("detach");
      expect(readRemoteRunnerRecoveryError(caught)).toEqual({
        stage: "process_verification",
        reason: mode === "rpc-reject" ? "probe_transport_failed" : "probe_failed",
      });
    },
  );

  it("reads exited read_state diagnostics in adoptedRunner.isAlive() and exposes RemoteRunnerRecoveryError via readExitError()", async () => {
    const task = vi.fn(async (operation: any): Promise<unknown> => {
      if (operation.kind === "status") {
        return { kind: "status", taskId: "task", phase: "completed", executionStopped: true, sessionStateAvailable: true };
      }
      if (operation.kind === "read_state") {
        return {
          kind: "state",
          taskId: "task",
          state: {
            schema: "paperclip.runner.durable.state.v1",
            ...requirements.identity,
            lifecycle: "recoverable_failure",
            recoverableFailure: "transport_reconnect_grace_exceeded",
            diagnostics: ["Authorization: Bearer secret-token-value"],
            outbox: [],
          },
        };
      }
      throw new Error(`unexpected operation: ${operation.kind}`);
    });
    const mapReattachmentError = vi.fn((error: unknown) => {
      const diag = readRemoteRunnerRecoveryError(error);
      return diag ? new RemoteRunnerRecoveryError({ ...diag, providerTurnIssued: false }) : error;
    });
    const owner = createPluginRunnerTaskOwner({
      taskId: "task",
      task,
      projectIds: [],
      harness: "codex",
      adoptIdentity: requirements.identity,
      mapReattachmentError,
    });
    const adopted = owner.driver.adoptExistingRunner!;
    expect(await adopted.isAlive()).toBe(false);
    const exitError = await (adopted as { readExitError?: () => Promise<Error | null> }).readExitError?.();
    expect(exitError).toBeInstanceOf(RemoteRunnerRecoveryError);
    expect(readRemoteRunnerRecoveryError(exitError)).toEqual({
      stage: "process_verification",
      reason: "process_not_running",
      providerTurnIssued: false,
      runnerLifecycle: "recoverable_failure",
      runnerSettled: true,
      runnerRecoverableFailure: "transport_reconnect_grace_exceeded",
      runnerDiagnostics: [expect.not.stringContaining("secret-token-value")],
      runnerExitEvidence: "== plugin task status\nphase=completed\nexitCode=unreported\nsessionStateAvailable=true\ndurableState=read",
    });
    expect(task.mock.calls.map(([op]) => op.kind)).toEqual(["status", "read_state"]);
  });

  it("waits for in-flight verifyPluginRunnerTaskReattachment in adoptedRunner.isAlive() instead of racing it", async () => {
    let releaseStatus!: (value: unknown) => void;
    const statusGate = new Promise(resolve => { releaseStatus = resolve; });
    const rpcError = new Error("status rpc transport timeout");
    let rejectStatus!: (error: Error) => void;
    const task = vi.fn((operation: any) => {
      if (operation.kind === "status") {
        return new Promise((_resolve, reject) => {
          rejectStatus = reject;
          void statusGate.then(() => reject(rpcError));
        });
      }
      throw new Error(`unexpected operation: ${operation.kind}`);
    });
    const owner = createPluginRunnerTaskOwner({
      taskId: "task",
      task,
      projectIds: [],
      harness: "codex",
      adoptIdentity: requirements.identity,
    });
    const registration = await owner.driver.controlPlaneRegistration!({} as never, requirements.identity);
    registration.activate!();
    const alivePromise = owner.driver.adoptExistingRunner!.isAlive();
    await vi.waitFor(() => expect(task).toHaveBeenCalledTimes(1));
    rejectStatus(rpcError);
    releaseStatus(undefined);
    const readyCaught = await registration.ready!().catch(error => error);
    expect(await alivePromise).toBe(true);
    expect(readRemoteRunnerRecoveryError(readyCaught)).toEqual({
      stage: "process_verification",
      reason: "probe_transport_failed",
    });
    expect(task).toHaveBeenCalledTimes(1);
    await registration.release("detach");
  });

  it.each(["ready", "suspended"] as const)(
    "records settled warm_settled exit state via readSettledPluginRunnerTaskExitState (%s) and unwraps wrapped cause",
    async lifecycle => {
      const task = vi.fn(async (operation: any): Promise<unknown> => {
        if (operation.kind === "status") {
          return { kind: "status", taskId: "task", phase: "failed", exitCode: 1, executionStopped: true, sessionStateAvailable: true };
        }
        if (operation.kind === "read_state") {
          return {
            kind: "state",
            taskId: "task",
            state: {
              schema: "paperclip.runner.durable.state.v1",
              ...requirements.identity,
              lifecycle,
              outbox: [],
              pendingTerminalDelivery: null,
              pendingProviderCleanup: null,
              warmTransition: null,
            },
          };
        }
        throw new Error(`unexpected operation: ${operation.kind}`);
      });
      const owner = createPluginRunnerTaskOwner({
        taskId: "task",
        task,
        projectIds: [],
        harness: "codex",
        adoptIdentity: requirements.identity,
        settledExitPolicy: "warm_settled",
      });
      const adopted = owner.driver.adoptExistingRunner!;
      expect(await adopted.isAlive()).toBe(false);
      const exitError = await (adopted as { readExitError?: () => Promise<Error | null> }).readExitError?.();
      expect(readSettledPluginRunnerTaskExitState(exitError)).toMatchObject({
        lifecycle,
        runId: requirements.identity.runId,
      });
      const wrapped = new Error("native_adopted_runner_exited", { cause: exitError });
      expect(readSettledPluginRunnerTaskExitState(wrapped)).toMatchObject({ lifecycle });

      await expect(
        verifyPluginRunnerTaskReattachment(task, requirements.identity, "warm_settled"),
      ).rejects.toSatisfy((error: unknown) => Boolean(readSettledPluginRunnerTaskExitState(error)));
    },
  );

  it.each(["ready", "suspended"] as const)(
    "records settled warm_settled exit state when status reports sessionStateAvailable: false but read_state proves settled state (%s)",
    async lifecycle => {
      const task = vi.fn(async (operation: any): Promise<unknown> => {
        if (operation.kind === "status") {
          return { kind: "status", taskId: "task", phase: "failed", exitCode: 1, executionStopped: true, sessionStateAvailable: false };
        }
        if (operation.kind === "read_state") {
          return {
            kind: "state",
            taskId: "task",
            state: {
              schema: "paperclip.runner.durable.state.v1",
              ...requirements.identity,
              lifecycle,
              outbox: [],
              pendingTerminalDelivery: null,
              pendingProviderCleanup: null,
              warmTransition: null,
            },
          };
        }
        throw new Error(`unexpected operation: ${operation.kind}`);
      });
      const owner = createPluginRunnerTaskOwner({
        taskId: "task",
        task,
        projectIds: [],
        harness: "codex",
        adoptIdentity: requirements.identity,
        settledExitPolicy: "warm_settled",
      });
      const adopted = owner.driver.adoptExistingRunner!;
      expect(await adopted.isAlive()).toBe(false);
      const exitError = await (adopted as { readExitError?: () => Promise<Error | null> }).readExitError?.();
      expect(readSettledPluginRunnerTaskExitState(exitError)).toMatchObject({
        lifecycle,
        runId: requirements.identity.runId,
      });

      await expect(
        verifyPluginRunnerTaskReattachment(task, requirements.identity, "warm_settled"),
      ).rejects.toSatisfy((error: unknown) => Boolean(readSettledPluginRunnerTaskExitState(error)));
    },
  );

  it.each([
    "no_policy",
    "not_retained",
    "completed_not_retained",
    "identity_mismatch",
    "unsettled_outbox",
    "pending_terminal",
    "turn_active",
  ] as const)(
    "does not record settled exit state when settled warm_settled proof is absent (%s)",
    async mode => {
      const task = vi.fn(async (operation: any): Promise<unknown> => {
        if (operation.kind === "status") {
          return {
            kind: "status",
            taskId: "task",
            phase: mode === "completed_not_retained" ? "completed" : "failed",
            exitCode: mode === "completed_not_retained" ? 0 : 1,
            executionStopped: true,
            sessionStateAvailable: mode !== "not_retained" && mode !== "completed_not_retained",
          };
        }
        if (operation.kind === "read_state") {
          if (mode === "not_retained") {
            throw new Error("session state unavailable");
          }
          return {
            kind: "state",
            taskId: "task",
            state: {
              schema: "paperclip.runner.durable.state.v1",
              ...requirements.identity,
              ...(mode === "identity_mismatch" ? { runId: "other-run" } : {}),
              lifecycle: mode === "turn_active" ? "turn_active" : "ready",
              outbox: mode === "unsettled_outbox" ? [{ seq: 1 }] : [],
              pendingTerminalDelivery: mode === "pending_terminal" ? { turnId: "t1" } : null,
            },
          };
        }
        throw new Error(`unexpected operation: ${operation.kind}`);
      });
      const owner = createPluginRunnerTaskOwner({
        taskId: "task",
        task,
        projectIds: [],
        harness: "codex",
        adoptIdentity: requirements.identity,
        ...(mode === "no_policy" ? {} : { settledExitPolicy: "warm_settled" as const }),
      });
      const adopted = owner.driver.adoptExistingRunner!;
      expect(await adopted.isAlive()).toBe(false);
      const exitError = await (adopted as { readExitError?: () => Promise<Error | null> }).readExitError?.();
      expect(readSettledPluginRunnerTaskExitState(exitError)).toBeUndefined();
    },
  );

  it("waits past 1500ms for decision-bearing read_state under settledExitPolicy warm_settled and records settled exit state", async () => {
    vi.useFakeTimers();
    try {
      const task = vi.fn(async (operation: any): Promise<unknown> => {
        if (operation.kind === "status") {
          return { kind: "status", taskId: "task", phase: "failed", exitCode: 1, executionStopped: true, sessionStateAvailable: true };
        }
        if (operation.kind === "read_state") {
          return await new Promise(resolve => {
            setTimeout(() => {
              resolve({
                kind: "state",
                taskId: "task",
                state: {
                  schema: "paperclip.runner.durable.state.v1",
                  ...requirements.identity,
                  lifecycle: "ready",
                  outbox: [],
                  pendingTerminalDelivery: null,
                  pendingProviderCleanup: null,
                  warmTransition: null,
                },
              });
            }, 2_500);
          });
        }
        throw new Error(`unexpected operation: ${operation.kind}`);
      });

      const pending = verifyPluginRunnerTaskReattachment(task, requirements.identity, "warm_settled").catch(error => error);
      await vi.advanceTimersByTimeAsync(2_500);
      const caught = await pending;
      expect(caught).toBeInstanceOf(RemoteRunnerRecoveryError);
      expect(readRemoteRunnerRecoveryError(caught)).toMatchObject({
        stage: "process_verification",
        reason: "process_not_running",
        runnerLifecycle: "ready",
        runnerSettled: true,
        runnerExitEvidence: "== plugin task status\nphase=failed\nexitCode=1\nsessionStateAvailable=true\ndurableState=read",
      });
      expect(readSettledPluginRunnerTaskExitState(caught)).toMatchObject({
        lifecycle: "ready",
        runId: requirements.identity.runId,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries transient retryable pluginTaskError on read_state under settledExitPolicy warm_settled", async () => {
    vi.useFakeTimers();
    try {
      let readStateCalls = 0;
      const task = vi.fn(async (operation: any): Promise<unknown> => {
        if (operation.kind === "status") {
          return { kind: "status", taskId: "task", phase: "failed", exitCode: 1, executionStopped: true, sessionStateAvailable: true };
        }
        if (operation.kind === "read_state") {
          readStateCalls += 1;
          if (readStateCalls === 1) {
            throw Object.assign(new Error("transient state read unavailable"), {
              pluginTaskError: { operation: "read_state", code: "plugin_task_unavailable", retryable: true },
            });
          }
          return {
            kind: "state",
            taskId: "task",
            state: {
              schema: "paperclip.runner.durable.state.v1",
              ...requirements.identity,
              lifecycle: "suspended",
              outbox: [],
              pendingTerminalDelivery: null,
              pendingProviderCleanup: null,
              warmTransition: null,
            },
          };
        }
        throw new Error(`unexpected operation: ${operation.kind}`);
      });

      const pending = verifyPluginRunnerTaskReattachment(task, requirements.identity, "warm_settled").catch(error => error);
      await vi.advanceTimersByTimeAsync(100);
      const caught = await pending;
      expect(task.mock.calls.map(([op]) => op.kind)).toEqual(["status", "read_state", "read_state"]);
      expect(readRemoteRunnerRecoveryError(caught)).toMatchObject({
        stage: "process_verification",
        reason: "process_not_running",
        runnerLifecycle: "suspended",
        runnerSettled: true,
        runnerExitEvidence: "== plugin task status\nphase=failed\nexitCode=1\nsessionStateAvailable=true\ndurableState=read",
      });
      expect(readSettledPluginRunnerTaskExitState(caught)).toMatchObject({
        lifecycle: "suspended",
        runId: requirements.identity.runId,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("still bounds hung read_state under settledExitPolicy warm_settled at 15000ms and fails closed", async () => {
    vi.useFakeTimers();
    try {
      const task = vi.fn(async (operation: any): Promise<unknown> => {
        if (operation.kind === "status") {
          return { kind: "status", taskId: "task", phase: "failed", exitCode: 1, executionStopped: true, sessionStateAvailable: true };
        }
        if (operation.kind === "read_state") {
          return new Promise(() => {});
        }
        throw new Error(`unexpected operation: ${operation.kind}`);
      });

      const pending = verifyPluginRunnerTaskReattachment(task, requirements.identity, "warm_settled").catch(error => error);
      await vi.advanceTimersByTimeAsync(15_000);
      const caught = await pending;
      expect(caught).toBeInstanceOf(RemoteRunnerRecoveryError);
      expect(readRemoteRunnerRecoveryError(caught)).toEqual({
        stage: "process_verification",
        reason: "process_not_running",
        runnerExitEvidence: "== plugin task status\nphase=failed\nexitCode=1\nsessionStateAvailable=true\ndurableState=read_failed",
      });
      expect(readSettledPluginRunnerTaskExitState(caught)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not retry non-retryable pluginTaskError and fails closed on unsettled slow read_state under warm_settled", async () => {
    const nonRetryableTask = vi.fn(async (operation: any): Promise<unknown> => {
      if (operation.kind === "status") {
        return { kind: "status", taskId: "task", phase: "failed", exitCode: 1, executionStopped: true, sessionStateAvailable: true };
      }
      if (operation.kind === "read_state") {
        throw Object.assign(new Error("invalid identity"), {
          pluginTaskError: { operation: "read_state", code: "invalid_identity", retryable: false },
        });
      }
      throw new Error(`unexpected operation: ${operation.kind}`);
    });
    const nonRetryableCaught = await verifyPluginRunnerTaskReattachment(nonRetryableTask, requirements.identity, "warm_settled").catch(error => error);
    expect(nonRetryableTask.mock.calls.map(([op]) => op.kind)).toEqual(["status", "read_state"]);
    expect(readSettledPluginRunnerTaskExitState(nonRetryableCaught)).toBeUndefined();

    vi.useFakeTimers();
    try {
      const unsettledTask = vi.fn(async (operation: any): Promise<unknown> => {
        if (operation.kind === "status") {
          return { kind: "status", taskId: "task", phase: "failed", exitCode: 1, executionStopped: true, sessionStateAvailable: true };
        }
        if (operation.kind === "read_state") {
          return await new Promise(resolve => {
            setTimeout(() => {
              resolve({
                kind: "state",
                taskId: "task",
                state: {
                  schema: "paperclip.runner.durable.state.v1",
                  ...requirements.identity,
                  lifecycle: "turn_active",
                  outbox: [],
                  pendingTerminalDelivery: null,
                  pendingProviderCleanup: null,
                  warmTransition: null,
                },
              });
            }, 2_500);
          });
        }
        throw new Error(`unexpected operation: ${operation.kind}`);
      });
      const pending = verifyPluginRunnerTaskReattachment(unsettledTask, requirements.identity, "warm_settled").catch(error => error);
      await vi.advanceTimersByTimeAsync(2_500);
      const caught = await pending;
      expect(readRemoteRunnerRecoveryError(caught)).toMatchObject({
        runnerLifecycle: "turn_active",
        runnerExitEvidence: "== plugin task status\nphase=failed\nexitCode=1\nsessionStateAvailable=true\ndurableState=read",
      });
      expect(readSettledPluginRunnerTaskExitState(caught)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("caps persistent retryable read_state failures at three attempts and enforces the shared 15000ms budget across retries", async () => {
    vi.useFakeTimers();
    try {
      const alwaysFailingTask = vi.fn(async (operation: any): Promise<unknown> => {
        if (operation.kind === "status") {
          return { kind: "status", taskId: "task", phase: "failed", exitCode: 1, executionStopped: true, sessionStateAvailable: true };
        }
        if (operation.kind === "read_state") {
          throw Object.assign(new Error("transient state read unavailable"), {
            pluginTaskError: { operation: "read_state", code: "plugin_task_unavailable", retryable: true },
          });
        }
        throw new Error(`unexpected operation: ${operation.kind}`);
      });

      const exhaustedPending = verifyPluginRunnerTaskReattachment(alwaysFailingTask, requirements.identity, "warm_settled").catch(error => error);
      await vi.advanceTimersByTimeAsync(400);
      const exhaustedCaught = await exhaustedPending;
      expect(alwaysFailingTask.mock.calls.map(([op]) => op.kind)).toEqual(["status", "read_state", "read_state", "read_state"]);
      expect(readRemoteRunnerRecoveryError(exhaustedCaught)).toEqual({
        stage: "process_verification",
        reason: "process_not_running",
        runnerExitEvidence: "== plugin task status\nphase=failed\nexitCode=1\nsessionStateAvailable=true\ndurableState=read_failed",
      });
      expect(readSettledPluginRunnerTaskExitState(exhaustedCaught)).toBeUndefined();

      let laterHangCalls = 0;
      const laterHangTask = vi.fn(async (operation: any): Promise<unknown> => {
        if (operation.kind === "status") {
          return { kind: "status", taskId: "task", phase: "failed", exitCode: 1, executionStopped: true, sessionStateAvailable: true };
        }
        if (operation.kind === "read_state") {
          laterHangCalls += 1;
          if (laterHangCalls === 1) {
            return await new Promise((_resolve, reject) => {
              setTimeout(() => {
                reject(Object.assign(new Error("transient state read unavailable"), {
                  pluginTaskError: { operation: "read_state", code: "plugin_task_unavailable", retryable: true },
                }));
              }, 5_000);
            });
          }
          return new Promise(() => {});
        }
        throw new Error(`unexpected operation: ${operation.kind}`);
      });

      const laterHangPending = verifyPluginRunnerTaskReattachment(laterHangTask, requirements.identity, "warm_settled").catch(error => error);
      await vi.advanceTimersByTimeAsync(15_000);
      const laterHangCaught = await laterHangPending;
      expect(laterHangTask.mock.calls.map(([op]) => op.kind)).toEqual(["status", "read_state", "read_state"]);
      expect(readRemoteRunnerRecoveryError(laterHangCaught)).toEqual({
        stage: "process_verification",
        reason: "process_not_running",
        runnerExitEvidence: "== plugin task status\nphase=failed\nexitCode=1\nsessionStateAvailable=true\ndurableState=read_failed",
      });
      expect(readSettledPluginRunnerTaskExitState(laterHangCaught)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("sendStopOnce retry behavior", () => {
  const retryableStopError = () =>
    Object.assign(
      new Error("Plugin-provided Runner execution operation unavailable; reconcile the same task before retrying"),
      {
        pluginTaskError: {
          operation: "stop" as const,
          rpcErrorCode: "worker_error" as const,
          cause: "worker_exception" as const,
          retryable: true,
        },
      },
    );

  it("retries transient retryable worker_exception stop failures during checkpoint and proves retirement", async () => {
    const recordedDelays: number[] = [];
    timerDelays.capture = recordedDelays;
    try {
      const { task } = provider();
      const perform = task.getMockImplementation()!;
      let stopAttempts = 0;
      task.mockImplementation(async operation => {
        if (operation.kind === "stop") {
          stopAttempts += 1;
          if (stopAttempts <= 2) throw retryableStopError();
        }
        return perform(operation);
      });
      ingress.connect.mockReturnValue({ ready: Promise.resolve(), close: async () => {} });
      const retained = vi.fn(async () => {});
      const owner = createPluginRunnerTaskOwner({
        taskId: "task",
        projectAuthCheckVersion: 1,
        task,
        projectIds: [],
        harness: "codex",
        warmTaskVersion: 1,
        accountIdentity: "account",
        onSessionRetained: retained,
      });
      await prepare(owner);
      const registration = await owner.registration({} as never, "run");
      const spec = launchSpec();
      spec.nativeRunner!.lifecyclePolicy = { mode: "warm", idleTimeoutMs: 300_000 };
      const handle = owner.launcher(spec);
      registration.activate();
      await registration.ready();
      await registration.release();

      await registration.checkpoint("settled");
      await handle.completion;

      expect(stopAttempts).toBe(3);
      expect(recordedDelays).toEqual([50, 100]);
      expect(owner.isRetired()).toBe(true);
      expect(retained).toHaveBeenCalledTimes(1);
      expect(await owner.retireSupersededTask()).toBe(true);
      expect(task.mock.calls.filter(([op]) => op.kind === "stop")).toHaveLength(3);
    } finally {
      timerDelays.capture = null;
    }
  });

  it("retries transient worker_exception during retireSupersededTask without resending stop once confirmed", async () => {
    const { task } = provider();
    const perform = task.getMockImplementation()!;
    let stopAttempts = 0;
    task.mockImplementation(async operation => {
      if (operation.kind === "stop") {
        stopAttempts += 1;
        if (stopAttempts === 1) throw retryableStopError();
      }
      return perform(operation);
    });
    ingress.connect.mockReturnValue({ ready: Promise.resolve(), close: async () => {} });
    const owner = createPluginRunnerTaskOwner({
      taskId: "task",
      projectAuthCheckVersion: 1,
      task,
      projectIds: [],
      harness: "codex",
      warmTaskVersion: 1,
      accountIdentity: "account",
      pollMs: 1,
    });
    await prepare(owner);
    const registration = await owner.registration({} as never, "run");
    const spec = launchSpec();
    spec.nativeRunner!.lifecyclePolicy = { mode: "warm", idleTimeoutMs: 300_000 };
    const handle = owner.launcher(spec);
    registration.activate();
    await registration.ready();
    await registration.release();

    await expect(owner.retireSupersededTask()).resolves.toBe(true);
    await handle.completion;
    expect(stopAttempts).toBe(2);
    expect(owner.isRetired()).toBe(true);

    await registration.checkpoint("unsettled");
    expect(task.mock.calls.filter(([op]) => op.kind === "stop")).toHaveLength(2);
  });

  it.each([
    {
      label: "capability_denied with retryable: false",
      pluginTaskError: {
        operation: "stop" as const,
        rpcErrorCode: "capability_denied" as const,
        cause: "capability_denied" as const,
        retryable: false,
      },
    },
    {
      label: "capability_denied inferred from rpcErrorCode",
      pluginTaskError: {
        operation: "stop" as const,
        rpcErrorCode: "capability_denied" as const,
      },
    },
    {
      label: "invalid_request inferred from cause",
      pluginTaskError: {
        operation: "stop" as const,
        rpcErrorCode: "worker_error" as const,
        cause: "invalid_request" as const,
      },
    },
    {
      label: "plain error without pluginTaskError metadata",
      pluginTaskError: undefined,
    },
  ])("fails closed without retrying non-retryable or unclassified stop error ($label)", async ({ pluginTaskError }) => {
    const recordedDelays: number[] = [];
    timerDelays.capture = recordedDelays;
    try {
      const { task } = provider();
      const perform = task.getMockImplementation()!;
      const fatalError = pluginTaskError
        ? Object.assign(new Error("non-retryable stop failure"), { pluginTaskError })
        : new Error("non-retryable stop failure");
      task.mockImplementation(async operation => {
        if (operation.kind === "stop") throw fatalError;
        return perform(operation);
      });
      ingress.connect.mockReturnValue({ ready: Promise.resolve(), close: async () => {} });
      const owner = createPluginRunnerTaskOwner({
        taskId: "task",
        projectAuthCheckVersion: 1,
        task,
        projectIds: [],
        harness: "codex",
        warmTaskVersion: 1,
        accountIdentity: "account",
      });
      await prepare(owner);
      const registration = await owner.registration({} as never, "run");
      const spec = launchSpec();
      spec.nativeRunner!.lifecyclePolicy = { mode: "warm", idleTimeoutMs: 300_000 };
      owner.launcher(spec);
      registration.activate();
      await registration.ready();
      await registration.release();

      await expect(registration.checkpoint("settled")).rejects.toThrow("non-retryable stop failure");
      expect(task.mock.calls.filter(([op]) => op.kind === "stop")).toHaveLength(1);
      expect(recordedDelays).toEqual([]);
      expect(owner.isRetired()).toBe(false);
    } finally {
      timerDelays.capture = null;
    }
  });

  it("bounds stop retries on persistent transient failures and allows later retirement recovery", async () => {
    const recordedDelays: number[] = [];
    timerDelays.capture = recordedDelays;
    try {
      const { task } = provider();
      const perform = task.getMockImplementation()!;
      let stopAttempts = 0;
      task.mockImplementation(async operation => {
        if (operation.kind === "stop") {
          stopAttempts += 1;
          if (stopAttempts <= 5) throw retryableStopError();
        }
        return perform(operation);
      });
      ingress.connect.mockReturnValue({ ready: Promise.resolve(), close: async () => {} });
      const owner = createPluginRunnerTaskOwner({
        taskId: "task",
        projectAuthCheckVersion: 1,
        task,
        projectIds: [],
        harness: "codex",
        warmTaskVersion: 1,
        accountIdentity: "account",
      });
      await prepare(owner);
      const registration = await owner.registration({} as never, "run");
      const spec = launchSpec();
      spec.nativeRunner!.lifecyclePolicy = { mode: "warm", idleTimeoutMs: 300_000 };
      const handle = owner.launcher(spec);
      registration.activate();
      await registration.ready();
      await registration.release();

      await expect(registration.checkpoint("settled")).rejects.toThrow("reconcile the same task before retrying");
      expect(stopAttempts).toBe(5);
      expect(recordedDelays).toEqual([50, 100, 200, 350]);
      expect(owner.isRetired()).toBe(false);

      await expect(owner.retireSupersededTask()).resolves.toBe(true);
      await handle.completion;
      expect(stopAttempts).toBe(6);
      expect(owner.isRetired()).toBe(true);
    } finally {
      timerDelays.capture = null;
    }
  });

  it("stops retrying stop when the wall-clock retry window is exhausted", async () => {
    const recordedDelays: number[] = [];
    timerDelays.capture = recordedDelays;
    let clock = 1_000_000;
    const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
    try {
      const { task } = provider();
      const perform = task.getMockImplementation()!;
      let stopAttempts = 0;
      task.mockImplementation(async operation => {
        if (operation.kind === "stop") {
          stopAttempts += 1;
          clock += 15_000;
          throw retryableStopError();
        }
        return perform(operation);
      });
      ingress.connect.mockReturnValue({ ready: Promise.resolve(), close: async () => {} });
      const owner = createPluginRunnerTaskOwner({
        taskId: "task",
        projectAuthCheckVersion: 1,
        task,
        projectIds: [],
        harness: "codex",
        warmTaskVersion: 1,
        accountIdentity: "account",
      });
      await prepare(owner);
      const registration = await owner.registration({} as never, "run");
      const spec = launchSpec();
      spec.nativeRunner!.lifecyclePolicy = { mode: "warm", idleTimeoutMs: 300_000 };
      owner.launcher(spec);
      registration.activate();
      await registration.ready();
      await registration.release();

      await expect(registration.checkpoint("settled")).rejects.toThrow("reconcile the same task before retrying");
      expect(stopAttempts).toBe(1);
      expect(recordedDelays).toEqual([]);
      expect(owner.isRetired()).toBe(false);
    } finally {
      now.mockRestore();
      timerDelays.capture = null;
    }
  });

  it("stops retrying stop when the wall-clock retry window expires during the backoff delay", async () => {
    const recordedDelays: number[] = [];
    let clock = 1_000_000;
    const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
    timerDelays.capture = recordedDelays;
    timerDelays.onDelay = () => {
      clock += 2_500;
    };
    try {
      const { task } = provider();
      const perform = task.getMockImplementation()!;
      let stopAttempts = 0;
      task.mockImplementation(async operation => {
        if (operation.kind === "stop") {
          stopAttempts += 1;
          throw retryableStopError();
        }
        return perform(operation);
      });
      ingress.connect.mockReturnValue({ ready: Promise.resolve(), close: async () => {} });
      const owner = createPluginRunnerTaskOwner({
        taskId: "task",
        projectAuthCheckVersion: 1,
        task,
        projectIds: [],
        harness: "codex",
        warmTaskVersion: 1,
        accountIdentity: "account",
      });
      await prepare(owner);
      const registration = await owner.registration({} as never, "run");
      const spec = launchSpec();
      spec.nativeRunner!.lifecyclePolicy = { mode: "warm", idleTimeoutMs: 300_000 };
      owner.launcher(spec);
      registration.activate();
      await registration.ready();
      await registration.release();

      await expect(registration.checkpoint("settled")).rejects.toThrow("reconcile the same task before retrying");
      expect(stopAttempts).toBe(1);
      expect(recordedDelays).toEqual([50]);
      expect(owner.isRetired()).toBe(false);
    } finally {
      now.mockRestore();
      timerDelays.onDelay = null;
      timerDelays.capture = null;
    }
  });

  it("stops retrying stop when the owner detaches while stop is in flight", async () => {
    const { task } = provider();
    const perform = task.getMockImplementation()!;
    let rejectFirstStop!: (error: Error) => void;
    let stopAttempts = 0;
    task.mockImplementation(async operation => {
      if (operation.kind === "stop") {
        stopAttempts += 1;
        if (stopAttempts === 1) {
          return new Promise((_resolve, reject) => { rejectFirstStop = reject; });
        }
      }
      return perform(operation);
    });
    ingress.connect.mockReturnValue({ ready: Promise.resolve(), close: async () => {} });
    const owner = createPluginRunnerTaskOwner({
      taskId: "task",
      projectAuthCheckVersion: 1,
      task,
      projectIds: [],
      harness: "codex",
      warmTaskVersion: 1,
      accountIdentity: "account",
      pollMs: 1,
    });
    await prepare(owner);
    const registration = await owner.registration({} as never, "run");
    const spec = launchSpec();
    spec.nativeRunner!.lifecyclePolicy = { mode: "warm", idleTimeoutMs: 300_000 };
    owner.launcher(spec);
    registration.activate();
    await registration.ready();

    const checkpointPromise = registration.checkpoint("unsettled");
    await vi.waitFor(() => expect(stopAttempts).toBe(1));
    await registration.release("detach");
    rejectFirstStop(retryableStopError());

    await expect(checkpointPromise).rejects.toThrow("Plugin Runner termination cancelled");
    expect(stopAttempts).toBe(1);
    expect(owner.isRetired()).toBe(false);
  });

  it("stops retrying stop when the owner detaches during the retry backoff delay", async () => {
    const recordedDelays: number[] = [];
    let delayEntered!: () => void;
    let releaseDelay!: () => void;
    const delayStarted = new Promise<void>(resolve => { delayEntered = resolve; });
    const delayGate = new Promise<void>(resolve => { releaseDelay = resolve; });
    timerDelays.capture = recordedDelays;
    timerDelays.onDelay = () => {
      delayEntered();
      return delayGate;
    };
    try {
      const { task } = provider();
      const perform = task.getMockImplementation()!;
      let stopAttempts = 0;
      task.mockImplementation(async operation => {
        if (operation.kind === "stop") {
          stopAttempts += 1;
          if (stopAttempts === 1) throw retryableStopError();
        }
        return perform(operation);
      });
      ingress.connect.mockReturnValue({ ready: Promise.resolve(), close: async () => {} });
      const owner = createPluginRunnerTaskOwner({
        taskId: "task",
        projectAuthCheckVersion: 1,
        task,
        projectIds: [],
        harness: "codex",
        warmTaskVersion: 1,
        accountIdentity: "account",
        pollMs: 1,
      });
      await prepare(owner);
      const registration = await owner.registration({} as never, "run");
      const spec = launchSpec();
      spec.nativeRunner!.lifecyclePolicy = { mode: "warm", idleTimeoutMs: 300_000 };
      owner.launcher(spec);
      registration.activate();
      await registration.ready();

      const checkpointPromise = registration.checkpoint("unsettled");
      await delayStarted;
      await registration.release("detach");
      releaseDelay();

      await expect(checkpointPromise).rejects.toThrow("Plugin Runner termination cancelled");
      expect(stopAttempts).toBe(1);
      expect(recordedDelays).toEqual([1]);
      expect(owner.isRetired()).toBe(false);
    } finally {
      timerDelays.onDelay = null;
      timerDelays.capture = null;
    }
  });

  it("routes stop, status, read_state, credentials, and complete through a same-task retirement transport", async () => {
    const { task: predecessorTask } = provider();
    const predecessorPerform = predecessorTask.getMockImplementation()!;
    let predecessorSuperseded = false;
    predecessorTask.mockImplementation(async operation => {
      if (predecessorSuperseded && ["stop", "status", "read_state", "credentials", "complete"].includes(operation.kind)) {
        throw retryableStopError();
      }
      return predecessorPerform(operation);
    });
    let successorStopped = false;
    let capturedIdentity: Record<string, unknown> | undefined;
    const successorTask = vi.fn(async (rawOperation: unknown, options?: { expectedTaskId?: string }) => {
      const operation = rawOperation as { kind: string; identity?: Record<string, unknown> };
      expect(options).toEqual({ expectedTaskId: "task" });
      if (operation.kind === "stop") {
        successorStopped = true;
        return { kind: "accepted", taskId: "task" };
      }
      if (operation.kind === "status") {
        return { kind: "status", taskId: "task", phase: successorStopped ? "completed" : "running", exitCode: 0, executionStopped: successorStopped, sessionStateAvailable: true };
      }
      if (operation.kind === "read_state") {
        capturedIdentity = operation.identity;
        return { kind: "state", taskId: "task", state: { schema: "paperclip.runner.durable.state.v1", lifecycle: "suspended", ...operation.identity } };
      }
      if (operation.kind === "credentials") {
        return { kind: "credentials", taskId: "task", credential: { type: "auth-file", provider: "codex", content: "{\"rotated\":true}" } };
      }
      if (operation.kind === "complete") {
        return { kind: "accepted", taskId: "task" };
      }
      throw new Error(`Unexpected successor retirement operation: ${operation.kind}`);
    });
    const onCredentials = vi.fn(async () => undefined);
    const onSessionRetained = vi.fn(async () => undefined);
    ingress.connect.mockReturnValue({ ready: Promise.resolve(), close: async () => {} });
    const owner = createPluginRunnerTaskOwner({
      taskId: "task",
      projectAuthCheckVersion: 1,
      task: predecessorTask,
      projectIds: [],
      harness: "codex",
      warmTaskVersion: 1,
      accountIdentity: "account",
      onCredentials,
      onSessionRetained,
      pollMs: 1,
    });
    await prepare(owner);
    const registration = await owner.registration({} as never, "run");
    const spec = launchSpec();
    spec.nativeRunner!.lifecyclePolicy = { mode: "warm", idleTimeoutMs: 300_000 };
    const handle = owner.launcher(spec);
    registration.activate();
    await registration.ready();
    await registration.release();

    predecessorSuperseded = true;
    await owner.withSameTaskRetirementTransport({ taskId: "task", task: successorTask }, async () => {
      // Simulates awaitRunnerSuspensionBarrier reading suspended runner-state.json before checkpoint.
      const suspendedState = await owner.driver.readRunnerState!();
      expect(suspendedState.lifecycle).toBe("suspended");
      await registration.checkpoint("settled");
    });
    await handle.completion;

    expect(owner.isRetired()).toBe(true);
    expect(successorTask.mock.calls.map(([op]) => (op as { kind: string }).kind)).toEqual([
      "read_state",
      "stop",
      "status",
      "credentials",
      "read_state",
      "complete",
    ]);
    expect(capturedIdentity).toMatchObject({ runId: "run" });
    expect(predecessorTask.mock.calls.filter(([op]) => op.kind === "stop")).toHaveLength(0);
    expect(predecessorTask.mock.calls.filter(([op]) => op.kind === "complete")).toHaveLength(0);
    expect(predecessorTask.mock.calls.filter(([op]) => op.kind === "credentials")).toHaveLength(0);
    expect(predecessorTask.mock.calls.filter(([op]) => op.kind === "read_state")).toHaveLength(0);
    expect(onCredentials).toHaveBeenCalledWith({ type: "auth-file", provider: "codex", content: "{\"rotated\":true}" });
    expect(onSessionRetained).toHaveBeenCalledTimes(1);
  });

  it("keeps non-retirement operations on the predecessor transport even inside withSameTaskRetirementTransport", async () => {
    const { task: predecessorTask } = provider();
    const successorTask = vi.fn(async () => ({ kind: "accepted", taskId: "task" }));
    ingress.connect.mockReturnValue({ ready: Promise.resolve(), close: async () => {} });
    const owner = createPluginRunnerTaskOwner({
      taskId: "task",
      projectAuthCheckVersion: 1,
      task: predecessorTask,
      projectIds: [],
      harness: "codex",
      warmTaskVersion: 1,
      accountIdentity: "account",
      pollMs: 1,
    });
    await prepare(owner);
    const registration = await owner.registration({} as never, "run");
    const spec = launchSpec();
    spec.nativeRunner!.lifecyclePolicy = { mode: "warm", idleTimeoutMs: 300_000 };
    const handle = owner.launcher(spec);
    registration.activate();
    await registration.ready();
    predecessorTask.mockClear();

    await owner.withSameTaskRetirementTransport({ taskId: "task", task: successorTask }, async () => {
      await expect(owner.readWorkspaceFile("README.md", 1024)).rejects.toThrow();
    });
    await registration.release("detach");

    expect(successorTask).not.toHaveBeenCalled();
    expect(predecessorTask).toHaveBeenCalledWith(expect.objectContaining({ kind: "read_file" }), { expectedTaskId: "task" });
  });

  it("refuses to substitute a retirement transport whose taskId does not match the owner's taskId", async () => {
    const { task: predecessorTask } = provider();
    const successorTask = vi.fn(async () => ({ kind: "accepted", taskId: "other-task" }));
    const owner = createPluginRunnerTaskOwner({
      taskId: "task-1",
      projectAuthCheckVersion: 1,
      task: predecessorTask,
      projectIds: [],
      harness: "codex",
      warmTaskVersion: 1,
      pollMs: 1,
    });

    await expect(
      owner.withSameTaskRetirementTransport({ taskId: "task-2", task: successorTask }, async () => "unreachable"),
    ).rejects.toThrow("Plugin Runner physical task mismatch");
    expect(successorTask).not.toHaveBeenCalled();
  });

  it("retires a superseded task over same-task retirement transport even after an earlier unretired detach", async () => {
    const { task: predecessorTask } = provider();
    const predecessorPerform = predecessorTask.getMockImplementation()!;
    let predecessorSuperseded = false;
    predecessorTask.mockImplementation(async operation => {
      if (predecessorSuperseded && ["release", "stop", "status", "read_state", "credentials", "complete"].includes(operation.kind)) {
        throw retryableStopError();
      }
      return predecessorPerform(operation);
    });
    let successorStopped = false;
    const successorTask = vi.fn(async (rawOperation: unknown, options?: { expectedTaskId?: string }) => {
      const operation = rawOperation as { kind: string };
      expect(options).toEqual({ expectedTaskId: "task" });
      if (operation.kind === "stop") {
        successorStopped = true;
        return { kind: "accepted", taskId: "task" };
      }
      if (operation.kind === "status") {
        return {
          kind: "status",
          taskId: "task",
          phase: successorStopped ? "cancelled" : "running",
          executionStopped: successorStopped,
          sessionStateAvailable: false,
        };
      }
      if (operation.kind === "credentials") {
        return {
          kind: "credentials",
          taskId: "task",
          credential: { type: "auth-file", provider: "codex", content: "{\"rotated\":true}" },
        };
      }
      if (operation.kind === "complete") {
        return { kind: "accepted", taskId: "task" };
      }
      throw new Error(`Unexpected successor retirement operation: ${operation.kind}`);
    });
    const onCredentials = vi.fn(async () => undefined);
    ingress.connect.mockReturnValue({ ready: Promise.resolve(), close: async () => {} });
    const baseInput = {
      taskId: "task",
      projectAuthCheckVersion: 1 as const,
      task: predecessorTask,
      projectIds: [] as readonly string[],
      harness: "codex",
      warmTaskVersion: 1 as const,
      releaseResumeVersion: 1 as const,
      accountIdentity: "account",
      onCredentials,
      pollMs: 1,
    };
    const owner = createPluginRunnerTaskOwner(baseInput);
    await prepare(owner);
    const registration = await owner.registration({} as never, "run");
    const spec = launchSpec();
    spec.nativeRunner!.lifecyclePolicy = { mode: "warm", idleTimeoutMs: 300_000 };
    const handle = owner.launcher(spec);
    registration.activate();
    await registration.ready();

    predecessorSuperseded = true;
    await expect(registration.checkpoint("unsettled")).rejects.toThrow("reconcile the same task before retrying");
    await registration.release("detach");
    expect(owner.isRetired()).toBe(false);
    expect(() => owner.rebind({ ...baseInput, authorityRunId: "next-run" })).toThrow("cannot be rebound");
    await expect(owner.release(requirements.identity)).rejects.toThrow("operation cancelled");

    const retired = await owner.withSameTaskRetirementTransport(
      { taskId: "task", task: successorTask },
      () => owner.retireSupersededTask(),
    );
    expect(retired).toBe(true);
    await handle.completion;
    expect(owner.isRetired()).toBe(true);
    expect(successorTask.mock.calls.map(([op]) => (op as { kind: string }).kind)).toEqual([
      "stop",
      "status",
      "credentials",
      "complete",
    ]);
    expect(onCredentials).toHaveBeenCalledWith({
      type: "auth-file",
      provider: "codex",
      content: "{\"rotated\":true}",
    });
  });

  it("starts a fresh retirement stop over same-task retirement transport when an earlier stop was detached mid-flight", async () => {
    const { task: predecessorTask } = provider();
    const predecessorPerform = predecessorTask.getMockImplementation()!;
    let rejectHungPredecessorStop!: (error: Error) => void;
    let predecessorStopAttempts = 0;
    predecessorTask.mockImplementation(async operation => {
      if (operation.kind === "stop") {
        predecessorStopAttempts += 1;
        return new Promise((_resolve, reject) => {
          rejectHungPredecessorStop = reject;
        });
      }
      return predecessorPerform(operation);
    });
    let successorStopped = false;
    const successorTask = vi.fn(async (rawOperation: unknown) => {
      const operation = rawOperation as { kind: string };
      if (operation.kind === "stop") {
        successorStopped = true;
        return { kind: "accepted", taskId: "task" };
      }
      if (operation.kind === "status") {
        return {
          kind: "status",
          taskId: "task",
          phase: successorStopped ? "cancelled" : "running",
          executionStopped: successorStopped,
          sessionStateAvailable: false,
        };
      }
      if (operation.kind === "credentials") {
        return { kind: "credentials", taskId: "task", credential: null };
      }
      if (operation.kind === "complete") {
        return { kind: "accepted", taskId: "task" };
      }
      throw new Error(`Unexpected successor retirement operation: ${operation.kind}`);
    });
    ingress.connect.mockReturnValue({ ready: Promise.resolve(), close: async () => {} });
    const owner = createPluginRunnerTaskOwner({
      taskId: "task",
      projectAuthCheckVersion: 1,
      task: predecessorTask,
      projectIds: [],
      harness: "codex",
      warmTaskVersion: 1,
      accountIdentity: "account",
      onCredentials: async () => undefined,
      pollMs: 1,
    });
    await prepare(owner);
    const registration = await owner.registration({} as never, "run");
    const spec = launchSpec();
    spec.nativeRunner!.lifecyclePolicy = { mode: "warm", idleTimeoutMs: 300_000 };
    const handle = owner.launcher(spec);
    registration.activate();
    await registration.ready();

    const predecessorCheckpoint = registration.checkpoint("unsettled");
    void predecessorCheckpoint.catch(() => undefined);
    await vi.waitFor(() => expect(predecessorStopAttempts).toBe(1));
    await registration.release("detach");
    expect(owner.isRetired()).toBe(false);

    try {
      const retired = await owner.withSameTaskRetirementTransport(
        { taskId: "task", task: successorTask },
        () => owner.retireSupersededTask(),
      );
      expect(retired).toBe(true);
      await handle.completion;
      expect(owner.isRetired()).toBe(true);

      rejectHungPredecessorStop(retryableStopError());
      await expect(predecessorCheckpoint).rejects.toThrow("Plugin Runner termination cancelled");
      expect(predecessorStopAttempts).toBe(1);
      expect(owner.isRetired()).toBe(true);
    } finally {
      rejectHungPredecessorStop?.(retryableStopError());
    }
  });

  it("cancels in-flight status confirmation polling on detach and confirms retirement over same-task retirement transport", async () => {
    const { task: predecessorTask } = provider();
    const predecessorPerform = predecessorTask.getMockImplementation()!;
    let predecessorStopping = false;
    let statusPollsAfterStop = 0;
    let rejectHungStatus!: (error: Error) => void;
    predecessorTask.mockImplementation(async operation => {
      if (operation.kind === "stop") {
        predecessorStopping = true;
        return { kind: "accepted", taskId: "task" };
      }
      if (operation.kind === "status" && predecessorStopping) {
        statusPollsAfterStop += 1;
        return new Promise((_resolve, reject) => {
          rejectHungStatus = reject;
        });
      }
      return predecessorPerform(operation);
    });
    const successorTask = vi.fn(async (rawOperation: unknown) => {
      const operation = rawOperation as { kind: string };
      if (operation.kind === "status") {
        return {
          kind: "status",
          taskId: "task",
          phase: "cancelled",
          executionStopped: true,
          sessionStateAvailable: false,
        };
      }
      if (operation.kind === "credentials") {
        return { kind: "credentials", taskId: "task", credential: null };
      }
      if (operation.kind === "complete") {
        return { kind: "accepted", taskId: "task" };
      }
      throw new Error(`Unexpected successor retirement operation: ${operation.kind}`);
    });
    ingress.connect.mockReturnValue({ ready: Promise.resolve(), close: async () => {} });
    const owner = createPluginRunnerTaskOwner({
      taskId: "task",
      projectAuthCheckVersion: 1,
      task: predecessorTask,
      projectIds: [],
      harness: "codex",
      warmTaskVersion: 1,
      accountIdentity: "account",
      onCredentials: async () => undefined,
      pollMs: 1,
    });
    await prepare(owner);
    const registration = await owner.registration({} as never, "run");
    const spec = launchSpec();
    spec.nativeRunner!.lifecyclePolicy = { mode: "warm", idleTimeoutMs: 300_000 };
    const handle = owner.launcher(spec);
    registration.activate();
    await registration.ready();

    const predecessorCheckpoint = registration.checkpoint("unsettled");
    void predecessorCheckpoint.catch(() => undefined);
    await vi.waitFor(() => expect(statusPollsAfterStop).toBe(1));
    await registration.release("detach");
    expect(owner.isRetired()).toBe(false);

    try {
      const retired = await owner.withSameTaskRetirementTransport(
        { taskId: "task", task: successorTask },
        () => owner.retireSupersededTask(),
      );
      expect(retired).toBe(true);
      await handle.completion;
      expect(owner.isRetired()).toBe(true);

      rejectHungStatus(retryableStopError());
      await expect(predecessorCheckpoint).rejects.toThrow("Plugin Runner termination cancelled");
      expect(statusPollsAfterStop).toBe(1);
    } finally {
      rejectHungStatus?.(retryableStopError());
    }
  });

  it("deduplicates concurrent retireSupersededTask calls and preserves detached guards if retirement fails", async () => {
    const { task: predecessorTask } = provider();
    const predecessorPerform = predecessorTask.getMockImplementation()!;
    let failStop = true;
    let releaseCredentials!: () => void;
    const credentialsGate = new Promise<void>(resolve => {
      releaseCredentials = resolve;
    });
    predecessorTask.mockImplementation(async operation => {
      if (operation.kind === "stop" && failStop) {
        throw new Error("fatal retirement stop failure");
      }
      if (operation.kind === "credentials") {
        await credentialsGate;
        return {
          kind: "credentials",
          taskId: "task",
          credential: { type: "auth-file", provider: "codex", content: "{\"rotated\":true}" },
        };
      }
      return predecessorPerform(operation);
    });
    const onCredentials = vi.fn(async () => undefined);
    ingress.connect.mockReturnValue({ ready: Promise.resolve(), close: async () => {} });
    const owner = createPluginRunnerTaskOwner({
      taskId: "task",
      projectAuthCheckVersion: 1,
      task: predecessorTask,
      projectIds: [],
      harness: "codex",
      warmTaskVersion: 1,
      accountIdentity: "account",
      onCredentials,
      pollMs: 1,
    });
    await prepare(owner);
    const registration = await owner.registration({} as never, "run");
    const spec = launchSpec();
    spec.nativeRunner!.lifecyclePolicy = { mode: "warm", idleTimeoutMs: 300_000 };
    const handle = owner.launcher(spec);
    registration.activate();
    await registration.ready();

    await registration.release("detach");
    await expect(owner.retireSupersededTask()).rejects.toThrow("fatal retirement stop failure");
    expect(owner.isRetired()).toBe(false);

    const stopCallsAfterFailedRetirement = predecessorTask.mock.calls.filter(([op]) => op.kind === "stop").length;
    handle.child.kill("SIGKILL");
    expect(predecessorTask.mock.calls.filter(([op]) => op.kind === "stop")).toHaveLength(
      stopCallsAfterFailedRetirement,
    );

    failStop = false;
    const firstRetire = owner.retireSupersededTask();
    const secondRetire = owner.retireSupersededTask();
    await vi.waitFor(() =>
      expect(predecessorTask.mock.calls.filter(([op]) => op.kind === "credentials")).toHaveLength(1),
    );
    releaseCredentials();
    await expect(Promise.all([firstRetire, secondRetire])).resolves.toEqual([true, true]);
    await handle.completion;
    expect(owner.isRetired()).toBe(true);
    expect(predecessorTask.mock.calls.filter(([op]) => op.kind === "credentials")).toHaveLength(1);
    expect(predecessorTask.mock.calls.filter(([op]) => op.kind === "complete")).toHaveLength(1);
    expect(onCredentials).toHaveBeenCalledTimes(1);
  });
});

describe("retireResumedPluginRunnerTask", () => {
  it("stops, polls status until executionStopped is true, and completes", async () => {
    const ops: string[] = [];
    let statusCalls = 0;
    const task = vi.fn(async (op: unknown, opts?: { expectedTaskId?: string }) => {
      expect(opts).toEqual({ expectedTaskId: "task-1" });
      const kind = (op as { kind: string }).kind;
      ops.push(kind);
      if (kind === "status") {
        statusCalls += 1;
        return {
          kind: "status",
          taskId: "task-1",
          phase: statusCalls < 2 ? "running" : "failed",
          ...(statusCalls >= 2 ? { exitCode: 1 } : {}),
          executionStopped: statusCalls >= 2,
          sessionStateAvailable: true,
        };
      }
      return { kind: "accepted", taskId: "task-1" };
    });

    await expect(
      retireResumedPluginRunnerTask(task, {
        expectedTaskId: "task-1",
        requireRetainedSession: true,
        pollMs: 1,
        stopTimeoutMs: 500,
      }),
    ).resolves.toBe(true);
    expect(ops).toEqual(["stop", "status", "status", "complete"]);
  });

  it("throws when executionStopped stays false past the deadline without completing", async () => {
    const ops: string[] = [];
    const task = vi.fn(async (op: unknown) => {
      const kind = (op as { kind: string }).kind;
      ops.push(kind);
      if (kind === "status") {
        return { kind: "status", taskId: "task-1", phase: "running", executionStopped: false, sessionStateAvailable: true };
      }
      return { kind: "accepted", taskId: "task-1" };
    });

    await expect(
      retireResumedPluginRunnerTask(task, { expectedTaskId: "task-1", pollMs: 1, stopTimeoutMs: 5 }),
    ).rejects.toThrow("Plugin Runner termination is unconfirmed; reconcile the saved task");
    expect(ops).not.toContain("complete");
  });

  it("throws when requireRetainedSession is true and sessionStateAvailable is false without completing", async () => {
    const ops: string[] = [];
    const task = vi.fn(async (op: unknown) => {
      const kind = (op as { kind: string }).kind;
      ops.push(kind);
      if (kind === "status") {
        return { kind: "status", taskId: "task-1", phase: "failed", exitCode: 1, executionStopped: true, sessionStateAvailable: false };
      }
      return { kind: "accepted", taskId: "task-1" };
    });

    await expect(
      retireResumedPluginRunnerTask(task, { expectedTaskId: "task-1", requireRetainedSession: true, pollMs: 1 }),
    ).rejects.toThrow("Plugin Runner retained session state is unavailable after stop");
    expect(ops).toEqual(["stop", "status"]);
  });

  it("completes and reports stoppedState when requireRetainedSession is false and sessionStateAvailable is false", async () => {
    const ops: string[] = [];
    let observedState: unknown;
    const task = vi.fn(async (op: unknown) => {
      const kind = (op as { kind: string }).kind;
      ops.push(kind);
      if (kind === "status") {
        return { kind: "status", taskId: "task-1", phase: "failed", exitCode: 1, executionStopped: true, sessionStateAvailable: false };
      }
      return { kind: "accepted", taskId: "task-1" };
    });

    await expect(
      retireResumedPluginRunnerTask(task, {
        expectedTaskId: "task-1",
        requireRetainedSession: false,
        onStoppedState: state => {
          observedState = state;
        },
        pollMs: 1,
      }),
    ).resolves.toBe(true);
    expect(ops).toEqual(["stop", "status", "complete"]);
    expect(observedState).toMatchObject({ executionStopped: true, sessionStateAvailable: false });
  });

  it("returns false and skips complete when aborted during polling", async () => {
    const ac = new AbortController();
    const ops: string[] = [];
    const task = vi.fn(async (op: unknown) => {
      const kind = (op as { kind: string }).kind;
      ops.push(kind);
      if (kind === "status") {
        ac.abort();
        return { kind: "status", taskId: "task-1", phase: "running", executionStopped: false, sessionStateAvailable: true };
      }
      return { kind: "accepted", taskId: "task-1" };
    });

    await expect(
      retireResumedPluginRunnerTask(task, { expectedTaskId: "task-1", signal: ac.signal, pollMs: 1, stopTimeoutMs: 500 }),
    ).resolves.toBe(false);
    expect(ops).toEqual(["stop", "status"]);
  });
});

describe("plugin runner task error cause preservation", () => {
  it("preserves the last probeStatusOnce error as cause when readStatus times out", async () => {
    let clock = 1_000_000;
    const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
    try {
      const firstStatusError = new Error("first status error");
      const lastStatusError = Object.assign(
        new Error("Plugin-provided Runner execution operation unavailable; reconcile the same task before retrying"),
        {
          pluginTaskError: {
            operation: "status" as const,
            rpcErrorCode: "worker_unavailable" as const,
            cause: "worker_unavailable" as const,
            retryable: true,
          },
        },
      );
      let statusAttempts = 0;
      const task = vi.fn(async (operation: any): Promise<unknown> => {
        if (operation.kind === "status") {
          statusAttempts += 1;
          if (statusAttempts === 1) throw firstStatusError;
          clock += 16_000;
          throw lastStatusError;
        }
        throw new Error(`unexpected operation: ${operation.kind}`);
      });
      const owner = createPluginRunnerTaskOwner({
        taskId: "task",
        task,
        projectIds: [],
        harness: "codex",
        adoptIdentity: requirements.identity,
        pollMs: 1,
      });

      const caught = await Promise.resolve(owner.driver.adoptExistingRunner!.isAlive()).catch(error => error);
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toBe("Plugin Runner status unavailable; reconcile the saved task");
      expect((caught as Error).cause).toBe(lastStatusError);
      expect(readPluginTaskError(caught)).toEqual({
        operation: "status",
        rpcErrorCode: "worker_unavailable",
        cause: "worker_unavailable",
        retryable: true,
      });
    } finally {
      now.mockRestore();
    }
  });

  it.each(["unavailable", "unconfirmed_after_error", "unconfirmed_no_error", "recovered_then_unconfirmed"] as const)(
    "preserves or omits cause in stopAndConfirm during retireSupersededTask (%s)",
    async mode => {
      let clock = 1_000_000;
      const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
      try {
        const { task } = provider();
        const perform = task.getMockImplementation()!;
        const lastStatusError = Object.assign(
          new Error("Plugin-provided Runner execution operation unavailable; reconcile the same task before retrying"),
          {
            pluginTaskError: {
              operation: "status" as const,
              rpcErrorCode: "worker_unavailable" as const,
              cause: "upstream_transport_error" as const,
              retryable: true,
            },
          },
        );
        let stopIssued = false;
        let postStopStatusCount = 0;
        task.mockImplementation(async operation => {
          if (operation.kind === "stop") {
            stopIssued = true;
            return { kind: "accepted", taskId: "task" };
          }
          if (operation.kind === "status" && stopIssued) {
            postStopStatusCount += 1;
            if (mode === "unavailable") {
              if (postStopStatusCount >= 2) clock += 16_000;
              throw postStopStatusCount === 1 ? new Error("transient first error") : lastStatusError;
            }
            if (mode === "unconfirmed_after_error") {
              if (postStopStatusCount === 1) {
                return { kind: "status", taskId: "task", phase: "running", executionStopped: false, sessionStateAvailable: false };
              }
              clock += 16_000;
              throw lastStatusError;
            }
            if (mode === "recovered_then_unconfirmed") {
              if (postStopStatusCount === 1) throw lastStatusError;
              if (postStopStatusCount >= 2) clock += 16_000;
              return { kind: "status", taskId: "task", phase: "running", executionStopped: false, sessionStateAvailable: false };
            }
            clock += 16_000;
            return { kind: "status", taskId: "task", phase: "running", executionStopped: false, sessionStateAvailable: false };
          }
          return perform(operation);
        });
        ingress.connect.mockReturnValue({ ready: Promise.resolve(), close: async () => {} });
        const owner = createPluginRunnerTaskOwner({
          taskId: "task",
          projectAuthCheckVersion: 1,
          task,
          projectIds: [],
          harness: "codex",
          warmTaskVersion: 1,
          accountIdentity: "account",
          pollMs: 1,
        });
        await prepare(owner);
        const registration = await owner.registration({} as never, "run");
        const spec = launchSpec();
        spec.nativeRunner!.lifecyclePolicy = { mode: "warm", idleTimeoutMs: 300_000 };
        owner.launcher(spec);
        registration.activate();
        await registration.ready();
        await registration.release();

        const caught = await owner.retireSupersededTask().catch(error => error);
        expect(caught).toBeInstanceOf(Error);
        if (mode === "unavailable") {
          expect((caught as Error).message).toBe("Plugin Runner status unavailable; reconcile the saved task");
          expect((caught as Error).cause).toBe(lastStatusError);
          expect(readPluginTaskError(caught)).toEqual({
            operation: "status",
            rpcErrorCode: "worker_unavailable",
            cause: "upstream_transport_error",
            retryable: true,
          });
        } else if (mode === "unconfirmed_after_error") {
          expect((caught as Error).message).toBe("Plugin Runner termination is unconfirmed; retain the lease for cleanup");
          expect((caught as Error).cause).toBe(lastStatusError);
        } else {
          expect((caught as Error).message).toBe("Plugin Runner termination is unconfirmed; retain the lease for cleanup");
          expect((caught as Error).cause).toBeUndefined();
        }
      } finally {
        now.mockRestore();
      }
    },
  );

  it("preserves status and submit error causes on launcher registration.failure", async () => {
    let clock = 1_000_000;
    const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
    try {
      const { task } = provider();
      const perform = task.getMockImplementation()!;
      const statusError = Object.assign(
        new Error("Plugin-provided Runner execution operation unavailable; reconcile the same task before retrying"),
        {
          pluginTaskError: {
            operation: "status" as const,
            rpcErrorCode: "worker_unavailable" as const,
            cause: "upstream_transport_error" as const,
            retryable: true,
          },
        },
      );
      task.mockImplementation(async operation => {
        if (operation.kind === "status") {
          clock += 16_000;
          throw statusError;
        }
        return perform(operation);
      });
      const owner = createPluginRunnerTaskOwner({
        taskId: "task",
        projectAuthCheckVersion: 1,
        task,
        projectIds: [],
        harness: "codex",
        pollMs: 1,
      });
      await prepare(owner);
      const registration = await owner.registration({} as never, "run");
      owner.launcher(launchSpec());
      registration.activate();

      const readyError = await registration.ready().catch(error => error);
      const failureError = await registration.failure.catch(error => error);
      expect((readyError as Error).message).toBe("Plugin Runner status unavailable; reconcile the saved task");
      expect((readyError as Error).cause).toBe(statusError);
      expect((failureError as Error).message).toBe(
        "Plugin Runner operation failed; reconcile the saved task: Plugin Runner status unavailable; reconcile the saved task",
      );
      expect((failureError as Error).cause).toBe(readyError);
      expect(readPluginTaskError(failureError)).toEqual({
        operation: "status",
        rpcErrorCode: "worker_unavailable",
        cause: "upstream_transport_error",
        retryable: true,
      });
      await registration.release("detach");
    } finally {
      now.mockRestore();
    }
  });

  it("preserves runner_revision_mismatch on submit without polling status until deadline", async () => {
    const { task } = provider();
    const perform = task.getMockImplementation()!;
    const mismatchError = Object.assign(
      new Error("The remote Runner is being updated to match this Paperclip version. Paperclip will check again automatically."),
      {
        data: environmentTaskErrorCodeData(new PluginEnvironmentTaskError("runner_revision_mismatch")),
        pluginTaskError: {
          operation: "submit" as const,
          errorCode: "runner_revision_mismatch" as const,
          retryable: true,
        },
      },
    );
    task.mockImplementation(async operation => {
      if (operation.kind === "submit") throw mismatchError;
      return perform(operation);
    });
    const owner = createPluginRunnerTaskOwner({
      taskId: "task",
      projectAuthCheckVersion: 1,
      task,
      projectIds: [],
      harness: "codex",
      pollMs: 1,
    });
    await prepare(owner);
    const registration = await owner.registration({} as never, "run");
    owner.launcher(launchSpec());
    registration.activate();

    const readyError = await registration.ready().catch(error => error);
    const failureError = await registration.failure.catch(error => error);
    expect(readyError).toBe(mismatchError);
    expect((failureError as Error).message).toBe(
      "Plugin Runner operation failed; reconcile the saved task: The remote Runner is being updated to match this Paperclip version. Paperclip will check again automatically.",
    );
    expect((failureError as Error).cause).toBe(mismatchError);
    expect(readEnvironmentTaskErrorCode(failureError)).toBe("runner_revision_mismatch");
    expect(readPluginTaskError(failureError)).toEqual({
      operation: "submit",
      errorCode: "runner_revision_mismatch",
      retryable: true,
    });
    expect(task.mock.calls.filter(([op]) => op.kind === "status")).toHaveLength(0);
    await registration.release("detach");
  });

  it("preserves status cause on launcher registration.failure when submit and status both fail", async () => {
    let clock = 1_000_000;
    const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
    try {
      const { task } = provider();
      const perform = task.getMockImplementation()!;
      const transportError = Object.assign(new Error("provider_transport_failed: submit rpc closed"), {
        pluginTaskError: {
          operation: "submit" as const,
          rpcErrorCode: "worker_unavailable" as const,
          cause: "upstream_transport_error" as const,
          retryable: true,
        },
      });
      task.mockImplementation(async operation => {
        if (operation.kind === "submit") throw transportError;
        if (operation.kind === "status") {
          clock += 16_000;
          throw new Error("status socket lost");
        }
        return perform(operation);
      });
      const owner = createPluginRunnerTaskOwner({
        taskId: "task",
        projectAuthCheckVersion: 1,
        task,
        projectIds: [],
        harness: "codex",
        pollMs: 1,
      });
      await prepare(owner);
      const registration = await owner.registration({} as never, "run");
      owner.launcher(launchSpec());
      registration.activate();

      const failureError = await registration.failure.catch(error => error);
      expect((failureError as Error).message).toBe(
        "Plugin Runner operation failed; reconcile the saved task: Plugin Runner status unavailable; reconcile the saved task",
      );
      expect(((failureError as Error).cause as Error).message).toBe("Plugin Runner status unavailable; reconcile the saved task");
      expect((((failureError as Error).cause as Error).cause as Error).message).toBe("status socket lost");
      await registration.release("detach");
    } finally {
      now.mockRestore();
    }
  });

  it("preserves submitError without waiting for status deadline when status confirms resource_not_found", async () => {
    const { task } = provider();
    const perform = task.getMockImplementation()!;
    const submitError = Object.assign(
      new Error("Plugin-provided Runner execution operation unavailable; reconcile the same task before retrying"),
      {
        pluginTaskError: {
          operation: "submit" as const,
          rpcErrorCode: "worker_error" as const,
          cause: "worker_exception" as const,
          retryable: true,
        },
      },
    );
    const notFoundStatusError = Object.assign(
      new Error('Plugin-provided Runner execution operation "status" failed (resource_not_found); automatic retry is disabled'),
      {
        pluginTaskError: {
          operation: "status" as const,
          rpcErrorCode: "worker_error" as const,
          cause: "resource_not_found" as const,
          retryable: false,
        },
      },
    );
    task.mockImplementation(async operation => {
      if (operation.kind === "submit") throw submitError;
      if (operation.kind === "status") throw notFoundStatusError;
      return perform(operation);
    });
    const owner = createPluginRunnerTaskOwner({
      taskId: "task",
      projectAuthCheckVersion: 1,
      task,
      projectIds: [],
      harness: "codex",
      pollMs: 1,
    });
    await prepare(owner);
    const registration = await owner.registration({} as never, "run");
    owner.launcher(launchSpec());
    registration.activate();

    const readyError = await registration.ready().catch(error => error);
    const failureError = await registration.failure.catch(error => error);
    expect(readyError).toBe(submitError);
    expect((failureError as Error).cause).toBe(submitError);
    expect(readPluginTaskError(failureError)).toEqual(submitError.pluginTaskError);
    expect(task.mock.calls.filter(([op]) => op.kind === "status")).toHaveLength(1);
    expect(owner.isRetired()).toBe(false);
    await registration.release("detach");
  });

  it("includes plain transport cause message in registration.failure when startup fails without pluginTaskError", async () => {
    const { task } = provider();
    const transportError = new Error("provider_transport_failed: submit rpc closed");
    const owner = createPluginRunnerTaskOwner({
      taskId: "task",
      projectAuthCheckVersion: 1,
      task,
      projectIds: [],
      harness: "codex",
      pollMs: 1,
      onDispatched: async () => {
        throw transportError;
      },
    });
    await prepare(owner);
    const registration = await owner.registration({} as never, "run");
    owner.launcher(launchSpec());
    registration.activate();

    const failureError = await registration.failure.catch(error => error);
    expect((failureError as Error).message).toBe(
      "Plugin Runner operation failed; reconcile the saved task: provider_transport_failed: submit rpc closed",
    );
    expect((failureError as Error).cause).toBe(transportError);
    await registration.release("detach");
  });

  it("recovers launcher status after an initial 15s rpc_timeout when a retry succeeds within 45s", async () => {
    let clock = 1_000_000;
    const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
    try {
      const { task } = provider();
      const perform = task.getMockImplementation()!;
      let statusAttempts = 0;
      const rpcTimeoutError = Object.assign(new Error("plugin rpc timeout"), {
        pluginTaskError: {
          operation: "status" as const,
          rpcErrorCode: "rpc_timeout" as const,
          cause: "rpc_timeout" as const,
          retryable: true,
        },
      });
      task.mockImplementation(async operation => {
        if (operation.kind === "submit") {
          throw Object.assign(new Error("submit socket closed"), {
            pluginTaskError: {
              operation: "submit" as const,
              rpcErrorCode: "worker_unavailable" as const,
              cause: "upstream_transport_error" as const,
              retryable: true,
            },
          });
        }
        if (operation.kind === "status" && statusAttempts++ === 0) {
          clock += 15_000;
          throw rpcTimeoutError;
        }
        return perform(operation);
      });
      const owner = createPluginRunnerTaskOwner({
        taskId: "task",
        projectAuthCheckVersion: 1,
        task,
        projectIds: [],
        harness: "codex",
        pollMs: 1,
      });
      await prepare(owner);
      const registration = await owner.registration({} as never, "run");
      owner.launcher(launchSpec());
      registration.activate();

      await expect(registration.ready()).resolves.toBeUndefined();
      expect(statusAttempts).toBeGreaterThanOrEqual(2);
      await registration.release("detach");
    } finally {
      now.mockRestore();
    }
  });

  describe("check_project_auth transient RPC retries", () => {
    const retryableCheckAuthError = () =>
      Object.assign(
        new Error("Plugin-provided Runner execution operation unavailable; reconcile the same task before retrying"),
        {
          pluginTaskError: {
            operation: "check_project_auth" as const,
            rpcErrorCode: "worker_error" as const,
            cause: "worker_exception" as const,
            retryable: true,
          },
        },
      );

    it("retries transient retryable worker_exception in authorizeRunnerAdoption after a 20s refusal and succeeds", async () => {
      let clock = 1_000_000;
      const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
      try {
        const { task } = provider();
        const perform = task.getMockImplementation()!;
        let attempts = 0;
        task.mockImplementation(async op => {
          if (op.kind === "check_project_auth") {
            attempts += 1;
            if (attempts === 1) {
              clock += 20_400;
              throw retryableCheckAuthError();
            }
          }
          return perform(op);
        });
        const owner = createPluginRunnerTaskOwner({
          taskId: "task",
          task,
          projectIds: ["project-retained"],
          harness: "antigravity",
          projectAuthCheckVersion: 1,
          adoptIdentity: requirements.identity,
          pollMs: 1,
        });

        await expect(
          owner.driver.authorizeRunnerAdoption!("retained-configuration", requirements.identity),
        ).resolves.toBeUndefined();
        expect(attempts).toBe(2);
      } finally {
        now.mockRestore();
      }
    });

    it("keeps retrying while the Launcher answers 409 for its whole 20s mount refresh, then adopts the Runner", async () => {
      const recordedDelays: number[] = [];
      let clock = 1_000_000;
      const refreshEndsAt = clock + 20_000;
      const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
      timerDelays.capture = recordedDelays;
      timerDelays.onDelay = ms => {
        clock += ms;
      };
      try {
        const { task } = provider();
        const perform = task.getMockImplementation()!;
        let attempts = 0;
        task.mockImplementation(async op => {
          if (op.kind === "check_project_auth") {
            attempts += 1;
            clock += 1_300;
            if (clock < refreshEndsAt) throw retryableCheckAuthError();
          }
          return perform(op);
        });
        const owner = createPluginRunnerTaskOwner({
          taskId: "task",
          task,
          projectIds: ["project-retained"],
          harness: "antigravity",
          projectAuthCheckVersion: 1,
          adoptIdentity: requirements.identity,
        });

        await expect(
          owner.driver.authorizeRunnerAdoption!("retained-configuration", requirements.identity),
        ).resolves.toBeUndefined();
        expect(clock).toBeGreaterThanOrEqual(refreshEndsAt);
        expect(attempts).toBeGreaterThan(3);
        expect(recordedDelays).toEqual(
          Array.from({ length: attempts - 1 }, (_, attempt) => projectAuthRetryBackoffMs(attempt)),
        );
      } finally {
        now.mockRestore();
        timerDelays.onDelay = null;
        timerDelays.capture = null;
      }
    });

    it("spreads the default check_project_auth backoff across the Launcher's 20s mount refresh", () => {
      const delays = Array.from({ length: PROJECT_AUTH_MAX_ATTEMPTS - 1 }, (_, attempt) => projectAuthRetryBackoffMs(attempt));
      expect(delays.reduce((total, next) => total + next, 0)).toBeGreaterThanOrEqual(20_000);
      expect(delays.reduce((total, next) => total + next, 0)).toBeLessThan(45_000);
    });

    it("retries transient retryable worker_exception during prepareLaunch check_project_auth", async () => {
      const { task } = provider();
      const perform = task.getMockImplementation()!;
      let attempts = 0;
      task.mockImplementation(async op => {
        if (op.kind === "prepare") {
          const { projectAuthChecked: _, projectAuthCheckAtSubmit: __, ...prepared } =
            await perform(op) as Record<string, unknown>;
          return prepared;
        }
        if (op.kind === "check_project_auth") {
          attempts += 1;
          if (attempts === 1) throw retryableCheckAuthError();
        }
        return perform(op);
      });
      const owner = createPluginRunnerTaskOwner({
        taskId: "task",
        task,
        projectIds: [],
        harness: "codex",
        projectAuthCheckVersion: 1,
        pollMs: 1,
      });

      await expect(owner.driver.prepareLaunch!(requirements)).resolves.toMatchObject({ configurationId: "configuration" });
      expect(attempts).toBe(2);
    });

    it.each([
      [
        "non-retryable capability_denied",
        Object.assign(new Error("capability denied"), {
          pluginTaskError: {
            operation: "check_project_auth" as const,
            rpcErrorCode: "capability_denied" as const,
            cause: "capability_denied" as const,
            retryable: false,
          },
        }),
        /capability denied/,
      ],
      [
        "non-retryable invalid_request without explicit retryable flag",
        Object.assign(new Error("invalid request"), {
          pluginTaskError: {
            operation: "check_project_auth" as const,
            rpcErrorCode: "worker_error" as const,
            cause: "invalid_request" as const,
          },
        }),
        /invalid request/,
      ],
      [
        "unclassified plain error",
        new Error("unexpected plain auth failure"),
        /unexpected plain auth failure/,
      ],
      [
        "wrapped unclassified plugin task error without retryable flag",
        buildPluginTaskOperationError("check_project_auth", new Error("malformed reply")),
        /Plugin-provided Runner execution operation unavailable/,
      ],
    ])("fails closed without retrying on %s", async (_label, failureError, expectedMessage) => {
      const { task } = provider();
      const perform = task.getMockImplementation()!;
      let attempts = 0;
      task.mockImplementation(async op => {
        if (op.kind === "check_project_auth") {
          attempts += 1;
          throw failureError;
        }
        return perform(op);
      });
      const owner = createPluginRunnerTaskOwner({
        taskId: "task",
        task,
        projectIds: ["project-retained"],
        harness: "codex",
        projectAuthCheckVersion: 1,
        adoptIdentity: requirements.identity,
        pollMs: 1,
      });

      await expect(
        owner.driver.authorizeRunnerAdoption!("retained-configuration", requirements.identity),
      ).rejects.toThrow(expectedMessage);
      expect(attempts).toBe(1);
    });

    it("fails closed without retrying when project auth is denied (allowed: false)", async () => {
      const { task } = provider();
      const perform = task.getMockImplementation()!;
      let attempts = 0;
      task.mockImplementation(async op => {
        if (op.kind === "check_project_auth") {
          attempts += 1;
          return { ...(await perform(op) as object), allowed: false };
        }
        return perform(op);
      });
      const owner = createPluginRunnerTaskOwner({
        taskId: "task",
        task,
        projectIds: ["project-retained"],
        harness: "codex",
        projectAuthCheckVersion: 1,
        adoptIdentity: requirements.identity,
        pollMs: 1,
      });

      await expect(
        owner.driver.authorizeRunnerAdoption!("retained-configuration", requirements.identity),
      ).rejects.toThrow("project authentication conflicts");
      expect(attempts).toBe(1);
    });

    it("stops after bounded attempt exhaustion on persistent retryable check_project_auth failures", async () => {
      const { task } = provider();
      const perform = task.getMockImplementation()!;
      let attempts = 0;
      task.mockImplementation(async op => {
        if (op.kind === "check_project_auth") {
          attempts += 1;
          throw retryableCheckAuthError();
        }
        return perform(op);
      });
      const owner = createPluginRunnerTaskOwner({
        taskId: "task",
        task,
        projectIds: ["project-retained"],
        harness: "codex",
        projectAuthCheckVersion: 1,
        adoptIdentity: requirements.identity,
        pollMs: 1,
      });

      await expect(
        owner.driver.authorizeRunnerAdoption!("retained-configuration", requirements.identity),
      ).rejects.toThrow("Plugin-provided Runner execution operation unavailable");
      expect(attempts).toBe(PROJECT_AUTH_MAX_ATTEMPTS);
    });

    it("does not retry once the 45s retry window is exceeded (e.g. a 60s rpc_timeout)", async () => {
      let clock = 1_000_000;
      const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
      try {
        const { task } = provider();
        const perform = task.getMockImplementation()!;
        let attempts = 0;
        task.mockImplementation(async op => {
          if (op.kind === "check_project_auth") {
            attempts += 1;
            clock += 60_000;
            throw Object.assign(new Error("Plugin-provided Runner execution operation unavailable"), {
              pluginTaskError: {
                operation: "check_project_auth" as const,
                rpcErrorCode: "timeout" as const,
                cause: "rpc_timeout" as const,
                retryable: true,
              },
            });
          }
          return perform(op);
        });
        const owner = createPluginRunnerTaskOwner({
          taskId: "task",
          task,
          projectIds: ["project-retained"],
          harness: "codex",
          projectAuthCheckVersion: 1,
          adoptIdentity: requirements.identity,
          pollMs: 1,
        });

        await expect(
          owner.driver.authorizeRunnerAdoption!("retained-configuration", requirements.identity),
        ).rejects.toThrow("Plugin-provided Runner execution operation unavailable");
        expect(attempts).toBe(1);
      } finally {
        now.mockRestore();
      }
    });

    it("cancels immediately when executionContext aborts during check_project_auth retry backoff", async () => {
      const { task } = provider();
      const perform = task.getMockImplementation()!;
      const controller = new AbortController();
      let attempts = 0;
      task.mockImplementation(async op => {
        if (op.kind === "check_project_auth") {
          attempts += 1;
          setTimeout(() => controller.abort(new Error("lease lost")), 10);
          throw retryableCheckAuthError();
        }
        return perform(op);
      });
      const executionContext = {
        active: true,
        signal: controller.signal,
        deadlineAtMs: Date.now() + 60_000,
        execution: { binding: { runId: "run" } },
      } as unknown as NativeExecutionContext;
      const owner = createPluginRunnerTaskOwner({
        taskId: "task",
        task,
        projectIds: ["project-retained"],
        harness: "codex",
        projectAuthCheckVersion: 1,
        adoptIdentity: requirements.identity,
        executionContext,
        pollMs: 5_000,
      });

      await expect(
        owner.driver.authorizeRunnerAdoption!("retained-configuration", requirements.identity),
      ).rejects.toThrow("Plugin Runner preparation cancelled");
      expect(attempts).toBe(1);
    });
  });
});
