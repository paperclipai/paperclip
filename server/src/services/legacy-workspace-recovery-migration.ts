import { isDeepStrictEqual } from "node:util";
import { and, eq, inArray, sql } from "drizzle-orm";
import { environmentLeases, executionWorkspaces, heartbeatRuns, issues, workspaceOperations, type Db } from "@paperclipai/db";
import { readRemoteWorkspaceAuthority } from "@paperclipai/shared";
import { readNativeWorkspaceSyncReference, type NativeWorkspaceSyncReference } from "./native-runtime/native-workspace-sync.js";
import { executeUnsafeSql, getUnsafeSqlClient } from "./prepared-statements.js";

const LEGACY_WORKSPACE_TASK_RELATED_SQL = `
  with recursive lineage(id, parent_id, depth, path) as (
    select i.id, i.parent_id, 1, array[i.id]
    from issues i
    where i.company_id = $1::uuid and i.id = $2::uuid
    union all
    select p.id, p.parent_id, lineage.depth + 1, lineage.path || p.id
    from lineage
    join issues p on p.company_id = $1::uuid and p.id = lineage.parent_id
    where lineage.depth < 32 and not (p.id = any(lineage.path)) and lineage.id <> $3::uuid
  )
  select exists (select 1 from lineage where id = $3::uuid) as related`;

export type LegacyWorkspaceRecoverySource = {
  runId: string; issueId: string; reference: NativeWorkspaceSyncReference | null;
  recoveryAllocations?: { leaseId: string; providerLeaseId: string; remoteCwd: string }[] | null;
  unresolvedFinalization?: { phase: string; leaseOwner: string | null; leaseExpiresAt: string | null };
  onlineProof?: { schema: "paperclip.online-legacy-workspace-preservation.v1"; fingerprint: string };
};
export const LEGACY_WORKSPACE_RECOVERY_MIGRATION = "paperclip.legacy-workspace-recovery-migration.v1";

/** Migration preserves an unresolved coordinator, but it cannot replay
 * an old execution against a local copyback destination that is no longer its
 * authority. File recovery and explicit task continuation remain available. */
export function legacyWorkspaceRecoveryNotMigrated() {
  return sql`${heartbeatRuns.runnerProfileJson}->'legacyWorkspaceRecoveryMigration' is null`;
}

/** Child tasks can explicitly reuse an ancestor's workspace. The run's own
 * task remains the scope for its recovery files; migration never rebinds it. */
export async function isLegacyWorkspaceTaskRelated(db: Pick<Db, "select">, input: {
  companyId: string; issueId: string | null; sourceIssueId: string | null;
}) {
  if (!input.issueId || !input.sourceIssueId) return false;
  if (input.issueId === input.sourceIssueId) return true;
  const unsafeClient = getUnsafeSqlClient(db);
  if (unsafeClient) {
    const [row] = await executeUnsafeSql<{ related: boolean }>(
      unsafeClient,
      LEGACY_WORKSPACE_TASK_RELATED_SQL,
      [input.companyId, input.issueId, input.sourceIssueId],
    );
    return row?.related === true;
  }
  let current: string | null = input.issueId;
  const visited = new Set<string>();
  while (current && visited.size < 32 && !visited.has(current)) {
    if (current === input.sourceIssueId) return true;
    visited.add(current);
    const [issue] = await db.select({ parentId: issues.parentId }).from(issues)
      .where(and(eq(issues.companyId, input.companyId), eq(issues.id, current)));
    current = issue?.parentId ?? null;
  }
  return false;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type MigrationRunRow = {
  id: string;
  companyId: string;
  nativeIssueId: string | null;
  resultJson: Record<string, unknown> | null;
  runnerProfileJson: Record<string, unknown> | null;
};

type MigrationLeaseRow = {
  id: string;
  heartbeatRunId: string | null;
  issueId: string | null;
  providerLeaseId: string | null;
  metadata: Record<string, unknown> | null;
};

function parseRecoveryLeaseIds(run: {
  nativeIssueId: string | null;
  resultJson: Record<string, unknown> | null;
}): string[] | null {
  const recovery = run.resultJson?.workspaceRestoreRecovery as { schema?: unknown; leaseIds?: unknown } | undefined;
  const ids = recovery?.leaseIds;
  if (recovery?.schema !== "paperclip.workspace-restore-recovery.v1" || !Array.isArray(ids) || !ids.length
    || ids.some(id => typeof id !== "string" || !UUID_RE.test(id))
    || new Set(ids).size !== ids.length || !run.nativeIssueId) return null;
  return [...ids].sort();
}

function buildAllocationsFromLeases(
  run: { id: string; nativeIssueId: string | null },
  sortedIds: readonly string[],
  leasesById: ReadonlyMap<string, MigrationLeaseRow>,
): LegacyWorkspaceRecoverySource["recoveryAllocations"] {
  const allocations = [];
  for (const id of sortedIds) {
    const lease = leasesById.get(id);
    if (!lease || lease.heartbeatRunId !== run.id || lease.issueId !== run.nativeIssueId
      || !lease.providerLeaseId || typeof lease.metadata?.remoteCwd !== "string"
      || !lease.metadata.remoteCwd.startsWith("/")) return null;
    allocations.push({ leaseId: id, providerLeaseId: lease.providerLeaseId, remoteCwd: lease.metadata.remoteCwd });
  }
  return allocations;
}

/** Record every declared source, or none: partial preservation cannot release
 * the task's recovery hold. The recovery owner separately verifies provenance,
 * provider termination and archive bytes before writing its receipts. */
export async function readLegacyWorkspaceRecoveryAllocations(db: Pick<Db, "select">, run: {
  id: string; companyId: string; nativeIssueId: string | null; resultJson: Record<string, unknown> | null;
}): Promise<LegacyWorkspaceRecoverySource["recoveryAllocations"]> {
  const sortedIds = parseRecoveryLeaseIds(run);
  if (!sortedIds) return null;
  const leaseRows = await db.select({
    id: environmentLeases.id, heartbeatRunId: environmentLeases.heartbeatRunId, issueId: environmentLeases.issueId,
    providerLeaseId: environmentLeases.providerLeaseId, metadata: environmentLeases.metadata,
  }).from(environmentLeases).where(and(
    eq(environmentLeases.companyId, run.companyId), inArray(environmentLeases.id, sortedIds),
    eq(environmentLeases.heartbeatRunId, run.id), eq(environmentLeases.issueId, run.nativeIssueId!),
  ));
  return buildAllocationsFromLeases(run, sortedIds, new Map(leaseRows.map(row => [row.id, row])));
}

export type MigratedLegacyWorkspaceLookup =
  | { status: "none" }
  | { status: "invalid" }
  | { status: "migrated"; source: LegacyWorkspaceRecoverySource };

/**
 * Batched lookup backing both `readMigratedLegacyWorkspaceSource` and
 * `verifiedWorkspaceRepairRunIds` so migrated legacy workspaces stay O(1)
 * with a single validation path.
 */
export async function readMigratedLegacyWorkspaceSourcesForRuns(
  db: Pick<Db, "select">,
  companyId: string,
  entries: ReadonlyArray<{
    runId: string;
    reference: NativeWorkspaceSyncReference | null;
    run?: MigrationRunRow;
  }>,
  options?: { knownWorkspaceMetadataById?: ReadonlyMap<string, Record<string, unknown> | null> },
): Promise<Map<string, MigratedLegacyWorkspaceLookup>> {
  const results = new Map<string, MigratedLegacyWorkspaceLookup>();
  if (!entries.length) return results;

  const missingRunIds = [...new Set(entries.flatMap(entry => (entry.run ? [] : [entry.runId])))];
  const fetchedRuns = missingRunIds.length
    ? await db.select({
      id: heartbeatRuns.id, companyId: heartbeatRuns.companyId, nativeIssueId: heartbeatRuns.nativeIssueId,
      resultJson: sql<Record<string, unknown>>`jsonb_build_object('workspaceRestoreRecovery', ${heartbeatRuns.resultJson}->'workspaceRestoreRecovery')`,
      runnerProfileJson: sql<Record<string, unknown>>`jsonb_build_object(
        'legacyWorkspaceRecoveryMigration', ${heartbeatRuns.runnerProfileJson}->'legacyWorkspaceRecoveryMigration',
        'finalizedWorkspaceRecoveryMigration', ${heartbeatRuns.runnerProfileJson}->'finalizedWorkspaceRecoveryMigration',
        'nativeWorkspaceSync', ${heartbeatRuns.runnerProfileJson}->'nativeWorkspaceSync',
        'remoteWorkspace', ${heartbeatRuns.runnerProfileJson}->'remoteWorkspace')`,
    }).from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId), inArray(heartbeatRuns.id, missingRunIds)))
    : [];
  const runById = new Map<string, MigrationRunRow>(fetchedRuns.map(row => [row.id, row]));
  for (const entry of entries) if (entry.run) runById.set(entry.runId, entry.run);

  type Candidate = {
    runId: string;
    reference: NativeWorkspaceSyncReference | null;
    run: MigrationRunRow | undefined;
    runMarker: { workspaceId?: unknown } | undefined;
    workspaceId: string;
  };
  const candidates: Candidate[] = [];
  const missingWorkspaceIds = new Set<string>();

  for (const entry of entries) {
    const run = runById.get(entry.runId);
    const runMarker = run?.runnerProfileJson?.[entry.reference?.state === "finalized"
      ? "finalizedWorkspaceRecoveryMigration" : "legacyWorkspaceRecoveryMigration"] as { workspaceId?: unknown } | undefined;
    if (entry.reference?.state === "finalized" && runMarker == null) {
      results.set(entry.runId, { status: "none" });
      continue;
    }
    if (entry.reference?.state === "finalized"
      && !isDeepStrictEqual(entry.reference, readNativeWorkspaceSyncReference(run?.runnerProfileJson?.nativeWorkspaceSync))) {
      results.set(entry.runId, { status: "invalid" });
      continue;
    }
    const workspaceId = entry.reference?.workspaceId ?? runMarker?.workspaceId;
    if (typeof workspaceId !== "string" || !UUID_RE.test(workspaceId)) {
      results.set(entry.runId, { status: "none" });
      continue;
    }
    if (!options?.knownWorkspaceMetadataById?.has(workspaceId)) missingWorkspaceIds.add(workspaceId);
    candidates.push({ runId: entry.runId, reference: entry.reference, run, runMarker, workspaceId });
  }
  if (!candidates.length) return results;

  const workspaceMetaById = new Map<string, Record<string, unknown> | null>(options?.knownWorkspaceMetadataById ?? []);
  if (missingWorkspaceIds.size) {
    const wsRows = await db.select({ id: executionWorkspaces.id, metadata: executionWorkspaces.metadata })
      .from(executionWorkspaces).where(and(eq(executionWorkspaces.companyId, companyId), inArray(executionWorkspaces.id, [...missingWorkspaceIds])));
    for (const row of wsRows) workspaceMetaById.set(row.id, row.metadata);
  }

  type OpCandidate = Candidate & { operationId: string };
  const opCandidates: OpCandidate[] = [];
  for (const c of candidates) {
    const wsMetadata = workspaceMetaById.get(c.workspaceId);
    if (!readRemoteWorkspaceAuthority(wsMetadata)) {
      results.set(c.runId, c.reference?.state === "finalized" && c.runMarker != null ? { status: "invalid" } : { status: "none" });
      continue;
    }
    const marker = wsMetadata?.legacyWorkspaceRecoveryMigration as { schema?: unknown; operationId?: unknown } | undefined;
    if (marker?.schema !== LEGACY_WORKSPACE_RECOVERY_MIGRATION || typeof marker.operationId !== "string" || !UUID_RE.test(marker.operationId)
      || !isDeepStrictEqual(c.runMarker, { schema: LEGACY_WORKSPACE_RECOVERY_MIGRATION, operationId: marker.operationId, workspaceId: c.workspaceId })) {
      results.set(c.runId, { status: "invalid" });
      continue;
    }
    opCandidates.push({ ...c, operationId: marker.operationId });
  }
  if (!opCandidates.length) return results;

  const operationIds = [...new Set(opCandidates.map(c => c.operationId))];
  const opRows = await db.select({
    id: workspaceOperations.id, executionWorkspaceId: workspaceOperations.executionWorkspaceId, metadata: workspaceOperations.metadata,
  }).from(workspaceOperations).where(and(
    eq(workspaceOperations.companyId, companyId), inArray(workspaceOperations.id, operationIds),
    eq(workspaceOperations.phase, "remote_workspace_migration"), eq(workspaceOperations.status, "succeeded"),
  ));
  const opByKey = new Map(opRows.map(row => [`${row.executionWorkspaceId}:${row.id}`, row.metadata]));

  type LeaseCandidate = OpCandidate & { source: LegacyWorkspaceRecoverySource; runLeaseIds: string[] | null };
  const leaseCandidates: LeaseCandidate[] = [];
  const allLeaseIds = new Set<string>();
  const allLeaseRunIds = new Set<string>();

  for (const c of opCandidates) {
    const opMetadata = opByKey.get(`${c.workspaceId}:${c.operationId}`);
    const sources = opMetadata?.legacyRecoverySources;
    const source = Array.isArray(sources) ? sources.find(item => item && typeof item === "object"
      && item.runId === c.runId && typeof item.issueId === "string" && isDeepStrictEqual(item.reference, c.reference)) as LegacyWorkspaceRecoverySource | undefined : undefined;
    if (!source || source.issueId !== c.run?.nativeIssueId) {
      results.set(c.runId, { status: "invalid" });
      continue;
    }
    if (!c.reference && (c.run?.runnerProfileJson?.nativeWorkspaceSync != null || c.run?.runnerProfileJson?.remoteWorkspace != null)) {
      results.set(c.runId, { status: "invalid" });
      continue;
    }
    const runLeaseIds = !c.reference && c.run ? parseRecoveryLeaseIds(c.run) : null;
    if (runLeaseIds) {
      allLeaseRunIds.add(c.runId);
      for (const id of runLeaseIds) allLeaseIds.add(id);
    }
    if (source.recoveryAllocations) {
      let validIds = true;
      for (const allocation of source.recoveryAllocations) {
        if (typeof allocation.leaseId !== "string" || !UUID_RE.test(allocation.leaseId)) { validIds = false; break; }
        allLeaseIds.add(allocation.leaseId);
      }
      if (!validIds) { results.set(c.runId, { status: "invalid" }); continue; }
      allLeaseRunIds.add(c.runId);
    }
    leaseCandidates.push({ ...c, source, runLeaseIds });
  }

  const leaseRows = allLeaseIds.size
    ? await db.select({
      id: environmentLeases.id, heartbeatRunId: environmentLeases.heartbeatRunId, issueId: environmentLeases.issueId,
      providerLeaseId: environmentLeases.providerLeaseId, metadata: environmentLeases.metadata,
    }).from(environmentLeases).where(and(
      eq(environmentLeases.companyId, companyId),
      inArray(environmentLeases.id, [...allLeaseIds]),
      inArray(environmentLeases.heartbeatRunId, [...allLeaseRunIds]),
    ))
    : [];
  const leasesById = new Map<string, MigrationLeaseRow>(leaseRows.map(row => [row.id, row]));

  for (const c of leaseCandidates) {
    if (!c.reference) {
      const actualAllocations = c.run && c.runLeaseIds ? buildAllocationsFromLeases(c.run, c.runLeaseIds, leasesById) : null;
      if (!isDeepStrictEqual(c.source.recoveryAllocations ?? null, actualAllocations)) {
        results.set(c.runId, { status: "invalid" });
        continue;
      }
    }
    if (c.source.recoveryAllocations) {
      let valid = true;
      for (const allocation of c.source.recoveryAllocations) {
        const lease = leasesById.get(allocation.leaseId);
        if (!lease || lease.heartbeatRunId !== c.runId || lease.issueId !== c.source.issueId
          || lease.providerLeaseId !== allocation.providerLeaseId || lease.metadata?.remoteCwd !== allocation.remoteCwd) {
          valid = false;
          break;
        }
      }
      if (!valid) { results.set(c.runId, { status: "invalid" }); continue; }
    }
    results.set(c.runId, { status: "migrated", source: c.source });
  }
  return results;
}

/** This receipt changes where recovery may save files; it never certifies that
 * a provider stopped or that its files were recovered. The recovery owner must
 * still validate allocation provenance and termination before exporting. */
export async function readMigratedLegacyWorkspaceSource(db: Pick<Db, "select">, input: {
  companyId: string; runId: string; reference: NativeWorkspaceSyncReference | null;
}): Promise<LegacyWorkspaceRecoverySource | null> {
  const lookup = (await readMigratedLegacyWorkspaceSourcesForRuns(db, input.companyId, [
    { runId: input.runId, reference: input.reference },
  ])).get(input.runId);
  if (lookup?.status === "invalid") throw new Error("legacy_workspace_migration_receipt_invalid");
  return lookup?.status === "migrated" ? lookup.source : null;
}

export async function hasMigratedLegacyWorkspaceSource(...args: Parameters<typeof readMigratedLegacyWorkspaceSource>) {
  return Boolean(await readMigratedLegacyWorkspaceSource(...args));
}
