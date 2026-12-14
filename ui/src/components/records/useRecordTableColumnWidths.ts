import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";

export const RECORD_TABLE_COLUMN_WIDTHS_KEY_PREFIX = "paperclip:record-table-column-widths:";
export const RECORD_TABLE_TITLE_COLUMN_KEY = "__title__";

export const DEFAULT_TITLE_COLUMN_WIDTH = 260;
export const DEFAULT_COLUMN_WIDTH = 180;
export const MIN_TITLE_COLUMN_WIDTH = 120;
export const MIN_COLUMN_WIDTH = 80;
export const MAX_COLUMN_WIDTH = 800;

const KEYBOARD_RESIZE_STEP = 16;
const KEYBOARD_RESIZE_LARGE_STEP = 48;

const fallbackColumnWidthsByDatabase = new Map<string, Record<string, number>>();

export function getRecordTableColumnWidthsStorageKey(databaseId: string): string {
  return `${RECORD_TABLE_COLUMN_WIDTHS_KEY_PREFIX}${databaseId}`;
}

export function getMinRecordTableColumnWidth(columnKey: string): number {
  return columnKey === RECORD_TABLE_TITLE_COLUMN_KEY
    ? MIN_TITLE_COLUMN_WIDTH
    : MIN_COLUMN_WIDTH;
}

export function getDefaultRecordTableColumnWidth(columnKey: string): number {
  return columnKey === RECORD_TABLE_TITLE_COLUMN_KEY
    ? DEFAULT_TITLE_COLUMN_WIDTH
    : DEFAULT_COLUMN_WIDTH;
}

export function clampRecordTableColumnWidth(columnKey: string, width: number): number {
  const min = getMinRecordTableColumnWidth(columnKey);
  return Math.min(Math.max(Math.round(width), min), MAX_COLUMN_WIDTH);
}

export function readStoredRecordTableColumnWidths(
  databaseId: string | undefined,
): Record<string, number> {
  if (!databaseId) return {};
  const fallback = fallbackColumnWidthsByDatabase.get(databaseId);
  if (fallback) return { ...fallback };
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(getRecordTableColumnWidthsStorageKey(databaseId));
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return {};
    }
    const result: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "number" && Number.isFinite(value) && value > 0) {
        result[key] = clampRecordTableColumnWidth(key, value);
      }
    }
    return result;
  } catch {
    return {};
  }
}

export function persistRecordTableColumnWidths(
  databaseId: string | undefined,
  widths: Record<string, number>,
): void {
  if (!databaseId || typeof window === "undefined") return;
  const entries = Object.entries(widths);
  const key = getRecordTableColumnWidthsStorageKey(databaseId);
  try {
    if (entries.length === 0) {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, JSON.stringify(widths));
    }
    fallbackColumnWidthsByDatabase.delete(databaseId);
  } catch {
    if (entries.length === 0) {
      fallbackColumnWidthsByDatabase.delete(databaseId);
    } else {
      fallbackColumnWidthsByDatabase.set(databaseId, { ...widths });
    }
  }
}

interface ActiveColumnDrag {
  columnKey: string;
  pointerId: number;
  startX: number;
  startWidth: number;
}

export function useRecordTableColumnWidths(databaseId?: string) {
  const [widths, setWidths] = useState<Record<string, number>>(() =>
    readStoredRecordTableColumnWidths(databaseId),
  );
  const [draggingColumnKey, setDraggingColumnKey] = useState<string | null>(null);

  const widthsRef = useRef(widths);
  widthsRef.current = widths;
  const databaseIdRef = useRef(databaseId);
  const dragStateRef = useRef<ActiveColumnDrag | null>(null);
  const previousBodyStylesRef = useRef<{ userSelect: string; cursor: string }>({
    userSelect: "",
    cursor: "",
  });

  const restoreBodyStyles = useCallback(() => {
    if (typeof document === "undefined") return;
    document.body.style.userSelect = previousBodyStylesRef.current.userSelect;
    document.body.style.cursor = previousBodyStylesRef.current.cursor;
  }, []);

  const endResizeDrag = useCallback(
    (persist: boolean) => {
      if (dragStateRef.current === null) return;
      dragStateRef.current = null;
      setDraggingColumnKey(null);
      restoreBodyStyles();
      if (persist) {
        persistRecordTableColumnWidths(databaseIdRef.current, widthsRef.current);
      }
    },
    [restoreBodyStyles],
  );

  useEffect(() => {
    if (databaseIdRef.current === databaseId) return;
    if (dragStateRef.current !== null) {
      endResizeDrag(false);
    }
    databaseIdRef.current = databaseId;
    const loaded = readStoredRecordTableColumnWidths(databaseId);
    widthsRef.current = loaded;
    setWidths(loaded);
  }, [databaseId, endResizeDrag]);

  useEffect(
    () => () => {
      if (dragStateRef.current !== null) {
        dragStateRef.current = null;
        restoreBodyStyles();
      }
    },
    [restoreBodyStyles],
  );

  const getColumnWidth = useCallback(
    (columnKey: string) => widths[columnKey] ?? getDefaultRecordTableColumnWidth(columnKey),
    [widths],
  );

  const setColumnWidth = useCallback(
    (columnKey: string, nextWidth: number, persist: boolean) => {
      const clamped = clampRecordTableColumnWidth(columnKey, nextWidth);
      const next = { ...widthsRef.current, [columnKey]: clamped };
      widthsRef.current = next;
      setWidths(next);
      if (persist) {
        persistRecordTableColumnWidths(databaseIdRef.current, next);
      }
    },
    [],
  );

  const resetColumnWidth = useCallback((columnKey: string) => {
    if (!(columnKey in widthsRef.current)) return;
    const next = { ...widthsRef.current };
    delete next[columnKey];
    widthsRef.current = next;
    setWidths(next);
    persistRecordTableColumnWidths(databaseIdRef.current, next);
  }, []);

  const handlePointerDown = useCallback(
    (columnKey: string, event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.pointerType === "mouse" && event.button !== 0) return;
      if (dragStateRef.current !== null) return;
      event.preventDefault();
      event.stopPropagation();
      if (typeof event.currentTarget.setPointerCapture === "function") {
        try {
          event.currentTarget.setPointerCapture(event.pointerId);
        } catch {
          // Ignore capture errors on synthetic events.
        }
      }
      const storedWidth = widthsRef.current[columnKey];
      let startWidth = storedWidth ?? getDefaultRecordTableColumnWidth(columnKey);
      if (storedWidth === undefined) {
        const th = event.currentTarget.closest("th");
        const measured = th?.getBoundingClientRect().width ?? 0;
        if (Number.isFinite(measured) && measured > 0) {
          startWidth = clampRecordTableColumnWidth(columnKey, measured);
        }
      }
      dragStateRef.current = {
        columnKey,
        pointerId: event.pointerId,
        startX: event.clientX,
        startWidth,
      };
      if (typeof document !== "undefined") {
        previousBodyStylesRef.current = {
          userSelect: document.body.style.userSelect,
          cursor: document.body.style.cursor,
        };
        document.body.style.userSelect = "none";
        document.body.style.cursor = "col-resize";
      }
      setDraggingColumnKey(columnKey);
    },
    [],
  );

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const drag = dragStateRef.current;
      if (drag === null || drag.pointerId !== event.pointerId) return;
      const nextWidth = drag.startWidth + (event.clientX - drag.startX);
      setColumnWidth(drag.columnKey, nextWidth, false);
    },
    [setColumnWidth],
  );

  const handlePointerUp = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const drag = dragStateRef.current;
      if (drag === null || drag.pointerId !== event.pointerId) return;
      endResizeDrag(true);
    },
    [endResizeDrag],
  );

  const handleLostPointerCapture = useCallback(() => {
    endResizeDrag(true);
  }, [endResizeDrag]);

  const handleKeyDown = useCallback(
    (columnKey: string, event: ReactKeyboardEvent<HTMLDivElement>) => {
      const current =
        widthsRef.current[columnKey] ?? getDefaultRecordTableColumnWidth(columnKey);
      const step = event.shiftKey ? KEYBOARD_RESIZE_LARGE_STEP : KEYBOARD_RESIZE_STEP;
      let next: number | null = null;
      if (event.key === "ArrowRight") {
        next = current + step;
      } else if (event.key === "ArrowLeft") {
        next = current - step;
      } else if (event.key === "Home") {
        next = getMinRecordTableColumnWidth(columnKey);
      } else if (event.key === "End") {
        next = MAX_COLUMN_WIDTH;
      }
      if (next === null) return;
      event.preventDefault();
      setColumnWidth(columnKey, next, true);
    },
    [setColumnWidth],
  );

  const handleClick = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    event.stopPropagation();
  }, []);

  const getResizeHandleProps = useCallback(
    (columnKey: string, columnLabel: string) => {
      const isDragging = draggingColumnKey === columnKey;
      const currentWidth = getColumnWidth(columnKey);
      return {
        role: "separator" as const,
        "aria-orientation": "vertical" as const,
        "aria-label": `Resize ${columnLabel} column`,
        "aria-valuemin": getMinRecordTableColumnWidth(columnKey),
        "aria-valuemax": MAX_COLUMN_WIDTH,
        "aria-valuenow": currentWidth,
        tabIndex: 0,
        "data-dragging": isDragging ? "" : undefined,
        isDragging,
        onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) =>
          handlePointerDown(columnKey, event),
        onPointerMove: handlePointerMove,
        onPointerUp: handlePointerUp,
        onPointerCancel: handlePointerUp,
        onLostPointerCapture: handleLostPointerCapture,
        onDoubleClick: (event: ReactMouseEvent<HTMLDivElement>) => {
          event.stopPropagation();
          resetColumnWidth(columnKey);
        },
        onKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) =>
          handleKeyDown(columnKey, event),
        onClick: handleClick,
      };
    },
    [
      draggingColumnKey,
      getColumnWidth,
      handleClick,
      handleKeyDown,
      handleLostPointerCapture,
      handlePointerDown,
      handlePointerMove,
      handlePointerUp,
      resetColumnWidth,
    ],
  );

  return {
    widths,
    draggingColumnKey,
    getColumnWidth,
    getResizeHandleProps,
  };
}
