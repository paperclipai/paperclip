import { describe, expect, it } from "vitest";
import type { CreateConfigValues } from "@paperclipai/adapter-utils";
import { buildCopilotLocalConfig } from "./build-config.js";

function makeValues(overrides: Partial<CreateConfigValues> = {}): CreateConfigValues {
  return {
    adapterType: "copilot_local",
    cwd: "",
    instructionsFilePath: "",
    promptTemplate: "",
    model: "",
    thinkingEffort: "",
    chrome: false,
    dangerouslySkipPermissions: true,
    search: false,
    fastMode: false,
    dangerouslyBypassSandbox: false,
    command: "",
    args: "",
    extraArgs: "",
    envVars: "",
    envBindings: {},
    url: "",
    bootstrapPrompt: "",
    payloadTemplateJson: "",
    workspaceStrategyType: "project_primary",
    workspaceBaseRef: "",
    workspaceBranchTemplate: "",
    worktreeParentDir: "",
    runtimeServicesJson: "",
    maxTurnsPerRun: 1000,
    heartbeatEnabled: false,
    intervalSec: 300,
    ...overrides,
  };
}

describe("buildCopilotLocalConfig", () => {
  it("defaults to the auto model with no timeout and leaves effort to the CLI", () => {
    const config = buildCopilotLocalConfig(makeValues());

    expect(config).toEqual({ model: "auto", timeoutSec: 0, graceSec: 15, dangerouslySkipPermissions: true });
  });

  it("persists the permission opt-out chosen in the create form", () => {
    const config = buildCopilotLocalConfig(makeValues({ dangerouslySkipPermissions: false }));

    expect(config.dangerouslySkipPermissions).toBe(false);
  });

  it("persists the chosen model, reasoning effort, command, directories and extra args", () => {
    const config = buildCopilotLocalConfig(
      makeValues({
        model: "claude-sonnet-5.5",
        thinkingEffort: "high",
        command: "/usr/local/bin/copilot",
        cwd: "/tmp/project",
        instructionsFilePath: "/tmp/project/AGENTS.md",
        extraArgs: "--deny-tool, shell(rm)",
      }),
    );

    expect(config).toMatchObject({
      model: "claude-sonnet-5.5",
      effort: "high",
      command: "/usr/local/bin/copilot",
      cwd: "/tmp/project",
      instructionsFilePath: "/tmp/project/AGENTS.md",
      extraArgs: ["--deny-tool", "shell(rm)"],
    });
  });

  it("keeps secret bindings intact next to legacy plain env lines", () => {
    const config = buildCopilotLocalConfig(
      makeValues({
        envVars: "COPILOT_PROVIDER_BASE_URL=https://llm.test/v1\n# comment\nINVALID LINE",
        envBindings: { COPILOT_GITHUB_TOKEN: { type: "secret_ref", secretId: "secret-1" } },
      }),
    );

    expect(config.env).toEqual({
      COPILOT_PROVIDER_BASE_URL: { type: "plain", value: "https://llm.test/v1" },
      COPILOT_GITHUB_TOKEN: { type: "secret_ref", secretId: "secret-1" },
    });
  });
});
