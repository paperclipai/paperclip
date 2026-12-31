import { SpanStatusCode, trace, type Span } from "@opentelemetry/api";

export const AGENT_CHAT_READ_OTEL_TRACER_NAME = "paperclip.agent-chat-read";

export type AgentChatReadPhase =
  | "scope"
  | "list"
  | "resolve"
  | "create"
  | "read_state";

export type AgentChatReadKind =
  | "list"
  | "picker"
  | "get_by_ref"
  | "ensure_by_ref";

type AllowedAttributeValue = string | number | boolean;

export type AgentChatReadRootAttributes = {
  "agent_chat.kind"?: AgentChatReadKind;
  "agent_chat.item_count"?: number;
  "agent_chat.created"?: boolean;
};

export function isAgentChatReadOtelEnabled(): boolean {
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
  if (!isAgentChatReadOtelEnabled()) return work(undefined);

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
      .getTracer(AGENT_CHAT_READ_OTEL_TRACER_NAME)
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

export interface AgentChatReadTiming {
  run<T>(work: () => Promise<T>): Promise<T>;
  time<T>(phase: AgentChatReadPhase, read: () => Promise<T>): Promise<T>;
  setAttributes(attributes: AgentChatReadRootAttributes): void;
  header(): string;
}

export function createAgentChatReadTiming(
  initialAttributes?: AgentChatReadRootAttributes,
): AgentChatReadTiming {
  const start = performance.now();
  const durations = new Map<AgentChatReadPhase, number>();
  let rootSpan: Span | undefined;
  const pendingAttributes: Record<string, AllowedAttributeValue | undefined> = {
    ...(initialAttributes ?? {}),
  };

  return {
    run<T>(work: () => Promise<T>): Promise<T> {
      return runWithOptionalSpan("agent_chat.read", pendingAttributes, async (span) => {
        rootSpan = span;
        try {
          return await work();
        } finally {
          rootSpan = undefined;
        }
      });
    },
    time<T>(phase: AgentChatReadPhase, read: () => Promise<T>): Promise<T> {
      const phaseStart = performance.now();
      return runWithOptionalSpan(`agent_chat.read.${phase}`, undefined, () => read()).finally(() => {
        durations.set(phase, (durations.get(phase) ?? 0) + (performance.now() - phaseStart));
      });
    },
    setAttributes(attributes: AgentChatReadRootAttributes) {
      Object.assign(pendingAttributes, attributes);
      setClosedAttributes(rootSpan, attributes);
    },
    header(): string {
      const ordered = [...durations.entries()].sort((left, right) => right[1] - left[1]);
      return [
        `paperclip_agent_chat;dur=${(performance.now() - start).toFixed(1)}`,
        ...ordered.map(([phase, duration]) => `agent_chat_${phase};dur=${duration.toFixed(1)}`),
      ].join(", ");
    },
  };
}
