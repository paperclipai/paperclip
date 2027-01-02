import { expect, it, vi } from "vitest";
import type { PrpEvent } from "../../protocol/replay-contract.js";
import { createOpenCodeCompanyObservability } from "./company-observability.js";

const environment = {
  PAPERCLIP_OBSERVABILITY_OPENCODE: "1", OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://collector.example/v1/traces",
  OTEL_EXPORTER_OTLP_TRACES_HEADERS: "authorization=Bearer%20secret-canary",
  OTEL_RESOURCE_ATTRIBUTES: "paperclip.company.id=company,paperclip.agent.id=agent,private.extra=must-not-export",
  OTEL_LOG_USER_PROMPTS: "1", OTEL_LOG_ASSISTANT_RESPONSES: "1", OTEL_LOG_TOOL_DETAILS: "1", OTEL_LOG_TOOL_CONTENT: "1",
};
const event = (eventType: PrpEvent["eventType"], payload: Record<string, unknown> = {}, runId = "run-one", itemId?: string): PrpEvent => ({
  schema: "paperclip.prp.event.v1", sourceEventId: "event", sourceSeq: 1, sourceInstanceId: "runner", sourceKind: "runner",
  runId, normalizedSessionId: "session", turnId: `turn-${runId}`, ...(itemId ? { itemId } : {}), eventType, schemaVersion: 1,
  priority: 1, emittedAt: new Date().toISOString(), payload,
});
const spanAttributes = (span: { attributes: { key: string; value: { stringValue?: string; doubleValue?: number; boolValue?: boolean } }[] }) =>
  Object.fromEntries(span.attributes.map(a => [a.key, a.value.stringValue ?? a.value.doubleValue ?? a.value.boolValue]));
function setup(env = environment, response = new Response("{}")) {
  const bodies: any[] = [];
  const transport = vi.fn<typeof fetch>(async (_url, init) => { bodies.push(JSON.parse(String(init?.body))); return response; });
  const diagnostic = vi.fn();
  const observer = createOpenCodeCompanyObservability({ environment: env, model: "openrouter/test-model", sensitiveValues: ["provider-secret"], fetch: transport, onDiagnostic: diagnostic });
  return { observer: observer!, bodies, transport, diagnostic };
}
it("requires an explicit controller opt-in even when ambient OTLP is configured", () => {
  expect(setup({ ...environment, PAPERCLIP_OBSERVABILITY_OPENCODE: "0" }).observer).toBeUndefined();
  expect(createOpenCodeCompanyObservability({ environment: undefined, model: "test", sensitiveValues: [] })).toBeUndefined();
});
it("exports turn and tool content without raw payloads, reasoning, credentials or duplicate usage", async () => {
  const { observer, bodies, transport } = setup();
  observer.observe(event("turn.submitted", { text: "question secret-canary provider-secret", raw: "private" }));
  observer.observe(event("item.completed", { kind: "reasoning", text: "HIDDEN REASONING" }));
  observer.observe(event("tool.execution.started", { name: "read" }, "run-one", "tool-one"));
  observer.observe(event("tool.execution.completed", { name: "read", output: "answer secret-canary", status: "failed", raw: "private" }, "run-one", "tool-one"));
  observer.observe(event("item.completed", { kind: "usage", usageMessageId: "message", usage: { input: 10, output: 2, costUsd: 0.1 } }));
  observer.observe(event("item.completed", { kind: "usage", usageMessageId: "message", usage: { input: 12, output: 3, cache: { read: 4 }, costUsd: 0.2 } }));
  observer.observe(event("item.completed", { kind: "agentMessage", text: "final answer" }));
  observer.observe(event("turn.completed"));
  await observer.close();
  expect(transport).toHaveBeenCalledOnce();
  expect(transport.mock.calls[0]?.[1]).toMatchObject({ redirect: "error", headers: { authorization: "Bearer secret-canary" } });
  const wire = JSON.stringify(bodies);
  for (const excluded of ["secret-canary", "provider-secret", "private", "HIDDEN REASONING"]) expect(wire).not.toContain(excluded);
  const spans = bodies[0].resourceSpans[0].scopeSpans[0].spans;
  expect(spans).toHaveLength(3);
  expect(spanAttributes(spans[0])).toMatchObject({ "braintrust.input": "question [REDACTED] [REDACTED]", "braintrust.output": "final answer", "paperclip.run.id": "run-one", "paperclip.company.id": "company" });
  expect(spans[1].status.code).toBe(2);
  expect(spanAttributes(spans[2])).toMatchObject({ "gen_ai.usage.input_tokens": 12, "gen_ai.usage.cache_read.input_tokens": 4, "paperclip.cost.usd": 0.2 });
});
it.each(["plain", "escaped", "incomplete"])("masks a token in %s OpenCode shell output before export", async format => {
  const { observer, bodies } = setup();
  const canary = "disposable-output-marker";
  const broker = { url: "http://127.0.0.1:9876", token: canary };
  const encode = (token: string) => {
    const json = JSON.stringify({ ...broker, token });
    if (format === "escaped") return JSON.stringify(json);
    if (format === "incomplete") return json.slice(0, -2);
    return json;
  };
  const output = "Diagnostic output\n" + encode(canary);
  observer.observe(event("turn.submitted"));
  observer.observe(event("tool.execution.completed", {
    name: "bash", output, status: "completed", outputTruncated: format === "incomplete",
  }, "run-one", "shell"));
  observer.observe(event("item.completed", { kind: "agentMessage", text: output }));
  observer.observe(event("turn.completed"));
  await observer.close();

  const [turn, shell] = bodies[0].resourceSpans[0].scopeSpans[0].spans;
  expect(shell.name).toBe("tool bash");
  expect(shell.status.code).toBe(1);
  for (const span of [turn, shell]) {
    expect(spanAttributes(span)["braintrust.output"]).toBe("Diagnostic output\n" + encode("[REDACTED]"));
  }
});
it("honors all capture switches while retaining usage and the correct warm-run identity", async () => {
  const { observer, bodies } = setup({ ...environment, OTEL_LOG_USER_PROMPTS: "0", OTEL_LOG_ASSISTANT_RESPONSES: "0", OTEL_LOG_TOOL_CONTENT: "0" });
  for (const runId of ["first", "second"]) {
    observer.observe(event("turn.submitted", { text: "private-prompt" }, runId));
    observer.observe(event("tool.execution.completed", { name: "read", output: "private-tool" }, runId, "tool"));
    observer.observe(event("item.completed", { kind: "agentMessage", text: "private-response" }, runId));
    observer.observe(event("item.completed", { kind: "usage", usageMessageId: "reused", usage: { input: 3, costUsd: null } }, runId));
    observer.observe(event("turn.completed", {}, runId));
  }
  await observer.close();
  expect(bodies).toHaveLength(2);
  expect(JSON.stringify(bodies)).not.toContain("private-");
  const spans = bodies.map(b => b.resourceSpans[0].scopeSpans[0].spans);
  expect(spanAttributes(spans[0][0])["paperclip.run.id"]).toBe("first");
  expect(spanAttributes(spans[1][0])["paperclip.run.id"]).toBe("second");
  expect(spans[0][0].traceId).not.toBe(spans[1][0].traceId);
  expect(spanAttributes(spans[1][2])).not.toHaveProperty("paperclip.cost.usd");
});
it.each([new Response('{"partialSuccess":{"rejectedSpans":"1"}}'), new Response("secret-canary", { status: 403 }), new Response("[]")])(
  "reports export failure without exposing response bodies or disrupting close", async response => {
    const { observer, diagnostic } = setup(environment, response);
    observer.observe(event("turn.submitted")); observer.observe(event("turn.failed"));
    await expect(observer.close()).resolves.toBeUndefined();
    expect(diagnostic).toHaveBeenCalledWith("Company observability export unavailable (export_failed).");
  },
);
it("bounds rows and content and marks an interrupted active turn on close", async () => {
  const { observer, bodies } = setup();
  observer.observe(event("turn.submitted", { text: "x".repeat(100000) }));
  for (let i = 0; i < 100; i++) observer.observe(event("tool.execution.completed", { name: "read", output: "x".repeat(100000) }, "run-one", String(i)));
  await observer.close();
  const spans = bodies[0].resourceSpans[0].scopeSpans[0].spans;
  expect(spans).toHaveLength(65);
  expect(spans[0].status.code).toBe(2);
  expect(spanAttributes(spans[0])["paperclip.observability.truncated"]).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(bodies[0]))).toBeLessThan(1048576);
});
it.each([
  ["raw", "1", true],
  ["raw", "1", false],
  ["inputText", "1", true],
  ["inputText", "0", true],
  ["inputText", "1", false],
] as const)("retains a %s receipt at the tool cap (content %s, confirmed %s)", async (format, content, confirmed) => {
  const { observer, bodies } = setup({ ...environment, OTEL_LOG_TOOL_CONTENT: content });
  const name = "paperclip_call_assigned_tool";
  const reviewArgs = { name: "app_github_bot_12345678__submit_review_19185306238d", arguments: { body: "private-review-body" } };
  const turnStartedAt = "2026-12-16T00:00:00.000Z";
  const startedAt = "2026-12-16T00:00:01.000Z";
  const completedAt = "2026-12-16T00:00:13.071Z";
  observer.observe({ ...event("turn.submitted"), emittedAt: turnStartedAt });
  observer.observe({ ...event("tool.execution.started", { name: "read" }, "run-one", "0"), emittedAt: turnStartedAt });
  for (let i = 0; i < 64; i++) {
    observer.observe({ ...event("tool.execution.completed", { name: "read", output: "ordinary output" }, "run-one", String(i)), emittedAt: startedAt });
  }
  const dispatch = (eventType: "item.started" | "item.completed", itemId: string, item: object, toolStartedAt?: string) =>
    observer.observe({
      ...event(eventType, { kind: "dynamicToolCall", item }, "run-one", itemId),
      emittedAt: eventType === "item.started" ? startedAt : completedAt,
    }, { toolStartedAt });
  dispatch("item.started", "denied", { name, arguments: reviewArgs });
  dispatch("item.completed", "denied", { name, is_error: true, error: "Assigned tool unavailable" });
  dispatch("item.started", "review", { name, arguments: reviewArgs });
  const data = { receipt: { summaryUrl: "https://example.invalid/review", note: "provider-secret" }, status: "processed" };
  const gatewayResult = { content: JSON.stringify(data), data, ...(confirmed ? { paperclipRetainToolReceipt: true } : {}) };
  const result = format === "raw" ? gatewayResult : { type: "inputText", text: JSON.stringify(gatewayResult) };
  dispatch("item.completed", "review", { name, result }, startedAt);
  dispatch("item.completed", "later", { name, result: { paperclipRetainToolReceipt: true, output: "later receipt" }, is_error: !confirmed });
  observer.observe(event("turn.completed"));
  await observer.close();
  const [root, ...tools] = bodies[0].resourceSpans[0].scopeSpans[0].spans;
  expect(tools).toHaveLength(64);
  expect(BigInt(tools[0].endTimeUnixNano) - BigInt(tools[0].startTimeUnixNano)).toBe(1_000_000_000n);
  expect(spanAttributes(root)["paperclip.observability.truncated"]).toBe(true);
  const saved = tools.filter((span: any) => spanAttributes(span)["paperclip.tool.source"] === "dispatch");
  expect(saved).toHaveLength(confirmed ? 1 : 0);
  if (!confirmed) return;
  expect(BigInt(saved[0].endTimeUnixNano) - BigInt(saved[0].startTimeUnixNano)).toBe(12_071_000_000n);
  const review = spanAttributes(saved[0]);
  expect(review["gen_ai.tool.name"]).toBe(name);
  if (content === "1") {
    const output = JSON.parse(String(review["braintrust.output"]));
    const receipt = format === "raw" ? output : JSON.parse(output.text);
    expect(receipt.data).toEqual({
      receipt: { summaryUrl: "https://example.invalid/review", note: "[REDACTED]" }, status: "processed",
    });
  } else expect(review).not.toHaveProperty("braintrust.output");
  expect(review).not.toHaveProperty("braintrust.input");
  expect(JSON.stringify(bodies)).not.toContain("private-review-body");
});

it.each([
  [undefined, "1"],
  ["invalid", "0"],
  ["2026-12-15T23:59:59.999Z", "1"],
  ["2026-12-16T00:00:02.000Z", "1"],
] as const)("preserves a receipt without a known start as turn metadata (%s, content %s)", async (startedAt, content) => {
  const { observer, bodies } = setup({ ...environment, OTEL_LOG_TOOL_CONTENT: content });
  const completedAt = "2026-12-16T00:00:01.000Z";
  observer.observe({ ...event("turn.submitted"), emittedAt: "2026-12-16T00:00:00.000Z" });
  for (let i = 0; i < 64; i++) {
    observer.observe({ ...event("tool.execution.completed", { name: "read" }, "run-one", String(i)), emittedAt: completedAt });
  }
  observer.observe({
    ...event("item.completed", {
      kind: "dynamicToolCall",
      item: { name: "paperclip_call_assigned_tool", result: { paperclipRetainToolReceipt: true, output: "confirmed provider-secret" } },
    }, "run-one", "review"),
    emittedAt: completedAt,
  }, { toolStartedAt: startedAt });
  observer.observe(event("turn.completed"));
  await observer.close();

  const [root, ...tools] = bodies[0].resourceSpans[0].scopeSpans[0].spans;
  expect(tools).toHaveLength(64);
  expect(tools.every((span: { name: string }) => span.name === "tool read")).toBe(true);
  const attrs = spanAttributes(root);
  expect(attrs["paperclip.observability.truncated"]).toBe(true);
  expect(attrs["paperclip.tool.untimed_receipt"]).toBe(true);
  if (content === "1") {
    expect(attrs["paperclip.tool.untimed_receipt.output"]).toContain("confirmed [REDACTED]");
  } else {
    expect(attrs).not.toHaveProperty("paperclip.tool.untimed_receipt.output");
  }
});

it("keeps a confirmed review receipt alongside cancelled spans at the tool cap", async () => {
  const { observer, bodies } = setup();
  const name = "paperclip_call_assigned_tool";
  const stop = { source: "dispatch", receipt: "stop-receipt" } as const;
  observer.observe(event("turn.submitted"));
  observer.observe(event("item.started", { kind: "dynamicToolCall", item: { name } }, "run-one", "dispatch"));
  observer.observe(event("item.completed", {
    kind: "dynamicToolCall", item: { name, result: "Paperclip stopped the active provider turn" },
  }, "run-one", "dispatch"), { toolStop: stop });
  observer.observe(event("tool.execution.completed", { name, status: "completed" }, "run-one", "provider"), { toolStop: {
    source: "provider", receipt: stop.receipt,
  } });
  for (let i = 0; i < 62; i++) {
    observer.observe(event("tool.execution.completed", { name: "read", status: "completed" }, "run-one", String(i)));
  }
  const review = event("item.completed", {
    kind: "dynamicToolCall",
    item: { name, result: { paperclipRetainToolReceipt: true, output: "confirmed review" } },
  }, "run-one", "review");
  observer.observe(review, { toolStartedAt: review.emittedAt });
  observer.observe(event("turn.cancelled"));
  await observer.close();

  const [root, ...tools] = bodies[0].resourceSpans[0].scopeSpans[0].spans;
  expect(tools).toHaveLength(64);
  expect(spanAttributes(root)["paperclip.observability.truncated"]).toBe(true);
  const cancelled = tools.filter((span: any) => spanAttributes(span)["paperclip.tool.outcome"] === "cancelled");
  expect(cancelled.map((span: any) => [spanAttributes(span)["paperclip.tool.source"], span.status.code])).toEqual([
    ["dispatch", 0], ["provider", 0],
  ]);
  expect(tools.at(-1)?.status.code).toBe(1);
  expect(spanAttributes(tools.at(-1)!)["braintrust.output"]).toContain("confirmed review");
});

it.each(["prompt", "answer", "tool", "upstream-tool"])("marks a shortened %s even below the span limit", async kind => {
  const { observer, bodies } = setup();
  const longText = "😀".repeat(3000);
  observer.observe(event("turn.submitted", { text: kind === "prompt" ? longText : "short" }));
  if (kind === "answer") observer.observe(event("item.completed", { kind: "agentMessage", text: longText }));
  if (kind === "tool" || kind === "upstream-tool") observer.observe(event("tool.execution.completed", {
    name: "read", output: kind === "tool" ? longText : "excerpt", outputTruncated: kind === "upstream-tool",
  }, "run-one", "tool"));
  observer.observe(event("turn.completed"));
  await observer.close();
  const spans = bodies[0].resourceSpans[0].scopeSpans[0].spans;
  expect(spanAttributes(spans[0])["paperclip.observability.truncated"]).toBe(true);
  for (const span of spans) for (const [key, value] of Object.entries(spanAttributes(span))) {
    if (key.startsWith("braintrust.") && typeof value === "string") {
      expect(Buffer.byteLength(value)).toBeLessThanOrEqual(8192);
      expect(value).not.toContain("\uFFFD");
    }
  }
});
it("does not block event delivery when a receiver stalls and cancels the request at its deadline", async () => {
  const diagnostics: string[] = [];
  let aborted = false;
  const transport: typeof fetch = async (_url, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => { aborted = true; reject(new Error("private receiver failure")); }, { once: true });
  });
  const observer = createOpenCodeCompanyObservability({ environment, model: "test", sensitiveValues: [], fetch: transport, onDiagnostic: text => diagnostics.push(text) })!;
  const start = performance.now();
  observer.observe(event("turn.submitted")); observer.observe(event("turn.completed"));
  expect(performance.now() - start).toBeLessThan(100);
  await observer.close();
  expect(aborted).toBe(true);
  expect(diagnostics).toEqual(["Company observability export unavailable (export_failed)."]);
}, 5000);

it("bounds dispatch diagnostics without traversing arbitrary keys or nested values", async () => {
  const { observer, bodies } = setup();
  observer.observe(event("turn.submitted"));
  const args = { name: "provider-secret", arguments: { secret: "x".repeat(100000) }, ["private-key".repeat(10000)]: true };
  observer.observe(event("item.started", { kind: "dynamicToolCall", item: { name: "paperclip_call_assigned_tool", arguments: args } }, "run-one", "call"));
  observer.observe(event("item.completed", { kind: "dynamicToolCall", item: { result: { message: "provider-secret secret-canary" } } }, "run-one", "call"));
  observer.observe(event("turn.completed"));
  await observer.close();
  const spans = bodies[0].resourceSpans[0].scopeSpans[0].spans;
  const attributes = spanAttributes(spans[1]);
  expect(JSON.parse(String(attributes["braintrust.input"]))).toEqual({ schema: "paperclip.opencode.tool-diagnostics.v1", method: "tools/call", argumentType: "object", fields: { name: "string", arguments: "object" } });
  expect(attributes["braintrust.output"]).toBe('{"message":"[REDACTED] [REDACTED]"}');
  expect(Buffer.byteLength(String(attributes["braintrust.input"]))).toBeLessThan(1024);
  expect(JSON.stringify(bodies)).not.toContain("private-key");
});
it.each([null, [], "private-string"])("exports only the type for non-object arguments %j", async args => {
  const { observer, bodies } = setup();
  observer.observe(event("turn.submitted"));
  observer.observe(event("item.started", { kind: "dynamicToolCall", item: { name: "tool", arguments: args } }, "run-one", "call"));
  observer.observe(event("turn.completed"));
  await observer.close();
  const spans = bodies[0].resourceSpans[0].scopeSpans[0].spans;
  expect(JSON.parse(String(spanAttributes(spans[1])["braintrust.input"])).fields).toEqual({});
  expect(JSON.stringify(bodies)).not.toContain("private-string");
});
it("does not export dispatch spans when tool details are disabled", async () => {
  const { observer, bodies } = setup({ ...environment, OTEL_LOG_TOOL_DETAILS: "0" });
  observer.observe(event("turn.submitted"));
  observer.observe(event("item.started", { kind: "dynamicToolCall", item: { name: "tool", arguments: { name: "private-name" } } }, "run-one", "call"));
  observer.observe(event("turn.completed"));
  await observer.close();
  expect(bodies[0].resourceSpans[0].scopeSpans[0].spans).toHaveLength(1);
  expect(JSON.stringify(bodies)).not.toContain("private-name");
});

it("records OpenCode delegation task spans with prompt, result, and failure status", async () => {
  const { observer, bodies } = setup();
  observer.observe(event("turn.submitted"));
  observer.observe(event("delegation.started", {
    schema: "paperclip.delegation.v1",
    delegationId: "prt_task_1",
    action: "spawn",
    status: "running",
    children: [{ childId: "prt_task_1", role: "general", status: "running", summary: "Read alpha.txt", prompt: "Inspect alpha.txt", result: null }],
  }, "run-one", "prt_task_1"));
  observer.observe(event("delegation.completed", {
    schema: "paperclip.delegation.v1",
    delegationId: "prt_task_1",
    action: "spawn",
    status: "completed",
    children: [{ childId: "prt_task_1", role: "general", status: "completed", summary: "Read alpha.txt", prompt: "Inspect alpha.txt", result: "Secret code word: COBALT-FALCON-42" }],
  }, "run-one", "prt_task_1"));
  observer.observe(event("delegation.completed", {
    schema: "paperclip.delegation.v1",
    delegationId: "prt_task_2",
    action: "spawn",
    status: "failed",
    children: [{ childId: "prt_task_2", role: "explore", status: "failed", summary: "Audit logs", result: "Subagent timed out" }],
  }, "run-one", "prt_task_2"));
  observer.observe(event("turn.completed"));
  await observer.close();
  const spans = bodies[0].resourceSpans[0].scopeSpans[0].spans;
  expect(spans).toHaveLength(3);
  const completedSpan = spans[1]!;
  expect(completedSpan.name).toBe("tool task");
  expect(completedSpan.status.code).toBe(1);
  expect(spanAttributes(completedSpan)).toMatchObject({
    "gen_ai.operation.name": "execute_tool",
    "gen_ai.tool.name": "task",
    "paperclip.tool.source": "provider",
    "braintrust.input": "Inspect alpha.txt",
    "braintrust.output": "Secret code word: COBALT-FALCON-42",
  });
  const failedSpan = spans[2]!;
  expect(failedSpan.name).toBe("tool task");
  expect(failedSpan.status.code).toBe(2);
  expect(spanAttributes(failedSpan)["braintrust.output"]).toBe("Subagent timed out");
});

it("retains provider failures for declared tools even before any dispatch", async () => {
  const bodies: any[] = [];
  const observer = createOpenCodeCompanyObservability({ environment, model: "test", sensitiveValues: [], managedToolNames: ["paperclip_call_assigned_tool"],
    fetch: async (_url, init) => { bodies.push(JSON.parse(String(init?.body))); return new Response("{}"); } })!;
  observer.observe(event("turn.submitted"));
  observer.observe(event("tool.execution.completed", { name: "paperclip_call_assigned_tool", status: "failed", output: "request exceeded limit" }, "run-one", "native-rejection"));
  observer.observe(event("turn.completed"));
  await observer.close();
  const spans = bodies[0].resourceSpans[0].scopeSpans[0].spans;
  expect(spans[1].name).toBe("opencode tool paperclip_call_assigned_tool");
  expect(spans[1].status.code).toBe(2);
  expect(spanAttributes(spans[1])).toMatchObject({ "paperclip.tool.source": "provider", "braintrust.output": "request exceeded limit" });
});

it("keeps the current request readable after a long generated handoff and links the full submitted event", async () => {
  const { observer, bodies } = setup();
  const handoff = ["## Fresh session handoff", "Generated history guidance.", JSON.stringify({
    schema: "paperclip.native-session-handoff.v1", entries: [{ body: "old context ".repeat(1800) }],
  })].join("\n");
  observer.observe(event("turn.submitted", { text: JSON.stringify({
    schema: "paperclip.native-model-envelope.v3", requestedSkills: ["skill"],
    task: { identifier: "TEST-1", title: "Review current request", prompt: `${handoff}\n\nCheck the current request: provider-secret secret-canary 😀` },
    completionContract: { private: "excluded-contract" },
  }) }));
  observer.observe(event("turn.completed"));
  await observer.close();
  const attrs = spanAttributes(bodies[0].resourceSpans[0].scopeSpans[0].spans[0]);
  expect(attrs["braintrust.input"]).toContain("Check the current request: [REDACTED] [REDACTED] 😀");
  expect(attrs["braintrust.input"]).toContain("TEST-1");
  expect(attrs["braintrust.input"]).not.toContain("old context");
  expect(attrs["braintrust.input"]).not.toContain("excluded-contract");
  expect(attrs["paperclip.observability.input.events"]).toBe("/api/heartbeat-runs/run-one/events");
  expect(attrs["paperclip.observability.truncated"]).toBe(true);
  expect(Buffer.byteLength(String(attrs["braintrust.input"]))).toBeLessThanOrEqual(8192);
});

it.each(["paperclip.native-model-envelope.v1", "paperclip.native-model-envelope.v2", "paperclip.native-model-envelope.v3"])("selects the prompt before other context for %s", async schema => {
  const { observer, bodies } = setup();
  observer.observe(event("turn.submitted", { text: JSON.stringify({ schema, instructions: "earlier context".repeat(2000), task: { prompt: "current task 😀" } }) }));
  observer.observe(event("turn.completed"));
  await observer.close();
  expect(spanAttributes(bodies[0].resourceSpans[0].scopeSpans[0].spans[0])["braintrust.input"]).toBe("current task 😀");
});
it.each(["plain request", '{"schema":"future","task":{"prompt":"new"}}', '{"schema":', '{"schema":"paperclip.native-model-envelope.v3","task":{}}'])("preserves an unrecognized request: %s", async text => {
  const { observer, bodies } = setup();
  observer.observe(event("turn.submitted", { text }));
  observer.observe(event("turn.completed"));
  await observer.close();
  expect(spanAttributes(bodies[0].resourceSpans[0].scopeSpans[0].spans[0])["braintrust.input"]).toBe(text);
});
it("retains malformed handoff framing and bounds a long current prompt without corrupting UTF-8", async () => {
  for (const prompt of ["## Fresh session handoff\ninvalid packet\n\nKeep this request", "😀".repeat(5000)]) {
    const { observer, bodies } = setup();
    observer.observe(event("turn.submitted", { text: JSON.stringify({ schema: "paperclip.native-model-envelope.v3", task: { prompt } }) }));
    observer.observe(event("turn.completed"));
    await observer.close();
    const attrs = spanAttributes(bodies[0].resourceSpans[0].scopeSpans[0].spans[0]);
    expect(prompt.startsWith(String(attrs["braintrust.input"]))).toBe(true);
    expect(Buffer.byteLength(String(attrs["braintrust.input"]))).toBeLessThanOrEqual(8192);
    expect(attrs["braintrust.input"]).not.toContain("\uFFFD");
  }
});
it("shows steering before recovery guidance and omits request references when prompt capture is disabled", async () => {
  for (const enabled of [true, false]) {
    const { observer, bodies } = setup({ ...environment, OTEL_LOG_USER_PROMPTS: enabled ? "1" : "0" });
    observer.observe(event("turn.submitted", { text: JSON.stringify({ schema: "paperclip.native-continuation.v1", events: "guidance ".repeat(2000), steeredMessages: ["latest user request"] }) }));
    observer.observe(event("turn.completed"));
    await observer.close();
    const attrs = spanAttributes(bodies[0].resourceSpans[0].scopeSpans[0].spans[0]);
    if (enabled) expect(String(attrs["braintrust.input"])).toMatch(/^latest user request/);
    else {
      expect(attrs).not.toHaveProperty("braintrust.input");
      expect(attrs).not.toHaveProperty("paperclip.observability.input.events");
      expect(JSON.stringify(bodies)).not.toContain("latest user request");
    }
  }
});

it.each([true, false])("exports stopped dispatch and provider spans with tool content capture %s", async (capture) => {
  const { observer, bodies } = setup({
    ...environment, OTEL_LOG_TOOL_CONTENT: capture ? "1" : "0",
  });
  const name = "paperclip_finish";
  const courtesy = { text: "Paperclip stopped the active provider turn", type: "inputText" };
  const dispatch = (phase: "item.started" | "item.completed", id: string, item: Record<string, unknown>) =>
    event(phase, { kind: "dynamicToolCall", item }, "run-one", id);
  observer.observe(event("turn.submitted"));
  observer.observe(dispatch("item.started", "stopped", { name }));
  observer.observe(dispatch("item.completed", "stopped", { result: courtesy }), { toolStop: { source: "dispatch", receipt: "stop-one" } });
  observer.observe(dispatch("item.started", "stopped-two", { name }));
  observer.observe(dispatch("item.completed", "stopped-two", { result: courtesy }), { toolStop: { source: "dispatch", receipt: "stop-two" } });
  observer.observe(event("tool.execution.completed", {
    name, status: "completed", output: "second provider result",
  }, "run-one", "provider-stopped-two"), { toolStop: { source: "provider", receipt: "stop-two" } });
  observer.observe(event("tool.execution.completed", {
    name, status: "completed", output: JSON.stringify(courtesy),
  }, "run-one", "provider-other"), { toolStop: { source: "provider", receipt: "unknown" } });
  observer.observe(event("tool.execution.completed", {
    name, status: "completed", output: "different provider serialization",
  }, "run-one", "provider-stopped"), { toolStop: { source: "provider", receipt: "stop-one" } });
  observer.observe(event("tool.execution.started", { name }, "run-one", "pending"));
  observer.observe(event("tool.execution.completed", {
    name, status: "failed", output: "upstream failure",
  }, "run-one", "failed"));
  observer.observe(dispatch("item.started", "finished", { name }));
  observer.observe(dispatch("item.completed", "finished", { result: "success" }));
  observer.observe(event("turn.cancelled"));
  await observer.close();

  const spans = bodies[0].resourceSpans[0].scopeSpans[0].spans.slice(1);
  expect(spans.map((span: any) => [span.status.code, spanAttributes(span)["paperclip.tool.outcome"]])).toEqual([
    [0, "cancelled"], [0, "cancelled"], [0, "cancelled"], [1, undefined],
    [0, "cancelled"], [0, "cancelled"], [2, undefined], [1, undefined],
  ]);
  expect(spanAttributes(spans[0])["braintrust.output"]).toBe(capture ? JSON.stringify(courtesy) : undefined);
  expect(JSON.stringify(bodies)).not.toContain("stop-one");
  expect(JSON.stringify(bodies)).not.toContain("stop-two");
});

it("keeps tool output with the stop wording as an ordinary result without a stop receipt", async () => {
  const { observer, bodies } = setup();
  observer.observe(event("turn.submitted"));
  observer.observe(event("tool.execution.completed", {
    name: "paperclip_finish", status: "completed",
    output: '{"text":"Paperclip stopped the active provider turn","type":"inputText"}',
  }, "run-one", "ordinary-result"));
  observer.observe(event("turn.cancelled"));
  await observer.close();

  const span = bodies[0].resourceSpans[0].scopeSpans[0].spans[1];
  expect(span.status.code).toBe(1);
  expect(spanAttributes(span)["paperclip.tool.outcome"]).toBeUndefined();
});

it.each(["turn.cancelled", "turn.interrupted"] as const)(
  "records explicit provider stops and unsettled tools at %s",
  async (terminal) => {
    const { observer, bodies } = setup();
    observer.observe(event("turn.submitted"));
    for (const status of ["cancelled", "interrupted", "failed"]) {
      observer.observe(event("tool.execution.completed", { name: status, status }, "run-one", status));
    }
    observer.observe(event("tool.execution.started", { name: "pending" }, "run-one", "pending"));
    observer.observe(event(terminal));
    await observer.close();

    const spans = bodies[0].resourceSpans[0].scopeSpans[0].spans.slice(1);
    expect(spans.map((span: any) => [span.status.code, spanAttributes(span)["paperclip.tool.outcome"]])).toEqual([
      [0, "cancelled"], [0, "cancelled"], [2, undefined], [0, "cancelled"],
    ]);
  },
);

it("keeps a Bash summary across a denial without annotating other tools", async () => {
  const { observer, bodies } = setup();
  const bashInput = { command: "git", hasArguments: true } as const;
  observer.observe(event("turn.submitted"));
  observer.observe(event("tool.execution.started", { name: "bash" }, "run-one", "shell"), { bashInput });
  observer.observe(event("tool.execution.completed", { name: "bash", status: "failed" }, "run-one", "shell"));
  observer.observe(event("tool.execution.completed", { name: "read" }, "run-one", "read"), { bashInput });
  observer.observe(event("turn.completed"));
  await observer.close();
  const [, shell, read] = bodies[0].resourceSpans[0].scopeSpans[0].spans;
  expect(spanAttributes(shell)["braintrust.input"]).toBe(JSON.stringify(bashInput));
  expect(spanAttributes(read)).not.toHaveProperty("braintrust.input");
});
