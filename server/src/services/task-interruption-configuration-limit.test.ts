import { describe, expect, it } from "vitest";
import { projectTaskInterruption } from "./task-interruption-presentation.js";
import {
  NATIVE_RUN_CONFIGURATION_LIMIT_SQL_PATTERN,
  isNativeRunPayloadTooLarge,
} from "./native-runtime/native-run-payload-too-large.js";

const issue = {
  id: "task",
  companyId: "11111111-1111-4111-8111-111111111111",
  status: "blocked",
  assigneeAgentId: "agent",
  projectId: "22222222-2222-4222-8222-222222222222",
};
const baseRun = {
  id: "run",
  agentId: "agent",
  status: "failed",
  scheduledRetryAt: null,
  errorCode: "native_run_payload_too_large",
  error: null as string | null,
  livenessState: null,
  resultJson: null,
};
const agent = { status: "idle", pauseReason: null };

describe("configuration and skill limit failure presentation", () => {
  it.each([
    {
      name: "AgentCore skill-source cap",
      error: "PRP command run.prepare failed (runId=run-secret-123 /Users/alice/skills): AgentCore context exceeds the Harness skill-source limit",
      expectedSubstring: "AWS AgentCore",
      manageSkills: true,
    },
    {
      name: "Codex launch argument cap",
      error: "PRP command run.prepare failed at /tmp/bundle-abc: Codex arguments exceed the bounded launch contract",
      expectedSubstring: "Codex",
      manageSkills: true,
    },
    {
      name: "Cursor Cloud binary skill asset",
      error: "Cursor Cloud asset is binary or exceeds its inline bound (skillId=sk_999)",
      expectedSubstring: "binary file",
      manageSkills: true,
    },
    {
      name: "ACPX 1 MiB sidecar frame limit",
      error: "ACPX sidecar request exceeds the frame limit\n    at Object.send (/app/runner.js:42:1)",
      expectedSubstring: "1 MiB",
      manageSkills: true,
    },
    {
      name: "Codex instructions 1 MiB limit",
      error: "Codex instructions exceed the 1 MiB limit",
      expectedSubstring: "instructions",
      manageSkills: false,
    },
    {
      name: "OS launch E2BIG",
      error: 'Failed to start command "claude" in "/Users/alice/private": spawn claude E2BIG',
      expectedSubstring: "E2BIG",
      manageSkills: true,
    },
    {
      name: "generic payload too large with no raw detail",
      error: null,
      expectedSubstring: "too large to start",
      manageSkills: true,
    },
  ])("exposes plain-language guidance without raw IDs or stack traces for $name", ({ error, expectedSubstring, manageSkills }) => {
    const failedRun = {
      ...baseRun,
      error,
    };
    const presentation = projectTaskInterruption(issue, {
      run: failedRun,
      agent,
      paused: false,
      approval: false,
    });
    expect(presentation).toMatchObject({
      responsibility: "system",
      state: "failed",
      canRetry: true,
      configurationLimitFailure: {
        manageSkills,
      },
    });
    expect(presentation?.configurationLimitFailure?.message).toContain(expectedSubstring);
    expect(presentation?.configurationLimitFailure?.message).not.toMatch(/run-secret-123|\/Users\/alice|\/tmp\/bundle-abc|sk_999|at Object\.send|PRP command/);
  });

  it("keeps the SQL historical regex aligned with isNativeRunPayloadTooLarge", () => {
    const sqlRegex = new RegExp(NATIVE_RUN_CONFIGURATION_LIMIT_SQL_PATTERN, "i");
    for (const sample of [
      "AgentCore context exceeds the Harness skill-source limit",
      "Codex arguments exceed the bounded launch contract",
      "ACPX sidecar request exceeds the frame limit",
      "Cursor Cloud asset is binary or exceeds its inline bound",
      "runtime context bundle exceeds its bound",
      "runner_skill_file_size_limit",
      "spawn claude E2BIG",
      'Failed to start command "codex" in "/work": spawn codex E2BIG',
      "E2BIG: argument list too long, spawn",
    ]) {
      expect(isNativeRunPayloadTooLarge(sample)).toBe(true);
      expect(sqlRegex.test(sample)).toBe(true);
    }
    expect(sqlRegex.test("provider_process_exited")).toBe(false);
    expect(sqlRegex.test("harness stdout frame exceeded 4194304 bytes")).toBe(false);
  });
});
