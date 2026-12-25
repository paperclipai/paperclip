import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { agents, companies, createDb } from "@paperclipai/db";
import { createApp } from "../app.js";
import { BUNDLED_CATALOG_ROOT_ENV_VAR } from "../services/bundled-plugins.js";
import { getDefaultCloudTrialInferenceController } from "../services/cloud-trial-inference.js";
import {
  registerDbPluginWorkerManager,
  unregisterDbPluginWorkerManager,
} from "../services/plugin-worker-registry.js";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import { createStorageService } from "../storage/service.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { seedTrialInferencePluginFixture } from "./helpers/trial-inference-plugin-fixture.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

type Db = ReturnType<typeof createDb>;
type App = Awaited<ReturnType<typeof createApp>>;

describePostgres("cloud inference internal proxy middleware order", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let directory: string;
  let upstream: Server;
  let upstreamUrl: string;
  let seenUpstreamAuth: string | undefined;
  let cleanupPlugin: (() => Promise<void>) | undefined;
  const savedEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("cloud-trial-proxy-order-");
    db = createDb(database.connectionString);
    directory = await mkdtemp(join(tmpdir(), "cloud-trial-proxy-order-storage-"));

    upstream = createServer((req, res) => {
      if (req.url === "/v1/chat/completions") {
        seenUpstreamAuth = req.headers.authorization;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "chatcmpl-test",
            choices: [{ message: { role: "assistant", content: "Hello from starter proxy!" } }],
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const addr = upstream.address();
    if (!addr || typeof addr === "string") throw new Error("No upstream address");
    upstreamUrl = `http://127.0.0.1:${addr.port}/v1`;
  }, 120_000);

  afterAll(async () => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    unregisterDbPluginWorkerManager(db);
    await cleanupPlugin?.();
    await new Promise<void>((resolve) => upstream?.close(() => resolve()));
    await db?.$client.end();
    await database?.cleanup();
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  it("mounts /api/internal/cloud-inference before actorMiddleware so pctrial_ Bearer tokens are not rejected as agent tokens", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Proxy Order Co",
      issuePrefix: "PO",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Starter Agent",
      adapterType: "paperclip_runner",
      runtimeConfig: { cloudTrialInference: true },
    });

    const app: App = await createApp(db, {
      uiMode: "none",
      serverPort: 0,
      bindHost: "127.0.0.1",
      allowedHostnames: ["127.0.0.1"],
      deploymentMode: "authenticated",
      deploymentExposure: "private",
      authReady: true,
      companyDeletionEnabled: false,
      managedPluginAutoInstall: [],
      storageService: createStorageService(createLocalDiskStorageProvider(directory)),
      decisionServiceOptions: { wakeOriginAgent: async () => null },
    });
    await app.locals.bundledPluginsStartup;
    // Seed the fixture plugin and bind its worker manager after createApp's plugin-loader finishes.
    const pluginFixture = await seedTrialInferencePluginFixture(db, {
      apiKey: "sk-or-v1-middleware-order-secret",
      baseUrl: upstreamUrl,
    });
    cleanupPlugin = pluginFixture.cleanup;
    savedEnv.PAPERCLIP_MANAGED_CONFIG = process.env.PAPERCLIP_MANAGED_CONFIG;
    savedEnv[BUNDLED_CATALOG_ROOT_ENV_VAR] = process.env[BUNDLED_CATALOG_ROOT_ENV_VAR];
    process.env.PAPERCLIP_MANAGED_CONFIG = pluginFixture.managedConfig;
    process.env[BUNDLED_CATALOG_ROOT_ENV_VAR] = pluginFixture.catalogRoot;
    registerDbPluginWorkerManager(db, pluginFixture.workerManager);

    const server = app.listen(0, "127.0.0.1");
    try {
      await new Promise<void>((resolve) => server.once("listening", resolve));
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("No HTTP test address");
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      // 1. Unknown pctrial_ token reaches cloudInferenceInternalProxyRoutes (NOT actorMiddleware)
      const unknownRes = await fetch(`${baseUrl}/api/internal/cloud-inference/v1/chat/completions`, {
        method: "POST",
        headers: {
          authorization: "Bearer pctrial_unknown_token",
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: "openai/gpt-6-luna", messages: [] }),
      });
      expect(unknownRes.status).toBe(401);
      const unknownBody = (await unknownRes.json()) as { error?: { code?: string; message?: string } };
      expect(unknownBody.error?.code).toBe("proxy_token_not_found_on_instance");
      expect(unknownBody.error?.message).not.toContain("Agent token did not verify");

      // 2. Valid active pctrial_ token proxies cleanly to upstream OpenRouter with plugin-resolved key
      const runtime = await getDefaultCloudTrialInferenceController().prepareCloudTrialRuntime(db, {
        companyId,
        agentId,
        runId: randomUUID(),
        model: "openrouter/openai/gpt-6-luna",
      });
      try {
        const okRes = await fetch(`${baseUrl}/api/internal/cloud-inference/v1/chat/completions`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${runtime.env.PAPERCLIP_OPENROUTER_PROXY_TOKEN}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            model: "openai/gpt-6-luna",
            messages: [{ role: "user", content: "Hi" }],
          }),
        });
        expect(okRes.status).toBe(200);
        const okBody = (await okRes.json()) as {
          choices: Array<{ message: { content: string } }>;
        };
        expect(okBody.choices[0]?.message.content).toBe("Hello from starter proxy!");
        expect(seenUpstreamAuth).toBe("Bearer sk-or-v1-middleware-order-secret");

        // 3. Once the agent is migrated off cloudTrialInference in DB, the old signed token fails closed (401)
        await db.update(agents).set({ runtimeConfig: {} }).where(eq(agents.id, agentId));
        const migratedRes = await fetch(`${baseUrl}/api/internal/cloud-inference/v1/chat/completions`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${runtime.env.PAPERCLIP_OPENROUTER_PROXY_TOKEN}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            model: "openai/gpt-6-luna",
            messages: [{ role: "user", content: "After migration" }],
          }),
        });
        expect(migratedRes.status).toBe(401);
      } finally {
        await runtime.cleanup();
      }
    } finally {
      await app.locals.paperclipShutdown?.();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  }, 60_000);
});
