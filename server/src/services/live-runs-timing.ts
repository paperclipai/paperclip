import { SpanStatusCode, trace, type Span } from "@opentelemetry/api";

// Closed, content-free Observability dimensions (operator-gated via
// OTEL_EXPORTER_OTLP_ENDPOINT; strictly no-op when unset, even if another
// library registers an OTel provider). Server-Timing exposes the same phase
// durations in DevTools without carrying IDs, prompts, or error text.

export type LiveRunsReadPhase =
  | "access"
  | "query"
  | "distinct_tasks"
  | "recent_pad"
  | "projections"
  | "projections_finalizations"
  | "projections_queue_lines"
  | "projections_predecessor_cleanup"
  | "read_decisions"
  | "output_silence"
  | "redaction";

export type IssueLiveRunsReadPhase =
  | "issue_lookup"
  | "query"
  | "projections"
  | "output_silence";

export type RecentTasksReadPhase =
  | "access"
  | "company_access"
  | "query";

export type LiveRunsMode = "live" | "padded" | "distinct_tasks";

type AllowedAttributeValue = string | number | boolean;

export type LiveRunsRootAttributes = {
  "live_runs.mode"?: LiveRunsMode;
  "live_runs.limit"?: number;
  "live_runs.min_count"?: number;
  "live_runs.row_count"?: number;
  "live_runs.readable_count"?: number;
  "live_runs.running_count"?: number;
  "live_runs.queued_count"?: number;
};

export type IssueLiveRunsRootAttributes = {
  "live_runs.row_count"?: number;
};

export type RecentTasksRootAttributes = {
  "recent_tasks.entry_count"?: number;
};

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
  tracerName: string,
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
          // Preserve the original error if status recording fails.
        }
        throw error;
      })
      .finally(() => {
        try {
          span?.end();
        } catch {
          // Never mask the request outcome on span teardown failure.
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
      .getTracer(tracerName)
      .startActiveSpan(
        spanName,
        cleanAttributes && Object.keys(cleanAttributes).length > 0 ? { attributes: cleanAttributes } : {},
        (span) => invoke(span),
      );
    // Own the work promise so an SDK rejection never creates an unhandled
    // rejection or runs `work` a second time.
    void Promise.resolve(traced).catch(() => undefined);
  } catch {
    // Fail open if tracer lookup or span creation throws.
  }
  return operation ?? invoke(undefined);
}

interface ScopedReadTiming<
  Phase extends string,
  RootAttrs extends Record<string, AllowedAttributeValue | undefined>,
> {
  run<T>(work: () => Promise<T>): Promise<T>;
  time<T>(phase: Phase, read: () => Promise<T>): Promise<T>;
  setAttributes(attributes: RootAttrs): void;
  header(): string;
}

function createScopedReadTiming<
  Phase extends string,
  RootAttrs extends Record<string, AllowedAttributeValue | undefined>,
>(config: {
  tracerName: string;
  rootSpanName: string;
  phaseSpanPrefix: string;
  totalMetricName: string;
  phaseMetricPrefix: string;
  initialAttributes?: RootAttrs;
}): ScopedReadTiming<Phase, RootAttrs> {
  const start = performance.now();
  const durations = new Map<Phase, number>();
  let rootSpan: Span | undefined;
  const pendingAttributes: Record<string, AllowedAttributeValue | undefined> = {
    ...(config.initialAttributes ?? {}),
  };

  return {
    run<T>(work: () => Promise<T>): Promise<T> {
      return runWithOptionalSpan(
        config.tracerName,
        config.rootSpanName,
        pendingAttributes,
        async (span) => {
          rootSpan = span;
          try {
            return await work();
          } finally {
            rootSpan = undefined;
          }
        },
      );
    },
    time<T>(phase: Phase, read: () => Promise<T>): Promise<T> {
      const phaseStart = performance.now();
      return runWithOptionalSpan(
        config.tracerName,
        `${config.phaseSpanPrefix}.${phase}`,
        undefined,
        () => read(),
      ).finally(() => {
        durations.set(phase, (durations.get(phase) ?? 0) + (performance.now() - phaseStart));
      });
    },
    setAttributes(attributes: RootAttrs) {
      Object.assign(pendingAttributes, attributes);
      setClosedAttributes(rootSpan, attributes);
    },
    header() {
      return [
        `${config.totalMetricName};dur=${(performance.now() - start).toFixed(1)}`,
        ...[...durations].map(([phase, duration]) => `${config.phaseMetricPrefix}_${phase};dur=${duration.toFixed(1)}`),
      ].join(", ");
    },
  };
}

export type LiveRunsReadTiming = ScopedReadTiming<LiveRunsReadPhase, LiveRunsRootAttributes>;
export type IssueLiveRunsReadTiming = ScopedReadTiming<IssueLiveRunsReadPhase, IssueLiveRunsRootAttributes>;
export type RecentTasksReadTiming = ScopedReadTiming<RecentTasksReadPhase, RecentTasksRootAttributes>;

export function createLiveRunsReadTiming(initialAttributes?: LiveRunsRootAttributes): LiveRunsReadTiming {
  return createScopedReadTiming<LiveRunsReadPhase, LiveRunsRootAttributes>({
    tracerName: "paperclip.live-runs",
    rootSpanName: "live_runs.read",
    phaseSpanPrefix: "live_runs.read",
    totalMetricName: "paperclip_live_runs",
    phaseMetricPrefix: "live_runs",
    initialAttributes,
  });
}

export function createIssueLiveRunsReadTiming(): IssueLiveRunsReadTiming {
  return createScopedReadTiming<IssueLiveRunsReadPhase, IssueLiveRunsRootAttributes>({
    tracerName: "paperclip.live-runs",
    rootSpanName: "issue_live_runs.read",
    phaseSpanPrefix: "issue_live_runs.read",
    totalMetricName: "paperclip_issue_live_runs",
    phaseMetricPrefix: "issue_live_runs",
  });
}

export function createRecentTasksReadTiming(): RecentTasksReadTiming {
  return createScopedReadTiming<RecentTasksReadPhase, RecentTasksRootAttributes>({
    tracerName: "paperclip.recent-tasks",
    rootSpanName: "recent_tasks.read",
    phaseSpanPrefix: "recent_tasks.read",
    totalMetricName: "paperclip_recent_tasks",
    phaseMetricPrefix: "recent_tasks",
  });
}
