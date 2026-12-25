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

  it("activates overlay mode on thread and scrubs 1:1 with card height on scroll up and back down", () => {
    const { thread, scroller, takeover, body } = mountWithGeometry();
    expect(thread?.dataset.takeoverScrollScrub).toBe("true");

    act(() => {
      scroller!.scrollTop = 1030;
      scroller!.dispatchEvent(new Event("scroll"));
    });
    expect(body.style.maxHeight).toBe("170px");
    expect(Number.parseFloat(body.style.opacity)).toBeCloseTo(0.3, 1);
    expect(body.style.pointerEvents).toBe("auto");
    expect(body.inert).toBe(false);
    expect(takeover.dataset.scrubbedCompact).toBe("false");

    act(() => {
      scroller!.scrollTop = 860;
      scroller!.dispatchEvent(new Event("scroll"));
    });
    expect(body.style.maxHeight).toBe("0px");
    expect(body.style.opacity).toBe("0");
    expect(body.style.pointerEvents).toBe("none");
    expect(body.inert).toBe(true);
    expect(takeover.dataset.scrubbedCompact).toBe("true");

    act(() => {
      scroller!.scrollTop = 1200;
      scroller!.dispatchEvent(new Event("scroll"));
    });
    expect(body.style.maxHeight).toBe("");
    expect(body.style.opacity).toBe("");
    expect(body.inert).toBe(false);
    expect(takeover.dataset.scrubbedCompact).toBe("false");
  });

  it.each([
    { uiRefresh: true, mobile: false, bodyH: 340, cardH: 420 },
    { uiRefresh: true, mobile: true, bodyH: 340, cardH: 420 },
    { uiRefresh: true, mobile: false, bodyH: 800, cardH: 400 },
    { uiRefresh: false, mobile: false, bodyH: 340, cardH: 420 },
    { uiRefresh: false, mobile: true, bodyH: 340, cardH: 420 },
  ])(
    "folds 1:1 from visible card height without covering bottom text (uiRefresh=$uiRefresh, mobile=$mobile, bodyH=$bodyH, cardH=$cardH)",
    ({ uiRefresh, mobile, bodyH, cardH }) => {
      flags.uiRefresh = uiRefresh;
      const { scroller, takeover, body } = mountWithGeometry({ mobile });
      const header = takeover.querySelector<HTMLElement>('[data-testid="task-chat-composer-takeover-header"]')!;
      const headerH = 24;
      mockGeometry(header, { height: headerH });
      mockGeometry(takeover, { height: cardH });
      mockGeometry(body, { clientHeight: bodyH, scrollHeight: bodyH, height: bodyH });

      const compactH = mobile ? 66 : headerH;
      const shrinkRange = cardH - compactH;
      const viewportBottom = 760;
      const composerH = 100;
      const threadGap = 40;

      for (const dist of [0, 30, 90, 170, 260, shrinkRange, shrinkRange + 20, shrinkRange, 260, 170, 90, 30, 0]) {
        act(() => {
          scroller!.scrollTop = 1200 - dist;
          scroller!.dispatchEvent(new Event("scroll"));
        });
        const p = Math.min(1, Math.max(0, dist / shrinkRange));
        const liveCardH = p >= 0.99
          ? compactH
          : p <= 0.001
            ? cardH
            : Number.parseInt(takeover.style.maxHeight, 10);
        const cardTop = viewportBottom - composerH - liveCardH;
        const lastMsgBottom = viewportBottom - composerH - cardH - threadGap + dist;

        expect(liveCardH).toBe(Math.max(compactH, cardH - dist));
        expect(lastMsgBottom).toBeLessThanOrEqual(cardTop);
        if (body.style.opacity === "0") {
          expect(body.inert).toBe(true);
          expect(body.style.pointerEvents).toBe("none");
        }
        expect(takeover.dataset.scrubbedCompact).toBe(p >= 0.99 ? "true" : "false");
      }
    },
  );

  it("adjusts resting space and live dock height as accessories arrive/leave while folded or manually collapsed", () => {
    flags.uiRefresh = true;
    let resize!: () => void;
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: () => void) { resize = callback; }
      observe() {}
      disconnect() {}
    });
    const { scroller, takeover, dock, thread, body } = mountWithGeometry();
    let accessories = 0;
    takeover.getBoundingClientRect = () => {
      const height = takeover.dataset.scrubbedCompact === "true" ? 46 : 420;
      return new DOMRect(0, 420 - height, 400, height);
    };
    dock!.getBoundingClientRect = () => {
      const top = takeover.getBoundingClientRect().top - accessories;
      return new DOMRect(0, top, 400, 520 - top);
    };
    const spacer = () => thread!.style.getPropertyValue("--task-takeover-resting-dock-height");
    const liveDock = () => thread!.style.getPropertyValue("--task-composer-dock-height");
    resize();
    expect(spacer()).toBe("520px");
    expect(liveDock()).toBe("520px");
    act(() => {
      scroller!.scrollTop = 500;
      scroller!.dispatchEvent(new Event("scroll"));
    });
    expect(body.inert).toBe(true);
    accessories = 136;
    resize();
    expect(spacer()).toBe("656px");
    expect(liveDock()).toBe("282px");
    accessories = 0;
    resize();
    expect(spacer()).toBe("520px");
    expect(liveDock()).toBe("146px");
    act(() => {
      scroller!.scrollTop = 1200;
      scroller!.dispatchEvent(new Event("scroll"));
    });
    expect(body.inert).toBe(false);
    expect(liveDock()).toBe("520px");
  });

  it("avoids thread-wide CSS variable writes, ResizeObserver layout reads, and subpixel jumps during slow scrolling", async () => {
    flags.uiRefresh = true;
    let resize!: (entries?: ResizeObserverEntry[]) => void;
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: (entries: ResizeObserverEntry[]) => void) { resize = (entries = []) => callback(entries); }
      observe() {}
      disconnect() {}
    });
    const styleEl = document.createElement("style");
    styleEl.textContent = '[data-testid="task-chat-composer-takeover"] { padding: 18px; }';
    document.head.appendChild(styleEl);
    try {
      const { scroller, takeover, dock, thread, body } = mountWithGeometry();
      const header = takeover.querySelector<HTMLElement>('[data-testid="task-chat-composer-takeover-header"]')!;

      mockGeometry(header, { height: 24 });
      mockGeometry(takeover, { height: 272.5 });
      mockGeometry(dock!, { height: 404.5 });
      mockGeometry(body, { clientHeight: 198.5, scrollHeight: 198.5, height: 198.5 });

      const setPropSpy = vi.spyOn(thread!.style, "setProperty");
      const cardRectSpy = vi.spyOn(takeover, "getBoundingClientRect");
      const dockRectSpy = vi.spyOn(dock!, "getBoundingClientRect");

      resize();
      expect(setPropSpy).toHaveBeenCalledWith("--task-composer-dock-height", "405px");
      expect(cardRectSpy).toHaveBeenCalled();
      expect(dockRectSpy).toHaveBeenCalled();

      setPropSpy.mockClear();
      cardRectSpy.mockClear();
      dockRectSpy.mockClear();

      for (const dist of [4, 8, 16, 40, 120]) {
        act(() => {
          scroller!.scrollTop = 1200 - dist;
          scroller!.dispatchEvent(new Event("scroll"));
        });
        resize([
          { target: dock!, contentRect: { height: 404.5 - dist } } as unknown as ResizeObserverEntry,
          { target: takeover, contentRect: { height: 272.5 - dist } } as unknown as ResizeObserverEntry,
        ]);
        expect(Number.parseFloat(takeover.style.maxHeight)).toBeCloseTo(272.5 - dist, 2);
        expect(takeover.style.paddingLeft).toBe("18px");
      }

      expect(setPropSpy).not.toHaveBeenCalledWith("--task-composer-dock-height", expect.anything());
      expect(cardRectSpy).not.toHaveBeenCalled();
      expect(dockRectSpy).not.toHaveBeenCalled();

      const scrollBtn = document.createElement("button");
      act(() => {
        scroller!.after(scrollBtn);
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(Number.parseFloat(scrollBtn.style.getPropertyValue("--task-composer-dock-height"))).toBeCloseTo(285, 0);

      resize([
        { target: dock!, contentRect: { height: 404.5 - 120 + 80 } } as unknown as ResizeObserverEntry,
        { target: takeover, contentRect: { height: 272.5 - 120 } } as unknown as ResizeObserverEntry,
      ]);
      expect(thread!.style.getPropertyValue("--task-takeover-resting-dock-height")).toBe("485px");
    } finally {
      styleEl.remove();
    }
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

    const wheelAtTop = new WheelEvent("wheel", { deltaY: -80, deltaMode: 0, bubbles: true, cancelable: true });
    act(() => {
      preview.dispatchEvent(wheelAtTop);
    });
    expect(wheelAtTop.defaultPrevented).toBe(true);
    expect(scroller!.scrollTop).toBe(1200);

    const wheelOnSvg = new WheelEvent("wheel", { deltaY: -80, deltaMode: 0, bubbles: true, cancelable: true });
    act(() => {
      svg.dispatchEvent(wheelOnSvg);
    });
    expect(wheelOnSvg.defaultPrevented).toBe(true);
    expect(scroller!.scrollTop).toBe(1200);
  });

  it("absorbs same-direction momentum at the top of a scrollable takeover card instead of collapsing it", () => {
    vi.useFakeTimers();
    const { scroller, takeover } = mountWithGeometry();
    takeover.style.overflowY = "auto";
    mockGeometry(takeover, { clientHeight: 300, scrollHeight: 520, height: 300 });
    takeover.scrollTop = 20;

    const wheelInnerUp = new WheelEvent("wheel", { deltaY: -40, deltaMode: 0, bubbles: true, cancelable: true });
    act(() => {
      takeover.dispatchEvent(wheelInnerUp);
    });
    expect(wheelInnerUp.defaultPrevented).toBe(false);
    expect(scroller!.scrollTop).toBe(1200);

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

  it("scrubs 1:1 on mobile and forwards touch drag from the card to the scroller", () => {
    const { scroller, takeover, body } = mountWithGeometry({ mobile: true });

    act(() => {
      scroller!.scrollTop = 1030;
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

    act(() => {
      scroller!.scrollTop = 840;
      scroller!.dispatchEvent(new Event("scroll"));
    });
    expect(takeover.dataset.scrubbedCompact).toBe("true");

    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="expand-btn"]')!.click();
    });
    expect(scroller!.scrollTop).toBe(840);
    expect(takeover.dataset.scrubbedCompact).toBe("false");
    expect(body.style.maxHeight).toBe("");

    act(() => {
      scroller!.scrollTop = 780;
      scroller!.dispatchEvent(new Event("scroll"));
    });
    expect(takeover.dataset.scrubbedCompact).toBe("true");
  });

  it("snaps cleanly without continuous scrubbing when reducedMotion is enabled", () => {
    const { scroller, takeover, body } = mountWithGeometry({ reducedMotion: true });

    act(() => {
      scroller!.scrollTop = 1185;
      scroller!.dispatchEvent(new Event("scroll"));
    });
    expect(takeover.dataset.scrubbedCompact).toBe("false");
    expect(body.style.maxHeight).toBe("");

    act(() => {
      scroller!.scrollTop = 1160;
      scroller!.dispatchEvent(new Event("scroll"));
    });
    expect(takeover.dataset.scrubbedCompact).toBe("true");
    expect(body.style.maxHeight).toBe("0px");

    act(() => {
      scroller!.scrollTop = 1192;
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

  it("keeps takeover scrollable at the bottom of the thread under subpixel scroll rounding", () => {
    flags.uiRefresh = true;
    let resize!: () => void;
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: () => void) { resize = callback; }
      observe() {}
      disconnect() {}
    });
    const { scroller, takeover, body, dock } = mountWithGeometry();
    scroller!.scrollTop = 1199;
    act(() => {
      scroller!.dispatchEvent(new Event("scroll"));
    });
    expect(takeover.style.overflow).toBe("");
    expect(takeover.style.maxHeight).toBe("");
    expect(body.style.overflow).toBe("");
    expect(body.style.maxHeight).toBe("");

    mockGeometry(takeover, { height: 480 });
    mockGeometry(dock!, { height: 580 });
    act(() => {
      resize();
    });
    expect(scroller!.scrollTop).toBe(1800);
  });

  it("lets a scrollable takeover card scroll when wheeling at a scrollable descendant's boundary", () => {
    const { scroller, takeover, body } = mountWithGeometry();
    takeover.style.overflowY = "auto";
    mockGeometry(takeover, { clientHeight: 300, scrollHeight: 520, height: 300 });
    takeover.scrollTop = 0;

    const textarea = document.createElement("textarea");
    textarea.style.overflowY = "auto";
    mockGeometry(textarea, { clientHeight: 120, scrollHeight: 180, height: 120 });
    textarea.scrollTop = 60;
    body.appendChild(textarea);

    const wheelDown = new WheelEvent("wheel", { deltaY: 60, deltaMode: 0, bubbles: true, cancelable: true });
    act(() => {
      textarea.dispatchEvent(wheelDown);
    });
    expect(wheelDown.defaultPrevented).toBe(false);
    expect(scroller!.scrollTop).toBe(1200);

    takeover.scrollTop = 100;
    textarea.scrollTop = 0;
    const wheelUpMid = new WheelEvent("wheel", { deltaY: -60, deltaMode: 0, bubbles: true, cancelable: true });
    act(() => {
      textarea.dispatchEvent(wheelUpMid);
    });
    expect(wheelUpMid.defaultPrevented).toBe(false);
    expect(scroller!.scrollTop).toBe(1200);

    takeover.scrollTop = 0;
    const wheelUpTop = new WheelEvent("wheel", { deltaY: -60, deltaMode: 0, bubbles: true, cancelable: true });
    act(() => {
      textarea.dispatchEvent(wheelUpTop);
    });
    expect(wheelUpTop.defaultPrevented).toBe(true);
    expect(scroller!.scrollTop).toBe(1200);
  });

  it("clears scrub overflow locks immediately on keyboard focus inside a partially scrubbed card", () => {
    const { scroller, takeover, body } = mountWithGeometry();
    const textarea = document.createElement("textarea");
    body.appendChild(textarea);

    act(() => {
      scroller!.scrollTop = 1170;
      scroller!.dispatchEvent(new Event("scroll"));
    });
    expect(takeover.style.overflow).toBe("hidden");
    expect(body.inert).toBe(false);

    act(() => {
      textarea.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    });
    expect(takeover.style.overflow).toBe("");
    expect(takeover.style.maxHeight).toBe("");
    expect(body.style.overflow).toBe("");
    expect(body.style.maxHeight).toBe("");
  });

  it("defers focus expansion during a pointer click on a partially scrubbed card until click finishes", () => {
    const { scroller, takeover, body } = mountWithGeometry();
    const optionButton = document.createElement("button");
    optionButton.type = "button";
    let overflowDuringClick = "";
    optionButton.addEventListener("click", () => {
      overflowDuringClick = takeover.style.overflow;
    });
    body.appendChild(optionButton);

    act(() => {
      scroller!.scrollTop = 1170;
      scroller!.dispatchEvent(new Event("scroll"));
    });
    expect(takeover.style.overflow).toBe("hidden");

    act(() => {
      optionButton.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      optionButton.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      optionButton.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    });
    expect(takeover.style.overflow).toBe("hidden");

    act(() => {
      optionButton.dispatchEvent(new Event("pointerup", { bubbles: true }));
      optionButton.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    });
    expect(takeover.style.overflow).toBe("hidden");

    act(() => {
      optionButton.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(overflowDuringClick).toBe("hidden");
    expect(takeover.style.overflow).toBe("");
    expect(takeover.style.maxHeight).toBe("");
    expect(body.style.overflow).toBe("");
    expect(body.style.maxHeight).toBe("");
  });
});
