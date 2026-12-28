import { ToolGatewayHttpError } from "../tool-gateway.js";

const ASSIGNED_CATALOG_BUSY_BUDGET_MS = 10 * 60 * 1000;
const ASSIGNED_CATALOG_BUSY_MAX_BACKOFF_MS = 15 * 1000;

async function waitForAssignedCatalogRetry(delayMs: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function runAssignedCatalogAttempt<T>(input: {
  signal?: AbortSignal;
  listTools: (signal?: AbortSignal) => Promise<T>;
}, deadline: number, timeoutError: ToolGatewayHttpError): Promise<T> {
  const timeout = new AbortController();
  const signal = AbortSignal.any(input.signal ? [input.signal, timeout.signal] : [timeout.signal]);
  signal.throwIfAborted();
  let onAbort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  const timer = setTimeout(() => timeout.abort(timeoutError), Math.max(0, deadline - Date.now()));
  try {
    const listed = await Promise.race([input.listTools(signal), aborted]);
    if (Date.now() >= deadline) throw timeoutError;
    return listed;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

export async function listInitialAssignedCatalog<T>(input: {
  signal?: AbortSignal;
  listTools: (signal?: AbortSignal) => Promise<T>;
}): Promise<T> {
  const deadline = Date.now() + ASSIGNED_CATALOG_BUSY_BUDGET_MS;
  let backoffMs = 1000;
  let busyError: ToolGatewayHttpError | undefined;
  for (;;) {
    try {
      input.signal?.throwIfAborted();
      const remainingMs = deadline - Date.now();
      const timeoutError = busyError ?? new ToolGatewayHttpError(503, "Tool discovery is busy.", "tool_discovery_busy");
      if (remainingMs <= 0) throw timeoutError;
      return await runAssignedCatalogAttempt(input, deadline, timeoutError);
    } catch (error) {
      input.signal?.throwIfAborted();
      if (!(error instanceof ToolGatewayHttpError) || error.status !== 503 || error.reasonCode !== "tool_discovery_busy") throw error;
      busyError = error;
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) throw error;
      const delayMs = Math.min(remainingMs, Math.floor(backoffMs / 2 + Math.random() * (backoffMs / 2 + 1)));
      await waitForAssignedCatalogRetry(delayMs, input.signal);
      if (Date.now() >= deadline) throw error;
      backoffMs = Math.min(backoffMs * 2, ASSIGNED_CATALOG_BUSY_MAX_BACKOFF_MS);
    }
  }
}
