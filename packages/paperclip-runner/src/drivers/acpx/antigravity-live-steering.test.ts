import { spawn } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openAntigravityAcpRuntime } from "./antigravity-acp-runtime.js";
import { AntigravityRpcError, type Json } from "./antigravity-acp-connection.js";
import { AntigravityLivePrompts } from "./antigravity-live-prompts.js";
import { ANTIGRAVITY_RUNTIME_VERSION } from "./generated-profiles.js";
import { QUALIFIED_ACPX_PROFILES } from "./qualified-profiles.js";
import type { AcpxRuntimePortOpenOptions } from "./runtime-host.js";

/**
 * Replays what `agy acp` 1.5.19 did in live runs: a prompt sent into a running
 * turn answers the older request at once, the command keeps running, a model
 * call ends with a usage update, and a prompt during a permission request is
 * refused.
 */
const FAKE_AGY = `
const readline = require('node:readline');
const { existsSync } = require('node:fs');
const [scenario, releases] = process.argv.slice(2);
const write = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
const update = value => write({ method: 'session/update', params: { sessionId: 's1', update: value } });
const say = text => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
const usage = used => update({ sessionUpdate: 'usage_update', used, size: 1000 });
const tool = status => update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', title: 'sleep', kind: 'execute', status });
let openPrompt = null, messages = [], waiting = false, commandDone = null;
const end = stopReason => { write({ id: openPrompt, result: { stopReason, usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } } }); openPrompt = null; };
const answer = () => { say('\\n\\nSaw ' + messages.join(', ')); usage(300); end('end_turn'); };
let calling = false, answered = 1, calls = 0;
const call = () => { calling = true; calls += 1; const seen = messages.length; const held = setInterval(() => {
  if (!existsSync(releases + calls)) return;
  clearInterval(held);
  say(seen > answered ? 'Noted ' + messages.slice(answered, seen).join('+') : 'Waiting'); usage(200);
  answered = seen; calling = false;
  if (messages.length > answered) call(); else if (answered === 3) finishCommand();
}, 5); };
const finishCommand = () => { tool('completed'); commandDone = null; setTimeout(answer, 20); };
const runCommand = () => { tool('in_progress'); if (scenario === 'calls') call(); else commandDone = setTimeout(finishCommand, 250); };
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params = {}, result } = JSON.parse(line);
  if (method === undefined) { waiting = false; say('Answer ' + result.outcome.optionId); runCommand(); return; }
  if (method === 'initialize') return write({ id, result: { protocolVersion: 1,
    agentInfo: { name: 'Antigravity ACP Server', version: ${JSON.stringify(ANTIGRAVITY_RUNTIME_VERSION)} },
    agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } } });
  if (method === 'session/new') return write({ id, result: { sessionId: 's1',
    models: { currentModelId: 'gemini-4-argon-medium', availableModels: [{ modelId: 'gemini-4-argon-medium' }] } } });
  if (method === 'session/cancel') { clearTimeout(commandDone); commandDone = null; tool('failed'); return end('cancelled'); }
  if (method !== 'session/prompt') return write({ id, error: { code: -32601, message: 'Method not found' } });
  if (waiting) return write({ id, error: { code: -32603, message: "Can't add this prompt to session s1: the running prompt is waiting for a permission or question answer; answer it or send session/cancel, then send this prompt again" } });
  const text = params.prompt[0].text;
  if (scenario === 'crash' && openPrompt !== null) process.exit(3);
  if (openPrompt !== null) { write({ id: openPrompt, result: { stopReason: 'end_turn' } }); openPrompt = id; messages.push(text); if (scenario === 'calls' && !calling) call(); return; }
  openPrompt = id; messages.push(text);
  if (scenario === 'short') { say('ONE'); usage(100); if (messages.length === 2) say('TWO'); return end('end_turn'); }
  usage(0); usage(100);
  if (scenario === 'permission') { waiting = true; return write({ id: 900, method: 'session/request_permission', params: { sessionId: 's1',
    toolCall: { toolCallId: 't1', kind: 'execute', title: 'sleep' }, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] } }); }
  runCommand();
});
`;

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

let releases = "";
const releaseCall = (call: number) => writeFile(`${releases}${call}`, "");

async function open(scenario: string, overrides: Partial<AcpxRuntimePortOpenOptions> = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "paperclip-antigravity-steering-")));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "state"));
  const peer = join(root, "fake-agy.cjs");
  releases = join(root, "release-");
  await writeFile(peer, FAKE_AGY);
  const runtime = await openAntigravityAcpRuntime({
    profile: { ...QUALIFIED_ACPX_PROFILES.antigravity, reportedModelId: "gemini-4-argon-medium", qualificationModel: "gemini-4-argon-medium" },
    cwd: root, stateDirectory: join(root, "state"), providerSessionKey: "key-1",
    systemInstructions: "",
    permissionMode: "approve-all", permissionPolicy: { defaultAction: "approve" },
    credentialFenceFds: null, activateCredentialFenceOwner: null,
    launchEnvironment: { PATH: process.env.PATH ?? "/usr/bin:/bin" }, mcpServers: [],
    command: {
      spawn: (_args, options) => spawn(process.execPath, [peer, scenario, releases], { cwd: options?.cwd, env: options?.env, stdio: "pipe", detached: true }),
      close: async () => undefined,
    } as AcpxRuntimePortOpenOptions["command"],
    retainFailedAdmissionCleanup: () => undefined,
    ...overrides,
  }, { awaitProviderOwnership: async () => undefined });
  cleanups.push(() => runtime.close({ reason: "test finished" }));
  return runtime;
}

type Runtime = Awaited<ReturnType<typeof open>>;
function run(runtime: Runtime, requestId: string, text: string, input: Partial<Parameters<Runtime["startTurn"]>[0]> = {}) {
  const turn = runtime.startTurn({ requestId, text, ...input });
  const log: string[] = [];
  let changed = () => {};
  const drained = (async () => {
    for await (const event of turn.events) {
      if (event.type === "text_delta") log.push(event.text);
      else if ("userInputRead" in event) log.push("read");
      else if (event.type === "tool_call") log.push(`tool ${event.status}`);
      changed();
    }
  })();
  const until = async (entry: string) => {
    while (!log.includes(entry)) await new Promise<void>((resolve) => { changed = resolve; });
  };
  return { turn, log, until, finished: async () => { const result = await turn.result; await drained; return result; } };
}

describe("Antigravity live steering", () => {
  it("delivers several corrections during one command and ends the turn only with the last reply", async () => {
    const runtime = await open("tool");
    expect(runtime.steeringCapability!()).toEqual({ steering: true, queuedFollowUp: false });
    const { turn, log, until, finished } = run(runtime, "r1", "first");
    await until("tool in_progress");
    for (const text of ["one", "two", "/three"]) await runtime.steerActiveTurn!(text, "r1");
    expect(log).not.toContain("tool completed");
    await expect(finished()).resolves.toEqual({ status: "completed", stopReason: "end_turn" });
    expect(log).toEqual(["read", "tool in_progress", "tool completed", "\n\nSaw first, one, two, \u2060/three", "read", "read", "read"]);
    expect(((await runtime.getStatus()) as Json).terminalPromptUsage).toMatchObject({ requestId: turn.requestId, event: { breakdown: { totalTokens: 10 } } });
    await expect(runtime.steerActiveTurn!("late", "r1")).rejects.toMatchObject({ code: "ACPX_TURN_SETTLED" });
  });

  it("reports a correction as read by the model call that it starts, and the next one by the call after it", async () => {
    const runtime = await open("calls");
    const { log, until, finished } = run(runtime, "r1", "first");
    await releaseCall(1);
    await until("Waiting");
    await runtime.steerActiveTurn!("one", "r1");
    await runtime.steerActiveTurn!("two", "r1");
    await releaseCall(2);
    await until("Noted one");
    await releaseCall(3);
    await finished();
    expect(log).toEqual(["read", "tool in_progress", "Waiting", "read", "Noted one", "read", "Noted two", "tool completed", "\n\nSaw first, one, two"]);
  });

  it("reports corrections that arrive right after a command starts as read by the call after the running one", async () => {
    const runtime = await open("calls");
    const { log, until, finished } = run(runtime, "r1", "first");
    await until("tool in_progress");
    await runtime.steerActiveTurn!("one", "r1");
    await runtime.steerActiveTurn!("two", "r1");
    await releaseCall(1);
    await until("Waiting");
    await releaseCall(2);
    await finished();
    expect(log).toEqual(["read", "tool in_progress", "Waiting", "read", "read", "Noted one+two", "tool completed", "\n\nSaw first, one, two"]);
  });

  it("holds a correction while a permission request is open and sends it after the answer", async () => {
    let decide!: (value: { outcome: "allow_once" }) => void;
    const decision = new Promise<{ outcome: "allow_once" }>((resolve) => { decide = resolve; });
    const asked = vi.fn(() => decision);
    const runtime = await open("permission", { permissionMode: "approve-reads" });
    const { log, finished } = run(runtime, "r1", "first", { onPermissionRequest: asked });
    await vi.waitFor(() => expect(asked).toHaveBeenCalled());
    await runtime.steerActiveTurn!("one", "r1");
    decide({ outcome: "allow_once" });
    await expect(finished()).resolves.toMatchObject({ status: "completed" });
    expect(log).toContain("\n\nSaw first, one");
  });

  it("cancels the whole turn after a correction and accepts the next turn", async () => {
    const runtime = await open("tool");
    const first = run(runtime, "r1", "first");
    await first.until("tool in_progress");
    await runtime.steerActiveTurn!("one", "r1");
    await first.turn.cancel();
    await expect(first.finished()).resolves.toEqual({ status: "cancelled", stopReason: "cancelled" });
    await expect(runtime.steerActiveTurn!("late", "r1")).rejects.toMatchObject({ code: "ACPX_TURN_SETTLED" });
    await expect(run(runtime, "r2", "next").finished()).resolves.toMatchObject({ status: "completed" });
  });

  it("fails the turn and the message when the process exits on a correction", async () => {
    const runtime = await open("crash");
    const { until, finished } = run(runtime, "r1", "first");
    await until("tool in_progress");
    await expect(runtime.steerActiveTurn!("one", "r1")).rejects.toThrow();
    await expect(finished()).resolves.toMatchObject({ status: "failed", error: { code: "ACPX_PROVIDER_PROCESS_LOST" } });
  });
});

describe("AntigravityLivePrompts", () => {
  function controlled() {
    const sent: Array<{ text: string; reply: (value: Json) => void; fail: (error: Error) => void }> = [];
    const onAccepted = vi.fn();
    const prompts = new AntigravityLivePrompts({
      send: (text) => new Promise((reply, fail) => sent.push({ text, reply, fail })),
      onAccepted, acknowledgementTimeoutMs: 50, busyRetryMs: 1,
    });
    prompts.start("first");
    return { sent, prompts, onAccepted };
  }
  const busy = () => new AntigravityRpcError("session/prompt", { code: -32603, message: "the running prompt is waiting for a permission or question answer" });
  const settled = async (promise: Promise<unknown>) => Promise.race([promise.then(() => true), new Promise((resolve) => setTimeout(() => resolve(false), 5))]);

  it("sends one correction at a time and keeps the turn open until no request is left", async () => {
    const { sent, prompts } = controlled();
    const one = prompts.steer("one");
    const two = prompts.steer("two");
    await Promise.resolve();
    expect(sent.map((entry) => entry.text)).toEqual(["first", "one"]);
    sent[0]!.reply({ stopReason: "end_turn", usage: { totalTokens: 1 } });
    await one;
    await vi.waitFor(() => expect(sent).toHaveLength(3));
    // The newer request may be the one that is answered at once.
    sent[2]!.reply({ stopReason: "end_turn" });
    await two;
    expect(await settled(prompts.result)).toBe(false);
    sent[1]!.reply({ stopReason: "end_turn", usage: { totalTokens: 2 } });
    await expect(prompts.result).resolves.toEqual({ stopReason: "end_turn", usage: { totalTokens: 3 } });
    await expect(prompts.steer("late")).rejects.toMatchObject({ code: "ACPX_TURN_SETTLED" });
  });

  it("retries a correction refused for a permission request it has not seen yet", async () => {
    const { sent, prompts, onAccepted } = controlled();
    const one = prompts.steer("one");
    sent[1]!.fail(busy());
    await one;
    expect(onAccepted).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(sent).toHaveLength(3));
    expect(sent[2]!.text).toBe("one");
    sent[0]!.reply({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(onAccepted).toHaveBeenCalledOnce());
  });

  it("sends a held correction as the next prompt when the turn ends first", async () => {
    const { sent, prompts } = controlled();
    prompts.permissionRequested();
    await prompts.steer("one");
    sent[0]!.reply({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    sent[1]!.reply({ stopReason: "end_turn" });
    await prompts.result;
  });

  it("keeps the turn when a correction is refused, and fails it when an accepted one fails", async () => {
    const { sent, prompts } = controlled();
    const refused = prompts.steer("one");
    sent[1]!.fail(new Error("too large"));
    await expect(refused).rejects.toThrow("too large");
    const accepted = prompts.steer("two");
    sent[0]!.reply({ stopReason: "end_turn" });
    await accepted;
    sent[2]!.fail(new Error("provider failed"));
    await expect(prompts.result).rejects.toThrow("provider failed");
  });

  it("keeps corrections that get a slow answer and sends each one once", async () => {
    const { sent, prompts, onAccepted } = controlled();
    await Promise.all([prompts.steer("one"), prompts.steer("two")]);
    expect(sent.map((entry) => entry.text)).toEqual(["first", "one"]);
    expect(onAccepted).not.toHaveBeenCalled();
    sent[0]!.reply({ stopReason: "end_turn" });
    await vi.waitFor(() => expect(sent).toHaveLength(3));
    sent[1]!.reply({ stopReason: "end_turn" });
    sent[2]!.reply({ stopReason: "end_turn" });
    await prompts.result;
    expect(sent.map((entry) => entry.text)).toEqual(["first", "one", "two"]);
    expect(onAccepted).toHaveBeenCalledTimes(2);
  });

  it("fails the turn when a correction is refused after it was acknowledged", async () => {
    const { sent, prompts } = controlled();
    await prompts.steer("one");
    sent[1]!.fail(new Error("too large"));
    await new Promise((resolve) => setTimeout(resolve, 1));
    sent[0]!.reply({ stopReason: "end_turn" });
    await expect(prompts.result).rejects.toThrow("too large");
  });

  it("drops waiting corrections on cancel", async () => {
    const { sent, prompts } = controlled();
    const one = prompts.steer("one");
    const two = prompts.steer("two");
    prompts.cancel();
    await expect(two).rejects.toMatchObject({ code: "ACPX_TURN_SETTLED" });
    await expect(one).rejects.toMatchObject({ code: "ACPX_TURN_SETTLED" });
    sent[0]!.reply({ stopReason: "cancelled" });
    sent[1]!.reply({ stopReason: "cancelled" });
    await expect(prompts.result).resolves.toMatchObject({ stopReason: "cancelled" });
  });
});
