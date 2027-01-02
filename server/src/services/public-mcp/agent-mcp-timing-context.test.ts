import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { setImmediate } from "node:timers/promises";
import { context, ROOT_CONTEXT, trace, TraceFlags } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { AlwaysOffSampler, InMemorySpanExporter, ParentBasedSampler, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { McpCapabilityError } from "./contracts.js";
import { recordAuthorizedAgentMcpRun, recordDotInboxOptIn, timeGrokPhase, withAgentMcpRequest, withAgentMcpSpan } from "./agent-mcp-timing.js";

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
  let preparationMs = 0;
  await context.with(trace.setSpanContext(ROOT_CONTEXT, parent), () => withAgentMcpRequest(async () => {
    const start = performance.now();
    await setImmediate();
    preparationMs = performance.now() - start;
    expect(await withAgentMcpSpan("call", work, "private-agent", "paperclip_grok_finish")).toBe(result);
    expect(trace.getActiveSpan()?.spanContext()).toEqual(parent);
  }));

  expect(work).toHaveBeenCalledOnce();
  const spans = exporter.getFinishedSpans();
  const toolSpans = spans.filter(span => span.name === "mcp.agent.call");
  expect(toolSpans).toHaveLength(1);
  const [toolSpan] = toolSpans;
  expect(toolSpan.attributes["paperclip.mcp.request_to_call_ms"]).toBeGreaterThanOrEqual(preparationMs);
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

it.each([TraceFlags.NONE, TraceFlags.SAMPLED])("classifies Grok wake failures without exposing inputs, flags %i", async flags => {
  const exporter = setupTracing();
  const errors = [
    [Object.assign(new Error("private"), { code: "temporarily_unavailable", status: 409, reason: "grok_runner_reconnecting" }), "reconnecting"],
    [Object.assign(new Error("private"), { code: "access_denied", status: 409, reason: "private" }), "rejected"],
    [new Error("private"), "failed"],
  ] as const;
  await context.with(trace.setSpanContext(ROOT_CONTEXT, requestParent(flags)), async () => {
    for (const [error] of errors) {
      const work = async () => { throw error; };
      await expect(withAgentMcpSpan("call", work, "private-agent", "paperclip_grok_ack_wake")).rejects.toBe(error);
    }
  });
  const spans = exporter.getFinishedSpans();
  expect(spans.map(span => span.attributes["paperclip.mcp.outcome"])).toEqual(errors.map(([, outcome]) => outcome));
  for (const span of spans) {
    expect(span.status).toEqual({ code: 2 });
    expect(span.events).toEqual([]);
    expect(Object.keys(span.attributes).sort()).toEqual(["paperclip.mcp.agent_hash", "paperclip.mcp.outcome", "paperclip.mcp.tool"]);
    expect(JSON.stringify(span.attributes)).not.toContain("private");
  }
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
    expect(spans[0]?.attributes).toEqual({
      "paperclip.mcp.tool": tool,
      "paperclip.mcp.agent_hash": agentHash,
      "paperclip.mcp.outcome": "completed",
    });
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
    attributes: { "paperclip.mcp.tool": "paperclip_dot_tool", "paperclip.mcp.outcome": "failed" },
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

const hash = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 12);
const agentHash = hash("private-agent");

it.each([TraceFlags.NONE, TraceFlags.SAMPLED])("records only successful Dot inbox opt-in and offer shape with ingress flags %i", async flags => {
  const exporter = setupTracing();
  const reference = { assignmentId: "private-id" };
  const inline = { ...reference, assignment: { text: "private message" } };
  const runId = "private-inbox-run";
  const cases = [
    { optIn: false, result: { pendingOffer: reference }, outcome: "completed", shape: "reference" },
    { optIn: true, result: { pendingOffer: reference }, outcome: "completed", shape: "reference" },
    { optIn: true, result: { pendingOffer: reference }, outcome: "completed", shape: "reference", view: "compact_reference",
      runId, expectedView: "compact_reference" },
    { optIn: true, result: { items: [], pendingOffer: inline }, outcome: "completed", shape: "inline", view: "ordinary" },
    { optIn: true, result: { pendingOffer: inline }, outcome: "completed", shape: "inline", view: "compact",
      runId, expectedView: "compact" },
    { optIn: true, result: { items: [reference] }, outcome: "completed", shape: "none" },
    { optIn: true, result: { status: "pending", pendingOffer: inline }, outcome: "pending", view: "compact", runId },
    { optIn: true, result: { isError: true, pendingOffer: inline }, outcome: "failed", view: "compact", runId },
  ] as const;
  await context.with(trace.setSpanContext(ROOT_CONTEXT, requestParent(flags)), async () => {
    for (const test of cases) {
      const value = { outcome: "completed", result: test.result };
      expect(await withAgentMcpSpan("call", async () => {
        if ("runId" in test) recordAuthorizedAgentMcpRun(test.runId);
        recordDotInboxOptIn(test.optIn, "view" in test ? test.view : undefined);
        return value;
      }, "private-agent", "paperclip_dot_inbox")).toBe(value);
    }
  });
  const spans = exporter.getFinishedSpans();
  expect(spans.map(span => span.attributes)).toEqual(cases.map(test => ({
    "paperclip.mcp.tool": "paperclip_dot_inbox",
    "paperclip.mcp.agent_hash": agentHash,
    "paperclip.mcp.outcome": test.outcome,
    ...("shape" in test ? { "paperclip.mcp.include_assignment": test.optIn, "paperclip.mcp.inbox_offer": test.shape } : {}),
    ...("runId" in test ? { "paperclip.task.run.run_id": hash(test.runId) } : {}),
    ...("expectedView" in test ? { "paperclip.mcp.inbox_assignment_view": test.expectedView } : {}),
  })));
  expect(spans.every(span => !span.events.length)).toBe(true);
});

it.each([TraceFlags.NONE, TraceFlags.SAMPLED])("correlates authorized assignments and classifies returned outcomes with ingress flags %i", async flags => {
  const exporter = setupTracing();
  const runId = "private-authorized-run";
  const cases = [
    { tool: "read", result: { status: "offered", text: "private input" }, outcome: "completed", error: false, readStatus: "offered" },
    { tool: "read", result: { status: "accepted", tools: ["private"] }, outcome: "completed", error: false, readStatus: "accepted" },
    { tool: "read", result: { status: "pending", phase: "reconnecting" }, outcome: "pending", error: false },
    { tool: "read", result: { status: "private status" }, outcome: "completed", error: false },
    { tool: "accept", result: { status: "accepted" }, outcome: "completed", error: false },
    { tool: "accept", result: { status: "rejected", code: "private rejection" }, outcome: "rejected", error: true },
    { tool: "accept", result: { status: "pending" }, outcome: "pending", error: false },
    { tool: "accept_and_reply", result: { status: "pending", phase: "accept", requestId: "private-id" }, outcome: "pending", error: false, replyPhase: "accept" },
    { tool: "accept_and_reply", result: { status: "pending", phase: "report", message: "private text" }, outcome: "pending", error: false, replyPhase: "report" },
    { tool: "accept_and_reply", result: { status: "pending", phase: "finish" }, outcome: "pending", error: false, replyPhase: "finish" },
    { tool: "accept_and_reply", result: { status: "pending", phase: "private phase" }, outcome: "pending", error: false },
    { tool: "accept_and_reply", result: { status: "feedback_required", phase: "report" }, outcome: "pending", error: false },
    { tool: "accept_and_reply", result: { status: "completed", phase: "finish" }, outcome: "completed", error: false },
    { tool: "finish", result: { status: "pending", phase: "report" }, outcome: "pending", error: false },
    { tool: "operation_status", result: { status: "reserved", requestId: "private-request" }, outcome: "pending", error: false },
    { tool: "operation_status", result: { status: "admitted", requestId: "private-request" }, outcome: "pending", error: false },
    { tool: "operation_status", result: { status: "unknown" }, outcome: "unknown", error: true },
    { tool: "tool", result: { status: "completed", isError: true, result: { message: "private error" } }, outcome: "failed", error: true },
    { tool: "tool", result: { status: "completed", isError: false, result: { ok: false, status: 404 } }, outcome: "failed", error: true },
  ] as const;
  for (const { tool, result } of cases) {
    const value = { outcome: "completed", result };
    await context.with(trace.setSpanContext(ROOT_CONTEXT, requestParent(flags)), async () => {
      expect(await withAgentMcpSpan("call", async () => {
        recordAuthorizedAgentMcpRun(runId);
        return value;
      }, "private-agent", `paperclip_dot_${tool}`)).toBe(value);
    });
  }
  const spans = exporter.getFinishedSpans();
  expect(spans).toHaveLength(cases.length);
  spans.forEach((span, index) => {
    const test = cases[index]!;
    expect(span.attributes).toEqual({
      "paperclip.mcp.tool": `paperclip_dot_${test.tool}`,
      "paperclip.mcp.agent_hash": agentHash,
      "paperclip.task.run.run_id": hash(runId),
      "paperclip.mcp.outcome": test.outcome,
      ...("readStatus" in test ? { "paperclip.mcp.read_status": test.readStatus } : {}),
      ...("replyPhase" in test ? { "paperclip.mcp.reply_phase": test.replyPhase } : {}),
    });
    expect(span.status.code).toBe(test.error ? 2 : 0);
    expect(span.events).toEqual([]);
  });
});

it("omits the pending reply phase without assignment authorization", async () => {
  const exporter = setupTracing();
  const value = { outcome: "completed", result: { status: "pending", phase: "accept", runId: "untrusted" } };
  await withAgentMcpSpan("call", async () => value, "private-agent", "paperclip_dot_accept_and_reply");
  expect(exporter.getFinishedSpans().map(span => span.attributes)).toEqual([{
    "paperclip.mcp.tool": "paperclip_dot_accept_and_reply",
    "paperclip.mcp.agent_hash": agentHash,
    "paperclip.mcp.outcome": "pending",
  }]);
});

it("runs a pending Dot reply once without tracing when the exporter is disabled", async () => {
  const exporter = setupTracing();
  vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "");
  const value = { outcome: "completed", result: { status: "pending", phase: "report" } };
  const work = vi.fn(async () => {
    recordAuthorizedAgentMcpRun("private-run");
    return value;
  });
  expect(await withAgentMcpSpan("call", work, "private-agent", "paperclip_dot_accept_and_reply")).toBe(value);
  expect(work).toHaveBeenCalledOnce();
  expect(exporter.getFinishedSpans()).toEqual([]);
});

it.each([TraceFlags.NONE, TraceFlags.SAMPLED])("isolates authorized Grok replies from concurrent tools with ingress flags %i", async flags => {
  const exporter = setupTracing();
  const invoke = (tool: string, runId?: string) => context.with(
    trace.setSpanContext(ROOT_CONTEXT, requestParent(flags)),
    () => withAgentMcpSpan("call", async () => {
      await setImmediate();
      if (runId) recordAuthorizedAgentMcpRun(runId);
      return { outcome: "completed", result: { runId: "private-response" } };
    }, "private-agent", tool),
  );
  await Promise.all([
    invoke("paperclip_grok_tool", "private-reply"),
    invoke("paperclip_grok_ack_wake"),
    invoke("paperclip_grok_capabilities", "private-unrelated"),
    invoke("paperclip_grok_progress", "private-reply"),
    invoke("paperclip_dot_progress", "private-dot"),
    invoke("paperclip_dot_read", "private-dot"),
  ]);
  const spans = exporter.getFinishedSpans();
  expect(spans).toHaveLength(6);
  const runs = Object.fromEntries(spans.map(span => [span.attributes["paperclip.mcp.tool"], span.attributes["paperclip.task.run.run_id"]]));
  expect(runs).toStrictEqual({
    paperclip_grok_tool: hash("private-reply"),
    paperclip_grok_ack_wake: undefined,
    paperclip_grok_capabilities: undefined,
    paperclip_grok_progress: hash("private-reply"),
    paperclip_dot_progress: hash("private-dot"),
    paperclip_dot_read: hash("private-dot"),
  });
  expect(JSON.stringify(spans.map(span => span.attributes))).not.toContain("private");
});

it("keeps concurrent Dot run attribution isolated from denied calls and capability checks", async () => {
  const exporter = setupTracing();
  const runId = "authorized-run";
  const offeredRunId = "authorized-inbox-offer";
  const denial = Object.assign(new Error("private error details"), { status: 409 });
  const invoke = (tool: string, work: () => Promise<unknown>) => context.with(
    trace.setSpanContext(ROOT_CONTEXT, requestParent(TraceFlags.NONE)),
    () => withAgentMcpSpan("call", work, "private-agent", `paperclip_dot_${tool}`),
  );
  await Promise.all([
    expect(invoke("accept", async () => { await setImmediate(); throw denial; })).rejects.toBe(denial),
    invoke("read", async () => {
      recordAuthorizedAgentMcpRun(runId);
      await setImmediate();
      return { outcome: "completed" };
    }),
    invoke("inbox", async () => {
      recordAuthorizedAgentMcpRun(offeredRunId);
      return { outcome: "completed" };
    }),
    invoke("capabilities", async () => {
      recordAuthorizedAgentMcpRun(runId);
      return { outcome: "completed" };
    }),
  ]);

  const observed = (tool: string) => exporter.getFinishedSpans().find(span => span.attributes["paperclip.mcp.tool"] === tool);
  expect(observed("paperclip_dot_read")?.attributes["paperclip.task.run.run_id"]).toBe(hash(runId));
  expect(observed("paperclip_dot_inbox")?.attributes["paperclip.task.run.run_id"]).toBe(hash(offeredRunId));
  expect(observed("paperclip_dot_capabilities")?.attributes["paperclip.task.run.run_id"]).toBeUndefined();
  expect(observed("paperclip_dot_accept")).toMatchObject({
    attributes: { "paperclip.mcp.agent_hash": agentHash, "paperclip.mcp.outcome": "rejected" },
    events: [], status: { code: 2 },
  });
  expect(observed("paperclip_dot_accept")?.attributes["paperclip.task.run.run_id"]).toBeUndefined();
});

it.each([TraceFlags.NONE, TraceFlags.SAMPLED])("classifies a Dot capability refusal with ingress flags %i", async flags => {
  const exporter = setupTracing();
  const refusal = new McpCapabilityError("private budget details");
  await context.with(trace.setSpanContext(ROOT_CONTEXT, requestParent(flags)), async () => {
    const write = withAgentMcpSpan("call", async () => { throw refusal; }, "private-agent", "paperclip_dot_update_task");
    await expect(write).rejects.toBe(refusal);
  });
  expect(exporter.getFinishedSpans()).toMatchObject([{
    name: "mcp.agent.call",
    attributes: { "paperclip.mcp.tool": "paperclip_dot_update_task", "paperclip.mcp.agent_hash": agentHash, "paperclip.mcp.outcome": "rejected" },
    status: { code: 2 },
    events: [],
  }]);
  expect(exporter.getFinishedSpans()[0]?.attributes["paperclip.task.run.run_id"]).toBeUndefined();
});
