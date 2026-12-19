import { describe, expect, it, vi } from "vitest";
import { CHAT_COMPLETION_WAKE_REASON } from "../chat-completion-delivery.js";
import {
  createClaimedRunPrefetchCache,
  needsChatCompletionPreparation,
  settleWorkspaceAndContextWave,
  type ClaimedAgentRow,
  type ClaimedRunRow,
} from "./claimed-run-prefetch.js";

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
});
