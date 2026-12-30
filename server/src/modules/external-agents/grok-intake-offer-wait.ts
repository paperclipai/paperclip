import type { Db } from "@paperclipai/db";
import { createReceiptSignals } from "./receipt-signals.js";

const QUEUE_GRACE_MS = 1_500;
const STARTUP_WAIT_MS = 15_000;
const STARTUP_RECHECK_MS = 3_000;

const offerSignalsByDb = new WeakMap<Db, ReturnType<typeof createReceiptSignals>>();

export function grokIntakeOfferSignals(db: Db) {
  let signals = offerSignalsByDb.get(db);
  if (!signals) {
    signals = createReceiptSignals();
    offerSignalsByDb.set(db, signals);
  }
  return signals;
}

type StartupRun = {
  status: string;
  issueId: string | null;
  phase: string | null;
  startedAt: Date | null;
};

export function createGrokIntakeOfferWait(issueId: string, requestStartedAt: number) {
  const requestDeadline = requestStartedAt + STARTUP_WAIT_MS;
  const queueDeadline = performance.now() + QUEUE_GRACE_MS;
  let queueDelay = 100;

  return (admissionStatus: string | undefined, run: StartupRun | undefined) => {
    const now = performance.now();
    if (admissionStatus === "queued") {
      const delay = Math.min(queueDelay, queueDeadline - now, requestDeadline - now);
      queueDelay *= 2;
      return Math.max(0, Math.ceil(delay));
    }
    if (!run?.startedAt || run.status !== "running" || (run.issueId && run.issueId !== issueId)
      || (run.phase && run.phase !== "observed" && run.phase !== "provider_running")) return 0;
    const startupRemaining = run.startedAt.getTime() + STARTUP_WAIT_MS - Date.now();
    return Math.max(0, Math.ceil(Math.min(STARTUP_RECHECK_MS, startupRemaining, requestDeadline - now)));
  };
}
