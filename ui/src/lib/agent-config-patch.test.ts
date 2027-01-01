// @vitest-environment node

import { describe, expect, it } from "vitest";
import type { Agent } from "@paperclipai/shared";
import { buildAgentUpdatePatch, buildEffectiveAdapterConfig, personalRunnerFormValues, type AgentConfigOverlay } from "./agent-config-patch";

function makeAgent(): Agent {
  return {
    id: "agent-1",
    companyId: "company-1",
    name: "Agent",
    role: "engineer",
    title: "Engineer",
    icon: null,
    status: "active",
    reportsTo: null,
    capabilities: null,
    adapterType: "claude_local",
    adapterConfig: {
      model: "claude-sonnet-4-6",
      env: {
        OPENAI_API_KEY: {
          type: "plain",
          value: "secret",
        },
      },
      promptTemplate: "Work the issue.",
    },
    runtimeConfig: {
      heartbeat: {
        enabled: true,
        intervalSec: 300,
      },
    },
    budgetMonthlyCents: 0,
    spentMonthlyCents: 0,
    pauseReason: null,
    pausedAt: null,
    lastHeartbeatAt: null,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    urlKey: "agent",
    permissions: {
      canCreateAgents: false,
    },
    metadata: null,
  };
}

function makeOverlay(patch?: Partial<AgentConfigOverlay>): AgentConfigOverlay {
  return {
    identity: {},
    adapterConfig: {},
    heartbeat: {},
    debug: {},
    runtime: {},
    ...patch,
  };
}

describe("buildAgentUpdatePatch", () => {
  it.each([
    ["openai_dot", "dotBindingId"],
    ["grok_bot", "externalBindingId"],
    ["claude_duet", "externalBindingId"],
    ["muse", "museBindingId"],
  ])("keeps the server's %s binding separate from editable settings", (provider, key) => {
    const agent = makeAgent();
    agent.adapterType = "paperclip_runner";
    agent.adapterConfig = { provider, allowUnmeteredProvider: true };
    const paired = { ...agent, adapterConfig: { ...agent.adapterConfig, [key]: "binding-1" } };
    expect(personalRunnerFormValues(paired)).toEqual(personalRunnerFormValues(agent));
    const edit = { allowUnmeteredProvider: false };
    expect(personalRunnerFormValues({ ...paired, adapterConfig: { ...paired.adapterConfig, ...edit } }))
      .not.toEqual(personalRunnerFormValues(paired));
    expect(buildAgentUpdatePatch(paired, makeOverlay({ adapterConfig: edit }))).toEqual({ adapterConfig: edit });
  });

  it("still replaces a personal runner config to remove an environment override", () => {
    const agent = makeAgent();
    agent.adapterType = "paperclip_runner";
    agent.adapterConfig = { provider: "openai_dot", env: agent.adapterConfig.env };
    expect(buildAgentUpdatePatch(agent, makeOverlay({ adapterConfig: { env: undefined } })))
      .toEqual({ adapterConfig: { provider: "openai_dot" }, replaceAdapterConfig: true });
  });

  it("replaces a personal runner config on a harness change", () => {
    const agent = makeAgent();
    agent.adapterType = "paperclip_runner";
    agent.adapterConfig = { provider: "openai_dot", dotBindingId: "binding-1" };
    expect(buildAgentUpdatePatch(agent, makeOverlay({
      adapterType: "paperclip_runner", runner: "paperclip", adapterConfig: { provider: "muse" },
    }))).toEqual({
      adapterType: "paperclip_runner", runner: "paperclip", adapterConfig: { provider: "muse" }, replaceAdapterConfig: true,
    });
  });

  it("keeps heartbeat and debug edits when removing an incompatible connection", () => {
    const agent = makeAgent();
    agent.runtimeConfig.aiConnection = { provider: "anthropic", method: "subscription", mode: "responsible_user" };
    agent.runtimeConfig.debug = { providerTrace: "raw", keep: true };
    const { aiConnection: _removed, ...runtimeConfig } = agent.runtimeConfig;
    const patch = buildAgentUpdatePatch(agent, makeOverlay({
      adapterType: "opencode_local", runtime: { runtimeConfig },
      heartbeat: { intervalSec: 600 }, debug: { providerTrace: undefined },
    }));
    expect(patch.runtimeConfig).toEqual({ heartbeat: { enabled: true, intervalSec: 600 }, debug: { keep: true } });
  });

  it("merges heartbeat and debug edits with a newly selected connection", () => {
    const binding = { provider: "openai", method: "api_key", mode: "responsible_user" };
    const patch = buildAgentUpdatePatch(makeAgent(), makeOverlay({
      runtime: { runtimeConfig: { aiConnection: binding, heartbeat: { enabled: true, intervalSec: 300 } } },
      heartbeat: { enabled: false }, debug: { providerTrace: "raw" },
    }));
    expect(patch.runtimeConfig).toEqual({ aiConnection: binding, heartbeat: { enabled: false, intervalSec: 300 }, debug: { providerTrace: "raw" } });
  });
  it("merges the agent-scoped provider trace debug setting into runtime config", () => {
    const patch = buildAgentUpdatePatch(
      makeAgent(),
      makeOverlay({ debug: { providerTrace: "raw" } }),
    );

    expect(patch).toMatchObject({
      runtimeConfig: {
        heartbeat: { enabled: true, intervalSec: 300 },
        debug: { providerTrace: "raw" },
      },
    });
  });

  it("replaces adapter config and drops env when the last env binding is cleared", () => {
    const patch = buildAgentUpdatePatch(
      makeAgent(),
      makeOverlay({
        adapterConfig: {
          env: undefined,
        },
      }),
    );

    expect(patch).toEqual({
      adapterConfig: {
        model: "claude-sonnet-4-6",
        promptTemplate: "Work the issue.",
      },
      replaceAdapterConfig: true,
    });
  });

  it("writes max-turn continuation policy under runtimeConfig.heartbeat", () => {
    const patch = buildAgentUpdatePatch(
      makeAgent(),
      makeOverlay({
        heartbeat: {
          maxTurnContinuation: {
            enabled: true,
            maxAttempts: 3,
            delayMs: 1000,
          },
        },
      }),
    );

    expect(patch).toEqual({
      runtimeConfig: {
        heartbeat: {
          enabled: true,
          intervalSec: 300,
          maxTurnContinuation: {
            enabled: true,
            maxAttempts: 3,
            delayMs: 1000,
          },
        },
      },
    });
  });

  it("preserves adapter-agnostic keys when changing adapter types", () => {
    const patch = buildAgentUpdatePatch(
      makeAgent(),
      makeOverlay({
        adapterType: "codex_local",
        adapterConfig: {
          model: "gpt-5.4",
          dangerouslyBypassApprovalsAndSandbox: true,
        },
      }),
    );

    expect(patch).toEqual({
      adapterType: "codex_local",
      adapterConfig: {
        env: {
          OPENAI_API_KEY: {
            type: "plain",
            value: "secret",
          },
        },
        promptTemplate: "Work the issue.",
        model: "gpt-5.4",
        dangerouslyBypassApprovalsAndSandbox: true,
      },
      replaceAdapterConfig: true,
    });
  });

  it("preserves paperclip skill-sync selections when changing adapter types", () => {
    // Desired skills are adapter-agnostic (company-level selections) but are
    // persisted inside the per-adapter config under `paperclipSkillSync`. A
    // patch that switches adapters must carry them over instead of wiping the
    // agent's skills.
    const agent = makeAgent();
    agent.adapterConfig = {
      ...agent.adapterConfig,
      paperclipSkillSync: { desiredSkills: ["research", "code-review"] },
    };

    const patch = buildAgentUpdatePatch(
      agent,
      makeOverlay({
        adapterType: "codex_local",
        adapterConfig: { model: "gpt-5.4" },
      }),
    );

    expect((patch.adapterConfig as Record<string, unknown>).paperclipSkillSync).toEqual({
      desiredSkills: ["research", "code-review"],
    });
  });

  it("strips previous harness settings in buildEffectiveAdapterConfig when switching adapter types", () => {
    const existing = {
      provider: "acpx",
      acpxAgent: "grok",
      acpxPermissionMode: "approve-all",
      codexPermissionMode: "never",
      disableWebSearch: true,
      reasoningEffort: "high",
      model: "grok-4.7",
      graceSec: 20,
      timeoutSec: 0,
      promptTemplate: "Keep prompt.",
    };

    const switched = buildEffectiveAdapterConfig(existing, {
      adapterType: "opencode_local",
      adapterConfig: { model: "boundless/deepseek/deepseek-v4.1-flash-1214" },
    });
    expect(switched).toEqual({
      graceSec: 20,
      timeoutSec: 0,
      promptTemplate: "Keep prompt.",
      model: "boundless/deepseek/deepseek-v4.1-flash-1214",
    });

    const unchanged = buildEffectiveAdapterConfig(existing, {
      adapterConfig: { model: "grok-4.8" },
    });
    expect(unchanged).toMatchObject({
      provider: "acpx",
      acpxAgent: "grok",
      reasoningEffort: "high",
      disableWebSearch: true,
      model: "grok-4.8",
    });
  });
});
