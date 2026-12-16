import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

const DESKTOP_SCRUB_DISTANCE_PX = 240;
const MOBILE_SCRUB_DISTANCE_PX = 180;
const COMPACT_THRESHOLD = 0.85;
const REDUCED_MOTION_COLLAPSE_PX = 48;
const REDUCED_MOTION_RESTORE_PX = 16;
const UNPIN_SCROLL_DELTA_PX = -4;
const UNPIN_DISTANCE_PX = 44;
const BOTTOM_RESET_PX = 12;
const TOUCH_DRAG_SLOP_PX = 4;

interface ScrubSpacingTokens {
  padYExpanded: number;
  padXExpanded: number;
  padYCompact: number;
  padXCompact: number;
  headerMbExpanded: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function lerp(start: number, end: number, t: number): number {
  return start + (end - start) * t;
}

function resolveCssLengthPx(element: HTMLElement, tokenName: string, fallbackPx: number): number {
  const probe = document.createElement("div");
  probe.style.position = "absolute";
  probe.style.visibility = "hidden";
  probe.style.pointerEvents = "none";
  probe.style.height = `var(${tokenName})`;
  element.appendChild(probe);
  const px = Number.parseFloat(window.getComputedStyle(probe).height);
  probe.remove();
  return Number.isFinite(px) && px > 0 ? px : fallbackPx;
}

function readScrubSpacingTokens(takeoverEl: HTMLElement, headerEl: HTMLElement | null): ScrubSpacingTokens {
  const cardStyle = window.getComputedStyle(takeoverEl);
  const headerStyle = headerEl ? window.getComputedStyle(headerEl) : null;
  const computedPadY = Number.parseFloat(cardStyle.paddingTop) || 0;
  const computedPadX = Number.parseFloat(cardStyle.paddingLeft) || 0;
  const computedHeaderMb = headerStyle && headerStyle.position !== "absolute"
    ? Number.parseFloat(headerStyle.marginBottom) || 0
    : 0;

  const padYExpanded = resolveCssLengthPx(takeoverEl, "--tc-takeover-pad-expanded", computedPadY);
  const padXExpanded = resolveCssLengthPx(takeoverEl, "--tc-takeover-pad-expanded", computedPadX);
  const padYCompact = resolveCssLengthPx(takeoverEl, "--tc-takeover-pad-y-compact", Math.round(padYExpanded * 0.55));
  const padXCompact = resolveCssLengthPx(takeoverEl, "--tc-takeover-pad-x-compact", Math.round(padXExpanded * 0.78));
  const headerMbExpanded = resolveCssLengthPx(takeoverEl, "--tc-takeover-header-mb-expanded", computedHeaderMb);

  return {
    padYExpanded,
    padXExpanded,
    padYCompact,
    padXCompact,
    headerMbExpanded,
  };
}

function wheelDeltaPx(event: WheelEvent, scroller: HTMLElement): number {
  if (event.deltaMode === WheelEvent.DOM_DELTA_PIXEL) return event.deltaY;
  const style = window.getComputedStyle(scroller);
  const fontSize = Number.parseFloat(style.fontSize) || 16;
  const lineHeight = Number.parseFloat(style.lineHeight) || fontSize;
  const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? lineHeight : scroller.clientHeight;
  return event.deltaY * unit;
}

/**
 * Finds the nearest scrollable element from `start` up through and including
 * `boundary` that can still scroll in `deltaY`'s direction. Including
 * `boundary` ensures tall desktop takeover cards (`overflow-y-auto` on the
 * takeover section itself) scroll internally before forwarding to the thread.
 */
function findAbsorbingScroller(
  start: EventTarget | null,
  boundary: HTMLElement,
  deltaY: number,
): HTMLElement | null {
  let node = start instanceof HTMLElement ? start : null;
  while (node) {
    const style = window.getComputedStyle(node);
    const canScrollY =
      (style.overflowY === "auto" || style.overflowY === "scroll") &&
      node.scrollHeight > node.clientHeight + 1;
    if (canScrollY) {
      const atTop = node.scrollTop <= 0;
      const atBottom = node.scrollTop + node.clientHeight >= node.scrollHeight - 1;
      if ((deltaY < 0 && !atTop) || (deltaY > 0 && !atBottom)) {
        return node;
      }
    }
    if (node === boundary) break;
    node = node.parentElement;
  }
  return null;
}

export interface UseTakeoverScrollScrubOptions {
  active: boolean;
  mobile: boolean;
  reducedMotion: boolean;
  manualCollapsed: boolean;
  takeoverKey: string | null;
  takeoverRef: RefObject<HTMLElement | null>;
  headerRef: RefObject<HTMLDivElement | null>;
  bodyRef: RefObject<HTMLDivElement | null>;
}

export interface UseTakeoverScrollScrubResult {
  /** True once the card has scrubbed past the compact threshold into a 1-line header bar. */
  scrubbedCompact: boolean;
  /** Expands a scrubbed-compact card in place without jumping the thread scroll position. */
  expandFromScrub: () => void;
  /** Scrolls the thread up by one scrub range to tuck the card, or returns false if no scroller exists. */
  collapseOrScrubAway: () => boolean;
}

/**
 * Continuously scrubs a docked takeover card down to its 1-line header bar as
 * the reader scrolls up through the thread, and smoothly restores it as they
 * scroll back toward the latest message.
 *
 * To avoid the flex-height feedback loop (where shrinking a flex child grows
 * the scroller, clamps scrollTop, and bounces the card back open), this hook
 * marks the enclosing `[data-testid="task-chat-thread"]` with
 * `data-takeover-scroll-scrub="true"` so the dock overlays the bottom of the
 * full-height scroller over an invariant bottom-padding spacer.
 */
export function useTakeoverScrollScrub({
  active,
  mobile,
  reducedMotion,
  manualCollapsed,
  takeoverKey,
  takeoverRef,
  headerRef,
  bodyRef,
}: UseTakeoverScrollScrubOptions): UseTakeoverScrollScrubResult {
  const [scrubbedCompact, setScrubbedCompact] = useState(false);

  const pinnedExpandedRef = useRef(false);
  const scrubbedCompactRef = useRef(false);
  const naturalBodyHeightRef = useRef(0);
  const restingDockHeightRef = useRef(0);
  const progressRef = useRef(0);
  const spacingTokensRef = useRef<ScrubSpacingTokens | null>(null);
  const scrollerRef = useRef<HTMLElement | null>(null);
  const threadRef = useRef<HTMLElement | null>(null);
  const dockRef = useRef<HTMLElement | null>(null);

  const optsRef = useRef({ active, mobile, reducedMotion, manualCollapsed });
  optsRef.current = { active, mobile, reducedMotion, manualCollapsed };

  const clearInlineScrubStyles = useCallback(() => {
    const takeoverEl = takeoverRef.current;
    const headerEl = headerRef.current;
    const bodyEl = bodyRef.current;
    if (takeoverEl) {
      takeoverEl.style.padding = "";
    }
    if (headerEl) {
      headerEl.style.marginBottom = "";
    }
    if (bodyEl) {
      bodyEl.style.maxHeight = "";
      bodyEl.style.opacity = "";
      bodyEl.style.pointerEvents = "";
      bodyEl.style.overflow = "";
      bodyEl.inert = false;
    }
  }, [takeoverRef, headerRef, bodyRef]);

  const updateLiveDockHeight = useCallback(() => {
    const thread = threadRef.current;
    const dock = dockRef.current;
    if (!thread || !dock) return;
    thread.style.setProperty("--task-composer-dock-height", `${Math.round(dock.getBoundingClientRect().height)}px`);
  }, []);

  const applyProgress = useCallback(
    (rawProgress: number) => {
      const p = clamp(rawProgress, 0, 1);
      progressRef.current = p;

      const takeoverEl = takeoverRef.current;
      const headerEl = headerRef.current;
      const bodyEl = bodyRef.current;
      if (!takeoverEl || !bodyEl) return;

      if (p <= 0.001 || optsRef.current.manualCollapsed) {
        clearInlineScrubStyles();
        if (scrubbedCompactRef.current) {
          scrubbedCompactRef.current = false;
          setScrubbedCompact(false);
        }
        updateLiveDockHeight();
        return;
      }

      if (naturalBodyHeightRef.current <= 0) {
        const renderedH = Math.round(bodyEl.getBoundingClientRect().height);
        naturalBodyHeightRef.current = renderedH > 0 ? renderedH : bodyEl.scrollHeight;
      }
      const naturalH = naturalBodyHeightRef.current;
      if (naturalH <= 0) return;

      const bodyMax = Math.round(naturalH * (1 - p));
      const bodyOpacity = clamp(1 - p * 1.4, 0, 1);
      const nextCompact = p > COMPACT_THRESHOLD;

      if (optsRef.current.mobile && nextCompact) {
        takeoverEl.style.padding = "";
        if (headerEl) headerEl.style.marginBottom = "";
      } else {
        const tokens = spacingTokensRef.current ?? readScrubSpacingTokens(takeoverEl, headerEl);
        spacingTokensRef.current = tokens;
        const padY = Math.round(lerp(tokens.padYExpanded, tokens.padYCompact, p));
        const padX = Math.round(lerp(tokens.padXExpanded, tokens.padXCompact, p));
        const headerMb = Math.round(lerp(tokens.headerMbExpanded, 0, p));
        takeoverEl.style.padding = `${padY}px ${padX}px`;
        if (headerEl && window.getComputedStyle(headerEl).position !== "absolute") {
          headerEl.style.marginBottom = `${headerMb}px`;
        }
      }
      bodyEl.style.maxHeight = `${bodyMax}px`;
      bodyEl.style.opacity = `${bodyOpacity}`;
      bodyEl.style.overflow = "hidden";
      // Keep visible controls interactive until the card reaches compact mode,
      // then make the hidden body inert so keyboard focus cannot enter it.
      bodyEl.style.pointerEvents = nextCompact ? "none" : "auto";
      bodyEl.inert = nextCompact;

      if (nextCompact !== scrubbedCompactRef.current) {
        scrubbedCompactRef.current = nextCompact;
        setScrubbedCompact(nextCompact);
      }
      updateLiveDockHeight();
    },
    [takeoverRef, headerRef, bodyRef, clearInlineScrubStyles, updateLiveDockHeight],
  );

  // Clear inline scrub styles if the user manually collapses or takeover hides
  useEffect(() => {
    if (!active || manualCollapsed) {
      clearInlineScrubStyles();
      if (scrubbedCompactRef.current) {
        scrubbedCompactRef.current = false;
        setScrubbedCompact(false);
      }
    }
  }, [active, manualCollapsed, clearInlineScrubStyles]);

  // Activate overlay dock mode on the enclosing thread and wire scroll/wheel/touch listeners
  useLayoutEffect(() => {
    // Reset per-takeover state BEFORE measuring and syncing scroll position so a new
    // takeover mounting while scrolled up immediately starts at its scrubbed size.
    pinnedExpandedRef.current = false;
    scrubbedCompactRef.current = false;
    naturalBodyHeightRef.current = 0;
    restingDockHeightRef.current = 0;
    progressRef.current = 0;
    spacingTokensRef.current = null;
    setScrubbedCompact(false);
    clearInlineScrubStyles();

    if (!active) return;
    const takeoverEl = takeoverRef.current;
    if (!takeoverEl) return;

    const thread = takeoverEl.closest<HTMLElement>('[data-testid="task-chat-thread"]');
    const dock = takeoverEl.closest<HTMLElement>('[data-testid="task-chat-composer-dock"]');
    const scroller = thread?.querySelector<HTMLElement>('[data-testid="task-chat-scroller"]') ?? null;
    if (!thread || !dock || !scroller) return;

    threadRef.current = thread;
    dockRef.current = dock;
    scrollerRef.current = scroller;
    spacingTokensRef.current = readScrubSpacingTokens(takeoverEl, headerRef.current);

    const measureResting = () => {
      if (optsRef.current.manualCollapsed || progressRef.current > 0.01) return;
      const bodyEl = bodyRef.current;
      if (bodyEl) {
        const renderedH = Math.round(bodyEl.getBoundingClientRect().height);
        const bodyH = renderedH > 0 ? renderedH : bodyEl.scrollHeight;
        if (bodyH > 0) naturalBodyHeightRef.current = Math.max(naturalBodyHeightRef.current, bodyH);
      }
      const dockH = Math.round(dock.getBoundingClientRect().height);
      if (dockH > 0) {
        restingDockHeightRef.current = Math.max(restingDockHeightRef.current, dockH);
        thread.style.setProperty("--task-takeover-resting-dock-height", `${restingDockHeightRef.current}px`);
        thread.style.setProperty("--task-composer-dock-height", `${dockH}px`);
      }
    };

    const wasPinned = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 48;
    measureResting();
    thread.dataset.takeoverScrollScrub = "true";
    // Keep the reader pinned to the bottom when switching into overlay mode at rest.
    if (wasPinned) {
      scroller.scrollTop = scroller.scrollHeight;
    }

    const syncFromScroll = (delta: number) => {
      const s = optsRef.current;
      if (!s.active || s.manualCollapsed) return;

      const dist = Math.max(0, scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight);
      if (dist <= BOTTOM_RESET_PX) {
        pinnedExpandedRef.current = false;
      } else if (delta < UNPIN_SCROLL_DELTA_PX && dist > UNPIN_DISTANCE_PX && pinnedExpandedRef.current) {
        pinnedExpandedRef.current = false;
      }

      if (pinnedExpandedRef.current) {
        if (progressRef.current !== 0) applyProgress(0);
        return;
      }

      if (s.reducedMotion) {
        if (dist > REDUCED_MOTION_COLLAPSE_PX) applyProgress(1);
        else if (dist <= REDUCED_MOTION_RESTORE_PX) applyProgress(0);
        return;
      }

      const range = s.mobile ? MOBILE_SCRUB_DISTANCE_PX : DESKTOP_SCRUB_DISTANCE_PX;
      applyProgress(dist / range);
    };

    let lastScrollTop = scroller.scrollTop;
    let scheduled = false;
    let rafId: number | null = null;

    const onScroll = () => {
      if (scheduled) return;
      scheduled = true;
      rafId = requestAnimationFrame(() => {
        scheduled = false;
        rafId = null;
        const delta = scroller.scrollTop - lastScrollTop;
        lastScrollTop = scroller.scrollTop;
        syncFromScroll(delta);
      });
    };

    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.defaultPrevented) return;
      const deltaPx = wheelDeltaPx(event, scroller);
      if (deltaPx === 0) return;
      if (findAbsorbingScroller(event.target, takeoverEl, deltaPx)) return;
      event.preventDefault();
      scroller.scrollTop += deltaPx;
    };

    // Touch drag passthrough for mobile: dragging down on the takeover card
    // when neither it nor its body can scroll further scrolls the thread up and scrubs the card.
    let touchActive = false;
    let touchStartX = 0;
    let touchStartY = 0;
    let lastTouchY = 0;
    let forwardingTouch = false;
    let touchTarget: EventTarget | null = null;

    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length !== 1) {
        touchActive = false;
        forwardingTouch = false;
        return;
      }
      const touch = event.touches[0]!;
      touchActive = true;
      touchStartX = touch.clientX;
      touchStartY = touch.clientY;
      lastTouchY = touch.clientY;
      forwardingTouch = false;
      touchTarget = event.target;
    };

    const onTouchMove = (event: TouchEvent) => {
      if (!touchActive || event.touches.length !== 1) return;
      const touch = event.touches[0]!;
      const stepY = touch.clientY - lastTouchY;
      lastTouchY = touch.clientY;
      if (stepY === 0) return;

      if (!forwardingTouch) {
        const totalDx = Math.abs(touch.clientX - touchStartX);
        const totalDy = Math.abs(touch.clientY - touchStartY);
        if (totalDy < TOUCH_DRAG_SLOP_PX || totalDy <= totalDx) return;
        // Finger moving down (stepY > 0) scrolls content UP (negative scrollTop delta).
        const scrollDelta = -stepY;
        if (findAbsorbingScroller(touchTarget, takeoverEl, scrollDelta)) {
          touchActive = false;
          return;
        }
        forwardingTouch = true;
      }

      if (event.cancelable) event.preventDefault();
      scroller.scrollTop -= stepY;
    };

    const onTouchEnd = () => {
      touchActive = false;
      forwardingTouch = false;
      touchTarget = null;
    };

    const resizeObserver =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => {
            if (!optsRef.current.manualCollapsed && progressRef.current <= 0.01) {
              measureResting();
            } else {
              updateLiveDockHeight();
            }
          });
    resizeObserver?.observe(dock);

    scroller.addEventListener("scroll", onScroll, { passive: true });
    takeoverEl.addEventListener("wheel", onWheel, { passive: false });
    takeoverEl.addEventListener("touchstart", onTouchStart, { passive: true });
    takeoverEl.addEventListener("touchmove", onTouchMove, { passive: false });
    takeoverEl.addEventListener("touchend", onTouchEnd, { passive: true });
    takeoverEl.addEventListener("touchcancel", onTouchEnd, { passive: true });

    // Apply initial state if the thread is already scrolled away from the bottom
    syncFromScroll(0);

    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      resizeObserver?.disconnect();
      scroller.removeEventListener("scroll", onScroll);
      takeoverEl.removeEventListener("wheel", onWheel);
      takeoverEl.removeEventListener("touchstart", onTouchStart);
      takeoverEl.removeEventListener("touchmove", onTouchMove);
      takeoverEl.removeEventListener("touchend", onTouchEnd);
      takeoverEl.removeEventListener("touchcancel", onTouchEnd);
      delete thread.dataset.takeoverScrollScrub;
      thread.style.removeProperty("--task-takeover-resting-dock-height");
      clearInlineScrubStyles();
      threadRef.current = null;
      dockRef.current = null;
      scrollerRef.current = null;
    };
  }, [active, takeoverKey, takeoverRef, headerRef, bodyRef, applyProgress, clearInlineScrubStyles, updateLiveDockHeight]);

  const expandFromScrub = useCallback(() => {
    pinnedExpandedRef.current = true;
    applyProgress(0);
  }, [applyProgress]);

  const collapseOrScrubAway = useCallback((): boolean => {
    const scroller = scrollerRef.current;
    if (!scroller) return false;
    pinnedExpandedRef.current = false;
    const range = optsRef.current.mobile ? MOBILE_SCRUB_DISTANCE_PX : DESKTOP_SCRUB_DISTANCE_PX;
    if (scroller.scrollTop > 0) {
      scroller.scrollBy({ top: -(range + 20), behavior: optsRef.current.reducedMotion ? "instant" : "smooth" });
      return true;
    }
    return false;
  }, []);

  return {
    scrubbedCompact,
    expandFromScrub,
    collapseOrScrubAway,
  };
}
