import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import * as schema from "@paperclipai/db";
import type { InspectionQuery } from "@paperclipai/shared";
import { customerSuccessRoutes } from "../routes/customer-success.js";
import { errorHandler } from "../middleware/error-handler.js";
import { BUNDLED_CATALOG_ROOT_ENV_VAR } from "../services/bundled-plugins.js";
import { distributionBundleDigest } from "../services/distribution-plugin-catalog.js";
import { INSPECTION_AUTHORITY_CAPABILITY } from "../services/inspection-authority-plugin.js";
import { MANAGED_CONFIG_ENV_KEY } from "../services/managed-config.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import type { StorageService } from "../storage/types.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const storage = {} as StorageService;

(support.supported ? describe : describe.skip)(
  "customer-success plugin inspection authority routes",
  () => {
    let db: schema.Db;
    let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
    let companyId: string;
    let otherCompanyId: string;
    let agentId: string;
    let runId: string;

    beforeAll(async () => {
      database = await startEmbeddedPostgresTestDatabase("cs-plugin-auth-");
      db = schema.createDb(database.connectionString);
      const [company] = await db
        .insert(schema.companies)
        .values({ name: "Primary Co", issuePrefix: "PRM" })
        .returning();
      const [otherCompany] = await db
        .insert(schema.companies)
        .values({ name: "Other Co", issuePrefix: "OTH" })
        .returning();
      companyId = company.id;
      otherCompanyId = otherCompany.id;

      const [agent] = await db
        .insert(schema.agents)
        .values({
          companyId,
          name: "Redaction Probe Agent",
          adapterType: "process",
          adapterConfig: {
            cwd: "/workspace/visible-dir",
            env: {
              API_KEY: "sk-live-secret",
            },
          },
        })
        .returning();
      agentId = agent.id;

      const [run] = await db
        .insert(schema.heartbeatRuns)
        .values({
          companyId,
          agentId,
          status: "running",
          startedAt: new Date(),
        })
        .returning();
      runId = run.id;
    }, 60_000);

    afterAll(async () => {
      await database?.cleanup();
    });

    it("delegates read, formatting, and run-liveness to an operator-trusted plugin while preserving secret redaction and fail-closed scoping", async () => {
      // Positive control: prove the real secret is stored in the database before inspection runs.
      const [storedAgent] = await db
        .select({ adapterConfig: schema.agents.adapterConfig })
        .from(schema.agents)
        .where(eq(schema.agents.id, agentId));
      expect(JSON.stringify(storedAgent?.adapterConfig)).toContain("sk-live-secret");
      expect(JSON.stringify(storedAgent?.adapterConfig)).toContain("/workspace/visible-dir");

      const catalogKey = "managed-inspection-authority";
      const pluginKey = "operator.inspection-authority-test";
      const catalogRoot = await mkdtemp(join(tmpdir(), "cs-plugin-authority-"));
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
          packageName: "@example/inspection-authority",
          version: "0.1.0",
          status: "ready",
          manifestJson: {
            id: pluginKey,
            apiVersion: 1,
            version: "0.1.0",
            displayName: "Operator Inspection Authority",
            description: "Generic test inspection authority plugin",
            author: "Tests",
            categories: ["connector"],
            capabilities: [INSPECTION_AUTHORITY_CAPABILITY],
            entrypoints: { worker: "./worker.js" },
          },
        })
        .returning();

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

      try {
        const workerCall = vi.fn();
        let isRunning = true;
        let supportedMethods: string[] = [
          "authorizeInspectionRead",
          "authorizeInspectionLiveness",
          "formatInspectionResponse",
        ];
        const workerManager = {
          isRunning: (id: string) => isRunning && id === pluginRow.id,
          getWorker: (id: string) =>
            isRunning && id === pluginRow.id
              ? { processToken: Symbol("worker"), supportedMethods }
              : undefined,
          call: workerCall,
        } as unknown as PluginWorkerManager;

        const app = express();
        app.use(express.json());
        app.use(
          "/api/customer-success/v1",
          customerSuccessRoutes(db, storage, {
            pluginWorkerManager: workerManager,
            inspectionAuthorityEnv: managedEnv,
            inspectionAuthorityTimeoutMs: 500,
          }),
        );
        app.use(errorHandler);

        // 1. Happy path read: delegates authorization, preserves real secret redaction, no legacy env vars needed.
        const agentQuery: InspectionQuery = {
          operation: "get",
          resource: "agents",
          companyId,
          resourceId: agentId,
        };
        let formatterInputSerialized = "";
        workerCall.mockImplementation(
          async (_pluginId: string, method: string, params: Record<string, unknown>) => {
            if (method === "authorizeInspectionRead") {
              const headers = params.headers as Record<string, string>;
              expect(headers["x-operator-permit"]).toBe("valid-permit-token");
              expect(headers.cookie).toBeUndefined();
              expect(headers.authorization).toBeUndefined();
              return {
                allowed: true,
                scopedCompanyId: companyId,
                audit: { grantId: "grant-1", requestId: "req-1", subjectId: "op-1" },
              };
            }
            if (method === "formatInspectionResponse") {
              formatterInputSerialized = JSON.stringify(params.result);
              return {
                contentType: "application/json",
                body: { envelope: "v1", agent: params.result },
              };
            }
            if (method === "authorizeInspectionLiveness") {
              const headers = params.headers as Record<string, string>;
              return {
                allowed: headers["x-operator-permit"] === "valid-liveness-token",
                statusCode: 401,
                code: "INVALID_LIVENESS_PERMIT",
                reason: "Liveness permit rejected",
              };
            }
            throw new Error(`Unexpected RPC method: ${method}`);
          },
        );

        const okRead = await request(app)
          .post("/api/customer-success/v1/read")
          .set("x-operator-permit", "valid-permit-token")
          .send(agentQuery);
        expect(okRead.status).toBe(200);
        expect(okRead.headers["cache-control"]).toBe("no-store");
        expect(okRead.body.envelope).toBe("v1");
        expect(okRead.body.agent.id).toBe(agentId);
        // Formatter received Core's ALREADY-redacted result (secret scrubbed, non-secret preserved).
        expect(formatterInputSerialized).toContain("/workspace/visible-dir");
        expect(formatterInputSerialized).not.toContain("sk-live-secret");
        expect(JSON.stringify(okRead.body)).toContain("/workspace/visible-dir");
        expect(JSON.stringify(okRead.body)).not.toContain("sk-live-secret");

        // 2. Happy path & rejection for run-liveness via plugin authority.
        const livenessBody = { companyId, agentId, runId };
        const okLiveness = await request(app)
          .post("/api/customer-success/v1/run-liveness")
          .set("x-operator-permit", "valid-liveness-token")
          .send(livenessBody);
        expect(okLiveness.status).toBe(200);
        expect(okLiveness.body).toEqual({ version: 1, companyId, agentId, runId, active: true });

        const unknownRunId = randomUUID();
        const inactiveLiveness = await request(app)
          .post("/api/customer-success/v1/run-liveness")
          .set("x-operator-permit", "valid-liveness-token")
          .send({ companyId, agentId, runId: unknownRunId });
        expect(inactiveLiveness.status).toBe(200);
        expect(inactiveLiveness.body).toEqual({
          version: 1,
          companyId,
          agentId,
          runId: unknownRunId,
          active: false,
        });

        const deniedLiveness = await request(app)
          .post("/api/customer-success/v1/run-liveness")
          .set("x-operator-permit", "bad-liveness-token")
          .send(livenessBody);
        expect(deniedLiveness.status).toBe(401);

        // 3. Fail-closed on company scope mismatch returned by plugin.
        supportedMethods = ["authorizeInspectionRead", "authorizeInspectionLiveness"];
        workerCall.mockResolvedValueOnce({
          allowed: true,
          scopedCompanyId: otherCompanyId,
        });
        const scopeMismatch = await request(app)
          .post("/api/customer-success/v1/read")
          .set("x-operator-permit", "wrong-company-permit")
          .send(agentQuery);
        expect(scopeMismatch.status).toBe(403);

        // 4. Fail-closed on plugin rejection (401) and worker throw (403, no secret leak).
        workerCall.mockResolvedValueOnce({
          allowed: false,
          statusCode: 401,
          code: "EXPIRED_PERMIT",
          reason: "Permit expired",
        });
        expect(
          (
            await request(app)
              .post("/api/customer-success/v1/read")
              .set("x-operator-permit", "expired")
              .send(agentQuery)
          ).status,
        ).toBe(401);

        workerCall.mockRejectedValueOnce(new Error("worker blew up with secret-token-leak"));
        const errored = await request(app)
          .post("/api/customer-success/v1/read")
          .set("x-operator-permit", "secret-token-leak")
          .send(agentQuery);
        expect(errored.status).toBe(403);
        expect(JSON.stringify(errored.body)).not.toContain("secret-token-leak");

        // 5. Fail-closed when company disables the plugin in pluginCompanySettings.
        await db.insert(schema.pluginCompanySettings).values({
          pluginId: pluginRow.id,
          companyId,
          enabled: false,
        });
        const companyDisabled = await request(app)
          .post("/api/customer-success/v1/read")
          .set("x-operator-permit", "valid-permit-token")
          .send(agentQuery);
        expect(companyDisabled.status).toBe(403);

        // Stack-wide query also fails closed when any company disabled the plugin.
        const stackWideDisabled = await request(app)
          .post("/api/customer-success/v1/read-v3")
          .set("x-operator-permit", "valid-permit-token")
          .send({ operation: "count", resource: "runs" });
        expect(stackWideDisabled.status).toBe(403);

        await db
          .delete(schema.pluginCompanySettings)
          .where(eq(schema.pluginCompanySettings.pluginId, pluginRow.id));

        // 6. Fail-closed (503) when operator-trusted plugin worker is stopped (no downgrade to legacy).
        isRunning = false;
        const workerDown = await request(app)
          .post("/api/customer-success/v1/read")
          .set("x-operator-permit", "valid-permit-token")
          .send(agentQuery);
        expect(workerDown.status).toBe(503);

        // 7. Disallowed formatter contentType fails closed (502).
        isRunning = true;
        supportedMethods = ["authorizeInspectionRead", "formatInspectionResponse"];
        workerCall
          .mockResolvedValueOnce({ allowed: true, scopedCompanyId: companyId })
          .mockResolvedValueOnce({ contentType: "text/html", body: "<script>bad</script>" });
        const badFormat = await request(app)
          .post("/api/customer-success/v1/read")
          .set("x-operator-permit", "valid-permit-token")
          .send(agentQuery);
        expect(badFormat.status).toBe(502);

        // 8. Route path gating, credential header rejection, and retired/unknown endpoints.
        supportedMethods = ["authorizeInspectionRead", "authorizeInspectionLiveness"];
        expect(
          (
            await request(app)
              .post("/api/customer-success/v1/read")
              .set("x-operator-permit", "valid-permit-token")
              .set("Cookie", "session=ignored")
              .send(agentQuery)
          ).status,
        ).toBe(403);
        expect(
          (
            await request(app)
              .post("/api/customer-success/v1/read")
              .set("x-operator-permit", "valid-permit-token")
              .set("Authorization", "Bearer ignored")
              .send(agentQuery)
          ).status,
        ).toBe(403);

        const countQuery: InspectionQuery = { operation: "count", resource: "agents", companyId };
        expect(
          (
            await request(app)
              .post("/api/customer-success/v1/read")
              .set("x-operator-permit", "valid-permit-token")
              .send(countQuery)
          ).status,
        ).toBe(403);
        expect(
          (
            await request(app)
              .post("/api/customer-success/v1/read-v2")
              .set("x-operator-permit", "valid-permit-token")
              .send({ operation: "count", resource: "runs" })
          ).status,
        ).toBe(403);
        const counted = await request(app)
          .post("/api/customer-success/v1/read-v2")
          .set("x-operator-permit", "valid-permit-token")
          .send(countQuery);
        expect(counted.status).toBe(200);
        expect(counted.body).toEqual({ total: expect.any(Number), byStatus: expect.any(Object) });
        workerCall.mockResolvedValueOnce({ allowed: true, scopedCompanyId: null });
        const stackCount = await request(app)
          .post("/api/customer-success/v1/read-v3")
          .set("x-operator-permit", "valid-permit-token")
          .send({ operation: "count", resource: "runs" });
        expect(stackCount.status).toBe(200);
        expect(stackCount.body).toEqual({ total: expect.any(Number), byStatus: expect.any(Object) });

        // Unknown and retired endpoints fail closed with 404.
        expect((await request(app).get("/api/customer-success/v1/run-authority")).status).toBe(404);
        expect((await request(app).post("/api/customer-success/v1/unknown").send({})).status).toBe(404);

        // 9. Failed authority plugin (status: "error") fails closed (503) and disabled plugin
        // fails closed (403) on BOTH /read and /run-liveness even if legacy env vars are set.
        isRunning = false;
        await db
          .update(schema.plugins)
          .set({ status: "error", lastError: "worker startup failed" })
          .where(eq(schema.plugins.id, pluginRow.id));

        vi.stubEnv("PAPERCLIP_CUSTOMER_SUCCESS_INSPECTION_ENABLED", "true");
        vi.stubEnv("PAPERCLIP_CUSTOMER_SUCCESS_AUTHORITY_ENABLED", "true");
        vi.stubEnv("PAPERCLIP_CLOUD_STACK_ID", "fixture-stack");
        vi.stubEnv("PAPERCLIP_CUSTOMER_SUCCESS_CLOUD_ORIGIN", "https://cloud.example.test");
        vi.stubEnv("PAPERCLIP_CUSTOMER_SUCCESS_INSPECTION_JWKS", JSON.stringify({ keys: [] }));
        const legacyFetch = vi.fn().mockResolvedValue(Response.json({ consumed: true }));
        vi.stubGlobal("fetch", legacyFetch);

        try {
          const errorRead = await request(app)
            .post("/api/customer-success/v1/read")
            .set("x-operator-permit", "valid-permit-token")
            .send(agentQuery);
          expect(errorRead.status).toBe(503);

          const errorLiveness = await request(app)
            .post("/api/customer-success/v1/run-liveness")
            .set("x-operator-permit", "valid-liveness-token")
            .send(livenessBody);
          expect(errorLiveness.status).toBe(503);

          await db
            .update(schema.plugins)
            .set({ status: "disabled" })
            .where(eq(schema.plugins.id, pluginRow.id));

          const disabledRead = await request(app)
            .post("/api/customer-success/v1/read")
            .set("x-operator-permit", "valid-permit-token")
            .send(agentQuery);
          expect(disabledRead.status).toBe(403);

          const disabledLiveness = await request(app)
            .post("/api/customer-success/v1/run-liveness")
            .set("x-operator-permit", "valid-liveness-token")
            .send(livenessBody);
          expect(disabledLiveness.status).toBe(403);

          // 10. When no inspection.authority.provide plugin is installed/enabled, all endpoints
          // fail closed (403) with zero legacy env fallback or outbound permit-consume calls.
          const noPluginApp = express();
          noPluginApp.use(express.json());
          noPluginApp.use("/api/customer-success/v1", customerSuccessRoutes(db, storage));
          noPluginApp.use(errorHandler);

          for (const path of ["/read", "/read-v2", "/read-v3"]) {
            const denied = await request(noPluginApp)
              .post(`/api/customer-success/v1${path}`)
              .set("x-operator-permit", "valid-permit-token")
              .send(agentQuery);
            expect(denied.status).toBe(403);
          }
          const deniedNoPluginLiveness = await request(noPluginApp)
            .post("/api/customer-success/v1/run-liveness")
            .set("x-operator-permit", "valid-liveness-token")
            .send(livenessBody);
          expect(deniedNoPluginLiveness.status).toBe(403);

          expect(legacyFetch).not.toHaveBeenCalled();
        } finally {
          vi.unstubAllEnvs();
          vi.unstubAllGlobals();
        }
      } finally {
        await db
          .delete(schema.pluginCompanySettings)
          .where(eq(schema.pluginCompanySettings.pluginId, pluginRow.id));
        await db.delete(schema.plugins).where(eq(schema.plugins.id, pluginRow.id));
        await rm(catalogRoot, { recursive: true, force: true });
      }
    });
  },
);
