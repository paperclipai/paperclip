import { createServer } from "node:http";
import { once } from "node:events";
import { expect, it, vi } from "vitest";
import { checkExactPeerVersions } from "../peer-version-check.js";

// Opt in with node scripts/sleep-qualification/setup-otel.mjs. Run this file
// alone, then use the same command with --cleanup to restore missing-peer tests.
const peers = checkExactPeerVersions([
  "@opentelemetry/sdk-node", "@opentelemetry/auto-instrumentations-node",
  "@opentelemetry/exporter-trace-otlp-http", "@opentelemetry/resources",
  "@opentelemetry/semantic-conventions",
]);

type WireSpan = { name: string; traceId: string; spanId: string; parentSpanId?: string };

it.skipIf(!peers.ok)("exports the attempt under the persisted root through the production NodeSDK", async () => {
  const spans: WireSpan[] = [];
  const collector = createServer(async (request, response) => {
    let body = "";
    request.setEncoding("utf8");
    for await (const chunk of request) body += chunk;
    for (const resource of JSON.parse(body).resourceSpans) {
      for (const scope of resource.scopeSpans) spans.push(...scope.spans);
    }
    response.setHeader("Content-Type", "application/json");
    response.end("{}");
  });
  collector.listen(0, "127.0.0.1");
  await once(collector, "listening");
  try {
    const address = collector.address();
    if (!address || typeof address === "string") throw Error("Missing collector port");
    const endpoint = `http://127.0.0.1:${address.port}`;
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", endpoint);
    vi.stubEnv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", endpoint + "/v1/traces");
    vi.stubEnv("OTEL_EXPORTER_OTLP_PROTOCOL", "http/json");
    vi.stubEnv("OTEL_EXPORTER_OTLP_HEADERS", "");
    vi.stubEnv("OTEL_EXPORTER_OTLP_TRACES_HEADERS", "");
    vi.stubEnv("OTEL_TRACES_SAMPLER", "parentbased_always_on");
    const instrumentation = await import("../instrumentation.js");
    await instrumentation.instrumentationReady;
    try {
      const { withRunExecutionTiming } = await import("../services/execution-preparation-timing.js");
      const { finishRunTrace } = await import("../task-run-trace.js");
      const createdAt = new Date();
      await withRunExecutionTiming("startup-test", async () => {});
      finishRunTrace({ id: "startup-test", createdAt, finishedAt: new Date(), status: "succeeded" });
    } finally {
      await instrumentation.shutdownInstrumentation();
    }
    const roots = spans.filter(span => span.name === "Process task run");
    const attempts = spans.filter(span => span.name === "task.execution_attempt");
    expect(roots).toHaveLength(1);
    expect(attempts).toHaveLength(1);
    expect(attempts[0].traceId).toBe(roots[0].traceId);
    expect(attempts[0].parentSpanId).toBe(roots[0].spanId);
  } finally {
    vi.unstubAllEnvs();
    collector.close();
  }
}, 30_000);
