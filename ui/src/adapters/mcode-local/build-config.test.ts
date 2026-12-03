import { describe, expect, it } from "vitest";
import type { CreateConfigValues } from "@paperclipai/adapter-utils";
import { buildMcodeLocalConfig } from "./build-config";

function makeValues(overrides: Partial<CreateConfigValues> = {}): CreateConfigValues {
  return {
    adapterType: "mcode_local",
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

describe("buildMcodeLocalConfig", () => {
  it("defaults the model and run limits", () => {
    expect(buildMcodeLocalConfig(makeValues())).toEqual({
      model: "m:minimax:MiniMax-M3.1-Flash:v:thinking",
      timeoutSec: 0,
      graceSec: 15,
    });
  });

  it("keeps the command, extra args, and env bindings", () => {
    const config = buildMcodeLocalConfig(makeValues({
      model: "m:minimax:MiniMax-M3:v:",
      command: "/opt/mcode",
      extraArgs: "--system-prompt-file, /tmp/p.md",
      envVars: "MINIMAX_DATA_DIR=/tmp/mcode",
    }));
    expect(config).toMatchObject({
      model: "m:minimax:MiniMax-M3:v:",
      command: "/opt/mcode",
      extraArgs: ["--system-prompt-file", "/tmp/p.md"],
      env: { MINIMAX_DATA_DIR: { type: "plain", value: "/tmp/mcode" } },
    });
  });
});
