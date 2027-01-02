// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  captureLocalOperatorToken,
  installLocalOperatorFetch,
  localOperatorToken,
  localOperatorSocketProtocolsFor,
} from "./local-operator";

afterEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, "", "/");
});

describe("local operator sign-in in the board page", () => {
  it("keeps the sign-in token and removes it from the address bar", () => {
    window.history.replaceState(null, "", "/issues?x=1#paperclip-local-operator=v1.token");
    captureLocalOperatorToken();
    expect(localOperatorToken()).toBe("v1.token");
    expect(`${window.location.pathname}${window.location.search}${window.location.hash}`).toBe("/issues?x=1");
  });

  it("sends the token only on the board's own requests", async () => {
    window.localStorage.setItem("paperclip.localOperatorToken", "v1.token");
    const calls: Array<{ url: string; header: string | null }> = [];
    const target = {
      fetch: vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(input), header: new Headers(init?.headers).get("x-paperclip-local-operator") });
        return new Response("{}");
      }),
    } as unknown as typeof globalThis;
    installLocalOperatorFetch(target);
    await target.fetch("/api/health");
    await target.fetch("https://example.com/api/health");
    expect(calls).toEqual([
      { url: "/api/health", header: "v1.token" },
      { url: "https://example.com/api/health", header: null },
    ]);
  });

  it("offers the token only on the board's own live-events socket, never in its address", () => {
    window.localStorage.setItem("paperclip.localOperatorToken", "v1.token");
    expect(localOperatorSocketProtocolsFor(`ws://${window.location.host}/api/companies/c/events/ws`))
      .toEqual(["paperclip.operator", "paperclip.operator.v1.token"]);
    expect(localOperatorSocketProtocolsFor("ws://elsewhere.test/ws")).toEqual([]);
  });
});

describe("a board opened on a wildcard address", () => {
  it("still offers the token on its live-events socket", () => {
    window.localStorage.setItem("paperclip.localOperatorToken", "v1.token");
    vi.stubGlobal("location", { ...window.location, host: "0.0.0.0:3100", hostname: "0.0.0.0", port: "3100", href: "http://0.0.0.0:3100/", protocol: "http:" });
    try {
      expect(localOperatorSocketProtocolsFor("ws://localhost:3100/api/companies/c/events/ws"))
        .toEqual(["paperclip.operator", "paperclip.operator.v1.token"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("the read cookie refresh", () => {
  it("renews the cookie for a signed-in board and does nothing otherwise", async () => {
    const calls: string[] = [];
    const target = {
      fetch: vi.fn(async (input: RequestInfo | URL) => { calls.push(String(input)); return new Response(null, { status: 204 }); }),
      setInterval: vi.fn(() => 1),
      clearInterval: vi.fn(),
    } as unknown as typeof globalThis;
    const { startLocalOperatorReadCookieRefresh } = await import("./local-operator");
    startLocalOperatorReadCookieRefresh(target)();
    expect(calls).toEqual([]);
    window.localStorage.setItem("paperclip.localOperatorToken", "v1.token");
    startLocalOperatorReadCookieRefresh(target)();
    expect(calls).toEqual(["/api/local-operator/read-cookie"]);
  });
});

describe("sockets the board page opens", () => {
  it("carry the token as a subprotocol to the board's own live-events and plugin sockets only", async () => {
    window.localStorage.setItem("paperclip.localOperatorToken", "v1.token");
    const opened: Array<{ url: string; protocols: string | string[] | undefined }> = [];
    class FakeSocket { constructor(url: string, protocols?: string | string[]) { opened.push({ url: String(url), protocols }); } }
    const target = { WebSocket: FakeSocket } as unknown as typeof globalThis;
    const { installLocalOperatorWebSocket } = await import("./local-operator");
    installLocalOperatorWebSocket(target);
    const plugin = `ws://${window.location.host}/api/plugins/p1/api/socket`;
    new target.WebSocket(plugin, "plugin.v1");
    new target.WebSocket("wss://elsewhere.test/socket");
    const terminal = `ws://${window.location.host}/api/environment-custom-image-setup-sessions/s1/terminal/ws`;
    new target.WebSocket(terminal);
    // The address never carries the token; the plugin's own protocol stays first.
    expect(opened[0]).toEqual({ url: plugin, protocols: ["plugin.v1", "paperclip.operator", "paperclip.operator.v1.token"] });
    expect(opened[1]).toEqual({ url: "wss://elsewhere.test/socket", protocols: undefined });
    // Sockets that authenticate another way never receive the token.
    expect(opened[2]).toEqual({ url: terminal, protocols: undefined });
  });
});
