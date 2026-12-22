import express from "express";
import request from "supertest";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createDb,
  DEFAULT_DATABASE_POOL_MAX,
  livenessDb,
  type Db,
} from "@paperclipai/db";
import { healthRoutes } from "../routes/health.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

describeEmbeddedPostgres("concurrent load pool & /api/health contention", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  const clientsToClose: Db[] = [];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-concurrent-load-");
  }, 60_000);

  afterAll(async () => {
    await Promise.all(clientsToClose.map((client) => client.$client.end({ timeout: 1 }).catch(() => undefined)));
    await tempDb?.cleanup();
  }, 30_000);

  function openClient(maxConnections?: number): Db {
    const db = createDb(
      tempDb.connectionString,
      maxConnections === undefined ? undefined : { maxConnections },
    );
    clientsToClose.push(db);
    return db;
  }

  it("defaults the primary pool above 12 concurrent runs so a 12-run burst no longer queues primary queries behind postgres.js max=10", async () => {
    const legacySmallPool = openClient(10);
    const defaultPool = openClient();

    expect(defaultPool.$client.options.max).toBe(DEFAULT_DATABASE_POOL_MAX);
    expect(DEFAULT_DATABASE_POOL_MAX).toBeGreaterThanOrEqual(25);

    const sleepSeconds = 0.25;
    const holdTransactions = (db: Db, count: number) =>
      Array.from({ length: count }, () =>
        db.transaction(async (tx) => {
          await tx.execute(sql`SELECT pg_sleep(${sleepSeconds})`);
        }),
      );

    // Reproduce the old 10-connection default under 12 concurrent transactions:
    // the 13th query must queue behind the 10 busy slots.
    const legacyHolders = holdTransactions(legacySmallPool, 12);
    await new Promise((resolve) => setTimeout(resolve, 40));
    const legacyStart = performance.now();
    await legacySmallPool.execute(sql`SELECT 1`);
    const legacyProbeMs = performance.now() - legacyStart;
    await Promise.all(legacyHolders);
    expect(legacyProbeMs).toBeGreaterThanOrEqual(150);

    // With the new default pool (DEFAULT_DATABASE_POOL_MAX = 25), 12 concurrent
    // transactions leave 13 free slots, so the 13th query runs immediately.
    const defaultHolders = holdTransactions(defaultPool, 12);
    await new Promise((resolve) => setTimeout(resolve, 40));
    const defaultStart = performance.now();
    await defaultPool.execute(sql`SELECT 1`);
    const defaultProbeMs = performance.now() - defaultStart;
    await Promise.all(defaultHolders);
    expect(defaultProbeMs).toBeLessThan(120);
  }, 30_000);

  it("serves unauthenticated and authenticated GET /health via livenessDb without queuing even when the primary pool is 100% saturated", async () => {
    const saturatedDb = openClient(10);
    const cloudEnv = {
      PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "tenant-token",
      PAPERCLIP_PRIMARY_HOST: "acme.paperclip.app",
    };

    const app = express();
    app.use((req, _res, next) => {
      if (req.get("x-test-actor") === "board") {
        (req as express.Request & { actor?: { type: string } }).actor = { type: "board" };
      }
      next();
    });
    app.use(
      "/health",
      healthRoutes(saturatedDb, {
        deploymentMode: "authenticated",
        deploymentExposure: "private",
        authReady: true,
        companyDeletionEnabled: true,
        runtimeEnv: cloudEnv,
      }),
    );

    // Warm the liveness pool once so TCP handshake latency is excluded from the contention check.
    const warmup = await request(app).get("/health");
    expect(warmup.status).toBe(200);

    // Saturate every slot of the primary pool for 300ms.
    const holders = Array.from({ length: 12 }, () =>
      saturatedDb.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_sleep(0.30)`);
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 40));

    const publicStart = performance.now();
    const publicRes = await request(app).get("/health");
    const publicMs = performance.now() - publicStart;

    const authStart = performance.now();
    const authRes = await request(app).get("/health").set("x-test-actor", "board");
    const authMs = performance.now() - authStart;

    await Promise.all(holders);

    expect(publicRes.status).toBe(200);
    expect(publicRes.body.status).toBe("ok");
    expect(publicMs).toBeLessThan(120);

    expect(authRes.status).toBe(200);
    expect(authRes.body.status).toBe("ok");
    expect(authMs).toBeLessThan(120);
  }, 30_000);

  it("closes the lazily created livenessDb pool when the owner db ends", async () => {
    const db = createDb(tempDb.connectionString);
    const live = livenessDb(db);
    await live.execute(sql`SELECT 1`);
    await db.$client.end({ timeout: 1 });
    await expect(live.$client`SELECT 1`).rejects.toMatchObject({ code: "CONNECTION_ENDED" });
  }, 15_000);
});
