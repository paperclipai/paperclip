import { trace } from "@opentelemetry/api";
import { InMemorySpanExporter, RandomIdGenerator, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { runIdGenerator } from "../../task-run-trace.js";
import { expect, onTestFinished, vi } from "vitest";

export function captureRunSpans() {
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({
    idGenerator: runIdGenerator(new RandomIdGenerator()),
    spanProcessors: [new SimpleSpanProcessor({ exporter })],
  });
  expect(trace.setGlobalTracerProvider(provider)).toBe(true);
  vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector.test");
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    trace.disable();
    await provider.shutdown();
  });
  return () => exporter.getFinishedSpans();
}
