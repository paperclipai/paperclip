import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeAcpFormElicitation } from "./acp-question-adapter.js";
import { openAntigravityAcpRuntime } from "./antigravity-acp-runtime.js";
import { openAntigravitySwarmRuntime } from "./antigravity-swarm-runtime.js";
import { CodexAcpxDriver } from "./codex-acpx-driver.js";
import { ANTIGRAVITY_RUNTIME_VERSION } from "./generated-profiles.js";
import { acpxProfileActivity } from "./profile-activity.js";
import { QUALIFIED_ACPX_PROFILES } from "./qualified-profiles.js";
import { deliverAcpxResponse, requireAcpxResponseDelivery } from "./response-delivery.js";
import { AcpxRuntimeHost, type AcpxRuntimePortOpenOptions } from "./runtime-host.js";

const SWARM_FIXTURE = new URL("../../../test-fixtures/antigravity-cli/fake-agy-acp.mjs", import.meta.url).pathname;
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function makeFixture(scenario: string) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "paperclip-antigravity-elicitation-")));
  roots.push(root);
  const cwd = join(root, "workspace");
  const stateDirectory = join(root, "state");
  await mkdir(cwd, { recursive: true });
  await mkdir(stateDirectory, { recursive: true });
  const logFile = join(root, "rpc-log.jsonl");
  const peer = join(root, "fake-agy-elicitation.cjs");

  await writeFile(peer, `
const fs = require('node:fs');
const readline = require('node:readline');
const scenario = process.argv[2];
const logFile = process.argv[3];
const write = msg => process.stdout.write(JSON.stringify(msg) + '\\n');
const log = msg => fs.appendFileSync(logFile, JSON.stringify(msg) + '\\n');
let currentModel = 'gemini-4-argon';
let currentLevel = 'medium';
let currentMode = 'default';
let pendingElicitation = null;
let pendingPromptId = null;
let sawCancelNotification = false;
let sawElicitationCancel = false;
const maybeFinishCancelledPrompt = () => {
  if (pendingPromptId !== null && sawCancelNotification && sawElicitationCancel) {
    const id = pendingPromptId;
    pendingPromptId = null;
    write({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled', usage: { inputTokens: 12, outputTokens: 4, totalTokens: 16 } } });
  }
};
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
    if (pendingElicitation && msg.id === pendingElicitation.id) {
      const entry = pendingElicitation;
      pendingElicitation = null;
      entry.resolve(msg);
    }
    return;
  }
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
  if (method === 'authenticate') {
    write({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (method === 'session/new') {
    write({
      jsonrpc: '2.0', id,
      result: {
        sessionId: 'sess-elicit-1',
        models: {
          currentModelId: 'gemini-4-argon-medium',
          availableModels: [{ modelId: 'gemini-4-argon-medium' }],
        },
        configOptions: configOptions(),
      },
    });
    return;
  }
  if (method === 'session/cancel') {
    sawCancelNotification = true;
    maybeFinishCancelledPrompt();
    return;
  }
  if (method === 'session/prompt') {
    const sendElicitation = (reqId, reqParams) => new Promise(resolve => {
      pendingElicitation = { id: reqId, resolve };
      write({ jsonrpc: '2.0', id: reqId, method: 'elicitation/create', params: reqParams });
    });

    if (scenario === 'single-select-other') {
      sendElicitation(701, {
        sessionId: params.sessionId,
        mode: 'form',
        message: 'Select a database for this project.',
        elicitationId: 'child-elicit-701',
        _meta: { source: 'subagent', childId: 'sub-1' },
        requestedSchema: {
          type: 'object',
          title: 'Database Choice',
          properties: {
            q0: {
              type: 'string',
              title: 'Database',
              description: 'Primary data store',
              oneOf: [
                { const: 'postgres', title: 'PostgreSQL', description: 'Relational SQL database' },
                { const: 'sqlite', title: 'SQLite', description: 'Embedded file database' },
              ],
            },
            q0_other: {
              type: 'string',
              title: 'Other',
              description: 'Optional custom notes or alternative',
            },
          },
          required: ['q0'],
        },
      }).then(reply => {
        log({ elicitationReply: reply });
        const content = reply.result && reply.result.content ? reply.result.content : {};
        write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'selected:' + JSON.stringify(content) } } } });
        write({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 30, outputTokens: 15, totalTokens: 45 } } });
      });
      return;
    }

    if (scenario === 'multi-select-other') {
      sendElicitation('elicit-multi-1', {
        sessionId: params.sessionId,
        mode: 'form',
        message: 'Pick modules to enable.',
        requestedSchema: {
          type: 'object',
          title: 'Modules',
          properties: {
            q0: {
              type: 'array',
              title: 'Features',
              items: {
                anyOf: [
                  { const: 'auth', title: 'Authentication' },
                  { const: 'billing', title: 'Billing' },
                  { const: 'audit', title: 'Audit Log' },
                ],
              },
            },
            q0_other: {
              type: 'string',
              title: 'Other',
            },
          },
          required: ['q0'],
        },
      }).then(reply => {
        log({ elicitationReply: reply });
        const content = reply.result && reply.result.content ? reply.result.content : {};
        write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'multi:' + JSON.stringify(content) } } } });
        write({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      });
      return;
    }

    if (scenario === 'decline-or-cancel' || scenario === 'unwired-fallback') {
      sendElicitation(702, {
        sessionId: params.sessionId,
        mode: 'form',
        message: 'Confirm deployment target.',
        requestedSchema: {
          type: 'object',
          properties: {
            q0: {
              type: 'string',
              title: 'Environment',
              oneOf: [{ const: 'staging', title: 'Staging' }, { const: 'prod', title: 'Production' }],
            },
          },
          required: ['q0'],
        },
      }).then(reply => {
        log({ elicitationReply: reply });
        const summary = reply.error ? ('fallback:' + reply.error.code) : ('action:' + (reply.result && reply.result.action));
        write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: summary } } } });
        write({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      });
      return;
    }

    if (scenario === 'cancel-mid-elicitation') {
      pendingPromptId = id;
      sendElicitation(703, {
        sessionId: params.sessionId,
        mode: 'form',
        message: 'Waiting for user before proceeding.',
        requestedSchema: {
          type: 'object',
          properties: {
            q0: { type: 'string', title: 'Proceed?', oneOf: [{ const: 'yes', title: 'Yes' }] },
          },
          required: ['q0'],
        },
      }).then(reply => {
        log({ elicitationReply: reply });
        if (reply.result && reply.result.action === 'cancel') {
          sawElicitationCancel = true;
          maybeFinishCancelledPrompt();
        }
      });
      return;
    }

    if (scenario === 'crash-mid-elicitation') {
      sendElicitation(704, {
        sessionId: params.sessionId,
        mode: 'form',
        message: 'Process will exit before answer.',
        requestedSchema: {
          type: 'object',
          properties: {
            q0: { type: 'string', title: 'Choice', oneOf: [{ const: 'a', title: 'A' }] },
          },
          required: ['q0'],
        },
      });
      setTimeout(() => process.exit(11), 30);
      return;
    }

    if (scenario === 'wrong-session-and-url') {
      sendElicitation(705, {
        sessionId: 'sess-other',
        mode: 'form',
        message: 'Wrong session',
        requestedSchema: {
          type: 'object',
          properties: { q0: { type: 'string', title: 'Q', oneOf: [{ const: 'a', title: 'A' }] } },
        },
      }).then(firstReply => {
        log({ firstReply });
        return sendElicitation(706, {
          sessionId: params.sessionId,
          mode: 'url',
          message: 'Unsupported URL mode',
          url: 'https://example.com',
        });
      }).then(secondReply => {
        log({ secondReply });
        write({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      });
      return;
    }

    if (scenario === 'provider-cancel-request') {
      const reqPromise = sendElicitation(707, {
        sessionId: params.sessionId,
        mode: 'form',
        message: 'Provider will cancel this question.',
        requestedSchema: {
          type: 'object',
          properties: { q0: { type: 'string', title: 'Pick', oneOf: [{ const: 'a', title: 'A' }] } },
        },
      });
      setTimeout(() => {
        write({ jsonrpc: '2.0', method: '$/cancelRequest', params: { id: 707 } });
      }, 25);
      reqPromise.then(reply => {
        log({ elicitationReply: reply });
        write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'continued-after-cancel:' + (reply.result && reply.result.action) } } } });
        write({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      });
      return;
    }

    if (scenario === 'steer-during-elicitation') {
      if (pendingElicitation) {
        write({ jsonrpc: '2.0', id, error: { code: -32603, message: "Can't add this prompt to session " + params.sessionId + ": the running prompt is waiting for a permission or question answer; answer it or send session/cancel, then send this prompt again" } });
        return;
      }
      if (pendingPromptId !== null) {
        const steeredText = params.prompt && params.prompt[0] ? params.prompt[0].text : '';
        write({ jsonrpc: '2.0', id: pendingPromptId, result: { stopReason: 'end_turn' } });
        pendingPromptId = id;
        setTimeout(() => {
          write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'steered:' + steeredText } } } });
          write({ jsonrpc: '2.0', id: pendingPromptId, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 } } });
          pendingPromptId = null;
        }, 30);
        return;
      }
      pendingPromptId = id;
      sendElicitation(708, {
        sessionId: params.sessionId,
        mode: 'form',
        message: 'Pick database before continuing.',
        requestedSchema: {
          type: 'object',
          properties: { q0: { type: 'string', title: 'DB', oneOf: [{ const: 'postgres', title: 'Postgres' }] } },
          required: ['q0'],
        },
      }).then(reply => {
        log({ elicitationReply: reply });
        const content = reply.result && reply.result.content ? reply.result.content : {};
        write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answered:' + JSON.stringify(content) + '|' } } } });
        write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'usage_update', used: 100, size: 1000 } } });
        setTimeout(() => {
          if (pendingPromptId === id) {
            pendingPromptId = null;
            write({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 } } });
          }
        }, 120);
      });
      return;
    }

    write({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
    return;
  }
  write({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
});
`);

  const openOptions = (overrides: Partial<AcpxRuntimePortOpenOptions> = {}): AcpxRuntimePortOpenOptions => ({
    profile: { ...QUALIFIED_ACPX_PROFILES.antigravity, reportedModelId: "gemini-4-argon-medium", qualificationModel: "gemini-4-argon-medium" },
    cwd,
    stateDirectory,
    providerSessionKey: "sess-elicit-key",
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

  const readRpcLog = async () =>
    (await readFile(logFile, "utf8")).trim().split("\n").map(line => JSON.parse(line) as Record<string, unknown>);

  return { root, cwd, stateDirectory, logFile, openOptions, readRpcLog };
}

describe("Antigravity ACP elicitation/create contract", () => {
  it("omits elicitation capability when unwired and rejects unsolicited requests cleanly", async () => {
    const fx = await makeFixture("unwired-fallback");
    const runtime = await openAntigravityAcpRuntime(fx.openOptions(), { awaitProviderOwnership: async () => undefined });
    try {
      const onElicitation = vi.fn(async () => ({ action: "accept" as const, content: { q0: "staging" } }));
      const turn = runtime.startTurn({ requestId: "req-unwired", text: "ask", onElicitation });
      const chunks: string[] = [];
      for await (const event of turn.events) {
        if (event.type === "text_delta" && event.stream === "output") chunks.push(event.text);
      }
      expect(await turn.result).toEqual({ status: "completed", stopReason: "end_turn" });
      expect(onElicitation).not.toHaveBeenCalled();
      expect(chunks.join("")).toBe("fallback:-32601");
      const rpc = await fx.readRpcLog();
      const init = rpc.find(entry => entry.method === "initialize") as { params: { clientCapabilities: Record<string, unknown> } };
      expect(init.params.clientCapabilities).toEqual({
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      });
      expect(init.params.clientCapabilities.elicitation).toBeUndefined();
    } finally {
      await runtime.close({ reason: "test" });
    }

    const wiredNoHandlerFx = await makeFixture("unwired-fallback");
    const wiredRuntime = await openAntigravityAcpRuntime(
      wiredNoHandlerFx.openOptions({ elicitationModes: ["form"] }),
      { awaitProviderOwnership: async () => undefined },
    );
    try {
      const turn = wiredRuntime.startTurn({ requestId: "req-no-handler", text: "ask" });
      const chunks: string[] = [];
      for await (const event of turn.events) {
        if (event.type === "text_delta" && event.stream === "output") chunks.push(event.text);
      }
      expect(await turn.result).toEqual({ status: "completed", stopReason: "end_turn" });
      expect(chunks.join("")).toBe("fallback:-32601");
      const rpc = await wiredNoHandlerFx.readRpcLog();
      const init = rpc.find(entry => entry.method === "initialize") as { params: { clientCapabilities: Record<string, unknown> } };
      expect(init.params.clientCapabilities).toEqual({
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        elicitation: { form: {} },
      });
    } finally {
      await wiredRuntime.close({ reason: "test" });
    }
  });

  it("never advertises elicitation in Antigravity swarm runtime even when elicitationModes is provided", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "paperclip-antigravity-swarm-elicit-")));
    roots.push(root);
    const cwd = join(root, "workspace");
    const geminiDirectory = join(root, "agent-home", "antigravity-cli");
    const log = join(root, "swarm-client.jsonl");
    await mkdir(cwd, { recursive: true });
    await mkdir(geminiDirectory, { recursive: true });
    const swarmRuntime = await openAntigravitySwarmRuntime({
      command: {
        spawn: (_args: readonly string[] = [], spawnOptions: Record<string, unknown> = {}) => spawn(process.execPath, [SWARM_FIXTURE, "--gemini-dir", geminiDirectory], {
          ...spawnOptions,
          detached: true,
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env, FAKE_AGY_SCENARIO: "ok", FAKE_AGY_LOG: log },
        }),
        close: async () => undefined,
      },
      profile: { agent: "antigravity", reportedModelId: "gemini-3.8-flash-low", qualificationModel: "gemini-3.8-flash-low" },
      cwd,
      stateDirectory: root,
      antigravityStateDirectory: geminiDirectory,
      providerSessionKey: "swarm-key",
      permissionMode: "approve-reads",
      mode: "swarm",
      elicitationModes: ["form"],
      permissionPolicy: {},
      launchEnvironment: {},
      credentialFenceFds: null,
      activateCredentialFenceOwner: null,
      systemInstructions: "Paperclip instructions",
      mcpServers: [{ name: "paperclip", url: "http://127.0.0.1:9/mcp", bearerToken: "bridge-secret", runnerOwned: true }],
      paperclipTools: ["get_task_context", "paperclip_finish", "paperclip_block"],
      retainFailedAdmissionCleanup: () => undefined,
    } as unknown as AcpxRuntimePortOpenOptions, { awaitProviderOwnership: async () => undefined });
    try {
      const rpc = (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line) as { method?: string; params?: { clientCapabilities?: Record<string, unknown> } });
      const init = rpc.find(entry => entry.method === "initialize");
      expect(init?.params?.clientCapabilities).toEqual({
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      });
      expect(init?.params?.clientCapabilities?.elicitation).toBeUndefined();
    } finally {
      await swarmRuntime.close({ reason: "test" });
    }
  });

  it("round-trips single-select with q0_other through acp-question-adapter and preserves responseDelivery ordering", async () => {
    const fx = await makeFixture("single-select-other");
    const runtime = await openAntigravityAcpRuntime(
      fx.openOptions({ elicitationModes: ["form"] }),
      { awaitProviderOwnership: async () => undefined },
    );
    try {
      let seenRequestId: string | number | null | undefined;
      let deliveredBeforeAnswer = false;
      let deliveryReceipt: Promise<{ resolved: true }> | undefined;
      const turn = runtime.startTurn({
        requestId: "req-single",
        text: "configure database",
        onElicitation: async (request, context) => {
          seenRequestId = context.requestId;
          const delivery = requireAcpxResponseDelivery(context);
          void delivery.then(() => { deliveredBeforeAnswer = true; });
          await new Promise(resolve => setTimeout(resolve, 15));
          expect(deliveredBeforeAnswer).toBe(false);
          const normalized = normalizeAcpFormElicitation(request)!;
          expect(normalized.questionSet.title).toBe("Database Choice");
          expect(normalized.questionSet.questions).toHaveLength(2);
          const [q0, q0Other] = normalized.questionSet.questions;
          expect(q0?.answerMode).toBe("single_select");
          expect(q0Other?.answerMode).toBe("text");
          expect(q0Other?.required).toBe(false);
          return await new Promise(resolve => {
            const response = normalized.accept({
              schema: "paperclip.question_response.v1",
              answers: {
                [q0!.id]: { selectedOptionIds: [q0!.options![0]!.id] },
                [q0Other!.id]: { text: "use pgvector" },
              },
            });
            deliveryReceipt = deliverAcpxResponse(delivery, () => resolve(response));
          });
        },
      });
      const chunks: string[] = [];
      for await (const event of turn.events) {
        if (event.type === "text_delta" && event.stream === "output") chunks.push(event.text);
      }
      expect(await turn.result).toEqual({ status: "completed", stopReason: "end_turn" });
      await expect(deliveryReceipt).resolves.toEqual({ resolved: true });
      expect(seenRequestId).toBe(701);
      expect(chunks.join("")).toBe('selected:{"q0":"postgres","q0_other":"use pgvector"}');
    } finally {
      await runtime.close({ reason: "test" });
    }
  });

  it("round-trips multi-select array questions with q0_other", async () => {
    const fx = await makeFixture("multi-select-other");
    const runtime = await openAntigravityAcpRuntime(
      fx.openOptions({ elicitationModes: ["form"] }),
      { awaitProviderOwnership: async () => undefined },
    );
    try {
      let seenRequestId: string | number | null | undefined;
      const turn = runtime.startTurn({
        requestId: "req-multi",
        text: "pick modules",
        onElicitation: async (request, context) => {
          seenRequestId = context.requestId;
          const normalized = normalizeAcpFormElicitation(request)!;
          const [q0, q0Other] = normalized.questionSet.questions;
          expect(q0?.answerMode).toBe("multi_select");
          return normalized.accept({
            schema: "paperclip.question_response.v1",
            answers: {
              [q0!.id]: { selectedOptionIds: [q0!.options![0]!.id, q0!.options![1]!.id] },
              [q0Other!.id]: { text: "sso" },
            },
          });
        },
      });
      const chunks: string[] = [];
      for await (const event of turn.events) {
        if (event.type === "text_delta" && event.stream === "output") chunks.push(event.text);
      }
      expect(await turn.result).toEqual({ status: "completed", stopReason: "end_turn" });
      expect(seenRequestId).toBe("elicit-multi-1");
      expect(chunks.join("")).toBe('multi:{"q0":["auth","billing"],"q0_other":"sso"}');
    } finally {
      await runtime.close({ reason: "test" });
    }
  });

  it("forwards decline and cancel user actions cleanly", async () => {
    for (const action of ["decline", "cancel"] as const) {
      const fx = await makeFixture("decline-or-cancel");
      const runtime = await openAntigravityAcpRuntime(
        fx.openOptions({ elicitationModes: ["form"] }),
        { awaitProviderOwnership: async () => undefined },
      );
      try {
        let delivery: Promise<void> | undefined;
        const turn = runtime.startTurn({
          requestId: `req-${action}`,
          text: "deploy",
          onElicitation: async (_request, context) => {
            delivery = context.responseDelivery;
            return { action };
          },
        });
        const chunks: string[] = [];
        for await (const event of turn.events) {
          if (event.type === "text_delta" && event.stream === "output") chunks.push(event.text);
        }
        expect(await turn.result).toEqual({ status: "completed", stopReason: "end_turn" });
        await expect(delivery).resolves.toBeUndefined();
        expect(chunks.join("")).toBe(`action:${action}`);
      } finally {
        await runtime.close({ reason: "test" });
      }
    }
  });

  it("aborts in-flight elicitation and settles pending prompt cleanly on turn cancel and input signal abort", async () => {
    for (const mode of ["cancel", "signal"] as const) {
      const fx = await makeFixture("cancel-mid-elicitation");
      const runtime = await openAntigravityAcpRuntime(
        fx.openOptions({ elicitationModes: ["form"] }),
        { awaitProviderOwnership: async () => undefined, cancelGraceMs: 2_000 },
      );
      try {
        const controller = new AbortController();
        let sawAbort = false;
        let elicitationStarted!: () => void;
        const started = new Promise<void>(resolve => { elicitationStarted = resolve; });
        const turn = runtime.startTurn({
          requestId: `req-abort-${mode}`,
          text: "ask then stop",
          signal: mode === "signal" ? controller.signal : undefined,
          onElicitation: async (_request, context) => {
            elicitationStarted();
            return await new Promise(resolve => {
              context.signal.addEventListener("abort", () => {
                sawAbort = true;
                resolve({ action: "cancel" });
              }, { once: true });
            });
          },
        });
        await started;
        if (mode === "cancel") await turn.cancel({ reason: "Stop" });
        else controller.abort(new Error("Caller aborted"));
        expect(await turn.result).toEqual({ status: "cancelled", stopReason: "cancelled" });
        expect(sawAbort).toBe(true);
        const rpc = await fx.readRpcLog();
        expect(rpc.some(entry => entry.method === "session/cancel")).toBe(true);
        expect(rpc.some(entry => (entry.elicitationReply as { result?: { action?: string } } | undefined)?.result?.action === "cancel")).toBe(true);
      } finally {
        await runtime.close({ reason: "test" });
      }
    }
  });

  it("aborts signal and rejects responseDelivery when the CLI exits mid-elicitation", async () => {
    const fx = await makeFixture("crash-mid-elicitation");
    const runtime = await openAntigravityAcpRuntime(
      fx.openOptions({ elicitationModes: ["form"] }),
      { awaitProviderOwnership: async () => undefined },
    );
    try {
      let sawAbort = false;
      let delivery: Promise<void> | undefined;
      const turn = runtime.startTurn({
        requestId: "req-crash",
        text: "ask then exit",
        onElicitation: async (_request, context) => {
          delivery = context.responseDelivery;
          return await new Promise(resolve => {
            context.signal.addEventListener("abort", () => {
              sawAbort = true;
              resolve({ action: "accept", content: { q0: "a" } });
            }, { once: true });
          });
        },
      });
      expect(await turn.result).toMatchObject({ status: "failed", error: { code: "ACPX_PROVIDER_PROCESS_LOST", retryable: true } });
      expect(sawAbort).toBe(true);
      await expect(delivery).rejects.toThrow();
    } finally {
      await runtime.close({ reason: "test" });
    }
  });

  it("rejects mismatched sessionId or unsupported mode and handles provider $/cancelRequest", async () => {
    const invalidFx = await makeFixture("wrong-session-and-url");
    const invalidRuntime = await openAntigravityAcpRuntime(
      invalidFx.openOptions({ elicitationModes: ["form"] }),
      { awaitProviderOwnership: async () => undefined },
    );
    try {
      const onElicitation = vi.fn(async () => ({ action: "accept" as const, content: { q0: "a" } }));
      const turn = invalidRuntime.startTurn({ requestId: "req-invalid", text: "invalid requests", onElicitation });
      expect(await turn.result).toEqual({ status: "completed", stopReason: "end_turn" });
      expect(onElicitation).not.toHaveBeenCalled();
      const rpc = await invalidFx.readRpcLog();
      const firstReply = rpc.find(entry => "firstReply" in entry)?.firstReply as { error?: { code?: number } };
      const secondReply = rpc.find(entry => "secondReply" in entry)?.secondReply as { error?: { code?: number } };
      expect(firstReply?.error?.code).toBe(-32601);
      expect(secondReply?.error?.code).toBe(-32601);
    } finally {
      await invalidRuntime.close({ reason: "test" });
    }

    const cancelReqFx = await makeFixture("provider-cancel-request");
    const cancelReqRuntime = await openAntigravityAcpRuntime(
      cancelReqFx.openOptions({ elicitationModes: ["form"] }),
      { awaitProviderOwnership: async () => undefined },
    );
    try {
      let sawRequestAbort = false;
      const turn = cancelReqRuntime.startTurn({
        requestId: "req-provider-cancel",
        text: "cancel single request",
        onElicitation: async (_request, context) => {
          return await new Promise(resolve => {
            context.signal.addEventListener("abort", () => {
              sawRequestAbort = true;
              resolve({ action: "cancel" });
            }, { once: true });
          });
        },
      });
      const chunks: string[] = [];
      for await (const event of turn.events) {
        if (event.type === "text_delta" && event.stream === "output") chunks.push(event.text);
      }
      expect(await turn.result).toEqual({ status: "completed", stopReason: "end_turn" });
      expect(sawRequestAbort).toBe(true);
      expect(chunks.join("")).toBe("continued-after-cancel:cancel");
    } finally {
      await cancelReqRuntime.close({ reason: "test" });
    }
  });

  it("integrates end-to-end through CodexAcpxDriver and AcpxRuntimeHost to advertise form elicitation and resolve runtime requests", async () => {
    const fx = await makeFixture("single-select-other");
    const runtimeDirectory = join(fx.root, "runtime-dir");
    await mkdir(runtimeDirectory, { recursive: true });
    let openedElicitationModes: readonly string[] | undefined;

    const driver = new CodexAcpxDriver(
      {
        agent: "antigravity",
        model: "gemini-4-argon-medium",
        runtimeDirectory,
        permissionMode: "approve-all",
        environment: { GEMINI_API_KEY: "test-antigravity-key" },
      },
      {
        openHost: (hostOptions) => AcpxRuntimeHost.open(hostOptions, {
          verifyInstallation: async (profile) => ({
            commandDigest: profile.commandDigest,
            agentServerPackageJsonPath: null,
            agentRuntimePackageJsonPath: null,
            openCommand: async () => fx.openOptions().command,
          }),
          stageCredential: async () => ({
            path: join(fx.root, "auth.json"),
            mode: "api_key",
            lifetimeFenceFds: [42, 43],
            lifetimeFenceCandidates: [60_001, 60_002, 60_003],
            activateLifetimeOwner: async () => undefined,
            close: async () => undefined,
          }),
          openRuntime: (portOptions) => {
            openedElicitationModes = portOptions.elicitationModes;
            return openAntigravityAcpRuntime(portOptions, { awaitProviderOwnership: async () => undefined });
          },
          reportRetainedCleanupFailure: () => undefined,
        }),
      },
    );

    const session = await driver.openSession({
      runId: "run-elicit-e2e",
      normalizedSessionId: "antigravity-elicit-e2e",
      workingDirectory: fx.cwd,
    });

    try {
      expect(openedElicitationModes).toEqual(["form"]);
      const events: Array<{ eventType: string; payload: Record<string, unknown> }> = [];
      let resolveCreated!: () => void;
      const created = new Promise<void>(resolve => { resolveCreated = resolve; });
      let resolveCompleted!: () => void;
      const completed = new Promise<void>(resolve => { resolveCompleted = resolve; });
      const reader = (async () => {
        for await (const event of session.events()) {
          events.push({ eventType: event.eventType, payload: event.payload as Record<string, unknown> });
          if (event.eventType === "runtime_request.created") resolveCreated();
          if (event.eventType === "turn.completed") {
            resolveCompleted();
            break;
          }
        }
      })();

      const { turnId } = await session.startTurn({
        message: { role: "user", text: "Choose a database" },
      });
      await created;

      const pending = session.pendingRuntimeRequests!();
      expect(pending).toHaveLength(1);
      const req = pending[0]!;
      expect(req.method).toBe("elicitation/create");
      expect(req.origin).toEqual({
        adapter: "acpx-runtime",
        provider: "antigravity",
        method: "elicitation/create",
      });
      const [q0, q0Other] = req.input!.questions;
      await session.resolveRuntimeRequest!({
        requestId: req.requestId,
        turnId,
        resolution: {
          action: "submit",
          response: {
            schema: "paperclip.question_response.v1",
            answers: {
              [q0!.id]: { selectedOptionIds: [q0!.options![1]!.id] },
              [q0Other!.id]: { text: "in-memory for tests" },
            },
          },
        },
      });
      await completed;
      await reader;

      expect(session.pendingRuntimeRequests!()).toEqual([]);
      expect(events.some(event => event.eventType === "runtime_request.resolved")).toBe(true);
      const output = events
        .filter(event => event.eventType === "item.delta")
        .map(event => String(event.payload.text ?? ""))
        .join("");
      expect(output).toContain('selected:{"q0":"sqlite","q0_other":"in-memory for tests"}');

      const rpc = await fx.readRpcLog();
      const init = rpc.find(entry => entry.method === "initialize") as { params: { clientCapabilities: Record<string, unknown> } };
      expect(init.params.clientCapabilities).toEqual({
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        elicitation: { form: {} },
      });
    } finally {
      await session.close({ reason: "test done" });
    }
  });

  it("integrates with the acpx-runtime-sidecar waitForInput boundary and confirms elicitationModes wiring", async () => {
    const sidecarSource = await readFile(new URL("../../cli/acpx-runtime-sidecar.ts", import.meta.url), "utf8");
    expect(sidecarSource).toContain('elicitationModes: ["form"]');
    const start = sidecarSource.indexOf("async function waitForInput(");
    const end = sidecarSource.indexOf("\nfunction rejectTurnWaiters(", start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);

    const fx = await makeFixture("single-select-other");
    const runtime = await openAntigravityAcpRuntime(
      fx.openOptions({ elicitationModes: ["form"] }),
      { awaitProviderOwnership: async () => undefined },
    );
    try {
      const inputs = new Map<string, {
        turnId: string;
        questionSet: { questions: Array<{ id: string; options?: Array<{ id: string }> }> };
        responseDelivery: Promise<void>;
        prepareResolution: (resolution: unknown) => () => void;
        cleanup: () => void;
      }>();
      const emitted: Array<{ event: string; payload: Record<string, unknown>; turnId: string }> = [];
      let resolveRequested!: () => void;
      const requested = new Promise<void>(resolve => { resolveRequested = resolve; });
      const waitForInput = new Function(
        "turnId",
        "inputs",
        "MAX_PENDING_INPUTS",
        "diagnostic",
        "normalizeAcpFormElicitation",
        "safeMessage",
        "requireAcpxResponseDelivery",
        "acpxProfileActivity",
        "openParams",
        "initializedAgent",
        "stableRequestId",
        "requestSequence",
        "emit",
        `${stripTypeScriptTypes(sidecarSource.slice(start, end))}; return waitForInput;`,
      )(
        "turn-sidecar-1",
        inputs,
        16,
        () => undefined,
        normalizeAcpFormElicitation,
        (err: unknown) => String(err),
        requireAcpxResponseDelivery,
        acpxProfileActivity,
        { agent: "antigravity" },
        "antigravity",
        (t: string, seq: number, reqId: unknown) => `${t}:${seq}:${String(reqId)}`,
        0,
        (event: string, payload: Record<string, unknown>, turnId: string) => {
          emitted.push({ event, payload, turnId });
          if (event === "runtime.input_requested") resolveRequested();
        },
      ) as (
        activeTurnId: string,
        request: Parameters<NonNullable<Parameters<typeof runtime.startTurn>[0]["onElicitation"]>>[0],
        context: Parameters<NonNullable<Parameters<typeof runtime.startTurn>[0]["onElicitation"]>>[1],
      ) => ReturnType<NonNullable<Parameters<typeof runtime.startTurn>[0]["onElicitation"]>>;

      const turn = runtime.startTurn({
        requestId: "req-sidecar-elicit",
        text: "ask via sidecar",
        onElicitation: (request, context) => waitForInput("turn-sidecar-1", request, context),
      });
      await requested;
      expect(emitted).toEqual([
        expect.objectContaining({
          event: "runtime.input_requested",
          turnId: "turn-sidecar-1",
          payload: expect.objectContaining({
            requestId: "turn-sidecar-1:1:701",
            origin: {
              adapter: "acpx-runtime-sidecar",
              provider: "antigravity",
              method: "elicitation/create",
            },
          }),
        }),
      ]);
      const pending = inputs.get("turn-sidecar-1:1:701")!;
      expect(pending).toBeDefined();
      const [q0, q0Other] = pending.questionSet.questions;
      const settle = pending.prepareResolution({
        action: "submit",
        response: {
          schema: "paperclip.question_response.v1",
          answers: {
            [q0!.id]: { selectedOptionIds: [q0!.options![0]!.id] },
            [q0Other!.id]: { text: "replica read pool" },
          },
        },
      });
      inputs.delete("turn-sidecar-1:1:701");
      pending.cleanup();
      await expect(deliverAcpxResponse(pending.responseDelivery, settle)).resolves.toEqual({ resolved: true });
      const chunks: string[] = [];
      for await (const event of turn.events) {
        if (event.type === "text_delta" && event.stream === "output") chunks.push(event.text);
      }
      expect(await turn.result).toEqual({ status: "completed", stopReason: "end_turn" });
      expect(chunks.join("")).toBe('selected:{"q0":"postgres","q0_other":"replica read pool"}');
    } finally {
      await runtime.close({ reason: "test" });
    }
  });

  it("holds live steering prompts while elicitation/create is open and sends them after the answer", async () => {
    const fx = await makeFixture("steer-during-elicitation");
    const runtime = await openAntigravityAcpRuntime(
      fx.openOptions({ elicitationModes: ["form"] }),
      { awaitProviderOwnership: async () => undefined },
    );
    try {
      let answerElicitation!: (response: { action: "accept"; content: { q0: string } }) => void;
      let elicitationOpened!: () => void;
      const opened = new Promise<void>(resolve => { elicitationOpened = resolve; });
      const turn = runtime.startTurn({
        requestId: "req-steer-elicit",
        text: "initial task",
        onElicitation: async () => {
          elicitationOpened();
          return await new Promise(resolve => { answerElicitation = resolve; });
        },
      });
      const chunks: string[] = [];
      const drained = (async () => {
        for await (const event of turn.events) {
          if (event.type === "text_delta" && event.stream === "output") chunks.push(event.text);
        }
      })();
      await opened;
      await runtime.steerActiveTurn!("also add index", "req-steer-elicit");
      const beforeAnswerRpc = await fx.readRpcLog();
      expect(beforeAnswerRpc.filter(entry => entry.method === "session/prompt")).toHaveLength(1);
      answerElicitation({ action: "accept", content: { q0: "postgres" } });
      expect(await turn.result).toEqual({ status: "completed", stopReason: "end_turn" });
      await drained;
      expect(chunks.join("")).toContain('answered:{"q0":"postgres"}|');
      expect(chunks.join("")).toContain("steered:also add index");
      const rpc = await fx.readRpcLog();
      const replyIdx = rpc.findIndex(entry => "elicitationReply" in entry);
      const steeredPromptIdx = rpc.findIndex((entry, idx) => idx > 0 && entry.method === "session/prompt" && Array.isArray((entry.params as { prompt?: unknown[] } | undefined)?.prompt) && ((entry.params as { prompt: Array<{ text?: string }> }).prompt[0]?.text === "also add index"));
      expect(replyIdx).toBeGreaterThan(-1);
      expect(steeredPromptIdx).toBeGreaterThan(replyIdx);
    } finally {
      await runtime.close({ reason: "test" });
    }
  });
});
