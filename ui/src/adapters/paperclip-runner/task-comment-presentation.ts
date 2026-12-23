import { useLayoutEffect, useMemo, useRef } from "react";
import type { TranscriptEntry } from "@paperclipai/adapter-utils";
import { paperclipRunnerFinalResponse, transcriptToTaskChatItems } from "@/components/task-chat/transcript-adapter";

export function usePaperclipRunnerTaskCommentPresentation(input: {
  runId: string | null;
  provider: unknown;
  entries: readonly TranscriptEntry[] | undefined;
  awaitingContinuation: boolean;
  waitSummary: string | null;
}): { finalText: string | null; requireMatchingFinalText: boolean } {
  const { runId, provider, entries, awaitingContinuation, waitSummary } = input;
  const requireMatchingFinalText = runId !== null && provider === "grok_bot";
  const { observedFinalText, canRetainFinal } = useMemo(() => {
    const yielded = requireMatchingFinalText && (awaitingContinuation || entries?.some((entry) =>
      entry.kind === "run_result" && entry.disposition === "yielded",
    ));
    if (yielded && runId) {
      const items = transcriptToTaskChatItems(entries ?? [], { runId, running: false });
      const final = paperclipRunnerFinalResponse(items, { allowFallback: false, yielded: true, waitSummary });
      return { observedFinalText: final?.text ?? null, canRetainFinal: false };
    }
    const final = entries?.findLast((entry) =>
      entry.kind === "assistant" && entry.channel === "final" && entry.text.trim(),
    );
    return {
      observedFinalText: final?.kind === "assistant" ? final.text : null,
      canRetainFinal: requireMatchingFinalText,
    };
  }, [awaitingContinuation, entries, requireMatchingFinalText, runId, waitSummary]);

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
