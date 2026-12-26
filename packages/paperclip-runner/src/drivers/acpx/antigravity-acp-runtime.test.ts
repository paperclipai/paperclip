import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeAcpxPermission } from "./acp-permission-adapter.js";
import { AntigravitySavedStateIncompatibleError } from "./antigravity-admission.js";
import { AntigravityAcpError, openAntigravityAcpRuntime } from "./antigravity-acp-runtime.js";
import { ANTIGRAVITY_RUNTIME_VERSION } from "./generated-profiles.js";
import { acpxTerminalResult } from "./provider-failure.js";
import { QUALIFIED_ACPX_PROFILES } from "./qualified-profiles.js";
import { acpxProviderSessionIdentity } from "./recovery-identity.js";
import { AcpxRuntimeHost, type AcpxRuntimePortOpenOptions } from "./runtime-host.js";
import { withAcpxTurnCancellation } from "./turn-cancellation.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function makeFixture(scenario = "ok") {
  const root = await realpath(await mkdtemp(join(tmpdir(), "paperclip-antigravity-acp-runtime-")));
  roots.push(root);
  const cwd = join(root, "workspace");
  const stateDirectory = join(root, "state");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(cwd, { recursive: true });
  await mkdir(stateDirectory, { recursive: true });
  const logFile = join(root, "rpc-log.jsonl");
  const peer = join(root, "fake-agy-ordinary.cjs");

  await writeFile(peer, `
const fs = require('node:fs');
const readline = require('node:readline');
const scenario = process.argv[2];
const logFile = process.argv[3];
const write = msg => process.stdout.write(JSON.stringify(msg) + '\\n');
const log = msg => fs.appendFileSync(logFile, JSON.stringify(msg) + '\\n');
let currentModel = 'gemini-4-argon';
let currentLevel = scenario === 'disagreeing-config' ? 'low' : 'medium';
let currentMode = scenario === 'resume-already-plan' ? 'plan' : 'default';
let pendingPerm = null;
let cancelPrompt = null;
const configOptions = () => [
  { id: 'model', category: 'model', currentValue: currentModel },
  { id: 'thought_level', category: 'thought_level', currentValue: currentLevel },
  { id: 'mode', category: 'mode', currentValue: currentMode },
];
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  log(msg);
  if (msg.method === undefined) {
    if (pendingPerm && msg.id === pendingPerm.id) { pendingPerm.resolve(msg.result); pendingPerm = null; }
    return;
  }
  const { id, method, params = {} } = msg;
  if (method === 'initialize') {
    write({
      jsonrpc: '2.0', id,
      result: {
        protocolVersion: 1,
        agentInfo: {
          name: 'Antigravity ACP Server',
          version: scenario === 'wrong-version' ? '1.5.20' : ${JSON.stringify(ANTIGRAVITY_RUNTIME_VERSION)},
        },
        agentCapabilities: {
          loadSession: true,
          _meta: { antigravity: { systemPrompt: { append: scenario !== 'no-system-prompt' } } },
        },
      },
    });
    return;
  }
  if (method === 'authenticate') {
    write({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (method === 'session/new') {
    if (scenario === 'auth-required') {
      write({ jsonrpc: '2.0', id, error: { code: -32000, message: 'Authentication required' } });
      return;
    }
    write({
      jsonrpc: '2.0', id,
      result: {
        sessionId: 'sess-ordinary-1',
        models: {
          currentModelId: scenario === 'disagreeing-reported-model' ? 'gemini-4-argon-low' : 'gemini-4-argon-medium',
          availableModels: [{ modelId: 'gemini-4-argon-medium' }, { modelId: 'gemini-4-argon-low' }, { modelId: 'gemini-3.8-flash-high' }],
        },
        configOptions: configOptions(),
      },
    });
    return;
  }
  if (method === 'session/resume') {
    if (scenario === 'resume-auth-fail') {
      write({ jsonrpc: '2.0', id, error: { code: -32000, message: 'Authentication required' } });
      return;
    }
    if (scenario === 'resume-incompatible') {
      write({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Session not found' } });
      return;
    }
    write({
      jsonrpc: '2.0', id,
      result: {
        sessionId: params.sessionId,
        models: {
          currentModelId: scenario === 'disagreeing-reported-model' ? 'gemini-4-argon-low' : 'gemini-4-argon-medium',
          availableModels: [{ modelId: 'gemini-4-argon-medium' }, { modelId: 'gemini-4-argon-low' }, { modelId: 'gemini-3.8-flash-high' }],
        },
        configOptions: configOptions(),
      },
    });
    return;
  }
  if (method === 'session/set_mode') {
    if (scenario === 'plan-unconfirmed') {
      write({ jsonrpc: '2.0', id, result: {} });
      return;
    }
    currentMode = params.modeId;
    write({ jsonrpc: '2.0', id, result: {} });
    write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'current_mode_update', currentModeId: currentMode } } });
    return;
  }
  if (method === 'session/set_model') {
    if (scenario === 'set-model-unsupported-same-family') {
      write({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
      return;
    }
    if (scenario === 'model-unconfirmed') {
      write({ jsonrpc: '2.0', id, result: {} });
      return;
    }
    const match = /^(.*)-(low|medium|high)$/.exec(params.modelId);
    if (!match) {
      write({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Unsupported model' } });
      return;
    }
    currentModel = match[1];
    currentLevel = match[2];
    write({ jsonrpc: '2.0', id, result: {} });
    write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'config_option_update', configOptions: configOptions() } } });
    return;
  }
  if (method === 'session/set_config_option') {
    if (scenario === 'model-unconfirmed') {
      write({ jsonrpc: '2.0', id, result: {} });
      return;
    }
    if (scenario === 'set-model-unsupported-same-family') {
      if (params.configId === 'model' && params.value.includes('-low')) {
        write({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Set family and thought_level separately' } });
        return;
      }
      if (params.configId === 'model') currentModel = params.value;
      if (params.configId === 'thought_level') currentLevel = params.value;
      write({ jsonrpc: '2.0', id, result: { configOptions: configOptions() } });
      return;
    }
    write({ jsonrpc: '2.0', id, result: { configOptions: configOptions() } });
    return;
  }
  if (method === 'session/prompt') {
    const text = params.prompt?.[0]?.text ?? '';
    if (scenario === 'crash') {
      process.exit(9);
    }
    if (scenario === 'plan-drift' || scenario === 'resume-already-plan') {
      write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'current_mode_update', currentModeId: 'default' } } });
      return;
    }
    if (scenario === 'cancel') {
      cancelPrompt = () => write({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } });
      return;
    }
    if (scenario === 'cancel-hang') {
      process.on('SIGTERM', () => {});
      setInterval(() => {}, 1000);
      return;
    }
    if (scenario === 'quota') {
      write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\\n⚠ RESOURCE_EXHAUSTED (code 429): quota exceeded\\n' } } } });
      write({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (scenario === 'individual-quota-late') {
      write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Completed step 1 and ran regression checks.\\n'.repeat(150) } } } });
      write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 19m41s.\\n' } } } });
      write({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (scenario === 'verification-required') {
      write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\\n⚠ Verification Required\\n' } } } });
      write({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (scenario === 'license-required') {
      write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠ You do not have a valid license of this product. Please check your subscription. (#3501)' } } } });
      write({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (scenario === 'license-prose') {
      write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'I investigated the license check (#3501) and updated the docs.' } } } });
      write({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (scenario === 'plan-permission' || scenario === 'interactive-permission' || scenario === 'permission-exit') {
      const permPromise = new Promise(resolve => { pendingPerm = { id: 901, resolve }; });
      write({
        jsonrpc: '2.0', id: 901, method: 'session/request_permission',
        params: {
          sessionId: params.sessionId,
          toolCall: { toolCallId: 'tc_edit', title: 'Write file', kind: 'edit' },
          options: [
            { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ],
        },
      });
      if (scenario === 'permission-exit') {
        setTimeout(() => process.exit(7), 30);
        return;
      }
      permPromise.then(res => {
        log({ permissionReply: res });
        write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'plan-checked:' + (res?.outcome?.optionId ?? 'none') } } } });
        write({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 } } });
      });
      return;
    }
    write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'echo:' + text + '|model:' + currentModel + '-' + currentLevel } } } });
    write({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 25, totalTokens: 125 } } });
    return;
  }
  if (method === 'session/cancel') {
    cancelPrompt?.();
    return;
  }
  write({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
});
`);

  const openOptions = (overrides: Partial<AcpxRuntimePortOpenOptions> = {}): AcpxRuntimePortOpenOptions => ({
    profile: { ...QUALIFIED_ACPX_PROFILES.antigravity, reportedModelId: "gemini-4-argon-medium", qualificationModel: "gemini-4-argon-medium" },
    cwd,
    stateDirectory,
    providerSessionKey: "sess-key-1",
    permissionMode: "approve-all",
    permissionPolicy: { defaultAction: "approve" },
    credentialFenceFds: null,
    activateCredentialFenceOwner: null,
    launchEnvironment: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    mcpServers: [{ name: "paperclip", url: "http://127.0.0.1:41234/mcp", bearerToken: "tok-123", runnerOwned: true }],
    paperclipTools: ["get_task_context"],
    systemInstructions: "Follow Paperclip instructions.",
    command: {
      spawn: (_args, opts) => spawn(process.execPath, [peer, scenario, logFile], { cwd: opts?.cwd, env: opts?.env, stdio: "pipe", detached: true }),
      close: async () => undefined,
    } as AcpxRuntimePortOpenOptions["command"],
    retainFailedAdmissionCleanup: () => undefined,
    ...overrides,
  });

  return { root, cwd, stateDirectory, logFile, openOptions };
}

describe("openAntigravityAcpRuntime (unified agy acp 1.5.19 ordinary turns)", () => {
  it("runs an ordinary OAuth turn, supports warm setModel, neutralizes leading slash commands, and records usage", async () => {
    const { logFile, openOptions } = await makeFixture("ok");
    const runtime = await openAntigravityAcpRuntime(openOptions(), { awaitProviderOwnership: async () => undefined });
    try {
      const identity = await runtime.identity();
      expect(identity.backendSessionId).toBe("sess-ordinary-1");

      const turn1 = runtime.startTurn({ requestId: "req-1", text: "/swarm do not trigger swarm on ordinary turn" });
      const chunks1: string[] = [];
      for await (const event of turn1.events) {
        if (event.type === "text_delta" && event.stream === "output") chunks1.push(event.text);
      }
      const res1 = await turn1.result;
      expect(res1).toEqual({ status: "completed", stopReason: "end_turn" });
      expect(chunks1.join("")).toContain("\u2060/swarm");
      expect(chunks1.join("")).toContain("model:gemini-4-argon-medium");

      await runtime.setModel!("gemini-3.8-flash-high");
      const status = await runtime.getStatus();
      expect(status.models?.currentModelId).toBe("gemini-3.8-flash-high");
      expect(status.models?.availableModelIds).toContain("gemini-4-argon-medium");
      expect((status.terminalPromptUsage as { event: { breakdown: { totalTokens: number } } }).event.breakdown.totalTokens).toBe(125);

      const turn2 = runtime.startTurn({ requestId: "req-2", text: "second turn" });
      const chunks2: string[] = [];
      for await (const event of turn2.events) {
        if (event.type === "text_delta" && event.stream === "output") chunks2.push(event.text);
      }
      expect(await turn2.result).toEqual({ status: "completed", stopReason: "end_turn" });
      expect(chunks2.join("")).toContain("model:gemini-3.8-flash-high");

      const rpc = (await readFile(logFile, "utf8")).trim().split("\n").map(line => JSON.parse(line));
      expect(rpc.map(m => m.method)).toEqual([
        "initialize",
        "session/new",
        "session/prompt",
        "session/set_model",
        "session/prompt",
      ]);
      expect(rpc[1].params._meta).toEqual({
        antigravity: {
          systemPrompt: { append: "Follow Paperclip instructions." },
          eagerMcpServers: ["paperclip"],
        },
      });
      expect(rpc[1].params.mcpServers).toEqual([{
        type: "http",
        name: "paperclip",
        url: "http://127.0.0.1:41234/mcp",
        headers: [{ name: "Authorization", value: "Bearer tok-123" }],
      }]);
    } finally {
      await runtime.close({ reason: "test" });
    }
  });

  it("calls authenticate with gemini-api-key when GEMINI_API_KEY is present", async () => {
    const { logFile, openOptions } = await makeFixture("ok");
    const runtime = await openAntigravityAcpRuntime(
      openOptions({ launchEnvironment: { PATH: process.env.PATH ?? "/usr/bin:/bin", GEMINI_API_KEY: "AIza-test-key" } }),
      { awaitProviderOwnership: async () => undefined },
    );
    await runtime.close({ reason: "test" });
    const rpc = (await readFile(logFile, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    expect(rpc.slice(0, 3).map(m => m.method)).toEqual(["initialize", "authenticate", "session/new"]);
    expect(rpc[1].params).toEqual({ methodId: "gemini-api-key" });
  });

  it("resumes saved sessions and rejects incompatible saved state", async () => {
    const { stateDirectory, logFile, openOptions } = await makeFixture("ok");
    const runtime1 = await openAntigravityAcpRuntime(openOptions(), { awaitProviderOwnership: async () => undefined });
    const resumeIdentity = await runtime1.identity();
    await runtime1.close({ reason: "test" });

    const runtime2 = await openAntigravityAcpRuntime(openOptions({ resumeIdentity }), { awaitProviderOwnership: async () => undefined });
    expect((await runtime2.identity()).backendSessionId).toBe("sess-ordinary-1");
    await runtime2.close({ reason: "test" });

    const rpc = (await readFile(logFile, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    expect(rpc.some(m => m.method === "session/resume" && m.params.sessionId === "sess-ordinary-1")).toBe(true);

    // Changing readOnly scope invalidates saved session.
    await expect(openAntigravityAcpRuntime(openOptions({ resumeIdentity, readOnly: true }), { awaitProviderOwnership: async () => undefined }))
      .rejects.toBeInstanceOf(AntigravitySavedStateIncompatibleError);

    // Server-side resume failure also surfaces AntigravitySavedStateIncompatibleError.
    const { openOptions: openIncompat, stateDirectory: incompatState } = await makeFixture("resume-incompatible");
    await writeFile(join(incompatState, "antigravity-session.json"), JSON.stringify({
      sessionId: "sess-missing",
      cwd: openIncompat().cwd,
      model: "gemini-4-argon-medium",
      readOnly: false,
    }));
    await expect(openAntigravityAcpRuntime(openIncompat({ resumeIdentity }), { awaitProviderOwnership: async () => undefined }))
      .rejects.toBeInstanceOf(AntigravitySavedStateIncompatibleError);
    void stateDirectory;
  });

  it("enforces readOnly plan mode by switching to plan mode and denying edit permission requests", async () => {
    const { logFile, openOptions } = await makeFixture("plan-permission");
    const runtime = await openAntigravityAcpRuntime(openOptions({ readOnly: true }), { awaitProviderOwnership: async () => undefined });
    try {
      const turn = runtime.startTurn({ requestId: "req-plan", text: "inspect repo" });
      const chunks: string[] = [];
      for await (const event of turn.events) {
        if (event.type === "text_delta" && event.stream === "output") chunks.push(event.text);
      }
      expect(await turn.result).toEqual({ status: "completed", stopReason: "end_turn" });
      expect(chunks.join("")).toBe("plan-checked:deny");
      const rpc = (await readFile(logFile, "utf8")).trim().split("\n").map(line => JSON.parse(line));
      expect(rpc.some(m => m.method === "session/set_mode" && m.params.modeId === "plan")).toBe(true);
    } finally {
      await runtime.close({ reason: "test" });
    }
  });

  it("classifies provider quota refusals, handles cancellation, and reports process loss", async () => {
    const quotaFx = await makeFixture("quota");
    const quotaRt = await openAntigravityAcpRuntime(quotaFx.openOptions(), { awaitProviderOwnership: async () => undefined });
    const onTerminalSessionFailure = vi.fn();
    const quotaTurn = quotaRt.startTurn({ requestId: "req-quota", text: "hi", onTerminalSessionFailure });
    for await (const _ of quotaTurn.events) { /* drain */ }
    const quotaRes = await quotaTurn.result;
    expect(quotaRes.status).toBe("failed");
    expect(onTerminalSessionFailure).toHaveBeenCalledWith(expect.objectContaining({ category: "limit" }));
    await quotaRt.close({ reason: "test" });

    const lateQuotaFx = await makeFixture("individual-quota-late");
    const lateQuotaRt = await openAntigravityAcpRuntime(lateQuotaFx.openOptions(), { awaitProviderOwnership: async () => undefined });
    const onLateTerminalSessionFailure = vi.fn();
    const beforeMs = Date.now();
    const lateQuotaTurn = lateQuotaRt.startTurn({ requestId: "req-late-quota", text: "hi", onTerminalSessionFailure: onLateTerminalSessionFailure });
    for await (const _ of lateQuotaTurn.events) { /* drain */ }
    const lateQuotaRes = await lateQuotaTurn.result;
    expect(lateQuotaRes.status).toBe("failed");
    expect(onLateTerminalSessionFailure).toHaveBeenCalledWith(expect.objectContaining({
      category: "limit",
      provider: expect.objectContaining({ kind: "quota_exhausted", retryAfterSeconds: 19 * 60 + 41 }),
    }));
    const terminal = acpxTerminalResult(lateQuotaRes, "antigravity", {}, onLateTerminalSessionFailure.mock.calls[0]?.[0]);
    const providerFailure = (terminal.error as Record<string, unknown> | undefined)?.providerFailure as Record<string, unknown> | undefined;
    expect(providerFailure).toMatchObject({
      provider: "antigravity",
      phase: "turn",
      category: "quota_exhausted",
    });
    const retryAtMs = Date.parse(String(providerFailure?.retryAt ?? ""));
    expect(retryAtMs).toBeGreaterThanOrEqual(beforeMs + (19 * 60 + 41) * 1000 - 5_000);
    expect(retryAtMs).toBeLessThanOrEqual(Date.now() + (19 * 60 + 41) * 1000 + 5_000);
    await lateQuotaRt.close({ reason: "test" });

    const verificationFx = await makeFixture("verification-required");
    const verificationRt = await openAntigravityAcpRuntime(verificationFx.openOptions(), { awaitProviderOwnership: async () => undefined });
    const onVerificationFailure = vi.fn();
    const verificationTurn = verificationRt.startTurn({ requestId: "req-verify", text: "hi", onTerminalSessionFailure: onVerificationFailure });
    for await (const _ of verificationTurn.events) { /* drain */ }
    const verificationRes = await verificationTurn.result;
    expect(verificationRes).toMatchObject({ status: "failed", error: { code: "ANTIGRAVITY_AUTH_REQUIRED", retryable: false } });
    expect(onVerificationFailure).toHaveBeenCalledWith(expect.objectContaining({
      category: "access",
      provider: expect.objectContaining({ kind: "authentication", status: "VALIDATION_REQUIRED" }),
    }));
    const verificationTerminal = acpxTerminalResult(verificationRes, "antigravity", {}, onVerificationFailure.mock.calls[0]?.[0]);
    expect((verificationTerminal.error as Record<string, unknown> | undefined)?.providerFailure).toMatchObject({
      provider: "antigravity",
      phase: "turn",
      category: "authentication",
      providerCode: "VALIDATION_REQUIRED",
      retryability: "requires_action",
    });
    await verificationRt.close({ reason: "test" });

    const licenseFx = await makeFixture("license-required");
    const licenseRt = await openAntigravityAcpRuntime(licenseFx.openOptions(), { awaitProviderOwnership: async () => undefined });
    const onLicenseFailure = vi.fn();
    const licenseTurn = licenseRt.startTurn({ requestId: "req-license", text: "hi", onTerminalSessionFailure: onLicenseFailure });
    for await (const _ of licenseTurn.events) { /* drain */ }
    const licenseRes = await licenseTurn.result;
    expect(licenseRes).toMatchObject({ status: "failed", error: { code: "ANTIGRAVITY_AUTH_REQUIRED", retryable: false } });
    expect(onLicenseFailure).toHaveBeenCalledWith(expect.objectContaining({
      category: "access",
      provider: expect.objectContaining({ kind: "authentication" }),
    }));
    const licenseTerminal = acpxTerminalResult(licenseRes, "antigravity", {}, onLicenseFailure.mock.calls[0]?.[0]);
    expect((licenseTerminal.error as Record<string, unknown> | undefined)?.providerFailure).toMatchObject({
      provider: "antigravity",
      phase: "turn",
      category: "authentication",
      retryability: "requires_action",
    });
    await licenseRt.close({ reason: "test" });

    const licenseProseFx = await makeFixture("license-prose");
    const licenseProseRt = await openAntigravityAcpRuntime(licenseProseFx.openOptions(), { awaitProviderOwnership: async () => undefined });
    const onLicenseProseFailure = vi.fn();
    const licenseProseTurn = licenseProseRt.startTurn({ requestId: "req-license-prose", text: "hi", onTerminalSessionFailure: onLicenseProseFailure });
    for await (const _ of licenseProseTurn.events) { /* drain */ }
    expect(await licenseProseTurn.result).toEqual({ status: "completed", stopReason: "end_turn" });
    expect(onLicenseProseFailure).not.toHaveBeenCalled();
    await licenseProseRt.close({ reason: "test" });

    const cancelFx = await makeFixture("cancel");
    const cancelRt = await openAntigravityAcpRuntime(cancelFx.openOptions(), { awaitProviderOwnership: async () => undefined });
    const cancelTurn = cancelRt.startTurn({ requestId: "req-cancel", text: "slow" });
    await cancelTurn.promptStarted;
    await cancelTurn.cancel();
    expect(await cancelTurn.result).toEqual({ status: "cancelled", stopReason: "cancelled" });
    await cancelRt.close({ reason: "test" });

    const crashFx = await makeFixture("crash");
    const crashRt = await openAntigravityAcpRuntime(crashFx.openOptions(), { awaitProviderOwnership: async () => undefined });
    const crashTurn = crashRt.startTurn({ requestId: "req-crash", text: "boom" });
    expect(await crashTurn.result).toMatchObject({ status: "failed", error: { code: "ACPX_PROVIDER_PROCESS_LOST", retryable: true } });
    await crashRt.close({ reason: "test" });
  });

  it("fails closed on version mismatch, missing systemPrompt capability, or auth error during session/new", async () => {
    const wrongVer = await makeFixture("wrong-version");
    await expect(openAntigravityAcpRuntime(wrongVer.openOptions(), { awaitProviderOwnership: async () => undefined }))
      .rejects.toThrow(AntigravityAcpError);

    const noSys = await makeFixture("no-system-prompt");
    await expect(openAntigravityAcpRuntime(noSys.openOptions(), { awaitProviderOwnership: async () => undefined }))
      .rejects.toThrow(AntigravityAcpError);

    const authReq = await makeFixture("auth-required");
    await expect(openAntigravityAcpRuntime(authReq.openOptions(), { awaitProviderOwnership: async () => undefined }))
      .rejects.toMatchObject({ code: "ANTIGRAVITY_AUTH_REQUIRED" });
  });

  it("wraps interactive approval requests as AcpPermissionRequest compatible with normalizeAcpxPermission", async () => {
    const { openOptions } = await makeFixture("interactive-permission");
    const runtime = await openAntigravityAcpRuntime(
      openOptions({ permissionMode: "approve-reads", permissionPolicy: { defaultAction: "escalate" } }),
      { awaitProviderOwnership: async () => undefined },
    );
    try {
      const seenTitles: string[] = [];
      let deliveredBeforeDecision = false;
      let deliveryPromise: Promise<void> | undefined;
      const turn = runtime.startTurn({
        requestId: "req-approve",
        text: "edit file",
        onPermissionRequest: async (request, context) => {
          deliveryPromise = context.responseDelivery;
          void context.responseDelivery?.then(() => { deliveredBeforeDecision = true; });
          await new Promise(resolve => setTimeout(resolve, 15));
          expect(deliveredBeforeDecision).toBe(false);
          const normalized = normalizeAcpxPermission(request, { provider: "antigravity" });
          seenTitles.push(normalized.title);
          return normalized.resolve({ action: "accept" });
        },
      });
      const chunks: string[] = [];
      for await (const event of turn.events) {
        if (event.type === "text_delta" && event.stream === "output") chunks.push(event.text);
      }
      expect(await turn.result).toEqual({ status: "completed", stopReason: "end_turn" });
      await expect(deliveryPromise).resolves.toBeUndefined();
      expect(seenTitles).toEqual(["Write file"]);
      expect(chunks.join("")).toBe("plan-checked:allow");
    } finally {
      await runtime.close({ reason: "test" });
    }

    // Rejects responseDelivery when the CLI exits before the approval reply can be sent.
    const exitFx = await makeFixture("permission-exit");
    const exitRt = await openAntigravityAcpRuntime(
      exitFx.openOptions({ permissionMode: "approve-reads", permissionPolicy: { defaultAction: "escalate" } }),
      { awaitProviderOwnership: async () => undefined },
    );
    try {
      let exitDelivery: Promise<void> | undefined;
      const turn = exitRt.startTurn({
        requestId: "req-approve-lost",
        text: "edit file",
        onPermissionRequest: async (_request, context) => {
          exitDelivery = context.responseDelivery;
          await new Promise(resolve => setTimeout(resolve, 100));
          return { outcome: "allow_once" };
        },
      });
      expect(await turn.result).toMatchObject({ status: "failed", error: { code: "ACPX_PROVIDER_PROCESS_LOST" } });
      await expect(exitDelivery).rejects.toThrow();
    } finally {
      await exitRt.close({ reason: "test" });
    }
  });

  it("fails closed when model selection or read-only plan mode is not confirmed, and aborts on plan-mode drift", async () => {
    const modelFx = await makeFixture("model-unconfirmed");
    await expect(openAntigravityAcpRuntime(
      modelFx.openOptions({ profile: { ...QUALIFIED_ACPX_PROFILES.antigravity, reportedModelId: "gemini-3.8-flash-high", qualificationModel: "gemini-3.8-flash-high" } }),
      { awaitProviderOwnership: async () => undefined, readbackTimeoutMs: 100 },
    )).rejects.toMatchObject({ code: "ANTIGRAVITY_MODEL_UNAVAILABLE" });

    const planFx = await makeFixture("plan-unconfirmed");
    await expect(openAntigravityAcpRuntime(
      planFx.openOptions({ readOnly: true }),
      { awaitProviderOwnership: async () => undefined, readbackTimeoutMs: 100 },
    )).rejects.toMatchObject({ code: "ANTIGRAVITY_MODE_UNAVAILABLE" });

    const driftFx = await makeFixture("plan-drift");
    const driftRt = await openAntigravityAcpRuntime(
      driftFx.openOptions({ readOnly: true }),
      { awaitProviderOwnership: async () => undefined, readbackTimeoutMs: 500 },
    );
    try {
      const turn = driftRt.startTurn({ requestId: "req-drift", text: "inspect" });
      expect(await turn.result).toMatchObject({ status: "failed", error: { code: "ANTIGRAVITY_MODE_DRIFT", retryable: false } });
    } finally {
      await driftRt.close({ reason: "test" });
    }
  });

  it("preserves an existing saved antigravity-session.json when restore startup fails", async () => {
    const { openOptions, stateDirectory } = await makeFixture("resume-auth-fail");
    const saved = {
      sessionId: "sess-preserved-1",
      cwd: openOptions().cwd,
      model: "gemini-4-argon-medium",
      readOnly: false,
    };
    await writeFile(join(stateDirectory, "antigravity-session.json"), JSON.stringify(saved));
    await expect(openAntigravityAcpRuntime(openOptions({ resumeIdentity: { acpxRecordId: "saved", backendSessionId: saved.sessionId, agentSessionId: saved.sessionId } }), { awaitProviderOwnership: async () => undefined }))
      .rejects.toMatchObject({ code: "ANTIGRAVITY_AUTH_REQUIRED" });
    const after = JSON.parse(await readFile(join(stateDirectory, "antigravity-session.json"), "utf8"));
    expect(after).toEqual(saved);
  });

  it("propagates retirement failure instead of reporting cancelled when Stop cannot confirm shutdown", async () => {
    const { openOptions } = await makeFixture("cancel-hang");
    let spawnedChild: ChildProcess | undefined;
    const base = openOptions();
    const wrappedCommand = {
      ...base.command,
      spawn: (...args: Parameters<typeof base.command.spawn>) => {
        const child = base.command.spawn(...args);
        spawnedChild = child;
        return child;
      },
    };
    const runtime = await openAntigravityAcpRuntime(
      { ...base, command: wrappedCommand },
      { awaitProviderOwnership: async () => undefined, cancelGraceMs: 50 },
    );
    const realKill = process.kill.bind(process);
    let blockProof = true;
    const killSpy = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (blockProof && spawnedChild?.pid && pid === -spawnedChild.pid && signal === 0) {
        throw Object.assign(new Error("controlled process-state uncertainty"), { code: "EACCES" });
      }
      return realKill(pid, signal);
    });
    try {
      const managed = withAcpxTurnCancellation(
        runtime.startTurn({ requestId: "req-unretired", text: "hang forever" }),
        reason => runtime.close({ reason }),
        500,
      );
      await managed.promptStarted;
      await expect(managed.cancel({ reason: "stop" })).rejects.toThrow();
      await expect(managed.result).rejects.toThrow();
    } finally {
      blockProof = false;
      if (spawnedChild?.pid) {
        try { realKill(-spawnedChild.pid, "SIGKILL"); } catch {}
      }
      killSpy.mockRestore();
      await runtime.close({ reason: "cleanup" }).catch(() => undefined);
    }
  }, 15_000);

  it("passes AcpxRuntimeHost admission and resume for ordinary turns without a provider mode", async () => {
    const { root, cwd, logFile, openOptions } = await makeFixture("ok");
    const runtimeDirectory = join(root, "runtime");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(runtimeDirectory, { recursive: true });
    const baseCommand = openOptions().command;
    let capturedBridge: { url: string; bearerToken?: string } | null = null;
    const dependencies = {
      verifyInstallation: async () => ({
        commandDigest: QUALIFIED_ACPX_PROFILES.antigravity.commandDigest,
        agentServerPackageJsonPath: null,
        agentRuntimePackageJsonPath: null,
        openCommand: async () => baseCommand,
      }),
      openRuntime: (opts: AcpxRuntimePortOpenOptions) => {
        const paperclipServer = opts.mcpServers.find(server => "url" in server && server.name === "paperclip");
        if (paperclipServer && "url" in paperclipServer) capturedBridge = { url: paperclipServer.url, bearerToken: paperclipServer.bearerToken };
        return openAntigravityAcpRuntime(opts, { awaitProviderOwnership: async () => undefined });
      },
      reportRetainedCleanupFailure: () => undefined,
    };
    const hostOptions = {
      runtimeDirectory,
      normalizedSessionId: "antigravity-ordinary-host-session",
      workingDirectory: cwd,
      agent: "antigravity" as const,
      model: "gemini-4-argon-medium",
      permissionMode: "approve-all" as const,
      environment: { GEMINI_API_KEY: "test-antigravity-key" },
      semanticTools: {
        tools: [{
          name: "sample_tool",
          description: "Sample tool.",
          inputSchema: {
            type: "object",
            description: "Verbose schema description.",
            properties: {
              title: { type: "string", description: "Verbose property description.", minLength: 1 },
            },
            additionalProperties: false,
          },
        }],
        handler: async () => ({ ok: true }),
      },
    };

    const first = await AcpxRuntimeHost.open(hostOptions, dependencies);
    let expectedIdentity: ReturnType<typeof acpxProviderSessionIdentity>;
    try {
      expect(first.identity().mode).toBeUndefined();
      expect(first.identity().backendSessionId).toBe("sess-ordinary-1");
      const timing = first.bootstrapTiming();
      expect(timing.totalMs).toBeGreaterThanOrEqual(0);
      expect(timing.spans.map(span => span.name)).toEqual(
        expect.arrayContaining([
          "acpx.verify_installation",
          "acpx.sandbox",
          "acpx.credential",
          "acpx.configuration",
          "acpx.command_and_bridge",
          "acpx.spawn",
          "acpx.initialize",
          "acpx.session_open",
          "acpx.runtime_open",
          "acpx.identity",
        ]),
      );
      for (const span of timing.spans) {
        expect(span.startOffsetMs).toBeGreaterThanOrEqual(0);
        expect(span.durationMs).toBeGreaterThanOrEqual(0);
      }
      expectedIdentity = acpxProviderSessionIdentity(first.identity(), first.binding());
      expect(expectedIdentity.mode).toBeUndefined();
      expect(capturedBridge).not.toBeNull();
      const listResponse = await fetch(capturedBridge!.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${capturedBridge!.bearerToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      const listed = ((await listResponse.json()) as { result: { tools: Array<{ name: string; inputSchema: Record<string, unknown> }> } }).result.tools;
      const sample = listed.find(tool => tool.name === "paperclip_sample_tool" || tool.name === "sample_tool");
      expect(sample?.inputSchema).toEqual({ type: "object", properties: { title: { type: "string" } } });
      const finish = listed.find(tool => tool.name === "paperclip_finish");
      expect(finish).toBeDefined();
      expect(JSON.stringify(finish!.inputSchema).length).toBeLessThan(3_500);
    } finally {
      await first.close({ reason: "first turn done" });
    }

    const resumed = await AcpxRuntimeHost.open(
      { ...hostOptions, expectedIdentity },
      dependencies,
    );
    try {
      expect(resumed.identity().mode).toBeUndefined();
      expect(resumed.identity().backendSessionId).toBe("sess-ordinary-1");
    } finally {
      await resumed.close({ reason: "resumed turn done" });
    }

    const rpcLog = (await readFile(logFile, "utf8"))
      .trim()
      .split("\n")
      .map(line => JSON.parse(line) as { method?: string; params?: { sessionId?: string } });
    expect(rpcLog.filter(entry => entry.method === "session/new")).toHaveLength(1);
    expect(rpcLog.filter(entry => entry.method === "session/resume")).toEqual([
      expect.objectContaining({
        method: "session/resume",
        params: expect.objectContaining({ sessionId: "sess-ordinary-1" }),
      }),
    ]);

    // Verify AcpxRuntimeHost reserves budget for attached stdio MCP servers so a
    // multi-server Antigravity launch with a large catalog still keeps lifecycle tools.
    const { createHash } = await import("node:crypto");
    const { PAPERCLIP_SEMANTIC_ACTION_CATALOG } = await import("../../catalog/semantic-action-catalog.js");
    const { antigravityBridgeToolListBudget, estimateToolListBytes } = await import("../tool-list-budget.js");
    const { STDIO_MCP_BINDINGS_ENV } = await import("../stdio-mcp.js");
    const largeRuntimeDirectory = join(root, "host-large-catalog-runtime");
    await mkdir(largeRuntimeDirectory, { recursive: true });
    const fakeStdioBin = join(root, "fake-stdio-mcp.sh");
    await writeFile(fakeStdioBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const fakeStdioSha = `sha256:${createHash("sha256").update(await readFile(fakeStdioBin)).digest("hex")}`;
    const multiServerBudget = antigravityBridgeToolListBudget(1);
    const largeTools = [
      ...Array.from({ length: 45 }, (_, index) => ({
        name: `slack_tool_${index}`,
        description: `Slack operation ${index}.`,
        inputSchema: { type: "object", properties: { channel: { type: "string" }, text: { type: "string" }, endpointId: { type: "string" } } },
      })),
      ...PAPERCLIP_SEMANTIC_ACTION_CATALOG.map(action => ({
        name: action.operationId,
        description: action.description,
        inputSchema: action.inputSchema as Record<string, unknown>,
      })),
    ];
    let capturedServerCount = 0;
    capturedBridge = null;
    const multiServerHost = await AcpxRuntimeHost.open({
      ...hostOptions,
      runtimeDirectory: largeRuntimeDirectory,
      normalizedSessionId: "antigravity-multi-server-budget-session",
      assignedMcpTransport: "prp",
      environment: {
        ...hostOptions.environment,
        PAPERCLIP_NATIVE_MCP_PROXY: fakeStdioBin,
        [STDIO_MCP_BINDINGS_ENV]: JSON.stringify([{
          name: "external_docs",
          command: fakeStdioBin,
          args: [],
          env: {},
          sha256: fakeStdioSha,
          serialResource: fakeStdioBin,
        }]),
      },
      semanticTools: { tools: largeTools, handler: async () => ({ ok: true }) },
    }, {
      ...dependencies,
      openRuntime: (opts: AcpxRuntimePortOpenOptions) => {
        capturedServerCount = opts.mcpServers.length;
        return dependencies.openRuntime(opts);
      },
    });
    try {
      expect(capturedServerCount).toBe(2);
      expect(capturedBridge).not.toBeNull();
      const largeListResponse = await fetch(capturedBridge!.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${capturedBridge!.bearerToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      const largeListed = ((await largeListResponse.json()) as { result: { tools: Array<{ name: string; inputSchema: Record<string, unknown> }> } }).result.tools;
      expect(estimateToolListBytes(largeListed, multiServerBudget.perToolOverheadBytes))
        .toBeLessThanOrEqual(multiServerBudget.maxBytes);
      const largeNames = new Set(largeListed.map(tool => tool.name));
      expect(largeNames.has("paperclip_finish")).toBe(true);
      expect(largeNames.has("paperclip_block")).toBe(true);
      expect(largeNames.has("request_human_input")).toBe(true);
    } finally {
      await multiServerHost.close({ reason: "multi-server budget turn done" });
    }
  });

  it("rejects non-empty provider mode passed directly to openAntigravityAcpRuntime", async () => {
    const { openOptions } = await makeFixture("ok");
    await expect(
      openAntigravityAcpRuntime(openOptions({ mode: "swarm" }), { awaitProviderOwnership: async () => undefined }),
    ).rejects.toThrow(/provider mode|ordinary/i);
  });

  it("still sends session/set_model when configOptions or models.currentModelId disagrees", async () => {
    for (const scenario of ["disagreeing-config", "disagreeing-reported-model"] as const) {
      const { logFile, openOptions } = await makeFixture(scenario);
      const runtime = await openAntigravityAcpRuntime(openOptions(), { awaitProviderOwnership: async () => undefined });
      try {
        const rpc = (await readFile(logFile, "utf8")).trim().split("\n").map(line => JSON.parse(line));
        expect(rpc.map(m => m.method)).toEqual(["initialize", "session/new", "session/set_model"]);
      } finally {
        await runtime.close({ reason: "test" });
      }
    }
  });

  it("skips session/set_mode when resumed readOnly session already confirms plan mode and still enforces drift", async () => {
    const { cwd, logFile, stateDirectory, openOptions } = await makeFixture("resume-already-plan");
    await writeFile(
      join(stateDirectory, "antigravity-session.json"),
      JSON.stringify({ sessionId: "sess-plan-1", cwd, model: "gemini-4-argon-medium", readOnly: true }),
      "utf8",
    );
    const runtime = await openAntigravityAcpRuntime(
      openOptions({
        readOnly: true,
        resumeIdentity: {
          acpxRecordId: "sess-plan-1",
          backendSessionId: "sess-plan-1",
          agentSessionId: "sess-plan-1",
        },
      }),
      { awaitProviderOwnership: async () => undefined },
    );
    try {
      const rpc = (await readFile(logFile, "utf8")).trim().split("\n").map(line => JSON.parse(line));
      expect(rpc.map(m => m.method)).toEqual(["initialize", "session/resume"]);
      const turn = runtime.startTurn({ requestId: "req-drift-resumed", text: "inspect" });
      expect(await turn.result).toMatchObject({ status: "failed", error: { code: "ANTIGRAVITY_MODE_DRIFT", retryable: false } });
    } finally {
      await runtime.close({ reason: "test" });
    }
  });

  it("skips redundant model config_option in family+level fallback when model family already matches", async () => {
    const { logFile, openOptions } = await makeFixture("set-model-unsupported-same-family");
    const baseOptions = openOptions();
    const runtime = await openAntigravityAcpRuntime(
      openOptions({
        profile: { ...baseOptions.profile, reportedModelId: "gemini-4-argon-low" },
      }),
      { awaitProviderOwnership: async () => undefined },
    );
    try {
      const rpc = (await readFile(logFile, "utf8")).trim().split("\n").map(line => JSON.parse(line));
      const configCalls = rpc.filter(m => m.method === "session/set_config_option");
      expect(configCalls.map(m => [m.params.configId, m.params.value])).toEqual([
        ["model", "gemini-4-argon-low"],
        ["thought_level", "low"],
      ]);
    } finally {
      await runtime.close({ reason: "test" });
    }
  });

  it("propagates eagerMcpServers only for runner-owned servers across session/new and session/resume without pre-prompt polling delay", async () => {
    const { root, logFile, openOptions } = await makeFixture("ok");
    const antigravityStateDirectory = join(root, "missing-agy-state");
    const mixedServers: AcpxRuntimePortOpenOptions["mcpServers"] = [
      { name: "external-stdio", command: "node", args: ["server.js"], env: {}, runnerOwned: false },
      { name: "external-http", url: "https://mcp.example.test/mcp", bearerToken: "ext-tok", runnerOwned: false },
      { name: "paperclip", url: "http://127.0.0.1:41234/mcp", bearerToken: "tok-123", runnerOwned: true },
    ];
    const runtime1 = await openAntigravityAcpRuntime(
      openOptions({ antigravityStateDirectory, mcpServers: mixedServers }),
      { awaitProviderOwnership: async () => undefined },
    );
    let identity;
    try {
      identity = await runtime1.identity();
      const startedAt = performance.now();
      const turn = runtime1.startTurn({ requestId: "req-eager-1", text: "ping" });
      for await (const _ of turn.events) {}
      expect(await turn.result).toEqual({ status: "completed", stopReason: "end_turn" });
      expect(performance.now() - startedAt).toBeLessThan(2_000);
    } finally {
      await runtime1.close({ reason: "test" });
    }

    const runtime2 = await openAntigravityAcpRuntime(
      openOptions({ antigravityStateDirectory, resumeIdentity: identity, mcpServers: mixedServers }),
      { awaitProviderOwnership: async () => undefined },
    );
    await runtime2.close({ reason: "test" });

    const rpc = (await readFile(logFile, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    const sessionNew = rpc.find(m => m.method === "session/new");
    const sessionResume = rpc.find(m => m.method === "session/resume");
    expect(sessionNew.params._meta).toEqual({
      antigravity: {
        systemPrompt: { append: "Follow Paperclip instructions." },
        eagerMcpServers: ["paperclip"],
      },
    });
    expect(sessionResume.params._meta).toEqual({
      antigravity: {
        systemPrompt: { append: "Follow Paperclip instructions." },
        eagerMcpServers: ["paperclip"],
      },
    });

    const externalOnly = await makeFixture("ok");
    const runtime3 = await openAntigravityAcpRuntime(
      externalOnly.openOptions({
        mcpServers: [{ name: "paperclip", url: "http://127.0.0.1:41234/mcp", bearerToken: "ext", runnerOwned: false }],
      }),
      { awaitProviderOwnership: async () => undefined },
    );
    await runtime3.close({ reason: "test" });
    const runtime4 = await openAntigravityAcpRuntime(
      externalOnly.openOptions({
        mcpServers: [{ name: "external-stdio", command: "node", args: ["server.js"], env: {}, runnerOwned: false }],
        systemInstructions: "",
      }),
      { awaitProviderOwnership: async () => undefined },
    );
    await runtime4.close({ reason: "test" });
    const extSessions = (await readFile(externalOnly.logFile, "utf8")).trim().split("\n").map(line => JSON.parse(line)).filter(m => m.method === "session/new");
    expect(extSessions[0].params._meta).toEqual({
      antigravity: { systemPrompt: { append: "Follow Paperclip instructions." } },
    });
    expect(extSessions[1].params._meta).toBeUndefined();
  });

  it("cancels a pre-aborted turn without dispatching session/prompt or session/cancel", async () => {
    const { logFile, openOptions } = await makeFixture("ok");
    const runtime = await openAntigravityAcpRuntime(openOptions(), { awaitProviderOwnership: async () => undefined });
    try {
      const controller = new AbortController();
      controller.abort();
      const markDispatched = vi.fn();
      const turn = runtime.startTurn({ requestId: "req-pre-aborted", text: "never send", signal: controller.signal, dispatchJournal: { markReceived: () => true, markDispatched } });
      await turn.promptStarted;
      for await (const _ of turn.events) {}
      expect(await turn.result).toEqual({ status: "cancelled", stopReason: "cancelled" });
      await turn.cancel();
      expect(markDispatched).not.toHaveBeenCalled();
      const followUp = runtime.startTurn({ requestId: "req-after-pre-abort", text: "still works" });
      for await (const _ of followUp.events) {}
      expect(await followUp.result).toEqual({ status: "completed", stopReason: "end_turn" });
      const rpc = (await readFile(logFile, "utf8")).trim().split("\n").map(line => JSON.parse(line));
      expect(rpc.filter(m => m.method === "session/cancel")).toEqual([]);
      expect(rpc.filter(m => m.method === "session/prompt").map(m => m.params.prompt)).toEqual([[{ type: "text", text: "still works" }]]);
    } finally {
      await runtime.close({ reason: "test" });
    }
  });
});
