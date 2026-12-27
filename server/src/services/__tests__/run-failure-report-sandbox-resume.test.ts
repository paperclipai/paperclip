import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { agents, applyPendingMigrations, closeRegisteredClients, companies, createDb, heartbeatRuns } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../../__tests__/helpers/embedded-postgres.js";

const mockCaptureRunFailure = vi.hoisted(() => vi.fn());

vi.mock("../../error-reporter.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../error-reporter.js")>(),
  reportServerRunFailure: mockCaptureRunFailure,
}));

import {
  environmentResumeErrorData, environmentTaskErrorCodeData, JsonRpcCallError, PLUGIN_RPC_ERROR_CODES, PluginEnvironmentTaskError,
  PluginWorkspaceOperationError, workspaceOperationErrorData,
} from "@paperclipai/plugin-sdk";
import { reportRunFailure } from "../run-failure-report.js";
import { REUSABLE_SANDBOX_RESUME_FAILED_CODE, ReusableSandboxResumeError } from "../reusable-sandbox-resume-error.js";
import { REPOSITORY_CATALOG_UNAVAILABLE_CODE, RepositoryCatalogUnavailableError } from "../repository-catalog-unavailable-error.js";
import { MANAGED_PROJECT_AUTH_CHECK_UNAVAILABLE_CODE, ManagedProjectAuthCheckUnavailableError } from "../managed-project-auth-check-unavailable-error.js";
import { RUNNER_REVISION_MISMATCH_CODE } from "../runner-revision-mismatch.js";
import { PLUGIN_RUNNER_TASK_CLEANUP_PENDING_CODE, PluginRunnerTaskCleanupPendingError } from "../plugin-runner-task-cleanup-pending-error.js";
import { ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE, EnvironmentProviderUnavailableError } from "../environment-provider-unavailable-error.js";
import { REMOTE_WORKSPACE_RESTORE_FAILED_CODE, RemoteWorkspaceOperationError, RemoteWorkspaceRestoreError } from "../remote-workspace-transport.js";
import { NATIVE_PREDECESSOR_RETIREMENT_UNPROVEN_CODE, NativePredecessorRetirementUnprovenError } from "../native-runtime/predecessor-retirement.js";
import { WORKSPACE_RUNTIME_UPDATING_CODE, WORKSPACE_STORAGE_INCOMPLETE_CODE, WORKSPACE_STORAGE_PENDING_CODE, workspaceProviderCallFailure } from "../workspace-provider-failure.js";

const testDatabaseUrl = process.env.PAPERCLIP_TEST_DATABASE_URL;
const embeddedPostgresSupport = testDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("reportRunFailure setup retry decisions", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId!: string;
  let agentId!: string;
  let inheritedEnv: NodeJS.ProcessEnv;

  beforeAll(async () => {
    if (testDatabaseUrl) {
      await applyPendingMigrations(testDatabaseUrl);
      db = createDb(testDatabaseUrl);
    } else {
      tempDb = await startEmbeddedPostgresTestDatabase("paperclip-run-failure-sandbox-resume-");
      db = createDb(tempDb.connectionString);
    }
  }, 20_000);

  beforeEach(async () => {
    inheritedEnv = process.env;
    process.env = Object.fromEntries(
      ["PATH", "HOME", "USER", "USERNAME", "LOGNAME", "USERPROFILE", "TMPDIR", "TEMP", "TMP"]
        .flatMap((key) => inheritedEnv[key] === undefined ? [] : [[key, inheritedEnv[key]]]),
    );
    process.env.PAPERCLIP_SENTRY_RUN_FAILURES = "unexpected";
    companyId = randomUUID();
    agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "SandboxBot",
      role: "engineer",
      status: "active",
      adapterType: "paperclip_runner",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
  });

  afterEach(async () => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    process.env = inheritedEnv;
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    if (testDatabaseUrl) await closeRegisteredClients(testDatabaseUrl);
    await tempDb?.cleanup();
  });

  // The sandbox provider answered the saved-sandbox resume with a gateway
  // page. The plugin worker sends only the closed status across JSON-RPC.
  const providerOutage = () => new ReusableSandboxResumeError({ provider: "daytona", providerLeaseId: "lease-1",
    cause: new JsonRpcCallError({ code: -32002, message: "<html><head><title>502 Bad Gateway</title></head></html>",
      data: environmentResumeErrorData({ status: 502 }) }) });

  function resumeFailureRun(
    overrides: Partial<typeof heartbeatRuns.$inferSelect> = {},
  ): typeof heartbeatRuns.$inferSelect {
    return {
      id: randomUUID(),
      companyId,
      agentId,
      status: "failed",
      error: "Reusable sandbox lease could not be resumed",
      errorCode: REUSABLE_SANDBOX_RESUME_FAILED_CODE,
      runtimeMode: "legacy",
      executionStage: "preparing",
      nativeIssueId: null,
      contextSnapshot: null,
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
      ...overrides,
    } as unknown as typeof heartbeatRuns.$inferSelect;
  }

  it("keeps a provider outage local until its retry decision, and after a scheduled retry", async () => {
    const run = resumeFailureRun();
    const error = providerOutage();
    await reportRunFailure(db, run, { phase: "setup", error, sandboxResumeRetry: "pending" });
    await reportRunFailure(db, run, { phase: "setup", error, sandboxResumeRetry: "scheduled" });
    // The setup path reports once more with its decision, so a pending write stays local in every mode.
    vi.stubEnv("PAPERCLIP_SENTRY_RUN_FAILURES", "all");
    await reportRunFailure(db, run, { phase: "setup", error, sandboxResumeRetry: "pending" });
    expect(mockCaptureRunFailure).not.toHaveBeenCalled();
  });

  it.each([
    ["no retry was scheduled", {}, "not_scheduled", "unexpected"],
    ["the setup decision is unknown", { runtimeMode: "legacy", nativePhase: null, nativeIssueId: null }, undefined, "unexpected"],
    ["every run failure is reported", {}, "scheduled", "all"],
    ["the run failed for another reason", { errorCode: "setup_failed" }, "scheduled", "unexpected"],
  ] as const)("reports a sandbox resume provider outage when %s", async (_label, overrides, sandboxResumeRetry, mode) => {
    vi.stubEnv("PAPERCLIP_SENTRY_RUN_FAILURES", mode);
    const run = resumeFailureRun(overrides);
    await reportRunFailure(db, run, { phase: "setup", error: providerOutage(), ...(sandboxResumeRetry ? { sandboxResumeRetry } : {}) });
    expect(mockCaptureRunFailure).toHaveBeenCalledOnce();
    expect(mockCaptureRunFailure.mock.calls[0]![0]).toMatchObject({ errorCode: run.errorCode, runStatus: "failed" });
  });

  // The workspace provider answered `storage_pending` before any workspace
  // effect. Only the closed reason crosses JSON-RPC; provider text never does.
  const storagePending = () => workspaceProviderCallFailure(new JsonRpcCallError({ code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
    message: "private provider text", data: workspaceOperationErrorData(new PluginWorkspaceOperationError("storage_pending")) }));

  function storagePendingRun(
    overrides: Partial<typeof heartbeatRuns.$inferSelect> = {},
  ): typeof heartbeatRuns.$inferSelect {
    return {
      id: randomUUID(),
      companyId,
      agentId,
      status: "failed",
      error: "Project storage is still being prepared; retry the same workspace shortly",
      errorCode: WORKSPACE_STORAGE_PENDING_CODE,
      runtimeMode: "legacy",
      executionStage: "preparing",
      nativeIssueId: null,
      contextSnapshot: null,
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
        workspaceProviderFailure: { kind: "provider", reason: "storage_pending", retryable: true } },
      ...overrides,
    } as unknown as typeof heartbeatRuns.$inferSelect;
  }

  it("keeps pending project storage local until its retry decision, and after a scheduled retry", async () => {
    const run = storagePendingRun();
    const error = storagePending();
    await reportRunFailure(db, run, { phase: "setup", error, workspaceStorageRetry: "pending" });
    await reportRunFailure(db, run, { phase: "setup", error, workspaceStorageRetry: "scheduled" });
    // The setup path reports once more with its decision, so a pending write stays local in every mode.
    vi.stubEnv("PAPERCLIP_SENTRY_RUN_FAILURES", "all");
    await reportRunFailure(db, run, { phase: "setup", error, workspaceStorageRetry: "pending" });
    expect(mockCaptureRunFailure).not.toHaveBeenCalled();
  });

  it.each([
    ["no retry was scheduled", {}, "not_scheduled", "unexpected"],
    ["the setup decision is unknown", { runtimeMode: "legacy", nativePhase: null, nativeIssueId: null }, undefined, "unexpected"],
    ["every run failure is reported", {}, "scheduled", "all"],
    ["the run failed for another reason", { errorCode: "setup_failed" }, "scheduled", "unexpected"],
  ] as const)("reports pending project storage when %s", async (_label, overrides, workspaceStorageRetry, mode) => {
    vi.stubEnv("PAPERCLIP_SENTRY_RUN_FAILURES", mode);
    const run = storagePendingRun(overrides);
    await reportRunFailure(db, run, { phase: "setup", error: storagePending(),
      ...(workspaceStorageRetry ? { workspaceStorageRetry } : {}) });
    expect(mockCaptureRunFailure).toHaveBeenCalledOnce();
    expect(mockCaptureRunFailure.mock.calls[0]![0]).toMatchObject({ errorCode: run.errorCode, runStatus: "failed" });
    expect(JSON.stringify(mockCaptureRunFailure.mock.calls[0]![0])).not.toContain("private provider text");
  });

  const storageIncomplete = () => workspaceProviderCallFailure(new JsonRpcCallError({
    code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
    message: "private provider text",
    data: workspaceOperationErrorData(new PluginWorkspaceOperationError("remote_incomplete")),
  }));

  function storageIncompleteRun(overrides: Partial<typeof heartbeatRuns.$inferSelect> = {}): typeof heartbeatRuns.$inferSelect {
    return {
      id: randomUUID(),
      companyId,
      agentId,
      status: "failed",
      error: "Workspace storage operation is incomplete; retry the same workspace",
      errorCode: WORKSPACE_STORAGE_INCOMPLETE_CODE,
      runtimeMode: "legacy",
      executionStage: "preparing",
      nativeIssueId: null,
      contextSnapshot: null,
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
        workspaceProviderFailure: { kind: "provider", reason: "remote_incomplete", retryable: true } },
      ...overrides,
    } as unknown as typeof heartbeatRuns.$inferSelect;
  }

  it("keeps incomplete workspace storage local until its retry decision, and after a scheduled retry", async () => {
    const run = storageIncompleteRun();
    const error = storageIncomplete();
    await reportRunFailure(db, run, { phase: "setup", error, workspaceStorageRetry: "pending" });
    await reportRunFailure(db, run, { phase: "setup", error, workspaceStorageRetry: "scheduled" });
    vi.stubEnv("PAPERCLIP_SENTRY_RUN_FAILURES", "all");
    await reportRunFailure(db, run, { phase: "setup", error, workspaceStorageRetry: "pending" });
    expect(mockCaptureRunFailure).not.toHaveBeenCalled();
  });

  it.each([
    ["no retry was scheduled", {}, "not_scheduled", "unexpected"],
    ["the setup decision is unknown", { runtimeMode: "legacy", nativePhase: null, nativeIssueId: null }, undefined, "unexpected"],
    ["every run failure is reported", {}, "scheduled", "all"],
    ["the run failed for another reason", { errorCode: "setup_failed" }, "scheduled", "unexpected"],
  ] as const)("reports incomplete workspace storage when %s", async (_label, overrides, workspaceStorageRetry, mode) => {
    vi.stubEnv("PAPERCLIP_SENTRY_RUN_FAILURES", mode);
    const run = storageIncompleteRun(overrides);
    await reportRunFailure(db, run, { phase: "setup", error: storageIncomplete(),
      ...(workspaceStorageRetry ? { workspaceStorageRetry } : {}) });
    expect(mockCaptureRunFailure).toHaveBeenCalledOnce();
    expect(mockCaptureRunFailure.mock.calls[0]![0]).toMatchObject({ errorCode: run.errorCode, runStatus: "failed" });
    expect(JSON.stringify(mockCaptureRunFailure.mock.calls[0]![0])).not.toContain("private provider text");
  });

  function catalogUnavailableRun(
    overrides: Partial<typeof heartbeatRuns.$inferSelect> = {},
  ): typeof heartbeatRuns.$inferSelect {
    return {
      id: randomUUID(),
      companyId,
      agentId,
      status: "failed",
      error: new RepositoryCatalogUnavailableError().message,
      errorCode: REPOSITORY_CATALOG_UNAVAILABLE_CODE,
      runtimeMode: "legacy",
      executionStage: "preparing",
      nativeIssueId: null,
      contextSnapshot: null,
      resultJson: { errorFamily: "transient_upstream", executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
      ...overrides,
    } as unknown as typeof heartbeatRuns.$inferSelect;
  }

  it("keeps an unavailable repository catalog local until its retry decision, and after a scheduled retry", async () => {
    const run = catalogUnavailableRun();
    const error = new RepositoryCatalogUnavailableError(Date.parse("2026-12-05T23:11:19Z"));
    await reportRunFailure(db, run, { phase: "setup", error, repositoryCatalogRetry: "pending" });
    await reportRunFailure(db, run, { phase: "setup", error, repositoryCatalogRetry: "scheduled" });
    vi.stubEnv("PAPERCLIP_SENTRY_RUN_FAILURES", "all");
    await reportRunFailure(db, run, { phase: "setup", error, repositoryCatalogRetry: "pending" });
    expect(mockCaptureRunFailure).not.toHaveBeenCalled();
  });

  it.each([
    ["no retry was scheduled", {}, "not_scheduled", "unexpected"],
    ["the setup decision is unknown", { runtimeMode: "legacy", nativePhase: null, nativeIssueId: null }, undefined, "unexpected"],
    ["every run failure is reported", {}, "scheduled", "all"],
    ["the run failed for another reason", { errorCode: "setup_failed" }, "scheduled", "unexpected"],
  ] as const)("reports an unavailable repository catalog when %s", async (_label, overrides, repositoryCatalogRetry, mode) => {
    vi.stubEnv("PAPERCLIP_SENTRY_RUN_FAILURES", mode);
    const run = catalogUnavailableRun(overrides);
    await reportRunFailure(db, run, { phase: "setup", error: new RepositoryCatalogUnavailableError(),
      ...(repositoryCatalogRetry ? { repositoryCatalogRetry } : {}) });
    expect(mockCaptureRunFailure).toHaveBeenCalledOnce();
    expect(mockCaptureRunFailure.mock.calls[0]![0]).toMatchObject({ errorCode: run.errorCode, runStatus: "failed" });
  });

  function projectAuthCheckUnavailableRun(
    overrides: Partial<typeof heartbeatRuns.$inferSelect> = {},
  ): typeof heartbeatRuns.$inferSelect {
    return {
      id: randomUUID(),
      companyId,
      agentId,
      status: "failed",
      error: new ManagedProjectAuthCheckUnavailableError("timed out").message,
      errorCode: MANAGED_PROJECT_AUTH_CHECK_UNAVAILABLE_CODE,
      runtimeMode: "legacy",
      executionStage: "preparing",
      nativeIssueId: null,
      contextSnapshot: null,
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
      ...overrides,
    } as unknown as typeof heartbeatRuns.$inferSelect;
  }

  it("keeps an unfinished project authentication check local until its retry decision, and after a scheduled retry", async () => {
    const run = projectAuthCheckUnavailableRun();
    const error = new ManagedProjectAuthCheckUnavailableError("timed out");
    await reportRunFailure(db, run, { phase: "setup", error, projectAuthCheckRetry: "pending" });
    await reportRunFailure(db, run, { phase: "setup", error, projectAuthCheckRetry: "scheduled" });
    vi.stubEnv("PAPERCLIP_SENTRY_RUN_FAILURES", "all");
    await reportRunFailure(db, run, { phase: "setup", error, projectAuthCheckRetry: "pending" });
    expect(mockCaptureRunFailure).not.toHaveBeenCalled();
  });

  it.each([
    ["no retry was scheduled", {}, "not_scheduled", "unexpected"],
    ["the decision is unknown", {}, undefined, "unexpected"],
    ["every run failure is reported", {}, "scheduled", "all"],
    ["the run failed for another reason", { errorCode: "setup_failed" }, "scheduled", "unexpected"],
  ] as const)("reports an unfinished project authentication check when %s", async (_label, overrides, projectAuthCheckRetry, mode) => {
    vi.stubEnv("PAPERCLIP_SENTRY_RUN_FAILURES", mode);
    const run = projectAuthCheckUnavailableRun(overrides);
    await reportRunFailure(db, run, { phase: "setup", error: new ManagedProjectAuthCheckUnavailableError("exit 255"),
      ...(projectAuthCheckRetry ? { projectAuthCheckRetry } : {}) });
    expect(mockCaptureRunFailure).toHaveBeenCalledOnce();
    expect(mockCaptureRunFailure.mock.calls[0]![0]).toMatchObject({ errorCode: run.errorCode, runStatus: "failed" });
  });

  function pluginTaskCleanupPendingRun(
    overrides: Partial<typeof heartbeatRuns.$inferSelect> = {},
  ): typeof heartbeatRuns.$inferSelect {
    return {
      id: randomUUID(),
      companyId,
      agentId,
      status: "failed",
      error: 'Failed to acquire lease for environment "Sandbox" (plugin): Plugin Runner termination is unconfirmed; the saved lease requires cleanup',
      errorCode: PLUGIN_RUNNER_TASK_CLEANUP_PENDING_CODE,
      runtimeMode: "legacy",
      executionStage: "preparing",
      nativeIssueId: null,
      contextSnapshot: null,
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
      ...overrides,
    } as unknown as typeof heartbeatRuns.$inferSelect;
  }

  function pluginTaskCleanupPendingError() {
    return new PluginRunnerTaskCleanupPendingError({
      message: "Plugin Runner termination is unconfirmed; the saved lease requires cleanup",
      cleanupDiagnostic: { reason: "release_cleanup_failed" },
    });
  }

  it("keeps a prior plugin task lease cleanup local until its retry decision, and after a scheduled retry", async () => {
    const run = pluginTaskCleanupPendingRun();
    const error = pluginTaskCleanupPendingError();
    await reportRunFailure(db, run, { phase: "setup", error, pluginTaskCleanupRetry: "pending" });
    await reportRunFailure(db, run, { phase: "setup", error, pluginTaskCleanupRetry: "scheduled" });
    vi.stubEnv("PAPERCLIP_SENTRY_RUN_FAILURES", "all");
    await reportRunFailure(db, run, { phase: "setup", error, pluginTaskCleanupRetry: "pending" });
    expect(mockCaptureRunFailure).not.toHaveBeenCalled();
  });

  it.each([
    ["no retry was scheduled", {}, "not_scheduled", "unexpected"],
    ["the decision is unknown", {}, undefined, "unexpected"],
    ["every run failure is reported", {}, "scheduled", "all"],
    ["the run failed for another reason", { errorCode: "setup_failed" }, "scheduled", "unexpected"],
  ] as const)("reports a prior plugin task lease cleanup when %s", async (_label, overrides, pluginTaskCleanupRetry, mode) => {
    vi.stubEnv("PAPERCLIP_SENTRY_RUN_FAILURES", mode);
    const run = pluginTaskCleanupPendingRun(overrides);
    await reportRunFailure(db, run, { phase: "setup", error: pluginTaskCleanupPendingError(),
      ...(pluginTaskCleanupRetry ? { pluginTaskCleanupRetry } : {}) });
    expect(mockCaptureRunFailure).toHaveBeenCalledOnce();
    expect(mockCaptureRunFailure.mock.calls[0]![0]).toMatchObject({ errorCode: run.errorCode, runStatus: "failed" });
  });

  it("keeps an updating runtime local while its wait is scheduled and reports it once the wait ends", async () => {
    const error = workspaceProviderCallFailure(new JsonRpcCallError({ code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
      message: "private provider text", data: workspaceOperationErrorData(new PluginWorkspaceOperationError("runtime_updating")) }));
    const run = storageIncompleteRun({ errorCode: WORKSPACE_RUNTIME_UPDATING_CODE,
      error: "The selected runtime is updating; retry the same workspace after the update",
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
        workspaceProviderFailure: { kind: "provider", reason: "runtime_updating", retryable: true } } });
    await reportRunFailure(db, run, { phase: "setup", error, workspaceStorageRetry: "pending" });
    await reportRunFailure(db, run, { phase: "setup", error, workspaceStorageRetry: "scheduled" });
    expect(mockCaptureRunFailure).not.toHaveBeenCalled();
    await reportRunFailure(db, run, { phase: "setup", error, workspaceStorageRetry: "not_scheduled" });
    expect(mockCaptureRunFailure).toHaveBeenCalledOnce();
    expect(mockCaptureRunFailure.mock.calls[0]![0]).toMatchObject({ errorCode: WORKSPACE_RUNTIME_UPDATING_CODE, runStatus: "failed" });
    expect(JSON.stringify(mockCaptureRunFailure.mock.calls[0]![0])).not.toContain("private provider text");
  });

  // The remote Runner host is still rolling out its image after a control-plane
  // deploy: plugin `describe` answers the typed `runner_revision_mismatch`.
  const runnerMismatch = () => Object.assign(
    new Error("Plugin-provided Runner execution operation unavailable; reconcile the same task before retrying"),
    { data: environmentTaskErrorCodeData(new PluginEnvironmentTaskError("runner_revision_mismatch")),
      pluginTaskError: { operation: "describe", errorCode: "runner_revision_mismatch" } },
  );

  function runnerMismatchRun(overrides: Partial<typeof heartbeatRuns.$inferSelect> = {}): typeof heartbeatRuns.$inferSelect {
    return {
      id: randomUUID(),
      companyId,
      agentId,
      status: "failed",
      error: runnerMismatch().message,
      errorCode: RUNNER_REVISION_MISMATCH_CODE,
      runtimeMode: "native",
      nativePhase: "observed",
      executionStage: "running",
      nativeIssueId: randomUUID(),
      contextSnapshot: null,
      resultJson: { stopReason: "adapter_failed",
        pluginTaskError: { operation: "describe", errorCode: "runner_revision_mismatch", rpcErrorCode: "worker_error" } },
      ...overrides,
    } as unknown as typeof heartbeatRuns.$inferSelect;
  }

  it.each(["execute", "setup"] as const)(
    "keeps a %s Runner mismatch local until its Runner update wait is decided, and while that wait is scheduled", async phase => {
      const run = runnerMismatchRun(phase === "setup" ? { runtimeMode: "legacy", nativePhase: null, nativeIssueId: null } : {});
      const error = runnerMismatch();
      await reportRunFailure(db, run, { phase, error, runnerRevisionRetry: "pending" });
      await reportRunFailure(db, run, { phase, error, runnerRevisionRetry: "scheduled" });
      // The failure path reports once more with its decision, so a pending write stays local in every mode.
      vi.stubEnv("PAPERCLIP_SENTRY_RUN_FAILURES", "all");
      await reportRunFailure(db, run, { phase, error, runnerRevisionRetry: "pending" });
      expect(mockCaptureRunFailure).not.toHaveBeenCalled();
    });

  it.each([
    ["no wait was scheduled", {}, "not_scheduled", "unexpected"],
    ["the setup decision is unknown", { runtimeMode: "legacy", nativePhase: null, nativeIssueId: null }, undefined, "unexpected"],
    ["every run failure is reported", {}, "scheduled", "all"],
    ["the run failed for another reason", { errorCode: "adapter_failed" }, "scheduled", "unexpected"],
  ] as const)("reports a Runner mismatch when %s", async (_label, overrides, runnerRevisionRetry, mode) => {
    vi.stubEnv("PAPERCLIP_SENTRY_RUN_FAILURES", mode);
    const run = runnerMismatchRun(overrides);
    await reportRunFailure(db, run, { phase: "execute", error: runnerMismatch(),
      ...(runnerRevisionRetry ? { runnerRevisionRetry } : {}) });
    expect(mockCaptureRunFailure).toHaveBeenCalledOnce();
    expect(mockCaptureRunFailure.mock.calls[0]![0]).toMatchObject({ errorCode: run.errorCode, runStatus: "failed" });
  });

  // The native projection can end a pre-turn Runner mismatch before the
  // heartbeat boundary decides its runner_revision_wait. That boundary reports
  // the run with its decision, so the projection's undecided report stays local.
  it.each(["unexpected", "all"] as const)("keeps an undecided native Runner mismatch local (%s)", async mode => {
    vi.stubEnv("PAPERCLIP_SENTRY_RUN_FAILURES", mode);
    await reportRunFailure(db, runnerMismatchRun());
    await reportRunFailure(db, runnerMismatchRun(), { phase: "execute" });
    expect(mockCaptureRunFailure).not.toHaveBeenCalled();
  });

  // A reused sandbox's idle warm Runner exited, so its predecessor session
  // could not be retired. The run did no provider work, and the failure path
  // re-queues it on a fresh sandbox restored from the save (PAPERCLIP-BACKEND-C0).
  const predecessorRetirementUnproven = () => new NativePredecessorRetirementUnprovenError(randomUUID(), "provider-lease-1",
    new Error("runner_state_identity_mismatch: remote_warm_session_unproven",
      { cause: new Error("native_adopted_runner_exited: the verified runner exited while its durable authority was active") }));

  function predecessorRetirementRun(
    overrides: Partial<typeof heartbeatRuns.$inferSelect> = {},
  ): typeof heartbeatRuns.$inferSelect {
    return {
      id: randomUUID(),
      companyId,
      agentId,
      status: "failed",
      error: "The previous run's session on this sandbox could not be retired (runner_state_identity_mismatch: remote_warm_session_unproven).",
      errorCode: NATIVE_PREDECESSOR_RETIREMENT_UNPROVEN_CODE,
      runtimeMode: "native",
      nativePhase: "observed",
      executionStage: "running",
      nativeIssueId: randomUUID(),
      contextSnapshot: null,
      resultJson: { stopReason: "adapter_failed", executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
      ...overrides,
    } as unknown as typeof heartbeatRuns.$inferSelect;
  }

  it("keeps an unretired predecessor local until its fresh-sandbox retry is decided, and after a scheduled retry", async () => {
    const run = predecessorRetirementRun();
    const error = predecessorRetirementUnproven();
    await reportRunFailure(db, run, { phase: "execute", error, predecessorRetirementRetry: "pending" });
    await reportRunFailure(db, run, { phase: "execute", error, predecessorRetirementRetry: "scheduled" });
    // The failure path reports once more with its decision, so a pending write stays local in every mode.
    vi.stubEnv("PAPERCLIP_SENTRY_RUN_FAILURES", "all");
    await reportRunFailure(db, run, { phase: "execute", error, predecessorRetirementRetry: "pending" });
    expect(mockCaptureRunFailure).not.toHaveBeenCalled();
  });

  it.each([
    ["no fresh-sandbox retry was scheduled", {}, "not_scheduled", "unexpected"],
    ["the retry decision is unknown", {}, undefined, "unexpected"],
    ["every run failure is reported", {}, "scheduled", "all"],
    ["the run failed for another reason", { errorCode: "adapter_failed" }, "scheduled", "unexpected"],
  ] as const)("reports an unretired predecessor when %s", async (_label, overrides, predecessorRetirementRetry, mode) => {
    vi.stubEnv("PAPERCLIP_SENTRY_RUN_FAILURES", mode);
    const run = predecessorRetirementRun(overrides);
    await reportRunFailure(db, run, { phase: "execute", error: predecessorRetirementUnproven(),
      ...(predecessorRetirementRetry ? { predecessorRetirementRetry } : {}) });
    expect(mockCaptureRunFailure).toHaveBeenCalledOnce();
    expect(mockCaptureRunFailure.mock.calls[0]![0]).toMatchObject({ errorCode: run.errorCode, runStatus: "failed" });
  });

  const environmentProviderOutage = () => new EnvironmentProviderUnavailableError({
    environmentName: "Sandbox",
    driver: "environment",
    evidence: { httpStatus: 502 },
    cause: new JsonRpcCallError({ code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR, message: "Request failed with status code 502" }),
  });

  function environmentProviderRun(
    overrides: Partial<typeof heartbeatRuns.$inferSelect> = {},
  ): typeof heartbeatRuns.$inferSelect {
    return {
      id: randomUUID(),
      companyId,
      agentId,
      status: "failed",
      error: environmentProviderOutage().message,
      errorCode: ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE,
      runtimeMode: "legacy",
      executionStage: "preparing",
      nativeIssueId: null,
      contextSnapshot: null,
      resultJson: {
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
        providerFailure: environmentProviderOutage().providerFailure,
      },
      ...overrides,
    } as unknown as typeof heartbeatRuns.$inferSelect;
  }

  it("keeps an environment provider outage local until its retry decision, and after a scheduled retry", async () => {
    const run = environmentProviderRun();
    const error = environmentProviderOutage();
    await reportRunFailure(db, run, { phase: "setup", error, environmentProviderRetry: "pending" });
    await reportRunFailure(db, run, { phase: "setup", error, environmentProviderRetry: "scheduled" });
    vi.stubEnv("PAPERCLIP_SENTRY_RUN_FAILURES", "all");
    await reportRunFailure(db, run, { phase: "setup", error, environmentProviderRetry: "pending" });
    expect(mockCaptureRunFailure).not.toHaveBeenCalled();
  });

  it.each([
    ["no retry was scheduled", {}, "not_scheduled", "unexpected"],
    ["the setup decision is unknown", {}, undefined, "unexpected"],
    ["every run failure is reported", {}, "scheduled", "all"],
    ["the run failed for another reason", { errorCode: "setup_failed" }, "scheduled", "unexpected"],
  ] as const)("reports an environment provider outage when %s", async (_label, overrides, environmentProviderRetry, mode) => {
    vi.stubEnv("PAPERCLIP_SENTRY_RUN_FAILURES", mode);
    const run = environmentProviderRun(overrides);
    await reportRunFailure(db, run, {
      phase: "setup",
      error: environmentProviderOutage(),
      ...(environmentProviderRetry ? { environmentProviderRetry } : {}),
    });
    expect(mockCaptureRunFailure).toHaveBeenCalledOnce();
    expect(mockCaptureRunFailure.mock.calls[0]![0]).toMatchObject({ errorCode: run.errorCode, runStatus: "failed" });
  });

  const retryableRestoreFailure = () => new RemoteWorkspaceRestoreError(
    "sandbox_restore",
    true,
    new RemoteWorkspaceOperationError("remote_workspace_operation_failed: operation=restore exit=1; remote_workspace_restore_failed: stage=extract code=EIO exit=1"),
  );

  function retryableRestoreRun(
    overrides: Partial<typeof heartbeatRuns.$inferSelect> = {},
  ): typeof heartbeatRuns.$inferSelect {
    return {
      id: randomUUID(),
      companyId,
      agentId,
      status: "failed",
      error: retryableRestoreFailure().message,
      errorCode: REMOTE_WORKSPACE_RESTORE_FAILED_CODE,
      runtimeMode: "legacy",
      executionStage: "preparing",
      nativeIssueId: null,
      contextSnapshot: null,
      resultJson: {
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
        remoteWorkspaceRestore: { step: "sandbox_restore", retryable: true },
      },
      ...overrides,
    } as unknown as typeof heartbeatRuns.$inferSelect;
  }

  it("keeps a retryable remote workspace restore failure local until its retry decision, and after a scheduled retry", async () => {
    const run = retryableRestoreRun();
    const error = retryableRestoreFailure();
    await reportRunFailure(db, run, { phase: "setup", error, remoteWorkspaceRestoreRetry: "pending" });
    await reportRunFailure(db, run, { phase: "setup", error, remoteWorkspaceRestoreRetry: "scheduled" });
    vi.stubEnv("PAPERCLIP_SENTRY_RUN_FAILURES", "all");
    await reportRunFailure(db, run, { phase: "setup", error, remoteWorkspaceRestoreRetry: "pending" });
    expect(mockCaptureRunFailure).not.toHaveBeenCalled();
  });

  it.each([
    ["no retry was scheduled", {}, "not_scheduled", "unexpected"],
    ["the setup decision is unknown", {}, undefined, "unexpected"],
    ["every run failure is reported", {}, "scheduled", "all"],
    ["the run failed for another reason", { errorCode: "setup_failed" }, "scheduled", "unexpected"],
  ] as const)("reports a retryable remote workspace restore failure when %s", async (_label, overrides, remoteWorkspaceRestoreRetry, mode) => {
    vi.stubEnv("PAPERCLIP_SENTRY_RUN_FAILURES", mode);
    const run = retryableRestoreRun(overrides);
    await reportRunFailure(db, run, {
      phase: "setup",
      error: retryableRestoreFailure(),
      ...(remoteWorkspaceRestoreRetry ? { remoteWorkspaceRestoreRetry } : {}),
    });
    expect(mockCaptureRunFailure).toHaveBeenCalledOnce();
    expect(mockCaptureRunFailure.mock.calls[0]![0]).toMatchObject({ errorCode: run.errorCode, runStatus: "failed" });
  });
});
