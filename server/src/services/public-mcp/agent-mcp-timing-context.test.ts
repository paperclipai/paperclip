import { setImmediate } from "node:timers/promises";
import { context, ROOT_CONTEXT, trace, TraceFlags } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { AlwaysOffSampler, InMemorySpanExporter, ParentBasedSampler, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { withAgentMcpSpan } from "./agent-mcp-timing.js";

function requestParent(traceFlags: TraceFlags) {
  return { traceId: "1".repeat(32), spanId: "2".repeat(16), traceFlags, isRemote: true };
}

let provider: TracerProvider | undefined;
let manager: AsyncLocalStorageContextManager | undefined;

function setupTracing(sampler?: ParentBasedSampler) {
  const exporter = new InMemorySpanExporter();
  manager = new AsyncLocalStorageContextManager().enable();
  provider = new TracerProvider({ sampler, spanProcessors: [new SimpleSpanProcessor({ exporter })] });
  expect(context.setGlobalContextManager(manager)).toBe(true);
  expect(trace.setGlobalTracerProvider(provider)).toBe(true);
  return exporter;
}

beforeEach(() => { vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector.test"); });
afterEach(async () => {
  trace.disable();
  context.disable();
  manager?.disable();
  await provider?.shutdown();
  vi.unstubAllEnvs();
});

it.each([TraceFlags.NONE, TraceFlags.SAMPLED])("exports one Grok tool span with ingress flags %i", async (flags) => {
  const exporter = setupTracing();
  const parent = requestParent(flags);
  const tracer = trace.getTracer("tool-operations");
  const result = { outcome: "completed", text: "private result" };
  const work = vi.fn(async () => {
    const child = tracer.startSpan("database.select");
    expect(child.isRecording()).toBe(flags === TraceFlags.SAMPLED);
    child.end();
    await setImmediate();
    return result;
  });
  await context.with(trace.setSpanContext(ROOT_CONTEXT, parent), async () => {
    expect(await withAgentMcpSpan("call", work, "private-agent", "paperclip_grok_finish")).toBe(result);
    expect(trace.getActiveSpan()?.spanContext()).toEqual(parent);
  });

  expect(work).toHaveBeenCalledOnce();
  const spans = exporter.getFinishedSpans();
  const toolSpans = spans.filter(span => span.name === "mcp.agent.call");
  expect(toolSpans).toHaveLength(1);
  const [toolSpan] = toolSpans;
  expect(toolSpan.duration[0] * 1e9 + toolSpan.duration[1]).toBeGreaterThan(0);
  if (flags === TraceFlags.SAMPLED) {
    expect(toolSpan.parentSpanContext).toEqual(parent);
    expect(spans.find(span => span.name === "database.select")?.parentSpanContext?.spanId).toBe(toolSpan.spanContext().spanId);
  } else {
    expect(spans).toHaveLength(1);
    expect(toolSpan.parentSpanContext).toBeUndefined();
    expect(toolSpan.links).toEqual([]);
    expect(toolSpan.attributes).toEqual({ "paperclip.mcp.tool": "paperclip_grok_finish" });
  }
});

it("still honors the configured root sampler when ingress was unsampled", async () => {
  const root = new AlwaysOffSampler();
  const shouldSample = vi.spyOn(root, "shouldSample");
  const exporter = setupTracing(new ParentBasedSampler({ root }));
  await context.with(trace.setSpanContext(ROOT_CONTEXT, requestParent(TraceFlags.NONE)), async () => {
    await expect(withAgentMcpSpan("call", async () => true, "agent", "paperclip_grok_read")).resolves.toBe(true);
  });
  expect(shouldSample).toHaveBeenCalledOnce();
  expect(exporter.getFinishedSpans()).toEqual([]);
});

it("leaves unknown tools, missing agent identity, other protocols and failed calls under ingress sampling", async () => {
  const exporter = setupTracing();
  await context.with(trace.setSpanContext(ROOT_CONTEXT, requestParent(TraceFlags.NONE)), async () => {
    await withAgentMcpSpan("authenticate", async () => true);
    await withAgentMcpSpan("resolve", async () => true, "agent");
    await withAgentMcpSpan("call", async () => true, "agent", "paperclip_grok_unknown");
    await withAgentMcpSpan("call", async () => true, "agent", "paperclip_dot_finish");
    await withAgentMcpSpan("call", async () => true, null, "paperclip_grok_finish");
    const failure = new Error("private failure");
    const work = vi.fn(async () => { throw failure; });
    await expect(withAgentMcpSpan("call", work, "agent", "paperclip_grok_finish")).rejects.toBe(failure);
    expect(work).toHaveBeenCalledOnce();
  });
  expect(exporter.getFinishedSpans()).toEqual([]);
});

it("uses the ordinary trace once when no ingress identity was propagated", async () => {
  const exporter = setupTracing();
  await withAgentMcpSpan("call", async () => true, "agent", "paperclip_grok_finish");
  expect(exporter.getFinishedSpans()).toMatchObject([{
    name: "mcp.agent.call", attributes: { "paperclip.mcp.tool": "paperclip_grok_finish" },
  }]);
  expect(exporter.getFinishedSpans()[0]?.parentSpanContext).toBeUndefined();
});
