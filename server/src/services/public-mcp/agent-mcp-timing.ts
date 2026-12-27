import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { isSpanContextValid, ROOT_CONTEXT, SpanStatusCode, trace, TraceFlags, type Span } from "@opentelemetry/api";

type Phase = "authenticate" | "resolve" | "call";
const toolFamilies = new Set([
  "ack_wake", "inbox", "read", "accept", "tool", "finish", "operation_status",
  "get_task", "search_tasks", "list_agents", "list_people", "list_projects", "read_document", "create_task", "comment_task", "update_task",
  "request_turn", "request_work", "progress", "control_ack", "capabilities",
]);

function knownToolName(tool: string | undefined) {
  const match = /^paperclip_(grok|dot)_([a-z_]+)$/.exec(tool ?? "");
  return match && toolFamilies.has(match[2]!) ? match[0] : undefined;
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
    const tracer = trace.getTracer("paperclip.agent-mcp");
    const toolName = knownToolName(tool);
    const name = `mcp.agent.${phase}`;
    if (phase === "call" && agentId && toolName?.startsWith("paperclip_grok_")) {
      const parent = trace.getActiveSpan()?.spanContext();
      if (parent && isSpanContextValid(parent) && !(parent.traceFlags & TraceFlags.SAMPLED)) {
        const startTime = performance.timeOrigin + performance.now();
        return run().then(value => {
          const endTime = performance.timeOrigin + performance.now();
          try {
            tracer.startSpan(name, {
              startTime,
              attributes: { "paperclip.mcp.tool": toolName },
            }, ROOT_CONTEXT).end(endTime);
          } catch {}
          return value;
        });
      }
    }
    const traced = tracer.startActiveSpan(name, { attributes: {
      ...(agentId ? { "paperclip.mcp.agent_hash": createHash("sha256").update(agentId).digest("hex").slice(0, 12) } : {}),
      ...(toolName ? { "paperclip.mcp.tool": toolName } : {}),
    } }, span => run(span));
    void Promise.resolve(traced).catch(() => undefined);
  } catch {}
  return operation ?? run();
}
