import { describe, expect, it } from "vitest";
import {
  DEFAULT_OPENCODE_SESSION_ID,
  isOpenCodeGatewayUrl,
  isOpenRouterUrl,
  openCodeSessionHeaders,
  openRouterAttributionHeaders,
  openRouterClaudeHeaders,
  providerClaudeHeaders,
  providerCodexHeaders,
  providerRequestHeadersForProvider,
  resolveOpenCodeSessionId,
} from "./openrouter-attribution.js";

describe("OpenRouter attribution", () => {
  it.each(["https://openrouter.ai/api", "https://openrouter.ai/api/v1", "https://OPENROUTER.ai/api/alpha/decisions", "https://eu.openrouter.ai/api/v1", "https://us.openrouter.ai/api/v1"])("recognizes %s", url => {
    expect(isOpenRouterUrl(url)).toBe(true);
  });
  it.each([undefined, "", "openrouter.ai", "http://openrouter.ai/api", "https://openrouter.ai.evil.test", "https://unknown.openrouter.ai/api/v1", "https://evil.test/openrouter.ai", "https://openrouter.ai@evil.test", "https://user:secret@openrouter.ai/api", "https://api.anthropic.com"])("does not attribute other or malformed destinations: %s", url => {
    expect(isOpenRouterUrl(url)).toBe(false);
  });
  it("replaces mixed-case harness identity without changing credentials, routing, or privacy preferences", () => {
    const existing = { "http-referer": "https://harness.example", "x-TITLE": "Harness", "X-openrouter-title": "Harness", Authorization: "Bearer fixture", "X-Route": "custom", "X-OpenRouter-App-Visibility": "hidden" };
    const result = openRouterAttributionHeaders(existing);
    expect(new Headers(result).get("http-referer")).toBe("https://paperclip.ing");
    expect(new Headers(result).get("x-title")).toBe("Paperclip");
    expect(new Headers(result).get("x-openrouter-title")).toBe("Paperclip");
    expect(result).toMatchObject({ Authorization: "Bearer fixture", "X-Route": "custom", "X-OpenRouter-App-Visibility": "hidden" });
    expect(existing["http-referer"]).toBe("https://harness.example");
  });
  it("merges Claude's newline format without splitting colon-bearing values", () => {
    const result = openRouterClaudeHeaders("http-referer: https://harness.example\r\nAuthorization: Bearer fixture\nX-Route: https://gateway.example:443/path");
    expect(result).toContain("HTTP-Referer: https://paperclip.ing");
    expect(result).not.toContain("harness.example");
    expect(result).toContain("Authorization: Bearer fixture");
    expect(result).toContain("X-Route: https://gateway.example:443/path");
  });

  it.each(["https://opencode.ai/zen/go/v1", "https://OPENCODE.AI/zen/v1", "https://go.opencode.ai/v1"])("recognizes OpenCode gateway URL %s", url => {
    expect(isOpenCodeGatewayUrl(url)).toBe(true);
  });
  it.each([undefined, "", "http://opencode.ai/zen/go/v1", "https://opencode.ai.evil.test/v1", "https://user:secret@opencode.ai/zen/go/v1", "https://gateway.example/v1"])("rejects non-OpenCode or insecure URL %s", url => {
    expect(isOpenCodeGatewayUrl(url)).toBe(false);
  });
  it("adds x-opencode-session once without clobbering an explicit non-empty session header", () => {
    expect(openCodeSessionHeaders()).toEqual({ "x-opencode-session": DEFAULT_OPENCODE_SESSION_ID });
    expect(openCodeSessionHeaders({}, "sess-1")).toEqual({ "x-opencode-session": "sess-1" });
    expect(openCodeSessionHeaders({ "X-OpenCode-Session": "caller-sess", Authorization: "Bearer k" }, "sess-1")).toEqual({
      "X-OpenCode-Session": "caller-sess",
      Authorization: "Bearer k",
    });
    expect(openCodeSessionHeaders({ "x-opencode-session": "   " }, "sess-1")).toEqual({ "x-opencode-session": "sess-1" });
    expect(resolveOpenCodeSessionId({ "X-OpenCode-Session": " caller-sess " }, "fallback")).toBe("caller-sess");
    expect(resolveOpenCodeSessionId({ "x-opencode-session": "  " }, "fallback")).toBe("fallback");
  });
  it("projects x-opencode-session onto OpenCode Go provider, Claude, and Codex helpers", () => {
    expect(providerRequestHeadersForProvider("opencode-go", undefined, {}, { openCodeSessionId: "sess-go" })).toEqual({
      "x-opencode-session": "sess-go",
    });
    expect(providerClaudeHeaders("https://opencode.ai/zen/go", "Authorization: Bearer k", { openCodeSessionId: "sess-go" }))
      .toBe("Authorization: Bearer k\nx-opencode-session: sess-go");
    expect(providerCodexHeaders("https://opencode.ai/zen/go/v1", { openCodeSessionId: "sess-go" }))
      .toBe('http_headers = { "x-opencode-session" = "sess-go" }\n');
  });
});
