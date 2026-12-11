import { describe, expect, it } from "vitest";

import {
  assertAgentCoreProfileRecoveryBinding,
  assertManagedProfileRecoveryBinding,
  projectPaperclipRunnerTaskConfig,
  resolvePaperclipRunnerNativeProviderInput,
  resolvePaperclipRunnerProviderProfile,
  supportsPaperclipRunnerPreconfiguredHome,
} from "./native-runtime/provider-profile.js";

describe("native Codex hosted search policy", () => {
  it.each([undefined, true, false])("preserves the saved search=%s choice", search => {
    const input = resolvePaperclipRunnerNativeProviderInput({ backend: "codex_app_server", adapterConfig: { provider: "codex", model: "gpt-5.4-mini", ...(search === undefined ? {} : { search }) } });
    if (search === false) expect(input).toHaveProperty("codexWebSearch", "disabled");
    else expect(input).not.toHaveProperty("codexWebSearch");
  });
});

describe("Paperclip Runner native provider configuration", () => {
  it.each([
    ["gpt-6.1-sol", "0.158.0", "gpt-6-sol"],
    ["gpt-6.1-sol", "0.156.0", "gpt-5.6-sol"],
    ["gpt-6-luna", "0.156.0", "gpt-5.6-luna"],
  ])("recovers %s on Codex %s with compatible model %s", (model, codexCliVersion, expectedModel) => {
    const input = {
      backend: "codex_app_server" as const,
      adapterConfig: { provider: "codex", model, modelReasoningEffort: "high", codexPermissionMode: "never" },
      codexCliVersion,
    };
    expect(resolvePaperclipRunnerNativeProviderInput(input)).toEqual({
      provider: "codex", model: expectedModel, codexApprovalPolicy: "never", codexReasoningEffort: "high",
    });
    expect(input.adapterConfig.model).toBe(model);
  });

  it.each([
    ["gpt-6.1-sol", "0.159.0"], ["gpt-6-sol", "0.157.0"], ["gpt-5.6-sol", "0.156.0"],
  ])("keeps a supported %s selection on Codex %s", (model, codexCliVersion) => {
    expect(resolvePaperclipRunnerNativeProviderInput({ backend: "codex_app_server",
      adapterConfig: { provider: "codex", model }, codexCliVersion })).toMatchObject({ model });
  });
  it.each(["claude"])("admits preconfigured ACPX %s without changing the permission setting", acpxAgent => {
    expect(resolvePaperclipRunnerNativeProviderInput({ backend: "acpx_runtime",
      adapterConfig: { provider: "acpx", acpxAgent, model: acpxAgent === "codex" ? "gpt-5.6-sol" : "claude-sonnet-5", homeMode: "preconfigured" },
    })).toMatchObject({ homeMode: "preconfigured", acpxPermissionMode: "approve-all" });
  });
  it("rejects preconfigured ACPX Codex until Runner-state protection is qualified", () => {
    expect(() => resolvePaperclipRunnerNativeProviderInput({ backend: "acpx_runtime",
      adapterConfig: { provider: "acpx", acpxAgent: "codex", model: "gpt-6.1-sol", homeMode: "preconfigured" },
    })).toThrow("cannot protect Runner state");
  });
  it.each(["approve-reads", "approve-paperclip", "deny-all"])("rejects unqualified preconfigured Runner policy %s before launch", acpxPermissionMode => {
    expect(() => resolvePaperclipRunnerNativeProviderInput({ backend: "acpx_runtime",
      adapterConfig: { provider: "acpx", acpxAgent: "codex", model: "gpt-6.1-sol", homeMode: "preconfigured", acpxPermissionMode },
    })).toThrow("currently requires ACPX approve-all");
  });
  it("limits the initial mode to qualified native Codex and ACPX Claude providers", () => {
    expect(resolvePaperclipRunnerNativeProviderInput({ backend: "codex_app_server",
      adapterConfig: { provider: "codex", homeMode: "preconfigured" },
    })).toMatchObject({ homeMode: "preconfigured", codexApprovalPolicy: "never" });
    expect(() => resolvePaperclipRunnerNativeProviderInput({ backend: "codex_app_server",
      adapterConfig: { provider: "acpx", acpxAgent: "grok", homeMode: "preconfigured" },
    })).toThrow("Preconfigured home supports");
  });
  it("admits preconfigured OpenCode only with the allow permission mode", () => {
    const adapterConfig = { provider: "opencode", model: "openrouter/test-model", homeMode: "preconfigured" };
    expect(resolvePaperclipRunnerNativeProviderInput({ backend: "opencode_server", adapterConfig }))
      .toEqual({ provider: "opencode", model: "openrouter/test-model", homeMode: "preconfigured", opencodePermissionMode: "allow" });
    expect(() => resolvePaperclipRunnerNativeProviderInput({ backend: "opencode_server",
      adapterConfig: { ...adapterConfig, opencodePermissionMode: "deny" } })).toThrow("OpenCode allow");
    expect(resolvePaperclipRunnerNativeProviderInput({ backend: "opencode_server", adapterConfig: { ...adapterConfig, homeMode: "isolated" } }))
      .not.toHaveProperty("homeMode");
    expect(supportsPaperclipRunnerPreconfiguredHome(adapterConfig)).toBe(false);
  });
  it.each([undefined, "0.156.0", "0.159.0"])(
    "keeps the exact Copilot model independent of Codex CLI version %s",
    (codexCliVersion) => {
      const adapterConfig = {
        provider: "acpx", acpxAgent: "copilot", model: "gpt-5.6-luna",
        acpxPermissionMode: "approve-paperclip",
      };
      expect(resolvePaperclipRunnerNativeProviderInput({
        backend: "acpx_runtime", adapterConfig, codexCliVersion,
      })).toEqual({
        provider: "acpx", acpxAgent: "copilot", model: "gpt-5.6-luna",
        acpxPermissionMode: "approve-paperclip",
      });
      expect(adapterConfig.model).toBe("gpt-5.6-luna");
    },
  );

  it.each([undefined, "approve-all", "approve-paperclip", "approve-reads", "deny-all"])(
    "passes Grok's full-auto default or explicit %s policy to the native runner",
    (acpxPermissionMode) => {
      expect(resolvePaperclipRunnerNativeProviderInput({
        backend: "acpx_runtime",
        adapterConfig: { provider: "acpx", acpxAgent: "grok", acpxPermissionMode },
      })).toEqual({
        provider: "acpx",
        acpxAgent: "grok",
        model: "grok-4.7",
        acpxPermissionMode: acpxPermissionMode ?? "approve-all",
      });
    },
  );

  it("qualifies native Codex only in never-ask mode", () => {
    expect(
      resolvePaperclipRunnerNativeProviderInput({
        backend: "codex_app_server",
        adapterConfig: { provider: "codex", model: "gpt-5.6-sol" },
      }),
    ).toEqual({
      provider: "codex",
      model: "gpt-5.6-sol",
      codexApprovalPolicy: "never",
    });
    expect(() =>
      resolvePaperclipRunnerNativeProviderInput({
        backend: "codex_app_server",
        adapterConfig: {
          provider: "codex",
          codexPermissionMode: "on-request",
        },
      }),
    ).toThrow("codexPermissionMode set to never");
  });

  it("projects Codex effort only when the selected model supports it", () => {
    expect(resolvePaperclipRunnerNativeProviderInput({
      backend: "codex_app_server",
      adapterConfig: { provider: "codex", model: "gpt-6-astra", modelReasoningEffort: "ultra" },
    })).toMatchObject({ provider: "codex", model: "gpt-6-astra", codexReasoningEffort: "ultra" });
    expect(() => resolvePaperclipRunnerNativeProviderInput({
      backend: "codex_app_server",
      adapterConfig: { provider: "codex", model: "gpt-6-luna", modelReasoningEffort: "ultra" },
    })).toThrow("reasoning effort is not supported");
  });

  it("uses only task model and effort overrides without changing the Runner provider", () => {
    const base = { provider: "codex", model: "gpt-6-astra", modelReasoningEffort: "ultra", codexPermissionMode: "never" };
    const projected = projectPaperclipRunnerTaskConfig("codex_app_server", base, {
      provider: "opencode", model: "gpt-6-luna", managedProfileId: "other-profile",
    });
    expect(projected).toEqual({ provider: "codex", model: "gpt-6-luna", codexPermissionMode: "never" });
    expect(resolvePaperclipRunnerNativeProviderInput({
      backend: "codex_app_server", adapterConfig: projected,
    })).toEqual({ provider: "codex", model: "gpt-6-luna", codexApprovalPolicy: "never" });
    expect(projectPaperclipRunnerTaskConfig("codex_app_server", base, { modelReasoningEffort: "high" }))
      .toMatchObject({ provider: "codex", model: "gpt-6-astra", modelReasoningEffort: "high" });
  });

  it.each([true, false])("carries Claude task effort while retaining provider and permissions (explicit agent: %s)", explicitAgent => {
    const base = { provider: "acpx", ...(explicitAgent ? { acpxAgent: "claude" } : {}), model: "claude-opus-5-5", modelReasoningEffort: "medium", acpxPermissionMode: "deny-all" };
    const projected = projectPaperclipRunnerTaskConfig("acpx_runtime", base, { effort: "xhigh", provider: "codex", acpxAgent: "pi", acpxPermissionMode: "approve-all" });
    expect(projected).toEqual({ ...base, modelReasoningEffort: "xhigh" });
    expect(resolvePaperclipRunnerNativeProviderInput({ backend: "acpx_runtime", adapterConfig: projected })).toMatchObject({ provider: "acpx", acpxAgent: "claude", claudeEffort: "xhigh", acpxPermissionMode: "deny-all" });
    const changedModel = projectPaperclipRunnerTaskConfig("acpx_runtime", base, { model: "claude-sonnet-5" });
    expect(changedModel).not.toHaveProperty("modelReasoningEffort");
    expect(resolvePaperclipRunnerNativeProviderInput({ backend: "acpx_runtime", adapterConfig: { ...base, chrome: true, maxTurnsPerRun: 1000 } }))
      .toEqual(resolvePaperclipRunnerNativeProviderInput({ backend: "acpx_runtime", adapterConfig: base }));
    expect(() => resolvePaperclipRunnerNativeProviderInput({ backend: "acpx_runtime", adapterConfig: { ...base, networkScope: "unrestricted" } })).toThrow("networkScope");
  });

  it("projects Grok task model and effort while retaining the search policy and account", () => {
    const base = { provider: "acpx", acpxAgent: "grok", model: "grok-4.7", reasoningEffort: "high", disableWebSearch: true, aiConnection: "saved" };
    const projected = projectPaperclipRunnerTaskConfig("acpx_runtime", base, { model: "grok-next", effort: "medium", provider: "codex", disableWebSearch: false, aiConnection: "other" });
    expect(projected).toEqual({ ...base, model: "grok-next", reasoningEffort: "medium" });
    expect(resolvePaperclipRunnerNativeProviderInput({ backend: "acpx_runtime", adapterConfig: projected }))
      .toMatchObject({ acpxAgent: "grok", model: "grok-next", grokEffort: "medium", grokDisableWebSearch: true });
  });

  it("resolves the Grok task default marker before native model admission", () => {
    const base = { provider: "acpx", acpxAgent: "grok", model: "grok-4.7", reasoningEffort: "high", disableWebSearch: true };
    const config = projectPaperclipRunnerTaskConfig("acpx_runtime", base, { model: "grok-build", reasoningEffort: "high" });
    expect(resolvePaperclipRunnerNativeProviderInput({ backend: "acpx_runtime", adapterConfig: config }))
      .toMatchObject({ model: "grok-4.7", grokEffort: "high", grokDisableWebSearch: true });
  });

  it("uses an OpenCode task model without changing the Runner provider", () => {
    const projected = projectPaperclipRunnerTaskConfig(
      "opencode_server",
      { provider: "opencode", model: "openrouter/qwen/qwen3-coder-next", opencodePermissionMode: "deny" },
      { provider: "codex", model: "openrouter/deepseek/deepseek-v4-flash-0731", modelReasoningEffort: "ultra" },
    );
    expect(projected).toEqual({
      provider: "opencode", model: "openrouter/deepseek/deepseek-v4-flash-0731", opencodePermissionMode: "deny",
    });
    expect(resolvePaperclipRunnerNativeProviderInput({ backend: "opencode_server", adapterConfig: projected }))
      .toEqual({
        provider: "opencode", model: "openrouter/deepseek/deepseek-v4-flash-0731", opencodePermissionMode: "deny",
      });
  });

  it("keeps the connection's authoritative model namespace in durable input", () => {
    const projected = projectPaperclipRunnerTaskConfig("opencode_server",
      { provider: "opencode", model: "openai/gpt-5.4" },
      { provider: "codex", model: "team-alias" },
      "paperclip/team-alias");
    expect(resolvePaperclipRunnerNativeProviderInput({ backend: "opencode_server", adapterConfig: projected }))
      .toMatchObject({ provider: "opencode", model: "paperclip/team-alias" });
  });

  it("requires persisted Claude recovery to use the qualified identity and current profile secret", () => {
    const stored = {
      id: "00000000-0000-4000-8000-000000000001",
      anthropicAgentId: "agent_remote",
      agentVersion: "7",
      environmentId: "env_remote",
      betaVersion: "managed-agents-2026-04-01",
      apiKeySecretId: "00000000-0000-4000-8000-000000000010",
    };
    const snapshot = {
      profileId: stored.id,
      anthropicAgentId: stored.anthropicAgentId,
      agentVersion: stored.agentVersion,
      environmentId: stored.environmentId,
      betaVersion: stored.betaVersion,
    };
    expect(() => assertManagedProfileRecoveryBinding({
      adapterConfig: {
        env: { ANTHROPIC_API_KEY: { secretId: stored.apiKeySecretId } },
      },
      snapshot,
      stored,
    })).not.toThrow();
    expect(() => assertManagedProfileRecoveryBinding({
      adapterConfig: {
        env: {
          ANTHROPIC_API_KEY: {
            secretId: "00000000-0000-4000-8000-000000000099",
          },
        },
      },
      snapshot,
      stored,
    })).toThrow("current API-key secret");
    expect(() => assertManagedProfileRecoveryBinding({
      adapterConfig: {
        env: { ANTHROPIC_API_KEY: { secretId: stored.apiKeySecretId } },
      },
      snapshot: { ...snapshot, agentVersion: "8" },
      stored,
    })).toThrow("no longer matches");
  });

  it("requires persisted AgentCore recovery to use the same qualified identity", () => {
    const configuration = {
      region: "us-east-1",
      accountId: "123456789012",
      harnessArn: "arn:aws:bedrock-agentcore:us-east-1:123456789012:harness/h-1",
      harnessVersion: "3",
      endpointArn: "arn:aws:bedrock-agentcore:us-east-1:123456789012:endpoint/e-1",
      endpointQualifier: "prod",
      agentRuntimeArn: "arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/r-1",
      memoryArn: "arn:aws:bedrock-agentcore:us-east-1:123456789012:memory/m-1",
      memoryId: "m-1",
      invocationRoleArn: "arn:aws:iam::123456789012:role/invoke",
      contextBucket: "paperclip-context",
      contextPrefix: "runner/",
      contextKmsKeyArn: "arn:aws:kms:us-east-1:123456789012:key/key-1",
      qualificationRevision: "aws-agentcore-harness-context-v2",
      eventExpiryDays: 90,
    };
    const stored = {
      id: "00000000-0000-4000-8000-000000000002",
      configuration,
    };
    const snapshot = { profileId: stored.id, ...configuration };
    expect(() => assertAgentCoreProfileRecoveryBinding({
      snapshot,
      stored,
    })).not.toThrow();
    expect(() => assertAgentCoreProfileRecoveryBinding({
      snapshot: { ...snapshot, harnessVersion: "4" },
      stored,
    })).toThrow("no longer matches");
    expect(() => assertAgentCoreProfileRecoveryBinding({
      snapshot,
      stored: { ...stored, id: "00000000-0000-4000-8000-000000000099" },
    })).toThrow("no longer matches");
  });


  it("projects OpenCode identity, model, and permissions from adapter config", () => {
    expect(
      resolvePaperclipRunnerNativeProviderInput({
        backend: "opencode_server",
        adapterConfig: {
          provider: "opencode",
          model: "openrouter/deepseek/deepseek-v4-flash-0731",
          opencodePermissionMode: "deny",
        },
      }),
    ).toEqual({
      provider: "opencode",
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      opencodePermissionMode: "deny",
    });
  });

  it.each([
    ["claude", "claude-sonnet-5", "approve-all"],
    ["codex", "gpt-5.6-sol", "deny-all"],
  ] as const)(
    "projects the qualified ACPX %s descriptor from adapter config",
    (acpxAgent, model, acpxPermissionMode) => {
      expect(
        resolvePaperclipRunnerNativeProviderInput({
          backend: "acpx_runtime",
          adapterConfig: { provider: "acpx", acpxAgent, model, acpxPermissionMode },
        }),
      ).toEqual({
        provider: "acpx",
        acpxAgent,
        model,
        acpxPermissionMode,
      });
    },
  );

  it("passes validated OpenCode permission rules through in order", () => {
    const opencodePermissionRules = { bash: [{ pattern: "*", action: "ask" }, { pattern: "git status *", action: "allow" }], webfetch: "deny" };
    const input = resolvePaperclipRunnerNativeProviderInput({ backend: "opencode_server",
      adapterConfig: { provider: "opencode", model: "openrouter/test-model", opencodePermissionMode: "deny", opencodePermissionRules } });
    expect(input).toEqual({ provider: "opencode", model: "openrouter/test-model", opencodePermissionMode: "deny", opencodePermissionRules });
    expect((input as unknown as { opencodePermissionRules: { bash: { pattern: string }[] } }).opencodePermissionRules.bash.map(rule => rule.pattern)).toEqual(["*", "git status *"]);
    expect(resolvePaperclipRunnerNativeProviderInput({ backend: "opencode_server",
      adapterConfig: { provider: "opencode", model: "openrouter/test-model", opencodePermissionRules: {} } })).not.toHaveProperty("opencodePermissionRules");
  });

  it.each([
    [{ external_directory: { "/**": "allow" } }, "set by Paperclip Runner"],
    [{ "*": "allow" }, "set by Paperclip Runner"],
    [{ shell: "allow" }, "not a supported OpenCode permission"],
    [{ bash: [{ pattern: "*", action: "maybe" }] }, "allow, ask, or deny"],
    [["bash"], "must be an object"],
    [{ bash: { "*": "ask", "git status *": "allow" } }, "an object would lose its order"],
  ])("rejects OpenCode permission rules %j with a profile error", (opencodePermissionRules, message) => {
    for (const run of [
      () => resolvePaperclipRunnerProviderProfile({ provider: "opencode", model: "openrouter/test-model", opencodePermissionRules }),
      () => resolvePaperclipRunnerNativeProviderInput({ backend: "opencode_server",
        adapterConfig: { provider: "opencode", model: "openrouter/test-model", opencodePermissionRules } }),
    ]) {
      expect(run).toThrow(message);
      try { run(); } catch (error) { expect(error).toMatchObject({ code: "paperclip_runner_opencode_permission_rules_invalid" }); }
    }
  });

  it("applies the full-auto provider permission default from adapter config", () => {
    expect(
      resolvePaperclipRunnerNativeProviderInput({
        backend: "opencode_server",
        adapterConfig: {
          provider: "opencode",
          model: "openrouter/deepseek/deepseek-v4-flash-0731",
        },
      }),
    ).toEqual({
      provider: "opencode",
      model: "openrouter/deepseek/deepseek-v4-flash-0731",
      opencodePermissionMode: "allow",
    });
  });

  it("materializes a qualified Claude Managed profile without trusting editable resource IDs", () => {
    expect(resolvePaperclipRunnerNativeProviderInput({
      backend: "claude_managed_agents_api",
      adapterConfig: {
        provider: "claude_managed",
        managedProfileId: "managed-primary",
        managedAgentsRetentionAcknowledged: true,
        maxSessionListCostUsd: 0.75,
      },
      managedProfile: {
        id: "00000000-0000-4000-8000-000000000001",
        profileKey: "managed-primary",
        anthropicAgentId: "agent_remote",
        agentVersion: "7",
        environmentId: "env_remote",
        betaVersion: "managed-agents-2026-04-01",
        defaultModel: "claude-sonnet-5",
        defaultMaxListCostCents: 100,
      },
    })).toEqual({
      provider: "claude_managed",
      model: "claude-sonnet-5",
      managedProfile: {
        profileId: "00000000-0000-4000-8000-000000000001",
        anthropicAgentId: "agent_remote",
        agentVersion: "7",
        environmentId: "env_remote",
        betaVersion: "managed-agents-2026-04-01",
      },
      maxSessionListCostUsd: 0.75,
    });
  });

  it("materializes a qualified AgentCore profile with bounded invocation limits", () => {
    expect(resolvePaperclipRunnerNativeProviderInput({
      backend: "aws_agentcore_harness_api",
      adapterConfig: {
        provider: "aws_agentcore",
        agentCoreProfileId: "agentcore-primary",
        agentCoreRetentionAcknowledged: true,
        maxIterations: 8,
        maxOutputTokens: 2_048,
        timeoutSeconds: 30,
      },
      agentCoreProfile: {
        id: "00000000-0000-4000-8000-000000000002",
        profileKey: "agentcore-primary",
        configuration: {
          region: "us-east-1",
          accountId: "123456789012",
          harnessArn: "arn:aws:bedrock-agentcore:us-east-1:123456789012:harness/h-1",
          harnessVersion: "3",
          endpointArn: "arn:aws:bedrock-agentcore:us-east-1:123456789012:endpoint/e-1",
          endpointQualifier: "prod",
          agentRuntimeArn: "arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/r-1",
          memoryArn: "arn:aws:bedrock-agentcore:us-east-1:123456789012:memory/m-1",
          memoryId: "m-1",
          invocationRoleArn: "arn:aws:iam::123456789012:role/invoke",
          contextBucket: "paperclip-context",
          contextPrefix: "runner/",
          contextKmsKeyArn: "arn:aws:kms:us-east-1:123456789012:key/key-1",
          qualificationRevision: "aws-agentcore-harness-context-v2",
          defaultModel: "global.anthropic.claude-sonnet-4-6",
          eventExpiryDays: 90,
          defaultMaxEstimatedSessionCostUsd: 1.25,
        },
      },
    })).toMatchObject({
      provider: "aws_agentcore",
      model: "global.anthropic.claude-sonnet-4-6",
      agentCoreProfile: {
        profileId: "00000000-0000-4000-8000-000000000002",
        eventExpiryDays: 90,
      },
      maxEstimatedSessionCostUsd: 1.25,
      invocationLimits: {
        maxIterations: 8,
        maxOutputTokens: 2_048,
        timeoutSeconds: 30,
      },
    });
  });

  it.each([
    ["maxIterations", 0],
    ["maxIterations", 9],
    ["maxIterations", "8"],
    ["maxOutputTokens", 4_097],
    ["timeoutSeconds", 301],
  ])("rejects an unsafe AgentCore %s override", (field, value) => {
    expect(() => resolvePaperclipRunnerNativeProviderInput({
      backend: "aws_agentcore_harness_api",
      adapterConfig: {
        provider: "aws_agentcore",
        agentCoreProfileId: "agentcore-primary",
        agentCoreRetentionAcknowledged: true,
        [field]: value,
      },
      agentCoreProfile: {
        id: "00000000-0000-4000-8000-000000000002",
        profileKey: "agentcore-primary",
        configuration: {
          region: "us-east-1",
          accountId: "123456789012",
          harnessArn: "arn:aws:bedrock-agentcore:us-east-1:123456789012:harness/h-1",
          harnessVersion: "3",
          endpointArn: "arn:aws:bedrock-agentcore:us-east-1:123456789012:endpoint/e-1",
          endpointQualifier: "prod",
          agentRuntimeArn: "arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/r-1",
          memoryArn: "arn:aws:bedrock-agentcore:us-east-1:123456789012:memory/m-1",
          memoryId: "m-1",
          invocationRoleArn: "arn:aws:iam::123456789012:role/invoke",
          contextBucket: "paperclip-context",
          contextPrefix: "runner/",
          contextKmsKeyArn: "arn:aws:kms:us-east-1:123456789012:key/key-1",
          qualificationRevision: "aws-agentcore-harness-context-v2",
          defaultModel: "global.anthropic.claude-sonnet-4-6",
          eventExpiryDays: 90,
          defaultMaxEstimatedSessionCostUsd: 1.25,
        },
      },
    })).toThrow("must be an integer between");
  });

  it("rejects managed providers without retention acknowledgement or a matching stored profile", () => {
    expect(() => resolvePaperclipRunnerNativeProviderInput({
      backend: "claude_managed_agents_api",
      adapterConfig: {
        provider: "claude_managed",
        managedProfileId: "managed-primary",
      },
    })).toThrow("requires acknowledgement");

    expect(() => resolvePaperclipRunnerNativeProviderInput({
      backend: "aws_agentcore_harness_api",
      adapterConfig: {
        provider: "aws_agentcore",
        agentCoreProfileId: "agentcore-primary",
        agentCoreRetentionAcknowledged: true,
      },
    })).toThrow("does not match the adapter selection");
  });

  it("rejects managed provider model overrides outside the runner allowlist", () => {
    expect(() => resolvePaperclipRunnerNativeProviderInput({
      backend: "claude_managed_agents_api",
      adapterConfig: {
        provider: "claude_managed",
        managedProfileId: "managed-primary",
        managedAgentsRetentionAcknowledged: true,
        model: "claude-opus-5",
      },
      managedProfile: {
        id: "00000000-0000-4000-8000-000000000001",
        profileKey: "managed-primary",
        anthropicAgentId: "agent_remote",
        agentVersion: "7",
        environmentId: "env_remote",
        betaVersion: "managed-agents-2026-04-01",
        defaultModel: "claude-sonnet-5",
        defaultMaxListCostCents: 100,
      },
    })).toThrow("requires exact model claude-sonnet-5");

    expect(() => resolvePaperclipRunnerNativeProviderInput({
      backend: "aws_agentcore_harness_api",
      adapterConfig: {
        provider: "aws_agentcore",
        agentCoreProfileId: "agentcore-primary",
        agentCoreRetentionAcknowledged: true,
        model: "global.anthropic.claude-opus-5",
      },
      agentCoreProfile: {
        id: "00000000-0000-4000-8000-000000000002",
        profileKey: "agentcore-primary",
        configuration: {
          region: "us-east-1",
          accountId: "123456789012",
          harnessArn: "arn:aws:bedrock-agentcore:us-east-1:123456789012:harness/h-1",
          harnessVersion: "3",
          endpointArn: "arn:aws:bedrock-agentcore:us-east-1:123456789012:endpoint/e-1",
          endpointQualifier: "prod",
          agentRuntimeArn: "arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/r-1",
          memoryArn: "arn:aws:bedrock-agentcore:us-east-1:123456789012:memory/m-1",
          memoryId: "m-1",
          invocationRoleArn: "arn:aws:iam::123456789012:role/invoke",
          contextBucket: "paperclip-context",
          contextPrefix: "runner/",
          contextKmsKeyArn: "arn:aws:kms:us-east-1:123456789012:key/key-1",
          qualificationRevision: "aws-agentcore-harness-context-v2",
          defaultModel: "global.anthropic.claude-sonnet-4-6",
          eventExpiryDays: 90,
          defaultMaxEstimatedSessionCostUsd: 1.25,
        },
      },
    })).toThrow("requires exact model global.anthropic.claude-sonnet-4-6");
  });

  it("fails closed when the persisted backend and current provider disagree", () => {
    expect(() =>
      resolvePaperclipRunnerNativeProviderInput({
        backend: "opencode_server",
        adapterConfig: { provider: "codex" },
      }),
    ).toThrow("provider changed after this run selected its native backend");
  });

  it("preserves a caller-selected Pi model in the native descriptor", () => {
    expect(
      resolvePaperclipRunnerNativeProviderInput({
        backend: "acpx_runtime",
        adapterConfig: { provider: "acpx", acpxAgent: "pi", model: "pi-model" },
      }),
    ).toMatchObject({ provider: "acpx", acpxAgent: "pi", model: "pi-model" });
  });
});
