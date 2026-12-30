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

  it("re-runs interaction-delivery permission checks on undispatched runs after agent permission changes and prevents provider dispatch without polluting permission caches", async () => {
    const { randomUUID } = await import("node:crypto");
    const { eq } = await import("drizzle-orm");
    const {
      agents,
      agentWakeupRequests,
      companies,
      createDb,
      heartbeatRuns,
      issueComments,
      issues,
    } = await import("@paperclipai/db");
    const {
      getEmbeddedPostgresTestSupport,
      startEmbeddedPostgresTestDatabase,
    } = await import("../../__tests__/helpers/embedded-postgres.js");
    const { cacheInvalidationBus } = await import("../cache-invalidation-bus.js");
    const { INTERACTION_DELIVERY_DENIED } = await import("../agent-interaction-delivery.js");
    const {
      createRuntimeInteractionDispatchGate,
      isPrestartedUserInteractionDeliveryCheckValid,
      startFastCommitUserInteractionDeliveryCheck,
    } = await import("./runtime-execution.js");

    const support = await getEmbeddedPostgresTestSupport();
    if (!support.supported) return;

    const database = await startEmbeddedPostgresTestDatabase("warm-interaction-gate-");
    const db = createDb(database.connectionString);
    const permissionCacheSpy = vi.fn();
    const unsubscribe = cacheInvalidationBus.subscribe(
      "principal_permission_grants",
      permissionCacheSpy,
      { includeLocal: true },
    );

    try {
      const companyId = randomUUID();
      const senderAgentId = randomUUID();
      const targetAgentId = randomUUID();
      const issueId = randomUUID();
      const commentId = randomUUID();
      const wakeupId = randomUUID();
      const runId = randomUUID();

      await db.insert(companies).values({
        id: companyId,
        name: "Interaction Gate Co",
        issuePrefix: companyId.replace(/-/g, "").slice(0, 6).toUpperCase(),
      });
      await db.insert(agents).values([
        {
          id: senderAgentId,
          companyId,
          name: "Sender Agent",
          adapterType: "process",
          status: "idle",
          permissions: {},
        },
        {
          id: targetAgentId,
          companyId,
          name: "Target Agent",
          adapterType: "process",
          status: "running",
          permissions: {},
        },
      ]);
      await db.insert(issues).values({
        id: issueId,
        companyId,
        title: "Undispatched permission gate task",
        status: "in_progress",
        assigneeAgentId: targetAgentId,
      });
      await db.insert(issueComments).values({
        id: commentId,
        companyId,
        issueId,
        authorAgentId: senderAgentId,
        body: "Peer agent comment delivered before permission revocation",
      });
      await db.insert(agentWakeupRequests).values({
        id: wakeupId,
        companyId,
        agentId: targetAgentId,
        source: "on_demand",
        triggerDetail: "system",
        reason: "issue_commented",
        payload: { issueId, commentId },
        status: "claimed",
        runId,
      });
      const [undispatchedRun] = await db
        .insert(heartbeatRuns)
        .values({
          id: runId,
          companyId,
          agentId: targetAgentId,
          invocationSource: "on_demand",
          triggerDetail: "system",
          status: "running",
          wakeupRequestId: wakeupId,
          processPid: null,
          contextSnapshot: { issueId, wakeCommentId: commentId },
        })
        .returning();

      expect(undispatchedRun!.processPid).toBeNull();

      // Non-user wake skips prestart entirely.
      expect(
        startFastCommitUserInteractionDeliveryCheck(db, {
          getCurrentRun: () => undispatchedRun!,
          context: { issueId, wakeCommentId: commentId },
          isPureDirectHumanWake: false,
        }),
      ).toBeNull();

      // Prestart against the real undispatched run (processPid === null): initially permitted.
      const prestarted = startFastCommitUserInteractionDeliveryCheck(db, {
        getCurrentRun: () => undispatchedRun!,
        context: { issueId, wakeCommentId: commentId },
        isPureDirectHumanWake: true,
      });
      expect(prestarted).not.toBeNull();
      expect(await prestarted!.promise).toBe(false);
      expect(isPrestartedUserInteractionDeliveryCheckValid(prestarted!)).toBe(true);

      // Ordinary run status writes neither invalidate the prestarted check nor publish principal_permission_grants.
      await db
        .update(agents)
        .set({ status: "running", lastHeartbeatAt: new Date() })
        .where(eq(agents.id, targetAgentId));
      expect(isPrestartedUserInteractionDeliveryCheckValid(prestarted!)).toBe(true);
      expect(permissionCacheSpy).not.toHaveBeenCalled();

      // Revoke incoming agent-comment permission in Postgres AFTER the prestarted check resolved `false`.
      await db
        .update(agents)
        .set({
          permissions: {
            interactions: {
              canReceiveCommentsFromAgents: false,
            },
          },
        })
        .where(eq(agents.id, targetAgentId));
      expect(isPrestartedUserInteractionDeliveryCheckValid(prestarted!)).toBe(false);
      expect(permissionCacheSpy).not.toHaveBeenCalled();

      // Exercise the real runtime dispatch gate: must re-run the permission check, cancel the run, and block provider dispatch.
      const cancelRunInternal = vi.fn(async () => null);
      const providerDispatchSpy = vi.fn(async () => ({ exitCode: 0 }));
      const dispatchGate = createRuntimeInteractionDispatchGate(db, {
        run: undispatchedRun!,
        prestartedInteractionDeniedCheck: prestarted,
        dispatchResolvedInteractionContinuationWithAtomicGate: async (
          providerDispatch,
          gateOptions,
        ) => {
          if (await gateOptions?.checkInteractionDeliveryDenied?.()) {
            await gateOptions?.onInteractionDeliveryDenied?.();
            return { dispatched: false as const };
          }
          return {
            dispatched: true as const,
            resultPromise: providerDispatch(() => {}),
          };
        },
        cancelRunInternal: cancelRunInternal as never,
      });

      const dispatchOutcome = await dispatchGate(providerDispatchSpy);
      expect(dispatchOutcome).toEqual({ dispatched: false });
      expect(providerDispatchSpy).not.toHaveBeenCalled();
      expect(cancelRunInternal).toHaveBeenCalledWith(
        runId,
        "Queued agent input is no longer permitted.",
        expect.objectContaining({
          errorCode: INTERACTION_DELIVERY_DENIED,
          suppressImmediateRecovery: true,
        }),
      );

      const [persistedRun] = await db
        .select({ resultJson: heartbeatRuns.resultJson })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId));
      expect(persistedRun?.resultJson).toMatchObject({
        interactionPermissionDenials: {
          [commentId]: expect.objectContaining({
            code: "agent_interaction_denied",
            permission: "canReceiveCommentsFromAgents",
          }),
        },
      });

      // Verify speculative attached-plugin fast lease rotation + resume outcomes through acquireRunLease
      // when the retained candidate already carries inherited `runnerTaskDispatched: true` from a prior turn.
      const { environmentLeases, environments, plugins } = await import("@paperclipai/db");
      const { environmentService, isFastRotatedControllerFencedLease } = await import("../environments.js");
      const { environmentRuntimeService } = await import("../environment-runtime.js");
      const { registerAttachedTaskRunnerProbe } = await import("../native-runtime/attached-task-runners.js");
      const envSvc = environmentService(db);
      const pluginId = randomUUID();
      const pluginKey = `test.warm-rotate.${pluginId.slice(0, 8)}`;
      const envId = randomUUID();
      const [prevRunId, runRejectId, runMissingId, runReplacedId, runHappyId] = [
        randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(),
      ];

      await db.insert(plugins).values({
        id: pluginId, pluginKey, packageName: "@paperclipai/test-warm-rotate",
        version: "1.0.0", apiVersion: 1, categories: ["workspace"], status: "ready",
        manifestJson: {
          id: pluginKey, apiVersion: 1, version: "1.0.0", displayName: "Warm Rotate Test",
          description: "Test plugin", categories: ["workspace"],
          capabilities: ["environment.drivers.register"],
          environmentDrivers: [{ driverKey: "sandbox", displayName: "Sandbox", supportsTasks: true, warmTaskVersion: 1 }],
          entrypoints: { worker: "dist/worker.js" },
        } as never,
      });
      await db.insert(environments).values({
        id: envId, name: `Warm Rotate Env ${envId.slice(0, 8)}`, driver: "plugin", status: "active",
        config: { pluginKey, driverKey: "sandbox", runnerLifecycleMode: "warm", driverConfig: {} },
      });
      const mkRun = (id: string, status: "succeeded" | "running") => ({
        id, companyId, agentId: targetAgentId, invocationSource: "on_demand" as const, status, runtimeMode: "native" as const,
      });
      await db.insert(heartbeatRuns).values([
        mkRun(prevRunId, "running"),
        mkRun(runRejectId, "running"),
        mkRun(runMissingId, "running"),
        mkRun(runReplacedId, "running"),
        mkRun(runHappyId, "running"),
      ]);

      const attachedTaskIds = new Set<string>(["prov-lease-1", "prov-lease-2"]);
      const unregisterProbe = registerAttachedTaskRunnerProbe((taskId) => attachedTaskIds.has(taskId));
      let resumeBehavior:
        | { kind: "ok"; providerLeaseId: string; metadata?: Record<string, unknown> }
        | { kind: "missing" }
        | { kind: "reject"; error: Error } = { kind: "ok", providerLeaseId: "prov-lease-1", metadata: { remoteCwd: "/work" } };
      let resumeCalls = 0;
      let acquireCalls = 0;
      const workerToken = Symbol("warm-rotate-worker");
      const supportedMethods = [
        "environmentTask", "environmentAcquireLease", "environmentResumeLease",
        "environmentReleaseLease", "environmentDestroyLease",
      ];
      const pluginWorkerManager = {
        isRunning: (id: string) => id === pluginId,
        getWorker: (id: string) => (id === pluginId ? { processToken: workerToken, supportedMethods } : undefined),
        call: async (_id: string, method: string, rawParams?: unknown) => {
          const params = (rawParams ?? {}) as Record<string, unknown>;
          if (method === "environmentAcquireLease") {
            acquireCalls += 1;
            return { providerLeaseId: `prov-lease-${acquireCalls}`, metadata: { remoteCwd: "/work" } };
          }
          if (method === "environmentResumeLease") {
            resumeCalls += 1;
            if (resumeBehavior.kind === "reject") throw resumeBehavior.error;
            if (resumeBehavior.kind === "missing") return { providerLeaseId: null };
            return { providerLeaseId: resumeBehavior.providerLeaseId, metadata: resumeBehavior.metadata ?? { remoteCwd: "/work" } };
          }
          if (method === "environmentReleaseLease" || method === "environmentDestroyLease") {
            return { providerLeaseId: String(params.providerLeaseId ?? ""), state: "stopped" };
          }
          if (method === "environmentTask") {
            const op = (params.operation ?? {}) as { kind?: string };
            const taskId = String(params.taskId ?? "prov-lease-1");
            return op.kind === "status"
              ? { kind: "status", taskId, phase: "completed", executionStopped: true, preparationStopped: true }
              : { kind: "accepted", taskId };
          }
          throw new Error(`Unexpected RPC method ${method}`);
        },
      };

      try {
        const runtimeSvc = environmentRuntimeService(db, { pluginWorkerManager: pluginWorkerManager as never });
        const envRecord = (await envSvc.getById(envId))!;
        const markRetainedDispatched = async (leaseId: string, baseMeta: Record<string, unknown> | null, ownerRunId: string) => {
          await db.update(environmentLeases).set({
            status: "retained",
            metadata: {
              ...(baseMeta ?? {}),
              runnerTaskDispatched: true,
              runnerTaskSessionRetained: true,
              runnerTaskIdentity: { runId: ownerRunId, sessionId: "sess-1" },
            },
          }).where(eq(environmentLeases.id, leaseId));
        };
        const acquireWithPreload = async (heartbeatRunId: string, preload = true) =>
          runtimeSvc.acquireRunLease({
            companyId, environment: envRecord, configuredEnvironment: envRecord,
            issueId, agentId: targetAgentId, heartbeatRunId, persistedExecutionWorkspace: null,
            adapterType: "paperclip_runner",
            ...(preload
              ? {
                  preloadedPluginLeaseRows: {
                    environmentId: envId, issueId, agentId: targetAgentId, driverKey: "sandbox", heartbeatRunId,
                    rows: await db.select().from(environmentLeases).where(eq(environmentLeases.environmentId, envId)),
                  },
                }
              : {}),
          });

        // Turn 1 cold acquire primes cachedWarmDriver and creates a real dispatched retained lease.
        const initial = await acquireWithPreload(prevRunId, false);
        expect(acquireCalls).toBe(1);
        await markRetainedDispatched(initial.lease.id, initial.lease.metadata, prevRunId);

        // Outcome 1: environmentResumeLease rejects -> reverts speculative lease and restores retained predecessor despite inherited runnerTaskDispatched: true.
        resumeBehavior = { kind: "reject", error: new Error("resume_rpc_transient_boom") };
        await expect(acquireWithPreload(runRejectId)).rejects.toThrow("resume_rpc_transient_boom");
        const afterRejectRows = await db.select().from(environmentLeases).where(eq(environmentLeases.environmentId, envId));
        expect(afterRejectRows).toHaveLength(1);
        expect(afterRejectRows[0]?.id).toBe(initial.lease.id);
        expect(afterRejectRows[0]?.status).toBe("retained");
        expect(afterRejectRows[0]?.releasedAt).toBeNull();

        // Outcome 2: environmentResumeLease returns a mismatched task ID -> reverts speculative rotation to retained and fails closed without a 2nd resume RPC.
        const resumeCallsBeforeMismatch = resumeCalls;
        resumeBehavior = { kind: "ok", providerLeaseId: "prov-lease-2", metadata: { remoteCwd: "/work-2" } };
        await expect(acquireWithPreload(runReplacedId)).rejects.toThrow(
          "Reusable sandbox lease ownership changed during acquisition.",
        );
        expect(resumeCalls - resumeCallsBeforeMismatch).toBe(1);
        const afterMismatchRows = await db.select().from(environmentLeases).where(eq(environmentLeases.environmentId, envId));
        expect(afterMismatchRows).toHaveLength(1);
        expect(afterMismatchRows[0]?.id).toBe(initial.lease.id);
        expect(afterMismatchRows[0]?.status).toBe("retained");

        // Outcome 3: Happy path resume with metadata sync -> fast-rotated controller-fenced lease.
        resumeBehavior = { kind: "ok", providerLeaseId: "prov-lease-1", metadata: { remoteCwd: "/work-2", generation: 3 } };
        const happyResult = await acquireWithPreload(runHappyId);
        expect(isFastRotatedControllerFencedLease(happyResult.lease)).toBe(true);
        expect(happyResult.lease.metadata?.providerMetadata).toEqual({ remoteCwd: "/work-2", generation: 3 });

        // Outcome 4: missing task ({ providerLeaseId: null }) -> reverts, releases old lease, and acquires replacement via environmentAcquireLease.
        await markRetainedDispatched(happyResult.lease.id, happyResult.lease.metadata, runHappyId);
        resumeBehavior = { kind: "missing" };
        const missingReplacement = await acquireWithPreload(runMissingId);
        expect(acquireCalls).toBe(2);
        expect(missingReplacement.lease.providerLeaseId).toBe("prov-lease-2");
        expect(missingReplacement.lease.status).toBe("active");
        const [releasedPrior] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, happyResult.lease.id));
        expect(releasedPrior?.status).toBe("released");
      } finally {
        unregisterProbe();
      }
    } finally {
      unsubscribe();
      await db.$client.end();
      await database.cleanup();
    }
  }, 60_000);
});
