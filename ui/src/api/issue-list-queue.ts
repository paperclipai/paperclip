import { ApiError } from "./api-error";
import { errorCopy, errorRetryAfterMs, errorStatus } from "./errors";

export const MAX_CONCURRENT_ISSUE_LIST_REQUESTS = 4;
export const ISSUE_LIST_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 1_000;

interface QueuedTask {
  launch: () => void;
  cancel: () => void;
}

export interface IssueListEnqueueOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

function createAbortError(): DOMException {
  return new DOMException("The operation was aborted.", "AbortError");
}

function createTimeoutError(): ApiError {
  return new ApiError(errorCopy("TIMEOUT").body, 408, { error: "TIMEOUT" });
}

function cooldownDelayMs(ms: number | null): number {
  if (ms === null) return DEFAULT_RATE_LIMIT_COOLDOWN_MS;
  return Math.max(0, ms);
}

export function createIssueListQueue(
  maxConcurrent = MAX_CONCURRENT_ISSUE_LIST_REQUESTS,
  defaultTimeoutMs = ISSUE_LIST_REQUEST_TIMEOUT_MS,
) {
  let activeCount = 0;
  let cooldownUntil = 0;
  let cooldownTimer: ReturnType<typeof setTimeout> | null = null;
  const pending: QueuedTask[] = [];

  const clearCooldownTimer = () => {
    if (cooldownTimer !== null) {
      clearTimeout(cooldownTimer);
      cooldownTimer = null;
    }
  };

  const drain = () => {
    if (pending.length === 0) {
      clearCooldownTimer();
      return;
    }
    const now = Date.now();
    if (cooldownUntil > now) {
      if (cooldownTimer === null) {
        cooldownTimer = setTimeout(() => {
          cooldownTimer = null;
          drain();
        }, cooldownUntil - now);
      }
      return;
    }
    while (activeCount < maxConcurrent && pending.length > 0) {
      const next = pending.shift()!;
      next.launch();
    }
  };

  const enqueue = <T>(
    run: (signal: AbortSignal) => Promise<T>,
    options?: IssueListEnqueueOptions,
  ): Promise<T> => {
    const signal = options?.signal;
    if (signal?.aborted) {
      return Promise.reject(createAbortError());
    }

    return new Promise<T>((resolve, reject) => {
      let started = false;
      let settled = false;
      let slotReleased = false;
      let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
      const activeController = new AbortController();

      const cleanupQueuedAbort = () => {
        signal?.removeEventListener("abort", onQueuedAbort);
      };

      const cleanupActive = () => {
        if (timeoutTimer !== null) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        signal?.removeEventListener("abort", onActiveAbort);
      };

      const releaseSlot = () => {
        if (slotReleased) return;
        slotReleased = true;
        activeCount = Math.max(0, activeCount - 1);
        drain();
      };

      const cancel = () => {
        if (started || settled) return;
        settled = true;
        cleanupQueuedAbort();
        const index = pending.indexOf(task);
        if (index >= 0) pending.splice(index, 1);
        if (pending.length === 0) clearCooldownTimer();
        reject(createAbortError());
      };

      const onQueuedAbort = () => {
        cancel();
      };

      const onActiveAbort = () => {
        activeController.abort();
        if (settled) return;
        settled = true;
        cleanupActive();
        releaseSlot();
        reject(createAbortError());
      };

      const launch = () => {
        if (settled) return;
        if (signal?.aborted) {
          cancel();
          return;
        }
        started = true;
        cleanupQueuedAbort();
        activeCount += 1;

        if (signal) {
          signal.addEventListener("abort", onActiveAbort, { once: true });
        }

        const timeoutMs = options?.timeoutMs ?? defaultTimeoutMs;
        if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
          timeoutTimer = setTimeout(() => {
            activeController.abort();
            if (settled) return;
            settled = true;
            cleanupActive();
            releaseSlot();
            reject(createTimeoutError());
          }, timeoutMs);
        }

        Promise.resolve()
          .then(() => run(activeController.signal))
          .then(
            (value) => {
              if (settled) return;
              settled = true;
              cleanupActive();
              releaseSlot();
              resolve(value);
            },
            (err) => {
              if (settled) return;
              settled = true;
              cleanupActive();
              if (errorStatus(err) === 429) {
                const delayMs = cooldownDelayMs(errorRetryAfterMs(err));
                cooldownUntil = Math.max(cooldownUntil, Date.now() + delayMs);
              }
              releaseSlot();
              reject(err);
            },
          );
      };

      const task: QueuedTask = { launch, cancel };
      if (signal) signal.addEventListener("abort", onQueuedAbort, { once: true });

      if (activeCount < maxConcurrent && cooldownUntil <= Date.now() && pending.length === 0) {
        launch();
        return;
      }

      pending.push(task);
      drain();
    });
  };

  return { enqueue };
}

export const issueListRequestQueue = createIssueListQueue();
