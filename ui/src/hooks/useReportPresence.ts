import { useEffect } from "react";
import { userPresenceApi } from "@/api/userPresence";

export const PRESENCE_INTERVAL_MS = 5 * 60_000;
export const PRESENCE_RETRY_MS = 15_000;
const ACTIVITY_EVENTS = ["pointerdown", "pointermove", "keydown", "wheel", "focus"] as const;

export function useReportPresence(companyId: string | null | undefined, userId: string | null) {
  useEffect(() => {
    if (!companyId || !userId) return;
    let nextReportAt = 0;
    const report = () => {
      const now = Date.now();
      if (document.visibilityState !== "visible" || !document.hasFocus() || now < nextReportAt) return;
      nextReportAt = now + PRESENCE_INTERVAL_MS;
      userPresenceApi.report(companyId).catch((error: unknown) => {
        nextReportAt = Date.now() + PRESENCE_RETRY_MS;
        console.warn("Could not report that you are active, so chat updates may wait. Trying again.", error);
      });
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
