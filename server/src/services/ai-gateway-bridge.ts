import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { ServerResponse } from "node:http";
import {
  AI_GATEWAY_BRIDGE_MAX_CHUNK_BYTES,
  AI_GATEWAY_BRIDGE_MAX_CONCURRENT_REQUESTS,
  AI_GATEWAY_BRIDGE_REQUEST_TIMEOUT_MS,
  type AiGatewayBridgeClientFrame,
  type AiGatewayBridgeProtocol,
} from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";

export interface AiGatewayBridgeSocket {
  readonly readyState: number;
  send(data: string): void;
  close?(code?: number, reason?: string): void;
}

export interface PendingBridgeRequest {
  readonly res: ServerResponse;
  readonly timeout: NodeJS.Timeout;
  started: boolean;
  finished: boolean;
  readonly onClose: () => void;
}

export interface AiGatewayBridgeSession {
  readonly bridgeId: string;
  readonly connectionId: string;
  readonly companyId: string;
  readonly keyHash: string;
  readonly protocol: AiGatewayBridgeProtocol;
  readonly agent: string | null;
  readonly models: readonly string[];
  readonly socket: AiGatewayBridgeSocket;
  readonly pending: Map<string, PendingBridgeRequest>;
  readonly connectedAt: number;
  lastClientFrameAt: number;
}

const sessions = new Map<string, AiGatewayBridgeSession>();
const SOCKET_OPEN = 1;

export function hashAiGatewayBridgeKey(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex");
}

export function aiGatewayBridgeKeyMatches(
  expectedHash: string,
  candidateKey: string,
): boolean {
  const actual = Buffer.from(hashAiGatewayBridgeKey(candidateKey), "hex");
  const expected = Buffer.from(expectedHash, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function getAiGatewayBridgeSession(
  bridgeId: string,
): AiGatewayBridgeSession | null {
  return sessions.get(bridgeId) ?? null;
}

export function isAiGatewayBridgeOnline(bridgeId: string): boolean {
  const session = sessions.get(bridgeId);
  return Boolean(session && session.socket.readyState === SOCKET_OPEN);
}

export function registerAiGatewayBridgeSession(input: {
  bridgeId: string;
  connectionId: string;
  companyId: string;
  keyHash: string;
  protocol: AiGatewayBridgeProtocol;
  agent?: string | null;
  models?: readonly string[];
  socket: AiGatewayBridgeSocket;
}): AiGatewayBridgeSession {
  const previous = sessions.get(input.bridgeId);
  if (previous && previous.socket !== input.socket) {
    failAiGatewayBridgeSession(
      previous,
      "The local gateway reconnected with a newer session.",
    );
    previous.socket.close?.(4000, "replaced by a newer gateway session");
  }
  const session: AiGatewayBridgeSession = {
    bridgeId: input.bridgeId,
    connectionId: input.connectionId,
    companyId: input.companyId,
    keyHash: input.keyHash,
    protocol: input.protocol,
    agent: input.agent ?? null,
    models: input.models ?? [],
    socket: input.socket,
    pending: new Map(),
    connectedAt: Date.now(),
    lastClientFrameAt: Date.now(),
  };
  sessions.set(session.bridgeId, session);
  return session;
}

export function unregisterAiGatewayBridgeSession(
  bridgeId: string,
  socket: AiGatewayBridgeSocket,
): void {
  const current = sessions.get(bridgeId);
  if (!current || current.socket !== socket) return;
  sessions.delete(bridgeId);
  failAiGatewayBridgeSession(
    current,
    "The local gateway disconnected before it finished the request.",
  );
}

export function touchAiGatewayBridgeSession(
  session: AiGatewayBridgeSession,
): void {
  session.lastClientFrameAt = Date.now();
}

function respondJsonError(
  res: ServerResponse,
  status: number,
  message: string,
  code?: string,
): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const body = JSON.stringify({
    error: {
      message,
      type: status === 401 ? "authentication_error" : "api_error",
      ...(code ? { code } : {}),
    },
  });
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": String(Buffer.byteLength(body)),
  });
  res.end(body);
}

function responseHeaders(headers: Record<string, string>): Record<string, string> {
  const allowed: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const key = name.toLowerCase();
    if (
      key === "content-length" ||
      key === "transfer-encoding" ||
      key === "connection" ||
      key === "keep-alive" ||
      key === "set-cookie"
    ) {
      continue;
    }
    if (
      key === "content-type" ||
      key === "cache-control" ||
      key === "retry-after" ||
      key === "x-request-id" ||
      key.startsWith("openai-") ||
      key.startsWith("anthropic-")
    ) {
      allowed[key] = value;
    }
  }
  return allowed;
}

export function requestThroughAiGatewayBridge(
  session: AiGatewayBridgeSession,
  input: {
    method: string;
    path: string;
    headers: Record<string, string>;
    body: Buffer;
  },
  res: ServerResponse,
): void {
  if (session.socket.readyState !== SOCKET_OPEN) {
    respondJsonError(
      res,
      503,
      "The local gateway is reconnecting. Retry the request.",
      "gateway_offline",
    );
    return;
  }
  if (session.pending.size >= AI_GATEWAY_BRIDGE_MAX_CONCURRENT_REQUESTS) {
    respondJsonError(
      res,
      429,
      "The local gateway is busy. Retry the request.",
      "gateway_busy",
    );
    return;
  }

  const requestId = randomUUID();
  let claimed = false;
  const claim = () => {
    if (claimed) return false;
    claimed = true;
    return true;
  };
  const release = () => {
    session.pending.delete(requestId);
    clearTimeout(timeout);
    res.off("close", onClose);
  };
  const timeout = setTimeout(() => {
    if (!claim()) return;
    release();
    respondJsonError(
      res,
      504,
      "The local gateway did not answer in time.",
      "gateway_timeout",
    );
    sendBridgeFrame(session, {
      type: "cancel",
      requestId,
      reason: "request timed out",
    });
  }, AI_GATEWAY_BRIDGE_REQUEST_TIMEOUT_MS);
  timeout.unref?.();

  const onClose = () => {
    if (!claim()) return;
    release();
    sendBridgeFrame(session, {
      type: "cancel",
      requestId,
      reason: "client disconnected",
    });
  };
  res.once("close", onClose);

  session.pending.set(requestId, {
    res,
    timeout,
    started: false,
    finished: false,
    onClose,
  });

  const sent = sendBridgeFrame(session, {
    type: "request",
    requestId,
    method: input.method as "GET" | "POST" | "DELETE",
    path: input.path,
    headers: input.headers,
    ...(input.body.length ? { body: input.body.toString("base64") } : {}),
  });
  if (!sent) {
    claim();
    release();
    respondJsonError(
      res,
      502,
      "The local gateway connection is unavailable.",
      "gateway_request_failed",
    );
  }
}

export function sendBridgeFrame(
  session: AiGatewayBridgeSession,
  frame: Record<string, unknown>,
): boolean {
  if (session.socket.readyState !== SOCKET_OPEN) return false;
  try {
    session.socket.send(JSON.stringify(frame));
    return true;
  } catch (err) {
    logger.warn(
      { err, bridgeId: session.bridgeId },
      "failed to send ai gateway bridge frame",
    );
    return false;
  }
}

export function handleAiGatewayBridgeClientFrame(
  session: AiGatewayBridgeSession,
  frame: AiGatewayBridgeClientFrame,
): void {
  touchAiGatewayBridgeSession(session);
  if (frame.type === "hello" || frame.type === "pong") return;
  const pending = session.pending.get(frame.requestId);
  if (!pending || pending.finished) return;

  if (frame.type === "response-start") {
    if (pending.started) return;
    pending.started = true;
    try {
      pending.res.writeHead(frame.status, responseHeaders(frame.headers));
    } catch (err) {
      finishPending(session, pending, frame.requestId);
      abortPending(pending, "The local gateway returned an invalid response.");
      logger.warn(
        { err, bridgeId: session.bridgeId, requestId: frame.requestId },
        "failed to start ai gateway bridge response",
      );
    }
    return;
  }

  if (frame.type === "response-chunk") {
    const chunk = Buffer.from(frame.data, "base64");
    if (chunk.length > AI_GATEWAY_BRIDGE_MAX_CHUNK_BYTES * 2) {
      finishPending(session, pending, frame.requestId);
      abortPending(pending, "The local gateway returned an oversized response chunk.");
      return;
    }
    if (!pending.started) {
      pending.started = true;
      try {
        pending.res.writeHead(200, {
          "content-type": "application/octet-stream",
          "cache-control": "no-store",
        });
      } catch (err) {
        finishPending(session, pending, frame.requestId);
        abortPending(pending, "The local gateway returned an invalid response.");
        logger.warn(
          { err, bridgeId: session.bridgeId, requestId: frame.requestId },
          "failed to start ai gateway bridge chunk response",
        );
        return;
      }
    }
    try {
      pending.res.write(chunk);
    } catch {
      finishPending(session, pending, frame.requestId);
      sendBridgeFrame(session, {
        type: "cancel",
        requestId: frame.requestId,
        reason: "client disconnected",
      });
    }
    return;
  }

  if (frame.type === "response-end") {
    finishPending(session, pending, frame.requestId);
    try {
      pending.res.end();
    } catch {
      /* The client may have gone away between the last chunk and the end. */
    }
    return;
  }

  if (frame.type === "response-error") {
    finishPending(session, pending, frame.requestId);
    if (pending.res.headersSent) pending.res.destroy();
    else respondJsonError(pending.res, 502, frame.message, "gateway_response_error");
  }
}

function finishPending(
  session: AiGatewayBridgeSession,
  pending: PendingBridgeRequest,
  requestId: string,
): void {
  pending.finished = true;
  session.pending.delete(requestId);
  clearTimeout(pending.timeout);
  pending.res.off("close", pending.onClose);
}

function abortPending(pending: PendingBridgeRequest, message: string): void {
  if (pending.res.headersSent) pending.res.destroy();
  else respondJsonError(pending.res, 502, message, "gateway_response_error");
}

export function failAiGatewayBridgeSession(
  session: AiGatewayBridgeSession,
  message: string,
): void {
  for (const [requestId, pending] of session.pending) {
    session.pending.delete(requestId);
    pending.finished = true;
    clearTimeout(pending.timeout);
    pending.res.off("close", pending.onClose);
    abortPending(pending, message);
  }
}
