import { describe, expect, it } from "vitest";
import { chatUpdateTiming, nextCheckInAt, type ChatNews, type ChatPace } from "./chat-update-timing.js";

const now = new Date("2026-01-05T12:00:00.000Z");
const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
const inMinutes = (minutes: number) => ago(-minutes);
const news = (overrides: Partial<ChatNews> = {}): ChatNews => ({ outcome: "done", since: now, askedIn: "older", heldFor: null, ...overrides });
const pace = (overrides: Partial<ChatPace> = {}): ChatPace => ({
  lastMessage: { id: "latest", at: ago(20), repliedAt: ago(19) }, lastActiveAt: ago(1), otherRunning: [], ...overrides,
});
const running = [{ askedIn: "older" }];

describe("chat update timing", () => {
  it("reports at once when nothing else runs", () => {
    expect(chatUpdateTiming([news()], pace(), now)).toEqual({ speak: true });
  });

  it("combines results while other work runs, for ten minutes at most", () => {
    expect(chatUpdateTiming([news({ since: ago(4) }), news()], pace({ otherRunning: running }), now))
      .toEqual({ speak: false, heldFor: "other_work", until: inMinutes(6) });
    expect(chatUpdateTiming([news({ since: ago(10) }), news()], pace({ otherRunning: running }), now)).toEqual({ speak: true });
  });

  it.each(["blocked", "in_review", "stopped"] as const)("does not combine %s, because it needs the person", outcome => {
    expect(chatUpdateTiming([news({ outcome })], pace({ otherRunning: running }), now)).toEqual({ speak: true });
  });

  it("waits for a quiet minute after the message and after its reply", () => {
    expect(chatUpdateTiming([news()], pace({ lastMessage: { id: "latest", at: ago(0.5), repliedAt: null } }), now))
      .toEqual({ speak: false, heldFor: "conversation", until: inMinutes(0.5) });
    expect(chatUpdateTiming([news({ outcome: "blocked" })], pace({ lastMessage: { id: "latest", at: ago(5), repliedAt: ago(0.25) } }), now))
      .toEqual({ speak: false, heldFor: "conversation", until: inMinutes(0.75) });
  });

  it("does not let a long conversation postpone news forever", () => {
    expect(chatUpdateTiming([news({ since: ago(10) })], pace({ lastMessage: { id: "latest", at: ago(0.1), repliedAt: null } }), now))
      .toEqual({ speak: true });
  });

  it("gives the answer to the latest message at once, unless parts of it still run", () => {
    const latest = { id: "latest", at: ago(0.5), repliedAt: ago(0.4) };
    expect(chatUpdateTiming([news({ askedIn: "latest" })], pace({ lastMessage: latest, otherRunning: running }), now)).toEqual({ speak: true });
    expect(chatUpdateTiming([news({ askedIn: "latest" })], pace({ otherRunning: [{ askedIn: "latest" }] }), now))
      .toMatchObject({ speak: false, heldFor: "other_work" });
  });

  it("saves everything while the person is away and work still runs", () => {
    const away = pace({ lastActiveAt: ago(31), lastMessage: { id: "latest", at: ago(45), repliedAt: ago(44) }, otherRunning: running });
    expect(chatUpdateTiming([news({ since: ago(25) }), news({ outcome: "blocked" })], away, now)).toMatchObject({ speak: false, heldFor: "away" });
    expect(chatUpdateTiming([news({ since: ago(25) })], { ...away, otherRunning: [] }, now)).toEqual({ speak: true });
  });

  it("gives the catch-up when the person returns, but not in the middle of their conversation", () => {
    const saved = [news({ since: ago(1), heldFor: "away" }), news()];
    expect(chatUpdateTiming(saved, pace({ otherRunning: running }), now)).toEqual({ speak: true });
    const wrote = pace({ lastMessage: { id: "latest", at: ago(0.5), repliedAt: null }, otherRunning: running });
    expect(chatUpdateTiming(saved, wrote, now)).toEqual({ speak: false, heldFor: "away", until: inMinutes(0.5) });
  });

  it("counts a message as activity and never guesses that someone is away", () => {
    const wrote = pace({ lastActiveAt: ago(90), otherRunning: running });
    expect(chatUpdateTiming([news()], wrote, now)).toMatchObject({ heldFor: "other_work" });
    const unknown = pace({ lastActiveAt: null, lastMessage: { id: "latest", at: ago(600), repliedAt: null }, otherRunning: running });
    expect(chatUpdateTiming([news()], unknown, now)).toMatchObject({ heldFor: "other_work" });
  });

  it("checks in after 30 minutes, then waits twice as long each time", () => {
    const start = ago(0);
    const first = nextCheckInAt(start, start), second = nextCheckInAt(first, start), third = nextCheckInAt(second, start);
    expect([first, second, third]).toEqual([inMinutes(30), inMinutes(60), inMinutes(120)]);
  });
});
