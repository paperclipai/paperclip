const DEFAULT_POLL_BACKOFF_STEPS_MS = [5, 10, 25, 50, 100] as const;

export interface PollBackoff {
  nextDelayMs(remainingMs?: number): number;
  reset(): void;
}

export function createPollBackoff(options?: {
  stepsMs?: readonly number[];
  maxDelayMs?: number;
}): PollBackoff {
  const steps = options?.stepsMs && options.stepsMs.length > 0
    ? options.stepsMs
    : DEFAULT_POLL_BACKOFF_STEPS_MS;
  const maxDelayMs = options?.maxDelayMs;
  let index = 0;
  return {
    nextDelayMs(remainingMs?: number): number {
      const step = steps[Math.min(index, steps.length - 1)]!;
      if (index < steps.length - 1) index += 1;
      let delay = maxDelayMs !== undefined ? Math.min(step, maxDelayMs) : step;
      if (remainingMs !== undefined && Number.isFinite(remainingMs)) {
        delay = Math.min(delay, Math.max(1, remainingMs));
      }
      return Math.max(1, Math.ceil(delay));
    },
    reset(): void {
      index = 0;
    },
  };
}

export async function waitPollDelay(
  delayMs: number,
  races: readonly Promise<unknown>[] = [],
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const sleep = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, Math.max(1, delayMs));
    timer.unref?.();
  });
  try {
    if (races.length === 0) {
      await sleep;
    } else {
      await Promise.race([sleep, ...races]);
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
