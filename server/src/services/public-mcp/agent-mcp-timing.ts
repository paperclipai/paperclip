import { createHash } from "node:crypto";
import { SpanStatusCode, trace, type Span } from "@opentelemetry/api";

type Phase = "authenticate" | "resolve" | "call";
const toolFamilies = new Set([
  "ack_wake", "inbox", "read", "accept", "tool", "finish", "operation_status",
  "request_turn", "request_work", "progress", "control_ack", "capabilities",
]);

function attributes(agentId?: string | null, tool?: string) {
  const match = /^paperclip_(grok|dot)_([a-z_]+)$/.exec(tool ?? "");
  return {
    ...(agentId ? { "paperclip.mcp.agent_hash": createHash("sha256").update(agentId).digest("hex").slice(0, 12) } : {}),
    ...(match && toolFamilies.has(match[2]!) ? { "paperclip.mcp.tool": match[0] } : {}),
  };
}

export function withAgentMcpSpan<T>(phase: Phase, work: () => Promise<T>, agentId?: string | null, tool?: string): Promise<T> {
  if (!process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim()) return work();
  let operation: Promise<T> | undefined;
  const run = (span?: Span) => operation ??= Promise.resolve().then(async () => {
    try {
      return await work();
    } catch (error) {
      try { span?.setStatus({ code: SpanStatusCode.ERROR }); } catch {}
      throw error;
    } finally {
      try { span?.end(); } catch {}
    }
  });
  try {
    const traced = trace.getTracer("paperclip.agent-mcp").startActiveSpan(
      `mcp.agent.${phase}`, { attributes: attributes(agentId, tool) }, span => run(span),
    );
    void Promise.resolve(traced).catch(() => undefined);
  } catch {}
  return operation ?? run();
}
