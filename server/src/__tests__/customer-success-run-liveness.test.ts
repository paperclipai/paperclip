import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { count, eq } from "drizzle-orm";
import * as schema from "@paperclipai/db";
import { canonicalJson } from "@paperclipai/shared";
import {
  customerSuccessRoutes,
  type RunLivenessQuestion,
} from "../routes/customer-success.js";
import { errorHandler } from "../middleware/error-handler.js";
import { BUNDLED_CATALOG_ROOT_ENV_VAR } from "../services/bundled-plugins.js";
import { distributionBundleDigest } from "../services/distribution-plugin-catalog.js";
import { INSPECTION_AUTHORITY_CAPABILITY } from "../services/inspection-authority-plugin.js";
import { MANAGED_CONFIG_ENV_KEY } from "../services/managed-config.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import type { StorageService } from "../storage/types.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const PATH = "/api/customer-success/v1/run-liveness";
const storage = {} as StorageService;

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("Inspection run liveness check via plugin authority", () => {
  let db: schema.Db;
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let catalogRoot: string;
  let pluginId: string;
  let companyId: string;
  let agentId: string;
  let runId: string;
  let finishedRunId: string;
  let app: express.Express;
  let isRunning = true;
  let workerCall = vi.fn();

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("run-liveness-db-");
    db = schema.createDb(database.connectionString);
    const [company] = await db.insert(schema.companies).values({ name: "Customer", issuePrefix: "LIV" }).returning();
    companyId = company.id;
    // A plain process agent: liveness needs no managed identity key.
    const [agent] = await db.insert(schema.agents).values({ companyId, name: "Fixture agent", adapterType: "process" }).returning();
    agentId = agent.id;
    const runs = await db.insert(schema.heartbeatRuns).values([
      { companyId, agentId, status: "running", startedAt: new Date() },
      { companyId, agentId, status: "succeeded", startedAt: new Date(), finishedAt: new Date() },
    ]).returning();
    runId = runs[0].id;
    finishedRunId = runs[1].id;

    const catalogKey = "managed-liveness-authority";
    const pluginKey = "operator.liveness-authority-test";
    catalogRoot = await mkdtemp(join(tmpdir(), "run-liveness-plugin-"));
    const bundleDir = join(catalogRoot, "distribution", catalogKey);
    await mkdir(join(bundleDir, "dist"), { recursive: true });
    await writeFile(
      join(bundleDir, "package.json"),
      JSON.stringify({
        version: "0.1.0",
        paperclipPlugin: { manifest: "./dist/manifest.js", worker: "./dist/worker.js" },
      }),
    );
    await writeFile(join(bundleDir, "dist/manifest.js"), "export default {};");
    await writeFile(join(bundleDir, "dist/worker.js"), "export {};");
    await writeFile(
      join(catalogRoot, "distribution/catalog.json"),
      JSON.stringify({
        schemaVersion: 1,
        plugins: [
          {
            key: catalogKey,
            pluginKey,
            version: "0.1.0",
            directory: catalogKey,
            digest: distributionBundleDigest(bundleDir),
          },
        ],
      }),
    );
    const [pluginRow] = await db
      .insert(schema.plugins)
      .values({
        pluginKey,
        packageName: "@example/liveness-authority",
        version: "0.1.0",
        status: "ready",
        manifestJson: {
          id: pluginKey,
          apiVersion: 1,
          version: "0.1.0",
          displayName: "Operator Liveness Authority",
          description: "Generic test inspection authority plugin",
          author: "Tests",
          categories: ["connector"],
          capabilities: [INSPECTION_AUTHORITY_CAPABILITY],
          entrypoints: { worker: "./worker.js" },
        },
      })
      .returning();
    pluginId = pluginRow.id;

    const managedEnv: NodeJS.ProcessEnv = {
      [BUNDLED_CATALOG_ROOT_ENV_VAR]: catalogRoot,
      [MANAGED_CONFIG_ENV_KEY]: JSON.stringify({
        v: 1,
        mode: "cloud",
        catalogVersion: "1",
        features: {},
        plugins: { autoInstall: [catalogKey] },
      }),
    };
    const workerManager = {
      isRunning: (id: string) => isRunning && id === pluginId,
      getWorker: (id: string) =>
        isRunning && id === pluginId
          ? { processToken: Symbol("worker"), supportedMethods: ["authorizeInspectionLiveness"] }
          : undefined,
      call: (...args: unknown[]) => workerCall(...args),
    } as unknown as PluginWorkerManager;

    app = express();
    app.use(express.json());
    app.use(
      "/api/customer-success/v1",
      customerSuccessRoutes(db, storage, {
        pluginWorkerManager: workerManager,
        inspectionAuthorityEnv: managedEnv,
      }),
    );
    app.use(errorHandler);
  }, 60_000);

  afterAll(async () => {
    await database?.cleanup();
    if (catalogRoot) await rm(catalogRoot, { recursive: true, force: true });
  });

  beforeEach(async () => {
    isRunning = true;
    await db.update(schema.plugins).set({ status: "ready" }).where(eq(schema.plugins.id, pluginId));
    workerCall = vi.fn(async (_id: string, method: string, params: Record<string, unknown>) => {
      if (method !== "authorizeInspectionLiveness") throw new Error(`Unexpected RPC: ${method}`);
      const headers = params.headers as Record<string, string>;
      return headers["x-operator-permit"] === "valid-liveness-token"
        ? { allowed: true }
        : { allowed: false, statusCode: 401, code: "INVALID_PERMIT", reason: "Invalid liveness permit" };
    });
  });

  afterEach(() => vi.unstubAllEnvs());

  function question(overrides: Partial<RunLivenessQuestion> = {}): RunLivenessQuestion {
    return { companyId, agentId, runId, ...overrides };
  }
  const ask = (value: RunLivenessQuestion | Record<string, unknown> = question(), permit = "valid-liveness-token") =>
    request(app)
      .post(PATH)
      .set("Content-Type", "application/json")
      .set("x-operator-permit", permit)
      .send(canonicalJson(value));
  const sideEffectCounts = async () => Promise.all([
    schema.activityLog, schema.agentApiKeys, schema.agentIdentityKeys,
  ].map(async (table) => (await db.select({ value: count() }).from(table))[0].value));

  it("answers active for a running run without creating any state", async () => {
    const before = await sideEffectCounts();
    const response = await ask();
    expect(response.status).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.body).toEqual({ version: 1, companyId, agentId, runId, active: true });
    expect(await sideEffectCounts()).toEqual(before);
    expect(workerCall).toHaveBeenCalledWith(
      pluginId,
      "authorizeInspectionLiveness",
      expect.objectContaining({
        requestPath: "/run-liveness",
        target: { companyId, agentId, runId },
        canonicalTarget: canonicalJson({ companyId, agentId, runId }),
      }),
      expect.any(Number),
    );
  });

  it("answers inactive for a finished or write-revoked run, a paused agent, another company or an unknown run", async () => {
    expect((await ask(question({ runId: finishedRunId }))).body).toMatchObject({ runId: finishedRunId, active: false });
    expect((await ask(question({ runId: randomUUID() }))).body).toMatchObject({ active: false });
    expect((await ask(question({ companyId: randomUUID() }))).body).toMatchObject({ active: false });
    await db.update(schema.heartbeatRuns).set({ resultJson: { executionCancellation: { state: "requested" } } }).where(eq(schema.heartbeatRuns.id, runId));
    try {
      expect((await ask()).body).toMatchObject({ active: false });
    } finally {
      await db.update(schema.heartbeatRuns).set({ resultJson: null }).where(eq(schema.heartbeatRuns.id, runId));
    }
    await db.update(schema.agents).set({ status: "paused" }).where(eq(schema.agents.id, agentId));
    try {
      expect((await ask()).body).toEqual({ version: 1, companyId, agentId, runId, active: false });
    } finally {
      await db.update(schema.agents).set({ status: "idle" }).where(eq(schema.agents.id, agentId));
    }
  });

  it("rejects malformed bodies, plugin denials, worker throws, and unavailable plugins", async () => {
    expect((await ask({ agentId, companyId, runId, extra: true })).status).toBe(403);
    expect((await ask({ agentId: "not-a-uuid", companyId, runId })).status).toBe(403);
    expect((await ask(question(), "bad-permit")).status).toBe(401);

    workerCall.mockRejectedValueOnce(new Error("worker error with secret-canary"));
    const errored = await ask();
    expect(errored.status).toBe(403);
    expect(JSON.stringify(errored.body)).not.toContain("secret-canary");

    isRunning = false;
    expect((await ask()).status).toBe(503);
  });

  it("fails closed when no authority plugin is installed and refuses browser or bearer credentials", async () => {
    vi.stubEnv("PAPERCLIP_CUSTOMER_SUCCESS_AUTHORITY_ENABLED", "true");
    vi.stubEnv("PAPERCLIP_CLOUD_STACK_ID", "fixture-stack");
    const noPluginApp = express();
    noPluginApp.use(express.json());
    noPluginApp.use("/api/customer-success/v1", customerSuccessRoutes(db, storage));
    noPluginApp.use(errorHandler);

    expect(
      (await request(noPluginApp).post(PATH).set("x-operator-permit", "valid-liveness-token").send(question())).status,
    ).toBe(403);
    expect((await ask().set("Cookie", "session=ignored")).status).toBe(403);
    expect((await ask().set("Authorization", "Bearer ignored")).status).toBe(403);
    expect((await ask()).status).toBe(200);
  });
});
