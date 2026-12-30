import { createServer as createHttpServer } from "node:http";

import type { PrpEvent } from "../src/protocol/replay-contract.js";

export const TURN_TERMINAL_EVENT_TYPES = new Set([
  "turn.completed",
  "turn.failed",
  "turn.interrupted",
  "turn.cancelled",
]);

export async function collectTurnEvents(
  events: AsyncIterable<PrpEvent>,
): Promise<PrpEvent[]> {
  const collected: PrpEvent[] = [];
  for await (const event of events) {
    collected.push(event);
    if (TURN_TERMINAL_EVENT_TYPES.has(event.eventType)) break;
  }
  return collected;
}

export type MockOpenCodeChatStep =
  | {
    kind: "tool_call"; id: string; name: string; arguments: Record<string, unknown>;
    /** Keep streaming this after the complete call, for at most `forMs`, before finishing. */
    trailing?: { argumentsDelta: string; forMs: number; onClosedEarly: () => void };
  }
  | { kind: "text"; content: string | ((requestBody: string) => string) };

export async function createMockOpenCodeChatUpstream(script: MockOpenCodeChatStep[]): Promise<{
  proxyUrl: string;
  close(): Promise<void>;
}> {
  let step = 0;
  const server = createHttpServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const sse = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;
      if (rawBody.includes("title generator")) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(
          `${sse({
            id: "chatcmpl-title",
            object: "chat.completion.chunk",
            created: 1,
            model: "deepseek/deepseek-v4-flash-0731",
            choices: [{ index: 0, delta: { role: "assistant", content: "OpenCode test" }, finish_reason: "stop" }],
          })}data: [DONE]\n\n`,
        );
        return;
      }
      const action = script[step] ?? { kind: "text", content: "Done." };
      step += 1;
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (action.kind === "tool_call") {
        response.write(
          sse({
            id: `chatcmpl-step-${step}`,
            object: "chat.completion.chunk",
            created: 1,
            model: "deepseek/deepseek-v4-flash-0731",
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: action.id,
                      type: "function",
                      function: {
                        name: action.name,
                        arguments: JSON.stringify(action.arguments),
                      },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          }),
        );
        if (action.trailing) {
          const { argumentsDelta, forMs, onClosedEarly } = action.trailing;
          const until = Date.now() + forMs;
          while (Date.now() < until && !response.destroyed) {
            response.write(sse({
              id: `chatcmpl-step-${step}`,
              object: "chat.completion.chunk",
              created: 1,
              model: "deepseek/deepseek-v4-flash-0731",
              choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: argumentsDelta } }] }, finish_reason: null }],
            }));
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          if (response.destroyed) { onClosedEarly(); return; }
        }
        response.write(
          sse({
            id: `chatcmpl-step-${step}`,
            object: "chat.completion.chunk",
            created: 1,
            model: "deepseek/deepseek-v4-flash-0731",
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
          }),
        );
        response.end("data: [DONE]\n\n");
        return;
      }
      response.write(
        sse({
          id: `chatcmpl-step-${step}`,
          object: "chat.completion.chunk",
          created: 1,
          model: "deepseek/deepseek-v4-flash-0731",
          choices: [{ index: 0, delta: { role: "assistant", content: typeof action.content === "string" ? action.content : action.content(rawBody) }, finish_reason: null }],
        }),
      );
      response.write(
        sse({
          id: `chatcmpl-step-${step}`,
          object: "chat.completion.chunk",
          created: 1,
          model: "deepseek/deepseek-v4-flash-0731",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        }),
      );
      response.end("data: [DONE]\n\n");
    })().catch(() => response.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Could not bind mock upstream");
  return {
    proxyUrl: `http://127.0.0.1:${address.port}/v1`,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
