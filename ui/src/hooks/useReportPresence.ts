import { useEffect } from "react";
import { userPresenceApi } from "@/api/userPresence";

export const PRESENCE_INTERVAL_MS = 5 * 60_000;
const ACTIVITY_EVENTS = ["pointerdown", "pointermove", "keydown", "wheel", "focus"] as const;

export function useReportPresence(companyId: string | null | undefined, userId: string | null) {
  useEffect(() => {
    if (!companyId || !userId) return;
    let reportedAt = -Infinity;
    const report = () => {
      const now = Date.now();
      if (document.visibilityState !== "visible" || !document.hasFocus() || now - reportedAt < PRESENCE_INTERVAL_MS) return;
      reportedAt = now;
      userPresenceApi.report(companyId).catch(() => undefined);
    };
    report();
    for (const event of ACTIVITY_EVENTS) window.addEventListener(event, report, { capture: true, passive: true });
    document.addEventListener("visibilitychange", report);
    return () => {
      for (const event of ACTIVITY_EVENTS) window.removeEventListener(event, report, { capture: true });
      document.removeEventListener("visibilitychange", report);
    };
  }, [companyId, userId]);
}
