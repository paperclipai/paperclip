import { SpanStatusCode, trace, type Span } from "@opentelemetry/api";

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

export type ProjectListView = "full" | "summary";

export type ProjectListPhase =
  | "candidates"
  | "list"
  | "decide"
  | "trust"
  | "filter";

export type ProjectListSpanAttributes = Readonly<{
  "paperclip.project_list.view"?: ProjectListView;
  "paperclip.project_list.count"?: number;
}>;

export type ProjectListPhaseDurations = ReadonlyArray<readonly [ProjectListPhase, number]>;

export type ProjectChatTasksPhase =
  | "access"
  | "linked"
  | "issues"
  | "asking"
  | "groups";

export type ProjectChatTasksSpanAttributes = Readonly<{
  "paperclip.project_chat_tasks.has_cursor"?: boolean;
  "paperclip.project_chat_tasks.has_search"?: boolean;
  "paperclip.project_chat_tasks.linked_count"?: number;
  "paperclip.project_chat_tasks.count"?: number;
}>;

export type ProjectChatTasksPhaseDurations = ReadonlyArray<
  readonly [ProjectChatTasksPhase, number]
>;

type AnyProjectSpanAttributes =
  | ProjectReadSpanAttributes
  | ProjectListSpanAttributes
  | ProjectChatTasksSpanAttributes;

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
  read: (span?: Span) => Promise<T>,
  attributes?: AnyProjectSpanAttributes,
): Promise<T> {
  if (!isProjectReadOtelEnabled()) return read(undefined);
  let invoked = false;
  try {
    const tracer = trace.getTracer(PROJECT_READ_OTEL_TRACER_NAME);
    const execute = async (span: Span): Promise<T> => {
      invoked = true;
      try {
        return await read(span);
      } catch (error) {
        try {
          span.setStatus({ code: SpanStatusCode.ERROR });
        } catch {
          void 0;
        }
        throw error;
      } finally {
        try {
          span.end();
        } catch {
          void 0;
        }
      }
    };
    const cleanAttributes = attributes
      ? Object.fromEntries(
          Object.entries(attributes).filter((entry) => entry[1] !== undefined),
        )
      : undefined;
    return cleanAttributes && Object.keys(cleanAttributes).length > 0
      ? tracer.startActiveSpan(spanName, { attributes: cleanAttributes }, execute)
      : tracer.startActiveSpan(spanName, execute);
  } catch (error) {
    if (invoked) throw error;
    return read(undefined);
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

export interface ProjectListTiming {
  run<T>(work: () => Promise<T>): Promise<T>;
  time<T>(
    phase: ProjectListPhase,
    read: () => Promise<T>,
    extraAttributes?: ProjectListSpanAttributes,
  ): Promise<T>;
  setAttributes(attributes: ProjectListSpanAttributes): void;
  phases(): ProjectListPhaseDurations;
  header(): string;
}

export function createProjectListTiming(options: {
  view: ProjectListView;
}): ProjectListTiming {
  const start = performance.now();
  const durations = new Map<ProjectListPhase, number>();
  let rootSpan: Span | undefined;
  const baseAttributes: ProjectListSpanAttributes = {
    "paperclip.project_list.view": options.view,
  };
  let pendingRootAttributes: ProjectListSpanAttributes = { ...baseAttributes };

  const setSpanAttributes = (span: Span | undefined, attributes: ProjectListSpanAttributes) => {
    if (!span) return;
    for (const [key, value] of Object.entries(attributes)) {
      if (value === undefined) continue;
      try {
        span.setAttribute(key, value);
      } catch {
        void 0;
      }
    }
  };

  return {
    run<T>(work: () => Promise<T>): Promise<T> {
      return runObservedProjectReadPhase(
        "project.list",
        async (span) => {
          rootSpan = span;
          try {
            return await work();
          } finally {
            rootSpan = undefined;
          }
        },
        pendingRootAttributes,
      );
    },
    time<T>(
      phase: ProjectListPhase,
      read: () => Promise<T>,
      extraAttributes?: ProjectListSpanAttributes,
    ): Promise<T> {
      return runObservedProjectReadPhase(
        `project.list.${phase}`,
        async () => {
          const phaseStart = performance.now();
          try {
            return await read();
          } finally {
            durations.set(phase, (durations.get(phase) ?? 0) + (performance.now() - phaseStart));
          }
        },
        extraAttributes ? { ...baseAttributes, ...extraAttributes } : baseAttributes,
      );
    },
    setAttributes(attributes: ProjectListSpanAttributes) {
      pendingRootAttributes = { ...pendingRootAttributes, ...attributes };
      setSpanAttributes(rootSpan, attributes);
    },
    phases(): ProjectListPhaseDurations {
      return [...durations];
    },
    header(): string {
      const ordered = [...durations.entries()].sort((left, right) => right[1] - left[1]);
      return [
        `paperclip_projects;dur=${(performance.now() - start).toFixed(1)}`,
        ...ordered.map(([phase, duration]) => `projects_${phase};dur=${duration.toFixed(1)}`),
      ].join(", ");
    },
  };
}

export interface ProjectChatTasksTiming {
  run<T>(work: () => Promise<T>): Promise<T>;
  time<T>(
    phase: ProjectChatTasksPhase,
    read: () => Promise<T>,
    extraAttributes?: ProjectChatTasksSpanAttributes,
  ): Promise<T>;
  setAttributes(attributes: ProjectChatTasksSpanAttributes): void;
  phases(): ProjectChatTasksPhaseDurations;
  header(): string;
}

export function createProjectChatTasksTiming(options: {
  hasCursor: boolean;
  hasSearch: boolean;
}): ProjectChatTasksTiming {
  const start = performance.now();
  const durations = new Map<ProjectChatTasksPhase, number>();
  let rootSpan: Span | undefined;
  const baseAttributes: ProjectChatTasksSpanAttributes = {
    "paperclip.project_chat_tasks.has_cursor": options.hasCursor,
    "paperclip.project_chat_tasks.has_search": options.hasSearch,
  };
  let pendingRootAttributes: ProjectChatTasksSpanAttributes = { ...baseAttributes };

  const setSpanAttributes = (
    span: Span | undefined,
    attributes: ProjectChatTasksSpanAttributes,
  ) => {
    if (!span) return;
    for (const [key, value] of Object.entries(attributes)) {
      if (value === undefined) continue;
      try {
        span.setAttribute(key, value);
      } catch {
        void 0;
      }
    }
  };

  return {
    run<T>(work: () => Promise<T>): Promise<T> {
      return runObservedProjectReadPhase(
        "project.chat_tasks",
        async (span) => {
          rootSpan = span;
          try {
            return await work();
          } finally {
            rootSpan = undefined;
          }
        },
        pendingRootAttributes,
      );
    },
    time<T>(
      phase: ProjectChatTasksPhase,
      read: () => Promise<T>,
      extraAttributes?: ProjectChatTasksSpanAttributes,
    ): Promise<T> {
      return runObservedProjectReadPhase(
        `project.chat_tasks.${phase}`,
        async () => {
          const phaseStart = performance.now();
          try {
            return await read();
          } finally {
            durations.set(phase, (durations.get(phase) ?? 0) + (performance.now() - phaseStart));
          }
        },
        extraAttributes ? { ...baseAttributes, ...extraAttributes } : baseAttributes,
      );
    },
    setAttributes(attributes: ProjectChatTasksSpanAttributes) {
      pendingRootAttributes = { ...pendingRootAttributes, ...attributes };
      setSpanAttributes(rootSpan, attributes);
    },
    phases(): ProjectChatTasksPhaseDurations {
      return [...durations];
    },
    header(): string {
      const ordered = [...durations.entries()].sort((left, right) => right[1] - left[1]);
      return [
        `paperclip_project_chat_tasks;dur=${(performance.now() - start).toFixed(1)}`,
        ...ordered.map(([phase, duration]) => `pct_${phase};dur=${duration.toFixed(1)}`),
      ].join(", ");
    },
  };
}
