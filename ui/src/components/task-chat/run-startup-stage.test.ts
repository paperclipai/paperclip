// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { RUN_STARTUP_STAGES } from "@paperclipai/shared";
import {
  RUN_STARTUP_STAGE_LABELS,
  runStartupStageLabel,
  STARTUP_LABEL_MIN_HOLD_MS,
  STARTUP_LABEL_SHOW_DELAY_MS,
  startupLabelHoldMs,
  useHeldLabel,
} from "./run-startup-stage";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const unmounts: Array<() => void> = [];
afterEach(() => {
  for (const unmount of unmounts.splice(0)) unmount();
  vi.useRealTimers();
});

function renderHeldLabel(initial: string | null, immediateEnd = false) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const result = { current: null as string | null };
  let label = initial;
  let immediate = immediateEnd;
  function Harness() { result.current = useHeldLabel(label, { immediateEnd: immediate }); return null; }
  const rerender = (next: string | null, nextImmediate = immediate) => {
    label = next;
    immediate = nextImmediate;
    act(() => root.render(createElement(Harness)));
  };
  unmounts.push(() => { act(() => root.unmount()); host.remove(); });
  rerender(initial, immediateEnd);
  return { result, rerender };
}

it("names every startup stage and shows Resuming session instead of Starting agent when resuming", () => {
  for (const stage of RUN_STARTUP_STAGES) expect(RUN_STARTUP_STAGE_LABELS[stage]).toBeTruthy();
  expect(runStartupStageLabel("getting_ready", true)).toBe("Getting ready");
  expect(runStartupStageLabel("starting_environment")).toBe("Waking up");
  // An explicit plugin starting_environment report (e.g. a suspended machine genuinely waking) preserves Waking up.
  expect(runStartupStageLabel("starting_environment", true)).toBe("Waking up");
  expect(runStartupStageLabel("connecting_tools")).toBe("Connecting tools");
  expect(runStartupStageLabel("starting_agent")).toBe("Starting agent");
  expect(runStartupStageLabel("starting_agent", true)).toBe("Resuming session");
  expect(runStartupStageLabel("preparing_workspace", true)).toBe("Preparing workspace");
  expect(runStartupStageLabel(null)).toBeNull();
});

const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

it("holds each label for its reading time, at least five-sixths of a second", () => {
  expect(startupLabelHoldMs("Waking up")).toBe(STARTUP_LABEL_MIN_HOLD_MS);
  expect(startupLabelHoldMs("Starting agent")).toBe(STARTUP_LABEL_MIN_HOLD_MS);
  // 19 characters at 20 a second.
  expect(startupLabelHoldMs("Preparing workspace")).toBe(950);
  expect(startupLabelHoldMs(null)).toBe(0);
});

it("shows the current stage at once when the line first appears", () => {
  vi.useFakeTimers();
  const { result } = renderHeldLabel("Preparing workspace");
  expect(result.current).toBe("Preparing workspace");
});

it("shows a new stage once it has stayed current for the show delay", () => {
  vi.useFakeTimers();
  const { result, rerender } = renderHeldLabel("Getting ready");
  advance(startupLabelHoldMs("Getting ready"));
  rerender("Waking up");
  expect(result.current).toBe("Getting ready");
  advance(STARTUP_LABEL_SHOW_DELAY_MS - 1);
  expect(result.current).toBe("Getting ready");
  advance(1);
  expect(result.current).toBe("Waking up");
});

it("never shows a stage that ends within the show delay", () => {
  vi.useFakeTimers();
  const { result, rerender } = renderHeldLabel("Starting agent");
  advance(startupLabelHoldMs("Starting agent"));
  // A step a few milliseconds long, inside a longer one.
  rerender("Connecting tools");
  advance(5);
  rerender("Starting agent");
  advance(STARTUP_LABEL_SHOW_DELAY_MS * 4);
  expect(result.current).toBe("Starting agent");
  // A short step followed by another stage: only the stage that stays current shows.
  rerender("Restoring session");
  advance(STARTUP_LABEL_SHOW_DELAY_MS - 1);
  rerender("Preparing workspace");
  advance(STARTUP_LABEL_SHOW_DELAY_MS - 1);
  expect(result.current).toBe("Starting agent");
  advance(1);
  expect(result.current).toBe("Preparing workspace");
});

it("holds a fresh label for its reading time, then skips to the latest one", () => {
  vi.useFakeTimers();
  const { result, rerender } = renderHeldLabel("Getting ready");
  advance(100);
  rerender("Waking up");
  rerender("Preparing workspace");
  // The show delay has passed, but the shown label has not been up long enough to read.
  advance(STARTUP_LABEL_MIN_HOLD_MS - 101);
  expect(result.current).toBe("Getting ready");
  advance(1);
  expect(result.current).toBe("Preparing workspace");
});

it("holds a longer label for longer", () => {
  vi.useFakeTimers();
  const { result, rerender } = renderHeldLabel("Preparing workspace");
  rerender("Starting agent");
  advance(startupLabelHoldMs("Preparing workspace") - 1);
  expect(result.current).toBe("Preparing workspace");
  advance(1);
  expect(result.current).toBe("Starting agent");
});

it("ends startup without the show delay, once the last label has been up long enough to read", () => {
  vi.useFakeTimers();
  const settled = renderHeldLabel("Starting agent");
  advance(startupLabelHoldMs("Starting agent"));
  settled.rerender(null);
  expect(settled.result.current).toBeNull();

  const fresh = renderHeldLabel("Starting agent");
  fresh.rerender(null);
  expect(fresh.result.current).toBe("Starting agent");
  advance(startupLabelHoldMs("Starting agent") - 1);
  expect(fresh.result.current).toBe("Starting agent");
  advance(1);
  expect(fresh.result.current).toBeNull();
});

it("keeps the shown label when a change is undone", () => {
  vi.useFakeTimers();
  const { result, rerender } = renderHeldLabel("Getting ready");
  rerender("Waking up");
  rerender("Getting ready");
  advance(STARTUP_LABEL_MIN_HOLD_MS * 2);
  expect(result.current).toBe("Getting ready");
});

it("clears startup immediately without held subtitle lag on sub-second warm resumed turns", () => {
  vi.useFakeTimers();
  const { result, rerender } = renderHeldLabel("Getting ready", false);
  expect(result.current).toBe("Getting ready");

  // Claimed warm run arrives at t=120ms and submits turn at t=350ms (< 833ms hold).
  advance(120);
  rerender("Resuming session", true);
  expect(result.current).toBe("Getting ready");

  advance(230);
  rerender(null, true);
  expect(result.current).toBeNull();
});
