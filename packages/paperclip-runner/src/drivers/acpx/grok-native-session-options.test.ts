import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAcpRuntime, createAgentRegistry, createRuntimeStore, type AcpRuntimeHandle } from "acpx/runtime";
import { expect, it, vi } from "vitest";
import { openQualifiedAcpxRuntime } from "./acpx-runtime-adapter.js";
import { createGrokEffortAdmission } from "./grok-effort.js";
import type { VerifiedAcpxCommandLease } from "./installation-integrity.js";
import { resolveQualifiedAcpxProfile } from "./qualified-profiles.js";
import { acpxSidecarErrorCode } from "../../cli/acpx-sidecar-input.js";

// The patched acpx runtime implements this method without declaring it.
interface ExtensionRuntime {
  requestExtension(input: { handle: AcpRuntimeHandle; method: string; params: Record<string, unknown>; sessionMode?: "persistent" | "oneshot" }): Promise<Record<string, unknown>>;
}

it("retains a native Grok acknowledgement failure through the real ACPX connection", async () => {
  const root = await mkdtemp(join(tmpdir(), "grok-rejected-admission-"));
  const fixture = join(root, "grok.cjs");
  await writeFile(fixture, String.raw`
    const readline = require("node:readline");
    readline.createInterface({input:process.stdin}).on("line", line => {
      const request = JSON.parse(line);
      const result = request.method === "initialize"
        ? {protocolVersion:1,agentCapabilities:{},authMethods:[]}
        : {sessionId:"private-session",models:{currentModelId:"grok-4.7",availableModels:[{modelId:"grok-4.7",name:"grok-4.7"}]},_meta:{privateToken:"private-token-canary"}};
      process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:request.id,result})+"\n");
    });
  `);
  const admission = createGrokEffortAdmission("high", "grok-4.7");
  const children: ReturnType<typeof spawn>[] = [];
  const runtime = createAcpRuntime({ cwd: root, sessionStore: createRuntimeStore({stateDir:join(root,"state")}),
    agentRegistry: createAgentRegistry({overrides:{grok:[fixture,"agent","stdio"]}}), permissionMode:"approve-reads",
    protocolGuardFactory: () => admission.createGuard(),
    spawnAgent: () => { const child = spawn(process.execPath,[fixture],{cwd:root,env:{},stdio:"pipe"}); children.push(child); return child; },
  });
  try {
    const failure = await runtime.ensureSession({sessionKey:"native-rejection",agent:"grok",mode:"persistent",sessionOptions:{model:"grok-4.7"}}).catch(error => error);
    expect(acpxSidecarErrorCode(failure)).toBe("GROK_EFFORT_ACKNOWLEDGEMENT_MISSING");
    expect(failure.message).not.toContain("private-token-canary");
    expect(() => admission.assertReady()).toThrow("missing or ambiguous");
  } finally {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await rm(root,{recursive:true,force:true});
  }
});

it.each(["low", "high"] as const)("transports and restores native Grok %s effort through the real ACPX client", async effort => {
  const root = await mkdtemp(join(tmpdir(), "grok-native-session-options-"));
  const fixture = join(root, "grok"), wirePath = join(root, "wire.jsonl"), statePath = join(root, "native.json");
  await writeFile(fixture, String.raw`
    const fs = require("node:fs"), readline = require("node:readline");
    const statePath = ${JSON.stringify(statePath)}, wirePath = ${JSON.stringify(wirePath)};
    const reply = (id, result) => process.stdout.write(JSON.stringify({jsonrpc:"2.0",id,result})+"\n");
    readline.createInterface({input:process.stdin}).on("line", line => {
      const request = JSON.parse(line), params = request.params ?? {};
      fs.appendFileSync(wirePath, JSON.stringify({method:request.method,sessionId:params.sessionId,meta:params._meta})+"\n");
      if (request.method === "initialize") return reply(request.id, {protocolVersion:1,agentCapabilities:{loadSession:true},authMethods:[]});
      if (["session/new","session/load","session/resume"].includes(request.method)) {
        const previous = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath,"utf8")) : {};
        const model = params._meta?.modelId ?? previous.model;
        const effort = params._meta?.reasoningEffort ?? "high";
        fs.writeFileSync(statePath,JSON.stringify({model,effort}));
        return reply(request.id, {...(request.method === "session/new" ? {sessionId:"grok-native-session"} : {}),
          models:{currentModelId:model,availableModels:[{modelId:model,name:model}]},
          _meta:{"x.ai/sessionConfig":{options:[{id:model,category:"model",selected:true},{id:effort,category:"mode",selected:true}]}}});
      }
      if (request.method === "_x.ai/session/info") return reply(request.id, {result:{sessionId:params.sessionId}});
      if (request.method === "session/prompt") {
        process.stdout.write(JSON.stringify({jsonrpc:"2.0",method:"session/update",params:{sessionId:params.sessionId,
          update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"GROK_RESTORED_TURN_OK"}}}})+"\n");
        return reply(request.id,{stopReason:"end_turn"});
      }

      process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:request.id,error:{code:-32601,message:"Unsupported native method"}})+"\n");
    });
  `);
  const store = createRuntimeStore({ stateDir: join(root, "store") });
  const model = "grok-exact-model";
  let admission = createGrokEffortAdmission(effort, model);
  const options = {
    cwd: root,
    sessionStore: store,
    agentRegistry: createAgentRegistry({ overrides: { grok: [fixture, "agent", "stdio"] } }),
    permissionMode: "approve-reads" as const,
    timeoutMs: 5_000,
    protocolGuardFactory: () => admission.createGuard(),
    spawnAgent: () => spawn(process.execPath, [fixture], { cwd: root, env: {}, stdio: "pipe" }),
  };
  // Like the runtime adapter, bind Grok's model only through session-open
  // metadata: ACPX would replay a registered model with a rejected setter.
  const input = { sessionKey: "grok-native-options", agent: "grok", mode: "persistent" as const };
  let runtime = createAcpRuntime(options);
  let handle: AcpRuntimeHandle | undefined;
  try {
    handle = await runtime.ensureSession(input);
    admission.assertReady();
    const originalSession = handle.backendSessionId;
    await runtime.close({ handle, reason: "cold native restore", discardPersistentState: false });
    admission = createGrokEffortAdmission(effort, model);
    runtime = createAcpRuntime(options);
    handle = await runtime.ensureSession(input);
    expect(handle.backendSessionId).toBe(originalSession);
    expect(admission.isReady()).toBe(false);
    await (runtime as typeof runtime & ExtensionRuntime).requestExtension({ handle, method: "_x.ai/session/info", params: { sessionId: handle.backendSessionId }, sessionMode: "persistent" });
    admission.assertReady();
    const turn = runtime.startTurn({ handle, text: "Verify the restored fixture", mode: "prompt", requestId: "grok-cold-turn", timeoutMs: 5_000 });
    const output: string[] = [];
    const drain = (async () => {
      for await (const event of turn.events) if (event.type === "text_delta") output.push(event.text);
    })();
    const result = await turn.result;
    await drain;
    expect(result.status).toBe("completed");
    expect(output.join("")).toBe("GROK_RESTORED_TURN_OK");
    admission.assertReady();
    const wire = (await readFile(wirePath, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    const opens = wire.filter(request => ["session/new", "session/load", "session/resume"].includes(request.method));
    expect(opens.map(request => request.method)).toEqual(["session/new", "session/load", "session/load"]);
    for (const request of opens) expect(request.meta).toMatchObject({ modelId: model, reasoningEffort: effort });
    expect(wire.filter(request => request.method === "session/prompt")).toEqual([
      { method: "session/prompt", sessionId: originalSession },
    ]);
    expect(wire.some(request => request.method === "session/set_config_option")).toBe(false);
  } finally {
    if (handle) await runtime.close({ handle, reason: "native metadata test complete", discardPersistentState: false });
    await rm(root, { recursive: true, force: true });
  }
});

it("connects Grok on open during warm restore to satisfy effort admission in one spawn", async () => {
  const root = await mkdtemp(join(tmpdir(), "grok-connect-on-open-"));
  const fixture = join(root, "grok.cjs"), wirePath = join(root, "wire.jsonl"), stateDir = join(root, "state");
  await writeFile(fixture, String.raw`
    const fs = require("node:fs"), readline = require("node:readline");
    const wirePath = ${JSON.stringify(wirePath)};
    const reply = (id, result) => process.stdout.write(JSON.stringify({jsonrpc:"2.0",id,result})+"\n");
    let currentModel = "grok-4.7", currentEffort = "high";
    readline.createInterface({input:process.stdin}).on("line", line => {
      const request = JSON.parse(line), params = request.params ?? {};
      fs.appendFileSync(wirePath, JSON.stringify({method:request.method,sessionId:params.sessionId,meta:params._meta})+"\n");
      if (request.method === "initialize") return reply(request.id, {protocolVersion:1,agentCapabilities:{loadSession:true},authMethods:[]});
      if (request.method === "session/new" || request.method === "session/load") {
        currentModel = params._meta?.modelId ?? currentModel;
        currentEffort = params._meta?.reasoningEffort ?? currentEffort;
        return reply(request.id, {...(request.method === "session/new" ? {sessionId:"grok-warm-session"} : {}),
          models:{currentModelId:currentModel,availableModels:[{modelId:currentModel,name:currentModel}]},
          _meta:{"x.ai/sessionConfig":{options:[{id:currentModel,category:"model",selected:true},{id:currentEffort,category:"mode",selected:true}]}}});
      }
      if (request.method === "_x.ai/session/info") return reply(request.id, {result:{sessionId:params.sessionId}});
      if (request.method === "session/prompt") {
        process.stdout.write(JSON.stringify({jsonrpc:"2.0",method:"session/update",params:{sessionId:params.sessionId,
          update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"GROK_SINGLE_SPAWN_OK"}}}})+"\n");
        return reply(request.id, {stopReason:"end_turn"});
      }
      process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:request.id,error:{code:-32601,message:"Unsupported"}})+"\n");
    });
  `);
  const profile = resolveQualifiedAcpxProfile("grok", "grok-4.7");
  const children: ReturnType<typeof spawn>[] = [];
  const makeCommand = (spawnCount: { value: number }): VerifiedAcpxCommandLease => ({
    spawn: () => {
      spawnCount.value += 1;
      const child = spawn(process.execPath, [fixture], { cwd: root, env: {}, stdio: "pipe" });
      children.push(child);
      return child;
    },
    close: async () => undefined,
  });
  const deps = {
    createStore: () => createRuntimeStore({ stateDir }),
    createRegistry: () => createAgentRegistry({ overrides: { grok: [fixture, "agent", "stdio"] } }),
    awaitProviderOwnership: async () => undefined,
    awaitProviderExit: async () => undefined,
  };
  let port1: Awaited<ReturnType<typeof openQualifiedAcpxRuntime>> | null = null;
  let port2: Awaited<ReturnType<typeof openQualifiedAcpxRuntime>> | null = null;
  try {
    // Turn 1: fresh bootstrap + prompt (persists lastPromptAt in the ACPX store)
    const turn1Spawns = { value: 0 };
    port1 = await openQualifiedAcpxRuntime({
      profile,
      providerSessionKey: "grok-warm-key",
      cwd: root,
      stateDirectory: stateDir,
      permissionMode: "approve-all",
      permissionPolicy: { defaultAction: "approve" },
      systemInstructions: "Complete the task.",
      grokEffort: "high",
      command: makeCommand(turn1Spawns),
      launchEnvironment: {},
      mcpServers: [],
      credentialFenceFds: [3, 4],
      activateCredentialFenceOwner: async () => undefined,
      retainFailedAdmissionCleanup: () => undefined,
    }, deps);
    const identity1 = await port1.identity();
    const turn1 = port1.startTurn({ text: "Turn 1", requestId: "req-1" });
    for await (const _event of turn1.events) { /* drain */ }
    expect((await turn1.result).status).toBe("completed");
    await port1.close({ reason: "turn 1 complete" });
    port1 = null;
    expect(turn1Spawns.value).toBe(1);

    // Turn 2: restore with resumeIdentity — must connect on open, satisfy effort admission
    // in the single session/load spawn, skip _x.ai/session/info & refreshConsumedCommand,
    // and reuse the live process directly for session/prompt.
    const turn2Spawns = { value: 0 };
    const turn2Spans: string[] = [];
    const refreshConsumedCommand = vi.fn(async () => undefined);
    port2 = await openQualifiedAcpxRuntime({
      profile,
      providerSessionKey: "grok-warm-key",
      resumeIdentity: {
        acpxRecordId: identity1.acpxRecordId,
        backendSessionId: identity1.backendSessionId,
        agentSessionId: identity1.agentSessionId,
      },
      cwd: root,
      stateDirectory: stateDir,
      permissionMode: "approve-all",
      permissionPolicy: { defaultAction: "approve" },
      systemInstructions: "Complete the task.",
      grokEffort: "high",
      command: makeCommand(turn2Spawns),
      refreshConsumedCommand,
      launchEnvironment: {},
      mcpServers: [],
      credentialFenceFds: [3, 4],
      activateCredentialFenceOwner: async () => undefined,
      retainFailedAdmissionCleanup: () => undefined,
      onBootstrapSpan: (span) => { turn2Spans.push(span.name); },
    }, deps);
    expect(turn2Spawns.value).toBe(1);
    expect(refreshConsumedCommand).not.toHaveBeenCalled();
    expect(turn2Spans).not.toContain("acpx.config_admission");
    const output: string[] = [];
    const turn2 = port2.startTurn({ text: "Turn 2", requestId: "req-2" });
    for await (const event of turn2.events) {
      if (event.type === "text_delta") output.push(event.text);
    }
    expect((await turn2.result).status).toBe("completed");
    expect(output.join("")).toBe("GROK_SINGLE_SPAWN_OK");
    expect(turn2Spawns.value).toBe(1);
    await port2.close({ reason: "turn 2 complete" });
    port2 = null;

    const wire = (await readFile(wirePath, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    expect(wire.filter(r => ["session/new", "session/load", "session/resume"].includes(r.method)).map(r => r.method))
      .toEqual(["session/new", "session/load"]);
    expect(wire.some(r => r.method === "_x.ai/session/info")).toBe(false);
    expect(wire.filter(r => r.method === "session/prompt")).toHaveLength(2);
  } finally {
    if (port2) await port2.close({ reason: "test cleanup" }).catch(() => undefined);
    if (port1) await port1.close({ reason: "test cleanup" }).catch(() => undefined);
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await rm(root, { recursive: true, force: true });
  }
});

it("fails closed if Grok connect-on-open warm restore acknowledges a mismatched effort", async () => {
  const root = await mkdtemp(join(tmpdir(), "grok-connect-on-open-mismatch-"));
  const fixture = join(root, "grok.cjs"), stateDir = join(root, "state");
  await writeFile(fixture, String.raw`
    const readline = require("node:readline");
    const reply = (id, result) => process.stdout.write(JSON.stringify({jsonrpc:"2.0",id,result})+"\n");
    readline.createInterface({input:process.stdin}).on("line", line => {
      const request = JSON.parse(line), params = request.params ?? {};
      if (request.method === "initialize") return reply(request.id, {protocolVersion:1,agentCapabilities:{loadSession:true},authMethods:[]});
      if (request.method === "session/new") {
        return reply(request.id, {sessionId:"grok-warm-session",
          models:{currentModelId:"grok-4.7",availableModels:[{modelId:"grok-4.7",name:"grok-4.7"}]},
          _meta:{"x.ai/sessionConfig":{options:[{id:"grok-4.7",category:"model",selected:true},{id:"high",category:"mode",selected:true}]}}});
      }
      if (request.method === "session/load") {
        // Deliberately acknowledge "low" when "high" was requested to verify fail-closed admission.
        return reply(request.id, {
          models:{currentModelId:"grok-4.7",availableModels:[{modelId:"grok-4.7",name:"grok-4.7"}]},
          _meta:{"x.ai/sessionConfig":{options:[{id:"grok-4.7",category:"model",selected:true},{id:"low",category:"mode",selected:true}]}}});
      }
      if (request.method === "session/prompt") {
        return reply(request.id, {stopReason:"end_turn"});
      }
      process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:request.id,error:{code:-32601,message:"Unsupported"}})+"\n");
    });
  `);
  const profile = resolveQualifiedAcpxProfile("grok", "grok-4.7");
  const children: ReturnType<typeof spawn>[] = [];
  const makeCommand = (): VerifiedAcpxCommandLease => ({
    spawn: () => {
      const child = spawn(process.execPath, [fixture], { cwd: root, env: {}, stdio: "pipe" });
      children.push(child);
      return child;
    },
    close: async () => undefined,
  });
  const deps = {
    createStore: () => createRuntimeStore({ stateDir }),
    createRegistry: () => createAgentRegistry({ overrides: { grok: [fixture, "agent", "stdio"] } }),
    awaitProviderOwnership: async () => undefined,
    awaitProviderExit: async () => undefined,
  };
  let port1: Awaited<ReturnType<typeof openQualifiedAcpxRuntime>> | null = null;
  try {
    port1 = await openQualifiedAcpxRuntime({
      profile,
      providerSessionKey: "grok-mismatch-key",
      cwd: root,
      stateDirectory: stateDir,
      permissionMode: "approve-all",
      permissionPolicy: { defaultAction: "approve" },
      systemInstructions: "Complete the task.",
      grokEffort: "high",
      command: makeCommand(),
      launchEnvironment: {},
      mcpServers: [],
      credentialFenceFds: [3, 4],
      activateCredentialFenceOwner: async () => undefined,
      retainFailedAdmissionCleanup: () => undefined,
    }, deps);
    const identity1 = await port1.identity();
    const turn1 = port1.startTurn({ text: "Turn 1", requestId: "req-1" });
    for await (const _event of turn1.events) { /* drain */ }
    expect((await turn1.result).status).toBe("completed");
    await port1.close({ reason: "turn 1 complete" });
    port1 = null;

    const failure = await openQualifiedAcpxRuntime({
      profile,
      providerSessionKey: "grok-mismatch-key",
      resumeIdentity: {
        acpxRecordId: identity1.acpxRecordId,
        backendSessionId: identity1.backendSessionId,
        agentSessionId: identity1.agentSessionId,
      },
      cwd: root,
      stateDirectory: stateDir,
      permissionMode: "approve-all",
      permissionPolicy: { defaultAction: "approve" },
      systemInstructions: "Complete the task.",
      grokEffort: "high",
      command: makeCommand(),
      launchEnvironment: {},
      mcpServers: [],
      credentialFenceFds: [3, 4],
      activateCredentialFenceOwner: async () => undefined,
      retainFailedAdmissionCleanup: () => undefined,
    }, deps).catch(error => error);
    expect(acpxSidecarErrorCode(failure)).toBe("GROK_EFFORT_MISMATCH");
  } finally {
    if (port1) await port1.close({ reason: "test cleanup" }).catch(() => undefined);
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await rm(root, { recursive: true, force: true });
  }
});
