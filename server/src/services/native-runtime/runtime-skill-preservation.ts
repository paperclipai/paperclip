import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import {
  agentTaskSessions,
  companySkillRepositorySnapshots as snapshots,
  environmentLeases,
  heartbeatRuns,
  nativeRunFinalizations,
  type Db,
} from "@paperclipai/db";
import { resolvePaperclipInstanceRoot } from "../../home-paths.js";
import {
  isCompanyStorageRouter,
  resolveEffectiveStorageDestinationNamespace,
} from "../../storage/company-storage-router.js";
import { isRemoteObjectStorageProvider, type StorageService } from "../../storage/types.js";
import { getStorageService } from "../../storage/index.js";
import { skillPackageStore, withSkillPackageReadScope } from "../skill-package-store.js";
import { assertSkillSnapshotPath, snapshotFile, skillSnapshotHash } from "../skill-snapshot.js";
import { ensureSkillCacheDirectory } from "../skill-package-cache.js";
import {
  skillRunDirectlyActiveConditionSql,
  skillRunNeedsFilesSql,
  unsettledEnvironmentLeaseConditionSql,
  unsettledFinalizationConditionSql,
} from "../skill-version-pins.js";
import { inUuidArray } from "../../database-id-filter.js";
import { inspectFileManifest, verifyFileManifest } from "../file-manifest-cache.js";
import { logActivity, publishActivity, type ActivityPublication } from "../activity-log.js";
import { withRuntimeAssetUse } from "./runtime-asset-retention.js";
import { admittedRuntimeSkills, hasUnversionedRuntimeSkillInputSql, readRuntimeSkillPreservation,
  RUNTIME_SKILL_PRESERVATION_KEY, RUNTIME_SKILL_PRESERVATION_SCHEMA, sameRuntimeSkill,
  type PreservedRuntimeSkill, type RuntimeSkillPreservation } from "./runtime-skill-preservation-reference.js";
import type { NativeExecutionInput, NativeRuntimeAssetReference, NativeRuntimeContextSnapshot } from "../../vendor/paperclip-runner/index.js";

const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const retainedRuntimeSkillsSql = () => and(hasUnversionedRuntimeSkillInputSql(), or(skillRunNeedsFilesSql(),
  sql`exists (select 1 from agent_task_sessions s where s.company_id = ${heartbeatRuns.companyId}
    and s.agent_id = ${heartbeatRuns.agentId} and s.last_run_id = ${heartbeatRuns.id})`));
type ManifestFile = { path: string; sha256: string; mode: number; size: number };
function manifestFiles(asset: NativeRuntimeAssetReference, text: string): ManifestFile[] {
  if (Buffer.byteLength(text) > 4 * 1024 * 1024 || hash(text) !== asset.manifestDigest) throw new Error("runtime_skill_manifest_digest_mismatch");
  const manifest = JSON.parse(text);
  if (manifest.schema !== "paperclip.runtime-asset-manifest.v1" || manifest.digest !== asset.digest
    || manifest.fileCount !== asset.fileCount || manifest.totalBytes !== asset.totalBytes
    || !Array.isArray(manifest.files) || manifest.files.length !== asset.fileCount
    || manifest.files.length > 10_000 || asset.totalBytes > 64 * 1024 * 1024) throw new Error("runtime_skill_manifest_invalid");
  const files: ManifestFile[] = manifest.files;
  const seen = new Set<string>();
  for (const file of files) {
    assertSkillSnapshotPath(file.path);
    if (seen.has(file.path) || !/^[a-f0-9]{64}$/.test(file.sha256) || !Number.isSafeInteger(file.size) || file.size < 0
      || !Number.isInteger(file.mode) || file.mode < 0 || (file.mode & ~0o555) !== 0) throw new Error("runtime_skill_manifest_invalid");
    seen.add(file.path);
  }
  if (hash(JSON.stringify(files)) !== asset.digest || files.reduce((n, f) => n + f.size, 0) !== asset.totalBytes) throw new Error("runtime_skill_manifest_invalid");
  return files;
}
/** The admitted bundle's source is not on this filesystem: its directory,
 * manifest or a listed file is gone, or it was written under another instance
 * root. Only the source readers throw it; every other failure is real. */
export class RuntimeSkillSourceAbsent extends Error {
  constructor(readonly reason: "path_mismatch" | "missing") { super(`runtime_skill_source_absent:${reason}`); }
}
const missingPath = (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException | undefined)?.code ?? "");
async function sourceRead<T>(read: () => Promise<T>): Promise<T> {
  try { return await read(); }
  catch (error) { throw missingPath(error) ? new RuntimeSkillSourceAbsent("missing") : error; }
}
type PackageRow = { contentHash: string; storage: typeof snapshots.$inferSelect.storage } | undefined;
/** The one durability test for a preserved asset. "metadata" trusts the
 * package row; "object" also reads the stored package back. A storage error
 * during the object read propagates: it is not evidence either way. */
function preservedAssetRowDurable(asset: PreservedRuntimeSkill, row: PackageRow) {
  try { manifestFiles(asset.bundle, asset.manifestText); } catch { return false; }
  return isRemoteObjectStorageProvider(row?.storage?.provider) && row?.storage?.durable === true && row.contentHash === asset.packageContentHash;
}
async function loadPreservedAssetPackageRows(
  db: Db,
  companyId: string,
  snapshotIds: readonly string[],
): Promise<Map<string, NonNullable<PackageRow>>> {
  const uniqueIds = [...new Set(snapshotIds)];
  if (uniqueIds.length === 0) return new Map();
  const rows = await db
    .select({ id: snapshots.id, contentHash: snapshots.contentHash, storage: snapshots.storage })
    .from(snapshots)
    .where(and(eq(snapshots.companyId, companyId), inArray(snapshots.id, uniqueIds)));
  return new Map(rows.map((row) => [row.id, { contentHash: row.contentHash, storage: row.storage }]));
}

async function preservedAssetDurable(store: ReturnType<typeof skillPackageStore>, companyId: string, asset: PreservedRuntimeSkill,
  verify: "metadata" | "object", signal?: AbortSignal) {
  const row = await store.descriptor(companyId, asset.packageSnapshotId).catch(() => undefined);
  if (!preservedAssetRowDurable(asset, row)) return false;
  return verify === "metadata" || await store.verifyDurable(companyId, asset.packageSnapshotId, signal);
}
export async function readLocalManifest(asset: NativeRuntimeAssetReference) {
  const root = path.join(resolvePaperclipInstanceRoot(), "runtime-context-assets");
  const expected = path.join(root, "bundles", asset.digest);
  if (asset.rootPath !== expected) throw new RuntimeSkillSourceAbsent("path_mismatch");
  await sourceRead(() => ensureSkillCacheDirectory(expected));
  await sourceRead(() => ensureSkillCacheDirectory(path.join(root, "manifests")));
  const handle = await sourceRead(() => fs.open(path.join(root, "manifests", `${asset.digest}.json`), constants.O_RDONLY | constants.O_NOFOLLOW));
  let text: string;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4 * 1024 * 1024) throw new Error("runtime_skill_manifest_invalid");
    text = await handle.readFile("utf8");
  } finally { await handle.close(); }
  const entries = manifestFiles(asset, text);
  return { expected, manifestText: text, entries };
}
async function readSource(asset: NativeRuntimeAssetReference) {
  const { expected, manifestText, entries } = await readLocalManifest(asset);
  const inspected = await inspectFileManifest(expected, entries.map(f => ({ ...f, executable: Boolean(f.mode & 0o111) })));
  if (inspected === "missing") throw new RuntimeSkillSourceAbsent("missing");
  if (inspected === "changed") throw new Error("runtime_skill_source_changed");
  const files = [];
  for (const entry of entries) {
    const handle = await sourceRead(() => fs.open(path.join(expected, entry.path), constants.O_RDONLY | constants.O_NOFOLLOW));
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.size !== entry.size || (stat.mode & 0o777) !== entry.mode) throw new Error("runtime_skill_source_changed");
      const bytes = await handle.readFile();
      if (bytes.length !== entry.size || hash(bytes) !== entry.sha256) throw new Error("runtime_skill_source_changed");
      files.push(snapshotFile(entry.path, entry.path === "SKILL.md" ? "skill" : "other", bytes, Boolean(entry.mode & 0o111)));
    } finally { await handle.close(); }
  }
  return { manifestText, files };
}

type CachedPreservedSkill = {
  manifestText: string;
  packageSnapshotId: string;
  packageContentHash: string;
  verifiedAt: number;
};

const MAX_VERIFIED_PRESERVED_SKILLS = 256;
const VERIFIED_PRESERVED_SKILL_TTL_MS = 30 * 60_000;
const verifiedPreservedSkillsByStorage = new WeakMap<StorageService, Map<string, CachedPreservedSkill>>();

function verifiedPreservedSkillsMap(storage: StorageService): Map<string, CachedPreservedSkill> {
  let map = verifiedPreservedSkillsByStorage.get(storage);
  if (!map) {
    map = new Map();
    verifiedPreservedSkillsByStorage.set(storage, map);
  }
  return map;
}

function verifiedPreservedSkillKey(companyId: string, destinationNamespace: string, bundle: NativeRuntimeAssetReference): string {
  return `${resolvePaperclipInstanceRoot()}:${companyId}:${destinationNamespace}:${bundle.digest}:${bundle.manifestDigest}:${bundle.fileCount}:${bundle.totalBytes}`;
}

function rememberVerifiedPreservedSkill(
  storage: StorageService,
  key: string,
  entry: CachedPreservedSkill,
): void {
  const map = verifiedPreservedSkillsMap(storage);
  map.delete(key);
  while (map.size >= MAX_VERIFIED_PRESERVED_SKILLS) {
    map.delete(map.keys().next().value!);
  }
  map.set(key, entry);
}

function collectVerifiedPreservedSkills(
  companyId: string,
  storage: StorageService,
  destinationNamespace: string,
  admitted: ReturnType<typeof admittedRuntimeSkills>,
): Map<number, { cacheKey: string; candidate: PreservedRuntimeSkill }> {
  const cacheMap = verifiedPreservedSkillsMap(storage);
  const now = Date.now();
  const cachedBySkillIndex = new Map<number, { cacheKey: string; candidate: PreservedRuntimeSkill }>();
  for (let index = 0; index < admitted.skills.length; index++) {
    const skill = admitted.skills[index]!;
    const cacheKey = verifiedPreservedSkillKey(companyId, destinationNamespace, skill.bundle);
    const cached = cacheMap.get(cacheKey);
    if (cached && now - cached.verifiedAt < VERIFIED_PRESERVED_SKILL_TTL_MS) {
      cachedBySkillIndex.set(index, {
        cacheKey,
        candidate: {
          key: skill.key,
          runtimeName: skill.runtimeName,
          bundle: skill.bundle,
          manifestText: cached.manifestText,
          packageSnapshotId: cached.packageSnapshotId,
          packageContentHash: cached.packageContentHash,
        },
      });
    } else if (cached) {
      cacheMap.delete(cacheKey);
    }
  }
  return cachedBySkillIndex;
}

async function captureSkills(
  db: Db,
  companyId: string,
  admitted: ReturnType<typeof admittedRuntimeSkills>,
  storage?: StorageService,
  signal?: AbortSignal,
  options?: {
    allowVerifiedCache?: boolean;
    preloadedCache?: {
      cachedBySkillIndex: Map<number, { cacheKey: string; candidate: PreservedRuntimeSkill }>;
      batchedRows: Map<string, NonNullable<PackageRow>>;
    };
  },
) {
  const shared = storage ?? getStorageService();
  const store = skillPackageStore(db, shared);
  const allowCache = options?.allowVerifiedCache === true;
  const cacheMap = allowCache ? verifiedPreservedSkillsMap(shared) : null;
  const destinationNamespace = cacheMap
    ? await resolveEffectiveStorageDestinationNamespace(shared, companyId)
    : "";
  const cachedBySkillIndex = cacheMap
    ? options?.preloadedCache?.cachedBySkillIndex ?? collectVerifiedPreservedSkills(companyId, shared, destinationNamespace, admitted)
    : new Map<number, { cacheKey: string; candidate: PreservedRuntimeSkill }>();
  const batchedRows = cacheMap && cachedBySkillIndex.size > 0
    ? options?.preloadedCache?.batchedRows ?? await loadPreservedAssetPackageRows(
        db,
        companyId,
        [...cachedBySkillIndex.values()].map((entry) => entry.candidate.packageSnapshotId),
      ).catch(() => new Map<string, NonNullable<PackageRow>>())
    : new Map<string, NonNullable<PackageRow>>();
  return Promise.all(admitted.skills.map(async (skill, index): Promise<PreservedRuntimeSkill> => {
    signal?.throwIfAborted();
    const cacheKey = cacheMap ? verifiedPreservedSkillKey(companyId, destinationNamespace, skill.bundle) : null;
    const cachedEntry = cachedBySkillIndex.get(index);
    if (cacheMap && cachedEntry) {
      if (preservedAssetRowDurable(cachedEntry.candidate, batchedRows.get(cachedEntry.candidate.packageSnapshotId))) {
        return cachedEntry.candidate;
      }
      cacheMap.delete(cachedEntry.cacheKey);
    }
    const captured = await withRuntimeAssetUse(skill.bundle.digest, () => readSource(skill.bundle), "exclusive");
    const packageSnapshotId = await store.prepare(companyId, captured.files, true, signal);
    if (!await store.verifyDurable(companyId, packageSnapshotId, signal)) throw new Error("runtime_skill_package_not_durable");
    const packageContentHash = skillSnapshotHash(captured.files);
    if (cacheKey) {
      rememberVerifiedPreservedSkill(shared, cacheKey, {
        manifestText: captured.manifestText,
        packageSnapshotId,
        packageContentHash,
        verifiedAt: Date.now(),
      });
    }
    return {
      key: skill.key,
      runtimeName: skill.runtimeName,
      bundle: skill.bundle,
      manifestText: captured.manifestText,
      packageSnapshotId,
      packageContentHash,
    };
  }));
}

async function lockPackages(db: Db, companyId: string, assets: PreservedRuntimeSkill[]) {
  if (assets.length === 0) return;
  const uniqueIds = [...new Set(assets.map((asset) => asset.packageSnapshotId))].sort();
  const rows = await db
    .select()
    .from(snapshots)
    .where(and(eq(snapshots.companyId, companyId), inArray(snapshots.id, uniqueIds)))
    .orderBy(asc(snapshots.id))
    .for("update");
  const rowById = new Map(rows.map((row) => [row.id, row]));
  for (const asset of assets) {
    if (!preservedAssetRowDurable(asset, rowById.get(asset.packageSnapshotId))) {
      throw new Error("runtime_skill_package_not_durable");
    }
  }
}

type Admission = { companyId: string; runId: string; agentId: string; issueId: string; execution: NativeExecutionInput };
export type StagedRuntimeSkillAssets = {
  inputDigest: string;
  receipt: RuntimeSkillPreservation;
  fromVerifiedCacheOnly?: boolean;
};
const admissionSource = (input: Admission) => ({ id: input.runId, companyId: input.companyId, agentId: input.agentId,
  nativeIssueId: input.issueId, runnerProfileJson: { nativeExecutionInput: input.execution } });

export async function evictVerifiedPreservedSkillsForReceipt(
  companyId: string,
  receipt: RuntimeSkillPreservation,
  storage?: StorageService,
): Promise<void> {
  const shared = storage ?? getStorageService();
  const map = verifiedPreservedSkillsByStorage.get(shared);
  if (!map || map.size === 0) return;
  const destinationNamespace = await resolveEffectiveStorageDestinationNamespace(shared, companyId);
  for (const asset of receipt.assets) {
    map.delete(verifiedPreservedSkillKey(companyId, destinationNamespace, asset.bundle));
  }
}

export async function stageNativeRuntimeSkillAssets(
  db: Db,
  input: Admission & { signal?: AbortSignal; skipPreBindDbCheckOnFullCacheHit?: boolean },
  storage?: StorageService,
): Promise<StagedRuntimeSkillAssets | null> {
  if (!("runtimeContext" in input.execution)) return null;
  const source = admissionSource(input), admitted = admittedRuntimeSkills(source);
  if (!admitted.skills.length) return null;
  const shared = storage ?? getStorageService();
  if (!isRemoteObjectStorageProvider(shared.provider) && !(isCompanyStorageRouter(shared) && isRemoteObjectStorageProvider(await shared.effectiveProviderIdForCompany(input.companyId)))) return null;
  const destinationNamespace = await resolveEffectiveStorageDestinationNamespace(shared, input.companyId);
  const cachedBySkillIndex = collectVerifiedPreservedSkills(input.companyId, shared, destinationNamespace, admitted);
  // When every admitted skill is in the verified in-memory cache and the caller
  // knows this fresh run has no pre-existing receipt (and will immediately
  // FOR-UPDATE lock and verify all snapshot rows inside runtime_selection's
  // transaction), skip both pre-transaction DB round-trips completely.
  if (input.skipPreBindDbCheckOnFullCacheHit === true && cachedBySkillIndex.size === admitted.skills.length) {
    return {
      inputDigest: admitted.inputDigest,
      receipt: {
        schema: RUNTIME_SKILL_PRESERVATION_SCHEMA,
        inputDigest: admitted.inputDigest,
        bindingDigest: admitted.bindingDigest,
        assets: admitted.skills.map((_, index) => cachedBySkillIndex.get(index)!.candidate),
      },
      fromVerifiedCacheOnly: true,
    };
  }
  // Overlap the run's existing-receipt check with the batched snapshot
  // durability lookup for verified cached skills so warm staging takes 1 DB
  // round-trip instead of 2 serial queries.
  const [currentRows, preloadedCachedRows] = await Promise.all([
    db.select({ receipt: sql<unknown>`${heartbeatRuns.runnerProfileJson}->${RUNTIME_SKILL_PRESERVATION_KEY}` }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.agentId, input.agentId), eq(heartbeatRuns.id, input.runId))),
    cachedBySkillIndex.size > 0
      ? loadPreservedAssetPackageRows(
          db,
          input.companyId,
          [...cachedBySkillIndex.values()].map((entry) => entry.candidate.packageSnapshotId),
        ).catch(() => new Map<string, NonNullable<PackageRow>>())
      : Promise.resolve(new Map<string, NonNullable<PackageRow>>()),
  ]);
  const [current] = currentRows;
  if (!current) throw new Error("runtime_skill_source_unavailable");
  const previous = current.receipt;
  let receipt = previous == null ? null : readRuntimeSkillPreservation({ ...source,
    runnerProfileJson: { ...source.runnerProfileJson, [RUNTIME_SKILL_PRESERVATION_KEY]: previous } });
  if (previous != null && !receipt) throw new Error("runtime_skill_preservation_receipt_invalid");
  if (receipt) {
    const missingIds = receipt.assets
      .map((asset) => asset.packageSnapshotId)
      .filter((id) => !preloadedCachedRows.has(id));
    const missingRows = missingIds.length > 0
      ? await loadPreservedAssetPackageRows(db, input.companyId, missingIds)
          .catch(() => new Map<string, NonNullable<PackageRow>>())
      : new Map<string, NonNullable<PackageRow>>();
    if (receipt.assets.some((asset) => !preservedAssetRowDurable(
      asset,
      preloadedCachedRows.get(asset.packageSnapshotId) ?? missingRows.get(asset.packageSnapshotId),
    ))) {
      throw new Error("runtime_skill_package_not_durable");
    }
  } else receipt = { schema: RUNTIME_SKILL_PRESERVATION_SCHEMA, inputDigest: admitted.inputDigest,
    bindingDigest: admitted.bindingDigest, assets: await captureSkills(db, input.companyId, admitted, shared, input.signal, {
      allowVerifiedCache: true,
      preloadedCache: { cachedBySkillIndex, batchedRows: preloadedCachedRows },
    }) };
  return { inputDigest: admitted.inputDigest, receipt };
}

export async function bindStagedNativeRuntimeSkillAssets(db: Db, input: Admission & { staged: StagedRuntimeSkillAssets | null }) {
  if (!input.staged) return null;
  const source = admissionSource(input), admitted = admittedRuntimeSkills(source);
  const receipt = readRuntimeSkillPreservation({ ...source, runnerProfileJson: {
    ...source.runnerProfileJson, [RUNTIME_SKILL_PRESERVATION_KEY]: input.staged.receipt } });
  if (!receipt || input.staged.inputDigest !== admitted.inputDigest) throw new Error("runtime_skill_preservation_binding_changed");
  await lockPackages(db, input.companyId, receipt.assets);
  return receipt;
}

/** Copy immutable admitted assets, never resolve a run's business/recovery state
 * or infer that its provider stopped. Local source bytes and null pins survive. */
export async function preserveRuntimeSkillAssets(db: Db, input: { companyId: string; runId: string; signal?: AbortSignal }, storage?: StorageService) {
  const where = and(eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.id, input.runId));
  const [source] = await db.select().from(heartbeatRuns).where(where);
  if (!source || source.runtimeMode !== "native") throw new Error("runtime_skill_source_unavailable");
  const admitted = admittedRuntimeSkills(source);
  const store = skillPackageStore(db, storage);
  const existing = readRuntimeSkillPreservation(source);
  if (existing) {
    let durable = true;
    for (const asset of existing.assets) if (durable) durable = await preservedAssetDurable(store, input.companyId, asset, "object", input.signal);
    if (durable) return { preserved: existing.assets.length };
  }
  // No receipt, an invalid one, or one whose package is not durable: copy the
  // admitted bytes again and replace it. A missing source throws RuntimeSkillSourceAbsent.
  const previousReceipt = JSON.stringify(source.runnerProfileJson?.[RUNTIME_SKILL_PRESERVATION_KEY] ?? null);
  const assets = await captureSkills(db, input.companyId, admitted, storage, input.signal);
  if (!assets.length) return { preserved: 0 };
  const publications: ActivityPublication[] = [];
  await db.transaction(async tx => {
    const [current] = await tx.select().from(heartbeatRuns).where(where).for("update");
    if (!current || admittedRuntimeSkills(current).inputDigest !== admitted.inputDigest || current.status !== source.status
      || current.finishedAt?.getTime() !== source.finishedAt?.getTime()
      || JSON.stringify(current.runnerProfileJson?.[RUNTIME_SKILL_PRESERVATION_KEY] ?? null) !== previousReceipt) {
      throw new Error("runtime_skill_preservation_binding_changed");
    }
    await lockPackages(tx as unknown as Db, input.companyId, assets);
    await tx.update(heartbeatRuns).set({ runnerProfileJson: { ...current.runnerProfileJson,
      [RUNTIME_SKILL_PRESERVATION_KEY]: { schema: RUNTIME_SKILL_PRESERVATION_SCHEMA, inputDigest: admitted.inputDigest,
        bindingDigest: admitted.bindingDigest, assets } } }).where(where);
    await logActivity(tx as unknown as Db, { companyId: input.companyId, actorType: "system", actorId: "runtime-skill-preservation",
      action: "native_runtime_skill_assets_preserved", entityType: "heartbeat_run", entityId: input.runId,
      agentId: source.agentId, runId: input.runId, details: { inputDigest: admitted.inputDigest, assets: assets.length } }, publications);
  });
  for (const publication of publications) publishActivity(publication);
  return { preserved: assets.length };
}

const RETAINED_RUNTIME_SKILL_BATCH_SIZE = 100;
const RETAINED_RUNTIME_SKILL_CANDIDATE_PAGE_SIZE = 500;

/**
 * Collect one bounded, keyset-paginated page of candidate native run ids that
 * can satisfy `retainedRuntimeSkillsSql()` without detoasting
 * `runner_profile_json` across historical terminal runs. Each branch reuses
 * the canonical condition builders from `skill-version-pins.ts`; callers still
 * apply `retainedRuntimeSkillsSql()` on the primary-key lookup so exact
 * semantics (including `unstartedAdmission` and JSONB checks) are preserved.
 */
async function listRetainedRuntimeSkillCandidateRunIdsPage(
  db: Db,
  options: { companyId?: string; after?: string; limit?: number } = {},
): Promise<string[]> {
  const limit = Math.max(1, Math.min(RETAINED_RUNTIME_SKILL_CANDIDATE_PAGE_SIZE, options.limit ?? RETAINED_RUNTIME_SKILL_CANDIDATE_PAGE_SIZE));
  const companyFilter = (col: ReturnType<typeof sql>) =>
    options.companyId ? sql`and ${col} = ${options.companyId}::uuid` : sql``;
  const afterFilter = (col: ReturnType<typeof sql>) =>
    options.after ? sql`and ${col} > ${options.after}::uuid` : sql``;
  const rows = await db.execute<{ id: string }>(sql`
    select id from (
      select r.id from ${heartbeatRuns} r
      where r.runtime_mode = 'native'
        ${companyFilter(sql`r.company_id`)}
        ${afterFilter(sql`r.id`)}
        and ${skillRunDirectlyActiveConditionSql("r")}
      union
      select f.run_id as id from ${nativeRunFinalizations} f
      where ${unsettledFinalizationConditionSql("f")}
        ${companyFilter(sql`f.company_id`)}
        ${afterFilter(sql`f.run_id`)}
      union
      select l.heartbeat_run_id as id from ${environmentLeases} l
      where l.heartbeat_run_id is not null
        ${companyFilter(sql`l.company_id`)}
        ${afterFilter(sql`l.heartbeat_run_id`)}
        and ${unsettledEnvironmentLeaseConditionSql("l")}
      union
      select s.last_run_id as id from ${agentTaskSessions} s
      where s.last_run_id is not null
        ${companyFilter(sql`s.company_id`)}
        ${afterFilter(sql`s.last_run_id`)}
    ) candidates
    order by id asc
    limit ${limit}
  `);
  return rows.map((row) => row.id);
}

/** Retained runs whose admitted local skill bundles have no durable receipt. */
async function* localRuntimeSkillObligations(db: Db): AsyncGenerator<{ id: string; companyId: string }> {
  let after: string | undefined;
  const checkedPackages = new Map<string, PackageRow>();
  // Metadata only: this scan runs before every volume-free start.
  for (;;) {
    const candidateIds = await listRetainedRuntimeSkillCandidateRunIdsPage(db, {
      after,
      limit: RETAINED_RUNTIME_SKILL_CANDIDATE_PAGE_SIZE,
    });
    if (candidateIds.length === 0) return;
    for (let offset = 0; offset < candidateIds.length; offset += RETAINED_RUNTIME_SKILL_BATCH_SIZE) {
      const batchIds = candidateIds.slice(offset, offset + RETAINED_RUNTIME_SKILL_BATCH_SIZE);
      const rows = await db.select({ id: heartbeatRuns.id, companyId: heartbeatRuns.companyId, agentId: heartbeatRuns.agentId,
        nativeIssueId: heartbeatRuns.nativeIssueId, runnerProfileJson: sql<Record<string, unknown>>`jsonb_build_object(
          'nativeExecutionInput', ${heartbeatRuns.runnerProfileJson}->'nativeExecutionInput',
          'nativeRuntimeSkillPreservation', ${heartbeatRuns.runnerProfileJson}->'nativeRuntimeSkillPreservation')` })
        .from(heartbeatRuns).where(and(inUuidArray(heartbeatRuns.id, batchIds), retainedRuntimeSkillsSql()))
        .orderBy(asc(heartbeatRuns.id));
      const parsedRows = rows.map((row) => {
        let receipt: RuntimeSkillPreservation | null;
        try { receipt = readRuntimeSkillPreservation(row); } catch { receipt = null; }
        return { row, receipt };
      });
      const missingByCompany = new Map<string, Set<string>>();
      for (const { row, receipt } of parsedRows) {
        for (const asset of receipt?.assets ?? []) {
          const key = `${row.companyId}:${asset.packageSnapshotId}`;
          if (checkedPackages.has(key)) continue;
          let ids = missingByCompany.get(row.companyId);
          if (!ids) {
            ids = new Set();
            missingByCompany.set(row.companyId, ids);
          }
          ids.add(asset.packageSnapshotId);
        }
      }
      for (const [companyId, ids] of missingByCompany) {
        const loaded = await loadPreservedAssetPackageRows(db, companyId, [...ids]);
        for (const id of ids) {
          checkedPackages.set(`${companyId}:${id}`, loaded.get(id));
        }
      }
      for (const { row, receipt } of parsedRows) {
        let settled = receipt !== null;
        for (const asset of receipt?.assets ?? []) {
          if (settled) settled = preservedAssetRowDurable(asset, checkedPackages.get(`${row.companyId}:${asset.packageSnapshotId}`));
        }
        if (!settled) yield { id: row.id, companyId: row.companyId };
      }
    }
    if (candidateIds.length < RETAINED_RUNTIME_SKILL_CANDIDATE_PAGE_SIZE) return;
    after = candidateIds.at(-1);
  }
}

export async function hasLocalRuntimeSkillObligations(db: Db): Promise<boolean> {
  for await (const _ of localRuntimeSkillObligations(db)) return true;
  return false;
}

/** Copies every retained bundle this filesystem still holds into durable
 * storage: the same copy the skill package maintenance command makes. A run
 * whose bundle source is not here is reported as unsaved, never guessed at.
 * Any other failure (a changed source, storage) propagates to the caller. */
export async function preserveLocalRuntimeSkillObligations(db: Db, options: { signal?: AbortSignal } = {}, storage?: StorageService) {
  let bundles = 0;
  const unsaved: string[] = [];
  await withSkillPackageReadScope(db, async () => {
    for await (const run of localRuntimeSkillObligations(db)) {
      options.signal?.throwIfAborted();
      try {
        const { preserved } = await preserveRuntimeSkillAssets(db, { companyId: run.companyId, runId: run.id, signal: options.signal }, storage);
        if (preserved) bundles += preserved;
        else unsaved.push(run.id);
      } catch (error) {
        if (!(error instanceof RuntimeSkillSourceAbsent)) throw error;
        unsaved.push(run.id);
      }
    }
  });
  return { bundles, unsaved };
}

/** Existing bounded skill maintenance owns this optional online conversion;
 * there is no scanner, new execution admission or controller takeover. */
export async function migrateRuntimeSkillAssets(db: Db, options: { companyId?: string; after?: string;
  limit?: number; apply?: boolean; signal?: AbortSignal } = {}, storage?: StorageService) {
  const limit = Math.max(1, Math.min(50, options.limit ?? 10));
  const rows: Array<{ id: string; companyId: string }> = [];
  let candidateAfter = options.after;
  while (rows.length < limit) {
    const candidateIds = await listRetainedRuntimeSkillCandidateRunIdsPage(db, {
      companyId: options.companyId,
      after: candidateAfter,
      limit: RETAINED_RUNTIME_SKILL_CANDIDATE_PAGE_SIZE,
    });
    if (candidateIds.length === 0) break;
    for (let offset = 0; offset < candidateIds.length && rows.length < limit; offset += RETAINED_RUNTIME_SKILL_BATCH_SIZE) {
      const batchIds = candidateIds.slice(offset, offset + RETAINED_RUNTIME_SKILL_BATCH_SIZE);
      const matched = await db.select({ id: heartbeatRuns.id, companyId: heartbeatRuns.companyId }).from(heartbeatRuns)
        .where(and(
          inUuidArray(heartbeatRuns.id, batchIds),
          retainedRuntimeSkillsSql(),
          options.companyId ? eq(heartbeatRuns.companyId, options.companyId) : undefined,
        )).orderBy(asc(heartbeatRuns.id))
        .limit(limit - rows.length);
      rows.push(...matched);
    }
    if (candidateIds.length < RETAINED_RUNTIME_SKILL_CANDIDATE_PAGE_SIZE) break;
    candidateAfter = candidateIds.at(-1);
  }
  const results: Array<{ runId: string; status: "candidate" } | { runId: string; status: "preserved"; preserved: number }
    | { runId: string; status: "unsaved"; code: `runtime_skill_source_absent:${RuntimeSkillSourceAbsent["reason"]}` }> = [];
  await withSkillPackageReadScope(db, async () => {
    for (const row of rows) {
      options.signal?.throwIfAborted();
      if (!options.apply) { results.push({ runId: row.id, status: "candidate" }); continue; }
      try {
        const result = await preserveRuntimeSkillAssets(db, { companyId: row.companyId, runId: row.id, signal: options.signal }, storage);
        results.push({ runId: row.id, status: "preserved", preserved: result.preserved });
      } catch (error) {
        if (!(error instanceof RuntimeSkillSourceAbsent)) throw error;
        results.push({ runId: row.id, status: "unsaved", code: `runtime_skill_source_absent:${error.reason}` });
      }
    }
  });
  return { inspected: rows.length, after: rows.at(-1)?.id ?? null, results };
}

export async function rehydratePreservedRuntimeSkill(db: Db, row: Parameters<typeof admittedRuntimeSkills>[0],
  skill: NativeRuntimeContextSnapshot["skills"][number], materialize: (root: string) => Promise<NativeRuntimeAssetReference>) {
  const receipt = readRuntimeSkillPreservation(row);
  const asset = receipt?.assets.find(entry => sameRuntimeSkill(entry, skill));
  if (!asset) throw new Error("runtime_skill_preservation_required");
  const files = manifestFiles(asset.bundle, asset.manifestText);
  const store = skillPackageStore(db);
  if (!await preservedAssetDurable(store, row.companyId, asset, "metadata")) throw new Error("runtime_skill_package_not_durable");
  // An intact disposable cache remains useful during a storage outage. Only
  // use the current host's canonical cache, never the old host's recorded path.
  const local = { ...skill.bundle, rootPath: path.join(resolvePaperclipInstanceRoot(), "runtime-context-assets", "bundles", skill.bundle.digest) };
  const healthy = await withRuntimeAssetUse(local.digest, async () => {
    try {
      const { expected, entries } = await readLocalManifest(local);
      return await verifyFileManifest(expected, entries.map(file => ({ ...file, executable: Boolean(file.mode & 0o111) })));
    } catch (error) {
      if (error instanceof RuntimeSkillSourceAbsent || missingPath(error)
        || error instanceof SyntaxError || (error instanceof Error && error.message.startsWith("runtime_skill_manifest_"))) return false;
      throw error;
    }
  });
  if (healthy) return local;
  return store.withIsolatedPackage(row.companyId, asset.packageSnapshotId, async (root, manifest) => {
    if (manifest.files.length !== files.length || files.some(file => !manifest.files.some(entry => entry.path === file.path
      && entry.sha256 === file.sha256 && entry.size === file.size && entry.executable === Boolean(file.mode & 0o111)))) throw new Error("runtime_skill_package_mismatch");
    // Package storage preserves executable bits; the authenticated native
    // manifest additionally restores the exact original read/execute mode.
    for (const file of files) await fs.chmod(path.join(root, file.path), file.mode);
    const bundle = await materialize(root);
    if (!sameRuntimeSkill({ ...skill, bundle }, asset)) throw new Error("runtime_skill_projection_mismatch");
    return bundle;
  }, false);
}
