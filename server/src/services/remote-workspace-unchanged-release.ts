import { and, eq, sql } from "drizzle-orm";
import { executionWorkspaces, heartbeatRuns, type Db } from "@paperclipai/db";
import {
  readRemoteWorkspaceAuthority, remoteWorkspaceSourceSchema,
  type RemoteWorkspaceAuthority, type RemoteWorkspaceRunReference, type RemoteWorkspaceSource,
} from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import { wakeWorkspaceBusyWaitersInTx } from "../modules/run-dispatch/index.js";
import { persistActivity } from "./activity-log.js";
import { notifyCancelledWorkspacePreservation } from "./cancelled-workspace-preservation-notifications.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { notifyRemoteWorkspaceSnapshots } from "./remote-workspace-snapshot-retention.js";
import { notifyTerminalWorkspaceWork } from "./terminal-workspace-work.js";
import {
  proveRemoteWorkspaceUnchanged, readUnchangedBaseline, UNCHANGED_BASELINE_KEY,
} from "./remote-workspace-unchanged-proof.js";

type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Workspace = Pick<typeof executionWorkspaces.$inferSelect, "id" | "companyId" | "metadata">;

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

export function remoteWorkspaceRunReference(
  workspaceId: string,
  authority: RemoteWorkspaceAuthority,
  state: "prepared" | "saved",
): RemoteWorkspaceRunReference {
  if (!authority.location) throw new Error("remote_workspace_location_missing");
  return {
    schema: "paperclip.remote-workspace-run.v1",
    workspaceId,
    epoch: authority.epoch,
    leaseId: authority.location.leaseId,
    providerLeaseId: authority.location.providerLeaseId,
    remoteCwd: authority.location.remoteCwd,
    state,
    snapshotId: authority.snapshotId,
  };
}

export async function persistRunReference(
  tx: Transaction,
  companyId: string,
  runId: string,
  value: RemoteWorkspaceRunReference,
  lockedRun?: {
    profile: Record<string, unknown> | null;
    issueId: string | null;
  },
) {
  let profile: Record<string, unknown> | null;
  let resolvedIssueId: string | null;
  if (lockedRun) {
    profile = lockedRun.profile;
    resolvedIssueId = lockedRun.issueId;
  } else {
    const [run] = await tx.select({
      profile: heartbeatRuns.runnerProfileJson,
      nativeIssueId: heartbeatRuns.nativeIssueId,
      issueId: heartbeatRuns.issueId,
      contextIssueId: sql<unknown>`${heartbeatRuns.contextSnapshot}->'issueId'`,
    }).from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.id, runId))).for("update");
    if (!run) throw new Error("remote_workspace_run_missing");
    profile = run.profile;
    resolvedIssueId = run.nativeIssueId ?? run.issueId ?? (typeof run.contextIssueId === "string" ? run.contextIssueId : null);
  }
  await notifyCancelledWorkspacePreservation(tx, { companyId, runId });
  await tx.update(heartbeatRuns).set({ runnerProfileJson: { ...profile, remoteWorkspace: value }, updatedAt: new Date() })
    .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.id, runId)));
  return resolvedIssueId;
}

/** The caller retains execution admission and provider ownership; this owns file authority. */
export function isSavedWorkspaceRepository(
  workspace: Workspace,
  authority: RemoteWorkspaceAuthority,
  repository: NonNullable<RemoteWorkspaceSource["repositories"]>[number],
) {
  if (authority.snapshotId === null) return false;
  const receipt = workspace.metadata?.remoteWorkspaceSnapshotRepositories;
  let repositories = authority.source.repositories ?? [];
  if (receipt !== undefined) {
    const saved = object(receipt);
    if (saved.snapshotId !== authority.snapshotId || !Array.isArray(saved.repositories)) throw new Error("remote_workspace_snapshot_source_mismatch");
    repositories = remoteWorkspaceSourceSchema.parse({ kind: "empty", repositories: saved.repositories }).repositories ?? [];
  }
  return repositories.some(saved =>
    saved.id === repository.id && saved.relativePath === repository.relativePath && saved.repoUrl === repository.repoUrl
    && (saved.ref ?? "HEAD") === (repository.ref ?? "HEAD") && saved.pinnedCommit === repository.pinnedCommit
    && (saved.readOnly ?? false) === (repository.readOnly ?? false));
}

/**
 * Hand a workspace on at its saved version when its writer ended without
 * changing it (see proveRemoteWorkspaceUnchanged). The caller holds the
 * workspace row lock. Returns null, changing nothing, when the proof fails or
 * the writer run is locked by another transaction; its full save still applies.
 */
export async function releaseUnchangedRemoteWorkspaceWriter(tx: Transaction, input: {
  workspace: typeof executionWorkspaces.$inferSelect; authority: RemoteWorkspaceAuthority;
  callerOwnsWriter?: boolean; allowWithRequiredWorkspaceRecovery?: boolean; wakeWaiters?: boolean;
}): Promise<{ workspace: typeof executionWorkspaces.$inferSelect; authority: RemoteWorkspaceAuthority } | null> {
  const { workspace, authority } = input;
  const runId = authority.writerRunId;
  if (!runId || !authority.dirty || !authority.snapshotId || !readUnchangedBaseline(workspace.metadata)) return null;
  // Never wait on a writer run another transaction holds; that owner settles it.
  const [writer] = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, workspace.companyId), eq(heartbeatRuns.id, runId))).for("update", { skipLocked: true });
  if (!writer) return null;
  const proof = await proveRemoteWorkspaceUnchanged(tx as unknown as Db, { workspace, authority,
    callerOwnsWriter: input.callerOwnsWriter,
    allowWithRequiredWorkspaceRecovery: input.allowWithRequiredWorkspaceRecovery,
    isSavedRepository: repository => isSavedWorkspaceRepository(workspace, authority, repository) });
  if (!proof.proven) {
    logger.info({ runId, workspaceId: workspace.id, reason: proof.reason }, "Remote workspace keeps its full save");
    return null;
  }
  const at = new Date();
  const released: RemoteWorkspaceAuthority = { ...authority, dirty: false, writerRunId: null };
  const [saved] = await tx.update(executionWorkspaces).set({ metadata: { ...workspace.metadata, remoteWorkspace: released,
    [UNCHANGED_BASELINE_KEY]: { ...proof.baseline, releasedAt: at.toISOString() } }, updatedAt: at })
    .where(eq(executionWorkspaces.id, workspace.id)).returning();
  await persistRunReference(tx, workspace.companyId, runId, remoteWorkspaceRunReference(workspace.id, released, "saved"));
  await notifyRemoteWorkspaceSnapshots(tx, `workspace:${workspace.id}`);
  await notifyTerminalWorkspaceWork(tx, `workspace:${workspace.id}`);
  await notifyDeliveryWork(tx, DELIVERY_QUEUES.executionReplacement);
  if (input.wakeWaiters !== false) await wakeWorkspaceBusyWaitersInTx(tx as unknown as Db, { companyId: workspace.companyId,
    runId, contextSnapshot: null, scheduledRetryReason: null, now: at });
  await persistActivity(tx as unknown as Db, { companyId: workspace.companyId, actorType: "system", actorId: "remote-workspaces",
    action: "workspace.snapshot_skipped_unchanged", entityType: "execution_workspace", entityId: workspace.id, runId,
    details: { snapshotId: authority.snapshotId, epoch: authority.epoch } });
  return { workspace: saved!, authority: released };
}

/** Locks the workspace and releases `runId` as its unchanged ended writer, if provable. */
export async function releaseUnchangedRemoteWorkspaceWriterById(tx: Transaction, input: {
  companyId: string; workspaceId: string; runId: string;
}) {
  const [workspace] = await tx.select().from(executionWorkspaces).where(and(eq(executionWorkspaces.companyId, input.companyId),
    eq(executionWorkspaces.id, input.workspaceId))).for("update");
  const authority = readRemoteWorkspaceAuthority(workspace?.metadata);
  if (!workspace || !authority || authority.writerRunId !== input.runId) return null;
  return releaseUnchangedRemoteWorkspaceWriter(tx, { workspace, authority });
}
