import { describe, expect, it } from "vitest";
import { SETTLE_CLOCK_STEP_MS, settleClock } from "./helpers/maintenance/settle-clock.js";

// A frozen maintenance server whose one idle hold is a 30s throttled worker:
// it releases only after 30 virtual seconds. A slow database keeps a query in
// flight whenever the harness looks, and each query finishes a moment later.
function throttledServer(options: { releaseAfterMs: number; busyReads: number }) {
  let now = 0, reads = 0, pending = 0, advances = 0, inFlightAdvances = 0;
  const server = {
    proxy: {
      get pending() {
        // The first reads after every advance see the woken worker's query.
        if (pending > 0 && ++reads > options.busyReads) { pending = 0; reads = 0; }
        return pending;
      },
    },
    async snapshot() { return { idle: { active: now >= options.releaseAfterMs ? 0 : 1 } }; },
    async advance(ms: number) {
      if (pending !== 0) inFlightAdvances++;
      now += ms; advances++; pending = 1; reads = 0;
    },
    async settled() {
      if (now < options.releaseAfterMs) throw new Error(`Maintenance did not settle at ${now}ms`);
      return { now };
    },
  };
  return { server, stats: () => ({ now, advances, inFlightAdvances }) };
}

describe("maintenance settleClock", () => {
  it("spends its whole virtual-time budget when queries are often in flight", async () => {
    const { server, stats } = throttledServer({ releaseAfterMs: 30 * SETTLE_CLOCK_STEP_MS, busyReads: 5 });
    await expect(settleClock(server, { pollMs: 1 })).resolves.toEqual({ now: 30_000 });
    expect(stats()).toEqual({ now: 30_000, advances: 30, inFlightAdvances: 0 });
  });

  it("names undrained queries instead of advancing the clock over them", async () => {
    const server = {
      proxy: { pending: 1 },
      snapshot: async () => ({ idle: { active: 1 } }),
      advance: async () => { throw new Error("advanced over an in-flight query"); },
      settled: async () => ({}),
    };
    await expect(settleClock(server, { pollMs: 1, queryDrainTimeoutMs: 20 }))
      .rejects.toThrow(/did not drain before the next clock advance/);
  });
});
