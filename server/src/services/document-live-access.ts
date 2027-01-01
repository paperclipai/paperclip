import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  authUsers,
  companyMemberships,
  documentRevisions,
  documents,
  issueDocuments,
  issues,
  records,
} from "@paperclipai/db";
import type { DocumentLiveRevision } from "@paperclipai/shared/document-live";
import { authorizationService, readInstanceAdmin, type AuthorizationActor } from "./authorization.js";
import { reconstructDocumentRevisionBodiesInTx } from "./document-revision-delta.js";
import { readCachedActiveMembership } from "./membership-read-cache.js";
import { assertDatabasePermission, resolveRecordServiceActorFromAuthorizationActor } from "./records/common.js";
import { findRecordWithDatabaseByIdOrThrow } from "./records/records-crud.js";

export type DocumentLiveOwner =
  | { kind: "issue"; id: string; issue: typeof issues.$inferSelect }
  | { kind: "record"; id: string };

export interface DocumentLiveAccess {
  owner: { kind: DocumentLiveOwner["kind"]; id: string };
  canWrite: boolean;
}

export function documentLiveAccessService(db: Db) {
  const access = authorizationService(db);

  async function readOwner(companyId: string, documentId: string): Promise<DocumentLiveOwner | null> {
    const [[linkedIssue], [linkedRecord]] = await Promise.all([
      db
        .select({ issue: issues })
        .from(issueDocuments)
        .innerJoin(issues, eq(issues.id, issueDocuments.issueId))
        .where(and(eq(issueDocuments.companyId, companyId), eq(issueDocuments.documentId, documentId)))
        .limit(1),
      db
        .select({ id: records.id })
        .from(records)
        .where(and(eq(records.companyId, companyId), eq(records.documentId, documentId)))
        .limit(1),
    ]);
    if (linkedIssue) return { kind: "issue", id: linkedIssue.issue.id, issue: linkedIssue.issue };
    return linkedRecord ? { kind: "record", id: linkedRecord.id } : null;
  }

  async function mayWriteInCompany(companyId: string, actor: AuthorizationActor): Promise<boolean> {
    if (actor.source === "local_implicit") return true;
    const userId = actor.userId;
    if (!userId) return false;
    const membership = await readCachedActiveMembership(
      db,
      { companyId, principalType: "user", principalId: userId },
      () => db
        .select()
        .from(companyMemberships)
        .where(and(
          eq(companyMemberships.companyId, companyId),
          eq(companyMemberships.principalType, "user"),
          eq(companyMemberships.principalId, userId),
          eq(companyMemberships.status, "active"),
        ))
        .limit(1)
        .then((rows) => rows[0] ?? null),
    );
    if (membership && membership.membershipRole !== "viewer") return true;
    return actor.source !== "cloud_tenant" && await readInstanceAdmin(db, userId);
  }

  async function readAccess(companyId: string, documentId: string, actor: AuthorizationActor): Promise<DocumentLiveAccess | null> {
    if (actor.type !== "board") return null;
    const owner = await readOwner(companyId, documentId);
    if (!owner) return null;
    if (owner.kind === "issue") {
      const { issue } = owner;
      const [decision, canWrite] = await Promise.all([
        access.decide({
          actor,
          action: "issue:read",
          resource: {
            type: "issue",
            companyId,
            issueId: issue.id,
            projectId: issue.projectId,
            parentIssueId: issue.parentId,
            assigneeAgentId: issue.assigneeAgentId,
            assigneeUserId: issue.assigneeUserId,
            originKind: issue.originKind,
            originId: issue.originId,
            responsibleUserId: issue.responsibleUserId,
            status: issue.status,
          },
          scope: {
            issueId: issue.id,
            projectId: issue.projectId,
            parentIssueId: issue.parentId,
            assigneeAgentId: issue.assigneeAgentId,
            assigneeUserId: issue.assigneeUserId,
          },
        }),
        mayWriteInCompany(companyId, actor),
      ]);
      return decision.allowed ? { owner: { kind: "issue", id: issue.id }, canWrite } : null;
    }
    const [scope, recordActor, mayWrite] = await Promise.all([
      access.decide({ actor, action: "company_scope:read", resource: { type: "company", companyId } }),
      resolveRecordServiceActorFromAuthorizationActor(db, actor, companyId),
      mayWriteInCompany(companyId, actor),
    ]);
    if (!scope.allowed) return null;
    try {
      const { databaseRow } = await findRecordWithDatabaseByIdOrThrow(db, companyId, owner.id);
      const permissions = await assertDatabasePermission(db, databaseRow, recordActor, "read");
      return { owner: { kind: "record", id: owner.id }, canWrite: mayWrite && permissions.update };
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (status === 403 || status === 404) return null;
      throw error;
    }
  }

  async function readRevision(companyId: string, documentId: string, revisionId: string): Promise<DocumentLiveRevision | null> {
    const [row] = await db
      .select({
        id: documentRevisions.id,
        revisionNumber: documentRevisions.revisionNumber,
        body: documentRevisions.body,
        storageMode: documentRevisions.storageMode,
        baseRevisionNumber: documentRevisions.baseRevisionNumber,
      })
      .from(documentRevisions)
      .where(and(
        eq(documentRevisions.companyId, companyId),
        eq(documentRevisions.documentId, documentId),
        eq(documentRevisions.id, revisionId),
      ))
      .limit(1);
    if (!row) return null;
    const body = (await reconstructDocumentRevisionBodiesInTx(db, documentId, [row])).get(row.id);
    return body === undefined ? null : { id: row.id, number: row.revisionNumber, body };
  }

  async function readHead(companyId: string, documentId: string): Promise<{ revisionNumber: number; revisionId: string | null; isLocked: boolean } | null> {
    const [row] = await db
      .select({ revisionNumber: documents.latestRevisionNumber, revisionId: documents.latestRevisionId, lockedAt: documents.lockedAt })
      .from(documents)
      .where(and(eq(documents.companyId, companyId), eq(documents.id, documentId)))
      .limit(1);
    return row ? { revisionNumber: row.revisionNumber, revisionId: row.revisionId, isLocked: row.lockedAt !== null } : null;
  }

  async function readPerson(userId: string): Promise<{ name: string; imageUrl: string | null }> {
    const [row] = await db
      .select({ name: authUsers.name, image: authUsers.image })
      .from(authUsers)
      .where(eq(authUsers.id, userId))
      .limit(1);
    return { name: row?.name.trim() || "Someone", imageUrl: row?.image ?? null };
  }

  return { readAccess, readRevision, readHead, readPerson };
}
