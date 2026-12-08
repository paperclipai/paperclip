import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadAgentInstructions } from "./agent-instructions.js";

describe("loadAgentInstructions", () => {
  let tmp: string;
  const logs: string[] = [];
  const onLog = async (_stream: "stdout" | "stderr", chunk: string) => {
    logs.push(chunk);
  };

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agent-instructions-"));
    logs.length = 0;
  });
  afterEach(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it("returns an empty result when no instructions file is configured", async () => {
    expect(await loadAgentInstructions(undefined, onLog)).toEqual({ filePath: "", dir: "", prefix: "" });
    expect(await loadAgentInstructions("   ", onLog)).toEqual({ filePath: "", dir: "", prefix: "" });
  });

  it("prefixes the file contents with a sibling-resolution directive", async () => {
    const file = path.join(tmp, "AGENTS.md");
    await fs.writeFile(file, "Be helpful.", "utf8");
    const result = await loadAgentInstructions(` ${file} `, onLog);
    expect(result.filePath).toBe(file);
    expect(result.dir).toBe(`${tmp}/`);
    expect(result.prefix.startsWith("Be helpful.\n\n")).toBe(true);
    expect(result.prefix).toContain(`loaded from ${file}`);
    expect(result.prefix).toContain(`from ${tmp}/`);
    expect(logs).toEqual([]);
  });

  it("warns and continues when the file cannot be read", async () => {
    const file = path.join(tmp, "missing.md");
    const result = await loadAgentInstructions(file, onLog);
    expect(result).toEqual({ filePath: file, dir: `${tmp}/`, prefix: "" });
    expect(logs.join("")).toContain(`could not read agent instructions file "${file}"`);
  });
});
