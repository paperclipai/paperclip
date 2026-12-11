import { describe, expect, it } from "vitest";
import { slackActivityDiagnostic } from "../lib/staff-slack-activity.js";

const canary = "synthetic-private-provider-canary";
describe("Slack activity diagnostic text", () => {
  it.each(["delivery", "publication"] as const)("does not copy provider text for %s", kind => {
    const result = slackActivityDiagnostic(kind, JSON.stringify({ unknown: canary, message: canary }));
    expect(JSON.stringify(result)).not.toContain(canary);
    expect(result.summary).toBe(`Slack message ${kind}`);
    expect(result.detail).toBe("Connector reported an error; protected details omitted");
  });
  it.each(["missing_scope", "not_in_channel", "channel_not_found", "invalid_auth", "token_revoked", "account_inactive", "ratelimited", "restricted_action", "is_archived"])("retains only the known error code %s", code => {
    expect(slackActivityDiagnostic("delivery", `${canary}: ${code}; ${canary}`).detail).toBe(`Slack error: ${code}`);
  });
  it("requires a whole error code, not a substring in arbitrary text", () => {
    expect(slackActivityDiagnostic("delivery", "private_invalid_auth_value").detail).not.toContain("Slack error:");
  });
  it.each([null, undefined, ""])("keeps an absent error absent: %s", detail => {
    expect(slackActivityDiagnostic("publication", detail).detail).toBeNull();
  });
});
