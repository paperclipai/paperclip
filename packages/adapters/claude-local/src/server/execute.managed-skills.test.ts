import { mkdir, mkdtemp, readFile, readlink, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RunProcessResult } from "@paperclipai/adapter-utils/server-utils";

const {
  runChildProcess,
  ensureCommandResolvable,
  resolveCommandForLogs,
} = vi.hoisted(() => ({
  runChildProcess: vi.fn(async (_runId: string, _command: string, args: string[]): Promise<RunProcessResult> => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout: args.includes("--version")
      ? "2.1.284 (Claude Code)\n"
      : [
          JSON.stringify({ type: "system", subtype: "init", session_id: "claude-session-1", model: "claude-sonnet" }),
          JSON.stringify({ type: "assistant", session_id: "claude-session-1", message: { content: [{ type: "text", text: "hello" }] } }),
          JSON.stringify({ type: "result", session_id: "claude-session-1", result: "hello", usage: { input_tokens: 1, cache_read_input_tokens: 0, output_tokens: 1 } }),
        ].join("\n"),
    stderr: "",
    pid: 123,
    startedAt: new Date().toISOString(),
  })),
  ensureCommandResolvable: vi.fn(async () => undefined),
  resolveCommandForLogs: vi.fn(async () => "claude"),
}));

vi.mock("@paperclipai/adapter-utils/server-utils", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/server-utils")>(
    "@paperclipai/adapter-utils/server-utils",
  );
  return {
    ...actual,
    ensureCommandResolvable,
    resolveCommandForLogs,
    runChildProcess,
  };
});

import { execute } from "./execute.js";
import { resetClaudeCliCapabilitiesCacheForTests } from "./cli-capabilities.js";

describe("claude managed connection skills", () => {
  const cleanupDirs: string[] = [];

  afterEach(async () => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    resetClaudeCliCapabilitiesCacheForTests();
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop();
      if (!dir) continue;
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  async function executeWithSkill(prefix: string, options: { managed: boolean }) {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), prefix));
    cleanupDirs.push(rootDir);
    const workspaceDir = path.join(rootDir, "workspace");
    await mkdir(workspaceDir, { recursive: true });
    const skillSource = path.join(rootDir, "skill-library", "demo");
    await mkdir(skillSource, { recursive: true });
    await writeFile(
      path.join(skillSource, "SKILL.md"),
      "---\nname: demo\ndescription: demo skill\n---\n\nDemo body.\n",
      "utf8",
    );
    const managedProviderDir = path.join(rootDir, "managed-home", "provider");
    await mkdir(managedProviderDir, { recursive: true });

    // The managed connection's CLAUDE_CONFIG_DIR points at the fresh per-run
    // provider home the server provisions. Keep instance state in the temp root.
    vi.stubEnv("PAPERCLIP_HOME", rootDir);
    vi.stubEnv("HOME", rootDir);
    if (!options.managed) vi.stubEnv("CLAUDE_CONFIG_DIR", "");

    const config: Record<string, unknown> = {
      engine: "cli",
      command: "claude",
      env: { CLAUDE_CONFIG_DIR: managedProviderDir },
      paperclipRuntimeSkills: [{ key: "demo", runtimeName: "demo", source: skillSource }],
      paperclipSkillSync: { desiredSkills: ["demo"] },
    };
    if (options.managed) {
      config.managedAiConnection = { provider: "anthropic", method: "subscription", identity: "selected-account" };
    }

    const result = await execute({
      runId: "run-managed-skills",
      agent: {
        id: "agent-1",
        companyId: "company-1",
        name: "Claude Coder",
        adapterType: "claude_local",
        adapterConfig: {},
      },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config,
      context: {
        paperclipWorkspace: {
          cwd: workspaceDir,
          source: "project_primary",
        },
      },
      onLog: async () => {},
    });

    const call = runChildProcess.mock.calls.find((candidate) =>
      (candidate[2] as string[]).includes("--print"),
    ) as unknown as [string, string, string[]] | undefined;
    return {
      args: call?.[2] ?? [],
      result,
      managedProviderDir,
      rootDir,
      skillSource,
    };
  }

  it("materializes enabled company skills into the managed config dir for user-scope loading", async () => {
    const { args, result, managedProviderDir, skillSource } = await executeWithSkill("paperclip-managed-skills-", { managed: true });

    expect(result.exitCode).toBe(0);
    // Managed runs keep the user-only setting source: project settings in the
    // checkout must not override the managed credentials.
    const settingSourcesAt = args.indexOf("--setting-sources");
    expect(settingSourcesAt).toBeGreaterThanOrEqual(0);
    expect(args.slice(settingSourcesAt, settingSourcesAt + 2)).toEqual(["--setting-sources", "user"]);
    // The skill is reachable at user scope from the managed config dir.
    const mountedSkillDir = path.join(managedProviderDir, "skills", "demo");
    expect((await stat(mountedSkillDir)).isDirectory()).toBe(true);
    await expect(readFile(path.join(mountedSkillDir, "SKILL.md"), "utf8")).resolves.toContain("Demo body.");
    // Mounted by aliasing the library source, like the prompt bundle does.
    expect(await readlink(mountedSkillDir)).toBe(skillSource);
  });

  it("does not mount config-dir skills for non-managed runs", async () => {
    const { result, managedProviderDir, rootDir } = await executeWithSkill("paperclip-unmanaged-skills-", { managed: false });

    expect(result.exitCode).toBe(0);
    // Unmanaged runs load add-dir skills through the project setting source,
    // so the adapter leaves the shared config dir alone.
    await expect(stat(path.join(managedProviderDir, "skills"))).rejects.toBeDefined();
    await expect(stat(path.join(rootDir, ".claude", "skills", "demo"))).rejects.toBeDefined();
  });
});
