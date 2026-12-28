import { createHash } from "node:crypto";
import { ROOT_CONTEXT, SpanStatusCode, trace, TraceFlags, type SpanContext } from "@opentelemetry/api";

export const RUN_TRACE_VERSION = 4;

// The SDK asks for both IDs synchronously in startSpan. Consume each override
// once, before processors can start nested spans. Never retain per-run state.
let nextRoot: Partial<Pick<SpanContext, "traceId" | "spanId">> | undefined;

export function runIdGenerator(random: { generateTraceId(): string; generateSpanId(): string }) {
  return {
    generateTraceId() {
      const id = nextRoot?.traceId;
      if (nextRoot) delete nextRoot.traceId;
      return id ?? random.generateTraceId();
    },
    generateSpanId() {
      const id = nextRoot?.spanId;
      if (nextRoot) delete nextRoot.spanId;
      return id ?? random.generateSpanId();
    },
  };
}

let sampleRoot = (_traceId: string) => true;

// Only ParentBased needs the deferred root's decision in advance. Other
// samplers evaluate the stable trace ID directly on every span.
export function configureRunSampling(RatioSampler: new (ratio: number) => {
  shouldSample(context: typeof ROOT_CONTEXT, traceId: string): { decision: number };
}) {
  const mode = process.env.OTEL_TRACES_SAMPLER?.trim();
  const arg = process.env.OTEL_TRACES_SAMPLER_ARG?.trim();
  const ratio = arg ? Number(arg) : 1;
  const sampler = new RatioSampler(ratio >= 0 && ratio <= 1 ? ratio : 1);
  sampleRoot = mode === "parentbased_traceidratio"
    ? id => sampler.shouldSample(ROOT_CONTEXT, id).decision === 2
    : () => mode !== "parentbased_always_off";
}

function runIdentity(runId: string) {
  const digest = createHash("sha256").update("paperclip.task.run\0").update(runId).digest("hex");
  return { traceId: digest.slice(0, 32), spanId: digest.slice(32, 48) };
}

export function runParent(runId: string) {
  const ids = runIdentity(runId);
  return trace.setSpanContext(ROOT_CONTEXT, {
    ...ids, traceFlags: sampleRoot(ids.traceId) ? TraceFlags.SAMPLED : TraceFlags.NONE,
  });
}

// Called only from the post-commit terminal transition notification.
export function finishRunTrace(run: { id: string; status: string; createdAt?: Date; finishedAt: Date | null }) {
  if (!process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim()) return;
  try {
    const startTime = run.createdAt?.getTime();
    const endTime = run.finishedAt?.getTime();
    if (startTime == null || endTime == null || !Number.isFinite(endTime - startTime) || endTime < startTime) return;
    const tracer = trace.getTracer("paperclip.execution");
    const attributes = {
      "paperclip.task.run.run_id": createHash("sha256").update(run.id).digest("hex").slice(0, 12),
      "paperclip.task.run.outcome": run.status,
      "paperclip.task.run.wall_ms": endTime - startTime,
      "paperclip.task.run.trace_schema_version": RUN_TRACE_VERSION,
    };
    const previous = nextRoot;
    nextRoot = runIdentity(run.id);
    let span;
    try {
      span = tracer.startSpan("Process task run", { startTime: run.createdAt, attributes }, ROOT_CONTEXT);
    } finally {
      nextRoot = previous;
    }
    if (["failed", "timed_out", "interrupted"].includes(run.status)) {
      try { span.setStatus({ code: SpanStatusCode.ERROR }); } catch {}
    }
    span.end(run.finishedAt!);
  } catch { /* Diagnostics cannot affect a committed transition. */ }
}
