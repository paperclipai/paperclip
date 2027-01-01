import { afterEach, expect, it, vi } from "vitest";
import { waitForWarmAttachmentReadiness } from "./warm-attachment-readiness.js";
import { createStateChangeWaiterSet, waitForRunnerCommand } from "./runnerd-codex-transport.js";

afterEach(() => vi.useRealTimers());

it("preserves the command journal while a remote provider takes a minute to settle", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  let commands = 12;
  const snapshot = vi.fn(async () => {
    if (++commands >= 500) throw new Error("Durable PRP command journal bound exceeded.");
    return { warmAttachReady: Date.now() >= 60_000, warmAttachBlockers: Date.now() >= 60_000 ? [] : ["pending_messages"] };
  });
  const result = waitForWarmAttachmentReadiness({ graceMs: 120_000, waitForConnection: async () => {}, snapshot })
    .then(() => "ready", error => String(error));
  await vi.advanceTimersByTimeAsync(120_000);
  expect(await result).toBe("ready");
  expect(commands).toBeLessThan(200);
});

it("keeps the fast path and requires two consecutive ready snapshots", async () => {
  vi.useFakeTimers();
  const sequence = [true, false, true, true];
  const snapshot = vi.fn(async () => ({ warmAttachReady: sequence.shift(), warmAttachBlockers: [] }));
  const waiting = waitForWarmAttachmentReadiness({ graceMs: 5_000, waitForConnection: async () => {}, snapshot });
  await vi.advanceTimersByTimeAsync(200);
  await waiting;
  expect(snapshot).toHaveBeenCalledTimes(4);
});

it("fails closed with the actual blocker when quiescence never arrives", async () => {
  vi.useFakeTimers();
  const snapshot = vi.fn(async () => ({ warmAttachReady: false, warmAttachBlockers: ["pending_runtime_requests"] }));
  const result = waitForWarmAttachmentReadiness({ graceMs: 120_000, waitForConnection: async () => {}, snapshot })
    .then(() => "unexpected-ready", error => String(error));
  await vi.advanceTimersByTimeAsync(122_000);
  expect(await result).toContain('native_runner_warm_attachment_not_quiescent: ["pending_runtime_requests"]');
  expect(snapshot.mock.calls.length).toBeLessThan(200);
});

it("does not reset the probe budget when readiness alternates", async () => {
  vi.useFakeTimers();
  let calls = 0;
  const snapshot = vi.fn(async () => ({ warmAttachReady: ++calls % 2 === 0, warmAttachBlockers: ["pending_events"] }));
  const result = waitForWarmAttachmentReadiness({ graceMs: 120_000, waitForConnection: async () => {}, snapshot })
    .then(() => "unexpected-ready", error => String(error));
  await vi.advanceTimersByTimeAsync(122_000);
  expect(await result).toContain("native_runner_warm_attachment_not_quiescent");
  expect(calls).toBeLessThan(350);
});

it("confirms readiness near the deadline after one unsettled observation", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  let recoveredProbes = 0;
  const result = waitForWarmAttachmentReadiness({
    graceMs: 5_000,
    waitForConnection: async () => {},
    snapshot: async () => ({
      warmAttachReady: Date.now() >= 4_400 && ++recoveredProbes !== 2,
      warmAttachBlockers: [],
    }),
  }).then(() => "ready", error => String(error));
  await vi.advanceTimersByTimeAsync(5_000);
  expect(await result).toBe("ready");
});

it.each([[true, "ready", 2], [false, "native_runner_warm_attachment_not_quiescent", 2]] as const)(
  "confirms a slow ready probe once after the deadline: %s", async (stillReady, outcome, calls) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const snapshot = vi.fn(async (_deadline: number) => {
      const first = snapshot.mock.calls.length === 1;
      await new Promise(resolve => setTimeout(resolve, first ? 5_000 : 1_000));
      return { warmAttachReady: first || stillReady, warmAttachBlockers: [] };
    });
    const result = waitForWarmAttachmentReadiness({ graceMs: 5_000, confirmationGraceMs: 2_000,
      waitForConnection: async () => {}, snapshot }).then(() => "ready", error => String(error));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await result).toContain(outcome);
    expect(snapshot).toHaveBeenCalledTimes(calls);
    expect(snapshot.mock.calls[1]?.[0]).toBeGreaterThan(5_000);
  });

it("wakes waitForRunnerCommand before the 10ms timer expires on state change or transport failure and cleans up timed-out waiters", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const waiters = createStateChangeWaiterSet();

  // State change wakes waitForRunnerCommand at t=0 without advancing timers.
  let status: "pending" | "completed" = "pending";
  const completed = waitForRunnerCommand({
    type: "session.snapshot",
    deadline: 5_000,
    abortOnClose: false,
    isClosed: () => false,
    throwIfFailed: () => {},
    command: () => ({ status }),
    runnerHasExited: async () => false,
    failureCode: () => "provider_transport_failed",
    waitStep: (maxMs) => waiters.wait(maxMs),
  });
  await Promise.resolve();
  await Promise.resolve();
  expect(waiters.size).toBe(1);
  status = "completed";
  waiters.notify();
  await completed;
  expect(Date.now()).toBe(0);
  expect(waiters.size).toBe(0);

  // Transport failure also wakes waitForRunnerCommand immediately at t=0.
  let transportError: Error | null = null;
  const failed = waitForRunnerCommand({
    type: "run.attach",
    deadline: 5_000,
    abortOnClose: false,
    isClosed: () => false,
    throwIfFailed: () => { if (transportError) throw transportError; },
    command: () => ({ status: "pending" }),
    runnerHasExited: async () => false,
    failureCode: () => "provider_transport_failed",
    waitStep: (maxMs) => waiters.wait(maxMs),
  });
  await Promise.resolve();
  await Promise.resolve();
  expect(waiters.size).toBe(1);
  transportError = new Error("transport_failed_immediately");
  waiters.notify();
  await expect(failed).rejects.toThrow("transport_failed_immediately");
  expect(Date.now()).toBe(0);
  expect(waiters.size).toBe(0);

  // Timed-out waiter removes itself cleanly from the set.
  const timedOut = waiters.wait(10);
  expect(waiters.size).toBe(1);
  await vi.advanceTimersByTimeAsync(10);
  await timedOut;
  expect(waiters.size).toBe(0);
});
