import { logger } from "../middleware/logger.js";

// Bounded in-process FIFO used to dispatch accepted public webhook fires after
// the HTTP response has been sent. The fire route classifies the delivery
// (committing the receipt) and answers 202 before dispatching; dispatch runs
// through this queue so a transaction abort can never silently lose an
// accepted delivery. Exhausted deliveries are recorded by the task's
// `onFailure` callback. Queue overflow degrades to inline synchronous
// dispatch — the pre-queue behavior — instead of dropping the delivery.
// Process restart loses queued-but-undispatched deliveries; that window is
// bounded by the queue depth and accepted by design.
//
// Note for operators: a failure recorded by `onFailure` emits an activity-log
// action that must never itself satisfy routine activity gates, or repeated
// dispatch failures could refire routines in a loop. Deployment configs that
// use deny-by-default activity gating should exempt the failure action.

export const FIRE_DISPATCH_CONCURRENCY = 2;
export const FIRE_DISPATCH_MAX_ATTEMPTS = 4;
const FIRE_DISPATCH_RETRY_DELAYS_MS_DEFAULT = [1_000, 5_000, 25_000];

export function fireDispatchQueueDepthFromEnv(): number {
  const parsed = Number(process.env.PAPERCLIP_FIRE_DISPATCH_QUEUE_DEPTH);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 200;
}

/**
 * Kill-switch: when PAPERCLIP_FIRE_DISPATCH_INLINE is "1"/"true", accepted
 * fire dispatch runs inline — the fire response is only sent after dispatch
 * completes (pre-respond-early behavior). Operational rollback lever and
 * used by end-to-end tests that assert post-dispatch state. Re-read per call.
 */
export function fireDispatchInlineFromEnv(): boolean {
  const raw = process.env.PAPERCLIP_FIRE_DISPATCH_INLINE;
  return raw === "1" || raw === "true";
}

/**
 * Deterministic dispatch failures cannot succeed on retry: an HttpError in
 * the 4xx client-error class (except 429, which is transient by definition)
 * returns the same answer for every attempt — e.g. the 409 "Webhook replay
 * detected" conflict raised by dispatchRoutineRun for a replayed signed
 * delivery. Retrying those only pins a queue slot for the full backoff
 * (1s+5s+25s); the worker skips the backoff and records the failure marker
 * immediately instead.
 */
export function isDeterministicDispatchFailure(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" && status >= 400 && status < 500 && status !== 429;
}

/** Retry delays for accepted-fire dispatch, re-read per task (test-friendly). */
export function fireDispatchRetryDelaysMs(): number[] {
  const raw = process.env.PAPERCLIP_FIRE_DISPATCH_RETRY_DELAYS_MS;
  if (!raw) return FIRE_DISPATCH_RETRY_DELAYS_MS_DEFAULT;
  const parsed = raw.split(",").map((part) => Number(part.trim())).filter((n) => Number.isFinite(n) && n >= 0);
  return parsed.length ? parsed : FIRE_DISPATCH_RETRY_DELAYS_MS_DEFAULT;
}

export interface FireDispatchTask {
  /** One full dispatch attempt cycle, including its own retry policy. */
  run: () => Promise<unknown>;
  /** Called once after `run` fails for good. Must never throw. */
  onFailure?: (error: unknown) => Promise<void>;
}

export interface FireDispatchQueue {
  /**
   * Queue the task for asynchronous execution. Returns `null` when the task
   * was queued; on queue overflow returns a promise for inline synchronous
   * execution (lossless fallback) that the caller should await.
   */
  enqueue: (task: FireDispatchTask) => Promise<void> | null;
  pendingCount: () => number;
  activeCount: () => number;
}

interface QueuedTask {
  run: () => Promise<unknown>;
  onFailure?: (error: unknown) => Promise<void>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function createFireDispatchQueue(options?: {
  depthLimit?: number;
  concurrency?: number;
}): FireDispatchQueue {
  const depthLimit = options?.depthLimit ?? fireDispatchQueueDepthFromEnv();
  const concurrency = options?.concurrency ?? FIRE_DISPATCH_CONCURRENCY;
  const queue: { pending: QueuedTask[]; active: number } = { pending: [], active: 0 };

  function runTask(task: QueuedTask) {
    queue.active += 1;
    void (async () => {
      try {
        await task.run();
      } catch (error) {
        // Fail-securely: the worker never throws. An exhausted delivery is
        // recorded by `task.onFailure` and journaled; the process keeps
        // serving. An unrecordable failure marker is logged as a last resort.
        try {
          await task.onFailure?.(error);
        } catch (markerError) {
          logger.error({ err: markerError }, "fire — dispatch failure marker could not be recorded");
        }
        logger.error({ err: error }, "fire — accepted webhook dispatch failed permanently after retries");
      } finally {
        queue.active -= 1;
        const next = queue.pending.shift();
        if (next) runTask(next);
      }
    })();
  }

  return {
    enqueue(task) {
      if (queue.pending.length + queue.active >= depthLimit) {
        logger.warn("fire — dispatch queue full; degrading to inline synchronous dispatch");
        return (async () => {
          try {
            await task.run();
          } catch (error) {
            try {
              await task.onFailure?.(error);
            } catch (markerError) {
              logger.error({ err: markerError }, "fire — dispatch failure marker could not be recorded");
            }
          }
        })();
      }
      queue.pending.push(task);
      while (queue.active < concurrency && queue.pending.length > 0) {
        runTask(queue.pending.shift()!);
      }
      return null;
    },
    pendingCount: () => queue.pending.length,
    activeCount: () => queue.active,
  };
}
