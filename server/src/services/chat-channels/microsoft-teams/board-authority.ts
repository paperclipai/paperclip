import { and, asc, desc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import {
  chatActions,
  chatEndpointResources,
  chatEndpoints,
  chatExternalPrincipals,
  chatIdentityLinks,
  companyMemberships,
  type chatConversations,
  type chatPublications,
  type Db,
} from "@paperclipai/db";
import { nonDirectDestinationAllowed } from "../inbound/surfaces.js";
import { resolveBoardPublicationSource } from "../../slack-board-authority.js";

type Reader = Pick<Db, "select">;
type LockableReader = Pick<Db, "select"> & Partial<Pick<Db, "execute">>;
type TransactionalReader = Pick<Db, "select" | "execute">;
type Endpoint = typeof chatEndpoints.$inferSelect;

/**
 * Resolve the Board user's active, verified Microsoft Teams principal.
 *
 * When `options.lock` is `false` (default, used under `issueService.addComment`
 * where `issues` is already locked `FOR UPDATE`), this performs a single
 * non-locking MVCC snapshot read so Board comment mirroring never inverts lock
 * order against `settleExternalConversation` (`chat_endpoints -> issues`) or
 * identity link mutations.
 *
 * When `options.lock` is `true` (used at wakeup and transport claim boundaries
 * after `chat_endpoints` `FOR SHARE`), this acquires the shared transaction
 * advisory lock `chat-identity:<companyId>:<principalId>` BEFORE locking
 * `chat_identity_links` `FOR SHARE` -> `company_memberships` `FOR SHARE`,
 * preserving #23924 canonical lock order against `identity-links.ts` and
 * `file-transfer-authority.ts`.
 */
export async function teamsBoardAuthor(
  db: LockableReader,
  endpoint: Endpoint,
  userId: string,
  options: { lock?: boolean } = {},
) {
  if (
    endpoint.provider !== "microsoft-teams" ||
    !endpoint.providerAccountId
  ) {
    return null;
  }

  if (!options.lock) {
    const links = await db
      .select({ principal: chatExternalPrincipals })
      .from(chatIdentityLinks)
      .innerJoin(
        chatExternalPrincipals,
        and(
          eq(chatExternalPrincipals.id, chatIdentityLinks.principalId),
          eq(chatExternalPrincipals.companyId, endpoint.companyId),
          eq(chatExternalPrincipals.provider, "microsoft-teams"),
          eq(chatExternalPrincipals.providerAccountId, endpoint.providerAccountId),
          eq(chatExternalPrincipals.isBot, false),
        ),
      )
      .innerJoin(
        companyMemberships,
        and(
          eq(companyMemberships.companyId, endpoint.companyId),
          eq(companyMemberships.principalType, "user"),
          eq(companyMemberships.principalId, userId),
          eq(companyMemberships.status, "active"),
          ne(companyMemberships.membershipRole, "viewer"),
        ),
      )
      .where(
        and(
          eq(chatIdentityLinks.companyId, endpoint.companyId),
          eq(chatIdentityLinks.endpointId, endpoint.id),
          eq(chatIdentityLinks.paperclipUserId, userId),
          eq(chatIdentityLinks.status, "linked"),
          isNull(chatIdentityLinks.revokedAt),
        ),
      )
      .orderBy(asc(chatIdentityLinks.id))
      .limit(2);
    return links.length === 1 ? links[0]!.principal : null;
  }

  if (!db.execute) {
    throw new Error("teamsBoardAuthor({ lock: true }) requires a transactional executor");
  }

  const candidateLinks = await db
    .select({ principalId: chatIdentityLinks.principalId })
    .from(chatIdentityLinks)
    .innerJoin(
      chatExternalPrincipals,
      and(
        eq(chatExternalPrincipals.id, chatIdentityLinks.principalId),
        eq(chatExternalPrincipals.companyId, endpoint.companyId),
        eq(chatExternalPrincipals.provider, "microsoft-teams"),
        eq(chatExternalPrincipals.providerAccountId, endpoint.providerAccountId),
        eq(chatExternalPrincipals.isBot, false),
      ),
    )
    .where(
      and(
        eq(chatIdentityLinks.companyId, endpoint.companyId),
        eq(chatIdentityLinks.endpointId, endpoint.id),
        eq(chatIdentityLinks.paperclipUserId, userId),
        eq(chatIdentityLinks.status, "linked"),
        isNull(chatIdentityLinks.revokedAt),
      ),
    )
    .orderBy(asc(chatIdentityLinks.id))
    .limit(2);
  if (candidateLinks.length !== 1) return null;
  const candidatePrincipalId = candidateLinks[0]!.principalId;

  await db.execute(
    sql`select pg_advisory_xact_lock_shared(hashtextextended(${`chat-identity:${endpoint.companyId}:${candidatePrincipalId}`}, 0))`,
  );

  const lockedLinks = await db
    .select({ principal: chatExternalPrincipals })
    .from(chatIdentityLinks)
    .innerJoin(
      chatExternalPrincipals,
      and(
        eq(chatExternalPrincipals.id, chatIdentityLinks.principalId),
        eq(chatExternalPrincipals.companyId, endpoint.companyId),
        eq(chatExternalPrincipals.provider, "microsoft-teams"),
        eq(chatExternalPrincipals.providerAccountId, endpoint.providerAccountId),
        eq(chatExternalPrincipals.isBot, false),
      ),
    )
    .where(
      and(
        eq(chatIdentityLinks.companyId, endpoint.companyId),
        eq(chatIdentityLinks.endpointId, endpoint.id),
        eq(chatIdentityLinks.paperclipUserId, userId),
        eq(chatIdentityLinks.status, "linked"),
        isNull(chatIdentityLinks.revokedAt),
      ),
    )
    .orderBy(asc(chatIdentityLinks.id))
    .for("share", { of: chatIdentityLinks })
    .limit(2);
  if (
    lockedLinks.length !== 1 ||
    lockedLinks[0]!.principal.id !== candidatePrincipalId
  ) {
    return null;
  }

  const [membership] = await db
    .select({
      status: companyMemberships.status,
      membershipRole: companyMemberships.membershipRole,
    })
    .from(companyMemberships)
    .where(
      and(
        eq(companyMemberships.companyId, endpoint.companyId),
        eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.principalId, userId),
        eq(companyMemberships.status, "active"),
        ne(companyMemberships.membershipRole, "viewer"),
      ),
    )
    .for("share")
    .limit(1);
  return membership ? lockedLinks[0]!.principal : null;
}

export async function teamsDestinationReachAllowed(
  db: Reader,
  endpoint: Endpoint,
  conversation: Pick<
    typeof chatConversations.$inferSelect,
    "isDirectMessage" | "resourceId"
  >,
  options: { lock?: boolean } = {},
): Promise<boolean> {
  if (conversation.isDirectMessage) {
    return endpoint.allowDirectMessages;
  }
  if (!conversation.resourceId) {
    return false;
  }
  const query = db
    .select()
    .from(chatEndpointResources)
    .where(
      and(
        eq(chatEndpointResources.companyId, endpoint.companyId),
        eq(chatEndpointResources.endpointId, endpoint.id),
        eq(chatEndpointResources.id, conversation.resourceId),
      ),
    );
  const [resource] = await (options.lock ? query.for("share") : query).limit(1);
  return nonDirectDestinationAllowed(endpoint, resource);
}

/**
 * Recheck live endpoint, destination reach, durable Board receipt, active
 * identity link, and active non-viewer membership under #23924 canonical lock
 * order before waking work or delivering a Board-originated message / reply to
 * Microsoft Teams.
 */
export async function authorizeTeamsBoardPublication(
  db: TransactionalReader,
  endpoint: Endpoint,
  conversation: Pick<
    typeof chatConversations.$inferSelect,
    "id" | "isDirectMessage" | "resourceId"
  >,
  publication: Pick<typeof chatPublications.$inferSelect, "commentId" | "issueId">,
  options: {
    endpointAlreadyLocked?: boolean;
    skipDestinationReachCheck?: boolean;
  } = {},
): Promise<boolean> {
  if (!publication.commentId) return true;
  const currentEndpoint = options.endpointAlreadyLocked
    ? endpoint
    : await db
        .select()
        .from(chatEndpoints)
        .where(
          and(
            eq(chatEndpoints.id, endpoint.id),
            eq(chatEndpoints.companyId, endpoint.companyId),
          ),
        )
        .for("share")
        .limit(1)
        .then((rows) => rows[0] ?? null);
  if (
    !currentEndpoint ||
    currentEndpoint.provider !== "microsoft-teams" ||
    !["active", "verifying"].includes(currentEndpoint.status)
  ) {
    return false;
  }
  if (
    !options.skipDestinationReachCheck &&
    !(await teamsDestinationReachAllowed(db, currentEndpoint, conversation, {
      lock: true,
    }))
  ) {
    return false;
  }

  const source = await resolveBoardPublicationSource(
    db,
    currentEndpoint,
    publication,
  );
  if (source.kind === "not_applicable") return true;
  if (source.kind === "denied") return false;
  const { userId, commentIds } = source;
  const providerActionIds = commentIds.map((id) => `board-comment:${id}`);
  const [receipt] = await db
    .select({ payload: chatActions.payload, status: chatActions.status })
    .from(chatActions)
    .where(
      and(
        eq(chatActions.companyId, currentEndpoint.companyId),
        eq(chatActions.endpointId, currentEndpoint.id),
        inArray(chatActions.providerActionId, providerActionIds),
        eq(chatActions.conversationId, conversation.id),
        eq(chatActions.kind, "teams_board_message"),
        eq(sql<string>`${chatActions.payload}->>'userId'`, userId),
        eq(sql<string>`${chatActions.payload}->>'issueId'`, publication.issueId),
        inArray(sql<string>`${chatActions.payload}->>'commentId'`, commentIds),
      ),
    )
    .orderBy(desc(chatActions.createdAt))
    .limit(1);
  if (!receipt) return true;
  if (receipt.status === "cancelled" || source.comment.deletedAt) return false;

  const principal = await teamsBoardAuthor(db, currentEndpoint, userId, {
    lock: true,
  });
  return Boolean(principal && receipt.payload.principalId === principal.id);
}
