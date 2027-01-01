import { SpanStatusCode, trace } from "@opentelemetry/api";
import type { IssueListPhase } from "./issues.js";

export const ISSUE_LIST_OTEL_TRACER_NAME = "paperclip.issue-list";

export type IssueListViewDimension = "full" | "compact" | "index" | "rows";

// Closed, content-free phase names for issue list and summary reads.
// OTel spans remain a no-op when OTEL_EXPORTER_OTLP_ENDPOINT is unset;
// Server-Timing makes the same phases inspectable in DevTools.
export type IssueListRoutePhase =
  | "access"
  | "list"
  | "filter"
  | "redact_edges"
  | "interruptions"
  | "handoff"
  | "recovery"
  | "revalidate_recovery"
  | "channels"
  | IssueListPhase;

export type IssueListInterruptionSubphase =
  | "wave1_runs"
  | "wave1_waits"
  | "wave1_gates"
  | "wave2"
  | "fresh_continuation"
  | "restore_holds"
  | "redaction";

export type IssueListHandoffSubphase =
  | "activity"
  | "liveness";

export type IssueListSubphase =
  | `interruptions.${IssueListInterruptionSubphase}`
  | `handoff.${IssueListHandoffSubphase}`;

export type ObservedSubphaseRunner<Phase extends string> = <T>(
  phase: Phase,
  read: () => Promise<T>,
  attributes?: ObservedPhaseAttributes,
) => Promise<T>;

export type IssueSummariesPhase =
  | "access"
  | "summaries"
  | "filter"
  | "navigation"
  | "blocker_attention";

export type IssueCountPhase =
  | "access"
  | "candidates"
  | "liveness"
  | "blocker_attention"
  | "search"
  | "filter";

export type IssueListPhaseDurations = ReadonlyArray<readonly [IssueListRoutePhase, number]>;
export type IssueSummariesPhaseDurations = ReadonlyArray<readonly [IssueSummariesPhase, number]>;
export type IssueCountPhaseDurations = ReadonlyArray<readonly [IssueCountPhase, number]>;

// Closed, content-free span-attribute allowlist for issue-list and summary OTel spans.
export type ObservedPhaseAttributes = Readonly<{
  "paperclip.issue_list.view"?: IssueListViewDimension;
  "paperclip.issue_list.has_ids"?: boolean;
  "paperclip.issue_list.issue_count"?: number;
  "paperclip.issue_summaries.navigation"?: boolean;
  "paperclip.issue_summaries.id_count"?: number;
  "paperclip.issue_count.has_search"?: boolean;
}>;

export function isIssueListOtelEnabled(): boolean {
  return Boolean(process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim());
}

/**
 * Runs an async phase inside an active OpenTelemetry child span when operator
 * OTLP export is configured, or executes directly as a no-op when OTel is off.
 * Never exports error text, raw IDs, or user content, and fails open if the
 * tracer itself throws before invoking `read`.
 */
export function runObservedPhase<T>(
  spanName: string,
  read: () => Promise<T>,
  attributes?: ObservedPhaseAttributes,
): Promise<T> {
  if (!isIssueListOtelEnabled()) return read();
  let invoked = false;
  try {
    const tracer = trace.getTracer(ISSUE_LIST_OTEL_TRACER_NAME);
    const execute = async (span: {
      setStatus(status: { code: SpanStatusCode }): unknown;
      end(): unknown;
    }): Promise<T> => {
      invoked = true;
      try {
        return await read();
      } catch (error) {
        try {
          span.setStatus({ code: SpanStatusCode.ERROR });
        } catch {
          // Never mask the underlying error with telemetry failures.
        }
        throw error;
      } finally {
        try {
          span.end();
        } catch {
          // Never fail a completed read on span cleanup.
        }
      }
    };
    return attributes && Object.keys(attributes).length > 0
      ? tracer.startActiveSpan(spanName, { attributes }, execute)
      : tracer.startActiveSpan(spanName, execute);
  } catch (error) {
    if (invoked) throw error;
    return read();
  }
}

export function createIssueListTiming(options?: {
  view?: IssueListViewDimension;
  hasIds?: boolean;
}) {
  const start = performance.now();
  const durations = new Map<IssueListRoutePhase, number>();
  const baseAttributes: ObservedPhaseAttributes | undefined =
    options?.view !== undefined || options?.hasIds !== undefined
      ? {
          ...(options.view !== undefined ? { "paperclip.issue_list.view": options.view } : {}),
          ...(options.hasIds !== undefined ? { "paperclip.issue_list.has_ids": options.hasIds } : {}),
        }
      : undefined;

  const time = <T>(
    phase: IssueListRoutePhase,
    read: () => Promise<T>,
    extraAttributes?: ObservedPhaseAttributes,
  ): Promise<T> => {
    const attrs =
      baseAttributes && extraAttributes
        ? { ...baseAttributes, ...extraAttributes }
        : (extraAttributes ?? baseAttributes);
    return runObservedPhase(
      `issue.list.${phase}`,
      async () => {
        const phaseStart = performance.now();
        try {
          return await read();
        } finally {
          durations.set(phase, (durations.get(phase) ?? 0) + performance.now() - phaseStart);
        }
      },
      attrs,
    );
  };

  /**
   * Emits a folded OTel child span (`issue.list.<subphase>`) without appending
   * to `Server-Timing`, keeping the response header compact.
   */
  const subphase = <T>(
    phase: IssueListSubphase,
    read: () => Promise<T>,
    extraAttributes?: ObservedPhaseAttributes,
  ): Promise<T> => {
    const attrs =
      baseAttributes && extraAttributes
        ? { ...baseAttributes, ...extraAttributes }
        : (extraAttributes ?? baseAttributes);
    return runObservedPhase(`issue.list.${phase}`, read, attrs);
  };

  return {
    time,
    subphase,
    listPhases: <T>(phase: IssueListPhase, read: () => Promise<T>) => time(phase, read),
    phases(): IssueListPhaseDurations {
      return [...durations];
    },
    header(shared: IssueListPhaseDurations = []) {
      const reported = new Map(shared);
      for (const [phase, duration] of durations) reported.set(phase, duration);
      return [
        `paperclip_issues;dur=${(performance.now() - start).toFixed(1)}`,
        ...[...reported].map(([phase, duration]) => `issues_${phase};dur=${duration.toFixed(1)}`),
      ].join(", ");
    },
  };
}

export function createIssueSummariesTiming(options?: {
  navigation?: boolean;
  idCount?: number;
}) {
  const start = performance.now();
  const durations = new Map<IssueSummariesPhase, number>();
  const baseAttributes: ObservedPhaseAttributes | undefined =
    options?.navigation !== undefined || options?.idCount !== undefined
      ? {
          ...(options.navigation !== undefined
            ? { "paperclip.issue_summaries.navigation": options.navigation }
            : {}),
          ...(options.idCount !== undefined
            ? { "paperclip.issue_summaries.id_count": options.idCount }
            : {}),
        }
      : undefined;

  const time = <T>(phase: IssueSummariesPhase, read: () => Promise<T>): Promise<T> =>
    runObservedPhase(
      `issue.summaries.${phase}`,
      async () => {
        const phaseStart = performance.now();
        try {
          return await read();
        } finally {
          durations.set(phase, (durations.get(phase) ?? 0) + performance.now() - phaseStart);
        }
      },
      baseAttributes,
    );

  return {
    time,
    phases(): IssueSummariesPhaseDurations {
      return [...durations];
    },
    header() {
      return [
        `paperclip_summaries;dur=${(performance.now() - start).toFixed(1)}`,
        ...[...durations].map(([phase, duration]) => `summaries_${phase};dur=${duration.toFixed(1)}`),
      ].join(", ");
    },
  };
}

export function createIssueCountTiming(options?: { hasSearch?: boolean }) {
  const start = performance.now();
  const durations = new Map<IssueCountPhase, number>();
  const baseAttributes: ObservedPhaseAttributes | undefined =
    options?.hasSearch !== undefined
      ? { "paperclip.issue_count.has_search": options.hasSearch }
      : undefined;

  const time = <T>(phase: IssueCountPhase, read: () => Promise<T>): Promise<T> =>
    runObservedPhase(
      `issue.count.${phase}`,
      async () => {
        const phaseStart = performance.now();
        try {
          return await read();
        } finally {
          durations.set(phase, (durations.get(phase) ?? 0) + performance.now() - phaseStart);
        }
      },
      baseAttributes,
    );

  return {
    time,
    phases(): IssueCountPhaseDurations {
      return [...durations];
    },
    header(shared: IssueCountPhaseDurations = []) {
      const reported = new Map(shared);
      for (const [phase, duration] of durations) reported.set(phase, duration);
      return [
        `paperclip_issues_count;dur=${(performance.now() - start).toFixed(1)}`,
        ...[...reported].map(([phase, duration]) => `issues_count_${phase};dur=${duration.toFixed(1)}`),
      ].join(", ");
    },
  };
}
