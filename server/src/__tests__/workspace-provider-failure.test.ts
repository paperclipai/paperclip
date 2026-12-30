import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  createRequest,
  definePlugin,
  isJsonRpcResponse,
  JsonRpcCallError,
  parseMessage,
  PLUGIN_RPC_ERROR_CODES,
  PluginWorkspaceOperationError,
  serializeMessage,
  startWorkerRpcHost,
  WORKSPACE_OPERATION_FAILURE_REASONS,
  type JsonRpcResponse,
} from "@paperclipai/plugin-sdk";
import { HttpError } from "../errors.js";
import { findPluginWorkerUnavailableError, PluginWorkerUnavailableError } from "../services/plugin-worker-unavailable-error.js";
import {
  findRetryableWorkspaceStorageSetupCode,
  findWorkspaceProviderFailure,
  readWorkspaceProviderFailure,
  workspaceProviderCallFailure,
  workspaceProviderFailureMessage,
} from "../services/workspace-provider-failure.js";
import {
  buildNoRunningExecutionNoticeSeed,
  buildNonRetryableContinuationNoticeSeed,
  buildStrandedRecoveryEscalationNotice,
} from "../services/recovery/stranded-notice.js";

const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const params = {
  pluginId: id(1), companyId: id(2), projectId: id(3), executionWorkspaceId: id(4), agentId: id(9),
  operationId: "operation-1", generation: 0, deadline: "2099-01-01T00:00:00.000Z", runId: null,
  operation: { kind: "prepare", source: { id: id(5), revision: "source-v1", repoUrl: null, repoRef: null, defaultRef: null },
    mode: "shared_workspace", strategy: "project_primary", branchName: null, baseRef: null, existing: null },
};

/** The error Core receives when a real worker's `onWorkspaceOperation` throws. */
async function providerRejection(error: unknown): Promise<JsonRpcCallError> {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const lines = createInterface({ input: stdout });
  const worker = startWorkerRpcHost({ stdin, stdout, plugin: definePlugin({
    async setup() {},
    async onWorkspaceOperation() { throw error; },
  }) });
  try {
    const response = await new Promise<JsonRpcResponse>((resolve) => {
      lines.on("line", (line) => {
        const message = parseMessage(line);
        if (isJsonRpcResponse(message)) resolve(message);
      });
      stdin.write(serializeMessage(createRequest("workspaceOperation", params, "workspace-test")));
    });
    if (!("error" in response) || !response.error) throw new Error("Expected RPC error");
    return new JsonRpcCallError(response.error);
  } finally {
    worker.stop(); lines.close(); stdin.destroy(); stdout.destroy();
  }
}

describe("workspace provider call failures", () => {
  it("tells transport failures apart and keeps the retry hint only where the outcome is unknown", () => {
    const refusal = new PluginWorkerUnavailableError({ pluginId: "plugin-1", workerStatus: null, message: "worker is not running" });
    const cases = [
      [refusal, "worker_unavailable", "Workspace storage provider is not running; retry the same workspace"],
      [new JsonRpcCallError({ code: PLUGIN_RPC_ERROR_CODES.TIMEOUT, message: "timed out after 310000ms" }), "timeout",
        "Workspace storage operation timed out; retry the same workspace"],
      [new JsonRpcCallError({ code: PLUGIN_RPC_ERROR_CODES.WORKER_UNAVAILABLE, message: "Worker process exited (code=1)" }), "worker_exited",
        "Workspace storage provider stopped during the operation; retry the same workspace"],
      [new Error("Plugin is held for idle sleep"), "transport", "Workspace storage operation is incomplete; retry the same workspace"],
    ] as const;
    for (const [error, kind, message] of cases) {
      const failure = workspaceProviderCallFailure(error);
      expect(failure).toBeInstanceOf(HttpError);
      expect(failure).toMatchObject({ status: 409, message, kind, reason: null, retryable: true,
        details: { code: "workspace_provider_failed", kind, reason: null, retryable: true } });
    }
    // No request reached the worker, so setup's bounded bootstrap retry still recognizes the refusal.
    expect(findPluginWorkerUnavailableError(workspaceProviderCallFailure(refusal))).toBe(refusal);
    expect(workspaceProviderCallFailure(cases[1][0]).cause).toBeUndefined();
  });

  it("passes a provider's closed reason through and says when retrying cannot help", async () => {
    const rejection = await providerRejection(new PluginWorkspaceOperationError("storage_grant_unavailable", "Project mount grants unavailable"));
    expect(rejection.code).toBe(PLUGIN_RPC_ERROR_CODES.WORKER_ERROR);
    const failure = workspaceProviderCallFailure(rejection);
    expect(failure.summary()).toEqual({ kind: "provider", reason: "storage_grant_unavailable", retryable: false });
    expect(failure.message).toBe("Project storage access is unavailable or out of date; reconcile the project's storage before retrying");
    expect(failure.message).not.toContain("retry the same workspace");
    // The provider's message and RPC error never become the run's error or cause.
    expect(failure.message).not.toContain("mount grants");
    expect(failure.cause).toBeUndefined();
  });

  it("gives every reason a fixed message and a retry decision", () => {
    const transient = new Set(["storage_pending", "runtime_unavailable", "runtime_updating", "capacity_unavailable", "remote_incomplete", "context_changed", "deadline_exceeded"]);
    for (const reason of WORKSPACE_OPERATION_FAILURE_REASONS) {
      const failure = workspaceProviderCallFailure(new JsonRpcCallError({ code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR, message: "private provider text",
        data: { schema: "paperclip/workspace-operation-error/v1", reason } }));
      expect(failure.summary()).toEqual({ kind: "provider", reason, retryable: transient.has(reason) });
      expect(failure.message).not.toContain("private");
      expect(failure.message.includes("retry the same workspace")).toBe(transient.has(reason));
    }
  });

  it("treats a provider error without a known reason as a reported failure, never parsing its text", async () => {
    for (const error of [new Error("configuration_unavailable"), Object.assign(new Error("x"), { workspaceFailureReason: "private" })]) {
      const failure = workspaceProviderCallFailure(await providerRejection(error));
      expect(failure.summary()).toEqual({ kind: "provider", reason: null, retryable: true });
      expect(failure.message).toBe("Workspace storage provider reported a failure; retry the same workspace");
    }
  });

  it("is found through setup's error wrappers", () => {
    const failure = workspaceProviderCallFailure(new Error("lost"));
    expect(findWorkspaceProviderFailure(new Error("setup failed", { cause: failure }))).toBe(failure);
    expect(findWorkspaceProviderFailure(new Error("other"))).toBeNull();
  });

  it("surfaces a saved binding_mismatch failure reason in the no-running-execution stranded notice and drops unknown text", () => {
    const inProgress = buildNoRunningExecutionNoticeSeed({
      status: "in_progress",
      attempts: 3,
      workspaceProviderFailure: "binding_mismatch",
    });
    expect(inProgress.body).toContain("after 3 tries");
    expect(inProgress.body).toContain("Saved workspace storage no longer matches this workspace");
    expect(inProgress.body).toContain("Press Retry");

    const todo = buildNoRunningExecutionNoticeSeed({
      status: "todo",
      workspaceProviderFailure: "binding_mismatch",
    });
    expect(todo.body).toContain("Saved workspace storage no longer matches this workspace");
    expect(todo.body).toContain("Press Retry to start it again.");

    const generic = buildNoRunningExecutionNoticeSeed({ status: "todo" });
    expect(generic.body).toBe(
      "Paperclip tried to start this task again, but it still could not start. Press Retry to start it again.",
    );

    // Arbitrary/raw provider strings are never echoed into user-facing notices.
    const unknownText = buildNoRunningExecutionNoticeSeed({
      status: "todo",
      workspaceProviderFailure: "raw provider stack trace" as never,
    });
    expect(unknownText.body).toBe(generic.body);

    const savedSummary = readWorkspaceProviderFailure({
      workspaceProviderFailure: { kind: "provider", reason: "binding_mismatch", retryable: false },
    });
    const escalated = buildStrandedRecoveryEscalationNotice({
      seed: buildNoRunningExecutionNoticeSeed({ status: "in_progress", attempts: 2, workspaceProviderFailure: savedSummary }),
      recoveryActionId: id(10),
      recoveryOwner: null,
      sourceRun: {
        id: id(11),
        status: "failed",
        errorCode: "setup_failed",
        errorSummary: workspaceProviderFailureMessage(savedSummary),
      },
    });
    expect(escalated.body).toContain("Saved workspace storage no longer matches this workspace");
    expect(escalated.body).toContain("after 2 tries");
  });

  it("names pending project storage without claiming a retry that recovery did not schedule", () => {
    const notice = buildStrandedRecoveryEscalationNotice({
      recoveryActionId: id(12),
      recoveryOwner: null,
      sourceRun: { id: id(13), status: "failed", errorCode: "workspace_storage_pending" },
    });
    expect(JSON.stringify(notice.presentation)).toContain("Project storage was still being prepared");
    expect(notice.body).toContain("no agent work started");
    expect(notice.body).not.toMatch(/retried automatically|tries again automatically/);
  });

  it.each([true, false])("names an unfinished project authentication check and claims an automatic retry only when one continues (%s)", continuesAutomatically => {
    const notice = buildStrandedRecoveryEscalationNotice({
      recoveryActionId: id(16),
      recoveryOwner: null,
      continuesAutomatically,
      sourceRun: { id: id(17), status: "failed", errorCode: "managed_project_auth_check_unavailable" },
    });
    expect(JSON.stringify(notice.presentation)).toContain("Environment check did not finish");
    expect(notice.body).toContain("no agent work started");
    if (continuesAutomatically) expect(notice.body).toContain("Paperclip tries again automatically.");
    else {
      expect(notice.body).not.toMatch(/tries again automatically/);
      expect(notice.body).toContain("Press Retry to start it again.");
    }
  });

  it.each([true, false])("names a Git repository that was in use and claims an automatic retry only when one continues (%s)", continuesAutomatically => {
    const notice = buildStrandedRecoveryEscalationNotice({
      recoveryActionId: id(18),
      recoveryOwner: null,
      continuesAutomatically,
      sourceRun: { id: id(19), status: "failed", errorCode: "workspace_repository_busy" },
    });
    expect(JSON.stringify(notice.presentation)).toContain("Task files were in use");
    expect(notice.body).toContain("no agent work started");
    expect(notice.body).toContain(continuesAutomatically ? "Paperclip tries again automatically." : "Press Retry to start it again.");
    if (!continuesAutomatically) expect(notice.body).not.toContain("tries again automatically");
  });

  it("names incomplete workspace storage without claiming a retry that recovery did not schedule", () => {
    const saved = readWorkspaceProviderFailure({
      workspaceProviderFailure: { kind: "provider", reason: "remote_incomplete", retryable: true },
    });
    const notice = buildStrandedRecoveryEscalationNotice({
      seed: buildNoRunningExecutionNoticeSeed({ status: "in_progress", workspaceProviderFailure: saved }),
      recoveryActionId: id(14),
      recoveryOwner: null,
      sourceRun: {
        id: id(15),
        status: "failed",
        errorCode: "workspace_storage_incomplete",
        errorSummary: workspaceProviderFailureMessage(saved),
      },
    });
    expect(JSON.stringify(notice.presentation)).toContain("Workspace storage operation did not finish");
    expect(JSON.stringify(notice.metadata)).toContain("Workspace storage operation is incomplete");
    expect(notice.body).toContain("no agent work started");
    expect(notice.body).not.toMatch(/retried automatically|tries again automatically/);
  });

  it("retries a timed-out workspace provider call as incomplete storage, but not a call with an unknown outcome", () => {
    const timedOut = workspaceProviderCallFailure(new JsonRpcCallError({ code: PLUGIN_RPC_ERROR_CODES.TIMEOUT, message: "private timeout text" }));
    expect(timedOut.summary()).toEqual({ kind: "timeout", reason: null, retryable: true });
    expect(findRetryableWorkspaceStorageSetupCode(new Error("setup failed", { cause: timedOut }))).toBe("workspace_storage_incomplete");
    for (const failure of [
      workspaceProviderCallFailure(new Error("Workspace provider changed the preparation deadline")),
      workspaceProviderCallFailure(new JsonRpcCallError({ code: PLUGIN_RPC_ERROR_CODES.WORKER_UNAVAILABLE, message: "worker exited" })),
    ]) expect(findRetryableWorkspaceStorageSetupCode(new Error("setup failed", { cause: failure }))).toBeNull();
  });

  it("retries a retryable provider error with null reason as incomplete storage while leaving unmapped reasons null", async () => {
    const unclassifiedProvider = workspaceProviderCallFailure(
      new JsonRpcCallError({ code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR, message: "private provider failure" }),
    );
    expect(unclassifiedProvider.summary()).toEqual({ kind: "provider", reason: null, retryable: true });
    expect(findRetryableWorkspaceStorageSetupCode(new Error("setup failed", { cause: unclassifiedProvider }))).toBe("workspace_storage_incomplete");

    for (const reason of ["context_changed", "deadline_exceeded"] as const) {
      const failure = workspaceProviderCallFailure(await providerRejection(new PluginWorkspaceOperationError(reason, "private detail")));
      expect(failure.summary()).toEqual({ kind: "provider", reason, retryable: true });
      expect(findRetryableWorkspaceStorageSetupCode(new Error("setup failed", { cause: failure }))).toBe("workspace_storage_incomplete");
    }

    const nonRetryable = workspaceProviderCallFailure(await providerRejection(new PluginWorkspaceOperationError("credential_unavailable", "private detail")));
    expect(nonRetryable.summary()).toEqual({ kind: "provider", reason: "credential_unavailable", retryable: false });
    expect(findRetryableWorkspaceStorageSetupCode(new Error("setup failed", { cause: nonRetryable }))).toBeNull();
  });

  it("waits for an updating runtime in its own setup lane and names it when that wait ends", async () => {
    const failure = workspaceProviderCallFailure(await providerRejection(
      new PluginWorkspaceOperationError("runtime_updating", "private fence holder text")));
    expect(failure.summary()).toEqual({ kind: "provider", reason: "runtime_updating", retryable: true });
    expect(failure.message).toBe("The selected runtime is updating; retry the same workspace after the update");
    expect(failure.message).not.toContain("private");
    expect(findRetryableWorkspaceStorageSetupCode(new Error("setup failed", { cause: failure }))).toBe("workspace_runtime_updating");

    const saved = readWorkspaceProviderFailure({ workspaceProviderFailure: failure.summary() });
    const notice = buildStrandedRecoveryEscalationNotice({
      seed: buildNoRunningExecutionNoticeSeed({ status: "in_progress", workspaceProviderFailure: saved }),
      recoveryActionId: id(16),
      recoveryOwner: null,
      sourceRun: { id: id(17), status: "failed", errorCode: "workspace_runtime_updating",
        errorSummary: workspaceProviderFailureMessage(saved) },
    });
    expect(JSON.stringify(notice.presentation)).toContain("Agent computer was still updating");
    expect(notice.body).toContain("no agent work started");
    expect(notice.body).not.toMatch(/retried automatically|tries again automatically/);
  });

  it("waits for provider capacity in its own setup lane and names it when that wait ends", async () => {
    const failure = workspaceProviderCallFailure(await providerRejection(
      new PluginWorkspaceOperationError("capacity_unavailable", "private quota text")));
    expect(failure.summary()).toEqual({ kind: "provider", reason: "capacity_unavailable", retryable: true });
    expect(failure.message).not.toContain("private");
    expect(findRetryableWorkspaceStorageSetupCode(new Error("setup failed", { cause: failure }))).toBe("workspace_runtime_capacity_unavailable");

    const saved = readWorkspaceProviderFailure({ workspaceProviderFailure: failure.summary() });
    const notice = buildStrandedRecoveryEscalationNotice({
      seed: buildNoRunningExecutionNoticeSeed({ status: "in_progress", workspaceProviderFailure: saved }),
      recoveryActionId: id(20),
      recoveryOwner: null,
      sourceRun: { id: id(21), status: "failed", errorCode: "workspace_runtime_capacity_unavailable",
        errorSummary: workspaceProviderFailureMessage(saved) },
    });
    expect(JSON.stringify(notice.presentation)).toContain("No free capacity for this task");
    expect(notice.body).toContain("no agent work started");
  });

  it("retries an unavailable runtime as a transient setup code and names it when retries exhaust", async () => {
    const failure = workspaceProviderCallFailure(await providerRejection(
      new PluginWorkspaceOperationError("runtime_unavailable", "private placement detail")));
    expect(failure.summary()).toEqual({ kind: "provider", reason: "runtime_unavailable", retryable: true });
    expect(failure.message).toBe("The selected runtime is not ready; retry the same workspace once it is ready");
    expect(failure.message).not.toContain("private");
    expect(findRetryableWorkspaceStorageSetupCode(new Error("setup failed", { cause: failure }))).toBe("workspace_runtime_unavailable");

    const saved = readWorkspaceProviderFailure({ workspaceProviderFailure: failure.summary() });
    const notice = buildStrandedRecoveryEscalationNotice({
      seed: buildNoRunningExecutionNoticeSeed({ status: "in_progress", workspaceProviderFailure: saved }),
      recoveryActionId: id(18),
      recoveryOwner: null,
      sourceRun: {
        id: id(19),
        status: "failed",
        errorCode: "workspace_runtime_unavailable",
        errorSummary: workspaceProviderFailureMessage(saved),
      },
    });
    expect(JSON.stringify(notice.presentation)).toContain("Agent computer was not ready");
    expect(notice.body).toContain("no agent work started");
    expect(notice.body).not.toMatch(/retried automatically|tries again automatically/);
  });

  it("sets nextAction on no-running-execution notices from workspaceProviderFailure and explains project_access_denied", () => {
    const saved = readWorkspaceProviderFailure({
      workspaceProviderFailure: { kind: "provider", reason: "credential_unavailable", retryable: false },
    });
    const seed = buildNoRunningExecutionNoticeSeed({ status: "in_progress", workspaceProviderFailure: saved });
    expect(seed.nextAction).toContain("Git credential");

    const providerNotice = buildStrandedRecoveryEscalationNotice({
      seed,
      recoveryActionId: id(20),
      recoveryOwner: null,
      sourceRun: {
        id: id(21),
        status: "failed",
        errorCode: "workspace_provider_failed",
        errorSummary: workspaceProviderFailureMessage(saved),
      },
    });
    expect(JSON.stringify(providerNotice.metadata.sections)).toContain("Git credential");
    expect(JSON.stringify(providerNotice.metadata.sections)).not.toContain("This attempt could not be finished.");

    const nonRetryableSeed = buildNonRetryableContinuationNoticeSeed(saved);
    expect(nonRetryableSeed.title).toBe("Workspace preparation failed");
    expect(nonRetryableSeed.body).toContain("Git credential");
    expect(nonRetryableSeed.nextAction).toContain("Git credential");

    const nonRetryableNotice = buildStrandedRecoveryEscalationNotice({
      seed: nonRetryableSeed,
      recoveryActionId: id(24),
      recoveryOwner: null,
      sourceRun: {
        id: id(25),
        status: "failed",
        errorCode: "workspace_provider_failed",
        errorSummary: workspaceProviderFailureMessage(saved),
      },
    });
    expect(nonRetryableNotice.body).toContain("Git credential");
    expect(JSON.stringify(nonRetryableNotice.metadata.sections)).toContain("Git credential");
    expect(JSON.stringify(nonRetryableNotice.metadata.sections)).not.toContain("This attempt could not be finished.");
    expect(nonRetryableNotice.metadata.recoveryResponsibility).toBe("user");

    const accessNotice = buildStrandedRecoveryEscalationNotice({
      recoveryActionId: id(22),
      recoveryOwner: null,
      sourceRun: { id: id(23), status: "failed", errorCode: "project_access_denied" },
    });
    expect(accessNotice.presentation).toMatchObject({ title: "Project access required" });
    expect(accessNotice.body).toMatch(/access to this project/i);
    expect(JSON.stringify(accessNotice.metadata.sections)).toMatch(/Grant this agent access to the project/i);
    expect(accessNotice.metadata.recoveryResponsibility).toBe("user");
  });
});
