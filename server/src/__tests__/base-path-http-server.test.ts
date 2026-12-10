import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { once } from "node:events";
import { connect } from "node:net";
import type { AddressInfo } from "node:net";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createPaperclipHttpServer } from "../http/server.js";

function upgradeRequest(path: string): string {
  return [
    `GET ${path} HTTP/1.1`,
    "Host: 127.0.0.1",
    "Connection: Upgrade",
    "Upgrade: websocket",
    "Sec-WebSocket-Version: 13",
    "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
    "",
    "",
  ].join("\r\n");
}

async function sendUpgrade(port: number, path: string): Promise<string> {
  const socket = connect(port, "127.0.0.1");
  await once(socket, "connect");
  socket.write(upgradeRequest(path));
  return new Promise((resolve) => {
    let received = "";
    const timer = setTimeout(() => { socket.destroy(); resolve(received); }, 1_000);
    socket.on("data", (chunk) => { received += chunk.toString("utf8"); });
    socket.on("close", () => { clearTimeout(timer); resolve(received); });
    socket.on("error", () => { clearTimeout(timer); resolve(received); });
  });
}

describe("createPaperclipHttpServer under a base path", () => {
  const seen: string[] = [];
  let server: ReturnType<typeof createPaperclipHttpServer>;
  let port: number;

  beforeEach(async () => {
    vi.stubEnv("PAPERCLIP_BASE_PATH", "/_paperclip");
    seen.length = 0;
    server = createPaperclipHttpServer((req: IncomingMessage, res: ServerResponse) => {
      seen.push(req.url ?? "");
      res.statusCode = 200;
      res.end();
    }, { apiUrl: "http://127.0.0.1:0" });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    server.close();
    server.closeAllConnections();
    await once(server, "close");
  });

  it("hands a prefixed plugin upgrade to the plugin handler with the base path removed", async () => {
    await sendUpgrade(port, "/_paperclip/api/plugins/acme/api/stream");

    expect(seen).toEqual(["/api/plugins/acme/api/stream"]);
  });

  it("hands a prefixed runner upgrade to the runner handler with the base path removed", async () => {
    const response = await sendUpgrade(port, "/_paperclip/api/runner/v1/connect/not-a-run-id");

    expect(response.startsWith("HTTP/1.1 400 Bad Request")).toBe(true);
  });

  it("still serves an upgrade sent to the host root", async () => {
    await sendUpgrade(port, "/api/plugins/acme/api/stream");

    expect(seen).toEqual(["/api/plugins/acme/api/stream"]);
  });
});
