import { bindScrubLayout } from "@/lib/layout-flag";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { uiRefresh } from "@/lib/ui-refresh";

const COMPACT_THRESHOLD = 0.99;
const MOBILE_COMPACT_MIN_HEIGHT_PX = 66;
const REDUCED_MOTION_COLLAPSE_PX = 24;
const REDUCED_MOTION_RESTORE_PX = 12;
const UNPIN_SCROLL_DELTA_PX = -4;
const UNPIN_DISTANCE_PX = 44;
const BOTTOM_RESET_PX = 12;
const BOTTOM_EPSILON_PX = 2;
const TOUCH_DRAG_SLOP_PX = 4;
const BOUNDARY_MOMENTUM_COOLDOWN_MS = 400;

interface ScrubSpacingTokens {
  padYExpanded: number;
  padXExpanded: number;
  padYCompact: number;
  padXCompact: number;
  headerMbExpanded: number;
  headerIsAbsolute: boolean;
  borderY: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function lerp(start: number, end: number, t: number): number {
  return start + (end - start) * t;
}

function formatPx(value: number): string {
  return `${Math.round(value * 100) / 100}px`;
}

function entryBlockHeight(entry: ResizeObserverEntry | undefined): number | null {
  if (!entry) return null;
  const borderBox = Array.isArray(entry.borderBoxSize) ? entry.borderBoxSize[0] : entry.borderBoxSize;
  if (borderBox && Number.isFinite(borderBox.blockSize) && borderBox.blockSize > 0) {
    return borderBox.blockSize;
  }
  const rectH = entry.contentRect?.height;
  return Number.isFinite(rectH) && rectH > 0 ? rectH : null;
}

function findScrollToBottomButton(scroller: HTMLElement | null): HTMLElement | null {
  let sibling = scroller?.nextElementSibling ?? null;
  while (sibling) {
    if (sibling instanceof HTMLButtonElement) return sibling;
    sibling = sibling.nextElementSibling;
  }
  return null;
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
  const borderY = (Number.parseFloat(cardStyle.borderTopWidth) || 0) + (Number.parseFloat(cardStyle.borderBottomWidth) || 0);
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
    borderY,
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
  let hitDescendantBoundary = false;
  while (node) {
    if (isVerticallyScrollable(node)) {
      const atTop = node.scrollTop <= 0;
      const atBottom = node.scrollTop + node.clientHeight >= node.scrollHeight - 1;
      const canScrollInDirection = (deltaY < 0 && !atTop) || (deltaY > 0 && !atBottom);
      if (node !== boundary) {
        if (canScrollInDirection) {
          return "descendant-scroll";
        }
        hitDescendantBoundary = true;
      } else if (canScrollInDirection) {
        return "boundary";
      }
    }
    if (node === boundary) break;
    node = node.parentElement;
  }
  return hitDescendantBoundary ? "descendant-boundary" : null;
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
  const expandedCardHeightRef = useRef(0);
  const compactCardHeightRef = useRef(0);
  const naturalBodyHeightRef = useRef(0);
  const shrinkRangeRef = useRef(0);
  const restingDockHeightRef = useRef(0);
  const lastThreadDockHeightRef = useRef<number | null>(null);
  const progressRef = useRef(0);
  const spacingTokensRef = useRef<ScrubSpacingTokens | null>(null);
  const scrollerRef = useRef<HTMLElement | null>(null);
  const threadRef = useRef<HTMLElement | null>(null);
  const dockRef = useRef<HTMLElement | null>(null);

  const optsRef = useRef({ active, mobile, reducedMotion, manualCollapsed });
  optsRef.current = { active, mobile, reducedMotion, manualCollapsed };

  const setThreadDockHeight = useCallback((thread: HTMLElement | null, heightPx: number) => {
    const rounded = Math.round(heightPx);
    if (!thread || rounded <= 0 || lastThreadDockHeightRef.current === rounded) return;
    lastThreadDockHeightRef.current = rounded;
    thread.style.setProperty("--task-composer-dock-height", `${rounded}px`);
  }, []);

  const clearInlineScrubStyles = useCallback(() => {
    const takeoverEl = takeoverRef.current;
    const headerEl = headerRef.current;
    const bodyEl = bodyRef.current;
    if (takeoverEl) {
      takeoverEl.style.padding = "";
      takeoverEl.style.maxHeight = "";
      takeoverEl.style.overflow = "";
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
    const scrollBtn = findScrollToBottomButton(scrollerRef.current);
    scrollBtn?.style.removeProperty("--task-composer-dock-height");
  }, [takeoverRef, headerRef, bodyRef]);

  const measureCardRange = useCallback((
    takeoverEl: HTMLElement,
    headerEl: HTMLElement | null,
    bodyEl: HTMLElement | null,
    tokens: ScrubSpacingTokens | null,
  ) => {
    const cardH = takeoverEl.getBoundingClientRect().height;
    const bodyRenderedH = bodyEl ? bodyEl.getBoundingClientRect().height : 0;
    const bodyH = bodyRenderedH > 0 ? bodyRenderedH : (bodyEl?.scrollHeight ?? 0);
    const headerH = headerEl ? headerEl.getBoundingClientRect().height : 0;
    const padYCompact = tokens?.padYCompact ?? 0;
    const borderY = tokens?.borderY ?? 0;

    let compactH = headerH > 0
      ? headerH + 2 * padYCompact + borderY
      : cardH > 0 && bodyH > 0 && cardH > bodyH
        ? Math.max(0, cardH - bodyH)
        : 0;
    if (optsRef.current.mobile && compactH > 0) {
      compactH = Math.max(compactH, MOBILE_COMPACT_MIN_HEIGHT_PX);
    }

    if (cardH > 0) {
      expandedCardHeightRef.current = cardH;
      compactCardHeightRef.current = Math.min(compactH, cardH);
    }
    if (bodyH > 0) {
      naturalBodyHeightRef.current = bodyH;
    }

    const cardDelta = expandedCardHeightRef.current - compactCardHeightRef.current;
    if (cardDelta > 0) {
      shrinkRangeRef.current = cardDelta;
    } else if (bodyH > 0) {
      const padDelta = tokens
        ? 2 * Math.max(0, tokens.padYExpanded - tokens.padYCompact) + (tokens.headerIsAbsolute ? 0 : tokens.headerMbExpanded)
        : 0;
      shrinkRangeRef.current = Math.max(1, bodyH + padDelta);
    }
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
        const liveDockH = optsRef.current.manualCollapsed
          ? (dockRef.current?.getBoundingClientRect().height ?? 0)
          : restingDockHeightRef.current;
        setThreadDockHeight(thread, liveDockH);
        return;
      }

      if (shrinkRangeRef.current <= 0) {
        measureCardRange(takeoverEl, headerEl, bodyEl, spacingTokensRef.current);
      }
      const shrinkRange = shrinkRangeRef.current;
      if (shrinkRange <= 0) return;

      const nextCompact = p >= COMPACT_THRESHOLD;
      const bodyOpacity = nextCompact ? 0 : clamp(1 - p * 1.4, 0, 1);
      const bodyInert = nextCompact || bodyOpacity <= 0.01;
      const expandedCardH = expandedCardHeightRef.current;
      const compactCardH = compactCardHeightRef.current;
      const targetCardH = expandedCardH > 0
        ? lerp(expandedCardH, compactCardH, p)
        : 0;

      if (nextCompact) {
        takeoverEl.style.maxHeight = "";
        takeoverEl.style.overflow = "";
        if (optsRef.current.mobile) {
          takeoverEl.style.padding = "";
          if (headerEl) headerEl.style.marginBottom = "";
        } else {
          const tokens = spacingTokensRef.current ?? readScrubSpacingTokens(takeoverEl, headerEl);
          spacingTokensRef.current = tokens;
          takeoverEl.style.padding = `${formatPx(tokens.padYCompact)} ${formatPx(tokens.padXExpanded)}`;
          if (headerEl && !tokens.headerIsAbsolute) {
            headerEl.style.marginBottom = "0px";
          }
        }
        bodyEl.style.maxHeight = "0px";
      } else {
        const tokens = spacingTokensRef.current ?? readScrubSpacingTokens(takeoverEl, headerEl);
        spacingTokensRef.current = tokens;
        const padY = lerp(tokens.padYExpanded, tokens.padYCompact, p);
        const headerMb = lerp(tokens.headerMbExpanded, 0, p);
        takeoverEl.style.padding = `${formatPx(padY)} ${formatPx(tokens.padXExpanded)}`;
        if (targetCardH > 0) {
          takeoverEl.style.maxHeight = formatPx(targetCardH);
          takeoverEl.style.overflow = "hidden";
        }
        if (headerEl && !tokens.headerIsAbsolute) {
          headerEl.style.marginBottom = formatPx(headerMb);
        }
        const remainingBodyMax = targetCardH > 0
          ? Math.max(0, targetCardH - compactCardH)
          : naturalBodyHeightRef.current * (1 - p);
        bodyEl.style.maxHeight = formatPx(remainingBodyMax);
      }

      bodyEl.style.opacity = `${Math.round(bodyOpacity * 1000) / 1000}`;
      bodyEl.style.overflow = "hidden";
      bodyEl.style.pointerEvents = bodyInert ? "none" : "auto";
      bodyEl.inert = bodyInert;

      if (nextCompact !== scrubbedCompactRef.current) {
        scrubbedCompactRef.current = nextCompact;
        setScrubbedCompact(nextCompact);
      }
      if (restingDockHeightRef.current > 0) {
        const liveDockH = Math.max(0, restingDockHeightRef.current - p * shrinkRange);
        const scrollBtn = findScrollToBottomButton(scrollerRef.current);
        if (nextCompact) {
          scrollBtn?.style.removeProperty("--task-composer-dock-height");
          setThreadDockHeight(thread, liveDockH);
        } else if (scrollBtn) {
          scrollBtn.style.setProperty("--task-composer-dock-height", formatPx(liveDockH));
        }
      }
    },
    [takeoverRef, headerRef, bodyRef, clearInlineScrubStyles, measureCardRange, setThreadDockHeight],
  );

  useEffect(() => {
    if (!active || manualCollapsed) {
      clearInlineScrubStyles();
      if (scrubbedCompactRef.current) {
        scrubbedCompactRef.current = false;
        setScrubbedCompact(false);
      }
      if (active && manualCollapsed && threadRef.current && dockRef.current) {
        setThreadDockHeight(threadRef.current, dockRef.current.getBoundingClientRect().height);
      }
    }
  }, [active, manualCollapsed, clearInlineScrubStyles, setThreadDockHeight]);

  useLayoutEffect(() => {
    pinnedExpandedRef.current = false;
    scrubbedCompactRef.current = false;
    expandedCardHeightRef.current = 0;
    compactCardHeightRef.current = 0;
    naturalBodyHeightRef.current = 0;
    shrinkRangeRef.current = 0;
    restingDockHeightRef.current = 0;
    lastThreadDockHeightRef.current = null;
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

    let lastOtherHeight = -1;
    let lastObservedDockHeight = 0;
    let lastObservedCardHeight = 0;
    let availableRoom: number | undefined;
    const syncScrollButtonHeight = () => {
      const p = progressRef.current;
      if (optsRef.current.manualCollapsed || p <= 0.001 || p >= COMPACT_THRESHOLD || restingDockHeightRef.current <= 0) {
        return;
      }
      const scrollBtn = findScrollToBottomButton(scroller);
      if (!scrollBtn) return;
      const liveDockH = Math.max(0, restingDockHeightRef.current - p * shrinkRangeRef.current);
      scrollBtn.style.setProperty("--task-composer-dock-height", formatPx(liveDockH));
    };

    const measureResting = (entries?: ResizeObserverEntry[]) => {
      const p = progressRef.current;
      const expanded = !optsRef.current.manualCollapsed && p <= 0.001;
      const midScrub = !optsRef.current.manualCollapsed && p > 0.001 && p < COMPACT_THRESHOLD;
      if (midScrub) {
        if (!entries || entries.length === 0) return;
        const dockH = entryBlockHeight(entries.find((entry) => entry.target === dock));
        const cardH = entryBlockHeight(entries.find((entry) => entry.target === takeoverEl));
        if (dockH !== null) lastObservedDockHeight = dockH;
        if (cardH !== null) lastObservedCardHeight = cardH;
        if (lastObservedDockHeight <= 0 || lastObservedCardHeight <= 0 || lastOtherHeight < 0) return;
        const actualOtherH = Math.round(lastObservedDockHeight - lastObservedCardHeight);
        if (Math.abs(actualOtherH - lastOtherHeight) <= 1) return;
        lastOtherHeight = actualOtherH;
        const spacer = Math.round(expandedCardHeightRef.current + actualOtherH);
        if (spacer > 0 && spacer !== restingDockHeightRef.current) {
          restingDockHeightRef.current = spacer;
          thread.style.setProperty("--task-takeover-resting-dock-height", `${spacer}px`);
          syncScrollButtonHeight();
        }
        return;
      }

      const cardHeight = takeoverEl.getBoundingClientRect().height;
      const dockHeight = dock.getBoundingClientRect().height;
      lastObservedCardHeight = cardHeight;
      lastObservedDockHeight = dockHeight;
      const otherHeight = Math.round(dockHeight - cardHeight);

      if (optsRef.current.manualCollapsed) {
        setThreadDockHeight(thread, dockHeight);
        return;
      }

      if (uiRefresh) {
        if (!expanded && otherHeight === lastOtherHeight) return;
        lastOtherHeight = otherHeight;

        const dockBottom = Number.parseFloat(getComputedStyle(dock).bottom) || 0;
        const room = Math.max(0, scroller.clientHeight - otherHeight - dockBottom);
        const roomChanged = availableRoom !== room;
        if (roomChanged) {
          availableRoom = room;
          takeoverEl.style.setProperty("--tc-takeover-room", `${room}px`);
        }
        const liveHeight = roomChanged ? takeoverEl.getBoundingClientRect().height : cardHeight;
        if (expanded) {
          measureCardRange(takeoverEl, headerRef.current, bodyRef.current, spacingTokensRef.current);
          if (liveHeight > 0) {
            expandedCardHeightRef.current = liveHeight;
            const delta = expandedCardHeightRef.current - compactCardHeightRef.current;
            if (delta > 0) shrinkRangeRef.current = delta;
          }
        }
        const spacer = Math.round(expandedCardHeightRef.current + otherHeight);
        if (spacer > 0 && spacer !== restingDockHeightRef.current) {
          const pinned = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= BOTTOM_EPSILON_PX;
          restingDockHeightRef.current = spacer;
          thread.style.setProperty("--task-takeover-resting-dock-height", `${spacer}px`);
          if (pinned) scroller.scrollTop = scroller.scrollHeight;
        }
        setThreadDockHeight(thread, liveHeight + otherHeight);
        return;
      }

      if (!expanded) {
        if (otherHeight !== lastOtherHeight) {
          lastOtherHeight = otherHeight;
          setThreadDockHeight(thread, dockHeight);
        }
        return;
      }

      lastOtherHeight = otherHeight;
      measureCardRange(takeoverEl, headerRef.current, bodyRef.current, spacingTokensRef.current);
      const dockH = Math.round(dockHeight);
      if (dockH > 0 && dockH !== restingDockHeightRef.current) {
        const pinned = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= BOTTOM_EPSILON_PX;
        restingDockHeightRef.current = dockH;
        thread.style.setProperty("--task-takeover-resting-dock-height", `${dockH}px`);
        setThreadDockHeight(thread, dockH);
        if (pinned) scroller.scrollTop = scroller.scrollHeight;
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

      const rawDist = Math.max(0, scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight);
      const dist = rawDist <= BOTTOM_EPSILON_PX ? 0 : rawDist;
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
        measureCardRange(takeoverEl, headerRef.current, bodyRef.current, spacingTokensRef.current);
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

    const bodyEl = bodyRef.current;
    let pointerPressActive = false;
    let pendingFocusExpand = false;
    let focusExpandTimer: number | null = null;

    const clearFocusExpandTimer = () => {
      if (focusExpandTimer !== null) {
        window.clearTimeout(focusExpandTimer);
        focusExpandTimer = null;
      }
    };

    const expandBodyFromFocus = () => {
      if (progressRef.current > 0.001 && !optsRef.current.manualCollapsed) {
        pinnedExpandedRef.current = true;
        applyProgress(0);
      }
    };

    const onBodyPointerDown = () => {
      if (!pointerPressActive) {
        pointerPressActive = true;
        pendingFocusExpand = false;
      }
      clearFocusExpandTimer();
    };

    const onBodyFocusIn = () => {
      if (progressRef.current > 0.001 && !optsRef.current.manualCollapsed) {
        if (pointerPressActive) {
          pendingFocusExpand = true;
        } else {
          expandBodyFromFocus();
        }
      }
    };

    const onBodyClick = () => {
      pointerPressActive = false;
      if (pendingFocusExpand) {
        pendingFocusExpand = false;
        clearFocusExpandTimer();
        expandBodyFromFocus();
      }
    };

    const onWindowPointerEnd = () => {
      if (!pointerPressActive) return;
      pointerPressActive = false;
      if (pendingFocusExpand) {
        clearFocusExpandTimer();
        focusExpandTimer = window.setTimeout(() => {
          focusExpandTimer = null;
          if (!pendingFocusExpand) return;
          pendingFocusExpand = false;
          expandBodyFromFocus();
        }, 0);
      }
    };

    const resizeObserver = typeof ResizeObserver === "undefined"
      ? null
      : new ResizeObserver((entries) => measureResting(entries));
    resizeObserver?.observe(dock);
    resizeObserver?.observe(takeoverEl);
    resizeObserver?.observe(scroller);

    const scrollerParent = scroller.parentElement;
    const mutationObserver = typeof MutationObserver === "undefined" || !scrollerParent
      ? null
      : new MutationObserver(() => syncScrollButtonHeight());
    if (scrollerParent) {
      mutationObserver?.observe(scrollerParent, { childList: true });
    }

    scroller.addEventListener("scroll", onScroll, { passive: true });
    takeoverEl.addEventListener("wheel", onWheel, { passive: false });
    takeoverEl.addEventListener("touchstart", onTouchStart, { passive: true });
    takeoverEl.addEventListener("touchmove", onTouchMove, { passive: false });
    takeoverEl.addEventListener("touchend", onTouchEnd, { passive: true });
    takeoverEl.addEventListener("touchcancel", onTouchEnd, { passive: true });
    bodyEl?.addEventListener("pointerdown", onBodyPointerDown);
    bodyEl?.addEventListener("mousedown", onBodyPointerDown);
    bodyEl?.addEventListener("focusin", onBodyFocusIn);
    bodyEl?.addEventListener("click", onBodyClick);
    window.addEventListener("pointerup", onWindowPointerEnd);
    window.addEventListener("mouseup", onWindowPointerEnd);
    window.addEventListener("pointercancel", onWindowPointerEnd);

    syncFromScroll(0);

    return () => {
      clearFocusExpandTimer();
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      scroller.removeEventListener("scroll", onScroll);
      takeoverEl.removeEventListener("wheel", onWheel);
      takeoverEl.removeEventListener("touchstart", onTouchStart);
      takeoverEl.removeEventListener("touchmove", onTouchMove);
      takeoverEl.removeEventListener("touchend", onTouchEnd);
      takeoverEl.removeEventListener("touchcancel", onTouchEnd);
      bodyEl?.removeEventListener("pointerdown", onBodyPointerDown);
      bodyEl?.removeEventListener("mousedown", onBodyPointerDown);
      bodyEl?.removeEventListener("focusin", onBodyFocusIn);
      bodyEl?.removeEventListener("click", onBodyClick);
      window.removeEventListener("pointerup", onWindowPointerEnd);
      window.removeEventListener("mouseup", onWindowPointerEnd);
      window.removeEventListener("pointercancel", onWindowPointerEnd);
      releaseLayout?.();
      delete thread.dataset.takeoverScrollScrub;
      if (uiRefresh) takeoverEl.style.removeProperty("--tc-takeover-room");
      thread.style.removeProperty("--task-takeover-resting-dock-height");
      clearInlineScrubStyles();
      threadRef.current = null;
      dockRef.current = null;
      scrollerRef.current = null;
    };
  }, [active, takeoverKey, takeoverRef, headerRef, bodyRef, applyProgress, clearInlineScrubStyles, measureCardRange, setThreadDockHeight]);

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
