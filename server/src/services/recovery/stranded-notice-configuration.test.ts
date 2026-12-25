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

  it("names the setting for an unavailable company secret", () => {
    const notice = buildConfigurationIncompleteRecoveryNoticeSeed({ reason: "secret_binding_missing", missingBindings: [{
      bindingType: "secret_ref", consumerType: "project", configPath: "env.REPORTING_API_KEY", envKey: "REPORTING_API_KEY",
      secretId: "private-secret-identity", secretName: "private-secret-name",
    }] });
    expect(notice.body).toContain("REPORTING_API_KEY (project environment variables)");
    expect(notice.nextAction).toMatch(/replace/i);
    expect(JSON.stringify(notice)).not.toMatch(/private-secret/);
  });

  it.each([
    { errorCode: "user_secret_missing", explanation: /responsible user.*value/i, repair: /Secrets → My secrets/ },
    { errorCode: "secret_inactive", explanation: /responsible user.*value/i, repair: /Secrets → My secrets/ },
    { errorCode: "responsible_user_missing", explanation: /no responsible user/i, repair: /set the task's responsible user/i },
    { errorCode: "user_secret_definition_missing", explanation: /definition.*unavailable/i, repair: /restore or activate.*definition/i },
    { errorCode: "user_secret_definition_inactive", explanation: /definition.*unavailable/i, repair: /restore or activate.*definition/i },
    { errorCode: "binding_missing", explanation: /not declared/i, repair: /repair.*declaration/i },
    { errorCode: undefined, explanation: /could not be resolved/i, repair: /run details/i },
    { errorCode: "unknown_private_error", explanation: /could not be resolved/i, repair: /run details/i },
  ])("gives the matching personal-secret repair for $errorCode", ({ errorCode, explanation, repair }) => {
    const notice = buildConfigurationIncompleteRecoveryNoticeSeed({ reason: "secret_binding_missing", missingBindings: [{
      bindingType: "user_secret_ref", consumerType: "project", configPath: "env.REPORTING_API_KEY", envKey: "REPORTING_API_KEY",
      errorCode, secretId: "private-secret-identity", userSecretDefinitionKey: "private-definition-key",
      responsibleUserId: "private-user-identity",
    }] });
    expect(notice.body).toContain("REPORTING_API_KEY (project environment variables)");
    expect(notice.body).toMatch(explanation);
    expect(notice.nextAction).toMatch(repair);
    expect(notice.nextAction).not.toMatch(/remove|replace/i);
    expect(JSON.stringify(notice)).not.toMatch(/private-secret|private-definition|private-user|unknown_private_error/);
  });

  it("keeps company-secret repairs separate from personal-value and responsible-user repairs", () => {
    const notice = buildConfigurationIncompleteRecoveryNoticeSeed({ reason: "secret_binding_missing", missingBindings: [
      { bindingType: "secret_ref", consumerType: "agent", envKey: "COMPANY_TOKEN", configPath: "env.COMPANY_TOKEN" },
      { bindingType: "user_secret_ref", consumerType: "project", envKey: "PERSONAL_TOKEN", configPath: "env.PERSONAL_TOKEN", errorCode: "user_secret_missing" },
      { bindingType: "user_secret_ref", consumerType: "routine", envKey: "OWNER_TOKEN", configPath: "env.OWNER_TOKEN", errorCode: "responsible_user_missing" },
    ] });
    const replacement = notice.nextAction.split(". ").filter(sentence => /remove|replace/i.test(sentence)).join(". ");
    expect(replacement).toContain("COMPANY_TOKEN");
    expect(replacement).not.toMatch(/PERSONAL_TOKEN|OWNER_TOKEN/);
    expect(notice.nextAction).toMatch(/My secrets.*PERSONAL_TOKEN/);
    expect(notice.nextAction).toMatch(/responsible user.*OWNER_TOKEN/);
  });
});
