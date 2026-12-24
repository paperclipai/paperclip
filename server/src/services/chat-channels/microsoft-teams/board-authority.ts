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
type Endpoint = typeof chatEndpoints.$inferSelect;

/**
 * Resolve the Board user's active, verified Microsoft Teams principal while
 * respecting #23924 canonical lock order:
 * chat_endpoints (FOR SHARE) -> chat_endpoint_resources (FOR SHARE) ->
 * chat_identity_links (FOR SHARE) -> company_memberships (FOR SHARE).
 */
export async function teamsBoardAuthor(
  db: Reader,
  endpoint: Endpoint,
  userId: string,
) {
  if (
    endpoint.provider !== "microsoft-teams" ||
    !endpoint.providerAccountId
  ) {
    return null;
  }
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
  if (links.length !== 1) return null;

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
  return membership ? links[0]!.principal : null;
}

export async function teamsDestinationReachAllowed(
  db: Reader,
  endpoint: Endpoint,
  conversation: Pick<
    typeof chatConversations.$inferSelect,
    "isDirectMessage" | "resourceId"
  >,
): Promise<boolean> {
  if (conversation.isDirectMessage) {
    return endpoint.allowDirectMessages;
  }
  if (!conversation.resourceId) {
    return false;
  }
  const [resource] = await db
    .select()
    .from(chatEndpointResources)
    .where(
      and(
        eq(chatEndpointResources.companyId, endpoint.companyId),
        eq(chatEndpointResources.endpointId, endpoint.id),
        eq(chatEndpointResources.id, conversation.resourceId),
      ),
    )
    .for("share")
    .limit(1);
  return nonDirectDestinationAllowed(endpoint, resource);
}

/**
 * Recheck live endpoint, destination reach, durable Board receipt, active
 * identity link, and active non-viewer membership before waking work or
 * delivering a Board-originated message / reply to Microsoft Teams.
 */
export async function authorizeTeamsBoardPublication(
  db: Reader,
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
    !(await teamsDestinationReachAllowed(db, currentEndpoint, conversation))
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

  const principal = await teamsBoardAuthor(db, currentEndpoint, userId);
  return Boolean(principal && receipt.payload.principalId === principal.id);
}
