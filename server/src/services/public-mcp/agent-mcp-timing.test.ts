import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { timeGrokPhase, withAgentMcpSpan } from "./agent-mcp-timing.js";

const start = vi.hoisted(() => vi.fn());
vi.mock("@opentelemetry/api", () => ({
  trace: { getTracer: () => ({ startActiveSpan: start }), getActiveSpan: () => undefined },
  SpanStatusCode: { ERROR: 2 },
}));

beforeEach(() => { vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector.test"); });
afterEach(() => { vi.unstubAllEnvs(); vi.resetAllMocks(); });

it("does no tracing without an export endpoint", async () => {
  vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", " ");
  await expect(withAgentMcpSpan("authenticate", async () => 42)).resolves.toBe(42);
  expect(start).not.toHaveBeenCalled();
});

it("isolates simultaneous calls and exports only closed tool names and hashed agent IDs", async () => {
  const parent = new AsyncLocalStorage<string>();
  const end = vi.fn();
  start.mockImplementation((_name, _options, callback) => callback({ end }));
  const run = (id: string, name: string) => parent.run(id, () =>
    withAgentMcpSpan("call", async () => parent.getStore(), id, name));
  expect(await Promise.all([run("agent-a", "paperclip_grok_finish"), run("agent-b", "paperclip_grok_private")]))
    .toEqual(["agent-a", "agent-b"]);
  const options = start.mock.calls.map(([name, opts]) => [name, opts.attributes]);
  expect(options).toEqual([
    ["mcp.agent.call", { "paperclip.mcp.agent_hash": expect.stringMatching(/^[a-f0-9]{12}$/), "paperclip.mcp.tool": "paperclip_grok_finish" }],
    ["mcp.agent.call", { "paperclip.mcp.agent_hash": expect.stringMatching(/^[a-f0-9]{12}$/) }],
  ]);
  expect(options[0]![1]["paperclip.mcp.agent_hash"]).not.toBe(options[1]![1]["paperclip.mcp.agent_hash"]);
  expect(end).toHaveBeenCalledTimes(2);
});

it.each(["before", "after", "reject", "end"])("never repeats a tool call if tracing fails %s", async failure => {
  const end = vi.fn(() => { if (failure === "end") throw new Error("end"); });
  const setStatus = vi.fn();
  start.mockImplementation((_name, _options, callback) => {
    if (failure === "before") throw new Error("before");
    if (failure === "reject") return Promise.reject(new Error("reject"));
    const result = callback({ end, setStatus });
    if (failure === "after") throw new Error("after");
    return result;
  });
  const success = vi.fn(async () => 123);
  await expect(withAgentMcpSpan("resolve", success)).resolves.toBe(123);
  expect(success).toHaveBeenCalledOnce();
  const error = new Error("private tool error");
  const fail = vi.fn(async () => timeGrokPhase("dispatch", async () => { throw error; }));
  await expect(withAgentMcpSpan("call", fail, "agent", "paperclip_grok_finish")).rejects.toBe(error);
  expect(fail).toHaveBeenCalledOnce();
  if (failure === "after" || failure === "end") {
    expect(setStatus).toHaveBeenCalledWith({ code: 2 });
    expect(end).toHaveBeenCalledTimes(2);
  }
});
