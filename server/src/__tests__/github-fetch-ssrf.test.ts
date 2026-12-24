import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ghFetch, readBoundedResponseBuffer, readBoundedResponseText } from "../services/github-fetch.js";
import * as remoteHttpFetch from "../services/remote-http-fetch.js";

describe("ghFetch SSRF and bounded response guard", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("rejects non-HTTPS and embedded-credential URLs before attempting any connection", async () => {
    await expect(ghFetch("http://github.com/paperclipai/paperclip")).rejects.toThrow(/must use HTTPS/i);
    await expect(ghFetch("https://user:pass@github.com/paperclipai/paperclip")).rejects.toThrow(/embedded credentials/i);
  });

  it("blocks loopback, IPv4-mapped IPv6, and metadata targets without connecting to the socket", async () => {
    let connections = 0;
    const server = http.createServer((_req, res) => {
      connections += 1;
      res.end("secret");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      await expect(ghFetch(`https://127.0.0.1:${port}/api/v3`)).rejects.toThrow(/private|loopback|not allowed|blocked/i);
      await expect(ghFetch("https://169.254.169.254/latest/meta-data/")).rejects.toThrow(/private|loopback|not allowed|blocked/i);
      await expect(ghFetch("https://[::ffff:127.0.0.1]/secret")).rejects.toThrow(/private|loopback|not allowed|blocked/i);
      expect(connections).toBe(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("rejects oversized content-length and streamed responses while cancelling body streams", async () => {
    let cancelled = false;
    const oversizedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(64));
      },
      cancel() {
        cancelled = true;
      },
    });
    const declaredResp = new Response(oversizedStream, {
      headers: { "content-length": "1024" },
    });
    await expect(readBoundedResponseBuffer(declaredResp, 100)).rejects.toThrow(/exceeds maximum allowed size/i);
    expect(cancelled).toBe(true);

    let streamCancelled = false;
    let chunksSent = 0;
    const chunkedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksSent += 1;
        controller.enqueue(new Uint8Array(60));
        if (chunksSent >= 5) controller.close();
      },
      cancel() {
        streamCancelled = true;
      },
    });
    const streamedResp = new Response(chunkedStream);
    await expect(readBoundedResponseBuffer(streamedResp, 100)).rejects.toThrow(/exceeds maximum allowed size/i);
    expect(streamCancelled).toBe(true);
  });

  it("re-validates redirects, cancels discarded redirect bodies, enforces max hops, and attaches a deadline signal", async () => {
    let redirectBodyCancelled = false;
    const redirectStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(16));
      },
      cancel() {
        redirectBodyCancelled = true;
      },
    });
    const spy = vi.spyOn(remoteHttpFetch, "guardedRemoteHttpFetch").mockImplementationOnce(async (_url, init) => {
      expect(init.signal).toBeInstanceOf(AbortSignal);
      return new Response(redirectStream, {
        status: 302,
        headers: { location: "http://127.0.0.1/internal" },
      });
    });
    await expect(ghFetch("https://github.com/paperclipai/paperclip")).rejects.toThrow(/must use HTTPS/i);
    expect(redirectBodyCancelled).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);

    spy.mockReset();
    spy.mockImplementation(async () => new Response(null, {
      status: 302,
      headers: { location: "https://github.com/paperclipai/paperclip/next" },
    }));
    await expect(ghFetch("https://github.com/paperclipai/paperclip")).rejects.toThrow(/Too many redirects/i);
    expect(spy).toHaveBeenCalledTimes(4);

    spy.mockReset();
    spy
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: "https://other.example.com/archive" },
        }),
      )
      .mockResolvedValueOnce(new Response(Buffer.from([0xef, 0xbb, 0xbf, ...Buffer.from("---\nname: ok\n---\n")]), { status: 200 }));
    const finalResp = await ghFetch("https://api.github.com/repos/paperclipai/paperclip", {
      headers: { Authorization: "Bearer ghp_secret", "X-Custom": "keep" },
    });
    const secondHeaders = new Headers(spy.mock.calls[1]?.[1]?.headers);
    expect(secondHeaders.get("authorization")).toBeNull();
    expect(secondHeaders.get("x-custom")).toBe("keep");
    expect(await readBoundedResponseText(finalResp)).toBe("---\nname: ok\n---\n");
  });
});
