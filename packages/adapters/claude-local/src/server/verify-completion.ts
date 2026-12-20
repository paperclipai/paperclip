import { createRequire } from "node:module";
import path from "node:path";
import { resolveThrongAcpCommand, version } from "@mattbusel/throng-acp-host";
import type { AdapterExecutionContext, AdapterExecutionResult } from "@paperclipai/adapter-utils";
import {
  readAdapterExecutionTarget,
  runAdapterExecutionTargetProcess,
} from "@paperclipai/adapter-utils/execution-target";
import {
  runningProcesses,
  signalRunningProcess,
} from "@paperclipai/adapter-utils/server-utils";

type Verification = "passed" | "failed" | "unverified";
type Task = Pick<AdapterExecutionContext,
  "runId" | "context" | "executionTarget" | "executionTransport" | "config" | "signal" | "onSpawn"
>;

async function checkWorkspace(ctx: Task, cwd: string): Promise<Verification> {
  // Do not run a command outside the filesystem or network policy of a restricted agent.
  if (ctx.signal?.aborted || ctx.config.filesystemScope || ctx.config.networkScope) return "unverified";

  let verifierPid: number | undefined;
  // The shared runner registers its child synchronously just after calling onSpawn.
  // Wait one microtask, then signal only this verifier, never a reused run ID.
  const cancel = () => queueMicrotask(() => {
    const running = runningProcesses.get(ctx.runId);
    if (running && running.child.pid === verifierPid) signalRunningProcess(running, "SIGKILL");
  });
  try {
    const [binary] = resolveThrongAcpCommand(createRequire(import.meta.url).resolve);
    // The shared runner merges host variables. Mask everything except basic tooling paths.
    // Never supply the agent's token, prompt or provider environment to project tests.
    const keep = /^(PATH|PATHEXT|HOME|USERPROFILE|SYSTEMROOT|WINDIR|COMSPEC|TMPDIR|TEMP|TMP|LOCALAPPDATA|APPDATA|LANG)$/i;
    const env = Object.fromEntries(Object.keys(process.env).filter(key => !keep.test(key)).map(key => [key, ""]));
    const check = await runAdapterExecutionTargetProcess(ctx.runId, null, binary, ["check", "--repo", cwd, "--json"], {
      cwd,
      env,
      timeoutSec: 120,
      graceSec: 5,
      onSpawn: async (meta) => {
        verifierPid = meta.pid;
        if (ctx.signal?.aborted) cancel();
        else ctx.signal?.addEventListener("abort", cancel, { once: true });
        await ctx.onSpawn?.(meta);
      },
      onLog: async () => {}, // The JSON can include command output. Keep it out of run logs.
    });
    if (ctx.signal?.aborted || check.timedOut || check.signal) return "unverified";
    if (check.exitCode === 2) return "failed";
    if (check.exitCode !== 0) return "unverified";
    const report = JSON.parse(check.stdout);
    return report?.ok === true && Array.isArray(report.units) && report.units.length > 0
      && report.units.every((unit: unknown) => unit && typeof unit === "object" && "ok" in unit && unit.ok === true)
      ? "passed" : "unverified";
  } catch {
    // Missing platform asset, policy refusal, invalid output and spawn errors are not passes.
    return "unverified";
  } finally {
    ctx.signal?.removeEventListener("abort", cancel);
  }
}

/** Only a host operator can enable repository commands. A task or adapter config cannot opt in. */
export async function verifyClaudeCompletion(
  ctx: Task,
  result: AdapterExecutionResult,
): Promise<AdapterExecutionResult> {
  const root = process.env.PAPERCLIP_CLAUDE_VERIFY_WORKTREE;
  // Both engines record the actual session directory here. A requested path can differ.
  const cwd = result.sessionParams?.cwd;
  if (!root || !path.isAbsolute(root) || typeof cwd !== "string" || !path.isAbsolute(cwd)
    || path.resolve(root) !== path.resolve(cwd)
    || result.exitCode !== 0 || result.errorCode || result.errorMessage || result.signal || result.timedOut
    || ctx.context.conversationMode === true
    || ![ctx.context.taskId, ctx.context.issueId].some(id => typeof id === "string" && id.trim())) return result;

  const target = readAdapterExecutionTarget({
    executionTarget: ctx.executionTarget,
    legacyRemoteExecution: ctx.executionTransport?.remoteExecution,
  });
  if (target?.kind === "remote") return result;

  const status = await checkWorkspace(ctx, cwd);
  const resultJson = { ...result.resultJson, throng: { status, version } };
  if (status === "passed") return { ...result, resultJson };
  const message = status === "failed"
    ? "Throng found failing workspace checks. Run throng check locally to inspect the failure."
    : "Throng could not verify this task. Check the workspace test command, local execution policy and platform package.";
  return {
    ...result,
    resultJson,
    exitCode: 1,
    errorCode: status === "failed" ? "throng_check_failed" : "throng_check_unverified",
    errorMessage: message,
    summary: message,
  };
}
