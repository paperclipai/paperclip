import { afterEach, describe, expect, it, vi } from "vitest";
import { markOpenTransactions, openTransactionLeakWarnMs, type Db } from "./client.js";

/**
 * A minimal `Db` stand-in: `transaction(fn)` invokes `fn` with a fake runner
 * whose own `transaction` method recurses, so `bufferSavepointCallbacks`
 * wraps it exactly like a drizzle savepoint — without a real PostgreSQL
 * connection.
 */
function fakeDb(): { db: Db } {
  type FakeRunner = { transaction: (fn: (tx: unknown) => Promise<unknown>) => Promise<unknown> };
  const makeRunner = (): FakeRunner => ({
    transaction: (fn) => fn(makeRunner()),
  });
  const db = {
    transaction: (fn: (tx: unknown) => Promise<unknown>) => fn(makeRunner()),
  } as unknown as Db;
  return { db };
}

const warnSpy = () => vi.spyOn(console, "warn").mockImplementation(() => {});

describe("openTransactionLeakWarnMs", () => {
  it("warns before the effective idle-in-transaction cutoff so attribution reaches the logs", () => {
    // Upstream default cutoff (60s): warn at half, capped at 30s.
    expect(openTransactionLeakWarnMs(60_000)).toBe(30_000);
    // A raised cutoff must not delay attribution past 30s.
    expect(openTransactionLeakWarnMs(600_000)).toBe(30_000);
    // Cutoff unset or disabled: still warn at 30s.
    expect(openTransactionLeakWarnMs(undefined)).toBe(30_000);
    expect(openTransactionLeakWarnMs(0)).toBe(30_000);
    // A tighter cutoff halves, floored at 1s.
    expect(openTransactionLeakWarnMs(8_000)).toBe(4_000);
    expect(openTransactionLeakWarnMs(100)).toBe(1_000);
  });
});

describe("markOpenTransactions leak watch", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("warns once with the entry stack when a transaction stays open past the watch threshold", async () => {
    const warn = warnSpy();
    const { db } = fakeDb();
    markOpenTransactions(db, 50);
    vi.useFakeTimers();

    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const pending = db.transaction(async () => {
      await gate;
    });

    await vi.advanceTimersByTimeAsync(49);
    expect(warn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(warn).toHaveBeenCalledTimes(1);
    const message = warn.mock.calls[0]!.map(String).join(" ");
    expect(message).toMatch(/drizzle transaction still open after 0s/);
    // The entry stack must point at the call site, not db-internal frames.
    expect(message).toContain("open-transaction-leak-watch.test.ts");

    release();
    await pending;
    // Settled transactions clear their watch: no further warnings, no leaked timer.
    expect(vi.getTimerCount()).toBe(0);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("does not warn when the transaction settles before the threshold", async () => {
    const warn = warnSpy();
    const { db } = fakeDb();
    markOpenTransactions(db, 50);
    vi.useFakeTimers();

    await db.transaction(async () => {});
    await vi.advanceTimersByTimeAsync(1_000);

    expect(warn).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("wires nested savepoints through the same leak watch and cleans every watch up", async () => {
    const warn = warnSpy();
    const { db } = fakeDb();
    markOpenTransactions(db, 50);
    vi.useFakeTimers();

    type FakeRunner = { transaction: (fn: (tx: unknown) => Promise<unknown>) => Promise<unknown> };
    const order: string[] = [];
    await db.transaction(async (outer) => {
      await (outer as FakeRunner).transaction(async (savepoint) => {
        await (savepoint as FakeRunner).transaction(async () => { order.push("leaf"); });
        order.push("savepoint");
      });
      order.push("outer");
    });
    await vi.advanceTimersByTimeAsync(1_000);

    expect(order).toEqual(["leaf", "savepoint", "outer"]);
    expect(warn).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
