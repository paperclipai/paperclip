import { describe, expect, it, vi } from "vitest";
import { CHAT_COMPLETION_WAKE_REASON } from "../chat-completion-delivery.js";
import {
  createClaimedRunPrefetchCache,
  executePostCheckoutPreparationWave,
  loadInitialRunAttempt,
  loadPostCheckoutWorkspaceReads,
  needsChatCompletionPreparation,
  settleWorkspaceAndContextWave,
  type ClaimedAgentRow,
  type ClaimedRunRow,
} from "./claimed-run-prefetch.js";
import { resolveEarlySshAuthWithWave1 } from "./warm-attempt-preload-builders.js";

function makeRun(overrides: Partial<ClaimedRunRow> = {}): ClaimedRunRow {
  return {
    id: "run-1",
    companyId: "company-1",
    agentId: "agent-1",
    status: "running",
    contextSnapshot: {},
    ...overrides,
  } as ClaimedRunRow;
}

function makeAgent(overrides: Partial<ClaimedAgentRow> = {}): ClaimedAgentRow {
  return {
    id: "agent-1",
    companyId: "company-1",
    ...overrides,
  } as ClaimedAgentRow;
}

describe("claimed-run-prefetch", () => {
  it("enforces single-use consumption, TTL expiry, eviction, and lease/restart bypass", () => {
    const cache = createClaimedRunPrefetchCache({ maxEntries: 2, ttlMs: 1_000 });
    const agent = makeAgent();

    cache.capture(makeRun({ id: "run-1" }), agent, 100);
    expect(cache.take("run-1", { nowMs: 500 })?.run.id).toBe("run-1");
    expect(cache.take("run-1", { nowMs: 500 })).toBeNull();

    cache.capture(makeRun({ id: "run-expired" }), agent, 100);
    expect(cache.take("run-expired", { nowMs: 1_200 })).toBeNull();

    cache.capture(makeRun({ id: "run-lease" }), agent, 100);
    expect(cache.take("run-lease", { nowMs: 150, nativeLeaseOwner: true })).toBeNull();

    cache.capture(makeRun({ id: "run-restart" }), agent, 100);
    expect(cache.take("run-restart", { nowMs: 150, nativeRestartRecovery: true })).toBeNull();

    cache.capture(makeRun({ id: "run-queued", status: "queued" }), agent, 100);
    expect(cache.take("run-queued", { nowMs: 150 })).toBeNull();

    cache.capture(makeRun({ id: "evict-1" }), agent, 100);
    cache.capture(makeRun({ id: "evict-2" }), agent, 100);
    cache.capture(makeRun({ id: "evict-3" }), agent, 100);
    expect(cache.take("evict-1", { nowMs: 150 })).toBeNull();
    expect(cache.take("evict-2", { nowMs: 150 })?.run.id).toBe("evict-2");
    expect(cache.take("evict-3", { nowMs: 150 })?.run.id).toBe("evict-3");
  });

  it("identifies when prepareChatCompletionTurn is required", () => {
    expect(needsChatCompletionPreparation({ contextSnapshot: { wakeReason: "issue_commented" } })).toBe(false);
    expect(needsChatCompletionPreparation({ contextSnapshot: { wakeReason: "issue_children_completed" } })).toBe(true);
    expect(needsChatCompletionPreparation({ contextSnapshot: { wakeReason: CHAT_COMPLETION_WAKE_REASON } })).toBe(true);
    expect(needsChatCompletionPreparation({ contextSnapshot: { chatCompletionDeliveryIds: ["del-1"] } })).toBe(true);
    expect(needsChatCompletionPreparation({ contextSnapshot: { chatCompletionDeliveryIds: [] } })).toBe(false);
  });

  it("waits for workspace_selection writes to settle before rethrowing a sibling read failure", async () => {
    let workspaceSettled = false;
    let releaseWorkspace!: () => void;
    const workspaceGate = new Promise<void>((resolve) => {
      releaseWorkspace = resolve;
    });

    const wavePromise = settleWorkspaceAndContextWave({
      loadWorkspaceSelection: async () => {
        await workspaceGate;
        workspaceSettled = true;
        return "ready";
      },
      loadIssueContext: async () => {
        throw new Error("issue_context_boom");
      },
      loadDependencyReadiness: async () => null,
      loadExperimentalSettings: async () => ({}),
      shouldRefetchIssueContext: () => false,
    });

    let settledEarly = false;
    const observed = wavePromise.then(
      () => {
        settledEarly = true;
      },
      () => {
        settledEarly = true;
      },
    );

    await Promise.resolve();
    await Promise.resolve();
    expect(settledEarly).toBe(false);
    expect(workspaceSettled).toBe(false);

    releaseWorkspace();
    await observed;
    expect(workspaceSettled).toBe(true);
    await expect(wavePromise).rejects.toThrow("issue_context_boom");
  });

  it("re-fetches issue_context when workspaceSelectionChanged becomes true", async () => {
    let workspaceChanged = false;
    const loadIssueContext = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce("stale-context")
      .mockResolvedValueOnce("fresh-context");

    const result = await settleWorkspaceAndContextWave({
      loadWorkspaceSelection: async () => {
        workspaceChanged = true;
        return { mode: "fresh_isolated_workspace" };
      },
      loadIssueContext,
      loadDependencyReadiness: async () => "deps",
      loadExperimentalSettings: async () => "settings",
      shouldRefetchIssueContext: () => workspaceChanged,
    });

    expect(loadIssueContext).toHaveBeenCalledTimes(2);
    expect(result.issueContext).toBe("fresh-context");
    expect(result.freshWorkspace).toEqual({ mode: "fresh_isolated_workspace" });
  });

  it("overlaps loadTaskSession with loadWorkspaceSelection inside settleWorkspaceAndContextWave", async () => {
    let arrived = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const arrive = async () => {
      arrived += 1;
      if (arrived === 2) releaseBarrier();
      await barrier;
    };

    const result = await settleWorkspaceAndContextWave({
      loadWorkspaceSelection: async () => {
        await arrive();
        return "ws";
      },
      loadIssueContext: async () => "issue",
      loadDependencyReadiness: async () => "deps",
      loadExperimentalSettings: async () => "settings",
      loadTaskSession: async () => {
        await arrive();
        return { sessionDisplayId: "sess-1" };
      },
      shouldRefetchIssueContext: () => false,
    });

    expect(arrived).toBe(2);
    expect(result.taskSession).toEqual({ sessionDisplayId: "sess-1" });
  });

  it("overlaps identity, workspace+trust, and early SSH auth in executePostCheckoutPreparationWave when not waiting on plan wake", async () => {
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

    let appliedPlanWake = false;
    const result = await executePostCheckoutPreparationWave({
      loadRoutineEnv: async () => ({ routineId: null, env: null }),
      loadPlanWake: async () => null,
      applyPlanWakeBeforeIdentity: () => {
        appliedPlanWake = true;
      },
      waitForPlanWakeBeforeIdentity: false,
      loadIdentity: async () => {
        await arrive();
        return { id: "id-ctx", responsibleUserId: "user-1" };
      },
      loadWorkspaceAndTrust: async () => {
        await arrive();
        return { trust: "standard" };
      },
      loadEarlySshAuth: async () => {
        await arrive();
        return "isolated" as const;
      },
    });

    expect(arrived).toBe(3);
    expect(appliedPlanWake).toBe(true);
    expect(result.identity.id).toBe("id-ctx");
    expect(result.workspaceAndTrust).toEqual({ trust: "standard" });
    expect(result.earlySshAuth).toBe("isolated");
  });

  it("waits for planWake application before starting identity when waitForPlanWakeBeforeIdentity is true", async () => {
    const order: string[] = [];
    let releasePlanWake!: () => void;
    const planWakeGate = new Promise<void>((resolve) => {
      releasePlanWake = resolve;
    });

    const wavePromise = executePostCheckoutPreparationWave({
      loadRoutineEnv: async () => ({ routineId: null, env: null }),
      loadPlanWake: async () => {
        await planWakeGate;
        order.push("plan_wake_loaded");
        return { suppressAcceptedContinuation: true };
      },
      applyPlanWakeBeforeIdentity: () => {
        order.push("plan_wake_applied");
      },
      waitForPlanWakeBeforeIdentity: true,
      loadIdentity: async () => {
        order.push("identity_started");
        return { id: "id-ctx" };
      },
      loadWorkspaceAndTrust: async () => ({ trust: "standard" }),
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual([]);

    releasePlanWake();
    await wavePromise;
    expect(order).toEqual(["plan_wake_loaded", "plan_wake_applied", "identity_started"]);
  });

  it("waits for sibling branches to settle and preserves error precedence in executePostCheckoutPreparationWave", async () => {
    let identitySettled = false;
    let releaseIdentity!: () => void;
    const identityGate = new Promise<void>((resolve) => {
      releaseIdentity = resolve;
    });

    const wavePromise = executePostCheckoutPreparationWave({
      loadRoutineEnv: async () => ({ routineId: null, env: null }),
      loadPlanWake: async () => null,
      applyPlanWakeBeforeIdentity: () => {},
      waitForPlanWakeBeforeIdentity: false,
      loadIdentity: async () => {
        await identityGate;
        identitySettled = true;
        throw new Error("identity_boom");
      },
      loadWorkspaceAndTrust: async () => {
        throw new Error("workspace_boom");
      },
    });

    let settled = false;
    const observed = wavePromise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );

    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(identitySettled).toBe(false);

    releaseIdentity();
    await observed;
    expect(identitySettled).toBe(true);
    await expect(wavePromise).rejects.toThrow("workspace_boom");
  });

  it("starts an exempt agent's warm claimed run while a task drain holds other agents", async () => {
    const cache = createClaimedRunPrefetchCache();
    cache.capture(makeRun({ id: "run-1", agentId: "agent-exempt" }), makeAgent({ id: "agent-exempt" }), 100);
    const releaseSuppressedRun = vi.fn(async () => undefined);

    const result = await loadInitialRunAttempt({
      db: {} as never,
      runId: "run-1",
      attemptStartedAtMs: 150,
      prefetchCache: cache,
      buildWarmWave1Loaders: () => ({
        hintedIssueId: null,
        hintedTaskKey: null,
        hintedWakeCommentIds: [],
        hintedCandidateEnvironmentId: null,
        checkFailedRetry: false,
        loadIssueContext: async () => null,
        loadRuntimeState: async () => null,
        loadTaskSession: async () => null,
        loadCandidateEnvironment: async () => null,
        loadWakeComments: async () => [],
        loadReadByEarlierTurn: async () => [],
      }) as never,
      getSchedulingSuppression: async (agentId) => ({ suppressed: agentId !== "agent-exempt" }),
      releaseSuppressedRun,
      getRun: async () => makeRun({ id: "run-1", agentId: "agent-exempt" }),
      timeInitialWave: (work) => work(),
    });

    expect(result).toMatchObject({ status: "ready", run: { id: "run-1" } });
    expect(releaseSuppressedRun).not.toHaveBeenCalled();
  });

  it("replays transient EPIPE and CONNECTION_CLOSED reads in loadInitialRunAttempt during restart recovery", async () => {
    const cache = createClaimedRunPrefetchCache();
    let runCalls = 0;
    let suppressionCalls = 0;
    const epipe = new Error("Failed query: select 1", {
      cause: Object.assign(new Error("write EPIPE"), { code: "EPIPE" }),
    });
    const closed = new Error("Failed query: select 2", {
      cause: Object.assign(new Error("CONNECTION_CLOSED"), { code: "CONNECTION_CLOSED" }),
    });

    const result = await loadInitialRunAttempt({
      db: {} as never,
      runId: "run-1",
      attemptStartedAtMs: Date.now(),
      nativeRestartRecovery: true,
      prefetchCache: cache,
      getSchedulingSuppression: async () => {
        suppressionCalls += 1;
        if (suppressionCalls === 1) throw closed;
        return { suppressed: false };
      },
      releaseSuppressedRun: async () => undefined,
      getRun: async () => {
        runCalls += 1;
        if (runCalls === 1) throw epipe;
        return makeRun({ id: "run-1" });
      },
      timeInitialWave: (work) => work(),
    });

    expect(result).toMatchObject({ status: "ready", run: { id: "run-1" } });
    expect(runCalls).toBe(2);
    expect(suppressionCalls).toBe(2);
  });

  it("replays transient EPIPE read failures in settleWorkspaceAndContextWave without re-running workspace_selection", async () => {
    let workspaceCalls = 0;
    let issueCalls = 0;
    const epipe = new Error("Failed query: select issue", {
      cause: Object.assign(new Error("write EPIPE"), { code: "EPIPE" }),
    });

    const result = await settleWorkspaceAndContextWave({
      loadWorkspaceSelection: async () => {
        workspaceCalls += 1;
        return "workspace-ready";
      },
      loadIssueContext: async () => {
        issueCalls += 1;
        if (issueCalls === 1) throw epipe;
        return "issue-ready";
      },
      loadDependencyReadiness: async () => null,
      loadExperimentalSettings: async () => ({}),
      shouldRefetchIssueContext: () => false,
    });

    expect(result).toMatchObject({
      freshWorkspace: "workspace-ready",
      issueContext: "issue-ready",
    });
    expect(workspaceCalls).toBe(1);
    expect(issueCalls).toBe(2);
  });

  it("replays transient EPIPE and pooler-login 08P01 reads in loadPostCheckoutWorkspaceReads", async () => {
    const epipe = new Error("Failed query: select workspace", {
      cause: Object.assign(new Error("write EPIPE"), { code: "EPIPE" }),
    });
    const pooler08p01 = Object.assign(new Error("server login has been failing, try again later"), {
      code: "08P01",
    });

    let issueSelectCalls = 0;
    let projectWsSelectCalls = 0;
    let storedWorkspaceCalls = 0;

    // Track which table each db.select().from(table).where() targets using its SQL table name or sequence:
    // branch 1 queries issues, branch 3 queries projectWorkspaces.
    const db = {
      select: (fields: Record<string, unknown>) => ({
        from: () => ({
          where: async () => {
            if ("intent" in fields) {
              issueSelectCalls += 1;
              if (issueSelectCalls === 1) throw epipe;
              return [{ intent: { selection: { kind: "project_workspace" } } }];
            }
            projectWsSelectCalls += 1;
            if (projectWsSelectCalls === 1) throw epipe;
            return [{ projectId: "project-from-workspace" }];
          },
        }),
      }),
    };

    const first = await loadPostCheckoutWorkspaceReads({
      db: db as never,
      companyId: "company-1",
      issueId: "issue-1",
      externalProvider: null,
      scope: {
        taskProjectId: "project-1",
        executionWorkspaceId: null,
        projectWorkspaceId: "pw-1",
      },
      timeWorkspaceContext: (work) => work(),
      getStoredExecutionWorkspace: async () => null,
      loadProjectContext: async () => ({ id: "project-1", hasWorkspace: true }),
    });

    expect(issueSelectCalls).toBe(2);
    expect(projectWsSelectCalls).toBe(2);
    expect(first[0]).toEqual([{ intent: { selection: { kind: "project_workspace" } } }]);
    expect(first[2]).toEqual([{ projectId: "project-from-workspace" }]);

    const second = await loadPostCheckoutWorkspaceReads({
      db: db as never,
      companyId: "company-1",
      issueId: null,
      externalProvider: null,
      scope: {
        taskProjectId: "project-1",
        executionWorkspaceId: "ew-1",
        projectWorkspaceId: null,
      },
      timeWorkspaceContext: (work) => work(),
      getStoredExecutionWorkspace: async () => {
        storedWorkspaceCalls += 1;
        if (storedWorkspaceCalls === 1) throw pooler08p01;
        return { id: "ew-1", projectId: "project-1" };
      },
      loadProjectContext: async () => ({ id: "project-1", hasWorkspace: true }),
    });

    expect(storedWorkspaceCalls).toBe(2);
    expect(second[1]).toEqual({ id: "ew-1", projectId: "project-1" });
  });

  it("returns null from resolveEarlySshAuthWithWave1 when executionMode is forced to kubernetes even with a Wave 1 SSH candidate", async () => {
    const getById = vi.fn(async () => ({
      id: "ssh-env-1",
      driver: "ssh",
      config: { useHostAuth: true },
    }));
    const getSettings = vi.fn(async () => ({
      defaultEnvironmentId: null,
      general: { executionMode: "kubernetes" as const },
    }));

    const k8sResult = await resolveEarlySshAuthWithWave1({
      agentDefaultEnvironmentId: "ssh-env-1",
      lowTrustIssueEnvironmentId: null,
      wave1: {
        hintedCandidateEnvironmentId: "ssh-env-1",
        candidateEnvironment: { driver: "ssh", config: { useHostAuth: true } },
      },
      wave2: {
        resolvedInstanceSettings: {
          defaultEnvironmentId: null,
          general: { executionMode: "kubernetes" },
        },
      },
      environmentsSvc: { getById } as never,
      instanceSettings: { get: getSettings } as never,
    });
    expect(k8sResult).toBeNull();
    expect(getById).not.toHaveBeenCalled();

    const localResult = await resolveEarlySshAuthWithWave1({
      agentDefaultEnvironmentId: "ssh-env-1",
      lowTrustIssueEnvironmentId: null,
      wave1: {
        hintedCandidateEnvironmentId: "ssh-env-1",
        candidateEnvironment: { driver: "ssh", config: { useHostAuth: true } },
      },
      wave2: {
        resolvedInstanceSettings: {
          defaultEnvironmentId: null,
          general: { executionMode: "any" },
        },
      },
      environmentsSvc: { getById } as never,
      instanceSettings: { get: getSettings } as never,
    });
    expect(localResult).toBe("host");
    expect(getById).not.toHaveBeenCalled();
  });
});
