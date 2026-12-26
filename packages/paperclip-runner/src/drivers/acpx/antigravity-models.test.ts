import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { access, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CodexAcpxDriver } from "./codex-acpx-driver.js";
import { acpxCapabilities, acpxDriverDescriptor, validateAcpxDriverConfig } from "./driver-profile.js";
import { verifyQualifiedAcpxInstallation } from "./installation-integrity.js";
import { assertAcpxProfileReleased, resolveQualifiedAcpxProfile } from "./qualified-profiles.js";

const setup = vi.hoisted(() => ({ spawn: vi.fn(), close: vi.fn(async () => undefined), verify: vi.fn(), uncertainRetirement: false, spec: vi.fn((..._args: unknown[]) => ({ pinned: true })) }));
vi.mock("./antigravity-installation.js", () => ({ antigravityNativeDistributionSpec: setup.spec }));
vi.mock("./installation-integrity.js", async original => ({
  ...await original<typeof import("./installation-integrity.js")>(), verifyNativeAcpxInstallation: setup.verify,
}));
vi.mock("./antigravity-process.js", async original => {
  const actual = await original<typeof import("./antigravity-process.js")>();
  return { ...actual, retireAntigravityProcess: (...args: Parameters<typeof actual.retireAntigravityProcess>) => setup.uncertainRetirement
    ? Promise.reject(new Error("controlled retirement uncertainty")) : actual.retireAntigravityProcess(...args) };
});
import { AntigravityModelDiscoveryCleanupError, discoverAntigravityModels } from "./antigravity-models.js";
import { AntigravityRuntimeUnavailableError } from "./antigravity-runtime-unavailable.js";

const roots: string[] = [], children: ChildProcess[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) { try { process.kill(-child.pid!, "SIGKILL"); } catch {} }
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  setup.uncertainRetirement = false;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

async function fixture(mode = "success") {
  const home = await realpath(await mkdtemp(join(tmpdir(), "paperclip-antigravity-models-test-"))); roots.push(home);
  const peer = join(home, "peer.cjs");
  await writeFile(peer, `
const fs=require('node:fs'),path=require('node:path'),readline=require('node:readline');
const home=process.argv[2],mode=process.argv[3],requests=[];
if(mode==='stubborn') {
 process.on('SIGTERM',()=>{});
 const child=require('node:child_process').spawn(process.execPath,['-e',"process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"],{stdio:'ignore'});
 fs.writeFileSync(path.join(home,'descendant.pid'),String(child.pid));
}
const reader=readline.createInterface({input:process.stdin});
const reply=(id,result)=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result})+'\\n');
reader.on('line',line=>{
 const request=JSON.parse(line);requests.push(request);fs.writeFileSync(path.join(home,'requests.json'),JSON.stringify(requests));
 if(request.method==='initialize') {
  reply(request.id,{protocolVersion:1,agentInfo:{name:mode==='wrong-agent'?'other-acp':'Antigravity ACP Server',version:mode==='wrong-version'?'1.5.2':'1.5.19'},agentCapabilities:{_meta:{antigravity:{systemPrompt:{append:true}}}},authMethods:[{id:'oauth-personal'}]});
 } else if(request.method==='session/new') {
  if(mode==='blocked'||mode==='stubborn') return;
  if(mode==='error') {process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,error:{code:-32000,message:'private-token-do-not-expose'}})+'\\n');return;}
  if(mode==='bad-utf8') {process.stdout.write(Buffer.from([255,10]));return;}
  if(mode==='overflow') {process.stdout.write('x'.repeat(2*1024*1024+10));return;}
  const models=[{modelId:'gemini-4-neon-high',name:'Gemini 4 Neon (High)'},{modelId:'gemini-3.8-flash-low',name:'Gemini 3.8 Flash (Low)'}];
  let currentModelId='gemini-4-neon-high';
  if(mode==='duplicate') models.push(models[0]);
  if(mode==='unknown-default') currentModelId='unavailable-model';
  if(mode==='bad-label') models[0].name='bad\\u0000label';
  if(mode==='auto-model') models[0].modelId='auto';
  if(mode==='many-models') models.splice(0,models.length,...Array.from({length:201},(_,i)=>({modelId:'gemini-'+i,name:'Gemini '+i})));
  if(mode==='empty-models') models.splice(0,models.length);
  reply(mode==='wrong-id'?91:request.id,{sessionId:'s-catalog',models:{availableModels:models,currentModelId}});
 } else throw new Error('unexpected method '+request.method);
});
reader.on('close',()=>mode==='stubborn'||mode==='blocked'?setInterval(()=>{},1000):process.exit(0));
`);
  setup.verify.mockResolvedValue({ openCommand: async () => ({ spawn: setup.spawn, close: setup.close }) });
  setup.spawn.mockImplementation((_args, options) => {
    const child = spawn(process.execPath, [peer, home, mode], { ...options, detached: true }); children.push(child); return child;
  });
  return home;
}

describe("Antigravity prompt-free account model discovery", () => {
  it("returns account models from agy acp session/new after process retirement with no ambient auth", async () => {
    const home = await fixture(), fetch = vi.fn(() => { throw new Error("direct account requests forbidden"); }); vi.stubGlobal("fetch", fetch);
    vi.stubEnv("HTTP_PROXY", "http://proxy.example.test:3128");
    const result = await discoverAntigravityModels(home);
    expect(result).toEqual({
      models: [{ id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" }, { id: "gemini-3.8-flash-low", label: "Gemini 3.8 Flash (Low)" }],
      defaultModelId: "gemini-4-neon-high",
    });
    const requests = JSON.parse(await readFile(join(home, "requests.json"), "utf8"));
    expect(requests.map((value: { method: string }) => value.method)).toEqual(["initialize", "session/new"]);
    expect(setup.spawn.mock.calls[0]![1]).toMatchObject({
      detached: true,
      env: {
        HTTP_PROXY: "http://proxy.example.test:3128",
        GEMINI_HOME: home,
        AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
        AGY_CLI_DISABLE_AUTO_UPDATE: "1",
        BROWSER: "/usr/bin/true",
      },
    });
    expect(Object.keys(setup.spawn.mock.calls[0]![1].env).some(key => /^(?:GOOGLE_|GEMINI_API|ANTIGRAVITY_|PYTHON|NODE_OPTIONS)/.test(key))).toBe(false);
    expect(children[0]!.exitCode).toBe(0); expect(setup.close).toHaveBeenCalledOnce(); expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["wrong-agent", "wrong-version", "wrong-id", "duplicate", "unknown-default", "bad-label", "auto-model", "many-models", "empty-models", "bad-utf8", "overflow", "error"])("rejects %s and retires the process without exposing native text", async mode => {
    const home = await fixture(mode);
    await expect(discoverAntigravityModels(home)).rejects.toThrow("Could not load models for this Google account");
    expect(children[0]!.exitCode).toBe(0); expect(setup.close).toHaveBeenCalledOnce();
    if (mode === "wrong-agent" || mode === "wrong-version") expect(JSON.parse(await readFile(join(home, "requests.json"), "utf8"))).toHaveLength(1);
  });

  it("reports a missing runtime by its own error without launching", async () => {
    const home = await fixture();
    setup.verify.mockRejectedValueOnce(Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" }));
    const failure = await discoverAntigravityModels(home).catch(error => error);
    expect(failure).toBeInstanceOf(AntigravityRuntimeUnavailableError);
    expect(failure.code).toBe("ANTIGRAVITY_RUNTIME_UNAVAILABLE");
    expect(setup.spawn).not.toHaveBeenCalled();
  });

  it("cancellation retires a blocked catalog process and inherited descendant before rejecting", async () => {
    const home = await fixture("stubborn"), controller = new AbortController();
    const result = discoverAntigravityModels(home, { signal: controller.signal });
    void result.catch(() => undefined);
    await vi.waitFor(async () => expect(JSON.parse(await readFile(join(home, "requests.json"), "utf8"))).toHaveLength(2));
    const descendant = (await readFile(join(home, "descendant.pid"), "utf8")).trim();
    controller.abort();
    await expect(result).rejects.toThrow("Could not load models for this Google account");
    expect(children[0]!.signalCode).toBe("SIGKILL"); expect(setup.close).toHaveBeenCalledOnce();
    let state = "";
    try { state = execFileSync("/bin/ps", ["-o", "stat=", "-p", descendant], { encoding: "utf8" }).trim(); } catch {}
    expect(state === "" || state.startsWith("Z")).toBe(true);
  });

  it("retains the actual child, lease and caller home through cleanup uncertainty, then releases exactly once after physical exit", async () => {
    const home = await fixture("error"); setup.uncertainRetirement = true;
    const error = await discoverAntigravityModels(home).catch(error => error);
    expect(error).toBeInstanceOf(AntigravityModelDiscoveryCleanupError);
    expect(error.operationError.message).toContain("Could not load models");
    expect(error.cleanupError.message).toBe("controlled retirement uncertainty");
    expect(error.message).not.toContain("private-token");
    expect(children[0]!.exitCode).toBeNull(); expect(children[0]!.signalCode).toBeNull();
    expect(setup.close).not.toHaveBeenCalled();
    const releaseHome = vi.fn(() => rm(home, { recursive: true, force: true }));
    const cleaned = error.retired.then(releaseHome);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(releaseHome).not.toHaveBeenCalled(); await expect(access(home)).resolves.toBeUndefined();
    setup.uncertainRetirement = false;
    process.kill(-children[0]!.pid!, "SIGTERM");
    await cleaned;
    expect(setup.close).toHaveBeenCalledOnce(); expect(releaseHome).toHaveBeenCalledOnce();
    expect(children[0]!.signalCode).toBe("SIGTERM");
    await expect(access(home)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("enforces its real 30-second overall deadline and physically retires a blocked metadata call", async () => {
    const home = await fixture("blocked"), start = Date.now();
    await expect(discoverAntigravityModels(home)).rejects.toThrow("Could not load models for this Google account");
    expect(Date.now() - start).toBeGreaterThanOrEqual(29_500);
    expect(Date.now() - start).toBeLessThan(35_000);
    expect(children[0]!.signalCode).toBe("SIGTERM"); expect(setup.close).toHaveBeenCalledOnce();
    expect(JSON.parse(await readFile(join(home, "requests.json"), "utf8")).map((value: { method: string }) => value.method)).toEqual(["initialize", "session/new"]);
  }, 40_000);
});

describe("Antigravity qualified release boundaries", () => {
  it("retains release admission for all qualified providers, including Copilot's separate capability status", () => {
    for (const agent of ["claude", "codex", "grok", "cursor", "pi", "copilot", "kimi", "antigravity"] as const) {
      expect(() => assertAcpxProfileReleased(agent)).not.toThrow();
    }
    expect(acpxCapabilities("copilot")).toMatchObject({ typedEvents: true, dynamicTools: true });
  });

  it("preserves the caller's exact model under the qualified revision 3 profile", () => {
    const profile = resolveQualifiedAcpxProfile("antigravity", "caller-exact-model");
    expect(profile).toMatchObject({
      agent: "antigravity", agentProfileVersion: 3, qualificationModel: "caller-exact-model", reportedModelId: "caller-exact-model",
    });
    expect(profile.qualificationStatus).toBeUndefined();
    expect(validateAcpxDriverConfig({ agent: "antigravity", model: "caller-exact-model" }))
      .toEqual({ ok: true, config: { agent: "antigravity", model: "caller-exact-model", permissionMode: "approve-all" }, issues: [] });
    expect(() => assertAcpxProfileReleased("antigravity")).not.toThrow();
  });

  it("advertises qualified runtime capabilities including session resume and tool refresh while keeping usage unverified", () => {
    expect(acpxDriverDescriptor("antigravity")).toMatchObject({ displayName: "Google Antigravity via ACPX",
      runtimeContextCapabilities: { instructions: "native", skills: "native", mcp: "native" } });
    expect(acpxCapabilities("antigravity")).toMatchObject({
      resume: true, toolRefreshOnResume: true, typedEvents: true, interruption: true,
      structuredResult: true, read: true, reconciliation: true, usage: false,
      dynamicTools: true, runtimeRequestResolution: true, runtimeRequestHandoff: true,
    });
  });

  it("constructs directly without opening a runtime host eagerly", () => {
    const openHost = vi.fn();
    expect(() => new CodexAcpxDriver({ agent: "antigravity", model: "caller-exact-model", runtimeDirectory: "/unused",
      providerPolicy: { readOnly: false } }, { openHost })).not.toThrow();
    expect(openHost).not.toHaveBeenCalled();
  });

  it("rejects raw npm installation lookup when the caller omits a resolved package path", async () => {
    const profile = resolveQualifiedAcpxProfile("antigravity", "caller-exact-model");
    const resolvePackage = vi.fn();
    await expect(verifyQualifiedAcpxInstallation(profile, resolvePackage)).rejects.toThrow();
  });
});
