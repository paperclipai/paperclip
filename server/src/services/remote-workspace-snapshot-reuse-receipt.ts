import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { executionWorkspaceSnapshots, heartbeatRuns, workspaceOperations, type Db } from "@paperclipai/db";
import type { RemoteWorkspaceRunReference } from "@paperclipai/shared";

type Snapshot = typeof executionWorkspaceSnapshots.$inferSelect;

export type SnapshotReuseOperationRow = {
  id: string;
  issueId: string | null;
  executionWorkspaceId: string | null;
  phase: string;
  status: string;
  metadata: Record<string, unknown> | null;
};

export type DeletedSnapshotProofRow = {
  executionWorkspaceId: string;
  sourceOperationId: string;
  sourceRunId: string | null;
  epoch: number;
  parentSnapshotId: string | null;
  generation: number;
  objectKey: string | null;
  sha256: string | null;
  byteSize: number | null;
  key: unknown;
  manifestDigest: string | null;
  metadata: Record<string, unknown> | null;
};

function hasValidSnapshotReuseInputs(companyId: string, reference: RemoteWorkspaceRunReference, snapshot: Snapshot): boolean {
  return Boolean(
    reference.state === "saved" && reference.snapshotId === snapshot.id && snapshot.companyId === companyId
    && snapshot.executionWorkspaceId === reference.workspaceId && ["committed", "superseded"].includes(snapshot.status)
    && snapshot.objectKey?.startsWith(`${companyId}/workspace-snapshots/${reference.workspaceId}/${snapshot.id}/`)
    && snapshot.key && snapshot.sha256 && snapshot.manifestDigest && snapshot.byteSize,
  );
}

function verifySingleSnapshotReuseReceipt(
  snapshot: Snapshot,
  rows: ReadonlyArray<{ id: string; metadata: Record<string, unknown> | null; generation: number }>,
): string | null {
  if (rows.length !== 1) return null;
  const [receipt] = rows, work = receipt!.metadata?.saveWork;
  if (receipt!.generation <= snapshot.generation || receipt!.metadata?.generation !== receipt!.generation
    || !work || typeof work !== "object" || Array.isArray(work)) return null;
  const settled = work as Record<string, unknown>;
  if (settled.schema !== "paperclip.remote-workspace-save-work.v1" || settled.unknown !== false
    || !Array.isArray(settled.activeIds) || settled.activeIds.length !== 0
    || typeof settled.quiescedAt !== "string" || !Number.isFinite(Date.parse(settled.quiescedAt))) return null;
  return receipt!.id;
}

export function evaluateWorkspaceSnapshotReuse(input: {
  companyId: string;
  issueId: string;
  runId: string;
  reference: RemoteWorkspaceRunReference;
  snapshot: Snapshot;
  operations: readonly SnapshotReuseOperationRow[];
  deletedSnapshotsByOperationId: ReadonlyMap<string, readonly DeletedSnapshotProofRow[]>;
}): string | null {
  const { companyId, issueId, runId, reference, snapshot, operations, deletedSnapshotsByOperationId } = input;
  if (!hasValidSnapshotReuseInputs(companyId, reference, snapshot)) return null;
  const matches: Array<{ id: string; metadata: Record<string, unknown> | null; generation: number }> = [];
  for (const op of operations) {
    const cleanup = op.metadata?.exportCleanup as Record<string, unknown> | undefined;
    if (op.issueId !== issueId || op.executionWorkspaceId !== reference.workspaceId || op.phase !== "remote_workspace_snapshot"
      || op.status !== "succeeded" || op.metadata?.boundary !== "final" || op.metadata?.epoch == null
      || String(op.metadata.epoch) !== String(reference.epoch) || op.metadata?.parentSnapshotId !== snapshot.id
      || op.metadata?.snapshotId !== snapshot.id || op.metadata?.reusedSnapshotId !== snapshot.id || op.metadata?.sha256 !== snapshot.sha256
      || cleanup?.leaseId !== reference.leaseId || cleanup?.providerLeaseId !== reference.providerLeaseId
      || cleanup?.remoteCwd !== reference.remoteCwd) continue;
    for (const del of deletedSnapshotsByOperationId.get(op.id) ?? []) {
      const uploads = del.metadata?.uploads;
      if (del.executionWorkspaceId === reference.workspaceId && del.sourceRunId === runId && del.epoch === reference.epoch
        && del.parentSnapshotId === snapshot.id && del.objectKey === null && del.sha256 === null && del.byteSize === null
        && del.key === null && del.manifestDigest === null && (uploads == null || (Array.isArray(uploads) && uploads.length === 0))) {
        matches.push({ id: op.id, metadata: op.metadata, generation: del.generation });
      }
    }
  }
  return verifySingleSnapshotReuseReceipt(snapshot, matches);
}

export async function verifiedWorkspaceSnapshotReuse(db: Pick<Db, "select">, input: {
  companyId: string; issueId: string; runId: string; reference: RemoteWorkspaceRunReference; snapshot: Snapshot;
}): Promise<string | null> {
  const { reference, snapshot } = input;
  if (!hasValidSnapshotReuseInputs(input.companyId, reference, snapshot)) return null;
  const rows = await db.select({ id: workspaceOperations.id, metadata: workspaceOperations.metadata,
    generation: executionWorkspaceSnapshots.generation }).from(workspaceOperations)
    .innerJoin(executionWorkspaceSnapshots, and(
      eq(executionWorkspaceSnapshots.companyId, input.companyId),
      eq(executionWorkspaceSnapshots.executionWorkspaceId, reference.workspaceId),
      eq(executionWorkspaceSnapshots.sourceOperationId, workspaceOperations.id),
      eq(executionWorkspaceSnapshots.sourceRunId, input.runId),
      eq(executionWorkspaceSnapshots.epoch, reference.epoch),
      eq(executionWorkspaceSnapshots.parentSnapshotId, snapshot.id),
      eq(executionWorkspaceSnapshots.status, "deleted"),
      isNull(executionWorkspaceSnapshots.objectKey), isNull(executionWorkspaceSnapshots.sha256),
      isNull(executionWorkspaceSnapshots.byteSize), isNull(executionWorkspaceSnapshots.key),
      isNull(executionWorkspaceSnapshots.manifestDigest),
      sql`coalesce(${executionWorkspaceSnapshots.metadata}->'uploads', '[]'::jsonb) = '[]'::jsonb`))
    .where(and(eq(workspaceOperations.companyId, input.companyId), eq(workspaceOperations.issueId, input.issueId),
      eq(workspaceOperations.executionWorkspaceId, reference.workspaceId), eq(workspaceOperations.heartbeatRunId, input.runId),
      eq(workspaceOperations.phase, "remote_workspace_snapshot"), eq(workspaceOperations.status, "succeeded"),
      sql`${workspaceOperations.metadata}->>'boundary' = 'final'`,
      sql`${workspaceOperations.metadata}->>'epoch' = ${String(reference.epoch)}`,
      sql`${workspaceOperations.metadata}->>'parentSnapshotId' = ${snapshot.id}`,
      sql`${workspaceOperations.metadata}->>'snapshotId' = ${snapshot.id}`,
      sql`${workspaceOperations.metadata}->>'reusedSnapshotId' = ${snapshot.id}`,
      sql`${workspaceOperations.metadata}->>'sha256' = ${snapshot.sha256}`,
      sql`${workspaceOperations.metadata}#>>'{exportCleanup,leaseId}' = ${reference.leaseId}`,
      sql`${workspaceOperations.metadata}#>>'{exportCleanup,providerLeaseId}' = ${reference.providerLeaseId}`,
      sql`${workspaceOperations.metadata}#>>'{exportCleanup,remoteCwd}' = ${reference.remoteCwd}`)).limit(2);
  return verifySingleSnapshotReuseReceipt(snapshot, rows);
}

export function evaluateUnchangedRestoredSnapshot(input: {
  companyId: string;
  issueId: string;
  reference: RemoteWorkspaceRunReference;
  snapshot: Snapshot;
  run: { executionStage: string | null; resultJson: Record<string, unknown> | null } | undefined;
  operations: readonly SnapshotReuseOperationRow[];
}): string | null {
  const { companyId, issueId, reference, snapshot, run, operations } = input;
  if (reference.state !== "saved" || reference.snapshotId !== snapshot.id || snapshot.companyId !== companyId
    || snapshot.executionWorkspaceId !== reference.workspaceId || !["committed", "superseded"].includes(snapshot.status)
    || !snapshot.sha256) return null;
  const recovery = run?.resultJson?.executionRecovery as Record<string, unknown> | undefined;
  if (run?.executionStage !== "preparing" || recovery?.kind !== "bootstrap" || recovery.providerWorkStarted !== false) return null;
  if (operations.some(operation => operation.phase === "remote_workspace_snapshot")) return null;
  const restores = operations.filter(operation => {
    const cleanup = operation.metadata?.exportCleanup as Record<string, unknown> | undefined;
    return operation.status === "succeeded" && operation.issueId === issueId
      && operation.executionWorkspaceId === reference.workspaceId && operation.metadata?.epoch === reference.epoch
      && operation.metadata?.snapshotId === snapshot.id && cleanup?.leaseId === reference.leaseId
      && cleanup?.providerLeaseId === reference.providerLeaseId && cleanup?.remoteCwd === reference.remoteCwd;
  });
  return restores.length === 1 ? restores[0]!.id : null;
}

export async function verifiedUnchangedRestoredSnapshot(db: Pick<Db, "select">, input: {
  companyId: string; issueId: string; runId: string; reference: RemoteWorkspaceRunReference; snapshot: Snapshot;
}): Promise<string | null> {
  const { reference, snapshot } = input;
  if (reference.state !== "saved" || reference.snapshotId !== snapshot.id || snapshot.companyId !== input.companyId
    || snapshot.executionWorkspaceId !== reference.workspaceId || !["committed", "superseded"].includes(snapshot.status)
    || !snapshot.sha256) return null;
  const [run] = await db.select({ resultJson: heartbeatRuns.resultJson, executionStage: heartbeatRuns.executionStage })
    .from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.id, input.runId)));
  const recovery = run?.resultJson?.executionRecovery as Record<string, unknown> | undefined;
  if (run?.executionStage !== "preparing" || recovery?.kind !== "bootstrap" || recovery.providerWorkStarted !== false) return null;
  const operations = await db.select({ id: workspaceOperations.id, phase: workspaceOperations.phase,
    status: workspaceOperations.status, metadata: workspaceOperations.metadata, issueId: workspaceOperations.issueId,
    executionWorkspaceId: workspaceOperations.executionWorkspaceId }).from(workspaceOperations).where(and(
    eq(workspaceOperations.companyId, input.companyId), eq(workspaceOperations.heartbeatRunId, input.runId),
    inArray(workspaceOperations.phase, ["remote_workspace_restore", "remote_workspace_snapshot"])));
  return evaluateUnchangedRestoredSnapshot({
    companyId: input.companyId, issueId: input.issueId, reference, snapshot, run, operations,
  });
}
