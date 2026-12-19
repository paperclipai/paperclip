import { createHash, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentApiKeys, agents, authUsers, boardApiKeys, companies, companyMemberships, createDb, instanceUserRoles, type Db,
} from "@paperclipai/db";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { companyRoutes } from "../routes/companies.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const CLOUD_TOKEN = "synthetic-company-lifecycle-token";
const hash = (token: string) => createHash("sha256").update(token).digest("hex");

/** Requests pass through the real actor middleware, so roles come from saved memberships. */
(support.supported ? describe : describe.skip)("company deletion and archive roles", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("company-lifecycle-roles-");
    db = createDb(database.connectionString);
  }, 120_000);
  afterEach(() => { delete process.env.PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN; });
  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  }, 60_000);

  function app(opts: { local?: boolean; companyDeletionDisabled?: boolean } = {}) {
    const server = express();
    server.use(express.json());
    server.use(actorMiddleware(db, opts.local
      ? { deploymentMode: "local_trusted", localAgentProcessBoundary: {
          classify: async () => "operator", grantsImplicitBoard: async () => true,
        } }
      : { deploymentMode: "authenticated", resolveSession: async (req) => {
          const id = req.header("x-test-session");
          return id ? { session: { id: `session-${id}` }, user: { id, name: "User", email: `${id}@example.test` } } as never : null;
        } }));
    server.use("/api/companies", companyRoutes(db, undefined, { companyDeletionDisabled: opts.companyDeletionDisabled }));
    server.use(errorHandler);
    return server;
  }

  async function company() {
    const id = randomUUID();
    await db.insert(companies).values({ id, name: "Acme", issuePrefix: `T${id.replaceAll("-", "").slice(0, 8).toUpperCase()}` });
    return id;
  }
  async function user(companyId: string | null, membershipRole: string | null, instanceAdmin = false) {
    const id = randomUUID();
    await db.insert(authUsers).values({ id, name: "User", email: `${id}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    if (companyId) await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: id, membershipRole, status: "active" });
    if (instanceAdmin) await db.insert(instanceUserRoles).values({ userId: id, role: "instance_admin" });
    return id;
  }
  async function boardKey(userId: string, companyId?: string) {
    const token = `board-${randomUUID()}`;
    await db.insert(boardApiKeys).values({ userId, companyId, name: "Key", keyHash: hash(token) });
    return { authorization: `Bearer ${token}` };
  }
  const status = async (id: string) =>
    (await db.select({ status: companies.status }).from(companies).where(eq(companies.id, id)))[0]?.status ?? "deleted";

  type Operation = "delete" | "archive" | "patch-archive";
  const send = (server: express.Express, operation: Operation, companyId: string, headers: Record<string, string> = {}) => {
    const path = `/api/companies/${companyId}`;
    const call = operation === "delete" ? request(server).delete(path)
      : operation === "archive" ? request(server).post(`${path}/archive`).send({})
      : request(server).patch(path).send({ status: "archived" });
    return call.set(headers);
  };

  const roles: Array<[string | null, Operation, boolean]> = [];
  for (const role of ["owner", "admin", "operator", "member", "viewer", null]) {
    roles.push([role, "delete", role === "owner"]);
    for (const operation of ["archive", "patch-archive"] as const) roles.push([role, operation, role === "owner" || role === "admin"]);
  }
  it.each(roles)("role %s, %s: allowed=%s for a session and for the user's board key", async (role, operation, allowed) => {
    for (const credential of ["session", "board key"]) {
      const companyId = await company();
      const userId = await user(companyId, role);
      const headers = credential === "session" ? { "x-test-session": userId } : await boardKey(userId);
      const response = await send(app(), operation, companyId, headers as Record<string, string>);
      expect(response.status, `${credential}: ${JSON.stringify(response.body)}`).toBe(allowed ? 200 : 403);
      expect(await status(companyId)).toBe(allowed ? (operation === "delete" ? "deleted" : "archived") : "active");
    }
  });

  it("names the role a person needs", async () => {
    const companyId = await company();
    const headers = { "x-test-session": await user(companyId, "member") };
    expect((await send(app(), "delete", companyId, headers)).body.error).toBe("Only an organization owner can delete this organization.");
    expect((await send(app(), "archive", companyId, headers)).body.error).toBe("Only an organization owner or admin can archive or restore this organization.");
  });

  it("requires the archive role to restore an archived company by any status change", async () => {
    for (const status of ["active", "paused"]) {
      const companyId = await company();
      await db.update(companies).set({ status: "archived" }).where(eq(companies.id, companyId));
      const restore = async (role: string) => request(app()).patch(`/api/companies/${companyId}`)
        .set({ "x-test-session": await user(companyId, role) }).send({ status });
      expect((await restore("member")).status).toBe(403);
      expect((await restore("admin")).status).toBe(200);
    }
  });

  it("does not let a member restore an archived company through emergency stop", async () => {
    const companyId = await company();
    const headers = { "x-test-session": await user(companyId, "member") };
    const stop = () => request(app()).post(`/api/companies/${companyId}/emergency-stop`).set(headers).send({});
    await db.update(companies).set({ status: "archived" }).where(eq(companies.id, companyId));
    await stop().expect(403);
    expect(await status(companyId)).toBe("archived");
    await db.update(companies).set({ status: "active" }).where(eq(companies.id, companyId));
    await stop().expect(200);
  });

  it.each(["patch", "emergency-stop"])("refuses a member's %s when the company is archived during the request", async (operation) => {
    const companyId = await company();
    const headers = { "x-test-session": await user(companyId, "member") };
    let response!: Promise<request.Response>;
    await db.transaction(async (tx) => {
      await tx.update(companies).set({ status: "archived" }).where(eq(companies.id, companyId));
      response = (operation === "patch"
        ? request(app()).patch(`/api/companies/${companyId}`).set(headers).send({ status: "active" })
        : request(app()).post(`/api/companies/${companyId}/emergency-stop`).set(headers).send({})
      ).then((result) => result);
      // The route has read the old status once its write waits for this row lock.
      await vi.waitFor(async () => {
        const waiting = await db.execute(sql`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`);
        expect(waiting.length).toBeGreaterThan(0);
      }, { timeout: 15_000 });
    });
    expect((await response).status).toBe(409);
    expect(await status(companyId)).toBe("archived");
  });

  it("keeps ordinary updates available to members", async () => {
    const companyId = await company();
    const headers = { "x-test-session": await user(companyId, "member") };
    await request(app()).patch(`/api/companies/${companyId}`).set(headers).send({ description: "Updated" }).expect(200);
  });

  it.each([["owner", 200], ["admin", 200], ["member", 403], ["viewer", 403]] as const)(
    "role %s changing the issue prefix returns %s",
    async (role, expected) => {
      const companyId = await company();
      const headers = { "x-test-session": await user(companyId, role) };
      const prefix = `R${role.slice(0, 3).toUpperCase()}${expected === 200 ? "Y" : "N"}`;
      await request(app()).patch(`/api/companies/${companyId}`).set(headers).send({ issuePrefix: prefix }).expect(expected);
      const [row] = await db.select({ issuePrefix: companies.issuePrefix }).from(companies).where(eq(companies.id, companyId));
      expect(row?.issuePrefix === prefix).toBe(expected === 200);
    },
  );

  it("requires the role even when a member repeats the current issue prefix", async () => {
    const companyId = await company();
    await db.update(companies).set({ issuePrefix: "RSAME" }).where(eq(companies.id, companyId));
    const headers = { "x-test-session": await user(companyId, "member") };
    await request(app()).patch(`/api/companies/${companyId}`).set(headers).send({ issuePrefix: "RSAME" }).expect(403);
  });

  it("reads the current role after a demotion", async () => {
    const companyId = await company();
    const userId = await user(companyId, "owner");
    const key = await boardKey(userId);
    const server = app();
    await request(server).get(`/api/companies/${companyId}`).set(key).expect(200);
    const { accessService } = await import("../services/access.js");
    await accessService(db).ensureMembership(companyId, "user", userId, "member", "active");
    expect((await db.select().from(companyMemberships).where(and(
      eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalId, userId))))[0]?.membershipRole).toBe("member");
    await send(server, "delete", companyId, key).expect(403);
  });

  it("lets an instance admin manage a company that has no owner", async () => {
    for (const operation of ["delete", "archive"] as const) {
      const companyId = await company();
      await send(app(), operation, companyId, { "x-test-session": await user(companyId, "member") }).expect(403);
      await send(app(), operation, companyId, { "x-test-session": await user(companyId, null, true) }).expect(200);
    }
  });

  it("does not let a company-scoped key borrow instance admin authority", async () => {
    const companyId = await company();
    const userId = await user(companyId, "member", true);
    await send(app(), "delete", companyId, await boardKey(userId, companyId)).expect(403);
    await send(app(), "delete", companyId, await boardKey(userId)).expect(200);
  });

  it("refuses agents, including one acting for an owner", async () => {
    const companyId = await company();
    const responsibleUserId = await user(companyId, "owner");
    const [agent] = await db.insert(agents).values({ companyId, name: "CEO", role: "ceo", adapterType: "process" }).returning();
    const token = `agent-${randomUUID()}`;
    await db.insert(agentApiKeys).values({ companyId, agentId: agent!.id, name: "Key", keyHash: hash(token), responsibleUserId });
    for (const operation of ["delete", "archive", "patch-archive"] as const) {
      const response = await send(app(), operation, companyId, { authorization: `Bearer ${token}` });
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(await status(companyId)).toBe("active");
    }
  });

  it("keeps the local board working without any membership", async () => {
    for (const operation of ["delete", "archive", "patch-archive"] as const) {
      await send(app({ local: true }), operation, await company()).expect(200);
    }
  });

  it.each([["owner", 200], ["admin", 200], ["member", 403], ["support", 403]] as const)(
    "maps the Cloud %s role to the right deletion result", async (role, expected) => {
      process.env.PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN = CLOUD_TOKEN;
      const userId = randomUUID();
      const headers = {
        "x-paperclip-cloud-tenant-token": CLOUD_TOKEN, "x-paperclip-cloud-user-id": userId,
        "x-paperclip-cloud-user-email": `${userId}@example.test`, "x-paperclip-cloud-stack-id": `stack-${randomUUID()}`,
        "x-paperclip-cloud-stack-role": role,
      };
      const server = app();
      const list = await request(server).get("/api/companies?scope=accessible").set(headers).expect(200);
      await send(server, "delete", list.body[0].id, headers).expect(expected);
    });

  it("replaces a saved owner role when Cloud reports member", async () => {
    process.env.PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN = CLOUD_TOKEN;
    const userId = randomUUID();
    const headers = (role: string) => ({
      "x-paperclip-cloud-tenant-token": CLOUD_TOKEN, "x-paperclip-cloud-user-id": userId,
      "x-paperclip-cloud-user-email": `${userId}@example.test`, "x-paperclip-cloud-stack-id": `stack-${userId}`,
      "x-paperclip-cloud-stack-role": role,
    });
    const server = app();
    const list = await request(server).get("/api/companies?scope=accessible").set(headers("owner")).expect(200);
    await send(server, "delete", list.body[0].id, headers("member")).expect(403);
    const saved = await db.select().from(companyMemberships).where(eq(companyMemberships.principalId, userId));
    expect(saved.map((row) => row.membershipRole)).toEqual(["member"]);
  });

  it("refuses deletion for everyone when the operator turns it off", async () => {
    const companyId = await company();
    const owner = { "x-test-session": await user(companyId, "owner") };
    const response = await send(app({ companyDeletionDisabled: true }), "delete", companyId, owner).expect(403);
    expect(response.body.details?.code ?? response.body.code).toBe("company_deletion_disabled");
    await send(app({ local: true, companyDeletionDisabled: true }), "delete", companyId).expect(403);
    expect(await status(companyId)).toBe("active");
    await send(app({ companyDeletionDisabled: true }), "archive", companyId, owner).expect(200);
  });
});
