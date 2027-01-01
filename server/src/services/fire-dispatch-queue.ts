import { logger } from "../middleware/logger.js";

export const FIRE_DISPATCH_CONCURRENCY = 2;
const FIRE_DISPATCH_RETRY_DELAYS_MS_DEFAULT = [1_000, 5_000, 25_000];

export function fireDispatchQueueDepthFromEnv(): number {
  const parsed = Number(process.env.PAPERCLIP_FIRE_DISPATCH_QUEUE_DEPTH);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 200;
}

export function fireDispatchInlineFromEnv(): boolean {
  const raw = process.env.PAPERCLIP_FIRE_DISPATCH_INLINE;
  return raw === "1" || raw === "true";
}

const PG_DATA_EXCEPTION_PREFIX = "22";
const MAX_CAUSE_DEPTH = 4;

function hasPostgresDataExceptionCode(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current && typeof current === "object"; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && code.startsWith(PG_DATA_EXCEPTION_PREFIX)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

export function isDeterministicDispatchFailure(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === "number" && status >= 400 && status < 500 && status !== 429) return true;
  return hasPostgresDataExceptionCode(error);
}

export function fireDispatchRetryDelaysMs(): number[] {
  const raw = process.env.PAPERCLIP_FIRE_DISPATCH_RETRY_DELAYS_MS;
  if (!raw) return FIRE_DISPATCH_RETRY_DELAYS_MS_DEFAULT;
  const parsed = raw.split(",").map((part) => Number(part.trim())).filter((n) => Number.isFinite(n) && n >= 0);
  return parsed.length ? parsed : FIRE_DISPATCH_RETRY_DELAYS_MS_DEFAULT;
}

export interface FireDispatchTask {
  run: () => Promise<unknown>;
  onFailure?: (error: unknown) => Promise<void>;
}

export interface FireDispatchQueue {
  enqueue: (task: FireDispatchTask) => Promise<void> | null;
  pendingCount: () => number;
  activeCount: () => number;
  shutdown: (timeoutMs?: number) => Promise<void>;
}

interface QueuedTask {
  run: () => Promise<unknown>;
  onFailure?: (error: unknown) => Promise<void>;
}

export function createFireDispatchQueue(options?: {
  depthLimit?: number;
  concurrency?: number;
}): FireDispatchQueue {
  const depthLimit = options?.depthLimit ?? fireDispatchQueueDepthFromEnv();
  const concurrency = options?.concurrency ?? FIRE_DISPATCH_CONCURRENCY;
  const queue: {
    pending: QueuedTask[];
    active: number;
    activeTasks: Set<Promise<void>>;
    shuttingDown: boolean;
  } = { pending: [], active: 0, activeTasks: new Set(), shuttingDown: false };

  async function recordFailure(task: QueuedTask, error: unknown) {
    try {
      await task.onFailure?.(error);
    } catch (markerError) {
      logger.error({ err: markerError }, "fire — dispatch failure marker could not be recorded");
    }
  }

  function runTask(task: QueuedTask) {
    queue.active += 1;
    const work = (async () => {
      try {
        await task.run();
      } catch (error) {
        await recordFailure(task, error);
        logger.error({ err: error }, "fire — accepted webhook dispatch failed permanently after retries");
      } finally {
        queue.active -= 1;
        const next = queue.pending.shift();
        if (next) runTask(next);
      }
    })();
    queue.activeTasks.add(work);
    void work.finally(() => {
      queue.activeTasks.delete(work);
    });
  }

  function runInline(task: QueuedTask): Promise<void> {
    return (async () => {
      try {
        await task.run();
      } catch (error) {
        await recordFailure(task, error);
      }
    })();
  }

  return {
    enqueue(task) {
      if (queue.shuttingDown || queue.pending.length + queue.active >= depthLimit) {
        logger.warn(
          queue.shuttingDown
            ? "fire — dispatch queue shutting down; running accepted delivery inline"
            : "fire — dispatch queue full; degrading to inline synchronous dispatch",
        );
        return runInline(task);
      }
      queue.pending.push(task);
      while (queue.active < concurrency && queue.pending.length > 0) {
        runTask(queue.pending.shift()!);
      }
      return null;
    },
    pendingCount: () => queue.pending.length,
    activeCount: () => queue.active,
    shutdown(timeoutMs = 5_000): Promise<void> {
      queue.shuttingDown = true;
      const abandoned = queue.pending.splice(0);
      for (const task of abandoned) {
        const reason = new Error("fire dispatch cancelled: server shutdown before dispatch");
        (reason as { dispatchAttempts?: number }).dispatchAttempts = 0;
        void recordFailure(task, reason);
      }
      const active = [...queue.activeTasks];
      if (active.length === 0) return Promise.resolve();
      let timer: ReturnType<typeof setTimeout> | undefined;
      return Promise.race([
        Promise.allSettled(active).then(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          timer.unref?.();
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });
    },
  };
}
