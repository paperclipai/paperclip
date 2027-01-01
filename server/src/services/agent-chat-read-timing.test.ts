import { SpanStatusCode, context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_CHAT_READ_OTEL_TRACER_NAME,
  createAgentChatReadTiming,
} from "./agent-chat-read-timing.js";

describe("createAgentChatReadTiming", () => {
  let exporter: InMemorySpanExporter;
  let provider: TracerProvider;
  let manager: AsyncLocalStorageContextManager;

  beforeEach(() => {
    exporter = new InMemorySpanExporter();
    provider = new TracerProvider({
      spanProcessors: [new SimpleSpanProcessor({ exporter })],
    });
    manager = new AsyncLocalStorageContextManager().enable();
    expect(context.setGlobalContextManager(manager)).toBe(true);
    expect(trace.setGlobalTracerProvider(provider)).toBe(true);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    trace.disable();
    context.disable();
    manager.disable();
    await provider.shutdown();
  });

  it("stays a strict OTel no-op when OTEL_EXPORTER_OTLP_ENDPOINT is unset while recording compact Server-Timing", async () => {
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "");
    const getTracerSpy = vi.spyOn(trace, "getTracer");

    const timing = createAgentChatReadTiming({ "agent_chat.kind": "list" });
    await timing.run(async () => {
      await timing.time("scope", async () => true);
      await timing.time("list", async () => ["chat-1"]);
      timing.setAttributes({ "agent_chat.item_count": 1 });
    });

    expect(getTracerSpy).not.toHaveBeenCalled();
    expect(exporter.getFinishedSpans()).toHaveLength(0);
    const header = timing.header();
    expect(header).toMatch(/^paperclip_agent_chat;dur=\d+\.\d+, /);
    expect(header).toContain("agent_chat_scope;dur=");
    expect(header).toContain("agent_chat_list;dur=");
    expect(header.length).toBeLessThan(256);
  });

  it("folds agent_chat.read and phase spans under the active HTTP span when OTEL_EXPORTER_OTLP_ENDPOINT is set", async () => {
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "otel-collector.internal:4318");
    const rootTracer = trace.getTracer("http.server.test");

    await rootTracer.startActiveSpan("POST /api/companies/:companyId/chats/:agentRef", async (httpSpan) => {
      const timing = createAgentChatReadTiming({ "agent_chat.kind": "ensure_by_ref" });
      await timing.run(async () => {
        await timing.time("scope", async () => undefined);
        await timing.time("resolve", async () => undefined);
        await timing.time("create", async () => undefined);
        await timing.time("read_state", async () => undefined);
        timing.setAttributes({ "agent_chat.created": true, "agent_chat.item_count": 1 });
      });
      httpSpan.end();
    });

    const spans = exporter.getFinishedSpans();
    const byName = new Map(spans.map((span) => [span.name, span]));
    const httpSpan = byName.get("POST /api/companies/:companyId/chats/:agentRef")!;
    const rootSpan = byName.get("agent_chat.read")!;
    const scopeSpan = byName.get("agent_chat.read.scope")!;
    const resolveSpan = byName.get("agent_chat.read.resolve")!;
    const createSpan = byName.get("agent_chat.read.create")!;
    const readStateSpan = byName.get("agent_chat.read.read_state")!;

    expect(rootSpan.instrumentationScope.name).toBe(AGENT_CHAT_READ_OTEL_TRACER_NAME);
    expect(rootSpan.parentSpanContext?.spanId).toBe(httpSpan.spanContext().spanId);
    expect(scopeSpan.parentSpanContext?.spanId).toBe(rootSpan.spanContext().spanId);
    expect(resolveSpan.parentSpanContext?.spanId).toBe(rootSpan.spanContext().spanId);
    expect(createSpan.parentSpanContext?.spanId).toBe(rootSpan.spanContext().spanId);
    expect(readStateSpan.parentSpanContext?.spanId).toBe(rootSpan.spanContext().spanId);
    expect(rootSpan.attributes).toEqual({
      "agent_chat.kind": "ensure_by_ref",
      "agent_chat.created": true,
      "agent_chat.item_count": 1,
    });
  });

  it("marks failed spans ERROR without exporting sensitive error text and fails open if tracer lookup throws", async () => {
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "otel-collector.internal:4318");
    const timing = createAgentChatReadTiming({ "agent_chat.kind": "get_by_ref" });
    const sensitiveError = new Error("private-agent-secret");

    await expect(
      timing.run(async () => {
        await timing.time("resolve", async () => {
          throw sensitiveError;
        });
      }),
    ).rejects.toBe(sensitiveError);

    const spans = exporter.getFinishedSpans();
    const resolveSpan = spans.find((span) => span.name === "agent_chat.read.resolve");
    expect(resolveSpan?.status).toEqual({ code: SpanStatusCode.ERROR });
    expect(resolveSpan?.status.message).toBeUndefined();
    expect(timing.header()).not.toContain("private-agent-secret");

    vi.spyOn(trace, "getTracer").mockImplementation(() => {
      throw new Error("tracer unavailable");
    });
    const read = vi.fn(async () => "fallback-ok");
    const fallbackTiming = createAgentChatReadTiming({ "agent_chat.kind": "picker" });
    expect(await fallbackTiming.run(() => fallbackTiming.time("list", read))).toBe("fallback-ok");
    expect(read).toHaveBeenCalledTimes(1);
  });
});
