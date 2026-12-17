import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import type { DurablePrpControlPlane, PrpWireConnection } from "../vendor/paperclip-runner/index.js";
import { connectRunnerPrpIngress } from "./runner-prp-outbound.js";

const sockets = vi.hoisted(() => ({ create: null as (() => unknown) | null }));

vi.mock("ws", async (importOriginal) => {
  const actual = await importOriginal<typeof import("ws")>();
  return {
    ...actual,
    default: Object.assign(vi.fn(function () { return sockets.create!(); }), {
      CONNECTING: actual.default.CONNECTING,
      OPEN: actual.default.OPEN,
      CLOSING: actual.default.CLOSING,
      CLOSED: actual.default.CLOSED,
    }),
  };
});

class FakeSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  send = vi.fn();
  ping = vi.fn();
  terminate = vi.fn(() => {
    this.readyState = WebSocket.CLOSED;
    this.emit("close", 1006, Buffer.alloc(0));
  });
  close = vi.fn((code?: number) => {
    this.readyState = WebSocket.CLOSED;
    this.emit("close", code ?? 1000, Buffer.alloc(0));
  });
}

function openingSocket(socket = new FakeSocket()): FakeSocket {
  socket.readyState = WebSocket.CONNECTING;
  queueMicrotask(() => {
    if (socket.readyState !== WebSocket.CONNECTING) return;
    socket.readyState = WebSocket.OPEN;
    socket.emit("open");
  });
  return socket;
}

sockets.create = () => openingSocket();

describe("runner provider-ingress event-driven authentication wait", () => {
  it("wakes immediately on whenAuthenticated and cleans up the deadline timer", async () => {
    vi.useFakeTimers();
    const create = sockets.create;
    const socket = new FakeSocket();
    sockets.create = () => openingSocket(socket);
    let authenticated = false;
    let resolveAuth!: () => void;
    const whenAuthenticated = new Promise<void>((resolve) => {
      resolveAuth = resolve;
    });
    const endpoint = {
      kind: "authenticated_websocket" as const,
      websocketUrl: "wss://preview.invalid/api/runner/v1/connect/run-auth-event",
      secretHeaders: [],
      generation: "generation-auth-1",
      refresh: vi.fn(async () => endpoint),
      close: vi.fn(async () => undefined),
    };
    const handle = connectRunnerPrpIngress({
      authority: {
        attachWireConnection: vi.fn(() => ({
          isAuthenticated: () => authenticated,
          whenAuthenticated,
        })),
      } as unknown as DurablePrpControlPlane,
      endpoint,
      startupDeadlineMs: 5_000,
      livenessIntervalMs: 60_000,
      livenessTimeoutMs: 120_000,
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(1);
      authenticated = true;
      resolveAuth();
      await handle.ready;
      expect(Date.now()).toBe(vi.getMockedSystemTime()?.getTime() ?? Date.now());
      expect(vi.getTimerCount()).toBe(1);
    } finally {
      await handle.close();
      expect(vi.getTimerCount()).toBe(0);
      sockets.create = create;
      vi.useRealTimers();
    }
  });

  it("aborts whenAuthenticated when the socket closes first and stops retrying past the deadline", async () => {
    vi.useFakeTimers();
    const create = sockets.create;
    const created: FakeSocket[] = [];
    sockets.create = () => {
      const next = openingSocket(new FakeSocket());
      created.push(next);
      return next;
    };
    const endpoint = {
      kind: "authenticated_websocket" as const,
      websocketUrl: "wss://preview.invalid/api/runner/v1/connect/run-auth-close",
      secretHeaders: [],
      generation: "generation-auth-close",
      refresh: vi.fn(async () => endpoint),
      close: vi.fn(async () => undefined),
    };
    const handle = connectRunnerPrpIngress({
      authority: {
        attachWireConnection: vi.fn(() => ({
          isAuthenticated: () => false,
          whenAuthenticated: new Promise<void>(() => undefined),
        })),
      } as unknown as DurablePrpControlPlane,
      endpoint,
      startupDeadlineMs: 100,
      random: () => 0,
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(created).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(1);
      created[0]!.close(1006);
      await vi.advanceTimersByTimeAsync(250);
      await expect(handle.ready).rejects.toThrow("runner_ingress_auth_failed");
      await expect(handle.failure).rejects.toThrow("runner_ingress_auth_failed");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await handle.close();
      sockets.create = create;
      vi.useRealTimers();
    }
  });

  it("settles immediately when authority rejects auth via wire.close() on a half-open CLOSING socket", async () => {
    vi.useFakeTimers();
    const create = sockets.create;
    let opens = 0;
    let capturedWire: PrpWireConnection | null = null;
    const halfOpenSocket = new FakeSocket();
    halfOpenSocket.close = vi.fn(() => {
      halfOpenSocket.readyState = WebSocket.CLOSING;
    });
    sockets.create = () => {
      opens += 1;
      return openingSocket(opens === 1 ? halfOpenSocket : new FakeSocket());
    };
    const endpoint = {
      kind: "authenticated_websocket" as const,
      websocketUrl: "wss://preview.invalid/api/runner/v1/connect/run-auth-closing",
      secretHeaders: [],
      generation: "generation-auth-closing",
      refresh: vi.fn(async () => endpoint),
      close: vi.fn(async () => undefined),
    };
    const handle = connectRunnerPrpIngress({
      authority: {
        attachWireConnection: vi.fn((wire: PrpWireConnection) => {
          capturedWire = wire;
          if (opens === 1) {
            return {
              isAuthenticated: () => false,
              whenAuthenticated: new Promise<void>(() => undefined),
            };
          }
          return {
            isAuthenticated: () => true,
            whenAuthenticated: Promise.resolve(),
          };
        }),
      } as unknown as DurablePrpControlPlane,
      endpoint,
      startupDeadlineMs: 5_000,
      random: () => 0,
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(opens).toBe(1);
      expect(capturedWire).not.toBeNull();
      expect(vi.getTimerCount()).toBe(1);
      capturedWire!.close(1008);
      await vi.advanceTimersByTimeAsync(0);
      expect(halfOpenSocket.readyState).toBe(WebSocket.CLOSING);
      await vi.advanceTimersByTimeAsync(200);
      await handle.ready;
      expect(opens).toBe(2);
    } finally {
      await handle.close();
      sockets.create = create;
      vi.useRealTimers();
    }
  });

  it("times out an unresolved whenAuthenticated wait, closes with 1008, and cleans up timers", async () => {
    vi.useFakeTimers();
    const create = sockets.create;
    const socket = new FakeSocket();
    sockets.create = () => openingSocket(socket);
    const endpoint = {
      kind: "authenticated_websocket" as const,
      websocketUrl: "wss://preview.invalid/api/runner/v1/connect/run-auth-timeout",
      secretHeaders: [],
      generation: "generation-auth-timeout",
      refresh: vi.fn(async () => endpoint),
      close: vi.fn(async () => undefined),
    };
    const handle = connectRunnerPrpIngress({
      authority: {
        attachWireConnection: vi.fn(() => ({
          isAuthenticated: () => false,
          whenAuthenticated: new Promise<void>(() => undefined),
        })),
      } as unknown as DurablePrpControlPlane,
      endpoint,
      startupDeadlineMs: 200,
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(200);
      await expect(handle.ready).rejects.toThrow("runner_ingress_auth_failed");
      await expect(handle.failure).rejects.toThrow("runner_ingress_auth_failed");
      expect(socket.close).toHaveBeenCalledWith(1008);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await handle.close();
      sockets.create = create;
      vi.useRealTimers();
    }
  });

  it("cancels an in-flight whenAuthenticated wait on quiesce() and stops reconnect work", async () => {
    vi.useFakeTimers();
    const create = sockets.create;
    let opens = 0;
    const socket = new FakeSocket();
    sockets.create = () => {
      opens += 1;
      return openingSocket(socket);
    };
    const endpoint = {
      kind: "authenticated_websocket" as const,
      websocketUrl: "wss://preview.invalid/api/runner/v1/connect/run-auth-quiesce",
      secretHeaders: [],
      generation: "generation-auth-quiesce",
      refresh: vi.fn(async () => endpoint),
      close: vi.fn(async () => undefined),
    };
    const handle = connectRunnerPrpIngress({
      authority: {
        attachWireConnection: vi.fn(() => ({
          isAuthenticated: () => false,
          whenAuthenticated: new Promise<void>(() => undefined),
        })),
      } as unknown as DurablePrpControlPlane,
      endpoint,
      startupDeadlineMs: 5_000,
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(opens).toBe(1);
      expect(vi.getTimerCount()).toBe(1);
      handle.quiesce();
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(opens).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await handle.close();
      sockets.create = create;
      vi.useRealTimers();
    }
  });
});
