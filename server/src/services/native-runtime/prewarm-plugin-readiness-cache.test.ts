import { describe, expect, it } from "vitest";
import {
  PREWARM_PLUGIN_READINESS_TTL_MS,
  PrewarmPluginReadinessCache,
  computePrewarmSkillDigest,
  type PrewarmPluginTaskDescription,
} from "./prewarm-plugin-readiness-cache.js";

function makeDescription(taskId: string): PrewarmPluginTaskDescription {
  return {
    kind: "description",
    taskId,
    runner: {
      version: "0.4.0",
      digest: `sha256:${"a".repeat(64)}`,
    },
    launchPreparationVersion: 1,
    projectAuthCheckVersion: 1,
    warmTaskVersion: 1,
  };
}

describe("PrewarmPluginReadinessCache", () => {
  it("computes order- and duplicate-independent skill digests", () => {
    const a = computePrewarmSkillDigest(["skill-b", "skill-a", "skill-b", "  "]);
    const b = computePrewarmSkillDigest(["skill-a", "skill-b"]);
    const c = computePrewarmSkillDigest(["skill-a", "skill-c"]);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^sha256:[a-f0-9]{64}$/);
  });

  it("consumes once via take() and fails closed on projectId, skillDigest, providerLeaseId, TTL, or worker restart", () => {
    let nowMs = 1_000_000;
    let currentToken = Symbol("worker-1");
    const cache = new PrewarmPluginReadinessCache({ now: () => nowMs });
    const skillDigest = computePrewarmSkillDigest(["skill-a"]);
    const baseKey = {
      companyId: "company-1",
      agentId: "agent-1",
      environmentId: "env-1",
      projectId: "proj-1",
      skillDigest,
      providerLeaseId: "lease-1",
      workerProcessToken: currentToken,
    };

    cache.set(baseKey, {
      description: makeDescription("lease-1"),
      isWorkerCurrent: () => currentToken === baseKey.workerProcessToken,
    });

    // Mismatched projectId, skillDigest, providerLeaseId, or workerProcessToken miss fail-closed
    expect(cache.take({ ...baseKey, projectId: "proj-2" })).toBeNull();
    expect(cache.take({ ...baseKey, projectId: null })).toBeNull();
    expect(cache.take({ ...baseKey, skillDigest: computePrewarmSkillDigest(["skill-b"]) })).toBeNull();
    expect(cache.take({ ...baseKey, providerLeaseId: "lease-2" })).toBeNull();
    expect(cache.size).toBe(1);

    // Exact match consumes once and deletes the entry
    const taken = cache.take({ ...baseKey, workerProcessToken: undefined });
    expect(taken?.taskId).toBe("lease-1");
    expect(cache.size).toBe(0);
    expect(cache.take(baseKey)).toBeNull();

    // Live worker restart fails closed even when caller omits workerProcessToken
    cache.set(baseKey, {
      description: makeDescription("lease-1"),
      isWorkerCurrent: () => currentToken === baseKey.workerProcessToken,
    });
    currentToken = Symbol("worker-2");
    expect(cache.take({ ...baseKey, workerProcessToken: undefined })).toBeNull();
    expect(cache.size).toBe(0);

    // TTL expiration fails closed
    const token2 = currentToken;
    cache.set(
      { ...baseKey, workerProcessToken: token2 },
      {
        description: makeDescription("lease-1"),
        isWorkerCurrent: () => currentToken === token2,
      },
    );
    nowMs += PREWARM_PLUGIN_READINESS_TTL_MS + 1;
    expect(cache.take({ ...baseKey, workerProcessToken: token2 })).toBeNull();
  });

  it("supports invalidateByLease, invalidateByEnvironment, and invalidateByAgent", () => {
    const cache = new PrewarmPluginReadinessCache({ now: () => 1_000_000 });
    const digest = computePrewarmSkillDigest([]);
    cache.set(
      {
        companyId: "c1",
        agentId: "a1",
        environmentId: "e1",
        projectId: null,
        skillDigest: digest,
        providerLeaseId: "l1",
      },
      { description: makeDescription("l1") },
    );
    cache.set(
      {
        companyId: "c1",
        agentId: "a2",
        environmentId: "e1",
        projectId: null,
        skillDigest: digest,
        providerLeaseId: "l2",
      },
      { description: makeDescription("l2") },
    );
    expect(cache.size).toBe(2);
    cache.invalidateByLease("c1", "l1");
    expect(cache.size).toBe(1);
    cache.invalidateByAgent("c1", "a2");
    expect(cache.size).toBe(0);
  });
});
