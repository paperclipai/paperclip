import { SpanStatusCode, trace, type Span } from "@opentelemetry/api";

export type ChatBootstrapPhase =
  | "company"
  | "resolve"
  | "filter"
  | "batch"
  | "agent"
  | "labels"
  | "core"
  | "comments"
  | "activity"
  | "runs"
  | "presence"
  | "interactions"
  | "attachments";

export type ChatBootstrapDetailSpan =
  | "core.documents"
  | "core.work_products"
  | "core.channel"
  | "comments.raw"
  | "comments.enrich"
  | "comments.swarm"
  | "comments.redactor"
  | "comments.input_facts";

export type ChatBootstrapKind = "prefix_chat" | "single_issue" | "batch_issues";

type AllowedAttributeValue = string | number | boolean;

export type ChatBootstrapRootAttributes = {
  "chat_bootstrap.kind"?: ChatBootstrapKind;
  "chat_bootstrap.has_conversation"?: boolean;
  "chat_bootstrap.is_conversation"?: boolean;
  "chat_bootstrap.requested_count"?: number;
  "chat_bootstrap.item_count"?: number;
  "chat_bootstrap.comment_count"?: number;
  "chat_bootstrap.activity_count"?: number;
  "chat_bootstrap.run_count"?: number;
};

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
      void 0;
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
          void 0;
        }
        throw error;
      })
      .finally(() => {
        try {
          span?.end();
        } catch {
          void 0;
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
      .getTracer("paperclip.chat-bootstrap")
      .startActiveSpan(
        spanName,
        cleanAttributes && Object.keys(cleanAttributes).length > 0
          ? { attributes: cleanAttributes }
          : {},
        (span) => invoke(span),
      );
    void Promise.resolve(traced).catch(() => undefined);
  } catch {
    void 0;
  }
  return operation ?? invoke(undefined);
}

export interface ChatBootstrapTiming {
  run<T>(work: () => Promise<T>): Promise<T>;
  time<T>(phase: ChatBootstrapPhase, read: () => Promise<T>): Promise<T>;
  timeSpanOnly<T>(detail: ChatBootstrapDetailSpan, read: () => Promise<T>): Promise<T>;
  setAttributes(attributes: ChatBootstrapRootAttributes): void;
  header(): string;
}

export function createChatBootstrapTiming(
  initialAttributes?: ChatBootstrapRootAttributes,
): ChatBootstrapTiming {
  const start = performance.now();
  const durations = new Map<ChatBootstrapPhase, number>();
  let rootSpan: Span | undefined;
  const pendingAttributes: Record<string, AllowedAttributeValue | undefined> = {
    ...(initialAttributes ?? {}),
  };

  return {
    run<T>(work: () => Promise<T>): Promise<T> {
      return runWithOptionalSpan("chat_bootstrap.read", pendingAttributes, async (span) => {
        rootSpan = span;
        try {
          return await work();
        } finally {
          rootSpan = undefined;
        }
      });
    },
    time<T>(phase: ChatBootstrapPhase, read: () => Promise<T>): Promise<T> {
      const phaseStart = performance.now();
      return runWithOptionalSpan(`chat_bootstrap.${phase}`, undefined, () => read()).finally(() => {
        durations.set(phase, (durations.get(phase) ?? 0) + (performance.now() - phaseStart));
      });
    },
    timeSpanOnly<T>(detail: ChatBootstrapDetailSpan, read: () => Promise<T>): Promise<T> {
      return runWithOptionalSpan(`chat_bootstrap.${detail}`, undefined, () => read());
    },
    setAttributes(attributes: ChatBootstrapRootAttributes) {
      Object.assign(pendingAttributes, attributes);
      setClosedAttributes(rootSpan, attributes);
    },
    header() {
      const ordered = [...durations.entries()].sort((left, right) => right[1] - left[1]);
      return [
        `paperclip_chat_boot;dur=${(performance.now() - start).toFixed(1)}`,
        ...ordered.map(([phase, duration]) => `cb_${phase};dur=${duration.toFixed(1)}`),
      ].join(", ");
    },
  };
}
