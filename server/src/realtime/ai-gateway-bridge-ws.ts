import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { and, eq } from "drizzle-orm";
import { WebSocketServer, type WebSocket } from "ws";
import type { Db } from "@paperclipai/db";
import { toolConnections } from "@paperclipai/db";
import {
  AI_GATEWAY_BRIDGE_CONNECT_PATH,
  AI_GATEWAY_BRIDGE_PROTOCOL_VERSION,
  aiConnectionMetadataSchema,
  aiGatewayBridgeClientFrameSchema,
  parseAiGatewayBridgeBaseUrl,
} from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import {
  aiGatewayBridgeKeyMatches,
  handleAiGatewayBridgeClientFrame,
  registerAiGatewayBridgeSession,
  sendBridgeFrame,
  unregisterAiGatewayBridgeSession,
  type AiGatewayBridgeSession,
} from "../services/ai-gateway-bridge.js";

const CONNECT_PATH_PREFIX = `${AI_GATEWAY_BRIDGE_CONNECT_PATH}/`;
const CONNECTION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HEARTBEAT_INTERVAL_MS = 30_000;
const MAX_PAYLOAD_BYTES = 24 * 1024 * 1024;

interface UpgradeRequest extends IncomingMessage {
  paperclipWebSocketHandled?: boolean;
}

interface AuthorizedBridge {
  bridgeId: string;
  connectionId: string;
  companyId: string;
  keyHash: string;
  protocol: "messages" | "responses" | "chat";
}

function rejectUpgrade(socket: Duplex, status: string, message: string): void {
  if (socket.destroyed) return;
  const body = message.replace(/[\r\n]+/g, " ").trim();
  try {
    socket.end(
      `HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    );
  } catch {
    socket.destroy();
  }
}

function upgradeToken(req: IncomingMessage, url: URL): string | null {
  const raw = req.headers.authorization;
  const value = Array.isArray(raw) ? raw[0] : raw;
  const bearer = value ? /^Bearer\s+(.+)$/i.exec(value.trim())?.[1]?.trim() : null;
  if (bearer) return bearer;
  const query = url.searchParams.get("token")?.trim();
  return query && query.length <= 512 ? query : null;
}

async function authorizeBridge(
  db: Db,
  connectionId: string,
  token: string,
): Promise<AuthorizedBridge | null> {
  const [row] = await db
    .select({
      id: toolConnections.id,
      companyId: toolConnections.companyId,
      enabled: toolConnections.enabled,
      status: toolConnections.status,
      config: toolConnections.config,
    })
    .from(toolConnections)
    .where(
      and(
        eq(toolConnections.id, connectionId),
        eq(toolConnections.connectionPurpose, "ai"),
      ),
    )
    .limit(1);
  if (!row || !row.enabled || row.status !== "active") return null;

  const metadataResult = aiConnectionMetadataSchema.safeParse(row.config?.ai);
  if (!metadataResult.success) return null;
  const metadata = metadataResult.data;
  const bridge = metadata.gatewayBridge;
  if (!bridge || metadata.routing?.kind !== "gateway") return null;
  const parsedBase = parseAiGatewayBridgeBaseUrl(metadata.routing.baseUrl);
  if (!parsedBase || parsedBase.bridgeId !== bridge.id) return null;
  if (!aiGatewayBridgeKeyMatches(bridge.keyHash, token)) return null;

  return {
    bridgeId: bridge.id,
    connectionId: row.id,
    companyId: row.companyId,
    keyHash: bridge.keyHash,
    protocol: metadata.routing.protocol as AuthorizedBridge["protocol"],
  };
}

function attachBridge(
  ws: WebSocket,
  authorized: AuthorizedBridge,
  bridgeId: string,
): void {
  const session: AiGatewayBridgeSession = registerAiGatewayBridgeSession({
    bridgeId,
    connectionId: authorized.connectionId,
    companyId: authorized.companyId,
    keyHash: authorized.keyHash,
    protocol: authorized.protocol,
    socket: ws,
  });
  logger.info(
    {
      bridgeId,
      connectionId: authorized.connectionId,
      companyId: authorized.companyId,
      protocol: authorized.protocol,
    },
    "ai gateway bridge connected",
  );
  sendBridgeFrame(session, {
    type: "ready",
    protocolVersion: AI_GATEWAY_BRIDGE_PROTOCOL_VERSION,
    bridgeId,
    connectionId: authorized.connectionId,
  });

  let alive = true;
  const heartbeat = setInterval(() => {
    if (!alive) {
      ws.terminate();
      return;
    }
    alive = false;
    try {
      ws.ping();
    } catch {
      ws.terminate();
    }
  }, HEARTBEAT_INTERVAL_MS);
  heartbeat.unref?.();

  ws.on("pong", () => {
    alive = true;
  });

  ws.on("message", (data, isBinary) => {
    alive = true;
    if (isBinary) {
      ws.close(1003, "binary frames are not supported");
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(data.toString());
    } catch {
      return;
    }
    const frame = aiGatewayBridgeClientFrameSchema.safeParse(parsed);
    if (!frame.success) return;
    if (frame.data.type === "hello") {
      if (
        frame.data.protocolVersion !== AI_GATEWAY_BRIDGE_PROTOCOL_VERSION ||
        frame.data.bridgeId !== bridgeId ||
        frame.data.connectionId !== authorized.connectionId
      ) {
        ws.close(1008, "gateway hello does not match this connection");
        return;
      }
      return;
    }
    handleAiGatewayBridgeClientFrame(session, frame.data);
  });

  ws.on("close", () => {
    clearInterval(heartbeat);
    unregisterAiGatewayBridgeSession(bridgeId, ws);
    logger.info({ bridgeId, connectionId: authorized.connectionId }, "ai gateway bridge disconnected");
  });

  ws.on("error", (err) => {
    logger.warn({ err, bridgeId }, "ai gateway bridge websocket error");
  });
}

export function setupAiGatewayBridgeWebSocketServer(
  server: Server,
  db: Db,
): WebSocketServer {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_PAYLOAD_BYTES,
  });

  server.on("upgrade", (req: UpgradeRequest, socket: Duplex, head: Buffer) => {
    if (!req.url) return;
    const url = new URL(req.url, "http://paperclip.invalid");
    if (!url.pathname.startsWith(AI_GATEWAY_BRIDGE_CONNECT_PATH)) return;

    req.paperclipWebSocketHandled = true;

    if (!url.pathname.startsWith(CONNECT_PATH_PREFIX)) {
      rejectUpgrade(socket, "404 Not Found", "not found");
      return;
    }
    if (
      req.method !== "GET" ||
      req.headers.upgrade?.toLowerCase() !== "websocket" ||
      req.headers["content-length"] ||
      req.headers["transfer-encoding"]
    ) {
      rejectUpgrade(socket, "400 Bad Request", "invalid websocket upgrade");
      return;
    }
    const connectionId = url.pathname.slice(CONNECT_PATH_PREFIX.length);
    if (!CONNECTION_ID_PATTERN.test(connectionId)) {
      rejectUpgrade(socket, "400 Bad Request", "invalid connection id");
      return;
    }
    const token = upgradeToken(req, url);
    if (!token) {
      rejectUpgrade(socket, "401 Unauthorized", "missing gateway credential");
      return;
    }

    void authorizeBridge(db, connectionId, token)
      .then((authorized) => {
        if (socket.destroyed) return;
        if (!authorized) {
          rejectUpgrade(socket, "403 Forbidden", "gateway connection not authorized");
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
          attachBridge(ws, authorized, authorized.bridgeId);
        });
      })
      .catch((err) => {
        logger.error({ err }, "failed to authorize ai gateway bridge websocket");
        rejectUpgrade(socket, "500 Internal Server Error", "upgrade failed");
      });
  });

  server.on("close", () => {
    for (const client of wss.clients) client.terminate();
    wss.close();
  });

  return wss;
}
