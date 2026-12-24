import { and, desc, eq, inArray, isNotNull, like, sql } from "drizzle-orm";
import {
  chatMessageLinks,
  chatPublications,
  fastResponseRequests,
  heartbeatRuns,
  issueComments,
  type Db,
} from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import { hasChatRunOwnedProviderInteraction } from "../../chat-interaction-arbitration.js";

export function isTeamsNativeProgress(
  publication: Pick<typeof chatPublications.$inferSelect, "idempotencyKey">,
): boolean {
  return publication.idempotencyKey.includes(":native:");
}

export async function nativeProgressOrTeamsFastResponseToReplace(
  db: Db,
  publication: Pick<
    typeof chatPublications.$inferSelect,
    "companyId" | "endpointId" | "conversationId" | "issueId"
  >,
  sourceRunId: string,
  provider: string | null | undefined,
): Promise<string | null> {
  // Only replace a native-progress row that still owns the current outbound
  // chat_message_links entry. Once a first question/confirmation card or answer
  // replaces that message, later questions from the same run must post
  // separately instead of overwriting the earlier pending card.
  const nativeProgressProviderMessageId = await db
    .select({ providerMessageId: chatPublications.providerMessageId })
    .from(chatPublications)
    .innerJoin(
      chatMessageLinks,
      and(
        eq(chatMessageLinks.publicationId, chatPublications.id),
        eq(chatMessageLinks.companyId, publication.companyId),
        eq(chatMessageLinks.endpointId, publication.endpointId),
        eq(chatMessageLinks.conversationId, publication.conversationId),
        eq(chatMessageLinks.direction, "outbound"),
        eq(
          chatMessageLinks.providerMessageId,
          chatPublications.providerMessageId,
        ),
      ),
    )
    .where(
      and(
        eq(chatPublications.companyId, publication.companyId),
        eq(chatPublications.endpointId, publication.endpointId),
        eq(chatPublications.conversationId, publication.conversationId),
        eq(chatPublications.issueId, publication.issueId),
        like(
          chatPublications.idempotencyKey,
          `run:${sourceRunId}:working:${publication.endpointId}:native:%`,
        ),
        eq(chatPublications.state, "published"),
        isNotNull(chatPublications.providerMessageId),
      ),
    )
    .orderBy(desc(chatPublications.createdAt), desc(chatPublications.id))
    .limit(1)
    .then((rows) => rows[0]?.providerMessageId ?? null);
  if (nativeProgressProviderMessageId) return nativeProgressProviderMessageId;
  if (provider === "microsoft-teams") {
    return teamsFastResponseReceiptToReplace(db, publication, sourceRunId);
  }
  return null;
}

/**
 * Locate an unconsumed Microsoft Teams fast-response acknowledgement message for
 * `runId` so native progress updates, interaction prompts, failure notices, or
 * the run's terminal reply edit/retire `"On it..."` in place instead of leaving
 * orphaned acknowledgement clutter in the thread.
 */
export async function teamsFastResponseReceiptToReplace(
  db: Db,
  publication: Pick<
    typeof chatPublications.$inferSelect,
    "companyId" | "endpointId" | "conversationId" | "issueId"
  >,
  runId: string,
): Promise<string | null> {
  const [run] = await db
    .select({ contextSnapshot: heartbeatRuns.contextSnapshot })
    .from(heartbeatRuns)
    .where(
      and(
        eq(heartbeatRuns.id, runId),
        eq(heartbeatRuns.companyId, publication.companyId),
      ),
    )
    .limit(1);
  const snapshot = run?.contextSnapshot ?? {};
  const sourceCommentIds = [
    ...new Set(
      [
        snapshot.wakeCommentId,
        snapshot.commentId,
        ...(Array.isArray(snapshot.wakeCommentIds)
          ? snapshot.wakeCommentIds
          : []),
      ].filter((id): id is string => isUuidLike(id)),
    ),
  ];
  if (sourceCommentIds.length === 0) return null;
  const [receipt] = await db
    .select({ providerMessageId: chatPublications.providerMessageId })
    .from(fastResponseRequests)
    .innerJoin(
      chatPublications,
      and(
        eq(chatPublications.companyId, publication.companyId),
        eq(chatPublications.commentId, fastResponseRequests.commentId),
        eq(chatPublications.endpointId, publication.endpointId),
        eq(chatPublications.conversationId, publication.conversationId),
        eq(chatPublications.issueId, publication.issueId),
        eq(chatPublications.state, "published"),
      ),
    )
    .innerJoin(
      chatMessageLinks,
      and(
        eq(chatMessageLinks.publicationId, chatPublications.id),
        eq(chatMessageLinks.companyId, publication.companyId),
        eq(chatMessageLinks.endpointId, publication.endpointId),
        eq(chatMessageLinks.conversationId, publication.conversationId),
        eq(chatMessageLinks.direction, "outbound"),
        eq(
          chatMessageLinks.providerMessageId,
          chatPublications.providerMessageId,
        ),
      ),
    )
    .where(
      and(
        eq(fastResponseRequests.companyId, publication.companyId),
        eq(fastResponseRequests.endpointId, publication.endpointId),
        eq(fastResponseRequests.conversationId, publication.conversationId),
        inArray(fastResponseRequests.sourceCommentId, sourceCommentIds),
      ),
    )
    .limit(1);
  return receipt?.providerMessageId ?? null;
}

export async function teamsPublicProgressSupersessionReason(
  db: Db,
  publication: typeof chatPublications.$inferSelect,
  runId: string,
): Promise<string | null> {
  if (!isTeamsNativeProgress(publication)) return null;
  if (
    await hasChatRunOwnedProviderInteraction(db, {
      companyId: publication.companyId,
      issueId: publication.issueId,
      runId,
    })
  ) {
    return "Run progress was superseded by its provider interaction";
  }
  const [answer] = await db
    .select({ id: chatPublications.id })
    .from(chatPublications)
    .innerJoin(
      issueComments,
      and(
        eq(issueComments.id, chatPublications.commentId),
        eq(issueComments.companyId, publication.companyId),
      ),
    )
    .where(
      and(
        eq(chatPublications.companyId, publication.companyId),
        eq(chatPublications.endpointId, publication.endpointId),
        eq(chatPublications.conversationId, publication.conversationId),
        eq(chatPublications.issueId, publication.issueId),
        eq(issueComments.createdByRunId, runId),
        eq(issueComments.authorType, "agent"),
        sql`${chatPublications.payload}->>'progressState' is null`,
        inArray(chatPublications.state, [
          "pending",
          "retry",
          "streaming",
          "published",
          "delivery_unknown",
        ]),
      ),
    )
    .limit(1);
  return answer ? "Run progress was superseded by its authored answer" : null;
}
