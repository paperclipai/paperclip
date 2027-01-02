import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import { execute, resolveSessionKey } from "./execute.js";

const BASE_KEY = "paperclip:company:company-1:agent:agent-1:issue:issue-1";

function makeCtx(context: Record<string, unknown>): AdapterExecutionContext {
  const config = { apiBaseUrl: "http://127.0.0.1:8642", apiKey: "secret-key", timeoutSec: 5 };
  return {
    runId: "pc-run-1",
    agent: { id: "agent-1", companyId: "company-1", name: "Hermes", adapterType: "hermes_gateway", adapterConfig: config },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config,
    context: { issueId: "issue-1", wakeReason: "manual", conversationMode: true, ...context },
    onLog: vi.fn(async () => undefined),
    onMeta: vi.fn(async () => undefined),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Hermes gateway session key after a chat /new reset", () => {
  it("keeps the original issue key for generation 0 and rotates it for later generations", () => {
    const input = { strategy: "issue" as const, companyId: "company-1", agentId: "agent-1", runId: "run-1", issueId: "issue-1" };
    expect(resolveSessionKey(input)).toBe(BASE_KEY);
    expect(resolveSessionKey({ ...input, conversationSessionGeneration: 0 })).toBe(BASE_KEY);
    expect(resolveSessionKey({ ...input, conversationSessionGeneration: 1 })).toBe(`${BASE_KEY}:gen:1`);
    expect(resolveSessionKey({ ...input, conversationSessionGeneration: 2 })).toBe(`${BASE_KEY}:gen:2`);
    expect(resolveSessionKey({ ...input, strategy: "agent", conversationSessionGeneration: 2 }))
      .toBe("paperclip:company:company-1:agent:agent-1");
  });

  it("sends the new-generation key to Hermes and redacts it from logs", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => new Response(JSON.stringify(
      String(input).endsWith("/v1/runs")
        ? { run_id: "run-hermes-1", status: "started" }
        : { status: "completed", output: `echo ${BASE_KEY}:gen:1` },
    ), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const ctx = makeCtx({ conversationSessionGeneration: 1 });

    const result = await execute(ctx);

    const calls = fetchMock.mock.calls as Array<[RequestInfo | URL, RequestInit?]>;
    const init = calls.find(([input]) => String(input).endsWith("/v1/runs"))?.[1] as RequestInit;
    expect(init.headers).toMatchObject({ "X-Hermes-Session-Key": `${BASE_KEY}:gen:1` });
    expect(JSON.parse(String(init.body)).session_id).toBe(`${BASE_KEY}:gen:1`);
    const logText = (ctx.onLog as ReturnType<typeof vi.fn>).mock.calls.map((call) => String(call[1])).join("\n");
    expect(`${logText}\n${result.summary ?? ""}`).not.toContain(":gen:1");
  });
});
