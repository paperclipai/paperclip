import { useLayoutEffect, useMemo, useRef } from "react";
import type { TranscriptEntry } from "@paperclipai/adapter-utils";
import { isYieldedWaitStub } from "@/components/task-chat/transcript-adapter";

export function usePaperclipRunnerTaskCommentPresentation(input: {
  runId: string | null;
  provider: unknown;
  entries: readonly TranscriptEntry[] | undefined;
  finalText: string | null;
  awaitingContinuation: boolean;
  waitSummary: string | null;
}): { finalText: string | null; requireMatchingFinalText: boolean } {
  const { runId, provider, entries, finalText, awaitingContinuation, waitSummary } = input;
  const requireMatchingFinalText = runId !== null && provider === "grok_bot";
  const { observedFinalText, canRetainFinal } = useMemo(() => {
    if (!requireMatchingFinalText) return { observedFinalText: finalText, canRetainFinal: false };
    const yieldedSummaries = entries?.flatMap((entry) =>
      entry.kind === "run_result" && entry.disposition === "yielded" ? [entry.summary] : [],
    ) ?? [];
    if (!awaitingContinuation && yieldedSummaries.length === 0) {
      return { observedFinalText: finalText, canRetainFinal: true };
    }
    const waitSummaries = [waitSummary, ...yieldedSummaries];
    const authoredFinal = entries?.findLast((entry) =>
      entry.kind === "assistant" && entry.channel === "final" && !isYieldedWaitStub(entry.text, waitSummaries),
    );
    return {
      observedFinalText: authoredFinal?.kind === "assistant" ? authoredFinal.text : null,
      canRetainFinal: false,
    };
  }, [awaitingContinuation, entries, finalText, requireMatchingFinalText, waitSummary]);

  const lastFinal = useRef<{ runId: string; text: string } | null>(null);
  const previousFinal = canRetainFinal && lastFinal.current?.runId === runId ? lastFinal.current.text : null;
  const displayedFinal = previousFinal && previousFinal.length > (observedFinalText?.length ?? 0)
    ? previousFinal
    : observedFinalText;
  useLayoutEffect(() => {
    lastFinal.current = canRetainFinal && runId && displayedFinal ? { runId, text: displayedFinal } : null;
  }, [canRetainFinal, displayedFinal, runId]);

  return { finalText: displayedFinal, requireMatchingFinalText };
}
