import { aiConnectionConfigurationFailure, aiConnectionCredentialNotSharedFailure } from "../../../services/ai-connection-configuration-failure.js";
import { unprocessable } from "../../../errors.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { createLifecycleWorker } from "../application/worker.js";
import type { LifecycleAgent, LifecycleStore, LifecycleDriver } from "../application/ports.js";
import { startAgentLifecycle } from "../index.js";
import { createAgentLifecycleEffects } from "../../../services/agent-lifecycle.js";
import { logger } from "../../../middleware/logger.js";
import { lifecycleFailureMessage, lifecycleVerificationNeedsRetry } from "../application/failure.js";

const agent: LifecycleAgent = { id: "agent", companyId: "company", lifecycleState: "verifying", lifecycleVersion: 3,
  lifecycleRequiredPluginIds: null, lifecycleError: null,
  lifecycleOperation: { id: "operation", hostComplete: false, completedPluginIds: [], attempts: 1 } };
function fixture() {
  const store = { get: vi.fn(), claim: vi.fn().mockResolvedValue(agent), renew: vi.fn().mockResolvedValue(true),
    setRequiredPlugins: vi.fn().mockResolvedValue(true), completeHost: vi.fn().mockResolvedValue(true),
    completePlugin: vi.fn().mockResolvedValue(true), defer: vi.fn().mockResolvedValue(true),
    clearVerificationPauseNotice: vi.fn().mockResolvedValue(true),
    change: vi.fn().mockResolvedValue({ ...agent, lifecycleState: "ready", lifecycleVersion: 4, lifecycleOperation: null }), pending: vi.fn().mockResolvedValue([agent.id]) } satisfies LifecycleStore;
  const driver = { requiredPluginIds: vi.fn().mockResolvedValue(["plugin"]), runHost: vi.fn().mockResolvedValue("complete"),
    runPlugin: vi.fn().mockResolvedValue("complete"), onReady: vi.fn().mockResolvedValue(undefined),
    onVerificationPaused: vi.fn().mockResolvedValue(undefined) } satisfies LifecycleDriver;
  const report = vi.fn();
  return { store, driver, report, worker: createLifecycleWorker(store, driver, report) };
}
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe("lifecycle readiness handoff", () => {
  it("defers event-owned host verification without marking host or readiness complete", async () => {
    const { store, driver, worker } = fixture();
    driver.runHost.mockResolvedValue("waiting");
    await worker.process(agent.id);
    expect(store.defer).toHaveBeenCalledWith(agent, expect.any(String), null, expect.any(Date), { waitForSignal: true });
    expect(store.completeHost).not.toHaveBeenCalled();
    expect(store.change).not.toHaveBeenCalled();
    expect(driver.onReady).not.toHaveBeenCalled();
    await worker.stop();
  });

  it("notifies the scheduler only after host, plugins, and readiness have committed", async () => {
    const { store, driver, worker } = fixture();
    let commit!: (ready: LifecycleAgent) => void;
    store.change.mockReturnValue(new Promise(resolve => { commit = resolve; }));
    driver.onReady.mockImplementation(async ready => {
      expect(store.completeHost).toHaveBeenCalledOnce();
      expect(store.completePlugin).toHaveBeenCalledOnce();
      expect(store.change).toHaveBeenCalledOnce();
      expect(ready).toMatchObject({ lifecycleState: "ready", lifecycleVersion: 4, lifecycleOperation: null });
    });
    const work = worker.process(agent.id);
    await vi.waitFor(() => expect(store.change).toHaveBeenCalledOnce());
    expect(driver.onReady).not.toHaveBeenCalled();
    commit({ ...agent, lifecycleState: "ready", lifecycleVersion: 4, lifecycleOperation: null });
    await work;
    expect(driver.onReady).toHaveBeenCalledOnce();
    await worker.stop();
  });

  it.each(["host", "plugin", "transition", "hold"])("does not dispatch when %s prevents readiness", async stage => {
    const { store, driver, worker } = fixture();
    if (stage === "host") driver.runHost.mockResolvedValue("pending");
    if (stage === "plugin") driver.runPlugin.mockResolvedValue("pending");
    if (stage === "transition") store.change.mockResolvedValue(null);
    if (stage === "hold") store.change.mockResolvedValue({ ...agent, lifecycleState: "paused" });
    await worker.process(agent.id);
    expect(driver.onReady).not.toHaveBeenCalled();
    await worker.stop();
  });

  it("preserves committed readiness after a dispatch failure for the queue sweep to recover", async () => {
    const { store, driver, report, worker } = fixture();
    const error = new Error("queue unavailable");
    driver.onReady.mockRejectedValue(error);
    await worker.process(agent.id);
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ stage: "ready", phase: "ready", version: 4 }), error);
    expect(store.defer).not.toHaveBeenCalled();
    expect(driver.runHost).toHaveBeenCalledOnce();
    expect(store.change).toHaveBeenCalledOnce();
    await worker.stop();
  });

  it("notifies onVerificationPaused only after retryRequired commits", async () => {
    const { store, driver, worker } = fixture();
    const paused: LifecycleAgent = {
      ...agent,
      lifecycleError: "Execution configuration check failed. Authentication failed. Check the agent's AI connection or sign in to its execution tool, then retry. Automatic verification is paused. Update Configuration or choose Retry now.",
      lifecycleOperation: { ...agent.lifecycleOperation!, retryRequired: true, verificationPauseNoticePending: true },
    };
    driver.runHost.mockRejectedValue(Object.assign(new Error("secret token"), { code: "harness_auth_failed" }));
    store.get.mockResolvedValue(paused);
    await worker.process(agent.id);
    expect(store.defer).toHaveBeenCalledWith(agent, expect.any(String), expect.stringContaining("Authentication failed"), expect.any(Date), { retryRequired: true, verificationPauseNoticePending: true });
    expect(driver.onVerificationPaused).toHaveBeenCalledExactlyOnceWith(paused);
    expect(store.clearVerificationPauseNotice).toHaveBeenCalledExactlyOnceWith(paused);
    expect(driver.onReady).not.toHaveBeenCalled();
    await worker.stop();
  });

  it("does not notify onVerificationPaused on transient retries or when a concurrent repair cleared retryRequired", async () => {
    const transient = fixture();
    transient.driver.runHost.mockRejectedValue(Object.assign(new Error("timed out"), { code: "harness_probe_timed_out" }));
    await transient.worker.process(agent.id);
    expect(transient.driver.onVerificationPaused).not.toHaveBeenCalled();
    await transient.worker.stop();

    const repaired = fixture();
    repaired.driver.runHost.mockRejectedValue(Object.assign(new Error("auth failed"), { code: "harness_auth_failed" }));
    repaired.store.get.mockResolvedValue({ ...agent, lifecycleError: null, lifecycleOperation: { ...agent.lifecycleOperation! } });
    await repaired.worker.process(agent.id);
    expect(repaired.driver.onVerificationPaused).not.toHaveBeenCalled();
    await repaired.worker.stop();
  });

  it("reports onVerificationPaused errors without clearing pending notice or replaying setup", async () => {
    const { store, driver, report, worker } = fixture();
    const paused: LifecycleAgent = {
      ...agent,
      lifecycleError: "Execution configuration check failed.",
      lifecycleOperation: { ...agent.lifecycleOperation!, retryRequired: true, verificationPauseNoticePending: true },
    };
    const notifyError = new Error("comment write failed");
    driver.runHost.mockRejectedValue(Object.assign(new Error("auth failed"), { code: "harness_auth_failed" }));
    store.get.mockResolvedValue(paused);
    driver.onVerificationPaused.mockRejectedValue(notifyError);
    await worker.process(agent.id);
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ stage: "verification_paused", phase: "verifying", version: 3 }), notifyError);
    expect(store.defer).toHaveBeenCalledOnce();
    expect(store.clearVerificationPauseNotice).not.toHaveBeenCalled();
    expect(driver.runHost).toHaveBeenCalledOnce();
    await worker.stop();
  });

  it("retries pending paused-verification notices without rerunning host or plugin verification", async () => {
    const { store, driver, worker } = fixture();
    const pendingNoticeAgent: LifecycleAgent = {
      ...agent,
      lifecycleError: "Execution configuration check failed.",
      lifecycleOperation: { ...agent.lifecycleOperation!, retryRequired: true, verificationPauseNoticePending: true },
    };
    store.claim.mockResolvedValueOnce(pendingNoticeAgent);
    await worker.process(agent.id);
    expect(driver.runHost).not.toHaveBeenCalled();
    expect(driver.runPlugin).not.toHaveBeenCalled();
    expect(driver.onVerificationPaused).toHaveBeenCalledExactlyOnceWith(pendingNoticeAgent);
    expect(store.clearVerificationPauseNotice).toHaveBeenCalledExactlyOnceWith(pendingNoticeAgent, expect.any(String));
    await worker.stop();
  });
});

describe("lifecycle failure diagnostics", () => {
  it.each([
    "ai_connection_required", "harness_auth_failed", "harness_permission_denied", "harness_quota_exhausted",
    "harness_model_unavailable", "harness_command_unavailable", "harness_cwd_invalid", "harness_probe_unexpected_output",
  ])("waits for repair only for a host verification failure: %s", code => {
    const error = { code };
    expect(lifecycleVerificationNeedsRetry({ stage: "host", phase: "verifying" }, error)).toBe(true);
    expect(lifecycleVerificationNeedsRetry({ stage: "plugin", phase: "verifying" }, error)).toBe(false);
    expect(lifecycleVerificationNeedsRetry({ stage: "host", phase: "cleaning_up" }, error)).toBe(false);
  });

  it.each([
    ["harness_rate_limited", "temporarily rate limited"],
    ["harness_provider_overloaded", "temporarily unavailable"],
  ] as const)("keeps transient provider failures retryable with safe guidance: %s", (code, expected) => {
    const context = { stage: "host" as const, phase: "verifying" as const };
    const error = Object.assign(new Error("secret provider output"), { code });
    expect(lifecycleVerificationNeedsRetry(context, error)).toBe(false);
    const message = lifecycleFailureMessage(context, error);
    expect(message).toContain(expected);
    expect(message).toContain("retry automatically");
    expect(message).not.toContain("Automatic verification is paused");
    expect(message).not.toContain("secret provider output");
  });

  it.each([
    "ai_connection_responsible_user_missing", "ai_connection_default_missing", "ai_connection_missing",
    "ai_connection_incompatible", "ai_connection_unavailable", "ai_connection_credential_not_shared",
  ] as const)("holds owned AI selection failures with safe guidance: %s", reason => {
    const error = reason === "ai_connection_credential_not_shared" ? aiConnectionCredentialNotSharedFailure()
      : aiConnectionConfigurationFailure(reason, "private provider detail", { connectionId: "private-id" });
    const context = { stage: "host" as const, phase: "verifying" as const };
    expect(lifecycleVerificationNeedsRetry(context, error)).toBe(true);
    const message = lifecycleFailureMessage(context, error);
    expect(message).toContain("Automatic verification is paused");
    expect(message).not.toMatch(/private|retry automatically/);
    expect(lifecycleVerificationNeedsRetry({ stage: "plugin", phase: "verifying" }, error)).toBe(false);
    // Only the selector can establish this evidence; unrelated HTTP errors still retry.
    expect(lifecycleVerificationNeedsRetry(context, unprocessable("same text", { code: reason }))).toBe(false);
    expect(lifecycleVerificationNeedsRetry(context, { code: reason })).toBe(false);
  });

  it("allows two automatic retries of a generic failed test before waiting for repair", () => {
    for (const verificationFailures of [1, 2, 3, 8_000]) {
      const context = { stage: "host" as const, phase: "verifying" as const, attempts: 8_000, verificationFailures };
      expect(lifecycleVerificationNeedsRetry(context, { code: "harness_test_failed" })).toBe(verificationFailures >= 3);
    }
  });

  it.each([
    ["host", "harness_permission_denied", "Execution configuration check failed. The agent's AI account does not have permission"],
    ["host", "harness_quota_exhausted", "Execution configuration check failed. The agent's AI account has no usage remaining."],
    ["host", "harness_model_unavailable", "Execution configuration check failed. The selected model is unavailable."],
    ["host", "ai_connection_required", "Execution configuration check failed. This agent's environment requires a managed AI connection and an isolated Runner home."],
    ["plugin", "required_plugin_unavailable", "Execution configuration check: required plugin step failed. A required plugin is unavailable."],
    ["select_plugins", "unknown private code", "Execution configuration check: finding required plugins failed. Paperclip could not complete this step."],
    ["transition", "40P01", "Execution configuration check: saving progress failed. Paperclip could not complete this step."],
  ] as const)("persists safe actionable errors for %s", async (stage, code, expected) => {
    const { store, driver, worker } = fixture();
    const error = Object.assign(new Error("secret provider output"), { code });
    if (stage === "host") driver.runHost.mockRejectedValue(error);
    if (stage === "plugin") driver.runPlugin.mockRejectedValue(error);
    if (stage === "select_plugins") driver.requiredPluginIds.mockRejectedValue(error);
    if (stage === "transition") store.change.mockRejectedValue(error);
    await worker.process(agent.id);
    expect(store.defer).toHaveBeenCalledWith(agent, expect.any(String), expect.stringContaining(expected), expect.any(Date),
      ...(stage === "host" ? [{ retryRequired: true, verificationPauseNoticePending: true }] : []));
    expect(JSON.stringify(store.defer.mock.calls)).not.toContain("secret provider output");
    expect(JSON.stringify(store.defer.mock.calls)).not.toContain("unknown private code");
    await worker.stop();
  });

  it("does not treat prototype properties as allowed failure codes", () => {
    expect(lifecycleFailureMessage({ stage: "host", phase: "verifying" }, { code: "toString" }))
      .toContain("Paperclip could not complete this step");
  });

  it("references Harness / Runtime and includes safe failed check codes on harness_test_failed", () => {
    const message = lifecycleFailureMessage(
      { stage: "host", phase: "verifying", verificationFailures: 3 },
      {
        code: "harness_test_failed",
        failedCheckCodes: ["custom_check_warn", "secret provider detail", "extra_check_err"],
      },
    );
    expect(message).toContain("Open Harness / Runtime");
    expect(message).toContain("Update Harness / Runtime or choose Retry now.");
    expect(message).toContain("(failed checks: custom_check_warn, extra_check_err)");
    expect(message).not.toContain("Open Configuration");
    expect(message).not.toContain("Update Configuration");
    expect(message).not.toContain("secret provider detail");
  });

  it.each(["host", "plugin", "claim", "renew", "scan", "defer"] as const)("reports %s failures with the available context", async stage => {
    const { store, driver, report, worker } = fixture();
    const error = new Error("private provider detail");
    if (stage === "host") driver.runHost.mockRejectedValue(error);
    else if (stage === "plugin") driver.runPlugin.mockRejectedValue(error);
    else if (stage === "scan") store.pending.mockRejectedValue(error);
    else if (stage === "defer") { driver.runHost.mockResolvedValue("pending"); store.defer.mockRejectedValue(error); }
    else store[stage].mockRejectedValue(error);
    const work = stage === "scan" ? worker.sweep() : worker.process(agent.id);
    if (["claim", "scan", "defer"].includes(stage)) await expect(work).rejects.toThrow(error);
    else await work;
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ stage }), error);
    if (!["claim", "scan"].includes(stage)) expect(report).toHaveBeenCalledWith(expect.objectContaining({
      agentId: agent.id, companyId: agent.companyId, phase: "verifying", operationId: "operation", version: 3,
      ...(stage === "plugin" ? { pluginId: "plugin" } : {}),
    }), error);
    await worker.stop();
  });

  it("bounds retries for due work while plugins are unavailable and stops reading after shutdown", async () => {
    const where = vi.fn().mockResolvedValue([{ due: 0 }]);
    const select = vi.fn(() => ({ from: () => ({ where }) }));
    const db = { select } as unknown as Db;
    const work = startAgentLifecycle(db, createAgentLifecycleEffects(), fixture().driver, () => false);
    try {
      expect(await work.hasPending()).toBe(true);
      expect(work.nextRunAt()).toBeNull();
      await work.sweep();
      expect(select).toHaveBeenCalledTimes(1);
      await work.stop();
      expect(await work.hasPending()).toBe(false);
      expect(work.nextRunAt()).toBeNull();
      expect(select).toHaveBeenCalledTimes(1);
    } finally { await work.stop(); }
  });

  it("reports inherited company projection failures", async () => {
    const error = new Error("private database detail");
    const db = { select: () => { throw error; } } as unknown as Db;
    const effects = { ...createAgentLifecycleEffects(), reportFailure: vi.fn() };
    const work = startAgentLifecycle(db, effects, fixture().driver, () => true);
    try {
      await expect(work.sweep()).rejects.toThrow(error);
      expect(effects.reportFailure).toHaveBeenCalledWith({ stage: "policy_scan" }, error);
    } finally { await work.stop(); }
  });

  it.each([
    [{ code: "required_plugin_unavailable" }, "required_plugin_unavailable"],
    [{ code: "harness_test_failed" }, "harness_test_failed"],
    [{ code: "harness_auth_failed" }, "harness_auth_failed"],
    [{ code: "harness_permission_denied" }, "harness_permission_denied"],
    [{ code: "harness_quota_exhausted" }, "harness_quota_exhausted"],
    [{ code: "harness_rate_limited" }, "harness_rate_limited"],
    [{ code: "harness_provider_overloaded" }, "harness_provider_overloaded"],
    [{ cause: { code: "40P01", message: "private query" } }, "40P01"],
    [{ code: "private credential value" }, "unclassified"],
  ])("logs known codes without provider error contents", (details, failureCode) => {
    const log = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const context = { stage: "host" as const, agentId: "agent", phase: "verifying" as const, operationId: "operation", version: 3 };
    createAgentLifecycleEffects().reportFailure(context, Object.assign(new Error("private provider detail"), details));
    expect(log).toHaveBeenCalledExactlyOnceWith({ ...context, failureCode }, "Agent lifecycle operation failed");
    expect(JSON.stringify(log.mock.calls)).not.toContain("private");
  });
});
