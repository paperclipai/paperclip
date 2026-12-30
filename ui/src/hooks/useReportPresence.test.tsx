// @vitest-environment jsdom
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PRESENCE_INTERVAL_MS, PRESENCE_RETRY_MS, useReportPresence } from "./useReportPresence";

const report = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("@/api/userPresence", () => ({ userPresenceApi: { report } }));

function Probe({ userId }: { userId: string | null }) {
  useReportPresence("company", userId);
  return null;
}

let root: Root;
const move = () => window.dispatchEvent(new Event("pointermove"));
beforeEach(() => {
  vi.useFakeTimers();
  report.mockClear();
  root = createRoot(document.createElement("div"));
});
afterEach(() => { flushSync(() => root.unmount()); vi.useRealTimers(); vi.restoreAllMocks(); });

it("reports use of the page at most once per interval, and never from a page in the background", () => {
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  flushSync(() => root.render(<Probe userId="person" />));
  move();
  expect(report).toHaveBeenCalledExactlyOnceWith("company");
  vi.advanceTimersByTime(PRESENCE_INTERVAL_MS);
  expect(report).toHaveBeenCalledOnce();
  focus.mockReturnValue(false);
  move();
  expect(report).toHaveBeenCalledOnce();
  focus.mockReturnValue(true);
  move();
  expect(report).toHaveBeenCalledTimes(2);
});

it("tries again soon after a failed report", async () => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  report.mockRejectedValueOnce(new Error("offline"));
  flushSync(() => root.render(<Probe userId="person" />));
  await vi.advanceTimersByTimeAsync(PRESENCE_RETRY_MS - 1);
  move();
  expect(report).toHaveBeenCalledOnce();
  expect(warn).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  move();
  expect(report).toHaveBeenCalledTimes(2);
});

it("waits until the person is known", () => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  flushSync(() => root.render(<Probe userId={null} />));
  move();
  expect(report).not.toHaveBeenCalled();
});
