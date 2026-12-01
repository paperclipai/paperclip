// A liveness check-in for Sentry Cron Monitors.
//
// The server's background work runs on signals and deadlines, so a quiet
// server can go hours without a scheduled pass. A monitor fed by those passes
// would page on every quiet afternoon. This heartbeat runs on its own timer
// instead: every interval it pings the database and sends one check-in, ok
// when the ping answers and error when it does not. A missed check-in then
// means the process is down or its event loop is wedged, which is exactly the
// case nothing else reports.
//
// No-op unless Sentry is enabled (see `sentry.ts`): the timer never starts.

import { captureCheckIn, sentryEnabled, type SentryCheckInStatus, type SentryMonitorSchedule } from "./sentry.js";

export const SERVER_HEARTBEAT_MONITOR = "paperclip-server-heartbeat";
export const SERVER_HEARTBEAT_INTERVAL_MS = 5 * 60_000;

export interface ServerHeartbeatOptions {
  ping: () => Promise<unknown>;
  monitorSlug?: string;
  intervalMs?: number;
  pingTimeoutMs?: number;
  /** Test seams. */
  send?: (monitorSlug: string, status: SentryCheckInStatus, schedule: SentryMonitorSchedule, durationSeconds?: number) => void;
  enabled?: () => boolean;
  setTimer?: (fn: () => void, ms: number) => { unref?: () => void };
  clearTimer?: (timer: unknown) => void;
  now?: () => number;
}

export function heartbeatSchedule(intervalMs: number): SentryMonitorSchedule {
  const minutes = Math.max(1, Math.ceil(intervalMs / 60_000));
  return { intervalMinutes: minutes, checkinMarginMinutes: Math.max(2, minutes), maxRuntimeMinutes: Math.max(2, minutes) };
}

/** One heartbeat: ping, then report ok or error. Never throws. */
export async function beatOnce(options: ServerHeartbeatOptions): Promise<SentryCheckInStatus> {
  const send = options.send ?? captureCheckIn;
  const now = options.now ?? Date.now;
  const intervalMs = options.intervalMs ?? SERVER_HEARTBEAT_INTERVAL_MS;
  const timeoutMs = options.pingTimeoutMs ?? 15_000;
  const started = now();
  let status: SentryCheckInStatus = "ok";
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      options.ping(),
      new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error("heartbeat ping timed out")), timeoutMs); }),
    ]);
  } catch {
    status = "error";
  } finally {
    if (timeout) clearTimeout(timeout);
  }
  try {
    send(options.monitorSlug ?? SERVER_HEARTBEAT_MONITOR, status, heartbeatSchedule(intervalMs), (now() - started) / 1000);
  } catch {
    // Observability never changes control flow.
  }
  return status;
}

/** Start the heartbeat. Returns a stop function. */
export function startServerHeartbeat(options: ServerHeartbeatOptions): () => void {
  const enabled = options.enabled ?? sentryEnabled;
  if (!enabled()) return () => {};
  const intervalMs = options.intervalMs ?? SERVER_HEARTBEAT_INTERVAL_MS;
  const setTimer = options.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  let stopped = false;
  let timer: unknown = null;
  const tick = () => {
    if (stopped) return;
    void beatOnce(options).finally(() => {
      if (stopped) return;
      const next = setTimer(tick, intervalMs);
      next.unref?.();
      timer = next;
    });
  };
  tick();
  return () => {
    stopped = true;
    if (timer) clearTimer(timer);
  };
}
