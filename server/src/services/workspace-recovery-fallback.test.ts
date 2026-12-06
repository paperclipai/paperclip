import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { heartbeatRuns, issueRecoveryActions, issues } from "@paperclipai/db";
import type { AdapterSandboxExecutionTarget } from "@paperclipai/adapter-utils/execution-target";
import { continueFromLastSavedWorkspace, isTerminalSourceRunFailure } from "./workspace-recovery-fallback.js";
import { createSystemRecovery, failSystemRecovery, reserveSystemRecoveryAttempt, SystemRecoveryFailure } from "./system-recovery-state.js";
import { action, db, seed, useWorkspaceRecoveryFixture } from "./__tests__/workspace-recovery-fixture.js";

const targets = vi.hoisted(() => new Map<string, AdapterSandboxExecutionTarget>());
vi.mock("./environment-execution-target.js", async importOriginal => {
  const actual = await importOriginal<typeof import("./environment-execution-target.js")>();
  return { ...actual, resolveEnvironmentExecutionTarget: async (input: Parameters<typeof actual.resolveEnvironmentExecutionTarget>[0]) =>
    (input.leaseId ? targets.get(input.leaseId) : undefined) ?? actual.resolveEnvironmentExecutionTarget(input) };
});

describe("isTerminalSourceRunFailure", () => {
  it("blocks continuation after a payload-too-large failure", () => {
    expect(isTerminalSourceRunFailure("native_run_payload_too_large")).toBe(true);
  });

  it("blocks continuation after a sandbox disk-full failure", () => {
    expect(isTerminalSourceRunFailure("sandbox_disk_full")).toBe(true);
  });

  it("blocks continuation after an invalid tool definition failure", () => {
    expect(isTerminalSourceRunFailure("provider_tool_definition_invalid")).toBe(true);
  });

  it("allows continuation after a transient failure", () => {
    expect(isTerminalSourceRunFailure("process_lost")).toBe(false);
  });

  it("allows continuation when the run has no error code", () => {
    expect(isTerminalSourceRunFailure(null)).toBe(false);
    expect(isTerminalSourceRunFailure(undefined)).toBe(false);
  });
});

describe("continueFromLastSavedWorkspace", () => {
  useWorkspaceRecoveryFixture(targets);

  it.each(["native_run_payload_too_large", "sandbox_disk_full", "provider_tool_definition_invalid"])(
    "leaves the hold unchanged and starts no continuation after a %s failure",
    async errorCode => {
      const f = await seed();
      await db.update(heartbeatRuns).set({ errorCode }).where(eq(heartbeatRuns.id, f.runId));
      // An exhausted retained-file hold whose source is refused permanently:
      // without the terminal-failure guard the fallback would settle it and
      // continue the task from the last save.
      const exhausted = failSystemRecovery(reserveSystemRecoveryAttempt(createSystemRecovery(f.runId))!,
        new SystemRecoveryFailure("source_binding_invalid", "service_required"));
      const evidence = { ...(await action(f.actionId)).evidence, runId: f.runId,
        automaticRecovery: { policy: "preserve_without_replay_v1", replay: "blocked", runId: f.runId },
        systemRecovery: exhausted };
      await db.update(issueRecoveryActions).set({ evidence }).where(eq(issueRecoveryActions.id, f.actionId));

      const result = await continueFromLastSavedWorkspace({ ...f.input,
        ownership: { token: randomUUID(), assertHeld: async () => {} } });

      expect(result).toEqual({ kind: "ineligible", reason: "source_run_terminal_failure" });
      const held = await action(f.actionId);
      expect(held.status).toBe("active");
      expect(held.resolvedAt).toBeNull();
      expect(held.evidence).toEqual(evidence);
      const [issue] = await db.select().from(issues).where(eq(issues.id, f.issueId));
      expect(issue!.status).toBe("blocked");
      const runs = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.companyId));
      expect(runs).toHaveLength(1);
    },
  );
});
