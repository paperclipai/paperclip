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
  | "receipts";

export type AttentionHistoryPhase =
  | "bootstrap"
  | "scope_inputs"
  | "interactions"
  | "decisions"
  | "approvals"
  | "handled_for";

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
};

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
  onComplete?: (durationMs: number) => void,
): Promise<T> {
  return withDatabaseOperation(spanName, () => {
    const start = performance.now();
    if (!isOtelEndpointEnabled()) {
      return Promise.resolve()
        .then(() => work(() => undefined))
        .finally(() => {
          onComplete?.(performance.now() - start);
        });
    }

    let operation: Promise<T> | undefined;
    const execute = (span?: Span): Promise<T> => {
      if (operation) return operation;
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
            onComplete?.(performance.now() - start);
            try {
              span?.end();
            } catch {
              // Observability must never break reads.
            }
            return value;
          },
          (error) => {
            onComplete?.(performance.now() - start);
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

export type AttentionReadTiming = {
  run<T>(
    attributes: AttentionReadSpanAttributes,
    work: (setAttributes: (attrs: AttentionReadSpanAttributes) => void) => Promise<T>,
  ): Promise<T>;
  time<T>(
    phase: AttentionReadPhase,
    work: (setAttributes: (attrs: AttentionReadSpanAttributes) => void) => Promise<T>,
    attributes?: AttentionReadSpanAttributes,
  ): Promise<T>;
  header(): string;
};

export function createAttentionReadTiming(): AttentionReadTiming {
  const start = performance.now();
  const durations = new Map<AttentionReadPhase, number>();
  return {
    run(attributes, work) {
      return runTracedSpan("paperclip.attention-read", "attention.read", attributes, work);
    },
    time(phase, work, attributes) {
      return runTracedSpan(
        "paperclip.attention-read",
        `attention.read.${phase}`,
        attributes,
        work,
        (durationMs) => {
          durations.set(phase, (durations.get(phase) ?? 0) + durationMs);
        },
      );
    },
    header() {
      return [
        `paperclip_attention;dur=${(performance.now() - start).toFixed(1)}`,
        ...[...durations].map(([phase, duration]) => `attention_${phase};dur=${duration.toFixed(1)}`),
      ].join(", ");
    },
  };
}

export type AttentionHistoryTiming = {
  run<T>(
    attributes: AttentionHistorySpanAttributes,
    work: (setAttributes: (attrs: AttentionHistorySpanAttributes) => void) => Promise<T>,
  ): Promise<T>;
  time<T>(
    phase: AttentionHistoryPhase,
    work: (setAttributes: (attrs: AttentionHistorySpanAttributes) => void) => Promise<T>,
    attributes?: AttentionHistorySpanAttributes,
  ): Promise<T>;
  header(): string;
};

export function createAttentionHistoryTiming(): AttentionHistoryTiming {
  const start = performance.now();
  const durations = new Map<AttentionHistoryPhase, number>();
  return {
    run(attributes, work) {
      return runTracedSpan("paperclip.attention-history", "attention.history", attributes, work);
    },
    time(phase, work, attributes) {
      return runTracedSpan(
        "paperclip.attention-history",
        `attention.history.${phase}`,
        attributes,
        work,
        (durationMs) => {
          durations.set(phase, (durations.get(phase) ?? 0) + durationMs);
        },
      );
    },
    header() {
      return [
        `paperclip_attention_history;dur=${(performance.now() - start).toFixed(1)}`,
        ...[...durations].map(([phase, duration]) => `history_${phase};dur=${duration.toFixed(1)}`),
      ].join(", ");
    },
  };
}
