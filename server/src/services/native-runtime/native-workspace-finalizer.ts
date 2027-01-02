import {
  boundedRemoteWorkspaceCause,
  classifyNativeWorkspaceFailure,
  pluginWorkspaceFailureCause,
} from "./native-workspace-failure.js";
import { readRemoteWorkspaceAuthority, saveRemoteWorkspace } from "../remote-workspaces.js";
import { recordNativeFinalizationFailure } from "./native-run-finalizer.js";
import { inspectPluginWorkspaceForFinalization, isPluginWorkspaceFinalizationError } from "./native-plugin-workspace-finalization.js";
import { resolvePluginWorkspaceFinalization, type WorkspaceWorkers } from "../plugin-workspaces.js";
import { restoreNativeWorkspaceBestEffort } from "./native-workspace-best-effort.js";
import { nativeRunHasNoWorkspaceAccess } from "../workspace-restore-recovery-state.js";
import { withNativeWorkspaceFinalizationOwnership, type NativeWorkspaceFinalizationOwnership } from "./native-workspace-finalization-ownership.js";
import { settleSupersededNativeWorkspaceFinalizations } from "./native-workspace-finalization-supersession.js";
import { logger } from "../../middleware/logger.js";
import fs from "node:fs/promises";
import { and, desc, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { pluginWorkspaceParamsSchema } from "@paperclipai/plugin-sdk";
import {
  executionWorkspaces,
  heartbeatRuns,
  issues,
  nativeRunFinalizations,
  workspaceOperations,
} from "@paperclipai/db";
import { workspaceOperationService } from "../workspace-operations.js";
import { inspectManagedGitWorktreeBranch } from "../workspace-runtime.js";
import { environmentService } from "../environments.js";
import type { EnvironmentRuntimeService } from "../environment-runtime.js";
import { resolveEnvironmentExecutionTarget } from "../environment-execution-target.js";
import { measureWorkspaceSyncPhase } from "../execution-preparation-timing.js";
import {
  readNativeWorkspaceSyncReference,
  resumeNativeWorkspaceSync,
} from "./native-workspace-sync.js";
import { readNativeReviewAssignmentContext } from "./native-review-participant.js";

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function readString(value: unknown) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

const DEFINITIVE_PROVIDER_WORKSPACE_FAILURE_CAUSES = new Set([
  "plugin_workspace_branch_mismatch",
  "plugin_workspace_owner_mismatch",
]);

function canSafelyResolveMissingFinalizationTaskLease(input: {
  priorOperations: Array<{ status: string; metadata?: Record<string, unknown> | null }>;
  coordinatorFailureDetail: unknown;
}): boolean {
  const latest = input.priorOperations[0];
  if (!latest) return true;
  if (latest.status !== "failed") return false;
  const operationCause = readString(record(record(latest.metadata).workspaceSync).cause);
  const coordinatorCause =
    input.priorOperations.length === 1
      ? readString(record(input.coordinatorFailureDetail).failureCause)
      : null;
  const cause = operationCause ?? coordinatorCause;
  if (!cause) return false;
  if (
    DEFINITIVE_PROVIDER_WORKSPACE_FAILURE_CAUSES.has(cause) ||
    /^plugin_workspace_inspection_failed: kind=provider(?:\s+reason=[a-z_]+)?$/.test(cause)
  ) {
    return true;
  }
  return (
    input.priorOperations.length === 1 &&
    cause === "plugin_workspace_inspection_failed: kind=worker_unavailable"
  );
}

function workspaceSyncFailure(
  code: "workspace_sync_out_failed" | "workspace_sync_out_unrecoverable",
  cause?: string,
) {
  return {
    status: "failed" as const,
    exitCode: 1,
    stderr: cause ? `${code}\n${cause}\n` : `${code}\n`,
    metadata: { workspaceSync: cause ? { code, cause } : { code } },
  };
}

function validateFinalizationLeaseAndEnvironment(input: {
  lease: Awaited<ReturnType<ReturnType<typeof environmentService>["getLeaseById"]>>;
  environment: Awaited<ReturnType<ReturnType<typeof environmentService>["getById"]>>;
  bindingMatches: boolean;
}) {
  if (!input.lease) {
    return workspaceSyncFailure("workspace_sync_out_unrecoverable", "remote_workspace_lease_missing");
  }
  if (!input.environment) {
    return workspaceSyncFailure("workspace_sync_out_unrecoverable", "remote_workspace_environment_missing");
  }
  if (!input.bindingMatches) {
    return workspaceSyncFailure("workspace_sync_out_unrecoverable", "remote_workspace_lease_binding_mismatch");
  }
  if (["expired", "failed", "pending_cleanup"].includes(input.lease.status)) {
    return workspaceSyncFailure("workspace_sync_out_unrecoverable", `remote_workspace_lease_inactive: status=${input.lease.status}`);
  }
  return null;
}

async function resolveFinalizationExecutionTarget(input: {
  db: Db;
  companyId: string;
  environment: NonNullable<Awaited<ReturnType<ReturnType<typeof environmentService>["getById"]>>>;
  lease: NonNullable<Awaited<ReturnType<ReturnType<typeof environmentService>["getLeaseById"]>>>;
  environmentRuntime: EnvironmentRuntimeService;
  assertHeld: () => Promise<void>;
}) {
  try {
    const target = await resolveEnvironmentExecutionTarget({
      db: input.db,
      companyId: input.companyId,
      adapterType: "paperclip_runner",
      environment: input.environment,
      leaseId: input.lease.id,
      leaseMetadata: input.lease.metadata,
      lease: input.lease,
      environmentRuntime: input.environmentRuntime,
    });
    await input.assertHeld();
    return { ok: true as const, target };
  } catch (error) {
    await input.assertHeld();
    const code = classifyNativeWorkspaceFailure(error).code === "workspace_sync_out_unrecoverable"
      ? "workspace_sync_out_unrecoverable" as const
      : "workspace_sync_out_failed" as const;
    return {
      ok: false as const,
      failure: workspaceSyncFailure(code, boundedRemoteWorkspaceCause(error, "remote_workspace_target_failed")),
    };
  }
}

/**
 * Resume the real workspace-finalization action for a result-bearing native
 * run. Durable sandbox-backed runs export and merge the remote workspace;
 * older runs retain the local workspace validation path. The caller owns the
 * durable retry and failure policy.
 */
export async function attemptNativeWorkspaceFinalization(input: {
  db: Db;
  runId: string;
  environmentRuntime?: EnvironmentRuntimeService;
  pluginWorkerManager?: WorkspaceWorkers;
}) {
  const bound = await input.db.select({
    companyId: heartbeatRuns.companyId,
    agentId: heartbeatRuns.agentId,
    runtimeMode: heartbeatRuns.runtimeMode,
    driverKind: heartbeatRuns.driverKind,
    nativeIssueId: heartbeatRuns.nativeIssueId,
    contextSnapshot: heartbeatRuns.contextSnapshot,
    runnerProfileJson: heartbeatRuns.runnerProfileJson,
    issueId: nativeRunFinalizations.issueId,
    resultId: nativeRunFinalizations.resultId,
    issueWorkspaceId: issues.executionWorkspaceId,
  })
    .from(heartbeatRuns)
    .innerJoin(nativeRunFinalizations, eq(nativeRunFinalizations.runId, heartbeatRuns.id))
    .innerJoin(issues, and(
      eq(issues.id, nativeRunFinalizations.issueId),
      eq(issues.companyId, heartbeatRuns.companyId),
    ))
    .where(eq(heartbeatRuns.id, input.runId))
    .limit(1)
    .then((rows) => rows[0] ?? null);
  if (!bound || bound.runtimeMode !== "native" || !bound.resultId) {
    throw new Error("native_workspace_finalization_binding_missing");
  }

  // An attempt interrupted by a controller crash stays `running`; once this
  // owner records a terminal attempt, settle the orphan under the same proof.
  const settleSuperseded = async (ownership: NativeWorkspaceFinalizationOwnership,
    superseding: { id: string; status: string }) => {
    try {
      await ownership.assertHeld();
      await settleSupersededNativeWorkspaceFinalizations(input.db, {
        companyId: bound.companyId, runId: input.runId, issueId: bound.issueId, superseding,
      });
    } catch (error) {
      // Settlement is bookkeeping; it must not change the finalization outcome.
      logger.warn({ runId: input.runId, error }, "Superseded workspace finalization could not be settled");
    }
  };
  const owned = await withNativeWorkspaceFinalizationOwnership({
    db: input.db, companyId: bound.companyId, runId: input.runId,
  }, async (ownership) => {
  // A sweep can be admitted before the live owner publishes a permanent
  // failure or retry delay, then acquire ownership after that owner releases.
  // Recheck admission inside the lock before any copyback or operation receipt.
  const admission = await input.db.select({
    phase: nativeRunFinalizations.phase,
    nextAttemptAt: nativeRunFinalizations.nextAttemptAt,
    resultId: nativeRunFinalizations.resultId,
    failureDetail: nativeRunFinalizations.failureDetail,
  }).from(nativeRunFinalizations).where(and(
    eq(nativeRunFinalizations.runId, input.runId),
    eq(nativeRunFinalizations.companyId, bound.companyId),
    eq(nativeRunFinalizations.issueId, bound.issueId),
  )).limit(1).then((rows) => rows[0] ?? null);
  if (!admission || admission.resultId !== bound.resultId) {
    throw new Error("native_workspace_finalization_binding_missing");
  }
  if (admission.phase === "terminal_failure") return { kind: "inactive" } as const;
  if (admission.nextAttemptAt && admission.nextAttemptAt > new Date()) {
    return { kind: "retry", retryAt: admission.nextAttemptAt } as const;
  }
  const successful = await input.db.select().from(workspaceOperations).where(and(
    eq(workspaceOperations.companyId, bound.companyId),
    eq(workspaceOperations.heartbeatRunId, input.runId),
    eq(workspaceOperations.issueId, bound.issueId),
    eq(workspaceOperations.phase, "workspace_finalize"),
    eq(workspaceOperations.status, "succeeded"),
  )).orderBy(desc(workspaceOperations.createdAt)).limit(1).then((rows) => rows[0] ?? null);
  // A stale failure from a pre-fencing controller cannot invalidate exported work.
  if (successful) {
    await settleSuperseded(ownership, successful);
    return { kind: "completed", operation: successful } as const;
  }
  const priorOperations = await input.db.select().from(workspaceOperations).where(and(
    eq(workspaceOperations.companyId, bound.companyId),
    eq(workspaceOperations.heartbeatRunId, input.runId),
    eq(workspaceOperations.issueId, bound.issueId),
    eq(workspaceOperations.phase, "workspace_finalize"),
  )).orderBy(desc(workspaceOperations.createdAt)).limit(2);
  const previous = priorOperations[0] ?? null;

  const persistedInput = record(
    record(bound.runnerProfileJson).nativeExecutionInput,
  );
  const nativeWorkspaceSync = readNativeWorkspaceSyncReference(
    record(bound.runnerProfileJson).nativeWorkspaceSync,
  );
  const hasNoWorkspace = Boolean(nativeWorkspaceSync && nativeRunHasNoWorkspaceAccess({ ...bound, id: input.runId }));
  const binding = record(persistedInput.binding);
  const isNativeCompletionReview = readNativeReviewAssignmentContext(bound.contextSnapshot) !== null;
  const workspaceId = hasNoWorkspace
    ? null
    : isNativeCompletionReview
      ? previous?.executionWorkspaceId ?? readString(binding.executionWorkspaceId)
      : previous?.executionWorkspaceId
        ?? bound.issueWorkspaceId
        ?? readString(binding.executionWorkspaceId);
  const workspace = workspaceId
    ? await input.db.select().from(executionWorkspaces).where(and(
        eq(executionWorkspaces.id, workspaceId),
        eq(executionWorkspaces.companyId, bound.companyId),
      )).limit(1).then((rows) => rows[0] ?? null)
    : null;
  const cwd = workspace?.providerRef ?? workspace?.cwd ?? previous?.cwd ?? null;
  let pluginFinalizationPlan: Awaited<ReturnType<typeof resolvePluginWorkspaceFinalization>>;
  if (workspace && !nativeWorkspaceSync && !readRemoteWorkspaceAuthority(workspace.metadata)) {
    try {
      const previousTaskLease = previous
        ? pluginWorkspaceParamsSchema.shape.taskLease.parse(previous.metadata?.pluginWorkspaceTaskLease)
        : undefined;
      // Preserve the original lease-less route (`null`) whenever an earlier save
      // has an unknown outcome (such as an interrupted `running` operation or a
      // `timeout` / `transport` / `worker_exited` failure whose reply was lost).
      // Only re-resolve from the database when the recorded failure proves either
      // no request was ever sent or the provider explicitly rejected the request.
      const taskLease =
        previousTaskLease ??
        (canSafelyResolveMissingFinalizationTaskLease({
          priorOperations,
          coordinatorFailureDetail: admission.failureDetail,
        })
          ? undefined
          : null);
      pluginFinalizationPlan = await resolvePluginWorkspaceFinalization(input.db, workspace, {
        runId: input.runId, agentId: bound.agentId, taskLease,
      });
    } catch (error) {
      await ownership.assertHeld();
      return {
        kind: "failed",
        operation: {
          stderrExcerpt: "plugin_workspace_inspection_failed",
          metadata: {
            workspaceSync: {
              code: "workspace_sync_out_failed",
              cause: pluginWorkspaceFailureCause("plugin_workspace_inspection_failed", error),
            },
          },
        },
      } as const;
    }
  }
  const recordedTaskLease = pluginFinalizationPlan?.kind === "finalize" ? pluginFinalizationPlan.taskLease : undefined;

  const recorder = workspaceOperationService(input.db).createRecorder({
    companyId: bound.companyId,
    heartbeatRunId: input.runId,
    // The native binding also uses this field as a directory-only containment token.
    // Only attach it to the operation when it resolves to a company-owned row, because
    // workspace_operations.execution_workspace_id is a real execution-workspace FK.
    executionWorkspaceId: workspace?.id ?? null,
    issueId: bound.issueId,
  });
  const operation = await recorder.recordOperation({
    phase: "workspace_finalize",
    cwd,
    metadata: {
      resumedFromOperationId: previous?.id ?? null,
      owningService: "native_workspace_finalizer",
      ...(recordedTaskLease ? { pluginWorkspaceTaskLease: recordedTaskLease } : {}),
      observation: hasNoWorkspace ? "no_workspace_access" : workspace?.strategyType === "git_worktree"
        ? "managed_git_worktree_branch"
        : "workspace_directory",
    },
    run: async () => {
      await ownership.assertHeld();
      if (hasNoWorkspace) return { status: "succeeded", exitCode: 0, system: "The external run had no workspace files to restore.\n" };
      const remoteAuthority = readRemoteWorkspaceAuthority(workspace?.metadata);
      if (remoteAuthority && workspace) {
        if (!input.environmentRuntime) {
          return workspaceSyncFailure("workspace_sync_out_unrecoverable", "remote_workspace_environment_runtime_unavailable");
        }
        if (!remoteAuthority.location) {
          return workspaceSyncFailure("workspace_sync_out_unrecoverable", "remote_workspace_location_missing");
        }
        const location = remoteAuthority.location;
        const environmentsSvc = environmentService(input.db);
        const lease = await environmentsSvc.getLeaseById(location.leaseId);
        const environment = lease?.environmentId ? await environmentsSvc.getById(lease.environmentId) : null;
        const leaseFailure = validateFinalizationLeaseAndEnvironment({
          lease,
          environment,
          bindingMatches: Boolean(
            lease && environment
            && lease.companyId === bound.companyId
            && lease.heartbeatRunId === input.runId
            && lease.executionWorkspaceId === workspace.id
            && lease.providerLeaseId === location.providerLeaseId
            && environment.id === location.environmentId,
          ),
        });
        if (leaseFailure) return leaseFailure;
        const resolvedTarget = await resolveFinalizationExecutionTarget({
          db: input.db,
          companyId: bound.companyId,
          environment: environment!,
          lease: lease!,
          environmentRuntime: input.environmentRuntime,
          assertHeld: ownership.assertHeld,
        });
        if (!resolvedTarget.ok) return resolvedTarget.failure;
        const target = resolvedTarget.target;
        if (!target) return workspaceSyncFailure("workspace_sync_out_unrecoverable", "remote_workspace_target_unavailable");
        try {
          const saved = await saveRemoteWorkspace({
            db: input.db, workspace, runId: input.runId, lease: lease!, target,
            assertOwned: ownership.assertHeld,
          });
          await ownership.assertHeld();
          return { status: "succeeded", exitCode: 0,
            system: "Native workspace files were saved to durable storage.\n",
            metadata: { remoteWorkspace: saved } };
        } catch (error) {
          await ownership.assertHeld();
          // The code keeps the retry policy. The redacted remote cause (for
          // example a full sandbox disk, failed capture step, or closed transport
          // label) is named on the operation; other error text stays off the record.
          return workspaceSyncFailure(classifyNativeWorkspaceFailure(error).code === "workspace_sync_out_unrecoverable"
            ? "workspace_sync_out_unrecoverable" : "workspace_sync_out_failed",
          boundedRemoteWorkspaceCause(error, "remote_workspace_save_failed"));
        }
      }
      if (nativeWorkspaceSync) {
        if (!input.environmentRuntime) {
          return workspaceSyncFailure("workspace_sync_out_failed", "remote_workspace_environment_runtime_unavailable");
        }
        const environmentsSvc = environmentService(input.db);
        const lease = await environmentsSvc.getLeaseById(
          nativeWorkspaceSync.leaseId,
        );
        const environment = lease?.environmentId
          ? await environmentsSvc.getById(lease.environmentId)
          : null;
        const leaseFailure = validateFinalizationLeaseAndEnvironment({
          lease,
          environment,
          bindingMatches: Boolean(
            lease && environment
            && lease.companyId === bound.companyId
            && environment.id === lease.environmentId
            && lease.providerLeaseId
            && lease.providerLeaseId === nativeWorkspaceSync.providerLeaseId,
          ),
        });
        if (leaseFailure) return leaseFailure;
        const resolvedTarget = await resolveFinalizationExecutionTarget({
          db: input.db,
          companyId: bound.companyId,
          environment: environment!,
          lease: lease!,
          environmentRuntime: input.environmentRuntime,
          assertHeld: ownership.assertHeld,
        });
        if (!resolvedTarget.ok) return resolvedTarget.failure;
        const target = resolvedTarget.target;
        if (!target) {
          return workspaceSyncFailure("workspace_sync_out_failed", "remote_workspace_target_unavailable");
        }
        try {
          const restored = await restoreNativeWorkspaceBestEffort({
            db: input.db,
            runId: input.runId,
            assertOwnership: ownership.assertHeld,
            restore: () => resumeNativeWorkspaceSync({
              db: input.db, runId: input.runId, target, assertOwnership: ownership.assertHeld,
              onPhase: measureWorkspaceSyncPhase,
            }),
          });
          await ownership.assertHeld();
          if (restored === false) {
            return workspaceSyncFailure("workspace_sync_out_unrecoverable", "native_workspace_sync_reference_missing");
          }
          return {
            status: "succeeded",
            exitCode: 0,
            system:
              restored
                ? "Native workspace finalization restored the remote workspace.\n"
                : "Unsafe workspace export omitted; finalization completed.\n",
            metadata: {
              workspaceSync: {
                schema: nativeWorkspaceSync.schema,
                workspaceId: nativeWorkspaceSync.workspaceId,
                leaseId: nativeWorkspaceSync.leaseId,
              },
            },
          };
        } catch (error) {
          await ownership.assertHeld();
          const code = classifyNativeWorkspaceFailure(error).code === "workspace_sync_out_unrecoverable"
            ? "workspace_sync_out_unrecoverable" : "workspace_sync_out_failed";
          return workspaceSyncFailure(code, boundedRemoteWorkspaceCause(error, "native_workspace_sync_failed"));
        }
      }
      let pluginWorkspace: Record<string, unknown> | null;
      try {
        pluginWorkspace = workspace
          ? await inspectPluginWorkspaceForFinalization(input.db, input.pluginWorkerManager, workspace, bound.agentId, input.runId, {
              taskLease: null,
              plan: pluginFinalizationPlan,
            })
          : null;
      } catch (error) {
        await ownership.assertHeld();
        const message = error instanceof Error ? error.message : null;
        const code = message === "plugin_workspace_branch_mismatch" || message === "plugin_workspace_owner_mismatch"
          ? message : "plugin_workspace_inspection_failed";
        return {
          status: "failed",
          exitCode: 1,
          stderr: `${code}\n`,
          metadata: {
            ...(isPluginWorkspaceFinalizationError(error)
              ? { pluginWorkspaceFailure: { code: error.code, ...error.details } }
              : {}),
            workspaceSync: {
              code: "workspace_sync_out_failed",
              cause: pluginWorkspaceFailureCause(code, error),
            },
          },
        };
      }
      await ownership.assertHeld();
      if (pluginWorkspace) return { status: "succeeded", exitCode: 0,
        system: "Native workspace finalization used the plugin workspace owner.\n",
        metadata: { pluginWorkspace } };
      if (!cwd) {
        return {
          status: "failed",
          exitCode: 1,
          stderr: "Native workspace finalization cannot resolve the persisted workspace path.\n",
          metadata: {
            workspaceSync: {
              code: "workspace_sync_out_failed",
              cause: "native_workspace_path_missing",
            },
          },
        };
      }
      const isDirectory = await fs.stat(cwd).then((stat) => stat.isDirectory()).catch(() => false);
      await ownership.assertHeld();
      if (!isDirectory) {
        return {
          status: "failed",
          exitCode: 1,
          stderr: `Native workspace finalization could not access workspace directory ${cwd}.\n`,
          metadata: {
            workspaceSync: {
              code: "workspace_sync_out_failed",
              cause: "native_workspace_directory_unavailable",
            },
          },
        };
      }
      if (workspace?.strategyType === "git_worktree") {
        const inspection = await inspectManagedGitWorktreeBranch({
          worktreePath: cwd,
          expectedBranchName: workspace.branchName,
        });
        if (!inspection.valid) {
          const reasonCode = typeof inspection.reasonCode === "string" && /^[a-z0-9_]{1,64}$/.test(inspection.reasonCode)
            ? inspection.reasonCode
            : "unknown";
          return {
            status: "failed",
            exitCode: 1,
            stderr: `Managed git worktree validation failed: ${inspection.reason ?? "unknown failure"}.\n`,
            metadata: {
              managedGitWorktreeBranch: inspection,
              workspaceSync: {
                code: "workspace_sync_out_failed",
                cause: `native_workspace_git_worktree_invalid: reason=${reasonCode}`,
              },
            },
          };
        }
        return {
          status: "succeeded",
          exitCode: 0,
          system: "Native workspace finalization validated the managed git worktree.\n",
          metadata: { managedGitWorktreeBranch: inspection },
        };
      }
      return {
        status: "succeeded",
        exitCode: 0,
        system: "Native workspace finalization validated the persisted workspace directory.\n",
        metadata: { observedWorkspacePath: cwd },
      };
    },
  });
  await settleSuperseded(ownership, operation);
  return { kind: "completed", operation } as const;
  });
  return owned.acquired ? owned.value : { kind: "waiting", reason: owned.reason } as const;
}



export async function resumeNativeWorkspaceFinalization(input: Parameters<typeof attemptNativeWorkspaceFinalization>[0]) {
  const result = await attemptNativeWorkspaceFinalization(input);
  return result.kind === "completed" ? result.operation : null;
}

export function recordNativeWorkspaceFinalizationFailure(db: Db, runId: string,
  operation: { stderrExcerpt: string | null; metadata?: Record<string, unknown> | null }) {
  const unrecoverable = operation.stderrExcerpt?.includes("workspace_sync_out_unrecoverable");
  const pluginFailure = operation.stderrExcerpt?.trim();
  const pluginRepair = pluginFailure === "plugin_workspace_branch_mismatch" || pluginFailure === "plugin_workspace_owner_mismatch";
  return recordNativeFinalizationFailure({
    db, runId,
    error: new Error(pluginRepair ? `native_${pluginFailure}` : unrecoverable
      ? "native_workspace_sync_out_unrecoverable" : "native_workspace_sync_out_failed"),
    projectRunStatus: true, failureScope: "workspace", permanent: unrecoverable,
    failureCause: readString(record(record(operation.metadata).workspaceSync).cause),
  });
}
