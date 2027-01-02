import { describe, expect, it } from "vitest";
import { isTerminalSourceRunFailure } from "./workspace-recovery-fallback.js";

describe("isTerminalSourceRunFailure", () => {
  it("blocks continuation after a payload-too-large failure", () => {
    expect(isTerminalSourceRunFailure("native_run_payload_too_large")).toBe(true);
  });

  it("blocks continuation after a sandbox disk-full failure", () => {
    expect(isTerminalSourceRunFailure("sandbox_disk_full")).toBe(true);
  });

  it("blocks continuation after an invalid tool definition failure", () => {
    expect(isTerminalSourceRunFailure("provider_tool_definition_invalid")).toBe(true);
  });

  it("allows continuation after a transient failure", () => {
    expect(isTerminalSourceRunFailure("process_lost")).toBe(false);
  });

  it("allows continuation when the run has no error code", () => {
    expect(isTerminalSourceRunFailure(null)).toBe(false);
    expect(isTerminalSourceRunFailure(undefined)).toBe(false);
  });
});
