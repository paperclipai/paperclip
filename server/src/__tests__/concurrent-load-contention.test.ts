import express from "express";
import request from "supertest";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createDb,
  DEFAULT_DATABASE_POOL_MAX,
  healthDb,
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

/**
 * Opens `count` concurrent transactions, executes `SELECT 1` in each so every
 * transaction has deterministically acquired a live Postgres connection, and
 * holds all `count` connections open until `release()` is called.
 */
async function holdPoolConnections(db: Db, count: number): Promise<{ release: () => Promise<void> }> {
  let acquired = 0;
  let markAllAcquired!: () => void;
  const allAcquired = new Promise<void>((resolve) => {
    markAllAcquired = resolve;
  });
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });

  const holders = Array.from({ length: count }, () =>
    db.transaction(async (tx) => {
      await tx.execute(sql`SELECT 1`);
      acquired += 1;
      if (acquired === count) markAllAcquired();
      await gate;
    }),
  );

  await allAcquired;
  return {
    release: async () => {
      releaseGate();
      await Promise.all(holders);
    },
  };
}

function createHealthApp(db: Db, runtimeEnv: Record<string, string | undefined>) {
  const app = express();
  app.use((req, _res, next) => {
    if (req.get("x-test-actor") === "board") {
      (req as express.Request & { actor?: { type: string } }).actor = { type: "board" };
    }
    next();
  });
  app.use(
    "/health",
    healthRoutes(db, {
      deploymentMode: "authenticated",
      deploymentExposure: "private",
      authReady: true,
      companyDeletionEnabled: true,
      runtimeEnv,
    }),
  );
  return app;
}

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

  it("defaults the primary pool above 12 concurrent runs so a 12-run burst completes queries without queuing behind max=10", async () => {
    const legacySmallPool = openClient(10);
    const defaultPool = openClient();
    const controlPool = openClient(2);

    expect(defaultPool.$client.options.max).toBe(DEFAULT_DATABASE_POOL_MAX);
    expect(DEFAULT_DATABASE_POOL_MAX).toBeGreaterThanOrEqual(25);

    // Deterministically saturate all 10 slots of the old default pool: an 11th
    // primary query must remain blocked until the held transactions release.
    const legacyHold = await holdPoolConnections(legacySmallPool, 10);
    let legacyProbeDone = false;
    const legacyProbe = legacySmallPool.execute(sql`SELECT 1`).then(() => {
      legacyProbeDone = true;
    });
    try {
      // Round-trip on an independent control pool to flush the event loop and
      // confirm Postgres is responsive while the 10-slot pool stays blocked.
      await controlPool.execute(sql`SELECT 1`);
      expect(legacyProbeDone).toBe(false);
    } finally {
      await legacyHold.release();
    }
    await legacyProbe;
    expect(legacyProbeDone).toBe(true);

    // With the new default pool (DEFAULT_DATABASE_POOL_MAX = 25), 12 active
    // transactions leave 13 free slots, so the 13th query completes while all
    // 12 transactions remain held open.
    const defaultHold = await holdPoolConnections(defaultPool, 12);
    try {
      const result = await defaultPool.execute(sql`SELECT 1 AS ok`);
      expect(result).toHaveLength(1);
    } finally {
      await defaultHold.release();
    }
  }, 30_000);

  it("serves Cloud and self-hosted authenticated GET /health via healthDb even when the primary pool is 100% saturated", async () => {
    const saturatedDb = openClient(10);
    expect(healthDb(saturatedDb)).not.toBe(saturatedDb);
    expect(healthDb(saturatedDb)).not.toBe(livenessDb(saturatedDb));

    const cloudApp = createHealthApp(saturatedDb, {
      PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "tenant-token",
      PAPERCLIP_PRIMARY_HOST: "acme.paperclip.app",
    });
    const selfHostedApp = createHealthApp(saturatedDb, {});

    // Deterministically hold every slot of the primary pool open. Any query
    // dispatched onto `saturatedDb` would block until `hold.release()`, so
    // completing both Cloud and self-hosted health requests before release
    // proves zero primary-pool dependency.
    const hold = await holdPoolConnections(saturatedDb, 10);
    try {
      const [cloudPublic, cloudAuth, selfHostedPublic, selfHostedAuth] = await Promise.all([
        request(cloudApp).get("/health"),
        request(cloudApp).get("/health").set("x-test-actor", "board"),
        request(selfHostedApp).get("/health"),
        request(selfHostedApp).get("/health").set("x-test-actor", "board"),
      ]);

      expect(cloudPublic.status).toBe(200);
      expect(cloudPublic.body.status).toBe("ok");

      expect(cloudAuth.status).toBe(200);
      expect(cloudAuth.body.status).toBe("ok");

      expect(selfHostedPublic.status).toBe(200);
      expect(selfHostedPublic.body.status).toBe("ok");
      expect(selfHostedPublic.body.bootstrapStatus).toBe("bootstrap_pending");

      expect(selfHostedAuth.status).toBe(200);
      expect(selfHostedAuth.body.status).toBe("ok");
      expect(selfHostedAuth.body.bootstrapStatus).toBe("bootstrap_pending");
    } finally {
      await hold.release();
    }
  }, 30_000);

  it("closes lazily created healthDb and livenessDb pools when the owner db ends", async () => {
    const db = createDb(tempDb.connectionString);
    const health = healthDb(db);
    const live = livenessDb(db);
    await Promise.all([health.execute(sql`SELECT 1`), live.execute(sql`SELECT 1`)]);
    await db.$client.end({ timeout: 1 });
    await expect(health.$client`SELECT 1`).rejects.toMatchObject({ code: "CONNECTION_ENDED" });
    await expect(live.$client`SELECT 1`).rejects.toMatchObject({ code: "CONNECTION_ENDED" });
  }, 15_000);
});
