import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { isSpanContextValid, ROOT_CONTEXT, SpanStatusCode, trace, TraceFlags, type Span } from "@opentelemetry/api";
import { isGrokRunnerReconnecting, McpCapabilityError } from "./contracts.js";

type Phase = "authenticate" | "resolve" | "call";
type GrokPhase = "connection" | "admission" | "contact" | "dispatch" | "recheck"
  | "short_reply" | "full_reply" | "accept" | "offer";
type GrokPhaseDurations = Map<GrokPhase, number>;
const requestStart = new AsyncLocalStorage<number>();
const toolFamilies = new Set([
  "ack_wake", "inbox", "read", "accept", "tool", "finish", "operation_status", "renew", "read_feedback", "tasks",
  "get_task", "search_tasks", "list_agents", "list_people", "list_projects", "read_document", "create_task", "comment_task", "update_task",
  "request_turn", "request_work", "progress", "control_ack", "capabilities",
]);

type DotOutcome = "completed" | "pending" | "rejected" | "unknown" | "failed";
type DotInboxAssignmentView = "ordinary" | "compact" | "compact_fallback" | "compact_reference";
type AssignmentObservation = {
  hash?: string;
  includeAssignment?: boolean;
  inboxOffer?: "none" | "reference" | "inline";
  inboxAssignmentView?: DotInboxAssignmentView;
  readStatus?: "offered" | "accepted";
  replyPhase?: "accept" | "report" | "finish";
};
const callObservation = new AsyncLocalStorage<{ assignment?: AssignmentObservation; grokDurations?: GrokPhaseDurations }>();

export function withAgentMcpRequest<T>(next: () => T): T {
  return process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim() ? requestStart.run(performance.now(), next) : next();
}

export function hashMcpTraceId(value: string) {
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

export function recordAuthorizedAgentMcpRun(runId: string) {
  const observation = callObservation.getStore()?.assignment;
  if (observation) observation.hash ??= hashMcpTraceId(runId);
}

export function recordDotInboxOptIn(includeAssignment: boolean, view?: DotInboxAssignmentView) {
  const observation = callObservation.getStore()?.assignment;
  if (observation) {
    observation.includeAssignment = includeAssignment;
    observation.inboxAssignmentView = view;
  }
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? value as Record<string, unknown> : {};
}

function observeDotResult(value: unknown, tool: string, observation?: AssignmentObservation): DotOutcome | undefined {
  const response = record(value);
  const outer = response.outcome;
  if (outer === "rejected" || outer === "unknown" || outer === "pending" || outer === "failed") return outer;
  if (outer !== "completed") return undefined;
  const receipt = record(response.result);
  const status = receipt.status;
  if (tool === "paperclip_dot_accept_and_reply" && observation?.hash && status === "pending") {
    const phase = receipt.phase;
    if (phase === "accept" || phase === "report" || phase === "finish") observation.replyPhase = phase;
  }
  if (status === "rejected" || status === "unknown" || status === "failed" || status === "pending") return status;
  if (status === "reserved" || status === "admitted" || status === "feedback_required" || status === "follow_up_pending") return "pending";
  if (receipt.isError === true || (status === "completed" && record(receipt.result).ok === false)) return "failed";
  if (tool === "paperclip_dot_inbox" && observation?.includeAssignment !== undefined) {
    const offer = receipt.pendingOffer;
    observation.inboxOffer = !offer ? "none" : record(offer).assignment ? "inline" : "reference";
  }
  if (tool === "paperclip_dot_read" && observation?.hash && (status === "offered" || status === "accepted")) {
    observation.readStatus = status;
  }
  return "completed";
}

function thrownOutcome(error: unknown): DotOutcome {
  const { name, status } = record(error);
  return error instanceof McpCapabilityError || name === "ZodError" || (typeof status === "number" && status >= 400 && status < 500)
    ? "rejected" : "failed";
}

function knownToolName(tool: string | undefined) {
  if (tool === "paperclip_dot_accept_and_reply") return tool;
  const match = /^paperclip_(grok|dot)_([a-z_]+)$/.exec(tool ?? "");
  return match && toolFamilies.has(match[2]!) ? match[0] : undefined;
}

export async function timeGrokPhase<T>(phase: GrokPhase, work: () => Promise<T>): Promise<T> {
  const durations = callObservation.getStore()?.grokDurations;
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
  const observeDot = authenticatedCall && toolName !== undefined && toolName.startsWith("paperclip_dot_");
  const assignment: AssignmentObservation | undefined = authenticatedCall && toolName && !toolName.endsWith("_capabilities") ? {} : undefined;
  const startedAt = authenticatedCall && toolName ? requestStart.getStore() : undefined;
  const attributes = {
    ...(agentId ? { "paperclip.mcp.agent_hash": hashMcpTraceId(agentId) } : {}),
    ...(toolName ? { "paperclip.mcp.tool": toolName } : {}),
    ...(startedAt !== undefined ? { "paperclip.mcp.request_to_call_ms": performance.now() - startedAt } : {}),
  };
  let outcome: DotOutcome | "reconnecting" | undefined;
  let failed = false;
  const finish = (span: Span, endTime?: number) => {
    addGrokPhaseAttributes(span, grokDurations);
    try {
      const runHash = assignment?.hash;
      if (runHash) span.setAttribute("paperclip.task.run.run_id", runHash);
      if (outcome) span.setAttribute("paperclip.mcp.outcome", outcome);
      if (assignment?.inboxOffer && assignment.includeAssignment !== undefined) {
        span.setAttribute("paperclip.mcp.include_assignment", assignment.includeAssignment);
        span.setAttribute("paperclip.mcp.inbox_offer", assignment.inboxOffer);
        if (runHash && assignment.inboxOffer !== "none" && assignment.inboxAssignmentView) {
          span.setAttribute("paperclip.mcp.inbox_assignment_view", assignment.inboxAssignmentView);
        }
      }
      if (assignment?.readStatus) span.setAttribute("paperclip.mcp.read_status", assignment.readStatus);
      if (assignment?.replyPhase) span.setAttribute("paperclip.mcp.reply_phase", assignment.replyPhase);
      if (failed || outcome === "rejected" || outcome === "failed" || outcome === "unknown") {
        span.setStatus({ code: SpanStatusCode.ERROR });
      }
      span.end(endTime);
    } catch {}
  };
  const run = (span?: Span) => operation ??= Promise.resolve().then(async () => {
    try {
      const result = await (phase === "call" ? callObservation.run({ assignment, grokDurations }, work) : work());
      if (observeDot) outcome = observeDotResult(result, toolName, assignment);
      return result;
    } catch (error) {
      failed = true;
      if (observeDot) outcome = thrownOutcome(error);
      if (authenticatedCall && toolName === "paperclip_grok_ack_wake") {
        outcome = isGrokRunnerReconnecting(record(error)) ? "reconnecting" : thrownOutcome(error);
      }
      throw error;
    } finally {
      if (span) finish(span);
    }
  });
  try {
    const tracer = trace.getTracer("paperclip.agent-mcp");
    const name = `mcp.agent.${phase}`;
    // Keep known authenticated Grok and Dot tool calls visible even when the remote
    // request's parent was not sampled. The standalone span still uses the root sampler.
    if (toolName && authenticatedCall) {
      const parent = trace.getActiveSpan()?.spanContext();
      if (parent && isSpanContextValid(parent) && !(parent.traceFlags & TraceFlags.SAMPLED)) {
        const startTime = performance.timeOrigin + performance.now();
        return run().finally(() => {
          const endTime = performance.timeOrigin + performance.now();
          try {
            const span = tracer.startSpan(name, { startTime, attributes }, ROOT_CONTEXT);
            finish(span, endTime);
          } catch {}
        });
      }
    }
    const traced = tracer.startActiveSpan(name, { attributes }, span => run(span));
    void Promise.resolve(traced).catch(() => undefined);
  } catch {}
  return operation ?? run();
}
