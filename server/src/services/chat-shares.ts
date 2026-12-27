import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agents,
  assets,
  chatShareItems,
  chatShareRecipients,
  chatShares,
  companyMemberships,
  documents,
  issueAttachments,
  issueComments,
  issueDocuments,
  issueWorkProducts,
  issues,
} from "@paperclipai/db";
import type {
  ChatShare,
  ChatShareItem,
  ChatShareItemSnapshot,
  ChatShareItemType,
  ChatShareRecipientCheck,
  ChatShareRecipientRef,
  CheckChatShareRecipientsInput,
  CreateChatShareInput,
  ReceivedChatShare,
} from "@paperclipai/shared";
import { notFound, unprocessable } from "../errors.js";
import { authorizationService, type AuthorizationActor } from "./authorization.js";
import { instanceSettingsService } from "./instance-settings.js";

const RECEIVED_LIMIT = 100;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type SourceIssue = { id: string; companyId: string; identifier: string | null; title: string };
type ShareRow = typeof chatShares.$inferSelect;

const refKey = (ref: ChatShareRecipientRef) => `${ref.type}:${ref.id}`;

function uniqueRecipients(recipients: ChatShareRecipientRef[]): ChatShareRecipientRef[] {
  const seen = new Map<string, ChatShareRecipientRef>();
  for (const ref of recipients) seen.set(refKey(ref), { type: ref.type, id: ref.id });
  return [...seen.values()];
}

/** The file type a person would say out loud: "CSV", "PDF", "Markdown". */
function fileTypeLabel(name: string | null, contentType: string | null): string | null {
  const extension = name ? /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() : undefined;
  if (extension === "md") return "Markdown";
  if (extension) return extension.toUpperCase();
  return contentType;
}

function workProductLabel(type: string): string {
  const words = type.replace(/[_-]+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : "Work product";
}

const emptySnapshot = (): ChatShareItemSnapshot => ({
  authorType: null,
  authorUserId: null,
  authorAgentId: null,
  body: null,
  title: null,
  detail: null,
  createdAt: null,
  attachments: [],
});

export function chatShareService(db: Db) {
  const settings = instanceSettingsService(db);
  const access = authorizationService(db);

  async function assertEnabled() {
    const experimental = await settings.getExperimental();
    if (experimental.enableChatSharing !== true) throw notFound("Chat sharing is not enabled");
  }

  async function canRead(actor: AuthorizationActor, issue: SourceIssue): Promise<boolean> {
    const decision = await access.decide({
      actor,
      action: "issue:read",
      resource: { type: "issue", companyId: issue.companyId, issueId: issue.id },
    });
    return decision.allowed;
  }

  /** The source task, or the same 404 whether it is missing, in another company or not readable. */
  async function readableIssue(companyId: string, issueId: string, actor: AuthorizationActor): Promise<SourceIssue> {
    const [issue] = await db
      .select({ id: issues.id, companyId: issues.companyId, identifier: issues.identifier, title: issues.title })
      .from(issues)
      .where(and(eq(issues.id, issueId), eq(issues.companyId, companyId)));
    if (!issue || !(await canRead(actor, issue))) throw notFound("Issue not found");
    return issue;
  }

  /**
   * Recipients who cannot be sent this task's messages: people who are not
   * active members, agents outside the company, and anyone who cannot open the
   * task. Instance-admin reach does not count, so an admin is treated as the
   * ordinary member they are in this company.
   */
  async function blockedRecipients(issue: SourceIssue, recipients: ChatShareRecipientRef[]): Promise<ChatShareRecipientRef[]> {
    const userIds = recipients.filter((ref) => ref.type === "user").map((ref) => ref.id);
    const agentIds = recipients.filter((ref) => ref.type === "agent" && UUID_RE.test(ref.id)).map((ref) => ref.id);
    const [memberRows, agentRows] = await Promise.all([
      userIds.length
        ? db
            .select({ id: companyMemberships.principalId, role: companyMemberships.membershipRole })
            .from(companyMemberships)
            .where(
              and(
                eq(companyMemberships.companyId, issue.companyId),
                eq(companyMemberships.principalType, "user"),
                eq(companyMemberships.status, "active"),
                inArray(companyMemberships.principalId, userIds),
              ),
            )
        : [],
      agentIds.length
        ? db
            .select({ id: agents.id })
            .from(agents)
            .where(and(eq(agents.companyId, issue.companyId), inArray(agents.id, agentIds)))
        : [],
    ]);
    const members = new Map(memberRows.map((row) => [row.id, row.role]));
    const companyAgents = new Set(agentRows.map((row) => row.id));
    const verdicts = await Promise.all(
      recipients.map(async (ref) => {
        if (ref.type === "user") {
          if (!members.has(ref.id)) return false;
          return canRead(
            {
              type: "board",
              userId: ref.id,
              source: "session",
              ignoreInstanceAdmin: true,
              companyIds: [issue.companyId],
              memberships: [{ companyId: issue.companyId, membershipRole: members.get(ref.id), status: "active" }],
            },
            issue,
          );
        }
        if (!companyAgents.has(ref.id)) return false;
        return canRead({ type: "agent", agentId: ref.id, companyId: issue.companyId, source: "agent_key" }, issue);
      }),
    );
    return recipients.filter((_, index) => !verdicts[index]);
  }

  async function snapshotItems(
    issue: SourceIssue,
    refs: CreateChatShareInput["items"],
  ): Promise<Array<{ type: ChatShareItemType; sourceId: string; snapshot: ChatShareItemSnapshot }>> {
    const idsOf = (type: ChatShareItemType) => [...new Set(refs.filter((ref) => ref.type === type).map((ref) => ref.id))];
    const commentIds = idsOf("comment");
    const documentIds = idsOf("document");
    const workProductIds = idsOf("work_product");
    const attachmentIds = idsOf("attachment");

    const [commentRows, commentFileRows, documentRows, workProductRows, attachmentRows] = await Promise.all([
      commentIds.length
        ? db
            .select({
              id: issueComments.id,
              body: issueComments.body,
              authorAgentId: issueComments.authorAgentId,
              authorUserId: issueComments.authorUserId,
              createdAt: issueComments.createdAt,
            })
            .from(issueComments)
            .where(and(eq(issueComments.companyId, issue.companyId), eq(issueComments.issueId, issue.id), inArray(issueComments.id, commentIds), isNull(issueComments.deletedAt)))
        : [],
      commentIds.length
        ? db
            .select({
              commentId: issueAttachments.issueCommentId,
              name: assets.originalFilename,
              contentType: assets.contentType,
            })
            .from(issueAttachments)
            .innerJoin(assets, eq(assets.id, issueAttachments.assetId))
            .where(and(eq(issueAttachments.companyId, issue.companyId), eq(issueAttachments.issueId, issue.id), inArray(issueAttachments.issueCommentId, commentIds)))
            .orderBy(asc(issueAttachments.createdAt))
        : [],
      documentIds.length
        ? db
            .select({ id: documents.id, key: issueDocuments.key, title: documents.title, createdAt: issueDocuments.createdAt })
            .from(issueDocuments)
            .innerJoin(documents, eq(documents.id, issueDocuments.documentId))
            .where(and(eq(issueDocuments.companyId, issue.companyId), eq(issueDocuments.issueId, issue.id), inArray(issueDocuments.documentId, documentIds)))
        : [],
      workProductIds.length
        ? db
            .select({
              id: issueWorkProducts.id,
              title: issueWorkProducts.title,
              type: issueWorkProducts.type,
              createdAt: issueWorkProducts.createdAt,
            })
            .from(issueWorkProducts)
            .where(and(eq(issueWorkProducts.companyId, issue.companyId), eq(issueWorkProducts.issueId, issue.id), inArray(issueWorkProducts.id, workProductIds)))
        : [],
      attachmentIds.length
        ? db
            .select({
              id: issueAttachments.id,
              name: assets.originalFilename,
              contentType: assets.contentType,
              createdAt: issueAttachments.createdAt,
            })
            .from(issueAttachments)
            .innerJoin(assets, eq(assets.id, issueAttachments.assetId))
            .where(and(eq(issueAttachments.companyId, issue.companyId), eq(issueAttachments.issueId, issue.id), inArray(issueAttachments.id, attachmentIds)))
        : [],
    ]);

    const snapshots = new Map<string, ChatShareItemSnapshot>();
    for (const row of commentRows) {
      snapshots.set(`comment:${row.id}`, {
        ...emptySnapshot(),
        authorType: row.authorAgentId ? "agent" : row.authorUserId ? "user" : null,
        authorUserId: row.authorAgentId ? null : row.authorUserId,
        authorAgentId: row.authorAgentId,
        body: row.body,
        createdAt: row.createdAt.toISOString(),
        attachments: commentFileRows
          .filter((file) => file.commentId === row.id)
          .map((file) => ({ name: file.name ?? "Attachment", contentType: file.contentType })),
      });
    }
    for (const row of documentRows) {
      snapshots.set(`document:${row.id}`, {
        ...emptySnapshot(),
        title: row.title?.trim() || `${row.key}.md`,
        detail: "Markdown",
        createdAt: row.createdAt.toISOString(),
      });
    }
    for (const row of workProductRows) {
      snapshots.set(`work_product:${row.id}`, {
        ...emptySnapshot(),
        title: row.title,
        detail: workProductLabel(row.type),
        createdAt: row.createdAt.toISOString(),
      });
    }
    for (const row of attachmentRows) {
      snapshots.set(`attachment:${row.id}`, {
        ...emptySnapshot(),
        title: row.name ?? "Attachment",
        detail: fileTypeLabel(row.name, row.contentType),
        createdAt: row.createdAt.toISOString(),
      });
    }

    const seen = new Set<string>();
    const items: Array<{ type: ChatShareItemType; sourceId: string; snapshot: ChatShareItemSnapshot }> = [];
    for (const ref of refs) {
      const key = `${ref.type}:${ref.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const snapshot = snapshots.get(key);
      if (!snapshot) throw unprocessable("Some selected items are no longer in this task");
      items.push({ type: ref.type, sourceId: ref.id, snapshot });
    }
    return items;
  }

  async function hydrate(rows: ShareRow[]): Promise<ChatShare[]> {
    if (!rows.length) return [];
    const shareIds = rows.map((row) => row.id);
    const issueIds = [...new Set(rows.map((row) => row.issueId))];
    const [itemRows, recipientRows, issueRows] = await Promise.all([
      db.select().from(chatShareItems).where(inArray(chatShareItems.shareId, shareIds)).orderBy(asc(chatShareItems.position)),
      db
        .select()
        .from(chatShareRecipients)
        .where(inArray(chatShareRecipients.shareId, shareIds))
        .orderBy(asc(chatShareRecipients.createdAt)),
      db.select({ id: issues.id, identifier: issues.identifier, title: issues.title }).from(issues).where(inArray(issues.id, issueIds)),
    ]);
    const issueById = new Map(issueRows.map((row) => [row.id, row]));
    return rows.map((row) => ({
      id: row.id,
      companyId: row.companyId,
      issueId: row.issueId,
      issueIdentifier: issueById.get(row.issueId)?.identifier ?? null,
      issueTitle: issueById.get(row.issueId)?.title ?? "",
      note: row.note,
      createdByUserId: row.createdByUserId,
      createdAt: row.createdAt.toISOString(),
      items: itemRows
        .filter((item) => item.shareId === row.id)
        .map(
          (item): ChatShareItem => ({
            id: item.id,
            type: item.itemType,
            sourceId: item.sourceId,
            position: item.position,
            snapshot: item.snapshot,
          }),
        ),
      recipients: recipientRows
        .filter((recipient) => recipient.shareId === row.id)
        .map((recipient) => ({
          type: recipient.subjectType,
          id: recipient.subjectId,
          readAt: recipient.readAt?.toISOString() ?? null,
        })),
    }));
  }

  /** Shares whose source task the actor can still open; losing task access hides the share. */
  async function keepReadable<T extends { companyId: string; issueId: string }>(rows: T[], actor: AuthorizationActor): Promise<T[]> {
    const issueIds = [...new Set(rows.map((row) => row.issueId))];
    const verdicts = await Promise.all(
      issueIds.map((issueId) => canRead(actor, { id: issueId, companyId: rows[0]!.companyId, identifier: null, title: "" })),
    );
    const readable = new Set(issueIds.filter((_, index) => verdicts[index]));
    return rows.filter((row) => readable.has(row.issueId));
  }

  return {
    assertEnabled,

    async checkRecipients(
      companyId: string,
      actor: AuthorizationActor,
      input: CheckChatShareRecipientsInput,
    ): Promise<ChatShareRecipientCheck> {
      await assertEnabled();
      const issue = await readableIssue(companyId, input.issueId, actor);
      return { blocked: await blockedRecipients(issue, uniqueRecipients(input.recipients)) };
    },

    async create(companyId: string, actor: AuthorizationActor, userId: string, input: CreateChatShareInput): Promise<ChatShare> {
      await assertEnabled();
      const issue = await readableIssue(companyId, input.issueId, actor);
      const recipients = uniqueRecipients(input.recipients);
      if (recipients.some((ref) => ref.type === "agent")) {
        throw unprocessable("Sharing with agents is not available yet");
      }
      const blocked = await blockedRecipients(issue, recipients);
      if (blocked.length) {
        throw unprocessable("Some recipients cannot open this task", { code: "chat_share_recipients_blocked", blocked });
      }
      const items = await snapshotItems(issue, input.items);
      const note = input.note?.trim() || null;
      const share = await db.transaction(async (tx) => {
        const [row] = await tx
          .insert(chatShares)
          .values({ companyId, issueId: issue.id, note, createdByUserId: userId })
          .returning();
        await tx.insert(chatShareItems).values(
          items.map((item, position) => ({
            companyId,
            shareId: row!.id,
            position,
            itemType: item.type,
            sourceId: item.sourceId,
            snapshot: item.snapshot,
          })),
        );
        await tx
          .insert(chatShareRecipients)
          .values(recipients.map((ref) => ({ companyId, shareId: row!.id, subjectType: ref.type, subjectId: ref.id })));
        return row!;
      });
      return (await hydrate([share]))[0]!;
    },

    async listReceived(companyId: string, actor: AuthorizationActor, userId: string): Promise<ReceivedChatShare[]> {
      await assertEnabled();
      const rows = await db
        .select({ share: chatShares, readAt: chatShareRecipients.readAt })
        .from(chatShareRecipients)
        .innerJoin(chatShares, eq(chatShares.id, chatShareRecipients.shareId))
        .where(
          and(
            eq(chatShareRecipients.companyId, companyId),
            eq(chatShareRecipients.subjectType, "user"),
            eq(chatShareRecipients.subjectId, userId),
          ),
        )
        .orderBy(desc(chatShareRecipients.createdAt))
        .limit(RECEIVED_LIMIT);
      const visible = await keepReadable(
        rows.map((row) => ({ ...row.share, readAt: row.readAt })),
        actor,
      );
      const shares = await hydrate(visible);
      return shares.map((share, index) => ({ ...share, readAt: visible[index]!.readAt?.toISOString() ?? null }));
    },

    /** A share for its sender or one of its recipients; the same 404 for everyone else. */
    async get(companyId: string, shareId: string, actor: AuthorizationActor, userId: string): Promise<ReceivedChatShare> {
      await assertEnabled();
      const [row] = await db
        .select()
        .from(chatShares)
        .where(and(eq(chatShares.id, shareId), eq(chatShares.companyId, companyId)));
      if (!row) throw notFound("Share not found");
      const [share] = await hydrate(await keepReadable([row], actor));
      const mine = share?.recipients.find((recipient) => recipient.type === "user" && recipient.id === userId);
      if (!share || (share.createdByUserId !== userId && !mine)) throw notFound("Share not found");
      return { ...share, readAt: mine?.readAt ?? null };
    },

    async markRead(companyId: string, shareId: string, userId: string): Promise<{ readAt: string }> {
      await assertEnabled();
      const [row] = await db
        .update(chatShareRecipients)
        .set({ readAt: sql`coalesce(${chatShareRecipients.readAt}, now())` })
        .where(
          and(
            eq(chatShareRecipients.companyId, companyId),
            eq(chatShareRecipients.shareId, shareId),
            eq(chatShareRecipients.subjectType, "user"),
            eq(chatShareRecipients.subjectId, userId),
          ),
        )
        .returning({ readAt: chatShareRecipients.readAt });
      if (!row?.readAt) throw notFound("Share not found");
      return { readAt: row.readAt.toISOString() };
    },
  };
}
