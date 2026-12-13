import { generateKeyPairSync, verify, type KeyObject } from "node:crypto";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import { createPromptContextFixture } from "@paperclipai/adapter-utils/test-fixtures/prompt-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type ConnectParams = {
  auth?: { token?: string; deviceToken?: string };
  client: { id: string; mode: string; platform: string; deviceFamily?: string };
  role: string;
  scopes: string[];
  device?: { id: string; publicKey: string; signature: string; signedAt: number; nonce: string };
};

const websocketState = vi.hoisted(() => ({
  connectionAttempts: 0,
  failConnectAttempts: 0,
  failAgentRequests: 0,
  events: [] as string[],
  messages: [] as string[],
  connectParams: [] as ConnectParams[],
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
      if (request.method === "connect") websocketState.connectParams.push(JSON.parse(payload).params);
      websocketState.events.push(`send:${request.method}`);
      if (request.method === "agent" && websocketState.failAgentRequests > 0) {
        websocketState.failAgentRequests--;
        queueMicrotask(() => {
          this.emit("close", 1006, Buffer.from("ECONNRESET"));
        });
        return;
      }
      const responsePayload = request.method === "connect"
        ? { protocol: 3 }
        : { status: "ok", runId: "remote-run-1", summary: "done" };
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

import { execute } from "./execute.js";
import { testEnvironment } from "./test.js";

function expectConnectSignature(publicKey: KeyObject, auth: ConnectParams["auth"]) {
  expect(websocketState.connectParams).toHaveLength(1);
  const { client, role, scopes, device, auth: sentAuth } = websocketState.connectParams[0]!;
  expect(sentAuth).toEqual(auth);
  expect(device).toBeDefined();
  if (!device) throw new Error("Missing device proof in connect");
  expect(device.nonce).toBe("test-nonce");
  expect(device.publicKey).toBe(publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64url"));
  const signedToken = auth?.token ?? auth?.deviceToken ?? "";
  const payload = [
    "v3", device.id, client.id, client.mode, role, scopes.join(","), device.signedAt,
    signedToken, device.nonce, client.platform, client.deviceFamily ?? "",
  ].join("|");
  expect(verify(null, Buffer.from(payload), publicKey, Buffer.from(device.signature, "base64url"))).toBe(true);
}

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
    websocketState.events = [];
    websocketState.messages = [];
    websocketState.connectParams = [];
    websocketState.assistantChunks = [];
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    { deviceToken: "paired-token" },
    { token: "shared-token", deviceToken: "paired-token" },
  ])("signs the presented credential in the run handshake (%j)", async (auth) => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const ctx = createContext();
    Object.assign(ctx.config, {
      disableDeviceAuth: false,
      devicePrivateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }),
      deviceToken: auth.deviceToken,
      authToken: auth.token,
      scopes: ["operator.write"],
    });

    expect((await execute(ctx)).exitCode).toBe(0);
    expectConnectSignature(publicKey, auth);
  });

  it.each([
    { deviceToken: "paired-token" },
    { token: "shared-token", deviceToken: "paired-token" },
  ])("signs the presented credential in the connection test (%j)", async (auth) => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const result = await testEnvironment({
      companyId: "company-1",
      adapterType: "openclaw_gateway",
      config: {
        url: "ws://127.0.0.1:18789",
        devicePrivateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }),
        deviceToken: auth.deviceToken,
        authToken: auth.token,
        scopes: ["operator.write"],
      },
    });

    expectConnectSignature(publicKey, auth);
    expect(result.status).toBe("pass");
    expect(result.checks.map((check) => check.code)).toContain("openclaw_gateway_probe_ok");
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
  });
});
