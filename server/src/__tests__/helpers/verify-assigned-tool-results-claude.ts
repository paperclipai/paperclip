import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, vi } from "vitest";
import { createAssignedMcpTools } from "../../services/native-runtime/assigned-mcp-tools.js";
import { PaperclipRunnerToolAuthority } from "../../services/native-runtime/paperclip-runner-tool-authority.js";
import { CLAUDE_RUNNER_TOOL_RESULT_MAX_BYTES, RUNNER_TOOL_RESULT_MAX_BYTES } from "../../services/native-runtime/runner-tool-results.js";
import type { ToolGatewayService } from "../../services/tool-gateway.js";
import type { startRunnerApiTestServer } from "./runner-api-server.js";

type ToolInput = Record<string, unknown>;
type ToolResultBlock = { type: string; content?: string | { text?: string }[] };
type Page = {
  data: string;
  responseText: { offsetBytes: number; nextOffsetBytes: number | null };
  readWith?: { tool: string; arguments: ToolInput };
};

export async function verifyAssignedToolResultsClaude(server: Awaited<ReturnType<typeof startRunnerApiTestServer>>, claude: string) {
  const fixture = await server.fixture({ apiToolsEnabled: false });
  const original = { content: '🧭é"\\\n\u0000'.repeat(11_000), last: "complete-result" };
  const serialized = JSON.stringify(original);
  const digest = (value: string) => createHash("sha256").update(value).digest("hex");
  expect(Buffer.byteLength(serialized)).toBeLessThan(RUNNER_TOOL_RESULT_MAX_BYTES);
  const executeTool = vi.fn(async ({ parameters }: { parameters: ToolInput }) => ({
    status: "completed" as const,
    result: parameters.variant === "large" ? original : { status: "small-inline" },
  }));
  const assignedMcpTools = await createAssignedMcpTools({
    gatewayPublicId: "fixture", bearerToken: "fixture",
    gateway: {
      listToolsForNamedGateway: async () => [{
        name: "fixture:read", displayName: "Read", description: "Read the synthetic fixture.",
        parametersSchema: { type: "object", properties: { variant: { enum: ["large", "small"] } }, required: ["variant"] },
        pluginId: "fixture", providerType: "mcp_remote_http", risk: "read",
      }],
      executeTool,
    } as unknown as ToolGatewayService,
  });
  const toolName = assignedMcpTools.definitions()[0]?.name;
  if (typeof toolName !== "string") throw new Error("The synthetic assigned tool is missing");
  const authority = new PaperclipRunnerToolAuthority(server.db, {
    ...fixture.authority.binding, assignedMcpTools, assignedToolResultPresentation: "claude",
  });
  // Keep this opt-in source fixture outside the server compiler's source graph.
  const bridgeSource = new URL("../../../../packages/paperclip-runner/src/drivers/runner-tool-bridge.ts", import.meta.url);
  const { startRunnerToolBridge } = await import(bridgeSource.href) as {
    startRunnerToolBridge(options: {
      tools: readonly Readonly<Record<string, unknown>>[];
      preserveToolNames: boolean;
      handler: PaperclipRunnerToolAuthority["execute"];
    }): Promise<{ url: string; secret: string; close(): Promise<void> }>;
  };
  const bridge = await startRunnerToolBridge({
    tools: authority.definitions().filter(def => def.name === toolName || def.name === "read_tool_result"),
    preserveToolNames: true,
    handler: call => authority.execute(call),
  });
  const home = join(server.root, "claude-tool-results-home");
  let restored = "";
  let pages = 0;
  let complete = false;
  let failure: unknown;
  let next: { tool: string; arguments: ToolInput } | undefined = { tool: toolName, arguments: { variant: "small" } };
  let callCount = 0;
  let trace = "";
  const messages = createServer(async (request, response) => {
    request.setEncoding("utf8");
    let raw = "";
    for await (const chunk of request) raw += chunk;
    if (request.url?.includes("count_tokens")) {
      response.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":1}');
      return;
    }
    if (request.method !== "POST" || !request.url?.startsWith("/v1/messages")) {
      response.writeHead(200, { "content-type": "application/json" }).end('{"data":[],"has_more":false}');
      return;
    }
    const body = JSON.parse(raw) as { model: string; stream?: boolean; messages: Array<{ role: string; content: string | ToolResultBlock[] }> };
    if (!body.stream) {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        id: "msg_fixture_metadata", type: "message", role: "assistant", model: body.model,
        content: [{ type: "text", text: "Fixture." }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 },
      }));
      return;
    }
    const content = body.messages.findLast(message => message.role === "user")?.content;
    const block = Array.isArray(content) ? content.find(item => item.type === "tool_result") : undefined;
    const frames: Array<Record<string, unknown>> = [{ type: "message_start", message: {
      id: `msg_fixture_${callCount}`, type: "message", role: "assistant", model: body.model,
      content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 },
    } }];
    try {
      if (block) {
        const text = typeof block.content === "string" ? block.content : (block.content ?? []).map(part => part.text ?? "").join("");
        trace = text.slice(0, 120);
        expect(text.match(/exceeds maximum allowed tokens|Output has been saved to|persisted-output/i)?.[0]).toBeUndefined();
        if (callCount === 1) {
          expect(JSON.parse(text)).toEqual({ status: "small-inline" });
          next = { tool: toolName, arguments: { variant: "large" } };
        } else {
          const page = JSON.parse(text) as Page;
          expect(page.responseText?.offsetBytes).toBe(Buffer.byteLength(restored));
          expect(page.data.length).toBeGreaterThan(0);
          expect(Buffer.byteLength(text)).toBeLessThanOrEqual(CLAUDE_RUNNER_TOOL_RESULT_MAX_BYTES);
          restored += page.data;
          pages++;
          const offset = page.responseText.nextOffsetBytes;
          if (pages === 1) {
            expect(page.readWith?.tool).toBe("read_tool_result");
            expect(page.readWith?.arguments.offsetBytes).toBe(offset);
            next = page.readWith;
          } else if (offset !== null) {
            next = { tool: "read_tool_result", arguments: { ...next!.arguments, offsetBytes: offset } };
          } else {
            expect(digest(restored)).toBe(digest(serialized));
            complete = true;
            next = undefined;
          }
        }
      }
      expect(callCount).toBeLessThan(30);
    } catch (error) {
      failure = error;
      next = undefined;
    }
    if (next) {
      frames.push(
        { type: "content_block_start", index: 0, content_block: {
          type: "tool_use", id: `toolu_fixture_${++callCount}`, name: `mcp__paperclip__${next.tool}`, input: {},
        } },
        { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(next.arguments) } },
      );
    } else {
      frames.push(
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Fixture complete." } },
      );
    }
    frames.push({ type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: next ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: "message_stop" });
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(""));
  });
  try {
    await mkdir(home);
    await new Promise<void>(resolve => messages.listen(0, "127.0.0.1", resolve));
    const { port } = messages.address() as { port: number };
    const mcp = JSON.stringify({ mcpServers: { paperclip: {
      type: "http", url: bridge.url, headers: { Authorization: `Bearer ${bridge.secret}` },
    } } });
    await promisify(execFile)(claude, ["-p", "--model", "claude-sonnet-5", "--strict-mcp-config", "--mcp-config", mcp,
      "--allowedTools", `mcp__paperclip__${toolName},mcp__paperclip__read_tool_result`, "--", "Read the synthetic fixture."], {
      cwd: fixture.workspace, timeout: 35_000, env: {
        HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude"), PATH: process.env.PATH,
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ANTHROPIC_API_KEY: "local-fixture-only",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", ENABLE_TOOL_SEARCH: "false",
      },
    });
    if (failure) throw new Error(`Claude tool result at the Messages boundary: ${trace}`, { cause: failure });
    expect(complete).toBe(true);
    expect(pages).toBeGreaterThan(1);
    expect(executeTool.mock.calls.map(([call]) => call.parameters.variant)).toEqual(["small", "large"]);
  } finally {
    messages.closeAllConnections();
    await Promise.all([bridge.close(), new Promise<void>(resolve => messages.close(() => resolve()))]);
  }
}
