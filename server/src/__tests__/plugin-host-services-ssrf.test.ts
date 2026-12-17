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
});
