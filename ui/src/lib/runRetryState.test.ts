import { describe, expect, it } from "vitest";
import { describeRunRetryState, formatRetryReason } from "./runRetryState";

describe("runRetryState", () => {
  it("formats internal retry reasons for operators", () => {
    expect(formatRetryReason("transient_failure")).toBe("Transient failure");
    expect(formatRetryReason("native_provider_overloaded")).toBe("Model at capacity");
    expect(formatRetryReason("provider_limit_wait")).toBe("Waiting for provider usage to reset");
    expect(formatRetryReason("ai_connection_pool_wait")).toBe("Waiting for pool usage to recover");
    expect(formatRetryReason("issue_continuation_needed")).toBe("Continuation needed");
    expect(formatRetryReason("max_turns_continuation")).toBe("Max-turn continuation");
    expect(formatRetryReason("interrupted_preparation")).toBe("Interrupted setup");
    expect(formatRetryReason("server_restart")).toBe("Server update");
    expect(formatRetryReason("storage_unavailable_wait")).toBe("Waiting for storage");
    expect(formatRetryReason("ai_connection_busy")).toBe("Waiting for AI connection");
    expect(formatRetryReason("agent_directory_wait")).toBe("Waiting for agent files");
    expect(formatRetryReason("workspace_busy")).toBe("Waiting for workspace");
    expect(formatRetryReason("runtime_update_wait")).toBe("Waiting for computer update");
    expect(formatRetryReason("runtime_capacity_wait")).toBe("Waiting for free capacity");
    expect(formatRetryReason("runner_revision_wait")).toBe("Waiting for Runner update");
    expect(formatRetryReason("environment_provider_wait")).toBe("Waiting for sandbox provider");
    expect(formatRetryReason("interaction_continuation_infra_retry")).toBe("Temporary interruption");
    expect(formatRetryReason("native_safe_replacement")).toBe("Fresh session continuation");
    expect(formatRetryReason("custom_reason")).toBe("custom reason");
  });

  it("distinguishes single-account provider usage limits from pool exhaustion", () => {
    expect(
      describeRunRetryState({
        status: "scheduled_retry",
        retryOfRunId: "run-limit",
        scheduledRetryAttempt: 1,
        scheduledRetryReason: "provider_limit_wait",
        scheduledRetryAt: "2026-04-18T20:15:00.000Z",
      }),
    ).toMatchObject({
      kind: "scheduled",
      badgeLabel: "Provider usage limit",
      detail: "Attempt 1 · Waiting for provider usage to reset",
    });

    expect(
      describeRunRetryState({
        status: "scheduled_retry",
        retryOfRunId: "run-legacy-limit",
        scheduledRetryAttempt: 1,
        scheduledRetryReason: "ai_connection_pool_wait",
        scheduledRetryAt: "2026-04-18T20:15:00.000Z",
        contextSnapshot: { wakeReason: "provider_limit_retry" },
      }),
    ).toMatchObject({
      kind: "scheduled",
      badgeLabel: "Provider usage limit",
      detail: "Attempt 1 · Waiting for provider usage to reset",
    });

    expect(
      describeRunRetryState({
        status: "scheduled_retry",
        retryOfRunId: "run-pool",
        scheduledRetryAttempt: 1,
        scheduledRetryReason: "ai_connection_pool_wait",
        scheduledRetryAt: "2026-04-18T20:15:00.000Z",
      }),
    ).toMatchObject({
      kind: "scheduled",
      badgeLabel: "Pool exhausted",
      detail: "Attempt 1 · Waiting for pool usage to recover",
    });
  });

  it("describes scheduled retries", () => {
    expect(
      describeRunRetryState({
        status: "scheduled_retry",
        retryOfRunId: "run-1",
        scheduledRetryAttempt: 2,
        scheduledRetryReason: "transient_failure",
        scheduledRetryAt: "2026-04-18T20:15:00.000Z",
      }),
    ).toMatchObject({
      kind: "scheduled",
      badgeLabel: "Retry scheduled",
      detail: "Attempt 2 · Transient failure",
    });
  });

  it("describes max-turn continuation retries distinctly", () => {
    expect(
      describeRunRetryState({
        status: "scheduled_retry",
        retryOfRunId: "run-max-turns",
        scheduledRetryAttempt: 1,
        scheduledRetryReason: "max_turns_continuation",
        scheduledRetryAt: "2026-04-18T20:15:00.000Z",
      }),
    ).toMatchObject({
      kind: "scheduled",
      badgeLabel: "Continuation scheduled",
      detail: "Attempt 1 · Max-turn continuation",
    });
  });

  it("describes exhausted retries", () => {
    expect(
      describeRunRetryState({
        status: "failed",
        retryOfRunId: "run-1",
        scheduledRetryAttempt: 4,
        scheduledRetryReason: "transient_failure",
        retryExhaustedReason: "Bounded retry exhausted after 4 scheduled attempts; no further automatic retry will be queued",
      }),
    ).toMatchObject({
      kind: "exhausted",
      badgeLabel: "Retry exhausted",
      detail: "Attempt 4 · Transient failure · Automatic retries exhausted",
      secondary: "Bounded retry exhausted after 4 scheduled attempts; no further automatic retry will be queued Manual intervention required.",
    });
  });
});
