import { describe, expect, it } from "vitest";
import { HttpError } from "../../../errors.js";
import { isExpectedMcpConnectionFailure } from "../../mcp-connection-failure.js";
import { readMcpModernErrorResponse } from "../../mcp-http.js";
import { createGenericMcpProbe } from "./probe-mcp.js";

const ENDPOINT = "https://8.8.8.8/mcp";

type RemoteAnswer = (request: { method: string; version: string | null }) => Response;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function probeAgainst(answer: RemoteAnswer) {
  const seen: string[] = [];
  const probe = createGenericMcpProbe({
    assertRemoteEndpointAllowed: async (config) => String(config.url),
    requestRemoteHttpEndpoint: async (_url, init) => {
      const body = JSON.parse(String(init.body ?? "{}")) as { method?: string };
      const method = body.method ?? "";
      seen.push(method);
      return answer({ method, version: new Headers(init.headers).get("mcp-protocol-version") });
    },
    discoverOAuthEndpoints: async () => null,
    // A short deadline keeps the slow-body test under the real-clock budget.
    errorBodyTimeoutMs: 100,
  });
  return { seen, run: () => probe("company-1", { link: ENDPOINT }) };
}

async function failureOf(run: () => Promise<unknown>): Promise<HttpError> {
  const error = await run().then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(HttpError);
  return error as HttpError;
}

const notAnMcpRequest = () => jsonResponse({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Bad Request" } }, 400);

describe("custom MCP probe of a URL that answers HTTP 400", () => {
  it("reports a URL that rejects both initialize and tools/list with 400 as an invalid MCP endpoint", async () => {
    // A legacy server that refuses the handshake and then wants a session it
    // never issued, such as a stateful server that already has one client.
    const { seen, run } = probeAgainst(({ method }) =>
      method === "server/discover" ? jsonResponse({ error: "unknown method" }, 404) : notAnMcpRequest());

    const error = await failureOf(run);

    expect(seen).toEqual(["server/discover", "initialize", "tools/list"]);
    expect(error.status).toBe(422);
    expect(error.message).toContain("did not return a valid MCP response (HTTP 400)");
    expect(error.details).toMatchObject({ code: "mcp_endpoint_invalid" });
    expect(error.message).not.toContain("Bad Request");
  });

  it("reports a modern server that rejects tools/list with a plain 400 as an invalid MCP endpoint", async () => {
    const { run } = probeAgainst(({ method }) =>
      method === "server/discover"
        ? jsonResponse({ jsonrpc: "2.0", id: "paperclip-mcp-probe-discover", result: { supportedVersions: ["2026-07-28"] } })
        : notAnMcpRequest());

    const error = await failureOf(run);

    expect(error.status).toBe(422);
    expect(error.details).toMatchObject({ code: "mcp_endpoint_invalid" });
  });

  it("reports a legacy server whose handshake fails and whose tools/list answers 400 as an invalid MCP endpoint", async () => {
    const { run } = probeAgainst(({ method }) => {
      if (method === "server/discover") return jsonResponse({ error: "unknown method" }, 404);
      if (method === "initialize") {
        return jsonResponse({ jsonrpc: "2.0", id: "paperclip-mcp-probe-init", error: { code: -32603, message: "init failed" } });
      }
      return notAnMcpRequest();
    });

    const error = await failureOf(run);

    expect(error.status).toBe(422);
    expect(error.details).toMatchObject({ code: "mcp_endpoint_invalid" });
  });

  it("keeps a 400 that carries a modern MCP protocol error reportable, because Paperclip's request was wrong", async () => {
    const { run } = probeAgainst(({ method }) =>
      method === "server/discover"
        ? jsonResponse({ jsonrpc: "2.0", id: "paperclip-mcp-probe-discover", result: { supportedVersions: ["2026-07-28"] } })
        : jsonResponse({ jsonrpc: "2.0", id: "paperclip-catalog-refresh", error: { code: -32020, message: "Header mismatch" } }, 400));

    const error = await failureOf(run);

    expect(error.status).toBe(502);
    expect(error.message).toBe("Remote app returned HTTP 400");
    expect(isExpectedMcpConnectionFailure(error)).toBe(false);
  });

  it("stops reading a 400 body that trickles in and still answers within the deadline", async () => {
    let cancelled = false;
    let chunks = 0;
    let timer: ReturnType<typeof setInterval> | undefined;
    const trickle = () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        // A small chunk every 50 ms keeps an idle timeout from ever firing.
        timer = setInterval(() => {
          chunks += 1;
          controller.enqueue(new TextEncoder().encode(" "));
        }, 50);
      },
      cancel() {
        cancelled = true;
        clearInterval(timer);
      },
    }), { status: 400, headers: { "content-type": "application/json" } });
    const { run } = probeAgainst(({ method }) =>
      method === "server/discover"
        ? jsonResponse({ jsonrpc: "2.0", id: "paperclip-mcp-probe-discover", result: { supportedVersions: ["2026-07-28"] } })
        : trickle());

    const started = Date.now();
    const error = await failureOf(run);

    expect(Date.now() - started).toBeLessThan(1_000);
    expect(error.status).toBe(422);
    expect(error.details).toMatchObject({ code: "mcp_endpoint_invalid" });
    expect(cancelled).toBe(true);
    const chunksAtCancel = chunks;
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(chunks).toBe(chunksAtCancel);
  });

  it("cancels the error body at its deadline and when the body is larger than the read limit", async () => {
    const cancelledBy: string[] = [];
    const endless = (label: string, everyMs: number, chunk: string) => {
      let timer: ReturnType<typeof setInterval> | undefined;
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          timer = setInterval(() => controller.enqueue(new TextEncoder().encode(chunk)), everyMs);
        },
        cancel() {
          cancelledBy.push(label);
          clearInterval(timer);
        },
      }), { status: 400 });
    };

    await expect(readMcpModernErrorResponse(endless("deadline", 10, " "), { timeoutMs: 100 })).resolves.toBeNull();
    await expect(readMcpModernErrorResponse(endless("size", 1, "x".repeat(1024)), { timeoutMs: 5_000, maxBytes: 4096 })).resolves.toBeNull();
    await expect(readMcpModernErrorResponse(jsonResponse({ jsonrpc: "2.0", id: 1, error: { code: -32021, message: "Missing capability" } }, 400)))
      .resolves.toMatchObject({ code: -32021 });

    expect(cancelledBy).toEqual(["deadline", "size"]);
  });

  it.each([
    [404, true],
    [415, false],
    [503, true],
  ])("keeps the existing classification for a tools/list HTTP %i", async (status, expected) => {
    const { run } = probeAgainst(({ method }) =>
      method === "server/discover" ? jsonResponse({ error: "unknown method" }, 404)
        : method === "initialize" ? new Response(null, { status: 405 })
          : new Response(null, { status }));

    const error = await failureOf(run);

    expect(error.status).toBe(502);
    expect(error.message).toBe(`Remote app returned HTTP ${status}`);
    expect(isExpectedMcpConnectionFailure(error)).toBe(expected);
  });
});
