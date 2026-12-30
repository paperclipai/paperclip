import { describe, expect, it } from "vitest";
import { paperclipRunnerTransitionConfig } from "./paperclip-runner-permissions.js";
import { normalizePaperclipRunnerAdapterConfig } from "./server-utils.js";

const normalize = (config: Record<string, unknown>) => normalizePaperclipRunnerAdapterConfig("paperclip_runner", config);

describe("native runner lifecycle default on configuration writes", () => {
  it("stores no lifecycle for providers that follow the product default", () => {
    for (const config of [{ provider: "codex" }, { provider: "opencode", model: "openrouter/m" }, { provider: "acpx", acpxAgent: "claude" }, {}]) {
      // An empty config defaults to native Codex.
      expect(normalize(config)).not.toHaveProperty("lifecycleMode");
    }
  });

  it("keeps an explicit per_turn for other native providers", () => {
    for (const config of [{ provider: "acpx", acpxAgent: "grok" }, { provider: "acpx", acpxAgent: "pi" }, { provider: "cursor_cloud" }, { provider: "azure_foundry" }]) {
      expect(normalize(config)).toMatchObject({ lifecycleMode: "per_turn" });
    }
    const upgradedFoundry = normalize({ provider: "azure_foundry", codexPermissionMode: "never", foundryAgentName: "pc-langgraph-architect" });
    expect(upgradedFoundry).toMatchObject({ provider: "azure_foundry", lifecycleMode: "per_turn", foundryAgentName: "pc-langgraph-architect" });
    expect(upgradedFoundry).not.toHaveProperty("codexPermissionMode");

    const upgradedAgentCore = normalize({
      provider: "aws_agentcore",
      agentCoreMode: "runtime",
      codexPermissionMode: "never",
      runtimeArn: "arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/pc-strands-1",
    });
    expect(upgradedAgentCore).toMatchObject({
      provider: "aws_agentcore",
      agentCoreMode: "runtime",
      lifecycleMode: "per_turn",
      enablePaperclipMcp: true,
    });
    expect(upgradedAgentCore).not.toHaveProperty("codexPermissionMode");
  });

  it("preserves an explicit choice", () => {
    expect(normalize({ provider: "codex", lifecycleMode: "per_turn" })).toMatchObject({ lifecycleMode: "per_turn" });
    expect(normalize({ provider: "opencode", model: "openrouter/m", lifecycleMode: "warm", idleTimeoutMs: 900_000 }))
      .toMatchObject({ lifecycleMode: "warm", idleTimeoutMs: 900_000 });
  });

  it("converts a local adapter without pinning the lifecycle for default providers", () => {
    expect(paperclipRunnerTransitionConfig("codex_local", "gpt-5")).not.toHaveProperty("lifecycleMode");
    expect(paperclipRunnerTransitionConfig("opencode_local", "openrouter/m")).not.toHaveProperty("lifecycleMode");
    expect(paperclipRunnerTransitionConfig("claude_local", undefined)).not.toHaveProperty("lifecycleMode");
    expect(paperclipRunnerTransitionConfig("grok_local", undefined)).toMatchObject({ lifecycleMode: "per_turn" });
    expect(paperclipRunnerTransitionConfig("cursor_cloud", "m")).toMatchObject({ lifecycleMode: "per_turn" });
  });
});
