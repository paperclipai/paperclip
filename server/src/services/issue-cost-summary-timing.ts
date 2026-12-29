import { AsyncLocalStorage } from "node:async_hooks";
import { SpanStatusCode, trace, type Span } from "@opentelemetry/api";

// Closed, content-free Observability dimensions (operator-gated via
// OTEL_EXPORTER_OTLP_ENDPOINT; strictly no-op when unset). Server-Timing
// exposes compact phase durations without raw IDs or user text.

export type IssueCostSummaryPhase = "lookup" | "access" | "tree" | "events" | "runs";

type AllowedAttributeValue = string | number | boolean;

export type IssueCostSummaryRootAttributes = {
  "cost_summary.exclude_root"?: boolean;
  "cost_summary.issue_count"?: number;
  "cost_summary.run_count"?: number;
};

export interface IssueCostSummaryReadTiming {
  run<T>(work: () => Promise<T>): Promise<T>;
  time<T>(phase: IssueCostSummaryPhase, read: () => Promise<T>): Promise<T>;
  setAttributes(attributes: IssueCostSummaryRootAttributes): void;
  header(): string;
}

const activeTimingStorage = new AsyncLocalStorage<IssueCostSummaryReadTiming>();

export function currentIssueCostSummaryTiming(): IssueCostSummaryReadTiming | undefined {
  return activeTimingStorage.getStore();
}

function otelEndpointConfigured(): boolean {
  return Boolean(process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim());
}

function setClosedAttributes(span: Span | undefined, attributes?: Record<string, AllowedAttributeValue | undefined>) {
  if (!span || !attributes) return;
  for (const [key, value] of Object.entries(attributes)) {
    if (value === undefined) continue;
    try {
      span.setAttribute(key, value);
    } catch {
      // Observability must never disrupt request handling.
    }
  }
}

function runWithOptionalSpan<T>(
  spanName: string,
  attributes: Record<string, AllowedAttributeValue | undefined> | undefined,
  work: (span?: Span) => Promise<T>,
): Promise<T> {
  if (!otelEndpointConfigured()) return work(undefined);

  let operation: Promise<T> | undefined;
  const invoke = (span?: Span): Promise<T> => {
    if (operation) return operation;
    operation = Promise.resolve()
      .then(() => work(span))
      .catch((error) => {
        try {
          span?.setStatus({ code: SpanStatusCode.ERROR });
        } catch {
          // Preserve original error.
        }
        throw error;
      })
      .finally(() => {
        try {
          span?.end();
        } catch {
          // Never mask request outcome on teardown failure.
        }
      });
    return operation;
  };

  try {
    const cleanAttributes = attributes
      ? Object.fromEntries(
          Object.entries(attributes).filter((entry): entry is [string, AllowedAttributeValue] => entry[1] !== undefined),
        )
      : undefined;
    const traced = trace
      .getTracer("paperclip.costs")
      .startActiveSpan(
        spanName,
        cleanAttributes && Object.keys(cleanAttributes).length > 0 ? { attributes: cleanAttributes } : {},
        (span) => invoke(span),
      );
    void Promise.resolve(traced).catch(() => undefined);
  } catch {
    // Fail open if tracer lookup or span creation throws.
  }
  return operation ?? invoke(undefined);
}

export function createIssueCostSummaryReadTiming(
  initialAttributes?: IssueCostSummaryRootAttributes,
): IssueCostSummaryReadTiming {
  const start = performance.now();
  const durations = new Map<IssueCostSummaryPhase, number>();
  let rootSpan: Span | undefined;
  const pendingAttributes: Record<string, AllowedAttributeValue | undefined> = {
    ...(initialAttributes ?? {}),
  };

  const timing: IssueCostSummaryReadTiming = {
    run<T>(work: () => Promise<T>): Promise<T> {
      return activeTimingStorage.run(timing, () =>
        runWithOptionalSpan("issue_cost_summary.read", pendingAttributes, async (span) => {
          rootSpan = span;
          try {
            return await work();
          } finally {
            rootSpan = undefined;
          }
        }),
      );
    },
    time<T>(phase: IssueCostSummaryPhase, read: () => Promise<T>): Promise<T> {
      const phaseStart = performance.now();
      return runWithOptionalSpan(`issue_cost_summary.read.${phase}`, undefined, () => read()).finally(() => {
        durations.set(phase, (durations.get(phase) ?? 0) + (performance.now() - phaseStart));
      });
    },
    setAttributes(attributes: IssueCostSummaryRootAttributes) {
      Object.assign(pendingAttributes, attributes);
      setClosedAttributes(rootSpan, attributes);
    },
    header() {
      return [
        `paperclip_cost_summary;dur=${(performance.now() - start).toFixed(1)}`,
        ...[...durations].map(([phase, duration]) => `cost_summary_${phase};dur=${duration.toFixed(1)}`),
      ].join(", ");
    },
  };

  return timing;
}
