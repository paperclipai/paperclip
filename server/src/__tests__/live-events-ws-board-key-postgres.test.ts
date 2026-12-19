import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { WebSocket } from "ws";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agentApiKeys, agents, authUsers, boardApiKeys, companies, companyMemberships, companySkills, createDb, instanceUserRoles, type Db,
} from "@paperclipai/db";
import { setupLiveEventsWebSocketServer } from "../realtime/live-events-ws.js";
import { publishLiveEvent } from "../services/live-events.js";
import { createAgentApiToken, createBoardApiToken, hashBearerToken } from "../services/board-auth.js";
import { invalidateInstanceAdminReadCache } from "../services/membership-read-cache.js";
import { startRecoveryPostgres } from "./helpers/recovery-postgres.js";

describe("live-events websocket with board API keys", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: Db;
  let server: Server;
  let wss: ReturnType<typeof setupLiveEventsWebSocketServer>;
  let port: number;
  const sockets: WebSocket[] = [];

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("live-events-ws-board-key-");
    db = createDb(temporary.connectionString);
    server = createServer();
    wss = setupLiveEventsWebSocketServer(server, db, { deploymentMode: "authenticated" });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    port = (server.address() as AddressInfo).port;
  }, 120_000);

  afterEach(() => {
    for (const socket of sockets.splice(0)) socket.terminate();
  });

  afterAll(async () => {
    wss?.close();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    await temporary?.cleanup();
  });

  async function seedCompany() {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Board key company", issuePrefix: `BK${companyId.slice(0, 4).toUpperCase()}` });
    return companyId;
  }

  async function seedUser(memberOf: string[]) {
    const userId = `user-${randomUUID()}`;
    const now = new Date();
    await db.insert(authUsers).values({ id: userId, name: "Board user", email: `${userId}@example.com`, createdAt: now, updatedAt: now });
    for (const companyId of memberOf) {
      await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId, status: "active", membershipRole: "owner" });
    }
    return userId;
  }

  async function seedBoardKey(userId: string, values: Partial<typeof boardApiKeys.$inferInsert> = {}) {
    const token = createBoardApiToken();
    const [key] = await db.insert(boardApiKeys).values({ userId, name: "mobile", keyHash: hashBearerToken(token), ...values }).returning();
    return { token, keyId: key.id };
  }

  function connect(companyId: string, token: string) {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/api/companies/${companyId}/events/ws`, {
      headers: { authorization: `Bearer ${token}` },
    });
    sockets.push(socket);
    const messages: Array<{ type: string; payload: Record<string, unknown> }> = [];
    socket.on("message", bytes => messages.push(JSON.parse(bytes.toString())));
    const outcome = new Promise<{ opened: true } | { opened: false; status: number }>((resolve) => {
      socket.once("open", () => resolve({ opened: true }));
      socket.once("unexpected-response", (_req, res) => resolve({ opened: false, status: res.statusCode ?? 0 }));
      socket.once("error", () => resolve({ opened: false, status: 0 }));
    });
    return { socket, messages, outcome };
  }

  async function received(companyId: string, messages: Array<{ payload: Record<string, unknown> }>) {
    const marker = randomUUID();
    publishLiveEvent({ companyId, type: "agent.status", payload: { agentId: marker, status: "idle" } });
    try {
      await expect.poll(() => messages.some(message => message.payload.agentId === marker), { timeout: 2_000 }).toBe(true);
      return true;
    } catch {
      return false;
    }
  }

  async function receivedRecentTasks(companyId: string, userId: string, messages: Array<{ payload: Record<string, unknown> }>) {
    const marker = randomUUID();
    publishLiveEvent({ companyId, type: "activity.logged", payload: {
      action: "recent_tasks.viewed", entityType: "issue", entityId: marker, details: { userId },
    } });
    try {
      await expect.poll(() => messages.some(message => message.payload.entityId === marker), { timeout: 2_000 }).toBe(true);
      return true;
    } catch {
      return false;
    }
  }

  it("accepts a board key of a company member and delivers events", async () => {
    const companyId = await seedCompany();
    const userId = await seedUser([companyId]);
    const { token, keyId } = await seedBoardKey(userId);

    const { messages, outcome } = connect(companyId, token);

    expect(await outcome).toEqual({ opened: true });
    expect(await received(companyId, messages)).toBe(true);
    const [key] = await db.select().from(boardApiKeys).where(eq(boardApiKeys.id, keyId));
    expect(key.lastUsedAt).not.toBeNull();
  });

  it("stops delivery once the board key is revoked", async () => {
    const companyId = await seedCompany();
    const userId = await seedUser([companyId]);
    const { token, keyId } = await seedBoardKey(userId);
    const { messages, outcome } = connect(companyId, token);
    expect(await outcome).toEqual({ opened: true });
    expect(await received(companyId, messages)).toBe(true);
    expect(await receivedRecentTasks(companyId, userId, messages)).toBe(true);

    await db.update(boardApiKeys).set({ revokedAt: new Date() }).where(eq(boardApiKeys.id, keyId));

    expect(await received(companyId, messages)).toBe(false);
    expect(await receivedRecentTasks(companyId, userId, messages)).toBe(false);
  });

  it("stops delivery once instance admin rights are removed from an open socket", async () => {
    const companyId = await seedCompany();
    const userId = await seedUser([]);
    await db.insert(instanceUserRoles).values({ userId, role: "instance_admin" });
    const { token } = await seedBoardKey(userId);
    const { messages, outcome } = connect(companyId, token);
    expect(await outcome).toEqual({ opened: true });
    expect(await received(companyId, messages)).toBe(true);

    await db.delete(instanceUserRoles).where(eq(instanceUserRoles.userId, userId));
    invalidateInstanceAdminReadCache(db, userId);

    expect(await received(companyId, messages)).toBe(false);
  });

  it("delivers skill notices to an instance admin without company membership", async () => {
    const companyId = await seedCompany();
    const userId = await seedUser([]);
    await db.insert(instanceUserRoles).values({ userId, role: "instance_admin" });
    const [skill] = await db.insert(companySkills).values({
      companyId, key: `skill-${randomUUID()}`, slug: "skill", name: "Skill", markdown: "# Skill",
    }).returning();
    const { token } = await seedBoardKey(userId);
    const { messages, outcome } = connect(companyId, token);
    expect(await outcome).toEqual({ opened: true });

    publishLiveEvent({ companyId, type: "activity.logged", payload: {
      action: "company_skill.updated", entityType: "company_skill", entityId: skill.id,
    } });

    await expect.poll(() => messages.some(message => message.payload.entityId === skill.id), { timeout: 2_000 }).toBe(true);
  });

  it("refuses a revoked board key", async () => {
    const companyId = await seedCompany();
    const userId = await seedUser([companyId]);
    const { token } = await seedBoardKey(userId, { revokedAt: new Date() });

    expect(await connect(companyId, token).outcome).toEqual({ opened: false, status: 403 });
  });

  it("refuses an expired board key", async () => {
    const companyId = await seedCompany();
    const userId = await seedUser([companyId]);
    const { token } = await seedBoardKey(userId, { expiresAt: new Date(Date.now() - 60_000) });

    expect(await connect(companyId, token).outcome).toEqual({ opened: false, status: 403 });
  });

  it("refuses a board key of a user outside the company", async () => {
    const companyId = await seedCompany();
    const otherCompanyId = await seedCompany();
    const userId = await seedUser([otherCompanyId]);
    const { token } = await seedBoardKey(userId);

    expect(await connect(companyId, token).outcome).toEqual({ opened: false, status: 403 });
  });

  it("refuses a board key restricted to another company", async () => {
    const companyId = await seedCompany();
    const otherCompanyId = await seedCompany();
    const userId = await seedUser([companyId, otherCompanyId]);
    const { token } = await seedBoardKey(userId, { companyId: otherCompanyId });

    expect(await connect(companyId, token).outcome).toEqual({ opened: false, status: 403 });
  });

  it("refuses a board key with scopes", async () => {
    const companyId = await seedCompany();
    const userId = await seedUser([companyId]);
    const { token } = await seedBoardKey(userId, { scopes: {} as never });

    expect(await connect(companyId, token).outcome).toEqual({ opened: false, status: 403 });
  });

  it("still accepts an agent key", async () => {
    const companyId = await seedCompany();
    const userId = await seedUser([companyId]);
    const [agent] = await db.insert(agents).values({ companyId, name: "Agent", adapterType: "process" }).returning();
    const token = createAgentApiToken();
    await db.insert(agentApiKeys).values({ agentId: agent.id, companyId, name: "agent", keyHash: hashBearerToken(token), responsibleUserId: userId });

    const { messages, outcome } = connect(companyId, token);

    expect(await outcome).toEqual({ opened: true });
    expect(await received(companyId, messages)).toBe(true);
  });
});
