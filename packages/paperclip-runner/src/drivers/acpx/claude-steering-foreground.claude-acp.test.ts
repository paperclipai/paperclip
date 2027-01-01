import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, expect, it } from "vitest";

const COMMAND = "sleep 11; echo finished";
const SUBAGENT_PROMPT = "Run the fixture command.";
const agentEntry = createRequire(import.meta.url).resolve("@agentclientprotocol/claude-agent-acp/dist/index.js");
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

type Message = { role: string; content: unknown };

async function reportServer(result: { text: string; isError: boolean }): Promise<string> {
  const server = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const message = raw ? JSON.parse(raw) : {};
    if (request.method !== "POST" || message.id === undefined) { response.writeHead(request.method === "POST" ? 202 : 405).end(); return; }
    const reply = message.method === "initialize"
      ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
      : message.method === "tools/list"
        ? { tools: [{ name: "paperclip_finish", description: "Report the result.", inputSchema: { type: "object", properties: {} } }] }
        : { content: [{ type: "text", text: result.text }], isError: result.isError };
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: reply }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  return `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`;
}

async function scriptedClaudeApi(tool: "Bash" | "Agent", reports = false): Promise<string> {
  let calls = 0;
  const api = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    if (request.method !== "POST" || request.url?.includes("count_tokens")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(request.url?.includes("count_tokens") ? JSON.stringify({ input_tokens: 1 }) : JSON.stringify({ data: [], has_more: false }));
      return;
    }
    const body = JSON.parse(raw) as { model: string; messages: Message[] };
    const call = ++calls;
    const inSubagent = JSON.stringify(body.messages.find(message => message.role === "user")).includes(SUBAGENT_PROMPT);
    const last = JSON.stringify(body.messages.at(-1)?.content);
    const topic = ["first correction", "second correction", "task-notification"].find(value => last.includes(value) && (value === "task-notification" || last.includes("fixture reminder"))) ?? "other";
    const startsWork = !body.messages.some(message => JSON.stringify(message.content).includes('"tool_use"'));
    const useAgent = tool === "Agent" && !inSubagent;
    const reportsNow = reports && topic === "first correction";
    const callsTool = startsWork || reportsNow;
    const toolName = reportsNow ? "mcp__paperclip_fixture__paperclip_finish" : useAgent ? "Agent" : "Bash";
    const input = reportsNow ? {} : useAgent
      ? { description: "fixture", prompt: SUBAGENT_PROMPT, subagent_type: "general-purpose", run_in_background: false }
      : { command: COMMAND, timeout: 60_000 };
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const frame of [
      { type: "message_start", message: { id: `msg_${call}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: callsTool ? { type: "tool_use", id: `toolu_${call}`, name: toolName, input: {} } : { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: callsTool ? { type: "input_json_delta", partial_json: JSON.stringify(input) } : { type: "text_delta", text: `Answer to ${topic}.` } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: callsTool ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ]) response.write(`event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`);
    response.end();
  });
  await new Promise<void>(resolve => api.listen(0, "127.0.0.1", resolve));
  cleanup.push(async () => { api.closeAllConnections(); await new Promise<void>(resolve => api.close(() => resolve())); });
  return `http://127.0.0.1:${(api.address() as { port: number }).port}`;
}

async function claudeSession(apiUrl: string, reportUrl?: string) {
  const home = await mkdtemp(join(tmpdir(), "claude-steering-"));
  cleanup.push(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const agent = spawn(process.execPath, [agentEntry], { cwd: home, detached: true, stdio: ["pipe", "pipe", "ignore"], env: {
    PATH: process.env.PATH, HOME: home, TMPDIR: home, IS_SANDBOX: "1", ANTHROPIC_API_KEY: "local-fixture-only", ANTHROPIC_BASE_URL: apiUrl,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1", ENABLE_TOOL_SEARCH: "false",
  } });
  const closed = new Promise<void>(resolve => agent.once("close", () => resolve()));
  cleanup.push(async () => { try { process.kill(-agent.pid!, "SIGKILL"); } catch { agent.kill("SIGKILL"); } await closed; });
  const log: string[] = [];
  const waiters = new Set<() => void>();
  const pending = new Map<number, { resolve(value: any): void; reject(error: unknown): void }>();
  let nextId = 0;
  const send = (message: Record<string, unknown>) => agent.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const request = (method: string, params: Record<string, unknown>) => new Promise<any>((resolve, reject) => {
    pending.set(++nextId, { resolve, reject });
    send({ id: nextId, method, params });
  });
  const record = (entry: string) => { log.push(entry); for (const wake of waiters) wake(); };
  createInterface({ input: agent.stdout }).on("line", line => {
    const message = JSON.parse(line);
    if (message.id !== undefined && message.method === undefined) {
      const waiter = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) waiter?.reject(new Error(JSON.stringify(message.error))); else waiter?.resolve(message.result);
    } else if (message.id !== undefined) {
      const allow = message.params?.options?.find((option: { kind: string }) => option.kind.startsWith("allow"));
      send({ id: message.id, result: { outcome: { outcome: "selected", optionId: allow?.optionId } } });
    } else {
      const update = message.params?.update;
      if (update?.sessionUpdate === "agent_message_chunk") record(update.content.text);
      else if (update?._meta?.claudeCode?.userInputRead === true) record("read");
      else if (update?.sessionUpdate === "tool_call_update" && update.rawInput?.command === COMMAND) record("command started");
      else if (update?._meta?.claudeCode?.subagentProgress?.lastToolName === "Bash") record("command started");
    }
  });
  const until = (entry: string) => new Promise<void>(resolve => {
    const check = () => { if (log.includes(entry)) { waiters.delete(check); resolve(); } };
    waiters.add(check);
    check();
  });
  await request("initialize", { protocolVersion: 1, clientCapabilities: {} });
  const { sessionId } = await request("session/new", { cwd: home, mcpServers: reportUrl
    ? [{ type: "http", name: "paperclip_fixture", url: reportUrl, headers: [] }] : [] });
  return {
    log, until,
    prompt: (text: string) => request("session/prompt", { sessionId, prompt: [{ type: "text", text }] }),
    steer: (text: string) => request("_session/steering", { sessionId, prompt: [{ type: "text", text }, { type: "text", text: "fixture reminder" }],
      _meta: { steering: { idleBehavior: "promptRequired", priority: "next" } } }),
  };
}

it.each(["Bash", "Agent"] as const)("answers messages while a foreground %s call runs and keeps the turn open until it ends", async (tool) => {
  const session = await claudeSession(await scriptedClaudeApi(tool));
  const turn = session.prompt("Start.").then(result => { session.log.push("turn ended"); return result; });
  await session.until("command started");
  expect(await session.steer("first correction")).toEqual({ outcome: "injected" });
  await session.until("Answer to first correction.");
  expect(await session.steer("second correction")).toEqual({ outcome: "injected" });
  await session.until("Answer to second correction.");
  expect(session.log).not.toContain("Answer to task-notification.");
  expect((await turn).stopReason).toBe("end_turn");
  expect(session.log.filter((entry, index, log) => entry !== log[index - 1])).toEqual([
    "read", "command started", "read", "Answer to first correction.", "read", "Answer to second correction.",
    "Answer to task-notification.", "turn ended",
  ]);
  expect((await session.prompt("Next.")).stopReason).toBe("end_turn");
}, 60_000);

it.each([
  { report: "an accepted", text: '{"success":true}', isError: false, last: "Answer to other." },
  { report: "a failed", text: "rejected", isError: true, last: "Answer to task-notification." },
  { report: "a declined", text: '{"success":false}', isError: false, last: "Answer to task-notification." },
  { report: "a declined and formatted", text: '{\n  "accepted" :\n false\n}', isError: false, last: "Answer to task-notification." },
])("ends the turn after $report report only when nothing is left to wait for", async ({ text, isError, last }) => {
  const session = await claudeSession(await scriptedClaudeApi("Bash", true), await reportServer({ text, isError }));
  const turn = session.prompt("Start.").then(() => session.log.push("turn ended"));
  await session.until("command started");
  await session.steer("first correction");
  await turn;
  expect(session.log.at(-2)).toBe(last);
}, 60_000);
