import { and, eq } from "drizzle-orm";
import { assets, issueAttachments, issues, type Db } from "@paperclipai/db";
import type { IssueCommentReferencedAttachment } from "@paperclipai/shared";
import { inUuidArray } from "../database-id-filter.js";

type Connection = Pick<Db, "select">;

const ATTACHMENT_CONTENT_UUID_RE =
  /\/api\/attachments\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/content(?=$|[?#)\s"'`>])/gi;

const ASSET_CONTENT_UUID_RE =
  /\/api\/assets\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/content(?=$|[?#)\s"'`>])/gi;

const MEDIA_CONTENT_UUID_RE =
  /\/api\/(attachments|assets)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/content(?=$|[?#)\s"'`>])/gi;

export interface ReferencedAttachmentOwningIssue {
  id: string;
  companyId: string;
  projectId: string | null;
  parentId: string | null;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  status: string;
  originKind: string | null;
  originId: string | null;
  responsibleUserId: string | null;
}

export interface ReferencedAssetCandidate {
  id: string;
  companyId: string;
  objectKey: string;
  createdByAgentId: string | null;
  createdByUserId: string | null;
}

type ReferencedMediaRef = { kind: "attachment" | "asset"; id: string };

function extractReferencedMediaRefs(body: string): ReferencedMediaRef[] {
  if (!body || (!body.includes("/api/attachments/") && !body.includes("/api/assets/"))) {
    return [];
  }
  const refs: ReferencedMediaRef[] = [];
  const seen = new Set<string>();
  for (const match of body.matchAll(MEDIA_CONTENT_UUID_RE)) {
    const kind = match[1]?.toLowerCase() === "assets" ? "asset" : "attachment";
    const id = match[2]?.toLowerCase();
    if (!id) continue;
    const key = `${kind}:${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push({ kind, id });
  }
  return refs;
}

/**
 * Extract unique attachment UUIDs referenced via `/api/attachments/<id>/content`
 * inside a comment body, in document order.
 */
export function extractReferencedAttachmentIds(body: string): string[] {
  if (!body || !body.includes("/api/attachments/")) return [];
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const match of body.matchAll(ATTACHMENT_CONTENT_UUID_RE)) {
    const id = match[1]?.toLowerCase();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

/**
 * Extract unique asset UUIDs referenced via `/api/assets/<id>/content`
 * (such as record attachments) inside a comment body, in document order.
 */
export function extractReferencedAssetIds(body: string): string[] {
  if (!body || !body.includes("/api/assets/")) return [];
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const match of body.matchAll(ASSET_CONTENT_UUID_RE)) {
    const id = match[1]?.toLowerCase();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function toReferencedAttachment(row: {
  id: string;
  contentType: string;
  byteSize: number;
  originalFilename: string | null;
}): IssueCommentReferencedAttachment {
  const contentPath = `/api/attachments/${row.id}/content`;
  return {
    id: row.id,
    contentType: row.contentType,
    byteSize: row.byteSize,
    originalFilename: row.originalFilename,
    contentPath,
    openPath: contentPath,
    downloadPath: `${contentPath}?download=1`,
  };
}

function toReferencedAsset(row: {
  id: string;
  contentType: string;
  byteSize: number;
  originalFilename: string | null;
}): IssueCommentReferencedAttachment {
  const contentPath = `/api/assets/${row.id}/content`;
  return {
    id: row.id,
    contentType: row.contentType,
    byteSize: row.byteSize,
    originalFilename: row.originalFilename,
    contentPath,
    openPath: contentPath,
    downloadPath: `${contentPath}?download=1`,
  };
}

/**
 * Batch-resolve metadata for `/api/attachments/<id>/content` and
 * `/api/assets/<id>/content` URLs referenced in comments (including attachments
 * owned by handed-off/linked tasks and record attachments).
 *
 * Performs zero database queries when no comment references a media URL.
 * Enforces company scoping and checks readability of all unique external owning
 * issues outside `authorizedIssueIds` in a single batched `filterReadableIssues`
 * call and all referenced assets in a single batched `filterReadableAssets`
 * call, omitting any attachment or asset the actor cannot read.
 */
export async function loadReferencedAttachmentsForComments(
  db: Connection,
  companyId: string,
  comments: ReadonlyArray<{ id: string; body: string }>,
  options: {
    authorizedIssueIds?: ReadonlySet<string>;
    filterReadableIssues: (
      issues: readonly ReferencedAttachmentOwningIssue[],
    ) => Promise<ReadonlySet<string>>;
    filterReadableAssets?: (
      assets: readonly ReferencedAssetCandidate[],
    ) => Promise<ReadonlySet<string>>;
  },
): Promise<Map<string, IssueCommentReferencedAttachment[]>> {
  const refsByCommentId = new Map<string, ReferencedMediaRef[]>();
  const allAttachmentIds = new Set<string>();
  const allAssetIds = new Set<string>();

  for (const comment of comments) {
    const refs = extractReferencedMediaRefs(comment.body);
    if (refs.length === 0) continue;
    refsByCommentId.set(comment.id, refs);
    for (const ref of refs) {
      if (ref.kind === "attachment") allAttachmentIds.add(ref.id);
      else allAssetIds.add(ref.id);
    }
  }

  const byComment = new Map<string, IssueCommentReferencedAttachment[]>();
  if (allAttachmentIds.size === 0 && allAssetIds.size === 0) return byComment;

  const [attachmentRows, assetRows] = await Promise.all([
    allAttachmentIds.size > 0
      ? db
          .select({
            id: issueAttachments.id,
            issueId: issueAttachments.issueId,
            contentType: assets.contentType,
            byteSize: assets.byteSize,
            originalFilename: assets.originalFilename,
            issueCompanyId: issues.companyId,
            issueProjectId: issues.projectId,
            issueParentId: issues.parentId,
            issueAssigneeAgentId: issues.assigneeAgentId,
            issueAssigneeUserId: issues.assigneeUserId,
            issueStatus: issues.status,
            issueOriginKind: issues.originKind,
            issueOriginId: issues.originId,
            issueResponsibleUserId: issues.responsibleUserId,
          })
          .from(issueAttachments)
          .innerJoin(assets, eq(issueAttachments.assetId, assets.id))
          .innerJoin(
            issues,
            and(
              eq(issues.id, issueAttachments.issueId),
              eq(issues.companyId, issueAttachments.companyId),
            ),
          )
          .where(
            and(
              eq(issueAttachments.companyId, companyId),
              inUuidArray(issueAttachments.id, [...allAttachmentIds]),
            ),
          )
      : Promise.resolve([]),
    allAssetIds.size > 0 && options.filterReadableAssets
      ? db
          .select({
            id: assets.id,
            companyId: assets.companyId,
            objectKey: assets.objectKey,
            contentType: assets.contentType,
            byteSize: assets.byteSize,
            originalFilename: assets.originalFilename,
            createdByAgentId: assets.createdByAgentId,
            createdByUserId: assets.createdByUserId,
          })
          .from(assets)
          .where(
            and(
              eq(assets.companyId, companyId),
              inUuidArray(assets.id, [...allAssetIds]),
            ),
          )
      : Promise.resolve([]),
  ]);

  if (attachmentRows.length === 0 && assetRows.length === 0) return byComment;

  const authorizedIssueIds = options.authorizedIssueIds ?? new Set<string>();
  const issuesToCheck = new Map<string, ReferencedAttachmentOwningIssue>();
  for (const row of attachmentRows) {
    if (authorizedIssueIds.has(row.issueId) || issuesToCheck.has(row.issueId)) continue;
    issuesToCheck.set(row.issueId, {
      id: row.issueId,
      companyId: row.issueCompanyId,
      projectId: row.issueProjectId,
      parentId: row.issueParentId,
      assigneeAgentId: row.issueAssigneeAgentId,
      assigneeUserId: row.issueAssigneeUserId,
      status: row.issueStatus,
      originKind: row.issueOriginKind,
      originId: row.issueOriginId,
      responsibleUserId: row.issueResponsibleUserId,
    });
  }

  const [readableExternalIssueIds, readableAssetIds] = await Promise.all([
    issuesToCheck.size > 0
      ? options.filterReadableIssues([...issuesToCheck.values()])
      : Promise.resolve<ReadonlySet<string>>(new Set()),
    assetRows.length > 0 && options.filterReadableAssets
      ? options.filterReadableAssets(assetRows)
      : Promise.resolve<ReadonlySet<string>>(new Set()),
  ]);

  const allowedIssueIds = new Set<string>(authorizedIssueIds);
  for (const issueId of readableExternalIssueIds) {
    if (issuesToCheck.has(issueId)) allowedIssueIds.add(issueId);
  }

  const attachmentById = new Map<string, IssueCommentReferencedAttachment>();
  for (const row of attachmentRows) {
    if (!allowedIssueIds.has(row.issueId)) continue;
    attachmentById.set(row.id.toLowerCase(), toReferencedAttachment(row));
  }

  const assetById = new Map<string, IssueCommentReferencedAttachment>();
  for (const row of assetRows) {
    if (!readableAssetIds.has(row.id)) continue;
    assetById.set(row.id.toLowerCase(), toReferencedAsset(row));
  }

  if (attachmentById.size === 0 && assetById.size === 0) return byComment;

  for (const [commentId, refs] of refsByCommentId) {
    const resolved: IssueCommentReferencedAttachment[] = [];
    for (const ref of refs) {
      const metadata =
        ref.kind === "attachment"
          ? attachmentById.get(ref.id)
          : assetById.get(ref.id);
      if (metadata) resolved.push(metadata);
    }
    if (resolved.length > 0) {
      byComment.set(commentId, resolved);
    }
  }

  return byComment;
}

export async function withCommentReferencedAttachments<
  Comment extends { id: string; body: string },
>(
  db: Connection,
  companyId: string,
  comments: Comment[],
  options: {
    authorizedIssueIds?: ReadonlySet<string>;
    filterReadableIssues: (
      issues: readonly ReferencedAttachmentOwningIssue[],
    ) => Promise<ReadonlySet<string>>;
    filterReadableAssets?: (
      assets: readonly ReferencedAssetCandidate[],
    ) => Promise<ReadonlySet<string>>;
  },
): Promise<Array<Comment & { referencedAttachments?: IssueCommentReferencedAttachment[] }>> {
  const referenced = await loadReferencedAttachmentsForComments(db, companyId, comments, options);
  if (referenced.size === 0) return comments;
  return comments.map((comment) => {
    const entries = referenced.get(comment.id);
    return entries ? { ...comment, referencedAttachments: entries } : comment;
  });
}
