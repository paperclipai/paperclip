import { prepareVersion, type PreparedSkillContent as Content } from "../application/prepare-version.js";
import { fileMapIdentity } from "../domain/publication.js";
import { and, eq, sql } from "drizzle-orm";
import type { StorageService } from "../../../storage/index.js";
import { withDedicatedDbConnection, companies, companySkills, companySkillVersions, companySkillRepositorySnapshots, type Db } from "@paperclipai/db";
import type { CompanySkillVersionFileInventoryEntry } from "@paperclipai/shared";
import { conflict, notFound, unprocessable } from "../../../errors.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../../../services/delivery-work-notifications.js";
import { projectRuntimeReceipt } from "../../../services/skill-runtime-receipt.js";
import { packageSha256, skillPackageManifestBytes, type SkillPackageManifest } from "../../../services/skill-package-files.js";
import { skillPackageStore, skillPackageStorageEnabled, skillVersionFileMap, skillVersionMetadataColumns, type StoredSkillVersion } from "../../../services/skill-package-store.js";
import { assertSkillSnapshotPath, MAX_SKILL_SNAPSHOT_BYTES, MAX_SKILL_SNAPSHOT_FILES, skillFileBytes } from "../../../services/skill-snapshot.js";

type PreparedSkillContent = Content<SkillPackageManifest>;
export type SkillContentTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type SkillContentRow = typeof companySkills.$inferSelect;
const contentMetadataFields = ["name", "description", "iconUrl", "color", "tagline", "authorName", "homepageUrl", "categories", "metadata"] as const;
export type SkillContentActor = { type: "agent" | "user" | "system"; agentId?: string | null; userId?: string | null };
export type SkillContentPublication = {
  expectedVersionId?: string | null;
  label?: string | null;
  reuseCurrentVersion?: boolean;
  beforeLock?: (tx: SkillContentTransaction) => Promise<void>;
  validate?: (tx: SkillContentTransaction) => Promise<void>;
  afterPublish?: (tx: SkillContentTransaction, skill: SkillContentRow, version: StoredSkillVersion) => Promise<void>;
};

type Revision = {
  repositorySnapshotId?: string | null;
  repositorySkillPath?: string | null;
  repositoryWrapper?: string | null;
  release?: { id: string; name: string; releasedAt: Date; check: (row: StoredSkillVersion) => void };
  updateCurrentVersion?: boolean;
};

type SkillBase = Pick<SkillContentRow,
  "id" | "companyId" | "slug" | "key" | "sourceType" | "currentVersionId" | typeof contentMetadataFields[number]
> & { accessSourceId?: string | null };

export function publicationAdapter(db: Db, packageDb: Db, storage: StorageService | undefined,
  authorize: (tx: SkillContentTransaction, base: SkillBase) => Promise<void>) {
  const packages = skillPackageStore(packageDb, storage);

  async function read(companyId: string, skillId: string, versionId: string) {
    const version = await packages.version(companyId, skillId, versionId);
    if (!version) throw notFound("Skill version not found");
    return { version, files: await packages.versionFiles(version) };
  }

  async function prepare(companyId: string, files: CompanySkillVersionFileInventoryEntry[], signal?: AbortSignal, store: typeof packages | null = packages): Promise<PreparedSkillContent> {
    signal?.throwIfAborted();
    const paths = new Set<string>();
    let bytes = 0;
    for (const file of files) {
      try { assertSkillSnapshotPath(file.path); } catch { throw unprocessable("Invalid skill file path."); }
      if (paths.has(file.path)) throw unprocessable("Duplicate skill file path.");
      paths.add(file.path);
      bytes += skillFileBytes(file).length;
    }
    if (files.length > MAX_SKILL_SNAPSHOT_FILES || bytes > MAX_SKILL_SNAPSHOT_BYTES) {
      throw unprocessable("Skill exceeds package size limits.");
    }
    if (!files.some(file => file.path === "SKILL.md" && file.encoding !== "base64")) {
      throw unprocessable("A skill must contain a UTF-8 SKILL.md file.");
    }
    const prepared = await prepareVersion(skillPackageStorageEnabled() ? store : null, companyId, files, skillVersionFileMap, signal);
    if (!prepared) throw unprocessable("Skill package is not durably available.");
    return prepared;
  }

  // A repository import can already own a shared package. Linked-file edits
  // own a transaction and need a separate connection for package writes.
  async function prepareSnapshot(companyId: string, files: CompanySkillVersionFileInventoryEntry[], options: {
    creatingCompany?: boolean;
    packageSnapshotId?: string;
    manifest?: SkillPackageManifest;
    packageFileMap?: PreparedSkillContent["packageFileMap"];
    database?: Db | SkillContentTransaction;
  }): Promise<PreparedSkillContent> {
    if (!options.packageSnapshotId) {
      if (options.creatingCompany) return prepare(companyId, files, undefined, null);
      if (!skillPackageStorageEnabled()) return { files, packageSnapshotId: null, packageFileMap: null };
      if (!options.database) return prepare(companyId, files);
      return withDedicatedDbConnection(packageDb, connection => prepare(companyId, files, undefined, skillPackageStore(connection, storage)));
    }
    const encoding = new Map(files.map(file => [file.path, file.encoding]));
    const packageFileMap = options.packageFileMap?.map(file => ({ ...file, encoding: encoding.get(file.path) ?? "utf8" as const }))
      ?? skillVersionFileMap(files);
    return { files, manifest: options.manifest, packageSnapshotId: options.packageSnapshotId, packageFileMap };
  }

  // Derive the identity before acquiring any publication locks. Checkpoints
  // without a prepared manifest are picked up by normal package maintenance.
  function project(content: PreparedSkillContent, revision?: Revision) {
    const { manifest, packageSnapshotId, packageFileMap } = content;
    return manifest && packageSnapshotId
      ? projectRuntimeReceipt({ ...revision, packageFileMap }, packageSnapshotId,
        packageSha256(skillPackageManifestBytes(manifest)), manifest)
      : null;
  }

  async function append(tx: SkillContentTransaction, skill: SkillContentRow, candidate: PreparedSkillContent,
    runtimeReceipt: StoredSkillVersion["runtimeReceipt"],
    actor: SkillContentActor | null, options: SkillContentPublication, fields: Partial<typeof companySkills.$inferInsert> = {}, revision: Revision = {}) {
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.skillPackages);
    if (revision.release) {
      const [existing] = await tx.select().from(companySkillVersions).where(and(
        eq(companySkillVersions.companyId, skill.companyId), eq(companySkillVersions.companySkillId, skill.id),
        eq(companySkillVersions.releaseId, revision.release.id))).limit(1);
      if (existing) {
        revision.release.check(existing);
        return { skill, version: existing };
      }
    }
    if (candidate.packageSnapshotId) {
      const [receipt] = await tx.select({ storage: companySkillRepositorySnapshots.storage })
        .from(companySkillRepositorySnapshots).where(and(eq(companySkillRepositorySnapshots.companyId, skill.companyId),
          eq(companySkillRepositorySnapshots.id, candidate.packageSnapshotId))).for("update");
      if (!receipt?.storage) throw conflict("Skill package changed during publication. Retry the operation.");
      if (runtimeReceipt && runtimeReceipt.manifestSha256 !== receipt.storage.manifestSha256) {
        throw conflict("Skill package manifest changed during publication. Retry the operation.");
      }
    }
    if (options.reuseCurrentVersion && skill.currentVersionId && candidate.packageSnapshotId) {
      const [version] = await tx.select(skillVersionMetadataColumns).from(companySkillVersions).where(and(
        eq(companySkillVersions.companyId, skill.companyId), eq(companySkillVersions.companySkillId, skill.id),
        eq(companySkillVersions.id, skill.currentVersionId)));
      if (version && !version.repositorySnapshotId && version.packageSnapshotId === candidate.packageSnapshotId
        && fileMapIdentity(version.packageFileMap ?? candidate.implicitFileMap) === fileMapIdentity(candidate.packageFileMap)) {
        if (!version.packageFileMap) {
          await tx.update(companySkillVersions).set({ packageFileMap: candidate.packageFileMap })
            .where(and(eq(companySkillVersions.companyId, skill.companyId), eq(companySkillVersions.id, version.id)));
          version.packageFileMap = candidate.packageFileMap ?? null;
        }
        const [saved] = await tx.update(companySkills).set({ ...fields, updatedAt: new Date() })
          .where(and(eq(companySkills.companyId, skill.companyId), eq(companySkills.id, skill.id))).returning();
        await options.afterPublish?.(tx, saved!, version);
        return { skill: saved!, version };
      }
    }
    const [counter] = await tx.select({ next: sql<number>`coalesce(max(${companySkillVersions.revisionNumber}), 0) + 1` })
      .from(companySkillVersions).where(and(eq(companySkillVersions.companyId, skill.companyId), eq(companySkillVersions.companySkillId, skill.id)));
    const [version] = await tx.insert(companySkillVersions).values({
      companyId: skill.companyId, companySkillId: skill.id, revisionNumber: Number(counter!.next),
      label: options.label ?? null, packageSnapshotId: candidate.packageSnapshotId, packageFileMap: candidate.packageFileMap,
      // Older servers validate bundled releases against the original inline inventory.
      fileInventory: candidate.packageSnapshotId && !revision.release ? [] : candidate.files,
      runtimeReceipt, repositoryWrapper: revision.repositoryWrapper,
      repositorySnapshotId: revision.repositorySnapshotId, repositorySkillPath: revision.repositorySkillPath,
      releaseId: revision.release?.id, releaseName: revision.release?.name, releasedAt: revision.release?.releasedAt,
      migrationAt: runtimeReceipt ? null : new Date(),
      authorAgentId: actor?.type === "agent" ? actor.agentId : null,
      authorUserId: actor?.type === "user" ? actor.userId : null,
    }).returning();
    if (revision.updateCurrentVersion === false) return { skill, version: version! };
    const [saved] = await tx.update(companySkills).set({ ...fields, currentVersionId: version!.id, updatedAt: new Date() })
      .where(and(eq(companySkills.companyId, skill.companyId), eq(companySkills.id, skill.id))).returning();
    await options.afterPublish?.(tx, saved!, version!);
    return { skill: saved!, version: version! };
  }

  async function publish(base: SkillBase, content: PreparedSkillContent | CompanySkillVersionFileInventoryEntry[],
    fields: Partial<typeof companySkills.$inferInsert>, actor: SkillContentActor | null = null,
    options: SkillContentPublication = {}, revision?: Revision) {
    if (options.expectedVersionId !== undefined && options.expectedVersionId !== base.currentVersionId) {
      throw conflict("Skill version changed. Read the current version before retrying.");
    }
    const candidate = Array.isArray(content) ? await prepare(base.companyId, content) : content;
    const receipt = project(candidate, revision);
    return db.transaction(async tx => {
      await options.beforeLock?.(tx);
      // Snapshot-only writes cannot change the slug. Their caller may already
      // hold the skill row, so never acquire a slug lock after that row.
      if (!revision) {
        for (const slug of [...new Set([base.slug, fields.slug ?? base.slug])].sort()) {
          await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`${base.companyId}:${slug}`}, 0))`);
        }
      }
      const [current] = await tx.select().from(companySkills).where(and(eq(companySkills.companyId, base.companyId), eq(companySkills.id, base.id))).for("update");
      if (!current) throw notFound("Skill not found");
      // Edits derive their contents from the base. An independent snapshot
      // can append behind another writer unless the caller pinned its base.
      const expected = revision ? options.expectedVersionId : base.currentVersionId;
      if ((expected !== undefined && current.currentVersionId !== expected)
        || current.key !== base.key || current.sourceType !== base.sourceType
        || current.accessSourceId !== (base.accessSourceId ?? null)) {
        throw conflict("Skill version changed. Read the current version before retrying.");
      }
      if (contentMetadataFields.some(field => Object.hasOwn(fields, field)
        && JSON.stringify(current[field]) !== JSON.stringify(base[field]))) {
        throw conflict("Skill metadata changed. Read the current skill before retrying.");
      }
      await authorize(tx, base);
      await options.validate?.(tx);
      return append(tx, current, candidate, receipt, actor, options, fields, revision);
    });
  }

  async function create(values: typeof companySkills.$inferInsert, content: PreparedSkillContent | CompanySkillVersionFileInventoryEntry[],
    actor: SkillContentActor | null = null, options: SkillContentPublication = {}, revision?: Revision) {
    const candidate = Array.isArray(content) ? await prepare(values.companyId, content) : content;
    const receipt = project(candidate, revision);
    return db.transaction(async tx => {
      const [company] = await tx.select({ id: companies.id }).from(companies)
        .where(eq(companies.id, values.companyId)).for("share");
      if (!company) throw notFound("Company not found");
      await options.beforeLock?.(tx);
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`${values.companyId}:${values.slug}`}, 0))`);
      await options.validate?.(tx);
      const [existing] = await tx.select({ id: companySkills.id }).from(companySkills)
        .where(and(eq(companySkills.companyId, values.companyId), eq(companySkills.key, values.key)));
      if (existing) throw conflict(`A company skill with slug "${values.slug}" already exists.`);
      const [skill] = await tx.insert(companySkills).values(values).returning();
      return append(tx, skill!, candidate, receipt, actor, options, {}, revision);
    });
  }

  function install(base: SkillBase | null, candidate: PreparedSkillContent, values: typeof companySkills.$inferInsert,
    options?: SkillContentPublication) {
    return base
      ? publish(base, candidate, values, { type: "system" }, { ...options, reuseCurrentVersion: true })
      : create(values, candidate, { type: "system" }, options);
  }

  return { read, prepare, prepareSnapshot, publish, create, install };
}
