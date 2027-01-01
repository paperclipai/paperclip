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

  it("closes every socket and emits close only after requests on all listeners end", async () => {
    const primary: Array<() => void> = [];
    const extra: Array<() => void> = [];
    const server = start((req, res) => {
      const owner = (req.socket as unknown as { _server: unknown })._server;
      (owner === server ? primary : extra).push(() => res.end("late"));
    });
    await listenWithParallelAccept(server, { port: 0, host: "127.0.0.1", listeners: 8 });
    const { port } = server.address() as AddressInfo;
    const responses = Array.from({ length: 16 }, () => request(port));
    await vi.waitFor(() => expect(primary.length + extra.length).toBe(16));
    expect(extra.length).toBeGreaterThan(0);
    const onClose = vi.fn();
    server.on("close", onClose);
    const closing = new Promise<void>((resolve) => server.close(() => resolve()));
    await expect(request(port)).rejects.toMatchObject({ code: "ECONNREFUSED" });
    primary.forEach((finish) => finish());
    await vi.waitFor(async () => {
      expect(await new Promise((resolve) => server.getConnections((_error, count) => resolve(count)))).toBe(0);
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(onClose).not.toHaveBeenCalled();
    extra.forEach((finish) => finish());
    expect(await Promise.all(responses)).toEqual(Array.from({ length: 16 }, () => "late"));
    server.closeIdleConnections();
    await closing;
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("refuses a port that a plain listener uses", async () => {
    const first = start((_req, res) => { res.end(); });
    await listenWithParallelAccept(first, { port: 0, host: "127.0.0.1", listeners: 1 });
    const { port } = first.address() as AddressInfo;
    await expect(listenWithParallelAccept(start(() => {}), { port, host: "127.0.0.1", listeners: 8 }))
      .rejects.toMatchObject({ code: "EADDRINUSE" });
  });
});
