import { setImmediate } from "node:timers/promises";
import { context, ROOT_CONTEXT, trace, TraceFlags } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { AlwaysOffSampler, InMemorySpanExporter, ParentBasedSampler, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { timeGrokPhase, withAgentMcpSpan } from "./agent-mcp-timing.js";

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
    await timeGrokPhase("connection", async () => setImmediate());
    await timeGrokPhase("dispatch", async () => setImmediate());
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
  expect(toolSpan.attributes).toMatchObject({
    "paperclip.mcp.connection_ms": expect.any(Number),
    "paperclip.mcp.dispatch_ms": expect.any(Number),
  });
  expect(toolSpan.attributes).not.toHaveProperty("paperclip.mcp.admission_ms");
  if (flags === TraceFlags.SAMPLED) {
    expect(toolSpan.parentSpanContext).toEqual(parent);
    expect(spans.find(span => span.name === "database.select")?.parentSpanContext?.spanId).toBe(toolSpan.spanContext().spanId);
  } else {
    expect(spans).toHaveLength(1);
    expect(toolSpan.parentSpanContext).toBeUndefined();
    expect(toolSpan.links).toEqual([]);
    expect(toolSpan.attributes).toMatchObject({
      "paperclip.mcp.tool": "paperclip_grok_finish",
      "paperclip.mcp.connection_ms": expect.any(Number),
      "paperclip.mcp.dispatch_ms": expect.any(Number),
    });
  }
});

it.each(["paperclip_grok_read", "paperclip_dot_accept"])("honors the configured root sampler for %s", async (tool) => {
  const root = new AlwaysOffSampler();
  const shouldSample = vi.spyOn(root, "shouldSample");
  const exporter = setupTracing(new ParentBasedSampler({ root }));
  await context.with(trace.setSpanContext(ROOT_CONTEXT, requestParent(TraceFlags.NONE)), async () => {
    await expect(withAgentMcpSpan("call", async () => true, "agent", tool)).resolves.toBe(true);
  });
  expect(shouldSample).toHaveBeenCalledOnce();
  expect(exporter.getFinishedSpans()).toEqual([]);
});

it("exports an unsampled Grok call failure without attaching error details", async () => {
  const exporter = setupTracing();
  const parent = requestParent(TraceFlags.NONE);
  const denial = new Error("private authorization details");
  const work = vi.fn(async () => timeGrokPhase("recheck", async () => { throw denial; }));
  await context.with(trace.setSpanContext(ROOT_CONTEXT, parent), async () => {
    await expect(withAgentMcpSpan("call", work, "private-agent", "paperclip_grok_update_task")).rejects.toBe(denial);
    expect(trace.getActiveSpan()?.spanContext()).toEqual(parent);
  });

  expect(work).toHaveBeenCalledOnce();
  expect(exporter.getFinishedSpans()).toMatchObject([{
    name: "mcp.agent.call",
    attributes: {
      "paperclip.mcp.tool": "paperclip_grok_update_task",
      "paperclip.mcp.recheck_ms": expect.any(Number),
    },
    status: { code: 2 },
    events: [],
  }]);
  expect(exporter.getFinishedSpans()[0]?.parentSpanContext).toBeUndefined();
});

it.each([
  "paperclip_dot_inbox",
  "paperclip_dot_read",
  "paperclip_dot_accept",
  "paperclip_dot_tool",
  "paperclip_dot_finish",
  "paperclip_dot_get_task",
  "paperclip_dot_search_tasks",
  "paperclip_dot_read_document",
  "paperclip_dot_renew",
  "paperclip_dot_read_feedback",
  "paperclip_dot_tasks",
])(
  "retains the start and duration of %s after unsampled ingress",
  async (tool) => {
    const exporter = setupTracing();
    const parent = requestParent(TraceFlags.NONE);
    const result = { outcome: "completed", text: "private result" };
    const work = vi.fn(async () => {
      const child = trace.getTracer("tool-operations").startSpan("database.select");
      expect(child.isRecording()).toBe(false);
      child.end();
      await setImmediate();
      return result;
    });

    await context.with(trace.setSpanContext(ROOT_CONTEXT, parent), async () => {
      expect(await withAgentMcpSpan("call", work, "private-agent", tool)).toBe(result);
      expect(trace.getActiveSpan()?.spanContext()).toEqual(parent);
    });

    expect(work).toHaveBeenCalledOnce();
    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0]).toMatchObject({ name: "mcp.agent.call", events: [], links: [] });
    expect(spans[0]?.attributes).toEqual({ "paperclip.mcp.tool": tool });
    expect(spans[0]?.parentSpanContext).toBeUndefined();
    expect(spans[0]!.duration[0] * 1e9 + spans[0]!.duration[1]).toBeGreaterThan(0);
  },
);

it("exports an unsampled Dot call failure without attaching error details", async () => {
  const exporter = setupTracing();
  const parent = requestParent(TraceFlags.NONE);
  const denial = new Error("private dot error details");
  const work = vi.fn(async () => { throw denial; });

  await context.with(trace.setSpanContext(ROOT_CONTEXT, parent), async () => {
    await expect(withAgentMcpSpan("call", work, "private-agent", "paperclip_dot_tool")).rejects.toBe(denial);
    expect(trace.getActiveSpan()?.spanContext()).toEqual(parent);
  });

  expect(work).toHaveBeenCalledOnce();
  expect(exporter.getFinishedSpans()).toMatchObject([{
    name: "mcp.agent.call",
    attributes: { "paperclip.mcp.tool": "paperclip_dot_tool" },
    status: { code: 2 },
    events: [],
  }]);
  expect(exporter.getFinishedSpans()[0]?.parentSpanContext).toBeUndefined();
});

it("keeps concurrent Grok phase durations scoped to their own calls", async () => {
  const exporter = setupTracing();
  const invoke = (parent: ReturnType<typeof requestParent>, tool: string, phase: "connection" | "dispatch") =>
    context.with(trace.setSpanContext(ROOT_CONTEXT, parent), () => withAgentMcpSpan("call", async () => {
      await timeGrokPhase(phase, async () => setImmediate());
    }, "agent", tool));
  await Promise.all([
    invoke(requestParent(TraceFlags.SAMPLED), "paperclip_grok_finish", "connection"),
    invoke(requestParent(TraceFlags.NONE), "paperclip_grok_read", "dispatch"),
  ]);
  const spans = exporter.getFinishedSpans().filter(span => span.name === "mcp.agent.call");
  expect(spans).toHaveLength(2);
  const finish = spans.find(span => span.attributes["paperclip.mcp.tool"] === "paperclip_grok_finish");
  const read = spans.find(span => span.attributes["paperclip.mcp.tool"] === "paperclip_grok_read");
  expect(finish?.attributes).toMatchObject({ "paperclip.mcp.connection_ms": expect.any(Number) });
  expect(finish?.attributes).not.toHaveProperty("paperclip.mcp.dispatch_ms");
  expect(read?.attributes).toMatchObject({ "paperclip.mcp.dispatch_ms": expect.any(Number) });
  expect(read?.attributes).not.toHaveProperty("paperclip.mcp.connection_ms");
});

it("leaves unknown tools, missing agent identity and other protocols under ingress sampling", async () => {
  const exporter = setupTracing();
  await context.with(trace.setSpanContext(ROOT_CONTEXT, requestParent(TraceFlags.NONE)), async () => {
    await withAgentMcpSpan("authenticate", async () => true);
    await withAgentMcpSpan("resolve", async () => true, "agent");
    await withAgentMcpSpan("call", async () => true, "agent", "paperclip_grok_unknown");
    await withAgentMcpSpan("call", async () => true, "agent", "paperclip_dot_unknown");
    await withAgentMcpSpan("call", async () => true, "agent", "paperclip_duet_read");
    await withAgentMcpSpan("call", async () => true, null, "paperclip_dot_accept");
    await withAgentMcpSpan("call", async () => true, null, "paperclip_grok_finish");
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
