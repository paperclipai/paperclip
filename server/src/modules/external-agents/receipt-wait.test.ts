import { describe, expect, it } from "vitest";
import { receiptWaitPolicy, RECEIPT_RECOVERY_INTERVAL_MS } from "./receipt-wait.js";

describe("external agent receipt waits", () => {
  const dotReply = { provider: "openai_dot", controller: "remote", waitForDotReply: true } as const;

  it.each(["accept", "tool", "finish"] as const)("waits through remote recovery for Dot %s", action => {
    const wait = receiptWaitPolicy({ ...dotReply, action });
    expect(wait.windowMs).toBe(RECEIPT_RECOVERY_INTERVAL_MS + 500);
    expect(wait).toMatchObject({ windowMs: 2_500, finalRead: true, observeSignals: false, stopOnDisconnect: false });
    expect([0, 1, 2, 3, 4].map(i => wait.intervalMs(0, i))).toEqual([50, 100, 200, 250, 250]);
  });

  it("reserves connected waits for eligible Dot and Grok operations", () => {
    const local = { ...dotReply, controller: "connected", action: "finish" } as const;
    const wait = receiptWaitPolicy(local);
    const connected = { windowMs: 12_000, finalRead: true, observeSignals: true, stopOnDisconnect: true };
    expect(wait).toMatchObject(connected);
    expect([399, 400].map(ms => wait.intervalMs(ms, 0))).toEqual([50, 550]);
    const grok = { provider: "grok_bot", controller: "connected" } as const;
    for (const action of ["accept", "tool"] as const) {
      expect(receiptWaitPolicy({ ...grok, action })).toMatchObject(connected);
    }
    expect(receiptWaitPolicy({ ...grok, action: "finish", deadline: 100 })).toMatchObject(connected);
    for (const input of [
      { ...grok, action: "finish" }, { ...grok, action: "progress" },
      { ...grok, controller: "remote", action: "accept" },
      { ...local, controller: "disconnected" }, { ...local, waitForDotReply: false },
      { ...dotReply, action: "tool", waitForDotReply: false }, { ...local, provider: "claude_duet" },
    ] as const) {
      const standard = receiptWaitPolicy(input);
      expect(standard).toMatchObject({ windowMs: 1_500, observeSignals: false, finalRead: false, stopOnDisconnect: false });
      expect(standard.intervalMs(1_000, 10)).toBe(50);
    }
  });

  it("preserves local signals and remote backoff for Muse", () => {
    const muse = { provider: "muse", action: "accept" } as const;
    const local = receiptWaitPolicy({ ...muse, controller: "disconnected" });
    expect(local).toMatchObject({ windowMs: 1_500, observeSignals: true, stopOnDisconnect: false, finalRead: false });
    expect(local.intervalMs(0, 0)).toBe(250);
    const remote = receiptWaitPolicy({ ...muse, controller: "remote" });
    expect(remote).toMatchObject({ windowMs: 2_500, observeSignals: false, finalRead: false });
    expect(remote.intervalMs(0, 0)).toBe(50);
    expect(remote.intervalMs(800, 4)).toBe(250);
  });
});
