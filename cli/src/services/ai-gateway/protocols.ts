import { randomUUID } from "node:crypto";
import type { AiGatewayBridgeProtocol } from "@paperclipai/shared";

export type GatewayProtocol = AiGatewayBridgeProtocol;

export interface GatewayRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: Buffer;
}

export interface GatewayResponseWriter {
  start(status: number, headers: Record<string, string>): void;
  write(data: string | Buffer): void;
  end(): void;
}

export interface GatewayTurnResult {
  text: string;
}

export interface GatewayTurnInput {
  prompt: string;
  onText: (text: string) => void | Promise<void>;
  signal?: AbortSignal;
}

export interface GatewayHandlerDeps {
  protocol: GatewayProtocol;
  models: readonly string[];
  isFirstTurn: () => boolean;
  runTurn: (input: GatewayTurnInput) => Promise<GatewayTurnResult>;
}

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
};
const SSE_HEADERS = {
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-store",
  connection: "keep-alive",
  "x-accel-buffering": "no",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function errorBody(message: string): string {
  return JSON.stringify({ error: { message, type: "api_error" } });
}

function writeJson(
  writer: GatewayResponseWriter,
  status: number,
  payload: unknown,
): void {
  writer.start(status, JSON_HEADERS);
  writer.write(JSON.stringify(payload));
  writer.end();
}

function writeError(
  writer: GatewayResponseWriter,
  status: number,
  message: string,
): void {
  writer.start(status, JSON_HEADERS);
  writer.write(errorBody(message));
  writer.end();
}

function parseJsonBody(body: Buffer): Record<string, unknown> {
  if (!body.length) return {};
  const value: unknown = JSON.parse(body.toString("utf8"));
  if (!isRecord(value)) throw new Error("The request body must be a JSON object.");
  return value;
}

function contentText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map(contentText)
      .filter((part) => part.trim().length > 0)
      .join("\n");
  }
  if (!isRecord(value)) return "";
  if (typeof value.text === "string") return value.text;
  if (typeof value.output === "string") return value.output;
  if (value.type === "tool_result" || value.type === "function_call_output") {
    return contentText(value.content ?? value.output);
  }
  if ("content" in value) return contentText(value.content);
  return "";
}

function messagesTranscript(messages: unknown): string {
  if (!Array.isArray(messages)) return "";
  const lines: string[] = [];
  for (const message of messages) {
    if (!isRecord(message)) continue;
    const role = typeof message.role === "string" ? message.role : "user";
    const text = contentText(message.content);
    if (!text.trim()) continue;
    const label = role === "assistant"
      ? "Assistant"
      : role === "system"
        ? "System"
        : role === "tool" || role === "function"
          ? "Tool result"
          : "User";
    lines.push(`${label}:\n${text.trim()}`);
  }
  return lines.join("\n\n");
}

function lastUserText(messages: unknown): string {
  if (!Array.isArray(messages)) return "";
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!isRecord(message)) continue;
    if (message.role !== "user" && message.role !== "tool" && message.role !== "function") continue;
    const text = contentText(message.content);
    if (text.trim()) return text.trim();
  }
  return messagesTranscript(messages);
}

function buildPrompt(input: {
  system: string;
  messages: string;
  lastMessage: string;
  firstTurn: boolean;
}): string {
  if (!input.firstTurn) {
    return input.lastMessage || input.messages || input.system;
  }
  return [
    "You are serving as the model backend for a Paperclip agent through a local gateway.",
    "Reply to the final user message directly. Use your local tools when the task needs them.",
    input.system ? `System instructions:\n${input.system.trim()}` : "",
    input.messages ? `Conversation:\n${input.messages.trim()}` : "",
    input.lastMessage ? `Final user message:\n${input.lastMessage}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

function systemText(value: unknown): string {
  if (typeof value === "string") return value;
  return contentText(value);
}

interface ApiRequest {
  model: string;
  stream: boolean;
  prompt: string;
}

function messagesRequest(
  body: Record<string, unknown>,
  firstTurn: boolean,
): ApiRequest {
  const system = systemText(body.system);
  const transcript = messagesTranscript(body.messages);
  const last = lastUserText(body.messages);
  return {
    model: typeof body.model === "string" ? body.model : "paperclip-local",
    stream: body.stream === true,
    prompt: buildPrompt({ system, messages: transcript, lastMessage: last, firstTurn }),
  };
}

function chatRequest(
  body: Record<string, unknown>,
  firstTurn: boolean,
): ApiRequest {
  const transcript = messagesTranscript(body.messages);
  const last = lastUserText(body.messages);
  return {
    model: typeof body.model === "string" ? body.model : "paperclip-local",
    stream: body.stream === true,
    prompt: buildPrompt({ system: "", messages: transcript, lastMessage: last, firstTurn }),
  };
}

function responsesRequest(
  body: Record<string, unknown>,
  firstTurn: boolean,
): ApiRequest {
  const instructions = systemText(body.instructions);
  const input = body.input;
  if (typeof input === "string") {
    return {
      model: typeof body.model === "string" ? body.model : "paperclip-local",
      stream: body.stream === true,
      prompt: buildPrompt({
        system: instructions,
        messages: "",
        lastMessage: input,
        firstTurn,
      }),
    };
  }
  const transcript = messagesTranscript(input);
  const last = lastUserText(input);
  return {
    model: typeof body.model === "string" ? body.model : "paperclip-local",
    stream: body.stream === true,
    prompt: buildPrompt({
      system: instructions,
      messages: transcript,
      lastMessage: last,
      firstTurn,
    }),
  };
}

function sse(
  writer: GatewayResponseWriter,
  event: string,
  data: unknown,
): void {
  writer.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function messageId(): string {
  return `msg_${randomUUID().replaceAll("-", "")}`;
}

function completionId(): string {
  return `chatcmpl_${randomUUID().replaceAll("-", "")}`;
}

function responseId(): string {
  return `resp_${randomUUID().replaceAll("-", "")}`;
}

async function runTurn(
  request: { model: string; prompt: string },
  deps: GatewayHandlerDeps,
  onText: (text: string) => void,
  signal?: AbortSignal,
): Promise<{ text: string; outputTokens: number }> {
  let text = "";
  const result = await deps.runTurn({
    prompt: request.prompt,
    signal,
    onText: (delta) => {
      if (!delta) return;
      text += delta;
      onText(delta);
    },
  });
  if (!text && result.text) {
    text = result.text;
    onText(result.text);
  }
  return { text, outputTokens: estimateTokens(text) };
}

async function handleMessages(
  body: Record<string, unknown>,
  writer: GatewayResponseWriter,
  deps: GatewayHandlerDeps,
  signal?: AbortSignal,
): Promise<void> {
  const request = messagesRequest(body, deps.isFirstTurn());
  const inputTokens = estimateTokens(request.prompt);
  const id = messageId();

  if (!request.stream) {
    const result = await runTurn(request, deps, () => {}, signal);
    writeJson(writer, 200, {
      id,
      type: "message",
      role: "assistant",
      model: request.model,
      content: [{ type: "text", text: result.text }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: {
        input_tokens: inputTokens,
        output_tokens: result.outputTokens,
      },
    });
    return;
  }

  writer.start(200, SSE_HEADERS);
  sse(writer, "message_start", {
    type: "message_start",
    message: {
      id,
      type: "message",
      role: "assistant",
      model: request.model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: inputTokens, output_tokens: 0 },
    },
  });
  sse(writer, "content_block_start", {
    type: "content_block_start",
    index: 0,
    content_block: { type: "text", text: "" },
  });
  try {
    const result = await runTurn(
      request,
      deps,
      (delta) => {
        sse(writer, "content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: delta },
        });
      },
      signal,
    );
    sse(writer, "content_block_stop", {
      type: "content_block_stop",
      index: 0,
    });
    sse(writer, "message_delta", {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: result.outputTokens },
    });
    sse(writer, "message_stop", { type: "message_stop" });
  } catch (err) {
    sse(writer, "error", {
      type: "error",
      error: {
        type: "api_error",
        message: err instanceof Error ? err.message : String(err),
      },
    });
  }
  writer.end();
}

async function handleChat(
  body: Record<string, unknown>,
  writer: GatewayResponseWriter,
  deps: GatewayHandlerDeps,
  signal?: AbortSignal,
): Promise<void> {
  const request = chatRequest(body, deps.isFirstTurn());
  const id = completionId();
  const created = Math.floor(Date.now() / 1000);
  const includeUsage = isRecord(body.stream_options) && body.stream_options.include_usage === true;

  if (!request.stream) {
    const result = await runTurn(request, deps, () => {}, signal);
    writeJson(writer, 200, {
      id,
      object: "chat.completion",
      created,
      model: request.model,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: result.text },
          finish_reason: "stop",
          logprobs: null,
        },
      ],
      usage: {
        prompt_tokens: estimateTokens(request.prompt),
        completion_tokens: result.outputTokens,
        total_tokens: estimateTokens(request.prompt) + result.outputTokens,
      },
    });
    return;
  }

  writer.start(200, SSE_HEADERS);
  const chunk = (delta: Record<string, unknown>, finishReason: string | null) =>
    writer.write(
      `data: ${JSON.stringify({
        id,
        object: "chat.completion.chunk",
        created,
        model: request.model,
        choices: [{ index: 0, delta, finish_reason: finishReason, logprobs: null }],
      })}\n\n`,
    );
  chunk({ role: "assistant", content: "" }, null);
  try {
    const result = await runTurn(request, deps, (delta) => {
      chunk({ content: delta }, null);
    }, signal);
    chunk({}, "stop");
    if (includeUsage) {
      writer.write(
        `data: ${JSON.stringify({
          id,
          object: "chat.completion.chunk",
          created,
          model: request.model,
          choices: [],
          usage: {
            prompt_tokens: estimateTokens(request.prompt),
            completion_tokens: result.outputTokens,
            total_tokens: estimateTokens(request.prompt) + result.outputTokens,
          },
        })}\n\n`,
      );
    }
  } catch (err) {
    writer.write(
      `data: ${JSON.stringify({
        error: {
          message: err instanceof Error ? err.message : String(err),
          type: "api_error",
        },
      })}\n\n`,
    );
  }
  writer.write("data: [DONE]\n\n");
  writer.end();
}

function responsesObject(input: {
  id: string;
  model: string;
  createdAt: number;
  text: string;
  status: "in_progress" | "completed";
  inputTokens: number;
  outputTokens: number;
  itemId: string;
}): Record<string, unknown> {
  return {
    id: input.id,
    object: "response",
    created_at: input.createdAt,
    status: input.status,
    error: null,
    incomplete_details: null,
    instructions: null,
    max_output_tokens: null,
    model: input.model,
    output: input.status === "completed"
      ? [
        {
          id: input.itemId,
          type: "message",
          status: "completed",
          role: "assistant",
          content: [
            { type: "output_text", text: input.text, annotations: [] },
          ],
        },
      ]
      : [],
    parallel_tool_calls: true,
    previous_response_id: null,
    reasoning: { effort: null, summary: null },
    store: false,
    temperature: null,
    text: { format: { type: "text" } },
    tool_choice: "auto",
    tools: [],
    top_p: null,
    truncation: "disabled",
    usage: {
      input_tokens: input.inputTokens,
      output_tokens: input.outputTokens,
      total_tokens: input.inputTokens + input.outputTokens,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 0 },
    },
    user: null,
    metadata: {},
  };
}

async function handleResponses(
  body: Record<string, unknown>,
  writer: GatewayResponseWriter,
  deps: GatewayHandlerDeps,
  signal?: AbortSignal,
): Promise<void> {
  const request = responsesRequest(body, deps.isFirstTurn());
  const id = responseId();
  const itemId = messageId();
  const createdAt = Math.floor(Date.now() / 1000);
  const inputTokens = estimateTokens(request.prompt);

  if (!request.stream) {
    const result = await runTurn(request, deps, () => {}, signal);
    writeJson(
      writer,
      200,
      responsesObject({
        id,
        model: request.model,
        createdAt,
        text: result.text,
        status: "completed",
        inputTokens,
        outputTokens: result.outputTokens,
        itemId,
      }),
    );
    return;
  }

  writer.start(200, SSE_HEADERS);
  const initial = responsesObject({
    id,
    model: request.model,
    createdAt,
    text: "",
    status: "in_progress",
    inputTokens,
    outputTokens: 0,
    itemId,
  });
  sse(writer, "response.created", {
    type: "response.created",
    response: initial,
  });
  sse(writer, "response.output_item.added", {
    type: "response.output_item.added",
    output_index: 0,
    item: {
      id: itemId,
      type: "message",
      status: "in_progress",
      role: "assistant",
      content: [],
    },
  });
  sse(writer, "response.content_part.added", {
    type: "response.content_part.added",
    item_id: itemId,
    output_index: 0,
    content_index: 0,
    part: { type: "output_text", text: "", annotations: [] },
  });
  let text = "";
  try {
    const result = await runTurn(request, deps, (delta) => {
      text += delta;
      sse(writer, "response.output_text.delta", {
        type: "response.output_text.delta",
        item_id: itemId,
        output_index: 0,
        content_index: 0,
        delta,
      });
    }, signal);
    text = result.text;
    sse(writer, "response.output_text.done", {
      type: "response.output_text.done",
      item_id: itemId,
      output_index: 0,
      content_index: 0,
      text,
    });
    sse(writer, "response.content_part.done", {
      type: "response.content_part.done",
      item_id: itemId,
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", text, annotations: [] },
    });
    sse(writer, "response.output_item.done", {
      type: "response.output_item.done",
      output_index: 0,
      item: {
        id: itemId,
        type: "message",
        status: "completed",
        role: "assistant",
        content: [{ type: "output_text", text, annotations: [] }],
      },
    });
    sse(writer, "response.completed", {
      type: "response.completed",
      response: responsesObject({
        id,
        model: request.model,
        createdAt,
        text,
        status: "completed",
        inputTokens,
        outputTokens: result.outputTokens,
        itemId,
      }),
    });
  } catch (err) {
    sse(writer, "response.failed", {
      type: "response.failed",
      response: {
        ...initial,
        status: "failed",
        error: {
          code: "gateway_error",
          message: err instanceof Error ? err.message : String(err),
        },
      },
    });
  }
  writer.end();
}

function modelsPayload(protocol: GatewayProtocol, models: readonly string[]): unknown {
  const ids = models.length ? models : ["paperclip-local"];
  if (protocol === "messages") {
    return {
      data: ids.map((id) => ({
        id,
        type: "model",
        display_name: id,
        created_at: new Date(0).toISOString(),
      })),
      has_more: false,
      first_id: ids[0],
      last_id: ids[ids.length - 1],
    };
  }
  return {
    object: "list",
    data: ids.map((id) => ({
      id,
      object: "model",
      created: 0,
      owned_by: "paperclip",
    })),
  };
}

export async function handleGatewayRequest(
  request: GatewayRequest,
  writer: GatewayResponseWriter,
  deps: GatewayHandlerDeps,
  signal?: AbortSignal,
): Promise<void> {
  const path = request.path.split("?")[0] ?? request.path;
  if (request.method === "GET" && path === "/v1/models") {
    writeJson(writer, 200, modelsPayload(deps.protocol, deps.models));
    return;
  }
  if (request.method === "GET" && (path === "/health" || path === "/v1/health")) {
    writeJson(writer, 200, { ok: true });
    return;
  }
  if (request.method !== "POST") {
    writeError(writer, 405, "Method not allowed");
    return;
  }

  let body: Record<string, unknown>;
  try {
    body = parseJsonBody(request.body);
  } catch (err) {
    writeError(writer, 400, err instanceof Error ? err.message : "Invalid JSON body");
    return;
  }

  try {
    if (path === "/v1/messages" && deps.protocol === "messages") {
      await handleMessages(body, writer, deps, signal);
      return;
    }
    if (path === "/v1/messages/count_tokens" && deps.protocol === "messages") {
      const parsed = messagesRequest(body, deps.isFirstTurn());
      writeJson(writer, 200, { input_tokens: estimateTokens(parsed.prompt) });
      return;
    }
    if (path === "/v1/chat/completions" && deps.protocol === "chat") {
      await handleChat(body, writer, deps, signal);
      return;
    }
    if (path === "/v1/responses" && deps.protocol === "responses") {
      await handleResponses(body, writer, deps, signal);
      return;
    }
    writeError(writer, 404, `Unknown gateway path: ${path}`);
  } catch (err) {
    writeError(writer, 500, err instanceof Error ? err.message : String(err));
  }
}
