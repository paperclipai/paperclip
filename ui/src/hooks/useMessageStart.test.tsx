// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { LiveRunForIssue } from "../api/heartbeats";
import { useSentWhileIdle, useStartedRuns } from "./useMessageStart";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
beforeEach(() => { root = createRoot(document.createElement("div")); });
afterEach(() => { act(() => root.unmount()); vi.useRealTimers(); });

it("remembers a started run after it leaves the live list, for its own task only", () => {
  let ids: string[] = [];
  function Probe({ issueId, runs }: { issueId: string; runs: LiveRunForIssue[] }) {
    ids = [...new Set(useStartedRuns(issueId, null, runs).map((run) => run.id))];
    return null;
  }
  const show = (issueId: string, runs: Array<Partial<LiveRunForIssue>>) =>
    act(() => root.render(<Probe issueId={issueId} runs={runs as LiveRunForIssue[]} />));
  show("task", [{ id: "waiting", status: "queued", startedAt: null }]);
  expect(ids).toEqual([]);
  show("task", [{ id: "first", status: "running", startedAt: "2026-01-01T00:00:00Z" }]);
  show("task", []);
  expect(ids).toEqual(["first"]);
  show("other", []);
  expect(ids).toEqual([]);
});

it("treats a message as just sent for a few seconds", () => {
  vi.useFakeTimers();
  let state!: ReturnType<typeof useSentWhileIdle>;
  function Probe() { state = useSentWhileIdle(); return null; }
  act(() => root.render(<Probe />));
  act(() => state[1]("message"));
  expect([...state[0]]).toEqual(["message"]);
  act(() => { vi.advanceTimersByTime(5_000); });
  expect([...state[0]]).toEqual([]);
});
