import { afterEach, describe, expect, it, vi } from "vitest";
import * as runnerRuntime from "../../vendor/paperclip-runner/index.js";
import { logger } from "../../middleware/logger.js";
import { probePluginRunnerEnvironment } from "./plugin-runner-probe.js";
import { assertHarnessTestPassed } from "../agent-harness-verification.js";
import { lifecycleFailureCode, lifecycleVerificationNeedsRetry } from "../../modules/agent-lifecycle/application/failure.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("plugin Runner probe provider failure diagnostics", () => {
  const baseContext = (config: Record<string, unknown>) => ({
    companyId: "fixture-company",
    adapterType: "paperclip_runner",
    config,
    executionTarget: {
      kind: "remote",
      transport: "sandbox",
      remoteCwd: ".",
      leaseId: "probe-lease-1",
      runnerTaskProbe: { runId: "probe-run-1", sessionId: "probe-session-1" },
      runnerTask: async () => ({
        kind: "description",
        launchPreparationVersion: 1,
        projectAuthCheckVersion: 1,
        taskId: "probe-task",
        runner: { version: "fixture", digest: `sha256:${"a".repeat(64)}` },
      }),
    },
  }) as Parameters<typeof probePluginRunnerEnvironment>[0];

  it("logs sanitized providerFailure fields with logger.warn and returns safe check detail", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never);
    const providerFailure = {
      schema: "paperclip.provider-failure.v1" as const,
      provider: "anthropic",
      phase: "turn" as const,
      category: "permission" as const,
      httpStatus: 403,
      providerCode: "permission_denied",
      retryability: "requires_action" as const,
      message: "private org error at https://internal.example token=sk-ant-secret12345678",
    };
    vi.spyOn(runnerRuntime, "probeNativeRunnerEnvironment").mockRejectedValue(
      Object.assign(new Error(providerFailure.message), { providerFailure }),
    );

    const result = await probePluginRunnerEnvironment(
      baseContext({ provider: "acpx", acpxAgent: "claude", model: "claude-sonnet-4-6" }),
    );

    expect(result).toMatchObject({
      status: "fail",
      checks: [{
        code: "runner_hello_probe_permission",
        level: "error",
        detail: "category=permission, httpStatus=403, providerCode=permission_denied, model=claude-sonnet-4-6",
      }],
    });
    expect(JSON.stringify(result)).not.toMatch(/internal\.example|sk-ant-secret12345678|private org error/);

    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      {
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        category: "permission",
        httpStatus: 403,
        providerCode: "permission_denied",
        environmentLeaseId: "probe-lease-1",
        probeRunId: "probe-run-1",
      },
      expect.any(String),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/internal\.example|sk-ant-secret12345678|private org error/);

    let thrown: unknown;
    try {
      assertHarnessTestPassed(result);
    } catch (error) {
      thrown = error;
    }
    expect(lifecycleFailureCode(thrown)).toBe("harness_permission_denied");
    expect(lifecycleVerificationNeedsRetry({ stage: "host", phase: "verifying" }, thrown)).toBe(true);
  });

  it("maps transient rate_limit and overloaded failures to retryable lifecycle codes", async () => {
    vi.spyOn(logger, "warn").mockImplementation(() => undefined as never);
    for (const [category, httpStatus, expectedCode] of [
      ["rate_limit", 429, "harness_rate_limited"],
      ["overloaded", 529, "harness_provider_overloaded"],
    ] as const) {
      vi.spyOn(runnerRuntime, "probeNativeRunnerEnvironment").mockRejectedValueOnce(
        Object.assign(new Error("transient provider error"), {
          providerFailure: {
            schema: "paperclip.provider-failure.v1",
            provider: "anthropic",
            phase: "turn",
            category,
            httpStatus,
            retryability: "transient",
            message: "transient provider error",
          },
        }),
      );
      const result = await probePluginRunnerEnvironment(
        baseContext({ provider: "acpx", acpxAgent: "claude", model: "claude-sonnet-4-6" }),
      );
      let thrown: unknown;
      try {
        assertHarnessTestPassed(result);
      } catch (error) {
        thrown = error;
      }
      expect(lifecycleFailureCode(thrown)).toBe(expectedCode);
      expect(lifecycleVerificationNeedsRetry({ stage: "host", phase: "verifying" }, thrown)).toBe(false);
    }
  });
});
