import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Socket } from "node:net";
import type { ChatCatalogContext } from "../chat-catalog-contract.js";

type ViteDevMiddlewareServer = {
  middlewares: (req: IncomingMessage, res: ServerResponse, next: (err?: unknown) => void) => void;
  close: () => Promise<void>;
};

type ViteModule = {
  createServer: (inlineConfig: Record<string, unknown>) => Promise<ViteDevMiddlewareServer>;
};

/** A real development Vite UI server on an isolated loopback listener with a read-only
 * API proxy to the already-owned test API. It never starts another database or server,
 * and allows development-gated lab routes to be exercised without shipping them in
 * production UI builds. */
export async function startOwnedDevUi(ctx: Pick<ChatCatalogContext, "input">) {
  const rootBase = process.env.PAPERCLIP_RUNNER_E2E_TEMP_ROOT ?? os.tmpdir();
  const directory = await mkdtemp(path.join(await realpath(rootBase), "dev-ui-"));
  const repository = fileURLToPath(new URL("../../../", import.meta.url));
  const uiRoot = path.join(repository, "ui");
  const viteEntry = pathToFileURL(path.join(uiRoot, "node_modules/vite/dist/node/index.js")).href;
  const { createServer: createViteServer } = await import(viteEntry) as ViteModule;
  let vite: ViteDevMiddlewareServer | undefined;
  let server: ReturnType<typeof createServer> | undefined;
  const sockets = new Set<Socket>();
  try {
    server = createServer(async (request, response) => {
      try {
        const route = new URL(request.url ?? "/", "http://owned.invalid");
        if (route.pathname.startsWith("/api/")) {
          if (request.method !== "GET" && request.method !== "HEAD") {
            response.writeHead(403).end();
            return;
          }
          const upstream = await fetch(new URL(route.pathname + route.search, ctx.input.api.baseURL), {
            redirect: "error",
            signal: AbortSignal.timeout(15_000),
            headers: { ...(request.headers.cookie ? { cookie: request.headers.cookie } : {}) },
          });
          response.writeHead(upstream.status, {
            "content-type": upstream.headers.get("content-type") ?? "application/json",
            "cache-control": "no-store",
          });
          response.end(Buffer.from(await upstream.arrayBuffer()));
          return;
        }
        vite!.middlewares(request, response, (error?: unknown) => {
          if (!response.headersSent) response.writeHead(error ? 500 : 404).end();
        });
      } catch {
        if (!response.headersSent) response.writeHead(502).end();
      }
    });
    // closeAllConnections() skips upgraded sockets, and Vite leaves the app's own
    // live-updates upgrade unanswered, so stop() must end every socket itself.
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
    vite = await createViteServer({
      root: uiRoot,
      mode: "development",
      cacheDir: path.join(directory, "vite-cache"),
      appType: "spa",
      logLevel: "silent",
      optimizeDeps: { entries: [path.resolve(uiRoot, "index.html")] },
      server: {
        middlewareMode: true,
        ws: { server },
        watch: null,
      },
    });
    await new Promise<void>((resolve, reject) => {
      server!.once("error", reject);
      server!.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Owned dev UI listener has no address");
    return {
      origin: `http://127.0.0.1:${address.port}`,
      stop: async () => {
        let firstError: unknown;
        try {
          const closed = new Promise<void>((resolve, reject) => server!.close((error) => (error ? reject(error) : resolve())));
          for (const socket of sockets) socket.destroy();
          await closed;
        } catch (error) {
          firstError ??= error;
        }
        try {
          await vite!.close();
        } catch (error) {
          firstError ??= error;
        }
        try {
          await rm(directory, { recursive: true, force: true });
        } catch (error) {
          firstError ??= error;
        }
        if (firstError) throw firstError;
      },
    };
  } catch (error) {
    if (server?.listening) {
      const closed = new Promise<void>((resolve) => server!.close(() => resolve()));
      for (const socket of sockets) socket.destroy();
      await closed;
    }
    await vite?.close().catch(() => {});
    await rm(directory, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
