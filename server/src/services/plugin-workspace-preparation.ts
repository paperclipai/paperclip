import { createHash, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { executionWorkspaces, type Db } from "@paperclipai/db";
import { readWorkspaceProviderBinding, type Environment } from "@paperclipai/shared";
import {
  parseWorkspacePrepareResult,
  parseWorkspaceProviderResult,
  workspaceProviderOperationSchema,
  type PluginWorkspaceOperation,
  type PluginWorkspaceParams,
  type PluginWorkspaceResult,
} from "@paperclipai/plugin-sdk";
import { conflict } from "../errors.js";
import { requireWorkspaceProviderWorker, type WorkspaceWorkers } from "./project-workspace-provider.js";
import { WorkspaceProviderFailureError, workspaceProviderCallFailure } from "./workspace-provider-failure.js";

type Workspace = typeof executionWorkspaces.$inferSelect;
type ProviderRequest = Omit<PluginWorkspaceParams, "deadline">;
type SelectedEnvironment = Pick<Environment, "id" | "driver" | "config">;
const legacyWorkspaceOperationMs = 300_000;
const legacyRpcGraceMs = 10_000;
const verifyExistingWorkspaceOperationMs = 60_000;
const verifyExistingRpcGraceMs = 5_000;
const prepareSubmitAttempts = 3;
const workspacePreparePollIntervalMs = 1_000;
const workspacePrepareMinPollGapMs = 100;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * The run's environment as the provider's own driver sees it, or undefined when
 * the provider has not opted in or the environment belongs to another driver.
 */
function providerRunEnvironment(
  provider: { pluginKey: string; manifestJson: { workspaceProvider?: { workspaceEnvironmentVersion?: 1 } } },
  environment: SelectedEnvironment | null | undefined,
): PluginWorkspaceParams["environment"] {
  if (provider.manifestJson.workspaceProvider?.workspaceEnvironmentVersion !== 1) return undefined;
  if (!environment || environment.driver !== "plugin") return undefined;
  const config = environment.config ?? {};
  if (config.pluginKey !== provider.pluginKey || typeof config.driverKey !== "string") return undefined;
  const driverConfig = config.driverConfig;
  return {
    id: environment.id,
    driverKey: config.driverKey,
    config: driverConfig && typeof driverConfig === "object" && !Array.isArray(driverConfig)
      ? driverConfig as Record<string, unknown> : {},
  };
}

/** No paths or provider credentials are accepted from task callers. */
export async function callWorkspaceProvider(
  db: Db,
  workers: WorkspaceWorkers | undefined,
  input: {
    workspace: Workspace;
    operation: PluginWorkspaceOperation;
    pluginId?: string;
    advanceGeneration?: boolean;
    runId?: string | null;
    agentId?: string | null;
    removalOperationId?: string;
    taskLease?: PluginWorkspaceParams["taskLease"];
    /** The run's selected environment; forwarded only to an opted-in provider that owns its driver. */
    environment?: SelectedEnvironment | null;
    assertOwned?: () => void;
    poolDb?: Db;
  },
) {
  const { workspace } = input;
  const binding = readWorkspaceProviderBinding(workspace.metadata);
  const pluginId = binding?.pluginId ?? input.pluginId;
  if (!pluginId || !workspace.projectId)
    throw conflict("Workspace storage ownership is missing");
  const selectedProvider = await requireWorkspaceProviderWorker(
    input.poolDb ?? db,
    workers,
    workspace.companyId,
    pluginId,
    true,
  );
  const verifyExisting = input.operation.kind === "prepare" && input.operation.verifyExisting === true;
  if (verifyExisting && selectedProvider.manifestJson.workspaceProvider?.workspaceVerificationVersion !== 1)
    throw conflict("Workspace verification is unavailable");
  if (input.operation.kind === "prepare" && input.operation.fresh && selectedProvider.manifestJson.workspaceProvider?.freshWorkspaceVersion !== 1)
    throw conflict("Fresh workspace preparation is unavailable");
  if (input.operation.kind === "finalize" &&
    (selectedProvider.manifestJson.workspaceProvider?.finalizationVersion !== 1 || !input.runId || !input.agentId))
    throw conflict("Workspace finalization is unavailable");
  const generation =
    typeof workspace.metadata?.lifecycleGeneration === "number"
      ? workspace.metadata.lifecycleGeneration
      : 0;
  const operationGeneration = generation + (input.advanceGeneration ? 1 : 0);
  const operation = workspaceProviderOperationSchema.parse(input.operation);
  if (input.removalOperationId !== undefined && (operation.kind !== "remove" ||
    input.removalOperationId !== createHash("sha256").update(JSON.stringify([workspace.id, operationGeneration, operation])).digest("hex")))
    throw conflict("Workspace removal identity does not match its recorded payload");
  if ((operation.kind === "inspect" || operation.kind === "remove") && input.removalOperationId === undefined
    && selectedProvider.manifestJson.workspaceProvider?.recoveryPullRequestVersion !== 1) delete operation.recoveryPullRequest;
  if (operation.kind === "prepare" && operation.fresh && !verifyExisting) {
    if (!workspace.sourceIssueId) throw conflict("Fresh workspace task ownership is missing");
    const { stageProviderFreshWorkspace } = await import("./provider-fresh-workspace.js");
    operation.fresh = await stageProviderFreshWorkspace({ db, companyId: workspace.companyId,
      issueId: workspace.sourceIssueId, ...operation.fresh, existing: operation.fresh });
  }
  const environment = providerRunEnvironment(selectedProvider, input.environment);
  const params: ProviderRequest = {
    pluginId,
    companyId: workspace.companyId,
    projectId: workspace.projectId,
    executionWorkspaceId: workspace.id,
    operationId: input.removalOperationId ?? (
      operation.kind === "inspect"
        ? randomUUID()
        : createHash("sha256")
            .update(
              JSON.stringify([workspace.id, operationGeneration, operation,
                ...(operation.kind === "finalize" ? [input.runId, input.agentId] : []),
                ...(input.taskLease ? [input.taskLease.environmentId, input.taskLease.driverKey, input.taskLease.providerLeaseId] : [])]),
            )
            .digest("hex")),
    generation: operationGeneration,
    runId: input.runId ?? null,
    agentId: input.agentId ?? null,
    ...(input.taskLease ? { taskLease: input.taskLease } : {}),
    // Context only: the operation ID above stays independent of the environment.
    ...(environment ? { environment } : {}),
    operation,
  };
  input.assertOwned?.();
  let result: PluginWorkspaceResult;
  try {
    result = await invokeWorkspaceProvider(workers!, params);
  } catch (error) {
    // A worker that never received the call, a lost reply and a provider-reported
    // failure need different recovery; only a closed provider reason crosses over.
    if (error instanceof WorkspaceProviderFailureError) throw error;
    throw workspaceProviderCallFailure(error);
  }
  // Recheck enablement and ownership after an external effect, including an ambiguous retry.
  const [providerRecheck, freshRowsResult] = await Promise.allSettled([
    requireWorkspaceProviderWorker(input.poolDb ?? db, workers, workspace.companyId, pluginId),
    db
      .select()
      .from(executionWorkspaces)
      .where(
        and(
          eq(executionWorkspaces.id, workspace.id),
          eq(executionWorkspaces.companyId, workspace.companyId),
        ),
      ),
  ]);
  if (providerRecheck.status === "rejected") throw providerRecheck.reason;
  if (freshRowsResult.status === "rejected") throw freshRowsResult.reason;
  const [fresh] = freshRowsResult.value;
  if (
    !fresh ||
    fresh.status !== workspace.status ||
    (fresh.metadata?.lifecycleGeneration ?? 0) !== generation ||
    fresh.providerRef !== workspace.providerRef
  ) {
    throw conflict("Workspace changed during storage preparation");
  }
  if (result.kind === "prepared" && result.binding.pluginId !== pluginId)
    throw conflict("Workspace provider ownership changed");
  return result;
}

export async function invokeWorkspaceProvider(workers: WorkspaceWorkers, params: ProviderRequest) {
  const verifyExisting = params.operation.kind === "prepare" && params.operation.verifyExisting;
  if (!verifyExisting && params.operation.kind === "prepare" && workers.getWorker(params.pluginId)?.supportedMethods?.includes("workspacePrepare")) {
    const result = await prepareWorkspaceWithPolling(workers, params);
    if (result) return result;
  }
  const timeout = verifyExisting
    ? verifyExistingWorkspaceOperationMs
    : params.operation.kind === "finalize" ? 30_000 : legacyWorkspaceOperationMs;
  const request = { ...params, deadline: new Date(Date.now() + timeout).toISOString() };
  return parseWorkspaceProviderResult(request, await workers.call(
    params.pluginId, "workspaceOperation", request, timeout + (verifyExisting ? verifyExistingRpcGraceMs : legacyRpcGraceMs),
  ));
}

async function submitWorkspacePrepare(workers: Pick<WorkspaceWorkers, "call">, params: ProviderRequest, rpcTimeout: number) {
  for (let attempt = 1; ; attempt++) {
    const startedAt = performance.now();
    const submit = { ...params, phase: "submit" as const, deadline: new Date(Date.now() + rpcTimeout).toISOString() };
    try {
      const receipt = parseWorkspacePrepareResult(submit, await workers.call(params.pluginId, "workspacePrepare", submit, rpcTimeout));
      return { receipt, startedAt };
    } catch (error) {
      if (attempt >= prepareSubmitAttempts || workspaceProviderCallFailure(error).kind !== "timeout") throw error;
    }
  }
}

async function prepareWorkspaceWithPolling(workers: Pick<WorkspaceWorkers, "call">, params: ProviderRequest) {
  const rpcTimeout = 15_000;
  const { receipt, startedAt: submitStartedAt } = await submitWorkspacePrepare(workers, params, rpcTimeout);
  let lastAttemptStartedAt = submitStartedAt;
  if (receipt.kind === "unsupported") return null;
  if (receipt.kind === "prepared") return receipt;
  const offeredMs = Date.parse(receipt.deadline) - Date.now();
  if (offeredMs > legacyWorkspaceOperationMs + legacyRpcGraceMs)
    throw new WorkspaceProviderFailureError({
      kind: "provider", reason: "unsupported_operation", retryable: false,
      message: "Workspace provider offered a deadline outside the supported lifecycle budget",
    });
  const expiresAt = performance.now() + offeredMs;
  const remaining = () => {
    const ms = Math.ceil(expiresAt - performance.now());
    if (ms <= 0) throw new WorkspaceProviderFailureError({
      kind: "provider", reason: "deadline_exceeded", retryable: true,
      message: "Workspace storage operation expired; retry the same workspace",
    });
    return ms;
  };
  const poll = { ...params, phase: "poll" as const, deadline: receipt.deadline };
  let lastAttemptFailed = false;
  for (;;) {
    const elapsedSinceStart = Math.max(0, performance.now() - lastAttemptStartedAt);
    const targetWait = lastAttemptFailed
      ? workspacePreparePollIntervalMs
      : Math.max(workspacePrepareMinPollGapMs, workspacePreparePollIntervalMs - elapsedSinceStart);
    await delay(Math.min(targetWait, remaining()));
    const timeout = Math.min(rpcTimeout, remaining());
    lastAttemptStartedAt = performance.now();
    let response: unknown;
    try {
      response = await workers.call(params.pluginId, "workspacePrepare", poll, timeout);
      lastAttemptFailed = false;
    } catch (error) {
      const failure = workspaceProviderCallFailure(error);
      if (failure.kind === "transport" || failure.kind === "timeout") {
        lastAttemptFailed = true;
        continue;
      }
      throw failure;
    }
    remaining();
    const status = parseWorkspacePrepareResult(poll, response);
    if (status.kind === "prepared") return status;
    if (status.kind === "unsupported" || status.deadline !== receipt.deadline)
      throw new Error("Workspace provider changed the preparation deadline");
  }
}
