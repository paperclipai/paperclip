import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setHostProcessRestriction } from "@paperclipai/adapter-utils/host-process-policy";
import { runAdapterExecutionTargetShellCommand } from "@paperclipai/adapter-utils/execution-target";
import { defaultPathForPlatform } from "@paperclipai/adapter-utils/server-utils";
import { findServerAdapter } from "../adapters/registry.js";
import { RUN_VALUE, SERVER_VALUE, carrying, createRemoteCommandFixture, type RemoteCommandFixture } from "./helpers/remote-command-fixture.js";

let fixture: RemoteCommandFixture;
beforeEach(async () => { fixture = await createRemoteCommandFixture(); });
afterEach(async () => {
  const unexpected = await fixture.unexpectedPrograms();
  await fixture.cleanup();
  expect(unexpected, "A command used a program that has no stand-in").toEqual([]);
});

const ADAPTERS = [
  ["claude_local", "cli"], ["claude_local", "acp"], ["codex_local", "cli"], ["codex_local", "acp"],
  ["cursor", "cli"], ["gemini_local", "cli"], ["gemini_local", "acp"], ["grok_local", "cli"],
  ["kimi_local", "cli"], ["kimi_local", "acp"], ["opencode_local", "cli"], ["pi_local", "cli"],
] as const;
const CASES = ADAPTERS.flatMap(([type, engine]) => (["sandbox", "ssh"] as const).map((transport) => [type, engine, transport] as const));

function config(type: string, engine: string, transport: string) {
  const managedAccount = engine === "acp" && transport === "ssh";
  return {
    engine, timeoutSec: 20, ...(managedAccount ? { managedAiConnection: { connectionId: "connection-1" } } : {}), model: type === "opencode_local" || type === "pi_local" ? "openai/example" : "example",
    env: {
      EXAMPLE_RUN_ONLY: RUN_VALUE, OPENAI_API_KEY: "example", ANTHROPIC_API_KEY: "example", GEMINI_API_KEY: "example",
      KIMI_API_KEY: "example", XAI_API_KEY: "example", CURSOR_API_KEY: "example",
      ...(managedAccount && type === "claude_local" ? { CLAUDE_CONFIG_DIR: fixture.workspace } : {}),
    },
  };
}

const RUNNER_PROVIDERS = [
  ["opencode", { provider: "opencode", model: "openrouter/example/model" }],
  ["codex", { provider: "codex", model: "example" }],
  ...(["claude", "grok", "cursor", "pi", "copilot", "kimi", "antigravity"] as const)
    .map((acpxAgent) => [`acpx ${acpxAgent}`, { provider: "acpx", acpxAgent, model: "example/model" }] as const),
] as const;

describe("commands on a remote target get only the run's own environment", () => {
  it.each(CASES)("%s (%s) run on %s", async (type, engine, transport) => {
    if (transport === "ssh" || engine === "acp" || type === "grok_local") await fixture.preinstall();
    const adapter = findServerAdapter(type)!;
    const runConfig = config(type, engine, transport);
    const logs: string[] = [];
    const recorded: unknown[] = [];
    const result = await adapter.execute({
      runId: "run-1", agent: { id: "agent-1", companyId: "company-1", name: "Agent", adapterType: type, adapterConfig: {} },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: runConfig, context: { paperclipWorkspace: { cwd: fixture.workspace, source: "agent_home" } },
      onLog: async (_stream: string, text: string) => { logs.push(text); }, onMeta: async (meta: unknown) => { recorded.push(meta); }, authToken: "example-token",
      runtimeCommandSpec: adapter.getRuntimeCommandSpec?.(runConfig), executionTarget: fixture.targets[transport],
    } as never);
    const calls = await fixture.recorded();
    expect(result, `${result.errorMessage}\n${logs.join("")}`).toMatchObject({ exitCode: 0, timedOut: false });
    expect(calls.map((call) => call.source)).toContain(engine);
    if (transport === "sandbox" && type !== "grok_local" && engine === "cli") expect(calls.map((call) => call.source)).toContain("install");
    expect(carrying(calls.filter((call) => call.source === engine), RUN_VALUE)).not.toEqual([]);
    expect(carrying(calls, SERVER_VALUE)).toEqual([]);
    expect(recorded).not.toEqual([]);
    expect(JSON.stringify([recorded, logs, result])).not.toContain(SERVER_VALUE);
  }, 60_000);

  it.each(CASES)("%s (%s) environment test on %s", async (type, engine, transport) => {
    if (transport === "ssh" || engine === "acp" || type === "grok_local") await fixture.preinstall();
    const result = await findServerAdapter(type)!.testEnvironment({
      companyId: "company-1", adapterType: type, config: { ...config(type, engine, transport), cwd: fixture.remoteCwd },
      executionTarget: fixture.targets[transport], environmentName: "Example",
    } as never);
    const calls = await fixture.recorded();
    expect(result.checks.filter((check) => check.level === "error")).toEqual([]);
    if (!(engine === "acp" && transport === "ssh")) expect(calls.length).toBeGreaterThan(0);
    if (engine === "cli" && !(type === "cursor" && transport === "sandbox")) expect(carrying(calls.filter((call) => call.source === "cli"), RUN_VALUE)).not.toEqual([]);
    expect(carrying(calls, SERVER_VALUE)).toEqual([]);
  }, 60_000);

  it.each(RUNNER_PROVIDERS.flatMap(([name, provider]) => (["sandbox", "ssh"] as const).map((transport) => [name, transport, provider] as const)))(
    "paperclip_runner %s environment test on %s", async (name, transport, provider) => {
      await fixture.preinstall();
      const result = await findServerAdapter("paperclip_runner")!.testEnvironment({
        companyId: "company-1", adapterType: "paperclip_runner", executionTarget: fixture.targets[transport], environmentName: "Example",
        config: { ...config("paperclip_runner", "cli", transport), ...provider, cwd: fixture.remoteCwd,
          env: { ...config("paperclip_runner", "cli", transport).env, COPILOT_GITHUB_TOKEN: "example" } },
      } as never).catch((error: unknown) => {
        if (name !== "codex" || transport !== "ssh") throw error;
        return { checks: [], stopped: true };
      });
      const calls = await fixture.recorded();
      if ("stopped" in result) expect(calls.map((call) => call.source)).toContain("ssh call");
      if (name !== "codex" && name !== "acpx kimi") expect(calls.length, JSON.stringify(result.checks)).toBeGreaterThan(0);
      if (name === "opencode") expect(calls.map((call) => call.source)).toContain("cli");
      expect(carrying(calls, SERVER_VALUE)).toEqual([]);
    }, 120_000);
});

describe("the stand-in programs for these tests", () => {
  const script = ["npm", "npx", "curl", "wget", "pnpm", "sudo", "ssh", "claude", "codex", "sh", "bash"].map((name) => `command -v ${name}`).join("; ");

  it.each(["sandbox", "ssh"] as const)("are the only ones a command can find on %s, even with a standard PATH", async (transport) => {
    await fixture.preinstall();
    for (const env of [{}, { PATH: defaultPathForPlatform() }] as Record<string, string>[]) {
      const result = await runAdapterExecutionTargetShellCommand("run-1", fixture.targets[transport] as never, script,
        { cwd: fixture.remoteCwd, env, timeoutSec: 20, graceSec: 1 });
      const found = result.stdout.split("\n").filter(Boolean);
      expect(found).toHaveLength(11);
      expect(found.filter((file) => !file.startsWith(`${fixture.root}/`))).toEqual([]);
    }
  });

  it.each([["wget https://example.test/install"], ["uvx example"]])("report %s as a program without a stand-in", async (command) => {
    const other = await createRemoteCommandFixture();
    try {
      for (const transport of ["sandbox", "ssh"] as const) {
        await runAdapterExecutionTargetShellCommand("run-1", other.targets[transport] as never, command, { cwd: other.remoteCwd, env: {}, timeoutSec: 20, graceSec: 1 });
      }
      expect(await other.unexpectedPrograms()).toHaveLength(2);
    } finally {
      await other.cleanup();
    }
  });
});

describe("server settings used as a fallback for a run", () => {
  const HEADER_SET = "because the run already sets its agent id header";
  it.each([
    ["claude_local", "cli", false, false, HEADER_SET], ["claude_local", "cli", true, false, HEADER_SET],
    ["claude_local", "acp", false, false, HEADER_SET], ["claude_local", "acp", true, false, HEADER_SET],
    ["codex_local", "acp", false, true, "as before"], ["codex_local", "acp", true, false, "because only managed sandboxes are allowed"],
  ] as const)("%s (%s) with restricted %s receives them: %s, %s", async (type, engine, restricted, received, _reason) => {
    await fixture.preinstall();
    Object.assign(process.env, { ANTHROPIC_BASE_URL: "https://openrouter.ai/api", ANTHROPIC_CUSTOM_HEADERS: `X-Server: ${SERVER_VALUE}`, OPENAI_API_KEY: SERVER_VALUE });
    const runConfig = config(type, engine, "sandbox");
    const { OPENAI_API_KEY: _key, ...env } = runConfig.env;
    const restore = setHostProcessRestriction(() => restricted);
    try {
      await findServerAdapter(type)!.execute({
        runId: "run-1", agent: { id: "agent-1", companyId: "company-1", name: "Agent", adapterType: type, adapterConfig: {} },
        runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
        config: { ...runConfig, env }, context: { paperclipWorkspace: { cwd: fixture.workspace, source: "agent_home" } },
        onLog: async () => {}, authToken: "example-token", executionTarget: fixture.targets.sandbox,
      } as never);
    } finally {
      restore();
    }
    const agentCalls = (await fixture.recorded()).filter((call) => call.source === engine);
    expect(carrying(agentCalls, RUN_VALUE)).not.toEqual([]);
    if (type === "claude_local") expect(carrying(agentCalls, "X-Anthropic-Agent-Id: agent-1")).not.toEqual([]);
    expect(carrying(agentCalls, SERVER_VALUE).length > 0).toBe(received);
  }, 60_000);
});

const PROXY = "http://server-proxy.example";
const REGISTRY = "https://server-registry.example";

describe("server network settings on remote setup commands", () => {
  const networkSettings = (calls: { source: string; raw?: string }[], source: string) => calls.filter((call) => call.source === source)
    .map((call) => (JSON.parse(call.raw!) as { env: Record<string, string> }).env)
    .map((env) => [env.HTTPS_PROXY, env.npm_config_registry]);

  it.each(["claude_local", "gemini_local", "kimi_local", "opencode_local", "pi_local"]
    .flatMap((type) => [[type, false], [type, true]] as const))("%s installation with restricted %s", async (type, restricted) => {
    Object.assign(process.env, { HTTPS_PROXY: PROXY, npm_config_registry: REGISTRY });
    const adapter = findServerAdapter(type)!;
    const runConfig = config(type, "cli", "sandbox");
    const restore = setHostProcessRestriction(() => restricted);
    await adapter.execute({
      runId: "run-1", agent: { id: "agent-1", companyId: "company-1", name: "Agent", adapterType: type, adapterConfig: {} },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: runConfig, context: { paperclipWorkspace: { cwd: fixture.workspace, source: "agent_home" } },
      onLog: async () => {}, authToken: "example-token", runtimeCommandSpec: adapter.getRuntimeCommandSpec?.(runConfig), executionTarget: fixture.targets.sandbox,
    } as never).finally(restore);
    const calls = await fixture.recorded();
    const expected = restricted ? [undefined, undefined] : [PROXY, REGISTRY];
    expect(networkSettings(calls, "install")).not.toEqual([]);
    for (const values of networkSettings(calls, "install")) expect(values).toEqual(expected);
    expect(networkSettings(calls, "cli")).toContainEqual([undefined, undefined]);
    expect(carrying(calls, SERVER_VALUE)).toEqual([]);
  }, 60_000);

  it.each([["opencode_local", {}], ["pi_local", {}], ["paperclip_runner", { provider: "opencode", model: "openrouter/example/model" }]]
    .flatMap(([type, provider]) => (["sandbox", "ssh"] as const).flatMap((transport) => [false, true].map((restricted) => [type, transport, restricted, provider] as const))))(
    "%s environment test on %s with restricted %s", async (type, transport, restricted, provider) => {
      await fixture.preinstall();
      Object.assign(process.env, { HTTPS_PROXY: PROXY, npm_config_registry: REGISTRY });
      const restore = setHostProcessRestriction(() => restricted);
      await findServerAdapter(type as string)!.testEnvironment({
        companyId: "company-1", adapterType: type, config: { ...config(type as string, "cli", transport), ...(provider as object), cwd: fixture.remoteCwd },
        executionTarget: fixture.targets[transport], environmentName: "Example",
      } as never).finally(restore);
      const calls = await fixture.recorded();
      expect(networkSettings(calls, "cli")).toContainEqual(restricted ? [undefined, undefined] : [PROXY, REGISTRY]);
      if (restricted) expect([...carrying(calls, PROXY), ...carrying(calls, REGISTRY)]).toEqual([]);
      expect(carrying(calls, SERVER_VALUE)).toEqual([]);
    }, 60_000);
});

describe("the server's own settings in run records", () => {
  it.each(ADAPTERS.flatMap(([type, engine]) => (["local", "sandbox"] as const).map((place) => [type, engine, place] as const)))("%s (%s) %s run records none of them", async (type, engine, place) => {
    await fixture.preinstall();
    const setting = JSON.stringify({ provider: { example: { options: { baseURL: "https://example.test", headers: { "X-Server": SERVER_VALUE } } } } });
    Object.assign(process.env, {
      PATH: `${fixture.root}/sandbox-bin:/usr/bin:/bin`, OPENCODE_CONFIG_CONTENT: setting, PAPERCLIP_OPENCODE_PROVIDERS: setting,
      ANTHROPIC_BASE_URL: "https://openrouter.ai/api", ANTHROPIC_CUSTOM_HEADERS: `X-Server: ${SERVER_VALUE}`,
    });
    const recorded: unknown[] = [];
    const result = await findServerAdapter(type)!.execute({
      runId: "run-1", agent: { id: "agent-1", companyId: "company-1", name: "Agent", adapterType: type, adapterConfig: {} },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: config(type, engine, "sandbox"), context: { paperclipWorkspace: { cwd: fixture.workspace, source: "agent_home" } },
      onLog: async (_stream: string, text: string) => { recorded.push(text); }, onMeta: async (meta: unknown) => { recorded.push({ meta }); },
      authToken: "example-token", ...(place === "sandbox" ? { executionTarget: fixture.targets.sandbox } : {}),
    } as never);
    expect(recorded.some((entry) => typeof entry === "object"), JSON.stringify([result, recorded])).toBe(true);
    expect(JSON.stringify([recorded, result])).not.toContain(SERVER_VALUE);
  }, 60_000);
});
