import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { acpxInternals } from "./support/acpx-bundle-internals.mjs";

const require = createRequire(import.meta.url);
const root = process.env.PAPERCLIP_TEST_ACPX_PACKAGE_ROOT ?? dirname(require.resolve("acpx/package.json"));
const { createAcpRuntime } = await import(pathToFileURL(join(root, "dist/runtime.js")));
const { serializeSessionRecordForDisk: serialize, parseSessionRecord: parse } = await acpxInternals(["serializeSessionRecordForDisk", "parseSessionRecord"], root);
const selectedModel = "custom/model";
// Paperclip offers only models the provider advertises. Cursor-style bracketed
// IDs are exact and must never be rewritten.
const advertisedModel = "custom/model[variant=x]";

// Exercise the installed ACPX manager and ACP wire, including saved model replay.
// Only the provider process is a fixture; it never connects to a model service.
async function fixture(t, agent, behavior = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "acpx-model-selection-"));
  const records = new Map(), children = [], requests = [], runtimes = [];
  let response = behavior.response ?? "accept";
  const options = {
    cwd, timeoutMs: 3_000, permissionMode: "approve-all",
    sessionStore: {
      async load(id) { const disk = records.get(id); return disk ? parse(structuredClone(disk)) : undefined; },
      async save(record) { records.set(record.acpxRecordId, structuredClone(serialize(record))); },
    },
    agentRegistry: { resolve: () => behavior.agentCommand ?? "paperclip-verified-acpx-command", list: () => [agent] },
    protocolGuardFactory: () => (direction, message) => {
      if (direction === "outbound" && message.method) requests.push(structuredClone(message));
    },
    spawnAgent: () => {
      const wire = `
        const readline = require('node:readline');
        const send = value => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\\n');
        const config = currentValue => [{id:'model',name:'Model',category:'model',type:'select',currentValue,
          options:[{value:'advertised-model',name:'Advertised'},{value:'custom/model[variant=x]',name:'Variant'}]}];
        readline.createInterface({input:process.stdin}).on('line',line=>{
          const m=JSON.parse(line);
          if(m.method==='initialize') send({id:m.id,result:{protocolVersion:1,agentCapabilities:${JSON.stringify(agent === "dsh" ? {sessionCapabilities:{resume:{}}} : {loadSession:true,...(behavior.resume ? {sessionCapabilities:{resume:{}}} : {})})},authMethods:[]}});
          else if(m.method==='session/new'||m.method==='session/load'||m.method==='session/resume') send({id:m.id,result:{sessionId:'session-1',
            ...(${JSON.stringify(response === "missing")} ? {} : {configOptions:config(${JSON.stringify(behavior.currentModel ?? "default")}),
            models:{currentModelId:${JSON.stringify(behavior.currentModel ?? "default")},availableModels:[{modelId:'advertised-model',name:'Advertised'},{modelId:'custom/model[variant=x]',name:'Variant'}]}})}});
          else if(m.method==='session/set_config_option') {
            if(${JSON.stringify(response)}==='reject') send({id:m.id,error:{code:-32602,message:'fixture provider rejected model'}});
            else send({id:m.id,result:{configOptions:config(${JSON.stringify(response)}==='mismatch'?'wrong-model':m.params.value)}});
          }
          else if(m.method==='session/prompt') send({id:m.id,result:{stopReason:'end_turn'}});
          else if(m.id!==undefined) send({id:m.id,result:{}});
        });
      `;
      const child = spawn(process.execPath, ["-e", wire], { cwd, env: {}, stdio: ["pipe", "pipe", "pipe"] });
      children.push(child);
      return child;
    },
  };
  t.after(async () => {
    try {
      for (const { runtime, handle } of runtimes) if (handle) await runtime.close({ handle, reason: "fixture cleanup" });
    } finally {
      await Promise.all(children.map(child => new Promise(resolve => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve();
        child.once("close", resolve);
        child.kill("SIGKILL");
      })));
      await rm(cwd, { recursive: true, force: true });
    }
  });
  return {
    requests,
    setResponse(value) { response = value; },
    async open() {
      const runtime = createAcpRuntime(options), owner = { runtime, handle: null };
      runtimes.push(owner);
      owner.handle = await runtime.ensureSession({ sessionKey: "model-selection", agent, mode: "persistent", cwd, sessionOptions: { model: behavior.model ?? selectedModel, ...behavior.sessionOptions } });
      return owner;
    },
    async prompt(owner) {
      const turn = owner.runtime.startTurn({ handle: owner.handle, text: "fixture", mode: "prompt", requestId: `request-${runtimes.length}` });
      const drained = (async () => { for await (const _event of turn.events) {} })();
      const result = await turn.result;
      await drained;
      return result;
    },
    async close(owner) { await owner.runtime.close({ handle: owner.handle, reason: "fixture restart" }); },
    selected() { return requests.filter(r => r.method === "session/set_config_option").map(r => r.params.value); },
  };
}

for (const agent of ["codex", "cursor", "copilot", "pi", "dsh"]) {
  test(`${agent}: an advertised exact model reaches the provider unchanged on startup and reconnect`, { timeout: 10_000 }, async t => {
    const f = await fixture(t, agent, { model: advertisedModel });
    const first = await f.open();
    assert.deepEqual(f.selected(), [advertisedModel]);
    assert.equal((await f.prompt(first)).status, "completed");
    await f.close(first);
    const beforeReconnect = f.selected().length;
    const second = await f.open();
    assert.equal((await f.prompt(second)).status, "completed");
    assert.ok(f.requests.some(r => r.method === (agent === "dsh" ? "session/resume" : "session/load")));
    assert.ok(f.selected().length > beforeReconnect, "fresh connection replays the selected model");
    assert.ok(f.selected().every(model => model === advertisedModel), "never substitute another advertised variant");
  });
}

test("an unadvertised model is rejected before it reaches the provider", async t => {
  const f = await fixture(t, "cursor");
  await assert.rejects(f.open(), /did not advertise that model/);
  assert.deepEqual(f.selected(), []);
  assert.equal(f.requests.some(r => r.method === "session/prompt"), false);
});

test("Claude forwards a model outside its advertised list for the adapter to accept or reject", async t => {
  const f = await fixture(t, "claude", { agentCommand: "/paperclip-verified/claude-agent-acp" });
  const owner = await f.open();
  assert.equal((await f.prompt(owner)).status, "completed");
  assert.ok(f.selected().every(model => model === selectedModel));
});

test("provider rejection on startup prevents prompting without fallback", async t => {
  const f = await fixture(t, "cursor", { model: advertisedModel, response: "reject" });
  await assert.rejects(f.open(), /fixture provider rejected model/);
  assert.deepEqual(f.selected(), [advertisedModel]);
  assert.equal(f.requests.some(r => r.method === "session/prompt"), false);
});

test("provider rejection on reconnect prevents prompting without fallback", async t => {
  const f = await fixture(t, "cursor", { model: advertisedModel });
  const first = await f.open();
  assert.equal((await f.prompt(first)).status, "completed");
  await f.close(first);
  const promptCount = f.requests.filter(r => r.method === "session/prompt").length;
  f.setResponse("reject");
  try {
    const second = await f.open();
    const result = await f.prompt(second);
    assert.equal(result.status, "failed");
    assert.match(JSON.stringify(result), /fixture provider rejected model/);
  } catch (failure) { assert.match(failure.message, /fixture provider rejected model/); }
  assert.ok(f.selected().every(model => model === advertisedModel));
  assert.equal(f.requests.filter(r => r.method === "session/prompt").length, promptCount);
});

test("an already selected model needs no replacement on startup", async t => {
  const f = await fixture(t, "cursor", { model: advertisedModel, currentModel: advertisedModel });
  const owner = await f.open();
  assert.equal((await f.prompt(owner)).status, "completed");
  assert.deepEqual(f.selected(), []);
});

for (const includeUserSettings of [false, true]) for (const resume of [false, true]) test(`Claude ${resume ? "resume" : "load"} preserves native session options (user settings ${includeUserSettings})`, { timeout: 10_000 }, async t => {
  const prior = process.env.ACPX_CLAUDE_INCLUDE_USER_SETTINGS;
  if (includeUserSettings) process.env.ACPX_CLAUDE_INCLUDE_USER_SETTINGS = "1";
  else delete process.env.ACPX_CLAUDE_INCLUDE_USER_SETTINGS;
  t.after(() => { if (prior === undefined) delete process.env.ACPX_CLAUDE_INCLUDE_USER_SETTINGS; else process.env.ACPX_CLAUDE_INCLUDE_USER_SETTINGS = prior; });
  const f = await fixture(t, "claude", {
    resume, agentCommand: "/paperclip-verified/claude-agent-acp",
    sessionOptions: { allowedTools: ["mcp__fixture__*"], maxTurns: 5, systemPrompt: { append: "Fixture instructions" } },
  });
  const first = await f.open();
  assert.equal((await f.prompt(first)).status, "completed");
  await f.close(first);
  const second = await f.open();
  assert.equal((await f.prompt(second)).status, "completed");
  const created = f.requests.find(r => r.method === "session/new");
  const restored = f.requests.find(r => r.method === (resume ? "session/resume" : "session/load"));
  assert.ok(restored, "the provider session reconnects");
  assert.equal(created.params._meta.claudeCode.options.model, selectedModel);
  assert.equal(created.params._meta.claudeCode.options.maxTurns, 5);
  assert.deepEqual(created.params._meta.systemPrompt, { append: "Fixture instructions" });
  assert.deepEqual(created.params._meta.claudeCode.options.allowedTools, ["mcp__fixture__*"]);
  assert.deepEqual(created.params._meta.claudeCode.options.settingSources, includeUserSettings ? ["user", "project", "local"] : ["project", "local"]);
  assert.deepEqual(restored.params._meta, created.params._meta, "reconnect must preserve the requested native launch settings");
});
