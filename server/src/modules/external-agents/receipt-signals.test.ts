import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createReceiptSignals } from "./receipt-signals.js";

describe("local receipt signals", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("wakes every retry of the same receipt and leaves other receipts and brokers alone", async () => {
    const signals = createReceiptSignals();
    const first = signals.observe("a");
    const retry = signals.observe("a");
    const other = signals.observe("b");
    const remote = createReceiptSignals().observe("a");
    const resumed: number[] = [];
    const waiting = [first, retry, other, remote].map((observer, i) =>
      observer.wait(550).then(() => resumed.push(i)));
    signals.committed("a");
    await vi.advanceTimersByTimeAsync(0);
    expect(resumed).toEqual([0, 1]);
    expect(vi.getTimerCount()).toBe(2);
    await vi.advanceTimersByTimeAsync(550);
    await Promise.all(waiting);
    expect(resumed).toEqual([0, 1, 2, 3]);
    for (const observer of [first, retry, other, remote]) observer.close();
  });

  it("remembers a commit during a read, then resumes normal polling if the read is still pending", async () => {
    const signals = createReceiptSignals();
    const observer = signals.observe("a");
    signals.committed("a");
    await observer.wait(550);
    expect(vi.getTimerCount()).toBe(0);
    const waiting = observer.wait(550);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(550);
    await waiting;
    observer.close();
  });

  it("cleans up on exit without detaching a later caller", async () => {
    const signals = createReceiptSignals();
    const previous = signals.observe("a");
    const waiting = previous.wait(550);
    previous.close();
    await waiting;
    expect(vi.getTimerCount()).toBe(0);
    const current = signals.observe("a");
    previous.close();
    const retry = current.wait(550);
    signals.committed("a");
    await retry;
    expect(vi.getTimerCount()).toBe(0);
    current.close();
  });
});
