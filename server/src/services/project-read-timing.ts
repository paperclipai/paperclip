import { SpanStatusCode, trace } from "@opentelemetry/api";

export const PROJECT_READ_OTEL_TRACER_NAME = "paperclip.project-read";

export type ProjectReadLookupKind = "uuid" | "slug";

// Closed, content-free phase names for project detail reads.
// OTel spans remain a no-op when OTEL_EXPORTER_OTLP_ENDPOINT is unset;
// Server-Timing makes top-level phases inspectable in DevTools while staying compact.
export type ProjectReadPhase =
  | "resolve"
  | "access"
  | "trust"
  | "hydrate";

export type ProjectReadHydrateSubphase =
  | "goals"
  | "workspaces"
  | "providers"
  | "managed";

// Closed, low-cardinality, content-free span-attribute allowlist for project detail OTel spans.
// Never add user text, slugs, UUIDs, project names, or SQL here.
export type ProjectReadSpanAttributes = Readonly<{
  "paperclip.project_read.lookup_kind"?: ProjectReadLookupKind;
  "paperclip.project_read.preloaded_row"?: boolean;
  "paperclip.project_read.found"?: boolean;
  "paperclip.project_read.goal_count"?: number;
  "paperclip.project_read.workspace_count"?: number;
  "paperclip.project_read.provider_count"?: number;
  "paperclip.project_read.has_managed_plugin"?: boolean;
}>;

export type ProjectReadSubphaseRunner = <T>(
  phase: ProjectReadHydrateSubphase,
  read: () => Promise<T>,
  attributes?: ProjectReadSpanAttributes,
) => Promise<T>;

export type ProjectReadPhaseDurations = ReadonlyArray<readonly [ProjectReadPhase, number]>;

export function isProjectReadOtelEnabled(): boolean {
  return Boolean(process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim());
}

/**
 * Runs an async phase inside an active OpenTelemetry child span when operator
 * OTLP export is configured, or executes directly as a no-op when OTel is off.
 * Never exports error text, raw IDs, slugs, or user content, and fails open if
 * the tracer itself throws before invoking `read`.
 */
export function runObservedProjectReadPhase<T>(
  spanName: string,
  read: () => Promise<T>,
  attributes?: ProjectReadSpanAttributes,
): Promise<T> {
  if (!isProjectReadOtelEnabled()) return read();
  let invoked = false;
  try {
    const tracer = trace.getTracer(PROJECT_READ_OTEL_TRACER_NAME);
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

export interface ProjectReadTiming {
  time<T>(
    phase: ProjectReadPhase,
    read: () => Promise<T>,
    extraAttributes?: ProjectReadSpanAttributes,
  ): Promise<T>;
  subphase: ProjectReadSubphaseRunner;
  phases(): ProjectReadPhaseDurations;
  header(): string;
}

export function createProjectReadTiming(options?: {
  lookupKind?: ProjectReadLookupKind;
}): ProjectReadTiming {
  const start = performance.now();
  const durations = new Map<ProjectReadPhase, number>();
  const baseAttributes: ProjectReadSpanAttributes | undefined =
    options?.lookupKind !== undefined
      ? { "paperclip.project_read.lookup_kind": options.lookupKind }
      : undefined;

  const mergeAttributes = (
    extraAttributes?: ProjectReadSpanAttributes,
  ): ProjectReadSpanAttributes | undefined => {
    if (baseAttributes && extraAttributes) {
      return { ...baseAttributes, ...extraAttributes };
    }
    return extraAttributes ?? baseAttributes;
  };

  const time = <T>(
    phase: ProjectReadPhase,
    read: () => Promise<T>,
    extraAttributes?: ProjectReadSpanAttributes,
  ): Promise<T> =>
    runObservedProjectReadPhase(
      `project.read.${phase}`,
      async () => {
        const phaseStart = performance.now();
        try {
          return await read();
        } finally {
          durations.set(phase, (durations.get(phase) ?? 0) + (performance.now() - phaseStart));
        }
      },
      mergeAttributes(extraAttributes),
    );

  /**
   * Emits a folded OTel child span (`project.read.<subphase>`) without appending
   * to `Server-Timing`, keeping the response header compact.
   */
  const subphase: ProjectReadSubphaseRunner = <T>(
    phase: ProjectReadHydrateSubphase,
    read: () => Promise<T>,
    extraAttributes?: ProjectReadSpanAttributes,
  ): Promise<T> =>
    runObservedProjectReadPhase(
      `project.read.${phase}`,
      read,
      mergeAttributes(extraAttributes),
    );

  return {
    time,
    subphase,
    phases(): ProjectReadPhaseDurations {
      return [...durations];
    },
    header(): string {
      return [
        `paperclip_project;dur=${(performance.now() - start).toFixed(1)}`,
        ...[...durations].map(([phase, duration]) => `project_${phase};dur=${duration.toFixed(1)}`),
      ].join(", ");
    },
  };
}
