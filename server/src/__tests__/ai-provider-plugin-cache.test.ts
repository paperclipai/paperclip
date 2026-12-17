import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import {
  connectionGrantMembers,
  connectionGrants,
  plugins,
  toolConnectionInstalls,
  toolConnections,
  type Db,
} from "@paperclipai/db";
import type { AiProviderCatalogResult, PaperclipPluginManifestV1 } from "@paperclipai/shared";
import {
  aiProviderPluginService,
  invalidateAiProviderCatalogCache,
  invalidateManagedConnectionCache,
} from "../services/ai-provider-plugin.js";
import type { PluginWorkerHandle, PluginWorkerManager } from "../services/plugin-worker-manager.js";
import { idleWorkSnapshot, startTaskDrain, stopTaskDrain } from "../services/task-admission.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeManifest(pluginKey: string, managed = false): PaperclipPluginManifestV1 {
  return {
    id: pluginKey,
    apiVersion: 1,
    version: "0.1.0",
    displayName: "Cached AI Provider",
    description: "Fixture AI provider plugin",
    author: "Tests",
    categories: ["connector"],
    capabilities: ["ai.providers.provide", "http.outbound"],
    aiProvider: {
      name: "Cached AI",
      description: "Cached AI models",
      protocol: "chat",
      harnesses: ["opencode_local"],
      ...(managed
        ? {
            managedHarness: {
              baseHarness: "opencode_local",
              label: "Managed Cached AI",
              hideFromPlugins: true,
              hideModelSelector: true,
              autoEnable: true,
            },
          }
        : {}),
    },
    entrypoints: { worker: "worker.js" },
  };
}

function makeCatalog(modelId = "default"): AiProviderCatalogResult {
  return {
    available: true,
    defaultModel: modelId,
    models: [{ id: modelId, label: `Model ${modelId}` }],
  };
}

function makeWorkerManager(options?: {
  call?: (pluginId: string, method: string, params: unknown) => Promise<unknown>;
}) {
  const readyListeners = new Set<(pluginId: string) => void>();
  const configListeners = new Set<() => void>();
  const running = new Set<string>();
  const handles = new Map<string, PluginWorkerHandle>();
  const callSpy = vi.fn(async (pluginId: string, method: string, params: unknown) => {
    if (options?.call) return options.call(pluginId, method, params);
    if (method === "getAiProviderCatalog") return makeCatalog();
    if (method === "revokeAiProviderRuntime") return undefined;
    throw new Error(`Unexpected method: ${method}`);
  });

  const manager = {
    isRunning: vi.fn((pluginId: string) => running.has(pluginId)),
    getWorker: vi.fn((pluginId: string) => handles.get(pluginId)),
    call: callSpy,
    onWorkerReady: vi.fn((listener: (pluginId: string) => void) => {
      readyListeners.add(listener);
      return () => {
        readyListeners.delete(listener);
      };
    }),
    onConfigApplied: vi.fn((listener: () => void) => {
      configListeners.add(listener);
      return () => {
        configListeners.delete(listener);
      };
    }),
  } as unknown as PluginWorkerManager;

  return {
    manager,
    callSpy,
    setRunning(pluginId: string, isRunning: boolean, handle?: PluginWorkerHandle) {
      if (isRunning) {
        running.add(pluginId);
        handles.set(pluginId, handle ?? ({ pluginId } as unknown as PluginWorkerHandle));
      } else {
        running.delete(pluginId);
        handles.delete(pluginId);
      }
    },
    emitWorkerReady(pluginId: string) {
      for (const listener of readyListeners) listener(pluginId);
    },
    emitConfigApplied() {
      for (const listener of configListeners) listener();
    },
  };
}

function makeFakeDb(pluginRows: Array<{ id: string; pluginKey: string; status: string; manifestJson: unknown }>) {
  const state = {
    connectionStatus: "active" as string,
    connectionEnabled: true,
    grantStatus: "active" as string,
    connectionDeleted: false,
    connectionId: randomUUID(),
    grantId: randomUUID(),
    transactionCalls: 0,
  };

  const makeSelectChain = (table: unknown) => {
    const queryRows = async () => {
      if (table === plugins) return pluginRows;
      if (table === connectionGrantMembers) return [];
      if (table === toolConnectionInstalls) return [{ id: "install-1" }];
      if (table === toolConnections) {
        if (state.connectionDeleted) return [];
        return [
          {
            id: state.connectionId,
            companyId: "company-1",
            status: state.connectionStatus,
            enabled: state.connectionEnabled,
            config: {
              ai: {
                provider: "openai",
                method: "api_key",
                routing: {
                  kind: "plugin",
                  pluginKey: pluginRows[0]?.pluginKey ?? "plugin-1",
                  protocol: "chat",
                  auth: "bearer",
                  harnesses: ["opencode_local"],
                  models: [{ id: "default", label: "Model default" }],
                },
              },
            },
          },
        ];
      }
      if (table === connectionGrants) {
        return [{ id: state.grantId, status: state.grantStatus }];
      }
      return [];
    };

    const terminal = {
      limit: async () => queryRows(),
      then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
        queryRows().then(resolve, reject),
    };

    return {
      innerJoin: () => ({
        where: () => ({
          limit: async () => {
            if (state.connectionDeleted) return [];
            return [
              {
                connectionStatus: state.connectionStatus,
                connectionEnabled: state.connectionEnabled,
                grantStatus: state.grantStatus,
              },
            ];
          },
        }),
      }),
      where: () => terminal,
    };
  };

  const db = {
    select: () => ({
      from: (table: unknown) => makeSelectChain(table),
    }),
    transaction: vi.fn(async () => {
      state.transactionCalls += 1;
      if (state.connectionStatus !== "active" || !state.connectionEnabled || state.grantStatus !== "active") {
        return null;
      }
      state.connectionDeleted = false;
      return {
        connectionId: state.connectionId,
        grantId: state.grantId,
        provider: "openai" as const,
        method: "api_key" as const,
      };
    }),
  } as unknown as Db;

  return { db, state };
}

describe("aiProviderPluginService catalog cache & managed-connection fast path", () => {
  beforeEach(() => {
    stopTaskDrain();
  });

  afterEach(() => {
    stopTaskDrain();
  });

  it("caches fresh catalogs, coalesces concurrent cold calls, and refreshes on SWR with trackIdleWork", async () => {
    const pluginId = randomUUID();
    const pluginKey = "test.cached-ai";
    let nowMs = 1_000_000;
    const coldCall = deferred<AiProviderCatalogResult>();
    const swrCall = deferred<AiProviderCatalogResult>();
    let rpcCount = 0;

    const wm = makeWorkerManager({
      call: async (_id, method) => {
        expect(method).toBe("getAiProviderCatalog");
        rpcCount += 1;
        if (rpcCount === 1) return coldCall.promise;
        return swrCall.promise;
      },
    });
    wm.setRunning(pluginId, true);

    const { db } = makeFakeDb([
      { id: pluginId, pluginKey, status: "ready", manifestJson: makeManifest(pluginKey) },
    ]);
    const svc = aiProviderPluginService(db, wm.manager, {
      catalogCache: {
        freshTtlMs: 60_000,
        staleTtlMs: 15 * 60_000,
        failureBackoffMs: 15_000,
        now: () => nowMs,
      },
    });

    // 1. Concurrent cold calls coalesce into a single worker RPC
    const [p1, p2] = [svc.listProviders(), svc.listProviders()];
    await new Promise((resolve) => setImmediate(resolve));
    expect(wm.callSpy).toHaveBeenCalledTimes(1);
    coldCall.resolve(makeCatalog("v1"));
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1[0]?.defaultModel).toBe("v1");
    expect(r2[0]?.defaultModel).toBe("v1");

    // 2. Repeated read within freshTtlMs hits cache with zero RPCs
    nowMs += 30_000;
    const r3 = await svc.listProviders();
    expect(r3[0]?.defaultModel).toBe("v1");
    expect(wm.callSpy).toHaveBeenCalledTimes(1);

    // 3. Read in stale window returns stale value immediately and runs tracked background SWR refresh
    nowMs += 35_000; // 65s > 60s freshTtlMs, < 15m staleTtlMs
    const r4 = await svc.listProviders();
    expect(r4[0]?.defaultModel).toBe("v1");
    expect(wm.callSpy).toHaveBeenCalledTimes(2);
    expect(idleWorkSnapshot().active).toBeGreaterThanOrEqual(1);

    swrCall.resolve(makeCatalog("v2"));
    await new Promise((resolve) => setImmediate(resolve));
    expect(idleWorkSnapshot().active).toBe(0);
    const r5 = await svc.listProviders();
    expect(r5[0]?.defaultModel).toBe("v2");
    expect(wm.callSpy).toHaveBeenCalledTimes(2);
  });

  it("skips background SWR refresh when idle task drain is active", async () => {
    const pluginId = randomUUID();
    const pluginKey = "test.drain-ai";
    let nowMs = 2_000_000;
    const wm = makeWorkerManager();
    wm.setRunning(pluginId, true);
    const { db } = makeFakeDb([
      { id: pluginId, pluginKey, status: "ready", manifestJson: makeManifest(pluginKey) },
    ]);
    const svc = aiProviderPluginService(db, wm.manager, {
      catalogCache: {
        freshTtlMs: 60_000,
        staleTtlMs: 15 * 60_000,
        now: () => nowMs,
      },
    });

    await svc.listProviders();
    expect(wm.callSpy).toHaveBeenCalledTimes(1);

    nowMs += 90_000; // stale window
    startTaskDrain({ ttlMs: 60_000, purpose: "idle" });
    const staleResult = await svc.listProviders();
    expect(staleResult[0]?.available).toBe(true);
    expect(wm.callSpy).toHaveBeenCalledTimes(1);
  });

  it("applies failure backoff after RPC errors and recovers after backoff expires", async () => {
    const pluginId = randomUUID();
    const pluginKey = "test.backoff-ai";
    let nowMs = 3_000_000;
    let shouldFail = true;
    const wm = makeWorkerManager({
      call: async () => {
        if (shouldFail) throw new Error("worker rpc failed");
        return makeCatalog("recovered");
      },
    });
    wm.setRunning(pluginId, true);
    const { db } = makeFakeDb([
      { id: pluginId, pluginKey, status: "ready", manifestJson: makeManifest(pluginKey) },
    ]);
    const svc = aiProviderPluginService(db, wm.manager, {
      catalogCache: {
        failureBackoffMs: 15_000,
        now: () => nowMs,
      },
    });

    const first = await svc.listProviders();
    expect(first[0]?.available).toBe(false);
    expect(wm.callSpy).toHaveBeenCalledTimes(1);

    // Within failure backoff: no second RPC
    nowMs += 5_000;
    const second = await svc.listProviders();
    expect(second[0]?.available).toBe(false);
    expect(wm.callSpy).toHaveBeenCalledTimes(1);

    // After failure backoff: retries and succeeds
    nowMs += 15_000;
    shouldFail = false;
    const third = await svc.listProviders();
    expect(third[0]?.available).toBe(true);
    expect(third[0]?.defaultModel).toBe("recovered");
    expect(wm.callSpy).toHaveBeenCalledTimes(2);
  });

  it("invalidates catalog cache on worker ready, config applied, handle swap, stop, and explicit helper", async () => {
    const pluginId = randomUUID();
    const pluginKey = "test.invalidation-ai";
    let version = 1;
    const wm = makeWorkerManager({
      call: async () => makeCatalog(`v${version}`),
    });
    wm.setRunning(pluginId, true);
    const { db } = makeFakeDb([
      { id: pluginId, pluginKey, status: "ready", manifestJson: makeManifest(pluginKey) },
    ]);
    const svc = aiProviderPluginService(db, wm.manager);

    expect((await svc.listProviders())[0]?.defaultModel).toBe("v1");
    expect(wm.callSpy).toHaveBeenCalledTimes(1);

    // onWorkerReady invalidates
    version = 2;
    wm.emitWorkerReady(pluginId);
    expect((await svc.listProviders())[0]?.defaultModel).toBe("v2");
    expect(wm.callSpy).toHaveBeenCalledTimes(2);

    // onConfigApplied invalidates
    version = 3;
    wm.emitConfigApplied();
    expect((await svc.listProviders())[0]?.defaultModel).toBe("v3");
    expect(wm.callSpy).toHaveBeenCalledTimes(3);

    // Worker handle replacement invalidates even without event
    version = 4;
    wm.setRunning(pluginId, true, { pluginId, generation: 2 } as unknown as PluginWorkerHandle);
    expect((await svc.listProviders())[0]?.defaultModel).toBe("v4");
    expect(wm.callSpy).toHaveBeenCalledTimes(4);

    // Explicit helper invalidates
    version = 5;
    invalidateAiProviderCatalogCache(wm.manager, pluginId);
    expect((await svc.listProviders())[0]?.defaultModel).toBe("v5");
    expect(wm.callSpy).toHaveBeenCalledTimes(5);

    // Worker stop clears cache and fails closed
    wm.setRunning(pluginId, false);
    expect((await svc.listProviders())[0]?.available).toBe(false);
  });

  it("does not cache stale catalog responses that resolve after an in-flight onConfigApplied invalidation", async () => {
    const pluginId = randomUUID();
    const pluginKey = "test.inflight-config-race";
    const pendingBeforeConfig = deferred<AiProviderCatalogResult>();
    let rpcCount = 0;

    const wm = makeWorkerManager({
      call: async () => {
        rpcCount += 1;
        if (rpcCount === 1) return pendingBeforeConfig.promise;
        return makeCatalog("post-config");
      },
    });
    wm.setRunning(pluginId, true);
    const { db } = makeFakeDb([
      { id: pluginId, pluginKey, status: "ready", manifestJson: makeManifest(pluginKey) },
    ]);
    const svc = aiProviderPluginService(db, wm.manager);

    // Start fetch before configuration changes
    const staleRequest = svc.listProviders();
    await new Promise((resolve) => setImmediate(resolve));
    expect(wm.callSpy).toHaveBeenCalledTimes(1);

    // Config changes while the first catalog RPC is still pending (same worker handle)
    wm.emitConfigApplied();

    // The older RPC now resolves with pre-config models; it must not populate the cache
    pendingBeforeConfig.resolve(makeCatalog("pre-config"));
    expect((await staleRequest)[0]?.defaultModel).toBe("pre-config");

    // Next read must fetch fresh post-config catalog rather than returning cached pre-config result
    const afterConfig = await svc.listProviders();
    expect(afterConfig[0]?.defaultModel).toBe("post-config");
    expect(wm.callSpy).toHaveBeenCalledTimes(2);
  });

  it("evicts oldest catalog entries when maxEntries is exceeded", async () => {
    const pluginA = randomUUID();
    const pluginB = randomUUID();
    const pluginC = randomUUID();
    const wm = makeWorkerManager({
      call: async (id) => makeCatalog(id),
    });
    wm.setRunning(pluginA, true);
    wm.setRunning(pluginB, true);
    wm.setRunning(pluginC, true);

    const { db } = makeFakeDb([
      { id: pluginA, pluginKey: "test.a", status: "ready", manifestJson: makeManifest("test.a") },
      { id: pluginB, pluginKey: "test.b", status: "ready", manifestJson: makeManifest("test.b") },
      { id: pluginC, pluginKey: "test.c", status: "ready", manifestJson: makeManifest("test.c") },
    ]);
    const svc = aiProviderPluginService(db, wm.manager, {
      catalogCache: { maxEntries: 2 },
    });

    await svc.listProviders();
    expect(wm.callSpy).toHaveBeenCalledTimes(3);

    // With maxEntries=2, pluginA was evicted while B and C remain cached
    await svc.listProviders();
    expect(wm.callSpy).toHaveBeenCalledTimes(4);
    expect(wm.callSpy).toHaveBeenLastCalledWith(pluginA, "getAiProviderCatalog", {});
  });

  it("short-circuits ensureManagedConnection after provisioning, fails closed on revocation, and re-provisions after deletion", async () => {
    const pluginId = randomUUID();
    const pluginKey = "test.managed-fast-path";
    const wm = makeWorkerManager();
    wm.setRunning(pluginId, true);
    const { db, state } = makeFakeDb([
      { id: pluginId, pluginKey, status: "ready", manifestJson: makeManifest(pluginKey, true) },
    ]);
    const svc = aiProviderPluginService(db, wm.manager);

    // First read runs the provisioning transaction
    const first = await svc.listProviders({ companyId: "company-1", userId: "user-1" });
    expect(first[0]?.managedConnection?.connectionId).toBe(state.connectionId);
    expect(state.transactionCalls).toBe(1);

    // Second read hits the managed fast path with ZERO extra provisioning transactions
    const second = await svc.listProviders({ companyId: "company-1", userId: "user-1" });
    expect(second[0]?.managedConnection?.connectionId).toBe(state.connectionId);
    expect(state.transactionCalls).toBe(1);

    // Revoking the grant fails closed without re-running provisioning
    state.grantStatus = "revoked";
    const afterRevoke = await svc.listProviders({ companyId: "company-1", userId: "user-1" });
    expect(afterRevoke[0]?.managedConnection).toBeUndefined();
    expect(state.transactionCalls).toBe(1);

    // Restoring active state & deleting the row triggers re-provisioning
    state.grantStatus = "active";
    state.connectionDeleted = true;
    invalidateManagedConnectionCache(db, "company-1", pluginKey);
    const afterDelete = await svc.listProviders({ companyId: "company-1", userId: "user-1" });
    expect(afterDelete[0]?.managedConnection?.connectionId).toBe(state.connectionId);
    expect(state.transactionCalls).toBe(2);
  });
});
