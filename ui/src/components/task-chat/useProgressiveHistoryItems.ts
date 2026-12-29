import { startTransition, useEffect, useMemo, useState } from "react";

export const HISTORY_TAIL_ITEMS = 16;
export const HISTORY_STEP_ITEMS = 16;

export function useProgressiveHistoryItems<T extends { id: string }>(
  items: T[],
  { enabled, startComplete, historyKey, revealed }: {
    enabled: boolean;
    startComplete: boolean;
    historyKey: string | null | undefined;
    revealed: boolean;
  },
): { items: T[]; pending: boolean } {
  const [head, setHead] = useState<{ historyKey: string | null | undefined; id: string } | null>(null);
  const start = useMemo(() => {
    if (!enabled) return 0;
    if (!head || head.historyKey !== historyKey) {
      return startComplete ? 0 : Math.max(0, items.length - HISTORY_TAIL_ITEMS);
    }
    return Math.max(0, items.findIndex((item) => item.id === head.id));
  }, [enabled, head, historyKey, items, startComplete]);
  const nextHeadId = items[Math.max(0, start - Math.max(HISTORY_STEP_ITEMS, Math.ceil(start / 4)))]?.id;

  useEffect(() => {
    if (!revealed || nextHeadId === undefined) return;
    if (head?.historyKey === historyKey && head?.id === nextHeadId) return;
    const frame = requestAnimationFrame(() => {
      startTransition(() => setHead({ historyKey, id: nextHeadId }));
    });
    return () => cancelAnimationFrame(frame);
  }, [head, historyKey, nextHeadId, revealed]);

  return {
    items: useMemo(() => (start > 0 ? items.slice(start) : items), [items, start]),
    pending: start > 0,
  };
}
