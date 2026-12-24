import { afterAll, beforeAll, describe, expect, it } from "vitest";
import express from "express";
import request from "supertest";
import { companies, createDb, type Db, environmentLeases, environments } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { environmentRoutes } from "../routes/environments.js";
import { errorHandler } from "../middleware/error-handler.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("environment lease tenant isolation", () => {
  let db!: Db;
  let cleanupDb!: () => Promise<void>;
  let companyAId!: string;
  let companyBId!: string;
  let environmentId!: string;
  let leaseAId!: string;
  let leaseBId!: string;

  beforeAll(async () => {
    const pg = await startEmbeddedPostgresTestDatabase("paperclip-env-leases-tenant-");
    db = createDb(pg.connectionString);
    cleanupDb = pg.cleanup;

    const [companyA] = await db.insert(companies).values({ name: "Env Tenant A", issuePrefix: "EA", status: "active" }).returning();
    const [companyB] = await db.insert(companies).values({ name: "Env Tenant B", issuePrefix: "EB", status: "active" }).returning();
    companyAId = companyA!.id;
    companyBId = companyB!.id;

    const [env] = await db.insert(environments).values({
      name: "Shared Sandbox",
      driver: "sandbox",
      status: "active",
      config: {},
      envVars: {},
    }).returning();
    environmentId = env!.id;

    const [leaseA] = await db.insert(environmentLeases).values({
      environmentId,
      companyId: companyAId,
      status: "active",
      leasePolicy: "ephemeral",
    }).returning();
    leaseAId = leaseA!.id;

    const [leaseB] = await db.insert(environmentLeases).values({
      environmentId,
      companyId: companyBId,
      status: "active",
      leasePolicy: "ephemeral",
    }).returning();
    leaseBId = leaseB!.id;
  }, 60_000);

  afterAll(async () => {
    await cleanupDb();
  });

  function makeAppForTenantA() {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = {
        type: "board",
        userId: "user-a",
        source: "session",
        isInstanceAdmin: false,
        companyIds: [companyAId],
      };
      next();
    });
    app.use("/api", environmentRoutes(db));
    app.use(errorHandler);
    return app;
  }

  it("filters GET /environments/:id/leases to only the caller's companies", async () => {
    const app = makeAppForTenantA();
    const res = await request(app).get(`/api/environments/${environmentId}/leases`);
    expect({ status: res.status, body: res.body }).toMatchObject({ status: 200 });
    const ids = (res.body as Array<{ id: string }>).map((row) => row.id);
    expect(ids).toContain(leaseAId);
    expect(ids).not.toContain(leaseBId);
  });

  it("blocks GET /environment-leases/:leaseId for another tenant's lease", async () => {
    const app = makeAppForTenantA();
    const foreignRes = await request(app).get(`/api/environment-leases/${leaseBId}`);
    const missingRes = await request(app).get("/api/environment-leases/00000000-0000-0000-0000-000000000000");
    expect(foreignRes.status).toBe(404);
    expect(missingRes.status).toBe(404);
    expect(foreignRes.body).toEqual(missingRes.body);
  });

  it("blocks non-member instance admin from probing another company's secret context", async () => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = {
        type: "board",
        userId: "admin-a",
        source: "session",
        isInstanceAdmin: true,
        companyIds: [companyAId],
      };
      next();
    });
    app.use("/api", environmentRoutes(db));
    app.use(errorHandler);

    const probeRes = await request(app)
      .post(`/api/environments/${environmentId}/probe?companyId=${companyBId}`)
      .send({});
    expect(probeRes.status).toBe(403);

    const draftProbeRes = await request(app)
      .post(`/api/companies/${companyBId}/environments/probe-config`)
      .send({
        driver: "ssh",
        config: { host: "example.com", username: "root" },
      });
    expect(draftProbeRes.status).toBe(403);
  });
});
