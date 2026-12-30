import { useEffect, useRef } from "react";

export const REFETCH_INTERVAL_MS = 2_000;

export function useThrottledRefetch(
  key: string,
  refetch: (() => Promise<unknown>) | null,
  dataUpdatedAt: number,
) {
  const settledKey = useRef(key);
  const lastRefetchAt = useRef(0);
  const latest = useRef({ refetch, dataUpdatedAt });
  latest.current = { refetch, dataUpdatedAt };
  useEffect(() => {
    if (settledKey.current === key) return;
    const lastReadAt = Math.max(lastRefetchAt.current, latest.current.dataUpdatedAt);
    const wait = Math.min(REFETCH_INTERVAL_MS, Math.max(0, lastReadAt + REFETCH_INTERVAL_MS - Date.now()));
    const timer = setTimeout(() => {
      settledKey.current = key;
      lastRefetchAt.current = Date.now();
      void latest.current.refetch?.();
    }, wait);
    return () => clearTimeout(timer);
  }, [key]);
}
