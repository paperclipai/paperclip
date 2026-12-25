import { createHash } from "node:crypto";
import { trace } from "@opentelemetry/api";
import { EXECUTION_PREPARATION_SPAN_ATTRS } from "@paperclipai/adapter-utils/acpx-engine/startup-timing";

/** Separate requests can land on different replicas. Join these point events to
 * execution by its existing truncated run digest. No task, actor or binding data. */
export function recordMuseHandoff(
  phase: "signal" | "mailbox" | "inline" | "read" | "claim" | "accepted" | "result",
  runId: unknown,
  offeredAt: Date | string,
  signalAttempt?: number,
) {
  if (!process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim() || typeof runId !== "string" || !runId) return;
  try {
    trace.getTracer("paperclip.muse").startSpan(`muse.handoff.${phase}`, {
      attributes: {
        [EXECUTION_PREPARATION_SPAN_ATTRS.runId]: createHash("sha256").update(runId).digest("hex").slice(0, 12),
        "paperclip.muse.offer_age_ms": Math.max(0, Date.now() - new Date(offeredAt).getTime()),
        ...(signalAttempt === undefined ? {} : { "paperclip.muse.signal_attempt": signalAttempt }),
      },
    }).end();
  } catch { /* Observability cannot affect work delivery. */ }
}
