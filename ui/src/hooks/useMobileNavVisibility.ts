import { useEffect, useState } from "react";
import { MobileNavScrollTracker } from "../lib/mobile-nav-scroll";

/**
 * Opt-in marker for a nested scroll container that should drive the
 * auto-hiding mobile chrome (bottom nav and pinned composer). The value is the
 * container's resting edge: `"bottom"` for a chat thread that rests at its
 * latest message, so moving away from the bottom hides the chrome and moving
 * back toward it reveals the chrome again.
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
    // Tucking the composer away grows the thread viewport; measuring against
    // the bottom edge it had while the chrome was visible keeps that growth
    // from reading as a return to the latest message (which would flicker).
    const restingBottoms = new WeakMap<HTMLElement, number>();
    const threadBounds = (scroller: HTMLElement) => {
      const bottom = scroller.getBoundingClientRect().bottom;
      if (current || !restingBottoms.has(scroller)) restingBottoms.set(scroller, bottom);
      const restingHeight = scroller.clientHeight - (bottom - restingBottoms.get(scroller)!);
      const scrollTop = Math.max(0, Math.min(scroller.scrollTop, scroller.scrollHeight - scroller.clientHeight));
      const max = Math.max(0, scroller.scrollHeight - restingHeight);
      return { top: max - scrollTop, max };
    };
    const initial = documentBounds();
    const documentTracker = new MobileNavScrollTracker(options, initial.top, initial.max);
    const threadTrackers = new WeakMap<HTMLElement, MobileNavScrollTracker>();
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
        const { top, max } = threadBounds(target);
        let tracker = threadTrackers.get(target);
        if (!tracker) {
          // The first event only establishes a baseline; it is never a swipe.
          tracker = new MobileNavScrollTracker(options, top, max);
          threadTrackers.set(target, tracker);
          return;
        }
        const next = tracker.update(top, max);
        apply(keyboardOpen() ? true : next);
      });
    };

    window.addEventListener("scroll", onDocumentScroll, { passive: true });
    // Element scroll events do not bubble, so observe nested threads in capture.
    document.addEventListener("scroll", onNestedScroll, { passive: true, capture: true });
    return () => {
      window.removeEventListener("scroll", onDocumentScroll);
      document.removeEventListener("scroll", onNestedScroll, { capture: true });
      if (documentFrame !== null) cancelAnimationFrame(documentFrame);
      if (threadFrame !== null) cancelAnimationFrame(threadFrame);
    };
  }, [enabled, pathname]);

  return visible;
}
