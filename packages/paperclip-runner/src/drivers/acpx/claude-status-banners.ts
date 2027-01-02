/**
 * claude-agent-acp 0.73 reports harness lifecycle (compaction, model fallback,
 * SDK informational notices) as plain `agent_message_chunk` text because ACP
 * has no status update. Each banner is sent as one complete chunk with no
 * `messageId`, while model output always carries the streamed message's id.
 * Both conditions must hold, so a model that writes "Compacting..." itself
 * stays in the answer.
 *
 * Source: `dist/acp-agent.js` `status`, `informational` and
 * `model_refusal_fallback` handlers.
 */

export interface ClaudeStatusBanner {
  category: "context_compaction" | "model_fallback" | "provider_informational";
  severity: "info" | "warning";
  summary: string;
  details: Array<{ name: string; value: string }>;
  /** Compaction start and end update the same notice. */
  phase?: "running" | "completed" | "failed";
}

export const CONTEXT_WINDOW_EXHAUSTED_ERROR_CODE = "context_window_exhausted" as const;

const MAX_UNPRODUCTIVE_COMPACTIONS = 2;

export interface ClaudeCompactionLoopTrip {
  code: typeof CONTEXT_WINDOW_EXHAUSTED_ERROR_CODE;
  reason: "compaction_loop" | "compaction_failed";
  detail: string;
  message: string;
}

export interface ClaudeCompactionBannerObservation {
  noticeSequence: number;
  trip: ClaudeCompactionLoopTrip | null;
}

const TRANSIENT_COMPACTION_ABORT_RE =
  /\b(?:aborted|cancel(?:led|ed)|interrupted|connection|network|timeout|econnreset|overloaded|rate[- ]?limit|too many requests|429|502|503|504|529|service unavailable|temporarily unavailable|try again)\b/i;
const CONTEXT_WINDOW_EXHAUSTED_RE =
  /(?:\bprompt is too long\b|\binput is too long\b|\bcontext[_\s-]?length[_\s-]?exceeded\b|\bmaximum context length\b|\bcontext window(?: is)? (?:full|exceeded)\b|\bcompacting failed\b[^\n]*(?:too long|context|token|limit)|\bconversation(?: is)? too long\b)/i;

export function isClaudeContextWindowExhaustedText(text: string): boolean {
  return CONTEXT_WINDOW_EXHAUSTED_RE.test(text);
}

/**
 * Single source of truth for Claude compaction notice pairing and unproductive
 * compaction-loop detection across the ACPX driver and runtime sidecar.
 *
 * Claude Code emits "Compacting..." at pre-compact hook start, compact start,
 * and on a 30-second keepalive timer while one compaction is running. Repeated
 * "running" banners (and any interleaved thought chunks) while `compactionInFlight`
 * is true stay attached to the active `noticeSequence` and do not increment
 * `compactionsWithoutProgress`. Only `completed`, `failed`, or real tool/output
 * progress settles an active compaction.
 */
export function createClaudeCompactionTracker(options?: { maxUnproductiveCompactions?: number }) {
  const maxUnproductive = Math.max(MAX_UNPRODUCTIVE_COMPACTIONS, options?.maxUnproductiveCompactions ?? MAX_UNPRODUCTIVE_COMPACTIONS);
  let compactionsWithoutProgress = 0;
  let compactionFailuresInARow = 0;
  let compactionInFlight = false;
  let noticeSequence = 0;
  let tripped: ClaudeCompactionLoopTrip | null = null;

  return {
    beginTurn(): void {
      compactionsWithoutProgress = 0;
      compactionFailuresInARow = 0;
      compactionInFlight = false;
      tripped = null;
    },
    observeProgress(): void {
      compactionInFlight = false;
      compactionsWithoutProgress = 0;
      compactionFailuresInARow = 0;
    },
    observeBanner(banner: ClaudeStatusBanner): ClaudeCompactionBannerObservation {
      if (banner.category !== "context_compaction") {
        return { noticeSequence, trip: null };
      }
      if (banner.phase === "running") {
        if (!compactionInFlight) {
          noticeSequence += 1;
          compactionInFlight = true;
          if (!tripped) {
            compactionsWithoutProgress += 1;
            if (compactionsWithoutProgress >= maxUnproductive) {
              tripped = {
                code: CONTEXT_WINDOW_EXHAUSTED_ERROR_CODE,
                reason: "compaction_loop",
                detail: `Compaction repeated ${compactionsWithoutProgress} times without progress.`,
                message:
                  "This session's context window is full and repeated compaction could not free enough space. "
                  + "The session has been reset so the next run continues fresh with a summary of progress.",
              };
              return { noticeSequence, trip: tripped };
            }
          }
        }
        return { noticeSequence, trip: null };
      }
      if (noticeSequence === 0) noticeSequence = 1;
      compactionInFlight = false;
      if (banner.phase === "completed") compactionFailuresInARow = 0;
      if (banner.phase === "failed" && !tripped) {
        if (!isClaudeContextWindowExhaustedText(banner.summary)) {
          compactionsWithoutProgress = Math.max(0, compactionsWithoutProgress - 1);
          if (TRANSIENT_COMPACTION_ABORT_RE.test(banner.summary)) return { noticeSequence, trip: null };
          compactionFailuresInARow += 1;
          if (compactionFailuresInARow < maxUnproductive) return { noticeSequence, trip: null };
        }
        tripped = {
          code: CONTEXT_WINDOW_EXHAUSTED_ERROR_CODE,
          reason: "compaction_failed",
          detail: banner.summary,
          message:
            "This session's context window is full and compaction could not free enough space. "
            + "The session has been reset so the next run continues fresh with a summary of progress.",
        };
        return { noticeSequence, trip: tripped };
      }
      return { noticeSequence, trip: null };
    },
    get tripped(): ClaudeCompactionLoopTrip | null {
      return tripped;
    },
  };
}

export function createClaudeCompactionLoopGuard(options?: { maxUnproductiveCompactions?: number }) {
  const tracker = createClaudeCompactionTracker(options);
  return {
    observeProgress(): void {
      tracker.observeProgress();
    },
    observeBanner(banner: ClaudeStatusBanner): ClaudeCompactionLoopTrip | null {
      return tracker.observeBanner(banner).trip;
    },
    get tripped(): ClaudeCompactionLoopTrip | null {
      return tracker.tripped;
    },
  };
}

const INFORMATIONAL = /^\*\*(Notice|Suggestion|Warning):\*\* ([\s\S]+)$/;
const FALLBACK = /^\*\*Model fallback:\*\* ([\s\S]+)$/;
const FALLBACK_SUMMARY = /^(\S+) declined this request(?: \(([^)]+)\))?; retried with (\S+?)\./;

function bounded(value: string): string {
  return value.trim().slice(0, 4000);
}

export function classifyClaudeStatusBanner(
  chunk: string,
  messageId: string | null,
): ClaudeStatusBanner | null {
  if (messageId) return null;
  const text = chunk.trim();
  if (text === "Compacting...") {
    return { category: "context_compaction", severity: "info", summary: "Compacting context", details: [], phase: "running" };
  }
  if (text === "Compacting completed.") {
    return { category: "context_compaction", severity: "info", summary: "Context compacted", details: [], phase: "completed" };
  }
  if (text.startsWith("Compacting failed")) {
    const reason = text.slice("Compacting failed".length).replace(/^[:.]\s*/, "");
    return {
      category: "context_compaction",
      severity: "warning",
      summary: bounded(reason || "Context compaction failed."),
      details: [],
      phase: "failed",
    };
  }
  const fallback = FALLBACK.exec(text);
  if (fallback) {
    const summary = bounded(fallback[1]);
    const parsed = FALLBACK_SUMMARY.exec(summary);
    const details = parsed
      ? [
          { name: "Original model", value: parsed[1].slice(0, 160) },
          { name: "Fallback model", value: parsed[3].slice(0, 160) },
          { name: "Reason", value: (parsed[2] ? `declined the request (${parsed[2]})` : "declined the request").slice(0, 4000) },
        ]
      : [];
    return { category: "model_fallback", severity: "warning", summary, details };
  }
  const informational = INFORMATIONAL.exec(text);
  if (informational) {
    return {
      category: "provider_informational",
      severity: informational[1] === "Warning" ? "warning" : "info",
      summary: bounded(informational[2]),
      details: [],
    };
  }
  return null;
}
