// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  readPageContentGates,
  resetPageContentGatesForTest,
} from "@/lib/browser-tracing/page-content-gates";
import { useScheduleIssueDetailContentPaint } from "@/lib/issue-detail-performance";
import {
  useIssueDetailNavigationPaint,
  useIssueDetailPageReadiness,
} from "./useIssueDetailReadiness";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let frameQueue: FrameRequestCallback[] = [];
let nextFrameId = 1;

function flushAnimationFrame(nowMs = performance.now()): void {
  const callbacks = frameQueue;
  frameQueue = [];
  for (const callback of callbacks) {
    callback(nowMs);
  }
}

function MountedTaskSwitchHarness({
  routeIssueId,
  threadIssueId,
  historyRevealed,
  fallbackReady = false,
  onReady,
}: {
  routeIssueId: string | undefined;
  threadIssueId: string | undefined;
  historyRevealed: boolean;
  fallbackReady?: boolean;
  onReady?: () => void;
}) {
  const { contentPaintedAt, navigationGeneration } = useIssueDetailNavigationPaint(routeIssueId);
  useIssueDetailPageReadiness({
    issueId: routeIssueId,
    contentPaintedAt,
    navigationGeneration,
    fallbackReady,
    onReady,
  });
  useScheduleIssueDetailContentPaint(Boolean(historyRevealed && threadIssueId));
  return <div data-painted={contentPaintedAt !== null ? "yes" : "no"} />;
}

describe("useIssueDetailNavigationPaint and useIssueDetailPageReadiness", () => {
  beforeEach(() => {
    resetPageContentGatesForTest();
    frameQueue = [];
    nextFrameId = 1;
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      frameQueue.push(cb);
      return nextFrameId++;
    });
    vi.stubGlobal("cancelAnimationFrame", () => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    resetPageContentGatesForTest();
  });

  it("resets and re-resolves page readiness when switching task A to B while mounted", () => {
    const onReady = vi.fn();
    const container = document.createElement("div");
    const root = createRoot(container);

    act(() => {
      root.render(
        <MountedTaskSwitchHarness
          routeIssueId="TASK-1"
          threadIssueId="uuid-1"
          historyRevealed={true}
          onReady={onReady}
        />,
      );
    });

    expect(readPageContentGates()).toMatchObject({ contentCount: 1, pendingContentCount: 1 });
    act(() => {
      flushAnimationFrame();
      flushAnimationFrame();
    });

    const afterA = readPageContentGates();
    expect(afterA).toMatchObject({ contentCount: 1, pendingContentCount: 0 });
    expect(typeof afterA.lastContentReadyAt).toBe("number");
    expect(onReady).toHaveBeenCalledTimes(1);

    act(() => {
      root.render(
        <MountedTaskSwitchHarness
          routeIssueId="TASK-2"
          threadIssueId="uuid-2"
          historyRevealed={false}
          onReady={onReady}
        />,
      );
    });

    expect(readPageContentGates()).toMatchObject({
      contentCount: 1,
      pendingContentCount: 1,
      lastContentReadyAt: null,
    });
    expect(onReady).toHaveBeenCalledTimes(1);

    act(() => {
      root.render(
        <MountedTaskSwitchHarness
          routeIssueId="TASK-2"
          threadIssueId="uuid-2"
          historyRevealed={true}
          onReady={onReady}
        />,
      );
    });
    act(() => {
      flushAnimationFrame();
      flushAnimationFrame();
    });

    const afterB = readPageContentGates();
    expect(afterB).toMatchObject({ contentCount: 1, pendingContentCount: 0 });
    expect(typeof afterB.lastContentReadyAt).toBe("number");
    expect(onReady).toHaveBeenCalledTimes(2);

    act(() => root.unmount());
  });

  it("re-fires content paint readiness on canonical route redirect when thread issueId stays unchanged", () => {
    const container = document.createElement("div");
    const root = createRoot(container);

    act(() => {
      root.render(
        <MountedTaskSwitchHarness
          routeIssueId="uuid-2"
          threadIssueId="uuid-2"
          historyRevealed={true}
        />,
      );
    });
    act(() => {
      flushAnimationFrame();
      flushAnimationFrame();
    });
    expect(readPageContentGates()).toMatchObject({ contentCount: 1, pendingContentCount: 0 });

    act(() => {
      root.render(
        <MountedTaskSwitchHarness
          routeIssueId="TASK-2"
          threadIssueId="uuid-2"
          historyRevealed={true}
        />,
      );
    });

    expect(readPageContentGates()).toMatchObject({ contentCount: 1, pendingContentCount: 1 });
    act(() => {
      flushAnimationFrame();
      flushAnimationFrame();
    });

    expect(readPageContentGates()).toMatchObject({ contentCount: 1, pendingContentCount: 0 });
    act(() => root.unmount());
  });

  it("resolves readiness via fallbackReady when a switched task settles in a terminal error", () => {
    const container = document.createElement("div");
    const root = createRoot(container);

    act(() => {
      root.render(
        <MountedTaskSwitchHarness
          routeIssueId="TASK-404"
          threadIssueId={undefined}
          historyRevealed={false}
          fallbackReady={false}
        />,
      );
    });
    expect(readPageContentGates()).toMatchObject({ contentCount: 1, pendingContentCount: 1 });

    act(() => {
      root.render(
        <MountedTaskSwitchHarness
          routeIssueId="TASK-404"
          threadIssueId={undefined}
          historyRevealed={false}
          fallbackReady={true}
        />,
      );
    });
    act(() => {
      flushAnimationFrame();
      flushAnimationFrame();
    });

    expect(readPageContentGates()).toMatchObject({ contentCount: 1, pendingContentCount: 0 });
    act(() => root.unmount());
  });
});
