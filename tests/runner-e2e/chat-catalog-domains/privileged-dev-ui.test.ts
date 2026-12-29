import { createServer } from "node:http";
import { connect } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { startOwnedDevUi } from "./privileged-dev-ui.js";

describe("startOwnedDevUi", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("serves development UI routes and enforces a read-only API proxy", async () => {
    let seenPost = false;
    const upstream = createServer((req, res) => {
      if (req.method !== "GET" && req.method !== "HEAD") {
        seenPost = true;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, path: req.url, cookie: req.headers.cookie ?? null }));
    });
    await new Promise<void>((resolve, reject) => {
      upstream.once("error", reject);
      upstream.listen(0, "127.0.0.1", resolve);
    });
    cleanups.push(async () => {
      upstream.closeAllConnections();
      await new Promise<void>((resolve, reject) => upstream.close((error) => (error ? reject(error) : resolve())));
    });
    const addr = upstream.address();
    if (!addr || typeof addr === "string") throw new Error("Missing upstream address");

    const devUi = await startOwnedDevUi({
      input: { api: { baseURL: `http://127.0.0.1:${addr.port}` } } as never,
    });
    cleanups.push(() => devUi.stop());

    for (const pathname of ["/ux-lab/responsible-user-denial", "/tests/perf/long-thread"]) {
      const response = await fetch(new URL(pathname, devUi.origin));
      expect(response.status).toBe(200);
      const html = await response.text();
      expect(html).toContain("/src/main.tsx");
    }

    const appModule = await fetch(new URL("/src/App.tsx", devUi.origin));
    expect(appModule.status).toBe(200);
    const appSource = await appModule.text();
    expect(appSource).toContain("ux-lab/responsible-user-denial");
    expect(appSource).toContain("tests/perf/long-thread");

    const getApi = await fetch(new URL("/api/health?check=1", devUi.origin), {
      headers: { cookie: "session=owned" },
    });
    expect(getApi.status).toBe(200);
    expect(await getApi.json()).toEqual({ ok: true, path: "/api/health?check=1", cookie: "session=owned" });

    const postApi = await fetch(new URL("/api/issues", devUi.origin), { method: "POST" });
    expect(postApi.status).toBe(403);
    expect(seenPost).toBe(false);
  }, 30_000);

  // The app opens its live-updates WebSocket on every page. The dev server does not
  // proxy that upgrade, so nobody answers it, and Node drops an upgraded socket from
  // closeAllConnections(): stop() used to wait for it forever.
  it("stops while a page's unanswered live-updates connection is still open", async () => {
    const devUi = await startOwnedDevUi({ input: { api: { baseURL: "http://127.0.0.1:1" } } as never });
    // Load as a page does: a dependency is served only once Vite's first dependency build has finished.
    const main = await (await fetch(new URL("/src/main.tsx", devUi.origin))).text();
    const dependency = main.match(/"([^"]*\/deps\/[^"]+\.js[^"]*)"/)?.[1];
    if (!dependency) throw new Error("The app entry imports no bundled dependency");
    expect((await fetch(new URL(dependency, devUi.origin))).status).toBe(200);
    const { hostname, port } = new URL(devUi.origin);
    const socket = connect(Number(port), hostname);
    socket.on("error", () => {});
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    socket.write(`GET /api/companies/company/events/ws HTTP/1.1\r\nHost: ${hostname}:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n`
      + "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n");
    await new Promise((resolve) => setTimeout(resolve, 500));
    let timer: NodeJS.Timeout | undefined;
    try {
      const outcome = await Promise.race([devUi.stop().then(() => "stopped"),
        new Promise<string>((resolve) => { timer = setTimeout(() => resolve("still waiting"), 10_000); })]);
      expect(outcome).toBe("stopped");
      await closed;
    } finally { clearTimeout(timer); socket.destroy(); }
    await expect(fetch(devUi.origin)).rejects.toThrow();
  }, 30_000);
});
