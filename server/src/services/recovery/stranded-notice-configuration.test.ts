import { describe, expect, it } from "vitest";
import { buildConfigurationIncompleteRecoveryNoticeSeed } from "./stranded-notice.js";

describe("configuration recovery notices", () => {
  it("names an unavailable skill without exposing its preparation diagnostics", () => {
    const notice = buildConfigurationIncompleteRecoveryNoticeSeed({
      reason: "skill_unavailable",
      skillKey: "github/example/revision/prepare-project-pr",
      detail: "Cannot read /private/cache with fixture-private-token",
    });
    expect(notice.title).toBe("Skill unavailable");
    expect(notice.body).toContain("/prepare-project-pr");
    expect(notice.nextAction).toMatch(/skill/i);
    expect(JSON.stringify(notice)).not.toMatch(/secret|\/private\/cache|fixture-private-token/);
  });

  it.each([undefined, "github/example/<img src=x>", "github/example/bad\nname", "x".repeat(200)])(
    "does not echo an invalid skill key: %j", skillKey => {
      const notice = buildConfigurationIncompleteRecoveryNoticeSeed({ reason: "skill_unavailable", skillKey });
      expect(notice.title).toBe("Skill unavailable");
      expect(notice.body).not.toMatch(/secret|<img|bad\nname|x{100}/);
    },
  );

  it.each([undefined, null, { reason: "future_configuration_reason", detail: "private diagnostic" }])(
    "uses a neutral fallback for an unrecognized configuration failure: %j", configuration => {
      const notice = buildConfigurationIncompleteRecoveryNoticeSeed(configuration);
      expect(JSON.stringify(notice)).not.toMatch(/secret|private diagnostic/);
      expect(notice.nextAction).toMatch(/run details/i);
    },
  );

  it.each(["secret_ref", "user_secret_ref"])("names the setting for an unavailable %s", bindingType => {
    const notice = buildConfigurationIncompleteRecoveryNoticeSeed({ reason: "secret_binding_missing", missingBindings: [{
      bindingType, consumerType: "project", configPath: "env.REPORTING_API_KEY", envKey: "REPORTING_API_KEY",
      secretId: "private-secret-identity", secretName: "private-secret-name",
    }] });
    expect(notice.body).toContain("REPORTING_API_KEY (project environment variables)");
    expect(notice.nextAction).toMatch(/replace/i);
    expect(JSON.stringify(notice)).not.toMatch(/private-secret/);
  });
});
