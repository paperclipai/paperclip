import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  AcpPermissionRequest,
  AcpAgentRegistry,
  AcpRuntime,
  AcpRuntimeHandle,
  AcpRuntimeOptions,
  AcpSessionRecord,
  AcpSessionStore,
} from "acpx/runtime";
import { decodeAcpxRuntimeHandleState } from "acpx/runtime";
import { describe, expect, it, vi } from "vitest";

import type { VerifiedAcpxCommandLease } from "./installation-integrity.js";
import { acpxSessionHandshakeTimeoutMs, claudeExitPlanModeProposal, openQualifiedAcpxRuntime, resetAbandonedBootstrapRecord } from "./acpx-runtime-adapter.js";
import { cursorInstructionBinding } from "./cursor-instructions.js";
import { persistedAcpxTurnUsage } from "./usage-accounting.js";
import { createAcpxCommandLeaseOwner } from "./command-lease-owner.js";
import { resolveQualifiedAcpxProfile } from "./qualified-profiles.js";
import type { AcpxRuntimePortIdentity, AcpxRuntimePortOpenOptions } from "./runtime-host.js";

const HANDLE: AcpRuntimeHandle = {
  sessionKey: "session-key",
  backend: "acpx",
  runtimeSessionName: "runtime-name",
  cwd: "/workspace",
  acpxRecordId: "record-1",
  backendSessionId: "backend-1",
  agentSessionId: "agent-1",
};

describe("Codex ACPX runtime adapter", () => {
  it("retains the provider cause before assigning the generic session failure code", async () => {
    const runtime = fakeRuntime();
    const rejection = Object.assign(new Error("Internal error"), { code: -32603,
      data: { details: "API error: 429 This request would exceed your account's rate limit." } });
    vi.mocked(runtime.ensureSession).mockRejectedValue(rejection);
    const options = openOptions(fakeCommand());
    options.profile = { ...options.profile, agent: "claude" };
    await expect(openQualifiedAcpxRuntime(options, { createRegistry: () => registry(), createStore: () => store(),
      createRuntime: () => runtime })).rejects.toMatchObject({
      code: "ACPX_SESSION_ENSURE_FAILED",
      providerFailure: { provider: "anthropic", category: "rate_limit", httpStatus: 429,
        message: rejection.data.details, phase: "startup" },
    });
    expect(runtime.startTurn).not.toHaveBeenCalled();
  });
  it("keeps a redacted explanation for an ensure rejection that carries no ACP error", async () => {
    const runtime = fakeRuntime();
    const options = openOptions(fakeCommand());
    options.profile = { ...options.profile, agent: "claude" };
    options.launchEnvironment = { ANTHROPIC_API_KEY: "fixture-anthropic-secret" };
    const rejection = new Error("Claude Code exited during startup for fixture-anthropic-secret (sk-ant-api03-fixtureprivate)");
    vi.mocked(runtime.ensureSession).mockRejectedValue(rejection);
    const failure = await openQualifiedAcpxRuntime(options, { createRegistry: () => registry(), createStore: () => store(),
      createRuntime: () => runtime }).catch((error: unknown) => error);
    expect(failure).toBe(rejection);
    expect(failure).toMatchObject({ code: "ACPX_SESSION_ENSURE_FAILED", providerFailure: { provider: "anthropic",
      phase: "startup", category: "unknown", message: "Claude Code exited during startup for [REDACTED] ([REDACTED])" } });
    expect(JSON.stringify((failure as { providerFailure: unknown }).providerFailure)).not.toMatch(/fixture-anthropic-secret|fixtureprivate/);
  });
  it("classifies an ACP authentication-required ensure rejection", async () => {
    const runtime = fakeRuntime();
    const message = "Authentication required: This integration does not support using claude.ai subscriptions.";
    vi.mocked(runtime.ensureSession).mockRejectedValue(Object.assign(new Error(message), { code: -32000 }));
    const options = openOptions(fakeCommand());
    options.profile = { ...options.profile, agent: "claude" };
    await expect(openQualifiedAcpxRuntime(options, { createRegistry: () => registry(), createStore: () => store(),
      createRuntime: () => runtime })).rejects.toMatchObject({ code: "ACPX_SESSION_ENSURE_FAILED",
      providerFailure: { category: "authentication", message, phase: "startup", retryability: "requires_action" } });
  });
  it("attaches a provider cause to a non-error ensure rejection", async () => {
    const runtime = fakeRuntime();
    vi.mocked(runtime.ensureSession).mockRejectedValue({ code: -32603, message: "Internal error", data: { errorKind: "billing_error" } });
    const options = openOptions(fakeCommand());
    options.profile = { ...options.profile, agent: "claude" };
    await expect(openQualifiedAcpxRuntime(options, { createRegistry: () => registry(), createStore: () => store(),
      createRuntime: () => runtime })).rejects.toMatchObject({ code: "ACPX_SESSION_ENSURE_NON_ERROR",
      providerFailure: { category: "quota_exhausted", providerCode: "billing_error", phase: "startup" } });
  });
  it("does not report Runner cancellation as a provider explanation", async () => {
    const runtime = fakeRuntime();
    const controller = new AbortController();
    const reason = new Error("runtime admission cancelled");
    const rejection = new Error("ACP connection closed");
    vi.mocked(runtime.ensureSession).mockImplementation(async () => {
      controller.abort(reason);
      throw rejection;
    });
    const options = openOptions(fakeCommand());
    options.signal = controller.signal;
    await expect(openQualifiedAcpxRuntime(options, { createRegistry: () => registry(), createStore: () => store(),
      createRuntime: () => runtime })).rejects.toBe(reason);
    await vi.waitFor(() => expect(rejection).toHaveProperty("code", "ACPX_SESSION_ENSURE_FAILED"));
    expect(rejection).not.toHaveProperty("providerFailure");
    expect(reason).not.toHaveProperty("providerFailure");
  });
  it.each([false, true])("acknowledges configured Claude effort before admission (restoring=%s)", async restoring => {
    const runtime = fakeRuntime();
    const child = fakeChild();
    const options = openOptions({ spawn: () => child, close: async () => undefined });
    options.profile = { ...options.profile, agent: "claude" };
    options.claudeEffort = "high";
    options.resumeIdentity = restoring ? { acpxRecordId: options.providerSessionKey, backendSessionId: "backend-1", agentSessionId: "agent-1" } : undefined;
    options.refreshConsumedCommand = vi.fn(async () => undefined);
    let created!: AcpRuntimeOptions;
    const spawnProvider = () => created.spawnAgent!({ command: "ignored", args: [], options: {} });
    vi.mocked(runtime.ensureSession).mockImplementation(async () => {
      if (!restoring) spawnProvider();
      return HANDLE;
    });
    vi.mocked(runtime.setConfigOption!).mockImplementation(async input => {
      if (restoring) spawnProvider();
      const guard = created.protocolGuardFactory!();
      guard("outbound", { id: 0, method: "session/load", params: { sessionId: "backend-1" } });
      guard("inbound", { id: 0, result: { configOptions: [{ id: "effort", currentValue: "default" }] } });
      guard("outbound", { id: 1, method: "session/set_config_option", params: { sessionId: "backend-1", configId: input.key, value: input.value } });
      guard("inbound", { id: 1, result: { configOptions: [{ id: "effort", currentValue: input.value }] } });
    });
    const port = await openQualifiedAcpxRuntime(options, {
      createRegistry: () => registry(), createStore: () => store(), createRuntime: value => { created = value; return runtime; },
      awaitProviderOwnership: providerOwnershipEstablished,
      awaitProviderExit: providerOwnershipEstablished,
    });
    expect(runtime.setConfigOption).toHaveBeenCalledExactlyOnceWith({ handle: HANDLE, key: "effort", value: "high" });
    expect(await port.identity()).toMatchObject({ claudeEffort: "high" });
    if (restoring) expect(options.refreshConsumedCommand).toHaveBeenCalledOnce();
    else expect(options.refreshConsumedCommand).not.toHaveBeenCalled();
    expect(runtime.startTurn).not.toHaveBeenCalled();
    await port.close({ reason: "test complete" });
  });
  it.each([false, true])("skips redundant Claude effort and plan-mode setConfigOption RPCs when ensureSession confirms them and emits bootstrap spans (restoring=%s)", async restoring => {
    const runtime = fakeRuntime();
    const child = fakeChild();
    const spans: Array<{ name: string; startOffsetMs: number; durationMs: number }> = [];
    const options = openOptions({ spawn: () => child, close: async () => undefined });
    options.profile = { ...options.profile, agent: "claude" };
    options.claudeEffort = "high";
    options.readOnly = true;
    options.resumeIdentity = restoring ? { acpxRecordId: options.providerSessionKey, backendSessionId: "backend-1", agentSessionId: "agent-1" } : undefined;
    options.onBootstrapSpan = span => { spans.push(span); };
    let created!: AcpRuntimeOptions;
    let activeGuard!: (direction: "inbound" | "outbound", message: unknown) => void;
    vi.mocked(runtime.ensureSession).mockImplementation(async () => {
      created.spawnAgent!({ command: "ignored", args: [], options: {} });
      activeGuard = created.protocolGuardFactory!();
      const sendBoth = (direction: "inbound" | "outbound", message: Parameters<NonNullable<AcpRuntimeOptions["onAcpMessage"]>>[1]) => {
        created.onAcpMessage?.(direction, message);
        activeGuard(direction, message);
      };
      sendBoth("outbound", { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
      sendBoth("inbound", { jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } });
      const method = restoring ? "session/resume" : "session/new";
      sendBoth("outbound", { jsonrpc: "2.0", id: 2, method, params: restoring ? { sessionId: "backend-1" } : {} });
      sendBoth("inbound", {
        jsonrpc: "2.0",
        id: 2,
        result: {
          ...(restoring ? {} : { sessionId: "backend-1" }),
          modes: { currentModeId: "plan" },
          configOptions: [
            { id: "effort", currentValue: "high" },
            { id: "mode", currentValue: "plan" },
          ],
        },
      });
      return HANDLE;
    });
    const port = await openQualifiedAcpxRuntime(options, {
      createRegistry: () => registry(), createStore: () => store(), createRuntime: value => { created = value; return runtime; },
      awaitProviderOwnership: providerOwnershipEstablished,
      awaitProviderExit: providerOwnershipEstablished,
    });
    expect(runtime.setConfigOption).not.toHaveBeenCalled();
    expect(await port.identity()).toMatchObject({ claudeEffort: "high" });
    expect(spans.map(span => span.name)).toEqual([
      "acpx.initialize",
      "acpx.session_open",
      "acpx.ensure_session",
      "acpx.lifetime_ownership",
    ]);
    for (const span of spans) {
      expect(Number.isFinite(span.startOffsetMs) && span.startOffsetMs >= 0).toBe(true);
      expect(Number.isFinite(span.durationMs) && span.durationMs >= 0).toBe(true);
    }
    expect(() => activeGuard("inbound", {
      method: "session/update",
      params: { sessionId: "backend-1", update: { sessionUpdate: "config_option_update", configOptions: [{ id: "effort", currentValue: "default" }] } },
    })).toThrow("drifted");
    await port.close({ reason: "test complete" });
  });
  it.each([
    { label: "modes disagrees with configOptions", configMode: "plan", reportedMode: "default", drift: false },
    { label: "configOptions disagrees with modes", configMode: "default", reportedMode: "plan", drift: false },
    { label: "current_mode_update drifts before ensureSession returns", configMode: "plan", reportedMode: "plan", drift: true },
  ])("still sends Claude plan-mode setConfigOption when $label", async ({ configMode, reportedMode, drift }) => {
    const runtime = fakeRuntime();
    const child = fakeChild();
    const spans: Array<{ name: string; startOffsetMs: number; durationMs: number }> = [];
    const options = openOptions({ spawn: () => child, close: async () => undefined });
    options.profile = { ...options.profile, agent: "claude" };
    options.readOnly = true;
    options.onBootstrapSpan = span => { spans.push(span); };
    let created!: AcpRuntimeOptions;
    vi.mocked(runtime.ensureSession).mockImplementation(async () => {
      created.spawnAgent!({ command: "ignored", args: [], options: {} });
      created.onAcpMessage?.("outbound", { jsonrpc: "2.0", id: 1, method: "session/new", params: {} });
      created.onAcpMessage?.("inbound", {
        jsonrpc: "2.0",
        id: 1,
        result: {
          sessionId: "backend-1",
          modes: { currentModeId: reportedMode },
          configOptions: [{ id: "mode", currentValue: configMode }],
        },
      });
      if (drift) {
        created.onAcpMessage?.("inbound", {
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: "backend-1", update: { sessionUpdate: "current_mode_update", currentModeId: "default" } },
        });
      }
      return HANDLE;
    });
    const port = await openQualifiedAcpxRuntime(options, {
      createRegistry: () => registry(), createStore: () => store(), createRuntime: value => { created = value; return runtime; },
      awaitProviderOwnership: providerOwnershipEstablished,
      awaitProviderExit: providerOwnershipEstablished,
    });
    expect(runtime.setConfigOption).toHaveBeenCalledExactlyOnceWith({ handle: HANDLE, key: "mode", value: "plan" });
    expect(spans.map(span => span.name)).toContain("acpx.plan_mode");
    await port.close({ reason: "test complete" });
  });
  it.each([false, true])("acknowledges configured Grok effort before admission (restoring=%s)", async restoring => {
    const runtime = Object.assign(fakeRuntime(), { requestExtension: vi.fn(async () => ({})) });
    const child = fakeChild();
    const options = openOptions({ spawn: () => child, close: async () => undefined });
    options.profile = resolveQualifiedAcpxProfile("grok", "grok-4.7");
    options.grokEffort = "high";
    options.resumeIdentity = restoring ? { acpxRecordId: options.providerSessionKey, backendSessionId: "backend-1", agentSessionId: "agent-1" } : undefined;
    options.refreshConsumedCommand = vi.fn(async () => undefined);
    let created!: AcpRuntimeOptions;
    const spawnProvider = () => created.spawnAgent!({ command: "ignored", args: [], options: {} });
    const acknowledge = () => {
      const guard = created.protocolGuardFactory!();
      guard("outbound", { id: 0, method: "session/load", params: { sessionId: "backend-1" } });
      guard("inbound", { id: 0, result: { models: { currentModelId: "grok-4.7" },
        _meta: { "x.ai/sessionConfig": { options: [{ id: "high", category: "mode", selected: true }] } } } });
    };
    vi.mocked(runtime.ensureSession).mockImplementation(async input => {
      expect(input.sessionOptions).not.toHaveProperty("model");
      if (!restoring) { spawnProvider(); acknowledge(); }
      return HANDLE;
    });
    runtime.requestExtension.mockImplementation(async () => {
      spawnProvider(); acknowledge(); return {};
    });
    const port = await openQualifiedAcpxRuntime(options, {
      createRegistry: () => registry(), createStore: () => store(), createRuntime: value => { created = value; return runtime; },
      awaitProviderOwnership: providerOwnershipEstablished,
      awaitProviderExit: providerOwnershipEstablished,
    });
    expect(runtime.setConfigOption).not.toHaveBeenCalled();
    expect(await port.identity()).toMatchObject({ grokEffort: "high" });
    if (restoring) {
      expect(runtime.requestExtension).toHaveBeenCalledExactlyOnceWith({ handle: HANDLE, method: "_x.ai/session/info",
        params: { sessionId: "backend-1" }, sessionMode: "persistent" });
      expect(options.refreshConsumedCommand).toHaveBeenCalledOnce();
    } else {
      expect(runtime.requestExtension).not.toHaveBeenCalled();
      expect(options.refreshConsumedCommand).not.toHaveBeenCalled();
    }
    expect(runtime.startTurn).not.toHaveBeenCalled();
    await port.close({ reason: "test complete" });
  });

  it("admits an exact Claude model through the real ACP without a user model allowlist", async () => {
    const root = await mkdtemp(join(tmpdir(), "preconfigured-claude-model-"));
    const home = join(root, "home"), cwd = join(root, "workspace"), config = join(home, ".claude");
    await Promise.all([mkdir(config, { recursive: true }), mkdir(cwd)]);
    const settings = JSON.stringify({ model: "claude-sonnet-5-5", permissions: { deny: ["Bash"] } });
    await writeFile(join(config, "settings.json"), settings);
    // Model validation can reach only this local fixture, never a provider.
    const api = createServer(async (request, response) => {
      for await (const _chunk of request) { /* drain validation input */ }
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ id: "msg_fixture", type: "message", role: "assistant", model: "claude-sonnet-5-5",
        content: [{ type: "text", text: "OK" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
    });
    await new Promise<void>(resolve => api.listen(0, "127.0.0.1", resolve));
    const address = api.address() as { port: number };
    const entry = createRequire(import.meta.url).resolve("@agentclientprotocol/claude-agent-acp/dist/index.js");
    const command: VerifiedAcpxCommandLease = {
      spawn: (args, input) => spawn(process.execPath, [entry, ...(args ?? [])], { ...input, detached: true, stdio: ["pipe", "pipe", "pipe"] }),
      close: async () => undefined,
    };
    const options = { ...openOptions(command), profile: resolveQualifiedAcpxProfile("claude", "claude-sonnet-5-5"),
      cwd, stateDirectory: join(root, "state"), permissionMode: "approve-all" as const,
      launchEnvironment: { HOME: home, CLAUDE_CONFIG_DIR: config, PATH: "/usr/bin:/bin", TMPDIR: root,
        PAPERCLIP_RUNNER_HOME_MODE: "preconfigured", ANTHROPIC_API_KEY: "local-fixture-only",
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
    };
    let port: Awaited<ReturnType<typeof openQualifiedAcpxRuntime>> | undefined;
    const priorSettingsFlag = process.env.ACPX_CLAUDE_INCLUDE_USER_SETTINGS;
    process.env.ACPX_CLAUDE_INCLUDE_USER_SETTINGS = "1";
    try {
      port = await openQualifiedAcpxRuntime(options, {
        // This test exercises ACP/model admission; lifetime-fence tests are separate.
        awaitProviderOwnership: async () => undefined,
        awaitProviderExit: child => new Promise<void>(resolve => child.once("exit", () => resolve())),
      });
      expect(await port.getStatus()).toMatchObject({ models: { currentModelId: "claude-sonnet-5-5" } });
      expect(await readFile(join(config, "settings.json"), "utf8")).toBe(settings);
    } finally {
      try { await port?.close({ reason: "exact model verified" }); }
      finally {
        if (priorSettingsFlag === undefined) delete process.env.ACPX_CLAUDE_INCLUDE_USER_SETTINGS;
        else process.env.ACPX_CLAUDE_INCLUDE_USER_SETTINGS = priorSettingsFlag;
        api.closeAllConnections();
        await new Promise<void>(resolve => api.close(() => resolve()));
        // Provider shutdown can flush metadata just after the ACP process exits.
        await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    }
  }, 30_000);

  it("captures Claude's ExitPlanMode plan for Paperclip approval and declines the native prompt", async () => {
    const pending = pendingExtensionTurn("plan-turn");
    const runtime = fakeRuntime();
    vi.mocked(runtime.startTurn).mockReturnValue(pending.turn);
    const command = fakeCommand();
    vi.mocked(command.spawn).mockReturnValue(fakeChild());
    let exit!: () => void;
    const providerExit = new Promise<void>(resolve => { exit = resolve; });
    let created!: AcpRuntimeOptions;
    const options = openOptions(command);
    options.profile = { ...options.profile, agent: "claude" };
    options.permissionMode = "approve-all";
    const port = await openQualifiedAcpxRuntime(options, {
      createRegistry: () => registry(), createStore: () => store(),
      awaitProviderOwnership: providerOwnershipEstablished, awaitProviderExit: () => providerExit,
      createRuntime: value => { created = value; return runtimeWithProvider(runtime, value); },
    });
    const onPlanProposal = vi.fn();
    const handler = vi.fn();
    const turn = port.startTurn({ text: "Plan it", requestId: "plan-turn", onPermissionRequest: handler, onPlanProposal });
    await turn.promptStarted;
    const exitPlanMode = {
      sessionId: "backend-1",
      raw: {
        sessionId: "backend-1",
        toolCall: { toolCallId: "toolu_plan", title: "Approve Plan", kind: "switch_mode", rawInput: { plan: "# Plan\n\n1. Ship it" } },
      },
      inferredKind: "other",
    };
    await expect(created.onPermissionRequest!(exitPlanMode as never, { signal: new AbortController().signal }))
      .resolves.toEqual({ outcome: "reject_once" });
    expect(onPlanProposal).toHaveBeenCalledWith({ toolCallId: "toolu_plan", markdown: "# Plan\n\n1. Ship it" });
    // Other tools keep the normal approve-all policy.
    await expect(created.onPermissionRequest!({ sessionId: "backend-1", raw: { sessionId: "backend-1", toolCall: { kind: "read" } }, inferredKind: "read" } as never, { signal: new AbortController().signal }))
      .resolves.toEqual({ outcome: "allow_once" });
    expect(handler).not.toHaveBeenCalled();
    pending.settle();
    await turn.result;
    exit();
    await port.close({ reason: "test finished" });
  });

  it("recognises only a switch_mode request that carries plan text as a Claude plan proposal", () => {
    expect(claudeExitPlanModeProposal({ raw: { toolCall: { toolCallId: "t1", kind: "switch_mode", rawInput: { plan: "  # P  " } } } }))
      .toEqual({ toolCallId: "t1", markdown: "# P" });
    expect(claudeExitPlanModeProposal({ raw: { toolCall: { kind: "switch_mode", rawInput: {} } } })).toBeNull();
    expect(claudeExitPlanModeProposal({ raw: { toolCall: { kind: "edit", rawInput: { plan: "x" } } } })).toBeNull();
    expect(claudeExitPlanModeProposal({})).toBeNull();
  });

  it("rejects preconfigured Codex before creating a provider runtime", async () => {
    const createRuntime = vi.fn();
    const options = openOptions(fakeCommand());
    options.launchEnvironment = { HOME: "/users/executor", PAPERCLIP_RUNNER_HOME_MODE: "preconfigured" };
    await expect(openQualifiedAcpxRuntime(options, { createRuntime })).rejects.toThrow("cannot protect Runner state");
    expect(createRuntime).not.toHaveBeenCalled();
  });

  it.each(["blocked", "ended"] as const)("settles a %s Copilot stream on verified provider death without replaying the permission", async (streamState) => {
    const pending = pendingExtensionTurn("death-turn");
    if (streamState === "ended") pending.turn.events = (async function* () {})();
    const runtime = fakeRuntime();
    vi.mocked(runtime.startTurn).mockReturnValue(pending.turn);
    const child = fakeChild();
    const command = fakeCommand();
    vi.mocked(command.spawn).mockReturnValue(child);
    let exit!: () => void;
    const providerExit = new Promise<void>(resolve => { exit = resolve; });
    let created!: AcpRuntimeOptions;
    const options = openOptions(command);
    options.profile = { ...options.profile, agent: "copilot" };
    options.permissionMode = "approve-paperclip";
    const port = await openQualifiedAcpxRuntime(options, {
      createRegistry: () => registry(), createStore: () => store(),
      awaitProviderOwnership: providerOwnershipEstablished,
      awaitProviderExit: () => providerExit,
      createRuntime: value => { created = value; return runtimeWithProvider(runtime, value); },
    });
    let answer!: (value: { outcome: "allow_once" }) => void;
    let callbackSignal!: AbortSignal;
    const handler = vi.fn((_request, context) => {
      callbackSignal = context.signal;
      return new Promise<{ outcome: "allow_once" }>(resolve => { answer = resolve; });
    });
    const turn = port.startTurn({ text: "Write the file", requestId: "death-turn", onPermissionRequest: handler });
    await turn.promptStarted;
    const events = turn.events[Symbol.asyncIterator]();
    const draining = expect(events.next()).rejects.toMatchObject({ code: "ACPX_PROVIDER_PROCESS_LOST" });
    const settled = expect(turn.result).rejects.toMatchObject({ code: "ACPX_PROVIDER_PROCESS_LOST" });
    const request = created.onPermissionRequest!({ sessionId: "backend-1", raw: { sessionId: "backend-1" }, inferredKind: "edit" } as never, { signal: new AbortController().signal });
    await vi.waitFor(() => expect(handler).toHaveBeenCalledOnce());
    // The guardian remains live: only independent provider EOF proves death.
    expect(child.exitCode).toBeNull();
    exit();
    await Promise.all([draining, settled]);
    expect(callbackSignal.aborted).toBe(true);
    answer({ outcome: "allow_once" });
    await expect(request).resolves.toEqual({ outcome: "cancel" });
    expect(() => port.startTurn({ text: "Replay", requestId: "replay" })).toThrow("provider exited");
    expect(runtime.startTurn).toHaveBeenCalledOnce();
    pending.settle();
    await port.close({ reason: "test finished" });
    expect(child.kill).toHaveBeenCalled();
  });

  it("refuses Copilot replay when native disconnection precedes the independent exit proof", async () => {
    const pending = pendingExtensionTurn("disconnect-turn");
    let disconnect!: () => void;
    const failed = new Promise<{ status: "failed"; error: { code: "RUNTIME"; detailCode: "AGENT_DISCONNECTED"; message: string } }>(resolve => {
      disconnect = () => resolve({ status: "failed", error: { code: "RUNTIME", detailCode: "AGENT_DISCONNECTED", message: "Native ACP transport disconnected" } });
    });
    const runtime = fakeRuntime();
    vi.mocked(runtime.startTurn).mockReturnValue({ ...pending.turn, result: failed });
    const child = fakeChild();
    const command = fakeCommand();
    vi.mocked(command.spawn).mockReturnValue(child);
    let exit!: () => void;
    const providerExit = new Promise<void>(resolve => { exit = resolve; });
    let created!: AcpRuntimeOptions;
    const options = openOptions(command);
    options.profile = { ...options.profile, agent: "copilot" };
    options.permissionMode = "approve-paperclip";
    const port = await openQualifiedAcpxRuntime(options, {
      createRegistry: () => registry(), createStore: () => store(),
      awaitProviderOwnership: providerOwnershipEstablished,
      awaitProviderExit: () => providerExit,
      createRuntime: value => { created = value; return runtimeWithProvider(runtime, value); },
    });
    let answer!: (value: { outcome: "allow_once" }) => void;
    let callbackSignal!: AbortSignal;
    const handler = vi.fn((_request, context) => {
      callbackSignal = context.signal;
      return new Promise<{ outcome: "allow_once" }>(resolve => { answer = resolve; });
    });
    try {
      const turn = port.startTurn({ text: "Write", requestId: "disconnect-turn", onPermissionRequest: handler });
      await turn.promptStarted;
      const request = created.onPermissionRequest!({ sessionId: "backend-1", raw: { sessionId: "backend-1" }, inferredKind: "edit" } as never, { signal: new AbortController().signal });
      await vi.waitFor(() => expect(handler).toHaveBeenCalledOnce());
      disconnect();
      await expect(turn.result).rejects.toMatchObject({ code: "ACPX_PROVIDER_PROCESS_LOST" });
      await expect((async () => { for await (const _event of turn.events) { /* drain */ } })())
        .rejects.toMatchObject({ code: "ACPX_PROVIDER_PROCESS_LOST" });
      expect(callbackSignal.aborted).toBe(true);
      answer({ outcome: "allow_once" });
      await expect(request).resolves.toEqual({ outcome: "cancel" });
      expect(() => port.startTurn({ text: "Replay", requestId: "replay" })).toThrow("provider exited");
      expect(runtime.startTurn).toHaveBeenCalledOnce();
      // A typed disconnect does not manufacture independent process-exit proof.
      // Cleanup still owns the live guardian and waits for the separate proof.
      expect(child.exitCode).toBeNull();
    } finally {
      pending.settle();
      exit();
      await port.close({ reason: "disconnect race verified" });
    }
  });

  it("keeps a Copilot callback deliverable when only the guardian exits", async () => {
    const pending = pendingExtensionTurn("preserved-turn");
    const runtime = fakeRuntime();
    vi.mocked(runtime.startTurn).mockReturnValue(pending.turn);
    let created!: AcpRuntimeOptions;
    const child = fakeChild();
    const command = fakeCommand();
    vi.mocked(command.spawn).mockReturnValue(child);
    let exit!: () => void;
    const providerExit = new Promise<void>(resolve => { exit = resolve; });
    const options = openOptions(command);
    options.profile = { ...options.profile, agent: "copilot" };
    options.permissionMode = "approve-paperclip";
    const port = await openQualifiedAcpxRuntime(options, {
      createRegistry: () => registry(), createStore: () => store(),
      awaitProviderOwnership: providerOwnershipEstablished, awaitProviderExit: () => providerExit,
      createRuntime: value => { created = value; return runtimeWithProvider(runtime, value); },
    });
    let answer!: (value: { outcome: "allow_once" }) => void;
    const handler = vi.fn(() => new Promise<{ outcome: "allow_once" }>(resolve => { answer = resolve; }));
    const turn = port.startTurn({ text: "Write", requestId: "preserved-turn", onPermissionRequest: handler });
    const request = created.onPermissionRequest!({ sessionId: "backend-1", raw: { sessionId: "backend-1" }, inferredKind: "edit" } as never, { signal: new AbortController().signal });
    await vi.waitFor(() => expect(handler).toHaveBeenCalledOnce());
    child.exitCode = 0;
    child.emit("exit", 0, null);
    // Guardian exit cannot replace the provider-only lifetime observation.
    await new Promise(resolve => setTimeout(resolve, 10));
    answer({ outcome: "allow_once" });
    await expect(request).resolves.toEqual({ outcome: "allow_once" });
    pending.settle();
    await expect(turn.result).resolves.toMatchObject({ status: "completed" });
    exit();
    await port.close({ reason: "test finished" });
  });

  it("enforces Copilot policy from the observed wire and rejects native commands before a turn starts", async () => {
    for (const agent of ["copilot", "codex", "claude", "grok"] as const) {
      const runtime = fakeRuntime();
      let created!: AcpRuntimeOptions;
      const options = openOptions(fakeCommand());
      options.profile = { ...options.profile, agent };
      const port = await openQualifiedAcpxRuntime(options, {
        createRegistry: () => registry(), createStore: () => store(), createRuntime: value => { created = value; return runtime; },
      });
      // Copilot no longer needs a patched ACPX admission hook; Grok keeps one
      // to place task instructions in session/new `_meta.rules`.
      if (agent === "grok") {
        const guard = created.protocolGuardFactory!();
        const request = { method: "session/new", params: { cwd: "/w", _meta: { systemPrompt: "x" } } };
        guard("outbound", request);
        // Grok binds its model at open even when no effort is selected.
        expect(request.params._meta).toEqual({ rules: options.systemInstructions ?? "", modelId: options.profile.reportedModelId });
      } else expect(created.protocolGuardFactory).toBeUndefined();
      if (agent === "copilot") {
        expect(() => port.startTurn({ text: "\n/yolo on", requestId: "bad" })).toThrow(/admitted permission policy/);
        expect(runtime.startTurn).not.toHaveBeenCalled();
        // A load that restores autopilot is observed before ACPX handles it.
        created.onAcpMessage!("outbound", { jsonrpc: "2.0", id: 7, method: "session/load", params: { sessionId: "backend-1" } });
        created.onAcpMessage!("inbound", { jsonrpc: "2.0", id: 7, result: { modes: { currentModeId: "autopilot" } } });
        expect(() => port.startTurn({ text: "Perform the task", requestId: "after-violation" }))
          .toThrow(expect.objectContaining({ code: "COPILOT_POLICY_VIOLATION" }));
        expect(runtime.startTurn).not.toHaveBeenCalled();
        await expect(created.onPermissionRequest!({ sessionId: "backend-1", raw: { sessionId: "backend-1", toolCall: { toolCallId: "tool-1" } }, inferredKind: "execute" } as never,
          { signal: new AbortController().signal })).resolves.toEqual({ outcome: "cancel" });
      }
      await port.close({ reason: "test complete" });
    }
  });
  it("stops Copilot detached work before its permission request can be approved", async () => {
    const runtime = fakeRuntime();
    let created!: AcpRuntimeOptions;
    const options = openOptions(fakeCommand());
    options.profile = { ...options.profile, agent: "copilot" };
    const port = await openQualifiedAcpxRuntime(options, {
      createRegistry: () => registry(), createStore: () => store(), createRuntime: value => { created = value; return runtime; },
    });
    created.onAcpMessage!("inbound", { jsonrpc: "2.0", method: "session/update", params: { sessionId: "backend-1", update: {
      sessionUpdate: "tool_call", toolCallId: "native-detached", kind: "execute", status: "pending",
      rawInput: { command: "fixture", mode: "async", detach: true },
    } } });
    created.onAcpMessage!("inbound", { jsonrpc: "2.0", id: 3, method: "session/request_permission",
      params: { sessionId: "backend-1", toolCall: { toolCallId: "native-detached", rawInput: { detach: true } } } });
    await expect(created.onPermissionRequest!({ sessionId: "backend-1", raw: { sessionId: "backend-1", toolCall: { toolCallId: "native-detached" } }, inferredKind: "execute" } as never,
      { signal: new AbortController().signal })).resolves.toEqual({ outcome: "cancel" });
    expect(() => port.startTurn({ text: "Run the task", requestId: "after-detach" }))
      .toThrow(expect.objectContaining({ code: "COPILOT_DETACHED_WORK_UNSUPPORTED" }));
    await port.close({ reason: "test complete" });
  });
  it.each(["claude"] as const)("honors approve-all in preconfigured %s sessions while keeping session and plan fences", async (agent) => {
    const pending = pendingExtensionTurn("preconfigured-turn");
    const runtime = fakeRuntime();
    runtime.setMode = vi.fn().mockResolvedValue(undefined);
    vi.mocked(runtime.startTurn).mockReturnValue(pending.turn);
    let created!: AcpRuntimeOptions;
    const options = openOptions(fakeCommand());
    options.profile = { ...options.profile, agent };
    options.permissionMode = "approve-all";
    options.permissionPolicy = { defaultAction: "approve" };
    options.launchEnvironment = { HOME: "/users/executor", PAPERCLIP_RUNNER_HOME_MODE: "preconfigured" };
    options.mcpServers = [
      { name: "paperclip_runner_fixture", url: "http://127.0.0.1:3211/mcp", bearerToken: "runner-fixture", runnerOwned: true },
      { name: "paperclip", url: "http://127.0.0.1:3212/mcp", bearerToken: "external-fixture", runnerOwned: false },
    ];
    const port = await openQualifiedAcpxRuntime(options, {
      createRegistry: () => registry(), createStore: () => store(), createRuntime: value => { created = value; return runtime; },
    });
    const sessionOptions = vi.mocked(runtime.ensureSession).mock.calls[0]?.[0].sessionOptions;
    expect(sessionOptions?.allowedTools).toEqual(["mcp__paperclip_runner_fixture__*"]);
    expect(created.nonInteractivePermissions).toBe("fail");
    expect(created.permissionPolicy).toMatchObject({ defaultAction: "approve", autoApprove: undefined, escalate: undefined });
    expect(spawnedAgentEnvironment(created, options.command)!.PAPERCLIP_ACPX_ISOLATED_CONTEXT).toBeUndefined();
    expect(spawnedAgentEnvironment(created, options.command)).toMatchObject({
      ANTHROPIC_MODEL: options.profile.reportedModelId, ANTHROPIC_CUSTOM_MODEL_OPTION: options.profile.reportedModelId,
    });
    const onPlanProposal = vi.fn();
    const turn = port.startTurn({ text: "Run curl", requestId: "preconfigured-turn", onPlanProposal });
    await turn.promptStarted;
    const signal = new AbortController().signal;
    await expect(created.onPermissionRequest!({ sessionId: "backend-1", raw: { sessionId: "backend-1" }, inferredKind: "execute" } as never,
      { signal })).resolves.toEqual({ outcome: "allow_once" });
    await expect(created.onPermissionRequest!({ sessionId: "forged", raw: { sessionId: "forged" }, inferredKind: "execute" } as never,
      { signal })).resolves.toEqual({ outcome: "reject_once" });
    await expect(created.onPermissionRequest!({
      sessionId: "backend-1",
      raw: { sessionId: "backend-1", toolCall: { toolCallId: "toolu_plan", title: "Approve Plan", kind: "switch_mode", rawInput: { plan: "# Plan" } } },
      inferredKind: "other",
    } as never, { signal })).resolves.toEqual({ outcome: "reject_once" });
    expect(onPlanProposal).toHaveBeenCalledWith({ markdown: "# Plan", toolCallId: "toolu_plan" });
    expect(runtime.setMode).not.toHaveBeenCalled();
    pending.settle();
    await turn.result;
    await expect(created.onPermissionRequest!({ sessionId: "backend-1", raw: { sessionId: "backend-1" }, inferredKind: "execute" } as never,
      { signal })).resolves.toEqual({ outcome: "cancel" });
    await port.close({ reason: "verified" });
  });

  it("rejects forged permission session identifiers before delegating or applying full-auto policy", async () => {
    const pending = pendingExtensionTurn("turn-1");
    const runtime = fakeRuntime(); vi.mocked(runtime.startTurn).mockReturnValue(pending.turn);
    let created!: AcpRuntimeOptions;
    const options = openOptions(fakeCommand());
    const port = await openQualifiedAcpxRuntime(options, {
      createRegistry: () => registry(), createStore: () => store(), createRuntime: (value) => { created = value; return runtime; },
    });
    const handler = vi.fn(async () => ({ outcome: "allow_once" as const }));
    const turn = port.startTurn({ text: "Write", requestId: "turn-1", onPermissionRequest: handler });
    const signal = new AbortController().signal;
    for (const [sessionId, rawSessionId] of [["forged", "backend-1"], ["backend-1", "forged"]]) {
      const request = { sessionId, raw: { sessionId: rawSessionId }, inferredKind: "edit" as const };
      await expect(created.onPermissionRequest!(request as never, { signal })).resolves.toEqual({ outcome: "reject_once" });
    }
    expect(handler).not.toHaveBeenCalled();
    await expect(created.onPermissionRequest!({ sessionId: "backend-1", raw: { sessionId: "backend-1" }, inferredKind: "edit" } as never, { signal })).resolves.toEqual({ outcome: "allow_once" });
    expect(handler).toHaveBeenCalledOnce();
    // The adapter, not ACPX, supplies the delivery receipt.
    expect(handler).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ responseDelivery: expect.any(Promise) }));
    options.permissionMode = "approve-all";
    await expect(created.onPermissionRequest!({ sessionId: "forged", raw: {}, inferredKind: "edit" } as never, { signal })).resolves.toEqual({ outcome: "reject_once" });
    pending.settle(); await turn.result; await port.close({ reason: "session checks complete" });
  });
  it("cancels an outstanding native permission callback on the exact active turn", async () => {
    const pending = pendingExtensionTurn("turn-1");
    const runtime = fakeRuntime(); vi.mocked(runtime.startTurn).mockReturnValue(pending.turn);
    let created!: AcpRuntimeOptions;
    const options = openOptions(fakeCommand());
    const port = await openQualifiedAcpxRuntime(options, {
      createRegistry: () => registry(), createStore: () => store(), createRuntime: value => { created = value; return runtime; },
    });
    let callbackSignal!: AbortSignal;
    const handler = vi.fn((_request, context) => new Promise<{ outcome: "cancel" }>(resolve => {
      callbackSignal = context.signal;
      context.signal.addEventListener("abort", () => resolve({ outcome: "cancel" }), { once: true });
    }));
    const turn = port.startTurn({ text: "Write", requestId: "turn-1", onPermissionRequest: handler });
    const permission = created.onPermissionRequest!({ sessionId: "backend-1", raw: { sessionId: "backend-1" }, inferredKind: "edit" } as never,
      { signal: new AbortController().signal });
    expect(callbackSignal.aborted).toBe(false);
    const oldMode = options.permissionMode;
    options.permissionMode = "approve-all";
    const expiredContext = new AbortController(); expiredContext.abort();
    await expect(created.onPermissionRequest!({ sessionId: "backend-1", raw: {}, inferredKind: "edit" } as never,
      { signal: expiredContext.signal })).resolves.toEqual({ outcome: "cancel" });
    options.permissionMode = oldMode;
    await turn.cancel();
    expect(callbackSignal.aborted).toBe(true);
    await expect(permission).resolves.toEqual({ outcome: "cancel" });
    await expect(created.onPermissionRequest!({ sessionId: "backend-1", raw: {}, inferredKind: "edit" } as never,
      { signal: new AbortController().signal })).resolves.toEqual({ outcome: "cancel" });
    expect(handler).toHaveBeenCalledOnce();
    pending.settle(); await turn.result;
    // The active-turn pointer has been cleared. Even full-auto policy cannot
    // authorize a late callback from the retired turn.
    options.permissionMode = "approve-all";
    await expect(created.onPermissionRequest!({ sessionId: "backend-1", raw: {}, inferredKind: "edit" } as never,
      { signal: new AbortController().signal })).resolves.toEqual({ outcome: "cancel" });
    await port.close({ reason: "test complete" });
  });

  it("fails Cursor adapter admission when the provider never acknowledges instructions", async () => {
    const runtime = fakeRuntime();
    const options = openOptions(fakeCommand());
    options.profile = { ...options.profile, agent: "cursor" };
    await expect(openQualifiedAcpxRuntime(options, {
      createRegistry: () => registry(), createStore: () => store(), createRuntime: () => runtime,
    })).rejects.toThrow("Cursor instruction admission failed");
    expect(runtime.startTurn).not.toHaveBeenCalled();
    expect(runtime.close).toHaveBeenCalled();
  });
  it.each(["valid", "missing", "unsupported"])("cold Cursor adapter admission requires %s load/config and renews only on success", async mode => {
    const runtime = fakeRuntime();
    const options = openOptions(fakeCommand()); options.profile = { ...options.profile, agent: "cursor" };
    options.refreshConsumedCommand = vi.fn(async () => undefined);
    let created!: AcpRuntimeOptions;
    vi.mocked(runtime.setConfigOption!).mockImplementation(async () => {
      const guard = created.protocolGuardFactory!();
      const binding = cursorInstructionBinding(options.systemInstructions);
      guard("outbound", { id: 0, method: "session/load", params: { sessionId: "backend-1" } });
      guard("inbound", { id: 0, result: mode === "missing" ? {} : { modes: { currentModeId: "agent" }, configOptions: [{ id: "mode", currentValue: "agent" }], _meta: { paperclipCursorInstructions: {
        schema: "paperclip.cursor.instructions.v1", digest: binding.digest, byteLength: binding.byteLength,
      } } } });
      if (mode === "unsupported") throw new Error("Exact model unsupported");
    });
    const opening = openQualifiedAcpxRuntime(options, {
      createRegistry: () => registry(), createStore: () => store(), createRuntime: value => { created = value; return runtime; },
    });
    if (mode === "valid") {
      const port = await opening; expect(options.refreshConsumedCommand).toHaveBeenCalledOnce(); await port.close({ reason: "fixture cleanup" });
    } else {
      await expect(opening).rejects.toThrow(mode === "missing" ? /Cursor instruction admission failed/ : /Exact model unsupported/);
      expect(options.refreshConsumedCommand).not.toHaveBeenCalled(); expect(runtime.close).toHaveBeenCalled();
    }
    expect(runtime.setConfigOption).toHaveBeenCalledExactlyOnceWith({ handle: HANDLE, key: "model", value: options.profile.reportedModelId });
    expect(runtime.startTurn).not.toHaveBeenCalled();
  });
  it.each(["plan", "ask"] as const)("admission explicitly selects %s and renews temporary command authority", async selected => {
    const runtime = fakeRuntime(); const options = openOptions(fakeCommand());
    options.profile = { ...options.profile, agent: "cursor" }; options.mode = selected;
    options.refreshConsumedCommand = vi.fn(async () => undefined);
    let created!: AcpRuntimeOptions;
    const binding = cursorInstructionBinding(options.systemInstructions);
    const configs = (mode: string) => [{ id: "mode", currentValue: mode }];
    vi.mocked(runtime.setConfigOption!).mockImplementation(async input => {
      const guard = created.protocolGuardFactory!();
      guard("outbound", { id: 0, method: "session/load", params: { sessionId: "backend-1" } });
      guard("inbound", { id: 0, result: { modes: { currentModeId: "agent" }, configOptions: configs("agent"), _meta: { paperclipCursorInstructions: {
        schema: "paperclip.cursor.instructions.v1", digest: binding.digest, byteLength: binding.byteLength,
      } } } });
      guard("outbound", { id: 1, method: "session/set_config_option", params: { sessionId: "backend-1", configId: input.key, value: input.value } });
      guard("inbound", { id: 1, result: { configOptions: configs(input.key === "mode" ? selected : "agent") } });
    });
    const port = await openQualifiedAcpxRuntime(options, {
      createRegistry: () => registry(), createStore: () => store(), createRuntime: value => { created = value; return runtime; },
    });
    expect(vi.mocked(runtime.setConfigOption!).mock.calls.map(([call]) => [call.key, call.value])).toEqual([["model", options.profile.reportedModelId], ["mode", selected]]);
    expect(options.refreshConsumedCommand).toHaveBeenCalledTimes(2);
    expect(await port.identity()).toMatchObject({ mode: selected });
    expect(runtime.startTurn).not.toHaveBeenCalled();
    await port.close({ reason: "mode fixture cleanup" });
  });

  it("routes only profile-allowed extensions to the owning turn and expires late responses", async () => {
    const runtime = fakeRuntime();
    const first = pendingExtensionTurn("turn-1");
    const second = pendingExtensionTurn("turn-2");
    vi.mocked(runtime.startTurn).mockReturnValueOnce(first.turn).mockReturnValueOnce(second.turn);
    let created!: AcpRuntimeOptions;
    const options = openOptions(fakeCommand());
    options.profile = { ...options.profile, agent: "cursor" };
    options.clientCapabilities = { _meta: { cursor: { test: true } } };
    const port = await openQualifiedAcpxRuntime(options, {
      createRegistry: () => registry(), createStore: () => store(),
      createRuntime: (value) => {
        created = value;
        const guard = value.protocolGuardFactory!();
        const binding = cursorInstructionBinding(options.systemInstructions);
        guard("outbound", { id: 0, method: "session/new", params: {} });
        guard("inbound", { id: 0, result: { sessionId: "backend-1", modes: { currentModeId: "agent" }, configOptions: [{ id: "mode", currentValue: "agent" }], _meta: { paperclipCursorInstructions: { schema: "paperclip.cursor.instructions.v1", digest: binding.digest, byteLength: binding.byteLength } } } });
        return runtime;
      },
    });
    // Runner always advertises typed AIR failures alongside profile capabilities.
    expect(created.clientCapabilities).toEqual({ _meta: { jetbrains: { air: { version: 1, capabilities: ["sessionFailure"] } }, cursor: { test: true } } });
    expect(JSON.stringify(vi.mocked(runtime.ensureSession).mock.calls)).not.toContain("clientCapabilities");
    const notification = vi.fn();
    const request = vi.fn(async (_method, _params, context) => ({ requestId: context.requestId }));
    const onTerminalSessionFailure = vi.fn();
    const admittedFirst = port.startTurn({ text: "First", requestId: "turn-1", onExtensionRequest: request, onExtensionNotification: notification, onTerminalSessionFailure });
    // ACPX reports only a generic terminal error; the typed reason must reach the host.
    expect(vi.mocked(runtime.startTurn).mock.calls.at(-1)?.[0]).not.toHaveProperty("onTerminalSessionFailure");
    const signal = new AbortController().signal;
    await expect(created.onExtensionRequest!("cursor/ask_question", { sessionId: "backend-1" }, { requestId: 0, signal })).resolves.toEqual({ requestId: 0 });
    const sessionless = { toolCallId: "native-cursor-plan", plan: "Review the complete plan" };
    await expect(created.onExtensionRequest!("cursor/create_plan", sessionless, { requestId: "plan", signal })).resolves.toEqual({ requestId: "plan" });
    expect(request).toHaveBeenLastCalledWith("cursor/create_plan", { ...sessionless, sessionId: "backend-1" }, expect.objectContaining({ requestId: "plan", responseDelivery: expect.any(Promise) }));
    expect(sessionless).not.toHaveProperty("sessionId");
    await expect(created.onExtensionRequest!("pi/steer", {}, { requestId: 1, signal })).rejects.toThrow("admitted active turn");
    await expect(created.onExtensionRequest!("cursor/ask_question", { sessionId: "other" }, { requestId: 1, signal })).rejects.toThrow("admitted active turn");
    created.onExtensionNotification!("cursor/task", { sessionId: "backend-1", taskId: "t" });
    created.onExtensionNotification!("cursor/task", { sessionId: "other" });
    created.onExtensionNotification!("cursor/ask_question", { sessionId: "backend-1" });
    expect(notification).toHaveBeenCalledExactlyOnceWith("cursor/task", { sessionId: "backend-1", taskId: "t" });
    created.onExtensionNotification!("cursor/task", { toolCallId: "native-child" });
    expect(notification).toHaveBeenLastCalledWith("cursor/task", { sessionId: "backend-1", toolCallId: "native-child" });
    created.onExtensionNotification!("cursor/task", { sessionId: "agent-1" });
    expect(notification).toHaveBeenCalledTimes(2);
    request.mockImplementationOnce(() => new Promise(() => undefined));
    const pending = created.onExtensionRequest!("cursor/ask_question", {}, { requestId: 2, signal });
    const rejected = expect(pending).rejects.toThrow("expired");
    first.settle(); await admittedFirst.result; await rejected;
    const nextRequest = vi.fn(async () => ({ accepted: true }));
    const admittedSecond = port.startTurn({ text: "Second", requestId: "turn-2", onExtensionRequest: nextRequest });
    expect(nextRequest).not.toHaveBeenCalled();
    await admittedSecond.cancel({ reason: "cancelled" });
    await expect(created.onExtensionRequest!("cursor/ask_question", {}, { requestId: 3, signal })).rejects.toThrow("admitted active turn");
    second.settle(); await admittedSecond.result; await port.close({ reason: "test finished" });
  });

  it("requires the Pi capability handshake and acknowledgments, preserves follow-up order, and never starts a second prompt", async () => {
    const pending = pendingExtensionTurn("turn-1");
    const runtime = Object.assign(fakeRuntime(), { requestExtension: vi.fn(async (_input: unknown) => ({ accepted: true })) });
    vi.mocked(runtime.startTurn).mockReturnValue(pending.turn);
    let created!: AcpRuntimeOptions;
    const options = openOptions(fakeCommand());
    options.profile = { ...options.profile, agent: "pi" };
    options.piThinkingLevel = "low";
    vi.mocked(runtime.setConfigOption!).mockImplementation(async input => {
      const guard = created.protocolGuardFactory!();
      guard("outbound", { id: 0, method: "session/load", params: { sessionId: "backend-1" } });
      guard("inbound", { id: 0, result: { modes: { currentModeId: "high" }, configOptions: [{ id: "thought_level", currentValue: "high" }] } });
      guard("outbound", { id: 1, method: "session/set_config_option", params: { sessionId: "backend-1", configId: input.key, value: input.value } });
      guard("inbound", { id: 1, result: { configOptions: [{ id: "thought_level", currentValue: "low" }] } });
    });
    const port = await openQualifiedAcpxRuntime(options, {
      createRegistry: () => registry(), createStore: () => store(),
      createRuntime: (value) => { created = value; return runtime; },
    });
    const turn = port.startTurn({ text: "Initial", requestId: "turn-1" });
    await expect(port.steerActiveTurn!("Update", "turn-1")).rejects.toThrow("supported active turn");
    initializeOverWire(created, { agentCapabilities: { _meta: { paperclipPi: { version: 1, steering: true, queuedFollowUp: true } } } });
    expect(port.steeringCapability!()).toEqual({ steering: true, queuedFollowUp: true });
    await expect(port.steerActiveTurn!("Update", "wrong")).rejects.toThrow("already ended");
    await port.steerActiveTurn!("Update", "turn-1");
    await Promise.all([port.queueFollowUp!("One", "turn-1"), port.queueFollowUp!("Two", "turn-1")]);
    expect(runtime.requestExtension.mock.calls.map((call) => call[0])).toEqual([
      { handle: HANDLE, method: "pi/steer", params: { sessionId: "backend-1", message: "Update" }, sessionMode: "persistent" },
      { handle: HANDLE, method: "pi/follow_up", params: { sessionId: "backend-1", message: "One" }, sessionMode: "persistent" },
      { handle: HANDLE, method: "pi/follow_up", params: { sessionId: "backend-1", message: "Two" }, sessionMode: "persistent" },
    ]);
    expect(runtime.startTurn).toHaveBeenCalledTimes(1);
    runtime.requestExtension.mockResolvedValueOnce({ accepted: false });
    await expect(port.steerActiveTurn!("Denied", "turn-1")).rejects.toThrow("not acknowledged");
    runtime.requestExtension.mockImplementationOnce(() => new Promise(() => undefined));
    const stale = port.queueFollowUp!("Stale", "turn-1");
    const rejected = expect(stale).rejects.toThrow("expired");
    pending.settle(); await turn.result; await rejected;
    await expect(port.queueFollowUp!("Late", "turn-1")).rejects.toThrow("already ended");
    await port.close({ reason: "test finished" });
  });

  it("steers a running Claude turn without preempting it and accepts only an injected message", async () => {
    const pending = pendingExtensionTurn("turn-1");
    const runtime = Object.assign(fakeRuntime(), { requestExtension: vi.fn(async (_input: unknown): Promise<unknown> => ({ outcome: "injected" })) });
    vi.mocked(runtime.startTurn).mockReturnValue(pending.turn);
    let created!: AcpRuntimeOptions;
    const options = openOptions(fakeCommand());
    options.profile = { ...options.profile, agent: "claude" };
    const port = await openQualifiedAcpxRuntime(options, {
      createRegistry: () => registry(), createStore: () => store(),
      createRuntime: (value) => { created = value; return runtime as never; },
    });
    const turn = port.startTurn({ text: "Initial", requestId: "turn-1" });
    initializeOverWire(created, { agentCapabilities: { _meta: { claudeCode: { promptQueueing: true } } }, _meta: { steering: { supported: true } } });
    expect(port.steeringCapability!()).toBeNull();
    await expect(port.steerActiveTurn!("Update", "turn-1")).rejects.toThrow("supported active turn");
    initializeOverWire(created, { agentCapabilities: { _meta: { paperclipClaude: { version: 1, steering: true } } } });
    expect(port.steeringCapability!()).toEqual({ steering: true, queuedFollowUp: false });
    await port.steerActiveTurn!("Update", "turn-1");
    const reminder = { type: "text", text: expect.stringContaining("Before your next tool call, write one short message to the user") };
    expect(runtime.requestExtension.mock.calls.map((call) => call[0])).toEqual([{
      handle: HANDLE, method: "_session/steering", sessionMode: "persistent",
      params: { sessionId: "backend-1", prompt: [{ type: "text", text: "Update" }, reminder],
        _meta: { steering: { idleBehavior: "promptRequired", priority: "next" } } },
    }]);
    await port.steerActiveTurn!("/clear", "turn-1");
    expect(runtime.requestExtension).toHaveBeenLastCalledWith(expect.objectContaining({
      params: expect.objectContaining({ prompt: [{ type: "text", text: "Message:\n/clear" }, reminder] }) }));
    await expect(port.queueFollowUp!("Later", "turn-1")).rejects.toThrow("supported active turn");
    runtime.requestExtension.mockResolvedValueOnce({ outcome: "promptRequired" });
    await expect(port.steerActiveTurn!("Late", "turn-1")).rejects.toMatchObject({ code: "ACPX_TURN_SETTLED" });
    for (const outcome of ["startedNewTurn", "failed"]) {
      runtime.requestExtension.mockResolvedValueOnce({ outcome });
      await expect(port.steerActiveTurn!("Late", "turn-1")).rejects.toThrow("not acknowledged");
    }
    expect(runtime.startTurn).toHaveBeenCalledTimes(1);
    pending.settle(); await turn.result;
    await port.close({ reason: "test finished" });
  });

  it("steers a running Grok turn, shows what the model read, and cancels a turn Grok starts too late", async () => {
    const pending = pendingExtensionTurn("turn-1");
    let created!: AcpRuntimeOptions;
    const wire = (direction: "inbound" | "outbound", message: Record<string, unknown>) =>
      created.onAcpMessage!(direction, { jsonrpc: "2.0", ...message } as never);
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    pending.turn.events = (async function* () {
      await released;
      wire("inbound", { method: "session/update", params: { sessionId: "backend-1", update: { sessionUpdate: "agent_message_chunk" } } });
      yield { type: "text_delta", text: "Updated", stream: "output" };
    })() as never;
    const runtime = Object.assign(fakeRuntime(), { requestExtension: vi.fn(async (_input: unknown): Promise<unknown> => ({ status: "queued" })) });
    vi.mocked(runtime.startTurn).mockReturnValue(pending.turn);
    const options = openOptions(fakeCommand());
    options.profile = { ...options.profile, agent: "grok" };
    const port = await openQualifiedAcpxRuntime(options, {
      createRegistry: () => registry(), createStore: () => store(),
      createRuntime: (value) => { created = value; return runtime as never; },
    });
    initializeOverWire(created, {});
    expect(port.steeringCapability!()).toEqual({ steering: true, queuedFollowUp: false });
    const turn = port.startTurn({ text: "Initial", requestId: "turn-1" });
    wire("outbound", { id: 50, method: "session/prompt", params: { sessionId: "backend-1" } });
    wire("inbound", { method: "session/update", params: { sessionId: "backend-1", update: { sessionUpdate: "tool_call", toolCallId: "t1",
      _meta: { "x.ai/tool": { name: "run_terminal_command" } } } } });
    expect(created.terminal).toBe(false);
    await port.steerActiveTurn!("One", "turn-1");
    await port.steerActiveTurn!("Two", "turn-1");
    expect(runtime.requestExtension.mock.calls.map((call) => call[0])).toEqual(["One", "Two"].flatMap((text) => [{
      handle: HANDLE, method: "_x.ai/interject", sessionMode: "persistent",
      params: { sessionId: "backend-1", text, interjectionId: expect.stringMatching(/^paperclip-/) },
    }, {
      handle: HANDLE, method: "_x.ai/terminal/background", sessionMode: "persistent",
      params: { sessionId: "backend-1", terminalId: "t1" },
    }]));
    release();
    const events = [];
    for await (const event of turn.events) events.push("userInputRead" in event ? "read" : event.type);
    expect(events).toEqual(["read", "read", "read", "text_delta"]);
    // Grok answers "queued" also when the turn has already ended.
    wire("inbound", { id: 50, result: { stopReason: "end_turn" } });
    await expect(port.steerActiveTurn!("Late", "turn-1")).rejects.toMatchObject({ code: "ACPX_TURN_SETTLED" });
    pending.settle(); await turn.result;
    await port.close({ reason: "test finished" });
  });

  it("keeps the agent's goal capability with its saved capabilities and restores it without reconnecting", async () => {
    const goal = { version: 1, controlMethod: "_session/goal", actions: ["set", "pause", "resume", "clear"] };
    const saved: AcpSessionRecord[] = [];
    let created!: AcpRuntimeOptions;
    const baseRecord = { acpxRecordId: "record-1", acpSessionId: "backend-1", cwd: "/workspace",
      agentCapabilities: { loadSession: true, _meta: { vendor: { kept: true } } } } as unknown as AcpSessionRecord;
    const port = await openQualifiedAcpxRuntime(openOptions(fakeCommand()), {
      createRegistry: () => registry(),
      createStore: () => ({ load: vi.fn(), save: vi.fn(async (record: AcpSessionRecord) => { saved.push(structuredClone(record)); }) }),
      createRuntime: (value) => { created = value; return fakeRuntime(); },
    });
    expect(port.goalCapability!()).toBeNull();
    initializeOverWire(created, { agentCapabilities: { loadSession: true }, _meta: { goal } });
    expect(port.goalCapability!()).toEqual(goal);
    await created.sessionStore!.save(baseRecord);
    expect(saved.at(-1)?.agentCapabilities).toEqual({ loadSession: true, _meta: { vendor: { kept: true }, "paperclip.goalCapability": goal } });
    // ACPX's own in-memory record is not modified.
    expect(baseRecord.agentCapabilities).toEqual({ loadSession: true, _meta: { vendor: { kept: true } } });
    initializeOverWire(created, { agentCapabilities: { loadSession: true } });
    await created.sessionStore!.save(saved.at(-1)!);
    expect(saved.at(-1)?.agentCapabilities).toEqual({ loadSession: true, _meta: { vendor: { kept: true } } });
    await port.close({ reason: "test finished" });

    let restored!: AcpRuntimeOptions;
    const piOptions = openOptions(fakeCommand());
    piOptions.profile = { ...piOptions.profile, agent: "pi" };
    piOptions.piThinkingLevel = "low";
    const record = { ...baseRecord, agentCapabilities: { loadSession: true,
      _meta: { paperclipPi: { version: 1, steering: true, queuedFollowUp: false }, "paperclip.goalCapability": goal } } } as unknown as AcpSessionRecord;
    const piRuntime = fakeRuntime();
    // Admit Pi's thinking level the way the earlier Pi test does.
    vi.mocked(piRuntime.setConfigOption!).mockImplementation(async input => {
      const guard = restored.protocolGuardFactory!();
      guard("outbound", { id: 0, method: "session/load", params: { sessionId: "backend-1" } });
      guard("inbound", { id: 0, result: { modes: { currentModeId: "high" }, configOptions: [{ id: "thought_level", currentValue: "high" }] } });
      guard("outbound", { id: 1, method: "session/set_config_option", params: { sessionId: "backend-1", configId: input.key, value: input.value } });
      guard("inbound", { id: 1, result: { configOptions: [{ id: "thought_level", currentValue: "low" }] } });
    });
    const restoredPort = await openQualifiedAcpxRuntime(piOptions, {
      createRegistry: () => registry(),
      createStore: () => ({ load: vi.fn(async () => structuredClone(record)), save: vi.fn() }),
      createRuntime: (value) => { restored = value; return piRuntime; },
    });
    // A reused session restores both without the agent reinitializing.
    await restored.sessionStore!.load("record-1");
    expect(restoredPort.goalCapability!()).toEqual(goal);
    expect(restoredPort.steeringCapability!()).toEqual({ steering: true, queuedFollowUp: false });
    await restoredPort.close({ reason: "test finished" });
  });

  it("restores goal support that ACPX 0.13.1 saved in its own record field", async () => {
    const goal = { version: 1, controlMethod: "_session/goal", actions: ["set", "clear"] };
    // The record ACPX 0.13.1 wrote; ACPX 0.22 drops `agent_goal_capability` when it parses it.
    const saved = JSON.parse(await readFile(new URL("../../../test/fixtures/acpx-0.13.1-session-record.json", import.meta.url), "utf8"));
    const stateDirectory = await mkdtemp(join(tmpdir(), "acpx-legacy-goal-"));
    try {
      await mkdir(join(stateDirectory, "sessions"));
      await writeFile(join(stateDirectory, "sessions", "carried-key.json"), JSON.stringify(saved));
      const parsed = { acpxRecordId: "carried-key", acpSessionId: "carried-session", cwd: "/workspace",
        agentCapabilities: { loadSession: true } } as unknown as AcpSessionRecord;
      const saves: AcpSessionRecord[] = [];
      let created!: AcpRuntimeOptions;
      const options = openOptions(fakeCommand());
      options.stateDirectory = stateDirectory;
      const port = await openQualifiedAcpxRuntime(options, {
        createRegistry: () => registry(),
        createStore: () => ({ load: vi.fn(async () => structuredClone(parsed)), save: vi.fn(async (record: AcpSessionRecord) => { saves.push(structuredClone(record)); }) }),
        createRuntime: (value) => { created = value; return fakeRuntime(); },
      });
      await created.sessionStore!.load("carried-key");
      expect(port.goalCapability!()).toEqual(goal);
      // The next save keeps it under the current key, so the old field is read once.
      await created.sessionStore!.save(parsed);
      expect(saves.at(-1)?.agentCapabilities).toEqual({ loadSession: true, _meta: { "paperclip.goalCapability": goal } });
      await port.close({ reason: "test finished" });
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });

  it("does not grant steering to Copilot or Cursor when an untrusted initialize result claims Pi support", async () => {
    const options = openOptions(fakeCommand()); options.profile = { ...options.profile, agent: "copilot" };
    const runtime = fakeRuntime();
    const port = await openQualifiedAcpxRuntime(options, {
      createRegistry: () => registry(), createStore: () => store(),
      createRuntime: (created) => {
        initializeOverWire(created, { agentCapabilities: { _meta: { paperclipPi: { version: 1, steering: true, queuedFollowUp: true } } } });
        return runtime;
      },
    });
    expect(port.steeringCapability!()).toBeNull();
    await port.close({ reason: "test finished" });
  });
  it.each([true, false])("holds a permission request of Claude's own cycle until the cycle is adopted (%s) or dropped", async (adopt) => {
    const options = openOptions(fakeCommand());
    options.profile = { ...options.profile, agent: "claude" };
    let runtimeOptions: AcpRuntimeOptions | undefined;
    const port = await openQualifiedAcpxRuntime(options, {
      createRegistry: () => registry(), createStore: () => store(),
      createRuntime: (created) => { runtimeOptions = created; return fakeRuntime(); },
    });
    const cycles = port.providerCycles!()!;
    runtimeOptions!.onAcpMessage!("inbound", { jsonrpc: "2.0", method: "session/update", params: { sessionId: "backend-1",
      update: { sessionUpdate: "tool_call", toolCallId: "toolu_cycle", title: "Bash", kind: "execute", status: "pending" } } });
    runtimeOptions!.onAcpMessage!("inbound", { jsonrpc: "2.0", id: 5, method: "session/request_permission",
      params: { sessionId: "backend-1", toolCall: { toolCallId: "toolu_cycle" }, options: [] } });
    const answer = vi.fn(async () => ({ outcome: "allow_once" as const }));
    let outcome: unknown;
    const decided = runtimeOptions!.onPermissionRequest!(permissionRequest("backend-1", "execute"), { signal: new AbortController().signal })
      .then((value) => { outcome = value; });
    try {
      expect(await cycles.next()).toMatchObject({ type: "started" });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(outcome).toBeUndefined();
      if (adopt) expect(cycles.adopt({ onPermissionRequest: answer, busy: () => false })).toBe(true);
      else cycles.drop();
      await decided;
      expect(answer).toHaveBeenCalledTimes(adopt ? 1 : 0);
      expect(outcome).toEqual({ outcome: adopt ? "allow_once" : "cancel" });
    } finally {
      await port.close({ reason: "test finished" });
    }
  });
  it.each([true, false])("hands a plan proposed in Claude's own cycle to that cycle's plan handler once adopted (%s) or cancels it", async (adopt) => {
    const options = openOptions(fakeCommand());
    options.profile = { ...options.profile, agent: "claude" };
    let runtimeOptions: AcpRuntimeOptions | undefined;
    const port = await openQualifiedAcpxRuntime(options, {
      createRegistry: () => registry(), createStore: () => store(),
      createRuntime: (created) => { runtimeOptions = created; return fakeRuntime(); },
    });
    const cycles = port.providerCycles!()!;
    const toolCall = { toolCallId: "toolu_plan", kind: "switch_mode", rawInput: { plan: "# Plan\n\nShip it." } };
    runtimeOptions!.onAcpMessage!("inbound", { jsonrpc: "2.0", method: "session/update", params: { sessionId: "backend-1",
      update: { sessionUpdate: "tool_call", toolCallId: "toolu_plan", title: "Ready to code?", kind: "switch_mode", status: "pending" } } });
    runtimeOptions!.onAcpMessage!("inbound", { jsonrpc: "2.0", id: 7, method: "session/request_permission",
      params: { sessionId: "backend-1", toolCall, options: [] } });
    const proposals: unknown[] = [];
    const answer = vi.fn(async () => ({ outcome: "allow_once" as const }));
    const outcome = runtimeOptions!.onPermissionRequest!(permissionRequest("backend-1", "switch_mode" as never,
      { sessionId: "backend-1", toolCall, options: [] }), { signal: new AbortController().signal });
    try {
      expect(await cycles.next()).toMatchObject({ type: "started" });
      if (adopt) {
        expect(cycles.adopt({ onPermissionRequest: answer, onPlanProposal: (proposal) => proposals.push(proposal), busy: () => false })).toBe(true);
      } else cycles.drop();
      expect(await outcome).toEqual({ outcome: adopt ? "reject_once" : "cancel" });
      expect(proposals).toEqual(adopt ? [{ toolCallId: "toolu_plan", markdown: "# Plan\n\nShip it." }] : []);
      expect(answer).not.toHaveBeenCalled();
    } finally {
      await port.close({ reason: "test finished" });
    }
  });
  it.each([true, false])("answers a later cycle's permission request only through that cycle once it is adopted (%s) or cancels it", async (adoptLater) => {
    const options = openOptions(fakeCommand());
    options.profile = { ...options.profile, agent: "claude" };
    let runtimeOptions: AcpRuntimeOptions | undefined;
    const port = await openQualifiedAcpxRuntime(options, {
      createRegistry: () => registry(), createStore: () => store(),
      createRuntime: (created) => { runtimeOptions = created; return fakeRuntime(); },
    });
    const cycles = port.providerCycles!()!;
    const update = (body: Record<string, unknown>) => runtimeOptions!.onAcpMessage!("inbound",
      { jsonrpc: "2.0", method: "session/update", params: { sessionId: "backend-1", update: body } });
    const end = () => update({ sessionUpdate: "usage_update", used: 5, size: 100, cost: { amount: 0.1, currency: "USD" },
      _meta: { "_claude/origin": { kind: "task-notification" }, usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
    update({ sessionUpdate: "tool_call", toolCallId: "toolu_first", title: "Read", kind: "read", status: "pending" });
    end();
    update({ sessionUpdate: "tool_call", toolCallId: "toolu_later", title: "Bash", kind: "execute", status: "pending" });
    runtimeOptions!.onAcpMessage!("inbound", { jsonrpc: "2.0", id: 6, method: "session/request_permission",
      params: { sessionId: "backend-1", toolCall: { toolCallId: "toolu_later" }, options: [] } });
    const first = vi.fn(async () => ({ outcome: "allow_once" as const }));
    const later = vi.fn(async () => ({ outcome: "allow_once" as const }));
    let outcome: unknown;
    const decided = runtimeOptions!.onPermissionRequest!(permissionRequest("backend-1", "execute",
      { sessionId: "backend-1", toolCall: { toolCallId: "toolu_later" }, options: [] }), { signal: new AbortController().signal })
      .then((value) => { outcome = value; });
    try {
      expect(await cycles.next()).toMatchObject({ type: "started" });
      expect(cycles.adopt({ onPermissionRequest: first, busy: () => false })).toBe(true);
      for (let item = await cycles.next(); item?.type !== "ended"; item = await cycles.next()) void item;
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(outcome).toBeUndefined();
      expect(await cycles.next()).toMatchObject({ type: "started" });
      if (adoptLater) expect(cycles.adopt({ onPermissionRequest: later, busy: () => false })).toBe(true);
      else cycles.drop();
      await decided;
      expect(first).not.toHaveBeenCalled();
      expect(later).toHaveBeenCalledTimes(adoptLater ? 1 : 0);
      expect(outcome).toEqual({ outcome: adoptLater ? "allow_once" : "cancel" });
    } finally {
      await port.close({ reason: "test finished" });
    }
  });
  it.each(["approve-reads", "approve-paperclip"] as const)("%s stops unassigned operations when approval has no handler", async (permissionMode) => {
    const runtime = fakeRuntime();
    let runtimeOptions: AcpRuntimeOptions | undefined;
    let signal: AbortSignal | undefined;
    let settle!: () => void;
    const finished = new Promise<void>((resolve) => { settle = resolve; });
    vi.mocked(runtime.startTurn).mockImplementation((input) => {
      signal = input.signal;
      signal?.addEventListener("abort", settle, { once: true });
      return {
        requestId: "permission-test",
        promptStarted: Promise.resolve(),
        events: (async function* () { await finished; })(),
        result: finished.then(() => ({ status: "cancelled" as const })),
        cancel: async () => settle(),
        closeStream: async () => settle(),
      } as ReturnType<AcpRuntime["startTurn"]>;
    });
    const options = openOptions(fakeCommand());
    options.permissionMode = permissionMode;
    const port = await openQualifiedAcpxRuntime(options, {
      createRegistry: () => registry(),
      createStore: () => store(),
      createRuntime: (created) => { runtimeOptions = created; return runtime; },
    });
    expect(runtimeOptions!.permissionMode).toBe("approve-reads");
    expect(runtimeOptions!.permissionPolicy).toMatchObject({ defaultAction: "escalate" });
    const turn = port.startTurn({ text: "Attempt a write.", requestId: "permission-test" });
    try {
      await runtimeOptions!.onPermissionRequest!(permissionRequest("backend-1", "edit"), { signal: new AbortController().signal });
      expect(signal?.aborted).toBe(true);
      await expect(turn.result).rejects.toThrow("Approval required");
      await expect((async () => { for await (const _event of turn.events) { /* drain */ } })())
        .rejects.toThrow("Approval required");
    } finally {
      settle();
      await port.close({ reason: "permission failure verified" });
    }
  });

  it.each(["PERMISSION_PROMPT_UNAVAILABLE", "AGENT_DISCONNECTED"])("preserves the meaning of ACPX terminal failure %s", async (code) => {
    const runtime = fakeRuntime();
    const result = { status: "failed" as const, error: { code, message: "Provider failed" } };
    vi.mocked(runtime.startTurn).mockReturnValue({
      requestId: "permission-fallback", promptStarted: Promise.resolve(),
      events: { async *[Symbol.asyncIterator]() {} }, result: Promise.resolve(result),
      cancel: vi.fn(), closeStream: vi.fn(),
    });
    const port = await openQualifiedAcpxRuntime(openOptions(fakeCommand()), {
      createRegistry: () => registry(), createStore: () => store(), createRuntime: () => runtime,
    });
    try {
      const turn = port.startTurn({ text: "Attempt a write", requestId: "permission-fallback" });
      if (code === "PERMISSION_PROMPT_UNAVAILABLE") {
        await expect(turn.result).rejects.toMatchObject({ code: "approval_required" });
      } else {
        await expect(turn.result).resolves.toEqual(result);
      }
    } finally { await port.close({ reason: "terminal permission outcome verified" }); }
  });

  it("rejects a pre-aborted admission before constructing or spawning ACPX", async () => {
    const cancellation = new Error("runtime admission cancelled");
    const controller = new AbortController();
    controller.abort(cancellation);
    const command = fakeCommand();
    const createRuntime = vi.fn();
    const retainFailedAdmissionCleanup = vi.fn();

    await expect(
      openQualifiedAcpxRuntime(
        {
          ...openOptions(command),
          signal: controller.signal,
          retainFailedAdmissionCleanup,
        },
        { createRuntime },
      ),
    ).rejects.toBe(cancellation);

    expect(retainFailedAdmissionCleanup).toHaveBeenCalledOnce();
    await expect(
      retainFailedAdmissionCleanup.mock.calls[0]?.[0],
    ).resolves.toBeUndefined();
    expect(createRuntime).not.toHaveBeenCalled();
    expect(command.spawn).not.toHaveBeenCalled();
  });

  it("opens a persistent Codex session without persisting launch secrets", async () => {
    const runtime = fakeRuntime();
    let runtimeOptions: AcpRuntimeOptions | undefined;
    const command = fakeCommand();
    const port = await openQualifiedAcpxRuntime(openOptions(command), {
      createRegistry: ({ overrides }) => {
        expect(overrides).toEqual({
          codex: ["paperclip-verified-acpx-command"],
        });
        return registry();
      },
      createStore: ({ stateDir }) => {
        expect(stateDir).toBe("/runtime/state");
        return store();
      },
      createRuntime: (options) => {
        runtimeOptions = options;
        return runtime;
      },
    });

    expect(runtime.ensureSession).toHaveBeenCalledWith({
      sessionKey: "provider-key",
      agent: "codex",
      mode: "persistent",
      cwd: "/workspace",
      sessionOptions: {
        model: "gpt-5.6-sol",
        systemPrompt: { append: "Use Paperclip tools." },
      },
    });
    expect(
      JSON.stringify(vi.mocked(runtime.ensureSession).mock.calls[0]?.[0]),
    ).not.toContain("credential-secret");
    expect(spawnedAgentEnvironment(runtimeOptions, command)).toEqual({
      CODEX_HOME: "/runtime/agent-home",
      OPENAI_API_KEY: "credential-secret",
    });
    expect(runtimeOptions).not.toHaveProperty("spawnCwd");
    expect(runtimeOptions?.elicitationModes).toEqual(["form"]);
    expect(await port.identity()).toEqual({
      acpxRecordId: "record-1",
      backendSessionId: "backend-1",
      agentSessionId: "agent-1",
    });
  });

  it.each([["claude" as const, "claude-sonnet-5", "claude-sonnet-5"]])(
    "opens the qualified %s session through the verified lease",
    async (agent, model, providerModel) => {
      const runtime = fakeRuntime();
      const command = fakeCommand();
      const options = openOptions(command);
      let runtimeOptions: AcpRuntimeOptions | undefined;
      options.profile = resolveQualifiedAcpxProfile(agent, model);
      options.launchEnvironment = { PATH: "/verified/bin" };

      await openQualifiedAcpxRuntime(options, {
        createRegistry: ({ overrides }) => {
          expect(overrides).toEqual({
            [agent]: [agent === "claude" ? "/paperclip-verified/claude-agent-acp" : "paperclip-verified-acpx-command"],
          });
          return registry();
        },
        createStore: () => store(),
        createRuntime: (createdOptions) => {
          runtimeOptions = createdOptions;
          return runtime;
        },
      });

      expect(spawnedAgentEnvironment(runtimeOptions, command)).toEqual({
        PATH: "/verified/bin",
        PAPERCLIP_ACPX_ISOLATED_CONTEXT: "1",
        PAPERCLIP_ACPX_TASK_TOOL_BRIDGE_URL: "",
      });
      expect(runtime.ensureSession).toHaveBeenCalledWith(
        expect.objectContaining({
          agent,
          sessionOptions: expect.objectContaining({ model: providerModel }),
        }),
      );
    },
  );

  it.each(["runner-owned", "unowned", "absent"])(
    "pins Claude completion authority to the %s task bridge",
    async (binding) => {
      const options = openOptions(fakeCommand());
      options.profile = resolveQualifiedAcpxProfile("claude", "claude-sonnet-5");
      options.launchEnvironment = { PAPERCLIP_ACPX_TASK_TOOL_BRIDGE_URL: "http://untrusted.invalid/mcp" };
      options.mcpServers = binding === "absent" ? [] : [{
        name: "paperclip", url: "http://127.0.0.1:3210/mcp",
        bearerToken: "bridge-secret", runnerOwned: binding === "runner-owned",
      }];
      let runtimeOptions: AcpRuntimeOptions | undefined;
      await openQualifiedAcpxRuntime(options, {
        createRegistry: () => registry(),
        createStore: () => store(),
        createRuntime: (created) => {
          runtimeOptions = created;
          return fakeRuntime();
        },
      });
      expect(spawnedAgentEnvironment(runtimeOptions, options.command)).toEqual({
        PAPERCLIP_ACPX_ISOLATED_CONTEXT: "1",
        PAPERCLIP_ACPX_TASK_TOOL_BRIDGE_URL: binding === "runner-owned" ? "http://127.0.0.1:3210/mcp" : "",
        ...(binding === "absent" ? {} : { PAPERCLIP_ACPX_MCP_BEARER_0: "bridge-secret" }),
      });
    },
  );

  it("keeps Claude MCP bearer tokens out of the CLI argv and in the launch environment", async () => {
    const options = openOptions(fakeCommand());
    options.profile = resolveQualifiedAcpxProfile("claude", "claude-sonnet-5");
    options.mcpServers = [
      { name: "desktop", command: "/bin/desktop-mcp", args: ["mcp"], env: { HOME: "/runtime/home" }, runnerOwned: false },
      { name: "paperclip", url: "http://127.0.0.1:3210/mcp", bearerToken: "bridge-secret", runnerOwned: true },
      { name: "connector", url: "https://connector.invalid/mcp", bearerToken: "connector-secret", runnerOwned: false },
    ];
    let runtimeOptions: AcpRuntimeOptions | undefined;
    await openQualifiedAcpxRuntime(options, {
      createRegistry: () => registry(),
      createStore: () => store(),
      createRuntime: (created) => {
        runtimeOptions = created;
        return fakeRuntime();
      },
    });
    const projected = JSON.stringify(runtimeOptions?.mcpServers);
    expect(projected).not.toContain("bridge-secret");
    expect(projected).not.toContain("connector-secret");
    expect(runtimeOptions?.mcpServers).toEqual([
      { name: "desktop", command: "/bin/desktop-mcp", args: ["mcp"], env: [{ name: "HOME", value: "/runtime/home" }] },
      {
        type: "http", name: "paperclip", url: "http://127.0.0.1:3210/mcp",
        headers: [{ name: "Authorization", value: "Bearer ${PAPERCLIP_ACPX_MCP_BEARER_1}" }],
      },
      {
        type: "http", name: "connector", url: "https://connector.invalid/mcp",
        headers: [{ name: "Authorization", value: "Bearer ${PAPERCLIP_ACPX_MCP_BEARER_2}" }],
      },
    ]);
    expect(spawnedAgentEnvironment(runtimeOptions, options.command)).toMatchObject({
      PAPERCLIP_ACPX_MCP_BEARER_1: "bridge-secret",
      PAPERCLIP_ACPX_MCP_BEARER_2: "connector-secret",
    });
    expect(spawnedAgentEnvironment(runtimeOptions, options.command)).not.toHaveProperty("PAPERCLIP_ACPX_MCP_BEARER_0");
  });

  it("launches only through the verified command lease", async () => {
    const runtime = fakeRuntime();
    const command = fakeCommand();
    const child = fakeChild();
    vi.mocked(command.spawn).mockReturnValue(child);
    const spawnOptions = { cwd: "/runtime/spawn" };
    await openQualifiedAcpxRuntime(openOptions(command), {
      createRegistry: () => registry(),
      createStore: () => store(),
      awaitProviderOwnership: providerOwnershipEstablished,
      awaitProviderExit: providerOwnershipEstablished,
      createRuntime: (options) => {
        vi.mocked(runtime.ensureSession).mockImplementation(async () => {
          expect(
            options.spawnAgent?.({
              command: "/attacker/replacement",
              args: ["--stdio"],
              options: spawnOptions,
            }),
          ).toBe(child);
          return HANDLE;
        });
        return runtime;
      },
    });
    // The adapter supplies the agent's launch environment, not ACPX's.
    expect(command.spawn).toHaveBeenCalledWith(["--stdio"], { ...spawnOptions, env: {
      CODEX_HOME: "/runtime/agent-home",
      OPENAI_API_KEY: "credential-secret",
    } }, {
      credentialFenceFds: [42, 43],
      activateCredentialFenceOwner: expect.any(Function),
    });
  });

  it("revalidates a recovered workspace immediately before provider spawn", async () => {
    const runtime = fakeRuntime();
    let runtimeOptions: AcpRuntimeOptions | undefined;
    const command = fakeCommand();
    const workspaceSubstituted = new Error("recovered workspace substituted");
    const assertWorkspaceHeld = vi.fn(() => {
      throw workspaceSubstituted;
    });
    await openQualifiedAcpxRuntime(
      { ...openOptions(command), assertWorkspaceHeld },
      {
        createRegistry: () => registry(),
        createStore: () => store(),
        createRuntime: (options) => {
          runtimeOptions = options;
          return runtime;
        },
      },
    );

    expect(() =>
      runtimeOptions?.spawnAgent?.({
        command: "/attacker/replacement",
        args: ["--stdio"],
        options: {},
      }),
    ).toThrow(workspaceSubstituted);
    expect(assertWorkspaceHeld).toHaveBeenCalledOnce();
    expect(command.spawn).not.toHaveBeenCalled();
  });
  it("exposes only the active Grok prompt response as terminal usage across consecutive turns", async () => {
    const runtime = fakeRuntime();
    const durableRecord = { acpxRecordId: "record-1", acpSessionId: "backend-1", agentSessionId: "agent-1", lastRequestId: "previous" };
    const durableStore: AcpSessionStore = { load: vi.fn(async () => structuredClone(durableRecord) as never), save: vi.fn() };
    let created!: AcpRuntimeOptions;
    const options = openOptions(fakeCommand());
    options.profile = { ...options.profile, agent: "grok" };
    const port = await openQualifiedAcpxRuntime(options, { createRegistry: () => registry(), createStore: () => durableStore,
      createRuntime: value => { created = value; return runtime; } });
    let sequence = 0;
    vi.mocked(runtime.startTurn).mockImplementation(input => {
      const wireId = ++sequence;
      durableRecord.lastRequestId = input.requestId;
      created.onAcpMessage?.("outbound", { jsonrpc: "2.0", id: wireId, method: "session/prompt", params: { sessionId: "backend-1" } });
      created.onAcpMessage?.("inbound", { jsonrpc: "2.0", id: wireId, result: { _meta: {
        sessionId: "backend-1", promptId: `prompt-${wireId}`, requestId: `prompt-${wireId}`,
        usage: { inputTokens: 50, outputTokens: 5, totalTokens: 55, cachedReadTokens: 20, cacheCreationTokens: 0,
          reasoningTokens: 2, modelCalls: 1, costUsdTicks: wireId === 1 ? 10000000 : 5000000 },
      } } });
      return { requestId: input.requestId, promptStarted: Promise.resolve(), events: (async function* () {})(),
        result: Promise.resolve({ status: "completed" as const }), cancel: async () => undefined, closeStream: async () => undefined };
    });
    try {
      for (const [requestId, amount] of [["runner-1", 0.001], ["runner-2", 0.0005]] as const) {
        const before = await port.getStatus();
        const turn = port.startTurn({ requestId, text: "fixture" });
        await turn.result;
        const after = await port.getStatus();
        expect(persistedAcpxTurnUsage(before, after, requestId)).toMatchObject({
          cost: { amount, currency: "USD", basis: "turn" },
          breakdown: { inputTokens: 30, outputTokens: 5, cachedReadTokens: 20, thoughtTokens: 0 },
        });
        created.onAcpMessage?.("inbound", { jsonrpc: "2.0", id: sequence, error: { code: -32603, message: "late conflicting response" } });
        expect(await port.getStatus()).toEqual(after);
      }
    } finally { await port.close({ reason: "fixture done" }); }
  });

  it("journals a turn before provider work and its prompt dispatch before the prompt write", async () => {
    const runtime = fakeRuntime();
    let created!: AcpRuntimeOptions;
    const port = await openQualifiedAcpxRuntime(openOptions(fakeCommand()), { createRegistry: () => registry(), createStore: () => store(),
      createRuntime: value => { created = value; return runtime; } });
    const order: string[] = [];
    const journal = {
      markReceived: vi.fn(() => { order.push("received"); return true; }),
      markDispatched: vi.fn(() => { order.push("dispatched"); }),
    };
    const pending = pendingExtensionTurn("journaled-turn");
    vi.mocked(runtime.startTurn).mockImplementation(() => { order.push("runtime.startTurn"); return pending.turn; });
    try {
      const turn = port.startTurn({ requestId: "journaled-turn", text: "fixture", dispatchJournal: journal });
      expect(order).toEqual(["received", "runtime.startTurn"]);
      // Other outbound traffic never counts as the prompt.
      created.onAcpMessage?.("outbound", { jsonrpc: "2.0", id: 7, method: "session/set_config_option", params: {} });
      created.onAcpMessage?.("outbound", { jsonrpc: "2.0", method: "session/cancel", params: {} });
      expect(journal.markDispatched).not.toHaveBeenCalled();
      created.onAcpMessage?.("outbound", { jsonrpc: "2.0", id: 8, method: "session/prompt", params: { sessionId: "backend-1" } });
      // Only the first prompt of the turn is journaled.
      created.onAcpMessage?.("outbound", { jsonrpc: "2.0", id: 9, method: "session/prompt", params: { sessionId: "backend-1" } });
      expect(order).toEqual(["received", "runtime.startTurn", "dispatched"]);
      pending.settle();
      await turn.result;
    } finally { await port.close({ reason: "fixture done" }); }
  });

  it("runs a turn unjournaled when its start cannot be journaled", async () => {
    const runtime = fakeRuntime();
    let created!: AcpRuntimeOptions;
    const port = await openQualifiedAcpxRuntime(openOptions(fakeCommand()), { createRegistry: () => registry(), createStore: () => store(),
      createRuntime: value => { created = value; return runtime; } });
    const pending = pendingExtensionTurn("unjournaled-start");
    vi.mocked(runtime.startTurn).mockImplementation(() => pending.turn);
    const markDispatched = vi.fn();
    try {
      const turn = port.startTurn({ requestId: "unjournaled-start", text: "fixture",
        dispatchJournal: { markReceived: () => false, markDispatched } });
      created.onAcpMessage?.("outbound", { jsonrpc: "2.0", id: 1, method: "session/prompt", params: {} });
      expect(markDispatched).not.toHaveBeenCalled();
      pending.settle();
      await turn.result;
    } finally { await port.close({ reason: "fixture done" }); }
  });

  it("aborts the prompt write when its dispatch cannot be journaled", async () => {
    const runtime = fakeRuntime();
    let created!: AcpRuntimeOptions;
    const port = await openQualifiedAcpxRuntime(openOptions(fakeCommand()), { createRegistry: () => registry(), createStore: () => store(),
      createRuntime: value => { created = value; return runtime; } });
    const pending = pendingExtensionTurn("unjournaled-turn");
    vi.mocked(runtime.startTurn).mockImplementation(() => pending.turn);
    try {
      const turn = port.startTurn({ requestId: "unjournaled-turn", text: "fixture", dispatchJournal: {
        markReceived: () => true,
        markDispatched: () => { throw new Error("ENOSPC: journal write failed"); },
      } });
      // ACPX 0.22 ignores observer errors, so the failure surfaces from the
      // turn's assertActive, which ACPX calls next, before it writes the bytes.
      expect(() => created.onAcpMessage?.("outbound", { jsonrpc: "2.0", id: 1, method: "session/prompt", params: {} })).not.toThrow();
      const assertActive = vi.mocked(runtime.startTurn).mock.calls.at(-1)![0].assertActive!;
      expect(assertActive).toThrow("ENOSPC: journal write failed");
      pending.settle();
      await turn.result;
    } finally { await port.close({ reason: "fixture done" }); }
  });

  it.each(["cancel", "closeStream"] as const)("retains the bound Grok usage response during %s until the prompt settles", async (stop) => {
    const runtime = fakeRuntime();
    const durableRecord = { acpxRecordId: "record-1", acpSessionId: "backend-1", agentSessionId: "agent-1", lastRequestId: "previous" };
    const durableStore: AcpSessionStore = { load: vi.fn(async () => structuredClone(durableRecord) as never), save: vi.fn() };
    let created!: AcpRuntimeOptions;
    let settle!: (value: { status: "completed" }) => void;
    const result = new Promise<{ status: "completed" }>(resolve => { settle = resolve; });
    const options = openOptions(fakeCommand());
    options.profile = { ...options.profile, agent: "grok" };
    const port = await openQualifiedAcpxRuntime(options, { createRegistry: () => registry(), createStore: () => durableStore,
      createRuntime: value => { created = value; return runtime; } });
    vi.mocked(runtime.startTurn).mockImplementation(input => {
      durableRecord.lastRequestId = input.requestId;
      created.onAcpMessage?.("outbound", { jsonrpc: "2.0", id: 1, method: "session/prompt", params: { sessionId: "backend-1" } });
      return { requestId: input.requestId, promptStarted: Promise.resolve(), events: (async function* () {})(), result,
        cancel: async () => undefined, closeStream: async () => undefined };
    });
    try {
      const before = await port.getStatus();
      const turn = port.startTurn({ requestId: "runner-cancelled", text: "fixture" });
      await turn[stop]({ reason: "fixture stopped" });
      created.onAcpMessage?.("outbound", { jsonrpc: "2.0", id: 2, method: "session/prompt", params: { sessionId: "backend-1" } });
      created.onAcpMessage?.("inbound", { jsonrpc: "2.0", id: 1, result: { _meta: {
        sessionId: "backend-1", promptId: "prompt-1", requestId: "prompt-1",
        usage: { inputTokens: 50, outputTokens: 5, totalTokens: 55, cachedReadTokens: 20, cacheCreationTokens: 0,
          reasoningTokens: 2, modelCalls: 1, costUsdTicks: 10000000 },
      } } });
      settle({ status: "completed" });
      await turn.result;
      const after = await port.getStatus();
      expect(persistedAcpxTurnUsage(before, after, "runner-cancelled")).toMatchObject({
        cost: { amount: 0.001, currency: "USD", basis: "turn" },
        breakdown: { inputTokens: 30, outputTokens: 5, cachedReadTokens: 20, thoughtTokens: 0 },
      });
      created.onAcpMessage?.("inbound", { jsonrpc: "2.0", id: 1, error: { code: -32603, message: "late conflicting response" } });
      expect(await port.getStatus()).toEqual(after);
    } finally { settle({ status: "completed" }); await port.close({ reason: "fixture done" }); }
  });

  it("reads verified status from durable state without draining live updates", async () => {
    const runtime = fakeRuntime();
    vi.mocked(runtime.getStatus!).mockReturnValue(new Promise(() => {}));
    const durableRecord = {
      acpxRecordId: "record-1",
      acpSessionId: "backend-1",
      agentSessionId: "agent-1",
      lastRequestId: "run:turn-1",
      request_token_usage: { prompt: { input_tokens: 12, output_tokens: 30 } },
      cumulative_cost: { amount: 0.1, currency: "USD" },
      messages: [{ User: { id: "prompt", content: [] } }],
      acpx: {
        current_model_id: "gpt-5.6-sol",
        available_models: ["gpt-5.6-sol"],
      },
    } as never;
    const durableStore: AcpSessionStore = {
      load: vi.fn(async () => structuredClone(durableRecord)),
      save: vi.fn(),
    };
    const port = await openQualifiedAcpxRuntime(openOptions(fakeCommand()), {
      createRegistry: () => registry(),
      createStore: () => durableStore,
      createRuntime: () => runtime,
    });

    expect(await port.getStatus()).toMatchObject({
      acpxRecordId: "record-1",
      backendSessionId: "backend-1",
      agentSessionId: "agent-1",
      lastRequestId: "run:turn-1",
      requestTokenUsage: { prompt: { input_tokens: 12, output_tokens: 30 } },
      usageCost: { amount: 0.1, currency: "USD" },
      promptMessageIds: ["prompt"],
      models: {
        currentModelId: "gpt-5.6-sol",
        availableModelIds: ["gpt-5.6-sol"],
      },
    });
    expect(durableStore.load).toHaveBeenCalledWith("record-1");
    expect(runtime.getStatus).not.toHaveBeenCalled();
    await port.setModel?.("gpt-5.6-sol");
    expect(runtime.setConfigOption).toHaveBeenCalledWith({
      handle: HANDLE,
      key: "model",
      value: "gpt-5.6-sol",
    });
    await port.close({ reason: "test complete" });
    expect(runtime.close).toHaveBeenCalledWith({
      handle: HANDLE,
      reason: "test complete",
      discardPersistentState: false,
    });
  });

  it("never overlaps a retained protocol close that has not settled", async () => {
    vi.useFakeTimers();
    try {
      const runtime = fakeRuntime();
      const runtimeClose = new Promise<void>(() => {});
      vi.mocked(runtime.close)
        .mockReturnValueOnce(runtimeClose)
        .mockResolvedValueOnce(undefined);
      const child = fakeChild();
      const command = fakeCommand();
      vi.mocked(command.spawn).mockReturnValue(child);
      const port = await openQualifiedAcpxRuntime(openOptions(command), {
        createRegistry: () => registry(),
        createStore: () => store(),
        awaitProviderOwnership: providerOwnershipEstablished,
        awaitProviderExit: providerOwnershipEstablished,
        createRuntime: (options) => {
          return runtimeWithProvider(runtime, options);
        },
      });

      const firstClose = expect(
        port.close({ reason: "runtime close stalled" }),
      ).rejects.toThrow("ACPX runtime and provider cleanup failed");
      await Promise.resolve();
      expect(runtime.close).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(child.kill).toHaveBeenCalledWith("SIGTERM");
      await firstClose;

      // Repeated callers inherit the same bounded observation. A permanently
      // pending exact close remains the sole protocol attempt for this handle.
      expect(runtime.close).toHaveBeenCalledOnce();
      const secondClose = expect(
        port.close({ reason: "idempotent terminal close" }),
      ).rejects.toThrow("ACPX runtime and provider cleanup failed");
      await vi.advanceTimersByTimeAsync(2_000);
      await secondClose;
      expect(runtime.close).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("allows a fresh close after a retained attempt rejects late", async () => {
    vi.useFakeTimers();
    try {
      const runtime = fakeRuntime();
      let rejectRuntimeClose!: (error: unknown) => void;
      const runtimeClose = new Promise<void>((_resolve, reject) => {
        rejectRuntimeClose = reject;
      });
      vi.mocked(runtime.close)
        .mockReturnValueOnce(runtimeClose)
        .mockResolvedValueOnce(undefined);
      const child = fakeChild();
      const command = fakeCommand();
      vi.mocked(command.spawn).mockReturnValue(child);
      const port = await openQualifiedAcpxRuntime(openOptions(command), {
        createRegistry: () => registry(),
        createStore: () => store(),
        awaitProviderOwnership: providerOwnershipEstablished,
        awaitProviderExit: providerOwnershipEstablished,
        createRuntime: (options) => {
          return runtimeWithProvider(runtime, options);
        },
      });

      const firstClose = expect(
        port.close({ reason: "runtime close stalled" }),
      ).rejects.toThrow("ACPX runtime and provider cleanup failed");
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(2_000);
      await firstClose;
      expect(child.kill).toHaveBeenCalledWith("SIGTERM");

      const protocolFailure = new Error("late protocol close failure");
      rejectRuntimeClose(protocolFailure);
      // The late-settlement observer schedules reconciliation asynchronously.
      // Wait for that fresh attempt instead of racing another caller against
      // the already-settled retained failure.
      await vi.waitFor(() => expect(runtime.close).toHaveBeenCalledTimes(2));
      await expect(
        port.close({ reason: "retry after retained failure" }),
      ).resolves.toBeUndefined();
      expect(runtime.close).toHaveBeenLastCalledWith({
        handle: HANDLE,
        reason: "ACPX late protocol cleanup reconciliation 1",
        discardPersistentState: false,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("reconciles a retained close only after its late failure settles", async () => {
    vi.useFakeTimers();
    try {
      const runtime = fakeRuntime();
      let rejectFirstClose!: (error: unknown) => void;
      const firstRuntimeClose = new Promise<void>((_resolve, reject) => {
        rejectFirstClose = reject;
      });
      vi.mocked(runtime.close)
        .mockReturnValueOnce(firstRuntimeClose)
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(undefined);
      const child = fakeChild();
      const command = fakeCommand();
      vi.mocked(command.spawn).mockReturnValue(child);
      const port = await openQualifiedAcpxRuntime(openOptions(command), {
        createRegistry: () => registry(),
        createStore: () => store(),
        awaitProviderOwnership: providerOwnershipEstablished,
        awaitProviderExit: providerOwnershipEstablished,
        createRuntime: (options) => {
          return runtimeWithProvider(runtime, options);
        },
      });

      const firstClose = expect(
        port.close({ reason: "first protocol close stalls" }),
      ).rejects.toThrow("ACPX runtime and provider cleanup failed");
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(2_000);
      await firstClose;

      const inheritedClose = expect(
        port.close({ reason: "observe pending protocol close" }),
      ).rejects.toThrow("ACPX runtime and provider cleanup failed");
      await vi.advanceTimersByTimeAsync(2_000);
      await inheritedClose;
      expect(runtime.close).toHaveBeenCalledOnce();

      rejectFirstClose(new Error("older protocol close failed late"));
      await vi.waitFor(() => expect(runtime.close).toHaveBeenCalledTimes(2));
      expect(runtime.close).toHaveBeenLastCalledWith({
        handle: HANDLE,
        reason: "ACPX late protocol cleanup reconciliation 1",
        discardPersistentState: false,
      });
      await expect(
        port.close({ reason: "observe reconciled cleanup" }),
      ).resolves.toBeUndefined();
      expect(runtime.close).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shares a pending close across concurrent callers before reconciliation", async () => {
    vi.useFakeTimers();
    try {
      const runtime = fakeRuntime();
      let rejectFirstClose!: (error: unknown) => void;
      const firstRuntimeClose = new Promise<void>((_resolve, reject) => {
        rejectFirstClose = reject;
      });
      let resolveFreshClose!: () => void;
      const freshRuntimeClose = new Promise<void>((resolve) => {
        resolveFreshClose = resolve;
      });
      vi.mocked(runtime.close)
        .mockReturnValueOnce(firstRuntimeClose)
        .mockReturnValueOnce(freshRuntimeClose)
        .mockResolvedValueOnce(undefined);
      const child = fakeChild();
      const command = fakeCommand();
      vi.mocked(command.spawn).mockReturnValue(child);
      const port = await openQualifiedAcpxRuntime(openOptions(command), {
        createRegistry: () => registry(),
        createStore: () => store(),
        awaitProviderOwnership: providerOwnershipEstablished,
        awaitProviderExit: providerOwnershipEstablished,
        createRuntime: (options) => {
          return runtimeWithProvider(runtime, options);
        },
      });

      const firstClose = expect(
        port.close({ reason: "first protocol close stalls" }),
      ).rejects.toThrow("ACPX runtime and provider cleanup failed");
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(2_000);
      await firstClose;

      const inheritedClose = expect(
        port.close({ reason: "observe pending protocol close" }),
      ).rejects.toThrow("ACPX runtime and provider cleanup failed");
      expect(runtime.close).toHaveBeenCalledOnce();
      rejectFirstClose(new Error("retained protocol close failed"));
      await inheritedClose;
      await vi.waitFor(() => expect(runtime.close).toHaveBeenCalledTimes(2));

      resolveFreshClose();
      await vi.advanceTimersByTimeAsync(0);
      expect(runtime.close).toHaveBeenCalledTimes(2);
      expect(runtime.close).toHaveBeenLastCalledWith({
        handle: HANDLE,
        reason: "ACPX late protocol cleanup reconciliation 1",
        discardPersistentState: false,
      });
      await expect(
        port.close({ reason: "observe reconciled cleanup" }),
      ).resolves.toBeUndefined();
      expect(runtime.close).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not let late settlements bypass the reconciliation retry bound", async () => {
    vi.useFakeTimers();
    try {
      const runtime = fakeRuntime();
      let rejectInitialClose!: (error: unknown) => void;
      const initialClose = new Promise<void>((_resolve, reject) => {
        rejectInitialClose = reject;
      });
      vi.mocked(runtime.close)
        .mockReturnValueOnce(initialClose)
        .mockRejectedValueOnce(new Error("reconciliation 1 failed"))
        .mockRejectedValueOnce(new Error("reconciliation 2 failed"))
        .mockRejectedValueOnce(new Error("reconciliation 3 failed"));
      const port = await openQualifiedAcpxRuntime(openOptions(fakeCommand()), {
        createRegistry: () => registry(),
        createStore: () => store(),
        createRuntime: () => runtime,
      });

      const firstClose = expect(
        port.close({ reason: "first protocol close stalls" }),
      ).rejects.toThrow("ACPX runtime and provider cleanup failed");
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(2_000);
      await firstClose;
      rejectInitialClose(new Error("initial protocol close failed late"));
      await vi.waitFor(() => expect(runtime.close).toHaveBeenCalledTimes(4));
      await vi.advanceTimersByTimeAsync(0);
      expect(runtime.close).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps timed-out reconciliation failures in their originating budget", async () => {
    vi.useFakeTimers();
    try {
      const runtime = fakeRuntime();
      let rejectInitialClose!: (error: unknown) => void;
      const initialClose = new Promise<void>((_resolve, reject) => {
        rejectInitialClose = reject;
      });
      const reconciliationRejectors: Array<(error: unknown) => void> = [];
      const reconciliationAttempts = Array.from(
        { length: 3 },
        () =>
          new Promise<void>((_resolve, reject) => {
            reconciliationRejectors.push(reject);
          }),
      );
      vi.mocked(runtime.close)
        .mockReturnValueOnce(initialClose)
        .mockReturnValueOnce(reconciliationAttempts[0]!)
        .mockReturnValueOnce(reconciliationAttempts[1]!)
        .mockReturnValueOnce(reconciliationAttempts[2]!)
        .mockResolvedValueOnce(undefined);
      const port = await openQualifiedAcpxRuntime(openOptions(fakeCommand()), {
        createRegistry: () => registry(),
        createStore: () => store(),
        createRuntime: () => runtime,
        runtimeCloseTimeoutMs: 1,
      });

      const firstClose = expect(
        port.close({ reason: "external protocol close stalls" }),
      ).rejects.toThrow("ACPX runtime and provider cleanup failed");
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(1);
      await firstClose;
      rejectInitialClose(new Error("external close failed late"));

      for (let index = 0; index < reconciliationRejectors.length; index += 1) {
        await vi.waitFor(() =>
          expect(runtime.close).toHaveBeenCalledTimes(index + 2),
        );
        expect(runtime.close).toHaveBeenLastCalledWith({
          handle: HANDLE,
          reason: `ACPX late protocol cleanup reconciliation ${index + 1}`,
          discardPersistentState: false,
        });
        const overlappingExternalClose =
          index === 0
            ? expect(
                port.close({
                  reason: "external observer of reconciliation",
                }),
              ).rejects.toThrow("ACPX runtime and provider cleanup failed")
            : null;
        // The external observer coalesces onto reconciliation attempt one. It
        // must not relabel that immutable attempt as an external generation.
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(1);
        if (overlappingExternalClose) await overlappingExternalClose;
        reconciliationRejectors[index]!(
          new Error(`reconciliation ${index + 1} failed late`),
        );
      }

      await vi.advanceTimersByTimeAsync(0);
      await Promise.resolve();
      expect(runtime.close).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("renews one budget when an external close joins the final reconciliation", async () => {
    vi.useFakeTimers();
    try {
      const runtime = fakeRuntime();
      let rejectInitialClose!: (error: unknown) => void;
      const initialClose = new Promise<void>((_resolve, reject) => {
        rejectInitialClose = reject;
      });
      let rejectFinalReconciliation!: (error: unknown) => void;
      const finalReconciliation = new Promise<void>((_resolve, reject) => {
        rejectFinalReconciliation = reject;
      });
      vi.mocked(runtime.close)
        .mockReturnValueOnce(initialClose)
        .mockRejectedValueOnce(new Error("reconciliation 1 failed"))
        .mockRejectedValueOnce(new Error("reconciliation 2 failed"))
        .mockReturnValueOnce(finalReconciliation)
        .mockResolvedValueOnce(undefined);
      const port = await openQualifiedAcpxRuntime(openOptions(fakeCommand()), {
        createRegistry: () => registry(),
        createStore: () => store(),
        createRuntime: () => runtime,
        runtimeCloseTimeoutMs: 1,
      });

      const initialObserver = expect(
        port.close({ reason: "external protocol close stalls" }),
      ).rejects.toThrow("ACPX runtime and provider cleanup failed");
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(1);
      await initialObserver;
      rejectInitialClose(new Error("external close failed late"));
      await vi.waitFor(() => expect(runtime.close).toHaveBeenCalledTimes(4));

      const finalObserver = expect(
        port.close({ reason: "external observer of final reconciliation" }),
      ).rejects.toThrow("ACPX runtime and provider cleanup failed");
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(1);
      await finalObserver;
      expect(runtime.close).toHaveBeenCalledTimes(4);

      rejectFinalReconciliation(new Error("final reconciliation failed late"));
      await vi.waitFor(() => expect(runtime.close).toHaveBeenCalledTimes(5));
      expect(runtime.close).toHaveBeenLastCalledWith({
        handle: HANDLE,
        reason: "ACPX late protocol cleanup reconciliation 1",
        discardPersistentState: false,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(runtime.close).toHaveBeenCalledTimes(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it("batches coalesced external closes when the final reconciliation fails", async () => {
    vi.useFakeTimers();
    try {
      const runtime = fakeRuntime();
      let rejectInitialClose!: (error: unknown) => void;
      const initialClose = new Promise<void>((_resolve, reject) => {
        rejectInitialClose = reject;
      });
      let rejectFinalReconciliation!: (error: unknown) => void;
      const finalReconciliation = new Promise<void>((_resolve, reject) => {
        rejectFinalReconciliation = reject;
      });
      vi.mocked(runtime.close)
        .mockReturnValueOnce(initialClose)
        .mockRejectedValueOnce(new Error("reconciliation 1 failed"))
        .mockRejectedValueOnce(new Error("reconciliation 2 failed"))
        .mockReturnValueOnce(finalReconciliation)
        .mockRejectedValueOnce(new Error("renewed reconciliation 1 failed"))
        .mockRejectedValueOnce(new Error("renewed reconciliation 2 failed"))
        .mockRejectedValueOnce(new Error("renewed reconciliation 3 failed"));
      const port = await openQualifiedAcpxRuntime(openOptions(fakeCommand()), {
        createRegistry: () => registry(),
        createStore: () => store(),
        createRuntime: () => runtime,
        runtimeCloseTimeoutMs: 1,
      });

      const initialObserver = expect(
        port.close({ reason: "external protocol close stalls" }),
      ).rejects.toThrow("ACPX runtime and provider cleanup failed");
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(1);
      await initialObserver;
      rejectInitialClose(new Error("external close failed late"));
      await vi.waitFor(() => expect(runtime.close).toHaveBeenCalledTimes(4));

      const coalescedObservers = ["first", "second", "third"].map((label) =>
        expect(
          port.close({ reason: `${label} external observer` }),
        ).rejects.toThrow("ACPX runtime and provider cleanup failed"),
      );
      rejectFinalReconciliation(
        new Error("final reconciliation failed with joined observers"),
      );
      expect(runtime.close).toHaveBeenCalledTimes(4);
      await Promise.all(coalescedObservers);
      await vi.waitFor(() => expect(runtime.close).toHaveBeenCalledTimes(7));
      expect(
        vi
          .mocked(runtime.close)
          .mock.calls.slice(4)
          .map(([input]) => input.reason),
      ).toEqual([
        "ACPX late protocol cleanup reconciliation 1",
        "ACPX late protocol cleanup reconciliation 2",
        "ACPX late protocol cleanup reconciliation 3",
      ]);
      await vi.advanceTimersByTimeAsync(0);
      await Promise.resolve();
      expect(runtime.close).toHaveBeenCalledTimes(7);
    } finally {
      vi.useRealTimers();
    }
  });

  it("consumes an external intent when a timed-out final reconciliation succeeds late", async () => {
    vi.useFakeTimers();
    try {
      const runtime = fakeRuntime();
      let rejectInitialClose!: (error: unknown) => void;
      const initialClose = new Promise<void>((_resolve, reject) => {
        rejectInitialClose = reject;
      });
      let resolveFinalReconciliation!: () => void;
      const finalReconciliation = new Promise<void>((resolve) => {
        resolveFinalReconciliation = resolve;
      });
      vi.mocked(runtime.close)
        .mockReturnValueOnce(initialClose)
        .mockRejectedValueOnce(new Error("reconciliation 1 failed"))
        .mockRejectedValueOnce(new Error("reconciliation 2 failed"))
        .mockReturnValueOnce(finalReconciliation);
      const port = await openQualifiedAcpxRuntime(openOptions(fakeCommand()), {
        createRegistry: () => registry(),
        createStore: () => store(),
        createRuntime: () => runtime,
        runtimeCloseTimeoutMs: 1,
      });

      const initialObserver = expect(
        port.close({ reason: "external protocol close stalls" }),
      ).rejects.toThrow("ACPX runtime and provider cleanup failed");
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(1);
      await initialObserver;
      rejectInitialClose(new Error("external close failed late"));
      await vi.waitFor(() => expect(runtime.close).toHaveBeenCalledTimes(4));

      const finalObserver = expect(
        port.close({
          reason: "external observer of successful reconciliation",
        }),
      ).rejects.toThrow("ACPX runtime and provider cleanup failed");
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(1);
      await finalObserver;
      expect(runtime.close).toHaveBeenCalledTimes(4);

      resolveFinalReconciliation();
      await vi.advanceTimersByTimeAsync(0);
      await Promise.resolve();
      expect(runtime.close).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("renews an external intent when bounded protocol success cannot terminate the provider", async () => {
    vi.useFakeTimers();
    try {
      const runtime = fakeRuntime();
      let rejectInitialClose!: (error: unknown) => void;
      const initialClose = new Promise<void>((_resolve, reject) => {
        rejectInitialClose = reject;
      });
      let resolveFinalReconciliation!: () => void;
      const finalReconciliation = new Promise<void>((resolve) => {
        resolveFinalReconciliation = resolve;
      });
      let resolveFinalReconciliationStarted!: () => void;
      const finalReconciliationStarted = new Promise<void>((resolve) => {
        resolveFinalReconciliationStarted = resolve;
      });
      let resolveRenewedReconciliation!: () => void;
      const renewedReconciliation = new Promise<void>((resolve) => {
        resolveRenewedReconciliation = resolve;
      });
      let resolveRenewedReconciliationStarted!: () => void;
      const renewedReconciliationStarted = new Promise<void>((resolve) => {
        resolveRenewedReconciliationStarted = resolve;
      });
      vi.mocked(runtime.close)
        .mockReturnValueOnce(initialClose)
        .mockRejectedValueOnce(new Error("reconciliation 1 failed"))
        .mockRejectedValueOnce(new Error("reconciliation 2 failed"))
        .mockImplementationOnce(() => {
          resolveFinalReconciliationStarted();
          return finalReconciliation;
        })
        .mockImplementationOnce(() => {
          resolveRenewedReconciliationStarted();
          return renewedReconciliation;
        });
      const child = failingSignalChild();
      const command = fakeCommand();
      vi.mocked(command.spawn).mockReturnValue(child.child);
      const port = await openQualifiedAcpxRuntime(openOptions(command), {
        createRegistry: () => registry(),
        createStore: () => store(),
        awaitProviderOwnership: providerOwnershipEstablished,
        awaitProviderExit: providerOwnershipEstablished,
        createRuntime: (options) => {
          return runtimeWithProvider(runtime, options);
        },
        runtimeCloseTimeoutMs: 1,
      });

      const initialObserver = expect(
        port.close({ reason: "external protocol close stalls" }),
      ).rejects.toThrow("ACPX runtime and provider cleanup failed");
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(1);
      await initialObserver;
      rejectInitialClose(new Error("external close failed late"));
      await finalReconciliationStarted;
      expect(runtime.close).toHaveBeenCalledTimes(4);

      const finalObserver = expect(
        port.close({ reason: "external observer of failed process cleanup" }),
      ).rejects.toThrow("ACPX runtime and provider cleanup failed");
      resolveFinalReconciliation();
      await finalObserver;
      await renewedReconciliationStarted;
      expect(runtime.close).toHaveBeenCalledTimes(5);
      expect(runtime.close).toHaveBeenLastCalledWith({
        handle: HANDLE,
        reason: "ACPX late protocol cleanup reconciliation 1",
        discardPersistentState: false,
      });
      child.child.signalCode = "SIGKILL";
      child.child.emit("exit", null, "SIGKILL");
      resolveRenewedReconciliation();
      await vi.advanceTimersByTimeAsync(0);
      await Promise.resolve();
      expect(runtime.close).toHaveBeenCalledTimes(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it("renews an external intent when late protocol success follows process cleanup failure", async () => {
    vi.useFakeTimers();
    try {
      const runtime = fakeRuntime();
      let rejectInitialClose!: (error: unknown) => void;
      const initialClose = new Promise<void>((_resolve, reject) => {
        rejectInitialClose = reject;
      });
      let resolveFinalReconciliation!: () => void;
      const finalReconciliation = new Promise<void>((resolve) => {
        resolveFinalReconciliation = resolve;
      });
      let resolveFinalReconciliationStarted!: () => void;
      const finalReconciliationStarted = new Promise<void>((resolve) => {
        resolveFinalReconciliationStarted = resolve;
      });
      let resolveRenewedReconciliationStarted!: () => void;
      const renewedReconciliationStarted = new Promise<void>((resolve) => {
        resolveRenewedReconciliationStarted = resolve;
      });
      vi.mocked(runtime.close)
        .mockReturnValueOnce(initialClose)
        .mockRejectedValueOnce(new Error("reconciliation 1 failed"))
        .mockRejectedValueOnce(new Error("reconciliation 2 failed"))
        .mockImplementationOnce(() => {
          resolveFinalReconciliationStarted();
          return finalReconciliation;
        })
        .mockImplementationOnce(() => {
          resolveRenewedReconciliationStarted();
          return Promise.resolve();
        });
      const child = failingSignalChild();
      const command = fakeCommand();
      vi.mocked(command.spawn).mockReturnValue(child.child);
      const port = await openQualifiedAcpxRuntime(openOptions(command), {
        createRegistry: () => registry(),
        createStore: () => store(),
        awaitProviderOwnership: providerOwnershipEstablished,
        awaitProviderExit: providerOwnershipEstablished,
        createRuntime: (options) => {
          return runtimeWithProvider(runtime, options);
        },
        runtimeCloseTimeoutMs: 1,
      });

      const initialObserver = expect(
        port.close({ reason: "external protocol close stalls" }),
      ).rejects.toThrow("ACPX runtime and provider cleanup failed");
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(1);
      await initialObserver;
      rejectInitialClose(new Error("external close failed late"));
      await finalReconciliationStarted;
      expect(runtime.close).toHaveBeenCalledTimes(4);

      const finalObserver = expect(
        port.close({ reason: "external observer of failed process cleanup" }),
      ).rejects.toThrow("ACPX runtime and provider cleanup failed");
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(4_000);
      await finalObserver;
      expect(runtime.close).toHaveBeenCalledTimes(4);

      child.child.signalCode = "SIGKILL";
      child.child.emit("exit", null, "SIGKILL");
      resolveFinalReconciliation();
      await renewedReconciliationStarted;
      expect(runtime.close).toHaveBeenCalledTimes(5);
      expect(runtime.close).toHaveBeenLastCalledWith({
        handle: HANDLE,
        reason: "ACPX late protocol cleanup reconciliation 1",
        discardPersistentState: false,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(runtime.close).toHaveBeenCalledTimes(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shares one reconciliation budget across repeated bounded observers", async () => {
    vi.useFakeTimers();
    try {
      const runtime = fakeRuntime();
      let rejectRetainedClose!: (error: unknown) => void;
      const retainedClose = new Promise<void>((_resolve, reject) => {
        rejectRetainedClose = reject;
      });
      vi.mocked(runtime.close)
        .mockReturnValueOnce(retainedClose)
        .mockRejectedValueOnce(new Error("reconciliation 1 failed"))
        .mockRejectedValueOnce(new Error("reconciliation 2 failed"))
        .mockRejectedValueOnce(new Error("reconciliation 3 failed"));
      const port = await openQualifiedAcpxRuntime(openOptions(fakeCommand()), {
        createRegistry: () => registry(),
        createStore: () => store(),
        createRuntime: () => runtime,
        runtimeCloseTimeoutMs: 1,
      });

      for (const reason of [
        "first observer",
        "second observer",
        "third observer",
      ]) {
        const close = expect(port.close({ reason })).rejects.toThrow(
          "ACPX runtime and provider cleanup failed",
        );
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(1);
        await close;
      }
      expect(runtime.close).toHaveBeenCalledOnce();
      rejectRetainedClose(new Error("retained close failed late"));
      await vi.waitFor(() => expect(runtime.close).toHaveBeenCalledTimes(4));
      await vi.advanceTimersByTimeAsync(0);
      expect(runtime.close).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives each late failure generation a bounded reconciliation budget", async () => {
    vi.useFakeTimers();
    try {
      const runtime = fakeRuntime();
      let rejectInitialClose!: (error: unknown) => void;
      const initialClose = new Promise<void>((_resolve, reject) => {
        rejectInitialClose = reject;
      });
      let rejectNewerClose!: (error: unknown) => void;
      const newerClose = new Promise<void>((_resolve, reject) => {
        rejectNewerClose = reject;
      });
      vi.mocked(runtime.close)
        .mockReturnValueOnce(initialClose)
        .mockRejectedValueOnce(new Error("reconciliation 1 failed"))
        .mockRejectedValueOnce(new Error("reconciliation 2 failed"))
        .mockRejectedValueOnce(new Error("reconciliation 3 failed"))
        .mockReturnValueOnce(newerClose)
        .mockResolvedValueOnce(undefined);
      const port = await openQualifiedAcpxRuntime(openOptions(fakeCommand()), {
        createRegistry: () => registry(),
        createStore: () => store(),
        createRuntime: () => runtime,
        runtimeCloseTimeoutMs: 1,
      });

      const firstClose = expect(
        port.close({ reason: "first protocol close stalls" }),
      ).rejects.toThrow("ACPX runtime and provider cleanup failed");
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(1);
      await firstClose;
      rejectInitialClose(new Error("initial close failed late"));
      await vi.waitFor(() => expect(runtime.close).toHaveBeenCalledTimes(4));
      await vi.advanceTimersByTimeAsync(0);

      const secondClose = expect(
        port.close({ reason: "newer protocol close stalls" }),
      ).rejects.toThrow("ACPX runtime and provider cleanup failed");
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(1);
      await secondClose;
      expect(runtime.close).toHaveBeenCalledTimes(5);

      rejectNewerClose(new Error("newer close failed late"));
      await vi.waitFor(() => expect(runtime.close).toHaveBeenCalledTimes(6));
      expect(runtime.close).toHaveBeenLastCalledWith({
        handle: HANDLE,
        reason: "ACPX late protocol cleanup reconciliation 1",
        discardPersistentState: false,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("marks a retained protocol close terminal when it succeeds late", async () => {
    vi.useFakeTimers();
    try {
      const runtime = fakeRuntime();
      let resolveRetainedClose!: () => void;
      const retainedClose = new Promise<void>((resolve) => {
        resolveRetainedClose = resolve;
      });
      vi.mocked(runtime.close).mockReturnValueOnce(retainedClose);
      let finishPendingWork!: () => void;
      const pendingWork = new Promise<void>((resolve) => { finishPendingWork = resolve; });
      runtime.shutdown = vi.fn(() => pendingWork);
      const port = await openQualifiedAcpxRuntime(openOptions(fakeCommand()), {
        createRegistry: () => registry(),
        createStore: () => store(),
        createRuntime: () => runtime,
        runtimeCloseTimeoutMs: 1,
      });

      const close = expect(
        port.close({ reason: "protocol close stalls" }),
      ).rejects.toThrow("ACPX runtime and provider cleanup failed");
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(1);
      await close;
      expect(runtime.close).toHaveBeenCalledOnce();

      expect(runtime.shutdown).not.toHaveBeenCalled();

      resolveRetainedClose();
      await vi.advanceTimersByTimeAsync(0);
      expect(runtime.shutdown).toHaveBeenCalledOnce();
      finishPendingWork();
      await expect(
        port.close({ reason: "observe late success" }),
      ).resolves.toBeUndefined();
      expect(runtime.close).toHaveBeenCalledOnce();
      expect(runtime.shutdown).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not finish closing until the runtime's abandoned turn work has stopped writing state", async () => {
    const runtime = fakeRuntime();
    vi.mocked(runtime.close).mockResolvedValue(undefined);
    let finishPendingWork!: () => void;
    const pendingWork = new Promise<void>((resolve) => { finishPendingWork = resolve; });
    runtime.shutdown = vi.fn(() => pendingWork);
    const port = await openQualifiedAcpxRuntime(openOptions(fakeCommand()), {
      createRegistry: () => registry(),
      createStore: () => store(),
      createRuntime: () => runtime,
    });

    let closed = false;
    let rejoined = false;
    const close = port.close({ reason: "provider died mid-turn" }).then(() => { closed = true; });
    await vi.waitFor(() => expect(runtime.shutdown).toHaveBeenCalledOnce());
    const rejoin = port.close({ reason: "second caller" }).then(() => { rejoined = true; });
    await new Promise((resolve) => setImmediate(resolve));
    expect([closed, rejoined]).toEqual([false, false]);

    finishPendingWork();
    await Promise.all([close, rejoin]);
    expect(runtime.close).toHaveBeenCalledOnce();
    expect(runtime.shutdown).toHaveBeenCalledOnce();
  });

  it("reports a runtime shutdown failure after the session itself closed", async () => {
    const runtime = fakeRuntime();
    vi.mocked(runtime.close).mockResolvedValue(undefined);
    runtime.shutdown = vi.fn().mockRejectedValue(new Error("owned client close failed"));
    const port = await openQualifiedAcpxRuntime(openOptions(fakeCommand()), {
      createRegistry: () => registry(),
      createStore: () => store(),
      createRuntime: () => runtime,
    });

    await expect(port.close({ reason: "close" })).rejects.toThrow("ACPX runtime and provider cleanup failed");
    await expect(port.close({ reason: "repeat" })).rejects.toThrow("ACPX runtime and provider cleanup failed");
    expect(runtime.close).toHaveBeenCalledOnce();
    expect(runtime.shutdown).toHaveBeenCalledOnce();
  });

  it("retains cleanup after guardian exit until provider exit is proven", async () => {
    const runtime = fakeRuntime();
    const child = fakeChild();
    const command = fakeCommand();
    vi.mocked(command.spawn).mockReturnValue(child);
    let proveProviderExit!: () => void;
    const providerExit = new Promise<void>((resolve) => {
      proveProviderExit = resolve;
    });
    const port = await openQualifiedAcpxRuntime(openOptions(command), {
      createRegistry: () => registry(),
      createStore: () => store(),
      awaitProviderOwnership: providerOwnershipEstablished,
      awaitProviderExit: async () => await providerExit,
      createRuntime: (options) => runtimeWithProvider(runtime, options),
    });

    let settled = false;
    const closing = port.close({ reason: "guardian exited first" });
    void closing.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await vi.waitFor(() => expect(child.kill).toHaveBeenCalledWith("SIGTERM"));
    await Promise.resolve();

    expect(child.signalCode).toBe("SIGTERM");
    expect(settled).toBe(false);

    proveProviderExit();
    await expect(closing).resolves.toBeUndefined();
    expect(settled).toBe(true);
  });

  it("kills a TERM-resistant provider through its live guardian", async () => {
    vi.useFakeTimers();
    try {
      const runtime = fakeRuntime();
      const child = childThatExitsOnKill();
      const command = fakeCommand();
      vi.mocked(command.spawn).mockReturnValue(child);
      const port = await openQualifiedAcpxRuntime(openOptions(command), {
        createRegistry: () => registry(),
        createStore: () => store(),
        awaitProviderOwnership: providerOwnershipEstablished,
        awaitProviderExit: providerOwnershipEstablished,
        createRuntime: (options) => {
          return runtimeWithProvider(runtime, options);
        },
      });

      const closing = expect(
        port.close({ reason: "provider ignored shutdown" }),
      ).rejects.toMatchObject({
        errors: [
          expect.objectContaining({
            message: "ACPX provider did not exit after SIGTERM",
          }),
        ],
      });
      await vi.advanceTimersByTimeAsync(4_000);
      await closing;

      expect(child.kill).toHaveBeenNthCalledWith(1, "SIGTERM");
      expect(child.kill).toHaveBeenNthCalledWith(2, "SIGKILL");
      expect(child.kill).toHaveBeenCalledTimes(2);
      expect(child.signalCode).toBe("SIGKILL");
      // Cleanup never transfers a copied numeric PGID or releases local
      // ownership before the verified guardian's exit is observed.
      expect(child.unref).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("retains local ownership when guardian group exit cannot be confirmed", async () => {
    vi.useFakeTimers();
    try {
      const runtime = fakeRuntime();
      const child = stubbornChild();
      const command = fakeCommand();
      vi.mocked(command.spawn).mockReturnValue(child);
      const port = await openQualifiedAcpxRuntime(openOptions(command), {
        createRegistry: () => registry(),
        createStore: () => store(),
        awaitProviderOwnership: providerOwnershipEstablished,
        awaitProviderExit: providerOwnershipEstablished,
        createRuntime: (options) => {
          return runtimeWithProvider(runtime, options);
        },
      });

      const closing = expect(
        port.close({ reason: "provider group exit unconfirmed" }),
      ).rejects.toMatchObject({
        errors: expect.arrayContaining([
          expect.objectContaining({
            message: "ACPX provider did not exit after SIGKILL",
          }),
        ]),
      });
      await vi.advanceTimersByTimeAsync(4_000);
      await closing;

      expect(child.kill).toHaveBeenNthCalledWith(1, "SIGTERM");
      expect(child.kill).toHaveBeenNthCalledWith(2, "SIGKILL");
      expect(child.unref).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects Windows before runtime construction or provider spawn", async () => {
    const command = fakeCommand();
    const createRuntime = vi.fn(() => fakeRuntime());

    await expect(
      openQualifiedAcpxRuntime(openOptions(command), {
        platform: "win32",
        createRuntime,
      }),
    ).rejects.toThrow(
      "The production ACPX runtime is unavailable on Windows because verified provider launch requires atomic no-follow file opening",
    );

    expect(createRuntime).not.toHaveBeenCalled();
    expect(command.spawn).not.toHaveBeenCalled();
  });

  it.each([
    ["one fence", [42]],
    ["duplicate fences", [42, 42]],
    ["an invalid fence", [42, -1]],
  ])("rejects %s before runtime construction", async (_label, fences) => {
    const command = fakeCommand();
    const createRuntime = vi.fn(() => fakeRuntime());

    await expect(
      openQualifiedAcpxRuntime(
        {
          ...openOptions(command),
          credentialFenceFds: fences as unknown as readonly [number, number],
        },
        { createRuntime },
      ),
    ).rejects.toThrow(
      "The production ACPX runtime requires an inherited provider-lifetime fence",
    );

    expect(createRuntime).not.toHaveBeenCalled();
    expect(command.spawn).not.toHaveBeenCalled();
  });

  it("rejects a missing credential owner activation callback", async () => {
    const command = fakeCommand();
    const createRuntime = vi.fn(() => fakeRuntime());

    await expect(
      openQualifiedAcpxRuntime(
        {
          ...openOptions(command),
          activateCredentialFenceOwner: null,
        },
        { createRuntime },
      ),
    ).rejects.toThrow(
      "The production ACPX runtime requires an inherited provider-lifetime fence",
    );

    expect(createRuntime).not.toHaveBeenCalled();
    expect(command.spawn).not.toHaveBeenCalled();
  });

  it("rejects and independently cleans providers spawned during termination", async () => {
    vi.useFakeTimers();
    try {
      const runtime = fakeRuntime();
      const firstChild = childThatExitsOnKill();
      const lateChild = childThatExitsOnKill();
      const command = fakeCommand();
      vi.mocked(command.spawn)
        .mockReturnValueOnce(firstChild)
        .mockReturnValueOnce(lateChild);
      const retainedCleanups: Promise<void>[] = [];
      let runtimeOptions: AcpRuntimeOptions | undefined;
      const port = await openQualifiedAcpxRuntime(openOptions(command), {
        createRegistry: () => registry(),
        createStore: () => store(),
        awaitProviderOwnership: providerOwnershipEstablished,
        awaitProviderExit: providerOwnershipEstablished,
        retainCleanup: (cleanup) => retainedCleanups.push(cleanup),
        createRuntime: (options) => {
          runtimeOptions = options;
          return runtimeWithProvider(runtime, options);
        },
      });

      let settled = false;
      const closing = port.close({ reason: "join late provider" }).then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(firstChild.kill).toHaveBeenCalledWith("SIGTERM");
      await vi.advanceTimersByTimeAsync(1_500);
      expect(() =>
        runtimeOptions?.spawnAgent?.({
          command: "ignored",
          args: ["--stdio"],
          options: {},
        }),
      ).toThrow("provider spawned after cleanup was sealed");
      expect(lateChild.kill).toHaveBeenCalledWith("SIGKILL");
      expect(retainedCleanups).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(500);
      expect(firstChild.kill).toHaveBeenCalledWith("SIGKILL");
      await closing;
      await retainedCleanups[0];
      expect(settled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails a turn whose prompt response reports a typed AIR session failure", async () => {
    for (const status of ["completed", "cancelled"] as const) {
      const runtime = fakeRuntime();
      vi.mocked(runtime.startTurn).mockReturnValue({
        requestId: "turn-1",
        promptStarted: Promise.resolve(),
        events: { async *[Symbol.asyncIterator]() {} },
        result: Promise.resolve({ status, stopReason: "end_turn", _meta: { jetbrains: { air: { version: 1,
          sessionFailure: { severity: "error", category: "limit", title: "Usage limit", details: "Monthly allowance exhausted" } } } } }),
        cancel: vi.fn(),
        closeStream: vi.fn(),
      });
      const port = await openQualifiedAcpxRuntime(openOptions(fakeCommand()), {
        createRegistry: () => registry(), createStore: () => store(), createRuntime: () => runtime,
      });
      const onTerminalSessionFailure = vi.fn();
      const turn = port.startTurn({ text: "Complete the task.", requestId: "turn-1", onTerminalSessionFailure });
      await expect(turn.result).resolves.toEqual({ status: "failed", error: { message: "ACP agent reported a terminal limit failure.", code: "RUNTIME" } });
      expect(onTerminalSessionFailure).toHaveBeenCalledExactlyOnceWith({ category: "limit", title: "Usage limit", details: "Monthly allowance exhausted" });
      await port.close({ reason: "test complete" });
    }
  });

  it("keeps a completed turn when its response carries no typed failure", async () => {
    const runtime = fakeRuntime();
    vi.mocked(runtime.startTurn).mockReturnValue({
      requestId: "turn-1",
      promptStarted: Promise.resolve(),
      events: { async *[Symbol.asyncIterator]() {} },
      result: Promise.resolve({ status: "completed" as const, _meta: { jetbrains: { air: { version: 1, sessionFailure: { severity: "warning", category: "limit" } } } } }),
      cancel: vi.fn(),
      closeStream: vi.fn(),
    });
    const port = await openQualifiedAcpxRuntime(openOptions(fakeCommand()), {
      createRegistry: () => registry(), createStore: () => store(), createRuntime: () => runtime,
    });
    const onTerminalSessionFailure = vi.fn();
    await expect(port.startTurn({ text: "Complete the task.", requestId: "turn-1", onTerminalSessionFailure }).result).resolves.toMatchObject({ status: "completed" });
    expect(onTerminalSessionFailure).not.toHaveBeenCalled();
    await port.close({ reason: "test complete" });
  });

  it("maps prompt turns to the admitted ACPX handle", async () => {
    const runtime = fakeRuntime();
    const turn = {
      requestId: "turn-1",
      promptStarted: Promise.resolve(),
      events: { async *[Symbol.asyncIterator]() {} },
      result: Promise.resolve({ status: "completed" as const }),
      cancel: vi.fn(),
      closeStream: vi.fn(),
    };
    vi.mocked(runtime.startTurn).mockReturnValue(turn);
    const port = await openQualifiedAcpxRuntime(openOptions(fakeCommand()), {
      createRegistry: () => registry(),
      createStore: () => store(),
      createRuntime: () => runtime,
    });
    const signal = new AbortController().signal;
    const onElicitation = vi.fn();

    const admittedTurn = port.startTurn({
      text: "Complete the task.",
      requestId: "turn-1",
      signal,
      onElicitation,
    });
    expect(admittedTurn.requestId).toBe(turn.requestId);
    await expect(admittedTurn.promptStarted).resolves.toBeUndefined();
    await expect(admittedTurn.result).resolves.toEqual({ status: "completed" });
    expect(runtime.startTurn).toHaveBeenCalledWith({
      handle: HANDLE,
      text: "Complete the task.",
      mode: "prompt",
      requestId: "turn-1",
      signal: expect.any(AbortSignal),
      onElicitation: expect.any(Function),
      assertActive: expect.any(Function),
    });
    // ACPX receives a stock callback; the host callback also gets a receipt
    // that resolves once its response is handed back to ACPX.
    const stock = vi.mocked(runtime.startTurn).mock.calls[0]![0].onElicitation!;
    vi.mocked(onElicitation).mockImplementationOnce(async (_request, context) => {
      let delivered = false;
      void (context as { responseDelivery: Promise<void> }).responseDelivery.then(() => { delivered = true; });
      await Promise.resolve();
      expect(delivered).toBe(false);
      return { action: "cancel" };
    });
    await expect(stock({} as never, { requestId: 1, signal: new AbortController().signal })).resolves.toEqual({ action: "cancel" });
  });

  it("observes prompt admission rejection when the sidecar consumes only events and the result", async () => {
    const runtime = fakeRuntime();
    const failure = new Error("Recovered provider could not start the prompt");
    vi.mocked(runtime.startTurn).mockImplementation(() => ({
      requestId: "turn-recovered-failure",
      promptStarted: Promise.reject(failure),
      events: { async *[Symbol.asyncIterator]() { throw failure; } },
      result: Promise.reject(failure),
      cancel: vi.fn(),
      closeStream: vi.fn(),
    }));
    const port = await openQualifiedAcpxRuntime(openOptions(fakeCommand()), {
      createRegistry: () => registry(), createStore: () => store(), createRuntime: () => runtime,
    });
    const turn = port.startTurn({ text: "Resume", requestId: "turn-recovered-failure" });
    const eventDrain = (async () => { for await (const _event of turn.events) { /* drain */ } })();
    await expect(eventDrain).rejects.toBe(failure);
    // The sidecar does not await promptStarted. Leave it unconsumed across a
    // full event-loop turn so an unobserved derived rejection fails this test.
    await new Promise<void>((resolve) => setImmediate(resolve));
    // Observing internally must not replace failure with successful admission.
    await expect(turn.result).rejects.toBe(failure);
    await expect(turn.promptStarted).rejects.toBe(failure);
    await port.close({ reason: "test complete" });
  });

  it("verifies a lazy recovered provider spawned by model selection before returning", async () => {
    const runtime = fakeRuntime();
    const command = fakeCommand();
    vi.mocked(command.spawn).mockReturnValue(fakeChild());
    let runtimeOptions: AcpRuntimeOptions | undefined;
    let acknowledgeOwnership!: () => void;
    const ownership = new Promise<void>((resolve) => { acknowledgeOwnership = resolve; });
    vi.mocked(runtime.setConfigOption!).mockImplementation(async () => {
      await Promise.resolve();
      runtimeOptions?.spawnAgent?.({ command: "ignored", args: ["--stdio"], options: {} });
    });
    const port = await openQualifiedAcpxRuntime(openOptions(command), {
      createRegistry: () => registry(), createStore: () => store(),
      awaitProviderOwnership: () => ownership,
      awaitProviderExit: providerOwnershipEstablished,
      createRuntime: (options) => { runtimeOptions = options; return runtime; },
    });
    let admitted = false;
    const selection = port.setModel!("gpt-5.6-sol").then(() => { admitted = true; });
    void selection.catch(() => undefined);
    await vi.waitFor(() => expect(command.spawn).toHaveBeenCalledOnce());
    expect(admitted).toBe(false);
    acknowledgeOwnership();
    await selection;
    expect(admitted).toBe(true);
    expect(() => runtimeOptions?.spawnAgent?.({ command: "ignored", args: [], options: {} }))
      .toThrow("provider spawned after ownership admission was sealed");
    await port.close({ reason: "test complete" });
  });

  it("uses a fresh single-use command after a cold model control consumes its launch", async () => {
    const runtime = fakeRuntime();
    const freshCommand = () => {
      const command = fakeCommand();
      vi.mocked(command.spawn).mockReturnValueOnce(fakeChild()).mockImplementation(() => {
        throw new Error("Verified ACPX command lease is closed");
      });
      return command;
    };
    const first = freshCommand();
    const second = freshCommand();
    const openCommand = vi.fn(async () => second);
    const owner = createAcpxCommandLeaseOwner(first, openCommand);
    let runtimeOptions: AcpRuntimeOptions;
    vi.mocked(runtime.setConfigOption!).mockImplementation(async () => {
      runtimeOptions.spawnAgent!({ command: "ignored", args: [], options: {} });
    });
    vi.mocked(runtime.startTurn).mockImplementation(() => {
      runtimeOptions.spawnAgent!({ command: "ignored", args: [], options: {} });
      return {
        requestId: "cold-turn",
        promptStarted: Promise.resolve(),
        events: { async *[Symbol.asyncIterator]() {} },
        result: Promise.resolve({ status: "completed" }),
        cancel: vi.fn(),
        closeStream: vi.fn(),
      };
    });
    const port = await openQualifiedAcpxRuntime(
      {
        ...openOptions(owner.command),
        refreshConsumedCommand: owner.refreshConsumedCommand,
      },
      {
        createRegistry: () => registry(),
        createStore: () => store(),
        awaitProviderOwnership: providerOwnershipEstablished,
        awaitProviderExit: providerOwnershipEstablished,
        createRuntime: (options) => {
          runtimeOptions = options;
          return runtime;
        },
      },
    );
    await port.setModel!("gpt-5.6-sol");
    expect(openCommand).toHaveBeenCalledOnce();
    const turn = port.startTurn({ text: "Resume", requestId: "cold-turn" });
    await expect(turn.result).resolves.toMatchObject({ status: "completed" });
    expect(first.spawn).toHaveBeenCalledOnce();
    expect(second.spawn).toHaveBeenCalledOnce();
    await port.close({ reason: "test complete" });
    await owner.command.close();
  });

  it("admits a verified provider that starts with the first recovered turn", async () => {
    const runtime = fakeRuntime();
    const child = fakeChild();
    const command = fakeCommand();
    vi.mocked(command.spawn).mockReturnValue(child);
    let runtimeOptions: AcpRuntimeOptions | undefined;
    let resolvePromptStarted: (() => void) | undefined;
    const promptStarted = new Promise<void>((resolve) => {
      resolvePromptStarted = resolve;
    });
    const rawTurn = {
      requestId: "turn-recovered",
      promptStarted,
      events: { async *[Symbol.asyncIterator]() {} },
      result: new Promise<never>(() => undefined),
      cancel: vi.fn(),
      closeStream: vi.fn(),
    };
    vi.mocked(runtime.startTurn).mockImplementation(() => {
      queueMicrotask(() => {
        runtimeOptions?.spawnAgent?.({
          command: "ignored",
          args: ["--stdio"],
          options: {},
        });
        resolvePromptStarted?.();
      });
      return rawTurn;
    });
    const port = await openQualifiedAcpxRuntime(openOptions(command), {
      createRegistry: () => registry(),
      createStore: () => store(),
      awaitProviderOwnership: providerOwnershipEstablished,
      awaitProviderExit: providerOwnershipEstablished,
      createRuntime: (options) => {
        runtimeOptions = options;
        return runtime;
      },
    });

    const turn = port.startTurn({
      text: "Resume the task.",
      requestId: "turn-recovered",
    });
    await expect(turn.promptStarted).resolves.toBeUndefined();
    expect(command.spawn).toHaveBeenCalledTimes(1);
    expect(() =>
      runtimeOptions?.spawnAgent?.({
        command: "ignored",
        args: ["--stdio"],
        options: {},
      }),
    ).toThrow("provider spawned after ownership admission was sealed");
  });

  it("projects only ephemeral MCP bindings and applies fail-closed permissions", async () => {
    const runtime = fakeRuntime();
    let runtimeOptions: AcpRuntimeOptions | undefined;
    const port = await openQualifiedAcpxRuntime(
      {
        ...openOptions(fakeCommand()),
        permissionMode: "deny-all",
        mcpServers: [
          {
            name: "paperclip",
            url: "http://127.0.0.1:3210/mcp",
            bearerToken: "bridge-secret",
            runnerOwned: true,
          },
        ],
      },
      {
        createRegistry: () => registry(),
        createStore: () => store(),
        createRuntime: (options) => {
          runtimeOptions = options;
          return runtime;
        },
      },
    );

    expect(runtimeOptions?.mcpServers).toEqual([
      {
        type: "http",
        name: "paperclip",
        url: "http://127.0.0.1:3210/mcp",
        headers: [{ name: "Authorization", value: "Bearer bridge-secret" }],
      },
    ]);
    await expect(
      runtimeOptions?.onPermissionRequest?.(
        permissionRequest("session-1", "execute", { _meta: { is_mcp_tool_approval: true } }),
        { signal: new AbortController().signal },
      ),
    ).resolves.toEqual({ outcome: "reject_once" });
    await expect(
      runtimeOptions?.onPermissionRequest?.(
        permissionRequest("session-1", "execute"),
        { signal: new AbortController().signal },
      ),
    ).resolves.toEqual({ outcome: "reject_once" });
    expect(
      JSON.stringify(vi.mocked(runtime.ensureSession).mock.calls),
    ).not.toContain("bridge-secret");
    await port.close({ reason: "complete" });
  });

  it("rejects permissions that require an unavailable coordinator", async () => {
    const runtime = fakeRuntime();
    let runtimeOptions: AcpRuntimeOptions | undefined;
    const port = await openQualifiedAcpxRuntime(openOptions(fakeCommand()), {
      createRegistry: () => registry(),
      createStore: () => store(),
      createRuntime: (options) => {
        runtimeOptions = options;
        return runtime;
      },
    });

    await expect(
      runtimeOptions?.onPermissionRequest?.(
        permissionRequest("session-1", "edit"),
        { signal: new AbortController().signal },
      ),
    ).resolves.toEqual({ outcome: "reject_once" });
    await port.close({ reason: "complete" });
  });

  it.each([
    ["codex", "gpt-5.6-sol", "approve-all", { outcome: "allow_once" }],
    ["codex", "gpt-5.6-sol", "approve-reads", { outcome: "reject_once" }],
    ["codex", "gpt-5.6-sol", "deny-all", { outcome: "reject_once" }],
    ["claude", "claude-sonnet-5", "approve-all", { outcome: "allow_once" }],
    ["claude", "claude-sonnet-5", "approve-reads", { outcome: "reject_once" }],
    ["claude", "claude-sonnet-5", "approve-paperclip", { outcome: "reject_once" }],
    ["claude", "claude-sonnet-5", "deny-all", { outcome: "reject_once" }],
  ] as const)(
    "applies the %s/%s ACPX profile's %s mode without an implicit prompt bridge",
    async (agent, model, permissionMode, expected) => {
      const runtime = fakeRuntime();
      let runtimeOptions: AcpRuntimeOptions | undefined;
      const options = openOptions(fakeCommand());
      options.profile = resolveQualifiedAcpxProfile(agent, model);
      options.permissionMode = permissionMode;
      const port = await openQualifiedAcpxRuntime(options, {
        createRegistry: () => registry(),
        createStore: () => store(),
        createRuntime: (createdOptions) => {
          runtimeOptions = createdOptions;
          return runtime;
        },
      });

      expect(runtimeOptions?.nonInteractivePermissions).toBe("fail");
      await expect(
        runtimeOptions?.onPermissionRequest?.(
          permissionRequest("backend-1", "edit"),
          { signal: new AbortController().signal },
        ),
      ).resolves.toEqual(expected);
      await port.close({ reason: "permission policy verified" });
    },
  );

  it("uses the real ACP session when no second agent identity is advertised", async () => {
    const runtime = fakeRuntime({ ...HANDLE, agentSessionId: undefined });
    const durableStore: AcpSessionStore = {
      load: vi.fn(async () =>
        structuredClone({
          acpxRecordId: "record-1",
          acpSessionId: "backend-1",
          acpx: { current_model_id: "gpt-5.6-sol" },
        } as never),
      ),
      save: vi.fn(),
    };
    const port = await openQualifiedAcpxRuntime(openOptions(fakeCommand()), {
      createRegistry: () => registry(),
      createStore: () => durableStore,
      createRuntime: () => runtime,
    });

    await expect(port.identity()).resolves.toEqual({
      acpxRecordId: "record-1",
      backendSessionId: "backend-1",
      agentSessionId: "backend-1",
    });
    await expect(port.getStatus()).resolves.toMatchObject({
      backendSessionId: "backend-1",
      agentSessionId: "backend-1",
      models: { currentModelId: "gpt-5.6-sol" },
    });
    expect(runtime.close).not.toHaveBeenCalled();
  });

  it("bounds invalid-identity cleanup before terminating the provider", async () => {
    vi.useFakeTimers();
    try {
      const runtime = fakeRuntime({
        ...HANDLE,
        backendSessionId: undefined,
        agentSessionId: undefined,
      });
      vi.mocked(runtime.close).mockImplementation(
        () => new Promise<void>(() => undefined),
      );
      const child = fakeChild();
      const command = fakeCommand();
      vi.mocked(command.spawn).mockReturnValue(child);
      const opening = openQualifiedAcpxRuntime(openOptions(command), {
        createRegistry: () => registry(),
        createStore: () => store(),
        awaitProviderExit: providerOwnershipEstablished,
        createRuntime: (options) => ({
          ...runtime,
          ensureSession: vi.fn(async () => {
            options.spawnAgent?.({
              command: "ignored",
              args: ["--stdio"],
              options: {},
            });
            return {
              ...HANDLE,
              backendSessionId: undefined,
              agentSessionId: undefined,
            };
          }),
        }),
      });
      const rejected = expect(opening).rejects.toThrow(
        "identity validation and cleanup failed",
      );

      await vi.advanceTimersByTimeAsync(2_000);
      await rejected;
      expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { agent: "claude" as const, admitted: true },
    { agent: "codex" as const, admitted: false },
  ])("bounds a 45 s cold $agent session handshake by the agent's admission budget", async ({ agent, admitted }) => {
    expect(acpxSessionHandshakeTimeoutMs(agent)).toBe(admitted ? 60_000 : 30_000);
    // Pi shares Claude's budget; its admission needs Pi-only options, so only the bound is checked here.
    expect(acpxSessionHandshakeTimeoutMs("pi")).toBe(60_000);
    vi.useFakeTimers();
    try {
      const child = fakeChild();
      const command = fakeCommand();
      vi.mocked(command.spawn).mockReturnValue(child);
      const runtime = fakeRuntime();
      const options = openOptions(command);
      const opening = openQualifiedAcpxRuntime({ ...options, profile: { ...options.profile, agent } }, {
        createRegistry: () => registry(),
        createStore: () => store(),
        awaitProviderOwnership: providerOwnershipEstablished,
        awaitProviderExit: providerOwnershipEstablished,
        createRuntime: (runtimeOptions) => {
          vi.mocked(runtime.ensureSession).mockImplementation(async () => {
            runtimeOptions.spawnAgent?.({ command: "ignored", args: ["--stdio"], options: {} });
            await new Promise((resolve) => setTimeout(resolve, 45_000));
            return HANDLE;
          });
          return runtime;
        },
      });
      const settled = opening.then(() => "admitted", (error: unknown) => error instanceof Error ? error.message : String(error));
      await vi.advanceTimersByTimeAsync(46_000);
      const outcome = await settled;
      if (admitted) expect(outcome).toBe("admitted");
      else expect(outcome).toContain("handshake exceeded its admission deadline");
    } finally {
      vi.useRealTimers();
    }
  });

  describe("a record left by a bootstrap that stopped before any prompt", () => {
    const savedRecord = (overrides: Partial<AcpSessionRecord> = {}): AcpSessionRecord => ({
      schema: "acpx.session.v1", acpxRecordId: "provider-key", acpSessionId: "never-prompted", agentCommand: "agent",
      cwd: "/workspace", name: "provider-key", createdAt: "2026-11-07T00:32:24.053Z", lastUsedAt: "2026-11-07T00:32:24.053Z",
      lastSeq: 0, eventLog: {} as AcpSessionRecord["eventLog"], messages: [], updated_at: "2026-11-07T00:32:24.053Z",
      cumulative_token_usage: {}, request_token_usage: {}, acpx: { current_model_id: "claude-sonnet-5" },
      ...overrides,
    }) as AcpSessionRecord;

    it("asks ACPX for a new session instead of reusing a never-prompted record", async () => {
      const sessions = store();
      vi.mocked(sessions.load).mockResolvedValue(savedRecord());
      expect(await resetAbandonedBootstrapRecord(sessions, "provider-key")).toBe(true);
      expect(sessions.save).toHaveBeenCalledWith(expect.objectContaining({
        acpSessionId: "never-prompted", acpx: { current_model_id: "claude-sonnet-5", reset_on_next_ensure: true },
      }));
    });

    it.each([
      ["holds a conversation", { messages: [{ User: { id: "m", content: [] } }] as unknown as AcpSessionRecord["messages"] }],
      ["recorded a prompt", { lastPromptAt: "2026-11-07T00:33:09.553Z" }],
      ["recorded provider events", { lastSeq: 3 }],
      ["was opened from a resume id", { acpx: { session_origin: "resume" } } as Partial<AcpSessionRecord>],
    ])("keeps a record that %s", async (_label, overrides) => {
      const sessions = store();
      vi.mocked(sessions.load).mockResolvedValue(savedRecord(overrides));
      expect(await resetAbandonedBootstrapRecord(sessions, "provider-key")).toBe(false);
      expect(sessions.save).not.toHaveBeenCalled();
    });

    it("loads the checkpoint's backend session through ACPX when its local record is missing", async () => {
      const root = await mkdtemp(join(tmpdir(), "acpx-cold-resume-"));
      const peer = `
        require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
          const { id, method, params } = JSON.parse(line);
          if (id === undefined) return;
          const result = method === "initialize" ? { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] }
            : method === "session/new" ? { sessionId: "unexpected-new-session" } : {};
          const reply = method === "session/load" && params.sessionId !== "saved-backend"
            ? { error: { code: -32002, message: "unknown session" } } : { result };
          console.log(JSON.stringify({ jsonrpc: "2.0", id, ...reply }));
        });
      `;
      const command: VerifiedAcpxCommandLease = {
        spawn: (_args, input) => spawn(process.execPath, ["-e", peer], { ...input, detached: true, stdio: ["pipe", "pipe", "pipe"] }),
        close: async () => undefined,
      };
      const options = { ...openOptions(command), cwd: root, stateDirectory: join(root, "state"),
        profile: resolveQualifiedAcpxProfile("claude", "claude-sonnet-5") };
      const resumeIdentity = { acpxRecordId: options.providerSessionKey, backendSessionId: "saved-backend", agentSessionId: "saved-backend" };
      let port: Awaited<ReturnType<typeof openQualifiedAcpxRuntime>> | undefined;
      try {
        port = await openQualifiedAcpxRuntime({ ...options, resumeIdentity }, {
          awaitProviderOwnership: providerOwnershipEstablished, awaitProviderExit: providerOwnershipEstablished,
        });
        expect(await port.identity()).toMatchObject(resumeIdentity);
      } finally {
        try { await port?.close({ reason: "test complete" }); }
        finally { await rm(root, { recursive: true, force: true }); }
      }
    });

    it.each(["acpxRecordId", "backendSessionId", "agentSessionId", "reset_on_next_ensure"])("refuses a conflicting %s before opening or writing a session", async field => {
      const command = fakeCommand();
      const options = openOptions(command);
      const sessions = store();
      vi.mocked(sessions.load).mockResolvedValue(savedRecord(field === "reset_on_next_ensure" ? { acpx: { reset_on_next_ensure: true } } : {}));
      const resumeIdentity = { acpxRecordId: field === "acpxRecordId" ? "other-key" : options.providerSessionKey,
        backendSessionId: field === "backendSessionId" ? "other-backend" : "never-prompted",
        agentSessionId: field === "agentSessionId" ? "other-agent" : "never-prompted" };
      const runtime = fakeRuntime();
      await expect(openQualifiedAcpxRuntime({ ...options, resumeIdentity }, {
        createRegistry: registry, createStore: () => sessions, createRuntime: () => runtime,
      })).rejects.toMatchObject({ code: "ACPX_PERSISTED_SESSION_IDENTITY_MISMATCH", message: expect.stringContaining(`(${field})`) });
      expect(runtime.ensureSession).not.toHaveBeenCalled();
      expect(sessions.save).not.toHaveBeenCalled();
      expect(command.spawn).not.toHaveBeenCalled();
    });

    it.each([false, true])("resets it before a fresh open only (restoring=%s)", async (restoring) => {
      const sessions = store();
      vi.mocked(sessions.load).mockResolvedValue(savedRecord());
      const child = fakeChild();
      const command = fakeCommand();
      vi.mocked(command.spawn).mockReturnValue(child);
      const runtime = fakeRuntime();
      const order: string[] = [];
      vi.mocked(sessions.save).mockImplementation(async () => { order.push("save"); });
      const port = await openQualifiedAcpxRuntime({ ...openOptions(command), resumeIdentity: restoring ? { acpxRecordId: "provider-key", backendSessionId: "never-prompted", agentSessionId: "never-prompted" } : undefined }, {
        createRegistry: () => registry(),
        createStore: () => sessions,
        awaitProviderOwnership: providerOwnershipEstablished,
        awaitProviderExit: providerOwnershipEstablished,
        createRuntime: (runtimeOptions) => {
          vi.mocked(runtime.ensureSession).mockImplementation(async () => {
            order.push("ensure");
            runtimeOptions.spawnAgent?.({ command: "ignored", args: ["--stdio"], options: {} });
            return HANDLE;
          });
          return runtime;
        },
      });
      expect(order).toEqual(restoring ? ["ensure"] : ["save", "ensure"]);
      await port.close({ reason: "test complete" });
    });
  });

  it("terminates a provider spawned before the session handshake rejects", async () => {
    const child = fakeChild();
    const command = fakeCommand();
    vi.mocked(command.spawn).mockReturnValue(child);
    const failure = new Error("ACP handshake rejected");
    const runtime = fakeRuntime();

    await expect(
      openQualifiedAcpxRuntime(openOptions(command), {
        createRegistry: () => registry(),
        createStore: () => store(),
        awaitProviderExit: providerOwnershipEstablished,
        createRuntime: (options) => {
          vi.mocked(runtime.ensureSession).mockImplementation(async () => {
            options.spawnAgent?.({
              command: "ignored",
              args: ["--stdio"],
              options: {},
            });
            throw failure;
          });
          return runtime;
        },
      }),
    ).rejects.toBe(failure);
    expect(runtime.close).not.toHaveBeenCalled();
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("aborts a blocked handshake, reaps its provider, and closes a late session", async () => {
    let resolveHandshake: ((handle: AcpRuntimeHandle) => void) | undefined;
    const blockedHandshake = new Promise<AcpRuntimeHandle>((resolve) => {
      resolveHandshake = resolve;
    });
    const child = fakeChild();
    const command = fakeCommand();
    vi.mocked(command.spawn).mockReturnValue(child);
    const runtime = fakeRuntime();
    const controller = new AbortController();
    const cancellation = new Error("runtime admission cancelled");

    const opening = openQualifiedAcpxRuntime(
      { ...openOptions(command), signal: controller.signal },
      {
        createRegistry: () => registry(),
        createStore: () => store(),
        awaitProviderExit: providerOwnershipEstablished,
        createRuntime: (runtimeOptions) => {
          vi.mocked(runtime.ensureSession).mockImplementation(async () => {
            runtimeOptions.spawnAgent?.({
              command: "ignored",
              args: ["--stdio"],
              options: {},
            });
            return await blockedHandshake;
          });
          return runtime;
        },
      },
    );
    await vi.waitFor(() => expect(command.spawn).toHaveBeenCalledOnce());

    controller.abort(cancellation);
    await expect(opening).rejects.toBe(cancellation);
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");

    resolveHandshake?.(HANDLE);
    await vi.waitFor(() => expect(runtime.close).toHaveBeenCalledOnce());
    expect(runtime.close).toHaveBeenCalledWith({
      handle: HANDLE,
      reason: "ACPX runtime admission aborted",
      discardPersistentState: false,
    });
  });

  it("retries retained admission cleanup after the first close times out", async () => {
    let rejectHandshake: ((error: Error) => void) | undefined;
    let firstCloseSettled = false;
    let overlappingClose = false;
    const blockedHandshake = new Promise<AcpRuntimeHandle>(
      (_resolve, reject) => {
        rejectHandshake = reject;
      },
    );
    const runtime = fakeRuntime();
    vi.mocked(runtime.ensureSession).mockReturnValue(blockedHandshake);
    vi.mocked(runtime.close)
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            setTimeout(() => {
              firstCloseSettled = true;
              reject(new Error("late close rejected after its timeout"));
            }, 8);
          }),
      )
      .mockImplementationOnce(async () => {
        overlappingClose = !firstCloseSettled;
      });
    const controller = new AbortController();
    const cancellation = new Error("runtime admission cancelled");
    let runtimeOptions: AcpRuntimeOptions | undefined;

    const opening = openQualifiedAcpxRuntime(
      {
        ...openOptions(fakeCommand()),
        signal: controller.signal,
      },
      {
        createRegistry: () => registry(),
        createStore: () => store(),
        createRuntime: (options) => {
          runtimeOptions = options;
          return runtime;
        },
        runtimeCloseTimeoutMs: 5,
      },
    );
    await vi.waitFor(() =>
      expect(runtime.ensureSession).toHaveBeenCalledOnce(),
    );

    controller.abort(cancellation);
    const openingFailure = opening.catch((error: unknown) => error);
    await runtimeOptions!.sessionStore.save({
      acpxRecordId: "late-record",
      acpSessionId: "late-backend-session",
      agentSessionId: "late-agent-session",
      name: "late-runtime-name",
      cwd: "/workspace",
    } as never);

    await expect(openingFailure).resolves.toBeInstanceOf(Error);
    await vi.waitFor(() => expect(runtime.close).toHaveBeenCalledTimes(2));
    expect(firstCloseSettled).toBe(true);
    expect(overlappingClose).toBe(false);
    expect(runtime.close).toHaveBeenCalledTimes(2);
    expect(vi.mocked(runtime.close).mock.calls[1]?.[0]).toEqual(
      vi.mocked(runtime.close).mock.calls[0]?.[0],
    );
    rejectHandshake?.(new Error("test handshake stopped"));
  });

  it("retries a rejected cleanup for a session returned after admission aborts", async () => {
    let resolveHandshake: ((handle: AcpRuntimeHandle) => void) | undefined;
    const blockedHandshake = new Promise<AcpRuntimeHandle>((resolve) => {
      resolveHandshake = resolve;
    });
    const firstCloseFailure = new Error("late runtime close failed");
    const runtime = fakeRuntime();
    vi.mocked(runtime.ensureSession).mockReturnValue(blockedHandshake);
    vi.mocked(runtime.close)
      .mockRejectedValueOnce(firstCloseFailure)
      .mockResolvedValueOnce(undefined);
    const controller = new AbortController();
    const cancellation = new Error("runtime admission cancelled");
    const retainedAdmissionCleanups: Promise<void>[] = [];

    const opening = openQualifiedAcpxRuntime(
      {
        ...openOptions(fakeCommand()),
        signal: controller.signal,
        retainFailedAdmissionCleanup: (cleanup) =>
          retainedAdmissionCleanups.push(cleanup),
      },
      {
        createRegistry: () => registry(),
        createStore: () => store(),
        createRuntime: () => runtime,
      },
    );
    await vi.waitFor(() =>
      expect(runtime.ensureSession).toHaveBeenCalledOnce(),
    );

    controller.abort(cancellation);
    await expect(opening).rejects.toBe(cancellation);
    expect(retainedAdmissionCleanups).toHaveLength(1);
    resolveHandshake?.(HANDLE);

    await vi.waitFor(() => expect(runtime.close).toHaveBeenCalledTimes(2));
    await expect(retainedAdmissionCleanups[0]).resolves.toBeUndefined();
    expect(vi.mocked(runtime.close).mock.calls[0]?.[0]).toEqual({
      handle: HANDLE,
      reason: "ACPX runtime admission aborted",
      discardPersistentState: false,
    });
    expect(vi.mocked(runtime.close).mock.calls[1]?.[0]).toEqual(
      vi.mocked(runtime.close).mock.calls[0]?.[0],
    );
  });

  it("terminalizes a never-settling late close without overlapping it", async () => {
    let resolveHandshake: ((handle: AcpRuntimeHandle) => void) | undefined;
    const blockedHandshake = new Promise<AcpRuntimeHandle>((resolve) => {
      resolveHandshake = resolve;
    });
    const runtime = fakeRuntime();
    vi.mocked(runtime.ensureSession).mockReturnValue(blockedHandshake);
    vi.mocked(runtime.close).mockImplementation(
      () => new Promise<void>(() => undefined),
    );
    const controller = new AbortController();
    const cancellation = new Error("runtime admission cancelled");
    const retainedCleanups: Promise<void>[] = [];

    const opening = openQualifiedAcpxRuntime(
      { ...openOptions(fakeCommand()), signal: controller.signal },
      {
        createRegistry: () => registry(),
        createStore: () => store(),
        createRuntime: () => runtime,
        runtimeCloseTimeoutMs: 5,
        retainCleanup: (cleanup) => retainedCleanups.push(cleanup),
      },
    );
    await vi.waitFor(() =>
      expect(runtime.ensureSession).toHaveBeenCalledOnce(),
    );

    controller.abort(cancellation);
    await expect(opening).rejects.toBe(cancellation);
    // The exact late-handshake owner and the host-facing aggregate proof are
    // distinct retained promises over the same cleanup obligation.
    expect(retainedCleanups).toHaveLength(2);
    resolveHandshake?.(HANDLE);

    await expect(retainedCleanups[0]).rejects.toMatchObject({
      name: "AcpxRuntimeCloseFinalTimeoutError",
    });
    expect(runtime.close).toHaveBeenCalledOnce();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(runtime.close).toHaveBeenCalledOnce();
  });

  it("coalesces store and late-handshake cleanup while a timed-out close is active", async () => {
    let resolveHandshake: ((handle: AcpRuntimeHandle) => void) | undefined;
    let firstCloseSettled = false;
    let overlappingClose = false;
    const blockedHandshake = new Promise<AcpRuntimeHandle>((resolve) => {
      resolveHandshake = resolve;
    });
    const runtime = fakeRuntime();
    vi.mocked(runtime.ensureSession).mockReturnValue(blockedHandshake);
    vi.mocked(runtime.close)
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            setTimeout(() => {
              firstCloseSettled = true;
              reject(new Error("timed-out close eventually rejected"));
            }, 8);
          }),
      )
      .mockImplementationOnce(async () => {
        overlappingClose = !firstCloseSettled;
      });
    const controller = new AbortController();
    const cancellation = new Error("runtime admission cancelled");
    let runtimeOptions: AcpRuntimeOptions | undefined;

    const opening = openQualifiedAcpxRuntime(
      {
        ...openOptions(fakeCommand()),
        signal: controller.signal,
      },
      {
        createRegistry: () => registry(),
        createStore: () => store(),
        createRuntime: (options) => {
          runtimeOptions = options;
          return runtime;
        },
        runtimeCloseTimeoutMs: 5,
      },
    );
    await vi.waitFor(() =>
      expect(runtime.ensureSession).toHaveBeenCalledOnce(),
    );

    controller.abort(cancellation);
    await expect(opening).rejects.toBe(cancellation);
    await runtimeOptions!.sessionStore.save({
      acpxRecordId: "record-1",
      acpSessionId: "backend-1",
      agentSessionId: "agent-1",
      name: "stored-runtime-name",
      cwd: "/workspace",
    } as never);
    // The returned handle uses a different runtimeSessionName representation,
    // but its durable record identity must join the store-published cleanup.
    resolveHandshake?.(HANDLE);
    await vi.waitFor(() => expect(runtime.close).toHaveBeenCalledTimes(2));
    expect(overlappingClose).toBe(false);
  });

  it("promotes a session fallback into the later durable record lifecycle", async () => {
    let resolveHandshake: ((handle: AcpRuntimeHandle) => void) | undefined;
    let firstCloseSettled = false;
    let overlappingClose = false;
    const blockedHandshake = new Promise<AcpRuntimeHandle>((resolve) => {
      resolveHandshake = resolve;
    });
    const runtime = fakeRuntime();
    vi.mocked(runtime.ensureSession).mockReturnValue(blockedHandshake);
    vi.mocked(runtime.close)
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            setTimeout(() => {
              firstCloseSettled = true;
              reject(new Error("fallback close rejected after timeout"));
            }, 15);
          }),
      )
      .mockImplementationOnce(async () => {
        overlappingClose = !firstCloseSettled;
      });
    const controller = new AbortController();
    const cancellation = new Error("runtime admission cancelled");
    const retainedCleanups: Promise<void>[] = [];
    let runtimeOptions: AcpRuntimeOptions | undefined;

    const opening = openQualifiedAcpxRuntime(
      {
        ...openOptions(fakeCommand()),
        signal: controller.signal,
      },
      {
        createRegistry: () => registry(),
        createStore: () => store(),
        createRuntime: (options) => {
          runtimeOptions = options;
          return runtime;
        },
        runtimeCloseTimeoutMs: 10,
        retainCleanup: (cleanup) => retainedCleanups.push(cleanup),
      },
    );
    await vi.waitFor(() =>
      expect(runtime.ensureSession).toHaveBeenCalledOnce(),
    );

    controller.abort(cancellation);
    await expect(opening).rejects.toBe(cancellation);
    resolveHandshake?.({
      ...HANDLE,
      sessionKey: "provider-key",
      acpxRecordId: undefined,
      agentSessionId: "fallback-agent-session",
    } as never);
    for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();

    await runtimeOptions!.sessionStore.save({
      acpxRecordId: "promoted-record",
      acpSessionId: "promoted-backend-session",
      name: "promoted-runtime-name",
      cwd: "/workspace",
    } as never);
    await vi.waitFor(() => expect(runtime.close).toHaveBeenCalledTimes(2));
    expect(overlappingClose).toBe(false);
    expect(vi.mocked(runtime.close).mock.calls[1]?.[0].handle).toMatchObject({
      acpxRecordId: "promoted-record",
      backendSessionId: "promoted-backend-session",
      agentSessionId: "fallback-agent-session",
    });
    expect(
      decodeAcpxRuntimeHandleState(
        vi.mocked(runtime.close).mock.calls[1]![0].handle.runtimeSessionName,
      ),
    ).toMatchObject({ name: "promoted-runtime-name" });
    await Promise.all(retainedCleanups);
  });

  it("keeps exact record ids distinct when whitespace differs", async () => {
    let rejectHandshake: ((error: Error) => void) | undefined;
    const blockedHandshake = new Promise<AcpRuntimeHandle>(
      (_resolve, reject) => {
        rejectHandshake = reject;
      },
    );
    const runtime = fakeRuntime();
    vi.mocked(runtime.ensureSession).mockReturnValue(blockedHandshake);
    const controller = new AbortController();
    const cancellation = new Error("runtime admission cancelled");
    let runtimeOptions: AcpRuntimeOptions | undefined;

    const opening = openQualifiedAcpxRuntime(
      { ...openOptions(fakeCommand()), signal: controller.signal },
      {
        createRegistry: () => registry(),
        createStore: () => store(),
        createRuntime: (options) => {
          runtimeOptions = options;
          return runtime;
        },
      },
    );
    await vi.waitFor(() =>
      expect(runtime.ensureSession).toHaveBeenCalledOnce(),
    );

    controller.abort(cancellation);
    await expect(opening).rejects.toBe(cancellation);
    for (const acpxRecordId of ["record-id", " record-id "]) {
      await runtimeOptions!.sessionStore.save({
        acpxRecordId,
        acpSessionId: `${acpxRecordId}-backend`,
        agentSessionId: `${acpxRecordId}-agent`,
        name: `${acpxRecordId}-runtime`,
        cwd: "/workspace",
      } as never);
    }

    await vi.waitFor(() => expect(runtime.close).toHaveBeenCalledTimes(2));
    expect(
      vi
        .mocked(runtime.close)
        .mock.calls.map(([input]) => input.handle.acpxRecordId),
    ).toEqual(["record-id", " record-id "]);
    rejectHandshake?.(new Error("test handshake stopped"));
  });

  it("exhausts the full retained admission close retry budget", async () => {
    let rejectHandshake: ((error: Error) => void) | undefined;
    const blockedHandshake = new Promise<AcpRuntimeHandle>(
      (_resolve, reject) => {
        rejectHandshake = reject;
      },
    );
    const runtime = fakeRuntime();
    const closeFailure = new Error("runtime close failed");
    const retainedCleanups: Promise<void>[] = [];
    vi.mocked(runtime.ensureSession).mockReturnValue(blockedHandshake);
    vi.mocked(runtime.close).mockRejectedValue(closeFailure);
    const controller = new AbortController();
    const cancellation = new Error("runtime admission cancelled");
    let runtimeOptions: AcpRuntimeOptions | undefined;

    const opening = openQualifiedAcpxRuntime(
      {
        ...openOptions(fakeCommand()),
        signal: controller.signal,
      },
      {
        createRegistry: () => registry(),
        createStore: () => store(),
        createRuntime: (options) => {
          runtimeOptions = options;
          return runtime;
        },
        retainCleanup: (cleanup) => retainedCleanups.push(cleanup),
      },
    );
    await vi.waitFor(() =>
      expect(runtime.ensureSession).toHaveBeenCalledOnce(),
    );

    controller.abort(cancellation);
    await runtimeOptions!.sessionStore.save({
      acpxRecordId: "late-record",
      acpSessionId: "late-backend-session",
      agentSessionId: "late-agent-session",
      name: "late-runtime-name",
      cwd: "/workspace",
    } as never);

    await expect(opening).rejects.toBeInstanceOf(Error);
    expect(retainedCleanups).toHaveLength(3);
    const recoveryOutcome = retainedCleanups[0]!.catch(
      (error: unknown) => error,
    );
    const compositeOutcome = retainedCleanups[2]!.catch(
      (error: unknown) => error,
    );
    await vi.waitFor(() => expect(runtime.close).toHaveBeenCalledTimes(4));
    await expect(recoveryOutcome).resolves.toMatchObject({
      message: "ACPX failed-admission cleanup exhausted 3 retry attempts",
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(runtime.close).toHaveBeenCalledTimes(4);

    rejectHandshake?.(new Error("test handshake stopped"));
    await expect(retainedCleanups[1]).resolves.toBeUndefined();
    await expect(compositeOutcome).resolves.toMatchObject({
      message: "ACPX failed-admission cleanup exhausted 3 retry attempts",
    });
  });

  it("aggregates asynchronous provider signal errors after a failed handshake", async () => {
    const child = failingSignalChild();
    const command = fakeCommand();
    vi.mocked(command.spawn).mockReturnValue(child.child);
    const handshakeError = new Error("ACP handshake rejected");
    const runtime = fakeRuntime();
    const retainedCleanups: Promise<void>[] = [];

    const result = openQualifiedAcpxRuntime(openOptions(command), {
      createRegistry: () => registry(),
      createStore: () => store(),
      awaitProviderExit: providerOwnershipEstablished,
      retainCleanup: (cleanup) => retainedCleanups.push(cleanup),
      createRuntime: (options) => {
        vi.mocked(runtime.ensureSession).mockImplementation(async () => {
          options.spawnAgent?.({
            command: "ignored",
            args: ["--stdio"],
            options: {},
          });
          throw handshakeError;
        });
        return runtime;
      },
    });

    await expect(result).rejects.toMatchObject({
      errors: [
        handshakeError,
        child.errors[0],
        expect.objectContaining({
          message: "ACPX provider did not exit after SIGTERM",
        }),
        child.errors[1],
        expect.objectContaining({
          message: "ACPX provider did not exit after SIGKILL",
        }),
      ],
    });
    expect(child.child.kill).toHaveBeenNthCalledWith(1, "SIGTERM");
    expect(child.child.kill).toHaveBeenNthCalledWith(2, "SIGKILL");
    expect(retainedCleanups).toHaveLength(1);
    child.child.signalCode = "SIGKILL";
    child.child.emit("exit", null, "SIGKILL");
    await expect(retainedCleanups[0]).resolves.toBeUndefined();
  });

  it("retains failed-admission cleanup until the provider exits", async () => {
    const child = childThatExitsAfterSignalCalls(12);
    const command = fakeCommand();
    vi.mocked(command.spawn).mockReturnValue(child);
    const handshakeError = new Error("ACP handshake rejected");
    const runtime = fakeRuntime();
    const retainedCleanups: Promise<void>[] = [];

    await expect(
      openQualifiedAcpxRuntime(openOptions(command), {
        createRegistry: () => registry(),
        createStore: () => store(),
        awaitProviderExit: providerOwnershipEstablished,
        retainCleanup: (cleanup) => retainedCleanups.push(cleanup),
        createRuntime: (options) => {
          vi.mocked(runtime.ensureSession).mockImplementation(async () => {
            options.spawnAgent?.({
              command: "ignored",
              args: ["--stdio"],
              options: {},
            });
            throw handshakeError;
          });
          return runtime;
        },
      }),
    ).rejects.toThrow("session handshake and runtime cleanup failed");

    expect(retainedCleanups).toHaveLength(1);
    await expect(retainedCleanups[0]).resolves.toBeUndefined();
    expect(child.kill).toHaveBeenCalledTimes(12);
    expect(child.signalCode).toBe("SIGKILL");
  });

  it("closes a recovered session when its handshake rejects before another save", async () => {
    const runtime = fakeRuntime();
    const recoveredStore = store();
    vi.mocked(recoveredStore.load).mockResolvedValue({
      acpxRecordId: "recovered-record",
      acpSessionId: "recovered-backend-session",
      agentSessionId: "recovered-agent-session",
      name: "recovered-runtime-name",
      cwd: "/workspace",
    } as never);
    const failure = new Error("recovered ACP handshake rejected");

    await expect(
      openQualifiedAcpxRuntime(openOptions(fakeCommand()), {
        createRegistry: () => registry(),
        createStore: () => recoveredStore,
        createRuntime: (runtimeOptions) => {
          vi.mocked(runtime.ensureSession).mockImplementation(async () => {
            await runtimeOptions.sessionStore.load("provider-key");
            throw failure;
          });
          return runtime;
        },
      }),
    ).rejects.toBe(failure);
    expect(failure).toMatchObject({ code: "ACPX_SESSION_ENSURE_FAILED" });
    expect(runtime.close).toHaveBeenCalledOnce();
    const recoveredClose = vi.mocked(runtime.close).mock.calls[0]![0];
    expect(recoveredClose).toMatchObject({
      handle: {
        sessionKey: "provider-key",
        backend: "acpx",
        cwd: "/workspace",
        acpxRecordId: "recovered-record",
        backendSessionId: "recovered-backend-session",
        agentSessionId: "recovered-agent-session",
      },
      reason: "ACPX session handshake failed",
      discardPersistentState: false,
    });
    expect(
      decodeAcpxRuntimeHandleState(recoveredClose.handle.runtimeSessionName),
    ).toEqual({
      name: "recovered-runtime-name",
      agent: "codex",
      cwd: "/workspace",
      mode: "persistent",
      acpxRecordId: "recovered-record",
      backendSessionId: "recovered-backend-session",
      agentSessionId: "recovered-agent-session",
    });
    expect(recoveredStore.save).not.toHaveBeenCalled();
  });

  it("closes a newly created session when its record save rejects", async () => {
    const runtime = fakeRuntime();
    const failingStore = store();
    const failure = new Error("session store unavailable");
    vi.mocked(failingStore.save).mockRejectedValue(failure);

    await expect(
      openQualifiedAcpxRuntime(openOptions(fakeCommand()), {
        createRegistry: () => registry(),
        createStore: () => failingStore,
        createRuntime: (runtimeOptions) => {
          vi.mocked(runtime.ensureSession).mockImplementation(async () => {
            await runtimeOptions.sessionStore.save({
              acpxRecordId: "new-record",
              acpSessionId: "new-backend-session",
              agentSessionId: "new-agent-session",
              name: "new-runtime-name",
              cwd: "/workspace",
            } as never);
            return HANDLE;
          });
          return runtime;
        },
      }),
    ).rejects.toBe(failure);
    expect(runtime.close).toHaveBeenCalledOnce();
    const failedSaveClose = vi.mocked(runtime.close).mock.calls[0]![0];
    expect(failedSaveClose).toMatchObject({
      handle: {
        sessionKey: "provider-key",
        backend: "acpx",
        cwd: "/workspace",
        acpxRecordId: "new-record",
        backendSessionId: "new-backend-session",
        agentSessionId: "new-agent-session",
      },
      reason: "ACPX session handshake failed",
      discardPersistentState: false,
    });
    expect(
      decodeAcpxRuntimeHandleState(failedSaveClose.handle.runtimeSessionName),
    ).toMatchObject({ name: "new-runtime-name", agent: "codex" });
  });

  it("bounds a stalled runtime close before terminating a failed-handshake provider", async () => {
    const child = fakeChild();
    const command = fakeCommand();
    vi.mocked(command.spawn).mockReturnValue(child);
    const runtime = fakeRuntime();
    vi.mocked(runtime.close).mockImplementation(
      () => new Promise<void>(() => undefined),
    );

    await expect(
      openQualifiedAcpxRuntime(openOptions(command), {
        createRegistry: () => registry(),
        createStore: () => store(),
        awaitProviderExit: providerOwnershipEstablished,
        createRuntime: (runtimeOptions) => {
          vi.mocked(runtime.ensureSession).mockImplementation(async () => {
            await runtimeOptions.sessionStore.save({
              acpxRecordId: "actual-record",
              acpSessionId: "backend-session",
              agentSessionId: "agent-session",
              name: "actual-runtime-name",
              cwd: "/workspace",
            } as never);
            runtimeOptions.spawnAgent?.({
              command: "ignored",
              args: ["--stdio"],
              options: {},
            });
            throw new Error("ACP handshake rejected");
          });
          return runtime;
        },
        runtimeCloseTimeoutMs: 5,
      }),
    ).rejects.toThrow("ACPX session handshake and runtime cleanup failed");
    expect(runtime.close).toHaveBeenCalledOnce();
    const stalledClose = vi.mocked(runtime.close).mock.calls[0]![0];
    expect(stalledClose).toMatchObject({
      handle: {
        sessionKey: "provider-key",
        backend: "acpx",
        cwd: "/workspace",
        acpxRecordId: "actual-record",
        backendSessionId: "backend-session",
        agentSessionId: "agent-session",
      },
      reason: "ACPX session handshake failed",
      discardPersistentState: false,
    });
    expect(
      decodeAcpxRuntimeHandleState(stalledClose.handle.runtimeSessionName),
    ).toMatchObject({ name: "actual-runtime-name", agent: "codex" });
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("waits for a timed-out admission close before retrying it sequentially", async () => {
    let rejectFirstClose!: (error: Error) => void;
    const firstClose = new Promise<void>((_resolve, reject) => {
      rejectFirstClose = reject;
    });
    const runtime = fakeRuntime();
    vi.mocked(runtime.close)
      .mockImplementationOnce(() => firstClose)
      .mockResolvedValueOnce(undefined);
    const retainedCleanups: Promise<void>[] = [];

    await expect(
      openQualifiedAcpxRuntime(openOptions(fakeCommand()), {
        createRegistry: () => registry(),
        createStore: () => store(),
        runtimeCloseTimeoutMs: 1,
        retainCleanup: (cleanup) => retainedCleanups.push(cleanup),
        createRuntime: (runtimeOptions) => {
          vi.mocked(runtime.ensureSession).mockImplementation(async () => {
            await runtimeOptions.sessionStore.save({
              acpxRecordId: "retry-record",
              acpSessionId: "retry-backend-session",
              agentSessionId: "retry-agent-session",
              name: "retry-runtime-name",
              cwd: "/workspace",
            } as never);
            throw new Error("handshake failed before cleanup retry");
          });
          return runtime;
        },
      }),
    ).rejects.toThrow("session handshake and runtime cleanup failed");

    expect(runtime.close).toHaveBeenCalledOnce();
    expect(retainedCleanups).toHaveLength(1);
    let recoverySettled = false;
    void retainedCleanups[0]!.then(() => {
      recoverySettled = true;
    });
    await Promise.resolve();
    expect(recoverySettled).toBe(false);

    rejectFirstClose(new Error("late first close failure"));
    await vi.waitFor(() => expect(runtime.close).toHaveBeenCalledTimes(2));
    await expect(retainedCleanups[0]).resolves.toBeUndefined();
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    expect(runtime.close).toHaveBeenCalledTimes(2);
    expect(runtime.close).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        reason: "ACPX session handshake failed",
        discardPersistentState: false,
      }),
    );
  });

  it("rejects close with asynchronous provider signal errors", async () => {
    const runtime = fakeRuntime();
    const command = fakeCommand();
    const child = failingSignalChild();
    vi.mocked(command.spawn).mockReturnValue(child.child);
    const port = await openQualifiedAcpxRuntime(openOptions(command), {
      createRegistry: () => registry(),
      createStore: () => store(),
      awaitProviderOwnership: providerOwnershipEstablished,
      awaitProviderExit: providerOwnershipEstablished,
      createRuntime: (options) => {
        return runtimeWithProvider(runtime, options);
      },
    });

    await expect(port.close({ reason: "test complete" })).rejects.toMatchObject(
      {
        errors: [
          child.errors[0],
          expect.objectContaining({
            message: "ACPX provider did not exit after SIGTERM",
          }),
          child.errors[1],
          expect.objectContaining({
            message: "ACPX provider did not exit after SIGKILL",
          }),
        ],
      },
    );
    expect(child.child.kill).toHaveBeenNthCalledWith(1, "SIGTERM");
    expect(child.child.kill).toHaveBeenNthCalledWith(2, "SIGKILL");
    expect(child.child.kill).toHaveBeenCalledTimes(2);
    child.child.signalCode = "SIGKILL";
    child.child.emit("exit", null, "SIGKILL");
  });

  it("retains a provider error after close removes the child", async () => {
    const runtime = fakeRuntime();
    const command = fakeCommand();
    const child = fakeChild();
    const providerError = new Error("provider spawn failed");
    vi.mocked(command.spawn).mockReturnValue(child);
    const port = await openQualifiedAcpxRuntime(openOptions(command), {
      createRegistry: () => registry(),
      createStore: () => store(),
      awaitProviderOwnership: providerOwnershipEstablished,
      awaitProviderExit: providerOwnershipEstablished,
      createRuntime: (options) => {
        return runtimeWithProvider(runtime, options);
      },
    });

    child.emit("error", providerError);
    // A real ChildProcess has committed its terminal status before `close`.
    // Model that ordering so the process tracker can prove this child no
    // longer needs a cleanup signal while retaining its earlier error.
    child.exitCode = 1;
    child.emit("close", 1, null);

    await expect(port.close({ reason: "test complete" })).rejects.toMatchObject(
      {
        errors: [providerError],
      },
    );
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("propagates ownership failure from a provider spawned during verification", async () => {
    const firstChild = fakeChild();
    const racingChild = fakeChild();
    const command = fakeCommand();
    vi.mocked(command.spawn)
      .mockReturnValueOnce(firstChild)
      .mockReturnValueOnce(racingChild);
    let resolveFirstOwnership!: () => void;
    const firstOwnership = new Promise<void>((resolve) => {
      resolveFirstOwnership = resolve;
    });
    const racingOwnershipFailure = new Error(
      "racing guardian ownership failed",
    );
    const runtime = fakeRuntime();
    let runtimeOptions: AcpRuntimeOptions | undefined;
    const awaitProviderOwnership = vi.fn((child: ChildProcess) => {
      if (child !== firstChild) return Promise.reject(racingOwnershipFailure);
      return firstOwnership.then(() => {
        // This callback runs while verification still awaits its initial
        // ownership batch, reproducing the exact append-after-splice race.
        runtimeOptions?.spawnAgent?.({
          command: "ignored",
          args: ["--stdio"],
          options: {},
        });
      });
    });
    vi.mocked(runtime.ensureSession).mockImplementation(async () => {
      runtimeOptions?.spawnAgent?.({
        command: "ignored",
        args: ["--stdio"],
        options: {},
      });
      return HANDLE;
    });

    const opening = openQualifiedAcpxRuntime(openOptions(command), {
      createRegistry: () => registry(),
      createStore: () => store(),
      awaitProviderOwnership,
      awaitProviderExit: providerOwnershipEstablished,
      createRuntime: (options) => {
        runtimeOptions = options;
        return runtime;
      },
    });
    await vi.waitFor(() =>
      expect(awaitProviderOwnership).toHaveBeenCalledOnce(),
    );
    resolveFirstOwnership();

    await expect(opening).rejects.toBe(racingOwnershipFailure);
    expect(awaitProviderOwnership).toHaveBeenCalledTimes(2);
    expect(firstChild.kill).toHaveBeenCalledWith("SIGTERM");
    expect(racingChild.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("bounds a stalled session handshake and terminates its provider", async () => {
    const child = fakeChild();
    const command = fakeCommand();
    vi.mocked(command.spawn).mockReturnValue(child);
    const runtime = fakeRuntime();

    await expect(
      openQualifiedAcpxRuntime(openOptions(command), {
        createRegistry: () => registry(),
        createStore: () => store(),
        sessionHandshakeTimeoutMs: 1,
        awaitProviderExit: providerOwnershipEstablished,
        createRuntime: (options) => {
          vi.mocked(runtime.ensureSession).mockImplementation(() => {
            options.spawnAgent?.({
              command: "ignored",
              args: ["--stdio"],
              options: {},
            });
            return new Promise<AcpRuntimeHandle>(() => undefined);
          });
          return runtime;
        },
      }),
    ).rejects.toThrow("session handshake exceeded its admission deadline");
    expect(runtime.close).not.toHaveBeenCalled();
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("rejects provider children created after handshake cleanup is sealed", async () => {
    const child = fakeChild();
    const postCleanupChild = fakeChild();
    const command = fakeCommand();
    vi.mocked(command.spawn)
      .mockReturnValueOnce(child)
      .mockReturnValueOnce(postCleanupChild);
    const runtime = fakeRuntime();
    const retainCleanup = vi.fn<(cleanup: Promise<void>) => void>();
    let runtimeOptions: AcpRuntimeOptions | undefined;
    let resolveHandshake: ((handle: AcpRuntimeHandle) => void) | undefined;
    vi.mocked(runtime.ensureSession).mockImplementation(
      () =>
        new Promise<AcpRuntimeHandle>((resolve) => {
          resolveHandshake = resolve;
        }),
    );

    await expect(
      openQualifiedAcpxRuntime(openOptions(command), {
        createRegistry: () => registry(),
        createStore: () => store(),
        sessionHandshakeTimeoutMs: 1,
        awaitProviderExit: providerOwnershipEstablished,
        retainCleanup,
        createRuntime: (options) => {
          runtimeOptions = options;
          return runtime;
        },
      }),
    ).rejects.toThrow("session handshake exceeded its admission deadline");

    expect(retainCleanup).toHaveBeenCalledTimes(2);
    const lateHandshakeCleanup = retainCleanup.mock.calls[0]?.[0];
    const cleanupProof = retainCleanup.mock.calls[1]?.[0];
    expect(lateHandshakeCleanup).toBeDefined();
    expect(cleanupProof).toBeDefined();

    expect(() =>
      runtimeOptions?.spawnAgent?.({
        command: "ignored",
        args: ["--stdio"],
        options: {},
      }),
    ).toThrow("provider spawned after cleanup was sealed");
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
    expect(retainCleanup).toHaveBeenCalledTimes(3);
    await retainCleanup.mock.calls[2]?.[0];
    resolveHandshake?.(HANDLE);

    await lateHandshakeCleanup;
    await cleanupProof;
    expect(runtime.close).toHaveBeenCalledWith({
      handle: HANDLE,
      reason: "ACPX session handshake completed after its admission deadline",
      discardPersistentState: false,
    });
    expect(() =>
      runtimeOptions?.spawnAgent?.({
        command: "ignored",
        args: ["--stdio"],
        options: {},
      }),
    ).toThrow("provider spawned after cleanup was sealed");
    expect(postCleanupChild.kill).toHaveBeenCalledWith("SIGKILL");
    expect(retainCleanup).toHaveBeenCalledTimes(4);
    await retainCleanup.mock.calls[3]?.[0];
  });
});

describe("a restored Claude session that connects when it opens", () => {
  const prompted = (overrides: Partial<AcpSessionRecord> = {}): AcpSessionRecord => ({
    schema: "acpx.session.v1", acpxRecordId: "provider-key", acpSessionId: "backend-1", agentCommand: "agent",
    cwd: "/workspace", name: "provider-key", createdAt: "2026-11-07T00:32:24.053Z", lastUsedAt: "2026-11-07T00:33:09.553Z",
    lastPromptAt: "2026-11-07T00:33:09.553Z", lastSeq: 4, eventLog: {} as AcpSessionRecord["eventLog"], messages: [],
    updated_at: "2026-11-07T00:33:09.553Z", cumulative_token_usage: {}, request_token_usage: {}, acpx: {},
    ...overrides,
  }) as AcpSessionRecord;

  async function open(input: { agent?: "claude" | "codex"; restoring: boolean; saved: AcpSessionRecord | undefined }) {
    const runtime = fakeRuntime();
    const options = openOptions({ spawn: () => fakeChild(), close: async () => undefined });
    if (input.agent !== "codex") options.profile = { ...options.profile, agent: "claude" };
    options.resumeIdentity = input.restoring
      ? { acpxRecordId: "provider-key", backendSessionId: "backend-1", agentSessionId: "backend-1" }
      : undefined;
    const sessions = store();
    vi.mocked(sessions.load).mockResolvedValue(input.saved);
    let created!: AcpRuntimeOptions;
    const seenDuringEnsure: Array<AcpSessionRecord | undefined> = [];
    vi.mocked(runtime.ensureSession).mockImplementation(async () => {
      seenDuringEnsure.push(await created.sessionStore!.load("provider-key"));
      return HANDLE;
    });
    const port = await openQualifiedAcpxRuntime(options, {
      createRegistry: () => registry(), createStore: () => sessions, createRuntime: value => { created = value; return runtime; },
      awaitProviderOwnership: providerOwnershipEstablished,
      awaitProviderExit: providerOwnershipEstablished,
    });
    const seenAfterOpen = await created.sessionStore!.load("provider-key");
    await port.close({ reason: "test complete" });
    return { ensured: vi.mocked(runtime.ensureSession).mock.calls[0]![0], seenDuringEnsure, seenAfterOpen, sessions };
  }

  it("resumes the saved backend session while it opens, hiding the saved record from ACPX only for that call", async () => {
    const saved = prompted();
    const result = await open({ restoring: true, saved });
    expect(result.ensured).toMatchObject({ sessionKey: "provider-key", resumeSessionId: "backend-1" });
    expect(result.seenDuringEnsure).toEqual([undefined]);
    expect(result.seenAfterOpen).toBe(saved);
    expect(result.sessions.save).not.toHaveBeenCalled();
  });

  it("resumes again from a record an earlier connect-on-open wrote before any prompt", async () => {
    const result = await open({ restoring: true, saved: prompted({ lastPromptAt: undefined, acpx: { session_origin: "resume" } }) });
    expect(result.ensured).toMatchObject({ resumeSessionId: "backend-1" });
    expect(result.seenDuringEnsure).toEqual([undefined]);
  });

  it.each([undefined, "high"] as const)("starts the real Claude agent once, while it opens, and continues the conversation (effort=%s)", async effort => {
    const root = await mkdtemp(join(tmpdir(), "claude-connect-on-open-"));
    const home = join(root, "home"), cwd = join(root, "workspace"), config = join(home, ".claude");
    await Promise.all([mkdir(config, { recursive: true }), mkdir(cwd)]);
    await writeFile(join(config, "settings.json"), JSON.stringify({ model: "claude-sonnet-5-5" }));
    const conversations: string[][] = [];
    const api = createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += chunk;
      const parsed = JSON.parse(body || "{}") as { stream?: boolean; messages?: Array<{ role: string; content: unknown }> };
      if (request.url?.startsWith("/v1/messages") && parsed.stream) {
        conversations.push((parsed.messages ?? []).filter(message => message.role === "user")
          .flatMap(message => JSON.stringify(message.content).match(/turn-[a-z]+/g) ?? []));
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        const event = (type: string, data: Record<string, unknown>) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
        event("message_start", { message: { id: "msg_fixture", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [],
          stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } });
        event("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
        event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "OK" } });
        event("content_block_stop", { index: 0 });
        event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } });
        event("message_stop", {});
        response.end();
        return;
      }
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ id: "msg_fixture", type: "message", role: "assistant", model: "claude-sonnet-5-5",
        content: [{ type: "text", text: "OK" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
    });
    await new Promise<void>(resolve => api.listen(0, "127.0.0.1", resolve));
    const address = api.address() as { port: number };
    const entry = createRequire(import.meta.url).resolve("@agentclientprotocol/claude-agent-acp/dist/index.js");
    let spawns = 0;
    const command: VerifiedAcpxCommandLease = {
      spawn: (args, input) => {
        spawns += 1;
        return spawn(process.execPath, [entry, ...(args ?? [])], { ...input, detached: true, stdio: ["pipe", "pipe", "pipe"] });
      },
      close: async () => undefined,
    };
    const options = (resumeIdentity: AcpxRuntimePortIdentity | undefined): AcpxRuntimePortOpenOptions => ({
      ...openOptions(command), profile: resolveQualifiedAcpxProfile("claude", "claude-sonnet-5-5"),
      cwd, stateDirectory: join(root, "state"), permissionMode: "approve-all" as const, resumeIdentity,
      refreshConsumedCommand: async () => undefined, ...(effort ? { claudeEffort: effort } : {}),
      launchEnvironment: { HOME: home, CLAUDE_CONFIG_DIR: config, PATH: "/usr/bin:/bin", TMPDIR: root,
        PAPERCLIP_RUNNER_HOME_MODE: "preconfigured", ANTHROPIC_API_KEY: "local-fixture-only",
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
    });
    const dependencies = {
      awaitProviderOwnership: async () => undefined,
      awaitProviderExit: (child: ChildProcess) => new Promise<void>(resolve => {
        if (child.exitCode !== null || child.signalCode !== null) resolve();
        else child.once("exit", () => resolve());
      }),
    };
    let identity: AcpxRuntimePortIdentity | undefined;
    const run = async (resumeIdentity: AcpxRuntimePortIdentity | undefined, text: string) => {
      const before = spawns;
      const port = await openQualifiedAcpxRuntime(options(resumeIdentity), dependencies);
      const openSpawns = spawns - before;
      try {
        const turn = port.startTurn({ text, requestId: text });
        for await (const _event of turn.events) continue;
        expect(await turn.result).toMatchObject({ status: "completed" });
        identity = await port.identity();
        return { openSpawns, turnSpawns: spawns - before - openSpawns };
      } finally {
        await port.close({ reason: "turn complete" });
      }
    };
    const priorSettingsFlag = process.env.ACPX_CLAUDE_INCLUDE_USER_SETTINGS;
    process.env.ACPX_CLAUDE_INCLUDE_USER_SETTINGS = "1";
    try {
      expect(await run(undefined, "turn-first")).toEqual({ openSpawns: 1, turnSpawns: 0 });
      expect(await run(identity, "turn-second")).toEqual({ openSpawns: 1, turnSpawns: 0 });
      expect(conversations).toContainEqual(["turn-first", "turn-second"]);
      const saved = JSON.parse(await readFile(join(root, "state", "sessions", "provider-key.json"), "utf8")) as { acpx?: { session_origin?: string } };
      expect(saved.acpx?.session_origin).toBe("resume");
    } finally {
      if (priorSettingsFlag === undefined) delete process.env.ACPX_CLAUDE_INCLUDE_USER_SETTINGS;
      else process.env.ACPX_CLAUDE_INCLUDE_USER_SETTINGS = priorSettingsFlag;
      api.closeAllConnections();
      await new Promise<void>(resolve => api.close(() => resolve()));
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }, 30_000);

  it.each([
    ["a fresh open", { restoring: false, saved: prompted() }],
    ["another agent", { agent: "codex" as const, restoring: true, saved: prompted() }],
    ["a never-prompted record", { restoring: true, saved: prompted({ lastPromptAt: undefined }) }],
  ])("keeps ACPX's lazy reuse for %s", async (_label, input) => {
    const result = await open(input);
    expect(result.seenDuringEnsure).toEqual([input.saved]);
  });
});

function openOptions(
  command: VerifiedAcpxCommandLease,
): AcpxRuntimePortOpenOptions {
  return {
    command,
    profile: {
      driverKind: "acpx_runtime",
      protocolVersion: 1,
      acpxVersion: "0.22.0",
      agent: "codex",
      agentProfileVersion: 1,
      agentServerPackage: "@agentclientprotocol/codex-acp",
      agentServerVersion: "1.6.2",
      agentRuntimePackage: null,
      agentRuntimeVersion: null,
      commandDigest: "sha256:test",
      qualificationModel: "gpt-5.6-sol",
      reportedModelId: "gpt-5.6-sol",
      permissionPolicy: "interactive",
    },
    cwd: "/workspace",
    stateDirectory: "/runtime/state",
    providerSessionKey: "provider-key",
    permissionMode: "approve-reads",
    permissionPolicy: {
      autoApprove: ["read"],
      escalate: ["write"],
      defaultAction: "escalate",
    },
    launchEnvironment: {
      CODEX_HOME: "/runtime/agent-home",
      OPENAI_API_KEY: "credential-secret",
      OMITTED: undefined,
    },
    // Fake command leases do not inherit these descriptors; production host
    // supplies both live credential-quorum listener descriptors.
    credentialFenceFds: [42, 43] as const,
    activateCredentialFenceOwner: async () => undefined,
    systemInstructions: "Use Paperclip tools.",
    mcpServers: [],
    retainFailedAdmissionCleanup: vi.fn(),
  };
}

function fakeRuntime(handle: AcpRuntimeHandle = HANDLE): AcpRuntime {
  return {
    ensureSession: vi.fn().mockResolvedValue(handle),
    startTurn: vi.fn(),
    runTurn: vi.fn(),
    getStatus: vi.fn(),
    setConfigOption: vi.fn(),
    cancel: vi.fn(),
    close: vi.fn(),
  };
}

function pendingExtensionTurn(requestId: string) {
  let settle!: () => void;
  const result = new Promise<void>((resolve) => { settle = resolve; });
  return { settle, turn: {
    requestId, promptStarted: Promise.resolve(),
    events: (async function* () { await result; })(),
    result: result.then(() => ({ status: "completed" as const })),
    cancel: async () => undefined, closeStream: async () => undefined,
  } };
}

function runtimeWithProvider(
  runtime: AcpRuntime,
  options: AcpRuntimeOptions,
): AcpRuntime {
  vi.mocked(runtime.ensureSession).mockImplementationOnce(async () => {
    options.spawnAgent?.({
      command: "ignored",
      args: ["--stdio"],
      options: {},
    });
    return HANDLE;
  });
  return runtime;
}

async function providerOwnershipEstablished(): Promise<void> {}

function fakeCommand(): VerifiedAcpxCommandLease {
  return { spawn: vi.fn(), close: vi.fn() };
}

type FakeChildProcess = ChildProcess & { exitCode: number | null; signalCode: NodeJS.Signals | null };

function permissionRequest(
  sessionId: string,
  inferredKind: AcpPermissionRequest["inferredKind"],
  raw: Record<string, unknown> = {},
): AcpPermissionRequest {
  return { sessionId, inferredKind, raw: raw as unknown as AcpPermissionRequest["raw"] };
}

function fakeChild(): FakeChildProcess {
  const child = new EventEmitter() as FakeChildProcess;
  Object.defineProperties(child, {
    exitCode: { value: null, writable: true },
    signalCode: { value: null, writable: true },
  });
  child.kill = vi.fn(() => {
    child.signalCode = "SIGTERM";
    queueMicrotask(() => child.emit("exit", null, "SIGTERM"));
    return true;
  });
  return child;
}

function failingSignalChild(): {
  child: FakeChildProcess;
  errors: [Error, Error];
} {
  const child = new EventEmitter() as FakeChildProcess;
  const errors: [Error, Error] = [
    new Error("SIGTERM delivery failed"),
    new Error("SIGKILL delivery failed"),
  ];
  Object.defineProperties(child, {
    exitCode: { value: null, writable: true },
    signalCode: { value: null, writable: true },
  });
  child.kill = vi.fn((signal) => {
    const error = signal === "SIGTERM" ? errors[0] : errors[1];
    queueMicrotask(() => child.emit("error", error));
    return true;
  });
  child.unref = vi.fn(() => child);
  return { child, errors };
}

function childThatExitsAfterSignalCalls(exitAfter: number): FakeChildProcess {
  const child = new EventEmitter() as FakeChildProcess;
  Object.defineProperties(child, {
    exitCode: { value: null, writable: true },
    signalCode: { value: null, writable: true },
  });
  child.kill = vi.fn((signal?: NodeJS.Signals | number) => {
    const calls = vi.mocked(child.kill).mock.calls.length;
    if (calls >= exitAfter) {
      child.signalCode = signal as NodeJS.Signals;
      queueMicrotask(() => child.emit("exit", null, signal));
    } else {
      queueMicrotask(() =>
        child.emit("error", new Error(`signal attempt ${calls} failed`)),
      );
    }
    return true;
  });
  child.unref = vi.fn(() => child);
  return child;
}

function stubbornChild(): FakeChildProcess {
  const child = new EventEmitter() as FakeChildProcess;
  Object.defineProperties(child, {
    pid: { value: 71_001 },
    exitCode: { value: null, writable: true },
    signalCode: { value: null, writable: true },
    stdin: { value: { destroy: vi.fn() } },
    stdout: { value: { destroy: vi.fn() } },
    stderr: { value: { destroy: vi.fn() } },
  });
  child.kill = vi.fn(() => true);
  child.unref = vi.fn(() => child);
  return child;
}

function childThatExitsOnKill(): FakeChildProcess {
  const child = new EventEmitter() as FakeChildProcess;
  Object.defineProperties(child, {
    pid: { value: 71_002 },
    exitCode: { value: null, writable: true },
    signalCode: { value: null, writable: true },
  });
  child.kill = vi.fn((signal?: NodeJS.Signals | number) => {
    if (signal === "SIGKILL") {
      child.signalCode = "SIGKILL";
      queueMicrotask(() => child.emit("exit", null, "SIGKILL"));
    }
    return true;
  });
  child.unref = vi.fn(() => child);
  return child;
}

function registry(): AcpAgentRegistry {
  return { resolve: vi.fn(), list: vi.fn() };
}

function store(): AcpSessionStore {
  return { load: vi.fn(), save: vi.fn() };
}

/** The environment the adapter gives the verified lease when ACPX spawns the agent. */
function spawnedAgentEnvironment(
  created: AcpRuntimeOptions | undefined,
  command: VerifiedAcpxCommandLease,
): NodeJS.ProcessEnv | undefined {
  // Capture the launch, then fail it so no fake provider joins the session.
  let captured: NodeJS.ProcessEnv | undefined;
  vi.mocked(command.spawn).mockImplementationOnce((_args, spawnOptions) => {
    captured = spawnOptions?.env;
    throw new Error("captured launch");
  });
  // ACPX derives its own environment from this process; the adapter replaces it.
  expect(() => created!.spawnAgent!({ command: "agent", args: [], options: { env: { HOST_ONLY: "host" } } })).toThrow("captured launch");
  return captured;
}

let initializeId = 1000;
/** Deliver an initialize reply the way ACPX reports it: through `onAcpMessage`. */
function initializeOverWire(created: AcpRuntimeOptions, result: Record<string, unknown>): void {
  const id = ++initializeId;
  created.onAcpMessage!("outbound", { jsonrpc: "2.0", id, method: "initialize", params: { protocolVersion: 1 } });
  created.onAcpMessage!("inbound", { jsonrpc: "2.0", id, result: { protocolVersion: 1, ...result } });
}
