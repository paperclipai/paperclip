import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  createDb,
  pluginManagedResources,
  plugins,
  projects,
  routineRuns,
  routines,
  routineTriggers,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { routineRoutes } from "../routes/routines.js";
import { routineService } from "../services/routines.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("routineService.list view=list projection", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-routines-list-view-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(pluginManagedResources);
    await db.delete(plugins);
    await db.delete(routineRuns);
    await db.delete(routineTriggers);
    await db.delete(routines);
    await db.delete(projects);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedRoutineFixture() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const projectId = randomUUID();
    const pluginId = randomUUID();
    const routineId = randomUUID();
    const triggerId = randomUUID();
    const runId = randomUUID();
    const managedId = randomUUID();

    await db.insert(companies).values({ id: companyId, name: "Acme Co", issuePrefix: "ACM" });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Ops Agent",
      role: "engineer",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
    });
    await db.insert(projects).values({ id: projectId, companyId, name: "Platform" });
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey: "plugin.ops",
      packageName: "@test/plugin-ops",
      version: "1.0.0",
      status: "ready",
      categories: [],
      manifestJson: {
        id: "plugin.ops",
        apiVersion: 1,
        version: "1.0.0",
        displayName: "Ops Plugin",
        description: "Ops plugin test fixture",
        author: "test",
        categories: [],
        capabilities: [],
        entrypoints: { worker: "./worker.js" },
      },
    });

    const largeDescription = `# Prompt\n${"instruction-line\n".repeat(400)}`;
    const envConfig = {
      API_URL: { type: "plain" as const, value: "https://example.test/api" },
      LARGE_BLOB: { type: "plain" as const, value: "v".repeat(2048) },
    };
    const variables = [
      {
        name: "environment",
        label: "Environment",
        type: "select" as const,
        defaultValue: "staging",
        required: true,
        options: ["staging", "production"],
      },
    ];

    await db.insert(routines).values({
      id: routineId,
      companyId,
      projectId,
      assigneeAgentId: agentId,
      title: "Nightly Health Check",
      description: largeDescription,
      status: "active",
      concurrencyPolicy: "coalesce_if_active",
      catchUpPolicy: "skip_missed",
      variables,
      env: envConfig,
    });

    await db.insert(routineTriggers).values({
      id: triggerId,
      companyId,
      routineId,
      kind: "schedule",
      label: "Every hour",
      enabled: true,
      cronExpression: "0 * * * *",
      timezone: "UTC",
    });

    await db.insert(routineRuns).values({
      id: runId,
      companyId,
      routineId,
      triggerId,
      source: "schedule",
      status: "issue_created",
      triggerPayload: { webhookBody: "p".repeat(4096), nested: { ok: true } },
    });

    await db.insert(pluginManagedResources).values({
      id: managedId,
      companyId,
      pluginId,
      pluginKey: "plugin.ops",
      resourceKind: "routine",
      resourceId: routineId,
      resourceKey: "nightly-health",
      defaultsJson: { promptTemplate: "d".repeat(4096) },
    });

    return {
      companyId,
      agentId,
      projectId,
      routineId,
      triggerId,
      runId,
      largeDescription,
      envConfig,
      variables,
    };
  }

  it("omits description, env, trigger_payload, and defaults_json from SQL SELECT when view=list while preserving list-page fields", async () => {
    const fixture = await seedRoutineFixture();
    const dialect = new PgDialect();
    const executedSql: string[] = [];

    const originalExecute = db.execute.bind(db);
    const trackedDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "execute") {
          return (query: SQL) => {
            executedSql.push(dialect.sqlToQuery(query).sql);
            return originalExecute(query);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as typeof db;

    const svc = routineService(trackedDb);
    const listItems = await svc.list(fixture.companyId, { view: "list" });

    expect(executedSql).toHaveLength(1);
    const listSql = executedSql[0]!.toLowerCase();
    expect(listSql).not.toContain("select *");
    expect(listSql).not.toContain("r.description");
    expect(listSql).not.toContain("r.env");
    expect(listSql).not.toContain("trigger_payload");
    expect(listSql).not.toContain("defaults_json");

    expect(listItems).toHaveLength(1);
    const item = listItems[0]!;
    expect(item.id).toBe(fixture.routineId);
    expect(item.title).toBe("Nightly Health Check");
    expect(item.status).toBe("active");
    expect(item.projectId).toBe(fixture.projectId);
    expect(item.assigneeAgentId).toBe(fixture.agentId);
    expect(item.concurrencyPolicy).toBe("coalesce_if_active");
    expect(item.catchUpPolicy).toBe("skip_missed");
    expect(item.variables).toEqual(fixture.variables);
    expect(item.triggers).toHaveLength(1);
    expect(item.triggers[0]?.id).toBe(fixture.triggerId);
    expect(item.lastRun?.id).toBe(fixture.runId);
    expect(item.lastRun?.status).toBe("issue_created");
    expect(item.lastRun?.triggerPayload).toBeNull();
    expect(item.managedByPlugin?.pluginDisplayName).toBe("Ops Plugin");
    expect(item.managedByPlugin?.defaultsJson).toEqual({});
    expect(item.description).toBeNull();
    expect(item.env).toBeNull();

    // Default (unprojected) view still returns full fields
    const fullItems = await svc.list(fixture.companyId);
    expect(fullItems).toHaveLength(1);
    expect(fullItems[0]!.description).toBe(fixture.largeDescription);
    expect(fullItems[0]!.env).toEqual(fixture.envConfig);
    expect(fullItems[0]!.lastRun?.triggerPayload).toEqual({
      webhookBody: "p".repeat(4096),
      nested: { ok: true },
    });
    expect(fullItems[0]!.managedByPlugin?.defaultsJson).toEqual({
      promptTemplate: "d".repeat(4096),
    });
  });

  it("serves GET /api/companies/:companyId/routines?view=list with slimmed payload and rejects invalid view values", async () => {
    const fixture = await seedRoutineFixture();
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = {
        type: "board",
        userId: "board-user",
        source: "local_implicit",
        isInstanceAdmin: true,
        companyIds: [fixture.companyId],
      };
      next();
    });
    app.use("/api", routineRoutes(db));
    app.use(errorHandler);

    const listRes = await request(app).get(`/api/companies/${fixture.companyId}/routines?view=list`);
    expect(listRes.status).toBe(200);
    expect(listRes.body).toHaveLength(1);
    expect(listRes.body[0].description).toBeNull();
    expect(listRes.body[0].env).toBeNull();
    expect(listRes.body[0].lastRun.triggerPayload).toBeNull();
    expect(listRes.body[0].managedByPlugin.defaultsJson).toEqual({});
    expect(listRes.body[0].variables).toEqual(fixture.variables);

    const fullRes = await request(app).get(`/api/companies/${fixture.companyId}/routines`);
    expect(fullRes.status).toBe(200);
    expect(fullRes.body[0].description).toBe(fixture.largeDescription);
    expect(JSON.stringify(listRes.body).length).toBeLessThan(JSON.stringify(fullRes.body).length / 3);

    // Server-side q filter still matches routine descriptions and multi-term title+description queries
    const searchRes = await request(app).get(`/api/companies/${fixture.companyId}/routines?view=list&q=nightly%20instruction-line`);
    expect(searchRes.status).toBe(200);
    expect(searchRes.body).toHaveLength(1);
    expect(searchRes.body[0].id).toBe(fixture.routineId);
    expect(searchRes.body[0].description).toBeNull();

    const invalidRes = await request(app).get(`/api/companies/${fixture.companyId}/routines?view=invalid`);
    expect(invalidRes.status).toBe(400);
  });
});
