import { createServer, get, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_HTTP_LISTENERS, httpListenerCount, listenWithParallelAccept } from "./parallel-listeners.js";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
    if (!server.listening) return resolve();
    server.closeAllConnections();
    server.close(() => resolve());
  })));
});

function start(handler: Parameters<typeof createServer>[1]) {
  const server = createServer(handler as never);
  servers.push(server);
  return server;
}

function request(port: number) {
  return new Promise<string>((resolve, reject) => {
    get({ port, host: "127.0.0.1", agent: false }, (res) => {
      let body = "";
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => resolve(body));
    }).on("error", reject);
  });
}

describe("httpListenerCount", () => {
  it("uses several listeners on Linux only and honors the setting", () => {
    expect(httpListenerCount({}, "linux")).toBe(DEFAULT_HTTP_LISTENERS);
    expect(httpListenerCount({}, "darwin")).toBe(1);
    expect(httpListenerCount({ PAPERCLIP_HTTP_LISTENERS: "1" }, "linux")).toBe(1);
    expect(httpListenerCount({ PAPERCLIP_HTTP_LISTENERS: "1000" }, "linux")).toBe(64);
    expect(httpListenerCount({ PAPERCLIP_HTTP_LISTENERS: "no" }, "linux")).toBe(DEFAULT_HTTP_LISTENERS);
  });
});

describe.runIf(process.platform === "linux")("listenWithParallelAccept", () => {
  it("accepts more than one connection per event loop turn", async () => {
    let turn = 0;
    const accepted = new Map<number, number>();
    const server = start((_req, res) => { res.end("ok"); });
    server.on("connection", () => accepted.set(turn, (accepted.get(turn) ?? 0) + 1));
    await listenWithParallelAccept(server, { port: 0, host: "127.0.0.1", listeners: 8 });
    const { port } = server.address() as AddressInfo;
    let counting = true;
    const count = () => {
      turn += 1;
      const until = performance.now() + 5;
      while (performance.now() < until);
      if (counting) setImmediate(count);
    };
    count();
    const bodies = await Promise.all(Array.from({ length: 80 }, () => request(port)));
    counting = false;
    expect(bodies.every((body) => body === "ok")).toBe(true);
    expect([...accepted.values()].reduce((sum, value) => sum + value, 0)).toBe(80);
    expect(Math.max(...accepted.values())).toBeGreaterThan(1);
  });

  it("closes every socket and waits for open requests", async () => {
    const pending: Array<() => void> = [];
    const server = start((_req, res) => { pending.push(() => res.end("late")); });
    await listenWithParallelAccept(server, { port: 0, host: "127.0.0.1", listeners: 8 });
    const { port } = server.address() as AddressInfo;
    const responses = Array.from({ length: 16 }, () => request(port));
    await vi.waitFor(() => expect(pending).toHaveLength(16));
    let closed = false;
    const closing = new Promise<void>((resolve) => server.close(() => { closed = true; resolve(); }));
    await expect(request(port)).rejects.toMatchObject({ code: "ECONNREFUSED" });
    expect(closed).toBe(false);
    pending.forEach((finish) => finish());
    expect(await Promise.all(responses)).toEqual(Array.from({ length: 16 }, () => "late"));
    server.closeIdleConnections();
    await closing;
  });

  it("refuses a port that a plain listener uses", async () => {
    const first = start((_req, res) => { res.end(); });
    await listenWithParallelAccept(first, { port: 0, host: "127.0.0.1", listeners: 1 });
    const { port } = first.address() as AddressInfo;
    await expect(listenWithParallelAccept(start(() => {}), { port, host: "127.0.0.1", listeners: 8 }))
      .rejects.toMatchObject({ code: "EADDRINUSE" });
  });
});
