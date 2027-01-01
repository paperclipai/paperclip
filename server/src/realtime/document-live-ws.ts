import { createHash } from "node:crypto";
import type { IncomingMessage, Server as HttpServer } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import type { Db } from "@paperclipai/db";
import type { LiveEvent } from "@paperclipai/shared";
import {
  DOCUMENT_LIVE_MAX_MESSAGE_BYTES,
  documentLiveClientMessageSchema,
  type DocumentLiveClientMessage,
} from "@paperclipai/shared/document-live";
import { logger } from "../middleware/logger.js";
import { documentLiveAccessService, type DocumentLiveAccess } from "../services/document-live-access.js";
import { documentLiveRooms } from "../services/document-live-rooms.js";
import { subscribeCompanyLiveEvents } from "../services/live-events.js";
import { trackIdleWork } from "../services/task-admission.js";
import type { DocumentLiveMember, DocumentLiveRoom } from "./document-live-room.js";
import { authorizeUpgrade } from "./live-events-ws.js";

const ACCESS_TTL_MS = 10_000;
const ACCESS_ACTION = /^record_database\.|access|archived|member|participant|permission|privacy|role|visibility/;
const PING_INTERVAL_MS = 30_000;
const MAX_BUFFERED_BYTES = 16 * 1024 * 1024;
const MAX_QUEUED_MESSAGES = 500;
const MAX_QUEUED_BYTES = 2 * DOCUMENT_LIVE_MAX_MESSAGE_BYTES;
const PATH = /^\/api\/companies\/([^/]+)\/documents\/([^/]+)\/live$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type UpgradeRequest = IncomingMessage & { paperclipWebSocketHandled?: boolean };
type UpgradeContext = NonNullable<Awaited<ReturnType<typeof authorizeUpgrade>>>;

interface Connection {
  socket: WebSocket;
  member: DocumentLiveMember | null;
  access: DocumentLiveAccess;
  checkedAt: number;
  isStale: boolean;
  isAlive: boolean;
}

function readTarget(url: string | undefined): { companyId: string; documentId: string } | null {
  const match = PATH.exec(url?.split("?")[0] ?? "");
  return match && UUID.test(match[1]!) && UUID.test(match[2]!) ? { companyId: match[1]!, documentId: match[2]! } : null;
}

function peerIdOf(userId: string, clientId: string): string {
  const hash = createHash("sha256").update(JSON.stringify([userId, clientId])).digest("hex");
  return [hash.slice(0, 8), hash.slice(8, 12), `8${hash.slice(13, 16)}`, `8${hash.slice(17, 20)}`, hash.slice(20, 32)].join("-");
}

function refuse(socket: Duplex, status: string) {
  if (socket.destroyed) return;
  socket.once("finish", () => socket.destroy());
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

function isAbout(event: LiveEvent, documentId: string, ownerId: string): boolean {
  const { entityId, details } = event.payload;
  if (event.type !== "activity.logged") return false;
  return entityId === ownerId || (details as { documentId?: unknown } | null | undefined)?.documentId === documentId;
}

function canChangeAccess(event: LiveEvent, ownerId: string): boolean {
  if (event.type !== "activity.logged") return false;
  const { entityId, action } = event.payload;
  return entityId === ownerId || ACCESS_ACTION.test(String(action ?? ""));
}

export function setupDocumentLiveWebSocketServer(
  server: HttpServer,
  db: Db,
  options: Parameters<typeof authorizeUpgrade>[3],
) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: DOCUMENT_LIVE_MAX_MESSAGE_BYTES });
  const accessService = documentLiveAccessService(db);
  const connections = new Map<WebSocket, Connection>();
  let pingTimer: ReturnType<typeof setInterval> | null = null;

  const startPinging = () => {
    pingTimer ??= setInterval(() => {
      for (const connection of connections.values()) {
        if (!connection.isAlive) {
          connection.socket.terminate();
          continue;
        }
        connection.isAlive = false;
        connection.socket.ping();
      }
    }, PING_INTERVAL_MS);
    pingTimer.unref?.();
  };

  function connect(socket: WebSocket, context: UpgradeContext, access: DocumentLiveAccess, documentId: string) {
    const { companyId, actor } = context;
    const userId = actor.userId ?? context.actorId;
    const connection: Connection = {
      socket, access, member: null, checkedAt: Date.now(), isStale: false, isAlive: true,
    };
    connections.set(socket, connection);
    startPinging();
    const lease = documentLiveRooms.open(companyId, documentId, (room) => watchHead(room));
    const { room } = lease;

    function watchHead(watched: DocumentLiveRoom) {
      let isReading = false;
      let isDue = false;
      const read = async () => {
        if (isReading) {
          isDue = true;
          return;
        }
        isReading = true;
        try {
          do {
            isDue = false;
            const head = await accessService.readHead(companyId, documentId);
            if (head) watched.noteDocument(head);
            else watched.closeAll("document deleted");
          } while (isDue);
        } catch (error) {
          logger.warn({ err: error, documentId }, "could not read the state of a live document");
        } finally {
          isReading = false;
        }
      };
      void trackIdleWork(read());
      return subscribeCompanyLiveEvents(companyId, (event) => {
        if (isAbout(event, documentId, access.owner.id)) void trackIdleWork(read());
      });
    }

    const unsubscribe = subscribeCompanyLiveEvents(companyId, (event) => {
      if (canChangeAccess(event, access.owner.id)) connection.isStale = true;
    });

    let checking: Promise<void> | null = null;
    let held: string[] = [];
    let heldLength = 0;

    const check = async () => {
      try {
        do {
          connection.isStale = false;
          const next = await accessService.readAccess(companyId, documentId, actor);
          connection.checkedAt = Date.now();
          if (!next) {
            socket.close(1008, "access ended");
            return;
          }
          connection.access = next;
          if (connection.member) room.setCanWrite(connection.member, next.canWrite);
        } while (connection.isStale);
      } catch (error) {
        logger.warn({ err: error, documentId }, "could not check access to a live document");
        socket.close(1011, "access check failed");
      } finally {
        checking = null;
        const texts = held;
        held = [];
        heldLength = 0;
        for (const text of texts) transmit(text);
      }
    };

    const ensureAccess = (): Promise<void> | null => {
      if (!checking && (connection.isStale || Date.now() - connection.checkedAt >= ACCESS_TTL_MS)) {
        checking = trackIdleWork(check());
      }
      return checking;
    };

    const transmit = (text: string) => {
      if (socket.readyState === socket.OPEN) socket.send(text);
    };

    const send = (text: string) => {
      if (socket.readyState !== socket.OPEN) return;
      if (socket.bufferedAmount + heldLength > MAX_BUFFERED_BYTES) {
        socket.close(1013, "too slow");
        return;
      }
      if (ensureAccess()) {
        held.push(text);
        heldLength += Buffer.byteLength(text);
        return;
      }
      transmit(text);
    };

    const person = accessService.readPerson(userId);
    person.catch(() => undefined);

    async function handle(message: DocumentLiveClientMessage) {
      const { member } = connection;
      if (message.type === "join") {
        const { name, imageUrl } = await person;
        if (socket.readyState !== socket.OPEN) return;
        if (member) room.leave(member);
        connection.member = {
          peer: {
            id: peerIdOf(userId, message.clientId),
            userId,
            name: userId === "local-board" ? "Local user" : name,
            imageUrl,
            color: member?.peer.color ?? room.freeColor(),
            mode: message.mode,
          },
          schema: message.schema,
          canWrite: connection.access.canWrite,
          at: message.at,
          isWaiting: true,
          selection: null,
          lastStepAt: 0,
          send,
          close: (reason) => socket.close(4000, reason),
        };
        room.join(connection.member);
        return;
      }
      if (!member) return;
      switch (message.type) {
        case "steps":
          room.receiveSteps(member, message);
          return;
        case "presence":
          room.updatePresence(member, message);
          return;
        case "snapshot":
          room.takeSnapshot(member, message.version, message.doc);
          return;
        case "seed":
        case "include": {
          const revision = await accessService.readRevision(companyId, documentId, message.revisionId);
          if (!revision) {
            socket.close(4001, "unknown revision");
            return;
          }
          if (message.type === "seed") {
            const head = await accessService.readHead(companyId, documentId);
            if (head) room.noteDocument(head);
            room.seed(member, message, revision);
          } else room.include(member, message.version, revision);
        }
      }
    }

    let queued = 0;
    let queuedBytes = 0;
    let queue: Promise<void> = Promise.resolve();
    socket.on("message", (data, isBinary) => {
      if (isBinary) {
        socket.close(1003, "text messages required");
        return;
      }
      const text = data.toString();
      const bytes = Buffer.byteLength(text);
      if (queued >= MAX_QUEUED_MESSAGES || queuedBytes + bytes > MAX_QUEUED_BYTES) {
        socket.close(1013, "too many messages");
        return;
      }
      let input: unknown;
      try {
        input = JSON.parse(text);
      } catch {
        socket.close(1007, "invalid message");
        return;
      }
      const parsed = documentLiveClientMessageSchema.safeParse(input);
      if (!parsed.success) {
        socket.close(1007, "invalid message");
        return;
      }
      queued += 1;
      queuedBytes += bytes;
      queue = queue
        .then(ensureAccess)
        .then(() => (socket.readyState === socket.OPEN ? handle(parsed.data) : undefined))
        .catch((error) => {
          logger.warn({ err: error, documentId }, "live document message failed");
          socket.close(1011, "message failed");
        })
        .finally(() => {
          queued -= 1;
          queuedBytes -= bytes;
        });
    });
    socket.on("pong", () => {
      connection.isAlive = true;
    });
    socket.on("error", (error) => logger.warn({ err: error, documentId }, "live document socket error"));
    socket.on("close", () => {
      unsubscribe();
      connections.delete(socket);
      if (connection.member) room.leave(connection.member);
      connection.member = null;
      lease.release();
      if (connections.size === 0 && pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
    });
  }

  server.on("upgrade", (request: UpgradeRequest, socket, head) => {
    if (request.paperclipWebSocketHandled) return;
    const target = readTarget(request.url);
    if (!target) return;
    request.paperclipWebSocketHandled = true;
    const onError = () => socket.destroy();
    socket.on("error", onError);
    void trackIdleWork((async () => {
      const context = await authorizeUpgrade(db, request, target.companyId, options);
      const access = context && await accessService.readAccess(target.companyId, target.documentId, context.actor);
      if (!context || !access) {
        refuse(socket, "403 Forbidden");
        return;
      }
      if (socket.destroyed) return;
      socket.off("error", onError);
      wss.handleUpgrade(request, socket, head, (client) => connect(client, context, access, target.documentId));
    })()).catch((error) => {
      logger.error({ err: error }, "live document connection failed");
      refuse(socket, "500 Internal Server Error");
    });
  });

  return {
    close: () => {
      for (const { socket } of connections.values()) socket.close(1012, "Server restarting");
      if (pingTimer) clearInterval(pingTimer);
      pingTimer = null;
      wss.close();
    },
  };
}
