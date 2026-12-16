import {describe,expect,it} from "vitest";
import {resolveHeartbeatNativeLifecyclePolicy} from "./heartbeat/native-lifecycle.js";
import {resolveRunnerEnvironmentForRun,resolveWarmRunnerIdleTimeoutMsForRun,runnerLifecycleDefaultNeedsLeaseProbe} from "./runner-environment-lifecycle.js";

it.each([undefined,"codex","acpx","opencode"])("defaults plugin Runner execution to warm without provider gates: %s",provider=>{
 const environment={driver:"plugin" as const,config:{pluginKey:"fixture",driverKey:"tasks",driverConfig:{}}};
 expect(resolveRunnerEnvironmentForRun(environment,"paperclip_runner",{provider,idleTimeoutMs:1234},undefined,"selected-account:generation")).toMatchObject({config:{runnerLifecycleMode:"warm",runnerIdleTimeoutMs:1234}});
 expect(environment.config).not.toHaveProperty("runnerLifecycleMode");
});
it("keeps plugin-owned credentials per-turn without changing admitted recovery",()=>{
 const environment={driver:"plugin" as const,config:{pluginKey:"fixture",driverKey:"tasks",driverConfig:{},runnerLifecycleMode:"warm"}};
 expect(resolveRunnerEnvironmentForRun(environment,"paperclip_runner",{lifecycleMode:"warm"})).toMatchObject({config:{runnerLifecycleMode:"per_turn"}});
 expect(resolveRunnerEnvironmentForRun(environment,"paperclip_runner",{},"warm")).toMatchObject({config:{runnerLifecycleMode:"warm"}});
});
it("preserves explicit per-turn settings and the admitted recovery policy",()=>{
 const environment={driver:"plugin" as const,config:{pluginKey:"fixture",driverKey:"tasks",driverConfig:{}}};
 expect(resolveRunnerEnvironmentForRun(environment,"paperclip_runner",{lifecycleMode:"per_turn"},undefined,"account:generation")).toMatchObject({config:{runnerLifecycleMode:"per_turn"}});
 expect(resolveRunnerEnvironmentForRun(environment,"paperclip_runner",{},"per_turn")).toMatchObject({config:{runnerLifecycleMode:"per_turn"}});
 expect(resolveRunnerEnvironmentForRun({...environment,config:{...environment.config,runnerLifecycleMode:"per_turn"}},"paperclip_runner",{lifecycleMode:"warm"},undefined,"account:generation")).toMatchObject({config:{runnerLifecycleMode:"per_turn"}});
 expect(resolveRunnerEnvironmentForRun(environment,"claude_local",{})).toBe(environment);
});
it("forwards the run's warm idle window for a warm sandbox-provider run only",()=>{
 const sandbox={driver:"sandbox" as const,config:{provider:"daytona",reuseLease:true}};
 // Agent-level warm with an inherited environment lifecycle: the provider must see the agent's window.
 expect(resolveWarmRunnerIdleTimeoutMsForRun(sandbox,"paperclip_runner",{lifecycleMode:"warm",idleTimeoutMs:900_000})).toBe(900_000);
 // The environment's own window wins over the agent's.
 expect(resolveWarmRunnerIdleTimeoutMsForRun({...sandbox,config:{...sandbox.config,runnerLifecycleMode:"warm",runnerIdleTimeoutMs:600_000}},"paperclip_runner",{idleTimeoutMs:900_000})).toBe(600_000);
 expect(resolveWarmRunnerIdleTimeoutMsForRun(sandbox,"paperclip_runner",{},"warm")).toBe(300_000);
 expect(resolveWarmRunnerIdleTimeoutMsForRun(sandbox,"paperclip_runner",{lifecycleMode:"per_turn",idleTimeoutMs:900_000})).toBeUndefined();
 expect(resolveWarmRunnerIdleTimeoutMsForRun({...sandbox,config:{...sandbox.config,runnerLifecycleMode:"per_turn"}},"paperclip_runner",{lifecycleMode:"warm"})).toBeUndefined();
 expect(resolveWarmRunnerIdleTimeoutMsForRun(sandbox,"claude_local",{lifecycleMode:"warm"})).toBeUndefined();
 expect(resolveWarmRunnerIdleTimeoutMsForRun({driver:"plugin" as const,config:{}},"paperclip_runner",{lifecycleMode:"warm"})).toBeUndefined();
});

describe("remote-sandbox warm default", () => {
  const inheriting = { driver: "sandbox" as const, config: { provider: "daytona", reuseLease: false } };
  const supported = { reusableLeaseSupported: true };
  const opencode = { provider: "opencode", model: "openai/gpt-5" };
  const claude = { provider: "acpx", acpxAgent: "claude", model: "claude-sonnet-4-6" };
  const grok = { provider: "acpx", acpxAgent: "grok", model: "grok-4" };
  const cursor = { provider: "acpx", acpxAgent: "cursor", model: "gpt-5" };

  it.each([
    ["Codex", { provider: "codex" }, true],
    // Rule 3: an omitted provider resolves to Codex, as the runtime resolves it.
    ["an omitted provider (Codex)", {}, true],
    ["OpenCode", opencode, true],
    ["ACPX Claude", claude, true],
    ["ACPX Grok, which has no proven warm session", grok, false],
    ["an unmeasured ACPX harness", cursor, false],
    ["a config the runtime refuses", { provider: "opencode" }, false],
  ] as const)("%s on a provider with reusable leases: warm=%s", (_name, adapterConfig, warm) => {
    const resolved = resolveRunnerEnvironmentForRun(inheriting, "paperclip_runner", adapterConfig, undefined, undefined, supported);
    expect(resolved.config.reuseLease).toBe(warm);
    expect(resolveWarmRunnerIdleTimeoutMsForRun(inheriting, "paperclip_runner", adapterConfig, undefined, supported))
      .toBe(warm ? 300_000 : undefined);
    expect(runnerLifecycleDefaultNeedsLeaseProbe(inheriting, "paperclip_runner", adapterConfig)).toBe(warm);
    // The shared environment itself is never rewritten.
    expect(inheriting.config.reuseLease).toBe(false);
  });

  // Rule 1: a provider without reusable leases (E2B, Modal, fake) keeps master's per-turn behavior.
  it.each([{ provider: "codex" }, {}, claude])("keeps %j per-turn on a provider without reusable leases", (adapterConfig) => {
    for (const context of [{}, { reusableLeaseSupported: false }]) {
      expect(resolveRunnerEnvironmentForRun(inheriting, "paperclip_runner", adapterConfig, undefined, undefined, context)).toBe(inheriting);
      expect(resolveWarmRunnerIdleTimeoutMsForRun(inheriting, "paperclip_runner", adapterConfig, undefined, context)).toBeUndefined();
    }
  });

  // Rule 2: explicit configuration wins and needs no probe.
  it("honors explicit lifecycles and the configured idle window", () => {
    const pinned = { driver: "sandbox" as const, config: { provider: "daytona", runnerLifecycleMode: "per_turn" } };
    expect(resolveRunnerEnvironmentForRun(pinned, "paperclip_runner", { provider: "codex" }, undefined, undefined, supported)).toBe(pinned);
    expect(runnerLifecycleDefaultNeedsLeaseProbe(pinned, "paperclip_runner", { provider: "codex" })).toBe(false);
    expect(resolveRunnerEnvironmentForRun(inheriting, "paperclip_runner", { provider: "codex", lifecycleMode: "per_turn" }, undefined, undefined, supported)).toBe(inheriting);
    expect(runnerLifecycleDefaultNeedsLeaseProbe(inheriting, "paperclip_runner", { lifecycleMode: "per_turn" })).toBe(false);
    expect(resolveRunnerEnvironmentForRun(inheriting, "paperclip_runner", { provider: "codex" }, "per_turn", undefined, supported)).toBe(inheriting);
    expect(runnerLifecycleDefaultNeedsLeaseProbe(inheriting, "paperclip_runner", {}, "per_turn")).toBe(false);
    expect(resolveWarmRunnerIdleTimeoutMsForRun(inheriting, "paperclip_runner", { idleTimeoutMs: 900_000 }, undefined, supported)).toBe(900_000);
    expect(resolveWarmRunnerIdleTimeoutMsForRun({ ...inheriting, config: { ...inheriting.config, runnerIdleTimeoutMs: 600_000 } },
      "paperclip_runner", { idleTimeoutMs: 900_000 }, undefined, supported)).toBe(600_000);
  });

  it("defaults a managed AI run to warm only for a harness with a proven managed warm session", () => {
    for (const adapterConfig of [{}, { provider: "codex" }]) {
      expect(resolveRunnerEnvironmentForRun(inheriting, "paperclip_runner", adapterConfig, undefined, "account:generation", supported).config.reuseLease).toBe(true);
      expect(runnerLifecycleDefaultNeedsLeaseProbe(inheriting, "paperclip_runner", adapterConfig, undefined, "account:generation")).toBe(true);
      expect(resolveWarmRunnerIdleTimeoutMsForRun(inheriting, "paperclip_runner", adapterConfig, undefined,
        { ...supported, managedAiCredentialIdentity: "account:generation" })).toBe(300_000);
    }
    for (const adapterConfig of [opencode, claude, grok, cursor]) {
      expect(resolveRunnerEnvironmentForRun(inheriting, "paperclip_runner", adapterConfig, undefined, "account:generation", supported)).toBe(inheriting);
      expect(runnerLifecycleDefaultNeedsLeaseProbe(inheriting, "paperclip_runner", adapterConfig, undefined, "account:generation")).toBe(false);
      expect(resolveWarmRunnerIdleTimeoutMsForRun(inheriting, "paperclip_runner", adapterConfig, undefined,
        { ...supported, managedAiCredentialIdentity: "account:generation" })).toBeUndefined();
    }
  });

  it("never applies to plugin tasks or other adapters", () => {
    expect(runnerLifecycleDefaultNeedsLeaseProbe({ driver: "plugin", config: {} }, "paperclip_runner", {})).toBe(false);
    expect(runnerLifecycleDefaultNeedsLeaseProbe(inheriting, "codex_local", {})).toBe(false);
    expect(resolveRunnerEnvironmentForRun(inheriting, "codex_local", {}, undefined, undefined, supported)).toBe(inheriting);
  });
});

describe("per-turn-only harnesses on a warm environment", () => {
  const antigravity = { provider: "acpx", acpxAgent: "antigravity", model: "gemini-3.8-flash-high" };
  const dot = { provider: "openai_dot", dotBindingId: "00000000-0000-4000-8000-000000000001", allowUnmeteredProvider: true };
  const grokBot = { provider: "grok_bot", externalBindingId: "00000000-0000-4000-8000-000000000002", allowUnmeteredProvider: true };
  const muse = { provider: "muse", museBindingId: "00000000-0000-4000-8000-000000000003", allowUnmeteredProvider: true };
  const cursorCloud = { provider: "cursor_cloud", model: "claude-4.5-sonnet", repoUrl: "https://github.com/paperclipai/paperclip" };
  const pluginWarm = { driver: "plugin" as const, config: { pluginKey: "fixture", driverKey: "tasks", driverConfig: {}, runnerLifecycleMode: "warm" } };
  const sandboxWarm = { driver: "sandbox" as const, config: { provider: "daytona", runnerLifecycleMode: "warm" } };
  const sandboxWarmReusable = { driver: "sandbox" as const, config: { provider: "daytona", runnerLifecycleMode: "warm", reuseLease: true } };

  const perTurnHarnesses = [
    ["Dot", dot],
    ["Grok Bot", grokBot],
    ["Muse", muse],
    ["Cursor Cloud", cursorCloud],
    // Even if profile validation refuses the config (for example missing binding or lifecycleMode: "warm"),
    // the environment view still keeps it per-turn rather than falling through to warm.
    ["refused Dot config", { provider: "openai_dot", lifecycleMode: "warm" }],
    ["refused Grok Bot config", { provider: "grok_bot", lifecycleMode: "warm" }],
    ["refused Muse config", { provider: "muse", lifecycleMode: "warm" }],
    ["refused Cursor Cloud config", { provider: "cursor_cloud", lifecycleMode: "warm" }],
  ] as const;

  it.each(perTurnHarnesses)(
    "%s keeps a per-turn plugin task", (_name, adapterConfig) => {
      expect(resolveRunnerEnvironmentForRun(pluginWarm, "paperclip_runner", adapterConfig, undefined, "account:generation"))
        .toMatchObject({ config: { runnerLifecycleMode: "per_turn" } });
      expect(resolveRunnerEnvironmentForRun({ ...pluginWarm, config: { ...pluginWarm.config, runnerLifecycleMode: undefined } },
        "paperclip_runner", adapterConfig, undefined, "account:generation")).toMatchObject({ config: { runnerLifecycleMode: "per_turn" } });
      expect(pluginWarm.config.runnerLifecycleMode).toBe("warm");
    });

  it.each(perTurnHarnesses)(
    "%s keeps an ephemeral sandbox lease even when the environment sets reuseLease: true", (_name, adapterConfig) => {
      const resolved = resolveRunnerEnvironmentForRun(sandboxWarm, "paperclip_runner", adapterConfig, undefined, "account:generation", { reusableLeaseSupported: true });
      expect(resolved).toBe(sandboxWarm);
      expect(resolved.config).not.toHaveProperty("reuseLease");

      const resolvedReusable = resolveRunnerEnvironmentForRun(sandboxWarmReusable, "paperclip_runner", adapterConfig, undefined, "account:generation", { reusableLeaseSupported: true });
      expect(resolvedReusable.config.reuseLease).toBe(false);
      // The shared environment itself is never rewritten.
      expect(sandboxWarmReusable.config.reuseLease).toBe(true);

      expect(resolveWarmRunnerIdleTimeoutMsForRun(sandboxWarmReusable, "paperclip_runner", { ...adapterConfig, lifecycleMode: "warm" })).toBeUndefined();
      expect(runnerLifecycleDefaultNeedsLeaseProbe({ driver: "sandbox", config: { provider: "daytona" } }, "paperclip_runner", adapterConfig)).toBe(false);
    });

  it.each(perTurnHarnesses)(
    "%s overrides a persisted warm admission to per-turn on plugin and sandbox environments", (_name, adapterConfig) => {
      expect(resolveRunnerEnvironmentForRun(pluginWarm, "paperclip_runner", adapterConfig, "warm", "account:generation"))
        .toMatchObject({ config: { runnerLifecycleMode: "per_turn" } });
      expect(resolveRunnerEnvironmentForRun(sandboxWarmReusable, "paperclip_runner", adapterConfig, "warm", "account:generation", { reusableLeaseSupported: true }).config.reuseLease)
        .toBe(false);
      expect(resolveWarmRunnerIdleTimeoutMsForRun(sandboxWarmReusable, "paperclip_runner", adapterConfig, "warm"))
        .toBeUndefined();
    });

  it("still lets other harnesses use warm plugin tasks and reusable sandboxes, and Google Antigravity only a warm plugin task", () => {
    expect(resolveRunnerEnvironmentForRun(pluginWarm, "paperclip_runner", { provider: "codex" }, undefined, "account:generation"))
      .toMatchObject({ config: { runnerLifecycleMode: "warm" } });
    expect(resolveRunnerEnvironmentForRun(pluginWarm, "paperclip_runner", { provider: "codex" }, "warm"))
      .toMatchObject({ config: { runnerLifecycleMode: "warm" } });
    expect(resolveRunnerEnvironmentForRun(sandboxWarm, "paperclip_runner", { provider: "codex" }).config).toMatchObject({ reuseLease: true });
    expect(resolveRunnerEnvironmentForRun(sandboxWarmReusable, "paperclip_runner", { provider: "codex" }, "warm").config).toMatchObject({ reuseLease: true });

    // On a plugin task host the driver decides about Google Antigravity.
    expect(resolveRunnerEnvironmentForRun(pluginWarm, "paperclip_runner", { ...antigravity, lifecycleMode: "warm" }, undefined, "account:generation"))
      .toMatchObject({ config: { runnerLifecycleMode: "warm" } });
    expect(resolveRunnerEnvironmentForRun(pluginWarm, "paperclip_runner", antigravity, "warm"))
      .toMatchObject({ config: { runnerLifecycleMode: "warm" } });
    expect(resolveRunnerEnvironmentForRun(pluginWarm, "paperclip_runner", { ...antigravity, lifecycleMode: "per_turn" }, undefined, "account:generation"))
      .toMatchObject({ config: { runnerLifecycleMode: "warm" } });
    expect(resolveRunnerEnvironmentForRun({ ...pluginWarm, config: { ...pluginWarm.config, runnerLifecycleMode: undefined } },
      "paperclip_runner", { ...antigravity, lifecycleMode: "per_turn" }, undefined, "account:generation"))
      .toMatchObject({ config: { runnerLifecycleMode: "per_turn" } });
    for (const adapterConfig of [antigravity, { ...antigravity, lifecycleMode: "warm" }]) {
      expect(resolveRunnerEnvironmentForRun(sandboxWarm, "paperclip_runner", adapterConfig, undefined, "account:generation", { reusableLeaseSupported: true })).toBe(sandboxWarm);
      expect(resolveRunnerEnvironmentForRun(sandboxWarmReusable, "paperclip_runner", adapterConfig, undefined, "account:generation", { reusableLeaseSupported: true }).config.reuseLease).toBe(false);
      expect(resolveWarmRunnerIdleTimeoutMsForRun(sandboxWarmReusable, "paperclip_runner", adapterConfig)).toBeUndefined();
      expect(runnerLifecycleDefaultNeedsLeaseProbe({ driver: "sandbox", config: { provider: "daytona" } }, "paperclip_runner", adapterConfig, undefined, "account:generation")).toBe(false);
    }
    // A run admitted as warm by an earlier release keeps its policy during restart recovery.
    expect(resolveRunnerEnvironmentForRun(sandboxWarmReusable, "paperclip_runner", antigravity, "warm", "account:generation", { reusableLeaseSupported: true }).config)
      .toMatchObject({ reuseLease: true });
  });
});

// The environment view and the native session policy must agree, or a sandbox is
// kept for a session that runs one turn at a time.
describe("managed AI account with a saved warm lifecycle", () => {
  const opencode = { provider: "opencode", model: "openai/gpt-5" };
  const claude = { provider: "acpx", acpxAgent: "claude", model: "claude-sonnet-4-6" };
  const grok = { provider: "acpx", acpxAgent: "grok", model: "grok-4" };
  const copilot = { provider: "acpx", acpxAgent: "copilot", model: "gpt-5.6-luna" };
  const anthropic = { provider: "anthropic", method: "subscription" };
  const cases = [
    ["Claude", claude, "acpx_runtime", anthropic, false],
    ["OpenCode", opencode, "opencode_server", { provider: "openai", method: "api_key" }, false],
    ["Grok", grok, "acpx_runtime", { provider: "xai", method: "api_key" }, false],
    ["Copilot with a GitHub sign-in", copilot, "acpx_runtime", { provider: "github", method: "subscription" }, false],
    ["Copilot with a GitHub API key", copilot, "acpx_runtime", { provider: "github", method: "api_key" }, true],
    ["Codex", { provider: "codex" }, "codex_app_server", { provider: "openai", method: "subscription" }, true],
  ] as const;
  const saved = [
    ["environment", { provider: "daytona", runnerLifecycleMode: "warm", reuseLease: true }, {}],
    ["environment without lease reuse", { provider: "daytona", runnerLifecycleMode: "warm", reuseLease: false }, {}],
    ["agent", { provider: "daytona", reuseLease: false }, { lifecycleMode: "warm" }],
  ] as const;
  const resolve = (config: Record<string, unknown>, adapterConfig: Record<string, unknown>, backend: typeof cases[number][2],
    attribution: { provider: string; method: string }, admitted?: "warm") => {
    const environment = { driver: "sandbox" as const, config };
    const context = { reusableLeaseSupported: true, managedAiAttribution: attribution };
    return {
      reuseLease: resolveRunnerEnvironmentForRun(environment, "paperclip_runner", adapterConfig, admitted, "account:generation", context).config.reuseLease,
      idleTimeoutMs: resolveWarmRunnerIdleTimeoutMsForRun(environment, "paperclip_runner", adapterConfig, admitted,
        { ...context, managedAiCredentialIdentity: "account:generation" }),
      session: resolveHeartbeatNativeLifecyclePolicy({
        adapterType: "paperclip_runner", backend, acpxAgent: adapterConfig.acpxAgent,
        agentMode: adapterConfig.lifecycleMode, agentIdleTimeoutMs: undefined,
        environmentPolicy: config.runnerLifecycleMode === "warm" ? { mode: "warm", idleTimeoutMs: 300_000 } : null,
        persistedPolicy: admitted ? { mode: "warm", idleTimeoutMs: 300_000 } : null,
        managedAiSelected: true, managedAiAttribution: attribution, taskOwned: false,
      }).mode,
    };
  };

  describe.each(saved)("saved on the %s", (_where, config, agent) => {
    it.each(cases)("%s", (_name, harness, backend, attribution, warm) => {
      expect(resolve(config, { ...harness, ...agent }, backend, attribution))
        .toEqual(warm ? { reuseLease: true, idleTimeoutMs: 300_000, session: "warm" }
          : { reuseLease: false, idleTimeoutMs: undefined, session: "per_turn" });
    });

    it.each(cases)("%s keeps the environment of a run admitted as warm before a restart", (_name, harness, backend, attribution) => {
      expect(resolve(config, { ...harness, ...agent }, backend, attribution, "warm"))
        .toEqual({ reuseLease: true, idleTimeoutMs: 300_000, session: "warm" });
    });
  });

  it("keeps lease reuse that was chosen without a warm environment", () => {
    for (const agent of [{}, { lifecycleMode: "warm" }]) {
      expect(resolve({ provider: "daytona", reuseLease: true }, { ...claude, ...agent }, "acpx_runtime", anthropic))
        .toEqual({ reuseLease: true, idleTimeoutMs: undefined, session: "per_turn" });
    }
  });
});
