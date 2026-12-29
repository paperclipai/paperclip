import { and, eq } from "drizzle-orm";
import { assets, issueAttachments, issues, type Db } from "@paperclipai/db";
import type { IssueCommentReferencedAttachment } from "@paperclipai/shared";
import { inUuidArray } from "../database-id-filter.js";

type Connection = Pick<Db, "select">;

const ATTACHMENT_CONTENT_UUID_RE =
  /\/api\/attachments\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/content(?=$|[?#)\s"'`>])/gi;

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

/**
 * Batch-resolve metadata for `/api/attachments/<id>/content` URLs referenced in
 * comments (including attachments owned by handed-off or linked tasks).
 *
 * Performs zero database queries when no comment references an attachment URL.
 * Enforces company scoping and checks readability of all unique external owning
 * issues outside `authorizedIssueIds` in a single batched `filterReadableIssues`
 * call, omitting any attachment the actor cannot read.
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
  },
): Promise<Map<string, IssueCommentReferencedAttachment[]>> {
  const idsByCommentId = new Map<string, string[]>();
  const allAttachmentIds = new Set<string>();

  for (const comment of comments) {
    const ids = extractReferencedAttachmentIds(comment.body);
    if (ids.length === 0) continue;
    idsByCommentId.set(comment.id, ids);
    for (const id of ids) allAttachmentIds.add(id);
  }

  const byComment = new Map<string, IssueCommentReferencedAttachment[]>();
  if (allAttachmentIds.size === 0) return byComment;

  const rows = await db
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
    );

  if (rows.length === 0) return byComment;

  const authorizedIssueIds = options.authorizedIssueIds ?? new Set<string>();
  const issuesToCheck = new Map<string, ReferencedAttachmentOwningIssue>();
  for (const row of rows) {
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

  const allowedIssueIds = new Set<string>(authorizedIssueIds);
  if (issuesToCheck.size > 0) {
    const readableIds = await options.filterReadableIssues([...issuesToCheck.values()]);
    for (const issueId of readableIds) {
      if (issuesToCheck.has(issueId)) allowedIssueIds.add(issueId);
    }
  }

  const attachmentById = new Map<string, IssueCommentReferencedAttachment>();
  for (const row of rows) {
    if (!allowedIssueIds.has(row.issueId)) continue;
    attachmentById.set(row.id.toLowerCase(), toReferencedAttachment(row));
  }

  if (attachmentById.size === 0) return byComment;

  for (const [commentId, ids] of idsByCommentId) {
    const resolved: IssueCommentReferencedAttachment[] = [];
    for (const id of ids) {
      const metadata = attachmentById.get(id);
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
  },
): Promise<Array<Comment & { referencedAttachments?: IssueCommentReferencedAttachment[] }>> {
  const referenced = await loadReferencedAttachmentsForComments(db, companyId, comments, options);
  if (referenced.size === 0) return comments;
  return comments.map((comment) => {
    const entries = referenced.get(comment.id);
    return entries ? { ...comment, referencedAttachments: entries } : comment;
  });
}
