import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const sentryPackage = (() => {
  try {
    return require("@sentry/node") as {
      init(options: Record<string, unknown>): unknown;
      close(timeout?: number): Promise<boolean>;
    };
  } catch {
    return null;
  }
})();

if (process.env.PAPERCLIP_REQUIRE_SENTRY_TEST_SDK === "1" && !sentryPackage) {
  throw new Error("The Sentry SDK contract job requires the audited optional peer");
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.doUnmock("@sentry/node");
  vi.doUnmock("../peer-version-check.js");
  vi.resetModules();
});

describe.skipIf(!sentryPackage)("a CommonJS Sentry client started before the server bootstrap", () => {
  it("leaves server.emit stable across requests", async () => {
    const Cjs = sentryPackage!;
    const dsn = "https://public@example.invalid/1";
    Cjs.init({
      dsn,
      skipOpenTelemetrySetup: true,
      tracesSampleRate: 0,
      transport: () => ({ send: async () => ({}), flush: async () => true }),
    });

    const esmEntry = path.join(path.dirname(require.resolve("@sentry/node")), "..", "esm", "index.js");
    vi.doMock("@sentry/node", () => import(pathToFileURL(esmEntry).href));
    vi.doMock("../peer-version-check.js", () => ({ checkExactPeerVersions: () => ({ ok: true }) }));
    vi.stubEnv("SENTRY_DSN_BACKEND", dsn);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    vi.resetModules();
    const { sentryReady, shutdownSentry } = await import("../sentry.js");
    await sentryReady;
    expect(warn.mock.calls.map((call) => String(call[0]))).toContainEqual(
      expect.stringContaining("already running in this process"),
    );

    const server = http.createServer((_req, res) => res.end("ok"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const agent = new http.Agent({ keepAlive: false });
    const get = () =>
      new Promise<void>((resolve, reject) => {
        http
          .get({ host: "127.0.0.1", port, agent }, (res) => {
            res.resume();
            res.on("end", resolve);
          })
          .on("error", reject);
      });
    try {
      await get();
      const emitAfterFirstRequest = server.emit;
      for (let i = 0; i < 5; i++) await get();
      expect(server.emit).toBe(emitAfterFirstRequest);
    } finally {
      server.close();
      agent.destroy();
      await shutdownSentry();
      await Cjs.close(2000);
    }
  });
});
