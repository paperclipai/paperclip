import { describe, expect, it, vi } from "vitest";
import { createNativeRunTrace } from "./native-run-trace.js";
import { createNativeToolTrace, measureToolPhase, resolveSlowToolThresholdMs } from "./native-tool-trace.js";
import { nativeToolTelemetryOperation } from "./paperclip-runner-tool-authority.js";

function phaseFixture(options: Partial<Parameters<typeof createNativeToolTrace>[2]> = {}) {
  let now = 1_000;
  const spans: Record<string, unknown>[] = [];
  const otel: Array<{ name: string; parent: string | null }> = [];
  // Each span's context names the span, so a child's parent context identifies its real OTel parent.
  const traceContext = {
    tracer: {
      startSpan(name: string, _options: unknown, parent?: { name?: string }) {
        otel.push({ name, parent: parent?.name ?? null });
        return { name, setAttribute() {}, setStatus() {}, end() {} };
      },
    },
    contextWithSpan(span: { name: string }) {
      return { name: span.name };
    },
  };
  const trace = createNativeRunTrace({
    runId: "run-phase", startedAtMs: 1_000, traceContext: traceContext as never,
    onEvent: async (event) => { spans.push(event.payload as Record<string, unknown>); },
  });
  trace.start("agent.turn");
  const tick = (ms: number) => { now += ms; };
  return { spans, otel, tick, timing: createNativeToolTrace(trace, () => now, { classifyOperation: nativeToolTelemetryOperation, ...options }) };
}

describe("tool.execute phases", () => {
  it("records exclusive authorize, handler and receipt totals with OTel children of tool.execute", async () => {
    const { spans, otel, tick, timing } = phaseFixture({ slowToolMs: 0 });
    await timing.execute({ callId: "c1", tool: "write_document", operation: "write_document" }, async () => {
      await measureToolPhase("authorize", async () => { tick(5); });
      tick(3);
      await measureToolPhase("receipt", async () => {
        tick(2);
        // A nested authorize inside the receipt is charged once, to itself.
        await measureToolPhase("authorize", async () => { tick(4); });
        // A transactional effect inside the receipt is handler time.
        await measureToolPhase("handler", async () => { tick(10); });
        tick(1);
      });
    });
    const execute = spans.find((span) => span.span === "tool.execute");
    expect(execute).toMatchObject({ operation: "write_document", durationMs: 25, authorizeMs: 9, receiptMs: 3, handlerMs: 13 });
    // Phase spans are OpenTelemetry-only: the run log keeps one row per call.
    expect(spans.map((span) => span.span)).toEqual(["tool.execute"]);
    const phases = otel.filter((span) => span.name.startsWith("tool.") && span.name !== "tool.execute");
    expect(phases.map((span) => span.name)).toEqual(["tool.authorize", "tool.receipt", "tool.authorize", "tool.handler"]);
    expect(phases.every((span) => span.parent === "tool.execute")).toBe(true);
  });

  it("is a passthrough outside a traced tool call", async () => {
    await expect(measureToolPhase("authorize", async () => "value")).resolves.toBe("value");
  });

  it("records tool failures returned as data as failed without changing the result", async () => {
    const { spans, timing } = phaseFixture({ slowToolMs: 0 });
    const returned = { outcome: "failed", code: "runner_bridge_invalid_arguments" };
    await expect(timing.execute({ callId: "a", tool: "get_identity" }, async () => returned)).resolves.toBe(returned);
    await timing.execute({ callId: "b", tool: "call_assigned_tool" }, async () => ({ isError: true, content: [] }));
    await timing.execute({ callId: "c", tool: "get_identity" }, async () => ({ outcome: "ok" }));
    expect(spans.map((span) => span.outcome)).toEqual(["failed", "failed", "ok"]);
  });

  it("keeps concurrent calls' phases attributed to their own tool.execute", async () => {
    const { spans, tick, timing } = phaseFixture({ slowToolMs: 0 });
    let release!: () => void;
    const slow = timing.execute({ callId: "a", tool: "get_task_context" }, async () => {
      await measureToolPhase("authorize", () => new Promise<void>((resolve) => { release = () => { tick(7); resolve(); }; }));
    });
    await timing.execute({ callId: "b", tool: "list_documents" }, async () => {
      await measureToolPhase("authorize", async () => { tick(2); });
    });
    release();
    await slow;
    const rows = spans.filter((span) => span.span === "tool.execute");
    // The slow call's authorize wall time includes the 2 ms the other call ran.
    expect(rows.map((row) => [row.operation, row.authorizeMs])).toEqual([["list_documents", 2], ["get_task_context", 9]]);
  });
});

describe("concurrent phases within one tool.execute", () => {
  it("charges overlapping nested authorize work once, so phases never exceed the call duration", async () => {
    const { spans, tick, timing } = phaseFixture({ slowToolMs: 0 });
    // A script dispatching three nested tools at once: each authorizes for
    // 10 ms over the same wall-clock window, then one runs a 5 ms receipt
    // while another is still authorizing.
    await timing.execute({ callId: "s", tool: "run_paperclip_script" }, async () => {
      const releases: Array<() => void> = [];
      const pending = Array.from({ length: 3 }, () =>
        measureToolPhase("authorize", () => new Promise<void>((resolve) => { releases.push(resolve); })));
      tick(10);
      releases.splice(0, 2).forEach(release => release());
      await Promise.all(pending.slice(0, 2));
      const receipt = measureToolPhase("receipt", async () => { tick(5); });
      await receipt;
      tick(3);
      releases.splice(0).forEach(release => release());
      await Promise.all(pending);
      tick(2);
    });
    const execute = spans.find((span) => span.span === "tool.execute");
    // 10 ms of shared authorize wall time, then the receipt overlaps the last
    // authorize for 5 ms (charged to receipt), then 3 more authorize ms.
    expect(execute).toMatchObject({ durationMs: 20, authorizeMs: 13, receiptMs: 5, handlerMs: 2 });
  });

  it("keeps attributing phases after a detached phase starts under a closed parent", async () => {
    const { spans, tick, timing } = phaseFixture({ slowToolMs: 0 });
    await timing.execute({ callId: "d", tool: "run_paperclip_script" }, async () => {
      let detached!: Promise<void>;
      let release: (() => void) | undefined;
      let open!: () => void;
      const opened = new Promise<void>((resolve) => { open = resolve; });
      await measureToolPhase("receipt", async () => {
        tick(2);
        // Work that outlives its receipt frame and starts a phase after it closes.
        detached = (async () => {
          await opened;
          await measureToolPhase("authorize", () => new Promise<void>((resolve) => { release = resolve; }));
        })();
      });
      open();
      while (!release) await Promise.resolve();
      tick(4);
      release!();
      await detached;
      // A later receipt is still charged as receipt.
      await measureToolPhase("receipt", async () => { tick(3); });
    });
    const execute = spans.find((span) => span.span === "tool.execute");
    expect(execute).toMatchObject({ durationMs: 9, receiptMs: 5, authorizeMs: 4, handlerMs: 0 });
  });
});

describe("tool operation attribution", () => {
  it("names first-party bridge, skill, script, attachment, connection and completion tools", () => {
    for (const tool of [
      "call_assigned_tool", "search_assigned_tools", "paperclip_call_assigned_tool", "read_assigned_skill", "list_assigned_skills",
      "get_identity", "read_current_wake_comments", "run_paperclip_script", "paperclip_finish", "paperclip_block",
      "load_skill", "search_skills", "connections_search", "connection_request", "generate_image", "download_artifact",
      "read_tool_result", "read_task_attachment", "list_task_attachments", "list_chat_attachments", "read_chat_attachment",
      "reuse_chat_attachment", "comment_on_task", "get_task_context", "write_document", "call_api",
    ]) {
      expect(nativeToolTelemetryOperation(tool), tool).toBe(tool);
      expect(nativeToolTelemetryOperation(`mcp__paperclip__${tool}`), tool).toBe(tool);
    }
  });

  it("buckets app and assigned MCP tools without reporting their names", () => {
    expect(nativeToolTelemetryOperation("agentmail_send")).toBe("connector_tool");
    expect(nativeToolTelemetryOperation("acme_secret_customer_lookup", { assignedMcpTool: true })).toBe("assigned_mcp_tool");
    expect(nativeToolTelemetryOperation("acme_secret_customer_lookup")).toBe("other");
    expect(nativeToolTelemetryOperation(undefined)).toBe("other");
  });

  it("uses the authority vocabulary for streamed input and execution spans", async () => {
    const { spans, tick, timing } = phaseFixture({ slowToolMs: 0, classifyOperation: nativeToolTelemetryOperation });
    const at = (ms: number) => new Date(1_000 + ms).toISOString();
    await timing.observe({ eventType: "tool.execution.started", emittedAt: at(0), payload: { executionId: "p1", name: "mcp__paperclip__read_assigned_skill" } });
    await timing.observe({ eventType: "tool.execution.progressed", emittedAt: at(4), payload: { executionId: "p1", inputUpdated: true } });
    await timing.observe({ eventType: "tool.execution.completed", emittedAt: at(6), payload: { executionId: "p1" } });
    await timing.execute({ callId: "x", tool: "run_paperclip_script" }, async () => { tick(3); });
    await timing.execute({ callId: "y", tool: "acme_lookup", operation: "assigned_mcp_tool" }, async () => { tick(3); });
    expect(spans.map((span) => [span.span, span.operation])).toEqual([
      ["tool.request.input_stream", "read_assigned_skill"],
      ["tool.execute", "run_paperclip_script"],
      ["tool.execute", "assigned_mcp_tool"],
    ]);
    expect(JSON.stringify(spans)).not.toContain("acme");
  });
});

describe("slow tool log", () => {
  it("warns with closed fields once a call reaches the threshold", async () => {
    const warn = vi.fn();
    const { tick, timing } = phaseFixture({ slowToolMs: 50, logger: { warn }, runId: "run-1", companyId: "company-1",
      classifyOperation: () => "other" });
    await timing.execute({ callId: "fast", tool: "private-tool" }, async () => { tick(49); });
    expect(warn).not.toHaveBeenCalled();
    const failure = new Error("secret detail");
    await expect(timing.execute({ callId: "secret-call", tool: "private-tool" }, async () => {
      await measureToolPhase("authorize", async () => { tick(20); });
      tick(40);
      throw failure;
    })).rejects.toBe(failure);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]).toEqual([{
      runId: "run-1", companyId: "company-1", operation: "other", durationMs: 60, outcome: "failed", thresholdMs: 50,
      phases: { authorizeMs: 20, handlerMs: 40, receiptMs: 0 },
    }, "slow native tool call"]);
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/secret|private-tool/);
  });

  it("is disabled by 0 and parses the environment threshold", async () => {
    const warn = vi.fn();
    const { tick, timing } = phaseFixture({ slowToolMs: 0, logger: { warn } });
    await timing.execute({ callId: "c", tool: "call_api" }, async () => { tick(60_000); });
    expect(warn).not.toHaveBeenCalled();
    expect(resolveSlowToolThresholdMs(undefined)).toBe(1_000);
    expect(resolveSlowToolThresholdMs("0")).toBe(0);
    expect(resolveSlowToolThresholdMs("250")).toBe(250);
    expect(resolveSlowToolThresholdMs("nope")).toBe(1_000);
    expect(resolveSlowToolThresholdMs("-5")).toBe(1_000);
  });
});
