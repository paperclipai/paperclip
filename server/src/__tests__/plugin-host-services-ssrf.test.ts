import { createServer } from "node:http";
import { connect as netConnect, type AddressInfo, type Socket } from "node:net";
import { describe, expect, it, vi } from "vitest";
import type { PluginEventBus } from "../services/plugin-event-bus.js";
import { buildHostServices } from "../services/plugin-host-services.js";

function createEventBusStub(): PluginEventBus {
  return {
    emit: vi.fn(),
    subscribe: vi.fn(),
    forPlugin: vi.fn(() => ({
      subscribe: vi.fn(),
      unsubscribeAll: vi.fn(),
    })),
  } as unknown as PluginEventBus;
}

describe("plugin host services http.fetch SSRF protection", () => {
  it.each([
    "http://0.0.0.1/",
    "http://100.64.0.1/",
    "http://[::ffff:169.254.169.254]/",
    "http://169.254.169.254/latest/meta-data/",
    "http://[64:ff9b::a9fe:a9fe]/",
    "http://127.0.0.1:8080/internal",
    "http://localhost:3100/api/health",
  ])("blocks literal private, reserved, CGNAT, and metadata target %s before connecting", async (targetUrl) => {
    const unpinnedFetch = vi.fn(async () => new Response("leaked", { status: 200 }));
    const services = buildHostServices(
      {} as never,
      "plugin-ssrf-test",
      "ssrf-test",
      createEventBusStub(),
      undefined,
      {
        httpFetchGuard: {
          unpinnedFetch: unpinnedFetch as unknown as typeof fetch,
        },
      } as never,
    );

    await expect(services.http.fetch({ url: targetUrl })).rejects.toThrow(
      /private or reserved/i,
    );
    expect(unpinnedFetch).not.toHaveBeenCalled();
  });

  it.each([
    ["0.0.0.1", [{ address: "0.0.0.1", family: 4 }]],
    ["100.64.0.1", [{ address: "100.64.0.1", family: 4 }]],
    ["169.254.169.254", [{ address: "169.254.169.254", family: 4 }]],
    ["::ffff:a9fe:a9fe", [{ address: "::ffff:a9fe:a9fe", family: 6 }]],
    [
      "mixed public and metadata DNS answers",
      [
        { address: "93.184.216.34", family: 4 },
        { address: "169.254.169.254", family: 4 },
      ],
    ],
  ])("blocks DNS-resolved %s before opening a socket", async (_label, answers) => {
    const socketFactory = vi.fn();
    const services = buildHostServices(
      {} as never,
      "plugin-ssrf-test",
      "ssrf-test",
      createEventBusStub(),
      undefined,
      {
        httpFetchGuard: {
          lookup: async () => answers,
          socketFactory: socketFactory as never,
        },
      } as never,
    );

    await expect(
      services.http.fetch({ url: "https://rebind.example/secret" }),
    ).rejects.toThrow(/private or reserved/i);
    expect(socketFactory).not.toHaveBeenCalled();
  });

  it("rejects non-http(s) schemes and allows approved public literal endpoints without following redirects", async () => {
    const unpinnedFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(init?.redirect).toBe("manual");
      return new Response('{"ok":true}', {
        status: 200,
        statusText: "OK",
        headers: { "content-type": "application/json" },
      });
    });
    const services = buildHostServices(
      {} as never,
      "plugin-ssrf-test",
      "ssrf-test",
      createEventBusStub(),
      undefined,
      {
        httpFetchGuard: {
          unpinnedFetch: unpinnedFetch as unknown as typeof fetch,
        },
      } as never,
    );

    await expect(services.http.fetch({ url: "file:///etc/passwd" })).rejects.toThrow(
      /http: and https:/i,
    );

    const res = await services.http.fetch({
      url: "https://93.184.216.34/v1/ping",
      init: { method: "POST", body: "hello" },
    });
    expect(res).toEqual({
      status: 200,
      statusText: "OK",
      headers: expect.objectContaining({ "content-type": "application/json" }),
      body: '{"ok":true}',
    });
    expect(unpinnedFetch).toHaveBeenCalledOnce();
  });

  it("aborts and destroys the upstream socket immediately when compressed body decoding fails", async () => {
    let trickleTimer: ReturnType<typeof setInterval> | undefined;
    let resolveServerSocketClosed!: () => void;
    const serverSocketClosed = new Promise<void>((resolve) => {
      resolveServerSocketClosed = resolve;
    });
    const serverSockets = new Set<Socket>();

    const server = createServer((req, res) => {
      serverSockets.add(req.socket);
      req.socket.once("close", () => {
        if (trickleTimer) clearInterval(trickleTimer);
        resolveServerSocketClosed();
      });
      res.writeHead(200, {
        "Content-Type": "text/plain",
        "Content-Encoding": "gzip",
      });
      res.write(Buffer.from("corrupt-gzip-stream"));
      trickleTimer = setInterval(() => {
        if (!res.destroyed) {
          res.write(Buffer.from("still-open"));
        }
      }, 20);
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;

    let clientSocket: Socket | undefined;
    try {
      const services = buildHostServices(
        {} as never,
        "plugin-ssrf-test",
        "ssrf-test",
        createEventBusStub(),
        undefined,
        {
          httpFetchGuard: {
            lookup: async () => [{ address: "93.184.216.34", family: 4 }],
            socketFactory: () => {
              const sock = netConnect({ host: "127.0.0.1", port });
              Object.defineProperty(sock, "remoteAddress", {
                configurable: true,
                get: () => "93.184.216.34",
              });
              clientSocket = sock;
              return sock;
            },
          },
        } as never,
      );

      await expect(
        services.http.fetch({ url: "http://compressed.example/stream" }),
      ).rejects.toThrow();

      await Promise.race([
        serverSocketClosed,
        new Promise<never>((_resolve, reject) =>
          setTimeout(() => reject(new Error("Upstream socket remained open after decode failure")), 1_000),
        ),
      ]);
      expect(clientSocket?.destroyed).toBe(true);
    } finally {
      if (trickleTimer) clearInterval(trickleTimer);
      for (const sock of serverSockets) sock.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("destroys the upstream socket immediately after returning a chunked 205 null-body response", async () => {
    let trickleTimer: ReturnType<typeof setInterval> | undefined;
    let resolveServerSocketClosed!: () => void;
    const serverSocketClosed = new Promise<void>((resolve) => {
      resolveServerSocketClosed = resolve;
    });
    const serverSockets = new Set<Socket>();

    const server = createServer((req, res) => {
      serverSockets.add(req.socket);
      req.socket.once("close", () => {
        if (trickleTimer) clearInterval(trickleTimer);
        resolveServerSocketClosed();
      });
      res.writeHead(205, { "Transfer-Encoding": "chunked" });
      res.write(Buffer.from("still-streaming"));
      trickleTimer = setInterval(() => {
        if (!res.destroyed) {
          res.write(Buffer.from("still-streaming"));
        }
      }, 20);
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;

    let clientSocket: Socket | undefined;
    try {
      const services = buildHostServices(
        {} as never,
        "plugin-ssrf-test",
        "ssrf-test",
        createEventBusStub(),
        undefined,
        {
          httpFetchGuard: {
            lookup: async () => [{ address: "93.184.216.34", family: 4 }],
            socketFactory: () => {
              const sock = netConnect({ host: "127.0.0.1", port });
              Object.defineProperty(sock, "remoteAddress", {
                configurable: true,
                get: () => "93.184.216.34",
              });
              clientSocket = sock;
              return sock;
            },
          },
        } as never,
      );

      const res = await services.http.fetch({ url: "http://nullbody.example/reset" });
      expect(res.status).toBe(205);
      expect(res.body).toBe("");

      await Promise.race([
        serverSocketClosed,
        new Promise<never>((_resolve, reject) =>
          setTimeout(() => reject(new Error("Upstream socket remained open after 205 response")), 1_000),
        ),
      ]);
      expect(clientSocket?.destroyed).toBe(true);
    } finally {
      if (trickleTimer) clearInterval(trickleTimer);
      for (const sock of serverSockets) sock.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("returns binary response bytes intact without a lossy text copy", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe]);
    const unpinnedFetch = vi.fn(async () => new Response(png, {
      status: 200,
      headers: { "content-type": "image/png" },
    }));
    const services = buildHostServices(
      {} as never,
      "plugin-http-binary-test",
      "http-binary-test",
      createEventBusStub(),
      undefined,
      {
        pluginWorkerManager: {
          getWorker: vi.fn(() => ({ supportedMethods: ["httpFetchBodyBase64"] })),
        } as never,
        httpFetchGuard: {
          unpinnedFetch: unpinnedFetch as unknown as typeof fetch,
        },
      } as never,
    );

    const res = await services.http.fetch({ url: "https://93.184.216.34/image.png" });
    expect(res.status).toBe(200);
    expect(res.bodyBase64).toBe(png.toString("base64"));
    expect(Buffer.from(res.bodyBase64!, "base64").equals(png)).toBe(true);
    expect(res.body).toBe("");
  });

  it("keeps the lossy text body for workers that do not advertise bodyBase64", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe]);
    const unpinnedFetch = vi.fn(async () => new Response(png, {
      status: 200,
      headers: { "content-type": "image/png" },
    }));
    const services = buildHostServices(
      {} as never,
      "plugin-http-legacy-binary-test",
      "http-binary-legacy-test",
      createEventBusStub(),
      undefined,
      {
        pluginWorkerManager: {
          getWorker: vi.fn(() => ({ supportedMethods: [] })),
        } as never,
        httpFetchGuard: {
          unpinnedFetch: unpinnedFetch as unknown as typeof fetch,
        },
      } as never,
    );

    const res = await services.http.fetch({ url: "https://93.184.216.34/image.png" });
    expect(res.status).toBe(200);
    expect(res.bodyBase64).toBeUndefined();
    expect(res.body).toBe(png.toString("utf8"));
  });
});
