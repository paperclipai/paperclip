import os from "node:os";
import { Worker } from "node:worker_threads";
import type { AgentAvatarRequest } from "./agent-avatars.js";

type Job = {
  key?: string;
  priority: AgentAvatarRenderPriority;
  request: AgentAvatarRequest;
  resolve: (png: Buffer) => void;
  reject: (error: Error) => void;
};

export type AgentAvatarRenderPriority = "high" | "low";

export interface AgentAvatarRenderOptions {
  priority?: AgentAvatarRenderPriority;
  key?: string;
}

export const DEFAULT_AGENT_AVATAR_WORKER_IDLE_MS = 15 * 60_000;
export const DEFAULT_AGENT_AVATAR_POOL_CONCURRENCY = Math.min(4, Math.max(2, os.availableParallelism()));

export interface AgentAvatarPoolOptions {
  concurrency?: number;
  maxQueue?: number;
  idleTimeoutMs?: number;
  prewarmOnCreate?: boolean;
}

const bundledWorkerChunk = () => import("./agent-avatar-worker.js");

export function shouldUseTsxWorkerBootstrap(options: {
  isTypeScriptSource: boolean;
  hasTypeScriptDependencies?: boolean;
  execArgv?: readonly string[];
}): boolean {
  if (!options.isTypeScriptSource && !options.hasTypeScriptDependencies) return false;
  const execArgv = options.execArgv ?? process.execArgv;
  return !execArgv.some((arg) => arg.includes("tsx"));
}

function resolveWorkerTarget(): { url: URL; isTypeScriptSource: boolean; hasTypeScriptDependencies: boolean } {
  const isTypeScriptSource = new URL(import.meta.url).pathname.endsWith(".ts");
  if (isTypeScriptSource) {
    return {
      url: new URL("./agent-avatar-worker.ts", import.meta.url),
      isTypeScriptSource: true,
      hasTypeScriptDependencies: true,
    };
  }
  const chunkMatch = /\bimport\(\s*(["'])([^"']+)\1\s*\)/.exec(String(bundledWorkerChunk));
  const chunkSpecifier = chunkMatch?.[2];
  if (chunkSpecifier?.endsWith(".mjs")) {
    return {
      url: new URL(import.meta.resolve(chunkSpecifier)),
      isTypeScriptSource: false,
      hasTypeScriptDependencies: false,
    };
  }
  let hasTypeScriptDependencies = false;
  try {
    hasTypeScriptDependencies = new URL(import.meta.resolve("@paperclipai/shared")).pathname.endsWith(".ts");
  } catch {
    hasTypeScriptDependencies = false;
  }
  return {
    url: new URL("./agent-avatar-worker.js", import.meta.url),
    isTypeScriptSource: false,
    hasTypeScriptDependencies,
  };
}

let cachedWorkerTarget: ReturnType<typeof resolveWorkerTarget> | undefined;

/** Lazy, bounded workers isolate geometry/rasterization from the API event loop. */
export function createAgentAvatarPool(
  concurrencyOrOptions: number | AgentAvatarPoolOptions = {},
) {
  const options =
    typeof concurrencyOrOptions === "number"
      ? { concurrency: concurrencyOrOptions }
      : concurrencyOrOptions;
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? DEFAULT_AGENT_AVATAR_POOL_CONCURRENCY));
  const lowConcurrencyCap = Math.max(1, concurrency - 1);
  const maxQueue = options.maxQueue ?? 64;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_AGENT_AVATAR_WORKER_IDLE_MS;
  const highQueue: Job[] = [];
  const lowQueue: Job[] = [];
  let active = 0;
  let activeHigh = 0;
  const idle: Worker[] = [];
  const timers = new Map<Worker, ReturnType<typeof setTimeout>>();
  const workers = new Set<Worker>();
  let closed = false;
  function spawn() {
    const target = (cachedWorkerTarget ??= resolveWorkerTarget());
    const worker = shouldUseTsxWorkerBootstrap(target)
      ? new Worker(`import(${JSON.stringify(import.meta.resolve('tsx/esm/api'))}).then(({tsImport}) => tsImport(${JSON.stringify(target.url.href)}, ${JSON.stringify(import.meta.url)}));`, { eval: true })
      : new Worker(target.url);
    workers.add(worker);
    // Idle worker failures must not become uncaught events or leave dead slots.
    worker.on("error", () => {});
    worker.on("exit", () => {
      const index = idle.indexOf(worker);
      if (index >= 0) idle.splice(index, 1);
      clearTimeout(timers.get(worker)); timers.delete(worker); workers.delete(worker);
    });
    return worker;
  }
  function parkIdle(worker: Worker) {
    worker.unref(); idle.push(worker);
    const timer = setTimeout(() => {
      const index = idle.indexOf(worker);
      if (index >= 0) idle.splice(index, 1);
      timers.delete(worker); workers.delete(worker); void worker.terminate();
    }, Math.max(1, idleTimeoutMs));
    timer.unref(); timers.set(worker, timer);
  }
  function prewarm(count = 1): boolean {
    const targetCount = Math.min(concurrency, Math.max(0, Math.floor(count)));
    if (closed || targetCount <= 0 || workers.size >= targetCount) return false;
    let spawned = false;
    while (workers.size < targetCount) {
      let worker: Worker;
      try { worker = spawn(); }
      catch { break; }
      parkIdle(worker);
      spawned = true;
    }
    return spawned;
  }
  function drain() {
    while (
      !closed
      && active < concurrency
      && (highQueue.length > 0 || (activeHigh === 0 && active < lowConcurrencyCap && lowQueue.length > 0))
    ) {
      const job = highQueue.shift() ?? lowQueue.shift()!;
      let worker: Worker;
      try { worker = idle.pop() ?? spawn(); }
      catch (error) { job.reject(error instanceof Error ? error : new Error(String(error))); continue; }
      clearTimeout(timers.get(worker)); timers.delete(worker);
      worker.ref(); active++;
      if (job.priority === "high") activeHigh++;
      let finished = false;
      const timeout = setTimeout(() => finish(new Error("Avatar rendering timed out")), 15_000);
      const onError = (error: Error) => finish(error);
      const onExit = () => finish(new Error("Avatar worker exited"));
      const onMessage = (result: { png?: Uint8Array; error?: string }) => {
        finish(result.png ? undefined : new Error(result.error ?? "Avatar rendering failed"), result.png);
      };
      function finish(error?: Error, png?: Uint8Array) {
        if (finished) return;
        finished = true; clearTimeout(timeout); active--;
        if (job.priority === "high") activeHigh--;
        worker.off("message", onMessage); worker.off("error", onError); worker.off("exit", onExit);
        if (error || closed) {
          workers.delete(worker); void worker.terminate();
          job.reject(error ?? new Error("Avatar pool closed"));
        } else {
          job.resolve(Buffer.from(png!));
          parkIdle(worker);
        }
        drain();
      }
      worker.once("message", onMessage); worker.once("error", onError); worker.once("exit", onExit);
      try { worker.postMessage(job.request); } catch (error) { finish(error instanceof Error ? error : new Error(String(error))); }
    }
  }
  async function close() {
    closed = true;
    for (const job of highQueue.splice(0)) job.reject(new Error("Avatar pool closed"));
    for (const job of lowQueue.splice(0)) job.reject(new Error("Avatar pool closed"));
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    idle.length = 0;
    const toTerminate = [...workers];
    workers.clear();
    await Promise.all(toTerminate.map(worker => worker.terminate()));
  }
  if (options?.prewarmOnCreate) {
    prewarm();
  }
  return {
    render(request: AgentAvatarRequest, renderOptions?: AgentAvatarRenderOptions): Promise<Buffer> {
      const priority = renderOptions?.priority ?? "high";
      if (closed) return Promise.reject(new Error("Avatar renderer is busy"));
      const totalQueued = highQueue.length + lowQueue.length;
      if (priority === "low") {
        if (totalQueued >= maxQueue) return Promise.reject(new Error("Avatar renderer is busy"));
      } else if (totalQueued >= maxQueue) {
        if (lowQueue.length > 0) {
          lowQueue.pop()!.reject(new Error("Avatar renderer is busy"));
        } else {
          return Promise.reject(new Error("Avatar renderer is busy"));
        }
      }
      return new Promise((resolve, reject) => {
        const job: Job = { key: renderOptions?.key, priority, request, resolve, reject };
        if (priority === "low") lowQueue.push(job);
        else highQueue.push(job);
        drain();
      });
    },
    promote(key: string): boolean {
      if (closed) return false;
      const index = lowQueue.findIndex((job) => job.key === key);
      if (index < 0) return false;
      const [job] = lowQueue.splice(index, 1);
      job!.priority = "high";
      highQueue.push(job!);
      drain();
      return true;
    },
    prewarm,
    close,
    dispose: close,
    get concurrency() { return concurrency; },
    get workerCount() { return workers.size; },
    get idleCount() { return idle.length; },
  };
}
