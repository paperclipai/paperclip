import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { collectTurnEvents, createMockOpenCodeChatUpstream } from "../../../test-support/opencode-chat-upstream.js";
import { OpenCodeServerDriver, resolvePinnedOpenCodeCommand } from "./opencode-server-driver.js";
import { startOpenCodeProviderProxy } from "./provider-proxy.js";
import type { OpenCodeProviderResponseDiagnostic, OpenCodeResponsePolicy } from "./response-watch.js";

const GRACE_MS = 150;
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const frame = (delta: Record<string, unknown>, finish: string | null = null) =>
  `data: ${JSON.stringify({ id: "gen-1-abc", provider: "Example", model: "team/model", created: 1, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const call = (index: number, args: string, name?: string) =>
  frame({ tool_calls: [{ index, ...(name ? { id: `call-${index}`, type: "function" } : {}), function: { ...(name ? { name } : {}), arguments: args } }] });
const DONE = "data: [DONE]\n\n";
type Write = (text: string) => Promise<boolean>;
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** Runs one provider response through the real proxy and returns what OpenCode receives. */
async function forward(provider: (write: Write) => Promise<void>, policy: Partial<OpenCodeResponsePolicy> = {}) {
  let providerClosedEarly = false;
  const upstream = createHttpServer((request, response) => {
    request.resume();
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.once("close", () => { providerClosedEarly = !response.writableFinished; });
    void provider(async text => {
      if (response.destroyed) return false;
      response.write(text);
      return true;
    }).then(() => { response.end(); }, () => { response.destroy(); });
  });
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => { upstream.close(() => resolve()); upstream.closeAllConnections(); }));
  const address = upstream.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture address");
  const diagnostics: OpenCodeProviderResponseDiagnostic[] = [];
  const proxy = await startOpenCodeProviderProxy(
    { protocol: "openai_compatible_gateway", baseUrl: `http://127.0.0.1:${address.port}/v1`, key: "", localBasePath: "/v1" },
    "team/model", {}, () => {}, [],
    { policy: { trailingOutputGraceMs: GRACE_MS, ...policy }, onDiagnostic: value => diagnostics.push(value) },
  );
  cleanups.push(() => proxy.close());
  const response = await fetch(`${proxy.baseURL}/chat/completions`, {
    method: "POST", headers: { Authorization: `Bearer ${proxy.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "team/model", stream: true, messages: [] }),
  });
  const body = await response.text();
  await pause(50);
  return { body, diagnostics, providerClosedEarly: () => providerClosedEarly, traffic: proxy.traffic.evidence() };
}

const events = (body: string) => body.split("\n\n").map(block => block.trim()).filter(block => block.startsWith("data: {"))
  .map(block => JSON.parse(block.slice(6)) as { choices: Array<{ delta: Record<string, unknown>; finish_reason: string | null }> });

describe("OpenCode response watch", () => {
  it.each([
    ["ignored argument characters", async (write: Write) => { while (await write(call(0, "\n \n"))) await pause(5); }],
    ["blank text", async (write: Write) => { while (await write(frame({ content: "\n\n" }))) await pause(5); }],
    ["empty frames", async (write: Write) => { while (await write(frame({}))) await pause(5); }],
    ["keep-alive comments", async (write: Write) => { while (await write(": PROCESSING\n\n")) await pause(5); }],
    ["an unfinished frame, then silence", async (write: Write) => { await write('data: {"choices":[{"del'); while (await write("")) await pause(5); }],
  ])("ends a response that only sends %s after its complete tool call", async (_label, trailing) => {
    const sent = call(0, '{"path":', "read") + call(0, '"a.txt"}');
    const result = await forward(async write => { await write(sent); await trailing(write); });

    expect(result.body.startsWith(sent)).toBe(true);
    expect(result.body.endsWith(DONE)).toBe(true);
    expect(events(result.body).at(-1)!.choices[0]).toMatchObject({ delta: {}, finish_reason: "tool_calls" });
    expect(result.body.match(/"name":"read"/g)).toHaveLength(1);
    expect(result.providerClosedEarly()).toBe(true);
    expect(result.traffic).toMatchObject({ providerResponsesCompleted: 1, providerResponsesInterrupted: 0, providerInflightResponses: 0 });
    expect(result.diagnostics).toEqual([expect.objectContaining({
      outcome: "trailing_output_ended", providerRequestId: "gen-1-abc", toolCalls: 1, incompleteToolCalls: 0, toolArgumentChars: 16,
    })]);
    expect(JSON.stringify(result.diagnostics)).not.toContain("a.txt");
  });

  it("does not add a second finish reason while it waits for the end of a finished response", async () => {
    const result = await forward(async write => {
      await write(call(0, "{}", "read") + frame({}, "tool_calls"));
      while (await write("")) await pause(5);
    });
    expect(events(result.body).filter(event => event.choices[0]!.finish_reason)).toHaveLength(1);
    expect(result.body.endsWith(DONE)).toBe(true);
  });

  it.each([
    ["a tool call that is still being written", async (write: Write) => {
      await write(call(0, '{"content":"', "write"));
      for (let part = 0; part < 6; part += 1) { await pause(GRACE_MS / 2); await write(call(0, "| 0 | 0 |\\n")); }
      await pause(GRACE_MS * 2);
      await write(call(0, '"}') + frame({}, "tool_calls") + DONE);
    }],
    ["a second call still being written after a complete one", async (write: Write) => {
      await write(call(0, "{}", "read") + call(1, '{"a":', "write"));
      await pause(GRACE_MS * 3);
      await write(call(1, "1}") + frame({}, "tool_calls") + DONE);
    }],
    ["reasoning or text that continues after a complete call", async (write: Write) => {
      await write(call(0, "{}", "read"));
      for (let part = 0; part < 6; part += 1) { await pause(GRACE_MS / 2); await write(frame(part % 2 ? { reasoning: "same " } : { content: "same " })); }
      await write(frame({}, "tool_calls") + DONE);
    }],
    ["a long repetitive answer without tool calls", async (write: Write) => {
      for (let part = 0; part < 400; part += 1) await write(frame({ content: "| 0 | 0 | 0 |\n" }));
      await pause(GRACE_MS * 3);
      await write(frame({}, "stop") + DONE);
    }],
    ["arguments that close but are not valid JSON", async (write: Write) => {
      await write(call(0, '{"a":oops}', "read"));
      await pause(GRACE_MS * 3);
      await write(frame({}, "tool_calls") + DONE);
    }],
  ])("forwards unchanged %s", async (_label, provider) => {
    let sent = "";
    const result = await forward(write => provider(text => { sent += text; return write(text); }));
    expect(result.body).toBe(sent);
    expect(result.diagnostics).toEqual([]);
  });

  it("reports the size and shape of a slow response while it streams and when it ends, without its content", async () => {
    const result = await forward(async write => {
      for (let part = 0; part < 40; part += 1) { await write(frame({ reasoning_content: "loop again " })); await pause(5); }
      await write(`${frame({}, "length")}data: ${JSON.stringify({ choices: [], usage: { completion_tokens: 32_000 } })}\n\n${DONE}`);
    }, { slowResponseMs: 60 });
    expect(result.diagnostics.map(value => value.outcome)).toEqual(["streaming", "completed"]);
    expect(result.diagnostics[1]).toMatchObject({
      reasoningChars: 440, textChars: 0, toolCalls: 0, tailRepeatPercent: 100, finishReason: "length", completionTokens: 32_000,
    });
    expect(JSON.stringify(result.diagnostics)).not.toContain("loop");
  });

  it("lets the pinned OpenCode continue its turn, running the tool once", async () => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-trailing-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    let closedEarly = false;
    const upstream = await createMockOpenCodeChatUpstream([
      {
        kind: "tool_call", id: "call_append", name: "bash",
        arguments: { command: "echo ran >> ran.txt", description: "Record one run" },
        trailing: { argumentsDelta: " \n", forMs: 12_000, onClosedEarly: () => { closedEarly = true; } },
      },
      { kind: "text", content: "The command ran." },
    ]);
    cleanups.push(() => upstream.close());
    const driver = new OpenCodeServerDriver({
      model: "openrouter/deepseek/deepseek-v4-flash-0731", command: resolvePinnedOpenCodeCommand(), runtimeDirectory: join(root, "runtime"),
      environment: { PATH: process.env.PATH, PAPERCLIP_OPENROUTER_PROXY_URL: upstream.proxyUrl, PAPERCLIP_OPENROUTER_PROXY_TOKEN: "synthetic-proxy-token" },
      responsePolicy: { trailingOutputGraceMs: 1_000 },
    });
    const session = await driver.openSession({ runId: "run-trailing", normalizedSessionId: "trailing", workingDirectory: workspace });
    try {
      const startedAt = Date.now();
      await session.startTurn({ message: { role: "user", text: "Run the command." } });
      const turn = await collectTurnEvents(session.events());
      expect(turn.at(-1)?.eventType).toBe("turn.completed");
      expect(Date.now() - startedAt).toBeLessThan(10_000);
      expect(closedEarly).toBe(true);
      expect(await readFile(join(workspace, "ran.txt"), "utf8")).toBe("ran\n");
      expect(turn.some(event => event.eventType === "item.completed" && event.payload.channel === "final" && event.payload.text === "The command ran.")).toBe(true);
    } finally {
      await session.close({ reason: "test" });
    }
  }, 40_000);
});
