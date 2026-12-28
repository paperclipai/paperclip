import { buffer } from "node:stream/consumers";
import { and, desc, eq, inArray, isNotNull, isNull, ne, notInArray, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db } from "@paperclipai/db";
import {
  agents,
  assets,
  companies,
  documentMemberships,
  documents,
  heartbeatRuns,
  issueAttachments,
  issueDocuments,
  issues,
  issueWorkProducts,
  projects,
} from "@paperclipai/db";
import {
  ARTIFACT_REVIEW_DOCUMENT_KEY_PREFIX,
  attachmentArtifactWorkProductMetadataSchema,
  COMPANY_ARTIFACTS_MAX_LIMIT,
  companyArtifactsQuerySchema,
  SYSTEM_ISSUE_DOCUMENT_KEYS,
  type CompanyArtifact,
  type CompanyArtifactGroup,
  type CompanyArtifactGroupBy,
  type CompanyArtifactMediaKind,
  type CompanyArtifactPickerItem,
  type CompanyArtifactsPickerResponse,
  type CompanyArtifactsQuery,
  type CompanyArtifactsResponse,
} from "@paperclipai/shared";
import { badRequest, notFound } from "../errors.js";
import { sqlPositiveIntLiteral } from "../database-id-filter.js";
import type { StorageService } from "../storage/types.js";
import {
  attachmentArtifactSearchCondition,
  contentTypeKindCondition,
  createDocumentArtifactSearchResolver,
  cursorCondition,
  dedupeWorkProductNotExistsCondition,
  escapeLikePattern,
  runWithArtifactSearchPlanCost,
  type ArtifactCursor,
  type DocumentArtifactSearchResolver,
  workProductArtifactSearchCondition,
} from "./company-artifact-search.js";

const TEXT_PREVIEW_BYTES = 4096;
const PREVIEW_TEXT_MAX_LENGTH = 280;
const GROUP_PREVIEW_ARTIFACT_LIMIT = 3;
const GROUPED_ARTIFACT_FETCH_LIMIT = COMPANY_ARTIFACTS_MAX_LIMIT * 10;
const TEXT_PREVIEW_CACHE_MAX_ENTRIES = 500;
const TEXT_PREVIEW_COLD_CONCURRENCY = 6;
const ADAPTIVE_TASK_FIRST_PAGE_MIN_FETCH = 180;
const ADAPTIVE_TASK_FIRST_PAGE_MULTIPLIER = 6;

const LIBRARY_LINK_TYPES = { pull_request: ["pull_request"], preview: ["preview_url", "runtime_service"] } as const;
const LIBRARY_ONLY_KINDS: ReadonlySet<CompanyArtifactsQuery["kind"]> = new Set(["pull_request", "preview", "upload"]);

/** The work product types a library listing shows; null when the kind holds none. */
function libraryWorkProductTypes(kind: CompanyArtifactsQuery["kind"], library: boolean): string[] | null {
  if (kind === "upload") return null;
  if (kind === "pull_request" || kind === "preview") return [...LIBRARY_LINK_TYPES[kind]];
  if (!library || kind !== "all") return ["artifact"];
  return ["artifact", ...LIBRARY_LINK_TYPES.pull_request, ...LIBRARY_LINK_TYPES.preview];
}

type ArtifactGroupBy = Exclude<CompanyArtifactGroupBy, "none">;

type IssueGroupingRow = {
  id: string;
  parentId: string | null;
  identifier: string | null;
  title: string;
  updatedAt: Date;
};

type TextAttachmentPreviewSource = {
  companyId: string;
  objectKey: string;
  byteSize: number;
};

type TextPreviewCacheState = {
  cache: Map<string, string | null>;
  inFlight: Map<string, Promise<string | null>>;
  activeCold: number;
  waitQueue: Array<() => void>;
};

const textPreviewCaches = new WeakMap<StorageService, TextPreviewCacheState>();

function getTextPreviewCacheState(storage: StorageService): TextPreviewCacheState {
  let state = textPreviewCaches.get(storage);
  if (!state) {
    state = { cache: new Map(), inFlight: new Map(), activeCold: 0, waitQueue: [] };
    textPreviewCaches.set(storage, state);
  }
  return state;
}

function encodeCursor(cursor: ArtifactCursor) {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function decodeCursor(cursor: string | undefined): ArtifactCursor | null {
  if (!cursor) return null;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Partial<ArtifactCursor>;
    if (typeof parsed.id !== "string" || typeof parsed.updatedAt !== "string") {
      throw new Error("Invalid cursor");
    }
    const date = new Date(parsed.updatedAt);
    if (Number.isNaN(date.getTime())) {
      throw new Error("Invalid cursor date");
    }
    return { id: parsed.id, updatedAt: date.toISOString() };
  } catch {
    throw badRequest("Invalid artifacts cursor");
  }
}

function isAfterCursor(item: { updatedAt: string; id: string }, cursor: ArtifactCursor | null) {
  if (!cursor) return true;
  const dateDiff = Date.parse(item.updatedAt) - Date.parse(cursor.updatedAt);
  return dateDiff < 0 || (dateDiff === 0 && item.id < cursor.id);
}

function normalizePreviewText(input: string | null | undefined) {
  if (!input) return null;
  const stripped = input
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)]\([^)]*\)/g, "$1")
    .replace(/[#>*_\-~|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!stripped) return null;
  return stripped.length > PREVIEW_TEXT_MAX_LENGTH
    ? `${stripped.slice(0, PREVIEW_TEXT_MAX_LENGTH - 3).trimEnd()}...`
    : stripped;
}

function classifyMediaKind(contentType: string | null | undefined, fallback: CompanyArtifactMediaKind = "file") {
  const normalized = (contentType ?? "").toLowerCase();
  if (!normalized) return fallback;
  if (normalized.startsWith("image/")) return "image";
  if (normalized.startsWith("video/")) return "video";
  if (
    normalized.startsWith("text/") ||
    normalized === "application/json" ||
    normalized.endsWith("+json") ||
    normalized === "application/xml" ||
    normalized.endsWith("+xml") ||
    normalized === "application/markdown"
  ) {
    return "text";
  }
  return "file";
}

function buildIssueHref(companyPrefix: string, identifier: string, anchor: string) {
  return `/${encodeURIComponent(companyPrefix)}/issues/${encodeURIComponent(identifier)}#${anchor}`;
}

function buildArtifactsGroupHref(
  companyPrefix: string,
  query: CompanyArtifactsQuery,
  groupBy: ArtifactGroupBy,
  groupIssueId: string,
) {
  const params = new URLSearchParams();
  params.set("groupBy", groupBy);
  params.set("groupIssueId", groupIssueId);
  if (query.kind !== "all") params.set("kind", query.kind);
  if (query.scope !== "artifacts") params.set("scope", query.scope);
  if (query.projectId) params.set("projectId", query.projectId);
  if (query.agentId) params.set("agentId", query.agentId);
  if (query.q) params.set("q", query.q);
  return `/${encodeURIComponent(companyPrefix)}/artifacts?${params.toString()}`;
}

function attachmentContentPath(attachmentId: string) {
  return `/api/attachments/${attachmentId}/content`;
}

async function readTextAttachmentPreview(
  storage: StorageService | undefined,
  input: TextAttachmentPreviewSource,
): Promise<string | null> {
  if (!storage || input.byteSize <= 0) return null;
  const state = getTextPreviewCacheState(storage);
  const cacheKey = `${input.companyId}:${input.objectKey}`;
  if (state.cache.has(cacheKey)) {
    const cached = state.cache.get(cacheKey) ?? null;
    state.cache.delete(cacheKey);
    state.cache.set(cacheKey, cached);
    return cached;
  }
  const existingInFlight = state.inFlight.get(cacheKey);
  if (existingInFlight) {
    return existingInFlight.catch(() => null);
  }
  const loadPromise = (async () => {
    if (state.activeCold >= TEXT_PREVIEW_COLD_CONCURRENCY) {
      await new Promise<void>((resolve) => {
        state.waitQueue.push(resolve);
      });
    }
    state.activeCold += 1;
    try {
      const object = await storage.getObject(input.companyId, input.objectKey, {
        range: { start: 0, end: Math.min(input.byteSize, TEXT_PREVIEW_BYTES) - 1 },
      });
      const body = await buffer(object.stream);
      const preview = normalizePreviewText(body.toString("utf8"));
      state.cache.delete(cacheKey);
      state.cache.set(cacheKey, preview);
      while (state.cache.size > TEXT_PREVIEW_CACHE_MAX_ENTRIES) {
        const oldest = state.cache.keys().next().value;
        if (oldest !== undefined) state.cache.delete(oldest);
      }
      return preview;
    } finally {
      state.activeCold -= 1;
      state.waitQueue.shift()?.();
      state.inFlight.delete(cacheKey);
    }
  })();
  state.inFlight.set(cacheKey, loadPromise);
  return loadPromise.catch(() => null);
}

function sortArtifacts<T extends { id: string; updatedAt: string }>(
  artifacts: T[],
  sortDates = new Map<string, string>(),
) {
  return artifacts.sort((a, b) => {
    const dateDiff = Date.parse(sortDates.get(b.id) ?? b.updatedAt)
      - Date.parse(sortDates.get(a.id) ?? a.updatedAt);
    if (dateDiff !== 0) return dateDiff;
    return b.id.localeCompare(a.id);
  });
}

function pageByCursor<T extends { id: string; updatedAt: string }>(
  items: T[],
  limit: number,
  cursor: ArtifactCursor | null,
) {
  const filtered = items.filter((item) => isAfterCursor(item, cursor));
  const page = filtered.slice(0, limit);
  const nextCursor = filtered.length > limit
    ? encodeCursor({ id: page[page.length - 1]?.id ?? "", updatedAt: page[page.length - 1]?.updatedAt ?? new Date(0).toISOString() })
    : null;
  return { page, nextCursor };
}

async function loadAncestorIssueRows(
  db: Db,
  companyId: string,
  seedIssueIds: string[],
  readCondition?: SQL,
): Promise<IssueGroupingRow[]> {
  if (seedIssueIds.length === 0) return [];
  const readClause = readCondition ? sql` AND (${readCondition})` : sql``;
  const rows = (await db.execute(sql`
    WITH RECURSIVE ancestors AS (
      SELECT "issues"."id" AS id, "issues"."parent_id" AS parent_id, "issues"."identifier" AS identifier,
             "issues"."title" AS title, "issues"."updated_at" AS updated_at
      FROM "issues"
      WHERE "issues"."company_id" = ${companyId}::uuid
        AND "issues"."id" = ANY(string_to_array(${seedIssueIds.join(",")}, ',')::uuid[])
        ${readClause}
      UNION
      SELECT "issues"."id" AS id, "issues"."parent_id" AS parent_id, "issues"."identifier" AS identifier,
             "issues"."title" AS title, "issues"."updated_at" AS updated_at
      FROM "issues"
      INNER JOIN ancestors ON "issues"."id" = ancestors.parent_id AND "issues"."company_id" = ${companyId}::uuid
      WHERE ancestors.parent_id IS NOT NULL ${readClause}
    )
    SELECT id, parent_id, identifier, title, updated_at FROM ancestors
  `)) as unknown as Array<{
    id: string;
    parent_id: string | null;
    identifier: string | null;
    title: string;
    updated_at: Date | string;
  }>;

  return rows.map((row) => ({
    id: row.id,
    parentId: row.parent_id,
    identifier: row.identifier,
    title: row.title,
    updatedAt: row.updated_at instanceof Date ? row.updated_at : new Date(row.updated_at),
  }));
}

async function hydrateArtifactPreviews(
  db: Db,
  storage: StorageService | undefined,
  companyId: string,
  targetArtifacts: CompanyArtifact[],
  documentIdByArtifactId: Map<string, string>,
  textAttachmentMetaById: Map<string, TextAttachmentPreviewSource>,
) {
  const uniqueArtifacts = new Map<string, CompanyArtifact>();
  for (const artifact of targetArtifacts) {
    if (!uniqueArtifacts.has(artifact.id)) uniqueArtifacts.set(artifact.id, artifact);
  }
  if (uniqueArtifacts.size === 0) return;

  const docArtifactsToHydrate: Array<{ artifact: CompanyArtifact; documentId: string }> = [];
  const textAttachmentsToHydrate: Array<{ artifact: CompanyArtifact; meta: TextAttachmentPreviewSource }> = [];

  for (const artifact of uniqueArtifacts.values()) {
    const documentId = documentIdByArtifactId.get(artifact.id);
    if (documentId) docArtifactsToHydrate.push({ artifact, documentId });
    if (storage) {
      const meta = textAttachmentMetaById.get(artifact.id);
      if (meta) textAttachmentsToHydrate.push({ artifact, meta });
    }
  }

  const tasks: Promise<void>[] = [];
  if (docArtifactsToHydrate.length > 0) {
    const documentIds = [...new Set(docArtifactsToHydrate.map((entry) => entry.documentId))];
    tasks.push(
      db
        .select({
          id: documents.id,
          latestBody: sql<string | null>`left(${documents.latestBody}, ${TEXT_PREVIEW_BYTES})`,
        })
        .from(documents)
        .where(and(eq(documents.companyId, companyId), inArray(documents.id, documentIds)))
        .then((rows) => {
          const bodyById = new Map(rows.map((row) => [row.id, row.latestBody]));
          for (const entry of docArtifactsToHydrate) {
            entry.artifact.previewText = normalizePreviewText(bodyById.get(entry.documentId));
          }
        }),
    );
  }
  if (textAttachmentsToHydrate.length > 0) {
    tasks.push(
      Promise.all(
        textAttachmentsToHydrate.map(async ({ artifact, meta }) => {
          artifact.previewText = await readTextAttachmentPreview(storage, meta);
        }),
      ).then(() => undefined),
    );
  }
  if (tasks.length > 0) await Promise.all(tasks);
}

function getIssueSummary(issue: IssueGroupingRow) {
  return {
    id: issue.id,
    identifier: issue.identifier ?? issue.id,
    title: issue.title,
  };
}

function resolveRootIssueId(issueId: string, issueRows: Map<string, IssueGroupingRow>) {
  let current = issueRows.get(issueId);
  if (!current) return issueId;
  const seen = new Set<string>();
  while (current.parentId && !seen.has(current.id)) {
    seen.add(current.id);
    const parent = issueRows.get(current.parentId);
    if (!parent) break;
    current = parent;
  }
  return current.id;
}

function resolveGroupIssueId(groupBy: ArtifactGroupBy, issueId: string, issueRows: Map<string, IssueGroupingRow>) {
  return groupBy === "task" ? issueId : resolveRootIssueId(issueId, issueRows);
}

function formatArtifactGroupId(groupBy: ArtifactGroupBy, groupIssueId: string) {
  return `${groupBy}:${groupIssueId}`;
}

function compareArtifactGroupOrder(
  left: { id: string; updatedAtMs: number },
  right: { id: string; updatedAtMs: number },
) {
  const dateDiff = right.updatedAtMs - left.updatedAtMs;
  if (dateDiff !== 0) return dateDiff;
  return right.id.localeCompare(left.id);
}

function mergeRowsByArtifactId<T extends { artifactId: string }>(primary: T[], extra: T[]): T[] {
  if (extra.length === 0) return primary;
  const seen = new Set(primary.map((row) => row.artifactId));
  const merged = [...primary];
  for (const row of extra) {
    if (!seen.has(row.artifactId)) {
      seen.add(row.artifactId);
      merged.push(row);
    }
  }
  return merged;
}

export type AdaptiveTaskFirstPageSaturation = {
  documents: boolean;
  workProducts: boolean;
  attachments: boolean;
};

export type AdaptiveTaskFirstPagePlan =
  | { kind: "complete" }
  | { kind: "top_up_issues"; pageIssueIds: string[]; saturated: AdaptiveTaskFirstPageSaturation }
  | { kind: "full_fallback"; saturated: AdaptiveTaskFirstPageSaturation };

type AdaptiveSourceTimestampRow = {
  issueId: string;
  updatedAt: Date;
};

export function planAdaptiveTaskFirstPageTopUp(input: {
  limit: number;
  sourceFetchLimit: number;
  includeDocuments: boolean;
  includeNonDocuments: boolean;
  documentRows: readonly AdaptiveSourceTimestampRow[];
  workProductRows: readonly AdaptiveSourceTimestampRow[];
  attachmentRows: readonly AdaptiveSourceTimestampRow[];
}): AdaptiveTaskFirstPagePlan {
  const saturated: AdaptiveTaskFirstPageSaturation = {
    documents: input.includeDocuments && input.documentRows.length >= input.sourceFetchLimit,
    workProducts: input.includeNonDocuments && input.workProductRows.length >= input.sourceFetchLimit,
    attachments: input.includeNonDocuments && input.attachmentRows.length >= input.sourceFetchLimit,
  };
  if (!saturated.documents && !saturated.workProducts && !saturated.attachments) {
    return { kind: "complete" };
  }

  const guaranteedSafeAboveMs = Math.max(
    saturated.documents ? input.documentRows[input.documentRows.length - 1]!.updatedAt.getTime() : -Infinity,
    saturated.workProducts ? input.workProductRows[input.workProductRows.length - 1]!.updatedAt.getTime() : -Infinity,
    saturated.attachments ? input.attachmentRows[input.attachmentRows.length - 1]!.updatedAt.getTime() : -Infinity,
  );
  const safeNewestByIssue = new Map<string, number>();
  for (const row of [...input.documentRows, ...input.workProductRows, ...input.attachmentRows]) {
    const ts = row.updatedAt.getTime();
    if (ts > guaranteedSafeAboveMs) {
      const prev = safeNewestByIssue.get(row.issueId);
      if (prev === undefined || ts > prev) {
        safeNewestByIssue.set(row.issueId, ts);
      }
    }
  }

  if (safeNewestByIssue.size < input.limit + 1) {
    return { kind: "full_fallback", saturated };
  }

  const pageIssueIds = [...safeNewestByIssue.entries()]
    .map(([issueId, updatedAtMs]) => ({
      issueId,
      id: formatArtifactGroupId("task", issueId),
      updatedAtMs,
    }))
    .sort(compareArtifactGroupOrder)
    .slice(0, input.limit)
    .map((entry) => entry.issueId);

  return { kind: "top_up_issues", pageIssueIds, saturated };
}

async function resolveAdaptiveFirstPageTaskSources<
  DocRow extends { artifactId: string; issueId: string; updatedAt: Date },
  WpRow extends { artifactId: string; issueId: string; updatedAt: Date },
  AttRow extends { artifactId: string; issueId: string; updatedAt: Date },
>(input: {
  limit: number;
  sourceFetchLimit: number;
  includeDocuments: boolean;
  includeNonDocuments: boolean;
  documentRows: DocRow[];
  workProductRows: WpRow[];
  attachmentRows: AttRow[];
  fetchDocumentRows: (limit: number, onlyIssueIds?: string[]) => Promise<DocRow[]>;
  fetchWorkProductRows: (limit: number, onlyIssueIds?: string[]) => Promise<WpRow[]>;
  fetchAttachmentRows: (limit: number, onlyIssueIds?: string[]) => Promise<AttRow[]>;
}) {
  const plan = planAdaptiveTaskFirstPageTopUp(input);

  if (plan.kind === "complete") {
    return {
      documentRows: input.documentRows,
      workProductRows: input.workProductRows,
      attachmentRows: input.attachmentRows,
    };
  }

  if (plan.kind === "top_up_issues") {
    const [extraDocs, extraWps, extraAtts] = await Promise.all([
      plan.saturated.documents ? input.fetchDocumentRows(GROUPED_ARTIFACT_FETCH_LIMIT, plan.pageIssueIds) : Promise.resolve([]),
      plan.saturated.workProducts ? input.fetchWorkProductRows(GROUPED_ARTIFACT_FETCH_LIMIT, plan.pageIssueIds) : Promise.resolve([]),
      plan.saturated.attachments ? input.fetchAttachmentRows(GROUPED_ARTIFACT_FETCH_LIMIT, plan.pageIssueIds) : Promise.resolve([]),
    ]);
    return {
      documentRows: mergeRowsByArtifactId(input.documentRows, extraDocs),
      workProductRows: mergeRowsByArtifactId(input.workProductRows, extraWps),
      attachmentRows: mergeRowsByArtifactId(input.attachmentRows, extraAtts),
    };
  }

  const [fullDocs, fullWps, fullAtts] = await Promise.all([
    plan.saturated.documents ? input.fetchDocumentRows(GROUPED_ARTIFACT_FETCH_LIMIT) : Promise.resolve(input.documentRows),
    plan.saturated.workProducts ? input.fetchWorkProductRows(GROUPED_ARTIFACT_FETCH_LIMIT) : Promise.resolve(input.workProductRows),
    plan.saturated.attachments ? input.fetchAttachmentRows(GROUPED_ARTIFACT_FETCH_LIMIT) : Promise.resolve(input.attachmentRows),
  ]);
  return {
    documentRows: fullDocs,
    workProductRows: fullWps,
    attachmentRows: fullAtts,
  };
}

function emptyGroup(input: {
  companyPrefix: string;
  query: CompanyArtifactsQuery;
  groupBy: ArtifactGroupBy;
  issue: IssueGroupingRow;
}): CompanyArtifactGroup {
  const summary = getIssueSummary(input.issue);
  return {
    id: formatArtifactGroupId(input.groupBy, input.issue.id),
    groupBy: input.groupBy,
    issue: summary,
    title: summary.title,
    count: 0,
    mediaKinds: [],
    previewArtifacts: [],
    updatedAt: input.issue.updatedAt.toISOString(),
    href: buildArtifactsGroupHref(input.companyPrefix, input.query, input.groupBy, input.issue.id),
  };
}

function buildArtifactGroups(input: {
  artifacts: CompanyArtifact[];
  companyPrefix: string;
  query: CompanyArtifactsQuery;
  groupBy: ArtifactGroupBy;
  issueRows: Map<string, IssueGroupingRow>;
}) {
  const groups = new Map<string, CompanyArtifactGroup>();

  for (const artifact of input.artifacts) {
    const groupIssueId = resolveGroupIssueId(input.groupBy, artifact.issue.id, input.issueRows);
    const groupIssue = input.issueRows.get(groupIssueId) ?? {
      id: artifact.issue.id,
      parentId: null,
      identifier: artifact.issue.identifier,
      title: artifact.issue.title,
      updatedAt: new Date(artifact.updatedAt),
    };
    const groupId = formatArtifactGroupId(input.groupBy, groupIssueId);
    const existing = groups.get(groupId);
    const group = existing ?? emptyGroup({
      companyPrefix: input.companyPrefix,
      query: input.query,
      groupBy: input.groupBy,
      issue: groupIssue,
    });
    if (!existing) {
      group.updatedAt = artifact.updatedAt;
      groups.set(groupId, group);
    }

    group.count += 1;
    if (!group.mediaKinds.includes(artifact.mediaKind)) {
      group.mediaKinds.push(artifact.mediaKind);
    }
    if (group.previewArtifacts.length < GROUP_PREVIEW_ARTIFACT_LIMIT) {
      group.previewArtifacts.push(artifact);
    }
    if (Date.parse(artifact.updatedAt) > Date.parse(group.updatedAt)) {
      group.updatedAt = artifact.updatedAt;
    }
  }

  return [...groups.values()].sort((a, b) =>
    compareArtifactGroupOrder(
      { id: a.id, updatedAtMs: Date.parse(a.updatedAt) },
      { id: b.id, updatedAtMs: Date.parse(b.updatedAt) },
    ),
  );
}

export function companyArtifactsService(db: Db, storage?: StorageService) {
  return {
    list: async (
      companyId: string,
      rawQuery: Partial<CompanyArtifactsQuery> = {},
      options: {
        issueConditions?: SQL[];
        readCondition?: SQL;
        userId?: string;
        excludeArtifactReviewDocuments?: boolean;
        includeTotalCount?: boolean;
        resolveDocumentSearchCondition?: DocumentArtifactSearchResolver;
      } = {},
    ): Promise<CompanyArtifactsResponse & { totalCount?: number }> => {
      const query = companyArtifactsQuerySchema.parse(rawQuery);
      const cursor = decodeCursor(query.cursor);
      const groupBy = query.groupBy === "none" ? null : query.groupBy;
      const includeTotalCount = Boolean(options.includeTotalCount) && !groupBy && !cursor;

      const companyQuery = db
        .select({ id: companies.id, issuePrefix: companies.issuePrefix })
        .from(companies)
        .where(eq(companies.id, companyId))
        .then((rows) => rows[0] ?? null);

      if (query.starred && !options.userId) {
        const company = await companyQuery;
        if (!company) throw notFound("Company not found");
        return { artifacts: [], nextCursor: null, ...(includeTotalCount ? { totalCount: 0 } : {}) };
      }

      const fetchLimit = Math.min(query.limit + 1, COMPANY_ARTIFACTS_MAX_LIMIT + 1);
      const useAdaptiveTaskFirstPage = groupBy === "task" && !query.groupIssueId && !cursor && !query.starred;
      const sourceFetchLimit = useAdaptiveTaskFirstPage
        ? Math.min(
          GROUPED_ARTIFACT_FETCH_LIMIT,
          Math.max(query.limit * ADAPTIVE_TASK_FIRST_PAGE_MULTIPLIER, ADAPTIVE_TASK_FIRST_PAGE_MIN_FETCH),
        )
        : (groupBy ? GROUPED_ARTIFACT_FETCH_LIMIT : fetchLimit);
      const q = query.q ? `%${escapeLikePattern(query.q)}%` : null;
      const issueConditions: SQL[] = [
        isNull(issues.hiddenAt),
        isNull(issues.harnessKind),
        ...(options.issueConditions ?? []),
        ...(options.readCondition ? [options.readCondition] : []),
      ];

      const includeDocuments = query.kind === "all" || query.kind === "document";
      const includeNonDocuments = !query.starred && query.kind !== "document";
      const library = query.scope === "library" || LIBRARY_ONLY_KINDS.has(query.kind);
      const workProductTypes = libraryWorkProductTypes(query.kind, library);
      const includeAttachments = includeNonDocuments && query.kind !== "pull_request" && query.kind !== "preview";
      const resolveDocumentSearchCondition = q
        ? (options.resolveDocumentSearchCondition
          ?? createDocumentArtifactSearchResolver(db, companyId, q, { agentAuthoredOnly: !query.starred }))
        : undefined;

      const fetchDocumentRows = (limit: number, onlyIssueIds?: string[], execDb: Db = db) => {
        if (!includeDocuments) return Promise.resolve([]);
        const createdAgent = alias(agents, "document_created_agent");
        const updatedAgent = alias(agents, "document_updated_agent");
        const documentArtifactId = sql<string>`concat('document:', ${documents.id})`;
        const documentConditions: SQL[] = [
          eq(documents.companyId, companyId),
          ...issueConditions,
          ...(query.starred
            ? [
              eq(documentMemberships.userId, options.userId!),
              isNotNull(documentMemberships.starredAt),
            ]
            : [
              or(isNotNull(documents.createdByAgentId), isNotNull(documents.updatedByAgentId))!,
              notInArray(issueDocuments.key, [...SYSTEM_ISSUE_DOCUMENT_KEYS]),
            ]),
          ...(options.excludeArtifactReviewDocuments
            ? [sql`${issueDocuments.key} not like ${`${ARTIFACT_REVIEW_DOCUMENT_KEY_PREFIX}%`}`]
            : []),
        ];
        const documentSortDate = query.starred
          ? sql<Date>`${documentMemberships.starredAt}`
          : sql<Date>`${documents.updatedAt}`;
        const documentCursor = groupBy ? undefined : cursorCondition(documentSortDate, documentArtifactId, cursor);
        if (documentCursor) documentConditions.push(documentCursor);
        if (groupBy === "task" && query.groupIssueId) {
          documentConditions.push(eq(issueDocuments.issueId, query.groupIssueId), eq(issues.id, query.groupIssueId));
        }
        if (onlyIssueIds) {
          documentConditions.push(inArray(issueDocuments.issueId, onlyIssueIds), inArray(issues.id, onlyIssueIds));
        }
        if (query.projectId) documentConditions.push(eq(issues.projectId, query.projectId));
        if (documentSearchCondition) {
          documentConditions.push(documentSearchCondition);
        }

        if (!query.agentId) {
          const coreFrom = execDb
            .select({
              artifactId: documentArtifactId.as("artifact_id"),
              documentId: sql<string>`${documents.id}`.as("page_doc_id"),
              issueId: sql<string>`${issues.id}`.as("page_issue_id"),
              issueParentId: issues.parentId,
              issueIdentifier: issues.identifier,
              issueTitle: sql<string>`${issues.title}`.as("issue_title"),
              issueProjectId: issues.projectId,
              key: issueDocuments.key,
              title: sql<string | null>`${documents.title}`.as("document_title"),
              docCreatedByAgentId: documents.createdByAgentId,
              docUpdatedByAgentId: documents.updatedByAgentId,
              updatedAt: documents.updatedAt,
              starredAt: query.starred ? documentMemberships.starredAt : sql<Date | null>`NULL`.as("starred_at"),
              totalCount: (includeTotalCount ? sql<number>`count(*) OVER()::int` : sql<number>`0`).as("total_count"),
            })
            .from(issueDocuments)
            .innerJoin(documents, and(eq(issueDocuments.documentId, documents.id), eq(documents.companyId, issueDocuments.companyId)));
          const coreJoined = query.starred
            ? coreFrom.innerJoin(
              documentMemberships,
              and(eq(documentMemberships.documentId, documents.id), eq(documentMemberships.companyId, documents.companyId), eq(documentMemberships.userId, options.userId!)),
            )
            : coreFrom;
          const pageDocs = coreJoined
            .innerJoin(issues, and(eq(issueDocuments.issueId, issues.id), eq(issues.companyId, issueDocuments.companyId)))
            .where(and(...documentConditions))
            .orderBy(desc(documentSortDate), desc(documents.id))
            .limit(sqlPositiveIntLiteral(limit) as unknown as number)
            .as("page_docs");
          const docCols = {
            artifactId: pageDocs.artifactId, documentId: pageDocs.documentId, issueId: pageDocs.issueId,
            issueParentId: pageDocs.issueParentId, issueIdentifier: pageDocs.issueIdentifier, issueTitle: pageDocs.issueTitle,
            projectId: projects.id, projectName: projects.name, key: pageDocs.key, title: pageDocs.title,
            createdByAgentId: sql<string | null>`coalesce(${createdAgent.id}, ${updatedAgent.id})`,
            createdByAgentName: sql<string | null>`coalesce(${createdAgent.name}, ${updatedAgent.name})`,
            updatedAt: pageDocs.updatedAt, starredAt: pageDocs.starredAt, totalCount: pageDocs.totalCount,
          };
          return execDb
            .select(docCols)
            .from(pageDocs)
            .leftJoin(projects, and(eq(pageDocs.issueProjectId, projects.id), eq(projects.companyId, companyId)))
            .leftJoin(createdAgent, and(eq(pageDocs.docCreatedByAgentId, createdAgent.id), eq(createdAgent.companyId, companyId)))
            .leftJoin(updatedAgent, and(eq(pageDocs.docUpdatedByAgentId, updatedAgent.id), eq(updatedAgent.companyId, companyId)))
            .orderBy(desc(query.starred ? pageDocs.starredAt : pageDocs.updatedAt), desc(pageDocs.documentId));
        }

        documentConditions.push(sql`coalesce(${createdAgent.id}, ${updatedAgent.id}) = ${query.agentId}`);
        const baseFrom = execDb
          .select({
            artifactId: documentArtifactId, documentId: documents.id, issueId: issues.id,
            issueParentId: issues.parentId, issueIdentifier: issues.identifier, issueTitle: issues.title,
            projectId: projects.id, projectName: projects.name, key: issueDocuments.key, title: documents.title,
            createdByAgentId: sql<string | null>`coalesce(${createdAgent.id}, ${updatedAgent.id})`,
            createdByAgentName: sql<string | null>`coalesce(${createdAgent.name}, ${updatedAgent.name})`,
            updatedAt: documents.updatedAt,
            starredAt: query.starred ? documentMemberships.starredAt : sql<Date | null>`NULL`,
            totalCount: includeTotalCount ? sql<number>`count(*) OVER()::int` : sql<number>`0`,
          })
          .from(issueDocuments)
          .innerJoin(documents, and(eq(issueDocuments.documentId, documents.id), eq(documents.companyId, issueDocuments.companyId)));
        const joinedMemberships = query.starred
          ? baseFrom.innerJoin(
            documentMemberships,
            and(eq(documentMemberships.documentId, documents.id), eq(documentMemberships.companyId, documents.companyId), eq(documentMemberships.userId, options.userId!)),
          )
          : baseFrom;
        return joinedMemberships
          .innerJoin(issues, and(eq(issueDocuments.issueId, issues.id), eq(issues.companyId, issueDocuments.companyId)))
          .leftJoin(projects, and(eq(issues.projectId, projects.id), eq(projects.companyId, issues.companyId)))
          .leftJoin(createdAgent, and(eq(documents.createdByAgentId, createdAgent.id), eq(createdAgent.companyId, documents.companyId)))
          .leftJoin(updatedAgent, and(eq(documents.updatedByAgentId, updatedAgent.id), eq(updatedAgent.companyId, documents.companyId)))
          .where(and(...documentConditions))
          .orderBy(desc(documentSortDate), desc(documents.id))
          .limit(sqlPositiveIntLiteral(limit) as unknown as number);
      };

      const fetchWorkProductRows = (limit: number, onlyIssueIds?: string[], execDb: Db = db) => {
        if (!includeNonDocuments || !workProductTypes) return Promise.resolve([]);
        const workProductAgent = alias(agents, "work_product_agent");
        const workProductArtifactId = sql<string>`concat('work_product:', ${issueWorkProducts.id})`;
        const workProductContentType = sql<string>`coalesce(${issueWorkProducts.metadata}->>'contentType', '')`;
        const workProductConditions: SQL[] = [
          eq(issueWorkProducts.companyId, companyId),
          inArray(issueWorkProducts.type, workProductTypes),
          or(ne(issueWorkProducts.type, "artifact"), eq(issueWorkProducts.provider, "paperclip"))!,
          ...issueConditions,
        ];
        const workProductCursor = groupBy
          ? undefined
          : cursorCondition(sql<Date>`${issueWorkProducts.updatedAt}`, workProductArtifactId, cursor);
        const workProductKind = contentTypeKindCondition(workProductContentType, query.kind);
        if (workProductCursor) workProductConditions.push(workProductCursor);
        if (groupBy === "task" && query.groupIssueId) {
          workProductConditions.push(eq(issueWorkProducts.issueId, query.groupIssueId), eq(issues.id, query.groupIssueId));
        }
        if (onlyIssueIds) {
          workProductConditions.push(inArray(issueWorkProducts.issueId, onlyIssueIds), inArray(issues.id, onlyIssueIds));
        }
        if (workProductKind) workProductConditions.push(workProductKind);
        if (query.projectId) workProductConditions.push(eq(issues.projectId, query.projectId));
        if (q) workProductConditions.push(workProductArtifactSearchCondition(companyId, q));

        if (!query.agentId) {
          const pageWps = execDb
            .select({
              artifactId: workProductArtifactId.as("artifact_id"),
              workProductId: sql<string>`${issueWorkProducts.id}`.as("page_wp_id"),
              issueId: sql<string>`${issues.id}`.as("page_issue_id"),
              issueParentId: issues.parentId,
              issueIdentifier: issues.identifier,
              issueTitle: sql<string>`${issues.title}`.as("issue_title"),
              issueProjectId: issues.projectId,
              title: sql<string>`${issueWorkProducts.title}`.as("work_product_title"),
              summary: issueWorkProducts.summary,
              metadata: issueWorkProducts.metadata,
              type: issueWorkProducts.type,
              url: issueWorkProducts.url,
              status: issueWorkProducts.status,
              createdByRunId: issueWorkProducts.createdByRunId,
              updatedAt: issueWorkProducts.updatedAt,
              totalCount: (includeTotalCount ? sql<number>`count(*) OVER()::int` : sql<number>`0`).as("total_count"),
            })
            .from(issueWorkProducts)
            .innerJoin(issues, and(eq(issueWorkProducts.issueId, issues.id), eq(issues.companyId, issueWorkProducts.companyId)))
            .where(and(...workProductConditions))
            .orderBy(desc(issueWorkProducts.updatedAt), desc(issueWorkProducts.id))
            .limit(sqlPositiveIntLiteral(limit) as unknown as number)
            .as("page_wps");
          return execDb
            .select({
              artifactId: pageWps.artifactId, workProductId: pageWps.workProductId, issueId: pageWps.issueId,
              issueParentId: pageWps.issueParentId, issueIdentifier: pageWps.issueIdentifier, issueTitle: pageWps.issueTitle,
              projectId: projects.id, projectName: projects.name, title: pageWps.title, summary: pageWps.summary,
              metadata: pageWps.metadata, type: pageWps.type, url: pageWps.url, status: pageWps.status, createdByAgentId: workProductAgent.id, createdByAgentName: workProductAgent.name,
              updatedAt: pageWps.updatedAt, totalCount: pageWps.totalCount,
            })
            .from(pageWps)
            .leftJoin(projects, and(eq(pageWps.issueProjectId, projects.id), eq(projects.companyId, companyId)))
            .leftJoin(heartbeatRuns, and(eq(pageWps.createdByRunId, heartbeatRuns.id), eq(heartbeatRuns.companyId, companyId)))
            .leftJoin(workProductAgent, and(eq(heartbeatRuns.agentId, workProductAgent.id), eq(workProductAgent.companyId, companyId)))
            .orderBy(desc(pageWps.updatedAt), desc(pageWps.workProductId));
        }

        workProductConditions.push(eq(workProductAgent.id, query.agentId));
        return execDb
          .select({
            artifactId: workProductArtifactId, workProductId: issueWorkProducts.id, issueId: issues.id,
            issueParentId: issues.parentId, issueIdentifier: issues.identifier, issueTitle: issues.title,
            projectId: projects.id, projectName: projects.name, title: issueWorkProducts.title, summary: issueWorkProducts.summary,
            metadata: issueWorkProducts.metadata, type: issueWorkProducts.type, url: issueWorkProducts.url,
            status: issueWorkProducts.status, createdByAgentId: workProductAgent.id, createdByAgentName: workProductAgent.name,
            updatedAt: issueWorkProducts.updatedAt,
            totalCount: includeTotalCount ? sql<number>`count(*) OVER()::int` : sql<number>`0`,
          })
          .from(issueWorkProducts)
          .innerJoin(issues, and(eq(issueWorkProducts.issueId, issues.id), eq(issues.companyId, issueWorkProducts.companyId)))
          .leftJoin(projects, and(eq(issues.projectId, projects.id), eq(projects.companyId, issueWorkProducts.companyId)))
          .leftJoin(heartbeatRuns, and(eq(issueWorkProducts.createdByRunId, heartbeatRuns.id), eq(heartbeatRuns.companyId, issueWorkProducts.companyId)))
          .leftJoin(workProductAgent, and(eq(heartbeatRuns.agentId, workProductAgent.id), eq(workProductAgent.companyId, issueWorkProducts.companyId)))
          .where(and(...workProductConditions))
          .orderBy(desc(issueWorkProducts.updatedAt), desc(issueWorkProducts.id))
          .limit(sqlPositiveIntLiteral(limit) as unknown as number);
      };

      const fetchAttachmentRows = (limit: number, onlyIssueIds?: string[], execDb: Db = db) => {
        if (!includeAttachments) return Promise.resolve([]);
        const attachmentAgent = alias(agents, "attachment_agent");
        const attachmentArtifactId = sql<string>`concat('attachment:', ${issueAttachments.id})`;
        const dedupeWpKind = contentTypeKindCondition(
          sql<string>`coalesce("dedupe_work_product"."metadata"->>'contentType', '')`,
          query.kind,
        );
        const agentFile = and(isNull(issueAttachments.issueCommentId), isNotNull(assets.createdByAgentId))!;
        const uploadedFile = and(isNull(assets.createdByAgentId), isNotNull(assets.createdByUserId))!;
        const attachmentAuthorCondition = query.kind === "upload" ? uploadedFile : library ? or(agentFile, uploadedFile)! : agentFile;
        const attachmentConditions: SQL[] = [
          eq(issueAttachments.companyId, companyId),
          attachmentAuthorCondition,
          ...issueConditions,
          dedupeWorkProductNotExistsCondition({ kindCondition: dedupeWpKind, pattern: q ?? undefined }),
        ];
        const attachmentCursor = groupBy
          ? undefined
          : cursorCondition(sql<Date>`${issueAttachments.updatedAt}`, attachmentArtifactId, cursor);
        const attachmentKind = contentTypeKindCondition(sql<string>`${assets.contentType}`, query.kind);
        if (attachmentCursor) attachmentConditions.push(attachmentCursor);
        if (groupBy === "task" && query.groupIssueId) {
          attachmentConditions.push(eq(issueAttachments.issueId, query.groupIssueId), eq(issues.id, query.groupIssueId));
        }
        if (onlyIssueIds) {
          attachmentConditions.push(inArray(issueAttachments.issueId, onlyIssueIds), inArray(issues.id, onlyIssueIds));
        }
        if (attachmentKind) attachmentConditions.push(attachmentKind);
        if (query.projectId) attachmentConditions.push(eq(issues.projectId, query.projectId));
        if (q) attachmentConditions.push(attachmentArtifactSearchCondition(companyId, q));

        if (!query.agentId) {
          const pageAtts = execDb
            .select({
              artifactId: attachmentArtifactId.as("artifact_id"),
              attachmentId: sql<string>`${issueAttachments.id}`.as("page_att_id"),
              companyId: issueAttachments.companyId,
              issueId: sql<string>`${issues.id}`.as("page_issue_id"),
              issueParentId: issues.parentId,
              issueIdentifier: issues.identifier,
              issueTitle: sql<string>`${issues.title}`.as("issue_title"),
              issueProjectId: issues.projectId,
              objectKey: assets.objectKey,
              contentType: assets.contentType,
              byteSize: assets.byteSize,
              originalFilename: assets.originalFilename,
              assetCreatedByAgentId: assets.createdByAgentId,
              assetCreatedByUserId: assets.createdByUserId,
              updatedAt: issueAttachments.updatedAt,
              totalCount: (includeTotalCount ? sql<number>`count(*) OVER()::int` : sql<number>`0`).as("total_count"),
            })
            .from(issueAttachments)
            .innerJoin(assets, and(eq(issueAttachments.assetId, assets.id), eq(assets.companyId, issueAttachments.companyId)))
            .innerJoin(issues, and(eq(issueAttachments.issueId, issues.id), eq(issues.companyId, issueAttachments.companyId)))
            .where(and(...attachmentConditions))
            .orderBy(desc(issueAttachments.updatedAt), desc(issueAttachments.id))
            .limit(sqlPositiveIntLiteral(limit) as unknown as number)
            .as("page_atts");
          return execDb
            .select({
              artifactId: pageAtts.artifactId, attachmentId: pageAtts.attachmentId, companyId: pageAtts.companyId,
              issueId: pageAtts.issueId, issueParentId: pageAtts.issueParentId, issueIdentifier: pageAtts.issueIdentifier,
              issueTitle: pageAtts.issueTitle, projectId: projects.id, projectName: projects.name,
              objectKey: pageAtts.objectKey, contentType: pageAtts.contentType, byteSize: pageAtts.byteSize,
              originalFilename: pageAtts.originalFilename, createdByUserId: pageAtts.assetCreatedByUserId, createdByAgentId: attachmentAgent.id,
              createdByAgentName: attachmentAgent.name, updatedAt: pageAtts.updatedAt, totalCount: pageAtts.totalCount,
            })
            .from(pageAtts)
            .leftJoin(projects, and(eq(pageAtts.issueProjectId, projects.id), eq(projects.companyId, companyId)))
            .leftJoin(attachmentAgent, and(eq(pageAtts.assetCreatedByAgentId, attachmentAgent.id), eq(attachmentAgent.companyId, companyId)))
            .orderBy(desc(pageAtts.updatedAt), desc(pageAtts.attachmentId));
        }

        attachmentConditions.push(eq(attachmentAgent.id, query.agentId));
        return execDb
          .select({
            artifactId: attachmentArtifactId, attachmentId: issueAttachments.id, companyId: issueAttachments.companyId,
            issueId: issues.id, issueParentId: issues.parentId, issueIdentifier: issues.identifier,
            issueTitle: issues.title, projectId: projects.id, projectName: projects.name,
            objectKey: assets.objectKey, contentType: assets.contentType, byteSize: assets.byteSize,
            originalFilename: assets.originalFilename, createdByUserId: assets.createdByUserId, createdByAgentId: attachmentAgent.id,
            createdByAgentName: attachmentAgent.name, updatedAt: issueAttachments.updatedAt,
            totalCount: includeTotalCount ? sql<number>`count(*) OVER()::int` : sql<number>`0`,
          })
          .from(issueAttachments)
          .innerJoin(assets, and(eq(issueAttachments.assetId, assets.id), eq(assets.companyId, issueAttachments.companyId)))
          .innerJoin(issues, and(eq(issueAttachments.issueId, issues.id), eq(issues.companyId, issueAttachments.companyId)))
          .leftJoin(projects, and(eq(issues.projectId, projects.id), eq(projects.companyId, issues.companyId)))
          .leftJoin(attachmentAgent, and(eq(assets.createdByAgentId, attachmentAgent.id), eq(attachmentAgent.companyId, assets.companyId)))
          .where(and(...attachmentConditions))
          .orderBy(desc(issueAttachments.updatedAt), desc(issueAttachments.id))
          .limit(sqlPositiveIntLiteral(limit) as unknown as number);
      };

      const selectedTaskIssuePromise = groupBy === "task" && query.groupIssueId
        ? db
          .select({
            id: issues.id,
            parentId: issues.parentId,
            identifier: issues.identifier,
            title: issues.title,
            updatedAt: issues.updatedAt,
          })
          .from(issues)
          .where(and(eq(issues.companyId, companyId), eq(issues.id, query.groupIssueId), options.readCondition))
          .limit(1)
          .then((rows) => rows[0] ?? null)
        : Promise.resolve(null);

      const [company, documentSearchCondition, selectedTaskIssue] = await Promise.all([
        companyQuery,
        resolveDocumentSearchCondition && includeDocuments ? resolveDocumentSearchCondition() : Promise.resolve(undefined),
        selectedTaskIssuePromise,
      ]);

      if (!company) throw notFound("Company not found");

      let { documentRows, workProductRows, attachmentRows } = await runWithArtifactSearchPlanCost(
        db,
        Boolean(q) || useAdaptiveTaskFirstPage,
        async (execDb) => {
          const [docs, wps, atts] = await Promise.all([
            fetchDocumentRows(sourceFetchLimit, undefined, execDb),
            fetchWorkProductRows(sourceFetchLimit, undefined, execDb),
            fetchAttachmentRows(sourceFetchLimit, undefined, execDb),
          ]);
          if (useAdaptiveTaskFirstPage && sourceFetchLimit < GROUPED_ARTIFACT_FETCH_LIMIT) {
            return resolveAdaptiveFirstPageTaskSources({
              limit: query.limit,
              sourceFetchLimit,
              includeDocuments,
              includeNonDocuments,
              documentRows: docs,
              workProductRows: wps,
              attachmentRows: atts,
              fetchDocumentRows: (l, ids) => fetchDocumentRows(l, ids, execDb),
              fetchWorkProductRows: (l, ids) => fetchWorkProductRows(l, ids, execDb),
              fetchAttachmentRows: (l, ids) => fetchAttachmentRows(l, ids, execDb),
            });
          }
          return { documentRows: docs, workProductRows: wps, attachmentRows: atts };
        },
      );

      const artifacts: CompanyArtifact[] = [];
      const artifactSortDates = new Map<string, string>();
      const workProductAttachmentIds = new Set<string>();
      const documentIdByArtifactId = new Map<string, string>();
      const textAttachmentMetaById = new Map<string, TextAttachmentPreviewSource>();
      const knownIssueRows = new Map<string, IssueGroupingRow>();

      const recordKnownIssue = (row: {
        issueId: string;
        issueParentId: string | null;
        issueIdentifier: string | null;
        issueTitle: string;
        updatedAt: Date;
      }) => {
        if (!knownIssueRows.has(row.issueId)) {
          knownIssueRows.set(row.issueId, {
            id: row.issueId,
            parentId: row.issueParentId,
            identifier: row.issueIdentifier,
            title: row.issueTitle,
            updatedAt: row.updatedAt,
          });
        }
      };

      for (const row of documentRows) {
        recordKnownIssue(row);
        const identifier = row.issueIdentifier ?? row.issueId;
        artifactSortDates.set(row.artifactId, (row.starredAt ?? row.updatedAt).toISOString());
        documentIdByArtifactId.set(row.artifactId, row.documentId);
        artifacts.push({
          id: row.artifactId,
          source: "document",
          mediaKind: "document",
          title: row.title ?? row.key,
          previewText: null,
          contentType: "text/markdown",
          contentPath: null,
          openPath: null,
          downloadPath: null,
          issue: { id: row.issueId, identifier, title: row.issueTitle },
          project: row.projectId && row.projectName ? { id: row.projectId, name: row.projectName } : null,
          createdByAgent: row.createdByAgentId && row.createdByAgentName
            ? { id: row.createdByAgentId, name: row.createdByAgentName }
            : null,
          updatedAt: row.updatedAt.toISOString(),
          href: buildIssueHref(company.issuePrefix, identifier, `document-${row.key}`),
        });
      }

      for (const row of workProductRows) {
        recordKnownIssue(row);
        const metadata = attachmentArtifactWorkProductMetadataSchema.safeParse(row.metadata);
        const attachmentMetadata = metadata.success ? metadata.data : null;
        if (attachmentMetadata) {
          workProductAttachmentIds.add(attachmentMetadata.attachmentId);
        }
        const contentType = attachmentMetadata?.contentType ?? null;
        const linkKind = row.type === "artifact" ? null : row.type === "pull_request" ? "pull_request" : "preview";
        const identifier = row.issueIdentifier ?? row.issueId;
        artifacts.push({
          id: row.artifactId,
          source: "work_product",
          mediaKind: linkKind ?? classifyMediaKind(contentType, attachmentMetadata ? "file" : "empty"),
          title: row.title,
          previewText: normalizePreviewText(row.summary),
          contentType,
          contentPath: attachmentMetadata?.contentPath ?? null,
          openPath: attachmentMetadata?.openPath ?? (typeof row.metadata?.openPath === "string" ? row.metadata.openPath : null),
          downloadPath: attachmentMetadata?.downloadPath ?? null,
          ...(linkKind ? { url: row.url, status: row.status } : {}),
          issue: { id: row.issueId, identifier, title: row.issueTitle },
          project: row.projectId && row.projectName ? { id: row.projectId, name: row.projectName } : null,
          createdByAgent: row.createdByAgentId && row.createdByAgentName
            ? { id: row.createdByAgentId, name: row.createdByAgentName }
            : null,
          updatedAt: row.updatedAt.toISOString(),
          href: buildIssueHref(company.issuePrefix, identifier, `work-product-${row.workProductId}`),
        });
      }

      for (const row of attachmentRows) {
        if (workProductAttachmentIds.has(row.attachmentId)) continue;
        recordKnownIssue(row);
        const mediaKind = classifyMediaKind(row.contentType);
        const contentPath = attachmentContentPath(row.attachmentId);
        const identifier = row.issueIdentifier ?? row.issueId;
        if (mediaKind === "text") {
          textAttachmentMetaById.set(row.artifactId, {
            companyId: row.companyId,
            objectKey: row.objectKey,
            byteSize: row.byteSize,
          });
        }
        artifacts.push({
          id: row.artifactId,
          source: "attachment",
          mediaKind,
          title: row.originalFilename ?? "Attachment",
          previewText: null,
          contentType: row.contentType,
          contentPath,
          openPath: contentPath,
          downloadPath: `${contentPath}?download=1`,
          ...(!row.createdByAgentId && row.createdByUserId ? { uploadedByUserId: row.createdByUserId } : {}),
          issue: { id: row.issueId, identifier, title: row.issueTitle },
          project: row.projectId && row.projectName ? { id: row.projectId, name: row.projectName } : null,
          createdByAgent: row.createdByAgentId && row.createdByAgentName
            ? { id: row.createdByAgentId, name: row.createdByAgentName }
            : null,
          updatedAt: row.updatedAt.toISOString(),
          href: buildIssueHref(company.issuePrefix, identifier, `attachment-${row.attachmentId}`),
        });
      }

      const sorted = sortArtifacts(artifacts, artifactSortDates);
      if (!groupBy) {
        const page = sorted.slice(0, query.limit);
        const last = page[page.length - 1];
        const nextCursor = sorted.length > query.limit
          ? encodeCursor({
            id: last?.id ?? "",
            updatedAt: last ? artifactSortDates.get(last.id) ?? last.updatedAt : new Date(0).toISOString(),
          })
          : null;

        await hydrateArtifactPreviews(db, storage, companyId, page, documentIdByArtifactId, textAttachmentMetaById);
        const totalCount = includeTotalCount
          ? Number(documentRows[0]?.totalCount ?? 0)
            + Number(workProductRows[0]?.totalCount ?? 0)
            + Number(attachmentRows[0]?.totalCount ?? 0)
          : undefined;
        return {
          artifacts: page,
          nextCursor,
          ...(totalCount !== undefined ? { totalCount } : {}),
        };
      }

      const issueRows = new Map<string, IssueGroupingRow>(knownIssueRows);
      if (groupBy === "task") {
        if (query.groupIssueId) {
          if (!selectedTaskIssue) {
            return { artifacts: [], selectedGroup: null, nextCursor: null };
          }
          issueRows.set(selectedTaskIssue.id, selectedTaskIssue);
        }
      } else {
        const ancestorSeedIds = new Set<string>();
        for (const row of knownIssueRows.values()) {
          if (row.parentId && !knownIssueRows.has(row.parentId)) {
            ancestorSeedIds.add(row.parentId);
          }
        }
        if (query.groupIssueId) {
          ancestorSeedIds.add(query.groupIssueId);
        }
        if (ancestorSeedIds.size > 0) {
          const ancestorRows = await loadAncestorIssueRows(
            db,
            companyId,
            [...ancestorSeedIds],
            options.readCondition,
          );
          for (const row of ancestorRows) {
            issueRows.set(row.id, row);
          }
        }
      }

      const groups = buildArtifactGroups({
        artifacts: sorted,
        companyPrefix: company.issuePrefix,
        query,
        groupBy,
        issueRows,
      });

      if (query.groupIssueId) {
        const selectedIssue = issueRows.get(query.groupIssueId);
        if (!selectedIssue) {
          return { artifacts: [], selectedGroup: null, nextCursor: null };
        }

        const selectedGroupIssueId = resolveGroupIssueId(groupBy, selectedIssue.id, issueRows);
        const selectedGroup = groups.find((group) => group.issue.id === selectedGroupIssueId)
          ?? emptyGroup({
            companyPrefix: company.issuePrefix,
            query,
            groupBy,
            issue: issueRows.get(selectedGroupIssueId) ?? selectedIssue,
          });
        const selectedArtifacts = sorted.filter((artifact) =>
          resolveGroupIssueId(groupBy, artifact.issue.id, issueRows) === selectedGroupIssueId
        );
        const { page, nextCursor } = pageByCursor(selectedArtifacts, query.limit, cursor);
        await hydrateArtifactPreviews(
          db,
          storage,
          companyId,
          [...page, ...selectedGroup.previewArtifacts],
          documentIdByArtifactId,
          textAttachmentMetaById,
        );
        return { artifacts: page, selectedGroup, nextCursor };
      }

      const { page, nextCursor } = pageByCursor(groups, query.limit, cursor);
      await hydrateArtifactPreviews(
        db,
        storage,
        companyId,
        page.flatMap((group) => group.previewArtifacts),
        documentIdByArtifactId,
        textAttachmentMetaById,
      );
      return { artifacts: [], groups: page, nextCursor };
    },

    listPicker: async (
      companyId: string,
      rawQuery: Partial<CompanyArtifactsQuery> = {},
      options: {
        issueConditions?: SQL[];
        readCondition?: SQL;
        excludeArtifactReviewDocuments?: boolean;
        resolveDocumentSearchCondition?: DocumentArtifactSearchResolver;
      } = {},
    ): Promise<CompanyArtifactsPickerResponse> => {
      const query = companyArtifactsQuerySchema.parse(rawQuery);
      if (LIBRARY_ONLY_KINDS.has(query.kind)) return { items: [], nextCursor: null };
      const cursor = decodeCursor(query.cursor);

      const companyQuery = db
        .select({ id: companies.id, issuePrefix: companies.issuePrefix })
        .from(companies)
        .where(eq(companies.id, companyId))
        .then((rows) => rows[0] ?? null);

      const fetchLimit = Math.min(query.limit + 1, COMPANY_ARTIFACTS_MAX_LIMIT + 1);
      const q = query.q ? `%${escapeLikePattern(query.q)}%` : null;
      const issueConditions: SQL[] = [
        isNull(issues.hiddenAt),
        isNull(issues.harnessKind),
        ...(options.issueConditions ?? []),
        ...(options.readCondition ? [options.readCondition] : []),
      ];

      const includeDocuments = query.kind === "all" || query.kind === "document";
      const includeNonDocuments = query.kind !== "document";
      const resolveDocumentSearchCondition = q
        ? (options.resolveDocumentSearchCondition
          ?? createDocumentArtifactSearchResolver(db, companyId, q, { agentAuthoredOnly: true }))
        : undefined;

      const [company, documentSearchCondition] = await Promise.all([
        companyQuery,
        resolveDocumentSearchCondition && includeDocuments ? resolveDocumentSearchCondition() : Promise.resolve(undefined),
      ]);
      if (!company) throw notFound("Company not found");

      const { documentRows, workProductRows, attachmentRows } = await runWithArtifactSearchPlanCost(
        db,
        Boolean(q),
        async (execDb) => {
          const docPromise = includeDocuments
            ? (() => {
                const documentArtifactId = sql<string>`concat('document:', ${documents.id})`;
                const documentConditions: SQL[] = [
                  eq(documents.companyId, companyId),
                  ...issueConditions,
                  or(isNotNull(documents.createdByAgentId), isNotNull(documents.updatedByAgentId))!,
                  notInArray(issueDocuments.key, [...SYSTEM_ISSUE_DOCUMENT_KEYS]),
                  ...(options.excludeArtifactReviewDocuments
                    ? [sql`${issueDocuments.key} not like ${`${ARTIFACT_REVIEW_DOCUMENT_KEY_PREFIX}%`}`]
                    : []),
                ];
                const documentCursor = cursorCondition(sql<Date>`${documents.updatedAt}`, documentArtifactId, cursor);
                if (documentCursor) documentConditions.push(documentCursor);
                if (query.projectId) documentConditions.push(eq(issues.projectId, query.projectId));
                if (documentSearchCondition) documentConditions.push(documentSearchCondition);
                return execDb
                  .select({
                    artifactId: documentArtifactId,
                    issueId: issues.id,
                    issueIdentifier: issues.identifier,
                    issueTitle: issues.title,
                    key: issueDocuments.key,
                    title: documents.title,
                    updatedAt: documents.updatedAt,
                  })
                  .from(issueDocuments)
                  .innerJoin(documents, and(eq(issueDocuments.documentId, documents.id), eq(documents.companyId, issueDocuments.companyId)))
                  .innerJoin(issues, and(eq(issueDocuments.issueId, issues.id), eq(issues.companyId, issueDocuments.companyId)))
                  .where(and(...documentConditions))
                  .orderBy(desc(documents.updatedAt), desc(documents.id))
                  .limit(sqlPositiveIntLiteral(fetchLimit) as unknown as number);
              })()
            : Promise.resolve([]);

          const wpPromise = includeNonDocuments
            ? (() => {
                const workProductArtifactId = sql<string>`concat('work_product:', ${issueWorkProducts.id})`;
                const workProductContentType = sql<string>`coalesce(${issueWorkProducts.metadata}->>'contentType', '')`;
                const workProductConditions: SQL[] = [
                  eq(issueWorkProducts.companyId, companyId),
                  eq(issueWorkProducts.type, "artifact"),
                  eq(issueWorkProducts.provider, "paperclip"),
                  ...issueConditions,
                ];
                const workProductCursor = cursorCondition(sql<Date>`${issueWorkProducts.updatedAt}`, workProductArtifactId, cursor);
                const workProductKind = contentTypeKindCondition(workProductContentType, query.kind);
                if (workProductCursor) workProductConditions.push(workProductCursor);
                if (workProductKind) workProductConditions.push(workProductKind);
                if (query.projectId) workProductConditions.push(eq(issues.projectId, query.projectId));
                if (q) workProductConditions.push(workProductArtifactSearchCondition(companyId, q));
                return execDb
                  .select({
                    artifactId: workProductArtifactId,
                    workProductId: issueWorkProducts.id,
                    issueId: issues.id,
                    issueIdentifier: issues.identifier,
                    issueTitle: issues.title,
                    title: issueWorkProducts.title,
                    metadata: issueWorkProducts.metadata,
                    updatedAt: issueWorkProducts.updatedAt,
                  })
                  .from(issueWorkProducts)
                  .innerJoin(issues, and(eq(issueWorkProducts.issueId, issues.id), eq(issues.companyId, issueWorkProducts.companyId)))
                  .where(and(...workProductConditions))
                  .orderBy(desc(issueWorkProducts.updatedAt), desc(issueWorkProducts.id))
                  .limit(sqlPositiveIntLiteral(fetchLimit) as unknown as number);
              })()
            : Promise.resolve([]);

          const attPromise = includeNonDocuments
            ? (() => {
                const attachmentArtifactId = sql<string>`concat('attachment:', ${issueAttachments.id})`;
                const dedupeWpKind = contentTypeKindCondition(
                  sql<string>`coalesce("dedupe_work_product"."metadata"->>'contentType', '')`,
                  query.kind,
                );
                const attachmentConditions: SQL[] = [
                  eq(issueAttachments.companyId, companyId),
                  isNull(issueAttachments.issueCommentId),
                  isNotNull(assets.createdByAgentId),
                  ...issueConditions,
                  dedupeWorkProductNotExistsCondition({ kindCondition: dedupeWpKind, pattern: q ?? undefined }),
                ];
                const attachmentCursor = cursorCondition(sql<Date>`${issueAttachments.updatedAt}`, attachmentArtifactId, cursor);
                const attachmentKind = contentTypeKindCondition(sql<string>`${assets.contentType}`, query.kind);
                if (attachmentCursor) attachmentConditions.push(attachmentCursor);
                if (attachmentKind) attachmentConditions.push(attachmentKind);
                if (query.projectId) attachmentConditions.push(eq(issues.projectId, query.projectId));
                if (q) attachmentConditions.push(attachmentArtifactSearchCondition(companyId, q));
                return execDb
                  .select({
                    artifactId: attachmentArtifactId,
                    attachmentId: issueAttachments.id,
                    issueId: issues.id,
                    issueIdentifier: issues.identifier,
                    issueTitle: issues.title,
                    contentType: assets.contentType,
                    originalFilename: assets.originalFilename,
                    updatedAt: issueAttachments.updatedAt,
                  })
                  .from(issueAttachments)
                  .innerJoin(assets, and(eq(issueAttachments.assetId, assets.id), eq(assets.companyId, issueAttachments.companyId)))
                  .innerJoin(issues, and(eq(issueAttachments.issueId, issues.id), eq(issues.companyId, issueAttachments.companyId)))
                  .where(and(...attachmentConditions))
                  .orderBy(desc(issueAttachments.updatedAt), desc(issueAttachments.id))
                  .limit(sqlPositiveIntLiteral(fetchLimit) as unknown as number);
              })()
            : Promise.resolve([]);

          const [docs, wps, atts] = await Promise.all([docPromise, wpPromise, attPromise]);
          return { documentRows: docs, workProductRows: wps, attachmentRows: atts };
        },
      );

      const pickerItems: CompanyArtifactPickerItem[] = [];
      const workProductAttachmentIds = new Set<string>();

      for (const row of documentRows) {
        const identifier = row.issueIdentifier ?? row.issueId;
        pickerItems.push({
          id: row.artifactId,
          source: "document",
          mediaKind: "document",
          title: row.title ?? row.key,
          issue: { id: row.issueId, identifier, title: row.issueTitle },
          updatedAt: row.updatedAt.toISOString(),
          href: buildIssueHref(company.issuePrefix, identifier, `document-${row.key}`),
        });
      }

      for (const row of workProductRows) {
        const metadata = attachmentArtifactWorkProductMetadataSchema.safeParse(row.metadata);
        const attachmentMetadata = metadata.success ? metadata.data : null;
        if (attachmentMetadata) {
          workProductAttachmentIds.add(attachmentMetadata.attachmentId);
        }
        const contentType = attachmentMetadata?.contentType ?? null;
        const identifier = row.issueIdentifier ?? row.issueId;
        pickerItems.push({
          id: row.artifactId,
          source: "work_product",
          mediaKind: classifyMediaKind(contentType, attachmentMetadata ? "file" : "empty"),
          title: row.title,
          issue: { id: row.issueId, identifier, title: row.issueTitle },
          updatedAt: row.updatedAt.toISOString(),
          href: buildIssueHref(company.issuePrefix, identifier, `work-product-${row.workProductId}`),
        });
      }

      for (const row of attachmentRows) {
        if (workProductAttachmentIds.has(row.attachmentId)) continue;
        const identifier = row.issueIdentifier ?? row.issueId;
        pickerItems.push({
          id: row.artifactId,
          source: "attachment",
          mediaKind: classifyMediaKind(row.contentType),
          title: row.originalFilename ?? "Attachment",
          issue: { id: row.issueId, identifier, title: row.issueTitle },
          updatedAt: row.updatedAt.toISOString(),
          href: buildIssueHref(company.issuePrefix, identifier, `attachment-${row.attachmentId}`),
        });
      }

      const sorted = sortArtifacts(pickerItems);
      const page = sorted.slice(0, query.limit);
      const last = page[page.length - 1];
      const nextCursor = sorted.length > query.limit
        ? encodeCursor({
            id: last?.id ?? "",
            updatedAt: last ? last.updatedAt : new Date(0).toISOString(),
          })
        : null;
      return { items: page, nextCursor };
    },
  };
}
