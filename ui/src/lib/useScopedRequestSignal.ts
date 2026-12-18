import { useCallback, useEffect, useRef } from "react";

export function useScopedRequestSignal(requestKey: string) {
  const controllersRef = useRef<Map<string, { key: string; controller: AbortController }>>(new Map());
  const mountedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    for (const [entryKey, entry] of controllersRef.current.entries()) {
      if (entry.key !== requestKey) {
        entry.controller.abort();
        controllersRef.current.delete(entryKey);
      }
    }
    const capturedKey = requestKey;
    return () => {
      mountedRef.current = false;
      const capturedEntries = Array.from(controllersRef.current.entries()).filter(
        ([, entry]) => entry.key === capturedKey,
      );
      queueMicrotask(() => {
        if (!mountedRef.current) {
          for (const [entryKey, entry] of capturedEntries) {
            entry.controller.abort();
            if (controllersRef.current.get(entryKey) === entry) {
              controllersRef.current.delete(entryKey);
            }
          }
        }
      });
    };
  }, [requestKey]);

  return useCallback(
    (slot: string) => {
      for (const [entryKey, entry] of controllersRef.current.entries()) {
        if (entry.key !== requestKey) {
          entry.controller.abort();
          controllersRef.current.delete(entryKey);
        }
      }
      const entryKey = `${requestKey}\0${slot}`;
      const existing = controllersRef.current.get(entryKey);
      if (existing && !existing.controller.signal.aborted) {
        return existing.controller.signal;
      }
      const controller = new AbortController();
      controllersRef.current.set(entryKey, { key: requestKey, controller });
      return controller.signal;
    },
    [requestKey],
  );
}
