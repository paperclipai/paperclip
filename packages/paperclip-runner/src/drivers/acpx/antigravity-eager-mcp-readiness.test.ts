import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openAntigravityAcpRuntime } from "./antigravity-acp-runtime.js";
import { ANTIGRAVITY_RUNTIME_VERSION } from "./generated-profiles.js";
import { QUALIFIED_ACPX_PROFILES } from "./qualified-profiles.js";
import type { AcpxRuntimePortOpenOptions } from "./runtime-host.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function makeFixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "paperclip-antigravity-eager-mcp-")));
  roots.push(root);
  const cwd = join(root, "workspace");
  const stateDirectory = join(root, "state");
  await mkdir(cwd, { recursive: true });
  await mkdir(stateDirectory, { recursive: true });
  const logFile = join(root, "rpc-log.jsonl");
  const peer = join(root, "fake-agy-eager-mcp.cjs");

  await writeFile(peer, `
const fs = require('node:fs');
const readline = require('node:readline');
const logFile = process.argv[2];
const write = msg => process.stdout.write(JSON.stringify(msg) + '\\n');
const log = msg => fs.appendFileSync(logFile, JSON.stringify(msg) + '\\n');
const configOptions = () => [
  { id: 'model', category: 'model', currentValue: 'gemini-4-argon' },
  { id: 'thought_level', category: 'thought_level', currentValue: 'medium' },
  { id: 'mode', category: 'mode', currentValue: 'default' },
];
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  log(msg);
  if (msg.method === undefined) return;
  const { id, method, params = {} } = msg;
  if (method === 'initialize') {
    write({
      jsonrpc: '2.0', id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'Antigravity ACP Server', version: ${JSON.stringify(ANTIGRAVITY_RUNTIME_VERSION)} },
        agentCapabilities: { loadSession: true, _meta: { antigravity: { systemPrompt: { append: true } } } },
      },
    });
    return;
  }
  if (method === 'session/new' || method === 'session/resume') {
    write({
      jsonrpc: '2.0', id,
      result: {
        sessionId: method === 'session/resume' ? params.sessionId : 'sess-eager-1',
        models: {
          currentModelId: 'gemini-4-argon-medium',
          availableModels: [{ modelId: 'gemini-4-argon-medium' }],
        },
        configOptions: configOptions(),
      },
    });
    return;
  }
  if (method === 'session/prompt') {
    const text = params.prompt?.[0]?.text ?? '';
    write({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'echo:' + text } } },
    });
    write({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } });
    return;
  }
  if (method === 'session/cancel') return;
  write({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
});
`);

  const openOptions = (overrides: Partial<AcpxRuntimePortOpenOptions> = {}): AcpxRuntimePortOpenOptions => ({
    profile: { ...QUALIFIED_ACPX_PROFILES.antigravity, reportedModelId: "gemini-4-argon-medium", qualificationModel: "gemini-4-argon-medium" },
    cwd,
    stateDirectory,
    providerSessionKey: "sess-key-eager",
    permissionMode: "approve-all",
    permissionPolicy: { defaultAction: "approve" },
    credentialFenceFds: null,
    activateCredentialFenceOwner: null,
    launchEnvironment: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    mcpServers: [{ name: "paperclip", url: "http://127.0.0.1:41234/mcp", bearerToken: "tok-123", runnerOwned: true }],
    paperclipTools: ["get_task_context"],
    systemInstructions: "Follow Paperclip instructions.",
    command: {
      spawn: (_args, opts) => spawn(process.execPath, [peer, logFile], { cwd: opts?.cwd, env: opts?.env, stdio: "pipe", detached: true }),
      close: async () => undefined,
    } as AcpxRuntimePortOpenOptions["command"],
    retainFailedAdmissionCleanup: () => undefined,
    ...overrides,
  });

  return { root, cwd, stateDirectory, logFile, openOptions };
}

describe("openAntigravityAcpRuntime eager MCP readiness", () => {
  it("propagates eagerMcpServers only for runner-owned servers across session/new and session/resume without pre-prompt polling delay", async () => {
    const { root, logFile, openOptions } = await makeFixture();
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

    const externalOnly = await makeFixture();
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
    const { logFile, openOptions } = await makeFixture();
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
      expect(runtime.backgroundTaskState?.()).toEqual({ live: 0 });
      const followUp = runtime.startTurn({ requestId: "req-after-pre-abort", text: "still works" });
      for await (const _ of followUp.events) {}
      expect(await followUp.result).toEqual({ status: "completed", stopReason: "end_turn" });
      expect(runtime.backgroundTaskState?.()).toEqual({ live: 0 });
      const rpc = (await readFile(logFile, "utf8")).trim().split("\n").map(line => JSON.parse(line));
      expect(rpc.filter(m => m.method === "session/cancel")).toEqual([]);
      expect(rpc.filter(m => m.method === "session/prompt").map(m => m.params.prompt)).toEqual([[{ type: "text", text: "still works" }]]);
    } finally {
      await runtime.close({ reason: "test" });
    }
  });
});
