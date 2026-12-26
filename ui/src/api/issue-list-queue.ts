import { errorRetryAfterMs, errorStatus } from "./errors";

export const MAX_CONCURRENT_ISSUE_LIST_REQUESTS = 4;
const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 1_000;
const MAX_RATE_LIMIT_COOLDOWN_MS = 30_000;

interface QueuedTask {
  launch: () => void;
  cancel: () => void;
}

function createAbortError(): DOMException {
  return new DOMException("The operation was aborted.", "AbortError");
}

function clampCooldownMs(ms: number | null): number {
  if (ms === null) return DEFAULT_RATE_LIMIT_COOLDOWN_MS;
  return Math.min(Math.max(0, ms), MAX_RATE_LIMIT_COOLDOWN_MS);
}

export function createIssueListQueue(maxConcurrent = MAX_CONCURRENT_ISSUE_LIST_REQUESTS) {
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

  const enqueue = <T>(run: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
    if (signal?.aborted) {
      return Promise.reject(createAbortError());
    }

    return new Promise<T>((resolve, reject) => {
      let started = false;
      let settled = false;

      const cleanupAbort = () => {
        signal?.removeEventListener("abort", onAbort);
      };

      const cancel = () => {
        if (started || settled) return;
        settled = true;
        cleanupAbort();
        const index = pending.indexOf(task);
        if (index >= 0) pending.splice(index, 1);
        if (pending.length === 0) clearCooldownTimer();
        reject(createAbortError());
      };

      const onAbort = () => {
        cancel();
      };

      const launch = () => {
        if (settled) return;
        if (signal?.aborted) {
          cancel();
          return;
        }
        started = true;
        cleanupAbort();
        activeCount += 1;
        Promise.resolve()
          .then(run)
          .then(
            (value) => {
              settled = true;
              resolve(value);
            },
            (err) => {
              settled = true;
              if (errorStatus(err) === 429) {
                const delayMs = clampCooldownMs(errorRetryAfterMs(err));
                cooldownUntil = Math.max(cooldownUntil, Date.now() + delayMs);
              }
              reject(err);
            },
          )
          .finally(() => {
            activeCount = Math.max(0, activeCount - 1);
            drain();
          });
      };

      const task: QueuedTask = { launch, cancel };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });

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
