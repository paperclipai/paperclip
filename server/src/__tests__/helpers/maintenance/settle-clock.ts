import { setTimeout as delay } from "node:timers/promises";

export type SettleClockServer<Settled> = {
  readonly proxy: { readonly pending: number };
  snapshot(): Promise<{ idle: { active: number } }>;
  advance(ms: number): Promise<unknown>;
  settled(quietMs?: number): Promise<Settled>;
};

export const SETTLE_CLOCK_STEPS = 60;
export const SETTLE_CLOCK_STEP_MS = 1_000;

/**
 * Advance a frozen maintenance clock one second at a time until background
 * work is idle, then wait for the normal quiet window.
 *
 * The budget is virtual time (60 one-second advances), not loop iterations.
 * The clock never moves while a query is in flight; an in-flight query only
 * delays the next advance. On a slow database the old loop skipped those
 * advances, so a throttled 30s worker could run out of virtual time even
 * though it would release its idle hold on schedule.
 */
export async function settleClock<Settled>(server: SettleClockServer<Settled>, options: {
  queryDrainTimeoutMs?: number;
  pollMs?: number;
} = {}): Promise<Settled> {
  const queryDrainTimeoutMs = options.queryDrainTimeoutMs ?? 30_000;
  const pollMs = options.pollMs ?? 50;
  const drainQueries = async () => {
    const deadline = performance.now() + queryDrainTimeoutMs;
    while (server.proxy.pending !== 0) {
      if (performance.now() >= deadline) {
        throw new Error(`Maintenance queries did not drain before the next clock advance: ${JSON.stringify({ pending: server.proxy.pending, queryDrainTimeoutMs })}`);
      }
      await delay(Math.min(pollMs, 25));
    }
  };
  for (let step = 0; step < SETTLE_CLOCK_STEPS; step++) {
    await drainQueries();
    if ((await server.snapshot()).idle.active === 0 && server.proxy.pending === 0) return server.settled(100);
    await drainQueries();
    await server.advance(SETTLE_CLOCK_STEP_MS);
    await delay(pollMs);
  }
  return server.settled();
}
