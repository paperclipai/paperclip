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
    vi.unstubAllGlobals();
    vi.useRealTimers();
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

  function mountTimedCard(props: HarnessProps = {}) {
    flags.uiRefresh = true;
    vi.useFakeTimers();
    const { scroller, takeover, body, dock, thread } = mountWithGeometry(props);
    takeover.style.setProperty("--motion-question-fold-delay", "60ms");
    takeover.style.setProperty("--motion-question-fold", "400ms");
    const animate = vi.fn(() => ({ cancel: vi.fn() }));
    Object.assign(takeover, { animate });
    Object.assign(body, { animate: () => ({ cancel: vi.fn() }) });
    const header = props.mobile ? 66 : 46;
    takeover.getBoundingClientRect = () => {
      const height = takeover.dataset.scrubbedCompact === "true" ? header : 420;
      return new DOMRect(0, 420 - height, 400, height);
    };
    let accessories = 0;
    dock!.getBoundingClientRect = () => {
      const top = takeover.getBoundingClientRect().top - accessories;
      return new DOMRect(0, top, 400, 520 - top);
    };
    const transcript = document.createElement("div");
    transcript.className = "paperclip-mobile-thread";
    scroller!.append(transcript);
    const row = document.createElement("div");
    transcript.append(row, document.createElement("div"));
    const limit = () => scroller!.scrollHeight - scroller!.clientHeight;
    row.getBoundingClientRect = () => new DOMRect(0, limit() - scroller!.scrollTop - 40 - 48 - accessories, 400, 48);
    const scroll = (distance: number) => act(() => {
      scroller!.scrollTop = limit() - distance;
      scroller!.dispatchEvent(new Event("scroll"));
    });
    scroll(0);
    const setAccessories = (height: number) => { accessories = height; };
    return { body, scroll, animate, anchor: 420 - header + 40 + 48, setAccessories, row, thread: thread! };
  }

  it.each([false, true])("folds after 78px and a 60ms hold, opening as the last row enters (mobile=%s)", (mobile) => {
    const { body, scroll, anchor, animate } = mountTimedCard({ mobile });
    scroll(77);
    act(() => vi.advanceTimersByTime(100));
    expect(body.inert).toBe(false);
    scroll(78);
    act(() => vi.advanceTimersByTime(59));
    scroll(110);
    expect(body.inert).toBe(false);
    act(() => vi.advanceTimersByTime(1));
    expect(body.inert).toBe(true);
    expect(animate).toHaveBeenCalledWith(expect.any(Array), expect.objectContaining({ duration: 400 }));
    scroll(600);
    scroll(anchor + 1);
    expect(body.inert).toBe(true);
    scroll(anchor);
    expect(body.inert).toBe(false);
    expect(body.style.maxHeight).toBe("");
    expect(animate).toHaveBeenCalledTimes(2);
  });

  it.each([48, 88, 136])("waits for the row to clear the whole dock with %ipx of accessories", (height) => {
    const { body, scroll, anchor, setAccessories } = mountTimedCard();
    setAccessories(height);
    scroll(700);
    act(() => vi.advanceTimersByTime(60));
    scroll(anchor + 1);
    expect(body.inert).toBe(true);
    scroll(anchor);
    expect(body.inert).toBe(false);
  });

  it("waits for the row to clear the replacement header when switching folded cards", () => {
    const { body, scroll, anchor } = mountTimedCard();
    scroll(700);
    act(() => vi.advanceTimersByTime(60));
    expect(body.inert).toBe(true);
    act(() => root!.render(<ScrubHarness takeoverKey="replacement" />));
    scroll(anchor + 1);
    expect(body.inert).toBe(true);
    scroll(anchor);
    expect(body.inert).toBe(false);
  });

  it("uses the final queued chat message, even when it shares a tail with a long turn", () => {
    const { body, scroll, anchor, row } = mountTimedCard();
    const queue = document.createElement("div");
    queue.dataset.testid = "task-chat-queued-messages-list";
    const last = document.createElement("div");
    queue.append(document.createElement("div"), last);
    last.getBoundingClientRect = row.getBoundingClientRect;
    row.append(queue);
    row.getBoundingClientRect = () => new DOMRect(0, 0, 400, 800);
    scroll(700);
    act(() => vi.advanceTimersByTime(60));
    scroll(anchor + 1);
    expect(body.inert).toBe(true);
    scroll(anchor);
    expect(body.inert).toBe(false);
  });

  it("adjusts the resting space as accessories arrive and leave while folded", () => {
    let resize!: () => void;
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: () => void) { resize = callback; }
      observe() {}
      disconnect() {}
    });
    const { scroll, thread, setAccessories, body } = mountTimedCard();
    const spacer = () => thread.style.getPropertyValue("--task-takeover-resting-dock-height");
    resize();
    expect(spacer()).toBe("520px");
    scroll(700);
    act(() => vi.advanceTimersByTime(60));
    setAccessories(136);
    resize();
    expect(spacer()).toBe("656px");
    setAccessories(0);
    resize();
    expect(spacer()).toBe("520px");
    scroll(0);
    setAccessories(136);
    resize();
    const scroller = thread.querySelector<HTMLElement>('[data-testid="task-chat-scroller"]')!;
    setAccessories(0);
    mockGeometry(scroller, { scrollHeight: 1664 });
    scroll(0);
    act(() => vi.advanceTimersByTime(80));
    expect(body.inert).toBe(false);
  });

  it("cancels a pending fold on reversal and measures fresh upward travel", () => {
    const { body, scroll } = mountTimedCard();
    scroll(90);
    scroll(60);
    scroll(137);
    act(() => vi.advanceTimersByTime(100));
    expect(body.inert).toBe(false);
    scroll(138);
    act(() => vi.advanceTimersByTime(60));
    expect(body.inert).toBe(true);
    scroll(0);
    expect(body.inert).toBe(false);
  });

  it("uses the same anchors without delay or tween for reduced motion", () => {
    const { body, scroll, anchor, animate } = mountTimedCard({ reducedMotion: true });
    scroll(78);
    expect(body.inert).toBe(true);
    scroll(600);
    scroll(anchor);
    expect(body.inert).toBe(false);
    expect(animate).not.toHaveBeenCalled();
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

  it("does not forward wheel events to the thread when hovering over an inner scrollable text container at its top", () => {
    const { scroller, body } = mountWithGeometry();
    const preview = document.createElement("div");
    preview.style.overflowY = "auto";
    mockGeometry(preview, { clientHeight: 160, scrollHeight: 420, height: 160 });
    preview.scrollTop = 0;
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    preview.appendChild(svg);
    body.appendChild(preview);

    // Wheeling up at the top of the scrollable preview text must stay contained and not scroll the thread
    const wheelAtTop = new WheelEvent("wheel", { deltaY: -80, deltaMode: 0, bubbles: true, cancelable: true });
    act(() => {
      preview.dispatchEvent(wheelAtTop);
    });
    expect(wheelAtTop.defaultPrevented).toBe(false);
    expect(scroller!.scrollTop).toBe(1200);

    // Same when the pointer is over an SVG child inside the scrollable preview text
    const wheelOnSvg = new WheelEvent("wheel", { deltaY: -80, deltaMode: 0, bubbles: true, cancelable: true });
    act(() => {
      svg.dispatchEvent(wheelOnSvg);
    });
    expect(wheelOnSvg.defaultPrevented).toBe(false);
    expect(scroller!.scrollTop).toBe(1200);
  });

  it("absorbs same-direction momentum at the top of a scrollable takeover card instead of collapsing it", () => {
    vi.useFakeTimers();
    const { scroller, takeover } = mountWithGeometry();
    takeover.style.overflowY = "auto";
    mockGeometry(takeover, { clientHeight: 300, scrollHeight: 520, height: 300 });
    takeover.scrollTop = 20;

    // Scrolling up while the card has remaining scroll absorbs the wheel event
    const wheelInnerUp = new WheelEvent("wheel", { deltaY: -40, deltaMode: 0, bubbles: true, cancelable: true });
    act(() => {
      takeover.dispatchEvent(wheelInnerUp);
    });
    expect(wheelInnerUp.defaultPrevented).toBe(false);
    expect(scroller!.scrollTop).toBe(1200);

    // Card hits scrollTop=0 during the same upward trackpad momentum gesture
    takeover.scrollTop = 0;
    act(() => {
      vi.advanceTimersByTime(16);
    });
    const wheelMomentumUp = new WheelEvent("wheel", { deltaY: -90, deltaMode: 0, bubbles: true, cancelable: true });
    act(() => {
      takeover.dispatchEvent(wheelMomentumUp);
    });
    expect(wheelMomentumUp.defaultPrevented).toBe(false);
    expect(scroller!.scrollTop).toBe(1200);

    // After the momentum window settles, a fresh deliberate upward scroll forwards to the thread
    act(() => {
      vi.advanceTimersByTime(500);
    });
    const wheelFreshUp = new WheelEvent("wheel", { deltaY: -60, deltaMode: 0, bubbles: true, cancelable: true });
    act(() => {
      takeover.dispatchEvent(wheelFreshUp);
    });
    expect(wheelFreshUp.defaultPrevented).toBe(true);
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
    container.classList.add("paperclip-app-shell");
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
    expect(container.hasAttribute("data-layout-scrub")).toBe(true);

    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="toggle-active"]')!.click();
    });
    expect(thread.dataset.takeoverScrollScrub).toBeUndefined();
    expect(container.hasAttribute("data-layout-scrub")).toBe(false);
  });

  it("is a safe no-op when rendered outside a task-chat-thread scroller", () => {
    const { takeover, body } = mountWithGeometry({ withThread: false });
    expect(takeover.dataset.scrubbedCompact).toBe("false");
    expect(body.style.maxHeight).toBe("");
  });
});
