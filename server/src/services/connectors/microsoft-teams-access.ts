import {
  chatActions,
  chatConversations,
  chatDeliveries,
  chatEndpointResources,
  type Db,
} from "@paperclipai/db";
import { and, desc, eq, sql } from "drizzle-orm";
import { HttpError, forbidden, unprocessable } from "../../errors.js";
import { teamsConversationId } from "../chat-control-chronology.js";
import type { MicrosoftTeamsTaskAuthority } from "./microsoft-teams-authority.js";
import {
  normalizeBaseTeamsConversationId,
  teamsObject,
  type DiscoveredTeamsSiblingChannel,
  type MicrosoftTeamsClient,
  type TeamsChannelContext,
  type TeamsObject,
} from "./microsoft-teams-client.js";

export type TeamsSurfaceType = "channel" | "groupChat" | "personal";

export interface AuthorizedTeamsConversation {
  id: string;
  name: string;
  description: string | null;
  surface: TeamsSurfaceType;
  membershipType: "standard" | "private" | "shared" | null;
  isPrivateSource: boolean;
  responsesEnabled: boolean;
  channelContext: TeamsChannelContext | null;
  requesterMember: {
    id: string;
    aadObjectId: string;
    name: string | null;
    email: string | null;
    userPrincipalName: string | null;
    tenantId: string;
    userRole: string;
  };
}

type TeamsBoundaryDb =
  | Db
  | Parameters<Parameters<Db["transaction"]>[0]>[0];

export function conversationBaseIdFromRow(
  conversation:
    | Pick<
        typeof chatConversations.$inferSelect,
        "externalConversationId" | "externalThreadId"
      >
    | null
    | undefined,
): string | null {
  if (!conversation) return null;
  const fromThread = teamsConversationId(conversation.externalThreadId);
  if (fromThread) return normalizeBaseTeamsConversationId(fromThread);
  if (conversation.externalConversationId) {
    const fromConv =
      teamsConversationId(conversation.externalConversationId) ??
      conversation.externalConversationId;
    return normalizeBaseTeamsConversationId(fromConv);
  }
  return null;
}

export function inferTeamsSurfaceFromId(conversationId: string): TeamsSurfaceType {
  const base = normalizeBaseTeamsConversationId(conversationId);
  if (
    base.endsWith("@thread.tacv2") ||
    base.endsWith("@thread.skype")
  ) {
    return "channel";
  }
  if (base.endsWith("@thread.v2")) {
    return "groupChat";
  }
  if (
    base.startsWith("a:") ||
    base.startsWith("8:orgid:") ||
    base.endsWith("@unq.gbl.spaces")
  ) {
    return "personal";
  }
  return base.startsWith("19:") ? "groupChat" : "personal";
}

function normalizeUuidLower(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
    trimmed,
  )
    ? trimmed
    : null;
}

function isBotRosterMember(
  member: TeamsObject,
  botAppId: string,
): boolean {
  const id = typeof member.id === "string" ? member.id.toLowerCase() : "";
  const aad = normalizeUuidLower(member.aadObjectId);
  const role =
    typeof member.userRole === "string" ? member.userRole.toLowerCase() : "";
  return (
    id === `28:${botAppId}` ||
    id === botAppId ||
    aad === botAppId ||
    role === "bot"
  );
}

export interface PreloadedTeamsConversationLookup {
  resourcesByProviderId: ReadonlyMap<
    string,
    typeof chatEndpointResources.$inferSelect
  >;
  conversationsByExternalId: ReadonlyMap<
    string,
    {
      id: string;
      isDirectMessage: boolean;
      externalLabel: string | null;
      sessionGeneration: number;
    }
  >;
  discoveredChannelsById?: ReadonlyMap<string, DiscoveredTeamsSiblingChannel>;
}

export async function preloadTeamsConversationLookup(
  db: Db,
  companyId: string,
  endpointId: string,
  baseIds: readonly string[],
  existingResources?: readonly (typeof chatEndpointResources.$inferSelect)[],
): Promise<PreloadedTeamsConversationLookup> {
  const uniqueIds = [...new Set(baseIds.filter((id) => id.length > 0))];
  if (uniqueIds.length === 0) {
    return {
      resourcesByProviderId: new Map(),
      conversationsByExternalId: new Map(),
    };
  }

  const [resourceRows, convRows] = await Promise.all([
    existingResources
      ? Promise.resolve(existingResources)
      : db
          .select()
          .from(chatEndpointResources)
          .where(
            and(
              eq(chatEndpointResources.companyId, companyId),
              eq(chatEndpointResources.endpointId, endpointId),
              sql<boolean>`${chatEndpointResources.providerResourceId} = any(${sql.param(uniqueIds)}::text[])`,
            ),
          ),
    db
      .select({
        id: chatConversations.id,
        externalConversationId: chatConversations.externalConversationId,
        isDirectMessage: chatConversations.isDirectMessage,
        externalLabel: chatConversations.externalLabel,
        sessionGeneration: chatConversations.sessionGeneration,
      })
      .from(chatConversations)
      .where(
        and(
          eq(chatConversations.companyId, companyId),
          eq(chatConversations.endpointId, endpointId),
          sql<boolean>`${chatConversations.externalConversationId} = any(${sql.param(uniqueIds)}::text[])`,
        ),
      )
      .orderBy(desc(chatConversations.sessionGeneration))
      .limit(Math.max(uniqueIds.length * 4, 1)),
  ]);

  const resourcesByProviderId = new Map<
    string,
    typeof chatEndpointResources.$inferSelect
  >();
  for (const row of Array.isArray(resourceRows) ? resourceRows : []) {
    const normalized = normalizeBaseTeamsConversationId(row.providerResourceId);
    if (normalized && !resourcesByProviderId.has(normalized)) {
      resourcesByProviderId.set(normalized, row);
    }
  }

  const conversationsByExternalId = new Map<
    string,
    {
      id: string;
      isDirectMessage: boolean;
      externalLabel: string | null;
      sessionGeneration: number;
    }
  >();
  for (const row of Array.isArray(convRows) ? convRows : []) {
    const normalized = normalizeBaseTeamsConversationId(
      row.externalConversationId,
    );
    if (normalized && !conversationsByExternalId.has(normalized)) {
      conversationsByExternalId.set(normalized, {
        id: row.id,
        isDirectMessage: row.isDirectMessage,
        externalLabel: row.externalLabel,
        sessionGeneration: row.sessionGeneration,
      });
    }
  }

  return { resourcesByProviderId, conversationsByExternalId };
}

export async function authorizeMicrosoftTeamsConversation(
  db: Db,
  authority: Pick<
    MicrosoftTeamsTaskAuthority,
    | "endpoint"
    | "teamsUserId"
    | "tenantId"
    | "botAppId"
    | "conversation"
    | "issueId"
    | "principalId"
  >,
  client: MicrosoftTeamsClient,
  rawConversationId: string,
  preloaded?: PreloadedTeamsConversationLookup,
): Promise<AuthorizedTeamsConversation> {
  const baseId = normalizeBaseTeamsConversationId(rawConversationId);
  if (!baseId) {
    throw forbidden("Invalid Microsoft Teams conversation identifier", {
      code: "teams_conversation_not_accessible",
    });
  }

  const lookup =
    preloaded ??
    (await preloadTeamsConversationLookup(
      db,
      authority.endpoint.companyId,
      authority.endpoint.id,
      [baseId],
    ));

  const resource = lookup.resourcesByProviderId.get(baseId) ?? null;
  const knownConversation =
    lookup.conversationsByExternalId.get(baseId) ?? null;
  const discoveredChannel = lookup.discoveredChannelsById?.get(baseId) ?? null;

  let surface: TeamsSurfaceType;
  if (knownConversation?.isDirectMessage || resource?.type === "direct_message") {
    surface = "personal";
  } else if (resource?.type === "channel" || discoveredChannel) {
    surface = "channel";
  } else if (resource?.type === "group_chat") {
    surface = "groupChat";
  } else {
    surface = inferTeamsSurfaceFromId(baseId);
  }

  // Paginated Bot Framework roster check verifies live bot access and requester membership.
  const expectedAad = authority.teamsUserId.toLowerCase();
  const expectedTenant = authority.tenantId.toLowerCase();
  const botAppId = authority.botAppId.toLowerCase();

  let continuationToken = "";
  const seenTokens = new Set<string>();
  let matchedRequester: AuthorizedTeamsConversation["requesterMember"] | null =
    null;
  let sawOtherHumanInPersonalDm = false;

  do {
    const page = await client.getPagedMembers({
      conversationId: baseId,
      pageSize: 200,
      ...(continuationToken ? { continuationToken } : {}),
    });
    for (const member of page.members) {
      if (isBotRosterMember(member, botAppId)) continue;
      const memberAad = normalizeUuidLower(member.aadObjectId);
      const memberTenant = normalizeUuidLower(member.tenantId);
      const userRole =
        typeof member.userRole === "string" && member.userRole.trim().length > 0
          ? member.userRole.trim().toLowerCase()
          : "user";

      if (memberAad === expectedAad) {
        if (userRole === "anonymous") {
          throw forbidden(
            "Anonymous Microsoft Teams participants cannot use connected agent tools",
            { code: "teams_anonymous_user_forbidden" },
          );
        }
        if (memberTenant && memberTenant !== expectedTenant) {
          throw forbidden(
            "The linked Microsoft Teams user does not match this connection's Entra tenant",
            { code: "teams_tenant_mismatch" },
          );
        }
        matchedRequester = {
          id: typeof member.id === "string" ? member.id : expectedAad,
          aadObjectId: memberAad,
          name: typeof member.name === "string" ? member.name : null,
          email: typeof member.email === "string" ? member.email : null,
          userPrincipalName:
            typeof member.userPrincipalName === "string"
              ? member.userPrincipalName
              : null,
          tenantId: memberTenant ?? expectedTenant,
          userRole,
        };
      } else if (surface === "personal") {
        sawOtherHumanInPersonalDm = true;
      }
    }
    continuationToken = page.continuationToken;
    if (continuationToken && seenTokens.has(continuationToken)) {
      throw unprocessable(
        "Microsoft Teams returned a repeating membership continuation token",
        { code: "teams_membership_invalid_pagination" },
      );
    }
    if (continuationToken) {
      seenTokens.add(continuationToken);
      if (seenTokens.size >= 100) {
        throw forbidden(
          "Conversation membership could not be verified within the lookup limit",
          { code: "teams_membership_lookup_limit" },
        );
      }
    }
    if (matchedRequester && surface !== "personal") break;
  } while (continuationToken);

  if (surface === "personal" && (!matchedRequester || sawOtherHumanInPersonalDm)) {
    throw forbidden("Other people's bot DMs are not accessible", {
      code: "teams_other_user_dm_forbidden",
    });
  }

  if (!matchedRequester) {
    throw forbidden(
      "The linked Microsoft Teams user must belong to this conversation",
      { code: "teams_user_not_in_conversation" },
    );
  }

  let channelContext: TeamsChannelContext | null = null;
  let membershipType: "standard" | "private" | "shared" | null = null;
  let name =
    resource?.label ??
    knownConversation?.externalLabel ??
    discoveredChannel?.name ??
    (surface === "personal" ? "Direct message" : baseId);
  let description: string | null = resource?.detail ?? null;

  if (surface === "channel") {
    channelContext =
      (discoveredChannel?.aadGroupId
        ? { teamId: discoveredChannel.aadGroupId, channelId: baseId }
        : null) ?? (await client.resolveChannelContext(baseId));
    const resourceMeta = teamsObject(resource?.metadata);
    const savedMembership =
      typeof resourceMeta.membershipType === "string"
        ? resourceMeta.membershipType.toLowerCase()
        : null;
    if (
      savedMembership === "standard" ||
      savedMembership === "private" ||
      savedMembership === "shared"
    ) {
      membershipType = savedMembership;
    }

    if (channelContext) {
      try {
        const graphChannel = await client.getGraphChannel({
          aadGroupId: channelContext.teamId,
          channelId: channelContext.channelId,
        });
        if (
          typeof graphChannel.displayName === "string" &&
          graphChannel.displayName.trim()
        ) {
          name = graphChannel.displayName.trim();
        }
        if (typeof graphChannel.description === "string") {
          description = graphChannel.description;
        }
        const rawMembership =
          typeof graphChannel.membershipType === "string"
            ? graphChannel.membershipType.toLowerCase()
            : "";
        if (
          rawMembership === "standard" ||
          rawMembership === "private" ||
          rawMembership === "shared"
        ) {
          membershipType = rawMembership;
        }
      } catch (error) {
        // ChannelSettings.Read.Group may not be installed on older manifests.
        // Fall back to Bot Framework /v3/teams/{teamId}/conversations (which returns only standard channels);
        // if unconfirmed, fail safe by treating membershipType as non-standard (private taint).
        if (
          !(
            error instanceof HttpError &&
            teamsObject(error.details).code === "teams_rsc_permission_missing"
          )
        ) {
          throw error;
        }
        const botTeamId =
          typeof resourceMeta.teamId === "string"
            ? resourceMeta.teamId
            : resource?.parentProviderResourceId ??
              discoveredChannel?.botTeamId ??
              null;
        if (!membershipType && discoveredChannel) {
          membershipType = "standard";
        } else if (!membershipType && botTeamId) {
          const standardChannels = await client
            .listTeamChannels({ teamId: botTeamId, conversationId: baseId })
            .catch(() => []);
          const matchedStandard = standardChannels.find(
            (ch) => ch.id === baseId,
          );
          if (matchedStandard) {
            membershipType = "standard";
            if (
              typeof matchedStandard.name === "string" &&
              matchedStandard.name.trim()
            ) {
              name = matchedStandard.name.trim();
            }
          }
        }
      }
    }

    if (
      matchedRequester.userRole === "guest" &&
      membershipType === "shared"
    ) {
      throw forbidden(
        "Guest accounts cannot access shared cross-tenant channels through connected agent tools",
        { code: "teams_guest_restricted" },
      );
    }
  }

  const responsesEnabled =
    surface === "personal"
      ? authority.endpoint.allowDirectMessages
      : surface === "groupChat"
        ? authority.endpoint.allowGroupChats &&
          (!resource || resource.availability === "available")
        : Boolean(
            resource &&
              resource.availability === "available" &&
              resource.enabled,
          );

  // Personal DMs, group chats, and non-standard (or unconfirmed) channels are private sources.
  const isPrivateSource =
    surface === "personal" ||
    surface === "groupChat" ||
    membershipType !== "standard";

  return {
    id: baseId,
    name,
    description,
    surface,
    membershipType,
    isPrivateSource,
    responsesEnabled,
    channelContext,
    requesterMember: matchedRequester,
  };
}

export function assertTeamsReadBoundaryAllowed(
  authority: Pick<MicrosoftTeamsTaskAuthority, "conversation">,
  target: Pick<AuthorizedTeamsConversation, "id" | "isPrivateSource">,
): boolean {
  if (!target.isPrivateSource) return false;
  if (authority.conversation && !authority.conversation.isDirectMessage) {
    const originId = conversationBaseIdFromRow(authority.conversation);
    if (originId !== target.id) {
      throw forbidden(
        "Ask for cross-channel private research in a 1:1 DM with the bot",
        { code: "teams_cross_channel_private_research_forbidden" },
      );
    }
  }
  return true;
}

function teamsReadBoundaryRow(
  authority: Pick<
    MicrosoftTeamsTaskAuthority,
    | "endpoint"
    | "issueId"
    | "conversation"
    | "principalId"
    | "teamsUserId"
    | "tenantId"
  >,
  target: Pick<AuthorizedTeamsConversation, "id" | "surface">,
) {
  const allowedDmConversation = authority.conversation?.isDirectMessage
    ? conversationBaseIdFromRow(authority.conversation)
    : target.surface === "personal"
      ? target.id
      : null;
  const requesterId = authority.teamsUserId.toLowerCase();
  return {
    companyId: authority.endpoint.companyId,
    endpointId: authority.endpoint.id,
    conversationId: authority.conversation?.id ?? null,
    principalId: authority.principalId,
    kind: "teams_private_source" as const,
    status: "processed" as const,
    providerActionId: `teams-private:${authority.issueId}:${target.id}:${requesterId}`,
    payload: {
      issueId: authority.issueId,
      endpointId: authority.endpoint.id,
      tenantId: authority.tenantId?.toLowerCase() ?? null,
      conversationId: target.id,
      surface: target.surface,
      requesterId,
      allowedDmConversation,
    },
  };
}

/**
 * Persist only source identity, never retrieved message text.
 * Commit BEFORE returning private data so taint fences subsequent writes and publications.
 */
export async function recordTeamsReadBoundaries(
  db: TeamsBoundaryDb,
  authority: Pick<
    MicrosoftTeamsTaskAuthority,
    | "endpoint"
    | "issueId"
    | "conversation"
    | "principalId"
    | "teamsUserId"
    | "tenantId"
  >,
  targets: readonly Pick<
    AuthorizedTeamsConversation,
    "id" | "surface" | "isPrivateSource"
  >[],
) {
  const rows: ReturnType<typeof teamsReadBoundaryRow>[] = [];
  const seen = new Set<string>();
  for (const target of targets) {
    if (!assertTeamsReadBoundaryAllowed(authority, target)) continue;
    if (seen.has(target.id)) continue;
    seen.add(target.id);
    rows.push(teamsReadBoundaryRow(authority, target));
  }
  if (rows.length === 0) return;
  if (rows.length === 1) {
    await db.insert(chatActions).values(rows[0]!).onConflictDoNothing();
    return;
  }
  await db.insert(chatActions).values(rows).onConflictDoNothing();
}

export async function authorizeMicrosoftTeamsConversations(
  db: Db,
  authority: Pick<
    MicrosoftTeamsTaskAuthority,
    | "endpoint"
    | "teamsUserId"
    | "tenantId"
    | "botAppId"
    | "conversation"
    | "issueId"
    | "principalId"
  >,
  client: MicrosoftTeamsClient,
  rawConversationIds: readonly string[],
): Promise<AuthorizedTeamsConversation[]> {
  const baseIds = rawConversationIds.map((raw) => {
    const baseId = normalizeBaseTeamsConversationId(raw);
    if (!baseId) {
      throw forbidden("Invalid Microsoft Teams conversation identifier", {
        code: "teams_conversation_not_accessible",
      });
    }
    return baseId;
  });
  const preloaded = await preloadTeamsConversationLookup(
    db,
    authority.endpoint.companyId,
    authority.endpoint.id,
    baseIds,
  );
  const settled = await Promise.allSettled(
    rawConversationIds.map((convId) =>
      authorizeMicrosoftTeamsConversation(
        db,
        authority,
        client,
        convId,
        preloaded,
      ),
    ),
  );
  for (const entry of settled) {
    if (entry.status === "rejected" && isForbiddenTeamsError(entry.reason)) {
      throw entry.reason;
    }
  }
  for (const entry of settled) {
    if (entry.status === "rejected") {
      throw entry.reason;
    }
  }
  return settled.map(
    (entry) =>
      (entry as PromiseFulfilledResult<AuthorizedTeamsConversation>).value,
  );
}

export async function recordTeamsReadBoundary(
  db: TeamsBoundaryDb,
  authority: Pick<
    MicrosoftTeamsTaskAuthority,
    | "endpoint"
    | "issueId"
    | "conversation"
    | "principalId"
    | "teamsUserId"
    | "tenantId"
  >,
  target: Pick<
    AuthorizedTeamsConversation,
    "id" | "surface" | "isPrivateSource"
  >,
) {
  await recordTeamsReadBoundaries(db, authority, [target]);
}

export async function teamsPublicationAllowed(
  db: Pick<Db, "select">,
  companyId: string,
  endpointId: string,
  issueId: string,
  destinationConversationId: string,
  directRecipientAadId: string | null,
): Promise<boolean> {
  const decoded =
    teamsConversationId(destinationConversationId) ?? destinationConversationId;
  const normalizedDest = normalizeBaseTeamsConversationId(decoded);
  const normalizedRecipient = directRecipientAadId
    ? directRecipientAadId.toLowerCase()
    : null;

  // Query ALL teams_private_source markers for this task across every Teams
  // connection so reading private content via bot A can never be published via bot B.
  const sources = await db
    .select({
      sourceEndpointId: chatActions.endpointId,
      payload: chatActions.payload,
    })
    .from(chatActions)
    .where(
      and(
        eq(chatActions.companyId, companyId),
        eq(chatActions.kind, "teams_private_source"),
        sql`${chatActions.payload}->>'issueId' = ${issueId}`,
      ),
    );

  return sources.every(({ sourceEndpointId, payload }) => {
    const markerEndpointId =
      typeof sourceEndpointId === "string" && sourceEndpointId.length > 0
        ? sourceEndpointId
        : typeof payload.endpointId === "string"
          ? payload.endpointId
          : null;
    if (markerEndpointId !== null && markerEndpointId !== endpointId) {
      return false;
    }
    const sourceConv =
      typeof payload.conversationId === "string" ? payload.conversationId : "";
    const allowedDm =
      typeof payload.allowedDmConversation === "string"
        ? payload.allowedDmConversation
        : null;
    const requesterId =
      typeof payload.requesterId === "string"
        ? payload.requesterId.toLowerCase()
        : "";
    return (
      sourceConv === normalizedDest ||
      (allowedDm !== null && allowedDm === normalizedDest) ||
      (normalizedRecipient !== null && normalizedRecipient === requesterId)
    );
  });
}

/**
 * Initial messages in a group chat, personal DM, or private/shared channel are
 * already in model context even before the first history tool call. Record their
 * private-source boundary before executing any write tool.
 */
export async function recordTeamsOriginBoundary(
  db: Db,
  authority: MicrosoftTeamsTaskAuthority,
  client: MicrosoftTeamsClient,
): Promise<void> {
  if (!authority.conversation) return;
  const originId = conversationBaseIdFromRow(authority.conversation);
  if (!originId) return;
  if (authority.conversation.isDirectMessage) {
    await recordTeamsReadBoundary(db, authority, {
      id: originId,
      surface: "personal",
      isPrivateSource: true,
    });
    return;
  }
  const origin = await authorizeMicrosoftTeamsConversation(
    db,
    authority,
    client,
    originId,
  );
  await recordTeamsReadBoundary(db, authority, origin);
}

export async function authorizeMicrosoftTeamsWrite(
  db: Db,
  authority: MicrosoftTeamsTaskAuthority,
  client: MicrosoftTeamsClient,
  rawConversationId: string,
): Promise<AuthorizedTeamsConversation> {
  const authorized = await authorizeMicrosoftTeamsConversation(
    db,
    authority,
    client,
    rawConversationId,
  );

  if (authorized.surface === "personal") {
    if (!authority.endpoint.allowDirectMessages) {
      throw forbidden("Direct messages are disabled for this Teams connection", {
        code: "teams_dm_disabled",
      });
    }
  } else if (authorized.surface === "groupChat") {
    if (!authority.endpoint.allowGroupChats || !authorized.responsesEnabled) {
      throw forbidden(
        "Group chat responses are disabled for this Teams connection. Enable group chats in connection Settings first.",
        { code: "teams_group_chat_responses_disabled" },
      );
    }
  } else {
    const [resource] = await db
      .select()
      .from(chatEndpointResources)
      .where(
        and(
          eq(chatEndpointResources.companyId, authority.endpoint.companyId),
          eq(chatEndpointResources.endpointId, authority.endpoint.id),
          eq(chatEndpointResources.providerResourceId, authorized.id),
          eq(chatEndpointResources.availability, "available"),
          eq(chatEndpointResources.enabled, true),
        ),
      )
      .limit(1);
    if (!resource) {
      throw forbidden(
        "Responses are disabled in this channel. Enable it in Allowed Channels under connection Settings first.",
        { code: "teams_channel_responses_disabled" },
      );
    }
  }

  const allowed = await teamsPublicationAllowed(
    db,
    authority.endpoint.companyId,
    authority.endpoint.id,
    authority.issueId,
    authorized.id,
    authorized.surface === "personal" ? authority.teamsUserId : null,
  );
  if (!allowed) {
    throw forbidden(
      "Private research from a group chat, personal DM, or private/shared channel may only be delivered in its source conversation or a 1:1 DM with the requester",
      { code: "teams_private_research_boundary" },
    );
  }

  return authorized;
}

export const TEAMS_CONVERSATION_LIST_CONCURRENCY = 6;

function isForbiddenTeamsError(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      "status" in error &&
      error.status === 403,
  );
}

/**
 * Resolve known endpoint conversations (channels + group chats) where both bot
 * and linked requester are verified members, recording private-source boundaries
 * for any returned group chats or non-standard channels before returning.
 */
export async function listAuthorizedTeamsConversations(
  db: Db,
  authority: MicrosoftTeamsTaskAuthority,
  client: MicrosoftTeamsClient,
  options: { cursor?: string; limit?: number } = {},
): Promise<{
  conversations: Array<{
    id: string;
    name: string;
    surface: TeamsSurfaceType;
    membershipType: "standard" | "private" | "shared" | null;
    private: boolean;
    responsesEnabled: boolean;
  }>;
  nextCursor: string;
}> {
  const resources = await db
    .select()
    .from(chatEndpointResources)
    .where(
      and(
        eq(chatEndpointResources.companyId, authority.endpoint.companyId),
        eq(chatEndpointResources.endpointId, authority.endpoint.id),
        eq(chatEndpointResources.availability, "available"),
      ),
    )
    .orderBy(chatEndpointResources.createdAt, chatEndpointResources.id);

  // Also discover standard team channels via Bot Framework when a teamId is known,
  // carrying and persisting their verified team context for checks and subsequent reads.
  const candidateIds: string[] = [];
  const seenCandidates = new Set<string>();
  for (const resource of resources) {
    if (resource.type === "direct_message") continue;
    const baseId = normalizeBaseTeamsConversationId(resource.providerResourceId);
    if (baseId && !seenCandidates.has(baseId)) {
      seenCandidates.add(baseId);
      candidateIds.push(baseId);
    }
  }
  const discoveredChannelsById =
    await client.discoverTeamChannelsFromResources(resources, {
      persist: false,
    });
  for (const channelId of discoveredChannelsById.keys()) {
    if (!seenCandidates.has(channelId)) {
      seenCandidates.add(channelId);
      candidateIds.push(channelId);
    }
  }

  const startIndex = options.cursor
    ? Math.max(0, candidateIds.indexOf(options.cursor) + 1)
    : 0;
  const pageSize = Math.max(1, Math.min(50, options.limit ?? 25));
  const slice = candidateIds.slice(startIndex, startIndex + pageSize);
  const nextCursor =
    startIndex + pageSize < candidateIds.length
      ? slice[slice.length - 1] ?? ""
      : "";

  if (slice.length === 0) {
    return { conversations: [], nextCursor: "" };
  }

  await client.batchPersistDiscoveredChannels(
    slice
      .map((id) => discoveredChannelsById.get(id))
      .filter((ch): ch is DiscoveredTeamsSiblingChannel => Boolean(ch)),
  );

  const preloaded: PreloadedTeamsConversationLookup = {
    ...(await preloadTeamsConversationLookup(
      db,
      authority.endpoint.companyId,
      authority.endpoint.id,
      slice,
      resources,
    )),
    discoveredChannelsById,
  };

  const originId =
    authority.conversation && !authority.conversation.isDirectMessage
      ? conversationBaseIdFromRow(authority.conversation)
      : null;

  const authorizedByIndex = new Array<AuthorizedTeamsConversation | null>(
    slice.length,
  ).fill(null);
  let nextIdx = 0;
  let fatalError: { index: number; error: unknown } | null = null;
  const recordFatalError = (idx: number, err: unknown) => {
    if (!fatalError || idx < fatalError.index) {
      fatalError = { index: idx, error: err };
    }
  };

  const workerCount = Math.min(
    TEAMS_CONVERSATION_LIST_CONCURRENCY,
    slice.length,
  );
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (!fatalError) {
        const index = nextIdx++;
        if (index >= slice.length) break;
        const candidateId = slice[index]!;
        try {
          const authorized = await authorizeMicrosoftTeamsConversation(
            db,
            authority,
            client,
            candidateId,
            preloaded,
          );
          if (
            authorized.isPrivateSource &&
            originId !== null &&
            authorized.id !== originId
          ) {
            continue;
          }
          authorizedByIndex[index] = authorized;
        } catch (error) {
          if (isForbiddenTeamsError(error)) continue;
          recordFatalError(index, error);
          break;
        }
      }
    }),
  );

  if (fatalError) {
    throw (fatalError as { index: number; error: unknown }).error;
  }

  const authorizedList = authorizedByIndex.filter(
    (entry): entry is AuthorizedTeamsConversation => entry !== null,
  );
  await recordTeamsReadBoundaries(db, authority, authorizedList);

  return {
    conversations: authorizedList.map((item) => ({
      id: item.id,
      name: item.name,
      surface: item.surface,
      membershipType: item.membershipType,
      private: item.isPrivateSource,
      responsesEnabled: item.responsesEnabled,
    })),
    nextCursor,
  };
}
