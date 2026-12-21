import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  agents,
  authUsers,
  closeRegisteredClients,
  companies,
  companyMemberships,
  connectionGrants,
  createDb,
  heartbeatRuns,
  plugins,
  toolApplications,
  toolConnections,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "@paperclipai/db/test-embedded-postgres";
import {
  aiProviderCatalogResultSchema,
  aiProviderPluginManagedHarnessSchema,
  CLOUD_TRIAL_EXHAUSTED_ERROR_CODE,
  type AiProviderCatalogResult,
  type PaperclipPluginManifestV1,
} from "@paperclipai/shared";
import { createIsolatedTestHome } from "./helpers/isolated-test-home.js";
import {
  aiProviderPluginService,
  resetAiProviderPluginCachesForTest,
} from "../services/ai-provider-plugin.js";
import {
  CloudTrialExhaustedError,
  createCloudTrialInferenceController,
} from "../services/cloud-trial-inference.js";
import {
  findExhaustedManagedAiAgentIds,
  isManagedAiAgentProviderExhausted,
  isManagedAiBudgetExhaustedMessage,
} from "../services/managed-ai-exhaustion.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";

let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
const externalTestDatabaseUrl = process.env.PAPERCLIP_TEST_DATABASE_URL?.trim();
let db: ReturnType<typeof createDb>;
let isolatedHome: ReturnType<typeof createIsolatedTestHome> | undefined;

const runSuffix = randomUUID().replace(/-/g, "").slice(0, 6);
const companyId = randomUUID();
const agentId = randomUUID();
const pluginId = randomUUID();
const pluginKey = `fixture.starter-ai-${runSuffix}`;
const userId = `user-${runSuffix}`;

const manifest: PaperclipPluginManifestV1 = {
  id: pluginKey,
  apiVersion: 1,
  version: "0.1.0",
  displayName: "Starter AI",
  description: "Starter managed AI provider",
  author: "Fixture",
  categories: ["connector"],
  capabilities: ["ai.providers.provide"],
  aiProvider: {
    name: "Starter AI",
    description: "Starter managed AI provider",
    protocol: "chat",
    harnesses: ["opencode_local"],
    managedHarness: {
      baseHarness: "opencode_local",
      label: "Starter AI",
      hideFromPlugins: true,
      hideModelSelector: true,
      autoEnable: true,
      hideFromProviderPicker: true,
      onboardingAutoAssign: true,
    },
  },
  entrypoints: { worker: "./dist/worker.js" },
};

let catalogState: AiProviderCatalogResult = {
  available: true,
  defaultModel: "default",
  models: [{ id: "default", label: "Starter Default" }],
};
let prepareError: Error | null = null;

function createMockWorkerManager(): PluginWorkerManager {
  return {
    isRunning: vi.fn((id: string) => id === pluginId),
    getWorker: vi.fn((id: string) => (id === pluginId ? { id: pluginId } : undefined)),
    call: vi.fn(async (_id: string, method: string) => {
      if (method === "getAiProviderCatalog") return catalogState;
      if (method === "prepareAiProviderRuntime") {
        if (prepareError) throw prepareError;
        return {
          baseUrl: "https://gateway.example.test/v1",
          apiKey: "lease-token",
          model: "default",
          leaseId: "lease-1",
        };
      }
      if (method === "revokeAiProviderRuntime") return undefined;
      throw new Error(`Unexpected RPC ${method}`);
    }),
  } as unknown as PluginWorkerManager;
}

describe("managed AI provider exhaustion & migration", () => {
  beforeAll(async () => {
    isolatedHome = createIsolatedTestHome();
    vi.stubEnv("PAPERCLIP_HOME", isolatedHome.home);
    if (externalTestDatabaseUrl) {
      db = createDb(externalTestDatabaseUrl);
    } else {
      database = await startEmbeddedPostgresTestDatabase("managed-ai-exhaustion-db-");
      db = createDb(database.connectionString);
    }

    const now = new Date();
    await db.insert(authUsers).values({
      id: userId,
      name: "Test User",
      email: `${userId}@example.test`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(companies).values({
      id: companyId,
      name: "Starter Co",
      issuePrefix: `ST${runSuffix.slice(0, 3).toUpperCase()}`,
      status: "active",
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: "owner",
    });
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey,
      packageName: `@fixture/${pluginKey}`,
      version: "0.1.0",
      apiVersion: 1,
      categories: ["connector"],
      manifestJson: manifest,
      status: "ready",
    });
  }, 90_000);

  afterAll(async () => {
    if (externalTestDatabaseUrl) await closeRegisteredClients(externalTestDatabaseUrl);
    await db?.$client.end();
    await database?.cleanup();
    isolatedHome?.cleanup();
  });

  beforeEach(async () => {
    resetAiProviderPluginCachesForTest();
    catalogState = {
      available: true,
      defaultModel: "default",
      models: [{ id: "default", label: "Starter Default" }],
    };
    prepareError = null;
    await db.delete(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId));
    await db.delete(agents).where(eq(agents.companyId, companyId));
    await db.delete(connectionGrants).where(eq(connectionGrants.companyId, companyId));
    await db.delete(toolConnections).where(eq(toolConnections.companyId, companyId));
    await db.delete(toolApplications).where(eq(toolApplications.companyId, companyId));
  });

  it("validates hideFromProviderPicker, onboardingAutoAssign, and budgetExhausted schemas", () => {
    const defaults = aiProviderPluginManagedHarnessSchema.parse({ baseHarness: "opencode_local" });
    expect(defaults.hideFromProviderPicker).toBeUndefined();
    expect(defaults.onboardingAutoAssign).toBeUndefined();

    const parsed = aiProviderPluginManagedHarnessSchema.parse({
      baseHarness: "opencode_local",
      hideFromProviderPicker: true,
      onboardingAutoAssign: true,
    });
    expect(parsed.hideFromProviderPicker).toBe(true);
    expect(parsed.onboardingAutoAssign).toBe(true);

    const cat = aiProviderCatalogResultSchema.parse({
      available: true,
      budgetExhausted: true,
      models: [{ id: "default", label: "Default" }],
    });
    expect(cat.budgetExhausted).toBe(true);
    expect(isManagedAiBudgetExhaustedMessage("Your starter credit has been used up")).toBe(true);
    expect(isManagedAiBudgetExhaustedMessage("Upstream failed (provider_budget_exceeded)")).toBe(true);
    expect(isManagedAiBudgetExhaustedMessage("Upstream failed (managed_ai_budget_exhausted)")).toBe(true);
  });

  it("throws CloudTrialExhaustedError on prepareRuntime when catalog or worker reports budget exhaustion", async () => {
    const workerManager = createMockWorkerManager();
    const svc = aiProviderPluginService(db, workerManager);

    catalogState = {
      available: true,
      budgetExhausted: true,
      defaultModel: "default",
      models: [{ id: "default", label: "Starter Default" }],
    };
    await expect(
      svc.prepareRuntime(pluginKey, {
        companyId,
        connectionId: "conn-1",
        grantId: "grant-1",
        agentId,
        protocol: "chat",
        isProbe: false,
      }),
    ).rejects.toBeInstanceOf(CloudTrialExhaustedError);

    catalogState = {
      available: true,
      defaultModel: "default",
      models: [{ id: "default", label: "Starter Default" }],
    };
    prepareError = new Error("Your starter credit has been used up. (managed_ai_budget_exhausted)");
    await expect(
      svc.prepareRuntime(pluginKey, {
        companyId,
        connectionId: "conn-1",
        grantId: "grant-1",
        agentId,
        protocol: "chat",
        isProbe: false,
      }),
    ).rejects.toBeInstanceOf(CloudTrialExhaustedError);
  });

  it("surfaces exhausted managed AI agents in cloud-inference status and migrates them onto a user AI connection", async () => {
    const workerManager = createMockWorkerManager();
    const providers = await aiProviderPluginService(db, workerManager).listProviders({ companyId });
    const managed = providers.find((p) => p.pluginKey === pluginKey);
    expect(managed?.managedConnection).toBeDefined();

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Starter Agent",
      role: "ceo",
      adapterType: "opencode_local",
      adapterConfig: { model: "paperclip/default" },
      runtimeConfig: {
        aiConnection: {
          mode: "shared",
          provider: "openai",
          method: "api_key",
          connectionId: managed!.managedConnection!.connectionId,
          grantId: managed!.managedConnection!.grantId,
        },
      },
      status: "idle",
      createdByUserId: userId,
    });

    const controller = createCloudTrialInferenceController({ env: {} });

    // Before exhaustion: status is not blocked.
    const before = await controller.getCompanyStatus(db, companyId, {
      pluginWorkerManager: workerManager,
    });
    expect(before.llmBlocked).toBe(false);
    expect(before.gateReason).toBeNull();

    // Once the starter allowance exhausts: status immediately gates & lists the agent for migration.
    resetAiProviderPluginCachesForTest();
    catalogState = {
      available: true,
      budgetExhausted: true,
      defaultModel: "default",
      models: [{ id: "default", label: "Starter Default" }],
    };
    const exhausted = await controller.getCompanyStatus(db, companyId, {
      pluginWorkerManager: workerManager,
    });
    expect(exhausted.enabled).toBe(true);
    expect(exhausted.status).toBe("exhausted");
    expect(exhausted.gateReason).toBe("exhausted");
    expect(exhausted.llmBlocked).toBe(true);
    expect(exhausted.trialAgentIds).toEqual([agentId]);

    // User connects their own Anthropic subscription/API key and runs migrateTrialAgents.
    const userAppId = randomUUID();
    const userConnId = randomUUID();
    const userGrantId = randomUUID();
    await db.insert(toolApplications).values({
      id: userAppId,
      companyId,
      applicationKey: `anthropic-${runSuffix}`,
      name: "Anthropic",
      type: "mcp_http",
    });
    await db.insert(toolConnections).values({
      id: userConnId,
      companyId,
      applicationId: userAppId,
      uid: `anthropic-user-${runSuffix}`,
      name: "My Claude",
      connectionPurpose: "ai",
      ownership: "customer",
      transport: "runtime_auth",
      authKind: "oauth",
      credentialPolicy: "per_user",
      status: "active",
      enabled: true,
      healthStatus: "ok",
      config: { ai: { provider: "anthropic", method: "subscription" } },
      createdByUserId: userId,
    });
    await db.insert(connectionGrants).values({
      id: userGrantId,
      companyId,
      connectionId: userConnId,
      kind: "user",
      subjectUserId: userId,
      status: "active",
    });

    const migrated = await controller.migrateTrialAgents(
      db,
      companyId,
      {
        connectionId: userConnId,
        grantId: userGrantId,
        provider: "anthropic",
        method: "subscription",
        ownership: "personal",
        resumeBlockedWork: false,
      },
      { userId },
      { pluginWorkerManager: workerManager },
    );
    expect(migrated.migratedCount).toBe(1);
    expect(migrated.agents[0]?.agentId).toBe(agentId);

    // After migration, company is no longer blocked.
    const after = await controller.getCompanyStatus(db, companyId, {
      pluginWorkerManager: workerManager,
    });
    expect(after.llmBlocked).toBe(false);
    expect(after.gateReason).toBeNull();
  });

  it("checks authoritative live provider catalog (ignoring spoofed text) and ignores unused exhausted managed providers", async () => {
    const unusedPluginId = randomUUID();
    const unusedPluginKey = `fixture.unused-starter-${runSuffix}`;
    const unusedManifest: PaperclipPluginManifestV1 = {
      ...manifest,
      id: unusedPluginKey,
      displayName: "Unused Starter",
      aiProvider: {
        ...manifest.aiProvider!,
        name: "Unused Starter",
        managedHarness: {
          ...manifest.aiProvider!.managedHarness!,
          label: "Unused Starter",
        },
      },
    };
    await db.insert(plugins).values({
      id: unusedPluginId,
      pluginKey: unusedPluginKey,
      packageName: `@fixture/${unusedPluginKey}`,
      version: "0.1.0",
      apiVersion: 1,
      categories: ["connector"],
      manifestJson: unusedManifest,
      status: "ready",
    });

    const multiWorkerManager = {
      isRunning: vi.fn((id: string) => id === pluginId || id === unusedPluginId),
      getWorker: vi.fn((id: string) => (id === pluginId || id === unusedPluginId ? { id } : undefined)),
      call: vi.fn(async (id: string, method: string) => {
        if (method === "getAiProviderCatalog") {
          if (id === unusedPluginId) {
            return {
              available: true,
              budgetExhausted: true,
              defaultModel: "default",
              models: [{ id: "default", label: "Unused Default" }],
            };
          }
          return catalogState;
        }
        throw new Error(`Unexpected RPC ${method}`);
      }),
    } as unknown as PluginWorkerManager;

    try {
      const providers = await aiProviderPluginService(db, multiWorkerManager).listProviders({ companyId });
      const managed = providers.find((p) => p.pluginKey === pluginKey);
      expect(managed?.managedConnection).toBeDefined();

      const healthyRuntimeConfig = {
        aiConnection: {
          mode: "shared",
          provider: managed!.managedConnection!.provider,
          method: managed!.managedConnection!.method,
          connectionId: managed!.managedConnection!.connectionId,
          grantId: managed!.managedConnection!.grantId,
        },
      };
      await db.insert(agents).values({
        id: agentId,
        companyId,
        name: "Healthy Managed Agent",
        role: "engineer",
        adapterType: "opencode_local",
        adapterConfig: { model: "paperclip/default" },
        runtimeConfig: healthyRuntimeConfig,
        createdByUserId: userId,
      });

      // Authoritative catalog check returns false when the agent's provider is NOT exhausted
      // (even if another unused managed plugin is exhausted, or arbitrary output text mentions budget_exceeded).
      catalogState = {
        available: true,
        budgetExhausted: false,
        defaultModel: "default",
        models: [{ id: "default", label: "Starter Default" }],
      };
      expect(
        await isManagedAiAgentProviderExhausted(db, multiWorkerManager, {
          companyId,
          runtimeConfig: healthyRuntimeConfig,
        }),
      ).toBe(false);
      // Non-managed agent is never treated as managed-AI exhausted.
      expect(
        await isManagedAiAgentProviderExhausted(db, multiWorkerManager, {
          companyId,
          runtimeConfig: {},
        }),
      ).toBe(false);

      // Unused exhausted managed plugin does NOT gate healthy agents or trigger default migration.
      const controller = createCloudTrialInferenceController({ env: {} });
      const status = await controller.getCompanyStatus(db, companyId, {
        pluginWorkerManager: multiWorkerManager,
      });
      expect(status.llmBlocked).toBe(false);
      expect(status.trialAgentIds).toEqual([]);

      // When the agent's own provider becomes exhausted, authoritative check returns true,
      // and a slow/hanging unrelated provider worker never delays or blocks completion.
      catalogState = {
        available: true,
        budgetExhausted: true,
        defaultModel: "default",
        models: [{ id: "default", label: "Starter Default" }],
      };
      const slowUnrelatedCall = vi.fn(() => new Promise(() => {}));
      const isolatedWorkerManager = {
        isRunning: vi.fn((id: string) => id === pluginId || id === unusedPluginId),
        getWorker: vi.fn((id: string) => (id === pluginId || id === unusedPluginId ? { id } : undefined)),
        call: vi.fn(async (id: string, method: string) => {
          if (id === unusedPluginId) return slowUnrelatedCall();
          if (method === "getAiProviderCatalog") return catalogState;
          throw new Error(`Unexpected RPC ${method}`);
        }),
      } as unknown as PluginWorkerManager;
      expect(
        await isManagedAiAgentProviderExhausted(db, isolatedWorkerManager, {
          companyId,
          runtimeConfig: healthyRuntimeConfig,
        }),
      ).toBe(true);
      expect(slowUnrelatedCall).not.toHaveBeenCalled();
    } finally {
      await db.delete(plugins).where(eq(plugins.id, unusedPluginId));
    }
  });

  it("does not migrate managed agents whose older exhaustion failure was cleared by a newer successful run or healthy live catalog", async () => {
    const workerManager = createMockWorkerManager();
    const providers = await aiProviderPluginService(db, workerManager).listProviders({ companyId });
    const managed = providers.find((p) => p.pluginKey === pluginKey);
    expect(managed?.managedConnection).toBeDefined();

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Restored Agent",
      role: "engineer",
      adapterType: "opencode_local",
      adapterConfig: { model: "paperclip/default" },
      runtimeConfig: {
        aiConnection: {
          mode: "shared",
          provider: managed!.managedConnection!.provider,
          method: managed!.managedConnection!.method,
          connectionId: managed!.managedConnection!.connectionId,
          grantId: managed!.managedConnection!.grantId,
        },
      },
      createdByUserId: userId,
    });

    const earlier = new Date("2026-01-01T00:00:00.000Z");
    const later = new Date("2026-01-01T01:00:00.000Z");

    // 1. Only a failed exhaustion run exists -> DB fallback identifies the agent when no worker manager is given,
    //    but a healthy live catalog (budgetExhausted: false) authoritatively clears it.
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId,
      invocationSource: "assignment",
      status: "failed",
      errorCode: CLOUD_TRIAL_EXHAUSTED_ERROR_CODE,
      createdAt: earlier,
      finishedAt: earlier,
    });

    const exhaustedWithoutLive = await findExhaustedManagedAiAgentIds(db, companyId);
    expect([...exhaustedWithoutLive]).toEqual([agentId]);

    // An available catalog that omits budgetExhausted must NOT clear recorded exhaustion.
    resetAiProviderPluginCachesForTest();
    catalogState = {
      available: true,
      defaultModel: "default",
      models: [{ id: "default", label: "Starter Default" }],
    };
    const stillExhaustedWhenOmitted = await findExhaustedManagedAiAgentIds(db, companyId, {
      pluginWorkerManager: workerManager,
    });
    expect([...stillExhaustedWhenOmitted]).toEqual([agentId]);

    // An explicit budgetExhausted: false clears recorded exhaustion.
    resetAiProviderPluginCachesForTest();
    catalogState = {
      available: true,
      budgetExhausted: false,
      defaultModel: "default",
      models: [{ id: "default", label: "Starter Default" }],
    };
    const clearedByLiveCatalog = await findExhaustedManagedAiAgentIds(db, companyId, {
      pluginWorkerManager: workerManager,
    });
    expect([...clearedByLiveCatalog]).toEqual([]);

    // 2. A newer succeeded run clears the older exhaustion failure even without a live worker catalog check.
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId,
      invocationSource: "assignment",
      status: "succeeded",
      createdAt: later,
      finishedAt: later,
    });

    const clearedByNewerSuccess = await findExhaustedManagedAiAgentIds(db, companyId);
    expect([...clearedByNewerSuccess]).toEqual([]);
  });
});
