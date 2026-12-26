import { describe, expect, it } from "vitest";
import { updateMemberPermissionsSchema } from "@paperclipai/shared";
import { redactRunFailureSecretValues } from "../services/run-failure-diagnostics.js";

describe("run-failure redaction and permission grant bounds", () => {
  it("redacts thousands of distinct secrets without throwing a RegExp compilation error", () => {
    const secrets = Array.from({ length: 2500 }, (_, i) => `sk_live_${String(i).padStart(6, "0")}_${"x".repeat(48)}`);
    const input = {
      errorMessage: `leak ${secrets[0]} and ${secrets[2499]}`,
    };
    const redacted = redactRunFailureSecretValues(input, secrets);
    expect(redacted.errorMessage).not.toContain(secrets[0]!);
    expect(redacted.errorMessage).not.toContain(secrets[2499]!);
    expect(redacted.errorMessage).toContain("***REDACTED***");
  });

  it("redacts overlapping long (>4096-char) and short secrets completely without partial exposure", () => {
    const innerSecret = "sk_inner_token_987654321";
    const longPrefix = `LONG_PREFIX_${"p".repeat(2200)}_`;
    const longSuffix = `_${"s".repeat(2200)}_LONG_SUFFIX`;
    const longSecret = `${longPrefix}${innerSecret}${longSuffix}`;
    const redacted = redactRunFailureSecretValues(
      { errorMessage: `before ${longSecret} after ${innerSecret} end` },
      [longSecret, innerSecret],
    );
    expect(redacted.errorMessage).toBe("before ***REDACTED*** after ***REDACTED*** end");
  });

  it("caps updateMemberPermissionsSchema.grants array length", () => {
    const hugeGrants = Array.from({ length: 500 }, () => ({
      permissionKey: "agents:create",
    }));
    const parsed = updateMemberPermissionsSchema.safeParse({ grants: hugeGrants });
    expect(parsed.success).toBe(false);
  });
});
