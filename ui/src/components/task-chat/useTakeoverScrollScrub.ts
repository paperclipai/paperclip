import { bindScrubLayout } from "@/lib/layout-flag";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";
import { uiRefresh } from "@/lib/ui-refresh";
import { parseCssTimeMs } from "./motion-tokens";

const DESKTOP_SCRUB_DISTANCE_PX = 240;
const MOBILE_SCRUB_DISTANCE_PX = 180;
const COMPACT_THRESHOLD = 0.85;
const REDUCED_MOTION_COLLAPSE_PX = 48;
const REDUCED_MOTION_RESTORE_PX = 16;
const UNPIN_SCROLL_DELTA_PX = -4;
const UNPIN_DISTANCE_PX = 44;
const BOTTOM_RESET_PX = 12;
const TOUCH_DRAG_SLOP_PX = 4;
const FOLD_AFTER_PX = 78;
const BODY_FADE_FRACTION = 0.7;
const BOUNDARY_MOMENTUM_COOLDOWN_MS = 400;

function lastRowEnters(scroller: HTMLElement, dockTop: number): boolean {
  let row = scroller.querySelector(":scope > .paperclip-mobile-thread")?.lastElementChild;
  while (row) {
    const lastQueued = row.querySelector('[data-testid="task-chat-queued-messages-list"]')?.lastElementChild;
    const rect = (lastQueued ?? row).getBoundingClientRect();
    if (rect.height > 0) return rect.top <= dockTop;
    row = row.previousElementSibling;
  }
  return false;
}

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

function isVerticallyScrollable(node: HTMLElement): boolean {
  const style = window.getComputedStyle(node);
  return (
    (style.overflowY === "auto" || style.overflowY === "scroll") &&
    node.scrollHeight > node.clientHeight + 1
  );
}

/**
 * Finds a scrollable element from `start` up through and including `boundary`
 * that should absorb wheel/touch scrolling instead of forwarding to the thread.
 *
 * - Any scrollable descendant strictly inside `boundary` (such as a tool-action
 *   preview or unfolded arguments block) always absorbs scrolling while hovered
 *   so reaching its top or bottom never chains into the background thread or
 *   collapses the decision card.
 * - `boundary` itself absorbs scrolling while it still has remaining travel in
 *   `deltaY`'s direction.
 */
function findAbsorbingScroller(
  start: EventTarget | null,
  boundary: HTMLElement,
  deltaY: number,
): { element: HTMLElement; isBoundary: boolean } | null {
  let node: HTMLElement | null =
    start instanceof HTMLElement
      ? start
      : start instanceof Node
        ? start.parentElement
        : null;
  while (node) {
    if (isVerticallyScrollable(node)) {
      if (node !== boundary) {
        return { element: node, isBoundary: false };
      }
      const atTop = node.scrollTop <= 0;
      const atBottom = node.scrollTop + node.clientHeight >= node.scrollHeight - 1;
      if ((deltaY < 0 && !atTop) || (deltaY > 0 && !atBottom)) {
        return { element: node, isBoundary: true };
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

  const foldedHeightRef = useRef(0);
  const foldAnimationRef = useRef<Animation | null>(null);
  const foldStartRef = useRef<{ height: number; opacity: number; padding: string; headerGap: string } | null>(null);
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
    (rawProgress: number, tween = false) => {
      const p = clamp(rawProgress, 0, 1);
      progressRef.current = p;

      const takeoverEl = takeoverRef.current;
      const headerEl = headerRef.current;
      const bodyEl = bodyRef.current;
      if (!takeoverEl || !bodyEl) return;

      if (tween && !optsRef.current.reducedMotion && typeof takeoverEl.animate === "function") {
        foldStartRef.current = {
          height: takeoverEl.getBoundingClientRect().height,
          opacity: Number(getComputedStyle(bodyEl).opacity),
          padding: getComputedStyle(takeoverEl).padding,
          headerGap: headerEl ? getComputedStyle(headerEl).marginBottom : "0px",
        };
      }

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

  useLayoutEffect(() => {
    const start = foldStartRef.current;
    foldStartRef.current = null;
    const card = takeoverRef.current;
    const body = bodyRef.current;
    if (!card || !body || !active || manualCollapsed) return;
    if (!start || reducedMotion) return;

    const style = getComputedStyle(card);
    const duration = parseCssTimeMs(style.getPropertyValue("--motion-question-fold"));
    if (!(duration > 0)) return;
    const easing = style.getPropertyValue("--motion-ease-question-fold").trim();
    const endHeight = card.getBoundingClientRect().height;
    if (scrubbedCompact) foldedHeightRef.current = endHeight;
    const fold = card.animate(
      [
        { height: `${start.height}px`, padding: start.padding, overflow: "hidden" },
        { height: `${endHeight}px`, padding: style.padding, overflow: "hidden" },
      ],
      { duration, easing },
    );
    foldAnimationRef.current = fold;
    const header = headerRef.current;
    const gap = header?.animate?.(
      [{ marginBottom: start.headerGap }, { marginBottom: getComputedStyle(header).marginBottom }],
      { duration, easing },
    );
    const maxHeight = `${naturalBodyHeightRef.current}px`;
    const fade = body.animate(
      [
        { opacity: start.opacity, maxHeight },
        scrubbedCompact
          ? { opacity: start.opacity, maxHeight, offset: 1 - BODY_FADE_FRACTION }
          : { opacity: 1, maxHeight, offset: BODY_FADE_FRACTION },
        { opacity: scrubbedCompact ? 0 : 1, maxHeight },
      ],
      { duration, easing },
    );
    return () => {
      foldAnimationRef.current = null;
      fold.cancel();
      gap?.cancel();
      fade.cancel();
    };
  }, [active, manualCollapsed, reducedMotion, takeoverKey, scrubbedCompact, takeoverRef, headerRef, bodyRef]);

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
    foldedHeightRef.current = 0;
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

    let expandedCardHeight = 0;
    let availableRoom: number | undefined;
    const measureResting = () => {
      const expanded = !optsRef.current.manualCollapsed && progressRef.current <= 0.01;
      if (uiRefresh) {
        const cardHeight = takeoverEl.getBoundingClientRect().height;
        const otherHeight = Math.round(dock.getBoundingClientRect().height - cardHeight);
        const room = scroller.clientHeight - otherHeight;
        const roomChanged = availableRoom !== room;
        if (roomChanged) {
          availableRoom = room;
          takeoverEl.style.setProperty("--tc-takeover-room", `${room}px`);
        }
        const liveHeight = roomChanged ? takeoverEl.getBoundingClientRect().height : cardHeight;
        const resting = expanded && foldAnimationRef.current?.playState !== "running";
        if (resting) expandedCardHeight = Math.round(liveHeight);
        const spacer = expandedCardHeight + otherHeight;
        if (spacer !== restingDockHeightRef.current) {
          const pinned = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop < 1;
          restingDockHeightRef.current = spacer;
          thread.style.setProperty("--task-takeover-resting-dock-height", `${spacer}px`);
          if (pinned) scroller.scrollTop = scroller.scrollHeight;
        }
        thread.style.setProperty("--task-composer-dock-height", `${Math.round(liveHeight) + otherHeight}px`);
        if (!resting) return;
      } else if (!expanded) {
        updateLiveDockHeight();
        return;
      }
      const bodyEl = bodyRef.current;
      if (bodyEl) {
        const renderedH = Math.round(bodyEl.getBoundingClientRect().height);
        const bodyH = renderedH > 0 ? renderedH : bodyEl.scrollHeight;
        if (bodyH > 0) naturalBodyHeightRef.current = Math.max(naturalBodyHeightRef.current, bodyH);
      }
      if (uiRefresh) return;
      const dockH = Math.round(dock.getBoundingClientRect().height);
      if (dockH > 0) {
        restingDockHeightRef.current = Math.max(restingDockHeightRef.current, dockH);
        thread.style.setProperty("--task-takeover-resting-dock-height", `${restingDockHeightRef.current}px`);
        thread.style.setProperty("--task-composer-dock-height", `${dockH}px`);
      }
    };

    const wasPinned = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 48;
    if (!uiRefresh) measureResting();
    thread.dataset.takeoverScrollScrub = "true";
    const releaseLayout = bindScrubLayout(thread);
    if (uiRefresh) measureResting();
    // Keep the reader pinned to the bottom when switching into overlay mode at rest.
    if (wasPinned) {
      scroller.scrollTop = scroller.scrollHeight;
    }

    let upwardTravel = 0;
    let foldTimer: number | undefined;
    const cancelFold = () => {
      window.clearTimeout(foldTimer);
      foldTimer = undefined;
    };
    const fold = () => {
      foldTimer = undefined;
      upwardTravel = 0;
      if (optsRef.current.manualCollapsed || scrubbedCompactRef.current) return;
      flushSync(() => applyProgress(1, true));
    };

    const syncTimedCard = (delta: number, dist: number) => {
      if (delta < 0) {
        if (scrubbedCompactRef.current || foldTimer !== undefined) return;
        upwardTravel -= delta;
        if (upwardTravel < FOLD_AFTER_PX) return;
        const delay = parseCssTimeMs(getComputedStyle(takeoverEl).getPropertyValue("--motion-question-fold-delay"));
        if (optsRef.current.reducedMotion || delay <= 0) fold();
        else foldTimer = window.setTimeout(fold, delay);
      } else if (delta > 0) {
        upwardTravel = 0;
        if (foldTimer !== undefined) cancelFold();
        if (!scrubbedCompactRef.current) return;
        const remainingFold = foldAnimationRef.current?.playState === "running"
          ? takeoverEl.getBoundingClientRect().height - foldedHeightRef.current
          : 0;
        const dockTop = dock.getBoundingClientRect().top + remainingFold;
        if (dist < 1 || lastRowEnters(scroller, dockTop)) {
          flushSync(() => applyProgress(0, true));
        }
      }
    };

    const syncFromScroll = (delta: number, initial = false) => {
      const s = optsRef.current;
      if (!s.active || s.manualCollapsed) return;

      const dist = Math.max(0, scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight);
      if (uiRefresh) {
        if (dist < 1 && delta < 0) return;
        if (initial) {
          if (dist >= FOLD_AFTER_PX) applyProgress(1);
        } else {
          syncTimedCard(delta, dist);
        }
        return;
      }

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

    const readScroll = () => {
      const delta = scroller.scrollTop - lastScrollTop;
      lastScrollTop = scroller.scrollTop;
      syncFromScroll(delta);
    };

    const onScroll = () => {
      if (uiRefresh) return readScroll();
      if (scheduled) return;
      scheduled = true;
      rafId = requestAnimationFrame(() => {
        scheduled = false;
        rafId = null;
        readScroll();
      });
    };

    let lastBoundaryScroll: { direction: -1 | 1; at: number } | null = null;

    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.defaultPrevented) return;
      const deltaPx = wheelDeltaPx(event, scroller);
      if (deltaPx === 0) return;
      const direction: -1 | 1 = deltaPx < 0 ? -1 : 1;
      const absorbing = findAbsorbingScroller(event.target, takeoverEl, deltaPx);
      if (absorbing) {
        if (absorbing.isBoundary) {
          lastBoundaryScroll = { direction, at: Date.now() };
        }
        return;
      }
      if (
        isVerticallyScrollable(takeoverEl) &&
        lastBoundaryScroll &&
        lastBoundaryScroll.direction === direction &&
        Date.now() - lastBoundaryScroll.at < BOUNDARY_MOMENTUM_COOLDOWN_MS
      ) {
        lastBoundaryScroll.at = Date.now();
        return;
      }
      lastBoundaryScroll = null;
      event.preventDefault();
      scroller.scrollTop += deltaPx;
    };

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

    const resizeObserver = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measureResting);
    resizeObserver?.observe(dock);
    if (uiRefresh) resizeObserver?.observe(scroller);

    scroller.addEventListener("scroll", onScroll, { passive: true });
    takeoverEl.addEventListener("wheel", onWheel, { passive: false });
    takeoverEl.addEventListener("touchstart", onTouchStart, { passive: true });
    takeoverEl.addEventListener("touchmove", onTouchMove, { passive: false });
    takeoverEl.addEventListener("touchend", onTouchEnd, { passive: true });
    takeoverEl.addEventListener("touchcancel", onTouchEnd, { passive: true });

    syncFromScroll(0, true);

    return () => {
      cancelFold();
      if (rafId !== null) cancelAnimationFrame(rafId);
      resizeObserver?.disconnect();
      scroller.removeEventListener("scroll", onScroll);
      takeoverEl.removeEventListener("wheel", onWheel);
      takeoverEl.removeEventListener("touchstart", onTouchStart);
      takeoverEl.removeEventListener("touchmove", onTouchMove);
      takeoverEl.removeEventListener("touchend", onTouchEnd);
      takeoverEl.removeEventListener("touchcancel", onTouchEnd);
      releaseLayout?.();
      delete thread.dataset.takeoverScrollScrub;
      if (uiRefresh) takeoverEl.style.removeProperty("--tc-takeover-room");
      thread.style.removeProperty("--task-takeover-resting-dock-height");
      clearInlineScrubStyles();
      threadRef.current = null;
      dockRef.current = null;
      scrollerRef.current = null;
    };
  }, [active, takeoverKey, takeoverRef, headerRef, bodyRef, applyProgress, clearInlineScrubStyles, updateLiveDockHeight]);

  const expandFromScrub = useCallback(() => {
    pinnedExpandedRef.current = !uiRefresh;
    applyProgress(0, uiRefresh);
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
