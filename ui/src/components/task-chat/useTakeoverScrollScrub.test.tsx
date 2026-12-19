// @vitest-environment jsdom
import { act, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useTakeoverScrollScrub } from "./useTakeoverScrollScrub";

const flags = vi.hoisted(() => ({ uiRefresh: false }));
vi.mock("@/lib/ui-refresh", () => flags);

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

interface HarnessProps {
  active?: boolean;
  mobile?: boolean;
  reducedMotion?: boolean;
  manualCollapsed?: boolean;
  withThread?: boolean;
  takeoverKey?: string;
}

function ScrubHarness({
  active = true,
  mobile = false,
  reducedMotion = false,
  manualCollapsed = false,
  withThread = true,
  takeoverKey = "takeover-1",
}: HarnessProps) {
  const takeoverRef = useRef<HTMLElement | null>(null);
  const headerRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const { scrubbedCompact, expandFromScrub } = useTakeoverScrollScrub({
    active,
    mobile,
    reducedMotion,
    manualCollapsed,
    takeoverKey,
    takeoverRef,
    headerRef,
    bodyRef,
  });

  const card = (
    <div data-testid="task-chat-composer-dock">
      <section
        ref={takeoverRef}
        data-testid="task-chat-composer-takeover"
        data-scrubbed-compact={scrubbedCompact ? "true" : "false"}
      >
        <div ref={headerRef} data-testid="task-chat-composer-takeover-header">
          <span>Approve campaign plan</span>
          <button type="button" data-testid="expand-btn" onClick={expandFromScrub}>
            Expand
          </button>
        </div>
        <div ref={bodyRef} data-testid="task-chat-composer-takeover-body">
          <div data-testid="body-inner">Question options</div>
        </div>
      </section>
    </div>
  );

  if (!withThread) return card;

  return (
    <div data-testid="task-chat-thread">
      <div data-testid="task-chat-scroller" />
      {card}
    </div>
  );
}

describe("useTakeoverScrollScrub", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  let originalRaf: typeof requestAnimationFrame;
  let originalCancelRaf: typeof cancelAnimationFrame;

  beforeEach(() => {
    flags.uiRefresh = false;
    container = document.createElement("div");
    document.body.appendChild(container);
    originalRaf = window.requestAnimationFrame;
    originalCancelRaf = window.cancelAnimationFrame;
    // Execute rAF callbacks synchronously for deterministic scroll tests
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

  function mountWithGeometry(props: HarnessProps = {}) {
    root = createRoot(container);
    act(() => {
      root!.render(<ScrubHarness {...props} />);
    });
    const thread = container.querySelector<HTMLElement>('[data-testid="task-chat-thread"]');
    const scroller = container.querySelector<HTMLElement>('[data-testid="task-chat-scroller"]');
    const dock = container.querySelector<HTMLElement>('[data-testid="task-chat-composer-dock"]');
    const takeover = container.querySelector<HTMLElement>('[data-testid="task-chat-composer-takeover"]')!;
    const body = container.querySelector<HTMLElement>('[data-testid="task-chat-composer-takeover-body"]')!;

    if (scroller) {
      mockGeometry(scroller, { clientHeight: 600, scrollHeight: 1800, height: 600 });
      scroller.scrollTop = 1200; // resting at bottom (distance = 0)
    }
    if (dock) mockGeometry(dock, { height: 520 });
    mockGeometry(takeover, { height: 420 });
    mockGeometry(body, { clientHeight: 340, scrollHeight: 340, height: 340 });

    return { thread, scroller, dock, takeover, body };
  }

  it("activates overlay mode on thread and scrubs 1:1 on desktop scroll up and back down", () => {
    const { thread, scroller, takeover, body } = mountWithGeometry();
    expect(thread?.dataset.takeoverScrollScrub).toBe("true");

    // Scroll up 120px (50% of 240px desktop scrub range) -> visible controls stay interactive
    act(() => {
      scroller!.scrollTop = 1080;
      scroller!.dispatchEvent(new Event("scroll"));
    });
    expect(body.style.maxHeight).toBe("170px");
    expect(Number.parseFloat(body.style.opacity)).toBeCloseTo(0.3, 1);
    expect(body.style.pointerEvents).toBe("auto");
    expect(body.inert).toBe(false);
    expect(takeover.dataset.scrubbedCompact).toBe("false");

    // Scroll up past 85% (240px) -> compact header bar and hidden body becomes inert
    act(() => {
      scroller!.scrollTop = 960;
      scroller!.dispatchEvent(new Event("scroll"));
    });
    expect(body.style.maxHeight).toBe("0px");
    expect(body.style.opacity).toBe("0");
    expect(body.style.pointerEvents).toBe("none");
    expect(body.inert).toBe(true);
    expect(takeover.dataset.scrubbedCompact).toBe("true");

    // Scroll back down to bottom -> clears inline styles and restores interactivity
    act(() => {
      scroller!.scrollTop = 1200;
      scroller!.dispatchEvent(new Event("scroll"));
    });
    expect(body.style.maxHeight).toBe("");
    expect(body.style.opacity).toBe("");
    expect(body.inert).toBe(false);
    expect(takeover.dataset.scrubbedCompact).toBe("false");
  });

  it.each([false, true])("folds completely at a threshold and stays stable near it (mobile=%s)", (mobile) => {
    flags.uiRefresh = true;
    const { thread, scroller, takeover, body } = mountWithGeometry({ mobile });
    expect(thread?.dataset.takeoverScrollScrub).toBe("true");
    const scroll = (distance: number, compact: boolean) => {
      act(() => {
        scroller!.scrollTop = 1200 - distance;
        scroller!.dispatchEvent(new Event("scroll"));
      });
      expect(takeover.dataset.scrubbedCompact).toBe(String(compact));
      expect(body.style.maxHeight).toBe(compact ? "0px" : "");
      expect(body.style.opacity).toBe(compact ? "0" : "");
      expect(body.inert).toBe(compact);
    };
    scroll(32, false);
    scroll(50, true);
    scroll(32, true);
    scroll(16, false);
    scroll(600, true);
    scroll(0, false);
  });

  it("lets tall scrollable desktop takeover cards scroll internally before forwarding wheel to the thread", () => {
    const { scroller, takeover } = mountWithGeometry();
    takeover.style.overflowY = "auto";
    mockGeometry(takeover, { clientHeight: 300, scrollHeight: 520, height: 300 });
    takeover.scrollTop = 0;

    // Wheeling down when the card itself has remaining scroll should NOT be intercepted
    const wheelDown = new WheelEvent("wheel", { deltaY: 60, deltaMode: 0, bubbles: true, cancelable: true });
    act(() => {
      takeover.dispatchEvent(wheelDown);
    });
    expect(wheelDown.defaultPrevented).toBe(false);
    expect(scroller!.scrollTop).toBe(1200);

    // Wheeling up when the card is already at scrollTop=0 forwards to the thread scroller
    const wheelUp = new WheelEvent("wheel", { deltaY: -60, deltaMode: 0, bubbles: true, cancelable: true });
    act(() => {
      takeover.dispatchEvent(wheelUp);
    });
    expect(wheelUp.defaultPrevented).toBe(true);
    expect(scroller!.scrollTop).toBe(1140);
  });

  it("preserves scrubbed compact state when a new takeover mounts while already scrolled up", () => {
    function SwitchTakeoverHarness() {
      const [key, setKey] = useState("takeover-a");
      return (
        <>
          <button type="button" data-testid="switch-takeover" onClick={() => setKey("takeover-b")}>
            Switch
          </button>
          <ScrubHarness takeoverKey={key} />
        </>
      );
    }

    root = createRoot(container);
    act(() => {
      root!.render(<SwitchTakeoverHarness />);
    });
    const scroller = container.querySelector<HTMLElement>('[data-testid="task-chat-scroller"]')!;
    const takeover = container.querySelector<HTMLElement>('[data-testid="task-chat-composer-takeover"]')!;
    const body = container.querySelector<HTMLElement>('[data-testid="task-chat-composer-takeover-body"]')!;
    mockGeometry(scroller, { clientHeight: 600, scrollHeight: 1800, height: 600 });
    mockGeometry(body, { clientHeight: 340, scrollHeight: 340, height: 340 });

    // Scroll far up away from the bottom
    act(() => {
      scroller.scrollTop = 800;
      scroller.dispatchEvent(new Event("scroll"));
    });
    expect(takeover.dataset.scrubbedCompact).toBe("true");

    // Switch to a new takeover while still scrolled up -> immediately scrubs compact without another scroll
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="switch-takeover"]')!.click();
    });
    expect(takeover.dataset.scrubbedCompact).toBe("true");
    expect(body.inert).toBe(true);
  });

  it("uses a tighter 180px scrub range on mobile and forwards touch drag from the card to the scroller", () => {
    const { scroller, takeover, body } = mountWithGeometry({ mobile: true });

    // Scroll up 90px (50% of 180px mobile scrub range)
    act(() => {
      scroller!.scrollTop = 1110;
      scroller!.dispatchEvent(new Event("scroll"));
    });
    expect(body.style.maxHeight).toBe("170px");

    // Drag finger down by 100px on top of the takeover card -> scrolls thread up (scrollTop decreases)
    const beforeScroll = scroller!.scrollTop;
    act(() => {
      const start = new Event("touchstart", { bubbles: true, cancelable: true }) as unknown as TouchEvent;
      Object.defineProperty(start, "touches", { value: [{ clientX: 180, clientY: 500 }] });
      takeover.dispatchEvent(start);

      const move1 = new Event("touchmove", { bubbles: true, cancelable: true }) as unknown as TouchEvent;
      Object.defineProperty(move1, "touches", { value: [{ clientX: 180, clientY: 510 }] });
      takeover.dispatchEvent(move1);

      const move2 = new Event("touchmove", { bubbles: true, cancelable: true }) as unknown as TouchEvent;
      Object.defineProperty(move2, "touches", { value: [{ clientX: 180, clientY: 600 }] });
      takeover.dispatchEvent(move2);

      takeover.dispatchEvent(new Event("touchend", { bubbles: true }));
    });

    expect(scroller!.scrollTop).toBe(beforeScroll - 100);
  });

  it("forwards wheel events from the card to the thread scroller when no inner scroller absorbs them", () => {
    const { scroller, takeover } = mountWithGeometry();
    const wheel = new WheelEvent("wheel", { deltaY: -60, deltaMode: 0, bubbles: true, cancelable: true });
    act(() => {
      takeover.dispatchEvent(wheel);
    });
    expect(wheel.defaultPrevented).toBe(true);
    expect(scroller!.scrollTop).toBe(1140);
  });

  it("allows expanding in place while scrolled up and resumes scrubbing on subsequent upward scroll", () => {
    const { scroller, takeover, body } = mountWithGeometry();

    // Scrub to compact
    act(() => {
      scroller!.scrollTop = 900;
      scroller!.dispatchEvent(new Event("scroll"));
    });
    expect(takeover.dataset.scrubbedCompact).toBe("true");

    // Click Expand -> stays at scrollTop=900 while card expands cleanly
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="expand-btn"]')!.click();
    });
    expect(scroller!.scrollTop).toBe(900);
    expect(takeover.dataset.scrubbedCompact).toBe("false");
    expect(body.style.maxHeight).toBe("");

    // Deliberate upward scroll unpins and scrubs again
    act(() => {
      scroller!.scrollTop = 840;
      scroller!.dispatchEvent(new Event("scroll"));
    });
    expect(takeover.dataset.scrubbedCompact).toBe("true");
  });

  it("snaps cleanly without continuous scrubbing when reducedMotion is enabled", () => {
    const { scroller, takeover, body } = mountWithGeometry({ reducedMotion: true });

    // Within 48px threshold -> stays expanded
    act(() => {
      scroller!.scrollTop = 1170;
      scroller!.dispatchEvent(new Event("scroll"));
    });
    expect(takeover.dataset.scrubbedCompact).toBe("false");
    expect(body.style.maxHeight).toBe("");

    // Past 48px threshold -> snaps straight to compact
    act(() => {
      scroller!.scrollTop = 1140;
      scroller!.dispatchEvent(new Event("scroll"));
    });
    expect(takeover.dataset.scrubbedCompact).toBe("true");
    expect(body.style.maxHeight).toBe("0px");

    // Back within 16px of bottom -> restores
    act(() => {
      scroller!.scrollTop = 1190;
      scroller!.dispatchEvent(new Event("scroll"));
    });
    expect(takeover.dataset.scrubbedCompact).toBe("false");
    expect(body.style.maxHeight).toBe("");
  });

  it("respects manual collapse and cleans up thread attributes when deactivated", () => {
    function ToggleHarness() {
      const [active, setActive] = useState(true);
      return (
        <>
          <button type="button" data-testid="toggle-active" onClick={() => setActive((v) => !v)}>
            Toggle
          </button>
          <ScrubHarness active={active} />
        </>
      );
    }

    root = createRoot(container);
    act(() => {
      root!.render(<ToggleHarness />);
    });
    const thread = container.querySelector<HTMLElement>('[data-testid="task-chat-thread"]')!;
    expect(thread.dataset.takeoverScrollScrub).toBe("true");

    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="toggle-active"]')!.click();
    });
    expect(thread.dataset.takeoverScrollScrub).toBeUndefined();
  });

  it("is a safe no-op when rendered outside a task-chat-thread scroller", () => {
    const { takeover, body } = mountWithGeometry({ withThread: false });
    expect(takeover.dataset.scrubbedCompact).toBe("false");
    expect(body.style.maxHeight).toBe("");
  });
});
