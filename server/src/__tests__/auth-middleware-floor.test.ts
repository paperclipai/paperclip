import { createHash, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  agentApiKeys,
  agents,
  authUsers,
  boardApiKeys,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  instanceUserRoles,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { boardApiKeyAuthenticationQuery, boardAuthService } from "../services/board-auth.js";
import { healthRoutes } from "../routes/health.js";
import { createLocalAgentJwt } from "../agent-auth-jwt.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

describePostgres("auth middleware and health per-request floor", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db!: ReturnType<typeof createDb>;
  let meter!: ReturnType<typeof meterDatabaseStatements>;
  const originalJwtSecret = process.env.PAPERCLIP_AGENT_JWT_SECRET;
  const originalInstanceId = process.env.PAPERCLIP_INSTANCE_ID;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-auth-floor-");
    db = createDb(tempDb.connectionString);
    meter = meterDatabaseStatements(db, tempDb.connectionString);
    process.env.PAPERCLIP_AGENT_JWT_SECRET = "auth-floor-test-secret";
    delete process.env.PAPERCLIP_INSTANCE_ID;
  }, 60_000);

  afterAll(async () => {
    if (originalJwtSecret === undefined) delete process.env.PAPERCLIP_AGENT_JWT_SECRET;
    else process.env.PAPERCLIP_AGENT_JWT_SECRET = originalJwtSecret;
    if (originalInstanceId === undefined) delete process.env.PAPERCLIP_INSTANCE_ID;
    else process.env.PAPERCLIP_INSTANCE_ID = originalInstanceId;
    meter?.uninstall();
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  async function seedUserAndCompany() {
    const companyId = randomUUID();
    const userId = randomUUID();
    const now = new Date();
    await db.insert(authUsers).values({
      id: userId,
      name: "Floor User",
      email: `${userId}@example.invalid`,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(companies).values({
      id: companyId,
      name: "Floor Company",
      issuePrefix: `F${companyId.slice(0, 6).toUpperCase()}`,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: "owner",
    });
    return { companyId, userId };
  }

  function createAuthApp() {
    const app = express();
    app.use(express.json());
    app.use(actorMiddleware(db, { deploymentMode: "authenticated", resolveSession: async () => null }));
    app.get("/actor", (req, res) => {
      res.json(req.actor);
    });
    app.use(
      "/api/health",
      healthRoutes(db, {
        deploymentMode: "authenticated",
        deploymentExposure: "private",
        authReady: true,
        companyDeletionEnabled: false,
        runtimeEnv: {
          PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "tenant-token",
          PAPERCLIP_PRIMARY_HOST: "floor.paperclip.app",
        },
      }),
    );
    app.use(errorHandler);
    return app;
  }

  async function measure<T>(run: () => Promise<T>) {
    const before = meter.read();
    meter.startLog();
    const result = await run();
    const statements = meter.stopLog();
    const after = meter.read();
    return {
      result,
      statements,
      statementCount: after.statements - before.statements,
      waits: after.waits - before.waits,
    };
  }

  it("reduces board API key auth to 1 SQL and 1 RTT while preserving revocation, expiry, and role parity", async () => {
    const { companyId, userId } = await seedUserAndCompany();
    const service = boardAuthService(db);
    const created = await service.createNamedBoardApiKey({
      userId,
      name: "Floor Board Key",
    });
    const app = createAuthApp();

    const cold = await measure(() =>
      request(app).get("/actor").set("Authorization", `Bearer ${created.token}`).expect(200),
    );
    expect(cold.result.body).toMatchObject({
      type: "board",
      userId,
      userName: "Floor User",
      userEmail: `${userId}@example.invalid`,
      companyIds: [companyId],
      isInstanceAdmin: false,
      source: "board_key",
      keyId: created.id,
    });
    expect(cold.statements.filter((entry) => /^\s*select\b/i.test(entry.sql))).toHaveLength(1);
    expect(cold.statementCount).toBeLessThanOrEqual(2);

    const warm = await measure(() =>
      request(app).get("/actor").set("Authorization", `Bearer ${created.token}`).expect(200),
    );
    expect(warm.result.body).toEqual(cold.result.body);
    expect(warm.statementCount).toBe(1);
    expect(warm.waits).toBeLessThanOrEqual(1);

    const otherAdmin = await seedUserAndCompany();
    await db.insert(instanceUserRoles).values({ userId: otherAdmin.userId, role: "instance_admin" });
    const stillNonAdmin = await request(app)
      .get("/actor")
      .set("Authorization", `Bearer ${created.token}`)
      .expect(200);
    expect(stillNonAdmin.body.isInstanceAdmin).toBe(false);

    await db.insert(instanceUserRoles).values({ userId, role: "instance_admin" });
    const elevated = await request(app)
      .get("/actor")
      .set("Authorization", `Bearer ${created.token}`)
      .expect(200);
    expect(elevated.body.isInstanceAdmin).toBe(true);

    await db.delete(instanceUserRoles).where(eq(instanceUserRoles.userId, userId));
    const demoted = await request(app)
      .get("/actor")
      .set("Authorization", `Bearer ${created.token}`)
      .expect(200);
    expect(demoted.body.isInstanceAdmin).toBe(false);

    await db
      .update(companyMemberships)
      .set({ status: "suspended" })
      .where(eq(companyMemberships.principalId, userId));
    const suspended = await request(app)
      .get("/actor")
      .set("Authorization", `Bearer ${created.token}`)
      .expect(200);
    expect(suspended.body.companyIds).toEqual([]);

    await db
      .update(companyMemberships)
      .set({ status: "active" })
      .where(eq(companyMemberships.principalId, userId));

    await db
      .update(boardApiKeys)
      .set({ revokedAt: new Date() })
      .where(eq(boardApiKeys.id, created.id));
    await request(app)
      .get("/actor")
      .set("Authorization", `Bearer ${created.token}`)
      .expect(401);

    const shortLived = await service.createNamedBoardApiKey({
      userId,
      name: "Short Lived Board Key",
      expiresAt: new Date(Date.now() + 80),
    });
    await request(app)
      .get("/actor")
      .set("Authorization", `Bearer ${shortLived.token}`)
      .expect(200);
    await new Promise((resolve) => setTimeout(resolve, 110));
    await request(app)
      .get("/actor")
      .set("Authorization", `Bearer ${shortLived.token}`)
      .expect(401);
  });

  it("reduces agent API key auth SQL and RTT waves while preserving revocation and agent status checks", async () => {
    const { companyId, userId } = await seedUserAndCompany();
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Floor Agent",
      adapterType: "process",
      status: "idle",
      permissions: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: false, intervalSec: 0 } },
    });
    const token = `pcp_${randomUUID().replace(/-/g, "")}`;
    const [keyRow] = await db
      .insert(agentApiKeys)
      .values({
        companyId,
        agentId,
        name: "Floor Agent Key",
        keyHash: hashToken(token),
        responsibleUserId: userId,
      })
      .returning();
    const app = createAuthApp();

    const cold = await measure(() =>
      request(app).get("/actor").set("Authorization", `Bearer ${token}`).expect(200),
    );
    expect(cold.result.body).toMatchObject({
      type: "agent",
      agentId,
      companyId,
      keyId: keyRow.id,
      onBehalfOfUserId: userId,
      source: "agent_key",
    });
    expect(cold.waits).toBeLessThanOrEqual(2);

    const warm = await measure(() =>
      request(app).get("/actor").set("Authorization", `Bearer ${token}`).expect(200),
    );
    expect(warm.result.body).toEqual(cold.result.body);
    expect(warm.statementCount).toBeLessThanOrEqual(1);
    expect(warm.waits).toBeLessThanOrEqual(1);

    await db.update(agents).set({ status: "terminated" }).where(eq(agents.id, agentId));
    await request(app).get("/actor").set("Authorization", `Bearer ${token}`).expect(401);
  });

  it("parallelizes agent JWT authentication queries and authenticated health queries", async () => {
    const { companyId, userId } = await seedUserAndCompany();
    const agentId = randomUUID();
    const runId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Floor JWT Agent",
      adapterType: "process",
      status: "running",
      permissions: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: false, intervalSec: 0 } },
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "on_demand",
      triggerDetail: "manual",
      status: "running",
      responsibleUserId: userId,
      contextSnapshot: {},
      resultJson: {},
    });
    const jwt = createLocalAgentJwt(agentId, companyId, "process", runId, userId);
    expect(jwt).toBeTruthy();

    const app = createAuthApp();
    await request(app).get("/actor").set("Authorization", `Bearer ${jwt}`).expect(200);
    const warmJwt = await measure(() =>
      request(app).get("/actor").set("Authorization", `Bearer ${jwt}`).expect(200),
    );
    expect(warmJwt.result.body).toMatchObject({
      type: "agent",
      agentId,
      companyId,
      runId,
      onBehalfOfUserId: userId,
      source: "agent_jwt",
    });
    expect(warmJwt.waits).toBeLessThanOrEqual(2);

    const boardKey = await boardAuthService(db).createNamedBoardApiKey({
      userId,
      name: "Health Board Key",
    });
    await request(app).get("/api/health").set("Authorization", `Bearer ${boardKey.token}`).expect(200);
    const warmHealth = await measure(() =>
      request(app).get("/api/health").set("Authorization", `Bearer ${boardKey.token}`).expect(200),
    );
    expect(warmHealth.result.body).toMatchObject({
      status: "ok",
      nativeRecovery: {},
    });
    expect(warmHealth.waits).toBeLessThanOrEqual(2);
  });

  it("keeps board API key auth query on key_hash index under force_generic_plan", async () => {
    const { userId } = await seedUserAndCompany();
    const created = await boardAuthService(db).createNamedBoardApiKey({
      userId,
      name: "Explain Board Key",
    });
    const fillerRows = Array.from({ length: 500 }, (_, index) => ({
      userId,
      name: `Filler Key ${index}`,
      keyHash: hashToken(`pcp_board_filler_${index}_${randomUUID()}`),
    }));
    await db.insert(boardApiKeys).values(fillerRows);
    await db.execute(sql`analyze board_api_keys`);

    const keyHash = hashToken(created.token);
    const planLines = await db.transaction(async (tx) => {
      await tx.execute(sql`set local plan_cache_mode = 'force_generic_plan'`);
      const productionQuery = boardApiKeyAuthenticationQuery(tx as unknown as typeof db, keyHash);
      const rows = await tx.execute<{ "QUERY PLAN": string }>(
        sql`explain (analyze, buffers) ${productionQuery.getSQL()}`,
      );
      return rows.map((row) => row["QUERY PLAN"]).join("\n");
    });
    expect(planLines).toContain("board_api_keys_key_hash_idx");
    expect(planLines).not.toMatch(/Seq Scan on board_api_keys/);
  });
});
