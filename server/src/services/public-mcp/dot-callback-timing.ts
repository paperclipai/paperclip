import { SpanStatusCode, trace, type Span } from "@opentelemetry/api";
import { runParent } from "../../task-run-trace.js";
import { readRemoteConnectionFailure } from "../remote-connection-failure.js";
import { hashMcpTraceId } from "./agent-mcp-timing.js";

export function dotCallbackTracingEnabled(): boolean {
  return Boolean(process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim());
}

export type DotCallbackTrace = {
  runId: string;
  agentId: string;
  deliveryId: string;
  kind: "assignment" | "pickup_reminder";
  attempt: number;
};

export async function traceDotCallback(attempt: DotCallbackTrace, send: () => Promise<Response>): Promise<Response> {
  if (!dotCallbackTracingEnabled()) return send();
  let span: Span | undefined;
  try {
    span = trace.getTracer("paperclip.agent-mcp").startSpan("mcp.dot.callback", { attributes: {
      "paperclip.task.run.run_id": hashMcpTraceId(attempt.runId),
      "paperclip.mcp.agent_hash": hashMcpTraceId(attempt.agentId),
      "paperclip.mcp.delivery_hash": hashMcpTraceId(attempt.deliveryId),
      "paperclip.mcp.delivery_kind": attempt.kind,
      "paperclip.mcp.delivery_attempt": attempt.attempt,
    } }, runParent(attempt.runId));
  } catch {}
  if (!span) return send();

  try {
    const response = await send();
    const status = response.status;
    const hasStatus = Number.isInteger(status) && status >= 100 && status <= 599;
    const acknowledged = status >= 200 && status < 300;
    try {
      if (hasStatus) span.setAttribute("http.response.status_code", status);
      span.setAttribute("paperclip.mcp.outcome", acknowledged ? "acknowledged" : hasStatus ? "http_error" : "network_error");
      if (!acknowledged) span.setStatus({ code: SpanStatusCode.ERROR });
    } catch {}
    return response;
  } catch (error) {
    try {
      const deadline = error instanceof Error && (
        error.name === "TimeoutError"
        || (error.name === "AbortError" && error.cause instanceof Error && error.cause.name === "TimeoutError")
      );
      const timeout = deadline || readRemoteConnectionFailure(error) === "connection_timeout";
      span.setAttribute("paperclip.mcp.outcome", timeout ? "timeout" : "network_error");
      span.setStatus({ code: SpanStatusCode.ERROR });
    } catch {}
    throw error;
  } finally {
    try { span.end(); } catch {}
  }
}
