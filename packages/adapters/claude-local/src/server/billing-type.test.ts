import { describe, expect, it } from "vitest";
import { resolveClaudeBillingType } from "./execute.js";

describe("resolveClaudeBillingType", () => {
  it("classifies ANTHROPIC_API_KEY as api", () => {
    expect(resolveClaudeBillingType({ ANTHROPIC_API_KEY: "sk-ant-test" })).toBe("api");
  });

  it("classifies Workload Identity Federation env vars as api", () => {
    expect(
      resolveClaudeBillingType({
        ANTHROPIC_FEDERATION_RULE_ID: "rule-123",
        ANTHROPIC_ORGANIZATION_ID: "org-456",
        ANTHROPIC_IDENTITY_TOKEN_FILE: "/var/run/secrets/token",
      }),
    ).toBe("api");
  });

  it("requires both federation rule id and organization id for Workload Identity Federation", () => {
    expect(resolveClaudeBillingType({ ANTHROPIC_FEDERATION_RULE_ID: "rule-123" })).toBe("subscription");
    expect(resolveClaudeBillingType({ ANTHROPIC_ORGANIZATION_ID: "org-456" })).toBe("subscription");
    expect(
      resolveClaudeBillingType({
        ANTHROPIC_FEDERATION_RULE_ID: "rule-123",
        ANTHROPIC_ORGANIZATION_ID: "   ",
      }),
    ).toBe("subscription");
  });

  it("classifies ANTHROPIC_AUTH_TOKEN as api", () => {
    expect(resolveClaudeBillingType({ ANTHROPIC_AUTH_TOKEN: "tok-test" })).toBe("api");
  });

  it("classifies Bedrock auth as metered_api even when API env vars are present", () => {
    expect(
      resolveClaudeBillingType({
        CLAUDE_CODE_USE_BEDROCK: "1",
        ANTHROPIC_FEDERATION_RULE_ID: "rule-123",
        ANTHROPIC_ORGANIZATION_ID: "org-456",
      }),
    ).toBe("metered_api");
  });

  it("falls back to subscription when no API or Bedrock credentials are set", () => {
    expect(resolveClaudeBillingType({})).toBe("subscription");
    expect(resolveClaudeBillingType({ ANTHROPIC_API_KEY: "  ", ANTHROPIC_AUTH_TOKEN: "" })).toBe("subscription");
  });
});
