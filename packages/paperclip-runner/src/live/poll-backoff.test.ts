import { describe, expect, it, vi } from "vitest";
import { createPollBackoff, waitPollDelay } from "./poll-backoff.js";

describe("createPollBackoff", () => {
  it("progresses exponentially through default steps and caps at maxDelayMs", () => {
    const backoff = createPollBackoff();
    expect([
      backoff.nextDelayMs(),
      backoff.nextDelayMs(),
      backoff.nextDelayMs(),
      backoff.nextDelayMs(),
      backoff.nextDelayMs(),
      backoff.nextDelayMs(),
    ]).toEqual([5, 10, 25, 50, 100, 100]);

    backoff.reset();
    expect(backoff.nextDelayMs()).toBe(5);

    const capped = createPollBackoff({ maxDelayMs: 25 });
    expect([
      capped.nextDelayMs(),
      capped.nextDelayMs(),
      capped.nextDelayMs(),
      capped.nextDelayMs(),
    ]).toEqual([5, 10, 25, 25]);

    const resumeSteps = createPollBackoff({ stepsMs: [5, 10, 25, 50, 100, 250] });
    expect([
      resumeSteps.nextDelayMs(),
      resumeSteps.nextDelayMs(),
      resumeSteps.nextDelayMs(),
      resumeSteps.nextDelayMs(),
      resumeSteps.nextDelayMs(),
      resumeSteps.nextDelayMs(),
      resumeSteps.nextDelayMs(),
    ]).toEqual([5, 10, 25, 50, 100, 250, 250]);
  });

  it("clamps delays to remaining deadline without returning less than 1ms", () => {
    const backoff = createPollBackoff({ maxDelayMs: 100 });
    expect(backoff.nextDelayMs(3)).toBe(3);
    expect(backoff.nextDelayMs(0)).toBe(1);
    expect(backoff.nextDelayMs(-50)).toBe(1);
    expect(backoff.nextDelayMs(12.2)).toBe(13);
  });
});

describe("waitPollDelay", () => {
  it("clears the timer immediately when a raced promise settles first", async () => {
    vi.useFakeTimers();
    try {
      let rejectRace!: (error: Error) => void;
      const race = new Promise<never>((_resolve, reject) => {
        rejectRace = reject;
      });
      const pending = waitPollDelay(250, [race]);
      expect(vi.getTimerCount()).toBe(1);
      rejectRace(new Error("aborted"));
      await expect(pending).rejects.toThrow("aborted");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("notices readiness on the first 5ms backoff step instead of waiting 250ms", async () => {
    vi.useFakeTimers();
    try {
      let ready = false;
      let polls = 0;
      const readyTimer = setTimeout(() => {
        ready = true;
      }, 2);
      const backoff = createPollBackoff({ stepsMs: [5, 10, 25, 50, 100, 250] });
      let completed = false;
      const loop = (async () => {
        while (!ready) {
          polls += 1;
          await waitPollDelay(backoff.nextDelayMs(1_000));
        }
        completed = true;
      })();

      await vi.advanceTimersByTimeAsync(4);
      expect(ready).toBe(true);
      expect(completed).toBe(false);
      expect(polls).toBe(1);

      await vi.advanceTimersByTimeAsync(1);
      await loop;
      expect(completed).toBe(true);
      expect(polls).toBe(1);
      clearTimeout(readyTimer);
    } finally {
      vi.useRealTimers();
    }
  });
});
