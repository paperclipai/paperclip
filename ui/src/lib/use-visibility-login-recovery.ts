import { useEffect, useRef } from "react";

/**
 * Polls an active login session as soon as the user returns to the tab, and
 * auto-refreshes once in onboarding if the session expired while they were away
 * (including when the browser suspended timers and expiry is only discovered by
 * the return refetch).
 */
export function useVisibilityLoginRecovery({
  active,
  sessionActive,
  sessionId,
  autoRefreshOnExpiry,
  expired,
  canRetry,
  retrying,
  onRefetch,
  onRetry,
}: {
  active: boolean;
  sessionActive: boolean;
  sessionId: string | null;
  autoRefreshOnExpiry: boolean;
  expired: boolean;
  canRetry: boolean;
  retrying: boolean;
  onRefetch: () => Promise<{ data?: { status?: string | null } | null } | unknown>;
  onRetry: () => void;
}) {
  const onRefetchRef = useRef(onRefetch);
  onRefetchRef.current = onRefetch;
  const onRetryRef = useRef(onRetry);
  onRetryRef.current = onRetry;
  const retryingRef = useRef(retrying);
  retryingRef.current = retrying;

  const autoRefreshedKeyRef = useRef<string | null>(null);
  const pendingReturnRef = useRef(false);

  const tryAutoRefresh = (key: string) => {
    if (!autoRefreshOnExpiry || retryingRef.current || autoRefreshedKeyRef.current === key) return false;
    autoRefreshedKeyRef.current = key;
    pendingReturnRef.current = false;
    onRetryRef.current();
    return true;
  };

  useEffect(() => {
    if (!active) {
      pendingReturnRef.current = false;
      return;
    }
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") return;
      const refreshKey = sessionId ?? "__expired__";
      if (expired && canRetry) {
        tryAutoRefresh(refreshKey);
        return;
      }
      if (sessionActive && sessionId) {
        pendingReturnRef.current = true;
        void Promise.resolve(onRefetchRef.current()).then((result) => {
          if (!pendingReturnRef.current) return;
          const nextStatus =
            result && typeof result === "object" && "data" in result
              ? (result as { data?: { status?: string | null } | null }).data?.status
              : undefined;
          if (nextStatus === "timed_out") {
            tryAutoRefresh(refreshKey);
          } else if (nextStatus && nextStatus !== "timed_out") {
            pendingReturnRef.current = false;
          }
        }).catch(() => {
          pendingReturnRef.current = false;
        });
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [active, sessionActive, sessionId, autoRefreshOnExpiry, expired, canRetry]);

  useEffect(() => {
    if (!active || !pendingReturnRef.current || !expired || !canRetry) return;
    tryAutoRefresh(sessionId ?? "__expired__");
  }, [active, expired, canRetry, sessionId, autoRefreshOnExpiry]);
}
