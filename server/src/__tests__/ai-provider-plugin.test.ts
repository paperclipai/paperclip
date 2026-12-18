import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import {
  activityLog,
  agents,
  authUsers,
  closeRegisteredClients,
  companies,
  companyMemberships,
  connectionGrantMembers,
  connectionGrants,
  createDb,
  plugins,
  toolConnections,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "@paperclipai/db/test-embedded-postgres";
import {
  aiConnectionCatalogSlug,
  aiProviderPluginAppDefinition,
  aiProviderPluginSlug,
  aiProviderRoutingSchema,
  aiProviderRuntimeResultSchema,
  appDefinitionSchema,
  createAiConnectionSchema,
  isAiRoutingCompatible,
  pluginManifestV1Schema,
  type AiProviderCatalogResult,
  type AiProviderRevokeRequest,
  type AiProviderRuntimeRequest,
  type AiProviderRuntimeResult,
  type PaperclipPluginManifestV1,
} from "@paperclipai/shared";
import { createIsolatedTestHome } from "./helpers/isolated-test-home.js";
import {
  aiProviderPluginService,
  resetAiProviderPluginCachesForTest,
  validatePluginAiBaseUrl,
} from "../services/ai-provider-plugin.js";
import { availablePluginNames } from "../services/plugin-availability-notifications.js";
import { aiConnectionService } from "../services/ai-connections.js";
import { fastResponseService } from "../services/fast-responses.js";
import { fastResponseModel } from "../services/fast-response-provider.js";
import { prepareManagedAiRuntime } from "../services/ai-connection-runtime.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import { aiConnectionRoutes } from "../routes/ai-connections.js";
import { toolAccessRoutes } from "../routes/tool-access.js";
import { errorHandler } from "../middleware/index.js";

let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
const externalTestDatabaseUrl = process.env.PAPERCLIP_TEST_DATABASE_URL?.trim();
let db: ReturnType<typeof createDb>;
let isolatedHome: ReturnType<typeof createIsolatedTestHome> | undefined;

const runSuffix = randomUUID().replace(/-/g, "").slice(0, 6);
const companyId = randomUUID();
const agentId = randomUUID();
const otherAgentId = randomUUID();
const pluginId = randomUUID();
const pluginKey = `fixture.managed-ai-${runSuffix}`;
const userId = `alice-${runSuffix}`;

const manifest: PaperclipPluginManifestV1 = {
  id: pluginKey,
  apiVersion: 1,
  version: "0.1.0",
  displayName: "Fixture Managed AI",
  description: "Fixture managed AI provider plugin",
  author: "Tests",
  categories: ["connector"],
  capabilities: ["ai.providers.provide", "http.outbound"],
  aiProvider: {
    name: "Managed AI",
    description: "Managed AI models without bringing your own API key.",
    protocol: "chat",
    logoUrl: "/brands/apps/paperclip.svg",
    darkLogoUrl: "/brands/apps/paperclip-dark.svg",
    harnesses: ["opencode_local"],
  },
  entrypoints: { worker: "worker.js" },
};

const catalogHandler = vi.fn(async (): Promise<AiProviderCatalogResult> => ({
  available: true,
  defaultModel: "default",
  models: [
    { id: "default", label: "Default Model" },
    { id: "fast", label: "Fast Model" },
  ],
}));

const prepareHandler = vi.fn(async (params: AiProviderRuntimeRequest): Promise<AiProviderRuntimeResult> => ({
  baseUrl: "https://gateway.example.test/v1/tenant/managed-ai/v1",
  apiKey: `lease-token-${params.agentId}`,
  model: params.model ?? "default",
  leaseId: `lease-${params.connectionId}-${params.agentId}`,
}));

const revokeHandler = vi.fn(async (_params: AiProviderRevokeRequest): Promise<void> => {});

let workerRunning = true;
const workerManager = {
  isRunning: vi.fn((id: string) => id === pluginId && workerRunning),
  call: vi.fn(async (_id: string, method: string, params: unknown) => {
    if (method === "getAiProviderCatalog") return catalogHandler();
    if (method === "prepareAiProviderRuntime") return prepareHandler(params as AiProviderRuntimeRequest);
    if (method === "revokeAiProviderRuntime") return revokeHandler(params as AiProviderRevokeRequest);
    throw new Error(`Unexpected RPC method: ${method}`);
  }),
} as unknown as PluginWorkerManager;

function createTestApp(actorUserId = userId) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = {
      type: "board",
      userId: actorUserId,
      companyIds: [companyId],
      source: "session",
      isInstanceAdmin: true,
      memberships: [{ companyId, membershipRole: "owner", status: "active" }],
    } as typeof req.actor;
    next();
  });
  app.use("/api", aiConnectionRoutes(db, { pluginWorkerManager: workerManager }));
  app.use("/api", toolAccessRoutes(db, { pluginWorkerManager: workerManager }));
  app.use(errorHandler);
  return app;
}

beforeAll(async () => {
  isolatedHome = createIsolatedTestHome();
  vi.stubEnv("PAPERCLIP_HOME", isolatedHome.home);
  vi.stubEnv("PAPERCLIP_INSTANCE_ID", "ai-provider-plugin-fixture");
  if (externalTestDatabaseUrl) {
    db = createDb(externalTestDatabaseUrl);
  } else {
    database = await startEmbeddedPostgresTestDatabase("paperclip-ai-provider-plugin-db-");
    db = createDb(database.connectionString);
  }
  await db.insert(companies).values({ id: companyId, name: "AI Provider Fixture", issuePrefix: `AI${runSuffix.toUpperCase()}` });
  await db.insert(agents).values([
    { id: agentId, companyId, name: "OpenCode Agent", adapterType: "opencode_local" },
    { id: otherAgentId, companyId, name: "Other Agent", adapterType: "opencode_local" },
  ]);
  await db.insert(authUsers).values({
    id: userId,
    name: "Alice",
    email: `${userId}@fixture.example.test`,
    createdAt: new Date(),
    updatedAt: new Date(),
  }).onConflictDoNothing();
  await db.insert(companyMemberships).values({
    companyId,
    principalId: userId,
    principalType: "user",
    status: "active",
    membershipRole: "owner",
  });
  await db.insert(plugins).values({
    id: pluginId,
    pluginKey,
    packageName: pluginKey,
    version: "0.1.0",
    manifestJson: manifest,
    status: "ready",
  });
}, 90_000);

beforeEach(async () => {
  workerRunning = true;
  resetAiProviderPluginCachesForTest(db, workerManager);
  catalogHandler.mockClear();
  prepareHandler.mockClear();
  revokeHandler.mockClear();
  await db.update(plugins).set({ status: "ready", manifestJson: manifest }).where(eq(plugins.id, pluginId));
});

afterAll(async () => {
  if (externalTestDatabaseUrl) await closeRegisteredClients(externalTestDatabaseUrl);
  await db?.$client.end();
  await database?.cleanup();
  vi.unstubAllEnvs();
  isolatedHome?.cleanup();
});

describe("plugin AI provider shared contracts", () => {
  it("requires ai.providers.provide capability for manifest.aiProvider", () => {
    const withoutCapability = { ...manifest, capabilities: ["http.outbound"] };
    expect(pluginManifestV1Schema.safeParse(withoutCapability).success).toBe(false);
    expect(pluginManifestV1Schema.parse(manifest).aiProvider).toEqual(manifest.aiProvider);
  });

  it("produces a valid AppDefinition and collision-free slug", () => {
    const entry = aiProviderPluginAppDefinition(pluginKey, manifest.aiProvider!);
    expect(entry.slug).toBe(aiProviderPluginSlug(pluginKey));
    expect(entry.slug.startsWith("ai-provider-")).toBe(true);
    expect(entry.branding).toEqual({
      logoUrl: "/brands/apps/paperclip.svg",
      darkLogoUrl: "/brands/apps/paperclip-dark.svg",
    });
    expect(appDefinitionSchema.safeParse(entry).success).toBe(true);
    expect(appDefinitionSchema.safeParse({ ...entry, aiProvider: undefined }).success).toBe(false);

    // Rejects darkLogoUrl without logoUrl and path traversal in logo URLs
    expect(
      pluginManifestV1Schema.safeParse({
        ...manifest,
        aiProvider: { ...manifest.aiProvider, logoUrl: undefined, darkLogoUrl: "/brands/apps/paperclip-dark.svg" },
      }).success,
    ).toBe(false);
    expect(
      pluginManifestV1Schema.safeParse({
        ...manifest,
        aiProvider: { ...manifest.aiProvider, logoUrl: "/brands/../secret.svg", darkLogoUrl: undefined },
      }).success,
    ).toBe(false);
    expect(
      pluginManifestV1Schema.safeParse({
        ...manifest,
        aiProvider: { ...manifest.aiProvider, logoUrl: "//evil.example/logo.svg", darkLogoUrl: undefined },
      }).success,
    ).toBe(false);
  });

  it("validates plugin routing, harness allowlists, and credential-free creation", () => {
    const route = aiProviderRoutingSchema.parse({
      kind: "plugin",
      pluginKey,
      protocol: "chat",
      auth: "bearer",
      harnesses: ["opencode_local"],
      models: [{ id: "default", label: "Default Model" }],
    });
    expect(aiConnectionCatalogSlug("openai", route)).toBe(aiProviderPluginSlug(pluginKey));
    expect(isAiRoutingCompatible(route, "opencode_local")).toBe(true);
    expect(isAiRoutingCompatible(route, "hermes_local")).toBe(false);
    expect(isAiRoutingCompatible(route, "codex_local")).toBe(false);

    // Client must not submit a static apiKey for plugin routing
    expect(
      createAiConnectionSchema.safeParse({
        provider: "openai",
        method: "api_key",
        name: "Managed AI",
        ownership: "shared",
        routing: route,
        apiKey: "sk-should-reject",
        allAgents: true,
      }).success,
    ).toBe(false);

    // Non-plugin routing cannot supply pluginKey or harnesses
    expect(
      aiProviderRoutingSchema.safeParse({
        kind: "gateway",
        protocol: "chat",
        baseUrl: "https://gateway.example.test/v1",
        pluginKey,
      }).success,
    ).toBe(false);
  });

  it("validates plugin runtime base URLs strictly", () => {
    expect(validatePluginAiBaseUrl("https://gateway.example.test/v1/")).toBe("https://gateway.example.test/v1");
    expect(validatePluginAiBaseUrl("http://127.0.0.1:4321/v1")).toBe("http://127.0.0.1:4321/v1");
    expect(() => validatePluginAiBaseUrl("http://gateway.example.test/v1")).toThrow(/HTTPS/);
    expect(() => validatePluginAiBaseUrl("https://user:pass@gateway.example.test/v1")).toThrow(/credentials/);
    expect(() => validatePluginAiBaseUrl("https://gateway.example.test/v1?foo=bar")).toThrow(/query/);
  });
});

describe("plugin AI provider lifecycle, runtime preparation, and revocation", () => {
  it("lists plugin providers in AI connections and Apps gallery, and fails closed when worker stops", async () => {
    const app = createTestApp();
    const listRes = await request(app).get(`/api/companies/${companyId}/ai-connections`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.pluginProviders).toContainEqual(
      expect.objectContaining({
        pluginKey,
        slug: aiProviderPluginSlug(pluginKey),
        name: "Managed AI",
        protocol: "chat",
        logoUrl: "/brands/apps/paperclip.svg",
        darkLogoUrl: "/brands/apps/paperclip-dark.svg",
        harnesses: ["opencode_local"],
        available: true,
        defaultModel: "default",
        models: [
          { id: "default", label: "Default Model" },
          { id: "fast", label: "Fast Model" },
        ],
      }),
    );

    const galleryRes = await request(app).get(`/api/companies/${companyId}/tools/gallery`);
    expect(galleryRes.status).toBe(200);
    const appEntry = galleryRes.body.apps.find((a: { slug: string }) => a.slug === aiProviderPluginSlug(pluginKey));
    expect(appEntry).toMatchObject({
      name: "Managed AI",
      branding: {
        logoUrl: "/brands/apps/paperclip.svg",
        darkLogoUrl: "/brands/apps/paperclip-dark.svg",
      },
      aiProvider: { pluginKey, protocol: "chat" },
      availability: { available: true },
    });

    workerRunning = false;
    const degraded = await aiProviderPluginService(db, workerManager).listProviders();
    expect(degraded.find((entry) => entry.pluginKey === pluginKey)?.available).toBe(false);
  });

  it("creates connection with server-authoritative catalog, prepares OpenCode runtime, and revokes on cleanup and disconnect", async () => {
    const app = createTestApp();
    // Client attempts to spoof harnesses & models; server replaces with authoritative manifest/catalog
    const createRes = await request(app)
      .post(`/api/companies/${companyId}/ai-connections`)
      .send({
        provider: "openai",
        method: "api_key",
        name: "Company Managed AI",
        ownership: "shared",
        allAgents: false,
        agentIds: [agentId],
        routing: {
          kind: "plugin",
          pluginKey,
          protocol: "chat",
          auth: "bearer",
          harnesses: ["hermes_local"],
          models: [{ id: "spoofed" }],
        },
      });
    expect(createRes.status).toBe(201);
    const { connectionId, grantId } = createRes.body as { connectionId: string; grantId: string };

    const [saved] = await db.select().from(toolConnections).where(eq(toolConnections.id, connectionId));
    expect((saved?.config.ai as { routing?: unknown })?.routing).toEqual({
      kind: "plugin",
      pluginKey,
      protocol: "chat",
      auth: "bearer",
      harnesses: ["opencode_local"],
      models: [
        { id: "default", label: "Default Model" },
        { id: "fast", label: "Fast Model" },
      ],
    });

    // Unauthorized agent is rejected before calling the plugin worker
    await expect(
      prepareManagedAiRuntime(db, {
        companyId,
        agentId: otherAgentId,
        responsibleUserId: userId,
        adapterType: "opencode_local",
        binding: { mode: "shared", provider: "openai", method: "api_key", connectionId, grantId },
        pluginWorkerManager: workerManager,
        config: { model: "paperclip/default" },
      }),
    ).rejects.toThrow(/not permitted/);
    expect(prepareHandler).not.toHaveBeenCalled();

    // Authorized agent prepares OpenCode runtime via plugin worker
    const runtime = await prepareManagedAiRuntime(db, {
      companyId,
      agentId,
      responsibleUserId: userId,
      adapterType: "opencode_local",
      binding: { mode: "shared", provider: "openai", method: "api_key", connectionId, grantId },
      pluginWorkerManager: workerManager,
      config: { model: "paperclip/fast" },
    });
    expect(prepareHandler).toHaveBeenCalledWith({
      companyId,
      connectionId,
      grantId,
      agentId,
      model: "paperclip/fast",
      protocol: "chat",
      isProbe: false,
    });
    const env = runtime.config.env as Record<string, string>;
    expect(env.PAPERCLIP_AI_PROVIDER_URL).toBe("https://gateway.example.test/v1/tenant/managed-ai/v1");
    expect(env.PAPERCLIP_AI_PROVIDER_KEY).toBe(`lease-token-${agentId}`);
    const opencodeConfig = JSON.parse(env.OPENCODE_CONFIG_CONTENT) as {
      provider: { paperclip: { options: { baseURL: string; apiKey: string } } };
    };
    expect(opencodeConfig.provider.paperclip.options.baseURL).toBe("https://gateway.example.test/v1/tenant/managed-ai/v1");
    expect(opencodeConfig.provider.paperclip.options.apiKey).toBe(`lease-token-${agentId}`);

    // Cleanup immediately revokes the lease
    await runtime.cleanup();
    expect(revokeHandler).toHaveBeenCalledWith({
      companyId,
      connectionId,
      grantId,
      agentId,
      leaseId: `lease-${connectionId}-${agentId}`,
    });

    // Plugin-routed connections are excluded from direct fast-response paths and static credential reads
    const fastChoices = await fastResponseService(db).choices(companyId, userId);
    expect(fastChoices.some((entry) => entry.id === connectionId)).toBe(false);
    await expect(
      aiConnectionService(db).selectFastResponse({ companyId, connectionId, grantId, userId }),
    ).rejects.toThrow(/fast responses/);
    const [grantRow] = await db.select().from(toolConnections).where(eq(toolConnections.id, connectionId));
    expect(() =>
      fastResponseModel({
        metadata: (grantRow!.config.ai as Parameters<typeof fastResponseModel>[0]["metadata"]),
        credential: "",
        model: "default",
      }),
    ).toThrow(/Plugin-routed/);

    // Removing the agent from installs revokes that agent's leases
    revokeHandler.mockClear();
    const installRes = await request(app)
      .put(`/api/tool-connections/${connectionId}/installs`)
      .send({ installs: [] });
    expect(installRes.status).toBe(200);
    expect(revokeHandler).toHaveBeenCalledWith({
      companyId,
      connectionId,
      agentId,
    });

    // PATCHing status to disabled or archived (even with enabled: true) revokes all connection leases
    revokeHandler.mockClear();
    const statusDisableRes = await request(app)
      .patch(`/api/tool-connections/${connectionId}`)
      .send({ status: "disabled" });
    expect(statusDisableRes.status).toBe(200);
    expect(revokeHandler).toHaveBeenCalledWith({
      companyId,
      connectionId,
    });

    const reactivateRes = await request(app)
      .patch(`/api/tool-connections/${connectionId}`)
      .send({ status: "active" });
    expect(reactivateRes.status).toBe(200);

    revokeHandler.mockClear();
    const statusArchiveRes = await request(app)
      .patch(`/api/tool-connections/${connectionId}`)
      .send({ status: "archived" });
    expect(statusArchiveRes.status).toBe(200);
    expect(revokeHandler).toHaveBeenCalledWith({
      companyId,
      connectionId,
    });

    // Reactivate so DELETE archive path is also verified
    await db.update(toolConnections).set({ status: "active", enabled: true }).where(eq(toolConnections.id, connectionId));

    // Archiving the connection revokes all connection leases
    revokeHandler.mockClear();
    const deleteRes = await request(app).delete(`/api/tool-connections/${connectionId}`);
    expect(deleteRes.status).toBe(200);
    expect(revokeHandler).toHaveBeenCalledWith({
      companyId,
      connectionId,
    });
  });

  it("fails closed when the AI provider plugin is disabled or worker is missing", async () => {
    const app = createTestApp();
    await db.update(plugins).set({ status: "disabled" }).where(eq(plugins.id, pluginId));
    const res = await request(app)
      .post(`/api/companies/${companyId}/ai-connections`)
      .send({
        provider: "openai",
        method: "api_key",
        name: "Disabled Plugin AI",
        ownership: "shared",
        allAgents: true,
        routing: {
          kind: "plugin",
          pluginKey,
          protocol: "chat",
          auth: "bearer",
        },
      });
    expect(res.status).toBe(422);
  });

  it("gates availability notifications on live worker catalog availability", async () => {
    const slug = aiProviderPluginSlug(pluginKey);

    // Without a worker manager, availability is unknown and must fail closed.
    const withoutWorker = await availablePluginNames(db);
    expect(withoutWorker.has(slug)).toBe(false);

    // When the live worker reports available: false, notifications must not fire early.
    catalogHandler.mockResolvedValueOnce({ available: false, reason: "Missing gateway config", models: [] });
    const unavailable = await availablePluginNames(db, { pluginWorkerManager: workerManager });
    expect(unavailable.has(slug)).toBe(false);

    // Once the live worker reports available: true, the plugin becomes eligible.
    catalogHandler.mockResolvedValueOnce({ available: true, defaultModel: "default", models: [{ id: "default", label: "Default Model" }] });
    const available = await availablePluginNames(db, { pluginWorkerManager: workerManager });
    expect(available.get(slug)).toBe("Managed AI");
  });

  it("refreshes stored plugin routing models and harnesses on reconnect", async () => {
    const app = createTestApp();
    const createRes = await request(app)
      .post(`/api/companies/${companyId}/ai-connections`)
      .send({
        provider: "openai",
        method: "api_key",
        name: "Reconnectable Managed AI",
        ownership: "shared",
        allAgents: true,
        routing: {
          kind: "plugin",
          pluginKey,
          protocol: "chat",
          auth: "bearer",
        },
      });
    expect(createRes.status).toBe(201);
    const { connectionId } = createRes.body as { connectionId: string };

    // Provider updates its catalog with a new model list; reconnecting must persist it.
    catalogHandler.mockResolvedValueOnce({
      available: true,
      defaultModel: "v2",
      models: [{ id: "v2", label: "Model V2" }],
    });
    const reconnectRes = await request(app)
      .post(`/api/companies/${companyId}/ai-connections`)
      .send({
        provider: "openai",
        method: "api_key",
        name: "Reconnectable Managed AI",
        connectionId,
        ownership: "shared",
        allAgents: true,
        routing: {
          kind: "plugin",
          pluginKey,
          protocol: "chat",
          auth: "bearer",
        },
      });
    expect(reconnectRes.status).toBe(201);

    const [updated] = await db.select().from(toolConnections).where(eq(toolConnections.id, connectionId));
    expect((updated?.config.ai as { routing?: unknown })?.routing).toEqual({
      kind: "plugin",
      pluginKey,
      protocol: "chat",
      auth: "bearer",
      harnesses: ["opencode_local"],
      models: [{ id: "v2", label: "Model V2" }],
    });
  });

  it("revokes late-arriving leases when prepareRuntime times out", async () => {
    let resolveLate!: (result: AiProviderRuntimeResult) => void;
    prepareHandler.mockImplementationOnce(
      () => new Promise<AiProviderRuntimeResult>((resolve) => {
        resolveLate = resolve;
      }),
    );

    const svc = aiProviderPluginService(db, workerManager, { prepareTimeoutMs: 25 });
    await expect(
      svc.prepareRuntime(pluginKey, {
        companyId,
        connectionId: "conn-timeout",
        grantId: "grant-timeout",
        agentId,
        protocol: "chat",
        isProbe: false,
      }),
    ).rejects.toThrow(/Timed out preparing/);

    // Worker resolves after the timeout deadline; service must revoke the orphaned lease.
    resolveLate({
      baseUrl: "https://gateway.example.test/v1/tenant/managed-ai/v1",
      apiKey: "late-lease-token",
      model: "default",
      leaseId: "lease-late-123",
    });
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(revokeHandler).toHaveBeenCalledWith({
      companyId,
      connectionId: "conn-timeout",
      grantId: "grant-timeout",
      agentId,
      leaseId: "lease-late-123",
    });
  });

  it("enforces required leaseId, live catalog availability, post-mint revocation recheck, plugin-disable revocation, and resolved model propagation", async () => {
    // 1. Missing leaseId is rejected by schema so cleanup can never skip revocation
    expect(
      aiProviderRuntimeResultSchema.safeParse({
        baseUrl: "https://gateway.example.test/v1",
        apiKey: "tok",
      }).success,
    ).toBe(false);

    const app = createTestApp();
    // Create a plugin connection whose manifest supports codex_local & opencode_local
    await db
      .update(plugins)
      .set({
        manifestJson: {
          ...manifest,
          aiProvider: { ...manifest.aiProvider!, protocol: "responses", harnesses: ["codex_local"] },
        },
      })
      .where(eq(plugins.id, pluginId));
    const createRes = await request(app)
      .post(`/api/companies/${companyId}/ai-connections`)
      .send({
        provider: "openai",
        method: "api_key",
        name: "Codex Plugin AI",
        ownership: "shared",
        allAgents: false,
        agentIds: [agentId],
        routing: {
          kind: "plugin",
          pluginKey,
          protocol: "responses",
          auth: "bearer",
        },
      });
    expect(createRes.status).toBe(201);
    const { connectionId, grantId } = createRes.body as { connectionId: string; grantId: string };

    // 2. When live catalog reports available: false, prepareRuntime fails closed without minting
    catalogHandler.mockResolvedValueOnce({ available: false, reason: "Gateway paused", models: [] });
    await expect(
      prepareManagedAiRuntime(db, {
        companyId,
        agentId,
        responsibleUserId: userId,
        adapterType: "codex_local",
        binding: { mode: "shared", provider: "openai", method: "api_key", connectionId, grantId },
        pluginWorkerManager: workerManager,
        config: { model: "default" },
      }),
    ).rejects.toThrow(/Gateway paused/);
    expect(prepareHandler).not.toHaveBeenCalled();

    // 3. Plugin-returned resolved model propagates to runtime.config.model for Codex
    prepareHandler.mockResolvedValueOnce({
      baseUrl: "https://gateway.example.test/v1",
      apiKey: "codex-lease-key",
      model: "resolved-codex-model",
      leaseId: "lease-codex-1",
    });
    const codexRuntime = await prepareManagedAiRuntime(db, {
      companyId,
      agentId,
      responsibleUserId: userId,
      adapterType: "codex_local",
      binding: { mode: "shared", provider: "openai", method: "api_key", connectionId, grantId },
      pluginWorkerManager: workerManager,
      config: { model: "default" },
    });
    expect(codexRuntime.config.model).toBe("resolved-codex-model");
    await codexRuntime.cleanup();
    expect(revokeHandler).toHaveBeenCalledWith({
      companyId,
      connectionId,
      grantId,
      agentId,
      leaseId: "lease-codex-1",
    });

    // 4. revokeAllForPlugin dispatches revocations concurrently for ALL plugin connections (even >8) within a single timeout window
    const extraConnectionIds: string[] = [];
    for (let i = 0; i < 9; i += 1) {
      const extraRes = await request(app)
        .post(`/api/companies/${companyId}/ai-connections`)
        .send({
          provider: "openai",
          method: "api_key",
          name: `Codex Plugin AI Extra ${i}`,
          ownership: "shared",
          allAgents: false,
          agentIds: [agentId],
          routing: {
            kind: "plugin",
            pluginKey,
            protocol: "responses",
            auth: "bearer",
          },
        });
      expect(extraRes.status).toBe(201);
      extraConnectionIds.push((extraRes.body as { connectionId: string }).connectionId);
    }

    let activeRevokes = 0;
    let maxConcurrentRevokes = 0;
    revokeHandler.mockClear();
    revokeHandler.mockImplementation(async () => {
      activeRevokes += 1;
      maxConcurrentRevokes = Math.max(maxConcurrentRevokes, activeRevokes);
      await new Promise((resolve) => setTimeout(resolve, 40));
      activeRevokes -= 1;
    });
    await aiProviderPluginService(db, workerManager).revokeAllForPlugin(pluginKey);
    expect(maxConcurrentRevokes).toBeGreaterThanOrEqual(10);
    expect(revokeHandler).toHaveBeenCalledWith({
      companyId,
      connectionId,
    });
    for (const extraId of extraConnectionIds) {
      expect(revokeHandler).toHaveBeenCalledWith({
        companyId,
        connectionId: extraId,
      });
    }
    revokeHandler.mockImplementation(async () => undefined);

    // 5. If access is revoked mid-flight while prepareAiProviderRuntime awaits, newly minted lease is immediately revoked
    revokeHandler.mockClear();
    prepareHandler.mockImplementationOnce(async () => {
      await db.update(toolConnections).set({ enabled: false }).where(eq(toolConnections.id, connectionId));
      return {
        baseUrl: "https://gateway.example.test/v1",
        apiKey: "raced-lease-key",
        model: "resolved-codex-model",
        leaseId: "lease-raced-1",
      };
    });
    await expect(
      prepareManagedAiRuntime(db, {
        companyId,
        agentId,
        responsibleUserId: userId,
        adapterType: "codex_local",
        binding: { mode: "shared", provider: "openai", method: "api_key", connectionId, grantId },
        pluginWorkerManager: workerManager,
        config: { model: "default" },
      }),
    ).rejects.toThrow();
    expect(revokeHandler).toHaveBeenCalledWith({
      companyId,
      connectionId,
      grantId,
      agentId,
      leaseId: "lease-raced-1",
    });
  });

  it("validates managedHarness manifest rules and auto-enables, hides from plugins, and resolves defaultModel at runtime", async () => {
    const validManaged: PaperclipPluginManifestV1 = {
      ...manifest,
      id: "example.managed-ai-valid",
      aiProvider: {
        name: "Managed AI",
        description: "Built-in managed AI harness",
        protocol: "chat",
        logoUrl: "/brands/apps/paperclip.svg",
        darkLogoUrl: "/brands/apps/paperclip-dark.svg",
        harnesses: ["opencode_local"],
        managedHarness: {
          baseHarness: "opencode_local",
          label: "Managed AI",
          hideFromPlugins: true,
          hideModelSelector: true,
          autoEnable: true,
        },
      },
    };
    expect(pluginManifestV1Schema.parse(validManaged).aiProvider?.managedHarness).toEqual({
      baseHarness: "opencode_local",
      label: "Managed AI",
      hideFromPlugins: true,
      hideModelSelector: true,
      autoEnable: true,
    });

    // Rejects incompatible protocol / baseHarness combination
    expect(
      pluginManifestV1Schema.safeParse({
        ...validManaged,
        id: "example.managed-ai-bad-protocol",
        aiProvider: {
          ...validManaged.aiProvider!,
          protocol: "chat",
          harnesses: ["codex_local"],
          managedHarness: { baseHarness: "codex_local" },
        },
      }).success,
    ).toBe(false);

    // Rejects baseHarness not present in harnesses allowlist
    expect(
      pluginManifestV1Schema.safeParse({
        ...validManaged,
        id: "example.managed-ai-missing-harness",
        aiProvider: {
          ...validManaged.aiProvider!,
          protocol: "chat",
          harnesses: ["hermes_local"],
          managedHarness: { baseHarness: "opencode_local" },
        },
      }).success,
    ).toBe(false);

    // Use a dedicated company so earlier connections from other tests do not affect hiddenCount
    const isolatedCompanyId = randomUUID();
    const isolatedAgentId = randomUUID();
    await db.insert(companies).values({
      id: isolatedCompanyId,
      name: "Managed Harness Fixture",
      issuePrefix: `MH${runSuffix.toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: isolatedAgentId,
      companyId: isolatedCompanyId,
      name: "Managed Harness Agent",
      adapterType: "opencode_local",
    });
    await db.insert(companyMemberships).values({
      companyId: isolatedCompanyId,
      principalId: userId,
      principalType: "user",
      status: "active",
      membershipRole: "owner",
    });

    const managedManifest: PaperclipPluginManifestV1 = {
      ...manifest,
      aiProvider: {
        ...manifest.aiProvider!,
        managedHarness: {
          baseHarness: "opencode_local",
          label: "Managed AI",
          hideFromPlugins: true,
          hideModelSelector: true,
          autoEnable: true,
        },
      },
    };
    await db.update(plugins).set({ manifestJson: managedManifest }).where(eq(plugins.id, pluginId));

    const isolatedApp = express();
    isolatedApp.use(express.json());
    isolatedApp.use((req, _res, next) => {
      req.actor = {
        type: "board",
        userId,
        companyIds: [isolatedCompanyId],
        source: "session",
        isInstanceAdmin: true,
        memberships: [{ companyId: isolatedCompanyId, membershipRole: "owner", status: "active" }],
      } as typeof req.actor;
      next();
    });
    isolatedApp.use("/api", aiConnectionRoutes(db, { pluginWorkerManager: workerManager }));
    isolatedApp.use("/api", toolAccessRoutes(db, { pluginWorkerManager: workerManager }));
    isolatedApp.use(errorHandler);

    // When unavailable, no managed connection is auto-created
    catalogHandler.mockResolvedValueOnce({
      available: false,
      reason: "Not enabled for stack",
      models: [],
    });
    const unavailableRes = await request(isolatedApp).get(`/api/companies/${isolatedCompanyId}/ai-connections`);
    expect(unavailableRes.status).toBe(200);
    const unavailableProvider = unavailableRes.body.pluginProviders.find(
      (p: { pluginKey: string }) => p.pluginKey === pluginKey,
    );
    expect(unavailableProvider).toMatchObject({
      pluginKey,
      available: false,
      managedHarness: {
        baseHarness: "opencode_local",
        label: "Managed AI",
        hideFromPlugins: true,
        hideModelSelector: true,
        autoEnable: true,
      },
    });
    expect(unavailableProvider.managedConnection).toBeUndefined();

    // Once available, concurrent GET /ai-connections auto-enable idempotently and return managedConnection
    const [firstRes, secondRes] = await Promise.all([
      request(isolatedApp).get(`/api/companies/${isolatedCompanyId}/ai-connections`),
      request(isolatedApp).get(`/api/companies/${isolatedCompanyId}/ai-connections`),
    ]);
    expect(firstRes.status).toBe(200);
    expect(secondRes.status).toBe(200);
    const firstProvider = firstRes.body.pluginProviders.find(
      (p: { pluginKey: string }) => p.pluginKey === pluginKey,
    );
    const secondProvider = secondRes.body.pluginProviders.find(
      (p: { pluginKey: string }) => p.pluginKey === pluginKey,
    );
    expect(firstProvider.managedConnection).toEqual(secondProvider.managedConnection);
    expect(firstProvider.managedConnection).toMatchObject({
      provider: "openai",
      method: "api_key",
    });
    const { connectionId, grantId } = firstProvider.managedConnection as {
      connectionId: string;
      grantId: string;
    };

    // Hidden from Plugins gallery, connections (default + permissions view with hiddenCount=0), applications, and attention
    const galleryRes = await request(isolatedApp).get(`/api/companies/${isolatedCompanyId}/tools/gallery`);
    expect(galleryRes.status).toBe(200);
    expect(galleryRes.body.apps.some((a: { slug: string }) => a.slug === aiProviderPluginSlug(pluginKey))).toBe(false);

    const connectionsRes = await request(isolatedApp).get(`/api/companies/${isolatedCompanyId}/tools/connections`);
    expect(connectionsRes.status).toBe(200);
    expect(connectionsRes.body.connections.some((c: { id: string }) => c.id === connectionId)).toBe(false);
    expect(connectionsRes.body.hiddenCount).toBe(0);

    const permsRes = await request(isolatedApp).get(`/api/companies/${isolatedCompanyId}/tools/connections?view=permissions`);
    expect(permsRes.status).toBe(200);
    expect(permsRes.body.connections.some((c: { id: string }) => c.id === connectionId)).toBe(false);
    expect(permsRes.body.hiddenCount).toBe(0);

    const applicationsRes = await request(isolatedApp).get(`/api/companies/${isolatedCompanyId}/tools/applications`);
    expect(applicationsRes.status).toBe(200);
    expect(
      applicationsRes.body.applications.some(
        (a: { applicationKey?: string | null }) => a.applicationKey === `app-gallery:${aiProviderPluginSlug(pluginKey)}`,
      ),
    ).toBe(false);

    const attentionRes = await request(isolatedApp).get(`/api/companies/${isolatedCompanyId}/tools/apps/attention`);
    expect(attentionRes.status).toBe(200);
    expect(
      attentionRes.body.apps.some((row: { connection: { id: string } }) => row.connection.id === connectionId),
    ).toBe(false);

    // At runtime, hideModelSelector omits stale saved model so the plugin resolves live defaultModel
    prepareHandler.mockResolvedValueOnce({
      baseUrl: "https://gateway.example.test/v1",
      apiKey: "managed-lease-key",
      model: "v2-default",
      leaseId: "lease-managed-1",
    });
    const runtime = await prepareManagedAiRuntime(db, {
      companyId: isolatedCompanyId,
      agentId: isolatedAgentId,
      responsibleUserId: userId,
      adapterType: "opencode_local",
      binding: { mode: "shared", provider: "openai", method: "api_key", connectionId, grantId },
      pluginWorkerManager: workerManager,
      config: { model: "paperclip/stale-model" },
    });
    expect(prepareHandler).toHaveBeenCalledWith({
      companyId: isolatedCompanyId,
      connectionId,
      grantId,
      agentId: isolatedAgentId,
      protocol: "chat",
      isProbe: false,
    });
    expect(runtime.config.model).toBe("paperclip/v2-default");
    await runtime.cleanup();
    expect(revokeHandler).toHaveBeenCalledWith({
      companyId: isolatedCompanyId,
      connectionId,
      grantId,
      agentId: isolatedAgentId,
      leaseId: "lease-managed-1",
    });

    // Activity log recorded exactly one provisioning entry and no duplicate entries on unchanged reads
    const initialLogs = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.companyId, isolatedCompanyId));
    expect(initialLogs.filter((entry) => entry.action === "ai_connection.managed_provisioned")).toHaveLength(1);
    await request(isolatedApp).get(`/api/companies/${isolatedCompanyId}/ai-connections`);
    const afterReadLogs = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.companyId, isolatedCompanyId));
    expect(afterReadLogs).toHaveLength(initialLogs.length);

    // When hideModelSelector is true and worker omits model, prepareRuntime falls back to live catalog defaultModel
    prepareHandler.mockResolvedValueOnce({
      baseUrl: "https://gateway.example.test/v1",
      apiKey: "managed-lease-key-2",
      leaseId: "lease-managed-2",
    });
    const fallbackRuntime = await prepareManagedAiRuntime(db, {
      companyId: isolatedCompanyId,
      agentId: isolatedAgentId,
      responsibleUserId: userId,
      adapterType: "opencode_local",
      binding: { mode: "shared", provider: "openai", method: "api_key", connectionId, grantId },
      pluginWorkerManager: workerManager,
      config: { model: "paperclip/retired-model" },
    });
    expect(fallbackRuntime.config.model).toBe("paperclip/default");
    await fallbackRuntime.cleanup();

    // When autoEnable is false, an existing active company-shared connection is still discovered
    await db
      .update(plugins)
      .set({
        manifestJson: {
          ...managedManifest,
          aiProvider: {
            ...managedManifest.aiProvider!,
            managedHarness: {
              ...managedManifest.aiProvider!.managedHarness!,
              autoEnable: false,
            },
          },
        },
      })
      .where(eq(plugins.id, pluginId));
    const manualDiscoverRes = await request(isolatedApp).get(`/api/companies/${isolatedCompanyId}/ai-connections`);
    expect(manualDiscoverRes.status).toBe(200);
    const manualProvider = manualDiscoverRes.body.pluginProviders.find(
      (p: { pluginKey: string }) => p.pluginKey === pluginKey,
    );
    expect(manualProvider.managedConnection).toEqual({
      connectionId,
      grantId,
      provider: "openai",
      method: "api_key",
    });

    // When the grant is restricted to a different user, unauthorized callers do NOT receive managedConnection
    const otherUserId = `bob-${runSuffix}`;
    await db.insert(authUsers).values({
      id: otherUserId,
      name: "Bob",
      email: `${otherUserId}@fixture.example.test`,
      createdAt: new Date(),
      updatedAt: new Date(),
    }).onConflictDoNothing();
    await db.insert(connectionGrantMembers).values({
      companyId: isolatedCompanyId,
      grantId,
      subjectType: "user",
      subjectId: otherUserId,
    });
    const restrictedRes = await request(isolatedApp).get(`/api/companies/${isolatedCompanyId}/ai-connections`);
    expect(restrictedRes.status).toBe(200);
    const restrictedProvider = restrictedRes.body.pluginProviders.find(
      (p: { pluginKey: string }) => p.pluginKey === pluginKey,
    );
    expect(restrictedProvider.managedConnection).toBeUndefined();
    await db.delete(connectionGrantMembers).where(eq(connectionGrantMembers.grantId, grantId));

    // Re-enable autoEnable, then explicitly revoke the grant: GET /ai-connections must NOT restore revoked access
    await db.update(plugins).set({ manifestJson: managedManifest }).where(eq(plugins.id, pluginId));
    await db
      .update(connectionGrants)
      .set({ status: "revoked", revokedAt: new Date() })
      .where(eq(connectionGrants.id, grantId));
    const afterRevokeRes = await request(isolatedApp).get(`/api/companies/${isolatedCompanyId}/ai-connections`);
    expect(afterRevokeRes.status).toBe(200);
    const afterRevokeProvider = afterRevokeRes.body.pluginProviders.find(
      (p: { pluginKey: string }) => p.pluginKey === pluginKey,
    );
    expect(afterRevokeProvider.managedConnection).toBeUndefined();
    const [recheckedGrant] = await db
      .select()
      .from(connectionGrants)
      .where(eq(connectionGrants.id, grantId));
    expect(recheckedGrant?.status).toBe("revoked");
  });

  it("enforces verified allowedUserEmailDomains across discovery, auto-enable, creation, binding, and probes", async () => {
    const gatedCompanyId = randomUUID();
    const gatedAgentId = randomUUID();
    const allowedUserId = `emp-${runSuffix}`;
    const unverifiedUserId = `unverified-${runSuffix}`;
    const externalUserId = `external-${runSuffix}`;
    const spoofedUserId = `spoof-${runSuffix}`;

    await db.insert(companies).values({
      id: gatedCompanyId,
      name: "Email Gated AI Company",
      issuePrefix: `EG${runSuffix.toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: gatedAgentId,
      companyId: gatedCompanyId,
      name: "Email Gated Agent",
      adapterType: "opencode_local",
    });
    await db.insert(authUsers).values([
      {
        id: allowedUserId,
        name: "Allowed Employee",
        email: `alice@staff.example.test`,
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: unverifiedUserId,
        name: "Unverified Employee",
        email: `bob@staff.example.test`,
        emailVerified: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: externalUserId,
        name: "External User",
        email: `carol@customer.example.test`,
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: spoofedUserId,
        name: "Spoofed Domain User",
        email: `dave@notstaff.example.test`,
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);
    await db.insert(companyMemberships).values(
      [allowedUserId, unverifiedUserId, externalUserId, spoofedUserId].map((principalId) => ({
        companyId: gatedCompanyId,
        principalId,
        principalType: "user" as const,
        status: "active" as const,
        membershipRole: "owner" as const,
      })),
    );

    const gatedManifest: PaperclipPluginManifestV1 = {
      ...manifest,
      aiProvider: {
        ...manifest.aiProvider!,
        managedHarness: {
          baseHarness: "opencode_local",
          label: "Staff Managed AI",
          hideFromPlugins: true,
          hideModelSelector: true,
          autoEnable: true,
        },
      },
    };
    await db.update(plugins).set({ manifestJson: gatedManifest }).where(eq(plugins.id, pluginId));

    catalogHandler.mockResolvedValue({
      available: true,
      defaultModel: "default",
      models: [{ id: "default", label: "Staff Default" }],
      allowedUserEmailDomains: ["staff.example.test"],
    });

    const svc = aiProviderPluginService(db, workerManager);

    // Background startup provisioning skips email-gated providers
    await svc.ensureManagedConnectionsForPlugin(pluginKey);
    const beforeVisitConnections = await db
      .select()
      .from(toolConnections)
      .where(eq(toolConnections.companyId, gatedCompanyId));
    expect(beforeVisitConnections).toHaveLength(0);

    // Helper app impersonating a given board user
    const makeUserApp = (actorUserId: string) => {
      const userApp = express();
      userApp.use(express.json());
      userApp.use((req, _res, next) => {
        req.actor = {
          type: "board",
          userId: actorUserId,
          companyIds: [gatedCompanyId],
          source: "session",
          isInstanceAdmin: false,
          memberships: [{ companyId: gatedCompanyId, membershipRole: "owner", status: "active" }],
        } as typeof req.actor;
        next();
      });
      userApp.use("/api", aiConnectionRoutes(db, { pluginWorkerManager: workerManager }));
      userApp.use(errorHandler);
      return userApp;
    };

    // Unverified, external, and spoofed-domain users see available:false, no managedConnection, and no leaked allowlist
    for (const deniedUserId of [unverifiedUserId, externalUserId, spoofedUserId]) {
      const res = await request(makeUserApp(deniedUserId)).get(`/api/companies/${gatedCompanyId}/ai-connections`);
      expect(res.status).toBe(200);
      const entry = res.body.pluginProviders.find((p: { pluginKey: string }) => p.pluginKey === pluginKey);
      expect(entry).toMatchObject({
        pluginKey,
        available: false,
        reason: "This AI provider is restricted to authorized accounts.",
        models: [],
      });
      expect(entry.managedConnection).toBeUndefined();
      expect(entry.allowedUserEmailDomains).toBeUndefined();
    }

    // Missing userId fails closed too
    const anonList = await svc.listProviders({ companyId: gatedCompanyId, userId: null });
    expect(anonList.find((p) => p.pluginKey === pluginKey)).toMatchObject({
      available: false,
      models: [],
    });

    // Verified @staff.example.test user sees available:true and auto-provisions the managed connection
    const allowedRes = await request(makeUserApp(allowedUserId)).get(`/api/companies/${gatedCompanyId}/ai-connections`);
    expect(allowedRes.status).toBe(200);
    const allowedEntry = allowedRes.body.pluginProviders.find((p: { pluginKey: string }) => p.pluginKey === pluginKey);
    expect(allowedEntry).toMatchObject({
      pluginKey,
      available: true,
      defaultModel: "default",
      managedConnection: { provider: "openai", method: "api_key" },
    });
    expect(allowedEntry.allowedUserEmailDomains).toBeUndefined();
    const { connectionId, grantId } = allowedEntry.managedConnection as { connectionId: string; grantId: string };

    // Even after the managed connection exists in the company, ineligible collaborators do NOT see it in connections[]
    const externalAfterRes = await request(makeUserApp(externalUserId)).get(`/api/companies/${gatedCompanyId}/ai-connections`);
    expect(externalAfterRes.status).toBe(200);
    expect(externalAfterRes.body.connections.some((c: { id: string }) => c.id === connectionId)).toBe(false);

    // During a catalog outage where email eligibility cannot be verified, discovery fails closed too
    resetAiProviderPluginCachesForTest(db, workerManager);
    catalogHandler.mockRejectedValueOnce(new Error("gateway timeout"));
    const outageRes = await request(makeUserApp(externalUserId)).get(`/api/companies/${gatedCompanyId}/ai-connections`);
    expect(outageRes.status).toBe(200);
    expect(outageRes.body.connections.some((c: { id: string }) => c.id === connectionId)).toBe(false);
    resetAiProviderPluginCachesForTest(db, workerManager);

    // Ineligible users receive 403 on manual creation, agent binding validation, and user-verified probes
    const createDenied = await request(makeUserApp(externalUserId))
      .post(`/api/companies/${gatedCompanyId}/ai-connections`)
      .send({
        provider: "openai",
        method: "api_key",
        name: "Unauthorized Staff AI",
        ownership: "shared",
        allAgents: true,
        routing: { kind: "plugin", pluginKey, protocol: "chat", auth: "bearer" },
      });
    expect(createDenied.status).toBe(403);

    await expect(svc.assertUserEligibleForPlugin(pluginKey, externalUserId)).rejects.toMatchObject({ status: 403 });
    await expect(svc.assertUserEligibleForPlugin(pluginKey, unverifiedUserId)).rejects.toMatchObject({ status: 403 });
    await expect(svc.assertUserEligibleForPlugin(pluginKey, spoofedUserId)).rejects.toMatchObject({ status: 403 });
    await expect(svc.assertUserEligibleForPlugin(pluginKey, null)).rejects.toMatchObject({ status: 403 });
    await expect(svc.assertUserEligibleForPlugin(pluginKey, allowedUserId)).resolves.toBeUndefined();

    // Runtime credential preparation enforces verified email eligibility unconditionally before worker mint
    prepareHandler.mockClear();
    for (const deniedRuntimeUser of [externalUserId, unverifiedUserId, spoofedUserId]) {
      await expect(
        prepareManagedAiRuntime(db, {
          companyId: gatedCompanyId,
          agentId: gatedAgentId,
          responsibleUserId: deniedRuntimeUser,
          adapterType: "opencode_local",
          binding: { mode: "shared", provider: "openai", method: "api_key", connectionId, grantId },
          pluginWorkerManager: workerManager,
          config: { model: "default" },
        }),
      ).rejects.toMatchObject({ status: 403 });
    }
    expect(prepareHandler).not.toHaveBeenCalled();

    // Verified employee run succeeds
    prepareHandler.mockResolvedValueOnce({
      baseUrl: "https://gateway.example.test/v1",
      apiKey: "staff-probe-key",
      model: "default",
      leaseId: "lease-staff-1",
    });
    const staffRuntime = await prepareManagedAiRuntime(db, {
      companyId: gatedCompanyId,
      agentId: gatedAgentId,
      responsibleUserId: allowedUserId,
      adapterType: "opencode_local",
      binding: { mode: "shared", provider: "openai", method: "api_key", connectionId, grantId },
      pluginWorkerManager: workerManager,
      config: { model: "default" },
    });
    expect(staffRuntime.config.model).toBe("paperclip/default");
    await staffRuntime.cleanup();
  });
});
