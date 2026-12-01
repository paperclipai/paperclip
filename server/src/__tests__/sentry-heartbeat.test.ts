import { describe, expect, it } from "vitest";
import { beatOnce, heartbeatSchedule, startServerHeartbeat } from "../sentry-heartbeat.js";

type Sent = { slug: string; status: string; intervalMinutes: number };

function recorder() {
  const sent: Sent[] = [];
  return {
    sent,
    send: (slug: string, status: string, schedule: { intervalMinutes: number }) => { sent.push({ slug, status, intervalMinutes: schedule.intervalMinutes }); },
  };
}

describe("server heartbeat", () => {
  it("reports ok when the database answers", async () => {
    const r = recorder();
    await expect(beatOnce({ ping: async () => 1, send: r.send })).resolves.toBe("ok");
    expect(r.sent).toEqual([{ slug: "paperclip-server-heartbeat", status: "ok", intervalMinutes: 5 }]);
  });

  it("reports error when the ping fails or hangs, and never throws", async () => {
    const r = recorder();
    await expect(beatOnce({ ping: async () => { throw new Error("down"); }, send: r.send })).resolves.toBe("error");
    await expect(beatOnce({ ping: () => new Promise(() => {}), pingTimeoutMs: 5, send: r.send })).resolves.toBe("error");
    await expect(beatOnce({ ping: async () => 1, send: () => { throw new Error("sentry broke"); } })).resolves.toBe("ok");
    expect(r.sent.map(s => s.status)).toEqual(["error", "error"]);
  });

  it("does nothing when Sentry is off", () => {
    const r = recorder();
    let timers = 0;
    const stop = startServerHeartbeat({ ping: async () => 1, send: r.send, enabled: () => false, setTimer: () => { timers += 1; return {}; } });
    stop();
    expect(r.sent).toEqual([]);
    expect(timers).toBe(0);
  });

  it("beats at once, then once per interval, until stopped", async () => {
    const r = recorder();
    const pending: Array<() => void> = [];
    const stop = startServerHeartbeat({ ping: async () => 1, send: r.send, enabled: () => true, intervalMs: 60_000,
      setTimer: (fn) => { pending.push(fn); return {}; }, clearTimer: () => {} });
    await new Promise(resolve => setImmediate(resolve));
    expect(r.sent).toHaveLength(1);
    pending.shift()!();
    await new Promise(resolve => setImmediate(resolve));
    expect(r.sent).toHaveLength(2);
    stop();
    pending.shift()?.();
    await new Promise(resolve => setImmediate(resolve));
    expect(r.sent).toHaveLength(2);
  });

  it("gives Sentry a margin at least as long as the interval", () => {
    expect(heartbeatSchedule(5 * 60_000)).toEqual({ intervalMinutes: 5, checkinMarginMinutes: 5, maxRuntimeMinutes: 5 });
    expect(heartbeatSchedule(10_000)).toEqual({ intervalMinutes: 1, checkinMarginMinutes: 2, maxRuntimeMinutes: 2 });
  });
});
