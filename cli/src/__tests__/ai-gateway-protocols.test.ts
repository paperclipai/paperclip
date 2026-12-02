import { describe, expect, it } from "vitest";
import {
  handleGatewayRequest,
  type GatewayHandlerDeps,
  type GatewayRequest,
  type GatewayResponseWriter,
} from "../services/ai-gateway/protocols.js";

interface RecordedResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

function request(
  path: string,
  body?: unknown,
  method = "POST",
): GatewayRequest {
  return {
    method,
    path,
    headers: { "content-type": "application/json" },
    body: body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body)),
  };
}

function recorder(): {
  writer: GatewayResponseWriter;
  result: () => RecordedResponse;
} {
  let status = 0;
  let headers: Record<string, string> = {};
  const chunks: string[] = [];
  return {
    writer: {
      start(nextStatus, nextHeaders) {
        status = nextStatus;
        headers = nextHeaders;
      },
      write(data) {
        chunks.push(data.toString());
      },
      end() {
        /* nothing to flush in the recorder */
      },
    },
    result: () => ({ status, headers, body: chunks.join("") }),
  };
}

function deps(
  overrides: Partial<GatewayHandlerDeps> = {},
): GatewayHandlerDeps & { prompts: string[] } {
  const prompts: string[] = [];
  return {
    protocol: "messages",
    models: ["claude-local"],
    isFirstTurn: () => true,
    runTurn: async (input) => {
      prompts.push(input.prompt);
      await input.onText("Hello");
      await input.onText(" there");
      return { text: "Hello there" };
    },
    prompts,
    ...overrides,
  };
}

describe("gateway protocol translation", () => {
  it("lists models in each protocol's shape", async () => {
    const anthropic = recorder();
    await handleGatewayRequest(
      request("/v1/models", undefined, "GET"),
      anthropic.writer,
      deps(),
    );
    expect(anthropic.result().status).toBe(200);
    expect(JSON.parse(anthropic.result().body)).toMatchObject({
      data: [{ id: "claude-local", type: "model" }],
    });

    const openai = recorder();
    await handleGatewayRequest(
      request("/v1/models", undefined, "GET"),
      openai.writer,
      deps({ protocol: "chat" }),
    );
    expect(JSON.parse(openai.result().body)).toMatchObject({
      object: "list",
      data: [{ id: "claude-local", object: "model" }],
    });
  });

  it("answers Anthropic Messages with a complete message", async () => {
    const response = recorder();
    await handleGatewayRequest(
      request("/v1/messages", {
        model: "claude-local",
        max_tokens: 64,
        system: "Be terse.",
        messages: [{ role: "user", content: "Say hello." }],
      }),
      response.writer,
      deps(),
    );
    const body = JSON.parse(response.result().body);
    expect(response.result().status).toBe(200);
    expect(body.type).toBe("message");
    expect(body.content).toEqual([{ type: "text", text: "Hello there" }]);
    expect(body.stop_reason).toBe("end_turn");
  });

  it("streams Anthropic SSE events and includes the system prompt on the first turn", async () => {
    const response = recorder();
    const handler = deps();
    await handleGatewayRequest(
      request("/v1/messages", {
        model: "claude-local",
        max_tokens: 64,
        stream: true,
        system: "Be terse.",
        messages: [{ role: "user", content: "Say hello." }],
      }),
      response.writer,
      handler,
    );
    expect(response.result().headers["content-type"]).toContain("text/event-stream");
    const body = response.result().body;
    expect(body).toContain("event: message_start");
    expect(body).toContain("event: content_block_delta");
    expect(body).toContain('"text":"Hello"');
    expect(body).toContain('"text":" there"');
    expect(body).toContain("event: message_stop");
    expect(handler.prompts[0]).toContain("Be terse.");
    expect(handler.prompts[0]).toContain("Say hello.");
  });

  it("streams Chat Completions chunks and terminates with [DONE]", async () => {
    const response = recorder();
    await handleGatewayRequest(
      request("/v1/chat/completions", {
        model: "openai-local",
        stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: "user", content: "Say hello." }],
      }),
      response.writer,
      deps({ protocol: "chat" }),
    );
    const body = response.result().body;
    expect(body).toContain('"object":"chat.completion.chunk"');
    expect(body).toContain('"content":"Hello"');
    expect(body).toContain('"finish_reason":"stop"');
    expect(body).toContain('"usage"');
    expect(body.trimEnd().endsWith("data: [DONE]")).toBe(true);
  });

  it("streams Responses events and completes the response", async () => {
    const response = recorder();
    await handleGatewayRequest(
      request("/v1/responses", {
        model: "openai-local",
        stream: true,
        instructions: "Be terse.",
        input: "Say hello.",
      }),
      response.writer,
      deps({ protocol: "responses" }),
    );
    const body = response.result().body;
    expect(body).toContain("event: response.created");
    expect(body).toContain("event: response.output_text.delta");
    expect(body).toContain("event: response.completed");
    expect(body).toContain("Hello there");
  });

  it("sends only the latest user text after the first turn", async () => {
    const response = recorder();
    const handler = deps({
      isFirstTurn: () => false,
      runTurn: async (input) => {
        handler.prompts.push(input.prompt);
        await input.onText("ok");
        return { text: "ok" };
      },
    });
    await handleGatewayRequest(
      request("/v1/messages", {
        model: "claude-local",
        max_tokens: 32,
        system: "Be terse.",
        messages: [
          { role: "user", content: "First question" },
          { role: "assistant", content: "First answer" },
          { role: "user", content: "Second question" },
        ],
      }),
      response.writer,
      handler,
    );
    expect(handler.prompts[0]).toBe("Second question");
    expect(handler.prompts[0]).not.toContain("Be terse.");
  });

  it("rejects unknown paths and malformed JSON", async () => {
    const unknown = recorder();
    await handleGatewayRequest(
      request("/v1/unknown", {}),
      unknown.writer,
      deps(),
    );
    expect(unknown.result().status).toBe(404);

    const malformed = recorder();
    await handleGatewayRequest(
      {
        method: "POST",
        path: "/v1/messages",
        headers: {},
        body: Buffer.from("{not json"),
      },
      malformed.writer,
      deps(),
    );
    expect(malformed.result().status).toBe(400);
  });
});
