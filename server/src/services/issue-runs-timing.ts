import { AsyncLocalStorage } from "node:async_hooks";
import { SpanStatusCode, trace, type Span } from "@opentelemetry/api";

// Closed, content-free Observability dimensions (operator-gated via
// OTEL_EXPORTER_OTLP_ENDPOINT; strictly no-op when unset, even if another
// library registers an OTel provider). Server-Timing exposes the same phase
// durations in DevTools without carrying IDs, prompts, or error text.

export type IssueRunsReadPhase = "access" | "query" | "enrich" | "redact";

export type IssueRunsView = "all" | "recent" | "selected";

type AllowedAttributeValue = string | number | boolean;

export type IssueRunsRootAttributes = {
  "issue_runs.view"?: IssueRunsView;
  "issue_runs.count"?: number;
  "issue_runs.is_conversation"?: boolean;
};

export interface IssueRunsTiming {
  run<T>(work: () => Promise<T>): Promise<T>;
  time<T>(phase: IssueRunsReadPhase, read: () => Promise<T>): Promise<T>;
  setAttributes(attributes: IssueRunsRootAttributes): void;
  header(): string;
}

export interface IssueRunsReadContext {
  timing: Pick<IssueRunsTiming, "time">;
  conversationIssueIds?: ReadonlySet<string>;
  onDeferLivenessBackfill?: (callback: () => void) => void;
}

const issueRunsReadContextStorage = new AsyncLocalStorage<IssueRunsReadContext>();

export function withIssueRunsReadContext<T>(
  context: IssueRunsReadContext,
  work: () => Promise<T>,
): Promise<T> {
  return issueRunsReadContextStorage.run(context, work);
}

export function currentIssueRunsReadContext(): IssueRunsReadContext | undefined {
  return issueRunsReadContextStorage.getStore();
}

function otelEndpointConfigured(): boolean {
  return Boolean(process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim());
}

function setClosedAttributes(
  span: Span | undefined,
  attributes?: Record<string, AllowedAttributeValue | undefined>,
) {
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
          Object.entries(attributes).filter(
            (entry): entry is [string, AllowedAttributeValue] => entry[1] !== undefined,
          ),
        )
      : undefined;
    const traced = trace
      .getTracer("paperclip.issue-runs")
      .startActiveSpan(
        spanName,
        cleanAttributes && Object.keys(cleanAttributes).length > 0
          ? { attributes: cleanAttributes }
          : {},
        (span) => invoke(span),
      );
    void Promise.resolve(traced).catch(() => undefined);
  } catch {
    // Fail open if tracer lookup or span creation throws.
  }
  return operation ?? invoke(undefined);
}

export function createIssueRunsTiming(
  initialAttributes?: IssueRunsRootAttributes,
): IssueRunsTiming {
  const start = performance.now();
  const durations = new Map<IssueRunsReadPhase, number>();
  let rootSpan: Span | undefined;
  const pendingAttributes: Record<string, AllowedAttributeValue | undefined> = {
    ...(initialAttributes ?? {}),
  };

  return {
    run<T>(work: () => Promise<T>): Promise<T> {
      return runWithOptionalSpan("issue_runs.read", pendingAttributes, async (span) => {
        rootSpan = span;
        try {
          return await work();
        } finally {
          rootSpan = undefined;
        }
      });
    },
    time<T>(phase: IssueRunsReadPhase, read: () => Promise<T>): Promise<T> {
      const phaseStart = performance.now();
      return runWithOptionalSpan(`issue_runs.read.${phase}`, undefined, () => read()).finally(() => {
        durations.set(phase, (durations.get(phase) ?? 0) + (performance.now() - phaseStart));
      });
    },
    setAttributes(attributes: IssueRunsRootAttributes) {
      Object.assign(pendingAttributes, attributes);
      setClosedAttributes(rootSpan, attributes);
    },
    header() {
      const ordered = [...durations.entries()].sort((left, right) => right[1] - left[1]);
      return [
        `paperclip_issue_runs;dur=${(performance.now() - start).toFixed(1)}`,
        ...ordered.map(([phase, duration]) => `runs_${phase};dur=${duration.toFixed(1)}`),
      ].join(", ");
    },
  };
}
