import { describe, expect, it } from "vitest";
import type { CreateConfigValues } from "@paperclipai/adapter-utils";
import { buildAtomCodeLocalConfig } from "./build-config.js";

function makeValues(overrides: Partial<CreateConfigValues> = {}): CreateConfigValues {
  return {
    adapterType: "atomcode_local",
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

describe("buildAtomCodeLocalConfig", () => {
  it("splits comma-separated extraArgs into an array", () => {
    const config = buildAtomCodeLocalConfig(
      makeValues({ extraArgs: "--max-rounds, 20 ,,--verbose" }),
    );

    expect(config.extraArgs).toEqual(["--max-rounds", "20", "--verbose"]);
  });

  it("omits extraArgs when unset", () => {
    const config = buildAtomCodeLocalConfig(makeValues());

    expect(config.extraArgs).toBeUndefined();
  });

  it("keeps the cwd, model and provider routing values", () => {
    const config = buildAtomCodeLocalConfig(
      makeValues({
        cwd: "/work",
        model: "smart-speed",
        adapterSchemaValues: { atomcodeProvider: "atomgit" },
      }),
    );

    expect(config.cwd).toBe("/work");
    expect(config.model).toBe("smart-speed");
    expect(config.provider).toBe("atomgit");
  });
});
