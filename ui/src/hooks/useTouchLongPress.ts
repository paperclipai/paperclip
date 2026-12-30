import { useCallback, useEffect, useRef, type MouseEvent, type PointerEvent } from "react";

export const TOUCH_LONG_PRESS_DELAY_MS = 450;
export const TOUCH_LONG_PRESS_MOVE_TOLERANCE_PX = 10;
const LONG_PRESS_CLICK_SUPPRESS_MS = 400;

interface UseTouchLongPressOptions {
  enabled: boolean;
  onLongPress: () => void;
  delayMs?: number;
  moveTolerancePx?: number;
}

export interface TouchLongPressHandlers {
  onPointerDown: (event: PointerEvent<HTMLElement>) => void;
  onPointerMove: (event: PointerEvent<HTMLElement>) => void;
  onPointerUp: (event: PointerEvent<HTMLElement>) => void;
  onPointerCancel: () => void;
  onContextMenu: (event: MouseEvent<HTMLElement>) => void;
  consumeLongPressClick: () => boolean;
  isSuppressingClick: () => boolean;
}

/**
 * Touch-only long-press gesture detector with movement cancellation and
 * post-long-press click suppression so taps still navigate cleanly and
 * scrolling/swiping never triggers the long-press action.
 */
export function useTouchLongPress({
  enabled,
  onLongPress,
  delayMs = TOUCH_LONG_PRESS_DELAY_MS,
  moveTolerancePx = TOUCH_LONG_PRESS_MOVE_TOLERANCE_PX,
}: UseTouchLongPressOptions): TouchLongPressHandlers {
  const onLongPressRef = useRef(onLongPress);
  onLongPressRef.current = onLongPress;

  const timerRef = useRef<number | null>(null);
  const suppressClearTimerRef = useRef<number | null>(null);
  const startPointRef = useRef<{ x: number; y: number; pointerId: number } | null>(null);
  const triggeredPointerIdRef = useRef<number | null>(null);
  const triggeredRef = useRef(false);

  const cancelTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    startPointRef.current = null;
  }, []);

  const clearSuppressTimer = useCallback(() => {
    if (suppressClearTimerRef.current !== null) {
      window.clearTimeout(suppressClearTimerRef.current);
      suppressClearTimerRef.current = null;
    }
  }, []);

  const scheduleSuppressClear = useCallback(() => {
    clearSuppressTimer();
    suppressClearTimerRef.current = window.setTimeout(() => {
      triggeredRef.current = false;
      triggeredPointerIdRef.current = null;
      suppressClearTimerRef.current = null;
    }, LONG_PRESS_CLICK_SUPPRESS_MS);
  }, [clearSuppressTimer]);

  useEffect(() => {
    if (!enabled) {
      cancelTimer();
    }
  }, [enabled, cancelTimer]);

  useEffect(() => {
    return () => {
      cancelTimer();
      clearSuppressTimer();
    };
  }, [cancelTimer, clearSuppressTimer]);

  const onPointerDown = useCallback(
    (event: PointerEvent<HTMLElement>) => {
      if (!enabled || event.pointerType !== "touch" || event.isPrimary === false) return;
      cancelTimer();
      triggeredRef.current = false;
      triggeredPointerIdRef.current = null;
      clearSuppressTimer();
      const pointerId = event.pointerId;
      startPointRef.current = {
        x: event.clientX,
        y: event.clientY,
        pointerId,
      };
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        startPointRef.current = null;
        triggeredRef.current = true;
        triggeredPointerIdRef.current = pointerId;
        onLongPressRef.current();
      }, delayMs);
    },
    [enabled, delayMs, cancelTimer, clearSuppressTimer],
  );

  const onPointerMove = useCallback(
    (event: PointerEvent<HTMLElement>) => {
      const start = startPointRef.current;
      if (!start || event.pointerId !== start.pointerId) return;
      const dx = event.clientX - start.x;
      const dy = event.clientY - start.y;
      if (Math.hypot(dx, dy) > moveTolerancePx) {
        cancelTimer();
      }
    },
    [moveTolerancePx, cancelTimer],
  );

  const onPointerUp = useCallback(
    (event: PointerEvent<HTMLElement>) => {
      const start = startPointRef.current;
      if (start && event.pointerId === start.pointerId) {
        cancelTimer();
      }
      if (triggeredRef.current && triggeredPointerIdRef.current === event.pointerId) {
        triggeredPointerIdRef.current = null;
        scheduleSuppressClear();
      }
    },
    [cancelTimer, scheduleSuppressClear],
  );

  const onPointerCancel = useCallback(() => {
    cancelTimer();
    if (triggeredRef.current) {
      triggeredPointerIdRef.current = null;
      scheduleSuppressClear();
    }
  }, [cancelTimer, scheduleSuppressClear]);

  const onContextMenu = useCallback(
    (event: MouseEvent<HTMLElement>) => {
      if (enabled) {
        event.preventDefault();
      }
    },
    [enabled],
  );

  const consumeLongPressClick = useCallback(() => {
    if (!triggeredRef.current) return false;
    triggeredRef.current = false;
    triggeredPointerIdRef.current = null;
    clearSuppressTimer();
    return true;
  }, [clearSuppressTimer]);

  const isSuppressingClick = useCallback(() => triggeredRef.current, []);

  return {
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel,
    onContextMenu,
    consumeLongPressClick,
    isSuppressingClick,
  };
}
