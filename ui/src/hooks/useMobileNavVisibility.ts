import { useEffect, useState } from "react";
import { MobileNavScrollTracker } from "../lib/mobile-nav-scroll";

/**
 * Opt-in marker for a nested scroll container that should drive the
 * auto-hiding mobile chrome (bottom nav and pinned composer). The value is the
 * container's resting edge: `"bottom"` for a chat thread that rests at its
 * latest message, so moving away from the bottom hides the chrome and keeping
 * it hidden until the reader returns to the bottom prevents the overlaid bars
 * from rising back up over earlier messages.
 */
export const MOBILE_CHROME_SCROLL_ATTRIBUTE = "data-mobile-chrome-scroll";

function bottomAnchoredScroller(target: EventTarget | null): HTMLElement | null {
  return target instanceof HTMLElement && target.getAttribute(MOBILE_CHROME_SCROLL_ATTRIBUTE) === "bottom"
    ? target
    : null;
}

export function useMobileNavVisibility(enabled: boolean, pathname: string): boolean {
  const [visible, setVisible] = useState(true);

  useEffect(() => {
    setVisible(true);
    if (!enabled) return;

    const styles = getComputedStyle(document.documentElement);
    const distance = (token: string) => Number.parseFloat(styles.getPropertyValue(token)) || 0;
    const options = {
      topZone: distance("--mobile-nav-scroll-top-zone"),
      hideDistance: distance("--mobile-nav-scroll-hide-distance"),
      showDistance: distance("--mobile-nav-scroll-show-distance"),
    };
    const documentBounds = () => {
      const root = document.scrollingElement ?? document.documentElement;
      return {
        top: window.scrollY || root.scrollTop || 0,
        max: Math.max(0, root.scrollHeight - root.clientHeight),
      };
    };
    let current = true;
    // A bottom-anchored thread is measured from its latest message, so the
    // tracker's resting zone is the bottom of the thread instead of the top.
    // Tucking the chrome away grows the thread viewport at its bottom edge by
    // the composer dock plus the nav offset. Measuring against that expanded
    // viewport in both states keeps the reported position continuous across
    // the change: nothing hides until the reader is far enough back that the
    // growth cannot clamp them to the latest message, and once hidden,
    // reaching the real bottom of the thread brings the chrome back.
    const collapseGrowth = (scroller: HTMLElement) => {
      if (!current) return 0;
      const dock = scroller
        .closest<HTMLElement>('[data-testid="task-chat-thread"]')
        ?.querySelector<HTMLElement>('[data-testid="task-chat-composer-dock"]');
      const main = scroller.closest<HTMLElement>("#main-content");
      // Overlaid docks (e.g. during takeover scroll-scrub) do not shrink the
      // scroller viewport, so hiding them adds no dock-height growth.
      const dockHeight = dock && getComputedStyle(dock).position !== "absolute"
        ? dock.getBoundingClientRect().height
        : 0;
      const padding = main ? Number.parseFloat(getComputedStyle(main).paddingBottom) || 0 : 0;
      return dockHeight + padding;
    };
    const threadBounds = (scroller: HTMLElement) => {
      const liveMax = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      const scrollTop = Math.max(0, Math.min(scroller.scrollTop, liveMax));
      const growth = collapseGrowth(scroller);
      const max = Math.max(0, liveMax - growth);
      return { top: Math.max(0, liveMax - scrollTop - growth), max };
    };
    const initial = documentBounds();
    const documentTracker = new MobileNavScrollTracker(options, initial.top, initial.max);
    let threadTrackers = new WeakMap<HTMLElement, MobileNavScrollTracker>();
    // Typing in the composer keeps it on screen; the keyboard resize is not a swipe.
    const keyboardOpen = () => document.querySelector('.paperclip-app-shell[data-keyboard-open="true"]') !== null;

    const apply = (next: boolean) => {
      if (next === current) return;
      current = next;
      setVisible(next);
    };

    let documentFrame: number | null = null;
    const onDocumentScroll = () => {
      if (documentFrame !== null) return;
      documentFrame = requestAnimationFrame(() => {
        documentFrame = null;
        const { top, max } = documentBounds();
        apply(documentTracker.update(top, max));
      });
    };

    let threadFrame: number | null = null;
    let pendingThread: HTMLElement | null = null;
    const onNestedScroll = (event: Event) => {
      const scroller = bottomAnchoredScroller(event.target);
      if (!scroller) return;
      pendingThread = scroller;
      if (threadFrame !== null) return;
      threadFrame = requestAnimationFrame(() => {
        threadFrame = null;
        const target = pendingThread;
        pendingThread = null;
        if (!target?.isConnected) return;
        if (target.closest<HTMLElement>('[data-testid="task-chat-thread"]')?.dataset.takeoverScrollScrub === "true") {
          apply(true);
          return;
        }
        const { top, max } = threadBounds(target);
        let tracker = threadTrackers.get(target);
        if (!tracker) {
          // The first event only establishes a baseline; it is never a swipe.
          // Bottom-anchored chat threads never reveal on mid-thread reverse
          // scrolls so the overlaid composer and nav never rise over text.
          tracker = new MobileNavScrollTracker({ ...options, revealOnReverse: false }, top, max);
          threadTrackers.set(target, tracker);
          return;
        }
        const next = tracker.update(top, max);
        apply(keyboardOpen() ? true : next);
      });
    };

    // Opening the keyboard shows the chrome; re-baseline the trackers so
    // closing it again does not tuck the composer away under the reader.
    const keyboardObserver = typeof MutationObserver === "undefined" ? null : new MutationObserver(() => {
      if (!keyboardOpen()) return;
      documentTracker.visible = true;
      threadTrackers = new WeakMap();
      apply(true);
    });
    keyboardObserver?.observe(document.documentElement, { attributes: true, attributeFilter: ["data-keyboard-open"], subtree: true });

    window.addEventListener("scroll", onDocumentScroll, { passive: true });
    // Element scroll events do not bubble, so observe nested threads in capture.
    document.addEventListener("scroll", onNestedScroll, { passive: true, capture: true });
    return () => {
      window.removeEventListener("scroll", onDocumentScroll);
      document.removeEventListener("scroll", onNestedScroll, { capture: true });
      keyboardObserver?.disconnect();
      if (documentFrame !== null) cancelAnimationFrame(documentFrame);
      if (threadFrame !== null) cancelAnimationFrame(threadFrame);
    };
  }, [enabled, pathname]);

  return visible;
}
