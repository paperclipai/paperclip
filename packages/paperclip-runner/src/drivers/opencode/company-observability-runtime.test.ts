import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it } from "vitest";
import { createOpenCodeProxyControllerRequests } from "../../cli/opencode-proxy-controller.js";
import type { PrpEvent } from "../../protocol/replay-contract.js";
import { OpenCodeServerDriver } from "./opencode-server-driver.js";

const enabled = process.env.PAPERCLIP_OPENCODE_QUALIFY === "1";
async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("receiver did not bind");
  return `http://127.0.0.1:${address.port}`;
}
async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}
it.skipIf(!enabled).each([true, false])("exports the current request through installed OpenCode with prompt capture %s", async capture => {
  const root = await mkdtemp(join(tmpdir(), "opencode-observability-real-"));
  const modelRequests: string[] = [];
  const exports: any[] = [];
  const model = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    modelRequests.push(Buffer.concat(chunks).toString());
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const [delta, finish_reason] of [[{ role: "assistant", content: "observability-runtime-answer" }, null], [{}, "stop"]]) {
      response.write(`data: ${JSON.stringify({ id: "chatcmpl-local", object: "chat.completion.chunk", created: 1, model: "qualification", choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    }
    response.end("data: [DONE]\n\n");
  });
  const receiver = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    exports.push(JSON.parse(Buffer.concat(chunks).toString()));
    response.end("{}");
  });
  let session: Awaited<ReturnType<OpenCodeServerDriver["openSession"]>> | undefined;
  try {
    const modelUrl = await listen(model), receiverUrl = await listen(receiver);
    const driver = new OpenCodeServerDriver({
      command: process.env.PAPERCLIP_TEST_OPENCODE_BINARY ?? "opencode", model: "paperclip/qualification",
      runtimeDirectory: root, conversationMode: "prepared", permissionMode: "deny",
      environment: { PATH: process.env.PATH, PAPERCLIP_AI_PROVIDER_URL: `${modelUrl}/v1`, PAPERCLIP_AI_PROVIDER_KEY: "local-fixture-only",
        PAPERCLIP_OBSERVABILITY_OPENCODE: "1", OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${receiverUrl}/v1/traces`,
        OTEL_LOG_USER_PROMPTS: capture ? "1" : "0", OTEL_LOG_ASSISTANT_RESPONSES: "1",
        OTEL_RESOURCE_ATTRIBUTES: "paperclip.company.id=disposable-company" },
    });
    session = await driver.openSession({ runId: "disposable-run", normalizedSessionId: "disposable-session", workingDirectory: root });
    const history = ["## Fresh session handoff", "History guidance.", JSON.stringify({ schema: "paperclip.native-session-handoff.v1", entries: [{ body: "old history ".repeat(1800) }] })].join("\n");
    const text = JSON.stringify({ schema: "paperclip.native-model-envelope.v3", task: { identifier: "TEST-1", title: "Current task", prompt: `${history}\n\ncurrent-runtime-request-canary` } });
    await session.startTurn({ message: { role: "user", text } });
    const events = [];
    for await (const event of session.events()) {
      events.push(event);
      if (["turn.completed", "turn.failed", "turn.interrupted", "turn.cancelled"].includes(event.eventType)) break;
    }
    expect(events.at(-1)?.eventType).toBe("turn.completed");
    await session.close({ reason: "test" });
    session = undefined;
    expect(modelRequests.some(body => body.includes("current-runtime-request-canary") && body.includes("old history"))).toBe(true);
    expect(events.find(event => event.eventType === "turn.submitted")?.payload.text).toBe(text);
    expect(exports).toHaveLength(1);
    const attrs = Object.fromEntries(exports[0].resourceSpans[0].scopeSpans[0].spans[0].attributes.map((a: any) => [a.key, a.value.stringValue ?? a.value.boolValue]));
    expect(attrs["braintrust.output"]).toBe("observability-runtime-answer");
    if (capture) {
      expect(attrs["braintrust.input"]).toContain("current-runtime-request-canary");
      expect(attrs["braintrust.input"]).not.toContain("old history");
      expect(attrs["paperclip.observability.input.events"]).toBe("/api/heartbeat-runs/disposable-run/events");
    } else {
      expect(attrs).not.toHaveProperty("braintrust.input");
      expect(attrs).not.toHaveProperty("paperclip.observability.input.events");
      expect(JSON.stringify(exports)).not.toContain("current-runtime-request-canary");
    }
  } finally {
    await session?.close({ reason: "test" });
    await Promise.all([close(model), close(receiver)]);
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

it.skipIf(!enabled)("redacts synthetic shell output at the installed OpenCode OTLP boundary", async () => {
  const root = await mkdtemp(join(tmpdir(), "opencode-observability-shell-"));
  const canary = "disposable-output-marker";
  const output = JSON.stringify({ url: "http://127.0.0.1:9876", token: canary });
  const exports: string[] = [];
  let requests = 0;
  const model = createServer(async (request, response) => {
    for await (const _chunk of request) { /* Consume the model request. */ }
    const step = requests++;
    const send = (delta: object, finishReason: string | null = null) => {
      const chunk = { id: "chatcmpl-shell-" + step, object: "chat.completion.chunk", created: 1,
        model: "qualification", choices: [{ index: 0, delta, finish_reason: finishReason }] };
      response.write("data: " + JSON.stringify(chunk) + "\n\n");
    };
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    send({ role: "assistant" });
    if (step === 0) {
      send({ tool_calls: [{
        index: 0, id: "fixture-shell-call", type: "function",
        function: { name: "bash", arguments: JSON.stringify({
          command: "printf '%s\\n' '" + output + "'",
          description: "Print a disposable diagnostic fixture", workdir: root, timeout: 10_000,
        }) },
      }] });
      send({}, "tool_calls");
    } else {
      send({ content: "Fixture complete." });
      send({}, "stop");
    }
    response.end("data: [DONE]\n\n");
  });
  const receiver = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    exports.push(Buffer.concat(chunks).toString());
    response.end("{}");
  });
  let session: Awaited<ReturnType<OpenCodeServerDriver["openSession"]>> | undefined;
  try {
    const modelUrl = await listen(model), receiverUrl = await listen(receiver);
    const driver = new OpenCodeServerDriver({
      command: process.env.PAPERCLIP_TEST_OPENCODE_BINARY ?? "opencode", model: "paperclip/qualification",
      runtimeDirectory: root, conversationMode: "prepared", permissionMode: "allow",
      environment: { PATH: process.env.PATH, PAPERCLIP_AI_PROVIDER_URL: modelUrl + "/v1", PAPERCLIP_AI_PROVIDER_KEY: "local-fixture-only",
        PAPERCLIP_OBSERVABILITY_OPENCODE: "1", OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: receiverUrl + "/v1/traces",
        OTEL_LOG_TOOL_DETAILS: "1", OTEL_LOG_TOOL_CONTENT: "1" },
    });
    session = await driver.openSession({ runId: "shell-run", normalizedSessionId: "shell-session", workingDirectory: root });
    await session.startTurn({ message: { role: "user", text: "Run the disposable shell fixture." } });
    const events: PrpEvent[] = [];
    for await (const event of session.events()) {
      events.push(event);
      if (["turn.completed", "turn.failed", "turn.interrupted", "turn.cancelled"].includes(event.eventType)) break;
    }
    expect(events.at(-1)?.eventType).toBe("turn.completed");
    expect(events.find(event => event.eventType === "tool.execution.completed")?.payload).toMatchObject({
      name: "bash", output: expect.stringContaining(output), status: "completed",
    });
    await session.close({ reason: "test" });
    session = undefined;
    expect(exports).toHaveLength(1);
    const spans = JSON.parse(exports[0]!).resourceSpans[0].scopeSpans[0].spans;
    expect(spans).toContainEqual(expect.objectContaining({
      name: "tool bash", status: { code: 1 },
      attributes: expect.arrayContaining([{
        key: "braintrust.output",
        value: { stringValue: expect.stringContaining(output.replace(canary, "[REDACTED]")) },
      }]),
    }));
    expect(exports[0]).not.toContain(canary);
  } finally {
    await session?.close({ reason: "test" });
    await Promise.all([close(model), close(receiver)]);
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

it.skipIf(!enabled).each([
  { outcome: "cancelled", status: 0 },
  { outcome: "run_tool_reference_invalid", status: 2 },
  { outcome: "run_tool_unavailable", status: 2 },
  { outcome: "success", status: 1 },
])("exports assigned tool outcome $outcome through installed OpenCode", async ({ outcome, status }) => {
  const root = await mkdtemp(join(tmpdir(), "opencode-observability-stop-"));
  const name = "paperclip_call_assigned_tool";
  const cancelled = outcome === "cancelled";
  const success = outcome === "success";
  const content = { type: "inputText", text: cancelled ? "Paperclip stopped the active provider turn"
    : JSON.stringify({ success, contentItems: [{ type: "inputText", text: outcome }] }) };
  const exports: any[] = [];
  let offerCall = true;
  const model = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    if (!offerCall) {
      if (cancelled) return;
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end('data: {"id":"chatcmpl-end","object":"chat.completion.chunk","created":1,"model":"qualification","choices":[{"index":0,"delta":{"role":"assistant","content":"Recovered"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
      return;
    }
    offerCall = false;
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const tool = body.tools.find((entry: any) => entry.function.name.endsWith(name));
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    const tool_calls = [{ index: 0, id: "fixture-assigned-call", type: "function",
      function: { name: tool.function.name, arguments: "{}" } }];
    for (const [delta, finish_reason] of [[{ role: "assistant", tool_calls }, null], [{}, "tool_calls"]]) {
      response.write(`data: ${JSON.stringify({
        id: "chatcmpl-stop", object: "chat.completion.chunk", created: 1, model: "qualification",
        choices: [{ index: 0, delta, finish_reason }],
      })}\n\n`);
    }
    response.end("data: [DONE]\n\n");
  });
  const receiver = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    exports.push(JSON.parse(Buffer.concat(chunks).toString()));
    response.end("{}");
  });
  let pendingCall: { id: string; method: string } | undefined;
  const controller = createOpenCodeProxyControllerRequests((frame) => {
    pendingCall = frame as typeof pendingCall;
  });
  let session: Awaited<ReturnType<OpenCodeServerDriver["openSession"]>> | undefined;
  try {
    const modelUrl = await listen(model), receiverUrl = await listen(receiver);
    const driver = new OpenCodeServerDriver({
      command: process.env.PAPERCLIP_TEST_OPENCODE_BINARY ?? "opencode", model: "paperclip/qualification",
      runtimeDirectory: root, conversationMode: "prepared", permissionMode: "deny",
      dynamicTools: [{ name, inputSchema: { type: "object", properties: {} } }],
      dynamicToolHandler: call => controller.request("item/tool/call", call, false, call.signal),
      environment: { PATH: process.env.PATH, PAPERCLIP_AI_PROVIDER_URL: `${modelUrl}/v1`, PAPERCLIP_AI_PROVIDER_KEY: "local-fixture-only",
        PAPERCLIP_OBSERVABILITY_OPENCODE: "1", OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${receiverUrl}/v1/traces`,
        OTEL_LOG_TOOL_DETAILS: "1", OTEL_LOG_TOOL_CONTENT: "1",
        OTEL_RESOURCE_ATTRIBUTES: "paperclip.company.id=disposable-company" },
    });
    session = await driver.openSession({ runId: "disposable-run", normalizedSessionId: "disposable-session", workingDirectory: root });
    const activeSession = session;
    const events: PrpEvent[] = [];
    const collecting = (async () => {
      for await (const event of activeSession.events()) {
        events.push(event);
        if (["turn.completed", "turn.failed", "turn.cancelled"].includes(event.eventType)) return event.eventType;
      }
    })();
    const turn = await session.startTurn({ message: { role: "user", text: "Read the disposable brief." } });
    await expect.poll(() => pendingCall?.method, { timeout: 10_000 }).toBe("item/tool/call");
    expect(controller.respond({
      id: pendingCall!.id, result: { success, ...(cancelled ? { outcome } : {}), contentItems: [content] },
    })).toBe(true);
    await expect.poll(() => events.some(event => event.eventType === "tool.execution.completed"
      && event.payload.name === name && event.payload.output === JSON.stringify(content)), { timeout: 10_000 }).toBe(true);
    if (cancelled) await session.interrupt?.({ turnId: turn.turnId });
    await expect(collecting).resolves.toBe(cancelled ? "turn.cancelled" : "turn.completed");
    await session.close({ reason: "test" });
    session = undefined;

    expect(exports).toHaveLength(1);
    const spans = exports[0].resourceSpans[0].scopeSpans[0].spans;
    const tools = spans.filter((span: any) => span.name.endsWith(`tool ${name}`));
    expect(tools.map((span: any) => [span.name, span.status.code]).sort()).toEqual([
      [`opencode tool ${name}`, cancelled ? 0 : 1], [`tool ${name}`, status],
    ]);
    for (const span of tools) {
      if (cancelled) expect(span.attributes).toContainEqual({ key: "paperclip.tool.outcome", value: { stringValue: "cancelled" } });
      expect(span.attributes).toContainEqual({ key: "braintrust.output", value: { stringValue: JSON.stringify(content) } });
    }
  } finally {
    controller.closeInput(new Error("test cleanup"));
    await session?.close({ reason: "test" });
    await Promise.all([close(model), close(receiver)]);
    await rm(root, { recursive: true, force: true });
  }
}, 40_000);

it.skipIf(!enabled)("exports a late review dispatch through installed OpenCode and the MCP bridge", async () => {
  const root = await mkdtemp(join(tmpdir(), "opencode-review-receipt-"));
  const toolName = "paperclip_call_assigned_tool";
  const review = "app_github_bot_12345678__submit_review_19185306238d";
  const receipt = { status: "processed", receipt: { summaryUrl: "https://example.invalid/review" } };
  const unmarkedReceipt = { status: "processed", receipt: { summaryUrl: "https://example.invalid/unmarked-review" } };
  const exports: any[] = [];
  let requests = 0;
  let dispatches = 0;
  const model = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const name = body.tools?.find((tool: any) => tool.function.name.endsWith(toolName))?.function.name;
    const step = requests++;
    const send = (delta: object, finish_reason: string | null = null) => {
      response.write(`data: ${JSON.stringify({ id: `chatcmpl-${step}`, object: "chat.completion.chunk", created: 1, model: "qualification", choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    };
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    send({ role: "assistant" });
    if (name && step < 3) {
      const calls = step === 0 ? Array.from({ length: 64 }, (_, index) => ({
        name: "fixture_read", arguments: { index },
      })) : [{ name: step === 1 ? "fixture_unmarked" : review, arguments: { body: "private-review-body" } }];
      send({ tool_calls: calls.map((args, index) => ({
        index, id: `call_${step}_${index}`, type: "function", function: { name, arguments: JSON.stringify(args) },
      })) });
      send({}, "tool_calls");
    } else {
      send({ content: "Review request finished." });
      send({}, "stop");
    }
    response.end("data: [DONE]\n\n");
  });
  const receiver = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    exports.push(JSON.parse(Buffer.concat(chunks).toString()));
    response.end("{}");
  });
  let session: Awaited<ReturnType<OpenCodeServerDriver["openSession"]>> | undefined;
  try {
    const modelUrl = await listen(model), receiverUrl = await listen(receiver);
    const driver = new OpenCodeServerDriver({
      command: process.env.PAPERCLIP_TEST_OPENCODE_BINARY ?? "opencode", model: "paperclip/qualification",
      runtimeDirectory: root, conversationMode: "prepared", permissionMode: "deny",
      environment: { PATH: process.env.PATH, PAPERCLIP_AI_PROVIDER_URL: `${modelUrl}/v1`, PAPERCLIP_AI_PROVIDER_KEY: "local-fixture-only",
        PAPERCLIP_OBSERVABILITY_OPENCODE: "1", OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${receiverUrl}/v1/traces`,
        OTEL_LOG_TOOL_DETAILS: "1", OTEL_LOG_TOOL_CONTENT: "1" },
      dynamicTools: [{ name: toolName, inputSchema: { type: "object" } }],
      dynamicToolHandler: async call => {
        const name = (call.arguments as { name: string }).name;
        if (name === "fixture_read") { dispatches++; return { read: true }; }
        if (name === "fixture_unmarked" && dispatches === 64) {
          return { content: JSON.stringify(unmarkedReceipt), data: unmarkedReceipt };
        }
        if (name === review && dispatches === 64) {
          await delay(125);
          return { content: JSON.stringify(receipt), data: receipt, paperclipRetainToolReceipt: true };
        }
        throw new Error("Unexpected fixture invocation");
      },
    });
    session = await driver.openSession({ runId: "review-run", normalizedSessionId: "review-session", workingDirectory: root });
    await session.startTurn({ message: { role: "user", text: "Review the fixture." } });
    for await (const event of session.events()) {
      if (["turn.completed", "turn.failed", "turn.interrupted", "turn.cancelled"].includes(event.eventType)) {
        expect(event.eventType).toBe("turn.completed");
        break;
      }
    }
    await session.close({ reason: "test" });
    session = undefined;
    expect(dispatches).toBe(64);
    expect(exports).toHaveLength(1);
    const [turn, ...spans]: Array<{
      startTimeUnixNano: string;
      endTimeUnixNano: string;
      attributes: Array<{ key: string; value: { stringValue?: string; boolValue?: boolean } }>;
    }> = exports[0].resourceSpans[0].scopeSpans[0].spans;
    expect(spans).toHaveLength(64);
    expect(turn?.attributes).toContainEqual({ key: "paperclip.observability.truncated", value: { boolValue: true } });
    const retained = spans.find(span => span.attributes.some(attribute =>
      attribute.key === "braintrust.output" && attribute.value.stringValue?.includes(receipt.receipt.summaryUrl),
    ));
    expect(retained).toMatchObject({ name: `tool ${toolName}`, status: { code: 1 } });
    expect(BigInt(retained!.endTimeUnixNano) - BigInt(retained!.startTimeUnixNano)).toBeGreaterThanOrEqual(100_000_000n);
    expect(JSON.stringify(exports)).not.toContain(unmarkedReceipt.receipt.summaryUrl);
    expect(JSON.stringify(exports)).not.toContain("private-review-body");
  } finally {
    await session?.close({ reason: "test" });
    await Promise.all([close(model), close(receiver)]);
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);
