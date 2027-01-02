import { ifGitFails, ifGitGivesNoResult } from "@paperclipai/adapter-utils/server-git";
import { ownTaskRepository, prepareTaskRepository } from "./task-repository-preparation.js";
import { PENDING_FOLDER_NOTICE_KEY } from "./heartbeat/unused-saved-settings.js";
import { DELIVERY_QUEUES } from "./delivery-work-notifications.js";
import {
  DATABASE_WORK_CHANNEL,
  databaseWorkCommitNotification,
  publishDatabaseWorkSettled,
} from "@paperclipai/db/work-signals";
import { permittedHostFolder } from "./managed-sandbox-host-floor.js";
import { effectiveProjectWorkspacePolicy } from "./project-workspace-provider.js";
import {
  deriveProjectDefaultWorkspaceBinding,
  hasActiveTaskWorkspaceRunHolder,
  isProjectDerivedWorkspaceBindingStale,
} from "./project-move-workspace-reconciliation.js";
import { readRemoteWorkspaceAuthority, readWorkspaceProviderBinding } from "@paperclipai/shared";
import { cleanupRemoteWorkspaceAllocation, inspectRemoteWorkspacePersistence, type DestroyRemoteWorkspaceLease } from "./remote-workspace-lifecycle.js";
import { inspectPluginWorkspace, removePluginWorkspace, restorePluginWorkspace, pluginWorkspaceSupportsMergeAncestry, type WorkspaceWorkers } from "./plugin-workspaces.js";
import { pluginWorkspaceReservationHasUsers } from "./plugin-workspace-reservations.js";
import { acquireExecutionWorkspaceLifecycleLock, withExecutionWorkspaceLifecycleLock } from "./execution-workspace-lifecycle-lock.js";
import { measureRunTransaction } from "./execution-transaction-timing.js";
import { measureRunPhase } from "./execution-preparation-timing.js";
import { assertExecutionWorkspaceRecordAccess, assertTaskWorkspaceExecutionAccess, assertTaskWorkspaceSourceProjectAccess } from "./task-workspace-access.js";
import { verifiedRecordedIsolatedRemoteSource, withIsolatedRepositorySourceLock } from "./isolated-remote-workspace-source.js";
import { workspaceSourceIdentities, retainCurrentWorkspaceSource, withWorkspaceSourceLocks } from "./workspace-source-lock.js";
import { localWorkspaceSourcePaths } from "./execution-workspace-source-roots.js";
import { expireReconstructableGitWorkspace, gitWorkspaceLastActivityAt, hasPendingGitExpiration, isGitWorkspaceExpirationEligible,
  listIssuesUsingGitWorkspace } from "./git-workspace-expiration.js";
import { expireIsolatedTaskDirectory, hasPendingTaskDirectoryRetention, isIsolatedTaskDirectoryWorkspace, isRetryableTaskDirectorySkip,
  mayBeIsolatedTaskDirectoryWorkspace, readTaskDirectoryRetention, restoreIsolatedTaskDirectory, supersedeTaskDirectoryRestorePoint,
  sweepIsolatedTaskDirectories, inspectIsolatedTaskDirectoryFolders, taskDirectoryFoldersForHints, taskDirectoryCandidateFilter, TASK_DIRECTORY_RESTORE_POINT_EXPIRED_WARNING, TASK_DIRECTORY_RETENTION_KEY,
  TASK_DIRECTORY_RETRY_MS } from "./isolated-task-directory-retention.js";
import { hasPendingIsolatedRepositoryRehomeCleanup, isIsolatedRepositoryRehomeCandidate, rehomeExpiredIsolatedRestoration, rehomeIsolatedRepositoryWorkspace, sweepOrphanedIsolatedRepositorySources } from "./isolated-repository-rehome.js";
import { hasPendingNestedCloneMigration, isNestedCloneMigrationCandidate, nextNestedCloneMigrationBatch, pendingNestedCloneMigrationNames, listNestedCloneMigrationNames, migrateNestedRepositoryClone,
  NESTED_CLONE_MIGRATION_RETRY_REASONS, type NestedCloneMigrationRotation } from "./nested-clone-migration.js";
import type { StorageService } from "../storage/types.js";
import { getStorageService } from "../storage/index.js";
import { readGitCacheRestoration, restoreGitCacheBase, recoverGitCacheExpirationLocks, GitCacheRestorationFailure, gitRestorePointExpired,
  classifyWorkspaceRestorationError, type GitCacheRestorationStep, type WorkspaceRestorationFailureKind } from "./git-workspace-restoration.js";

export const GIT_RESTORE_POINT_EXPIRED_WARNING = "The saved state of this workspace expired, so it was reopened as a fresh workspace on its branch. Unpushed and uncommitted work from before it was cleaned up is no longer available.";
import { parseObject } from "../adapters/utils.js";
import { PendingTaskWorkspaceRecoveryHoldError } from "./execution-workspace-policy.js";
import {
  hasPendingTaskWorkspaceRecovery,
  inspectPendingTaskWorkspaceSelectionHold,
  listIssuesWithPendingTaskWorkspaceRecovery,
} from "./pending-task-workspace-recovery.js";
import { resolveCoreTrustPreset } from "./trust-preset-resolver.js";
import { CONTROLLER_PROVISION_COPY_ONLY, workspaceRequiresCopyOnlyProvisioning } from "./workspace-host-provision.js";
import { instanceSettingsService } from "./instance-settings.js";
import { taskWorkspaceSelectableCondition } from "./task-workspace-selection.js";
import { bindsRelativesExecutionWorkspace, buildIndependentTaskWorkspaceSettings } from "./task-workspace-lineage.js";
import { executionWorkspaceRepositoryService, canonicalRepositoryRoot } from "./execution-workspace-repositories.js";
import { assertSelectedWorkspaceTrust, type TaskWorkspaceCreationTrustContext } from "./task-repository-acquisition.js";
import { forbidden } from "../errors.js";
import { retryIdempotentDatabaseOperation } from "../database-retry.js";
import { taskWorkspaceSelectionSchema, type TaskWorkspaceSelection, type TaskWorkspaceIntent } from "@paperclipai/shared";
import { authorizationService, executionWorkspaceReadSqlCondition, projectReadSqlCondition, issueReadSqlCondition, type AuthorizationActor } from "./authorization.js";
import type { SQL } from "drizzle-orm";
import { notifyTerminalWorkspaceWork, TERMINAL_WORKSPACE_PLUGIN_HINT, TERMINAL_WORKSPACE_RETRY_MS, type TerminalWorkspaceTargets } from "./terminal-workspace-work.js";
import {
  clearTerminalWorkspaceRetry, readTerminalWorkspaceRetry, recordTerminalWorkspaceFailure, terminalWorkspaceFailure,
  TERMINAL_WORKSPACE_RETRY_KEY, type TerminalWorkspaceFailure,
  clearTerminalWorkspaceHold, readTerminalWorkspaceHold, recordTerminalWorkspaceHold, terminalWorkspaceRecheckDelayMs,
  TERMINAL_WORKSPACE_HOLD_KEY, type TerminalWorkspaceHold,
} from "./terminal-workspace-retry.js";
import {
  CompactionScanLimitExceeded,
  type CompactionScanLimits,
  deleteWorkspaceCompactionTrash,
  findRegenerableWorkspaceDirs,
  findTaskDirectoryRegenerableDirs,
  isLinkedGitWorktree,
  moveWorkspaceDirsToTrash,
  purgeStaleWorkspaceCompactionTrash,
  restoreWorkspaceDirsFromTrash,
} from "./workspace-compaction.js";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { and, asc, desc, eq, gt, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  executionWorkspaces,
  agents,
  heartbeatRuns,
  nativeRunFinalizations,
  environmentLeases,
  workspaceOperations,
  issueComments,
  issueWorkProducts,
  issues,
  projects,
  projectWorkspaces,
  workspaceRuntimeServices,
} from "@paperclipai/db";
import type {
  ExecutionWorkspace,
  ExecutionWorkspaceDeliveryState,
  ExecutionWorkspaceSummary,
  ExecutionWorkspaceCloseAction,
  ExecutionWorkspaceCloseGitReadiness,
  ExecutionWorkspaceCloseReadiness,
  ExecutionWorkspaceConfig,
  WorkspaceOverviewResponse,
  WorkspaceOverviewItem,
  WorkspaceOverviewLinkedIssue,
  WorkspaceRuntimeDesiredState,
  WorkspaceRuntimeService,
  WorkspaceOverviewPrimaryService,
  WorkspaceOverviewQuery,
  GitWorktreeBranchAncestryVerdict,
  IssueRecoveryAction,
} from "@paperclipai/shared";
import { deriveProjectUrlKey, WORKSPACE_OVERVIEW_LINKED_ISSUE_LIMIT } from "@paperclipai/shared";
import { conflict, notFound, unprocessable } from "../errors.js";
import { logger } from "../middleware/logger.js";
import {
  applyIssueExecutionPolicyTransition,
  normalizeIssueExecutionPolicy,
  parseIssueExecutionState,
} from "./issue-execution-policy.js";
import { buildExecutionWorkspaceAdapterConfig, defaultIssueExecutionWorkspaceSettingsForProject, resolveEffectiveWorkspaceStrategyType, parseProjectExecutionWorkspacePolicy, gateProjectExecutionWorkspacePolicy, parseIssueExecutionWorkspaceSettings, resolveExecutionWorkspaceMode, parseIssueAssigneeAdapterOverrides, applyDefaultIsolatedExecutionWorkspacePolicy } from "./execution-workspace-policy.js";
import { resolveConfiguredProjectDefaultWorkspaceId } from "./project-default-workspace.js";
import { inUuidArray } from "../database-id-filter.js";
import { issueRecoveryActionService } from "./issue-recovery-actions.js";
import { logActivity } from "./activity-log.js";
import {
  createPullRequestMergeDetailsResolver,
  extractGitHubPullRequestReferences,
  setBoundedPullRequestCacheEntry,
  type GitHubPullRequestReference,
  type PullRequestMergeDetailsResolver,
} from "./github-pull-request-merge.js";
import { createGitHubWorkspaceDeliveryResolver, type GitHubWorkspaceDeliveryResolver, type GitHubWorkspaceDeliveryResult } from "./github-workspace-delivery.js";
import { visibleIssueCondition } from "./issue-visibility.js";
import { createIssueGitRemoteAuthProvider } from "./git-credentials.js";
import { readProjectWorkspaceRuntimeConfig } from "./project-workspace-runtime-config.js";
import { workspaceGitOperationScheduler } from "./workspace-git-operation-scheduler.js";
import { isRuntimeOwnedGitBranch } from "./execution-workspace-branch-ownership.js";
import {
  listCurrentRuntimeServicesForExecutionWorkspaces,
  listCurrentRuntimeServicesForProjectWorkspaces,
  selectConfiguredRuntimeServiceRows,
} from "./workspace-runtime-read-model.js";

export type TaskWorkspaceBindingPatch = Partial<Pick<typeof issues.$inferInsert,
  "executionWorkspaceId" | "projectWorkspaceId" | "executionWorkspacePreference" | "executionWorkspaceSettings"
>>;

type ExecutionWorkspaceRow = typeof executionWorkspaces.$inferSelect;
type WorkspaceRuntimeServiceRow = typeof workspaceRuntimeServices.$inferSelect;
type RuntimeServiceReadDb = Pick<Db, "select">;
type DbTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
const execFileAsync = promisify(execFile);
const TERMINAL_ISSUE_STATUSES = new Set(["done", "cancelled"]);

// Return the timestamp when an issue became terminal. A `done` issue uses
// `completedAt`. A `cancelled` issue uses `cancelledAt`. The reaper cooldown
// measures the age of the terminal transition from this timestamp. Fall back to
// `updatedAt` when the terminal timestamp is null, so an old issue that lacks a
// recorded transition time still gates the cooldown. Return null for a
// non-terminal issue.
function issueTerminalTimestamp(issue: {
  status: string;
  completedAt: Date | null;
  cancelledAt: Date | null;
  updatedAt: Date;
}): Date | null {
  if (issue.status === "done") return issue.completedAt ?? issue.updatedAt;
  if (issue.status === "cancelled") return issue.cancelledAt ?? issue.updatedAt;
  return null;
}

const WORKSPACE_BRANCH_INCOHERENCE_REASON = "git_worktree_branch_incoherence";
const WORKSPACE_VALIDATION_RECOVERY_CAUSE = "workspace_validation_failed";
export const ISSUE_TERMINAL_WORKSPACE_CLEANUP_REASON = "issue_terminal";
export const PLUGIN_WORKSPACE_IDLE_EXPIRATION_REASON = "idle_expired";
export const DEFAULT_PLUGIN_WORKSPACE_IDLE_EXPIRATION_DAYS = 7;
export const DEFAULT_PLUGIN_WORKSPACE_IDLE_EXPIRATION_MS =
  DEFAULT_PLUGIN_WORKSPACE_IDLE_EXPIRATION_DAYS * 24 * 60 * 60 * 1000;
export const DEFAULT_PLUGIN_WORKSPACE_IDLE_PRUNE_PER_SWEEP = 8;
export const PLUGIN_WORKSPACE_IDLE_HOLD_RECHECK_MS = 24 * 60 * 60 * 1000;

// The reopen-failure reason kept on the row when a rebuild does not finish. The
// value is sanitized: it never contains a repository URL, a host path, or git
// output.
export const EXECUTION_WORKSPACE_REOPEN_FAILED_REASON = "reopen_failed";

// How long the terminal reaper waits before it reclaims a stranded reopen-pending
// flag. A reopen sets the flag while the source issue is still terminal. The
// consuming request clears the flag within seconds when the request ends. If the
// server exits first, or every clear retry fails, the flag stays set and both the
// reaper and the archive route skip the workspace forever. After this grace the
// reaper reclaims the flag, but only when no run still owns it. The reaper checks
// for a live consuming run first, so a request that outruns this grace keeps its
// fence. A run has a heartbeat row the reaper can see. An HTTP consuming request
// has none, so the route re-stamps the flag on an interval below this grace, and
// the fresh timestamp keeps the fence. The grace is a backstop for a flag whose
// consumer is gone, not a hard deadline on the request.
export const STALE_REOPEN_PENDING_CONSUMPTION_GRACE_MS = 5 * 60 * 1000;

// The metadata key that holds the workspace lifecycle generation. The generation
// is a monotonic integer. Every archive and every reopen increases it by one. A
// destructive cleanup captures the generation it archived at, then re-reads the
// generation under the lifecycle lock immediately before it deletes the worktree.
// A reopen that ran in between raises the generation, so the stale cleanup finds
// a mismatch and does nothing. This fences a queued or in-flight cleanup against
// a workspace that a reopen already restored.
export const EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY = "lifecycleGeneration";

export function readExecutionWorkspaceLifecycleGeneration(
  metadata: Record<string, unknown> | null | undefined,
): number {
  const raw = metadata?.[EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY];
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 0 ? raw : 0;
}

// Return a metadata object with the lifecycle generation increased by one. The
// caller keeps every other metadata key.
export function bumpExecutionWorkspaceLifecycleGeneration(
  metadata: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  return {
    ...(metadata ?? {}),
    [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]:
      readExecutionWorkspaceLifecycleGeneration(metadata) + 1,
  };
}

function reopenableWorkspaceMode() {
  return or(eq(executionWorkspaces.mode, "isolated_workspace"),
    sql<boolean>`(${executionWorkspaces.metadata}->${TASK_DIRECTORY_RETENTION_KEY}) IS NOT NULL`);
}

function isClosedExecutionWorkspaceStatus(status: string | null | undefined): boolean {
  return status === "archived" || status === "cleanup_failed";
}

// The metadata key that marks a workspace as reopened for a source issue that is
// still terminal. A reopen sets this flag in the same write that publishes the
// row as active. The source issue is still terminal at that moment, because the
// route changes the issue out of the terminal state only after the reopen
// returns. Both destructive paths (the terminal reaper and the archive route)
// exclude a flagged workspace, so neither one archives and destroys a worktree
// that a reopen rebuilt while the caller has not yet consumed it. The reaper
// clears the flag on a later pass once the source issue leaves the terminal
// state, so a normal terminal cycle can reap the workspace again.
export const EXECUTION_WORKSPACE_REOPEN_PENDING_METADATA_KEY = "reopenPendingConsumption";

// The metadata key that holds the time a reopen set the reopen-pending flag. The
// terminal reaper reads this timestamp to tell a fresh, in-flight reopen from a
// stranded flag whose consumer never cleared it. A reopen writes this key in the
// same write that sets the flag, and every clear removes both keys together.
export const EXECUTION_WORKSPACE_REOPEN_PENDING_SINCE_METADATA_KEY = "reopenPendingConsumptionSince";

export function metadataHasReopenPendingConsumption(
  metadata: Record<string, unknown> | null | undefined,
): boolean {
  return metadata?.[EXECUTION_WORKSPACE_REOPEN_PENDING_METADATA_KEY] === true;
}

// Read the time a reopen set the reopen-pending flag. Return null when the flag
// carries no valid timestamp. The terminal reaper uses this to tell a fresh,
// in-flight reopen from a stranded flag whose consumer never cleared it.
export function readMetadataReopenPendingConsumptionSince(
  metadata: Record<string, unknown> | null | undefined,
): Date | null {
  const raw = metadata?.[EXECUTION_WORKSPACE_REOPEN_PENDING_SINCE_METADATA_KEY];
  if (typeof raw !== "string") return null;
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

// Return a metadata object with the reopen-pending flag set. The caller keeps
// every other metadata key. The `at` timestamp records when the reopen set the
// flag, so the terminal reaper can reclaim a stranded flag after a grace period.
export function setMetadataReopenPendingConsumption(
  metadata: Record<string, unknown> | null | undefined,
  at: Date,
): Record<string, unknown> {
  return {
    ...(metadata ?? {}),
    [EXECUTION_WORKSPACE_REOPEN_PENDING_METADATA_KEY]: true,
    [EXECUTION_WORKSPACE_REOPEN_PENDING_SINCE_METADATA_KEY]: at.toISOString(),
  };
}

// Return a metadata object with the reopen-pending flag removed. The caller
// keeps every other metadata key. The function removes the flag and its
// timestamp together, so no orphan timestamp survives a clear.
export function clearMetadataReopenPendingConsumption(
  metadata: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const next = { ...(metadata ?? {}) };
  delete next[EXECUTION_WORKSPACE_REOPEN_PENDING_METADATA_KEY];
  delete next[EXECUTION_WORKSPACE_REOPEN_PENDING_SINCE_METADATA_KEY];
  return next;
}

/** What a kept provider workspace's inspection depends on, apart from its lifecycle generation and the remote. */
function terminalHoldFingerprint(workspace: typeof executionWorkspaces.$inferSelect,
  issueTree: Array<{ id: string; status: string; completedAt: Date | null; cancelledAt: Date | null; updatedAt: Date }>,
  deliveryCandidate: { operationId: string; headSha: string; destinationRef: string } | null) {
  return createHash("sha256").update(JSON.stringify([
    workspace.updatedAt.toISOString(), workspace.status, workspace.providerRef, workspace.repoUrl, workspace.branchName, workspace.baseRef,
    readWorkspaceProviderBinding(workspace.metadata) ?? null,
    deliveryCandidate && [deliveryCandidate.operationId, deliveryCandidate.headSha, deliveryCandidate.destinationRef],
    issueTree.map(issue => [issue.id, issue.status, issueTerminalTimestamp(issue)?.toISOString() ?? null] as const)
      .sort((a, b) => a[0].localeCompare(b[0])),
  ])).digest("hex");
}

function idlePluginHoldFingerprint(workspace: typeof executionWorkspaces.$inferSelect) {
  return createHash("sha256").update(JSON.stringify([
    "idle",
    workspace.updatedAt.toISOString(),
    workspace.lastUsedAt.toISOString(),
    workspace.status,
    workspace.providerRef,
    workspace.repoUrl,
    workspace.branchName,
    workspace.baseRef,
    readWorkspaceProviderBinding(workspace.metadata) ?? null,
  ])).digest("hex");
}

function terminalWorkspaceTargetFilter(targets: TerminalWorkspaceTargets) {
  const ids = (values: string[]) => sql.join(values.map(id => sql`${id}::uuid`), sql`, `);
  const byWorkspace = targets.workspaceIds.length ? sql`${executionWorkspaces.id} in (${ids(targets.workspaceIds)})` : undefined;
  const byIssue = targets.issueIds.length ? sql`(${executionWorkspaces.sourceIssueId} in (
      with recursive ancestry(id, parent_id) as (
        select id, parent_id from ${issues} where id in (${ids(targets.issueIds)})
        union
        select parent.id, parent.parent_id from ${issues} parent inner join ancestry on parent.id = ancestry.parent_id
      ) select id from ancestry)
    or ${executionWorkspaces.id} in (select execution_workspace_id from ${issues}
      where id in (${ids(targets.issueIds)}) and execution_workspace_id is not null))` : undefined;
  return or(byWorkspace, byIssue) ?? sql`false`;
}

const workspaceSourceKeys = ["providerType", "cwd", "providerRef", "projectId", "projectWorkspaceId", "sourceIssueId", "mode", "strategyType", "branchName", "repoUrl", "baseRef"] as const;

function preserveWorkspaceMetadataForPatch(
  current: typeof executionWorkspaces.$inferSelect, patch: Partial<typeof executionWorkspaces.$inferInsert>,
) {
  const nextPatch = { ...patch };
  if (readRemoteWorkspaceAuthority(current.metadata)) {
    for (const key of workspaceSourceKeys) {
      if (patch[key] !== undefined && patch[key] !== current[key]) throw conflict("Remote workspace coordinates belong to its sandbox storage");
    }
  }
  const remoteAuthorityKeys = ["remoteWorkspace", "remoteWorkspaceSnapshotRepositories", "lifecycleGeneration", "reopenPendingConsumption", "reopenPendingConsumptionSince", "remoteWorkspaceMigration", "remoteWorkspaceRecoverySourceRunIds", "remoteWorkspaceRecoveredFiles", "legacyWorkspaceRecoveryMigration"] as const;
  if (patch.metadata !== undefined && remoteAuthorityKeys.some(key => current.metadata?.[key] !== undefined || patch.metadata?.[key] !== undefined)) {
    nextPatch.metadata = { ...patch.metadata };
    for (const key of remoteAuthorityKeys) {
      if (current.metadata?.[key] !== undefined) nextPatch.metadata[key] = current.metadata[key];
      else delete nextPatch.metadata[key];
    }
  }
  if (current.providerType === "plugin") {
    for (const key of workspaceSourceKeys) {
      if (patch[key] !== undefined && patch[key] !== current[key]) throw conflict("Managed workspace coordinates belong to its storage plugin");
    }
    if (patch.metadata !== undefined) {
      nextPatch.metadata = { ...nextPatch.metadata };
      for (const key of ["workspaceProvider", "workspaceProviderOwner", "workspaceProviderSource", "workspaceProviderPreparationPlacement", "workspaceProviderDestinationRef", "workspaceProviderBaseSha", "workspaceProviderRemoved", "workspaceProviderBranchMode", "workspaceProviderRemoval", "workspaceProviderRetired", "workspaceProviderRestoration", "lifecycleGeneration", "reopenPendingConsumption", "reopenPendingConsumptionSince"] as const) {
        if (current.metadata?.[key] !== undefined) nextPatch.metadata[key] = current.metadata[key];
        else delete nextPatch.metadata[key];
      }
    }
  }
  const coreOwnedKeys = ["workspaceProviderFresh", "runnerTaskFreshWorkspace", "runnerTaskWorkspaceOwner", TERMINAL_WORKSPACE_RETRY_KEY,
    TERMINAL_WORKSPACE_HOLD_KEY, PENDING_FOLDER_NOTICE_KEY] as const;
  if (patch.metadata !== undefined && (patch.metadata !== null || coreOwnedKeys.some(key => current.metadata?.[key] !== undefined))) {
    nextPatch.metadata = { ...(nextPatch.metadata ?? patch.metadata) };
    for (const key of coreOwnedKeys) {
      if (current.metadata?.[key] !== undefined) nextPatch.metadata[key] = current.metadata[key];
      else delete nextPatch.metadata[key];
    }
  }
  const retainedSources = {
    ...parseObject(parseObject(patch.metadata)._issuePrivacySources),
    ...parseObject(current.metadata?._issuePrivacySources),
  };
  if (patch.sourceIssueId !== undefined && patch.sourceIssueId !== current.sourceIssueId && current.sourceIssueId) {
    retainedSources[current.sourceIssueId] = true;
  }
  if (Object.keys(retainedSources).length > 0) {
    nextPatch.metadata = {
      ...(nextPatch.metadata !== undefined ? nextPatch.metadata ?? {} : current.metadata ?? {}),
      _issuePrivacySources: retainedSources,
    };
  }
  if (current.metadata?.[CONTROLLER_PROVISION_COPY_ONLY] === true) {
    nextPatch.metadata = { ...(nextPatch.metadata ?? current.metadata), [CONTROLLER_PROVISION_COPY_ONLY]: true };
  }
  return nextPatch;
}

export type ReopenClosedIsolatedExecutionWorkspaceResult =
  // `generation` is the lifecycle generation the reopen published the active row
  // at. It owns the reopen-pending flag. A later clear must present this same
  // generation, so a stale actor never clears a newer reopen's fence.
  | { ok: true; workspace: ExecutionWorkspace; reopened: true; generation: number; warning?: string }
  | { ok: true; workspace: ExecutionWorkspace; reopened: false; detached?: true; generation: number }
  | { ok: false; code: "not_reopenable" | "rebuild_failed"; message: string; diagnostic?: WorkspaceReopenDiagnostic; cause?: unknown };

export type WorkspaceReopenFailureStep = GitCacheRestorationStep | "managed_base" | "copy_identity" | "expiration_locks"
  | "workspace_rebuild" | "publish" | "transaction";
export type WorkspaceReopenDiagnostic = { step: WorkspaceReopenFailureStep; kind: WorkspaceRestorationFailureKind };

export function workspaceReopenDiagnostic(step: WorkspaceReopenFailureStep, error: unknown): WorkspaceReopenDiagnostic {
  if (error instanceof GitCacheRestorationFailure && error.step) return { step: error.step, kind: classifyWorkspaceRestorationError(error) };
  return { step, kind: error === undefined ? "unknown" : classifyWorkspaceRestorationError(error) };
}

export type ExecutionWorkspaceServiceOptions = {
  pluginWorkerManager?: WorkspaceWorkers;
  destroyRemoteWorkspaceLease?: DestroyRemoteWorkspaceLease;
  gitCacheExpirationEnabled?: boolean;
  gitBaseExpirationEnabled?: boolean;
  gitCacheExpirationDryRun?: boolean;
  isolatedSourceRehomeEnabled?: boolean;
  isolatedSourceRehomeDryRun?: boolean;
  nestedCloneMigrationEnabled?: boolean;
  nestedCloneMigrationDryRun?: boolean;
  gitRestorePoints?: { storage: StorageService; terminalDelayMs: number; keyDurable: boolean; idleMs?: number | null };
  taskDirectoryRetention?: { dryRun: boolean; terminalDelayMs: number; orphanGraceMs: number; perSweep?: number; trackedLimit?: number };
  terminalWorkspaceInspectionBackoffMs?: number;
  resolvePullRequestDetails?: PullRequestMergeDetailsResolver;
  resolveWorkspaceDelivery?: GitHubWorkspaceDeliveryResolver;
  now?: () => Date;
  beforeTerminalWorkspaceCleanup?: (workspace: ExecutionWorkspaceRow) => Promise<void>;
  // The terminal-workspace reaper waits this many days after an issue tree
  // becomes terminal before it archives the workspace. A value of 0 disables
  // the cooldown. The default is 1 day.
  workspaceReaperCooldownDays?: number;
  // The reaper removes regenerable files (installed dependencies, build output,
  // tool caches) from a terminal workspace this long after its issue tree
  // becomes terminal. The worktree, its branch, its commits, and every source
  // file stay, so the task can resume in place. Unset or null disables
  // compaction.
  workspaceCompactionDelayMs?: number | null;
  // Idle plugin-backed execution workspaces on non-terminal issues are
  // inspected and pruned when clean and remotely recoverable after this many
  // milliseconds of inactivity. Unset defaults to 7 days; null or <= 0 disables.
  pluginWorkspaceIdleExpirationMs?: number | null;
  // Maximum number of idle/retry plugin workspace inspections/removals per sweep.
  pluginWorkspaceIdlePrunePerSweep?: number;
  // Test hook. Runs after compaction moves directories out of the worktree and
  // before it re-checks the guard under the lifecycle lock.
  afterWorkspaceCompactionMove?: (workspace: ExecutionWorkspaceRow) => Promise<void>;
  // Test hook. Overrides the limits of one compaction scan.
  workspaceCompactionScanLimits?: CompactionScanLimits;
  inspectGitCloseReadiness?: typeof inspectGitCloseReadiness;
};

function parseGitHubRepository(repoUrl: string | null) {
  if (!repoUrl) return null;
  const match = /^(?:https?:\/\/(?:www\.)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(repoUrl.trim());
  if (!match) return null;
  return { owner: match[1]!.toLowerCase(), repo: match[2]!.toLowerCase() };
}

function pullRequestMatchesWorkspaceRepository(
  reference: GitHubPullRequestReference,
  workspace: Pick<ExecutionWorkspaceRow, "repoUrl">,
) {
  const repository = parseGitHubRepository(workspace.repoUrl);
  return Boolean(
    repository
    && repository.owner === reference.owner.toLowerCase()
    && repository.repo === reference.repo.toLowerCase(),
  );
}

export function deriveExecutionWorkspaceDeliveryState(input: {
  sourceIssueTerminal: boolean;
  mergedPullRequest: boolean;
  pullRequestStateUnknown: boolean;
  isMergedIntoBase: boolean | null;
}): ExecutionWorkspaceDeliveryState {
  if (input.sourceIssueTerminal && input.mergedPullRequest) return "merged_via_pr";
  if (input.isMergedIntoBase === true) return "merged_by_ancestry";
  if (input.isMergedIntoBase === false && !input.pullRequestStateUnknown) return "unmerged";
  return "unknown";
}

export type ExecutionWorkspaceBranchReconcileMode = "forward" | "override" | "quarantine_restore";

export type ExecutionWorkspaceBranchReconcileActor = {
  actorType: "agent" | "user" | "system";
  actorId: string;
  agentId: string | null;
  runId: string | null;
};

export type ExecutionWorkspaceBranchRefResolution = "resolved" | "missing" | "error";

export type ExecutionWorkspaceBranchReconcileInspection = {
  fingerprint: string;
  worktreePath: string;
  repoRoot: string;
  fromBranch: string;
  toBranch: string;
  fromSha: string | null;
  toSha: string | null;
  fromBranchRefStatus: ExecutionWorkspaceBranchRefResolution;
  toBranchRefStatus: ExecutionWorkspaceBranchRefResolution;
  ancestryVerdict: GitWorktreeBranchAncestryVerdict;
  cleanliness: "clean" | "dirty" | "unknown";
  statusEntryCount: number | null;
  plainLanguageReason: string;
};

export type ExecutionWorkspaceBranchReconcileResult = {
  workspace: ExecutionWorkspace;
  inspection: ExecutionWorkspaceBranchReconcileInspection;
  recoveryAction: IssueRecoveryAction | null;
  auditCommentId: string | null;
  rescueRef: {
    branchName: string;
    commitSha: string;
    fileCount: number;
    sourceAuditCommentId: string | null;
    claimantAuditCommentId: string | null;
  } | null;
  restoredSourceIssue: {
    id: string;
    companyId: string;
    status: string;
    assigneeAgentId: string | null;
  } | null;
  sourceIssueStatusChanged: boolean;
};

export type ExecutionWorkspaceGitWorktreeContention = {
  claimedByWorkspaceId: string;
  claimedByIssueId: string | null;
  claimedByIssueIdentifier: string | null;
  activeRun: {
    id: string;
    status: "queued" | "running";
    issueId: string | null;
    issueIdentifier: string | null;
  } | null;
} | null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readNullableString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function cloneRecord(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  if (Object.prototype.hasOwnProperty.call(value, "__proto__")) {
    return { ...value };
  }
  return Object.assign({}, value);
}

function assigneeMatchesExecutionPrincipal(input: {
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
}, principal: { type: string; agentId?: string | null; userId?: string | null } | null): boolean {
  if (!principal) return false;
  if (principal.type === "agent") {
    return input.assigneeAgentId === principal.agentId && input.assigneeUserId === null;
  }
  if (principal.type === "user") {
    return input.assigneeAgentId === null && input.assigneeUserId === principal.userId;
  }
  return false;
}

function quarantineRestoreRequestedSourceStatus(input: {
  status: string;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  executionState: unknown;
}): "todo" | undefined {
  const state = parseIssueExecutionState(input.executionState);
  if (
    state?.status === "pending" &&
    input.status === "in_review" &&
    assigneeMatchesExecutionPrincipal(input, state.currentParticipant)
  ) {
    return undefined;
  }
  return "todo";
}

function readDesiredState(value: unknown): WorkspaceRuntimeDesiredState | null {
  return value === "running" || value === "stopped" || value === "manual" ? value : null;
}

function readServiceStates(value: unknown): ExecutionWorkspaceConfig["serviceStates"] {
  if (!isRecord(value)) return null;
  const entries = Object.entries(value).filter(([, state]) =>
    state === "running" || state === "stopped" || state === "manual"
  );
  return entries.length > 0
    ? Object.fromEntries(entries) as ExecutionWorkspaceConfig["serviceStates"]
    : null;
}

async function pathExists(value: string | null | undefined) {
  if (!value) return false;
  try {
    await fs.access(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Returns false only when no `.git` entry exists on the path or any ancestor.
 * Uses lstat so a dangling `.git` symlink still counts, and treats any error
 * other than ENOENT as "may exist" so unreadable locations fail closed.
 */
async function hasGitMarkerInPathOrAncestors(start: string) {
  let current: string;
  try {
    current = await fs.realpath(start);
  } catch {
    return true;
  }
  while (true) {
    try {
      await fs.lstat(path.join(current, ".git"));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") return true;
    }
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

async function runGit(args: string[], cwd: string) {
  return await execFileAsync("git", ["-C", cwd, ...args], { cwd });
}

async function runExpensiveGitStatus(input: {
  args: readonly string[];
  cwd: string;
  operation: string;
  fairnessKeys?: readonly string[];
}) {
  return workspaceGitOperationScheduler.run({
    workspacePath: input.cwd,
    args: input.args,
    operation: input.operation,
    fairnessKeys: input.fairnessKeys,
    cacheTtlMs: 0,
    bypassSingleFlight: true,
    // Nested task worktrees can exceed the scheduler's 1 MiB default.
    // Keep exact file counts for readiness and reconciliation checks.
    maxStdoutBytes: 32 * 1024 * 1024,
  });
}

async function readGitStdout(args: string[], cwd: string): Promise<string | null> {
  const output = await runGit(args, cwd);
  return output.stdout.trim() || null;
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableStringify(entry)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    return `{${Object.keys(rec).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(rec[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function formatBranchForMessage(branch: string | null | undefined) {
  return branch && branch.length > 0 ? branch : "<detached>";
}

function fingerprintWorkspaceBranchIncoherence(input: {
  sourceIssueId: string | null;
  executionWorkspaceId: string | null;
  worktreePath: string;
  expectedBranch: string;
  actualBranch: string | null;
  cleanliness: "clean" | "dirty" | "unknown";
  expectedHeadSha: string | null;
  actualHeadSha: string | null;
}) {
  const digest = createHash("sha256")
    .update(stableStringify({
      version: 1,
      reason: WORKSPACE_BRANCH_INCOHERENCE_REASON,
      sourceIssueId: input.sourceIssueId,
      executionWorkspaceId: input.executionWorkspaceId,
      worktreePath: path.resolve(input.worktreePath),
      expectedBranch: input.expectedBranch,
      actualBranch: input.actualBranch,
      cleanliness: input.cleanliness,
      expectedHeadSha: input.expectedHeadSha,
      actualHeadSha: input.actualHeadSha,
    }))
    .digest("hex");
  return `workspace_incoherence:v1:sha256:${digest}`;
}

async function resolveLocalBranchCommit(
  repoRoot: string,
  branch: string,
): Promise<{ status: ExecutionWorkspaceBranchRefResolution; sha: string | null }> {
  try {
    // --quiet makes an absent ref exit 1 with empty output instead of exiting
    // 128 with a fatal message, so a missing branch stays distinguishable from
    // git failing to inspect the repository at all.
    const sha = await readGitStdout(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`], repoRoot);
    return sha ? { status: "resolved", sha } : { status: "missing", sha: null };
  } catch (error) {
    const code = typeof error === "object" && error && "code" in error
      ? (error as { code?: unknown }).code
      : null;
    return { status: code === 1 ? "missing" : "error", sha: null };
  }
}

async function getGitWorktreeBranchAncestryVerdict(input: {
  repoRoot: string;
  expectedHeadSha: string | null;
  actualHeadSha: string | null;
}): Promise<GitWorktreeBranchAncestryVerdict> {
  if (!input.expectedHeadSha || !input.actualHeadSha) return "unknown";

  try {
    await runGit(["merge-base", "--is-ancestor", input.expectedHeadSha, input.actualHeadSha], input.repoRoot);
    return "ancestor";
  } catch (error) {
    const code = typeof error === "object" && error && "code" in error
      ? (error as { code?: unknown }).code
      : null;
    return code === 1 ? "diverged" : "unknown";
  }
}

function explainGitWorktreeBranchReconcileInspection(input: {
  fromBranch: string;
  toBranch: string;
  fromSha: string | null;
  toSha: string | null;
  ancestryVerdict: GitWorktreeBranchAncestryVerdict;
}) {
  if (!input.fromSha || !input.toSha) {
    return `Paperclip could not determine branch ancestry because "${input.fromBranch}" or "${input.toBranch}" is missing a resolvable HEAD commit.`;
  }
  if (input.fromSha === input.toSha) {
    return `The recorded branch "${input.fromBranch}" and checked-out branch "${input.toBranch}" resolve to the same commit.`;
  }
  if (input.ancestryVerdict === "ancestor") {
    return `The recorded branch "${input.fromBranch}" is an ancestor of the checked-out branch "${input.toBranch}".`;
  }
  if (input.ancestryVerdict === "diverged") {
    return `The recorded branch "${input.fromBranch}" is not an ancestor of the checked-out branch "${input.toBranch}".`;
  }
  return `Paperclip could not determine whether "${input.toBranch}" is forward of "${input.fromBranch}".`;
}

async function inspectExecutionWorkspaceBranchForReconcile(
  workspace: Pick<ExecutionWorkspace, "id" | "sourceIssueId" | "cwd" | "providerRef" | "branchName">,
): Promise<ExecutionWorkspaceBranchReconcileInspection> {
  const fromBranch = readNullableString(workspace.branchName);
  if (!fromBranch) {
    throw unprocessable("Execution workspace has no recorded branch to reconcile");
  }

  const worktreePath = readNullableString(workspace.providerRef) ?? readNullableString(workspace.cwd);
  if (!worktreePath) {
    throw unprocessable("Execution workspace needs a local worktree path before Paperclip can reconcile its branch record");
  }

  const repoRoot = await readGitStdout(["rev-parse", "--show-toplevel"], worktreePath).catch(() => null);
  if (!repoRoot) {
    throw unprocessable("Execution workspace path is not inside a git repository");
  }

  const toBranch = await readGitStdout(["symbolic-ref", "--quiet", "--short", "HEAD"], worktreePath).catch(() => null);
  if (!toBranch) {
    throw unprocessable("Execution workspace is detached; Paperclip cannot reconcile it to a branch name");
  }

  const status = await runExpensiveGitStatus({
    args: ["status", "--porcelain", "--untracked-files=all"],
    cwd: worktreePath,
    operation: "execution_workspaces.branch_reconcile_status",
    fairnessKeys: [
      `workspace:${workspace.id}`,
      ...(workspace.sourceIssueId ? [`issue:${workspace.sourceIssueId}`] : []),
    ],
  })
    .then((output) => output.stdout)
    .catch(ifGitGivesNoResult(() => null));
  const statusLines = status === null
    ? null
    : status.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const cleanliness: ExecutionWorkspaceBranchReconcileInspection["cleanliness"] =
    status === null ? "unknown" : status.trim().length > 0 ? "dirty" : "clean";

  const fromRef = await resolveLocalBranchCommit(repoRoot, fromBranch);
  const toRef = await resolveLocalBranchCommit(repoRoot, toBranch);
  const fromSha = fromRef.sha;
  const toSha = await readGitStdout(["rev-parse", "HEAD"], worktreePath).catch(() => null);
  const ancestryVerdict = await getGitWorktreeBranchAncestryVerdict({
    repoRoot,
    expectedHeadSha: fromSha,
    actualHeadSha: toSha,
  });

  return {
    fingerprint: fingerprintWorkspaceBranchIncoherence({
      sourceIssueId: workspace.sourceIssueId ?? null,
      executionWorkspaceId: workspace.id,
      worktreePath,
      expectedBranch: fromBranch,
      actualBranch: toBranch,
      cleanliness,
      expectedHeadSha: fromSha,
      actualHeadSha: toSha,
    }),
    worktreePath: path.resolve(worktreePath),
    repoRoot: path.resolve(repoRoot),
    fromBranch,
    toBranch,
    fromSha,
    toSha,
    fromBranchRefStatus: fromRef.status,
    toBranchRefStatus: toRef.status,
    ancestryVerdict,
    cleanliness,
    statusEntryCount: statusLines?.length ?? null,
    plainLanguageReason: explainGitWorktreeBranchReconcileInspection({
      fromBranch,
      toBranch,
      fromSha,
      toSha,
      ancestryVerdict,
    }),
  };
}

function formatBranchReconcileAuditComment(input: {
  mode: ExecutionWorkspaceBranchReconcileMode;
  reason: string | null;
  workspaceId: string;
  inspection: ExecutionWorkspaceBranchReconcileInspection;
  recoveryActionId: string | null;
  rescueRef: ExecutionWorkspaceBranchReconcileResult["rescueRef"];
}) {
  return [
    "Execution workspace branch reconciled.",
    "",
    `- Workspace: \`${input.workspaceId}\``,
    `- Mode: \`${input.mode}\``,
    `- From branch: \`${formatBranchForMessage(input.inspection.fromBranch)}\``,
    `- To branch: \`${formatBranchForMessage(input.inspection.toBranch)}\``,
    `- From SHA: \`${input.inspection.fromSha ?? "unknown"}\``,
    `- To SHA: \`${input.inspection.toSha ?? "unknown"}\``,
    `- Verdict: \`${input.inspection.ancestryVerdict}\``,
    `- Fingerprint: \`${input.inspection.fingerprint}\``,
    `- Recovery action: ${input.recoveryActionId ? `\`${input.recoveryActionId}\`` : "none matched"}`,
    ...(input.rescueRef
      ? [
          `- Rescue ref: \`${input.rescueRef.branchName}\``,
          `- Rescue commit: \`${input.rescueRef.commitSha}\``,
          `- Rescued file count: \`${input.rescueRef.fileCount}\``,
        ]
      : []),
    ...(input.reason ? [`- Operator reason: ${input.reason}`] : []),
  ].join("\n");
}

function isWorkspaceRuntimeValidationFailure(error: unknown): error is {
  code: "workspace_validation_failed";
  message: string;
  resultJson: Record<string, unknown>;
} {
  if (!error || typeof error !== "object") return false;
  const maybe = error as { code?: unknown; resultJson?: unknown; message?: unknown };
  return maybe.code === "workspace_validation_failed" &&
    typeof maybe.message === "string" &&
    Boolean(maybe.resultJson) &&
    typeof maybe.resultJson === "object" &&
    !Array.isArray(maybe.resultJson);
}

function assertBranchReconcileWorkspaceIsSafe(input: {
  workspaceStatus: ExecutionWorkspace["status"];
  inspection: ExecutionWorkspaceBranchReconcileInspection;
  runtimeServices: WorkspaceRuntimeService[];
  allowActiveWorkspace?: boolean;
}) {
  const allowedStatuses = input.allowActiveWorkspace ? ["idle", "active"] : ["idle"];
  if (!allowedStatuses.includes(input.workspaceStatus)) {
    throw unprocessable("Execution workspace branch reconciliation requires the workspace to be idle", {
      workspaceStatus: input.workspaceStatus,
      inspection: input.inspection,
    });
  }

  if (input.inspection.cleanliness !== "clean") {
    throw unprocessable("Execution workspace branch reconciliation requires a clean worktree", {
      inspection: input.inspection,
    });
  }

  assertBranchReconcileRuntimeServicesStopped({
    inspection: input.inspection,
    runtimeServices: input.runtimeServices,
  });
}

function assertBranchReconcileRuntimeServicesStopped(input: {
  inspection: ExecutionWorkspaceBranchReconcileInspection;
  runtimeServices: WorkspaceRuntimeService[];
}) {
  const activeRuntimeServices = input.runtimeServices.filter((service) => service.status !== "stopped");
  if (activeRuntimeServices.length > 0) {
    throw unprocessable("Execution workspace branch reconciliation requires all runtime services to be stopped", {
      inspection: input.inspection,
      runtimeServices: activeRuntimeServices.map((service) => ({
        id: service.id,
        serviceName: service.serviceName,
        status: service.status,
      })),
    });
  }
}

function assertLockedBranchReconcileWorkspaceStillMatchesInspection(input: {
  lockedRow: ExecutionWorkspaceRow;
  inspectedRow: ExecutionWorkspaceRow;
  inspection: ExecutionWorkspaceBranchReconcileInspection;
}) {
  const lockedPath = readNullableString(input.lockedRow.providerRef) ?? readNullableString(input.lockedRow.cwd);
  const lockedBranch = readNullableString(input.lockedRow.branchName);
  const currentPath = lockedPath ? path.resolve(lockedPath) : null;

  if (
    input.lockedRow.sourceIssueId !== input.inspectedRow.sourceIssueId ||
    input.lockedRow.projectWorkspaceId !== input.inspectedRow.projectWorkspaceId ||
    lockedBranch !== input.inspection.fromBranch ||
    currentPath !== input.inspection.worktreePath
  ) {
    throw conflict("Execution workspace changed during branch reconciliation; retry with the latest workspace state", {
      workspaceId: input.lockedRow.id,
      expected: {
        status: input.inspectedRow.status,
        sourceIssueId: input.inspectedRow.sourceIssueId,
        projectWorkspaceId: input.inspectedRow.projectWorkspaceId,
        branchName: input.inspection.fromBranch,
        worktreePath: input.inspection.worktreePath,
      },
      current: {
        status: input.lockedRow.status,
        sourceIssueId: input.lockedRow.sourceIssueId,
        projectWorkspaceId: input.lockedRow.projectWorkspaceId,
        branchName: lockedBranch,
        worktreePath: currentPath,
      },
    });
  }
}

async function quarantineRestoreDirtyWorkspaceBranch(input: {
  db: Db;
  workspace: Pick<ExecutionWorkspace, "id" | "sourceIssueId">;
  inspection: ExecutionWorkspaceBranchReconcileInspection;
  actor: ExecutionWorkspaceBranchReconcileActor;
}): Promise<NonNullable<ExecutionWorkspaceBranchReconcileResult["rescueRef"]>> {
  const sourceIssue = await input.db
    .select({
      id: issues.id,
      identifier: issues.identifier,
      title: issues.title,
      workMode: issues.workMode,
    })
    .from(issues)
    .where(eq(issues.id, input.workspace.sourceIssueId!))
    .then((rows) => rows[0] ?? null);
  if (!sourceIssue) throw notFound("Source issue not found");

  const { ensureGitWorktreeBranchCoherent } = await import("./workspace-runtime.js");
  try {
    const result = await ensureGitWorktreeBranchCoherent({
      db: input.db,
      repoRoot: input.inspection.repoRoot,
      worktreePath: input.inspection.worktreePath,
      expectedBranchName: input.inspection.fromBranch,
      actualBranchName: input.inspection.toBranch,
      sourceIssue,
      executionWorkspaceId: input.workspace.id,
      heartbeatRunId: input.actor.runId,
      enableWorkspaceBranchReconcileForward: false,
      enableWorkspaceDirtyQuarantineRepair: true,
      persistForwardReconcile: false,
      reconcileOperationPhase: "worktree_prepare",
      recorder: null,
    });

    if (!result.dirtyQuarantineRepair) {
      throw unprocessable("Quarantine restore requires a dirty foreign-branch worktree to repair", {
        inspection: input.inspection,
      });
    }

    return {
      branchName: result.dirtyQuarantineRepair.rescueBranch,
      commitSha: result.dirtyQuarantineRepair.rescueCommitSha,
      fileCount: result.dirtyQuarantineRepair.fileCount,
      sourceAuditCommentId: result.dirtyQuarantineRepair.sourceAuditCommentId,
      claimantAuditCommentId: result.dirtyQuarantineRepair.claimantAuditCommentId,
    };
  } catch (error) {
    if (isWorkspaceRuntimeValidationFailure(error)) {
      throw unprocessable(error.message, {
        code: error.code,
        ...error.resultJson,
      });
    }
    throw error;
  }
}

async function inspectGitCloseReadiness(workspace: ExecutionWorkspace): Promise<{
  git: ExecutionWorkspaceCloseGitReadiness | null;
  warnings: string[];
  statusInspectionSucceeded: boolean;
}> {
  const warnings: string[] = [];
  const workspacePath = readNullableString(workspace.providerRef) ?? readNullableString(workspace.cwd);
  const createdByRuntime = workspace.providerType === "git_worktree"
    ? isRuntimeOwnedGitBranch(workspace.metadata)
    : workspace.metadata?.createdByRuntime === true;
  const expectsGitInspection =
    workspace.providerType === "git_worktree" ||
    Boolean(workspace.repoUrl || workspace.baseRef || workspace.branchName || workspacePath);

  if (!expectsGitInspection) {
    return { git: null, warnings, statusInspectionSucceeded: true };
  }

  if (!workspacePath) {
    warnings.push("Workspace has no local path, so Paperclip cannot inspect git status before close.");
    return { git: null, warnings, statusInspectionSucceeded: false };
  }

  if (!(await pathExists(workspacePath))) {
    warnings.push(`Workspace path "${workspacePath}" does not exist, so Paperclip cannot inspect git status before close.`);
    return {
      git: {
        repoRoot: null,
        workspacePath,
        branchName: workspace.branchName,
        baseRef: workspace.baseRef,
        hasDirtyTrackedFiles: false,
        hasUntrackedFiles: false,
        dirtyEntryCount: 0,
        untrackedEntryCount: 0,
        aheadCount: null,
        behindCount: null,
        isMergedIntoBase: null,
        createdByRuntime,
      },
      warnings,
      statusInspectionSucceeded: true,
    };
  }

  let repoRoot: string | null = null;
  try {
    repoRoot = (await runGit(["rev-parse", "--show-toplevel"], workspacePath)).stdout.trim() || null;
  } catch (error) {
    // A plain directory (e.g. a local_fs shared workspace) has no git state to
    // lose. Only treat it that way when no `.git` exists on the path, so a
    // broken or unreadable repository still fails closed.
    if (workspace.providerType !== "git_worktree" && !(await hasGitMarkerInPathOrAncestors(workspacePath))) {
      return {
        git: {
          repoRoot: null,
          workspacePath,
          branchName: workspace.branchName,
          baseRef: workspace.baseRef,
          hasDirtyTrackedFiles: false,
          hasUntrackedFiles: false,
          dirtyEntryCount: 0,
          untrackedEntryCount: 0,
          aheadCount: null,
          behindCount: null,
          isMergedIntoBase: null,
          createdByRuntime,
        },
        warnings,
        statusInspectionSucceeded: true,
      };
    }
    warnings.push(
      `Could not inspect git status for "${workspacePath}": ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  let branchName = workspace.branchName;
  if (repoRoot && !branchName) {
    try {
      branchName = (await runGit(["rev-parse", "--abbrev-ref", "HEAD"], workspacePath)).stdout.trim() || null;
    } catch {
      branchName = workspace.branchName;
    }
  }

  let dirtyEntryCount = 0;
  let untrackedEntryCount = 0;
  let statusInspectionSucceeded = false;
  if (repoRoot) {
    try {
      const statusOutput = (await runExpensiveGitStatus({
        args: ["status", "--porcelain=v1", "--untracked-files=all"],
        cwd: workspacePath,
        operation: "execution_workspaces.close_readiness_status",
        fairnessKeys: [
          `company:${workspace.companyId}`,
          `workspace:${workspace.id}`,
          ...(workspace.sourceIssueId ? [`issue:${workspace.sourceIssueId}`] : []),
        ],
      })).stdout;
      for (const line of statusOutput.split(/\r?\n/)) {
        if (!line) continue;
        if (line.startsWith("??")) {
          untrackedEntryCount += 1;
          continue;
        }
        dirtyEntryCount += 1;
      }
      statusInspectionSucceeded = true;
    } catch (error) {
      warnings.push(
        `Could not read git working tree status for "${workspacePath}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  let aheadCount: number | null = null;
  let behindCount: number | null = null;
  let isMergedIntoBase: boolean | null = null;
  const baseRef = workspace.baseRef;

  if (repoRoot && baseRef) {
    try {
      const counts = (await runGit(["rev-list", "--left-right", "--count", `${baseRef}...HEAD`], workspacePath)).stdout.trim();
      const match = /^(\d+)\s+(\d+)$/.exec(counts);
      if (!match) throw new Error("Git returned invalid ahead/behind counts");
      behindCount = Number(match[1]);
      aheadCount = Number(match[2]);
      isMergedIntoBase = aheadCount === 0;
    } catch (error) {
      warnings.push(
        `Could not compare this workspace against ${baseRef}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  return {
    git: {
      repoRoot,
      workspacePath,
      branchName,
      baseRef,
      hasDirtyTrackedFiles: dirtyEntryCount > 0,
      hasUntrackedFiles: untrackedEntryCount > 0,
      dirtyEntryCount,
      untrackedEntryCount,
      aheadCount,
      behindCount,
      isMergedIntoBase,
      createdByRuntime,
    },
    warnings,
    statusInspectionSucceeded,
  };
}

export function readExecutionWorkspaceConfig(metadata: Record<string, unknown> | null | undefined): ExecutionWorkspaceConfig | null {
  const raw = isRecord(metadata?.config) ? metadata.config : null;
  if (!raw) return null;

  const config: ExecutionWorkspaceConfig = {
    environmentId: readNullableString(raw.environmentId),
    provisionCommand: readNullableString(raw.provisionCommand),
    runtimeProvisionCommand: readNullableString(raw.runtimeProvisionCommand),
    teardownCommand: readNullableString(raw.teardownCommand),
    cleanupCommand: readNullableString(raw.cleanupCommand),
    workspaceRuntime: cloneRecord(raw.workspaceRuntime),
    desiredState: readDesiredState(raw.desiredState),
    serviceStates: readServiceStates(raw.serviceStates),
  };

  const hasConfig = Object.values(config).some((value) => {
    if (value === null) return false;
    if (typeof value === "object") return Object.keys(value).length > 0;
    return true;
  });

  return hasConfig ? config : null;
}

export function mergeExecutionWorkspaceConfig(
  metadata: Record<string, unknown> | null | undefined,
  patch: Partial<ExecutionWorkspaceConfig> | null,
): Record<string, unknown> | null {
  const nextMetadata = isRecord(metadata) ? { ...metadata } : {};
  const current = readExecutionWorkspaceConfig(metadata) ?? {
    environmentId: null,
    provisionCommand: null,
    runtimeProvisionCommand: null,
    teardownCommand: null,
    cleanupCommand: null,
    workspaceRuntime: null,
    desiredState: null,
    serviceStates: null,
  };

  if (patch === null) {
    delete nextMetadata.config;
    return Object.keys(nextMetadata).length > 0 ? nextMetadata : null;
  }

  const nextConfig: ExecutionWorkspaceConfig = {
    environmentId: patch.environmentId !== undefined ? readNullableString(patch.environmentId) : current.environmentId,
    provisionCommand: patch.provisionCommand !== undefined ? readNullableString(patch.provisionCommand) : current.provisionCommand,
    runtimeProvisionCommand:
      patch.runtimeProvisionCommand !== undefined
        ? readNullableString(patch.runtimeProvisionCommand)
        : current.runtimeProvisionCommand,
    teardownCommand: patch.teardownCommand !== undefined ? readNullableString(patch.teardownCommand) : current.teardownCommand,
    cleanupCommand: patch.cleanupCommand !== undefined ? readNullableString(patch.cleanupCommand) : current.cleanupCommand,
    workspaceRuntime: patch.workspaceRuntime !== undefined ? cloneRecord(patch.workspaceRuntime) : current.workspaceRuntime,
    desiredState:
      patch.desiredState !== undefined
        ? readDesiredState(patch.desiredState)
        : current.desiredState,
    serviceStates:
      patch.serviceStates !== undefined ? readServiceStates(patch.serviceStates) : current.serviceStates,
  };

  const hasConfig = Object.values(nextConfig).some((value) => {
    if (value === null) return false;
    if (typeof value === "object") return Object.keys(value).length > 0;
    return true;
  });

  if (hasConfig) {
    nextMetadata.config = {
      environmentId: nextConfig.environmentId,
      provisionCommand: nextConfig.provisionCommand,
      runtimeProvisionCommand: nextConfig.runtimeProvisionCommand,
      teardownCommand: nextConfig.teardownCommand,
      cleanupCommand: nextConfig.cleanupCommand,
      workspaceRuntime: nextConfig.workspaceRuntime,
      desiredState: nextConfig.desiredState,
      serviceStates: nextConfig.serviceStates ?? null,
    };
  } else {
    delete nextMetadata.config;
  }

  return Object.keys(nextMetadata).length > 0 ? nextMetadata : null;
}

function toRuntimeService(
  row: WorkspaceRuntimeServiceRow & { configIndex?: number | null },
): WorkspaceRuntimeService {
  return {
    id: row.id,
    companyId: row.companyId,
    projectId: row.projectId ?? null,
    projectWorkspaceId: row.projectWorkspaceId ?? null,
    executionWorkspaceId: row.executionWorkspaceId ?? null,
    issueId: row.issueId ?? null,
    scopeType: row.scopeType as WorkspaceRuntimeService["scopeType"],
    scopeId: row.scopeId ?? null,
    serviceName: row.serviceName,
    status: row.status as WorkspaceRuntimeService["status"],
    lifecycle: row.lifecycle as WorkspaceRuntimeService["lifecycle"],
    reuseKey: row.reuseKey ?? null,
    command: row.command ?? null,
    cwd: row.cwd ?? null,
    port: row.port ?? null,
    url: row.url ?? null,
    provider: row.provider as WorkspaceRuntimeService["provider"],
    providerRef: row.providerRef ?? null,
    ownerAgentId: row.ownerAgentId ?? null,
    startedByRunId: row.startedByRunId ?? null,
    lastUsedAt: row.lastUsedAt,
    startedAt: row.startedAt,
    stoppedAt: row.stoppedAt ?? null,
    stopPolicy: (row.stopPolicy as Record<string, unknown> | null) ?? null,
    healthStatus: row.healthStatus as WorkspaceRuntimeService["healthStatus"],
    exposure: (row.exposure as WorkspaceRuntimeService["exposure"]) ?? null,
    configIndex: row.configIndex ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function toExecutionWorkspaceRuntimeService(
  row: WorkspaceRuntimeServiceRow & { configIndex?: number | null },
): WorkspaceRuntimeService {
  return toRuntimeService(row);
}

function toExecutionWorkspace(
  row: ExecutionWorkspaceRow,
  runtimeServices: WorkspaceRuntimeService[] = [],
  deliveryState: ExecutionWorkspaceDeliveryState = "unknown",
): ExecutionWorkspace {
  let metadata = row.metadata ?? null;
  if (metadata?.workspaceProviderPreparationPlacement !== undefined) {
    metadata = { ...metadata };
    delete metadata.workspaceProviderPreparationPlacement;
  }
  return {
    id: row.id,
    companyId: row.companyId,
    projectId: row.projectId,
    projectWorkspaceId: row.projectWorkspaceId ?? null,
    sourceIssueId: row.sourceIssueId ?? null,
    mode: row.mode as ExecutionWorkspace["mode"],
    strategyType: row.strategyType as ExecutionWorkspace["strategyType"],
    name: row.name,
    status: row.status as ExecutionWorkspace["status"],
    deliveryState,
    cwd: row.cwd ?? null,
    repoUrl: row.repoUrl ?? null,
    baseRef: row.baseRef ?? null,
    branchName: row.branchName ?? null,
    providerType: row.providerType as ExecutionWorkspace["providerType"],
    providerRef: row.providerRef ?? null,
    derivedFromExecutionWorkspaceId: row.derivedFromExecutionWorkspaceId ?? null,
    lastUsedAt: row.lastUsedAt,
    openedAt: row.openedAt,
    closedAt: row.closedAt ?? null,
    cleanupEligibleAt: row.cleanupEligibleAt ?? null,
    cleanupReason: row.cleanupReason ?? null,
    config: readExecutionWorkspaceConfig((row.metadata as Record<string, unknown> | null) ?? null),
    metadata,
    runtimeServices,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toExecutionWorkspaceSummary(
  row: Pick<ExecutionWorkspaceRow, "id" | "name" | "mode" | "status" | "cwd" | "branchName" | "projectWorkspaceId" | "lastUsedAt"> & {
    baseRef?: string | null;
    updatedAt?: Date;
    hasRuntimeConfig?: boolean;
  },
  runtimeServices?: WorkspaceRuntimeService[],
): ExecutionWorkspaceSummary {
  return {
    id: row.id,
    name: row.name,
    mode: row.mode as ExecutionWorkspaceSummary["mode"],
    status: row.status as ExecutionWorkspaceSummary["status"],
    cwd: row.cwd ?? null,
    ...(row.baseRef !== undefined ? { baseRef: row.baseRef ?? null } : {}),
    branchName: row.branchName ?? null,
    projectWorkspaceId: row.projectWorkspaceId ?? null,
    lastUsedAt: row.lastUsedAt,
    ...(row.updatedAt !== undefined ? { updatedAt: row.updatedAt } : {}),
    ...(row.hasRuntimeConfig !== undefined ? { hasRuntimeConfig: Boolean(row.hasRuntimeConfig) } : {}),
    ...(runtimeServices !== undefined ? { runtimeServices } : {}),
  };
}

function maxDate(...values: Array<Date | string | null | undefined>): Date {
  let latest = new Date(0);
  for (const value of values) {
    if (!value) continue;
    const date = value instanceof Date ? value : new Date(value);
    if (!Number.isNaN(date.getTime()) && date.getTime() > latest.getTime()) latest = date;
  }
  return latest;
}

function toWorkspaceOverviewPrimaryService(
  service: WorkspaceRuntimeService | null,
): WorkspaceOverviewPrimaryService | null {
  if (!service) return null;
  return {
    id: service.id,
    serviceName: service.serviceName,
    status: service.status,
    url: service.url,
    port: service.port,
    healthStatus: service.healthStatus,
    exposure: service.exposure ?? null,
    updatedAt: service.updatedAt,
  };
}

function selectPrimaryOverviewService(services: WorkspaceRuntimeService[]) {
  return services.find((service) => service.status === "running" && service.url)
    ?? services.find((service) => service.url)
    ?? services.find((service) => service.status === "running")
    ?? services[0]
    ?? null;
}

type ExecutionWorkspaceRuntimeProjectionRow = Pick<ExecutionWorkspaceRow, "id" | "mode" | "projectWorkspaceId"> & {
  metadata?: Record<string, unknown> | null;
  workspaceRuntime?: Record<string, unknown> | null;
};

function resolveExecutionRowWorkspaceRuntime(
  row: ExecutionWorkspaceRuntimeProjectionRow,
): Record<string, unknown> | null {
  if ("workspaceRuntime" in row && row.workspaceRuntime !== undefined) {
    return cloneRecord(row.workspaceRuntime);
  }
  return readExecutionWorkspaceConfig((row.metadata as Record<string, unknown> | null) ?? null)?.workspaceRuntime ?? null;
}

function usesInheritedProjectRuntimeServices(row: ExecutionWorkspaceRuntimeProjectionRow) {
  if (row.mode !== "shared_workspace" || !row.projectWorkspaceId) return false;
  return !resolveExecutionRowWorkspaceRuntime(row);
}

function noActiveRuntimeServicesForWorkspaceCondition(row: ExecutionWorkspaceRow) {
  const inheritedProjectWorkspaceId = usesInheritedProjectRuntimeServices(row) ? row.projectWorkspaceId : null;
  const activeServiceConditions = inheritedProjectWorkspaceId
    ? and(
        eq(workspaceRuntimeServices.companyId, row.companyId),
        or(
          and(
            eq(workspaceRuntimeServices.projectWorkspaceId, inheritedProjectWorkspaceId),
            eq(workspaceRuntimeServices.scopeType, "project_workspace"),
          ),
          eq(workspaceRuntimeServices.executionWorkspaceId, row.id),
        ),
        ne(workspaceRuntimeServices.status, "stopped"),
      )
    : and(
        eq(workspaceRuntimeServices.companyId, row.companyId),
        eq(workspaceRuntimeServices.executionWorkspaceId, row.id),
        ne(workspaceRuntimeServices.status, "stopped"),
      );
  return sql`not exists (select 1 from ${workspaceRuntimeServices} where ${activeServiceConditions})`;
}

export function selectEffectiveRuntimeServicesForExecutionWorkspace(
  row: ExecutionWorkspaceRuntimeProjectionRow,
  executionRuntimeServiceRows: WorkspaceRuntimeServiceRow[],
  projectRuntimeServiceRows: WorkspaceRuntimeServiceRow[],
  projectWorkspaceMetadata: Record<string, unknown> | null,
): Array<WorkspaceRuntimeServiceRow & { configIndex?: number | null }> {
  if (!usesInheritedProjectRuntimeServices(row)) {
    const workspaceRuntime = resolveExecutionRowWorkspaceRuntime(row);
    return workspaceRuntime
      ? selectConfiguredRuntimeServiceRows(executionRuntimeServiceRows, workspaceRuntime, {
          fallbackScopeTypes: ["execution_workspace"],
        })
      : executionRuntimeServiceRows;
  }

  const workspaceRuntime = readProjectWorkspaceRuntimeConfig(projectWorkspaceMetadata)?.workspaceRuntime ?? null;
  const effectiveProjectRows = selectConfiguredRuntimeServiceRows(
    projectRuntimeServiceRows,
    workspaceRuntime,
  );
  const executionScopedRows = selectConfiguredRuntimeServiceRows(
    executionRuntimeServiceRows.filter(
      (runtimeService) => runtimeService.scopeType !== "project_workspace",
    ),
    workspaceRuntime,
  );
  return [...effectiveProjectRows, ...executionScopedRows].sort(
    (left, right) =>
      (left.configIndex ?? Number.MAX_SAFE_INTEGER) -
      (right.configIndex ?? Number.MAX_SAFE_INTEGER),
  );
}

async function loadEffectiveRuntimeServicesByExecutionWorkspace(
  db: RuntimeServiceReadDb,
  companyId: string,
  rows: ExecutionWorkspaceRuntimeProjectionRow[],
) {
  if (rows.length === 0) return new Map<string, Array<WorkspaceRuntimeServiceRow & { configIndex?: number | null }>>();
  const inheritedRows = rows.filter((row) => usesInheritedProjectRuntimeServices(row));
  const projectWorkspaceIds = inheritedRows
    .map((row) => row.projectWorkspaceId)
    .filter((value): value is string => Boolean(value));
  const uniqueProjectWorkspaceIds = [...new Set(projectWorkspaceIds)];
  const [executionRuntimeServices, projectRuntimeServices, projectWorkspaceRows] = await Promise.all([
    listCurrentRuntimeServicesForExecutionWorkspaces(
      db,
      companyId,
      rows.map((row) => row.id),
    ),
    uniqueProjectWorkspaceIds.length > 0
      ? listCurrentRuntimeServicesForProjectWorkspaces(
          db,
          companyId,
          uniqueProjectWorkspaceIds,
        )
      : Promise.resolve(new Map<string, WorkspaceRuntimeServiceRow[]>()),
    uniqueProjectWorkspaceIds.length > 0
      ? db
          .select({
            id: projectWorkspaces.id,
            metadata: projectWorkspaces.metadata,
          })
          .from(projectWorkspaces)
          .where(
            and(
              eq(projectWorkspaces.companyId, companyId),
              inArray(projectWorkspaces.id, uniqueProjectWorkspaceIds),
            ),
          )
      : Promise.resolve([]),
  ]);
  const projectWorkspaceMetadataById = new Map(
    projectWorkspaceRows.map((row) => [
      row.id,
      (row.metadata as Record<string, unknown> | null) ?? null,
    ]),
  );

  return new Map(
    rows.map((row) => [
      row.id,
      selectEffectiveRuntimeServicesForExecutionWorkspace(
        row,
        executionRuntimeServices.get(row.id) ?? [],
        row.projectWorkspaceId ? (projectRuntimeServices.get(row.projectWorkspaceId) ?? []) : [],
        row.projectWorkspaceId ? (projectWorkspaceMetadataById.get(row.projectWorkspaceId) ?? null) : null,
      ),
    ] as const),
  );
}

type WorkspaceOverviewPageRow = ExecutionWorkspaceRow & {
  projectName: string | null;
  projectWorkspaceMetadata: Record<string, unknown> | null;
};

type WorkspaceOverviewIssueRow = WorkspaceOverviewLinkedIssue & {
  executionWorkspaceId: string;
};

/**
 * Clears a task's binding to a relative's execution workspace that an older
 * release created, so its next run realizes its own workspace from the project
 * base. The relative and the shared workspace are never changed. Does nothing
 * while another run of the task (other than `runId`) is running or its earlier
 * run still owns workspace finalization or recovery. Runs inside the caller's
 * transaction; returns whether the binding was released.
 */
export async function releaseAncestorWorkspaceBinding(tx: DbTransaction, input: { companyId: string; issueId: string; runId?: string }) {
  const [task] = await tx.select().from(issues).where(and(eq(issues.id, input.issueId), eq(issues.companyId, input.companyId))).for("update");
  if (!task?.executionWorkspaceId || task.workspacePendingSelection) return false;
  if (!await bindsRelativesExecutionWorkspace(tx, { companyId: input.companyId, executionWorkspaceId: task.executionWorkspaceId, task })) {
    return false;
  }
  if (await hasActiveTaskWorkspaceRunHolder(tx, {
    companyId: input.companyId, issueId: input.issueId, executionRunId: task.executionRunId, excludeRunId: input.runId,
  })) return false;
  if (await hasPendingTaskWorkspaceRecovery(tx, { companyId: input.companyId, issueId: input.issueId, excludeRunId: input.runId })) return false;
  const selection = task.workspaceSelection;
  await tx.update(issues).set({
    executionWorkspaceId: null,
    executionWorkspacePreference: null,
    // Without a project workspace the old settings described the relative's
    // task files; the project's defaults apply instead, as for a top-level task.
    executionWorkspaceSettings: task.projectWorkspaceId
      ? buildIndependentTaskWorkspaceSettings(task.executionWorkspaceSettings)
      : null,
    ...(selection?.selection.kind === "existing" ? { workspaceSelection: null } : {}),
    workspaceBindingRevision: task.workspaceBindingRevision + 1,
    updatedAt: new Date(),
  }).where(eq(issues.id, task.id));
  return true;
}

// Compaction trash older than this belongs to no compaction in progress: the
// move and the guard finish in one short transaction.
const WORKSPACE_COMPACTION_TRASH_STALE_MS = 60 * 60 * 1000;
const WORKSPACE_COMPACTION_TRASH_PURGE_INTERVAL_MS = 30 * 60 * 1000;
const TERMINAL_HOLD_RESET_LIMIT = 65_536;

export function executionWorkspaceService(db: Db, opts: ExecutionWorkspaceServiceOptions = {}) {
  const destroyRemoteLease: DestroyRemoteWorkspaceLease = input => opts.destroyRemoteWorkspaceLease
    ? opts.destroyRemoteWorkspaceLease(input)
    : import("./environment-runtime.js").then(({ environmentRuntimeService }) => environmentRuntimeService(db).destroyRemoteWorkspaceLease(input));
  async function inspectWorkspace(workspace: ExecutionWorkspace, recoveryPullRequest?: { number: number; headSha: string }) {
    if (readRemoteWorkspaceAuthority(workspace.metadata)) {
      const state = await inspectRemoteWorkspacePersistence(db, workspace);
      return { statusInspectionSucceeded: state.ready, warnings: state.reason ? [state.reason] : [], git: null };
    }
    if (workspace.providerType !== "plugin") return (opts.inspectGitCloseReadiness ?? inspectGitCloseReadiness)(workspace);
    const [row] = await db.select().from(executionWorkspaces).where(and(eq(executionWorkspaces.id, workspace.id), eq(executionWorkspaces.companyId, workspace.companyId)));
    if (!row) throw notFound("Workspace is unavailable");
    let state;
    try { state = await inspectPluginWorkspace(db, opts.pluginWorkerManager, row, recoveryPullRequest); }
    catch (error) {
      const failure = terminalWorkspaceFailure(error);
      return { statusInspectionSucceeded: false, warnings: [`Workspace storage inspection is unavailable; data was retained. ${failure.message}`], git: null, failure };
    }
    return { statusInspectionSucceeded: true, warnings: [], git: {
      repoRoot: `/workspaces/${workspace.id}`, workspacePath: `/workspaces/${workspace.id}`,
      branchName: state.branchName, baseRef: workspace.baseRef,
      hasDirtyTrackedFiles: state.hasDirtyTrackedFiles || state.hasLocalOnlyData,
      hasUntrackedFiles: state.hasUntrackedFiles, dirtyEntryCount: state.hasDirtyTrackedFiles ? 1 : 0,
      untrackedEntryCount: state.hasUntrackedFiles ? 1 : 0, aheadCount: null, behindCount: null,
      isMergedIntoBase: state.isMergedIntoBase, createdByRuntime: workspace.metadata?.createdByRuntime === true,
      headSha: state.headSha,
    } };
  }
  async function resolveSourceWorkspaceConfiguration(input: {
    companyId: string; issueId?: string | null; assigneeAgentId?: string | null;
    assigneeAdapterOverrides?: unknown; executionWorkspaceSettings?: unknown;
    executionWorkspacePolicy: unknown; typedSelection?: boolean; projectId?: string | null; executionPolicy?: unknown;
    sourceWorkspaceId?: string | null; inheritProviderDefaults?: boolean;
  }, reader: Db | DbTransaction = db) {
    const [task] = input.issueId ? await reader.select().from(issues).where(and(
      eq(issues.id, input.issueId), eq(issues.companyId, input.companyId),
    )) : [];
    const assigneeAgentId = task ? task.assigneeAgentId : input.assigneeAgentId;
    const [agent] = assigneeAgentId ? await reader.select({ adapterConfig: agents.adapterConfig, permissions: agents.permissions }).from(agents)
      .where(and(eq(agents.id, assigneeAgentId), eq(agents.companyId, input.companyId))) : [];
    const overrides = assigneeAgentId ? parseIssueAssigneeAdapterOverrides(task ? task.assigneeAdapterOverrides : input.assigneeAdapterOverrides) : null;
    const experimental = await instanceSettingsService(db).getExperimental();
    const sourceId = input.sourceWorkspaceId ?? task?.projectWorkspaceId;
    const sourceProjectId = input.projectId ?? task?.projectId;
    const [source] = sourceId || sourceProjectId ? await reader.select({ repoUrl: projectWorkspaces.repoUrl }).from(projectWorkspaces).where(and(
      eq(projectWorkspaces.companyId, input.companyId),
      sourceId ? eq(projectWorkspaces.id, sourceId) : eq(projectWorkspaces.projectId, sourceProjectId!),
    )).orderBy(desc(projectWorkspaces.isPrimary), asc(projectWorkspaces.createdAt), asc(projectWorkspaces.id)).limit(1) : [];
    const effectivePolicy = input.inheritProviderDefaults === false
      ? parseProjectExecutionWorkspacePolicy(input.executionWorkspacePolicy)
      : await effectiveProjectWorkspacePolicy(reader, input.companyId, input.executionWorkspacePolicy, Boolean(source?.repoUrl));
    const projectPolicy = applyDefaultIsolatedExecutionWorkspacePolicy({
      projectPolicy: gateProjectExecutionWorkspacePolicy(effectivePolicy, experimental.enableIsolatedWorkspaces || Boolean(effectivePolicy?.storageProviderPluginId)),
      defaultIsolatedWorkspacesEnabled: experimental.enableIsolatedWorkspaces && experimental.enableIsolatedWorkspacesByDefault,
      hasProjectWorkspace: true,
    });
    const settingsEnabled = experimental.enableIsolatedWorkspaces || Boolean(effectivePolicy?.storageProviderPluginId) || input.typedSelection || task?.workspaceSelection || task?.executionWorkspaceId;
    const issueSettings = settingsEnabled ? parseIssueExecutionWorkspaceSettings(input.executionWorkspaceSettings) : null;
    const projectId = task ? task.projectId : input.projectId;
    const [organization] = projectId ? await reader.select({ companyId: projects.companyId, executionWorkspacePolicy: projects.executionWorkspacePolicy })
      .from(projects).where(and(eq(projects.id, projectId), eq(projects.companyId, input.companyId))) : [];
    const trust = resolveCoreTrustPreset({ companyId: input.companyId, agent,
      project: organization, workspaceSourceProject: { companyId: input.companyId, executionWorkspacePolicy: input.executionWorkspacePolicy },
      issue: { companyId: input.companyId, executionPolicy: task ? task.executionPolicy : input.executionPolicy } });
    if (trust.kind === "denied") throw forbidden(trust.detail, { code: trust.reason });
    const resolvedMode = resolveExecutionWorkspaceMode({ projectPolicy, issueSettings, legacyUseProjectWorkspace: overrides?.useProjectWorkspace ?? null });
    const mode = trust.kind === "low_trust_review" && resolvedMode === "shared_workspace" ? "isolated_workspace" : resolvedMode;
    const config = buildExecutionWorkspaceAdapterConfig({ agentConfig: parseObject(agent?.adapterConfig), projectPolicy, issueSettings, mode,
      legacyUseProjectWorkspace: overrides?.useProjectWorkspace ?? null, adapterConfigOverrides: overrides?.adapterConfig });
    return { strategy: resolveEffectiveWorkspaceStrategyType(mode, config), config };
  }

  async function resolveSourceWorkspaceStrategy(input: Parameters<typeof resolveSourceWorkspaceConfiguration>[0], reader: Db | DbTransaction = db) {
    return (await resolveSourceWorkspaceConfiguration(input, reader)).strategy;
  }

  async function validateSelection(input: { taskCreation?: TaskWorkspaceCreationTrustContext; companyId: string; actor: AuthorizationActor; selection: TaskWorkspaceSelection; issueId?: string | null; parentIssueId?: string | null; assigneeAgentId?: string | null; assigneeUserId?: string | null; assigneeAdapterOverrides?: unknown; projectId?: string | null; executionPolicy?: unknown; preserveImplicitDefaultSettings?: boolean }, reader: Db | DbTransaction = db, storedForRun = false) {
    const selection = taskWorkspaceSelectionSchema.parse(input.selection);
    if (selection.kind === "existing") {
      const [workspace] = await reader.select().from(executionWorkspaces).where(and(
        eq(executionWorkspaces.id, selection.workspaceId), eq(executionWorkspaces.companyId, input.companyId),
        taskWorkspaceSelectableCondition(),
        storedForRun ? undefined : await executionWorkspaceReadSqlCondition(reader, input.actor),
      ));
      if (!workspace) throw notFound("Workspace is unavailable or inaccessible");
      if (!storedForRun) {
        await assertExecutionWorkspaceRecordAccess(reader, input.actor, input.companyId, workspace.id);
      }
      await assertSelectedWorkspaceTrust(reader, {
        companyId: input.companyId, sourceProjectId: workspace.projectId, sourceWorkspaceId: workspace.id,
        actor: input.actor, issueId: input.issueId, assigneeAgentId: input.assigneeAgentId, taskCreation: input.taskCreation,
      });
      return { executionWorkspaceId: workspace.id, projectWorkspaceId: workspace.projectWorkspaceId,
        executionWorkspacePreference: "reuse_existing", executionWorkspaceSettings: { mode: workspace.mode } };
    }
    if (selection.kind === "configured_source") {
      const [source] = await reader.select({ id: projectWorkspaces.id, projectId: projectWorkspaces.projectId, executionWorkspacePolicy: projects.executionWorkspacePolicy }).from(projectWorkspaces)
        .innerJoin(projects, eq(projects.id, projectWorkspaces.projectId)).where(and(
          eq(projectWorkspaces.id, selection.projectWorkspaceId), eq(projectWorkspaces.companyId, input.companyId),
          await projectReadSqlCondition(reader, input.actor),
        ));
      if (!source) throw notFound("Workspace source is unavailable or inaccessible");
      const mode = selection.mode === "shared" ? "shared_workspace" : "isolated_workspace";
      let executionWorkspaceSettings: Record<string, unknown> = { mode };
      if (input.preserveImplicitDefaultSettings) {
        const [task] = input.issueId ? await reader.select({ settings: issues.executionWorkspaceSettings,
          intent: issues.workspaceSelection }).from(issues).where(and(eq(issues.id, input.issueId),
          eq(issues.companyId, input.companyId), await issueReadSqlCondition(reader, input.actor))) : [];
        if (!task || !["project", "task_default"].includes(task.intent?.source ?? "")
          || !isDeepStrictEqual(task.intent?.selection, selection)) throw conflict("Task workspace default changed");
        executionWorkspaceSettings = { ...parseObject(task.settings), mode };
      }
      await resolveSourceWorkspaceStrategy({ ...input, typedSelection: true,
        executionWorkspaceSettings, executionWorkspacePolicy: source.executionWorkspacePolicy, sourceWorkspaceId: source.id }, reader);
      await assertTaskWorkspaceSourceProjectAccess(reader, input.actor, input.companyId, source.projectId);
      return { executionWorkspaceId: null, projectWorkspaceId: source.id, executionWorkspacePreference: null,
        executionWorkspaceSettings };
    }
    return { executionWorkspaceId: null, projectWorkspaceId: null, executionWorkspacePreference: null,
      executionWorkspaceSettings: { mode: "shared_workspace" } };
  }

  async function validateStoredSelectionForRun(input: Parameters<typeof validateSelection>[0], reader: Db | DbTransaction = db) {
    if (!input.issueId) throw forbidden("Persisted workspace selection requires a current task");
    await assertTaskWorkspaceExecutionAccess(reader, input.actor, input.companyId, {
      issueId: input.issueId,
      persistedSelection: input.selection,
    });
    return validateSelection(input, reader, true);
  }

  async function inspectTaskWorkspace(companyId: string, issueId: string, actor: AuthorizationActor) {
    const [task] = await db.select().from(issues).where(and(eq(issues.id, issueId), eq(issues.companyId, companyId), await issueReadSqlCondition(db, actor)));
    if (!task) throw notFound("Task not found");
    return inspectReadAuthorizedTaskWorkspace(task, actor);
  }

  async function inspectReadAuthorizedTaskWorkspace(task: typeof issues.$inferSelect, actor: AuthorizationActor) {
    const companyId = task.companyId;
    const [workspace] = task.executionWorkspaceId ? await db.select().from(executionWorkspaces)
      .where(and(eq(executionWorkspaces.id, task.executionWorkspaceId), eq(executionWorkspaces.companyId, companyId), await executionWorkspaceReadSqlCondition(db, actor))) : [];
    if (task.executionWorkspaceId && !workspace) throw notFound("Workspace is unavailable or inaccessible");
    if (workspace) await assertExecutionWorkspaceRecordAccess(db, actor, companyId, workspace.id);
    return { issueId: task.id, bindingRevision: task.workspaceBindingRevision, selection: task.workspaceSelection,
      pendingSelection: task.workspacePendingSelection, workspace: workspace ? toExecutionWorkspace(workspace) : null };
  }

  async function selectTaskWorkspace(input: { companyId: string; issueId: string; actor: AuthorizationActor;
    selection: TaskWorkspaceSelection; expectedBindingRevision: number; requestKey: string; source?: "recovery" }) {
    if (input.source === "recovery" && input.actor.type !== "board") throw forbidden("Workspace recovery requires a user");
    return db.transaction(async tx => {
      const [task] = await tx.select().from(issues).where(and(eq(issues.id, input.issueId), eq(issues.companyId, input.companyId),
        await issueReadSqlCondition(tx, input.actor))).for("update");
      if (!task) throw notFound("Task not found");
      const decision = await authorizationService(tx).decide({ actor: input.actor, action: "issue:mutate", resource: {
        type: "issue", companyId: task.companyId, issueId: task.id,
        status: task.status, assigneeAgentId: task.assigneeAgentId, assigneeUserId: task.assigneeUserId,
      } });
      if (!decision.allowed) throw forbidden("Task workspace modification is not allowed");
      if (task.workspaceSelection?.request?.key === input.requestKey) {
        if (task.workspaceSelection.request.expectedBindingRevision !== input.expectedBindingRevision ||
            JSON.stringify(taskWorkspaceSelectionSchema.parse(task.workspaceSelection.selection)) !== JSON.stringify(taskWorkspaceSelectionSchema.parse(input.selection))) {
          throw conflict("Workspace selection request key was already used for different intent");
        }
        return { kind: "applied" as const, bindingRevision: task.workspaceBindingRevision };
      }
      if (task.workspacePendingSelection?.requestKey === input.requestKey) {
        if ((task.workspacePendingSelection.intent.request?.expectedBindingRevision ?? task.workspacePendingSelection.expectedBindingRevision) !== input.expectedBindingRevision ||
            JSON.stringify(taskWorkspaceSelectionSchema.parse(task.workspacePendingSelection.intent.selection)) !== JSON.stringify(taskWorkspaceSelectionSchema.parse(input.selection))) {
          throw conflict("Workspace selection request key was already used for different intent");
        }
        return { kind: "scheduled" as const, applies: "next_normal_admission" as const, bindingRevision: task.workspaceBindingRevision };
      }
      if (task.workspaceBindingRevision !== input.expectedBindingRevision) throw conflict("Task workspace binding changed; inspect it before selecting again");
      await validateSelection(input, tx);
      const intent: TaskWorkspaceIntent = { version: 1, request: { key: input.requestKey, expectedBindingRevision: input.expectedBindingRevision }, selection: input.selection, source: input.source ?? "explicit" };
      const nextRevision = task.workspaceBindingRevision + 1;
      await tx.update(issues).set({ workspaceBindingRevision: nextRevision,
        workspacePendingSelection: { version: 1, requestKey: input.requestKey,
          expectedBindingRevision: nextRevision, intent }, updatedAt: new Date() }).where(eq(issues.id, task.id));
      return { kind: "scheduled" as const, applies: "next_normal_admission" as const, bindingRevision: nextRevision };
    });
  }

  async function applyPendingTaskWorkspaceSelection(input: { companyId: string; issueId: string; runId: string; actor: AuthorizationActor }) {
    return db.transaction(async tx => {
      const [task] = await tx.select().from(issues).where(and(eq(issues.id, input.issueId), eq(issues.companyId, input.companyId))).for("update");
      if (!task?.workspacePendingSelection) return false;
      const pending = task.workspacePendingSelection;
      if (pending.expectedBindingRevision !== task.workspaceBindingRevision) throw conflict("Pending workspace selection is stale");
      const recovery = await inspectPendingTaskWorkspaceSelectionHold(
        tx,
        { companyId: input.companyId, issueId: input.issueId, excludeRunId: input.runId },
      );
      if (recovery.blocked) {
        const message = recovery.reason === "running_holder"
          ? "Previous task run must finish persistence before changing its workspace"
          : "Previous task run still owns workspace recovery; finish recovery before changing its workspace";
        throw new PendingTaskWorkspaceRecoveryHoldError(message, {
          reason: recovery.reason,
          settling: recovery.settling,
        });
      }
      const patch = await validateStoredSelectionForRun({ ...input, selection: pending.intent.selection }, tx);
      let assigneeAdapterOverrides = task.assigneeAdapterOverrides;
      if (pending.intent.source === "recovery") {
        patch.executionWorkspaceSettings = { ...parseObject(task.executionWorkspaceSettings), ...patch.executionWorkspaceSettings };
        const [source] = await tx.select({ policy: projects.executionWorkspacePolicy }).from(projectWorkspaces)
          .innerJoin(projects, eq(projects.id, projectWorkspaces.projectId)).where(and(
            eq(projectWorkspaces.companyId, input.companyId), eq(projectWorkspaces.id, patch.projectWorkspaceId!),
          ));
        const { strategy, config } = await resolveSourceWorkspaceConfiguration({ ...input, typedSelection: true,
          executionWorkspacePolicy: source?.policy, executionWorkspaceSettings: patch.executionWorkspaceSettings, sourceWorkspaceId: patch.projectWorkspaceId }, tx);
        if (strategy === "git_worktree") {
          const workspaceStrategy = { ...parseObject(config.workspaceStrategy), type: "git_worktree",
            existingBranch: null, branchTemplate: "retry-{{issue.id}}" };
          patch.executionWorkspaceSettings = { ...patch.executionWorkspaceSettings, workspaceStrategy };
          const adapterConfig = parseObject(assigneeAdapterOverrides?.adapterConfig);
          if (adapterConfig.workspaceStrategy) {
            assigneeAdapterOverrides = { ...assigneeAdapterOverrides, adapterConfig: { ...adapterConfig,
              workspaceStrategy } };
          }
        }
      }
      const now = new Date();
      if (recovery.retireableBootstrapRunIds.length > 0) {
        await tx.update(nativeRunFinalizations).set({
          phase: "terminal_failure",
          nextAttemptAt: null,
          leaseExpiresAt: null,
          controlDeadlineAt: null,
          recoveryState: "blocked",
          updatedAt: now,
        }).where(and(
          eq(nativeRunFinalizations.companyId, input.companyId),
          eq(nativeRunFinalizations.issueId, input.issueId),
          inArray(nativeRunFinalizations.runId, recovery.retireableBootstrapRunIds),
          eq(nativeRunFinalizations.phase, "retryable_failure"),
          isNull(nativeRunFinalizations.leaseOwner),
        ));
        await tx.update(heartbeatRuns).set({
          nativePhase: "terminal_failure",
          nativePhaseUpdatedAt: now,
          updatedAt: now,
        }).where(and(
          eq(heartbeatRuns.companyId, input.companyId),
          inArray(heartbeatRuns.id, recovery.retireableBootstrapRunIds),
          eq(heartbeatRuns.status, "failed"),
        ));
      }
      await tx.update(issues).set({ ...patch, assigneeAdapterOverrides, workspaceSelection: pending.intent, workspacePendingSelection: null,
        workspaceBindingRevision: task.workspaceBindingRevision + 1, updatedAt: now }).where(eq(issues.id, task.id));
      return true;
    });
  }

  /**
   * Releases a subtask from a workspace it shares with an ancestor (the shape
   * older releases created by default) so this admission realizes the
   * subtask's own workspace from the project base. The task that created the
   * workspace keeps it and its files; a relative bound to it (an ancestor that
   * selected a descendant's workspace included) is the one released. While an earlier run of this subtask is still
   * running, finalizing, or under recovery, the binding is kept so that writer
   * can save its files first; a later admission releases it. Never throws for
   * that wait: the run proceeds on its current binding and nobody is asked to act.
   */
  async function releaseAncestorWorkspaceBindingAtAdmission(input: { companyId: string; issueId: string; runId: string }) {
    // Cheap unlocked pre-check: a task bound to a workspace it created keeps it.
    // When a relative selected that workspace, the relative is the one that moves.
    const [candidate] = await db.select({ sourceIssueId: executionWorkspaces.sourceIssueId })
      .from(issues).innerJoin(executionWorkspaces, eq(executionWorkspaces.id, issues.executionWorkspaceId))
      .where(and(eq(issues.id, input.issueId), eq(issues.companyId, input.companyId))).limit(1);
    if (!candidate || candidate.sourceIssueId === input.issueId) return false;
    return db.transaction(tx => releaseAncestorWorkspaceBinding(tx, input));
  }

  async function reconcileProjectWorkspaceForProjectMove(input: {
    companyId: string;
    task: typeof issues.$inferSelect;
    nextProjectId: string | null;
    assigneeAgentId?: string | null;
    assigneeAdapterOverrides?: unknown;
    executionPolicy?: unknown;
    isolatedWorkspacesEnabled: boolean;
  }, tx: DbTransaction) {
    const stale = await isProjectDerivedWorkspaceBindingStale(tx, {
      companyId: input.companyId,
      task: { ...input.task, projectId: input.nextProjectId },
      previousProjectId: input.task.projectId,
    });
    if (!stale) return {};
    const holder = await hasActiveTaskWorkspaceRunHolder(tx, {
      companyId: input.companyId, issueId: input.task.id, executionRunId: input.task.executionRunId,
    });
    if (holder || await hasPendingTaskWorkspaceRecovery(tx, { companyId: input.companyId, issueId: input.task.id })) return {};
    const initializingSource =
      input.task.projectWorkspaceId == null && input.task.workspaceSelection == null;
    const derived = await deriveProjectDefaultWorkspaceBinding(tx, {
      companyId: input.companyId,
      projectId: input.nextProjectId,
      assigneeAgentId: input.assigneeAgentId,
      assigneeAdapterOverrides: input.assigneeAdapterOverrides,
      executionPolicy: input.executionPolicy,
      isolatedWorkspacesEnabled: input.isolatedWorkspacesEnabled,
      ...(initializingSource && input.task.executionWorkspaceSettings != null
        ? { existingExecutionWorkspaceSettings: input.task.executionWorkspaceSettings }
        : {}),
      allowTrustDenial: true,
      resolveSourceWorkspaceStrategy,
    });
    return {
      ...derived,
      workspaceBindingRevision: input.task.workspaceBindingRevision + 1,
    };
  }

  async function reconcileProjectWorkspacesForProjectMoveBatch(
    input: {
      companyId: string;
      tasks: ReadonlyArray<typeof issues.$inferSelect>;
      nextProjectId: string;
      nextProjectExecutionWorkspacePolicy: unknown;
      isolatedWorkspacesEnabled: boolean;
      enableIsolatedWorkspacesByDefault: boolean;
    },
    tx: DbTransaction,
  ): Promise<
    Map<
      string,
      {
        projectWorkspaceId: string | null;
        workspaceSelection: TaskWorkspaceIntent | null;
        executionWorkspaceSettings: Record<string, unknown> | null;
        workspaceBindingRevision: number;
      }
    >
  > {
    const updates = new Map<
      string,
      {
        projectWorkspaceId: string | null;
        workspaceSelection: TaskWorkspaceIntent | null;
        executionWorkspaceSettings: Record<string, unknown> | null;
        workspaceBindingRevision: number;
      }
    >();
    if (input.tasks.length === 0) return updates;

    const selectedProjectWorkspaceIds = [...new Set(
      input.tasks
        .map((task) =>
          task.executionWorkspaceId == null &&
          task.workspacePendingSelection == null &&
          task.workspaceSelection?.source === "project" &&
          task.workspaceSelection.selection.kind === "configured_source"
            ? task.workspaceSelection.selection.projectWorkspaceId
            : null,
        )
        .filter((id): id is string => Boolean(id)),
    )];

    const [nextDefaultWorkspaceId, selectedSourceRows] = await Promise.all([
      resolveConfiguredProjectDefaultWorkspaceId(tx, {
        companyId: input.companyId,
        projectId: input.nextProjectId,
      }),
      selectedProjectWorkspaceIds.length > 0
        ? tx
            .select({ id: projectWorkspaces.id, projectId: projectWorkspaces.projectId })
            .from(projectWorkspaces)
            .where(
              and(
                eq(projectWorkspaces.companyId, input.companyId),
                inUuidArray(projectWorkspaces.id, selectedProjectWorkspaceIds),
              ),
            )
        : Promise.resolve([] as Array<{ id: string; projectId: string }>),
    ]);

    const sourceProjectByWorkspaceId = new Map(
      selectedSourceRows.map((row) => [row.id, row.projectId]),
    );

    const staleTasks = input.tasks.filter((task) => {
      if (task.executionWorkspaceId != null || task.workspacePendingSelection != null) {
        return false;
      }
      const intent = task.workspaceSelection;
      if (intent != null) {
        if (intent.source !== "project" || intent.selection.kind !== "configured_source") {
          return false;
        }
        return (sourceProjectByWorkspaceId.get(intent.selection.projectWorkspaceId) ?? null) !== input.nextProjectId;
      }
      if (!task.projectWorkspaceId) {
        const mode =
          typeof task.executionWorkspaceSettings === "object" &&
          task.executionWorkspaceSettings !== null &&
          !Array.isArray(task.executionWorkspaceSettings)
            ? (task.executionWorkspaceSettings as { mode?: unknown }).mode
            : null;
        if (mode === "agent_default") return false;
        return nextDefaultWorkspaceId !== null;
      }
      return false;
    });

    if (staleTasks.length === 0) return updates;

    const staleIssueIds = staleTasks.map((task) => task.id);
    const executionRunIds = [...new Set(
      staleTasks
        .map((task) => task.executionRunId)
        .filter((id): id is string => Boolean(id)),
    )];
    const assigneeAgentIds = [...new Set(
      staleTasks
        .map((task) => task.assigneeAgentId)
        .filter((id): id is string => Boolean(id)),
    )];

    const [activeRunRows, recoveryHeldIssueIds, defaultSourceRow, assigneeAgentRows] = await Promise.all([
      tx
        .select({
          id: heartbeatRuns.id,
          issueId: heartbeatRuns.issueId,
          nativeIssueId: heartbeatRuns.nativeIssueId,
          contextIssueId: sql<string | null>`coalesce(${heartbeatRuns.contextSnapshot}->>'issueId', ${heartbeatRuns.contextSnapshot}->>'taskId')`,
        })
        .from(heartbeatRuns)
        .where(
          and(
            eq(heartbeatRuns.companyId, input.companyId),
            inArray(heartbeatRuns.status, ["queued", "running"]),
            or(
              inUuidArray(heartbeatRuns.issueId, staleIssueIds),
              inUuidArray(heartbeatRuns.nativeIssueId, staleIssueIds),
              sql`coalesce(${heartbeatRuns.contextSnapshot}->>'issueId', ${heartbeatRuns.contextSnapshot}->>'taskId') = ANY(${sql.param(staleIssueIds)}::text[])`,
              ...(executionRunIds.length > 0 ? [inUuidArray(heartbeatRuns.id, executionRunIds)] : []),
            ),
          ),
        ),
      listIssuesWithPendingTaskWorkspaceRecovery(tx, {
        companyId: input.companyId,
        issueIds: staleIssueIds,
      }),
      nextDefaultWorkspaceId && input.isolatedWorkspacesEnabled
        ? tx
            .select({ repoUrl: projectWorkspaces.repoUrl })
            .from(projectWorkspaces)
            .where(
              and(
                eq(projectWorkspaces.companyId, input.companyId),
                eq(projectWorkspaces.id, nextDefaultWorkspaceId),
              ),
            )
            .limit(1)
            .then((rows) => rows[0] ?? null)
        : Promise.resolve(null),
      nextDefaultWorkspaceId && input.isolatedWorkspacesEnabled && assigneeAgentIds.length > 0
        ? tx
            .select({
              id: agents.id,
              adapterConfig: agents.adapterConfig,
              permissions: agents.permissions,
            })
            .from(agents)
            .where(
              and(
                eq(agents.companyId, input.companyId),
                inUuidArray(agents.id, assigneeAgentIds),
              ),
            )
        : Promise.resolve([] as Array<{ id: string; adapterConfig: unknown; permissions: unknown }>),
    ]);

    const heldIssueIds = new Set<string>(recoveryHeldIssueIds);
    const activeRunIdSet = new Set(activeRunRows.map((row) => row.id));
    for (const row of activeRunRows) {
      if (row.issueId) heldIssueIds.add(row.issueId);
      if (row.nativeIssueId) heldIssueIds.add(row.nativeIssueId);
      if (row.contextIssueId) heldIssueIds.add(row.contextIssueId);
    }
    for (const task of staleTasks) {
      if (task.executionRunId && activeRunIdSet.has(task.executionRunId)) {
        heldIssueIds.add(task.id);
      }
    }

    const parsedProjectPolicy = parseProjectExecutionWorkspacePolicy(
      input.nextProjectExecutionWorkspacePolicy,
    );
    const defaultSettings = defaultIssueExecutionWorkspaceSettingsForProject(
      gateProjectExecutionWorkspacePolicy(parsedProjectPolicy, input.isolatedWorkspacesEnabled),
    ) as Record<string, unknown> | null;

    const effectivePolicy =
      nextDefaultWorkspaceId && input.isolatedWorkspacesEnabled
        ? await effectiveProjectWorkspacePolicy(
            tx,
            input.companyId,
            input.nextProjectExecutionWorkspacePolicy,
            Boolean(defaultSourceRow?.repoUrl),
          )
        : null;
    const effectiveGatedPolicy = effectivePolicy
      ? applyDefaultIsolatedExecutionWorkspacePolicy({
          projectPolicy: gateProjectExecutionWorkspacePolicy(
            effectivePolicy,
            input.isolatedWorkspacesEnabled || Boolean(effectivePolicy?.storageProviderPluginId),
          ),
          defaultIsolatedWorkspacesEnabled:
            input.isolatedWorkspacesEnabled && input.enableIsolatedWorkspacesByDefault,
          hasProjectWorkspace: true,
        })
      : null;
    const agentsById = new Map(assigneeAgentRows.map((row) => [row.id, row]));

    for (const task of staleTasks) {
      if (heldIssueIds.has(task.id)) continue;
      const initializingSource = task.projectWorkspaceId == null && task.workspaceSelection == null;
      const executionWorkspaceSettings =
        initializingSource && task.executionWorkspaceSettings != null
          ? (task.executionWorkspaceSettings as Record<string, unknown>)
          : defaultSettings;

      let workspaceSelection: TaskWorkspaceIntent | null = null;
      if (nextDefaultWorkspaceId && input.isolatedWorkspacesEnabled && effectiveGatedPolicy) {
        const agent = task.assigneeAgentId ? agentsById.get(task.assigneeAgentId) : undefined;
        const overrides = task.assigneeAgentId
          ? parseIssueAssigneeAdapterOverrides(task.assigneeAdapterOverrides)
          : null;
        const trust = resolveCoreTrustPreset({
          companyId: input.companyId,
          agent,
          project: {
            companyId: input.companyId,
            executionWorkspacePolicy: input.nextProjectExecutionWorkspacePolicy,
          },
          workspaceSourceProject: {
            companyId: input.companyId,
            executionWorkspacePolicy: input.nextProjectExecutionWorkspacePolicy,
          },
          issue: { companyId: input.companyId, executionPolicy: task.executionPolicy },
        });
        if (trust.kind !== "denied") {
          const issueSettings = parseIssueExecutionWorkspaceSettings(executionWorkspaceSettings);
          const resolvedMode = resolveExecutionWorkspaceMode({
            projectPolicy: effectiveGatedPolicy,
            issueSettings,
            legacyUseProjectWorkspace: overrides?.useProjectWorkspace ?? null,
          });
          const mode =
            trust.kind === "low_trust_review" && resolvedMode === "shared_workspace"
              ? "isolated_workspace"
              : resolvedMode;
          const config = buildExecutionWorkspaceAdapterConfig({
            agentConfig: parseObject(agent?.adapterConfig),
            projectPolicy: effectiveGatedPolicy,
            issueSettings,
            mode,
            legacyUseProjectWorkspace: overrides?.useProjectWorkspace ?? null,
            adapterConfigOverrides: overrides?.adapterConfig,
          });
          if (resolveEffectiveWorkspaceStrategyType(mode, config) === "git_worktree") {
            workspaceSelection = {
              version: 1,
              source: "project",
              selection: {
                kind: "configured_source",
                projectWorkspaceId: nextDefaultWorkspaceId,
                mode: "managed_isolated",
              },
            };
          }
        }
      }

      updates.set(task.id, {
        projectWorkspaceId: nextDefaultWorkspaceId,
        workspaceSelection,
        executionWorkspaceSettings,
        workspaceBindingRevision: task.workspaceBindingRevision + 1,
      });
    }

    return updates;
  }

  async function reconcileStaleProjectWorkspaceAtAdmission(input: { companyId: string; issueId: string; runId: string }) {
    const [candidate] = await db.select({
      projectId: issues.projectId,
      executionWorkspaceId: issues.executionWorkspaceId,
      projectWorkspaceId: issues.projectWorkspaceId,
      workspaceSelection: issues.workspaceSelection,
      workspacePendingSelection: issues.workspacePendingSelection,
    }).from(issues).where(and(eq(issues.id, input.issueId), eq(issues.companyId, input.companyId))).limit(1);
    const needsReconciliation = async (task: typeof candidate, reader: Db | DbTransaction) => {
      if (task.executionWorkspaceId != null || task.workspacePendingSelection != null) return false;
      if (task.projectId && task.projectWorkspaceId == null && task.workspaceSelection == null) return true;
      return task.workspaceSelection?.source === "project"
        && task.workspaceSelection.selection.kind === "configured_source"
        && await isProjectDerivedWorkspaceBindingStale(reader, { companyId: input.companyId, task });
    };
    if (!candidate || !await needsReconciliation(candidate, db)) return false;
    const experimental = await instanceSettingsService(db).getExperimental();
    return db.transaction(async tx => {
      const [task] = await measureRunPhase("workspace.row_lock", () => tx.select().from(issues).where(and(
        eq(issues.id, input.issueId), eq(issues.companyId, input.companyId),
      )).for("update"));
      if (!task || !await needsReconciliation(task, tx)) return false;
      const holder = await hasActiveTaskWorkspaceRunHolder(tx, {
        companyId: input.companyId, issueId: input.issueId, executionRunId: task.executionRunId, excludeRunId: input.runId,
      });
      if (holder || await hasPendingTaskWorkspaceRecovery(tx, { companyId: input.companyId, issueId: input.issueId, excludeRunId: input.runId })) return false;
      const initializingSource = task.projectWorkspaceId == null && task.workspaceSelection == null;
      const derived = await deriveProjectDefaultWorkspaceBinding(tx, {
        companyId: input.companyId,
        projectId: task.projectId,
        assigneeAgentId: task.assigneeAgentId,
        assigneeAdapterOverrides: task.assigneeAdapterOverrides,
        executionPolicy: task.executionPolicy,
        isolatedWorkspacesEnabled: experimental.enableIsolatedWorkspaces,
        ...(initializingSource ? { existingExecutionWorkspaceSettings: task.executionWorkspaceSettings } : {}),
        allowTrustDenial: true,
        resolveSourceWorkspaceStrategy,
      });
      if (initializingSource && !derived.projectWorkspaceId) return false;
      await tx.update(issues).set({
        ...derived,
        workspaceBindingRevision: task.workspaceBindingRevision + 1,
        updatedAt: new Date(),
      }).where(eq(issues.id, task.id));
      return true;
    });
  }

  async function bindTaskWorkspace(companyId: string, issueId: string, workspaceId: string,
    patch: TaskWorkspaceBindingPatch = {}, detachedWorkspaceId: string | null = null) {
    return db.transaction(async tx => {
      const [task] = await measureRunPhase("workspace.row_lock", () => tx.select().from(issues).where(and(eq(issues.id, issueId), eq(issues.companyId, companyId))).for("no key update"));
      const [workspace] = await measureRunPhase("workspace.row_lock", () => tx.select().from(executionWorkspaces).where(and(eq(executionWorkspaces.id, workspaceId), eq(executionWorkspaces.companyId, companyId))).for("no key update"));
      if (!task || !workspace) throw notFound("Task workspace unavailable");
      if (detachedWorkspaceId && task.executionWorkspaceId !== workspaceId) {
        if (task.executionWorkspaceId !== detachedWorkspaceId) throw conflict("Task workspace binding changed");
        await notifyTerminalWorkspaceWork(tx, `workspace:${detachedWorkspaceId}`);
        await tx.update(executionWorkspaces).set({ status: "idle", cleanupReason: null, updatedAt: new Date() })
          .where(and(eq(executionWorkspaces.companyId, companyId), eq(executionWorkspaces.id, detachedWorkspaceId),
            eq(executionWorkspaces.status, "active")));
      }
      await tx.update(executionWorkspaces).set({ metadata: { ...workspace.metadata,
        _issuePrivacySources: { ...(workspace.metadata?._issuePrivacySources as Record<string, unknown> ?? {}), [task.id]: true } } }).where(eq(executionWorkspaces.id, workspaceId));
      const nextRevision = task.workspaceBindingRevision + (task.executionWorkspaceId === workspaceId ? 0 : 1);
      const pending = task.workspacePendingSelection;
      const pendingAfterFirstBinding = !task.executionWorkspaceId && pending?.expectedBindingRevision === task.workspaceBindingRevision
        ? { ...pending, expectedBindingRevision: nextRevision }
        : pending;
      const [bound] = await tx.update(issues).set({ ...patch, executionWorkspaceId: workspaceId,
        workspaceBindingRevision: nextRevision, workspacePendingSelection: pendingAfterFirstBinding, updatedAt: new Date() })
        .where(eq(issues.id, issueId)).returning();
      return bound;
    });
  }

  async function assertTaskWorkspaceUpdateAccess(input: {
    task: typeof issues.$inferSelect; actor: AuthorizationActor;
  }, tx: DbTransaction) {
    const { task, actor } = input;
    // A control-plane mutation may target an authorized child task while the
    // caller's JWT remains bound to its parent run. Admission validates run
    // identity separately when that child actually executes.
    const decision = await authorizationService(tx).decide({ actor, action: "issue:mutate", resource: {
      type: "issue", companyId: task.companyId, issueId: task.id, projectId: task.projectId,
      status: task.status, assigneeAgentId: task.assigneeAgentId, assigneeUserId: task.assigneeUserId,
    } });
    if (!decision.allowed) throw forbidden(decision.explanation);
    const [workspace] = task.executionWorkspaceId ? await tx.select({
      id: executionWorkspaces.id, projectId: executionWorkspaces.projectId,
      projectWorkspaceId: executionWorkspaces.projectWorkspaceId,
    }).from(executionWorkspaces).where(and(eq(executionWorkspaces.id, task.executionWorkspaceId),
      eq(executionWorkspaces.companyId, task.companyId))) : [];
    if (task.executionWorkspaceId && !workspace) throw notFound("Task workspace is unavailable");
    await assertTaskWorkspaceSourceProjectAccess(tx, actor, task.companyId, workspace?.projectId ?? null);
    const sourceId = workspace?.projectWorkspaceId ?? task.projectWorkspaceId;
    const [source] = sourceId ? await tx.select({ projectId: projectWorkspaces.projectId })
      .from(projectWorkspaces).where(and(eq(projectWorkspaces.id, sourceId),
        eq(projectWorkspaces.companyId, task.companyId))) : [];
    if (sourceId && !source) throw notFound("Workspace source is unavailable or inaccessible");
    const sourceProjectId = source?.projectId ?? workspace?.projectId;
    if (!sourceProjectId) return;
    await assertTaskWorkspaceSourceProjectAccess(tx, actor, task.companyId, sourceProjectId);
    const [sourceProject] = await tx.select({ executionWorkspacePolicy: projects.executionWorkspacePolicy })
      .from(projects).where(and(eq(projects.id, sourceProjectId), eq(projects.companyId, task.companyId)));
    if (!sourceProject) throw notFound("Workspace source is unavailable or inaccessible");
    await resolveSourceWorkspaceStrategy({ companyId: task.companyId, issueId: task.id,
      executionWorkspaceSettings: task.executionWorkspaceSettings,
      executionWorkspacePolicy: sourceProject.executionWorkspacePolicy, sourceWorkspaceId: sourceId, inheritProviderDefaults: !workspace }, tx);
  }

  async function prepareTaskWorkspaceUpdate(input: {
    companyId: string; issueId: string; patch: TaskWorkspaceBindingPatch;
  }, tx: DbTransaction) {
    const [task] = await measureRunPhase("workspace.row_lock", () => tx.select().from(issues).where(and(
      eq(issues.id, input.issueId), eq(issues.companyId, input.companyId),
    )).for("no key update"));
    if (!task) throw notFound("Task not found");
    const fields = ["executionWorkspaceId", "projectWorkspaceId", "executionWorkspacePreference", "executionWorkspaceSettings"] as const;
    if (!fields.some(field => input.patch[field] !== undefined && !isDeepStrictEqual(input.patch[field], task[field]))) return {};
    if (input.patch.projectWorkspaceId !== undefined && input.patch.projectWorkspaceId !== task.projectWorkspaceId &&
        task.executionWorkspaceId && input.patch.executionWorkspaceId !== null) {
      throw conflict("Task already has bound files; schedule a workspace selection or explicitly clear its binding when changing the source");
    }
    const holder = await hasActiveTaskWorkspaceRunHolder(tx, {
      companyId: input.companyId, issueId: input.issueId, executionRunId: task.executionRunId,
    });
    const unsettled = await hasPendingTaskWorkspaceRecovery(tx, input);
    if (holder || unsettled) throw conflict("Task run still owns its workspace; schedule a workspace selection for the next admission");
    const [selectedWorkspace] = input.patch.executionWorkspaceId
      ? await tx.select({ projectWorkspaceId: executionWorkspaces.projectWorkspaceId }).from(executionWorkspaces).where(and(
        eq(executionWorkspaces.id, input.patch.executionWorkspaceId), eq(executionWorkspaces.companyId, input.companyId),
      )).limit(1)
      : [];
    if (input.patch.executionWorkspaceId && !selectedWorkspace) throw notFound("Execution workspace not found");
    return { workspaceBindingRevision: task.workspaceBindingRevision + 1,
      workspacePendingSelection: null, workspaceSelection: null,
      ...(selectedWorkspace ? { projectWorkspaceId: selectedWorkspace.projectWorkspaceId } : {}) };
  }

  const recoveryActionsSvc = issueRecoveryActionService(db);
  const resolvePullRequestDetails = opts.resolvePullRequestDetails ?? createPullRequestMergeDetailsResolver(db);
  const resolveWorkspaceDelivery = opts.resolveWorkspaceDelivery ?? createGitHubWorkspaceDeliveryResolver(db);
  const now = opts.now ?? (() => new Date());
  // The reaper waits this long after an issue tree becomes terminal before it
  // archives the workspace. A value of 0 disables the cooldown, so the reaper
  // archives a terminal workspace on the same sweep. A negative value also
  // disables the cooldown.
  const workspaceReaperCooldownMs = Math.max(
    0,
    (opts.workspaceReaperCooldownDays ?? 1) * 24 * 60 * 60 * 1000,
  );
  const workspaceCompactionDelayMs = typeof opts.workspaceCompactionDelayMs === "number"
    ? Math.max(0, opts.workspaceCompactionDelayMs)
    : null;
  const pluginWorkspaceIdleExpirationMs = opts.pluginWorkspaceIdleExpirationMs === undefined
    ? DEFAULT_PLUGIN_WORKSPACE_IDLE_EXPIRATION_MS
    : opts.pluginWorkspaceIdleExpirationMs !== null && opts.pluginWorkspaceIdleExpirationMs > 0
      ? opts.pluginWorkspaceIdleExpirationMs
      : null;
  const pluginWorkspaceIdlePrunePerSweep =
    typeof opts.pluginWorkspaceIdlePrunePerSweep === "number"
    && Number.isInteger(opts.pluginWorkspaceIdlePrunePerSweep)
    && opts.pluginWorkspaceIdlePrunePerSweep > 0
      ? opts.pluginWorkspaceIdlePrunePerSweep
      : DEFAULT_PLUGIN_WORKSPACE_IDLE_PRUNE_PER_SWEEP;
  // The latest terminal timestamp each workspace was compacted for. A workspace
  // is compacted once per terminal cycle: a resumed task can regenerate its
  // files, and the next terminal cycle compacts them again. The memo is only a
  // cache; after a restart compaction re-scans, finds nothing, and records it.
  const compactedTerminalAt = new Map<string, number>();
  const compactionTrashPurgedAt = new Map<string, number>();
  // Worktree parent directories whose trash a `compact: false` sweep skipped.
  // The next compacting sweep purges them first, because that sweep may have
  // archived the last workspace in a directory, and no later candidate would
  // reach it.
  const deferredCompactionTrashParents = new Set<string>();
  const pullRequestStateCache = new Map<
    string,
    {
      details: Awaited<ReturnType<PullRequestMergeDetailsResolver>>;
      checkedAtMs: number;
    }
  >();
  const pullRequestStateCacheTtlMs = 5 * 60 * 1000;

  // The terminal-workspace reaper scans the candidate set in fixed-size pages.
  // It keeps this keyset cursor between sweeps so each sweep continues after the
  // previous page. A skipped candidate keeps its updatedAt, so a cursor is
  // required: without it the query re-selects the oldest ineligible rows every
  // sweep and starves eligible rows behind them. The cursor resets to the start
  // when a sweep reaches the end of the candidate set.
  let terminalSweepCursor: { updatedAt: string; id: string } | null = null;
  const terminalInspections = new Map<string, { revision: string; issueIds: Set<string>; nextAt: number; parked?: boolean }>();
  // A `workspace:` or `issue:` hint ends the persisted inspection holds it names
  // that were checked at or before the hint. A sweep visit clears such a hold
  // from the row, so an entry is dropped once a full rotation that started after
  // it completes. A hint without a scope ends every hold.
  const terminalHoldResets = new Map<string, number>();
  let terminalHoldResetAllAt = Number.NEGATIVE_INFINITY;
  let terminalHoldRotationStartedAt: number | null = null;
  const terminalWorkspaceDeadlines = new Map<string, number>();
  const isolatedRehomeDeadlines = new Map<string, number>();
  const isolatedRehomeNotBefore = new Map<string, number>();
  const ISOLATED_REHOME_RETRY_MS = 60 * 60 * 1000;
  const nestedCloneMigrationDeadlines = new Map<string, number>();
  const nestedCloneMigrationNotBefore = new Map<string, number>();
  const nestedCloneMigrationRetryAt = new Map<string, number>();
  const nestedCloneMigrationRotations = new Map<string, NestedCloneMigrationRotation>();
  const ISOLATED_ORPHAN_RETRY_MS = 24 * 60 * 60 * 1000;
  let isolatedOrphanSweepDueAt = 0;
  let isolatedOrphanCursor: string | null = null;
  let isolatedOrphanKept = false;
  const taskDirectoryDeadlines = new Map<string, number>();
  let taskDirectoryWalkDueAt = 0;
  let taskDirectoryWalkCursor: string | null = null;
  let taskDirectoryWalkRetryAt: number | null = null;
  const taskDirectoryFolderDue = new Map<string, number>();
  const taskDirectoryHints = new Set<string>();
  const taskDirectoryRowSkips = new Map<string, { updatedAt: number; retryAt: number | null; issueId: string | null }>();
  const TASK_DIRECTORY_FOLDERS_PER_SWEEP = 8;
  const TASK_DIRECTORY_HINTS_PER_SWEEP = 64;
  const remember = <K, V>(map: Map<K, V>, key: K, value: V) => {
    if (!map.has(key) && map.size >= 4096) map.delete(map.keys().next().value!);
    map.set(key, value);
  };
  const TASK_DIRECTORY_TRACKED_LIMIT = opts.taskDirectoryRetention?.trackedLimit ?? 4096;
  const rememberFolder = (key: string, dueAt: number) => {
    if (!taskDirectoryFolderDue.has(key) && taskDirectoryFolderDue.size >= TASK_DIRECTORY_TRACKED_LIMIT) {
      taskDirectoryWalkDueAt = Math.min(taskDirectoryWalkDueAt, dueAt);
      return;
    }
    taskDirectoryFolderDue.set(key, dueAt);
  };
  async function runTaskDirectoryFolderWork(signal?: AbortSignal) {
    const settings = opts.taskDirectoryRetention!;
    const options = { dryRun: settings.dryRun, now: now(), orphanGraceMs: settings.orphanGraceMs, terminalDelayMs: settings.terminalDelayMs,
      signal, beforeDelete: opts.beforeTerminalWorkspaceCleanup,
      restorePoint: opts.gitRestorePoints ? { storage: opts.gitRestorePoints.storage, keyDurable: opts.gitRestorePoints.keyDurable } : undefined };
    const nowMs = options.now.getTime();
    let results: Awaited<ReturnType<typeof inspectIsolatedTaskDirectoryFolders>> = [];
    try {
      if (taskDirectoryWalkDueAt <= nowMs) {
        const batch = await sweepIsolatedTaskDirectories(db, { ...options, after: taskDirectoryWalkCursor, limit: TASK_DIRECTORY_FOLDERS_PER_SWEEP });
        results = batch.results;
        if (batch.retryAt !== null) taskDirectoryWalkRetryAt = Math.min(taskDirectoryWalkRetryAt ?? Infinity, batch.retryAt);
        taskDirectoryWalkCursor = batch.next;
        if (taskDirectoryWalkCursor) taskDirectoryWalkDueAt = nowMs;
        else {
          taskDirectoryWalkDueAt = taskDirectoryWalkRetryAt ?? Number.POSITIVE_INFINITY;
          taskDirectoryWalkRetryAt = null;
        }
      } else {
        const hints = [...taskDirectoryHints].slice(0, TASK_DIRECTORY_HINTS_PER_SWEEP);
        for (const hint of hints) taskDirectoryHints.delete(hint);
        const hinted = hints.length === 0 ? [] : await taskDirectoryFoldersForHints(db, {
          workspaceIds: hints.filter(hint => hint.startsWith("workspace:")).map(hint => hint.slice("workspace:".length)),
          issueIds: hints.filter(hint => hint.startsWith("issue:")).map(hint => hint.slice("issue:".length)),
        });
        const folders = new Map(hinted.map(folder => [`${folder.companyId}/${folder.issueId}`, folder]));
        for (const [key, dueAt] of taskDirectoryFolderDue) {
          if (dueAt > nowMs) continue;
          const [companyId, issueId] = key.split("/");
          folders.set(key, { companyId: companyId!, issueId: issueId! });
        }
        const batch = [...folders.entries()].slice(0, TASK_DIRECTORY_FOLDERS_PER_SWEEP);
        for (const [key] of batch) taskDirectoryFolderDue.delete(key);
        for (const [key] of [...folders.entries()].slice(TASK_DIRECTORY_FOLDERS_PER_SWEEP)) rememberFolder(key, nowMs);
        results = await inspectIsolatedTaskDirectoryFolders(db, batch.map(([, folder]) => folder), options);
      }
    } catch (error) {
      signal?.throwIfAborted();
      logger.warn({ err: error }, "isolated task directory sweep failed; it retries later");
      taskDirectoryWalkDueAt = Math.min(taskDirectoryWalkDueAt, nowMs + TASK_DIRECTORY_RETRY_MS);
    }
    for (const folder of results) {
      const key = `${folder.companyId}/${folder.issueId}`;
      if (folder.walkRetryAt !== undefined) taskDirectoryWalkDueAt = Math.min(taskDirectoryWalkDueAt, folder.walkRetryAt);
      if (folder.retryAt !== undefined) rememberFolder(key, folder.retryAt);
      else taskDirectoryFolderDue.delete(key);
      logger.info({ event: "execution_workspace.task_directory_cleanup", dryRun: settings.dryRun, ...folder }, "Isolated task directory inspected");
    }
    taskDirectoryDeadlines.clear();
    if (Number.isFinite(taskDirectoryWalkDueAt)) taskDirectoryDeadlines.set("walk", taskDirectoryWalkDueAt);
    if (taskDirectoryHints.size > 0) taskDirectoryDeadlines.set("hints", now().getTime());
    if (taskDirectoryFolderDue.size > 0) taskDirectoryDeadlines.set("folders", Math.min(...taskDirectoryFolderDue.values()));
  }
  let terminalSweepRescanRequested = false;
  // The reaper freezes an upper bound on updatedAt at the start of each
  // rotation. The scan only reads candidates at or below the bound, so a steady
  // stream of newer candidates cannot keep every page full and stop the cursor
  // from ever reaching the end. A frozen set is finite, so the cursor always
  // reaches a short page and resets, and older candidates that became eligible
  // are revisited on the next rotation. The next rotation captures a new bound,
  // so candidates updated after the previous bound enter the scan then.
  let terminalSweepBoundary: Date | null = null;
  // The scheduler starts a sweep on each tick and does not wait for the previous
  // sweep to finish. A sweep that outlasts the tick interval overlaps the next
  // sweep. Both sweeps share the cursor and the boundary above. Interleaved
  // reads and writes can leave a non-null cursor with a null boundary, which
  // removes the upper bound and makes the scan chase newer churn again. This
  // flag lets only one sweep run at a time, so one sweep owns the shared state.
  let terminalSweepInProgress = false;

  async function listWorkspaceIssueTree(workspace: Pick<ExecutionWorkspaceRow, "companyId" | "sourceIssueId">) {
    const sourceIssueId = workspace.sourceIssueId;
    if (!sourceIssueId) return [];
    // A read-only lookup: rebuild it after a transient pooled disconnect.
    return retryIdempotentDatabaseOperation(() => db
      .select({
        id: issues.id,
        status: issues.status,
        completedAt: issues.completedAt,
        cancelledAt: issues.cancelledAt,
        updatedAt: issues.updatedAt,
      })
      .from(issues)
      .where(and(
        eq(issues.companyId, workspace.companyId),
        sql<boolean>`
          ${issues.id} IN (
            WITH RECURSIVE issue_tree(id) AS (
              SELECT ${issues.id}
              FROM ${issues}
              WHERE ${issues.companyId} = ${workspace.companyId}
                AND ${issues.id} = ${sourceIssueId}
              UNION ALL
              SELECT child.id
              FROM ${issues} child
              JOIN issue_tree parent ON child.parent_id = parent.id
              WHERE child.company_id = ${workspace.companyId}
            )
            SELECT id FROM issue_tree
          )
        `,
      )));
  }

  async function listDeliveryPullRequestReferences(
    workspace: ExecutionWorkspaceRow,
  ) {
    const sourceIssueId = workspace.sourceIssueId;
    if (!sourceIssueId) return [];

    // A read-only lookup: rebuild it after a transient pooled disconnect.
    const products = await retryIdempotentDatabaseOperation(() => db
      .select({
        id: issueWorkProducts.id,
        url: issueWorkProducts.url,
        externalId: issueWorkProducts.externalId,
        title: issueWorkProducts.title,
        summary: issueWorkProducts.summary,
        metadata: issueWorkProducts.metadata,
      })
      .from(issueWorkProducts)
      .where(and(
        eq(issueWorkProducts.companyId, workspace.companyId),
        eq(issueWorkProducts.type, "pull_request"),
        eq(issueWorkProducts.issueId, sourceIssueId),
      ))
      .orderBy(desc(issueWorkProducts.updatedAt))
      .limit(100));
    return products.flatMap(product => extractGitHubPullRequestReferences([
      product.url, product.externalId, product.title, product.summary,
      product.metadata ? JSON.stringify(product.metadata) : null,
    ])).filter(reference => pullRequestMatchesWorkspaceRepository(reference, workspace));
  }

  async function cachedDeliveryPullRequestDetails(workspace: ExecutionWorkspaceRow, reference: GitHubPullRequestReference) {
    const key = `${workspace.companyId}:${reference.owner.toLowerCase()}/${reference.repo.toLowerCase()}#${reference.number}`;
    const cached = pullRequestStateCache.get(key);
    if (cached && now().getTime() - cached.checkedAtMs < pullRequestStateCacheTtlMs) return cached.details;
    const details = await resolvePullRequestDetails(workspace.companyId, reference);
    setBoundedPullRequestCacheEntry(pullRequestStateCache, key, { details, checkedAtMs: now().getTime() });
    return details;
  }

  async function workspaceDeliveryCandidate(workspace: ExecutionWorkspaceRow) {
    const binding = readWorkspaceProviderBinding(workspace.metadata);
    if (!binding) return null;
    const source = parseObject(workspace.metadata?.workspaceProviderSource);
    const destinationRef = Object.hasOwn(workspace.metadata ?? {}, "workspaceProviderDestinationRef")
      ? readNullableString(workspace.metadata?.workspaceProviderDestinationRef)
      : readNullableString(workspace.baseRef) ?? readNullableString(source.repoRef) ?? readNullableString(source.defaultRef);
    if (!destinationRef || destinationRef === "HEAD" || !parseGitHubRepository(workspace.repoUrl)) return null;
    const operations = await db.select({ id: workspaceOperations.id, status: workspaceOperations.status, createdAt: workspaceOperations.createdAt,
      finishedAt: workspaceOperations.finishedAt, metadata: workspaceOperations.metadata })
      .from(workspaceOperations).where(and(eq(workspaceOperations.companyId, workspace.companyId),
        eq(workspaceOperations.executionWorkspaceId, workspace.id), eq(workspaceOperations.phase, "workspace_finalize")))
      .orderBy(desc(workspaceOperations.createdAt), desc(workspaceOperations.id)).limit(2);
    const [operation, previous] = operations;
    if (operation && previous && operation.createdAt.getTime() === previous.createdAt.getTime()) return null;
    if (!operation || operation.status !== "succeeded" || !operation.finishedAt) return null;
    const inspection = parseObject(parseObject(operation.metadata?.pluginWorkspace).inspection);
    const headSha = readNullableString(inspection.headSha);
    const inspectedBranchName = readNullableString(inspection.branchName);
    const pinnedBranch = workspace.metadata?.workspaceProviderBranchMode === "existing";
    if (
      !headSha
      || !/^[a-f0-9]{40}$/i.test(headSha)
      || !workspace.branchName
      || !inspectedBranchName
      || (pinnedBranch && inspectedBranchName !== workspace.branchName)
    ) return null;
    return { operationId: operation.id, headSha: headSha.toLowerCase(), branchName: inspectedBranchName, destinationRef,
      projectSource: { projectId: binding.projectId, workspaceId: binding.projectWorkspaceId } };
  }

  async function assessDelivery(
    workspace: ExecutionWorkspaceRow,
    git: ExecutionWorkspaceCloseGitReadiness | null,
    precomputedIssueTree?: Awaited<ReturnType<typeof listWorkspaceIssueTree>>,
    deliveryProof?: Extract<GitHubWorkspaceDeliveryResult, { status: "delivered" }>,
  ) {
    const issueTree = precomputedIssueTree ?? await listWorkspaceIssueTree(workspace);
    const sourceIssue = issueTree.find((issue) => issue.id === workspace.sourceIssueId) ?? null;
    const sourceIssueTerminal = Boolean(sourceIssue && TERMINAL_ISSUE_STATUSES.has(sourceIssue.status));
    const subtreeTerminal = Boolean(sourceIssue && issueTree.every((issue) => TERMINAL_ISSUE_STATUSES.has(issue.status)));
    // The cooldown anchor is the most recent terminal timestamp across the whole
    // issue tree. The reaper compares it against the cooldown window. A null
    // anchor means no issue in the tree is terminal yet, so the cooldown never
    // applies (the terminal-tree gates above already block the archive).
    let cooldownAnchor: Date | null = null;
    for (const issue of issueTree) {
      const terminalAt = issueTerminalTimestamp(issue);
      if (terminalAt && (!cooldownAnchor || terminalAt.getTime() > cooldownAnchor.getTime())) {
        cooldownAnchor = terminalAt;
      }
    }
    let mergedPullRequest = false;
    let pullRequestStateUnknown = false;
    const workspaceHeadSha = workspace.providerType === "plugin" ? git?.headSha ?? null : sourceIssueTerminal && git?.repoRoot && git.workspacePath
      ? await runGit(["rev-parse", "HEAD"], git.workspacePath)
        .then((result) => result.stdout.trim() || null)
        .catch(() => null)
      : null;

    if (deliveryProof) {
      mergedPullRequest = deliveryProof.evidence.kind === "merged_pr" && deliveryProof.headSha === workspaceHeadSha;
    } else if (sourceIssueTerminal) {
      const expectedHeadRef = workspace.providerType === "plugin" && workspace.metadata?.workspaceProviderBranchMode !== "existing"
        ? (git?.branchName ?? workspace.branchName)
        : workspace.branchName;
      for (const reference of await listDeliveryPullRequestReferences(workspace)) {
        const details = await cachedDeliveryPullRequestDetails(workspace, reference);
        if (
          details.state === "merged"
          && details.headRef === expectedHeadRef
          && details.headSha === workspaceHeadSha
          && workspaceHeadSha !== null
        ) {
          mergedPullRequest = true;
          break;
        }
        if (
          details.state === "unknown"
          || (details.state === "merged" && (!details.headRef || !details.headSha || !workspaceHeadSha))
        ) {
          pullRequestStateUnknown = true;
        }
      }
    }

    return {
      deliveryState: deriveExecutionWorkspaceDeliveryState({
        sourceIssueTerminal,
        mergedPullRequest,
        pullRequestStateUnknown,
        isMergedIntoBase: deliveryProof
          ? deliveryProof.evidence.kind === "ancestry" && deliveryProof.headSha === workspaceHeadSha
          : git?.isMergedIntoBase ?? null,
      }),
      sourceIssueTerminal,
      subtreeTerminal,
      cooldownAnchor,
      workspaceDirty: Boolean(git?.hasDirtyTrackedFiles || git?.hasUntrackedFiles),
      workspaceHeadSha,
    };
  }

  async function assertTerminalCleanupGitStateUnchanged(
    workspace: ExecutionWorkspaceRow,
    expectedHeadSha: string | null,
  ) {
    if (workspace.providerType !== "git_worktree") return;
    const workspacePath = readNullableString(workspace.providerRef) ?? readNullableString(workspace.cwd);
    if (!workspacePath || !expectedHeadSha) {
      throw new Error("Refusing terminal workspace cleanup because the expected git HEAD is unknown");
    }

    const [current, currentHeadSha, currentBranchName] = await Promise.all([
      inspectWorkspace(toExecutionWorkspace(workspace)),
      readGitStdout(["rev-parse", "HEAD"], workspacePath).catch(() => null),
      readGitStdout(["symbolic-ref", "--quiet", "--short", "HEAD"], workspacePath).catch(() => null),
    ]);
    if (!current.statusInspectionSucceeded) {
      throw new Error("Refusing terminal workspace cleanup because the git status could not be verified");
    }
    if (
      !current.git?.repoRoot
      || current.git.hasDirtyTrackedFiles
      || current.git.hasUntrackedFiles
      || currentHeadSha !== expectedHeadSha
      || (workspace.branchName && currentBranchName !== workspace.branchName)
    ) {
      throw new Error("Refusing terminal workspace cleanup because the git worktree changed after delivery was verified");
    }
  }

  type IssueTreeRow = Awaited<ReturnType<typeof listWorkspaceIssueTree>>[number];

  async function readPageIssueTrees(workspaces: Array<Pick<ExecutionWorkspaceRow, "id" | "companyId" | "sourceIssueId">>) {
    const trees = new Map<string, IssueTreeRow[]>();
    const roots = workspaces.filter(workspace => workspace.sourceIssueId)
      .map(workspace => ({ companyId: workspace.companyId, issueId: workspace.sourceIssueId! }));
    if (roots.length === 0) return trees;
    const rows = await retryIdempotentDatabaseOperation(() => db
      .select({ id: issues.id, companyId: issues.companyId, parentId: issues.parentId, status: issues.status,
        completedAt: issues.completedAt, cancelledAt: issues.cancelledAt, updatedAt: issues.updatedAt })
      .from(issues)
      .where(sql<boolean>`(${issues.companyId}, ${issues.id}) IN (
        WITH RECURSIVE issue_tree(company_id, id) AS (
          SELECT (root->>'companyId')::uuid, (root->>'issueId')::uuid FROM jsonb_array_elements(${JSON.stringify(roots)}::jsonb) root
          UNION
          SELECT child.company_id, child.id FROM ${issues} child
          JOIN issue_tree parent ON child.parent_id = parent.id AND child.company_id = parent.company_id
        )
        SELECT company_id, id FROM issue_tree
      )`));
    const byId = new Map(rows.map(row => [row.id, row]));
    const children = new Map<string, typeof rows>();
    for (const row of rows) {
      if (!row.parentId) continue;
      const siblings = children.get(row.parentId);
      if (siblings) siblings.push(row); else children.set(row.parentId, [row]);
    }
    for (const workspace of workspaces) {
      const root = workspace.sourceIssueId ? byId.get(workspace.sourceIssueId) : undefined;
      if (!root || root.companyId !== workspace.companyId) { trees.set(workspace.id, []); continue; }
      const tree: IssueTreeRow[] = [];
      const seen = new Set<string>();
      const stack = [root];
      while (stack.length) {
        const row = stack.pop()!;
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        tree.push({ id: row.id, status: row.status, completedAt: row.completedAt, cancelledAt: row.cancelledAt, updatedAt: row.updatedAt });
        for (const child of children.get(row.id) ?? []) if (child.companyId === workspace.companyId) stack.push(child);
      }
      trees.set(workspace.id, tree);
    }
    return trees;
  }

  async function readPageLinkedIssueIds(workspaces: Array<Pick<ExecutionWorkspaceRow, "id" | "companyId">>) {
    const linked = new Map<string, string[]>();
    if (workspaces.length === 0) return linked;
    const rows = await db.select({ id: issues.id, workspaceId: issues.executionWorkspaceId }).from(issues).where(and(
      inArray(issues.companyId, [...new Set(workspaces.map(workspace => workspace.companyId))]),
      inArray(issues.executionWorkspaceId, workspaces.map(workspace => workspace.id))));
    for (const row of rows) {
      if (!row.workspaceId) continue;
      const ids = linked.get(row.workspaceId);
      if (ids) ids.push(row.id);
      else linked.set(row.workspaceId, [row.id]);
    }
    return linked;
  }

  async function readPageActiveRunWorkspaces(workspaces: Array<Pick<ExecutionWorkspaceRow, "id" | "companyId" | "sourceIssueId">>) {
    if (workspaces.length === 0) return new Set<string>();
    const pairs = workspaces.map(workspace => ({ id: workspace.id, companyId: workspace.companyId, sourceIssueId: workspace.sourceIssueId }));
    const rows = await db.execute<{ id: string }>(sql`SELECT workspace.id::text AS id
      FROM jsonb_to_recordset(${JSON.stringify(pairs)}::jsonb) AS workspace(id uuid, "companyId" uuid, "sourceIssueId" uuid)
      WHERE EXISTS (
        SELECT 1 FROM ${issues} linked
        JOIN ${heartbeatRuns} live_run ON live_run.company_id = linked.company_id
          AND live_run.id IN (linked.checkout_run_id, linked.execution_run_id)
          AND live_run.status IN ('queued', 'running')
        WHERE linked.company_id = workspace."companyId"
          AND (linked.execution_workspace_id = workspace.id OR linked.id = workspace."sourceIssueId")
      )`);
    return new Set(rows.map(row => row.id));
  }

  async function workspaceHasActiveRun(workspace: Pick<ExecutionWorkspaceRow, "id" | "companyId" | "sourceIssueId">) {
    const linkedIssues = await db
      .select({
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
      })
      .from(issues)
      .where(and(
        eq(issues.companyId, workspace.companyId),
        or(
          eq(issues.executionWorkspaceId, workspace.id),
          ...(workspace.sourceIssueId ? [eq(issues.id, workspace.sourceIssueId)] : []),
        ),
      ));
    const runIds = [...new Set(linkedIssues.flatMap((issue) => [
      issue.checkoutRunId,
      issue.executionRunId,
    ]).filter((runId): runId is string => Boolean(runId)))];
    if (runIds.length === 0) return false;
    const active = await db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(and(
        eq(heartbeatRuns.companyId, workspace.companyId),
        inArray(heartbeatRuns.id, runIds),
        inArray(heartbeatRuns.status, ["queued", "running"]),
      ))
      .limit(1);
    return active.length > 0;
  }

  async function readPagePluginWorkspaceActiveHolders(
    workspaces: Array<Pick<ExecutionWorkspaceRow, "id" | "companyId" | "sourceIssueId">>,
  ): Promise<Set<string>> {
    if (workspaces.length === 0) return new Set<string>();
    const pairs = workspaces.map((workspace) => ({
      id: workspace.id,
      companyId: workspace.companyId,
      sourceIssueId: workspace.sourceIssueId,
    }));
    const pairsJson = JSON.stringify(pairs);
    const [runRows, leaseRows, operationRows, runtimeServiceRows] = await Promise.all([
      db.execute<{ id: string }>(sql`
        WITH candidate AS (
          SELECT id, "companyId" AS company_id, "sourceIssueId" AS source_issue_id
          FROM jsonb_to_recordset(${pairsJson}::jsonb) AS w(id uuid, "companyId" uuid, "sourceIssueId" uuid)
        )
        SELECT c.id::text AS id
        FROM candidate c
        JOIN ${heartbeatRuns} live_run
          ON live_run.company_id = c.company_id
          AND live_run.status IN ('queued', 'running')
          AND live_run.issue_id = c.source_issue_id
        UNION
        SELECT c.id::text AS id
        FROM candidate c
        JOIN ${heartbeatRuns} live_run
          ON live_run.company_id = c.company_id
          AND live_run.status IN ('queued', 'running')
          AND live_run.native_issue_id = c.source_issue_id
        UNION
        SELECT c.id::text AS id
        FROM candidate c
        JOIN ${issues} linked
          ON linked.company_id = c.company_id
          AND linked.execution_workspace_id = c.id
        JOIN ${heartbeatRuns} live_run
          ON live_run.company_id = c.company_id
          AND live_run.status IN ('queued', 'running')
          AND live_run.issue_id = linked.id
        UNION
        SELECT c.id::text AS id
        FROM candidate c
        JOIN ${issues} linked
          ON linked.company_id = c.company_id
          AND linked.execution_workspace_id = c.id
        JOIN ${heartbeatRuns} live_run
          ON live_run.company_id = c.company_id
          AND live_run.status IN ('queued', 'running')
          AND live_run.native_issue_id = linked.id
        UNION
        SELECT c.id::text AS id
        FROM candidate c
        JOIN ${heartbeatRuns} live_run
          ON live_run.company_id = c.company_id
          AND live_run.status IN ('queued', 'running')
          AND live_run.context_snapshot ? 'executionWorkspaceId'
          AND live_run.context_snapshot ->> 'executionWorkspaceId' = c.id::text
      `),
      db.execute<{ id: string }>(sql`
        SELECT DISTINCT w.id::text AS id
        FROM jsonb_to_recordset(${pairsJson}::jsonb) AS w(id uuid, "companyId" uuid, "sourceIssueId" uuid)
        JOIN ${environmentLeases} lease
          ON lease.company_id = w."companyId"
          AND lease.execution_workspace_id = w.id
          AND (
            lease.released_at IS NULL
            OR lease.status IN ('active', 'pending_cleanup')
            OR lease.cleanup_status = 'failed'
          )
      `),
      db.execute<{ id: string }>(sql`
        SELECT DISTINCT w.id::text AS id
        FROM jsonb_to_recordset(${pairsJson}::jsonb) AS w(id uuid, "companyId" uuid, "sourceIssueId" uuid)
        JOIN ${workspaceOperations} op
          ON op.company_id = w."companyId"
          AND op.execution_workspace_id = w.id
          AND op.status IN ('pending', 'running')
      `),
      db.execute<{ id: string }>(sql`
        SELECT DISTINCT w.id::text AS id
        FROM jsonb_to_recordset(${pairsJson}::jsonb) AS w(id uuid, "companyId" uuid, "sourceIssueId" uuid)
        JOIN ${workspaceRuntimeServices} svc
          ON svc.company_id = w."companyId"
          AND svc.execution_workspace_id = w.id
          AND svc.status <> 'stopped'
      `),
    ]);
    return new Set([
      ...runRows.map((row) => row.id),
      ...leaseRows.map((row) => row.id),
      ...operationRows.map((row) => row.id),
      ...runtimeServiceRows.map((row) => row.id),
    ]);
  }

  type FenceableWorkspaceRow = {
    status: string;
    metadata: Record<string, unknown> | null;
  };

  // The single generation-fenced gateway for a terminal-workspace write. It owns
  // the whole guarded step. It acquires the per-workspace lifecycle lock, it
  // re-reads the fresh row, and it compares the current lifecycle generation to
  // the generation the caller captured. It runs the caller's write body only
  // when the current generation still equals `expectedGeneration` and the fresh
  // row still passes the caller's `isWriteTarget` guard. Otherwise it emits the
  // optional skip log and returns the caller's skip value. Every fenced
  // terminal-workspace write routes through this function, so no other function
  // re-derives the lock, the fresh read, or the generation compare.
  async function fenceLifecycleGenerationWrite<T>(input: {
    workspaceId: string;
    expectedGeneration: number;
    isWriteTarget: (fresh: FenceableWorkspaceRow) => boolean;
    onSkip: () => T;
    skipLog?: { event: string; message: string };
    sweepOwned?: boolean;
    write: (context: { tx: DbTransaction; fresh: FenceableWorkspaceRow }) => Promise<T>;
  }): Promise<T> {
    return withExecutionWorkspaceLifecycleLock(db, input.workspaceId, (lock) =>
      lock.transaction(async (tx) => {
        const row = await tx
          .select({ status: executionWorkspaces.status, metadata: executionWorkspaces.metadata })
          .from(executionWorkspaces)
          .where(eq(executionWorkspaces.id, input.workspaceId))
          .then((rows) => rows[0] ?? null);
        const fresh: FenceableWorkspaceRow | null = row
          ? { status: row.status, metadata: row.metadata as Record<string, unknown> | null }
          : null;
        const currentGeneration = fresh ? readExecutionWorkspaceLifecycleGeneration(fresh.metadata) : null;
        if (
          !fresh
          || currentGeneration !== input.expectedGeneration
          || !input.isWriteTarget(fresh)
        ) {
          if (input.skipLog) {
            logger.info(
              {
                event: input.skipLog.event,
                reason: "reopened",
                executionWorkspaceId: input.workspaceId,
                capturedGeneration: input.expectedGeneration,
                currentGeneration,
                currentStatus: fresh?.status ?? null,
              },
              input.skipLog.message,
            );
          }
          return input.onSkip();
        }
        if (!input.sweepOwned) await measureRunPhase("workspace.notification", () => notifyTerminalWorkspaceWork(tx, `workspace:${input.workspaceId}`));
        return input.write({ tx, fresh });
      }),
    );
  }

  // Clear the reopen-pending flag through the lifecycle gateway. Every caller
  // presents the lifecycle generation that owns the fence it wants to clear. The
  // gateway removes the flag only when the current generation still equals
  // `expectedGeneration`. A newer reopen raises the generation and re-sets the
  // flag, so its fence has a different owner. This check stops a stale actor (a
  // delayed response cleanup, a retry, or an aged reaper snapshot) from clearing
  // a newer reopen's live fence.
  //
  // A caller that reclaims a stranded flag passes `requireStaleSinceBefore`. The
  // write-target guard then re-reads the flag timestamp from the fresh row and
  // clears the flag only when that timestamp is still older than the cutoff. This
  // re-confirms the strand decision against the live row instead of an aged
  // snapshot.
  async function clearReopenPendingConsumptionUnderLock(
    workspaceId: string,
    options: { expectedGeneration: number; requireStaleSinceBefore?: Date; sweepOwned?: boolean },
  ): Promise<boolean> {
    return fenceLifecycleGenerationWrite<boolean>({
      workspaceId,
      expectedGeneration: options.expectedGeneration,
      sweepOwned: options.sweepOwned,
      isWriteTarget: (fresh) => {
        if (!metadataHasReopenPendingConsumption(fresh.metadata)) return false;
        if (options.requireStaleSinceBefore) {
          const freshSince = readMetadataReopenPendingConsumptionSince(fresh.metadata);
          const stillStale =
            freshSince === null
            || freshSince.getTime() <= options.requireStaleSinceBefore.getTime();
          // The live row shows a fresh flag, so the consumer is still in flight.
          if (!stillStale) return false;
        }
        return true;
      },
      onSkip: () => false,
      write: async ({ tx, fresh }) => {
        await tx
          .update(executionWorkspaces)
          .set({
            metadata: clearMetadataReopenPendingConsumption(fresh.metadata),
            updatedAt: new Date(),
          })
          .where(eq(executionWorkspaces.id, workspaceId));
        return true;
      },
    });
  }

  // Re-stamp the reopen-pending timestamp for a workspace whose consuming request
  // is still in flight. The request that reopens and consumes the worktree is an
  // HTTP request, not a heartbeat run, so `workspaceHasActiveRun` cannot see it.
  // Without a refresh, a request that runs longer than the stale grace period lets
  // the terminal reaper clear the live fence, and a later sweep archives and
  // destroys the worktree under the request. The consuming route calls this on an
  // interval shorter than the grace period, so the flag never looks stale while the
  // request lives. The refresh runs under the lifecycle lock and re-stamps the
  // timestamp only while the flag is still set and the current generation still
  // equals `expectedGeneration`, so it never revives a cleared flag and never
  // refreshes a newer reopen's fence. It returns true when it re-stamped the flag.
  async function refreshReopenPendingConsumptionUnderLock(
    workspaceId: string,
    options: { expectedGeneration: number },
  ): Promise<boolean> {
    return fenceLifecycleGenerationWrite<boolean>({
      workspaceId,
      expectedGeneration: options.expectedGeneration,
      // A newer reopen or an archive raised the generation. The gateway then
      // skips, so this refresh never re-stamps another owner's fence.
      isWriteTarget: (fresh) => metadataHasReopenPendingConsumption(fresh.metadata),
      onSkip: () => false,
      write: async ({ tx, fresh }) => {
        await tx
          .update(executionWorkspaces)
          .set({
            metadata: setMetadataReopenPendingConsumption(fresh.metadata, now()),
            updatedAt: new Date(),
          })
          .where(eq(executionWorkspaces.id, workspaceId));
        return true;
      },
    });
  }

  // Reads, inside the caller's transaction, whether compaction may touch the
  // workspace files right now: the issue tree is terminal, no queued or running
  // heartbeat run works on the tree or the workspace, and no runtime service
  // still runs from the worktree.
  async function terminalWorkspaceCompactionGuardPasses(tx: DbTransaction, workspace: ExecutionWorkspaceRow) {
    const rows = await tx.execute<{ allowed: boolean }>(sql`
      WITH RECURSIVE issue_tree(id, status) AS (
        SELECT root.id, root.status
        FROM ${issues} root
        WHERE root.company_id = ${workspace.companyId}
          AND root.id = ${workspace.sourceIssueId}
        UNION ALL
        SELECT child.id, child.status
        FROM ${issues} child
        JOIN issue_tree parent ON child.parent_id = parent.id
        WHERE child.company_id = ${workspace.companyId}
      )
      SELECT (
        EXISTS (SELECT 1 FROM issue_tree)
        AND NOT EXISTS (SELECT 1 FROM issue_tree WHERE status NOT IN ('done', 'cancelled'))
        AND NOT EXISTS (
          SELECT 1
          FROM ${issues} linked_issue
          JOIN ${heartbeatRuns} live_run
            ON live_run.id = linked_issue.checkout_run_id
            OR live_run.id = linked_issue.execution_run_id
          WHERE linked_issue.company_id = ${workspace.companyId}
            AND (
              linked_issue.execution_workspace_id = ${workspace.id}
              OR linked_issue.id IN (SELECT id FROM issue_tree)
            )
            AND live_run.company_id = ${workspace.companyId}
            AND live_run.status IN ('queued', 'running')
        )
        AND NOT EXISTS (
          SELECT 1
          FROM ${heartbeatRuns} issue_run
          WHERE issue_run.company_id = ${workspace.companyId}
            AND issue_run.status IN ('queued', 'running')
            AND coalesce(
              issue_run.native_issue_id::text,
              nullif(issue_run.context_snapshot->>'issueId', ''),
              nullif(issue_run.context_snapshot->>'taskId', '')
            ) IN (SELECT id::text FROM issue_tree)
        )
        AND NOT EXISTS (
          SELECT 1
          FROM ${workspaceRuntimeServices} service
          WHERE service.company_id = ${workspace.companyId}
            AND service.execution_workspace_id = ${workspace.id}
            AND service.status <> 'stopped'
        )
      ) AS allowed
    `);
    return rows[0]?.allowed === true;
  }

  // Deletes compaction trash that an interrupted compaction or a failed delete
  // left beside a worktree. The sweep calls this for every worktree candidate,
  // independent of the per-cycle compaction memo, so leftover trash is found
  // after a restart and after a workspace has nothing left to compact. Each
  // worktree parent directory is checked at most once per interval.
  function deferCompactionTrashPurge(workspace: ExecutionWorkspaceRow) {
    const worktreePath = workspace.providerRef ?? workspace.cwd;
    if ((workspace.providerType !== "git_worktree" && !mayBeIsolatedTaskDirectoryWorkspace(workspace)) || !worktreePath) return;
    if (deferredCompactionTrashParents.size >= 1024) return;
    deferredCompactionTrashParents.add(path.dirname(path.resolve(worktreePath)));
  }

  // Checks the abort signal before each directory. A stopping server leaves the
  // unprocessed directories queued for the next sweep.
  async function purgeDeferredCompactionTrash(signal?: AbortSignal) {
    for (const parentDir of [...deferredCompactionTrashParents]) {
      signal?.throwIfAborted();
      deferredCompactionTrashParents.delete(parentDir);
      compactionTrashPurgedAt.set(parentDir, now().getTime());
      await purgeStaleWorkspaceCompactionTrash(parentDir, WORKSPACE_COMPACTION_TRASH_STALE_MS).catch((error) => {
        logger.warn({ err: error, parentDir }, "failed to purge stale workspace compaction trash");
      });
    }
  }

  async function purgeCompactionTrashIfDue(workspace: ExecutionWorkspaceRow) {
    const worktreePath = workspace.providerRef ?? workspace.cwd;
    if ((workspace.providerType !== "git_worktree" && !mayBeIsolatedTaskDirectoryWorkspace(workspace)) || !worktreePath) return;
    const parentDir = path.dirname(path.resolve(worktreePath));
    const nowMs = now().getTime();
    const lastPurgedAt = compactionTrashPurgedAt.get(parentDir);
    if (lastPurgedAt !== undefined && nowMs - lastPurgedAt < WORKSPACE_COMPACTION_TRASH_PURGE_INTERVAL_MS) return;
    if (compactionTrashPurgedAt.size >= 1024) compactionTrashPurgedAt.delete(compactionTrashPurgedAt.keys().next().value!);
    compactionTrashPurgedAt.set(parentDir, nowMs);
    await purgeStaleWorkspaceCompactionTrash(parentDir, WORKSPACE_COMPACTION_TRASH_STALE_MS).catch((error) => {
      logger.warn({ err: error, parentDir }, "failed to purge stale workspace compaction trash");
    });
  }

  // Removes regenerable files (installed dependencies, build output, tool
  // caches) from a terminal workspace. The workspace row stays active and the
  // worktree, its branch, its commits, and every tracked or untracked source
  // file stay in place, so a resumed task continues where it stopped and its
  // provisioning regenerates the removed files. This applies to workspaces the
  // reaper cannot archive: an undelivered branch, leftover files, or a workspace
  // still inside the archive cooldown.
  async function compactTerminalWorkspace(
    workspace: ExecutionWorkspaceRow,
    signal?: AbortSignal,
  ): Promise<"compacted" | "nothing_to_compact" | "not_compactable" | "busy" | "scan_limit_exceeded"> {
    const worktreePath = workspace.providerRef ?? workspace.cwd;
    // An isolated task directory holds the task's files and any checkouts cloned
    // into it. Each checkout inside it is compacted by its own `.gitignore`.
    const taskDirectory = mayBeIsolatedTaskDirectoryWorkspace(workspace) && await isIsolatedTaskDirectoryWorkspace(workspace);
    if (!taskDirectory) {
      if (
        workspace.providerType !== "git_worktree"
        || workspace.mode === "shared_workspace"
        || !workspace.sourceIssueId
        || !worktreePath
      ) {
        return "not_compactable";
      }
      if (!(await isLinkedGitWorktree(worktreePath))) return "not_compactable";
    }
    if (!worktreePath) return "not_compactable";
    const projectWorkspaceCwd = workspace.projectWorkspaceId
      ? await db
          .select({ cwd: projectWorkspaces.cwd })
          .from(projectWorkspaces)
          .where(and(
            eq(projectWorkspaces.companyId, workspace.companyId),
            eq(projectWorkspaces.id, workspace.projectWorkspaceId),
          ))
          .then((rows) => rows[0]?.cwd ?? null)
      : null;
    if (projectWorkspaceCwd && path.resolve(projectWorkspaceCwd) === path.resolve(worktreePath)) {
      return "not_compactable";
    }

    // A task directory may be shared by other issues and hold other workspaces,
    // leases, or runtime services. It uses the same consumer check as task
    // directory retention, in addition to the compaction guard.
    const guardPasses = async (tx: DbTransaction) => await terminalWorkspaceCompactionGuardPasses(tx, workspace)
      && (!taskDirectory || await isGitWorkspaceExpirationEligible(tx, workspace, now(), undefined, { closedSiblingsAllowed: true }));
    // The guard runs first, so a busy workspace costs no directory scan and no
    // Git read. It runs again under the lifecycle lock before anything moves.
    if (!(await db.transaction(async (tx) => await guardPasses(tx)))) return "busy";

    let relativePaths: string[];
    try {
      const scanOptions = { signal, limits: opts.workspaceCompactionScanLimits };
      relativePaths = taskDirectory
        ? await findTaskDirectoryRegenerableDirs(worktreePath, scanOptions)
        : await findRegenerableWorkspaceDirs(worktreePath, scanOptions);
    } catch (error) {
      if (!(error instanceof CompactionScanLimitExceeded)) throw error;
      // The scan stopped part way, so nothing is removed: the whole workspace
      // stays. The skip is logged and recorded, and the sweep does not scan
      // this workspace again in the same terminal cycle.
      logger.warn(
        { event: "execution_workspace.compaction_skipped", executionWorkspaceId: workspace.id,
          sourceIssueId: workspace.sourceIssueId, reason: error.reason, limit: error.limit },
        "terminal workspace compaction skipped: the workspace exceeds the scan limit; all files are kept",
      );
      await logActivity(db, {
        companyId: workspace.companyId,
        actorType: "system",
        actorId: "workspace_terminality_reaper",
        action: "execution_workspace.compaction_skipped",
        entityType: "execution_workspace",
        entityId: workspace.id,
        details: { sourceIssueId: workspace.sourceIssueId, reason: error.reason, limit: error.limit },
      });
      return "scan_limit_exceeded";
    }
    if (relativePaths.length === 0) return "nothing_to_compact";

    const snapshotGeneration = readExecutionWorkspaceLifecycleGeneration(
      workspace.metadata as Record<string, unknown> | null,
    );
    // Hold the lifecycle lock while the directories move. The guard runs before
    // the move and again after it, in the same transaction. A task that resumes
    // in between leaves the terminal state or starts a run first, so the second
    // check fails and the directories move back before anything is deleted.
    const move = await db.transaction(async (tx) => {
      await acquireExecutionWorkspaceLifecycleLock(tx, workspace.id);
      const [fresh] = await tx
        .select({
          status: executionWorkspaces.status,
          closedAt: executionWorkspaces.closedAt,
          metadata: executionWorkspaces.metadata,
        })
        .from(executionWorkspaces)
        .where(and(eq(executionWorkspaces.id, workspace.id), eq(executionWorkspaces.companyId, workspace.companyId)));
      const freshMetadata = (fresh?.metadata as Record<string, unknown> | null) ?? null;
      if (
        !fresh
        || isClosedExecutionWorkspaceStatus(fresh.status)
        || fresh.closedAt
        || metadataHasReopenPendingConsumption(freshMetadata)
        || readExecutionWorkspaceLifecycleGeneration(freshMetadata) !== snapshotGeneration
        || !(await guardPasses(tx))
      ) {
        return null;
      }
      const moved = await moveWorkspaceDirsToTrash(worktreePath, relativePaths);
      try {
        await opts.afterWorkspaceCompactionMove?.(workspace);
        if (!(await guardPasses(tx))) {
          await restoreWorkspaceDirsFromTrash(worktreePath, moved);
          await deleteWorkspaceCompactionTrash(moved.trashDir);
          return null;
        }
      } catch (error) {
        await restoreWorkspaceDirsFromTrash(worktreePath, moved);
        await deleteWorkspaceCompactionTrash(moved.trashDir);
        throw error;
      }
      return moved;
    });
    if (!move) return "busy";

    await deleteWorkspaceCompactionTrash(move.trashDir).catch((error) => {
      logger.warn(
        { err: error, executionWorkspaceId: workspace.id, trashDir: move.trashDir },
        "failed to delete compacted workspace files; a later compaction retries",
      );
    });
    if (move.moved.length === 0) return "nothing_to_compact";
    await logActivity(db, {
      companyId: workspace.companyId,
      actorType: "system",
      actorId: "workspace_terminality_reaper",
      action: "execution_workspace.regenerable_files_removed",
      entityType: "execution_workspace",
      entityId: workspace.id,
      details: {
        sourceIssueId: workspace.sourceIssueId,
        removedPaths: move.moved.map((entry) => entry.relativePath),
      },
    });
    return "compacted";
  }

  async function cleanupPendingPluginWorkspaceReservation(workspace: ExecutionWorkspaceRow): Promise<boolean> {
    return fenceLifecycleGenerationWrite({
      workspaceId: workspace.id,
      expectedGeneration: readExecutionWorkspaceLifecycleGeneration(workspace.metadata),
      sweepOwned: true,
      isWriteTarget: fresh => isClosedExecutionWorkspaceStatus(fresh.status)
        && !metadataHasReopenPendingConsumption(fresh.metadata)
        && isDeepStrictEqual(fresh.metadata?.workspaceProviderRemoval, workspace.metadata?.workspaceProviderRemoval),
      onSkip: () => false,
      write: async ({ tx }) => {
        const [current] = await tx.select().from(executionWorkspaces).where(and(
          eq(executionWorkspaces.companyId, workspace.companyId), eq(executionWorkspaces.id, workspace.id),
        ));
        if (!current || current.providerType !== "plugin" || current.providerRef !== null
          || readWorkspaceProviderBinding(current.metadata) || !current.metadata?.workspaceProviderRemoval
          || await pluginWorkspaceReservationHasUsers(tx as unknown as Db, current)) return false;
        await removePluginWorkspace(tx as unknown as Db, opts.pluginWorkerManager, current, null);
        return true;
      },
    });
  }

  async function cleanupTerminalWorkspace(
    workspace: ExecutionWorkspaceRow,
    expectedHeadSha: string | null,
    capturedGeneration: number,
    recoveryPullRequest?: { number: number; headSha: string },
    beforeRemove?: () => Promise<void>,
  ): Promise<{ cleaned: boolean; warnings: string[]; skippedReopened?: boolean }> {
    // The gateway holds the per-workspace lifecycle lock across the destructive
    // actions. A reopen takes the same lock, so a reopen cannot rebuild the
    // worktree while this cleanup runs, and this cleanup cannot delete a worktree
    // that a reopen already restored. The advisory lock (not a row FOR UPDATE)
    // gives the exclusion, so the cleanup body can still update the same row on
    // the pooled connection without a self-block. A reopen restored this
    // workspace after it was archived when the guard fails, so the cleanup skips
    // and does not destroy the rebuilt worktree.
    return fenceLifecycleGenerationWrite<{ cleaned: boolean; warnings: string[]; skippedReopened?: boolean }>({
      workspaceId: workspace.id,
      expectedGeneration: capturedGeneration,
      sweepOwned: true,
      isWriteTarget: (fresh) => isClosedExecutionWorkspaceStatus(fresh.status),
      skipLog: {
        event: "execution_workspace.cleanup_skipped",
        message: "execution workspace cleanup skipped because it was reopened",
      },
      onSkip: () => ({ cleaned: false, warnings: [], skippedReopened: true }),
      write: () => runTerminalWorkspaceCleanup(workspace, expectedHeadSha, recoveryPullRequest, beforeRemove),
    });
  }

  async function runTerminalWorkspaceCleanup(workspace: ExecutionWorkspaceRow, expectedHeadSha: string | null,
    recoveryPullRequest?: { number: number; headSha: string }, beforeRemove?: () => Promise<void>) {
    if (readRemoteWorkspaceAuthority(workspace.metadata)) {
      if (await workspaceHasActiveRun(workspace)) throw conflict("Workspace still has active execution");
      return cleanupRemoteWorkspaceAllocation({ db, workspace, destroyLease: destroyRemoteLease });
    }
    if (workspace.providerType === "plugin") {
      if (await workspaceHasActiveRun(workspace)) throw conflict("Workspace still has active execution");
      await removePluginWorkspace(db, opts.pluginWorkerManager, workspace, expectedHeadSha, recoveryPullRequest, beforeRemove);
      return { cleaned: true, warnings: [] };
    }
    const [
      {
        acquireGitWorktreeCleanupLock,
        cleanupExecutionWorkspaceArtifacts,
        stopRuntimeServicesForExecutionWorkspace,
      },
      { workspaceOperationService },
    ] = await Promise.all([
      import("./workspace-runtime.js"),
      import("./workspace-operations.js"),
    ]);
    const [projectWorkspace, projectPolicy] = await Promise.all([
      workspace.projectWorkspaceId
        ? db
            .select({ cwd: projectWorkspaces.cwd, cleanupCommand: projectWorkspaces.cleanupCommand })
            .from(projectWorkspaces)
            .where(and(
              eq(projectWorkspaces.companyId, workspace.companyId),
              eq(projectWorkspaces.id, workspace.projectWorkspaceId),
            ))
            .then((rows) => rows[0] ?? null)
        : null,
      db
        .select({ executionWorkspacePolicy: projects.executionWorkspacePolicy })
        .from(projects)
        .where(and(eq(projects.companyId, workspace.companyId), workspace.projectId ? eq(projects.id, workspace.projectId) : sql`false`))
        .then((rows) => parseProjectExecutionWorkspacePolicy(rows[0]?.executionWorkspacePolicy)),
    ]);
    const config = readExecutionWorkspaceConfig((workspace.metadata as Record<string, unknown> | null) ?? null);

    const cleanupLock = workspace.providerType === "git_worktree" && (workspace.providerRef ?? workspace.cwd)
      ? await acquireGitWorktreeCleanupLock(workspace.providerRef ?? workspace.cwd!)
      : null;
    try {
      await assertTerminalCleanupGitStateUnchanged(workspace, expectedHeadSha);
      await opts.beforeTerminalWorkspaceCleanup?.(workspace);
      await assertTerminalCleanupGitStateUnchanged(workspace, expectedHeadSha);
      await stopRuntimeServicesForExecutionWorkspace({
        db,
        executionWorkspaceId: workspace.id,
        workspaceCwd: workspace.cwd,
      });
      const cleanup = await cleanupExecutionWorkspaceArtifacts({
        workspace,
        projectWorkspace,
        cleanupCommand: config?.cleanupCommand ?? null,
        teardownCommand: config?.teardownCommand ?? projectPolicy?.workspaceStrategy?.teardownCommand ?? null,
        recorder: workspaceOperationService(db).createRecorder({
          companyId: workspace.companyId,
          executionWorkspaceId: workspace.id,
        }),
        assertSafeToCleanup: () => assertTerminalCleanupGitStateUnchanged(workspace, expectedHeadSha),
        beforeBranchDelete: () => cleanupLock?.releaseBranchRefLock() ?? Promise.resolve(),
        expectedBranchHeadSha: expectedHeadSha,
        // Git index, HEAD, and branch-ref locks prevent a clean HEAD change
        // from crossing final validation. The branch lock is released only
        // after non-forced worktree removal, then deletion is anchored to the
        // verified HEAD so a raced ref update fails closed.
        runCleanupCommands: false,
        forceWorktreeRemoval: false,
      });
      if (cleanup.cleaned && workspace.mode === "shared_workspace") {
        await db.transaction(async tx => {
          await tx
          .update(issues)
          .set({ executionWorkspaceId: null, updatedAt: now() })
          .where(and(
            eq(issues.companyId, workspace.companyId),
            eq(issues.executionWorkspaceId, workspace.id),
          ));
        });
      }
      const cleanupReason = [ISSUE_TERMINAL_WORKSPACE_CLEANUP_REASON, ...cleanup.warnings].join(" | ");
      if (!cleanup.cleaned || cleanup.warnings.length > 0) {
        await db
          .update(executionWorkspaces)
          .set({
            ...(cleanup.cleaned ? {} : { status: "cleanup_failed" }),
            cleanupReason,
            updatedAt: now(),
          })
          .where(eq(executionWorkspaces.id, workspace.id));
      }
      return cleanup;
    } finally {
      await cleanupLock?.release();
    }
  }

  // Write the cleanup-failed status under the per-workspace lifecycle lock, but
  // only while the row is still closed at the generation the reaper captured. The
  // reaper calls this from its catch handler after a cleanup threw. The cleanup
  // transaction already rolled back and released the lock, so a reopen can run in
  // the window before this write. A reopen raises the generation and restores the
  // row to active. A later archive lowers the row back to closed but keeps the
  // higher generation. The generation compare then skips this write, so stale
  // cleanup-failure state never lands on a newer archive lifecycle. The function
  // returns true when it wrote the status, or false when the fence skipped it.
  async function markTerminalCleanupFailedFenced(input: {
    workspaceId: string;
    capturedGeneration: number;
    cleanupReason: string;
  }): Promise<boolean> {
    // A reopen restored the row after the cleanup threw when the guard fails. The
    // gateway then skips, so the stale cleanup-failure status never overwrites the
    // newer lifecycle state.
    return fenceLifecycleGenerationWrite<boolean>({
      workspaceId: input.workspaceId,
      expectedGeneration: input.capturedGeneration,
      sweepOwned: true,
      isWriteTarget: (fresh) => isClosedExecutionWorkspaceStatus(fresh.status),
      skipLog: {
        event: "execution_workspace.cleanup_failed_write_skipped",
        message: "execution workspace cleanup-failure write skipped because it was reopened",
      },
      onSkip: () => false,
      write: async ({ tx }) => {
        await tx
          .update(executionWorkspaces)
          .set({
            status: "cleanup_failed",
            cleanupReason: input.cleanupReason,
            updatedAt: now(),
          })
          .where(eq(executionWorkspaces.id, input.workspaceId));
        return true;
      },
    });
  }

  function buildListConditions(
    companyId: string,
    filters?: {
      projectId?: string;
      projectWorkspaceId?: string;
      issueId?: string;
      status?: string;
      excludeArchived?: boolean;
      reuseEligible?: boolean;
      selectableForTask?: boolean;
      readCondition?: SQL<boolean>;
      ids?: string[];
    },
  ) {
    const conditions = [eq(executionWorkspaces.companyId, companyId)];
    if (filters?.readCondition) conditions.push(filters.readCondition);
    if (filters?.ids) conditions.push(inArray(executionWorkspaces.id, filters.ids));
    if (filters?.projectId) conditions.push(eq(executionWorkspaces.projectId, filters.projectId));
    if (filters?.projectWorkspaceId) {
      conditions.push(eq(executionWorkspaces.projectWorkspaceId, filters.projectWorkspaceId));
    }
    if (filters?.issueId) conditions.push(eq(executionWorkspaces.sourceIssueId, filters.issueId));
    if (filters?.excludeArchived) conditions.push(ne(executionWorkspaces.status, "archived"));
    if (filters?.status) {
      const statuses = filters.status.split(",").map((value) => value.trim()).filter(Boolean);
      if (statuses.length === 1) conditions.push(eq(executionWorkspaces.status, statuses[0]!));
      else if (statuses.length > 1) conditions.push(inArray(executionWorkspaces.status, statuses));
    }
    if (filters?.selectableForTask) conditions.push(taskWorkspaceSelectableCondition());
    if (filters?.reuseEligible) {
      conditions.push(inArray(executionWorkspaces.status, ["active", "idle", "in_review"]));
      conditions.push(isNull(executionWorkspaces.closedAt));
      conditions.push(inArray(executionWorkspaces.mode, ["isolated_workspace", "operator_branch", "adapter_managed", "cloud_sandbox"]));
    }
    return conditions;
  }

  function buildOverviewConditions(companyId: string, filters: WorkspaceOverviewQuery) {
    const conditions = [eq(executionWorkspaces.companyId, companyId)];
    if (filters.projectId) conditions.push(eq(executionWorkspaces.projectId, filters.projectId));
    if (filters.status && filters.status.length > 0) {
      if (filters.status.length === 1) conditions.push(eq(executionWorkspaces.status, filters.status[0]!));
      else conditions.push(inArray(executionWorkspaces.status, filters.status));
    } else {
      conditions.push(ne(executionWorkspaces.status, "archived"));
    }
    return conditions;
  }

  return {
    requestTaskRepository: executionWorkspaceRepositoryService(db).request,
    listTaskRepositories: executionWorkspaceRepositoryService(db).list,
    prepareTaskRepositoriesForAdmission: executionWorkspaceRepositoryService(db).prepareForAdmission,
    assertTaskRepositoryPublicationAllowed: executionWorkspaceRepositoryService(db).assertPublicationAllowed,
    prepareConfiguredRepositoryCopy: executionWorkspaceRepositoryService(db).prepareConfiguredRepositoryCopy,
    assertTaskRepositoryRecoveryBinding: executionWorkspaceRepositoryService(db).assertRecoveryBinding,
    resolveSourceWorkspaceStrategy, validateSelection, validateStoredSelectionForRun, inspectTaskWorkspace, inspectReadAuthorizedTaskWorkspace, selectTaskWorkspace, applyPendingTaskWorkspaceSelection, releaseAncestorWorkspaceBindingAtAdmission, reconcileProjectWorkspaceForProjectMove, reconcileProjectWorkspacesForProjectMoveBatch, reconcileStaleProjectWorkspaceAtAdmission, hasPendingTaskWorkspaceRecovery: (input: { companyId: string; issueId: string; excludeRunId?: string }, tx?: DbTransaction) => hasPendingTaskWorkspaceRecovery((tx ?? db) as DbTransaction, input), bindTaskWorkspace, prepareTaskWorkspaceUpdate, assertTaskWorkspaceUpdateAccess,
    listOverview: async (
      companyId: string,
      filters: WorkspaceOverviewQuery,
      readCondition?: SQL<boolean>,
    ): Promise<WorkspaceOverviewResponse> => {
      const conditions = buildOverviewConditions(companyId, filters);
      if (readCondition) conditions.push(readCondition);
      const whereClause = and(...conditions, sql`(${executionWorkspaces.projectId} IS NULL OR ${projects.id} IS NOT NULL)`);

      const [totalRow, rows] = await Promise.all([
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(executionWorkspaces)
          .leftJoin(
            projects,
            and(
              eq(projects.id, executionWorkspaces.projectId),
              eq(projects.companyId, companyId),
            ),
          )
          .where(whereClause)
          .then((result) => result[0] ?? { count: 0 }),
        db
          .select({
            id: executionWorkspaces.id,
            companyId: executionWorkspaces.companyId,
            projectId: executionWorkspaces.projectId,
            projectWorkspaceId: executionWorkspaces.projectWorkspaceId,
            sourceIssueId: executionWorkspaces.sourceIssueId,
            mode: executionWorkspaces.mode,
            strategyType: executionWorkspaces.strategyType,
            name: executionWorkspaces.name,
            status: executionWorkspaces.status,
            cwd: executionWorkspaces.cwd,
            repoUrl: executionWorkspaces.repoUrl,
            baseRef: executionWorkspaces.baseRef,
            branchName: executionWorkspaces.branchName,
            providerType: executionWorkspaces.providerType,
            providerRef: executionWorkspaces.providerRef,
            derivedFromExecutionWorkspaceId: executionWorkspaces.derivedFromExecutionWorkspaceId,
            lastUsedAt: executionWorkspaces.lastUsedAt,
            openedAt: executionWorkspaces.openedAt,
            closedAt: executionWorkspaces.closedAt,
            cleanupEligibleAt: executionWorkspaces.cleanupEligibleAt,
            cleanupReason: executionWorkspaces.cleanupReason,
            metadata: executionWorkspaces.metadata,
            createdAt: executionWorkspaces.createdAt,
            updatedAt: executionWorkspaces.updatedAt,
            projectName: projects.name,
            projectWorkspaceMetadata: projectWorkspaces.metadata,
          })
          .from(executionWorkspaces)
          .leftJoin(
            projects,
            and(
              eq(projects.id, executionWorkspaces.projectId),
              eq(projects.companyId, companyId),
            ),
          )
          .leftJoin(
            projectWorkspaces,
            and(
              eq(projectWorkspaces.id, executionWorkspaces.projectWorkspaceId),
              eq(projectWorkspaces.companyId, companyId),
            ),
          )
          .where(whereClause)
          .orderBy(
            desc(executionWorkspaces.lastUsedAt),
            desc(executionWorkspaces.updatedAt),
            asc(executionWorkspaces.id),
          )
          .limit(filters.limit)
          .offset(filters.offset),
      ]);

      const pageRows = rows as WorkspaceOverviewPageRow[];
      if (pageRows.length === 0) {
        return {
          items: [],
          total: totalRow.count,
          limit: filters.limit,
          offset: filters.offset,
          hasMore: false,
          nextOffset: null,
        };
      }

      const workspaceIds = pageRows.map((row) => row.id);
      const [runtimeServicesByWorkspaceId, linkedIssueCountRows, linkedIssueRows] = await Promise.all([
        loadEffectiveRuntimeServicesByExecutionWorkspace(db, companyId, pageRows),
        db
          .select({
            executionWorkspaceId: issues.executionWorkspaceId,
            count: sql<number>`count(*)::int`,
          })
          .from(issues)
          .where(
            and(
              eq(issues.companyId, companyId),
              visibleIssueCondition(),
              inArray(issues.executionWorkspaceId, workspaceIds),
            ),
          )
          .groupBy(issues.executionWorkspaceId),
        db.execute(sql`
          select
            ranked.execution_workspace_id as "executionWorkspaceId",
            ranked.id,
            ranked.identifier,
            ranked.title,
            ranked.status,
            ranked.priority,
            ranked.updated_at as "updatedAt"
          from (
            select
              ${issues.executionWorkspaceId} as execution_workspace_id,
              ${issues.id} as id,
              ${issues.identifier} as identifier,
              ${issues.title} as title,
              ${issues.status} as status,
              ${issues.priority} as priority,
              ${issues.updatedAt} as updated_at,
              row_number() over (
                partition by ${issues.executionWorkspaceId}
                order by ${issues.updatedAt} desc, ${issues.id} asc
              ) as row_number
            from ${issues}
            where ${issues.companyId} = ${companyId}
              and ${issues.hiddenAt} is null
              and ${issues.executionWorkspaceId} in (${sql.join(workspaceIds.map((id) => sql`${id}`), sql`, `)})
          ) ranked
          where ranked.row_number <= ${WORKSPACE_OVERVIEW_LINKED_ISSUE_LIMIT}
          order by ranked.execution_workspace_id asc, ranked.row_number asc
        `),
      ]);

      const linkedIssueCountByWorkspaceId = new Map(
        linkedIssueCountRows
          .filter((row) => row.executionWorkspaceId)
          .map((row) => [row.executionWorkspaceId!, row.count]),
      );
      const linkedIssuesByWorkspaceId = new Map<string, WorkspaceOverviewLinkedIssue[]>();
      for (const issue of linkedIssueRows as unknown as WorkspaceOverviewIssueRow[]) {
        const existing = linkedIssuesByWorkspaceId.get(issue.executionWorkspaceId) ?? [];
        existing.push({
          id: issue.id,
          identifier: issue.identifier,
          title: issue.title,
          status: issue.status,
          priority: issue.priority,
          updatedAt: issue.updatedAt,
        });
        linkedIssuesByWorkspaceId.set(issue.executionWorkspaceId, existing);
      }

      const items: WorkspaceOverviewItem[] = pageRows.map((row) => {
        const runtimeServices = (runtimeServicesByWorkspaceId.get(row.id) ?? []).map(toRuntimeService);
        const runningServiceCount = runtimeServices.filter((service) => service.status === "running").length;
        const primaryService = selectPrimaryOverviewService(runtimeServices);
        const config = readExecutionWorkspaceConfig((row.metadata as Record<string, unknown> | null) ?? null);
        const inheritedProjectRuntimeConfig = usesInheritedProjectRuntimeServices(row)
          ? readProjectWorkspaceRuntimeConfig(row.projectWorkspaceMetadata)
          : null;
        const linkedIssues = linkedIssuesByWorkspaceId.get(row.id) ?? [];
        const primaryServiceSummary = toWorkspaceOverviewPrimaryService(primaryService);

        return {
          key: `execution:${row.id}`,
          kind: "execution_workspace",
          workspaceId: row.id,
          workspaceName: row.name,
          projectId: row.projectId,
          projectUrlKey: row.projectId && row.projectName ? deriveProjectUrlKey(row.projectName, row.projectId) : null,
          projectName: row.projectName,
          mode: row.mode as WorkspaceOverviewItem["mode"],
          strategyType: row.strategyType as WorkspaceOverviewItem["strategyType"],
          cwd: row.cwd ?? null,
          branchName: row.branchName ?? row.baseRef ?? null,
          lastUpdatedAt: maxDate(
            row.lastUsedAt,
            row.updatedAt,
            linkedIssues[0]?.updatedAt,
            primaryServiceSummary?.updatedAt,
          ),
          projectWorkspaceId: row.projectWorkspaceId ?? null,
          executionWorkspaceId: row.id,
          executionWorkspaceStatus: row.status as WorkspaceOverviewItem["executionWorkspaceStatus"],
          serviceCount: runtimeServices.length,
          runningServiceCount,
          primaryServiceUrl: primaryService?.url ?? null,
          primaryServiceUrlRunning: primaryService?.status === "running",
          primaryService: primaryServiceSummary,
          hasRuntimeConfig: Boolean(config?.workspaceRuntime ?? inheritedProjectRuntimeConfig?.workspaceRuntime),
          linkedIssueCount: linkedIssueCountByWorkspaceId.get(row.id) ?? 0,
          linkedIssues,
        };
      });

      const nextOffset = filters.offset + items.length;
      const total = totalRow.count;
      return {
        items,
        total,
        limit: filters.limit,
        offset: filters.offset,
        hasMore: nextOffset < total,
        nextOffset: nextOffset < total ? nextOffset : null,
      };
    },

    list: async (companyId: string, filters?: {
      projectId?: string;
      projectWorkspaceId?: string;
      issueId?: string;
      status?: string;
      reuseEligible?: boolean;
      selectableForTask?: boolean;
      readCondition?: SQL<boolean>;
    }) => {
      const conditions = buildListConditions(companyId, filters);
      const rows = await db
        .select()
        .from(executionWorkspaces)
        .where(and(...conditions))
        .orderBy(desc(executionWorkspaces.lastUsedAt), desc(executionWorkspaces.createdAt));
      if (rows.length === 0) return [];
      const runtimeServicesByWorkspaceId = await loadEffectiveRuntimeServicesByExecutionWorkspace(db, companyId, rows);
      // Collection reads are deliberately DB-only. Delivery-state hydration
      // inspects git and may resolve pull requests, so doing it for every row
      // lets a large inventory launch an unbounded number of child processes.
      // Detail and close-readiness reads retain the live hydration path.
      return rows.map((row) =>
        toExecutionWorkspace(
          row,
          (runtimeServicesByWorkspaceId.get(row.id) ?? []).map(toRuntimeService),
        ),
      );
    },

    listSummaries: async (companyId: string, filters?: {
      projectId?: string;
      projectWorkspaceId?: string;
      issueId?: string;
      status?: string;
      excludeArchived?: boolean;
      includeRuntimeServices?: boolean;
      reuseEligible?: boolean;
      selectableForTask?: boolean;
      readCondition?: SQL<boolean>;
      ids?: string[];
    }, pagination?: { limit: number; cursor?: string }) => {
      const conditions = buildListConditions(companyId, filters);
      if (pagination?.cursor) conditions.push(gt(executionWorkspaces.id, pagination.cursor));
      const includeRuntimeServices = filters?.includeRuntimeServices === true;
      const query = db
        .select({
          id: executionWorkspaces.id,
          name: executionWorkspaces.name,
          mode: executionWorkspaces.mode,
          status: executionWorkspaces.status,
          cwd: executionWorkspaces.cwd,
          branchName: executionWorkspaces.branchName,
          projectWorkspaceId: executionWorkspaces.projectWorkspaceId,
          lastUsedAt: executionWorkspaces.lastUsedAt,
          ...(includeRuntimeServices
            ? {
                baseRef: executionWorkspaces.baseRef,
                updatedAt: executionWorkspaces.updatedAt,
                rawConfig: sql<Record<string, unknown> | null>`${executionWorkspaces.metadata}->'config'`,
              }
            : {}),
        })
        .from(executionWorkspaces)
        .where(and(...conditions));
      const rows = await (pagination
        ? query.orderBy(asc(executionWorkspaces.id)).limit(pagination.limit)
        : query.orderBy(desc(executionWorkspaces.lastUsedAt), desc(executionWorkspaces.createdAt)));
      if (!includeRuntimeServices) {
        return rows.map((row) => toExecutionWorkspaceSummary(row));
      }
      if (rows.length === 0) {
        return [];
      }
      const runtimeRows = rows.map((row) => {
        const parsedConfig = row.rawConfig ? readExecutionWorkspaceConfig({ config: row.rawConfig }) : null;
        const workspaceRuntime = parsedConfig?.workspaceRuntime ?? null;
        return {
          ...row,
          hasRuntimeConfig: workspaceRuntime !== null,
          workspaceRuntime,
        };
      });
      const runtimeServicesByWorkspaceId = await loadEffectiveRuntimeServicesByExecutionWorkspace(
        db,
        companyId,
        runtimeRows,
      );
      return runtimeRows.map((row) =>
        toExecutionWorkspaceSummary(
          row,
          (runtimeServicesByWorkspaceId.get(row.id) ?? []).map(toRuntimeService),
        ),
      );
    },

    findGitWorktreeContention: async (input: {
      companyId: string;
      worktreePath: string;
      liveBranchName: string | null;
      excludingExecutionWorkspaceId?: string | null;
    }): Promise<ExecutionWorkspaceGitWorktreeContention> => {
      const resolvedWorktreePath = path.resolve(input.worktreePath);
      const pathOrBranchConditions = [
        eq(executionWorkspaces.providerRef, input.worktreePath),
        eq(executionWorkspaces.cwd, input.worktreePath),
      ];
      if (input.liveBranchName) {
        pathOrBranchConditions.push(eq(executionWorkspaces.branchName, input.liveBranchName));
      }

      const candidates = await db
        .select({
          id: executionWorkspaces.id,
          cwd: executionWorkspaces.cwd,
          providerRef: executionWorkspaces.providerRef,
          branchName: executionWorkspaces.branchName,
          sourceIssueId: executionWorkspaces.sourceIssueId,
          sourceIssueIdentifier: issues.identifier,
        })
        .from(executionWorkspaces)
        .leftJoin(
          issues,
          and(
            eq(issues.companyId, executionWorkspaces.companyId),
            eq(issues.id, executionWorkspaces.sourceIssueId),
          ),
        )
        .where(and(
          eq(executionWorkspaces.companyId, input.companyId),
          isNull(executionWorkspaces.closedAt),
          ne(executionWorkspaces.status, "archived"),
          input.excludingExecutionWorkspaceId
            ? ne(executionWorkspaces.id, input.excludingExecutionWorkspaceId)
            : sql`true`,
          or(...pathOrBranchConditions),
        ))
        .orderBy(desc(executionWorkspaces.lastUsedAt), desc(executionWorkspaces.updatedAt))
        .limit(20);

      for (const candidate of candidates) {
        const candidatePath = readNullableString(candidate.providerRef) ?? readNullableString(candidate.cwd);
        const matchesPath = candidatePath ? path.resolve(candidatePath) === resolvedWorktreePath : false;
        const matchesBranch = Boolean(input.liveBranchName && candidate.branchName === input.liveBranchName);
        if (!matchesPath && !matchesBranch) continue;

        const linkedIssueConditions = [eq(issues.executionWorkspaceId, candidate.id)];
        if (candidate.sourceIssueId) linkedIssueConditions.push(eq(issues.id, candidate.sourceIssueId));
        const linkedIssueRows = await db
          .select({
            id: issues.id,
            identifier: issues.identifier,
            checkoutRunId: issues.checkoutRunId,
            executionRunId: issues.executionRunId,
          })
          .from(issues)
          .where(and(
            eq(issues.companyId, input.companyId),
            isNull(issues.hiddenAt),
            linkedIssueConditions.length === 1 ? linkedIssueConditions[0]! : or(...linkedIssueConditions),
          ))
          .orderBy(desc(issues.updatedAt))
          .limit(20);

        const runToIssue = new Map<string, { id: string; identifier: string | null }>();
        for (const issue of linkedIssueRows) {
          if (issue.executionRunId) runToIssue.set(issue.executionRunId, { id: issue.id, identifier: issue.identifier ?? null });
          if (issue.checkoutRunId) runToIssue.set(issue.checkoutRunId, { id: issue.id, identifier: issue.identifier ?? null });
        }

        let activeRun: NonNullable<ExecutionWorkspaceGitWorktreeContention>["activeRun"] = null;
        const runIds = [...runToIssue.keys()];
        if (runIds.length > 0) {
          const [row] = await db
            .select({
              id: heartbeatRuns.id,
              status: heartbeatRuns.status,
            })
            .from(heartbeatRuns)
            .where(and(
              eq(heartbeatRuns.companyId, input.companyId),
              inArray(heartbeatRuns.id, runIds),
              inArray(heartbeatRuns.status, ["queued", "running"]),
            ))
            .orderBy(desc(heartbeatRuns.startedAt), desc(heartbeatRuns.createdAt))
            .limit(1);
          if (row && (row.status === "queued" || row.status === "running")) {
            const issue = runToIssue.get(row.id) ?? null;
            activeRun = {
              id: row.id,
              status: row.status,
              issueId: issue?.id ?? null,
              issueIdentifier: issue?.identifier ?? null,
            };
          }
        }

        const claimedIssue =
          linkedIssueRows.find((issue) => issue.id === candidate.sourceIssueId)
          ?? linkedIssueRows[0]
          ?? null;

        return {
          claimedByWorkspaceId: candidate.id,
          claimedByIssueId: claimedIssue?.id ?? candidate.sourceIssueId ?? null,
          claimedByIssueIdentifier:
            claimedIssue?.identifier ?? candidate.sourceIssueIdentifier ?? null,
          activeRun,
        };
      }

      return null;
    },

    fromStoredRow: (row: ExecutionWorkspaceRow) => toExecutionWorkspace(row, []),

    getStoredById: async (companyId: string, id: string, options?: { includeRuntimeServices: boolean }) => {
      const [row] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, id));
      if (row && row.companyId !== companyId) throw forbidden("Task workspace access is no longer available");
      if (!row) return null;
      const runtimeServices = options?.includeRuntimeServices
        ? await loadEffectiveRuntimeServicesByExecutionWorkspace(db, companyId, [row]) : null;
      return toExecutionWorkspace(row, (runtimeServices?.get(row.id) ?? []).map(toRuntimeService));
    },

    cleanupRemoteStorage: async (workspace: ExecutionWorkspace) => cleanupRemoteWorkspaceAllocation({
      db, workspace, destroyLease: destroyRemoteLease,
    }),

    getById: async (id: string) => {
      const row = await db
        .select()
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, id))
        .then((rows) => rows[0] ?? null);
      if (!row) return null;
      const { refreshPersistedRuntimeServiceHealth } = await import("./workspace-runtime.js");
      await refreshPersistedRuntimeServiceHealth({
        db,
        companyId: row.companyId,
        executionWorkspaceId: row.id,
        projectWorkspaceId: row.projectWorkspaceId,
      });
      const runtimeServicesByWorkspaceId = await loadEffectiveRuntimeServicesByExecutionWorkspace(db, row.companyId, [row]);
      return toExecutionWorkspace(
        row,
        (runtimeServicesByWorkspaceId.get(row.id) ?? []).map(toRuntimeService),
      );
    },

    getCloseReadiness: async (id: string): Promise<ExecutionWorkspaceCloseReadiness | null> => {
      const workspace = await db
        .select()
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, id))
        .then((rows) => rows[0] ?? null);
      if (!workspace) return null;

      const runtimeServicesByWorkspaceId = await loadEffectiveRuntimeServicesByExecutionWorkspace(db, workspace.companyId, [workspace]);
      const runtimeServices = (runtimeServicesByWorkspaceId.get(workspace.id) ?? []).map(toRuntimeService);

      const linkedIssues = await db
        .select({
          id: issues.id,
          identifier: issues.identifier,
          title: issues.title,
          status: issues.status,
        })
        .from(issues)
        .where(and(eq(issues.companyId, workspace.companyId), eq(issues.executionWorkspaceId, workspace.id)));

      const projectWorkspace = workspace.projectWorkspaceId
        ? await db
            .select({
              id: projectWorkspaces.id,
              cwd: projectWorkspaces.cwd,
              cleanupCommand: projectWorkspaces.cleanupCommand,
              isPrimary: projectWorkspaces.isPrimary,
            })
            .from(projectWorkspaces)
            .where(
              and(
                eq(projectWorkspaces.companyId, workspace.companyId),
                eq(projectWorkspaces.id, workspace.projectWorkspaceId),
              ),
            )
            .then((rows) => rows[0] ?? null)
        : null;

      const primaryProjectWorkspace = workspace.projectId
        ? await db
            .select({
              id: projectWorkspaces.id,
            })
            .from(projectWorkspaces)
            .where(
              and(
                eq(projectWorkspaces.companyId, workspace.companyId),
                eq(projectWorkspaces.projectId, workspace.projectId),
                eq(projectWorkspaces.isPrimary, true),
              ),
            )
            .then((rows) => rows[0] ?? null)
        : null;

      const projectPolicy = workspace.projectId
        ? await db
            .select({
              executionWorkspacePolicy: projects.executionWorkspacePolicy,
            })
            .from(projects)
            .where(and(eq(projects.id, workspace.projectId), eq(projects.companyId, workspace.companyId)))
            .then((rows) => parseProjectExecutionWorkspacePolicy(rows[0]?.executionWorkspacePolicy))
        : null;

      const executionWorkspace = toExecutionWorkspace(workspace, runtimeServices);
      const config = readExecutionWorkspaceConfig((workspace.metadata as Record<string, unknown> | null) ?? null);
      const {
        git,
        warnings: gitWarnings,
        statusInspectionSucceeded,
      } = await inspectWorkspace(executionWorkspace);
      const { deliveryState } = await assessDelivery(workspace, git);
      const warnings = [...gitWarnings];
      const blockingReasons: string[] = [];
      const remoteWorkspace = readRemoteWorkspaceAuthority(workspace.metadata);
      if (!statusInspectionSucceeded) {
        blockingReasons.push(remoteWorkspace ? gitWarnings[0] ?? "The remote workspace save is incomplete."
          : "Paperclip could not verify the workspace git status. Retry before destructive cleanup.");
      }
      const isSharedWorkspace = executionWorkspace.mode === "shared_workspace";
      const workspacePath = readNullableString(executionWorkspace.providerRef) ?? readNullableString(executionWorkspace.cwd);
      const resolvedWorkspacePath = workspacePath ? path.resolve(workspacePath) : null;
      const resolvedPrimaryWorkspacePath = projectWorkspace?.cwd ? path.resolve(projectWorkspace.cwd) : null;
      const isProjectPrimaryWorkspace =
        workspace.projectWorkspaceId != null
        && workspace.projectWorkspaceId === primaryProjectWorkspace?.id
        && resolvedWorkspacePath != null
        && resolvedPrimaryWorkspacePath != null
        && resolvedWorkspacePath === resolvedPrimaryWorkspacePath;

      const linkedIssueSummaries = linkedIssues.map((issue) => ({
        ...issue,
        isTerminal: TERMINAL_ISSUE_STATUSES.has(issue.status),
      }));

      const blockingIssues = linkedIssueSummaries.filter((issue) => !issue.isTerminal);
      if (blockingIssues.length > 0) {
        const linkedIssueMessage =
          blockingIssues.length === 1
            ? "This workspace is still linked to an open issue."
            : `This workspace is still linked to ${blockingIssues.length} open issues.`;
        if (isSharedWorkspace) {
          warnings.push(`${linkedIssueMessage} Archiving it will detach this shared workspace session from those issues, but keep the underlying project workspace available.`);
        } else {
          blockingReasons.push(linkedIssueMessage);
        }
      }

      if (isSharedWorkspace && !remoteWorkspace) {
        warnings.push("This shared workspace session points at project workspace infrastructure. Archiving it only removes the session record.");
      }

      if (runtimeServices.some((service) => service.status !== "stopped")) {
        warnings.push(
          runtimeServices.length === 1
            ? "Closing this workspace will stop 1 attached runtime service."
            : `Closing this workspace will stop ${runtimeServices.length} attached runtime services.`,
        );
      }

      if (git?.hasDirtyTrackedFiles) {
        warnings.push(
          git.dirtyEntryCount === 1
            ? "The workspace has 1 modified tracked file."
            : `The workspace has ${git.dirtyEntryCount} modified tracked files.`,
        );
      }
      if (git?.hasUntrackedFiles) {
        warnings.push(
          git.untrackedEntryCount === 1
            ? "The workspace has 1 untracked file."
            : `The workspace has ${git.untrackedEntryCount} untracked files.`,
        );
      }
      if (
        git?.aheadCount
        && git.aheadCount > 0
        && git.isMergedIntoBase === false
        && deliveryState !== "merged_via_pr"
      ) {
        warnings.push(
          git.aheadCount === 1
            ? `This workspace is 1 commit ahead of ${git.baseRef ?? "the base ref"} and is not merged.`
            : `This workspace is ${git.aheadCount} commits ahead of ${git.baseRef ?? "the base ref"} and is not merged.`,
        );
      }
      if (git?.behindCount && git.behindCount > 0) {
        warnings.push(
          git.behindCount === 1
            ? `This workspace is 1 commit behind ${git.baseRef ?? "the base ref"}.`
            : `This workspace is ${git.behindCount} commits behind ${git.baseRef ?? "the base ref"}.`,
        );
      }

      const plannedActions: ExecutionWorkspaceCloseAction[] = [
        {
          kind: "archive_record",
          label: "Archive workspace record",
          description: "Keep the execution workspace history and issue linkage, but remove it from active workspace lists.",
          command: null,
        },
      ];

      if (runtimeServices.some((service) => service.status !== "stopped")) {
        plannedActions.push({
          kind: "stop_runtime_services",
          label: runtimeServices.length === 1 ? "Stop attached runtime service" : "Stop attached runtime services",
          description:
            runtimeServices.length === 1
              ? `${runtimeServices[0]?.serviceName ?? "A runtime service"} will be stopped before cleanup.`
              : `${runtimeServices.length} runtime services will be stopped before cleanup.`,
          command: null,
        });
      }

      const configuredCleanupCommands = [
        {
          kind: "cleanup_command" as const,
          label: "Run workspace cleanup command",
          description: "Workspace-specific cleanup runs before teardown.",
          command: config?.cleanupCommand ?? null,
        },
        {
          kind: "cleanup_command" as const,
          label: "Run project workspace cleanup command",
          description: "Project workspace cleanup runs before execution workspace teardown.",
          command: projectWorkspace?.cleanupCommand ?? null,
        },
      ];
      for (const action of configuredCleanupCommands) {
        if (!action.command || executionWorkspace.providerType === "plugin" || remoteWorkspace) continue;
        plannedActions.push(action);
      }

      const teardownCommand = config?.teardownCommand ?? projectPolicy?.workspaceStrategy?.teardownCommand ?? null;
      if (teardownCommand && executionWorkspace.providerType !== "plugin" && !remoteWorkspace) {
        plannedActions.push({
          kind: "teardown_command",
          label: "Run teardown command",
          description: "Teardown runs after cleanup commands during workspace close.",
          command: teardownCommand,
        });
      }

      if (executionWorkspace.providerType === "plugin") {
        plannedActions.push({ kind: "remove_provider_workspace", label: "Remove provider workspace",
          description: "The storage plugin will verify remote recovery and remove the workspace.", command: null });
      }
      if (remoteWorkspace) {
        plannedActions.push({ kind: "remove_provider_workspace", label: "Release remote workspace compute",
          description: "Release the sandbox and keep the saved workspace files.", command: null });
        if (configuredCleanupCommands.some(action => action.command) || teardownCommand) {
          blockingReasons.push("Remote workspace close does not support custom cleanup or teardown commands.");
        }
      }

      if (executionWorkspace.providerType === "git_worktree" && workspacePath) {
        plannedActions.push({
          kind: "git_worktree_remove",
          label: "Remove git worktree",
          description: `Paperclip will run git worktree cleanup for ${workspacePath}.`,
          command: `git worktree remove --force ${workspacePath}`,
        });
      }

      if (executionWorkspace.providerType !== "plugin" && !remoteWorkspace && git?.createdByRuntime && executionWorkspace.branchName) {
        plannedActions.push({
          kind: "git_branch_delete",
          label: "Delete runtime-created branch",
          description: "Paperclip will try to delete the runtime-created branch after removing the worktree.",
          command: `git branch -d ${executionWorkspace.branchName}`,
        });
      }

      if (executionWorkspace.providerType === "local_fs" && git?.createdByRuntime && workspacePath) {
        const resolvedWorkspacePath = path.resolve(workspacePath);
        const resolvedProjectWorkspacePath = projectWorkspace?.cwd ? path.resolve(projectWorkspace.cwd) : null;
        const containsProjectWorkspace = resolvedProjectWorkspacePath
          ? (
              resolvedWorkspacePath === resolvedProjectWorkspacePath ||
              resolvedProjectWorkspacePath.startsWith(`${resolvedWorkspacePath}${path.sep}`)
            )
          : false;
        if (containsProjectWorkspace) {
          warnings.push(`Paperclip will archive this workspace but keep "${workspacePath}" because it contains the project workspace.`);
        } else {
          plannedActions.push({
            kind: "remove_local_directory",
            label: "Remove runtime-created directory",
            description: `Paperclip will remove the runtime-created directory at ${workspacePath}.`,
            command: `rm -rf ${workspacePath}`,
          });
        }
      }

      const state =
        blockingReasons.length > 0
          ? "blocked"
          : warnings.length > 0
            ? "ready_with_warnings"
            : "ready";

      return {
        workspaceId: workspace.id,
        deliveryState,
        state,
        blockingReasons,
        warnings,
        linkedIssues: linkedIssueSummaries,
        plannedActions,
        isDestructiveCloseAllowed: blockingReasons.length === 0,
        isSharedWorkspace,
        isProjectPrimaryWorkspace,
        git,
        runtimeServices,
      };
    },

    // `compact: false` skips workspace compaction and compaction-trash deletion
    // for this sweep only. Pending compactions keep their deadlines, so a later
    // sweep runs them.
    sweepTerminalWorkspaces: async (limit = 50, signal?: AbortSignal, options: { compact?: boolean; allowRemoteDeliveryChecks?: boolean; targets?: TerminalWorkspaceTargets } = {}) => {
      // Skip this sweep while another sweep runs. A concurrent sweep would share
      // the cursor and the boundary and could corrupt the rotation state. A
      // skipped tick is safe: the next tick runs the sweep with intact state.
      if (terminalSweepInProgress) {
        return {
          checked: 0,
          eligible: 0,
          archived: 0,
          cleanupFailed: 0,
          skippedActiveRun: 0,
          skippedNonTerminalTree: 0,
          skippedUndelivered: 0,
          skippedRace: 0,
          skippedReopened: 0,
          skippedCooldown: 0,
          skippedBackoff: 0,
          clearedStaleReopenPending: 0,
          compacted: 0,
          compactionFailed: 0,
          compactionSkipped: 0,
        };
      }
      const previousCursor = terminalSweepCursor;
      const previousBoundary = terminalSweepBoundary;
      terminalSweepInProgress = true;
      try {
      if (options.compact !== false) await purgeDeferredCompactionTrash(signal);
      if (opts.taskDirectoryRetention) await runTaskDirectoryFolderWork(signal);
      const baseCandidateFilter = and(
        sql<boolean>`${executionWorkspaces.sourceIssueId} IS NOT NULL`,
        or(and(inArray(executionWorkspaces.status, ["active", "idle", "in_review"]), isNull(executionWorkspaces.closedAt)),
          and(eq(executionWorkspaces.providerType, "plugin"), inArray(executionWorkspaces.status, ["archived", "cleanup_failed"]),
            sql`(${executionWorkspaces.metadata}->>'workspaceProviderRemoved') IS DISTINCT FROM 'true'`),
          and(inArray(executionWorkspaces.status, ["archived", "cleanup_failed"]),
            sql`${executionWorkspaces.metadata}->'remoteWorkspace'->>'schema' = 'paperclip.remote-workspace.v1'`,
            sql`jsonb_typeof(${executionWorkspaces.metadata}->'remoteWorkspace'->'location') = 'object'`),
          opts.gitCacheExpirationEnabled ? and(inArray(executionWorkspaces.status, ["archived", "cleanup_failed"]),
            sql`${executionWorkspaces.metadata}->'gitCacheExpiration'->>'completed' = 'false'`) : undefined,
          opts.nestedCloneMigrationEnabled ? and(inArray(executionWorkspaces.status, ["archived", "cleanup_failed"]),
            sql`(${executionWorkspaces.metadata}->'nestedCloneMigrationPending') IS NOT NULL`) : undefined,
          opts.gitCacheExpirationEnabled && opts.isolatedSourceRehomeEnabled ? and(inArray(executionWorkspaces.status, ["archived", "cleanup_failed"]),
            sql`(${executionWorkspaces.metadata}->'isolatedRepositoryRehome') IS NOT NULL`,
            sql`(${executionWorkspaces.metadata}->'isolatedRepositoryRehome'->>'cleanedAt') IS NULL`) : undefined,
          opts.taskDirectoryRetention ? taskDirectoryCandidateFilter() : undefined),
      );
      // Continue the scan after the previous sweep's last row. The keyset
      // predicate uses the same (updatedAt, id) order as the query, so each
      // sweep advances past the rows it already inspected instead of re-reading
      // the oldest ineligible candidates.
      const targets = options.targets;
      const cursor = targets ? null : terminalSweepCursor;
      // Freeze an upper bound on updatedAt at the start of each rotation. Without
      // a bound, a steady stream of newer candidates keeps every page full, so
      // the cursor never reaches the end and never resets, and older candidates
      // that became eligible are never revisited. The frozen bound makes the
      // rotation cover a finite set, so the cursor always reaches a short page.
      if (!targets && !cursor) {
        terminalSweepBoundary = now();
        terminalHoldRotationStartedAt = terminalSweepBoundary.getTime();
        terminalWorkspaceDeadlines.clear();
        isolatedRehomeDeadlines.clear();
        nestedCloneMigrationDeadlines.clear();
        terminalSweepRescanRequested = false;
        if (opts.gitCacheExpirationEnabled && opts.isolatedSourceRehomeEnabled && isolatedOrphanSweepDueAt <= now().getTime()) {
          const dryRun = opts.isolatedSourceRehomeDryRun ?? false;
          const batch = await sweepOrphanedIsolatedRepositorySources(db, { dryRun, signal, after: isolatedOrphanCursor }).catch((error: unknown) => {
            signal?.throwIfAborted();
            logger.warn({ err: error }, "isolated repository source orphan sweep failed; it retries later");
            return null;
          });
          for (const orphan of batch?.results ?? []) {
            logger.info({ event: "execution_workspace.isolated_source_orphan_cleanup", dryRun, ...orphan }, "Orphaned isolated repository source inspected");
          }
          isolatedOrphanKept ||= !batch || batch.results.some(orphan => !orphan.removed);
          isolatedOrphanCursor = batch?.next ?? null;
          if (isolatedOrphanCursor) isolatedOrphanSweepDueAt = now().getTime();
          else {
            isolatedOrphanSweepDueAt = isolatedOrphanKept ? now().getTime() + ISOLATED_ORPHAN_RETRY_MS : Number.POSITIVE_INFINITY;
            isolatedOrphanKept = false;
          }
        }
        if (Number.isFinite(isolatedOrphanSweepDueAt) && isolatedOrphanSweepDueAt > 0) isolatedRehomeDeadlines.set("isolated-source-orphans", isolatedOrphanSweepDueAt);
      }
      const boundary = terminalSweepBoundary;
      const boundaryFilter = boundary
        ? lte(executionWorkspaces.updatedAt, boundary)
        : undefined;
      const cursorFilter = cursor
        ? sql`(${executionWorkspaces.updatedAt}, ${executionWorkspaces.id}) > (${cursor.updatedAt}::timestamptz, ${cursor.id}::uuid)`
        : undefined;
      const scanFilter = targets ? and(baseCandidateFilter, terminalWorkspaceTargetFilter(targets))
        : and(baseCandidateFilter, boundaryFilter, cursorFilter);
      const candidateQuery = db
        .select({ workspace: executionWorkspaces, cursorAt: sql<string>`${executionWorkspaces.updatedAt}::text` })
        .from(executionWorkspaces)
        .where(scanFilter)
        .orderBy(asc(executionWorkspaces.updatedAt), asc(executionWorkspaces.id));
      const candidates = await (targets ? candidateQuery : candidateQuery.limit(limit));
      // Advance the cursor to this page's last row. A short page means the scan
      // reached the end of the bounded candidate set, so reset the cursor and
      // the bound to start a new rotation on the next sweep.
      const rotationCompleted = !targets && candidates.length < limit;
      const completedRotationStartedAt = terminalHoldRotationStartedAt;
      if (rotationCompleted) {
        terminalSweepCursor = null;
        terminalSweepBoundary = null;
      } else if (!targets) {
        const lastCandidate = candidates[candidates.length - 1]!;
        terminalSweepCursor = { updatedAt: lastCandidate.cursorAt, id: lastCandidate.workspace.id };
      }
      const result = {
        checked: candidates.length,
        eligible: 0,
        archived: 0,
        cleanupFailed: 0,
        skippedActiveRun: 0,
        skippedNonTerminalTree: 0,
        skippedUndelivered: 0,
        skippedRace: 0,
        skippedReopened: 0,
        skippedCooldown: 0,
        skippedBackoff: 0,
        clearedStaleReopenPending: 0,
        compacted: 0,
        compactionFailed: 0,
        compactionSkipped: 0,
      };
      if (targets) for (const id of [...targets.workspaceIds, ...candidates.map(candidate => candidate.workspace.id)]) terminalWorkspaceDeadlines.delete(id);
      const readinessByWorkingTree = new Map<string, ReturnType<typeof inspectWorkspace>>();
      const pageWorkspaces = candidates.map(candidate => candidate.workspace);
      const pagePluginWorkspaces = pageWorkspaces.filter(workspace => workspace.providerType === "plugin");
      const [pageIssueTrees, pageActiveRunWorkspaces, pagePluginActiveHolderWorkspaces, pageLinkedIssueIds] = await Promise.all([
        readPageIssueTrees(pageWorkspaces),
        readPageActiveRunWorkspaces(pageWorkspaces),
        readPagePluginWorkspaceActiveHolders(pagePluginWorkspaces),
        readPageLinkedIssueIds(pageWorkspaces.filter(workspace => workspace.metadata?.[TERMINAL_WORKSPACE_HOLD_KEY] !== undefined))]);
      // Clear a persisted hold that a hint or a malformed record has ended, so
      // the reset survives this process and the hint entry can be pruned.
      const releaseEndedTerminalHold = async (target: ExecutionWorkspaceRow) => {
        const hold = target.metadata?.[TERMINAL_WORKSPACE_HOLD_KEY] as { checkedAt?: unknown } | undefined;
        if (hold === undefined) return target;
        const checkedAt = typeof hold?.checkedAt === "string" ? Date.parse(hold.checkedAt) : Number.NaN;
        const issueIds = [...(pageIssueTrees.get(target.id) ?? []).map(issue => issue.id), ...(pageLinkedIssueIds.get(target.id) ?? [])];
        const resetAt = Math.max(terminalHoldResetAllAt, terminalHoldResets.get(`workspace:${target.id}`) ?? Number.NEGATIVE_INFINITY,
          ...issueIds.map(id => terminalHoldResets.get(`issue:${id}`) ?? Number.NEGATIVE_INFINITY));
        if (Number.isFinite(checkedAt) && resetAt < checkedAt) return target;
        await clearTerminalWorkspaceHold(db, target.id);
        const metadata = { ...target.metadata };
        delete metadata[TERMINAL_WORKSPACE_HOLD_KEY];
        return { ...target, metadata };
      };
      const backOffTerminalWorkspace = async (snapshot: ExecutionWorkspaceRow, failure: TerminalWorkspaceFailure) => {
        const [target] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, snapshot.id));
        if (!target) return;
        const generation = readExecutionWorkspaceLifecycleGeneration(target.metadata);
        const removalFence = (target.metadata?.workspaceProviderRemoval as { generation?: unknown } | null | undefined)?.generation === generation;
        if (generation !== readExecutionWorkspaceLifecycleGeneration(snapshot.metadata) && !removalFence) return;
        const retry = await recordTerminalWorkspaceFailure(db, target, generation, failure, now());
        terminalWorkspaceDeadlines.set(target.id, Date.parse(retry.retryAt));
        logger.warn({ event: "execution_workspace.terminal_cleanup_retry", executionWorkspaceId: target.id, sourceIssueId: target.sourceIssueId,
          failures: retry.failures, retryAt: retry.retryAt, failure: retry.failure }, "terminal workspace cleanup failed; a later sweep retries");
      };
      const setTerminalWorkspaceDeadline = (workspaceId: string, recheckAt: number | null, compactionAt: number | null) => {
        const nextAt = Math.min(recheckAt ?? Number.POSITIVE_INFINITY, compactionAt ?? Number.POSITIVE_INFINITY);
        if (Number.isFinite(nextAt)) terminalWorkspaceDeadlines.set(workspaceId, nextAt);
        else terminalWorkspaceDeadlines.delete(workspaceId);
      };
      const settleTerminalWorkspaceRetry = async (target: ExecutionWorkspaceRow) => {
        if (target.metadata?.[TERMINAL_WORKSPACE_RETRY_KEY] !== undefined) await clearTerminalWorkspaceRetry(db, target.id);
      };
      let taskDirectoryBudget = opts.taskDirectoryRetention?.perSweep ?? 8;
      let pluginIdlePruneBudget = pluginWorkspaceIdlePrunePerSweep;
      const pruneNonTerminalPluginWorkspace = async (workspace: ExecutionWorkspaceRow, reopenPending: boolean): Promise<boolean> => {
        if (workspace.providerType !== "plugin"
          || workspace.metadata?.workspaceProviderRemoved === true
          || workspace.metadata?.workspaceProviderRetired === true
          || workspace.metadata?.workspaceProviderRestoration) {
          return false;
        }
        const generation = readExecutionWorkspaceLifecycleGeneration(workspace.metadata);
        const isClosedIdleRetry =
          isClosedExecutionWorkspaceStatus(workspace.status)
          && (workspace.cleanupReason?.startsWith(PLUGIN_WORKSPACE_IDLE_EXPIRATION_REASON) === true
            || Boolean(workspace.metadata?.workspaceProviderRemoval));
        if (isClosedIdleRetry) {
          const retry = readTerminalWorkspaceRetry(workspace.metadata, generation);
          if (retry && Date.parse(retry.retryAt) > now().getTime()) {
            terminalWorkspaceDeadlines.set(workspace.id, Date.parse(retry.retryAt));
            result.skippedBackoff += 1;
            return true;
          }
          workspace = await releaseEndedTerminalHold(workspace);
          const holdFingerprint = idlePluginHoldFingerprint(workspace);
          const priorHold = !workspace.metadata?.workspaceProviderRemoval
            ? readTerminalWorkspaceHold(workspace.metadata, generation)
            : null;
          if (priorHold && priorHold.fingerprint === holdFingerprint
            && priorHold.recheckAt !== null && Date.parse(priorHold.recheckAt) > now().getTime()) {
            terminalWorkspaceDeadlines.set(workspace.id, Date.parse(priorHold.recheckAt));
            result.skippedBackoff += 1;
            return true;
          }
          if (pageActiveRunWorkspaces.has(workspace.id) || pagePluginActiveHolderWorkspaces.has(workspace.id)) {
            result.skippedActiveRun += 1;
            terminalWorkspaceDeadlines.delete(workspace.id);
            return true;
          }
          if (pluginIdlePruneBudget <= 0) {
            terminalWorkspaceDeadlines.set(workspace.id, now().getTime());
            return true;
          }
          pluginIdlePruneBudget -= 1;
          const reasonPrefix = workspace.cleanupReason?.startsWith(PLUGIN_WORKSPACE_IDLE_EXPIRATION_REASON)
            ? PLUGIN_WORKSPACE_IDLE_EXPIRATION_REASON
            : workspace.cleanupReason?.split(" | ")[0]?.trim() || PLUGIN_WORKSPACE_IDLE_EXPIRATION_REASON;
          try {
            let expectedHeadSha: string | null = null;
            if (!workspace.metadata?.workspaceProviderRemoval) {
              const inspection = await inspectPluginWorkspace(db, opts.pluginWorkerManager, workspace);
              const hasLocalData =
                inspection.hasLocalOnlyData ||
                inspection.hasDirtyTrackedFiles ||
                inspection.hasUntrackedFiles;
              const remotelyRecoverable =
                inspection.remotelyRecoverable === true ||
                inspection.isMergedIntoBase === true;
              if (hasLocalData || !remotelyRecoverable) {
                const inspectionStartedAt = now().getTime();
                const keepReason = hasLocalData ? "local_data" as const : "unmerged" as const;
                const checks = priorHold?.reason === keepReason && priorHold.fingerprint === holdFingerprint
                  && priorHold.headSha === inspection.headSha ? priorHold.checks + 1 : 1;
                const recheckAt = inspectionStartedAt + PLUGIN_WORKSPACE_IDLE_HOLD_RECHECK_MS;
                const hold: TerminalWorkspaceHold = {
                  generation,
                  fingerprint: holdFingerprint,
                  reason: keepReason,
                  headSha: inspection.headSha,
                  checks,
                  checkedAt: new Date(inspectionStartedAt).toISOString(),
                  recheckAt: new Date(recheckAt).toISOString(),
                };
                await recordTerminalWorkspaceHold(db, workspace.id, hold);
                await settleTerminalWorkspaceRetry(workspace);
                terminalWorkspaceDeadlines.set(workspace.id, recheckAt);
                result.skippedUndelivered += 1;
                return true;
              }
              if (workspace.metadata?.[TERMINAL_WORKSPACE_HOLD_KEY] !== undefined) {
                await clearTerminalWorkspaceHold(db, workspace.id);
                const metadata = { ...workspace.metadata };
                delete metadata[TERMINAL_WORKSPACE_HOLD_KEY];
                workspace = { ...workspace, metadata };
              }
              expectedHeadSha = inspection.headSha;
            }
            const cleanup = await cleanupTerminalWorkspace(workspace, expectedHeadSha, generation);
            if (cleanup.skippedReopened) result.skippedReopened += 1;
            else if (!cleanup.cleaned) result.cleanupFailed += 1;
            else {
              result.archived += 1;
              terminalWorkspaceDeadlines.delete(workspace.id);
              await settleTerminalWorkspaceRetry(workspace);
            }
          } catch (error) {
            result.cleanupFailed += 1;
            await backOffTerminalWorkspace(workspace, terminalWorkspaceFailure(error));
            await markTerminalCleanupFailedFenced({
              workspaceId: workspace.id,
              capturedGeneration: generation,
              cleanupReason: `${reasonPrefix} | ${error instanceof Error ? error.message : String(error)}`,
            });
            logger.warn({ err: error, executionWorkspaceId: workspace.id }, "idle-expired plugin workspace storage cleanup remains pending");
          }
          return true;
        }
        if (pluginWorkspaceIdleExpirationMs === null
          || reopenPending
          || (workspace.status !== "active" && workspace.status !== "idle")
          || workspace.closedAt !== null
          || workspace.mode !== "isolated_workspace"
          || workspace.strategyType !== "git_worktree"
          || !readWorkspaceProviderBinding(workspace.metadata)
          || workspace.metadata?.workspaceProviderRemoval) {
          return false;
        }
        const lastActivityMs = Math.max(workspace.lastUsedAt.getTime(), workspace.updatedAt.getTime());
        const idleDueAt = lastActivityMs + pluginWorkspaceIdleExpirationMs;
        if (idleDueAt > now().getTime()) {
          terminalWorkspaceDeadlines.set(workspace.id, idleDueAt);
          return false;
        }
        const retry = readTerminalWorkspaceRetry(workspace.metadata, generation);
        if (retry && Date.parse(retry.retryAt) > now().getTime()) {
          terminalWorkspaceDeadlines.set(workspace.id, Date.parse(retry.retryAt));
          result.skippedBackoff += 1;
          return true;
        }
        workspace = await releaseEndedTerminalHold(workspace);
        const holdFingerprint = idlePluginHoldFingerprint(workspace);
        const priorHold = readTerminalWorkspaceHold(workspace.metadata, generation);
        if (priorHold && priorHold.fingerprint === holdFingerprint
          && priorHold.recheckAt !== null && Date.parse(priorHold.recheckAt) > now().getTime()) {
          terminalWorkspaceDeadlines.set(workspace.id, Date.parse(priorHold.recheckAt));
          result.skippedBackoff += 1;
          return true;
        }
        if (pageActiveRunWorkspaces.has(workspace.id) || pagePluginActiveHolderWorkspaces.has(workspace.id)) {
          result.skippedActiveRun += 1;
          terminalWorkspaceDeadlines.delete(workspace.id);
          return true;
        }
        if (pluginIdlePruneBudget <= 0) {
          terminalWorkspaceDeadlines.set(workspace.id, now().getTime());
          return true;
        }
        pluginIdlePruneBudget -= 1;
        const inspectionStartedAt = now().getTime();
        let inspection: Awaited<ReturnType<typeof inspectPluginWorkspace>>;
        try {
          inspection = await inspectPluginWorkspace(db, opts.pluginWorkerManager, workspace);
        } catch (error) {
          await backOffTerminalWorkspace(workspace, terminalWorkspaceFailure(error));
          result.skippedUndelivered += 1;
          return true;
        }
        const hasLocalData =
          inspection.hasLocalOnlyData ||
          inspection.hasDirtyTrackedFiles ||
          inspection.hasUntrackedFiles;
        const remotelyRecoverable =
          inspection.remotelyRecoverable === true ||
          inspection.isMergedIntoBase === true;
        if (hasLocalData || !remotelyRecoverable) {
          // Plugin workspaces do not support restore-point snapshots yet.
          // Preserve dirty or unpushed work and back off re-inspection for 24h.
          const keepReason = hasLocalData ? "local_data" as const : "unmerged" as const;
          const checks = priorHold?.reason === keepReason && priorHold.fingerprint === holdFingerprint
            && priorHold.headSha === inspection.headSha ? priorHold.checks + 1 : 1;
          const recheckAt = inspectionStartedAt + PLUGIN_WORKSPACE_IDLE_HOLD_RECHECK_MS;
          const hold: TerminalWorkspaceHold = {
            generation,
            fingerprint: holdFingerprint,
            reason: keepReason,
            headSha: inspection.headSha,
            checks,
            checkedAt: new Date(inspectionStartedAt).toISOString(),
            recheckAt: new Date(recheckAt).toISOString(),
          };
          await recordTerminalWorkspaceHold(db, workspace.id, hold);
          await settleTerminalWorkspaceRetry(workspace);
          terminalWorkspaceDeadlines.set(workspace.id, recheckAt);
          result.skippedUndelivered += 1;
          return true;
        }
        if (workspace.metadata?.[TERMINAL_WORKSPACE_HOLD_KEY] !== undefined) {
          await clearTerminalWorkspaceHold(db, workspace.id);
          const metadata = { ...workspace.metadata };
          delete metadata[TERMINAL_WORKSPACE_HOLD_KEY];
          workspace = { ...workspace, metadata };
        }
        result.eligible += 1;
        const closedAt = now();
        const idleCutoff = new Date(closedAt.getTime() - pluginWorkspaceIdleExpirationMs);
        const archivedMetadata = bumpExecutionWorkspaceLifecycleGeneration(
          workspace.metadata as Record<string, unknown> | null,
        );
        const archived = await withExecutionWorkspaceLifecycleLock(db, workspace.id, async (tx) => {
          return tx
            .update(executionWorkspaces)
            .set({
              status: "archived",
              closedAt,
              cleanupEligibleAt: workspace.cleanupEligibleAt ?? closedAt,
              cleanupReason: PLUGIN_WORKSPACE_IDLE_EXPIRATION_REASON,
              metadata: archivedMetadata,
              updatedAt: closedAt,
            })
            .where(and(
              eq(executionWorkspaces.id, workspace.id),
              eq(executionWorkspaces.companyId, workspace.companyId),
              eq(executionWorkspaces.providerType, "plugin"),
              inArray(executionWorkspaces.status, ["active", "idle"]),
              isNull(executionWorkspaces.closedAt),
              lte(executionWorkspaces.lastUsedAt, idleCutoff),
              lte(executionWorkspaces.updatedAt, idleCutoff),
              sql<boolean>`coalesce((${executionWorkspaces.metadata}->>${EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY})::int, 0) = ${generation}`,
              sql<boolean>`(${executionWorkspaces.metadata} ->> ${EXECUTION_WORKSPACE_REOPEN_PENDING_METADATA_KEY}) IS DISTINCT FROM 'true'`,
              sql<boolean>`NOT EXISTS (
                SELECT 1
                FROM ${issues} linked_issue
                JOIN ${heartbeatRuns} live_run
                  ON live_run.id = linked_issue.checkout_run_id
                  OR live_run.id = linked_issue.execution_run_id
                WHERE linked_issue.company_id = ${workspace.companyId}
                  AND (
                    linked_issue.execution_workspace_id = ${workspace.id}
                    OR linked_issue.id = ${workspace.sourceIssueId}
                  )
                  AND live_run.company_id = ${workspace.companyId}
                  AND live_run.status IN ('queued', 'running')
              )`,
              sql<boolean>`NOT EXISTS (
                SELECT 1
                FROM ${heartbeatRuns} live_run
                WHERE live_run.company_id = ${workspace.companyId}
                  AND live_run.status IN ('queued', 'running')
                  AND (
                    live_run.issue_id = ${workspace.sourceIssueId}
                    OR live_run.native_issue_id = ${workspace.sourceIssueId}
                    OR live_run.issue_id IN (
                      SELECT id FROM ${issues}
                      WHERE company_id = ${workspace.companyId}
                        AND execution_workspace_id = ${workspace.id}
                    )
                    OR live_run.native_issue_id IN (
                      SELECT id FROM ${issues}
                      WHERE company_id = ${workspace.companyId}
                        AND execution_workspace_id = ${workspace.id}
                    )
                    OR (
                      live_run.context_snapshot ? 'executionWorkspaceId'
                      AND live_run.context_snapshot ->> 'executionWorkspaceId' = ${workspace.id}
                    )
                  )
              )`,
              sql<boolean>`NOT EXISTS (
                SELECT 1
                FROM ${environmentLeases} lease
                WHERE lease.company_id = ${workspace.companyId}
                  AND lease.execution_workspace_id = ${workspace.id}
                  AND (lease.released_at IS NULL OR lease.status IN ('active', 'pending_cleanup') OR lease.cleanup_status = 'failed')
              )`,
              sql<boolean>`NOT EXISTS (
                SELECT 1
                FROM ${workspaceOperations} op
                WHERE op.company_id = ${workspace.companyId}
                  AND op.execution_workspace_id = ${workspace.id}
                  AND op.status IN ('pending', 'running')
              )`,
              sql<boolean>`NOT EXISTS (
                SELECT 1
                FROM ${workspaceRuntimeServices} svc
                WHERE svc.company_id = ${workspace.companyId}
                  AND svc.execution_workspace_id = ${workspace.id}
                  AND svc.status <> 'stopped'
              )`,
            ))
            .returning()
            .then((rows) => rows[0] ?? null);
        });
        if (!archived) {
          result.skippedRace += 1;
          return true;
        }
        terminalWorkspaceDeadlines.delete(workspace.id);
        await logActivity(db, {
          companyId: archived.companyId,
          actorType: "system",
          actorId: "workspace_terminality_reaper",
          action: "execution_workspace.idle_expired_archived",
          entityType: "execution_workspace",
          entityId: archived.id,
          details: {
            sourceIssueId: archived.sourceIssueId,
            cleanupEligibleAt: archived.cleanupEligibleAt?.toISOString() ?? null,
            cleanupReason: PLUGIN_WORKSPACE_IDLE_EXPIRATION_REASON,
          },
        });
        const capturedGeneration = readExecutionWorkspaceLifecycleGeneration(
          archived.metadata as Record<string, unknown> | null,
        );
        try {
          const cleanup = await cleanupTerminalWorkspace(archived, inspection.headSha, capturedGeneration);
          if (cleanup.skippedReopened) result.skippedReopened += 1;
          else if (!cleanup.cleaned) result.cleanupFailed += 1;
          else {
            result.archived += 1;
            await settleTerminalWorkspaceRetry(archived);
          }
        } catch (error) {
          result.cleanupFailed += 1;
          await backOffTerminalWorkspace(archived, terminalWorkspaceFailure(error));
          const failure = error instanceof Error ? error.message : String(error);
          await markTerminalCleanupFailedFenced({
            workspaceId: archived.id,
            capturedGeneration,
            cleanupReason: `${PLUGIN_WORKSPACE_IDLE_EXPIRATION_REASON} | ${failure}`,
          });
          await logActivity(db, {
            companyId: archived.companyId,
            actorType: "system",
            actorId: "workspace_terminality_reaper",
            action: "execution_workspace.idle_expired_cleanup_failed",
            entityType: "execution_workspace",
            entityId: archived.id,
            details: { sourceIssueId: archived.sourceIssueId, failure },
          });
        }
        return true;
      };
      const expireTaskDirectory = async (workspace: ExecutionWorkspaceRow, notBefore: Date) => {
        const settings = opts.taskDirectoryRetention!;
        const skipped = taskDirectoryRowSkips.get(workspace.id);
        if (skipped && skipped.updatedAt === workspace.updatedAt.getTime() && (skipped.retryAt === null || skipped.retryAt > now().getTime())) {
          if (skipped.retryAt !== null) terminalWorkspaceDeadlines.set(workspace.id, skipped.retryAt);
          return;
        }
        if (taskDirectoryBudget <= 0) {
          terminalWorkspaceDeadlines.set(workspace.id, now().getTime());
          return;
        }
        taskDirectoryBudget -= 1;
        const expiration = await expireIsolatedTaskDirectory(db, workspace, { dryRun: settings.dryRun, now: now(), notBefore, signal,
          beforeDelete: opts.beforeTerminalWorkspaceCleanup,
          restorePoint: opts.gitRestorePoints ? { storage: opts.gitRestorePoints.storage, keyDurable: opts.gitRestorePoints.keyDurable } : undefined });
        if (expiration.candidate) result.eligible += 1;
        if (expiration.expired) result.archived += 1;
        const retryAt = !expiration.expired && isRetryableTaskDirectorySkip(expiration.skipReason) ? now().getTime() + TASK_DIRECTORY_RETRY_MS : null;
        if (retryAt !== null) terminalWorkspaceDeadlines.set(workspace.id, retryAt);
        else terminalWorkspaceDeadlines.delete(workspace.id);
        if (expiration.expired) taskDirectoryRowSkips.delete(workspace.id);
        else remember(taskDirectoryRowSkips, workspace.id, { updatedAt: workspace.updatedAt.getTime(), retryAt, issueId: workspace.sourceIssueId });
        logger.info({ event: "execution_workspace.task_directory_retention", executionWorkspaceId: workspace.id,
          companyId: workspace.companyId, sourceIssueId: workspace.sourceIssueId, dryRun: settings.dryRun,
          outcome: expiration.expired ? "removed" : settings.dryRun && expiration.candidate ? "dry_run" : "skipped", ...expiration },
        "Isolated task directory retention inspected");
      };

      for (const candidate of candidates) {
        signal?.throwIfAborted();
        let workspace = await releaseEndedTerminalHold(candidate.workspace);
        // Trash deletion is part of compaction, so a sweep that skips compaction
        // also leaves leftover trash for a later sweep.
        if (options.compact !== false) await purgeCompactionTrashIfDue(workspace);
        else deferCompactionTrashPurge(workspace);
        if (workspace.providerType === "plugin" && workspace.providerRef === null
          && isClosedExecutionWorkspaceStatus(workspace.status) && workspace.metadata?.workspaceProviderRemoval) {
          const retry = readTerminalWorkspaceRetry(workspace.metadata, readExecutionWorkspaceLifecycleGeneration(workspace.metadata));
          if (retry && Date.parse(retry.retryAt) > now().getTime()) {
            terminalWorkspaceDeadlines.set(workspace.id, Date.parse(retry.retryAt));
            result.skippedBackoff += 1;
            continue;
          }
          try {
            if (await cleanupPendingPluginWorkspaceReservation(workspace)) {
              result.eligible += 1;
              result.archived += 1;
              terminalWorkspaceDeadlines.delete(workspace.id);
              await settleTerminalWorkspaceRetry(workspace);
            } else {
              result.skippedActiveRun += 1;
              terminalWorkspaceDeadlines.set(workspace.id, now().getTime() + TERMINAL_WORKSPACE_RETRY_MS);
            }
          } catch (error) {
            result.cleanupFailed += 1;
            await backOffTerminalWorkspace(workspace, terminalWorkspaceFailure(error));
          }
          continue;
        }
        if (opts.gitCacheExpirationEnabled && opts.isolatedSourceRehomeEnabled
          && (isIsolatedRepositoryRehomeCandidate(workspace) || hasPendingIsolatedRepositoryRehomeCleanup(workspace))) {
          const dueAt = isolatedRehomeNotBefore.get(workspace.id) ?? 0;
          if (dueAt > now().getTime()) isolatedRehomeDeadlines.set(workspace.id, dueAt);
          else {
            const dryRun = opts.isolatedSourceRehomeDryRun ?? false;
            const rehome = await rehomeIsolatedRepositoryWorkspace(db, workspace, { dryRun, now: now(), signal });
            logger.info({ event: "execution_workspace.isolated_source_rehome", executionWorkspaceId: workspace.id,
              companyId: workspace.companyId, dryRun, ...rehome }, "Isolated repository source re-home inspected");
            const [after] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspace.id));
            if (after && (isIsolatedRepositoryRehomeCandidate(after) || hasPendingIsolatedRepositoryRehomeCleanup(after))) {
              if (isolatedRehomeNotBefore.size >= 4096) isolatedRehomeNotBefore.delete(isolatedRehomeNotBefore.keys().next().value!);
              const retryAt = now().getTime() + ISOLATED_REHOME_RETRY_MS;
              isolatedRehomeNotBefore.set(workspace.id, retryAt);
              isolatedRehomeDeadlines.set(workspace.id, retryAt);
            } else {
              isolatedRehomeNotBefore.delete(workspace.id);
              isolatedRehomeDeadlines.delete(workspace.id);
            }
            if (!after) continue;
            workspace = after;
          }
          if (isClosedExecutionWorkspaceStatus(workspace.status) && !hasPendingGitExpiration(workspace)) continue;
        }
        if (opts.nestedCloneMigrationEnabled && workspace.providerType !== "plugin" && !readRemoteWorkspaceAuthority(workspace.metadata)
          && (isNestedCloneMigrationCandidate(workspace) || hasPendingNestedCloneMigration(workspace))) {
          const nestedOnly = isClosedExecutionWorkspaceStatus(workspace.status) && !hasPendingGitExpiration(workspace)
            && !hasPendingIsolatedRepositoryRehomeCleanup(workspace);
          const notBefore = nestedCloneMigrationNotBefore.get(workspace.id) ?? 0;
          if (notBefore > now().getTime()) {
            const retryAt = nestedCloneMigrationRetryAt.get(workspace.id);
            if (retryAt !== undefined) nestedCloneMigrationDeadlines.set(workspace.id, retryAt);
          } else {
            const listed = await listNestedCloneMigrationNames(db, workspace).catch(() => [] as string[]);
            const batch = nextNestedCloneMigrationBatch(listed, pendingNestedCloneMigrationNames(workspace),
              nestedCloneMigrationRotations.get(workspace.id));
            const names = batch.names;
            if (nestedCloneMigrationRotations.size >= 4096) nestedCloneMigrationRotations.delete(nestedCloneMigrationRotations.keys().next().value!);
            nestedCloneMigrationRotations.set(workspace.id, batch.rotation);
            const dryRun = opts.nestedCloneMigrationDryRun ?? false;
            let remaining = batch.overflow, retry = batch.retryOverflow && !dryRun;
            for (const name of names) {
              const migration = await migrateNestedRepositoryClone(db, workspace, name, { dryRun, signal });
              logger.info({ event: "execution_workspace.nested_clone_migration", executionWorkspaceId: workspace.id,
                companyId: workspace.companyId, dryRun, ...migration }, "Nested repository clone migration inspected");
              if (migration.outcome !== "migrated" && migration.outcome !== "recovered") remaining = true;
              else nestedCloneMigrationRotations.set(workspace.id, { ...batch.rotation, exhausted: null });
              if (!dryRun && migration.reason && NESTED_CLONE_MIGRATION_RETRY_REASONS.has(migration.reason)) retry = true;
            }
            const [after] = names.length > 0 ? await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspace.id)) : [workspace];
            if (!dryRun && after && hasPendingNestedCloneMigration(after)) retry = true;
            // The retry gate and advertised deadline describe one obligation.
            // An early inspection must not move it by reading the clock again.
            const retryAt = now().getTime() + ISOLATED_REHOME_RETRY_MS;
            if (remaining) {
              if (nestedCloneMigrationNotBefore.size >= 4096) nestedCloneMigrationNotBefore.delete(nestedCloneMigrationNotBefore.keys().next().value!);
              nestedCloneMigrationNotBefore.set(workspace.id, retryAt);
            } else nestedCloneMigrationNotBefore.delete(workspace.id);
            if (retry) {
              if (nestedCloneMigrationRetryAt.size >= 4096) nestedCloneMigrationRetryAt.delete(nestedCloneMigrationRetryAt.keys().next().value!);
              nestedCloneMigrationRetryAt.set(workspace.id, retryAt);
              nestedCloneMigrationDeadlines.set(workspace.id, retryAt);
            } else {
              nestedCloneMigrationRetryAt.delete(workspace.id);
              nestedCloneMigrationDeadlines.delete(workspace.id);
            }
            if (!after) continue;
            workspace = after;
          }
          if (nestedOnly) continue;
        }
        if (opts.taskDirectoryRetention && hasPendingTaskDirectoryRetention(workspace)) {
          await expireTaskDirectory(workspace, now());
          continue;
        }
        const issueTree = workspace.sourceIssueId === candidate.workspace.sourceIssueId
          ? pageIssueTrees.get(workspace.id) ?? await listWorkspaceIssueTree(workspace) : await listWorkspaceIssueTree(workspace);
        const sourceIssue = issueTree.find((issue) => issue.id === workspace.sourceIssueId);
        const reopenPending = metadataHasReopenPendingConsumption(
          workspace.metadata as Record<string, unknown> | null,
        );
        if (reopenPending) terminalWorkspaceDeadlines.set(workspace.id, now().getTime());
        const treeOpen = issueTree.some(issue => !TERMINAL_ISSUE_STATUSES.has(issue.status));
        const remoteWorkspace = readRemoteWorkspaceAuthority(workspace.metadata);
        const gitExpirationCandidate = workspace.providerType !== "plugin" && !remoteWorkspace && Boolean(opts.gitCacheExpirationEnabled)
          && (hasPendingGitExpiration(workspace) || (workspace.mode === "isolated_workspace" && workspace.strategyType === "git_worktree"));
        const usingIssueIds = sourceIssue && gitExpirationCandidate && !reopenPending
          && TERMINAL_ISSUE_STATUSES.has(sourceIssue.status)
          ? await listIssuesUsingGitWorkspace(db, workspace, issueTree.map(issue => issue.id)) : null;
        const expirationTree = usingIssueIds ? issueTree.filter(issue => usingIssueIds.has(issue.id)) : issueTree;
        if (!sourceIssue || expirationTree.some(issue => !TERMINAL_ISSUE_STATUSES.has(issue.status))) {
          if (reopenPending) {
            await clearReopenPendingConsumptionUnderLock(workspace.id, { sweepOwned: true,
              expectedGeneration: readExecutionWorkspaceLifecycleGeneration(
                workspace.metadata as Record<string, unknown> | null,
              ),
            });
          }
          const idleMs = opts.gitRestorePoints?.idleMs;
          const pendingExpiration = opts.gitCacheExpirationEnabled && workspace.providerType !== "plugin" && !remoteWorkspace && hasPendingGitExpiration(workspace);
          if (pendingExpiration || (sourceIssue && idleMs && !reopenPending && opts.gitCacheExpirationEnabled && workspace.providerType !== "plugin" && !remoteWorkspace
            && !isClosedExecutionWorkspaceStatus(workspace.status)
            && workspace.mode === "isolated_workspace" && workspace.strategyType === "git_worktree")) {
            const lastActivityAt = pendingExpiration ? null : await gitWorkspaceLastActivityAt(db, workspace);
            const idleDueAt = pendingExpiration ? now().getTime() : (lastActivityAt?.getTime() ?? 0) + idleMs!;
            if (idleDueAt <= now().getTime()) {
              const expiration = await expireReconstructableGitWorkspace(db, workspace, {
                dryRun: opts.gitCacheExpirationDryRun ?? false, expireBase: opts.gitBaseExpirationEnabled ?? false,
                now: now(), signal, beforeDelete: opts.beforeTerminalWorkspaceCleanup,
                idleCutoff: idleMs ? new Date(now().getTime() - idleMs) : undefined,
                restorePoint: opts.gitRestorePoints ? { storage: opts.gitRestorePoints.storage, notBefore: new Date(idleDueAt),
                  keyDurable: opts.gitRestorePoints.keyDurable } : undefined,
              });
              if (expiration.candidate) result.eligible += 1;
              if (expiration.expired) result.archived += 1;
              const [after] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspace.id));
              if (!expiration.expired || (after && hasPendingGitExpiration(after))) {
                terminalWorkspaceDeadlines.set(workspace.id, now().getTime() + 60 * 60 * 1000);
              }
              logger.info({ event: "execution_workspace.git_cache_expiration", executionWorkspaceId: workspace.id,
                companyId: workspace.companyId, dryRun: opts.gitCacheExpirationDryRun ?? false, idle: true, ...expiration },
              "Git workspace cache expiration inspected");
              continue;
            }
            terminalWorkspaceDeadlines.set(workspace.id, idleDueAt);
          }
          if (await pruneNonTerminalPluginWorkspace(workspace, reopenPending)) continue;
          result.skippedNonTerminalTree += 1;
          continue;
        }
        const expirationTerminalAt = Math.max(...expirationTree.map(issue => issueTerminalTimestamp(issue)!.getTime()));
        const latestTerminalAt = treeOpen ? expirationTerminalAt : Math.max(...issueTree.map(issue => issueTerminalTimestamp(issue)!.getTime()));
        // Compaction runs once per terminal cycle, after its own delay and
        // before the archive cooldown, so a workspace the reaper cannot archive
        // yet (or ever) stops holding regenerable files.
        const compactionPending = workspaceCompactionDelayMs !== null
          && !treeOpen
          && !isClosedExecutionWorkspaceStatus(workspace.status)
          && !reopenPending
          && compactedTerminalAt.get(workspace.id) !== latestTerminalAt;
        const compactionDueAt = latestTerminalAt + (workspaceCompactionDelayMs ?? 0);
        const archiveDueAt = latestTerminalAt + workspaceReaperCooldownMs;
        // When compaction next needs a look: its due time, or a later retry when
        // a busy task directory defers it.
        let compactionNextAt = compactionDueAt;
        terminalWorkspaceDeadlines.set(workspace.id, reopenPending ? now().getTime()
          : compactionPending ? Math.min(compactionDueAt, archiveDueAt) : archiveDueAt);
        if (compactionPending && options.compact !== false && compactionDueAt <= now().getTime()) {
          try {
            const outcome = await compactTerminalWorkspace(workspace, signal);
            if (outcome === "compacted") result.compacted += 1;
            if (outcome === "scan_limit_exceeded") result.compactionSkipped += 1;
            if (outcome !== "busy") {
              if (compactedTerminalAt.size >= 4096) compactedTerminalAt.delete(compactedTerminalAt.keys().next().value!);
              compactedTerminalAt.set(workspace.id, latestTerminalAt);
              terminalWorkspaceDeadlines.set(workspace.id, archiveDueAt);
            } else if (mayBeIsolatedTaskDirectoryWorkspace(workspace)) {
              // A task directory stays busy while its consumer check fails,
              // which can last a day after closure. Check again later.
              compactionNextAt = now().getTime() + TASK_DIRECTORY_RETRY_MS;
              terminalWorkspaceDeadlines.set(workspace.id, compactionNextAt);
            }
          } catch (error) {
            if (signal?.aborted) throw error;
            result.compactionFailed += 1;
            logger.warn(
              { err: error, executionWorkspaceId: workspace.id, sourceIssueId: workspace.sourceIssueId },
              "terminal workspace compaction failed; a later sweep retries",
            );
          }
        }
        // Retention runs after compaction, so a task directory too large to save
        // still loses its regenerable files while it waits or is kept.
        if (opts.taskDirectoryRetention && !treeOpen && !reopenPending && !isClosedExecutionWorkspaceStatus(workspace.status)
          && mayBeIsolatedTaskDirectoryWorkspace(workspace) && await isIsolatedTaskDirectoryWorkspace(workspace)) {
          const dueAt = latestTerminalAt + opts.taskDirectoryRetention.terminalDelayMs;
          const compactionWaiting = compactionPending && compactedTerminalAt.get(workspace.id) !== latestTerminalAt;
          if (dueAt > now().getTime()) {
            terminalWorkspaceDeadlines.set(workspace.id, compactionWaiting ? Math.min(dueAt, compactionNextAt) : dueAt);
            result.skippedCooldown += 1;
          } else await expireTaskDirectory(workspace, new Date(dueAt));
          continue;
        }
        if (gitExpirationCandidate) {
          const expiration = await expireReconstructableGitWorkspace(db, workspace, {
            dryRun: opts.gitCacheExpirationDryRun ?? false, expireBase: opts.gitBaseExpirationEnabled ?? false,
            now: now(), signal, beforeDelete: opts.beforeTerminalWorkspaceCleanup,
            restorePoint: opts.gitRestorePoints ? {
              storage: opts.gitRestorePoints.storage,
              notBefore: new Date(expirationTerminalAt + opts.gitRestorePoints.terminalDelayMs),
              keyDurable: opts.gitRestorePoints.keyDurable,
            } : undefined,
          });
          const expirationDueAt = now().getTime() + 60 * 60 * 1000;
          terminalWorkspaceDeadlines.set(workspace.id,
            compactionPending && compactedTerminalAt.get(workspace.id) !== latestTerminalAt
              ? Math.min(expirationDueAt, compactionDueAt) : expirationDueAt);
          if (expiration.candidate) result.eligible += 1;
          if (expiration.expired) result.archived += 1;
          logger.info({ event: "execution_workspace.git_cache_expiration", executionWorkspaceId: workspace.id,
            companyId: workspace.companyId, dryRun: opts.gitCacheExpirationDryRun ?? false, ...expiration },
          "Git workspace cache expiration inspected");
          continue;
        }
        if (workspaceReaperCooldownMs > 0 && latestTerminalAt + workspaceReaperCooldownMs > now().getTime()) {
          result.skippedCooldown += 1;
          continue;
        }
        const terminalRetry = readTerminalWorkspaceRetry(workspace.metadata, readExecutionWorkspaceLifecycleGeneration(workspace.metadata));
        if (terminalRetry && Date.parse(terminalRetry.retryAt) > now().getTime()) {
          terminalWorkspaceDeadlines.set(workspace.id, Date.parse(terminalRetry.retryAt));
          result.skippedBackoff += 1;
          continue;
        }
        if (pageActiveRunWorkspaces.has(workspace.id)) {
          if (reopenPending) result.skippedReopened += 1;
          else result.skippedActiveRun += 1;
          terminalWorkspaceDeadlines.delete(workspace.id);
          continue;
        }
        if (remoteWorkspace && isClosedExecutionWorkspaceStatus(workspace.status)) {
          const generation = readExecutionWorkspaceLifecycleGeneration(workspace.metadata);
          try {
            const cleanup = await cleanupTerminalWorkspace(workspace, null, generation);
            if (cleanup.skippedReopened) result.skippedReopened += 1;
            else if (!cleanup.cleaned) result.cleanupFailed += 1;
            else { result.archived += 1; terminalWorkspaceDeadlines.delete(workspace.id); await settleTerminalWorkspaceRetry(workspace); }
          } catch (error) {
            result.cleanupFailed += 1;
            await backOffTerminalWorkspace(workspace, terminalWorkspaceFailure(error));
            await markTerminalCleanupFailedFenced({ workspaceId: workspace.id, capturedGeneration: generation,
              cleanupReason: `${ISSUE_TERMINAL_WORKSPACE_CLEANUP_REASON} | ${error instanceof Error ? error.message : String(error)}` });
          }
          continue;
        }
        let deliveryCandidate: Awaited<ReturnType<typeof workspaceDeliveryCandidate>> = null;
        let deliveryProof: Extract<GitHubWorkspaceDeliveryResult, { status: "delivered" }> | undefined;
        if (workspace.providerType === "plugin" && !reopenPending
          && !workspace.metadata?.workspaceProviderRemoval && !workspace.metadata?.workspaceProviderRestoration) {
          try {
            if (!(await pluginWorkspaceSupportsMergeAncestry(db, opts.pluginWorkerManager, workspace))) {
              deliveryCandidate = await workspaceDeliveryCandidate(workspace);
              if (!deliveryCandidate) {
                result.skippedUndelivered += 1;
                if (compactionPending && compactedTerminalAt.get(workspace.id) !== latestTerminalAt)
                  terminalWorkspaceDeadlines.set(workspace.id, compactionDueAt);
                else terminalWorkspaceDeadlines.delete(workspace.id);
                continue;
              }
            }
          } catch {
            result.skippedUndelivered += 1;
            continue;
          }
        }
        if (deliveryCandidate && options.allowRemoteDeliveryChecks === false) {
          result.skippedBackoff += 1;
          continue;
        }
        // Each inspection of a provider workspace is a provider operation. Skip
        // it while an earlier inspection kept the workspace and nothing that
        // could change that answer has changed.
        const pendingCompactionAt = compactionPending && compactedTerminalAt.get(workspace.id) !== latestTerminalAt ? compactionDueAt : null;
        const holdGeneration = readExecutionWorkspaceLifecycleGeneration(workspace.metadata);
        const holdFingerprint = workspace.providerType === "plugin" && !reopenPending
          && !workspace.metadata?.workspaceProviderRemoval && !workspace.metadata?.workspaceProviderRestoration
          ? terminalHoldFingerprint(workspace, issueTree, deliveryCandidate) : null;
        const priorHold = holdFingerprint ? readTerminalWorkspaceHold(workspace.metadata, holdGeneration) : null;
        if (priorHold && priorHold.fingerprint === holdFingerprint
          && (priorHold.recheckAt === null || Date.parse(priorHold.recheckAt) > now().getTime())) {
          setTerminalWorkspaceDeadline(workspace.id, priorHold.recheckAt === null ? null : Date.parse(priorHold.recheckAt), pendingCompactionAt);
          result.skippedBackoff += 1;
          continue;
        }
        if (opts.terminalWorkspaceInspectionBackoffMs) {
          const revision = createHash("sha256").update(JSON.stringify([
            workspace.updatedAt, workspace.metadata,
            [...issueTree].sort((a, b) => a.id.localeCompare(b.id)),
          ])).digest("hex");
          const previous = terminalInspections.get(workspace.id);
          if (previous?.revision === revision && (previous.parked || previous.nextAt > now().getTime())) {
            if (previous.parked) {
              if (compactionPending && compactedTerminalAt.get(workspace.id) !== latestTerminalAt)
                terminalWorkspaceDeadlines.set(workspace.id, compactionDueAt);
              else terminalWorkspaceDeadlines.delete(workspace.id);
            }
            result.skippedBackoff += 1;
            continue;
          }
          if (terminalInspections.size >= 256) terminalInspections.delete(terminalInspections.keys().next().value!);
          terminalInspections.set(workspace.id, {
            revision, issueIds: new Set(issueTree.map(issue => issue.id)),
            nextAt: now().getTime() + opts.terminalWorkspaceInspectionBackoffMs,
          });
        }
        if (deliveryCandidate) {
          try {
            const proof = await resolveWorkspaceDelivery({ companyId: workspace.companyId, repoUrl: workspace.repoUrl,
              headSha: deliveryCandidate.headSha, destinationRef: deliveryCandidate.destinationRef, projectSource: deliveryCandidate.projectSource,
              pullRequests: await listDeliveryPullRequestReferences(workspace) });
            if (proof.status !== "delivered" || proof.headSha !== deliveryCandidate.headSha) {
              result.skippedUndelivered += 1;
              if (proof.status === "unknown" && ["unsupported_source_or_destination", "unsupported_destination_ref"].includes(proof.reason)) {
                const inspection = terminalInspections.get(workspace.id);
                if (inspection) inspection.parked = true;
                if (compactionPending && compactedTerminalAt.get(workspace.id) !== latestTerminalAt)
                  terminalWorkspaceDeadlines.set(workspace.id, compactionDueAt);
                else terminalWorkspaceDeadlines.delete(workspace.id);
              }
              continue;
            }
            deliveryProof = proof;
          } catch {
            result.skippedUndelivered += 1;
            continue;
          }
        }
        const recoveryPullRequest = deliveryProof?.evidence.kind === "merged_pr"
          ? { number: deliveryProof.evidence.number, headSha: deliveryProof.headSha } : undefined;
        const expectedDeliveryCandidate = deliveryCandidate;
        const expectedDeliveryProof = deliveryProof;
        const verifyDeliveryBeforeRemove = expectedDeliveryCandidate && expectedDeliveryProof ? async () => {
          const [current] = await db.select().from(executionWorkspaces).where(and(eq(executionWorkspaces.id, workspace.id),
            eq(executionWorkspaces.companyId, workspace.companyId)));
          const currentCandidate = current ? await workspaceDeliveryCandidate(current) : null;
          if (!current || current.repoUrl !== workspace.repoUrl || current.branchName !== workspace.branchName
            || current.providerRef !== workspace.providerRef || currentCandidate?.operationId !== expectedDeliveryCandidate.operationId
            || currentCandidate.headSha !== expectedDeliveryCandidate.headSha || currentCandidate.destinationRef !== expectedDeliveryCandidate.destinationRef
            || currentCandidate.projectSource.projectId !== expectedDeliveryCandidate.projectSource.projectId
            || currentCandidate.projectSource.workspaceId !== expectedDeliveryCandidate.projectSource.workspaceId)
            throw conflict("Workspace changed after delivery was verified");
          const freshProof = await resolveWorkspaceDelivery({ companyId: current.companyId, repoUrl: current.repoUrl,
            headSha: currentCandidate.headSha, destinationRef: currentCandidate.destinationRef, projectSource: currentCandidate.projectSource,
            pullRequests: await listDeliveryPullRequestReferences(current) });
          if (freshProof.status !== "delivered" || freshProof.headSha !== expectedDeliveryProof.headSha
            || freshProof.destinationRef !== expectedDeliveryProof.destinationRef || freshProof.evidence.kind !== expectedDeliveryProof.evidence.kind
            || (recoveryPullRequest && (freshProof.evidence.kind !== "merged_pr" || freshProof.evidence.number !== recoveryPullRequest.number)))
            throw conflict("Workspace delivery could not be confirmed before removal");
        } : undefined;
        const workspacePath = readNullableString(workspace.providerRef) ?? readNullableString(workspace.cwd);
        const createdByRuntime = workspace.providerType === "git_worktree"
          ? isRuntimeOwnedGitBranch(workspace.metadata)
          : workspace.metadata?.createdByRuntime === true;
        const readinessKey = workspace.providerType === "plugin" ? `plugin:${workspace.id}:${readExecutionWorkspaceLifecycleGeneration(workspace.metadata)}` : workspacePath
          ? JSON.stringify([workspace.companyId, workspacePath, workspace.baseRef, workspace.branchName, createdByRuntime])
          : `workspace:${workspace.id}`;
        let inspection = readinessByWorkingTree.get(readinessKey);
        const inspectionStartedAt = now().getTime();
        if (!inspection) {
          inspection = inspectWorkspace(toExecutionWorkspace(workspace), recoveryPullRequest);
          readinessByWorkingTree.set(readinessKey, inspection);
        }
        const inspected = await inspection;
        const { git, statusInspectionSucceeded } = inspected;
        if (!statusInspectionSucceeded) {
          if (remoteWorkspace) terminalWorkspaceDeadlines.delete(workspace.id);
          if ("failure" in inspected) await backOffTerminalWorkspace(workspace, inspected.failure);
          result.skippedUndelivered += 1;
          continue;
        }
        if (deliveryCandidate && (git?.headSha !== deliveryCandidate.headSha || git.branchName !== deliveryCandidate.branchName
          || (await workspaceDeliveryCandidate(workspace))?.operationId !== deliveryCandidate.operationId)) {
          result.skippedUndelivered += 1;
          continue;
        }
        const assessment = await assessDelivery(workspace, git, issueTree, deliveryProof);
        if (!assessment.sourceIssueTerminal || !assessment.subtreeTerminal) {
          if (reopenPending) {
            // The source issue left the terminal state, so the reopen transition
            // committed. Clear the reopen-pending flag under the lifecycle lock so
            // a later terminal cycle can archive the workspace again. Pass the
            // generation from this snapshot, so the clear skips a newer reopen that
            // raised the generation and installed its own fence after this read.
            await clearReopenPendingConsumptionUnderLock(workspace.id, { sweepOwned: true,
              expectedGeneration: readExecutionWorkspaceLifecycleGeneration(
                workspace.metadata as Record<string, unknown> | null,
              ),
            });
          }
          result.skippedNonTerminalTree += 1;
          continue;
        }
        const keepReason = assessment.workspaceDirty ? "local_data" as const
          : assessment.deliveryState !== "merged_via_pr" && assessment.deliveryState !== "merged_by_ancestry" ? "unmerged" as const : null;
        if (keepReason && workspace.metadata?.[TERMINAL_WORKSPACE_RETRY_KEY] !== undefined) {
          await settleTerminalWorkspaceRetry(workspace);
          const metadata = { ...workspace.metadata };
          delete metadata[TERMINAL_WORKSPACE_RETRY_KEY];
          workspace = { ...workspace, metadata };
        }
        if (keepReason && holdFingerprint) {
          const headSha = git?.headSha ?? null;
          const checks = priorHold?.reason === keepReason && priorHold.fingerprint === holdFingerprint && priorHold.headSha === headSha
            ? priorHold.checks + 1 : 1;
          const recheckAt = keepReason === "unmerged" ? inspectionStartedAt + terminalWorkspaceRecheckDelayMs(checks) : null;
          const hold: TerminalWorkspaceHold = { generation: holdGeneration, fingerprint: holdFingerprint, reason: keepReason, headSha, checks,
            checkedAt: new Date(inspectionStartedAt).toISOString(), recheckAt: recheckAt === null ? null : new Date(recheckAt).toISOString() };
          await recordTerminalWorkspaceHold(db, workspace.id, hold);
          setTerminalWorkspaceDeadline(workspace.id, recheckAt, pendingCompactionAt);
        }
        if (keepReason === "local_data") {
          result.skippedUndelivered += 1;
          continue;
        }
        if (keepReason === "unmerged") {
          if (remoteWorkspace) terminalWorkspaceDeadlines.delete(workspace.id);
          result.skippedUndelivered += 1;
          continue;
        }
        if (workspace.metadata?.[TERMINAL_WORKSPACE_HOLD_KEY] !== undefined) {
          await clearTerminalWorkspaceHold(db, workspace.id);
          const metadata = { ...workspace.metadata };
          delete metadata[TERMINAL_WORKSPACE_HOLD_KEY];
          workspace = { ...workspace, metadata };
        }
        // Hold the archive during the cooldown window. The anchor is the most
        // recent terminal timestamp across the issue tree. A person can reopen
        // the work inside this window. A cooldown of 0 disables the check, so the
        // reaper archives the workspace on the same sweep. The archive statement
        // below re-checks the same cutoff under the lifecycle lock, so the loop
        // check and the guarded statement agree.
        const cooldownCutoff = workspaceReaperCooldownMs > 0
          ? new Date(now().getTime() - workspaceReaperCooldownMs)
          : null;
        if (
          cooldownCutoff
          && assessment.cooldownAnchor
          && assessment.cooldownAnchor.getTime() > cooldownCutoff.getTime()
        ) {
          result.skippedCooldown += 1;
          continue;
        }
        if (reopenPending) {
          const pendingSince = readMetadataReopenPendingConsumptionSince(
            workspace.metadata as Record<string, unknown> | null,
          );
          const staleBefore = new Date(now().getTime() - STALE_REOPEN_PENDING_CONSUMPTION_GRACE_MS);
          const stranded =
            pendingSince === null
            || pendingSince.getTime() <= staleBefore.getTime();
          if (!stranded) {
            // A reopen published this workspace as active while the source issue
            // is still terminal, and the consuming request is still in flight. Do
            // not archive it now. The authoritative check is the NOT reopenPending
            // predicate in the archive statement below; this early skip avoids the
            // work when the snapshot already shows the flag.
            result.skippedReopened += 1;
            continue;
          }
          // The flag is older than the grace period, but age alone does not prove
          // the consuming request ended. An authorized request can run longer than
          // the grace period. A live consuming run still owns the fence, so keep it
          // and skip. This stops the sweep from clearing the fence of a slow request
          // that a later sweep would then archive and destroy under the request.
          if (await workspaceHasActiveRun(workspace)) {
            result.skippedReopened += 1;
            continue;
          }
          // The reopen-pending flag outlived its consumption window and no run owns
          // it. The consuming request ended without moving the issue out of the
          // terminal state, or the server exited before it cleared the flag. Clear
          // the stranded flag under the lifecycle lock so a later sweep can reclaim
          // the workspace. Keep the row active, so a retried resume can still reuse
          // the rebuilt worktree. Pass this snapshot's generation and re-confirm
          // staleness against the fresh row under the lock, so a newer reopen that
          // raised the generation or refreshed the timestamp keeps its live fence.
          const cleared = await clearReopenPendingConsumptionUnderLock(workspace.id, { sweepOwned: true,
            expectedGeneration: readExecutionWorkspaceLifecycleGeneration(
              workspace.metadata as Record<string, unknown> | null,
            ),
            requireStaleSinceBefore: staleBefore,
          });
          if (cleared) {
            result.clearedStaleReopenPending += 1;
            logger.info(
              {
                event: "execution_workspace.reopen",
                outcome: "stale_reopen_pending_cleared",
                executionWorkspaceId: workspace.id,
                sourceIssueId: workspace.sourceIssueId,
                pendingSince: pendingSince?.toISOString() ?? null,
              },
              "cleared a stranded reopen-pending flag on a terminal workspace",
            );
          }
          continue;
        }
        if (pageActiveRunWorkspaces.has(workspace.id)) {
          result.skippedActiveRun += 1;
          terminalWorkspaceDeadlines.delete(workspace.id);
          continue;
        }
        result.eligible += 1;
        if (workspace.providerType === "plugin" && isClosedExecutionWorkspaceStatus(workspace.status)) {
          const generation = readExecutionWorkspaceLifecycleGeneration(workspace.metadata);
          try {
            const cleanup = await cleanupTerminalWorkspace(workspace, assessment.workspaceHeadSha, generation, recoveryPullRequest, verifyDeliveryBeforeRemove);
            if (cleanup.skippedReopened) result.skippedReopened += 1;
            else if (!cleanup.cleaned) result.cleanupFailed += 1;
            else { result.archived += 1; terminalWorkspaceDeadlines.delete(workspace.id); await settleTerminalWorkspaceRetry(workspace); }
          } catch (error) {
            result.cleanupFailed += 1;
            await backOffTerminalWorkspace(workspace, terminalWorkspaceFailure(error));
            await markTerminalCleanupFailedFenced({ workspaceId: workspace.id, capturedGeneration: generation,
              cleanupReason: `${ISSUE_TERMINAL_WORKSPACE_CLEANUP_REASON} | ${error instanceof Error ? error.message : String(error)}` });
            logger.warn({ err: error, executionWorkspaceId: workspace.id }, "workspace storage cleanup remains pending");
          }
          continue;
        }
        const closedAt = now();
        // Raise the lifecycle generation on archive. The cleanup below captures
        // this generation and re-checks it before it deletes the worktree, so a
        // reopen that runs in between fences the cleanup off.
        const archivedMetadata = bumpExecutionWorkspaceLifecycleGeneration(
          workspace.metadata as Record<string, unknown> | null,
        );
        // Take the per-workspace lifecycle lock before the archive decision, so a
        // concurrent reopen cannot publish an active row between the predicate
        // checks and the archive write. The archive statement re-checks the
        // status, the terminal predicates, and the reopen-pending flag under the
        // lock, so it never archives a workspace that a reopen just restored.
        const archived = await withExecutionWorkspaceLifecycleLock(db, workspace.id, async (tx) => {
          return tx
            .update(executionWorkspaces)
            .set({
              status: "archived",
              closedAt,
              cleanupEligibleAt: workspace.cleanupEligibleAt ?? closedAt,
              cleanupReason: ISSUE_TERMINAL_WORKSPACE_CLEANUP_REASON,
              metadata: archivedMetadata,
              updatedAt: closedAt,
            })
            .where(and(
              eq(executionWorkspaces.id, workspace.id),
              eq(executionWorkspaces.companyId, workspace.companyId),
              ...(deliveryProof ? workspaceSourceKeys.map(key => sql`${executionWorkspaces[key]} IS NOT DISTINCT FROM ${workspace[key]}`) : []),
              deliveryProof ? sql`${executionWorkspaces.metadata} IS NOT DISTINCT FROM ${JSON.stringify(workspace.metadata)}::jsonb` : undefined,
              inArray(executionWorkspaces.status, ["active", "idle", "in_review"]),
              isNull(executionWorkspaces.closedAt),
              sql<boolean>`(${executionWorkspaces.metadata} ->> ${EXECUTION_WORKSPACE_REOPEN_PENDING_METADATA_KEY}) IS DISTINCT FROM 'true'`,
              sql<boolean>`EXISTS (
                SELECT 1
                FROM ${issues} source_issue
                WHERE source_issue.company_id = ${workspace.companyId}
                  AND source_issue.id = ${workspace.sourceIssueId}
                  AND source_issue.status IN ('done', 'cancelled')
              )`,
              sql<boolean>`NOT EXISTS (
                SELECT 1
                FROM ${issues} linked_issue
                JOIN ${heartbeatRuns} live_run
                  ON live_run.id = linked_issue.checkout_run_id
                  OR live_run.id = linked_issue.execution_run_id
                WHERE linked_issue.company_id = ${workspace.companyId}
                  AND (
                    linked_issue.execution_workspace_id = ${workspace.id}
                    OR linked_issue.id = ${workspace.sourceIssueId}
                  )
                  AND live_run.company_id = ${workspace.companyId}
                  AND live_run.status IN ('queued', 'running')
              )`,
              sql<boolean>`NOT EXISTS (
                WITH RECURSIVE issue_tree(id, status) AS (
                  SELECT root.id, root.status
                  FROM ${issues} root
                  WHERE root.company_id = ${workspace.companyId}
                    AND root.id = ${workspace.sourceIssueId}
                  UNION ALL
                  SELECT child.id, child.status
                  FROM ${issues} child
                  JOIN issue_tree parent ON child.parent_id = parent.id
                  WHERE child.company_id = ${workspace.companyId}
                )
                SELECT 1 FROM issue_tree WHERE status NOT IN ('done', 'cancelled')
              )`,
              // Re-check the cooldown under the lifecycle lock. This predicate
              // matches the loop check above: block the archive when any issue in
              // the tree became terminal after the cutoff. The tree walk mirrors
              // the terminal-tree walk above. A null cutoff means the cooldown is
              // disabled, so this predicate drops out of the guard.
              cooldownCutoff
                ? sql<boolean>`NOT EXISTS (
                WITH RECURSIVE cooldown_tree(id, status, completed_at, cancelled_at, updated_at) AS (
                  SELECT root.id, root.status, root.completed_at, root.cancelled_at, root.updated_at
                  FROM ${issues} root
                  WHERE root.company_id = ${workspace.companyId}
                    AND root.id = ${workspace.sourceIssueId}
                  UNION ALL
                  SELECT child.id, child.status, child.completed_at, child.cancelled_at, child.updated_at
                  FROM ${issues} child
                  JOIN cooldown_tree parent ON child.parent_id = parent.id
                  WHERE child.company_id = ${workspace.companyId}
                )
                SELECT 1 FROM cooldown_tree
                WHERE COALESCE(
                  CASE
                    WHEN status = 'done' THEN completed_at
                    WHEN status = 'cancelled' THEN cancelled_at
                  END,
                  updated_at
                ) > ${cooldownCutoff.toISOString()}::timestamptz
              )`
                : undefined,
            ))
            .returning()
            .then((rows) => rows[0] ?? null);
        });
        if (!archived) {
          result.skippedRace += 1;
          continue;
        }
        terminalWorkspaceDeadlines.delete(workspace.id);

        await logActivity(db, {
          companyId: archived.companyId,
          actorType: "system",
          actorId: "workspace_terminality_reaper",
          action: "execution_workspace.issue_terminal_archived",
          entityType: "execution_workspace",
          entityId: archived.id,
          details: {
            sourceIssueId: archived.sourceIssueId,
            deliveryState: assessment.deliveryState,
            cleanupEligibleAt: archived.cleanupEligibleAt?.toISOString() ?? null,
            cleanupReason: ISSUE_TERMINAL_WORKSPACE_CLEANUP_REASON,
          },
        });

        const capturedGeneration = readExecutionWorkspaceLifecycleGeneration(
          archived.metadata as Record<string, unknown> | null,
        );
        try {
          const cleanup = await cleanupTerminalWorkspace(archived, assessment.workspaceHeadSha, capturedGeneration, recoveryPullRequest, verifyDeliveryBeforeRemove);
          if (cleanup.skippedReopened) result.skippedReopened += 1;
          else if (!cleanup.cleaned) result.cleanupFailed += 1;
          else { result.archived += 1; await settleTerminalWorkspaceRetry(archived); }
        } catch (error) {
          result.cleanupFailed += 1;
          if (archived.providerType === "plugin" || remoteWorkspace) await backOffTerminalWorkspace(archived, terminalWorkspaceFailure(error));
          const failure = error instanceof Error ? error.message : String(error);
          // Mark cleanup_failed only while the row is still closed at the
          // generation this sweep captured. A reopen that raced after the failure
          // raises the generation and restores the row; a later archive keeps the
          // higher generation. The fenced write then skips, so stale
          // cleanup-failure state never lands on a newer archive lifecycle.
          await markTerminalCleanupFailedFenced({
            workspaceId: archived.id,
            capturedGeneration,
            cleanupReason: `${ISSUE_TERMINAL_WORKSPACE_CLEANUP_REASON} | ${failure}`,
          });
          await logActivity(db, {
            companyId: archived.companyId,
            actorType: "system",
            actorId: "workspace_terminality_reaper",
            action: "execution_workspace.issue_terminal_cleanup_failed",
            entityType: "execution_workspace",
            entityId: archived.id,
            details: { sourceIssueId: archived.sourceIssueId, failure },
          });
        }
      }
      if (rotationCompleted && completedRotationStartedAt !== null) {
        for (const [key, at] of terminalHoldResets) if (at < completedRotationStartedAt) terminalHoldResets.delete(key);
        if (terminalHoldResetAllAt < completedRotationStartedAt) terminalHoldResetAllAt = Number.NEGATIVE_INFINITY;
      }
      return result;
      } catch (error) {
        if (!options.targets) {
          terminalSweepCursor = previousCursor;
          terminalSweepBoundary = previousBoundary;
          terminalSweepRescanRequested = true;
        }
        throw error;
      } finally {
        terminalSweepInProgress = false;
      }
    },

    hasTerminalWorkspaceSweepContinuation: () => terminalSweepCursor !== null || terminalSweepRescanRequested,

    terminalWorkspaceWorkSettled: (hints?: ReadonlySet<string>, options: { targeted?: boolean } = {}) => {
      if ((terminalSweepInProgress || terminalSweepCursor !== null) && !options.targeted) {
        terminalSweepRescanRequested = true;
      }
      pullRequestStateCache.clear();
      if (opts.taskDirectoryRetention) {
        if (!hints) taskDirectoryRowSkips.clear();
        for (const hint of hints ?? []) {
          if (!hint.startsWith("workspace:") && !hint.startsWith("issue:")) continue;
          if (taskDirectoryHints.size < TASK_DIRECTORY_TRACKED_LIMIT) taskDirectoryHints.add(hint);
          else taskDirectoryWalkDueAt = Math.min(taskDirectoryWalkDueAt, now().getTime());
          taskDirectoryDeadlines.set("hints", now().getTime());
          if (hint.startsWith("workspace:")) taskDirectoryRowSkips.delete(hint.slice("workspace:".length));
          else for (const [id, skip] of taskDirectoryRowSkips) if (`issue:${skip.issueId}` === hint) taskDirectoryRowSkips.delete(id);
        }
      }
      // A provider refresh (activation, upgrade, capability change, company
      // re-enablement) can change how any plugin workspace inspects, and holds
      // apply only to plugin workspaces, so it ends every hold.
      const resetAt = now().getTime();
      if (!hints || hints.has(TERMINAL_WORKSPACE_PLUGIN_HINT)) terminalHoldResetAllAt = resetAt;
      for (const hint of hints ?? []) {
        if (!hint.startsWith("workspace:") && !hint.startsWith("issue:")) continue;
        if (terminalHoldResets.size >= TERMINAL_HOLD_RESET_LIMIT) {
          terminalHoldResets.clear();
          terminalHoldResetAllAt = resetAt;
          break;
        }
        terminalHoldResets.set(hint, resetAt);
      }
      if (!hints) { terminalInspections.clear(); return; }
      for (const [id, inspection] of terminalInspections) {
        if (hints.has(`workspace:${id}`) || [...inspection.issueIds].some(issueId => hints.has(`issue:${issueId}`))) {
          terminalInspections.delete(id);
        }
      }
    },

    listPluginTerminalWorkspaceIds: async () => {
      const rows = await db.select({ id: executionWorkspaces.id }).from(executionWorkspaces).where(and(
        eq(executionWorkspaces.providerType, "plugin"),
        sql<boolean>`${executionWorkspaces.sourceIssueId} IS NOT NULL`,
        or(and(inArray(executionWorkspaces.status, ["active", "idle", "in_review"]), isNull(executionWorkspaces.closedAt)),
          and(inArray(executionWorkspaces.status, ["archived", "cleanup_failed"]),
            sql`(${executionWorkspaces.metadata}->>'workspaceProviderRemoved') IS DISTINCT FROM 'true'`)),
      ));
      return rows.map(row => row.id);
    },

    takeDueTerminalWorkspaceTargets: (): { workspaceIds: string[]; rotation: boolean } => {
      const at = now().getTime();
      const due = (deadlines: Map<string, number>) => [...deadlines].filter(([, deadline]) => deadline <= at).map(([id]) => id);
      const workspaceKey = (key: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(key);
      const migrations = [...due(isolatedRehomeDeadlines), ...due(nestedCloneMigrationDeadlines)];
      const rotation = due(taskDirectoryDeadlines).length > 0 || migrations.some(key => !workspaceKey(key));
      return { workspaceIds: [...new Set([...due(terminalWorkspaceDeadlines), ...migrations.filter(workspaceKey)])], rotation };
    },

    nextTerminalWorkspaceSweepAt: async () => {
      if (terminalWorkspaceDeadlines.size === 0 && isolatedRehomeDeadlines.size === 0 && nestedCloneMigrationDeadlines.size === 0
        && taskDirectoryDeadlines.size === 0) return null;
      const next = [...terminalWorkspaceDeadlines.values(), ...isolatedRehomeDeadlines.values(), ...nestedCloneMigrationDeadlines.values(),
        ...taskDirectoryDeadlines.values()].reduce((earliest, deadline) => Math.min(earliest, deadline), Infinity);
      const nowMs = now().getTime();
      if (next <= nowMs && opts.terminalWorkspaceInspectionBackoffMs) {
        return Math.min(nowMs + opts.terminalWorkspaceInspectionBackoffMs,
          ...[...terminalInspections.values()].filter(inspection => inspection.nextAt > nowMs).map(inspection => inspection.nextAt));
      }
      return next;
    },

    create: async (data: typeof executionWorkspaces.$inferInsert) => {
      const row = await measureRunTransaction(db, "workspace", async tx => {
        await measureRunPhase("workspace.notification", () => notifyTerminalWorkspaceWork(tx, data.id ? `workspace:${data.id}`
          : data.sourceIssueId ? `issue:${data.sourceIssueId}` : undefined));
        return measureRunPhase("workspace.write", () => tx.insert(executionWorkspaces).values(data).returning().then(rows => rows[0] ?? null));
      });
      return row ? toExecutionWorkspace(row) : null;
    },

    update: async (id: string, patch: Partial<typeof executionWorkspaces.$inferInsert>) => {
      if (patch.metadata === undefined && !workspaceSourceKeys.some(key => patch[key] !== undefined)) {
        const onlyLastUsedTouch =
          Object.keys(patch).every((key) => key === "lastUsedAt" || key === "updatedAt") &&
          patch.lastUsedAt !== undefined;
        if (onlyLastUsedTouch) {
          const remoteNotifyPayload = databaseWorkCommitNotification(
            db,
            DELIVERY_QUEUES.terminalWorkspaces,
            `workspace:${id}`,
          );
          const row = await measureRunPhase("workspace.write", async () => {
            if (remoteNotifyPayload && typeof db.execute === "function") {
              await db.execute(sql`select pg_notify(${DATABASE_WORK_CHANNEL}, ${remoteNotifyPayload})`);
            }
            return db
              .update(executionWorkspaces)
              .set({ ...patch, updatedAt: new Date() })
              .where(eq(executionWorkspaces.id, id))
              .returning()
              .then((rows) => rows[0] ?? null);
          });
          if (row) {
            publishDatabaseWorkSettled(db, DELIVERY_QUEUES.terminalWorkspaces, `workspace:${id}`);
          }
          return row ? toExecutionWorkspace(row) : null;
        }
        const row = await measureRunTransaction(db, "workspace", async tx => {
          await measureRunPhase("workspace.notification", () => notifyTerminalWorkspaceWork(tx, `workspace:${id}`));
          return measureRunPhase("workspace.write", () => tx.update(executionWorkspaces).set({ ...patch, updatedAt: new Date() })
            .where(eq(executionWorkspaces.id, id)).returning().then(rows => rows[0] ?? null));
        });
        return row ? toExecutionWorkspace(row) : null;
      }
      return measureRunTransaction(db, "workspace", async tx => {
        const [current] = await measureRunPhase("workspace.row_lock", () => tx.select().from(executionWorkspaces).where(
          eq(executionWorkspaces.id, id),
        ).for("no key update"));
        if (!current) return null;
        const nextPatch = preserveWorkspaceMetadataForPatch(current, patch);
        await measureRunPhase("workspace.notification", () => notifyTerminalWorkspaceWork(tx, `workspace:${id}`));
        const [row] = await measureRunPhase("workspace.write", () => tx.update(executionWorkspaces).set({ ...nextPatch, updatedAt: new Date() })
          .where(and(eq(executionWorkspaces.id, id), eq(executionWorkspaces.companyId, current.companyId))).returning());
        return row ? toExecutionWorkspace(row) : null;
      });
    },

    // Reopen one closed isolated execution workspace so an authorized issue can
    // use it again. The caller must first authorize the request on the issue.
    reopenClosedIsolatedExecutionWorkspaceForIssue: async (input: {
      workspaceId: string;
      issue: { id: string; companyId: string; projectId: string | null };
      actor: { agentId: string | null; actorType: string };
      authorizationActor: AuthorizationActor;
    }): Promise<ReopenClosedIsolatedExecutionWorkspaceResult> => {
      const { issue, actor } = input;
      const [boundSnapshot] = await db.select({ id: issues.id, assigneeAgentId: issues.assigneeAgentId }).from(issues).where(and(
        eq(issues.id, issue.id), eq(issues.companyId, issue.companyId),
        eq(issues.executionWorkspaceId, input.workspaceId),
        await issueReadSqlCondition(db, input.authorizationActor),
      ));
      const authorizedSnapshot = boundSnapshot ? await db.select().from(executionWorkspaces).where(and(
        eq(executionWorkspaces.id, input.workspaceId), eq(executionWorkspaces.companyId, issue.companyId),
        reopenableWorkspaceMode(),
      )).then(rows => rows[0] ?? null) : null;
      const taskAgentId = boundSnapshot?.assigneeAgentId ?? actor.agentId;
      if (!authorizedSnapshot) return { ok: false, code: "not_reopenable", message: "Execution workspace is not reopenable" };
      await assertTaskWorkspaceExecutionAccess(db, input.authorizationActor, issue.companyId, { issueId: issue.id, workspaceId: authorizedSnapshot.id });
      const sourceIssueId = authorizedSnapshot.sourceIssueId;
      const reopen = async (): Promise<ReopenClosedIsolatedExecutionWorkspaceResult> => {
      const freshSnapshot = await db.select().from(executionWorkspaces).where(and(
        eq(executionWorkspaces.id, input.workspaceId), eq(executionWorkspaces.companyId, issue.companyId),
        reopenableWorkspaceMode(),
      )).then(rows => rows[0] ?? null);
      if (!freshSnapshot || freshSnapshot.sourceIssueId !== sourceIssueId) {
        return { ok: false, code: "not_reopenable", message: "Execution workspace source changed during reopen" };
      }
      if (readRemoteWorkspaceAuthority(freshSnapshot.metadata)) {
        return withExecutionWorkspaceLifecycleLock(db, freshSnapshot.id, (lock) =>
          lock.transaction(async (tx) => {
            const [row] = await tx.select().from(executionWorkspaces).where(and(
              eq(executionWorkspaces.companyId, issue.companyId), eq(executionWorkspaces.id, freshSnapshot.id)));
            if (!row || row.sourceIssueId !== sourceIssueId) return { ok: false, code: "not_reopenable", message: "Workspace source changed" };
            await assertTaskWorkspaceExecutionAccess(tx, input.authorizationActor, issue.companyId, { issueId: issue.id, workspaceId: row.id });
            const persistence = await inspectRemoteWorkspacePersistence(tx, row);
            if (!persistence.ready) return { ok: false, code: "rebuild_failed", message: persistence.reason ?? "Saved workspace is unavailable" };
            const generation = readExecutionWorkspaceLifecycleGeneration(row.metadata);
            if (!isClosedExecutionWorkspaceStatus(row.status)) return { ok: true, reopened: false, workspace: toExecutionWorkspace(row), generation };
            const [active] = await tx.update(executionWorkspaces).set({ status: "active", closedAt: null,
              cleanupReason: null, cleanupEligibleAt: null, lastUsedAt: now(), updatedAt: now(),
              metadata: setMetadataReopenPendingConsumption(bumpExecutionWorkspaceLifecycleGeneration(row.metadata), now()),
            }).where(eq(executionWorkspaces.id, row.id)).returning();
            await notifyTerminalWorkspaceWork(tx, `workspace:${row.id}`);
            return { ok: true, reopened: true, workspace: toExecutionWorkspace(active!), generation: generation + 1 };
          }),
        );
      }
      const reopenSource = async (): Promise<ReopenClosedIsolatedExecutionWorkspaceResult> => {
      const snapshot = freshSnapshot.providerType === "plugin" ? freshSnapshot : await rehomeExpiredIsolatedRestoration(db, freshSnapshot);
      if (snapshot.providerType === "plugin") {
        return withExecutionWorkspaceLifecycleLock(db, snapshot.id, async tx => {
          const [row] = await tx.select().from(executionWorkspaces).where(and(
            eq(executionWorkspaces.id, snapshot.id), eq(executionWorkspaces.companyId, issue.companyId)));
          if (!row || row.sourceIssueId !== sourceIssueId || row.metadata?.workspaceProviderRetired === true) return { ok: false, code: "not_reopenable", message: "Workspace source changed" };
          await assertTaskWorkspaceExecutionAccess(tx, input.authorizationActor, issue.companyId, { issueId: issue.id, workspaceId: row.id });
          const generation = readExecutionWorkspaceLifecycleGeneration(row.metadata);
          if (!isClosedExecutionWorkspaceStatus(row.status)) return { ok: true, reopened: false, workspace: toExecutionWorkspace(row), generation };
          try {
            const restored = await restorePluginWorkspace(db, opts.pluginWorkerManager, row);
            if (restored.kind === "detached") {
              return await tx.transaction(async (commitTx) => {
                const [boundTask] = await commitTx.select({
                  id: issues.id,
                  executionWorkspaceId: issues.executionWorkspaceId,
                  workspaceSelection: issues.workspaceSelection,
                  workspacePendingSelection: issues.workspacePendingSelection,
                  workspaceBindingRevision: issues.workspaceBindingRevision,
                }).from(issues).where(and(
                  eq(issues.id, issue.id),
                  eq(issues.companyId, issue.companyId),
                )).for("update");
                if (boundTask && boundTask.executionWorkspaceId === row.id) {
                  const selection = boundTask.workspaceSelection;
                  const pendingSelection = boundTask.workspacePendingSelection;
                  await commitTx.update(issues).set({
                    executionWorkspaceId: null,
                    executionWorkspacePreference: null,
                    ...(selection?.selection.kind === "existing" && selection.selection.workspaceId === row.id
                      ? { workspaceSelection: null }
                      : {}),
                    ...(pendingSelection?.intent.selection.kind === "existing" && pendingSelection.intent.selection.workspaceId === row.id
                      ? { workspacePendingSelection: null }
                      : {}),
                    workspaceBindingRevision: boundTask.workspaceBindingRevision + 1,
                    updatedAt: now(),
                  }).where(and(
                    eq(issues.id, issue.id),
                    eq(issues.companyId, issue.companyId),
                    eq(issues.executionWorkspaceId, row.id),
                  ));
                }
                const [currentRow] = await commitTx.select().from(executionWorkspaces).where(and(
                  eq(executionWorkspaces.id, row.id), eq(executionWorkspaces.companyId, issue.companyId)));
                return { ok: true, reopened: false, detached: true, workspace: toExecutionWorkspace(currentRow ?? row), generation };
              });
            }
            const nextMetadata = restored.metadata;
            return await tx.transaction(async (commitTx) => {
              const [active] = await commitTx.update(executionWorkspaces).set({ status: "active", closedAt: null,
                ...(restored.kind === "restored" ? { providerRef: restored.metadata.workspaceProvider.workspaceRef } : {}),
                cleanupReason: null, cleanupEligibleAt: null, lastUsedAt: now(), updatedAt: now(),
                metadata: setMetadataReopenPendingConsumption(bumpExecutionWorkspaceLifecycleGeneration(nextMetadata), now()),
              }).where(eq(executionWorkspaces.id, row.id)).returning();
              await notifyTerminalWorkspaceWork(commitTx, `workspace:${row.id}`);
              return { ok: true, reopened: true, workspace: toExecutionWorkspace(active!), generation: generation + 1 };
            });
          } catch (error) {
            logger.warn({ event: "execution_workspace.reopen", outcome: "rebuild_failed", executionWorkspaceId: row.id,
              issueId: issue.id, companyId: issue.companyId, error: error instanceof Error ? error.message : String(error) },
              "plugin execution workspace reopen failed");
            return { ok: false, code: "rebuild_failed", message: "Workspace storage restoration is incomplete; retry reopening" };
          }
        });
      }
      await assertTaskWorkspaceExecutionAccess(db, input.authorizationActor, issue.companyId, { issueId: issue.id, workspaceId: snapshot.id });
      const folder = snapshot.providerRef ?? snapshot.cwd;
      if (folder && await permittedHostFolder(folder, { companyId: issue.companyId, agentId: taskAgentId }) === null) {
        return { ok: true, reopened: false, workspace: toExecutionWorkspace(snapshot),
          generation: readExecutionWorkspaceLifecycleGeneration(snapshot.metadata) };
      }
      let recipe: ReturnType<typeof readGitCacheRestoration> = null;
      const rebuildFailed = (step: WorkspaceReopenFailureStep, error: unknown, restoration = recipe !== null): ReopenClosedIsolatedExecutionWorkspaceResult => {
        const diagnostic = workspaceReopenDiagnostic(step, error);
        logger.warn({ event: "execution_workspace.reopen", outcome: "rebuild_failed", executionWorkspaceId: snapshot.id,
          issueId: issue.id, companyId: issue.companyId, ...diagnostic }, "execution workspace reopen rebuild failed");
        return { ok: false, code: "rebuild_failed", diagnostic, cause: error,
          message: restoration ? new GitCacheRestorationFailure().message : "Failed to rebuild the execution workspace" };
      };
      try { recipe = readGitCacheRestoration(snapshot); }
      catch (error) { return rebuildFailed("recipe", error, true); }
      const freshStart = recipe !== null && isClosedExecutionWorkspaceStatus(snapshot.status) && gitRestorePointExpired(recipe);
      const gitAuth = createIssueGitRemoteAuthProvider(db, snapshot.companyId, issue.id);
      const [
        { ensurePersistedExecutionWorkspaceAvailable },
        { workspaceOperationService },
        { ensureManagedProjectWorkspace },
      ] = await Promise.all([
        import("./workspace-runtime.js"),
        import("./workspace-operations.js"),
        import("./heartbeat.js"),
      ]);
      const [projectWorkspace, projectPolicy] = await Promise.all([
        snapshot.projectWorkspaceId
          ? db
              .select({ cwd: projectWorkspaces.cwd })
              .from(projectWorkspaces)
              .where(and(
                eq(projectWorkspaces.companyId, snapshot.companyId),
                eq(projectWorkspaces.id, snapshot.projectWorkspaceId),
              ))
              .then((rows) => rows[0] ?? null)
          : null,
        db
          .select({ executionWorkspacePolicy: projects.executionWorkspacePolicy })
          .from(projects)
          .where(and(eq(projects.companyId, snapshot.companyId), snapshot.projectId ? eq(projects.id, snapshot.projectId) : sql`false`))
          .then((rows) => parseProjectExecutionWorkspacePolicy(rows[0]?.executionWorkspacePolicy)),
      ]);
      let resolvedBaseCwd: string | null;
      try {
        if (projectWorkspace?.cwd) await retainCurrentWorkspaceSource(projectWorkspace.cwd);
        if (recipe?.sourcePath) await retainCurrentWorkspaceSource(recipe.sourcePath);
        if (isClosedExecutionWorkspaceStatus(snapshot.status)) {
          const repository = { companyId: snapshot.companyId, repoUrl: snapshot.repoUrl, resolveGitAuth: gitAuth };
          const bases = snapshot.strategyType === "git_worktree" ? [recipe?.sourcePath, projectWorkspace?.cwd] : [];
          for (const cwd of new Set(bases)) if (cwd) await prepareTaskRepository({ ...repository, cwd });
          if (folder) await prepareTaskRepository({ ...repository, cwd: folder, own: await ownTaskRepository(snapshot, folder, [recipe?.sourcePath, projectWorkspace?.cwd], { db, executionWorkspaceId: snapshot.id }) });
        }
        resolvedBaseCwd = recipe && isClosedExecutionWorkspaceStatus(snapshot.status)
          ? await restoreGitCacheBase(snapshot, recipe, gitAuth, undefined, { freshStart })
          : await verifiedRecordedIsolatedRemoteSource(snapshot) ?? projectWorkspace?.cwd ?? null;
      } catch (error) {
        return rebuildFailed("source_verify", error);
      }
      if (isClosedExecutionWorkspaceStatus(snapshot.status) && resolvedBaseCwd == null && snapshot.strategyType === "git_worktree" && snapshot.projectId) {
        try {
          const managedWorkspace = await ensureManagedProjectWorkspace({
            companyId: snapshot.companyId,
            projectId: snapshot.projectId,
            repoUrl: snapshot.repoUrl,
            prepareLocalSource: async (sourceCwd, targetCwd) => {
              const sourceIdentity = await fs.realpath(sourceCwd);
              const targetIdentity = await canonicalRepositoryRoot(targetCwd);
              return async () => {
                if (await fs.realpath(sourceCwd) !== sourceIdentity
                  || await canonicalRepositoryRoot(targetCwd) !== targetIdentity) {
                  throw forbidden("Execution workspace copy identity changed during reopen");
                }
                await assertTaskWorkspaceExecutionAccess(db, input.authorizationActor, issue.companyId, {
                  issueId: issue.id, workspaceId: snapshot.id,
                });
              };
            },
            resolveGitAuth: createIssueGitRemoteAuthProvider(db, snapshot.companyId, issue.id),
          });
          resolvedBaseCwd = managedWorkspace.cwd;
        } catch (error) {
          return rebuildFailed("managed_base", error);
        }
      }
      let copyIdentity: { sourceCwd: string; configuredSourceCwd: string; targetCwd: string } | null = null;
      if (isClosedExecutionWorkspaceStatus(snapshot.status) && snapshot.strategyType === "git_worktree") {
        try {
          if (!resolvedBaseCwd || !(snapshot.providerRef ?? snapshot.cwd)) throw new Error("Missing workspace copy identity");
          const targetCwd = await canonicalRepositoryRoot(snapshot.providerRef ?? snapshot.cwd!);
          if (snapshot.cwd && await canonicalRepositoryRoot(snapshot.cwd) !== targetCwd) {
            throw new Error("Workspace checkout and provider roots disagree");
          }
          const sourceRoot = await readGitStdout(["rev-parse", "--show-toplevel"], resolvedBaseCwd);
          if (!sourceRoot) throw new Error("Missing workspace Git source identity");
          copyIdentity = {
            sourceCwd: await fs.realpath(sourceRoot),
            configuredSourceCwd: await fs.realpath(resolvedBaseCwd), targetCwd,
          };
        } catch (error) {
          return rebuildFailed("copy_identity", error);
        }
      }
      const result = await db.transaction(async (tx): Promise<ReopenClosedIsolatedExecutionWorkspaceResult> => {
        await acquireExecutionWorkspaceLifecycleLock(tx, input.workspaceId);
        const [boundTask] = await tx.select().from(issues).where(and(
          eq(issues.id, issue.id), eq(issues.companyId, issue.companyId),
          eq(issues.executionWorkspaceId, input.workspaceId),
          await issueReadSqlCondition(tx, input.authorizationActor),
        ));
        if (!boundTask) return { ok: false, code: "not_reopenable", message: "Execution workspace is not reopenable" };
        const row = await tx
          .select()
          .from(executionWorkspaces)
          .where(and(
            eq(executionWorkspaces.id, input.workspaceId),
            eq(executionWorkspaces.companyId, issue.companyId),
            reopenableWorkspaceMode(),
          ))
          .then((rows) => rows[0] ?? null);
        if (!row) {
          // disclose no workspace detail.
          return { ok: false, code: "not_reopenable", message: "Execution workspace is not reopenable" };
        }
        await assertTaskWorkspaceExecutionAccess(tx, input.authorizationActor, issue.companyId, { issueId: issue.id, workspaceId: row.id });
        if (!isClosedExecutionWorkspaceStatus(row.status)) {
          // A concurrent reopen already restored the row. Report success without a
          // second rebuild so the caller continues normally. The other request
          // owns the reopen-pending flag, so return its generation and let the
          // caller skip the consumption guard.
          return {
            ok: true,
            reopened: false,
            workspace: toExecutionWorkspace(row),
            generation: readExecutionWorkspaceLifecycleGeneration(row.metadata as Record<string, unknown> | null),
          };
        }

        if (copyIdentity && !["projectId", "projectWorkspaceId", "cwd", "providerRef", "repoUrl", "baseRef", "branchName", "strategyType", "mode", "metadata"]
          .every(key => isDeepStrictEqual(row[key as keyof typeof row], snapshot[key as keyof typeof snapshot]))) {
          return { ok: false, code: "not_reopenable", message: "Execution workspace source changed during reopen" };
        }
        if (copyIdentity && snapshot.projectWorkspaceId) {
          const [currentSource] = await tx.select({ cwd: projectWorkspaces.cwd }).from(projectWorkspaces)
            .where(and(eq(projectWorkspaces.id, snapshot.projectWorkspaceId), eq(projectWorkspaces.companyId, snapshot.companyId)));
          if (!isDeepStrictEqual(currentSource ?? null, projectWorkspace)) {
            return { ok: false, code: "not_reopenable", message: "Execution workspace source changed during reopen" };
          }
        }
        try { await recoverGitCacheExpirationLocks(row); }
        catch (error) { return rebuildFailed("expiration_locks", error, true); }
        const verifyCopyIdentity = copyIdentity ? async (sourceCwd: string, targetCwd: string) => {
          if (await fs.realpath(sourceCwd) !== copyIdentity.sourceCwd
            || await fs.realpath(resolvedBaseCwd!) !== copyIdentity.configuredSourceCwd
            || await canonicalRepositoryRoot(targetCwd) !== copyIdentity.targetCwd) {
            throw forbidden("Execution workspace copy identity changed during reopen");
          }
          await assertTaskWorkspaceExecutionAccess(tx, input.authorizationActor, issue.companyId, {
            issueId: issue.id, workspaceId: row.id,
          });
        } : undefined;

        const config = readExecutionWorkspaceConfig(row.metadata as Record<string, unknown> | null);
        const nextGeneration = readExecutionWorkspaceLifecycleGeneration(
          row.metadata as Record<string, unknown> | null,
        ) + 1;
        const nextMetadata = bumpExecutionWorkspaceLifecycleGeneration(
          row.metadata as Record<string, unknown> | null,
        );
        delete nextMetadata.gitCacheExpiration;
        const rebuildMetadata = { ...(row.metadata as Record<string, unknown> | null ?? {}) };
        if (freshStart) {
          delete rebuildMetadata.gitCacheRestoration;
          delete rebuildMetadata.gitCacheExpiration;
        }
        const freshCheckouts = freshStart && Boolean(row.projectId) && (recipe?.contents?.checkouts.length ?? 0) > 0;
        const prepareFreshProjectRepositories = async (targetCwd: string) => {
          const { prepareProjectRepositoryWorkspaces } = await import("./heartbeat/workspaces.js");
          const repositoryRows = await tx.select().from(projectWorkspaces).where(and(
            eq(projectWorkspaces.companyId, row.companyId), eq(projectWorkspaces.projectId, row.projectId!),
          )).orderBy(asc(projectWorkspaces.createdAt), asc(projectWorkspaces.id));
          await prepareProjectRepositoryWorkspaces({ cwd: targetCwd, anchorRepoUrl: row.repoUrl, workspaces: repositoryRows,
            sharedBase: { companyId: row.companyId, projectId: row.projectId! }, resolveGitAuth: gitAuth,
            prepareLocalSource: async sourceCwd => {
              const sourceIdentity = await fs.realpath(sourceCwd);
              return async () => {
                if (await fs.realpath(sourceCwd) !== sourceIdentity) throw forbidden("Execution workspace copy identity changed during reopen");
                await assertTaskWorkspaceExecutionAccess(tx, input.authorizationActor, issue.companyId, { issueId: issue.id, workspaceId: row.id });
              };
            } });
        };
        const recorder = workspaceOperationService(db).createRecorder({
          companyId: row.companyId,
          executionWorkspaceId: row.id,
        });

        let rebuildError: string | null = null;
        let rebuildCause: unknown;
        let rebuildDiagnostic: WorkspaceReopenDiagnostic | null = null;
        let taskDirectoryWarning: string | null = null;
        const taskDirectoryState = readTaskDirectoryRetention(row);
        try {
          if (taskDirectoryState) {
            const restored = await restoreIsolatedTaskDirectory({ storage: opts.gitRestorePoints?.storage ?? getStorageService(), workspace: row });
            if (restored.expired) taskDirectoryWarning = TASK_DIRECTORY_RESTORE_POINT_EXPIRED_WARNING;
            logger.info({ event: "execution_workspace.task_directory_restore", executionWorkspaceId: row.id, companyId: row.companyId,
              issueId: issue.id, ...restored }, "Isolated task directory restored for reopen");
          }
          const [assignee, organization, sourceProject] = await Promise.all([
            boundTask.assigneeAgentId ? tx.select({ companyId: agents.companyId, permissions: agents.permissions }).from(agents)
              .where(and(eq(agents.id, boundTask.assigneeAgentId), eq(agents.companyId, row.companyId)))
              .then(rows => rows[0] ?? null) : null,
            boundTask.projectId ? tx.select({ companyId: projects.companyId, executionWorkspacePolicy: projects.executionWorkspacePolicy }).from(projects)
              .where(and(eq(projects.id, boundTask.projectId), eq(projects.companyId, row.companyId)))
              .then(rows => rows[0] ?? null) : null,
            row.projectId ? tx.select({ companyId: projects.companyId, executionWorkspacePolicy: projects.executionWorkspacePolicy }).from(projects)
              .where(and(eq(projects.id, row.projectId), eq(projects.companyId, row.companyId)))
              .then(rows => rows[0] ?? null) : row.projectWorkspaceId
                ? tx.select({ companyId: projects.companyId, executionWorkspacePolicy: projects.executionWorkspacePolicy })
                  .from(projectWorkspaces).innerJoin(projects, eq(projects.id, projectWorkspaces.projectId))
                  .where(and(eq(projectWorkspaces.id, row.projectWorkspaceId), eq(projectWorkspaces.companyId, row.companyId), eq(projects.companyId, row.companyId)))
                  .then(rows => rows[0] ?? null) : null,
          ]);
          if ((boundTask.assigneeAgentId && !assignee) || (boundTask.projectId && !organization)
            || ((row.projectId || row.projectWorkspaceId) && !sourceProject)) {
            throw forbidden("Execution workspace trust policy is unavailable");
          }
          const trust = resolveCoreTrustPreset({ companyId: row.companyId, agent: assignee, issue: boundTask,
            project: organization, workspaceSourceProject: sourceProject });
          if (trust.kind === "denied") throw forbidden(trust.detail, { code: trust.reason });
          const copyOnlyProvisioning = await workspaceRequiresCopyOnlyProvisioning(tx, {
            companyId: row.companyId, task: boundTask, sourceProjectId: row.projectId,
            sourceWorkspaceId: row.projectWorkspaceId, boundWorkspace: row,
          });
          if (copyOnlyProvisioning) nextMetadata[CONTROLLER_PROVISION_COPY_ONLY] = true;
          const realized = await ensurePersistedExecutionWorkspaceAvailable({
            db: tx as unknown as Db,
            resolveGitAuth: gitAuth,
            persistContentsRestoredAt: async at => {
              const currentRecipe = nextMetadata.gitCacheRestoration;
              const updated = await db.update(executionWorkspaces).set({
                metadata: sql`jsonb_set(${executionWorkspaces.metadata}, '{gitCacheRestoration,contentsRestoredAt}', ${JSON.stringify(at)}::jsonb)`,
              }).where(and(eq(executionWorkspaces.id, row.id), eq(executionWorkspaces.companyId, row.companyId),
                sql`${executionWorkspaces.metadata}->'gitCacheRestoration' = ${JSON.stringify(currentRecipe)}::jsonb`))
                .returning({ id: executionWorkspaces.id });
              if (updated.length !== 1) throw new GitCacheRestorationFailure();
              nextMetadata.gitCacheRestoration = { ...currentRecipe as Record<string, unknown>, contentsRestoredAt: at };
            },
            persistRestorePointAppliedAt: async at => {
              const currentRecipe = nextMetadata.gitCacheRestoration as Record<string, unknown>;
              const appliedRecipe = { ...currentRecipe, restorePoint: { ...currentRecipe.restorePoint as Record<string, unknown>, appliedAt: at } };
              const updated = await db.update(executionWorkspaces).set({
                metadata: sql`jsonb_set(${executionWorkspaces.metadata}, '{gitCacheRestoration}', ${JSON.stringify(appliedRecipe)}::jsonb)`,
              }).where(and(eq(executionWorkspaces.id, row.id), eq(executionWorkspaces.companyId, row.companyId),
                sql`${executionWorkspaces.metadata}->'gitCacheRestoration' = ${JSON.stringify(currentRecipe)}::jsonb`))
                .returning({ id: executionWorkspaces.id });
              if (updated.length !== 1) throw new GitCacheRestorationFailure();
              nextMetadata.gitCacheRestoration = appliedRecipe;
            },
            prepareRestoredLocalSource: async sourceCwd => {
              const sourceIdentity = await fs.realpath(sourceCwd);
              const targetIdentity = await canonicalRepositoryRoot(row.cwd!);
              return async () => {
                if (await fs.realpath(sourceCwd) !== sourceIdentity
                  || await canonicalRepositoryRoot(row.cwd!) !== targetIdentity) {
                  throw forbidden("Execution workspace copy identity changed during reopen");
                }
                await assertTaskWorkspaceExecutionAccess(tx, input.authorizationActor, issue.companyId, {
                  issueId: issue.id, workspaceId: row.id,
                });
              };
            },
            skipHostProvision: trust.kind === "low_trust_review" || copyOnlyProvisioning,
            beforeSourceCopy: verifyCopyIdentity,
            afterSourceCopy: freshCheckouts ? async (sourceCwd: string, targetCwd: string) => {
              await verifyCopyIdentity?.(sourceCwd, targetCwd);
              await prepareFreshProjectRepositories(targetCwd);
            } : verifyCopyIdentity,
            base: {
              baseCwd: resolvedBaseCwd ?? row.cwd ?? "",
              source: "task_session",
              projectId: row.projectId,
              workspaceId: row.projectWorkspaceId,
              repoUrl: row.repoUrl,
              repoRef: row.baseRef,
            },
            workspace: {
              id: row.id,
              mode: row.mode,
              strategyType: row.strategyType,
              cwd: row.cwd,
              providerRef: row.providerRef,
              projectId: row.projectId,
              projectWorkspaceId: row.projectWorkspaceId,
              repoUrl: row.repoUrl,
              baseRef: row.baseRef,
              branchName: row.branchName,
              metadata: freshStart ? rebuildMetadata : row.metadata as Record<string, unknown> | null,
              config: {
                ...config,
                provisionCommand:
                  config?.provisionCommand
                  ?? projectPolicy?.workspaceStrategy?.provisionCommand
                  ?? null,
              },
            },
            issue: row.sourceIssueId
              ? { id: row.sourceIssueId, identifier: null, title: row.name }
              : null,
            taskAgentId,
            agent: {
              id: actor.agentId ?? null,
              name: actor.actorType === "user" ? "User" : "Agent",
              companyId: row.companyId,
            },
            recorder,
          });
          if (!realized) {
            rebuildError = "Execution workspace could not be rebuilt";
            rebuildDiagnostic = workspaceReopenDiagnostic("workspace_rebuild", undefined);
          }
        } catch (error) {
          rebuildError = error instanceof Error ? error.message : String(error);
          rebuildCause = error;
          rebuildDiagnostic = workspaceReopenDiagnostic("workspace_rebuild", error);
        }

        if (rebuildError) {
          // The rebuild failed. Keep the row closed and retryable. Raise the
          // generation so a queued cleanup that captured the old generation does
          // nothing. Clear cleanupEligibleAt so the reaper does not destroy the
          // half-built worktree while a later reopen retries.
          await measureRunPhase("workspace.notification", () => notifyTerminalWorkspaceWork(tx, `workspace:${row.id}`));
          await tx
            .update(executionWorkspaces)
            .set({
              cleanupReason: EXECUTION_WORKSPACE_REOPEN_FAILED_REASON,
              cleanupEligibleAt: null,
              metadata: nextMetadata,
              updatedAt: new Date(),
            })
            .where(eq(executionWorkspaces.id, row.id));
          // The server log carries the underlying cause for diagnosis. The audit
          // event and the returned message stay free of repo URLs, host paths,
          // and git output.
          logger.warn(
            {
              event: "execution_workspace.reopen",
              outcome: "rebuild_failed",
              executionWorkspaceId: row.id,
              issueId: issue.id,
              companyId: row.companyId,
              actorType: actor.actorType,
              actorAgentId: actor.agentId ?? null,
              generation: nextGeneration,
              ...rebuildDiagnostic,
              error: rebuildError,
            },
            "execution workspace reopen rebuild failed",
          );
          await logActivity(tx as unknown as Db, {
            companyId: row.companyId,
            actorType: actor.actorType === "user" ? "user" : "agent",
            actorId: actor.agentId ?? "system",
            agentId: actor.actorType === "user" ? null : actor.agentId,
            action: "execution_workspace.reopen_failed",
            entityType: "execution_workspace",
            entityId: row.id,
            details: {
              issueId: issue.id,
              outcome: "rebuild_failed",
              generation: nextGeneration,
              ...rebuildDiagnostic,
            },
          });
          return { ok: false, code: "rebuild_failed", cause: rebuildCause, ...(rebuildDiagnostic ? { diagnostic: rebuildDiagnostic } : {}),
            message: recipe ? new GitCacheRestorationFailure().message : "Failed to rebuild the execution workspace" };
        }

        // The rebuild succeeded. Publish the row as active in one write, and clear
        // the closed markers. Set the reopen-pending flag in the same write. The
        // source issue is still terminal at this point, because the route changes
        // the issue out of the terminal state only after this reopen returns. The
        // flag stops the terminal reaper and the archive route from archiving and
        // destroying the rebuilt worktree in that window.
        // Keep the refresh guard after reopening so normal preparation cannot
        // advance the saved checkout to upstream HEAD. Its intact branch may now
        // receive newer task commits; the next expiration records a fresh recipe.
        if (freshStart) delete nextMetadata.gitCacheRestoration;
        else if (recipe) nextMetadata.gitCacheRestoration = { ...nextMetadata.gitCacheRestoration as Record<string, unknown>, restoredAt: now().toISOString() };
        if (taskDirectoryState) {
          delete nextMetadata[TASK_DIRECTORY_RETENTION_KEY];
          await supersedeTaskDirectoryRestorePoint(tx, row);
        }
        const activeMetadata = setMetadataReopenPendingConsumption(nextMetadata, now());
        await measureRunPhase("workspace.notification", () => notifyTerminalWorkspaceWork(tx, `workspace:${row.id}`));
        const activeRow = await tx
          .update(executionWorkspaces)
          .set({
            status: "active",
            closedAt: null,
            cleanupReason: null,
            cleanupEligibleAt: null,
            metadata: activeMetadata,
            lastUsedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(executionWorkspaces.id, row.id))
          .returning()
          .then((rows) => rows[0] ?? null);
        if (!activeRow) {
          return rebuildFailed("publish", undefined);
        }
        logger.info(
          {
            event: "execution_workspace.reopen",
            outcome: "reopened",
            executionWorkspaceId: row.id,
            issueId: issue.id,
            companyId: row.companyId,
            actorType: actor.actorType,
            actorAgentId: actor.agentId ?? null,
            generation: nextGeneration,
          },
          "execution workspace reopened",
        );
        await logActivity(tx as unknown as Db, {
          companyId: row.companyId,
          actorType: actor.actorType === "user" ? "user" : "agent",
          actorId: actor.agentId ?? "system",
          agentId: actor.actorType === "user" ? null : actor.agentId,
          action: "execution_workspace.reopened",
          entityType: "execution_workspace",
          entityId: row.id,
          details: {
            issueId: issue.id,
            outcome: "reopened",
            generation: nextGeneration,
            ...(freshStart ? { restorePointExpired: true, warning: GIT_RESTORE_POINT_EXPIRED_WARNING } : {}),
            ...(taskDirectoryWarning ? { restorePointExpired: true, warning: taskDirectoryWarning } : {}),
          },
        });
        const reopenWarning = freshStart ? GIT_RESTORE_POINT_EXPIRED_WARNING : taskDirectoryWarning;
        if (reopenWarning) {
          const { issueService } = await import("./issues.js");
          await issueService(db).addComment(issue.id, reopenWarning, {}, { authorType: "system" }, tx);
        }
        return { ok: true, reopened: true, workspace: toExecutionWorkspace(activeRow), generation: nextGeneration,
          ...(reopenWarning ? { warning: reopenWarning } : {}) };
      }).catch((error): ReopenClosedIsolatedExecutionWorkspaceResult => {
        logger.warn({ error, executionWorkspaceId: snapshot.id }, "Execution workspace reopen failed");
        return rebuildFailed("transaction", error);
      });
      return result;
      };
      if (freshSnapshot.providerType === "plugin") return reopenSource();
      const projectIds = new Set<string>(), issueIds = new Set<string>();
      if (freshSnapshot.projectId) projectIds.add(freshSnapshot.projectId);
      try {
        for (const cwd of localWorkspaceSourcePaths(freshSnapshot)) {
          const identities = await workspaceSourceIdentities(freshSnapshot.companyId, cwd);
          for (const id of identities.projectIds) projectIds.add(id);
          for (const id of identities.issueIds) issueIds.add(id);
        }
      } catch {
        return { ok: false, code: "rebuild_failed", message: freshSnapshot.metadata?.gitCacheRestoration
          ? new GitCacheRestorationFailure().message : "Failed to rebuild the execution workspace" };
      }
      return withWorkspaceSourceLocks(db, { companyId: freshSnapshot.companyId, projectIds: [...projectIds], issueIds: [...issueIds] }, reopenSource);
      };
      return authorizedSnapshot.sourceIssueId
        ? withIsolatedRepositorySourceLock(db, authorizedSnapshot.companyId, authorizedSnapshot.sourceIssueId, reopen)
        : reopen();
    },

    // Clear the reopen-pending flag after a caller failed to consume a reopened
    // workspace. A reopen publishes the rebuilt worktree as active and sets the
    // flag while the source issue is still terminal. The route then moves the
    // issue out of the terminal state, and the terminal reaper clears the flag
    // once it observes the non-terminal issue. If that move never lands (the
    // route mutation returns null, throws, or leaves the issue terminal), the
    // issue stays terminal and the flag stays set. The terminal reaper and the
    // archive route both skip a reopen-pending row, so the rebuilt worktree leaks
    // and no path can reclaim it. This method clears the flag under the lifecycle
    // lock, so the reaper can archive and reclaim the worktree. It keeps the row
    // active, so a retried resume can still reuse the rebuilt worktree. The
    // method is idempotent: it does nothing when the flag is already clear.
    // Re-stamp the reopen-pending timestamp while a consuming request is still in
    // flight. The consuming route calls this on an interval shorter than the stale
    // grace period, so the terminal reaper never treats the live fence as stranded.
    // The refresh runs only while the flag is still set and the generation still
    // matches `expectedGeneration`, so it never revives a cleared flag and never
    // refreshes a newer reopen's fence. It returns { refreshed } so the caller can
    // stop the interval once the fence is no longer its own.
    refreshReopenPendingConsumption: async (input: {
      workspaceId: string;
      expectedGeneration: number;
    }): Promise<{ refreshed: boolean }> => {
      const refreshed = await refreshReopenPendingConsumptionUnderLock(input.workspaceId, {
        expectedGeneration: input.expectedGeneration,
      });
      return { refreshed };
    },

    clearReopenPendingConsumptionForUnconsumedReopen: async (input: {
      workspaceId: string;
      issue: { id: string; companyId: string };
      actor: { agentId: string | null; actorType: string };
      // The generation the reopen published the active row at. It owns the flag.
      // The clear runs only while the current generation still matches, so it never
      // clears a newer reopen's fence.
      expectedGeneration: number;
    }): Promise<{ cleared: boolean }> => {
      const cleared = await clearReopenPendingConsumptionUnderLock(input.workspaceId, {
        expectedGeneration: input.expectedGeneration,
      });
      if (cleared) {
        logger.info(
          {
            event: "execution_workspace.reopen",
            outcome: "unconsumed_reopen_cleared",
            executionWorkspaceId: input.workspaceId,
            issueId: input.issue.id,
            companyId: input.issue.companyId,
            actorType: input.actor.actorType,
            actorAgentId: input.actor.agentId ?? null,
          },
          "execution workspace reopen-pending flag cleared after an unconsumed reopen",
        );
        await logActivity(db, {
          companyId: input.issue.companyId,
          actorType: input.actor.actorType === "user" ? "user" : "agent",
          actorId: input.actor.agentId ?? "system",
          agentId: input.actor.actorType === "user" ? null : input.actor.agentId,
          action: "execution_workspace.reopen_unconsumed",
          entityType: "execution_workspace",
          entityId: input.workspaceId,
          details: {
            issueId: input.issue.id,
            outcome: "unconsumed_reopen_cleared",
          },
        });
      }
      return { cleared };
    },

    // Archive one workspace under the per-workspace lifecycle lock. The archive
    // route calls this so the transition to archived and the destruction fence
    // both run under the same lock as a reopen. The lock stops a concurrent
    // reopen from publishing an active row between the status re-check and the
    // archive write. The archive runs only while the row is still open (not
    // already archived by a race) and clears the reopen-pending flag.
    //
    // The method refuses to archive a row that carries the reopen-pending flag.
    // A reopen sets that flag when it publishes a rebuilt worktree as active
    // while the source issue is still terminal. The method returns a distinct
    // "reopen_pending" outcome for that row. It does not clear the flag and does
    // not archive. The route maps that outcome to HTTP 409 and returns before any
    // destructive cleanup, so the archive control never removes a rebuilt
    // worktree during the reopen consumption window.
    archiveWorkspaceUnderLifecycleLock: async (input: {
      id: string;
      patch: Partial<typeof executionWorkspaces.$inferInsert>;
      closedAt: Date;
    }): Promise<
      | { outcome: "archived"; workspace: ExecutionWorkspace; capturedGeneration: number }
      | { outcome: "reopen_pending" }
      | null
    > => {
      const [identity] = await db.select({ companyId: executionWorkspaces.companyId }).from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, input.id));
      if (!identity) return null;
      return withExecutionWorkspaceLifecycleLock(db, input.id, (lock) =>
        lock.transaction(async (tx) => {
          const fresh = await measureRunPhase("workspace.row_lock", () => tx
            .select()
            .from(executionWorkspaces)
            .where(and(eq(executionWorkspaces.id, input.id), eq(executionWorkspaces.companyId, identity.companyId)))
            .for("no key update")
            .then((rows) => rows[0] ?? null));
          if (!fresh || isClosedExecutionWorkspaceStatus(fresh.status)) {
            // The row is missing or already closed by a concurrent path. Do not
            // archive again.
            return null;
          }
          if (metadataHasReopenPendingConsumption(fresh.metadata as Record<string, unknown> | null)) {
            // A reopen published this row as active while its source issue is still
            // terminal. A caller will consume the rebuilt worktree. Refuse the
            // archive and keep the flag, so the destructive path never removes the
            // rebuilt worktree. The route maps this to HTTP 409.
            return { outcome: "reopen_pending" };
          }
          const nextPatch = preserveWorkspaceMetadataForPatch(fresh, input.patch);
          const baseMetadata =
            (nextPatch.metadata as Record<string, unknown> | null | undefined)
            ?? (fresh.metadata as Record<string, unknown> | null);
          const archiveMetadata = clearMetadataReopenPendingConsumption(
            bumpExecutionWorkspaceLifecycleGeneration(baseMetadata),
          );
          await measureRunPhase("workspace.notification", () => notifyTerminalWorkspaceWork(tx, `workspace:${input.id}`));
          const archived = await tx
            .update(executionWorkspaces)
            .set({
              ...nextPatch,
              status: "archived",
              closedAt: input.closedAt,
              cleanupReason: null,
              metadata: archiveMetadata,
              updatedAt: new Date(),
            })
            .where(and(
              eq(executionWorkspaces.id, input.id),
              eq(executionWorkspaces.companyId, fresh.companyId),
              // Defense in depth: never archive a reopen-pending row even if the
              // flag appears between the read above and this write. The lifecycle
              // lock already serializes reopen and archive, so this predicate only
              // adds a second, authoritative guard at the write.
              sql<boolean>`(${executionWorkspaces.metadata} ->> ${EXECUTION_WORKSPACE_REOPEN_PENDING_METADATA_KEY}) IS DISTINCT FROM 'true'`,
            ))
            .returning()
            .then((rows) => rows[0] ?? null);
          if (!archived) return null;
          return {
            outcome: "archived",
            workspace: toExecutionWorkspace(archived),
            capturedGeneration: readExecutionWorkspaceLifecycleGeneration(archiveMetadata),
          };
        }),
      );
    },

    // Apply the terminal cleanup outcome to a workspace row through the lifecycle
    // gateway. The archive route calls this after the destruction fence ran, to
    // record cleanup warnings and, when the destroy failed, the cleanup_failed
    // status. A reopen that raced after the fence returned restores the row to an
    // open status and raises the generation. The gateway re-reads the fresh row
    // under the lock and writes only while the row is still closed at
    // `capturedGeneration`. So a stale cleanup patch never overwrites the closedAt,
    // the cleanup reason, or the status of a freshly rebuilt worktree. The method
    // returns the updated row, or null when the guard skipped the write.
    applyClosedWorkspaceCleanupOutcome: async (input: {
      id: string;
      closedAt: Date;
      capturedGeneration: number;
      cleanupReason: string | null;
      markCleanupFailed: boolean;
    }): Promise<ExecutionWorkspace | null> => {
      // A reopen restored the row after the destruction fence returned when the
      // guard fails. The gateway then skips, so the write never overwrites the
      // newly active lifecycle state.
      return fenceLifecycleGenerationWrite<ExecutionWorkspace | null>({
        workspaceId: input.id,
        expectedGeneration: input.capturedGeneration,
        isWriteTarget: (fresh) => isClosedExecutionWorkspaceStatus(fresh.status),
        onSkip: () => null,
        write: async ({ tx }) => {
          const row = await tx
            .update(executionWorkspaces)
            .set({
              closedAt: input.closedAt,
              cleanupReason: input.cleanupReason,
              ...(input.markCleanupFailed ? { status: "cleanup_failed" as const } : {}),
              updatedAt: new Date(),
            })
            .where(eq(executionWorkspaces.id, input.id))
            .returning()
            .then((rows) => rows[0] ?? null);
          return row ? toExecutionWorkspace(row) : null;
        },
      });
    },

    // Read the lifecycle generation of a workspace row. The archive route captures
    // this before it destroys, so it can hand the value to the destruction fence.
    readLifecycleGeneration: async (id: string): Promise<number | null> => {
      const row = await db
        .select({ metadata: executionWorkspaces.metadata })
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, id))
        .then((rows) => rows[0] ?? null);
      return row ? readExecutionWorkspaceLifecycleGeneration(row.metadata as Record<string, unknown> | null) : null;
    },

    // Run a destructive workspace cleanup through the lifecycle gateway. The
    // caller passes the generation it captured at archive time. If a reopen raised
    // the generation or restored the row to an open status, the gateway skips the
    // destroy callback, so a cleanup never deletes a worktree that a reopen
    // rebuilt.
    fenceClosedWorkspaceDestruction: async <T>(input: {
      workspaceId: string;
      capturedGeneration: number;
      destroy: () => Promise<T>;
    }): Promise<{ skippedReopened: true } | { skippedReopened: false; result: T }> => {
      return fenceLifecycleGenerationWrite<
        { skippedReopened: true } | { skippedReopened: false; result: T }
      >({
        workspaceId: input.workspaceId,
        expectedGeneration: input.capturedGeneration,
        isWriteTarget: (fresh) => isClosedExecutionWorkspaceStatus(fresh.status),
        skipLog: {
          event: "execution_workspace.cleanup_skipped",
          message: "execution workspace cleanup skipped because it was reopened",
        },
        onSkip: () => ({ skippedReopened: true as const }),
        write: async () => ({ skippedReopened: false as const, result: await input.destroy() }),
      });
    },

    reconcileExecutionWorkspaceBranch: async (
      id: string,
      input: {
        mode: ExecutionWorkspaceBranchReconcileMode;
        reason?: string | null;
        actor: ExecutionWorkspaceBranchReconcileActor;
        alternateRecoveryFingerprints?: string[] | null;
      },
    ): Promise<ExecutionWorkspaceBranchReconcileResult> => {
      const existingRow = await db
        .select()
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, id))
        .then((rows) => rows[0] ?? null);
      if (!existingRow) throw notFound("Execution workspace not found");
      if (existingRow.providerType === "plugin") throw conflict("Branch repair belongs to the workspace storage plugin");

      const existing = toExecutionWorkspace(existingRow);
      if (!existing.sourceIssueId) {
        throw unprocessable("Execution workspace needs a source issue before Paperclip can audit branch reconciliation");
      }

      const reconcilePath = existing.providerRef ?? existing.cwd;
      if (reconcilePath && (await permittedHostFolder(reconcilePath, { companyId: existing.companyId })) === null) {
        throw unprocessable("This instance keeps workspace jobs inside the managed sandbox.", {
          code: "managed_sandbox_host_command_unavailable",
        });
      }

      const inspection = await inspectExecutionWorkspaceBranchForReconcile(existing);
      // A recorded branch whose ref is confirmed absent (not merely unreadable)
      // has nothing to lose, so adopting the clean checked-out branch is
      // trivially forward-only — provided the adopted branch's own local ref
      // resolves, so a nonexistent branch name is never persisted.
      const recordedBranchAdoptable =
        inspection.fromBranchRefStatus === "missing" &&
        inspection.toBranchRefStatus === "resolved";
      if (
        input.mode === "forward" &&
        inspection.ancestryVerdict !== "ancestor" &&
        !(recordedBranchAdoptable && inspection.cleanliness === "clean")
      ) {
        throw unprocessable(
          "Forward branch reconciliation requires the recorded branch to be an ancestor of the checked-out branch",
          { inspection },
        );
      }

      const reason = readNullableString(input.reason);
      const rescueRef = input.mode === "quarantine_restore"
        ? await (async () => {
            const runtimeServicesByWorkspaceId = await loadEffectiveRuntimeServicesByExecutionWorkspace(
              db,
              existing.companyId,
              [existingRow],
            );
            assertBranchReconcileRuntimeServicesStopped({
              inspection,
              runtimeServices: (runtimeServicesByWorkspaceId.get(existing.id) ?? []).map(toRuntimeService),
            });
            // The git rescue has to happen before the DB transaction because the
            // transaction may be retried/rolled back, while git side effects cannot.
            // The preflight runtime-service guard above keeps known local services
            // from holding files open during the non-transactional git sequence.
            return quarantineRestoreDirtyWorkspaceBranch({
              db,
              workspace: existing,
              inspection,
              actor: input.actor,
            });
          })()
        : null;
      const now = new Date();
      const allowActiveWorkspace =
        input.mode === "forward" &&
        input.actor.actorType === "system" &&
        input.actor.actorId === "workspace_runtime" &&
        Boolean(input.actor.runId);
      return db.transaction(async (tx) => {
        const txDb = tx as unknown as Db;
        // Runtime-service activation takes this same row lock before spawning
        // local services and persists a `starting` row before releasing it.
        const lockedRow = await tx
          .select()
          .from(executionWorkspaces)
          .where(eq(executionWorkspaces.id, existing.id))
          .for("update")
          .then((rows) => rows[0] ?? null);
        if (!lockedRow) throw notFound("Execution workspace not found");

        assertLockedBranchReconcileWorkspaceStillMatchesInspection({
          lockedRow,
          inspectedRow: existingRow,
          inspection,
        });

        if (usesInheritedProjectRuntimeServices(lockedRow)) {
          await tx
            .select({ id: projectWorkspaces.id })
            .from(projectWorkspaces)
            .where(
              and(
                eq(projectWorkspaces.companyId, lockedRow.companyId),
                eq(projectWorkspaces.id, lockedRow.projectWorkspaceId!),
              ),
            )
            .for("update");
        }

        await tx
          .select({ id: workspaceRuntimeServices.id })
          .from(workspaceRuntimeServices)
          .where(
            usesInheritedProjectRuntimeServices(lockedRow)
              ? and(
                  eq(workspaceRuntimeServices.companyId, lockedRow.companyId),
                  or(
                    and(
                      eq(workspaceRuntimeServices.projectWorkspaceId, lockedRow.projectWorkspaceId!),
                      eq(workspaceRuntimeServices.scopeType, "project_workspace"),
                    ),
                    eq(workspaceRuntimeServices.executionWorkspaceId, lockedRow.id),
                  ),
                )
              : and(
                  eq(workspaceRuntimeServices.companyId, lockedRow.companyId),
                  eq(workspaceRuntimeServices.executionWorkspaceId, lockedRow.id),
                ),
          )
          .for("update");

        const lockedRuntimeServicesByWorkspaceId = await loadEffectiveRuntimeServicesByExecutionWorkspace(
          txDb,
          lockedRow.companyId,
          [lockedRow],
        );
        const lockedRuntimeServices = (lockedRuntimeServicesByWorkspaceId.get(lockedRow.id) ?? []).map(toRuntimeService);
        const lockedWorkspace = toExecutionWorkspace(lockedRow, lockedRuntimeServices);
        if (!lockedWorkspace.sourceIssueId) {
          throw unprocessable("Execution workspace needs a source issue before Paperclip can audit branch reconciliation");
        }

        let updatedRow: ExecutionWorkspaceRow = lockedRow;
        if (input.mode !== "quarantine_restore") {
          assertBranchReconcileWorkspaceIsSafe({
            workspaceStatus: lockedWorkspace.status,
            inspection,
            runtimeServices: lockedRuntimeServices,
            allowActiveWorkspace,
          });
          if (lockedWorkspace.branchName !== inspection.fromBranch) {
            throw unprocessable("Execution workspace branch changed during reconciliation; retry with a fresh inspection", {
              workspaceBranch: lockedWorkspace.branchName,
              inspection,
            });
          }

          const updatePatch: Partial<typeof executionWorkspaces.$inferInsert> = {
            branchName: inspection.toBranch,
            updatedAt: now,
          };
          const restoration = readGitCacheRestoration(lockedRow);
          if (restoration) {
            updatePatch.metadata = {
              ...lockedRow.metadata,
              gitCacheRestoration: { ...restoration, branchName: inspection.toBranch },
            };
          }
          if (lockedWorkspace.name === inspection.fromBranch) {
            updatePatch.name = inspection.toBranch;
          }

          await measureRunPhase("workspace.notification", () => notifyTerminalWorkspaceWork(tx, `workspace:${lockedWorkspace.id}`));
          const [branchUpdatedRow] = await tx
            .update(executionWorkspaces)
            .set(updatePatch)
            .where(
              and(
                eq(executionWorkspaces.id, lockedWorkspace.id),
                allowActiveWorkspace
                  ? inArray(executionWorkspaces.status, ["idle", "active"])
                  : eq(executionWorkspaces.status, "idle"),
                eq(executionWorkspaces.branchName, inspection.fromBranch),
                noActiveRuntimeServicesForWorkspaceCondition(lockedRow),
              ),
            )
            .returning();
          if (!branchUpdatedRow) {
            const latestRuntimeServicesByWorkspaceId = await loadEffectiveRuntimeServicesByExecutionWorkspace(
              txDb,
              lockedRow.companyId,
              [lockedRow],
            );
            const latestRuntimeServices = (latestRuntimeServicesByWorkspaceId.get(lockedRow.id) ?? []).map(toRuntimeService);
            assertBranchReconcileWorkspaceIsSafe({
              workspaceStatus: lockedWorkspace.status,
              inspection,
              runtimeServices: latestRuntimeServices,
              allowActiveWorkspace,
            });
            throw unprocessable("Execution workspace branch reconciliation requires the workspace to stay idle with stopped runtime services during the update", {
              inspection,
            });
          }
          updatedRow = branchUpdatedRow;
        }

        let recoveryAction = await recoveryActionsSvc.resolveActiveForIssue(
          {
            companyId: lockedWorkspace.companyId,
            sourceIssueId: lockedWorkspace.sourceIssueId,
            kind: "workspace_validation",
            cause: WORKSPACE_VALIDATION_RECOVERY_CAUSE,
            fingerprint: inspection.fingerprint,
            status: "resolved",
            outcome: "restored",
            resolutionNote: input.mode === "quarantine_restore" && rescueRef
              ? `Execution workspace dirty worktree quarantined on "${rescueRef.branchName}" and restored recorded branch "${inspection.fromBranch}".`
              : `Execution workspace branch record reconciled from "${inspection.fromBranch}" to "${inspection.toBranch}".`,
          },
          tx,
        );
        if (!recoveryAction) {
          for (const alternateFingerprint of input.alternateRecoveryFingerprints ?? []) {
            if (!alternateFingerprint || alternateFingerprint === inspection.fingerprint) continue;
            recoveryAction = await recoveryActionsSvc.resolveActiveForIssue(
              {
                companyId: existing.companyId,
                sourceIssueId: existing.sourceIssueId!,
                kind: "workspace_validation",
                cause: WORKSPACE_VALIDATION_RECOVERY_CAUSE,
                fingerprint: alternateFingerprint,
                status: "resolved",
                outcome: "restored",
                resolutionNote: input.mode === "quarantine_restore" && rescueRef
                  ? `Execution workspace dirty worktree quarantined on "${rescueRef.branchName}" and restored recorded branch "${inspection.fromBranch}".`
                  : `Execution workspace branch record reconciled from "${inspection.fromBranch}" to "${inspection.toBranch}".`,
              },
              tx,
            );
            if (recoveryAction) break;
          }
        }

        let restoredSourceIssue: ExecutionWorkspaceBranchReconcileResult["restoredSourceIssue"] = null;
        let sourceIssueStatusChanged = false;
        if (input.mode === "quarantine_restore") {
          const [sourceBefore] = await tx
            .select({
              id: issues.id,
              companyId: issues.companyId,
              status: issues.status,
              assigneeAgentId: issues.assigneeAgentId,
              assigneeUserId: issues.assigneeUserId,
              executionPolicy: issues.executionPolicy,
              executionState: issues.executionState,
              monitorNextCheckAt: issues.monitorNextCheckAt,
              monitorWakeRequestedAt: issues.monitorWakeRequestedAt,
              monitorLastTriggeredAt: issues.monitorLastTriggeredAt,
              monitorAttemptCount: issues.monitorAttemptCount,
              monitorNotes: issues.monitorNotes,
              monitorScheduledBy: issues.monitorScheduledBy,
            })
            .from(issues)
            .where(eq(issues.id, lockedWorkspace.sourceIssueId))
            .for("update");
          if (!sourceBefore) throw notFound("Source issue not found");

          const requestedStatus = quarantineRestoreRequestedSourceStatus(sourceBefore);
          const policy = normalizeIssueExecutionPolicy(sourceBefore.executionPolicy ?? null);
          const transition = applyIssueExecutionPolicyTransition({
            issue: sourceBefore,
            policy,
            previousPolicy: policy,
            requestedStatus,
            requestedAssigneePatch: {},
            actor: {
              agentId: input.actor.agentId ?? null,
              userId: input.actor.actorType === "user" ? input.actor.actorId : null,
            },
            commentBody: null,
          });
          const { issueService } = await import("./issues.js");
          const updatedIssue = await issueService(db).update(
            lockedWorkspace.sourceIssueId,
            {
              ...(requestedStatus ? { status: requestedStatus } : {}),
              ...transition.patch,
              actorAgentId: input.actor.agentId ?? null,
              actorUserId: input.actor.actorType === "user" ? input.actor.actorId : null,
              ...(transition.workflowControlledAssignment ? { workflowControlledAssignment: true } : {}),
            },
            tx,
          );
          if (!updatedIssue) throw notFound("Source issue not found");
          restoredSourceIssue = {
            id: updatedIssue.id,
            companyId: updatedIssue.companyId,
            status: updatedIssue.status,
            assigneeAgentId: updatedIssue.assigneeAgentId,
          };
          sourceIssueStatusChanged = sourceBefore.status !== updatedIssue.status;
        }

        // Keep all actor-authored comments on the central attribution path so
        // an agent reconcile records its signed responsible user and policy
        // reason just like comments written through the issue routes.
        const { issueService } = await import("./issues.js");
        const auditComment = await issueService(txDb).addComment(
          lockedWorkspace.sourceIssueId,
          formatBranchReconcileAuditComment({
            mode: input.mode,
            reason,
            workspaceId: existing.id,
            inspection,
            recoveryActionId: recoveryAction?.id ?? null,
            rescueRef,
          }),
          {
            agentId: input.actor.actorType === "agent" ? input.actor.agentId ?? undefined : undefined,
            userId: input.actor.actorType === "user" ? input.actor.actorId : undefined,
            runId: input.actor.runId,
          },
          {
            authorType: input.actor.actorType,
            authorizationReason: "execution_workspace_branch_reconcile",
          },
          tx,
        );

        return {
          workspace: toExecutionWorkspace(updatedRow, lockedRuntimeServices),
          inspection,
          recoveryAction,
          auditCommentId: auditComment?.id ?? null,
          rescueRef,
          restoredSourceIssue,
          sourceIssueStatusChanged,
        };
      });
    },

    clearEnvironmentSelection: async (companyId: string, environmentId: string) => {
      return db.transaction(async (tx) => {
        const rows = await tx
          .select({
            id: executionWorkspaces.id,
            metadata: executionWorkspaces.metadata,
          })
          .from(executionWorkspaces)
          .where(eq(executionWorkspaces.companyId, companyId));

        let cleared = 0;
        const updatedAt = new Date();
        for (const row of rows) {
          const metadata = (row.metadata as Record<string, unknown> | null) ?? null;
          const config = readExecutionWorkspaceConfig(metadata);
          if (config?.environmentId !== environmentId) continue;

          await tx
            .update(executionWorkspaces)
            .set({
              metadata: mergeExecutionWorkspaceConfig(metadata, { environmentId: null }),
              updatedAt,
            })
            .where(eq(executionWorkspaces.id, row.id));
          cleared += 1;
        }

        return cleared;
      });
    },
  };
}

export { toExecutionWorkspace };
