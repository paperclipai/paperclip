import { useCallback, useEffect, useMemo, useRef } from "react";
import type { FocusEvent, MouseEvent, PointerEvent, TouchEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { Issue } from "@paperclipai/shared";
import { prefetchIssueDetailForNavigation } from "@/lib/issueDetailCache";

/** How long a hover rests on a task link before warming core + recent comments. */
export const ISSUE_HOVER_PREFETCH_DELAY_MS = 120;
/** How long a hover rests on a task link before its full chat history is warmed. */
export const ISSUE_HISTORY_HOVER_PREFETCH_DELAY_MS = 160;

export interface IssueNavigationPrefetchHandlers {
  onMouseEnter: (event: MouseEvent<HTMLAnchorElement>) => void;
  onMouseLeave: (event: MouseEvent<HTMLAnchorElement>) => void;
  onPointerDown: (event: PointerEvent<HTMLAnchorElement>) => void;
  onFocus: (event: FocusEvent<HTMLAnchorElement>) => void;
  onBlur: (event: FocusEvent<HTMLAnchorElement>) => void;
  onTouchStart: (event: TouchEvent<HTMLAnchorElement>) => void;
  onClickCapture: (event: MouseEvent<HTMLAnchorElement>) => void;
}

/**
 * Link handlers that warm a task before it is opened.
 *
 * A brief cursor sweep across links makes no network requests. Once a hover or
 * keyboard focus rests on a link past the dwell threshold, it warms the issue
 * and its chat first frame so the open renders from cache. A mouse or pen
 * press or click warms immediately; a touch can start a scroll, so it warms
 * the light set on touchstart and the full set on click.
 */
export function useIssueNavigationPrefetch(
  issuePathId: string,
  issue: Issue | null = null,
): IssueNavigationPrefetchHandlers {
  const queryClient = useQueryClient();
  const hoverPrefetchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const historyPrefetchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelHoverPrefetch = useCallback(() => {
    if (hoverPrefetchTimerRef.current) clearTimeout(hoverPrefetchTimerRef.current);
    hoverPrefetchTimerRef.current = null;
    if (historyPrefetchTimerRef.current) clearTimeout(historyPrefetchTimerRef.current);
    historyPrefetchTimerRef.current = null;
  }, []);
  useEffect(() => cancelHoverPrefetch, [cancelHoverPrefetch]);
  const prefetch = useCallback((history = true) => {
    if (history) {
      cancelHoverPrefetch();
    } else if (hoverPrefetchTimerRef.current) {
      clearTimeout(hoverPrefetchTimerRef.current);
      hoverPrefetchTimerRef.current = null;
    }
    void prefetchIssueDetailForNavigation(queryClient, issuePathId, { issue, history });
  }, [cancelHoverPrefetch, issuePathId, issue, queryClient]);
  const dwell = useCallback(() => {
    cancelHoverPrefetch();
    hoverPrefetchTimerRef.current = setTimeout(() => {
      hoverPrefetchTimerRef.current = null;
      prefetch(false);
    }, ISSUE_HOVER_PREFETCH_DELAY_MS);
    historyPrefetchTimerRef.current = setTimeout(() => {
      historyPrefetchTimerRef.current = null;
      prefetch(true);
    }, ISSUE_HISTORY_HOVER_PREFETCH_DELAY_MS);
  }, [cancelHoverPrefetch, prefetch]);
  return useMemo(() => ({
    onMouseEnter: () => dwell(),
    onMouseLeave: () => cancelHoverPrefetch(),
    onPointerDown: (event) => prefetch(event.pointerType !== "touch" && event.button === 0),
    onFocus: () => dwell(),
    onBlur: () => cancelHoverPrefetch(),
    onTouchStart: () => prefetch(false),
    onClickCapture: () => prefetch(),
  }), [cancelHoverPrefetch, dwell, prefetch]);
}
