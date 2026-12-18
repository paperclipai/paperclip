import {
  resolveSlimListDescriptions,
  selectCompanySkillSlimListColumns,
} from "./company-skills-list-view.js";
import { notifyStatusCardIssueChange } from "./status-card-notifications.js";
import { skillExecutionContent } from "./skill-execution-content.js";
import { notifySkillVersionRetention } from "./skill-version-retention-notifications.js";
import { managedSkillContent, type SkillContentPublication } from "./managed-skill-content.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { verifyFileManifest } from "./file-manifest-cache.js";
import { descriptorColumns, skillPackageStorageEnabled, skillPackageStore, skillVersionFileMap, skillVersionUsesWholePackage, skillVersionMetadataColumns, withSkillPackageReadScope, type StoredSkillVersion } from "./skill-package-store.js";
import { skillPackageRuntime } from "./skill-package-runtime.js";
import type { SkillPackageFileMapping } from "@paperclipai/db";
import { ensureSkillCacheDirectory, protectedVersions, withSkillVersionCacheLock } from "./skill-version-cache.js";
import { measureRunPhase } from "./execution-preparation-timing.js";
import { invalidateBundledSkillReleaseValidation, verifyExistingBundledSkillReleases } from "./bundled-skill-release-validation.js";
import { retainProjectSkillAccess, skillAccessService } from "./skill-access.js";
import { assertLocalImportOutsideSkillPackageCache } from "./skill-local-import-boundary.js";
import { isOutsideFolderError } from "@paperclipai/adapter-utils/folder-files";
import {
  assertSkillFileChangeable, assertSkillFilesUnchanged, assertSkillPathInside, copySkillFolderEntry, describeLeftOutSkillFiles, describeLeftOutSkillFolder,
  findProjectFolder, isSkillPathOutside, isUsableSkillFolder, isWrittenInProject, leaveOutSkillFile, listSkillFolder, listSkillFolderEntries, readSkill, readSkillFolderFile, removeFromSkillFolder,
  skillFolderInProject, skillImportError, skillLinksError, walkSkillFolder, skillFileLinkError, writeSkillFolderFile,
  type SkillFolder, type SkillReading,
} from "./project-skill-files.js";
import type { AuthorizationActor } from "./authorization.js";
import { updateAgentConfigurationInTransaction } from "./agent-configuration-transaction.js";
import { logger } from "../middleware/logger.js";
import { isStorageUnavailableError } from "../storage/storage-unavailable.js";
import { removeRuntimeSkillCache, resolveRuntimeSkillCache, runtimeSkillCacheSpec, runtimeSkillFilesCacheSpec } from "./runtime-skill-cache.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { skillFileBytes, snapshotFile, assertSkillSnapshotPath, skillSnapshotHash, MAX_SKILL_SNAPSHOT_BYTES, MAX_SKILL_SNAPSHOT_FILES } from "./skill-snapshot.js";
import { fileURLToPath } from "node:url";
import { and, asc, desc, eq, inArray, isNull, isNotNull, lt, ne, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agents as agentsTable,
  assets,
  authUsers,
  companies,
  companySkillComments,
  companySkillStars,
  companySkillTestInputs,
  companySkillTestRunTemplates,
  companySkillTestRuns,
  companySkillVersions, withDedicatedDbConnection,
  companySkills,
  companySkillRepositorySnapshots,
  costEvents,
  documents,
  issueAttachments,
  issueDocuments,
  issues,
  issueThreadInteractions,
  issueWorkProducts,
  projectWorkspaces,
} from "@paperclipai/db";
import { readPaperclipSkillSyncPreference, writePaperclipSkillSyncPreference, resolvePaperclipDesiredSkillNames,
  resolveLegacyPaperclipDesiredSkillNames } from "@paperclipai/adapter-utils/server-utils";
import { REPOSITORY_CONTENT_DIR, repositorySkillProjection } from "./skill-repository-package.js";
import type { PaperclipDesiredSkillEntry, PaperclipSkillEntry } from "@paperclipai/adapter-utils/server-utils";
import type {
  AgentDesiredSkillEntry,
  CatalogSkill,
  CompanySkill,
  CompanySkillAuditFinding,
  CompanySkillAuditResult,
  CompanySkillAuditVerdict,
  CompanySkillCategoryCount,
  CompanySkillComment,
  CompanySkillCommentCreateRequest,
  CompanySkillCommentUpdateRequest,
  CompanySkillCreateRequest,
  CompanySkillCompatibility,
  CompanySkillDetail,
  CompanySkillFileDeleteRequest,
  CompanySkillFileDeleteResult,
  CompanySkillFileDetail,
  CompanySkillFileInventoryEntry,
  CompanySkillForkPrecheckResult,
  CompanySkillForkRequest,
  CompanySkillForkResult,
  CompanySkillForkReassignment,
  CompanySkillForkSummary,
  CompanySkillImportResult,
  CompanySkillInstallCatalogRequest,
  CompanySkillInstallCatalogResult,
  CompanySkillListQuery,
  CompanySkillListItem,
  CompanySkillLastEditor,
  CompanySkillOriginalSummary,
  CompanySkillProjectBrowseRequest,
  CompanySkillProjectBrowseResult,
  CompanySkillProjectScanConflict,
  CompanySkillProjectScanCandidate,
  CompanySkillProjectScanRequest,
  CompanySkillProjectScanResult,
  CompanySkillProjectScanSkipped,
  CompanySkillRenameRequest,
  CompanySkillRenameResult,
  CompanySkillSharingScope,
  CompanySkillSourceBadge,
  CompanySkillSourceType,
  CompanySkillTestInput,
  CompanySkillTestInputCreateRequest,
  CompanySkillTestInputUpdateRequest,
  CompanySkillTestRun,
  CompanySkillTestRunCreateRequest,
  CompanySkillTestRunDetail,
  CompanySkillTestRunHarnessContent,
  CompanySkillTestRunListQuery,
  CompanySkillTestRunTemplate,
  CompanySkillTestRunTemplateCreateRequest,
  CompanySkillTestRunTemplateSnapshot,
  CompanySkillTestRunTemplateUpdateRequest,
  CompanySkillTestRunStatus,
  CompanySkillTrustLevel,
  CompanySkillUpdateRequest,
  CompanySkillUpdateStatus,
  CompanySkillUpdateHoldReason,
  CompanySkillUsageAgent,
  CompanySkillVersion,
  CompanySkillVersionSummary,
  CompanySkillVersionCreateRequest,
  CompanySkillVersionFileInventoryEntry,
  IssueAttachment,
  IssueDocument,
} from "@paperclipai/shared";
import {
  isUuidLike,
  joinFrontmatterBlock,
  normalizeAgentUrlKey,
  parseFrontmatterMarkdown,
  splitFrontmatterBlock,
  stringifyFrontmatter,
} from "@paperclipai/shared";
import { resolveManagedProjectWorkspaceDir, resolvePaperclipInstanceRoot } from "../home-paths.js";
import { conflict, forbidden, HttpError, notFound, unprocessable } from "../errors.js";
import { ghFetch, gitHubApiBase, resolveRawGitHubUrl } from "./github-fetch.js";
import { agentService } from "./agents.js";
import { listSkillUsageAgentRows, skillExistsForCompany } from "./company-skills-detail-queries.js";
import { issueDocumentSelect, mapIssueDocumentRow } from "./documents.js";
import { toIssueWorkProduct } from "./work-products.js";
import { projectService } from "./projects.js";
import { normalizePortablePath } from "./portable-path.js";
import { folderService } from "./folders.js";
import {
  copyCatalogSkillFile,
  getCatalogPackageMetadata,
  getCatalogSkillOrThrow,
  resolveCatalogSkillReference,
} from "./skills-catalog.js";
import {
  PORTABLE_CATALOG_PROVENANCE_STRING_KEYS,
  readCatalogStringList,
  readPortableCatalogProvenance,
} from "./catalog-provenance.js";
import { currentSkillRequestLookupCache, invalidateSkillRequestCache } from "./skill-access.js";

type CompanySkillRow = typeof companySkills.$inferSelect;
type CompanySkillVersionRow = typeof companySkillVersions.$inferSelect;
type CompanySkillCommentRow = typeof companySkillComments.$inferSelect;
type CompanySkillTestInputRow = typeof companySkillTestInputs.$inferSelect;
type CompanySkillTestRunTemplateRow = typeof companySkillTestRunTemplates.$inferSelect;
type CompanySkillTestRunRow = typeof companySkillTestRuns.$inferSelect;
type CompanySkillListDbRow = Pick<
  CompanySkillRow,
  | "id"
  | "companyId"
  | "folderId"
  | "key"
  | "slug"
  | "name"
  | "description"
  | "sourceType"
  | "sourceLocator"
  | "sourceRef"
  | "trustLevel"
  | "compatibility"
  | "fileInventory"
  | "iconUrl"
  | "color"
  | "tagline"
  | "authorName"
  | "homepageUrl"
  | "categories"
  | "sharingScope"
  | "publicShareToken"
  | "forkedFromSkillId"
  | "forkedFromCompanyId"
  | "starCount"
  | "installCount"
  | "forkCount"
  | "currentVersionId"
  | "metadata"
  | "createdAt"
  | "updatedAt"
>;
type CompanySkillListRow = Pick<
  CompanySkill,
  | "id"
  | "companyId"
  | "folderId"
  | "folderPath"
  | "key"
  | "slug"
  | "name"
  | "description"
  | "sourceType"
  | "sourceLocator"
  | "sourceRef"
  | "trustLevel"
  | "compatibility"
  | "fileInventory"
  | "iconUrl"
  | "color"
  | "tagline"
  | "authorName"
  | "homepageUrl"
  | "categories"
  | "sharingScope"
  | "publicShareToken"
  | "forkedFromSkillId"
  | "forkedFromCompanyId"
  | "starCount"
  | "installCount"
  | "forkCount"
  | "currentVersionId"
  | "metadata"
  | "createdAt"
  | "updatedAt"
>;
type CompanySkillReferenceRow = Pick<
  CompanySkillRow,
  | "id"
  | "key"
  | "slug"
>;
type SkillReferenceTarget = Pick<CompanySkill, "id" | "key" | "slug">;
type SkillSourceInfoTarget = Pick<
  CompanySkill,
  | "companyId"
  | "sourceType"
  | "sourceLocator"
  | "metadata"
>;

type ImportedSkill = {
  key: string;
  slug: string;
  name: string;
  description: string | null;
  markdown: string;
  packageDir?: string | null;
  sourceType: CompanySkillSourceType;
  sourceLocator: string | null;
  sourceRef: string | null;
  trustLevel: CompanySkillTrustLevel;
  compatibility: CompanySkillCompatibility;
  fileInventory: CompanySkillFileInventoryEntry[];
  metadata: Record<string, unknown> | null;
};

type ImportedSkillPersistValues = Pick<
  CompanySkill,
  | "companyId"
  | "folderId"
  | "key"
  | "slug"
  | "name"
  | "description"
  | "markdown"
  | "accessSourceId"
  | "sourceType"
  | "sourceLocator"
  | "sourceRef"
  | "trustLevel"
  | "compatibility"
  | "iconUrl"
  | "color"
  | "tagline"
  | "authorName"
  | "homepageUrl"
  | "categories"
  | "sharingScope"
  | "installCount"
> & {
  fileInventory: Array<Record<string, unknown>>;
  metadata: Record<string, unknown>;
  updatedAt: Date;
};

type PackageSkillConflictStrategy = "replace" | "rename" | "skip";

export type ImportPackageSkillResult = {
  skill: CompanySkill;
  action: "created" | "renamed" | "replaced" | "skipped";
  originalKey: string;
  originalSlug: string;
  requestedRefs: string[];
  reason: string | null;
};

type ParsedSkillImportSource = {
  resolvedSource: string;
  requestedSkillSlug: string | null;
  originalSkillsShUrl: string | null;
  warnings: string[];
};

const EXTERNAL_SKILL_SOURCE_TYPES = new Set<CompanySkillSourceType>(["github", "skills_sh", "url"]);

function isPinnedCommitRef(value: string | null | undefined) {
  return Boolean(value && /^[0-9a-f]{40}$/i.test(value.trim()));
}

function assertImportedSkillSourceAllowed(skill: ImportedSkill) {
  if (!EXTERNAL_SKILL_SOURCE_TYPES.has(skill.sourceType)) return;
  if (skill.trustLevel === "scripts_executables") {
    throw unprocessable(
      `External skill source "${skill.slug}" contains executable scripts and cannot be imported.`,
      {
        sourceType: skill.sourceType,
        trustLevel: skill.trustLevel,
        reason: "scripts_executables_blocked",
      },
    );
  }
  if ((skill.sourceType === "github" || skill.sourceType === "skills_sh") && !isPinnedCommitRef(skill.sourceRef)) {
    throw unprocessable(
      `External skill source "${skill.slug}" must resolve to a pinned Git commit before import.`,
      {
        sourceType: skill.sourceType,
        trustLevel: skill.trustLevel,
        reason: "unpinned_external_source",
      },
    );
  }
}

function assertImportedSkillKeyAllowed(skill: ImportedSkill) {
  if (!skill.key.startsWith("paperclipai/paperclip/")) return;
  const metadata = isPlainRecord(skill.metadata) ? skill.metadata : null;
  const sourceKind = asString(metadata?.sourceKind);
  if (sourceKind === "paperclip_bundled") return;
  throw unprocessable(
    `Reserved Paperclip skill key "${skill.key}" cannot be imported from unbundled sources.`,
    {
      skillKey: skill.key,
      sourceKind: sourceKind ?? skill.sourceType,
    },
  );
}

type SkillSourceMeta = {
  skillKey?: string;
  sourceKind?: string;
  missingSource?: SkillMissingSourceMarker;
  hostname?: string;
  owner?: string;
  repo?: string;
  ref?: string;
  trackingRef?: string;
  repoSkillDir?: string;
  projectId?: string;
  projectName?: string;
  workspaceId?: string;
  workspaceName?: string;
  workspaceCwd?: string;
  catalogId?: string;
  catalogKind?: string;
  originHash?: string;
  packageName?: string;
  packageVersion?: string;
  originVersion?: string;
  originVersionId?: string;
  originSnapshotLocator?: string;
  installedHash?: string;
  forkedByAgentId?: string | null;
  forkedByUserId?: string | null;
  userModifiedAt?: string | null;
  updateHoldReason?: CompanySkillUpdateHoldReason | null;
  auditVerdict?: CompanySkillAuditVerdict;
  auditCodes?: string[];
  auditScannedAt?: string;
  auditScanVersion?: string;
};

export class RemoteSkillSourceUnavailableError extends HttpError {
  constructor(message: string) { super(422, message); }
}

export const REMOTE_SKILL_SOURCE_UNAVAILABLE = "remote_source_unavailable";

export type SkillMissingSourceMarker = {
  reason: "local_source_missing" | typeof REMOTE_SKILL_SOURCE_UNAVAILABLE;
  sourceType: CompanySkillSourceType;
  sourceLocator: string | null;
  sourcePath: string | null;
  detectedAt: string;
};

export type LocalSkillInventoryMode = "full" | "project_root";

export type ProjectSkillScanTarget = {
  projectId: string;
  projectName: string;
  workspaceId: string;
  workspaceName: string;
  workspaceCwd: string;
};

export type RuntimeSkillVersionSelection = {
  companyId: string;
  skillId: string;
  key: string;
  runtimeName: string;
  versionId: string | null;
  currentVersionId: string | null;
  followsLocalFolder: boolean;
};

export const runtimeSkillColumns = {
  skill: companySkills, version: skillVersionMetadataColumns, receipt: descriptorColumns,
};
export const currentSkillVersion = and(eq(companySkillVersions.companyId, companySkills.companyId),
  eq(companySkillVersions.companySkillId, companySkills.id), eq(companySkillVersions.id, companySkills.currentVersionId));
export const currentSkillPackage = and(eq(companySkillRepositorySnapshots.companyId, companySkills.companyId),
  eq(companySkillRepositorySnapshots.id, sql`coalesce(${companySkillVersions.repositorySnapshotId}, ${companySkillVersions.packageSnapshotId})`));

export type InstalledRuntimeSkill = {
  skill: CompanySkillRow;
  version: StoredSkillVersion | null;
  receipt: Awaited<ReturnType<ReturnType<typeof skillPackageStore>["descriptor"]>> | null;
};

type RuntimeSkillEntryOptions = {
  environmentRows?: InstalledRuntimeSkill[];
  publishVersion?: (db: Db, version: StoredSkillVersion, markdown: string) => Promise<{ source: string }>;
  selectVersions?: (entries: RuntimeSkillVersionSelection[]) => Promise<Set<string>>;
  materializeMissing?: boolean;
  versionSelections?: Map<string, string | null>;
  selectionConfig?: Record<string, unknown>;
  includeLegacy?: boolean;
  onlyKeys?: Set<string>;
  snapshotLatest?: boolean;
  /**
   * Resolve exact saved versions for a turn whose Runner already holds their
   * files. Access and version existence are still checked; this server neither
   * materializes the bytes nor takes the company skill cache lock, so `source`
   * names the cache location only and must not be read.
   */
  admittedVersionsOnly?: boolean;
  onFilesLeftOut?: (message: string) => Promise<void>;
};

type SkillActor = {
  type: "agent" | "user" | "system";
  agentId?: string | null;
  userId?: string | null;
};

type BundledSkillReleaseManifestEntry = {
  id: string;
  releaseName: string;
  releasedAt: string;
  notes: string;
  dir: string;
};

type CreateVersionOptions = {
  publication?: SkillContentPublication;
  repositorySnapshotId?: string;
  repositorySkillPath?: string;
  packageSnapshotId?: string;
  packageFileMap?: SkillPackageFileMapping[] | null;
  fileInventory?: CompanySkillVersionFileInventoryEntry[];
  release?: { id: string; name: string; releasedAt: Date };
  updateCurrentVersion?: boolean;
  skipInventoryRefresh?: boolean;
  skill?: CompanySkill;
  database?: DbOrTransaction;
};

type DbTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type DbOrTransaction = Db | DbTransaction;

type PlannedSkillReassignment = {
  agentId: string;
  reassignment: CompanySkillForkReassignment;
};

type RuntimeSkillSourceResolution =
  | { status: "available"; source: string; detail?: never }
  | { status: "missing"; source: string; detail: string };

type BundledSkillReleaseSnapshot = {
  id: string;
  releaseName: string;
  releasedAt: string;
  notes: string;
  dir: string;
  releaseDir: string;
  fileInventory: ReturnType<typeof serializeVersionFileInventory>;
  registryHash: string;
};

type SkillReferenceIndex = {
  byId: Map<string, SkillReferenceTarget>;
  byKey: Map<string, SkillReferenceTarget>;
  bySlug: Map<string, SkillReferenceTarget | null>;
};

const SKILL_INVENTORY_FRESHNESS_TTL_MS = 60_000;
const MAX_FRESH_SKILL_INVENTORY_COMPANIES = 512;

const skillInventoryRefreshPromises = new WeakMap<Db, Map<string, Promise<void>>>();
/**
 * Per-process TTL gating repeated external `local_path` filesystem scans
 * (`reconcileLocalPathSkillSources`). Database row reads, bundled skill
 * seeding, folder reconciliation, and release tuple-token verification still
 * read live PostgreSQL state on every call, so cross-replica staleness is
 * bounded strictly to external local-directory stat scans (<= 60s).
 */
const localSourceReconcileFreshness = (() => {
  const freshUntilByDb = new WeakMap<object, Map<string, number>>();
  return {
    isFresh(database: object, companyId: string, now = Date.now()): boolean {
      const byCompany = freshUntilByDb.get(database);
      if (!byCompany) return false;
      const expiresAt = byCompany.get(companyId);
      if (expiresAt === undefined) return false;
      if (expiresAt <= now) {
        byCompany.delete(companyId);
        return false;
      }
      return true;
    },
    markFresh(database: object, companyId: string, now = Date.now()): void {
      const cwd = process.cwd();
      // Never cache freshness across a transient bundled-skill or release-manifest read failure.
      if (!bundledSkillTemplatesCache.has(cwd) || !bundledSkillReleaseSnapshotsCache.has(cwd)) return;
      let byCompany = freshUntilByDb.get(database);
      if (!byCompany) {
        byCompany = new Map();
        freshUntilByDb.set(database, byCompany);
      }
      byCompany.delete(companyId);
      byCompany.set(companyId, now + SKILL_INVENTORY_FRESHNESS_TTL_MS);
      while (byCompany.size > MAX_FRESH_SKILL_INVENTORY_COMPANIES) {
        const oldest = byCompany.keys().next().value;
        if (oldest !== undefined) byCompany.delete(oldest);
      }
    },
    invalidate(database: object, companyId: string): void {
      freshUntilByDb.get(database)?.delete(companyId);
    },
  };
})();
const bundledSkillTemplatesCache = new Map<string, ImportedSkill[]>();
const bundledSkillTemplatesInFlight = new Map<string, Promise<ImportedSkill[]>>();
const bundledSkillReleaseSnapshotsCache = new Map<string, BundledSkillReleaseSnapshot[]>();
const bundledSkillReleaseSnapshotsInFlight = new Map<string, Promise<BundledSkillReleaseSnapshot[]>>();

const paperclipCoreSkillIdCache = (() => {
  const idByDb = new WeakMap<object, Map<string, string>>();
  return {
    get(database: object, companyId: string): string | null {
      const byCompany = idByDb.get(database);
      const skillId = byCompany?.get(companyId) ?? null;
      if (skillId && byCompany) {
        byCompany.delete(companyId);
        byCompany.set(companyId, skillId);
      }
      return skillId;
    },
    set(database: object, companyId: string, skillId: string | null): void {
      if (!skillId) {
        idByDb.get(database)?.delete(companyId);
        return;
      }
      let byCompany = idByDb.get(database);
      if (!byCompany) {
        byCompany = new Map();
        idByDb.set(database, byCompany);
      }
      byCompany.delete(companyId);
      byCompany.set(companyId, skillId);
      while (byCompany.size > MAX_FRESH_SKILL_INVENTORY_COMPANIES) {
        const oldest = byCompany.keys().next().value;
        if (oldest !== undefined) byCompany.delete(oldest);
      }
    },
    invalidate(database: object, companyId: string): void {
      idByDb.get(database)?.delete(companyId);
    },
  };
})();

function isSkillInventoryFresh(database: object, companyId: string, now = Date.now()): boolean {
  return localSourceReconcileFreshness.isFresh(database, companyId, now);
}

function markSkillInventoryFresh(database: object, companyId: string, now = Date.now()): void {
  localSourceReconcileFreshness.markFresh(database, companyId, now);
}

export function invalidateCompanySkillInventoryFreshness(database: object, companyId: string): void {
  localSourceReconcileFreshness.invalidate(database, companyId);
  paperclipCoreSkillIdCache.invalidate(database, companyId);
  invalidateSkillRequestCache(database, companyId);
}

const inlineVersionFileInventorySql = sql<Array<{ path: string; kind: CompanySkillVersionFileInventoryEntry["kind"] }> | null>`
  case
    when ${companySkillVersions.packageSnapshotId} is null then
      coalesce((
        select jsonb_agg(jsonb_build_object('path', f->>'path', 'kind', f->>'kind'))
        from jsonb_array_elements(${companySkillVersions.fileInventory}) f
      ), '[]'::jsonb)
    else null
  end
`;

const LIST_VERSIONS_SUMMARY_CONCURRENCY = 3;

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const index = nextIndex++;
        results[index] = await worker(items[index]!, index);
      }
    }),
  );
  return results;
}

const skillListRefreshTimingStorage = new AsyncLocalStorage<{ durationMs: number }>();

export async function measureCompanySkillListRefresh<T>(
  action: () => Promise<T>,
): Promise<{ result: T; refreshDurationMs: number }> {
  const box = { durationMs: 0 };
  const result = await skillListRefreshTimingStorage.run(box, action);
  return { result, refreshDurationMs: box.durationMs };
}

function isMissingPathError(error: unknown): boolean {
  const code = typeof error === "object" && error !== null && "code" in error
    ? (error as { code?: unknown }).code
    : null;
  return code === "ENOENT" || code === "ENOTDIR";
}

function selectCompanySkillListColumns() {
  const { markdown: _markdown, ...listColumns } = selectCompanySkillColumns();
  return listColumns;
}

function buildSkillReferenceIndex(skills: SkillReferenceTarget[]): SkillReferenceIndex {
  const byId = new Map<string, SkillReferenceTarget>();
  const byKey = new Map<string, SkillReferenceTarget>();
  const bySlug = new Map<string, SkillReferenceTarget | null>();
  for (const skill of skills) {
    if (!byId.has(skill.id)) byId.set(skill.id, skill);
    if (!byKey.has(skill.key)) byKey.set(skill.key, skill);
    if (!bySlug.has(skill.slug)) {
      bySlug.set(skill.slug, skill);
    } else {
      bySlug.set(skill.slug, null);
    }
  }
  return { byId, byKey, bySlug };
}

function resolveSkillReferenceIndexed(
  index: SkillReferenceIndex,
  reference: string,
): SkillReferenceTarget | null {
  const trimmed = reference.trim();
  if (!trimmed) return null;
  const byId = index.byId.get(trimmed);
  if (byId) return byId;
  const normalizedKey = normalizeSkillKey(trimmed);
  if (normalizedKey) {
    const byKey = index.byKey.get(normalizedKey);
    if (byKey) return byKey;
  }
  const normalizedSlug = normalizeSkillSlug(trimmed);
  if (!normalizedSlug) return null;
  return index.bySlug.get(normalizedSlug) ?? null;
}

function resolveDesiredSkillKeysIndexed(
  index: SkillReferenceIndex,
  config: Record<string, unknown>,
): string[] {
  const preference = readPaperclipSkillSyncPreference(config);
  const resolved = new Set<string>();
  for (const reference of preference.desiredSkills) {
    const key = resolveSkillReferenceIndexed(index, reference)?.key ?? normalizeSkillKey(reference);
    if (key) resolved.add(key);
  }
  return Array.from(resolved);
}

function bundledFolderAssignments(
  skills: Array<{ key: string; folderId: string | null; sourceKind: string | null }>,
): { usedFolderIds: Set<string>; assignments: Array<{ folderId: string | null; categoryLabel: string }> } {
  const usedFolderIds = new Set<string>();
  const assignments: Array<{ folderId: string | null; categoryLabel: string }> = [];
  for (const skill of skills) {
    if (skill.folderId) usedFolderIds.add(skill.folderId);
    const category = paperclipBundledFolderCategory(skill.key, { sourceKind: skill.sourceKind });
    if (category) {
      assignments.push({ folderId: skill.folderId, categoryLabel: bundledFolderLabel(category) });
    }
  }
  return { usedFolderIds, assignments };
}

function hasExternalLocalPathSkills(
  skills: Array<{ key: string; sourceType: string; sourceKind: string | null }>,
): boolean {
  for (const skill of skills) {
    if (skill.sourceType !== "local_path") continue;
    if (skill.sourceKind === "managed_local" || skill.sourceKind === "paperclip_bundled") continue;
    if (isPaperclipBundledSkillKey(skill.key)) continue;
    return true;
  }
  return false;
}

function selectCompanySkillColumns() {
  return {
    id: companySkills.id,
    companyId: companySkills.companyId,
    folderId: companySkills.folderId,
    key: companySkills.key,
    slug: companySkills.slug,
    name: companySkills.name,
    description: companySkills.description,
    markdown: companySkills.markdown,
    sourceType: companySkills.sourceType,
    sourceLocator: companySkills.sourceLocator,
    sourceRef: companySkills.sourceRef,
    trustLevel: companySkills.trustLevel,
    compatibility: companySkills.compatibility,
    fileInventory: companySkills.fileInventory,
    iconUrl: companySkills.iconUrl,
    color: companySkills.color,
    tagline: companySkills.tagline,
    authorName: companySkills.authorName,
    homepageUrl: companySkills.homepageUrl,
    categories: companySkills.categories,
    accessSourceId: companySkills.accessSourceId,
    sharingScope: companySkills.sharingScope,
    publicShareToken: companySkills.publicShareToken,
    forkedFromSkillId: companySkills.forkedFromSkillId,
    forkedFromCompanyId: companySkills.forkedFromCompanyId,
    starCount: companySkills.starCount,
    installCount: companySkills.installCount,
    forkCount: companySkills.forkCount,
    currentVersionId: companySkills.currentVersionId,
    metadata: companySkills.metadata,
    createdAt: companySkills.createdAt,
    updatedAt: companySkills.updatedAt,
  };
}

const PROJECT_SCAN_DIRECTORY_ROOTS = [
  "skills",
  "skills/.curated",
  "skills/.experimental",
  "skills/.system",
  ".agents/skills",
  ".agent/skills",
  ".augment/skills",
  ".claude/skills",
  ".codex/skills",
  ".codebuddy/skills",
  ".commandcode/skills",
  ".continue/skills",
  ".cursor/skills",
  ".cortex/skills",
  ".crush/skills",
  ".factory/skills",
  ".goose/skills",
  ".gemini/skills",
  ".junie/skills",
  ".iflow/skills",
  ".kilocode/skills",
  ".kiro/skills",
  ".kode/skills",
  ".mcpjam/skills",
  ".vibe/skills",
  ".mux/skills",
  ".openhands/skills",
  ".opencode/skills",
  ".pi/skills",
  ".qoder/skills",
  ".qwen/skills",
  ".roo/skills",
  ".trae/skills",
  ".windsurf/skills",
  ".zencoder/skills",
  ".neovate/skills",
  ".pochi/skills",
  ".adal/skills",
] as const;

const PROJECT_ROOT_SKILL_SUBDIRECTORIES = [
  "references",
  "scripts",
  "assets",
] as const;

const SKILL_AUDIT_SCAN_VERSION = "skills-audit-v1";
const MAX_CATALOG_FILE_BYTES = 1024 * 1024;

function asString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizePackageFileMap(files: Record<string, string>) {
  const out: Record<string, string> = {};
  for (const [rawPath, content] of Object.entries(files)) {
    const nextPath = normalizePortablePath(rawPath);
    if (!nextPath) continue;
    out[nextPath] = content;
  }
  return out;
}

function normalizeSkillSlug(value: string | null | undefined) {
  return value ? normalizeAgentUrlKey(value) ?? null : null;
}

function normalizeSkillKey(value: string | null | undefined) {
  if (!value) return null;
  const segments = value
    .split("/")
    .map((segment) => normalizeSkillSlug(segment))
    .filter((segment): segment is string => Boolean(segment));
  return segments.length > 0 ? segments.join("/") : null;
}

export function normalizeGitHubSkillDirectory(
  value: string | null | undefined,
  fallback: string,
) {
  const normalized = normalizePortablePath(value ?? "");
  if (!normalized) return normalizePortablePath(fallback);
  if (path.posix.basename(normalized).toLowerCase() === "skill.md") {
    return normalizePortablePath(path.posix.dirname(normalized));
  }
  return normalized;
}

function hashSkillValue(value: string) {
  return createHash("sha256").update(value).digest("hex").slice(0, 10);
}

function sha256Buffer(value: Buffer | string) {
  return createHash("sha256").update(value).digest("hex");
}

function buildInventoryContentHash(entries: Array<{ path: string; sha256: string }>) {
  const hashInput = entries
    .map((entry) => ({ path: normalizePortablePath(entry.path), sha256: entry.sha256 }))
    .sort((left, right) => {
      if (left.path === "SKILL.md") return -1;
      if (right.path === "SKILL.md") return 1;
      return left.path.localeCompare(right.path);
    });
  return `sha256:${sha256Buffer(Buffer.from(JSON.stringify(hashInput)))}`;
}

function bundledSkillReleaseInventoryHash(inventory: CompanySkillVersionFileInventoryEntry[]) {
  return buildInventoryContentHash(inventory.map(entry => ({ path: entry.path, sha256: sha256Buffer(entry.content) })));
}

function assertBundledSkillReleaseInventory(releaseId: string, expectedHash: string, existing: CompanySkillVersionRow) {
  if (bundledSkillReleaseInventoryHash(toCompanySkillVersion(existing).fileInventory) !== expectedHash) {
    throw new Error(`Bundled skill release ${releaseId} does not match its seeded snapshot.`);
  }
}

function uniqueSkillSlug(baseSlug: string, usedSlugs: Set<string>) {
  if (!usedSlugs.has(baseSlug)) return baseSlug;
  let attempt = 2;
  let candidate = `${baseSlug}-${attempt}`;
  while (usedSlugs.has(candidate)) {
    attempt += 1;
    candidate = `${baseSlug}-${attempt}`;
  }
  return candidate;
}

function uniqueImportedSkillKey(companyId: string, baseSlug: string, usedKeys: Set<string>) {
  const initial = `company/${companyId}/${baseSlug}`;
  if (!usedKeys.has(initial)) return initial;
  let attempt = 2;
  let candidate = `company/${companyId}/${baseSlug}-${attempt}`;
  while (usedKeys.has(candidate)) {
    attempt += 1;
    candidate = `company/${companyId}/${baseSlug}-${attempt}`;
  }
  return candidate;
}

export function buildSkillRuntimeName(key: string, slug: string) {
  if (key.startsWith("paperclipai/paperclip/")) return slug;
  return `${slug}--${hashSkillValue(key)}`;
}

/**
 * Rewrite only the top-level `name:` frontmatter field of a SKILL.md document,
 * leaving the body and every other field byte-identical. Returns the input
 * unchanged when there is no frontmatter or no `name:` field to update.
 */
function rewriteFrontmatterName(markdown: string, newName: string): string {
  const block = splitFrontmatterBlock(markdown);
  if (!block.hasFrontmatter) return markdown;
  let replaced = false;
  const nextLines = block.frontmatterText.split("\n").map((line) => {
    if (!replaced && /^name\s*:/.test(line)) {
      replaced = true;
      return stringifyFrontmatter({ name: newName });
    }
    return line;
  });
  if (!replaced) return markdown;
  return joinFrontmatterBlock({ ...block, frontmatterText: nextLines.join("\n") });
}

function readCanonicalSkillKey(frontmatter: Record<string, unknown>, metadata: Record<string, unknown> | null) {
  const direct = normalizeSkillKey(
    asString(frontmatter.key)
    ?? asString(frontmatter.skillKey)
    ?? asString(metadata?.skillKey)
    ?? asString(metadata?.canonicalKey)
    ?? asString(metadata?.paperclipSkillKey),
  );
  if (direct) return direct;
  const paperclip = isPlainRecord(metadata?.paperclip) ? metadata?.paperclip as Record<string, unknown> : null;
  return normalizeSkillKey(
    asString(paperclip?.skillKey)
    ?? asString(paperclip?.key),
  );
}

/**
 * The bundled operating skills every lead agent receives as coordination
 * plumbing (coordination, board usage, planning, hiring, proactive automation,
 * memory). A seeded or hired CEO must arrive with these enabled: an agent's
 * runtime only receives skills in its own desired set, so a CEO with an empty
 * set truthfully reports these as not installed. Mirrors the repo-root
 * `skills/` bundle that `ensureSkillInventoryCurrent` imports into every
 * company library.
 */
export const PAPERCLIP_CORE_SKILL_KEYS = [
  "paperclipai/paperclip/paperclip",
  "paperclipai/paperclip/paperclip-board",
  "paperclipai/paperclip/paperclip-converting-plans-to-tasks",
  "paperclipai/paperclip/paperclip-create-agent",
  "paperclipai/paperclip/paperclip-proactive-automation",
  "paperclipai/paperclip/para-memory-files",
] as const;

export const ONBOARDING_FIRST_TASK_SKILL_KEY = "paperclipai/paperclip/first-task";

function deriveCanonicalSkillKey(
  companyId: string,
  input: Pick<ImportedSkill, "slug" | "sourceType" | "sourceLocator" | "metadata">,
) {
  const slug = normalizeSkillSlug(input.slug) ?? "skill";
  const metadata = isPlainRecord(input.metadata) ? input.metadata : null;
  const explicitKey = readCanonicalSkillKey({}, metadata);
  if (explicitKey) return explicitKey;

  const sourceKind = asString(metadata?.sourceKind);
  if (sourceKind === "paperclip_bundled") {
    return `paperclipai/paperclip/${slug}`;
  }

  const owner = normalizeSkillSlug(asString(metadata?.owner));
  const repo = normalizeSkillSlug(asString(metadata?.repo));
  if ((input.sourceType === "github" || input.sourceType === "skills_sh" || sourceKind === "github" || sourceKind === "skills_sh") && owner && repo) {
    return `${owner}/${repo}/${slug}`;
  }

  if (input.sourceType === "url" || sourceKind === "url") {
    const locator = asString(input.sourceLocator);
    if (locator) {
      try {
        const url = new URL(locator);
        const host = normalizeSkillSlug(url.host) ?? "url";
        return `url/${host}/${hashSkillValue(locator)}/${slug}`;
      } catch {
        return `url/unknown/${hashSkillValue(locator)}/${slug}`;
      }
    }
  }

  if (input.sourceType === "local_path") {
    if (sourceKind === "managed_local") {
      return `company/${companyId}/${slug}`;
    }
    const locator = asString(input.sourceLocator);
    if (locator) {
      return `local/${hashSkillValue(path.resolve(locator))}/${slug}`;
    }
  }

  return `company/${companyId}/${slug}`;
}

export function classifyInventoryKind(relativePath: string): CompanySkillFileInventoryEntry["kind"] {
  let normalized = normalizePortablePath(relativePath).toLowerCase();
  // Projection adds a container, not a new meaning for the original file path.
  while (normalized.startsWith(`${REPOSITORY_CONTENT_DIR}/`)) {
    normalized = normalized.slice(REPOSITORY_CONTENT_DIR.length + 1);
  }
  if (normalized.endsWith("/skill.md") || normalized === "skill.md") return "skill";
  const fileName = path.posix.basename(normalized);
  // Font packages commonly keep their binary assets in a dedicated fonts folder.
  if (/\.(ttf|otf|woff2?|eot)$/i.test(fileName)) return "asset";
  if (
    fileName.endsWith(".sh")
    || fileName.endsWith(".js")
    || fileName.endsWith(".mjs")
    || fileName.endsWith(".cjs")
    || fileName.endsWith(".ts")
    || fileName.endsWith(".py")
    || fileName.endsWith(".rb")
    || fileName.endsWith(".bash")
  ) {
    return "script";
  }
  if (normalized.startsWith("scripts/")) return "script";
  if (normalized.startsWith("references/")) return "reference";
  if (normalized.startsWith("assets/")) return "asset";
  if (normalized.endsWith(".md")) return "markdown";
  if (
    fileName.endsWith(".png")
    || fileName.endsWith(".jpg")
    || fileName.endsWith(".jpeg")
    || fileName.endsWith(".gif")
    || fileName.endsWith(".svg")
    || fileName.endsWith(".webp")
    || fileName.endsWith(".pdf")
  ) {
    return "asset";
  }
  return "other";
}

function deriveTrustLevel(fileInventory: CompanySkillFileInventoryEntry[]): CompanySkillTrustLevel {
  if (fileInventory.some((entry) => entry.kind === "script")) return "scripts_executables";
  if (fileInventory.some((entry) => entry.kind === "asset" || entry.kind === "other")) return "assets";
  return "markdown_only";
}

async function fetchText(url: string) {
  const response = await ghFetch(url);
  if (!response.ok) {
    throw unprocessable(`Failed to fetch ${url}: ${response.status}`);
  }
  return response.text();
}

async function fetchJson<T>(url: string): Promise<T> {
  const response = await ghFetch(url, {
    headers: {
      accept: "application/vnd.github+json",
    },
  });
  if (!response.ok) {
    throw unprocessable(`Failed to fetch ${url}: ${response.status}`);
  }
  return response.json() as Promise<T>;
}


async function resolveGitHubDefaultBranch(owner: string, repo: string, apiBase: string) {
  const response = await fetchJson<{ default_branch?: string }>(
    `${apiBase}/repos/${owner}/${repo}`,
  );
  return asString(response.default_branch) ?? "main";
}

async function resolveGitHubCommitSha(owner: string, repo: string, ref: string, apiBase: string) {
  const response = await fetchJson<{ sha?: string }>(
    `${apiBase}/repos/${owner}/${repo}/commits/${encodeURIComponent(ref)}`,
  );
  const sha = asString(response.sha);
  if (!sha) {
    throw unprocessable(`Failed to resolve GitHub ref ${ref}`);
  }
  return sha;
}

function parseGitHubSourceUrl(rawUrl: string) {
  const url = parseRemoteSkillImportUrl(rawUrl);
  if (url.protocol !== "https:") {
    throw unprocessable("GitHub source URL must use HTTPS");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw unprocessable("Remote skill source URLs cannot include credentials, query parameters, or fragments.");
  }
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts.length < 2) {
    throw unprocessable("Invalid GitHub URL");
  }
  const owner = parts[0]!;
  const repo = parts[1]!.replace(/\.git$/i, "");
  let ref = "main";
  let basePath = "";
  let filePath: string | null = null;
  let explicitRef = false;
  if (parts[2] === "tree") {
    ref = parts[3] ?? "main";
    basePath = parts.slice(4).join("/");
    explicitRef = true;
  } else if (parts[2] === "blob") {
    ref = parts[3] ?? "main";
    filePath = parts.slice(4).join("/");
    basePath = filePath ? path.posix.dirname(filePath) : "";
    explicitRef = true;
  }
  return { hostname: url.hostname, owner, repo, ref, basePath, filePath, explicitRef };
}

function parseRemoteSkillImportUrl(rawUrl: string) {
  try {
    return new URL(rawUrl);
  } catch {
    throw unprocessable("Invalid remote skill source URL.");
  }
}

function normalizeRemoteSkillImportSource(rawUrl: string) {
  const url = parseRemoteSkillImportUrl(rawUrl);
  if (url.username || url.password || url.search || url.hash) {
    throw unprocessable("Remote skill source URLs cannot include credentials, query parameters, or fragments.");
  }
  if (isGitRepoSkillImportSource(rawUrl)) {
    const hostname = url.hostname.toLowerCase() === "www.github.com" ? "github.com" : url.hostname.toLowerCase();
    const segments = url.pathname.split("/").filter(Boolean);
    if (segments.length >= 2) {
      const owner = segments[0]!.toLowerCase();
      const repo = segments[1]!.replace(/\.git$/i, "").toLowerCase();
      const suffix = segments.slice(2).join("/");
      return `https://${hostname}/${owner}/${repo}${suffix ? `/${suffix}` : ""}`;
    }
  }
  return url.toString();
}

async function resolveGitHubPinnedRef(parsed: ReturnType<typeof parseGitHubSourceUrl>) {
  const apiBase = gitHubApiBase(parsed.hostname);
  if (/^[0-9a-f]{40}$/i.test(parsed.ref.trim())) {
    return {
      pinnedRef: parsed.ref,
      trackingRef: parsed.explicitRef ? parsed.ref : null,
    };
  }

  const trackingRef = parsed.explicitRef
    ? parsed.ref
    : await resolveGitHubDefaultBranch(parsed.owner, parsed.repo, apiBase);
  const pinnedRef = await resolveGitHubCommitSha(parsed.owner, parsed.repo, trackingRef, apiBase);
  return { pinnedRef, trackingRef };
}


function extractCommandTokens(raw: string) {
  const matches = raw.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
  return matches.map((token) => token.replace(/^['"]|['"]$/g, ""));
}

export function parseSkillImportSourceInput(rawInput: string): ParsedSkillImportSource {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw unprocessable("Skill source is required.");
  }

  const warnings: string[] = [];
  let source = trimmed;
  let requestedSkillSlug: string | null = null;

  if (/^npx\s+skills\s+add\s+/i.test(trimmed)) {
    const tokens = extractCommandTokens(trimmed);
    const addIndex = tokens.findIndex(
      (token, index) =>
        token === "add"
        && index > 0
        && tokens[index - 1]?.toLowerCase() === "skills",
    );
    if (addIndex >= 0) {
      source = tokens[addIndex + 1] ?? "";
      for (let index = addIndex + 2; index < tokens.length; index += 1) {
        const token = tokens[index]!;
        if (token === "--skill") {
          requestedSkillSlug = normalizeSkillSlug(tokens[index + 1] ?? null);
          index += 1;
          continue;
        }
        if (token.startsWith("--skill=")) {
          requestedSkillSlug = normalizeSkillSlug(token.slice("--skill=".length));
        }
      }
    }
  }

  const normalizedSource = source.trim();
  if (!normalizedSource) {
    throw unprocessable("Skill source is required.");
  }
  const normalizedRemoteSource = /^https?:\/\//i.test(normalizedSource)
    ? normalizeRemoteSkillImportSource(normalizedSource)
    : null;
  const canonicalSource = normalizedRemoteSource ?? normalizedSource;

  // Key-style imports (org/repo/skill) originate from the skills.sh registry
  if (!/^https?:\/\//i.test(canonicalSource) && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(canonicalSource)) {
    const [owner, repo, skillSlugRaw] = canonicalSource.split("/");
    return {
      resolvedSource: `https://github.com/${owner}/${repo}`,
      requestedSkillSlug: normalizeSkillSlug(skillSlugRaw),
      originalSkillsShUrl: `https://skills.sh/${owner}/${repo}/${skillSlugRaw}`,
      warnings,
    };
  }

  if (!/^https?:\/\//i.test(canonicalSource) && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(canonicalSource)) {
    return {
      resolvedSource: `https://github.com/${canonicalSource}`,
      requestedSkillSlug,
      originalSkillsShUrl: null,
      warnings,
    };
  }

  // Detect skills.sh URLs and resolve to GitHub: https://skills.sh/org/repo/skill → org/repo/skill key
  const skillsShMatch = canonicalSource.match(/^https?:\/\/(?:www\.)?skills\.sh\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:\/([A-Za-z0-9_.-]+))?$/i);
  if (skillsShMatch) {
    const [, owner, repo, skillSlugRaw] = skillsShMatch;
    return {
      resolvedSource: `https://github.com/${owner}/${repo}`,
      requestedSkillSlug: skillSlugRaw ? normalizeSkillSlug(skillSlugRaw) : requestedSkillSlug,
      originalSkillsShUrl: canonicalSource,
      warnings,
    };
  }

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(canonicalSource) && !/^https:\/\//i.test(canonicalSource)) {
    throw unprocessable("Remote skill sources must use HTTPS", {
      code: "skill_source_validation_failed",
    });
  }

  return {
    resolvedSource: canonicalSource,
    requestedSkillSlug,
    originalSkillsShUrl: null,
    warnings,
  };
}

export function isGitRepoSkillImportSource(source: string) {
  try {
    const parsed = new URL(source.trim());
    if (parsed.protocol !== "https:") return false;
    const hostname = parsed.hostname.toLowerCase();
    if (hostname.endsWith(".githubusercontent.com") || hostname === "gist.github.com") return false;
    const segments = parsed.pathname.split("/").filter(Boolean);
    return segments.length >= 2 && !parsed.pathname.endsWith(".md");
  } catch {
    return false;
  }
}

function resolveBundledSkillsRoot() {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  return [
    path.resolve(moduleDir, "../../skills"),
    path.resolve(process.cwd(), "skills"),
    path.resolve(moduleDir, "../../../skills"),
  ];
}

function resolveBundledSkillReleasesRoot() {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  return [
    path.resolve(moduleDir, "../../skills-releases/paperclip"),
    path.resolve(process.cwd(), "skills-releases/paperclip"),
    path.resolve(moduleDir, "../../../skills-releases/paperclip"),
  ];
}

function matchesRequestedSkill(relativeSkillPath: string, requestedSkillSlug: string | null) {
  if (!requestedSkillSlug) return true;
  const skillDir = path.posix.dirname(relativeSkillPath);
  return normalizeSkillSlug(path.posix.basename(skillDir)) === requestedSkillSlug;
}

function deriveImportedSkillSlug(frontmatter: Record<string, unknown>, fallback: string) {
  return normalizeSkillSlug(asString(frontmatter.slug))
    ?? normalizeSkillSlug(asString(frontmatter.name))
    ?? normalizeAgentUrlKey(fallback)
    ?? "skill";
}

function deriveImportedSkillSource(
  frontmatter: Record<string, unknown>,
  fallbackSlug: string,
): Pick<ImportedSkill, "sourceType" | "sourceLocator" | "sourceRef" | "metadata"> {
  const metadata = isPlainRecord(frontmatter.metadata) ? frontmatter.metadata : null;
  const canonicalKey = readCanonicalSkillKey(frontmatter, metadata);
  const rawSources = metadata && Array.isArray(metadata.sources) ? metadata.sources : [];
  const sourceEntry = rawSources.find((entry) => isPlainRecord(entry)) as Record<string, unknown> | undefined;
  const kind = asString(sourceEntry?.kind);

  if (kind === "github-dir" || kind === "github-file") {
    const repo = asString(sourceEntry?.repo);
    const repoPath = asString(sourceEntry?.path);
    const commit = asString(sourceEntry?.commit);
    const trackingRef = asString(sourceEntry?.trackingRef);
    const sourceHostname = asString(sourceEntry?.hostname) || "github.com";
    const url = asString(sourceEntry?.url)
      ?? (repo
        ? `https://${sourceHostname}/${repo}${repoPath ? `/tree/${trackingRef ?? commit ?? "main"}/${repoPath}` : ""}`
        : null);
    const [owner, repoName] = (repo ?? "").split("/");
    if (repo && owner && repoName) {
      const sourceKind = owner === "paperclipai"
        && repoName === "paperclip"
        && canonicalKey?.startsWith("paperclipai/paperclip/")
        ? "paperclip_bundled"
        : "github";
      return {
        sourceType: "github",
        sourceLocator: url,
        sourceRef: commit,
        metadata: {
          ...(canonicalKey ? { skillKey: canonicalKey } : {}),
          sourceKind,
          ...(sourceHostname !== "github.com" ? { hostname: sourceHostname } : {}),
          owner,
          repo: repoName,
          ref: commit,
          trackingRef,
          repoSkillDir: repoPath ?? `skills/${fallbackSlug}`,
        },
      };
    }
  }

  if (kind === "url") {
    const url = asString(sourceEntry?.url) ?? asString(sourceEntry?.rawUrl);
    if (url) {
      return {
        sourceType: "url",
        sourceLocator: url,
        sourceRef: null,
        metadata: {
          ...(canonicalKey ? { skillKey: canonicalKey } : {}),
          sourceKind: "url",
        },
      };
    }
  }

  const catalogProvenance = readPortableCatalogProvenance(metadata, canonicalKey);
  if (catalogProvenance) {
    return {
      sourceType: "catalog",
      sourceLocator: null,
      sourceRef: catalogProvenance.sourceRef,
      metadata: catalogProvenance.metadata,
    };
  }

  return {
    sourceType: "managed",
    sourceLocator: null,
    sourceRef: null,
    metadata: {
      ...(canonicalKey ? { skillKey: canonicalKey } : {}),
      sourceKind: "managed",
    },
  };
}

function readInlineSkillImports(companyId: string, files: Record<string, string>): ImportedSkill[] {
  const normalizedFiles = normalizePackageFileMap(files);
  const skillPaths = Object.keys(normalizedFiles).filter(
    (entry) => path.posix.basename(entry).toLowerCase() === "skill.md",
  );
  const imports: ImportedSkill[] = [];

  for (const skillPath of skillPaths) {
    const dir = path.posix.dirname(skillPath);
    const skillDir = dir === "." ? "" : dir;
    const slugFallback = path.posix.basename(skillDir || path.posix.dirname(skillPath));
    const markdown = normalizedFiles[skillPath]!;
    const parsed = parseFrontmatterMarkdown(markdown);
    const slug = deriveImportedSkillSlug(parsed.frontmatter, slugFallback);
    const source = deriveImportedSkillSource(parsed.frontmatter, slug);
    const inventory = Object.keys(normalizedFiles)
      .filter((entry) => entry === skillPath || (skillDir ? entry.startsWith(`${skillDir}/`) : true))
      .map((entry) => {
        const relative = entry === skillPath ? "SKILL.md" : skillDir ? entry.slice(skillDir.length + 1) : entry;
        return {
          path: normalizePortablePath(relative),
          kind: classifyInventoryKind(relative),
        };
      })
      .sort((left, right) => left.path.localeCompare(right.path));

    imports.push({
      key: "",
      slug,
      name: asString(parsed.frontmatter.name) ?? slug,
      description: asString(parsed.frontmatter.description),
      markdown,
      packageDir: skillDir,
      sourceType: source.sourceType,
      sourceLocator: source.sourceLocator,
      sourceRef: source.sourceRef,
      trustLevel: deriveTrustLevel(inventory),
      compatibility: "compatible",
      fileInventory: inventory,
      metadata: source.metadata,
    });
    imports[imports.length - 1]!.key = deriveCanonicalSkillKey(companyId, imports[imports.length - 1]!);
  }

  return imports;
}

async function statPath(targetPath: string) {
  return fs.stat(targetPath).catch(() => null);
}

async function hasExactSkillFile(directoryPath: string) {
  const entries = await fs.readdir(directoryPath, { withFileTypes: true }).catch(() => []);
  const skillEntry = entries.find((entry) => entry.name === "SKILL.md");
  return Boolean(skillEntry && (skillEntry.isFile() || skillEntry.isSymbolicLink()));
}

function pathIsContained(rootPath: string, candidatePath: string) {
  const relativePath = path.relative(rootPath, candidatePath);
  return relativePath === ""
    || (!path.isAbsolute(relativePath) && relativePath !== ".." && !relativePath.startsWith(`..${path.sep}`));
}

async function assertNoSymlinksInLocalTree(currentPath: string): Promise<void> {
  const entries = await fs.readdir(currentPath, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const absolutePath = path.join(currentPath, entry.name);
    if (entry.isSymbolicLink()) {
      throw unprocessable(`Project skill candidate contains a symbolic link at ${absolutePath}.`);
    }
    if (entry.isDirectory()) {
      await assertNoSymlinksInLocalTree(absolutePath);
    }
  }
}

async function validateProjectSkillImportPath(
  skillDir: string,
  workspaceRoot: string,
  inventoryMode: LocalSkillInventoryMode,
) {
  const resolvedWorkspaceRoot = path.resolve(workspaceRoot);
  const resolvedSkillDir = path.resolve(skillDir);
  const canonicalWorkspaceRoot = await fs.realpath(resolvedWorkspaceRoot);
  const canonicalSkillDir = await fs.realpath(resolvedSkillDir);
  if (!pathIsContained(canonicalWorkspaceRoot, canonicalSkillDir)) {
    throw unprocessable(`Project skill candidate ${resolvedSkillDir} resolves outside workspace root ${resolvedWorkspaceRoot}.`);
  }

  // macOS exposes the same temporary directory through both `/var` and
  // `/private/var`. Discovery returns a canonical path, while a persisted
  // workspace may retain the user-facing alias. Traverse the lexical path when
  // possible so symlinks remain detectable; otherwise compare and traverse the
  // already-verified canonical pair.
  const lexicalPathIsContained = pathIsContained(resolvedWorkspaceRoot, resolvedSkillDir);
  const traversalWorkspaceRoot = lexicalPathIsContained
    ? resolvedWorkspaceRoot
    : canonicalWorkspaceRoot;
  const traversalSkillDir = lexicalPathIsContained
    ? resolvedSkillDir
    : canonicalSkillDir;
  let currentPath = traversalWorkspaceRoot;
  const relativeSkillDir = path.relative(traversalWorkspaceRoot, traversalSkillDir);
  for (const segment of relativeSkillDir.split(path.sep).filter(Boolean)) {
    currentPath = path.join(currentPath, segment);
    const segmentStat = await fs.lstat(currentPath);
    if (segmentStat.isSymbolicLink()) {
      throw unprocessable(`Project skill candidate contains a symbolic link at ${currentPath}.`);
    }
  }

  const skillFilePath = path.join(traversalSkillDir, "SKILL.md");
  const skillFileStat = await fs.lstat(skillFilePath);
  if (skillFileStat.isSymbolicLink()) {
    throw unprocessable(`Project skill candidate contains a symbolic link at ${skillFilePath}.`);
  }
  if (!skillFileStat.isFile()) {
    throw unprocessable(`No SKILL.md file was found in ${resolvedSkillDir}.`);
  }
  const canonicalSkillFilePath = await fs.realpath(skillFilePath);
  if (!pathIsContained(canonicalWorkspaceRoot, canonicalSkillFilePath)) {
    throw unprocessable(`Project skill file ${skillFilePath} resolves outside workspace root ${resolvedWorkspaceRoot}.`);
  }

  if (inventoryMode === "full") {
    await assertNoSymlinksInLocalTree(resolvedSkillDir);
    return;
  }
  for (const relativeDir of PROJECT_ROOT_SKILL_SUBDIRECTORIES) {
    const absoluteDir = path.join(resolvedSkillDir, relativeDir);
    const dirStat = await fs.lstat(absoluteDir).catch(() => null);
    if (!dirStat) continue;
    if (dirStat.isSymbolicLink()) {
      throw unprocessable(`Project skill candidate contains a symbolic link at ${absoluteDir}.`);
    }
    if (dirStat.isDirectory()) {
      await assertNoSymlinksInLocalTree(absoluteDir);
    }
  }
}

function projectSkillImportFailureReason(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("symbolic link")) {
    return "Skipped because symbolic links can point outside the project workspace. Replace the link with a real file or directory to import this skill.";
  }
  if (message.includes("changed while Paperclip read it")) return "The skill changed while Paperclip read it. Scan the project again.";
  if (message.includes("outside workspace root")) return "Project skill candidate resolves outside the workspace.";
  if (message.includes("No SKILL.md file")) return "Project skill candidate does not contain a readable SKILL.md file.";
  return "Project skill candidate could not be read.";
}

function isProjectRootSkillPath(relativePath: string): boolean {
  return relativePath === "SKILL.md" || PROJECT_ROOT_SKILL_SUBDIRECTORIES.some((name) => relativePath === name || relativePath.startsWith(`${name}/`));
}

async function collectLocalSkillInventory(
  folder: SkillFolder,
  mode: LocalSkillInventoryMode = "full",
  reading?: SkillReading,
): Promise<CompanySkillFileInventoryEntry[]> {
  const files = await listSkillFolder(folder, mode === "full" ? null : PROJECT_ROOT_SKILL_SUBDIRECTORIES, reading);
  if (!files) throw unprocessable(`No SKILL.md file was found in ${folder.directory}.`);
  return files
    .map((relativePath) => ({
      path: normalizePortablePath(relativePath),
      kind: classifyInventoryKind(relativePath),
    }))
    .sort((left, right) => left.path.localeCompare(right.path));
}

function inventoryEntriesEqual(
  left: CompanySkillFileInventoryEntry[],
  right: CompanySkillFileInventoryEntry[],
) {
  if (left.length !== right.length) return false;
  const normalize = (entries: CompanySkillFileInventoryEntry[]) =>
    entries
      .map((entry) => ({
        path: normalizePortablePath(entry.path),
        kind: entry.kind,
      }))
      .sort((leftEntry, rightEntry) => leftEntry.path.localeCompare(rightEntry.path));
  const normalizedLeft = normalize(left);
  const normalizedRight = normalize(right);
  return normalizedLeft.every((entry, index) => {
    const other = normalizedRight[index];
    return other?.path === entry.path && other.kind === entry.kind;
  });
}

function stableJsonComparable(value: unknown): unknown {
  if (value === undefined) return undefined;
  if (Array.isArray(value)) {
    return value.map((entry) => stableJsonComparable(entry) ?? null);
  }
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const normalized = stableJsonComparable(value[key]);
      if (normalized !== undefined) out[key] = normalized ?? null;
    }
    return out;
  }
  return value;
}

function stableJsonEqual(left: unknown, right: unknown) {
  return JSON.stringify(stableJsonComparable(left)) === JSON.stringify(stableJsonComparable(right));
}

function isPaperclipBundledSkillKey(key: string) {
  return key.startsWith("paperclipai/paperclip/");
}

function paperclipBundledFolderCategory(key: string, metadata?: unknown) {
  const keyParts = key.split("/");
  if (keyParts[0] === "paperclipai" && keyParts[1] === "bundled" && keyParts[2]) {
    return keyParts[2];
  }
  if (isPaperclipBundledSkillKey(key)) return "paperclip-core";
  if (isPlainRecord(metadata) && asString(metadata.sourceKind) === "paperclip_bundled") {
    return "paperclip-core";
  }
  return null;
}

function bundledFolderLabel(category: string) {
  return category
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

function stripDerivedPaperclipBundledMetadata(key: string, metadata: unknown): unknown {
  if (metadata === null || metadata === undefined) return {};
  const comparable = stableJsonComparable(metadata);
  if (!isPlainRecord(comparable)) return comparable;

  const out = { ...comparable };
  if (out.skillKey === key) delete out.skillKey;
  if (out.sourceKind === "paperclip_bundled") delete out.sourceKind;
  delete out.missingSource;
  return out;
}

function importedSkillMetadataEqual(existing: CompanySkill, values: ImportedSkillPersistValues) {
  const incomingMetadata = isPlainRecord(values.metadata) ? values.metadata : null;
  if (isPaperclipBundledSkillKey(values.key) && asString(incomingMetadata?.sourceKind) === "paperclip_bundled") {
    return JSON.stringify(stripDerivedPaperclipBundledMetadata(existing.key, existing.metadata))
      === JSON.stringify(stripDerivedPaperclipBundledMetadata(values.key, values.metadata));
  }
  return stableJsonEqual(existing.metadata ?? null, values.metadata);
}

function stringArraysEqual(left: string[], right: string[]) {
  if (left.length !== right.length) return false;
  return left.every((entry, index) => entry === right[index]);
}

function importedSkillPersistValuesMatchExisting(
  existing: CompanySkill,
  values: ImportedSkillPersistValues,
) {
  return existing.companyId === values.companyId
    && existing.folderId === values.folderId
    && existing.key === values.key
    && existing.slug === values.slug
    && existing.name === values.name
    && existing.description === values.description
    && existing.markdown === values.markdown
    && existing.sourceType === values.sourceType
    && existing.sourceLocator === values.sourceLocator
    && existing.sourceRef === values.sourceRef
    && existing.trustLevel === values.trustLevel
    && existing.compatibility === values.compatibility
    && inventoryEntriesEqual(
      existing.fileInventory,
      normalizeFileInventory({ fileInventory: values.fileInventory }),
    )
    && existing.iconUrl === values.iconUrl
    && existing.color === values.color
    && existing.tagline === values.tagline
    && existing.authorName === values.authorName
    && existing.homepageUrl === values.homepageUrl
    && stringArraysEqual(existing.categories, normalizeCategoryList(values.categories))
    && existing.sharingScope === values.sharingScope
    && existing.installCount === values.installCount
    && importedSkillMetadataEqual(existing, values);
}

function inferLocalSkillInventoryMode(
  skill: Pick<CompanySkillRow, "sourceLocator" | "metadata">,
): LocalSkillInventoryMode {
  const metadata = isPlainRecord(skill.metadata) ? skill.metadata : null;
  const sourceKind = asString(metadata?.sourceKind);
  const workspaceCwd = asString(metadata?.workspaceCwd);
  if (sourceKind === "project_scan" && workspaceCwd && skill.sourceLocator === workspaceCwd) {
    return "project_root";
  }
  return "full";
}

export async function readLocalSkillImportFromDirectory(
  companyId: string,
  skillDir: string,
  options?: {
    inventoryMode?: LocalSkillInventoryMode;
    metadata?: Record<string, unknown> | null;
    workspaceRoot?: string;
    folder?: SkillFolder;
  },
): Promise<ImportedSkill> {
  const resolvedSkillDir = path.resolve(skillDir);
  const inventoryMode = options?.inventoryMode ?? "full";
  if (options?.workspaceRoot) {
    await validateProjectSkillImportPath(resolvedSkillDir, options.workspaceRoot, inventoryMode);
  }
  const folder: SkillFolder = options?.folder ?? { directory: resolvedSkillDir,
    project: options?.workspaceRoot ? await findProjectFolder(resolvedSkillDir, [options.workspaceRoot], "none") : null };
  const markdown = (await readSkillFolderFile(folder, "SKILL.md")).bytes.toString("utf8");
  const parsed = parseFrontmatterMarkdown(markdown);
  const slug = deriveImportedSkillSlug(parsed.frontmatter, path.basename(resolvedSkillDir));
  const parsedMetadata = isPlainRecord(parsed.frontmatter.metadata) ? parsed.frontmatter.metadata : null;
  const skillKey = readCanonicalSkillKey(parsed.frontmatter, parsedMetadata);
  const metadata = {
    ...(skillKey ? { skillKey } : {}),
    ...(parsedMetadata ?? {}),
    sourceKind: "local_path",
    ...(options?.metadata ?? {}),
  };
  const inventory = await collectLocalSkillInventory(folder, inventoryMode);
  if (options?.workspaceRoot) {
    await assertSkillFilesUnchanged(folder, inventory.map((entry) => entry.path)).catch((error) => { throw skillImportError(error); });
  }

  return {
    key: deriveCanonicalSkillKey(companyId, {
      slug,
      sourceType: "local_path",
      sourceLocator: resolvedSkillDir,
      metadata,
    }),
    slug,
    name: asString(parsed.frontmatter.name) ?? slug,
    description: asString(parsed.frontmatter.description),
    markdown,
    packageDir: resolvedSkillDir,
    sourceType: "local_path",
    sourceLocator: resolvedSkillDir,
    sourceRef: null,
    trustLevel: deriveTrustLevel(inventory),
    compatibility: "compatible",
    fileInventory: inventory,
    metadata,
  };
}

export async function discoverProjectWorkspaceSkillDirectories(
  target: ProjectSkillScanTarget,
  explicitPaths: string[] = [],
): Promise<Array<{
  skillDir: string;
  directoryRoot: string;
  relativePath: string;
  inventoryMode: LocalSkillInventoryMode;
}>> {
  const discovered = new Map<string, {
    directoryRoot: string;
    relativePath: string;
    inventoryMode: LocalSkillInventoryMode;
  }>();
  const workspaceRoot = await fs.realpath(path.resolve(target.workspaceCwd)).catch(() => null);
  if (!workspaceRoot) return [];
  const rootSkillPath = path.join(workspaceRoot, "SKILL.md");
  if ((await statPath(rootSkillPath))?.isFile()) {
    discovered.set(workspaceRoot, {
      directoryRoot: ".",
      relativePath: ".",
      inventoryMode: "project_root",
    });
  }

  for (const explicitPath of explicitPaths) {
    const relativeSkillDir = explicitPath.toLowerCase().endsWith("/skill.md")
      ? path.posix.dirname(explicitPath)
      : explicitPath.toLowerCase() === "skill.md"
        ? "."
        : explicitPath;
    const absoluteSkillDir = await fs.realpath(path.resolve(workspaceRoot, relativeSkillDir)).catch(() => null);
    if (!absoluteSkillDir) continue;
    const relativeToWorkspace = path.relative(workspaceRoot, absoluteSkillDir);
    if (
      relativeToWorkspace === ".."
      || relativeToWorkspace.startsWith(`..${path.sep}`)
      || path.isAbsolute(relativeToWorkspace)
    ) continue;
    if (!(await statPath(path.join(absoluteSkillDir, "SKILL.md")))?.isFile()) continue;
    discovered.set(absoluteSkillDir, {
      directoryRoot: relativeSkillDir === "." ? "." : path.posix.dirname(relativeSkillDir),
      relativePath: relativeSkillDir,
      inventoryMode: relativeSkillDir === "." ? "project_root" : "full",
    });
  }

  for (const relativeRoot of PROJECT_SCAN_DIRECTORY_ROOTS) {
    const absoluteRoot = path.join(workspaceRoot, relativeRoot);
    const rootStat = await statPath(absoluteRoot);
    if (!rootStat?.isDirectory()) continue;

    const entries = await fs.readdir(absoluteRoot, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const absoluteSkillDir = path.resolve(absoluteRoot, entry.name);
      const entryStat = entry.isSymbolicLink() ? await statPath(absoluteSkillDir) : null;
      if (!entry.isDirectory() && !entryStat?.isDirectory()) continue;
      if (!(await statPath(path.join(absoluteSkillDir, "SKILL.md")))?.isFile()) continue;
      discovered.set(absoluteSkillDir, {
        directoryRoot: relativeRoot,
        relativePath: normalizePortablePath(path.relative(workspaceRoot, absoluteSkillDir)),
        inventoryMode: "full",
      });
    }
  }

  return Array.from(discovered.entries())
    .map(([skillDir, details]) => ({ skillDir, ...details }))
    .sort((left, right) => left.skillDir.localeCompare(right.skillDir));
}

function normalizeProjectScanSelectionPath(value: string): string | null {
  const trimmed = value.trim().replace(/\\/g, "/");
  if (trimmed === ".") return ".";
  if (!trimmed || trimmed.startsWith("/") || /^[A-Za-z]:\//.test(trimmed)) return null;
  const segments = trimmed.split("/").filter(Boolean);
  if (segments.length === 0 || segments.some((segment) => segment === "." || segment === "..")) return null;
  return segments.join("/");
}

function projectScanSelectionKey(workspaceId: string, relativePath: string) {
  return `${workspaceId}\u0000${relativePath}`;
}

async function readLocalSkillImports(
  companyId: string,
  sourcePath: string,
  folderAt: (directory: string) => Promise<SkillFolder> = async (directory) => ({ directory, project: null }),
): Promise<ImportedSkill[]> {
  const resolvedPath = path.resolve(sourcePath);
  const stat = await fs.stat(resolvedPath).catch(() => null);
  if (!stat) {
    throw unprocessable(`Skill source path does not exist: ${sourcePath}`);
  }

  if (stat.isFile()) {
    const sourceDir = path.dirname(resolvedPath);
    const folder = await folderAt(sourceDir);
    const markdown = (await readSkillFolderFile(folder, path.basename(resolvedPath)).catch((error) => {
      throw skillFileLinkError(error);
    })).bytes.toString("utf8");
    const parsed = parseFrontmatterMarkdown(markdown);
    const slug = deriveImportedSkillSlug(parsed.frontmatter, path.basename(sourceDir));
    const parsedMetadata = isPlainRecord(parsed.frontmatter.metadata) ? parsed.frontmatter.metadata : null;
    const skillKey = readCanonicalSkillKey(parsed.frontmatter, parsedMetadata);
    const metadata = {
      ...(skillKey ? { skillKey } : {}),
      ...(parsedMetadata ?? {}),
      sourceKind: "local_path",
    };
    const reading = readSkill("strict");
    const inventory = await collectLocalSkillInventory(folder, "project_root", reading);
    if (reading.leftOut.length > 0) throw skillLinksError(sourceDir, reading.leftOut);
    await assertSkillFilesUnchanged(folder, inventory.map((entry) => entry.path));
    return [{
      key: deriveCanonicalSkillKey(companyId, {
        slug,
        sourceType: "local_path",
        sourceLocator: sourceDir,
        metadata,
      }),
      slug,
      name: asString(parsed.frontmatter.name) ?? slug,
      description: asString(parsed.frontmatter.description),
      markdown,
      packageDir: path.dirname(resolvedPath),
      sourceType: "local_path",
      sourceLocator: sourceDir,
      sourceRef: null,
      trustLevel: deriveTrustLevel(inventory),
      compatibility: "compatible",
      fileInventory: inventory,
      metadata,
    }];
  }

  const root = resolvedPath;
  const rootFolder = await folderAt(root);
  const allFiles: string[] = [];
  const links: string[] = [];
  await walkSkillFolder(rootFolder, "", allFiles, links).catch((error) => { throw skillFileLinkError(error); });
  const skillPaths = allFiles.filter((entry) => path.posix.basename(entry).toLowerCase() === "skill.md");
  if (skillPaths.length === 0) {
    throw unprocessable("No SKILL.md files were found in the provided path.");
  }

  const imports: ImportedSkill[] = [];
  for (const skillPath of skillPaths) {
    const skillDir = path.posix.dirname(skillPath);
    const isInSkill = (entry: string) => skillDir === "." ? isProjectRootSkillPath(entry) : entry.startsWith(`${skillDir}/`);
    const skillLinks = links.filter(isInSkill);
    if (rootFolder.project && skillLinks.length > 0) throw skillLinksError(path.join(root, skillDir), skillLinks.map((entry) => ({ path: entry, reason: "link" as const })));
    const inventory = allFiles
      .filter((entry) => entry === skillPath || entry.startsWith(`${skillDir}/`))
      .map((entry) => {
        const relative = entry === skillPath ? "SKILL.md" : entry.slice(skillDir.length + 1);
        return {
          path: normalizePortablePath(relative),
          kind: classifyInventoryKind(relative),
        };
      })
      .sort((left, right) => left.path.localeCompare(right.path));
    const imported = await readLocalSkillImportFromDirectory(companyId, path.join(root, skillDir), {
      folder: { directory: path.join(root, skillDir), project: rootFolder.project && {
        ...rootFolder.project, relative: path.posix.join(rootFolder.project.relative, skillDir) } },
    });
    imported.fileInventory = inventory;
    imported.trustLevel = deriveTrustLevel(inventory);
    await assertSkillFilesUnchanged(rootFolder, allFiles.filter(isInSkill));
    imports.push(imported);
  }

  return imports;
}

async function readUrlSkillImports(
  companyId: string,
  sourceUrl: string,
  requestedSkillSlug: string | null = null,
): Promise<{ skills: ImportedSkill[]; warnings: string[] }> {
  const url = sourceUrl.trim();
  const warnings: string[] = [];
  const looksLikeRepoUrl = isGitRepoSkillImportSource(url);
  if (looksLikeRepoUrl) {
    const parsed = parseGitHubSourceUrl(url);
    const apiBase = gitHubApiBase(parsed.hostname);
    const { pinnedRef, trackingRef } = await resolveGitHubPinnedRef(parsed);
    let ref = pinnedRef;
    const tree = await fetchJson<{ tree?: Array<{ path: string; type: string }> }>(
      `${apiBase}/repos/${parsed.owner}/${parsed.repo}/git/trees/${ref}?recursive=1`,
    ).catch(() => {
      throw unprocessable(`Failed to read GitHub tree for ${url}`);
    });
    const allPaths = (tree.tree ?? [])
      .filter((entry) => entry.type === "blob")
      .map((entry) => entry.path)
      .filter((entry): entry is string => typeof entry === "string");
    const basePrefix = parsed.basePath ? `${parsed.basePath.replace(/^\/+|\/+$/g, "")}/` : "";
    const scopedPaths = basePrefix
      ? allPaths.filter((entry) => entry.startsWith(basePrefix))
      : allPaths;
    const relativePaths = scopedPaths.map((entry) => basePrefix ? entry.slice(basePrefix.length) : entry);
    const filteredPaths = parsed.filePath
      ? relativePaths.filter((entry) => entry === path.posix.relative(parsed.basePath || ".", parsed.filePath!))
      : relativePaths;
    const skillPaths = filteredPaths.filter(
      (entry) => path.posix.basename(entry).toLowerCase() === "skill.md",
    );
    if (skillPaths.length === 0) {
      throw unprocessable(
        "No SKILL.md files were found in the provided GitHub source.",
      );
    }
    const skills: ImportedSkill[] = [];
    for (const relativeSkillPath of skillPaths) {
      const repoSkillPath = basePrefix ? `${basePrefix}${relativeSkillPath}` : relativeSkillPath;
      const markdown = await fetchText(resolveRawGitHubUrl(parsed.hostname, parsed.owner, parsed.repo, ref, repoSkillPath));
      const parsedMarkdown = parseFrontmatterMarkdown(markdown);
      const skillDir = path.posix.dirname(relativeSkillPath);
      const slug = deriveImportedSkillSlug(parsedMarkdown.frontmatter, path.posix.basename(skillDir));
      const skillKey = readCanonicalSkillKey(
        parsedMarkdown.frontmatter,
        isPlainRecord(parsedMarkdown.frontmatter.metadata) ? parsedMarkdown.frontmatter.metadata : null,
      );
      if (requestedSkillSlug && !matchesRequestedSkill(relativeSkillPath, requestedSkillSlug) && slug !== requestedSkillSlug) {
        continue;
      }
      const metadata = {
        ...(skillKey ? { skillKey } : {}),
        sourceKind: "github",
        ...(parsed.hostname !== "github.com" ? { hostname: parsed.hostname } : {}),
        owner: parsed.owner,
        repo: parsed.repo,
        ref,
        trackingRef,
        repoSkillDir: normalizeGitHubSkillDirectory(
          basePrefix ? `${basePrefix}${skillDir}` : skillDir,
          slug,
        ),
      };
      const inventory = filteredPaths
        .filter((entry) => entry === relativeSkillPath || entry.startsWith(`${skillDir}/`))
        .map((entry) => ({
          path: entry === relativeSkillPath ? "SKILL.md" : entry.slice(skillDir.length + 1),
          kind: classifyInventoryKind(entry === relativeSkillPath ? "SKILL.md" : entry.slice(skillDir.length + 1)),
        }))
        .sort((left, right) => left.path.localeCompare(right.path));
      skills.push({
        key: deriveCanonicalSkillKey(companyId, {
          slug,
          sourceType: "github",
          sourceLocator: sourceUrl,
          metadata,
        }),
        slug,
        name: asString(parsedMarkdown.frontmatter.name) ?? slug,
        description: asString(parsedMarkdown.frontmatter.description),
        markdown,
        sourceType: "github",
        sourceLocator: sourceUrl,
        sourceRef: ref,
        trustLevel: deriveTrustLevel(inventory),
        compatibility: "compatible",
        fileInventory: inventory,
        metadata,
      });
    }
    if (skills.length === 0) {
      throw unprocessable(
        requestedSkillSlug
          ? `Skill ${requestedSkillSlug} was not found in the provided GitHub source.`
          : "No SKILL.md files were found in the provided GitHub source.",
      );
    }
    return { skills, warnings };
  }

  if (url.startsWith("http://") || url.startsWith("https://")) {
    const markdown = await fetchText(url);
    const parsedMarkdown = parseFrontmatterMarkdown(markdown);
    const urlObj = new URL(url);
    const fileName = path.posix.basename(urlObj.pathname);
    const slug = deriveImportedSkillSlug(parsedMarkdown.frontmatter, fileName.replace(/\.md$/i, ""));
    const skillKey = readCanonicalSkillKey(
      parsedMarkdown.frontmatter,
      isPlainRecord(parsedMarkdown.frontmatter.metadata) ? parsedMarkdown.frontmatter.metadata : null,
    );
    const metadata = {
      ...(skillKey ? { skillKey } : {}),
      sourceKind: "url",
    };
    const inventory: CompanySkillFileInventoryEntry[] = [{ path: "SKILL.md", kind: "skill" }];
    return {
      skills: [{
        key: deriveCanonicalSkillKey(companyId, {
          slug,
          sourceType: "url",
          sourceLocator: url,
          metadata,
        }),
        slug,
        name: asString(parsedMarkdown.frontmatter.name) ?? slug,
        description: asString(parsedMarkdown.frontmatter.description),
        markdown,
        sourceType: "url",
        sourceLocator: url,
        sourceRef: null,
        trustLevel: deriveTrustLevel(inventory),
        compatibility: "compatible",
        fileInventory: inventory,
        metadata,
      }],
      warnings,
    };
  }

  throw unprocessable("Unsupported skill source. Use a local path or URL.");
}

function normalizeFileInventory(row: { fileInventory: unknown }): CompanySkillFileInventoryEntry[] {
  return Array.isArray(row.fileInventory)
    ? row.fileInventory.flatMap((entry) => {
      if (!isPlainRecord(entry)) return [];
      return [{
        path: String(entry.path ?? ""),
        kind: (String(entry.kind ?? "other") as CompanySkillFileInventoryEntry["kind"]),
      }];
    })
    : [];
}

function toCompanySkill(row: CompanySkillRow): CompanySkill {
  return {
    ...row,
    description: row.description ?? null,
    sourceType: row.sourceType as CompanySkillSourceType,
    sourceLocator: row.sourceLocator ?? null,
    sourceRef: row.sourceRef ?? null,
    trustLevel: row.trustLevel as CompanySkillTrustLevel,
    compatibility: row.compatibility as CompanySkillCompatibility,
    fileInventory: normalizeFileInventory(row),
    iconUrl: row.iconUrl ?? null,
    color: row.color ?? null,
    tagline: row.tagline ?? null,
    authorName: row.authorName ?? null,
    homepageUrl: row.homepageUrl ?? null,
    categories: normalizeCategoryList(row.categories),
    sharingScope: normalizeSharingScope(row.sharingScope),
    publicShareToken: row.publicShareToken ?? null,
    forkedFromSkillId: row.forkedFromSkillId ?? null,
    forkedFromCompanyId: row.forkedFromCompanyId ?? null,
    starCount: Math.max(0, row.starCount ?? 0),
    installCount: Math.max(0, row.installCount ?? 0),
    forkCount: Math.max(0, row.forkCount ?? 0),
    currentVersionId: row.currentVersionId ?? null,
    metadata: isPlainRecord(row.metadata) ? row.metadata : null,
  };
}

type CompanySkillListDbRowInput = Omit<CompanySkillListDbRow, "fileInventory"> & {
  fileInventory?: CompanySkillListDbRow["fileInventory"];
};

function toCompanySkillListRow(row: CompanySkillListDbRowInput): CompanySkillListRow {
  return {
    ...row,
    description: row.description ?? null,
    sourceType: row.sourceType as CompanySkillSourceType,
    sourceLocator: row.sourceLocator ?? null,
    sourceRef: row.sourceRef ?? null,
    trustLevel: row.trustLevel as CompanySkillTrustLevel,
    compatibility: row.compatibility as CompanySkillCompatibility,
    fileInventory: row.fileInventory === undefined ? [] : normalizeFileInventory({ fileInventory: row.fileInventory }),
    iconUrl: row.iconUrl ?? null,
    color: row.color ?? null,
    tagline: row.tagline ?? null,
    authorName: row.authorName ?? null,
    homepageUrl: row.homepageUrl ?? null,
    categories: normalizeCategoryList(row.categories),
    sharingScope: normalizeSharingScope(row.sharingScope),
    publicShareToken: row.publicShareToken ?? null,
    forkedFromSkillId: row.forkedFromSkillId ?? null,
    forkedFromCompanyId: row.forkedFromCompanyId ?? null,
    starCount: Math.max(0, row.starCount ?? 0),
    installCount: Math.max(0, row.installCount ?? 0),
    forkCount: Math.max(0, row.forkCount ?? 0),
    currentVersionId: row.currentVersionId ?? null,
    metadata: isPlainRecord(row.metadata) ? row.metadata : null,
  };
}

function normalizeSharingScope(value: unknown): CompanySkillSharingScope {
  return value === "private" || value === "public_link" || value === "company" ? value : "company";
}

function normalizeMutableSharingScope(value: unknown): CompanySkillSharingScope | null {
  if (value === undefined || value === null) return null;
  if (value === "private" || value === "company") return value;
  if (value === "public_link") {
    throw unprocessable("Public skill sharing is not available in this version.");
  }
  throw unprocessable("Invalid skill sharing scope.");
}

function normalizeCategoryName(value: unknown) {
  if (typeof value !== "string") return null;
  const normalized = value.trim().replace(/\s+/g, " ");
  return normalized.length > 0 ? normalized : null;
}

function categoryLookupKey(value: string) {
  return value.toLocaleLowerCase();
}

function normalizeCategoryList(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  const categories: string[] = [];
  for (const value of values) {
    const category = normalizeCategoryName(value);
    if (!category) continue;
    const key = categoryLookupKey(category);
    if (seen.has(key)) continue;
    seen.add(key);
    categories.push(category);
  }
  return categories;
}

function normalizeStoreText(value: unknown, maxLength = 500) {
  const text = asString(value);
  return text ? text.slice(0, maxLength) : null;
}

function readStringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.map(asString).filter((entry): entry is string => Boolean(entry))
    : [];
}

function readSkillStoreMetadata(frontmatter: Record<string, unknown>, metadata: Record<string, unknown> | null) {
  const categories = normalizeCategoryList([
    ...readStringList(frontmatter.categories),
    ...readStringList(frontmatter.tags),
    ...readStringList(metadata?.categories),
    ...readStringList(metadata?.tags),
  ]);
  return {
    iconUrl: normalizeStoreText(frontmatter.iconUrl ?? frontmatter.icon ?? metadata?.iconUrl ?? metadata?.icon, 2000),
    color: normalizeStoreText(frontmatter.color ?? metadata?.color, 64),
    tagline: normalizeStoreText(frontmatter.tagline ?? frontmatter.summary ?? metadata?.tagline, 120),
    authorName: normalizeStoreText(frontmatter.author ?? frontmatter.authorName ?? metadata?.authorName, 200),
    homepageUrl: normalizeStoreText(frontmatter.homepage ?? frontmatter.homepageUrl ?? metadata?.homepageUrl, 2000),
    categories,
  };
}

function serializeFileInventory(
  fileInventory: CompanySkillFileInventoryEntry[],
): Array<Record<string, unknown>> {
  return fileInventory.map((entry) => ({
    path: entry.path,
    kind: entry.kind,
  }));
}

function serializeVersionFileInventory(
  fileInventory: CompanySkillVersionFileInventoryEntry[],
): CompanySkillVersionFileInventoryEntry[] {
  return fileInventory.map((entry) => ({
    path: entry.path,
    kind: entry.kind,
    content: entry.content,
    ...(entry.encoding ? { encoding: entry.encoding } : {}),
    ...(entry.executable ? { executable: true } : {}),
  }));
}

function toCompanySkillVersion(row: CompanySkillVersionRow): CompanySkillVersion {
  const { packageSnapshotId: _package, packageFileMap: _map, migrationAt: _migration, ...publicRow } = row;
  return {
    ...publicRow,
    label: row.label ?? null,
    releaseId: row.releaseId ?? null,
    releaseName: row.releaseName ?? null,
    releasedAt: row.releasedAt ?? null,
    fileInventory: Array.isArray(row.fileInventory)
      ? row.fileInventory.flatMap((entry) => {
        if (!isPlainRecord(entry)) return [];
        return [{
          path: String(entry.path ?? ""),
          kind: (String(entry.kind ?? "other") as CompanySkillFileInventoryEntry["kind"]),
          content: String(entry.content ?? ""),
          ...(entry.encoding === "base64" ? { encoding: "base64" as const } : {}),
          ...(entry.executable === true ? { executable: true } : {}),
        }];
      })
      : [],
    authorAgentId: row.authorAgentId ?? null,
    authorUserId: row.authorUserId ?? null,
  };
}

function toCompanySkillComment(row: CompanySkillCommentRow): CompanySkillComment {
  return {
    ...row,
    parentCommentId: row.parentCommentId ?? null,
    authorAgentId: row.authorAgentId ?? null,
    authorUserId: row.authorUserId ?? null,
    deletedAt: row.deletedAt ?? null,
  };
}

function toCompanySkillTestInput(row: CompanySkillTestInputRow): CompanySkillTestInput {
  return {
    ...row,
    deletedAt: row.deletedAt ?? null,
  };
}

const BUILT_IN_SKILL_TEST_RUN_TEMPLATE_ID = "built-in:default-test-template";
const BUILT_IN_SKILL_TEST_RUN_TEMPLATE_DATE = new Date("2026-01-01T00:00:00.000Z");
const BUILT_IN_SKILL_TEST_RUN_TEMPLATE_BODY = [
  "You are running a Skills Studio test for `{{skillName}}` (`{{skillKey}}`), skill version v{{skillVersion}}.",
  "",
  "Invoke and use the selected skill under test: `{{skillInvocation}}`. Use the pinned skill revision supplied by Paperclip as the source of truth, regardless of any other runtime skills.",
  "",
  "This is a test run. Do not make durable changes outside this test task. Do not mutate unrelated issues, push, publish, send external messages, or affect real work.",
  "",
  "If the skill would create documents, images, videos, files, or other assets, create test versions in an obviously test-scoped location when applicable, then post the results back to this task as issue documents, attachments, or work products.",
  "",
  "Write the final result to issue document `{{outputDocumentKey}}`, then mark this test task done.",
].join("\n");

function builtInSkillTestRunTemplate(companyId: string): CompanySkillTestRunTemplate {
  return {
    id: BUILT_IN_SKILL_TEST_RUN_TEMPLATE_ID,
    companyId,
    name: "Default test template",
    description: "Paperclip's read-only default harness instructions for Skills Studio runs.",
    body: BUILT_IN_SKILL_TEST_RUN_TEMPLATE_BODY,
    builtIn: true,
    createdByAgentId: null,
    createdByUserId: null,
    updatedByAgentId: null,
    updatedByUserId: null,
    deletedAt: null,
    createdAt: BUILT_IN_SKILL_TEST_RUN_TEMPLATE_DATE,
    updatedAt: BUILT_IN_SKILL_TEST_RUN_TEMPLATE_DATE,
  };
}

function toCompanySkillTestRunTemplate(row: CompanySkillTestRunTemplateRow): CompanySkillTestRunTemplate {
  return {
    ...row,
    description: row.description ?? null,
    builtIn: false,
    createdByAgentId: row.createdByAgentId ?? null,
    createdByUserId: row.createdByUserId ?? null,
    updatedByAgentId: row.updatedByAgentId ?? null,
    updatedByUserId: row.updatedByUserId ?? null,
    deletedAt: row.deletedAt ?? null,
  };
}

const ALLOWED_SKILL_TEST_TEMPLATE_PLACEHOLDERS = new Set([
  "skillName",
  "skillKey",
  "skillInvocation",
  "skillVersion",
  "runId",
  "issueId",
  "outputDocumentKey",
]);

function validateSkillTestTemplatePlaceholders(body: string) {
  const unknown = new Set<string>();
  const recognized = /\{\{\s*([A-Za-z][A-Za-z0-9]*)\s*\}\}/g;
  for (const match of body.matchAll(recognized)) {
    const key = match[1] ?? "";
    if (!ALLOWED_SKILL_TEST_TEMPLATE_PLACEHOLDERS.has(key)) {
      unknown.add(key);
    }
  }
  if (body.replace(recognized, "").includes("{{") || body.replace(recognized, "").includes("}}")) {
    throw unprocessable("Malformed template placeholder. Use explicit placeholders like {{skillName}}.");
  }
  if (unknown.size > 0) {
    throw unprocessable(`Unknown template placeholder${unknown.size === 1 ? "" : "s"}: ${Array.from(unknown).sort().join(", ")}`);
  }
}

function renderSkillTestTemplate(body: string, values: Record<string, string>) {
  validateSkillTestTemplatePlaceholders(body);
  return body.replace(/\{\{\s*([A-Za-z][A-Za-z0-9]*)\s*\}\}/g, (_match, rawKey: string) => values[rawKey] ?? "");
}

function buildHarnessIssueDescription(inputSnapshot: string, renderedTemplateBody: string | null) {
  const trimmedInput = inputSnapshot.trim();
  const trimmedTemplate = renderedTemplateBody?.trim() ?? "";
  return trimmedTemplate ? `${trimmedInput}\n\n---\n\n${trimmedTemplate}` : trimmedInput;
}

function normalizeTestRunStatus(value: string): CompanySkillTestRunStatus {
  return value === "running" || value === "succeeded" || value === "failed" || value === "cancelled"
    ? value
    : "queued";
}

function emptyTestRunCost() {
  return {
    costCents: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
  };
}

function toCompanySkillTestRun(
  row: CompanySkillTestRunRow,
  cost = emptyTestRunCost(),
  taskExpired = false,
): CompanySkillTestRun {
  return {
    ...row,
    inputId: row.inputId ?? null,
    agentConfigSnapshot: isPlainRecord(row.agentConfigSnapshot) ? row.agentConfigSnapshot : {},
    templateId: row.templateId ?? null,
    templateName: row.templateName ?? null,
    templateBody: row.templateBody ?? null,
    renderedTemplateBody: row.renderedTemplateBody ?? null,
    harnessIssueDescription: row.harnessIssueDescription || row.inputSnapshot,
    status: normalizeTestRunStatus(row.status),
    outputDocumentKey: row.outputDocumentKey || "output",
    outputSnapshot: row.outputSnapshot ?? "",
    error: row.error ?? null,
    deletedAt: row.deletedAt ?? null,
    supersededAt: row.supersededAt ?? null,
    harnessIssueExpiresAt: row.harnessIssueExpiresAt ?? null,
    harnessIssueDeletedAt: row.harnessIssueDeletedAt ?? null,
    cost,
    taskExpired,
  };
}

function versionInventorySnapshotEqual(
  left: CompanySkillVersionFileInventoryEntry[],
  right: CompanySkillVersionFileInventoryEntry[],
) {
  const normalize = (entries: CompanySkillVersionFileInventoryEntry[]) =>
    JSON.stringify([...entries].sort((a, b) => a.path.localeCompare(b.path)));
  return normalize(left) === normalize(right);
}

function getSkillMeta(skill: Pick<CompanySkill, "metadata">): SkillSourceMeta {
  return isPlainRecord(skill.metadata) ? skill.metadata as SkillSourceMeta : {};
}

function resolveCatalogSkillIfPresent(reference: string): CatalogSkill | null {
  const result = resolveCatalogSkillReference(reference);
  if (result.ambiguous) {
    throw conflict(`Catalog skill slug "${reference}" is ambiguous. Use an id or key.`);
  }
  return result.skill;
}

function getMissingSourceMarker(metadata: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!isPlainRecord(metadata)) return null;
  return isPlainRecord(metadata.missingSource) ? metadata.missingSource : null;
}

function buildMissingLocalSourceMarker(
  skill: Pick<CompanySkill, "sourceLocator" | "metadata">,
): SkillMissingSourceMarker {
  const existing = getMissingSourceMarker(skill.metadata);
  return {
    reason: "local_source_missing",
    sourceType: "local_path",
    sourceLocator: skill.sourceLocator ?? null,
    sourcePath: normalizeSourceLocatorDirectory(skill.sourceLocator),
    detectedAt: asString(existing?.detectedAt) ?? new Date().toISOString(),
  };
}

function withMissingSourceMarker(
  metadata: Record<string, unknown> | null,
  marker: SkillMissingSourceMarker,
) {
  return {
    ...(isPlainRecord(metadata) ? metadata : {}),
    missingSource: marker,
  };
}

function withoutMissingSourceMarker(metadata: Record<string, unknown> | null) {
  if (!isPlainRecord(metadata) || !isPlainRecord(metadata.missingSource)) return metadata;
  const next = { ...metadata };
  delete next.missingSource;
  return next;
}

function resolveSkillReference(
  skills: SkillReferenceTarget[],
  reference: string,
): { skill: SkillReferenceTarget | null; ambiguous: boolean } {
  const trimmed = reference.trim();
  if (!trimmed) {
    return { skill: null, ambiguous: false };
  }

  const byId = skills.find((skill) => skill.id === trimmed);
  if (byId) {
    return { skill: byId, ambiguous: false };
  }

  const normalizedKey = normalizeSkillKey(trimmed);
  if (normalizedKey) {
    const byKey = skills.find((skill) => skill.key === normalizedKey);
    if (byKey) {
      return { skill: byKey, ambiguous: false };
    }
  }

  const normalizedSlug = normalizeSkillSlug(trimmed);
  if (!normalizedSlug) {
    return { skill: null, ambiguous: false };
  }

  const bySlug = skills.filter((skill) => skill.slug === normalizedSlug);
  if (bySlug.length === 1) {
    return { skill: bySlug[0] ?? null, ambiguous: false };
  }
  if (bySlug.length > 1) {
    return { skill: null, ambiguous: true };
  }

  return { skill: null, ambiguous: false };
}

function resolveRequestedSkillKeysOrThrow(
  skills: CompanySkill[],
  requestedReferences: string[],
) {
  const missing = new Set<string>();
  const ambiguous = new Set<string>();
  const resolved = new Set<string>();

  for (const reference of requestedReferences) {
    const trimmed = reference.trim();
    if (!trimmed) continue;

    const match = resolveSkillReference(skills, trimmed);
    if (match.skill) {
      resolved.add(match.skill.key);
      continue;
    }

    if (match.ambiguous) {
      ambiguous.add(trimmed);
      continue;
    }

    missing.add(trimmed);
  }

  if (ambiguous.size > 0 || missing.size > 0) {
    const problems: string[] = [];
    if (ambiguous.size > 0) {
      problems.push(`ambiguous references: ${Array.from(ambiguous).sort().join(", ")}`);
    }
    if (missing.size > 0) {
      problems.push(`unknown references: ${Array.from(missing).sort().join(", ")}`);
    }
    throw unprocessable(`Invalid company skill selection (${problems.join("; ")}).`);
  }

  return Array.from(resolved);
}

function normalizeRequestedDesiredSkillSelection(value: string | AgentDesiredSkillEntry): PaperclipDesiredSkillEntry {
  if (typeof value === "string") {
    return { key: value.trim(), versionId: null };
  }
  return {
    key: value.key.trim(),
    versionId: value.versionId ?? null,
  };
}

async function assertVersionMatchesSkill(
  db: Db,
  companyId: string,
  skillId: string,
  versionId: string | null,
) {
  if (!versionId) return;
  const row = await db
    .select({ id: companySkillVersions.id })
    .from(companySkillVersions)
    .where(and(
      eq(companySkillVersions.companyId, companyId),
      eq(companySkillVersions.companySkillId, skillId),
      eq(companySkillVersions.id, versionId),
    ))
    .then((rows) => rows[0] ?? null);
  if (!row) {
    throw unprocessable("Selected skill version does not belong to the requested company skill.", {
      versionId,
      skillId,
    });
  }
}

export interface ResolvedRequestedSkillEntries {
  /** References that resolved to a company-library skill. */
  resolved: PaperclipDesiredSkillEntry[];
  /**
   * References that could not be resolved to a company-library skill, returned
   * in first-seen order. Only populated when `tolerateUnknownReferences` is set;
   * otherwise unknown references throw. Callers preserve these so stale desired
   * keys stay visible (and removable) instead of silently 422-ing a whole save.
   */
  unresolved: string[];
}

async function resolveRequestedSkillEntriesOrThrow(
  db: Db,
  companyId: string,
  skills: CompanySkill[],
  requestedSelections: Array<string | AgentDesiredSkillEntry>,
  options: { tolerateUnknownReferences?: boolean } = {},
): Promise<ResolvedRequestedSkillEntries> {
  const missing = new Set<string>();
  const ambiguous = new Set<string>();
  const resolved = new Map<string, PaperclipDesiredSkillEntry>();
  const unresolved: string[] = [];
  const seenUnresolved = new Set<string>();

  for (const rawSelection of requestedSelections) {
    const selection = normalizeRequestedDesiredSkillSelection(rawSelection);
    if (!selection.key) continue;

    const match = resolveSkillReference(skills, selection.key);
    if (match.skill) {
      const skill = skills.find((candidate) => candidate.id === match.skill?.id);
      if (!skill) {
        missing.add(selection.key);
        continue;
      }
      const selectedVersionId = selection.versionId ?? null;
      await assertVersionMatchesSkill(db, companyId, skill.id, selectedVersionId);
      if (!resolved.has(skill.key)) {
        resolved.set(skill.key, { key: skill.key, versionId: selectedVersionId });
      }
      continue;
    }

    if (match.ambiguous) {
      ambiguous.add(selection.key);
      continue;
    }

    // Unknown / stale reference (no longer in the company library).
    if (options.tolerateUnknownReferences) {
      if (!seenUnresolved.has(selection.key)) {
        seenUnresolved.add(selection.key);
        unresolved.push(selection.key);
      }
      continue;
    }
    missing.add(selection.key);
  }

  // Ambiguous references are always a hard error — they signal a genuine
  // conflict the caller must disambiguate. Unknown references are only fatal
  // when the caller has not opted into tolerating (and preserving) stale keys.
  if (ambiguous.size > 0 || missing.size > 0) {
    const problems: string[] = [];
    if (ambiguous.size > 0) {
      problems.push(`ambiguous references: ${Array.from(ambiguous).sort().join(", ")}`);
    }
    if (missing.size > 0) {
      problems.push(`unknown references: ${Array.from(missing).sort().join(", ")}`);
    }
    throw unprocessable(`Invalid company skill selection (${problems.join("; ")}).`);
  }

  return { resolved: Array.from(resolved.values()), unresolved };
}

function resolveDesiredSkillKeys(
  skills: SkillReferenceTarget[],
  config: Record<string, unknown>,
) {
  const preference = readPaperclipSkillSyncPreference(config);
  return Array.from(new Set(
    preference.desiredSkills
      .map((reference) => resolveSkillReference(skills, reference).skill?.key ?? normalizeSkillKey(reference))
      .filter((value): value is string => Boolean(value)),
  ));
}

function resolveDesiredSkillEntries(
  skills: SkillReferenceTarget[],
  config: Record<string, unknown>,
) {
  const preference = readPaperclipSkillSyncPreference(config);
  const out = new Map<string, PaperclipDesiredSkillEntry>();
  for (const entry of preference.desiredSkillEntries) {
    const key = resolveSkillReference(skills, entry.key).skill?.key ?? normalizeSkillKey(entry.key);
    if (!key || out.has(key)) continue;
    out.set(key, { key, versionId: entry.versionId ?? null });
  }
  return Array.from(out.values());
}

function normalizeSkillDirectory(skill: SkillSourceInfoTarget) {
  if ((skill.sourceType !== "local_path" && skill.sourceType !== "catalog") || !skill.sourceLocator) return null;
  const resolved = path.resolve(skill.sourceLocator);
  if (path.basename(resolved).toLowerCase() === "skill.md") {
    return path.dirname(resolved);
  }
  return resolved;
}

function normalizeSourceLocatorDirectory(sourceLocator: string | null) {
  if (!sourceLocator) return null;
  const resolved = path.resolve(sourceLocator);
  return path.basename(resolved).toLowerCase() === "skill.md" ? path.dirname(resolved) : resolved;
}

async function resolveExistingSkillDirectory(skillDir: string | null) {
  if (!skillDir) return null;
  const dirStat = await statPath(skillDir);
  const skillFileStat = await statPath(path.join(skillDir, "SKILL.md"));
  return dirStat?.isDirectory() && skillFileStat?.isFile() ? skillDir : null;
}

export function remoteSourceUnavailable(skill: { metadata: Record<string, unknown> | null }) {
  return getMissingSourceMarker(skill.metadata)?.reason === REMOTE_SKILL_SOURCE_UNAVAILABLE;
}

function buildMissingRuntimeSourceDetail(skill: Pick<CompanySkill, "name" | "sourceLocator" | "metadata">) {
  const marker = getMissingSourceMarker(skill.metadata);
  if (remoteSourceUnavailable(skill)) {
    return `Company skill "${skill.name}" is in the library, but its files could not be recovered when Paperclip moved this company to new storage. Reinstall it to use it again.`;
  }
  const sourcePath = asString(marker?.sourcePath) ?? normalizeSourceLocatorDirectory(skill.sourceLocator);
  if (sourcePath) {
    return `Company skill "${skill.name}" is in the library, but Paperclip cannot find its local source at ${sourcePath}.`;
  }
  return `Company skill "${skill.name}" is in the library, but Paperclip cannot find a valid local runtime source for it.`;
}

export async function findMissingLocalSkillIds(
  skills: Array<Pick<CompanySkill, "id" | "sourceType" | "sourceLocator">>,
) {
  const missingIds: string[] = [];

  for (const skill of skills) {
    if (skill.sourceType !== "local_path") continue;
    const skillDir = normalizeSourceLocatorDirectory(skill.sourceLocator);
    if (!skillDir) {
      missingIds.push(skill.id);
      continue;
    }

    const skillDirStat = await statPath(skillDir);
    const skillFileStat = await statPath(path.join(skillDir, "SKILL.md"));
    if (!skillDirStat?.isDirectory() || !skillFileStat?.isFile()) {
      missingIds.push(skill.id);
    }
  }

  return missingIds;
}

function managedProjectRoots(companyId: string, directory: string): string[] {
  const base = path.dirname(path.dirname(resolveManagedProjectWorkspaceDir({ companyId, projectId: "project" })));
  const parts = path.relative(base, directory).split(path.sep);
  return parts[0] !== ".." && !path.isAbsolute(parts[0]!) && parts.length >= 2 ? [path.join(base, parts[0]!, parts[1]!)] : [];
}

function resolveManagedSkillsRoot(companyId: string) {
  return path.resolve(resolvePaperclipInstanceRoot(), "skills", companyId);
}

/**
 * A rename target must be a true Paperclip-managed local skill: a `local_path`
 * skill whose `managed_local` source directory lives directly under the
 * company managed-skills root (e.g. `<managedRoot>/<slug>`). This deliberately
 * excludes catalog (`__catalog__/...`), runtime (`__runtime__/...`) and other
 * reserved subtrees, project-scanned skills, unmanaged `local_path` skills, and
 * all remote source types, which keep their own identity/update semantics.
 */
function isPaperclipManagedRenameTarget(skill: CompanySkill): boolean {
  if (skill.sourceType !== "local_path") return false;
  if (getSkillMeta(skill).sourceKind !== "managed_local") return false;
  const skillDir = normalizeSkillDirectory(skill);
  if (!skillDir) return false;
  const managedRoot = resolveManagedSkillsRoot(skill.companyId);
  const relative = path.relative(managedRoot, skillDir);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return false;
  const segments = relative.split(path.sep);
  // Managed skills are a direct child of the root; reject reserved `__*` dirs.
  return segments.length === 1 && !segments[0]!.startsWith("__");
}

async function collectSkillFileBytes(folder: SkillFolder): Promise<{
  files: Array<{ path: string; bytes: Buffer; sizeBytes: number; kind: CompanySkillFileInventoryEntry["kind"] }>;
  findings: CompanySkillAuditFinding[];
}> {
  const files: Array<{ path: string; bytes: Buffer; sizeBytes: number; kind: CompanySkillFileInventoryEntry["kind"] }> = [];
  const findings: CompanySkillAuditFinding[] = [];
  if (await isSkillPathOutside(folder)) {
    findings.push({ code: "symlink", severity: "error", message: "The skill folder points outside the project.", path: null });
    return { files, findings };
  }

  async function visit(current: string) {
    const entries = await listSkillFolderEntries(folder, current).catch(() => []);
    for (const { name, kind } of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      const relativePath = current ? `${current}/${name}` : name;
      if (kind === "link") {
        findings.push({
          code: "symlink",
          severity: "error",
          message: "Skill files must not be symlinks.",
          path: relativePath,
        });
        continue;
      }
      if (kind === "folder") {
        await visit(relativePath);
        continue;
      }
      if (kind !== "file") continue;
      const { bytes } = await readSkillFolderFile(folder, relativePath);
      files.push({
        path: relativePath,
        bytes,
        sizeBytes: bytes.length,
        kind: classifyInventoryKind(relativePath),
      });
    }
  }

  await visit("");
  files.sort((left, right) => {
    if (left.path === "SKILL.md") return -1;
    if (right.path === "SKILL.md") return 1;
    return left.path.localeCompare(right.path);
  });
  return { files, findings };
}

function contentLooksBinary(bytes: Buffer) {
  if (bytes.includes(0)) return true;
  const text = bytes.toString("utf8");
  return text.includes("\uFFFD");
}

function extractMarkdownLinks(markdown: string) {
  const links: string[] = [];
  const regex = /\[[^\]]+\]\(([^)]+)\)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(markdown)) !== null) {
    const link = match[1]?.trim();
    if (link) links.push(link);
  }
  return links;
}

function pushFinding(
  findings: CompanySkillAuditFinding[],
  code: string,
  severity: CompanySkillAuditFinding["severity"],
  message: string,
  filePath: string | null,
) {
  findings.push({ code, severity, message, path: filePath });
}

async function auditInstalledSkillBytes(
  skill: CompanySkill, requireEntrypoint = true, folder?: SkillFolder | null,
): Promise<CompanySkillAuditResult> {
  const skillDir = normalizeSkillDirectory(skill);
  const scannedAt = new Date().toISOString();
  const originHash = asString(getSkillMeta(skill).originHash);
  if (!skillDir) {
    return {
      skillId: skill.id,
      installedHash: null,
      originHash,
      verdict: "fail",
      codes: ["origin_unavailable"],
      findings: [{
        code: "origin_unavailable",
        severity: "error",
        message: "Skill files are not available on disk for audit.",
        path: null,
      }],
      scannedAt,
      scanVersion: SKILL_AUDIT_SCAN_VERSION,
    };
  }

  const { files, findings } = await collectSkillFileBytes(folder ?? { directory: skillDir, project: null });
  const actualPaths = files.map((file) => file.path).sort((left, right) => left.localeCompare(right));
  const expectedPaths = skill.fileInventory.map((entry) => normalizePortablePath(entry.path)).sort((left, right) => left.localeCompare(right));
  const installedHash = buildInventoryContentHash(files.map((file) => ({
    path: file.path,
    sha256: sha256Buffer(file.bytes),
  })));

  if (requireEntrypoint && !actualPaths.includes("SKILL.md")) {
    pushFinding(findings, "missing_skill_md", "error", "Skill inventory does not contain SKILL.md.", "SKILL.md");
  }

  const actualSet = new Set(actualPaths);
  const expectedSet = new Set(expectedPaths);
  for (const expected of expectedPaths) {
    if (!actualSet.has(expected)) {
      if (expected === "SKILL.md") continue;
      pushFinding(findings, "inventory_mismatch", "error", "Expected inventory file is missing on disk.", expected);
    }
  }
  for (const actual of actualPaths) {
    if (!expectedSet.has(actual)) {
      pushFinding(findings, "inventory_mismatch", "error", "Installed file is not present in recorded inventory.", actual);
    }
  }

  const fileMap = new Map(files.map((file) => [file.path, file]));
  const skillFile = fileMap.get("SKILL.md");
  if (requireEntrypoint && skillFile) {
    const markdown = skillFile.bytes.toString("utf8");
    const parsed = parseFrontmatterMarkdown(markdown);
    if (!markdown.startsWith("---\n") || !asString(parsed.frontmatter.name)) {
      pushFinding(findings, "invalid_frontmatter", "error", "SKILL.md must contain valid frontmatter with a name.", "SKILL.md");
    }
  }

  const remoteExecPattern = /\b(?:curl|wget)\b[\s\S]{0,160}\|\s*(?:sh|bash)|\b(?:bash|sh)\s+-c\b|\beval(?:\s*\(|[ \t]+["'$`])|\bpython\s+-c\b|\bnode\s+-e\b/i;
  const shellEvalPattern = /(?:^|[;&|(){}!\n]|\b(?:if|then|else|elif|while|until|do|time)\b)[ \t]*(?:(?:command|builtin)[ \t]+)*["']?eval["']?(?:\s|;|$)/i;
  const secretExfilPattern = /\b(?:cat|printenv|env|grep)\b[\s\S]{0,160}(?:\.aws\/credentials|\.ssh\/|\.npmrc|id_rsa|OPENAI_API_KEY|ANTHROPIC_API_KEY|API_KEY|TOKEN|SECRET)[\s\S]{0,160}\b(?:curl|wget|nc|netcat|scp)\b/i;
  const networkPattern = /\b(?:curl|wget|fetch|httpie|nc|netcat|scp|ssh)\b|https?:\/\//i;
  const secretReferencePattern = /\b(?:process\.env|printenv|\$[A-Z][A-Z0-9_]{2,}|API_KEY|TOKEN|SECRET|PASSWORD|\.env)\b/i;

  for (const file of files) {
    if (file.sizeBytes > MAX_CATALOG_FILE_BYTES) {
      pushFinding(findings, "oversized_file", "error", `Skill file exceeds ${MAX_CATALOG_FILE_BYTES} bytes.`, file.path);
    }
    if (file.kind !== "asset" && contentLooksBinary(file.bytes)) {
      pushFinding(findings, "non_text_file", "error", "Non-asset skill files must be UTF-8 text.", file.path);
      continue;
    }
    if (file.kind === "asset" || file.kind === "script" || file.kind === "other") {
      pushFinding(findings, `${file.kind}_trust`, "warning", `Skill includes a ${file.kind} file.`, file.path);
    }
    // Text assets still require content checks; a directory or extension must
    // not hide remote execution or secret exfiltration instructions.
    if (file.kind === "asset" && contentLooksBinary(file.bytes)) continue;

    const text = file.bytes.toString("utf8");
    if (remoteExecPattern.test(text) || (file.kind === "script" && shellEvalPattern.test(text))) {
      pushFinding(findings, "remote_fetch_exec", "error", "Remote-fetch or dynamic execution pattern is not allowed.", file.path);
    }
    if (secretExfilPattern.test(text)) {
      pushFinding(findings, "secret_exfiltration", "error", "Secret exfiltration pattern is not allowed.", file.path);
    }
    if (networkPattern.test(text)) {
      pushFinding(findings, "network_reference", "warning", "Skill content references network-capable commands or URLs.", file.path);
    }
    if (secretReferencePattern.test(text)) {
      pushFinding(findings, "secret_reference", "warning", "Skill content references environment variables or secret-like values.", file.path);
    }
    if (isMarkdownPath(file.path)) {
      for (const link of extractMarkdownLinks(text)) {
        if (/^(?:https?:|mailto:|#)/i.test(link)) continue;
        const linkTarget = normalizePortablePath(path.posix.join(path.posix.dirname(file.path), link.split("#")[0] ?? ""));
        if (linkTarget && !actualSet.has(linkTarget)) {
          pushFinding(findings, "broken_internal_link", "warning", `Markdown link target is missing: ${link}`, file.path);
        }
      }
    }
  }

  if (originHash && installedHash !== originHash) {
    pushFinding(findings, "local_modifications", "warning", "Installed catalog bytes differ from the pinned origin hash.", null);
  }

  findings.sort((left, right) => `${left.severity}:${left.code}:${left.path ?? ""}`.localeCompare(`${right.severity}:${right.code}:${right.path ?? ""}`));
  const verdict: CompanySkillAuditVerdict = findings.some((finding) => finding.severity === "error")
    ? "fail"
    : findings.length > 0 ? "warning" : "pass";
  return {
    skillId: skill.id,
    installedHash,
    originHash,
    verdict,
    codes: Array.from(new Set(findings.map((finding) => finding.code))).sort(),
    findings,
    scannedAt,
    scanVersion: SKILL_AUDIT_SCAN_VERSION,
  };
}

/** Audit downloaded packages before they become installed company content. */
export async function auditSkillSnapshot(files: CompanySkillVersionFileInventoryEntry[], requireEntrypoint = true) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-skill-audit-"));
  try {
    for (const file of files) {
      const target = path.join(root, assertSkillSnapshotPath(file.path));
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, skillFileBytes(file), { mode: 0o600 });
    }
    const result = await auditInstalledSkillBytes({ sourceType: "local_path", sourceLocator: root,
      fileInventory: files, metadata: null } as unknown as CompanySkill, requireEntrypoint);
    return result.findings;
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}

function inferLanguageFromPath(filePath: string) {
  const fileName = path.posix.basename(filePath).toLowerCase();
  if (fileName === "skill.md" || fileName.endsWith(".md")) return "markdown";
  if (fileName.endsWith(".ts")) return "typescript";
  if (fileName.endsWith(".tsx")) return "tsx";
  if (fileName.endsWith(".js")) return "javascript";
  if (fileName.endsWith(".jsx")) return "jsx";
  if (fileName.endsWith(".json")) return "json";
  if (fileName.endsWith(".yml") || fileName.endsWith(".yaml")) return "yaml";
  if (fileName.endsWith(".sh")) return "bash";
  if (fileName.endsWith(".py")) return "python";
  if (fileName.endsWith(".html")) return "html";
  if (fileName.endsWith(".css")) return "css";
  return null;
}

function isMarkdownPath(filePath: string) {
  const fileName = path.posix.basename(filePath).toLowerCase();
  return fileName === "skill.md" || fileName.endsWith(".md");
}

function deriveSkillSourceInfo(skill: SkillSourceInfoTarget): {
  editable: boolean;
  editableReason: string | null;
  sourceLabel: string | null;
  sourceBadge: CompanySkillSourceBadge;
  sourcePath: string | null;
} {
  const metadata = getSkillMeta(skill);
  if (skill.sourceType === "managed") return {
    editable: true, editableReason: null, sourceLabel: "Paperclip", sourceBadge: "paperclip", sourcePath: null,
  };
  const localSkillDir = normalizeSkillDirectory(skill);
  if (metadata.sourceKind === "paperclip_bundled") {
    return {
      editable: false,
      editableReason: "Bundled Paperclip skills are read-only.",
      sourceLabel: "Paperclip bundled",
      sourceBadge: "paperclip",
      sourcePath: null,
    };
  }

  if (skill.sourceType === "skills_sh") {
    const owner = asString(metadata.owner) ?? null;
    const repo = asString(metadata.repo) ?? null;
    return {
      editable: false,
      editableReason: "Skills.sh-managed skills are read-only.",
      sourceLabel: skill.sourceLocator ?? (owner && repo ? `${owner}/${repo}` : null),
      sourceBadge: "skills_sh",
      sourcePath: null,
    };
  }

  if (skill.sourceType === "github") {
    const owner = asString(metadata.owner) ?? null;
    const repo = asString(metadata.repo) ?? null;
    return {
      editable: false,
      editableReason: "Remote GitHub skills are read-only. Fork or import locally to edit them.",
      sourceLabel: owner && repo ? `${owner}/${repo}` : skill.sourceLocator,
      sourceBadge: "github",
      sourcePath: null,
    };
  }

  if (skill.sourceType === "url") {
    return {
      editable: false,
      editableReason: "URL-based skills are read-only. Save them locally to edit them.",
      sourceLabel: skill.sourceLocator,
      sourceBadge: "url",
      sourcePath: null,
    };
  }

  if (skill.sourceType === "local_path") {
    const managedRoot = resolveManagedSkillsRoot(skill.companyId);
    const projectName = asString(metadata.projectName);
    const workspaceName = asString(metadata.workspaceName);
    const isProjectScan = metadata.sourceKind === "project_scan";
    if (localSkillDir && localSkillDir.startsWith(managedRoot)) {
      return {
        editable: true,
        editableReason: null,
        sourceLabel: "Paperclip workspace",
        sourceBadge: "paperclip",
        sourcePath: managedRoot,
      };
    }

    return {
      editable: true,
      editableReason: null,
      sourceLabel: isProjectScan
        ? [projectName, workspaceName].filter((value): value is string => Boolean(value)).join(" / ")
          || skill.sourceLocator
        : skill.sourceLocator,
      sourceBadge: "local",
      sourcePath: null,
    };
  }

  return {
    editable: false,
    editableReason: "This skill source is read-only.",
    sourceLabel: skill.sourceLocator,
    sourceBadge: "catalog",
    sourcePath: null,
  };
}

function enrichSkill(
  skill: CompanySkill,
  attachedAgentCount: number,
  usedByAgents: CompanySkillUsageAgent[] = [],
  currentVersion: CompanySkillVersionSummary | null = null,
  starredByCurrentActor = false,
  existingForks: CompanySkillForkSummary[] = [],
) {
  const source = deriveSkillSourceInfo(skill);
  return {
    ...skill,
    attachedAgentCount,
    usedByAgents,
    existingForks,
    currentVersion,
    starredByCurrentActor,
    ...source,
  };
}

function summarizeOriginalSkill(skill: CompanySkill): CompanySkillOriginalSummary {
  return {
    id: skill.id,
    name: skill.name,
    slug: skill.slug,
    sourceType: skill.sourceType,
    sourceLocator: skill.sourceLocator,
    sourceRef: skill.sourceRef,
  };
}

function forkCreatedByActor(skill: CompanySkill, actor?: SkillActor | null) {
  const metadata = getSkillMeta(skill);
  if (actor?.type === "agent" && actor.agentId) {
    return asString(metadata.forkedByAgentId) === actor.agentId;
  }
  if (actor?.type === "user" && actor.userId) {
    return asString(metadata.forkedByUserId) === actor.userId;
  }
  return false;
}

function summarizeForkSkill(
  skill: CompanySkill,
  actor: SkillActor | null | undefined,
  versionCount: number,
): CompanySkillForkSummary {
  const metadata = getSkillMeta(skill);
  return {
    ...summarizeOriginalSkill(skill),
    key: skill.key,
    forkedFromSkillId: skill.forkedFromSkillId,
    forkedFromCompanyId: skill.forkedFromCompanyId,
    currentVersionId: skill.currentVersionId,
    createdByCurrentActor: forkCreatedByActor(skill, actor),
    diverged: versionCount > 1 || Boolean(asString(metadata.userModifiedAt)),
    createdAt: skill.createdAt,
    updatedAt: skill.updatedAt,
  };
}

function toCompanySkillListItem(skill: CompanySkillListRow, attachedAgentCount: number): CompanySkillListItem {
  const source = deriveSkillSourceInfo(skill);
  const metadata = getSkillMeta(skill);
  const catalogKind = skill.sourceType === "catalog" && (metadata.catalogKind === "bundled" || metadata.catalogKind === "optional")
    ? metadata.catalogKind
    : null;
  const originHash = skill.sourceType === "catalog" ? asString(metadata.originHash) : null;
  const packageName = skill.sourceType === "catalog" ? asString(metadata.packageName) : null;
  const packageVersion = skill.sourceType === "catalog" ? asString(metadata.packageVersion) : null;
  return {
    id: skill.id,
    companyId: skill.companyId,
    folderId: skill.folderId,
    folderPath: skill.folderPath ?? null,
    key: skill.key,
    slug: skill.slug,
    name: skill.name,
    description: skill.description,
    sourceType: skill.sourceType,
    sourceLocator: skill.sourceLocator,
    sourceRef: skill.sourceRef,
    trustLevel: skill.trustLevel,
    compatibility: skill.compatibility,
    fileInventory: skill.fileInventory,
    iconUrl: skill.iconUrl,
    color: skill.color,
    tagline: skill.tagline,
    authorName: skill.authorName,
    homepageUrl: skill.homepageUrl,
    categories: skill.categories,
    sharingScope: skill.sharingScope,
    publicShareToken: skill.publicShareToken,
    forkedFromSkillId: skill.forkedFromSkillId,
    forkedFromCompanyId: skill.forkedFromCompanyId,
    starCount: skill.starCount,
    installCount: skill.installCount,
    forkCount: skill.forkCount,
    currentVersionId: skill.currentVersionId,
    createdAt: skill.createdAt,
    updatedAt: skill.updatedAt,
    attachedAgentCount,
    editable: source.editable,
    editableReason: source.editableReason,
    sourceLabel: source.sourceLabel,
    sourceBadge: source.sourceBadge,
    sourcePath: source.sourcePath,
    catalogKind,
    originHash,
    packageName,
    packageVersion,
  };
}

async function listLastEditorsBySkillId(
  db: Db,
  companyId: string,
  skillIds?: string[],
): Promise<Map<string, CompanySkillLastEditor | null>> {
  if (skillIds && skillIds.length === 0) return new Map();
  const rows = await db
    .selectDistinctOn([companySkillVersions.companySkillId], {
      companySkillId: companySkillVersions.companySkillId,
      authorAgentId: companySkillVersions.authorAgentId,
      authorUserId: companySkillVersions.authorUserId,
      userName: authUsers.name,
      userImage: authUsers.image,
      agentName: agentsTable.name,
    })
    .from(companySkillVersions)
    .leftJoin(authUsers, eq(authUsers.id, companySkillVersions.authorUserId))
    .leftJoin(
      agentsTable,
      and(
        eq(agentsTable.companyId, companyId),
        eq(agentsTable.id, companySkillVersions.authorAgentId),
      ),
    )
    .where(and(
      eq(companySkillVersions.companyId, companyId),
      skillIds ? inArray(companySkillVersions.companySkillId, skillIds) : undefined,
    ))
    .orderBy(
      companySkillVersions.companySkillId,
      desc(companySkillVersions.createdAt),
      desc(companySkillVersions.revisionNumber),
      desc(companySkillVersions.id),
    );

  const editors = new Map<string, CompanySkillLastEditor | null>();
  for (const row of rows) {
    if (row.authorUserId) {
      editors.set(row.companySkillId, {
        kind: "user",
        id: row.authorUserId,
        name: row.userName ?? null,
        imageUrl: row.userImage ?? null,
      });
      continue;
    }
    if (row.authorAgentId) {
      editors.set(row.companySkillId, {
        kind: "agent",
        id: row.authorAgentId,
        name: row.agentName ?? null,
        imageUrl: null,
      });
      continue;
    }
    editors.set(row.companySkillId, null);
  }
  return editors;
}

export function companySkillService(db: Db, options: { actor?: AuthorizationActor; packageDb?: Db } = {}) {
  const packageDb = options.packageDb ?? db;
  const managedContent = managedSkillContent(db, packageDb);
  const executionContent = skillExecutionContent(db, options);
  const packages = skillPackageStore(packageDb);
  const packageRuntime = skillPackageRuntime(packageDb);
  // Admin reads keep SQL on the caller's transaction, which may own the pool's only slot.
  const packageReader = db === packageDb ? packages : skillPackageStore(db, undefined, packageDb);
  const visibility = (database: DbOrTransaction = db) => skillAccessService(database as Db, options.actor);
  const folderSvc = folderService(db);
  const agents = agentService(db);
  const projects = projectService(db);

  async function listProjectRoots(companyId: string, database: DbOrTransaction): Promise<string[]> {
    const rows = await database.select({ cwd: projectWorkspaces.cwd }).from(projectWorkspaces).where(eq(projectWorkspaces.companyId, companyId));
    return rows.flatMap(({ cwd }) => cwd?.trim() ? [cwd] : []);
  }

  function projectRootsOnce(companyId: string, database: DbOrTransaction): () => Promise<string[]> {
    let roots: Promise<string[]> | undefined;
    return () => roots ??= listProjectRoots(companyId, database);
  }

  async function localSkillFolder(companyId: string, directory: string, roots: () => Promise<string[]>, mustBeKnown = false): Promise<SkillFolder> {
    if (await isInManagedSkills(companyId, directory)) return { directory, project: null };
    return skillFolderInProject(directory, await projectRootsFor(companyId, directory, roots), { links: "inside", mustBeKnown });
  }

  async function isInManagedSkills(companyId: string, directory: string): Promise<boolean> {
    const managedRoot = resolveManagedSkillsRoot(companyId);
    const real = await fs.realpath(directory).catch(() => null);
    return real ? pathIsContained(await fs.realpath(managedRoot).catch(() => managedRoot), real) : pathIsContained(managedRoot, directory);
  }

  async function projectRootsFor(companyId: string, directory: string, roots: () => Promise<string[]>): Promise<string[]> {
    const real = await fs.realpath(directory).catch(() => directory);
    return [...await roots(), ...managedProjectRoots(companyId, directory), ...managedProjectRoots(companyId, real)];
  }

  async function localImportPath(companyId: string, source: string): Promise<string> {
    const written = path.resolve(source);
    const isKnown = pathIsContained(resolveManagedSkillsRoot(companyId), written) && await isInManagedSkills(companyId, written)
      || await isWrittenInProject(written, await projectRootsFor(companyId, written, projectRootsOnce(companyId, db)));
    return isKnown ? written : fs.realpath(written);
  }

  async function skillFolder(
    skill: Pick<CompanySkill, "companyId" | "key" | "sourceType" | "sourceLocator" | "metadata">,
    roots: () => Promise<string[]>,
  ): Promise<SkillFolder | null> {
    const directory = normalizeSkillDirectory(skill as SkillSourceInfoTarget);
    if (!directory) return null;
    const sourceKind = asString(skill.metadata?.sourceKind);
    if (skill.sourceType !== "local_path" || sourceKind === "managed_local" || sourceKind === "paperclip_bundled") return { directory, project: null };
    const workspaceCwd = sourceKind === "project_scan" ? asString(skill.metadata?.workspaceCwd) : null;
    if (sourceKind === "project_scan") return skillFolderInProject(directory, [...await roots(), ...(workspaceCwd ? [workspaceCwd] : [])],
      { links: "none", mustBeKnown: true });
    return localSkillFolder(skill.companyId, directory, roots);
  }

  async function keepRealDirectory(skill: Pick<CompanySkill, "id" | "companyId" | "sourceLocator">, folder: SkillFolder, database: DbOrTransaction): Promise<void> {
    if (!folder.realDirectory || !skill.sourceLocator) return;
    await database.update(companySkills).set({ sourceLocator: folder.realDirectory })
      .where(and(eq(companySkills.companyId, skill.companyId), eq(companySkills.id, skill.id), eq(companySkills.sourceLocator, skill.sourceLocator)));
  }

  async function assertLocalImportSourceAllowed(companyId: string, source: string) {
    const sourceRealPath = await fs.realpath(path.resolve(source)).catch(() => null);
    if (!sourceRealPath) {
      throw unprocessable("Local skill source is not available", {
        code: "skill_source_validation_failed",
      });
    }
    await assertLocalImportOutsideSkillPackageCache(sourceRealPath, resolveManagedSkillsRoot(companyId));
    const projectRows = await projects.list(companyId);
    const configuredRoots = [
      resolveManagedSkillsRoot(companyId),
      ...projectRows.flatMap((project) => project.workspaces.map((workspace) => workspace.cwd)),
      // Include server-derived managed-checkout dirs for projects with no registered workspace cwd.
      // Uses managedFolder (not effectiveLocalFolder) to stay server-controlled; user-registered
      // localFolder paths are already covered by workspaces[].cwd above.
      ...projectRows.map((project) => project.codebase.managedFolder),
    ].filter((root): root is string => typeof root === "string" && root.trim().length > 0);
    const approvedRoots = (await Promise.all(
      configuredRoots.map((root) => fs.realpath(path.resolve(root)).catch(() => null)),
    )).filter((root): root is string => Boolean(root));
    const allowed = approvedRoots.some(
      (root) => sourceRealPath === root || sourceRealPath.startsWith(`${root}${path.sep}`),
    );
    if (!allowed) {
      throw forbidden("Local skill source is outside approved company workspace roots", {
        code: "skill_workspace_boundary_denied",
        remediation: "Import from a configured Paperclip workspace or the company managed-skill directory.",
      });
    }
    // A filesystem import cannot discard the provenance of installed private
    // snapshots or their materialized copies, even for an authorized reader.
    const restricted = await db.select({ id: companySkills.id, key: companySkills.key, slug: companySkills.slug,
      sourceType: companySkills.sourceType, sourceLocator: companySkills.sourceLocator }).from(companySkills).where(and(
      eq(companySkills.companyId, companyId), isNotNull(companySkills.accessSourceId)));
    for (const skill of restricted) {
      const localRoot = skill.sourceType === "local_path" || skill.sourceType === "catalog" ? normalizeSourceLocatorDirectory(skill.sourceLocator) : null;
      const protectedRoots = [path.join(resolveManagedSkillsRoot(companyId), "__versions__", skill.id),
        resolveRuntimeSkillMaterializedPath(companyId, skill), localRoot].filter((root): root is string => Boolean(root));
      for (const root of protectedRoots) {
        const canonical = await fs.realpath(root).catch(() => null);
        if (canonical && (sourceRealPath === canonical || sourceRealPath.startsWith(`${canonical}${path.sep}`)
          || canonical.startsWith(`${sourceRealPath}${path.sep}`))) {
          await visibility().assertSkill(companyId, skill.id);
          throw unprocessable("Project-derived skill files cannot be imported as a company-wide local source. Fork the installed skill to retain project access.",
            { code: "skill_project_provenance_required" });
        }
      }
    }
  }

  async function readBundledSkillTemplates(): Promise<ImportedSkill[]> {
    const cacheKey = process.cwd();
    const cached = bundledSkillTemplatesCache.get(cacheKey);
    if (cached) return cached;
    const inFlight = bundledSkillTemplatesInFlight.get(cacheKey);
    if (inFlight) return inFlight;
    const promise = (async () => {
      let hadTransientReadError = false;
      const firstTaskSkill = await readLocalSkillImportFromDirectory(
        "bundled",
        fileURLToPath(new URL("../onboarding-assets/first-task/skills/first-task/", import.meta.url)),
        { metadata: { sourceKind: "paperclip_bundled" } },
      );
      for (const skillsRoot of resolveBundledSkillsRoot()) {
        let stats: Awaited<ReturnType<typeof fs.stat>> | null = null;
        try {
          stats = await fs.stat(skillsRoot);
        } catch (error) {
          if (!isMissingPathError(error)) hadTransientReadError = true;
          continue;
        }
        if (!stats.isDirectory()) continue;
        let bundledSkills: ImportedSkill[] = [];
        try {
          const loaded = await readLocalSkillImports("bundled", skillsRoot);
          bundledSkills = loaded.map((skill) => ({
            ...skill,
            key: deriveCanonicalSkillKey("bundled", {
              ...skill,
              metadata: {
                ...(skill.metadata ?? {}),
                sourceKind: "paperclip_bundled",
              },
            }),
            metadata: {
              ...(skill.metadata ?? {}),
              sourceKind: "paperclip_bundled",
            },
          }));
        } catch (error) {
          if (!isMissingPathError(error)) hadTransientReadError = true;
          continue;
        }
        if (bundledSkills.length === 0) continue;
        const result = [...bundledSkills, firstTaskSkill];
        bundledSkillTemplatesCache.set(cacheKey, result);
        return result;
      }
      const fallback = [firstTaskSkill];
      if (!hadTransientReadError) {
        bundledSkillTemplatesCache.set(cacheKey, fallback);
      }
      return fallback;
    })();
    bundledSkillTemplatesInFlight.set(cacheKey, promise);
    try {
      return await promise;
    } finally {
      if (bundledSkillTemplatesInFlight.get(cacheKey) === promise) {
        bundledSkillTemplatesInFlight.delete(cacheKey);
      }
    }
  }

  async function ensureBundledSkills(
    companyId: string,
    preloaded?: {
      templates: ImportedSkill[];
      existingKeysWithVersion: Map<string, { id: string; currentVersionId: string | null }>;
    },
  ): Promise<{ paperclipSkillId: string | null; mutated: boolean }> {
    const templates = preloaded?.templates ?? await readBundledSkillTemplates();
    const existingByKey = preloaded?.existingKeysWithVersion ?? new Map(
      (await db
        .select({
          id: companySkills.id,
          key: companySkills.key,
          currentVersionId: companySkills.currentVersionId,
        })
        .from(companySkills)
        .where(and(
          eq(companySkills.companyId, companyId),
          inArray(companySkills.key, templates.map((template) => template.key)),
        )))
        .map((row) => [row.key, { id: row.id, currentVersionId: row.currentVersionId }]),
    );
    const missingOrUnversioned = templates.filter((template) => !existingByKey.get(template.key)?.currentVersionId);
    if (missingOrUnversioned.length === 0) {
      return {
        paperclipSkillId: existingByKey.get("paperclipai/paperclip/paperclip")?.id ?? null,
        mutated: false,
      };
    }
    const existingUnversionedKeys = missingOrUnversioned
      .map((template) => template.key)
      .filter((key) => existingByKey.has(key));
    const bases = new Map<string, CompanySkill>();
    if (existingUnversionedKeys.length > 0) {
      const existingRows = await db
        .select(selectCompanySkillColumns())
        .from(companySkills)
        .where(and(
          eq(companySkills.companyId, companyId),
          inArray(companySkills.key, existingUnversionedKeys),
        ));
      for (const row of existingRows) {
        bases.set(row.key, toCompanySkill(row));
      }
    }
    const saved = await upsertImportedSkills(companyId, missingOrUnversioned, db, { includeFolderPath: false, bases });
    for (const skill of saved) {
      existingByKey.set(skill.key, { id: skill.id, currentVersionId: skill.currentVersionId });
    }
    return {
      paperclipSkillId: existingByKey.get("paperclipai/paperclip/paperclip")?.id ?? null,
      mutated: true,
    };
  }

  async function readBundledSkillReleaseRegistry(): Promise<{
    entries: Array<BundledSkillReleaseManifestEntry & { releaseDir: string }>;
    hadTransientReadError: boolean;
  }> {
    let hadTransientReadError = false;
    for (const registryRoot of resolveBundledSkillReleasesRoot()) {
      const manifestPath = path.join(registryRoot, "releases.json");
      let manifestText: string | null = null;
      try {
        manifestText = await fs.readFile(manifestPath, "utf8");
      } catch (error) {
        if (!isMissingPathError(error)) hadTransientReadError = true;
        continue;
      }
      if (!manifestText) continue;
      const parsed = JSON.parse(manifestText) as unknown;
      if (!Array.isArray(parsed)) throw new Error(`Invalid bundled skill release manifest: ${manifestPath}`);
      return {
        entries: parsed.map((entry): BundledSkillReleaseManifestEntry & { releaseDir: string } => {
          if (!isPlainRecord(entry)) throw new Error(`Invalid bundled skill release entry: ${manifestPath}`);
          const id = asString(entry.id);
          const releaseName = asString(entry.releaseName);
          const releasedAt = asString(entry.releasedAt);
          const notes = asString(entry.notes);
          const dir = asString(entry.dir);
          if (!id || !releaseName || !releasedAt || !notes || !dir) {
            throw new Error(`Incomplete bundled skill release entry: ${manifestPath}`);
          }
          const releaseDir = path.resolve(registryRoot, dir);
          const relativeReleaseDir = path.relative(registryRoot, releaseDir);
          if (relativeReleaseDir.startsWith("..") || path.isAbsolute(relativeReleaseDir)) {
            throw new Error(`Bundled skill release directory escapes registry root: ${dir}`);
          }
          return { id, releaseName, releasedAt, notes, dir, releaseDir };
        }),
        hadTransientReadError: false,
      };
    }
    return { entries: [], hadTransientReadError };
  }

  async function readBundledSkillReleaseSnapshots(): Promise<BundledSkillReleaseSnapshot[]> {
    const cacheKey = process.cwd();
    const cached = bundledSkillReleaseSnapshotsCache.get(cacheKey);
    if (cached) return cached;
    const inFlight = bundledSkillReleaseSnapshotsInFlight.get(cacheKey);
    if (inFlight) return inFlight;
    const promise = (async () => {
      const { entries, hadTransientReadError } = await readBundledSkillReleaseRegistry();
      const snapshots = await Promise.all(entries.map(async (release) => {
        const fileInventory = serializeVersionFileInventory(
          await collectVersionFileInventoryFromDirectory({ directory: release.releaseDir, project: null }),
        );
        return {
          ...release,
          fileInventory,
          registryHash: bundledSkillReleaseInventoryHash(fileInventory),
        };
      }));
      if (!hadTransientReadError) {
        bundledSkillReleaseSnapshotsCache.set(cacheKey, snapshots);
      }
      return snapshots;
    })();
    bundledSkillReleaseSnapshotsInFlight.set(cacheKey, promise);
    try {
      return await promise;
    } finally {
      if (bundledSkillReleaseSnapshotsInFlight.get(cacheKey) === promise) {
        bundledSkillReleaseSnapshotsInFlight.delete(cacheKey);
      }
    }
  }

  async function readSkillInventory(
    folder: SkillFolder, inventory: CompanySkillFileInventoryEntry[], savedMarkdown: string | null, reading = readSkill("strict"),
  ): Promise<CompanySkillVersionFileInventoryEntry[]> {
    const files = await Promise.all(inventory.map(async (entry) => {
      try {
        const { bytes, mode } = await readSkillFolderFile(folder, entry.path);
        return snapshotFile(entry.path, entry.kind, bytes, Boolean(mode & 0o111));
      } catch (error) {
        if (reading.mode === "continue") leaveOutSkillFile(reading.leftOut, entry.path, error);
        else if (!isOutsideFolderError(error)) throw error;
        return entry.path === "SKILL.md" && savedMarkdown !== null
          ? snapshotFile(entry.path, entry.kind, Buffer.from(savedMarkdown, "utf8"), false) : null;
      }
    }));
    return files.filter((file) => file !== null);
  }

  async function collectVersionFileInventoryFromDirectory(
    folder: SkillFolder, savedMarkdown: string | null = null, reading = readSkill("strict"),
  ): Promise<CompanySkillVersionFileInventoryEntry[]> {
    return readSkillInventory(folder, await collectLocalSkillInventory(folder, "full", reading), savedMarkdown, reading);
  }

  async function ensureBundledSkillReleases(
    companyId: string,
    paperclipSkillId: string | null,
    preloadedReleases?: BundledSkillReleaseSnapshot[],
  ) {
    if (!paperclipSkillId) return;
    const releases = preloadedReleases ?? await readBundledSkillReleaseSnapshots();
    if (releases.length === 0) return;
    const verifiedIds = await verifyExistingBundledSkillReleases({
      db,
      companyId,
      skillId: paperclipSkillId,
      releases: releases.map((release) => ({
        releaseId: release.id,
        expectedInventoryHash: release.registryHash,
        validateInventory: (existing) => assertBundledSkillReleaseInventory(release.id, release.registryHash, existing),
      })),
    });
    const missing = releases.filter((release) => !verifiedIds.has(release.id));
    if (missing.length === 0) return;
    const [paperclipSkillRow] = await db
      .select(selectCompanySkillColumns())
      .from(companySkills)
      .where(and(eq(companySkills.companyId, companyId), eq(companySkills.id, paperclipSkillId)))
      .limit(1);
    if (!paperclipSkillRow) return;
    const paperclipSkill = toCompanySkill(paperclipSkillRow);
    for (const release of missing) {
      const releasedAt = new Date(release.releasedAt);
      if (Number.isNaN(releasedAt.getTime())) {
        throw new Error(`Invalid bundled skill release date: ${release.releasedAt}`);
      }
      await createVersion(companyId, paperclipSkill.id, { label: release.releaseName }, null, {
        fileInventory: release.fileInventory,
        release: { id: release.id, name: release.releaseName, releasedAt },
        updateCurrentVersion: false,
        skipInventoryRefresh: true,
        skill: paperclipSkill,
      });
    }
    invalidateBundledSkillReleaseValidation(db, companyId);
  }

  async function reconcilePaperclipSkillFolders(companyId: string) {
    const shippedSkills = await db
      .select({
        id: companySkills.id,
        key: companySkills.key,
        folderId: companySkills.folderId,
        metadata: sql<Record<string, unknown>>`jsonb_build_object('sourceKind', ${companySkills.metadata}->'sourceKind')`,
      })
      .from(companySkills)
      .where(eq(companySkills.companyId, companyId))
      .then((rows) => rows.flatMap((skill) => {
        const category = paperclipBundledFolderCategory(skill.key, skill.metadata);
        return category ? [{ ...skill, category }] : [];
      }));
    const foldersByCategory = new Map<string, Awaited<ReturnType<typeof folderSvc.ensureBundledCategory>>>();
    for (const skill of shippedSkills) {
      let folder = foldersByCategory.get(skill.category);
      if (!folder) {
        folder = await folderSvc.ensureBundledCategory(companyId, bundledFolderLabel(skill.category));
        foldersByCategory.set(skill.category, folder);
      }
      if (skill.folderId === folder.id) continue;
      await db
        .update(companySkills)
        .set({ folderId: folder.id, updatedAt: new Date() })
        .where(and(eq(companySkills.companyId, companyId), eq(companySkills.id, skill.id)));
    }
    await folderSvc.pruneEmptyBundledCategories(
      companyId,
      Array.from(foldersByCategory.keys(), bundledFolderLabel),
    );
  }

  type ReconcileLocalPathPreloaded = {
    localRows?: Array<{
      id: string;
      key: string;
      slug: string;
      sourceType: string;
      sourceLocator: string | null;
      trustLevel: string;
      fileInventory: unknown;
      metadata: unknown;
    }>;
    usedSkillKeys?: Set<string>;
  };

  async function loadUsedSkillKeysForReconcile(companyId: string): Promise<Set<string>> {
    const [targets, agentRows] = await Promise.all([
      listReferenceTargets(companyId),
      db
        .select({
          desiredSkills: sql<unknown>`${agentsTable.adapterConfig}->'paperclipSkillSync'->'desiredSkills'`,
        })
        .from(agentsTable)
        .where(and(eq(agentsTable.companyId, companyId), ne(agentsTable.status, "terminated"))),
    ]);
    const index = buildSkillReferenceIndex(targets);
    const usedKeys = new Set<string>();
    for (const agent of agentRows) {
      for (const key of resolveDesiredSkillKeysIndexed(index, { paperclipSkillSync: { desiredSkills: agent.desiredSkills } })) {
        usedKeys.add(key);
      }
    }
    return usedKeys;
  }

  async function reconcileLocalPathSkillSources(
    companyId: string,
    skillId?: string,
    preloaded?: ReconcileLocalPathPreloaded,
  ): Promise<boolean> {
    let mutated = false;
    const rows = preloaded?.localRows ?? await db
      .select({
        id: companySkills.id,
        key: companySkills.key,
        slug: companySkills.slug,
        sourceType: companySkills.sourceType,
        sourceLocator: companySkills.sourceLocator,
        trustLevel: companySkills.trustLevel,
        fileInventory: companySkills.fileInventory,
        metadata: companySkills.metadata,
      })
      .from(companySkills)
      .where(and(eq(companySkills.companyId, companyId), eq(companySkills.sourceType, "local_path"),
        skillId ? eq(companySkills.id, skillId) : undefined));
    const externalSkills = rows
      .map((row) => ({
        ...row,
        sourceType: row.sourceType as CompanySkillSourceType,
        trustLevel: row.trustLevel as CompanySkillTrustLevel,
        fileInventory: normalizeFileInventory(row),
        metadata: isPlainRecord(row.metadata) ? row.metadata : null,
      }))
      .filter(
        (skill) =>
          skill.sourceType === "local_path"
          && asString(skill.metadata?.sourceKind) !== "managed_local"
          && !isPaperclipBundledSkillKey(skill.key)
          && asString(skill.metadata?.sourceKind) !== "paperclip_bundled",
      );
    if (externalSkills.length === 0) return false;

    const missingIds = new Set(await findMissingLocalSkillIds(externalSkills));
    const roots = projectRootsOnce(companyId, db);
    for (const skill of externalSkills.filter(({ id }) => missingIds.has(id))) {
      const folder = await skillFolder({ ...skill, companyId }, roots);
      const isThere = folder && await fs.lstat(path.join(folder.directory, "SKILL.md")).then(() => true, () => false);
      if (isThere && await isSkillPathOutside(folder, "SKILL.md")) missingIds.delete(skill.id);
    }
    const usedSkillKeys = missingIds.size > 0
      ? (preloaded?.usedSkillKeys ?? await loadUsedSkillKeysForReconcile(companyId))
      : null;

    for (const skill of externalSkills) {
      if (!missingIds.has(skill.id)) {
        const metadata = getMissingSourceMarker(skill.metadata)
          ? withoutMissingSourceMarker(skill.metadata)
          : skill.metadata;
        const folder = await skillFolder({ ...skill, companyId }, roots);
        const nextInventory = folder
          ? await collectLocalSkillInventory(folder, inferLocalSkillInventoryMode(skill)).catch(() => null)
          : null;
        const nextTrustLevel = nextInventory ? deriveTrustLevel(nextInventory) : skill.trustLevel;
        const inventoryChanged = nextInventory ? !inventoryEntriesEqual(skill.fileInventory, nextInventory) : false;
        const metadataChanged = !stableJsonEqual(metadata ?? {}, skill.metadata ?? {});
        const realDirectory = nextInventory ? folder?.realDirectory : undefined;
        if (inventoryChanged || metadataChanged || realDirectory || nextTrustLevel !== skill.trustLevel) {
          await db
            .update(companySkills)
            .set({
              ...(realDirectory ? { sourceLocator: realDirectory } : {}),
              ...(nextInventory ? { fileInventory: serializeFileInventory(nextInventory) } : {}),
              trustLevel: nextTrustLevel,
              metadata,
              updatedAt: new Date(),
            })
            .where(eq(companySkills.id, skill.id));
          mutated = true;
        }
        continue;
      }

      if (usedSkillKeys?.has(skill.key)) {
        const metadata = withMissingSourceMarker(
          skill.metadata,
          buildMissingLocalSourceMarker(skill),
        );
        if (!stableJsonEqual(metadata, skill.metadata ?? {})) {
          await db
            .update(companySkills)
            .set({ metadata, updatedAt: new Date() })
            .where(eq(companySkills.id, skill.id));
          mutated = true;
        }
        continue;
      }

      await removeRuntimeSkillCache(resolveManagedSkillsRoot(companyId), skill.id, async () => {
        await fs.rm(resolveRuntimeSkillMaterializedPath(companyId, skill), { recursive: true, force: true });
        await db.transaction(async tx => {
          await notifyDeliveryWork(tx, DELIVERY_QUEUES.skillPackages);
          await notifySkillVersionRetention(tx, companyId);
          await tx.delete(companySkills).where(eq(companySkills.id, skill.id));
        });
      });
      mutated = true;
    }
    return mutated;
  }

  async function ensureSkillInventoryCurrent(companyId: string, options: { force?: boolean } = {}) {
    if (!visibility().canReadCompany(companyId)) return;
    let refreshes = skillInventoryRefreshPromises.get(db);
    if (!refreshes) {
      refreshes = new Map();
      skillInventoryRefreshPromises.set(db, refreshes);
    }
    const existingRefresh = refreshes.get(companyId);
    if (existingRefresh) {
      await measureRunPhase("skills.inventory.wait", () => existingRefresh);
      invalidateSkillRequestCache(db, companyId);
      return;
    }

    const refreshPromise = (async () => {
      const cachedPaperclipSkillId = paperclipCoreSkillIdCache.get(db, companyId);
      const cachedReleaseSnapshots = bundledSkillReleaseSnapshotsCache.get(process.cwd()) ?? null;
      const runSpeculativeReleaseVerify = Boolean(
        cachedPaperclipSkillId && cachedReleaseSnapshots && cachedReleaseSnapshots.length > 0,
      );
      const [companyExists, inventoryRows, folderViews, templates, releaseSnapshots, speculativeReleaseResult] = await Promise.all([
        db
          .select({ id: companies.id })
          .from(companies)
          .where(eq(companies.id, companyId))
          .limit(1)
          .then((rows) => rows.length > 0),
        db
          .select({
            id: companySkills.id,
            key: companySkills.key,
            folderId: companySkills.folderId,
            sourceType: companySkills.sourceType,
            currentVersionId: companySkills.currentVersionId,
            sourceKind: sql<string | null>`${companySkills.metadata}->>'sourceKind'`,
          })
          .from(companySkills)
          .where(eq(companySkills.companyId, companyId)),
        folderSvc.listViews(companyId, "skill"),
        readBundledSkillTemplates(),
        readBundledSkillReleaseSnapshots(),
        runSpeculativeReleaseVerify
          ? verifyExistingBundledSkillReleases({
              db,
              companyId,
              skillId: cachedPaperclipSkillId!,
              releases: cachedReleaseSnapshots!.map((release) => ({
                releaseId: release.id,
                expectedInventoryHash: release.registryHash,
                validateInventory: (existing) => assertBundledSkillReleaseInventory(release.id, release.registryHash, existing),
              })),
            }).then(
              (verifiedReleaseIds) => ({ ok: true as const, verifiedReleaseIds }),
              (error) => ({ ok: false as const, error }),
            )
          : Promise.resolve(null),
      ]);
      if (!companyExists) {
        throw notFound("Company not found");
      }
      const existingKeysWithVersion = new Map(
        inventoryRows.map((row) => [row.key, { id: row.id, currentVersionId: row.currentVersionId }]),
      );
      const bundledResult = await measureRunPhase("skills.inventory.bundled", () =>
        ensureBundledSkills(companyId, { templates, existingKeysWithVersion }));
      paperclipCoreSkillIdCache.set(db, companyId, bundledResult.paperclipSkillId);
      await measureRunPhase("skills.inventory.releases", async () => {
        if (
          !bundledResult.mutated
          && bundledResult.paperclipSkillId
          && bundledResult.paperclipSkillId === cachedPaperclipSkillId
          && cachedReleaseSnapshots === releaseSnapshots
          && speculativeReleaseResult
        ) {
          if (!speculativeReleaseResult.ok) {
            throw speculativeReleaseResult.error;
          }
          if (speculativeReleaseResult.verifiedReleaseIds.size === releaseSnapshots.length) {
            return;
          }
        }
        await ensureBundledSkillReleases(companyId, bundledResult.paperclipSkillId, releaseSnapshots);
      });
      await measureRunPhase("skills.inventory.folders", async () => {
        const folderCheck = bundledFolderAssignments(inventoryRows);
        if (bundledResult.mutated || folderSvc.bundledCategoriesNeedReconciliation(folderViews, folderCheck.usedFolderIds, folderCheck.assignments)) {
          await reconcilePaperclipSkillFolders(companyId);
          invalidateSkillRequestCache(db, companyId);
        }
      });
      const shouldCheckLocalSources = options.force || !isSkillInventoryFresh(db, companyId);
      await measureRunPhase("skills.inventory.local_sources", async () => {
        if (shouldCheckLocalSources && hasExternalLocalPathSkills(inventoryRows)) {
          await reconcileLocalPathSkillSources(companyId);
          invalidateSkillRequestCache(db, companyId);
        }
      });
      if (bundledResult.mutated) {
        invalidateSkillRequestCache(db, companyId);
      }
      if (shouldCheckLocalSources) {
        markSkillInventoryFresh(db, companyId);
      }
    })();

    refreshes.set(companyId, refreshPromise);
    try {
      await refreshPromise;
    } finally {
      if (refreshes.get(companyId) === refreshPromise) {
        refreshes.delete(companyId);
      }
    }
  }

  function countAttachedAgentsBySkillKey(
    targets: SkillReferenceTarget[],
    agentRows: Array<{ desiredSkills: unknown }>,
  ): Map<string, number> {
    const skillIndex = buildSkillReferenceIndex(targets);
    const counts = new Map<string, number>();
    for (const agent of agentRows) {
      for (const key of resolveDesiredSkillKeysIndexed(skillIndex, { paperclipSkillSync: { desiredSkills: agent.desiredSkills } })) {
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
    return counts;
  }

  async function list(
    companyId: string,
    query: CompanySkillListQuery = {},
    options?: { slim?: boolean },
  ): Promise<CompanySkillListItem[]> {
    const slim = Boolean(options?.slim);
    const hasTextSearch = Boolean(query.q?.trim());
    const loadSkillListRows = () =>
      (slim
        ? db
            .select(
              selectCompanySkillSlimListColumns(selectCompanySkillListColumns(), {
                fullDescription: hasTextSearch,
              }),
            )
            .from(companySkills)
            .where(eq(companySkills.companyId, companyId))
            .orderBy(asc(companySkills.name), asc(companySkills.key))
        : db
            .select(selectCompanySkillListColumns())
            .from(companySkills)
            .where(eq(companySkills.companyId, companyId))
            .orderBy(asc(companySkills.name), asc(companySkills.key))) as Promise<
        Array<CompanySkillListDbRowInput & { accessSourceId: string | null }>
      >;
    const timingBox = skillListRefreshTimingStorage.getStore();
    if (!visibility().canReadCompany(companyId)) {
      if (timingBox) timingBox.durationMs = 0;
      return [];
    }
    let refreshDurationMs = 0;
    const existingRefresh = skillInventoryRefreshPromises.get(db)?.get(companyId);
    if (existingRefresh) {
      const waitStart = performance.now();
      await measureRunPhase("skills.inventory.wait", () => existingRefresh);
      refreshDurationMs += performance.now() - waitStart;
    }
    const wantLastEditor = Boolean(query.include?.includes("lastEditor"));
    const hasNarrowingFilter = Boolean(
      query.q?.trim()
      || query.folderId
      || query.scope
      || (query.categories?.length ?? 0) > 0,
    );
    const cachedPaperclipSkillId = paperclipCoreSkillIdCache.get(db, companyId);
    const cachedReleaseSnapshots = bundledSkillReleaseSnapshotsCache.get(process.cwd()) ?? null;
    const runSpeculativeReleaseVerify = Boolean(
      cachedPaperclipSkillId && cachedReleaseSnapshots && cachedReleaseSnapshots.length > 0,
    );
    const runSpeculativeLastEditors = wantLastEditor && !hasNarrowingFilter;
    const [
      allSkillRows,
      initialFolderViews,
      agentRows,
      visibleSourceIds,
      templates,
      releaseSnapshots,
      speculativeReleaseResult,
      speculativeLastEditors,
    ] = await Promise.all([
      loadSkillListRows(),
      folderSvc.listViews(companyId, "skill"),
      db
        .select({
          desiredSkills: sql<unknown>`${agentsTable.adapterConfig}->'paperclipSkillSync'->'desiredSkills'`,
        })
        .from(agentsTable)
        .where(and(eq(agentsTable.companyId, companyId), ne(agentsTable.status, "terminated"))),
      visibility().visibleSourceIds(companyId),
      readBundledSkillTemplates(),
      readBundledSkillReleaseSnapshots(),
      runSpeculativeReleaseVerify
        ? verifyExistingBundledSkillReleases({
            db,
            companyId,
            skillId: cachedPaperclipSkillId!,
            releases: cachedReleaseSnapshots!.map((release) => ({
              releaseId: release.id,
              expectedInventoryHash: release.registryHash,
              validateInventory: (existing) => assertBundledSkillReleaseInventory(release.id, release.registryHash, existing),
            })),
          }).then(
            (verifiedReleaseIds) => ({ ok: true as const, verifiedReleaseIds }),
            (error) => ({ ok: false as const, error }),
          )
        : Promise.resolve(null),
      runSpeculativeLastEditors
        ? listLastEditorsBySkillId(db, companyId)
        : Promise.resolve(null),
    ]);

    const inventorySummary = allSkillRows.map((row) => ({
      id: row.id,
      key: row.key,
      folderId: row.folderId,
      sourceType: row.sourceType,
      currentVersionId: row.currentVersionId,
      sourceKind: isPlainRecord(row.metadata) ? asString(row.metadata.sourceKind) : null,
    }));
    const existingKeysWithVersion = new Map(
      inventorySummary.map((row) => [row.key, { id: row.id, currentVersionId: row.currentVersionId }]),
    );
    const folderCheck = bundledFolderAssignments(inventorySummary);
    const needsStructuralRepair =
      allSkillRows.length === 0
      || templates.some((template) => !existingKeysWithVersion.get(template.key)?.currentVersionId)
      || folderSvc.bundledCategoriesNeedReconciliation(initialFolderViews, folderCheck.usedFolderIds, folderCheck.assignments);
    const inventoryFresh = isSkillInventoryFresh(db, companyId);
    const needsLocalSourceReconcile = !needsStructuralRepair && !inventoryFresh && hasExternalLocalPathSkills(inventorySummary);

    let effectiveSkillRows = allSkillRows;
    let folderViews = initialFolderViews;
    let releasesVerified = false;
    let localMutated = false;
    let preloadedLastEditors: Map<string, CompanySkillLastEditor | null> | null = null;

    if (needsStructuralRepair) {
      const repairStart = performance.now();
      await ensureSkillInventoryCurrent(companyId, { force: true });
      releasesVerified = true;
      [effectiveSkillRows, folderViews] = await Promise.all([
        loadSkillListRows(),
        folderSvc.listViews(companyId, "skill"),
      ]);
      refreshDurationMs += performance.now() - repairStart;
    } else if (needsLocalSourceReconcile) {
      const reconcileStart = performance.now();
      const preloadedCounts = countAttachedAgentsBySkillKey(allSkillRows, agentRows);
      localMutated = await reconcileLocalPathSkillSources(companyId, undefined, {
        ...(slim
          ? {}
          : {
              localRows: allSkillRows.filter(
                (row): row is CompanySkillListDbRow & { accessSourceId: string | null } =>
                  row.sourceType === "local_path" && row.fileInventory !== undefined,
              ),
            }),
        usedSkillKeys: new Set(preloadedCounts.keys()),
      });
      if (localMutated) {
        effectiveSkillRows = await loadSkillListRows();
      }
      refreshDurationMs += performance.now() - reconcileStart;
    }

    const allowedSourceIdSet = visibleSourceIds === null ? null : new Set(visibleSourceIds);
    const visibleDbRows = (allowedSourceIdSet === null
      ? effectiveSkillRows
      : effectiveSkillRows.filter((row) => row.accessSourceId === null || allowedSourceIdSet.has(row.accessSourceId))
    ).map((entry) => toCompanySkillListRow(entry));

    const folderPaths = new Map(folderViews.map((folder) => [folder.id, folder.path]));
    const rows = visibleDbRows.map((skill) => ({
      ...skill,
      folderPath: skill.folderId ? folderPaths.get(skill.folderId) ?? null : null,
    }));
    const selectedFolderIds = query.folderId
      ? folderSvc.descendantIdsFromViews(folderViews, query.folderId, Boolean(query.includeSubtree))
      : null;

    const attachedAgentCounts = countAttachedAgentsBySkillKey(rows, agentRows);
    const q = query.q?.trim().toLowerCase() ?? "";
    const categories = new Set(
      (query.categories ?? [])
        .map(normalizeCategoryName)
        .filter((value): value is string => Boolean(value))
        .map(categoryLookupKey),
    );
    const filtered = rows.filter((skill) => {
      if (query.scope && skill.sharingScope !== query.scope) return false;
      if (!q && selectedFolderIds && (!skill.folderId || !selectedFolderIds.has(skill.folderId))) return false;
      if (categories.size > 0 && !skill.categories.some((category) => categories.has(categoryLookupKey(category)))) return false;
      if (q) {
        const haystack = [
          skill.name,
          skill.slug,
          skill.key,
          skill.description,
          skill.tagline,
          skill.authorName,
          ...skill.categories,
        ].filter(Boolean).join("\n").toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
    const slimDescriptionsById = slim
      ? await resolveSlimListDescriptions(db, companyId, filtered, {
          boundedPrefix: !hasTextSearch,
        })
      : null;
    const items = filtered.map((skill) => {
      const item = toCompanySkillListItem(skill, attachedAgentCounts.get(skill.key) ?? 0);
      if (!slimDescriptionsById) return item;
      return {
        ...item,
        description: slimDescriptionsById.get(skill.id) ?? null,
        fileInventory: [],
      };
    });
    const sort = query.sort ?? "alphabetical";
    items.sort((left, right) => {
      if (sort === "recent") return right.updatedAt.getTime() - left.updatedAt.getTime() || left.name.localeCompare(right.name);
      if (sort === "installs") return right.installCount - left.installCount || left.name.localeCompare(right.name);
      if (sort === "stars") return right.starCount - left.starCount || left.name.localeCompare(right.name);
      if (sort === "agents") return right.attachedAgentCount - left.attachedAgentCount || left.name.localeCompare(right.name);
      if (sort === "forks") return right.forkCount - left.forkCount || left.name.localeCompare(right.name);
      return left.name.localeCompare(right.name) || left.key.localeCompare(right.key);
    });

    const paperclipSkillId = effectiveSkillRows.find((row) => row.key === "paperclipai/paperclip/paperclip")?.id ?? null;
    paperclipCoreSkillIdCache.set(db, companyId, paperclipSkillId);
    if (!releasesVerified && paperclipSkillId && releaseSnapshots.length > 0) {
      let verifiedReleaseIds: Set<string>;
      let lastEditors = !needsStructuralRepair && !localMutated ? speculativeLastEditors : null;
      if (
        speculativeReleaseResult
        && cachedPaperclipSkillId === paperclipSkillId
        && cachedReleaseSnapshots === releaseSnapshots
      ) {
        if (!speculativeReleaseResult.ok) {
          throw speculativeReleaseResult.error;
        }
        verifiedReleaseIds = speculativeReleaseResult.verifiedReleaseIds;
        if (wantLastEditor && !lastEditors) {
          lastEditors = await listLastEditorsBySkillId(db, companyId, items.map((item) => item.id));
        }
      } else {
        const [verified, loadedLastEditors] = await Promise.all([
          verifyExistingBundledSkillReleases({
            db,
            companyId,
            skillId: paperclipSkillId,
            releases: releaseSnapshots.map((release) => ({
              releaseId: release.id,
              expectedInventoryHash: release.registryHash,
              validateInventory: (existing) => assertBundledSkillReleaseInventory(release.id, release.registryHash, existing),
            })),
          }),
          wantLastEditor && !lastEditors
            ? listLastEditorsBySkillId(db, companyId, items.map((item) => item.id))
            : Promise.resolve(lastEditors),
        ]);
        verifiedReleaseIds = verified;
        lastEditors = loadedLastEditors;
      }
      if (verifiedReleaseIds.size < releaseSnapshots.length) {
        const releaseRepairStart = performance.now();
        await ensureBundledSkillReleases(companyId, paperclipSkillId, releaseSnapshots);
        preloadedLastEditors = wantLastEditor ? await listLastEditorsBySkillId(db, companyId, items.map((item) => item.id)) : null;
        refreshDurationMs += performance.now() - releaseRepairStart;
      } else {
        preloadedLastEditors = lastEditors;
      }
    } else if (wantLastEditor && !needsStructuralRepair && !localMutated && speculativeLastEditors) {
      preloadedLastEditors = speculativeLastEditors;
    }

    if (!inventoryFresh) {
      markSkillInventoryFresh(db, companyId);
    }
    if (timingBox) timingBox.durationMs = refreshDurationMs;

    if (wantLastEditor) {
      const lastEditors = preloadedLastEditors ?? await listLastEditorsBySkillId(db, companyId, items.map((item) => item.id));
      return items.map((item) => ({
        ...item,
        lastEditor: lastEditors.get(item.id) ?? null,
      }));
    }
    return items;
  }

  async function listFull(companyId: string): Promise<CompanySkill[]> {
    if (!visibility().canReadCompany(companyId)) return [];
    await ensureSkillInventoryCurrent(companyId);
    return readFullSkillRows(companyId);
  }

  async function readFullSkillRows(companyId: string, keys?: Set<string>, unrestrictedOnly = false): Promise<CompanySkill[]> {
    if (!visibility().canReadCompany(companyId) || keys?.size === 0) return [];
    const rows = await db
      .select(selectCompanySkillColumns())
      .from(companySkills)
      .where(and(eq(companySkills.companyId, companyId), keys ? inArray(companySkills.key, [...keys]) : undefined, unrestrictedOnly ? isNull(companySkills.accessSourceId) : await visibility().condition(companyId)))
      .orderBy(asc(companySkills.name), asc(companySkills.key));
    return rows.map((row) => toCompanySkill(row));
  }

  /**
   * The company skills in the given agents' desired (assigned) skill sets, each
   * with the ids of the agents that hold it. Resolves references the same way
   * `list` counts attached agents; terminated agents are ignored. Reads only:
   * it does not refresh the skill inventory.
   */
  async function listAssignedToAgents(
    companyId: string,
    agentIds: readonly string[],
  ): Promise<Array<{ skill: CompanySkill; agentIds: string[] }>> {
    if (agentIds.length === 0 || !visibility().canReadCompany(companyId)) return [];
    const [agentRows, targets] = await Promise.all([
      db.select({
        id: agentsTable.id,
        desiredSkills: sql<unknown>`${agentsTable.adapterConfig}->'paperclipSkillSync'->'desiredSkills'`,
      }).from(agentsTable).where(and(
        eq(agentsTable.companyId, companyId),
        inArray(agentsTable.id, [...new Set(agentIds)]),
        ne(agentsTable.status, "terminated"),
      )),
      listReferenceTargets(companyId),
    ]);
    const targetIndex = buildSkillReferenceIndex(targets);
    const holders = new Map<string, string[]>();
    for (const agent of agentRows) {
      for (const key of resolveDesiredSkillKeysIndexed(targetIndex, { paperclipSkillSync: { desiredSkills: agent.desiredSkills } })) {
        const list = holders.get(key) ?? [];
        if (!list.includes(agent.id)) list.push(agent.id);
        holders.set(key, list);
      }
    }
    if (holders.size === 0) return [];
    const skills = await readFullSkillRows(companyId, new Set(holders.keys()));
    return skills.map((skill) => ({ skill, agentIds: [...(holders.get(skill.key) ?? [])].sort() }));
  }

  async function categoryCounts(companyId: string): Promise<CompanySkillCategoryCount[]> {
    const rows = await listFull(companyId);
    const counts = new Map<string, number>();
    for (const skill of rows) {
      for (const category of skill.categories) {
        counts.set(category, (counts.get(category) ?? 0) + 1);
      }
    }
    return Array.from(counts.entries())
      .map(([slug, count]) => ({ slug, count }))
      .sort((left, right) => right.count - left.count || left.slug.localeCompare(right.slug));
  }

  async function listReferenceTargets(companyId: string, database: DbOrTransaction = db): Promise<SkillReferenceTarget[]> {
    const rows = await database
      .select({
        id: companySkills.id,
        key: companySkills.key,
        slug: companySkills.slug,
      })
      .from(companySkills)
      .where(and(eq(companySkills.companyId, companyId), await visibility(database).condition(companyId)));
    return rows as CompanySkillReferenceRow[];
  }

  async function getById(companyId: string, id: string, database: DbOrTransaction = db) {
    const requestCache = database === db ? currentSkillRequestLookupCache(db, options.actor) : null;
    const cached = requestCache?.getById(companyId, id);
    if (cached) return cached;
    const row = await database
      .select(selectCompanySkillColumns())
      .from(companySkills)
      .where(and(eq(companySkills.companyId, companyId), eq(companySkills.id, id), await visibility(database).condition(companyId)))
      .then((rows) => rows[0] ?? null);
    if (!row) return null;
    const skill = await enrichFolderPath(companyId, toCompanySkill(row), database);
    requestCache?.setById(companyId, skill.id, skill);
    return skill;
  }

  async function getByKey(
    companyId: string,
    key: string,
    database: DbOrTransaction = db,
    options: { includeFolderPath?: boolean } = {},
  ) {
    const row = await database
      .select(selectCompanySkillColumns())
      .from(companySkills)
      .where(and(eq(companySkills.companyId, companyId), eq(companySkills.key, key), await visibility(database).condition(companyId)))
      .then((rows) => rows[0] ?? null);
    if (!row) return null;
    const skill = toCompanySkill(row);
    return options.includeFolderPath === false ? skill : enrichFolderPath(companyId, skill);
  }

  async function getBySlugIfUnique(companyId: string, slug: string) {
    const rows = await db
      .select(selectCompanySkillColumns())
      .from(companySkills)
      .where(and(eq(companySkills.companyId, companyId), eq(companySkills.slug, slug), await visibility().condition(companyId)));
    return rows.length === 1 ? enrichFolderPath(companyId, toCompanySkill(rows[0]!)) : null;
  }

  async function enrichFolderPath(companyId: string, skill: CompanySkill, database: DbOrTransaction = db): Promise<CompanySkill> {
    if (!skill.folderId) return { ...skill, folderPath: null };
    const folder = await folderService(database as Db).getFolder(companyId, skill.folderId);
    return { ...skill, folderPath: folder?.kind === "skill" ? folder.path : null };
  }

  async function getByRouteRef(companyId: string, ref: string) {
    const requestCache = currentSkillRequestLookupCache(db, options.actor);
    const cached = requestCache?.getByRouteRef(companyId, ref)
      ?? (isUuidLike(ref) ? requestCache?.getById(companyId, ref) : undefined);
    if (cached) return cached;
    const skill = (isUuidLike(ref) ? await getById(companyId, ref) : null)
      ?? await getBySlugIfUnique(companyId, ref)
      ?? await getByKey(companyId, ref);
    if (skill && requestCache) {
      requestCache.setByRouteRef(companyId, ref, skill);
      requestCache.setById(companyId, skill.id, skill);
    }
    return skill;
  }

  async function readVersionMetadata(companyId: string, skillId: string, versionId: string): Promise<StoredSkillVersion | null> {
    if (db === packageDb) return packages.version(companyId, skillId, versionId);
    const [row] = await db.select(skillVersionMetadataColumns).from(companySkillVersions).where(and(
      eq(companySkillVersions.companyId, companyId), eq(companySkillVersions.companySkillId, skillId), eq(companySkillVersions.id, versionId)));
    return row ?? null;
  }

  async function getVersion(companyId: string, skillId: string, versionId: string): Promise<CompanySkillVersion | null> {
    if (!await getById(companyId, skillId)) return null;
    const row = await readVersionMetadata(companyId, skillId, versionId);
    return row ? toCompanySkillVersion({ ...row, fileInventory: await packageReader.versionFiles(row) }) : null;
  }

  async function versionSummaryFromRow(
    row: StoredSkillVersion,
    inlineFileInventory?: Array<{ path: string; kind: CompanySkillVersionFileInventoryEntry["kind"] }> | null,
  ): Promise<CompanySkillVersionSummary> {
    if (!row.packageSnapshotId && inlineFileInventory !== undefined) {
      return { ...toCompanySkillVersion(row), fileInventory: inlineFileInventory ?? [] };
    }
    if (row.packageSnapshotId && row.packageFileMap) {
      return {
        ...toCompanySkillVersion(row),
        fileInventory: row.packageFileMap.map(({ path, kind }) => ({ path, kind })),
      };
    }
    return { ...toCompanySkillVersion(row), fileInventory: await packageReader.versionInventory(row) };
  }
  async function versionSummary(row: StoredSkillVersion): Promise<CompanySkillVersionSummary> {
    return versionSummaryFromRow(row);
  }
  async function readVersionSummaryWithRow(
    companyId: string,
    skillId: string,
    versionId: string,
  ): Promise<{ row: StoredSkillVersion; summary: CompanySkillVersionSummary } | null> {
    const [selected] = await db
      .select({ ...skillVersionMetadataColumns, inlineFileInventory: inlineVersionFileInventorySql })
      .from(companySkillVersions)
      .where(and(
        eq(companySkillVersions.companyId, companyId),
        eq(companySkillVersions.companySkillId, skillId),
        eq(companySkillVersions.id, versionId),
      ));
    if (!selected) return null;
    const { inlineFileInventory, ...row } = selected;
    return { row, summary: await versionSummaryFromRow(row, inlineFileInventory) };
  }
  async function getVersionSummary(companyId: string, skillId: string, versionId: string) {
    if (!await getById(companyId, skillId)) return null;
    return (await readVersionSummaryWithRow(companyId, skillId, versionId))?.summary ?? null;
  }
  async function getCurrentVersion(skill: CompanySkill): Promise<CompanySkillVersionSummary | null> {
    if (!skill.currentVersionId) return null;
    return (await readVersionSummaryWithRow(skill.companyId, skill.id, skill.currentVersionId))?.summary ?? null;
  }

  async function isStarredByActor(companyId: string, skillId: string, actor: SkillActor | null | undefined) {
    if (!actor || actor.type === "system") return false;
    const clause = actor.type === "agent" && actor.agentId
      ? eq(companySkillStars.agentId, actor.agentId)
      : actor.type === "user" && actor.userId
        ? eq(companySkillStars.userId, actor.userId)
        : null;
    if (!clause) return false;
    const row = await db
      .select({ id: companySkillStars.id })
      .from(companySkillStars)
      .where(and(
        eq(companySkillStars.companyId, companyId),
        eq(companySkillStars.companySkillId, skillId),
        clause,
      ))
      .then((rows) => rows[0] ?? null);
    return Boolean(row);
  }

  async function updateSkillMetadata(
    skill: CompanySkill,
    metadataPatch: Record<string, unknown>,
  ): Promise<CompanySkill> {
    const row = await db
      .update(companySkills)
      .set({ metadata: sql`coalesce(${companySkills.metadata}, '{}'::jsonb) || ${JSON.stringify(metadataPatch)}::jsonb`, updatedAt: new Date() })
      .where(and(eq(companySkills.id, skill.id), eq(companySkills.companyId, skill.companyId),
        skill.currentVersionId ? eq(companySkills.currentVersionId, skill.currentVersionId) : isNull(companySkills.currentVersionId)))
      .returning()
      .then((rows) => rows[0] ?? null);
    if (!row) throw conflict("Skill changed while its metadata was being prepared. Retry the operation.");
    invalidateCompanySkillInventoryFreshness(db, skill.companyId);
    return toCompanySkill(row);
  }

  async function persistAuditMetadata(skill: CompanySkill, audit: CompanySkillAuditResult): Promise<CompanySkill> {
    const userModifiedAt = audit.originHash && audit.installedHash !== audit.originHash
      ? asString(getSkillMeta(skill).userModifiedAt) ?? audit.scannedAt
      : null;
    const updateHoldReason: CompanySkillUpdateHoldReason | null = audit.verdict === "fail"
      ? "audit_hard_stop"
      : userModifiedAt ? "local_modifications" : null;
    return updateSkillMetadata(skill, {
      installedHash: audit.installedHash,
      userModifiedAt,
      updateHoldReason,
      auditVerdict: audit.verdict,
      auditCodes: audit.codes,
      auditScannedAt: audit.scannedAt,
      auditScanVersion: audit.scanVersion,
    });
  }

  async function auditSkillContents(skill: CompanySkill): Promise<CompanySkillAuditResult> {
    const companyId = skill.companyId;
    if (skill.currentVersionId && (skill.sourceType !== "local_path" || skill.metadata?.skillSourceId || skill.metadata?.sourceKind === "paperclip_bundled")) {
      const versionId = skill.currentVersionId;
      return withSkillVersionCacheLock(db, companyId, async () => {
        const version = await readVersionMetadata(companyId, skill.id, versionId);
        if (!version) throw unprocessable("Installed skill version is unavailable.");
        const sourceLocator = await materializeVersionSnapshot(companyId, skill, version);
        return auditInstalledSkillBytes({
          ...skill,
          sourceType: "local_path",
          sourceLocator,
          fileInventory: version.repositorySnapshotId || version.packageSnapshotId
            ? await packageRuntime.inventory(version) : await packages.versionFiles(version),
        });
      }, false, "shared");
    }
    if (skill.sourceType !== "catalog" && skill.sourceType !== "local_path") {
      throw unprocessable("Only local-path and catalog-managed company skills support audit.");
    }
    return auditInstalledSkillBytes(skill, true, await skillFolder(skill, projectRootsOnce(companyId, db)));
  }

  async function auditSkill(companyId: string, skillId: string): Promise<CompanySkillAuditResult | null> {
    await ensureSkillInventoryCurrent(companyId);
    const skill = await getById(companyId, skillId);
    if (!skill) return null;
    const audit = await auditSkillContents(skill);
    await persistAuditMetadata(skill, audit);
    return audit;
  }

  async function usage(companyId: string, key: string, database: DbOrTransaction = db): Promise<CompanySkillUsageAgent[]> {
    const [skills, agentRows] = await Promise.all([
      listReferenceTargets(companyId, database),
      listSkillUsageAgentRows(database, companyId),
    ]);
    const desiredAgents = agentRows.flatMap((agent) => {
      const desiredEntries = resolveDesiredSkillEntries(skills, agent.adapterConfig);
      const desiredEntry = desiredEntries.find((entry) => entry.key === key);
      return desiredEntry ? [{ agent, desiredEntry }] : [];
    });

    return desiredAgents.map(({ agent, desiredEntry }) => ({
      id: agent.id,
      name: agent.name,
      urlKey: agent.urlKey,
      adapterType: agent.adapterType,
      desired: true,
      // Runtime adapter state is intentionally omitted from this bounded metadata read.
      actualState: null,
      versionId: desiredEntry.versionId ?? null,
    }));
  }

  async function versionCount(companyId: string, skillId: string) {
    const [{ value }] = await db
      .select({ value: sql<number>`count(*)::int` })
      .from(companySkillVersions)
      .where(and(eq(companySkillVersions.companyId, companyId), eq(companySkillVersions.companySkillId, skillId)));
    return Number(value ?? 0);
  }

  async function versionCountsBySkillIds(companyId: string, skillIds: string[]): Promise<Map<string, number>> {
    const uniqueIds = [...new Set(skillIds)];
    if (uniqueIds.length === 0) return new Map();
    const rows = await db
      .select({
        skillId: companySkillVersions.companySkillId,
        value: sql<number>`count(*)::int`,
      })
      .from(companySkillVersions)
      .where(and(
        eq(companySkillVersions.companyId, companyId),
        inArray(companySkillVersions.companySkillId, uniqueIds),
      ))
      .groupBy(companySkillVersions.companySkillId);
    return new Map(rows.map((row) => [row.skillId, Number(row.value ?? 0)]));
  }

  async function existingForkSummaries(
    companyId: string,
    sourceSkillId: string,
    actor?: SkillActor | null,
  ): Promise<CompanySkillForkSummary[]> {
    const rows = await db
      .select(selectCompanySkillColumns())
      .from(companySkills)
      .where(and(eq(companySkills.companyId, companyId), eq(companySkills.forkedFromSkillId, sourceSkillId)))
      .orderBy(desc(companySkills.updatedAt), asc(companySkills.name));
    if (rows.length === 0) return [];
    const counts = await versionCountsBySkillIds(companyId, rows.map((row) => row.id));
    return rows.map((row) => {
      const skill = toCompanySkill(row);
      return summarizeForkSkill(skill, actor, counts.get(skill.id) ?? 0);
    });
  }

  async function detail(companyId: string, id: string, actor?: SkillActor | null): Promise<CompanySkillDetail | null> {
    let skill = await getByRouteRef(companyId, id);
    if (!skill) {
      await ensureSkillInventoryCurrent(companyId);
      skill = await getByRouteRef(companyId, id);
    }
    if (!skill) return null;
    if (
      skill.sourceType === "local_path"
      && asString(skill.metadata?.sourceKind) !== "managed_local"
      && !isPaperclipBundledSkillKey(skill.key)
      && asString(skill.metadata?.sourceKind) !== "paperclip_bundled"
    ) {
      await reconcileLocalPathSkillSources(companyId, skill.id);
      invalidateSkillRequestCache(db, companyId);
      skill = await getById(companyId, skill.id);
      if (!skill) return null;
    }
    const [usedByAgents, versionWithInventory, existingForks, starred] = await Promise.all([
      usage(companyId, skill.key),
      skill.currentVersionId
        ? readVersionSummaryWithRow(companyId, skill.id, skill.currentVersionId).then(async (state) => ({
            summary: state?.summary ?? null,
            repositoryInventory: state?.row.repositorySnapshotId
              ? await packageRuntime.inventory(state.row)
              : null,
          }))
        : Promise.resolve({ summary: null, repositoryInventory: null }),
      existingForkSummaries(companyId, skill.id, actor),
      isStarredByActor(companyId, skill.id, actor),
    ]);
    const currentVersion = versionWithInventory.summary;
    const repositoryInventory = versionWithInventory.repositoryInventory;
    return enrichSkill(
      repositoryInventory ? { ...skill, fileInventory: repositoryInventory.map(({ path, kind }) => ({ path, kind })) } : skill,
      usedByAgents.length,
      usedByAgents,
      currentVersion,
      starred,
      existingForks,
    );
  }

  async function forkPrecheck(
    companyId: string,
    skillId: string,
    actor?: SkillActor | null,
  ): Promise<CompanySkillForkPrecheckResult | null> {
    await ensureSkillInventoryCurrent(companyId);
    const skill = await getById(companyId, skillId);
    if (!skill) return null;
    const usedByAgents = await usage(companyId, skill.key);
    return {
      skillId: skill.id,
      original: summarizeOriginalSkill(skill),
      agentUsageCount: usedByAgents.length,
      usedByAgents,
      existingForks: await existingForkSummaries(companyId, skill.id, actor),
    };
  }

  async function collectVersionFileInventory(
    companyId: string,
    skill: CompanySkill,
  ): Promise<CompanySkillVersionFileInventoryEntry[]> {
    if (skill.currentVersionId && (skill.sourceType !== "local_path" || skill.metadata?.skillSourceId || skill.metadata?.sourceKind === "paperclip_bundled")) {
      const version = await getCurrentVersion(skill);
      if (!version) throw notFound("Skill version not found");
      return runtimeVersionInventory(companyId, version);
    }
    const roots = projectRootsOnce(companyId, db);
    if (skill.sourceType === "local_path" && skill.sourceLocator) {
      const folder = (await skillFolder(skill, roots))!;
      return readSkillInventory(folder, await collectLocalSkillInventory(folder, inferLocalSkillInventoryMode(skill)), skill.markdown);
    }
    const out: CompanySkillVersionFileInventoryEntry[] = [];
    for (const entry of skill.fileInventory) {
      const detail = await readLoadedSkillFile(skill, entry.path, roots, db);
      if (!detail) continue;
      out.push({
        path: detail.path,
        kind: detail.kind,
        content: detail.content,
        ...(detail.encoding ? { encoding: detail.encoding } : {}),
        ...(detail.executable ? { executable: true } : {}),
      });
    }
    return out;
  }

  async function listVersions(companyId: string, skillId: string): Promise<CompanySkillVersionSummary[]> {
    const requestCache = currentSkillRequestLookupCache(db, options.actor);
    const cachedSkill = requestCache?.getById(companyId, skillId);
    const [exists, rows] = await Promise.all([
      cachedSkill
        ? Promise.resolve(true)
        : visibility().condition(companyId).then((condition) =>
            skillExistsForCompany(db, companyId, skillId, condition)),
      db
        .select({ ...skillVersionMetadataColumns, inlineFileInventory: inlineVersionFileInventorySql })
        .from(companySkillVersions)
        .where(and(eq(companySkillVersions.companyId, companyId), eq(companySkillVersions.companySkillId, skillId)))
        .orderBy(desc(companySkillVersions.revisionNumber)),
    ]);
    if (!exists) throw notFound("Skill not found");
    if (rows.length === 0) return [];
    const packageVersionIdsToPrefetch = rows
      .filter((row) => Boolean(row.packageSnapshotId) && !row.packageFileMap)
      .map((row) => row.id);
    const summarizeRow = async (selected: (typeof rows)[number]): Promise<CompanySkillVersionSummary> => {
      const { inlineFileInventory, ...row } = selected;
      return versionSummaryFromRow(row, inlineFileInventory);
    };
    if (packageVersionIdsToPrefetch.length === 0) {
      return Promise.all(rows.map(summarizeRow));
    }
    return withSkillPackageReadScope(db, async () => {
      if (packageVersionIdsToPrefetch.length >= 2) {
        await packageReader.prefetch(companyId, packageVersionIdsToPrefetch);
      }
      return mapWithConcurrency(rows, LIST_VERSIONS_SUMMARY_CONCURRENCY, summarizeRow);
    });
  }

  async function createVersion(
    companyId: string,
    skillId: string,
    input: CompanySkillVersionCreateRequest = {},
    actor: SkillActor | null = null,
    options: CreateVersionOptions = {},
  ): Promise<CompanySkillVersion> {
    if (!options.skipInventoryRefresh) await ensureSkillInventoryCurrent(companyId);
    const skill = options.skill ?? await getById(companyId, skillId, options.database);
    if (!skill) throw notFound("Skill not found");
    if (skill.sourceType === "managed" && !options.database && !options.release) {
      const selectedId = input.sourceVersionId ?? skill.currentVersionId;
      if (!selectedId) throw unprocessable("Managed skill has no committed version.");
      const { files } = await managedContent.read(companyId, skillId, selectedId);
      const inventory = options.fileInventory ?? files;
      const candidate = await managedContent.prepare(companyId, inventory);
      const markdown = inventory.find(file => file.path === "SKILL.md")!.content;
      const parsed = parseFrontmatterMarkdown(markdown);
      const saved = await managedContent.publish(skill, candidate, {
        markdown, name: asString(parsed.frontmatter.name) ?? skill.name,
        description: asString(parsed.frontmatter.description) ?? skill.description,
        fileInventory: serializeFileInventory(inventory), trustLevel: deriveTrustLevel(inventory),
        ...readSkillStoreMetadata(parsed.frontmatter, skill.metadata),
      }, actor, { ...options.publication, expectedVersionId: input.expectedVersionId, label: input.label,
        validate: async tx => {
          await visibility(tx).assertSkill(companyId, skillId);
          await options.publication?.validate?.(tx);
        },
      });
      return { ...toCompanySkillVersion(saved.version), fileInventory: inventory };
    }
    if (input.sourceVersionId) throw unprocessable("Only Paperclip-managed skills can restore a saved version.");
    const fileInventory = serializeVersionFileInventory(
      options.fileInventory ?? await collectVersionFileInventory(companyId, skill),
    );
    const previousVersion = options.fileInventory === undefined && skill.currentVersionId ? await readVersionMetadata(companyId, skill.id, skill.currentVersionId) : null;
    // Shipped release rows retain their existing validation contract. All user
    // snapshots use the package store; source imports prepare before their transaction.
    let packageFileMap = options.packageFileMap ?? null;
    const preparePackage = async (store: ReturnType<typeof skillPackageStore>) => {
      const id = await store.prepare(companyId, fileInventory);
      packageFileMap = skillVersionFileMap(fileInventory);
      return id;
    };
    const packageSnapshotId = options.packageSnapshotId ?? (options.release || !skillPackageStorageEnabled() ? null : options.database
      ? await withDedicatedDbConnection(packageDb, connection => preparePackage(skillPackageStore(connection)))
      : await preparePackage(packages));
    if (options.packageSnapshotId) {
      const metadata = new Map(fileInventory.map(file => [file.path, file]));
      packageFileMap = (packageFileMap ?? fileInventory.map(file => ({ path: file.path, kind: file.kind, sourcePath: file.path })))
        .map(file => ({ ...file, encoding: metadata.get(file.path)?.encoding ?? "utf8" }));
    }
    const persist = async (tx: DbOrTransaction) => {
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.skillPackages);
      await notifySkillVersionRetention(tx, companyId);
      await tx.execute(sql`
        select ${companySkills.id}
        from ${companySkills}
        where ${companySkills.id} = ${skillId}
          and ${companySkills.companyId} = ${companyId}
        for update
      `);
      if (options.release) {
        const [existing] = await tx.select().from(companySkillVersions).where(and(
          eq(companySkillVersions.companyId, companyId), eq(companySkillVersions.companySkillId, skillId),
          eq(companySkillVersions.releaseId, options.release.id))).limit(1);
        if (existing) {
          assertBundledSkillReleaseInventory(options.release.id, bundledSkillReleaseInventoryHash(fileInventory), existing);
          return existing;
        }
      }
      // File edits already own the skill lock when a dedicated connection saves
      // their package. Never hold a package lock while waiting for that skill.
      if (packageSnapshotId) {
        const [saved] = await tx.select({ storage: companySkillRepositorySnapshots.storage })
          .from(companySkillRepositorySnapshots).where(and(eq(companySkillRepositorySnapshots.companyId, companyId),
            eq(companySkillRepositorySnapshots.id, packageSnapshotId))).for("update");
        if (!saved?.storage) throw conflict("Skill package changed during publication; retry the operation.");
      }
      const [{ nextRevision }] = await tx
        .select({
          nextRevision: sql<number>`coalesce(max(${companySkillVersions.revisionNumber}), 0) + 1`,
        })
        .from(companySkillVersions)
        .where(and(eq(companySkillVersions.companyId, companyId), eq(companySkillVersions.companySkillId, skillId)));
      const row = await tx
        .insert(companySkillVersions)
        .values({
          companyId,
          companySkillId: skillId,
          repositorySnapshotId: options.repositorySnapshotId ?? previousVersion?.repositorySnapshotId ?? null,
          repositorySkillPath: options.repositorySkillPath ?? previousVersion?.repositorySkillPath ?? null,
          packageSnapshotId,
          migrationAt: packageSnapshotId || options.release ? null : new Date(),
          packageFileMap,
          revisionNumber: Number(nextRevision ?? 1),
          label: input.label?.trim() || null,
          releaseId: options.release?.id ?? null,
          releaseName: options.release?.name ?? null,
          releasedAt: options.release?.releasedAt ?? null,
          fileInventory: packageSnapshotId ? [] : fileInventory,
          authorAgentId: actor?.type === "agent" ? actor.agentId ?? null : null,
          authorUserId: actor?.type === "user" ? actor.userId ?? null : null,
        })
        .returning()
        .then((rows) => rows[0] ?? null);
      if (!row) return null;
      if (options.updateCurrentVersion !== false) {
        await tx
          .update(companySkills)
          .set({ currentVersionId: row.id, updatedAt: new Date() })
          .where(and(eq(companySkills.id, skillId), eq(companySkills.companyId, companyId)));
      }
      return row;
    };
    const versionRow = options.database ? await persist(options.database) : await db.transaction(persist);
    if (!versionRow) throw notFound("Failed to persist skill version");
    invalidateCompanySkillInventoryFreshness(db, companyId);
    return toCompanySkillVersion({ ...versionRow, fileInventory });
  }

  async function refreshStarCount(companyId: string, skillId: string) {
    const [{ value }] = await db
      .select({ value: sql<number>`count(*)::int` })
      .from(companySkillStars)
      .where(and(eq(companySkillStars.companyId, companyId), eq(companySkillStars.companySkillId, skillId)));
    const starCount = Number(value ?? 0);
    await db
      .update(companySkills)
      .set({ starCount, updatedAt: new Date() })
      .where(and(eq(companySkills.id, skillId), eq(companySkills.companyId, companyId)));
    invalidateCompanySkillInventoryFreshness(db, companyId);
    return starCount;
  }

  function actorStarClause(actor: SkillActor) {
    if (actor.type === "agent" && actor.agentId) return eq(companySkillStars.agentId, actor.agentId);
    if (actor.type === "user" && actor.userId) return eq(companySkillStars.userId, actor.userId);
    throw unprocessable("Skill stars require an agent or user actor.");
  }

  async function starSkill(companyId: string, skillId: string, actor: SkillActor) {
    const skill = await getById(companyId, skillId);
    if (!skill) throw notFound("Skill not found");
    const existing = await db
      .select({ id: companySkillStars.id })
      .from(companySkillStars)
      .where(and(eq(companySkillStars.companyId, companyId), eq(companySkillStars.companySkillId, skillId), actorStarClause(actor)))
      .then((rows) => rows[0] ?? null);
    if (!existing) {
      await db.insert(companySkillStars).values({
        companyId,
        companySkillId: skillId,
        agentId: actor.type === "agent" ? actor.agentId ?? null : null,
        userId: actor.type === "user" ? actor.userId ?? null : null,
      });
    }
    return { skillId, starred: true, starCount: await refreshStarCount(companyId, skillId) };
  }

  async function unstarSkill(companyId: string, skillId: string, actor: SkillActor) {
    const skill = await getById(companyId, skillId);
    if (!skill) throw notFound("Skill not found");
    await db
      .delete(companySkillStars)
      .where(and(eq(companySkillStars.companyId, companyId), eq(companySkillStars.companySkillId, skillId), actorStarClause(actor)));
    return { skillId, starred: false, starCount: await refreshStarCount(companyId, skillId) };
  }

  async function listComments(companyId: string, skillId: string): Promise<CompanySkillComment[]> {
    const skill = await getById(companyId, skillId);
    if (!skill) throw notFound("Skill not found");
    const rows = await db
      .select()
      .from(companySkillComments)
      .where(and(
        eq(companySkillComments.companyId, companyId),
        eq(companySkillComments.companySkillId, skillId),
        isNull(companySkillComments.deletedAt),
      ))
      .orderBy(asc(companySkillComments.createdAt));
    return rows.map((row) => toCompanySkillComment(row));
  }

  async function createComment(
    companyId: string,
    skillId: string,
    input: CompanySkillCommentCreateRequest,
    actor: SkillActor,
  ): Promise<CompanySkillComment> {
    const skill = await getById(companyId, skillId);
    if (!skill) throw notFound("Skill not found");
    if (input.parentCommentId) {
      const parent = await db
        .select({ id: companySkillComments.id })
        .from(companySkillComments)
        .where(and(
          eq(companySkillComments.companyId, companyId),
          eq(companySkillComments.companySkillId, skillId),
          eq(companySkillComments.id, input.parentCommentId),
          isNull(companySkillComments.deletedAt),
        ))
        .then((rows) => rows[0] ?? null);
      if (!parent) throw notFound("Parent comment not found");
    }
    const row = await db
      .insert(companySkillComments)
      .values({
        companyId,
        companySkillId: skillId,
        parentCommentId: input.parentCommentId ?? null,
        authorAgentId: actor.type === "agent" ? actor.agentId ?? null : null,
        authorUserId: actor.type === "user" ? actor.userId ?? null : null,
        body: input.body,
      })
      .returning()
      .then((rows) => rows[0] ?? null);
    if (!row) throw notFound("Failed to persist skill comment");
    return toCompanySkillComment(row);
  }

  function assertCanMutateComment(comment: CompanySkillComment, actor: SkillActor) {
    if (actor.type === "user") return;
    if (actor.type === "agent" && actor.agentId && comment.authorAgentId === actor.agentId) return;
    throw unprocessable("Only the comment author or a user can modify this skill comment.");
  }

  async function updateComment(
    companyId: string,
    skillId: string,
    commentId: string,
    input: CompanySkillCommentUpdateRequest,
    actor: SkillActor,
  ): Promise<CompanySkillComment> {
    const existing = await db
      .select()
      .from(companySkillComments)
      .where(and(
        eq(companySkillComments.companyId, companyId),
        eq(companySkillComments.companySkillId, skillId),
        eq(companySkillComments.id, commentId),
        isNull(companySkillComments.deletedAt),
      ))
      .then((rows) => rows[0] ?? null);
    if (!existing) throw notFound("Skill comment not found");
    const comment = toCompanySkillComment(existing);
    assertCanMutateComment(comment, actor);
    const row = await db
      .update(companySkillComments)
      .set({ body: input.body, updatedAt: new Date() })
      .where(and(
        eq(companySkillComments.companyId, companyId),
        eq(companySkillComments.companySkillId, skillId),
        eq(companySkillComments.id, commentId),
        isNull(companySkillComments.deletedAt),
      ))
      .returning()
      .then((rows) => rows[0] ?? null);
    if (!row) throw notFound("Skill comment not found");
    return toCompanySkillComment(row);
  }

  async function deleteComment(
    companyId: string,
    skillId: string,
    commentId: string,
    actor: SkillActor,
  ): Promise<CompanySkillComment> {
    const existing = await db
      .select()
      .from(companySkillComments)
      .where(and(
        eq(companySkillComments.companyId, companyId),
        eq(companySkillComments.companySkillId, skillId),
        eq(companySkillComments.id, commentId),
        isNull(companySkillComments.deletedAt),
      ))
      .then((rows) => rows[0] ?? null);
    if (!existing) throw notFound("Skill comment not found");
    const comment = toCompanySkillComment(existing);
    assertCanMutateComment(comment, actor);
    const row = await db
      .update(companySkillComments)
      .set({ deletedAt: new Date(), updatedAt: new Date() })
      .where(and(
        eq(companySkillComments.companyId, companyId),
        eq(companySkillComments.companySkillId, skillId),
        eq(companySkillComments.id, commentId),
        isNull(companySkillComments.deletedAt),
      ))
      .returning()
      .then((rows) => rows[0] ?? null);
    if (!row) throw notFound("Skill comment not found");
    return toCompanySkillComment(row);
  }

  async function planSkillReassignments(
    companyId: string,
    source: CompanySkill,
    forkKey: string,
    reassignAgentIds: string[] | undefined,
  ): Promise<PlannedSkillReassignment[]> {
    const requestedAgentIds = Array.from(new Set(reassignAgentIds ?? []));
    if (requestedAgentIds.length === 0) return [];

    const skills = await listReferenceTargets(companyId);
    const agentRows = await agents.list(companyId, { includeTerminated: true });
    const byId = new Map(agentRows.map((agent) => [agent.id, agent]));
    const missingAgentIds = requestedAgentIds.filter((agentId) => !byId.has(agentId));
    if (missingAgentIds.length > 0) {
      throw notFound(`Agent not found for skill reassignment: ${missingAgentIds.join(", ")}`);
    }

    return requestedAgentIds.map((agentId) => {
      const agent = byId.get(agentId)!;
      if (agent.companyId !== companyId) {
        throw unprocessable("Cannot reassign a skill for an agent in another company.", { agentId });
      }
      const adapterConfig = agent.adapterConfig as Record<string, unknown>;
      const desiredEntries = resolveDesiredSkillEntries(skills, adapterConfig);
      const hasSource = desiredEntries.some((entry) => entry.key === source.key);
      if (!hasSource) {
        throw unprocessable(`Agent "${agent.name}" does not currently use skill "${source.name}".`, {
          agentId,
          skillId: source.id,
          skillKey: source.key,
        });
      }
      return {
        agentId,
        reassignment: {
          agentId,
          previousSkillKey: source.key,
          nextSkillKey: forkKey,
        },
      };
    });
  }

  async function applySkillReassignments(
    companyId: string,
    source: CompanySkill,
    forkKey: string,
    planned: PlannedSkillReassignment[],
    database: Db = db,
  ): Promise<CompanySkillForkReassignment[]> {
    if (planned.length === 0) return [];
    const skills = await listReferenceTargets(companyId, database);
    await database.transaction(async (tx) => {
      for (const item of [...planned].sort((a, b) => a.agentId.localeCompare(b.agentId))) {
        const row = await tx
          .select({
            id: agentsTable.id,
            name: agentsTable.name,
            adapterConfig: agentsTable.adapterConfig,
          })
          .from(agentsTable)
          .where(and(eq(agentsTable.companyId, companyId), eq(agentsTable.id, item.agentId)))
          .for("update")
          .then((rows) => rows[0] ?? null);
        if (!row) throw notFound(`Agent not found for skill reassignment: ${item.agentId}`);
        const adapterConfig = row.adapterConfig as Record<string, unknown>;
        const desiredEntries = resolveDesiredSkillEntries(skills, adapterConfig);
        const hasSource = desiredEntries.some((entry) => entry.key === source.key);
        if (!hasSource) {
          throw unprocessable(`Agent "${row.name}" does not currently use skill "${source.name}".`, {
            agentId: item.agentId,
            skillId: source.id,
            skillKey: source.key,
          });
        }
        const nextEntries = desiredEntries.map((entry) =>
          entry.key === source.key
            ? { key: forkKey, versionId: null }
            : entry
        );
        const updated = await updateAgentConfigurationInTransaction(tx as unknown as Db, item.agentId, {
          adapterConfig: writePaperclipSkillSyncPreference(adapterConfig, nextEntries),
        }, { allowPendingApprovalConfigUpdate: true });
        if (!updated) throw notFound(`Agent not found for skill reassignment: ${item.agentId}`);
      }
    });
    invalidateCompanySkillInventoryFreshness(db, companyId);
    return planned.map((item) => item.reassignment);
  }

  async function forkSkill(
    companyId: string,
    skillId: string,
    input: CompanySkillForkRequest = {},
    actor: SkillActor | null = null,
    publication: SkillContentPublication = {},
  ): Promise<CompanySkillForkResult> {
    await ensureSkillInventoryCurrent(companyId);
    const source = await getById(companyId, skillId);
    if (!source) throw notFound("Skill not found");
    if (source.accessSourceId && input.sharingScope === "public_link") throw forbidden("Project skills cannot be published through a public link.");
    const existing = await db.select({ slug: companySkills.slug }).from(companySkills)
      .where(eq(companySkills.companyId, companyId));
    const usedSlugs = new Set(existing.map((skill) => normalizeSkillSlug(skill.slug) ?? skill.slug));
    const forkSlug = uniqueSkillSlug(normalizeSkillSlug(input.slug ?? `${source.slug}-fork`) ?? `${source.slug}-fork`, usedSlugs);
    const forkName = input.name?.trim() || `${source.name} Fork`;
    const forkKey = `company/${companyId}/${forkSlug}`;
    const plannedReassignments = await planSkillReassignments(companyId, source, forkKey, input.reassignAgentIds);
    let reassignments: CompanySkillForkReassignment[] = [];
    const forked = await createLocalSkill(companyId, {
      name: forkName, slug: forkSlug, forkedFromSkillId: source.id, sharingScope: input.sharingScope ?? "company",
    }, actor, { ...publication, afterPublish: async (tx, row, version) => {
      reassignments = await applySkillReassignments(companyId, source, forkKey, plannedReassignments, tx as unknown as Db);
      await publication.afterPublish?.(tx, row, version);
    } });
    return { skill: forked, original: summarizeOriginalSkill(source), reassignments };
  }

  async function renameSkill(
    companyId: string,
    skillId: string,
    input: CompanySkillRenameRequest,
    publication: SkillContentPublication = {},
  ): Promise<CompanySkillRenameResult> {
    await ensureSkillInventoryCurrent(companyId);
    const base = await getById(companyId, skillId);
    if (!base) throw notFound("Skill not found");
    if (base.sourceType === "managed") {
      if (!base.currentVersionId) throw unprocessable("Managed skill has no committed version.");
      const newName = input.name.trim();
      const newSlug = normalizeSkillSlug(input.slug ?? null) ?? normalizeSkillSlug(newName);
      if (!newName || !newSlug) throw unprocessable("Skill name must contain at least one letter or number.");
      const newKey = `company/${companyId}/${newSlug}`;
      const { files } = await managedContent.read(companyId, skillId, base.currentVersionId);
      const markdown = rewriteFrontmatterName(files.find(file => file.path === "SKILL.md")!.content, newName);
      const candidate = await managedContent.prepare(companyId,
        files.map(file => file.path === "SKILL.md" ? { ...file, content: markdown } : file));
      const references = await listReferenceTargets(companyId);
      const reassignments: CompanySkillForkReassignment[] = [];
      const saved = await managedContent.publish(base, candidate, {
        name: newName, slug: newSlug, key: newKey, markdown,
      }, null, { ...publication, expectedVersionId: input.expectedVersionId, reuseCurrentVersion: true,
        validate: async tx => {
          await visibility(tx).assertSkill(companyId, skillId);
          await publication.validate?.(tx);
          const [collision] = await tx.select({ id: companySkills.id, slug: companySkills.slug }).from(companySkills).where(and(
            eq(companySkills.companyId, companyId), or(eq(companySkills.slug, newSlug), eq(companySkills.key, newKey)), ne(companySkills.id, skillId)));
          if (collision) throw conflict(`A company skill with slug "${newSlug}" already exists.`,
            collision.slug === newSlug ? { conflict: "slug", slug: newSlug } : { conflict: "key", key: newKey });
        },
        afterPublish: async (tx, row, version) => {
          const rows = await tx.select({ id: agentsTable.id, adapterConfig: agentsTable.adapterConfig }).from(agentsTable)
            .where(eq(agentsTable.companyId, companyId)).orderBy(asc(agentsTable.id)).for("update");
          for (const row of rows) {
            const config = row.adapterConfig as Record<string, unknown>;
            const entries = resolveDesiredSkillEntries(references, config);
            if (!entries.some(entry => entry.key === base.key)) continue;
            const next = entries.map(entry => entry.key === base.key ? { ...entry, key: newKey } : entry);
            await updateAgentConfigurationInTransaction(tx as unknown as Db, row.id, {
              adapterConfig: writePaperclipSkillSyncPreference(config, next),
            }, { allowPendingApprovalConfigUpdate: true });
            reassignments.push({ agentId: row.id, previousSkillKey: base.key, nextSkillKey: newKey });
          }
          await publication.afterPublish?.(tx, row, version);
        },
      });
      invalidateCompanySkillInventoryFreshness(db, companyId);
      return { skill: toCompanySkill(saved.skill), previousName: base.name, previousSlug: base.slug, previousKey: base.key, reassignments };
    }
    const managedRoot = resolveManagedSkillsRoot(companyId);
    let result: CompanySkillRenameResult | undefined;
    let restoreSource: (() => Promise<void>) | undefined;
    // Cache lifecycle locks always precede name locks, as in deletion.
    await removeRuntimeSkillCache(managedRoot, skillId, async () => {
      try {
        result = await withSkillFileMutation(companyId, skillId, async (skill, tx) => {
          if (!isPaperclipManagedRenameTarget(skill)) {
            throw unprocessable(
              "Only Paperclip-managed skills can be renamed. Catalog, external, project-scanned, and unmanaged local skills are read-only.",
              { skillId: skill.id, sourceType: skill.sourceType, sourceKind: getSkillMeta(skill).sourceKind ?? null },
            );
          }

          const newName = input.name.trim();
          if (!newName) throw unprocessable("Skill name is required.");
          const newSlug = normalizeSkillSlug(input.slug ?? null) ?? normalizeSkillSlug(newName);
          if (!newSlug) {
            throw unprocessable("Skill name must contain at least one letter or number to derive a slug.");
          }
          const newKey = `company/${companyId}/${newSlug}`;

          const previousName = skill.name;
          const previousSlug = skill.slug;
          const previousKey = skill.key;

          // Normalized no-op: nothing changes, so skip all filesystem/DB work.
          if (newName === previousName && newSlug === previousSlug && newKey === previousKey) {
            return { skill, previousName, previousSlug, previousKey, reassignments: [] };
          }

          // Authoritative conflict detection against slug and key within the company.
          if (newSlug !== previousSlug || newKey !== previousKey) {
            const existing = await listFull(companyId);
            for (const other of existing) {
              if (other.id === skill.id) continue;
              if ((normalizeSkillSlug(other.slug) ?? other.slug) === newSlug) {
                throw conflict(`A company skill with slug "${newSlug}" already exists.`, {
                  conflict: "slug",
                  slug: newSlug,
                });
              }
              if (other.key === newKey) {
                throw conflict(`A company skill with key "${newKey}" already exists.`, {
                  conflict: "key",
                  key: newKey,
                });
              }
            }
          }

          const oldDir = normalizeSkillDirectory(skill)!;
          const newDir = path.resolve(managedRoot, newSlug);
          const directoryMoved = newDir !== oldDir;

          if (directoryMoved && (await statPath(newDir))) {
            throw conflict(`A managed skill directory already exists at ${newDir}.`, { conflict: "directory" });
          }

          // Plan agent reassignments from the old key to the new key, preserving each
          // pinned versionId. Resolve against the pre-rename reference targets so the
          // old key still maps cleanly.
          const referenceSkills = await listReferenceTargets(companyId);
          const agentRows = await agents.list(companyId, { includeTerminated: true });
          const plannedReassignments: CompanySkillForkReassignment[] = agentRows
            .filter((agent) =>
              resolveDesiredSkillEntries(referenceSkills, agent.adapterConfig as Record<string, unknown>)
                .some((entry) => entry.key === previousKey))
            .map((agent) => ({ agentId: agent.id, previousSkillKey: previousKey, nextSkillKey: newKey }));

          // Reversible filesystem stage: capture the original SKILL.md so a failed DB
          // transaction can be rolled back to the pre-rename on-disk state.
          const originalMarkdown = await fs.readFile(path.join(oldDir, "SKILL.md"), "utf8").catch(() => null);
          const rewrittenMarkdown = rewriteFrontmatterName(originalMarkdown ?? skill.markdown, newName);
          let movedDir = false;
          restoreSource = async () => {
            if (originalMarkdown !== null) {
              await fs.writeFile(path.join(movedDir ? newDir : oldDir, "SKILL.md"), originalMarkdown, "utf8").catch(() => {});
            }
            if (movedDir) await fs.rename(newDir, oldDir).catch(() => {});
            restoreSource = undefined;
          };
          try {
            if (directoryMoved) {
              await fs.mkdir(path.dirname(newDir), { recursive: true });
              await fs.rename(oldDir, newDir);
              movedDir = true;
            }
            if (originalMarkdown !== null) {
              if (rewrittenMarkdown !== originalMarkdown) {
                await fs.writeFile(path.join(newDir, "SKILL.md"), rewrittenMarkdown, "utf8");
              }
            }

            const updated = await tx
              .update(companySkills)
              .set({
                name: newName,
                slug: newSlug,
                key: newKey,
                sourceLocator: newDir,
                markdown: rewrittenMarkdown,
                updatedAt: new Date(),
              })
              .where(and(eq(companySkills.id, skill.id), eq(companySkills.companyId, companyId)))
              .returning({ id: companySkills.id })
              .then((rows) => rows[0] ?? null);
            if (!updated) throw notFound("Skill not found");

            for (const item of plannedReassignments) {
              const row = await tx
                .select({ id: agentsTable.id, adapterConfig: agentsTable.adapterConfig })
                .from(agentsTable)
                .where(and(eq(agentsTable.companyId, companyId), eq(agentsTable.id, item.agentId)))
                .for("update")
                .then((rows) => rows[0] ?? null);
              if (!row) continue;
              const adapterConfig = row.adapterConfig as Record<string, unknown>;
              const nextEntries = resolveDesiredSkillEntries(referenceSkills, adapterConfig).map((entry) =>
                entry.key === previousKey
                  ? { key: newKey, versionId: entry.versionId ?? null }
                  : entry);
              await updateAgentConfigurationInTransaction(tx as unknown as Db, item.agentId, {
                adapterConfig: writePaperclipSkillSyncPreference(adapterConfig, nextEntries),
              }, { allowPendingApprovalConfigUpdate: true });
            }
          } catch (error) {
            // Restore while the name locks are still held.
            await restoreSource?.();
            throw error;
          }

          const renamed = await getById(companyId, skill.id, tx);
          if (!renamed) throw notFound("Renamed skill not found");
          return { skill: renamed, previousName, previousSlug, previousKey, reassignments: plannedReassignments };
        }, [normalizeSkillSlug(input.slug ?? null) ?? normalizeSkillSlug(input.name) ?? ""]);
      } catch (error) {
        await restoreSource?.();
        throw error;
      }
      restoreSource = undefined;
      // Database commit is complete; do not report cache cleanup as a failed rename.
      if (result) {
        await fs.rm(path.resolve(managedRoot, "__runtime__", buildSkillRuntimeName(result.previousKey, result.previousSlug)),
          { recursive: true, force: true }).catch((error) => {
          logger.warn({ err: error, companyId, skillId }, "Skill renamed; obsolete runtime cache cleanup failed");
        });
      }
    });
    invalidateCompanySkillInventoryFreshness(db, companyId);
    return result!;
  }

  async function updateStatus(companyId: string, skillId: string): Promise<CompanySkillUpdateStatus | null> {
    await ensureSkillInventoryCurrent(companyId);
    const skill = await getById(companyId, skillId);
    if (!skill) return null;
    const audit = skill.sourceType === "catalog" || skill.sourceType === "local_path"
      ? (skill.currentVersionId && skill.sourceType === "catalog" ? await auditSkill(companyId, skill.id) : await auditInstalledSkillBytes(skill, true, await skillFolder(skill, projectRootsOnce(companyId, db))))
      : null;
    const metadata = getSkillMeta(skill);
    const statusMeta = {
      installedHash: audit?.installedHash ?? asString(metadata.installedHash),
      originHash: audit?.originHash ?? asString(metadata.originHash),
      userModifiedAt: audit && audit.originHash && audit.installedHash !== audit.originHash
        ? asString(metadata.userModifiedAt) ?? audit.scannedAt
        : audit && audit.originHash
          ? null
        : asString(metadata.userModifiedAt),
      updateHoldReason: (audit?.verdict === "fail"
        ? "audit_hard_stop"
        : audit && audit.originHash && audit.installedHash !== audit.originHash
          ? "local_modifications"
          : audit && audit.originHash
            ? null
          : asString(metadata.updateHoldReason)) as CompanySkillUpdateHoldReason | null,
      auditVerdict: audit?.verdict ?? (asString(metadata.auditVerdict) as CompanySkillAuditVerdict | null),
      auditCodes: audit?.codes ?? (Array.isArray(metadata.auditCodes) ? metadata.auditCodes.map(String) : []),
    };

    if (skill.sourceType === "catalog") {
      const catalogId = asString(metadata.catalogId);
      if (!catalogId) {
        return {
          supported: false,
          reason: "This catalog skill does not have enough metadata to track updates.",
          trackingRef: null,
          currentRef: skill.sourceRef ?? statusMeta.originHash,
          latestRef: null,
          hasUpdate: false,
          ...statusMeta,
        };
      }
      const catalogSkill = resolveCatalogSkillIfPresent(catalogId);
      if (!catalogSkill) {
        return {
          supported: false,
          reason: "Catalog entry is no longer available in the shipped manifest.",
          trackingRef: catalogId,
          currentRef: skill.sourceRef ?? statusMeta.originHash,
          latestRef: null,
          hasUpdate: false,
          ...statusMeta,
        };
      }
      return {
        supported: true,
        reason: null,
        trackingRef: catalogSkill.id,
        currentRef: skill.sourceRef ?? statusMeta.originHash,
        latestRef: catalogSkill.contentHash,
        hasUpdate: catalogSkill.contentHash !== (skill.sourceRef ?? statusMeta.originHash),
        ...statusMeta,
      };
    }

    if (skill.sourceType !== "github" && skill.sourceType !== "skills_sh") {
      return {
        supported: false,
        reason: "Only GitHub-managed skills support update checks.",
        trackingRef: null,
        currentRef: skill.sourceRef ?? null,
        latestRef: null,
        hasUpdate: false,
        ...statusMeta,
      };
    }

    const owner = asString(metadata.owner);
    const repo = asString(metadata.repo);
    const trackingRef = asString(metadata.trackingRef) ?? asString(metadata.ref);
    if (!owner || !repo || !trackingRef) {
      return {
        supported: false,
        reason: "This GitHub skill does not have enough metadata to track updates.",
        trackingRef: trackingRef ?? null,
        currentRef: skill.sourceRef ?? null,
        latestRef: null,
        hasUpdate: false,
        ...statusMeta,
      };
    }

    const hostname = asString(metadata.hostname) || "github.com";
    const apiBase = gitHubApiBase(hostname);
    const latestRef = await resolveGitHubCommitSha(owner, repo, trackingRef, apiBase);
    return {
      supported: true,
      reason: null,
      trackingRef,
      currentRef: skill.sourceRef ?? null,
      latestRef,
      hasUpdate: latestRef !== (skill.sourceRef ?? null),
      ...statusMeta,
    };
  }

  async function readFile(companyId: string, skillId: string, relativePath: string): Promise<CompanySkillFileDetail | null> {
    let skill = await getById(companyId, skillId);
    if (!skill) {
      await ensureSkillInventoryCurrent(companyId);
      skill = await getById(companyId, skillId);
    }
    if (!skill) return null;

    return readLoadedSkillFile(skill, relativePath, projectRootsOnce(companyId, db), db);
  }

  async function readLoadedSkillFile(skill: CompanySkill, relativePath: string, roots: () => Promise<string[]>, database: DbOrTransaction): Promise<CompanySkillFileDetail> {
    const normalizedPath = normalizePortablePath(relativePath || "SKILL.md");
    if (skill.currentVersionId && (skill.sourceType !== "local_path" || skill.metadata?.skillSourceId || skill.metadata?.sourceKind === "paperclip_bundled")) {
      const version = await readVersionMetadata(skill.companyId, skill.id, skill.currentVersionId);
      let file: CompanySkillVersionFileInventoryEntry | undefined;
      if (version) {
        file = await packageReader.readVersionFile(version, normalizedPath);
        if (!file && version.repositorySnapshotId && version.repositorySkillPath) {
          file = (await runtimeVersionInventory(skill.companyId, toCompanySkillVersion(version))).find(file => file.path === normalizedPath);
        }
      }
      if (!file) throw notFound("Installed skill snapshot is missing a file.");
      return { ...file, skillId: skill.id, versionId: skill.currentVersionId,
        language: file.encoding === "base64" ? null : inferLanguageFromPath(normalizedPath),
        markdown: file.encoding !== "base64" && isMarkdownPath(normalizedPath),
        editable: deriveSkillSourceInfo(skill).editable && file.encoding !== "base64" };
    }
    if (skill.sourceType === "managed") throw unprocessable("Managed skill has no committed version.");
    const folder = await skillFolder(skill, roots);
    if (folder) await assertSkillPathInside(folder, normalizedPath);
    const fileEntry = skill.fileInventory.find((entry) => entry.path === normalizedPath);
    if (!fileEntry) throw notFound("Skill file not found");
    const source = deriveSkillSourceInfo(skill);
    let content = "";

    if (skill.sourceType === "local_path" || skill.sourceType === "catalog") {
      const disk = folder ? await readSkillFolderFile(folder, normalizedPath).catch((error) => {
        if (isOutsideFolderError(error)) throw skillFileLinkError(error);
        return null;
      }) : null;
      if (disk) {
        await keepRealDirectory(skill, folder!, database);
        const file = snapshotFile(normalizedPath, fileEntry.kind, disk.bytes, Boolean(disk.mode & 0o111));
        return { ...file, skillId: skill.id, versionId: skill.currentVersionId, language: file.encoding === "base64" ? null : inferLanguageFromPath(normalizedPath),
          markdown: file.encoding !== "base64" && isMarkdownPath(normalizedPath), editable: source.editable && file.encoding !== "base64" };
      } else if (normalizedPath === "SKILL.md") {
        content = skill.markdown;
      } else {
        throw notFound("Skill file is unavailable: the skill source directory is missing.");
      }
    } else if (skill.sourceType === "github" || skill.sourceType === "skills_sh") {
      const metadata = getSkillMeta(skill);
      const owner = asString(metadata.owner);
      const repo = asString(metadata.repo);
      const hostname = asString(metadata.hostname) || "github.com";
      const ref = skill.sourceRef ?? asString(metadata.ref) ?? "main";
      const rawRepoSkillDir = typeof metadata.repoSkillDir === "string" ? metadata.repoSkillDir.trim() : null;
      // An explicit "."/"" repoSkillDir means SKILL.md lives at the repo root;
      // only fall back to the slug subdirectory when metadata is absent.
      const repoSkillDir = typeof metadata.repoSkillDir === "string"
        ? normalizeGitHubSkillDirectory(rawRepoSkillDir, "")
        : normalizeGitHubSkillDirectory(rawRepoSkillDir, skill.slug);
      if (!owner || !repo) {
        throw unprocessable("Skill source metadata is incomplete.");
      }
      const repoPath = normalizePortablePath(path.posix.join(repoSkillDir, normalizedPath));
      try {
        content = await fetchText(resolveRawGitHubUrl(hostname, owner, repo, ref, repoPath));
      } catch (error) {
        if (normalizedPath === "SKILL.md" && skill.markdown) {
          content = skill.markdown;
        } else {
          throw error;
        }
      }
    } else if (skill.sourceType === "url") {
      if (normalizedPath !== "SKILL.md") {
        throw notFound("This skill source only exposes SKILL.md");
      }
      content = skill.markdown;
    } else {
      throw unprocessable("Unsupported skill source.");
    }

    return {
      skillId: skill.id,
      versionId: skill.currentVersionId,
      path: normalizedPath,
      kind: fileEntry.kind,
      content,
      language: inferLanguageFromPath(normalizedPath),
      markdown: isMarkdownPath(normalizedPath),
      editable: source.editable,
    };
  }

  async function updateSkill(
    companyId: string,
    skillId: string,
    input: CompanySkillUpdateRequest = {},
  ): Promise<CompanySkill> {
    await ensureSkillInventoryCurrent(companyId);
    const skill = await getById(companyId, skillId);
    if (!skill) throw notFound("Skill not found");

    if (skill.accessSourceId && input.sharingScope === "public_link") throw forbidden("Project skills cannot be published through a public link.");
    const sharingScope = Object.prototype.hasOwnProperty.call(input, "sharingScope")
      ? normalizeMutableSharingScope(input.sharingScope)
      : null;
    const values: Partial<typeof companySkills.$inferInsert> = {
      updatedAt: new Date(),
    };

    if (Object.prototype.hasOwnProperty.call(input, "description")) {
      values.description = normalizeStoreText(input.description, 2000);
    }
    if (Object.prototype.hasOwnProperty.call(input, "iconUrl")) {
      values.iconUrl = normalizeStoreText(input.iconUrl, 2000);
    }
    if (Object.prototype.hasOwnProperty.call(input, "color")) {
      values.color = normalizeStoreText(input.color, 64);
    }
    if (Object.prototype.hasOwnProperty.call(input, "tagline")) {
      values.tagline = normalizeStoreText(input.tagline, 120);
    }
    if (Object.prototype.hasOwnProperty.call(input, "authorName")) {
      values.authorName = normalizeStoreText(input.authorName, 200);
    }
    if (Object.prototype.hasOwnProperty.call(input, "homepageUrl")) {
      values.homepageUrl = normalizeStoreText(input.homepageUrl, 2000);
    }
    if (Object.prototype.hasOwnProperty.call(input, "categories")) {
      values.categories = normalizeCategoryList(input.categories);
    }
    if (sharingScope) {
      values.sharingScope = sharingScope;
      values.publicShareToken = null;
    }

    const row = await db
      .update(companySkills)
      .set(values)
      .where(and(eq(companySkills.id, skillId), eq(companySkills.companyId, companyId)))
      .returning()
      .then((rows) => rows[0] ?? null);
    if (!row) throw notFound("Skill not found");
    invalidateCompanySkillInventoryFreshness(db, companyId);
    return toCompanySkill(row);
  }

  async function createLocalSkill(
    companyId: string,
    input: CompanySkillCreateRequest,
    actor: SkillActor | null = null,
    publication: SkillContentPublication = {},
  ): Promise<CompanySkill> {
    if (input.folderId) await folderSvc.validateSkillFolder(companyId, input.folderId);
    const slug = normalizeSkillSlug(input.slug ?? input.name) ?? "skill";
    const key = `company/${companyId}/${slug}`;
    const forkSource = input.forkedFromSkillId ? await getById(companyId, input.forkedFromSkillId) : null;
    if (input.forkedFromSkillId && !forkSource) throw notFound("Fork source skill not found");
    if (forkSource?.accessSourceId && input.sharingScope === "public_link") {
      throw forbidden("Project skills cannot be published through a public link.");
    }
    const files = forkSource ? await collectVersionFileInventory(companyId, forkSource) : [];
    const fallbackMarkdown = ["---", stringifyFrontmatter({ name: input.name,
      ...(input.description?.trim() ? { description: input.description.trim() } : {}) }),
      "---", "", `# ${input.name}`, "", input.description?.trim() || "Describe what this skill does.", ""].join("\n");
    const markdown = input.markdown?.trim().length ? input.markdown
      : files.find(file => file.path === "SKILL.md")?.content ?? fallbackMarkdown;
    const inventory = [...files.filter(file => file.path !== "SKILL.md"),
      { path: "SKILL.md", kind: "skill" as const, content: markdown }];
    const candidate = await managedContent.prepare(companyId, inventory);
    const parsed = parseFrontmatterMarkdown(markdown);
    const store = readSkillStoreMetadata(parsed.frontmatter, forkSource?.metadata ?? null);
    const values: typeof companySkills.$inferInsert = {
      companyId, key, slug, name: asString(parsed.frontmatter.name) ?? input.name,
      description: asString(parsed.frontmatter.description) ?? input.description?.trim() ?? forkSource?.description ?? null,
      markdown, sourceType: "managed", sourceLocator: null, sourceRef: null,
      trustLevel: deriveTrustLevel(inventory), compatibility: forkSource?.compatibility ?? "compatible",
      fileInventory: serializeFileInventory(inventory),
      iconUrl: normalizeStoreText(input.iconUrl, 2000) ?? forkSource?.iconUrl ?? store.iconUrl,
      color: normalizeStoreText(input.color, 64) ?? forkSource?.color ?? store.color,
      tagline: normalizeStoreText(input.tagline, 120) ?? forkSource?.tagline ?? store.tagline,
      authorName: normalizeStoreText(input.authorName, 200) ?? forkSource?.authorName ?? store.authorName,
      homepageUrl: normalizeStoreText(input.homepageUrl, 2000) ?? forkSource?.homepageUrl ?? store.homepageUrl,
      categories: input.categories ? normalizeCategoryList(input.categories) : forkSource?.categories ?? store.categories,
      folderId: input.folderId ?? null, sharingScope: normalizeMutableSharingScope(input.sharingScope) ?? "company",
      forkedFromSkillId: forkSource?.id ?? null, forkedFromCompanyId: forkSource?.companyId ?? null,
      metadata: { sourceKind: "managed", ...(forkSource ? {
        forkedFromSkillId: forkSource.id, forkedFromCompanyId: forkSource.companyId,
        forkedByAgentId: actor?.type === "agent" ? actor.agentId ?? null : null,
        forkedByUserId: actor?.type === "user" ? actor.userId ?? null : null,
      } : {}) },
    };
    const result = await managedContent.create(values, candidate, actor, {
      ...publication, label: publication.label ?? "Initial version",
      validate: async tx => {
        await publication.validate?.(tx);
        if (input.folderId) await folderService(tx as unknown as Db).validateSkillFolder(companyId, input.folderId);
        if (forkSource) {
          await visibility(tx).assertSkill(companyId, forkSource.id);
          const [currentSource] = await tx.select({ accessSourceId: companySkills.accessSourceId }).from(companySkills)
            .where(and(eq(companySkills.companyId, companyId), eq(companySkills.id, forkSource.id))).for("update");
          if (!currentSource || currentSource.accessSourceId !== (forkSource.accessSourceId ?? null)) {
            throw conflict("Fork source access changed. Reload before retrying.");
          }
          values.accessSourceId = await retainProjectSkillAccess(tx as unknown as Db, companyId, currentSource.accessSourceId);
        }
      },
      afterPublish: async (tx, skill, version) => {
        if (forkSource) await tx.update(companySkills).set({
          forkCount: sql`${companySkills.forkCount} + 1`, installCount: sql`${companySkills.installCount} + 1`,
        }).where(and(eq(companySkills.id, forkSource.id), eq(companySkills.companyId, companyId)));
        await publication.afterPublish?.(tx, skill, version);
      },
    });
    invalidateCompanySkillInventoryFreshness(db, companyId);
    return toCompanySkill(result.skill);
  }

  async function withSkillFileMutation<T>(
    companyId: string,
    skillId: string,
    mutate: (skill: CompanySkill, tx: DbOrTransaction) => Promise<T>,
    additionalSlugs: string[] = [],
  ): Promise<T> {
    await ensureSkillInventoryCurrent(companyId);
    const initial = await getById(companyId, skillId);
    if (!initial) throw notFound("Skill not found");
    const outcome = await db.transaction(async (tx) => {
      // Share the creation/deletion name lock. The identity must be checked
      // again after waiting: a new skill can now own the same source folder.
      for (const slug of [...new Set([initial.slug, ...additionalSlugs])].filter(Boolean).sort()) {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`${companyId}:${slug}`}, 0))`);
      }
      await tx.execute(sql`
        select ${companySkills.id} from ${companySkills}
        where ${companySkills.id} = ${skillId} and ${companySkills.companyId} = ${companyId}
        for update
      `);
      const skill = await getById(companyId, skillId, tx);
      if (!skill) throw notFound("Skill not found");
      if (skill.slug !== initial.slug) throw conflict("Skill was renamed. Retry the operation.");
      return mutate(skill, tx);
    });
    invalidateCompanySkillInventoryFreshness(db, companyId);
    return outcome;
  }

  async function refreshEditedSkillInventory(skill: CompanySkill, tx: DbOrTransaction) {
    const folder = (await skillFolder(skill, projectRootsOnce(skill.companyId, tx)))!;
    const inventory = await readSkillInventory(folder,
      await collectLocalSkillInventory(folder, inferLocalSkillInventoryMode(skill)), skill.markdown);
    await tx.update(companySkills).set({
      fileInventory: serializeFileInventory(inventory),
      trustLevel: deriveTrustLevel(inventory),
    })
      .where(and(eq(companySkills.companyId, skill.companyId), eq(companySkills.id, skill.id)));
    return inventory;
  }

  async function updateFile(
    companyId: string,
    skillId: string,
    relativePath: string,
    content: string,
    actor: SkillActor | null = null,
    format: { encoding?: "utf8" | "base64"; executable?: boolean; expectedVersionId?: string | null;
      publication?: SkillContentPublication;
      afterUpdate?: (versionId: string | null) => Promise<void>;
      onRollback?: (restore: () => Promise<void>, versionId: string | null) => void } = {},
  ): Promise<CompanySkillFileDetail> {
    const base = await getById(companyId, skillId);
    if (!base) throw notFound("Skill not found");
    if (base.sourceType === "managed") {
      if (!base.currentVersionId) throw unprocessable("Managed skill has no committed version.");
      if (format.expectedVersionId !== undefined && format.expectedVersionId !== base.currentVersionId) {
        throw conflict("Skill version changed. Read the current version before retrying.");
      }
      const normalizedPath = normalizePortablePath(relativePath);
      try { assertSkillSnapshotPath(normalizedPath); } catch { throw unprocessable("Invalid skill file path."); }
      if (normalizedPath === "SKILL.md" && format.encoding === "base64") throw unprocessable("SKILL.md must be UTF-8 text.");
      const bytes = skillFileBytes({ content, encoding: format.encoding });
      if (format.encoding === "base64" && bytes.toString("base64") !== content) {
        throw unprocessable("Binary files must use canonical base64 encoding.");
      }
      const { files } = await managedContent.read(companyId, skillId, base.currentVersionId);
      const previous = files.find(file => file.path === normalizedPath);
      const updated = snapshotFile(normalizedPath, classifyInventoryKind(normalizedPath), bytes,
        format.executable ?? previous?.executable ?? false);
      const inventory = [...files.filter(file => file.path !== normalizedPath), updated];
      const candidate = await managedContent.prepare(companyId, inventory);
      const parsed = normalizedPath === "SKILL.md" ? parseFrontmatterMarkdown(content) : null;
      const saved = await managedContent.publish(base, candidate, {
        fileInventory: serializeFileInventory(inventory), trustLevel: deriveTrustLevel(inventory),
        ...(parsed ? { markdown: content, name: asString(parsed.frontmatter.name) ?? base.name,
          description: asString(parsed.frontmatter.description) ?? base.description,
          ...readSkillStoreMetadata(parsed.frontmatter, base.metadata) } : {}),
      }, actor, {
        ...format.publication, expectedVersionId: format.expectedVersionId, reuseCurrentVersion: true,
        validate: async tx => {
          await visibility(tx).assertSkill(companyId, skillId);
          await format.publication?.validate?.(tx);
        },
        afterPublish: async (tx, skill, version) => {
          await format.publication?.afterPublish?.(tx, skill, version);
          await format.afterUpdate?.(version.id);
        },
      });
      invalidateCompanySkillInventoryFreshness(db, companyId);
      return { ...updated, skillId, versionId: saved.version.id,
        language: updated.encoding === "base64" ? null : inferLanguageFromPath(normalizedPath),
        markdown: updated.encoding !== "base64" && isMarkdownPath(normalizedPath), editable: updated.encoding !== "base64" };
    }
    return withSkillFileMutation(companyId, skillId, async (skill, tx) => {

      if (format.expectedVersionId !== undefined && skill.currentVersionId !== format.expectedVersionId) {
        throw conflict("Skill version changed. Read the current version before retrying.");
      }

      const source = deriveSkillSourceInfo(skill);
      if (!source.editable || skill.sourceType !== "local_path") {
        throw unprocessable(source.editableReason ?? "This skill cannot be edited.");
      }

      const normalizedPath = normalizePortablePath(relativePath);
      const folder = await skillFolder(skill, projectRootsOnce(companyId, tx));
      if (!folder) throw notFound("Skill file not found");
      await assertSkillFileChangeable(folder, normalizedPath);

      if (normalizedPath === "SKILL.md" && format.encoding === "base64") throw unprocessable("SKILL.md must be UTF-8 text.");
      const bytes = skillFileBytes({ content, encoding: format.encoding });
      if (format.encoding === "base64" && bytes.toString("base64") !== content) {
        throw unprocessable("Binary files must use canonical base64 encoding.");
      }
      const previous = await readSkillFolderFile(folder, normalizedPath).catch(() => null);
      const previousContent = previous?.bytes ?? null;
      const previousMode = previous?.mode ?? 0o644;
      const restore = async () => {
        if (previousContent === null) await removeFromSkillFolder(folder, normalizedPath, { force: true });
        else await writeSkillFolderFile(folder, normalizedPath, previousContent, previousMode);
      };
      format.onRollback?.(restore, skill.currentVersionId);
      const mode = (format.executable ?? Boolean(previousMode & 0o111)) ? 0o755 : 0o644;
      try {
        await writeSkillFolderFile(folder, normalizedPath, bytes, mode);

        if (normalizedPath === "SKILL.md") {
          const parsed = parseFrontmatterMarkdown(content);
          await tx
            .update(companySkills)
            .set({
              name: asString(parsed.frontmatter.name) ?? skill.name,
              description: asString(parsed.frontmatter.description) ?? skill.description,
              markdown: content,
              ...readSkillStoreMetadata(parsed.frontmatter, skill.metadata),
              updatedAt: new Date(),
            })
            .where(eq(companySkills.id, skill.id));
        } else {
          await tx
            .update(companySkills)
            .set({ updatedAt: new Date() })
            .where(eq(companySkills.id, skill.id));
        }

        const inventory = await refreshEditedSkillInventory(skill, tx);
        if (!previousContent?.equals(bytes) || Boolean(previousMode & 0o111) !== Boolean(mode & 0o111)) {
          await createVersion(companyId, skillId, {}, actor, {
            database: tx, skipInventoryRefresh: true, skill, fileInventory: inventory,
          });
        }

        const updated = await getById(companyId, skillId, tx);
        const detail = updated ? await readLoadedSkillFile(updated, normalizedPath, projectRootsOnce(companyId, tx), tx) : null;
        if (!detail) throw notFound("Skill file not found");
        await format.afterUpdate?.(updated?.currentVersionId ?? null);
        return detail;
      } catch (error) {
        await restore();
        throw error;
      }
    });
  }

  async function deleteFile(
    companyId: string,
    skillId: string,
    input: CompanySkillFileDeleteRequest,
    actor: SkillActor | null = null,
    publication: SkillContentPublication = {},
  ): Promise<CompanySkillFileDeleteResult> {
    const base = await getById(companyId, skillId);
    if (!base) throw notFound("Skill not found");
    if (base.sourceType === "managed") {
      if (!base.currentVersionId) throw unprocessable("Managed skill has no committed version.");
      if (input.expectedVersionId !== undefined && input.expectedVersionId !== base.currentVersionId) {
        throw conflict("Skill version changed. Read the current version before retrying.");
      }
      const normalizedPath = normalizePortablePath(input.path);
      if (!normalizedPath) throw unprocessable("Skill file path is required.");
      const { files } = await managedContent.read(companyId, skillId, base.currentVersionId);
      const matches = (file: CompanySkillVersionFileInventoryEntry) => input.target === "folder"
        ? file.path.startsWith(`${normalizedPath}/`) : file.path === normalizedPath;
      const deletedPaths = files.filter(matches).map(file => file.path);
      if (!deletedPaths.length) throw notFound(input.target === "folder" ? "Skill folder not found" : "Skill file not found");
      if (deletedPaths.includes("SKILL.md")) throw unprocessable("SKILL.md cannot be deleted.");
      const inventory = files.filter(file => !matches(file));
      const candidate = await managedContent.prepare(companyId, inventory);
      const saved = await managedContent.publish(base, candidate, {
        fileInventory: serializeFileInventory(inventory), trustLevel: deriveTrustLevel(inventory),
      }, actor, { ...publication, expectedVersionId: input.expectedVersionId,
        label: `Deleted ${normalizedPath}${input.target === "folder" ? "/" : ""}`,
        validate: async tx => {
          await visibility(tx).assertSkill(companyId, skillId);
          await publication.validate?.(tx);
        },
      });
      invalidateCompanySkillInventoryFreshness(db, companyId);
      return { skillId, path: normalizedPath, target: input.target, deletedPaths, versionId: saved.version.id };
    }
    let backup: { directory: string; folder: SkillFolder; path: string; copy: string } | undefined;
    let mutation: { slug: string; sourceLocator: string | null; previousVersionId: string | null; savedVersionId?: string } | undefined;
    let needsRestore = false;
    async function restore() {
      if (!backup || !needsRestore) return;
      await copySkillFolderEntry(backup.folder, backup.path, backup.copy, "restore");
      needsRestore = false;
    }
    try {
      const result = await withSkillFileMutation(companyId, skillId, async (skill, tx) => {
        const source = deriveSkillSourceInfo(skill);
        if (!source.editable || skill.sourceType !== "local_path") {
          throw unprocessable(source.editableReason ?? "This skill cannot be edited.");
        }

        const normalizedPath = normalizePortablePath(input.path);
        if (!normalizedPath) {
          throw unprocessable("Skill file path is required.");
        }

        const deletedPaths = input.target === "folder"
          ? skill.fileInventory
            .map((entry) => normalizePortablePath(entry.path))
            .filter((entryPath) => entryPath.startsWith(`${normalizedPath}/`))
          : skill.fileInventory
            .map((entry) => normalizePortablePath(entry.path))
            .filter((entryPath) => entryPath === normalizedPath);

        if (deletedPaths.length === 0) {
          throw notFound(input.target === "folder" ? "Skill folder not found" : "Skill file not found");
        }
        if (deletedPaths.includes("SKILL.md")) {
          throw unprocessable("SKILL.md cannot be deleted.");
        }

        const folder = await skillFolder(skill, projectRootsOnce(companyId, tx));
        if (!folder) throw notFound("Skill file not found");

        // Keep the entire subtree, including unlisted files and empty folders.
        // A temporary directory outside the skill also supports imported roots
        // on other filesystems without adding the backup to its inventory.
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-skill-delete-"));
        backup = { directory, folder, path: normalizedPath, copy: path.join(directory, "source") };
        mutation = { slug: skill.slug, sourceLocator: skill.sourceLocator, previousVersionId: skill.currentVersionId };
        await copySkillFolderEntry(folder, normalizedPath, backup.copy, "save")
          .catch((error) => {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") {
              throw notFound(input.target === "folder" ? "Skill folder not found" : "Skill file not found");
            }
            throw error;
          });

        try {
          needsRestore = true;
          await removeFromSkillFolder(folder, normalizedPath, { recursive: input.target === "folder", force: false }).catch(error => {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") {
              throw notFound(input.target === "folder" ? "Skill folder not found" : "Skill file not found");
            }
            throw error;
          });
          await tx
            .update(companySkills)
            .set({ updatedAt: new Date() })
            .where(eq(companySkills.id, skill.id));

          const inventory = await refreshEditedSkillInventory(skill, tx);
          const version = await createVersion(companyId, skillId, {
            label: input.target === "folder" ? `Deleted ${normalizedPath}/` : `Deleted ${normalizedPath}`,
          }, actor, { database: tx, skipInventoryRefresh: true, skill, fileInventory: inventory });
          mutation.savedVersionId = version.id;

          return { skillId: skill.id, path: normalizedPath, target: input.target, deletedPaths };
        } catch (error) {
          // Restore before releasing the mutation lock so a queued edit cannot
          // observe missing files or be overwritten by rollback.
          await restore();
          throw error;
        }
      });
      needsRestore = false;
      return result;
    } catch (error) {
      if (needsRestore && mutation) {
        const attempted = mutation;
        try {
          // A lost commit reply does not prove rollback. Reacquire the same
          // locks before checking its outcome or touching the source again.
          await db.transaction(async tx => {
            await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`${companyId}:${attempted.slug}`}, 0))`);
            const [current] = await tx.select({ slug: companySkills.slug, sourceLocator: companySkills.sourceLocator,
              currentVersionId: companySkills.currentVersionId }).from(companySkills)
              .where(and(eq(companySkills.companyId, companyId), eq(companySkills.id, skillId))).for("update");
            if (current?.slug !== attempted.slug || current.sourceLocator !== attempted.sourceLocator) return;
            if (current.currentVersionId === attempted.savedVersionId) needsRestore = false;
            else if (current.currentVersionId === attempted.previousVersionId) await restore();
          });
        } catch (recoveryError) {
          logger.warn({ err: recoveryError, companyId, skillId }, "Skill deletion transaction outcome could not be checked");
        }
        if (needsRestore) {
          logger.warn({ companyId, skillId, backupDirectory: backup?.directory }, "Skill deletion backup retained; outcome is unknown or skill changed");
        }
      }
      throw error;
    } finally {
      if (backup && !needsRestore) {
        await fs.rm(backup.directory, { recursive: true, force: true }).catch(error => {
          logger.warn({ err: error, companyId, skillId }, "Skill file deletion backup cleanup failed");
        });
      }
    }
  }

  async function installUpdate(companyId: string, skillId: string, options: { force?: boolean; expectedVersionId?: string | null } = {}, publication: SkillContentPublication = {}): Promise<CompanySkill | null> {
    await ensureSkillInventoryCurrent(companyId);
    const skill = await getById(companyId, skillId);
    if (!skill) return null;
    if (options.expectedVersionId !== undefined && options.expectedVersionId !== skill.currentVersionId) throw conflict("Skill version changed. Read the current version before retrying.");

    const status = await updateStatus(companyId, skillId);
    if (!status?.supported) {
      throw unprocessable(status?.reason ?? "This skill does not support updates.");
    }
    if (skill.sourceType === "catalog" || skill.sourceType === "local_path") {
      const audit = skill.sourceType === "catalog" && skill.currentVersionId ? (await auditSkill(companyId, skill.id))! : await auditInstalledSkillBytes(skill, true, await skillFolder(skill, projectRootsOnce(companyId, db)));
      await persistAuditMetadata(skill, audit);
      if (audit.verdict === "fail") {
        throw unprocessable("Skill update is blocked by hard-stop audit findings.", {
          updateHoldReason: "audit_hard_stop",
          audit,
        });
      }
      if (audit.originHash && audit.installedHash !== audit.originHash && !options.force) {
        throw unprocessable("Skill update is held because local modifications were detected; rerun with --force to discard them.", {
          updateHoldReason: "local_modifications",
          audit,
        });
      }
    }

    if (skill.sourceType === "catalog") {
      const catalogId = asString(getSkillMeta(skill).catalogId);
      if (!catalogId) throw unprocessable("Catalog skill metadata is incomplete.");
      return (await installFromCatalog(companyId, { catalogSkillId: catalogId, slug: skill.slug, force: options.force },
        () => ({ ...publication, expectedVersionId: skill.currentVersionId }))).skill;
    }

    if (!skill.sourceLocator) {
      throw unprocessable("Skill source locator is missing.");
    }

    const result = await readUrlSkillImports(companyId, skill.sourceLocator, skill.slug);
    const matching = result.skills.find((entry) => entry.key === skill.key) ?? result.skills[0] ?? null;
    if (!matching) {
      throw unprocessable(`Skill ${skill.key} could not be re-imported from its source.`);
    }
    const imported = await upsertImportedSkills(companyId, [matching], db, {
      snapshots: await snapshotRemoteImports([matching]), bases: new Map([[matching.key, skill]]), publication,
    });
    return imported[0] ?? null;
  }

  async function resetSkill(companyId: string, skillId: string, options: { force?: boolean; expectedVersionId?: string | null } = {}, publication: SkillContentPublication = {}): Promise<CompanySkill | null> {
    await ensureSkillInventoryCurrent(companyId);
    const skill = await getById(companyId, skillId);
    if (!skill) return null;
    if (skill.sourceType !== "catalog") {
      throw unprocessable("Only catalog-managed company skills support reset.");
    }

    const metadata = getSkillMeta(skill);
    const originVersionId = asString(metadata.originVersionId);
    if (originVersionId) {
      if (metadata.userModifiedAt && !options.force) throw unprocessable("Skill reset would discard saved modifications; rerun with --force after confirming reset.");
      const { files } = await managedContent.read(companyId, skillId, originVersionId);
      const candidate = await managedContent.prepare(companyId, files);
      const markdown = files.find(file => file.path === "SKILL.md")!.content;
      const parsed = parseFrontmatterMarkdown(markdown);
      const audit = await executionContent.withVersion({ companyId, skillId, versionId: originVersionId }, sourceLocator =>
        auditInstalledSkillBytes({ ...skill, sourceType: "local_path", sourceLocator, fileInventory: files.map(({ path, kind }) => ({ path, kind })) }));
      if (audit.verdict === "fail") throw unprocessable("Catalog reset is blocked by hard-stop audit findings.", { audit });
      const saved = await managedContent.publish(skill, candidate, {
        markdown, name: asString(parsed.frontmatter.name) ?? skill.name,
        description: asString(parsed.frontmatter.description) ?? skill.description,
        fileInventory: serializeFileInventory(files), trustLevel: deriveTrustLevel(files),
        metadata: { ...metadata, userModifiedAt: null, updateHoldReason: null, installedHash: audit.installedHash,
          auditVerdict: audit.verdict, auditCodes: audit.codes, auditScannedAt: audit.scannedAt, auditScanVersion: audit.scanVersion },
      }, { type: "system" }, { ...publication, expectedVersionId: options.expectedVersionId, label: "Reset to installed catalog origin",
        validate: async tx => {
          await visibility(tx).assertSkill(companyId, skill.id);
          await publication.validate?.(tx);
        } });
      invalidateCompanySkillInventoryFreshness(db, companyId);
      return toCompanySkill(saved.skill);
    }
    const originHash = asString(metadata.originHash);
    const snapshotLocator = asString(metadata.originSnapshotLocator);
    const targetDir = normalizeSkillDirectory(skill);
    if (!originHash || !targetDir) {
      throw unprocessable("Catalog skill origin metadata is incomplete.", {
        updateHoldReason: "origin_unavailable",
      });
    }

    let sourceDir = snapshotLocator && (await statPath(path.join(snapshotLocator, "SKILL.md")))?.isFile()
      ? snapshotLocator
      : null;
    if (!sourceDir) {
      const catalogId = asString(metadata.catalogId);
      const catalogSkill = catalogId ? resolveCatalogSkillIfPresent(catalogId) : null;
      if (catalogSkill?.contentHash === originHash) {
        sourceDir = await materializeCatalogOriginSnapshot(companyId, catalogSkill, skill.slug);
      }
    }
    if (!sourceDir) {
      throw conflict("Pinned catalog origin bytes are unavailable; run skills update explicitly instead.", {
        updateHoldReason: "origin_unavailable",
      });
    }

    const originAudit = await auditInstalledSkillBytes({
      ...skill,
      sourceLocator: sourceDir,
      metadata: {
        ...(isPlainRecord(skill.metadata) ? skill.metadata : {}),
        originHash,
      },
    });
    if (originAudit.installedHash !== originHash || originAudit.verdict === "fail") {
      throw unprocessable("Pinned catalog origin failed audit and cannot be restored.", {
        updateHoldReason: originAudit.verdict === "fail" ? "audit_hard_stop" : "origin_unavailable",
        audit: originAudit,
      });
    }

    const preAudit = await auditInstalledSkillBytes(skill);
    await persistAuditMetadata(skill, preAudit);
    if (preAudit.installedHash !== originHash && !options.force) {
      throw unprocessable("Skill reset would discard local modifications; rerun with --force after confirming reset.", {
        updateHoldReason: "local_modifications",
        audit: preAudit,
      });
    }

    await copySkillDirectory(sourceDir, targetDir);
    const markdown = await fs.readFile(path.join(targetDir, "SKILL.md"), "utf8");
    const inventory = await collectLocalSkillInventory({ directory: targetDir, project: null });
    const trustLevel = deriveTrustLevel(inventory);
    const row = await db
      .update(companySkills)
      .set({
        markdown,
        sourceRef: originHash,
        trustLevel,
        compatibility: "compatible",
        fileInventory: serializeFileInventory(inventory),
        metadata: {
          ...(isPlainRecord(skill.metadata) ? skill.metadata : {}),
          originSnapshotLocator: sourceDir,
          installedHash: originHash,
          userModifiedAt: null,
          updateHoldReason: null,
          auditVerdict: "pass",
          auditCodes: [],
          auditScannedAt: new Date().toISOString(),
          auditScanVersion: SKILL_AUDIT_SCAN_VERSION,
        },
        updatedAt: new Date(),
      })
      .where(and(eq(companySkills.id, skill.id), eq(companySkills.companyId, companyId)))
      .returning()
      .then((rows) => rows[0] ?? null);
    if (!row) throw notFound("Skill not found");
    invalidateCompanySkillInventoryFreshness(db, companyId);
    const reset = toCompanySkill(row);
    const postAudit = await auditInstalledSkillBytes(reset);
    if (postAudit.installedHash !== originHash || postAudit.verdict === "fail") {
      await persistAuditMetadata(reset, postAudit);
      throw unprocessable("Catalog reset did not restore a passing pinned origin.", {
        updateHoldReason: postAudit.verdict === "fail" ? "audit_hard_stop" : "origin_unavailable",
        audit: postAudit,
      });
    }
    return persistAuditMetadata(reset, postAudit);
  }

  async function browseProjectWorkspace(
    companyId: string,
    input: CompanySkillProjectBrowseRequest,
  ): Promise<CompanySkillProjectBrowseResult> {
    const project = (await projects.listByIds(companyId, [input.projectId]))[0];
    if (!project) throw notFound("Project not found");
    const workspace = project.workspaces.find((entry) => entry.id === input.workspaceId);
    if (!workspace) throw notFound("Project workspace not found");
    const workspaceCwd = asString(workspace.cwd);
    if (!workspaceCwd || workspace.sourceType === "remote_managed") {
      throw unprocessable("Project workspace is not available for local browsing.");
    }

    const normalizedPath = input.path?.trim() ? normalizeProjectScanSelectionPath(input.path) : ".";
    if (!normalizedPath) throw unprocessable("Project workspace path is invalid.");
    const workspaceRoot = await fs.realpath(path.resolve(workspaceCwd)).catch(() => null);
    if (!workspaceRoot) throw unprocessable("Project workspace is not available locally.");
    const targetPath = await fs.realpath(path.resolve(workspaceRoot, normalizedPath)).catch(() => null);
    if (!targetPath) throw notFound("Project workspace folder not found");
    const relativeTarget = path.relative(workspaceRoot, targetPath);
    if (relativeTarget === ".." || relativeTarget.startsWith(`..${path.sep}`) || path.isAbsolute(relativeTarget)) {
      throw forbidden("Project workspace path is outside the workspace.");
    }
    const targetStat = await fs.stat(targetPath);
    if (!targetStat.isDirectory()) throw unprocessable("Project workspace path must be a folder.");

    const directoryEntries = await fs.readdir(targetPath, { withFileTypes: true });
    const visibleDirectoryEntries = directoryEntries.filter((entry) => (
      !entry.isSymbolicLink()
      && entry.name !== ".git"
      && entry.name !== "node_modules"
      && (entry.isDirectory() || entry.isFile())
    ));
    const entries: CompanySkillProjectBrowseResult["entries"] = [];
    for (const entry of visibleDirectoryEntries.slice(0, 250)) {
      const entryPath = normalizedPath === "." ? entry.name : `${normalizedPath}/${entry.name}`;
      entries.push({
        name: entry.name,
        path: entryPath,
        kind: entry.isDirectory() ? "directory" : "file",
        isSkill: entry.isDirectory()
          ? await hasExactSkillFile(path.join(targetPath, entry.name))
          : entry.name === "SKILL.md",
      });
    }
    entries.sort((left, right) => {
      if (left.kind !== right.kind) return left.kind === "directory" ? -1 : 1;
      return left.name.localeCompare(right.name);
    });
    return {
      projectId: project.id,
      workspaceId: workspace.id,
      workspaceName: workspace.name,
      path: normalizedPath,
      parentPath: normalizedPath === "." ? null : path.posix.dirname(normalizedPath) || ".",
      entries,
      truncated: visibleDirectoryEntries.length > 250,
    };
  }

  async function scanProjectWorkspaces(
    companyId: string,
    input: CompanySkillProjectScanRequest = {},
  ): Promise<CompanySkillProjectScanResult> {
    await ensureSkillInventoryCurrent(companyId);
    const mode = input.mode ?? "import";
    const selectiveImport = mode === "import" && input.selection !== undefined;
    const projectRows = input.projectIds?.length
      ? await projects.listByIds(companyId, input.projectIds)
      : await projects.list(companyId);
    const workspaceFilter = new Set(input.workspaceIds ?? []);
    const skipped: CompanySkillProjectScanSkipped[] = [];
    const conflicts: CompanySkillProjectScanConflict[] = [];
    const candidates: CompanySkillProjectScanCandidate[] = [];
    const warnings: string[] = [];
    const imported: CompanySkill[] = [];
    const updated: CompanySkill[] = [];
    const availableSkills = await listFull(companyId);
    const acceptedSkills = [...availableSkills];
    const acceptedByKey = new Map(acceptedSkills.map((skill) => [skill.key, skill]));
    const scanTargets: ProjectSkillScanTarget[] = [];
    const workspaceContexts = new Map<string, {
      projectId: string;
      projectName: string;
      workspaceId: string;
      workspaceName: string;
    }>();
    const selectedPaths = new Map<string, { workspaceId: string; path: string; slug?: string }>();
    const invalidSelections: Array<{ workspaceId: string; path: string; slug?: string }> = [];
    const rediscoveredSelections = new Set<string>();
    const scannedProjectIds = new Set<string>();
    let discovered = 0;

    for (const selection of input.selection ?? []) {
      const normalizedPath = normalizeProjectScanSelectionPath(selection.path);
      if (!normalizedPath) {
        invalidSelections.push(selection);
        continue;
      }
      const renamedSlug = selection.slug === undefined
        ? undefined
        : normalizeSkillSlug(selection.slug);
      if (selection.slug !== undefined && !renamedSlug) {
        invalidSelections.push(selection);
        continue;
      }
      selectedPaths.set(projectScanSelectionKey(selection.workspaceId, normalizedPath), {
        workspaceId: selection.workspaceId,
        path: normalizedPath,
        ...(renamedSlug ? { slug: renamedSlug } : {}),
      });
    }
    const selectedWorkspaceIds = new Set(
      Array.from(selectedPaths.values()).map((selection) => selection.workspaceId),
    );

    const trackWarning = (message: string) => {
      warnings.push(message);
      return message;
    };
    const upsertAcceptedSkill = (skill: CompanySkill) => {
      const nextIndex = acceptedSkills.findIndex((entry) => entry.id === skill.id || entry.key === skill.key);
      if (nextIndex >= 0) acceptedSkills[nextIndex] = skill;
      else acceptedSkills.push(skill);
      acceptedByKey.set(skill.key, skill);
    };

    for (const project of projectRows) {
      for (const workspace of project.workspaces) {
        workspaceContexts.set(workspace.id, {
          projectId: project.id,
          projectName: project.name,
          workspaceId: workspace.id,
          workspaceName: workspace.name,
        });
        if (workspaceFilter.size > 0 && !workspaceFilter.has(workspace.id)) continue;
        if (selectiveImport && !selectedWorkspaceIds.has(workspace.id)) continue;
        const workspaceCwd = asString(workspace.cwd);
        if (!workspaceCwd) {
          skipped.push({
            projectId: project.id,
            projectName: project.name,
            workspaceId: workspace.id,
            workspaceName: workspace.name,
            path: null,
            reason: trackWarning(`Skipped ${project.name} / ${workspace.name}: no local workspace path is configured.`),
          });
          continue;
        }

        const workspaceStat = await statPath(workspaceCwd);
        if (!workspaceStat?.isDirectory()) {
          skipped.push({
            projectId: project.id,
            projectName: project.name,
            workspaceId: workspace.id,
            workspaceName: workspace.name,
            path: workspaceCwd,
            reason: trackWarning(`Skipped ${project.name} / ${workspace.name}: local workspace path is not available at ${workspaceCwd}.`),
          });
          continue;
        }

        scanTargets.push({
          projectId: project.id,
          projectName: project.name,
          workspaceId: workspace.id,
          workspaceName: workspace.name,
          workspaceCwd,
        });
      }
    }

    for (const target of scanTargets) {
      scannedProjectIds.add(target.projectId);
      const explicitPaths = Array.from(selectedPaths.values())
        .filter((selection) => selection.workspaceId === target.workspaceId)
        .map((selection) => selection.path);
      const directories = await discoverProjectWorkspaceSkillDirectories(target, explicitPaths);

      for (const directory of directories) {
        discovered += 1;
        const selectionKey = projectScanSelectionKey(target.workspaceId, directory.relativePath);
        const selected = !selectiveImport || selectedPaths.has(selectionKey);
        const selectedRename = selectedPaths.get(selectionKey)?.slug;
        if (selectedPaths.has(selectionKey)) rediscoveredSelections.add(selectionKey);
        if (selectiveImport && !selected) continue;

        let nextSkill: ImportedSkill;
        try {
          nextSkill = await readLocalSkillImportFromDirectory(companyId, directory.skillDir, {
            inventoryMode: directory.inventoryMode,
            metadata: {
              sourceKind: "project_scan",
              projectId: target.projectId,
              projectName: target.projectName,
              workspaceId: target.workspaceId,
              workspaceName: target.workspaceName,
              workspaceCwd: target.workspaceCwd,
            },
            workspaceRoot: target.workspaceCwd,
          });
        } catch (error) {
          const message = projectSkillImportFailureReason(error);
          candidates.push({
            slug: path.basename(directory.skillDir),
            name: path.basename(directory.skillDir),
            description: null,
            workspaceId: target.workspaceId,
            workspaceName: target.workspaceName,
            projectId: target.projectId,
            projectName: target.projectName,
            directoryRoot: directory.directoryRoot,
            relativePath: directory.relativePath,
            status: "skipped",
            reason: message,
          });
          skipped.push({
            projectId: target.projectId,
            projectName: target.projectName,
            workspaceId: target.workspaceId,
            workspaceName: target.workspaceName,
            path: directory.skillDir,
            reason: trackWarning(
              `Skipped ${target.projectName} / ${target.workspaceName} / ${directory.relativePath}: ${message}`,
            ),
          });
          continue;
        }

        const normalizedSourceDir = normalizeSourceLocatorDirectory(nextSkill.sourceLocator);
        const existingBySource = normalizedSourceDir
          ? acceptedSkills.find((skill) => normalizeSkillDirectory(skill) === normalizedSourceDir) ?? null
          : null;
        if (existingBySource) {
          candidates.push({
            slug: nextSkill.slug,
            name: nextSkill.name,
            description: nextSkill.description,
            workspaceId: target.workspaceId,
            workspaceName: target.workspaceName,
            projectId: target.projectId,
            projectName: target.projectName,
            directoryRoot: directory.directoryRoot,
            relativePath: directory.relativePath,
            status: "already_imported",
            existingSkillId: existingBySource.id,
            reason: "This skill is already installed from the same path.",
          });
          if (mode === "preview" || !selected) continue;
          const persisted = (await upsertImportedSkills(companyId, [{
            ...nextSkill,
            key: existingBySource.key,
            slug: existingBySource.slug,
          }]))[0];
          if (!persisted) continue;
          updated.push(persisted);
          upsertAcceptedSkill(persisted);
          continue;
        }

        const existingBundledBySlug = acceptedSkills.find((skill) => (
          skill.slug === nextSkill.slug
          && (isPaperclipBundledSkillKey(skill.key) || asString(skill.metadata?.sourceKind) === "paperclip_bundled")
        )) ?? null;
        if (existingBundledBySlug) {
          candidates.push({
            slug: nextSkill.slug,
            name: nextSkill.name,
            description: nextSkill.description,
            workspaceId: target.workspaceId,
            workspaceName: target.workspaceName,
            projectId: target.projectId,
            projectName: target.projectName,
            directoryRoot: directory.directoryRoot,
            relativePath: directory.relativePath,
            status: "already_imported",
            existingSkillId: existingBundledBySlug.id,
            reason: "This skill is already available as a built-in.",
          });
          continue;
        }

        if (selectedRename) {
          const renamedKey = `local/${hashSkillValue(path.resolve(nextSkill.sourceLocator ?? directory.skillDir))}/${selectedRename}`;
          nextSkill = {
            ...nextSkill,
            key: renamedKey,
            slug: selectedRename,
            metadata: {
              ...(isPlainRecord(nextSkill.metadata) ? nextSkill.metadata : {}),
              skillKey: renamedKey,
            },
          };
        }

        const existingByKey = acceptedByKey.get(nextSkill.key) ?? null;
        if (existingByKey) {
          const existingSourceDir = normalizeSkillDirectory(existingByKey);
          if (
            existingByKey.sourceType !== "local_path"
            || !existingSourceDir
            || !normalizedSourceDir
            || existingSourceDir !== normalizedSourceDir
          ) {
            const reason = `Skill key ${nextSkill.key} already points at ${existingByKey.sourceLocator ?? "another source"}.`;
            conflicts.push({
              slug: nextSkill.slug,
              key: nextSkill.key,
              projectId: target.projectId,
              projectName: target.projectName,
              workspaceId: target.workspaceId,
              workspaceName: target.workspaceName,
              path: directory.skillDir,
              existingSkillId: existingByKey.id,
              existingSkillKey: existingByKey.key,
              existingSourceLocator: existingByKey.sourceLocator,
              reason,
            });
            candidates.push({
              slug: nextSkill.slug,
              name: nextSkill.name,
              description: nextSkill.description,
              workspaceId: target.workspaceId,
              workspaceName: target.workspaceName,
              projectId: target.projectId,
              projectName: target.projectName,
              directoryRoot: directory.directoryRoot,
              relativePath: directory.relativePath,
              status: "conflict",
              existingSkillId: existingByKey.id,
              reason,
            });
            continue;
          }

          candidates.push({
            slug: nextSkill.slug,
            name: nextSkill.name,
            description: nextSkill.description,
            workspaceId: target.workspaceId,
            workspaceName: target.workspaceName,
            projectId: target.projectId,
            projectName: target.projectName,
            directoryRoot: directory.directoryRoot,
            relativePath: directory.relativePath,
            status: "already_imported",
            existingSkillId: existingByKey.id,
            ...(selectiveImport && !selected ? { reason: "Not selected for import." } : {}),
          });
          if (mode === "preview" || !selected) continue;
          const persisted = (await upsertImportedSkills(companyId, [nextSkill]))[0];
          if (!persisted) continue;
          updated.push(persisted);
          upsertAcceptedSkill(persisted);
          continue;
        }

        const slugConflict = acceptedSkills.find((skill) => {
          if (skill.slug !== nextSkill.slug) return false;
          return normalizeSkillDirectory(skill) !== normalizedSourceDir;
        });
        if (slugConflict) {
          const reason = `Slug ${nextSkill.slug} is already in use by ${slugConflict.sourceLocator ?? slugConflict.key}.`;
          conflicts.push({
            slug: nextSkill.slug,
            key: nextSkill.key,
            projectId: target.projectId,
            projectName: target.projectName,
            workspaceId: target.workspaceId,
            workspaceName: target.workspaceName,
            path: directory.skillDir,
            existingSkillId: slugConflict.id,
            existingSkillKey: slugConflict.key,
            existingSourceLocator: slugConflict.sourceLocator,
            reason,
          });
          candidates.push({
            slug: nextSkill.slug,
            name: nextSkill.name,
            description: nextSkill.description,
            workspaceId: target.workspaceId,
            workspaceName: target.workspaceName,
            projectId: target.projectId,
            projectName: target.projectName,
            directoryRoot: directory.directoryRoot,
            relativePath: directory.relativePath,
            status: "conflict",
            existingSkillId: slugConflict.id,
            reason,
          });
          continue;
        }

        candidates.push({
          slug: nextSkill.slug,
          name: nextSkill.name,
          description: nextSkill.description,
          workspaceId: target.workspaceId,
          workspaceName: target.workspaceName,
          projectId: target.projectId,
          projectName: target.projectName,
          directoryRoot: directory.directoryRoot,
          relativePath: directory.relativePath,
          status: selected ? "new" : "skipped",
          ...(!selected ? { reason: "Not selected for import." } : {}),
        });
        if (mode === "preview" || !selected) continue;
        const persisted = (await upsertImportedSkills(companyId, [nextSkill]))[0];
        if (!persisted) continue;
        imported.push(persisted);
        upsertAcceptedSkill(persisted);
      }
    }

    if (selectiveImport) {
      const unmatchedSelections = [
        ...invalidSelections,
        ...Array.from(selectedPaths.entries())
          .filter(([key]) => !rediscoveredSelections.has(key))
          .map(([, selection]) => selection),
      ];
      for (const selection of unmatchedSelections) {
        const context = workspaceContexts.get(selection.workspaceId) ?? null;
        skipped.push({
          projectId: context?.projectId ?? null,
          projectName: context?.projectName ?? null,
          workspaceId: selection.workspaceId,
          workspaceName: context?.workspaceName ?? null,
          path: selection.path,
          reason: trackWarning(
            `Skipped selection ${selection.workspaceId}:${selection.path}: the path was not rediscovered in the project workspace scan.`,
          ),
        });
      }
    }

    return {
      scannedProjects: scannedProjectIds.size,
      scannedWorkspaces: scanTargets.length,
      discovered,
      imported,
      updated,
      skipped,
      conflicts,
      candidates,
      warnings,
    };
  }

  async function createDirectoryReplacement(targetDir: string) {
    const parentDir = path.dirname(targetDir);
    const baseName = path.basename(targetDir);
    await fs.mkdir(parentDir, { recursive: true });
    const stagingDir = path.join(parentDir, `.${baseName}.tmp-${randomUUID()}`);
    const previousDir = path.join(parentDir, `.${baseName}.old-${randomUUID()}`);
    await fs.rm(stagingDir, { recursive: true, force: true });
    await fs.mkdir(stagingDir, { recursive: true });

    return {
      stagingDir,
      async commit() {
        let hasPrevious = false;
        try {
          await fs.rename(targetDir, previousDir);
          hasPrevious = true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }

        try {
          await fs.rename(stagingDir, targetDir);
        } catch (error) {
          if (hasPrevious) {
            await fs.rename(previousDir, targetDir).catch(() => undefined);
          }
          throw error;
        }

        if (hasPrevious) {
          await fs.rm(previousDir, { recursive: true, force: true });
        }
      },
      async cleanup() {
        await fs.rm(stagingDir, { recursive: true, force: true });
      },
    };
  }

  async function materializeCatalogManifestSkillFiles(
    companyId: string,
    catalogSkill: CatalogSkill,
    slug: string,
  ) {
    const catalogRoot = path.resolve(resolveManagedSkillsRoot(companyId), "__catalog__");
    const skillDir = path.resolve(catalogRoot, buildSkillRuntimeName(catalogSkill.key, slug));
    const replacement = await createDirectoryReplacement(skillDir);
    try {
      for (const entry of catalogSkill.files) {
        const targetPath = path.resolve(replacement.stagingDir, entry.path);
        if (targetPath !== replacement.stagingDir && !targetPath.startsWith(`${replacement.stagingDir}${path.sep}`)) {
          throw unprocessable(`Catalog file path is invalid: ${entry.path}`);
        }
        await fs.mkdir(path.dirname(targetPath), { recursive: true });
        await copyCatalogSkillFile(catalogSkill.id, entry.path, targetPath);
      }
      await replacement.commit();
    } catch (error) {
      await replacement.cleanup();
      throw error;
    }

    return skillDir;
  }

  async function materializeCatalogOriginSnapshot(
    companyId: string,
    catalogSkill: CatalogSkill,
    slug: string,
  ) {
    const originsRoot = path.resolve(resolveManagedSkillsRoot(companyId), "__catalog_origins__");
    const snapshotDir = path.resolve(
      originsRoot,
      buildSkillRuntimeName(catalogSkill.key, slug),
      catalogSkill.contentHash.replace(/^sha256:/, ""),
    );
    const replacement = await createDirectoryReplacement(snapshotDir);
    try {
      for (const entry of catalogSkill.files) {
        const targetPath = path.resolve(replacement.stagingDir, entry.path);
        if (targetPath !== replacement.stagingDir && !targetPath.startsWith(`${replacement.stagingDir}${path.sep}`)) {
          throw unprocessable(`Catalog file path is invalid: ${entry.path}`);
        }
        await fs.mkdir(path.dirname(targetPath), { recursive: true });
        await copyCatalogSkillFile(catalogSkill.id, entry.path, targetPath);
      }
      await replacement.commit();
    } catch (error) {
      await replacement.cleanup();
      throw error;
    }

    return snapshotDir;
  }

  async function copySkillDirectory(sourceDir: string, targetDir: string) {
    const { files } = await collectSkillFileBytes({ directory: sourceDir, project: null });
    const replacement = await createDirectoryReplacement(targetDir);
    try {
      for (const file of files) {
        const targetPath = path.resolve(replacement.stagingDir, file.path);
        if (targetPath !== replacement.stagingDir && !targetPath.startsWith(`${replacement.stagingDir}${path.sep}`)) {
          throw unprocessable(`Skill file path is invalid: ${file.path}`);
        }
        await fs.mkdir(path.dirname(targetPath), { recursive: true });
        await fs.writeFile(targetPath, file.bytes);
      }
      await replacement.commit();
    } catch (error) {
      await replacement.cleanup();
      throw error;
    }
  }

  function buildCatalogSkillMetadata(
    catalogSkill: CatalogSkill,
    existing: CompanySkill | null,
    originSnapshotLocator: string | null,
  ) {
    const packageMetadata = getCatalogPackageMetadata();
    const existingMetadata = existing && isPlainRecord(existing.metadata) ? existing.metadata : {};
    return {
      ...existingMetadata,
      skillKey: catalogSkill.key,
      sourceKind: "catalog",
      catalogId: catalogSkill.id,
      catalogKey: catalogSkill.key,
      catalogKind: catalogSkill.kind,
      catalogCategory: catalogSkill.category,
      catalogPath: catalogSkill.path,
      catalogSource: catalogSkill.source ?? null,
      packageName: packageMetadata.packageName,
      packageVersion: packageMetadata.packageVersion,
      originHash: catalogSkill.contentHash,
      originVersion: packageMetadata.packageVersion,
      originSnapshotLocator,
      userModifiedAt: existingMetadata.userModifiedAt ?? null,
      updateHoldReason: existingMetadata.updateHoldReason ?? null,
    };
  }

  function assertCatalogSkillInstallable(catalogSkill: CatalogSkill) {
    if (catalogSkill.compatibility !== "compatible") {
      throw unprocessable(`Catalog skill ${catalogSkill.id} is not compatible.`);
    }
  }

  async function auditCatalogSkillSnapshot(
    companyId: string,
    catalogSkill: CatalogSkill,
    slug: string,
    sourceDir: string,
  ) {
    return auditInstalledSkillBytes({
      id: randomUUID(),
      companyId,
      key: catalogSkill.key,
      slug,
      name: catalogSkill.name,
      description: catalogSkill.description,
      markdown: "",
      sourceType: "catalog",
      sourceLocator: sourceDir,
      sourceRef: catalogSkill.contentHash,
      trustLevel: catalogSkill.trustLevel,
      compatibility: catalogSkill.compatibility,
      fileInventory: catalogSkill.files.map((entry) => ({ path: entry.path, kind: entry.kind })),
      iconUrl: null,
      color: null,
      tagline: null,
      authorName: null,
      homepageUrl: null,
      categories: normalizeCategoryList([catalogSkill.category, ...catalogSkill.tags]),
      sharingScope: "company",
      publicShareToken: null,
      forkedFromSkillId: null,
      forkedFromCompanyId: null,
      starCount: 0,
      installCount: 0,
      forkCount: 0,
      currentVersionId: null,
      metadata: {
        sourceKind: "catalog",
        catalogId: catalogSkill.id,
        originHash: catalogSkill.contentHash,
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }

  async function installFromCatalog(
    companyId: string,
    input: CompanySkillInstallCatalogRequest,
    publicationForAction: (action: "created" | "updated") => SkillContentPublication = () => ({}),
  ): Promise<CompanySkillInstallCatalogResult> {
    await ensureSkillInventoryCurrent(companyId);
    const catalogSkill = getCatalogSkillOrThrow(input.catalogSkillId);
    assertCatalogSkillInstallable(catalogSkill);

    const slug = normalizeSkillSlug(input.slug ?? catalogSkill.slug);
    if (!slug) {
      throw unprocessable("Catalog skill slug is invalid.");
    }

    const existingSkills = await listFull(companyId);
    const existingByKey = existingSkills.find((skill) => skill.key === catalogSkill.key) ?? null;
    const slugConflict = existingSkills.find((skill) => skill.slug === slug && skill.id !== existingByKey?.id) ?? null;
    if (slugConflict) {
      throw conflict(`Skill slug "${slug}" is already used by ${slugConflict.key}.`);
    }

    if (existingByKey) {
      const metadata = getSkillMeta(existingByKey);
      const existingCatalogId = asString(metadata.catalogId);
      const sameCatalog = existingByKey.sourceType === "catalog" && existingCatalogId === catalogSkill.id;
      const catalogManaged = existingByKey.sourceType === "catalog";
      if (!sameCatalog && (!catalogManaged || !input.force)) {
        throw conflict(
          `Skill key "${catalogSkill.key}" is already used by ${existingByKey.sourceLocator ?? existingByKey.slug}.`,
        );
      }
      if (
        sameCatalog
        && existingByKey.slug === slug
        && asString(metadata.originHash) === catalogSkill.contentHash
      ) {
        const audit = await auditSkillContents(existingByKey);
        if (audit.installedHash === catalogSkill.contentHash && audit.verdict !== "fail") {
          const audited = await persistAuditMetadata(existingByKey, audit);
          return {
            action: "unchanged",
            skill: audited,
            catalogSkill,
            warnings: audit.findings.map((finding) => finding.message),
          };
        }
        if (!input.force) {
          await persistAuditMetadata(existingByKey, audit);
          const holdReason = audit.verdict === "fail" ? "audit_hard_stop" : "local_modifications";
          const message = audit.verdict === "fail"
            ? "Catalog skill has hard-stop audit findings; rerun with --force to replace it."
            : "Catalog skill has local modifications; rerun with --force to replace it.";
          throw unprocessable(message, {
            updateHoldReason: holdReason,
            audit,
          });
        }
      }
    }

    const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-catalog-candidate-"));
    let files: CompanySkillVersionFileInventoryEntry[];
    let candidateAudit: Awaited<ReturnType<typeof auditCatalogSkillSnapshot>>;
    try {
      for (const entry of catalogSkill.files) {
        assertSkillSnapshotPath(entry.path);
        const target = path.join(scratch, entry.path);
        await fs.mkdir(path.dirname(target), { recursive: true });
        await copyCatalogSkillFile(catalogSkill.id, entry.path, target);
      }
      candidateAudit = await auditCatalogSkillSnapshot(companyId, catalogSkill, slug, scratch);
      if (candidateAudit.verdict === "fail") throw unprocessable("Catalog install is blocked by hard-stop audit findings.",
        { updateHoldReason: "audit_hard_stop", audit: candidateAudit });
      files = await collectVersionFileInventoryFromDirectory({ directory: scratch, project: null });
    } finally { await fs.rm(scratch, { recursive: true, force: true }); }
    const candidate = await managedContent.prepare(companyId, files);
    const markdown = files.find(file => file.path === "SKILL.md")!.content;
    const metadata = { ...buildCatalogSkillMetadata(catalogSkill, existingByKey, null),
      originPackageSnapshotId: candidate.packageSnapshotId,
      installedHash: candidateAudit.installedHash, auditVerdict: candidateAudit.verdict,
      auditCodes: candidateAudit.codes, auditScannedAt: candidateAudit.scannedAt, auditScanVersion: SKILL_AUDIT_SCAN_VERSION,
      userModifiedAt: null, updateHoldReason: null };
    const bundledCategory = paperclipBundledFolderCategory(catalogSkill.key, metadata);
    const bundledFolder = bundledCategory
      ? await folderSvc.ensureBundledCategory(companyId, bundledFolderLabel(bundledCategory))
      : null;
    const parsed = parseFrontmatterMarkdown(markdown);
    const storeMetadata = readSkillStoreMetadata(parsed.frontmatter, {
      ...metadata,
      categories: [catalogSkill.category, ...catalogSkill.tags],
    });
    const values = {
      companyId,
      folderId: bundledFolder?.id ?? existingByKey?.folderId ?? null,
      key: catalogSkill.key,
      slug,
      name: catalogSkill.name,
      description: catalogSkill.description,
      markdown,
      sourceType: "catalog",
      sourceLocator: catalogSkill.source?.url ?? null,
      sourceRef: catalogSkill.contentHash,
      trustLevel: catalogSkill.trustLevel,
      compatibility: catalogSkill.compatibility,
      fileInventory: serializeFileInventory(catalogSkill.files.map((entry) => ({
        path: entry.path,
        kind: entry.kind,
      }))),
      iconUrl: storeMetadata.iconUrl ?? existingByKey?.iconUrl ?? null,
      color: storeMetadata.color ?? existingByKey?.color ?? null,
      tagline: storeMetadata.tagline ?? existingByKey?.tagline ?? catalogSkill.description.slice(0, 120),
      authorName: storeMetadata.authorName ?? existingByKey?.authorName ?? "Paperclip",
      homepageUrl: storeMetadata.homepageUrl ?? existingByKey?.homepageUrl ?? catalogSkill.source?.url ?? null,
      categories: storeMetadata.categories.length > 0 ? storeMetadata.categories : normalizeCategoryList([catalogSkill.category, ...catalogSkill.tags]),
      sharingScope: existingByKey?.sharingScope ?? "company",
      installCount: existingByKey?.installCount ?? 1,
      metadata,
      updatedAt: new Date(),
    };

    const requestedPublication = publicationForAction(existingByKey ? "updated" : "created");
    const publication: SkillContentPublication = { ...requestedPublication, reuseCurrentVersion: true,
      validate: async tx => {
        if (existingByKey) await visibility(tx).assertSkill(companyId, existingByKey.id);
        await requestedPublication.validate?.(tx);
      },
      afterPublish: async (tx, skill, version) => {
        const metadata = { ...skill.metadata, originVersionId: version.id };
        await tx.update(companySkills).set({ metadata }).where(and(eq(companySkills.companyId, companyId), eq(companySkills.id, skill.id)));
        skill.metadata = metadata;
        await requestedPublication.afterPublish?.(tx, skill, version);
      },
    };
    const saved = existingByKey
      ? await managedContent.publish(existingByKey, candidate, values, { type: "system" }, publication)
      : await managedContent.create(values, candidate, { type: "system" }, publication);
    invalidateCompanySkillInventoryFreshness(db, companyId);
    return { action: existingByKey ? "updated" : "created", skill: toCompanySkill(saved.skill), catalogSkill,
      warnings: candidateAudit.findings.map(finding => finding.message) };
  }

  async function cacheProjectSkillFiles(companyId: string, skill: CompanySkill, files: CompanySkillVersionFileInventoryEntry[]) {
    const contents = new Map(files.map((file) => [file.path, skillFileBytes(file)]));
    return (await resolveRuntimeSkillCache(runtimeSkillFilesCacheSpec(resolveManagedSkillsRoot(companyId), skill.id, files),
      async (relativePath) => contents.get(relativePath)!, true,
      async () => (await getById(companyId, skill.id))?.key === skill.key))!;
  }

  async function materializeRuntimeSkillFiles(companyId: string, skill: CompanySkill) {
    const runtimeRoot = path.resolve(resolveManagedSkillsRoot(companyId), "__runtime__");
    const skillDir = path.resolve(runtimeRoot, buildSkillRuntimeName(skill.key, skill.slug));
    await fs.rm(skillDir, { recursive: true, force: true });
    await fs.mkdir(skillDir, { recursive: true });

    let wroteSkillFile = false;
    const roots = projectRootsOnce(companyId, db);
    for (const entry of skill.fileInventory) {
      const normalizedPath = normalizePortablePath(entry.path);
      const detail = await readLoadedSkillFile(skill, normalizedPath, roots, db);
      const content = detail?.content ?? (normalizedPath === "SKILL.md" ? skill.markdown : null);
      if (content === null) throw unprocessable("Declared skill file is unavailable");
      const resolved = resolveVersionSnapshotPath(skillDir, entry.path);
      if (!resolved) throw unprocessable("Invalid skill file path");
      const targetPath = resolved.targetPath;
      await fs.mkdir(path.dirname(targetPath), { recursive: true });
      await fs.writeFile(targetPath, content, "utf8");
      if (normalizedPath === "SKILL.md") wroteSkillFile = true;
    }

    if (!wroteSkillFile) {
      await fs.rm(skillDir, { recursive: true, force: true });
      throw unprocessable("Company skill could not be materialized because its stored SKILL.md copy is missing.");
    }

    return skillDir;
  }

  function resolveVersionSnapshotPath(skillDir: string, relativePath: string) {
    const normalizedPath = normalizePortablePath(relativePath);
    if (!normalizedPath) return null;
    const targetPath = path.resolve(skillDir, normalizedPath);
    if (targetPath !== skillDir && !targetPath.startsWith(`${skillDir}${path.sep}`)) {
      throw unprocessable(`Skill version file path is invalid: ${relativePath}`);
    }
    return { normalizedPath, targetPath };
  }

  async function runtimeVersionInventory(companyId: string, version: CompanySkillVersionSummary) {
    if (!version.repositorySnapshotId) {
      const row = (await readVersionMetadata(companyId, version.companySkillId, version.id))!;
      return packageReader.versionFiles(row);
    }
    if (!version.repositorySkillPath) throw unprocessable("Installed repository snapshot is unavailable.");
    return repositorySkillProjection(await packageReader.files(companyId, version.repositorySnapshotId, true), version.repositorySkillPath);
  }

  async function materializeVersionSnapshot(companyId: string, skill: CompanySkill, version: StoredSkillVersion): Promise<string> {
    return executionContent.withReadableVersion({ companyId, skillId: skill.id, versionId: version.id }, async directory => directory);
  }

  function resolveRuntimeSkillMaterializedPath(companyId: string, skill: Pick<CompanySkill, "key" | "slug">) {
    const runtimeRoot = path.resolve(resolveManagedSkillsRoot(companyId), "__runtime__");
    return path.resolve(runtimeRoot, buildSkillRuntimeName(skill.key, skill.slug));
  }

  async function resolveRuntimeSkillSource(
    companyId: string,
    skill: CompanySkill,
    options: RuntimeSkillEntryOptions,
    roots: () => Promise<string[]>,
  ): Promise<RuntimeSkillSourceResolution | null> {
    if (remoteSourceUnavailable(skill) && !options.versionSelections?.get(skill.key)) {
      return { status: "missing", source: resolveRuntimeSkillMaterializedPath(companyId, skill), detail: buildMissingRuntimeSourceDetail(skill) };
    }
    const selectedVersionId = options.versionSelections?.get(skill.key)
      ?? (options.snapshotLatest || skill.sourceType !== "local_path" || skill.metadata?.sourceKind === "paperclip_bundled" || (skill.metadata?.skillSourceId && skill.metadata?.snapshotHash) || skill.accessSourceId ? skill.currentVersionId : null);
    if (selectedVersionId) {
      const versionPath = path.resolve(resolveManagedSkillsRoot(companyId), "__versions__", skill.id, selectedVersionId);
      const version = await measureRunPhase("skills.version.read", () => readVersionMetadata(companyId, skill.id, selectedVersionId));
      if (!version) {
        return {
          status: "missing",
          source: versionPath,
          detail: "The selected skill version no longer exists.",
        };
      }
      if (options.admittedVersionsOnly) return { status: "available", source: versionPath };
      // A failed snapshot materialization must surface as a "missing" entry
      // with the real cause — a silent drop makes the skill vanish from the
      // runtime while the library still shows it installed.
      try {
        if (options.materializeMissing === false && !options.snapshotLatest) {
          // Agent settings enumerate the library, including unselected skills.
          // Execution, rather than browsing, validates the repository bytes.
          try {
            await ensureSkillCacheDirectory(versionPath);
            const entrypoint = await fs.lstat(path.join(versionPath, "SKILL.md"));
            if (!entrypoint.isFile() || entrypoint.isSymbolicLink()) throw unprocessable("Unsafe skill cache entrypoint.");
            return { status: "available", source: versionPath };
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            return { status: "missing", source: versionPath,
              detail: "The selected skill version will be materialized on the next run." };
          }
        }
        if (options.publishVersion) {
          const published = await measureRunPhase("skills.version.materialize", () => options.publishVersion!(packageDb, version, skill.markdown));
          return { status: "available", ...published };
        }
        const versionSource = await measureRunPhase("skills.version.materialize", () => materializeVersionSnapshot(companyId, skill, version));
        if (versionSource) return { status: "available", source: versionSource };
        return { status: "missing", source: versionPath, detail: "The selected skill version produced no files." };
      } catch (error) {
        if (isStorageUnavailableError(error)) throw error;
        return {
          status: "missing",
          source: versionPath,
          detail: `Failed to materialize the selected skill version: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    }

    if (skill.sourceType !== "local_path" || skill.metadata?.sourceKind === "paperclip_bundled") {
      return { status: "missing", source: resolveRuntimeSkillMaterializedPath(companyId, skill),
        detail: "This installation has no committed version. Complete legacy conversion before execution." };
    }
    const folder = await skillFolder(skill, roots);
    if (folder && await isUsableSkillFolder(folder)) {
      if (!folder.project) return { status: "available", source: folder.directory };
      const reading = readSkill("continue");
      const files = await readSkillInventory(folder,
        await collectLocalSkillInventory(folder, inferLocalSkillInventoryMode(skill), reading), skill.markdown, reading);
      if (reading.leftOut.length > 0) await options.onFilesLeftOut?.(describeLeftOutSkillFiles(skill.name, reading.leftOut));
      try {
        return { status: "available", source: await cacheProjectSkillFiles(companyId, skill, files) };
      } catch (error) {
        return { status: "missing", source: resolveRuntimeSkillMaterializedPath(companyId, skill),
          detail: `Failed to materialize skill files: ${error instanceof Error ? error.message : String(error)}` };
      }
    }

    if (folder?.project && skill.markdown && options.materializeMissing !== false && await isSkillPathOutside(folder)) {
      const files = await readSkillInventory(folder, [{ path: "SKILL.md", kind: "skill" }], skill.markdown, readSkill("continue"));
      if (files.length > 0) {
        await options.onFilesLeftOut?.(describeLeftOutSkillFolder(skill.name));
        try {
          return { status: "available", source: await cacheProjectSkillFiles(companyId, skill, files) };
        } catch (error) {
          return { status: "missing", source: resolveRuntimeSkillMaterializedPath(companyId, skill),
            detail: `Failed to materialize skill files: ${error instanceof Error ? error.message : String(error)}` };
        }
      }
    }

    try {
      const cache = runtimeSkillCacheSpec(resolveManagedSkillsRoot(companyId), skill);
      if (cache) {
        const cachedSource = await resolveRuntimeSkillCache(cache,
          async (relativePath) => (await readLoadedSkillFile(skill, relativePath, roots, db)).content,
          options.materializeMissing !== false,
          async () => (await getById(companyId, skill.id))?.key === skill.key);
        return cachedSource
          ? { status: "available", source: cachedSource }
          : { status: "missing", source: path.join(cache.entry, "files"), detail: buildMissingRuntimeSourceDetail(skill) };
      }
    } catch (error) {
      if (isStorageUnavailableError(error)) throw error;
      return {
        status: "missing", source: resolveRuntimeSkillMaterializedPath(companyId, skill),
        detail: `Failed to materialize skill files: ${error instanceof Error ? error.message : String(error)}`,
      };
    }

    if (options.materializeMissing === false) {
      const materializedPath = resolveRuntimeSkillMaterializedPath(companyId, skill);
      const materializedSource = await resolveExistingSkillDirectory(materializedPath);
      if (materializedSource) return { status: "available", source: materializedSource };
      return {
        status: "missing",
        source: materializedPath,
        detail: buildMissingRuntimeSourceDetail(skill),
      };
    }

    // Same contract as above: a materialization failure becomes a structured
    // "missing" resolution carrying the underlying error, so snapshots and the
    // UI can show the skill as broken instead of pretending it does not exist.
    try {
      const materializedSource = await materializeRuntimeSkillFiles(companyId, skill);
      if (materializedSource) return { status: "available", source: materializedSource };
      return {
        status: "missing",
        source: resolveRuntimeSkillMaterializedPath(companyId, skill),
        detail: buildMissingRuntimeSourceDetail(skill),
      };
    } catch (error) {
      return {
        status: "missing",
        source: resolveRuntimeSkillMaterializedPath(companyId, skill),
        detail: `Failed to materialize skill files: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  async function listRuntimeSkillEntries(
    companyId: string,
    options: RuntimeSkillEntryOptions = {},
  ): Promise<PaperclipSkillEntry[]> {
    return withRuntimeSkillEntries(companyId, options, entries => entries);
  }

  async function withRuntimeSkillEntries<T>(
    companyId: string,
    options: RuntimeSkillEntryOptions,
    consume: (entries: PaperclipSkillEntry[]) => T | Promise<T>,
  ): Promise<T> {
    if (options.onlyKeys?.size === 0 || (!options.onlyKeys && options.selectionConfig && !options.includeLegacy
      && readPaperclipSkillSyncPreference(options.selectionConfig).desiredSkills.length === 0)) {
      await options.selectVersions?.([]);
      return consume([]);
    }
    const requested = options.onlyKeys ?? (options.selectionConfig && !options.includeLegacy
      ? new Set(readPaperclipSkillSyncPreference(options.selectionConfig).desiredSkills) : null);
    const prepare = async (selected: RuntimeSkillEntryOptions, unrestrictedOnly: boolean, rows?: CompanySkill[]) => {
      const entries = await resolveRuntimeSkillEntries(companyId, selected, unrestrictedOnly, rows);
      return measureRunPhase("skills.consume", () => consume(entries));
    };
    // A native reader can consume public rows from the same statement that
    // resolved the driver bindings. Directory adapters must read their version
    // under the lease below. Restricted sources always use the full ACL path.
    if (options.publishVersion && !options.admittedVersionsOnly && requested?.size && visibility().canReadCompany(companyId)) {
      const environment = options.environmentRows?.filter(({ skill }) =>
        skill.companyId === companyId && skill.accessSourceId === null && requested.has(skill.key));
      const rows = environment?.length === requested.size ? environment
        : await measureRunPhase("skills.rows", () => db.select(runtimeSkillColumns).from(companySkills)
          .leftJoin(companySkillVersions, currentSkillVersion)
          .leftJoin(companySkillRepositorySnapshots, currentSkillPackage)
          .where(and(eq(companySkills.companyId, companyId), inArray(companySkills.key, [...requested]), isNull(companySkills.accessSourceId)))
          .orderBy(asc(companySkills.name), asc(companySkills.key)));
      if (rows.length === requested.size) return withSkillPackageReadScope(db, () => {
        for (const { version, receipt } of rows) if (version) packageReader.remember(version, receipt);
        return prepare({ ...options, onlyKeys: requested }, true, rows.map(row => toCompanySkill(row.skill)));
      });
    }
    const columns = { accessSourceId: companySkills.accessSourceId };
    let installed = requested?.size && visibility().canReadCompany(companyId) ? await db.select(columns)
      .from(companySkills).where(and(eq(companySkills.companyId, companyId), inArray(companySkills.key, [...requested]))) : [];
    if (requested && installed.some(skill => skill.accessSourceId !== null)) {
      installed = await db.select(columns).from(companySkills).where(and(eq(companySkills.companyId, companyId),
        inArray(companySkills.key, [...requested]), await visibility().condition(companyId)));
    }
    const preparedSelection = requested && installed.length === requested.size;
    if (!preparedSelection) {
      await measureRunPhase("skills.inventory", () => ensureSkillInventoryCurrent(companyId, { force: true }));
    }
    const resolve = async (selected: RuntimeSkillEntryOptions) => prepare(
      preparedSelection ? { ...selected, onlyKeys: requested } : selected,
      Boolean(preparedSelection && installed.every(skill => skill.accessSourceId === null)),
    );
    // Runtime assets use their own per-digest publication and retention.
    // Only directory consumers need the version-cache lease through consume.
    return withSkillPackageReadScope(db, () => {
      if (options.admittedVersionsOnly) return resolve({ ...options, snapshotLatest: false });
      if (options.publishVersion) return resolve(options);
      return withSkillVersionCacheLock(db, companyId, () => resolve(options), false, "shared");
    });
  }

  async function resolveRuntimeSkillEntries(
    companyId: string,
    options: RuntimeSkillEntryOptions,
    unrestrictedOnly = false,
    installed?: CompanySkill[],
  ): Promise<PaperclipSkillEntry[]> {
    const references = !options.onlyKeys && options.selectionConfig ? await listReferenceTargets(companyId) : [];
    const selectedKeys = options.onlyKeys ?? (options.selectionConfig ? new Set(
      (options.includeLegacy ? resolveLegacyPaperclipDesiredSkillNames : resolvePaperclipDesiredSkillNames)(
        options.selectionConfig, references.map(skill => ({ key: skill.key, runtimeName: buildSkillRuntimeName(skill.key, skill.slug) }))),
    ) : undefined);
    const skills = installed ?? await measureRunPhase("skills.rows", () => readFullSkillRows(companyId, selectedKeys, unrestrictedOnly));
    // A pin follows its original owner across renames. Reuse the authorized
    // rows in the common case and batch any missing owners under the same ACL.
    const pins = [...options.versionSelections ?? []].filter((pair): pair is [string, string] =>
      Boolean(pair[1]) && (!selectedKeys || selectedKeys.has(pair[0])));
    const ids = installed ? [] : skills.flatMap(skill => !options.versionSelections?.get(skill.key) && skill.currentVersionId ? [skill.currentVersionId] : []);
    const versions = await packageReader.prefetch(companyId, [...ids, ...pins.map(([, id]) => id)]);
    if (pins.length) {
      const owners = new Map(skills.map(skill => [skill.id, skill]));
      const byVersion = new Map(versions.map(version => [version.id, version.companySkillId]));
      const missing = [...new Set(pins.flatMap(([, id]) => {
        const owner = byVersion.get(id);
        return owner && !owners.has(owner) ? [owner] : [];
      }))];
      if (missing.length) {
        const rows = await db.select(selectCompanySkillColumns()).from(companySkills).where(and(
          eq(companySkills.companyId, companyId), inArray(companySkills.id, missing), await visibility().condition(companyId)));
        for (const row of rows) owners.set(row.id, toCompanySkill(row));
      }
      // Preserve selection order even when the saved JSONB map orders keys differently.
      for (const [key, id] of pins) {
        const index = skills.findIndex(skill => skill.key === key);
        if (index !== -1) skills.splice(index, 1);
        const owner = owners.get(byVersion.get(id)!);
        if (owner) skills.splice(index === -1 ? skills.length : index, 0,
          { ...owner, key, slug: owner.key === key ? owner.slug : key.split("/").at(-1)! });
      }
    }

    const roots = projectRootsOnce(companyId, db);
    const selected: Array<{ skill: CompanySkill; selection: RuntimeSkillVersionSelection; installedResolution: RuntimeSkillSourceResolution | null }> = [];
    for (let skill of skills) {
      if (selectedKeys && !selectedKeys.has(skill.key)) continue;
      let installedResolution: RuntimeSkillSourceResolution | null = null;
      const unpinned = !options.versionSelections?.get(skill.key);
      const followsLocalFolder = Boolean(options.snapshotLatest && unpinned && skill.sourceType === "local_path"
        && skill.metadata?.sourceKind !== "paperclip_bundled");
      const installedFolder = followsLocalFolder ? await skillFolder(skill, roots) : null;
      const installedDirectory = installedFolder && await isUsableSkillFolder(installedFolder) ? installedFolder.directory : null;
      if (installedDirectory) await keepRealDirectory(skill, installedFolder!, db);
      const isFolderOutside = installedFolder !== null && !installedDirectory && await isSkillPathOutside(installedFolder);
      if (isFolderOutside) await options.onFilesLeftOut?.(describeLeftOutSkillFolder(skill.name));
      const installedVersion = installedDirectory && skill.currentVersionId
        ? await readVersionMetadata(companyId, skill.id, skill.currentVersionId) : null;
      const installedManifest = installedVersion?.packageSnapshotId
        ? await packages.manifest(companyId, installedVersion.packageSnapshotId) : null;
      const installedUnchanged = installedDirectory && installedVersion && installedManifest
        && skillVersionUsesWholePackage(installedVersion, installedManifest)
        ? await verifyFileManifest(installedDirectory, installedManifest.files)
        : false;
      if (followsLocalFolder && !installedUnchanged && (!skill.currentVersionId || installedDirectory)) {
        // Capture installed bytes only. Older remote imports can have no
        // version yet; execution must not fetch their missing files upstream.
        const installed: RuntimeSkillSourceResolution | null = installedDirectory ? { status: "available", source: installedDirectory }
          : await resolveRuntimeSkillSource(companyId, skill, { ...options, snapshotLatest: false, materializeMissing: false }, roots);
        const reading = readSkill("continue");
        const inventory = installed?.status === "available"
          ? await collectVersionFileInventoryFromDirectory(
            installedDirectory ? installedFolder! : { directory: installed.source, project: null }, skill.markdown, reading)
          : (isFolderOutside || skill.fileInventory.length === 1 && skill.fileInventory[0]?.path === "SKILL.md") && skill.markdown
            ? [{ path: "SKILL.md", kind: "skill" as const, content: skill.markdown }] : null;
        const expected = inferLocalSkillInventoryMode(skill) === "project_root"
          ? reading.leftOut.filter((file) => isProjectRootSkillPath(file.path)) : reading.leftOut;
        if (expected.length > 0) await options.onFilesLeftOut?.(describeLeftOutSkillFiles(skill.name, expected));
        if (inventory) {
          const previous = installedVersion ?? (skill.currentVersionId ? await readVersionMetadata(companyId, skill.id, skill.currentVersionId) : null);
          const previousHash = previous?.packageSnapshotId && skillVersionUsesWholePackage(previous,
            installedManifest ?? await packages.manifest(companyId, previous.packageSnapshotId))
            ? (await packages.descriptor(companyId, previous.packageSnapshotId)).contentHash
            : previous ? skillSnapshotHash(await packages.versionFiles(previous)) : null;
          if (previousHash !== skillSnapshotHash(inventory)) {
            const version = await createVersion(companyId, skill.id, { label: "Execution snapshot" }, { type: "system" },
              { skipInventoryRefresh: true, skill, fileInventory: inventory });
            skill = { ...skill, currentVersionId: version.id };
          }
        } else installedResolution = installed;
      }
      const versionId = options.versionSelections?.get(skill.key)
        ?? (options.snapshotLatest || skill.sourceType !== "local_path" || skill.metadata?.sourceKind === "paperclip_bundled" || skill.accessSourceId ? skill.currentVersionId : null);
      if (skill.sourceType === "managed" && !versionId) throw unprocessable("Managed skill has no committed version.");
      selected.push({ skill, installedResolution, selection: {
        companyId, skillId: skill.id, key: skill.key, runtimeName: buildSkillRuntimeName(skill.key, skill.slug),
        versionId, currentVersionId: skill.currentVersionId, followsLocalFolder,
      } });
    }
    const admitted = await options.selectVersions?.(selected.map(item => item.selection));
    const admittedItems = selected.filter(({ selection }) => !admitted || admitted.has(selection.key));
    const resolvedEntries = await Promise.all(
      admittedItems.map(async ({ skill, selection, installedResolution }): Promise<PaperclipSkillEntry | null> => {
        const sourceResolution = installedResolution ?? await resolveRuntimeSkillSource(companyId, skill, {
          ...options, ...(options.snapshotLatest ? { materializeMissing: false } : {}),
          versionSelections: new Map([[selection.key, selection.versionId]]),
        }, roots);
        if (!sourceResolution) return null;
        const { status, detail, ...source } = sourceResolution;
        return {
          key: selection.key,
          runtimeName: selection.runtimeName,
          versionId: selection.versionId,
          currentVersionId: selection.currentVersionId,
          ...source,
          sourceStatus: status,
          missingDetail: detail ?? null,
        };
      }),
    );
    const out = resolvedEntries.filter((entry): entry is PaperclipSkillEntry => entry !== null);
    out.sort((left, right) => left.key.localeCompare(right.key));
    return out;
  }

  async function importPackageFiles(
    companyId: string,
    files: Record<string, string>,
    options?: {
      onConflict?: PackageSkillConflictStrategy;
      /** Managed plugin namespaces may share a slug while retaining separate canonical records. */
      allowSlugCollision?: boolean;
      skipInventoryRefresh?: boolean;
    },
  ): Promise<ImportPackageSkillResult[]> {
    if (!options?.skipInventoryRefresh) await ensureSkillInventoryCurrent(companyId);
    const normalizedFiles = normalizePackageFileMap(files);
    const importedSkills = readInlineSkillImports(companyId, normalizedFiles);
    if (importedSkills.length === 0) return [];

    // Conflict handling must never bypass source and reserved-key checks. In
    // particular, the safe default "skip" path still validates the incoming
    // package before returning the existing skill.
    for (const skill of importedSkills) {
      assertImportedSkillKeyAllowed(skill);
      assertImportedSkillSourceAllowed(skill);
    }

    const conflictStrategy = options?.onConflict ?? "skip";
    const existingSkills = await readFullSkillRows(companyId);
    const existingByKey = new Map(existingSkills.map((skill) => [skill.key, skill]));
    const existingBySlug = new Map(
      existingSkills.map((skill) => [normalizeSkillSlug(skill.slug) ?? skill.slug, skill]),
    );
    const usedSlugs = new Set(existingBySlug.keys());
    const usedKeys = new Set(existingByKey.keys());

    const toPersist: ImportedSkill[] = [];
    const prepared: Array<{
      skill: ImportedSkill;
      originalKey: string;
      originalSlug: string;
      actionHint: "created" | "renamed" | "replaced";
      reason: string | null;
    }> = [];
    const out: ImportPackageSkillResult[] = [];

    for (const importedSkill of importedSkills) {
      const originalKey = importedSkill.key;
      const originalSlug = importedSkill.slug;
      const normalizedSlug = normalizeSkillSlug(importedSkill.slug) ?? importedSkill.slug;
      const existingByIncomingKey = existingByKey.get(importedSkill.key) ?? null;
      const existingByIncomingSlug = existingBySlug.get(normalizedSlug) ?? null;
      const conflict = existingByIncomingKey ?? (options?.allowSlugCollision ? null : existingByIncomingSlug);

      if (!conflict || conflictStrategy === "replace") {
        const skillToPersist = conflict && conflict.key !== importedSkill.key
          ? {
              ...importedSkill,
              key: conflict.key,
              slug: conflict.slug,
              metadata: {
                ...(importedSkill.metadata ?? {}),
                skillKey: conflict.key,
                importedFromSkillKey: originalKey,
                importedFromSkillSlug: originalSlug,
              },
            }
          : importedSkill;
        toPersist.push(skillToPersist);
        prepared.push({
          skill: skillToPersist,
          originalKey,
          originalSlug,
          actionHint: conflict ? "replaced" : "created",
          reason: conflict ? "Existing skill matched; explicit replace strategy." : null,
        });
        usedSlugs.add(normalizeSkillSlug(skillToPersist.slug) ?? skillToPersist.slug);
        usedKeys.add(skillToPersist.key);
        continue;
      }

      if (conflictStrategy === "skip") {
        out.push({
          skill: conflict,
          action: "skipped",
          originalKey,
          originalSlug,
          requestedRefs: Array.from(new Set([originalKey, originalSlug])),
          reason: "Existing skill matched; skip strategy.",
        });
        continue;
      }

      const renamedSlug = uniqueSkillSlug(normalizedSlug || "skill", usedSlugs);
      const renamedKey = uniqueImportedSkillKey(companyId, renamedSlug, usedKeys);
      const renamedSkill: ImportedSkill = {
        ...importedSkill,
        slug: renamedSlug,
        key: renamedKey,
        metadata: {
          ...(importedSkill.metadata ?? {}),
          skillKey: renamedKey,
          importedFromSkillKey: originalKey,
          importedFromSkillSlug: originalSlug,
        },
      };
      toPersist.push(renamedSkill);
      prepared.push({
        skill: renamedSkill,
        originalKey,
        originalSlug,
        actionHint: "renamed",
        reason: `Existing skill matched; renamed to ${renamedSlug}.`,
      });
      usedSlugs.add(renamedSlug);
      usedKeys.add(renamedKey);
    }

    if (toPersist.length === 0) return out;

    const snapshots = new Map<string, CompanySkillVersionFileInventoryEntry[]>();
    for (const skill of toPersist) {
      const prefix = skill.packageDir ? `${skill.packageDir}/` : "";
      snapshots.set(skill.key, skill.fileInventory.map(entry => {
        const sourcePath = entry.path === "SKILL.md"
          ? Object.keys(normalizedFiles).find(name => name.toLowerCase() === `${prefix}SKILL.md`.toLowerCase())
          : `${prefix}${entry.path}`;
        const content = sourcePath ? normalizedFiles[sourcePath] : undefined;
        if (content === undefined) throw unprocessable("Imported package is missing a declared skill file.");
        return { ...entry, content };
      }));
    }
    const persisted = await upsertImportedSkills(companyId, toPersist, db, { snapshots });
    for (let index = 0; index < prepared.length; index += 1) {
      const persistedSkill = persisted[index];
      const preparedSkill = prepared[index];
      if (!persistedSkill || !preparedSkill) continue;
      out.push({
        skill: persistedSkill,
        action: preparedSkill.actionHint,
        originalKey: preparedSkill.originalKey,
        originalSlug: preparedSkill.originalSlug,
        requestedRefs: Array.from(new Set([preparedSkill.originalKey, preparedSkill.originalSlug])),
        reason: preparedSkill.reason,
      });
    }

    return out;
  }

  async function upsertImportedSkills(
    companyId: string,
    imported: ImportedSkill[],
    database: DbOrTransaction = db,
    options: { includeFolderPath?: boolean; snapshots?: Map<string, CompanySkillVersionFileInventoryEntry[]>;
      bases?: Map<string, CompanySkill>; publication?: SkillContentPublication } = {},
  ): Promise<CompanySkill[]> {
    const out: CompanySkill[] = [];
    const bundledFolders = new Map<string, Awaited<ReturnType<typeof folderSvc.ensureBundledCategory>>>();
    for (const skill of imported) {
      assertImportedSkillKeyAllowed(skill);
      assertImportedSkillSourceAllowed(skill);
      const existing = options.bases?.get(skill.key) ?? await getByKey(companyId, skill.key, database, options);
      const existingMeta = existing ? getSkillMeta(existing) : {};
      const incomingMeta = skill.metadata && isPlainRecord(skill.metadata) ? skill.metadata : {};
      const incomingOwner = asString(incomingMeta.owner);
      const incomingRepo = asString(incomingMeta.repo);
      const incomingKind = asString(incomingMeta.sourceKind);
      if (existing?.currentVersionId && incomingKind === "paperclip_bundled") {
        out.push(existing);
        continue;
      }
      if (
        existing
        && existingMeta.sourceKind === "paperclip_bundled"
        && incomingKind === "github"
        && incomingOwner === "paperclipai"
        && incomingRepo === "paperclip"
      ) {
        out.push(existing);
        continue;
      }

      const metadata = {
        ...(skill.metadata ?? {}),
        skillKey: skill.key,
      };
      const parsed = parseFrontmatterMarkdown(skill.markdown);
      const storeMetadata = readSkillStoreMetadata(parsed.frontmatter, metadata);
      const bundledCategory = paperclipBundledFolderCategory(skill.key, incomingMeta);
      let bundledFolder = bundledCategory ? bundledFolders.get(bundledCategory) : undefined;
      if (bundledCategory && !bundledFolder) {
        bundledFolder = await folderSvc.ensureBundledCategory(companyId, bundledFolderLabel(bundledCategory));
        bundledFolders.set(bundledCategory, bundledFolder);
      }
      const projectId = asString(incomingMeta.projectId);
      const projectName = asString(incomingMeta.projectName);
      const projectFolder = !existing && incomingKind === "project_scan" && projectId && projectName
        ? await folderSvc.ensureProjectFolder(companyId, projectId, projectName)
        : null;
      const values: ImportedSkillPersistValues = {
        companyId,
        folderId: bundledFolder?.id ?? projectFolder?.id ?? existing?.folderId ?? null,
        key: skill.key,
        slug: skill.slug,
        name: skill.name,
        description: skill.description,
        markdown: skill.markdown,
        accessSourceId: typeof skill.metadata?.accessSourceId === "string" ? skill.metadata.accessSourceId : existing?.accessSourceId ?? null,
        sourceType: skill.sourceType,
        sourceLocator: skill.sourceLocator,
        sourceRef: skill.sourceRef,
        trustLevel: skill.trustLevel,
        compatibility: skill.compatibility,
        fileInventory: serializeFileInventory(skill.fileInventory),
        iconUrl: storeMetadata.iconUrl ?? existing?.iconUrl ?? null,
        color: storeMetadata.color ?? existing?.color ?? null,
        tagline: storeMetadata.tagline ?? existing?.tagline ?? null,
        authorName: storeMetadata.authorName ?? existing?.authorName ?? null,
        homepageUrl: storeMetadata.homepageUrl ?? existing?.homepageUrl ?? null,
        categories: storeMetadata.categories.length > 0 ? storeMetadata.categories : existing?.categories ?? [],
        sharingScope: existing?.sharingScope ?? "company",
        installCount: existing?.installCount ?? 1,
        metadata,
        updatedAt: new Date(),
      };
      const files = options.snapshots?.get(skill.key) ?? (incomingKind === "paperclip_bundled" && skill.sourceLocator
        ? await collectVersionFileInventoryFromDirectory({ directory: normalizeSourceLocatorDirectory(skill.sourceLocator)!, project: null }) : undefined);
      if (files) {
        const candidate = await managedContent.prepare(companyId, files);
        const publish = (database: DbOrTransaction, base: CompanySkill | null) => {
          const content = database === db ? managedContent : managedSkillContent(database as Db, packageDb);
          return base
            ? content.publish(base, candidate, values, { type: "system" }, {
              ...options.publication, reuseCurrentVersion: true, validate: async tx => {
                await visibility(tx).assertSkill(companyId, base.id);
                await options.publication?.validate?.(tx);
              },
            })
            : content.create(values, candidate, { type: "system" }, options.publication);
        };
        const saved = !existing && incomingKind === "paperclip_bundled"
          ? await database.transaction(async tx => {
            await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`${companyId}:${skill.slug}`}, 0))`);
            const concurrent = await getByKey(companyId, skill.key, tx, options);
            return concurrent?.currentVersionId ? concurrent : toCompanySkill((await publish(tx, concurrent)).skill);
          })
          : toCompanySkill((await publish(database, existing)).skill);
        out.push(saved);
        continue;
      }
      if (existing && importedSkillPersistValuesMatchExisting(existing, values)) {
        out.push(existing);
        continue;
      }
      const row = existing
        ? await database
          .update(companySkills)
          .set(values)
          .where(eq(companySkills.id, existing.id))
          .returning()
          .then((rows) => rows[0] ?? null)
        : await database
          .insert(companySkills)
          .values(values)
          .returning()
          .then((rows) => rows[0] ?? null);
      if (!row) throw notFound("Failed to persist company skill");
      out.push(toCompanySkill(row));
    }
    invalidateCompanySkillInventoryFreshness(db, companyId);
    return out;
  }

  async function snapshotRemoteImports(imported: ImportedSkill[]) {
    const snapshots = new Map<string, CompanySkillVersionFileInventoryEntry[]>();
    for (const skill of imported) {
      assertImportedSkillSourceAllowed(skill);
      const files: CompanySkillVersionFileInventoryEntry[] = [];
      let bytes = Buffer.byteLength(skill.markdown);
      if (skill.fileInventory.length > MAX_SKILL_SNAPSHOT_FILES || bytes > MAX_SKILL_SNAPSHOT_BYTES) {
        throw unprocessable("Skill exceeds package limits.");
      }
      for (const entry of skill.fileInventory) {
        assertSkillSnapshotPath(entry.path);
        if (entry.path === "SKILL.md") { files.push({ ...entry, content: skill.markdown }); continue; }
        if (skill.sourceType !== "github" && skill.sourceType !== "skills_sh") throw unprocessable("Source has no complete immutable file inventory.");
        const metadata = skill.metadata ?? {};
        const owner = asString(metadata.owner);
        const repo = asString(metadata.repo);
        if (!owner || !repo || !isPinnedCommitRef(skill.sourceRef)) throw unprocessable("Repository revision is not pinned.");
        const dir = typeof metadata.repoSkillDir === "string" ? normalizeGitHubSkillDirectory(metadata.repoSkillDir, "") : skill.slug;
        const url = resolveRawGitHubUrl(asString(metadata.hostname) ?? "github.com", owner, repo, skill.sourceRef!, path.posix.join(dir, entry.path));
        const response = await ghFetch(url);
        if (response.status === 404 || response.status === 410) throw new RemoteSkillSourceUnavailableError(`Installed file ${entry.path} no longer exists at its source: ${response.status}`);
        if (!response.ok) throw unprocessable(`Could not acquire installed file ${entry.path}: ${response.status}`);
        if (!response.body) throw unprocessable("Installed file response has no body.");
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        try {
          while (true) {
            const part = await reader.read();
            if (part.done) break;
            bytes += part.value.byteLength;
            if (bytes > MAX_SKILL_SNAPSHOT_BYTES) throw unprocessable("Skill exceeds package limits.");
            chunks.push(part.value);
          }
        } finally { await reader.cancel(); reader.releaseLock(); }
        files.push(snapshotFile(entry.path, entry.kind, Buffer.concat(chunks)));
      }
      snapshots.set(skill.key, files);
    }
    return snapshots;
  }

  async function captureLegacyInstallation(companyId: string, skillId: string) {
    const skill = await getById(companyId, skillId);
    if (!skill) throw notFound("Skill not found");
    if (skill.sourceType !== "github" && skill.sourceType !== "skills_sh" && skill.sourceType !== "url") {
      throw unprocessable("Legacy installation has no exact remote source.");
    }
    if (skill.sourceType !== "url" && !isPinnedCommitRef(skill.sourceRef)) {
      throw unprocessable("Legacy repository revision is not pinned.");
    }
    return (await snapshotRemoteImports([skill])).get(skill.key)!;
  }

  async function findKeyOfSameFolder(companyId: string, skill: ImportedSkill): Promise<string | null> {
    const realFolder = async (locator: string | null) => {
      const directory = normalizeSourceLocatorDirectory(locator);
      return directory && await fs.realpath(directory).catch(() => null);
    };
    if (!skill.key.startsWith("local/") || await getByKey(companyId, skill.key)) return null;
    const saved = await db.select({ key: companySkills.key, sourceLocator: companySkills.sourceLocator }).from(companySkills)
      .where(and(eq(companySkills.companyId, companyId), eq(companySkills.sourceType, "local_path"), eq(companySkills.slug, skill.slug)));
    const folder = await realFolder(skill.sourceLocator);
    for (const { key, sourceLocator } of saved) if (folder && key.startsWith("local/") && await realFolder(sourceLocator) === folder) return key;
    return null;
  }

  async function importFromSource(companyId: string, source: string): Promise<CompanySkillImportResult> {
    await ensureSkillInventoryCurrent(companyId);
    const parsed = parseSkillImportSourceInput(source);
    const local = !/^https?:\/\//i.test(parsed.resolvedSource);
    if (local) {
      await assertLocalImportSourceAllowed(companyId, parsed.resolvedSource);
    }
    const { skills, warnings } = local
      ? {
        skills: (await readLocalSkillImports(companyId, await localImportPath(companyId, parsed.resolvedSource),
          (directory) => localSkillFolder(companyId, directory, projectRootsOnce(companyId, db), true)).catch((error) => { throw skillImportError(error); }))
          .filter((skill) => !parsed.requestedSkillSlug || skill.slug === parsed.requestedSkillSlug),
        warnings: parsed.warnings,
      }
      : await readUrlSkillImports(companyId, parsed.resolvedSource, parsed.requestedSkillSlug)
        .then((result) => ({
          skills: result.skills,
          warnings: [...parsed.warnings, ...result.warnings],
        }));
    const filteredSkills = parsed.requestedSkillSlug
      ? skills.filter((skill) => skill.slug === parsed.requestedSkillSlug)
      : skills;
    if (filteredSkills.length === 0) {
      throw unprocessable(
        parsed.requestedSkillSlug
          ? `Skill ${parsed.requestedSkillSlug} was not found in the provided source.`
          : "No skills were found in the provided source.",
      );
    }
    // Override sourceType/sourceLocator for skills imported via skills.sh
    if (parsed.originalSkillsShUrl) {
      for (const skill of filteredSkills) {
        skill.sourceType = "skills_sh";
        skill.sourceLocator = parsed.originalSkillsShUrl;
        if (skill.metadata) {
          (skill.metadata as Record<string, unknown>).sourceKind = "skills_sh";
        }
        skill.key = deriveCanonicalSkillKey(companyId, skill);
      }
    }
    for (const skill of local ? filteredSkills : []) skill.key = await findKeyOfSameFolder(companyId, skill) ?? skill.key;
    const imported = await upsertImportedSkills(companyId, filteredSkills, db,
      local ? {} : { snapshots: await snapshotRemoteImports(filteredSkills) });
    return { imported, warnings };
  }

  async function listTestInputs(companyId: string, skillId: string): Promise<CompanySkillTestInput[]> {
    const skill = await getById(companyId, skillId);
    if (!skill) throw notFound("Skill not found");
    const rows = await db
      .select()
      .from(companySkillTestInputs)
      .where(and(
        eq(companySkillTestInputs.companyId, companyId),
        eq(companySkillTestInputs.skillId, skillId),
        isNull(companySkillTestInputs.deletedAt),
      ))
      .orderBy(asc(companySkillTestInputs.name), asc(companySkillTestInputs.createdAt));
    return rows.map(toCompanySkillTestInput);
  }

  async function createTestInput(
    companyId: string,
    skillId: string,
    input: CompanySkillTestInputCreateRequest,
    actor: SkillActor | null = null,
  ): Promise<CompanySkillTestInput> {
    const skill = await getById(companyId, skillId);
    if (!skill) throw notFound("Skill not found");
    const row = await db
      .insert(companySkillTestInputs)
      .values({
        companyId,
        skillId,
        name: input.name.trim(),
        content: input.content,
        createdBy: actor?.type === "agent"
          ? actor.agentId ?? null
          : actor?.type === "user"
            ? actor.userId ?? null
            : null,
      })
      .returning()
      .then((rows) => rows[0] ?? null);
    if (!row) throw notFound("Failed to persist test input");
    return toCompanySkillTestInput(row);
  }

  async function updateTestInput(
    companyId: string,
    skillId: string,
    inputId: string,
    input: CompanySkillTestInputUpdateRequest,
  ): Promise<CompanySkillTestInput | null> {
    const patch: Partial<typeof companySkillTestInputs.$inferInsert> = { updatedAt: new Date() };
    if (input.name !== undefined) patch.name = input.name.trim();
    if (input.content !== undefined) patch.content = input.content;
    const row = await db
      .update(companySkillTestInputs)
      .set(patch)
      .where(and(
        eq(companySkillTestInputs.companyId, companyId),
        eq(companySkillTestInputs.skillId, skillId),
        eq(companySkillTestInputs.id, inputId),
        isNull(companySkillTestInputs.deletedAt),
      ))
      .returning()
      .then((rows) => rows[0] ?? null);
    return row ? toCompanySkillTestInput(row) : null;
  }

  async function deleteTestInput(companyId: string, skillId: string, inputId: string): Promise<CompanySkillTestInput | null> {
    const row = await db
      .update(companySkillTestInputs)
      .set({ deletedAt: new Date(), updatedAt: new Date() })
      .where(and(
        eq(companySkillTestInputs.companyId, companyId),
        eq(companySkillTestInputs.skillId, skillId),
        eq(companySkillTestInputs.id, inputId),
        isNull(companySkillTestInputs.deletedAt),
      ))
      .returning()
      .then((rows) => rows[0] ?? null);
    return row ? toCompanySkillTestInput(row) : null;
  }

  async function listTestRunTemplates(companyId: string): Promise<CompanySkillTestRunTemplate[]> {
    const rows = await db
      .select()
      .from(companySkillTestRunTemplates)
      .where(and(eq(companySkillTestRunTemplates.companyId, companyId), isNull(companySkillTestRunTemplates.deletedAt)))
      .orderBy(asc(companySkillTestRunTemplates.name), asc(companySkillTestRunTemplates.createdAt));
    return [
      builtInSkillTestRunTemplate(companyId),
      ...rows.map(toCompanySkillTestRunTemplate),
    ];
  }

  async function createTestRunTemplate(
    companyId: string,
    input: CompanySkillTestRunTemplateCreateRequest,
    actor: SkillActor | null = null,
  ): Promise<CompanySkillTestRunTemplate> {
    validateSkillTestTemplatePlaceholders(input.body);
    const row = await db
      .insert(companySkillTestRunTemplates)
      .values({
        companyId,
        name: input.name.trim(),
        description: input.description?.trim() || null,
        body: input.body,
        createdByAgentId: actor?.type === "agent" ? actor.agentId ?? null : null,
        createdByUserId: actor?.type === "user" ? actor.userId ?? null : null,
        updatedByAgentId: actor?.type === "agent" ? actor.agentId ?? null : null,
        updatedByUserId: actor?.type === "user" ? actor.userId ?? null : null,
      })
      .returning()
      .then((rows) => rows[0] ?? null);
    if (!row) throw notFound("Failed to persist test run template");
    return toCompanySkillTestRunTemplate(row);
  }

  async function updateTestRunTemplate(
    companyId: string,
    templateId: string,
    input: CompanySkillTestRunTemplateUpdateRequest,
    actor: SkillActor | null = null,
  ): Promise<CompanySkillTestRunTemplate | null> {
    if (templateId === BUILT_IN_SKILL_TEST_RUN_TEMPLATE_ID) {
      throw unprocessable("Built-in test run templates are read-only.");
    }
    if (input.body !== undefined) {
      validateSkillTestTemplatePlaceholders(input.body);
    }
    const patch: Partial<typeof companySkillTestRunTemplates.$inferInsert> = {
      updatedAt: new Date(),
      updatedByAgentId: actor?.type === "agent" ? actor.agentId ?? null : null,
      updatedByUserId: actor?.type === "user" ? actor.userId ?? null : null,
    };
    if (input.name !== undefined) patch.name = input.name.trim();
    if (input.description !== undefined) patch.description = input.description?.trim() || null;
    if (input.body !== undefined) patch.body = input.body;
    const row = await db
      .update(companySkillTestRunTemplates)
      .set(patch)
      .where(and(
        eq(companySkillTestRunTemplates.companyId, companyId),
        eq(companySkillTestRunTemplates.id, templateId),
        isNull(companySkillTestRunTemplates.deletedAt),
      ))
      .returning()
      .then((rows) => rows[0] ?? null);
    return row ? toCompanySkillTestRunTemplate(row) : null;
  }

  async function deleteTestRunTemplate(companyId: string, templateId: string): Promise<CompanySkillTestRunTemplate | null> {
    if (templateId === BUILT_IN_SKILL_TEST_RUN_TEMPLATE_ID) {
      throw unprocessable("Built-in test run templates are read-only.");
    }
    const row = await db
      .update(companySkillTestRunTemplates)
      .set({ deletedAt: new Date(), updatedAt: new Date() })
      .where(and(
        eq(companySkillTestRunTemplates.companyId, companyId),
        eq(companySkillTestRunTemplates.id, templateId),
        isNull(companySkillTestRunTemplates.deletedAt),
      ))
      .returning()
      .then((rows) => rows[0] ?? null);
    return row ? toCompanySkillTestRunTemplate(row) : null;
  }

  async function resolveTestRunTemplateSnapshot(
    companyId: string,
    input: CompanySkillTestRunCreateRequest,
  ): Promise<CompanySkillTestRunTemplateSnapshot | null> {
    if (input.templateSnapshot !== undefined) {
      const snapshot = input.templateSnapshot;
      if (!snapshot || snapshot.templateId === null) return null;
      validateSkillTestTemplatePlaceholders(snapshot.templateBody ?? "");
      return {
        templateId: snapshot.templateId,
        templateName: snapshot.templateName,
        templateBody: snapshot.templateBody,
      };
    }

    const templateId = input.templateId === undefined ? BUILT_IN_SKILL_TEST_RUN_TEMPLATE_ID : input.templateId;
    if (templateId === null) return null;
    if (templateId === BUILT_IN_SKILL_TEST_RUN_TEMPLATE_ID) {
      const template = builtInSkillTestRunTemplate(companyId);
      return {
        templateId: template.id,
        templateName: template.name,
        templateBody: template.body,
      };
    }
    const row = await db
      .select()
      .from(companySkillTestRunTemplates)
      .where(and(
        eq(companySkillTestRunTemplates.companyId, companyId),
        eq(companySkillTestRunTemplates.id, templateId),
        isNull(companySkillTestRunTemplates.deletedAt),
      ))
      .then((rows) => rows[0] ?? null);
    if (!row) throw notFound("Test run template not found");
    return {
      templateId: row.id,
      templateName: row.name,
      templateBody: row.body,
    };
  }

  async function ensureRunSkillVersion(
    companyId: string,
    skill: CompanySkill,
    actor: SkillActor | null,
  ): Promise<CompanySkillVersion> {
    const currentSnapshot = serializeVersionFileInventory(await collectVersionFileInventory(companyId, skill));
    if (currentSnapshot.length === 0) {
      throw unprocessable("Cannot run a skill test for a skill with zero files.");
    }

    const currentVersion = skill.currentVersionId ? await getVersion(companyId, skill.id, skill.currentVersionId) : null;
    if (!currentVersion || !versionInventorySnapshotEqual(currentVersion.fileInventory, currentSnapshot)) {
      return createVersion(companyId, skill.id, { label: "Auto version for test run" }, actor);
    }
    return currentVersion;
  }

  function snapshotAgentConfig(agent: Awaited<ReturnType<typeof agents.getById>>) {
    if (!agent) return {};
    const adapterConfig = isPlainRecord(agent.adapterConfig) ? agent.adapterConfig : {};
    const runtimeConfig = isPlainRecord(agent.runtimeConfig) ? agent.runtimeConfig : {};
    return {
      agentId: agent.id,
      name: agent.name,
      role: agent.role,
      adapterType: agent.adapterType,
      model: asString(adapterConfig.model) ?? asString(runtimeConfig.model) ?? null,
      adapterConfig,
      runtimeConfig,
      assignedSkills: isPlainRecord(adapterConfig.paperclipSkillSync)
        ? adapterConfig.paperclipSkillSync
        : null,
      instructionsRef:
        asString(adapterConfig.instructionsFilePath) ??
        asString(adapterConfig.instructionsPath) ??
        asString(adapterConfig.instructionsRef) ??
        null,
    };
  }

  async function testRunCostByIssueIds(companyId: string, issueIds: string[]) {
    if (issueIds.length === 0) return new Map<string, ReturnType<typeof emptyTestRunCost>>();
    const rows = await db
      .select({
        issueId: costEvents.issueId,
        costCents: sql<number>`coalesce(sum(${costEvents.costCents}), 0)::double precision`,
        inputTokens: sql<number>`coalesce(sum(${costEvents.inputTokens}), 0)::int`,
        cachedInputTokens: sql<number>`coalesce(sum(${costEvents.cachedInputTokens}), 0)::int`,
        outputTokens: sql<number>`coalesce(sum(${costEvents.outputTokens}), 0)::int`,
      })
      .from(costEvents)
      .where(and(eq(costEvents.companyId, companyId), inArray(costEvents.issueId, issueIds)))
      .groupBy(costEvents.issueId);
    return new Map(rows.flatMap((row) => row.issueId
      ? [[row.issueId, {
        costCents: Number(row.costCents ?? 0),
        inputTokens: Number(row.inputTokens ?? 0),
        cachedInputTokens: Number(row.cachedInputTokens ?? 0),
        outputTokens: Number(row.outputTokens ?? 0),
      }]]
      : []));
  }

  async function hydrateTestRuns(companyId: string, rows: CompanySkillTestRunRow[]): Promise<CompanySkillTestRun[]> {
    const costByIssueId = await testRunCostByIssueIds(companyId, rows.map((row) => row.issueId));
    return rows.map((row) => toCompanySkillTestRun(
      row,
      costByIssueId.get(row.issueId) ?? emptyTestRunCost(),
      Boolean(row.harnessIssueDeletedAt),
    ));
  }

  async function createTestRun(
    companyId: string,
    skillId: string,
    input: CompanySkillTestRunCreateRequest,
    actor: SkillActor | null,
    deps: {
      createHarnessIssue: (issue: {
        id: string;
        title: string;
        description: string;
        assigneeAgentId: string;
        harnessKind: "skill_test";
        workMode: "skill_test";
        status: "todo";
        originKind: "skill_test";
        originId: string;
        originFingerprint: string;
      }) => Promise<{ id: string }>;
      wakeHarnessIssue: (issueId: string, agentId: string) => Promise<unknown>;
      cleanupHarnessIssue?: (issueId: string) => Promise<unknown>;
      retentionDays?: number;
    },
  ): Promise<CompanySkillTestRun> {
    const skill = await getById(companyId, skillId);
    if (!skill) throw notFound("Skill not found");
    const agent = await agents.getById(input.agentId);
    if (!agent || agent.companyId !== companyId) throw notFound("Agent not found");
    if (agent.status === "paused") throw unprocessable("Paused agents cannot run skill tests.");

    const sourceInput = input.inputId
      ? await db
        .select()
        .from(companySkillTestInputs)
        .where(and(
          eq(companySkillTestInputs.companyId, companyId),
          eq(companySkillTestInputs.skillId, skillId),
          eq(companySkillTestInputs.id, input.inputId),
          isNull(companySkillTestInputs.deletedAt),
        ))
        .then((rows) => rows[0] ?? null)
      : null;
    if (input.inputId && !sourceInput) throw notFound("Test input not found");
    const inputSnapshot = (sourceInput?.content ?? input.content ?? "").trim();
    if (!inputSnapshot) throw unprocessable("Test input content cannot be empty.");

    // Re-run pins the viewed run's version so the new run reproduces the same
    // snapshots; a plain run auto-snapshots the live head.
    const version = input.skillVersionId
      ? await getVersion(companyId, skillId, input.skillVersionId)
      : await ensureRunSkillVersion(companyId, skill, actor);
    if (!version) throw notFound("Skill version not found");
    const runId = randomUUID();
    const issueId = randomUUID();
    const outputDocumentKey = "output";
    const templateSnapshot = await resolveTestRunTemplateSnapshot(companyId, input);
    const renderedTemplateBody = templateSnapshot?.templateBody
      ? renderSkillTestTemplate(templateSnapshot.templateBody, {
        skillName: skill.name,
        skillKey: skill.key,
        skillInvocation: skill.key,
        skillVersion: String(version.revisionNumber),
        runId,
        issueId,
        outputDocumentKey,
      }).trim()
      : null;
    const harnessIssueDescription = buildHarnessIssueDescription(inputSnapshot, renderedTemplateBody);
    await deps.createHarnessIssue({
      id: issueId,
      title: `Skill test: ${skill.name}`,
      description: harnessIssueDescription,
      assigneeAgentId: agent.id,
      harnessKind: "skill_test",
      workMode: "skill_test",
      status: "todo",
      originKind: "skill_test",
      originId: runId,
      originFingerprint: `skill_test:${runId}`,
    });

    const now = new Date();
    const retentionDays = Math.max(0, deps.retentionDays ?? 7);
    const previousExpiresAt = new Date(now.getTime() + retentionDays * 24 * 60 * 60 * 1000);
    const cleanupCreatedHarnessIssue = async () => {
      await deps.cleanupHarnessIssue?.(issueId).catch(() => {});
    };
    const row = await db.transaction(async (tx) => {
      await tx
        .update(companySkillTestRuns)
        .set({
          supersededAt: now,
          status: sql`
            case when ${companySkillTestRuns.status} in ('queued', 'running')
              then 'cancelled'
              else ${companySkillTestRuns.status}
            end
          `,
          error: sql`
            case when ${companySkillTestRuns.status} in ('queued', 'running')
              then coalesce(${companySkillTestRuns.error}, 'Superseded by newer run')
              else ${companySkillTestRuns.error}
            end
          `,
          harnessIssueExpiresAt: previousExpiresAt,
          updatedAt: now,
        })
        .where(and(
          eq(companySkillTestRuns.companyId, companyId),
          eq(companySkillTestRuns.skillId, skillId),
          sourceInput?.id
            ? eq(companySkillTestRuns.inputId, sourceInput.id)
            : isNull(companySkillTestRuns.inputId),
          isNull(companySkillTestRuns.supersededAt),
        ));
      return await tx
        .insert(companySkillTestRuns)
        .values({
          id: runId,
          companyId,
          skillId,
          inputId: sourceInput?.id ?? null,
          inputSnapshot,
          skillVersionId: version.id,
          agentId: agent.id,
          agentConfigSnapshot: snapshotAgentConfig(agent),
          issueId,
          templateId: templateSnapshot?.templateId ?? null,
          templateName: templateSnapshot?.templateName ?? null,
          templateBody: templateSnapshot?.templateBody ?? null,
          renderedTemplateBody,
          harnessIssueDescription,
          status: "queued",
          outputDocumentKey,
        })
        .returning()
        .then((rows) => rows[0] ?? null);
    }).catch(async (error) => {
      await cleanupCreatedHarnessIssue();
      throw error;
    });
    if (!row) {
      await cleanupCreatedHarnessIssue();
      throw notFound("Failed to persist skill test run");
    }
    await deps.wakeHarnessIssue(issueId, agent.id);
    return (await hydrateTestRuns(companyId, [row]))[0]!;
  }

  async function listTestRuns(
    companyId: string,
    skillId: string,
    query: CompanySkillTestRunListQuery = {},
  ): Promise<CompanySkillTestRun[]> {
    const skill = await getById(companyId, skillId);
    if (!skill) throw notFound("Skill not found");
    const conditions = [
      eq(companySkillTestRuns.companyId, companyId),
      eq(companySkillTestRuns.skillId, skillId),
      isNull(companySkillTestRuns.deletedAt),
    ];
    if (query.inputId) conditions.push(eq(companySkillTestRuns.inputId, query.inputId));
    const rows = await db
      .select()
      .from(companySkillTestRuns)
      .where(and(...conditions))
      .orderBy(desc(companySkillTestRuns.createdAt), desc(companySkillTestRuns.id));
    return hydrateTestRuns(companyId, rows);
  }

  async function getTestRunDetail(companyId: string, skillId: string, runId: string): Promise<CompanySkillTestRunDetail | null> {
    const row = await db
      .select()
      .from(companySkillTestRuns)
      .where(and(
        eq(companySkillTestRuns.companyId, companyId),
        eq(companySkillTestRuns.skillId, skillId),
        eq(companySkillTestRuns.id, runId),
        isNull(companySkillTestRuns.deletedAt),
      ))
      .then((rows) => rows[0] ?? null);
    if (!row) return null;
    const [run] = await hydrateTestRuns(companyId, [row]);
    if (!run) return null;
    const harnessIssueGone = Boolean(row.harnessIssueDeletedAt);
    const [version, issue, documentRows, interactionRows, attachmentRows, workProductRows] = await Promise.all([
      getVersionSummary(companyId, skillId, row.skillVersionId),
      harnessIssueGone
        ? Promise.resolve(null)
        : db
          .select({
            id: issues.id,
            identifier: issues.identifier,
            title: issues.title,
            status: issues.status,
            hiddenAt: issues.hiddenAt,
          })
          .from(issues)
          .where(and(eq(issues.companyId, companyId), eq(issues.id, row.issueId)))
          .then((rows) => rows[0] ?? null),
      harnessIssueGone
        ? Promise.resolve([])
        : db
          .select(issueDocumentSelect)
          .from(issueDocuments)
          .innerJoin(documents, eq(issueDocuments.documentId, documents.id))
          .where(and(eq(issueDocuments.companyId, companyId), eq(issueDocuments.issueId, row.issueId)))
          .orderBy(asc(issueDocuments.key)),
      harnessIssueGone
        ? Promise.resolve([])
        : db
          .select({
            id: issueThreadInteractions.id,
            kind: issueThreadInteractions.kind,
            status: issueThreadInteractions.status,
            title: issueThreadInteractions.title,
            createdAt: issueThreadInteractions.createdAt,
            updatedAt: issueThreadInteractions.updatedAt,
          })
          .from(issueThreadInteractions)
          .where(and(eq(issueThreadInteractions.companyId, companyId), eq(issueThreadInteractions.issueId, row.issueId)))
          .orderBy(desc(issueThreadInteractions.createdAt)),
      harnessIssueGone
        ? Promise.resolve([])
        : db
          .select({
            id: issueAttachments.id,
            companyId: issueAttachments.companyId,
            issueId: issueAttachments.issueId,
            issueCommentId: issueAttachments.issueCommentId,
            assetId: issueAttachments.assetId,
            provider: assets.provider,
            objectKey: assets.objectKey,
            contentType: assets.contentType,
            byteSize: assets.byteSize,
            sha256: assets.sha256,
            originalFilename: assets.originalFilename,
            createdByAgentId: assets.createdByAgentId,
            createdByUserId: assets.createdByUserId,
            createdAt: issueAttachments.createdAt,
            updatedAt: issueAttachments.updatedAt,
          })
          .from(issueAttachments)
          .innerJoin(assets, eq(issueAttachments.assetId, assets.id))
          .where(and(eq(issueAttachments.companyId, companyId), eq(issueAttachments.issueId, row.issueId)))
          .orderBy(desc(issueAttachments.createdAt)),
      harnessIssueGone
        ? Promise.resolve([])
        : db
          .select()
          .from(issueWorkProducts)
          .where(and(eq(issueWorkProducts.companyId, companyId), eq(issueWorkProducts.issueId, row.issueId)))
          .orderBy(desc(issueWorkProducts.isPrimary), desc(issueWorkProducts.updatedAt)),
    ]);
    if (!version) throw notFound("Skill version not found");
    const harnessAvailable = !harnessIssueGone && issue !== null;
    const harnessDocuments: IssueDocument[] = harnessAvailable
      ? documentRows.map((doc) => ({
        ...mapIssueDocumentRow(doc, false),
        format: doc.format as IssueDocument["format"],
        body: doc.latestBody,
      }))
      : [];
    const harnessAttachments: IssueAttachment[] = harnessAvailable
      ? attachmentRows.map((attachment) => ({
        ...attachment,
        contentPath: `/api/attachments/${attachment.id}/content`,
        openPath: `/api/attachments/${attachment.id}/content`,
        downloadPath: `/api/attachments/${attachment.id}/content?download=1`,
      }))
      : [];
    const harnessWorkProducts = harnessAvailable ? workProductRows.map(toIssueWorkProduct) : [];
    const harnessContent: CompanySkillTestRunHarnessContent = {
      available: harnessAvailable,
      unavailableReason: harnessAvailable
        ? null
        : harnessIssueGone
          ? (row.harnessIssueExpiresAt && row.harnessIssueDeletedAt && row.harnessIssueExpiresAt <= row.harnessIssueDeletedAt
            ? "expired"
            : "deleted")
          : "missing",
      documents: harnessDocuments,
      attachments: harnessAttachments,
      workProducts: harnessWorkProducts,
    };
    return {
      ...run,
      skillVersion: version,
      outputBody: run.outputSnapshot,
      harnessContent,
      harnessIssue: issue ? {
        id: issue.id,
        identifier: issue.identifier ?? null,
        title: issue.title,
        status: issue.status,
        hiddenAt: issue.hiddenAt ?? null,
      } : null,
      documents: harnessDocuments.map((doc) => ({
        key: doc.key,
        title: doc.title ?? null,
        updatedAt: doc.updatedAt,
        body: doc.body,
      })),
      interactions: interactionRows.map((interaction) => ({
        id: interaction.id,
        kind: interaction.kind,
        status: interaction.status,
        title: interaction.title ?? interaction.kind,
        createdAt: interaction.createdAt,
        updatedAt: interaction.updatedAt,
      })),
      artifacts: [
        ...harnessAttachments.map((attachment) => ({
          id: attachment.id,
          kind: "attachment" as const,
          title: attachment.originalFilename ?? "Attachment",
          summary: null,
          createdAt: attachment.createdAt,
        })),
        ...harnessWorkProducts.map((product) => ({
          id: product.id,
          kind: "work_product" as const,
          title: product.title,
          summary: product.summary ?? null,
          createdAt: product.createdAt,
        })),
      ].sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime()),
    };
  }

  async function completeTestRunForIssue(input: {
    companyId: string;
    issueId: string;
    outcome: "succeeded" | "failed" | "cancelled";
    error?: string | null;
  }): Promise<CompanySkillTestRun | null> {
    const row = await db
      .select()
      .from(companySkillTestRuns)
      .where(and(
        eq(companySkillTestRuns.companyId, input.companyId),
        eq(companySkillTestRuns.issueId, input.issueId),
        isNull(companySkillTestRuns.deletedAt),
        isNull(companySkillTestRuns.supersededAt),
      ))
      .then((rows) => rows[0] ?? null);
    if (!row || ["succeeded", "failed", "cancelled"].includes(row.status)) return row
      ? (await hydrateTestRuns(input.companyId, [row]))[0] ?? null
      : null;

    const outputDocumentKey = row.outputDocumentKey || "output";
    const outputDocument = await db
      .select({ body: documents.latestBody })
      .from(issueDocuments)
      .innerJoin(documents, and(eq(issueDocuments.documentId, documents.id), eq(documents.companyId, input.companyId)))
      .where(and(
        eq(issueDocuments.companyId, input.companyId),
        eq(issueDocuments.issueId, input.issueId),
        eq(issueDocuments.key, outputDocumentKey),
      ))
      .then((rows) => rows[0] ?? null);
    const updated = await db
      .update(companySkillTestRuns)
      .set({
        status: input.outcome,
        outputSnapshot: outputDocument?.body ?? row.outputSnapshot ?? "",
        error: input.error ?? null,
        updatedAt: new Date(),
      })
      .where(and(
        eq(companySkillTestRuns.companyId, input.companyId),
        eq(companySkillTestRuns.id, row.id),
        inArray(companySkillTestRuns.status, ["queued", "running"]),
        isNull(companySkillTestRuns.deletedAt),
        isNull(companySkillTestRuns.supersededAt),
      ))
      .returning()
      .then((rows) => rows[0] ?? null);
    return updated ? (await hydrateTestRuns(input.companyId, [updated]))[0] ?? null : null;
  }

  async function markTestRunRunning(companyId: string, issueId: string): Promise<CompanySkillTestRun | null> {
    const row = await db
      .update(companySkillTestRuns)
      .set({ status: "running", updatedAt: new Date() })
      .where(and(
        eq(companySkillTestRuns.companyId, companyId),
        eq(companySkillTestRuns.issueId, issueId),
        eq(companySkillTestRuns.status, "queued"),
        isNull(companySkillTestRuns.deletedAt),
        isNull(companySkillTestRuns.supersededAt),
      ))
      .returning()
      .then((rows) => rows[0] ?? null);
    return row ? (await hydrateTestRuns(companyId, [row]))[0] ?? null : null;
  }

  async function cancelTestRun(
    companyId: string,
    skillId: string,
    runId: string,
    deps: { cancelHarnessIssue: (issueId: string) => Promise<unknown> },
  ): Promise<CompanySkillTestRun | null> {
    const existing = await db
      .select()
      .from(companySkillTestRuns)
      .where(and(
        eq(companySkillTestRuns.companyId, companyId),
        eq(companySkillTestRuns.skillId, skillId),
        eq(companySkillTestRuns.id, runId),
        isNull(companySkillTestRuns.deletedAt),
        isNull(companySkillTestRuns.supersededAt),
      ))
      .then((rows) => rows[0] ?? null);
    if (!existing) return null;
    if (["succeeded", "failed", "cancelled"].includes(existing.status)) {
      return (await hydrateTestRuns(companyId, [existing]))[0] ?? null;
    }
    await deps.cancelHarnessIssue(existing.issueId);
    return completeTestRunForIssue({
      companyId,
      issueId: existing.issueId,
      outcome: "cancelled",
      error: "Cancelled by operator",
    });
  }

  async function deleteTestRun(
    companyId: string,
    skillId: string,
    runId: string,
    deps: { hideHarnessIssue: (issueId: string) => Promise<unknown> },
  ): Promise<CompanySkillTestRun | null> {
    const existing = await db
      .select()
      .from(companySkillTestRuns)
      .where(and(
        eq(companySkillTestRuns.companyId, companyId),
        eq(companySkillTestRuns.skillId, skillId),
        eq(companySkillTestRuns.id, runId),
        isNull(companySkillTestRuns.deletedAt),
      ))
      .then((rows) => rows[0] ?? null);
    if (!existing) return null;
    // Only terminal runs are deletable — an in-flight run must be cancelled first
    // so we never orphan a live harness task.
    if (!["succeeded", "failed", "cancelled"].includes(existing.status)) {
      throw unprocessable("Cancel the run before deleting it.");
    }
    const now = new Date();
    const updated = await db.transaction(async (tx) => {
      return await tx
        .update(companySkillTestRuns)
        .set({ deletedAt: now, harnessIssueDeletedAt: existing.harnessIssueDeletedAt ?? now, updatedAt: now })
        .where(and(
          eq(companySkillTestRuns.companyId, companyId),
          eq(companySkillTestRuns.id, runId),
        ))
        .returning()
        .then((rows) => rows[0] ?? null);
    });
    // Hide the (already-terminal) harness task so the deleted run leaves nothing
    // dangling on the board; best-effort, run row is the source of truth.
    if (!existing.harnessIssueDeletedAt) {
      await deps.hideHarnessIssue(existing.issueId).catch(() => {});
    }
    return updated ? (await hydrateTestRuns(companyId, [updated]))[0] ?? null : null;
  }

  async function pruneExpiredTestHarnessIssues(companyId: string, now = new Date()): Promise<{ pruned: number }> {
    const rows = await db
      .select({
        id: companySkillTestRuns.id,
        issueId: companySkillTestRuns.issueId,
      })
      .from(companySkillTestRuns)
      .where(and(
        eq(companySkillTestRuns.companyId, companyId),
        lt(companySkillTestRuns.harnessIssueExpiresAt, now),
        isNull(companySkillTestRuns.harnessIssueDeletedAt),
      ));
    for (const row of rows) {
      await db.transaction(async (tx) => {
        await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentTimers);
        await notifyStatusCardIssueChange(tx, companyId);
        await tx
          .update(issues)
          .set({ hiddenAt: now, updatedAt: now })
          .where(and(eq(issues.companyId, companyId), eq(issues.id, row.issueId), eq(issues.harnessKind, "skill_test")));
        await tx
          .update(companySkillTestRuns)
          .set({ harnessIssueDeletedAt: now, updatedAt: now })
          .where(and(eq(companySkillTestRuns.companyId, companyId), eq(companySkillTestRuns.id, row.id)));
      });
    }
    return { pruned: rows.length };
  }

  async function prepareImportedSkillEditable(companyId: string, skillId: string) {
    const skill = await getById(companyId, skillId);
    if (!skill) throw conflict("The imported skill changed. Reload the source before keeping editable copies.");
    const version = await getCurrentVersion(skill);
    const recovery = `Cannot keep "${skill.name}" because its saved files are incomplete. Refresh the source before keeping editable copies, or choose Delete skills.`;
    if (!version) throw unprocessable(recovery);
    const files = await runtimeVersionInventory(companyId, version);
    const savedPaths = new Set(files.map(file => file.path));
    const savedSkillPath = (relativePath: string) => version.repositorySnapshotId && version.repositorySkillPath
      ? `${REPOSITORY_CONTENT_DIR}/${path.posix.join(path.posix.dirname(version.repositorySkillPath), relativePath)}`
      : relativePath;
    if (!savedPaths.has("SKILL.md") || skill.fileInventory.some(file => !savedPaths.has(savedSkillPath(file.path)))) {
      throw unprocessable(recovery);
    }
    return { skill, files, candidate: await managedContent.prepare(companyId, files) };
  }

  async function makeImportedSkillEditable(
    prepared: Awaited<ReturnType<typeof prepareImportedSkillEditable>>,
    actor: SkillActor, folderId: string | null, database: DbOrTransaction,
  ) {
    const { skill, files, candidate } = prepared;
    const saved = await managedSkillContent(database as Db, packageDb).publish(skill, candidate, {
      sourceType: "managed", sourceLocator: null, sourceRef: null, folderId,
      markdown: files.find(file => file.path === "SKILL.md")!.content,
      fileInventory: serializeFileInventory(files), trustLevel: deriveTrustLevel(files),
      metadata: { sourceKind: "managed",
        copiedFromRepository: { url: skill.sourceLocator, ref: skill.sourceRef, path: skill.metadata?.skillSourcePath },
        forkedByUserId: actor.type === "user" ? actor.userId ?? null : null,
        forkedByAgentId: actor.type === "agent" ? actor.agentId ?? null : null,
      },
    }, actor, { label: "Editable copy", validate: tx => visibility(tx).assertSkill(skill.companyId, skill.id) });
    invalidateCompanySkillInventoryFreshness(db, skill.companyId);
    return saved;
  }

  async function deleteSkills(
    companyId: string, skillIds: string[],
    onDelete?: (tx: DbTransaction, deleted: CompanySkill[]) => Promise<void>,
    beforeDelete?: (tx: DbTransaction) => Promise<void>,
  ): Promise<CompanySkill[]> {
    const initial = (await Promise.all([...new Set(skillIds)].sort().map(id => getById(companyId, id))))
      .filter((skill): skill is CompanySkill => Boolean(skill));
    async function assertUnused(skill: CompanySkill, database: DbOrTransaction = db) {
      const usedByAgents = await usage(companyId, skill.key, database);
      const pins = await protectedVersions(database as Db, companyId, { createdAt: skill.createdAt });
      const versions = await database.select({ id: companySkillVersions.id }).from(companySkillVersions).where(and(
        eq(companySkillVersions.companyId, companyId), eq(companySkillVersions.companySkillId, skill.id)));
      if (pins.versions === null || versions.some(version => pins.versions!.has(version.id))) {
        throw unprocessable(`Cannot delete skill "${skill.name}" while an active or recovering run may still need it.`,
          { skillId: skill.id, skillKey: skill.key });
      }
      if (usedByAgents.length === 0) return;
      throw unprocessable(
        `Cannot delete skill "${skill.name}" while it is still used by ${usedByAgents.map(agent => agent.name).sort().join(", ")}. Detach it from those agents first.`,
        { skillId: skill.id, skillKey: skill.key, usedByAgents: usedByAgents.map(({ id, name, urlKey, adapterType }) => ({ id, name, urlKey, adapterType })) },
      );
    }
    for (const skill of initial) await assertUnused(skill);
    const managedRoot = resolveManagedSkillsRoot(companyId);
    const moved: Array<{ source: string; quarantine: string }> = [];
    async function restoreSources() {
      for (const item of moved.reverse()) await fs.rename(item.quarantine, item.source);
      moved.length = 0;
    }
    async function withCacheLocks(index: number): Promise<CompanySkill[]> {
      if (index < initial.length) {
        if (initial[index]!.sourceType === "managed") return withCacheLocks(index + 1);
        let result: CompanySkill[] = [];
        await removeRuntimeSkillCache(managedRoot, initial[index]!.id, async () => { result = await withCacheLocks(index + 1); });
        return result;
      }
      try {
        return await db.transaction(async tx => {
          await notifyDeliveryWork(tx, DELIVERY_QUEUES.skillPackages);
          if (initial.length) await notifySkillVersionRetention(tx, companyId);
          await beforeDelete?.(tx);
          const deleted: CompanySkill[] = [];
          for (const before of initial) {
            await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`${companyId}:${before.slug}`}, 0))`);
            const skill = await getById(companyId, before.id, tx);
            if (!skill) continue;
            if (skill.slug !== before.slug) throw conflict("Skill changed during deletion. Retry the request.");
            await assertUnused(skill, tx);
            if (skill.sourceType !== "managed") {
              await fs.rm(resolveRuntimeSkillMaterializedPath(companyId, skill), { recursive: true, force: true });
            }
            if (isPaperclipManagedRenameTarget(skill)) {
              const source = normalizeSkillDirectory(skill)!;
              const stat = await fs.lstat(source).catch((error: NodeJS.ErrnoException) => {
                if (error.code === "ENOENT") return null;
                throw error;
              });
              if (stat) {
                const quarantineRoot = path.join(managedRoot, ".deleted");
                await fs.mkdir(quarantineRoot, { recursive: true });
                const quarantine = path.join(quarantineRoot, `${skill.id}-${randomUUID()}`);
                await fs.rename(source, quarantine);
                moved.push({ source, quarantine });
              }
            }
            await tx.delete(companySkills).where(and(eq(companySkills.id, skill.id), eq(companySkills.companyId, companyId)));
            deleted.push(skill);
          }
          await onDelete?.(tx, deleted);
          return deleted;
        });
      } catch (error) {
        await restoreSources();
        throw error;
      }
    }
    let deleted: CompanySkill[];
    try { deleted = await withSkillVersionCacheLock(db, companyId, () => withCacheLocks(0)); }
    catch (error) { await restoreSources(); throw error; }
    for (const item of moved) {
      await fs.rm(item.quarantine, { recursive: true, force: true }).catch(error => {
        logger.warn({ err: error, companyId }, "Skill deleted; quarantined source cleanup failed");
      });
    }
    invalidateCompanySkillInventoryFreshness(db, companyId);
    return deleted;
  }

  async function deleteSkill(companyId: string, skillId: string,
    onDelete?: (tx: DbTransaction, deleted: CompanySkill[]) => Promise<void>,
    beforeDelete?: (tx: DbTransaction) => Promise<void>): Promise<CompanySkill | null> {
    return (await deleteSkills(companyId, [skillId], onDelete, beforeDelete))[0] ?? null;
  }

  async function listReadOnlyRuntimeSkillEntries(
    companyId: string,
    options: Pick<RuntimeSkillEntryOptions, "versionSelections"> = {},
  ): Promise<PaperclipSkillEntry[]> {
    if (!visibility().canReadCompany(companyId)) return [];

    const visibleRows = await db
      .select(selectCompanySkillListColumns())
      .from(companySkills)
      .where(and(eq(companySkills.companyId, companyId), await visibility().condition(companyId)))
      .orderBy(asc(companySkills.name), asc(companySkills.key));

    const skills: Array<CompanySkillListRow & { accessSourceId: string | null }> = visibleRows.map((entry) => ({
      ...toCompanySkillListRow(entry as CompanySkillListDbRow),
      accessSourceId: entry.accessSourceId ?? null,
    }));

    const pinnedEntries = Array.from(options.versionSelections ?? []).filter(
      (entry): entry is [string, string] => Boolean(entry[1]),
    );
    const neededVersionIds = new Set<string>(pinnedEntries.map(([, versionId]) => versionId));
    for (const skill of skills) {
      const selectedVersionId = options.versionSelections?.get(skill.key)
        ?? (skill.sourceType !== "local_path"
          || skill.metadata?.sourceKind === "paperclip_bundled"
          || (skill.metadata?.skillSourceId && skill.metadata?.snapshotHash)
          || skill.accessSourceId
          ? skill.currentVersionId
          : null);
      if (selectedVersionId) neededVersionIds.add(selectedVersionId);
    }

    const existingVersionRows = neededVersionIds.size > 0
      ? await db
          .select({ id: companySkillVersions.id, skillId: companySkillVersions.companySkillId })
          .from(companySkillVersions)
          .where(and(
            eq(companySkillVersions.companyId, companyId),
            inArray(companySkillVersions.id, Array.from(neededVersionIds)),
          ))
      : [];
    const versionOwnerById = new Map(existingVersionRows.map((row) => [row.id, row.skillId]));

    if (pinnedEntries.length > 0) {
      const skillsById = new Map(skills.map((skill) => [skill.id, skill]));
      const missingOwnerIds = Array.from(new Set(
        pinnedEntries
          .map(([, versionId]) => versionOwnerById.get(versionId))
          .filter((skillId): skillId is string => typeof skillId === "string" && !skillsById.has(skillId)),
      ));
      if (missingOwnerIds.length > 0) {
        const extraRows = await db
          .select(selectCompanySkillListColumns())
          .from(companySkills)
          .where(and(
            eq(companySkills.companyId, companyId),
            inArray(companySkills.id, missingOwnerIds),
            await visibility().condition(companyId),
          ));
        for (const row of extraRows) {
          const parsed = {
            ...toCompanySkillListRow(row as CompanySkillListDbRow),
            accessSourceId: row.accessSourceId ?? null,
          };
          skillsById.set(parsed.id, parsed);
        }
      }
      for (const [key, versionId] of pinnedEntries) {
        const index = skills.findIndex((skill) => skill.key === key);
        if (index !== -1) skills.splice(index, 1);
        const ownerId = versionOwnerById.get(versionId);
        const owner = ownerId ? skillsById.get(ownerId) ?? null : null;
        if (owner) {
          skills.splice(index === -1 ? skills.length : index, 0, {
            ...owner,
            key,
            slug: owner.key === key ? owner.slug : key.split("/").at(-1)!,
          });
        }
      }
    }

    const managedRoot = resolveManagedSkillsRoot(companyId);

    const resolvedEntries = await Promise.all(
      skills.map(async (skill): Promise<PaperclipSkillEntry | null> => {
        const runtimeName = buildSkillRuntimeName(skill.key, skill.slug);
        const pinnedVersionId = options.versionSelections?.get(skill.key) ?? null;
        const versionId = pinnedVersionId
          ?? (skill.sourceType !== "local_path"
            || skill.metadata?.sourceKind === "paperclip_bundled"
            || skill.accessSourceId
            ? skill.currentVersionId
            : null);
        if (skill.sourceType === "managed" && !versionId) {
          throw unprocessable("Managed skill has no committed version.");
        }

        if (remoteSourceUnavailable(skill) && !pinnedVersionId) {
          return {
            key: skill.key,
            runtimeName,
            versionId,
            currentVersionId: skill.currentVersionId,
            source: resolveRuntimeSkillMaterializedPath(companyId, skill),
            sourceStatus: "missing",
            missingDetail: buildMissingRuntimeSourceDetail(skill),
          };
        }

        const selectedVersionId = pinnedVersionId
          ?? (skill.sourceType !== "local_path"
            || skill.metadata?.sourceKind === "paperclip_bundled"
            || (skill.metadata?.skillSourceId && skill.metadata?.snapshotHash)
            || skill.accessSourceId
            ? skill.currentVersionId
            : null);

        if (selectedVersionId) {
          const versionPath = path.resolve(managedRoot, "__versions__", skill.id, selectedVersionId);
          if (versionOwnerById.get(selectedVersionId) !== skill.id) {
            return {
              key: skill.key,
              runtimeName,
              versionId,
              currentVersionId: skill.currentVersionId,
              source: versionPath,
              sourceStatus: "missing",
              missingDetail: "The selected skill version no longer exists.",
            };
          }
          try {
            await ensureSkillCacheDirectory(versionPath);
            const entrypoint = await fs.lstat(path.join(versionPath, "SKILL.md"));
            if (!entrypoint.isFile() || entrypoint.isSymbolicLink()) {
              throw unprocessable("Unsafe skill cache entrypoint.");
            }
            return {
              key: skill.key,
              runtimeName,
              versionId,
              currentVersionId: skill.currentVersionId,
              source: versionPath,
              sourceStatus: "available",
              missingDetail: null,
            };
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") {
              return {
                key: skill.key,
                runtimeName,
                versionId,
                currentVersionId: skill.currentVersionId,
                source: versionPath,
                sourceStatus: "missing",
                missingDetail: "The selected skill version will be materialized on the next run.",
              };
            }
            return {
              key: skill.key,
              runtimeName,
              versionId,
              currentVersionId: skill.currentVersionId,
              source: versionPath,
              sourceStatus: "missing",
              missingDetail: `Failed to materialize the selected skill version: ${error instanceof Error ? error.message : String(error)}`,
            };
          }
        }

        if (skill.sourceType !== "local_path" || skill.metadata?.sourceKind === "paperclip_bundled") {
          return {
            key: skill.key,
            runtimeName,
            versionId,
            currentVersionId: skill.currentVersionId,
            source: resolveRuntimeSkillMaterializedPath(companyId, skill),
            sourceStatus: "missing",
            missingDetail: "This installation has no committed version. Complete legacy conversion before execution.",
          };
        }

        const existingLocalDir = await resolveExistingSkillDirectory(normalizeSkillDirectory(skill));
        if (existingLocalDir) {
          return {
            key: skill.key,
            runtimeName,
            versionId,
            currentVersionId: skill.currentVersionId,
            source: existingLocalDir,
            sourceStatus: "available",
            missingDetail: null,
          };
        }

        const cache = runtimeSkillCacheSpec(managedRoot, { ...skill, markdown: "" });
        if (cache) {
          const cachedSource = await resolveRuntimeSkillCache(
            cache,
            async () => { throw new Error("Read-only skill listing must not materialize cache files."); },
            false,
            async () => true,
          );
          return cachedSource
            ? {
                key: skill.key,
                runtimeName,
                versionId,
                currentVersionId: skill.currentVersionId,
                source: cachedSource,
                sourceStatus: "available",
                missingDetail: null,
              }
            : {
                key: skill.key,
                runtimeName,
                versionId,
                currentVersionId: skill.currentVersionId,
                source: path.join(cache.entry, "files"),
                sourceStatus: "missing",
                missingDetail: buildMissingRuntimeSourceDetail(skill),
              };
        }

        const materializedPath = resolveRuntimeSkillMaterializedPath(companyId, skill);
        const materializedSource = await resolveExistingSkillDirectory(materializedPath);
        return materializedSource
          ? {
              key: skill.key,
              runtimeName,
              versionId,
              currentVersionId: skill.currentVersionId,
              source: materializedSource,
              sourceStatus: "available",
              missingDetail: null,
            }
          : {
              key: skill.key,
              runtimeName,
              versionId,
              currentVersionId: skill.currentVersionId,
              source: materializedPath,
              sourceStatus: "missing",
              missingDetail: buildMissingRuntimeSourceDetail(skill),
            };
      }),
    );

    const out = resolvedEntries.filter((entry): entry is PaperclipSkillEntry => entry !== null);
    out.sort((left, right) => left.key.localeCompare(right.key));
    return out;
  }

  return {
    list,
    listFull,
    listAssignedToAgents,
    getById,
    getByKey,
    getByRouteRef,
    resolveRequestedSkillKeys: async (companyId: string, requestedReferences: string[]) => {
      const skills = await listFull(companyId);
      return resolveRequestedSkillKeysOrThrow(skills, requestedReferences);
    },
    resolveRequestedSkillEntries: async (
      companyId: string,
      requestedSelections: Array<string | AgentDesiredSkillEntry>,
      options?: { tolerateUnknownReferences?: boolean },
    ) => {
      const skills = await listFull(companyId);
      return resolveRequestedSkillEntriesOrThrow(db, companyId, skills, requestedSelections, options);
    },
    categoryCounts,
    detail,
    forkPrecheck,
    listVersions,
    getVersion,
    createVersion,
    starSkill,
    unstarSkill,
    listComments,
    createComment,
    updateComment,
    deleteComment,
    forkSkill,
    renameSkill,
    updateStatus,
    readFile,
    updateSkill,
    updateFile,
    deleteFile,
    createLocalSkill,
    deleteSkill,
    deleteSkills,
    makeImportedSkillEditable,
    prepareImportedSkillEditable,
    listTestInputs,
    createTestInput,
    updateTestInput,
    deleteTestInput,
    listTestRunTemplates,
    createTestRunTemplate,
    updateTestRunTemplate,
    deleteTestRunTemplate,
    createTestRun,
    listTestRuns,
    getTestRunDetail,
    completeTestRunForIssue,
    markTestRunRunning,
    cancelTestRun,
    deleteTestRun,
    pruneExpiredTestHarnessIssues,
    importFromSource,
    captureLegacyInstallation,
    installFromCatalog,
    browseProjectWorkspace,
    scanProjectWorkspaces,
    importPackageFiles,
    refreshInventory: (companyId: string) => ensureSkillInventoryCurrent(companyId, { force: true }),
    invalidateInventoryFreshness: (companyId: string) => invalidateCompanySkillInventoryFreshness(db, companyId),
    auditSkill,
    installUpdate,
    resetSkill,
    listReadOnlyRuntimeSkillEntries,
    listRuntimeSkillEntries,
    withRuntimeSkillEntries,
  };
}
