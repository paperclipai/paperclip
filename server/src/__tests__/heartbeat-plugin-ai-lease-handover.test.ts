import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { agents, heartbeatRuns, plugins } from "@paperclipai/db";
import type { NativeSessionBackend } from "@paperclipai/paperclip-runner";
import type {
  AiProviderCatalogResult,
  AiProviderRevokeRequest,
  AiProviderRuntimeRequest,
  AiProviderRuntimeResult,
  PaperclipPluginManifestV1,
} from "@paperclipai/shared";
import { afterEach, expect, it, vi } from "vitest";
import { aiConnectionService } from "../services/ai-connections.js";
import { resetAiProviderPluginCachesForTest } from "../services/ai-provider-plugin.js";
import { heartbeatService } from "../services/heartbeat.js";
import { detachNativeSessionsForRestart } from "../services/native-runtime/native-session-executor.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import { createNativeRestartSuspensionHarness } from "./helpers/heartbeat-native-restart-suspension-harness.js";
import { describeEmbeddedPostgres, nativeRestartFixture } from "./helpers/native-restart.js";

describeEmbeddedPostgres("heartbeat plugin AI lease handling across shutdown handover and terminal exits", () => {
  const fixture = nativeRestartFixture();
  const { seedRecoverableRun } = createNativeRestartSuspensionHarness(fixture);

  const pluginId = randomUUID();
  const pluginKey = `fixture.handover-plugin-ai-${randomUUID().replace(/-/g, "").slice(0, 6)}`;
  const manifest: PaperclipPluginManifestV1 = {
    id: pluginKey,
    apiVersion: 1,
    version: "0.1.0",
    displayName: "Handover Fixture AI",
    description: "Fixture plugin-managed AI provider for heartbeat shutdown handover tests",
    author: "Tests",
    categories: ["connector"],
    capabilities: ["ai.providers.provide", "http.outbound"],
    aiProvider: {
      name: "Handover Fixture AI",
      description: "Fixture plugin-managed AI provider",
      protocol: "responses",
      logoUrl: "/brands/apps/paperclip.svg",
      darkLogoUrl: "/brands/apps/paperclip-dark.svg",
      harnesses: ["codex_local"],
    },
    entrypoints: { worker: "worker.js" },
  };

  let leaseSeq = 0;
  const catalogHandler = vi.fn(async (): Promise<AiProviderCatalogResult> => ({
    available: true,
    defaultModel: "default",
    models: [{ id: "default", label: "Default Model" }],
  }));
  const prepareHandler = vi.fn(async (params: AiProviderRuntimeRequest): Promise<AiProviderRuntimeResult> => {
    leaseSeq += 1;
    return {
      baseUrl: "https://gateway.example.test/v1/tenant/handover-ai/v1",
      apiKey: `handover-lease-token-${leaseSeq}`,
      model: params.model ?? "default",
      leaseId: `lease-handover-${leaseSeq}`,
    };
  });
  const revokeHandler = vi.fn(async (_params: AiProviderRevokeRequest): Promise<void> => {});

  const pluginWorkerManager = {
    isRunning: vi.fn((id: string) => id === pluginId),
    call: vi.fn(async (_id: string, method: string, params: unknown) => {
      if (method === "getAiProviderCatalog") return catalogHandler();
      if (method === "prepareAiProviderRuntime") return prepareHandler(params as AiProviderRuntimeRequest);
      if (method === "revokeAiProviderRuntime") return revokeHandler(params as AiProviderRevokeRequest);
      throw new Error(`Unexpected plugin RPC method: ${method}`);
    }),
  } as unknown as PluginWorkerManager;

  afterEach(() => {
    catalogHandler.mockClear();
    prepareHandler.mockClear();
    revokeHandler.mockClear();
  });

  async function seedPluginAiRun(label: string) {
    const f = await seedRecoverableRun(label, true);
    resetAiProviderPluginCachesForTest(f.db, pluginWorkerManager);
    await f.db
      .insert(plugins)
      .values({
        id: pluginId,
        pluginKey,
        packageName: pluginKey,
        version: "0.1.0",
        manifestJson: manifest,
        status: "ready",
      })
      .onConflictDoNothing();
    const [run] = await f.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
    const userId = run.responsibleUserId!;
    const agentId = run.agentId;
    const { connectionId, grantId } = await aiConnectionService(f.db).save(
      fixture.current.companyId,
      userId,
      {
        provider: "openai",
        method: "api_key",
        name: `Handover Plugin AI ${label}`,
        ownership: "shared",
        allAgents: false,
        agentIds: [agentId],
        routing: {
          kind: "plugin",
          pluginKey,
          protocol: "responses",
          auth: "bearer",
          models: [],
        },
      },
      "",
    );
    await f.db
      .update(agents)
      .set({
        runtimeConfig: {
          aiConnection: {
            mode: "shared",
            provider: "openai",
            method: "api_key",
            connectionId,
            grantId,
          },
        },
      })
      .where(eq(agents.id, agentId));
    return { ...f, agentId, connectionId, grantId };
  }

  function mockBackend(onOpen: () => Promise<never>): () => NativeSessionBackend {
    return () =>
      ({
        async descriptor() {
          return {
            kind: "mock",
            name: "handover-plugin-ai",
            version: "1",
            capabilities: {
              resume: true,
              typedEvents: true,
              steering: false,
              interruption: true,
              structuredResult: true,
            },
            runtimeContextCapabilities: {
              instructions: "native",
              skills: "native",
              mcp: "native",
            },
          };
        },
        openSession: onOpen,
        recoverSession: onOpen,
      }) as unknown as NativeSessionBackend;
  }

  it("preserves the plugin AI lease when a dispatched native run is handed off during graceful shutdown", async () => {
    const f = await seedPluginAiRun("DISPATCHED-HANDOVER");
    let drained: unknown;
    const heartbeat = heartbeatService(f.db, {
      pluginWorkerManager,
      nativeSessionBackendFactory: mockBackend(async () => {
        drained = await heartbeat.drainRunningRunsForShutdown("SIGTERM", new Date(), [f.runId]);
        void detachNativeSessionsForRestart([f.runId]);
        throw new Error("runner stream detached during graceful shutdown handover");
      }),
    });

    try {
      const { claims } = await heartbeat.recoverNativeRunsAfterRestart(new Date(), [f.runId]);
      expect(claims).toEqual([expect.objectContaining({ runId: f.runId })]);
    } finally {
      await heartbeat.drainActiveRunExecutions();
    }

    expect(prepareHandler).toHaveBeenCalledTimes(1);
    expect(drained).toMatchObject({ restartSuspendedRunIds: [f.runId] });
    expect(revokeHandler).not.toHaveBeenCalled();

    const [run] = await f.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
    expect(run.status).toBe("running");
  }, 90_000);

  it("revokes the unused plugin AI lease when graceful shutdown suspends the run before native dispatch", async () => {
    const f = await seedPluginAiRun("PRE-DISPATCH-HANDOVER");
    let drained: unknown;
    const backend = vi.fn(
      mockBackend(async () => {
        throw new Error("pre-dispatch shutdown must not open a provider session");
      }),
    );
    const heartbeat = heartbeatService(f.db, {
      pluginWorkerManager,
      nativeSessionBackendFactory: backend,
      beforeNativeRuntimeSelection: async () => {
        if (!drained) {
          drained = await heartbeat.drainRunningRunsForShutdown("SIGTERM", new Date(), [f.runId]);
        }
      },
    });

    try {
      const { claims } = await heartbeat.recoverNativeRunsAfterRestart(new Date(), [f.runId]);
      expect(claims).toEqual([expect.objectContaining({ runId: f.runId })]);
    } finally {
      await heartbeat.drainActiveRunExecutions();
    }

    expect(prepareHandler).toHaveBeenCalledTimes(1);
    expect(backend).not.toHaveBeenCalled();
    expect(drained).toMatchObject({ restartSuspendedRunIds: [f.runId] });
    const issuedLeaseId = (await prepareHandler.mock.results[0]!.value).leaseId;
    expect(revokeHandler).toHaveBeenCalledTimes(1);
    expect(revokeHandler).toHaveBeenCalledWith({
      companyId: fixture.current.companyId,
      connectionId: f.connectionId,
      grantId: f.grantId,
      agentId: f.agentId,
      leaseId: issuedLeaseId,
    });
  }, 90_000);

  it("revokes the plugin AI lease when a dispatched native run fails terminally without handover", async () => {
    const f = await seedPluginAiRun("TERMINAL-FAILURE");
    const heartbeat = heartbeatService(f.db, {
      pluginWorkerManager,
      nativeSessionBackendFactory: mockBackend(async () => {
        throw new Error("provider session failed terminally");
      }),
    });

    try {
      const { claims } = await heartbeat.recoverNativeRunsAfterRestart(new Date(), [f.runId]);
      expect(claims).toEqual([expect.objectContaining({ runId: f.runId })]);
    } finally {
      await heartbeat.drainActiveRunExecutions();
    }

    expect(prepareHandler).toHaveBeenCalledTimes(1);
    const [run] = await f.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
    expect(run.status).toBe("failed");

    const issuedLeaseId = (await prepareHandler.mock.results[0]!.value).leaseId;
    expect(revokeHandler).toHaveBeenCalledTimes(1);
    expect(revokeHandler).toHaveBeenCalledWith({
      companyId: fixture.current.companyId,
      connectionId: f.connectionId,
      grantId: f.grantId,
      agentId: f.agentId,
      leaseId: issuedLeaseId,
    });
  }, 90_000);
});
