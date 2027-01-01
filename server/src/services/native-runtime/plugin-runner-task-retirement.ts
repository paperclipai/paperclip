import { setTimeout as delay } from "node:timers/promises";
import { environmentTaskResultSchema, type PluginEnvironmentTaskResult } from "@paperclipai/plugin-sdk";

const DEFAULT_RETIRE_STATUS_POLL_BACKOFF_MS = [50, 100, 200, 350, 500] as const;
const DEFAULT_RETIRE_STOP_TIMEOUT_MS = 15_000;
const SAME_TASK_RETIREMENT_OPERATIONS = new Set<string>(["stop", "status", "read_state", "credentials", "complete"]);

export type PluginRunnerTaskTransport = (
  operation: unknown,
  options?: { expectedTaskId?: string },
) => Promise<unknown>;

export function createSameTaskRetirementTransport(taskId: string) {
  let activeTransport: PluginRunnerTaskTransport | null = null;
  return {
    resolve(operationKind: string, defaultTask: PluginRunnerTaskTransport): PluginRunnerTaskTransport {
      return activeTransport !== null && SAME_TASK_RETIREMENT_OPERATIONS.has(operationKind)
        ? activeTransport
        : defaultTask;
    },
    async runWith<T>(
      retirementTask: { taskId: string; task: PluginRunnerTaskTransport },
      work: () => Promise<T>,
    ): Promise<T> {
      if (retirementTask.taskId !== taskId) {
        throw new Error("Plugin Runner physical task mismatch for retirement transport");
      }
      const previous = activeTransport;
      activeTransport = retirementTask.task;
      try {
        return await work();
      } finally {
        activeTransport = previous;
      }
    },
  };
}

/**
 * Stops a resumed or exited plugin task, polls `status` with bounded backoff
 * until `executionStopped === true` is confirmed, and sends `complete`.
 * Returns `false` when cancelled via `signal` or `shouldContinue`.
 */
export async function retireResumedPluginRunnerTask(
  task: (operation: unknown, options?: { expectedTaskId?: string }) => Promise<unknown>,
  options?: {
    expectedTaskId?: string;
    requireRetainedSession?: boolean;
    onStoppedState?: (state: Extract<PluginEnvironmentTaskResult, { kind: "status" }>) => void;
    shouldContinue?: () => boolean;
    signal?: AbortSignal;
    pollMs?: number;
    stopTimeoutMs?: number;
  },
): Promise<boolean> {
  const shouldContinue = () =>
    !options?.signal?.aborted && (options?.shouldContinue ? options.shouldContinue() : true);
  if (!shouldContinue()) return false;
  const taskOptions = options?.expectedTaskId ? { expectedTaskId: options.expectedTaskId } : undefined;
  await task({ kind: "stop" }, taskOptions);
  if (!shouldContinue()) return false;
  const deadline = Date.now() + (options?.stopTimeoutMs ?? DEFAULT_RETIRE_STOP_TIMEOUT_MS);
  let observedStatus = false;
  let stoppedState: Extract<PluginEnvironmentTaskResult, { kind: "status" }> | undefined;
  for (let attempt = 0; shouldContinue(); attempt += 1) {
    try {
      const parsed = environmentTaskResultSchema.safeParse(await task({ kind: "status" }, taskOptions));
      if (parsed.success && parsed.data.kind === "status") {
        observedStatus = true;
        if (parsed.data.executionStopped === true) {
          stoppedState = parsed.data;
          break;
        }
      }
    } catch {
      /* Transient status read errors do not prove stop failed before deadline. */
    }
    const remainingMs = deadline - Date.now();
    if (!shouldContinue() || remainingMs <= 0) break;
    const backoffMs =
      options?.pollMs ??
      DEFAULT_RETIRE_STATUS_POLL_BACKOFF_MS[Math.min(attempt, DEFAULT_RETIRE_STATUS_POLL_BACKOFF_MS.length - 1)]!;
    await delay(Math.min(backoffMs, remainingMs), undefined, { signal: options?.signal }).catch(() => undefined);
  }
  if (!shouldContinue()) return false;
  if (!stoppedState) {
    throw new Error(
      observedStatus
        ? "Plugin Runner termination is unconfirmed; reconcile the saved task"
        : "Plugin Runner status unavailable; reconcile the saved task",
    );
  }
  options?.onStoppedState?.(stoppedState);
  if (options?.requireRetainedSession && stoppedState.sessionStateAvailable === false) {
    throw new Error("Plugin Runner retained session state is unavailable after stop");
  }
  await task({ kind: "complete" }, taskOptions);
  return true;
}
