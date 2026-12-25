import { createServer, type Server } from "node:http";
import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agents, connectionGrants, pluginCompanySettings, plugins, toolConnections, type Db } from "@paperclipai/db";
import { HttpError } from "../errors.js";
import { cloudInferenceInternalProxyRoutes } from "../routes/cloud-inference.js";
import { createManagedTrialPluginEnv } from "../__tests__/helpers/trial-inference-plugin-fixture.js";
import { createCloudTrialInferenceController } from "./cloud-trial-inference.js";
import { migrateCloudTrialAgents } from "./cloud-trial-migration.js";
import { createCloudTrialState } from "./cloud-trial-types.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";

function createFakeMigrationDb(params: {
  companyId: string;
  connectionId: string;
  grantId: string;
  agentId: string;
}) {
  const select = vi.fn(() => ({
    from: (table: unknown) => {
      if (table === connectionGrants) {
        return {
          innerJoin: () => ({
            where: () => ({
              limit: async () => [
                {
                  connection: {
                    id: params.connectionId,
                    companyId: params.companyId,
                    connectionPurpose: "ai",
                    enabled: true,
                    status: "active",
                  },
                  grant: {
                    id: params.grantId,
                    companyId: params.companyId,
                    connectionId: params.connectionId,
                    kind: "company",
                    status: "active",
                    subjectUserId: null,
                  },
                },
              ],
            }),
          }),
        };
      }
      if (table === agents) {
        return {
          where: async () => [
            {
              id: params.agentId,
              companyId: params.companyId,
              name: "Trial Agent",
              role: "ceo",
              title: null,
              status: "idle",
              adapterType: "paperclip_runner",
              adapterConfig: { provider: "opencode", model: "openrouter/openai/gpt-6-luna" },
              runtimeConfig: { cloudTrialInference: true },
            },
          ],
        };
      }
      if (table === toolConnections) {
        return {
          where: () => ({
            limit: async () => [],
          }),
        };
      }
      return {
        where: async () => [],
      };
    },
  }));
  const update = vi.fn();
  const insert = vi.fn();
  const del = vi.fn();
  return {
    db: { select, update, insert, delete: del } as unknown as Db,
    update,
    insert,
    del,
  };
}

describe("trial inference dynamic policy fail-closed behavior", () => {
  it("returns defaultModel: null when no trial plugin or env default is configured", async () => {
    const controller = createCloudTrialInferenceController({ env: {} });
    const fakeDb = {
      select: () => ({
        from: () => ({
          where: async () => [],
        }),
      }),
    } as unknown as Db;

    const status = await controller.getCompanyStatus(fakeDb, "company-no-plugin");
    expect(status.enabled).toBe(false);
    expect(status.status).toBe("disabled");
    expect(status.defaultModel).toBeNull();
    expect(status.migrationTargetModels).toBeUndefined();
  });

  it("fails closed on migrateCloudTrialAgents before mutating installs or agents when no migration model is supplied", async () => {
    const companyId = "00000000-0000-4000-8000-000000000001";
    const connectionId = "00000000-0000-4000-8000-000000000002";
    const grantId = "00000000-0000-4000-8000-000000000003";
    const agentId = "00000000-0000-4000-8000-000000000004";
    const { db, update, insert, del } = createFakeMigrationDb({
      companyId,
      connectionId,
      grantId,
      agentId,
    });
    const state = createCloudTrialState({ env: {} });

    await expect(
      migrateCloudTrialAgents(
        db,
        companyId,
        {
          connectionId,
          grantId,
          provider: "anthropic",
          method: "subscription",
          ownership: "personal",
          resumeBlockedWork: false,
        },
        { userId: "user-1" },
        state,
        undefined,
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof HttpError
        && err.status === 400
        && (err.details as { code?: string } | undefined)?.code === "cloud_trial_migration_model_required",
    );

    expect(update).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
  });

  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("hydrates status-only upstreamBaseUrl after a server restart before resolving credentials", async () => {
    const pluginId = "00000000-0000-4000-8000-000000000081";
    const catalogKey = "restart-trial-provider";
    const pluginKey = "example.restart-trial-provider";
    const catalog = await createManagedTrialPluginEnv(catalogKey, pluginKey);
    cleanups.push(catalog.cleanup);

    const seenUpstreamRequests: Array<{ url: string; auth: string }> = [];
    const upstreamApp = express();
    upstreamApp.use(express.json());
    upstreamApp.post("/restart-gateway/v1/chat/completions", (req, res) => {
      seenUpstreamRequests.push({
        url: req.originalUrl,
        auth: String(req.headers.authorization ?? ""),
      });
      res.status(200).json({ id: "cmpl-after-restart", choices: [] });
    });
    const upstreamServer = createServer(upstreamApp);
    await new Promise<void>((resolve) => upstreamServer.listen(0, "127.0.0.1", () => resolve()));
    const upstreamAddress = upstreamServer.address();
    if (!upstreamAddress || typeof upstreamAddress === "string") {
      throw new Error("Expected TCP address");
    }
    const statusOnlyUpstreamBaseUrl = `http://127.0.0.1:${upstreamAddress.port}/restart-gateway/v1`;
    cleanups.push(
      () => new Promise<void>((resolve, reject) => upstreamServer.close((err) => (err ? reject(err) : resolve()))),
    );

    const db = {
      select: () => ({
        from: (table: unknown) => {
          if (table === plugins) {
            return {
              where: () => ({
                orderBy: async () => [
                  {
                    id: pluginId,
                    pluginKey,
                    status: "ready",
                    manifestJson: { capabilities: ["ai.trial.provide"] },
                  },
                ],
              }),
            };
          }
          if (table === pluginCompanySettings) {
            return { where: async () => [] };
          }
          if (table === agents) {
            return {
              where: () => {
                const rows = [{ id: "agent-restart", runtimeConfig: { cloudTrialInference: true } }];
                const promise = Promise.resolve(rows) as Promise<typeof rows> & {
                  limit: () => Promise<typeof rows>;
                };
                promise.limit = async () => rows;
                return promise;
              },
            };
          }
          return { where: async () => [] };
        },
      }),
    } as unknown as Db;

    let statusCalls = 0;
    const workerManager = {
      isRunning: (id: string) => id === pluginId,
      getWorker: (id: string) =>
        id === pluginId
          ? {
              supportedMethods: [
                "getTrialInferenceStatus",
                "resolveTrialInferenceCredentials",
                "markTrialInferenceExhausted",
              ],
            }
          : undefined,
      call: async (_id: string, method: string) => {
        if (method === "getTrialInferenceStatus") {
          statusCalls += 1;
          return {
            enabled: true,
            exhausted: false,
            defaultModel: "openrouter/openai/gpt-6-luna",
            upstreamBaseUrl: statusOnlyUpstreamBaseUrl,
            limitUsd: 1,
            usageUsd: 0.1,
            remainingBudgetUsd: 0.9,
          };
        }
        if (method === "resolveTrialInferenceCredentials") {
          // Intentionally omit baseUrl/upstreamBaseUrl: supplied only via status
          return {
            apiKey: "sk-status-only-restart-secret",
            model: "openrouter/openai/gpt-6-luna",
            expiresAt: null,
          };
        }
        return { acknowledged: true };
      },
    } as unknown as PluginWorkerManager;

    const sharedEnv = {
      ...catalog.env,
      PAPERCLIP_API_URL: "http://127.0.0.1:3100",
      PAPERCLIP_AGENT_JWT_SECRET: "shared-restart-signing-secret",
    };

    // Controller 1 issues a signed proxy token before server restart
    const controller1 = createCloudTrialInferenceController({ env: sharedEnv, workerManager });
    const runtime = await controller1.prepareCloudTrialRuntime(db, {
      companyId: "comp-restart",
      agentId: "agent-restart",
      runId: "run-before-restart",
      model: "openrouter/openai/gpt-6-luna",
    });
    const signedToken = runtime.env.PAPERCLIP_AI_PROXY_TOKEN!;
    expect(statusCalls).toBe(1);

    // Controller 2 simulates a cold server restart (empty pluginUpstreamBaseUrls cache)
    const controller2 = createCloudTrialInferenceController({ env: sharedEnv, workerManager });
    const proxyApp = express();
    proxyApp.use("/api/internal/cloud-inference", cloudInferenceInternalProxyRoutes(controller2, db));
    const proxyServer: Server = createServer(proxyApp);
    await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", () => resolve()));
    const proxyAddress = proxyServer.address();
    if (!proxyAddress || typeof proxyAddress === "string") {
      throw new Error("Expected proxy TCP address");
    }
    const proxyBaseUrl = `http://127.0.0.1:${proxyAddress.port}`;
    cleanups.push(
      () => new Promise<void>((resolve, reject) => proxyServer.close((err) => (err ? reject(err) : resolve()))),
    );

    const resumed1 = await fetch(`${proxyBaseUrl}/api/internal/cloud-inference/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${signedToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ model: "openai/gpt-6-luna", messages: [{ role: "user", content: "hello" }] }),
    });
    expect(resumed1.status).toBe(200);
    // Cold restart hydrated status once to recover the status-only upstreamBaseUrl
    expect(statusCalls).toBe(2);

    // Second resumed request uses the now-warmed upstreamBaseUrl cache without re-calling status
    const resumed2 = await fetch(`${proxyBaseUrl}/api/internal/cloud-inference/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${signedToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ model: "openai/gpt-6-luna", messages: [{ role: "user", content: "again" }] }),
    });
    expect(resumed2.status).toBe(200);
    expect(statusCalls).toBe(2);
    expect(seenUpstreamRequests).toEqual([
      { url: "/restart-gateway/v1/chat/completions", auth: "Bearer sk-status-only-restart-secret" },
      { url: "/restart-gateway/v1/chat/completions", auth: "Bearer sk-status-only-restart-secret" },
    ]);
  });

  it("does not repeat status RPCs across resumed post-restart requests when baseUrl is returned only on credentials", async () => {
    const pluginId = "00000000-0000-4000-8000-000000000082";
    const catalogKey = "cred-only-url-provider";
    const pluginKey = "example.cred-only-url-provider";
    const catalog = await createManagedTrialPluginEnv(catalogKey, pluginKey);
    cleanups.push(catalog.cleanup);

    const upstreamApp = express();
    upstreamApp.use(express.json());
    upstreamApp.post("/cred-gateway/v1/chat/completions", (_req, res) => {
      res.status(200).json({ id: "cmpl-cred-only", choices: [] });
    });
    const upstreamServer = createServer(upstreamApp);
    await new Promise<void>((resolve) => upstreamServer.listen(0, "127.0.0.1", () => resolve()));
    const upstreamAddress = upstreamServer.address();
    if (!upstreamAddress || typeof upstreamAddress === "string") {
      throw new Error("Expected TCP address");
    }
    const credOnlyBaseUrl = `http://127.0.0.1:${upstreamAddress.port}/cred-gateway/v1`;
    cleanups.push(
      () => new Promise<void>((resolve, reject) => upstreamServer.close((err) => (err ? reject(err) : resolve()))),
    );

    const db = {
      select: () => ({
        from: (table: unknown) => {
          if (table === plugins) {
            return {
              where: () => ({
                orderBy: async () => [
                  {
                    id: pluginId,
                    pluginKey,
                    status: "ready",
                    manifestJson: { capabilities: ["ai.trial.provide"] },
                  },
                ],
              }),
            };
          }
          if (table === pluginCompanySettings) {
            return { where: async () => [] };
          }
          if (table === agents) {
            return {
              where: () => {
                const rows = [{ id: "agent-cred-only", runtimeConfig: { cloudTrialInference: true } }];
                const promise = Promise.resolve(rows) as Promise<typeof rows> & {
                  limit: () => Promise<typeof rows>;
                };
                promise.limit = async () => rows;
                return promise;
              },
            };
          }
          return { where: async () => [] };
        },
      }),
    } as unknown as Db;

    let statusCalls = 0;
    const workerManager = {
      isRunning: (id: string) => id === pluginId,
      getWorker: (id: string) =>
        id === pluginId
          ? {
              supportedMethods: [
                "getTrialInferenceStatus",
                "resolveTrialInferenceCredentials",
                "markTrialInferenceExhausted",
              ],
            }
          : undefined,
      call: async (_id: string, method: string) => {
        if (method === "getTrialInferenceStatus") {
          statusCalls += 1;
          // Intentionally omit upstreamBaseUrl on status
          return {
            enabled: true,
            exhausted: false,
            defaultModel: "openrouter/openai/gpt-6-luna",
            limitUsd: 1,
            usageUsd: 0.1,
            remainingBudgetUsd: 0.9,
          };
        }
        if (method === "resolveTrialInferenceCredentials") {
          return {
            baseUrl: credOnlyBaseUrl,
            apiKey: "sk-cred-only-secret",
            model: "openrouter/openai/gpt-6-luna",
            expiresAt: null,
          };
        }
        return { acknowledged: true };
      },
    } as unknown as PluginWorkerManager;

    const sharedEnv = {
      ...catalog.env,
      PAPERCLIP_API_URL: "http://127.0.0.1:3100",
      PAPERCLIP_AGENT_JWT_SECRET: "shared-cred-only-signing-secret",
    };

    const controller1 = createCloudTrialInferenceController({ env: sharedEnv, workerManager });
    const runtime = await controller1.prepareCloudTrialRuntime(db, {
      companyId: "comp-cred-only",
      agentId: "agent-cred-only",
      runId: "run-1",
      model: "openrouter/openai/gpt-6-luna",
    });
    const signedToken = runtime.env.PAPERCLIP_AI_PROXY_TOKEN!;
    expect(statusCalls).toBe(1);

    // Cold controller after server restart
    const controller2 = createCloudTrialInferenceController({ env: sharedEnv, workerManager });
    const proxyApp = express();
    proxyApp.use("/api/internal/cloud-inference", cloudInferenceInternalProxyRoutes(controller2, db));
    const proxyServer: Server = createServer(proxyApp);
    await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", () => resolve()));
    const proxyAddress = proxyServer.address();
    if (!proxyAddress || typeof proxyAddress === "string") {
      throw new Error("Expected proxy TCP address");
    }
    const proxyBaseUrl = `http://127.0.0.1:${proxyAddress.port}`;
    cleanups.push(
      () => new Promise<void>((resolve, reject) => proxyServer.close((err) => (err ? reject(err) : resolve()))),
    );

    for (let i = 0; i < 3; i += 1) {
      const res = await fetch(`${proxyBaseUrl}/api/internal/cloud-inference/v1/chat/completions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${signedToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: "openai/gpt-6-luna", messages: [{ role: "user", content: `turn ${i}` }] }),
      });
      expect(res.status).toBe(200);
    }

    // Status hydrated once after restart (1 pre-restart + 1 post-restart), not repeated per request
    expect(statusCalls).toBe(2);
  });
});
