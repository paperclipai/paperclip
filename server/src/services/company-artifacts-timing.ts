import { SpanStatusCode, trace, type Span } from "@opentelemetry/api";
import { withDatabaseOperation } from "@paperclipai/db";
import type { CompanyArtifactGroupBy, CompanyArtifactsQuery } from "@paperclipai/shared";

// Closed, content-free Observability dimensions for company artifacts reads.
// OpenTelemetry remains a strict no-op when OTEL_EXPORTER_OTLP_ENDPOINT is unset
// (even if another library registers a global tracer provider); Server-Timing
// always records compact phase durations for DevTools and diagnostics.

export type CompanyArtifactsReadPhase =
  | "auth"
  | "search_probe"
  | "sources"
  | "top_up"
  | "ancestors"
  | "previews";

export type CompanyArtifactsReadSpanAttributes = {
  "artifacts.read.view"?: "list" | "picker";
  "artifacts.read.group_by"?: CompanyArtifactGroupBy;
  "artifacts.read.kind"?: CompanyArtifactsQuery["kind"];
  "artifacts.read.starred"?: boolean;
  "artifacts.read.has_search"?: boolean;
  "artifacts.read.has_cursor"?: boolean;
  "artifacts.read.has_group_issue"?: boolean;
  "artifacts.read.limit"?: number;
  "artifacts.read.result_count"?: number;
  "artifacts.read.preview_doc_cached_count"?: number;
  "artifacts.read.preview_doc_fetched_count"?: number;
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

function runTracedSpan<T>(
  spanName: string,
  attributes: Record<string, ClosedSpanAttributeValue | undefined> | undefined,
  work: (setAttributes: (attrs: CompanyArtifactsReadSpanAttributes) => void) => Promise<T>,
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
      const setAttrs = (attrs: CompanyArtifactsReadSpanAttributes) => {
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
      const traced = trace.getTracer("paperclip.artifacts-read").startActiveSpan(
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

export type CompanyArtifactsReadTiming = {
  run<T>(
    attributes: CompanyArtifactsReadSpanAttributes,
    work: (setAttributes: (attrs: CompanyArtifactsReadSpanAttributes) => void) => Promise<T>,
  ): Promise<T>;
  time<T>(
    phase: CompanyArtifactsReadPhase,
    work: (setAttributes: (attrs: CompanyArtifactsReadSpanAttributes) => void) => Promise<T>,
    attributes?: CompanyArtifactsReadSpanAttributes,
  ): Promise<T>;
  header(): string;
};

export function createCompanyArtifactsReadTiming(): CompanyArtifactsReadTiming {
  const start = performance.now();
  const durations = new Map<CompanyArtifactsReadPhase, number>();
  let activeRoot: { span: Span | undefined; active: boolean } | undefined;

  return {
    run(attributes, work) {
      if (activeRoot?.active) {
        const current = activeRoot;
        applyClosedAttributes(current.span, attributes);
        const setAttrs = (attrs: CompanyArtifactsReadSpanAttributes) => {
          if (current.active) applyClosedAttributes(current.span, attrs);
        };
        return Promise.resolve().then(() => work(setAttrs));
      }
      const entry: { span: Span | undefined; active: boolean } = { span: undefined, active: true };
      return runTracedSpan("artifacts.read", attributes, work, {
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
        `artifacts.read.${phase}`,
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
        `paperclip_artifacts;dur=${(performance.now() - start).toFixed(1)}`,
        ...sortedPhases.map(([phase, duration]) => `artifacts_${phase};dur=${duration.toFixed(1)}`),
      ].join(", ");
    },
  };
}
