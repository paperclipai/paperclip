import { useCallback, useEffect, useRef, useState } from "react";
import type { DocumentReviewController } from "./types";
import { planSuggestionSync, type OwnSuggestion } from "./suggestion-patches";

const SYNC_DELAY_MS = 700;
const SETTLE_DELAY_MS = 60;

export type SuggestionSyncStatus = "idle" | "saving" | "error";

export function useSuggestionSync(own: readonly OwnSuggestion[], review: DocumentReviewController | undefined) {
  const [status, setStatus] = useState<SuggestionSyncStatus>("idle");
  const wanted = useRef<{ before: string; after: string } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const running = useRef<Promise<boolean> | null>(null);
  const latest = useRef({ own, review });
  latest.current = { own, review };

  const flush = useCallback(async (): Promise<boolean> => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    if (running.current) return running.current;
    if (!wanted.current) return true;
    const run = async () => {
      setStatus("saving");
      try {
        while (wanted.current) {
          const target = wanted.current;
          const { own: existing, review: controller } = latest.current;
          if (!controller?.createSuggestion || !controller.updateSuggestion || !controller.decideSuggestion) return true;
          const plan = planSuggestionSync(target.before, target.after, existing);
          for (const id of plan.withdraw) await controller.decideSuggestion(id, "withdrawn");
          for (const { id, patch } of plan.update) await controller.updateSuggestion(id, patch);
          for (const patch of plan.create) await controller.createSuggestion(patch);
          await new Promise((resolve) => setTimeout(resolve, SETTLE_DELAY_MS));
          if (wanted.current === target) wanted.current = null;
        }
        return true;
      } catch {
        return false;
      }
    };
    running.current = run().then((isSaved) => {
      running.current = null;
      setStatus(isSaved ? "idle" : "error");
      return isSaved;
    });
    return running.current;
  }, []);

  const schedule = useCallback((before: string, after: string) => {
    wanted.current = { before, after };
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => void flush(), SYNC_DELAY_MS);
  }, [flush]);

  useEffect(() => () => void flush(), [flush]);

  const hasPending = useCallback(() => wanted.current !== null || running.current !== null, []);
  return { status, schedule, flush, hasPending };
}
