import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { isSpanContextValid, ROOT_CONTEXT, SpanStatusCode, trace, TraceFlags, type Span } from "@opentelemetry/api";

type Phase = "authenticate" | "resolve" | "call";
type GrokPhase = "connection" | "admission" | "contact" | "dispatch" | "recheck"
  | "short_reply" | "full_reply" | "accept" | "offer";
type GrokPhaseDurations = Map<GrokPhase, number>;
const grokPhaseDurations = new AsyncLocalStorage<GrokPhaseDurations>();
const toolFamilies = new Set([
  "ack_wake", "inbox", "read", "accept", "tool", "finish", "operation_status",
  "get_task", "search_tasks", "list_agents", "list_people", "list_projects", "read_document", "create_task", "comment_task", "update_task",
  "request_turn", "request_work", "progress", "control_ack", "capabilities",
]);
const dotPickupTools = new Set(["paperclip_dot_inbox", "paperclip_dot_read", "paperclip_dot_accept"]);

function knownToolName(tool: string | undefined) {
  const match = /^paperclip_(grok|dot)_([a-z_]+)$/.exec(tool ?? "");
  return match && toolFamilies.has(match[2]!) ? match[0] : undefined;
}

export async function timeGrokPhase<T>(phase: GrokPhase, work: () => Promise<T>): Promise<T> {
  const durations = grokPhaseDurations.getStore();
  if (!durations) return work();

  const startedAt = performance.now();
  try {
    return await work();
  } finally {
    const elapsed = performance.now() - startedAt;
    durations.set(phase, (durations.get(phase) ?? 0) + elapsed);
  }
}

function addGrokPhaseAttributes(span: Span | undefined, durations: GrokPhaseDurations | undefined) {
  if (!span || !durations) return;
  for (const [phase, durationMs] of durations) {
    try { span.setAttribute(`paperclip.mcp.${phase}_ms`, durationMs); } catch {}
  }
}

export function withAgentMcpSpan<T>(phase: Phase, work: () => Promise<T>, agentId?: string | null, tool?: string): Promise<T> {
  if (!process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim()) return work();
  let operation: Promise<T> | undefined;
  const toolName = knownToolName(tool);
  const authenticatedCall = phase === "call" && Boolean(agentId);
  const grokDurations: GrokPhaseDurations | undefined =
    authenticatedCall && toolName?.startsWith("paperclip_grok_") ? new Map() : undefined;
  const run = (span?: Span) => operation ??= Promise.resolve().then(async () => {
    try {
      return await (grokDurations ? grokPhaseDurations.run(grokDurations, work) : work());
    } catch (error) {
      try { span?.setStatus({ code: SpanStatusCode.ERROR }); } catch {}
      throw error;
    } finally {
      addGrokPhaseAttributes(span, grokDurations);
      try { span?.end(); } catch {}
    }
  });
  try {
    const tracer = trace.getTracer("paperclip.agent-mcp");
    const name = `mcp.agent.${phase}`;
    // Keep the Dot pickup boundaries visible even when the remote request's
    // parent was not sampled. The standalone span still uses the root sampler.
    if (toolName && (grokDurations || (authenticatedCall && dotPickupTools.has(toolName)))) {
      const parent = trace.getActiveSpan()?.spanContext();
      if (parent && isSpanContextValid(parent) && !(parent.traceFlags & TraceFlags.SAMPLED)) {
        const startTime = performance.timeOrigin + performance.now();
        const finishTiming = (failed: boolean) => {
          const endTime = performance.timeOrigin + performance.now();
          try {
            const span = tracer.startSpan(name, {
              startTime,
              attributes: { "paperclip.mcp.tool": toolName },
            }, ROOT_CONTEXT);
            addGrokPhaseAttributes(span, grokDurations);
            if (failed) span.setStatus({ code: SpanStatusCode.ERROR });
            span.end(endTime);
          } catch {}
        };
        return run().then(value => {
          finishTiming(false);
          return value;
        }, error => {
          finishTiming(true);
          throw error;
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
