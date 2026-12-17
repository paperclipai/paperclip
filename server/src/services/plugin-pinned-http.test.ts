import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  executePinnedHttpRequest,
  executePinnedHttpRequestWithFailover,
  PinnedConnectError,
  type ValidatedFetchTarget,
} from "./plugin-pinned-http.js";

function target(port: number, addresses: string[]): ValidatedFetchTarget {
  return {
    parsedUrl: new URL(`http://example.test:${port}/path?q=1`),
    resolvedAddresses: addresses,
    hostHeader: `example.test:${port}`,
    useTls: false,
  };
}

async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

describe("plugin pinned http", () => {
  let server: Server | undefined;

  afterEach(async () => {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  });

  it("sends the request to the pinned address with the original Host header", async () => {
    let seenHost: string | undefined;
    let seenPath: string | undefined;
    server = createServer((req, res) => {
      seenHost = req.headers.host;
      seenPath = req.url;
      res.end("ok");
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;

    const response = await executePinnedHttpRequest(target(port, ["127.0.0.1"]), "127.0.0.1", undefined, new AbortController().signal);

    expect(response.status).toBe(200);
    expect(response.body).toBe("ok");
    expect(seenPath).toBe("/path?q=1");
    expect(seenHost).toBe(`example.test:${port}`);
  });

  it("reports a refused connection as a connect error", async () => {
    const port = await closedPort();
    await expect(
      executePinnedHttpRequest(target(port, ["127.0.0.1"]), "127.0.0.1", undefined, new AbortController().signal),
    ).rejects.toBeInstanceOf(PinnedConnectError);
  });

  it("moves to the next resolved address when one cannot be connected", async () => {
    const attempt = vi.fn<typeof executePinnedHttpRequest>(async (_target, address) => {
      if (address === "203.0.113.1") throw new PinnedConnectError(address, new Error("connect timed out"));
      return { status: 200, statusText: "OK", headers: {}, body: address };
    });

    const response = await executePinnedHttpRequestWithFailover(
      target(443, ["203.0.113.1", "203.0.113.2"]),
      undefined,
      new AbortController().signal,
      { attempt, connectTimeoutMs: 1234 },
    );

    expect(response.body).toBe("203.0.113.2");
    expect(attempt.mock.calls.map((call) => [call[1], call[4]])).toEqual([
      ["203.0.113.1", 1234],
      ["203.0.113.2", undefined],
    ]);
  });

  it("does not retry another address once the request reached a server", async () => {
    const attempt = vi.fn(async () => {
      throw new Error("socket hang up");
    });

    await expect(
      executePinnedHttpRequestWithFailover(
        target(443, ["203.0.113.1", "203.0.113.2"]),
        undefined,
        new AbortController().signal,
        { attempt },
      ),
    ).rejects.toThrow("socket hang up");
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it("surfaces the last connect error when every address fails", async () => {
    const attempt = vi.fn(async (_target: ValidatedFetchTarget, address: string) => {
      throw new PinnedConnectError(address, new Error(`refused ${address}`));
    });

    await expect(
      executePinnedHttpRequestWithFailover(
        target(443, ["203.0.113.1", "203.0.113.2"]),
        undefined,
        new AbortController().signal,
        { attempt },
      ),
    ).rejects.toThrow("refused 203.0.113.2");
    expect(attempt).toHaveBeenCalledTimes(2);
  });

  it.skipIf(process.platform !== "linux")("falls back for real when the first address refuses the connection", async () => {
    server = createServer((_req, res) => res.end("second"));
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;

    // 127.0.0.2 is loopback on Linux but nothing listens there on this port.
    const response = await executePinnedHttpRequestWithFailover(
      target(port, ["127.0.0.2", "127.0.0.1"]),
      undefined,
      new AbortController().signal,
    );

    expect(response.body).toBe("second");
  });
});
