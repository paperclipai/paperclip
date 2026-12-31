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
import {
  aiProviderPluginSlug,
  type AiProviderCatalogResult,
  type PaperclipPluginManifestV1,
} from "@paperclipai/shared";
import {
  createAiProviderCatalogReader,
  invalidateAiProviderCatalogCache,
  invalidateManagedConnectionCache,
} from "./ai-provider-catalog-cache.js";
import { aiProviderPluginService } from "./ai-provider-plugin.js";
import type { PluginWorkerHandle, PluginWorkerManager } from "./plugin-worker-manager.js";
import { idleWorkSnapshot, startTaskDrain, stopTaskDrain } from "./task-admission.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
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

function makeManagedManifest(pluginKey: string): PaperclipPluginManifestV1 {
  return {
    id: pluginKey,
    apiVersion: 1,
    version: "0.1.0",
    displayName: "Managed Cached AI",
    description: "Fixture AI provider plugin",
    author: "Tests",
    categories: ["connector"],
    capabilities: ["ai.providers.provide", "http.outbound"],
    aiProvider: {
      name: "Cached AI",
      description: "Cached AI models",
      protocol: "chat",
      harnesses: ["opencode_local"],
      managedHarness: {
        baseHarness: "opencode_local",
        label: "Managed Cached AI",
        hideFromPlugins: true,
        hideModelSelector: true,
        autoEnable: true,
      },
    },
    entrypoints: { worker: "worker.js" },
  };
}

function makeManagedFakeDb(pluginId: string, pluginKey: string) {
  const slug = aiProviderPluginSlug(pluginKey);
  const state = {
    connectionStatus: "active" as string,
    connectionEnabled: true,
    grantStatus: "active" as string,
    connectionDeleted: false,
    connectionId: randomUUID(),
    grantId: randomUUID(),
    connectionConfig: {
      sourceTemplateKey: slug,
      ai: {
        provider: "openai",
        method: "api_key",
        routing: {
          kind: "plugin",
          pluginKey,
          protocol: "chat",
          auth: "bearer",
          harnesses: ["opencode_local"],
          models: [{ id: "default", label: "Model default" }],
        },
      },
    } as Record<string, unknown>,
    transactionCalls: 0,
  };

  const pluginRow = {
    id: pluginId,
    pluginKey,
    status: "ready",
    manifestJson: makeManagedManifest(pluginKey),
  };

  const makeSelectChain = (table: unknown) => {
    const queryRows = async () => {
      if (table === plugins) return [pluginRow];
      if (table === connectionGrantMembers) return [];
      if (table === toolConnectionInstalls) return [{ id: "install-1" }];
      if (table === toolConnections) {
        if (state.connectionDeleted) return [];
        return [
          {
            id: state.connectionId,
            companyId: "company-1",
            uid: `ai-plugin-managed:${slug}`,
            status: state.connectionStatus,
            enabled: state.connectionEnabled,
            ownership: "platform_provisioned",
            config: state.connectionConfig,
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
                connectionConfig: state.connectionConfig,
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
    transaction: vi.fn(async (callback?: (tx: unknown) => Promise<unknown>) => {
      state.transactionCalls += 1;
      if (state.connectionStatus === "active" && state.connectionEnabled && state.grantStatus === "active") {
        state.connectionDeleted = false;
        return {
          ensured: {
            connectionId: state.connectionId,
            grantId: state.grantId,
            provider: "openai" as const,
            method: "api_key" as const,
          },
          disabledPointer: null,
        };
      }
      if (callback) {
        const tx = {
          select: () => ({ from: (table: unknown) => makeSelectChain(table) }),
          update: () => ({ set: () => ({ where: async () => [] }) }),
          insert: () => ({
            values: () => ({
              onConflictDoNothing: () => ({ returning: async () => [] }),
            }),
          }),
        };
        return callback(tx);
      }
      return { ensured: null, disabledPointer: null };
    }),
  } as unknown as Db;

  return { db, state, slug };
}

describe("ai-provider-catalog-cache", () => {
  beforeEach(() => {
    stopTaskDrain();
  });

  afterEach(() => {
    stopTaskDrain();
  });

  it("caches fresh catalogs, coalesces concurrent cold calls, and refreshes on SWR with trackIdleWork", async () => {
    const pluginId = randomUUID();
    let nowMs = 1_000_000;
    const coldCall = deferred<AiProviderCatalogResult>();
    const swrCall = deferred<AiProviderCatalogResult>();
    let rpcCount = 0;

    const wm = makeWorkerManager({
      call: async () => {
        rpcCount += 1;
        return rpcCount === 1 ? coldCall.promise : swrCall.promise;
      },
    });
    wm.setRunning(pluginId, true);

    const fetchCatalog = createAiProviderCatalogReader(wm.manager, {
      freshTtlMs: 60_000,
      staleTtlMs: 15 * 60_000,
      failureBackoffMs: 15_000,
      now: () => nowMs,
    });

    const p1 = fetchCatalog(pluginId, { staleWhileRevalidate: true });
    const p2 = fetchCatalog(pluginId, { staleWhileRevalidate: true });
    expect(wm.callSpy).toHaveBeenCalledTimes(1);
    coldCall.resolve(makeCatalog("v1"));
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.defaultModel).toBe("v1");
    expect(r2.defaultModel).toBe("v1");

    // Fresh hit within freshTtlMs
    nowMs += 30_000;
    expect((await fetchCatalog(pluginId, { staleWhileRevalidate: true })).defaultModel).toBe("v1");
    expect(wm.callSpy).toHaveBeenCalledTimes(1);

    // Stale window returns cached value immediately and kicks off tracked SWR refresh
    nowMs += 35_000;
    expect((await fetchCatalog(pluginId, { staleWhileRevalidate: true })).defaultModel).toBe("v1");
    expect(wm.callSpy).toHaveBeenCalledTimes(2);
    expect(idleWorkSnapshot().active).toBeGreaterThanOrEqual(1);

    swrCall.resolve(makeCatalog("v2"));
    await new Promise((resolve) => setImmediate(resolve));
    expect(idleWorkSnapshot().active).toBe(0);

    expect((await fetchCatalog(pluginId, { staleWhileRevalidate: true })).defaultModel).toBe("v2");
    expect(wm.callSpy).toHaveBeenCalledTimes(2);
  });

  it("skips background SWR refresh when idle task drain is active", async () => {
    const pluginId = randomUUID();
    let nowMs = 2_000_000;
    const wm = makeWorkerManager();
    wm.setRunning(pluginId, true);
    const fetchCatalog = createAiProviderCatalogReader(wm.manager, {
      freshTtlMs: 60_000,
      staleTtlMs: 15 * 60_000,
      now: () => nowMs,
    });

    await fetchCatalog(pluginId, { staleWhileRevalidate: true });
    expect(wm.callSpy).toHaveBeenCalledTimes(1);

    nowMs += 90_000;
    startTaskDrain({ ttlMs: 60_000, purpose: "idle" });
    const staleResult = await fetchCatalog(pluginId, { staleWhileRevalidate: true });
    expect(staleResult.available).toBe(true);
    expect(wm.callSpy).toHaveBeenCalledTimes(1);
  });

  it("applies failure backoff after RPC errors and recovers after backoff expires", async () => {
    const pluginId = randomUUID();
    let nowMs = 3_000_000;
    let shouldFail = true;
    const wm = makeWorkerManager({
      call: async () => {
        if (shouldFail) throw new Error("worker rpc failed");
        return makeCatalog("recovered");
      },
    });
    wm.setRunning(pluginId, true);
    const fetchCatalog = createAiProviderCatalogReader(wm.manager, {
      failureBackoffMs: 15_000,
      now: () => nowMs,
    });

    expect((await fetchCatalog(pluginId)).available).toBe(false);
    expect(wm.callSpy).toHaveBeenCalledTimes(1);

    nowMs += 5_000;
    expect((await fetchCatalog(pluginId)).available).toBe(false);
    expect(wm.callSpy).toHaveBeenCalledTimes(1);

    nowMs += 15_000;
    shouldFail = false;
    const recovered = await fetchCatalog(pluginId);
    expect(recovered.available).toBe(true);
    expect(recovered.defaultModel).toBe("recovered");
    expect(wm.callSpy).toHaveBeenCalledTimes(2);
  });

  it("invalidates on worker ready, config applied, handle swap, stop, and explicit helper", async () => {
    const pluginId = randomUUID();
    let version = 1;
    const wm = makeWorkerManager({ call: async () => makeCatalog(`v${version}`) });
    wm.setRunning(pluginId, true);
    const fetchCatalog = createAiProviderCatalogReader(wm.manager);

    expect((await fetchCatalog(pluginId)).defaultModel).toBe("v1");
    expect(wm.callSpy).toHaveBeenCalledTimes(1);

    version = 2;
    wm.emitWorkerReady(pluginId);
    expect((await fetchCatalog(pluginId)).defaultModel).toBe("v2");

    version = 3;
    wm.emitConfigApplied();
    expect((await fetchCatalog(pluginId)).defaultModel).toBe("v3");

    version = 4;
    wm.setRunning(pluginId, true, { pluginId, generation: 2 } as unknown as PluginWorkerHandle);
    expect((await fetchCatalog(pluginId)).defaultModel).toBe("v4");

    version = 5;
    invalidateAiProviderCatalogCache(wm.manager, pluginId);
    expect((await fetchCatalog(pluginId)).defaultModel).toBe("v5");

    wm.setRunning(pluginId, false);
    expect((await fetchCatalog(pluginId)).available).toBe(false);
  });

  it("drops stale in-flight write-back after onConfigApplied or manual invalidation", async () => {
    const pluginId = randomUUID();
    const pendingBeforeConfig = deferred<AiProviderCatalogResult>();
    let rpcCount = 0;
    const wm = makeWorkerManager({
      call: async () => {
        rpcCount += 1;
        if (rpcCount === 1) return pendingBeforeConfig.promise;
        return makeCatalog(`post-${rpcCount}`);
      },
    });
    wm.setRunning(pluginId, true);
    const fetchCatalog = createAiProviderCatalogReader(wm.manager);

    const staleRequest = fetchCatalog(pluginId);
    expect(wm.callSpy).toHaveBeenCalledTimes(1);

    wm.emitConfigApplied();
    pendingBeforeConfig.resolve(makeCatalog("pre-config"));
    expect((await staleRequest).defaultModel).toBe("pre-config");

    // Next read must fetch fresh post-config catalog rather than returning cached pre-config result
    expect((await fetchCatalog(pluginId)).defaultModel).toBe("post-2");
    expect(wm.callSpy).toHaveBeenCalledTimes(2);
  });

  it("isolates per-plugin invalidation epochs so invalidating plugin B does not discard plugin A's in-flight fetch", async () => {
    const pluginA = randomUUID();
    const pluginB = randomUUID();
    const pendingA = deferred<AiProviderCatalogResult>();
    const wm = makeWorkerManager({
      call: async (id) => (id === pluginA ? pendingA.promise : makeCatalog("b-model")),
    });
    wm.setRunning(pluginA, true);
    wm.setRunning(pluginB, true);
    const fetchCatalog = createAiProviderCatalogReader(wm.manager);

    const requestA = fetchCatalog(pluginA);
    expect(wm.callSpy).toHaveBeenCalledTimes(1);

    // Stopping/invalidating plugin B must not bump plugin A's epoch
    invalidateAiProviderCatalogCache(wm.manager, pluginB);
    wm.emitWorkerReady(pluginB);

    pendingA.resolve(makeCatalog("a-model"));
    expect((await requestA).defaultModel).toBe("a-model");

    // Plugin A's result was cached despite plugin B invalidation
    expect((await fetchCatalog(pluginA)).defaultModel).toBe("a-model");
    expect(wm.callSpy).toHaveBeenCalledTimes(1);
  });

  it("prevents a slow background SWR fetch from overwriting a newer forceRefresh result", async () => {
    const pluginId = randomUUID();
    let nowMs = 4_000_000;
    const slowSwr = deferred<AiProviderCatalogResult>();
    let rpcCount = 0;
    const wm = makeWorkerManager({
      call: async () => {
        rpcCount += 1;
        if (rpcCount === 1) return makeCatalog("initial");
        if (rpcCount === 2) return slowSwr.promise;
        return makeCatalog("forced-fresh");
      },
    });
    wm.setRunning(pluginId, true);
    const fetchCatalog = createAiProviderCatalogReader(wm.manager, {
      freshTtlMs: 60_000,
      staleTtlMs: 15 * 60_000,
      now: () => nowMs,
    });

    expect((await fetchCatalog(pluginId, { staleWhileRevalidate: true })).defaultModel).toBe("initial");

    // Enter stale window and start slow SWR refresh
    nowMs += 65_000;
    expect((await fetchCatalog(pluginId, { staleWhileRevalidate: true })).defaultModel).toBe("initial");
    expect(wm.callSpy).toHaveBeenCalledTimes(2);

    // A newer forceRefresh completes before the slow SWR settles
    expect((await fetchCatalog(pluginId, { forceRefresh: true })).defaultModel).toBe("forced-fresh");
    expect(wm.callSpy).toHaveBeenCalledTimes(3);

    // Slow SWR now resolves with older data — must NOT overwrite forced-fresh
    slowSwr.resolve(makeCatalog("stale-swr-late"));
    await new Promise((resolve) => setImmediate(resolve));

    expect((await fetchCatalog(pluginId, { staleWhileRevalidate: true })).defaultModel).toBe("forced-fresh");
    expect(wm.callSpy).toHaveBeenCalledTimes(3);
  });

  it("preserves a valid stale entry when forceRefresh fails transiently while failing closed to the forceRefresh caller", async () => {
    const pluginId = randomUUID();
    let nowMs = 5_000_000;
    let shouldFail = false;
    const wm = makeWorkerManager({
      call: async () => {
        if (shouldFail) throw new Error("transient gateway error");
        return makeCatalog("known-good");
      },
    });
    wm.setRunning(pluginId, true);
    const fetchCatalog = createAiProviderCatalogReader(wm.manager, {
      freshTtlMs: 60_000,
      staleTtlMs: 15 * 60_000,
      failureBackoffMs: 15_000,
      now: () => nowMs,
    });

    expect((await fetchCatalog(pluginId)).defaultModel).toBe("known-good");

    shouldFail = true;
    const forced = await fetchCatalog(pluginId, { forceRefresh: true });
    expect(forced.available).toBe(false);

    // Cached known-good entry is still preserved for read callers within staleTtlMs
    nowMs += 5_000;
    const readAfterFail = await fetchCatalog(pluginId, { staleWhileRevalidate: true });
    expect(readAfterFail.available).toBe(true);
    expect(readAfterFail.defaultModel).toBe("known-good");
  });

  it("evicts oldest catalog entries when maxEntries is exceeded", async () => {
    const pluginA = randomUUID();
    const pluginB = randomUUID();
    const pluginC = randomUUID();
    const wm = makeWorkerManager({ call: async (id) => makeCatalog(id) });
    wm.setRunning(pluginA, true);
    wm.setRunning(pluginB, true);
    wm.setRunning(pluginC, true);

    const fetchCatalog = createAiProviderCatalogReader(wm.manager, { maxEntries: 2 });
    await fetchCatalog(pluginA);
    await fetchCatalog(pluginB);
    await fetchCatalog(pluginC);
    expect(wm.callSpy).toHaveBeenCalledTimes(3);

    // B and C stay cached; A was evicted
    await fetchCatalog(pluginB);
    await fetchCatalog(pluginC);
    expect(wm.callSpy).toHaveBeenCalledTimes(3);

    await fetchCatalog(pluginA);
    expect(wm.callSpy).toHaveBeenCalledTimes(4);
    expect(wm.callSpy).toHaveBeenLastCalledWith(pluginA, "getAiProviderCatalog", {});
  });

  it("short-circuits ensureManagedConnection when routing matches, falls through on routing drift, fails closed on revocation, and re-provisions after deletion", async () => {
    const pluginId = randomUUID();
    const pluginKey = "test.managed-fast-path";
    const wm = makeWorkerManager();
    wm.setRunning(pluginId, true);
    const { db, state, slug } = makeManagedFakeDb(pluginId, pluginKey);
    const svc = aiProviderPluginService(db, wm.manager);

    // First read runs provisioning transaction
    const first = await svc.listProviders({ companyId: "company-1", userId: "user-1" });
    expect(first[0]?.managedConnection?.connectionId).toBe(state.connectionId);
    expect(state.transactionCalls).toBe(1);

    // Second read hits fast path with zero extra transactions
    const second = await svc.listProviders({ companyId: "company-1", userId: "user-1" });
    expect(second[0]?.managedConnection?.connectionId).toBe(state.connectionId);
    expect(state.transactionCalls).toBe(1);

    // Editing stored connection routing outside revoke paths invalidates the fast path and falls through to transaction
    state.connectionConfig = {
      sourceTemplateKey: slug,
      ai: {
        provider: "openai",
        method: "api_key",
        routing: {
          kind: "plugin",
          pluginKey,
          protocol: "chat",
          auth: "bearer",
          harnesses: ["opencode_local"],
          models: [{ id: "drifted", label: "Drifted Model" }],
        },
      },
    };
    const afterDrift = await svc.listProviders({ companyId: "company-1", userId: "user-1" });
    expect(afterDrift[0]?.managedConnection?.connectionId).toBe(state.connectionId);
    expect(state.transactionCalls).toBe(2);

    // Revoking the grant fails closed without re-running provisioning, including on repeated reads
    state.grantStatus = "revoked";
    const afterRevoke = await svc.listProviders({ companyId: "company-1", userId: "user-1" });
    expect(afterRevoke[0]?.managedConnection).toBeUndefined();
    const afterRevokeRepeat = await svc.listProviders({ companyId: "company-1", userId: "user-1" });
    expect(afterRevokeRepeat[0]?.managedConnection).toBeUndefined();
    expect(state.transactionCalls).toBe(2);

    // Even after route-equivalent invalidation (e.g. revokeForConnection), the first read caches the
    // disabled/revoked pointer so subsequent reads stay flat at zero additional transactions
    invalidateManagedConnectionCache(db, "company-1", pluginKey);
    const afterApiRevoke1 = await svc.listProviders({ companyId: "company-1", userId: "user-1" });
    expect(afterApiRevoke1[0]?.managedConnection).toBeUndefined();
    expect(state.transactionCalls).toBe(3);
    const afterApiRevoke2 = await svc.listProviders({ companyId: "company-1", userId: "user-1" });
    expect(afterApiRevoke2[0]?.managedConnection).toBeUndefined();
    expect(state.transactionCalls).toBe(3);

    // Deleting the row triggers re-provisioning
    state.grantStatus = "active";
    state.connectionDeleted = true;
    invalidateManagedConnectionCache(db, "company-1", pluginKey);
    const afterDelete = await svc.listProviders({ companyId: "company-1", userId: "user-1" });
    expect(afterDelete[0]?.managedConnection?.connectionId).toBe(state.connectionId);
    expect(state.transactionCalls).toBe(4);
  });
});
