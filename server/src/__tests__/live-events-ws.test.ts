import { EventEmitter } from "node:events";
import http, { type IncomingMessage } from "node:http";
import { createRequire } from "node:module";
import type { Duplex } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { authorizeUpgrade, setupLiveEventsWebSocketServer } from "../realtime/live-events-ws.js";
import { ingestCompanyResyncSignal } from "../services/live-events.js";
import { logger } from "../middleware/logger.js";
import { idleWorkSnapshot, startTaskDrain, stopTaskDrain } from "../services/task-admission.js";
import { readIdleSleepSafety } from "../services/idle-sleep-safety.js";

const require = createRequire(import.meta.url);
const { WebSocket } = require("ws") as {
  WebSocket: new (url: string) => EventEmitter & {
    send(data: string): void;
    close(): void;
  };
};

vi.mock("../middleware/logger.js", () => ({
  logger: {
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

class FakeUpgradeSocket extends EventEmitter {
  destroyed = false;
  writable = true;
  writableEnded = false;
  writableDestroyed = false;
  endedChunks: string[] = [];
  destroyCalls = 0;

  end(chunk?: string) {
    if (chunk) this.endedChunks.push(chunk);
    this.writableEnded = true;
    this.writable = false;
    setImmediate(() => {
      if (this.destroyed) return;
      this.emit("finish");
      if (!this.destroyed) {
        this.emit("close");
      }
    });
    return this;
  }

  destroy() {
    this.destroyCalls += 1;
    this.destroyed = true;
    this.writable = false;
    this.writableDestroyed = true;
    this.emit("close");
    return this;
  }

  emitSocketError(err: Error) {
    this.writable = false;
    this.writableDestroyed = true;
    this.emit("error", err);
  }
}

function createUpgradeRequest(overrides: Partial<IncomingMessage> = {}) {
  return {
    url: "/api/companies/company-1/events/ws",
    headers: {},
    ...overrides,
  } as IncomingMessage;
}

async function flushPromises() {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

describe("setupLiveEventsWebSocketServer", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([false, true])("counts accepted upgrade authentication after disconnect (failure=%s)", async (fail) => {
    const server = new EventEmitter();
    const socket = new FakeUpgradeSocket();
    let finishAuth!: () => void;
    const pending = new Promise<void>(resolve => { finishAuth = resolve; });
    setupLiveEventsWebSocketServer(server as never, {} as never, {
      deploymentMode: "authenticated",
      resolveCloudActor: async () => {
        await pending;
        if (fail) throw new Error("fixture authentication write failed");
        return { userId: "fixture-user", companyIds: ["company-1"] };
      },
    });
    server.emit("upgrade", createUpgradeRequest(), socket as unknown as Duplex, Buffer.alloc(0));
    const hold = startTaskDrain({ purpose: "idle", ttlMs: 60_000 });
    const emptyDb = { transaction: async (run: (tx: unknown) => Promise<unknown>) =>
      run({ select: () => ({ from: () => ({ where: async () => [] }) }), execute: async () => [{ blocked: false }] }) };
    const report = () => readIdleSleepSafety(emptyDb as never,
      () => ({ ...hold, draining: true, activeRuns: 0, pendingWakes: 0 }), Date.now, hold.ownerId, async () => "none");
    try {
      socket.destroy();
      await flushPromises();
      expect(idleWorkSnapshot().active).toBe(1);
      expect((await report()).backgroundWork).toBe("unknown");
      finishAuth();
      await flushPromises();
      expect(idleWorkSnapshot().active).toBe(0);
      expect((await report()).backgroundWork).toBe("none");
      expect(socket.endedChunks).toEqual([]);
    } finally {
      finishAuth();
      await flushPromises();
      stopTaskDrain();
      server.emit("close");
    }
  });

  it("does not write a rejection response after the raw upgrade socket is already closed", async () => {
    const server = new EventEmitter();
    setupLiveEventsWebSocketServer(server as never, {} as never, { deploymentMode: "authenticated" });
    const socket = new FakeUpgradeSocket();

    server.emit("upgrade", createUpgradeRequest(), socket as unknown as Duplex, Buffer.alloc(0));
    socket.destroy();
    await flushPromises();

    expect(socket.endedChunks).toEqual([]);
    expect(socket.destroyCalls).toBe(1);
  });

  it("handles raw upgrade socket errors during async authorization", async () => {
    const server = new EventEmitter();
    let resolveSession: (value: null) => void = () => undefined;
    setupLiveEventsWebSocketServer(server as never, {} as never, {
      deploymentMode: "authenticated",
      resolveSessionFromHeaders: () =>
        new Promise((resolve) => {
          resolveSession = resolve;
        }),
    });
    const socket = new FakeUpgradeSocket();

    server.emit("upgrade", createUpgradeRequest(), socket as unknown as Duplex, Buffer.alloc(0));
    expect(() => socket.emitSocketError(new Error("write EPIPE"))).not.toThrow();
    resolveSession(null);
    await flushPromises();

    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error), path: "/api/companies/company-1/events/ws" }),
      "live websocket upgrade socket error",
    );
    expect(socket.endedChunks).toEqual([]);
    expect(socket.destroyed).toBe(true);
  });

  it("destroys and cleans up listeners after flushing a rejection response", async () => {
    const server = new EventEmitter();
    setupLiveEventsWebSocketServer(server as never, {} as never, { deploymentMode: "authenticated" });
    const socket = new FakeUpgradeSocket();

    server.emit("upgrade", createUpgradeRequest(), socket as unknown as Duplex, Buffer.alloc(0));
    await flushPromises();
    await flushPromises();

    expect(socket.endedChunks[0]).toContain("403 Forbidden");
    expect(socket.destroyed).toBe(true);
    expect(socket.listenerCount("error")).toBe(0);
    expect(socket.listenerCount("close")).toBe(0);
    expect(socket.listenerCount("finish")).toBe(0);
  });

  it.each([
    "/api/companies/company-1/events/ws?token=pk_agent_key",
    "/api/companies/company-1/events/ws?token=",
    "/api/companies/company-1/events/ws?other=1&token=pk_agent_key",
  ])("refuses a credential in the URL query string (%s)", async (url) => {
    const server = new EventEmitter();
    const select = vi.fn(() => {
      throw new Error("the agent key store must not be consulted");
    });
    const resolveCloudActor = vi.fn(async () => ({ userId: "cloud-user-1", companyIds: ["company-1"] }));
    setupLiveEventsWebSocketServer(server as never, { select } as never, {
      deploymentMode: "authenticated",
      resolveCloudActor,
    });
    const socket = new FakeUpgradeSocket();

    server.emit("upgrade", createUpgradeRequest({ url }), socket as unknown as Duplex, Buffer.alloc(0));
    await flushPromises();
    await flushPromises();

    expect(socket.endedChunks[0]).toContain("400 Bad Request");
    expect(select).not.toHaveBeenCalled();
    expect(resolveCloudActor).not.toHaveBeenCalled();
  });

  it("keeps a query-string credential out of upgrade socket error logs", async () => {
    const server = new EventEmitter();
    setupLiveEventsWebSocketServer(server as never, {} as never, { deploymentMode: "authenticated" });
    const socket = new FakeUpgradeSocket();

    server.emit("upgrade", createUpgradeRequest({ url: "/api/companies/company-1/events/ws?token=pk_secret_key" }), socket as unknown as Duplex, Buffer.alloc(0));
    socket.emitSocketError(new Error("read ECONNRESET"));
    await flushPromises();

    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ path: "/api/companies/company-1/events/ws" }),
      "live websocket upgrade socket error",
    );
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain("pk_secret_key");
  });

  it("authorizes a cloud-proxied browser for a company in its membership scope", async () => {
    const server = new EventEmitter();
    const resolveSessionFromHeaders = vi.fn(async () => null);
    const socket = new FakeUpgradeSocket();
    setupLiveEventsWebSocketServer(server as never, {} as never, {
      deploymentMode: "authenticated",
      resolveSessionFromHeaders,
      resolveCloudActor: async () => {
        // Stop before the ws handshake writes to the fake socket; the
        // assertion is that authorization passed without any rejection.
        socket.writable = false;
        return { userId: "cloud-user-1", companyIds: ["company-1", "company-2"] };
      },
    });

    server.emit("upgrade", createUpgradeRequest(), socket as unknown as Duplex, Buffer.alloc(0));
    await flushPromises();
    await flushPromises();

    expect(socket.endedChunks).toEqual([]);
    expect(resolveSessionFromHeaders).not.toHaveBeenCalled();
  });

  it("rejects a cloud actor for a company outside its membership scope", async () => {
    const server = new EventEmitter();
    const resolveSessionFromHeaders = vi.fn(async () => null);
    setupLiveEventsWebSocketServer(server as never, {} as never, {
      deploymentMode: "authenticated",
      resolveSessionFromHeaders,
      resolveCloudActor: async () => ({ userId: "cloud-user-1", companyIds: ["company-other"] }),
    });
    const socket = new FakeUpgradeSocket();

    server.emit("upgrade", createUpgradeRequest(), socket as unknown as Duplex, Buffer.alloc(0));
    await flushPromises();
    await flushPromises();

    expect(socket.endedChunks[0]).toContain("403 Forbidden");
    // A resolved cloud actor is authoritative; the session path must not run.
    expect(resolveSessionFromHeaders).not.toHaveBeenCalled();
  });

  it("falls through to session auth when no cloud actor resolves", async () => {
    const server = new EventEmitter();
    const resolveSessionFromHeaders = vi.fn(async () => null);
    setupLiveEventsWebSocketServer(server as never, {} as never, {
      deploymentMode: "authenticated",
      resolveSessionFromHeaders,
      resolveCloudActor: async () => null,
    });
    const socket = new FakeUpgradeSocket();

    server.emit("upgrade", createUpgradeRequest(), socket as unknown as Duplex, Buffer.alloc(0));
    await flushPromises();
    await flushPromises();

    expect(resolveSessionFromHeaders).toHaveBeenCalledTimes(1);
    expect(socket.endedChunks[0]).toContain("403 Forbidden");
  });

<<<<<<< HEAD
  it("rejects expired agent API keys and inactive/setup-held agents on WebSocket upgrade", async () => {
    const makeAgentUpgradeDb = (
      keyRow: Record<string, unknown> | null,
      agentRow: Record<string, unknown> | null,
    ) => {
      let selectCall = 0;
      const update = vi.fn(() => ({ set: () => ({ where: async () => [] }) }));
      const select = vi.fn(() => ({
        from: () => ({
          where: () => {
            selectCall += 1;
            const rows = selectCall === 1
              ? (keyRow ? [{ ...keyRow, agentRecord: agentRow }] : [])
              : (agentRow ? [agentRow] : []);
            return Object.assign(Promise.resolve(rows), {
              limit: async () => rows,
            });
          },
        }),
      }));
      return { db: { select, update }, update };
    };

    const req = createUpgradeRequest({
      headers: { authorization: "Bearer pcp_agent_live_token" },
    });

    const expired = makeAgentUpgradeDb(
      {
        id: "key-1",
        agentId: "agent-1",
        companyId: "company-1",
        responsibleUserId: "user-1",
        scopeConfig: null,
        expiresAt: new Date(Date.now() - 60_000),
        revokedAt: null,
      },
      { id: "agent-1", companyId: "company-1", status: "idle", lifecycleHolds: [] },
    );
    expect(
      await authorizeUpgrade(expired.db as never, req, "company-1", { deploymentMode: "authenticated" }),
    ).toBeNull();
    expect(expired.update).not.toHaveBeenCalled();

    const missingResponsibleUser = makeAgentUpgradeDb(
      {
        id: "key-1",
        agentId: "agent-1",
        companyId: "company-1",
        responsibleUserId: null,
        scopeConfig: null,
        expiresAt: new Date(Date.now() + 60_000),
        revokedAt: null,
      },
      { id: "agent-1", companyId: "company-1", status: "idle", lifecycleHolds: [] },
    );
    expect(
      await authorizeUpgrade(missingResponsibleUser.db as never, req, "company-1", { deploymentMode: "authenticated" }),
    ).toBeNull();
    expect(missingResponsibleUser.update).not.toHaveBeenCalled();

    for (const badAgent of [
      { id: "agent-1", companyId: "company-1", status: "terminated", lifecycleHolds: [] },
      { id: "agent-1", companyId: "company-1", status: "pending_approval", lifecycleHolds: [] },
      { id: "agent-1", companyId: "company-1", status: "idle", lifecycleHolds: ["setup"] },
      { id: "agent-1", companyId: "company-other", status: "idle", lifecycleHolds: [] },
      null,
    ]) {
      const inactive = makeAgentUpgradeDb(
        {
          id: "key-1",
          agentId: "agent-1",
          companyId: "company-1",
          responsibleUserId: "user-1",
          scopeConfig: null,
          expiresAt: new Date(Date.now() + 60_000),
          revokedAt: null,
        },
        badAgent,
      );
      expect(
        await authorizeUpgrade(inactive.db as never, req, "company-1", { deploymentMode: "authenticated" }),
      ).toBeNull();
      expect(inactive.update).not.toHaveBeenCalled();
    }

    const active = makeAgentUpgradeDb(
      {
        id: "key-1",
        agentId: "agent-1",
        companyId: "company-1",
        responsibleUserId: "user-1",
        scopeConfig: null,
        expiresAt: new Date(Date.now() + 60_000),
        revokedAt: null,
      },
      { id: "agent-1", companyId: "company-1", status: "idle", lifecycleHolds: [] },
    );
    const authorized = await authorizeUpgrade(active.db as never, req, "company-1", {
      deploymentMode: "authenticated",
    });
    expect(authorized).toMatchObject({
      companyId: "company-1",
      actorType: "agent",
      actorId: "agent-1",
      apiKeyId: "key-1",
    });
  });

  it("blocks Cross-Site WebSocket Hijacking on authenticated session-cookie upgrades", async () => {
    const makeSessionDb = () => {
      let call = 0;
      return {
        select: vi.fn(() => ({
          from: () => ({
            where: () => {
              call += 1;
              const rows = call % 2 === 1 ? [] : [{ companyId: "company-1" }];
              return Promise.resolve(rows);
            },
          }),
        })),
      };
    };
    const resolveSessionFromHeaders = vi.fn(async () => ({
      session: { id: "sess-1", userId: "user-1" },
      user: { id: "user-1", email: "user@example.com", name: "User" },
    }));

    const crossSite = await authorizeUpgrade(
      makeSessionDb() as never,
      createUpgradeRequest({
        headers: {
          host: "board.paperclip.example",
          origin: "https://evil.example",
          cookie: "paperclip.session_token=secret",
        },
      }),
      "company-1",
      { deploymentMode: "authenticated", resolveSessionFromHeaders },
    );
    expect(crossSite).toBeNull();

    const missingOrigin = await authorizeUpgrade(
      makeSessionDb() as never,
      createUpgradeRequest({
        headers: {
          host: "board.paperclip.example",
          cookie: "paperclip.session_token=secret",
        },
      }),
      "company-1",
      { deploymentMode: "authenticated", resolveSessionFromHeaders },
    );
    expect(missingOrigin).toBeNull();

    const sameOrigin = await authorizeUpgrade(
      makeSessionDb() as never,
      createUpgradeRequest({
        headers: {
          host: "board.paperclip.example",
          origin: "https://board.paperclip.example",
          cookie: "paperclip.session_token=secret",
        },
      }),
      "company-1",
      { deploymentMode: "authenticated", resolveSessionFromHeaders },
    );
    expect(sameOrigin).toMatchObject({
      companyId: "company-1",
      actorType: "board",
      actorId: "user-1",
    });

    const behindTrustedProxy = await authorizeUpgrade(
      makeSessionDb() as never,
      createUpgradeRequest({
        headers: {
          host: "127.0.0.1:3100",
          "x-forwarded-host": "proxy.paperclip.example",
          "x-forwarded-proto": "https",
          origin: "https://proxy.paperclip.example",
          cookie: "paperclip.session_token=secret",
        },
        socket: { remoteAddress: "127.0.0.1" } as never,
      }),
      "company-1",
      {
        deploymentMode: "authenticated",
        trustProxy: "loopback",
        resolveSessionFromHeaders,
      },
    );
    expect(behindTrustedProxy).toMatchObject({
      companyId: "company-1",
      actorType: "board",
      actorId: "user-1",
    });
  });

  it("delivers live.resync frames to a connected WebSocket client when ingestCompanyResyncSignal fires for its company", async () => {
    const httpServer = http.createServer();
    const wss = setupLiveEventsWebSocketServer(httpServer, {} as never, {
      deploymentMode: "local_trusted",
    });

    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const address = httpServer.address();
    if (!address || typeof address === "string") {
      throw new Error("expected ephemeral loopback port");
    }

    const client = new WebSocket(`ws://127.0.0.1:${address.port}/api/companies/company-1/events/ws`);
    const received: Array<Record<string, unknown>> = [];
    const nextMessage = (timeoutMs = 500) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => {
          client.off("message", onMessage);
          reject(new Error(`timed out waiting for WS message; received=${JSON.stringify(received)}`));
        }, timeoutMs);
        const onMessage = (raw: Buffer | string) => {
          clearTimeout(timer);
          const parsed = JSON.parse(raw.toString()) as Record<string, unknown>;
          received.push(parsed);
          resolve(parsed);
        };
        client.once("message", onMessage);
      });

    try {
      await new Promise<void>((resolve, reject) => {
        client.once("open", resolve);
        client.once("error", reject);
      });

      const subscribedPromise = nextMessage();
      client.send(JSON.stringify({ type: "live.interests", version: 1, revision: 1, runIds: [] }));
      expect(await subscribedPromise).toEqual({ type: "live.subscribed", version: 1, revision: 1 });

      const resyncPromise = nextMessage();
      // A resync signal for another company must not be delivered to this connection.
      ingestCompanyResyncSignal({ companyId: "company-other", reason: "peer_sequence_gap" });
      ingestCompanyResyncSignal({ companyId: "company-1", reason: "controller_change" });

      expect(await resyncPromise).toEqual({
        type: "live.resync",
        version: 1,
        revision: 1,
        reason: "controller_change",
      });
    } finally {
      client.close();
      wss.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });
});
