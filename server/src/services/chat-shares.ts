import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lt, sql, type SQLWrapper } from "drizzle-orm";
import { inUuidArray } from "../database-id-filter.js";
import type { Db } from "@paperclipai/db";
import { createRunSecretRedactionRegistry } from "./run-secret-redaction.js";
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
  ChatShareBlockedRecipient,
  ChatShareItem,
  ChatShareItemSnapshot,
  ChatShareItemType,
  ChatShareRecipientCheck,
  ChatShareRecipientRef,
  CheckChatShareRecipientsInput,
  CreateChatShareInput,
  ListReceivedChatSharesQuery,
  ReceivedChatShare,
  ReceivedChatSharesPage,
  SentChatSharesPage,
} from "@paperclipai/shared";
import { CHAT_SHARE_RECEIVED_PAGE_SIZE } from "@paperclipai/shared";
import { notFound, unprocessable } from "../errors.js";
import { authorizationService, canActorReadIssuePrivacy, type AuthorizationActor, type IssuePrivacyRow } from "./authorization.js";
import { redactCurrentUserText } from "../log-redaction.js";
import { instanceSettingsService } from "./instance-settings.js";
import { postShareToDirectChats } from "./direct-chat-writes.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type SourceIssue = IssuePrivacyRow & { identifier: string | null; title: string };
type ShareRow = typeof chatShares.$inferSelect;

/** Not one of `ids`, bound as one array parameter however many there are. */
type DbTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

const notInUuidArray = (column: SQLWrapper, ids: readonly string[]) => sql`${column} <> all(${sql.param([...ids])}::uuid[])`;

/** The millisecond a stored time falls in, as a half-open range. */
const millisecondOf = (value: Date): [Date, Date] => [new Date(value.getTime()), new Date(value.getTime() + 1)];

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

  const runRedactions = createRunSecretRedactionRegistry(db);

  /** The person who sent a share, so a read or unread change can reach their open pages. */
  async function senderOf(companyId: string, shareId: string): Promise<string | null> {
    const [row] = await db
      .select({ createdByUserId: chatShares.createdByUserId })
      .from(chatShares)
      .where(and(eq(chatShares.id, shareId), eq(chatShares.companyId, companyId)));
    return row?.createdByUserId ?? null;
  }

  async function assertEnabled() {
    const experimental = await settings.getExperimental();
    if (experimental.enableChatSharing !== true) throw notFound("Chat sharing is not enabled");
  }

  /** One batched read decision per task for one actor. */
  async function readableIssueIds(actor: AuthorizationActor, companyId: string, issueIds: string[]): Promise<Set<string>> {
    if (!issueIds.length) return new Set();
    const decisions = await access.decideReads(
      actor,
      issueIds.map((issueId) => ({ type: "issue" as const, companyId, issueId })),
    );
    return new Set(issueIds.filter((_, index) => decisions[index]?.allowed));
  }

  async function redactionOptions() {
    return { enabled: (await settings.getGeneral()).censorUsernameInLogs };
  }

  /** The source task, or the same 404 whether it is missing, in another company or not readable. */
  async function readableIssue(companyId: string, issueId: string, actor: AuthorizationActor): Promise<SourceIssue> {
    const [issue] = await db
      .select({
        id: issues.id,
        companyId: issues.companyId,
        identifier: issues.identifier,
        title: issues.title,
        visibility: issues.visibility,
        privacyRootIssueId: issues.privacyRootIssueId,
        responsibleUserId: issues.responsibleUserId,
        createdByUserId: issues.createdByUserId,
        assigneeUserId: issues.assigneeUserId,
        assigneeAgentId: issues.assigneeAgentId,
        projectId: issues.projectId,
      })
      .from(issues)
      .where(and(eq(issues.id, issueId), eq(issues.companyId, companyId)));
    if (!issue || !(await readableIssueIds(actor, companyId, [issue.id])).has(issue.id)) throw notFound("Issue not found");
    return issue;
  }

  /**
   * Recipients who cannot be sent this task's messages: people who are not
   * active members, agents outside the company, and anyone who cannot open the
   * task. Instance-admin reach does not count, so an admin is treated as the
   * ordinary member they are in this company.
   */
  async function blockedRecipients(issue: SourceIssue, recipients: ChatShareRecipientRef[]): Promise<ChatShareBlockedRecipient[]> {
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
    const known = recipients.filter((ref) => (ref.type === "user" ? members.has(ref.id) : companyAgents.has(ref.id)));
    const actors = known.map(
      (ref): AuthorizationActor =>
        ref.type === "user"
          ? {
              type: "board",
              userId: ref.id,
              source: "session",
              ignoreInstanceAdmin: true,
              companyIds: [issue.companyId],
              memberships: [{ companyId: issue.companyId, membershipRole: members.get(ref.id), status: "active" }],
            }
          : { type: "agent", agentId: ref.id, companyId: issue.companyId, source: "agent_key" },
    );
    const resource = { type: "issue" as const, companyId: issue.companyId, issueId: issue.id };
    const [decisions, companyVisible] = await Promise.all([
      actors.length ? access.decideReadsForActors(actors, [resource]) : [],
      // An agent chat is visible to the company, so only a task that anyone in
      // the company may read can be quoted into one.
      agentIds.length ? canActorReadIssuePrivacy(db, { type: "none" }, issue) : true,
    ]);
    const allowed = new Set(known.filter((_, index) => decisions[index]?.[0]?.allowed).map(refKey));
    return recipients.flatMap((ref): ChatShareBlockedRecipient[] => {
      if (!allowed.has(refKey(ref))) return [{ ...ref, reason: "no_access" }];
      if (ref.type === "agent" && !companyVisible) return [{ ...ref, reason: "restricted_source" }];
      return [];
    });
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
              // A reply can name its agent in either field; the chat shows the first that is set.
              authorAgentId: sql<string | null>`coalesce(${issueComments.authorAgentId}, ${issueComments.derivedAuthorAgentId})`,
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

    const redaction = await redactionOptions();
    const snapshots = new Map<string, ChatShareItemSnapshot>();
    for (const row of commentRows) {
      snapshots.set(`comment:${row.id}`, {
        ...emptySnapshot(),
        authorType: row.authorAgentId ? "agent" : row.authorUserId ? "user" : null,
        authorUserId: row.authorAgentId ? null : row.authorUserId,
        authorAgentId: row.authorAgentId,
        body: redactCurrentUserText(row.body, redaction),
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
    // The task's chat masks the secrets registered for the task; so does what
    // is shared from it. Read after the items, so a secret registered before
    // a comment was written is always seen.
    const maskSecrets = await runRedactions.prepareRedactorForIssues(issue.companyId, [issue.id]);
    return items.map((item) => ({ ...item, snapshot: maskSecrets(issue.id, item.snapshot) }));
  }

  async function hydrate(rows: ShareRow[]): Promise<ChatShare[]> {
    if (!rows.length) return [];
    const shareIds = rows.map((row) => row.id);
    const issueIds = [...new Set(rows.map((row) => row.issueId))];
    const [itemRows, recipientRows, issueRows] = await Promise.all([
      db.select().from(chatShareItems).where(inUuidArray(chatShareItems.shareId, shareIds)).orderBy(asc(chatShareItems.position)),
      db
        .select()
        .from(chatShareRecipients)
        .where(inUuidArray(chatShareRecipients.shareId, shareIds))
        .orderBy(asc(chatShareRecipients.createdAt)),
      db.select({ id: issues.id, identifier: issues.identifier, title: issues.title }).from(issues).where(inUuidArray(issues.id, issueIds)),
    ]);
    const issueById = new Map(issueRows.map((row) => [row.id, row]));
    // Applied again on the way out, so a share stored before the setting was
    // turned on is masked like the chat it came from.
    const redaction = await redactionOptions();
    // Secrets are masked again on the way out: one registered after the share
    // was made is masked in the share as it is in the task's chat.
    const issueIdsByCompany = new Map<string, string[]>();
    for (const row of rows) issueIdsByCompany.set(row.companyId, [...(issueIdsByCompany.get(row.companyId) ?? []), row.issueId]);
    const maskSecretsByCompany = new Map(
      await Promise.all(
        [...issueIdsByCompany].map(async ([companyId, ids]) => [companyId, await runRedactions.prepareRedactorForIssues(companyId, ids)] as const),
      ),
    );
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
            snapshot: maskSecretsByCompany.get(row.companyId)!(
              row.issueId,
              item.snapshot.body ? { ...item.snapshot, body: redactCurrentUserText(item.snapshot.body, redaction) } : item.snapshot,
            ),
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
    if (!rows.length) return rows;
    const readable = await readableIssueIds(actor, rows[0]!.companyId, [...new Set(rows.map((row) => row.issueId))]);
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

    /**
     * Makes a share, once for each `clientRequestId` of a sender: a repeat of
     * a request that already made its share returns that share and changes
     * nothing. `onCreated` runs in the transaction that makes the share. What
     * it writes is saved with the share or not at all, so a repeat of a
     * request that failed there makes the share again.
     */
    async create(
      companyId: string,
      actor: AuthorizationActor,
      userId: string,
      input: CreateChatShareInput,
      onCreated?: (tx: DbTransaction, made: { id: string; issueId: string; itemCount: number; recipientUserIds: string[] }) => Promise<void>,
    ): Promise<ChatShare & { created: boolean }> {
      await assertEnabled();
      const clientRequestId = input.clientRequestId ?? null;
      const madeBy = (runner: Pick<Db, "select">) =>
        runner
          .select()
          .from(chatShares)
          .where(
            and(
              eq(chatShares.companyId, companyId),
              eq(chatShares.createdByUserId, userId),
              eq(chatShares.clientRequestId, clientRequestId!),
            ),
          );
      if (clientRequestId) {
        // Answered before the recipient checks below: the share was made when
        // they passed, and a recipient who has lost access since still has it.
        // The sender must still be able to open the task: the answer holds
        // the shared content.
        const [repeat] = await madeBy(db);
        if (repeat) {
          await readableIssue(companyId, repeat.issueId, actor);
          return { ...(await hydrate([repeat]))[0]!, created: false };
        }
      }
      const issue = await readableIssue(companyId, input.issueId, actor);
      const recipients = uniqueRecipients(input.recipients);
      const blocked = await blockedRecipients(issue, recipients);
      if (blocked.length) {
        throw unprocessable("Some recipients cannot open this task", { code: "chat_share_recipients_blocked", blocked });
      }
      const items = await snapshotItems(issue, input.items);
      const note = input.note?.trim() || null;
      const made = await db.transaction(async (tx) => {
        const [row] = await tx
          .insert(chatShares)
          .values({ companyId, issueId: issue.id, note, createdByUserId: userId, clientRequestId })
          .onConflictDoNothing({
            target: [chatShares.companyId, chatShares.createdByUserId, chatShares.clientRequestId],
            where: sql`${chatShares.clientRequestId} is not null`,
          })
          .returning();
        // Two copies of one request arrived together and the other one won.
        if (!row) return { share: (await madeBy(tx))[0]!, created: false };
        await tx.insert(chatShareItems).values(
          items.map((item, position) => ({
            companyId,
            shareId: row.id,
            position,
            itemType: item.type,
            sourceId: item.sourceId,
            snapshot: item.snapshot,
          })),
        );
        await tx
          .insert(chatShareRecipients)
          .values(recipients.map((ref) => ({ companyId, shareId: row.id, subjectType: ref.type, subjectId: ref.id })));
        await postShareToDirectChats(tx, {
          companyId,
          senderUserId: userId,
          // An agent reads the share as a message in its own chat, which the
          // sender's client posts; its row here is the record of the send.
          recipientUserIds: recipients.filter((ref) => ref.type === "user").map((ref) => ref.id),
          shareId: row.id,
        });
        if (onCreated) {
          await onCreated(tx, {
            id: row.id,
            issueId: row.issueId,
            itemCount: items.length,
            recipientUserIds: recipients.filter((ref) => ref.type === "user").map((ref) => ref.id),
          });
        }
        return { share: row, created: true };
      });
      // The share that won can be of another task than this request named.
      if (!made.created && made.share.issueId !== issue.id) await readableIssue(companyId, made.share.issueId, actor);
      return { ...(await hydrate([made.share]))[0]!, created: made.created };
    },

    /**
     * One page of the caller's received shares, newest first, without the
     * shared content. `before` is the `createdAt` of the last row of the
     * previous page; a full page means there may be more.
     */
    async listReceived(
      companyId: string,
      actor: AuthorizationActor,
      userId: string,
      query: ListReceivedChatSharesQuery = {},
    ): Promise<ReceivedChatSharesPage> {
      await assertEnabled();
      const limit = query.limit ?? CHAT_SHARE_RECEIVED_PAGE_SIZE;
      const rows = await db
        .select({ share: chatShares, readAt: chatShareRecipients.readAt, receivedAt: chatShareRecipients.createdAt })
        .from(chatShareRecipients)
        .innerJoin(chatShares, eq(chatShares.id, chatShareRecipients.shareId))
        .where(
          and(
            eq(chatShareRecipients.companyId, companyId),
            eq(chatShareRecipients.subjectType, "user"),
            eq(chatShareRecipients.subjectId, userId),
            // The column is compared as stored so the recipient index can serve it.
            query.before ? lt(chatShareRecipients.createdAt, new Date(query.before)) : undefined,
          ),
        )
        .orderBy(desc(chatShareRecipients.createdAt), desc(chatShareRecipients.id))
        .limit(limit);
      if (!rows.length) return { shares: [], nextBefore: null };
      const full = rows.length === limit;
      if (full) {
        // The cursor is a millisecond and the column is finer. Rows that share
        // the last row's millisecond join this page, so the next page can
        // start strictly before it and never repeats or skips a row.
        const [from, to] = millisecondOf(rows.at(-1)!.receivedAt);
        rows.push(...await db
          .select({ share: chatShares, readAt: chatShareRecipients.readAt, receivedAt: chatShareRecipients.createdAt })
          .from(chatShareRecipients)
          .innerJoin(chatShares, eq(chatShares.id, chatShareRecipients.shareId))
          .where(
            and(
              eq(chatShareRecipients.companyId, companyId),
              eq(chatShareRecipients.subjectType, "user"),
              eq(chatShareRecipients.subjectId, userId),
              gte(chatShareRecipients.createdAt, from),
              lt(chatShareRecipients.createdAt, to),
              notInUuidArray(chatShares.id, rows.map((row) => row.share.id)),
            ),
          )
          .orderBy(desc(chatShareRecipients.createdAt), desc(chatShareRecipients.id)));
      }
      const shareIds = rows.map((row) => row.share.id);
      const issueIds = [...new Set(rows.map((row) => row.share.issueId))];
      const [readable, countRows, issueRows] = await Promise.all([
        readableIssueIds(actor, companyId, issueIds),
        db
          .select({
            shareId: chatShareItems.shareId,
            messages: sql<number>`count(*) filter (where ${chatShareItems.itemType} = 'comment')::int`,
            artifacts: sql<number>`count(*) filter (where ${chatShareItems.itemType} <> 'comment')::int`,
          })
          .from(chatShareItems)
          .where(inUuidArray(chatShareItems.shareId, shareIds))
          .groupBy(chatShareItems.shareId),
        db.select({ id: issues.id, identifier: issues.identifier, title: issues.title }).from(issues).where(inUuidArray(issues.id, issueIds)),
      ]);
      const counts = new Map(countRows.map((row) => [row.shareId, row]));
      const issueById = new Map(issueRows.map((row) => [row.id, row]));
      return {
        nextBefore: full ? rows.at(-1)!.receivedAt.toISOString() : null,
        shares: rows
          .filter(({ share }) => readable.has(share.issueId))
          .map(({ share, readAt }) => ({
            id: share.id,
            companyId: share.companyId,
            issueId: share.issueId,
            issueIdentifier: issueById.get(share.issueId)?.identifier ?? null,
            issueTitle: issueById.get(share.issueId)?.title ?? "",
            note: share.note,
            createdByUserId: share.createdByUserId,
            createdAt: share.createdAt.toISOString(),
            readAt: readAt?.toISOString() ?? null,
            messageCount: counts.get(share.id)?.messages ?? 0,
            artifactCount: counts.get(share.id)?.artifacts ?? 0,
          })),
      };
    },

    /**
     * One page of the shares the caller sent, newest first, with each
     * recipient's read time and without the shared content.
     */
    async listSent(
      companyId: string,
      actor: AuthorizationActor,
      userId: string,
      query: ListReceivedChatSharesQuery = {},
    ): Promise<SentChatSharesPage> {
      await assertEnabled();
      const limit = query.limit ?? CHAT_SHARE_RECEIVED_PAGE_SIZE;
      const rows = await db
        .select()
        .from(chatShares)
        .where(
          and(
            eq(chatShares.companyId, companyId),
            eq(chatShares.createdByUserId, userId),
            query.before ? lt(chatShares.createdAt, new Date(query.before)) : undefined,
          ),
        )
        .orderBy(desc(chatShares.createdAt), desc(chatShares.id))
        .limit(limit);
      if (!rows.length) return { shares: [], nextBefore: null };
      const full = rows.length === limit;
      if (full) {
        // As in listReceived: rows in the last row's millisecond join this page.
        const [from, to] = millisecondOf(rows.at(-1)!.createdAt);
        rows.push(...await db
          .select()
          .from(chatShares)
          .where(
            and(
              eq(chatShares.companyId, companyId),
              eq(chatShares.createdByUserId, userId),
              gte(chatShares.createdAt, from),
              lt(chatShares.createdAt, to),
              notInUuidArray(chatShares.id, rows.map((row) => row.id)),
            ),
          )
          .orderBy(desc(chatShares.createdAt), desc(chatShares.id)));
      }
      const shareIds = rows.map((row) => row.id);
      const issueIds = [...new Set(rows.map((row) => row.issueId))];
      const [readable, countRows, issueRows, recipientRows] = await Promise.all([
        readableIssueIds(actor, companyId, issueIds),
        db
          .select({
            shareId: chatShareItems.shareId,
            messages: sql<number>`count(*) filter (where ${chatShareItems.itemType} = 'comment')::int`,
            artifacts: sql<number>`count(*) filter (where ${chatShareItems.itemType} <> 'comment')::int`,
          })
          .from(chatShareItems)
          .where(inUuidArray(chatShareItems.shareId, shareIds))
          .groupBy(chatShareItems.shareId),
        db.select({ id: issues.id, identifier: issues.identifier, title: issues.title }).from(issues).where(inUuidArray(issues.id, issueIds)),
        db
          .select({
            shareId: chatShareRecipients.shareId,
            type: chatShareRecipients.subjectType,
            id: chatShareRecipients.subjectId,
            readAt: chatShareRecipients.readAt,
          })
          .from(chatShareRecipients)
          .where(inUuidArray(chatShareRecipients.shareId, shareIds))
          .orderBy(asc(chatShareRecipients.createdAt), asc(chatShareRecipients.id)),
      ]);
      const counts = new Map(countRows.map((row) => [row.shareId, row]));
      const issueById = new Map(issueRows.map((row) => [row.id, row]));
      const recipientsByShare = new Map<string, SentChatSharesPage["shares"][number]["recipients"]>();
      for (const row of recipientRows) {
        const list = recipientsByShare.get(row.shareId) ?? [];
        list.push({ type: row.type, id: row.id, readAt: row.readAt?.toISOString() ?? null });
        recipientsByShare.set(row.shareId, list);
      }
      return {
        nextBefore: full ? rows.at(-1)!.createdAt.toISOString() : null,
        shares: rows
          .filter((row) => readable.has(row.issueId))
          .map((row) => ({
            id: row.id,
            companyId: row.companyId,
            issueId: row.issueId,
            issueIdentifier: issueById.get(row.issueId)?.identifier ?? null,
            issueTitle: issueById.get(row.issueId)?.title ?? "",
            note: row.note,
            createdAt: row.createdAt.toISOString(),
            messageCount: counts.get(row.id)?.messages ?? 0,
            artifactCount: counts.get(row.id)?.artifacts ?? 0,
            recipients: recipientsByShare.get(row.id) ?? [],
          })),
      };
    },

    /**
     * The shares among `shareIds` whose source task the actor can still open,
     * with their content, by id. The caller decides who may ask: this is for a
     * conversation that already holds the shares.
     */
    async readableByIds(companyId: string, shareIds: string[], actor: AuthorizationActor): Promise<Map<string, ChatShare>> {
      if (!shareIds.length) return new Map();
      const rows = await db
        .select()
        .from(chatShares)
        .where(and(eq(chatShares.companyId, companyId), inUuidArray(chatShares.id, shareIds)));
      return new Map((await hydrate(await keepReadable(rows, actor))).map((share) => [share.id, share]));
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

    /** Marks the caller's copy read. `changed` is false when it already was. */
    async markRead(
      companyId: string,
      shareId: string,
      userId: string,
    ): Promise<{ readAt: string; changed: boolean; senderUserId: string | null }> {
      await assertEnabled();
      const mine = and(
        eq(chatShareRecipients.companyId, companyId),
        eq(chatShareRecipients.shareId, shareId),
        eq(chatShareRecipients.subjectType, "user"),
        eq(chatShareRecipients.subjectId, userId),
      );
      const [updated] = await db
        .update(chatShareRecipients)
        .set({ readAt: sql`now()` })
        .where(and(mine, isNull(chatShareRecipients.readAt)))
        .returning({ readAt: chatShareRecipients.readAt });
      if (updated?.readAt) {
        return { readAt: updated.readAt.toISOString(), changed: true, senderUserId: await senderOf(companyId, shareId) };
      }
      const [existing] = await db.select({ readAt: chatShareRecipients.readAt }).from(chatShareRecipients).where(mine);
      if (!existing?.readAt) throw notFound("Share not found");
      return { readAt: existing.readAt.toISOString(), changed: false, senderUserId: null };
    },

    /** Marks the caller's copy unread again. `changed` is false when it already was. */
    async markUnread(
      companyId: string,
      shareId: string,
      userId: string,
    ): Promise<{ changed: boolean; senderUserId: string | null }> {
      await assertEnabled();
      const mine = and(
        eq(chatShareRecipients.companyId, companyId),
        eq(chatShareRecipients.shareId, shareId),
        eq(chatShareRecipients.subjectType, "user"),
        eq(chatShareRecipients.subjectId, userId),
      );
      // One conditional update, so of two requests at once only one reports a change.
      const [updated] = await db
        .update(chatShareRecipients)
        .set({ readAt: null })
        .where(and(mine, isNotNull(chatShareRecipients.readAt)))
        .returning({ id: chatShareRecipients.id });
      if (updated) return { changed: true, senderUserId: await senderOf(companyId, shareId) };
      const [existing] = await db.select({ id: chatShareRecipients.id }).from(chatShareRecipients).where(mine);
      if (!existing) throw notFound("Share not found");
      return { changed: false, senderUserId: null };
    },
  };
}
