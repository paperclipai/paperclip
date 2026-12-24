import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createGrokIntakeOfferWait } from "./grok-intake-offer-wait.js";

const issueId = "task";
function startupRun(phase: string | null = "observed") {
  return { status: "running", issueId, phase, startedAt: new Date() };
}

describe("Grok intake offer wait", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("keeps queued admission within the short grace", () => {
    const nextWait = createGrokIntakeOfferWait(issueId, performance.now());
    for (const delay of [100, 200, 400, 800]) {
      expect(nextWait("queued", undefined)).toBe(delay);
      vi.advanceTimersByTime(delay);
    }
    expect(nextWait("queued", undefined)).toBe(0);
  });

  it.each([null, "observed", "provider_running"])("rechecks startup and stops at the run deadline in phase %s", phase => {
    const run = { ...startupRun(phase), startedAt: new Date(Date.now() - 3_000) };
    const nextWait = createGrokIntakeOfferWait(issueId, performance.now());
    expect(nextWait("running", run)).toBe(3_000);
    vi.advanceTimersByTime(11_750);
    expect(nextWait("running", run)).toBe(250);
    vi.advanceTimersByTime(250);
    expect(nextWait("running", run)).toBe(0);
  });

  it("keeps the same request deadline when queued work starts", () => {
    const requestStartedAt = performance.now();
    vi.advanceTimersByTime(14_000);
    const nextWait = createGrokIntakeOfferWait(issueId, requestStartedAt);
    expect(nextWait("queued", undefined)).toBe(100);
    vi.advanceTimersByTime(100);
    const run = startupRun();
    expect(nextWait("running", run)).toBe(900);
    vi.advanceTimersByTime(900);
    expect(nextWait("running", run)).toBe(0);
  });

  it("returns immediately for a stopping run, a different task, and deferred admission", () => {
    const nextWait = createGrokIntakeOfferWait(issueId, performance.now());
    expect(nextWait("running", startupRun("turn_stopping"))).toBe(0);
    expect(nextWait("running", { ...startupRun(), issueId: "another-task" })).toBe(0);
    expect(nextWait("deferred_issue_execution", undefined)).toBe(0);
  });
});
