import { createServer as createHttpServer } from "node:http";
import { describe, expect, it } from "vitest";

import { buildUpstreamHeaders, startOpenCodeProviderProxy, type OpenCodeProviderRoute } from "./provider-proxy.js";

const gatewayRoute: OpenCodeProviderRoute = {
  protocol: "openai_compatible_gateway",
  baseUrl: "https://opencode.ai/inference/go/openai/v1",
  key: "gateway-key",
  localBasePath: "/v1",
};

const connectionMatch = {
  upstreamSuffix: "/chat/completions",
  requirePayloadModel: true,
  rejectGatewayOverrides: true,
  rewriteUnsupportedToolMedia: true,
  forwardAnthropicHeaders: false,
  forwardOpenCodeHeaders: false,
};

const openCodeMatch = {
  ...connectionMatch,
  forwardOpenCodeHeaders: true,
};

function build(
  route: OpenCodeProviderRoute,
  incomingHeaders: Record<string, string> = {},
  matched = connectionMatch,
  openCodeSessionId = "ses_fallback",
) {
  return buildUpstreamHeaders({
    route,
    authMode: "bearer",
    matched,
    incomingHeaders,
    contentLength: 7,
    openCodeSessionId,
  });
}

describe("OpenCode Go session header", () => {
  it("supplies a session id for an AI connection pointed at the OpenCode gateway", () => {
    const headers = build(gatewayRoute);
    expect(headers["x-opencode-session"]).toBe("ses_fallback");
    expect(headers.Authorization).toBe("Bearer gateway-key");
    expect(headers["Content-Type"]).toBe("application/json");
    expect(headers["Content-Length"]).toBe(7);
  });

  it.each([
    ["x-opencode-session", "ses_client"],
    ["x-opencode-session-id", "ses_client"],
    ["x-session-id", "ses_client"],
    ["x-session-affinity", "ses_client"],
  ])("forwards the harness value from %s", (name, value) => {
    expect(build(gatewayRoute, { [name]: value })["x-opencode-session"]).toBe(value);
  });

  it("prefers an explicit x-opencode-session over the aliases", () => {
    const headers = build(gatewayRoute, {
      "x-opencode-session": "ses_explicit",
      "x-opencode-session-id": "ses_id",
      "x-session-affinity": "ses_affinity",
    });
    expect(headers["x-opencode-session"]).toBe("ses_explicit");
  });

  it("supplies a session id for the OpenCode protocol", () => {
    expect(build({ ...gatewayRoute, protocol: "opencode" }, {}, openCodeMatch)["x-opencode-session"]).toBe("ses_fallback");
  });

  it("leaves other gateways untouched", () => {
    const route = { ...gatewayRoute, baseUrl: "https://openrouter.ai/api/v1" };
    expect(build(route)["x-opencode-session"]).toBeUndefined();
  });

  it("does not treat lookalike hosts or plain HTTP as the gateway", () => {
    expect(build({ ...gatewayRoute, baseUrl: "https://opencode.ai.example.com/v1" })["x-opencode-session"]).toBeUndefined();
    expect(build({ ...gatewayRoute, baseUrl: "http://opencode.ai/inference/go/openai/v1" })["x-opencode-session"]).toBeUndefined();
  });

  it("does not forward unrelated x-opencode headers", () => {
    expect(build(gatewayRoute, { "x-opencode-private": "secret" })["x-opencode-private"]).toBeUndefined();
  });
});

describe("OpenCode provider proxy session", () => {
  it("sends one stable session id per proxy to the upstream", async () => {
    const seen: Array<string | undefined> = [];
    const upstream = createHttpServer((request, response) => {
      void (async () => {
        for await (const chunk of request) void chunk;
        seen.push(request.headers["x-opencode-session"] as string | undefined);
        response.writeHead(200, { "content-type": "application/json" });
        response.end("{}");
      })().catch(() => response.destroy());
    });
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
    const address = upstream.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture address");
    const proxy = await startOpenCodeProviderProxy(
      { protocol: "opencode", baseUrl: `http://127.0.0.1:${address.port}/v1`, key: "", localBasePath: "/v1" },
      "team/model",
      {},
    );
    const send = () => fetch(`${proxy.baseURL}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${proxy.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "team/model", messages: [{ role: "user", content: "ping" }] }),
    });
    try {
      await Promise.all([send(), send()]);
      expect(seen).toHaveLength(2);
      expect(seen[0]).toMatch(/^ses_[a-f0-9]{32}$/);
      expect(seen[1]).toBe(seen[0]);
    } finally {
      await proxy.close();
      upstream.closeAllConnections();
      await new Promise<void>(resolve => upstream.close(() => resolve()));
    }
  });
});
