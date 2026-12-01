import type { Db } from "@paperclipai/db";
import {
  agents,
  authUsers,
  issueComments,
  issueLabels,
  issueWorkProducts,
  issues,
  labels,
  linearCommentSyncs,
  linearIssueSyncs,
} from "@paperclipai/db";
import { LINEAR_BRIDGE_ORIGIN_KIND, type IssueStatus } from "@paperclipai/shared";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { issueService } from "../issues.js";
import type { BridgeLink, BridgeStore, BridgeTask, BridgeTaskComment, IssueSyncState, SyncBase } from "./engine.js";

/**
 * The Paperclip side of the bridge for one linked project. Tasks are created,
 * changed and commented on through the normal issue service, so the usual
 * rules (identifiers, validation, activity) apply. Nothing here deletes.
 */
export function linearBridgeStore(db: Db, link: BridgeLink & { linkedByUserId: string | null }): BridgeStore {
  const svc = issueService(db);

  const taskColumns = {
    id: issues.id,
    identifier: issues.identifier,
    title: issues.title,
    description: issues.description,
    status: issues.status,
    priority: issues.priority,
    parentId: issues.parentId,
    originKind: issues.originKind,
    assigneeAgentId: issues.assigneeAgentId,
    assigneeUserId: issues.assigneeUserId,
    createdAt: issues.createdAt,
  };
  type TaskRow = { [K in keyof typeof taskColumns]: (typeof issues.$inferSelect)[K] };

  async function withRefs(rows: TaskRow[]): Promise<BridgeTask[]> {
    if (!rows.length) return [];
    const links = await db
      .select({ issueId: issueWorkProducts.issueId, url: issueWorkProducts.url, title: issueWorkProducts.title })
      .from(issueWorkProducts)
      .where(and(eq(issueWorkProducts.companyId, link.companyId), inArray(issueWorkProducts.issueId, rows.map((r) => r.id))));
    const refs = new Map<string, string[]>();
    for (const l of links) {
      const list = refs.get(l.issueId) ?? [];
      list.push(l.url ?? "", l.title);
      refs.set(l.issueId, list);
    }
    return rows.map((r) => ({
      id: r.id,
      identifier: r.identifier,
      title: r.title,
      description: r.description,
      status: r.status as IssueStatus,
      priority: r.priority,
      parentId: r.parentId,
      originKind: r.originKind,
      hasAssignee: Boolean(r.assigneeAgentId || r.assigneeUserId),
      createdAt: r.createdAt,
      refsText: (refs.get(r.id) ?? []).join("\n"),
    }));
  }

  function toState(row: typeof linearIssueSyncs.$inferSelect): IssueSyncState {
    return {
      issueId: row.issueId,
      linearIssueId: row.linearIssueId,
      linearIdentifier: row.linearIdentifier,
      linearUrl: row.linearUrl,
      base: row.base as unknown as SyncBase,
      commentBaselineAt: row.commentBaselineAt,
    };
  }

  return {
    async listProjectTasks() {
      const rows = await db
        .select(taskColumns)
        .from(issues)
        .where(and(
          eq(issues.companyId, link.companyId),
          eq(issues.projectId, link.projectId),
          eq(issues.scope, "board"),
          isNull(issues.hiddenAt),
        ));
      return withRefs(rows);
    },

    async getTask(issueId) {
      const rows = await db
        .select(taskColumns)
        .from(issues)
        .where(and(eq(issues.companyId, link.companyId), eq(issues.id, issueId)));
      return (await withRefs(rows))[0] ?? null;
    },

    async listIssueSyncs() {
      const rows = await db
        .select()
        .from(linearIssueSyncs)
        .where(and(eq(linearIssueSyncs.companyId, link.companyId), eq(linearIssueSyncs.projectId, link.projectId)));
      return rows.map(toState);
    },

    async saveIssueSync(state) {
      const now = new Date();
      await db
        .insert(linearIssueSyncs)
        .values({
          companyId: link.companyId,
          projectId: link.projectId,
          issueId: state.issueId,
          linearIssueId: state.linearIssueId,
          linearIdentifier: state.linearIdentifier,
          linearUrl: state.linearUrl,
          base: state.base as unknown as Record<string, unknown>,
          commentBaselineAt: state.commentBaselineAt,
          lastSyncedAt: now,
          lastError: null,
        })
        .onConflictDoUpdate({
          target: linearIssueSyncs.issueId,
          set: {
            linearIssueId: state.linearIssueId,
            linearIdentifier: state.linearIdentifier,
            linearUrl: state.linearUrl,
            base: state.base as unknown as Record<string, unknown>,
            commentBaselineAt: state.commentBaselineAt,
            lastSyncedAt: now,
            lastError: null,
            updatedAt: now,
          },
        });
    },

    async createTask(input) {
      const created = await svc.create(link.companyId, {
        projectId: link.projectId,
        title: input.title,
        description: input.description,
        status: input.status,
        priority: input.priority,
        scope: "board",
        createdByUserId: link.linkedByUserId,
        originKind: LINEAR_BRIDGE_ORIGIN_KIND,
        originId: input.linearIssueId,
        idempotencyKey: `linear-bridge:${link.projectId}:${input.linearIssueId}`,
      });
      return {
        id: created.id,
        identifier: created.identifier ?? null,
        title: created.title,
        description: created.description ?? null,
        status: created.status as IssueStatus,
        priority: created.priority,
        parentId: created.parentId ?? null,
        originKind: created.originKind,
        hasAssignee: Boolean(created.assigneeAgentId || created.assigneeUserId),
        createdAt: created.createdAt,
        refsText: "",
      };
    },

    async updateTask(issueId, patch) {
      await svc.update(issueId, { ...patch, companyGuard: link.companyId });
    },

    async addLabelsByName(issueId, names) {
      const wanted = [...new Set(names.map((n) => n.trim().toLowerCase()).filter(Boolean))];
      if (!wanted.length) return;
      const found = await db
        .select({ id: labels.id })
        .from(labels)
        .where(and(eq(labels.companyId, link.companyId), inArray(sql<string>`lower(${labels.name})`, wanted)));
      if (!found.length) return;
      await db
        .insert(issueLabels)
        .values(found.map((l) => ({ issueId, labelId: l.id, companyId: link.companyId })))
        .onConflictDoNothing();
    },

    async addSystemComment(issueId, body) {
      const comment = await svc.addComment(issueId, body, {}, { authorType: "system" });
      return { id: comment.id };
    },

    async listTaskComments(issueId) {
      const rows = await db
        .select({
          id: issueComments.id,
          body: issueComments.body,
          authorType: issueComments.authorType,
          authorAgentId: issueComments.authorAgentId,
          authorUserId: issueComments.authorUserId,
          agentName: agents.name,
          userName: authUsers.name,
          createdAt: issueComments.createdAt,
        })
        .from(issueComments)
        .leftJoin(agents, eq(agents.id, issueComments.authorAgentId))
        .leftJoin(authUsers, eq(authUsers.id, issueComments.authorUserId))
        .where(and(
          eq(issueComments.companyId, link.companyId),
          eq(issueComments.issueId, issueId),
          isNull(issueComments.deletedAt),
        ));
      return rows.map((r): BridgeTaskComment => ({
        id: r.id,
        body: r.body,
        authorType: r.authorType ?? (r.authorAgentId ? "agent" : r.authorUserId ? "user" : null),
        authorName: r.agentName ?? r.userName ?? null,
        createdAt: r.createdAt,
      }));
    },

    async listCommentSyncs(issueId) {
      return db
        .select({ linearCommentId: linearCommentSyncs.linearCommentId, paperclipCommentId: linearCommentSyncs.paperclipCommentId })
        .from(linearCommentSyncs)
        .where(and(eq(linearCommentSyncs.companyId, link.companyId), eq(linearCommentSyncs.issueId, issueId)));
    },

    async saveCommentSync(row) {
      await db
        .insert(linearCommentSyncs)
        .values({ companyId: link.companyId, ...row })
        .onConflictDoNothing();
    },
  };
}
