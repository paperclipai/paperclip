import { SpanStatusCode, trace, type Span } from "@opentelemetry/api";
import { withDatabaseOperation } from "@paperclipai/db";
import type { AttentionFeedView } from "@paperclipai/shared";

// Closed, content-free Observability dimensions for attention read endpoints.
// OpenTelemetry stays a strict no-op when OTEL_EXPORTER_OTLP_ENDPOINT is unset
// (even if another library registers a global tracer provider); Server-Timing
// always records phase durations for DevTools and performance diagnostics.

export type AttentionReadMode = "summary" | "task_index" | "feed";

export type AttentionReadPhase =
  | "bootstrap"
  | "sources"
  | "lane_approvals"
  | "lane_interactions"
  | "lane_recovery"
  | "lane_idle_chat"
  | "lane_reviews"
  | "lane_blocked_roots"
  | "lane_blocker_graph"
  | "lane_decisions"
  | "lane_joins"
  | "lane_failed_runs"
  | "lane_budget_incidents"
  | "lane_errored_agents"
  | "lane_review_prefilter"
  | "lane_review_liveness"
  | "lane_issue_hydration"
  | "audience"
  | "enrichment"
  | "blocked_work_counts"
  | "presentation"
  | "prioritization"
  | "receipts";

export type AttentionHistoryPhase =
  | "bootstrap"
  | "scope_inputs"
  | "interactions"
  | "decisions"
  | "approvals"
  | "handled_for";

export type AttentionReviewLivenessSubPhase =
  | "load_issues"
  | "consolidated_facts"
  | "agents"
  | "active_runs"
  | "wakes"
  | "interactions"
  | "approvals"
  | "recovery_actions"
  | "recovery_issues"
  | "tool_continuations"
  | "external_waits"
  | "external_waits.candidates"
  | "external_waits.github_inherited"
  | "external_waits.chat_authorization"
  | "users"
  | "classify";

export type AttentionReadSpanAttributes = {
  "attention.read.mode"?: AttentionReadMode;
  "attention.read.view"?: AttentionFeedView;
  "attention.read.all"?: boolean;
  "attention.read.include_queues"?: boolean;
  "attention.read.item_count"?: number;
  "attention.read.total_count"?: number;
  "attention.read.blocked_root_count"?: number;
  "attention.read.review_count"?: number;
  "attention.read.suspect_review_count"?: number;
  "attention.read.idle_chat_issue_count"?: number;
  "attention.read.queue_materialized"?: boolean;
  "attention.read.review_liveness.input_count"?: number;
  "attention.read.review_liveness.active_review_count"?: number;
  "attention.read.review_liveness.row_count"?: number;
  "attention.read.review_liveness.scanned_row_count"?: number;
  "attention.read.review_liveness.skipped_issue_refetch"?: boolean;
  "attention.read.review_liveness.external_wait_candidate_count"?: number;
};

export type AttentionReviewLivenessTracer = <T>(
  subPhase: AttentionReviewLivenessSubPhase,
  work: (setAttributes: (attrs: AttentionReadSpanAttributes) => void) => Promise<T>,
  attributes?: AttentionReadSpanAttributes,
) => Promise<T>;

export type AttentionHistorySpanAttributes = {
  "attention.history.scope"?: "mine" | "all";
  "attention.history.sort"?: "newest" | "oldest";
  "attention.history.handled_for_me"?: boolean;
  "attention.history.has_since"?: boolean;
  "attention.history.has_cursor"?: boolean;
  "attention.history.has_search"?: boolean;
  "attention.history.limit"?: number;
  "attention.history.item_count"?: number;
  "attention.history.receipt_source_count"?: number;
  "attention.history.instigated_issue_count"?: number;
};

type ClosedSpanAttributeValue = string | number | boolean;

function isOtelEndpointEnabled(): boolean {
  return Boolean(process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim());
}

function sanitizeClosedAttributes(
  raw: Record<string, ClosedSpanAttributeValue | undefined> | undefined,
): Record<string, ClosedSpanAttributeValue> | undefined {
  if (!raw) return undefined;
  let cleaned: Record<string, ClosedSpanAttributeValue> | undefined;
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (typeof value === "number" && (!Number.isSafeInteger(value) || value < 0)) continue;
    cleaned ??= {};
    cleaned[key] = value;
  }
  return cleaned;
}

function applyClosedAttributes(
  span: Span | undefined,
  raw: Record<string, ClosedSpanAttributeValue | undefined>,
) {
  if (!span) return;
  const cleaned = sanitizeClosedAttributes(raw);
  if (!cleaned) return;
  try {
    span.setAttributes(cleaned);
  } catch {
    // Observability must never alter request behavior.
  }
}

/**
 * Execute `work` inside an endpoint-gated, fail-open OpenTelemetry span and
 * database operation owner. If the tracer throws before or after invoking the
 * callback, `work` still runs exactly once and its return value or error is
 * preserved verbatim.
 */
function runTracedSpan<T>(
  tracerName: string,
  spanName: string,
  attributes: Record<string, ClosedSpanAttributeValue | undefined> | undefined,
  work: (setAttributes: (attrs: Record<string, ClosedSpanAttributeValue | undefined>) => void) => Promise<T>,
  options?: {
    onComplete?: (durationMs: number) => void;
    onSpanStart?: (span: Span | undefined) => void;
    onSpanFinish?: () => void;
  },
): Promise<T> {
  return withDatabaseOperation(spanName, () => {
    const start = performance.now();
    if (!isOtelEndpointEnabled()) {
      options?.onSpanStart?.(undefined);
      return Promise.resolve()
        .then(() => work(() => undefined))
        .finally(() => {
          options?.onSpanFinish?.();
          options?.onComplete?.(performance.now() - start);
        });
    }

    let operation: Promise<T> | undefined;
    const execute = (span?: Span): Promise<T> => {
      if (operation) return operation;
      options?.onSpanStart?.(span);
      const setAttrs = (attrs: Record<string, ClosedSpanAttributeValue | undefined>) => {
        applyClosedAttributes(span, attrs);
      };
      let pending: Promise<T>;
      try {
        pending = Promise.resolve(work(setAttrs));
      } catch (syncError) {
        pending = Promise.reject(syncError);
      }
      operation = pending.then(
          (value) => {
            options?.onSpanFinish?.();
            options?.onComplete?.(performance.now() - start);
            try {
              span?.end();
            } catch {
              // Observability must never break reads.
            }
            return value;
          },
          (error) => {
            options?.onSpanFinish?.();
            options?.onComplete?.(performance.now() - start);
            try {
              // Status code only — never attach exception messages to spans.
              span?.setStatus({ code: SpanStatusCode.ERROR });
            } catch {
              // Ignore span status errors.
            }
            try {
              span?.end();
            } catch {
              // Ignore span end errors.
            }
            throw error;
          },
        );
      return operation;
    };

    try {
      const sanitized = sanitizeClosedAttributes(attributes);
      const traced = trace.getTracer(tracerName).startActiveSpan(
        spanName,
        sanitized ? { attributes: sanitized } : {},
        (span) => execute(span),
      );
      void Promise.resolve(traced).catch(() => undefined);
    } catch {
      // Fall back to untraced execution if span creation throws.
    }

    return operation ?? execute();
  });
}

type AttentionTiming<Phase extends string, Attrs extends Record<string, ClosedSpanAttributeValue | undefined>> = {
  run<T>(
    attributes: Attrs,
    work: (setAttributes: (attrs: Attrs) => void) => Promise<T>,
  ): Promise<T>;
  time<T>(
    phase: Phase,
    work: (setAttributes: (attrs: Attrs) => void) => Promise<T>,
    attributes?: Attrs,
  ): Promise<T>;
  header(): string;
};

export type AttentionReadTiming = AttentionTiming<AttentionReadPhase, AttentionReadSpanAttributes> & {
  /**
   * Emit a foldable OTel child span beneath `attention.read.lane_review_liveness`
   * without adding sub-phase entries to the `Server-Timing` HTTP header.
   */
  traceReviewLiveness: AttentionReviewLivenessTracer;
  noteCleared(causes: readonly string[]): void;
};
export type AttentionHistoryTiming = AttentionTiming<AttentionHistoryPhase, AttentionHistorySpanAttributes>;

function createAttentionTiming<
  Phase extends string,
  Attrs extends Record<string, ClosedSpanAttributeValue | undefined>,
>(config: {
  tracerName: string;
  rootSpanName: string;
  rootMetricName: string;
  phaseMetricPrefix: string;
}): AttentionTiming<Phase, Attrs> {
  const start = performance.now();
  const durations = new Map<Phase, number>();
  let activeRoot: { span: Span | undefined; active: boolean } | undefined;
  return {
    run(attributes, work) {
      if (activeRoot?.active) {
        const current = activeRoot;
        applyClosedAttributes(current.span, attributes);
        const setAttrs = (attrs: Attrs) => {
          if (current.active) applyClosedAttributes(current.span, attrs);
        };
        return Promise.resolve().then(() => work(setAttrs));
      }
      const entry: { span: Span | undefined; active: boolean } = { span: undefined, active: true };
      return runTracedSpan(config.tracerName, config.rootSpanName, attributes, work, {
        onSpanStart(span) {
          entry.span = span;
          activeRoot = entry;
        },
        onSpanFinish() {
          entry.active = false;
          if (activeRoot === entry) activeRoot = undefined;
        },
      });
    },
    time(phase, work, attributes) {
      return runTracedSpan(
        config.tracerName,
        `${config.rootSpanName}.${phase}`,
        attributes,
        work,
        {
          onComplete(durationMs) {
            durations.set(phase, (durations.get(phase) ?? 0) + durationMs);
          },
        },
      );
    },
    header() {
      const sortedPhases = [...durations].sort((a, b) => b[1] - a[1]);
      return [
        `${config.rootMetricName};dur=${(performance.now() - start).toFixed(1)}`,
        ...sortedPhases.map(([phase, duration]) => `${config.phaseMetricPrefix}_${phase};dur=${duration.toFixed(1)}`),
      ].join(", ");
    },
  };
}

export function createAttentionReadTiming(): AttentionReadTiming {
  const base = createAttentionTiming<AttentionReadPhase, AttentionReadSpanAttributes>({
    tracerName: "paperclip.attention-read",
    rootSpanName: "attention.read",
    rootMetricName: "paperclip_attention",
    phaseMetricPrefix: "attention",
  });
  let clearedCauses: readonly string[] = [];
  return {
    ...base,
    noteCleared(causes) {
      clearedCauses = causes;
    },
    header() {
      return clearedCauses.length === 0
        ? base.header()
        : `${base.header()}, attention_cleared;desc="${clearedCauses.join(" ")}"`;
    },
    traceReviewLiveness(subPhase, work, attributes) {
      return runTracedSpan(
        "paperclip.attention-read",
        `attention.read.lane_review_liveness.${subPhase}`,
        attributes,
        work,
      );
    },
  };
}

export function createAttentionHistoryTiming(): AttentionHistoryTiming {
  return createAttentionTiming<AttentionHistoryPhase, AttentionHistorySpanAttributes>({
    tracerName: "paperclip.attention-history",
    rootSpanName: "attention.history",
    rootMetricName: "paperclip_attention_history",
    phaseMetricPrefix: "history",
  });
}
