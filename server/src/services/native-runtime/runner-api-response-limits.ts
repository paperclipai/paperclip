export const RUNNER_API_RESPONSE_MAX_BYTES = 1024 * 1024 * 1024;
export const RUNNER_API_RESPONSE_RUN_MAX_BYTES = 4 * RUNNER_API_RESPONSE_MAX_BYTES;
export const RUNNER_API_RESPONSE_DEADLINE_MS = 10 * 60_000;
export function runnerApiCompanyCaptureMaxBytes(): number {
  const configured = Number(process.env.PAPERCLIP_RUNNER_API_COMPANY_CAPTURE_MAX_BYTES);
  return Number.isSafeInteger(configured) && configured >= RUNNER_API_RESPONSE_MAX_BYTES
    ? configured : 20 * RUNNER_API_RESPONSE_MAX_BYTES;
}

/** Cleanup failure must keep the durable reservation for possible orphan bytes. */
export class RunnerApiResponseCleanupError extends Error {
  constructor(cause: unknown) { super("Failed to remove captured API response", { cause }); }
}

export class RunnerApiResponseLimitError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

export const RUNNER_API_CAPTURE_BUSY = "api_response_capture_busy";
export const RUNNER_API_CAPTURE_WAIT_MS = 2_000;
export const RUNNER_API_CAPTURE_RETRY_AFTER_SECONDS = "2";

const PROCESS_CAPTURE_SLOTS = 4;
const COMPANY_CAPTURE_SLOTS = 2;
const PROCESS_CAPTURE_WAITERS = 8;
const COMPANY_CAPTURE_WAITERS = 2;

function captureBusy() {
  return new RunnerApiResponseLimitError(RUNNER_API_CAPTURE_BUSY, "Large API response capture is busy. Wait for another capture to finish before retrying a read.");
}

// Hold a slot until the temporary file is removed, including storage upload.
// These limits are per server process; the run byte budget is database-backed.
const activeByCompany = new Map<string, number>();
const waiters = new Set<{ companyId: string; admit: () => boolean }>();
let active = 0;
function tryAcquireSlot(companyId: string): (() => void) | undefined {
  const companyActive = activeByCompany.get(companyId) ?? 0;
  if (active >= PROCESS_CAPTURE_SLOTS || companyActive >= COMPANY_CAPTURE_SLOTS) return;
  active++;
  activeByCompany.set(companyId, companyActive + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    active--;
    const remaining = activeByCompany.get(companyId)! - 1;
    if (remaining) activeByCompany.set(companyId, remaining);
    else activeByCompany.delete(companyId);
    // Hand the released capacity to the oldest eligible read. A company at
    // its own limit must not hold up reads from other companies.
    for (const waiter of waiters) {
      if (waiter.admit()) break;
    }
  };
}

export function acquireRunnerApiResponseSlot(companyId: string): () => void {
  const release = tryAcquireSlot(companyId);
  if (!release) throw captureBusy();
  return release;
}

export async function waitForRunnerApiResponseSlot(companyId: string, signal: AbortSignal): Promise<() => void> {
  signal.throwIfAborted();
  const release = tryAcquireSlot(companyId);
  if (release) return release;
  if (waiters.size >= PROCESS_CAPTURE_WAITERS
    || [...waiters].filter(waiter => waiter.companyId === companyId).length >= COMPANY_CAPTURE_WAITERS) throw captureBusy();

  // A waiting response retains a stream and its buffered prefix. Bound both the
  // number of such responses and how long they can wait, without retry polling.
  const expiresAt = performance.now() + RUNNER_API_CAPTURE_WAIT_MS;
  return new Promise((resolve, reject) => {
    const finish = () => {
      waiters.delete(waiter);
      clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
    };
    const abort = () => { finish(); reject(signal.reason); };
    const expire = () => { finish(); reject(captureBusy()); };
    const waiter = {
      companyId,
      admit: () => {
        if (performance.now() >= expiresAt) { expire(); return false; }
        const release = tryAcquireSlot(companyId);
        if (!release) return false;
        finish();
        resolve(release);
        return true;
      },
    };
    const timeout = setTimeout(expire, RUNNER_API_CAPTURE_WAIT_MS);
    waiters.add(waiter);
    signal.addEventListener("abort", abort, { once: true });
  });
}

export class RunnerApiCaptureReservationReclaimedError extends Error {
  constructor() { super("The saved API response expired before it could be stored. Run the read again."); }
}
