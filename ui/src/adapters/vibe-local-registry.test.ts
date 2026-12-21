import { describe, expect, it } from "vitest";
import { listAdapterOptions } from "./metadata";
import { getAdapterDisplay, getAdapterLabel } from "./adapter-display-registry";
import { findUIAdapter, listUIAdapters } from "./registry";

describe("vibe_local UI registration", () => {
  it("is listed in the UI adapter registry with the Vibe label", () => {
    const adapter = findUIAdapter("vibe_local");
    expect(adapter).not.toBeNull();
    expect(adapter?.type).toBe("vibe_local");
    expect(adapter?.label).toBe("Vibe");
    expect(typeof adapter?.parseStdoutLine).toBe("function");
    expect(typeof adapter?.buildAdapterConfig).toBe("function");
    expect(listUIAdapters().some((entry) => entry.type === "vibe_local")).toBe(true);
  });

  it("appears as a selectable Vibe option in the harness dropdown options", () => {
    expect(getAdapterLabel("vibe_local")).toBe("Vibe");
    expect(getAdapterDisplay("vibe_local").comingSoon).toBeFalsy();
    const options = listAdapterOptions();
    const option = options.find((entry) => entry.value === "vibe_local");
    expect(option).toBeDefined();
    expect(option?.label).toBe("Vibe");
    expect(option?.comingSoon).toBe(false);
    expect(option?.hidden).toBe(false);
  });

  it("builds a generic adapter config from form values", () => {
    const adapter = findUIAdapter("vibe_local");
    const config = adapter?.buildAdapterConfig({
      adapterType: "vibe_local",
      cwd: "/tmp/work",
      promptTemplate: "",
      model: "my-local-model",
      thinkingEffort: "max",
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
    });
    expect(config?.model).toBe("my-local-model");
    expect(config?.thinking).toBe("max");
    expect(JSON.stringify(config)).not.toContain("mistral");
  });
});
