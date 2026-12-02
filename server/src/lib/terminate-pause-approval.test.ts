import { describe, expect, it, beforeEach } from "vitest";
import { validateReturnPlan, hasApprovalMarker, isExemptActor, RETURN_PLAN_FIELDS } from "./terminate-pause-approval.js";
import { RETURN_PLAN_REQUIRED_FIELDS, EXEMPT_AGENT_IDS, APPROVAL_MARKER } from "./terminate-pause-approval-config.js";
import type { Request } from "express";

describe("validateReturnPlan", () => {
  it("accepts an object with all required fields", () => {
    const plan = { why: "bug", replacement: "agent-b", when: "tomorrow", how: "recreate" };
    expect(validateReturnPlan(plan)).toBeNull();
  });

  it("rejects an object missing a required field", () => {
    const plan = { why: "bug", replacement: "agent-b" };
    const err = validateReturnPlan(plan);
    expect(err).toContain("when");
    expect(err).toContain("how");
  });

  it("rejects an empty object", () => {
    expect(validateReturnPlan({})).toMatch(/missing/);
  });

  it("rejects non-object values", () => {
    expect(validateReturnPlan(null)).toMatch(/object/);
    expect(validateReturnPlan(undefined)).toMatch(/object/);
    expect(validateReturnPlan("string")).toMatch(/object/);
    expect(validateReturnPlan(42)).toMatch(/object/);
  });

  it("rejects fields with empty strings", () => {
    const plan = { why: "", replacement: "x", when: "y", how: "z" };
    expect(validateReturnPlan(plan)).toContain("why");
  });

  it("rejects fields with whitespace-only strings", () => {
    const plan = { why: "   ", replacement: "x", when: "y", how: "z" };
    expect(validateReturnPlan(plan)).toContain("why");
  });

  it("includes all field names in error message", () => {
    const plan = { wrong: "value" };
    const err = validateReturnPlan(plan);
    for (const field of RETURN_PLAN_FIELDS) {
      expect(err).toContain(field);
    }
  });
});

describe("hasApprovalMarker", () => {
  it("matches APPROVED case-insensitively", () => {
    expect(hasApprovalMarker("APPROVED")).toBe(true);
    expect(hasApprovalMarker("approved")).toBe(true);
    expect(hasApprovalMarker("Approved")).toBe(true);
    expect(hasApprovalMarker("i APPROVE this, APPROVED")).toBe(true);
  });

  it("returns false when not present", () => {
    expect(hasApprovalMarker("denied")).toBe(false);
    expect(hasApprovalMarker("pending review")).toBe(false);
    expect(hasApprovalMarker("")).toBe(false);
  });

  it("matches APPROVED as substring within longer text", () => {
    expect(hasApprovalMarker("the manager said APPROVED on the issue")).toBe(true);
  });
});

describe("isExemptActor", () => {
  function makeMockRequest(actorType: string, agentId?: string): Request {
    return {
      actor: {
        type: actorType as "board" | "agent" | "none",
        userId: actorType === "board" ? "user-1" : null,
        agentId: agentId ?? null,
        companyId: null,
        companyIds: [],
        source: "local_implicit",
        memberships: [],
        isInstanceAdmin: false,
        runId: null,
        keyId: null,
        onBehalfOfUserId: null,
        onBehalfOfMemberships: [],
      },
    } as unknown as Request;
  }

  it("allows board actors through", () => {
    expect(isExemptActor(makeMockRequest("board"))).toBe(true);
  });

  it("blocks agent actors by default", () => {
    expect(isExemptActor(makeMockRequest("agent", "agent-1"))).toBe(false);
  });

  it("blocks requests with no actor type", () => {
    expect(isExemptActor(makeMockRequest("none"))).toBe(false);
  });
});

describe("config: RETURN_PLAN_REQUIRED_FIELDS", () => {
  it("matches RETURN_PLAN_FIELDS from validation module", () => {
    expect(RETURN_PLAN_REQUIRED_FIELDS).toEqual(["why", "replacement", "when", "how"]);
    expect(RETURN_PLAN_FIELDS).toEqual(RETURN_PLAN_REQUIRED_FIELDS);
  });
});

describe("config: EXEMPT_AGENT_IDS", () => {
  it("is an empty array by default", () => {
    expect(EXEMPT_AGENT_IDS).toEqual([]);
  });
});

describe("config: APPROVAL_MARKER", () => {
  it("equals APPROVED", () => {
    expect(APPROVAL_MARKER).toEqual("APPROVED");
  });
});
