import { RepositoryBusyError, RepositoryNotWritableError } from "@paperclipai/adapter-utils/repository-lock";
import { PaperclipRunnerProviderProfileError } from "../native-runtime/provider-profile.js";
import { promises as fs } from "node:fs";
import { createDurableRunLogStore } from "../run-log-store.js";
import { createServer } from "node:http";
import { registerLocalRuntimeApiServer } from "../../runtime-api.js";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executePaperclipNativeSession, closeIdleWarmNativeSessionsForRestart, nativeSessionFailureDisposition, nativeSessionFailureSourceCode } from "../native-runtime/native-session-executor.js";
import { nativeStagedAttachmentRefusal } from "../native-runtime/native-staged-attachment-diagnostics.js";
import { createHeartbeatRunOutput } from "./run-output.js";
import { createHeartbeatRunControl } from "./run-control.js";
import { callbacks as controlCallbacks } from "./__tests__/run-control-fixtures.js";
import { objectLogFixture } from "./__tests__/object-log-fixture.js";
import { createNativeUsageDelivery } from "../native-runtime/native-usage-delivery.js";
import type { PrpEvent } from "../../vendor/paperclip-runner/index.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { appendHeartbeatRunEvent } from "../heartbeat-run-events.js";
import { createNativeRunLogCoverageVerifier, formatNativeRunLogEvent } from "../native-runtime/native-run-log-export.js";
import type { Db } from "@paperclipai/db";
import { activityLog, agents, agentWakeupRequests, approvals, chatCompletionDeliveries, chatTaskHandoffs, companySecrets, companySecretVersions, issueApprovals, budgetIncidents, budgetPolicies, budgetReservations, companies, completionContracts, costEvents, createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, environmentLeases, environments, heartbeatRuns, heartbeatRunEvents, issueComments, issueQuestionResponseDeliveries, issueRecoveryActions, issues, issueThreadInteractions, nativeRunFinalizations, plugins } from "@paperclipai/db";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import * as usageReceipts from "../usage-receipts.js";
import { createAgentIdentityRedactor } from "../agent-identity-redaction.js";
import { UnresolvedWorkspaceBaseRefError } from "../workspace-runtime.js";
import { LegacyControllerLeaseLostError } from "../legacy-controller-lease.js";
import { requestedRunCancellation } from "../run-cancellation.js";
import { ProjectAccessDeniedError } from "../project-access-denial.js";
import { REMOTE_WORKSPACE_SANDBOX_DISK_FULL, RemoteWorkspaceOperationError, RemoteWorkspaceOperationTimeoutError, RemoteWorkspacePreparationTimeoutError, RemoteWorkspaceRestoreError } from "../remote-workspace-transport.js";
import { EnvironmentRunError, environmentRunOrchestrator } from "../environment-run-orchestrator.js";
import { EnvironmentProviderUnavailableError } from "../environment-provider-unavailable-error.js";
import { ReusableSandboxResumeError } from "../reusable-sandbox-resume-error.js";
import { PluginWorkerUnavailableError } from "../plugin-worker-unavailable-error.js";
import { PluginRunnerTaskCleanupPendingError } from "../plugin-runner-task-cleanup-pending-error.js";
import { ReviewedChatBindingDeniedError, ReviewedChatBindingNotReadyError } from "../reviewed-chat-binding-diagnostics.js";
import { environmentTaskErrorCodeData, JsonRpcCallError, PLUGIN_RPC_ERROR_CODES, PluginEnvironmentTaskError, PluginWorkspaceOperationError, workspaceOperationErrorData } from "@paperclipai/plugin-sdk";
import { RUNNER_REVISION_MISMATCH_RETRY } from "../runner-revision-mismatch.js";
import { STORAGE_CREDENTIALS_REJECTED_HELD_MESSAGE, STORAGE_UNAVAILABLE_CODE, STORAGE_UNAVAILABLE_EXHAUSTED_MESSAGE, STORAGE_UNAVAILABLE_HELD_MESSAGE, STORAGE_UNAVAILABLE_MESSAGE, STORAGE_UNAVAILABLE_RETRY } from "../../storage/storage-unavailable.js";
import { withS3FailureDiagnostics } from "../../storage/s3-failure.js";
import { WORKSPACE_RUNTIME_UPDATING_RETRY, WorkspaceProviderFailureError, workspaceProviderCallFailure } from "../workspace-provider-failure.js";
import { GitConnectionFailureError } from "../git-connection-failure.js";
import { isGitHubWorkspaceCloneAuthFailure } from "../git-auth-connection-detection.js";
import { SecretProviderClientError } from "../../secrets/types.js";
import { agentRunFailureCause, emitAgentTaskRun, emitAgentTaskRunById } from "../agent-task-run-telemetry.js";
import { captureRunSpans } from "../../__tests__/helpers/capture-run-spans.js";
import { drainHeartbeatRunsToQuiescence } from "../../__tests__/helpers/drain-heartbeat-runs.js";
import { registerServerAdapter, unregisterServerAdapter } from "../../adapters/index.js";
import { logger } from "../../middleware/logger.js";
import { conflict, forbidden, HttpError, notFound, unprocessable } from "../../errors.js";
import { continuesAutomatically, continuesAutomaticallySql, setupFailureBeforeProviderWorkSql } from "../continuation-cause.js";
import { sourceRunPersonOwnedReason } from "../fresh-continuation-fallback.js";
import { MISSING_LOW_TRUST_BOUNDARY_SCOPE_DETAIL } from "../trust-preset-resolver.js";
import { ACCOUNTING_CONTENTION_MESSAGE, AccountingContentionError } from "../accounting-transaction.js";
import { createHeartbeatLifecycle, type HeartbeatLifecycleDependencies } from "./run-lifecycle.js";
import { createHeartbeatRunPreparation, ConfigurationIncompleteFailure, classifyManagedProjectAuthFailure, resolveExecutionRunAdapterConfig } from "./run-preparation.js";
import { secretService } from "../secrets.js";
import { createHeartbeatRunState, getAdapterSessionCodec } from "./run-state.js";
import { buildEffectiveRunSessionConfigMetadata, WorkspaceValidationFailure } from "./workspaces.js";
import { createHeartbeatRunCompletion, type CompleteHeartbeatRunInput, type FailHeartbeatRunInput, type HeartbeatRunCompletionDependencies } from "./run-completion.js";
import { createHeartbeatAgentStatus } from "./agent-status.js";
import { createHeartbeatRetries } from "./retries.js";
import { prepareNativeHeartbeatRun } from "../native-runtime/prepare-native-run.js";
import { buildNativeCompletionContract } from "../native-runtime/completion-contracts.js";
import { readPendingNativeRunStop } from "../native-runtime/native-cancellation-request.js";
import { reserveRunBudget } from "../budget-reservations.js";
import { hasAcknowledgedNativeReassignmentStopIntent } from "../acknowledged-native-stop.js";
import { questionResponseDeliveryService } from "../question-response-delivery.js";
import { issueThreadInteractionService } from "../issue-thread-interactions.js";
import { heartbeatService } from "../heartbeat.js";
import { publishLiveEvent } from "../live-events.js";
import { reportRunFailure } from "../run-failure-report.js";
import { reportServerRunFailure as captureRunFailure } from "../../error-reporter.js";
import { SshWorkspacePathUnavailableError } from "../ssh-workspace-path-reason.js";
import { RepositoryCatalogUnavailableError } from "../repository-catalog-unavailable-error.js";
import { ManagedProjectAuthCheckUnavailableError } from "../managed-project-auth-check-unavailable-error.js";
import { failedPreparationOwnsBoundedRetry } from "../failed-preparation-retry.js";
import { deliverBudgetResumeContinuations, markBudgetCancelledWorkForResume } from "../budget-resume-continuation.js";
import { NativePredecessorRetirementUnprovenError } from "../native-runtime/predecessor-retirement.js";
import { createUnconfirmedPluginCheckpointError } from "../environment-task-runtime.js";
import { pluginTaskResumeRefused } from "../plugin-task-resume.js";
import { executionWorkspaceService } from "../execution-workspaces.js";
import { ChatCompletionSupersededError } from "../chat-completion-delivery.js";
import { environmentRuntimeService } from "../environment-runtime.js";
import { environmentService } from "../environments.js";
import { resetTables } from "../../__tests__/helpers/reset-tables.js";
import { db, fixture, read, support, useRunCompletionHarness } from "./__tests__/run-completion-harness.js";

vi.mock("../live-events.js", () => ({ publishLiveEvent: vi.fn() }));
vi.mock("../../error-reporter.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../error-reporter.js")>();
  return { ...actual, reportServerRunFailure: vi.fn(actual.reportServerRunFailure) };
});
const mockTelemetryClient = vi.hoisted(() => ({
  track: vi.fn(),
  hashPrivateRef: vi.fn((value: string) => `hashed:${value}`),
}));
vi.mock("../../telemetry.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../telemetry.js")>();
  return { ...actual, getTelemetryClient: () => mockTelemetryClient };
});
vi.mock("../run-failure-report.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../run-failure-report.js")>();
  return { ...actual, reportRunFailure: vi.fn(actual.reportRunFailure) };
});
vi.mock("../agent-task-run-telemetry.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../agent-task-run-telemetry.js")>();
  return { ...actual, emitAgentTaskRun: vi.fn(actual.emitAgentTaskRun) };
});

describe.skipIf(!support.supported && !process.env.PAPERCLIP_TEST_DATABASE_URL)("heartbeat run completion boundary (part 2)", () => {
  useRunCompletionHarness("paperclip-heartbeat-completion-part-2");

  it("keeps a found project authentication conflict a configuration gap that blocks for the board", async () => {
    const f = await fixture();
    const conflict = unprocessable("This agent's managed AI connection conflicts with project authentication settings in .claude/settings.json.",
      { code: "ai_connection_incompatible" });
    await f.completion.failRunSetup(f.setup(classifyManagedProjectAuthFailure(conflict, f.agent.id)));
    expect(await read(f.run.id)).toMatchObject({ status: "failed", errorCode: "configuration_incomplete",
      resultJson: { configurationIncomplete: { reason: "ai_connection_incompatible", actionUrl: `/agents/${f.agent.id}/runtime` } } });
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  it("classifies low-trust secret binding denials as non-retryable binding_not_allowed instead of retryable setup_failed", async () => {
    const f = await fixture();
    await f.completion.failRunSetup(f.setup(unprocessable(
      "Secret binding is outside the active low-trust boundary",
      { code: "binding_not_allowed" },
    )));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({
      status: "failed",
      errorCode: "binding_not_allowed",
      error: "Secret binding is outside the active low-trust boundary",
    });
    expect(continuesAutomatically(failed!)).toBe(false);
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  it("classifies 403 low-trust boundary scope denials as non-retryable missing_low_trust_boundary_scope", async () => {
    const f = await fixture();
    await f.completion.failRunSetup(f.setup(forbidden(
      MISSING_LOW_TRUST_BOUNDARY_SCOPE_DETAIL,
      { code: "missing_low_trust_boundary_scope" },
    )));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({
      status: "failed",
      errorCode: "missing_low_trust_boundary_scope",
      error: MISSING_LOW_TRUST_BOUNDARY_SCOPE_DETAIL,
    });
    expect(continuesAutomatically(failed!)).toBe(false);
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  it("classifies pre-turn native plugin workspace grant failures as permanent workspace_provider_failed instead of native_session_interrupted", async () => {
    const f = await fixture({ runtimeMode: "native" });
    const pluginError = Object.assign(
      new Error("Project storage access is unavailable or out of date; reconcile the project's storage before retrying"),
      {
        data: workspaceOperationErrorData(new PluginWorkspaceOperationError("storage_grant_unavailable")),
        pluginTaskError: {
          operation: "prepare" as const,
          rpcErrorCode: "worker_error" as const,
          workspaceFailureReason: "storage_grant_unavailable" as const,
        },
      },
    );
    expect(nativeSessionFailureSourceCode(pluginError)).toBe("workspace_provider_failed");
    await f.completion.failRun(f.failure(pluginError));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({
      status: "failed",
      errorCode: "workspace_provider_failed",
      error: "Project storage access is unavailable or out of date; reconcile the project's storage before retrying",
      resultJson: {
        pluginTaskError: {
          operation: "prepare",
          rpcErrorCode: "worker_error",
          workspaceFailureReason: "storage_grant_unavailable",
        },
        workspaceProviderFailure: {
          kind: "provider",
          reason: "storage_grant_unavailable",
          retryable: false,
        },
      },
    });
    expect(continuesAutomatically(failed!)).toBe(false);
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  it("classifies non-retryable WorkspaceProviderFailureError during setup as permanent workspace_provider_failed instead of retryable setup_failed", async () => {
    const f = await fixture();
    const err = new WorkspaceProviderFailureError({
      kind: "provider",
      reason: "storage_grant_unavailable",
      retryable: false,
      message: "Project storage access is unavailable or out of date; reconcile the project's storage before retrying",
    });
    await f.completion.failRunSetup(f.setup(err));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({
      status: "failed",
      errorCode: "workspace_provider_failed",
      error: "Project storage access is unavailable or out of date; reconcile the project's storage before retrying",
      resultJson: {
        workspaceProviderFailure: {
          kind: "provider",
          reason: "storage_grant_unavailable",
          retryable: false,
        },
      },
    });
    expect(continuesAutomatically(failed!)).toBe(false);
    expect(agentRunFailureCause({ errorCode: failed!.errorCode, providerFailureCategory: null })).toBe("missing_access");
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  it.each([
    {
      reason: "plugin_workspace_owner_mismatch",
      message: "The retained workspace belongs to a different agent, environment, or storage provider.",
      expectedCode: "plugin_workspace_owner_mismatch",
    },
    {
      reason: "plugin_workspace_strategy_unsupported",
      message: "The selected plugin environment does not support Core Git worktree preparation.",
      expectedCode: "configuration_incomplete",
    },
  ] as const)("classifies deterministic plugin workspace $reason as non-retryable $expectedCode instead of workspace_validation_failed", async ({ reason, message, expectedCode }) => {
    const f = await fixture();
    await f.completion.failRunSetup(f.setup(new WorkspaceValidationFailure(message, { reason })));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: expectedCode });
    expect(continuesAutomatically(failed!)).toBe(false);
    expect(agentRunFailureCause({ errorCode: failed!.errorCode, providerFailureCategory: null })).toBe("missing_access");
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: "direct GitConnectionFailureError",
      makeError: () => new GitConnectionFailureError(
        "Failed to prepare managed checkout: Authentication failed. No GitHub credential is configured.",
        { schemaVersion: 1, provider: "git", operation: "clone", reason: "authentication_failed" },
      ),
      expectedCode: "github_auth_required",
      gitAuthFailure: false,
    },
    {
      label: "WorkspaceValidationFailure wrapping git authentication_failed",
      makeError: () => new WorkspaceValidationFailure(
        "Configured project workspace is unavailable: Failed to prepare managed checkout: No GitHub credential is configured",
        {
          connectionFailure: { schemaVersion: 1, provider: "git", operation: "clone", reason: "authentication_failed" },
          workspaceValidation: { reason: "git_worktree_base_materialization_failed" },
        },
      ),
      expectedCode: "workspace_validation_failed",
      gitAuthFailure: true,
    },
    {
      label: "repository visibility unavailable 422",
      makeError: () => unprocessable(
        "Repository visibility is unavailable; retry discovery or refresh the GitHub repository selection before provisioning.",
        { code: "github_repo_not_accessible" },
      ),
      expectedCode: "github_repo_not_accessible",
      gitAuthFailure: false,
    },
  ] as const)("classifies $label as non-retryable $expectedCode", async ({ makeError, expectedCode, gitAuthFailure }) => {
    const f = await fixture();
    await f.completion.failRunSetup(f.setup(makeError()));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: expectedCode });
    expect(continuesAutomatically(failed!)).toBe(false);
    expect(agentRunFailureCause({
      errorCode: failed!.errorCode,
      providerFailureCategory: null,
      gitAuthFailure,
    })).toBe("missing_access");
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  it.each([
    ["direct", (err: Error) => err],
    ["wrapped", (err: Error) => new Error("Secret resolution failed", { cause: err })],
  ] as const)("classifies %s AWS Secrets Manager access_denied as non-retryable permission_denied instead of setup_failed", async (_label, wrap) => {
    const f = await fixture();
    const accessDenied = new SecretProviderClientError({
      code: "access_denied",
      provider: "aws_secrets_manager",
      operation: "getSecretValue",
      message: "AWS Secrets Manager denied the request. Check IAM permissions for this provider vault.",
    });
    await f.completion.failRunSetup(f.setup(wrap(accessDenied)));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: "permission_denied" });
    expect(continuesAutomatically(failed!)).toBe(false);
    expect(agentRunFailureCause({ errorCode: failed!.errorCode, providerFailureCategory: null })).toBe("missing_access");
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: "archived secret (secret_inactive)",
      expectedCode: "secret_inactive",
      version: "latest" as const,
      mutate: async (database: Db, secretId: string) => {
        await database.update(companySecrets).set({ status: "archived" }).where(eq(companySecrets.id, secretId));
      },
    },
    {
      label: "disabled secret version (version_inactive)",
      expectedCode: "version_inactive",
      version: "latest" as const,
      mutate: async (database: Db, secretId: string) => {
        await database.update(companySecretVersions).set({ status: "disabled" }).where(eq(companySecretVersions.secretId, secretId));
      },
    },
    {
      label: "deleted secret (secret_deleted)",
      expectedCode: "secret_deleted",
      version: "latest" as const,
      mutate: async (database: Db, secretId: string) => {
        await database.update(companySecrets).set({ status: "deleted" }).where(eq(companySecrets.id, secretId));
      },
    },
    {
      label: "missing secret version (version_missing)",
      expectedCode: "version_missing",
      version: 999,
      mutate: async () => {},
    },
  ] as const)("preserves real secret preflight $label instead of collapsing to setup_failed", async ({ expectedCode, version, mutate }) => {
    const f = await fixture();
    const secretsSvc = secretService(db);
    const created = await secretsSvc.create(f.run.companyId, {
      name: `preflight-secret-${randomUUID().slice(0, 8)}`,
      provider: "local_encrypted",
      value: "test-secret-material",
    });
    const env = {
      PREFLIGHT_API_KEY: { type: "secret_ref" as const, secretId: created.id, version },
    };
    await secretsSvc.syncEnvBindingsForTarget(f.run.companyId, { targetType: "agent", targetId: f.agent.id }, env);
    await mutate(db, created.id);

    let thrown: unknown;
    try {
      await resolveExecutionRunAdapterConfig({
        db,
        companyId: f.run.companyId,
        agentId: f.agent.id,
        adapterType: f.agent.adapterType,
        heartbeatRunId: f.run.id,
        executionRunConfig: { env },
        projectEnv: null,
        secretsSvc,
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(HttpError);
    await f.completion.failRunSetup(f.setup(thrown));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: expectedCode });
    expect(continuesAutomatically(failed!)).toBe(false);
    expect(agentRunFailureCause({ errorCode: failed!.errorCode, providerFailureCategory: null })).toBe("missing_access");
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();

    const [sqlRow] = await db
      .select({
        continues: sql<boolean>`coalesce(${continuesAutomaticallySql("heartbeat_runs")}, false)`,
        setupBeforeWork: sql<boolean>`coalesce(${setupFailureBeforeProviderWorkSql("heartbeat_runs")}, false)`,
      })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, f.run.id));
    expect(sqlRow).toEqual({ continues: false, setupBeforeWork: false });
  });

  it.each([
    { label: "direct secret_team_access_denied (403)", makeError: () => forbidden("Agent is not a member of the team that owns this secret", { code: "secret_team_access_denied" }), expectedCode: "secret_team_access_denied" },
    { label: "direct secret_system_only (403)", makeError: () => forbidden("System-owned secrets require their server-only consumer", { code: "secret_system_only" }), expectedCode: "secret_system_only" },
    { label: "direct secret_connection_oauth (403)", makeError: () => forbidden("Connection sign-in tokens are used only by their connection", { code: "secret_connection_oauth" }), expectedCode: "secret_connection_oauth" },
    { label: "direct secret_scope_invalid (422)", makeError: () => unprocessable("User-scoped secrets must be resolved through user secret declarations", { code: "secret_scope_invalid" }), expectedCode: "secret_scope_invalid" },
    { label: "direct binding_missing (422)", makeError: () => unprocessable("Secret is not bound", { code: "binding_missing" }), expectedCode: "binding_missing" },
    { label: "direct responsible_user_missing (422)", makeError: () => unprocessable("Responsible user is required", { code: "responsible_user_missing" }), expectedCode: "responsible_user_missing" },
    { label: "direct user_secret_missing (422)", makeError: () => unprocessable("User secret value is not configured", { code: "user_secret_missing" }), expectedCode: "user_secret_missing" },
    { label: "wrapped secret_inactive (422)", makeError: () => new Error("Environment preparation failed", { cause: unprocessable("Secret is not active", { code: "secret_inactive" }) }), expectedCode: "secret_inactive" },
    { label: "wrapped secret_deleted (404)", makeError: () => new Error("Environment preparation failed", { cause: notFound("Secret not found", { code: "secret_deleted" }) }), expectedCode: "secret_deleted" },
    { label: "wrapped version_missing (404)", makeError: () => new Error("Environment preparation failed", { cause: notFound("Secret version not found", { code: "version_missing" }) }), expectedCode: "version_missing" },
  ] as const)("classifies $label as non-retryable $expectedCode with missing_access cause on recovery runs too", async ({ makeError, expectedCode }) => {
    const f = await fixture();
    const [priorRun] = await db.insert(heartbeatRuns).values({
      companyId: f.run.companyId,
      agentId: f.agent.id,
      wakeupRequestId: f.wake.id,
      status: "failed",
      runtimeMode: "legacy",
    }).returning();
    const [recoveryRun] = await db.update(heartbeatRuns).set({
      retryOfRunId: priorRun!.id,
      scheduledRetryReason: "transient_failure",
      contextSnapshot: { wakeReason: "issue_continuation_needed" },
    }).where(eq(heartbeatRuns.id, f.run.id)).returning();

    await f.completion.failRunSetup({ ...f.setup(makeError()), run: recoveryRun! });
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: expectedCode });
    expect(continuesAutomatically(failed!)).toBe(false);
    expect(agentRunFailureCause({ errorCode: failed!.errorCode, providerFailureCategory: null })).toBe("missing_access");
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();

    const [sqlRow] = await db
      .select({
        continues: sql<boolean>`coalesce(${continuesAutomaticallySql("heartbeat_runs")}, false)`,
        setupBeforeWork: sql<boolean>`coalesce(${setupFailureBeforeProviderWorkSql("heartbeat_runs")}, false)`,
      })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, f.run.id));
    expect(sqlRow).toEqual({ continues: false, setupBeforeWork: false });
  });

  it("classifies stale task workspace binding denials as non-retryable task_workspace_binding_unavailable", async () => {
    const f = await fixture();
    await f.completion.failRunSetup(f.setup(forbidden(
      "Task workspace binding is unavailable",
      { code: "task_workspace_binding_unavailable" },
    )));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: "task_workspace_binding_unavailable" });
    expect(continuesAutomatically(failed!)).toBe(false);
    expect(agentRunFailureCause({ errorCode: failed!.errorCode, providerFailureCategory: null })).toBe("task_changed");
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  it.each([
    ["direct", (err: Error) => err],
    ["wrapped", (err: Error) => new Error("Remote prepare failed", { cause: err })],
  ] as const)("classifies %s RemoteWorkspaceOperationError git=auth_failed as non-retryable github_auth_required", async (_label, wrap) => {
    const f = await fixture();
    const err = wrap(new RemoteWorkspaceOperationError(
      "remote_workspace_operation_failed: operation=prepare exit=1; remote_workspace_prepare_failed: stage=clone git=auth_failed exit=128 program=git",
      { repoUrl: "https://user:secret@github.com/acme/private-repo.git?ref=main#frag" },
    ));
    await f.completion.failRunSetup(f.setup(err));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({
      status: "failed",
      errorCode: "github_auth_required",
      resultJson: expect.objectContaining({
        connectionFailure: {
          schemaVersion: 1,
          provider: "git",
          operation: "clone",
          reason: "authentication_failed",
        },
        repoUrl: "https://github.com/acme/private-repo.git",
      }),
    });
    expect(isGitHubWorkspaceCloneAuthFailure({
      resultJson: failed!.resultJson as Record<string, unknown>,
      contextSnapshot: failed!.contextSnapshot as Record<string, unknown>,
    })).toBe(true);
    expect(continuesAutomatically(failed!)).toBe(false);
    expect(agentRunFailureCause({ errorCode: failed!.errorCode, providerFailureCategory: null })).toBe("missing_access");
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  it.each([
    ["direct", (err: Error) => err],
    ["wrapped", (err: Error) => new Error("Remote prepare failed", { cause: err })],
  ] as const)("classifies %s RemoteWorkspaceOperationError git=network as retryable provider_transport_failed", async (_label, wrap) => {
    const f = await fixture();
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "not_scheduled", reason: "Fixture scheduler boundary", issueId: null });
    const err = wrap(new RemoteWorkspaceOperationError(
      "remote_workspace_operation_failed: operation=prepare exit=1; remote_workspace_prepare_failed: stage=clone git=network exit=128 program=git",
    ));
    await f.completion.failRunSetup(f.setup(err));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: "provider_transport_failed" });
    expect(continuesAutomatically(failed!)).toBe(true);
    expect(agentRunFailureCause({ errorCode: failed!.errorCode, providerFailureCategory: null })).toBe("provider_error");
    expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent);
  });

  it("keeps sandbox disk-full precedence when a RemoteWorkspaceOperationError reports both disk=full and git=network", async () => {
    const f = await fixture();
    const err = new RemoteWorkspaceOperationError(
      "remote_workspace_operation_failed: operation=prepare exit=1; remote_workspace_prepare_failed: stage=clone disk=full git=network exit=128 program=git",
    );
    await f.completion.failRunSetup(f.setup(err));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: "sandbox_disk_full" });
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  it("keeps sandbox disk-full precedence and omits connectionFailure when a RemoteWorkspaceOperationError reports both disk=full and git=auth_failed", async () => {
    const f = await fixture();
    const err = new RemoteWorkspaceOperationError(
      "remote_workspace_operation_failed: operation=prepare exit=1; remote_workspace_prepare_failed: stage=clone disk=full git=auth_failed exit=128 program=git",
      { repoUrl: "https://github.com/acme/private-repo.git" },
    );
    await f.completion.failRunSetup(f.setup(err));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: "sandbox_disk_full" });
    expect((failed?.resultJson as Record<string, unknown> | null)?.connectionFailure).toBeUndefined();
    expect((failed?.resultJson as Record<string, unknown> | null)?.repoUrl).toBeUndefined();
    expect(isGitHubWorkspaceCloneAuthFailure({
      resultJson: failed!.resultJson as Record<string, unknown>,
      contextSnapshot: failed!.contextSnapshot as Record<string, unknown>,
    })).toBe(false);
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  it("does not classify non-auth, non-network RemoteWorkspaceOperationError as github_auth_required or provider_transport_failed", async () => {
    const f = await fixture();
    const err = new RemoteWorkspaceOperationError(
      "remote_workspace_operation_failed: operation=prepare exit=1; remote_workspace_prepare_failed: stage=checkout_ref git=ref_not_found exit=128 program=git",
    );
    await f.completion.failRunSetup(f.setup(err));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: "setup_failed" });
  });

  it.each([
    ["direct", (err: Error) => err],
    ["wrapped", (err: Error) => new Error("Workspace preparation failed", { cause: err })],
  ] as const)("classifies %s plugin_workspace_lifecycle_changed 409 in failRunSetup as retryable task_changed", async (_label, wrap) => {
    const f = await fixture();
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "not_scheduled", reason: "Fixture scheduler boundary", issueId: null });
    const err = wrap(conflict("Workspace lifecycle changed; reopen before preparing", { code: "plugin_workspace_lifecycle_changed" }));
    await f.completion.failRunSetup(f.setup(err));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: "plugin_workspace_lifecycle_changed" });
    expect(continuesAutomatically(failed!)).toBe(true);
    expect(agentRunFailureCause({ errorCode: failed!.errorCode, providerFailureCategory: null })).toBe("task_changed");
    expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent);
  });

  it.each([
    ["direct", (err: Error) => err],
    ["wrapped", (err: Error) => new Error("Workspace preparation failed", { cause: err })],
  ] as const)("classifies %s remote_workspace_authority_changed in failRunSetup as retryable task_changed", async (_label, wrap) => {
    const f = await fixture();
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "not_scheduled", reason: "Fixture scheduler boundary", issueId: null });
    const err = wrap(new Error("remote_workspace_authority_changed"));
    await f.completion.failRunSetup(f.setup(err));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: "remote_workspace_authority_changed" });
    expect(continuesAutomatically(failed!)).toBe(true);
    expect(agentRunFailureCause({ errorCode: failed!.errorCode, providerFailureCategory: null })).toBe("task_changed");
    expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent);
  });

  it("classifies retryable WorkspaceProviderFailureError with reason=null in failRunSetup as workspace_storage_incomplete", async () => {
    const f = await fixture();
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "not_scheduled", reason: "Fixture scheduler boundary", issueId: null });
    const err = new WorkspaceProviderFailureError({
      kind: "provider",
      reason: null,
      retryable: true,
      message: "Workspace storage provider reported a failure; retry the same workspace",
    });
    await f.completion.failRunSetup(f.setup(err));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({
      status: "failed",
      errorCode: "workspace_storage_incomplete",
      resultJson: { workspaceProviderFailure: { kind: "provider", reason: null, retryable: true } },
    });
    expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent);
  });

  it("classifies retryable plugin lease-cleanup pluginTaskError in failRunSetup as plugin_task_operation_unavailable", async () => {
    const f = await fixture();
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "not_scheduled", reason: "Fixture scheduler boundary", issueId: null });
    const cleanupErr = Object.assign(
      new Error("Plugin Runner termination is unconfirmed; the saved lease requires cleanup"),
      {
        pluginTaskError: {
          operation: "complete" as const,
          rpcErrorCode: "worker_error" as const,
          cause: "worker_exception" as const,
          retryable: true,
        },
      },
    );
    const outer = new EnvironmentRunError(
      "lease_acquire_failed",
      'Failed to acquire lease for environment "Sandbox" (plugin): Plugin Runner termination is unconfirmed; the saved lease requires cleanup',
      { cause: cleanupErr },
    );
    await f.completion.failRunSetup(f.setup(outer));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({
      status: "failed",
      errorCode: "plugin_task_operation_unavailable",
      resultJson: {
        pluginTaskError: {
          operation: "complete",
          rpcErrorCode: "worker_error",
          cause: "worker_exception",
          retryable: true,
        },
      },
    });
    expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent);
  });

  it("classifies non-retryable pluginTaskError in failRunSetup as permanent plugin_task_operation_failed", async () => {
    const f = await fixture();
    const cleanupErr = Object.assign(
      new Error("Plugin Runner termination is unconfirmed; the saved lease requires cleanup"),
      {
        pluginTaskError: {
          operation: "status" as const,
          rpcErrorCode: "capability_denied" as const,
          cause: "capability_denied" as const,
          retryable: false,
        },
      },
    );
    const outer = new EnvironmentRunError("lease_acquire_failed", "Failed to acquire lease", { cause: cleanupErr });
    await f.completion.failRunSetup(f.setup(outer));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: "plugin_task_operation_failed" });
    expect(continuesAutomatically(failed!)).toBe(false);
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  it("classifies environment_inactive EnvironmentRunError as configuration_incomplete", async () => {
    const f = await fixture();
    const envErr = new EnvironmentRunError("environment_inactive", 'Environment "Paperclip Sandbox" is not active (status: archived).', {
      environmentId: "env-archived-123",
    });
    await f.completion.failRunSetup(f.setup(envErr));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({
      status: "failed",
      errorCode: "configuration_incomplete",
      resultJson: {
        configurationIncomplete: {
          reason: "environment_inactive",
          environmentId: "env-archived-123",
        },
      },
    });
  });

  it("classifies environment_not_found EnvironmentRunError as configuration_incomplete", async () => {
    const f = await fixture();
    const envErr = new EnvironmentRunError("environment_not_found", 'Environment "env-missing-123" not found.', {
      environmentId: "env-missing-123",
    });
    await f.completion.failRunSetup(f.setup(envErr));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({
      status: "failed",
      errorCode: "configuration_incomplete",
      resultJson: {
        configurationIncomplete: {
          reason: "environment_not_found",
          environmentId: "env-missing-123",
        },
      },
    });
  });

  it.each(["legacy", "native"] as const)("classifies upstream HTTP 502 JsonRpcCallError in failRunSetup (%s) as environment_provider_unavailable", async (runtimeMode) => {
    const f = await fixture({ runtimeMode });
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "not_scheduled", reason: "Fixture scheduler boundary", issueId: null });
    const rpc502 = new JsonRpcCallError({
      code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
      message: "Request failed with status code 502",
    });
    await f.completion.failRunSetup(f.setup(rpc502));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({
      status: "failed",
      errorCode: "environment_provider_unavailable",
      resultJson: {
        providerFailure: {
          phase: "startup",
          category: "overloaded",
          httpStatus: 502,
          retryability: "transient",
        },
      },
    });
  });

  it("classifies workspace_realization_failed EnvironmentRunError wrapping HTTP 502 JsonRpcCallError as environment_provider_unavailable", async () => {
    const f = await fixture();
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "not_scheduled", reason: "Fixture scheduler boundary", issueId: null });
    const rpc502 = new JsonRpcCallError({
      code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
      message: "Request failed with status code 502",
    });
    const wrapped = new EnvironmentRunError("workspace_realization_failed", "Failed to realize workspace", { cause: rpc502 });
    await f.completion.failRunSetup(f.setup(wrapped));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({
      status: "failed",
      errorCode: "environment_provider_unavailable",
      resultJson: {
        providerFailure: {
          phase: "startup",
          category: "overloaded",
          httpStatus: 502,
          retryability: "transient",
        },
      },
    });
  });

  it("retries a run whose managed sandbox Paperclip archived while its provider was down, and defers Sentry", async () => {
    const f = await fixture();
    vi.mocked(reportRunFailure).mockClear();
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "scheduled" } as never);
    const inactive = new EnvironmentRunError("environment_inactive", 'Environment "Paperclip Sandbox (Legacy)" is not active (status: archived).', {
      environmentId: "env-managed", driver: "sandbox",
    });
    const error = new EnvironmentProviderUnavailableError({
      environmentId: "env-managed", environmentName: "Paperclip Sandbox (Legacy)", driver: "sandbox",
      evidence: { reason: "provider_unavailable_archived" }, cause: inactive,
    });

    await f.completion.failRunSetup(f.setup(error));

    expect(await read(f.run.id)).toMatchObject({
      status: "failed",
      errorCode: "environment_provider_unavailable",
      resultJson: {
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
        environmentProvider: { environmentId: "env-managed", environmentName: "Paperclip Sandbox (Legacy)" },
        providerFailure: { phase: "startup", retryability: "transient", providerCode: "provider_unavailable_archived" },
      },
    });
    expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent);
    expect(f.deps.setRunStatusIfRunning.mock.calls.find(call => call[1] === "failed")?.[3])
      .toMatchObject({ phase: "setup", environmentProviderRetry: "pending" });
    expect(reportRunFailure).toHaveBeenCalledWith(db, expect.objectContaining({ id: f.run.id, errorCode: "environment_provider_unavailable" }),
      expect.objectContaining({ phase: "setup", environmentProviderRetry: "scheduled" }));
  });

  it("keeps an operator-archived environment a permanent setup failure", async () => {
    const f = await fixture();
    await f.completion.failRunSetup(f.setup(new EnvironmentRunError("environment_inactive",
      'Environment "Team sandbox" is not active (status: archived).', { environmentId: "env-user", driver: "sandbox" })));
    expect(await read(f.run.id)).toMatchObject({
      status: "failed",
      errorCode: "configuration_incomplete",
      resultJson: {
        configurationIncomplete: {
          reason: "environment_inactive",
          environmentId: "env-user",
        },
      },
    });
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  it("does not classify non-transient HTTP 400 JsonRpcCallError in failRunSetup as environment_provider_unavailable", async () => {
    const f = await fixture();
    const rpc400 = new JsonRpcCallError({
      code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
      message: "Request failed with status code 400",
      data: { httpStatus: 400 },
    });
    await f.completion.failRunSetup(f.setup(rpc400));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: "setup_failed" });
  });

  it("classifies ephemeral_execution_configuration_required 422 as non-retryable permanent missing_access", async () => {
    const f = await fixture();
    await f.completion.failRunSetup(f.setup(unprocessable(
      "Volume-free servers require native Paperclip Runner execution with remote workspace storage.",
      { code: "ephemeral_execution_configuration_required" },
    )));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: "ephemeral_execution_configuration_required" });
    expect(continuesAutomatically(failed!)).toBe(false);
    expect(agentRunFailureCause({ errorCode: failed!.errorCode, providerFailureCategory: null })).toBe("missing_access");
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  it("classifies codex_auth_required 422 in failRun as non-retryable missing_access instead of adapter_failed", async () => {
    const f = await fixture({ runtimeMode: "native" });
    const err = unprocessable(
      "The selected AI connection does not provide Codex credentials (auth.json is missing). Connect an OpenAI or Codex account, then retry.",
      { code: "codex_auth_required" },
    );
    await f.completion.failRun(f.failure(err));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({ status: "failed", errorCode: "codex_auth_required" });
    expect(continuesAutomatically(failed!)).toBe(false);
    expect(agentRunFailureCause({ errorCode: failed!.errorCode, providerFailureCategory: null })).toBe("missing_access");
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  it("classifies runner_remote_artifact_platform_mismatch as a permanent terminal failure instead of retryable native_session_interrupted", () => {
    const err = new Error(
      "runner_remote_artifact_platform_mismatch: configure PAPERCLIP_RUNNER_REMOTE_BINARY_PATH for the remote OS and architecture",
    );
    const sourceCode = nativeSessionFailureSourceCode(err);
    expect(sourceCode).toBe("runner_remote_artifact_platform_mismatch");
    expect(nativeSessionFailureDisposition(1, new Date(), sourceCode)).toEqual({
      phase: "terminal_failure",
      failureCode: "runner_remote_artifact_platform_mismatch",
      nextAttemptAt: null,
    });
    expect(continuesAutomatically({
      status: "failed",
      errorCode: sourceCode,
      error: err.message,
      retryOfRunId: null,
      scheduledRetryReason: null,
      contextSnapshot: { wakeReason: "issue_assigned" },
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
    })).toBe(false);
    expect(agentRunFailureCause({ errorCode: sourceCode, providerFailureCategory: null })).toBe("missing_access");
  });

  it("classifies runner_remote_codex_artifact_unavailable as a permanent terminal failure with missing_access cause", () => {
    const err = new Error(
      "runner_remote_codex_artifact_unavailable: install codex in the sandbox image or configure PAPERCLIP_RUNNER_REMOTE_CODEX_NPM_SPEC",
    );
    const sourceCode = nativeSessionFailureSourceCode(err);
    expect(sourceCode).toBe("runner_remote_codex_artifact_unavailable");
    expect(nativeSessionFailureDisposition(1, new Date(), sourceCode)).toEqual({
      phase: "terminal_failure",
      failureCode: "runner_remote_codex_artifact_unavailable",
      nextAttemptAt: null,
    });
    expect(continuesAutomatically({
      status: "failed",
      errorCode: sourceCode,
      error: err.message,
      retryOfRunId: null,
      scheduledRetryReason: null,
      contextSnapshot: { wakeReason: "issue_assigned" },
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
    })).toBe(false);
    expect(agentRunFailureCause({ errorCode: sourceCode, providerFailureCategory: null })).toBe("missing_access");
  });

  it.each([
    "runner_remote_artifact_verification_failed",
    "runner_remote_artifact_verification_failed: build metadata check failed (exitCode=126; timedOut=false; stderr=Exec format error)",
  ])("classifies %s as a permanent terminal failure instead of retryable native_session_interrupted", (message) => {
    const err = new Error(message);
    const sourceCode = nativeSessionFailureSourceCode(err);
    expect(sourceCode).toBe("runner_remote_artifact_verification_failed");
    expect(nativeSessionFailureDisposition(1, new Date(), sourceCode)).toEqual({
      phase: "terminal_failure",
      failureCode: "runner_remote_artifact_verification_failed",
      nextAttemptAt: null,
    });
    expect(continuesAutomatically({
      status: "failed",
      errorCode: sourceCode,
      error: err.message,
      retryOfRunId: null,
      scheduledRetryReason: null,
      contextSnapshot: { wakeReason: "issue_assigned" },
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
    })).toBe(false);
    expect(agentRunFailureCause({ errorCode: sourceCode, providerFailureCategory: null })).toBe("platform_error");
  });

  it.each([
    "runner_remote_artifact_verification_timed_out: build metadata check timed out (exitCode=null; timedOut=true)",
    "runner_remote_artifact_verification_failed: build metadata check failed (exitCode=null; timedOut=true)",
  ])("keeps remote artifact verification timeouts retryable (%s)", (message) => {
    const sourceCode = nativeSessionFailureSourceCode(new Error(message));
    expect(sourceCode).toBe("native_session_interrupted");
    expect(nativeSessionFailureDisposition(1, new Date(), sourceCode)).toMatchObject({
      phase: "retryable_failure",
      failureCode: "native_session_interrupted",
    });
  });

  it("classifies pre-claim staged attachment refusals in failRun as runner_harness_state_mismatch and settles the matching recovery claim", async () => {
    const f = await fixture({ runtimeMode: "native" });
    const [issue] = await db.insert(issues).values({
      companyId: f.run.companyId,
      title: "Staged attachment restart refusal",
      assigneeAgentId: f.agent.id,
      status: "in_progress",
    }).returning();
    await db.update(heartbeatRuns).set({ nativeIssueId: issue!.id, nativePhase: "observed" }).where(eq(heartbeatRuns.id, f.run.id));
    const claim = {
      kind: "reattach_remote_runner" as const,
      runId: f.run.id,
      leaseOwner: `restart-recovery:${randomUUID()}`,
      controllerGeneration: 2,
      providerAttempt: 1,
      restartKind: "hard" as const,
      recoveryRequestId: null,
      remote: { providerLeaseId: "old-sandbox-lease", remoteCwd: "/workspace" },
    };
    await db.insert(nativeRunFinalizations).values({
      runId: f.run.id,
      companyId: f.run.companyId,
      issueId: issue!.id,
      phase: "observed",
      attempt: claim.providerAttempt,
      leaseOwner: claim.leaseOwner,
      leaseExpiresAt: new Date(Date.now() + 20 * 60_000),
      controllerGeneration: claim.controllerGeneration,
      recoveryState: "awaiting_runner_reattach",
      nextAttemptAt: new Date(Date.now() + 30_000),
      controlDeadlineAt: new Date(Date.now() + 60_000),
    });
    await f.completion.failRun({
      ...f.failure(nativeStagedAttachmentRefusal({ check: "restart_proof", refusedBy: ["sandbox_replaced"] })),
      issueId: issue!.id,
      nativeRestartRecovery: claim,
    });
    expect(await read(f.run.id)).toMatchObject({
      status: "failed",
      errorCode: "runner_harness_state_mismatch",
      nativePhase: "terminal_failure",
      executionControlDeadlineAt: null,
    });
    const [coordinator] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.run.id));
    expect(coordinator).toMatchObject({
      phase: "terminal_failure",
      failureCode: "runner_harness_state_mismatch",
      recoveryState: "blocked",
      leaseOwner: null,
      leaseExpiresAt: null,
      nextAttemptAt: null,
      controlDeadlineAt: null,
      failureDetail: {
        originalFailureCode: "runner_harness_state_mismatch",
        recoverable: false,
        stagedAttachment: { check: "restart_proof", refusedBy: ["sandbox_replaced"] },
        nextAction: expect.stringContaining("staged Runner attachment"),
      },
    });
    const actions = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issue!.id));
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      status: "active",
      kind: "active_run_watchdog",
      ownerType: "board",
      ownerAgentId: null,
      returnOwnerAgentId: f.agent.id,
      cause: "runner_harness_state_mismatch",
      wakePolicy: null,
      nextAction: expect.stringContaining("staged Runner attachment"),
      evidence: {
        runId: f.run.id,
        coordinatorAttempt: claim.providerAttempt,
        sourceFailureCode: "runner_harness_state_mismatch",
        stagedAttachment: { check: "restart_proof", refusedBy: ["sandbox_replaced"] },
      },
    });
    expect(f.deps.releaseIssueExecutionAndPromote).toHaveBeenCalledWith(
      expect.objectContaining({ id: f.run.id }),
      expect.objectContaining({ suppressImmediateRecovery: true }),
    );
  });

  it("settles an unclaimed retryable_failure coordinator on staged attachment refusal without stealing another lease", async () => {
    const unclaimed = await fixture({ runtimeMode: "native" }, `UNC${randomUUID().slice(0, 6)}`);
    const [unclaimedIssue] = await db.insert(issues).values({ companyId: unclaimed.run.companyId, title: "Unclaimed retryable refusal" }).returning();
    await db.update(heartbeatRuns).set({ nativeIssueId: unclaimedIssue!.id, nativePhase: "retryable_failure" }).where(eq(heartbeatRuns.id, unclaimed.run.id));
    await db.insert(nativeRunFinalizations).values({
      runId: unclaimed.run.id,
      companyId: unclaimed.run.companyId,
      issueId: unclaimedIssue!.id,
      phase: "retryable_failure",
      attempt: 1,
      leaseOwner: null,
      nextAttemptAt: new Date(Date.now() + 30_000),
      recoveryState: "resuming_session",
    });
    await unclaimed.completion.failRun({
      ...unclaimed.failure(nativeStagedAttachmentRefusal({ check: "remote_runner_state", refusedBy: ["warm_transition_unproven"] })),
      issueId: unclaimedIssue!.id,
    });
    const [settled] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, unclaimed.run.id));
    expect(settled).toMatchObject({
      phase: "terminal_failure",
      failureCode: "runner_harness_state_mismatch",
      recoveryState: "blocked",
      leaseOwner: null,
      nextAttemptAt: null,
    });

    const otherOwned = await fixture({ runtimeMode: "native" }, `OWN${randomUUID().slice(0, 6)}`);
    const [ownedIssue] = await db.insert(issues).values({ companyId: otherOwned.run.companyId, title: "Other owner held" }).returning();
    await db.update(heartbeatRuns).set({ nativeIssueId: ownedIssue!.id, nativePhase: "observed" }).where(eq(heartbeatRuns.id, otherOwned.run.id));
    const otherLeaseOwner = `other-owner:${randomUUID()}`;
    await db.insert(nativeRunFinalizations).values({
      runId: otherOwned.run.id,
      companyId: otherOwned.run.companyId,
      issueId: ownedIssue!.id,
      phase: "observed",
      attempt: 1,
      leaseOwner: otherLeaseOwner,
      leaseExpiresAt: new Date(Date.now() + 20 * 60_000),
      controllerGeneration: 3,
      recoveryState: "awaiting_runner_reattach",
    });
    await otherOwned.completion.failRun({
      ...otherOwned.failure(nativeStagedAttachmentRefusal({ check: "restart_proof", refusedBy: ["sandbox_replaced"] })),
      issueId: ownedIssue!.id,
    });
    const [untouched] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, otherOwned.run.id));
    expect(untouched).toMatchObject({
      phase: "observed",
      leaseOwner: otherLeaseOwner,
      failureCode: null,
    });
  });

  it("routes pre-turn native plugin storage_pending failures through bounded workspace_storage_pending retry", async () => {
    const f = await fixture({ runtimeMode: "native" });
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "not_scheduled", reason: "Fixture scheduler boundary", issueId: null });
    const pluginError = Object.assign(
      new Error("Project storage is still being prepared; retry the same workspace shortly"),
      {
        data: workspaceOperationErrorData(new PluginWorkspaceOperationError("storage_pending")),
        pluginTaskError: {
          operation: "prepare" as const,
          rpcErrorCode: "worker_error" as const,
          workspaceFailureReason: "storage_pending" as const,
        },
      },
    );
    expect(nativeSessionFailureSourceCode(pluginError)).toBe("workspace_storage_pending");
    await f.completion.failRun(f.failure(pluginError));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({
      status: "failed",
      errorCode: "workspace_storage_pending",
      error: "Project storage is still being prepared; retry the same workspace shortly",
      resultJson: {
        pluginTaskError: {
          operation: "prepare",
          rpcErrorCode: "worker_error",
          workspaceFailureReason: "storage_pending",
        },
        workspaceProviderFailure: {
          kind: "provider",
          reason: "storage_pending",
          retryable: true,
        },
      },
    });
    expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent);
  });

  it("routes pre-turn native plugin runtime_updating failures through WORKSPACE_RUNTIME_UPDATING_RETRY", async () => {
    const f = await fixture({ runtimeMode: "native" });
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "not_scheduled", reason: "Fixture scheduler boundary", issueId: null });
    const pluginError = Object.assign(
      new Error("The selected runtime is updating; retry the same workspace after the update"),
      {
        data: workspaceOperationErrorData(new PluginWorkspaceOperationError("runtime_updating")),
        pluginTaskError: {
          operation: "prepare" as const,
          rpcErrorCode: "worker_error" as const,
          workspaceFailureReason: "runtime_updating" as const,
        },
      },
    );
    expect(nativeSessionFailureSourceCode(pluginError)).toBe("workspace_runtime_updating");
    await f.completion.failRun(f.failure(pluginError));
    expect(await read(f.run.id)).toMatchObject({
      status: "failed",
      errorCode: "workspace_runtime_updating",
    });
    expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(
      expect.objectContaining({ id: f.run.id }),
      f.agent,
      WORKSPACE_RUNTIME_UPDATING_RETRY,
    );
  });

  it.each([
    ["an unavailable Runner identity", new Error("Runner identity unavailable")],
    ["an unreachable execution host", Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })],
    ["another 422", unprocessable("Select a saved AI account", { code: "ai_connection_busy" })],
  ])("does not report %s as a project authentication conflict", async (_name, error) => {
    const f = await fixture();
    const classified = classifyManagedProjectAuthFailure(error, f.agent.id);
    expect(classified).toBe(error);
    await f.completion.failRunSetup(f.setup(classified));
    const failed = await read(f.run.id);
    expect(failed.errorCode).not.toBe("configuration_incomplete");
    expect(failed.resultJson).not.toHaveProperty("configurationIncomplete");
  });

  it("routes a lease acquisition refused by a stopped provider worker through bounded bootstrap recovery", async () => {
    const f = await fixture();
    const refusal = new PluginWorkerUnavailableError({ pluginId: "plugin-1", workerStatus: null,
      message: 'Sandbox provider "daytona" is installed via plugin "paperclip.daytona-sandbox-provider", but its worker is not running.' });
    const wrapped = new EnvironmentRunError("lease_acquire_failed",
      `Failed to acquire lease for environment "Paperclip Sandbox" (sandbox): ${refusal.message}`, { cause: refusal });
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "not_scheduled", reason: "Fixture scheduler boundary", issueId: null });
    await f.completion.failRunSetup(f.setup(wrapped));
    expect(await read(f.run.id)).toMatchObject({ status: "failed", errorCode: "plugin_worker_unavailable",
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } });
    expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent);
  });

  it.each(["fresh", "started"] as const)("routes a %s plugin task cleanup-pending lease failure through bounded bootstrap recovery only before dispatch", async scenario => {
    const f = await fixture();
    const cleanupErr = new PluginRunnerTaskCleanupPendingError({
      message: "Plugin Runner termination is unconfirmed; the saved lease requires cleanup",
      cleanupDiagnostic: { stage: "complete", terminationConfirmed: true, reason: "credential_writeback_failed" },
      pluginTaskError: { operation: "complete" },
    });
    const wrapped = new EnvironmentRunError("lease_acquire_failed",
      `Failed to acquire lease for environment "Paperclip Sandbox" (plugin): ${cleanupErr.message}`, { cause: cleanupErr });
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "not_scheduled", reason: "Fixture scheduler boundary", issueId: null });
    await f.completion.failRunSetup(f.setup(wrapped, scenario === "started"));
    expect(await read(f.run.id)).toMatchObject({
      status: "failed",
      errorCode: scenario === "fresh" ? "plugin_runner_task_cleanup_pending" : "setup_failed",
    });
    if (scenario === "fresh") {
      expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent);
    } else {
      expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
    }
  });

  it.each(["scheduled", "not_scheduled", "scheduler_failed", "interaction_scheduled"] as const)(
    "reports a plugin task cleanup-pending lease failure only after its retry decision: %s", async scenario => {
      const f = await fixture(scenario === "interaction_scheduled" ? { contextSnapshot: { interactionId: "interaction-1",
        interactionStatus: "answered", interactionKind: "ask_user_questions", mutation: "interaction", wakeReason: "issue_commented" } } : {});
      vi.mocked(reportRunFailure).mockClear();
      const scheduled = { outcome: "scheduled" } as never;
      if (scenario === "scheduler_failed") f.deps.scheduleBoundedRetryForRun.mockRejectedValueOnce(new Error("fixture scheduler failure"));
      else if (scenario === "interaction_scheduled") f.deps.scheduleInteractionContinuationInfrastructureRetryIfEligible.mockResolvedValueOnce(scheduled);
      else f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce(scenario === "not_scheduled"
        ? { outcome: "not_scheduled", reason: "Fixture scheduler boundary", issueId: null } : scheduled);
      const cleanupErr = new PluginRunnerTaskCleanupPendingError({
        message: "Plugin Runner termination is unconfirmed; the saved lease requires cleanup",
        cleanupDiagnostic: { reason: "release_cleanup_failed" },
      });
      const error = new EnvironmentRunError("lease_acquire_failed",
        `Failed to acquire lease for environment "Paperclip Sandbox" (plugin): ${cleanupErr.message}`, { cause: cleanupErr });
      await f.completion.failRunSetup(f.setup(error));
      const failed = await read(f.run.id);
      expect(failed).toMatchObject({ status: "failed", errorCode: "plugin_runner_task_cleanup_pending",
        resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } });
      expect(failedPreparationOwnsBoundedRetry(failed)).toBe(scenario !== "interaction_scheduled");
      const write = f.deps.setRunStatusIfRunning.mock.calls.find(call => call[1] === "failed");
      expect(write?.[3]).toMatchObject({ phase: "setup", pluginTaskCleanupRetry: "pending" });
      expect(reportRunFailure).toHaveBeenCalledOnce();
      expect(reportRunFailure).toHaveBeenCalledWith(db,
        expect.objectContaining({ id: f.run.id, status: "failed", errorCode: "plugin_runner_task_cleanup_pending" }),
        expect.objectContaining({ phase: "setup", error,
          pluginTaskCleanupRetry: scenario === "scheduled" || scenario === "interaction_scheduled" ? "scheduled" : "not_scheduled" }));
    });

  it.each(["retried", "exhausted", "refused", "started", "in progress"] as const)("names a %s saved workspace restore failure and leaves recovery", async scenario => {
    const f = await fixture();
    const [issue] = await db.insert(issues).values({ companyId: f.run.companyId, title: "Parent task", status: scenario === "in progress" ? "in_progress" : "blocked",
      assigneeAgentId: f.agent.id }).returning();
    await db.update(heartbeatRuns).set({ issueId: issue.id, contextSnapshot: { issueId: issue.id } }).where(eq(heartbeatRuns.id, f.run.id));
    const sandboxCause = scenario === "refused"
      ? "remote_workspace_operation_failed: operation=restore exit=1; remote_workspace_restore_failed: stage=inspect_root reason=occupied_root"
      : "remote_workspace_operation_failed: operation=restore exit=1; remote_workspace_restore_failed: stage=extract code=EIO exit=1";
    const error = new RemoteWorkspaceRestoreError("sandbox_restore", scenario !== "refused", new RemoteWorkspaceOperationError(sandboxCause));
    if (scenario === "retried") f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "scheduled" } as never);
    else f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "retry_exhausted", attempt: 3, maxAttempts: 2 } as never);
    await f.completion.failRunSetup(f.setup(error, scenario === "started"));
    const failed = await read(f.run.id);
    // The run names the restore step and the sandbox step instead of a bare exit status.
    expect(failed.error).toBe(`remote_workspace_restore_failed: step=sandbox_restore; ${sandboxCause}`);
    const actions = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issue.id));
    if (scenario === "started") {
      expect(failed.errorCode).toBe("setup_failed");
      expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
      // Started work keeps its existing reconciliation path.
      expect(actions.filter(action => action.cause === "remote_workspace_restore_failed")).toHaveLength(0);
      return;
    }
    expect(failed).toMatchObject({ status: "failed", errorCode: "remote_workspace_restore_failed" });
    expect(failed.resultJson).toMatchObject({ executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
      remoteWorkspaceRestore: { step: "sandbox_restore", retryable: scenario !== "refused" } });
    if (scenario === "refused") expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
    else expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent);
    // Stranded-work recovery owns scanned statuses; a retry owns the next step.
    if (scenario === "retried" || scenario === "in progress") { expect(actions).toHaveLength(0); return; }
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ status: "active", ownerType: "board", cause: "remote_workspace_restore_failed",
      kind: "stranded_assigned_issue", returnOwnerAgentId: f.agent.id });
    expect(actions[0]!.evidence).toMatchObject({ runId: f.run.id, restoreFailure: failed.error });
    expect(actions[0]!.nextAction).toContain("The saved version was kept");
  });

  it("keeps an active recovery action that another writer created for the task", async () => {
    const f = await fixture();
    const [issue] = await db.insert(issues).values({ companyId: f.run.companyId, title: "Parent task", status: "blocked",
      assigneeAgentId: f.agent.id }).returning();
    await db.update(heartbeatRuns).set({ issueId: issue.id, contextSnapshot: { issueId: issue.id } }).where(eq(heartbeatRuns.id, f.run.id));
    const [existing] = await db.insert(issueRecoveryActions).values({ companyId: f.run.companyId, sourceIssueId: issue.id,
      kind: "active_run_watchdog", status: "active", ownerType: "board", cause: "other_failure", fingerprint: "other",
      evidence: { runId: "other-run" }, nextAction: "Handle the other failure.", attemptCount: 1 }).returning();
    const error = new RemoteWorkspaceRestoreError("sandbox_restore", false, new RemoteWorkspaceOperationError(
      "remote_workspace_operation_failed: operation=restore exit=1; remote_workspace_restore_failed: stage=inspect_root reason=occupied_root"));
    await f.completion.failRunSetup(f.setup(error));
    expect((await read(f.run.id)).errorCode).toBe("remote_workspace_restore_failed");
    const actions = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issue.id));
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ id: existing.id, cause: "other_failure", fingerprint: "other", nextAction: "Handle the other failure.",
      attemptCount: 1, evidence: { runId: "other-run" } });
  });

  it.each([
    {
      label: "HTTP 502 JsonRpcCallError",
      cause: () => new JsonRpcCallError({ code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR, message: "Request failed with status code 502" }),
      expectedCategory: "overloaded",
      expectedHttpStatus: 502,
    },
    {
      label: "PLUGIN_RPC_ERROR_CODES.TIMEOUT JsonRpcCallError",
      cause: () => new JsonRpcCallError({ code: PLUGIN_RPC_ERROR_CODES.TIMEOUT, message: 'RPC call "environmentSyncIn" timed out after 300000ms' }),
      expectedCategory: "timeout",
      expectedHttpStatus: undefined,
    },
  ] as const)("classifies retryable RemoteWorkspaceRestoreError wrapping $label as environment_provider_unavailable and defers Sentry reporting", async ({ cause, expectedCategory, expectedHttpStatus }) => {
    const f = await fixture();
    const [issue] = await db.insert(issues).values({
      companyId: f.run.companyId,
      title: "Restore outage task",
      status: "blocked",
      assigneeAgentId: f.agent.id,
    }).returning();
    await db.update(heartbeatRuns).set({ issueId: issue.id, contextSnapshot: { issueId: issue.id } }).where(eq(heartbeatRuns.id, f.run.id));
    vi.mocked(reportRunFailure).mockClear();
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "scheduled" } as never);
    const error = new RemoteWorkspaceRestoreError("sandbox_restore", true, cause());

    await f.completion.failRunSetup(f.setup(error));

    const failed = await read(f.run.id);
    expect(failed).toMatchObject({
      status: "failed",
      errorCode: "environment_provider_unavailable",
      resultJson: {
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
        remoteWorkspaceRestore: { step: "sandbox_restore", retryable: true },
        providerFailure: {
          phase: "startup",
          category: expectedCategory,
          retryability: "transient",
          ...(expectedHttpStatus !== undefined ? { httpStatus: expectedHttpStatus } : {}),
        },
      },
    });
    expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent);
    expect(f.deps.finalizeAgentStatus).toHaveBeenCalledWith(f.agent.id, "failed", expect.any(String), expect.objectContaining({ keepIdleOnFailure: true }));
    expect(await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issue.id))).toHaveLength(0);
    const write = f.deps.setRunStatusIfRunning.mock.calls.find(call => call[1] === "failed");
    expect(write?.[3]).toMatchObject({ phase: "setup", environmentProviderRetry: "pending" });
    expect(reportRunFailure).toHaveBeenCalledWith(
      db,
      expect.objectContaining({ id: f.run.id, status: "failed", errorCode: "environment_provider_unavailable" }),
      expect.objectContaining({ phase: "setup", error, environmentProviderRetry: "scheduled" }),
    );
  });

  it.each([
    { label: "outbox still has retry budget", attempts: 0, deliveryStatus: "queued" as const, expectSuppressed: true },
    { label: "outbox is on its final attempt", attempts: 4, deliveryStatus: "queued" as const, expectSuppressed: false },
    { label: "outbox is already exhausted", attempts: 5, deliveryStatus: "exhausted" as const, expectSuppressed: false },
  ])("handles chat_completion_outbox_owns_retry on transient setup failure when $label", async ({ attempts, deliveryStatus, expectSuppressed }) => {
    const f = await fixture();
    const [chatIssue] = await db.insert(issues).values({
      companyId: f.run.companyId,
      title: "Chat with agent",
      status: "in_progress",
      scope: "chat",
      assigneeAgentId: f.agent.id,
      conversationAgentId: f.agent.id,
      conversationUserId: "user-chat-owner",
      conversationState: "waiting",
    }).returning();
    const [taskIssue] = await db.insert(issues).values({
      companyId: f.run.companyId,
      title: "Completed child task",
      status: "done",
      assigneeAgentId: f.agent.id,
    }).returning();
    await db.insert(chatTaskHandoffs).values({
      taskId: taskIssue.id,
      companyId: f.run.companyId,
      conversationId: chatIssue.id,
      agentId: f.agent.id,
      sessionGeneration: 0,
    });
    const [delivery] = await db.insert(chatCompletionDeliveries).values({
      companyId: f.run.companyId,
      taskId: taskIssue.id,
      statusVersion: 1,
      outcome: "done",
      status: deliveryStatus,
      attempts,
      targetRunId: deliveryStatus === "queued" ? f.run.id : null,
    }).returning();
    await db.update(heartbeatRuns).set({
      issueId: chatIssue.id,
      contextSnapshot: {
        issueId: chatIssue.id,
        taskId: chatIssue.id,
        wakeReason: "chat_task_completed",
        chatCompletionDeliveryIds: [delivery.id],
      },
    }).where(eq(heartbeatRuns.id, f.run.id));
    vi.mocked(reportRunFailure).mockClear();
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({
      outcome: "not_scheduled",
      reason: "The completion outbox owns this reply's retry budget and publication identity.",
      errorCode: "chat_completion_outbox_owns_retry",
      issueId: chatIssue.id,
    } as never);
    const rpcTimeout = new JsonRpcCallError({ code: PLUGIN_RPC_ERROR_CODES.TIMEOUT, message: "Daytona lease acquisition timed out; allocation cleanup is pending" });
    const error = new RemoteWorkspaceRestoreError("sandbox_restore", true, rpcTimeout);

    await f.completion.failRunSetup(f.setup(error));

    expect(f.deps.releaseIssueExecutionAndPromote).toHaveBeenCalledWith(
      expect.objectContaining({ id: f.run.id }),
      expect.objectContaining({ suppressImmediateRecovery: expectSuppressed }),
    );
    expect(reportRunFailure).toHaveBeenCalledWith(
      db,
      expect.objectContaining({ id: f.run.id, status: "failed", errorCode: "environment_provider_unavailable" }),
      expect.objectContaining({
        phase: "setup",
        error,
        environmentProviderRetry: expectSuppressed ? "scheduled" : "not_scheduled",
      }),
    );
    expect(f.deps.finalizeAgentStatus).toHaveBeenCalledWith(
      f.agent.id,
      "failed",
      expect.any(String),
      expect.objectContaining({ keepIdleOnFailure: expectSuppressed }),
    );
  });

  it("keeps non-retryable RemoteWorkspaceRestoreError wrapping HTTP 502 JsonRpcCallError as remote_workspace_restore_failed without auto-retry", async () => {
    const f = await fixture();
    const [issue] = await db.insert(issues).values({
      companyId: f.run.companyId,
      title: "Dirty restore refusal",
      status: "blocked",
      assigneeAgentId: f.agent.id,
    }).returning();
    await db.update(heartbeatRuns).set({ issueId: issue.id, contextSnapshot: { issueId: issue.id } }).where(eq(heartbeatRuns.id, f.run.id));
    const rpc502 = new JsonRpcCallError({ code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR, message: "Request failed with status code 502" });
    const error = new RemoteWorkspaceRestoreError("sandbox_restore", false, rpc502);

    await f.completion.failRunSetup(f.setup(error));

    const failed = await read(f.run.id);
    expect(failed).toMatchObject({
      status: "failed",
      errorCode: "remote_workspace_restore_failed",
      resultJson: {
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
        remoteWorkspaceRestore: { step: "sandbox_restore", retryable: false },
      },
    });
    expect(failed.resultJson).not.toHaveProperty("providerFailure");
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
    const write = f.deps.setRunStatusIfRunning.mock.calls.find(call => call[1] === "failed");
    expect(write?.[3]).not.toHaveProperty("environmentProviderRetry");
    expect(write?.[3]).not.toHaveProperty("remoteWorkspaceRestoreRetry");
    const actions = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issue.id));
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ cause: "remote_workspace_restore_failed" });
  });

  it.each(["scheduled", "not_scheduled"] as const)("defers Sentry reporting for a retryable non-RPC RemoteWorkspaceRestoreError until retry is %s", async scenario => {
    const f = await fixture();
    vi.mocked(reportRunFailure).mockClear();
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce(
      scenario === "scheduled"
        ? ({ outcome: "scheduled" } as never)
        : ({ outcome: "retry_exhausted", attempt: 3, maxAttempts: 2 } as never),
    );
    const error = new RemoteWorkspaceRestoreError(
      "sandbox_restore",
      true,
      new RemoteWorkspaceOperationError("remote_workspace_operation_failed: operation=restore exit=1; remote_workspace_restore_failed: stage=extract code=EIO exit=1"),
    );

    await f.completion.failRunSetup(f.setup(error));

    const write = f.deps.setRunStatusIfRunning.mock.calls.find(call => call[1] === "failed");
    expect(write?.[3]).toMatchObject({ phase: "setup", remoteWorkspaceRestoreRetry: "pending" });
    expect(reportRunFailure).toHaveBeenCalledWith(
      db,
      expect.objectContaining({ id: f.run.id, status: "failed", errorCode: "remote_workspace_restore_failed" }),
      expect.objectContaining({ phase: "setup", error, remoteWorkspaceRestoreRetry: scenario }),
    );
  });

  it("records a lease lost before dispatch as a retryable host stop, not an opaque setup failure", async () => {
    const f = await fixture();
    f.controller.abort(new LegacyControllerLeaseLostError("renewal_rejected"));
    await f.completion.failRunSetup(f.setup(f.controller.signal.reason));
    expect(await read(f.run.id)).toMatchObject({ status: "failed", errorCode: "controller_lease_lost", resultJson: {
      cancellation: { source: "controller_lease", expected: false, reason: "Legacy controller lease lost (renewal_rejected)" },
      executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } });
    expect(f.deps.releaseIssueExecutionAndPromote).toHaveBeenCalledOnce();
    expect(f.deps.finalizeAgentStatus).toHaveBeenCalledWith(f.agent.id, "failed", expect.any(String), expect.objectContaining({ keepIdleOnFailure: true }));
  });

  it("attributes a lease loss even when a setup step throws its own abort error", async () => {
    const f = await fixture();
    f.controller.abort(new LegacyControllerLeaseLostError("renewal_deadline"));
    await f.completion.failRunSetup(f.setup(new Error("environment acquisition aborted")));
    expect(await read(f.run.id)).toMatchObject({ status: "failed", errorCode: "controller_lease_lost",
      resultJson: { cancellation: { source: "controller_lease", reason: "Legacy controller lease lost (renewal_deadline)" } } });
  });

  it.each([
    { name: "a rejected AI selection keeps its owner action", selectionFailure: "ai_connection_credential_not_shared", errorCode: "configuration_incomplete" },
    { name: "an unclassified AI preparation error stays a retryable lease loss", selectionFailure: undefined, errorCode: "controller_lease_lost" },
  ] as const)("records a lease lost during AI selection: $name", async ({ selectionFailure, errorCode }) => {
    const f = await fixture();
    f.controller.abort(new LegacyControllerLeaseLostError("renewal_deadline",
      { sinceRenewalMs: 37_725, renewalPendingMs: 29_418, deadlineLateMs: 52, renewalCount: 2 }));
    await f.completion.failRunSetup(f.setup(new ConfigurationIncompleteFailure("This credential is not shared with the responsible user", {
      configurationIncomplete: { reason: "ai_connection_unavailable", ...(selectionFailure ? { selectionFailure } : {}) } })));
    expect(await read(f.run.id)).toMatchObject({ status: "failed", errorCode,
      error: "This credential is not shared with the responsible user", resultJson: {
        configurationIncomplete: { reason: "ai_connection_unavailable" },
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
        controllerLeaseLoss: { cause: "renewal_deadline", renewalPendingMs: 29_418, renewalCount: 2 },
        cancellation: { source: "controller_lease", reason: "Legacy controller lease lost (renewal_deadline)" } } });
  });

  it("does not make a lease loss retryable once provider work has started", async () => {
    const f = await fixture();
    f.controller.abort(new LegacyControllerLeaseLostError("renewal_error"));
    await f.completion.failRunSetup(f.setup(new Error("usage capture write failed"), true));
    expect(await read(f.run.id)).toMatchObject({ status: "failed", errorCode: "setup_failed",
      resultJson: { cancellation: { source: "controller_lease", reason: "Legacy controller lease lost (renewal_error)" } } });
    expect(f.deps.finalizeAgentStatus).toHaveBeenCalledWith(f.agent.id, "failed", expect.any(String), expect.objectContaining({ keepIdleOnFailure: false }));
  });

  it("leaves a winning terminal outcome and agent state untouched after a late setup error", async () => {
    const f = await fixture({ status: "succeeded", resultJson: { winner: "completion" } });
    await f.completion.failRunSetup(f.setup(new Error("late setup error")));
    expect(await read(f.run.id)).toMatchObject({ status: "succeeded", resultJson: { winner: "completion" } });
    expect(f.deps.setWakeupStatus).not.toHaveBeenCalled();
    expect(f.deps.releaseIssueExecutionAndPromote).not.toHaveBeenCalled();
    expect(f.deps.finalizeAgentStatus).not.toHaveBeenCalled();
  });

  it("routes hermes_gateway shutdown interruptions through failed transient retry while keeping deliberate cancels cancelled", async () => {
    const { mapFinalResultForTest } = await import("@paperclipai/hermes-paperclip-adapter/gateway/server");

    const fShutdown = await fixture({}, `HG${randomUUID().slice(0, 6)}`);
    const [hermesAgent] = await db.update(agents).set({ adapterType: "hermes_gateway" })
      .where(eq(agents.id, fShutdown.agent.id)).returning();
    const shutdownResult = mapFinalResultForTest({
      terminal: {
        runId: "hermes-shutdown-1",
        status: "cancelled",
        payload: { status: "cancelled", error: "Gateway shutdown interrupted the run." },
      },
      outputChunks: [],
      sessionKey: "session-shutdown",
      strategy: "issue",
    });
    await fShutdown.completion.completeRun({
      ...fShutdown.input,
      agent: hermesAgent!,
      adapterResult: shutdownResult,
    });
    expect(await read(fShutdown.run.id)).toMatchObject({
      status: "failed",
      errorCode: "hermes_gateway_run_failed",
      resultJson: {
        status: "interrupted",
        gateway_status: "cancelled",
        errorFamily: "transient_upstream",
        conversationContinuation: "continue_conversation_v1",
      },
    });
    expect(fShutdown.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(
      expect.objectContaining({ id: fShutdown.run.id, status: "failed" }),
      hermesAgent,
    );

    const fCancel = await fixture({}, `HC${randomUUID().slice(0, 6)}`);
    const [hermesCancelAgent] = await db.update(agents).set({ adapterType: "hermes_gateway" })
      .where(eq(agents.id, fCancel.agent.id)).returning();
    const cancelResult = mapFinalResultForTest({
      terminal: {
        runId: "hermes-cancel-1",
        status: "cancelled",
        payload: { status: "cancelled", error: "Stopped by operator." },
      },
      outputChunks: [],
      sessionKey: "session-cancel",
      strategy: "issue",
    });
    await fCancel.completion.completeRun({
      ...fCancel.input,
      agent: hermesCancelAgent!,
      adapterResult: cancelResult,
    });
    expect(await read(fCancel.run.id)).toMatchObject({
      status: "cancelled",
      resultJson: { status: "cancelled" },
    });
    expect(fCancel.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();

    const { hasConversationContinuationPolicy } = await import("../conversation-continuation.js");
    const { legacyExecutionNeedsReconciliation } = await import("../legacy-execution-recovery.js");

    const fUnconfirmedTimeout = await fixture({}, `HU${randomUUID().slice(0, 6)}`);
    const [hermesUnconfirmedAgent] = await db.update(agents).set({ adapterType: "hermes_gateway" })
      .where(eq(agents.id, fUnconfirmedTimeout.agent.id)).returning();
    await fUnconfirmedTimeout.completion.completeRun({
      ...fUnconfirmedTimeout.input,
      agent: hermesUnconfirmedAgent!,
      adapterResult: {
        exitCode: 1,
        signal: null,
        timedOut: true,
        errorCode: "hermes_gateway_timeout",
        errorMessage: "Hermes gateway run timed out after 300s.",
        provider: "hermes_gateway",
        resultJson: { run_id: "hermes-timeout-unconfirmed", status: "timeout" },
      },
    });
    const unconfirmedPersisted = await read(fUnconfirmedTimeout.run.id);
    expect(unconfirmedPersisted?.status).toBe("timed_out");
    expect(hasConversationContinuationPolicy(unconfirmedPersisted?.resultJson)).toBe(false);
    expect(legacyExecutionNeedsReconciliation(unconfirmedPersisted!)).toBe(true);

    const fConfirmedTimeout = await fixture({}, `HT${randomUUID().slice(0, 6)}`);
    const [hermesConfirmedAgent] = await db.update(agents).set({ adapterType: "hermes_gateway" })
      .where(eq(agents.id, fConfirmedTimeout.agent.id)).returning();
    await fConfirmedTimeout.completion.completeRun({
      ...fConfirmedTimeout.input,
      agent: hermesConfirmedAgent!,
      adapterResult: {
        exitCode: 1,
        signal: null,
        timedOut: true,
        errorCode: "hermes_gateway_timeout",
        errorMessage: "Hermes gateway run timed out after 300s.",
        provider: "hermes_gateway",
        resultJson: { run_id: "hermes-timeout-confirmed", status: "cancelled" },
      },
    });
    const confirmedPersisted = await read(fConfirmedTimeout.run.id);
    expect(confirmedPersisted?.status).toBe("timed_out");
    expect(hasConversationContinuationPolicy(confirmedPersisted?.resultJson)).toBe(true);
    expect(legacyExecutionNeedsReconciliation(confirmedPersisted!)).toBe(false);

    // Ambiguous outbound POST /v1/runs HTTP 429/5xx responses do not prove non-dispatch
    // (a proxy or redirect may have created the remote run), so they fail closed without
    // stamping conversationContinuation and keep legacyExecutionNeedsReconciliation true.
    for (const [tag, errorCode, reason] of [
      ["H4", "hermes_gateway_rate_limited", "rate_limited"],
      ["H5", "hermes_gateway_upstream_error", "remote_unavailable"],
    ] as const) {
      const fCreateErr = await fixture({}, `${tag}${randomUUID().slice(0, 6)}`);
      const [hermesCreateAgent] = await db.update(agents).set({ adapterType: "hermes_gateway" })
        .where(eq(agents.id, fCreateErr.agent.id)).returning();
      const unreachable = () => { throw new Error("retry scheduling passed the reconciliation gate"); };
      const realRetries = createHeartbeatRetries(db, {
        getAgent: unreachable, getRun: unreachable, resolveSessionBeforeForWakeup: unreachable,
        resolveResponsibleUserIdForRunContext: unreachable, getAgentInvokability: unreachable,
        appendRunEvent: unreachable, escalatePlanApprovalResumeFailureNeedsAttention: unreachable,
        recordPlanApprovalResumeFailureRetry: unreachable, setRunStatusIfRunning: unreachable,
        setWakeupStatus: unreachable, releaseIssueExecutionAndPromote: unreachable, finalizeAgentStatus: unreachable,
        setRunStatusFromLive: unreachable,
        getWorktreeExecutionCutoff: unreachable, applyRunDispatchPostCommitEffects: unreachable,
        runDispatch: { nextScheduledRetryAt: unreachable, evaluateScheduledRetryGate: unreachable,
          promoteDueScheduledRetries: unreachable, promoteScheduledRetry: unreachable },
      });
      fCreateErr.deps.scheduleBoundedRetryForRun.mockImplementation((run, agent, opts) =>
        realRetries.scheduleBoundedRetryForRun(run, agent, opts));
      await fCreateErr.completion.completeRun({
        ...fCreateErr.input,
        agent: hermesCreateAgent!,
        adapterResult: {
          exitCode: 1,
          signal: null,
          timedOut: false,
          errorCode,
          errorFamily: "transient_upstream",
          errorMessage: `Hermes gateway ${reason}`,
          provider: "hermes_gateway",
          resultJson: {
            connectionFailure: {
              schemaVersion: 1,
              provider: "hermes_gateway",
              operation: "create_run",
              reason,
            },
          },
        },
      });
      const createErrPersisted = await read(fCreateErr.run.id);
      expect(createErrPersisted?.status).toBe("failed");
      expect(hasConversationContinuationPolicy(createErrPersisted?.resultJson)).toBe(false);
      expect(legacyExecutionNeedsReconciliation(createErrPersisted!)).toBe(true);
      const retryOutcomes = await Promise.all(
        fCreateErr.deps.scheduleBoundedRetryForRun.mock.results.map(result => result.value),
      );
      expect(retryOutcomes).toEqual(retryOutcomes.map(() => expect.objectContaining({
        outcome: "not_scheduled", errorCode: "legacy_execution_requires_reconciliation",
      })));
      expect(await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
        .where(eq(heartbeatRuns.retryOfRunId, fCreateErr.run.id))).toEqual([]);
    }
  });

  it("settles a governance pause stop as cancelled without an aborted signal and preserves budget-resume continuation", async () => {
    const f = await fixture({}, `BP${randomUUID().slice(0, 6)}`);
    const [issue] = await db.insert(issues).values({
      companyId: f.run.companyId,
      title: "Paused during plugin prepare",
      status: "in_progress",
      assigneeAgentId: f.agent.id,
    }).returning();
    await db.update(heartbeatRuns).set({
      issueId: issue.id,
      contextSnapshot: { issueId: issue.id },
      resultJson: {
        cancellation: {
          reason: "Agent lifecycle stop requested",
          source: "control_plane",
          expected: true,
          initiator: { type: "system" },
          recordedAt: new Date().toISOString(),
        },
        pauseStop: {
          holds: ["company_paused"],
          companyPauseReason: "budget",
        },
      },
    }).where(eq(heartbeatRuns.id, f.run.id));
    const pausedRun = (await read(f.run.id))!;
    expect(f.controller.signal.aborted).toBe(false);

    await f.completion.failRun({
      ...f.failure(new Error("Plugin Runner operation failed; reconcile the saved task")),
      run: pausedRun,
      issueId: issue.id,
    });

    const persisted = await read(f.run.id);
    expect(persisted?.status).toBe("cancelled");
    expect(persisted?.errorCode).toBe("cancelled");
    expect(persisted?.resultJson).toMatchObject({
      pauseStop: { holds: ["company_paused"], companyPauseReason: "budget" },
      cancellation: { reason: "Agent lifecycle stop requested", expected: true },
    });

    const [policy] = await db.insert(budgetPolicies).values({
      companyId: f.run.companyId,
      scopeType: "company",
      scopeId: f.run.companyId,
      windowKind: "calendar_month_utc",
      amount: 1,
      hardStopEnabled: true,
      isActive: true,
    }).returning();
    const [incident] = await db.insert(budgetIncidents).values({
      companyId: f.run.companyId,
      policyId: policy!.id,
      scopeType: "company",
      scopeId: f.run.companyId,
      metric: "billed_cents",
      windowKind: "calendar_month_utc",
      windowStart: new Date(Date.now() - 86_400_000),
      windowEnd: new Date(Date.now() + 86_400_000),
      thresholdType: "hard",
      amountLimit: 1,
      amountObserved: 0,
      createdAt: new Date(Date.now() - 60_000),
    }).returning();

    await markBudgetCancelledWorkForResume(db, {
      companyId: f.run.companyId,
      scopeType: "company",
      scopeId: f.run.companyId,
      incidentId: incident!.id,
      incidentOpenedAt: incident!.createdAt,
      actorUserId: "local-board",
      actorSource: "local_implicit",
    });
    await deliverBudgetResumeContinuations(db);

    const wakes = await db.select().from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, f.run.companyId),
      eq(agentWakeupRequests.reason, "task_retry"),
    ));
    expect(wakes.some(wake => wake.payload?.issueId === issue.id)).toBe(true);
  });

  it.each(["environment_driver", "plugin_task"] as const)(
    "stamps native_remote_recovery_lease_mismatch instead of generic setup_failed on %s mismatch",
    async (field) => {
      const f = await fixture();
      await f.completion.failRunSetup(
        f.setup(new Error(`native_remote_recovery_lease_mismatch: stage=environment_acquire field=${field}`)),
      );
      const failed = await read(f.run.id);
      expect(failed).toMatchObject({
        status: "failed",
        errorCode: "native_remote_recovery_lease_mismatch",
      });
      expect(failed?.error).toContain(`native_remote_recovery_lease_mismatch: stage=environment_acquire field=${field}`);
    },
  );

  it.each([
    {
      label: "wrapped private project access denial",
      buildError: (projectId: string) =>
        new Error("Inherited workspace could not be restored", {
          cause: new ProjectAccessDeniedError(projectId, "Project is private and the actor is not an access member.", "private_project"),
        }),
      expectedCode: "project_access_denied",
      expectedResult: (projectId: string) => ({ projectAccessDenied: { projectId, reason: "private_project" } }),
    },
    {
      label: "wrapped 422 github_auth_required",
      buildError: () =>
        new Error("Inherited workspace could not be restored", {
          cause: unprocessable("Repository visibility is unavailable; retry discovery or refresh the GitHub repository selection before provisioning.", { code: "github_auth_required" }),
        }),
      expectedCode: "github_auth_required",
      expectedResult: () => ({}),
    },
    {
      label: "wrapped 422 github_repo_not_accessible",
      buildError: () =>
        new Error("Inherited workspace could not be restored", {
          cause: unprocessable("Repository visibility is unavailable; retry discovery or refresh the GitHub repository selection before provisioning.", { code: "github_repo_not_accessible" }),
        }),
      expectedCode: "github_repo_not_accessible",
      expectedResult: () => ({}),
    },
    {
      label: "409 coded task_workspace_binding_unavailable",
      buildError: () => conflict("Workspace storage is retired or awaiting cleanup", { code: "task_workspace_binding_unavailable" }),
      expectedCode: "task_workspace_binding_unavailable",
      expectedResult: () => ({}),
    },
    {
      label: "wrapped ConfigurationIncompleteFailure",
      buildError: (projectId: string) =>
        new Error("Inherited workspace could not be restored", {
          cause: new ConfigurationIncompleteFailure("Configure workspace storage", {
            configurationIncomplete: { reason: "project_storage_environment_incompatible", projectId },
          }),
        }),
      expectedCode: "configuration_incomplete",
      expectedResult: (projectId: string) => ({ configurationIncomplete: { reason: "project_storage_environment_incompatible", projectId } }),
    },
    {
      label: "wrapped GitConnectionFailureError",
      buildError: () =>
        new Error("Inherited workspace could not be restored", {
          cause: new GitConnectionFailureError(
            "Failed to prepare managed checkout: Authentication failed. No GitHub credential is configured.",
            { schemaVersion: 1, provider: "git", operation: "clone", reason: "authentication_failed" },
          ),
        }),
      expectedCode: "github_auth_required",
      expectedResult: () => ({ connectionFailure: { schemaVersion: 1, provider: "git", operation: "clone", reason: "authentication_failed" } }),
    },
  ])("classifies $label without setup_failed loops", async ({ label, buildError, expectedCode, expectedResult }) => {
    const projectId = randomUUID();
    const f = await fixture();
    await f.completion.failRunSetup(f.setup(buildError(projectId)));
    const failed = await read(f.run.id);
    expect(failed, label).toMatchObject({
      status: "failed",
      errorCode: expectedCode,
      resultJson: expectedResult(projectId),
    });
    expect(continuesAutomatically(failed!), `${label}: continuesAutomatically`).toBe(false);
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();

    const [sqlRow] = await db
      .select({
        continues: sql<boolean>`coalesce(${continuesAutomaticallySql("heartbeat_runs")}, false)`,
        setupBeforeWork: sql<boolean>`coalesce(${setupFailureBeforeProviderWorkSql("heartbeat_runs")}, false)`,
      })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, f.run.id));
    expect(sqlRow, `${label}: sql`).toEqual({ continues: false, setupBeforeWork: false });
  });

  it("excludes persisted setup_failed rows with non-retryable workspaceProviderFailure or git auth failure in SQL and TS continuation checks", async () => {
    const f1 = await fixture({}, "CMP1");
    const err1 = new WorkspaceProviderFailureError({
      kind: "provider",
      reason: "binding_mismatch",
      retryable: false,
      message: "Saved workspace storage no longer matches this workspace; retrying the same workspace will not help",
    });
    await f1.completion.failRunSetup(f1.setup(err1));
    const failed1 = await read(f1.run.id);
    expect(failed1?.resultJson).toMatchObject({
      workspaceProviderFailure: { kind: "provider", reason: "binding_mismatch", retryable: false },
      executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
    });
    expect(continuesAutomatically(failed1!)).toBe(false);

    const f2 = await fixture({}, "CMP2");
    await db.update(heartbeatRuns).set({
      status: "failed",
      errorCode: "setup_failed",
      error: "Project storage access is unavailable or out of date; reconcile the project's storage before retrying",
      resultJson: {
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
        workspaceProviderFailure: { kind: "provider", reason: "storage_grant_unavailable", retryable: false },
      },
    }).where(eq(heartbeatRuns.id, f2.run.id));
    const failed2 = await read(f2.run.id);
    expect(continuesAutomatically(failed2!)).toBe(false);

    const f3 = await fixture({}, "CMP3");
    await db.update(heartbeatRuns).set({
      status: "failed",
      errorCode: "setup_failed",
      error: "No GitHub credential is configured",
      resultJson: {
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
        connectionFailure: { schemaVersion: 1, provider: "git", operation: "clone", reason: "authentication_failed" },
      },
    }).where(eq(heartbeatRuns.id, f3.run.id));

    for (const runId of [f1.run.id, f2.run.id, f3.run.id]) {
      const [sqlRow] = await db
        .select({
          continues: sql<boolean>`coalesce(${continuesAutomaticallySql("heartbeat_runs")}, false)`,
          setupBeforeWork: sql<boolean>`coalesce(${setupFailureBeforeProviderWorkSql("heartbeat_runs")}, false)`,
        })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId));
      expect(sqlRow, `run ${runId}`).toEqual({ continues: false, setupBeforeWork: false });
    }
  });

  it("classifies wrapped 422 RepositoryCatalogUnavailableError from visibility discovery as bounded repository_catalog_unavailable with retryNotBefore", async () => {
    const f = await fixture();
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "scheduled" } as never);
    const retryAt = Date.parse("2026-12-20T00:15:00.000Z");
    const discoveryError = Object.assign(
      unprocessable("Repository visibility is unavailable; retry discovery or refresh the GitHub repository selection before provisioning."),
      { cause: new RepositoryCatalogUnavailableError(retryAt) },
    );
    const wrapped = new Error("Inherited workspace could not be restored", { cause: discoveryError });
    await f.completion.failRunSetup(f.setup(wrapped));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({
      status: "failed",
      errorCode: "repository_catalog_unavailable",
      resultJson: {
        errorFamily: "transient_upstream",
        retryNotBefore: new Date(retryAt).toISOString(),
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
      },
    });
    expect(failedPreparationOwnsBoundedRetry(failed!)).toBe(true);
    expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(expect.objectContaining({ id: f.run.id }), f.agent);
  });

  it.each([
    {
      label: "WorkspaceValidationFailure wrapping GitConnectionFailureError",
      buildError: () => Object.assign(
        new WorkspaceValidationFailure("Configured project workspace is unavailable", {
          workspaceValidation: { reason: "git_worktree_base_materialization_failed" },
        }),
        {
          cause: new GitConnectionFailureError(
            "Failed to prepare managed checkout: Authentication failed.",
            { schemaVersion: 1, provider: "git", operation: "clone", reason: "authentication_failed" },
          ),
        },
      ),
      expectedCode: "github_auth_required",
    },
    {
      label: "WorkspaceValidationFailure wrapping RemoteWorkspaceOperationError git_auth_failed",
      buildError: () => Object.assign(
        new WorkspaceValidationFailure("Configured project workspace is unavailable", {
          workspaceValidation: { reason: "git_worktree_base_materialization_failed" },
        }),
        {
          cause: new RemoteWorkspaceOperationError(
            "remote_workspace_operation_failed: operation=prepare exit=1; remote_workspace_prepare_failed: stage=clone git=auth_failed exit=128 program=git",
          ),
        },
      ),
      expectedCode: "github_auth_required",
    },
    {
      label: "WorkspaceValidationFailure wrapping 422 github_repo_not_accessible",
      buildError: () => Object.assign(
        new WorkspaceValidationFailure("Configured project workspace is unavailable", {
          workspaceValidation: { reason: "git_worktree_base_materialization_failed" },
        }),
        {
          cause: unprocessable("Repository visibility is unavailable", { code: "github_repo_not_accessible" }),
        },
      ),
      expectedCode: "github_repo_not_accessible",
    },
  ] as const)("prioritizes non-retryable preflight code over workspace_validation_failed for $label in setup and execution failure", async ({ label, buildError, expectedCode }) => {
    const fSetup = await fixture({}, "PRE1");
    await fSetup.completion.failRunSetup(fSetup.setup(buildError()));
    const failedSetup = await read(fSetup.run.id);
    expect(failedSetup, `${label} setup`).toMatchObject({ status: "failed", errorCode: expectedCode });
    expect((failedSetup?.resultJson as Record<string, unknown> | null)?.workspaceValidation).toBeUndefined();
    expect(continuesAutomatically(failedSetup!)).toBe(false);
    expect(agentRunFailureCause({ errorCode: failedSetup!.errorCode, providerFailureCategory: null })).toBe("missing_access");
    expect(fSetup.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();

    const fExec = await fixture({}, "PRE2");
    await fExec.completion.failRun(fExec.failure(buildError()));
    const failedExec = await read(fExec.run.id);
    expect(failedExec, `${label} exec`).toMatchObject({ status: "failed", errorCode: expectedCode });
    expect((failedExec?.resultJson as Record<string, unknown> | null)?.workspaceValidation).toBeUndefined();
    expect(continuesAutomatically(failedExec!)).toBe(false);
    expect(agentRunFailureCause({ errorCode: failedExec!.errorCode, providerFailureCategory: null })).toBe("missing_access");
  });

  it("waits with runner_revision_wait when a restarted native run hits runner_revision_mismatch in failRunSetup", async () => {
    const f = await fixture({
      runtimeMode: "native",
      nativeSessionId: randomUUID(),
      runnerInstanceId: randomUUID(),
    });
    const mismatch = Object.assign(
      new Error("Plugin-provided Runner execution operation unavailable; reconcile the same task before retrying"),
      {
        data: environmentTaskErrorCodeData(new PluginEnvironmentTaskError("runner_revision_mismatch")),
        pluginTaskError: { operation: "describe" as const, rpcErrorCode: "worker_error" as const, errorCode: "runner_revision_mismatch" as const },
      },
    );
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({
      outcome: "scheduled",
      run: f.run,
      dueAt: new Date("2099-01-01T00:00:00.000Z"),
      attempt: 1,
      maxAttempts: 10,
      reusedExisting: false,
    });
    await f.completion.failRunSetup(f.setup(mismatch));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({
      status: "failed",
      errorCode: "runner_revision_mismatch",
      resultJson: expect.objectContaining({
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
        pluginTaskError: { operation: "describe", rpcErrorCode: "worker_error", errorCode: "runner_revision_mismatch" },
      }),
    });
    expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(
      expect.objectContaining({ id: f.run.id, errorCode: "runner_revision_mismatch" }),
      f.agent,
      RUNNER_REVISION_MISMATCH_RETRY,
    );
  });

  it("classifies NativePredecessorRetirementUnprovenError in failRun as native_predecessor_retirement_unproven while preserving fresh-sandbox fallback", async () => {
    const f = await fixture({ runtimeMode: "native" });
    const [issue] = await db.insert(issues).values({
      companyId: f.run.companyId,
      title: "Unretired predecessor on reused sandbox",
      assigneeAgentId: f.agent.id,
      status: "in_progress",
    }).returning();
    const predecessorRunId = randomUUID();
    const err = new NativePredecessorRetirementUnprovenError(
      predecessorRunId,
      "sandbox-lease-1",
      new Error("Controller journal drain timed out"),
    );
    const fallback = {
      version: 1 as const,
      providerWorkStarted: false as const,
      predecessorRunId,
      replacedProviderLeaseIds: ["sandbox-lease-1"],
    };
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({
      outcome: "scheduled",
      run: f.run,
      dueAt: new Date("2099-01-01T00:00:00.000Z"),
      attempt: 1,
      maxAttempts: 5,
      reusedExisting: false,
    });
    await f.completion.failRun({
      ...f.failure(err),
      issueId: issue!.id,
      legacyAdapterEntered: false,
      nativeDispatchMayHaveStarted: false,
      predecessorRetirementFallback: fallback,
    });
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({
      status: "failed",
      errorCode: "native_predecessor_retirement_unproven",
      resultJson: expect.objectContaining({
        predecessorRetirementFallback: expect.objectContaining({
          version: 1,
          providerWorkStarted: false,
          predecessorRunId,
          replacedProviderLeaseIds: ["sandbox-lease-1"],
        }),
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
      }),
    });
    expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(
      expect.objectContaining({ id: f.run.id, errorCode: "native_predecessor_retirement_unproven" }),
      f.agent,
      { retryReason: "interrupted_preparation" },
    );
    expect(agentRunFailureCause({ errorCode: failed.errorCode, providerFailureCategory: null })).toBe("platform_error");
    expect(continuesAutomatically(failed)).toBe(true);

    const fMissed = await fixture({ runtimeMode: "native" }, "MIS2");
    await fMissed.completion.failRun({
      ...fMissed.failure(err),
      legacyAdapterEntered: false,
      nativeDispatchMayHaveStarted: false,
      predecessorRetirementFallback: null,
    });
    const missed = await read(fMissed.run.id);
    expect(missed).toMatchObject({
      status: "failed",
      errorCode: "native_predecessor_retirement_unproven",
    });
    expect(continuesAutomatically(missed)).toBe(false);
    expect(agentRunFailureCause({ errorCode: missed.errorCode, providerFailureCategory: null })).toBe("platform_error");
  });

  // PAPERCLIP-BACKEND-C0: an idle warm Runner on the reused sandbox exited, so
  // its predecessor session could not be retired. The fresh-sandbox retry owns
  // recovery; the report waits for that decision, as a Runner update wait does.
  it.each(["scheduled", "retry_exhausted", "not_scheduled", "scheduler_failed"] as const)(
    "reports an unretired predecessor only after its fresh-sandbox retry decision: %s", async scenario => {
      const f = await fixture({ runtimeMode: "native" });
      const [issue] = await db.insert(issues).values({ companyId: f.run.companyId, title: "Unretired predecessor on reused sandbox",
        assigneeAgentId: f.agent.id, status: "in_progress" }).returning();
      const predecessorRunId = randomUUID();
      const err = new NativePredecessorRetirementUnprovenError(predecessorRunId, "sandbox-lease-1",
        new Error("runner_state_identity_mismatch: remote_warm_session_unproven",
          { cause: new Error("native_adopted_runner_exited: the verified runner exited while its durable authority was active") }));
      if (scenario === "scheduler_failed") f.deps.scheduleBoundedRetryForRun.mockRejectedValueOnce(new Error("fixture scheduler failure"));
      else f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce(scenario === "scheduled"
        ? { outcome: "scheduled", run: f.run, dueAt: new Date("2099-01-01T00:00:00.000Z"), attempt: 1, maxAttempts: 12, reusedExisting: false }
        : { outcome: scenario, reason: "Fixture scheduler boundary", issueId: null } as never);
      vi.mocked(reportRunFailure).mockClear();
      vi.mocked(emitAgentTaskRun).mockClear();
      mockTelemetryClient.track.mockClear();
      const spans = captureRunSpans();
      await f.completion.failRun({
        ...f.failure(err),
        issueId: issue!.id,
        legacyAdapterEntered: false,
        nativeDispatchMayHaveStarted: false,
        predecessorRetirementFallback: { version: 1, providerWorkStarted: false, predecessorRunId,
          replacedProviderLeaseIds: ["sandbox-lease-1"] },
      });
      await vi.waitFor(() => {
        expect(spans().filter(span => span.name === "Process task run")).toHaveLength(1);
      });
      const failedRow = await read(f.run.id);
      expect(failedRow).toMatchObject({ status: "failed", errorCode: "native_predecessor_retirement_unproven" });
      expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(
        expect.objectContaining({ id: f.run.id }), f.agent, { retryReason: "interrupted_preparation" });
      const write = f.deps.setRunStatusIfRunning.mock.calls.find(call => call[1] === "failed");
      expect(write?.[2]?.resultJson).toMatchObject({ predecessorRetirementRetry: "pending" });
      expect(write?.[3]).toMatchObject({ phase: "execute", predecessorRetirementRetry: "pending" });
      expect(reportRunFailure).toHaveBeenCalledOnce();
      expect(reportRunFailure).toHaveBeenCalledWith(db,
        expect.objectContaining({ id: f.run.id, status: "failed", errorCode: "native_predecessor_retirement_unproven" }),
        expect.objectContaining({ phase: "execute", error: err,
          predecessorRetirementRetry: scenario === "scheduled" ? "scheduled" : "not_scheduled" }));
      expect(emitAgentTaskRun).toHaveBeenCalledOnce();
      const trackedRuns = () => mockTelemetryClient.track.mock.calls.filter(call => call[0] === "agent.task_run");
      if (scenario === "scheduled") {
        expect(failedRow.resultJson).toMatchObject({ predecessorRetirementRetry: "scheduled" });
        expect(trackedRuns()).toHaveLength(0);
      } else {
        expect(failedRow.resultJson).toMatchObject({ predecessorRetirementRetry: "not_scheduled" });
        await vi.waitFor(() => expect(trackedRuns()).toHaveLength(1));
        expect(trackedRuns()[0]?.[1]).toMatchObject({ state: "failed", failure_cause: "platform_error" });
      }
    });

  it("keeps late agent.task_run suppression via the atomic pending marker even if persisting the scheduled marker later fails", async () => {
    const f = await fixture({ runtimeMode: "native" });
    const [issue] = await db.insert(issues).values({
      companyId: f.run.companyId,
      title: "Scheduled marker write failure fallback",
      assigneeAgentId: f.agent.id,
      status: "in_progress",
    }).returning();
    const predecessorRunId = randomUUID();
    const err = new NativePredecessorRetirementUnprovenError(
      predecessorRunId,
      "sandbox-lease-1",
      new Error("runner_state_identity_mismatch: remote_warm_session_unproven"),
    );
    f.deps.scheduleBoundedRetryForRun.mockImplementationOnce(async () => {
      // Simulate the run leaving "failed" before reportPredecessorRetirementDecision's conditional UPDATE runs,
      // while checking that the initial failedRunWrite already committed predecessorRetirementRetry: "pending".
      const duringDecision = await read(f.run.id);
      expect(duringDecision.resultJson).toMatchObject({ predecessorRetirementRetry: "pending" });
      return {
        outcome: "scheduled",
        run: f.run,
        dueAt: new Date("2099-01-01T00:00:00.000Z"),
        attempt: 1,
        maxAttempts: 12,
        reusedExisting: false,
      };
    });
    mockTelemetryClient.track.mockClear();
    await f.completion.failRun({
      ...f.failure(err),
      issueId: issue!.id,
      legacyAdapterEntered: false,
      nativeDispatchMayHaveStarted: false,
      predecessorRetirementFallback: {
        version: 1,
        providerWorkStarted: false,
        predecessorRunId,
        replacedProviderLeaseIds: ["sandbox-lease-1"],
      },
    });
    // Even if a late emitter read the row while it still carried "pending" (before or without the "scheduled" update),
    // isScheduledPredecessorRetirementRetry suppresses duplicate platform_error emission.
    await db
      .update(heartbeatRuns)
      .set({ resultJson: sql`coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) || '{"predecessorRetirementRetry":"pending"}'::jsonb` })
      .where(eq(heartbeatRuns.id, f.run.id));
    await emitAgentTaskRunById(db, { companyId: f.run.companyId, runId: f.run.id });
    expect(mockTelemetryClient.track.mock.calls.filter(call => call[0] === "agent.task_run")).toHaveLength(0);
  });

  it("still reports an unretired predecessor when completion fails before its fresh-sandbox retry", async () => {
    const f = await fixture({ runtimeMode: "native" });
    vi.mocked(reportRunFailure).mockClear();
    vi.mocked(emitAgentTaskRun).mockClear();
    mockTelemetryClient.track.mockClear();
    f.deps.classifyAndPersistRunLiveness.mockRejectedValueOnce(new Error("fixture liveness failure"));
    const predecessorRunId = randomUUID();
    const err = new NativePredecessorRetirementUnprovenError(predecessorRunId, "sandbox-lease-1",
      new Error("runner_state_identity_mismatch: remote_warm_session_unproven"));
    await expect(f.completion.failRun({ ...f.failure(err), legacyAdapterEntered: false, nativeDispatchMayHaveStarted: false,
      predecessorRetirementFallback: { version: 1, providerWorkStarted: false, predecessorRunId,
        replacedProviderLeaseIds: ["sandbox-lease-1"] } })).rejects.toThrow("fixture liveness failure");
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
    expect(reportRunFailure).toHaveBeenCalledOnce();
    expect(reportRunFailure).toHaveBeenCalledWith(db,
      expect.objectContaining({ id: f.run.id, errorCode: "native_predecessor_retirement_unproven" }),
      expect.objectContaining({ phase: "execute", predecessorRetirementRetry: "not_scheduled" }));
    expect(emitAgentTaskRun).toHaveBeenCalledOnce();
    await vi.waitFor(() => {
      expect(mockTelemetryClient.track.mock.calls.filter(call => call[0] === "agent.task_run")).toHaveLength(1);
    });
  });

  it("suppresses premature agent.task_run platform_error in heartbeatService when predecessor-retirement fallback retry is scheduled and emits when unscheduled", async () => {
    const adapterType = `predecessor_retirement_telemetry_${randomUUID().slice(0, 8)}`;
    let shouldCancelTaskBeforeFail = false;
    let attempts = 0;
    registerServerAdapter({
      type: adapterType,
      execute: async (ctx) => {
        attempts += 1;
        if (attempts === 1 || shouldCancelTaskBeforeFail) {
          await db.update(heartbeatRuns).set({ runtimeMode: "native" }).where(eq(heartbeatRuns.id, ctx.runId));
          await db.insert(environmentLeases).values({
            companyId: ctx.agent.companyId,
            heartbeatRunId: ctx.runId,
            leasePolicy: "reuse_by_environment",
            provider: "sandbox",
            providerLeaseId: "sandbox-lease-1",
          });
          if (shouldCancelTaskBeforeFail && ctx.context.issueId) {
            await db.update(issues).set({ status: "cancelled" }).where(eq(issues.id, String(ctx.context.issueId)));
          }
          throw new NativePredecessorRetirementUnprovenError(
            randomUUID(),
            "sandbox-lease-1",
            new Error("runner_state_identity_mismatch: remote_warm_session_unproven"),
          );
        }
        if (ctx.context.issueId) {
          await db.update(issues).set({ status: "done" }).where(eq(issues.id, String(ctx.context.issueId)));
        }
        return {
          exitCode: 0,
          signal: null,
          timedOut: false,
          resultJson: { finalResponse: "Recovered on fresh sandbox" },
        };
      },
      testEnvironment: async () => ({
        adapterType,
        status: "pass",
        checks: [],
        testedAt: new Date().toISOString(),
      }),
    });
    const heartbeat = heartbeatService(db);
    onTestFinished(async () => {
      await drainHeartbeatRunsToQuiescence(db, heartbeat);
      unregisterServerAdapter(adapterType);
    });

    const [company] = await db.insert(companies).values({
      name: "Telemetry Deferral",
      issuePrefix: "PRTD",
      defaultResponsibleUserId: "local-board",
    }).returning();
    const [agent] = await db.insert(agents).values({
      companyId: company!.id,
      name: "Warm Adapter Worker",
      role: "engineer",
      status: "idle",
      adapterType,
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    }).returning();
    const [scheduledIssue] = await db.insert(issues).values({
      companyId: company!.id,
      title: "Recover on fresh sandbox",
      status: "in_progress",
      assigneeAgentId: agent!.id,
      responsibleUserId: "local-board",
      issueNumber: 1,
      identifier: "PRTD-1",
    }).returning();

    vi.mocked(emitAgentTaskRun).mockClear();
    mockTelemetryClient.track.mockClear();
    const spans = captureRunSpans();
    const firstRun = await heartbeat.invoke(agent!.id, "on_demand", { issueId: scheduledIssue!.id }, "manual");
    expect(firstRun).not.toBeNull();
    await heartbeat.drainActiveRunExecutions();
    await db.delete(environmentLeases).where(eq(environmentLeases.heartbeatRunId, firstRun!.id));
    await heartbeat.promoteDueScheduledRetries(new Date(Date.now() + 60_000));
    await heartbeat.resumeQueuedRunsForAgent(company!.id, agent!.id);
    await drainHeartbeatRunsToQuiescence(db, heartbeat);

    const settledFirst = await read(firstRun!.id);
    expect(settledFirst).toMatchObject({
      status: "failed",
      errorCode: "native_predecessor_retirement_unproven",
      resultJson: expect.objectContaining({ predecessorRetirementRetry: "scheduled" }),
    });
    // Both the superseded probe run and the replacement run finish their OTel Process task run traces,
    // while only the replacement run emits an agent.task_run telemetry event ("succeeded").
    await vi.waitFor(() => {
      expect(
        spans()
          .filter(span => span.name === "Process task run")
          .map(span => span.attributes["paperclip.task.run.outcome"]),
      ).toEqual(["failed", "succeeded"]);
    });
    const trackedScheduledCalls = mockTelemetryClient.track.mock.calls.filter(call => call[0] === "agent.task_run");
    expect(trackedScheduledCalls).toHaveLength(1);
    expect(trackedScheduledCalls[0]?.[1]).toMatchObject({ state: "succeeded" });

    // Unscheduled case: task cancelled before retry decision, so replacement retry is refused and platform_error MUST emit.
    shouldCancelTaskBeforeFail = true;
    const [unscheduledIssue] = await db.insert(issues).values({
      companyId: company!.id,
      title: "Cancelled before fresh-sandbox retry",
      status: "in_progress",
      assigneeAgentId: agent!.id,
      responsibleUserId: "local-board",
      issueNumber: 2,
      identifier: "PRTD-2",
    }).returning();
    vi.mocked(emitAgentTaskRun).mockClear();
    mockTelemetryClient.track.mockClear();
    const unscheduledRun = await heartbeat.invoke(agent!.id, "on_demand", { issueId: unscheduledIssue!.id }, "manual");
    expect(unscheduledRun).not.toBeNull();
    await drainHeartbeatRunsToQuiescence(db, heartbeat);

    const settledUnscheduled = await read(unscheduledRun!.id);
    expect(settledUnscheduled).toMatchObject({
      status: "failed",
      errorCode: "native_predecessor_retirement_unproven",
      resultJson: expect.objectContaining({
        predecessorRetirementRetry: "not_scheduled",
        continuationScheduling: "refused",
      }),
    });
    await vi.waitFor(() => {
      expect(mockTelemetryClient.track.mock.calls.filter(call => call[0] === "agent.task_run")).toHaveLength(1);
    });
    expect(mockTelemetryClient.track.mock.calls.find(call => call[0] === "agent.task_run")?.[1]).toMatchObject({
      state: "failed",
      failure_cause: "platform_error",
    });
  });

  it("does not defer the report of an unretired predecessor that has no fresh-sandbox fallback", async () => {
    const f = await fixture({ runtimeMode: "native" });
    const err = new NativePredecessorRetirementUnprovenError(randomUUID(), "sandbox-lease-1",
      new Error("runner_state_identity_mismatch: remote_warm_session_unproven"));
    await f.completion.failRun({ ...f.failure(err), legacyAdapterEntered: false, nativeDispatchMayHaveStarted: false,
      predecessorRetirementFallback: null });
    const write = f.deps.setRunStatusIfRunning.mock.calls.find(call => call[1] === "failed");
    expect(write?.[3]).not.toHaveProperty("predecessorRetirementRetry");
  });

  it("records preDispatchTaskWait and suppresses immediate recovery when predecessor fallback retry is waiting on a pending human response", async () => {
    const f = await fixture({ runtimeMode: "native" }, "PTW1");
    const [issue] = await db.insert(issues).values({
      companyId: f.run.companyId,
      title: "Waiting on confirmation",
      assigneeAgentId: f.agent.id,
      status: "in_review",
    }).returning();
    const predecessorRunId = randomUUID();
    const err = new NativePredecessorRetirementUnprovenError(predecessorRunId, "sandbox-lease-1",
      new Error("Plugin-provided Runner execution operation unavailable; reconcile the same task before retrying"));
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({
      outcome: "not_scheduled",
      reason: "Conversation retry is waiting for a response to a pending question or approval",
      errorCode: "issue_waiting_for_response",
      issueId: issue!.id,
    } as never);

    await f.completion.failRun({
      ...f.failure(err),
      issueId: issue!.id,
      legacyAdapterEntered: false,
      nativeDispatchMayHaveStarted: false,
      predecessorRetirementFallback: {
        version: 1,
        providerWorkStarted: false,
        predecessorRunId,
        replacedProviderLeaseIds: ["sandbox-lease-1"],
      },
    });

    const failed = await read(f.run.id);
    expect(failed.resultJson).toMatchObject({
      continuationScheduling: "refused",
      preDispatchTaskWait: {
        version: 1,
        providerWorkStarted: false,
        errorCode: "issue_waiting_for_response",
      },
    });
    expect(f.deps.releaseIssueExecutionAndPromote).toHaveBeenCalledWith(
      expect.objectContaining({ id: f.run.id }),
      expect.objectContaining({ suppressImmediateRecovery: true }),
    );
  });

  it("does not record preDispatchTaskWait or suppress immediate recovery when predecessor fallback retry is refused for a non-wait reason", async () => {
    const f = await fixture({ runtimeMode: "native" }, "PTW2");
    const [issue] = await db.insert(issues).values({
      companyId: f.run.companyId,
      title: "Agent not invokable",
      assigneeAgentId: f.agent.id,
      status: "in_progress",
    }).returning();
    const predecessorRunId = randomUUID();
    const err = new NativePredecessorRetirementUnprovenError(predecessorRunId, "sandbox-lease-1",
      new Error("Plugin-provided Runner execution operation unavailable; reconcile the same task before retrying"));
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({
      outcome: "not_scheduled",
      reason: "Scheduled retry suppressed because the agent is not invokable",
      errorCode: "agent_not_invokable",
      issueId: issue!.id,
    } as never);

    await f.completion.failRun({
      ...f.failure(err),
      issueId: issue!.id,
      legacyAdapterEntered: false,
      nativeDispatchMayHaveStarted: false,
      predecessorRetirementFallback: {
        version: 1,
        providerWorkStarted: false,
        predecessorRunId,
        replacedProviderLeaseIds: ["sandbox-lease-1"],
      },
    });

    const failed = await read(f.run.id);
    expect(failed.resultJson).toMatchObject({ continuationScheduling: "refused" });
    expect(failed.resultJson).not.toHaveProperty("preDispatchTaskWait");
    expect(f.deps.releaseIssueExecutionAndPromote).toHaveBeenCalledWith(
      expect.objectContaining({ id: f.run.id }),
      expect.objectContaining({ suppressImmediateRecovery: false }),
    );
  });

  it("records preDispatchTaskWait and suppresses immediate recovery when a transient native pre-dispatch retry is waiting on a pending human response", async () => {
    const f = await fixture({ runtimeMode: "native" }, "PTW3");
    const [issue] = await db.insert(issues).values({
      companyId: f.run.companyId,
      title: "Transient pre-dispatch while waiting",
      assigneeAgentId: f.agent.id,
      status: "in_review",
    }).returning();
    const dbErr = Object.assign(new Error("could not serialize access"), { code: "40001" });
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({
      outcome: "not_scheduled",
      reason: "Conversation retry is waiting for a response to a pending question or approval",
      errorCode: "issue_waiting_for_response",
      issueId: issue!.id,
    } as never);

    await f.completion.failRun({
      ...f.failure(dbErr),
      issueId: issue!.id,
      legacyAdapterEntered: false,
      nativeDispatchMayHaveStarted: false,
      predecessorRetirementFallback: null,
    });

    const failed = await read(f.run.id);
    expect(failed.resultJson).toMatchObject({
      nativePreDispatchFailure: { version: 1, providerWorkStarted: false },
      preDispatchTaskWait: {
        version: 1,
        providerWorkStarted: false,
        errorCode: "issue_waiting_for_response",
      },
    });
    expect(f.deps.releaseIssueExecutionAndPromote).toHaveBeenCalledWith(
      expect.objectContaining({ id: f.run.id }),
      expect.objectContaining({ suppressImmediateRecovery: true }),
    );
  });

  it("classifies refused plugin task resumes in failRun out of adapter_failed while preserving exact resume diagnostics", async () => {
    const interruption = {
      at: "2099-01-01T00:00:00.000Z",
      disposition: "retryable_failure",
      reason: "native_session_interrupted",
      providerAttempt: 1,
      stderrTail: "Failed query during event append",
      providerSessionEstablished: true,
      checkpointExists: true,
    };
    const fTransient = await fixture({ runtimeMode: "native" }, "PT1");
    const [issue1] = await db.insert(issues).values({ companyId: fTransient.run.companyId, title: "Unconfirmed checkpoint" }).returning();
    await db.update(heartbeatRuns).set({ nativeIssueId: issue1!.id }).where(eq(heartbeatRuns.id, fTransient.run.id));
    const leaseOwner = `runner:resume:${randomUUID()}`;
    await db.insert(nativeRunFinalizations).values({
      runId: fTransient.run.id,
      companyId: fTransient.run.companyId,
      issueId: issue1!.id,
      phase: "observed",
      attempt: 1,
      leaseOwner,
      leaseExpiresAt: new Date(Date.now() + 20 * 60_000),
      recoveryHistory: [interruption],
    });
    const unconfirmed = createUnconfirmedPluginCheckpointError({ executionStopped: true });
    await fTransient.completion.failRun(fTransient.failure(new Error("checkpoint read failed", { cause: unconfirmed })));
    const failedTransient = await read(fTransient.run.id);
    expect(failedTransient).toMatchObject({
      status: "failed",
      errorCode: "native_session_interrupted",
      resultJson: expect.objectContaining({
        nativeExactResumeRefusal: expect.objectContaining({
          originalFailureCode: "native_session_interrupted",
          interruptedAttempt: 1,
          refusal: "checkpoint read failed",
        }),
      }),
    });
    expect(agentRunFailureCause({ errorCode: failedTransient.errorCode, providerFailureCategory: null })).toBe("platform_error");
    expect(continuesAutomatically(failedTransient)).toBe(true);
    const { settleUnstartedNativeSessionResume } = await import("../native-runtime/native-failed-run-owner-release.js");
    await expect(settleUnstartedNativeSessionResume(db, { runId: fTransient.run.id, leaseOwner, attempt: 1 })).resolves.toBe(true);
    const [coordinator] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, fTransient.run.id));
    expect(coordinator).toMatchObject({ phase: "terminal_failure", failureCode: "native_session_interrupted" });

    const fPermanent = await fixture({ runtimeMode: "native" }, "PT2");
    await fPermanent.completion.failRun(fPermanent.failure(pluginTaskResumeRefused("predecessor_candidate_missing_session_not_retained")));
    const failedPermanent = await read(fPermanent.run.id);
    expect(failedPermanent).toMatchObject({
      status: "failed",
      errorCode: "runner_harness_state_mismatch",
    });
    expect(agentRunFailureCause({ errorCode: failedPermanent.errorCode, providerFailureCategory: null })).toBe("platform_error");
  });

  it.each([
    ["with reason", new Error("native_portable_task_ownership_unverified (reason: portable_claim_missing)")],
    ["wrapped in cause", new Error("reattach failed", { cause: new Error("native_portable_task_ownership_unverified (reason: reused_lease_receipt_missing)") })],
    ["bare prefix", new Error("native_portable_task_ownership_unverified")],
  ] as const)("classifies native_portable_task_ownership_unverified (%s) in failRun and failRunSetup as permanent native_portable_task_ownership_unverified", async (_label, err) => {
    const f = await fixture({ runtimeMode: "native" }, `PO${randomUUID().slice(0, 4)}`);
    await f.completion.failRun({ ...f.failure(err), legacyAdapterEntered: false });
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({
      status: "failed",
      errorCode: "native_portable_task_ownership_unverified",
    });
    expect(agentRunFailureCause({ errorCode: failed.errorCode, providerFailureCategory: null })).toBe("platform_error");
    expect(continuesAutomatically(failed)).toBe(false);
    expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();

    const fSetup = await fixture({ runtimeMode: "legacy" }, `PS${randomUUID().slice(0, 4)}`);
    await fSetup.completion.failRunSetup(fSetup.setup(err));
    const failedSetup = await read(fSetup.run.id);
    expect(failedSetup).toMatchObject({
      status: "failed",
      errorCode: "native_portable_task_ownership_unverified",
    });
    expect(agentRunFailureCause({ errorCode: failedSetup.errorCode, providerFailureCategory: null })).toBe("platform_error");
    expect(continuesAutomatically(failedSetup)).toBe(false);
    expect(fSetup.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
  });

  it.each([
    { label: "settling pending cleanup", mode: "settling" as const, expectedCode: "pending_task_workspace_recovery_settling", retryExpected: true },
    { label: "non-settling failed cleanup", mode: "stalled" as const, expectedCode: "pending_task_workspace_recovery_hold", retryExpected: false },
  ])("classifies $label workspace recovery hold in failRunSetup out of setup_failed and preserves pending selection", async ({ mode, expectedCode, retryExpected }) => {
    const f = await fixture({ runtimeMode: "legacy" }, `WH${randomUUID().slice(0, 4)}`);
    const [issue] = await db.insert(issues).values({
      companyId: f.run.companyId,
      assigneeAgentId: f.agent.id,
      status: "todo",
      title: "Pending selection behind recovery hold",
    }).returning();
    const [previousRun] = await db.insert(heartbeatRuns).values({
      companyId: f.run.companyId,
      agentId: f.agent.id,
      nativeIssueId: issue.id,
      runtimeMode: "native",
      status: "failed",
      finishedAt: new Date(),
      contextSnapshot: { issueId: issue.id },
    }).returning();
    await db.insert(nativeRunFinalizations).values({
      companyId: f.run.companyId,
      issueId: issue.id,
      runId: previousRun.id,
      phase: mode === "settling" ? "committed" : "terminal_failure",
    });
    const [environment] = await db.insert(environments).values({
      name: `recovery-setup-${randomUUID()}`,
      driver: "sandbox",
    }).returning();
    await db.insert(environmentLeases).values({
      companyId: f.run.companyId,
      environmentId: environment.id,
      heartbeatRunId: previousRun.id,
      issueId: issue.id,
      status: mode === "settling" ? "pending_cleanup" : "released",
      leasePolicy: "ephemeral",
      provider: "sandbox",
      providerLeaseId: `sbx-${randomUUID()}`,
      releasedAt: mode === "settling" ? null : new Date(),
      cleanupStatus: "failed",
    });
    const workspaces = executionWorkspaceService(db);
    await workspaces.selectTaskWorkspace({
      companyId: f.run.companyId,
      issueId: issue.id,
      actor: { type: "board", userId: "board-user", companyIds: [f.run.companyId], source: "local_implicit" },
      selection: { kind: "task_directory" },
      expectedBindingRevision: 0,
      requestKey: `selection-${randomUUID()}`,
    });
    const caughtError = await workspaces.applyPendingTaskWorkspaceSelection({
      companyId: f.run.companyId,
      issueId: issue.id,
      runId: f.run.id,
      actor: { type: "agent", agentId: f.agent.id, companyId: f.run.companyId, source: "agent_key" },
    }).then(() => null, (err: unknown) => err);
    expect(caughtError).toBeInstanceOf(Error);

    if (retryExpected) {
      f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({ outcome: "scheduled", run: { id: "retry-1" } } as never);
    }
    await f.completion.failRunSetup(f.setup(caughtError));
    const failed = await read(f.run.id);
    expect(failed).toMatchObject({
      status: "failed",
      errorCode: expectedCode,
    });
    expect(agentRunFailureCause({ errorCode: failed.errorCode, providerFailureCategory: null })).toBe("platform_error");
    expect(continuesAutomatically(failed)).toBe(false);
    if (retryExpected) {
      expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledTimes(1);
    } else {
      expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
    }
    if (mode === "settling") {
      expect(sourceRunPersonOwnedReason(failed)).toBe(expectedCode);
    }
    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(updatedIssue.workspacePendingSelection).not.toBeNull();
  });

  it.each([
    ["paperclip_runner_attachment_staging_not_authorized", "task_changed", "no longer active or authorized"],
    ["paperclip_runner_attachment_staging_count_denied", "platform_error", "staging limit"],
  ] as const)(
    "classifies pre-claim %s in failRun permanently and settles open restart recovery coordinators",
    async (refusalCode, expectedCause, expectedActionFragment) => {
      const f = await fixture({ runtimeMode: "native" }, `AS${randomUUID().slice(0, 4)}`);
      const [issue] = await db.insert(issues).values({
        companyId: f.run.companyId,
        title: `Attachment staging refusal ${refusalCode}`,
        assigneeAgentId: f.agent.id,
        status: "in_progress",
      }).returning();
      await db.update(heartbeatRuns).set({ nativeIssueId: issue!.id, nativePhase: "observed" }).where(eq(heartbeatRuns.id, f.run.id));
      const claim = {
        kind: "reattach_remote_runner" as const,
        runId: f.run.id,
        leaseOwner: `restart-recovery:${randomUUID()}`,
        controllerGeneration: 2,
        providerAttempt: 1,
        restartKind: "hard" as const,
        recoveryRequestId: null,
        remote: { providerLeaseId: "sandbox-lease", remoteCwd: "/workspace" },
      };
      await db.insert(nativeRunFinalizations).values({
        runId: f.run.id,
        companyId: f.run.companyId,
        issueId: issue!.id,
        phase: "observed",
        attempt: claim.providerAttempt,
        leaseOwner: claim.leaseOwner,
        leaseExpiresAt: new Date(Date.now() + 20 * 60_000),
        controllerGeneration: claim.controllerGeneration,
        recoveryState: "awaiting_runner_reattach",
        nextAttemptAt: new Date(Date.now() + 30_000),
        controlDeadlineAt: new Date(Date.now() + 60_000),
      });
      await f.completion.failRun({
        ...f.failure(new Error(refusalCode)),
        issueId: issue!.id,
        legacyAdapterEntered: false,
        nativeRestartRecovery: claim,
      });
      const failed = await read(f.run.id);
      expect(failed).toMatchObject({
        status: "failed",
        errorCode: refusalCode,
        nativePhase: "terminal_failure",
        executionControlDeadlineAt: null,
      });
      expect(continuesAutomatically(failed!)).toBe(false);
      expect(agentRunFailureCause({ errorCode: failed!.errorCode, providerFailureCategory: null })).toBe(expectedCause);
      expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
      expect(f.deps.releaseIssueExecutionAndPromote).toHaveBeenCalledWith(
        expect.objectContaining({ id: f.run.id }),
        expect.objectContaining({ suppressImmediateRecovery: true }),
      );
      const [coordinator] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.run.id));
      expect(coordinator).toMatchObject({
        phase: "terminal_failure",
        failureCode: refusalCode,
        recoveryState: "blocked",
        leaseOwner: null,
        leaseExpiresAt: null,
        nextAttemptAt: null,
        controlDeadlineAt: null,
        failureDetail: {
          originalFailureCode: refusalCode,
          recoverable: false,
          nextAction: expect.stringContaining(expectedActionFragment),
        },
      });
      const actions = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issue!.id));
      expect(actions).toHaveLength(1);
      expect(actions[0]).toMatchObject({
        status: "active",
        kind: "active_run_watchdog",
        ownerType: "board",
        cause: refusalCode,
        wakePolicy: null,
        nextAction: expect.stringContaining(expectedActionFragment),
      });

      const fSetup = await fixture({ runtimeMode: "legacy" }, `SU${randomUUID().slice(0, 4)}`);
      await fSetup.completion.failRunSetup(fSetup.setup(new Error(refusalCode)));
      const failedSetup = await read(fSetup.run.id);
      expect(failedSetup).toMatchObject({ status: "failed", errorCode: refusalCode });
      expect(continuesAutomatically(failedSetup!)).toBe(false);
      expect(agentRunFailureCause({ errorCode: failedSetup!.errorCode, providerFailureCategory: null })).toBe(expectedCause);
      expect(fSetup.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
    },
  );

  it("preserves platform error codes instead of flattening pre-execution native failures to adapter_failed", async () => {
    const interruption = {
      at: "2099-01-01T00:00:00.000Z",
      disposition: "retryable_failure",
      reason: "native_session_interrupted",
      providerAttempt: 1,
      stderrTail: "runnerd exited unexpectedly",
      providerSessionEstablished: true,
      checkpointExists: true,
    };
    const cases = [
      {
        name: "runner_remote_process_identity_unavailable",
        err: new Error("runner_remote_process_identity_unavailable"),
        expectedCode: "runner_remote_process_identity_unavailable",
        withExactResume: false,
      },
      {
        name: "native_log_source_coverage_unproven",
        err: new Error("native_log_source_coverage_unproven"),
        expectedCode: "native_log_source_coverage_unproven",
        withExactResume: true,
      },
      {
        name: "runner_state_identity_mismatch: prior_attach_failed",
        err: new Error("runner_state_identity_mismatch: prior_attach_failed: unknown"),
        expectedCode: "runner_harness_state_mismatch",
        withExactResume: true,
      },
      {
        name: "runner_state_identity_mismatch: prior_owner_terminal_state_indeterminate",
        err: new Error("runner_state_identity_mismatch: prior_owner_terminal_state_indeterminate; warm_recovery_refused=journal_terminal_unsettled"),
        expectedCode: "runner_harness_state_mismatch",
        withExactResume: true,
      },
      {
        name: "prior_owner_terminal_state_indeterminate",
        err: new Error("prior_owner_terminal_state_indeterminate"),
        expectedCode: "runner_harness_state_mismatch",
        withExactResume: false,
      },
      {
        name: "native_session_supervisor_busy",
        err: new Error("wrapped", { cause: new Error("native_session_supervisor_busy") }),
        expectedCode: "native_session_supervisor_busy",
        withExactResume: false,
      },
    ] as const;

    for (const scenario of cases) {
      const f = await fixture({ runtimeMode: "native" }, `PF${randomUUID().slice(0, 4)}`);
      const [issue] = await db.insert(issues).values({
        companyId: f.run.companyId,
        title: `Platform failure ${scenario.name}`,
        assigneeAgentId: f.agent.id,
        status: "in_progress",
      }).returning();
      await db.update(heartbeatRuns).set({ nativeIssueId: issue!.id }).where(eq(heartbeatRuns.id, f.run.id));
      await db.insert(nativeRunFinalizations).values({
        runId: f.run.id,
        companyId: f.run.companyId,
        issueId: issue!.id,
        phase: "observed",
        attempt: 1,
        leaseOwner: `runner:${randomUUID()}`,
        leaseExpiresAt: new Date(Date.now() + 20 * 60_000),
        recoveryHistory: scenario.withExactResume ? [interruption] : [],
      });

      await f.completion.failRun(f.failure(scenario.err));
      const failed = await read(f.run.id);
      expect(failed, scenario.name).toMatchObject({ status: "failed", errorCode: scenario.expectedCode });
      expect(agentRunFailureCause({ errorCode: failed!.errorCode, providerFailureCategory: null }), scenario.name)
        .toBe("platform_error");
      if (scenario.withExactResume) {
        expect(failed!.resultJson, scenario.name).toHaveProperty("nativeExactResumeRefusal");
      }
    }

    // Ordinary queued-request identity mismatches keep adapter_failed for failed-run-retry compatibility.
    const ordinary = await fixture({ runtimeMode: "native" }, `OR${randomUUID().slice(0, 4)}`);
    await ordinary.completion.failRun(ordinary.failure(new Error("runner_state_identity_mismatch: prior_owner_active")));
    expect(await read(ordinary.run.id)).toMatchObject({ status: "failed", errorCode: "adapter_failed" });
  });

  it("records successorRunId on the native coordinator when runner_revision_wait is scheduled", async () => {
    const f = await fixture({ runtimeMode: "native" });
    const [issue] = await db.insert(issues).values({
      companyId: f.run.companyId,
      title: "Runner update wait",
      assigneeAgentId: f.agent.id,
      status: "in_progress",
    }).returning();
    await db.update(heartbeatRuns).set({
      nativeIssueId: issue!.id,
      contextSnapshot: { issueId: issue!.id },
    }).where(eq(heartbeatRuns.id, f.run.id));
    await db.insert(nativeRunFinalizations).values({
      companyId: f.run.companyId,
      issueId: issue!.id,
      runId: f.run.id,
      phase: "terminal_failure",
      failureCode: "runner_revision_mismatch",
    });
    const [successor] = await db.insert(heartbeatRuns).values({
      companyId: f.run.companyId,
      agentId: f.agent.id,
      status: "scheduled_retry",
      retryOfRunId: f.run.id,
      scheduledRetryReason: "runner_revision_wait",
    }).returning();
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({
      outcome: "scheduled",
      run: successor!,
      dueAt: new Date("2099-01-01T00:00:00.000Z"),
      attempt: 1,
      maxAttempts: 10,
      reusedExisting: false,
    });
    const mismatch = Object.assign(
      new Error("The remote Runner is being updated to match this Paperclip version. Paperclip will check again automatically."),
      {
        data: environmentTaskErrorCodeData(new PluginEnvironmentTaskError("runner_revision_mismatch")),
        pluginTaskError: { operation: "describe", errorCode: "runner_revision_mismatch" },
      },
    );
    await f.completion.failRun(f.failure(mismatch));
    const [coordinator] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.run.id));
    expect(coordinator?.failureDetail).toMatchObject({ successorRunId: successor!.id });
  });

  it("settles an unclaimed observed native coordinator (including SIGTERM recoveryState) when runner_revision_wait is scheduled so the successor does not hang", async () => {
    const { hasPendingRunCleanup } = await import("../execution-blocker.js");
    const f = await fixture({ runtimeMode: "native" });
    const [issue] = await db.insert(issues).values({
      companyId: f.run.companyId,
      title: "Pre-claim runner mismatch during shutdown",
      assigneeAgentId: f.agent.id,
      status: "in_progress",
    }).returning();
    await db.update(heartbeatRuns).set({
      nativeIssueId: issue!.id,
      contextSnapshot: { issueId: issue!.id },
    }).where(eq(heartbeatRuns.id, f.run.id));
    await db.insert(nativeRunFinalizations).values({
      companyId: f.run.companyId,
      issueId: issue!.id,
      runId: f.run.id,
      phase: "observed",
      attempt: 0,
      leaseOwner: null,
      controllerBootId: null,
      resultId: null,
      recoveryState: "awaiting_runner_reattach",
    });
    const [successor] = await db.insert(heartbeatRuns).values({
      companyId: f.run.companyId,
      agentId: f.agent.id,
      status: "scheduled_retry",
      retryOfRunId: f.run.id,
      scheduledRetryReason: "runner_revision_wait",
    }).returning();
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({
      outcome: "scheduled",
      run: successor!,
      dueAt: new Date("2099-01-01T00:00:00.000Z"),
      attempt: 1,
      maxAttempts: 10,
      reusedExisting: false,
    });
    const mismatch = Object.assign(
      new Error("The remote Runner is being updated to match this Paperclip version. Paperclip will check again automatically."),
      {
        data: environmentTaskErrorCodeData(new PluginEnvironmentTaskError("runner_revision_mismatch")),
        pluginTaskError: { operation: "describe", errorCode: "runner_revision_mismatch" },
      },
    );
    await f.completion.failRun(f.failure(mismatch));
    const [coordinator] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.run.id));
    expect(coordinator).toMatchObject({
      phase: "terminal_failure",
      failureCode: "runner_revision_mismatch",
      recoveryState: null,
      failureDetail: expect.objectContaining({ successorRunId: successor!.id }),
    });
    expect(await hasPendingRunCleanup(db, f.run.companyId, f.run.id)).toBe(false);
  });

  it("settles an unclaimed observed native coordinator even when bounded retry is exhausted", async () => {
    const f = await fixture({ runtimeMode: "native" });
    const [issue] = await db.insert(issues).values({
      companyId: f.run.companyId,
      title: "Pre-claim runner mismatch retry exhausted",
      assigneeAgentId: f.agent.id,
      status: "in_progress",
    }).returning();
    await db.update(heartbeatRuns).set({
      nativeIssueId: issue!.id,
      contextSnapshot: { issueId: issue!.id },
    }).where(eq(heartbeatRuns.id, f.run.id));
    await db.insert(nativeRunFinalizations).values({
      companyId: f.run.companyId,
      issueId: issue!.id,
      runId: f.run.id,
      phase: "observed",
      attempt: 0,
      leaseOwner: null,
      controllerBootId: null,
      resultId: null,
      recoveryState: "awaiting_runner_reattach",
    });
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({
      outcome: "retry_exhausted",
      attempt: 10,
      maxAttempts: 10,
    });
    const mismatch = Object.assign(
      new Error("The remote Runner is being updated to match this Paperclip version. Paperclip will check again automatically."),
      {
        data: environmentTaskErrorCodeData(new PluginEnvironmentTaskError("runner_revision_mismatch")),
        pluginTaskError: { operation: "describe", errorCode: "runner_revision_mismatch" },
      },
    );
    await f.completion.failRun(f.failure(mismatch));
    const [coordinator] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.run.id));
    expect(coordinator).toMatchObject({
      phase: "terminal_failure",
      failureCode: "runner_revision_mismatch",
      recoveryState: null,
    });
    const { hasPendingRunCleanup } = await import("../execution-blocker.js");
    expect(await hasPendingRunCleanup(db, f.run.companyId, f.run.id)).toBe(false);
  });

  it("does not overwrite a claimed native coordinator during pre-claim retry settlement", async () => {
    const f = await fixture({ runtimeMode: "native" });
    const [issue] = await db.insert(issues).values({
      companyId: f.run.companyId,
      title: "Claimed coordinator stays intact",
      assigneeAgentId: f.agent.id,
      status: "in_progress",
    }).returning();
    await db.update(heartbeatRuns).set({
      nativeIssueId: issue!.id,
      contextSnapshot: { issueId: issue!.id },
    }).where(eq(heartbeatRuns.id, f.run.id));
    await db.insert(nativeRunFinalizations).values({
      companyId: f.run.companyId,
      issueId: issue!.id,
      runId: f.run.id,
      phase: "observed",
      attempt: 1,
      leaseOwner: "controller-1",
      controllerBootId: "boot-1",
      resultId: null,
      recoveryState: "awaiting_runner_reattach",
    });
    const [successor] = await db.insert(heartbeatRuns).values({
      companyId: f.run.companyId,
      agentId: f.agent.id,
      status: "scheduled_retry",
      retryOfRunId: f.run.id,
      scheduledRetryReason: "runner_revision_wait",
    }).returning();
    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({
      outcome: "scheduled",
      run: successor!,
      dueAt: new Date("2099-01-01T00:00:00.000Z"),
      attempt: 1,
      maxAttempts: 10,
      reusedExisting: false,
    });
    const mismatch = Object.assign(
      new Error("The remote Runner is being updated to match this Paperclip version. Paperclip will check again automatically."),
      {
        data: environmentTaskErrorCodeData(new PluginEnvironmentTaskError("runner_revision_mismatch")),
        pluginTaskError: { operation: "describe", errorCode: "runner_revision_mismatch" },
      },
    );
    await f.completion.failRun(f.failure(mismatch));
    const [coordinator] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, f.run.id));
    expect(coordinator).toMatchObject({
      phase: "observed",
      attempt: 1,
      leaseOwner: "controller-1",
      recoveryState: "awaiting_runner_reattach",
    });
  });

  it.each(["run", "setup"] as const)(
    "stops promising automatic runner checks once runner_revision_wait retries are exhausted or not scheduled (%s)",
    async (phase) => {
      for (const [outcome, expectedPhrase] of [
        ["retry_exhausted", /exhausted|stopped|Retry/i],
        ["not_scheduled", /not retrying automatically|Retry/i],
      ] as const) {
        const f = await fixture({ runtimeMode: "native" }, `RV${randomUUID().slice(0, 4)}`);
        const mismatch = Object.assign(
          new Error("The remote Runner is being updated to match this Paperclip version. Paperclip will check again automatically."),
          {
            data: environmentTaskErrorCodeData(new PluginEnvironmentTaskError("runner_revision_mismatch")),
            pluginTaskError: { operation: "describe", errorCode: "runner_revision_mismatch" },
          },
        );
        f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce(
          outcome === "retry_exhausted"
            ? { outcome: "retry_exhausted", attempt: 11, maxAttempts: 10 }
            : { outcome: "not_scheduled", reason: "unsupported" } as never,
        );
        if (phase === "setup") {
          await f.completion.failRunSetup(f.setup(mismatch));
        } else {
          await f.completion.failRun(f.failure(mismatch));
        }
        const failed = await read(f.run.id);
        expect(failed, `${phase}/${outcome}`).toMatchObject({ status: "failed", errorCode: "runner_revision_mismatch" });
        expect(failed?.error, `${phase}/${outcome}`).not.toContain("Paperclip will check again automatically.");
        expect(failed?.error, `${phase}/${outcome}`).toMatch(expectedPhrase);

        const errorEvents = await db
          .select({ message: heartbeatRunEvents.message })
          .from(heartbeatRunEvents)
          .where(and(eq(heartbeatRunEvents.runId, f.run.id), eq(heartbeatRunEvents.eventType, "error")));
        expect(errorEvents.length).toBeGreaterThan(0);
        for (const event of errorEvents) {
          expect(event.message, `${phase}/${outcome} event`).not.toContain("Paperclip will check again automatically.");
          expect(event.message, `${phase}/${outcome} event`).toMatch(expectedPhrase);
        }
      }
    },
  );

  it.each([
    ["setup", "direct ChatCompletionSupersededError", () => new ChatCompletionSupersededError()],
    ["setup", "wrapped ChatCompletionSupersededError", () => new Error("retry setup failed", { cause: new ChatCompletionSupersededError() })],
    ["run", "direct ChatCompletionSupersededError", () => new ChatCompletionSupersededError()],
  ] as const)(
    "records chat_completion_superseded without retries when %s fails with %s",
    async (phase, _label, buildError) => {
      const f = await fixture(
        {
          runtimeMode: "native",
          contextSnapshot: { wakeReason: "chat_task_completed" },
        },
        `CS${randomUUID().slice(0, 4)}`,
      );

      if (phase === "setup") {
        await f.completion.failRunSetup({
          ...f.setup(buildError(), false),
          nativeDispatchMayHaveStarted: true,
        });
      } else {
        await f.completion.failRun(f.failure(buildError()));
      }

      const failed = await read(f.run.id);
      expect(failed).toMatchObject({
        status: "failed",
        errorCode: "chat_completion_superseded",
      });
      expect(failed.resultJson).not.toHaveProperty("failureCause");
      expect(
        agentRunFailureCause({ errorCode: failed.errorCode, providerFailureCategory: null }),
      ).toBe("task_changed");
      expect(f.deps.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
      expect(
        f.deps.scheduleInteractionContinuationInfrastructureRetryIfEligible,
      ).not.toHaveBeenCalled();
      expect(f.deps.releaseIssueExecutionAndPromote).toHaveBeenCalledWith(
        expect.objectContaining({ id: f.run.id, errorCode: "chat_completion_superseded" }),
        expect.objectContaining({ suppressImmediateRecovery: true }),
      );
      expect(f.deps.finalizeAgentStatus).toHaveBeenCalledWith(
        f.agent.id,
        "failed",
        expect.any(String),
        expect.objectContaining({ keepIdleOnFailure: true }),
      );
    },
  );

  it("routes a plugin environment driver with no running worker to plugin_worker_unavailable in failRunSetup", async () => {
    const f = await fixture({ runtimeMode: "legacy" }, `PW${randomUUID().slice(0, 4)}`);
    const pluginId = randomUUID();
    const pluginKey = `acme.cold-wake-${pluginId.slice(0, 8)}`;
    const driverKey = "cold-driver";
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey,
      packageName: "@acme/cold-wake",
      version: "1.0.0",
      apiVersion: 1,
      categories: ["automation"],
      manifestJson: {
        id: pluginKey,
        apiVersion: 1,
        version: "1.0.0",
        displayName: "Cold Wake Driver",
        description: "Test cold-wake plugin environment driver",
        author: "Acme",
        categories: ["automation"],
        capabilities: ["environment.drivers.register"],
        entrypoints: { worker: "dist/worker.js" },
        environmentDrivers: [{ driverKey, displayName: "Cold Driver", configSchema: { type: "object" } }],
      },
      status: "ready",
      installOrder: 1,
      updatedAt: new Date(),
    } as never);
    const environment = await environmentService(db).create(f.run.companyId, {
      name: "Cold Wake Plugin Env",
      driver: "plugin",
      status: "active",
      config: { pluginKey, driverKey, driverConfig: {} },
      envVars: {},
    });
    const runtime = environmentRuntimeService(db, {
      pluginWorkerManager: {
        isRunning: () => false,
        getWorker: () => null,
        call: vi.fn(),
      } as never,
    });
    const orchestrator = environmentRunOrchestrator(db, { environmentRuntime: runtime });
    const outerErr = await orchestrator
      .acquireLease({
        companyId: f.run.companyId,
        environment: environment as never,
        issueId: null,
        agentId: f.agent.id,
        heartbeatRunId: f.run.id,
        persistedExecutionWorkspace: null,
        executionWorkspaceSettings: null,
        adapterType: "process",
      })
      .catch((err: unknown) => err);

    f.deps.scheduleBoundedRetryForRun.mockResolvedValueOnce({
      outcome: "not_scheduled",
      reason: "Fixture scheduler boundary",
      issueId: null,
    });
    await f.completion.failRunSetup(f.setup(outerErr, false));

    const failed = await read(f.run.id);
    expect(failed).toMatchObject({
      status: "failed",
      errorCode: "plugin_worker_unavailable",
      resultJson: {
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
        environmentProvider: { environmentId: environment.id, environmentName: "Cold Wake Plugin Env" },
      },
    });
    expect(f.deps.scheduleBoundedRetryForRun).toHaveBeenCalledWith(
      expect.objectContaining({ id: f.run.id, errorCode: "plugin_worker_unavailable" }),
      f.agent,
    );
  });
});
