import { describe, expect, it } from "vitest";
import { adapterCuratesModelOrder, manualModelValidationError } from "./model-utils";

describe("adapterCuratesModelOrder", () => {
  it("keeps the advertised order for built-in adapters with a hand-ordered list", () => {
    for (const adapterType of ["claude_local", "codex_local", "paperclip_runner", "gemini_local", "opencode_local"]) {
      expect(adapterCuratesModelOrder(adapterType)).toBe(true);
    }
  });

  it("leaves discovered and third-party lists to the alphabetical fallback", () => {
    // Cursor's list comes from `agent models`, whose order can change between refreshes.
    expect(adapterCuratesModelOrder("cursor")).toBe(false);
    // An externally installed adapter is not known to order its list deliberately.
    expect(adapterCuratesModelOrder("acme_plugin_adapter")).toBe(false);
  });
});

describe("manualModelValidationError", () => {
  it("rejects a bare OpenCode model name at typing time", () => {
    expect(manualModelValidationError("opencode_local", "paperclip-strong")).toContain("provider/model");
    expect(manualModelValidationError("opencode_local", "/gpt-5.6")).toContain("provider/model");
    expect(manualModelValidationError("opencode_local", "cx/")).toContain("provider/model");
  });

  it("accepts a provider/model id with extra path segments unchanged", () => {
    expect(manualModelValidationError("opencode_local", "cx/gpt-5.6-sol-medium")).toBeNull();
    expect(manualModelValidationError("opencode_local", "omniroute-local/cx/gpt-5.6-sol-medium")).toBeNull();
  });

  it("does not restrict other adapters or an empty value", () => {
    expect(manualModelValidationError("claude_local", "claude-sonnet-4-6")).toBeNull();
    expect(manualModelValidationError(undefined, "paperclip-strong")).toBeNull();
    expect(manualModelValidationError("opencode_local", "  ")).toBeNull();
  });
});
