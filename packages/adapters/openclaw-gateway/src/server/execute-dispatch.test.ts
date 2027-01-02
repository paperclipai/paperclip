import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import { createPromptContextFixture } from "@paperclipai/adapter-utils/test-fixtures/prompt-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const websocketState = vi.hoisted(() => ({
  connectionAttempts: 0,
  failConnectAttempts: 0,
  failAgentRequests: 0,
  holdAgentRequests: false,
  waitPayload: null as Record<string, unknown> | null,
  sockets: [] as unknown[],
  events: [] as string[],
  messages: [] as string[],
  assistantChunks: [] as Array<{ delta: string; text?: string }>,
}));

vi.mock("ws", async () => {
  const { EventEmitter } = await import("node:events");

  class FakeWebSocket extends EventEmitter {
    static readonly OPEN = 1;
    readonly readyState = FakeWebSocket.OPEN;
    readonly attempt: number;

    constructor() {
      super();
      this.attempt = ++websocketState.connectionAttempts;
      websocketState.sockets.push(this);
      websocketState.events.push(`construct:${this.attempt}`);
      queueMicrotask(() => {
        if (this.attempt <= websocketState.failConnectAttempts) {
          this.emit("error", new Error("ECONNREFUSED"));
          return;
        }
        this.emit("open");
        this.emit("message", JSON.stringify({
          type: "event",
          event: "connect.challenge",
          payload: { nonce: "test-nonce" },
        }));
      });
    }

    send(payload: string) {
      const request = JSON.parse(payload) as { id: string; method: string; params?: { message?: string } };
      if (request.method === "agent") websocketState.messages.push(request.params?.message ?? "");
      websocketState.events.push(`send:${request.method}`);
      if (request.method === "agent" && websocketState.failAgentRequests > 0) {
        websocketState.failAgentRequests--;
        queueMicrotask(() => {
          this.emit("close", 1006, Buffer.from("ECONNRESET"));
        });
        return;
      }
      if (request.method === "agent" && websocketState.holdAgentRequests) return;
      const done = { status: "ok", runId: "remote-run-1", summary: "done" };
      const responsePayload = request.method === "connect"
        ? { protocol: 3 }
        : request.method === "agent.wait"
          ? websocketState.waitPayload ?? done
          : websocketState.waitPayload
            ? { status: "accepted", runId: "remote-run-1" }
            : done;
      queueMicrotask(() => {
        if (request.method === "agent") {
          for (const data of websocketState.assistantChunks) {
            this.emit("message", JSON.stringify({
              type: "event",
              event: "agent",
              payload: { runId: "run-1", stream: "assistant", data },
            }));
          }
        }
        this.emit("message", JSON.stringify({
          type: "res",
          id: request.id,
          ok: true,
          payload: responsePayload,
        }));
      });
    }

    close() {}
  }

  return { WebSocket: FakeWebSocket };
});

import { execute, GATEWAY_CLOSE_FAILURE_STAGGER_MS, resetGatewayCloseFailureQueueForTests } from "./execute.js";

function createContext(input: {
  onDispatch?: () => void;
  onLog?: AdapterExecutionContext["onLog"];
} = {}): AdapterExecutionContext {
  return {
    runId: "run-1",
    agent: {
      id: "agent-1",
      companyId: "company-1",
      name: "OpenClaw Agent",
      adapterType: "openclaw_gateway",
      adapterConfig: {},
    },
    runtime: {
      sessionId: null,
      sessionParams: null,
      sessionDisplayId: null,
      taskKey: null,
    },
    config: {
      url: "ws://127.0.0.1:18789",
      disableDeviceAuth: true,
      timeoutSec: 1,
    },
    context: {
      issueId: "issue-1",
      taskId: "issue-1",
      wakeReason: "interaction_resolved",
    },
    onLog: input.onLog ?? (async () => {}),
    onDispatch: input.onDispatch,
  };
}

describe("openclaw_gateway execute dispatch boundary", () => {
  beforeEach(() => {
    websocketState.connectionAttempts = 0;
    websocketState.failConnectAttempts = 0;
    websocketState.failAgentRequests = 0;
    websocketState.holdAgentRequests = false;
    websocketState.waitPayload = null;
    websocketState.sockets = [];
    websocketState.events = [];
    websocketState.messages = [];
    websocketState.assistantChunks = [];
  });

  afterEach(() => {
    resetGatewayCloseFailureQueueForTests();
    vi.useRealTimers();
  });

  it("preserves a space delta when the event also includes accumulated text", async () => {
    websocketState.assistantChunks = [
      { delta: "Hello", text: "Hello" },
      { delta: " ", text: "Hello " },
      { delta: "world", text: "Hello world" },
    ];

    const result = await execute(createContext());
    expect(result.exitCode).toBe(0);
    expect(result.summary).toBe("Hello world");
  });

  it.each([false, true])("sends conversation policy without the issue-completion workflow (resumed=%s)", async (resumed) => {
    const ctx = createContext();
    const directive = "Chat directive: clarify goals and hand plans off to project tasks.";
    ctx.context = {
      ...ctx.context,
      conversationMode: true,
      paperclipTaskMarkdown: directive,
      paperclipTaskMarkdownCompact: directive,
      paperclipWake: {
        reason: "issue_commented",
        issue: { id: "issue-1", workMode: "planning", status: "in_progress" },
        interactionKind: "request_confirmation",
        interactionStatus: "accepted",
      },
    };
    if (resumed) ctx.runtime.sessionId = "prior-session";
    const result = await execute(ctx);
    expect(result.exitCode).toBe(0);
    expect(websocketState.messages).toHaveLength(1);
    const prompt = websocketState.messages[0]!;
    expect(prompt).toContain(directive);
    expect(prompt).toContain("X-Paperclip-Run-Id");
    expect(prompt).not.toContain("Execution contract:");
    expect(prompt).not.toContain("Create child issues");
    expect(prompt).not.toContain('"status":"done"');
    expect(prompt).not.toContain("GET /api/issues/{issueId}/comments");
  });

  it("sends assignment context on an ordinary gateway task turn", async () => {
    const ctx = createContext();
    ctx.context = createPromptContextFixture();
    const result = await execute(ctx);
    expect(result.exitCode).toBe(0);
    expect(websocketState.messages).toHaveLength(1);
    const prompt = websocketState.messages[0]!;
    expect(prompt).toContain("## Owned assignment");
    expect(prompt.indexOf("Append the same ledger entry.")).toBeLessThan(prompt.indexOf("Change the final scope to the launch checklist."));
    expect(prompt.split("Append the same ledger entry.")).toHaveLength(3);
    expect(prompt).not.toContain("Structured wake payload JSON:");
  });

  it("reports dispatch after transport setup and before the remote agent request", async () => {
    const onDispatch = vi.fn(() => {
      websocketState.events.push("dispatch");
    });

    const result = await execute(createContext({ onDispatch }));

    expect(result).toMatchObject({ exitCode: 0 });
    expect(onDispatch).toHaveBeenCalledTimes(1);
    expect(websocketState.events).toEqual([
      "construct:1",
      "send:connect",
      "dispatch",
      "send:agent",
    ]);
  });

  it("retains the continuation gate through transient connection backoff", async () => {
    vi.useFakeTimers();
    websocketState.failConnectAttempts = 1;
    let resolveBackoff!: () => void;
    const backoffReached = new Promise<void>((resolve) => {
      resolveBackoff = resolve;
    });
    let resolveAuthorityChange!: () => void;
    const authorityChange = new Promise<void>((resolve) => {
      resolveAuthorityChange = resolve;
    });
    const onDispatch = vi.fn(resolveAuthorityChange);
    const resultPromise = execute(createContext({
      onDispatch,
      onLog: async (_stream, chunk) => {
        if (chunk.includes("transient error, retry")) resolveBackoff();
      },
    }));

    await backoffReached;
    expect(websocketState.connectionAttempts).toBe(1);
    expect(onDispatch).not.toHaveBeenCalled();

    let authorityChangeSettled = false;
    void authorityChange.then(() => {
      authorityChangeSettled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(authorityChangeSettled).toBe(false);

    await vi.advanceTimersByTimeAsync(2_000);
    const result = await resultPromise;
    await authorityChange;

    expect(result).toMatchObject({ exitCode: 0 });
    expect(websocketState.connectionAttempts).toBe(2);
    expect(onDispatch).toHaveBeenCalledTimes(1);
    expect(authorityChangeSettled).toBe(true);
  });

  it("does not retry after the remote-work boundary has been crossed", async () => {
    websocketState.failAgentRequests = 1;
    const onDispatch = vi.fn();

    const result = await execute(createContext({ onDispatch }));

    expect(result).toMatchObject({
      exitCode: 1,
      errorCode: "openclaw_gateway_request_failed",
    });
    expect(websocketState.connectionAttempts).toBe(1);
    expect(onDispatch).toHaveBeenCalledTimes(1);
    // A post-dispatch failure writes no remote-work receipt: the request may
    // already have crossed the wire, so the server must keep the hold.
    expect(result.resultJson?.gatewayExecution).toBeUndefined();
  });

  it("stamps a settled remote-work receipt into a successful settlement", async () => {
    const result = await execute(createContext());

    expect(result.exitCode).toBe(0);
    expect(result.resultJson?.gatewayExecution).toMatchObject({
      boundary: "settled",
      status: "ok",
    });
    expect(typeof (result.resultJson?.gatewayExecution as Record<string, unknown> | undefined)?.settledAt).toBe("string");
  });

  it.each([
    { status: "ok", exitCode: 0, receiptStatus: "ok" },
    { status: "error", exitCode: 1, receiptStatus: "failed" },
    { status: "timeout", exitCode: 1, receiptStatus: undefined },
    { status: undefined, exitCode: 0, receiptStatus: undefined },
  ])("only attests terminal agent.wait statuses (status=$status)", async ({ status, exitCode, receiptStatus }) => {
    websocketState.waitPayload = {
      ...(status === undefined ? {} : { status }),
      summary: "wait response",
      gatewayExecution: "reserved result field",
    };

    const result = await execute(createContext());
    expect(websocketState.events).toContain("send:agent.wait");
    expect(result.exitCode).toBe(exitCode);
    expect(result.resultJson?.summary).toBe("wait response");
    if (receiptStatus === undefined) {
      expect(result.resultJson?.gatewayExecution).toBeUndefined();
    } else {
      expect(result.resultJson?.gatewayExecution).toMatchObject({ boundary: "settled", status: receiptStatus });
    }
  });

  it("stamps a pre-dispatch receipt when every connection attempt fails before dispatch", async () => {
    vi.useFakeTimers();
    websocketState.failConnectAttempts = 3;
    const resultPromise = execute(createContext());

    await vi.advanceTimersByTimeAsync(6_000);
    const result = await resultPromise;

    expect(result).toMatchObject({
      exitCode: 1,
      errorCode: "openclaw_gateway_request_failed",
    });
    expect(result.resultJson?.gatewayExecution).toEqual({ boundary: "pre_dispatch" });
  });

  it("queues simultaneous 1006 closes so their failures do not run in one turn", async () => {
    vi.useFakeTimers();
    websocketState.holdAgentRequests = true;
    const failureLogs: string[] = [];
    const results = Array.from({ length: 5 }, () =>
      execute(createContext({
        onLog: async (_stream, chunk) => {
          if (chunk.includes("request failed")) failureLogs.push(chunk);
        },
      })));

    for (
      let i = 0;
      i < 100 && websocketState.events.filter((event) => event === "send:agent").length < 5;
      i++
    ) {
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(websocketState.events.filter((event) => event === "send:agent")).toHaveLength(5);
    expect(websocketState.sockets).toHaveLength(5);

    // A gateway restart closes every run's socket with 1006 in the same turn.
    for (const socket of websocketState.sockets as Array<{
      emit: (event: string, ...args: unknown[]) => void;
    }>) {
      socket.emit("close", 1006, Buffer.alloc(0));
    }

    // Close-triggered failures are queued instead of all running at once.
    expect(failureLogs).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(GATEWAY_CLOSE_FAILURE_STAGGER_MS);
    expect(failureLogs).toHaveLength(1);

    for (let expected = 2; expected <= 5; expected++) {
      await vi.advanceTimersByTimeAsync(GATEWAY_CLOSE_FAILURE_STAGGER_MS);
      expect(failureLogs).toHaveLength(expected);
    }

    const settled = await Promise.all(results);
    expect(settled.every((result) => result.errorCode === "openclaw_gateway_request_failed")).toBe(true);
  });

  it("rejects queued closes before pending request deadlines can time out", async () => {
    vi.useFakeTimers();
    websocketState.holdAgentRequests = true;
    const results = Array.from({ length: 2 }, () => execute(createContext()));

    for (
      let i = 0;
      i < 100 && websocketState.events.filter((event) => event === "send:agent").length < 2;
      i++
    ) {
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(websocketState.events.filter((event) => event === "send:agent")).toHaveLength(2);

    // Close just before the 1000ms request deadline, while the failure is
    // still waiting for its stagger turn.
    await vi.advanceTimersByTimeAsync(998);
    for (const socket of websocketState.sockets as Array<{
      emit: (event: string, ...args: unknown[]) => void;
    }>) {
      socket.emit("close", 1006, Buffer.alloc(0));
    }

    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(GATEWAY_CLOSE_FAILURE_STAGGER_MS);
    }
    const settled = await Promise.all(results);
    expect(settled.map((result) => result.errorCode)).toEqual([
      "openclaw_gateway_request_failed",
      "openclaw_gateway_request_failed",
    ]);
    expect(settled.every((result) => result.timedOut === false)).toBe(true);
  });
});
