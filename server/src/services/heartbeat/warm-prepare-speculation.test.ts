import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import type { AiConnectionBinding } from "@paperclipai/shared";
import {
  startEarlyWarmAiAndAccessPrefetch,
  startWarmPrepareSpeculation,
} from "./warm-prepare-speculation.js";
import {
  WarmTurnPrepareCache,
  type WarmTurnExecutionConfigurationSnapshot,
  type WarmTurnPrepareRevisionFingerprint,
} from "./warm-turn-prepare-cache.js";

function makeFingerprint(): WarmTurnPrepareRevisionFingerprint {
  return {
    agentConfigDigest: "a",
    agentConfigRev: "1",
    skillsRev: "1",
    skillPoliciesRev: "1",
    skillSourcesRev: "1",
    projectAccessRev: "1",
    secretsRev: "1",
    toolConnectionsRev: "1",
    connectionGrantsRev: "1",
    connectionGrantAccessRev: "1",
    toolProfileBindingsRev: "1",
    toolAuthPoliciesRev: "1",
    toolMcpSkillsRev: "1",
    companyMembershipsRev: "1",
    chatEndpointsRev: "1",
    instructionHeadRev: "1",
    instanceSettingsRev: "1",
    issueConfigRev: "1",
    observabilityRev: "1",
    mcpAppViewsRev: "1",
    environmentRev: "1",
    pluginSettingsRev: "1",
  };
}

function makeSnapshot(observabilityMode: "disabled" | "enabled" = "enabled"): WarmTurnExecutionConfigurationSnapshot {
  return {
    mergedConfig: {},
    configSnapshot: {} as WarmTurnExecutionConfigurationSnapshot["configSnapshot"],
    runScopedMentionedSkillKeys: [],
    githubSelection: {} as WarmTurnExecutionConfigurationSnapshot["githubSelection"],
    useHostGitHub: false,
    resolvedConfig: { env: { FOO: "bar" } },
    configuredTaskEnvironment: {},
    secretKeys: [],
    secretManifest: [],
    runtimeSkillEntries: [],
    runtimeConfig: {},
    agentIdentity: undefined,
    observabilityCache: observabilityMode === "enabled" ? { mode: "enabled" } : { mode: "disabled", observability: undefined },
    connectionInstructions: null,
    connectorSkillInstructions: null,
    mcpAppContext: null,
    skillSnapshotPatch: null,
    resolvedSkillVersions: null,
    shadowedSkills: [],
    identityRedactorValues: [],
    hasAiBinding: true,
  };
}

const dummyDb = {} as Db;
const dummyAiBinding: AiConnectionBinding = {
  mode: "shared",
  connectionId: "conn-1",
  grantId: "grant-1",
  provider: "openai",
  method: "subscription",
};

describe("startWarmPrepareSpeculation", () => {
  it("overlaps warm cache validation, AI runtime preparation, and observability resolution on a warm hit", async () => {
    const cache = new WarmTurnPrepareCache();
    const key = { companyId: "co-1", agentId: "ag-1", issueId: "is-1" };
    const snapshot = makeSnapshot("enabled");
    cache.set(key, "digest-1", makeFingerprint(), snapshot);

    let arrived = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const arrive = async () => {
      arrived += 1;
      if (arrived === 3) releaseBarrier();
      await barrier;
    };

    vi.spyOn(cache, "getValidatedDetailed").mockImplementation(async () => {
      await arrive();
      return { hit: true, snapshot, entryVersion: 1 };
    });

    const cleanup = vi.fn(async () => {});
    const fakeRuntime = {
      config: { env: { OPENAI_API_KEY: "tok" } },
      attribution: { connectionId: "conn-1" },
      accountName: "acct",
      identity: "id-1",
      sessionIdentity: "sess-1",
      cleanup,
    };

    const spec = startWarmPrepareSpeculation({
      db: dummyDb,
      warmCache: cache,
      key,
      inputDigest: "digest-1",
      wakeCommentIds: [],
      selectedEnvironmentId: null,
      storedSkillVersions: null,
      savedShadowedSkills: [],
      runId: "run-1",
      companyId: "co-1",
      agentId: "ag-1",
      issueId: "is-1",
      responsibleUserId: "user-1",
      adapterType: "paperclip_runner",
      aiBinding: dummyAiBinding,
      pluginWorkerManager: undefined,
      unsupportedObservability: undefined,
      time: async (_phase, work) => work(),
      prepareAiRuntime: (async () => {
        await arrive();
        return fakeRuntime;
      }) as never,
      resolveObservability: async () => {
        await arrive();
        return null;
      },
    });

    expect(spec).not.toBeNull();
    const consumed = await spec!.consume();
    expect(arrived).toBe(3);
    expect(consumed.lookup.hit).toBe(true);
    expect(await consumed.aiRuntimePromise).toBe(fakeRuntime);
    spec!.transferAiRuntimeOwnership();
    await spec!.dispose();
    expect(cleanup).not.toHaveBeenCalled();
  });

  it("cleans up the speculative AI runtime when warm cache validation misses", async () => {
    const cache = new WarmTurnPrepareCache();
    const key = { companyId: "co-1", agentId: "ag-1", issueId: "is-1" };
    cache.set(key, "digest-1", makeFingerprint(), makeSnapshot("disabled"));

    vi.spyOn(cache, "getValidatedDetailed").mockResolvedValue({
      hit: false,
      reason: "fingerprint_changed",
      changedFields: ["toolAuthPoliciesRev"],
    });

    const cleanup = vi.fn(async () => {});
    let releaseAi!: () => void;
    const aiGate = new Promise<void>((resolve) => {
      releaseAi = resolve;
    });

    const spec = startWarmPrepareSpeculation({
      db: dummyDb,
      warmCache: cache,
      key,
      inputDigest: "digest-1",
      wakeCommentIds: [],
      selectedEnvironmentId: null,
      storedSkillVersions: null,
      savedShadowedSkills: [],
      runId: "run-1",
      companyId: "co-1",
      agentId: "ag-1",
      issueId: "is-1",
      responsibleUserId: "user-1",
      adapterType: "paperclip_runner",
      aiBinding: dummyAiBinding,
      pluginWorkerManager: undefined,
      unsupportedObservability: undefined,
      time: async (_phase, work) => work(),
      prepareAiRuntime: (async () => {
        await aiGate;
        return { cleanup };
      }) as never,
    });

    const consumePromise = spec!.consume();
    releaseAi();
    const consumed = await consumePromise;
    expect(consumed.lookup.hit).toBe(false);
    expect(consumed.aiRuntimePromise).toBeNull();
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it("disposes cleanly and idempotently if aborted before consume, and skips cold cache when requirePeekHit is true", async () => {
    const cache = new WarmTurnPrepareCache();
    const key = { companyId: "co-1", agentId: "ag-1", issueId: "is-1" };
    const getValidatedSpy = vi.spyOn(cache, "getValidatedDetailed");
    const prepareAiSpy = vi.fn();

    const coldSpec = startWarmPrepareSpeculation({
      db: dummyDb,
      warmCache: cache,
      key,
      inputDigest: "digest-1",
      wakeCommentIds: [],
      selectedEnvironmentId: null,
      storedSkillVersions: null,
      savedShadowedSkills: [],
      runId: "run-1",
      companyId: "co-1",
      agentId: "ag-1",
      issueId: "is-1",
      responsibleUserId: "user-1",
      adapterType: "paperclip_runner",
      aiBinding: dummyAiBinding,
      pluginWorkerManager: undefined,
      unsupportedObservability: undefined,
      time: async (_phase, work) => work(),
      prepareAiRuntime: prepareAiSpy as never,
      requirePeekHit: true,
    });

    expect(coldSpec).toBeNull();
    expect(getValidatedSpy).not.toHaveBeenCalled();
    expect(prepareAiSpy).not.toHaveBeenCalled();

    cache.set(key, "digest-1", makeFingerprint(), makeSnapshot("disabled"));
    getValidatedSpy.mockResolvedValue({ hit: true, snapshot: makeSnapshot("disabled"), entryVersion: 1 });
    const cleanup = vi.fn(async () => {});
    const warmSpec = startWarmPrepareSpeculation({
      db: dummyDb,
      warmCache: cache,
      key,
      inputDigest: "digest-1",
      wakeCommentIds: [],
      selectedEnvironmentId: null,
      storedSkillVersions: null,
      savedShadowedSkills: [],
      runId: "run-1",
      companyId: "co-1",
      agentId: "ag-1",
      issueId: "is-1",
      responsibleUserId: "user-1",
      adapterType: "paperclip_runner",
      aiBinding: dummyAiBinding,
      pluginWorkerManager: undefined,
      unsupportedObservability: undefined,
      time: async (_phase, work) => work(),
      prepareAiRuntime: (async () => ({ cleanup })) as never,
      requirePeekHit: true,
    });

    expect(warmSpec).not.toBeNull();
    await warmSpec!.dispose();
    await warmSpec!.dispose();
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it("disposes stale speculative AI runtime when the cache entry is replaced between peek and validation or when lookup rejects", async () => {
    const cache = new WarmTurnPrepareCache();
    const key = { companyId: "co-1", agentId: "ag-1", issueId: "is-1" };
    cache.set(key, "digest-1", makeFingerprint(), makeSnapshot("disabled"));

    const staleCleanup = vi.fn(async () => {});
    vi.spyOn(cache, "getValidatedDetailed").mockResolvedValueOnce({
      hit: true,
      snapshot: makeSnapshot("disabled"),
      entryVersion: 2,
    });

    const replacedSpec = startWarmPrepareSpeculation({
      db: dummyDb,
      warmCache: cache,
      key,
      inputDigest: "digest-1",
      wakeCommentIds: [],
      selectedEnvironmentId: null,
      storedSkillVersions: null,
      savedShadowedSkills: [],
      runId: "run-replace",
      companyId: "co-1",
      agentId: "ag-1",
      issueId: "is-1",
      responsibleUserId: "user-1",
      adapterType: "paperclip_runner",
      aiBinding: dummyAiBinding,
      pluginWorkerManager: undefined,
      unsupportedObservability: undefined,
      time: async (_phase, work) => work(),
      prepareAiRuntime: (async () => ({ cleanup: staleCleanup })) as never,
    });

    const replacedConsumed = await replacedSpec!.consume();
    expect(replacedConsumed.lookup.hit).toBe(true);
    expect(replacedConsumed.aiRuntimePromise).toBeNull();
    expect(staleCleanup).toHaveBeenCalledTimes(1);

    const rejectCleanup = vi.fn(async () => {});
    vi.spyOn(cache, "getValidatedDetailed").mockRejectedValueOnce(new Error("db_down"));
    const rejectingSpec = startWarmPrepareSpeculation({
      db: dummyDb,
      warmCache: cache,
      key,
      inputDigest: "digest-1",
      wakeCommentIds: [],
      selectedEnvironmentId: null,
      storedSkillVersions: null,
      savedShadowedSkills: [],
      runId: "run-reject",
      companyId: "co-1",
      agentId: "ag-1",
      issueId: "is-1",
      responsibleUserId: "user-1",
      adapterType: "paperclip_runner",
      aiBinding: dummyAiBinding,
      pluginWorkerManager: undefined,
      unsupportedObservability: undefined,
      time: async (_phase, work) => work(),
      prepareAiRuntime: (async () => ({ cleanup: rejectCleanup })) as never,
    });

    await expect(rejectingSpec!.consume()).rejects.toThrow("db_down");
    expect(rejectCleanup).toHaveBeenCalledTimes(1);
  });

  it("skips early AI runtime preparation on forceFreshSession / refreshTools while keeping independent environment access preverification", async () => {
    for (const contextSnapshot of [{ forceFreshSession: true }, { refreshTools: true }]) {
      const timeSpy = vi.fn(async (_phase: "configuration_ai_runtime", work: () => Promise<unknown>) => work());
      const preverifySpy = vi.fn(async ({ environmentId, actingUserId }: { environmentId: string; actingUserId: string | null }) => ({
        environmentId,
        actingUserId,
      }));
      const early = startEarlyWarmAiAndAccessPrefetch(dummyDb, {
        run: { id: "run-fresh" } as never,
        agent: {
          id: "ag-1",
          companyId: "co-1",
          status: "idle",
          adapterType: "paperclip_runner",
          adapterConfig: {},
          runtimeConfig: { aiConnection: dummyAiBinding },
        } as never,
        issueContext: {
          workMode: "default",
          originKind: null,
          conversationAgentId: "ag-1",
          conversationUserId: "user-1",
        },
        contextSnapshot,
        earlyFingerprintPrefetch: {
          key: { companyId: "co-1", agentId: "ag-1", issueId: "is-1" },
          selectedEnvironmentId: "env-remote",
          wakeCommentIdsKey: "",
          entryVersion: 1,
          scope: "issue",
          startedAtMs: Date.now(),
          peekedResolvedConfig: { env: {} },
          validationPromise: Promise.resolve({ ok: false, reason: "sql_error" }) as never,
          availablePromise: Promise.resolve([]),
          drain: async () => {},
        },
        selectedEnvironmentId: "env-remote",
        candidateEnvironment: { id: "env-remote", status: "active", driver: "plugin" } as never,
        localEnvironmentId: "env-local",
        adoptingLiveRunner: false,
        routerHasPersistedInput: false,
        persistedRouterPoolId: null,
        pluginWorkerManager: undefined,
        resolveResponsibleUserId: async () => "user-1",
        preverifyEnvironmentAccess: preverifySpy,
        time: timeSpy as never,
      });

      expect(early).not.toBeNull();
      const accessProof = await early!.consumeEnvironmentAccessIfMatching("user-1");
      expect(accessProof).toEqual({ environmentId: "env-remote", actingUserId: "user-1" });
      expect(preverifySpy).toHaveBeenCalledOnce();
      expect(timeSpy).not.toHaveBeenCalled();
      expect(
        early!.adoptAiRuntimeIfMatching({
          entryVersion: 1,
          responsibleUserId: "user-1",
          binding: dummyAiBinding,
          isRemoteTarget: true,
          fallback: async () => ({ cleanup: async () => {} }) as never,
        }),
      ).toBeNull();
      await early!.dispose();
    }
  });

  it("invalidates loadCachedProjectWorkspaceProviders when pluginCompanySettings changes via transaction or direct write", async () => {
    const { pluginCompanySettings } = await import("@paperclipai/db");
    const { loadCachedProjectWorkspaceProviders } = await import("./warm-attempt-preload.js");
    let companyEnabled = false;
    let selectCalls = 0;
    const providerPlugin = {
      id: "plug-ws-1",
      pluginKey: "paperclip.agent-computer",
      status: "ready",
      manifestJson: {
        id: "paperclip.agent-computer",
        displayName: "Agent Computer",
        capabilities: ["workspaces.manage"],
        resourceLifecycle: ["project"],
        workspaceProvider: {
          modes: ["isolated_workspace"],
          strategies: ["git_worktree"],
        },
      },
    };
    const makeChainableWriteBuilder = (applyMutation: () => void) => {
      const builder = {
        where: () => builder,
        then: (
          onFulfilled?: (value: unknown[]) => unknown,
          onRejected?: (reason: unknown) => unknown,
        ) => {
          applyMutation();
          return Promise.resolve([]).then(onFulfilled, onRejected);
        },
      };
      return builder;
    };
    const fakeDb: Record<string, unknown> = {
      select: () => ({
        from: () => ({
          leftJoin: () => ({
            where: async () => {
              selectCalls += 1;
              return [{ plugin: providerPlugin, enabled: companyEnabled }];
            },
          }),
        }),
      }),
      update: (_table: unknown) => ({
        set: (payload: { enabled?: boolean }) =>
          makeChainableWriteBuilder(() => {
            if (typeof payload?.enabled === "boolean") {
              companyEnabled = payload.enabled;
            }
          }),
      }),
      insert: (_table: unknown) => ({
        values: (payload: { enabled?: boolean }) =>
          makeChainableWriteBuilder(() => {
            if (typeof payload?.enabled === "boolean") {
              companyEnabled = payload.enabled;
            }
          }),
      }),
      delete: () => makeChainableWriteBuilder(() => {}),
      transaction: async <T>(cb: (tx: Record<string, unknown>) => Promise<T>) => {
        const txTarget: Record<string, unknown> = {
          update: (table: unknown) => (fakeDb.update as (t: unknown) => unknown)(table),
          insert: (table: unknown) => (fakeDb.insert as (t: unknown) => unknown)(table),
          delete: (table: unknown) => (fakeDb.delete as (t: unknown) => unknown)(table),
        };
        return cb(txTarget);
      },
    };

    const initial = await loadCachedProjectWorkspaceProviders(fakeDb as never, "co-1");
    expect(initial).toEqual([]);
    expect(selectCalls).toBe(1);

    // Cached hit before any mutation
    const cachedDisabled = await loadCachedProjectWorkspaceProviders(fakeDb as never, "co-1");
    expect(cachedDisabled).toEqual([]);
    expect(selectCalls).toBe(1);

    // Enable via transactional pluginCompanySettings update (matching upsertCompanySettings)
    await (fakeDb.transaction as <T>(cb: (tx: Record<string, unknown>) => Promise<T>) => Promise<T>)(
      async (tx) => {
        await (
          tx.update as (table: unknown) => {
            set: (p: { enabled: boolean }) => { where: () => Promise<unknown> };
          }
        )(pluginCompanySettings)
          .set({ enabled: true })
          .where();
      },
    );

    const afterEnable = await loadCachedProjectWorkspaceProviders(fakeDb as never, "co-1");
    expect(afterEnable).toHaveLength(1);
    expect(afterEnable[0]?.id).toBe("plug-ws-1");
    expect(selectCalls).toBe(2);

    // Disable via direct pluginCompanySettings update and verify immediate invalidation
    await (
      fakeDb.update as (table: unknown) => {
        set: (p: { enabled: boolean }) => { where: () => Promise<unknown> };
      }
    )(pluginCompanySettings)
      .set({ enabled: false })
      .where();
    const afterPluginWrite = await loadCachedProjectWorkspaceProviders(fakeDb as never, "co-1");
    expect(afterPluginWrite).toEqual([]);
    expect(selectCalls).toBe(3);
  });

  it("prestarts warm budget reservation once, reuses it on consume, and releases unconsumed reservations on early abort", async () => {
    const { createWarmPrestartedBudgetReservation } = await import("./warm-budget-reservation.js");
    const fakeReservation = { id: "res-1", reused: false } as never;
    const reserveSpy = vi.fn(async () => fakeReservation);
    const accountSpy = vi.fn(async () => true);
    let runUpdated = 0;
    const fakeDb = {
      update: () => ({
        set: () => ({
          where: () => ({
            returning: async () => {
              runUpdated += 1;
              return [{ id: "run-1" }];
            },
          }),
        }),
      }),
    } as never;

    const consumedFlow = createWarmPrestartedBudgetReservation({
      db: fakeDb,
      companyId: "co-1",
      runId: "run-1",
      agentId: "ag-1",
      projectId: null,
      ledgerScope: {},
      eligible: true,
      measureBudgetReservation: (work) => work(),
      reserveImpl: reserveSpy,
      accountCostImpl: accountSpy,
    });

    await consumedFlow.prestart();
    await consumedFlow.prestart();
    expect(reserveSpy).toHaveBeenCalledTimes(1);
    expect(await consumedFlow.consumeOrReserve()).toBe(fakeReservation);
    expect(reserveSpy).toHaveBeenCalledTimes(1);
    await consumedFlow.releaseIfUnconsumed();
    expect(runUpdated).toBe(0);
    expect(accountSpy).not.toHaveBeenCalled();

    // Unconsumed early-abort flow releases the reservation cleanly
    const abortedFlow = createWarmPrestartedBudgetReservation({
      db: fakeDb,
      companyId: "co-1",
      runId: "run-1",
      agentId: "ag-1",
      projectId: null,
      ledgerScope: {},
      eligible: true,
      measureBudgetReservation: (work) => work(),
      reserveImpl: reserveSpy,
      accountCostImpl: accountSpy,
    });
    await abortedFlow.prestart();
    expect(reserveSpy).toHaveBeenCalledTimes(2);
    await abortedFlow.releaseIfUnconsumed();
    expect(runUpdated).toBe(1);
    expect(accountSpy).toHaveBeenCalledTimes(1);
  });

  it("skips prestarted interaction-delivery checks on non-user wakes and invalidates on agent permission mutations", async () => {
    const { agents } = await import("@paperclipai/db");
    const {
      isPrestartedUserInteractionDeliveryCheckValid,
      startFastCommitUserInteractionDeliveryCheck,
    } = await import("./runtime-execution.js");
    const makeThenableBuilder = () => {
      const builder = {
        where: () => builder,
        then: (
          onFulfilled?: (v: unknown[]) => unknown,
          onRejected?: (e: unknown) => unknown,
        ) => Promise.resolve([]).then(onFulfilled, onRejected),
      };
      return builder;
    };
    const fakeDb = {
      update: () => ({
        set: () => makeThenableBuilder(),
      }),
    } as never;
    const baseRun = {
      id: "run-int-1",
      companyId: "co-1",
      agentId: "ag-1",
      processPid: 1234,
      contextSnapshot: {},
    } as never;

    expect(
      startFastCommitUserInteractionDeliveryCheck(fakeDb, {
        getCurrentRun: () => baseRun,
        context: {},
        isPureDirectHumanWake: false,
      }),
    ).toBeNull();

    const prestarted = startFastCommitUserInteractionDeliveryCheck(fakeDb, {
      getCurrentRun: () => baseRun,
      context: {},
      isPureDirectHumanWake: true,
    });
    expect(prestarted).not.toBeNull();
    expect(isPrestartedUserInteractionDeliveryCheckValid(prestarted!)).toBe(true);
    expect(await prestarted!.promise).toBe(false);

    // Mutate agents permissions after promise settled: prestarted check immediately invalidates
    await (
      fakeDb as unknown as {
        update: (t: unknown) => { set: (p: Record<string, unknown>) => { where: () => Promise<unknown> } };
      }
    )
      .update(agents)
      .set({ permissions: { allowAgentComments: false } })
      .where();

    expect(isPrestartedUserInteractionDeliveryCheckValid(prestarted!)).toBe(false);
  });
});
