import { describe, expect, it } from "vitest";
import {
  commandLooksLike,
  summarizeEnvironmentStatus,
  summarizeProbeDetail,
} from "./environment-test-utils.js";

describe("summarizeEnvironmentStatus", () => {
  const check = (level: "info" | "warn" | "error") => ({ code: "c", level, message: "m" });

  it("fails on any error, warns on any warning, otherwise passes", () => {
    expect(summarizeEnvironmentStatus([check("info"), check("warn"), check("error")])).toBe("fail");
    expect(summarizeEnvironmentStatus([check("info"), check("warn")])).toBe("warn");
    expect(summarizeEnvironmentStatus([check("info")])).toBe("pass");
    expect(summarizeEnvironmentStatus([])).toBe("pass");
  });
});

describe("commandLooksLike", () => {
  it("matches the bare name and its Windows launchers regardless of directory or case", () => {
    expect(commandLooksLike("copilot", "copilot")).toBe(true);
    expect(commandLooksLike("/usr/local/bin/Copilot", "copilot")).toBe(true);
    expect(commandLooksLike("C:\\tools\\copilot.CMD".replace(/\\/g, "/"), "copilot")).toBe(true);
    expect(commandLooksLike("copilot.exe", "copilot")).toBe(true);
    expect(commandLooksLike("copilot-wrapper", "copilot")).toBe(false);
  });
});

describe("summarizeProbeDetail", () => {
  it("prefers the parsed error, then stderr, then stdout", () => {
    expect(summarizeProbeDetail("out", "err", " parsed ")).toBe("parsed");
    expect(summarizeProbeDetail("out", "\n err line \nmore", null)).toBe("err line");
    expect(summarizeProbeDetail("\n out line", "", null)).toBe("out line");
    expect(summarizeProbeDetail("", "", null)).toBeNull();
  });

  it("collapses whitespace and truncates with an ellipsis", () => {
    expect(summarizeProbeDetail("", "", "a   b\tc")).toBe("a b c");
    const long = summarizeProbeDetail("", "", "x".repeat(500), 20);
    expect(long).toHaveLength(20);
    expect(long?.endsWith("…")).toBe(true);
  });
});
