import { describe, expect, it, vi } from "vitest";
import { conflict, HttpError, tooManyRequests } from "../errors.js";
import { createFireDispatchQueue, isDeterministicDispatchFailure } from "./fire-dispatch-queue.js";

function waitForIdle(q: ReturnType<typeof createFireDispatchQueue>) {
  return vi.waitFor(() => expect(q.pendingCount()).toBe(0));
}

describe("fire dispatch queue", () => {
  it("runs queued tasks FIFO with the given concurrency", async () => {
    const started: number[] = [];
    const finished: number[] = [];
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const q = createFireDispatchQueue({ depthLimit: 10, concurrency: 2 });

    expect(q.enqueue({ run: async () => { started.push(1); await gate; finished.push(1); } })).toBeNull();
    expect(q.enqueue({ run: async () => { started.push(2); await gate; finished.push(2); } })).toBeNull();
    expect(q.enqueue({ run: async () => { started.push(3); finished.push(3); } })).toBeNull();

    await vi.waitFor(() => expect(q.activeCount()).toBe(2));
    expect(started).toEqual([1, 2]);
    release!();
    await waitForIdle(q);
    expect(q.activeCount()).toBe(0);
    expect(finished).toEqual([1, 2, 3]);
    expect(started).toEqual([1, 2, 3]);
  });

  it("returns an inline fallback promise on overflow instead of dropping the delivery", async () => {
    const ran: string[] = [];
    const q = createFireDispatchQueue({ depthLimit: 1, concurrency: 1 });
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => { release = resolve; });

    expect(q.enqueue({ run: async () => { await gate; ran.push("queued"); } })).toBeNull();
    const inline = q.enqueue({ run: async () => { ran.push("inline"); } });
    expect(inline).toBeInstanceOf(Promise);
    expect(ran).toEqual(["inline"]);
    release!();
    await inline!;
    await waitForIdle(q);
    expect(ran).toEqual(["inline", "queued"]);
  });

  it("records exhausted deliveries via onFailure and keeps the worker alive", async () => {
    const q = createFireDispatchQueue({ depthLimit: 10, concurrency: 1 });
    const onFailure = vi.fn().mockResolvedValue(undefined);
    expect(q.enqueue({ run: async () => { throw new Error("dispatch exploded"); }, onFailure })).toBeNull();
    await q.enqueue({ run: async () => undefined });
    await vi.waitFor(() => expect(onFailure).toHaveBeenCalledTimes(1));
    await waitForIdle(q);
    expect(q.activeCount()).toBe(0);
  });

  it("contains an onFailure rejection without losing the worker", async () => {
    const q = createFireDispatchQueue({ depthLimit: 10, concurrency: 1 });
    const onFailure = vi.fn().mockRejectedValue(new Error("marker write failed"));
    expect(q.enqueue({ run: async () => { throw new Error("dispatch exploded"); }, onFailure })).toBeNull();
    await q.enqueue({ run: async () => undefined });
    await vi.waitFor(() => expect(onFailure).toHaveBeenCalledTimes(1));
    await waitForIdle(q);
    expect(q.activeCount()).toBe(0);
  });

  it("records failures on the inline overflow path too", async () => {
    const q = createFireDispatchQueue({ depthLimit: 0, concurrency: 1 });
    const onFailure = vi.fn().mockResolvedValue(undefined);
    const inline = q.enqueue({ run: async () => { throw new Error("dispatch exploded"); }, onFailure });
    await inline!;
    expect(onFailure).toHaveBeenCalledTimes(1);
  });
});

describe("isDeterministicDispatchFailure", () => {
  it("classifies 4xx client errors as deterministic (no retry)", () => {
    expect(isDeterministicDispatchFailure(conflict("Webhook replay detected"))).toBe(true);
    expect(isDeterministicDispatchFailure(new HttpError(400, "bad dispatch input"))).toBe(true);
    expect(isDeterministicDispatchFailure(new HttpError(422, "unprocessable dispatch"))).toBe(true);
  });

  it("keeps 429 and 5xx as transient (retry with backoff)", () => {
    expect(isDeterministicDispatchFailure(tooManyRequests("slow down"))).toBe(false);
    expect(isDeterministicDispatchFailure(new HttpError(500, "db lock timeout"))).toBe(false);
    expect(isDeterministicDispatchFailure(new HttpError(503, "upstream unavailable"))).toBe(false);
  });

  it("treats plain errors and non-HttpError shapes as transient", () => {
    expect(isDeterministicDispatchFailure(new Error("connection reset"))).toBe(false);
    expect(isDeterministicDispatchFailure({ status: "409" })).toBe(false);
    expect(isDeterministicDispatchFailure(null)).toBe(false);
    expect(isDeterministicDispatchFailure(undefined)).toBe(false);
  });
});
