import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import type { AiConnectionBinding } from "@paperclipai/shared";
import { startWarmPrepareSpeculation } from "./warm-prepare-speculation.js";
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
});
