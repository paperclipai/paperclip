import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { resolvePaperclipInstanceRoot } from "./config/home.js";

export const PAPERCLIP_RUN_LOCK_FILENAME = "run.lock";
const TAKEOVER_STALE_MS = 10_000;
const TAKEOVER_WAIT_MS = 100;
const ACQUIRE_ATTEMPTS = 50;

export class PaperclipAlreadyRunningError extends Error {
  constructor(
    readonly instanceId: string,
    readonly ownerPid: number,
  ) {
    super(`Paperclip instance '${instanceId}' is already running (pid ${ownerPid}). Stop it before starting another server.`);
    this.name = "PaperclipAlreadyRunningError";
  }
}

export type RunLock = { release(): void };

export function resolveRunLockPath(instanceId?: string): string {
  return path.join(resolvePaperclipInstanceRoot(instanceId), PAPERCLIP_RUN_LOCK_FILENAME);
}

function processCommandLine(pid: number): string | null {
  if (process.platform === "linux") {
    try {
      return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
    } catch {
      return null;
    }
  }
  if (process.platform === "win32") return null;
  try {
    return execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch (error) {
    return (error as { status?: number }).status === 1 ? "" : null;
  }
}

export function isLivePaperclipProcess(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
  }
  const commandLine = processCommandLine(pid);
  return commandLine === null || commandLine.includes("paperclip");
}

function enterTakeover(dir: string): boolean {
  try {
    fs.mkdirSync(dir);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  let ageMs: number;
  try {
    ageMs = Date.now() - fs.statSync(dir).mtimeMs;
  } catch {
    return false;
  }
  if (ageMs >= TAKEOVER_STALE_MS) fs.rmSync(dir, { recursive: true, force: true });
  return false;
}

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function readOwnerPid(lockPath: string): number | null {
  try {
    const pid = Number.parseInt(fs.readFileSync(lockPath, "utf8").trim(), 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

export function acquireRunLock(
  instanceId: string,
  options: { lockPath?: string; isOwnerAlive?: (pid: number) => boolean } = {},
): RunLock {
  const lockPath = options.lockPath ?? resolveRunLockPath(instanceId);
  const isOwnerAlive = options.isOwnerAlive ?? isLivePaperclipProcess;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });

  const candidatePath = `${lockPath}.${process.pid}.tmp`;
  const takeoverDir = `${lockPath}.takeover`;
  fs.writeFileSync(candidatePath, `${process.pid}\n`, { mode: 0o600 });
  try {
    for (let attempt = 0; attempt < ACQUIRE_ATTEMPTS; attempt += 1) {
      try {
        fs.linkSync(candidatePath, lockPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const ownerPid = readOwnerPid(lockPath);
        if (ownerPid !== null && ownerPid !== process.pid && isOwnerAlive(ownerPid)) {
          throw new PaperclipAlreadyRunningError(instanceId, ownerPid);
        }
        if (!enterTakeover(takeoverDir)) {
          pause(TAKEOVER_WAIT_MS);
          continue;
        }
        try {
          if (readOwnerPid(lockPath) === ownerPid) fs.rmSync(lockPath, { force: true });
        } finally {
          fs.rmSync(takeoverDir, { recursive: true, force: true });
        }
        continue;
      }

      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        process.off("exit", release);
        if (readOwnerPid(lockPath) === process.pid) fs.rmSync(lockPath, { force: true });
      };
      process.on("exit", release);
      return { release };
    }
    throw new Error(`Could not acquire the run lock at ${lockPath}.`);
  } finally {
    fs.rmSync(candidatePath, { force: true });
  }
}
