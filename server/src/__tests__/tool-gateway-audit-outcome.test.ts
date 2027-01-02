import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import {
  TOOL_ACTIVITY_EVENT_TYPES,
  normalizedAuditOutcome,
  outcomeCondition,
} from "../routes/tool-gateway.js";

const dialect = new PgDialect();

function compileCondition(outcome: string) {
  const condition = outcomeCondition(outcome);
  expect(condition).not.toBeNull();
  return dialect.sqlToQuery(condition!);
}

describe("tool-gateway audit outcome projection and filtering", () => {
  it("includes policy_decision in TOOL_ACTIVITY_EVENT_TYPES", () => {
    expect(TOOL_ACTIVITY_EVENT_TYPES).toContain("policy_decision");
  });

  it("projects policy_decision rows accurately", () => {
    expect(normalizedAuditOutcome("policy_decision", "denied", "deny")).toBe("blocked");
    expect(normalizedAuditOutcome("policy_decision", "pending", "require_approval")).toBe("asked_first");
    expect(normalizedAuditOutcome("policy_decision", "success", "allow")).toBe("allowed");
    expect(normalizedAuditOutcome("policy_decision", "timeout", "defer_runtime")).toBe("waiting");
  });

  it("projects call_failed with legacy decision deny as failed instead of blocked", () => {
    expect(normalizedAuditOutcome("call_failed", "failure", "deny")).toBe("failed");
    expect(normalizedAuditOutcome("call_failed", "cancelled", "deny")).toBe("failed");
    expect(normalizedAuditOutcome("call_failed", "timeout", "deny")).toBe("failed");
    expect(normalizedAuditOutcome("call_failed", "failure", null)).toBe("failed");
  });

  it("keeps deferred calls as waiting and call_denied as blocked", () => {
    expect(normalizedAuditOutcome("call_failed", "timeout", "defer_runtime")).toBe("waiting");
    expect(normalizedAuditOutcome("call_denied", "denied", "deny")).toBe("blocked");
    expect(normalizedAuditOutcome("approval_requested", "pending", "require_approval")).toBe("asked_first");
    expect(normalizedAuditOutcome("approval_resolved", "success", "allow")).toBe("allowed");
    expect(normalizedAuditOutcome("call_completed", "success", "allow")).toBe("allowed");
  });

  it("excludes call_failed and failure outcomes from the blocked decision branch", () => {
    for (const outcome of ["blocked", "denied"]) {
      const { sql, params } = compileCondition(outcome);
      expect(params).toContain("call_denied");
      expect(params).toContain("denied");
      expect(params).toContain("deny");
      expect(params).toContain("call_failed");
      expect(params).toContain("failure");
      expect(params).toContain("timeout");
      expect(params).toContain("cancelled");
      expect(sql).toMatch(/"tool_call_events"\."event_type"\s*(<>|!=|is distinct from)/i);
    }
  });

  it("includes policy_decision require_approval in asked_first and approval filters", () => {
    for (const outcome of ["asked_first", "approval"]) {
      const { sql, params } = compileCondition(outcome);
      expect(params).toContain("approval_requested");
      expect(params).toContain("policy_decision");
      expect(params).toContain("require_approval");
      expect(sql).toMatch(/"tool_call_events"\."decision"/);
    }
  });

  it("excludes policy_decision allow rows from the allowed decision branch", () => {
    const { sql, params } = compileCondition("allowed");
    expect(params).toContain("call_completed");
    expect(params).toContain("approval_resolved");
    expect(params).toContain("allow");
    expect(params).toContain("policy_decision");
    expect(sql).toMatch(/"tool_call_events"\."event_type"\s*(<>|!=|is distinct from)/i);
  });

  it("keeps failed and waiting filters intact", () => {
    const failed = compileCondition("failed");
    expect(failed.params).toContain("call_failed");
    expect(failed.params).toContain("failure");
    expect(failed.sql).toMatch(/is distinct from 'defer_runtime'/i);

    const waiting = compileCondition("waiting");
    expect(waiting.params).toContain("defer_runtime");
  });
});
