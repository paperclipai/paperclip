import { describe, expect, it } from "vitest";
import { HttpError } from "../../../errors.js";
import { isExpectedMcpConnectionFailure } from "../../mcp-connection-failure.js";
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
