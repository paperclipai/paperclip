import type { Server } from "node:http";
import { createServer, type AddressInfo, type Server as NetServer } from "node:net";

export const HTTP_LISTENERS_ENV = "PAPERCLIP_HTTP_LISTENERS";
export const DEFAULT_HTTP_LISTENERS = 8;
const MAX_HTTP_LISTENERS = 64;

export function httpListenerCount(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): number {
  if (platform !== "linux") return 1;
  const raw = env[HTTP_LISTENERS_ENV]?.trim();
  if (!raw) return DEFAULT_HTTP_LISTENERS;
  const count = Number(raw);
  if (!Number.isInteger(count) || count < 1) return DEFAULT_HTTP_LISTENERS;
  return Math.min(count, MAX_HTTP_LISTENERS);
}

function bind(server: NetServer, options: { port: number; host?: string; reusePort?: boolean }): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(options);
  });
}

function closed(server: NetServer): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

export async function listenWithParallelAccept(
  server: Server,
  options: { port: number; host?: string; listeners: number; onFallback?: (error: unknown) => void },
): Promise<void> {
  const { port, host, listeners, onFallback } = options;
  if (listeners <= 1) return bind(server, { port, host });
  try {
    await bind(server, { port, host, reusePort: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EADDRINUSE" || code === "EACCES" || code === "EADDRNOTAVAIL") throw error;
    onFallback?.(error);
    return bind(server, { port, host });
  }
  const boundPort = (server.address() as AddressInfo).port;
  const extras: NetServer[] = [];
  let extrasClosed: Promise<unknown> | null = null;
  const closeServer = server.close.bind(server);
  const emit = server.emit.bind(server) as (event: string | symbol, ...args: unknown[]) => boolean;
  server.close = (callback?: (error?: Error) => void) => {
    extrasClosed ??= Promise.all(extras.splice(0).map(closed));
    return closeServer(callback);
  };
  server.emit = ((event: string | symbol, ...args: unknown[]) => {
    if (event !== "close" || !extrasClosed) return emit(event, ...args);
    void extrasClosed.then(() => emit(event, ...args));
    return true;
  }) as typeof server.emit;
  try {
    for (let index = 1; index < listeners; index += 1) {
      const extra = createServer({ allowHalfOpen: true, noDelay: true }, (socket) => {
        server.emit("connection", socket);
      });
      await bind(extra, { port: boundPort, host, reusePort: true });
      extra.on("error", (error) => onFallback?.(error));
      extras.push(extra);
    }
  } catch (error) {
    onFallback?.(error);
  }
}
