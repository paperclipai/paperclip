import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import { execute } from "./execute.js";

vi.mock("./acp.js", () => ({
  resolveClaudeExecutionEngineForRun: async ({ config }: AdapterExecutionContext) => ({ engine: config.engine }),
  createClaudeAcpExecutor: () => async ({ config }: AdapterExecutionContext) => ({
    exitCode: 0, signal: null, timedOut: false, sessionParams: { cwd: config.cwd, sessionId: "fixture" }, costUsd: 0.03,
  }),
}));

afterEach(() => vi.unstubAllEnvs());

it.each(["cli", "acp"])("checks %s task results without changing session or cost data", async (engine) => {
  const cwd = await mkdtemp(path.join(tmpdir(), "paperclip-verify-"));
  try {
    vi.stubEnv("PAPERCLIP_HOME", cwd);
    vi.stubEnv("CLAUDE_CONFIG_DIR", cwd);
    execFileSync("git", ["init", "--quiet"], { cwd });
    await writeFile(path.join(cwd, "throng.toml"), '[check.test]\nrun = "node check.cjs"\n');
    // Use a real local executable so the CLI path can never fall through to an installed agent.
    const command = path.join(cwd, process.platform === "win32" ? "fixture.cmd" : "fixture");
    const response = JSON.stringify({
      type: "result", session_id: "fixture", result: "done", total_cost_usd: 0.03,
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    await writeFile(path.join(cwd, "provider.cjs"), "process.stdin.resume(); console.log(" + JSON.stringify(response) + ");");
    await writeFile(command, process.platform === "win32"
      ? '@echo off\r\nnode provider.cjs\r\n'
      : '#!/bin/sh\nexec node provider.cjs\n', { mode: 0o755 });

    for (const status of ["disabled", "failed", "passed"]) {
      vi.stubEnv("PAPERCLIP_CLAUDE_VERIFY_WORKTREE", status === "disabled" ? undefined : cwd);
      await writeFile(path.join(cwd, "check.cjs"), status === "passed" ? "process.exit(0)" : "process.exit(1)");
      const result = await execute({
        runId: "fixture-" + engine + "-" + status,
        agent: { id: "fixture", companyId: "test", name: "fixture", adapterType: "claude_local", adapterConfig: {} },
        runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
        config: { command, agentCommand: command, engine, cwd },
        context: { taskId: "fixture" },
        onLog: async () => {},
      });
      expect(result).toMatchObject({
        exitCode: status === "failed" ? 1 : 0,
        costUsd: 0.03,
        sessionParams: { cwd, sessionId: "fixture" },
      });
      if (status === "disabled") expect(result.resultJson?.throng).toBeUndefined();
      else expect(result.resultJson?.throng).toMatchObject({ status });
    }
  } finally {
    await rm(cwd, { force: true, recursive: true });
  }
}, 30_000);
