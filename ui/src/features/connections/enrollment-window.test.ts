import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { settleEnrollmentWindow } from "./enrollment-window";

const appOrigin = "https://paperclip.example";

function fakeWindow(origin: string | null) {
  const state = { origin, closed: false };
  const popup = {
    get closed() { return state.closed; },
    close: vi.fn(() => { state.closed = true; }),
    get location() {
      if (state.origin === null) throw new DOMException("Blocked a frame with another origin", "SecurityError");
      return { origin: state.origin };
    },
  };
  return { popup: popup as unknown as Window, state };
}

describe("settleEnrollmentWindow", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("closes a window that came back to this app", () => {
    const { popup } = fakeWindow(appOrigin);
    settleEnrollmentWindow(popup, appOrigin);
    expect(popup.close).toHaveBeenCalledTimes(1);
  });

  it("leaves a window on the provider's page open", () => {
    const { popup } = fakeWindow(null);
    settleEnrollmentWindow(popup, appOrigin, { intervalMs: 500, timeoutMs: 10_000 });
    vi.advanceTimersByTime(20_000);
    expect(popup.close).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("closes a window that returns to this app while it is watched", () => {
    const { popup, state } = fakeWindow(null);
    settleEnrollmentWindow(popup, appOrigin, { intervalMs: 500, timeoutMs: 10_000 });
    vi.advanceTimersByTime(1_000);
    state.origin = appOrigin;
    vi.advanceTimersByTime(500);
    expect(popup.close).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops watching on request, and ignores a missing or closed window", () => {
    const { popup, state } = fakeWindow(null);
    const stop = settleEnrollmentWindow(popup, appOrigin);
    stop();
    state.origin = appOrigin;
    vi.advanceTimersByTime(20_000);
    expect(popup.close).not.toHaveBeenCalled();
    expect(() => settleEnrollmentWindow(null, appOrigin)()).not.toThrow();
    const closed = fakeWindow(appOrigin);
    closed.state.closed = true;
    settleEnrollmentWindow(closed.popup, appOrigin);
    expect(closed.popup.close).not.toHaveBeenCalled();
  });
});
