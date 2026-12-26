import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  detectLocalOpenCodeCliGeneration,
  isOpenCodeModelUnavailableText,
  openCodeCliGeneration,
  openCodeCliGenerationFromProbe,
  openCodeCliVersionCacheSizeForTests,
  openCodeModelsArgs,
  openCodeRunArgs,
  parseOpenCodeCliVersion,
  resetOpenCodeCliVersionCacheForTests,
} from "./cli-version.js";

describe("OpenCode CLI version parsing", () => {
  it.each([
    ["1.19.6\n", { major: 1, minor: 19, patch: 6 }],
    ["opencode v2.6.6\n", { major: 2, minor: 6, patch: 6 }],
    ["v2.2.0-beta.1", { major: 2, minor: 2, patch: 0 }],
    ["warning: update available\nopencode v2.4.3\n", { major: 2, minor: 4, patch: 3 }],
  ])("reads %j", (output, expected) => {
    expect(parseOpenCodeCliVersion(output)).toEqual(expected);
  });

  it.each(["", "Usage: opencode [command]", "opencode 2.6"])("returns null for %j", (output) => {
    expect(parseOpenCodeCliVersion(output)).toBeNull();
  });

  it("treats 2.x and later as generation 2 and anything unknown as 1.x", () => {
    expect(openCodeCliGeneration({ major: 2, minor: 6, patch: 6 })).toBe(2);
    expect(openCodeCliGeneration({ major: 3, minor: 0, patch: 0 })).toBe(2);
    expect(openCodeCliGeneration({ major: 1, minor: 19, patch: 6 })).toBe(1);
    expect(openCodeCliGeneration(null)).toBe(1);
  });

  it("falls back to 1.x when the version probe fails or times out", () => {
    expect(openCodeCliGenerationFromProbe({ stdout: "opencode v2.6.6", exitCode: 0, timedOut: false })).toBe(2);
    expect(openCodeCliGenerationFromProbe({ stdout: "opencode v2.6.6", exitCode: 1, timedOut: false })).toBe(1);
    expect(openCodeCliGenerationFromProbe({ stdout: "opencode v2.6.6", exitCode: null, timedOut: true })).toBe(1);
  });
});

describe("OpenCode CLI arguments", () => {
  it("keeps the 1.x models arguments, including --refresh", () => {
    expect(openCodeModelsArgs(1)).toEqual(["models"]);
    expect(openCodeModelsArgs(1, { refresh: true })).toEqual(["models", "--refresh"]);
  });

  it("lists 2.x models with a private server, which has no --refresh", () => {
    expect(openCodeModelsArgs(2)).toEqual(["models", "--standalone"]);
    expect(openCodeModelsArgs(2, { refresh: true })).toEqual(["models", "--standalone"]);
  });

  it("keeps the 1.x run arguments", () => {
    expect(openCodeRunArgs(1, { model: "openai/gpt-5", variant: "high", sessionId: "ses_1", printLogs: true }))
      .toEqual(["run", "--format", "json", "--print-logs", "--session", "ses_1", "--model", "openai/gpt-5", "--variant", "high"]);
  });

  it("puts the 2.x variant on the model and runs a private server", () => {
    expect(openCodeRunArgs(2, { model: "openai/gpt-5", variant: "high", sessionId: "ses_1", printLogs: true }))
      .toEqual(["run", "--format", "json", "--standalone", "--print-logs", "--session", "ses_1", "--model", "openai/gpt-5#high"]);
    expect(openCodeRunArgs(2, { model: "paperclip/gpt-oss:120b-cloud" }))
      .toEqual(["run", "--format", "json", "--standalone", "--model", "paperclip/gpt-oss:120b-cloud"]);
    expect(openCodeRunArgs(2, { variant: "high" })).toEqual(["run", "--format", "json", "--standalone"]);
  });

  it("recognizes a missing model from either generation", () => {
    expect(isOpenCodeModelUnavailableText("ProviderModelNotFoundError: openai/nope")).toBe(true);
    expect(isOpenCodeModelUnavailableText(
      JSON.stringify({ type: "error", error: { type: "provider.no-route", message: "Model unavailable: paperclip/x" } }),
    )).toBe(true);
    expect(isOpenCodeModelUnavailableText("invalid API key")).toBe(false);
  });
});

describe("detectLocalOpenCodeCliGeneration", () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-opencode-version-"));
    resetOpenCodeCliVersionCacheForTests();
  });

  afterEach(async () => {
    vi.useRealTimers();
    resetOpenCodeCliVersionCacheForTests();
    await fs.rm(root, { recursive: true, force: true });
  });

  async function workspaceWithCli(name: string, versionLine: string): Promise<string> {
    const workspace = path.join(root, name);
    await fs.mkdir(path.join(workspace, "bin"), { recursive: true });
    await fs.writeFile(path.join(workspace, "bin", "opencode"), `#!/bin/sh\necho "${versionLine}"\n`, { mode: 0o755 });
    return workspace;
  }

  async function fakeCli(name: string, script: string): Promise<string> {
    const commandPath = path.join(root, name);
    await fs.writeFile(commandPath, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    return commandPath;
  }

  const env = () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin" });

  it.each([
    ["opencode v2.6.6", 2],
    ["1.19.6", 1],
  ] as const)("reads the generation from `--version` (%s)", async (versionLine, generation) => {
    const command = await fakeCli(`opencode-${generation}`, `[ "$1" = "--version" ] && echo "${versionLine}"`);
    await expect(detectLocalOpenCodeCliGeneration({ command, cwd: root, env: env() })).resolves.toBe(generation);
  });

  it("treats a failing or missing command as 1.x", async () => {
    const failing = await fakeCli("opencode-failing", "echo 'opencode v2.6.6'; exit 3");
    await expect(detectLocalOpenCodeCliGeneration({ command: failing, cwd: root, env: env() })).resolves.toBe(1);
    await expect(detectLocalOpenCodeCliGeneration({
      command: path.join(root, "missing-opencode"),
      cwd: root,
      env: env(),
    })).resolves.toBe(1);
  });

  it("caches the answer per command", async () => {
    const counter = path.join(root, "count");
    const command = await fakeCli("opencode-cached", `echo x >> "${counter}"; echo "opencode v2.6.6"`);
    await expect(detectLocalOpenCodeCliGeneration({ command, cwd: root, env: env() })).resolves.toBe(2);
    await expect(detectLocalOpenCodeCliGeneration({ command, cwd: root, env: env() })).resolves.toBe(2);
    expect((await fs.readFile(counter, "utf8")).trim().split("\n")).toHaveLength(1);
  });

  it("keeps a separate answer for each working folder of a relative command", async () => {
    const v2Workspace = await workspaceWithCli("workspace-v2", "opencode v2.6.6");
    const v1Workspace = await workspaceWithCli("workspace-v1", "1.19.6");
    await expect(detectLocalOpenCodeCliGeneration({ command: "./bin/opencode", cwd: v2Workspace, env: env() })).resolves.toBe(2);
    await expect(detectLocalOpenCodeCliGeneration({ command: "./bin/opencode", cwd: v1Workspace, env: env() })).resolves.toBe(1);
  });

  it("removes expired answers when the cache is read", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const first = await workspaceWithCli("workspace-first", "opencode v2.6.6");
    const second = await workspaceWithCli("workspace-second", "opencode v2.6.6");
    await detectLocalOpenCodeCliGeneration({ command: "./bin/opencode", cwd: first, env: env() });
    expect(openCodeCliVersionCacheSizeForTests()).toBe(1);
    vi.setSystemTime(new Date("2026-01-01T00:01:01.000Z"));
    await detectLocalOpenCodeCliGeneration({ command: "./bin/opencode", cwd: second, env: env() });
    expect(openCodeCliVersionCacheSizeForTests()).toBe(1);
  });

  it("does not cache a failed probe", async () => {
    const marker = path.join(root, "ready");
    const command = await fakeCli(
      "opencode-flaky",
      `if [ -f "${marker}" ]; then echo "opencode v2.6.6"; else exit 1; fi`,
    );
    await expect(detectLocalOpenCodeCliGeneration({ command, cwd: root, env: env() })).resolves.toBe(1);
    await fs.writeFile(marker, "");
    await expect(detectLocalOpenCodeCliGeneration({ command, cwd: root, env: env() })).resolves.toBe(2);
  });
});
