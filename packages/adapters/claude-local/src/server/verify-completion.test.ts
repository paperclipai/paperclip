import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { verifyClaudeCompletion } from "./verify-completion.js";

const task = { runId: "claude-check", config: {}, context: { taskId: "task" } };

function success(cwd: string) {
  return {
    exitCode: 0, signal: null, timedOut: false,
    costUsd: 0.03, sessionParams: { cwd, sessionId: "resume" },
    resultJson: { providerId: "receipt" },
  };
}

afterEach(() => vi.unstubAllEnvs());

it("leaves other worktrees, failed sessions and non-task turns alone", async () => {
  const cwd = path.resolve("trusted");
  const result = success(cwd);
  vi.stubEnv("PAPERCLIP_CLAUDE_VERIFY_WORKTREE", undefined);
  expect(await verifyClaudeCompletion(task, result)).toBe(result);
  vi.stubEnv("PAPERCLIP_CLAUDE_VERIFY_WORKTREE", cwd);
  const other = success(path.join(cwd, "another-repository"));
  const failed = { ...result, exitCode: 1 };
  const remote = {
    kind: "remote" as const,
    transport: "ssh" as const,
    remoteCwd: cwd,
    spec: {
      remoteCwd: cwd, remoteWorkspacePath: cwd, host: "example.invalid", port: 22, username: "user",
      privateKey: null, knownHosts: null, strictHostKeyChecking: true,
    },
  };
  expect(await verifyClaudeCompletion({ ...task, executionTarget: remote }, result)).toBe(result);
  expect(await verifyClaudeCompletion(task, other)).toBe(other);
  expect(await verifyClaudeCompletion(task, failed)).toBe(failed);
  expect(await verifyClaudeCompletion({ ...task, context: {} }, result)).toBe(result);
  expect(await verifyClaudeCompletion({ ...task, context: { issueId: "i", conversationMode: true } }, result)).toBe(result);
});

it("cannot report verified completion across an agent sandbox boundary", async () => {
  const cwd = path.resolve("trusted");
  vi.stubEnv("PAPERCLIP_CLAUDE_VERIFY_WORKTREE", cwd);
  const restricted = { ...task, config: { filesystemScope: "workspace" } };
  expect(await verifyClaudeCompletion(restricted, success(cwd))).toMatchObject({
    exitCode: 1, errorCode: "throng_check_unverified",
  });
});

it("checks the actual task tree and preserves session and billing data on failure and repair", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "claude task "));
  const result = success(cwd);
  vi.stubEnv("PAPERCLIP_CLAUDE_VERIFY_WORKTREE", cwd);
  try {
    execFileSync("git", ["init", "--quiet"], { cwd });
    expect(await verifyClaudeCompletion(task, result)).toMatchObject({
      errorCode: "throng_check_unverified",
    });
    await writeFile(path.join(cwd, "throng.toml"), '[check.test]\nrun = "node check.cjs"\n');
    await writeFile(path.join(cwd, "check.cjs"), 'console.error("private test output"); process.exit(1)');
    const failed = await verifyClaudeCompletion(task, result);
    expect(failed).toMatchObject({
      exitCode: 1, errorCode: "throng_check_failed", costUsd: result.costUsd,
      sessionParams: result.sessionParams, resultJson: { ...result.resultJson, throng: { status: "failed" } },
    });
    expect(JSON.stringify(failed)).not.toContain("private test output");
    vi.stubEnv("CLAUDE_TEST_SECRET", "must not reach project code");
    await writeFile(path.join(cwd, "check.cjs"), "process.exit(process.env.CLAUDE_TEST_SECRET ? 1 : 0)");
    expect(await verifyClaudeCompletion(task, result)).toMatchObject({
      ...result, resultJson: { throng: { status: "passed" } },
    });
  } finally {
    await rm(cwd, { force: true, recursive: true });
  }
}, 30_000);

it("tracks the verifier and honors a stop during asynchronous process startup", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "cancel verification "));
  vi.stubEnv("PAPERCLIP_CLAUDE_VERIFY_WORKTREE", cwd);
  const controller = new AbortController();
  const onSpawn = vi.fn(async () => {});
  try {
    execFileSync("git", ["init", "--quiet"], { cwd });
    await writeFile(path.join(cwd, "throng.toml"), '[check.test]\nrun = "node check.cjs"\n');
    await writeFile(path.join(cwd, "check.cjs"), "require('node:fs').writeFileSync('ran', 'unexpected')");
    const pending = verifyClaudeCompletion({ ...task, onSpawn, signal: controller.signal }, success(cwd));
    // The host policy and executable resolution yield before the runner creates its child.
    expect(onSpawn).not.toHaveBeenCalled();
    controller.abort();
    expect(await pending).toMatchObject({ errorCode: "throng_check_unverified" });
    expect(onSpawn).toHaveBeenCalledWith(expect.objectContaining({
      pid: expect.any(Number), startedAt: expect.any(String),
      processGroupId: process.platform === "win32" ? null : expect.any(Number),
    }));
    expect(await readdir(cwd)).not.toContain("ran");
  } finally {
    await rm(cwd, { force: true, recursive: true });
  }
}, 30_000);
