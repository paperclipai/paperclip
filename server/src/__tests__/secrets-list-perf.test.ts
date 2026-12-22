import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  companies,
  companySecretBindings,
  companySecrets,
  createDb,
  secretAccessEvents,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/error-handler.js";
import { secretRoutes } from "../routes/secrets.js";
import { secretService } from "../services/secrets.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

describeEmbeddedPostgres("secrets list single-round collapse and lightweight catalog", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let masterKeyDir = "";
  const prevMasterKeyFile = process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE;
  const prevMasterKey = process.env.PAPERCLIP_SECRETS_MASTER_KEY;

  beforeAll(async () => {
    masterKeyDir = path.join(os.tmpdir(), `paperclip-secrets-list-perf-${randomUUID()}`);
    mkdirSync(masterKeyDir, { recursive: true });
    process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = path.join(masterKeyDir, "master.key");
    delete process.env.PAPERCLIP_SECRETS_MASTER_KEY;

    database = await startEmbeddedPostgresTestDatabase("secrets-list-perf");
    db = createDb(database.connectionString);
  }, 120_000);

  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
    if (prevMasterKeyFile === undefined) delete process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE;
    else process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = prevMasterKeyFile;
    if (prevMasterKey === undefined) delete process.env.PAPERCLIP_SECRETS_MASTER_KEY;
    else process.env.PAPERCLIP_SECRETS_MASTER_KEY = prevMasterKey;
    if (masterKeyDir) rmSync(masterKeyDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await db.execute(sql`truncate companies cascade`);
  });

  async function captureQueries<T>(fn: () => Promise<T>): Promise<{ result: T; queries: string[] }> {
    const queries: string[] = [];
    const previousDebug = db.$client.options.debug;
    db.$client.options.debug = (_connection, query) => {
      queries.push(query);
    };
    try {
      const result = await fn();
      return { result, queries };
    } finally {
      db.$client.options.debug = previousDebug;
    }
  }

  async function seedCompanySecrets() {
    const svc = secretService(db);
    const [company] = await db
      .insert(companies)
      .values({
        name: `Secrets List Perf ${randomUUID().slice(0, 8)}`,
        issuePrefix: `SL${randomUUID().replace(/-/g, "").slice(0, 4).toUpperCase()}`,
      })
      .returning();

    const first = await svc.create(
      company.id,
      { name: "First Key", key: "first_key", provider: "local_encrypted", value: "v1" },
      { userId: "user-1" },
    );
    const second = await svc.create(
      company.id,
      { name: "Second Key", key: "second_key", provider: "local_encrypted", value: "v2" },
      { userId: "user-1" },
    );
    const deleted = await svc.create(
      company.id,
      { name: "Deleted Key", key: "deleted_key", provider: "local_encrypted", value: "v3" },
      { userId: "user-1" },
    );
    await db
      .update(companySecrets)
      .set({ status: "deleted", deletedAt: new Date("2025-01-02T00:00:00.000Z") })
      .where(eq(companySecrets.id, deleted.id));

    const olderColumnDate = new Date("2025-01-01T10:00:00.000Z");
    const newerEventDate = new Date("2025-01-05T12:30:00.000Z");
    const failedEventDate = new Date("2025-01-06T12:30:00.000Z");
    const newerColumnDate = new Date("2025-01-07T09:00:00.000Z");
    const olderEventDate = new Date("2025-01-03T09:00:00.000Z");

    await db
      .update(companySecrets)
      .set({ lastResolvedAt: olderColumnDate })
      .where(eq(companySecrets.id, first.id));
    await db
      .update(companySecrets)
      .set({ lastResolvedAt: newerColumnDate })
      .where(eq(companySecrets.id, second.id));

    await db.insert(secretAccessEvents).values([
      {
        companyId: company.id,
        secretId: first.id,
        provider: "local_encrypted",
        actorType: "agent",
        consumerType: "agent_env",
        consumerId: randomUUID(),
        outcome: "success",
        createdAt: newerEventDate,
      },
      {
        companyId: company.id,
        secretId: first.id,
        provider: "local_encrypted",
        actorType: "agent",
        consumerType: "agent_env",
        consumerId: randomUUID(),
        outcome: "denied",
        createdAt: failedEventDate,
      },
      {
        companyId: company.id,
        secretId: second.id,
        provider: "local_encrypted",
        actorType: "agent",
        consumerType: "agent_env",
        consumerId: randomUUID(),
        outcome: "success",
        createdAt: olderEventDate,
      },
    ]);

    await db.insert(companySecretBindings).values([
      {
        companyId: company.id,
        secretId: first.id,
        targetType: "agent",
        targetId: randomUUID(),
        configPath: "adapterConfig.env.FIRST_KEY",
      },
      {
        companyId: company.id,
        secretId: first.id,
        targetType: "project",
        targetId: randomUUID(),
        configPath: "env.FIRST_KEY_PROJ",
      },
    ]);

    return {
      svc,
      company,
      first,
      second,
      deleted,
      newerEventDate,
      newerColumnDate,
    };
  }

  it("executes secretService.list in 1 parallel DB round (2 SQL queries) with exact lastResolvedAt and referenceCount parity", async () => {
    const { svc, company, first, second, newerEventDate, newerColumnDate } =
      await seedCompanySecrets();

    const { result, queries } = await captureQueries(() => svc.list(company.id));

    // Filter to application SQL queries (ignoring postgres.js pg_catalog type-cache warmup on new pool connections).
    const appQueries = queries.filter((q) => {
      const normalized = q.trim().toLowerCase();
      return normalized.startsWith("select ") && !normalized.includes("pg_catalog.");
    });
    expect(appQueries, `captured queries:\n${queries.join("\n---\n")}`).toHaveLength(2);
    expect(queries.some((q) => q.toLowerCase().includes("unnest"))).toBe(false);

    const byId = new Map(result.map((row) => [row.id, row]));
    expect(result).toHaveLength(2);
    expect(byId.get(first.id)?.referenceCount).toBe(2);
    expect(byId.get(first.id)?.lastResolvedAt?.toISOString()).toBe(newerEventDate.toISOString());
    expect(byId.get(second.id)?.referenceCount).toBe(0);
    expect(byId.get(second.id)?.lastResolvedAt?.toISOString()).toBe(newerColumnDate.toISOString());
  });

  it("executes secretService.listCatalog and GET /secrets/catalog in 1 lightweight query without touching bindings or access events", async () => {
    const { svc, company, first, second } = await seedCompanySecrets();

    const { result: catalog, queries: svcQueries } = await captureQueries(() =>
      svc.listCatalog(company.id),
    );

    expect(svcQueries).toHaveLength(1);
    expect(svcQueries[0]!.toLowerCase()).not.toContain("company_secret_bindings");
    expect(svcQueries[0]!.toLowerCase()).not.toContain("secret_access_events");
    expect(catalog).toHaveLength(2);
    expect(catalog.map((row) => row.id).sort()).toEqual([first.id, second.id].sort());
    expect(Object.keys(catalog[0]!).sort()).toEqual(["id", "key", "name", "status"]);

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = {
        type: "board",
        userId: "user-1",
        source: "local_implicit",
        isInstanceAdmin: true,
        companyIds: [company.id],
      };
      next();
    });
    app.use("/api", secretRoutes(db));
    app.use(errorHandler);

    const { result: response, queries: routeQueries } = await captureQueries(() =>
      request(app).get(`/api/companies/${company.id}/secrets/catalog`),
    );

    expect(response.status).toBe(200);
    expect(response.body).toHaveLength(2);
    expect(routeQueries.some((q) => q.toLowerCase().includes("company_secret_bindings"))).toBe(false);
    expect(routeQueries.some((q) => q.toLowerCase().includes("secret_access_events"))).toBe(false);
  });
});
