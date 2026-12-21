import { describe, expect, it } from "vitest";
import type { CreateConfigValues } from "@paperclipai/adapter-utils";
import { buildVibeLocalConfig } from "./build-config.js";
import { parseVibeStdoutLine, resetVibeParserState } from "./parse-stdout.js";

function makeValues(overrides: Partial<CreateConfigValues>): CreateConfigValues {
  return {
    adapterType: "vibe_local",
    cwd: "",
    promptTemplate: "",
    model: "",
    thinkingEffort: "",
    chrome: false,
    dangerouslySkipPermissions: false,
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
    maxTurnsPerRun: 0,
    heartbeatEnabled: true,
    intervalSec: 0,
    ...overrides,
  };
}

describe("buildVibeLocalConfig", () => {
  it("keeps the model a free generic alias and maps thinkingEffort to thinking", () => {
    const config = buildVibeLocalConfig(
      makeValues({ cwd: "/tmp/work", model: "my-local-model", thinkingEffort: "max" }),
    );
    expect(config.model).toBe("my-local-model");
    expect(config.thinking).toBe("max");
    expect(config.cwd).toBe("/tmp/work");
    expect(JSON.stringify(config)).not.toContain("mistral");
  });

  it("serializes instructions, Vibe home and comma-separated extra args", () => {
    const config = buildVibeLocalConfig(makeValues({
      instructionsFilePath: "/tmp/AGENTS.md",
      extraArgs: "--max-turns, 4, --max-price=2",
      adapterSchemaValues: { vibeHome: "/tmp/vibe-home" },
    }));
    expect(config).toMatchObject({
      instructionsFilePath: "/tmp/AGENTS.md",
      vibeHome: "/tmp/vibe-home",
      extraArgs: ["--max-turns", "4", "--max-price=2"],
    });
  });

  it("maps the approval policy from adapter schema values", () => {
    const config = buildVibeLocalConfig(
      makeValues({ adapterSchemaValues: { approvalPolicy: "ask" } }),
    );
    expect(config.approvalPolicy).toBe("ask");
    const defaulted = buildVibeLocalConfig(makeValues({}));
    expect(defaulted.approvalPolicy).toBeUndefined();
  });
});

describe("parseVibeStdoutLine", () => {
  it("maps assistant messages and raw lines to transcript entries", () => {
    resetVibeParserState();
    const ts = new Date(0).toISOString();
    const assistant = parseVibeStdoutLine(
      JSON.stringify({
        type: "message",
        role: "assistant",
        sessionId: "s-1",
        content: [{ type: "text", text: "reply text" }],
      }),
      ts,
    );
    expect(assistant).toEqual([{ kind: "assistant", ts, text: "reply text" }]);
    expect(parseVibeStdoutLine("plain notice", ts)).toEqual([{ kind: "stdout", ts, text: "plain notice" }]);
    expect(parseVibeStdoutLine("", ts)).toEqual([]);
  });
});
