import type { ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";

export const SCRIPT_WORKER_MAX_EXECUTIONS = 20;
export const SCRIPT_WORKER_IDLE_TTL_MS = 20_000;
export const SCRIPT_WORKER_POOL_MAX_IDLE = 12;

export type ScriptChildProcess = ChildProcessByStdio<Writable, Readable, Readable>;

export interface PooledScriptWorker {
  child: ScriptChildProcess;
  executions: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  idleCleanup: (() => void) | null;
}

const idleWorkers = new Map<string, PooledScriptWorker>();
let workerPoolTotalSpawns = 0;
let workerPoolTotalReuses = 0;
let workerPoolTotalMisses = 0;
let exitHookRegistered = false;

export function killScriptWorkerChild(child: ScriptChildProcess): void {
  try {
    child.kill("SIGKILL");
  } catch {}
}

function unrefChild(child: ScriptChildProcess): void {
  child.unref();
  (child.stdin as unknown as { unref?: () => void }).unref?.();
  (child.stdout as unknown as { unref?: () => void }).unref?.();
  (child.stderr as unknown as { unref?: () => void }).unref?.();
}

function refChild(child: ScriptChildProcess): void {
  child.ref();
  (child.stdin as unknown as { ref?: () => void }).ref?.();
  (child.stdout as unknown as { ref?: () => void }).ref?.();
  (child.stderr as unknown as { ref?: () => void }).ref?.();
}

export function isScriptChildAlive(child: ScriptChildProcess): boolean {
  return !child.killed && child.exitCode === null && child.signalCode === null && !child.stdin.destroyed;
}

function detachIdleWorker(worker: PooledScriptWorker): void {
  if (worker.idleTimer !== null) {
    clearTimeout(worker.idleTimer);
    worker.idleTimer = null;
  }
  if (worker.idleCleanup) {
    const cleanup = worker.idleCleanup;
    worker.idleCleanup = null;
    cleanup();
  }
}

function evictIdleWorker(scopeKey: string, expectedWorker?: PooledScriptWorker): void {
  const current = idleWorkers.get(scopeKey);
  if (!current || (expectedWorker && current !== expectedWorker)) return;
  idleWorkers.delete(scopeKey);
  detachIdleWorker(current);
  killScriptWorkerChild(current.child);
}

function ensureExitHook(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once("exit", () => {
    shutdownPaperclipScriptWorkers();
  });
}

export function recordScriptWorkerSpawn(): void {
  workerPoolTotalSpawns += 1;
}

export function recordScriptWorkerPoolMiss(): void {
  workerPoolTotalMisses += 1;
}

export function takeIdleScriptWorker(scopeKey: string): PooledScriptWorker | null {
  const worker = idleWorkers.get(scopeKey);
  if (!worker) return null;
  idleWorkers.delete(scopeKey);
  detachIdleWorker(worker);
  if (!isScriptChildAlive(worker.child)) {
    killScriptWorkerChild(worker.child);
    return null;
  }
  refChild(worker.child);
  workerPoolTotalReuses += 1;
  return worker;
}

export function returnIdleScriptWorker(
  scopeKey: string,
  worker: PooledScriptWorker,
  options: { idleTtlMs: number; signal?: AbortSignal },
): void {
  if (options.signal?.aborted || !isScriptChildAlive(worker.child)) {
    killScriptWorkerChild(worker.child);
    return;
  }
  if (idleWorkers.has(scopeKey)) {
    evictIdleWorker(scopeKey);
  }
  while (idleWorkers.size >= SCRIPT_WORKER_POOL_MAX_IDLE) {
    const oldestKey = idleWorkers.keys().next().value;
    if (oldestKey === undefined) break;
    evictIdleWorker(oldestKey);
  }
  const onEvict = () => {
    evictIdleWorker(scopeKey, worker);
  };
  worker.child.once("close", onEvict);
  worker.child.once("error", onEvict);
  worker.child.stdout.once("data", onEvict);
  options.signal?.addEventListener("abort", onEvict, { once: true });
  worker.idleCleanup = () => {
    worker.child.off("close", onEvict);
    worker.child.off("error", onEvict);
    worker.child.stdout.off("data", onEvict);
    options.signal?.removeEventListener("abort", onEvict);
  };
  unrefChild(worker.child);
  worker.idleTimer = setTimeout(onEvict, options.idleTtlMs);
  worker.idleTimer.unref();
  idleWorkers.set(scopeKey, worker);
  ensureExitHook();
}

/** Immediately evict and terminate any idle warm script worker for a run scope. */
export function releasePaperclipScriptWorker(scopeKey: string): void {
  const normalized = scopeKey.trim();
  if (!normalized) return;
  evictIdleWorker(normalized);
}

/** Evict and terminate all idle warm script workers across all scopes. */
export function shutdownPaperclipScriptWorkers(): void {
  for (const key of [...idleWorkers.keys()]) {
    evictIdleWorker(key);
  }
}

/** Inspect current warm script worker pool state (diagnostics & tests). */
export function getPaperclipScriptWorkerPoolStats(): {
  idleCount: number;
  pidsByScope: Record<string, number>;
  totalSpawns: number;
  totalReuses: number;
  spawns: number;
  poolHits: number;
  poolMisses: number;
} {
  const pidsByScope: Record<string, number> = {};
  for (const [key, worker] of idleWorkers.entries()) {
    if (typeof worker.child.pid === "number") {
      pidsByScope[key] = worker.child.pid;
    }
  }
  return {
    idleCount: idleWorkers.size,
    pidsByScope,
    totalSpawns: workerPoolTotalSpawns,
    totalReuses: workerPoolTotalReuses,
    spawns: workerPoolTotalSpawns,
    poolHits: workerPoolTotalReuses,
    poolMisses: workerPoolTotalMisses,
  };
}
