import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";
import {
  aiGatewayBridgeKeyMatches,
  getAiGatewayBridgeSession,
  handleAiGatewayBridgeClientFrame,
  hashAiGatewayBridgeKey,
  isAiGatewayBridgeOnline,
  registerAiGatewayBridgeSession,
  requestThroughAiGatewayBridge,
  unregisterAiGatewayBridgeSession,
} from "../services/ai-gateway-bridge.js";

const BRIDGE_ID = "8a1f6f2e-3c1a-4f5b-9d0e-2b7c4a6f8e10";
const CONNECTION_ID = "0f2f4b8a-9c3d-4e5f-8a1b-6c7d8e9f0a1b";

function fakeSocket(readyState = 1) {
  return {
    readyState,
    send: vi.fn(),
    close: vi.fn(),
  };
}

function fakeResponse() {
  const emitter = new EventEmitter();
  const res = emitter as EventEmitter & {
    headersSent: boolean;
    writeHead: ReturnType<typeof vi.fn>;
    write: ReturnType<typeof vi.fn>;
    end: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
  };
  res.headersSent = false;
  res.writeHead = vi.fn(() => {
    res.headersSent = true;
  });
  res.write = vi.fn();
  res.end = vi.fn();
  res.destroy = vi.fn();
  return res as unknown as ServerResponse & typeof res;
}

function sentFrames(socket: ReturnType<typeof fakeSocket>): any[] {
  return socket.send.mock.calls.map(([data]) => JSON.parse(String(data)));
}

describe("ai gateway bridge service", () => {
  it("hashes and compares bridge keys", () => {
    const hash = hashAiGatewayBridgeKey("pcb_secret");
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
    expect(aiGatewayBridgeKeyMatches(hash, "pcb_secret")).toBe(true);
    expect(aiGatewayBridgeKeyMatches(hash, "pcb_other")).toBe(false);
  });

  it("tracks bridge sessions per bridge id", () => {
    const socket = fakeSocket();
    const session = registerAiGatewayBridgeSession({
      bridgeId: BRIDGE_ID,
      connectionId: CONNECTION_ID,
      companyId: "company-1",
      keyHash: hashAiGatewayBridgeKey("pcb_secret"),
      protocol: "messages",
      socket,
    });
    expect(getAiGatewayBridgeSession(BRIDGE_ID)).toBe(session);
    expect(isAiGatewayBridgeOnline(BRIDGE_ID)).toBe(true);

    unregisterAiGatewayBridgeSession(BRIDGE_ID, socket);
    expect(getAiGatewayBridgeSession(BRIDGE_ID)).toBeNull();
    expect(isAiGatewayBridgeOnline(BRIDGE_ID)).toBe(false);
  });

  it("replaces a previous session and closes its socket", () => {
    const first = fakeSocket();
    registerAiGatewayBridgeSession({
      bridgeId: BRIDGE_ID,
      connectionId: CONNECTION_ID,
      companyId: "company-1",
      keyHash: hashAiGatewayBridgeKey("pcb_secret"),
      protocol: "chat",
      socket: first,
    });
    const second = fakeSocket();
    const session = registerAiGatewayBridgeSession({
      bridgeId: BRIDGE_ID,
      connectionId: CONNECTION_ID,
      companyId: "company-1",
      keyHash: hashAiGatewayBridgeKey("pcb_secret"),
      protocol: "chat",
      socket: second,
    });
    expect(first.close).toHaveBeenCalledWith(
      4000,
      "replaced by a newer gateway session",
    );
    expect(getAiGatewayBridgeSession(BRIDGE_ID)).toBe(session);
    unregisterAiGatewayBridgeSession(BRIDGE_ID, second);
  });

  it("returns 503 when the bridge is offline", () => {
    const res = fakeResponse();
    requestThroughAiGatewayBridge(
      {
        bridgeId: BRIDGE_ID,
        connectionId: CONNECTION_ID,
        companyId: "company-1",
        keyHash: hashAiGatewayBridgeKey("pcb_secret"),
        protocol: "messages",
        agent: null,
        models: [],
        socket: fakeSocket(3),
        pending: new Map(),
        connectedAt: Date.now(),
        lastClientFrameAt: Date.now(),
      },
      { method: "POST", path: "/v1/messages", headers: {}, body: Buffer.from("{}") },
      res,
    );
    expect(res.writeHead).toHaveBeenCalledWith(
      503,
      expect.objectContaining({ "content-type": expect.stringContaining("application/json") }),
    );
    expect(res.end).toHaveBeenCalledWith(
      expect.stringContaining("gateway_offline"),
    );
  });

  it("proxies a request and writes the streamed response", () => {
    const socket = fakeSocket();
    const session = registerAiGatewayBridgeSession({
      bridgeId: BRIDGE_ID,
      connectionId: CONNECTION_ID,
      companyId: "company-1",
      keyHash: hashAiGatewayBridgeKey("pcb_secret"),
      protocol: "messages",
      socket,
    });
    const res = fakeResponse();
    requestThroughAiGatewayBridge(
      session,
      {
        method: "POST",
        path: "/v1/messages",
        headers: { "content-type": "application/json" },
        body: Buffer.from('{"stream":true}'),
      },
      res,
    );

    const [frame] = sentFrames(socket);
    expect(frame).toMatchObject({
      type: "request",
      method: "POST",
      path: "/v1/messages",
      headers: { "content-type": "application/json" },
      body: Buffer.from('{"stream":true}').toString("base64"),
    });

    handleAiGatewayBridgeClientFrame(session, {
      type: "response-start",
      requestId: frame.requestId,
      status: 200,
      headers: {
        "content-type": "text/event-stream",
        "content-length": "999",
        "set-cookie": "secret",
      },
    });
    handleAiGatewayBridgeClientFrame(session, {
      type: "response-chunk",
      requestId: frame.requestId,
      data: Buffer.from("data: hello\n\n").toString("base64"),
    });
    handleAiGatewayBridgeClientFrame(session, {
      type: "response-end",
      requestId: frame.requestId,
    });

    expect(res.writeHead).toHaveBeenCalledWith(200, {
      "content-type": "text/event-stream",
    });
    expect(res.write).toHaveBeenCalledWith(Buffer.from("data: hello\n\n"));
    expect(res.end).toHaveBeenCalled();
    expect(session.pending.size).toBe(0);
    unregisterAiGatewayBridgeSession(BRIDGE_ID, socket);
  });
});
