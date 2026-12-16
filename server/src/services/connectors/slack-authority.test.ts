import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import {
  registerSlackTaskAuthority,
  resolveSlackTaskAuthorization,
  resolveSlackTaskAuthority,
  withSlackPreparationScope,
  type SlackTaskAuthority,
  type SlackTaskBinding,
} from "./slack-authority.js";

const binding: SlackTaskBinding = {
  companyId: "company",
  agentId: "agent",
  issueId: "issue",
  runId: "run",
};

describe("Slack authority registration", () => {
  it("requires a live registration for authorization and revision resolution", async () => {
    const db = {} as Db;
    await expect(resolveSlackTaskAuthorization(db, binding)).rejects.toMatchObject({ status: 403 });
    await expect(resolveSlackTaskAuthority(db, binding)).rejects.toMatchObject({ status: 403 });
  });

  it("retains existing resolver compatibility without caching its result", async () => {
    const db = {} as Db;
    const first = { revision: "first" } as SlackTaskAuthority;
    const second = { revision: "second" } as SlackTaskAuthority;
    const resolve = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second).mockResolvedValueOnce(second);
    const unregister = registerSlackTaskAuthority(db, resolve);
    try {
      expect(await resolveSlackTaskAuthorization(db, binding)).toBe(first);
      expect(await resolveSlackTaskAuthorization(db, binding)).toBe(second);
      expect(await resolveSlackTaskAuthority(db, binding)).toBe(second);
      expect(resolve.mock.calls).toEqual([[binding], [binding], [binding]]);
      expect(resolve.mock.contexts).toEqual([undefined, undefined, undefined]);
    } finally { unregister(); }
  });

  it("uses live authorization separately from the revision resolver", async () => {
    const db = {} as Db;
    const full = { revision: "current" } as SlackTaskAuthority;
    const resolve = vi.fn(async () => full);
    const authorize = vi.fn(async () => full);
    const unregister = registerSlackTaskAuthority(db, resolve, authorize);
    try {
      expect(await resolveSlackTaskAuthorization(db, binding)).toBe(full);
      expect(authorize).toHaveBeenCalledWith(binding);
      expect(resolve).not.toHaveBeenCalled();
      expect(await resolveSlackTaskAuthority(db, binding)).toBe(full);
      expect(resolve).toHaveBeenCalledWith(binding);
    } finally { unregister(); }
  });

  it("does not unregister a replacement service's authorization", async () => {
    const db = {} as Db;
    const old = { revision: "old" } as SlackTaskAuthority;
    const current = { revision: "current" } as SlackTaskAuthority;
    const unregisterOld = registerSlackTaskAuthority(db, async () => old, async () => old);
    const unregisterCurrent = registerSlackTaskAuthority(db, async () => current, async () => current);
    try {
      unregisterOld();
      expect(await resolveSlackTaskAuthorization(db, binding)).toBe(current);
      expect(await resolveSlackTaskAuthority(db, binding)).toBe(current);
    } finally { unregisterCurrent(); }
    await expect(resolveSlackTaskAuthorization(db, binding)).rejects.toMatchObject({ status: 403 });
  });

  it("deduplicates authority and matching-identity authorization within one preparation scope without leaking outside", async () => {
    const db = {} as Db;
    const resolved = { revision: "rev-1", identityContextId: "ctx-1" } as SlackTaskAuthority;
    const secondRun = { revision: "rev-2", identityContextId: "ctx-2" } as SlackTaskAuthority;
    const resolve = vi.fn().mockResolvedValueOnce(resolved).mockResolvedValueOnce(secondRun);
    const authorize = vi.fn().mockResolvedValueOnce({ revision: "mismatched", identityContextId: "ctx-other" } as SlackTaskAuthority);
    const unregister = registerSlackTaskAuthority(db, resolve, authorize);
    try {
      await withSlackPreparationScope(db, { companyId: binding.companyId, agentId: binding.agentId, runId: binding.runId }, async () => {
        // First call: connector assignment resolves Slack authority without a pinned identityContextId.
        expect(await resolveSlackTaskAuthority(db, binding)).toBe(resolved);
        // Second call: connection-instruction discovery resolves authorization with matching identityContextId.
        expect(await resolveSlackTaskAuthorization(db, { ...binding, identityContextId: "ctx-1" })).toBe(resolved);
        // Third call: repeated authority call for same run/endpoint hits cache.
        expect(await resolveSlackTaskAuthority(db, binding)).toBe(resolved);
        expect(resolve).toHaveBeenCalledTimes(1);
        expect(authorize).not.toHaveBeenCalled();

        // Fail closed: mismatched identityContextId must NOT reuse the cached authority.
        await resolveSlackTaskAuthorization(db, { ...binding, identityContextId: "ctx-other" });
        expect(authorize).toHaveBeenCalledTimes(1);

        // Isolation: a different runId inside the same scope does NOT reuse this run's cache.
        expect(await resolveSlackTaskAuthority(db, { ...binding, runId: "other-run" })).toBe(secondRun);
        expect(resolve).toHaveBeenCalledTimes(2);
      });

      // After scope exits, live resolution is required again (no cross-run caching).
      const afterScope = { revision: "rev-3", identityContextId: "ctx-3" } as SlackTaskAuthority;
      resolve.mockResolvedValueOnce(afterScope);
      expect(await resolveSlackTaskAuthority(db, binding)).toBe(afterScope);
      expect(resolve).toHaveBeenCalledTimes(3);
    } finally { unregister(); }
  });

  it("does not poison preparation scope cache on transient non-403 errors", async () => {
    const db = {} as Db;
    const recovered = { revision: "recovered", identityContextId: null } as SlackTaskAuthority;
    const resolve = vi.fn()
      .mockRejectedValueOnce(new Error("transient db error"))
      .mockResolvedValueOnce(recovered);
    const unregister = registerSlackTaskAuthority(db, resolve);
    try {
      await withSlackPreparationScope(db, { companyId: binding.companyId, agentId: binding.agentId, runId: binding.runId }, async () => {
        await expect(resolveSlackTaskAuthority(db, binding)).rejects.toThrow("transient db error");
        expect(await resolveSlackTaskAuthority(db, binding)).toBe(recovered);
        expect(resolve).toHaveBeenCalledTimes(2);
      });
    } finally { unregister(); }
  });
});
