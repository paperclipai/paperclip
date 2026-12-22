import { describe, expect, it } from "vitest";
import { firstCommittedEventAfter } from "./runnerd-codex-transport.js";

function seededRandom(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

describe("firstCommittedEventAfter", () => {
  it("returns the same event as a linear find over sliding windows with evicted gaps", () => {
    const random = seededRandom(4096);
    for (let iteration = 0; iteration < 500; iteration += 1) {
      const events: { sourceSeq: number }[] = [];
      let seq = Math.floor(random() * 50);
      const length = Math.floor(random() * 300);
      for (let index = 0; index < length; index += 1) {
        seq += 1 + (random() < 0.1 ? Math.floor(random() * 5) : 0);
        events.push({ sourceSeq: seq });
      }
      for (let probe = -2; probe <= seq + 2; probe += 1 + Math.floor(random() * 3)) {
        expect(firstCommittedEventAfter(events, probe)).toBe(events.find((event) => event.sourceSeq > probe));
      }
    }
  });

  it("handles empty windows and cursors past the window", () => {
    expect(firstCommittedEventAfter([], 0)).toBeUndefined();
    const events = [{ sourceSeq: 5 }, { sourceSeq: 6 }];
    expect(firstCommittedEventAfter(events, 6)).toBeUndefined();
    expect(firstCommittedEventAfter(events, 4)).toBe(events[0]);
    expect(firstCommittedEventAfter(events, 5)).toBe(events[1]);
  });
});
