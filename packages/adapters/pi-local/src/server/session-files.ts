import { constants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  adapterExecutionTargetIsRemote,
  ensureAdapterExecutionTargetFile,
  runAdapterExecutionTargetShellCommand,
  type readAdapterExecutionTarget,
} from "@paperclipai/adapter-utils/execution-target";
import { shellQuote } from "@paperclipai/adapter-utils/ssh";

const PAPERCLIP_SESSIONS_DIR = path.join(os.homedir(), ".pi", "paperclips");

export async function ensureSessionsDir(): Promise<string> {
  await fs.mkdir(PAPERCLIP_SESSIONS_DIR, { recursive: true });
  return PAPERCLIP_SESSIONS_DIR;
}

export function buildSessionPath(agentId: string, timestamp: string): string {
  const safeTimestamp = timestamp.replace(/[:.]/g, "-");
  return path.join(PAPERCLIP_SESSIONS_DIR, `${safeTimestamp}-${agentId}.jsonl`);
}

export function buildRemoteSessionPath(sessionRootDir: string, agentId: string, timestamp: string): string {
  const safeTimestamp = timestamp.replace(/[:.]/g, "-");
  return path.posix.join(sessionRootDir, "sessions", `${safeTimestamp}-${agentId}.jsonl`);
}

function normalizeExecutionCwd(candidate: string, remote: boolean): string {
  return remote ? path.posix.normalize(candidate) : path.resolve(candidate);
}

export function executionCwdsMatch(saved: string, current: string, remote: boolean): boolean {
  return normalizeExecutionCwd(saved, remote) === normalizeExecutionCwd(current, remote);
}

function readSessionHeaderCwd(raw: string): string | null {
  const headerLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!headerLine) return null;
  try {
    const parsed = JSON.parse(headerLine) as Record<string, unknown>;
    if (parsed.type !== "session") return null;
    const cwd = typeof parsed.cwd === "string" ? parsed.cwd.trim() : "";
    return cwd.length > 0 ? cwd : null;
  } catch {
    return null;
  }
}

export async function readSavedSessionCwd(input: {
  runId: string;
  sessionPath: string;
  executionTarget: ReturnType<typeof readAdapterExecutionTarget>;
  cwd: string;
  env: Record<string, string>;
  timeoutSec: number;
  graceSec: number;
}): Promise<string | null> {
  if (!input.sessionPath.trim()) return null;

  if (!adapterExecutionTargetIsRemote(input.executionTarget)) {
    try {
      return readSessionHeaderCwd(await fs.readFile(input.sessionPath, "utf8"));
    } catch {
      return null;
    }
  }

  try {
    const sessionHeader = await runAdapterExecutionTargetShellCommand(
      input.runId,
      input.executionTarget,
      `if [ -f ${shellQuote(input.sessionPath)} ]; then head -n 1 ${shellQuote(input.sessionPath)}; fi`,
      {
        cwd: input.cwd,
        env: input.env,
        timeoutSec: input.timeoutSec > 0 ? Math.min(input.timeoutSec, 15) : 15,
        graceSec: input.graceSec,
      },
    );
    if (sessionHeader.timedOut || (sessionHeader.exitCode ?? 0) !== 0) return null;
    return readSessionHeaderCwd(sessionHeader.stdout);
  } catch {
    return null;
  }
}

type SessionTarget = Pick<Parameters<typeof readSavedSessionCwd>[0], "runId" | "executionTarget" | "cwd" | "env"> & {
  onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
};

export async function ensurePiSessionFile(target: SessionTarget, sessionFile: string) {
  if (adapterExecutionTargetIsRemote(target.executionTarget)) {
    await ensureAdapterExecutionTargetFile(target.runId, target.executionTarget, sessionFile, {
      cwd: target.cwd,
      env: target.env,
      timeoutSec: 15,
      graceSec: 5,
      onLog: target.onLog ?? (async () => {}),
    });
  } else {
    try {
      await fs.writeFile(sessionFile, "", { flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

/** Copy before Pi can append the failed prompt. Keep the copy on the same
 * execution target; do not download transcripts or overwrite an existing file. */
export async function copyPiSession(target: SessionTarget, from: string, to: string) {
  if (!adapterExecutionTargetIsRemote(target.executionTarget)) {
    await fs.copyFile(from, to, constants.COPYFILE_EXCL);
    return;
  }
  const result = await runAdapterExecutionTargetShellCommand(
    target.runId,
    target.executionTarget,
    `umask 077; mkdir -p -- ${shellQuote(path.posix.dirname(to))} && (set -C; cat -- ${shellQuote(from)} > ${shellQuote(to)})`,
    { cwd: target.cwd, env: target.env, timeoutSec: 15, graceSec: 5 },
  );
  if (result.timedOut || result.exitCode !== 0) throw new Error("Could not copy the Pi session on the execution target.");
}

export async function discardPiSessionCopy(target: SessionTarget, sessionFile: string) {
  if (!adapterExecutionTargetIsRemote(target.executionTarget)) {
    await fs.unlink(sessionFile);
    return;
  }
  const result = await runAdapterExecutionTargetShellCommand(
    target.runId,
    target.executionTarget,
    `rm -f -- ${shellQuote(sessionFile)}`,
    { cwd: target.cwd, env: target.env, timeoutSec: 15, graceSec: 5 },
  );
  if (result.timedOut || result.exitCode !== 0) throw new Error("Could not discard the unused Pi session copy.");
}
