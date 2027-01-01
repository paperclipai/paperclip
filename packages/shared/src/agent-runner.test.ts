import { describe, expect, it } from "vitest";
import {
  agentHarnessType,
  agentRuntimeSettingsHarness,
  isProviderApiPlacementAgent,
  isProviderApiRunnerProvider,
  paperclipRunnerCreationLifecycle,
  paperclipRunnerProfileForHarness,
} from "./agent-runner.js";

describe("Cursor Cloud harness identity", () => {
  it("retains its cloud identity across the explicit runner selection", () => {
    expect(paperclipRunnerProfileForHarness("cursor_cloud")).toEqual({ provider: "cursor_cloud" });
    expect(agentHarnessType("paperclip_runner", { provider: "cursor_cloud" })).toBe("cursor_cloud");
    expect(agentRuntimeSettingsHarness("paperclip_runner", { provider: "cursor_cloud" })).toBe("cursor_cloud");
    expect(agentHarnessType("cursor_cloud")).toBe("cursor_cloud");
  });
});

describe("paperclipRunnerCreationLifecycle", () => {
  it("stores no lifecycle for harnesses that follow the product default", () => {
    for (const harness of ["codex_local", "opencode_local", "claude_local"]) {
      expect(paperclipRunnerCreationLifecycle(paperclipRunnerProfileForHarness(harness)!)).toEqual({});
    }
  });

  it("keeps an explicit per_turn for other native harnesses", () => {
    for (const harness of ["pi_local", "grok_local", "cursor_cloud"]) {
      expect(paperclipRunnerCreationLifecycle(paperclipRunnerProfileForHarness(harness)!)).toEqual({ lifecycleMode: "per_turn" });
    }
  });
});

describe("ProviderApiPlacement helpers", () => {
  it("recognizes provider-API runner providers and agent configs", () => {
    expect(isProviderApiRunnerProvider("azure_foundry")).toBe(true);
    expect(isProviderApiRunnerProvider("aws_agentcore")).toBe(true);
    expect(isProviderApiRunnerProvider("cursor_cloud")).toBe(true);
    expect(isProviderApiRunnerProvider("codex")).toBe(false);
    expect(isProviderApiRunnerProvider(null)).toBe(false);

    expect(
      isProviderApiPlacementAgent({
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "azure_foundry" },
      }),
    ).toBe(true);
    expect(
      isProviderApiPlacementAgent({
        adapterType: "paperclip_runner",
        adapterConfig: {
          provider: "aws_agentcore",
          agentCoreMode: "runtime",
          runtimeArn: "arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/pc-strands-1",
        },
      }),
    ).toBe(true);
    expect(
      isProviderApiPlacementAgent({
        adapterType: "paperclip_runner",
        adapterConfig: {
          provider: "aws_agentcore",
          agentCoreProfileId: "agentcore-primary",
        },
      }),
    ).toBe(false);
    expect(
      isProviderApiPlacementAgent({
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "cursor_cloud" },
      }),
    ).toBe(true);
    expect(
      isProviderApiPlacementAgent({
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "codex" },
      }),
    ).toBe(false);
    expect(
      isProviderApiPlacementAgent({
        adapterType: "codex_local",
        adapterConfig: { provider: "azure_foundry" },
      }),
    ).toBe(false);
    expect(isProviderApiPlacementAgent(null)).toBe(false);
  });
});
