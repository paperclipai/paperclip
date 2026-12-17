import { buffer } from "node:stream/consumers";
import { and, desc, eq, inArray, isNotNull, isNull, notInArray, or, sql, type SQL } from "drizzle-orm";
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
  type CompanyArtifactsQuery,
  type CompanyArtifactsResponse,
} from "@paperclipai/shared";
import { badRequest, notFound } from "../errors.js";
import { sqlPositiveIntLiteral } from "../database-id-filter.js";
import type { StorageService } from "../storage/types.js";

const TEXT_PREVIEW_BYTES = 4096;
const PREVIEW_TEXT_MAX_LENGTH = 280;
const GROUP_PREVIEW_ARTIFACT_LIMIT = 3;
const GROUPED_ARTIFACT_FETCH_LIMIT = COMPANY_ARTIFACTS_MAX_LIMIT * 10;
const TEXT_PREVIEW_CACHE_MAX_ENTRIES = 500;
const TEXT_PREVIEW_COLD_CONCURRENCY = 6;
const ADAPTIVE_TASK_FIRST_PAGE_MIN_FETCH = 180;
const ADAPTIVE_TASK_FIRST_PAGE_MULTIPLIER = 6;

type ArtifactCursor = {
  updatedAt: string;
  id: string;
};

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

function cursorCondition(updatedAt: SQL<Date>, artifactId: SQL<string>, cursor: ArtifactCursor | null) {
  if (!cursor) return undefined;
  return sql`(${updatedAt} < ${cursor.updatedAt}::timestamptz OR (${updatedAt} = ${cursor.updatedAt}::timestamptz AND ${artifactId} < ${cursor.id}))`;
}

function isAfterCursor(item: { updatedAt: string; id: string }, cursor: ArtifactCursor | null) {
  if (!cursor) return true;
  const dateDiff = Date.parse(item.updatedAt) - Date.parse(cursor.updatedAt);
  return dateDiff < 0 || (dateDiff === 0 && item.id < cursor.id);
}

function escapeLikePattern(value: string) {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

export function documentArtifactSearchCondition(companyId: string, pattern: string): SQL<boolean> {
  return sql<boolean>`${issueDocuments.documentId} IN (
    SELECT "doc_match"."id"
    FROM ${documents} AS "doc_match"
    WHERE "doc_match"."company_id" = ${companyId}
      AND ("doc_match"."title" ILIKE ${pattern} OR "doc_match"."latest_body" ILIKE ${pattern})
    UNION
    SELECT "idoc_match"."document_id"
    FROM ${issues} AS "issue_match"
    INNER JOIN ${issueDocuments} AS "idoc_match"
      ON "idoc_match"."issue_id" = "issue_match"."id"
      AND "idoc_match"."company_id" = "issue_match"."company_id"
    WHERE "issue_match"."company_id" = ${companyId}
      AND "issue_match"."hidden_at" IS NULL
      AND "issue_match"."harness_kind" IS NULL
      AND ("issue_match"."identifier" ILIKE ${pattern} OR "issue_match"."title" ILIKE ${pattern})
  )`;
}

export function workProductArtifactSearchCondition(companyId: string, pattern: string): SQL<boolean> {
  return sql<boolean>`${issueWorkProducts.id} IN (
    SELECT "wp_match"."id"
    FROM ${issueWorkProducts} AS "wp_match"
    WHERE "wp_match"."company_id" = ${companyId}
      AND "wp_match"."type" = 'artifact'
      AND "wp_match"."provider" = 'paperclip'
      AND ("wp_match"."title" ILIKE ${pattern} OR "wp_match"."summary" ILIKE ${pattern})
    UNION
    SELECT "wp_issue_match"."id"
    FROM ${issues} AS "issue_match"
    INNER JOIN ${issueWorkProducts} AS "wp_issue_match"
      ON "wp_issue_match"."issue_id" = "issue_match"."id"
      AND "wp_issue_match"."company_id" = "issue_match"."company_id"
    WHERE "issue_match"."company_id" = ${companyId}
      AND "issue_match"."hidden_at" IS NULL
      AND "issue_match"."harness_kind" IS NULL
      AND "wp_issue_match"."type" = 'artifact'
      AND "wp_issue_match"."provider" = 'paperclip'
      AND ("issue_match"."identifier" ILIKE ${pattern} OR "issue_match"."title" ILIKE ${pattern})
  )`;
}

export function attachmentArtifactSearchCondition(companyId: string, pattern: string): SQL<boolean> {
  return sql<boolean>`${issueAttachments.id} IN (
    SELECT "att_match"."id"
    FROM ${issueAttachments} AS "att_match"
    INNER JOIN ${assets} AS "asset_match"
      ON "att_match"."asset_id" = "asset_match"."id"
      AND "asset_match"."company_id" = "att_match"."company_id"
    WHERE "att_match"."company_id" = ${companyId}
      AND "att_match"."issue_comment_id" IS NULL
      AND "asset_match"."created_by_agent_id" IS NOT NULL
      AND "asset_match"."original_filename" ILIKE ${pattern}
    UNION
    SELECT "att_issue_match"."id"
    FROM ${issues} AS "issue_match"
    INNER JOIN ${issueAttachments} AS "att_issue_match"
      ON "att_issue_match"."issue_id" = "issue_match"."id"
      AND "att_issue_match"."company_id" = "issue_match"."company_id"
    WHERE "issue_match"."company_id" = ${companyId}
      AND "issue_match"."hidden_at" IS NULL
      AND "issue_match"."harness_kind" IS NULL
      AND "att_issue_match"."issue_comment_id" IS NULL
      AND ("issue_match"."identifier" ILIKE ${pattern} OR "issue_match"."title" ILIKE ${pattern})
  )`;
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

function contentTypeKindCondition(contentTypeExpression: SQL<string>, kind: CompanyArtifactsQuery["kind"]) {
  if (!kind || kind === "all") return undefined;
  if (kind === "image") return sql`${contentTypeExpression} ILIKE 'image/%'`;
  if (kind === "video") return sql`${contentTypeExpression} ILIKE 'video/%'`;
  if (kind === "text") {
    return sql`(${contentTypeExpression} ILIKE 'text/%' OR ${contentTypeExpression} IN ('application/json', 'application/xml', 'application/markdown') OR ${contentTypeExpression} ILIKE '%+json' OR ${contentTypeExpression} ILIKE '%+xml')`;
  }
  if (kind === "file") {
    return sql`NOT (${contentTypeExpression} ILIKE 'image/%' OR ${contentTypeExpression} ILIKE 'video/%' OR ${contentTypeExpression} ILIKE 'text/%' OR ${contentTypeExpression} IN ('application/json', 'application/xml', 'application/markdown') OR ${contentTypeExpression} ILIKE '%+json' OR ${contentTypeExpression} ILIKE '%+xml')`;
  }
  return undefined;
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

function sortArtifacts(artifacts: CompanyArtifact[], sortDates = new Map<string, string>()) {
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
      // Always defer `documents.latest_body` TOAST reads to `hydrateArtifactPreviews`
      // so Postgres only detoasts the winning top-N page rows on both flat and grouped views.
      const deferDocumentBodies = true;

      const fetchDocumentRows = (limit: number, onlyIssueIds?: string[]) => {
        if (!includeDocuments) return Promise.resolve([]);
        const createdAgent = alias(agents, "document_created_agent");
        const updatedAgent = alias(agents, "document_updated_agent");
        const documentArtifactId = sql<string>`concat('document:', ${documents.id})`;
        const documentConditions: SQL[] = [
          eq(issueDocuments.companyId, companyId),
          eq(documents.companyId, companyId),
          ...issueConditions,
          ...(query.starred
            ? [
              eq(documentMemberships.companyId, companyId),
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
        if (groupBy === "task" && query.groupIssueId) documentConditions.push(eq(issues.id, query.groupIssueId));
        if (onlyIssueIds) documentConditions.push(inArray(issues.id, onlyIssueIds));
        if (query.projectId) documentConditions.push(eq(issues.projectId, query.projectId));
        if (query.agentId) documentConditions.push(sql`coalesce(${createdAgent.id}, ${updatedAgent.id}) = ${query.agentId}`);
        if (q) {
          documentConditions.push(documentArtifactSearchCondition(companyId, q));
        }

        const baseSelect = {
          artifactId: documentArtifactId,
          documentId: documents.id,
          issueId: issues.id,
          issueParentId: issues.parentId,
          issueIdentifier: issues.identifier,
          issueTitle: issues.title,
          projectId: projects.id,
          projectName: projects.name,
          key: issueDocuments.key,
          title: documents.title,
          latestBody: deferDocumentBodies
            ? sql<string | null>`NULL`
            : sql<string | null>`left(${documents.latestBody}, ${TEXT_PREVIEW_BYTES})`,
          createdByAgentId: sql<string | null>`coalesce(${createdAgent.id}, ${updatedAgent.id})`,
          createdByAgentName: sql<string | null>`coalesce(${createdAgent.name}, ${updatedAgent.name})`,
          updatedAt: documents.updatedAt,
          starredAt: query.starred ? documentMemberships.starredAt : sql<Date | null>`NULL`,
          totalCount: includeTotalCount ? sql<number>`count(*) OVER()::int` : sql<number>`0`,
        };

        const baseFrom = db
          .select(baseSelect)
          .from(issueDocuments)
          .innerJoin(
            documents,
            and(
              eq(issueDocuments.documentId, documents.id),
              eq(documents.companyId, issueDocuments.companyId),
            ),
          );

        const joinedMemberships = query.starred
          ? baseFrom.innerJoin(
            documentMemberships,
            and(
              eq(documentMemberships.documentId, documents.id),
              eq(documentMemberships.companyId, documents.companyId),
              eq(documentMemberships.userId, options.userId!),
            ),
          )
          : baseFrom;

        return joinedMemberships
          .innerJoin(
            issues,
            and(
              eq(issueDocuments.issueId, issues.id),
              eq(issues.companyId, issueDocuments.companyId),
            ),
          )
          .leftJoin(
            projects,
            and(
              eq(issues.projectId, projects.id),
              eq(projects.companyId, issues.companyId),
            ),
          )
          .leftJoin(
            createdAgent,
            and(
              eq(documents.createdByAgentId, createdAgent.id),
              eq(createdAgent.companyId, documents.companyId),
            ),
          )
          .leftJoin(
            updatedAgent,
            and(
              eq(documents.updatedByAgentId, updatedAgent.id),
              eq(updatedAgent.companyId, documents.companyId),
            ),
          )
          .where(and(...documentConditions))
          .orderBy(desc(documentSortDate), desc(documentArtifactId))
          .limit(sqlPositiveIntLiteral(limit) as unknown as number);
      };

      const fetchWorkProductRows = (limit: number, onlyIssueIds?: string[]) => {
        if (!includeNonDocuments) return Promise.resolve([]);
        const workProductAgent = alias(agents, "work_product_agent");
        const workProductArtifactId = sql<string>`concat('work_product:', ${issueWorkProducts.id})`;
        const workProductContentType = sql<string>`coalesce(${issueWorkProducts.metadata}->>'contentType', '')`;
        const workProductConditions: SQL[] = [
          eq(issueWorkProducts.companyId, companyId),
          eq(issueWorkProducts.type, "artifact"),
          eq(issueWorkProducts.provider, "paperclip"),
          ...issueConditions,
        ];
        const workProductCursor = groupBy
          ? undefined
          : cursorCondition(sql<Date>`${issueWorkProducts.updatedAt}`, workProductArtifactId, cursor);
        const workProductKind = contentTypeKindCondition(workProductContentType, query.kind);
        if (workProductCursor) workProductConditions.push(workProductCursor);
        if (groupBy === "task" && query.groupIssueId) {
          workProductConditions.push(eq(issues.id, query.groupIssueId));
        }
        if (onlyIssueIds) {
          workProductConditions.push(inArray(issues.id, onlyIssueIds));
        }
        if (workProductKind) {
          workProductConditions.push(workProductKind);
        }
        if (query.projectId) {
          workProductConditions.push(eq(issues.projectId, query.projectId));
        }
        if (query.agentId) workProductConditions.push(eq(workProductAgent.id, query.agentId));
        if (q) {
          workProductConditions.push(workProductArtifactSearchCondition(companyId, q));
        }

        return db
          .select({
            artifactId: workProductArtifactId,
            workProductId: issueWorkProducts.id,
            issueId: issues.id,
            issueParentId: issues.parentId,
            issueIdentifier: issues.identifier,
            issueTitle: issues.title,
            projectId: projects.id,
            projectName: projects.name,
            title: issueWorkProducts.title,
            summary: issueWorkProducts.summary,
            metadata: issueWorkProducts.metadata,
            createdByAgentId: workProductAgent.id,
            createdByAgentName: workProductAgent.name,
            updatedAt: issueWorkProducts.updatedAt,
            totalCount: includeTotalCount ? sql<number>`count(*) OVER()::int` : sql<number>`0`,
          })
          .from(issueWorkProducts)
          .innerJoin(
            issues,
            and(
              eq(issueWorkProducts.issueId, issues.id),
              eq(issues.companyId, issueWorkProducts.companyId),
            ),
          )
          .leftJoin(
            projects,
            and(
              eq(issues.projectId, projects.id),
              eq(projects.companyId, issueWorkProducts.companyId),
            ),
          )
          .leftJoin(
            heartbeatRuns,
            and(
              eq(issueWorkProducts.createdByRunId, heartbeatRuns.id),
              eq(heartbeatRuns.companyId, issueWorkProducts.companyId),
            ),
          )
          .leftJoin(
            workProductAgent,
            and(
              eq(heartbeatRuns.agentId, workProductAgent.id),
              eq(workProductAgent.companyId, issueWorkProducts.companyId),
            ),
          )
          .where(and(...workProductConditions))
          .orderBy(desc(issueWorkProducts.updatedAt), desc(workProductArtifactId))
          .limit(sqlPositiveIntLiteral(limit) as unknown as number);
      };

      const fetchAttachmentRows = (limit: number, onlyIssueIds?: string[]) => {
        if (!includeNonDocuments) return Promise.resolve([]);
        const attachmentAgent = alias(agents, "attachment_agent");
        const dedupeWorkProduct = alias(issueWorkProducts, "dedupe_work_product");
        const attachmentArtifactId = sql<string>`concat('attachment:', ${issueAttachments.id})`;
        const dedupeWpContentType = sql<string>`coalesce(${dedupeWorkProduct.metadata}->>'contentType', '')`;
        const dedupeWpConditions: SQL[] = [
          eq(dedupeWorkProduct.companyId, issueAttachments.companyId),
          eq(dedupeWorkProduct.issueId, issueAttachments.issueId),
          eq(dedupeWorkProduct.type, "artifact"),
          eq(dedupeWorkProduct.provider, "paperclip"),
          sql`${dedupeWorkProduct.metadata}->>'attachmentId' = ${issueAttachments.id}::text`,
        ];
        const dedupeWpKind = contentTypeKindCondition(dedupeWpContentType, query.kind);
        if (dedupeWpKind) dedupeWpConditions.push(dedupeWpKind);
        if (q) {
          dedupeWpConditions.push(sql`(
            ${dedupeWorkProduct.title} ILIKE ${q}
            OR ${dedupeWorkProduct.summary} ILIKE ${q}
            OR ${issues.identifier} ILIKE ${q}
            OR ${issues.title} ILIKE ${q}
          )`);
        }

        const attachmentConditions: SQL[] = [
          eq(issueAttachments.companyId, companyId),
          isNull(issueAttachments.issueCommentId),
          isNotNull(assets.createdByAgentId),
          ...issueConditions,
          sql`NOT EXISTS (
            SELECT 1
            FROM ${issueWorkProducts} AS "dedupe_work_product"
            WHERE ${and(...dedupeWpConditions)}
          )`,
        ];
        const attachmentCursor = groupBy
          ? undefined
          : cursorCondition(sql<Date>`${issueAttachments.updatedAt}`, attachmentArtifactId, cursor);
        const attachmentKind = contentTypeKindCondition(sql<string>`${assets.contentType}`, query.kind);
        if (attachmentCursor) attachmentConditions.push(attachmentCursor);
        if (groupBy === "task" && query.groupIssueId) attachmentConditions.push(eq(issues.id, query.groupIssueId));
        if (onlyIssueIds) attachmentConditions.push(inArray(issues.id, onlyIssueIds));
        if (attachmentKind) attachmentConditions.push(attachmentKind);
        if (query.projectId) attachmentConditions.push(eq(issues.projectId, query.projectId));
        if (query.agentId) attachmentConditions.push(eq(attachmentAgent.id, query.agentId));
        if (q) {
          attachmentConditions.push(attachmentArtifactSearchCondition(companyId, q));
        }

        return db
          .select({
            artifactId: attachmentArtifactId,
            attachmentId: issueAttachments.id,
            companyId: issueAttachments.companyId,
            issueId: issues.id,
            issueParentId: issues.parentId,
            issueIdentifier: issues.identifier,
            issueTitle: issues.title,
            projectId: projects.id,
            projectName: projects.name,
            objectKey: assets.objectKey,
            contentType: assets.contentType,
            byteSize: assets.byteSize,
            originalFilename: assets.originalFilename,
            createdByAgentId: attachmentAgent.id,
            createdByAgentName: attachmentAgent.name,
            updatedAt: issueAttachments.updatedAt,
            totalCount: includeTotalCount ? sql<number>`count(*) OVER()::int` : sql<number>`0`,
          })
          .from(issueAttachments)
          .innerJoin(
            assets,
            and(
              eq(issueAttachments.assetId, assets.id),
              eq(assets.companyId, issueAttachments.companyId),
            ),
          )
          .innerJoin(
            issues,
            and(
              eq(issueAttachments.issueId, issues.id),
              eq(issues.companyId, issueAttachments.companyId),
            ),
          )
          .leftJoin(
            projects,
            and(
              eq(issues.projectId, projects.id),
              eq(projects.companyId, issues.companyId),
            ),
          )
          .leftJoin(
            attachmentAgent,
            and(
              eq(assets.createdByAgentId, attachmentAgent.id),
              eq(attachmentAgent.companyId, assets.companyId),
            ),
          )
          .where(and(...attachmentConditions))
          .orderBy(desc(issueAttachments.updatedAt), desc(attachmentArtifactId))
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

      let [company, documentRows, workProductRows, attachmentRows, selectedTaskIssue] = await Promise.all([
        companyQuery,
        fetchDocumentRows(sourceFetchLimit),
        fetchWorkProductRows(sourceFetchLimit),
        fetchAttachmentRows(sourceFetchLimit),
        selectedTaskIssuePromise,
      ]);

      if (!company) throw notFound("Company not found");

      if (useAdaptiveTaskFirstPage && sourceFetchLimit < GROUPED_ARTIFACT_FETCH_LIMIT) {
        ({ documentRows, workProductRows, attachmentRows } = await resolveAdaptiveFirstPageTaskSources({
          limit: query.limit,
          sourceFetchLimit,
          includeDocuments,
          includeNonDocuments,
          documentRows,
          workProductRows,
          attachmentRows,
          fetchDocumentRows,
          fetchWorkProductRows,
          fetchAttachmentRows,
        }));
      }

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
        if (deferDocumentBodies) {
          documentIdByArtifactId.set(row.artifactId, row.documentId);
        }
        artifacts.push({
          id: row.artifactId,
          source: "document",
          mediaKind: "document",
          title: row.title ?? row.key,
          previewText: deferDocumentBodies ? null : normalizePreviewText(row.latestBody),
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
        const identifier = row.issueIdentifier ?? row.issueId;
        artifacts.push({
          id: row.artifactId,
          source: "work_product",
          mediaKind: classifyMediaKind(contentType, attachmentMetadata ? "file" : "empty"),
          title: row.title,
          previewText: normalizePreviewText(row.summary),
          contentType,
          contentPath: attachmentMetadata?.contentPath ?? null,
          openPath: attachmentMetadata?.openPath ?? (typeof row.metadata?.openPath === "string" ? row.metadata.openPath : null),
          downloadPath: attachmentMetadata?.downloadPath ?? null,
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
  };
}
