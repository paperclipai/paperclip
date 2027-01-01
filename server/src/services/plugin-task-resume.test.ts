import { describe, expect, it } from "vitest";
import {
  classifyPluginTaskResumeRefusal,
  pluginTaskResumeRefused,
  type PluginTaskResumeRefusal,
} from "./plugin-task-resume.js";
import { hasPortableTaskOwnershipUnverifiedError } from "./plugin-task-ownership.js";

describe("classifyPluginTaskResumeRefusal", () => {
  const expectedByReason: Record<PluginTaskResumeRefusal, "permanent" | "transient"> = {
    predecessor_candidate_missing: "permanent",
    predecessor_candidate_missing_prior_run_is_next: "permanent",
    predecessor_candidate_missing_no_prior_lease: "permanent",
    predecessor_candidate_missing_identity_mismatch: "permanent",
    predecessor_candidate_missing_portable_successor: "permanent",
    predecessor_candidate_missing_session_not_retained: "permanent",
    predecessor_candidate_missing_resumed_by_successor: "permanent",
    predecessor_candidate_ambiguous: "permanent",
    predecessor_task_missing: "permanent",
    identity_mismatch: "permanent",
    provider_mismatch: "permanent",
    scope_mismatch: "permanent",
    resume_task_mismatch: "permanent",
    next_task_missing: "permanent",
    same_provider_task: "permanent",
    predecessor_run_active: "transient",
    predecessor_not_stopped: "transient",
    checkpoint_status_unconfirmed: "transient",
    next_lease_inactive: "transient",
    next_run_not_running: "transient",
    next_lease_missing: "transient",
  };

  it("classifies every PluginTaskResumeRefusal across direct, cause, and AggregateError shapes", () => {
    for (const [reason, expected] of Object.entries(expectedByReason) as Array<[PluginTaskResumeRefusal, "permanent" | "transient"]>) {
      const direct = pluginTaskResumeRefused(reason);
      const wrappedMessage = new Error(`native_session_recovery_failed: Error: ${direct.message}`);
      const wrappedCause = new Error("Plugin Runner checkpoint read failed", { cause: direct });
      const aggregate = new AggregateError([direct], "resume failed");

      expect(classifyPluginTaskResumeRefusal(direct), reason).toBe(expected);
      expect(classifyPluginTaskResumeRefusal(wrappedMessage), reason).toBe(expected);
      expect(classifyPluginTaskResumeRefusal(wrappedCause), reason).toBe(expected);
      expect(classifyPluginTaskResumeRefusal(aggregate), reason).toBe(expected);
    }
  });

  it("returns null for unreasoned or unrelated errors", () => {
    expect(classifyPluginTaskResumeRefusal(new Error("Plugin Runner retained session is not authorized"))).toBeNull();
    expect(classifyPluginTaskResumeRefusal(new Error("unrelated error"))).toBeNull();
    expect(classifyPluginTaskResumeRefusal(null)).toBeNull();
  });
});

describe("hasPortableTaskOwnershipUnverifiedError", () => {
  it("matches direct, reasoned, cause-wrapped, and AggregateError refusals", () => {
    expect(hasPortableTaskOwnershipUnverifiedError(new Error("native_portable_task_ownership_unverified"))).toBe(true);
    expect(hasPortableTaskOwnershipUnverifiedError(
      new Error("native_portable_task_ownership_unverified (reason: portable_claim_missing)"),
    )).toBe(true);
    expect(hasPortableTaskOwnershipUnverifiedError(
      new Error("reattach failed", { cause: new Error("native_portable_task_ownership_unverified (reason: portable_claim_unready)") }),
    )).toBe(true);
    expect(hasPortableTaskOwnershipUnverifiedError(
      new AggregateError([new Error("native_portable_task_ownership_unverified (reason: reused_lease_receipt_missing)")], "agg"),
    )).toBe(true);
    expect(hasPortableTaskOwnershipUnverifiedError(new Error("native_plugin_recovery_lease_mismatch"))).toBe(false);
    expect(hasPortableTaskOwnershipUnverifiedError(null)).toBe(false);
  });
});
