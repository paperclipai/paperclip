import { describe, expect, it } from "vitest";
import { projectTaskInterruption } from "../task-interruption-presentation.js";
import { buildConfigurationIncompleteRecoveryNoticeSeed } from "./stranded-notice.js";

describe("task recovery after a company secret is deleted", () => {
  it("identifies an adapter setting and acknowledges other missing bindings", () => {
    const notice = buildConfigurationIncompleteRecoveryNoticeSeed({
      reason: "secret_binding_missing",
      missingBindings: [
        { bindingType: "secret_ref", consumerType: "agent", configPath: "apiKey", envKey: "apiKey", secretName: null },
        { bindingType: "user_secret_ref", consumerType: "project", configPath: "env.OTHER_KEY", envKey: "OTHER_KEY" },
        { bindingType: "secret_ref", consumerType: "agent", envKey: "invalid key" },
      ],
    });
    expect(notice.body).toContain("apiKey (agent adapter configuration)");
    expect(notice.nextAction).toContain("Fix the other missing bindings");
  });

  it("names the affected variable and tells the operator to remove or replace its binding", () => {
    const secretId = "192e298c-1347-4baf-8300-93da5c164d5f";
    const configurationIncomplete = {
      reason: "secret_binding_missing",
      missingBindings: [{
        bindingType: "secret_ref",
        consumerType: "agent",
        consumerId: "synthetic-agent",
        configPath: "env.BILLING_API_TOKEN",
        envKey: "BILLING_API_TOKEN",
        secretId,
        secretName: null,
      }],
    };
    const notice = buildConfigurationIncompleteRecoveryNoticeSeed(configurationIncomplete);

    const operatorMessage = [notice.body, notice.nextAction].join(" ");
    expect(operatorMessage).toContain("BILLING_API_TOKEN");
    expect(operatorMessage).toMatch(/remove/i);
    expect(operatorMessage).toMatch(/replace/i);
    expect(operatorMessage).toMatch(/retry/i);
    expect(operatorMessage).not.toContain(secretId);

    const task = { id: "task", companyId: "company", status: "blocked", assigneeAgentId: "synthetic-agent", projectId: null };
    const run = { id: "run", agentId: "synthetic-agent", status: "failed", scheduledRetryAt: null, livenessState: "blocked",
      errorCode: "configuration_incomplete", resultJson: { configurationIncomplete } };
    expect(projectTaskInterruption(task, { run, paused: false, approval: false })).toMatchObject({
      state: "failed",
      canRetry: true,
      runtimeSecretFailure: { body: notice.body, nextAction: notice.nextAction },
    });
  });
});
