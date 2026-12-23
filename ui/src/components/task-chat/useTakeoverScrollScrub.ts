import { bindScrubLayout } from "@/lib/layout-flag";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { uiRefresh } from "@/lib/ui-refresh";

const COMPACT_THRESHOLD = 0.95;
const REDUCED_MOTION_COLLAPSE_PX = 24;
const REDUCED_MOTION_RESTORE_PX = 12;
const UNPIN_SCROLL_DELTA_PX = -4;
const UNPIN_DISTANCE_PX = 44;
const BOTTOM_RESET_PX = 12;
const TOUCH_DRAG_SLOP_PX = 4;
const BOUNDARY_MOMENTUM_COOLDOWN_MS = 400;

interface ScrubSpacingTokens {
  padYExpanded: number;
  padXExpanded: number;
  padYCompact: number;
  padXCompact: number;
  headerMbExpanded: number;
  headerIsAbsolute: boolean;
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
  const headerIsAbsolute = headerStyle?.position === "absolute";
  const computedPadY = Number.parseFloat(cardStyle.paddingTop) || 0;
  const computedPadX = Number.parseFloat(cardStyle.paddingLeft) || 0;
  const computedHeaderMb = headerStyle && !headerIsAbsolute
    ? Number.parseFloat(headerStyle.marginBottom) || 0
    : 0;

  const padYExpanded = resolveCssLengthPx(takeoverEl, "--tc-takeover-pad-expanded", computedPadY);
  const padXExpanded = resolveCssLengthPx(takeoverEl, "--tc-takeover-pad-expanded", computedPadX);
  const padYCompact = resolveCssLengthPx(takeoverEl, "--tc-takeover-pad-y-compact", Math.round(padYExpanded * 0.55));
  const padXCompact = resolveCssLengthPx(takeoverEl, "--tc-takeover-pad-x-compact", Math.round(padXExpanded * 0.78));
  const headerMbExpanded = headerIsAbsolute
    ? 0
    : resolveCssLengthPx(takeoverEl, "--tc-takeover-header-mb-expanded", computedHeaderMb);

  return {
    padYExpanded,
    padXExpanded,
    padYCompact,
    padXCompact,
    headerMbExpanded,
    headerIsAbsolute,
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

type ScrollAbsorption = "descendant-scroll" | "descendant-boundary" | "boundary" | null;

function isVerticallyScrollable(node: HTMLElement): boolean {
  const style = window.getComputedStyle(node);
  return (
    (style.overflowY === "auto" || style.overflowY === "scroll") &&
    node.scrollHeight > node.clientHeight + 1
  );
}

function findAbsorbingScroller(
  start: EventTarget | null,
  boundary: HTMLElement,
  deltaY: number,
): ScrollAbsorption {
  let node: HTMLElement | null =
    start instanceof HTMLElement
      ? start
      : start instanceof Node
        ? start.parentElement
        : null;
  while (node) {
    if (isVerticallyScrollable(node)) {
      const atTop = node.scrollTop <= 0;
      const atBottom = node.scrollTop + node.clientHeight >= node.scrollHeight - 1;
      const canScrollInDirection = (deltaY < 0 && !atTop) || (deltaY > 0 && !atBottom);
      if (node !== boundary) {
        return canScrollInDirection ? "descendant-scroll" : "descendant-boundary";
      }
      if (canScrollInDirection) {
        return "boundary";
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
  scrubbedCompact: boolean;
  expandFromScrub: () => void;
  collapseOrScrubAway: () => boolean;
}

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
  const shrinkRangeRef = useRef(0);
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

  const computeShrinkRange = useCallback((bodyH: number, tokens: ScrubSpacingTokens | null): number => {
    const padDelta = tokens
      ? 2 * Math.max(0, tokens.padYExpanded - tokens.padYCompact) + (tokens.headerIsAbsolute ? 0 : tokens.headerMbExpanded)
      : 0;
    return Math.max(1, bodyH + padDelta);
  }, []);

  const applyProgress = useCallback(
    (rawProgress: number) => {
      const p = clamp(rawProgress, 0, 1);
      progressRef.current = p;

      const takeoverEl = takeoverRef.current;
      const headerEl = headerRef.current;
      const bodyEl = bodyRef.current;
      const thread = threadRef.current;
      if (!takeoverEl || !bodyEl) return;

      if (p <= 0.001 || optsRef.current.manualCollapsed) {
        clearInlineScrubStyles();
        if (scrubbedCompactRef.current) {
          scrubbedCompactRef.current = false;
          setScrubbedCompact(false);
        }
        if (thread && restingDockHeightRef.current > 0) {
          thread.style.setProperty("--task-composer-dock-height", `${restingDockHeightRef.current}px`);
        }
        return;
      }

      if (naturalBodyHeightRef.current <= 0) {
        const renderedH = Math.round(bodyEl.getBoundingClientRect().height);
        naturalBodyHeightRef.current = renderedH > 0 ? renderedH : bodyEl.scrollHeight;
        shrinkRangeRef.current = computeShrinkRange(naturalBodyHeightRef.current, spacingTokensRef.current);
      }
      const naturalH = naturalBodyHeightRef.current;
      if (naturalH <= 0) return;

      const bodyMax = Math.round(naturalH * (1 - p));
      const bodyOpacity = clamp(1 - p * 1.4, 0, 1);
      const nextCompact = p >= COMPACT_THRESHOLD;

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
        if (headerEl && !tokens.headerIsAbsolute) {
          headerEl.style.marginBottom = `${headerMb}px`;
        }
      }
      bodyEl.style.maxHeight = `${bodyMax}px`;
      bodyEl.style.opacity = `${bodyOpacity}`;
      bodyEl.style.overflow = "hidden";
      bodyEl.style.pointerEvents = nextCompact ? "none" : "auto";
      bodyEl.inert = nextCompact;

      if (nextCompact !== scrubbedCompactRef.current) {
        scrubbedCompactRef.current = nextCompact;
        setScrubbedCompact(nextCompact);
      }
      if (thread && restingDockHeightRef.current > 0) {
        const liveDockH = Math.max(0, restingDockHeightRef.current - Math.round(p * shrinkRangeRef.current));
        thread.style.setProperty("--task-composer-dock-height", `${liveDockH}px`);
      }
    },
    [takeoverRef, headerRef, bodyRef, clearInlineScrubStyles, computeShrinkRange],
  );

  useEffect(() => {
    if (!active || manualCollapsed) {
      clearInlineScrubStyles();
      if (scrubbedCompactRef.current) {
        scrubbedCompactRef.current = false;
        setScrubbedCompact(false);
      }
    }
  }, [active, manualCollapsed, clearInlineScrubStyles]);

  useLayoutEffect(() => {
    pinnedExpandedRef.current = false;
    scrubbedCompactRef.current = false;
    naturalBodyHeightRef.current = 0;
    shrinkRangeRef.current = 0;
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
    let lastOtherHeight = -1;
    let availableRoom: number | undefined;
    const measureResting = () => {
      const expanded = !optsRef.current.manualCollapsed && progressRef.current <= 0.001;

      if (uiRefresh) {
        const cardHeight = takeoverEl.getBoundingClientRect().height;
        const otherHeight = Math.round(dock.getBoundingClientRect().height - cardHeight);
        if (!expanded && otherHeight === lastOtherHeight) return;
        lastOtherHeight = otherHeight;

        const room = scroller.clientHeight - otherHeight;
        const roomChanged = availableRoom !== room;
        if (roomChanged) {
          availableRoom = room;
          takeoverEl.style.setProperty("--tc-takeover-room", `${room}px`);
        }
        const liveHeight = roomChanged ? takeoverEl.getBoundingClientRect().height : cardHeight;
        if (expanded) expandedCardHeight = Math.round(liveHeight);
        const spacer = expandedCardHeight + otherHeight;
        if (spacer > 0 && spacer !== restingDockHeightRef.current) {
          const pinned = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop < 1;
          restingDockHeightRef.current = spacer;
          thread.style.setProperty("--task-takeover-resting-dock-height", `${spacer}px`);
          if (expanded) {
            thread.style.setProperty("--task-composer-dock-height", `${spacer}px`);
          }
          if (pinned) scroller.scrollTop = scroller.scrollHeight;
        }
        if (!expanded) return;
      } else if (!expanded) {
        return;
      }

      const bodyEl = bodyRef.current;
      if (bodyEl) {
        const renderedH = Math.round(bodyEl.getBoundingClientRect().height);
        const bodyH = renderedH > 0 ? renderedH : bodyEl.scrollHeight;
        if (bodyH > 0) {
          naturalBodyHeightRef.current = bodyH;
          shrinkRangeRef.current = computeShrinkRange(bodyH, spacingTokensRef.current);
        }
      }

      if (!uiRefresh) {
        const dockH = Math.round(dock.getBoundingClientRect().height);
        if (dockH > 0 && dockH !== restingDockHeightRef.current) {
          const pinned = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop < 1;
          restingDockHeightRef.current = dockH;
          thread.style.setProperty("--task-takeover-resting-dock-height", `${dockH}px`);
          thread.style.setProperty("--task-composer-dock-height", `${dockH}px`);
          if (pinned) scroller.scrollTop = scroller.scrollHeight;
        }
      }
    };

    const wasPinned = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 48;
    if (!uiRefresh) measureResting();
    thread.dataset.takeoverScrollScrub = "true";
    const releaseLayout = bindScrubLayout(thread);
    if (uiRefresh) measureResting();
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

      if (shrinkRangeRef.current <= 0) {
        const bodyEl = bodyRef.current;
        if (bodyEl) {
          const renderedH = Math.round(bodyEl.getBoundingClientRect().height);
          const bodyH = renderedH > 0 ? renderedH : bodyEl.scrollHeight;
          if (bodyH > 0) {
            naturalBodyHeightRef.current = bodyH;
            shrinkRangeRef.current = computeShrinkRange(bodyH, spacingTokensRef.current);
          }
        }
      }
      const range = shrinkRangeRef.current > 0 ? shrinkRangeRef.current : 1;
      applyProgress(dist / range);
    };

    let lastScrollTop = scroller.scrollTop;

    const onScroll = () => {
      const delta = scroller.scrollTop - lastScrollTop;
      lastScrollTop = scroller.scrollTop;
      syncFromScroll(delta);
    };

    let lastBoundaryScroll: { direction: -1 | 1; at: number } | null = null;

    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.defaultPrevented) return;
      const deltaPx = wheelDeltaPx(event, scroller);
      if (deltaPx === 0) return;
      const direction: -1 | 1 = deltaPx < 0 ? -1 : 1;
      const absorbing = findAbsorbingScroller(event.target, takeoverEl, deltaPx);
      if (absorbing === "descendant-boundary") {
        event.preventDefault();
        return;
      }
      if (absorbing) {
        if (absorbing === "boundary") {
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
    resizeObserver?.observe(scroller);

    scroller.addEventListener("scroll", onScroll, { passive: true });
    takeoverEl.addEventListener("wheel", onWheel, { passive: false });
    takeoverEl.addEventListener("touchstart", onTouchStart, { passive: true });
    takeoverEl.addEventListener("touchmove", onTouchMove, { passive: false });
    takeoverEl.addEventListener("touchend", onTouchEnd, { passive: true });
    takeoverEl.addEventListener("touchcancel", onTouchEnd, { passive: true });

    syncFromScroll(0);

    return () => {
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
  }, [active, takeoverKey, takeoverRef, headerRef, bodyRef, applyProgress, clearInlineScrubStyles, computeShrinkRange]);

  const expandFromScrub = useCallback(() => {
    pinnedExpandedRef.current = true;
    applyProgress(0);
  }, [applyProgress]);

  const collapseOrScrubAway = useCallback((): boolean => {
    const scroller = scrollerRef.current;
    if (!scroller) return false;
    pinnedExpandedRef.current = false;
    const range = shrinkRangeRef.current > 0 ? shrinkRangeRef.current : 240;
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
