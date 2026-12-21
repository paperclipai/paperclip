import { describe, expect, it } from "vitest";
import { PluginTaskDescribeCache } from "./plugin-task-describe-cache.js";

describe("PluginTaskDescribeCache", () => {
  it("caches describe results with TTL, enforces workerProcessToken, consumes once on take, and invalidates by lease and environment", () => {
    let nowMs = 1_000;
    const cache = new PluginTaskDescribeCache({ now: () => nowMs, ttlMs: 5_000 });
    const tok1 = Symbol("worker-1");
    const tok2 = Symbol("worker-2");
    const key = {
      companyId: "c1",
      agentId: "a1",
      environmentId: "e1",
      providerLeaseId: "lease-1",
      workerProcessToken: tok1,
    };
    const sample = {
      kind: "description",
      taskId: "lease-1",
      capabilities: { sameProviderTask: false },
    } as never;

    cache.set(key, sample);
    expect(cache.get(key)).toEqual(sample);

    // Worker restart changes processToken -> fail-closed miss and eviction
    expect(cache.get({ ...key, workerProcessToken: tok2 })).toBeNull();
    expect(cache.size).toBe(0);

    // One-shot take() consumes the prewarmed entry so subsequent turns always describe live
    cache.set(key, sample);
    expect(cache.take(key)).toEqual(sample);
    expect(cache.take(key)).toBeNull();
    expect(cache.size).toBe(0);

    // TTL expiration -> miss + eviction
    cache.set(key, sample);
    nowMs += 5_001;
    expect(cache.get(key)).toBeNull();
    expect(cache.size).toBe(0);

    // Lease invalidation
    cache.set(key, sample);
    cache.invalidateByLease("c1", "lease-1");
    expect(cache.get(key)).toBeNull();

    // Environment invalidation
    cache.set(key, sample);
    cache.invalidateByEnvironment("c1", "e1");
    expect(cache.get(key)).toBeNull();
  });
});
