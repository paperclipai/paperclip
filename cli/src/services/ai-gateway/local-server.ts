import http from "node:http";
import { AI_GATEWAY_BRIDGE_MAX_BODY_BYTES } from "@paperclipai/shared";
import type { GatewayRequest, GatewayResponseWriter } from "./protocols.js";

export interface LocalGatewayServer {
  url: string;
  close(): Promise<void>;
}

export async function startLocalGatewayServer(input: {
  port: number;
  handler: (
    request: GatewayRequest,
    writer: GatewayResponseWriter,
    signal: AbortSignal,
  ) => Promise<void>;
}): Promise<LocalGatewayServer> {
  const server = http.createServer((req, res) => {
    const controller = new AbortController();
    let failed = false;
    const fail = (status: number, message: string) => {
      if (failed || res.headersSent) return;
      failed = true;
      res.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end(JSON.stringify({ error: { message, type: "api_error" } }));
    };
    req.on("aborted", () => controller.abort());
    res.on("close", () => {
      if (!res.writableEnded) controller.abort();
    });

    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      if (failed) return;
      size += chunk.length;
      if (size > AI_GATEWAY_BRIDGE_MAX_BODY_BYTES) {
        req.destroy();
        fail(413, "Request body too large");
        return;
      }
      chunks.push(chunk);
    });
    req.on("error", () => controller.abort());
    req.on("end", () => {
      if (failed) return;
      let started = false;
      const writer: GatewayResponseWriter = {
        start(status, headers) {
          if (started || res.writableEnded) return;
          started = true;
          try {
            res.writeHead(status, headers);
          } catch {
            started = false;
          }
        },
        write(data) {
          if (res.writableEnded) return;
          if (!started) writer.start(200, {});
          try {
            res.write(data);
          } catch {
            controller.abort();
          }
        },
        end() {
          if (res.writableEnded) return;
          if (!started) writer.start(200, {});
          res.end();
        },
      };
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(req.headers)) {
        if (typeof value === "string") headers[name] = value;
        else if (Array.isArray(value)) headers[name] = value.join(", ");
      }
      void input
        .handler(
          {
            method: req.method ?? "GET",
            path: `${url.pathname}${url.search}`,
            headers,
            body: Buffer.concat(chunks),
          },
          writer,
          controller.signal,
        )
        .catch((err) => {
          if (!started) fail(500, err instanceof Error ? err.message : String(err));
          else res.destroy();
        });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(input.port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : input.port;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
