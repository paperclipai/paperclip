import { describe, expect, it } from "vitest";
import { canContinueWithoutAgent, continueWithoutAgentPath } from "./onboarding-continue-without-agent";

describe("continuing onboarding without a first agent", () => {
  const ready = { step: 3, createdCompanyId: "company-1", createdAgentId: null, loading: false };

  it("offers the skip on the naming step once a company exists", () => {
    expect(canContinueWithoutAgent(ready)).toBe(true);
  });

  it("does not offer the skip before a company exists", () => {
    expect(canContinueWithoutAgent({ ...ready, step: 1, createdCompanyId: null })).toBe(false);
    expect(canContinueWithoutAgent({ ...ready, createdCompanyId: null })).toBe(false);
  });

  it("does not offer the skip once an agent is hired or while work is running", () => {
    expect(canContinueWithoutAgent({ ...ready, createdAgentId: "agent-1" })).toBe(false);
    expect(canContinueWithoutAgent({ ...ready, loading: true })).toBe(false);
  });

  it("offers the skip only on the naming step", () => {
    for (const step of [1, 2, 4, 5]) expect(canContinueWithoutAgent({ ...ready, step })).toBe(false);
  });

  it("lands on the company's dashboard", () => {
    expect(continueWithoutAgentPath("ARC")).toBe("/ARC/dashboard");
    expect(continueWithoutAgentPath(null)).toBe("/dashboard");
    expect(continueWithoutAgentPath(undefined)).toBe("/dashboard");
  });
});
