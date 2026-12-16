import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setHostProcessRestriction } from "@paperclipai/adapter-utils/host-process-policy";
import { findServerAdapter } from "../adapters/registry.js";
import { RUN_VALUE, SERVER_VALUE, carrying, createRemoteCommandFixture, type RemoteCommandFixture } from "./helpers/remote-command-fixture.js";

let fixture: RemoteCommandFixture;
beforeEach(async () => { fixture = await createRemoteCommandFixture(); });
afterEach(async () => { await fixture.cleanup(); });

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
    const result = await adapter.execute({
      runId: "run-1", agent: { id: "agent-1", companyId: "company-1", name: "Agent", adapterType: type, adapterConfig: {} },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: runConfig, context: { paperclipWorkspace: { cwd: fixture.workspace, source: "agent_home" } },
      onLog: async (_stream: string, text: string) => { logs.push(text); }, authToken: "example-token",
      runtimeCommandSpec: adapter.getRuntimeCommandSpec?.(runConfig), executionTarget: fixture.targets[transport],
    } as never);
    const calls = await fixture.recorded();
    expect(result, `${result.errorMessage}\n${logs.join("")}`).toMatchObject({ exitCode: 0, timedOut: false });
    expect(calls.map((call) => call.source)).toContain(engine);
    if (transport === "sandbox" && type !== "grok_local" && engine === "cli") expect(calls.map((call) => call.source)).toContain("install");
    expect(carrying(calls.filter((call) => call.source === engine), RUN_VALUE)).not.toEqual([]);
    expect(carrying(calls, SERVER_VALUE)).toEqual([]);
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
      } as never);
      const calls = await fixture.recorded();
      if (name !== "codex" && name !== "acpx kimi") expect(calls.length, JSON.stringify(result.checks)).toBeGreaterThan(0);
      if (name === "opencode") expect(calls.map((call) => call.source)).toContain("cli");
      expect(carrying(calls, SERVER_VALUE)).toEqual([]);
    }, 120_000);
});

describe("server settings used as a fallback for a run", () => {
  it.each([
    ["claude_local", "cli", false, false], ["claude_local", "cli", true, false], ["claude_local", "acp", false, false], ["claude_local", "acp", true, false],
    ["codex_local", "acp", false, true], ["codex_local", "acp", true, false],
  ] as const)("%s (%s) with restricted %s receives them: %s", async (type, engine, restricted, received) => {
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
    expect(carrying(agentCalls, SERVER_VALUE).length > 0).toBe(received);
  }, 60_000);
});
