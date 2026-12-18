// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TaskChatComposer } from "./TaskChatComposer";

vi.mock("@/lib/ui-refresh", () => ({
  uiRefresh: true,
  saveUiRefresh: vi.fn(),
  uiStyle: (_production: string, refresh: string) => refresh,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function mockGeometry(el: HTMLElement, metrics: { clientHeight?: number; scrollHeight?: number; height?: number }) {
  if (metrics.clientHeight !== undefined) {
    Object.defineProperty(el, "clientHeight", { configurable: true, value: metrics.clientHeight });
  }
  if (metrics.scrollHeight !== undefined) {
    Object.defineProperty(el, "scrollHeight", { configurable: true, value: metrics.scrollHeight });
  }
  if (metrics.height !== undefined) {
    el.getBoundingClientRect = () =>
      ({
        top: 0,
        left: 0,
        right: 400,
        bottom: metrics.height!,
        width: 400,
        height: metrics.height!,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
  }
}

describe("TaskChatComposer scroll-scrub with UI Refresh", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  let originalRaf: typeof requestAnimationFrame;
  let originalCancelRaf: typeof cancelAnimationFrame;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    originalRaf = window.requestAnimationFrame;
    originalCancelRaf = window.cancelAnimationFrame;
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      cb(performance.now());
      return 1;
    }) as typeof requestAnimationFrame;
    window.cancelAnimationFrame = vi.fn();
  });

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    container.remove();
    window.requestAnimationFrame = originalRaf;
    window.cancelAnimationFrame = originalCancelRaf;
  });

  it.each([false, true])("folds a docked question card on scroll and restores answer controls on expand (mobile=%s)", (mobile) => {
    const onSelectAnswer = vi.fn();
    root = createRoot(container);
    act(() => {
      root!.render(
        <div data-testid="task-chat-thread">
          <div data-testid="task-chat-scroller" />
          <div data-testid="task-chat-composer-dock">
            <TaskChatComposer
              workMode="standard"
              mobile={mobile}
              onAdd={vi.fn()}
              takeover={{
                id: "question-1",
                label: "Choose deployment region",
                pendingCount: 1,
                inlineSkip: true,
                content: (
                  <div>
                    <p>Which region should this workspace use?</p>
                    <button type="button" onClick={onSelectAnswer}>
                      us-east-1
                    </button>
                  </div>
                ),
                onDismiss: vi.fn(),
                onSkip: vi.fn(),
              }}
            />
          </div>
        </div>,
      );
    });

    const thread = container.querySelector<HTMLElement>('[data-testid="task-chat-thread"]')!;
    const scroller = container.querySelector<HTMLElement>('[data-testid="task-chat-scroller"]')!;
    const dock = container.querySelector<HTMLElement>('[data-testid="task-chat-composer-dock"]')!;
    const takeover = container.querySelector<HTMLElement>('[data-testid="task-chat-composer-takeover"]')!;
    const body = container.querySelector<HTMLElement>('[data-testid="task-chat-composer-takeover-body"]')!;

    mockGeometry(scroller, { clientHeight: 600, scrollHeight: 1800, height: 600 });
    scroller.scrollTop = 1200;
    mockGeometry(dock, { height: 480 });
    mockGeometry(takeover, { height: 380 });
    mockGeometry(body, { clientHeight: 300, scrollHeight: 300, height: 300 });

    expect(thread.dataset.takeoverScrollScrub).toBe("true");
    expect(takeover.dataset.scrubbedCompact).toBeUndefined();
    expect(body.inert).toBe(false);

    act(() => {
      scroller.scrollTop = 900;
      scroller.dispatchEvent(new Event("scroll"));
    });

    expect(takeover.dataset.scrubbedCompact).toBe("true");
    expect(body.style.maxHeight).toBe("0px");
    expect(body.inert).toBe(true);

    const expandButton = mobile
      ? Array.from(takeover.querySelectorAll<HTMLButtonElement>("button")).find(
          (button) => button.textContent?.trim() === "See more",
        )
      : takeover.querySelector<HTMLButtonElement>('button[aria-label="Expand Choose deployment region"]');
    expect(expandButton).toBeTruthy();

    act(() => {
      expandButton!.click();
    });

    expect(takeover.dataset.scrubbedCompact).toBeUndefined();
    expect(body.style.maxHeight).toBe("");
    expect(body.inert).toBe(false);

    const answerButton = Array.from(body.querySelectorAll<HTMLButtonElement>("button")).find(
      (button) => button.textContent?.trim() === "us-east-1",
    );
    expect(answerButton).toBeTruthy();
    act(() => {
      answerButton!.click();
    });
    expect(onSelectAnswer).toHaveBeenCalledOnce();
  });
});
